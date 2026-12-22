'use strict';
// 长会话加载更早卡片：每挂一张卡不得把页面上的旧卡再查一遍（千张卡时原来每张要近两千次查找）。
// 断言的是「对旧卡的查找次数」，不断言毫秒。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTurnCardRenderer } = require('../renderer/turn-card-renderer');
const fork = require('../renderer/card-prefix-fork');
const NOW = Date.parse('2026-11-02T08:00:00Z');
const turn = { id: 'latest-answer', role: 'assistant', model: 'Example-V4.1-Flash-128K', ts: NOW - 10000, tsEnd: NOW - 1000, stopReason: 'end_turn', text: '测试回答' };
const session = { kind: 'codeagent', status: 'idle' };
const entry = { at: NOW - 30000, models: [{ name: turn.model, load: '低负载' }] };

// Minimal card DOM interfaces execute the real mount/signature path without Electron.
function fixture() {
  let clock = NOW, usage = entry;
  const timers = [];
  class Element {
    constructor(className = '') {
      this.className = className; this.dataset = {}; this.children = []; this.style = {};
      this.scrollTop = 0; this.scrollHeight = this.clientHeight = 100; this.replaceCount = 0;
      this.classList = { contains: name => this.className.split(' ').includes(name), add() {}, remove() {}, toggle() {} };
    }
    get lastElementChild() { return this.children.at(-1) || null; }
    get previousElementSibling() { const all = this.parentNode?.children; return all?.[all.indexOf(this) - 1] || null; }
    addEventListener() {} removeEventListener() {} scrollIntoView() {} setAttribute(name, value) { this[name] = value; }
    appendChild(child) {
      if (child.parentNode) child.remove();
      this.children.push(child); child.parentNode = child.parentElement = this;
    }
    insertAdjacentElement(_where, child) {
      const parent = this.parentNode;
      parent.children.splice(parent.children.indexOf(this) + 1, 0, child);
      child.parentNode = child.parentElement = parent;
    }
    remove() { if (!this.parentNode) return; this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = this.parentElement = null; }
    replaceChildren(...children) { this.replaceCount += 1; this.children = []; for (const child of children) this.appendChild(child); }
    querySelector(selector) {
      const id = /data-turn-id="([^"]+)"/.exec(selector);
      if (id) return this.children.find(child => child.dataset.turnId === id[1]) || null;
      if (['.turn-model-load', '.turn-who', '.turn-head', '.turn-body'].includes(selector)) {
        for (const child of this.children) {
          if (child.className.split(' ').includes(selector.slice(1))) return child;
          const nested = child.querySelector(selector); if (nested) return nested;
        }
      }
      return null;
    }
    querySelectorAll(selector) {
      if (selector === ':scope > .turn-card') return this.children.filter(child => child.className.split(' ').includes('turn-card'));
      return [];
    }
    set innerHTML(html) {
      const card = new Element(/class="([^"]+)"/.exec(html)?.[1] || '');
      card.dataset.turnId = /data-turn-id="([^"]+)"/.exec(html)?.[1];
      const head = new Element('turn-head'), who = new Element('turn-who'), body = new Element('turn-body');
      head.appendChild(who); card.appendChild(head); card.appendChild(body);
      this.firstElementChild = card;
    }
  }
  const document = { addEventListener() {}, removeEventListener() {}, createElement: () => new Element() };
  const container = new Element();
  const renderer = createTurnCardRenderer({ document, window: {}, root: container, container, bridgeIpc: null,
    getSessionContext: () => session, getCodeAgentUsage: key => key === 'personal' ? usage : null,
    now: () => clock, setTimeout: (callback, ms) => { const timer = { callback, ms }; timers.push(timer); return timer; }, clearTimeout: timer => { if (timer) timer.cleared = true; },
    formatAbsoluteTime: () => 'fixture-time', escapeHtml: value => String(value || ''),
    normalizeMarkdownPathBreaks: value => value, marked: { parse: value => value }, DOMPurify: { sanitize: value => value },
  });
  return { renderer, container, timers, document,
    setClock: value => { clock = value; }, setUsage: value => { usage = value; } };
}

// 页面上已有 n 张旧卡时，往离屏容器挂 10 张更早的卡：旧卡一共被查了几次。
async function stagedLookups(n) {
  const f = fixture();
  for (let i = 0; i < n; i++) f.renderer.mountSessionTurnCard('s', { ...turn, id: 'shown-' + i }, { kind: 'codeagent' });
  await Promise.resolve();
  let lookups = 0;
  for (const card of f.container.children) for (const key of ['querySelector', 'querySelectorAll']) {
    const original = card[key]; card[key] = function (...args) { lookups += 1; return original.apply(this, args); };
  }
  const staging = f.document.createElement('div');
  for (let i = 0; i < 10; i++) { f.renderer.mountSessionTurnCard('s', { ...turn, id: 'older-' + i }, { kind: 'codeagent', container: staging, deferOptimisticReconcile: true }); await Promise.resolve(); }
  assert.equal(staging.children.length, 10);
  assert.equal(f.container.children.at(-1).querySelector('.turn-model-load')?.textContent, '低负载', '最新一张的负载提示还在');
  f.renderer.dispose();
  return lookups;
}
test('往上翻历史：挂更早的卡不再逐张查页面上的旧卡', async () => {
  const few = await stagedLookups(20), many = await stagedLookups(200);
  assert.ok(many <= few + 5, `旧卡 20 张时查 ${few} 次，200 张时查 ${many} 次`);
});

const uuid = i => '22222222-2222-4222-8222-' + String(i).padStart(12, '0');
function actionCards(n) {
  const turns = new Map(); let lookups = 0;
  const cards = Array.from({ length: n }, (_, i) => {
    const id = 'c' + i, classes = new Set();
    let button = { dataset: {}, remove() { button = null; } };
    turns.set(id, { id, role: 'assistant', text: '正文', source: 'claude-transcript', userMessageId: uuid(i) });
    return { dataset: { sessionId: 'hub', turnId: id }, classList: { toggle: (k, on) => (on ? classes.add(k) : classes.delete(k)) },
      querySelector() { lookups += 1; return button; }, get button() { return button; }, set button(b) { button = b; }, classes };
  });
  return { cards, turns, take() { const v = lookups; lookups = 0; return v; } };
}
test('「从此处分支」按钮：没变的卡不再查；状态变化、卡片重画、关掉功能都照常更新', t => {
  fork.setEnabled(true); t.after(() => fork.setEnabled(false));
  const source = { id: 'hub', kind: 'codeagent', status: 'idle', ccSessionId: uuid(9999), transcriptPath: 'D:/x.jsonl' };
  const f = actionCards(300), paint = () => { fork.patchCardActions(f.cards, f.turns, () => source); return f.take(); };
  if (!fork.branchAction(f.turns.get('c0'), source)) return t.skip('夹具会话不支持分支');
  assert.equal(paint(), 300, '第一次每张查一次');
  assert.equal(paint(), 0, '没有变化：一次都不查');
  source.status = 'running'; assert.equal(paint(), 300); assert.ok(f.cards.every(c => c.button.disabled && c.button.title.includes('回答进行中')));
  source.status = 'idle'; paint(); assert.ok(f.cards.every(c => !c.button.disabled));
  // 卡片重画后按钮是新的一份：只重新处理这一张
  f.cards[7].button = { dataset: {}, disabled: true }; fork.forgetCardActions(f.cards[7]);
  assert.equal(paint(), 1); assert.equal(f.cards[7].button.disabled, false);
  fork.setEnabled(false); paint(); assert.ok(f.cards.every(c => c.button === null || c.button.hidden));
});

test('休眠会话分支失败后重新确认可用：按钮恢复，可以再点', async t => {
  fork.setEnabled(true); t.after(() => { fork.configureStatus(null, null); fork.setEnabled(false); });
  const source = { id: 'hub', kind: 'codeagent', status: 'dormant', ccSessionId: uuid(9998), transcriptPath: 'D:/y.jsonl' };
  const f = actionCards(1), card = f.cards[0], paint = () => fork.patchCardActions(f.cards, f.turns, () => source);
  const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  fork.configureStatus(async () => ({ ok: true }), paint);
  paint(); await settle(); assert.equal(card.button.disabled, false, '确认过可用');
  card.button.closest = sel => (sel === '.turn-card' ? card : null);
  card.button.parentElement = {};
  await fork.forkBeforeTurn({ turn: f.turns.get('c0'), session: source, button: card.button, notify() {}, selectSession() {}, invoke: async () => ({ ok: false, message: '记录无法安全截断' }) });
  await settle(); paint();
  assert.equal(card.button.disabled, false, '重新确认可用后恢复');
});
