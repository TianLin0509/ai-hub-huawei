'use strict';
// 加载更早记录：中途切走再回来不漏卡；途中到的新回答留在最后；清爽视图先加工再量高度。
// 前两条截取 renderer.js 里真实的挂卡循环和排序段来跑，不另写一份逻辑。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const read = name => fs.readFileSync(path.join(__dirname, '..', 'renderer', name), 'utf8').replace(/\r\n/g, '\n');
const src = read('renderer.js');
const slice = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); assert.ok(a > 0 && b > a, from); return src.slice(a, b); };
const AsyncFunction = (async () => {}).constructor;

function node(id, cls = 'turn-card') {
  return { dataset: { turnId: id }, parentNode: null, classList: { contains: c => cls.split(' ').includes(c) } };
}
function box(cards = []) {
  const el = { children: [],
    insertBefore(card, ref) { if (card.parentNode) card.parentNode.children.splice(card.parentNode.children.indexOf(card), 1); const at = ref ? el.children.indexOf(ref) : el.children.length; el.children.splice(at, 0, card); card.parentNode = el; },
    appendChild(card) { el.insertBefore(card, null); },
    querySelectorAll: () => el.children.filter(c => c.classList.contains('turn-card')),
    querySelector(sel) { const id = /data-turn-id="([^"]+)"/.exec(sel); return id ? el.children.find(c => c.dataset.turnId === id[1]) || null : null; } };
  cards.forEach(el.appendChild); return el;
}
const ids = el => el.children.map(c => c.dataset.turnId);

test('加载途中切走会话：已登记但没放进页面的卡，回来后照常补上', async () => {
  const run = new AsyncFunction('mountTurns', 'window', 'container', 'staging', 'mountSessionTurnCard', `
    const opts={older:true},incremental=true,sessionId='s',mountKind='codeagent',insertBeforeById=new Map(),turnsBeforeMount=new Map(),CSS={escape:String};
    const isStaleLoad=()=>false; let mounted=0,lastCardEl=null,batchStarted=performance.now(),shownIds=null;
    ${slice('  for (const turn of mountTurns) {', '  const pageBeforeStaging')} return mounted;`);
  const container = box([node('t4'), node('t5')]), staging = box();
  const known = new Map(['t2', 't3', 't4', 't5'].map(id => [id, { id }])); // t2、t3 上次挂在页面外，切走时丢了
  await run(['t1', 't2', 't3', 't4', 't5'].map(id => ({ id })), { _sessionTurns: known }, container, staging,
    (_sid, turn, o) => { const card = node(turn.id); o.container.appendChild(card); return card; });
  assert.deepEqual(ids(staging), ['t1', 't2', 't3']);
  assert.deepEqual(ids(container), ['t4', 't5'], '页面上已有的不重复挂');
});

// page：历史卡插入前的页面；staged：这次从页面外插到最前的历史卡。
// claimed：页面上的临时提问 → 这次认领它的正式卡，临时卡已从页面移除。
function reorder(page, snapshot, opts, staged = [], claimed = {}) {
  const pageCards = page.map(id => node(id)), container = box([...staged.map(id => node(id)), ...pageCards.filter(c => !claimed[c.dataset.turnId])]);
  for (const card of pageCards) if (claimed[card.dataset.turnId]) card.dataset.claimedBy = claimed[card.dataset.turnId];
  new Function('container', 'turns', 'opts', 'window', 'require', 'pageBeforeStaging', `
    const incremental=true,session={},concurrentExtraCards=[]; let lastCardEl=null;
    ${slice("  if (!incremental || opts.older || session?.runtimeBackend === 'claude-stream-json') {", "  if(incremental && session?.runtimeBackend==='acp'")}`)(
    container, snapshot.map(id => ({ id })), opts, { getSelection: () => null }, name => require(path.join(__dirname, '..', 'renderer', name)), pageCards);
  return ids(container);
}
test('加载途中到的新回答、刚发出的话留在最后，命令记录留在原位', () => {
  const older = { older: true };
  assert.deepEqual(reorder(['t1', 't2', 't3', 'live'], ['t1', 't2', 't3'], older), ['t1', 't2', 't3', 'live']);
  assert.deepEqual(reorder(['t1', 't2', 'cmd', 't3', 'q', 'live'], ['t1', 't2', 't3'], older), ['t1', 't2', 'cmd', 't3', 'q', 'live']);
  assert.deepEqual(reorder(['t2', 't1', 't3', 'live'], ['t1', 't2', 't3'], older), ['t1', 't2', 't3', 'live'], '快照内的顺序照样纠正');
  assert.deepEqual(reorder(['t2', 't3', 'live'], ['t0', 't1', 't2', 't3'], older, ['t0', 't1']), ['t0', 't1', 't2', 't3', 'live']);
});

test('刚发的提问这次随快照换成正式卡：途中到的回答、下一问仍排在它后面', () => {
  assert.deepEqual(reorder(['t2', 't3', 'draft', 'answer', 'next'], ['t1', 't2', 't3', 'question'], { older: true }, ['t1', 'question'], { draft: 'question' }), ['t1', 't2', 't3', 'question', 'answer', 'next']);
});

test('提问前执行的命令留在提问前，提问后到的回答留在提问后', () => {
  assert.deepEqual(reorder(['t2', 't3', 'cmd', 'draft', 'answer'], ['t1', 't2', 't3', 'question'], { older: true }, ['t1', 'question'], { draft: 'question' }), ['t1', 't2', 't3', 'cmd', 'question', 'answer']);
  assert.deepEqual(reorder(['t3', 'd1', 'cmd', 'd2', 'answer'], ['t2', 't3', 'q1', 'q2'], { older: true }, ['t2', 'q1', 'q2'], { d1: 'q1', d2: 'q2' }), ['t2', 't3', 'q1', 'cmd', 'q2', 'answer']);
  // 别处（如手机）发的问题电脑上没有临时卡，这次随快照一起补回：之前执行的命令仍在它前面。
  assert.deepEqual(reorder(['t2', 'cmd'], ['t1', 't2', 'q', 'a'], { older: true }, ['t1', 'q', 'a']), ['t1', 't2', 'cmd', 'q', 'a']);
  assert.match(read('turn-card-renderer.js'), /card\.dataset\.claimedBy = turn\.id; card\.remove\(\);/, '认领时记下正式卡编号');
});

test('切走期间攒了很多新卡再加载更早：快照外的旧卡仍在最前', () => {
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => 't' + (a + i));
  for (const added of [24, 25, 26, 32, 34]) {
    const last = 108 + added, page = [...range(101, 108), ...range(last - 7, last)], snapshot = range(last - 31, last);
    const staged = snapshot.filter(id => !page.includes(id));
    assert.deepEqual(reorder(page, snapshot, { older: true }, staged), [...new Set([...range(101, 108), ...snapshot])].sort((a, b) => a.slice(1) - b.slice(1)), `新增 ${added} 张`);
  }
});

test('清爽视图：量高度前先做完卡片加工；卡片不被弹性布局压扁', () => {
  const settle = src.indexOf('__hubCardViewStyle?.settle?.()'), sweep = src.indexOf('cardContentSkip().sweep();');
  assert.ok(settle > 0 && settle < sweep, '先加工再量');
  const rule = read('styles/clean-paper.css').split('\n').find(l => /> \.turn-card \{ position: relative/.test(l));
  assert.match(rule, /flex-shrink: 0 !important/);
  assert.match(read('split-session-view.js'), /settle\?\.\(\);\n\s*follow\.restore\(capture\);/, '分屏同样先加工再恢复位置');
});
