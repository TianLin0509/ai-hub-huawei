'use strict';
// Issue #96：CodeAgent 会话改名后，重启应用又回到旧名字。
// 用真实的 state-store / session-store / 持久化 IPC / 标题服务，在隔离数据目录里走一遍
// 「改名 → 界面自动保存（带旧名）→ 退出落盘 → 重启加载 → 恢复会话」。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');

function freshModules() {
  for (const key of Object.keys(require.cache)) {
    if (/[\\/](core|main)[\\/]/.test(key) && !key.includes('node_modules')) delete require.cache[key];
  }
  return {
    stateStore: require('../core/state-store'), sessionStore: require('../core/session-store'), meetingStore: require('../core/meeting-store'),
    persistence: require('../main/ipc/persistence-handlers'), titleService: require('../main/session-title-service'),
  };
}

function wire(mods, live) {
  let sessions = [], meetings = [], sessionIds = new Set(), meetingIds = new Set();
  const { MeetingRoomManager } = require('../core/meeting-room');
  const sessionManager = {
    getSession: id => live.get(id),
    updateSessionMeta: (id, patch) => { const s = live.get(id); if (!s) return undefined; Object.assign(s, patch); return { ...s }; },
    renameSession: (id, title, opts = {}) => { const s = live.get(id); if (!s) return undefined; s.title = title; if (opts.userRenamed) s.userRenamed = true; return { ...s }; },
  };
  const deps = {
    stateStore: mods.stateStore, sessionStore: mods.sessionStore, meetingStore: mods.meetingStore, meetingManager: new MeetingRoomManager(),
    sessionManager, getLiveSession: id => live.get(id) || null, getImmersiveByMeeting: () => ({}),
    getLastPersistedSessions: () => sessions, setLastPersistedSessions: v => { sessions = v; },
    getLastPersistedSessionIds: () => sessionIds, setLastPersistedSessionIds: v => { sessionIds = v; },
    getLastPersistedMeetings: () => meetings, setLastPersistedMeetings: v => { meetings = v; },
    getLastPersistedMeetingIds: () => meetingIds, setLastPersistedMeetingIds: v => { meetingIds = v; },
  };
  const handlers = new Map(), listeners = new Map();
  mods.persistence.registerPersistenceIpc({ handle: (n, fn) => handlers.set(n, fn), on: (n, fn) => listeners.set(n, fn) }, deps);
  return { deps, handlers, listeners, service: mods.titleService.createTitleService(deps), seed(rows) { sessions = rows; sessionIds = new Set(rows.map(r => r.hubId)); } };
}

test('#96 CodeAgent 会话改名后经自动保存、退出落盘、重启加载仍是新名字', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-96-'));
  const previousDir = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  t.after(() => { if (previousDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = previousDir; fs.rmSync(dataDir, { recursive: true, force: true }); });
  const id = 'ca-96-session';
  const original = { hubId: id, kind: 'codeagent', title: '查一下调度权重', autoTitleGenerated: true, cwd: dataDir, status: 'idle', lastMessageTime: Date.now() - 1000, ccSessionId: '11111111-2222-3333-4444-555555555555' };

  // 第一次运行：会话在跑，界面已自动保存过一次。
  let mods = freshModules();
  const live = new Map([[id, { ...original, id }]]);
  let run = wire(mods, live);
  const rendererRow = () => ({ ...original, title: '查一下调度权重' }); // 界面里滞后的副本始终带旧名
  run.listeners.get('persist-sessions')({ sender: {} }, [rendererRow()], []);
  await mods.sessionStore.flushPending(); await mods.stateStore.flushPending();

  const result = await run.service.rename({ type: 'session', id, title: '我的新名字' });
  assert.equal(result.ok, true);
  run.listeners.get('persist-sessions')({ sender: {} }, [rendererRow()], []);
  // 退出：会话已关闭（不在内存），界面最后一次整份保存仍带旧名。
  live.clear();
  await run.handlers.get('persist-sessions:flush')({ sender: {} }, [rendererRow()], []);
  mods.sessionStore.flushAll(); await mods.meetingStore.flushAll();

  // 重启
  mods = freshModules();
  const boot = mods.stateStore.loadAndSelfHeal({ sessionStore: mods.sessionStore, meetingStore: mods.meetingStore });
  const row = boot.sessions.find(s => s.hubId === id);
  assert.equal(row.title, '我的新名字', 'state 合并结果');
  assert.equal(row.userRenamed, true);
  assert.equal(mods.sessionStore.loadSessionFile(id).title, '我的新名字', '会话存档');
  run = wire(mods, new Map());
  run.seed(boot.sessions);
  // 重启后的第一次界面自动保存（界面从休眠记录建出来，带的是 boot 的名字）
  run.listeners.get('persist-sessions')({ sender: {} }, boot.sessions.map(s => ({ ...s })), []);
  await mods.sessionStore.flushPending(); await mods.stateStore.flushPending();
  mods.sessionStore.flushAll();
  assert.equal(mods.sessionStore.loadSessionFile(id).title, '我的新名字');
});

test('#96 群聊改名后经自动保存、退出落盘、重启加载仍是新名字', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-96m-'));
  const previousDir = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  t.after(() => { if (previousDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = previousDir; fs.rmSync(dataDir, { recursive: true, force: true }); });
  let mods = freshModules();
  let run = wire(mods, new Map());
  const meeting = run.deps.meetingManager.createMeeting({ title: '群聊 #1' });
  const id = meeting.id;
  const rendererMeeting = () => ({ ...run.deps.meetingManager.getMeeting(id), title: '群聊 #1', userRenamed: false });
  run.listeners.get('persist-sessions')({ sender: {} }, [], [rendererMeeting()]);
  await mods.meetingStore.flushPending(); await mods.stateStore.flushPending();
  assert.equal((await run.service.rename({ type: 'meeting', id, title: '调度周会' })).ok, true);
  run.listeners.get('persist-sessions')({ sender: {} }, [], [rendererMeeting()]);
  await run.handlers.get('persist-sessions:flush')({ sender: {} }, [], [rendererMeeting()]);
  await mods.meetingStore.flushAll();
  mods = freshModules();
  const boot = mods.stateStore.loadAndSelfHeal({ sessionStore: mods.sessionStore, meetingStore: mods.meetingStore });
  const row = boot.meetings.find(m => m.id === id);
  assert.equal(row.title, '调度周会');
  assert.equal(row.userRenamed, true);
});

test('#96 休眠的 CodeAgent 会话改名后重启仍是新名字', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-96d-'));
  const previousDir = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  t.after(() => { if (previousDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = previousDir; fs.rmSync(dataDir, { recursive: true, force: true }); });
  const id = 'ca-96-dormant';
  const original = { hubId: id, kind: 'codeagent', title: '查一下调度权重', autoTitleGenerated: true, cwd: dataDir, lastMessageTime: Date.now() - 1000, updatedAt: Date.now() - 1000 };
  let mods = freshModules();
  mods.sessionStore.saveSessionFile(id, original);
  await mods.stateStore.saveForRestart({ version: 1, sessions: [original], meetings: [] });
  mods = freshModules();
  let boot = mods.stateStore.loadAndSelfHeal({ sessionStore: mods.sessionStore, meetingStore: mods.meetingStore });
  let run = wire(mods, new Map());
  run.seed(boot.sessions);
  const rendererRow = () => ({ ...original, status: 'dormant' });
  run.listeners.get('persist-sessions')({ sender: {} }, [rendererRow()], []);
  assert.equal((await run.service.rename({ type: 'session', id, title: '我的新名字' })).ok, true);
  run.listeners.get('persist-sessions')({ sender: {} }, [rendererRow()], []);
  await run.handlers.get('persist-sessions:flush')({ sender: {} }, [rendererRow()], []);
  mods.sessionStore.flushAll();
  mods = freshModules();
  boot = mods.stateStore.loadAndSelfHeal({ sessionStore: mods.sessionStore, meetingStore: mods.meetingStore });
  assert.equal(boot.sessions.find(s => s.hubId === id).title, '我的新名字');
  assert.equal(mods.sessionStore.loadSessionFile(id).title, '我的新名字');
});

// ---- 桌宠改名（反馈雷达把 #96 归到桌宠） ----
function petTab({ petName = '旧名', holdFirst = false } = {}) {
  const { mountPetSettingsTab } = require('../renderer/hub-pet/pet-settings-tab');
  const listeners = {}, writes = [];
  const nameEl = { value: petName, selectionStart: 0, selectionEnd: 0, focus() {}, setSelectionRange() {}, closest: s => s.includes('data-pet-name') ? nameEl : null };
  const container = { classList: { add() {} }, isConnected: true, innerHTML: '', addEventListener: (k, f) => { listeners[k] = f; }, querySelector: () => nameEl };
  const data = { available: true, settings: { enabled: true, mode: 'gentle', petName, talkPrefs: {} }, roles: [], modes: [] };
  let release = null;
  const ipc = { on() {}, invoke: async (channel, patch) => {
    if (channel === 'hub-pet:set-settings') {
      writes.push(patch);
      if (holdFirst && writes.length === 1) await new Promise(r => { release = r; });
      if (typeof patch.petName === 'string') data.settings = { ...data.settings, petName: patch.petName };
      return data;
    }
    return channel === 'hub-pet:get-settings' ? data : { roles: [], state: {} };
  } };
  mountPetSettingsTab(container, { ipcRenderer: ipc, window: {}, document: { activeElement: null } });
  return { listeners, writes, nameEl, release: () => release && release() };
}
const tick = () => new Promise(r => setTimeout(r, 5));

test('#96 桌宠：名字打完直接离开输入框（change）也会保存；没改就不写', async () => {
  const h = petTab();
  await tick();
  h.listeners.change({ target: h.nameEl });
  await tick();
  assert.deepEqual(h.writes, [], '名字没变不写盘');
  h.nameEl.value = '团子';
  h.listeners.change({ target: h.nameEl });
  await tick();
  assert.deepEqual(h.writes, [{ petName: '团子' }]);
});

test('#96 桌宠：别的设置正在保存时点「保存」名字，不再被丢掉，排队接着存', async () => {
  const h = petTab({ holdFirst: true });
  await tick();
  h.listeners.click({ target: { closest: () => ({ dataset: { pet: 'mode', id: 'lively' }, disabled: false }) } });
  await tick();
  h.nameEl.value = '团子';
  h.listeners.click({ target: { closest: () => ({ dataset: { pet: 'saveName' }, disabled: false }) } });
  await tick();
  assert.deepEqual(h.writes, [{ mode: 'lively' }], '第一笔还在保存');
  h.release();
  await tick(); await tick();
  assert.deepEqual(h.writes, [{ mode: 'lively' }, { petName: '团子' }]);
});

test('#96 桌宠：名字写进 hub-pet.json，重新打开（重启）读回来还是新名字', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-96p-'));
  try {
    const { createSettingsStore } = require('../core/hub-pet/settings');
    const a = createSettingsStore({ dataDir, company: true, logger: { warn() {} } });
    a.update({ petName: '团子' });
    a.update({ talkRecent: ['x'] });
    const b = createSettingsStore({ dataDir, company: true, logger: { warn() {} } });
    assert.equal(b.get().petName, '团子');
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('#96 会话原地改建（成员立即重启 / 卡片回终端）带上用户起的名字与标题版本', async () => {
  const { SessionManager } = require('../core/session-manager');
  const created = [];
  const self = {
    sessions: new Map(),
    _serveFallbackTransit: new Map([['S', { info: { id: 'S', kind: 'codeagent', title: '我的新名字', userRenamed: true, titleRevision: 3 } }]]),
    createSession: (kind, opts) => { created.push(opts); return { id: 'S', ...opts }; },
  };
  await SessionManager.prototype.replaceServeWithPty.call(self, 'S', 'codeagent', { title: '旧名', cwd: 'C:/w' }, { allowMissing: true });
  assert.equal(created[0].title, '我的新名字');
  assert.equal(created[0].userRenamed, true);
  assert.equal(created[0].titleRevision, 3);
  // 没改过名的会话：照旧用调用方给的标题，不加标记
  created.length = 0;
  self._serveFallbackTransit.get('S').info = { id: 'S', kind: 'codeagent', title: 'CodeAgent 1' };
  await SessionManager.prototype.replaceServeWithPty.call(self, 'S', 'codeagent', { title: 'CodeAgent 1' }, { allowMissing: true });
  assert.equal(created[0].userRenamed, undefined);
  // 群聊成员名同步：带着 userRenamed 的会话不再被改回「成员 N · 群名」
  const { meetingMemberTitlePatch } = require('../core/meeting-member-titles');
  const meeting = { id: 'm1', title: '调度周会', subSessions: ['S'] };
  assert.equal(meetingMemberTitlePatch({ id: 'S', meetingId: 'm1', title: '我的新名字', userRenamed: true }, meeting), null);
  assert.ok(meetingMemberTitlePatch({ id: 'S', meetingId: 'm1', title: '我的新名字' }, meeting), '旧行为：丢了标记就被改名');
});

// ---- 返工（2026-12-09 审查 P1-2）：保存进行中来的任何修改都合并排队；名字不重复写；输入法未确认就点走也存 ----
test('#96 返工：改完名字直接点别的开关——名字先存，开关那次修改排队接着存，不被吃掉', async () => {
  const h = petTab({ holdFirst: true });
  await tick();
  h.nameEl.value = '团子';
  h.listeners.change({ target: h.nameEl });            // mousedown 失焦 → change 先存名字（卡住）
  h.listeners.click({ target: { closest: () => ({ dataset: { pet: 'mode', id: 'lively' }, disabled: false }) } });
  await tick();
  assert.deepEqual(h.writes, [{ petName: '团子' }]);
  h.release();
  await tick(); await tick();
  assert.deepEqual(h.writes, [{ petName: '团子' }, { mode: 'lively' }]);
});

test('#96 返工：改完名字直接点「保存」——只写一次，不重复保存', async () => {
  const h = petTab({ holdFirst: true });
  await tick();
  h.nameEl.value = '团子';
  h.listeners.change({ target: h.nameEl });
  h.listeners.click({ target: { closest: () => ({ dataset: { pet: 'saveName' }, disabled: false }) } });
  h.release();
  await tick(); await tick(); await tick();
  assert.deepEqual(h.writes, [{ petName: '团子' }]);
});

test('#96 返工：中文输入法没按回车直接点走（change 先于 compositionend 的清理）也会保存', async () => {
  const h = petTab();
  await tick();
  h.listeners.compositionstart({ target: h.nameEl });
  h.nameEl.value = '团子';
  h.listeners.compositionend({ target: h.nameEl });     // 清理是延迟的，下一行 change 到达时仍在「输入中」
  h.listeners.change({ target: h.nameEl });
  await tick();
  assert.deepEqual(h.writes, [{ petName: '团子' }]);
});
