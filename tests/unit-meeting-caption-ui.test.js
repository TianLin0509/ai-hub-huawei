'use strict';
// 会议实时字幕界面：字幕条数据规则、状态点、悬浮窗默认位置与位置校验、会议页开关的自动关。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createCueList, statusDot } = require('../renderer/meeting-caption/caption-view');
const { placeFor } = require('../main/meeting-caption-overlay');
const { createCaptionToggle, reasonText } = require('../renderer/company-meeting-caption');

function fakeTimers() {
  const list = new Map(); let seq = 0;
  return { set: (fn, ms) => { list.set(++seq, { fn, ms }); return seq; }, clear: id => list.delete(id), fire: () => { for (const [id, t] of [...list]) { list.delete(id); t.fn(); } }, list };
}

test('同一句先英文后中文，最多留 2 句，旧句先被挤掉', () => {
  const cues = createCueList({ setTimer: () => 0, clearTimer: () => {} });
  cues.apply({ id: 1, en: 'Hello', state: 'en' });
  assert.deepEqual(cues.list().map(c => [c.id, c.state, c.zh]), [['1', 'en', '']]);
  cues.apply({ id: 1, en: 'Hello', zh: '你好', state: 'zh' });
  cues.apply({ id: 2, en: 'Second', state: 'en' });
  cues.apply({ id: 3, en: 'Third', state: 'en' });
  assert.deepEqual(cues.list().map(c => c.id), ['2', '3']);
});

test('skip 显示后 2 秒让位', () => {
  const t = fakeTimers(), cues = createCueList({ setTimer: t.set, clearTimer: t.clear });
  cues.apply({ id: 'a', en: 'Fast talk', state: 'en' });
  cues.apply({ id: 'a', state: 'skip' });
  assert.equal(cues.list()[0].state, 'skip');
  assert.equal([...t.list.values()][0].ms, 2000);
  t.fire();
  assert.equal(cues.list().length, 0);
});

test('状态点只在 busy/error 出现并带一行原因', () => {
  assert.equal(statusDot({ state: 'on' }).hidden, true);
  assert.deepEqual(statusDot({ state: 'error', message: '模型超时' }), { hidden: false, state: 'error', title: '模型超时' });
  assert.equal(statusDot({ state: 'busy' }).hidden, false);
});

test('悬浮窗默认在主屏下方居中；记住的位置不在任何屏上时回到默认', () => {
  const primary = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } }, second = { workArea: { x: 1920, y: 0, width: 1280, height: 1000 } };
  const screen = { getPrimaryDisplay: () => primary, getAllDisplays: () => [primary, second] };
  const def = placeFor(screen, { size: 'normal', x: null, y: null });
  assert.equal(def.x + def.width / 2, 960);
  assert.equal(def.y + def.height, 1040 - 48);
  assert.equal(placeFor(screen, { size: 'normal', x: 2000, y: 800 }).x, 2000, '副屏上的位置照用');
  assert.deepEqual(placeFor(screen, { size: 'normal', x: 5000, y: 800 }), def, '拔掉的屏回到默认');
  assert.ok(placeFor(screen, { size: 'large', x: null, y: null }).height > def.height);
});

function toggleFixture({ result = { ok: true } } = {}) {
  const ipc = new EventEmitter(), calls = [], sent = [];
  ipc.invoke = async (channel, args) => { calls.push([channel, args]); return typeof result === 'function' ? result(args) : result; };
  ipc.send = channel => sent.push(channel);
  const els = { caption: Object.assign(new EventEmitter(), { checked: false, disabled: false }), 'caption-reason': { textContent: '', title: '', hidden: true } };
  els.caption.addEventListener = (type, fn) => els.caption.on(type, fn);
  const root = { querySelector: sel => els[/data-m="([^"]+)"/.exec(sel)[1]] };
  const live = { id: 'm1', recording: true };
  const t = fakeTimers();
  const toggle = createCaptionToggle({ root, ipc, getMeetingId: () => live.id, isRecording: () => live.recording, setTimer: t.set, clearTimer: t.clear });
  const flip = async on => { els.caption.checked = on; els.caption.emit('change'); await new Promise(r => setImmediate(r)); };
  return { ipc, calls, sent, els, live, toggle, flip, t };
}

test('开关打开调 set；暂停后自动关并收起字幕条', async () => {
  const f = toggleFixture();
  await f.flip(true);
  assert.deepEqual(f.calls[0], ['company-assistant:meeting-caption:set', { meetingId: 'm1', enabled: true }]);
  assert.equal(f.toggle.isOn(), true);
  f.live.recording = false;
  f.toggle.render(); await new Promise(r => setImmediate(r));
  assert.equal(f.toggle.isOn(), false);
  assert.deepEqual(f.calls[1], ['company-assistant:meeting-caption:set', { meetingId: 'm1', enabled: false }]);
  assert.deepEqual(f.sent, ['meeting-caption-overlay:hide']);
  assert.equal(f.els.caption.checked, false);
  assert.equal(f.els.caption.disabled, true, '暂停中不能开');
});

test('set 回 ok:false 时开关弹回，并就地一行原因', async () => {
  const f = toggleFixture({ result: { ok: false, reason: '当前会议 AI 没有可用模型' } });
  await f.flip(true);
  assert.equal(f.els.caption.checked, false);
  assert.equal(f.els['caption-reason'].hidden, false);
  assert.equal(f.els['caption-reason'].textContent, '当前会议 AI 没有可用模型');
});

test('后端没注册字幕服务时给人话原因', () => {
  assert.match(reasonText(new Error("Error invoking remote method 'meeting-caption:set': Error: No handler registered for 'meeting-caption:set'")), /还没装好字幕服务/);
});

test('后端推 off 时开关同步关掉', async () => {
  const f = toggleFixture();
  await f.flip(true);
  f.ipc.emit('meeting-caption:status', {}, { state: 'off' });
  assert.equal(f.toggle.isOn(), false);
  assert.equal(f.els.caption.checked, false);
});

test('后端推 off 时调 onOff，页面借它让采集停止切句', async () => {
  const ipc = new EventEmitter(); let stopped = 0;
  ipc.invoke = async () => ({ ok: true }); ipc.send = () => {};
  const els = { caption: Object.assign(new EventEmitter(), { checked: false, disabled: false }), 'caption-reason': { textContent: '', title: '', hidden: true } };
  els.caption.addEventListener = (type, fn) => els.caption.on(type, fn);
  const t = fakeTimers();
  createCaptionToggle({ root: { querySelector: sel => els[/data-m="([^"]+)"/.exec(sel)[1]] }, ipc, getMeetingId: () => 'm1', isRecording: () => true, onOff: () => { stopped++; }, setTimer: t.set, clearTimer: t.clear });
  els.caption.checked = true; els.caption.emit('change'); await new Promise(r => setImmediate(r));
  ipc.emit('meeting-caption:status', {}, { state: 'off' });
  assert.equal(stopped, 1);
});

test('悬浮窗只在 status on 时出现；busy / error 不凭空建窗，已显示时才更新状态点', () => {
  const os = require('node:os'), fs = require('node:fs'), path = require('node:path');
  const { createCaptionOverlay } = require('../main/meeting-caption-overlay');
  const created = [];
  class FakeWin extends EventEmitter {
    constructor(opts) { super(); this.opts = opts; this.destroyed = false; this.sent = []; created.push(this);
      this.webContents = Object.assign(new EventEmitter(), { send: (ch, d) => this.sent.push([ch, d]), setWindowOpenHandler() {}, id: created.length }); }
    isDestroyed() { return this.destroyed; } destroy() { this.destroyed = true; this.emit('closed'); }
    setAlwaysOnTop() {} showInactive() {} loadFile() { setImmediate(() => this.webContents.emit('did-finish-load')); return Promise.resolve(); }
    getPosition() { return [0, 0]; } getBounds() { return { x: 0, y: 0, width: 10, height: 10 }; } setPosition() {} setBounds() {}
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caption-overlay-'));
  const screen = { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }), getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }] };
  const ov = createCaptionOverlay({ BrowserWindow: FakeWin, screen, ipcMain: new EventEmitter(), dataDir, htmlPath: 'x.html', preloadPath: 'p.js', keepHidden: true, logger: { warn() {} } });
  try {
    ov.onEvent('meeting-caption:status', { state: 'error', message: '没有可用模型' });
    ov.onEvent('meeting-caption:status', { state: 'busy' });
    assert.equal(created.length, 0, 'error / busy 不建窗');
    assert.equal(ov.state().visible, false);
    ov.onEvent('meeting-caption:status', { state: 'on' });
    assert.equal(created.length, 1); assert.equal(ov.state().visible, true);
    ov.onEvent('meeting-caption:status', { state: 'busy' });
    assert.equal(ov.state().status.state, 'busy');
    ov.onEvent('meeting-caption:status', { state: 'off' });
    assert.equal(ov.state().visible, false); assert.equal(ov.state().exists, false);
  } finally { ov.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});
