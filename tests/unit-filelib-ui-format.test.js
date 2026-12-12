'use strict';
// 文件库 + 统一搜索（2026-12-11）纯函数：时间分组、类型、大小、高亮、状态文案、分页。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const F = require(path.join(__dirname, '..', 'renderer', 'filelib-format.js'));

// 固定「现在」= 2026-12-10（周四）15:00 本地时间。本周一 = 12-07。
const NOW = new Date(2026, 11, 10, 15, 0, 0).getTime();
const at = (m, d, h = 10, min = 0, y = 2026) => new Date(y, m - 1, d, h, min).getTime();

test('时间分组：今天 / 昨天 / 本周 / 更早，边界按本地零点与周一', () => {
  assert.equal(F.dayBucket(at(12, 10, 0, 0), NOW), 'today');
  assert.equal(F.dayBucket(at(12, 10, 14, 59), NOW), 'today');
  assert.equal(F.dayBucket(at(12, 9, 23, 59), NOW), 'yesterday');
  assert.equal(F.dayBucket(at(12, 9, 0, 0), NOW), 'yesterday');
  assert.equal(F.dayBucket(at(12, 8, 23, 0), NOW), 'week');
  assert.equal(F.dayBucket(at(12, 7, 0, 0), NOW), 'week', '周一零点算本周');
  assert.equal(F.dayBucket(at(12, 6, 23, 59), NOW), 'earlier', '上周日算更早');
  assert.equal(F.dayBucket(0, NOW), 'earlier');
  assert.equal(F.dayBucket(undefined, NOW), 'earlier');
});

test('周一看周日的文件仍叫「昨天」', () => {
  const monday = new Date(2026, 11, 7, 9, 0).getTime();
  assert.equal(F.dayBucket(at(12, 6, 20), monday), 'yesterday');
  assert.equal(F.dayBucket(at(12, 5, 20), monday), 'earlier');
});

test('groupByDay：保持后端顺序，只在分组切换处断开；今天、昨天带日期副标题', () => {
  const items = [at(12, 10, 14), at(12, 10, 9), at(12, 9, 18), at(12, 8, 8), at(12, 1, 8), at(11, 20, 8)].map((ts, i) => ({ path: `f${i}`, ts }));
  const g = F.groupByDay(items, NOW);
  assert.deepEqual(g.map(x => x.key), ['today', 'yesterday', 'week', 'earlier']);
  assert.deepEqual(g.map(x => x.label), ['今天', '昨天', '本周', '更早']);
  assert.deepEqual(g.map(x => x.items.length), [2, 1, 1, 2]);
  assert.equal(g[0].sub, '12 月 10 日 周四');
  assert.equal(g[1].sub, '12 月 9 日 周三');
  assert.equal(g[2].sub, '');
  assert.deepEqual(F.groupByDay(null, NOW), []);
});

test('列表时间与详情时间', () => {
  assert.equal(F.timeText(at(12, 10, 9, 5), NOW), '09:05');
  assert.equal(F.timeText(at(12, 9, 22, 10), NOW), '昨天 22:10');
  assert.equal(F.timeText(at(12, 8, 22, 10), NOW), '周二 22:10');
  assert.equal(F.timeText(at(12, 3, 22, 10), NOW), '12/3');
  assert.equal(F.timeText(at(12, 3, 22, 10, 2025), NOW), '2025/12/3');
  assert.equal(F.timeText(0, NOW), '');
  assert.equal(F.whenText(at(12, 10, 14, 32), NOW), '今天 14:32');
  assert.equal(F.whenText(at(12, 3, 10, 5), NOW), '12 月 3 日 10:05');
});

test('类型：后端给的 kind 优先，否则按扩展名；未知归「其他」', () => {
  assert.equal(F.kindOf({ kind: 'slide', path: 'a.txt' }), 'slide');
  assert.equal(F.kindOf({ kind: 'all', path: 'a.xlsx' }), 'sheet', 'all 不是具体类型');
  assert.equal(F.kindOf({ path: 'D:\\x\\报告.DOCX' }), 'doc');
  assert.equal(F.kindOf({ ext: '.csv' }), 'sheet');
  assert.equal(F.kindOf({ name: 'run.py' }), 'code');
  assert.equal(F.kindOf({ path: 'a.html' }), 'web');
  assert.equal(F.kindOf({ path: 'b.png' }), 'image');
  assert.equal(F.kindOf({ path: 'c.diff' }), 'other');
  assert.equal(F.kindOf({ path: 'noext' }), 'other');
  assert.equal(F.kindOf(null), 'other');
  assert.deepEqual(F.KINDS.map(k => k.key), ['all', 'sheet', 'doc', 'slide', 'code', 'web', 'image', 'other'], '与契约的 kind 枚举一致');
});

test('图标短字：X / W / P / Py，图片「图」，其余取扩展名前 3 个字母', () => {
  assert.equal(F.badgeOf({ path: 'a.xlsx' }), 'X');
  assert.equal(F.badgeOf({ path: 'a.docx' }), 'W');
  assert.equal(F.badgeOf({ path: 'a.pptx' }), 'P');
  assert.equal(F.badgeOf({ path: 'a.py' }), 'Py');
  assert.equal(F.badgeOf({ path: 'a.png' }), '图');
  assert.equal(F.badgeOf({ path: 'a.yaml' }), 'YAM');
  assert.equal(F.badgeOf({ path: 'a' }), '·');
});

test('大小：B / KB / MB / GB，缺值或非法给空串', () => {
  assert.equal(F.sizeText(0), '0 B');
  assert.equal(F.sizeText(1023), '1023 B');
  assert.equal(F.sizeText(1024), '1 KB');
  assert.equal(F.sizeText(88064), '86 KB');
  assert.equal(F.sizeText(4404019), '4.2 MB');
  assert.equal(F.sizeText(3 * 1073741824), '3.0 GB');
  assert.equal(F.sizeText(null), '');
  assert.equal(F.sizeText(undefined), '');
  assert.equal(F.sizeText(-1), '');
  assert.equal(F.sizeText('abc'), '');
});

test('高亮：越界、重叠、倒序先规整；HTML 转义', () => {
  assert.deepEqual(F.normalizeRanges([[5, 9], [0, 2], [1, 3], [8, 50], [-4, 0], ['x', 2]], 10), [[0, 3], [5, 10]]);
  assert.equal(F.markHtml('SRS 对齐<b>', [[0, 3], [4, 6]]), '<mark>SRS</mark> <mark>对齐</mark>&lt;b&gt;');
  assert.equal(F.markHtml('abc', []), 'abc');
  assert.equal(F.markHtml('', [[0, 1]]), '');
  assert.deepEqual(F.localRanges('SRS 调度 srs', 'srs'), [[0, 3], [7, 10]]);
  assert.deepEqual(F.localRanges('考勤页', '考勤 页'), [[0, 3]]);
});

test('索引状态一句话：建立中给百分比和「已可搜 N 个」', () => {
  assert.deepEqual(F.indexInfo({ state: 'building', done: 63, total: 100, searchable: 9412 }), { state: 'building', pct: 63, searchable: 9412, text: '索引建立中 63% · 已可搜 9,412 个' });
  assert.equal(F.indexInfo({ state: 'building', done: 0, total: 0, searchable: 0 }).text, '索引建立中 · 已可搜 0 个');
  assert.equal(F.indexInfo({ state: 'ready', searchable: 14206 }).text, '索引就绪 · 14,206 个');
  assert.equal(F.indexInfo({ state: 'error' }).state, 'error');
  assert.equal(F.indexInfo(null).state, 'unknown');
});

test('慢源状态：pending 显示「搜索中·已用 X 秒」，timeout / error 写原因', () => {
  assert.equal(F.groupStatusText({ status: 'pending' }, 7400), '搜索中·已用 7 秒');
  assert.equal(F.groupStatusText({ status: 'pending', elapsedMs: 2100 }), '搜索中·已用 2 秒');
  assert.equal(F.groupStatusText({ status: 'timeout' }), '超时没有返回');
  assert.equal(F.groupStatusText({ status: 'timeout', reason: 'Outlook 25 秒没回' }), '超时：Outlook 25 秒没回');
  assert.equal(F.groupStatusText({ status: 'error', reason: 'PPT Doctor 没有响应' }), '没搜成：PPT Doctor 没有响应');
  assert.equal(F.groupStatusText({ status: 'unavailable' }), '本机没有这个来源');
  assert.equal(F.groupStatusText({ status: 'done', total: 1234 }), '1,234 条');
});

test('IPC 错误翻成人话：后端没有这项服务、超时', () => {
  const missing = new Error("Error invoking remote method 'filelib:list': Error: No handler registered for 'filelib:list'");
  assert.equal(F.isMissingHandler(missing), true);
  assert.equal(F.reasonText(missing), '这个版本的搜索服务还没就绪');
  assert.equal(F.reasonText(new Error('timeout')), '等太久没有返回');
  assert.equal(F.reasonText(new Error("Error invoking remote method 'x': Error: 磁盘满了")), '磁盘满了');
  assert.equal(F.reasonText(''), '原因未知');
});

test('分页：「第 1–10 个，共 28 个」，页码越界夹回；页码条最多 5 个', () => {
  assert.equal(F.pageInfo(1, 10, 28).text, '第 1–10 个，共 28 个');
  assert.deepEqual(F.pageInfo(9, 10, 28), { page: 3, pages: 3, from: 21, to: 28, text: '第 21–28 个，共 28 个' });
  assert.equal(F.pageInfo(1, 10, 0).text, '共 0 个');
  assert.deepEqual(F.pageButtons(1, 3), [1, 2, 3]);
  assert.deepEqual(F.pageButtons(6, 12), [4, 5, 6, 7, 8]);
  assert.deepEqual(F.pageButtons(12, 12), [8, 9, 10, 11, 12]);
});

test('来源顺序与契约一致；功能组在最前；会话圆点颜色只用设计变量且稳定', () => {
  assert.deepEqual([...F.SOURCE_KEYS].sort(), ['feature', 'files', 'meetings', 'memos', 'outlook', 'ppt', 'sessions']);
  assert.equal(F.SOURCE_KEYS[0], 'feature');
  assert.deepEqual(F.SOURCES.filter(s => s.quick).map(s => s.key), ['feature', 'sessions', 'files', 'memos']);
  assert.match(F.dotColor('hub:abc'), /^var\(--hw-/);
  assert.equal(F.dotColor('hub:abc'), F.dotColor('hub:abc'));
  assert.equal(F.withinDays(NOW - 6 * 86400000, 7, NOW), true);
  assert.equal(F.withinDays(NOW - 8 * 86400000, 7, NOW), false);
  assert.equal(F.withinDays(0, 0, NOW), true);
  assert.equal(F.dirOf('D:\\a\\b\\c.md'), 'D:\\a\\b');
  assert.equal(F.nameOf('D:/a/b/c.md'), 'c.md');
});

test('P2-5：网络共享和设备路径不预览（不碰文件系统）', async () => {
  const { peekFile } = require(path.join(__dirname, '..', 'renderer', 'filelib-preview.js'));
  let touched = 0;
  const fs = { promises: { open: async () => { touched += 1; throw new Error('不该打开'); } } };
  const url = { pathToFileURL: () => { touched += 1; return { href: 'file:///x' }; } };
  for (const p of [String.raw`\\evil-host\share\a.md`, '//evil-host/share/b.csv', String.raw`\\evil-host\share\c.png`, String.raw`\\?\C:\x.txt`]) {
    assert.equal((await peekFile({ path: p, name: p.split(/[\/]/).pop() }, { fs, url })).type, 'none', p);
  }
  assert.equal(touched, 0);
});
