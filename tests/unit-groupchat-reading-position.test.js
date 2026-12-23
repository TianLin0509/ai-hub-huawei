'use strict';
// 群聊切回的阅读位置（审查第 1 轮，Antigravity 三条 P1 的回归）：
// ① 只有用户自己离开最新处才算「在读」，程序性停住和整面重画不算；② 切回只恢复已画出窗口里的位置，不在后台展开旧轮；
// ③ 群聊被盖住时成员状态变化不碰面板 DOM。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCardFollowScroll } = require('../renderer/card-follow-scroll');

function harness({ landOn = true, armOnSwitch = true } = {}) {
  const frames = [];
  const listeners = {};
  const element = {
    scrollTop: 0, scrollHeight: 3000, clientHeight: 800, offsetWidth: 800, isConnected: true,
    style: {}, dataset: {}, children: [], parentNode: null, tabIndex: 0,
    setAttribute() {}, addEventListener(type, fn) { listeners[type] = fn; }, removeEventListener() {},
    getBoundingClientRect: () => ({ top: 0, bottom: 800, right: 800 }),
  };
  const card = (top, height) => ({ isConnected: true, offsetHeight: height, getClientRects: () => [1],
    getBoundingClientRect: () => ({ top: top - element.scrollTop }) });
  let target = null;
  let enabled = landOn;
  const win = {
    requestAnimationFrame: fn => { frames.push(fn); return frames.length; }, cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ overflowY: 'visible' }), getSelection: () => null,
    performance: { now: () => clock.t },
  };
  const clock = { t: 0 };
  const doc = { createElement: () => ({ setAttribute() {}, addEventListener() {}, remove() {}, classList: { toggle() {} } }), addEventListener() {}, removeEventListener() {} };
  const ctl = createCardFollowScroll({ element, window: win, document: doc,
    landingTarget: () => target, landOnOpen: () => enabled, armOnSwitch });
  const flush = () => { while (frames.length) frames.shift()(); };
  return { element, ctl, flush, listeners, clock,
    setTarget: (top, h) => { target = top == null ? null : card(top, h); },
    setEnabled: v => { enabled = v; } };
}


test('停在最新提问、没手动滚动：整面重画（pause + restore）后不算在读', () => {
  const h = harness();
  h.ctl.activate('a');
  const snap = h.ctl.capture();
  h.setTarget(1000, 80);
  h.ctl.restore(snap); h.flush();
  assert.equal(h.element.scrollTop, 988);
  assert.equal(h.ctl.isReading(), false, 'landed on the latest question');
  // 群聊整面重画后 _restoreGroupChatScroll 走的路径：pause → restore（旧代码这里把 landed 清掉，反推成「在读」）
  h.ctl.pause(); h.ctl.restore({ ...h.ctl.capture(), top: 988 });
  assert.equal(h.ctl.isReading(), false, 'a programmatic repaint is not manual reading');
  // 程序性停住（搜索命中、问题目录）也不算
  h.ctl.holdAt(400);
  assert.equal(h.ctl.isReading(), false);
});

test('用户往上滚才算在读；回到最新或重新定位后清掉；重画时可把状态带到新控制器', () => {
  const h = harness();
  h.ctl.activate('a');
  h.element.scrollTop = 2200;
  h.listeners.wheel({ deltaY: -120, target: null });
  assert.equal(h.ctl.isReading(), true);
  h.ctl.follow();
  assert.equal(h.ctl.isReading(), false);
  h.listeners.wheel({ deltaY: -120, target: null });
  h.ctl.openLatest();
  assert.equal(h.ctl.isReading(), false);
  // 新控制器（整面重画后）由调用方带入
  const n = harness();
  n.ctl.activate('a'); n.ctl.pause();
  n.ctl.setManual(true);
  assert.equal(n.ctl.isReading(), true);
  n.ctl.follow();
  n.ctl.setManual(true);
  assert.equal(n.ctl.isReading(), false, 'following wins over a carried flag');
});

const room = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8').replace(/\r\n/g, '\n');
const body = name => { const m = new RegExp('\\n  (?:async )?function ' + name + '\\(').exec(room); const i = m ? m.index + 1 : -1; assert.ok(i > 0, name); return room.slice(i, room.indexOf('\n  }\n', i)); };

test('群聊被盖住：成员状态变化先判可见，不可见只记账、等重新可见补画，不改头像和输入栏', () => {
  const fn = body('flushMemberChanges');
  const guard = fn.indexOf('if (!_gcPanelVisible(id))');
  assert.ok(guard > 0, 'visibility guard present');
  for (const call of ['updateAvatar(', '_updateInputPreflight(', '_updateInputTuning(', 'memberSplit?.refresh(', '_refreshSoftAlert(']) {
    assert.ok(fn.indexOf(call) > guard, call + ' only after the guard');
  }
  assert.match(fn.slice(guard, fn.indexOf('return;', guard)), /_gcHiddenSkip\(id\)/, 'marks the panel for a repaint');
  assert.match(body('_gcFlushDirty'), /memberSplit\?\.refresh\(/, 'split view refreshed on show');
});

test('切回恢复阅读位置：只在那张卡已画出时恢复，不在后台展开旧轮、不在用户操作后再拉视口', () => {
  const fn = body('refreshGroupChatPanel');
  assert.doesNotMatch(fn, /_gcRevealTurn\(/);
  assert.match(fn, /opts\.reading && [^\n]*_gcCardById\(panel, opts\.reading\.id\)\) \{\s*_gcRestoreAnchor\(panel, opts\.reading\);/);
});

test('定位最新提问：提问上 3 张到下 4 张加末尾 4 张按真实高度排版，最多 12 张，不随一次提问后的轮数增长', () => {
  const vm = require('node:vm');
  const fn = body('_gcTagRecent');
  const consts = (room.match(/\n  const GC_RECENT_ABOVE[^\n]*\n/) || [''])[0];
  const make = ids => ids.map(id => { const card = { dataset: { userQuestion: String(id.startsWith('q')), id }, cls: new Set() }; card.classList = { add: c => card.cls.add(c) }; return card; });
  const run = cards => { const ctx = {}; vm.runInNewContext(consts + fn + '\n  }\n;this._gcTagRecent=_gcTagRecent;', ctx); ctx._gcTagRecent({ querySelectorAll: () => cards }); return cards.filter(c => c.cls.has('mr-gc-recent')).map(c => c.dataset.id); };
  const round = (t, n, q = true) => [...(q ? ['q' + t] : []), ...Array.from({ length: n }, (_, i) => `a${t}-${i}`)];
  // 8 人：提问上 3 张、提问到下 4 张、末尾 4 张，正好盖住整轮（12 张）
  assert.deepEqual(run(make([...round(19, 8), ...round(20, 8)])), ['a19-5', 'a19-6', 'a19-7', ...round(20, 8)]);
  // 12 人：提问附近 8 张 + 末尾 4 张，共 12 张；提问下方屏幕外的中间几张不标
  const r12 = run(make([...round(19, 12), ...round(20, 12)]));
  assert.equal(r12.length, 12);
  assert.deepEqual(r12.slice(0, 8), ['a19-9', 'a19-10', 'a19-11', 'q20', 'a20-0', 'a20-1', 'a20-2', 'a20-3']);
  assert.deepEqual(r12.slice(8), ['a20-8', 'a20-9', 'a20-10', 'a20-11']);
  // 一次提问后连跑 10 轮、每轮 4 人（小队、工作流）：不超过 12 张（旧代码会把 40 多张全标上）
  const many = make([...round(1, 4), ...Array.from({ length: 10 }, (_, k) => round(2 + k, 4, false)).flat()]);
  const tagged = run(many);
  assert.ok(tagged.length <= 12, 'tagged ' + tagged.length);
  assert.ok(tagged.includes('q1') && tagged.includes('a11-3'));
  // 没有提问：照旧最后 4 张
  assert.deepEqual(run(make(['a1', 'a2', 'a3', 'a4', 'a5'])), ['a2', 'a3', 'a4', 'a5']);
});

test('整面重画后恢复滚动位置只排一次版：停在旧位置、贴底跟随两种都一样', () => {
  for (const mode of ['hold', 'follow']) {
    const h = harness({ armOnSwitch: false });
    const el = h.element, size = { scrollHeight: 3000, clientHeight: 800 };
    // 写样式让排版作废，之后第一次量尺寸就要整面重排一遍。
    let dirty = false, layouts = 0;
    const measure = value => { if (dirty) { dirty = false; layouts++; } return value; };
    for (const key of Object.keys(size)) Object.defineProperty(el, key, { get: () => measure(size[key]) });
    el.getBoundingClientRect = () => measure({ top: 0, bottom: 800, right: 800 });
    el.style = new Proxy({}, { set(target, key, value) { target[key] = value; dirty = true; return true; } });
    dirty = true; // 新内容刚换上
    h.ctl.activate('a', { measure: false });
    assert.equal(layouts, 0, mode + ': nothing measured before the position is restored');
    if (mode === 'follow') h.ctl.follow();
    else { h.ctl.pause(); h.ctl.restore({ ...h.ctl.capture(), top: 700 }); }
    h.flush();
    assert.equal(layouts, 1, mode + ': one layout');
    assert.equal(el.scrollTop, mode === 'follow' ? 3000 : 700);
    assert.equal(el.style.overflowAnchor, mode === 'follow' ? 'none' : 'auto');
  }
  assert.match(body('_renderGcPanelInto'), /_setupScrollToBottom\(panel, \{ measure: !opts\.scroll \}\)/);
  assert.match(body('_setupScrollToBottom'), /follow\.activate\(activeMeetingId, \{ measure \}\)/);
});
