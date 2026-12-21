'use strict';

// 统一搜索：quick 只查本地三组；full 的慢源各自超时、逐组推送、可取消，失败只在本组给一句人话。
const assert = require('node:assert/strict');
const test = require('node:test');
const { createUnisearch, highlightRanges, clipAround, pptHits } = require('../core/unisearch');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function fakeService() {
  const calls = [];
  return {
    calls,
    search: async request => { calls.push(['search', request]); return { totalSessions: 1, results: [{ key: 'claude:x', title: '季度报告讨论', provider: 'claude', hubSessionId: 'h1', projectLabel: 'proj', lastConversationAt: 5, bestMatch: { scope: 'user', text: '帮我把季度报告改一下', eventId: 'e1', speaker: '我' } }] }; },
    filelib: async (op, request) => { calls.push([op, request]); return { total: 1, items: [{ path: 'D:\\Work\\季度报告.md', name: '季度报告.md', ts: 7, agentLabel: 'Claude Opus', sessionTitle: '季度报告讨论', sessionKey: 'claude:x' }], index: { state: 'ready', searchable: 1 } }; },
  };
}

const memos = [
  { id: 'm1', title: '交季度报告', raw: '周五前把季度报告发给主管', status: 'open', createdAt: 1, kind: 'todo' },
  { id: 'm2', title: '买菜', raw: '', status: 'open', createdAt: 2, kind: 'todo' },
  { id: 'm3', title: '季度报告旧稿', raw: '', status: 'dropped', createdAt: 3, kind: 'todo' },
];

test('顶栏只在一周检索已完成且为空时扩展，查全部结果不受一周限制', async () => {
  for (const response of [{ state: 'partial' }, { indexing: true, state: 'complete' }, { state: 'error' }, {}]) {
    const calls = [];
    const searchService = { search: async request => {
      calls.push(request.timeRange);
      return { results: [], totalSessions: 0, ...response };
    } };
    const uni = createUnisearch({ searchService });
    await uni.query({ q: '导出纪要', scope: 'quick' });
    assert.deepEqual(calls, ['7d']);
    await uni.query({ q: '导出纪要', scope: 'full' });
    assert.deepEqual(calls, ['7d', 'all']);
  }
});

test('quick：会话、文件、备忘三组一次返回，不碰慢源', async () => {
  const service = fakeService();
  let slowTouched = false;
  const uni = createUnisearch({ searchService: service, getMemos: () => memos, getMeetingStore: () => { slowTouched = true; return {}; }, getPpt: () => { slowTouched = true; return null; } });
  const result = await uni.query({ q: '季度报告', scope: 'quick', requestId: 'r1' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.groups.map(g => [g.source, g.status, g.items.length]), [['sessions', 'done', 1], ['files', 'done', 1], ['memos', 'done', 1]]);
  assert.equal(slowTouched, false);
  const session = result.groups[0].items[0];
  assert.equal(session.action.type, 'open-session');
  assert.equal(session.snippet.slice(session.highlights[0][0], session.highlights[0][1]), '季度报告');
  const file = result.groups[1].items[0];
  assert.equal(file.action.type, 'open-file');
  assert.equal(file.snippet.slice(file.highlights[0][0], file.highlights[0][1]), '季度报告');
  assert.equal(result.groups[2].items[0].action.payload.id, 'm1', '不做了的备忘不出现');
  assert.equal(service.calls.find(c => c[0] === 'list')[1].pageSize, 5);
  assert.equal(service.calls.find(c => c[0] === 'list')[1].includeFacets, false, '文件组用不上分面，不让后端算');
});

test('full：慢源先给 pending，随后逐组推送；超时与报错只影响本组', async () => {
  const pushed = [];
  const uni = createUnisearch({
    searchService: fakeService(), getMemos: () => null,
    getMeetingStore: () => ({}), searchMeetings: async () => ({ ok: true, total: 1, items: [{ meetingId: 'mt1', title: '周会', sourceType: 'summary', sourceLabel: '纪要', at: 9, snippet: '讨论季度报告', highlights: [{ start: 2, end: 6 }] }] }),
    getPpt: () => ({ sources: () => [{}], execute: async () => { await sleep(80); return {}; } }),
    getOutlook: () => ({ available: () => true, settings: () => ({ consent: true }), service: () => ({ search: async () => { throw new Error('Outlook 没有响应'); } }) }),
    timeouts: { ppt: 30 },
  });
  const result = await uni.query({ q: '季度报告', scope: 'full', requestId: 'r2' }, { push: payload => pushed.push(payload) });
  assert.deepEqual(result.groups.map(g => [g.source, g.status]), [['sessions', 'done'], ['files', 'done'], ['memos', 'unavailable'], ['meetings', 'pending'], ['ppt', 'pending'], ['outlook', 'pending']]);
  await sleep(150);
  const bySource = Object.fromEntries(pushed.map(p => [p.group.source, p.group]));
  assert.ok(pushed.every(p => p.requestId === 'r2'));
  assert.equal(bySource.meetings.status, 'done');
  assert.deepEqual(bySource.meetings.items[0].highlights, [[2, 6]]);
  assert.equal(bySource.ppt.status, 'timeout');
  assert.match(bySource.ppt.reason, /太久/);
  assert.equal(bySource.outlook.status, 'error');
  assert.equal(bySource.outlook.reason, 'Outlook 没有响应');
  assert.equal(uni.activeCount(), 0);
});

test('慢源不可用时直接在首个响应里说明原因，不推送', async () => {
  const pushed = [];
  const uni = createUnisearch({ searchService: fakeService(), getMemos: () => [], getMeetingStore: () => null, getPpt: () => ({ sources: () => [], execute: async () => ({}) }),
    getOutlook: () => ({ available: () => true, settings: () => ({ consent: false }) }) });
  const result = await uni.query({ q: 'abc', scope: 'full', requestId: 'r3' }, { push: p => pushed.push(p) });
  const slow = result.groups.filter(g => ['meetings', 'ppt', 'outlook'].includes(g.source));
  assert.deepEqual(slow.map(g => g.status), ['unavailable', 'unavailable', 'unavailable']);
  assert.ok(slow.every(g => g.reason));
  await sleep(20);
  assert.equal(pushed.length, 0);
});

test('取消：取消后慢源结果不再推送，Outlook 收到中止信号；同一窗口的新查询自动取消旧的', async () => {
  const pushed = [];
  let signalSeen = null;
  const outlook = { available: () => true, settings: () => ({ consent: true }), service: () => ({ search: (_args, opts) => { signalSeen = opts.signal; return new Promise(() => {}); } }) };
  const uni = createUnisearch({ searchService: fakeService(), getMemos: () => [], getMeetingStore: () => ({}), searchMeetings: async () => { await sleep(40); return { ok: true, items: [] }; }, getOutlook: () => outlook });
  await uni.query({ q: '季度', scope: 'full', requestId: 'old' }, { push: p => pushed.push(p), owner: 7 });
  await uni.query({ q: '季度报', scope: 'full', requestId: 'new' }, { push: p => pushed.push(p), owner: 7 });
  assert.equal(signalSeen.aborted, false, '新查询的信号');
  assert.deepEqual(uni.cancel('new'), { ok: true, cancelled: true });
  assert.equal(signalSeen.aborted, true);
  await sleep(80);
  assert.equal(pushed.length, 0, '两次查询都已取消，没有任何推送');
});

test('空查询与超长查询', async () => {
  const uni = createUnisearch({ searchService: fakeService() });
  assert.deepEqual((await uni.query({ q: '   ', scope: 'quick', requestId: 'e' })).groups, []);
  assert.equal((await uni.query({ q: 'x'.repeat(201), scope: 'quick', requestId: 'e' })).ok, false);
});

test('高亮下标、片段截取不拆代理对；PPT 结果不带缩略图', () => {
  assert.deepEqual(highlightRanges('Report report REPORT', ['report']), [[0, 6], [7, 13], [14, 20]]);
  assert.deepEqual(highlightRanges('abcabc', ['abc', 'bca']), [[0, 6]]);
  const long = '😀'.repeat(100) + '关键字' + '尾'.repeat(200);
  const clip = clipAround(long, ['关键字'], 60);
  assert.ok(clip.includes('关键字'));
  assert.ok(!/^…?[\uDC00-\uDFFF]/.test(clip));
  const hits = pptHits({ candidates: [{ id: 's:1:2', ref: { name: 'a.pptx', page: 2, path: 'D:\\a.pptx' }, snippet: '季度', thumbnail: 'D:\\thumb.png' }] }, ['季度']);
  assert.equal(JSON.stringify(hits).includes('thumb'), false);
  assert.equal(hits[0].action.type, 'open-ppt');
});

// P2-1（2026-12-12 审查修复）：等本地三组时被取消就不起慢源；PPT 子进程同一时刻只跑一个。
test('full：等本地三组期间被取消，会议纪要和 PPT 一个都不启动', async () => {
  const service = fakeService();
  const slowSearch = service.search;
  service.search = async request => { await sleep(40); return slowSearch(request); };
  let pptCalls = 0, meetingCalls = 0;
  const uni = createUnisearch({
    searchService: service, getMemos: () => null,
    getMeetingStore: () => ({}), searchMeetings: async () => { meetingCalls += 1; return { ok: true, total: 0, items: [] }; },
    getPpt: () => ({ sources: () => [{}], execute: async () => { pptCalls += 1; return {}; } }),
  });
  const pending = uni.query({ q: '季度报告', scope: 'full', requestId: 'c1' }, { push: () => {} });
  uni.cancel('c1');
  const result = await pending;
  assert.equal(result.cancelled, true);
  await sleep(30);
  assert.equal(pptCalls, 0);
  assert.equal(meetingCalls, 0);
  assert.equal(uni.activeCount(), 0);
});

test('full：PPT 检索串行——连按多次回车也只同时拉起一个 PPT 子进程；排队时被取消的不再启动', async () => {
  let running = 0, peak = 0, started = 0;
  const uni = createUnisearch({
    searchService: fakeService(), getMemos: () => null, getMeetingStore: () => null,
    getPpt: () => ({ sources: () => [{}], execute: async () => { started += 1; running += 1; peak = Math.max(peak, running); await sleep(40); running -= 1; return { candidates: [] }; } }),
    timeouts: { ppt: 1000 },
  });
  const pushed = [];
  await uni.query({ q: '季度报告', scope: 'full', requestId: 'p1' }, { owner: 1, push: g => pushed.push(g) });
  await uni.query({ q: '季度报告', scope: 'full', requestId: 'p2' }, { owner: 2, push: g => pushed.push(g) });
  await uni.query({ q: '季度报告', scope: 'full', requestId: 'p3' }, { owner: 3, push: g => pushed.push(g) });
  uni.cancel('p3');
  await sleep(200);
  assert.equal(peak, 1, '同一时刻只有一个 PPT 子进程');
  assert.equal(started, 2, '排队中被取消的第三单没有启动');
  assert.deepEqual(pushed.filter(p => p.group.source === 'ppt').map(p => p.requestId).sort(), ['p1', 'p2']);
});

test('P2-1：慢源判超时时底层跟着停——Outlook 与 PPT 都收到中止信号，PPT 排队中超时的不再启动', async () => {
  let outlookSignal = null;
  const pptSignals = [];
  let pptStarted = 0;
  const outlook = { available: () => true, settings: () => ({ consent: true }), service: () => ({ search: (_args, opts) => { outlookSignal = opts.signal; return new Promise(() => {}); } }) };
  const uni = createUnisearch({
    searchService: fakeService(), getMemos: () => null, getMeetingStore: () => null, getOutlook: () => outlook,
    getPpt: () => ({ sources: () => [{}], execute: (_op, _args, opts) => { pptStarted += 1; pptSignals.push(opts && opts.signal); return new Promise(() => {}); } }),
    timeouts: { ppt: 30, outlook: 30 },
  });
  const pushed = [];
  await uni.query({ q: '季度报告', scope: 'full', requestId: 't1' }, { owner: 1, push: g => pushed.push(g) });
  await uni.query({ q: '季度报告', scope: 'full', requestId: 't2' }, { owner: 2, push: g => pushed.push(g) });
  await sleep(120);
  assert.equal(outlookSignal && outlookSignal.aborted, true, 'Outlook 超时后中止信号已触发（会杀掉 PowerShell 并移出队列）');
  assert.equal(pptStarted, 1, '第二单在排队中已超时，不再启动');
  assert.equal(pptSignals[0] && pptSignals[0].aborted, true, 'PPT 超时后中止信号已触发（会结束检索子进程）');
  assert.deepEqual(pushed.filter(p => p.group.source === 'ppt').map(p => p.group.status), ['timeout', 'timeout']);
});
