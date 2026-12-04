'use strict';

// 2026-12-03 数据丢失修复：Hub 重启后，没点开过的群聊只要改一次设置或收到一条新消息，
// 文件里的对话记录 _timeline 就被清空（恢复时内存记录为空、按需加载；整份写回时 {...磁盘, ...快照} 覆盖）。
// 每条测试：先写一个带 2 条记录的群聊文件，按 Hub 启动的方式恢复（不打开），做一个动作，落盘后读回。

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-wipe-unit-'));
process.env.CLAUDE_HUB_DATA_DIR = DATA;
const store = require('../core/meeting-store.js');
const { MeetingRoomManager } = require('../core/meeting-room.js');
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

const TWO = [{ idx: 0, sid: 'user', text: '第一句真实对话', ts: 1 }, { idx: 1, sid: 'a', text: '第二句回答', ts: 2 }];
let seq = 0;
function restored(extra = {}) {
  const id = `wipe-${++seq}`;
  const meta = { id, title: '复现群聊 ' + seq, groupChat: true, subSessions: ['a'], createdAt: 1, ...extra };
  store.saveMeetingFile(id, { ...meta, _timeline: TWO, _cursors: { a: 2 }, _nextIdx: 2 });
  const mgr = new MeetingRoomManager();
  mgr.restoreMeeting(meta);
  return { id, mgr };
}
async function onDisk(id) {
  await store.flushAll();
  return JSON.parse(fs.readFileSync(path.join(DATA, 'meetings', id + '.json'), 'utf8'));
}

for (const [label, act] of [
  ['置顶', (mgr, id) => mgr.updateMeeting(id, { pinned: true })],
  ['改工作区', (mgr, id) => mgr.updateMeeting(id, { workspace: 'D:/x', workspaceLabel: 'x' })],
  ['休眠', (mgr, id) => mgr.updateMeeting(id, { status: 'dormant', lastMessageTime: 5 })],
  ['加成员', (mgr, id) => mgr.addSubSession(id, 'b')],
  ['减成员', (mgr, id) => mgr.removeSubSession(id, 'a')],
  ['改参与者', (mgr, id) => mgr.setParticipants(id, [0])],
  ['改模式', (mgr, id) => mgr.setMeetingMode(id, 'free')],
]) {
  test(`重启后没打开的群聊「${label}」不清空对话记录`, async () => {
    const { id, mgr } = restored();
    act(mgr, id);
    const disk = await onDisk(id);
    assert.equal(disk._timeline.length, 2, label);
    assert.equal(disk._timeline[0].text, '第一句真实对话');
  });
}

test('重启后没打开的群聊收到新消息：历史保留，新消息接在后面', async () => {
  const { id, mgr } = restored();
  const turn = mgr.appendTurn(id, 'a', '第三句新回答', 3);
  assert.equal(turn.idx, 2, '编号接着磁盘上的往后排');
  const disk = await onDisk(id);
  assert.deepEqual(disk._timeline.map(t => t.text), ['第一句真实对话', '第二句回答', '第三句新回答']);
});

test('启动时的工作流迁移（updateMeeting + setParticipants）不清空对话记录', async () => {
  const { id, mgr } = restored({
    slotSpecs: [{ index: 0, kind: 'claude', memberId: 'm1' }],
    serialWorkflow: { enabled: true, steps: [['m1']], loop: { enabled: false } },
  });
  const summary = require('../core/delivery-migration.js').migrateAll({ meetingManager: mgr, dataDir: DATA, logger: {} });
  const disk = await onDisk(id);
  assert.equal(disk._timeline.length, 2, JSON.stringify(summary));
});

test('守卫：快照记录比磁盘上短时拒绝覆盖并保留磁盘值', () => {
  const merged = store._mergeForWrite('g', { _timeline: TWO, _cursors: { a: 2 }, _nextIdx: 2, title: '旧' }, { _timeline: [], _cursors: {}, _nextIdx: 0, title: '新', _timelineLoaded: true });
  assert.equal(merged._timeline.length, 2);
  assert.equal(merged._nextIdx, 2);
  assert.equal(merged.title, '新', '其他字段照常更新');
  assert.equal('_timelineLoaded' in merged, false, '内部标记不落盘');
});

test('新建的群聊照常落盘（空记录是真的空），打开过的群聊照常追加', async () => {
  const mgr = new MeetingRoomManager();
  const created = mgr.createMeeting ? mgr.createMeeting({ groupChat: true, title: '新群聊' }) : null;
  if (!created) return;
  mgr.appendTurn(created.id, 'user', '新群聊第一句', 10);
  const disk = await onDisk(created.id);
  assert.deepEqual(disk._timeline.map(t => t.text), ['新群聊第一句']);
  const { id, mgr: m2 } = restored();
  assert.equal(m2.loadTimelineLazy(id), true);
  m2.updateMeeting(id, { pinned: true });
  m2.appendTurn(id, 'user', '打开后又说一句', 11);
  assert.equal((await onDisk(id))._timeline.length, 3);
});

test('群聊文件损坏读不出时，改设置不会用空记录覆盖它', async () => {
  const id = 'wipe-corrupt';
  fs.mkdirSync(path.join(DATA, 'meetings'), { recursive: true });
  const file = path.join(DATA, 'meetings', id + '.json');
  fs.writeFileSync(file, '{"schemaVersion":2,"_timeline":[{"idx":0,"sid":"user","text":"坏文件里的记录"');
  const mgr = new MeetingRoomManager();
  mgr.restoreMeeting({ id, title: '坏文件群聊', groupChat: true, subSessions: [], createdAt: 1 });
  mgr.updateMeeting(id, { pinned: true });
  await store.flushAll();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.match(fs.readFileSync(file, 'utf8'), /坏文件里的记录/, '原文件保留，留给人工处理');
});

test('对外返回的群聊对象不带内部运行标记（不进界面数据和 state.json）', () => {
  const { id, mgr } = restored();
  for (const m of [mgr.getMeeting(id), ...mgr.getAllMeetings(), mgr.updateMeeting(id, { title: '改名' })]) {
    assert.equal('_timelineLoaded' in m, false);
  }
});
