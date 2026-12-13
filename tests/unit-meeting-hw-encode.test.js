'use strict';
// 显卡编码：mimeType 顺序（High -> Main -> Baseline -> WebM）、1080p@30fps 探测与兜底、会议记录写入（是 / 否 / 未知）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { MIMES, MIMES_NO_HW, orderedMimes, chunkHasVideo, HW_PROBE_CONFIG, HW_ENCODE_LABELS, videoCodec, videoContentType, probeHardwareEncode, MeetingRecorder } = require('../renderer/meeting-recorder');
const { MeetingCompanion, hwEncodeLabel } = require('../core/company-assistant/meeting');
const { mp4Fixture, webmFixture } = require('./helpers/meeting-media-fixtures');

test('mimeType 首选 High，再 Main，再 Baseline，最后 WebM', () => {
  assert.deepEqual([...MIMES], [
    'video/mp4;codecs=avc1.640028,mp4a.40.2',
    'video/mp4;codecs=avc1.4D0028,mp4a.40.2',
    'video/mp4;codecs=avc1.42E01F,mp4a.40.2',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp8',
    'video/webm',
  ]);
  assert.equal(videoCodec(MIMES[0]), 'avc1.640028');
  assert.equal(videoContentType(MIMES[0]), 'video/mp4;codecs=avc1.640028');
  assert.equal(videoCodec(MIMES[1]), 'avc1.4D0028');
  assert.equal(videoCodec(MIMES[2]), 'avc1.42E01F');
});

test('MediaRecorder.open 按 High -> Main -> Baseline -> WebM 选第一个受支持的编码', async () => {
  const mk = supported => {
    class FakeMR { static isTypeSupported(t) { return supported.includes(t); } }
    class FakeAudioContext {
      createMediaStreamDestination() { return { stream: { getAudioTracks: () => [] } }; }
      async resume() {}
    }
    class FakeStream { constructor(tracks) { this.tracks = tracks; } }
    const win = { MediaRecorder: FakeMR, AudioContext: FakeAudioContext, MediaStream: FakeStream };
    const stream = { getVideoTracks: () => [{}], getAudioTracks: () => [] };
    return new MeetingRecorder({ window: win, streams: [stream], elapsed: () => 0, save: async () => {}, onError() {} });
  };
  const r1 = mk([MIMES[2], MIMES[0], MIMES[1]]);
  await r1.open();
  assert.equal(r1.mime, 'video/mp4;codecs=avc1.640028,mp4a.40.2');

  const r2 = mk([MIMES[2], MIMES[1], MIMES[3]]);
  await r2.open();
  assert.equal(r2.mime, 'video/mp4;codecs=avc1.4D0028,mp4a.40.2');

  const r3 = mk([MIMES[2], MIMES[3]]);
  await r3.open();
  assert.equal(r3.mime, 'video/mp4;codecs=avc1.42E01F,mp4a.40.2');

  const r4 = mk([MIMES[3]]);
  await r4.open();
  assert.equal(r4.mime, 'video/webm;codecs=vp8,opus');
});

test('probeHardwareEncode 用 1080p 30fps（超 720p30 阈值）问 mediaCapabilities.encodingInfo', async () => {
  assert.ok(HW_PROBE_CONFIG.width * HW_PROBE_CONFIG.height * HW_PROBE_CONFIG.framerate > 1280 * 720 * 30);
  assert.deepEqual({ w: HW_PROBE_CONFIG.width, h: HW_PROBE_CONFIG.height, fps: HW_PROBE_CONFIG.framerate }, { w: 1920, h: 1080, fps: 30 });

  const asked = [];
  const winYes = {
    MediaRecorder: { isTypeSupported: m => m === MIMES[0] || m === MIMES[1] },
    navigator: {
      mediaCapabilities: {
        encodingInfo: async cfg => { asked.push(cfg); return { supported: true, smooth: true, powerEfficient: true }; },
      },
    },
  };
  const yes = await probeHardwareEncode(winYes);
  assert.equal(yes.hwEncode, 'yes');
  assert.equal(yes.label, '是');
  assert.equal(yes.method, 'mediaCapabilities');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].type, 'record');
  assert.deepEqual(
    { contentType: asked[0].video.contentType, width: asked[0].video.width, height: asked[0].video.height, framerate: asked[0].video.framerate },
    { contentType: 'video/mp4;codecs=avc1.640028', width: 1920, height: 1080, framerate: 30 },
  );

  const winNo = {
    MediaRecorder: { isTypeSupported: () => true },
    navigator: {
      mediaCapabilities: {
        encodingInfo: async () => ({ supported: true, smooth: true, powerEfficient: false }),
      },
    },
  };
  const no = await probeHardwareEncode(winNo);
  assert.equal(no.hwEncode, 'no');
  assert.equal(no.label, '否');
});

test('probeHardwareEncode 在 type=record 不被支持（如 Electron 41）时回退 VideoEncoder.isConfigSupported', async () => {
  const asked = [];
  const makeWin = supported => ({
    MediaRecorder: { isTypeSupported: () => true },
    navigator: {
      mediaCapabilities: {
        encodingInfo: async () => { throw new TypeError("The provided value 'record' is not a valid enum value of type MediaEncodingType."); },
      },
    },
    VideoEncoder: {
      isConfigSupported: async cfg => { asked.push(cfg); return { supported, config: cfg }; },
    },
  });
  const yes = await probeHardwareEncode(makeWin(true));
  assert.equal(yes.hwEncode, 'yes');
  assert.equal(yes.method, 'videoEncoder');
  assert.equal(asked[0].codec, 'avc1.640028');
  assert.equal(asked[0].width, 1920);
  assert.equal(asked[0].height, 1080);
  assert.equal(asked[0].framerate, 30);
  assert.equal(asked[0].hardwareAcceleration, 'prefer-hardware');

  const no = await probeHardwareEncode(makeWin(false));
  assert.equal(no.hwEncode, 'no');
  assert.equal(no.label, '否');
});

test('probeHardwareEncode 探测不可用或超时时返回未知', async () => {
  const unknown1 = await probeHardwareEncode({ MediaRecorder: { isTypeSupported: () => true }, navigator: {} });
  assert.equal(unknown1.hwEncode, 'unknown');
  assert.equal(unknown1.label, '未知');

  const unknown2 = await probeHardwareEncode({
    MediaRecorder: { isTypeSupported: () => true },
    navigator: { mediaCapabilities: { encodingInfo: () => new Promise(() => {}) } },
  }, { timeoutMs: 30 });
  assert.equal(unknown2.hwEncode, 'unknown');
  assert.equal(HW_ENCODE_LABELS[unknown2.hwEncode], '未知');
});

test('会议记录保存显卡编码结果（是 / 否 / 未知）', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-hw-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const c = new MeetingCompanion({ dir: root, workspace: root, changed() {}, sessionBusy: () => false, lastFinal: () => null }, { powerSaveBlocker: false, meetingAsr: { status: () => ({ ready: false }), close() {} } });
  c.tools = { start: async () => {}, bind() {}, close() {}, unbind() {} }; c.start = () => {}; c.tick = async () => {};
  t.after(() => c.close());

  const m1 = c.create({ title: '硬编开', hwEncode: 'yes' });
  assert.equal(c.load(m1.id).hwEncode, 'yes');
  assert.equal(hwEncodeLabel(c.load(m1.id).hwEncode), '是');
  c.control(m1.id, 'stop');

  const m2 = c.create({ title: '硬编关', hwEncode: 'no' });
  assert.equal(c.load(m2.id).hwEncode, 'no');
  assert.equal(hwEncodeLabel(c.load(m2.id).hwEncode), '否');
  c.control(m2.id, 'stop');

  const m3 = c.create({ title: '默认未知', hwEncode: 'invalid' });
  assert.equal(c.load(m3.id).hwEncode, 'unknown');
  assert.equal(hwEncodeLabel(c.load(m3.id).hwEncode), '未知');
});

test('P1-6 显卡编码为「否」时 Baseline 排第一；「是」或「未知」维持 High -> Main -> Baseline -> WebM', async () => {
  assert.equal(orderedMimes('no')[0], 'video/mp4;codecs=avc1.42E01F,mp4a.40.2');
  assert.deepEqual([...orderedMimes('no')], [...MIMES_NO_HW]);
  assert.deepEqual([...orderedMimes('yes')], [...MIMES]);
  assert.deepEqual([...orderedMimes('unknown')], [...MIMES]);

  const openWith = async hwEncode => {
    class FakeMR { static isTypeSupported() { return true; } }
    class FakeAudioContext { createMediaStreamDestination() { return { stream: { getAudioTracks: () => [] } }; } async resume() {} }
    class FakeStream { constructor(tracks) { this.tracks = tracks; } }
    const win = { MediaRecorder: FakeMR, AudioContext: FakeAudioContext, MediaStream: FakeStream };
    const r = new MeetingRecorder({ window: win, streams: [{ getVideoTracks: () => [{}], getAudioTracks: () => [] }], elapsed: () => 0, save: async () => {}, onError() {}, hwEncode });
    await r.open();
    return r;
  };
  assert.equal((await openWith('no')).mime, 'video/mp4;codecs=avc1.42E01F,mp4a.40.2');
  assert.equal((await openWith('yes')).mime, 'video/mp4;codecs=avc1.640028,mp4a.40.2');
  assert.equal((await openWith('unknown')).mime, 'video/mp4;codecs=avc1.640028,mp4a.40.2');
});

test('P1-6 视频编码器起不来但音频已有数据时，仍回退到下一种格式并替换启动失败的录像文件', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-hw-fb-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const c = new MeetingCompanion({ dir: root, workspace: root, changed() {}, meetingChanged() {}, sessionBusy: () => false, lastFinal: () => null }, { powerSaveBlocker: false, meetingAsr: { status: () => ({ ready: false }), close() {} } });
  c.tools = { start: async () => {}, bind() {}, close() {}, unbind() {} }; c.start = () => {}; c.tick = async () => {};
  t.after(() => c.close());
  const meeting = c.create({ title: '视频失败回退', hwEncode: 'yes' });

  // 构造只有音频轨标签（soun）、不含视频轨（vide/avc1）的 MP4 头部，模拟「音频已出数据但视频编码器失败」
  const audioOnlyMp4 = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisom0000isommp41soun')]);
  const videoMp4 = Buffer.concat([mp4Fixture(), Buffer.from('videavc1')]);
  assert.equal(chunkHasVideo(audioOnlyMp4, MIMES[0]), false);
  assert.equal(chunkHasVideo(videoMp4, MIMES[0]), true);

  const webm = webmFixture();
  const instances = [], errors = [];
  let now = 0;
  class FakeMR {
    static isTypeSupported(m) { return m === MIMES[0] || m === MIMES[3]; }
    constructor(_s, opts) { this.opts = opts; this.state = 'inactive'; instances.push(this); }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; queueMicrotask(() => this.onstop?.()); }
  }
  class FakeAC { createMediaStreamDestination() { return { stream: { getAudioTracks: () => [{}], getTracks: () => [] } }; } async resume() {} async close() {} }
  class FakeMS { constructor(t) { this.t = t; } getVideoTracks() { return [{ getSettings: () => ({ width: 1280, height: 720 }) }]; } }
  const win = { MediaRecorder: FakeMR, AudioContext: FakeAC, MediaStream: FakeMS, crypto: { randomUUID } };
  const rec = new MeetingRecorder({
    window: win,
    streams: [{ getVideoTracks: () => [{ getSettings: () => ({ width: 1280, height: 720 }) }], getAudioTracks: () => [] }],
    elapsed: () => now,
    save: item => c.captureAsync(meeting.id, item),
    onError: msg => errors.push(msg),
    hwEncode: 'yes',
  });
  await rec.open();
  assert.equal(rec.mime, MIMES[0], '先试 High 档');
  rec.start();
  assert.equal(instances.length, 1);

  // 1) High 档音频先吐出 1 块并已发给主进程落盘（rec.full 已建好 recording-full.mp4）
  now = 1000;
  instances[0].ondataavailable({ data: { size: audioOnlyMp4.length, arrayBuffer: async () => audioOnlyMp4.buffer.slice(audioOnlyMp4.byteOffset, audioOnlyMp4.byteOffset + audioOnlyMp4.byteLength) } });
  await rec.pending;
  await rec.drain();
  assert.equal(c.load(meeting.id).recording.full.file, 'recording-full.mp4');

  // 2) 随后视频编码器报 onerror：虽然 hasData=true，仍应自动回退到 WebM 并替换失败的启动文件
  now = 1500;
  instances[0].onerror({ error: new Error('Video encoder initialization failed') });
  assert.equal(errors.length, 0, '可回退时不向用户报致命错误');
  assert.equal(instances.length, 2, '自动拉起下一种编码器');
  assert.equal(rec.mime, MIMES[3], '已切到 WebM');

  // 3) WebM 正常录出数据并正常收尾，主进程替换掉损坏的 mp4 文件，最终录像可修复可播放
  now = 3000;
  instances[1].ondataavailable({ data: { size: webm.length, arrayBuffer: async () => webm.buffer.slice(webm.byteOffset, webm.byteOffset + webm.byteLength) } });
  now = 5000;
  await rec.close();
  await c.recording.repairs.get(meeting.id);
  const done = c.load(meeting.id).recording.full;
  assert.equal(done.file, 'recording-full.webm', '主进程已用回退后的 WebM 替换掉只录到声音的启动 MP4');
  assert.equal(done.status, 'ready');
  assert.equal(done.seekIndexVersion, 1);
  assert.equal(fs.existsSync(path.join(c.dir(meeting.id), 'recording-full.mp4')), false, '启动失败的 MP4 文件已清理');

  // 4) 保护边界：已正常录出 >3 块带视频轨的数据后中途报错，不得回退清空已有录像
  const recMid = new MeetingRecorder({ window: win, streams: [{ getVideoTracks: () => [{ getSettings: () => ({ width: 1280, height: 720 }) }], getAudioTracks: () => [] }], elapsed: () => now, save: async () => {}, onError: msg => errors.push(msg), hwEncode: 'yes' });
  await recMid.open();
  recMid.start();
  const cur = instances[instances.length - 1];
  const validMp4 = videoMp4;
  for (let i = 0; i < 4; i++) {
    now += 4000;
    cur.ondataavailable({ data: { size: validMp4.length, arrayBuffer: async () => validMp4.buffer.slice(validMp4.byteOffset, validMp4.byteOffset + validMp4.byteLength) } });
  }
  await recMid.pending;
  const countBefore = instances.length;
  cur.onerror({ error: new Error('mid-meeting failure') });
  assert.equal(instances.length, countBefore, '正常录出视频后中途报错不再切格式清空原片');
  assert.equal(errors.length, 1);

  // 5) 保护边界：即使一直没识别到视频字节，超过开录 30 秒后报错也不得回退删掉已录的音频录像；30 秒内仍允许回退
  let tLong = 0;
  const longErrors = [], longInstances = [];
  class FakeMRLong {
    static isTypeSupported(m) { return m === MIMES[0] || m === MIMES[3]; }
    constructor(_s, opts) { this.opts = opts; this.state = 'inactive'; longInstances.push(this); }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; queueMicrotask(() => this.onstop?.()); }
  }
  const winLong = { MediaRecorder: FakeMRLong, AudioContext: FakeAC, MediaStream: FakeMS, crypto: { randomUUID } };
  const recOver30 = new MeetingRecorder({ window: winLong, streams: [{ getVideoTracks: () => [{ getSettings: () => ({ width: 1280, height: 720 }) }], getAudioTracks: () => [] }], elapsed: () => tLong, save: async () => {}, onError: msg => longErrors.push(msg), hwEncode: 'yes' });
  await recOver30.open();
  recOver30.start();
  const overInst = longInstances[0];
  tLong = 1000;
  overInst.ondataavailable({ data: { size: audioOnlyMp4.length, arrayBuffer: async () => audioOnlyMp4.buffer.slice(audioOnlyMp4.byteOffset, audioOnlyMp4.byteOffset + audioOnlyMp4.byteLength) } });
  await recOver30.pending;
  tLong = 35000; // 已超过开录 30 秒
  overInst.onerror({ error: new Error('late encoder failure') });
  assert.equal(longInstances.length, 1, '超过 30 秒后即使未见视频字节也不再回退替换已有录像');
  assert.equal(recOver30.mime, MIMES[0]);
  assert.equal(longErrors.length, 1);

  // 对比：30 秒内（如 15 秒、已吐出 >3 块仅音频数据）仍允许回退
  let tWithin = 0;
  const withinErrors = [];
  const recWithin30 = new MeetingRecorder({ window: winLong, streams: [{ getVideoTracks: () => [{ getSettings: () => ({ width: 1280, height: 720 }) }], getAudioTracks: () => [] }], elapsed: () => tWithin, save: async () => {}, onError: msg => withinErrors.push(msg), hwEncode: 'yes' });
  await recWithin30.open();
  recWithin30.start();
  const withinInst = longInstances[longInstances.length - 1];
  for (let i = 1; i <= 4; i++) {
    tWithin = i * 3000;
    withinInst.ondataavailable({ data: { size: audioOnlyMp4.length, arrayBuffer: async () => audioOnlyMp4.buffer.slice(audioOnlyMp4.byteOffset, audioOnlyMp4.byteOffset + audioOnlyMp4.byteLength) } });
  }
  await recWithin30.pending;
  tWithin = 15000;
  withinInst.onerror({ error: new Error('startup video failure within 30s') });
  assert.equal(withinErrors.length, 0);
  assert.equal(recWithin30.mime, MIMES[3], '开录 30 秒内音频先吐出多块但无视频轨仍回退到 WebM');
});
