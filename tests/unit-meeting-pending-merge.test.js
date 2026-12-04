'use strict';
// 群聊记录文件暂时读不出期间收到的新消息只留在内存；之后读到磁盘记录时接在历史后面，不被整份替换掉（2026-12-04）。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');

test('messages that arrived while the record could not be read are appended after disk history once it loads', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-pending-merge-'));
  const priorDir = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  const meetingStore = require('../core/meeting-store');
  const { MeetingRoomManager } = require('../core/meeting-room');
  t.after(async () => {
    await meetingStore.flushAll();
    if (priorDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = priorDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const id = 'group-pending-0001';
  const file = path.join(dataDir, 'meetings', id + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"broken": ');                       // 暂时读不出
  const manager = new MeetingRoomManager();
  manager.restoreMeeting({ id, title: '群', subSessions: [], groupChat: true });
  manager.appendTurn(id, 'a', '读不出期间的新消息', 100);
  await meetingStore.flushAll();
  assert.equal(fs.readFileSync(file, 'utf8'), '{"broken": ');   // 读不出时不覆盖原文件
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: meetingStore.SCHEMA_VERSION, id, title: '群', subSessions: [], groupChat: true, updatedAt: 1,
    _timeline: [{ idx: 0, sid: 'b', text: '旧一', ts: 1 }, { idx: 1, sid: 'b', text: '旧二', ts: 2 }], _cursors: { b: 2 }, _nextIdx: 2 }));
  manager.meetings.get(id)._timelineLoadFailedAt = 0;          // 冷却期过了，文件也恢复了
  assert.equal(manager.loadTimelineLazy(id), true);
  assert.deepEqual(manager.getTimeline(id).map(turn => [turn.idx, turn.text]), [[0, '旧一'], [1, '旧二'], [2, '读不出期间的新消息']]);
  await meetingStore.flushAll();
  assert.deepEqual(meetingStore.loadMeetingFile(id)._timeline.map(turn => turn.text), ['旧一', '旧二', '读不出期间的新消息']);
  assert.equal(meetingStore.loadMeetingFile(id)._nextIdx, 3);
});
