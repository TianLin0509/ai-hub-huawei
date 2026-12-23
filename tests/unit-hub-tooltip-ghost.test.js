'use strict';
// 悬停提示残影（2026-12-08）：锚点在卡片显示期间被移除 / 隐藏时卡片要自己收起；超高卡片不夹到屏幕顶端；
// 权限确认条的 title 不再塞整段 JSON。
const test = require('node:test');
const assert = require('node:assert/strict');
const { installHubTooltip, placement, clipTip, SHOW_DELAY, ANCHOR_CHECK_MS } = require('../renderer/hub-tooltip');

class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase(); this.attrs = {}; this.children = []; this.parent = null; this.dataset = {}; this.style = { setProperty() {} };
    this.hidden = false; this._text = ''; this.visible = true;
    const set = new Set(); this.classList = { add: c => set.add(c), remove: c => set.delete(c), toggle: (c, on) => (on ? set.add(c) : set.delete(c)), contains: c => set.has(c) };
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  hasAttribute(k) { return k in this.attrs; }
  removeAttribute(k) { delete this.attrs[k]; }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  append(...cs) { cs.forEach(c => this.appendChild(c)); }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
  contains(n) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
  closest(sel) {
    for (let x = this; x && x.tagName; x = x.parent) {
      if (sel.includes('[title]') && (x.hasAttribute('title') || x.hasAttribute('data-hub-tip'))) return x;
    }
    return null;
  }
  matches() { return false; }
  get isConnected() { let x = this; while (x.parent) x = x.parent; return x.isRoot === true; }
  getClientRects() { return this.visible && this.isConnected ? [{}] : []; }
  getBoundingClientRect() { return this.rect || { left: 1300, right: 1330, top: 6, bottom: 30, width: 30, height: 24 }; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
}

function setup() {
  const root = new El('html'); root.isRoot = true; root.clientWidth = 1440; root.clientHeight = 900;
  const body = root.appendChild(new El('body'));
  const handlers = {};
  const doc = { documentElement: root, body, createElement: t => new El(t), addEventListener: (t, fn) => { handlers[t] = fn; } };
  let now = 0; const timers = new Map(); let seq = 0;
  const setT = (fn, ms, every = 0) => { const id = ++seq; timers.set(id, { fn, at: now + ms, every }); return id; };
  const clock = {
    setTimeoutFn: (fn, ms) => setT(fn, ms), clearTimeoutFn: id => timers.delete(id),
    setIntervalFn: (fn, ms) => setT(fn, ms, ms), clearIntervalFn: id => timers.delete(id),
  };
  const advance = ms => {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, t] = due; now = t.at;
      if (t.every) t.at += t.every; else timers.delete(id);
      t.fn();
    }
    now = end;
  };
  const tip = installHubTooltip(doc, { win: null, ...clock });
  const hover = el => { handlers.mouseover({ target: el }); advance(SHOW_DELAY + 1); };
  return { doc, body, tip, hover, advance, timers };
}

test('1100 双屏：本侧提示条出现就收起调高提示，收条后保留原文，另一侧不受影响', () => {
  const { doc, body, tip, hover, advance } = setup();
  doc.documentElement.clientWidth = 1100;
  const { mountComposerSize } = require('../renderer/composer-size');
  function pane(shown) {
    const grip = new El('div'), strip = new El('div');
    strip.hidden = !shown;
    grip.addEventListener = () => {};
    Object.defineProperty(grip,'title',{get(){ return this.getAttribute('title') || ''; },set(v){ this.setAttribute('title', v); }});
    const create = doc.createElement;
    doc.createElement = () => grip;
    let sync = () => {}, disconnected = false;
    const size = mountComposerSize({
      document:doc, storage:{getItem:()=>null}, input:{},
      host:{closest:()=>body,prepend:el=>body.appendChild(el),_resendStrip:{element:strip}},
      window:{ResizeObserver:class {observe(){} disconnect(){}},MutationObserver:class {
        constructor(fn){sync=fn;}
        observe(el,opts){assert.equal(el,strip);assert.deepEqual(opts.attributeFilter,['hidden']);}
        disconnect(){disconnected=true;}
      }}
    });
    doc.createElement = create;
    return {grip,set(visible){strip.hidden=!visible;sync()},close(){size.dispose();assert.ok(disconnected)}};
  }
  const right=pane(false), left=pane(true), g=right.grip;
  // 实测 1100×900 右调高条弹出时覆盖“重发”和“查看后台”的中心。
  g.rect={left:718,top:567.2,right:1080,bottom:576.2,width:362,height:9};
  g.dataset.tipSide=g.getAttribute('data-tip-side');
  tip.element.rect={width:171.6,height:31.8};
  const pos=placement(g.rect,tip.element.rect,{width:1100,height:900},g.dataset.tipSide);
  for(const x of [1018,1006]) assert.ok(x>=pos.x&&x<pos.x+171.6&&550>=pos.y&&550<pos.y+31.8);
  const original=g.title;
  hover(g);assert.equal(tip.anchor,g);assert.equal(tip.element.hidden,false);
  assert.equal(g.getAttribute('data-hub-tip'),original);
  left.set(true);assert.equal(tip.anchor,g);
  right.set(true);
  assert.equal(tip.element.hidden,true,'左、右本侧提示条不得被已弹出的调高提示挡住');
  for(const h of [left.grip,g]) {
    hover(h);advance(500);assert.equal(tip.anchor,null);assert.equal(h.title,'');
    assert.equal(h.hasAttribute('data-hub-tip'),false);
  }
  right.set(false);assert.equal(g.title,'','指针仍在时不能触发原生提示');
  hover(g);assert.equal(tip.anchor,g);assert.equal(tip.element.textContent,original);
  tip.hide();assert.equal(g.title,original);
  right.set(true);right.set(false);hover(g);assert.equal(tip.element.textContent,original);
  right.close();left.close();
});

test('锚点（权限确认条）在卡片显示期间被移除：0.5 秒内收起，计时器随之停掉', () => {
  const { body, tip, hover, advance, timers } = setup();
  const strip = body.appendChild(new El('span'));
  strip.setAttribute('title', 'cat > a.py <<EOF');
  hover(strip);
  assert.equal(tip.element.hidden, false, '悬停后卡片出现');
  assert.equal(tip.anchor, strip);
  strip.remove(); // 确认后整行被重绘移除，收不到 mouseout
  advance(500);
  assert.equal(tip.element.hidden, true, '锚点移除后 0.5 秒内卡片收起');
  assert.equal(tip.anchor, null);
  assert.equal(timers.size, 0, '收起后不再留计时器');
  assert.ok(ANCHOR_CHECK_MS <= 500);
});

test('锚点被隐藏（display:none）同样收起；锚点还在时卡片不受影响', () => {
  const { body, tip, hover, advance } = setup();
  const dot = body.appendChild(new El('span'));
  dot.setAttribute('title', '会话状态：运行中');
  hover(dot);
  advance(2000);
  assert.equal(tip.element.hidden, false, '锚点还在且可见，卡片保持');
  dot.visible = false;
  advance(ANCHOR_CHECK_MS + 1);
  assert.equal(tip.element.hidden, true);
  assert.equal(dot.getAttribute('title'), '会话状态：运行中', '收起时 title 原样还回');
});

test('超长文字：卡片样式限高可滚动；四边都放不下时留在锚点一侧并限高，不夹到屏幕顶端', () => {
  const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'renderer', 'styles', 'hub-tooltip.css'), 'utf8');
  assert.match(css, /\.hub-tip \{[^}]*max-height: min\(60vh, 420px\)[^}]*overflow-y: auto/);
  const view = { width: 1440, height: 900 };
  const anchor = { left: 600, right: 640, top: 600, bottom: 624, width: 40, height: 24 };
  const pos = placement(anchor, { width: 1400, height: 1200 }, view);
  assert.equal(pos.side, 'top', '上方空间更大');
  assert.ok(pos.maxHeight > 0 && pos.maxHeight <= 600 - 10 - 8);
  assert.equal(pos.y + Math.min(1200, pos.maxHeight), 600 - 10, '卡片底边贴着锚点上方，而不是顶到 y=8 再往下盖');
  const low = placement({ ...anchor, top: 40, bottom: 64 }, { width: 1400, height: 1200 }, view);
  assert.equal(low.side, 'bottom');
  assert.equal(low.y, 64 + 10);
  // 放得下时行为不变（没有 maxHeight）
  assert.equal(placement(anchor, { width: 300, height: 100 }, view).maxHeight, undefined);
});

test('clipTip：最多 8 行、约 200 字，超出用「…」收尾；短文字原样', () => {
  assert.equal(clipTip('npm test'), 'npm test');
  const long = clipTip('x'.repeat(5000));
  assert.equal(long.length, 201); assert.ok(long.endsWith('…'));
  const many = clipTip(Array.from({ length: 30 }, (_, i) => 'line' + i).join('\n'));
  assert.equal(many.split('\n').length, 8); assert.ok(many.endsWith('…'));
});

test('CodeAgent 权限确认条的 title 只放命令首行，不再是整段 JSON', () => {
  const { createCodexNativeControls } = require('../renderer/codex-native-controls');
  class N {
    constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attrs = {}; this._text = ''; this.classList = { toggle() {}, contains: () => false }; }
    setAttribute(k, v) { this.attrs[k] = v; }
    append(...cs) { for (let c of cs) { if (typeof c === 'string') { const t = new N('#text'); t._text = c; c = t; } c.parent = this; this.children.push(c); } }
    prepend(c) { c.parent = this; this.children.unshift(c); }
    insertBefore(c) { this.append(c); }
    addEventListener() {}
    querySelectorAll() { return []; }
    get childElementCount() { return this.children.length; }
    get lastElementChild() { return this.children.at(-1); }
    remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  }
  const d = { createElement: t => new N(t), activeElement: null };
  const controls = createCodexNativeControls({ sessionId: 's1', document: d, invoke: async () => ({ ok: true }) });
  const heredoc = "cat > /tmp/x.py <<'EOF'\n" + 'print(1)\n'.repeat(400) + 'EOF';
  controls.update({ runtimeBackend: 'acp', codeagentRunMode: 'serve', nativeRuntime: { connection: 'connected', state: 'waiting', epoch: 1, requests: [{
    id: 'r1', method: 'session/request_permission',
    params: { toolCall: { title: 'Bash · cat', rawInput: { command: heredoc } }, options: [{ optionId: 'a', kind: 'allow_once', name: '允许' }] } }] } });
  const deep = el => [el, ...(el.children || []).flatMap(deep)];
  const q = deep(controls.element).find(e => e.className === 'native-strip-text native-quiet-question');
  assert.ok(q, '渲染出权限确认条');
  assert.equal(q.title, "cat > /tmp/x.py <<'EOF'");
});

test('Claude 权限卡参数的 title 截断到约 200 字', () => {
  const live = require('../renderer/turn-live-status');
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const request = { id: 'r1', epoch: 1, method: 'claude/requestApproval', params: { toolName: 'Bash' },
    raw: { tool_name: 'Bash', input: { command: 'echo ' + 'y'.repeat(3000) } } };
  const html = live.renderPermBoxes({ requests: [request] }, esc);
  const title = html.match(/<code title="([^"]*)">/)[1];
  assert.ok(title.length <= 201 + 10, '去掉转义后不超过约 200 字：' + title.length);
  assert.ok(title.endsWith('…'));
  assert.match(html, /turn-perm-full/, '完整命令仍在卡片的展开区里');
});
