'use strict';
// Token 页：按着按钮时后台刷新不重画，松开后补画（2026-12-22；真机用例 tests/e2e-20261222-token-page-lost-click-cdp.js）。
// 依赖里没有 jsdom，这里用最小假页面跑真实模块：只数子导航（按钮所在处）被重写了几次。
const test = require('node:test');
const assert = require('node:assert/strict');

function setup() {
  const docOn = new Map(), ipcOn = new Map(), nav = { writes: 0 };
  const el = key => {
    const cache = new Map(), self = {
      hidden: false, style: {}, dataset: {}, scrollTop: 0, append() {}, prepend() {}, remove() {}, setAttribute() {}, removeAttribute() {}, focus() {}, insertAdjacentHTML() {}, addEventListener() {},
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, contains: node => node?.inPage === true, getBoundingClientRect: () => ({ right: 0, bottom: 0, height: 0 }), querySelectorAll: () => [], closest: () => null,
      querySelector: sel => (sel === '.caa-drawer' || sel === '.caa-scrim' || sel.startsWith('[data-tvp') || sel.startsWith('[data-ca') ? null : (cache.get(sel) || cache.set(sel, el(sel)).get(sel))),
      set innerHTML(v) { this.html = v; if (key === '[data-tk-navwrap]') nav.writes++; }, get innerHTML() { return this.html || ''; },
    };
    if (key === 'template') self.content = el('content');
    return self;
  };
  const add = (map, name, fn) => (map.get(name) || map.set(name, new Set()).get(name)).add(fn);
  const document = { body: el('body'), head: el('head'), getElementById: () => null, querySelector: () => el('x'), querySelectorAll: () => [], createElement: tag => el(tag),
    addEventListener: (n, fn) => add(docOn, n, fn), removeEventListener: (n, fn) => docOn.get(n)?.delete(fn) };
  const window = { addEventListener() {}, removeEventListener() {}, document };
  document.defaultView = window;
  const ipcRenderer = { invoke: async () => ({ ok: false }), on: (n, fn) => add(ipcOn, n, fn), removeListener: (n, fn) => ipcOn.get(n)?.delete(fn) };
  const page = require('../renderer/codeagent-accounts-page').createCodeagentAccountsPage({ document, window, ipcRenderer });
  const button = { inPage: true, closest: sel => (/button/.test(sel) ? button : null) }, text = { inPage: true, closest: () => null };
  const fire = (name, target, extra = {}) => { for (const fn of [...(docOn.get(name) || [])]) fn({ button: 0, target, ...extra }); };
  const push = () => { for (const fn of ipcOn.get('token-usage-changed')) fn({}, null); };
  return { page, nav, button, text, fire, push, docOn };
}
const tick = ms => new Promise(r => setTimeout(r, ms));

test('按着按钮时后台刷新先等着，松开后补画一次', async () => {
  const t = setup(); await t.page.open(); await tick(20);
  let n = t.nav.writes; t.push(); assert.ok(t.nav.writes > n, '平时照常重画');
  n = t.nav.writes; t.fire('pointerdown', t.button); t.push(); t.push();
  assert.equal(t.nav.writes, n, '按着时按钮不能被换掉');
  t.fire('pointerup', t.button); await tick(20);
  assert.equal(t.nav.writes, n + 1, '松开后补画一次');
  t.page.destroy();
});
test('按在文字上、右键不暂缓；click 一到立即放行；收不到松开 1.5 秒后恢复', async () => {
  const t = setup(); await t.page.open(); await tick(20);
  let n = t.nav.writes; t.fire('pointerdown', t.text); t.push(); assert.ok(t.nav.writes > n);
  n = t.nav.writes; t.fire('pointerdown', t.button, { button: 2 }); t.push(); assert.ok(t.nav.writes > n);
  t.fire('pointerdown', t.button); t.fire('click', { ...t.button, closest: () => null }); n = t.nav.writes; t.push(); assert.ok(t.nav.writes > n, '点击自己引起的重画不等');
  await tick(1600);
  n = t.nav.writes; t.fire('pointerdown', t.button); t.push(); assert.equal(t.nav.writes, n); await tick(1600); assert.equal(t.nav.writes, n + 1);
  t.page.destroy();
  for (const name of ['pointerdown', 'pointerup', 'pointercancel']) assert.equal(t.docOn.get(name)?.size || 0, 0, name + ' 监听已撤');
});
