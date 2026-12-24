'use strict';
// 桌宠 → 会议页：选哪个窗口、选不了时怎么说、各步走的是会议页自己的动作。
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickMeetingSource, runPetCommand } = require('../renderer/company-meeting-pet');
const { parseWindows } = require('../core/hub-pet/meeting-windows');
const S = (h, name) => ({ id: `window:${h}:0`, name });
const W = (hwnd, title, minimized = false) => ({ hwnd: String(hwnd), title, minimized });

test('一个会议窗口：按进程认，窗口改了名也认得出', () => {
  assert.equal(pickMeetingSource([S(1, 'Chrome'), S(2, '项目周会')], [W(2, '项目周会')]).id, 'window:2:0');
  assert.equal(pickMeetingSource([S(1, 'Chrome'), S(2, 'CloudMeeting')], null).id, 'window:2:0');
});
test('浏览器里打开的同名网页不算会议窗口；读不到窗口清单时只认标题完全一样的', () => {
  assert.equal(pickMeetingSource([S(5, 'CloudMeeting 使用说明 - Chrome')], [W(2, 'CloudMeeting')]).code, 'not-found');
  assert.equal(pickMeetingSource([S(5, 'CloudMeeting 使用说明 - Chrome')], null).code, 'not-found');
});
test('几个会议窗口里只有一个叫 CloudMeeting 就选它，否则让用户选', () => {
  assert.equal(pickMeetingSource([S(2, 'CloudMeeting'), S(3, '参会人')], [W(2, 'CloudMeeting'), W(3, '参会人')]).id, 'window:2:0');
  assert.equal(pickMeetingSource([S(2, 'CloudMeeting'), S(3, 'CloudMeeting')], [W(2, 'CloudMeeting'), W(3, 'CloudMeeting')]).code, 'multiple');
});
test('最小化、找不到都说清楚，不退回去选别的窗口或整个屏幕', () => {
  assert.equal(pickMeetingSource([S(2, 'CloudMeeting')], [W(2, 'CloudMeeting', true)]).code, 'minimized');
  assert.equal(pickMeetingSource([{ id: 'screen:0:0', name: '屏幕 1' }, S(1, 'Chrome')], []).code, 'not-found');
});
test('窗口清单：只留会议程序的大窗口，读不完整算没读到', () => {
  const b = s => Buffer.from(s).toString('base64');
  const text = `HUBWIN WeLinkMeeting|11|22|0|1280|800|${b('CloudMeeting')}\nHUBWIN WeLinkMeeting|12|22|0|200|40|${b('会控条')}\nHUBWIN chrome|13|23|0|1280|800|${b('CloudMeeting 说明')}\n`;
  assert.equal(parseWindows(text), null);
  assert.deepEqual(parseWindows(text + 'HUBWIN-END'), [{ hwnd: '11', minimized: false, title: 'CloudMeeting' }]);
  // 225% 缩放的屏上实测：960×600 的会议窗口读出来是 427×267；没有大窗口时要认，会控条仍不认
  const small = `HUBWIN WeLinkMeeting|21|22|0|427|267|${b('CloudMeeting')}\nHUBWIN WeLinkMeeting|12|22|0|200|40|${b('会控条')}\n`;
  assert.deepEqual(parseWindows(small + 'HUBWIN-END').map(w => w.hwnd), ['21']); assert.deepEqual(parseWindows(text + small + 'HUBWIN-END').map(w => w.hwnd), ['11']);
});

function page(over = {}) {
  const log = [], p = { live: false, asr: false, sourcesList: [S(2, 'CloudMeeting')], ...over };
  return { log, p, api: { open: async () => log.push('open'), refresh: async () => {}, say: t => log.push('say:' + t), startMicOff: (off, hwnds) => { p.micFor = off ? hwnds : null; if (off) log.push('mic-off'); }, lastMessage: () => '', capturing: () => p.live, disconnected: () => !!p.lost, meetingId: () => 'm1', hasMic: () => true, micOn: () => p.mic !== false, setMic: on => { p.mic = on; }, sourceId: () => 'window:2:0', meetingLive: () => p.live,
    exclusive: async (op, fn) => (p.busy ? null : fn()), newMeeting: () => log.push('new'), loadSources: async () => log.push('sources'), captureState: () => p.state || (p.live ? 'recording' : 'off'), checkEncrypted: async () => { log.push('encrypted'); if (p.encrypted) throw Object.assign(Error('这场会议开了加密'), { code: 'MEETING_SOURCE_PROTECTED' }); return p.sure !== false; },
    sources: () => p.sourcesList, select: v => log.push('select:' + v), start: async () => { log.push('start'); if (!p.asr) p.live = true; }, waitingAsrChoice: () => p.asr, stop: async o => { log.push('stop:' + (o.autoKind || '')); p.live = false; return { ok: true }; }, resume: async () => { log.push('resume'); p.live = true; } } };
}
test('开始：跳到会议页、核加密、选中窗口、开录，一步到位', async () => {
  const { log, api } = page();
  assert.deepEqual(await runPetCommand(api, { op: 'start', windows: [W(2, 'CloudMeeting')] }), { ok: true, state: 'recording', meetingId: 'm1', mic: true, hwnd: '2' });
  assert.deepEqual(log, ['open', 'new', 'sources', 'encrypted', 'select:window:2:0', 'start']);
});
test('加密会议不录；转写没装停在确认那一步；正在录或正忙不再开', async () => {
  await assert.rejects(runPetCommand(page({ encrypted: true }).api, { op: 'start' }), /加密/);
  const unsure = page({ sure: false }); assert.equal((await runPetCommand(unsure.api, { op: 'start' })).code, 'protection-unknown'); assert.ok(!unsure.log.includes('start'), '核不出有没有加密就不录');
  assert.equal((await runPetCommand(page({ asr: true }).api, { op: 'start' })).code, 'asr');
  assert.equal((await runPetCommand(page({ live: true }).api, { op: 'start' })).code, 'recording');
  assert.equal((await runPetCommand(page({ busy: true }).api, { op: 'start' })).code, 'busy');
});
test('重新入会：画面还在什么都不做；断了先收好再接着往同一场录', async () => {
  const ok = page({ live: true }); assert.equal((await runPetCommand(ok.api, { op: 'rejoin' })).ok, true); assert.deepEqual(ok.log, []);
  const lost = page({ live: true, lost: true }); assert.equal((await runPetCommand(lost.api, { op: 'rejoin' })).ok, true); assert.deepEqual(lost.log, ['stop:left', 'resume']);
  const save = page({ live: true, state: 'lost' }), r = await runPetCommand(save.api, { op: 'rejoin' }); assert.deepEqual([r.ok, r.code], [false, 'save'], '保存出错不是断开：不能说已接上'); assert.deepEqual(save.log, []);
});

test('只关本人麦克风：录制不停，其他人的声音那一路不动', () => {
  const { MeetingCapture } = require('../renderer/meeting-capture');
  const track = () => ({ enabled: true, readyState: 'live' }), mic = track(), system = track(), flushed = [];
  const c = Object.create(MeetingCapture.prototype);
  Object.assign(c, { micStream: { getAudioTracks: () => [mic] }, nodes: [{ track: 'mic' }, { track: 'system' }], levels: {}, running: true, flush: n => flushed.push(n.track) });
  assert.equal(c.micOn, true); assert.equal(c.setMic(false), false);
  assert.deepEqual([mic.enabled, system.enabled, c.running, flushed], [false, true, true, ['mic']]);
  assert.equal(c.setMic(true), true);
});

test('会议页给桌宠的口子：桌宠用到的每一个都真的在', () => {
  const fs = require('node:fs'), path = require('node:path'), read = f => fs.readFileSync(path.join(__dirname, '..', 'renderer', f), 'utf8');
  const src = read('company-meeting-page.js'), a = src.indexOf('const petBridge = {'), b = src.indexOf('const unwirePet', a);
  const bridge = new Function('env', `with (env) { ${src.slice(a, b)} return petBridge; }`)(new Proxy({}, { has: (_t, k) => k !== 'petBridge' && k !== 'env', get: () => () => {} }));
  const used = new Set([...read('company-meeting-pet.js').matchAll(/\bpage\.(\w+)\(/g)].map(m => m[1]));
  assert.ok(used.size > 15); assert.deepEqual([...used].filter(k => typeof bridge[k] !== 'function'), []);
});

test('桌宠卡片还举着时说明变了：文字跟着换，按钮不重画', () => {
  const vm = require('node:vm'), fs = require('node:fs'), path = require('node:path'), nodes = new Map();
  const make = () => { let kids = [], text = ''; return { style: {}, dataset: {}, classList: { add() {}, remove() {} }, setAttribute() {}, addEventListener() {}, append(...a) { kids.push(...a); }, querySelectorAll: () => [], replaceChildren(...a) { kids = a; text = ''; },
    get children() { return kids; }, get textContent() { return text || kids.map(k => k.textContent).join(''); }, set textContent(v) { kids = []; text = v; } }; };
  const document = { getElementById: id => nodes.get(id) || nodes.set(id, make()).get(id), createElement: make, createTextNode: t => ({ textContent: t }) }, module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'hub-pet', 'pet-meet.js'), 'utf8'), { module, document, setTimeout() {}, clearTimeout() {}, Date, Math });
  const m = module.exports.create({ api: {}, layout() {}, setHit() {} }), ask = text => ({ pill: null, card: { id: 'meet-1', kind: 'ask', title: '要录吗', text, buttons: [{ id: 'start', label: '开始录制' }] } });
  m.show(ask('')); const button = nodes.get('mcard-buttons').children[0]; m.show(ask('全天伴侣正在录声音'));
  assert.equal(nodes.get('mcard-text').textContent, '全天伴侣正在录声音'); assert.equal(nodes.get('mcard-buttons').children[0], button);
});

test('关掉麦克风的那一刻：已经在路上的一小段本人声音也不留', () => {
  const { MeetingCapture } = require('../renderer/meeting-capture'); let proc; const node = () => ({ connect() {}, gain: {} });
  const ctx = { sampleRate: 16000, destination: {}, createMediaStreamSource: node, createGain: node, createScriptProcessor: () => (proc = node()) };
  const track = { enabled: true, readyState: 'live' }, stream = { getAudioTracks: () => [track] }, c = Object.create(MeetingCapture.prototype);
  Object.assign(c, { w: { AudioContext: function () { return ctx; } }, nodes: [], levels: {}, running: true, micStream: stream, hearLevel() {}, elapsed: () => 0, flush() {} });
  c.audio(stream, 'mic'); const feed = () => proc.onaudioprocess({ inputBuffer: { length: 4, getChannelData: () => Float32Array.of(.5, .5, .5, .5) } });
  feed(); assert.ok(c.nodes[0].samples[0].some(v => v)); c.setMic(false); feed(); assert.ok(c.nodes[0].samples.at(-1).every(v => v === 0)); assert.equal(c.levels.mic, 0);
});

test('上次选了不录麦克风：开录前就交代给会议页；页面开录和接着录都带着', async () => {
  const off = page(); await runPetCommand(off.api, { op: 'start', windows: [W(2, 'CloudMeeting')], mic: false });
  assert.ok(off.log.indexOf('mic-off') >= 0 && off.log.indexOf('mic-off') < off.log.indexOf('start'));
  assert.deepEqual([...new Set(off.p.micFor)], ['2'], '只管这场会议的窗口，用户自己去录别的窗口不受影响');
  const miss = page({ sourcesList: [S(9, '别的窗口')] }); await runPetCommand(miss.api, { op: 'start', windows: [W(2, 'CloudMeeting', true)], mic: false }); assert.deepEqual(miss.p.micFor, ['2']);
  const on = page(); await runPetCommand(on.api, { op: 'start', windows: [W(2, 'CloudMeeting')], mic: true }); assert.ok(!on.log.includes('mic-off'));
  const pageSrc = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'company-meeting-page.js'), 'utf8');
  assert.match(pageSrc, /next\.micOff = !!micOffNext && Date\.now\(\) < micOffNext\.until && micOffNext\.hwnds\.includes/); assert.match(pageSrc, /'cancel-record-only'\) \{ micOffNext = null;/);
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'meeting-capture.js'), 'utf8');
  assert.match(src, /if \(this\.micOff\) this\.setMic\(false\); this\.audio\(mic, 'mic'\)/, '接上声音之前就关好');
});
