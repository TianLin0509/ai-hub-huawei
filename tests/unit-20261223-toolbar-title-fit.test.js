'use strict';
// 顶栏标题「全部显示」（2026-12-22 定稿）：默认一点都不参与收缩，实在放不下才加 tb-title-cut；标题后填上也要重新量。
// 12-22 真机：1440 宽时标题被压掉不到 1 像素就画出「…」；路径很长时「新会话 5」被截成「新会…」而路径没让。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { initToolbarOverflow } = require('../renderer/toolbar-overflow');

function rig({ room, full, titleWidth, version = 0 }) {
  const cls = new Set(), frames = [], timers = [], observers = [];
  const path_ = { textContent: full, dataset: { fullPath: full }, closest: s => (s === '.crumb-workspace' ? path_ : null) };
  const title = { textContent: '新会话 5', width: titleWidth, title: '', get scrollWidth() { return this.width; }, get clientWidth() { return this.width; }, closest: () => null };
  const crumb = { dataset: { mode: 'session' }, querySelector: s => (s === '.crumb-workspace' ? path_ : title), scrollWidth: 0, clientWidth: 0 };
  const need = () => path_.textContent.length * 7 + title.width + (cls.has('tb-search-icon') ? 44 : 190) - (cls.has('tb-no-version') ? version : 0);
  const bar = { classList: { add: (...c) => c.forEach(x => cls.add(x)), remove: (...c) => c.forEach(x => cls.delete(x)) }, children: [], querySelector: () => null, clientWidth: room, reads: 0, get scrollWidth() { this.reads += 1; return cls.has('tb-title-cut') ? room : Math.max(room, need()); } };
  const el = () => ({ prepend() {}, replaceChildren() {}, addEventListener() {}, append() {} });
  const nodes = { 'app-toolbar': bar, 'toolbar-more-actions': el(), 'btn-toolbar-more': el(), 'toolbar-crumb': crumb, 'cp-alert': el(), 'cp-ctx': el() };
  class MO { constructor(fn) { this.fn = fn; this.on = []; observers.push(this); } observe(target, options) { this.on.push([target, options]); } }
  const window = { ResizeObserver: class { observe() {} }, MutationObserver: MO, requestAnimationFrame: fn => frames.push(fn), setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout: id => { if (id) timers[id - 1] = null; } };
  initToolbarOverflow({ window, document: { getElementById: id => nodes[id] || null, createElement: el, documentElement: { dataset: {} } } });
  const flush = () => { while (frames.length) frames.shift()(); };
  const textChanged = target => observers.filter(o => o.on.some(([t, opt]) => t === crumb && opt.subtree)).forEach(o => o.fn([{ type: 'characterData', target: { parentElement: target } }]));
  const tick = () => { for (const fn of timers.splice(0)) fn?.(); };
  const statusChanged = (id, type) => observers.filter(o => o.on.some(([t, opt]) =>
    t === nodes[id] && (type === 'hidden' ? opt.attributeFilter?.includes('hidden') : opt.subtree && opt[type])
  )).forEach(o => o.fn([{ type, target: nodes[id] }]));
  return { cls, path: path_, title, flush, tick, textChanged, frames, statusChanged, reads: () => bar.reads };
}
const LONG = 'C:\\Users\\alice\\gt\\49907c\\workspaces\\_scratch\\inbox-20261222-234832-76b212';

test('标题后填上：重新量，先省路径，标题不截', () => {
  const t = rig({ room: 760, full: LONG, titleWidth: 0 }); t.flush();
  assert.equal(t.path.textContent, LONG, '标题还没填时放得下');
  t.title.width = 220; t.textChanged(t.title); t.flush();
  assert.match(t.path.textContent, /…/); assert.ok(!t.cls.has('tb-title-cut'), '路径让了位，标题就不用截');
});
test('自己省路径引起的文字变化不再触发重量，不会没完没了', () => {
  const t = rig({ room: 700, full: LONG, titleWidth: 220 }); t.flush();
  const n = t.reads(); t.textChanged(t.path); t.flush(); assert.equal(t.reads(), n, '一次都没再量'); t.textChanged(t.title); assert.ok(t.reads() > n);
});
test('路径省到头还放不下，标题才允许截；放得下时撤掉', () => {
  const t = rig({ room: 420, full: LONG, titleWidth: 900 }); t.flush();
  assert.ok(t.cls.has('tb-title-cut')); assert.equal(t.title.title, '新会话 5', '悬停看全文');
  t.title.width = 40; t.textChanged(t.title); t.flush(); assert.ok(!t.cls.has('tb-title-cut'));
});
test('样式：标题默认不参与收缩', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/styles/quick-launch-toolbar.css'), 'utf8');
  assert.match(css, /#app-toolbar #toolbar-crumb \.terminal-title \{ flex: 0 0 auto;/);
  assert.match(css, /#app-toolbar\.tb-title-cut #toolbar-crumb \.terminal-title \{ flex: 0 1 auto;/);
});
// 396 公开版冒烟：窗口没显示时没有下一帧，重画写回的完整路径一直没重量，最小化、最大化、关闭按钮被挤出窗外 49–105 像素。
test('内容一变当场重量，不等下一帧：窗口没显示时长路径也让位', () => {
  const t = rig({ room: 760, full: LONG, titleWidth: 220 }); t.flush(); const short = t.path.textContent; assert.match(short, /…/);
  t.path.textContent = LONG; t.textChanged(t.title); // 顶栏重画：路径写回全文；这里故意不出帧
  assert.equal(t.path.textContent, short); assert.ok(!t.cls.has('tb-title-cut'));
});
// 量一次要重排几回，几个会话同时输出时标题会连着变：同一帧只量一次，后来的并到下一帧。
test('同一帧里连着变：当场只量一次，后来的并成下一帧一次', () => {
  const t = rig({ room: 760, full: LONG, titleWidth: 220 }); t.flush(); const short = t.path.textContent, a = t.reads(); t.textChanged(t.title);
  const once = t.reads() - a; assert.ok(once > 0);
  for (let i = 0; i < 5; i += 1) { t.path.textContent = LONG; t.textChanged(t.title); assert.equal(t.path.textContent, short, '先填上次量好的写法，不闪一下完整路径'); }
  assert.equal(t.reads(), a + once, '同一帧里不再重排'); t.flush(); assert.equal(t.reads(), a + once * 2); assert.equal(t.path.textContent, short);
});
test('窗口没显示、没有下一帧时，最后一次变化也补量到', () => {
  const t = rig({ room: 760, full: LONG, titleWidth: 220 }); t.flush(); const short = t.path.textContent; t.textChanged(t.title);
  t.title.width = 300; t.textChanged(t.title); assert.equal(t.path.textContent, short); t.tick(); // 只有定时器在走，不出帧
  assert.ok(t.path.textContent.length < short.length, '标题变长，路径接着让');
});
test('清爽告警出现后不能等下一帧才给窗口按钮留位，同一拍内文本更新合并量宽', () => {
  const t = rig({ room: 760, full: LONG, titleWidth: 220 }); t.flush();
  const before = t.reads();
  t.statusChanged('cp-alert', 'hidden');
  const shown = t.reads();
  assert.ok(shown > before);
  t.statusChanged('cp-ctx', 'childList');
  t.statusChanged('cp-alert', 'characterData');
  assert.equal(t.reads(), shown);
  t.tick();
  assert.ok(t.reads() > shown);
});
test('量宽时抛错一次：下一帧照常放行，之后的变化接着量', () => {
  const t = rig({ room: 760, full: LONG, titleWidth: 220 }); t.flush(); const short = t.path.textContent, q = t.title;
  Object.defineProperty(q, 'scrollWidth', { configurable: true, get() { throw new Error('量宽失败'); } });
  assert.throws(() => t.textChanged(q), /量宽失败/); delete q.scrollWidth;
  Object.defineProperty(q, 'scrollWidth', { configurable: true, get() { return this.width; } });
  t.flush(); t.path.textContent = LONG; t.textChanged(q); assert.equal(t.path.textContent, short);
  t.flush(); q.width = 300; t.textChanged(q); t.flush(); assert.ok(t.path.textContent.length < short.length, '没有卡住');
});
test('搜索收成图标还差一点：先收版本号，路径和标题都不动', () => {
  const t = rig({ room: LONG.length * 7 + 220 + 44, full: LONG, titleWidth: 230, version: 50 }); t.flush();
  assert.ok(t.cls.has('tb-no-version')); assert.equal(t.path.textContent, LONG); assert.ok(!t.cls.has('tb-title-cut'));
  t.title.width = 20; t.textChanged(t.title); assert.ok(!t.cls.has('tb-no-version'), '放得下就恢复');
});
// 和定稿图、395 对照后的三处样式（2026-12-23）。
test('样式：窄窗写全「w3 已登录」；提示条两侧不露终端深色底；分屏最窄时 Agent 标签不带图标', () => {
  const css = n => fs.readFileSync(path.join(__dirname, '../renderer/styles/' + n), 'utf8'), w3 = css('w3-login.css');
  assert.doesNotMatch(w3, /^\s*\.w3-pill \.w3-pill-text/m); assert.match(w3, /:root:not\(\[data-hw-shell\]\) \.w3-pill :is\(\.w3-pill-car, \.w3-pill-text\) \{ display: none; \}/);
  assert.match(css('composer.css'), /composer-resend-strip:not\(\[hidden\]\)\) > \.terminal-container \{ opacity: 0; \}/);
  assert.match(css('quick-launch-toolbar.css'), /\.composer\[data-fit='3'\] \.composer-agent-tag \.ai-logo \{ display: none; \}/);
});
