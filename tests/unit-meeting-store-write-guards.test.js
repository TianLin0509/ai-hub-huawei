'use strict';
// 群聊记录写盘的几道守卫（2026-12-04 审查）：异步读校验版本、直接写盘不缩短记录、自动保存不把「已加载」改回、
// 退出落盘等在途异步写、新建群聊返回对象不带内部标记。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-write-guards-'));
const priorDir = process.env.CLAUDE_HUB_DATA_DIR;
process.env.CLAUDE_HUB_DATA_DIR = dataDir;
const meetingStore = require('../core/meeting-store');
const { MeetingRoomManager } = require('../core/meeting-room');
const fileOf = id => path.join(dataDir, 'meetings', id + '.json');
const turns = n => Array.from({ length: n }, (_, i) => ({ idx: i, sid: 'a', text: '第' + (i + 1) + '条', ts: i + 1 }));
const texts = id => meetingStore.loadMeetingFile(id)._timeline.map(t => t.text);

test.after(async () => {
  await meetingStore.flushAll();
  if (priorDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = priorDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('异步写盘遇到更新版本（v3）写的文件：不读成底稿、不按 v2 覆盖', async () => {
  const id = 'guard-v3';
  fs.mkdirSync(path.dirname(fileOf(id)), { recursive: true });
  const v3 = JSON.stringify({ schemaVersion: 3, id, title: '新版群', _timeline: turns(3), futureField: { keep: true } });
  fs.writeFileSync(fileOf(id), v3);
  meetingStore.markDirty(id, { id, title: '旧版改动', _timeline: turns(1), _cursors: {}, _nextIdx: 1, _timelineLoaded: true });
  await meetingStore.flushPending();
  assert.equal(fs.readFileSync(fileOf(id), 'utf8'), v3);
});

test('直接写盘（改名事务等）也不能把记录写短；不带记录字段的载荷沿用磁盘记录', () => {
  const id = 'guard-direct';
  meetingStore.saveMeetingFile(id, { id, title: '群', _timeline: turns(4), _cursors: { a: 4 }, _nextIdx: 4 });
  meetingStore.saveMeetingFile(id, { id, title: '改名', _timeline: turns(2), _cursors: {}, _nextIdx: 2 });
  assert.equal(texts(id).length, 4);
  assert.equal(meetingStore.loadMeetingFile(id).title, '改名');
  meetingStore.saveMeetingFile(id, { id, title: '再改名' });
  assert.equal(texts(id).length, 4);
  assert.equal(meetingStore.loadMeetingFile(id)._nextIdx, 4);
  meetingStore.saveMeetingFile(id, { id, title: '追加', _timeline: turns(5), _cursors: {}, _nextIdx: 5 });
  assert.equal(texts(id).length, 5);   // 变长照常写
});

test('界面自动保存（标记未加载）不把待写快照里的「已加载」改回，读盘偶发失败时新消息照样落盘', async () => {
  const id = 'guard-autosave';
  fs.mkdirSync(path.dirname(fileOf(id)), { recursive: true });
  meetingStore.markDirty(id, { id, title: '群', _timeline: turns(2), _cursors: {}, _nextIdx: 2, _timelineLoaded: true });
  meetingStore.markDirty(id, { id, title: '群', pinned: true, _timeline: [], _cursors: {}, _nextIdx: 0, _timelineLoaded: false });
  meetingStore.saveMeetingFile(id, { id, title: '群', _timeline: turns(1), _cursors: {}, _nextIdx: 1 });
  // 写盘前那次读盘正好碰上文件被占用（EBUSY），之后恢复
  const readFileSync = fs.readFileSync; let failed = false;
  fs.readFileSync = function (file, ...rest) {
    if (!failed && String(file) === fileOf(id)) { failed = true; const e = new Error('busy'); e.code = 'EBUSY'; throw e; }
    return readFileSync.call(this, file, ...rest);
  };
  try { await meetingStore.flushAll(); } finally { fs.readFileSync = readFileSync; }
  assert.equal(failed, true);
  assert.deepEqual(texts(id), ['第1条', '第2条']);
});

test('退出落盘等在途的异步写完成后再写最终快照，较旧的异步写不会把它盖回去', async () => {
  const manager = new MeetingRoomManager();
  const meeting = manager.createMeeting({ groupChat: true });
  const mid = meeting.id;
  manager.appendTurn(mid, 'a', '一', 1);
  manager.appendTurn(mid, 'a', '二', 2);
  // 2 条的异步写已准备好临时文件、正要替换上去（替换延迟 100 ms）
  const rename = fs.promises.rename; let renaming;
  const started = new Promise(resolve => { renaming = resolve; });
  fs.promises.rename = async (from, to) => { if (String(to) === fileOf(mid)) { renaming(); await new Promise(r => setTimeout(r, 100)); } return rename(from, to); };
  try {
    const inflight = meetingStore.flushPending();
    await started;
    manager.appendTurn(mid, 'a', '三', 3);               // 新快照 3 条
    await meetingStore.flushAll();                       // 退出落盘
    await inflight;
  } finally { fs.promises.rename = rename; }
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(texts(mid), ['一', '二', '三']);
});

test('新建群聊返回的对象不带内部运行标记', () => {
  const manager = new MeetingRoomManager();
  const created = manager.createMeeting({ groupChat: true });
  assert.equal('_timelineLoaded' in created, false);
});
