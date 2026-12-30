'use strict';
// 2026-12-30 反馈「部分群聊成员丢失、删除成员不起作用」：重启后群状态、休眠成员移除、丢失成员占位与最后一位保护。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-members-'));
process.env.CLAUDE_HUB_DATA_DIR = dataDir; process.env.AI_HUB_DATA_DIR = dataDir;
test.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 句柄晚释放 */ } });

const groupchat = require('../core/group-chat-orchestrator');
const stateStore = require('../core/state-store');
const sessionStore = require('../core/session-store');
const { MeetingRoomManager } = require('../core/meeting-room');
const { registerMeetingIpc } = require('../main/ipc/meeting-handlers');
const { handlePersistSessions } = require('../main/ipc/persistence-handlers');
stateStore.setSaveMinInterval(0);

const row = (id, meetingId) => ({ hubId: id, kind: 'codeagent', title: '成员 ' + id, meetingId, status: 'dormant', updatedAt: 5 });

// 真实的群聊管理、移除接口、会话文件和总表；会话都在休眠（不在运行表里）。
function room(id, members, { known = members, live = [] } = {}) {
  const manager = new MeetingRoomManager();
  const slotSpecs = members.map((_, i) => ({ memberId: 'm' + (i + 1), kind: 'codeagent' }));
  manager.restoreMeeting({ id, title: '老群', groupChat: true, subSessions: members.slice(), participants: members.map((_, i) => i), slotSpecs });
  const rows = known.map(sid => row(sid, id));
  for (const r of rows) sessionStore.saveSessionFile(r.hubId, r);
  const h = { manager, rows, ids: new Set(known), meetings: manager.getAllMeetings(), meetingIds: new Set([id]), closed: [], sent: [] };
  const sessionManager = { _persistedUiInputs: new Map(), getSession: sid => (live.includes(sid) ? { id: sid, kind: 'codeagent' } : undefined),
    markSessionDeleted() {}, closeSession: sid => h.closed.push(sid),
    _openOwners: () => ({ owner: () => null, editSessions: (_ids, fn) => fn(), editClosed: (_id, fn) => fn() }) };
  const handlers = new Map();
  registerMeetingIpc({ handle: (n, fn) => handlers.set(n, fn), on() {} }, { meetingManager: manager, sessionManager, sessionStore, stateStore, groupchat,
    getHubDataDir: () => dataDir, getLastPersistedSessions: () => h.rows, sendToRenderer: (...a) => h.sent.push(a),
    forgetPersistedSession: sid => { h.rows = h.rows.filter(s => s.hubId !== sid); h.ids.delete(sid); } });
  h.remove = (sessionId, extra = {}) => handlers.get('remove-meeting-sub')({}, { meetingId: id, sessionId, ...extra });
  h.subs = () => manager.getMeeting(id).subSessions;
  // 界面自动保存：list 是界面里还有的会话。
  h.autosave = list => handlePersistSessions(list.map(s => ({ ...s })), manager.getAllMeetings(), { getImmersiveByMeeting: () => ({}), meetingManager: manager,
    meetingStore: { markDirty() {}, saveMeetingFile() {}, deleteMeetingFile() {} }, sessionManager, sessionStore, stateStore,
    getLastPersistedMeetingIds: () => h.meetingIds, setLastPersistedMeetingIds: v => { h.meetingIds = v; }, getLastPersistedMeetings: () => h.meetings, setLastPersistedMeetings: v => { h.meetings = v; },
    getLastPersistedSessionIds: () => h.ids, setLastPersistedSessionIds: v => { h.ids = v; }, getLastPersistedSessions: () => h.rows, setLastPersistedSessions: v => { h.rows = v; } });
  h.saved = async () => { await stateStore.flushPending(); return JSON.parse(fs.readFileSync(stateStore.STATE_FILE, 'utf8')).sessions.map(s => s.hubId).filter(s => members.includes(s)); };
  return h;
}

test('同一轮的后续步骤途中退出：重启后群回到空闲，成员能移除，那一轮的回答还在', async () => {
  const before = groupchat.getOrchestrator(dataDir, 'm-stuck');
  const run = before.beginTurn('第一轮');
  before.completeTurn(1, '第一轮', [{ sid: 'k1', memberId: 'm1', speaker: '成员1', text: '回答1', status: 'completed', promptDelivered: true }], { runId: run.runId });
  before.beginTurn('请评审', { turnNum: 1, appendUserMessage: false, dispatchMode: 'serial' });
  assert.equal(before.getState().currentMode, 'group');
  before.flushPendingSave?.();
  groupchat._private.resetCache();
  const h = room('m-stuck', ['k1', 'k2']);
  assert.equal(groupchat.getOrchestrator(dataDir, 'm-stuck').getState().currentMode, 'idle');
  assert.equal(groupchat.getOrchestrator(dataDir, 'm-stuck').getState().turns.length, 1);
  assert.equal((await h.remove('k2')).ok, true);
  assert.deepEqual(h.subs(), ['k1']);
});

test('正在跑的轮次照旧不能移除成员', async () => {
  const h = room('m-running', ['r1', 'r2']);
  groupchat.getOrchestrator(dataDir, 'm-running').beginTurn('在跑');
  assert.deepEqual(await h.remove('r2'), { ok: false, reason: 'turn_in_progress' });
  assert.deepEqual(h.subs(), ['r1', 'r2']);
});

test('移除休眠成员后，自动保存和退出保存都不把它写回来', async () => {
  const h = room('m-dormant', ['d1', 'd2']);
  assert.equal((await h.remove('d2')).ok, true);
  assert.deepEqual(h.rows.map(s => s.hubId), ['d1'], '退出保存用的那份列表也去掉了它');
  assert.deepEqual(await h.saved(), ['d1']);
  h.autosave([row('d1', 'm-dormant')]);
  assert.deepEqual(await h.saved(), ['d1']);
  assert.equal(sessionStore.loadSessionFile('d2'), null);
  // 移除那一刻正好有一份旧快照在路上：下一次保存就纠正，文件也不留。
  h.autosave([row('d1', 'm-dormant'), row('d2', 'm-dormant')]);
  h.autosave([row('d1', 'm-dormant')]);
  assert.deepEqual(await h.saved(), ['d1']);
  assert.equal(sessionStore.loadSessionFile('d2'), null);
});

test('群成员栏移除成功后，界面同时从会话列表去掉它并保存', () => {
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
  const src = read('renderer/renderer.js'), at = src.indexOf('window.forgetRemovedMember = ');
  assert.ok(at > 0);
  const sessions = new Map([['a', {}], ['b', {}]]), calls = [], window = { localStorage: {} };
  const fakeRequire = () => ({ clearStoppedTurns() {}, removeSessionNotices: (_d, sid) => calls.push('notice ' + sid) });
  new Function('window', 'require', 'sessions', 'document', 'renderSessionList', 'schedulePersist', 'let activeSessionId = null;\n' + src.slice(at, src.indexOf('\n};', at) + 3))(
    window, fakeRequire, sessions, {}, () => calls.push('render'), () => calls.push('persist'));
  window.forgetRemovedMember('b');
  assert.deepEqual([...sessions.keys()], ['a']);
  assert.deepEqual(calls, ['notice b', 'render', 'persist']);
  const room = read('renderer/meeting-room.js'), fn = room.slice(room.indexOf('async function _handleGcMemberRemove'), room.indexOf('async function _handleGcPanelClick'));
  assert.ok(fn.indexOf('forgetRemovedMember?.(sid)') > fn.indexOf("'remove-meeting-sub'"));
});

const lost = require('../renderer/group-lost-members');
const readSrc = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');

test('三人群丢了两人：唯一还在的成员删不掉，丢失的位置能移除，下标跟着重排', async () => {
  const h = room('m-lost', ['s1', 's2', 's3'], { known: ['s2'] });
  assert.deepEqual(await h.remove('s2'), { ok: false, reason: 'last_member' });
  assert.deepEqual(h.subs(), ['s1', 's2', 's3'], '丢失的位置不自动清理');
  assert.equal((await h.remove('s1', { lost: true })).ok, true);
  assert.equal((await h.remove('s3', { lost: true })).ok, true);
  const m = h.manager.getMeeting('m-lost');
  assert.deepEqual([m.subSessions, m.participants, m.slotSpecs.map(s => s.memberId)], [['s2'], [0], ['m2']]);
  assert.deepEqual(h.closed, [], '没有关掉还在的会话');
  assert.ok(sessionStore.loadSessionFile('s2'));
  assert.deepEqual(await h.remove('s2'), { ok: false, reason: 'last_member' });
});

test('还有两位成员在时照常移除；全部丢失时留最后一个位置', async () => {
  const h = room('m-two', ['t1', 't2', 't3'], { known: ['t1'], live: ['t2'] });
  assert.equal((await h.remove('t2')).ok, true, '正在运行、还没存盘的成员也算在');
  assert.deepEqual(h.closed, ['t2']);
  assert.deepEqual(await h.remove('t1'), { ok: false, reason: 'last_member' });
  const all = room('m-all', ['u1', 'u2'], { known: [] });
  assert.equal((await all.remove('u1', { lost: true })).ok, true);
  assert.deepEqual(await all.remove('u2', { lost: true }), { ok: false, reason: 'last_member' });
});

test('界面误以为丢失、会话其实还在：不移除也不删文件；读不出来的会话文件留着', async () => {
  const h = room('m-mis', ['v1', 'v2'], { known: ['v1', 'v2'] });
  h.rows = h.rows.filter(s => s.hubId !== 'v2');
  assert.deepEqual(await h.remove('v2', { lost: true }), { ok: false, reason: 'member_available' });
  assert.ok(sessionStore.loadSessionFile('v2'));
  const file = path.join(dataDir, 'sessions', 'v2.json');
  assert.ok(fs.existsSync(file));
  fs.writeFileSync(file, '{坏了');
  assert.equal((await h.remove('v2', { lost: true })).ok, true);
  assert.ok(fs.existsSync(file));
});

test('人数按还在的成员算；重启中短暂离开列表的不算丢失', () => {
  const m = { subSessions: ['a', 'b', 'c'], participants: [0, 1, 2], slotSpecs: [{ memberId: 'm1' }, { memberId: 'm4', kind: 'claude-resume' }] };
  const sessions = new Map([['a', {}]]);
  assert.deepEqual(lost.memberCounts(m, sessions), { total: 1, selected: 1 });
  assert.deepEqual(lost.memberCounts({ ...m, participants: null }, sessions), { total: 1, selected: 1 });
  assert.deepEqual(lost.memberCounts({ ...m, participants: [1] }, sessions), { total: 1, selected: 0 });
  assert.deepEqual(lost.lostSlots(m, sessions).map(s => [s.sid, s.slotIndex, s.memberId, s.kind]), [['b', 1, 'm4', 'claude'], ['c', 2, 'm3', '']]);
  assert.deepEqual(lost.lostSlots(m, sessions, new Set(['b'])).map(s => s.sid), ['c']);
});

test('群成员栏：丢失的成员一行占位可移除，历史会话没放完时不判断丢失', () => {
  const src = readSrc('renderer/meeting-room.js');
  const cut = name => { const at = src.indexOf(`  function ${name}(`); return src.slice(at, src.indexOf('\n  }\n', at) + 4); };
  const env = { complete: false };
  const api = new Function('GroupLostMembers', 'sessions', 'dormantHydration', '_seenMemberSids', 'escapeHtml', 'getKindLabel', '_groupLogoSrc',
    `${cut('_getGcLostSlots')}\n${cut('_lostMemberRowHtml')}\nreturn { _getGcLostSlots, _lostMemberRowHtml };`)(
    lost, new Map([['a', {}]]), env, new Set(), String, k => k, k => k + '.png');
  const m = { groupChat: true, subSessions: ['a', 'b'], slotSpecs: [{}, { memberId: 'm2', kind: 'claude' }] };
  assert.deepEqual(api._getGcLostSlots(m), []);
  env.complete = true;
  const [slot] = api._getGcLostSlots(m);
  const html = api._lostMemberRowHtml(slot, 'idle', 2);
  assert.match(html, /会话已丢失/); assert.match(html, /@m2 · claude/);
  assert.match(html, /data-gc-member-remove-sid="b" data-gc-member-lost="1"/); assert.doesNotMatch(html, /disabled/);
  assert.match(api._lostMemberRowHtml(slot, 'group', 2), /disabled/);
  assert.match(api._lostMemberRowHtml(slot, 'idle', 1), /disabled/);
});
