'use strict';
// 会议采集「共享设备被占用」：Hub 自己残留的采集自动释放并重试一次；别的程序占用时给人话和「释放并重试」；从不结束别的进程（2026-12-05）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { MeetingCapture, releaseStale, liveCount } = require('../renderer/meeting-capture');
const { MeetingRecorder } = require('../renderer/meeting-recorder');
const { matchHolders, parseTasklist, listHolders } = require('../core/company-assistant/meeting-device-holders');

// 假设备：同一时刻只允许一路握着画面（模拟 Windows 上上一次没释放时的 NotReadableError）。
function fakeDevice({ busyForever = false } = {}) {
  const dev = { calls: 0, held: new Set(), outside: busyForever };
  dev.getUserMedia = async () => {
    dev.calls++;
    if (dev.outside || dev.held.size) throw Object.assign(new Error('Could not start video source'), { name: 'NotReadableError' });
    const track = { stopped: false, stop() { this.stopped = true; dev.held.delete(this); } };
    dev.held.add(track);
    return { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] };
  };
  return dev;
}
function capture(dev, extra = {}) {
  const c = new MeetingCapture({ document: { createElement: () => ({ play: async () => {} }) }, window: { navigator: { mediaDevices: dev } }, status: () => {}, save: async () => {}, ...extra });
  c.audio = () => {};
  return c;
}
function mockRecorder(t) { t.mock.method(MeetingRecorder.prototype, 'open', async () => {}); t.mock.method(MeetingRecorder.prototype, 'close', async () => {}); }

test('上次录制没退干净：新录制自动停掉 Hub 自己的残留并重试一次，用户无感', async t => {
  mockRecorder(t); const dev = fakeDevice();
  const leaked = capture(dev); await leaked.open('screen:1', { system: false });
  assert.equal(liveCount(), 1); // 模拟：这一路没走到 dispose，设备一直被占着
  const next = capture(dev); await next.open('screen:1', { system: false });
  assert.equal(dev.calls, 3, '残留那次 1 次 + 新录制首试失败 1 次 + 释放后重试 1 次');
  assert.equal(next.recovered, 1); assert.equal(leaked.released, true); assert.equal(dev.held.size, 1);
  await next.dispose(); assert.equal(liveCount(), 0); assert.equal(dev.held.size, 0);
});

test('正在录的那一路在 keep 里，不会被释放', async t => {
  mockRecorder(t); const dev = fakeDevice();
  const live = capture(dev); await live.open('screen:1', { system: false });
  const freed = releaseStale([live]);
  assert.equal(freed, 0); assert.equal(live.released, undefined); assert.equal(dev.held.size, 1);
  await live.dispose(); assert.equal(liveCount(), 0);
});

test('别的程序占着：只重试一次，给出人话原因和错误码，本次拿到的设备全部释放', async t => {
  mockRecorder(t); const dev = fakeDevice({ busyForever: true });
  const next = capture(dev);
  await assert.rejects(next.open('screen:1', { system: false }), e => e.code === 'MEETING_DEVICE_BUSY' && /释放并重试/.test(e.message) && /别的录屏/.test(e.message));
  assert.equal(dev.calls, 2); assert.equal(next.released, true); assert.equal(liveCount(), 0);
});

test('权限被拒这类非占用错误不重试', async t => {
  mockRecorder(t); let calls = 0;
  const c = capture({ getUserMedia: async () => { calls++; throw Object.assign(new Error('denied'), { name: 'NotAllowedError' }); } });
  await assert.rejects(c.open('screen:1', { system: false }), /权限被拒绝/);
  assert.equal(calls, 1);
});

test('打开设备卡住：限时报错；超时后才到的流当场停掉，不留成残留', async t => {
  mockRecorder(t); let resolveLate; const track = { stopped: false, stop() { this.stopped = true; } };
  const late = { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] };
  let calls = 0;
  const c = capture({ getUserMedia: () => { calls++; return calls === 1 ? new Promise(r => { resolveLate = r; }) : Promise.reject(Object.assign(new Error('busy'), { name: 'NotReadableError' })); } }, { openTimeoutMs: 30 });
  await assert.rejects(c.open('screen:1', { system: false }), e => e.code === 'MEETING_DEVICE_BUSY');
  resolveLate(late); await new Promise(r => setImmediate(r));
  assert.equal(track.stopped, true); assert.equal(liveCount(), 0);
});

test('画面一直不出图（play 不返回）：限时收尾并释放设备，不把按钮卡在「开始中」', async t => {
  mockRecorder(t); const dev = fakeDevice();
  const c = new MeetingCapture({ document: { createElement: () => ({ play: () => new Promise(() => {}) }) }, window: { navigator: { mediaDevices: dev } }, status: () => {}, save: async () => {}, openTimeoutMs: 30 });
  await assert.rejects(c.open('screen:1', { system: false }), e => e.code === 'MEETING_DEVICE_BUSY');
  assert.equal(dev.held.size, 0); assert.equal(liveCount(), 0);
});

test('正常开始、结束一遍：设备登记和释放成对，不影响正常流程', async t => {
  mockRecorder(t); const dev = fakeDevice();
  for (let i = 0; i < 3; i++) { const c = capture(dev); await c.open('screen:1', { system: false }); assert.equal(c.recovered, undefined); await c.dispose(); }
  assert.equal(dev.calls, 3); assert.equal(liveCount(), 0); assert.equal(dev.held.size, 0);
});

test('占用程序提示：只认录屏/远程控制软件，会议软件本身不列；只读进程名，不结束任何进程', async () => {
  const names = parseTasklist('"obs64.exe","1234","Console","1","100,000 K"\r\n"WeLink.exe","2","Console","1","1 K"\r\n"ToDesk.exe","3","Console","1","1 K"\r\n"explorer.exe","4","Console","1","1 K"\r\n"obs64.exe","5","Console","1","1 K"');
  assert.deepEqual(matchHolders(names), ['OBS（录屏）', 'ToDesk（远程控制）']);
  assert.deepEqual(await listHolders({ platform: 'linux' }), []);
  const seen = [];
  const holders = await listHolders({ platform: 'win32', exec: (file, args, opts, cb) => { seen.push({ file, args, opts }); cb(null, '"bdcam.exe","1","Console","1","1 K"'); } });
  assert.deepEqual(holders, ['Bandicam（录屏）']);
  assert.equal(seen.length, 1); assert.match(seen[0].file, /[\\/]System32[\\/]tasklist\.exe$/i); assert.equal(seen[0].opts.windowsHide, true);
  assert.deepEqual(await listHolders({ platform: 'win32', exec: (f, a, o, cb) => cb(new Error('x')) }), []);
});

// 审查 P2 补测（2026-12-05）
test('AbortError（启动超时）只重试一次，第二次成功；没有残留时不算释放', async t => {
  mockRecorder(t); let calls = 0; const track = { stop() {} };
  const c = capture({ getUserMedia: async () => { if (++calls === 1) throw Object.assign(new Error('Timeout starting video source'), { name: 'AbortError' }); return { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] }; } });
  await c.open('screen:1', { system: false });
  assert.equal(calls, 2); assert.equal(c.recovered, 0); assert.equal(c.retried, true);
  await c.dispose(); assert.equal(liveCount(), 0);
});

test('两路并发打开、其中一路在 keep 里：拿到设备的那一路不被另一路的重试释放', async t => {
  mockRecorder(t); const dev = fakeDevice();
  const first = capture(dev), second = capture(dev, { keep: [first] });
  const [a, b] = await Promise.allSettled([first.open('screen:1', { system: false }), second.open('screen:1', { system: false })]);
  assert.equal(a.status, 'fulfilled'); assert.equal(b.status, 'rejected'); assert.equal(b.reason.code, 'MEETING_DEVICE_BUSY');
  assert.equal(first.released, undefined); assert.equal(dev.held.size, 1, 'first still holds the device');
  await first.dispose(); assert.equal(liveCount(), 0);
});

test('打开超过 2 秒：每秒报「正在打开共享设备…（已用 N 秒）」，出图那一步报「正在等共享画面出图」，结束后停止', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const notes = []; const c = new MeetingCapture({ document: {}, window: {}, status: s => notes.push(s), save: async () => {} });
  const done = c.openProgress();
  t.mock.timers.tick(1000); assert.equal(notes.length, 0);
  t.mock.timers.tick(1000); assert.match(notes.at(-1), /正在打开共享设备…（已用 2 秒，最长等 20 秒）/);
  assert.equal(done(), true); const n = notes.length; t.mock.timers.tick(3000); assert.equal(notes.length, n);
  const donePlay = c.openProgress('play'); t.mock.timers.tick(3000); assert.match(notes.at(-1), /正在等共享画面出图…（已用 3 秒/); donePlay();
});

test('出图超时没走重试：提示不说「重试过一次」', async t => {
  mockRecorder(t); const dev = fakeDevice();
  const c = new MeetingCapture({ document: { createElement: () => ({ play: () => new Promise(() => {}) }) }, window: { navigator: { mediaDevices: dev } }, status: () => {}, save: async () => {}, openTimeoutMs: 30 });
  await assert.rejects(c.open('screen:1', { system: false }), e => e.code === 'MEETING_DEVICE_BUSY' && !/重试过一次/.test(e.message) && /一直没有出画面/.test(e.message) && /释放并重试/.test(e.message));
});

// 复审 P1（2026-12-05 r2b）
test('出图超时前打开设备重试过：提示仍按「没出画面」写，不说「重试过一次仍不行」', async t => {
  mockRecorder(t); let calls = 0; const track = { stop() {} };
  const c = new MeetingCapture({ document: { createElement: () => ({ play: () => new Promise(() => {}) }) }, status: () => {}, save: async () => {}, openTimeoutMs: 30,
    window: { navigator: { mediaDevices: { getUserMedia: async () => { if (++calls === 1) throw Object.assign(new Error('busy'), { name: 'NotReadableError' }); return { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] }; } } } } });
  await assert.rejects(c.open('screen:1', { system: false }), e => /一直没有出画面/.test(e.message) && !/重试过一次/.test(e.message));
  assert.equal(calls, 2); assert.equal(liveCount(), 0);
});

test('重试时报「正在释放并重试」，不静默', async t => {
  mockRecorder(t); const notes = []; const dev = fakeDevice({ busyForever: true });
  const c = capture(dev, { status: s => notes.push(s) });
  await assert.rejects(c.open('screen:1', { system: false }), e => /重试过一次/.test(e.message));
  assert.ok(notes.some(n => /正在释放 Hub 自己残留的录制并重试/.test(n)), notes.join('|'));
});

test('录像编码器准备超时、收尾又出错：仍抛原因（编码器超时），不被收尾错误盖住', async t => {
  t.mock.method(MeetingRecorder.prototype, 'open', () => new Promise(() => {}));
  t.mock.method(MeetingRecorder.prototype, 'close', async () => { throw new Error('录音设备还没关好，请稍后再点一次「结束会议」。'); });
  const c = capture(fakeDevice(), { openTimeoutMs: 30 });
  await assert.rejects(c.open('screen:1', { system: false }), /录像编码器准备超时/);
  assert.equal(liveCount(), 0);
});

test('麦克风被占用：只重试一次，失败后本场只录画面并说明；本次采集已取消时不当成麦克风不可用', async t => {
  mockRecorder(t); const track = { stop() {} }; let micCalls = 0;
  const media = { getUserMedia: async o => { if (o.video) return { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] }; micCalls++; throw Object.assign(new Error('busy'), { name: 'NotReadableError' }); } };
  const c = capture(media); const audio = { system: false, mic: true };
  await c.open('screen:1', audio);
  assert.equal(micCalls, 2, '麦克风也走一次释放重试'); assert.equal(audio.mic, false); assert.match(c.warning, /麦克风被占用或无法读取，本场只录画面/);
  await c.dispose();
  const c2 = capture({ getUserMedia: async o => { if (o.video) return { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] }; c2.released = true; throw Object.assign(new Error('x'), { name: 'NotFoundError' }); } });
  await assert.rejects(c2.open('screen:1', { system: false, mic: true }));
  assert.equal(c2.warning, undefined); assert.equal(liveCount(), 0);
});

test('占用程序提示：系统服务（Session 0）和 *_service、gamebarftserver 常驻服务不算', () => {
  const csv = ['"ToDesk_Service.exe","10","Services","0","1 K"', '"SunloginClient.exe","11","Services","0","1 K"', '"TeamViewer_Service.exe","12","Console","1","1 K"',
    '"GameBarFTServer.exe","13","Console","1","1 K"', '"ToDesk.exe","14","Services","0","1 K"'].join('\r\n');
  assert.deepEqual(matchHolders(parseTasklist(csv)), [], '没开远控的电脑不再提示向日葵 / ToDesk');
  assert.deepEqual(matchHolders(parseTasklist('"SunloginClient.exe","20","Console","1","1 K"\r\n"GameBar.exe","21","Console","1","1 K"')), ['向日葵（远程控制）', 'Xbox Game Bar（系统录屏）']);
});

test('会议页：原因查完才亮「释放并重试」并清掉等待定时器；换会议时藏按钮、清上次的开始方式；释放并重试刷新可选画面', () => {
  const page = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'company-meeting-page.js'), 'utf8').replace(/\r\n/g, '\n');
  const fn = name => { const a = page.indexOf(`function ${name}(`); return page.slice(a, page.indexOf('\n  }\n', a)); };
  const open = fn('openDevices');
  assert.ok(open.indexOf("call('meeting-device-holders')") < open.indexOf("el('release-retry').hidden = false"), '先查完占用程序再亮按钮');
  assert.match(open, /finally \{ clearTimeout\(timer\); \}/); assert.match(open, /message\('正在打开共享画面…'\)/);
  assert.match(fn('selectMeeting'), /el\('release-retry'\)\.hidden = true; (?:el\('use-screen'\)\.hidden = true; )?lastStartOp = '';/);
  assert.match(fn('releaseAndRetry'), /await action\('sources'\)/);
  const cont = fn('continueInterrupted');
  assert.match(cont, /same = !picking && sourceList\.find/, '续录重试不按名字覆回旧窗口');
  assert.ok(cont.indexOf('root.dataset.resumePick = li.id;\n    await openDevices') > 0 && cont.indexOf('delete root.dataset.resumePick') > cont.indexOf('await openDevices'), '打开成功才清掉挑选状态');
});

// 复审 r3：英文模式
test('英文模式：「释放并重试」按钮、12 个占用程序名、编码器超时与采集取消都有译文；多个程序逐个翻译后用逗号拼，整句无中文', () => {
  const i18n = require('../core/i18n'); i18n.loadDictionaries(); const prev = i18n.getLanguage(); i18n.setLanguage('en');
  try {
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'core', 'company-assistant', 'meeting-device-holders.js'), 'utf8');
    const labels = [...src.matchAll(/\/i, '([^']+)'\]/g)].map(m => m[1]); assert.equal(labels.length, 12);
    for (const t of [...labels, '释放并重试', '录像编码器准备超时，请重试', '本次采集已取消']) assert.equal(i18n.hasCjk(i18n.translate(t)), false, t);
    assert.equal(i18n.translate('释放并重试'), 'Release and retry');
    const names = ['ToDesk（远程控制）', 'OBS（录屏）'].map(h => i18n.translate(h)).join(i18n.isEnglish() ? ', ' : '、');
    const busy = '所选窗口或屏幕的画面暂时读不到。常见是别的录屏、投屏或远程控制软件正在占用这块屏幕，或所选窗口已最小化、已关闭。请点「释放并重试」，或换一个窗口、整个屏幕再开始';
    const out = i18n.translate(`${busy}。这台电脑上正开着：${names}，可以先关掉它的录屏或共享`);
    assert.equal(i18n.hasCjk(out), false, out); assert.match(out, /Running on this computer: ToDesk \(remote control\), OBS \(screen recording\)/); assert.match(out, /Release and retry/);
  } finally { i18n.setLanguage(prev); }
  const page = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'company-meeting-page.js'), 'utf8');
  assert.match(page, /holders\.map\(h => i18n\.translate\(h\)\)\.join\(i18n\.isEnglish\(\) \? ', ' : '、'\)/);
});

test('会议页：切会议清掉续录挑窗口状态；释放并重试时选中窗口失效按名字重找，找不到让人重选', () => {
  const page = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'company-meeting-page.js'), 'utf8').replace(/\r\n/g, '\n');
  const fn = name => { const a = page.indexOf(`function ${name}(`); return page.slice(a, page.indexOf('\n  }\n', a)); };
  assert.match(fn('selectMeeting'), /delete root\.dataset\.resumePick/);
  assert.match(fn('continueInterrupted'), /if \(id\) selectMeeting\(''\); root\.dataset\.resumePick = li\.id;/, '先切空白页再记挑选状态');
  const r = fn('releaseAndRetry');
  assert.match(r, /sourceList\.find\(s => s\.name === keepName\)/); assert.match(r, /现在找不到了，请在下面重新选好要共享的窗口/);
});
