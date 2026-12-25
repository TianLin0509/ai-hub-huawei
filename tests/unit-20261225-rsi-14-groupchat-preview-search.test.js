'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('R2-3：群聊顶栏精简为 4 高频键 + ⋯ 更多浮层 + ✕、预览双「路径」按钮消歧、会话筛选 0 计数隐藏与常驻口号收起', () => {
  const mrSrc = read('renderer/meeting-room.js');
  assert.match(mrSrc, /id="mr-btn-group-tools"[^>]*>搜索与进度</, '群聊工具重命名为直白的「搜索与进度」');
  assert.match(mrSrc, /id="mr-btn-more"/, '群聊顶栏提供「⋯」收纳低频操作');
  assert.match(mrSrc, /id = 'mr-gc-more-pop'/, '点击「⋯」打开低频视图与操作菜单');
  assert.match(mrSrc, /data-gc-more="files"><span>文件管理<\/span>/, '「⋯」内文件管理保持原名');
  assert.match(mrSrc, /data-gc-more="add"><span>\+ 成员<\/span>/, '「⋯」内添加成员保持「+ 成员」原名');
  assert.match(mrSrc, /aria-label="字号"><span>字号<\/span>/, '「⋯」内缩放保持「字号」直白名称');
  assert.match(mrSrc, /else if \(act === 'add'\) showAddSubMenu\(cur\.id, moreBtn\)/, '审查 P1-1 回归：「⋯ → 添加 AI 成员」锚定在可见的 ⋯ 按钮下方，不落去屏幕左上角 (0,4)');
  assert.match(mrSrc, /document\.getElementById\('mr-btn-more'\) \|\| btn/, '审查 P1-1 回归：直点隐藏的 #mr-btn-add-sub 时也自动借用 #mr-btn-more 锚点');
  assert.doesNotMatch(mrSrc, /title="Shrink UI"|title="Enlarge UI"/, '消除群聊顶栏遗留英文悬停提示');

  const html = read('renderer/index.html');
  assert.match(html, /id="preview-open-path"[\s\S]{0,400}?<span>跳文件<\/span>/, '预览打开路径按钮消歧为「跳文件」');
  assert.match(html, /id="preview-copy-path"[\s\S]{0,400}?<span>复制路径<\/span>/, '预览复制路径按钮明确为「复制路径」');

  const searchSrc = read('renderer/global-session-search.js');
  assert.match(searchSrc, /if \(provider !== 'all' && button\.dataset\.alwaysVisible !== '1'\)/, '所有非「全部」的模型筛选胶囊在 0 命中且未选中时自动隐藏');
  const searchCss = read('renderer/styles/global-session-search.css');
  assert.match(searchCss, /\.session-search-intro\s*\{display:none;/, '收起会话筛选顶部占屏口号横幅');
});
