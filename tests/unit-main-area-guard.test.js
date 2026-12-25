'use strict';
// 主区不留空白：规则、进展藏起会话区后，接手的页也关掉时，要把会话区或群聊放回来；用户自己要的铺满预览、上面还有页时不动。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { createMainAreaGuard } = require('../renderer/main-area-guard');

function setup({ chat = 'none', room = 'none', preview = 'none', page = false, meeting = null, split = false } = {}) {
  const el = display => ({ style: { display } }), els = { 'terminal-panel': el(chat), 'meeting-room-panel': el(room), 'preview-panel': { ...el(preview), classList: { contains: c => split && c === 'preview-split' } } }, on = {}, timers = [];
  const state = { page, meeting };
  const window = { addEventListener: (type, fn, capture) => { assert.equal(capture, true, '要在捕获阶段听，页面自己拦下点击也不能漏'); on[type] = fn; }, removeEventListener: type => { delete on[type]; }, setTimeout: fn => timers.push(fn) };
  const guard = createMainAreaGuard({ document: { getElementById: id => els[id] }, window, pageOnTop: () => state.page, meetingState: () => state.meeting });
  return { guard, els, on, state, flush: () => timers.splice(0).forEach(fn => fn()), shown: () => [els['terminal-panel'].style.display, els['meeting-room-panel'].style.display] };
}

test('规则 → 技能 → 资源 → 返回：最后一次点击处理完，会话区回来', () => {
  const x = setup({ page: true });
  x.on.click(); x.state.page = false;   // 点「返回」：事件先到这里，页面随后才收起
  assert.deepEqual(x.shown(), ['none', 'none']); x.flush(); assert.deepEqual(x.shown(), ['', 'none']);
});
test('原来在群聊里：回来的是群聊，不是会话区', () => { const x = setup({ meeting: 'shown' }); assert.equal(x.guard.restore(), true); assert.deepEqual(x.shown(), ['none', 'flex']); });
test('上面还有别的页：不动', () => { const x = setup({ page: true }); assert.equal(x.guard.restore(), false); assert.deepEqual(x.shown(), ['none', 'none']); });
test('预览铺满时藏起会话区是用户自己要的：不动', () => { const x = setup({ preview: 'flex' }); assert.equal(x.guard.restore(), false); });
test('半窗预览旁边本来就该有会话：照样放回来', () => { const x = setup({ preview: 'flex', split: true }); assert.equal(x.guard.restore(), true); assert.deepEqual(x.shown(), ['', 'none']); });
test('正在打开的群聊还没画好：不抢着亮出上一个群，也不亮会话区', () => { const x = setup({ meeting: 'opening' }); assert.equal(x.guard.restore(), false); assert.deepEqual(x.shown(), ['none', 'none']); });
test('主区本来就在：连上面有没有页都不去查', () => { const x = setup({ chat: '' }); x.state = null; assert.equal(x.guard.restore(), false); });
test('按 Esc 收起页面也管；别的按键不管', () => {
  const x = setup(); x.on.keydown({ key: 'a' }); x.flush(); assert.deepEqual(x.shown(), ['none', 'none']);
  x.on.keydown({ key: 'Escape' }); x.flush(); assert.deepEqual(x.shown(), ['', 'none']);
});
test('主页也算会话区：判断「上面有没有页」时要把主页排除，否则停在主页时永远恢复不了', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  const at = src.indexOf('createMainAreaGuard({'); assert.ok(at > 0); assert.match(src.slice(at, at + 500), /view !== '主页'/);
});
