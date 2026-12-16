'use strict';
// 会话输入框收起（#2795）：后台终端视图、没有提问 / 授权 / 选线程块时整栏高度为 0、终端占满到底，
// 「展开输入框」悬浮在右下角 ▲▼ 翻页按钮左边，小而半透明。卡片视图、有块时仍是原来的矮栏（按钮在栏内）。
// 清爽视图真藏住输入区；卡片层测量不把悬浮按钮算进栏高；带收起偏好挂载后再展开要补几何锁（#2667）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const css = read('renderer/styles/session-immersive.css');
const renderer = read('renderer/renderer.js');
const FLOAT = ':root body #app-container .terminal-panel:not(.card-view-active) > .floating-input-bar.visible.composer-is-collapsed:not(:has(';
const ruleBody = selector => {
  const i = css.indexOf(selector + ' {');
  assert.ok(i >= 0, '找不到规则：' + selector);
  return css.slice(i, css.indexOf('}', i) + 1);
};
const floatingSelector = () => {
  const i = css.indexOf(FLOAT);
  assert.ok(i >= 0, '悬浮态只在非卡片视图、按 :not(:has(块)) 生效');
  return css.slice(i, css.indexOf(' {', i));
};
const fnSource = name => {
  const start = renderer.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  let depth = 0, i = renderer.indexOf('{', start);
  for (; i < renderer.length; i++) { if (renderer[i] === '{') depth++; else if (renderer[i] === '}' && --depth === 0) break; }
  return renderer.slice(start, i + 1);
};

test('悬浮态条件：只在后台终端视图（非卡片）且没有提问 / 授权 / 选线程块；块清单与「收起仍露出」的白名单一致', () => {
  const sel = floatingSelector();
  const keep = css.split('\n').find(line => line.includes('.composer-is-collapsed > :not(.composer-expand)'));
  for (const block of ['form.codex-native-request[data-request-id]', 'form.native-quiet-request[data-request-id]', '[data-strip="threads-folded"]',
    '[data-strip="request-folded"]', '[data-strip="unknown-result"]', '[data-strip="unknown-folded"]', '.codex-native-threads']) {
    assert.ok(keep.includes(block), '白名单仍含 ' + block);
    assert.ok(sel.includes(block), '有 ' + block + ' 时不悬浮');
  }
  assert.ok(sel.includes('> .fi-content-stack > .codex-native-controls:not([hidden])'), 'Claude 操作区露出时不悬浮');
  const bar = ruleBody(sel);
  for (const decl of ['height: 0 !important', 'padding: 0 !important', 'border: 0 !important', 'overflow: visible !important']) assert.ok(bar.includes(decl), decl);
  assert.match(ruleBody(sel + ' > .fi-content-stack'), /padding: 0 !important/, '清爽视图内容栈底部 14px 留白也清零');
});

test('卡片视图 / 有块时保持原来的矮栏：栏内上下 5px、按钮靠右在栏内', () => {
  const base = ruleBody(':root body .floating-input-bar.visible.composer-is-collapsed');
  assert.match(base, /padding-top: 5px;/);
  assert.match(base, /height: auto !important;/);
  assert.match(css, /\n\.floating-input-bar > \.composer-expand \{ margin-left: auto; flex: none; \}/);
});

test('悬浮按钮避开终端右下角 ▲▼ 翻页按钮，小、半透明，悬停 / 聚焦不透明，减少动效时不过渡', () => {
  const sel = floatingSelector();
  const btn = ruleBody(sel + ' > .composer-expand');
  const tp = read('renderer/styles/terminal-presentation.css');
  const nav = tp.match(/\.pty-surface \.prompt-nav-buttons \{[^}]*bottom: (\d+)px; right: (\d+)px;[^}]*gap: (\d+)px/);
  const navBtnW = Number(tp.match(/\.pty-surface \.prompt-nav-btn \{ width: (\d+)px/)[1]);
  const navLeft = Number(nav[2]) + navBtnW * 2 + Number(nav[3]);
  assert.match(btn, /position: absolute;/);
  assert.equal(btn.match(/bottom: (\d+)px/)[1], nav[1], '与 ▲▼ 同一水平线');
  assert.ok(Number(btn.match(/right: (\d+)px/)[1]) >= navLeft + 4, `按钮右边缘在 ▲▼ 左边（▲▼ 占到距右 ${navLeft}px）`);
  const opacity = Number(btn.match(/opacity: ([.\d]+);/)[1]);
  assert.ok(opacity > 0.3 && opacity < 1);
  assert.ok(Number(btn.match(/font-size: ([.\d]+)px/)[1]) < 12);
  assert.ok(css.includes(sel + ' > .composer-expand:is(:hover, :focus-visible) { opacity: 1; }'));
  assert.ok(css.includes('@media (prefers-reduced-motion: reduce) { ' + sel + ' > .composer-expand { transition: none; } }'));
});

test('清爽视图：收起时输入区真藏住（带 #app-container 的规则压过 clean-paper 的 display:flex !important）', () => {
  assert.match(read('renderer/styles/clean-paper.css'), /:root\[data-card-style="clean"\] body #app-container \.floating-input-bar \.composer \{[^}]*display: flex !important/);
  assert.match(css, /:root body #app-container \.floating-input-bar\.composer-is-collapsed > \.fi-content-stack > \.composer \{ display: none !important; \}/);
});

// 简化的选择器特异性：(#, 类/属性/伪类, 元素)；:has/:not 只取括号内（本文件用到的都是单个参数）
const spec = sel => {
  const s = sel.replace(/:(?:has|not|is)\(/g, '(');
  return [(s.match(/#[\w-]+/g) || []).length,
    (s.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/g) || []).length,
    (s.replace(/\[[^\]]+\]/g, '').match(/(?:^|[\s>(])(?:body|html|form)/g) || []).length];
};
const gt = (a, b) => a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2];
const rulesFor = (text, prop) => text.split(/\r?\n/).filter(l => l.includes('{') && l.includes(prop)).map(l => ({ sel: l.slice(0, l.indexOf(' {')), body: l }));

test('清爽视图收起：内容栈回文档流、透明、无内边距，特异性压过 clean-paper 的窄窗 absolute 与底部留白 / 白底（#2795）', () => {
  const cp = read('renderer/styles/clean-paper.css');
  const pinned = rulesFor(cp, 'bottom: 8px !important').find(r => r.sel.includes("data-fit='3'") && r.sel.endsWith('> .fi-content-stack'));
  assert.ok(pinned && /position: absolute !important/.test(pinned.body), 'clean-paper 窄窗仍把内容栈钉成 absolute');
  const padded = rulesFor(cp, 'padding: 0 0 14px !important').find(r => r.sel.endsWith('.fi-content-stack'));
  const white = rulesFor(cp, 'background: var(--cp-bg, #fff) !important').find(r => r.sel.endsWith('> .fi-content-stack'));
  assert.ok(padded && white);
  const i = css.indexOf(':root[data-card-style="clean"] body #app-container .terminal-panel .floating-input-bar.visible.geometry-locked.composer-is-collapsed');
  assert.ok(i >= 0, '缺清爽视图收起态内容栈规则');
  const block = css.slice(i, css.indexOf('}', i) + 1);
  const sels = block.slice(0, block.indexOf(' {')).split(/,\s*/);
  assert.equal(sels.length, 2);
  for (const decl of ['position: static !important', 'bottom: auto !important', 'padding: 0 !important', 'background: transparent !important']) assert.ok(block.includes(decl), decl);
  assert.ok(gt(spec(sels[0]), spec(pinned.sel)), `窄窗规则 ${spec(sels[0])} 要压过 ${spec(pinned.sel)}`);
  for (const r of [padded, white]) assert.ok(gt(spec(sels[1]), spec(r.sel)), `通用规则 ${spec(sels[1])} 要压过 ${spec(r.sel)}`);
  assert.ok(sels.every(s => s.includes('.composer-is-collapsed')), '只在收起态生效，展开态（#2667）不受影响');
});

function fakeEl({ classes = [], rect, position = 'static', display = 'block', children = [] }) {
  return { classList: { contains: c => classes.includes(c) }, children, _style: { position, display },
    getBoundingClientRect: () => rect, querySelectorAll: () => [] };
}

test('卡片层测量不把悬浮的「展开输入框」算进栏高；栏内的照算', () => {
  const ctx = { getComputedStyle: el => el._style };
  vm.runInNewContext(fnSource('floatingBarChromeParts') + '\n' + fnSource('measureFloatingBarVisualHeight') + '\nthis.m = measureFloatingBarVisualHeight;', ctx);
  const r = (top, bottom) => ({ top, bottom, height: bottom - top, width: 80 });
  const floating = fakeEl({ classes: ['composer-expand'], rect: r(870, 892), position: 'absolute' });
  const bar0 = fakeEl({ rect: r(900, 900), children: [floating] });
  assert.equal(ctx.m(bar0), 0, '悬浮态栏高 0，卡片层 / 跳到最新铺到底');
  const inline = fakeEl({ classes: ['composer-expand'], rect: r(870, 894) });
  const bar36 = fakeEl({ rect: r(864, 900), children: [inline] });
  assert.equal(ctx.m(bar36), 36, '矮栏照旧按实测高度让位');
});

test('收起态不打几何锁；展开时补锁，避免带收起偏好切会话 / 重启后展开把发送键挤出（#2667）', () => {
  const ctx = {};
  vm.runInNewContext(fnSource('lockFloatingInputBarGeometry') + '\nthis.lock = lockFloatingInputBarGeometry;', ctx);
  const mk = collapsed => {
    const cls = new Set(collapsed ? ['composer-is-collapsed'] : []);
    const props = {};
    return { cls, props, classList: { contains: c => cls.has(c), add: c => cls.add(c) }, style: { setProperty: (k, v) => { props[k] = v; } },
      getBoundingClientRect: () => ({ height: 36 }) };
  };
  const collapsed = mk(true);
  assert.equal(ctx.lock(collapsed), 0);
  assert.equal(collapsed.cls.has('geometry-locked'), false, '矮栏高度不能当展开态的锁定高度');
  const open = mk(false);
  assert.equal(ctx.lock(open), 36);
  assert.equal(open.cls.has('geometry-locked'), true);
  assert.equal(open.props['--fi-layout-h'], '36px');
  assert.match(renderer, /onResize: \(\) => \{\s*if \(!bar\.classList\.contains\('composer-is-collapsed'\) && !bar\.classList\.contains\('geometry-locked'\)\) lockFloatingInputBarGeometry\(bar\);/);
});

test('原有行为不变：群聊 / 助理 / 写作的高度 0 与悬浮按钮、收起偏好与挂载方式', () => {
  assert.match(css, /#mr-input-row\.composer-is-collapsed,\s*:root body \.ap-composer\.composer-is-collapsed,\s*:root body \.wb-basket\.composer-is-collapsed \{[^}]*height: 0 !important;/);
  assert.match(css, /\.wb-basket > \.composer-expand \{ position: absolute; bottom: 10px; right: 14px; z-index: 75; \}/);
  assert.match(css, /\.composer-expand\[hidden\] \{ display: none; \}/);
  assert.match(read('renderer/composer-collapse.js'), /host\.append\(expand\);/);
  assert.match(renderer, /mountComposerCollapse\(\{ document, window, host: bar, before: sendBtn/);
});
