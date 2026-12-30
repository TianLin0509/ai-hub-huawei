'use strict';
// 全量历史问题目录回归测试：
// 1. 长对话分页仅渲染尾部 DOM 时，问题目录仍通过整段索引列出全部历史提问，按卡片 id 去重、过滤系统/团队消息；
// 2. 点击未加载的早期提问时，经 card-history-pager（{ limitTo } 对象参数）自动分页补载（含合并显示放宽重试）并定位；
// 3. 记录路径/会话编号晚到竞态：先清 inflight 再通知重画，立即按新 key 重取，新索引回来前沿用同一会话上一份；
// 4. 同一会话不反复整段重读磁盘、失败退避 15 秒并自动重试（同一 key 最多 3 次；key 变化立即重取）；
// 5. 主进程 sessionQuestionIndex 真实记录格式解析：CodeAgent / Claude / Codex / DSH，交接期空记录不缓存、与 Ctrl+F 共用缓存。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildSearchIndex, questionList, createTranscriptSearchCache } = require('../core/transcript-search-index');
const { sessionQuestionIndex, searchSessionTranscript } = require('../main/ipc/transcript-handlers');
const { parseClaudeTranscriptToNativeTurns } = require('../core/claude-disk-transcript');
const { findTranscriptByCCSessionId } = require('../core/claude-transcript-locator');
const { projectSlugOf } = require('../core/codeagent-transcript-dirs');
const { parseCodexRolloutToTurns } = require('../core/codex-transcript-parser');
const { createQuestionHistoryIndex, FAIL_BACKOFF_MS, REVEAL_MAX_ATTEMPTS } = require('../renderer/question-history-index');
const { createCardHistoryPager } = require('../renderer/card-history-pager');
const { createCardQuestionNavigator } = require('../renderer/card-question-navigator');

function tempRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const previous = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = path.join(root, 'hub');
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

class ClassList {
  constructor() { this.set = new Set(); }
  add(...c) { c.forEach(x => this.set.add(x)); }
  remove(...c) { c.forEach(x => this.set.delete(x)); }
  contains(c) { return this.set.has(c); }
  toggle(c, force) { const on = force === undefined ? !this.set.has(c) : !!force; if (on) this.set.add(c); else this.set.delete(c); return on; }
}

class El {
  constructor(name = '') {
    this.name = name;
    this.classList = new ClassList();
    this.dataset = {};
    this.attrs = new Map();
    this.children = [];
    this.parentNode = null;
    this.hidden = false;
    this.scrollTop = 0;
    this.scrollHeight = 1200;
    this.clientHeight = 600;
    this.clientWidth = 1100;
    this.top = 0;
    this._text = '';
    this.listeners = {};
    this.isConnected = true;
    this.tabIndex = 0;
    this.title = '';
    const props = new Map();
    this.style = { setProperty: (k, v) => props.set(k, v), getPropertyValue: k => props.get(k) || '' };
  }
  set className(v) { this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classList.set].join(' '); }
  set innerHTML(v) { this._html = v; }
  get innerHTML() { return this._html || ''; }
  set textContent(v) { this._text = String(v); }
  get textContent() { return this._text; }
  get innerText() { return this._text; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(k) { return this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() {}
  dispatch(type) { (this.listeners[type] || []).forEach(fn => fn({ preventDefault() {} })); }
  append(...nodes) { nodes.forEach(n => this.appendChild(n)); }
  appendChild(n) { return this.insertBefore(n, null); }
  prepend(n) { return this.insertBefore(n, this.children[0] || null); }
  insertBefore(n, ref) {
    if (n.parentNode) n.parentNode.children.splice(n.parentNode.children.indexOf(n), 1);
    const at = ref ? this.children.indexOf(ref) : -1;
    if (at < 0) this.children.push(n);
    else this.children.splice(at, 0, n);
    n.parentNode = this;
    return n;
  }
  replaceWith(n) {
    const parent = this.parentNode;
    if (!parent) return;
    if (n.parentNode) n.parentNode.children.splice(n.parentNode.children.indexOf(n), 1);
    parent.children[parent.children.indexOf(this)] = n;
    n.parentNode = parent;
    this.parentNode = null;
  }
  remove() {
    if (this.parentNode) {
      this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
      this.parentNode = null;
    }
  }
  replaceChildren(...nodes) {
    this.children.forEach(c => { c.parentNode = null; });
    this.children = [];
    nodes.forEach(n => this.appendChild(n));
  }
  querySelector(sel) {
    if (this.parts && sel in this.parts) return this.parts[sel];
    if (sel === 'small') {
      for (const c of this.children) {
        if (c.name === 'small') return c;
        const hit = c.querySelector?.('small');
        if (hit) return hit;
      }
    }
    if (sel === '.turn-body') return this;
    return null;
  }
  querySelectorAll(sel) {
    if (this.all && sel in this.all) return this.all[sel];
    if (sel === ':scope > .turn-card.user') {
      return this.children.filter(c => c.classList.contains('turn-card') && c.classList.contains('user'));
    }
    return [];
  }
  scrollTo(opts) {
    if (opts && typeof opts.top === 'number') this.scrollTop = opts.top;
  }
  closest() { return null; }
  getBoundingClientRect() { return { top: this.top, height: this.clientHeight || 40, width: 0, bottom: this.top + 40 }; }
  getClientRects() { return [1]; }
  focus() { this.focused = true; }
  get offsetTop() { return 0; }
  get offsetHeight() { return 40; }
}

function makeNavDom() {
  const doc = { createElement: name => new El(name), createDocumentFragment: () => new El('#fragment') };
  const layout = new El('layout');
  const overlay = new El('overlay');
  overlay.parentElement = layout;
  const root = new El('nav');
  const track = new El('track');
  const toggle = new El('toggle');
  const count = new El('count');
  const tooltip = new El('tooltip');
  const fold = new El('fold');
  const unfold = new El('unfold');
  const foldCount = new El('fold-count');
  root.parts = {
    '.card-question-nav-track': track,
    '.question-directory-toggle': toggle,
    '.question-directory-count': count,
    '.card-question-nav-tooltip': tooltip,
    '.question-directory-fold': fold,
    '.question-directory-unfold': unfold,
    '.question-directory-fold-count': foldCount,
  };
  const storage = new Map();
  const win = {
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
    matchMedia: () => ({ matches: false }),
  };
  return { doc, win, layout, overlay, root, track, count };
}

test('buildSearchIndex 与 questionList：提取全部用户回合、保留 assistantContext.userText 与 fromEnd 口径', () => {
  const turns = [
    { id: 'u1', role: 'user', text: '包装前原文', assistantContext: { userText: '第一问正文' }, ts: 1000, clientSubmissionId: 'c1' },
    { id: 'a1', role: 'assistant', text: '答一' },
    { id: 'u2', role: 'user', text: '/compact', source: 'hub-command', ts: 2000 },
    { id: 'a2', role: 'assistant', text: '已压缩' },
    { id: 'u3', role: 'user', text: '第三问', ts: 3000 },
    { id: 'a3', role: 'assistant', text: '答三' },
  ];
  const list = questionList(buildSearchIndex(turns));
  assert.equal(list.totalTurns, 6);
  assert.deepEqual(
    list.questions.map(q => [q.id, q.fromEnd, q.text, q.rawText, q.source, q.clientSubmissionId]),
    [
      ['u1', 5, '第一问正文', '包装前原文', null, 'c1'],
      ['u2', 3, '/compact', '/compact', 'hub-command', null],
      ['u3', 1, '第三问', '第三问', null, null],
    ],
  );

  // 缓存支持解析前指纹，防止解析途中文件追加被记成新指纹。
  let stat = { size: 100, mtimeMs: 10 };
  const cache = createTranscriptSearchCache({ stat: () => stat, now: () => 0 });
  const before = cache.fingerprint('D:\\a\\b.jsonl');
  stat = { size: 200, mtimeMs: 20 };
  const idx = buildSearchIndex(turns);
  cache.set('s1', '\\\\?\\D:\\a\\b.jsonl', idx, before);
  assert.equal(cache.get('s1', 'D:\\a\\b.jsonl'), null, '解析途中文件变化，旧指纹不会误命中');
});

test('长对话分页仅渲染尾部时问题目录列全所有历史提问，点击早期问题自动分页加载并滚动定位', async () => {
  const { doc, win, layout, overlay, root, track, count } = makeNavDom();
  const totalRounds = 50;
  const allTurns = [];
  const allCards = [];
  const turnsById = new Map();
  for (let n = 1; n <= totalRounds; n += 1) {
    const ts = Date.UTC(2026, 11, 30, 10, 0, n);
    const u = { id: 'u' + n, role: 'user', text: `第 ${n} 轮提问内容`, ts };
    const a = { id: 'a' + n, role: 'assistant', text: `第 ${n} 轮回答` };
    allTurns.push(u, a);
    turnsById.set(u.id, u);
    const card = new El('div');
    card.classList.add('turn-card', 'user');
    card.dataset.turnId = u.id;
    card.dataset.sessionId = 's-long';
    card._text = u.text;
    card.top = n * 120;
    allCards.push(card);
  }
  // 注入一条系统消息与一条团队消息，验证虚拟条目与已加载卡片按同一口径过滤。
  const indexTurns = [
    { id: 'u-sys', role: 'user', text: '【Hub 续跑 · 原因：测试】你上一轮在没做完时停住了。', ts: Date.UTC(2026, 11, 30, 9, 59, 0) },
    { id: 'u-team', role: 'user', text: '【团队消息 · 1 条】\n- [负责人] 进度同步', ts: Date.UTC(2026, 11, 30, 9, 59, 10) },
    { id: 'u-soft', role: 'user', text: '压缩续跑', clientSubmissionId: 'soft-compact-1', ts: Date.UTC(2026, 11, 30, 9, 59, 20) },
    ...allTurns,
  ];
  const fullList = questionList(buildSearchIndex(indexTurns));

  // 初始只挂载最近 4 轮（模拟首屏只挂 8 张卡：4 问 + 4 答）。
  const mountWindow = turnLimit => {
    const pairs = Math.min(totalRounds, Math.max(1, Math.floor(turnLimit / 2)));
    overlay.replaceChildren(...allCards.slice(-pairs));
    const st = pager.get('s-long');
    st.limit = turnLimit;
    st.more = pairs < totalRounds;
  };
  const loadLimits = [];
  const pager = createCardHistoryPager({
    document: doc,
    activeId: () => 's-long',
    // 模拟回答合并导致每 4 条原始记录才还原出 1 轮问答（验证按 id 查找不够时自动放宽重试）。
    load: async (_id, opts) => {
      const nextLimit = Math.max(pager.get('s-long').limit + pager.PAGE_CARDS, Number(opts.limitTo) || 0);
      loadLimits.push(nextLimit);
      const effectiveTurns = Math.floor(nextLimit / 2);
      mountWindow(Math.max(8, effectiveTurns));
      pager.get('s-long').limit = nextLimit;
      pager.get('s-long').more = Math.floor(effectiveTurns / 2) < totalRounds;
    },
  });
  mountWindow(8);
  assert.equal(overlay.querySelectorAll(':scope > .turn-card.user').length, 4, '首屏仅挂载尾部 4 张用户卡');

  let paused = 0;
  overlay._cardFollowController = { pause: () => { paused += 1; }, request: () => {}, capture: () => ({ epoch: 1 }), isFollowing: () => false };

  let invokeCount = 0;
  let clock = 0;
  let nav;
  const qIndex = createQuestionHistoryIndex({
    activeCardSession: () => ({ id: 's-long', transcriptPath: 'D:/work/long.jsonl', kind: 'codeagent' }),
    pager,
    container: () => overlay,
    invoke: async (channel) => {
      invokeCount += 1;
      assert.equal(channel, 'session-question-index');
      return fullList;
    },
    onChange: () => nav.refresh(),
    now: () => clock,
    sleep: async () => {},
  });
  nav = createCardQuestionNavigator({
    document: doc,
    window: win,
    overlay,
    root,
    layoutElement: layout,
    getActiveSessionId: () => 's-long',
    getCurrentView: () => 'card',
    getTurnById: id => turnsById.get(id) || null,
    getUnloadedQuestions: () => qIndex.unloaded(),
    revealQuestion: q => qIndex.reveal(q),
    requestAnimationFrame: cb => { cb(); return 1; },
    cancelAnimationFrame: () => {},
  });

  // 首次刷新触发异步拉取；返回前先显示已加载的 4 条。
  assert.equal(nav.refresh().count, 4);
  await new Promise(r => setTimeout(r, 0));

  // 全量索引返回后，目录应列出全部 50 条提问（前 46 条为未加载虚条目 + 后 4 条已加载卡片），且无系统/团队消息。
  const state = nav.getState();
  assert.equal(state.count, 50, '问题目录展示全部 50 轮历史问题');
  assert.equal(state.summaries[0], '第 1 轮提问内容');
  assert.equal(state.summaries[49], '第 50 轮提问内容');
  assert.equal(track.children[0].classList.contains('question-unloaded'), true, '早期未加载提问带淡色样式');
  assert.equal(track.children[45].classList.contains('question-unloaded'), true);
  assert.equal(track.children[46].classList.contains('question-unloaded'), false, '已加载卡片按 id 去重，不重复且不标未加载');
  assert.match(count.textContent, /\/50$/, '已列全全部问题，不显示截断的 4/4+');

  // 流式期间反复刷新不重复整段重读磁盘。
  clock = 3_600_000;
  for (let i = 0; i < 10; i += 1) nav.refresh();
  assert.equal(invokeCount, 1, '同一会话同一 key 不反复重读磁盘');

  // 点击第 2 问（下标 1，未加载）：自动分页加载（带 { limitTo }，一次不够自动放宽）并滚动定位。
  const clicked = nav.scrollToQuestion(1);
  assert.equal(clicked, true);
  await new Promise(r => setTimeout(r, 10));
  assert.ok(paused >= 1, '加载早期问题前先暂停贴底跟随');
  assert.ok(loadLimits.length >= 2, '合并显示导致一次不够时自动放宽重试: ' + JSON.stringify(loadLimits));
  assert.ok(loadLimits[0] >= 100, '首次按 fromEnd + 上下文通过 { limitTo } 传给分页器');
  assert.equal(nav.getState().activeIndex, 1, '加载后高亮并定位到第 2 问');
  assert.equal(track.children[1].classList.contains('question-unloaded'), false, '已加载后取消未加载标记');
  nav.dispose();
});

test('路径晚到竞态：取索引途中补齐 transcriptPath/codexSid 后先清 inflight 再按新 key 重取，期间沿用旧索引不闪回', async () => {
  const fullList = questionList(buildSearchIndex([
    { id: 'u1', role: 'user', text: '第一问', ts: 1 },
    { id: 'a1', role: 'assistant', text: '答一' },
    { id: 'u2', role: 'user', text: '第二问', ts: 2 },
    { id: 'a2', role: 'assistant', text: '答二' },
    { id: 'u3', role: 'user', text: '第三问', ts: 3 },
    { id: 'a3', role: 'assistant', text: '答三' },
  ]));
  const session = { id: 's-late', transcriptPath: null, codexSid: null, kind: 'codex' };
  const pending = [];
  let fetches = 0;
  let idx;
  idx = createQuestionHistoryIndex({
    activeCardSession: () => session,
    pager: { get: () => ({ more: true, limit: 8, busy: false }) },
    container: () => null,
    invoke: () => { fetches += 1; return new Promise(resolve => pending.push(resolve)); },
    onChange: () => { idx.unloaded(); },
    retryLater: () => 0,
  });

  assert.deepEqual(idx.unloaded(), []);
  assert.equal(fetches, 1);
  // 第一次取索引途中记录路径与 codexSid 补上，key 随之变化。
  session.transcriptPath = 'D:/rollouts/late.jsonl';
  session.codexSid = 'codex-sid-1';
  pending.shift()(fullList);
  await new Promise(r => setTimeout(r, 0));

  assert.equal(fetches, 2, '先清 inflight 再触发重画，新 key 立即重取一次');
  assert.deepEqual(idx.unloaded().map(q => q.id), ['u1', 'u2', 'u3'], '新索引回来前沿用同一会话上一份结果不闪回');
  pending.shift()(fullList);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(fetches, 2, '新 key 成功后不再反复重取');
});

test('读取失败退避与有限自动重试：退避期满主动重取、最多 3 次；退避期间路径补齐立即重取', async () => {
  const fullList = questionList(buildSearchIndex([
    { id: 'u1', role: 'user', text: '问一', ts: 1 },
    { id: 'a1', role: 'assistant', text: '答一' },
  ]));

  // 1) 首次失败，退避期满主动重取成功。
  {
    let retryFn = null;
    let clock = 0;
    let calls = 0;
    let idx;
    idx = createQuestionHistoryIndex({
      activeCardSession: () => ({ id: 's-backoff', transcriptPath: 'p.jsonl', kind: 'claude' }),
      pager: { get: () => ({ more: true, limit: 8, busy: false }) },
      container: () => null,
      invoke: async () => (++calls === 1 ? { error: 'busy' } : fullList),
      onChange: () => idx.unloaded(),
      now: () => clock,
      retryLater: fn => { retryFn = fn; return 1; },
      clearRetry: () => {},
    });
    idx.unloaded();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(calls, 1);
    assert.ok(retryFn, '失败后排期退避重试');
    clock = FAIL_BACKOFF_MS - 100;
    idx.unloaded();
    assert.equal(calls, 1, '退避期内不重复请求');
    clock = FAIL_BACKOFF_MS + 100;
    retryFn();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(calls, 2);
    assert.deepEqual(idx.unloaded().map(q => q.id), ['u1']);
  }

  // 2) 持续失败：同一 key 最多自动重试 3 次；途中路径变化立即重取不等退避。
  {
    const timers = [];
    let calls = 0;
    const session = { id: 's-cap', transcriptPath: null, kind: 'codeagent' };
    let idx;
    idx = createQuestionHistoryIndex({
      activeCardSession: () => session,
      pager: { get: () => ({ more: true, limit: 8, busy: false }) },
      container: () => null,
      invoke: async () => { calls += 1; return { error: 'temporarily unavailable' }; },
      onChange: () => idx.unloaded(),
      now: () => 0,
      retryLater: fn => { timers.push(fn); return timers.length; },
      clearRetry: () => {},
    });
    idx.unloaded();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(calls, 1);
    session.transcriptPath = 'D:/bound/a.jsonl';
    idx.unloaded();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(calls, 2, '路径补齐（key 变化）立即重取，不等退避');

    let clock = 0;
    let capCalls = 0;
    const capTimers = [];
    let capIdx;
    capIdx = createQuestionHistoryIndex({
      activeCardSession: () => ({ id: 's-cap2', transcriptPath: 'D:/bound/b.jsonl', kind: 'claude' }),
      pager: { get: () => ({ more: true, limit: 8, busy: false }) },
      container: () => null,
      invoke: async () => { capCalls += 1; return { error: 'down' }; },
      onChange: () => capIdx.unloaded(),
      now: () => clock,
      retryLater: fn => { capTimers.push(fn); return capTimers.length; },
      clearRetry: () => {},
    });
    capIdx.unloaded();
    await new Promise(r => setTimeout(r, 0));
    for (let i = 0; i < 6 && capTimers.length; i += 1) {
      clock += FAIL_BACKOFF_MS + 100;
      capTimers.shift()();
      await new Promise(r => setTimeout(r, 0));
    }
    assert.equal(capCalls, 4, '同一 key 首次 + 最多 3 次自动重试');
    assert.equal(capTimers.length, 0, '超过上限后不再无限重试');
  }
});

test('主进程 sessionQuestionIndex：真实 CodeAgent / Claude / Codex 记录解析、与 Ctrl+F 共用缓存、交接期空记录不缓存', async t => {
  const root = tempRoot(t, 'qdir-main-');

  // 1) CodeAgent（Claude 格式 jsonl，50 轮对话）+ 与 Ctrl+F 共用整段索引缓存。
  {
    const SID = '33333333-3333-4333-8333-333333333333';
    const configDir = path.join(root, 'acct');
    const cwd = path.join(root, 'proj-ca');
    fs.mkdirSync(cwd, { recursive: true });
    const file = path.join(configDir, 'projects', projectSlugOf(cwd), SID + '.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = [];
    for (let n = 1; n <= 50; n += 1) {
      const ts = new Date(Date.UTC(2026, 11, 30, 1, 0, n)).toISOString();
      lines.push({ type: 'user', uuid: 'ca-u' + n, parentUuid: n > 1 ? 'ca-a' + (n - 1) : null, sessionId: SID, cwd, timestamp: ts, message: { role: 'user', content: `CodeAgent 第 ${n} 问` } });
      lines.push({ type: 'assistant', uuid: 'ca-a' + n, parentUuid: 'ca-u' + n, sessionId: SID, cwd, timestamp: ts, message: { id: 'ca-m' + n, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: `CodeAgent 回答 ${n}` }] } });
    }
    fs.writeFileSync(file, lines.map(x => JSON.stringify(x)).join('\n') + '\n');
    const record = { id: 'hub-qdir-ca', hubId: 'hub-qdir-ca', kind: 'codeagent', cwd, ccSessionId: SID, codeagentConfigDir: configDir };
    let parses = 0;
    const deps = {
      dataDir: root,
      sessionManager: { getSession: () => null },
      getPersistedSessions: () => [record],
      isCodexCliKind: () => false,
      parseClaudeTranscriptToNativeTurns: (...a) => { parses += 1; return parseClaudeTranscriptToNativeTurns(...a); },
      updateSessionTranscriptBinding() {},
      findTranscriptByCCSessionId: (id, _home, roots) => findTranscriptByCCSessionId(id, root, roots || [path.join(root, 'default', 'projects')]),
    };
    const res = await sessionQuestionIndex({ hubSessionId: record.id, ccSessionId: SID, kind: 'codeagent' }, deps);
    assert.equal(res.error, undefined);
    assert.equal(res.totalTurns, 100);
    assert.equal(res.questions.length, 50);
    assert.equal(res.questions[0].text, 'CodeAgent 第 1 问');
    assert.equal(res.questions[49].text, 'CodeAgent 第 50 问');
    assert.equal(res.questions[0].fromEnd, 99);
    assert.equal(res.questions[49].fromEnd, 1);
    assert.equal(parses, 1);

    // 与 Ctrl+F 共用同一份索引缓存，不重复读盘解析。
    const searchRes = await searchSessionTranscript({ hubSessionId: record.id, kind: 'codeagent', query: 'CodeAgent 第 1 问' }, deps);
    assert.equal(searchRes.cached, true);
    assert.equal(searchRes.hits.length, 1);
    assert.equal(parses, 1);
  }

  // 2) Claude 原生 jsonl 记录解析。
  {
    const SID = '44444444-4444-4444-8444-444444444444';
    const file = path.join(root, 'claude-native.jsonl');
    const lines = [];
    for (let n = 1; n <= 12; n += 1) {
      const ts = new Date(Date.UTC(2026, 11, 30, 2, 0, n)).toISOString();
      lines.push({ type: 'user', uuid: 'cl-u' + n, parentUuid: n > 1 ? 'cl-a' + (n - 1) : null, sessionId: SID, cwd: root, timestamp: ts, message: { role: 'user', content: `Claude 提问 ${n}` } });
      lines.push({ type: 'assistant', uuid: 'cl-a' + n, parentUuid: 'cl-u' + n, sessionId: SID, cwd: root, timestamp: ts, message: { id: 'cl-m' + n, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: `Claude 答复 ${n}` }] } });
    }
    fs.writeFileSync(file, lines.map(x => JSON.stringify(x)).join('\n') + '\n');
    const deps = {
      dataDir: root,
      sessionManager: { getSession: () => null },
      getPersistedSessions: () => [{ id: 'hub-qdir-cl', hubId: 'hub-qdir-cl', kind: 'claude', ccSessionId: SID, transcriptPath: file }],
      isCodexCliKind: () => false,
      parseClaudeTranscriptToNativeTurns,
      updateSessionTranscriptBinding() {},
      findTranscriptByCCSessionId: () => file,
    };
    const res = await sessionQuestionIndex({ hubSessionId: 'hub-qdir-cl', transcriptPath: file, ccSessionId: SID, kind: 'claude' }, deps);
    assert.equal(res.error, undefined);
    assert.equal(res.questions.length, 12);
    assert.equal(res.questions[0].text, 'Claude 提问 1');
    assert.equal(res.questions[11].text, 'Claude 提问 12');
  }

  // 3) Codex rollout jsonl 记录解析。
  {
    const file = path.join(root, 'rollout-2026-12-30T03-00-00-codex-qdir.jsonl');
    const lines = [
      { timestamp: '2026-12-30T03:00:00.000Z', type: 'session_meta', payload: { id: 'codex-qdir-1', cwd: root } },
    ];
    for (let n = 1; n <= 15; n += 1) {
      const t1 = new Date(Date.UTC(2026, 11, 30, 3, 0, n * 2)).toISOString();
      const t2 = new Date(Date.UTC(2026, 11, 30, 3, 0, n * 2 + 1)).toISOString();
      lines.push({ timestamp: t1, type: 'event_msg', payload: { type: 'user_message', message: `Codex 提问 ${n}` } });
      lines.push({ timestamp: t2, type: 'event_msg', payload: { type: 'agent_message', message: `Codex 回答 ${n}` } });
      lines.push({ timestamp: t2, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: `Codex 回答 ${n}` } });
    }
    fs.writeFileSync(file, lines.map(x => JSON.stringify(x)).join('\n') + '\n');
    const deps = {
      dataDir: root,
      sessionManager: { getSession: () => null },
      getPersistedSessions: () => [{ id: 'hub-qdir-codex', hubId: 'hub-qdir-codex', kind: 'codex', codexSid: 'codex-qdir-1', transcriptPath: file }],
      transcriptTap: { getCodexRolloutPath: () => file },
      isCodexCliKind: k => k === 'codex',
      parseCodexRolloutToTurns,
      findCodexRolloutBySid: () => file,
      updateSessionTranscriptBinding() {},
    };
    const res = await sessionQuestionIndex({ hubSessionId: 'hub-qdir-codex', transcriptPath: file, kind: 'codex' }, deps);
    assert.equal(res.error, undefined);
    assert.equal(res.questions.length, 15);
    assert.equal(res.questions[0].text, 'Codex 提问 1');
    assert.equal(res.questions[14].text, 'Codex 提问 15');
  }

  // 4) DSH (hub-events) 记录解析。
  {
    const events = [];
    for (let n = 1; n <= 10; n += 1) {
      const at = Date.parse('2026-12-30T04:00:00Z') + n * 10_000;
      events.push(
        { seq: events.length + 1, type: 'turn/start', time: at, data: { turn: n } },
        { seq: events.length + 2, type: 'user/message', time: at + 1, data: { id: 'dsh-u' + n, source: { kind: 'user' }, content: [{ type: 'text', text: `DSH 提问 ${n}` }] } },
        { seq: events.length + 3, type: 'assistant/message', time: at + 4, data: { turn: n, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `DSH 回答 ${n}` }] } } },
        { seq: events.length + 4, type: 'turn/end', time: at + 5, data: { turn: n, reason: { kind: 'completed' } } },
      );
    }
    const dir = path.join(root, 'w', '.dsh', 'hub-events');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'dsh-qdir.jsonl');
    fs.writeFileSync(file, [JSON.stringify({ type: 'ready' }), JSON.stringify({ type: 'bound', sessionId: 'dsh-qdir', events })].join('\n') + '\n');
    const record = { hubId: 'hub-qdir-dsh', id: 'hub-qdir-dsh', kind: 'deepseek-acp', transcriptPath: file };
    const deps = { dataDir: root, sessionManager: { getSession: () => null }, getPersistedSessions: () => [record], isCodexCliKind: () => false };
    const res = await sessionQuestionIndex({ hubSessionId: record.id, transcriptPath: file, kind: 'deepseek-acp' }, deps);
    assert.equal(res.error, undefined);
    assert.equal(res.questions.length, 10);
    assert.equal(res.questions[0].text, 'DSH 提问 1');
    assert.equal(res.questions[9].text, 'DSH 提问 10');
  }

  // 5) 交接期空记录当失败，不把空索引写入缓存（恢复后立即能读到全量）。
  {
    let ready = false;
    const liveSession = {
      id: 'hub-qdir-transient',
      kind: 'deepseek-acp',
      runtimeBackend: 'acp',
    };
    const nativeStub = {
      runtime: { state: 'starting' },
      start: async () => { if (!ready) throw new Error('ACP connecting'); },
      readTranscript: () => (ready
        ? [{ id: 'u1', role: 'user', text: '恢复后第一问', ts: 1 }, { id: 'a1', role: 'assistant', text: '答一' }]
        : []),
    };
    const deps = {
      dataDir: root,
      sessionManager: {
        getSession: id => (id === liveSession.id ? liveSession : null),
        getNativeSession: id => (id === liveSession.id ? nativeStub : null),
      },
      getPersistedSessions: () => [],
      isCodexCliKind: () => false,
    };
    const first = await sessionQuestionIndex({ hubSessionId: liveSession.id, kind: 'deepseek-acp' }, deps);
    assert.ok(first.error, '交接期 connectionError 空记录应按失败返回，不缓存空索引');
    ready = true;
    const second = await sessionQuestionIndex({ hubSessionId: liveSession.id, kind: 'deepseek-acp' }, deps);
    assert.equal(second.error, undefined);
    assert.equal(second.questions.length, 1);
    assert.equal(second.questions[0].text, '恢复后第一问');
  }
});

test('P1-3 回归：先完整剥离 <pasted_content> 与判别超长【Hub 通知】再截 400 字，防止标签裸露与漏过滤', async () => {
  const longBody = '请帮我排查 64TR RZF 调度在边缘小区吞吐下降的原因，' + '背景数据与指标记录。'.repeat(45);
  const pastedQuestion = `<pasted_content>\n${longBody}\n</pasted_content>`;
  const pastedWithId = `<pasted_content id="clip-9">\n带编号长粘贴正文：${'测试详情。'.repeat(90)}\n</pasted_content id="clip-9">`;
  const longHubNotice = `【Hub 通知】\n- 成员交卷：${'详细产出路径与验证结果汇总。'.repeat(35)}\n\n按负责人守则审查交付并推进。`;
  const longPausedNotice = `【Hub 通知】\n- 成员回报：${'详细任务进展与异常说明。'.repeat(35)}\n\nHub 已暂停分配任务（等待确认）`;
  const pastedBridgeReceipt = `<pasted_content>\n【公司回执 A-1234-01 · 第 1 轮】\n${'回执详细说明文本。'.repeat(55)}\n</pasted_content>`;
  const userAskingAboutNotice = '【Hub 通知】是什么意思？';

  const turns = [
    { id: 'u-paste', role: 'user', text: pastedQuestion, ts: 1000 },
    { id: 'a1', role: 'assistant', text: '答1' },
    { id: 'u-paste-id', role: 'user', text: pastedWithId, ts: 2000 },
    { id: 'a2', role: 'assistant', text: '答2' },
    { id: 'u-notice', role: 'user', text: longHubNotice, ts: 3000 },
    { id: 'a3', role: 'assistant', text: '答3' },
    { id: 'u-notice-paused', role: 'user', text: longPausedNotice, ts: 4000 },
    { id: 'a4', role: 'assistant', text: '答4' },
    { id: 'u-bridge', role: 'user', text: pastedBridgeReceipt, ts: 5000 },
    { id: 'a5', role: 'assistant', text: '答5' },
    { id: 'u-normal', role: 'user', text: userAskingAboutNotice, ts: 6000 },
    { id: 'a6', role: 'assistant', text: '答6' },
    { id: 'u-tail', role: 'user', text: '最后一问', ts: 7000 },
    { id: 'a7', role: 'assistant', text: '答7' },
  ];
  const fullList = questionList(buildSearchIndex(turns));

  // 主进程 buildSearchIndex 产物验证：已剥壳、长度 ≤400、超长 Hub 通知标 systemNotice: true。
  const byId = new Map(fullList.questions.map(q => [q.id, q]));
  assert.ok(!byId.get('u-paste').text.includes('<pasted_content>'), '长粘贴提问不得露出 <pasted_content> 标签');
  assert.ok(byId.get('u-paste').text.startsWith('请帮我排查 64TR RZF'));
  assert.equal(byId.get('u-paste').text.length, 400);
  assert.ok(!byId.get('u-paste-id').text.includes('<pasted_content'), '带 id 的长粘贴同样剥壳');
  assert.ok(byId.get('u-paste-id').text.startsWith('带编号长粘贴正文：'));
  assert.equal(byId.get('u-notice').systemNotice, true, '超 400 字交卷通知应在截断前识别为 systemNotice');
  assert.equal(byId.get('u-notice-paused').systemNotice, true, '超 400 字暂停分配通知应在截断前识别为 systemNotice');
  assert.equal(byId.get('u-normal').systemNotice, undefined, '用户手打提问不误判为 systemNotice');
  assert.ok(!byId.get('u-bridge').text.includes('<pasted_content>'), '粘贴态通道回执先剥壳保留首行标记');

  const { doc, win, layout, overlay, root } = makeNavDom();
  const tailCard = new El('div');
  tailCard.classList.add('turn-card', 'user');
  tailCard.dataset.turnId = 'u-tail';
  tailCard.dataset.sessionId = 's-p13';
  tailCard._text = '最后一问';
  overlay.appendChild(tailCard);

  const nav = createCardQuestionNavigator({
    document: doc,
    window: win,
    overlay,
    root,
    layoutElement: layout,
    getActiveSessionId: () => 's-p13',
    getCurrentView: () => 'card',
    getTurnById: id => (id === 'u-tail' ? { id: 'u-tail', role: 'user', text: '最后一问', ts: 7000 } : null),
    getUnloadedQuestions: () => fullList.questions,
    requestAnimationFrame: cb => { cb(); return 1; },
    cancelAnimationFrame: () => {},
  });
  nav.refresh();
  const st = nav.getState();
  const hasBridgeFilter = fs.existsSync(path.join(__dirname, '..', 'core', 'bridge-message-kind.js'));
  if (hasBridgeFilter) {
    assert.equal(st.count, 4, '应只保留 2 条长粘贴提问 + 1 条手打普通提问 + 1 条尾部提问');
    assert.ok(st.summaries[0].startsWith('请帮我排查 64TR RZF'), '目录摘要为脱壳后正文');
    assert.ok(!st.summaries[0].includes('<pasted_content>'));
    assert.ok(st.summaries[1].startsWith('带编号长粘贴正文：'));
    assert.equal(st.summaries[2], userAskingAboutNotice);
    assert.equal(st.summaries[3], '最后一问');
  } else {
    assert.equal(st.count, 5, '公开树无专用过滤模块时保留 2 条长粘贴 + 1 条脱壳回执 + 1 条普通提问 + 1 条尾部提问');
    assert.ok(st.summaries.every(s => !s.includes('<pasted_content')), '公开树下所有长粘贴摘要同样不得露出标签');
    assert.ok(st.summaries[0].startsWith('请帮我排查 64TR RZF'), '目录摘要为脱壳后正文');
    assert.ok(st.summaries[1].startsWith('带编号长粘贴正文：'));
    assert.equal(st.summaries[3], userAskingAboutNotice);
    assert.equal(st.summaries[4], '最后一问');
  }
  nav.dispose();
});

test('P1-1 回归：清爽视图（clean-paper-view.js）完整接入全量历史问题目录、虚拟偏移高亮与点击委托补载', async () => {
  const vm = require('node:vm');
  // 构造支持 clean-paper-view.js 运行的轻量真实 DOM 与 cardQuestionNavigator 联动环境。
  class MiniEl {
    constructor(tag = 'div', ownerDoc = null) {
      this.tagName = String(tag).toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = ownerDoc;
      this.id = '';
      this.classList = new ClassList();
      this.dataset = {};
      this.attrs = new Map();
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.hidden = false;
      this.scrollTop = 0;
      this.scrollHeight = 2000;
      this.clientHeight = 600;
      this.clientWidth = 1400;
      this.offsetTop = 0;
      this.offsetWidth = 200;
      this.offsetHeight = 40;
      this._text = '';
      this._html = '';
      this.listeners = {};
      this.isConnected = true;
      this.style = {
        _props: new Map(),
        setProperty(k, v) { this._props.set(k, v); },
        getPropertyValue(k) { return this._props.get(k) || ''; },
      };
    }
    set className(v) { this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
    get className() { return [...this.classList.set].join(' '); }
    set textContent(v) { this._text = String(v); }
    get textContent() { return this._text; }
    set innerHTML(v) {
      this._html = String(v || '');
      // 仅对 #cp-toc 的 <h5>...</h5><a data-cp-q="i">...</a> 与弹层 button[data-cp-q] 解析最小子节点树。
      this.children = [];
      const h5 = this._html.match(/<h5>([\s\S]*?)<\/h5>/);
      if (h5) {
        const el = new MiniEl('h5', this.ownerDocument);
        el._text = h5[1];
        this.appendChild(el);
      }
      for (const m of this._html.matchAll(/<a\s+data-cp-q="(\d+)"[^>]*>([\s\S]*?)<\/a>/g)) {
        const a = new MiniEl('a', this.ownerDocument);
        a.dataset.cpQ = m[1];
        a._text = m[2];
        this.appendChild(a);
      }
      for (const m of this._html.matchAll(/<button[^>]*data-cp-q="(\d+)"[^>]*>([\s\S]*?)<\/button>/g)) {
        const b = new MiniEl('button', this.ownerDocument);
        b.dataset.cpQ = m[1];
        b._text = m[2];
        this.appendChild(b);
      }
    }
    get innerHTML() { return this._html; }
    get firstChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener() {}
    dispatch(type, event = {}) {
      const ev = { target: this, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...event };
      (this.listeners[type] || []).forEach(fn => fn(ev));
    }
    appendChild(n) {
      if (n.parentNode) {
        const idx = n.parentNode.children.indexOf(n);
        if (idx >= 0) n.parentNode.children.splice(idx, 1);
      }
      this.children.push(n);
      n.parentNode = this;
      n.parentElement = this;
      return n;
    }
    insertBefore(n, ref) {
      if (n.parentNode) {
        const idx = n.parentNode.children.indexOf(n);
        if (idx >= 0) n.parentNode.children.splice(idx, 1);
      }
      const at = ref ? this.children.indexOf(ref) : -1;
      if (at < 0) this.children.push(n);
      else this.children.splice(at, 0, n);
      n.parentNode = this;
      n.parentElement = this;
      return n;
    }
    insertAdjacentElement(_pos, n) { return this.parentElement ? this.parentElement.appendChild(n) : n; }
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
        this.parentElement = null;
      }
    }
    matches(sel) {
      for (const part of sel.split(',').map(s => s.trim())) {
        if (part.startsWith('#') && this.id === part.slice(1)) return true;
        if (part === '[data-cp-q]' && this.dataset.cpQ !== undefined) return true;
        if (part.startsWith('.') && this.classList.contains(part.slice(1))) return true;
      }
      return false;
    }
    closest(sel) {
      for (let cur = this; cur; cur = cur.parentElement) if (cur.matches?.(sel)) return cur;
      return null;
    }
    contains(node) {
      for (let cur = node; cur; cur = cur.parentElement) if (cur === this) return true;
      return false;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      if (sel === ':scope > .turn-card.user:not([data-notice-kind])') {
        return this.children.filter(c => c.classList.contains('turn-card') && c.classList.contains('user') && !c.dataset.noticeKind);
      }
      if (sel === ':scope > .turn-card.user') {
        return this.children.filter(c => c.classList.contains('turn-card') && c.classList.contains('user'));
      }
      if (sel === ':scope > .turn-card') {
        return this.children.filter(c => c.classList.contains('turn-card'));
      }
      const out = [];
      const walk = node => {
        for (const c of node.children) {
          if (sel === '#msg-overlay' && c.id === 'msg-overlay') out.push(c);
          else if (sel === '#cp-toc' && c.id === 'cp-toc') out.push(c);
          else if (sel === '.session-workspace' && c.classList.contains('session-workspace')) out.push(c);
          else if (sel === '.msg-overlay' && c.classList.contains('msg-overlay')) out.push(c);
          else if (sel === '.floating-input-bar.visible' && c.classList.contains('floating-input-bar') && c.classList.contains('visible')) out.push(c);
          else if (sel === '.conversation-user-text,.turn-body' && (c.classList.contains('conversation-user-text') || c.classList.contains('turn-body'))) out.push(c);
          else if (sel === '.cp-more-btn' && c.classList.contains('cp-more-btn')) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    getBoundingClientRect() { return { left: 0, top: this.offsetTop, right: this.clientWidth, bottom: this.offsetTop + 40, width: this.clientWidth, height: 40 }; }
    getClientRects() { return [1]; }
  }

  const docRoot = new MiniEl('html');
  docRoot.dataset.cardStyle = 'clean';
  const body = new MiniEl('body');
  const workspace = new MiniEl('div');
  workspace.className = 'session-workspace';
  const overlay = new MiniEl('div');
  overlay.id = 'msg-overlay';
  overlay.className = 'msg-overlay';
  overlay.clientWidth = 1400;
  overlay.scrollTop = 1400;
  overlay.scrollHeight = 2000;
  overlay.clientHeight = 600;
  const bar = new MiniEl('div');
  bar.className = 'floating-input-bar visible';
  const moreBtn = new MiniEl('button');
  moreBtn.className = 'cp-more-btn';
  bar.appendChild(moreBtn);
  workspace.appendChild(overlay);
  body.appendChild(workspace);
  body.appendChild(bar);
  docRoot.appendChild(body);

  // 仅挂载尾部 4 张用户卡（模拟 50 轮对话首屏分页窗口）。
  for (let n = 47; n <= 50; n += 1) {
    const u = new MiniEl('div');
    u.className = 'turn-card user';
    u.dataset.turnId = 'u' + n;
    u.offsetTop = (n - 46) * 300;
    const tb = new MiniEl('div');
    tb.className = 'turn-body';
    tb.textContent = `第 ${n} 问内容`;
    u.appendChild(tb);
    overlay.appendChild(u);
  }

  const doc = {
    documentElement: docRoot,
    body,
    readyState: 'complete',
    createElement: tag => new MiniEl(tag, doc),
    querySelector: sel => docRoot.querySelector(sel),
    querySelectorAll: sel => docRoot.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  };

  const fullSummaries = Array.from({ length: 50 }, (_, i) => `第 ${i + 1} 问内容`);
  const scrolledTo = [];
  const navStub = {
    getState: () => ({ count: fullSummaries.length, activeIndex: 49, visible: true, summaries: fullSummaries }),
    scrollToQuestion: idx => { scrolledTo.push(idx); return true; },
  };
  const storage = new Map([['hub.cardViewStyle', JSON.stringify({ style: 'clean', by: 'user', at: 1 })]]);
  const sessionsMap = new Map([['s-clean', { id: 's-clean', title: '长对话压测', kind: 'codeagent' }]]);
  const sandbox = {
    document: doc,
    window: null,
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
    ipcRenderer: { invoke: async () => ({ ok: true, forced: 'clean' }) },
    sessions: sessionsMap,
    activeSessionId: 's-clean',
    cardQuestionNavigator: navStub,
    innerWidth: 1440,
    innerHeight: 900,
    performance: { now: () => 0 },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', paddingLeft: '100', paddingRight: '100' }),
    requestAnimationFrame: cb => { cb(); return 1; },
    cancelAnimationFrame: () => {},
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    console,
    require: id => require(path.resolve(__dirname, '..', 'renderer', id)),
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.dispatchEvent = () => {};

  const code = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'clean-paper-view.js'), 'utf8');
  vm.runInNewContext(code, sandbox, { filename: 'renderer/clean-paper-view.js' });
  await new Promise(r => setTimeout(r, 0));

  sandbox.__hubCardViewStyle.refresh();

  // 1) 头部副标题显示全量 50 个问题（而非仅 DOM 里的 4 个）。
  assert.equal(overlay.dataset.cpSub, 'CodeAgent · 50 个问题');

  // 2) 右页边 #cp-toc 列出全部 50 条，且虚拟偏移高亮最后 1 条（索引 49，children[50]）。
  const toc = doc.querySelector('#cp-toc');
  assert.ok(toc && !toc.hidden, '长对话清爽视图应显示右页边本会话目录');
  assert.equal(toc.children.length, 51, '1 个标题 + 50 条问题链接');
  assert.equal(toc.children[1].textContent, '第 1 问内容');
  assert.equal(toc.children[50].textContent, '第 50 问内容');
  assert.equal(toc.children[4].classList.contains('on'), false, '不应错高亮第 4 问（未加虚拟偏移前的旧 bug）');
  assert.equal(toc.children[50].classList.contains('on'), true, '滚到底部应按虚拟偏移高亮第 50 问');

  // 3) 点击第 2 问（未加载早期问题，data-cp-q="1"）委托给 cardQuestionNavigator.scrollToQuestion(1) 触发补载。
  toc.dispatch('click', { target: toc.children[2] });
  assert.deepEqual(scrolledTo, [1], '清爽视图点击早期目录项应委托给 cardQuestionNavigator 补载定位');

  // 4) Ctrl+K 指令面板中的「问题目录」同样显示全量 50 个问题，点击后打开 POPS.toc 弹层列出全部 50 项且点击第 3 问同样委托补载。
  const paletteItems = sandbox.__hubCardViewStyle.buildPaletteItems();
  const tocCmd = paletteItems.find(x => x.label === '问题目录');
  assert.ok(tocCmd, '指令面板包含问题目录入口');
  assert.equal(tocCmd.note, '50 个问题');
  const delayed = [];
  sandbox.setTimeout = fn => { delayed.push(fn); return delayed.length; };
  tocCmd.run();
  while (delayed.length) delayed.shift()();
  const tocPop = body.children.find(c => c.id === 'cp-pop');
  assert.ok(tocPop && tocPop.className.includes('cp-pop-toc'), '指令面板应打开 POPS.toc 弹层');
  assert.ok(tocPop.innerHTML.includes('50 个问题'), 'POPS.toc 弹层标题应显示全量 50 个问题');
  assert.equal(tocPop.children.filter(c => c.dataset.cpQ !== undefined).length, 50, 'POPS.toc 弹层应列出全部 50 项');
  const thirdBtn = tocPop.children.find(c => c.dataset.cpQ === '2');
  tocPop.dispatch('click', { target: thirdBtn });
  assert.deepEqual(scrolledTo, [1, 2], 'POPS.toc 弹层点击早期问题应委托给 cardQuestionNavigator 补载定位');

  // 5) 即使尾部 DOM 只剩 1 张用户卡，只要全量有 50 问，#cp-toc 仍保持可见。
  overlay.children = overlay.children.slice(-1);
  sandbox.__hubCardViewStyle.refresh();
  assert.equal(toc.hidden, false, '尾部仅 1 张用户卡但全量 50 问时不应隐藏目录');
  assert.equal(toc.children[50].classList.contains('on'), true, '单张尾部卡同样按偏移 49 高亮第 50 问');
});

test('P2-1 / P2-2 与 renderer.js 接线核对：分页器重置同步清索引、REVEAL_MAX_ATTEMPTS=24 支持超过 6 轮重度补载、onChange 联动清爽视图', async () => {
  assert.equal(REVEAL_MAX_ATTEMPTS, 24, 'REVEAL_MAX_ATTEMPTS 应放宽至 24 覆盖重度长会话');
  // 实测重度会话需要 8 轮补载（超过旧上限 6 轮）时，新上限 24 轮可一次点中。
  const overlay = new El('overlay');
  let rounds = 0;
  let curLimit = 8;
  const targetCard = new El('div');
  targetCard.classList.add('turn-card', 'user');
  targetCard.dataset.turnId = 'u-heavy';
  targetCard.dataset.sessionId = 's-heavy';
  const pager = {
    PAGE_CARDS: 24,
    get: () => ({ more: rounds < 12, limit: curLimit, busy: false }),
    more: async (_sid, _root, { limitTo }) => {
      rounds += 1;
      curLimit = Math.max(curLimit + 24, limitTo);
      if (rounds === 8) overlay.appendChild(targetCard);
    },
  };
  const qIndex = createQuestionHistoryIndex({
    activeCardSession: () => ({ id: 's-heavy', transcriptPath: 'D:/heavy.jsonl' }),
    pager,
    container: () => overlay,
    invoke: async () => ({ questions: [] }),
    sleep: async () => {},
  });
  const found = await qIndex.reveal({ id: 'u-heavy', fromEnd: 3 });
  assert.equal(found, targetCard, '超过旧 6 轮上限的重度会话应能一次性补载定位');
  assert.equal(rounds, 8);

  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.match(src, /require\('\.\/question-history-index\.js'\)\.createQuestionHistoryIndex/);
  assert.match(src, /getUnloadedQuestions:\s*\(\)\s*=>\s*questionHistoryIndex\.unloaded\(\)/);
  assert.match(src, /revealQuestion:\s*question\s*=>\s*questionHistoryIndex\.reveal\(question\)/);
  assert.match(src, /onChange:\s*\(\)\s*=>\s*\{[\s\S]{0,120}cardQuestionNavigator\.refresh\(\);[\s\S]{0,120}window\.__hubCardViewStyle\?\.refresh\?\.\(\);/);
  assert.match(src, /cardHistoryPager\.reset\(sessionId\);[\s\S]{0,120}questionHistoryIndex\.reset\(sessionId\);/);
  assert.match(src, /qdirKeyAfter\s*!==\s*qdirKeyBefore[\s\S]{0,80}cardQuestionNavigator\.scheduleRefresh\(\)/);
});

test('Opus5.5 中危2回归：带超过 400 字固定规则前缀的通道请求在主进程完整正文上标为 systemNotice，不混入未加载问题目录', () => {
  const longRulePrefix = [
    '你正在公司内网处理协查请求，请严格遵守以下网络与文档规则：',
    '【网络规则】' + '只读查询公司仓库、禁止改动工作区或外传源码片段。'.repeat(18),
    '【PPT 规则】' + '输出结构化结论、禁止照搬敏感路径或内部账号信息。'.repeat(18),
    '',
    '## 成员请求（编号 Q-1230-01，第 1 轮）',
    '请核查今天 423 发版分支是否包含网页入口修复。',
  ].join('\n');
  assert.ok(longRulePrefix.indexOf('## 成员请求') > 500, '真实通道请求标记位于 400 字截断之后');

  const index = buildSearchIndex([
    { id: 'u-chan', role: 'user', text: longRulePrefix, ts: 1000 },
    { id: 'a-chan', role: 'assistant', text: '已核查。', ts: 1001 },
    { id: 'u-real', role: 'user', text: '请帮我总结本轮关键改动', ts: 1002 },
    { id: 'a-real', role: 'assistant', text: '总结如下。', ts: 1003 },
  ]);
  const { questions: qs } = questionList(index);
  assert.equal(qs.length, 2);

  const hasBridgeModule = fs.existsSync(path.join(__dirname, '..', 'core', 'bridge-message-kind.js'));
  if (hasBridgeModule) {
    assert.equal(qs[0].systemNotice, true, '成员仓应在截断前识别 400 字之后的通道请求并标记 systemNotice');
    assert.equal(qs[1].systemNotice, undefined, '正常用户提问不应被标为 systemNotice');
    const { doc, win, layout, overlay, root } = makeNavDom();
    const tailCard = new El('div');
    tailCard.classList.add('turn-card', 'user');
    tailCard.dataset.turnId = 'u-real';
    tailCard.dataset.sessionId = 's-chan';
    tailCard._text = '请帮我总结本轮关键改动';
    overlay.appendChild(tailCard);
    const nav = createCardQuestionNavigator({
      document: doc,
      window: win,
      overlay,
      root,
      layoutElement: layout,
      getActiveSessionId: () => 's-chan',
      getCurrentView: () => 'card',
      getTurnById: id => (id === 'u-real' ? { id: 'u-real', role: 'user', text: '请帮我总结本轮关键改动', ts: 1002 } : null),
      getUnloadedQuestions: () => qs,
      requestAnimationFrame: cb => { cb(); return 1; },
      cancelAnimationFrame: () => {},
    });
    nav.refresh();
    const state = nav.getState();
    assert.deepEqual(state.summaries, ['请帮我总结本轮关键改动'], '未加载通道请求不得混入问题目录');
    nav.dispose();
  } else {
    assert.equal(qs[1].systemNotice, undefined, '公开树剥离通道模块后仍正常产出用户提问索引');
  }
});
