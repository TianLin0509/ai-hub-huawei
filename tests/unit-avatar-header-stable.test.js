'use strict';
// 分身页头按钮位置固定（2026-12-04，实测发现打开分身页立刻点「蒸馏自己」会误点到「全部暂停」）：
// 数据没回来时「新建分身」「全部暂停」用看不见、点不到的占位先占住位置；「全部暂停」放最右并与常用按钮隔开。
const assert = require('node:assert/strict');
const test = require('node:test');
const { createAvatarPage } = require('../renderer/avatar-page.js');

function fakeDom() {
  const el = tag => {
    const node = { tagName: tag.toUpperCase(), hidden: false, style: {}, dataset: {}, children: [], listeners: {}, html: '',
      classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, [Symbol.iterator]() { return this.set.values(); } },
      setAttribute() {}, addEventListener(type, fn) { (node.listeners[type] ||= []).push(fn); }, querySelectorAll: () => [], querySelector: () => null,
      append(child) { node.children.push(child); }, remove() {}, getBoundingClientRect: () => ({ width: 0, height: 0, right: 0, bottom: 0 }), contains: () => false };
    Object.defineProperty(node, 'innerHTML', { get: () => node.html, set: v => { node.html = v; if (/^<div class="avx-root">/.test(v)) node.firstChild = el('div'); } });
    return node;
  };
  const body = el('body');
  return { document: { body, createElement: el, getElementById: () => null, activeElement: null }, window: { innerHeight: 900, addEventListener() {}, removeEventListener() {} }, body };
}
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0)); };
const mkAv = (id, name) => ({ id, name, tpl: 'draft', kind: 'all', action: 'draft', targets: [], owners: {}, only: [], skip: [], state: { code: 'on', text: '运行中' }, pending: 0, stats: { model: 0 }, enabled: true,
  backend: { account: 'auto', model: '', effort: '' }, prefix: 'p', persona: '', examples: 0, memoryLines: 0, session: { alive: false }, log: [] });

// 页面打开、数据还没回来时，主进程先挂起 avatar:status，等测试放行。
function harness(status = { ok: true, available: true, login: { ok: true }, paused: false, avatars: [mkAv('av1', '甲')], items: [], backends: { rows: [] } }) {
  const { document, window, body } = fakeDom();
  let release; const gate = new Promise(r => { release = r; });
  const calls = [];
  const ipcRenderer = { on() {}, removeListener() {}, invoke: async (name, payload) => {
    calls.push([name, payload]);
    if (name === 'avatar:status') { await gate; return status; }
    if (name === 'avatar:pause-all') return { ok: true, available: true, login: { ok: true }, paused: true, avatars: [mkAv('av1', '甲')], items: [], backends: { rows: [] } };
    if (name === 'avatar:targets') return { groups: [], people: [], ready: true };
    if (name === 'self-distill:status') return { ok: true, enabled: false, portrait: null, archiveReady: true, backendLabel: 'CodeAgent', running: false };
    return { ok: true };
  } };
  const page = createAvatarPage({ document, window, ipcRenderer, legacyUi: true });
  const section = () => body.children[0];
  const html = () => section().firstChild.innerHTML;
  // 只看页头按钮组（左侧列表里也有一个「我的画像」入口用同一个 data-av）。
  const act = () => (/<div class="avx-hact">([\s\S]*?)<\/div>/.exec(html()) || [])[1] || '';
  const order = () => [...act().matchAll(/<button [^>]*data-av="(self-open|feedback|new|pause-all)"/g)].map(m => m[1]);
  const holds = () => [...act().matchAll(/<button disabled aria-hidden="true" tabindex="-1" data-slot-hold="1" [^>]*data-av="([\w-]+)"/g)].map(m => m[1]);
  const click = async dataset => { for (const fn of section().listeners.click) fn({ target: { closest: () => ({ dataset, disabled: false, closest: () => null }) } }); await settle(); };
  return { page, html, order, holds, release, calls, click };
}

test('页头按钮从第一帧起位置固定：数据没回来时「新建分身」「全部暂停」先用占位占住，顺序不变', async () => {
  const h = harness();
  h.page.open(); await settle();
  const before = h.order();
  assert.deepEqual(before, ['self-open', 'feedback', 'new', 'pause-all']);
  assert.deepEqual(h.holds().sort(), ['new', 'pause-all'], '还没数据：两个按钮是看不见、点不到的占位');
  h.release(); await settle();
  assert.deepEqual(h.order(), before, '数据回来后按钮顺序和个数不变，「蒸馏自己」不会被挤走');
  assert.deepEqual(h.holds(), [], '数据回来后占位变成真按钮');
});

test('「全部暂停」在最右、和常用按钮之间有分隔线', async () => {
  const h = harness();
  h.page.open(); h.release(); await settle();
  const act = /<div class="avx-hact">([\s\S]*?)<\/div>/.exec(h.html())[1];
  assert.ok(act.indexOf('avx-hsep') > act.indexOf('data-av="new"'), '分隔线在常用按钮之后');
  assert.ok(act.indexOf('data-av="pause-all"') > act.indexOf('avx-hsep'), '「全部暂停」在分隔线右边');
  assert.equal(h.order().pop(), 'pause-all', '「全部暂停」是最后一个按钮');
});

test('占位按钮不可用：页面数据没回来时不会发出「全部暂停」', async () => {
  const h = harness();
  h.page.open(); await settle();
  assert.match(h.html(), /<button disabled aria-hidden="true" tabindex="-1" data-slot-hold="1" class="avx-btn d" data-av="pause-all">/);
  assert.equal(h.calls.filter(c => c[0] === 'avatar:pause-all').length, 0);
  h.release(); await settle();
});

test('0 个分身：数据回来后不画「全部暂停」和分隔线，不留空洞、不悬空竖线', async () => {
  const h = harness({ ok: true, available: true, login: { ok: true }, paused: false, avatars: [], items: [], backends: { rows: [] } });
  h.page.open(); await settle();
  assert.match(h.html(), /avx-hsep hold/, '数据没回来时分隔线也只是占位（看不见）');
  h.release(); await settle();
  assert.deepEqual(h.order(), ['self-open', 'feedback', 'new']);
  assert.doesNotMatch(h.html(), /avx-hsep/);
  assert.deepEqual(h.holds(), []);
});

test('分身还不可用（正在确认登录 / 没登录）：「新建分身」「全部暂停」仍是看不见的占位，登录确认后按钮不左移', async () => {
  const h = harness({ ok: true, available: false, reason: '正在确认 WeLink 登录' });
  h.page.open(); h.release(); await settle();
  assert.deepEqual(h.order(), ['self-open', 'feedback', 'new', 'pause-all']);
  assert.deepEqual(h.holds().sort(), ['new', 'pause-all']);
  assert.match(h.html(), /avx-hsep hold/);
});

test('点击：数据回来后点最右的「全部暂停」照常生效', async () => {
  const h = harness();
  h.page.open(); h.release(); await settle();
  await h.click({ av: 'pause-all' });
  assert.equal(h.calls.filter(c => c[0] === 'avatar:pause-all').length, 1);
});

test('窄窗与「⚙ Agent」入口：状态标签组可收缩、按钮组不收缩，入口排到最左', () => {
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'styles', 'avatar-page.css'), 'utf8');
  assert.match(css, /\.avx-hstat\{[^}]*min-width:0[^}]*flex:0 1 auto/);
  assert.match(css, /\.avx-hstat>\.avx-ch\{[^}]*text-overflow:ellipsis/);
  assert.match(css, /\.avx-hact\{[^}]*flex:none/);
  assert.match(css, /\.avx-right\{[^}]*min-width:0/);
  assert.match(css, /\.avx-head \.avx-right>\.fa-entry\{order:-1;flex:none\}/);
});
