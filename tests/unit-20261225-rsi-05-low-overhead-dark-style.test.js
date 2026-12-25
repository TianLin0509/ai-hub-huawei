'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ROOT = process.env.HUB_TEST_ROOT ? path.resolve(process.env.HUB_TEST_ROOT) : path.join(__dirname, '..');

test('R1-5 低开销提示与深色样式：启动 8 秒不再无故弹低开销推销条（仅自动降档通知保留），且无裸 --surface 白底回退', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mountBackgroundFeatures } = require(path.join(ROOT, 'renderer', 'background-features.js'));
  const appended = [];
  const makeNode = tag => ({
    tag,
    id: '',
    className: '',
    innerHTML: '',
    textContent: '',
    dataset: {},
    hidden: false,
    offsetParent: null,
    classList: { contains: () => true },
    setAttribute() {},
    addEventListener() {},
    appendChild() {},
    querySelector: () => makeNode('div'),
    querySelectorAll: () => [],
  });
  let statePayload = { ok: true, on: false, keepAlive: 2, hintPending: true, tierNotice: false };
  const doc = {
    readyState: 'complete',
    hidden: false,
    head: { appendChild() {} },
    body: { appendChild: el => appended.push(el) },
    createElement: tag => makeNode(tag),
    getElementById: id => (id === 'config-main-view' ? makeNode('div') : null),
    querySelector: sel => (sel === '.bg-hint-bar' ? appended.find(x => x.className === 'bg-hint-bar') || null : null),
  };
  const win = {
    setTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    addEventListener() {},
    MutationObserver: class { observe() {} },
    __optionalFeatures: { list: () => [], refresh: async () => {} },
  };
  const ipc = {
    on() {},
    invoke: async ch => (ch === 'low-overhead:state' ? statePayload : { ok: true }),
  };
  mountBackgroundFeatures({ document: doc, window: win, ipcRenderer: ipc, openConfigModal: async () => {} });
  t.mock.timers.tick(8500);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(appended.length, 0, '启动 8 秒后禁止弹出非用户触发的「低开销模式」推销气泡');

  const bgSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'background-features.js'), 'utf8');
  const qlCss = fs.readFileSync(path.join(ROOT, 'renderer', 'styles', 'quick-launch-toolbar.css'), 'utf8');
  assert.doesNotMatch(bgSrc, /var\(--surface,\s*#fff\)/, '不引用不存在的 --surface 变量导致深色主题白块');
  assert.doesNotMatch(qlCss, /var\(--hw-surface,\s*#fff\)/, '样式按钮与分段高亮支持非 hw-shell 深色回退');
});
