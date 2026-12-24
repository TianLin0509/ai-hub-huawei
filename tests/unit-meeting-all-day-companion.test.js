'use strict';
// 会议「全天伴侣」（2026-12-21）：检测云会议入会 → 后台纯录音 → 离会自动保存。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const detect = require('../core/company-assistant/companion/detect');
const { CompanionStore, folderName } = require('../core/company-assistant/companion/store');
const { createCompanionRecorder } = require('../core/company-assistant/companion/recorder');
const { createCompanionCapture } = require('../renderer/meeting-companion/recorder');
const ui = require('../renderer/company-meeting-companion');

const KEY = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone\\NonPackaged';
// 与黄区 12-21 实测同形：WeLinkMeeting 在会中（Stop=0），WeLink 主程序、旧的即时会议都已停。
const REG = [
  `${KEY}\\C:#Program Files (x86)#WeLink Meeting#WeLinkMeeting.exe`,
  '    LastUsedTimeStart    REG_QWORD    0x1dd7208a3c0a3af', '    LastUsedTimeStop    REG_QWORD    0x0', '',
  `${KEY}\\C:#Program Files (x86)#WeLink_Desktop#WeLinkPC.exe`,
  '    LastUsedTimeStart    REG_QWORD    0x1dd71f4f1c3a3af', '    LastUsedTimeStop    REG_QWORD    0x0', '',
  `${KEY}\\C:#Program Files (x86)#WeLink_Desktop#7.39.20.3519#resources#bin#instantMeeting#InstanceMeeting.exe`,
  '    LastUsedTimeStart    REG_QWORD    0x1dd71f4f1c3a3af', '    LastUsedTimeStop    REG_QWORD    0x1dd71f5f1c3a3af', '',
].join('\r\n');

const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('检测：读出正在占麦克风的会议程序，只认会议本体（WeLink 主程序占麦不算），入会时间取 Start', () => {
  const entries = detect.parseRegOutput(REG);
  assert.equal(entries.length, 3);
  const m = detect.activeMeeting(entries);
  assert.equal(m.exe, 'WeLinkMeeting.exe');
  assert.equal(new Date(m.startedAt).getUTCFullYear() >= 2026, true);
  assert.equal(detect.activeMeeting(detect.parseRegOutput(REG.replace('0x0\r\n\r\nHKEY', '0x1dd7208b3c0a3af\r\n\r\nHKEY'))), null, '会议程序 Stop 不为 0 = 已离会');
});

test('检测：状态变化才回调；会议程序进程已不在（崩溃后 Stop 停在 0）不算在会；stop 后不留定时器', async () => {
  const timers = new Set(); let seq = 0;
  const setTimer = fn => { const id = ++seq; timers.add(id); setImmediate(() => { if (timers.delete(id)) fn(); }); return id; };
  const clearTimer = id => timers.delete(id);
  const reads = [REG, REG, REG.replace(/0x0\r\n\r\nHKEY_CURRENT_USER[^\r]*WeLinkPC/, m => m.replace('0x0', '0x1')).replace('    LastUsedTimeStop    REG_QWORD    0x0', '    LastUsedTimeStop    REG_QWORD    0x1')];
  const changes = []; let alive = true;
  const d = detect.createMeetingDetector({ onChange: m => changes.push(m && m.exe), read: async () => ({ ok: true, entries: detect.parseRegOutput(reads.shift() || '') }), alive: async () => alive, setTimer, clearTimer, pollMs: 0 });
  d.start();
  for (let i = 0; i < 20 && changes.length < 2; i++) await new Promise(r => setImmediate(r));
  assert.deepEqual(changes, ['WeLinkMeeting.exe', null]);
  d.stop(); assert.equal(timers.size, 0, '关掉后没有定时器');
  // 进程不在：同样的注册表也判成不在会
  alive = false; const c2 = []; reads.push(REG);
  const d2 = detect.createMeetingDetector({ onChange: m => c2.push(m), read: async () => ({ ok: true, entries: detect.parseRegOutput(REG) }), alive: async () => alive, setTimer, clearTimer, pollMs: 0 });
  d2.start(); for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); d2.stop();
  assert.deepEqual(c2, []);
});

test('落盘：按「日期 时分-云会议」建文件夹（同分钟重名加 -2），分块追加，收尾补时长并记 done；列表给累计占用', async t => {
  const root = tmp(t); let clock = Date.UTC(2026, 11, 21, 8, 22);
  const fixed = [];
  const st = new CompanionStore({ root, now: () => clock, fixDuration: async (file, ms) => { fixed.push(ms); } });
  const r = st.open({ startedAt: clock, app: 'WeLinkMeeting.exe' });
  assert.equal(path.basename(r.dir), folderName(clock));
  st.append(r, Buffer.alloc(1000, 1)); clock += 31000; st.append(r, Buffer.alloc(500, 2));
  clock += 29000;
  const info = await st.close(r);
  assert.equal(info.state, 'done'); assert.equal(info.durationMs, 60000); assert.equal(info.bytes, 1500); assert.deepEqual(fixed, [60000]);
  assert.equal(fs.statSync(path.join(r.dir, '全天伴侣录音.webm')).size, 1500);
  const r2 = st.open({ startedAt: Date.UTC(2026, 11, 21, 8, 22) });
  assert.match(path.basename(r2.dir), /-2$/);
  fs.closeSync(r2.fd);
  const list = st.list();
  assert.equal(list.count, 2); assert.equal(list.totalBytes, 1500);
});

test('落盘：上次没收尾（Hub 崩溃）的录音，下次打开开关时收成「中断」并补时长', async t => {
  const root = tmp(t); const fixed = [];
  const st = new CompanionStore({ root, now: () => Date.now(), fixDuration: async (f, ms) => fixed.push(ms) });
  const r = st.open({ startedAt: Date.now() - 120000 }); st.append(r, Buffer.alloc(800)); fs.closeSync(r.fd);
  assert.equal(await st.recover(), 1);
  const info = JSON.parse(fs.readFileSync(path.join(r.dir, 'info.json'), 'utf8'));
  assert.equal(info.state, 'interrupted'); assert.equal(info.bytes, 800); assert.equal(fixed.length, 1);
});

function harness(t, { free = 50 * 1024 ** 3, startError = null, dir = null, pid = 1001, alivePids = null, crashAfterStart = false } = {}) {
  dir = dir || tmp(t);
  const timers = new Set(); let onChange = null, running = false, freeNow = free, clock = Date.UTC(2026, 11, 21, 8, 0);
  const windows = [];
  const store = new CompanionStore({ root: () => path.join(dir, 'meetings'), now: () => clock, fixDuration: async () => {} });
  const rec = createCompanionRecorder({
    settingsFile: path.join(dir, 'settings', 'meeting-companion.json'), root: () => path.join(dir, 'meetings'), pid,
    isAlive: p => (alivePids ? alivePids.has(p) : false), networkPath: async () => false, now: () => clock,
    createDetector: opts => { onChange = opts.onChange; return { start: () => { running = true; }, stop: () => { running = false; }, current: () => null, running: () => running }; },
    store, freeBytes: async () => freeNow,
    openWindow: ({ onChunk, onEvent }) => {
      const w = { opts: null, destroyed: false, stopped: false, onChunk, onEvent,
        async start(opts) { w.opts = opts; if (startError) throw new Error(startError); w.live = true; onEvent({ type: 'started', system: true, mic: true }); onChunk(Buffer.from('webm-head')); if (crashAfterStart) setTimeout(() => onEvent({ type: 'gone', message: '录音窗口意外退出' }), 1); return { ok: true }; },
        async stop() { w.stopped = true; if (w.live) w.onChunk(Buffer.from('-tail')); },
        destroy() { w.destroyed = true; } };
      windows.push(w); return w;
    },
    setTimer: fn => { const id = { fn }; timers.add(id); return id; }, clearTimer: id => timers.delete(id),
  });
  const settle = () => new Promise(r => setTimeout(r, 30));
  return { rec, dir, store, windows, timers, settle,
    meeting: async m => { onChange?.(m); await settle(); }, running: () => running, setFree: v => { freeNow = v; },
    advance: async ms => { clock += ms; for (const x of [...timers]) x.fn(); await settle(); } };
}
const M = (startedAt = Date.UTC(2026, 11, 21, 7, 59)) => ({ exe: 'WeLinkMeeting.exe', startedAt });

test('录音器：开关关着不检测、不建窗口、不挂定时器；打开后检测，入会自动开录（32 kbps 单声道），离会保存并销毁窗口', async t => {
  const h = harness(t);
  assert.equal(h.running(), false); assert.equal(h.windows.length, 0); assert.equal(h.timers.size, 0);
  await h.rec.setEnabled(true);
  assert.equal(h.running(), true); assert.equal(h.rec.status().phase, 'idle');
  await h.meeting(M());
  assert.equal(h.windows.length, 1); assert.deepEqual(h.windows[0].opts, { bitrate: 32000, stereo: false });
  const s = h.rec.status(); assert.equal(s.phase, 'recording'); assert.equal(s.recording, true);
  await h.meeting(null);
  assert.equal(h.windows[0].stopped, true); assert.equal(h.windows[0].destroyed, true);
  const list = h.rec.list();
  assert.equal(list.count, 1); assert.equal(list.items[0].state, 'done');
  assert.equal(fs.readFileSync(list.items[0].file, 'utf8'), 'webm-head-tail', '离会前最后一块也写进去');
  assert.equal(h.rec.status().phase, 'idle');
  await h.rec.setEnabled(false);
  assert.equal(h.running(), false); assert.equal(h.rec.status().phase, 'off'); assert.equal(h.timers.size, 0, '关掉后不留定时器');
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.dir, 'settings', 'meeting-companion.json'), 'utf8')).on, false);
});

test('录音器：磁盘剩余不足 5 GB 不开录、给出原因；空间恢复后 1 分钟内自动开录', async t => {
  const h = harness(t, { free: 4.2 * 1024 ** 3 });
  await h.rec.setEnabled(true); await h.meeting(M());
  assert.equal(h.windows.length, 0); assert.equal(h.rec.status().phase, 'disk'); assert.match(h.rec.status().message, /4\.2 GB/);
  h.setFree(20 * 1024 ** 3); await h.advance(61000);
  assert.equal(h.windows.length, 1); assert.equal(h.rec.status().phase, 'recording');
});

test('录音器：录音没开起来时给出原因、不留空文件夹；关开关时正在录的照常保存', async t => {
  const h = harness(t, { startError: '系统声音和麦克风都没打开' });
  await h.rec.setEnabled(true); await h.meeting(M());
  assert.equal(h.rec.status().phase, 'error'); assert.match(h.rec.status().message, /都没打开/);
  assert.equal(h.rec.list().count, 0, '没录到东西不留空文件夹');
  const h2 = harness(t);
  await h2.rec.setEnabled(true); await h2.meeting(M());
  await h2.rec.setEnabled(false);
  assert.equal(h2.windows[0].destroyed, true); assert.equal(h2.rec.list().items[0].state, 'done');
});

test('录音器：Hub 重启后按上次的开关状态恢复检测；开关文件读不出来按「关」处理', async t => {
  const h = harness(t); await h.rec.setEnabled(true);
  const h2 = harness(t, { dir: h.dir, pid: 1002 }); await h2.rec.init();
  assert.equal(h2.rec.status().enabled, true);
  const h3 = harness(t); fs.mkdirSync(path.join(h3.dir, 'settings'), { recursive: true });
  fs.writeFileSync(path.join(h3.dir, 'settings', 'meeting-companion.json'), '{坏了');
  await h3.rec.init(); assert.equal(h3.rec.status().enabled, false); assert.equal(h3.running(), false);
});

test('审查H1：关开关时开关文件写不进去——录音照样先停、明确报错说重启后可能重开；打开时写不进去就不打开', async t => {
  const h = harness(t); await h.rec.setEnabled(true); await h.meeting(M());
  const write = fs.writeFileSync;
  fs.writeFileSync = function (f, ...a) { if (String(f).includes('meeting-companion.json')) throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' }); return write.call(fs, f, ...a); };
  let r; try { r = await h.rec.setEnabled(false); } finally { fs.writeFileSync = write; }
  assert.equal(r.ok, false); assert.match(r.error, /重启 HUB-H 后可能重新开启/);
  assert.equal(h.windows[0].destroyed, true, '录音已停'); assert.equal(h.running(), false);
  const h2 = harness(t);
  fs.writeFileSync = function (f, ...a) { if (String(f).includes('meeting-companion.json')) throw new Error('EACCES'); return write.call(fs, f, ...a); };
  try { r = await h2.rec.setEnabled(true); } finally { fs.writeFileSync = write; }
  assert.equal(r.ok, false); assert.equal(h2.rec.status().enabled, false); assert.equal(h2.running(), false);
});

test('审查H2：同一份数据开两个 HUB-H，只有一个负责录音；在另一个里关掉，负责录音的那个 5 秒内跟着停', async t => {
  const alive = new Set([1001, 1002]);
  const a = harness(t, { pid: 1001, alivePids: alive }); await a.rec.setEnabled(true);
  const b = harness(t, { dir: a.dir, pid: 1002, alivePids: alive }); await b.rec.init();
  assert.equal(a.rec.status().owner, true); assert.equal(b.rec.status().owner, false); assert.equal(b.rec.status().phase, 'remote');
  assert.equal(b.running(), false, '不负责的不检测');
  await a.meeting(M()); assert.equal(a.rec.status().recording, true);
  await new Promise(r => setTimeout(r, 20)); await b.rec.setEnabled(false);
  await a.advance(5000);
  assert.equal(a.rec.status().enabled, false); assert.equal(a.windows[0].destroyed, true); assert.equal(a.running(), false);
});

test('审查H3：另一个 HUB-H 正在录的文件，第二个 HUB-H 启动时不当成崩溃遗留去改它', async t => {
  const h = harness(t); const r = h.store.open({ startedAt: Date.now() });
  const info = JSON.parse(fs.readFileSync(path.join(r.dir, 'info.json'), 'utf8')); info.ownerPid = 4242;
  fs.writeFileSync(path.join(r.dir, 'info.json'), JSON.stringify(info)); h.store.append(r, Buffer.alloc(100));
  assert.equal(await h.store.recover({ isAlive: p => p === 4242 }), 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.dir, 'info.json'), 'utf8')).state, 'recording');
  fs.closeSync(r.fd);
  assert.equal(await h.store.recover({ isAlive: () => false }), 1, '原来那个 HUB-H 不在了才收尾');
});

test('审查H4：录音窗口被别的代码关掉（不是我们销毁）→ 按意外退出收尾，界面不再显示录音中', async t => {
  const h = harness(t); await h.rec.setEnabled(true); await h.meeting(M());
  h.windows[0].live = false; h.windows[0].onEvent({ type: 'gone', message: '录音窗口被关闭，已录部分已保存' }); await h.settle();
  const s = h.rec.status(); assert.equal(s.recording, false); assert.equal(s.phase, 'error'); assert.match(s.message, /录音窗口被关闭/);
  assert.equal(h.rec.list().items[0].state, 'done');
});

test('审查M1：上一场离会不到 5 秒就进下一场——两场各存一个文件，不混在一起', async t => {
  const h = harness(t); await h.rec.setEnabled(true);
  await h.meeting(M(Date.UTC(2026, 11, 21, 7, 0))); await h.meeting(M(Date.UTC(2026, 11, 21, 7, 58)));
  assert.equal(h.windows.length, 2); assert.equal(h.windows[0].destroyed, true);
  assert.equal(h.rec.list().count, 2);
});

test('审查M2：崩溃留下的旧占麦记录不挡住新会议；M3：reg 被杀或超时不算「离会」', async () => {
  const two = REG + `\r\n${KEY}\\C:#Program Files (x86)#WeLink_Desktop#InstanceMeeting.exe\r\n    LastUsedTimeStart    REG_QWORD    0x1dd7209a3c0a3af\r\n    LastUsedTimeStop    REG_QWORD    0x0\r\n`;
  const seen = [], timers = new Set(); let n = 0;
  const setTimer = fn => { const id = ++n; timers.add(id); setImmediate(() => { if (timers.delete(id)) fn(); }); return id; };
  const d = detect.createMeetingDetector({ onChange: m => seen.push(m && m.exe), read: async () => ({ ok: true, entries: detect.parseRegOutput(two) }),
    alive: async exe => exe === 'InstanceMeeting.exe', setTimer, clearTimer: id => timers.delete(id), pollMs: 0 });
  d.start(); for (let i = 0; i < 20 && !seen.length; i++) await new Promise(r => setImmediate(r)); d.stop();
  assert.deepEqual(seen, ['InstanceMeeting.exe']);
  const killed = await detect.readOnce({ run: (_c, _a, _o, cb) => cb(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', code: null }), '') });
  assert.equal(killed.ok, false);
  const none = await detect.readOnce({ run: (_c, _a, _o, cb) => cb(Object.assign(new Error('Command failed'), { code: 1 }), '') });
  assert.equal(none.ok, true); assert.deepEqual(none.entries, []);
});

test('审查M4/M5：离会时最后一块写不进去，或收尾记录写不进去——文件标成不完整并提示，状态不会卡在录音中', async t => {
  const h = harness(t); await h.rec.setEnabled(true); await h.meeting(M());
  const write = fs.writeSync;
  fs.writeSync = function (fd, buf, ...a) { if (Buffer.isBuffer(buf) && String(buf) === '-tail') throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return write.call(fs, fd, buf, ...a); };
  try { await h.meeting(null); } finally { fs.writeSync = write; }
  let s = h.rec.status(); assert.equal(s.phase, 'idle'); assert.match(s.warn, /有一段没写进去/);
  const info = JSON.parse(fs.readFileSync(path.join(h.rec.list().items[0].dir, 'info.json'), 'utf8')); assert.equal(info.incomplete, true);
  await h.meeting(M(Date.UTC(2026, 11, 21, 7, 30)));
  const rename = fs.renameSync;
  fs.renameSync = function (a, b) { if (String(b).endsWith('info.json')) throw new Error('ENOSPC'); return rename.call(fs, a, b); };
  try { await h.meeting(null); } finally { fs.renameSync = rename; }
  s = h.rec.status(); assert.equal(s.phase, 'idle'); assert.equal(s.recording, false); assert.match(s.warn, /记录文件没写好/);
});

test('审查M6：录音窗口每次启动几秒就崩，同一场会议最多重开 3 次', async t => {
  const h = harness(t, { crashAfterStart: true }); await h.rec.setEnabled(true); await h.meeting(M());
  for (let i = 0; i < 6; i++) await h.advance(61000);
  assert.equal(h.windows.length, 3); assert.equal(h.rec.status().phase, 'error');
});

function fakeMedia({ micFails = false } = {}) {
  const track = kind => ({ kind, readyState: 'live', stopped: false, stop() { this.stopped = true; } });
  const calls = [];
  return { calls, media: { async getUserMedia(c) {
    calls.push(c);
    if (c.video === false && micFails) throw new Error('NotReadableError');
    const tracks = c.video === false ? [track('audio')] : [track('audio'), track('video')];
    return { getAudioTracks: () => tracks.filter(x => x.kind === 'audio'), getVideoTracks: () => tracks.filter(x => x.kind === 'video'), getTracks: () => tracks };
  } } };
}
function fakeAudio() {
  const made = { gains: [], dest: null };
  class Ctx { constructor(o) { made.ctx = o; } createMediaStreamDestination() { return (made.dest = { stream: 'mixed' }); }
    createMediaStreamSource() { return { connect() {} }; } createGain() { const g = { gain: { value: 0 }, connect() {} }; made.gains.push(g); return g; }
    createChannelMerger() { return { connect() {} }; } close() { made.closed = true; } }
  class MR { constructor(stream, opts) { made.mr = this; this.stream = stream; this.opts = opts; this.state = 'inactive'; } start(ms) { this.state = 'recording'; this.slice = ms; } stop() { this.state = 'inactive'; setImmediate(() => this.onstop()); } }
  return { made, Ctx, MR };
}

test('录音页：系统声音 + 麦克风混成单声道 16 kHz，Opus 24 kbps，每 10 秒一块；不录画面（画面轨道立刻停掉）', async () => {
  const { media, calls } = fakeMedia(), { made, Ctx, MR } = fakeAudio(), sent = [];
  const cap = createCompanionCapture({ media, AudioContextCtor: Ctx, MediaRecorderCtor: MR, MediaStreamCtor: class { constructor(t) { this.t = t; } }, send: m => sent.push(m), wait: async () => {} });
  const info = await cap.start({ sourceId: 'screen:0:0', bitrate: 24000 });
  assert.equal(info.system, true); assert.equal(info.mic, true); assert.equal(info.warn, '');
  assert.equal(made.ctx.sampleRate, 16000); assert.equal(made.dest.channelCount, 1);
  assert.deepEqual(made.mr.opts, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 24000 }); assert.equal(made.mr.slice, 10000);
  assert.equal(made.gains.length, 2);
  assert.equal(calls[0].audio.mandatory.chromeMediaSource, 'desktop');
  // 块按到达顺序交出
  const blob = s => ({ size: s.length, arrayBuffer: () => new Promise(r => setTimeout(() => r(s), s === 'a' ? 15 : 1)) });
  made.mr.ondataavailable({ data: blob('a') }); made.mr.ondataavailable({ data: blob('b') });
  await cap.stop();
  assert.deepEqual(sent.filter(m => m.type === 'chunk').map(m => m.data), ['a', 'b']);
  assert.equal(sent.at(-1).type, 'stopped'); assert.equal(made.closed, true);
});

test('录音页：麦克风打不开也照录系统声音，并说明原因', async () => {
  const { media } = fakeMedia({ micFails: true }), { Ctx, MR } = fakeAudio(), sent = [];
  const cap = createCompanionCapture({ media, AudioContextCtor: Ctx, MediaRecorderCtor: MR, MediaStreamCtor: class {}, send: m => sent.push(m), wait: async () => {} });
  const info = await cap.start({});
  assert.equal(info.system, true); assert.equal(info.mic, false); assert.match(info.warn, /麦克风没打开/);
});

test('界面：开关关着不显示状态；待命、录音中、停录原因各一行；列表显示时长和大小', () => {
  assert.equal(ui.stateLine({ enabled: false }), null);
  assert.equal(ui.stateLine({ enabled: true, phase: 'idle' }).text, '待命');
  assert.equal(ui.stateLine({ enabled: true, phase: 'recording', elapsedMs: 12 * 60000 + 5000 }).text, '伴侣录音中 · 已录 12 分钟');
  assert.match(ui.stateLine({ enabled: true, phase: 'disk', message: '已停录：磁盘只剩 4.2 GB' }).text, /4\.2 GB/);
  const html = ui.itemsHtml([{ name: '2026-12-21 1400-云会议', file: 'x', state: 'done', startedAt: new Date(2026, 11, 21, 14, 0).getTime(), durationMs: 65 * 60000, bytes: 12.1 * 1024 ** 2 }]);
  assert.match(html, /12-21 14:00 云会议/); assert.match(html, /1 小时 05 分 · 12\.1 MB/);
  const { meetingTemplate } = require('../renderer/company-meeting-template');
  const page = meetingTemplate();
  assert.match(page, /data-m="companion"/); assert.match(page, /data-m="companion-list"/);
  assert.ok(page.indexOf('data-m="companion"') < page.indexOf('data-m="caption"'), '开关在标题行操作区');
});

test('复核r2-1：负责录音的那个关开关时开关存不上——锁不放，另一个 HUB-H 不会接着录', async t => {
  const alive = new Set([1001, 1002]);
  const a = harness(t, { pid: 1001, alivePids: alive }); await a.rec.setEnabled(true);
  const b = harness(t, { dir: a.dir, pid: 1002, alivePids: alive }); await b.rec.init();
  const write = fs.writeFileSync;
  fs.writeFileSync = function (f, ...x) { if (String(f).includes('meeting-companion.json')) throw new Error('EBUSY'); return write.call(fs, f, ...x); };
  let r; try { r = await a.rec.setEnabled(false); } finally { fs.writeFileSync = write; }
  assert.equal(r.ok, false);
  await b.advance(5000); await b.meeting(M());
  assert.equal(b.rec.status().owner, false, '锁还在 A 手里'); assert.equal(b.windows.length, 0);
});

test('复核r2-2：锁文件一时读不出来，不当无主去抢', async t => {
  const a = harness(t, { pid: 1001, alivePids: new Set([1001]) }); await a.rec.setEnabled(true);
  const b = harness(t, { dir: a.dir, pid: 1002, alivePids: new Set([1001]) });
  const read = fs.readFileSync;
  fs.readFileSync = function (f, ...x) { if (String(f).endsWith('.lock')) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return read.call(fs, f, ...x); };
  try { await b.rec.init(); } finally { fs.readFileSync = read; }
  assert.equal(b.rec.status().owner, false); assert.equal(a.rec.status().owner, true);
});

test('复核r2-3：收尾时查不到文件大小，不当成空录音删掉', async t => {
  const h = harness(t); await h.rec.setEnabled(true); await h.meeting(M());
  const stat = fs.statSync;
  fs.statSync = function (f, ...x) { if (String(f).endsWith('全天伴侣录音.webm')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); return stat.call(fs, f, ...x); };
  try { await h.meeting(null); } finally { fs.statSync = stat; }
  assert.equal(h.rec.list().count, 1); assert.equal(fs.readFileSync(h.rec.list().items[0].file, 'utf8'), 'webm-head-tail');
});

test('复核r2-4：查不出会议材料文件夹在不在本机，先不录并说明；界面能看到另一个 HUB-H 在负责、上一场不完整', async t => {
  const dir = tmp(t);
  const rec = createCompanionRecorder({ settingsFile: path.join(dir, 's', 'c.json'), root: () => path.join(dir, 'm'), networkPath: async () => null, freeBytes: async () => 50 * 1024 ** 3,
    createDetector: o => ({ start() { o.onChange(M()); }, stop() {} }), openWindow: () => { throw new Error('不该开窗'); }, setTimer: () => 1, clearTimer: () => {} });
  await rec.setEnabled(true); await new Promise(r => setTimeout(r, 30));
  assert.equal(rec.status().phase, 'error'); assert.match(rec.status().message, /没能确认/);
  assert.equal(ui.stateLine({ enabled: true, phase: 'remote' }).text, '另一个 HUB-H 窗口在负责录音');
  assert.equal(ui.stateLine({ enabled: true, phase: 'idle', warn: '上一场录音已保存，但有一段没写进去' }).tone, 'warn');
  assert.match(ui.itemsHtml([{ name: '2026-12-21 1400-云会议', file: 'x', state: 'done', startedAt: 0, durationMs: 60000, bytes: 1, incomplete: true }]), /不完整/);
});

test('复核r3：net use 出错（哪怕已输出半截列表）一律当「查不出来」；建录音文件夹连续失败 3 次后提示不再重试', async t => {
  const { isNetworkPath } = require('../core/company-assistant/companion/recorder');
  assert.equal(await isNetworkPath('Z:/m', { run: (_c, _a, _o, cb) => cb(Object.assign(new Error('timeout'), { killed: true }), '状态  本地  远程\r\n------\r\n') }), null);
  assert.equal(await isNetworkPath('D:/m', { run: (_c, _a, _o, cb) => cb(null, '列表是空的。\r\n') }), false);
  const h = harness(t); fs.mkdirSync(path.join(h.dir, 'meetings'), { recursive: true }); fs.writeFileSync(path.join(h.dir, 'meetings', '全天伴侣'), '占位：不是文件夹');
  await h.rec.setEnabled(true); await h.meeting(M());
  for (let i = 0; i < 4; i++) await h.advance(61000);
  assert.match(h.rec.status().message, /不再自动重试/); assert.equal(h.windows.length, 0);
});

test('录音器：会议页开始录同一场就停下并保存；会议页一停就接着录；离会后不再录（2026-12-24）', async t => {
  const h = harness(t); let page = true;
  await h.rec.setEnabled(true); await h.meeting(M()); assert.equal(h.rec.status().recording, true);
  await h.rec.hold(() => page); await h.settle();
  assert.equal(h.rec.status().recording, false); assert.equal(h.rec.list().count, 1, '已录的一段保存');
  await h.advance(60000); assert.equal(h.windows.length, 1, '会议页在录时不另录一份');
  page = false; await h.advance(5000); assert.equal(h.windows.length, 2, '没人通知也会自己恢复'); assert.equal(h.rec.status().recording, true);
  page = true; await h.rec.hold(() => page); await h.rec.hold(null); await h.settle();
  assert.equal(h.windows.length, 3, '主动交还时马上接上'); assert.equal(h.rec.status().recording, true);
  await h.meeting(null); await h.rec.hold(null); await h.settle(); assert.equal(h.windows.length, 3, '人已离会，不再开录');
});
