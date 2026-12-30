'use strict';
// 2026-12-30 存储安全：一次小故障（单个文件损坏、总表被短暂占用、磁盘满、删除撞上在途写）不能让会话、群聊变少。
// 全部用真实存储模块和临时数据目录；只在指定文件上注入 Windows 会报的错误码。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-safety-'));
process.env.CLAUDE_HUB_DATA_DIR = dataDir; process.env.AI_HUB_DATA_DIR = dataDir; process.env.CLAUDE_HUB_HOME_DIR = dataDir;
const stateStore = require('../core/state-store');
const sessionStore = require('../core/session-store');
const meetingStore = require('../core/meeting-store');
const { handlePersistSessions } = require('../main/ipc/persistence-handlers');
const STATE = path.join(dataDir, 'state.json'), BAK = STATE + '.bak';
const warn = console.warn; console.warn = () => {};
test.after(() => { console.warn = warn; try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 句柄晚释放 */ } });

const names = (dir = dataDir) => { try { return fs.readdirSync(dir); } catch { return []; } };
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const sessionFile = id => path.join(dataDir, 'sessions', id + '.json'), meetingFile = id => path.join(dataDir, 'meetings', id + '.json');
const row = (id, extra = {}) => ({ hubId: id, kind: 'codeagent', title: '会话' + id, ccSessionId: 'cc-' + id, updatedAt: 100, ...extra });
const rows = (n, from = 1) => Array.from({ length: n }, (_, i) => row('s' + (from + i)));
const state = (sessions, meetings = []) => ({ version: 1, cleanShutdown: true, sessions, meetings, immersiveByMeeting: {} });
const layers = kind => names().filter(n => n.startsWith('state.json.bak.' + kind)).sort();
function reset() {
  for (const f of names()) fs.rmSync(path.join(dataDir, f), { recursive: true, force: true });
  stateStore._resetBackupForTest();
}
// 让指定文件的读取前 times 次报占用（Infinity = 一直占用）；同步、异步读都覆盖。
async function busy(file, times, run, code = 'EBUSY') {
  const sync = fs.readFileSync, async_ = fs.promises.readFile; let left = times, hits = 0;
  const hit = f => { if (path.resolve(String(f)) !== path.resolve(file) || left <= 0) return; left--; hits++; throw Object.assign(new Error(code + ': resource busy or locked'), { code }); };
  fs.readFileSync = function (f, ...a) { hit(f); return sync.call(this, f, ...a); };
  fs.promises.readFile = async function (f, ...a) { hit(f); return async_.call(this, f, ...a); };
  try { await run(); return hits; } finally { fs.readFileSync = sync; fs.promises.readFile = async_; }
}
function persistDeps(last) {
  let sessions = last, ids = new Set(last.map(s => s.hubId)), saved = null;
  return { get saved() { return saved; },
    sessionManager: { getSession: () => undefined, _openOwners: () => ({ owner: () => null, editClosed: (_i, f) => f(), editSessions: (_i, f) => f() }) },
    sessionStore, meetingStore, stateStore: { ...stateStore, save: s => { saved = s; } },
    meetingManager: { getAllMeetings: () => [], getMeeting: () => null, getMeetingMemberships: () => [] },
    getLiveSession: () => null, getImmersiveByMeeting: () => ({}), getLastPersistedMeetingIds: () => new Set(), getLastPersistedMeetings: () => [],
    getLastPersistedSessionIds: () => ids, getLastPersistedSessions: () => sessions, setLastPersistedMeetingIds() {}, setLastPersistedMeetings() {},
    setLastPersistedSessionIds: v => { ids = v; }, setLastPersistedSessions: v => { sessions = v; } };
}

test('一个会话文件损坏：其他会话照常保存，坏文件另存，用上次存的那条写回并带上这次改动', () => {
  reset();
  for (const s of [row('good'), row('bad')]) sessionStore.saveSessionFile(s.hubId, s);
  fs.writeFileSync(sessionFile('bad'), '{"schemaVersion":1,"hubId":"b');
  const deps = persistDeps([row('good'), row('bad')]);
  assert.equal(handlePersistSessions([row('good', { pinned: true }), { hubId: 'bad', kind: 'codeagent', title: '会话bad', pinned: true }], [], deps), true);
  assert.deepEqual(deps.saved.sessions.map(s => [s.hubId, s.pinned]), [['good', true], ['bad', true]]);
  assert.equal(read(sessionFile('good')).pinned, true);
  assert.equal(read(sessionFile('bad')).pinned, true);
  assert.equal(read(sessionFile('bad')).ccSessionId, 'cc-bad', '原生会话号从总表那条带回来');
  const kept = names(path.join(dataDir, 'sessions')).filter(n => n.startsWith('bad.json.corrupt-'));
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(dataDir, 'sessions', kept[0]), 'utf8'), '{"schemaVersion":1,"hubId":"b');
});

test('更高版本写的会话文件：跳过这一条、不覆盖，其他照常；直接写也不覆盖', async () => {
  reset();
  for (const s of [row('good'), row('new')]) sessionStore.saveSessionFile(s.hubId, s);
  const future = JSON.stringify({ schemaVersion: 99, hubId: 'new', title: '新版', extra: 1 });
  fs.writeFileSync(sessionFile('new'), future);
  const deps = persistDeps([row('good'), row('new')]);
  assert.equal(handlePersistSessions([row('good', { pinned: true }), row('new', { pinned: true })], [], deps), true);
  assert.equal(read(sessionFile('good')).pinned, true);
  sessionStore.saveSessionFile('new', row('new'));
  await sessionStore.markDirtyImmediate('new', row('new'));
  assert.equal(fs.readFileSync(sessionFile('new'), 'utf8'), future);
});

test('自动保存时一个会话文件被占用：只跳过它，下次保存补上；重启前的显式保存照旧报错', async () => {
  reset();
  for (const s of [row('good'), row('lock')]) sessionStore.saveSessionFile(s.hubId, s);
  const deps = persistDeps([row('good'), row('lock')]);
  const list = () => [row('good', { pinned: true }), row('lock', { pinned: true })];
  await busy(sessionFile('lock'), Infinity, () => {
    assert.throws(() => handlePersistSessions(list(), [], persistDeps([row('good'), row('lock')]), { deferStateSave: true }), { code: 'EBUSY' });
    assert.equal(handlePersistSessions(list(), [], deps), true);
  });
  assert.equal(read(sessionFile('lock')).pinned, false);
  assert.equal(handlePersistSessions(list(), [], deps), true);
  assert.equal(read(sessionFile('lock')).pinned, true, '占用解除后补上');
});

test('启动时坏掉的会话、群聊文件用总表里的写回；总表里没有的原样留着', () => {
  reset();
  sessionStore.saveSessionFile('s1', row('s1'));
  fs.writeFileSync(sessionFile('s2'), ''); fs.writeFileSync(sessionFile('orphan'), '\0\0\0');
  fs.mkdirSync(path.dirname(meetingFile('m1')), { recursive: true }); fs.writeFileSync(meetingFile('m1'), '{"schemaVersion":2,"id":"m1"');
  fs.writeFileSync(STATE, JSON.stringify(state([row('s1'), row('s2')], [{ id: 'm1', title: '群', subSessions: ['s1'], _timeline: [{ idx: 0, sid: 'u', ts: 1, text: '你好' }], updatedAt: 5 }])));
  const healed = stateStore.loadAndSelfHeal({ sessionStore, meetingStore });
  assert.deepEqual(healed.sessions.map(s => s.hubId), ['s1', 's2']);
  assert.equal(sessionStore.loadSessionFile('s2', { strict: true }).ccSessionId, 'cc-s2', '唤醒读得到了');
  assert.equal(meetingStore.loadMeetingFile('m1', { strict: true })._timeline[0].text, '你好');
  assert.equal(fs.readFileSync(sessionFile('orphan'), 'utf8'), '\0\0\0');
  assert.equal(names(path.join(dataDir, 'sessions')).filter(n => n.includes('.corrupt-')).length, 1);
});

test('软件开着时文件坏了，唤醒会话照样读得到；内存里的群聊也写得回去', async () => {
  reset();
  sessionStore.saveSessionFile('w', row('w')); fs.writeFileSync(sessionFile('w'), '{');
  assert.throws(() => sessionStore.loadSessionFile('w', { strict: true }), SyntaxError);
  const src = fs.readFileSync(path.join(__dirname, '../main/ipc/resume-session-handlers.js'), 'utf8');
  const load = vm.runInNewContext(src.match(/const loadSavedSession = ([\s\S]*?\|\| null \}\));/)[1],
    { require: () => sessionStore, deps: { getLastPersistedSessions: () => [row('w')] } });
  assert.equal(load('w').ccSessionId, 'cc-w');
  assert.equal(load('w').ccSessionId, 'cc-w', '写回后第二次读也有');
  meetingStore.saveMeetingFile('mw', { id: 'mw', title: '群', _timeline: [] }); fs.writeFileSync(meetingFile('mw'), '{');
  meetingStore.markDirty('mw', { id: 'mw', title: '群', _timeline: [{ idx: 0, sid: 'u', ts: 1, text: 'hi' }], _nextIdx: 1, _timelineLoaded: true });
  await meetingStore.flushPending();
  assert.equal(meetingStore.loadMeetingFile('mw')._timeline.length, 1);
});

test('运行中保存遇到 state.json 短暂占用：等一下照常合并，另一窗口新建的不丢', async () => {
  for (const how of ['sync', 'async']) {
    reset();
    fs.writeFileSync(STATE, JSON.stringify(state([row('a'), row('b')], [{ id: 'm', title: '群', subSessions: ['a'], updatedAt: 9 }])));
    const hits = await busy(STATE, 2, () => how === 'sync' ? stateStore.save(state([row('b')]), { sync: true }) : stateStore.saveForRestart(state([row('b')])), 'EPERM');
    assert.equal(hits, 2);
    assert.deepEqual(read(STATE).sessions.map(s => s.hubId), ['a', 'b'], how);
    assert.equal(read(STATE).meetings.length, 1);
    assert.equal(names().some(n => n.includes('.corrupt-')), false, '占用不是损坏');
  }
});

test('state.json 一直被占用：放弃这次保存、报告失败，原文件一个字节不动', async () => {
  reset();
  const text = JSON.stringify(state([row('a'), row('b')])); fs.writeFileSync(STATE, text);
  for (const code of ['EBUSY', 'EACCES']) await busy(STATE, Infinity, async () => {
    await assert.rejects(stateStore.saveForRestart(state([row('b')])), { code });
    assert.throws(() => stateStore.save(state([row('b')]), { sync: true, strict: true }), { code });
    assert.doesNotThrow(() => stateStore.save(state([row('b')]), { sync: true }));
  }, code);
  assert.equal(fs.readFileSync(STATE, 'utf8'), text);
});

test('启动时 state.json 短暂占用照常读；一直占用就不写盘、不拿旧备份顶替，之后保存仍与盘上合并', async () => {
  reset();
  const text = JSON.stringify(state([row('now'), row('nofile')])), old = JSON.stringify(state([row('deleted')]));
  const put = () => { fs.writeFileSync(STATE, text); fs.writeFileSync(BAK, old); fs.writeFileSync(path.join(dataDir, 'session-tail-recovery.json'), '{}'); };
  put();
  await busy(STATE, 3, () => assert.deepEqual(stateStore.loadAndSelfHeal({ sessionStore, meetingStore }).sessions.map(s => s.hubId), ['now', 'nofile']));
  reset(); put(); sessionStore.saveSessionFile('now', row('now'));
  let boot;
  await busy(STATE, Infinity, () => { boot = stateStore.loadAndSelfHeal({ sessionStore, meetingStore }); });
  assert.deepEqual(boot.sessions.map(s => s.hubId), ['now'], '从各自文件里先开起来，没有旧备份里已删的');
  assert.equal(boot.storageWriteError.code, 'EBUSY', '交给 main.js 已有的占用提示和重试');
  assert.equal(fs.readFileSync(STATE, 'utf8'), text);
  assert.equal(stateStore.lastLoadRecovery(), null);
  await stateStore.saveForRestart(state(boot.sessions));
  assert.deepEqual(read(STATE).sessions.map(s => s.hubId).sort(), ['nofile', 'now']);
});

test('升级后首次启动赶上占用：不登记「已核对」，随后的保存不覆盖 .bak，下次启动照样找回', async () => {
  // 找回的起点：型号已从目录下架的会话（同 unit-20261230-history-restore）
  const lost = row('gone', { kind: 'codex', currentModel: { id: 'GLM-5.2-WX', displayName: 'GLM-5.2-WX' }, companyRoute: 'proxy', companyProxyAccount: 'personal', codexSid: 'x' });
  const offline = () => require('../core/company-proxy/model-catalog.cjs').writeCache(dataDir, { schema: 1, accounts: { personal: { at: Date.now(), models: [{ id: 'deepseek-v4.1-flash-1214', label: 'a', menuId: 'a' }] } } });
  for (const file of [STATE, BAK]) {
    reset(); offline();
    fs.writeFileSync(STATE, JSON.stringify(state([row('keep')]))); fs.writeFileSync(BAK, JSON.stringify(state([row('keep'), lost, row('tail')])));
    await busy(file, Infinity, () => stateStore.loadAndSelfHeal({ sessionStore, meetingStore }));
    assert.equal(names().includes('session-tail-recovery.json'), false);
    await stateStore.saveForRestart(state([row('keep')]));
    assert.equal(read(BAK).sessions.length, 3, '.bak 还是升级前那份');
    stateStore._resetBackupForTest();
    assert.deepEqual(stateStore.loadAndSelfHeal({ sessionStore, meetingStore }).sessions.map(s => s.hubId), ['keep', 'gone', 'tail'], path.basename(file));
  }
});

test('升级后首次启动正常时：先另存 .bak 再轮换，当天首份备份是启动前的总表', () => {
  reset();
  fs.writeFileSync(STATE, JSON.stringify(state([row('keep')]))); fs.writeFileSync(BAK, JSON.stringify(state(rows(9))));
  stateStore.loadAndSelfHeal({ sessionStore, meetingStore });
  assert.equal(read(path.join(dataDir, layers('kept-')[0])).sessions.length, 9);
  assert.equal(read(path.join(dataDir, layers('daily-')[0])).sessions.length, 1);
});

test('每日首份备份：一天一份、当天不再覆盖、留最近 5 份；空总表不占名额；备份失败不挡保存', async () => {
  reset();
  fs.writeFileSync(STATE, JSON.stringify(state([]))); await stateStore.saveForRestart(state(rows(2)));
  assert.deepEqual(layers('daily-'), []);
  await stateStore.saveForRestart(state(rows(3)));
  assert.equal(layers('daily-').length, 1);
  await stateStore.saveForRestart(state(rows(4)));
  assert.equal(read(path.join(dataDir, layers('daily-')[0])).sessions.length, 2, '当天第一份不被后来的覆盖');
  for (let d = 1; d <= 6; d++) fs.writeFileSync(`${BAK}.daily-2026010${d}`, '{}');
  fs.writeFileSync(`${BAK}.daily-note`, 'x');
  fs.rmSync(path.join(dataDir, layers('daily-').find(n => !/2026010|note/.test(n))));
  stateStore._resetBackupForTest(); stateStore.load();
  await stateStore.saveForRestart(state(rows(5)));
  assert.equal(layers('daily-2').length, 5);
  assert.equal(layers('daily-2')[0], 'state.json.bak.daily-20260103');
  assert.ok(names().includes('state.json.bak.daily-note'), '不认识的文件不删');
  for (const n of layers('daily-')) fs.rmSync(path.join(dataDir, n));
  stateStore._resetBackupForTest(); stateStore.load();
  const copy = fs.promises.copyFile; fs.promises.copyFile = async () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
  try { await stateStore.saveForRestart(state(rows(6))); } finally { fs.promises.copyFile = copy; }
  assert.equal(read(STATE).sessions.length, 6);
  assert.equal(names().some(n => n.endsWith('.tmp')), false);
});

test('骤减前副本：少 5 条以上且超过 20% 才留，不受 10 分钟限频，留最近 5 份；同步、异步都留', async () => {
  reset();
  const drop = async (from, to, sync) => {
    const all = rows(from); fs.writeFileSync(STATE, JSON.stringify(state(all)));
    for (const s of all.slice(to)) stateStore.markRemovedSession(s.hubId);
    if (sync) stateStore.save(state(all.slice(0, to)), { sync: true }); else await stateStore.saveForRestart(state(all.slice(0, to)));
    assert.equal(read(STATE).sessions.length, to, '不拦删除');
  };
  await drop(50, 46); await drop(50, 40); await drop(10, 6);
  assert.deepEqual(layers('before-drop-'), []);
  await drop(50, 2); await drop(51, 2, true);
  assert.deepEqual(layers('before-drop-').map(n => read(path.join(dataDir, n)).sessions.length), [50, 51]);
  for (let i = 0; i < 5; i++) await drop(60 + i, 3);
  assert.deepEqual(layers('before-drop-').map(n => read(path.join(dataDir, n)).sessions.length), [60, 61, 62, 63, 64]);
});

test('磁盘满时退出：三层都如实报错，待写的群聊留着，腾出空间后还能写出', async () => {
  reset();
  sessionStore.markDirty('q', row('q'));
  meetingStore.markDirty('mq', { id: 'mq', title: '群', subSessions: ['q'], _timeline: [{ idx: 0, sid: 'u', ts: 1, text: '结论' }], _nextIdx: 1, _timelineLoaded: true });
  const write = fs.writeFileSync;
  fs.writeFileSync = function (f, ...a) { if (String(f).endsWith('.tmp')) throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' }); return write.call(this, f, ...a); };
  try {
    await assert.rejects(meetingStore.flushAll({ strict: true }), /ENOSPC/);
    await assert.rejects(sessionStore.flushAll({ strict: true }), /ENOSPC/);
    assert.throws(() => stateStore.save(state([row('q')]), { sync: true, strict: true }), /ENOSPC/);
    await meetingStore.flushAll(); // 不带 strict 的老调用方照旧不抛
  } finally { fs.writeFileSync = write; }
  await meetingStore.flushAll({ strict: true }); await sessionStore.flushAll({ strict: true });
  assert.equal(read(meetingFile('mq'))._timeline[0].text, '结论');
  assert.equal(read(sessionFile('q')).hubId, 'q');
});

test('退出收尾没存上：更新后重启被取消，普通关窗照样退得掉', async () => {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8').replace(/\r\n/g, '\n');
  const cleanup = main.slice(main.indexOf('  try {\n    ', main.indexOf("capture('usage-cache', () => flushUsageCacheSync())")), main.indexOf('  // 2026-05-16 maintainer：清理自己的控制文件'));
  const begin = main.slice(main.indexOf('function beginGracefulHubShutdown('), main.indexOf('// 系统关机、注销或升级重启'));
  assert.ok(cleanup.length > 200 && begin.length > 200);
  const full = async () => { throw new Error('ENOSPC'); };
  for (const restart of [false, true]) {
    const counts = { quit: 0, restore: 0, relaunch: 0 }; let flag;
    const context = vm.createContext({ console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, process: {}, global: {},
      quitWaiter: null, meetingQuitGate: { disarm() {} }, shutdownDrainPromise: null, shutdownDrainState: 'idle', shutdownForRestart: false,
      require: () => ({ shutdownTempServes() {}, resumeTempServes() {}, waitForRemoteStops: async () => true, primeSnapshot: async () => {} }),
      flushRendererWorkscene: async () => {}, closeWindowsForShutdown: async () => {}, agentLeagueBridge: null, closeHookServerForShutdown() {},
      sessionManager: { disposeGracefully: async () => ({ safeToQuit: true, drainedPtyCount: 0, durationMs: 0 }) }, win32JobQos: { spareOfficeBeforeExit: async () => {} },
      restoreWindowAfterFailedShutdown: () => { counts.restore++; }, primeV8MemoryPoolForExit: () => ({ ok: true }), app: { quit: () => { counts.quit++; } },
      meetingStore: { flushAll: full }, sessionStore: { flushAll: async () => {} }, stateStore: { save: s => { flag = s.cleanShutdown; } },
      lastPersistedSessions: [], meetingManager: { getAllMeetings: () => [] }, _immersiveByMeeting: {} });
    vm.runInContext(`async function runFinalShutdownCleanup() { const errors = [];\n${cleanup}\nreturn { clean: errors.length === 0, errors }; }\n${begin}`, context);
    await context.beginGracefulHubShutdown('test', restart ? { beforeQuit: async () => { counts.relaunch++; } } : {});
    assert.equal(flag, false, '下次启动按非正常退出核对');
    assert.deepEqual(counts, restart ? { quit: 0, restore: 1, relaunch: 0 } : { quit: 1, restore: 0, relaunch: 0 });
  }
  assert.match(cleanup, /meetingStore\.flushAll\(\{ strict: true \}\)[\s\S]*sessionStore\.flushAll\(\{ strict: true \}\)[\s\S]*sync: true, strict: true/);
});

test('群聊删除撞上在途的异步写：写临时文件时、改名途中、删除标记已清，都不会写回来', async () => {
  for (const when of ['write', 'rename']) {
    reset();
    const id = 'del-' + when; meetingStore.saveMeetingFile(id, { id, title: '将删', _timeline: [] });
    const fn = when === 'write' ? 'writeFile' : 'rename', orig = fs.promises[fn]; let done = false;
    fs.promises[fn] = async function (...a) {
      const mine = !done && String(a[0]).includes(id);
      const r = when === 'write' ? await orig.apply(this, a) : null;
      if (mine) { done = true; meetingStore.cancelDirty(id); meetingStore.deleteMeetingFile(id); } // 总表的删除标记此刻可能已清，不依赖它
      return when === 'write' ? r : orig.apply(this, a);
    };
    try { meetingStore.markDirty(id, { id, title: '将删', _timeline: [], _timelineLoaded: true }); await meetingStore.flushPending(); } finally { fs.promises[fn] = orig; }
    assert.ok(done);
    assert.equal(fs.existsSync(meetingFile(id)), false, when);
    meetingStore.markDirty(id, { id, title: '恢复', _timeline: [], _timelineLoaded: true }); await meetingStore.flushPending();
    assert.equal(read(meetingFile(id)).title, '恢复', '删后重新建回来的照常写');
  }
});
