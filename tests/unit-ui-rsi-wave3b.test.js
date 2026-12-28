'use strict';
// UI 巡检 Wave 3b（2026-12-06）：宽导航、面包屑、输入栏、回到最新、悬停提示、降级提示、新用户主卡、账号页、
// PPT 库地图、分身胶囊、设置加载反馈、可选功能占位卡、斜杠菜单、终端跳转钮对比度。行为用假 DOM 测，布局规则做静态守卫。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

function fakeTooltipEnv() {
  const listeners = { doc: {}, win: {} };
  const make = () => {
    const classes = new Set();
    return {
      hidden: false, style: { setProperty() {} }, dataset: {}, children: [],
      classList: { add: c => classes.add(c), remove: c => classes.delete(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: c => classes.has(c) },
      setAttribute() {}, removeAttribute() {}, appendChild(ch) { this.children.push(ch); return ch; }, contains: () => false,
    };
  };
  const doc = {
    body: make(), documentElement: { clientWidth: 1440, clientHeight: 900 },
    createElement: make,
    addEventListener: (type, fn) => { (listeners.doc[type] ||= []).push(fn); },
  };
  const win = { addEventListener: (type, fn) => { (listeners.win[type] ||= []).push(fn); } };
  const cleared = [];
  let nextId = 1;
  const timers = { setTimeoutFn: () => nextId++, clearTimeoutFn: id => cleared.push(id) };
  return { doc, win, listeners, cleared, timers };
}

test('悬停提示：窗口缩放时立即收起并清掉挂起的显示/隐藏计时（缩放后锚点挪走收不到 mouseout）', () => {
  const { installHubTooltip } = require('../renderer/hub-tooltip');
  const env = fakeTooltipEnv();
  const api = installHubTooltip(env.doc, { win: env.win, ...env.timers });
  assert.ok(api, '装上了');
  assert.ok(env.listeners.win.resize?.length, '监听了 window resize');
  assert.ok(env.listeners.win.blur?.length, '仍监听 window blur');
  api.element.hidden = false; api.element.classList.add('is-on');
  const before = env.cleared.length;
  for (const fn of env.listeners.win.resize) fn();
  assert.equal(api.element.hidden, true, '缩放后提示收起');
  assert.equal(api.element.classList.contains('is-on'), false);
  assert.ok(env.cleared.length >= before + 2, '显示与隐藏两个计时都被清掉');
});

test('悬停提示：scheduleHide 仍先清掉挂起的 showTimer（Wave 1 复审修复不回退）', () => {
  const src = read('renderer/hub-tooltip.js');
  assert.match(src, /const scheduleHide = \(\) => \{ clearTimeoutFn\(showTimer\); clearTimeoutFn\(hideTimer\);/);
});

test('新用户没连上 AI：收起态是一张主引导卡（标题 + 说明 + 主按钮「去连接」），活动卡同时收起', () => {
  const connect = require('../renderer/home-connect-hint.js');
  const html = connect.hintHtml({ mode: 'api-key', text: '还没连上 AI。粘贴部门发的 API key 就能用', detail: '需要部门 API key', found: [] }, { collapsed: true });
  assert.match(html, /home-connect-title[^>]*>尚未连接 AI 模型</);
  assert.match(html, /未检测到可用的模型来源/);
  assert.match(html, /data-home-connect="expand"[^>]*>去连接 ›</);
  assert.doesNotMatch(html, /home-connect-key/, '收起态不放输入框');
  const fix = connect.hintHtml({ mode: 'fix', text: '还没连上 AI。', detail: '缺少 Claude Code', found: [] }, { collapsed: true });
  assert.match(fix, /缺少 Claude Code/, '缺工具时说明里直接写缺什么');
  assert.match(read('renderer/styles/issue-reward.css'), /\.home-welcome-body:has\(#home-connect-hint\) #hub-activity-row \{ display: none; \}/);
  assert.match(read('renderer/styles/home-workbench.css'), /\.home-connect-hint\[data-expanded="0"\] \{/);
});

test('宽导航：导航区不再隐藏滚动条，矮窗分档压行高；面包屑保底 140px、品牌区可让位', () => {
  const css = read('renderer/styles/hw-float.css');
  assert.match(css, /\[data-hw-rail\] body #app-body #scene-rail \.rail-navigation \{ scrollbar-width: auto; overflow-y: auto;/);
  assert.match(css, /\[data-hw-rail="wide"\] body #app-body #scene-rail \.rail-navigation::-webkit-scrollbar \{ width: 6px; \}/);
  assert.match(css, /@media \(max-height: 820px\) \{[\s\S]*?\[data-hw-rail="wide"\][^{]*\{ height: 32px; min-height: 32px; \}/);
  assert.match(css, /@media \(max-height: 760px\) \{[\s\S]*?\[data-hw-rail="wide"\][^{]*\.hw-nav-cap \{ height: 1px;/);
  assert.doesNotMatch(css, /rail-beta-member/, '取消左栏 Beta 蓝框样式');
  assert.match(css, /#toolbar-crumb:not\(\[data-mode="view"\]\) \{ max-width: none; min-width: 140px; flex: 0 1 auto; \}/);
  assert.match(css, /#hub-identity \{ flex: 0 1 auto; min-width: max-content; \}/);
});

test('发送、重做和全删留下一个换行节点时仍有提示，正文、空格、粘贴块和多行均不遮挡', () => {
  const keys = require('../renderer/composer-enter-key');
  const br = { nodeName: 'BR' };
  const text = data => ({ nodeName: '#text', nodeType: 3, data, nodeValue: data });
  let show;
  const box = { classList: { toggle(name, on) { assert.equal(name, 'fi-empty-line'); show = on; } } };
  for (const [nodes, expected] of [
    [[br], true], [[text('正文')], false], [[text(''), br], true], [[br, text('')], true],
    [[text(''), br, text('')], true], [[text(' '), br], false], [[br, text(' ')], false],
    [[text('第一行\n'), br], false], [[text(''), br, br], false], [[text('')], false],
    [[br, { nodeName: 'SPAN' }], false], [[br, { nodeName: 'BR' }], false], [[], false],
  ]) {
    box.childNodes = nodes;
    box.firstChild = nodes[0] || null;
    box.lastChild = nodes.at(-1) || null;
    keys.syncEmptyLine(box);
    assert.equal(show, expected);
  }
  // 队列交回和恢复草稿直接写 DOM，不会触发 input。:only-child 无法识别相邻的文字。
  const chips = require('../renderer/composer-paste-chips');
  const children = [];
  const input = {
    classList: { remove(name) { assert.equal(name, 'fi-empty-line'); show = false; } },
    appendChild(node) { children.push(node); },
    set textContent(value) { assert.equal(value, ''); children.length = 0; },
  };
  const document = { createTextNode: text, createElement: tag => ({ nodeName: tag.toUpperCase() }) };
  show = true;
  chips.renderComposerValue(input, '第一行\n', { document });
  assert.equal(show, false);
  assert.deepEqual(children.map(n => n.data ?? n.nodeName), ['第一行\n', 'BR']);
  for (const file of ['account-config-preview', 'fixed-session-layout', 'clean-paper']) {
    assert.ok(read('renderer/styles/' + file + '.css').includes('.floating-input-box:is(:empty, .fi-empty-line:has(> br:only-child))::before'), file);
  }
});

test('输入栏：0–2 级底栏单行；3 级工具组独占一排、其余按钮靠右，发送键固定右下角；占位文字不露半行', () => {
  const css = read('renderer/styles/fixed-session-layout.css');
  assert.match(css, /\.composer \.composer-rail \{ flex-wrap: nowrap; \}/);
  assert.match(css, /\.composer\[data-fit='3'\] \.composer-rail \{ flex-wrap: wrap; justify-content: flex-end;/);
  assert.match(css, /\.composer\[data-fit='3'\] \.composer-tuning-controls \{ flex-wrap: wrap; overflow: visible; row-gap: 2px; flex: 1 1 100%;/);
  assert.match(css, /\.floating-input-box:is\(:empty, \.fi-empty-line:has\(> br:only-child\)\)::before \{ display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; \}/);
  assert.match(css, /\.composer\[data-fit='3'\] \.floating-input-box:is\(:empty, \.fi-empty-line:has\(> br:only-child\)\)::before \{ display: block; white-space: nowrap; text-overflow: ellipsis; \}/);
});

test('卡片视图「回到最新」：靠右贴输入栏上沿的紧凑胶囊，让开右侧问题目录', () => {
  const css = read('renderer/styles/card-view.css');
  assert.match(css, /#card-jump-latest \{\r?\n  left: auto; right: 52px; transform: none;/);
  assert.match(css, /min-height: 26px; padding: 3px 11px;/);
});

test('降级提示：只调整位置避开右侧号池额度栏，提示内容和改回逻辑不动', () => {
  const src = read('renderer/feature-agent-settings.js');
  assert.match(src, /const placeFallbackBox = \(\) => \{/);
  assert.match(src, /window\.innerWidth - rect\.left \+ 12/);
  assert.match(src, /box\.append\(row\);\r?\n    watchFallbackSpace\(\); placeFallbackBox\(\);/);
  assert.match(src, /ipcRenderer\.invoke\('feature-runtime:revert', \{ feature \}\)/, '改回接口不变');
});

test('设置「功能使用的 Agent」：不再把弹窗撑到 1000px；读取时转圈 + 已用秒数，计时器自停', () => {
  const src = read('renderer/feature-agent-settings.js');
  assert.doesNotMatch(src, /max-width:1000px/);
  assert.match(src, /class="fa-spin"/);
  assert.match(src, /已用 0 秒/);
  assert.match(src, /if \(!live\.length\) \{ clearInterval\(loadingTicker\); loadingTicker = null; return; \}/);
  assert.doesNotMatch(src, /\.textContent = '正在读取模型…'/, '不再只有静态一行字');
});

test('账号页：概览卡与表头留白收紧，字号不变', () => {
  const css = read('renderer/styles/codeagent-accounts-page.css');
  assert.match(css, /\.caa-pool-hero\{padding:14px 22px;gap:8px\}\s*\.caa-group\{padding-top:8px;padding-bottom:6px\}\s*$/);
});

test('PPT 库地图：搜索框压回 36px；生成中中间不再写「选一个节点」', () => {
  assert.match(read('renderer/styles/company-ppt-page.css'), /\.company-ppt-page \.pptg-top \.pptw-bar\.pptg-search\{height:36px;/);
  const src = read('renderer/company-ppt-map.js');
  assert.match(src, /function mapBuilding\(\)/);
  assert.match(src, /正在生成库地图，完成后可点左侧节点查看/);
  assert.match(src, /库地图生成已取消/);
  assert.doesNotMatch(src.match(/function idleListText\(\) \{[\s\S]*?\n  \}/)[0], /预计|分钟|秒/, '不写死假的预计时间');
});

test('分身页自检胶囊按内容分宽，总宽放到 1120px', () => {
  assert.match(read('renderer/styles/avatar-page.css'), /\.avx-pf\{grid-template-columns:repeat\(3,minmax\(0,auto\)\);max-width:min\(1120px,100%\)\}/);
});

test('可选功能占位卡：顶边对齐到窗口固定高度；状态标记加深', () => {
  const src = read('renderer/optional-feature-gate.js');
  assert.match(src, /\.of-gate \{[^}]*align-items: flex-start;[^}]*padding-top: var\(--of-gate-top, 12vh\);/);
  assert.match(src, /function alignGate\(\)/);
  assert.match(src, /:root\[data-hw-shell\] \.of-gate-box \.of-gate-state \{ color: var\(--hw-text-1\); \}/);
});

test('斜杠菜单：命令列统一定宽，参数提示放到说明前', () => {
  const src = read('renderer/composer-slash-picker.js');
  assert.match(src, /grid-template-columns:20px var\(--hub-slash-name-w,150px\) minmax\(0,1fr\) auto/);
  assert.match(src, /'<span class="hub-slash-desc">' \+ \(item\.argumentHint \? '<i class="hub-slash-arg">'/);
  assert.match(src, /setProperty\?\.\('--hub-slash-name-w'/);
});

test('codex 主题终端跳转钮：整组不透明，禁用态 0.5', () => {
  const css = read('renderer/styles/coldwhite-cli.css');
  assert.match(css, /:root\[data-theme='codex'\] \.pty-surface \.prompt-nav-buttons \{ opacity:1; \}/);
  assert.match(css, /:root\[data-theme='codex'\] \.pty-surface \.prompt-nav-btn:disabled \{ opacity:\.5; \}/);
});
