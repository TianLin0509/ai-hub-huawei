'use strict';
// 负责人 #1075（反馈 #775「群聊从目录消失、找不回」）：群聊顶栏 ✕ 写着「关闭会议室」却直接永久删除群聊、不确认。
// 用真实的 main/ipc/meeting-handlers.js（close-meeting）、真实的 MeetingRoomManager / meeting-store / session-store / state-store /
// 群聊编排状态文件，数据全在临时目录里（CLAUDE_HUB_DATA_DIR）。界面侧用真实的 renderer/groupchat-delete.js 确认流程。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-delete-'));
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

function setup(title = '讨论群') {
  const mm = new MeetingRoomManager();
  const sm = new SessionManager();
  const meeting = mm.createMeeting({ groupChat: true, mode: 'general', title, workspace: dataDir });
  for (const sid of ['s-a', 's-b']) {
    mm.addSubSession(meeting.id, sid);
    sessionStore.saveSessionFile(sid, { hubId: sid, kind: 'codeagent', meetingId: meeting.id, title: sid, cwd: dataDir });
  }
  meetingStore.saveMeetingFile(meeting.id, mm.getMeeting(meeting.id));
  // 群聊编排状态文件（cleanup 会删它）。
  const orch = groupchat.getOrchestrator(dataDir, meeting.id);
  orch.getState?.();
  const ipc = { handle(name, fn) { this[name] = fn; }, on() {} };
  const sent = [];
  registerMeetingIpc(ipc, { getHubDataDir: () => dataDir, groupchat, meetingManager: mm, scenes: {}, sendToRenderer: (...a) => sent.push(a),
    sessionManager: sm, sessionStore, stateStore, getLastPersistedSessions: () => [] });
  const exists = () => ({ meeting: !!mm.getMeeting(meeting.id), meetingFile: meetingStore.meetingFileExists(meeting.id),
    sessions: ['s-a', 's-b'].map(sid => !!sessionStore.loadSessionFile(sid)) });
  return { mm, sm, meeting, ipc, sent, exists };
}

test('#1075 不确认时什么都不删：close-meeting 不带确认 → 群聊、群聊文件、成员会话文件都还在', async () => {
  const { meeting, ipc, sent, exists } = setup();
  assert.deepEqual(exists(), { meeting: true, meetingFile: true, sessions: [true, true] });
  const res = await ipc['close-meeting'](null, meeting.id);
  assert.equal(res?.ok, false);
  assert.equal(res.error, 'confirm-required');
  assert.deepEqual(exists(), { meeting: true, meetingFile: true, sessions: [true, true] });
  assert.equal(sent.some(([ch]) => ch === 'meeting-closed'), false);
  const res2 = await ipc['close-meeting'](null, meeting.id, { confirmed: 'yes' });
  assert.equal(res2?.ok, false, '只认明确的 confirmed: true');
  assert.equal(exists().meeting, true);
});

test('#1075 确认后才删：带 confirmed: true → 群聊、群聊文件、成员会话文件都删掉，并通知界面', async () => {
  const { meeting, ipc, sent, exists } = setup();
  const res = await ipc['close-meeting'](null, meeting.id, { confirmed: true });
  assert.equal(res, true);
  assert.deepEqual(exists(), { meeting: false, meetingFile: false, sessions: [false, false] });
  assert.ok(sent.some(([ch, p]) => ch === 'meeting-closed' && p.meetingId === meeting.id));
});

test('#1075 界面删除流程：先弹确认（写清删什么、「取消」在前）；取消什么都不删；确认后显示进行中再删；失败有原因、群聊还在', async () => {
  const del = require('../renderer/groupchat-delete.js');
  const { mm, meeting, ipc, exists } = setup('要删的群');
  const sessions = new Map([['s-a', { title: '甲' }], ['s-b', { title: '乙' }]]);
  const invoked = [];
  const ipcRenderer = { invoke: async (ch, ...args) => { invoked.push([ch, ...args]); return ipc[ch](null, ...args); } };
  const asked = [];
  // 取消
  const cancelled = await del.confirmAndDelete({ meeting: mm.getMeeting(meeting.id), sessions, ipcRenderer,
    confirm: async (message, options) => { asked.push([message, options]); return false; } });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(invoked.length, 0, '取消时不调删除');
  assert.equal(exists().meeting, true);
  const [message, options] = asked[0];
  assert.match(options.title, /删除群聊「要删的群」/);
  assert.equal(options.danger, true);
  assert.equal(options.cancelLabel, '取消');
  assert.match(message, /群聊记录/);
  assert.match(message, /2 位成员（甲、乙）的会话/);
  assert.match(message, /最近删除」里恢复 30 天/);
  assert.match(message, /休眠会议室.*什么都不删/, '和右键菜单里的实际文字一致');
  // 确认 → 先报进行中、再删
  const progress = [];
  const done = await del.confirmAndDelete({ meeting: mm.getMeeting(meeting.id), sessions, ipcRenderer, confirm: async () => true,
    onProgress: m => progress.push([m, exists().meeting]) });
  assert.equal(done.status, 'deleted');
  assert.deepEqual(progress, [['正在删除群聊「要删的群」…', true]], '点了先显示进行中（这时还没删）');
  assert.deepEqual(invoked.at(-1), ['close-meeting', meeting.id, { confirmed: true }]);
  assert.equal(exists().meeting, false);
  // 删除失败（群聊已不在、主进程报错）：明确失败终态、有原因
  const failed = await del.confirmAndDelete({ meeting: { id: 'gone', title: '不在了' }, sessions, ipcRenderer: { invoke: async () => { throw new Error('磁盘被占用'); } }, confirm: async () => true });
  assert.equal(failed.status, 'failed');
  assert.match(failed.message, /群聊还在原处/);
  assert.doesNotMatch(failed.message, /磁盘被占用/, '原始报错不进正文（#1153 第 3 项）');
  assert.match(failed.detail, /磁盘被占用/, '原始报错进「查看技术详情」');
  // 确认框自身出错：按取消处理，不删
  const broken = await del.confirmAndDelete({ meeting: { id: 'x', title: 'x' }, sessions, ipcRenderer, confirm: async () => { throw new Error('dialog'); } });
  assert.equal(broken.status, 'cancelled');
});
// 顶栏 ✕ 的行为改由 tests/unit-groupchat-close-button-20261209.test.js 用真实 suspend-meeting 和按钮点击来测（复核 0f43577fe：不再查源码）。
