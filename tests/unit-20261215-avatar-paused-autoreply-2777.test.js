'use strict';
// 分身页页头：自动回复开关开着、但分身已暂停（单个暂停 state.code='off' 或全部暂停 'paused'）时，
// 页头不再同时显示「已暂停」和「自动回复中」——暂停期间不会生成草稿，也不会自动发送。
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
const mkAv = (state, enabled) => ({ id: 'av1', name: '甲', tpl: 'draft', kind: 'all', action: 'draft', targets: [], owners: {}, only: [], skip: [], state, pending: 0, stats: { model: 0, auto: 0 }, enabled,
  backend: { account: 'auto', model: '', effort: '' }, prefix: 'p', persona: '', examples: 0, memoryLines: 0, session: { alive: false }, log: [],
  autoSend: { on: true, scope: 'dm', convs: [], ackAt: 1, since: 1 }, autoLog: [] });

async function header(state, { enabled = true, paused = false } = {}) {
  const { document, window, body } = fakeDom();
  const ipcRenderer = { on() {}, removeListener() {}, invoke: async name => {
    if (name === 'avatar:targets') return { groups: [], people: [], ready: true };
    return { ok: true, available: true, login: { ok: true }, paused, avatars: [mkAv(state, enabled)], items: [], backends: { rows: [] } };
  } };
  const page = createAvatarPage({ document, window, ipcRenderer, legacyUi: true });
  page.open(); await settle();
  const section = body.children[0];
  for (const fn of section.listeners.click) fn({ target: { closest: () => ({ dataset: { av: 'sel', id: 'av1' }, disabled: false, closest: () => null }) } });
  await settle();
  const html = section.firstChild.innerHTML;
  return html.slice(html.indexOf('<div class="avx-dh">'), html.indexOf('<nav class="avx-tabs">'));
}

test('全部暂停：页头显示已暂停，不显示「自动回复中」', async () => {
  const h = await header({ code: 'paused', text: '已暂停' }, { paused: true });
  assert.match(h, /已暂停/);
  assert.doesNotMatch(h, /data-auto-on|自动回复中/);
});

test('单个分身暂停：页头显示已暂停，不显示「自动回复中」', async () => {
  const h = await header({ code: 'off', text: '已暂停' }, { enabled: false });
  assert.match(h, /已暂停/);
  assert.doesNotMatch(h, /data-auto-on|自动回复中/);
});

test('运行中且自动回复开着：页头照常显示「自动回复中」', async () => {
  const h = await header({ code: 'on', text: '运行中' });
  assert.match(h, /data-auto-on[^>]*>自动回复中/);
});
