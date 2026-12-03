'use strict';
// 有奖活动「细则」（Issue #73）：原来是悬停提示，在一键反馈、更新日志弹窗里被压到窗口后面看不到；
// 改成点一下在本窗口里就地展开。这里用最小的假 DOM 跑 renderer/issue-reward.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load() {
  const listeners = {};
  const document = {
    readyState: 'complete', head: { append() {} },
    getElementById: () => null, querySelector: () => null, createElement: () => ({}),
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
  };
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'issue-reward.js'), 'utf8'),
    { window, document, localStorage: { getItem: () => null, setItem() {} }, setTimeout });
  return { api: window.__issueReward, click: target => { let prevented = false; for (const fn of listeners.click || []) fn({ target, preventDefault: () => { prevented = true; } }); return prevented; } };
}

test('细则是可点的按钮，规则写在窗口里（默认收起），不再靠悬停提示', () => {
  const { api } = load();
  const html = api.stripHtml();
  assert.match(html, /<button type="button" class="ir-rules" data-ir="rules" aria-expanded="false">细则 ⓘ<\/button>/);
  assert.match(html, /<ol class="ir-rules-list" data-ir-rules hidden>(<li>[^<]+<\/li>){4}<\/ol>/);
  assert.doesNotMatch(html, /title="活动细则/);
  assert.match(html, /^<div class="ir-strip-box" data-ir-box>/);
});

test('点「细则」展开、再点收起，按钮状态跟着变', () => {
  const { click } = load();
  const attrs = {}; const classes = new Set();
  const list = { hidden: true };
  const box = { querySelector: sel => (sel === '[data-ir-rules]' ? list : null) };
  const btn = {
    closest: sel => (sel === '[data-ir="rules"]' ? btn : sel === '[data-ir-box]' ? box : null),
    setAttribute: (k, v) => { attrs[k] = v; },
    classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
  };
  assert.equal(click(btn), true);
  assert.equal(list.hidden, false);
  assert.equal(attrs['aria-expanded'], 'true');
  assert.ok(classes.has('on'));
  click(btn);
  assert.equal(list.hidden, true);
  assert.equal(attrs['aria-expanded'], 'false');
  // 别处的点击不受影响
  assert.equal(click({ closest: () => null }), false);
});
