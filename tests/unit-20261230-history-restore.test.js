'use strict';
// 2026-12-30：公司模型目录里下架了 GLM-5.2-WX，历史会话加载到用它的 Codex 会话时抛错，后面的会话没进界面，
// 随后一次保存把它们当成用户删除（真机 2004 条变 647 条）。会话形状取自真机，路径与标题已替换。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-restore-'));
process.env.CLAUDE_HUB_DATA_DIR = dataDir; process.env.AI_HUB_DATA_DIR = dataDir;
test.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 句柄晚释放 */ } });

const catalog = require('../core/company-proxy/model-catalog.cjs');
const { sessionModelId } = require('../core/session-capabilities');
const { createDormantHydration } = require('../renderer/dormant-hydration');
const stateStore = require('../core/state-store');
const STATE = path.join(dataDir, 'state.json');
const quiet = { warn() {}, error() {} };

const codex = id => ({ hubId: id, kind: 'codex', title: id, currentModel: { id: 'GLM-5.2-WX', displayName: 'GLM-5.2-WX' }, companyRoute: 'proxy',
  companyProxyAccount: 'personal', codexSid: 'sid-' + id, agentRuntime: 'pty', codexSessionsRoot: 'C:\\u\\.ai-hub-community\\codex-company-proxy\\sessions', updatedAt: 5 });
const agent = id => ({ hubId: id, kind: 'codeagent', title: id, ccSessionId: 'cc-' + id, updatedAt: 5 });
const save = (file, sessions) => fs.writeFileSync(file, JSON.stringify({ version: 1, cleanShutdown: true, sessions, meetings: [], immersiveByMeeting: {} }));
const clean = () => { for (const f of fs.readdirSync(dataDir)) if (/^(state\.json|session-tail)/.test(f)) fs.rmSync(path.join(dataDir, f), { force: true }); stateStore._resetBackupForTest(); };

function offlineCatalog() {
  const models = [{ id: 'deepseek-v4.1-flash-1214', label: 'deepseek-v4.1-flash-1214', menuId: 'deepseek-v4.1-flash-1214' }];
  catalog.writeCache(dataDir, { schema: 1, accounts: { personal: { at: Date.now(), models } } });
  assert.ok(!catalog.modelsFor(dataDir).some(m => m.id === 'GLM-5.2-WX'), '前提：目录里已没有这个模型');
}

test('模型下架后仍能读出会话记着的模型（不在读取时悄悄换），当场点名照旧拦下', () => {
  offlineCatalog();
  assert.equal(sessionModelId(codex('a')), 'GLM-5.2-WX');
  assert.throws(() => require('../core/company-model-proxy').launchModel('GLM-5.2-WX', { strict: true }), { code: 'MODEL_NOT_IN_CATALOG' });
});

test('中间一条加载出错，后面的会话照常进列表，出错的按原记录保留', () => {
  const map = new Map(), h = createDormantHydration({ logger: quiet });
  const rows = [agent('1'), codex('2'), agent('3')];
  const r = h.run(rows, { hydrate: m => { if (m.hubId === '2') throw new Error('bad'); return { session: { id: m.hubId } }; }, add: (id, v) => map.set(id, v.session) });
  assert.deepEqual([...map.keys()], ['1', '2', '3']);
  assert.equal(r.failed, 1);
  assert.equal(map.get('2').codexSid, 'sid-2');
  assert.equal(map.get('2').status, 'dormant');
});

test('没加载完或没读到历史时不许保存，加载完补存一次', () => {
  let saves = 0; const h = createDormantHydration({ onReady: () => { saves++; }, logger: quiet });
  assert.equal(h.canPersist(), false);
  h.run(null, { hydrate() {}, add() {} });
  assert.equal(h.canPersist(), false, '读取失败不能当成空列表');
  h.run([], { hydrate() {}, add() {} });
  assert.equal(h.canPersist(), true);
  assert.equal(saves, 1);
});

test('界面启动与保存都接在加载门闩上', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(src, /dormantHydration\.run\(persisted\?\.sessions/);
  assert.match(src, /function persistWorkscene\([^)]*\) \{\r?\n\s*if \(!dormantHydration\.canPersist\(\)\)/);
});

test('升级后首次启动从备份接回被清掉的尾段，只做一次', () => {
  clean();
  save(STATE, [agent('1'), agent('2')]); save(STATE + '.bak', [agent('1'), agent('2'), codex('3'), agent('4')]);
  assert.deepEqual(stateStore.loadAndSelfHeal().sessions.map(s => s.hubId), ['1', '2', '3', '4']);
  assert.equal(stateStore.lastLoadRecovery().tailRestored, 2);
  assert.match(require('../renderer/state-recovery-notice').message(stateStore.lastLoadRecovery()), /2 个历史会话已经找回/);
  save(STATE, [agent('1')]); save(STATE + '.bak', [agent('1'), codex('3')]);
  stateStore._resetBackupForTest();
  assert.deepEqual(stateStore.loadAndSelfHeal().sessions.map(s => s.hubId), ['1'], '之后用户删的不带回');
});

test('用户零散删除过会话的备份不触发找回', () => {
  clean();
  save(STATE, [agent('1'), agent('4')]); save(STATE + '.bak', [agent('1'), agent('3'), agent('4')]);
  assert.deepEqual(stateStore.loadAndSelfHeal().sessions.map(s => s.hubId), ['1', '4']);
});

const heal = (now, bak) => { clean(); offlineCatalog(); save(STATE, now); save(STATE + '.bak', bak); return stateStore.loadAndSelfHeal().sessions.map(s => s.hubId); };
const live = id => ({ ...codex(id), currentModel: { id: 'deepseek-v4.1-flash-1214' } });
const kept = () => fs.readdirSync(dataDir).filter(f => f.startsWith('state.json.bak.kept-'));

test('用户刚删掉末尾型号正常的 Codex 会话再升级，不带回', () => {
  assert.deepEqual(heal([agent('1')], [agent('1'), live('2'), agent('3')]), ['1']);
  assert.equal(stateStore.lastLoadRecovery(), null);
  assert.equal(kept().length, 1, '备份先另存，手工还能找');
});

test('丢失后又删过前面一条，或丢失段里有一条已回到列表，其余照样找回', () => {
  assert.deepEqual(heal([agent('2')], [agent('1'), agent('2'), codex('3'), agent('4')]), ['2', '3', '4']);
  assert.deepEqual(heal([agent('1'), agent('4')], [agent('1'), codex('3'), agent('4'), agent('5')]), ['1', '4', '3', '5']);
});

test('没有 companyRoute 的老 Codex 会话也能认作起点；在「最近删除」里的不带回', () => {
  const old = codex('2'); delete old.companyRoute;
  assert.deepEqual(heal([agent('1')], [agent('1'), old, agent('3')]), ['1', '2', '3']);
  const trash = require('../core/meeting-trash');
  const file = path.join(dataDir, 'gone-3.json'); fs.writeFileSync(file, '{}');
  trash.trashSession({ dataDir, sessionId: '3', title: '3', files: [file] });
  assert.deepEqual(heal([agent('1')], [agent('1'), old, agent('3')]), ['1', '2']);
});
