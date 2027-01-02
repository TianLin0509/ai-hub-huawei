'use strict';
// 输入框工具条放不下时按级别让位（巡逻 2026-12-05：1440 宽、额度面板展开时一打字就出横向滚动条、「速度」被截）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fitComposer, needsRefit, mountComposerFit, MAX_FIT, RELAX_WIDEN_PX } = require('../renderer/composer-fit');

const ROOT = path.join(__dirname, '..');

// 假布局：每一级让出一定宽度；needs 是 0 级时内容需要的宽度，avail 是工具条实际能给的宽度。
function layout({ needs, avail, savings = [0, 60, 40, Infinity] }) {
  const composer = { dataset: {} };
  const level = () => Number(composer.dataset.fit || 0);
  const width = () => { let w = needs; for (let i = 1; i <= level(); i += 1) w -= savings[i]; return Math.max(w, 0); };
  const tuningControls = {
    getClientRects: () => [{}],
    get scrollWidth() { return Math.max(Math.ceil(width()), avail); },
    get clientWidth() { return avail; },
  };
  return { composer, tuningControls };
}

test('放得下时不加任何级别（默认体验不变）', () => {
  const { composer, tuningControls } = layout({ needs: 600, avail: 700 });
  assert.equal(fitComposer(composer, tuningControls, null), 0);
  assert.equal(composer.dataset.fit, undefined);
});

test('多出的宽度不超过「Enter 发送」提示时只收提示', () => {
  const { composer, tuningControls } = layout({ needs: 740, avail: 700 });
  assert.equal(fitComposer(composer, tuningControls, null), 1);
  assert.equal(composer.dataset.fit, '1');
});

test('收提示还不够就收紧小标签，再不够就换行，最多到 3 级', () => {
  const two = layout({ needs: 790, avail: 700 });
  assert.equal(fitComposer(two.composer, two.tuningControls, null), 2);
  const three = layout({ needs: 1200, avail: 700 });
  assert.equal(fitComposer(three.composer, three.tuningControls, null), MAX_FIT);
  assert.equal(three.composer.dataset.fit, '3');
});

test('变宽后回落到 0 级，提示重新出现', () => {
  const l = layout({ needs: 790, avail: 700 });
  fitComposer(l.composer, l.tuningControls, null);
  assert.equal(l.composer.dataset.fit, '2');
  l.tuningControls.getClientRects = () => [{}];
  Object.defineProperty(l.tuningControls, 'clientWidth', { get: () => 900 });
  Object.defineProperty(l.tuningControls, 'scrollWidth', { get: () => 900 });
  assert.equal(fitComposer(l.composer, l.tuningControls, null), 0);
  assert.equal(l.composer.dataset.fit, undefined);
});

test('整行（rail）溢出也算放不下；不可见时不改级别', () => {
  const { composer, tuningControls } = layout({ needs: 600, avail: 700 });
  const rail = { scrollWidth: 900, clientWidth: 800 };
  assert.equal(fitComposer(composer, tuningControls, rail), MAX_FIT);
  const hidden = layout({ needs: 1200, avail: 700 });
  hidden.tuningControls.getClientRects = () => [];
  hidden.composer.dataset.fit = '1';
  assert.equal(fitComposer(hidden.composer, hidden.tuningControls, null), 1);
});

test('并排窗口重新拉宽时，按钮组自身没有布局框也能退回单行', () => {
  const { composer, tuningControls } = layout({ needs: 1010, avail: 588 });
  const rail = { getClientRects: () => [{}], scrollWidth: 588, clientWidth: 588 };
  // 换行后，按钮直接排在外层工具栏上，分组元素不再占一整行。
  tuningControls.getClientRects = () => composer.dataset.fit === '3' ? [] : [{}];
  assert.equal(fitComposer(composer, tuningControls, rail), 3);
  assert.equal(needsRefit(composer, tuningControls, rail), false);
  rail.clientWidth = rail.scrollWidth = 1250;
  const wider = layout({ needs: 1010, avail: 1250 }).tuningControls;
  wider.getClientRects = tuningControls.getClientRects;
  assert.equal(needsRefit(composer, wider, rail), true);
  assert.equal(fitComposer(composer, wider, rail), 0);
});

test('只在溢出、容器变宽或小标签变少时才重测：每秒时钟、按键、3 级换行后的第二排空白都不触发', () => {
  const over = layout({ needs: 740, avail: 700 });
  assert.equal(needsRefit(over.composer, over.tuningControls, null), true, '溢出：要升级');
  const fits = layout({ needs: 600, avail: 700 });
  assert.equal(needsRefit(fits.composer, fits.tuningControls, null), false, '0 级且放得下：不重测');
  // 3 级换行后放得下：记下当时的容器宽度和小标签数
  const kids = [{ hidden: false }, { hidden: false }, { hidden: false }];
  const l = layout({ needs: 1200, avail: 500 });
  l.tuningControls.children = kids;
  let width = 500;
  Object.defineProperty(l.tuningControls, 'clientWidth', { get: () => width });
  assert.equal(fitComposer(l.composer, l.tuningControls, null), 3);
  assert.deepEqual(l.composer._composerFitBasis, { width: 500, kids: 3 });
  Object.defineProperty(l.tuningControls, 'scrollWidth', { get: () => width });
  assert.equal(needsRefit(l.composer, l.tuningControls, null), false, '时钟走一秒、宽度没变：不重测');
  width = 500 + RELAX_WIDEN_PX + 10;
  assert.equal(needsRefit(l.composer, l.tuningControls, null), true, '容器变宽：试着回退');
  width = 500;
  kids[2].hidden = true;
  assert.equal(needsRefit(l.composer, l.tuningControls, null), true, '小标签变少：试着回退');
  const hidden = layout({ needs: 1200, avail: 700 });
  hidden.tuningControls.getClientRects = () => [];
  assert.equal(needsRefit(hidden.composer, hidden.tuningControls, null), false, '不可见：不动');
});

test('挂载：尺寸、文字、显隐、停止键出现时下一帧检查；销毁后停掉观察器与待跑的帧', () => {
  const frames = []; const observed = []; const cancelled = []; let disconnected = 0;
  const window = {
    requestAnimationFrame: fn => { frames.push(fn); return frames.length; }, cancelAnimationFrame: id => cancelled.push(id),
    ResizeObserver: class { constructor(cb) { this.cb = cb; } observe(t) { observed.push(['resize', t]); } disconnect() { disconnected += 1; } },
    MutationObserver: class { constructor(cb) { this.cb = cb; window.__mutate = cb; } observe(t, o) { observed.push(['mutation', t, o]); } disconnect() { disconnected += 1; } },
  };
  const { composer, tuningControls } = layout({ needs: 740, avail: 700 });
  const rail = { scrollWidth: 700, clientWidth: 700 };
  const fit = mountComposerFit({ window, composer, tuningControls, rail });
  assert.equal(frames.length, 1, '挂载时排一次');
  frames.shift()();
  assert.equal(composer.dataset.fit, '1');
  assert.deepEqual(observed.map(o => o[0]), ['resize', 'resize', 'mutation']);
  assert.deepEqual(observed[2][2].attributeFilter, ['hidden', 'class']);
  window.__mutate([{ attributeName: 'hidden', target: { hidden: true, matches: () => false } }]);
  assert.ok(composer._composerFitBasis);
  window.__mutate([{ attributeName: 'hidden', target: { hidden: true, matches: () => true } }]);
  assert.equal(composer._composerFitBasis, undefined);
  assert.equal(frames.length, 1, '变化后排下一帧');
  fit.dispose();
  assert.equal(disconnected, 2);
  assert.equal(cancelled.length, 1, '待跑的帧被取消');
  window.__mutate();
  assert.equal(frames.length, 1, '销毁后不再排帧');
  assert.doesNotThrow(() => mountComposerFit({}).refit());
});

test('接线与样式：1 级只收「Enter 发送」；2、3 级压过公司版小标签样式；3 级输入栏解开定高向上长', () => {
  const renderer = fs.readFileSync(path.join(ROOT, 'renderer/renderer.js'), 'utf8');
  assert.match(renderer, /require\('\.\/composer-fit'\)\.mountComposerFit\(\{ window, composer, tuningControls, rail: composerRail, onChange: /);
  assert.match(renderer, /composerSize\.dispose\(\);\r?\n\s*bar\._composerFit\?\.dispose\(\);/);
  assert.match(renderer, /if \(speedChip\.dataset\.rawLabel !== speedText\)/, '速度标签值变了才写');
  const css = fs.readFileSync(path.join(ROOT, 'renderer/styles/fixed-session-layout.css'), 'utf8');
  assert.match(css, /\.composer\[data-fit\] \.composer-hint \{ display: none; \}/);
  assert.match(css, /:root body :is\(#terminal-panel, \.split-secondary, \.gms-member-view, \.terminal-panel\) \.composer:is\(\[data-fit='2'\], \[data-fit='3'\]\) \.composer-tuning-controls :is\(\.composer-chip, \.fi-bridge-reference\) \{ padding: 0 5px; \}/);
  assert.match(css, /\.composer\[data-fit='3'\] \.composer-tuning-controls \{ flex-wrap: wrap; overflow: visible;/);
  assert.match(css, /\.composer\[data-fit='3'\] \.floating-input-box \{ height: calc\(1lh \+ 18px\);/);
  assert.match(css, /\.floating-input-bar\.visible:has\(\.composer\[data-fit='3'\]\) \{ flex-basis: auto; height: auto; min-height: 164px; max-height: 240px; \}/);
  assert.match(renderer, /stopBtn\.dataset\.rawLabel !== '停止'/, '停止键文字值变了才写');
  assert.match(renderer, /if \(modelChip\.hidden !== !rail\.model\.visible\)/, '小标签显隐值变了才写');
});


test('上下文余量：内容没变就不写 DOM（每秒时钟重画不触发重排）', () => {
  const { createComposerContext } = require('../renderer/composer-context');
  let writes = 0;
  const node = () => { const n = { dataset: {}, style: { setProperty() { writes += 1; } }, attrs: {}, children: [],
    set hidden(v) { writes += 1; this._h = v; }, get hidden() { return this._h; },
    set textContent(v) { writes += 1; this._t = v; }, get textContent() { return this._t; },
    set title(v) { writes += 1; this._title = v; }, get title() { return this._title; },
    setAttribute() { writes += 1; }, removeAttribute() { writes += 1; }, appendChild() {}, append() {} }; return n; };
  const ctx = createComposerContext({ createElement: node });
  const c = { visible: true, percent: 30, level: 'ok', title: '已用 30%' };
  ctx.update(c, 'GLM');
  const first = writes;
  assert.ok(first > 0);
  for (let i = 0; i < 5; i += 1) ctx.update({ ...c }, 'GLM');
  assert.equal(writes, first, '同样内容重画 5 次不写 DOM');
  ctx.update({ ...c, percent: 31 }, 'GLM');
  assert.ok(writes > first, '变了才写');
});

test('分屏右侧重发收起后，鼠标下的调高提示不能挡住左侧重发', () => {
  const { mountComposerSize } = require('../renderer/composer-size');
  const { placement } = require('../renderer/hub-tooltip');
  const attrs = new Map();
  const handle = { setAttribute: (key, value) => attrs.set(key, value), addEventListener() {} };
  const size = mountComposerSize({
    document: { createElement: () => handle },
    window: { ResizeObserver: class { observe() {} disconnect() {} } },
    storage: { getItem: () => null }, host: { closest: () => ({}), prepend() {} }, input: {}
  });
  // 1440×900 真实双屏回放中调高条、提示和另一侧重发按钮的实测矩形。
  const grip = { left:918, top:645.2, width:502, height:9, right:1420, bottom:654.2 };
  const tip = { width:165.8, height:37.6 };
  const pos = placement(grip, tip, { width:1440, height:900 }, attrs.get('data-tip-side'));
  assert.ok(pos.x >= 847.1 || pos.x+tip.width <= 801.3 || pos.y >= 666.1 || pos.y+tip.height <= 642.3,
    '提示压住了另一侧的重发按钮');
  assert.equal(pos.side, 'top');
  assert.equal(handle.title, '拖动上边沿调整输入框高度');
  size.dispose();
});

test('拖过输入框高度的用户：工具条排成多排（3 级）时整栏让出高度锁按内容长高，回到 2 级再按原样锁高', () => {
  const { mountComposerSize, HEIGHT_KEY } = require('../renderer/composer-size');
  const style = () => { const m = new Map(); return { m, setProperty: (k, v, p) => m.set(k, p ? `${v}!${p}` : v), removeProperty: k => m.delete(k), getPropertyValue: k => m.get(k) || '' }; };
  let fit = '';
  const panel = { clientHeight: 900 };
  const input = { style: style(), getClientRects: () => [{}], getBoundingClientRect: () => ({ height: 120 }) };
  const handle = { setAttribute() {}, addEventListener() {}, setPointerCapture() {} };
  // 栏高照真实情形：锁了就是锁的值；height:auto 时 3 级按内容 260，退出 3 级的那一刻内容栈回绝对定位、栏塌回样式表的 164；
  // 从没写过行内高度时，样式表 164 + 拖高后输入框撑出的 210。
  const host = { style: style(), classList: { contains: () => false }, closest: () => panel, prepend() {},
    getBoundingClientRect: () => {
      const h = host.style.m.get('height');
      if (h && h !== 'auto') return { height: parseFloat(h) };
      if (h === 'auto') return { height: fit === '3' ? 260 : 164 };
      return { height: 210 };
    },
    querySelector: sel => (sel === '.composer[data-fit="3"]' && fit === '3' ? {} : null) };
  const doc = { createElement: tag => (tag === 'div' ? Object.assign(handle, { className: '', title: '', tabIndex: 0 }) : { setAttribute() {}, addEventListener() {} }) };
  const before = { parentNode: { insertBefore() {} } };
  const win = { ResizeObserver: class { observe() {} disconnect() {} } };
  const size = mountComposerSize({ document: doc, window: win, storage: { getItem: k => (k === HEIGHT_KEY ? '120' : null), setItem() {} }, host, input, before });
  assert.equal(host.style.m.get('height'), '210px', '平时：按一排工具条锁高');
  fit = '3';
  size.apply();
  assert.equal(host.style.m.get('height'), 'auto', '3 级：整栏按内容长高');
  assert.equal(host.style.m.get('max-height'), 'none');
  assert.equal(input.style.m.get('height'), '120px!important', '输入框仍是用户拖的高度');
  fit = '2';
  size.apply();
  assert.equal(host.style.m.get('height'), '210px', '3 级（栏塌回 164）退回 2 级：用缓存的单排高度恢复，不压扁');
  fit = '3'; size.apply(); fit = ''; size.apply();
  assert.equal(host.style.m.get('height'), '210px', '再来回一次仍正常');
  const renderer = fs.readFileSync(path.join(ROOT, 'renderer/renderer.js'), 'utf8');
  assert.match(renderer, /mountComposerFit\(\{ window, composer, tuningControls, rail: composerRail, onChange: \(\) => composerSize\.apply\(\) \}\)/);
});

test('级别变了才回调 onChange（输入栏高度偏好据此重算）', () => {
  const frames = []; const calls = [];
  const window = { requestAnimationFrame: fn => { frames.push(fn); return frames.length; }, cancelAnimationFrame() {} };
  const { composer, tuningControls } = layout({ needs: 740, avail: 700 });
  mountComposerFit({ window, composer, tuningControls, rail: null, onChange: level => calls.push(level) });
  frames.shift()();
  assert.deepEqual(calls, ['1']);
});

test('会话输入框工具条：语音麦克风与整理 Prompt 都在，Agent 入口、展开大输入框不挂；收起按钮已恢复；顶边拖拽调高保留', () => {
  const renderer = fs.readFileSync(path.join(ROOT, 'renderer/renderer.js'), 'utf8');
  // 2026-12-09 用户要求语音转写放回老位置（输入框下方）：只恢复麦克风一个按钮，状态写在输入框状态行，销毁时一并卸下。
  assert.match(renderer, /require\('\.\/voice-input'\)\.attachVoiceInput\(\{\s+input: inputBox, rail: composerRail, getStatusHost: \(\) => statusRow,/);
  assert.match(renderer, /voiceInput\.dispose\(\);/);
  // 整理 Prompt 2026-12-09 加回：挂在发送前，随输入栏一起销毁；「⚙ 选 Agent」入口只挂群聊输入框。
  assert.match(renderer, /require\('\.\/prompt-polish'\)\.attachPromptPolish\(\{\s+input: inputBox, rail: composerRail, before: sendBtn, ipcRenderer,/);
  assert.match(renderer, /promptPolish\.dispose\(\);/);
  // 收起输入框 2026-12-07 恢复：全局偏好 + 别处写字时临时展开。
  assert.match(renderer, /mountComposerCollapse\(\{ document, window, host: bar, before: sendBtn, input: inputBox,\s+storage: localStorage, persistKey: require\('\.\/composer-collapse'\)\.SESSION_COMPOSER_KEY, revealOnInput: true,/);
  assert.match(renderer, /require\('\.\/composer-size'\)\.mountComposerSize\(\{ document, window, storage: localStorage, host: bar, input: inputBox \}\)/);
  const size = fs.readFileSync(path.join(ROOT, 'renderer/composer-size.js'), 'utf8');
  assert.doesNotMatch(size, /composer-expand-editor|long-input-editor/, '展开大输入框已删');
  assert.match(size, /composer-resize-handle/, '拖拽调高仍在');
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'renderer/styles/composer.css'), 'utf8'), /composer-expand-editor/);
  // 附件、引用会话收进「工具」菜单，和分支并列；工具条上只留「工具」入口。
  assert.match(renderer, /mountComposerToolsMenu\(\{composer, tuningControls, bridgeToolbar, attach: attachBtn\}\)/);
  assert.match(renderer, /tuningControls\.append\(secondaryActions, composerAgentTag, modelChip,/);
  const tools = fs.readFileSync(path.join(ROOT, 'renderer/composer-tools-menu.js'), 'utf8');
  assert.match(tools, /\['\.fi-bridge-reference','\.fi-bridge-fork','\.fi-bridge-pull'\]/);
  // 拖拽、粘贴挂在整个输入框上，不依赖附件按钮在工具条上。
  assert.match(renderer, /bindFileAttachments\(\{ document, target: composer, button: attachBtn,/);
  // 群聊输入框照旧挂语音与整理；设置页「功能使用的 Agent」文字任务一行照旧。
  const meeting = fs.readFileSync(path.join(ROOT, 'renderer/meeting-room.js'), 'utf8');
  assert.match(meeting, /require\('\.\/voice-input'\)\.attachVoiceInput/);
  assert.match(meeting, /require\('\.\/prompt-polish'\)\.attachPromptPolish/);
  assert.match(fs.readFileSync(path.join(ROOT, 'renderer/feature-agent-settings.js'), 'utf8'), /\['\.mr-input-row > \.prompt-polish-tools', 'text'\]/);
});

test('停止键出现时在首帧前完成让位，不在鼠标按下前换行', () => {
  const {composer,tuningControls} = layout({needs:850,avail:700});
  composer.dataset.fit = '2';
  const rail = {scrollWidth:700,clientWidth:700};
  let observe, next, changed;
  const window = {
    requestAnimationFrame(fn) { next = fn; return 1; },
    cancelAnimationFrame() { next = null; },
    MutationObserver: class { constructor(fn) { observe = fn; } observe() {} disconnect() {} },
  };
  const fit = mountComposerFit({window,composer,tuningControls,rail,onChange: level => {changed=level;}});
  observe([{attributeName:'class',target:{matches: selector => selector === '.floating-input-stop.visible'}}]);
  assert.equal(composer.dataset.fit, '3');
  assert.equal(changed, '3');
  next?.();
  assert.equal(composer.dataset.fit, '3');
  fit.dispose();
});
