'use strict';
// 年度徽章入口可搜、可查、可直达（2026-12-20）：说明书 + 功能索引 + Ctrl+K/设置搜索跳转定位。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = process.env.ANNUAL_BADGE_TEST_ROOT || path.join(__dirname, '..');
const search = require(path.join(ROOT, 'renderer', 'feature-search.js'));
const sectionPick = require(path.join(ROOT, 'core', 'help-ask', 'section-pick.js'));

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...c) => c.forEach(x => set.add(x)),
    remove: (...c) => c.forEach(x => set.delete(x)),
    contains: c => set.has(c),
    has: c => set.has(c),
  };
}

function makeFakeElement({ id = '', tagName = 'BUTTON', textContent = '', hidden = false, cssDisplay = 'block', onClick = null } = {}) {
  const el = {
    id,
    tagName,
    textContent,
    hidden,
    disabled: false,
    style: { display: '' },
    classList: makeClassList(),
    _cssDisplay: cssDisplay,
    scrolled: false,
    clicked: 0,
    get offsetWidth() { return 100; },
    getAttribute: () => null,
    closest: () => null,
    getClientRects: () => (el.hidden ? [] : [{ width: 80, height: 28 }]),
    scrollIntoView: () => { el.scrolled = true; },
    click() {
      el.clicked += 1;
      onClick?.();
    },
  };
  return el;
}

function makeFakeEnv({ assistantOn, navHidden = false, hasOptionalMenu = true, showGate = true, flipOnAfterOpen = false } = {}) {
  const attrs = new Map();
  const root = {
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: k => attrs.delete(k),
    hasAttribute: k => attrs.has(k),
  };
  const head = { appended: [], appendChild: node => head.appended.push(node) };
  const bySelector = new Map();
  const byId = new Map();
  let curAssistantOn = !!assistantOn;
  const optionalMenuEl = hasOptionalMenu ? makeFakeElement({ id: 'options-optional-features', textContent: 'Optional features' }) : null;
  const ofItemEl = makeFakeElement({ tagName: 'LABEL', textContent: 'Assistant · Today work & chat', hidden: true });
  const ofCheckboxEl = makeFakeElement({ tagName: 'INPUT', textContent: '', hidden: true });
  ofCheckboxEl.closest = sel => (sel && sel.includes('.of-item') ? ofItemEl : null);
  const badgeBtn = makeFakeElement({ textContent: '年度徽章', hidden: true });
  const gateOnBtn = makeFakeElement({ textContent: '开启助理', hidden: true });
  const assistantBtn = makeFakeElement({
    id: 'btn-company-assistant',
    textContent: '助理',
    cssDisplay: navHidden ? 'none' : 'block',
    onClick: () => {
      if (flipOnAfterOpen) curAssistantOn = true;
      if (curAssistantOn) badgeBtn.hidden = false;
      else if (showGate) gateOnBtn.hidden = false;
    },
  });
  if (optionalMenuEl) {
    optionalMenuEl.click = () => {
      optionalMenuEl.clicked += 1;
      ofItemEl.hidden = false;
      ofCheckboxEl.hidden = false;
    };
    bySelector.set('#options-optional-features', optionalMenuEl);
    byId.set('options-optional-features', optionalMenuEl);
  }
  bySelector.set('#btn-company-assistant', assistantBtn);
  bySelector.set('#company-assistant-page [data-ca="annual-badges"]', badgeBtn);
  bySelector.set('.of-gate[data-feature="assistant"]:not([hidden]) [data-of-gate="on"]', gateOnBtn);
  bySelector.set('.optional-features-dialog [data-of-id="assistant"]', ofCheckboxEl);
  byId.set('btn-company-assistant', assistantBtn);

  const view = {
    getComputedStyle: el => ({ display: el._cssDisplay || 'block' }),
  };
  const doc = {
    documentElement: root,
    defaultView: view,
    head,
    getElementById: id => byId.get(id) || null,
    createElement: tag => ({ tagName: tag.toUpperCase(), id: '', textContent: '' }),
    querySelector: sel => {
      const el = bySelector.get(sel) || null;
      if (!el) return null;
      if (sel.includes(':not([hidden])') && el.hidden) return null;
      return el;
    },
    querySelectorAll: sel => (sel === '.optional-features-dialog .of-item' ? [ofItemEl] : []),
  };
  for (const el of [assistantBtn, badgeBtn, gateOnBtn, optionalMenuEl, ofItemEl, ofCheckboxEl].filter(Boolean)) {
    el.ownerDocument = doc;
  }
  const win = {
    __optionalFeatures: {
      list: () => [{ id: 'assistant', name: '助理', on: curAssistantOn }],
      get: id => (id === 'assistant' ? { id: 'assistant', name: '助理', on: curAssistantOn } : null),
    },
  };
  return { doc, win, assistantBtn, badgeBtn, gateOnBtn, optionalMenuEl, ofItemEl, ofCheckboxEl };
}

test('功能索引与 Ctrl+K 搜索：输入「年度徽章」「徽章」「社交画像」「ndhz」首条均命中年度徽章', () => {
  const items = search.loadFeatureIndex();
  for (const q of ['年度徽章', '徽章', '社交画像', 'ndhz']) {
    const hit = search.searchFeatures(q, items)[0];
    assert.ok(hit, `查询「${q}」无结果`);
    assert.equal(hit.name, '年度徽章', `查询「${q}」首条应为年度徽章`);
    assert.equal(hit.where, '助理 → 页头右上');
    assert.equal(hit.optional, 'assistant');
    assert.deepEqual(hit.steps, [
      { click: '#btn-company-assistant' },
      { highlight: '#company-assistant-page [data-ca="annual-badges"]' },
    ]);
  }
});

test('说明书与「问问 Hub」均收录年度徽章入口路径（含助理未开启与 WeLink 登录前提）', () => {
  const manuals = ['manual-member.md', 'manual-public.md']
    .map(name => path.join(ROOT, 'core', 'help-ask', name))
    .filter(file => fs.existsSync(file));
  assert.ok(manuals.length >= 1);
  for (const file of manuals) {
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /年度徽章/);
    assert.match(text, /助理[\s\S]{0,40}页头右上/);
    assert.match(text, /年度徽章[\s\S]{0,160}开启/);
    assert.match(text, /年度徽章[\s\S]{0,200}WeLink/);
    const picked = sectionPick.pick(text, '年度徽章在哪');
    assert.match(picked.text, /年度徽章/);
    assert.match(picked.text, /页头右上/);
    const hints = sectionPick.indexHints('年度徽章在哪', {
      items: search.loadFeatureIndex(),
    });
    assert.ok(hints.some(h => h.includes('年度徽章') && h.includes('助理 → 页头右上')), `索引提示未命中年度徽章：${JSON.stringify(hints)}`);
    const socialHints = sectionPick.indexHints('社交画像在哪', {
      items: search.loadFeatureIndex(),
    });
    assert.ok(socialHints.some(h => h.includes('年度徽章') && h.includes('助理 → 页头右上')), `社交画像索引提示未命中：${JSON.stringify(socialHints)}`);
  }
});

test('runFeature 三态：助理已开启直达高亮「年度徽章」；助理未开启打开助理页并高亮「开启助理」；左栏收起时去可选功能', async () => {
  const item = search.searchFeatures('年度徽章')[0];

  // 1) 助理已开启：点击助理入口并高亮页头右上「年度徽章」按钮
  const onEnv = makeFakeEnv({ assistantOn: true, navHidden: false });
  const onMsgs = [];
  assert.equal(search.availability(onEnv.doc, onEnv.win, item), 'go');
  const r1 = await search.runFeature(item, { document: onEnv.doc, window: onEnv.win, showMessage: m => onMsgs.push(m) });
  assert.equal(r1.ok, true);
  assert.equal(onEnv.assistantBtn.clicked, 1);
  assert.equal(onEnv.badgeBtn.classList.has('hub-search-flash'), true);
  assert.equal(onMsgs.length, 0);

  // 2) 助理未开启但左侧栏企鹅图标还在（默认态）：点开助理页、高亮「开启助理」按钮并提示
  const offEnv = makeFakeEnv({ assistantOn: false, navHidden: false });
  const offMsgs = [];
  assert.equal(search.availability(offEnv.doc, offEnv.win, item), 'go');
  const r2 = await search.runFeature(item, { document: offEnv.doc, window: offEnv.win, showMessage: m => offMsgs.push(m) });
  assert.equal(r2.ok, true);
  assert.equal(offEnv.assistantBtn.clicked, 1);
  assert.equal(offEnv.gateOnBtn.classList.has('hub-search-flash'), true);
  assert.equal(offEnv.badgeBtn.classList.has('hub-search-flash'), false);
  assert.ok(offMsgs.some(m => m.includes('年度徽章') && m.includes('助理') && m.includes('开启')));

  // 3) 助理已关闭且左侧入口已收起（含英文界面无中文文案）：availability 为 enable，走 data-of-id="assistant" 高亮整行
  const hiddenEnv = makeFakeEnv({ assistantOn: false, navHidden: true });
  const hiddenMsgs = [];
  assert.equal(search.availability(hiddenEnv.doc, hiddenEnv.win, item), 'enable');
  const r3 = await search.runFeature(item, { document: hiddenEnv.doc, window: hiddenEnv.win, showMessage: m => hiddenMsgs.push(m) });
  assert.equal(r3.ok, true);
  assert.equal(hiddenEnv.optionalMenuEl.clicked, 1);
  assert.equal(hiddenEnv.ofItemEl.classList.has('hub-search-flash'), true);
  assert.ok(hiddenMsgs.some(m => m.includes('助理') && m.includes('可选功能')));

  // 4) 门禁按钮未出现时：若异步刷新后已开启则继续高亮「年度徽章」；仍未开启则回退到可选功能弹窗，不可达时返回失败
  const flippedEnv = makeFakeEnv({ assistantOn: false, navHidden: false, showGate: false, flipOnAfterOpen: true });
  const r4 = await search.runFeature(item, { document: flippedEnv.doc, window: flippedEnv.win });
  assert.equal(r4.ok, true);
  assert.equal(flippedEnv.badgeBtn.classList.has('hub-search-flash'), true);

  const fallbackEnv = makeFakeEnv({ assistantOn: false, navHidden: false, showGate: false, hasOptionalMenu: true });
  const fbMsgs = [];
  const r5 = await search.runFeature(item, { document: fallbackEnv.doc, window: fallbackEnv.win, showMessage: m => fbMsgs.push(m) });
  assert.equal(r5.ok, true);
  assert.equal(fallbackEnv.optionalMenuEl.clicked, 1);
  assert.equal(fallbackEnv.ofItemEl.classList.has('hub-search-flash'), true);
  assert.ok(fbMsgs.some(m => m.includes('可选功能')));

  const failEnv = makeFakeEnv({ assistantOn: false, navHidden: false, showGate: false, hasOptionalMenu: false });
  const failMsgs = [];
  const r6 = await search.runFeature(item, { document: failEnv.doc, window: failEnv.win, showMessage: m => failMsgs.push(m) });
  assert.equal(r6.ok, false);
  assert.ok(failMsgs.some(m => m.includes('没找到')));
});
