'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function overrides(name) {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', name), 'utf8');
  const start = css.lastIndexOf(":root:is([data-theme='dark'], [data-theme='frost'])");
  assert.ok(start >= 0, name + ' 缺少两套深色主题的样式');
  return css.slice(start);
}

test('新建会话、群聊、网页和恢复会话的按钮文字随强调底色切换', () => {
  const css = overrides('launch-center.css');
  assert.match(css, /#new-session-menu, #meeting-create-modal\)\s*\{\s*--fg-inverse:\s*var\(--brand-ink\)/);
});

test('登录面板的浅色按钮与底栏使用当前主题底色', () => {
  const css = overrides('styles/w3-login.css');
  assert.match(css, /\.w3-bottom[^{}]*\.w3-btn\.sec[^{}]*\{ background: var\(--hw-surface-2\)/);
});

test('文件类型标识和输入提示在深色底上保留可读亮度', () => {
  assert.match(overrides('styles/file-library.css'), /\.fl-facet\.is-zero \.fl-badge \{ opacity: 1/);
  assert.match(overrides('styles/hw-tokens.css'), /::placeholder \{ color: var\(--fg-muted\)/);
});