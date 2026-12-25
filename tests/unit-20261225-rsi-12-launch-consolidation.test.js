'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('R2-1a：新建会话高频三项（模型 / 思考深度 / 工作目录）默认外置，单层「更多设置」折叠且支持 classic 一键回退', () => {
  const adv = require('../renderer/launch-f1-advanced.js');
  assert.deepEqual([...adv.KEY_ROWS], ['model', 'effort', 'dir']);
  assert.ok(!adv.ADV_ROWS.includes('effort'), '思考深度已外置，不再留在默认折叠列表里');
  assert.ok(adv.ADV_ROWS.includes('account'), '账号与归属已并入单层折叠');

  const f1Src = read('renderer/launch-f1.js');
  assert.match(f1Src, /lc-f1-model-search-input/, '统一模型下拉内置即时搜索过滤框');
  assert.match(f1Src, /\+ 添加或管理 API 来源（部门 Key \/ 自建服务）›/, '统一模型下拉底部保留就地管理 API 来源入口');
  assert.match(f1Src, /toToken\.hidden = !classic;/, '右上角会关掉弹窗的「管理 Token ›」默认收口隐藏');
  assert.match(f1Src, /sourceButton\.hidden = !classic/, '模型行重复的「更多选择」默认收口隐藏');
  assert.match(f1Src, /moreButton\.hidden = !classic/, '底部第二套「⚙ 更多设置 ▾」默认收口隐藏');
});

test('R2-1b：恢复会话页零英文工程黑话（无 PTY picker / Codex rollout / cwd / provider 元数据）', () => {
  const html = read('renderer/index.html');
  const start = html.indexOf('id="launch-center-resume-panel"');
  const end = html.indexOf('</section>', start);
  assert.ok(start > 0 && end > start, '找到恢复历史会话面板');
  const resumeHtml = html.slice(start, end);
  assert.doesNotMatch(resumeHtml, /PTY picker|Codex rollout|\bcwd\b|provider 元数据|选择提供方/);
  assert.match(resumeHtml, /终端内列表选择/);
  assert.match(resumeHtml, /恢复后自动保留原会话的模型、工作文件夹与接入来源/);
});
