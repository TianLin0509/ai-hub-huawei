'use strict';
// 更新或重开 Hub 后接回旧会话，后台可能给出新的会话编号，记录文件路径还可能更晚才到。卡片只取最新一轮的实时刷新
// 碰上身份变化，会把旧回复从页面上清掉且不再补回。这里跑 renderer.js 里真实的加载函数和真实的卡片缓存模块，页面节点与读记录接口是替身。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const rendererDir = path.join(__dirname, '../renderer');
const source = fs.readFileSync(path.join(rendererDir, 'renderer.js'), 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('async function loadSessionHistoryToOverlay('), end = source.indexOf('window._loadSessionHistoryToOverlay = ');
assert.ok(start >= 0 && end > start, '找到真实加载函数');
const { createCardHistoryViews } = require('../renderer/card-history-views');
// 认领待发气泡用 turn-card-renderer.js 里的真实函数，不写替身：正式的问题卡到了，气泡要让位。
const cardSource = fs.readFileSync(path.join(rendererDir, 'turn-card-renderer.js'), 'utf8').replace(/\r\n/g, '\n');
const claimSource = cardSource.slice(cardSource.indexOf('function reconcileOptimisticUserCards('), cardSource.indexOf('function reconcileCommandUserCards('));
assert.ok(claimSource.length > 200, '找到真实认领函数');
const realClaim = overlay => new Function('require', 'overlay', 'win', 'isCodeAgentKind', 'getSessionContext', 'reconciledUserIds', 'optimisticUserAliases',
  claimSource + '\nreturn reconcileOptimisticUserCards;')(id => /message-disclosure-state/.test(id) ? { carry() {} } : require(path.join(rendererDir, id)),
  () => overlay, {}, require('../core/ai-kinds').isCodeAgentKind, () => null, new Set(), new Map());

class Node {
  constructor(cls = '') { Object.assign(this, { cls, children: [], dataset: {}, style: {}, parentNode: null, scrollTop: 0, scrollHeight: 0, clientHeight: 0 }); }
  get classList() { return { contains: name => this.cls.split(' ').includes(name), add() {}, remove() {} }; }
  matches() { return false; }
  set innerHTML(html) { this.replaceChildren(); if (/msg-overlay-placeholder/.test(html)) this.appendChild(new Node('msg-overlay-placeholder')); }
  insertBefore(node, before) {
    for (const child of node.fragment ? node.children.slice() : [node]) {
      child.remove(); child.parentNode = this;
      const at = before ? this.children.indexOf(before) : -1;
      if (at < 0) this.children.push(child); else this.children.splice(at, 0, child);
    }
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
  replaceChildren(...nodes) { for (const child of this.children) child.parentNode = null; this.children = []; this.append(...nodes); }
  remove() { if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; }
  querySelectorAll(selector) {
    const id = selector.match(/data-turn-id="([^"]+)"/)?.[1];
    return this.children.filter(child => /placeholder/.test(selector) ? child.cls.includes('placeholder')
      : /\.turn-card/.test(selector) && child.cls.includes('turn-card') && (!id || child.dataset.turnId === id)
        && (!/\.user/.test(selector) || child.cls.includes('user')) && (!/optimistic/.test(selector) || child.dataset.optimistic === 'true'));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  scrollIntoView() {}
}

function openHub(session) {
  const overlay = new Node(), reads = [], turns = [], failures = [], during = [];
  const window = { _sessionTurns: new Map(), _phonePromptsLoaded: new Set(['s1', 's2']), getSelection: () => null };
  const document = { getElementById: id => id === 'msg-overlay' ? overlay : null, createElement: () => new Node(),
    createDocumentFragment: () => Object.assign(new Node(), { fragment: true }), querySelector: () => null, querySelectorAll: () => [] };
  const stub = new Proxy(function () {}, { get: (_t, key) => key === 'then' ? undefined : key === Symbol.toPrimitive ? () => '' : stub, apply: () => undefined });
  const real = /card-history-views|card-snapshot-order|acp-card-order|older-page-order/;
  const claim = realClaim(overlay);
  const scope = {
    window, document, console: { warn() {}, log() {} }, CSS: { escape: value => value }, performance: { now: () => 0 }, setTimeout, clearTimeout,
    Date, Math, Map, Set, Array, Object, String, Number, JSON, Promise, Error, Infinity, undefined,
    sessions: new Map([['s1', session], ['s2', { id: 's2', kind: 'codeagent', runtimeBackend: 'acp', ccSessionId: 'other' }]]),
    activeSessionId: 's1', currentView: 'card', _cardHistoryHydratedSid: null,
    isNativeSession: () => true, isCodexKind: () => false, _isCardOverlayAtBottom: () => true, cardContentSkip: () => ({ sweep() {} }),
    require: id => /simple-chat-display/.test(id) ? { displayChatTurns: list => list } : real.test(id) ? require(path.join(rendererDir, id)) : stub,
    cardHistoryPager: { INITIAL_CARDS: 8, PAGE_CARDS: 24, get: () => ({ limit: 8 }), reset() {}, render() {} },
    ipcRenderer: { invoke: async (_name, { hubSessionId, opts }) => {
      reads.push(opts.latestTurn ? 'latest' : 'page');
      during.shift()?.();
      const failure = failures.shift();
      if (failure === 'throw') throw new Error('读取中断');
      if (failure) return { turns: [], error: failure, transcriptPath: null };
      const all = hubSessionId === 's1' ? turns : [{ id: 'z', round: 'z', role: 'assistant', text: '别的会话' }];
      const picked = opts.latestTurn ? all.filter(turn => turn.round === all.at(-1).round) : all.slice(-opts.limit);
      // 共享后台会话的卡片编号带着会话编号（core/codex-native-transcript.js）：换号后，同一轮读回来是新的卡片编号。
      return { turns: picked.map(turn => ({ ...turn, id: session.ccSessionId + ':' + turn.id })), transcriptPath: null };
    } },
    turnCardRenderer: new Proxy({ reconcileOptimisticUserCards: claim }, { get: (t, key) => key in t ? t[key] : () => undefined }),
    mountSessionTurnCard(sid, turn, { container, before, deferOptimisticReconcile, kind }) {
      window._sessionTurns.set(turn.id, turn);
      if (turn.role === 'user' && !deferOptimisticReconcile && !container.children.some(card => card.dataset.turnId === turn.id)) claim(sid, [turn], { container, kind });
      const shown = container.children.find(card => card.dataset.turnId === turn.id);
      if (shown) return shown;
      const card = new Node('turn-card ' + turn.role); card.dataset.turnId = turn.id; card.text = turn.text;
      container.insertBefore(card, before || null); return card;
    },
  };
  scope.cardHistoryViews = createCardHistoryViews({ document, getTurns: () => window._sessionTurns, setTurns: next => { window._sessionTurns = next; }, clearSignatures() {} });
  const env = new Proxy(scope, { has: (_t, key) => typeof key === 'string', get: (t, key) => key === Symbol.unscopables ? undefined : key in t ? t[key] : stub });
  scope.loadSessionHistoryToOverlay = new Function('env', `with (env) { ${source.slice(start, end)}\nreturn loadSessionHistoryToOverlay; }`)(env);
  return {
    session, reads, overlay, failures, during,
    say(round, role, receipt) { turns.push({ id: round + role, round, role, ts: Date.now() + turns.length * 10, text: (role === 'user' ? '问' : '答') + round, ...(receipt ? { clientSubmissionId: receipt } : {}) }); },
    open: () => scope.loadSessionHistoryToOverlay('s1'),
    live: () => scope.loadSessionHistoryToOverlay('s1', { incremental: true, parseOpts: { latestTurn: true, limit: Infinity } }),
    backfill: () => scope.loadSessionHistoryToOverlay('s1', { incremental: true }), // 每轮答完的补读
    shown: () => overlay.querySelectorAll(':scope > .turn-card').map(card => card.text),
  };
}
const reattached = () => ({ id: 's1', kind: 'codeagent', runtimeBackend: 'acp', ccSessionId: 'ses_old', transcriptPath: 'D:\\p\\ses_old.jsonl' });
async function withOldReply(session = reattached()) {
  const hub = openHub(session);
  hub.say('旧', 'user'); hub.say('旧', 'assistant');
  await hub.open(); assert.deepEqual(hub.shown(), ['问旧', '答旧']);
  return hub;
}
const ALL = ['问旧', '答旧', '问新', '答新'];

test('接回后换了会话编号：下一笔只取最新一轮的刷新不清掉旧回复', async () => {
  const hub = await withOldReply();
  hub.session.ccSessionId = 'ses_new';
  hub.say('新', 'user'); hub.say('新', 'assistant');
  await hub.live();
  assert.deepEqual(hub.shown(), ALL);
});

test('答完补读之后身份又变一次（记录文件路径晚到）：旧回复仍在', async () => {
  const hub = await withOldReply();
  hub.session.ccSessionId = 'ses_new';
  hub.say('新', 'user'); await hub.live();
  hub.say('新', 'assistant'); await hub.live(); await hub.backfill();
  assert.deepEqual(hub.shown(), ALL);
  hub.session.transcriptPath = 'D:\\p\\ses_new.jsonl';
  await hub.live();
  assert.deepEqual(hub.shown(), ALL);
});

test('休眠时旧卡已画好，接回途中才换编号：读回来的同一轮不再画第二遍', async () => {
  for (const refresh of ['open', 'live', 'backfill']) {
    const hub = await withOldReply();
    hub.during.push(() => { hub.session.ccSessionId = 'ses_new'; });
    await hub[refresh]();
    assert.deepEqual(hub.shown(), ['问旧', '答旧'], refresh);
    hub.say('新', 'user'); hub.say('新', 'assistant');
    await hub.live(); await hub.backfill();
    assert.deepEqual(hub.shown(), ALL, refresh);
  }
});

test('接回途中换编号时，刚发出的气泡留住，命令气泡不留', async () => {
  const hub = await withOldReply();
  addBubble(hub, '刚发的'); addBubble(hub, '/clear');
  hub.during.push(() => { hub.session.ccSessionId = 'ses_new'; });
  await hub.live();
  assert.deepEqual(hub.shown(), ['问旧', '答旧', '刚发的']);
});

function addBubble(hub, text, receipt) {
  const bubble = new Node('turn-card user'); bubble.text = text;
  Object.assign(bubble.dataset, { optimistic: 'true', sessionId: 's1', turnId: 'optimistic-' + text, optimisticText: text, submittedAt: String(Date.now()), ...(receipt ? { clientSubmissionId: receipt } : {}) });
  hub.overlay.appendChild(bubble);
}

test('终端会话发 /clear 换了编号：没带提交号的命令气泡由正式命令卡接替，不显示两张', async () => {
  const hub = await withOldReply();
  addBubble(hub, '/clear');
  hub.session.ccSessionId = 'ses_new'; hub.failures.push('throw');
  await hub.live(); assert.ok(!hub.shown().includes('/clear'));
  await hub.live();
  assert.deepEqual(hub.shown(), ['问旧', '答旧']);
});

test('身份变化时，用户刚发出、还没进记录的气泡留在最后，不和旧卡一起消失', async () => {
  const hub = await withOldReply();
  addBubble(hub, '刚发的');
  hub.session.ccSessionId = 'ses_new';
  await hub.live();
  assert.deepEqual(hub.shown(), ['问旧', '答旧', '刚发的']);
});

for (const [name, failure] of [['读取报错一次', 'throw'], ['新记录文件还没生成', 'ENOENT: no such file']]) {
  test(`身份变化后的整页读取没成（${name}）：下一笔刷新接着读整页，旧回复补得回来，之后不再多读`, async () => {
    const hub = await withOldReply();
    hub.session.ccSessionId = 'ses_new'; hub.say('新', 'user'); hub.say('新', 'assistant');
    hub.failures.push(failure);
    await hub.live(); await hub.live();
    assert.deepEqual(hub.shown(), ALL);
    await hub.live(); await hub.live();
    assert.deepEqual(hub.reads, ['page', 'page', 'page', 'latest', 'latest']);
  });
}

test('身份没变，或新会话第一次拿到编号：照旧只取最新一轮，不多读整页', async () => {
  for (const [session, change] of [[reattached(), () => {}],
    [{ ...reattached(), ccSessionId: null, transcriptPath: null }, s => { s.ccSessionId = 'ses_first'; s.transcriptPath = 'D:\\p\\ses_first.jsonl'; }]]) {
    const hub = await withOldReply(session);
    change(session); hub.say('新', 'user'); hub.say('新', 'assistant');
    await hub.live(); await hub.live();
    assert.deepEqual(hub.shown(), ALL);
    assert.deepEqual(hub.reads, ['page', 'latest', 'latest']);
  }
});

for (const receipt of ['', 'send-1']) {
  const named = receipt ? '带提交号' : '不带提交号';
  test(`刚发的一句在重读时已进记录（${named}）：正式卡接替气泡，不显示两张`, async () => {
    // 刷新读取途中换了编号
    const midway = await withOldReply();
    addBubble(midway, '问新', receipt);
    midway.during.push(() => { midway.session.ccSessionId = 'ses_new'; midway.say('新', 'user', receipt); });
    await midway.live();
    assert.deepEqual(midway.shown(), ['问旧', '答旧', '问新']);
    // 换号后首次整页读取没成，下一笔刷新时已进记录
    const retried = await withOldReply();
    addBubble(retried, '问新', receipt);
    retried.session.ccSessionId = 'ses_new'; retried.failures.push('throw');
    await retried.live();
    assert.ok(retried.shown().includes('问新'), '没读成时气泡还在');
    retried.say('新', 'user', receipt); retried.say('新', 'assistant');
    await retried.live(); await retried.backfill();
    assert.deepEqual(retried.shown(), ALL);
  });
}

test('切走会话不缓存 DSH 临时排队按钮，保留其他气泡',()=>{
  const overlay=new Node(),session={id:'a',kind:'deepseek-acp',runtimeBackend:'acp'};
  const views=createCardHistoryViews({document:{getElementById:()=>overlay,
    createDocumentFragment:()=>Object.assign(new Node(),{fragment:true})},getTurns:()=>[],setTurns(){},clearSignatures(){}});
  views.activate(session);views.markHydrated(session);
  const queued=new Node(),normal=new Node();
  queued.dataset.optimistic=normal.dataset.optimistic='true';
  queued.dataset.dshQueue='true';
  queued.querySelector=s=>s==='[data-dsh-queue]'?{}:null;
  normal.querySelector=()=>null;
  overlay.append(queued,normal);
  views.activate({id:'b'});
  views.activate(session);
  assert.equal(overlay.children.includes(normal),true);
  assert.equal(overlay.children.includes(queued),false);
});
