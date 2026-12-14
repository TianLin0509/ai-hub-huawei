'use strict';
// 昨日之我 · 同一会话折叠（2026-12-14 需求：同一会话的多条结果折叠成一条）。
// 根因（2026-12-14 用本机真实索引 session-search-v3.sqlite 只读核实）：一个 Hub 会话每次恢复、换号、压缩
// 都会留下一份新的原生记录，索引把每份当一个会话，本机 33 个 Hub 会话被拆成 2–5 条结果。
// 下面的 key / hubSessionId / nativeSessionId 取自那次查询里拆得最多的一个 Hub 会话（5 条）。
const assert = require('assert');
const { foldSessionHits, isPaletteLayout, setSearchLayout } = require('../renderer/search-palette.js');

const HUB = 'bc8354b3-98bf-4d50-801a-e60eb38f7585';
const real = [
  { sessionKey: `hub:${HUB}`, hubSessionId: HUB, nativeSessionId: 'f81e007c-0e55-4be8-8331-6a9e368bad43', matchCount: 2, newestMatchedEventAt: 50, title: 'SRS 权值外推' },
  { sessionKey: 'claude:claude:f81e007c-0e55-4be8-8331-6a9e368bad43', hubSessionId: HUB, nativeSessionId: 'f81e007c-0e55-4be8-8331-6a9e368bad43', matchCount: 2, newestMatchedEventAt: 40, title: 'SRS 权值外推' },
  { sessionKey: 'claude:claude:other', hubSessionId: 'another-hub', matchCount: 1, newestMatchedEventAt: 90, title: '另一个会话' },
  { sessionKey: 'claude:claude:1c089504-e144-482b-a290-a673bef58752', hubSessionId: HUB, nativeSessionId: '1c089504-e144-482b-a290-a673bef58752', matchCount: 3, newestMatchedEventAt: 120, title: 'SRS 权值外推' },
  { sessionKey: 'claude:claude:5f983a3a-9479-451c-beb3-94ac426f91ad', hubSessionId: HUB, nativeSessionId: '5f983a3a-9479-451c-beb3-94ac426f91ad', matchCount: 1, title: 'SRS 权值外推' },
  { sessionKey: 'claude:claude:7fd39c84-6107-4705-a3a2-616a80192f5b', hubSessionId: HUB, nativeSessionId: '7fd39c84-6107-4705-a3a2-616a80192f5b', title: 'SRS 权值外推' },
  { sessionKey: 'codex:loose', matchCount: 1, title: '没有 Hub 会话的原生记录' },
  { sessionKey: 'meeting:m1', meetingId: 'm1', matchCount: 1, title: '群聊' },
];

const folded = foldSessionHits(real);
assert.deepStrictEqual(folded.map(hit => hit.sessionKey), [`hub:${HUB}`, 'claude:claude:other', 'codex:loose', 'meeting:m1'],
  '同一 Hub 会话的 5 条只剩排名最前的一条，其余会话保持原顺序');
const rep = folded[0];
assert.strictEqual(rep.foldedHits.length, 5, '合并进来的 5 份记录都留着，底部预览逐处列出');
// hub: 记录和 claude:claude:f81e… 是同一个原生 id（同一段对话被收了两份），只算一次（Antigravity 审查 P1-3）；没有命中数的按 0。
assert.strictEqual(rep.matchCount, 2 + 3 + 1 + 0, '命中数相加，同一原生记录不重复计');
assert.strictEqual(rep.newestMatchedEventAt, 120, '最近命中时间取最新的那份');
assert.strictEqual(real[0].foldedHits, undefined, '不改动原结果对象');

// 「加载更多」把已合并的代表和下一页再合并一次，不嵌套、不丢记录。
const next = [{ sessionKey: 'claude:claude:page2', hubSessionId: HUB, matchCount: 4, title: 'SRS 权值外推' }, { sessionKey: 'codex:new', title: '新会话' }];
const again = foldSessionHits([...folded, ...next]);
assert.strictEqual(again.length, 5);
assert.strictEqual(again[0].foldedHits.length, 6);
assert.ok(again[0].foldedHits.every(hit => !hit.foldedHits), 'foldedHits 里只放原始记录');
assert.strictEqual(again[0].matchCount, 6 + 4);

// 没有搜索词时（浏览最近的对话）命中数是 0，合并后也不凭空变成「2 处」。
assert.strictEqual(foldSessionHits([{ sessionKey: 'x1', hubSessionId: 'h', matchCount: 0 }, { sessionKey: 'x2', hubSessionId: 'h', matchCount: 0 }])[0].matchCount, 0);
// 没有任何身份的异常记录各自成行，不互相合并。
assert.strictEqual(foldSessionHits([{ title: 'a' }, { title: 'b' }]).length, 2);

// 默认浮层；存 classic 回旧版整页，存储不可用时也按浮层。
const store = new Map();
const storage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
assert.strictEqual(isPaletteLayout(storage), true);
setSearchLayout(storage, 'classic');
assert.strictEqual(isPaletteLayout(storage), false);
setSearchLayout(storage, 'palette');
assert.strictEqual(isPaletteLayout(storage), true);
assert.strictEqual(isPaletteLayout({ getItem() { throw new Error('denied'); } }), true);
console.log('unit-search-palette-fold: ok');
