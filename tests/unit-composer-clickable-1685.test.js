'use strict';
// Issue #1685（2026-12-11）：输入框下「工具 / 推理 / 文件夹」看不出能点，会话产物难找。
// 外壳的底排按钮原是无边框幽灵胶囊：改成细描边胶囊 + 悬停加深 + 手形；文件夹按钮旁加文字「产物」并写清悬停说明。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n');

test('文件夹按钮带文字「产物」，悬停说明讲清是会话产物所在的工作目录', () => {
  const src = read('renderer/renderer.js');
  const block = src.slice(src.indexOf('const composerFilesBtn = document.createElement'), src.indexOf("composerFilesBtn.addEventListener('click'"));
  assert.match(block, /<span class="composer-files-label">产物<\/span>/);
  assert.match(block, /composerFilesBtn\.title = cwd \? `产物：[^`]*\$\{cwd\}`/);
  assert.match(block, /aria-label', cwd \? '产物：/);
});

test('底排可点按钮有描边、悬停加深、手形；窄宽度时「产物」收成图标', () => {
  const shell = read('renderer/styles/hw-mid.css');
  // 外壳：幽灵胶囊加一圈细线（模型胶囊和只读的推理档除外），悬停换底色并加深描边
  assert.match(shell, /\.composer-chip:not\(\.composer-model\):not\(\.is-static\)[^{]*\{[^}]*border: 1px solid var\(--hw-line\)[^}]*cursor: pointer/);
  assert.match(shell, /\.composer-chip:not\(\.composer-model\):not\(\.is-static\):hover[^{]*\{[^}]*border-color: var\(--hw-line-strong/);
  assert.match(shell, /\.composer-session-actions \.composer-files-btn[^{]*\{[^}]*border: 1px solid var\(--hw-line\)/);
  const bar = read('renderer/styles/session-titlebar.css');
  assert.match(bar, /\.composer-session-actions \.composer-files-btn \{[^}]*width: auto/);
  assert.match(bar, /\.composer-session-actions\.is-compact \.composer-files-btn > span/);
});

test('复审小修：群聊展开态同样加深，禁用的「产物」悬停不变色，新文案有英文词条', () => {
  const shell = read('renderer/styles/hw-mid.css');
  assert.match(shell, /#meeting-room-panel \.mr-group-composer \.composer-chip\[aria-expanded="true"\]:not\(\.composer-model\)/);
  assert.match(shell, /\.composer-files-btn:not\(\.active\):not\(:disabled\):hover/);
  assert.match(read('renderer/styles/session-titlebar.css'), /\.composer-files-btn:not\(\.active\):not\(:disabled\):hover/);
  const en = JSON.parse(read('core/i18n/locales/en/frame.json'));
  assert.ok(en['产物'] && en['产物：打开这个会话的工作目录，查看 AI 生成的文档和文件 · {0}'] && en['产物：打开这个会话的工作目录，查看 AI 生成的文档和文件']);
});
