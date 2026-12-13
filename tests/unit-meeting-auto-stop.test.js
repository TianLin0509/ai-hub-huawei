'use strict';
// #2253 会议录制自动停止：会开完、共享也停了，录制一直挂到第二天。
// 规则：共享画面（或声音来源）断开之后，再连续 N 分钟（默认 3 分钟）没有声音，就自动停止并保存；两个条件同时满足才停。
// 会中短暂安静、只是安静但共享还在、共享断了但还有人在说话，都不停；手动停止照旧。
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { MeetingCapture, wav } = require('../renderer/meeting-capture');
const { AUTO_STOP_QUIET_MS, LONG_QUIET_MS, shouldAutoStop, createSoundClock } = require('../renderer/meeting-auto-stop');
const { MeetingCompanion } = require('../core/company-assistant/meeting');

const MIN = 60000;
function capture() {
  const c = new MeetingCapture({ document: {}, window: { performance: { now: () => 0 } }, save: async () => {}, status: () => {} });
  c.started = 0; c.recordingSince = 0; c.hearing = true; c.running = true; c.paused = false; c.enqueue = () => {};
  return c;
}
// 以 256 毫秒一块喂音量（和采集里 4096 点 / 16 kHz 一致）。
function talk(c, from, to, level = 0.3) { for (let at = from; at < to; at += 256) c.hearLevel(level, at); }

test('默认等 3 分钟', () => { assert.equal(AUTO_STOP_QUIET_MS, 3 * MIN); });

test('共享断开 + 之后连续 3 分钟无声 → 该自动停止；不到 3 分钟不停', () => {
  const c = capture();
  talk(c, 0, 50 * MIN); // 会议中一直有人说话
  c.markDisconnected(60 * MIN);
  assert.equal(c.autoStopDue(60 * MIN + 2 * MIN + 59000), false, '断开后安静不到 3 分钟不停');
  assert.equal(c.autoStopDue(63 * MIN), true, '断开后安静满 3 分钟就停');
});

test('只是安静、共享还在：19 分钟无声不停（会中长时间安静不误停）', () => {
  const c = capture();
  talk(c, 0, MIN);
  assert.equal(c.autoStopDue(MIN + 19 * MIN), false);
});

// 负责人补充：录「整个屏幕」时共享不会断开，会开完照样录到第二天。兜底：录制中连续 20 分钟没有人声就自动停止。
test('兜底阈值默认 20 分钟', () => { assert.equal(LONG_QUIET_MS, 20 * MIN); });

test('整屏（不断开）+ 连续 20 分钟无声 → 自动停止，原因是长时间无声', () => {
  const c = capture();
  talk(c, 0, 60 * MIN); // 开了一小时会
  assert.equal(c.autoStopDue(60 * MIN + 19 * MIN + 59000), false, '19 分 59 秒不停');
  assert.equal(c.autoStopDue(80 * MIN), true, '满 20 分钟停');
  assert.equal(c.autoStopReason(80 * MIN), 'quiet');
});

test('整屏 + 一直有人说话 → 不停；开录后一直没声音满 20 分钟也停', () => {
  const c = capture();
  for (let m = 0; m < 120; m += 5) talk(c, m * MIN, m * MIN + 3000); // 每 5 分钟有人说几句
  assert.equal(c.autoStopDue(120 * MIN), false);
  const d = capture();
  assert.equal(d.autoStopDue(19 * MIN), false);
  assert.equal(d.autoStopDue(20 * MIN), true, '从开录（或继续录制）那一刻起算');
});

test('用户手动暂停期间不自动停；点继续后从继续那一刻重新起算', () => {
  const c = capture();
  c.paused = true; // 用户自己点了暂停（不是断开）
  assert.equal(c.autoStopDue(3 * 3600000), false);
  c.paused = false; c.recordingSince = 3 * 3600000;
  assert.equal(c.autoStopDue(3 * 3600000 + 19 * MIN), false);
  assert.equal(c.autoStopDue(3 * 3600000 + 20 * MIN), true);
});

test('只录画面不录声音（没有任何音轨）：测不到声音，不走 20 分钟兜底；断开那条照旧', () => {
  const c = capture(); c.hearing = false;
  assert.equal(c.autoStopDue(3 * 3600000), false);
  c.markDisconnected(3 * 3600000);
  assert.equal(c.autoStopReason(3 * 3600000 + 3 * MIN), 'ended');
});

test('断开那条照旧优先：断开 + 3 分钟无声，原因是共享结束', () => {
  const c = capture(); talk(c, 0, 10 * MIN); c.markDisconnected(10 * MIN);
  assert.equal(c.autoStopReason(13 * MIN), 'ended');
});

test('共享断开了但还有人说话 → 不停；说话停下满 3 分钟才停', () => {
  const c = capture();
  c.markDisconnected(10 * MIN);
  for (let m = 10; m < 30; m += 1) talk(c, m * MIN, m * MIN + 5000); // 每分钟说 5 秒
  assert.equal(c.autoStopDue(30 * MIN), false);
  assert.equal(c.autoStopDue(29 * MIN + 5000 + 2 * MIN), false);
  assert.equal(c.autoStopDue(29 * MIN + 5000 + 3 * MIN), true);
});

test('偶发的单下响声（敲键盘、咔哒）不算说话，不会一直拖着不停', () => {
  const c = capture();
  c.markDisconnected(0);
  for (let at = 0; at < 3 * MIN; at += 20000) c.hearLevel(0.6, at); // 每 20 秒一下
  assert.equal(c.autoStopDue(3 * MIN), true);
});

test('手动结束中、已停止、没在录 → 不再触发自动停止；一场只自动停一次', () => {
  const c = capture(); c.markDisconnected(0);
  c.ending = true; assert.equal(c.autoStopDue(10 * MIN), false);
  const d = capture(); d.markDisconnected(0); d.running = false; assert.equal(d.autoStopDue(10 * MIN), false);
  const e = capture(); e.markDisconnected(0); e.autoStopTried = true; assert.equal(e.autoStopDue(10 * MIN), false);
});

test('画面断开后采集已暂停，仍继续测音量（只测不录），否则断开后有人说话也会被当成无声', () => {
  let proc;
  const node = () => ({ connect() {}, disconnect() {} });
  const ctx = { sampleRate: 16000, destination: {}, createMediaStreamSource: node, createGain: () => ({ ...node(), gain: {} }), createScriptProcessor: () => (proc = node()) };
  const c = new MeetingCapture({ document: {}, window: { performance: { now: () => 0 }, AudioContext: function () { return ctx; } }, save: async () => {}, status: () => {}, now: () => clock });
  let clock = 5 * MIN;
  c.started = 0; c.running = true; c.paused = true; c.enqueue = () => { throw new Error('暂停时不应录入'); };
  c.audio({ getAudioTracks: () => [] }, 'mic');
  const loud = new Float32Array(4096).fill(0.3);
  for (let i = 0; i < 4; i++) { clock += 256; proc.onaudioprocess({ inputBuffer: { getChannelData: () => loud } }); }
  assert.ok(c.sound.lastSoundAt >= 5 * MIN, '暂停中也记下了有声');
  assert.equal(c.nodes[0].length, 0, '暂停中不收录音频');
});

test('纯函数：断开时刻和最后有声时刻取后者起算', () => {
  assert.equal(shouldAutoStop({ now: 10 * MIN, endedAt: null, lastSoundAt: 0 }), false);
  assert.equal(shouldAutoStop({ now: 25 * MIN, endedAt: null, lastSoundAt: 5 * MIN, since: 0 }), 'quiet');
  assert.equal(shouldAutoStop({ now: 25 * MIN, endedAt: null, lastSoundAt: null, since: 6 * MIN }), false);
  assert.equal(shouldAutoStop({ now: 10 * MIN, endedAt: 7 * MIN, lastSoundAt: null }), 'ended');
  assert.equal(shouldAutoStop({ now: 10 * MIN, endedAt: 5 * MIN, lastSoundAt: 8 * MIN }), false);
  assert.equal(shouldAutoStop({ now: 10 * MIN, endedAt: 5 * MIN, lastSoundAt: 6 * MIN, quietMs: 4 * MIN }), 'ended');
  const clock = createSoundClock(); clock.feed(0.01, 1000); assert.equal(clock.lastSoundAt, null, '底噪不算有声');
});

// ---- 主进程：自动停止后保存完整、顶部提示、能接着录 ----
const mp4 = require('./helpers/meeting-media-fixtures').mp4Fixture();
const MP4 = 'video/mp4;codecs=avc1.42E01F,mp4a.40.2';
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-autostop-'));
  const m = new MeetingCompanion({ dir: root, workspace: root, changed() {}, sessionBusy: () => false, lastFinal: () => null }, { meetingAsr: { status: () => ({ ready: false }), close() {} } });
  t.after(async () => { await Promise.all([...m.recording.repairs.values(), ...(m.recording.segmentRepairs?.values() || [])]); m.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const meeting = m.create({ title: '周例会', sourceName: '会议窗口', audio: ['mic'] }); clearInterval(m.timer); m.timer = 1;
  const key = randomUUID(), id = meeting.id;
  m.capture(id, { kind: 'recording-start', key, full: true, at: 0, mime: MP4, width: 100, height: 60 });
  m.capture(id, { kind: 'recording-chunk', key, at: 10000, durationMs: 10000, offset: 0, data: mp4.toString('base64') });
  m.capture(id, { kind: 'slide', at: 3000, data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString('base64') });
  m.capture(id, { kind: 'audio', track: 'mic', at: 1000, end: 9000, data: wav(new Float32Array(1600), 16000) });
  m.capture(id, { kind: 'recording-finish', key, at: 12000, durationMs: 12000 });
  return { m, id };
}

test('自动停止后：会议正常结束、已录内容完整落盘、进入会后整理，顶部提示「已自动停止并保存」', async t => {
  const { m, id } = setup(t);
  const r = m.control(id, 'stop', { auto: true, kind: 'ended', reason: '共享画面断开后连续 3 分钟没有声音' });
  assert.equal(r.meeting.state, 'ended');
  assert.equal(m.load(id).interruption.kind, 'ended');
  const after = m.load(id);
  assert.equal(after.finalRequested, true, '照常做会后整理');
  assert.deepEqual(after.events.map(e => e.kind), ['slide', 'audio']);
  for (const e of after.events) assert.ok(fs.existsSync(path.join(m.dir(id), e.file)), e.file + ' 在盘上');
  assert.equal(after.recording.full.bytes, mp4.length, '录像完整');
  assert.ok(m.list().some(x => x.id === id && x.state === 'ended'), '会议记录里看得到');
  const li = m.status(null).lastInterrupted;
  assert.equal(li.id, id); assert.equal(li.auto, true); assert.equal(li.savedMs, 12000);
  assert.match(li.reason, /3 分钟没有声音/);
});

test('自动停止后可以「继续录制」接着往这一场录；续录后不再提示', t => {
  const { m, id } = setup(t);
  m.control(id, 'stop', { auto: true, reason: '共享画面断开后连续 3 分钟没有声音' });
  const r = m.control(id, 'continue');
  assert.equal(r.meeting.state, 'recording');
  assert.equal(r.meeting.resumeAt, 13000);
  assert.equal(m.load(id).finalRequested, false, '续录期间先不做会后整理');
  assert.equal(m.status(null).lastInterrupted, null);
  m.control(id, 'stop');
  assert.equal(m.load(id).finalRequested, true);
  assert.equal(m.status(null).lastInterrupted, null, '手动结束不再提示');
});

test('手动结束会议不受影响：不提示、不能「继续录制」', t => {
  const { m, id } = setup(t);
  m.control(id, 'stop');
  assert.equal(m.status(null).lastInterrupted, null);
  assert.throws(() => m.control(id, 'continue'), /没有中断/);
});

test('自动停止的提示可以关掉，关掉后会议照常可查看', t => {
  const { m, id } = setup(t);
  m.control(id, 'stop', { auto: true, reason: 'x' });
  m.control(id, 'dismiss-interruption');
  assert.equal(m.status(null).lastInterrupted, null);
  assert.equal(m.load(id).state, 'ended');
});

test('长时间无声的自动停止：记下原因类别，顶部提示带 kind=quiet', t => {
  const { m, id } = setup(t);
  m.control(id, 'stop', { auto: true, kind: 'quiet', reason: '连续 20 分钟没有声音' });
  const li = m.status(null).lastInterrupted;
  assert.equal(li.auto, true); assert.equal(li.kind, 'quiet');
});
