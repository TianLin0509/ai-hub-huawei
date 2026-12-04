'use strict';
// 群聊记录读盘失败后的冷却期内改名：内存记录还没读进来，改名整份写回不能用空记录盖掉磁盘历史（2026-12-04）。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');

test('rename during the read-failure cooldown keeps disk history (record not loaded, backup readable)', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-rename-cooldown-'));
  const priorDir = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  const stateStore = require('../core/state-store'), sessionStore = require('../core/session-store'), meetingStore = require('../core/meeting-store');
  const { MeetingRoomManager } = require('../core/meeting-room');
  const { createTitleService } = require('../main/session-title-service');
  t.after(async () => {
    await stateStore.flushPending(); await meetingStore.flushAll();
    if (priorDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = priorDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const id = 'group-rename-0002';
  const history = [{ idx: 0, sid: 'a', text: '旧一', ts: 1 }, { idx: 1, sid: 'b', text: '旧二', ts: 2 }];
  meetingStore.saveMeetingFile(id, { id, title: '原群名', subSessions: [], groupChat: true, updatedAt: 1, _timeline: history, _cursors: {}, _nextIdx: 2 });
  let savedGroups = [{ id, title: '原群名', subSessions: [], groupChat: true, updatedAt: 1 }];
  await stateStore.saveForRestart({ version: 1, sessions: [], meetings: savedGroups });
  const manager = new MeetingRoomManager();
  manager.restoreMeeting({ id, title: '原群名', subSessions: [], groupChat: true });
  manager.meetings.get(id)._timelineLoadFailedAt = Date.now();   // 刚才一次读盘失败（如文件被占用），60 秒内不重读
  assert.equal(manager.isTimelineLoaded(id), false);
  const deps = {
    sessionManager: { getSession: () => null }, meetingManager: manager, stateStore, sessionStore, meetingStore,
    getLastPersistedSessions: () => [], setLastPersistedSessions() {},
    getLastPersistedMeetings: () => savedGroups, setLastPersistedMeetings: rows => { savedGroups = rows; }, sendToRenderer() {},
  };
  await createTitleService(deps).rename({ type: 'meeting', id, title: '冷却期改名' });
  await stateStore.flushPending(); await meetingStore.flushPending(); await meetingStore.flushAll();
  const after = meetingStore.loadMeetingFile(id);
  assert.equal(after.title, '冷却期改名');
  assert.deepEqual(after._timeline.map(turn => turn.text), ['旧一', '旧二']);
  // 冷却期过后读进 2 条；随后磁盘被别处更新成 4 条（内存仍是 2 条），再改名不能把磁盘写回 2 条
  manager.meetings.get(id)._timelineLoadFailedAt = 0;
  assert.equal(manager.loadTimelineLazy(id), true);
  const file = require('node:path').join(dataDir, 'meetings', id + '.json');
  const disk4 = JSON.parse(fs.readFileSync(file, 'utf8'));
  disk4._timeline = [...disk4._timeline, { idx: 2, sid: 'a', text: '别处三', ts: 3 }, { idx: 3, sid: 'b', text: '别处四', ts: 4 }];
  disk4._nextIdx = 4;
  fs.writeFileSync(file, JSON.stringify(disk4));
  await createTitleService(deps).rename({ type: 'meeting', id, title: '磁盘更新后改名' });
  await stateStore.flushPending(); await meetingStore.flushPending(); await meetingStore.flushAll();
  const after2 = meetingStore.loadMeetingFile(id);
  assert.equal(after2.title, '磁盘更新后改名');
  assert.deepEqual(after2._timeline.map(turn => turn.text), ['旧一', '旧二', '别处三', '别处四']);
});
