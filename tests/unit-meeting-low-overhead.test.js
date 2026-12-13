'use strict';
// 会议「低开销」录制档（2026-11-30）：档位约束、开关记忆与全局低开销模式联动、识别线程数按会议走、续录沿用原档。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { MeetingCapture, CAPTURE_PROFILES, captureProfile } = require('../renderer/meeting-capture');
const { MeetingRecorder } = require('../renderer/meeting-recorder');
const choice = require('../renderer/meeting-low-overhead');
const { MeetingAsr } = require('../core/company-assistant/meeting-asr');
const { MeetingCompanion } = require('../core/company-assistant/meeting');
const { meetingTemplate } = require('../renderer/company-meeting-template');

const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-low-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

async function askedConstraints(lowOverhead) {
  let asked;
  const window = { navigator: { mediaDevices: { getUserMedia: async c => { asked = c; throw Object.assign(new Error('stop here'), { name: 'OverconstrainedError' }); } } } };
  const capture = new MeetingCapture({ document: {}, window, save: async () => {}, status: () => {}, lowOverhead });
  await assert.rejects(capture.open('screen:0:0', { system: true, mic: false }), /stop here/);
  return asked.video.mandatory;
}

test('低开销档：采集 1280×720 上限、每秒 2 帧；正常档 1920×1080、5 帧；都只给上限', async () => {
  const low = await askedConstraints(true), normal = await askedConstraints(false);
  assert.deepEqual({ w: low.maxWidth, h: low.maxHeight, fps: low.maxFrameRate }, { w: 1280, h: 720, fps: 2 });
  assert.deepEqual({ w: normal.maxWidth, h: normal.maxHeight, fps: normal.maxFrameRate }, { w: 1920, h: 1080, fps: 5 });
  for (const m of [low, normal]) assert.ok(!('minWidth' in m) && !('minHeight' in m));
  assert.equal(captureProfile(true), CAPTURE_PROFILES.low); assert.equal(captureProfile(false), CAPTURE_PROFILES.normal);
  assert.ok(Object.isFrozen(CAPTURE_PROFILES.low));
});

test('采集打开后为视频轨设置 contentHint=detail，关键帧间隔保持 2 秒', async () => {
  const track = { contentHint: '', stop() {}, getSettings: () => ({ width: 1920, height: 1080 }) };
  const stream = { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] };
  class FakeMR { static isTypeSupported() { return true; } constructor(_s, opts) { this.opts = opts; this.state = 'inactive'; } start() { this.state = 'recording'; } }
  class FakeAC { createMediaStreamDestination() { return { stream: { getAudioTracks: () => [], getTracks: () => [] } }; } async resume() {} async close() {} }
  class FakeMS { constructor(t) { this.t = t; } getVideoTracks() { return this.t; } }
  const win = {
    navigator: { mediaDevices: { getUserMedia: async () => stream } },
    MediaRecorder: FakeMR, AudioContext: FakeAC, MediaStream: FakeMS,
    performance: { now: () => 0 }, crypto: { randomUUID: () => 'k' },
  };
  const doc = { createElement: () => ({ muted: false, srcObject: null, play: async () => {} }) };
  const capture = new MeetingCapture({ document: doc, window: win, save: async () => {}, status: () => {} });
  capture.started = 0;
  await capture.open('screen:0:0', { system: false, mic: false });
  assert.equal(track.contentHint, 'detail');
  const part = capture.recorder.part();
  assert.equal(part.recorder.opts.videoKeyFrameIntervalDuration, 2000);
  assert.equal(part.recorder.opts.videoBitsPerSecond, 1200000);
  part.recorder.state = 'inactive'; part.done = Promise.resolve(); capture.recorder.active.clear();
  await capture.dispose();
});

test('录像码率跟档位走：低开销 0.5 Mbps，默认 1.2 Mbps', () => {
  const seen = [];
  class FakeMR { constructor(stream, opts) { seen.push(opts); this.state = 'recording'; } start() {} }
  const track = { getSettings: () => ({ width: 1280, height: 720 }) };
  for (const bits of [500000, undefined]) {
    const r = new MeetingRecorder({ window: { MediaRecorder: FakeMR, crypto: { randomUUID: () => 'k' } }, streams: [], elapsed: () => 0, save: async () => {}, onError() {}, ...(bits ? { videoBitsPerSecond: bits } : {}) });
    r.stream = { getVideoTracks: () => [track] }; r.mime = 'video/mp4'; r.part();
  }
  assert.deepEqual(seen.map(o => o.videoBitsPerSecond), [500000, 1200000]);
  assert.equal(CAPTURE_PROFILES.low.videoBitsPerSecond, 500000);
  assert.equal(CAPTURE_PROFILES.normal.videoBitsPerSecond, 1200000);
});

test('低开销档精选画面每 2 秒比一次、正常档每秒一次；心跳都是每秒一次；低开销档顺带刷静态预览', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const run = lowOverhead => {
    const saved = [], capture = new MeetingCapture({ document: {}, window: { performance: { now: () => 0 } }, save: async () => {}, status: () => {}, lowOverhead });
    let frames = 0, stills = 0; capture.frame = async () => { frames++; }; capture.drawStill = () => { stills++; };
    capture.enqueue = item => saved.push(item.kind);
    capture.start({ x: 0, y: 0, w: 1, h: 1 }); frames = 0;  // start 里那一张强制截图不算
    t.mock.timers.tick(6000); clearInterval(capture.timer);
    return { frames, stills, beats: saved.filter(k => k === 'heartbeat').length };
  };
  assert.deepEqual(run(true), { frames: 3, stills: 3, beats: 6 });
  assert.deepEqual(run(false), { frames: 6, stills: 6, beats: 6 });
});

test('静态预览：按比例缩到不超过 960×540，没给画布时什么都不做', () => {
  const capture = new MeetingCapture({ document: {}, window: {}, save: async () => {}, status: () => {}, lowOverhead: true });
  capture.video = { videoWidth: 1280, videoHeight: 720 };
  capture.drawStill(); // 没有 stillCanvas 不报错
  const drawn = []; capture.stillCanvas = { width: 0, height: 0, getContext: () => ({ drawImage: (...a) => drawn.push(a.slice(1)) }) };
  capture.drawStill();
  assert.deepEqual([capture.stillCanvas.width, capture.stillCanvas.height], [960, 540]); assert.deepEqual(drawn[0], [0, 0, 960, 540]);
  capture.video = { videoWidth: 1280, videoHeight: 1024 }; capture.drawStill();
  assert.deepEqual([capture.stillCanvas.width, capture.stillCanvas.height], [675, 540]);
});

test('开关默认值：全局低开销开着默认勾上；全局状态没变时记住上次的选择；全局变了跟全局走', () => {
  assert.equal(choice.initialLowOverhead(null, false), false);
  assert.equal(choice.initialLowOverhead(null, true), true);
  assert.equal(choice.initialLowOverhead({ on: true, global: false, source: 'user' }, false), true, '全局没开、上次手动勾上 → 记住');
  assert.equal(choice.initialLowOverhead({ on: false, global: true, source: 'user' }, true), false, '全局开着、上次手动取消 → 记住');
  assert.equal(choice.initialLowOverhead({ on: true, global: false }, false), false, '无 source 标记的旧记录按自动处理，不锁死');
  assert.equal(choice.initialLowOverhead({ on: false, global: true }, true), true, '无 source 标记的旧记录跟随全局');
  assert.equal(choice.initialLowOverhead({ on: false, global: false }, true), true, '之后打开了全局 → 勾上');
  assert.equal(choice.initialLowOverhead({ on: true, global: true }, false), false, '之后关了全局 → 不勾');
  assert.equal(choice.initialLowOverhead({ on: 'x', global: false }, false), false, '存坏了按全局');
  const store = new Map(), storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  assert.equal(choice.readChoice(storage), null);
  choice.saveChoice(storage, true, false); assert.deepEqual(choice.readChoice(storage), { on: true, global: false, source: 'user' });
  choice.saveChoice(storage, true, false, 'auto'); assert.deepEqual(choice.readChoice(storage), { on: true, global: false, source: 'auto' });
  store.set(choice.KEY, '{坏'); assert.equal(choice.readChoice(storage), null);
  assert.doesNotThrow(() => choice.saveChoice({ setItem() { throw new Error('quota'); } }, true, true));
});

test('开录前自动选档：无显卡编码 / 剩余物理内存 < 4 GB / 逻辑核 <= 4 自动勾低开销并给原因；尊重用户手动修改', () => {
  const GB = 1024 ** 3;
  const goodMachine = { hwEncode: 'yes', totalBytes: 32 * GB, usage: 0.5, cores: 16 };
  assert.deepEqual(choice.resolveLowOverhead(null, false, goodMachine), { on: false, source: 'default', reason: '', reasons: [] });

  // 1) 没有显卡编码
  const noHw = choice.resolveLowOverhead(null, false, { ...goodMachine, hwEncode: 'no' });
  assert.equal(noHw.on, true); assert.equal(noHw.source, 'auto');
  assert.equal(noHw.reason, '这台电脑没有显卡编码，已自动选低开销');

  // 2) 剩余物理内存 < 4 GB（按 总内存 * (1 - 占用率) 算）
  const lowMem = choice.resolveLowOverhead(null, false, { hwEncode: 'yes', totalBytes: 16 * GB, usage: 0.8, cores: 8 });
  assert.equal(lowMem.on, true); assert.equal(lowMem.source, 'auto');
  assert.match(lowMem.reason, /内存不足 4 GB.*已自动选低开销/);

  // 恰好 >= 4 GB 不触发
  const okMem = choice.resolveLowOverhead(null, false, { hwEncode: 'yes', totalBytes: 16 * GB, usage: 0.75, cores: 8 });
  assert.equal(okMem.on, false); assert.equal(okMem.source, 'default');

  // 3) 逻辑核 <= 4
  const lowCores = choice.resolveLowOverhead(null, false, { ...goodMachine, cores: 4 });
  assert.equal(lowCores.on, true); assert.equal(lowCores.source, 'auto');
  assert.match(lowCores.reason, /4 个逻辑核.*已自动选低开销/);

  // 4) 多条件同时命中
  const both = choice.resolveLowOverhead(null, false, { hwEncode: 'no', totalBytes: 8 * GB, usage: 0.75, cores: 4 });
  assert.equal(both.on, true); assert.equal(both.reasons.length, 3);
  assert.match(both.reason, /没有显卡编码.*内存不足 4 GB.*4 个逻辑核.*已自动选低开销/);

  // 5) 用户手动取消（必须带 source:'user'）→ 尊重用户，不显示自动原因
  const manualOff = choice.resolveLowOverhead({ on: false, global: false, source: 'user' }, false, { ...goodMachine, hwEncode: 'no' });
  assert.equal(manualOff.on, false); assert.equal(manualOff.source, 'user'); assert.equal(manualOff.reason, '');

  // 5b) 老版本无 source 字段的旧记录 { on: false, global: false } 按自动处理，遇到无显卡/低内存仍自动勾选低开销
  const legacyNoSource = choice.resolveLowOverhead({ on: false, global: false }, false, { ...goodMachine, hwEncode: 'no' });
  assert.equal(legacyNoSource.on, true); assert.equal(legacyNoSource.source, 'auto');
  assert.match(legacyNoSource.reason, /没有显卡编码.*已自动选低开销/);
  const legacyRecovered = choice.resolveLowOverhead({ on: true, global: false }, false, goodMachine);
  assert.equal(legacyRecovered.on, false); assert.equal(legacyRecovered.source, 'default');

  // 6) 上次只是「自动」选中 → 机器恢复充裕后自动回到不勾，不锁死
  const autoRecovered = choice.resolveLowOverhead({ on: true, global: false, source: 'auto' }, false, goodMachine);
  assert.equal(autoRecovered.on, false); assert.equal(autoRecovered.source, 'default');

  // 7) 显卡编码未知（unknown）不误判为无显卡编码
  const unknownHw = choice.resolveLowOverhead(null, false, { ...goodMachine, hwEncode: 'unknown' });
  assert.equal(unknownHw.on, false);

  // 8) readMachineMetrics 使用物理内存口径
  const metrics = choice.readMachineMetrics({ hwEncode: 'no', osApi: { totalmem: () => 16 * GB, freemem: () => 2 * GB, cpus: () => [1, 2, 3, 4] } });
  assert.equal(metrics.cores, 4);
  assert.equal(choice.evaluateAutoLowOverhead(metrics).reasons.length, 3);
});

test('会议页：开始按钮旁有「低开销」勾选框与自动选档原因占位，说明放在 ⓘ 悬停里', () => {
  const html = meetingTemplate();
  assert.match(html, /<input type="checkbox" data-m="low-overhead">低开销<\/label>/);
  assert.match(html, /data-m="low-overhead-reason"/);
  assert.ok(html.includes(choice.HINT) && /field-hint-icon/.test(html));
  assert.equal(choice.HINT, '画面 720p、每秒 2 帧，适合看幻灯片的会；声音和转写不受影响');
  assert.match(html, /<canvas data-m="live-still"/);
});

function fakeWorker(spawns, optsLog = []) {
  let pid = 40000;
  return (exe, args, opts) => {
    const p = new EventEmitter(); p.pid = ++pid; p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.stdin = new PassThrough();
    p.kill = () => setImmediate(() => p.emit('exit', 0)); spawns.push(opts.env.MEETING_ASR_THREADS); optsLog.push(opts);
    p.stdin.on('data', b => { for (const line of b.toString().split('\n').filter(Boolean)) { const r = JSON.parse(line); setImmediate(() => p.stdout.write(JSON.stringify({ id: r.id, segments: [] }) + '\n')); } });
    return p;
  };
}
test('转写让路：默认 1 线程、启动后设低于正常优先级、windowsHide=true，显式改线程才换进程', async t => {
  const spawns = [], optsLog = [], prios = [], root = tmp(t);
  const asr = new MeetingAsr(root, {
    pack: { version: 't1', engine: 'sensevoice', files: [] },
    spawnImpl: fakeWorker(spawns, optsLog),
    setPriorityImpl: (pid, prio) => prios.push({ pid, prio }),
  });
  fs.mkdirSync(asr.home, { recursive: true }); fs.writeFileSync(asr.readyFile, '{}'); t.after(() => asr.close());
  await asr.transcribe('a.wav');
  await asr.transcribe('b.wav', { threads: 1, caption: true });
  assert.deepEqual(spawns, ['1'], '默认 1 线程，与显式 threads=1 复用同一进程');
  assert.equal(optsLog[0].windowsHide, true, '子进程必须 windowsHide: true');
  assert.equal(prios.length, 1);
  assert.equal(prios[0].prio, os.constants.priority.PRIORITY_BELOW_NORMAL);
  await asr.transcribe('c.wav', { threads: 2 });
  assert.deepEqual(spawns, ['1', '2'], '显式换线程数才换进程');
  await asr.transcribe('d.wav', { threads: 'x' });
  assert.deepEqual(spawns, ['1', '2', '1'], '无效值按默认 1 线程');
});

test('转写积压超过 3 段在状态里写「转写排队 N 段」，不改线程', async t => {
  const spawns = [], replies = [], root = tmp(t);
  const holdWorker = (exe, args, opts) => {
    const p = new EventEmitter(); p.pid = 50001; p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.stdin = new PassThrough();
    p.kill = () => setImmediate(() => p.emit('exit', 0)); spawns.push(opts.env.MEETING_ASR_THREADS);
    p.stdin.on('data', b => { for (const line of b.toString().split('\n').filter(Boolean)) replies.push({ p, r: JSON.parse(line) }); });
    return p;
  };
  const asr = new MeetingAsr(root, { pack: { version: 't1', engine: 'sensevoice', files: [] }, spawnImpl: holdWorker, setPriorityImpl() {} });
  fs.mkdirSync(asr.home, { recursive: true }); fs.writeFileSync(asr.readyFile, '{}'); t.after(() => asr.close());
  const jobs = [1, 2, 3].map(i => asr.transcribe(`s${i}.wav`));
  assert.equal(asr.status().queued, 3);
  assert.equal(asr.status().queueText, '', '3 段及以下不报排队');
  jobs.push(asr.transcribe('s4.wav'));
  assert.equal(asr.status().queued, 4);
  assert.equal(asr.status().queueText, '转写排队 4 段');
  assert.deepEqual(spawns, ['1'], '积压也不改线程');
  while (jobs.length) {
    await new Promise(r => setImmediate(r));
    if (replies.length) { const x = replies.shift(); x.p.stdout.write(JSON.stringify({ id: x.r.id, segments: [] }) + '\n'); }
    else break;
  }
  await Promise.all(jobs);
  assert.equal(asr.status().queueText, '');

  // MeetingCompanion 侧：单场待转写音频段 > 3 段同样在 status().asr.queueText 里体现
  const m = companion(t, []);
  const created = m.create({ title: '积压状态' });
  for (let i = 0; i < 3; i++) m.capture(created.id, { kind: 'audio', track: 'system', at: i * 1000, end: (i + 1) * 1000, data: wavBase64() });
  assert.equal(m.status(created.id).asr.queueText, '');
  m.capture(created.id, { kind: 'audio', track: 'system', at: 3000, end: 4000, data: wavBase64() });
  assert.equal(m.status(created.id).asr.queueText, '转写排队 4 段');
});

function companion(t, transcribe) {
  const root = tmp(t);
  const asr = { status: () => ({ ready: true }), transcribe: async (file, opts) => { transcribe.push(opts); return []; }, close() {} };
  const m = new MeetingCompanion({ dir: root, workspace: root, changed() {}, sessionBusy: () => false, lastFinal: () => null }, { meetingAsr: asr });
  clearInterval(m.timer); t.after(() => { try { m.close?.(); } catch {} });
  return m;
}
function wavBase64() { const b = Buffer.alloc(44 + 3200); b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(3200, 40); return b.toString('base64'); }

test('会议记下低开销档（续录据此沿用），这场的转写用 1 个线程；正常档不带线程数', async t => {
  const calls = [], m = companion(t, calls);
  const low = m.create({ title: '低开销', lowOverhead: true });
  assert.equal(m.load(low.id).lowOverhead, true);
  m.capture(low.id, { kind: 'audio', track: 'system', at: 0, end: 100, data: wavBase64() });
  await m.transcribeOne();
  assert.deepEqual(calls.at(-1), { voiceprint: true, threads: 1 });
  m.control(low.id, 'stop');
  const normal = m.create({ title: '正常' });
  assert.ok(!('lowOverhead' in m.load(normal.id)), '正常档不写这个字段');
  m.capture(normal.id, { kind: 'audio', track: 'system', at: 0, end: 100, data: wavBase64() });
  await m.transcribeOne();
  assert.deepEqual(calls.at(-1), { voiceprint: true });
});

// ---------- 审查返工（2026-11-30）----------
test('识别线程数：非有限值按默认；旧 Whisper 包收到 threads: 1 不为它换进程', async t => {
  const spawns = [], root = tmp(t), asr = new MeetingAsr(root, { pack: { version: 't1', engine: 'sensevoice', files: [] }, spawnImpl: fakeWorker(spawns) });
  fs.writeFileSync(path.join(root, 'ready.json'), '{}'); t.after(() => asr.close());  // 只有旧引擎就绪
  assert.equal(asr.engine(), 'whisper');
  await asr.transcribe('a.wav', { threads: 1 }); await asr.transcribe('b.wav'); await asr.transcribe('c.wav', { threads: Infinity }); await asr.transcribe('d.wav', { threads: 1 });
  assert.equal(spawns.length, 1, '旧引擎一直用同一个进程');
});

test('实时字幕：低开销会议的字幕识别也用 1 个线程，正常会议不带', async t => {
  const { MeetingCaption } = require('../core/company-assistant/meeting-caption');
  for (const lowOverhead of [true, false]) {
    const seen = [], meeting = { id: 'meet-low', state: 'recording', ...(lowOverhead ? { lowOverhead: true } : {}) };
    const companion = { a: { deps: { dataDir: tmp(t) } }, load: () => meeting, peek: () => meeting,
      asr: { status: () => ({ ready: true }), transcribe: async (file, o) => { seen.push(o); return { text: '', lang: '' }; } },
      engineFor: () => ({ harness: 'api-gateway', model: 'm' }), glossary: { apply: s => s, read: () => ({ terms: [] }) } };
    const cap = new MeetingCaption(companion, { fetchImpl: async () => new Response('x', { status: 500 }), send: () => {}, tmpDir: tmp(t), ensureProxy: async () => {},
      route: () => ({ ok: true, gateway: true, key: 'k', baseURL: 'http://127.0.0.1:1/v1', models: ['m'], label: '网关' }) });
    t.after(() => cap.close());
    assert.equal((await cap.set({ meetingId: 'meet-low', enabled: true })).ok, true);
    await cap.audio({ meetingId: 'meet-low', track: 'system', at: 0, end: 1000, data: Buffer.from('RIFF').toString('base64') });
    assert.deepEqual(seen[0], lowOverhead ? { caption: true, threads: 1 } : { caption: true });
  }
});

// 会议 status 每 2.5 秒判一次全局会议 AI：后端清单按「后端配置版本」失效。
function choiceHarness(t) {
  const agentChoice = require('../core/feature-agent-choice');
  let catalogCalls = 0, backends = [{ kind: 'api-gateway', available: false }], saved = { kind: 'api-gateway', model: 'gw' };
  t.mock.method(agentChoice, 'catalog', () => { catalogCalls++; return backends.map(b => ({ ...b })); });
  t.mock.method(agentChoice, 'resolve', (_dir, _id, opts) => {
    const ok = !!opts.backends?.find(b => b.kind === 'api-gateway' && b.available);
    return saved ? { choice: saved, selected: ok ? saved : null, warning: ok ? '' : '不可用' } : { choice: null, selected: ok ? { kind: 'api-gateway', model: '' } : null, warning: '' };
  });
  let clock = 1000; const self = { a: { deps: { dataDir: tmp(t) } }, now: () => clock };
  const run = () => MeetingCompanion.prototype.globalChoice.call(self);
  return { agentChoice, run, calls: () => catalogCalls, setBackends: b => { backends = b; }, setSaved: c => { saved = c; }, tick: ms => { clock += ms; } };
}
test('后端清单缓存：稳态轮询不重列；刚存好部门 API key（版本变了）立刻重列，不等 5 秒或 30 秒', t => {
  const h = choiceHarness(t);
  assert.equal(h.run().selected, null); h.tick(1000); h.run();
  assert.equal(h.calls(), 1, '同一版本 30 秒内只列一次');
  h.setBackends([{ kind: 'api-gateway', available: true }]); h.agentChoice.bumpBackends(); h.tick(500);
  assert.deepEqual(h.run().selected, { kind: 'api-gateway', model: 'gw' }); assert.equal(h.calls(), 2);
});
test('后端清单缓存：没选过会议 AI（自动档）时，配好新线路也立刻按新清单判', t => {
  const h = choiceHarness(t); h.setSaved(null);
  assert.equal(h.run().selected, null);
  h.setBackends([{ kind: 'api-gateway', available: true }]); h.agentChoice.bumpBackends(); h.tick(100);
  assert.deepEqual(h.run().selected, { kind: 'api-gateway', model: '' });
});
test('后端清单缓存：清掉部门 API key / 删掉自有 API 账号后立刻判不可用', t => {
  const h = choiceHarness(t); h.setBackends([{ kind: 'api-gateway', available: true }]);
  assert.ok(h.run().selected);
  h.setBackends([{ kind: 'api-gateway', available: false }]); h.agentChoice.bumpBackends(); h.tick(100);
  assert.equal(h.run().selected, null);
});
test('改「功能使用的 Agent」和改后端配置的入口都会让后端版本变', t => {
  const agentChoice = require('../core/feature-agent-choice');
  const v0 = agentChoice.backendsVersion();
  try { agentChoice.set(tmp(t), 'meeting', null, { backends: [] }); } catch { /* 只看版本 */ }
  assert.ok(agentChoice.backendsVersion() > v0, 'set 会变');
  const v1 = agentChoice.backendsVersion();
  try { agentChoice.applyPreset(tmp(t), 'reset-lite', { backends: [] }); } catch { /* 只看版本 */ }
  assert.ok(agentChoice.backendsVersion() > v1, 'applyPreset 会变');
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'config-handlers.js'), 'utf8');
  for (const ch of ['company-api:save', 'company-proxy:refresh-models', 'api-gateway:set-model', 'api-gateway:add-model', 'api-gateway:clear', 'api-gateway:catalog']) {
    const at = src.indexOf(`ipcMain.handle('${ch}'`); assert.ok(at > 0, ch);
    const body = src.slice(at, src.indexOf('ipcMain.handle(', at + 10));
    assert.match(body, /backendsChanged|bumpBackends/, ch + ' 要让后端版本变');
  }
  assert.match(src.slice(src.indexOf('const saveGateway')), /backendsChanged\(/, 'api-gateway:save 经 saveGateway 让版本变');
});
