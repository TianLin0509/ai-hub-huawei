'use strict';
// 清爽卡片视图：思考块折叠状态在流式原地更新时不能被抹掉（#2654）。
// 清爽视图给卡片根挂 cp-think-open、给思考时间线挂 cp-folded 和 data-cp-label；渲染器产出的新卡里没有这些，
// 段落级原地更新（card-morph）按新卡同步属性时要保留它们，否则流式期间思考块反复展开、收起。
const test = require('node:test');
const assert = require('node:assert/strict');
const morph = require('../renderer/card-morph');

// 最小 DOM：只实现 card-morph 用到的接口（仓里没有 jsdom）
class Text {
  constructor(data) { this.nodeType = 3; this.data = data; this.parentNode = null; }
  isEqualNode(o) { return !!o && o.nodeType === 3 && o.data === this.data; }
  replaceWith(n) { replace(this, n); }
  remove() { detach(this); }
  after(n) { insertAt(this.parentNode, n, this.parentNode.childNodes.indexOf(this) + 1); }
}
class El {
  constructor(tag, attrs = {}, children = []) {
    this.nodeType = 1; this.tagName = tag.toUpperCase(); this.parentNode = null; this._a = new Map(); this.childNodes = [];
    for (const [k, v] of Object.entries(attrs)) this._a.set(k, v);
    for (const c of children) this.appendChild(c);
  }
  get attributes() { return Array.from(this._a, ([name, value]) => ({ name, value })); }
  getAttribute(n) { return this._a.has(n) ? this._a.get(n) : null; }
  setAttribute(n, v) { this._a.set(n, String(v)); }
  removeAttribute(n) { this._a.delete(n); }
  hasAttribute(n) { return this._a.has(n); }
  get classList() { const list = () => (this.getAttribute('class') || '').split(/\s+/).filter(Boolean); return { contains: c => list().includes(c) }; }
  querySelector() { return null; }
  appendChild(c) { insertAt(this, c, this.childNodes.length); return c; }
  insertBefore(n, ref) { insertAt(this, n, ref ? this.childNodes.indexOf(ref) : this.childNodes.length); }
  isEqualNode(o) {
    if (!o || o.nodeType !== 1 || o.tagName !== this.tagName || o._a.size !== this._a.size) return false;
    for (const [k, v] of this._a) if (o.getAttribute(k) !== v) return false;
    return o.childNodes.length === this.childNodes.length && this.childNodes.every((c, i) => c.isEqualNode(o.childNodes[i]));
  }
  replaceWith(n) { replace(this, n); }
  remove() { detach(this); }
  after(n) { insertAt(this.parentNode, n, this.parentNode.childNodes.indexOf(this) + 1); }
}
function detach(n) { if (n.parentNode) { const p = n.parentNode; p.childNodes.splice(p.childNodes.indexOf(n), 1); n.parentNode = null; } }
function insertAt(p, n, i) { detach(n); p.childNodes.splice(i, 0, n); n.parentNode = p; }
function replace(old, n) { const p = old.parentNode; const i = p.childNodes.indexOf(old); detach(old); insertAt(p, n, i); }

function card(rootClass, tlAttrs, text) {
  const p = new El('p', {}, [new Text(text)]);
  const tl = new El('div', tlAttrs, [p]);
  return { root: new El('div', { class: rootClass, 'data-session-id': 's1' }, [tl]), tl, p };
}

test('清爽视图挂的 cp- 类与 data-cp- 属性在原地更新后保留，文字照常更新', () => {
  const old = card('turn-card assistant cp-think-open', { class: 'chat-progress-timeline cp-folded', 'data-cp-label': '思考' }, 'a');
  const next = card('turn-card assistant', { class: 'chat-progress-timeline' }, 'ab');
  morph.syncRootAttributes(old.root, next.root, ['data-session-id']);
  morph.morphCardChildren(old.root, next.root);
  assert.ok(old.root.classList.contains('cp-think-open'), '卡片根的 cp-think-open 被抹掉');
  assert.ok(old.tl.classList.contains('cp-folded'), '思考时间线的 cp-folded 被抹掉');
  assert.equal(old.tl.getAttribute('data-cp-label'), '思考', 'data-cp-label 被删掉');
  assert.equal(old.root.childNodes[0], old.tl, '时间线应原地保留');
  assert.equal(old.p.childNodes[0].data, 'ab');
});

test('经典视图（无 cp- 状态）：渲染器自己的类照常按新卡同步，不多留旧类', () => {
  const old = card('turn-card assistant streaming', { class: 'chat-progress-timeline running', 'data-x': '1' }, 'a');
  const next = card('turn-card assistant', { class: 'chat-progress-timeline' }, 'ab');
  morph.syncRootAttributes(old.root, next.root, ['data-session-id']);
  morph.morphCardChildren(old.root, next.root);
  assert.equal(old.root.getAttribute('class'), 'turn-card assistant');
  assert.equal(old.tl.getAttribute('class'), 'chat-progress-timeline');
  assert.equal(old.tl.hasAttribute('data-x'), false);
});
