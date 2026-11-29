'use strict';
// 2026-11-29：内源下载页的按钮打开 /openxApi/.../download1 接口地址，浏览器新开页不带登录令牌，任何人点都回
// {"code":401,"message":"登陆状态过期或未登陆"}。Hub 的「去内源下载」改开 Pages 上的免登录下载页（只列附件直链）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const CONFIG = require('../core/app-update/openx-config');

function load(state) {
  let dialog;
  const opened = [];
  class El {
    constructor() { this.style = {}; this.dataset = {}; this.listeners = {}; this.classList = { toggle() {}, contains() { return false; } }; }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    appendChild() {} remove() {} querySelector() { return null; } querySelectorAll() { return []; }
    showModal() { this.open = true; } close() { this.open = false; }
  }
  const invoked = [];
  const context = { console, URL, window: {}, setTimeout() {}, clearTimeout() {}, setInterval() {},
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    document: { head: new El(), body: new El(), getElementById() { return null; }, createElement(tag) { const e = new El(); if (tag === 'dialog') dialog = e; return e; } },
    require(id) {
      if (id === '../core/distribution') return { productName: 'Hub', editionBadge: '内测先锋版', updateConfig: { sources: [] } };
      if (id === '../core/app-update/source-view' || id === '../core/app-update/openx-config' || id === '../core/app-update/manifest') return require(id);
      if (id === 'electron') return { ipcRenderer: { on() {}, invoke: async k => { invoked.push(k); return k === 'app-update:get-state' ? state : null; } }, shell: { openExternal: u => { opened.push(u); } } };
      if (id === './download-progress-view') return require('../renderer/download-progress-view');
      throw new Error(id);
    } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/app-update.js'), 'utf8'), context);
  return new Promise(resolve => setImmediate(() => {
    context.window.__appUpdate.open();
    resolve({ html: dialog.innerHTML, dialog, opened, invoked });
  }));
}

async function clickManualPage(ctx) {
  const fns = (ctx.dialog.listeners.click || []);
  assert.ok(fns.length, '更新窗应注册点击处理');
  const target = { closest: sel => (sel === '[data-au]' ? { dataset: { au: 'manual-page' } } : null), checked: false };
  for (const fn of fns) await fn({ target });
  await new Promise(r => setImmediate(r));
}

test('配置：免登录下载页在内源站点同域、https，且不是 openxApi 接口地址', () => {
  for (const u of [CONFIG.downloadPage, CONFIG.downloadPageByProject[8214]]) {
    const url = new URL(u);
    assert.equal(url.protocol, 'https:');
    assert.ok(url.hostname === new URL(CONFIG.fileSite).hostname);
    assert.doesNotMatch(u, /openxApi/);
  }
});

test('自动更新不通时「去内源下载」打开免登录下载页，提示文字不再让人点内源下载页上的那一项', async () => {
  const ctx = await load({ phase: 'error', errorKind: 'auth', error: '查不到新版本', current: '5.6.150', checks: [], attempts: [] });
  assert.match(ctx.html, /data-au="manual-page">去内源下载/);
  await clickManualPage(ctx);
  assert.deepEqual(ctx.opened, [CONFIG.downloadPage]);
  assert.ok(ctx.invoked.includes('app-update:watch-manual'), '打开下载页前仍要开始盯下载目录（手动下载自动认包）');
  const help = await load({ phase: 'error', error: 'x', current: '5.6.150', checks: [], attempts: [] });
  assert.match(help.html, /在打开的下载页点「手动更新包」，不用登录/);
  assert.doesNotMatch(help.html, /那一项/);
});

test('PPT Doctor 联动协议的下载地址指向 PPT Doctor 的免登录下载页', () => {
  const proto = require('../core/company-assistant/ppt-doctor-protocol');
  assert.equal(proto.DOWNLOAD_URL, CONFIG.downloadPageByProject[8214]);
});
