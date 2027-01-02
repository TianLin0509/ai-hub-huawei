'use strict';
// 负责人 #1075 方案 A：群聊「最近删除」。真实的 main/ipc/meeting-handlers.js（close-meeting / meeting-trash:*）、
// 真实的 MeetingRoomManager、meeting-store、session-store、state-store、群聊编排状态，数据全在临时目录。
// 「重启 Hub」用一个新的 node 进程跑真实的 state-store.loadAndSelfHeal 来模拟（进程内的删除标记随重启清空，和真机一样）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-trash-'));
process.env.CLAUDE_HUB_DATA_DIR = dataDir;
test.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows 句柄晚释放 */ } });

const ROOT = path.resolve(__dirname, '..');
const { MeetingRoomManager } = require('../core/meeting-room.js');
const meetingStore = require('../core/meeting-store.js');
const sessionStore = require('../core/session-store.js');
const stateStore = require('../core/state-store.js');
const groupchat = require('../core/group-chat-orchestrator.js');
const { SessionManager } = require('../core/session-manager.js');
const { registerMeetingIpc } = require('../main/ipc/meeting-handlers.js');

function setup(title) {
  const mm = new MeetingRoomManager();
  const meeting = mm.createMeeting({ groupChat: true, mode: 'general', title, workspace: dataDir });
  const sids = [`${title}-a`, `${title}-b`].map(s => s.replace(/[^A-Za-z0-9_-]/g, 'x'));
  for (const sid of sids) {
    mm.addSubSession(meeting.id, sid);
    sessionStore.saveSessionFile(sid, { hubId: sid, kind: 'codeagent', meetingId: meeting.id, title: '成员' + sid.slice(-1), cwd: dataDir, updatedAt: Date.now() });
  }
  meetingStore.saveMeetingFile(meeting.id, mm.getMeeting(meeting.id));
  // 总表里也登记上（模拟正常运行中存过盘）。
  stateStore.save({ version: 2, cleanShutdown: true, immersiveByMeeting: {},
    sessions: sids.map(sid => ({ hubId: sid, kind: 'codeagent', meetingId: meeting.id, title: '成员' + sid.slice(-1), updatedAt: Date.now() })),
    meetings: [{ ...mm.getMeeting(meeting.id), updatedAt: Date.now() }] }, { sync: true });
  const events = [];
  const ipc = { handle(name, fn) { this[name] = fn; }, on() {} };
  registerMeetingIpc(ipc, { getHubDataDir: () => dataDir, groupchat, meetingManager: mm, scenes: {}, sendToRenderer(ch, payload) { events.push({ ch, payload }); },
    sessionManager: new SessionManager(), sessionStore, stateStore, getLastPersistedSessions: () => [] });
  return { mm, meeting, sids, ipc, events };
}
// 新进程里跑真实的启动自愈，返回读到的群聊与会话。
function rebootAndHeal() {
  const script = `const ss=require(${JSON.stringify(path.join(ROOT, 'core/state-store.js'))});`
    + `const st=ss.loadAndSelfHeal({sessionStore:require(${JSON.stringify(path.join(ROOT, 'core/session-store.js'))}),meetingStore:require(${JSON.stringify(path.join(ROOT, 'core/meeting-store.js'))})});`
    + `process.stdout.write(JSON.stringify({meetings:st.meetings.map(m=>({id:m.id,title:m.title,subSessions:m.subSessions})),sessions:st.sessions.map(s=>s.hubId)}));`;
  return JSON.parse(execFileSync(process.execPath, ['-e', script], { env: { ...process.env, CLAUDE_HUB_DATA_DIR: dataDir }, windowsHide: true, encoding: 'utf8' }));
}

test('#1075 删除 → 进「最近删除」→ 恢复 → 即时推送左侧刷新 + 重启后自愈：群聊和成员都回来', async () => {
  const { mm, meeting, sids, ipc, events } = setup('trashA');
  const res = await ipc['close-meeting'](null, meeting.id, { confirmed: true });
  assert.equal(res, true);
  assert.equal(mm.getMeeting(meeting.id), null);
  assert.equal(meetingStore.meetingFileExists(meeting.id), false, '原处的群聊文件已删');
  assert.deepEqual(sids.map(sid => !!sessionStore.loadSessionFile(sid)), [false, false]);
  // 正常运行中随后的一次总表存盘（界面防抖存盘）：删掉的群聊和成员从总表里去掉。
  stateStore.save({ version: 2, cleanShutdown: true, immersiveByMeeting: {}, sessions: [], meetings: [] }, { sync: true });
  // 重启后（没恢复时）不会冒出来。
  const before = rebootAndHeal();
  assert.equal(before.meetings.some(m => m.id === meeting.id), false);
  // 最近删除里有它。
  const list = await ipc['meeting-trash:list']();
  const item = list.items.find(i => i.meetingId === meeting.id);
  assert.ok(item, JSON.stringify(list));
  assert.equal(item.title, 'trashA');
  assert.equal(item.daysLeft, 30);
  assert.deepEqual(item.members.map(m => m.sid).sort(), [...sids].sort());
  assert.equal(list.days, 30);
  // 恢复：放回原处，并立刻推送 meeting-restored 给渲染进程刷新左侧列表（#3435）。
  const restored = await ipc['meeting-trash:restore'](null, item.id);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.live, true);
  assert.match(restored.note, /已恢复「trashA」，已回到左侧/);
  const pushed = events.find(e => e.ch === 'meeting-restored' && e.payload?.meeting?.id === meeting.id);
  assert.ok(pushed, '恢复群聊后应立即推送 meeting-restored 事件刷新左侧列表');
  assert.deepEqual((pushed.payload.sessions || []).map(s => s.hubId).sort(), [...sids].sort());
  assert.equal(meetingStore.meetingFileExists(meeting.id), true);
  assert.deepEqual(sids.map(sid => !!sessionStore.loadSessionFile(sid)), [true, true]);
  assert.equal((await ipc['meeting-trash:list']()).items.some(i => i.id === item.id), false, '回收记录用掉了');
  const after = rebootAndHeal();
  const back = after.meetings.find(m => m.id === meeting.id);
  assert.ok(back, '重启自愈后群聊回来了');
  assert.deepEqual([...back.subSessions].sort(), [...sids].sort());
  for (const sid of sids) assert.ok(after.sessions.includes(sid), `成员 ${sid} 回来了`);
  // 再恢复一次同一条：记录已不在，明确报错，不乱写。
  const again = await ipc['meeting-trash:restore'](null, item.id);
  assert.equal(again.ok, false);
});

test('#1075 30 天自动清理：满 30 天的回收记录清掉，不满的保留；彻底删除立即清掉', async () => {
  const trash = require('../core/meeting-trash.js');
  const { meeting, ipc } = setup('trashB');
  await ipc['close-meeting'](null, meeting.id, { confirmed: true });
  const item = (await ipc['meeting-trash:list']()).items.find(i => i.meetingId === meeting.id);
  const day = 24 * 60 * 60 * 1000;
  assert.equal(trash.sweepExpired(dataDir, { now: item.deletedAt + 29 * day }), 0);
  assert.equal(trash.listTrash(dataDir, { now: item.deletedAt + 29 * day }).find(i => i.id === item.id)?.daysLeft, 1);
  assert.equal(trash.sweepExpired(dataDir, { now: item.deletedAt + 30 * day }), 1);
  assert.equal(trash.listTrash(dataDir).some(i => i.id === item.id), false);
  // 彻底删除
  const c = setup('trashC');
  await c.ipc['close-meeting'](null, c.meeting.id, { confirmed: true });
  const itemC = (await c.ipc['meeting-trash:list']()).items.find(i => i.meetingId === c.meeting.id);
  assert.equal((await c.ipc['meeting-trash:purge'](null, itemC.id)).ok, true);
  assert.equal((await c.ipc['meeting-trash:list']()).items.some(i => i.id === itemC.id), false);
  assert.equal((await c.ipc['meeting-trash:restore'](null, '../../etc')).ok, false, '编号不合法直接拒');
});

test('#1075 收不进「最近删除」就整件不删；原处已有同名文件时不覆盖', async () => {
  const { mm, meeting, ipc } = setup('trashD');
  const root = path.join(dataDir, 'trash');
  fs.rmSync(root, { recursive: true, force: true });
  fs.writeFileSync(root, '占位：让回收目录建不出来');
  try {
    const res = await ipc['close-meeting'](null, meeting.id, { confirmed: true });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'trash-failed');
    assert.ok(mm.getMeeting(meeting.id), '群聊还在');
    assert.equal(meetingStore.meetingFileExists(meeting.id), true);
  } finally { fs.rmSync(root, { force: true }); }
  await ipc['close-meeting'](null, meeting.id, { confirmed: true });
  const item = (await ipc['meeting-trash:list']()).items.find(i => i.meetingId === meeting.id);
  meetingStore.saveMeetingFile(meeting.id, { id: meeting.id, title: '同号的新群聊', subSessions: [] });
  const clash = await ipc['meeting-trash:restore'](null, item.id);
  assert.equal(clash.ok, false);
  assert.match(clash.message, /原处已经有同名文件/);
  assert.equal(meetingStore.loadMeetingFile(meeting.id).title, '同号的新群聊', '没覆盖');
});

test('#1075 界面：确认框写明可在「最近删除」恢复 30 天；恢复结果写明已回到左侧；左侧有「最近删除」入口', () => {
  const del = require('../renderer/groupchat-delete.js');
  const text = del.deleteMessage({ title: 'X', subSessions: [] }, new Map());
  assert.match(text, /可以在左侧「最近删除」里恢复 30 天/);
  const panel = require('../renderer/meeting-trash-panel.js');
  assert.match(panel.restoreOutcome({ ok: true, note: '已恢复「X」，已回到左侧。' }).text, /已回到左侧/);
  assert.match(panel.restoreOutcome({ ok: true, live: false }).text, /重启 Hub 后会出现在左侧/);
  assert.match(panel.restoreOutcome({ ok: false }).text, /回收记录还在/);
  const html = panel.rowsHtml([{ id: 'm-1-1700000000000', title: '群<b>', deletedAt: 1700000000000, members: [{ title: '甲' }], daysLeft: 12 }]);
  assert.match(html, /群&lt;b&gt;/);
  assert.match(html, /12 天后彻底清除/);
  assert.match(html, /data-trash-restore="m-1-1700000000000"/);
  assert.match(panel.rowsHtml([]), /最近没有删除的群聊/);
  assert.match(fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8'), /id="btn-meeting-trash"[^>]*>最近删除</);
});

// ── 负责人 #1099（m20 复审 3a799830c）──────────────────────────────────────────
// 界面迟到的一次存盘：快照里已经没有这个群聊和成员（上次存盘时还有）。用真实的 persist-sessions 处理。
function latePersist(mm, meetingId, sids) {
  // 快照里还有一个无关的会话（全空的快照会被整体拒收，测不到删除那一步）。
  const bystander = { hubId: 'bystander-1', kind: 'codeagent', title: '旁人', cwd: dataDir, updatedAt: Date.now() };
  let lastMeetingIds = new Set([meetingId]), lastSessionIds = new Set([...sids, 'bystander-1']);
  require('../main/ipc/persistence-handlers.js').handlePersistSessions([bystander], [], {
    sessionManager: new SessionManager(), meetingManager: mm, getImmersiveByMeeting: () => ({}),
    getLastPersistedMeetingIds: () => lastMeetingIds, getLastPersistedMeetings: () => [],
    getLastPersistedSessionIds: () => lastSessionIds, getLastPersistedSessions: () => [],
    setLastPersistedMeetingIds: ids => { lastMeetingIds = ids; }, setLastPersistedMeetings() {},
    setLastPersistedSessionIds: ids => { lastSessionIds = ids; }, setLastPersistedSessions() {},
    meetingStore, sessionStore, stateStore });
}

test('#1099 P0-2 删除后、界面那次存盘还没到就点了恢复：迟到的存盘不再把刚恢复的群聊和成员删掉，重启后都回来', async () => {
  const { mm, meeting, sids, ipc } = setup('trashRace');
  assert.equal(await ipc['close-meeting'](null, meeting.id, { confirmed: true }), true);
  const item = (await ipc['meeting-trash:list']()).items.find(i => i.meetingId === meeting.id);
  const restored = await ipc['meeting-trash:restore'](null, item.id);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  latePersist(mm, meeting.id, sids);
  assert.equal(meetingStore.meetingFileExists(meeting.id), true, '群聊文件还在');
  assert.deepEqual(sids.map(sid => !!sessionStore.loadSessionFile(sid)), [true, true], '成员文件还在');
  const after = rebootAndHeal();
  assert.ok(after.meetings.find(m => m.id === meeting.id), '重启后群聊回来了');
  for (const sid of sids) assert.ok(after.sessions.includes(sid), `成员 ${sid} 回来了`);
});

test('#1099 P1-4 删除时成员会话还没落盘（还在会话表里）：先写盘再进回收站，恢复重启后成员在；实在没有的恢复结果照实说', async () => {
  const mm = new MeetingRoomManager();
  const sm = new SessionManager();
  const meeting = mm.createMeeting({ groupChat: true, mode: 'general', title: '未落盘成员', workspace: dataDir });
  // 甲：活会话，盘上还没有文件；乙：既不在会话表也没文件（真的找不回）。
  mm.addSubSession(meeting.id, 'unflushed-a');
  sm.sessions.set('unflushed-a', { info: { id: 'unflushed-a', hubId: 'unflushed-a', kind: 'codeagent', meetingId: meeting.id, title: '甲', cwd: dataDir, status: 'idle' },
    pty: null, pendingTimers: [], lastOutputAt: Date.now(), lastInputAt: 0, agentTurnActive: false, confirmedExit: false });
  mm.addSubSession(meeting.id, 'gone-b');
  const ipc = { handle(name, fn) { this[name] = fn; }, on() {} };
  registerMeetingIpc(ipc, { getHubDataDir: () => dataDir, groupchat, meetingManager: mm, scenes: {}, sendToRenderer() {},
    sessionManager: sm, sessionStore, stateStore, getLastPersistedSessions: () => [] });
  assert.equal(sessionStore.loadSessionFile('unflushed-a'), null, '前提：盘上没有');
  assert.equal(await ipc['close-meeting'](null, meeting.id, { confirmed: true }), true);
  const item = (await ipc['meeting-trash:list']()).items.find(i => i.meetingId === meeting.id);
  assert.ok(item.files.some(f => f.includes('unflushed-a')), JSON.stringify(item.files));
  const restored = await ipc['meeting-trash:restore'](null, item.id);
  assert.equal(restored.ok, true);
  assert.match(restored.note, /1 位成员（gone-b）删除时没有存下会话记录/);
  const after = rebootAndHeal();
  assert.ok(after.sessions.includes('unflushed-a'), '没落盘的活成员恢复回来了');
});

test('#1099 P2 「最近删除」列表：成员都没标题也按人数写；彻底删除的确认框带群聊名，确认框出错不删', async () => {
  const panel = require('../renderer/meeting-trash-panel.js');
  const html = panel.rowsHtml([{ id: 'm-2-1700000000000', title: '群甲', deletedAt: 1700000000000, members: [{ sid: 'a', title: '' }, { sid: 'b', title: '' }], daysLeft: 3 }]);
  assert.match(html, /2 位成员/);
  assert.doesNotMatch(html, /无成员记录/);
  // 真实的面板 open()：EventTarget 做的对话框，派发真实 click。
  class El extends EventTarget {
    constructor(tag) { super(); this.tagName = tag; this.attrs = {}; this.children = []; this.textContent = ''; this.disabled = false; this.classList = { add() {} }; }
    setAttribute(k, v) { this.attrs[k] = String(v); } getAttribute(k) { return this.attrs[k] ?? null; }
    set innerHTML(v) { this._html = v; } get innerHTML() { return this._html; }
    querySelector(sel) { return (this._q ||= {})[sel] ||= new El('x'); }
    querySelectorAll() { return []; } closest(sel) { return this._closest?.[sel] || null; }
    close() {} remove() {} showModal() {}
  }
  const doc = { createElement: tag => new El(tag), body: { appendChild() {} } };
  const calls = [];
  const confirms = [];
  const dialog = panel.open({ document: doc, ipcRenderer: { invoke: async (ch, ...a) => { calls.push(ch); return ch === 'meeting-trash:list' ? { ok: true, items: [] } : { ok: true }; } },
    confirm: async (msg, opts) => { confirms.push(opts.title); throw new Error('对话框坏了'); } });
  const row = new El('div');
  const result = row.querySelector('.meeting-trash-result');
  const purge = new El('button');
  purge.setAttribute('data-trash-purge', 'm-2-1700000000000');
  purge.setAttribute('data-trash-title', '群甲');
  purge._closest = { '[data-trash-purge]': purge, '.meeting-trash-row': row };
  dialog.dispatchEvent(Object.assign(new Event('click'), {}));
  const ev = new Event('click'); Object.defineProperty(ev, 'target', { value: purge }); dialog.dispatchEvent(ev);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(confirms, ['彻底删除「群甲」？']);
  assert.equal(calls.includes('meeting-trash:purge'), false, '确认框出错不删');
  assert.match(result.textContent, /什么都没删/);
});

// ── 负责人 #1109（m20 三审 7a28b3b52）──────────────────────────────────────────
test('#1109 P1-1 成员会话正有一次异步写拿着锁时点确认删除：主线程不自锁，回收站里是最新版（新 ccSessionId），删后不会把会话文件写回来', async () => {
  const mm = new MeetingRoomManager();
  const meeting = mm.createMeeting({ groupChat: true, mode: 'general', title: '在途写', workspace: dataDir });
  const sid = 'inflight-s1';
  mm.addSubSession(meeting.id, sid);
  meetingStore.saveMeetingFile(meeting.id, mm.getMeeting(meeting.id));
  const v1 = { hubId: sid, kind: 'claude', title: '旧版', titleRevision: 1, ccSessionId: null, meetingId: meeting.id, cwd: dataDir };
  sessionStore.saveSessionFile(sid, v1);
  const ipc = { handle(name, fn) { this[name] = fn; }, on() {} };
  registerMeetingIpc(ipc, { getHubDataDir: () => dataDir, groupchat, meetingManager: mm, scenes: {}, sendToRenderer() {},
    sessionManager: new SessionManager(), sessionStore, stateStore, getLastPersistedSessions: () => [] });
  // 让真实的异步写停在改名这一步（拿着标题备份锁），150ms 后放行——模拟磁盘慢。
  const realRename = fs.promises.rename;
  let entered;
  const enteredP = new Promise(r => { entered = r; });
  fs.promises.rename = async function (src, dst) {
    if (String(dst).endsWith(`${sid}.json`)) { entered(); await new Promise(r => setTimeout(r, 150)); }
    return realRename.call(this, src, dst);
  };
  let maxGap = 0;
  try {
    const inFlight = sessionStore.markDirtyImmediate(sid, { ...v1 });
    await enteredP;
    // 异步写还在途，界面又带来了新版（刚绑上 ccSessionId），还在防抖里。
    sessionStore.markDirty(sid, { ...v1, title: '新版', titleRevision: 2, ccSessionId: 'cc-new-v2' });
    let last = Date.now();
    const ticker = setInterval(() => { const now = Date.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 5);
    try { assert.equal(await ipc['close-meeting'](null, meeting.id, { confirmed: true }), true); }
    finally { clearInterval(ticker); }
    await inFlight;
    await new Promise(r => setTimeout(r, 200));   // 在途写都走完
  } finally { fs.promises.rename = realRename; }
  assert.ok(maxGap < 100, `主线程没被同步锁住（最长停顿 ${maxGap}ms）`);
  const item = (await ipc['meeting-trash:list']()).items.find(i => i.meetingId === meeting.id);
  assert.ok(item, '进了最近删除');
  const trashed = JSON.parse(fs.readFileSync(path.join(dataDir, 'trash', 'meetings', item.id, 'files', 'sessions', `${sid}.json`), 'utf8'));
  assert.equal(trashed.ccSessionId, 'cc-new-v2', '回收站里是最新版');
  assert.equal(fs.existsSync(path.join(dataDir, 'sessions', `${sid}.json`)), false, '删后没被在途写写回来');
});

test('#1109 P1-1 会话被删时还有一次异步写停在半路：之后它不再把会话文件写回来', async () => {
  const sid = 'inflight-removed';
  // 让真实的异步写停在写临时文件这一步（还没改名），这时会话被删。
  const realWrite = fs.promises.writeFile;
  let entered, release;
  const enteredP = new Promise(r => { entered = r; });
  const hold = new Promise(r => { release = r; });
  fs.promises.writeFile = async function (file, ...rest) {
    if (String(file).includes(`${sid}.json.`) && String(file).endsWith('.tmp')) { entered(); await hold; }
    return realWrite.call(this, file, ...rest);
  };
  try {
    const inFlight = sessionStore.markDirtyImmediate(sid, { hubId: sid, kind: 'codeagent', title: '甲', cwd: dataDir });
    await enteredP;
    stateStore.markRemovedSession(sid);
    sessionStore.deleteSessionFile(sid);
    release();
    await inFlight;
  } finally { fs.promises.writeFile = realWrite; stateStore.unmarkRemoved(sid); }
  assert.equal(fs.existsSync(path.join(dataDir, 'sessions', `${sid}.json`)), false);
});
