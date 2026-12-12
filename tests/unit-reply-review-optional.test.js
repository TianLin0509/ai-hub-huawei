'use strict';
// 「等你回复」的 AI 复核改成可选增强（2026-12-11 少打扰第二步）：
// 只走本机公司模型接口；没有接口或没调通就跳过这一轮、按规则判断，不拉起助理会话；设置里可关（关掉只停定时那几轮，「立即复核」照常、已有结论照用）；
// 规则很有把握已说完的不送，上一轮看过且之后没有新消息的会话沿用结论、不重复送。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const D = require('../core/company-assistant/data');
const RR = require('../core/company-assistant/reply-review');
const B = require('../core/company-assistant/brief');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { NoticeBus } = require('../core/company-assistant/notice-bus');

const NOW = Date.parse('2026-11-16T10:00:00+08:00');
const MIN = 60000;
function snap(convs) {
  const conversations = [], messages = {};
  for (const [id, group, rows] of convs) {
    conversations.push({ id, name: id, group });
    messages[id] = rows.map(([who, text, agoMin, extra = {}], i) => ({ sourceId: `msg:${id}:k${i}`, conv: id, convName: id, group, key: `k${i}`, at: NOW - agoMin * MIN,
      sender: who === '我' ? '我' : who, account: who, mine: who === '我', atMe: false, atAll: false, text, preview: text, ...extra }));
  }
  return { day: D.dayKey(NOW), at: NOW, login: { ok: true, uid: 'me' }, meetings: [], calendar: [], mails: [], conversations, messages };
}
const BASE = [
  ['ask', false, [['甲', '材料能帮我看一下吗', 300]]],
  ['info', false, [['丙', '下午会挪到 4 点了', 300]]],
  ['ack', false, [['我', '发你了', 400], ['乙', '好的', 300]]],
  ['gack', true, [['我', '发群里了', 400], ['戊', '@张三 收到', 300, { atMe: true }]]],
  ['gask', true, [['己', '@张三 这个你看下', 300, { atMe: true }]]],
];
// 假的模型接口：记下每次收到的提问，给提问里出现的每个会话都判 reply
function fakeRuntime({ mode = 'interface', fail = null, source = mode === 'interface' ? 'company' : '' } = {}) {
  const calls = [], notes = [];
  return { calls, notes, noteFallback: n => notes.push(n), noteDowngrade: (...a) => notes.push(a),
    resolveRuntime: () => ({ mode, source, chain: mode === 'interface' ? ['print'] : [] }),
    runInterface: async ({ messages }) => {
      const text = messages[0].content; calls.push(text);
      if (fail) return { ok: false, failure: { kind: fail, fallback: true, message: fail } };
      const ids = [...text.matchAll(/^## (c\d+)/gm)].map(m => m[1]);
      return { ok: true, text: '```json\n' + JSON.stringify({ items: ids.map(c => ({ c, verdict: 'reply', reason: '在等我' })) }) + '\n```' };
    } };
}
function assistant(t, runtime) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-review-opt-'));
  const a = new CompanyAssistant({ dataDir: root, noTools: true, noTimer: true, now: () => NOW, bus: new NoticeBus({ now: () => NOW }), getSession: () => null, resolveCli: () => null, runtime });
  a.cli = () => null;
  t.after(() => { try { a.close?.(); } catch { /* 已关 */ } fs.rmSync(root, { recursive: true, force: true }); });
  a.setSettings({ workdays: [0, 1, 2, 3, 4, 5, 6], myName: '张三' });
  const put = s => a.write(`raw-${D.dayKey(NOW)}.json`, s);
  return { a, put };
}
const settle = () => new Promise(r => setTimeout(r, 30));
const sections = text => [...text.matchAll(/^## (c\d+)｜(?:私聊|群)「([^」]+)」/gm)].map(m => m[2]).sort();

test('候选：规则很有把握已说完的（收尾话、群里 @我 说收到）不送给 AI；问句、陈述、点名的请求照送', () => {
  const s = snap(BASE);
  const cands = RR.candidates(s, { now: NOW, myName: '张三', settings: { myName: '张三' } });
  assert.deepEqual(cands.map(x => x.conv).sort(), ['ask', 'gask', 'info']);
});

test('沿用结论：上一轮看过、锚没变的不再送；有新消息的才送；没有上一轮时全部送', () => {
  const cands = [{ conv: 'a', lastKey: 'k1' }, { conv: 'b', lastKey: 'k2' }, { conv: 'c', lastKey: 'k9' }];
  const review = { items: { a: { lastKey: 'k1', verdict: 'reply' }, b: { lastKey: 'k1', verdict: 'no' }, z: { lastKey: 'k0', verdict: 'no' } } };
  const r = RR.splitCarried(cands, review);
  assert.deepEqual(r.fresh.map(x => x.conv), ['b', 'c']);
  assert.deepEqual(r.carried, { a: { lastKey: 'k1', verdict: 'reply' } });
  assert.equal(RR.splitCarried(cands, null).fresh.length, 3);
});

test('只送有变化的：第二个时段没有新消息就不调接口；来了新消息只送那一个会话；本人点立即复核全部重看', async t => {
  const rt = fakeRuntime(), f = assistant(t, rt);
  f.put(snap(BASE));
  assert.equal(f.a.startReplyReview('2026-11-16@540').count, 3);
  await settle();
  assert.equal(rt.calls.length, 1); assert.deepEqual(sections(rt.calls[0]), ['ask', 'gask', 'info']);
  assert.deepEqual(Object.keys(f.a.state().replyReview.items).sort(), ['ask', 'gask', 'info']);
  // 下一个时段，什么都没变：不调接口，结论原样留着
  assert.deepEqual(f.a.startReplyReview('2026-11-16@780'), { started: true, count: 0 });
  await settle();
  assert.equal(rt.calls.length, 1);
  assert.deepEqual(Object.keys(f.a.state().replyReview.items).sort(), ['ask', 'gask', 'info']);
  // info 会话来了新消息：只送它；另外两个沿用
  const next = snap(BASE);
  next.messages.info.push({ ...next.messages.info[0], key: 'k1', sourceId: 'msg:info:k1', text: '会议室也换了', at: NOW - 40 * MIN });
  f.put(next);
  assert.equal(f.a.startReplyReview('2026-11-16@1140').count, 1);
  await settle();
  assert.equal(rt.calls.length, 2); assert.deepEqual(sections(rt.calls[1]), ['info']);
  const items = f.a.state().replyReview.items;
  assert.deepEqual(Object.keys(items).sort(), ['ask', 'gask', 'info']); assert.equal(items.info.lastKey, 'k1');
  // 本人点「立即复核」：全部重看
  assert.equal(f.a.startReplyReview('manual').count, 3);
  await settle();
  assert.equal(rt.calls.length, 3); assert.deepEqual(sections(rt.calls[2]), ['ask', 'gask', 'info']);
});

test('没有可用的模型接口：跳过这一轮，记「跳过」不记错误，不排进助理会话；状态里看得出是按规则判断', async t => {
  const rt = fakeRuntime({ mode: 'print' }), f = assistant(t, rt);
  f.put(snap(BASE));
  assert.equal(f.a.startReplyReview('2026-11-16@540').started, true);
  await settle();
  assert.equal(rt.calls.length, 0, '没有调接口');
  const st = f.a.state();
  assert.equal(st.replyReviewError, ''); assert.equal(st.replyReviewSkip.slot, '2026-11-16@540'); assert.match(st.replyReviewSkip.reason, /没有可用的模型接口/);
  assert.equal(f.a.lanes.brief.queue.filter(j => j && j.type === 'reply-review').length, 0, '没有排进简报通道');
  assert.equal(f.a.lanes.brief.job, null);
  const status = f.a.replyReviewStatus();
  assert.equal(status.enabled, true); assert.equal(status.skipped.slot, '2026-11-16@540'); assert.equal(status.error, '');
  // 规则照常：该回的还是该回
  assert.equal(D.awaiting(snap(BASE), f.a.judgeSettings(), { now: NOW }).find(x => x.conv === 'ask').level, 'strong');
});

test('接口没调通：同样跳过并写明原因；之后接口好了、复核成功，就清掉「跳过」', async t => {
  const bad = fakeRuntime({ fail: 'timeout' }), f = assistant(t, bad);
  f.put(snap(BASE));
  f.a.startReplyReview('2026-11-16@540'); await settle();
  assert.equal(bad.calls.length, 1);
  assert.match(f.a.state().replyReviewSkip.reason, /timeout|超时/); assert.equal(f.a.state().replyReviewError, '');
  assert.equal(bad.notes.length, 0, '后台的可选增强没调通：不弹「已改用」提示条、不记降级');
  const good = fakeRuntime(); f.a.deps.runtime = good;
  f.a.startReplyReview('2026-11-16@780'); await settle();
  assert.equal(good.calls.length, 1);
  assert.equal(f.a.state().replyReviewSkip, null); assert.equal(f.a.replyReviewStatus().skipped, null);
  assert.equal(Object.keys(f.a.state().replyReview.items).length, 3);
});

test('设置里关掉 AI 复核：只是不再定时跑；本人点「立即复核」照常跑，已有的 AI 结论照常参与判断', async t => {
  const rt = fakeRuntime(), f = assistant(t, rt);
  f.put(snap(BASE));
  // 先留一份 AI 结论：把陈述句判成了该回
  f.a.saveState({ replyReview: { at: NOW - 60 * MIN, slot: 'x', items: { info: { lastKey: 'k0', verdict: 'reply', reason: '要我确认' } } } });
  const info = () => D.awaiting(snap(BASE), f.a.judgeSettings(), { now: NOW }).find(x => x.conv === 'info').level;
  assert.equal(info(), 'strong');
  f.a.setSettings({ aiReview: false });
  assert.equal(f.a.settings().aiReview, false);
  assert.equal(f.a.maybeReviewReplies(NOW), false, '定时的不跑');
  await settle();
  assert.equal(rt.calls.length, 0);
  const status = f.a.replyReviewStatus();
  assert.equal(status.enabled, false); assert.equal(status.next, null, '关着时不显示下一次复核时间');
  assert.equal(info(), 'strong', '关掉不屏蔽已有的 AI 结论');
  const r = f.a.startReplyReview('manual');
  assert.equal(r.started, true, '本人点的照常跑'); assert.equal(r.count, 3);
  await settle();
  assert.equal(rt.calls.length, 1, '只走接口');
  assert.deepEqual(Object.keys(f.a.state().replyReview.items).sort(), ['ask', 'gask', 'info']);
  // 再打开：界面传 'on' / 'off' 字符串也认
  f.a.setSettings({ aiReview: 'on' }); assert.equal(f.a.settings().aiReview, true); assert.ok(f.a.replyReviewStatus().next);
  f.a.setSettings({ aiReview: 'off' }); assert.equal(f.a.settings().aiReview, false);
});

test('带半句的收尾（把握不大）照样送给 AI 看一眼；整句都是收尾词的不送', () => {
  const s = snap([['tail', false, [['我', '发你了', 400], ['乙', '好的，我知道了', 300]]], ['pure', false, [['我', '发你了', 400], ['丙', '好的', 300]]]]);
  assert.deepEqual(RR.candidates(s, { now: NOW, myName: '张三', settings: { myName: '张三' } }).map(x => x.conv), ['tail']);
});

test('只走接口：有模型来源就用接口，不看「功能使用的 Agent」里助理这一行选的是卡片还是终端', async t => {
  const rt = fakeRuntime({ mode: 'card', source: 'company' }), f = assistant(t, rt);
  f.put(snap(BASE));
  f.a.startReplyReview('2026-11-16@540'); await settle();
  assert.equal(rt.calls.length, 1, '走了接口');
  assert.equal(f.a.state().replyReviewSkip || null, null);
  assert.equal(Object.keys(f.a.state().replyReview.items).length, 3);
});

test('跳过之后真出错（登录失效）：清掉跳过记号，状态里是这次的错误', async t => {
  const bad = fakeRuntime({ fail: 'timeout' }), f = assistant(t, bad);
  f.put(snap(BASE));
  f.a.startReplyReview('2026-11-16@540'); await settle();
  assert.ok(f.a.state().replyReviewSkip);
  f.a.deps.runtime = fakeRuntime({ fail: 'auth' });
  f.a.startReplyReview('2026-11-16@780'); await settle();
  const status = f.a.replyReviewStatus();
  assert.equal(status.skipped, null); assert.match(status.error, /登录|密钥/);
});

// ---- 复审第二轮回执（2026-12-11 晚）----
test('本人点立即复核时接口没调通：上一轮还有效的结论留着，不被清空；状态里写的是真实原因', async t => {
  const f = assistant(t, fakeRuntime());
  f.put(snap(BASE));
  f.a.startReplyReview('2026-11-16@540'); await settle();
  const before = f.a.state().replyReview;
  assert.deepEqual(Object.keys(before.items).sort(), ['ask', 'gask', 'info']);
  f.a.deps.runtime = fakeRuntime({ fail: 'timeout' });
  assert.equal(f.a.startReplyReview('manual').count, 3); await settle();
  const st = f.a.state();
  assert.deepEqual(st.replyReview, before, '旧结论原样留着');
  assert.ok(st.replyReviewSkip);
  assert.equal(f.a.replyReviewStatus().skipped.noModel, false, '是接口超时，不是没有接口');
  assert.equal(D.awaiting(snap(BASE), f.a.judgeSettings(), { now: NOW }).find(x => x.conv === 'info').level, 'strong', '还有效的 AI 结论继续参与');
});

test('没有模型接口的电脑：跳过之后某一轮没有要送的会话，复核时间不往前挪，状态仍是按规则判断', async t => {
  const rt = fakeRuntime({ mode: 'print' }), f = assistant(t, rt);
  f.put(snap(BASE));
  f.a.startReplyReview('2026-11-16@540'); await settle();
  assert.ok(f.a.state().replyReviewSkip);
  f.put(snap(BASE.filter(([id]) => id === 'ack' || id === 'gack')));
  assert.deepEqual(f.a.startReplyReview('2026-11-16@780'), { started: true, count: 0 });
  const status = f.a.replyReviewStatus();
  assert.equal(status.at, null, '这一轮没有 AI 看过'); assert.equal(status.skipped.noModel, true);
  assert.equal(rt.calls.length, 0);
});

test('今天栏的 AI 理由跟着结论走：关掉 AI 复核不动已有的理由；结论没了重算后不再带，结论回来再带上', t => {
  const f = assistant(t, fakeRuntime());
  const s = snap(BASE), day = D.dayKey(NOW);
  f.put(s);
  const review = { at: NOW - 60 * MIN, slot: 'x', items: { info: { lastKey: 'k0', verdict: 'reply', reason: '要我确认时间' } } };
  f.a.saveState({ replyReview: review });
  f.a.write(`brief-${day}.json`, B.fallbackBrief(s, { day, now: NOW, settings: f.a.judgeSettings() }));
  const item = () => f.a.brief(day).sections.find(x => x.key === 'awaiting').items.find(i => i.source === 'msg:info:k0');
  assert.match(item().text, /AI：要我确认时间/);
  f.a.setSettings({ aiReview: false });
  assert.match(item().text, /AI：要我确认时间/, '关掉只停定时复核，今天栏里已有的 AI 理由不动');
  f.a.saveState({ replyReview: { at: NOW, slot: 'y', items: {} } }); f.a.refreshBriefAwaiting();
  assert.doesNotMatch(item().text, /AI：/, '结论没了，今天栏不再带 AI 的理由');
  f.a.saveState({ replyReview: review }); f.a.refreshBriefAwaiting();
  assert.match(item().text, /AI：要我确认时间/, '还有效的结论回来');
});

test('AI 看过一轮、之后本人点复核超时：下一轮没有新会话要看时沿用的是 AI 结论，状态不再挂着「没调通」', async t => {
  const f = assistant(t, fakeRuntime());
  f.put(snap(BASE));
  f.a.startReplyReview('2026-11-16@540'); await settle();
  f.a.deps.runtime = fakeRuntime({ fail: 'timeout' });
  f.a.startReplyReview('manual'); await settle();
  assert.ok(f.a.state().replyReviewSkip, '超时那一轮如实记下');
  f.a.deps.runtime = fakeRuntime();
  assert.deepEqual(f.a.startReplyReview('2026-11-16@780'), { started: true, count: 0 });
  const st = f.a.state();
  assert.ok(!st.replyReviewSkip, '要看的会话都有 AI 结论可沿用');
  assert.deepEqual(Object.keys(st.replyReview.items).sort(), ['ask', 'gask', 'info']);
  assert.equal(f.a.replyReviewStatus().skipped, null);
  assert.equal(f.a.deps.runtime.calls.length, 0, '没有新会话，不调模型');
});

test('AI 的理由里带分号：结论没了今天栏不留半截理由，结论回来也不重复', t => {
  const f = assistant(t, fakeRuntime());
  const s = snap(BASE), day = D.dayKey(NOW);
  f.put(s);
  const review = { at: NOW - 60 * MIN, slot: 'x', items: { info: { lastKey: 'k0', verdict: 'reply', reason: '要我确认时间；还要回材料' } } };
  f.a.saveState({ replyReview: review });
  f.a.write(`brief-${day}.json`, B.fallbackBrief(s, { day, now: NOW, settings: f.a.judgeSettings() }));
  const item = () => f.a.brief(day).sections.find(x => x.key === 'awaiting').items.find(i => i.source === 'msg:info:k0');
  assert.match(item().text, /AI：要我确认时间；还要回材料$/);
  f.a.saveState({ replyReview: { at: NOW, slot: 'y', items: {} } }); f.a.refreshBriefAwaiting();
  assert.doesNotMatch(item().text, /AI：|还要回材料/);
  f.a.saveState({ replyReview: review }); f.a.refreshBriefAwaiting();
  assert.match(item().text, /AI：要我确认时间；还要回材料$/);
  assert.equal(item().text.match(/AI：/g).length, 1);
});
