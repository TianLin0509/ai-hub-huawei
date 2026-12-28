'use strict';
// 精简侧栏默认化与一整条回归单测（2026-12-25）：
// 覆盖 9 类必测场景（每条注明旧 v5.6.403 代码是否会失败）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const railMode = require('../renderer/rail-mode');
const railCats = require('../renderer/rail-categories');
const layoutUi = require('../renderer/hub-layout');
const settingsNav = require('../renderer/settings-navigation');

const makeStore = (init = {}) => {
  const m = new Map(Object.entries(init));
  return {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: k => m.delete(k),
    dump: () => Object.fromEntries(m.entries()),
  };
};

test('1. 全新用户 / 2. 400 升级：默认精简侧栏，新用户不提示，老用户提示一次（旧 403 会失败：旧版默认 6 大类）', () => {
  const fresh = makeStore();
  const res = railMode.resolveRailMode(fresh);
  assert.equal(res.mode, 'compact');
  assert.equal(res.needsNotice, true);
  assert.deepEqual([...railMode.readCompactPins(fresh)], ['btn-company-assistant', 'btn-company-meeting', 'btn-company-ppt']);
});

test('3. 403 用着 6 大类的老用户升级：迁到精简侧栏并允许弹一次提示（旧 403 会失败：旧版继续停在 6 大类）', () => {
  const s = makeStore({
    [railMode.GROUPS_KEY]: JSON.stringify({ classic: false, last: { office: 'btn-company-ppt' }, order: ['btn-company-ppt'], told: true }),
  });
  const res = railMode.resolveRailMode(s);
  assert.equal(res.mode, 'compact');
  assert.equal(res.needsNotice, true);
});

test('4. 403 切回原来的侧栏且没开精简：保持完整侧栏，不覆盖也不提示（旧 403 不失败，新版不得回退）', () => {
  const s = makeStore({
    [railMode.GROUPS_KEY]: JSON.stringify({ classic: true, last: {}, order: [], told: true }),
  });
  const res = railMode.resolveRailMode(s);
  assert.equal(res.mode, 'full');
  assert.equal(res.needsNotice, false);
});

test('5. 开过精简并改过固定项（含「切回原来 + 开精简」+ 自定义固定项与顺序）：保持精简，固定项与顺序原样保留，不打扰提示（旧 403 会失败：拆成上下两块且未切回时被 6 大类盖住）', () => {
  const order = JSON.stringify(['btn-company-ppt', 'btn-home', 'btn-company-meeting']);
  const s = makeStore({
    [railMode.GROUPS_KEY]: JSON.stringify({ classic: true, last: {}, order: [], told: true }),
    [railMode.COMPACT_KEY]: JSON.stringify({ enabled: true, pins: ['btn-company-ppt', 'btn-file-library', 'btn-skill-plaza'] }),
    'hub.navigationOrder.hw.v1': order,
  });
  const res = railMode.resolveRailMode(s);
  assert.equal(res.mode, 'compact');
  assert.equal(res.needsNotice, false);
  assert.deepEqual([...railMode.readCompactPins(s)], ['btn-company-ppt', 'btn-file-library', 'btn-skill-plaza']);
  assert.equal(s.getItem('hub.navigationOrder.hw.v1'), order);
});

test('6. 明确关过精简的用户：保持完整侧栏、不丢原有固定项也不提示（旧 403 会失败：403 仍会强制套 6 大类）', () => {
  for (const groupsVal of [null, JSON.stringify({ classic: false, told: true }), JSON.stringify({ classic: true, told: true })]) {
    const init = { [railMode.COMPACT_KEY]: JSON.stringify({ enabled: false, pins: ['btn-community'] }) };
    if (groupsVal) init[railMode.GROUPS_KEY] = groupsVal;
    const s = makeStore(init);
    const res = railMode.resolveRailMode(s);
    assert.equal(res.mode, 'full');
    assert.equal(res.needsNotice, false);
    assert.deepEqual([...railMode.readCompactPins(s)], ['btn-community']);
  }
});

test('7. 三种模式互斥与重启后保持：同一时刻只生效一种，切完保留 pins 和 6 大类顺序（旧 403 会失败：两开关可同时开导致 6 大类盖住精简）', () => {
  const s = makeStore({
    [railMode.COMPACT_KEY]: JSON.stringify({ enabled: true, pins: ['btn-company-ppt', 'btn-company-rooms'] }),
    [railMode.GROUPS_KEY]: JSON.stringify({ classic: true, last: { office: 'btn-company-ppt' }, order: ['btn-company-ppt'], told: true }),
  });
  const root = {
    attrs: new Set(),
    dataset: {},
    toggleAttribute(k, on) { if (on) this.attrs.add(k); else this.attrs.delete(k); },
  };
  for (const mode of ['compact', 'full', 'groups', 'compact']) {
    railMode.writeRailMode(s, mode, { told: true });
    railMode.applyRailModeAttrs(root, mode);
    assert.equal(railMode.resolveRailMode(s).mode, mode);
    assert.equal(railMode.resolveRailMode(s).needsNotice, false);
    assert.equal(root.attrs.has('data-hub-compact'), mode === 'compact');
    assert.equal(root.dataset.railGroups === '1', mode === 'groups');
    assert.ok(!(root.attrs.has('data-hub-compact') && root.dataset.railGroups === '1'), '绝不同时开启');
  }
  assert.deepEqual([...railMode.readCompactPins(s)], ['btn-company-ppt', 'btn-company-rooms']);
  assert.deepEqual(JSON.parse(s.getItem(railMode.GROUPS_KEY)).order, ['btn-company-ppt']);
});

test('8. 升级提示：新用户不弹且记已读；老用户弹一次带「用回完整侧栏」按钮，点完切完整侧栏；清爽界面先不弹（旧 403 会失败：旧版弹「归成了 6 类」）', async () => {
  const runCase = async ({ oldUser, cardStyle = '' }) => {
    const store = makeStore();
    const notices = [];
    const timers = [];
    const attrs = new Set();
    const doc = {
      documentElement: { dataset: cardStyle ? { cardStyle } : {}, toggleAttribute(k, on) { if (on) attrs.add(k); else attrs.delete(k); } },
      head: { append() {} },
      createElement: () => ({}),
      getElementById: id => (id === 'onboarding-style' ? {} : null),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      dispatchEvent() {},
      defaultView: {
        localStorage: store,
        setTimeout: fn => timers.push(fn),
        addEventListener() {},
        CustomEvent: class { constructor(t, d) { this.type = t; this.detail = d?.detail; } },
      },
    };
    layoutUi.mount({
      document: doc,
      distribution: { target: 'company' },
      ipcRenderer: { on() {}, invoke: async () => null },
      isOldUser: async () => oldUser,
      notice: n => notices.push(n),
    });
    await new Promise(r => setImmediate(r));
    while (timers.length) timers.shift()();
    return { store, notices, attrs, api: doc.defaultView.__hubRailMode };
  };

  // 全新用户：不提示，重启也不提示
  const fresh = await runCase({ oldUser: false });
  assert.equal(fresh.notices.length, 0);
  assert.equal(railMode.resolveRailMode(fresh.store).mode, 'compact');
  assert.equal(railMode.resolveRailMode(fresh.store).needsNotice, false);

  // 老用户：提示一次，附「用回完整侧栏」按钮
  const upgraded = await runCase({ oldUser: true });
  assert.equal(upgraded.notices.length, 1);
  assert.match(upgraded.notices[0].text, /侧栏换成了精简版/);
  assert.equal(upgraded.notices[0].actions[0].label, '用回完整侧栏');
  assert.equal(railMode.resolveRailMode(upgraded.store).needsNotice, false);
  // 点「用回完整侧栏」立即切到完整侧栏并持久化
  upgraded.notices[0].actions[0].onClick();
  assert.equal(upgraded.api.mode, 'full');
  assert.equal(railMode.resolveRailMode(upgraded.store).mode, 'full');

  // 清爽界面：先不提示也不写已读
  const clean = await runCase({ oldUser: true, cardStyle: 'clean' });
  assert.equal(clean.notices.length, 0);
  assert.equal(railMode.resolveRailMode(clean.store).needsNotice, true);
});

test('9. 未固定功能的未读红点与数字汇总到「更多」，已固定不重复算；样式一整条、设置单选（旧 403 会失败：旧版精简下「更多」角标恒为 0 且侧栏被拆成两块）', () => {
  const mkBadge = (cls, text = '', hidden = false) => ({
    className: cls, textContent: text, hidden,
    classList: { contains: c => cls.split(/\s+/).includes(c) },
    getAttribute: () => null,
  });
  const mkBtn = (id, className = 'btn-shell-nav', badges = []) => ({
    id, className, style: {}, hidden: false,
    classList: { contains: c => className.split(/\s+/).includes(c) },
    querySelectorAll: sel => badges.filter(b => sel.split(',').some(s => b.className.includes(s.replace(/^[.#]/, '')))),
    getAttribute: () => null,
  });

  // 社区未读 3 条 + 团队未读 2 条 → 汇总 5
  const cmy = mkBtn('btn-community', 'btn-shell-nav', [mkBadge('cmy-unread', '3', false)]);
  const tmx = mkBtn('btn-teammates', 'btn-shell-nav', [mkBadge('tmx-unread', '2', false)]);
  const b1 = railMode.badgeOf([cmy, tmx], { allowLive: false });
  assert.deepEqual([b1.on, b1.tone, b1.text], [true, '', '5']);

  // 仅在线绿点不触发「更多」红点
  const liveOnly = mkBtn('btn-community', 'btn-shell-nav', [mkBadge('cmy-live', '', false)]);
  assert.equal(railMode.badgeOf([liveOnly], { allowLive: false }).on, false);

  // 仅有未读红点（无数字）→ on=true, text=''
  const asst = mkBtn('btn-company-assistant', 'btn-shell-nav has-unread', []);
  const b2 = railMode.badgeOf([asst], { allowLive: false });
  assert.deepEqual([b2.on, b2.tone, b2.text], [true, '', '']);

  // CSS 不再把精简侧栏拆成透明外框 + 上下两块
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'onboarding.css'), 'utf8');
  assert.doesNotMatch(css, /data-hub-compact[\s\S]{0,160}#scene-rail\s*\{[^}]*background:\s*transparent/);
  assert.match(css, /data-hub-compact[\s\S]{0,160}#scene-rail > \.rail-navigation\s*\{[^}]*flex:\s*1 1 0;[^}]*overflow-y:\s*auto/);

  // 设置导航不再暴露互相打架的两个独立开关，改为单一入口 cfg-rail-mode
  const ids = settingsNav.ACTIONS.map(a => a.id);
  assert.ok(!ids.includes('options-rail-groups'));
  assert.ok(!ids.includes('options-compact-rail'));
  const idx = settingsNav.settingsIndex([]);
  assert.ok(idx.some(i => i.id === 'settings-cfg-rail-mode' && i.name === '左侧功能栏'));
});

test('10. P1-1 回归：400/403 老用户（含清爽界面）首启迁移后导航触发 6 大类 save()，重启仍保持精简侧栏且保留未读升级提示（旧 1e8f2c1f9 会失败）', () => {
  for (const [name, init] of [
    ['400 空存储', {}],
    ['403 默认 6 大类', { [railMode.GROUPS_KEY]: JSON.stringify({ classic: false, last: {}, order: [], told: true }) }],
  ]) {
    const store = makeStore(init);
    // 首启：6 大类模块先 readState，再模拟用户在清爽界面或提示弹出前切页触发 save()
    const st = railCats.readState(store);
    assert.equal(st.classic, true, `${name} 首启非 6 大类`);
    // 即使有旧路径把 classic:true 写进 hub.railGroups.v1，新键 hub.railMode.v1 已落盘迁移结果，重启不得翻成 full
    const legacyWrite = { ...st, last: { office: 'btn-company-ppt' } };
    store.setItem(railCats.KEY, JSON.stringify(legacyWrite));
    const after = railMode.resolveRailMode(store);
    assert.equal(after.mode, 'compact', `${name} 重启后必须保持 compact，不能被旧键翻成 full`);
    assert.equal(after.needsNotice, true, `${name} 未弹过提示前重启仍应保留 needsNotice=true`);
  }

  // 验证方案 B：400 空存储下 rail-categories 的 save() 不会把推导出的 classic:true 写进原本没有 classic 的旧键
  const s2 = makeStore();
  const listListeners = {};
  const makeNode = (tag, id = '') => {
    const node = {
      tagName: tag.toUpperCase(), id, className: '', dataset: {}, style: {}, hidden: false,
      children: [], textContent: '', innerHTML: '',
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      setAttribute() {}, getAttribute: () => null, hasAttribute: () => false, removeAttribute() {},
      before() {},
      append(...kids) { this.children.push(...kids); },
      insertBefore(k) { if (!this.children.includes(k)) this.children.push(k); },
      remove() {},
      addEventListener() {},
      querySelector(sel) {
        const cls = sel.startsWith('.') ? sel.slice(1) : '';
        if (!cls) return null;
        return this.children.find(c => (c.className || '').split(/\s+/).includes(cls))
          || (this.innerHTML.includes(cls) ? makeNode('i') : null);
      },
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 40, bottom: 40, width: 40, height: 40 }),
    };
    return node;
  };
  const btnHome = makeNode('button', 'btn-home'); btnHome.className = 'btn-shell-nav';
  const btnPpt = makeNode('button', 'btn-company-ppt'); btnPpt.className = 'btn-shell-nav';
  const btnProf = makeNode('button', 'btn-profile');
  const list = makeNode('div'); list.className = 'rail-navigation';
  list.querySelectorAll = () => [btnHome, btnPpt];
  const rail = makeNode('aside', 'scene-rail');
  rail.querySelector = sel => (sel === '.rail-navigation' ? list : null);
  const bar = makeNode('div', 'app-toolbar'); bar.firstChild = makeNode('div');
  const byId = { 'scene-rail': rail, 'app-toolbar': bar, 'btn-home': btnHome, 'btn-company-ppt': btnPpt, 'btn-profile': btnProf };
  const doc = {
    documentElement: { dataset: { cardStyle: 'clean' }, toggleAttribute() {} },
    body: makeNode('body'),
    getElementById: id => byId[id] || null,
    createElement: tag => makeNode(tag),
    addEventListener: (ev, fn) => { (listListeners[ev] ||= []).push(fn); },
    removeEventListener() {},
    dispatchEvent() {},
    defaultView: {
      localStorage: s2,
      Date,
      requestAnimationFrame: fn => fn(),
      setTimeout() {}, clearTimeout() {},
      MutationObserver: class { observe() {} },
    },
  };
  railCats.installRailCategories(doc, { target: 'company' });
  // 模拟导航到 PPT，触发 mark('btn-company-ppt') → save()
  for (const fn of listListeners['hub:nav-current'] || []) fn({ detail: 'btn-company-ppt' });
  const savedGroups = JSON.parse(s2.getItem(railCats.KEY) || '{}');
  assert.notEqual(savedGroups.classic, true, 'rail-categories save() 不应把推导出的 classic:true 写入原本没有 classic 的旧键');
  assert.equal(savedGroups.last?.office, 'btn-company-ppt', 'last 记录照常保存');
});

test('11. 性能回归：applyMoreBadge 单次汇总（含规则组与组内入口）只开关 1 次 data-hub-probe', async () => {
  const store = makeStore({ [railMode.COMPACT_KEY]: JSON.stringify({ enabled: true, pins: ['btn-company-assistant'] }) });
  const attrs = new Set();
  let probeAdds = 0, probeRemoves = 0;
  const mkNav = (id, cls = 'btn-shell-nav', unread = '') => {
    const badge = unread ? { className: 'tmx-unread', textContent: unread, hidden: false, classList: { contains: c => c === 'tmx-unread' }, getAttribute: () => null } : null;
    return {
      id, className: cls, style: {}, hidden: false, disabled: false, isConnected: true, children: [], dataset: {},
      classList: { contains: c => cls.split(/\s+/).includes(c), add() {}, remove() {}, toggle() {} },
      getAttribute: () => null, setAttribute() {}, toggleAttribute() {}, addEventListener() {},
      querySelector: sel => (sel === '.hub-more-n' ? moreBadge : null),
      querySelectorAll: sel => (badge && sel.includes('tmx-unread') ? [badge] : []),
    };
  };
  const moreBadge = { className: 'hub-more-n', textContent: '' };
  const moreBtn = mkNav('btn-hub-more', 'btn-shell-nav hub-more-btn');
  const ruleSub = mkNav('btn-rules', 'btn-shell-nav', '2');
  const rulesGroup = {
    ...mkNav('rail-group-rules', 'rail-group'),
    querySelectorAll: sel => (sel.includes('.rail-group-menu') ? [ruleSub] : []),
  };
  const navList = { children: [mkNav('btn-home'), mkNav('btn-teammates', 'btn-shell-nav', '1'), moreBtn], append() {}, querySelectorAll: () => [] };
  const byId = { 'onboarding-style': {}, 'btn-hub-more': moreBtn, 'rail-group-rules': rulesGroup };
  const doc = {
    documentElement: {
      dataset: {},
      hasAttribute: k => attrs.has(k),
      setAttribute: (k) => { if (k === 'data-hub-probe') probeAdds += 1; attrs.add(k); },
      removeAttribute: (k) => { if (k === 'data-hub-probe') probeRemoves += 1; attrs.delete(k); },
      toggleAttribute: (k, on) => { if (on) attrs.add(k); else attrs.delete(k); },
    },
    head: { append() {} },
    createElement: () => moreBtn,
    getElementById: id => byId[id] || null,
    querySelector: sel => (sel === '#scene-rail .rail-navigation' ? navList : null),
    querySelectorAll: () => [],
    addEventListener() {}, dispatchEvent() {},
    defaultView: {
      localStorage: store,
      getComputedStyle: () => ({ display: 'flex' }),
      setTimeout() {}, clearTimeout() {}, addEventListener() {},
    },
  };
  const api = layoutUi.mount({
    document: doc,
    distribution: { target: 'company' },
    ipcRenderer: { on() {}, invoke: async () => null },
    isOldUser: async () => false,
    notice() {},
  });
  await new Promise(r => setImmediate(r));
  probeAdds = 0; probeRemoves = 0;
  api.setRailMode('compact', { persist: false, notify: false });
  assert.equal(probeAdds, 1, '单次角标汇总只加 1 次 data-hub-probe');
  assert.equal(probeRemoves, 1, '单次角标汇总对称移除 1 次 data-hub-probe');
  assert.equal(attrs.has('data-hub-probe'), false);
  assert.equal(moreBadge.textContent, '3', '未固定入口与规则组子入口未读数正确合并');
});
