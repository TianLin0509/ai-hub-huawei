'use strict';
// E3 复审 r1（m6，2026-12-11）先红用例：
//   P1-1 「是我」先写额外账号再核对——在线账号与取数账号不一致、或 WeLink 没在线时，会清掉/改写别人的额外账号（手机命令权限）；
//   P1-2 API 网关（部门密钥）鉴权失败被写成「公司模型接口」并给「重新登录 CodeAgent」；
//   P1-3 画像页「是我」返回后无条件置「蒸馏中」，早到的出错/完成进度被盖掉，界面卡在「蒸馏中…」；
//   P2-1 已经走默认模型还失败，仍给「改用默认模型重试」；P2-2 授权范围告知、空样本标题、残留红条。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createSelfDistillService } = require('../main/self-distill-service');
const { CompanyAssistant } = require('../core/company-assistant/service');
const D = require('../core/company-assistant/data');
const sp = require('../renderer/self-portrait.js');

const NOW = Date.UTC(2026, 11, 11, 4, 0);
const MINE = ['行', '好嘞', '我看下', '仿真结果出来了吗', '这个调度方案再对一下', '这周把仿真的结果整理成一页发给大家'];
const GOOD = JSON.stringify({ tone: ['先给判断'], examples: [{ cat: 'chat', text: '周末去哪玩' }] });
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));

// ---------- P1-1：真实 CompanyAssistant 的设置与登录状态，档案与快照用合成数据 ----------
// 档案属主 owner；本人发言挂在 k20000001 上（34/40 个私聊）。
function realAssistant(owner, authRef) {
  const root = tmp('sde3r1-asst-');
  const real = new CompanyAssistant({ dataDir: root, now: () => NOW, noTools: true, noTimer: true, bus: { latest: () => [], publish: () => true } });
  real.auth = { status: () => authRef.st };
  const convs = {}, byConv = {};
  for (let i = 0; i < 40; i += 1) {
    const peer = 'p' + String(10000000 + i); convs[peer] = { name: '同事' + i };
    const rows = [];
    for (let k = 0; k < 6; k += 1) {
      const t = NOW - (i * 6 + k + 1) * 3600000;
      rows.push({ at: t, a: peer, t: '对方的话' + k, ct: 'TEXT' });
      if (i < 34) rows.push({ at: t + 1, a: 'k20000001', t: `${MINE[(i + k) % MINE.length]}（${i}-${k}）`, ct: 'TEXT' });
    }
    byConv[peer] = rows;
  }
  const a = Object.create(real);
  a.snapshot = () => null;
  a.archive = { owner: () => owner, status: () => ({ available: true, messages: 999 }), loadIndex: () => ({ convs, names: {} }), read: (_o, c) => byConv[c].slice() };
  return { real, a };
}
const online = uid => ({ state: 'online', login: { ok: true, uid } });
function setupReal(owner, authSt) {
  const authRef = { st: authSt };
  const { real, a } = realAssistant(owner, authRef);
  const dataDir = tmp('sde3r1-');
  const svc = createSelfDistillService({ dataDir, now: () => NOW, getAssistant: () => a, logger: { warn() {} }, home: dataDir,
    sendToRenderer: () => {}, resolveBackend: () => ({ kind: 'stats-only' }) });
  return { svc, real, authRef };
}

test('P1-1 在线账号是 A、取数档案属主是 B：「是我」一个字都不写，A 原有额外账号不动，给人话原因', async () => {
  const { svc, real, authRef } = setupReal('j10000001', online('a00000001'));
  real.setSettings({ phone: { extraIds: ['11111111'] } });
  assert.equal(real.settings().phone.extraIdsOwner, 'a00000001');
  svc.run({}); await svc.lastJob;
  assert.equal(svc.status().empty?.code, 'identity-confirm');
  await assert.rejects(() => svc.confirmSelf({ account: 'k20000001' }), /对不上|登录/);
  const ph = real.settings().phone;
  assert.deepEqual(ph.extraIds, ['11111111'], 'A 原有的额外账号原样保留');
  assert.equal(ph.extraIdsOwner, 'a00000001');
  assert.deepEqual(real.selfAccounts('a00000001').sort(), ['11111111', 'a00000001'].sort(), 'B 的候选没被绑进 A 名下');
  void authRef;
});

test('P1-1 WeLink 没在线（状态未知）：「是我」不写设置、不把额外账号变成无主，明确报失败', async () => {
  const authRef = { st: online('a00000001') };
  const { real, a } = realAssistant('a00000001', authRef);
  real.setSettings({ phone: { extraIds: ['11111111'] } });
  authRef.st = { state: 'unknown' };
  const dataDir = tmp('sde3r1-');
  const svc = createSelfDistillService({ dataDir, now: () => NOW, getAssistant: () => a, logger: { warn() {} }, home: dataDir, sendToRenderer: () => {}, resolveBackend: () => ({ kind: 'stats-only' }) });
  svc.run({}); await svc.lastJob;
  assert.equal(svc.status().empty?.code, 'identity-confirm');
  await assert.rejects(() => svc.confirmSelf({ account: 'k20000001' }), /登录/);
  const ph = real.settings().phone;
  assert.deepEqual(ph.extraIds, ['11111111']);
  assert.equal(ph.extraIdsOwner, 'a00000001', '属主没被删成无主');
  assert.deepEqual(D.ownExtraIds(real.settings(), 'z99999999'), [], '别的账号不会把它认作本人');
});

test('P1-1 在线账号就是取数属主：「是我」写进本人名下并自动重蒸、出画像（真实 CompanyAssistant）', async () => {
  const { svc, real } = setupReal('j10000001', online('j10000001'));
  real.setSettings({ phone: { extraIds: ['11111111'] } });
  svc.run({}); await svc.lastJob;
  await svc.confirmSelf({ account: 'k20000001' });
  await svc.lastJob;
  const ph = real.settings().phone;
  assert.deepEqual(ph.extraIds.slice().sort(), ['11111111', '20000001']);
  assert.equal(ph.extraIdsOwner, 'j10000001');
  assert.ok(svc.status().portrait, '认出本人、出画像');
});

// ---------- P1-2 / P2-1：模型路线 ----------
function setupRoute({ source = 'company', failure, backend = { kind: 'codeagent', model: 'GLM-X' }, legacyFail = false }) {
  const calls = { iface: 0, legacy: [] };
  const rows = [];
  for (let i = 0; i < 40; i += 1) { const t = NOW - (i + 1) * 3600000; rows.push({ at: t, a: 'u1', t: '别人' + i }); rows.push({ at: t + 1, a: 'me', m: 1, t: MINE[i % MINE.length], ct: 'TEXT' }); }
  const asst = () => ({ dir: tmp('sde3r1-b-'), snapshot: () => ({ login: { ok: true, uid: 'me' }, conversations: [], messages: {} }),
    archive: { owner: () => 'me', status: () => ({ available: true, messages: 99 }), loadIndex: () => ({ convs: { u1: {} }, names: {} }), read: () => rows.slice() } });
  const rt = { resolveRuntime: () => ({ mode: 'interface', source, model: 'DeepSeek-V4', manual: false, chain: ['interface', 'print'] }),
    runInterface: async () => { calls.iface += 1; return { ok: false, failure }; } };
  const svc = createSelfDistillService({ dataDir: tmp('sde3r1-r-'), now: () => NOW, getAssistant: asst, logger: { warn() {} }, companyOnly: true,
    sendToRenderer: () => {}, resolveBackend: () => backend, findCommand: () => '', interfaceRuntime: rt,
    runFeature: async run => { calls.legacy.push({ ...run }); if (legacyFail) throw new Error('codeagent exited 1'); return GOOD; } });
  return { svc, calls };
}

test('P1-2 API 网关（部门密钥）鉴权失败：横幅写「API 网关」、指向检查密钥，不给「重新登录 CodeAgent」', async () => {
  const { svc } = setupRoute({ source: 'gateway', failure: { kind: 'auth', status: 401, fallback: false, message: 'unauthorized' } });
  svc.run({}); await svc.lastJob;
  const p = svc.status().portrait;
  assert.equal(p.noteCode, 'model-failed');
  assert.match(p.noteRoute, /API 网关/);
  assert.doesNotMatch(p.noteRoute, /公司模型接口/);
  assert.equal(p.relogin, false);
  assert.match(p.noteDetail, /自有 API/);
});

test('P1-2 公司模型接口（非网关）鉴权失败：照旧给「重新登录 CodeAgent」', async () => {
  const { svc } = setupRoute({ source: 'company', failure: { kind: 'auth', status: 401, fallback: false, message: 'unauthorized' } });
  svc.run({}); await svc.lastJob;
  const p = svc.status().portrait;
  assert.match(p.noteRoute, /公司模型接口/);
  assert.equal(p.relogin, true);
});

test('P2-1 本来就是默认模型（没选模型），接口降级到命令行后仍失败：不再给「改用默认模型重试」', async () => {
  const { svc, calls } = setupRoute({ failure: { kind: 'network', fallback: true, message: 'ECONNRESET' }, backend: { kind: 'codeagent', model: '' }, legacyFail: true });
  svc.run({}); await svc.lastJob;
  const p = svc.status().portrait;
  assert.deepEqual(calls.legacy.map(r => r.model), ['']);
  assert.equal(p.noteCode, 'model-failed');
  assert.match(p.noteRoute, /默认模型/);
  assert.equal(p.retryDefault, false);
});

// ---------- P1-3 / P2-2：画像页 ----------
function view({ empty = null, onConfirm } = {}) {
  const handlers = {}, calls = [];
  const ipcRenderer = {
    on: (ch, fn) => { handlers[ch] = fn; }, removeListener() {},
    invoke: async (name, payload) => {
      calls.push([name, payload]);
      if (name === 'self-distill:status') return { ok: true, enabled: false, portrait: null, archiveReady: true, backendLabel: 'CodeAgent', backendOk: true, running: false, empty };
      if (name === 'self-distill:confirm-self' && onConfirm) return onConfirm(handlers);
      if (name === 'self-distill:reject-self') return { ok: true, empty };
      if (name === 'codeagent-pool:personal-login') return { ok: true };
      return { ok: true };
    },
  };
  return { v: sp.createSelfPortrait({ ipcRenderer }), calls, handlers };
}
const EMPTY = { code: 'identity-confirm', text: '这是你本人吗？', candidates: [{ account: 'k20000001', convs: 34, samples: ['我看下'] }, { account: 'x30000003', convs: 2, samples: [] }], actions: [] };

test('P1-3 「是我」返回前主进程已发来出错进度：界面落到出错终态，不被盖回「蒸馏中…」', async () => {
  const { v } = view({ empty: EMPTY, onConfirm: h => { h['self-distill:progress'](null, { step: 'error', text: '模型调用没成功' }); return { ok: true }; } });
  await v.load();
  await v.act('sd-me', { acc: 'k20000001' });
  assert.equal(v.st.running, false);
  assert.match(v.html(), /模型调用没成功/);
  assert.doesNotMatch(v.html(), /蒸馏中…/);
});

test('P1-3 「是我」返回前已收到完成进度：不再回到「蒸馏中」', async () => {
  const { v } = view({ empty: EMPTY, onConfirm: h => { h['self-distill:progress'](null, { step: 'done', text: '画像已更新' }); return { ok: true }; } });
  await v.load();
  await v.act('sd-me', { acc: 'k20000001' });
  assert.equal(v.st.running, false);
});

test('P1-3 「是我」返回时还没收到任何进度：照常先显示「正在重新蒸馏」', async () => {
  const { v } = view({ empty: EMPTY, onConfirm: () => ({ ok: true }) });
  await v.load();
  await v.act('sd-me', { acc: 'k20000001' });
  assert.equal(v.st.running, true);
});

test('P2-2 候选条写明会记入「助理 › 手机 › 本人额外账号」；没有样本时不显示空的样本标题', async () => {
  const { v } = view({ empty: { ...EMPTY, candidates: [EMPTY.candidates[1]] } });
  await v.load();
  const h = v.html();
  assert.match(h, /助理 › 手机 › 本人额外账号/);
  assert.doesNotMatch(h, /这个账号说过的话/);
});

test('P2-2 「不是我」「重新登录」开头清掉上次的红条', async () => {
  const { v } = view({ empty: EMPTY });
  await v.load();
  v.st.error = '上次的错';
  await v.act('sd-not-me', { acc: 'k20000001' });
  assert.equal(v.st.error, '');
  v.st.error = '上次的错';
  await v.act('sd-ca-login', {});
  assert.equal(v.st.error, '');
});
