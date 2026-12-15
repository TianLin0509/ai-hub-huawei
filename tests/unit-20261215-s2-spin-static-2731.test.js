'use strict';
// 侧栏行尾「在跑 / 唤醒中」小转圈（.s2-spin）也要静止：原来 1 秒一圈无限旋转，
// 侧栏重画时节点重建、动画从 0° 重来，看上去只在右半边转（#2731）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'renderer/styles/sidebar-static-status.css'), 'utf8');
const s2css = fs.readFileSync(path.join(root, 'renderer/styles/sidebar-s2.css'), 'utf8');

function blocksFor(source, sel) {
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[\\s,}])${esc}(?![\\w-])[^{]*\\{([^}]*)\\}`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(source))) out.push(m[2]);
  return out;
}

test('.s2-spin 在静态状态样式表里关掉动画', () => {
  assert.match(s2css, /\.s2-spin \{[^}]*animation: s2-spin[^}]*infinite/, '前提：sidebar-s2.css 里 .s2-spin 是无限旋转');
  const blocks = blocksFor(css, '.s2-spin');
  assert.ok(blocks.length > 0, 'sidebar-static-status.css 应覆盖 .s2-spin');
  assert.ok(blocks.some(b => /animation:\s*none !important/.test(b)), '.s2-spin 应 animation: none !important');
});

test('.s2-spin 静止后仍可见：淡环 + 中心实心点，不留一段停住的弧', () => {
  const body = blocksFor(css, '.s2-spin').join('\n');
  assert.match(body, /radial-gradient\(circle, currentColor/, '应有中心实心点');
  assert.match(body, /border-color:\s*color-mix\(in srgb, currentColor/, '整圈淡环（顶部弧与其余同色）');
  assert.doesNotMatch(body, /display:\s*none|visibility:\s*hidden|opacity:\s*0[;\s]/, '不能被隐藏');
});
