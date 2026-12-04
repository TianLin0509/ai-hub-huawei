'use strict';
// 重启后还没打开过的群聊直接改名：改名事务会把群聊对象整份写进 meetings/<id>.json，
// 那时内存里的对话记录还是空的，不能把磁盘上的历史盖掉（2026-12-04）。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');

test('renaming a restored, never-opened group chat keeps its conversation history', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-rename-timeline-'));
  const priorDir = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  const stateStore = require('../core/state-store'), sessionStore = require('../core/session-store'), meetingStore = require('../core/meeting-store');
  const { MeetingRoomManager } = require('../core/meeting-room');
  const { createTitleService } = require('../main/session-title-service');
  t.after(async () => {
    await stateStore.flushPending(); await meetingStore.flushAll();
    if (priorDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = priorDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const id = 'group-rename-0001';
  const history = [{ idx: 0, sid: 'a', text: '旧消息一', ts: 1 }, { idx: 1, sid: 'b', text: '旧消息二', ts: 2 }];
  const disk = { id, title: '原群名', subSessions: [], groupChat: true, userRenamed: false, updatedAt: 1, _timeline: history, _cursors: { a: 2 }, _nextIdx: 2 };
  meetingStore.saveMeetingFile(id, disk);
  let savedGroups = [{ id, title: '原群名', subSessions: [], groupChat: true, updatedAt: 1 }];
  await stateStore.saveForRestart({ version: 1, sessions: [], meetings: savedGroups });

  const manager = new MeetingRoomManager();
  manager.restoreMeeting({ id, title: '原群名', subSessions: [], groupChat: true });   // 重启恢复，没打开
  const deps = {
    sessionManager: { getSession: () => null }, meetingManager: manager, stateStore, sessionStore, meetingStore,
    getLastPersistedSessions: () => [], setLastPersistedSessions() {},
    getLastPersistedMeetings: () => savedGroups, setLastPersistedMeetings: rows => { savedGroups = rows; }, sendToRenderer() {},
  };
  const result = await createTitleService(deps).rename({ type: 'meeting', id, title: '新群名' });
  assert.equal(result.ok, true);
  await stateStore.flushPending(); await meetingStore.flushPending(); await meetingStore.flushAll();

  const after = meetingStore.loadMeetingFile(id);
  assert.equal(after.title, '新群名');
  assert.deepEqual(after._timeline.map(turn => turn.text), ['旧消息一', '旧消息二']);
  assert.equal(after._nextIdx, 2);
  // 改名后再收到新消息，接在历史后面
  manager.appendTurn(id, 'a', '新消息', Date.now());
  await meetingStore.flushAll();
  assert.deepEqual(meetingStore.loadMeetingFile(id)._timeline.map(turn => turn.text), ['旧消息一', '旧消息二', '新消息']);
});
