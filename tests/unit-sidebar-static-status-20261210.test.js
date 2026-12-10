'use strict';
// 包5#2（按需降开销 2026-12-10）：侧栏运行中、等你、唤醒中不再用无限循环动画，改静态颜色 + 形状。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'renderer/index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'renderer/styles/sidebar-static-status.css'), 'utf8');

test('静态状态样式表在所有侧栏样式表之后加载（后者的 animation 声明被覆盖）', () => {
  const at = html.indexOf('styles/sidebar-static-status.css');
  assert.ok(at > 0);
  for (const sheet of ['styles/sidebar-v3.css', 'styles/sidebar-s2.css']) {
    const pos = html.indexOf(sheet);
    if (pos >= 0) assert.ok(pos < at, `${sheet} 应在静态样式表之前`);
  }
  // one-screen.css 按一屏规则必须最后加载（tests/unit-one-screen-layout.test.js）；它排在静态样式表之后，
  // 所以它不能给侧栏状态标记写动画，否则会把静态样式盖回去。
  const oneScreen = fs.readFileSync(path.join(root, 'renderer/styles/one-screen.css'), 'utf8');
  assert.doesNotMatch(oneScreen, /animation/, 'one-screen.css 不应声明动画（会盖掉侧栏静态状态）');
});

test('侧栏各种运行中标记：动画关掉，在跑有静态光圈或带实心点的图标', () => {
  for (const sel of [
    '.s2-st[data-s2="work"]', '.s2-st[data-s2="wake"]', '.sl-time.sl-state .sl-state-dot',
    '.sl-dot.run', '.sl-dot.start', '.sl-dot.wait', '.sl-ring-dot.run', '.sl-group-icon.run', '.session-status.running',
  ]) {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(css, new RegExp(`${esc}[^{]*\\{[^}]*animation: none !important`), `${sel} 应关掉动画`);
  }
  assert.match(css, /\.sl-state-dot \{[^}]*box-shadow:/);
  assert.match(css, /\.sl-dot\.start \{[^}]*box-shadow:/);
  // S2 在跑图标中间多一颗实心点，静止时和「空闲」空心圆环一眼分得开
  assert.match(css, /data-s2="work"\] \{\s*-webkit-mask-image:[^;]*circle cx='7' cy='7' r='2\.4'/);
});
