'use strict';
// 启动中心「AI 网页」F3、「恢复会话」F4（2026-12-10）：页面逻辑里的纯函数。界面与真实点击路径见 tests/e2e-launch-f34-cdp.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const { siteStatus, roundtablePlan, openedOk, SITE_ORDER, RT_SITES } = require('../renderer/launch-f3-web.js');
const { normalizeItems, filterItems, pageOf, highlight, relTime, PAGE_SIZE } = require('../renderer/launch-f4-resume.js');

test('F3：8 家官网、圆桌 6 家（不含智谱和 MiniMax）', () => {
  assert.deepEqual(SITE_ORDER, ['chatgpt', 'gemini', 'deepseek', 'kimi', 'qwen', 'doubao', 'glm', 'minimax']);
  assert.deepEqual(RT_SITES, ['deepseek', 'chatgpt', 'gemini', 'kimi', 'qwen', 'doubao']);
});

test('F3：已开 N 只数独立网页里醒着的，圆桌成员不算；出错优先于登录过', () => {
  const items = [
    { site: 'chatgpt', status: 'ready' }, { site: 'chatgpt', status: 'dormant' },
    { site: 'chatgpt', status: 'ready', roundtableId: 't1' }, { site: 'kimi', status: 'error', error: '网络断了' },
  ];
  assert.deepEqual(siteStatus(items, 'chatgpt', true), { open: 1, total: 2, login: 'ok', error: '' });
  assert.equal(siteStatus(items, 'kimi', true).login, 'bad');
  assert.equal(siteStatus(items, 'kimi', true).error, '网络断了');
  assert.equal(siteStatus(items, 'gemini', false).login, 'none');
  assert.equal(siteStatus([{ site: 'qwen', status: 'loading' }], 'qwen', true).login, 'run');
});

test('F3：网页圆桌至少 2 家，队长不在勾选里时退回 DeepSeek 或第一家，列出没登过的', () => {
  const used = new Set(['deepseek']);
  let plan = roundtablePlan(['chatgpt'], 'deepseek', used);
  assert.equal(plan.ok, false);
  assert.equal(plan.captain, 'chatgpt');
  plan = roundtablePlan(['kimi', 'deepseek', 'glm'], 'gemini', used);
  assert.deepEqual(plan.sites, ['deepseek', 'kimi']);
  assert.equal(plan.ok, true);
  assert.equal(plan.captain, 'deepseek');
  assert.deepEqual(plan.notLogged, ['kimi']);
  assert.equal(roundtablePlan(['kimi', 'qwen'], 'qwen', used).captain, 'qwen');
});

test('F4：两类记录合并按时间倒序，DeepSeek 目录的记录不当 Claude 恢复', () => {
  const items = normalizeItems({
    claude: [
      { sessionId: 'a', mtime: 10, firstUserMessage: '老的', cwd: 'D:\\A', model: 'claude-opus-5-5', turnCount: 3, path: 'C:\\u\\.claude\\projects\\x\\a.jsonl' },
      { sessionId: 'd', mtime: 99, path: 'C:\\u\\.claude-deepseek\\projects\\x\\d.jsonl' },
    ],
    codeagent: [{ sessionId: 'b', mtime: 20, firstUserMessage: '新的', cwd: 'D:\\B', model: 'GLM-5.2', turnCount: 0 }],
  });
  assert.deepEqual(items.map(i => i.key), ['codeagent:b', 'claude:a']);
  assert.equal(items[1].kind, 'claude-resume');
  assert.equal(items[1].model, 'opus-5-5');
  assert.equal(items[0].kind, 'codeagent-resume');
});

test('F4：按类型、搜索（不分大小写，含文件夹和模型）、文件夹、时间筛', () => {
  const now = new Date('2026-12-10T15:00:00').getTime();
  const items = normalizeItems({
    claude: [{ sessionId: 'a', mtime: now - 3600e3, firstUserMessage: 'SRS 对齐', cwd: 'D:\\AIWork\\six', model: 'claude-opus' }],
    codeagent: [
      { sessionId: 'b', mtime: now - 2 * 864e5, firstUserMessage: 'PPT 预览', cwd: 'D:\\AIWork\\ppt', model: 'GLM' },
      { sessionId: 'c', mtime: now - 10 * 864e5, firstUserMessage: '旧任务', cwd: 'd:\\aiwork\\six', model: 'MiniMax' },
    ],
  });
  assert.equal(filterItems(items, { kind: 'codeagent-resume', now }).length, 2);
  assert.deepEqual(filterItems(items, { query: 'srs', now }).map(i => i.key), ['claude:a']);
  assert.deepEqual(filterItems(items, { query: 'glm', now }).map(i => i.key), ['codeagent:b']);
  assert.deepEqual(filterItems(items, { folder: 'D:\\AIWork\\six', now }).map(i => i.key), ['claude:a', 'codeagent:c']);
  assert.deepEqual(filterItems(items, { range: 'today', now }).map(i => i.key), ['claude:a']);
  assert.equal(filterItems(items, { range: '3d', now }).length, 2);
  assert.equal(filterItems(items, { range: '7d', now }).length, 2);
});

test('F4：每页 6 条，页码越界收回', () => {
  assert.equal(PAGE_SIZE, 6);
  const list = Array.from({ length: 14 }, (_, i) => i);
  assert.deepEqual(pageOf(list, 1), { pages: 3, page: 1, rows: [0, 1, 2, 3, 4, 5] });
  assert.deepEqual(pageOf(list, 9).rows, [12, 13]);
  assert.equal(pageOf([], 3).page, 1);
});

test('F4：命中高亮不区分大小写，且先转义', () => {
  assert.equal(highlight('SRS <b> srs', 'srs'), '<mark>SRS</mark> &lt;b&gt; <mark>srs</mark>');
  assert.equal(highlight('a&b', ''), 'a&amp;b');
});

test('F4：相对时间', () => {
  const now = 1_000_000_000_000;
  assert.equal(relTime(now - 10e3, now), '刚刚');
  assert.equal(relTime(now - 12 * 60e3, now), '12 分钟前');
  assert.equal(relTime(now - 3 * 3600e3, now), '3 小时前');
  assert.equal(relTime(now - 2 * 864e5, now), '2 天前');
});

test('F4：同一会话多份副本按 来源:会话号 去重，留最新（一样新取大的），键盘上下不会原地打转', () => {
  const items = normalizeItems({
    claude: [
      { sessionId: 's1', mtime: 10, size: 100, firstUserMessage: '旧桶' },
      { sessionId: 's1', mtime: 30, size: 50, firstUserMessage: '新桶' },
      { sessionId: 's2', mtime: 20, size: 10, firstUserMessage: '小' },
      { sessionId: 's2', mtime: 20, size: 90, firstUserMessage: '大' },
    ],
    codeagent: [{ sessionId: 's1', mtime: 5 }],
  });
  assert.deepEqual(items.map(i => i.key), ['claude:s1', 'claude:s2', 'codeagent:s1']);
  assert.equal(new Set(items.map(i => i.key)).size, items.length);
  assert.equal(items[0].title, '新桶');
  assert.equal(items[1].title, '大');
});

test('F3：只有真正加载好的网页才算登录过；加载中、出错、人机验证都不算', () => {
  assert.equal(openedOk({ status: 'ready' }), true);
  assert.equal(openedOk({ status: 'running' }), true);
  assert.equal(openedOk({ status: 'loading' }), false);
  assert.equal(openedOk({ status: 'error', error: '断网' }), false);
  assert.equal(openedOk({ status: 'ready', verificationRequired: true }), false);
  assert.equal(openedOk({ status: 'dormant' }), false);
  // 加载中优先显示「加载中」，不是「没登过」
  assert.equal(siteStatus([{ site: 'kimi', status: 'loading' }], 'kimi', false).login, 'run');
});
