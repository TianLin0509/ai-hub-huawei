'use strict';
// 卡片 Ctrl+F 搜整个会话（含尚未加载的更早记录）：主进程索引、各后端记录格式、界面侧按需加载。
// 用真实记录格式：CodeAgent（Claude 格式 jsonl，账号目录）与 DSH（hub-events）休眠会话，走 parseSessionTranscript 同一条路径。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSearchIndex, searchIndex, createTranscriptSearchCache, turnSearchText } = require('../core/transcript-search-index');
const { searchSessionTranscript } = require('../main/ipc/transcript-handlers');
const { parseClaudeTranscriptToNativeTurns } = require('../core/claude-disk-transcript');
const { findTranscriptByCCSessionId } = require('../core/claude-transcript-locator');
const { projectSlugOf } = require('../core/codeagent-transcript-dirs');
const { createCardHistorySearch } = require('../renderer/card-history-search');
const { createCardHistoryPager } = require('../renderer/card-history-pager');

function tempRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const previous = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = path.join(root, 'hub');
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test('索引：大小写不敏感、按回合计数、fromEnd 以最新一条为 0；思考与过程里的说话也能搜到', () => {
  const index = buildSearchIndex([
    { id: 'u1', role: 'user', text: '早期问题 Alpha' },
    { id: 'a1', role: 'assistant', text: 'alpha 答复 ALPHA', thinking: '想一想' },
    { id: 'u2', role: 'user', text: '中间' },
    { id: 'a2', role: 'assistant', text: '最新 alpha', chatProcessMessages: [{ text: '先读一下配置文件' }] },
  ]);
  const r = searchIndex(index, 'Alpha');
  assert.equal(r.totalTurns, 4);
  assert.equal(r.totalMatches, 4);
  assert.deepEqual(r.hits.map(h => [h.id, h.fromEnd, h.count]), [['u1', 3, 1], ['a1', 2, 2], ['a2', 0, 1]]);
  assert.equal(searchIndex(index, '想一想').hits[0].id, 'a1');
  assert.equal(searchIndex(index, '配置文件').hits[0].id, 'a2');
  assert.equal(searchIndex(index, '').hits.length, 0);
  assert.equal(turnSearchText(null), '');
  const many = buildSearchIndex(Array.from({ length: 30 }, (_, i) => ({ id: 't' + i, text: 'x' })));
  const cut = searchIndex(many, 'x', { maxHits: 10 });
  assert.equal(cut.truncated, true);
  assert.deepEqual(cut.hits.map(h => h.fromEnd), [9, 8, 7, 6, 5, 4, 3, 2, 1, 0], '超量时保留最新的命中');
});

test('缓存：记录文件大小和修改时间不变才复用；没有记录文件的会话按 10 秒复用', () => {
  let stat = { size: 10, mtimeMs: 1 }, clock = 0;
  const cache = createTranscriptSearchCache({ stat: () => stat, now: () => clock });
  const index = buildSearchIndex([{ id: 'a', text: 'x' }]);
  cache.set('s1', 'a.jsonl', index);
  assert.equal(cache.get('s1', 'a.jsonl'), index);
  assert.equal(cache.get('s1', null), index, '按上次解析实际读到的文件判断');
  clock = 120_001; assert.equal(cache.get('s1', null), null, '有记录文件也最多复用 2 分钟（活会话的新内容可能不在这份文件里）');
  clock = 0; cache.set('s1', 'a.jsonl', index);
  assert.equal(cache.get('s1', 'b.jsonl'), null, '换了记录文件不复用');
  stat = { size: 11, mtimeMs: 2 };
  assert.equal(cache.get('s1', 'a.jsonl'), null, '文件变了不复用');
  cache.set('acp', null, index);
  clock = 9_000; assert.equal(cache.get('acp', null), index);
  clock = 20_001; assert.equal(cache.get('acp', null), null);
});

// 30 轮 CodeAgent 对话，关键词只在第 2 轮回答里：卡片首屏只挂最近 8 张，这一处在未加载部分。
test('CodeAgent 休眠会话：整段记录可搜，命中位置在已加载区之外', async t => {
  const root = tempRoot(t, 'm4-ca-search-');
  const SID = '22222222-2222-4222-8222-222222222222';
  const configDir = path.join(root, 'acct'), cwd = path.join(root, '工作区');
  fs.mkdirSync(cwd, { recursive: true });
  const file = path.join(configDir, 'projects', projectSlugOf(cwd), SID + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [];
  for (let n = 1; n <= 30; n += 1) {
    const ts = new Date(Date.UTC(2026, 11, 22, 1, n)).toISOString();
    lines.push({ type: 'user', uuid: 'u' + n, parentUuid: n > 1 ? 'a' + (n - 1) : null, sessionId: SID, cwd, timestamp: ts, message: { role: 'user', content: '第 ' + n + ' 个问题' } });
    lines.push({ type: 'assistant', uuid: 'a' + n, parentUuid: 'u' + n, sessionId: SID, cwd, timestamp: ts,
      message: { id: 'msg_' + n, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: n === 2 ? '信道估计用的是 LMMSE 算法' : '回答 ' + n }] } });
  }
  fs.writeFileSync(file, lines.map(x => JSON.stringify(x)).join('\n') + '\n');
  const record = { id: 'hub-ca', hubId: 'hub-ca', kind: 'codeagent', cwd, ccSessionId: SID, codeagentConfigDir: configDir };
  const deps = { sessionManager: { getSession: () => null }, getPersistedSessions: () => [record], isCodexCliKind: () => false,
    parseClaudeTranscriptToNativeTurns, updateSessionTranscriptBinding() {},
    findTranscriptByCCSessionId: (id, home, roots) => findTranscriptByCCSessionId(id, root, roots || [path.join(root, 'default', 'projects')]) };
  const base = { hubSessionId: record.id, kind: 'codeagent' };
  const all = await searchSessionTranscript({ ...base, query: 'lmmse' }, deps);
  assert.equal(all.error, undefined);
  assert.equal(all.totalTurns, 60);
  assert.equal(all.totalMatches, 1);
  assert.equal(all.hits.length, 1);
  assert.equal(all.hits[0].role, 'assistant');
  assert.equal(all.hits[0].fromEnd, 56, '第 2 轮回答（第 4 条）离最新一条 60-1-3=56 条');
  // 页面上最早那张卡是倒数第 8 张：已加载区 fromEnd ≤ 7，命中在它之外。
  const shown = await searchSessionTranscript({ ...base, query: '第 27 个问题', oldestLoadedId: null, loadedCount: 8 }, deps);
  assert.equal(shown.loadedFromEnd, 7);
  assert.equal(shown.hits[0].fromEnd, 7);
  const oldestId = shown.hits[0].id;
  const again = await searchSessionTranscript({ ...base, query: 'LMMSE', oldestLoadedId: oldestId }, deps);
  assert.equal(again.loadedFromEnd, 7);
  assert.equal(again.cached, true, '同一记录连续搜索复用索引');
  assert.ok(again.hits[0].fromEnd > again.loadedFromEnd);
  assert.equal((await searchSessionTranscript({ ...base, query: '   ' }, deps)).hits.length, 0);
  // 连续敲字：同一会话第一次整段解析还没完时，后面的查询共用它，不重复解析。
  let parses = 0;
  const record2 = { ...record, id: 'hub-ca2', hubId: 'hub-ca2' };
  const deps2 = { ...deps, getPersistedSessions: () => [record2], parseClaudeTranscriptToNativeTurns: (...a) => { parses += 1; return parseClaudeTranscriptToNativeTurns(...a); } };
  const both = await Promise.all(['LMMSE', '算法'].map(query => searchSessionTranscript({ hubSessionId: 'hub-ca2', kind: 'codeagent', query }, deps2)));
  assert.equal(parses, 1);
  assert.deepEqual(both.map(r => r.hits.length), [1, 1]);
});

function dshRound(seq, n, prompt, answer) {
  const at = Date.parse('2026-12-22T02:00:00Z') + n * 10_000;
  return [
    { seq: seq + 1, type: 'turn/start', time: at, data: { turn: n } },
    { seq: seq + 2, type: 'user/message', time: at + 1, data: { id: 'u-' + n, source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] } },
    { seq: seq + 3, type: 'assistant/message', time: at + 4, data: { turn: n, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: '思考 ' + n }, { type: 'text', text: answer }] } } },
    { seq: seq + 4, type: 'turn/end', time: at + 5, data: { turn: n, reason: { kind: 'completed' } } },
  ];
}

test('DSH 休眠会话（hub-events 记录）：整段可搜', async t => {
  const root = tempRoot(t, 'm4-dsh-search-');
  const events = [];
  for (let n = 1; n <= 20; n += 1) events.push(...dshRound(events.length, n, '问题 ' + n, n === 3 ? '波束赋形增益约 3 dB' : '回答 ' + n));
  const dir = path.join(root, 'w', '.dsh', 'hub-events');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'dsh-1.jsonl');
  fs.writeFileSync(file, [JSON.stringify({ type: 'ready' }), JSON.stringify({ type: 'bound', sessionId: 'dsh-1', events })].join('\n') + '\n');
  const record = { hubId: 'hub-dsh', id: 'hub-dsh', kind: 'deepseek-acp', transcriptPath: file };
  const deps = { dataDir: root, sessionManager: { getSession: () => null }, getPersistedSessions: () => [record], isCodexCliKind: () => false };
  const r = await searchSessionTranscript({ hubSessionId: record.id, transcriptPath: file, kind: 'deepseek-acp', query: '波束赋形' }, deps);
  assert.equal(r.error, undefined);
  assert.equal(r.totalTurns, 40);
  assert.deepEqual(r.hits.map(h => [h.role, h.fromEnd]), [['assistant', 34]]);
});

// 界面侧：用真实分页器（renderer/card-history-pager.js），加载回调按 limit 往页面上挂卡片。
function fakeOverlay() {
  const cards = [];
  return {
    cards,
    querySelectorAll: () => cards,
    querySelector: () => null,
    prepend() {},
    addEventListener() {},
  };
}

test('分页器把「加载到第 N 条」传给加载回调', async () => {
  const calls = [];
  const pager = createCardHistoryPager({ document: { createElement: () => ({ addEventListener() {} }) }, activeId: () => 's', load: async (_id, opts) => { calls.push(opts); } });
  pager.get('s').more = true;
  await pager.more('s', fakeOverlay(), { limitTo: 120 });
  assert.equal(calls[0].limitTo, 120);
  pager.get('s').more = true;
  await pager.more('s', fakeOverlay(), 999);
  assert.equal(calls[1].limitTo, 0, '旧调用方传的数字照旧忽略（顶栏搜索的补载节奏不变）');
});

test('界面侧：命中不在页面上时分段加载到命中那张卡；合并显示导致一段不够时接着补，每段报进度', async () => {
  const overlay = fakeOverlay();
  // 会话共 200 张显示卡；页面挂最近 limit 张，但每 2 条原始记录合并成 1 张卡（模拟进展合并）。
  const all = Array.from({ length: 200 }, (_, i) => ({ dataset: { turnId: 't' + i, sessionId: 's' } }));
  const loads = [];
  const pager = createCardHistoryPager({ document: { createElement: () => ({ addEventListener() {} }) }, activeId: () => 's',
    load: async (_id, opts) => {
      const limit = Math.max(pager.get('s').limit + pager.PAGE_CARDS, opts.limitTo || 0);
      loads.push(limit);
      const st = pager.get('s'); st.limit = limit; st.more = Math.floor(limit / 2) < all.length;
      overlay.cards.splice(0, overlay.cards.length, ...all.slice(-Math.floor(limit / 2)));
    } });
  Object.assign(pager.get('s'), { more: true, limit: 16 });
  overlay.cards.push(...all.slice(-8));
  const calls = [];
  const hs = createCardHistorySearch({
    activeCardSession: () => ({ id: 's', ccSessionId: 'cc', transcriptPath: 'p.jsonl', kind: 'codeagent' }),
    pager, container: () => overlay, invoke: async (channel, args) => { calls.push([channel, args]); return { hits: [] }; }, sleep: async () => {},
  });
  assert.equal(hs.hasOlder(), true);
  assert.equal(hs.currentId(), 's');
  await hs.search('波束');
  assert.equal(calls[0][0], 'search-session-transcript');
  assert.equal(calls[0][1].oldestLoadedId, 't192', '把页面上最早那张卡的回合 id 交给主进程换算已加载位置');
  assert.equal(calls[0][1].loadedCount, 8);
  const hit = { id: 't150', fromEnd: 49 };
  assert.equal(hs.isMounted(hit), false);
  const progress = [];
  const card = await hs.reveal(hit, { onProgress: p => progress.push(p.cards) });
  assert.equal(card?.dataset.turnId, 't150');
  assert.deepEqual(loads, [56, 256], '第一段按命中位置补到 49+1+6=56，不够再补一段（每段最多 200 条）');
  assert.deepEqual(progress, [28, 128]);
  assert.equal(hs.isMounted(hit), true);
  // 已在页面上的命中不再加载。
  await hs.reveal({ id: 't199', fromEnd: 0 });
  assert.deepEqual(loads, [56, 256]);
});

test('界面侧：很早的命中分段补；取消时正在补的那段照常补完（不丢卡），之后不再补、不定位', async () => {
  const overlay = fakeOverlay();
  const state = { more: true, limit: 8, busy: false };
  const loads = [];
  let token;
  const pager = { PAGE_CARDS: 24, get: () => state, more: async (_id, _root, request) => { loads.push(request.limitTo); if (loads.length === 2) hs.cancel(token); state.limit = request.limitTo; } };
  const hs = createCardHistorySearch({ activeCardSession: () => ({ id: 's' }), pager, container: () => overlay, invoke: async () => null, sleep: async () => {} });
  token = { cancelled: false };
  assert.equal(await hs.reveal({ id: 'x', fromEnd: 1000 }, { token }), null);
  assert.deepEqual(loads, [208, 416], '每段至少 200 条，之后按已加载量翻倍；取消后不再起新段');
  assert.equal(state.limit, 416, '取消时正在补的那段补完并记入分页');
});

test('界面侧：切走会话后不再定位；加载没有进展时停下', async () => {
  const overlay = fakeOverlay();
  let active = 's', loads = 0;
  const pager = { PAGE_CARDS: 24, get: () => ({ more: true, limit: 8, busy: false }), more: async () => { loads += 1; active = 'other'; } };
  const hs = createCardHistorySearch({ activeCardSession: () => ({ id: active }), pager, container: () => overlay, invoke: async () => null, sleep: async () => {} });
  assert.equal(await hs.reveal({ id: 'x', fromEnd: 30 }), null);
  assert.equal(loads, 1);
  active = 's'; loads = 0;
  const stuck = { PAGE_CARDS: 24, get: () => ({ more: true, limit: 8, busy: false }), more: async () => { loads += 1; } };
  const hs2 = createCardHistorySearch({ activeCardSession: () => ({ id: 's' }), pager: stuck, container: () => overlay, invoke: async () => null, sleep: async () => {} });
  assert.equal(await hs2.reveal({ id: 'x', fromEnd: 30 }), null);
  assert.equal(loads, 1, '加载后 limit 没变就不再重试');
});

// 查找条跨会话保持打开（Issue #1046）：A 会话正在补卡时切到 B，补完不得在 B 里定位，计数条不显示 A 的进度。
test('查找条：A 会话补卡途中切到 B，补完不在 B 定位，B 的计数不显示 A 的进度', async () => {
  const tsPath = require.resolve('../renderer/transcript-search');
  const saved = require.cache[tsPath];
  const finds = [];
  let pos = { root: null, query: '', index: -1, total: 0, current: null };
  require.cache[tsPath] = { id: tsPath, filename: tsPath, loaded: true, exports: { createTranscriptSearch: () => ({
    clear() {}, position: () => pos,
    find(root, q) { finds.push(q); pos = { root, query: q, index: -1, total: 0, current: null }; return { index: 0, total: 0 }; },
  }) } };
  delete require.cache[require.resolve('../renderer/terminal-search')];
  try {
    const { createTerminalSearch } = require('../renderer/terminal-search');
    const els = {};
    const listeners = {};
    for (const id of ['terminal-search', 'terminal-search-input', 'terminal-search-count', 'terminal-search-prev', 'terminal-search-next', 'terminal-search-close']) {
      els[id] = { id, style: {}, value: '', textContent: '', title: '', placeholder: '', focus() {}, select() {}, addEventListener(type, fn) { listeners[id + ':' + type] = fn; } };
    }
    let current = 'A', releaseReveal;
    const root = {};
    const historySearch = {
      hasOlder: () => true, isMounted: () => false, currentId: () => current, cancel(t) { t.cancelled = true; },
      search: async () => ({ totalTurns: 100, loadedFromEnd: 7, hits: [{ id: 'old', fromEnd: 90, count: 1 }] }),
      reveal: () => new Promise(resolve => { releaseReveal = resolve; }),
    };
    const timers = [];
    const search = createTerminalSearch({ document: { defaultView: {}, getElementById: id => els[id] }, getActiveSessionId: () => current, getTerminalCache: () => new Map(),
      getTranscriptRoot: () => root, historySearch, setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout() {}, now: () => 0 });
    search.init();
    els['terminal-search-input'].value = 'LMMSE';
    listeners['terminal-search-input:input']();
    await timers.pop()();             // 防抖到点：A 搜整段，已加载区 0 处 → 自动补卡（挂起）
    assert.match(els['terminal-search-count'].textContent, /正在加载更早记录/);
    current = 'B';
    search.run(1, false);
    assert.doesNotMatch(els['terminal-search-count'].textContent, /正在加载更早记录/, 'B 的计数不显示 A 的进度');
    const findsBefore = finds.length;
    releaseReveal({ dataset: { turnId: 'old' } });
    await new Promise(r => setImmediate(r));
    assert.equal(finds.length, findsBefore, '补完时已切走：不在 B 里定位');
  } finally {
    if (saved) require.cache[tsPath] = saved; else delete require.cache[tsPath];
    delete require.cache[require.resolve('../renderer/terminal-search')];
  }
});
