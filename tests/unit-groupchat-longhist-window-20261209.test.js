'use strict';
// #1227 群聊长历史：只画最近几轮、面板不可见时不画、旧轮入口先加载再定位。
// 真实渲染的前后对照在 tests/e2e-gc-longhist-cdp.js（隔离 Hub + 真实 meeting-room，200 轮 × 2 成员 × 长 markdown）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const W = require('../renderer/groupchat-history-window');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function history(turns, members = 2) {
  const out = [];
  for (let n = 1; n <= turns; n++) {
    out.push({ id: `u${n}`, role: 'user', turnNum: n });
    for (let k = 0; k < members; k++) out.push({ id: `a${n}-${k}`, role: 'assistant', turnNum: n });
  }
  return out;
}

test('200 轮历史只留最近 6 轮：条数与历史长度脱钩', () => {
  for (const turns of [20, 200, 2000]) {
    const r = W.sliceTimeline(history(turns), 6);
    assert.equal(r.items.length, 18, `${turns} 轮时窗口内 6 轮 × 3 条`);
    assert.equal(r.hiddenTurns, turns - 6);
    assert.equal(r.firstTurn, turns - 5);
    assert.equal(r.items[0].id, `u${turns - 5}`, '从窗口第一轮的提问开始');
  }
});

test('不足窗口轮数、窗口为 Infinity 时原样返回', () => {
  const h = history(4);
  assert.equal(W.sliceTimeline(h, 6).items, h);
  assert.equal(W.sliceTimeline(history(50), Infinity).items.length, 150);
});

test('没有轮号的条目：窗口前的丢掉，窗口内的原样保留；在跑的新一轮总在窗口里', () => {
  const h = [{ id: 'note0' }, ...history(10), { id: 'note-live' }, { id: 'pending-a', turnNum: 11 }];
  const r = W.sliceTimeline(h, 3);
  assert.deepEqual(r.items.map(x => x.id).slice(0, 1), ['u9']);
  assert.ok(r.items.some(x => x.id === 'note-live'));
  assert.equal(r.items[r.items.length - 1].id, 'pending-a');
  assert.equal(r.firstTurn, 9);
});

test('默认窗口约 2 屏：长回答少画几轮、短聊天画满 6 轮，至少 2 轮', () => {
  const withChars = (turns, chars) => history(turns).map(m => ({ ...m, content: 'x'.repeat(chars) }));
  assert.equal(W.adaptiveTurns(withChars(200, 1200)), 2, '每轮约 3600 字：2 轮');
  assert.equal(W.adaptiveTurns(withChars(200, 400)), 4, '每轮约 1200 字：攒够 4000 字要 4 轮');
  assert.equal(W.adaptiveTurns(withChars(200, 30)), 6, '短聊天封顶 6 轮');
  assert.equal(W.adaptiveTurns(withChars(1, 9000)), 1, '只有 1 轮就 1 轮');
  assert.equal(W.adaptiveTurns([]), 0);
  // 长度与历史总轮数无关
  assert.equal(W.adaptiveTurns(withChars(2000, 1200)), W.adaptiveTurns(withChars(20, 1200)));
});

test('定位旧轮：窗口至少要扩到几轮；只扩不缩；切群回默认', () => {
  const h = history(200);
  assert.equal(W.turnsToInclude(h, 3), 198);
  assert.equal(W.turnsToInclude(h, 200), 1);
  const win = W.createHistoryWindow();
  assert.ok(win.isDefault('m'));
  assert.equal(win.turnsFor('m', h), 6, '没内容量的历史按封顶 6 轮');
  assert.equal(win.grow('m', 2), 8, '在实际画了的轮数上加 6 轮');
  assert.equal(win.include('m', 8, 5), 8, '只扩不缩');
  assert.equal(win.include('m', 8, 198), 198);
  win.reset('m');
  assert.ok(win.isDefault('m'));
  win.showAll('m');
  assert.equal(W.sliceTimeline(h, win.turnsFor('m', h)).items.length, 600);
});

test('负责人群先过滤后切片：最近几轮全是看不见的消息时，窗口仍画满看得见的轮，隐藏轮数按看得见的算（m16 P1-4）', () => {
  // 10 轮：1–5 轮有负责人回答（看得见），6–10 轮只有成员回答（「只看负责人」时看不见）。
  const items = [];
  for (let t = 1; t <= 10; t++) items.push({ turnNum: t, role: 'assistant', lead: t <= 5, content: 'x' });
  const visible = m => m.lead;
  const got = W.windowTimeline(items, visible, 3);
  assert.deepEqual(got.items.map(m => m.turnNum), [3, 4, 5], '窗口里是最近 3 个看得见的轮');
  assert.equal(got.hiddenTurns, 2, '加载更早报的是看得见的 2 轮');
  assert.equal(got.all.length, 5);
  // 对照：先切再滤（78183b45c 的做法）窗口里一条都没有、隐藏轮数报 7。
  const wrong = W.sliceTimeline(items, 3);
  assert.equal(wrong.items.filter(visible).length, 0);
  assert.equal(wrong.hiddenTurns, 7);
  // keepTurns 传函数时按过滤后的时间线现算。
  let seen = null;
  W.windowTimeline(items, visible, list => { seen = list.length; return 6; });
  assert.equal(seen, 5);
});

test('分批补画中途有新一轮结算、窗口被往新端推 1 轮：照样补到第一轮，不少补（m16 复审 P2-R1）', async () => {
  // 202 轮群、窗口里 2 轮：要补 200 轮（正好是每批 8 轮的整数倍）；补到一半时第 203 轮结算，整面重画把窗口往新端推 1 轮。
  let hidden = 200, frames = 0;
  const prepend = n => { const got = Math.min(n, hidden); hidden -= got; return got; };
  const between = async () => { frames++; if (frames === 10) hidden += 1; };
  const added = await W.runBatches({ need: () => hidden, batched: true, step: 8, prepend, between });
  assert.equal(hidden, 0, '第 1 轮也补出来了');
  assert.equal(added, 201);
  // 切走了就停；单次（不分批）只补一次。
  hidden = 20; let alive = true;
  const stopped = await W.runBatches({ need: () => hidden, batched: true, step: 8, prepend: n => { const g = prepend(n); alive = false; return g; }, alive: () => alive });
  assert.equal(stopped, 8);
  hidden = 20;
  assert.equal(await W.runBatches({ need: () => Math.min(6, hidden), batched: false, prepend }), 6);
  // 接线：加载更早走这个循环。
  const src = read('renderer/meeting-room.js');
  const load = src.slice(src.indexOf('function _gcLoadOlder('), src.indexOf('function _gcRevealTurn('));
  assert.match(load, /GcHistoryWindow\.runBatches\(/);
  assert.doesNotMatch(load, /while \(added < total/);
});

test('渲染层接线：整面渲染按窗口切、顶部有加载更早、不可见时只记待重画（回滚会失败）', () => {
  const src = read('renderer/meeting-room.js');
  const view = src.slice(src.indexOf('function _renderGroupChatView('), src.indexOf('function _renderGcPanelHtml('));
  assert.match(view, /GcHistoryWindow\.windowTimeline\(placeExtrasByTime\(renderMessages, timelineExtras\),\s*m => m\._gcPrerenderedHtml \|\| OrchUI\.messageVisible\(meeting, m\)/, '先过滤后切片（P1-4）');
  assert.match(src, /data-gc-history-more="1"/);
  assert.match(view, /_gcLoadOlderButtonHtml\(historySlice\.hiddenTurns\)/);
  assert.match(view, /\$\{loadOlderHtml\}\s*\$\{emptyHtml\}\s*\$\{messageHtml\}/);
  const into = src.slice(src.indexOf('function _renderGcPanelInto('), src.indexOf('// F3 Phase 2(2026-05-04 maintainer / spec F3)'));
  assert.match(into, /if \(_gcHiddenSkip\(meeting\.id\)\) return false;/, '整面重画先过可见闸门');
  assert.match(into, /_setupHistoryAutoLoad\(panel, meeting\)/);
  const refresh = src.slice(src.indexOf('async function refreshGroupChatPanel('), src.indexOf('async function refreshGroupChatPanel(') + 600);
  assert.match(refresh, /_gcHiddenSkip\(meeting\.id, \{ refreshOpts: opts \}\)/, '被盖住时不拉全量状态');
  const flush = src.slice(src.indexOf('function _flushGcPendingPatch('), src.indexOf('function _flushGcPendingPatch(') + 200);
  assert.match(flush, /_gcHiddenSkip\(meetingId\)/, '流式补丁过可见闸门');
  const partial = src.slice(src.indexOf("ipcRenderer.on('groupchat-partial-update'"), src.indexOf("ipcRenderer.on('groupchat-partial-update'") + 5000);
  assert.match(partial, /meetingId !== activeMeetingId \|\| _gcHiddenSkip\(meetingId\)/);
  const open = src.slice(src.indexOf('function openMeeting('), src.indexOf('function openMeeting(') + 1200);
  assert.match(open, /if \(activeMeetingId !== meetingId\) _gcHistoryWindow\.reset\(meetingId\);/, '切群回默认窗口');
  assert.match(open, /_gcDirty\.delete\(meetingId\)/, '打开时整面画一次，不再补画攒下的推送');
});

test('旧轮入口：问题目录列出未加载的提问、群内搜索与全局搜索先加载再定位、全选先加载全部', () => {
  const src = read('renderer/meeting-room.js');
  const dir = src.slice(src.indexOf('function _setupQuestionDirectory('), src.indexOf('function _ensureGcPanel('));
  assert.match(dir, /card: null/);
  assert.match(dir, /reveal: \(\) => _gcRevealMessage\(/);
  const search = src.slice(src.indexOf('function _setupGcSearch('), src.indexOf('function _enhanceCodeBlocks('));
  assert.match(search, /_gcRevealTurn\(meeting, older\[older\.length - 1\]\.turnNum\)/);
  const hit = src.slice(src.indexOf('function focusSearchHit('), src.indexOf('const meetingRoomApi'));
  assert.match(hit, /await ready;/, '全局搜索等打开那次刷新（P1-3）');
  assert.match(hit, /_gcRevealTurn\(meeting, older\.turnNum\)/);
  assert.match(src, /loadAll: \(\) => \{[^}]*_gcLoadOlder\(m, \{ all: true, skipSelectionSync: true \}\)/);
  const nav = read('renderer/card-question-navigator.js');
  assert.match(nav, /if \(!entry\.card\) \{ heldActive = null; return typeof entry\.reveal === 'function'/);
  assert.match(nav, /entry\.card \? entry\.card\.getBoundingClientRect\(\)\.top : -Infinity/);
  const sel = read('renderer/group-card-selection.js');
  assert.match(sel, /all\.addEventListener\('click', loadAllThenSelect, true\)/, '在选择控制器全选之前先加载');
});
