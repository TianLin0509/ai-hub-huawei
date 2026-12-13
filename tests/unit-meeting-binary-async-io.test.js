'use strict';
// 写盘减负：录像块/截图/音频段直传二进制 ArrayBuffer、主进程异步有序追加、幂等重试、10 秒 fsync 与崩溃恢复。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { MeetingCompanion } = require('../core/company-assistant/meeting');
const { MeetingRecorder } = require('../renderer/meeting-recorder');
const { MeetingCapture, wavBuffer } = require('../renderer/meeting-capture');
const { toBytes } = require('../core/company-assistant/meeting-media-io');
const { mp4Fixture } = require('./helpers/meeting-media-fixtures');

const MP4 = 'video/mp4;codecs=avc1.640028,mp4a.40.2';
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-binio-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
function companion(t) {
  const root = tmp(t);
  const m = new MeetingCompanion({ dir: root, workspace: root, changed() {}, sessionBusy: () => false, lastFinal: () => null },
    { powerSaveBlocker: false, meetingAsr: { status: () => ({ ready: false }), close() {} }, flushMs: 60000 });
  m.tools = { start: async () => {}, bind() {}, close() {}, unbind() {} }; m.start = () => {}; m.tick = async () => {};
  t.after(async () => { await Promise.allSettled([...m.recording.repairs.values()]); if (!m.closed) m.close(); });
  return { m, root };
}

test('toBytes 零拷贝支持 ArrayBuffer、Uint8Array、Buffer，并向后兼容 base64 字符串', () => {
  const src = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
  const ab = src.buffer.slice(0);
  const b1 = toBytes(ab), b2 = toBytes(src.subarray(4)), b3 = toBytes(Buffer.from(src)), b4 = toBytes(Buffer.from(src).toString('base64'));
  assert.equal(b1.buffer, ab, 'ArrayBuffer 零拷贝');
  assert.equal(b2.buffer, src.buffer, 'Uint8Array 切片零拷贝');
  assert.deepEqual([...b2], [0x66, 0x74, 0x79, 0x70]);
  assert.ok(b1.equals(b3));
  assert.ok(b1.equals(b4));
});

test('MeetingRecorder 录像块与 MeetingCapture 音频段/截图均直传 ArrayBuffer（非 base64）', async () => {
  const saved = [];
  const sampleMp4 = mp4Fixture();
  class FakeMR {
    constructor(_s, opts) { this.mimeType = opts.mimeType; this.state = 'inactive'; }
    static isTypeSupported() { return true; }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      const ab = sampleMp4.buffer.slice(sampleMp4.byteOffset, sampleMp4.byteOffset + sampleMp4.byteLength);
      queueMicrotask(() => { this.ondataavailable({ data: { size: ab.byteLength, arrayBuffer: async () => ab } }); this.onstop(); });
    }
  }
  const rec = new MeetingRecorder({ window: { MediaRecorder: FakeMR, crypto: { randomUUID } }, streams: [], elapsed: () => 1000, save: async x => saved.push(x), onError(e) { throw new Error(e); } });
  rec.mimes = [MP4]; rec.mime = MP4;
  rec.stream = { getVideoTracks: () => [{ getSettings: () => ({ width: 1920, height: 1080 }) }] };
  rec.ctx = { state: 'running', async close() { this.state = 'closed'; } };
  rec.start();
  await rec.close();
  const chunk = saved.find(x => x.kind === 'recording-chunk');
  assert.ok(chunk && chunk.data instanceof ArrayBuffer, '录像块应为 ArrayBuffer');
  assert.equal(chunk.data.byteLength, sampleMp4.length);

  // 音频段与截图
  const capSaved = [];
  const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const makeCanvas = () => ({
    width: 0, height: 0,
    getContext: () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(160 * 90 * 4).fill(120) }) }),
    toBlob(cb) { cb({ arrayBuffer: async () => jpgBytes.buffer.slice(0) }); },
  });
  const cap = new MeetingCapture({ document: { createElement: () => makeCanvas() }, window: { performance: { now: () => 500 } }, save: async x => capSaved.push(x), status() {} });
  cap.started = 0; cap.running = true; cap.paused = false; cap.crop = { x: 0, y: 0, w: 1, h: 1 };
  cap.video = { videoWidth: 160, videoHeight: 90 };
  await cap.frame(true);
  cap.flush({ track: 'system', at: 0, length: 160, samples: [new Float32Array(160)], ctx: { sampleRate: 16000 } });
  await cap.flushAll();
  const slideItem = capSaved.find(x => x.kind === 'slide');
  const audioItem = capSaved.find(x => x.kind === 'audio');
  assert.ok(slideItem && slideItem.data instanceof ArrayBuffer, '截图应为 ArrayBuffer');
  assert.ok(Buffer.from(slideItem.data).equals(Buffer.from(jpgBytes)));
  assert.ok(audioItem && audioItem.data instanceof ArrayBuffer, '音频段应为 ArrayBuffer');
  assert.equal(Buffer.from(audioItem.data).toString('ascii', 0, 4), 'RIFF');
});

test('主进程 captureAsync 并发提交严格有序写盘，不丢失、不乱序，且主线程不调用 fsyncSync', async t => {
  const { m } = companion(t), meeting = m.create({ title: '并发二进制异步写盘' }), key = randomUUID();
  const fsyncSync = t.mock.method(fs, 'fsyncSync');
  const mp4 = mp4Fixture();
  const part1 = mp4.subarray(0, 64), part2 = mp4.subarray(64, 256), part3 = mp4.subarray(256);
  const toAB = b => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7, 6]);
  const audioAb = wavBuffer(new Float32Array(160), 16000);

  // 并发发起 start -> 3 块录像 + 截图 + 音频 + 重点 -> finish，验证串行有序
  const tasks = [
    m.captureAsync(meeting.id, { kind: 'recording-start', key, full: true, at: 0, mime: MP4, width: 1920, height: 1080 }),
    m.captureAsync(meeting.id, { kind: 'recording-chunk', key, at: 1000, durationMs: 1000, offset: 0, data: toAB(part1) }),
    m.captureAsync(meeting.id, { kind: 'slide', at: 1200, data: jpg.buffer.slice(0), forced: true }),
    m.captureAsync(meeting.id, { kind: 'recording-chunk', key, at: 2000, durationMs: 2000, offset: part1.length, data: toAB(part2) }),
    m.captureAsync(meeting.id, { kind: 'audio', track: 'system', at: 0, end: 2000, data: audioAb }),
    m.captureAsync(meeting.id, { kind: 'mark', at: 2500, text: '关键结论' }),
    m.captureAsync(meeting.id, { kind: 'recording-chunk', key, at: 3000, durationMs: 3000, offset: part1.length + part2.length, data: toAB(part3) }),
  ];
  await Promise.all(tasks);
  assert.equal(fsyncSync.mock.callCount(), 0, '异步写盘不在主线程调用 fsyncSync');

  const file = path.join(m.dir(meeting.id), 'recording-full.mp4');
  assert.ok(fs.readFileSync(file).equals(mp4), '分段并发写入的文件字节与原 MP4 完全一致');
  const loaded = m.load(meeting.id);
  assert.deepEqual(loaded.events.map(e => e.kind), ['slide', 'audio', 'mark']);
  assert.equal(loaded.recording.bytes, mp4.length);

  // 幂等重试（相同数据不重复写，不同数据拒收，乱序 offset 拒收）
  await m.captureAsync(meeting.id, { kind: 'recording-chunk', key, at: 2000, durationMs: 2000, offset: part1.length, data: toAB(part2) });
  assert.equal(fs.statSync(file).size, mp4.length, '幂等重试不重复追加');
  const tampered = Buffer.from(part2); tampered[0] ^= 0xff;
  await assert.rejects(m.captureAsync(meeting.id, { kind: 'recording-chunk', key, at: 2000, offset: part1.length, data: toAB(tampered) }), /不一致/);
  await assert.rejects(m.captureAsync(meeting.id, { kind: 'recording-chunk', key, at: 4000, offset: mp4.length + 100, data: toAB(part2) }), /顺序不连续/);

  // 正常 finish：异步 fsync 后立刻置 ready（无需等 repair 写完索引即可回放），随后补索引完成
  await m.captureAsync(meeting.id, { kind: 'recording-finish', key, at: 9000, durationMs: 9000 });
  assert.equal(m.load(meeting.id).recording.full.status, 'ready', '异步 finish 返回后立即处于 ready 状态');
  assert.equal(m.recording.locate(meeting.id, 1000).segment.file, 'recording-full.mp4', '异步 finish 返回后立即可定位回放');
  await m.recording.repairs.get(meeting.id);
  const done = m.load(meeting.id).recording.full;
  assert.equal(done.status, 'ready');
  assert.equal(done.seekIndexVersion, 1);
  assert.equal(done.durationFixed, true);
  assert.equal(fsyncSync.mock.callCount(), 0, '异步 finish + drain 全程不调用主线程 fsyncSync');
});

test('异步写盘部分写入重试校验与崩溃恢复：未 finish 断电后 recover + 补索引仍可播', async t => {
  const { m } = companion(t), meeting = m.create({ title: '崩溃恢复' }), key = randomUUID();
  const mp4 = mp4Fixture();
  const toAB = b => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  await m.captureAsync(meeting.id, { kind: 'recording-start', key, full: true, at: 0, mime: MP4, width: 640, height: 360 });
  // 模拟磁盘上只写了前 32 字节（部分写入后崩溃），随后以 offset=0 重试完整块
  const file = path.join(m.dir(meeting.id), 'recording-full.mp4');
  fs.writeFileSync(file, mp4.subarray(0, 32));
  await m.captureAsync(meeting.id, { kind: 'recording-chunk', key, at: 1000, durationMs: 1000, offset: 0, data: toAB(mp4) });
  assert.ok(fs.readFileSync(file).equals(mp4), '部分写入后重试补齐剩余字节');

  // 模拟进程突然崩溃（不发 recording-finish）：drain 后执行 recover + 补索引
  await m.recording.drain(meeting.id);
  const cur = m.load(meeting.id);
  m.recording.recover(cur);
  m.save(cur);
  await m.recording.repairs.get(meeting.id);
  const recovered = m.load(meeting.id).recording.full;
  assert.equal(recovered.status, 'interrupted');
  assert.equal(recovered.seekIndexVersion, 1);
  assert.equal(recovered.durationFixed, true);
  assert.equal(m.recording.locate(meeting.id, 500).segment.file, 'recording-full.mp4');
});

test('P0-1 异步写盘期间并发保存的提问、转写与开关绝不被旧副本覆盖', async t => {
  const { m } = companion(t), meeting = m.create({ title: '并发不覆盖' }), key = randomUUID();
  const mp4 = mp4Fixture();
  const toAB = b => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  // 先放一条待转写音频，稍后在异步写盘期间模拟转写完成
  const wav = wavBuffer(new Float32Array(160), 16000);
  await m.captureAsync(meeting.id, { kind: 'audio', track: 'system', at: 0, end: 1000, data: wav });
  const audioSeq = m.load(meeting.id).events.find(e => e.kind === 'audio').seq;
  await m.captureAsync(meeting.id, { kind: 'recording-start', key, full: true, at: 0, mime: MP4, width: 1280, height: 720 });

  // 1) 拦截录像块异步写盘（fs.promises.open），在 await 悬停期间并发写入提问、转写结果和速度开关
  let releaseOpen, openPaused;
  const openGate = new Promise(r => { releaseOpen = r; });
  const openEntered = new Promise(r => { openPaused = r; });
  const realOpen = fs.promises.open;
  let hookedChunk = false;
  const openMock = t.mock.method(fs.promises, 'open', async (file, flags, ...rest) => {
    if (!hookedChunk && flags === 'a' && String(file).endsWith('recording-full.mp4')) {
      hookedChunk = true;
      openPaused();
      await openGate;
    }
    return realOpen.call(fs.promises, file, flags, ...rest);
  });

  const chunkTask = m.captureAsync(meeting.id, { kind: 'recording-chunk', key, at: 1000, durationMs: 1000, offset: 0, data: toAB(mp4) });
  await openEntered;
  // 写盘等待期间并发插入：一条提问 + 一条转写结果（更新音频 asr='done' 并追加 transcript）+ 切速度开关
  m.control(meeting.id, 'ask', '这段结论由谁负责？');
  const mid = m.load(meeting.id);
  const targetAudio = mid.events.find(e => e.seq === audioSeq);
  targetAudio.asr = 'done';
  m.event(mid, 'transcript', { at: 0, end: 1000, track: 'system', text: '测试转写原话', speaker: 's1' });
  m.save(mid);
  m.control(meeting.id, 'speed', 'deep');
  releaseOpen();
  await chunkTask;
  openMock.mock.restore();

  const afterChunk = m.load(meeting.id);
  assert.equal(afterChunk.recording.bytes, mp4.length, '录像块写入已生效');
  assert.equal(afterChunk.answers.length, 1, '写盘期间的提问未被覆盖');
  assert.equal(afterChunk.answers[0].q, '这段结论由谁负责？');
  assert.equal(afterChunk.events.find(e => e.seq === audioSeq).asr, 'done', '音频转写完成标记未被回退');
  assert.ok(afterChunk.events.some(e => e.kind === 'transcript' && e.text === '测试转写原话'), '转写结果未被覆盖');
  assert.equal(afterChunk.speed, 'deep', '速度开关未被弹回');

  // 2) 同样验证截图异步写盘（fs.promises.writeFile）期间并发写入提问和转写结果也不被覆盖
  let releaseWrite, writePaused;
  const writeGate = new Promise(r => { releaseWrite = r; });
  const writeEntered = new Promise(r => { writePaused = r; });
  const realWriteFile = fs.promises.writeFile;
  let hookedSlide = false;
  const writeMock = t.mock.method(fs.promises, 'writeFile', async (file, data, ...rest) => {
    if (!hookedSlide && String(file).endsWith('.jpg')) {
      hookedSlide = true;
      writePaused();
      await writeGate;
    }
    return realWriteFile.call(fs.promises, file, data, ...rest);
  });

  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const slideTask = m.captureAsync(meeting.id, { kind: 'slide', at: 2000, data: toAB(jpg), forced: true });
  await writeEntered;
  m.control(meeting.id, 'ask', '截图写盘期间的第二问');
  const mid2 = m.load(meeting.id);
  m.event(mid2, 'transcript', { at: 1000, end: 2000, track: 'mic', text: '截图写盘期间的转写', speaker: 's2' });
  m.save(mid2);
  releaseWrite();
  await slideTask;
  writeMock.mock.restore();

  const afterSlide = m.load(meeting.id);
  assert.equal(afterSlide.answers.length, 2, '截图写盘期间的第二问未被覆盖');
  assert.ok(afterSlide.events.some(e => e.kind === 'transcript' && e.text === '截图写盘期间的转写'), '截图写盘期间的转写未被覆盖');
  assert.equal(afterSlide.events.filter(e => e.kind === 'slide').length, 1, '新截图事件正常入库');
});

test('P1-3 截图 toBlob 编码期间点击暂停：编码完成后直接丢弃不入队，不影响后续继续录制', async () => {
  const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  let resolveBlob;
  const fakeCanvas = () => ({
    width: 0, height: 0,
    getContext: () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(160 * 90 * 4).fill(90) }) }),
    toBlob(cb) { resolveBlob = () => cb({ arrayBuffer: async () => jpgBytes.buffer.slice(0) }); },
  });
  const saved = [];
  const cap = new MeetingCapture({
    document: { createElement: () => fakeCanvas() },
    window: { performance: { now: () => 1000 } },
    save: async item => saved.push(item),
    status: () => {},
  });
  cap.started = 0;
  cap.crop = { x: 0, y: 0, w: 1, h: 1 };
  cap.video = { videoWidth: 160, videoHeight: 90 };
  cap.running = true;
  cap.paused = false;

  const task = cap.frame(true);
  assert.equal(typeof resolveBlob, 'function', 'toBlob 正在异步编码中');
  cap.paused = true; // 模拟编码期间用户点暂停
  resolveBlob();
  await task;

  assert.equal(cap.queue.length, 0, '暂停后完成的截图不得入队');
  assert.equal(saved.length, 0, '暂停后完成的截图不得发往主进程');
  assert.doesNotThrow(() => cap.assertCanResume(), '队列干净，后续可以正常继续录制');
});

test('同一页截图覆盖写走临时文件+原子改名，写入期间原图完整不残缺', async t => {
  const { m } = companion(t), meeting = m.create({ title: '截图原子覆盖' });
  const toAB = b => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  const jpg1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x01, 0xff, 0xd9]);
  const jpg2 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x02, 0x03, 0xff, 0xd9]);

  await m.captureAsync(meeting.id, { kind: 'slide', at: 1000, data: toAB(jpg1) });
  const first = m.load(meeting.id).events.find(e => e.kind === 'slide');
  const slidePath = path.join(m.dir(meeting.id), first.file);
  assert.ok(fs.readFileSync(slidePath).equals(jpg1));

  // 拦截覆盖写的 writeFile(.tmp)：在 .tmp 还没写完/改名前，原图路径依然是完整的 jpg1
  let sawTmpWrite = false, originalIntactDuringWrite = false;
  const realWrite = fs.promises.writeFile;
  const writeMock = t.mock.method(fs.promises, 'writeFile', async (file, data, ...rest) => {
    if (String(file) === slidePath + '.tmp') {
      sawTmpWrite = true;
      originalIntactDuringWrite = fs.readFileSync(slidePath).equals(jpg1);
    }
    return realWrite.call(fs.promises, file, data, ...rest);
  });
  const renameMock = t.mock.method(fs.promises, 'rename');

  const res = await m.captureAsync(meeting.id, { kind: 'slide', at: 5000, data: toAB(jpg2), minor: true });
  writeMock.mock.restore();
  renameMock.mock.restore();

  assert.equal(res.superseded, first.seq);
  assert.equal(sawTmpWrite, true, '覆盖写先写 .tmp 临时文件');
  assert.equal(originalIntactDuringWrite, true, '写 .tmp 期间原图完整不被截断');
  assert.ok(renameMock.mock.calls.some(c => c.arguments[0] === slidePath + '.tmp' && c.arguments[1] === slidePath), '通过 rename 原子替换原图');
  assert.ok(fs.readFileSync(slidePath).equals(jpg2), '替换后磁盘上是完整新图');
  assert.equal(fs.existsSync(slidePath + '.tmp'), false, '替换后不残留 .tmp 文件');
  assert.equal(m.load(meeting.id).events.find(e => e.seq === first.seq).builds, 1);
});
