'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ROOT = process.env.HUB_TEST_ROOT ? path.resolve(process.env.HUB_TEST_ROOT) : path.join(__dirname, '..');

test('R1-1 团队页：功能处于 disabled（纯离线/低开销关闭）或窗口隐藏时，15 秒定时器零轮询；窗口恢复可见且页面打开时立即补刷', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { createTeammatesPage } = require(path.join(ROOT, 'renderer', 'teammates-page.js'));
  let snapshotCalls = 0;
  let stateMode = 'disabled';
  const visListeners = [];
  const navBtn = {
    hidden: false,
    style: {},
    classList: { add() {}, remove() {} },
    addEventListener() {},
    remove() {},
    querySelector: () => null,
  };
  const makeEl = () => ({
    hidden: true,
    className: '',
    id: '',
    innerHTML: '',
    textContent: '',
    value: '',
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    contains: () => false,
    setAttribute() {},
    addEventListener() {},
    focus() {},
    blur() {},
    setSelectionRange() {},
    remove() {},
    append() {},
    appendChild() {},
    querySelector: () => makeEl(),
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: 0, height: 0, right: 0, bottom: 0 }),
  });
  const doc = {
    hidden: false,
    body: {
      append() {},
      classList: { add() {}, remove() {}, [Symbol.iterator]: function* () {} },
    },
    createElement: () => makeEl(),
    getElementById: id => (id === 'btn-teammates' ? navBtn : null),
    querySelector: () => null,
    addEventListener: (ev, fn) => { if (ev === 'visibilitychange') visListeners.push(fn); },
  };
  const ipc = {
    on() {},
    invoke: async ch => {
      if (ch === 'teammates:snapshot') {
        snapshotCalls += 1;
        return stateMode === 'disabled'
          ? { ok: false, state: 'disabled' }
          : { ok: true, me: { id: 'u1', nick: '甲' }, mates: [], convs: {}, unread: 0 };
      }
      return { ok: true };
    },
  };
  const page = createTeammatesPage({ document: doc, window: { innerHeight: 900, addEventListener() {} }, ipcRenderer: ipc });
  await page.init();
  assert.equal(snapshotCalls, 1, '初始化仅探测一次快照');

  snapshotCalls = 0;
  t.mock.timers.tick(45000);
  assert.equal(snapshotCalls, 0, 'disabled 态且未打开页面时，45 秒内必须零轮询（修复旧版每 15 秒空刷）');

  stateMode = 'enabled';
  await page.open();
  snapshotCalls = 0;
  doc.hidden = true;
  t.mock.timers.tick(30000);
  assert.equal(snapshotCalls, 0, '窗口最小化/隐藏（document.hidden=true）时暂停 15 秒轮询');

  doc.hidden = false;
  for (const fn of visListeners) fn();
  assert.equal(snapshotCalls, 1, '窗口恢复可见且页面处于打开态时立即刷新一次');
});

test('R1-1b 考勤与帖子页：窗口最小化（document.hidden）或面板隐藏时暂停后台轮询', () => {
  const attSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'company-attendance-page.js'), 'utf8');
  const forumSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'company-forum-page.js'), 'utf8');
  assert.match(attSrc, /!document\.hidden\s*&&\s*page\s*&&\s*!page\.hidden/);
  assert.match(forumSrc, /!document\.hidden\s*&&\s*page\s*&&\s*!page\.hidden/);
});
