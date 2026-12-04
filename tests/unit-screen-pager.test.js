'use strict';
// 一个 Tab 一屏（2026-12-05）：规则页长正文、资源页能力列表按屏幕高度分页，页码记在本机。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pageStarts, perPage, clampPage, positionStore, mountPager } = require('../renderer/screen-pager');

const blocks = (heights, gap = 0, headings = []) => {
  let y = 0;
  return heights.map((h, i) => { const b = { top: y, bottom: y + h, heading: headings.includes(i) }; y += h + gap; return b; });
};

test('分页：等高块按可视高度切页，每页放得下多少放多少', () => {
  assert.deepEqual(pageStarts(blocks(Array(10).fill(100)), 350), [0, 3, 6, 9]);
  assert.deepEqual(pageStarts(blocks(Array(10).fill(100)), 1000), [0]);
  // 块间距计入占用：3 块 100 + 2 个 20 间距 = 340 ≤ 350
  assert.deepEqual(pageStarts(blocks(Array(6).fill(100), 20), 350), [0, 3]);
});

test('分页：比一页还高的块独占一页，不丢块、不死循环', () => {
  assert.deepEqual(pageStarts(blocks([100, 900, 100]), 300), [0, 1, 2]);
  assert.deepEqual(pageStarts([], 300), [0]);
  assert.deepEqual(pageStarts(blocks([50, 50]), 0), [0, 1]);
});

test('分页：标题不留在页尾，挪到下一页和正文在一起', () => {
  // 第 3 块（下标 2）是标题，原本恰好放在第 1 页末尾
  assert.deepEqual(pageStarts(blocks([100, 100, 40, 100, 100], 0, [2]), 250), [0, 2]);
  // 页上只有一个标题时不再往后挪，避免空页
  assert.deepEqual(pageStarts(blocks([300, 40], 0, [0]), 200), [0, 1]);
});

test('每页条数：可视高度 ÷ 行高，至少 1 条', () => {
  assert.equal(perPage(455, 90), 5);
  assert.equal(perPage(661, 70), 9);
  assert.equal(perPage(60, 90), 1);
  assert.equal(perPage(300, 0), 1);
  assert.equal(perPage(undefined, 80), 1);
});

test('页码越界时收回到最后一页或第一页（窗口变矮、筛选后条数变少）', () => {
  assert.equal(clampPage(5, 3), 2);
  assert.equal(clampPage(-1, 3), 0);
  assert.equal(clampPage('2', 4), 2);
  assert.equal(clampPage(NaN, 4), 0);
});

function memStorage() {
  const m = new Map();
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m };
}

test('记住位置：写进去再读出来一致；坏数据、存储异常都回到默认，不报错', () => {
  const st = memStorage();
  const pos = positionStore(st, 'hub.rules.position');
  assert.deepEqual(pos.read(), {});
  pos.write({ view: 'scenes', pages: { 'official:read': 3 } });
  assert.deepEqual(positionStore(st, 'hub.rules.position').read(), { view: 'scenes', pages: { 'official:read': 3 } });
  st.setItem('hub.rules.position', '{坏');
  assert.deepEqual(pos.read(), {});
  st.setItem('hub.rules.position', '[1,2]');
  assert.deepEqual(pos.read(), {});
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); } };
  assert.deepEqual(positionStore(broken, 'k').read(), {});
  assert.doesNotThrow(() => positionStore(broken, 'k').write({ a: 1 }));
  assert.deepEqual(positionStore(null, 'k').read(), {});
});

// 极简假 DOM：只实现 mountPager 用到的属性
function fakeDom(heights, boxHeight) {
  const listeners = {};
  const btn = dir => ({ dataset: { pager: String(dir) }, disabled: false, closest() { return this; } });
  const prev = btn(-1), next = btn(1), info = { textContent: '' };
  const pager = {
    hidden: true,
    addEventListener: (t, fn) => { listeners[t] = fn; },
    querySelector: sel => (sel === '[data-pager-info]' ? info : sel === '[data-pager="-1"]' ? prev : sel === '[data-pager="1"]' ? next : null),
    setAttribute() {},
  };
  const kids = heights.map(h => ({ h, hidden: false, tagName: 'P' }));
  const box = {
    isConnected: true, clientHeight: boxHeight, clientWidth: 800, scrollTop: 0, children: kids,
    getBoundingClientRect: () => ({ top: 0 }),
  };
  // 隐藏的块不占位：位置按可见块依次排
  for (const k of kids) {
    k.getBoundingClientRect = () => {
      let y = 0;
      for (const o of kids) { if (o === k) break; if (!o.hidden) y += o.h; }
      return { top: y, bottom: y + k.h };
    };
  }
  return { box, pager, kids, prev, next, info, click: el => listeners.click({ target: el }) };
}

test('翻页：上一页/下一页切换可见块，页码条显示第 N / M 页，页码交给调用方记住', () => {
  global.getComputedStyle = () => ({ paddingTop: '0', paddingBottom: '0', borderTopWidth: '0' });
  try {
    const d = fakeDom(Array(10).fill(100), 352);
    let saved = 0;
    const p = mountPager({ box: d.box, pager: d.pager, getPage: () => saved, setPage: v => { saved = v; } });
    assert.equal(p.pages(), 4);
    assert.equal(d.info.textContent, '第 1 / 4 页');
    assert.equal(d.pager.hidden, false);
    assert.equal(d.prev.disabled, true);
    assert.deepEqual(d.kids.map(k => k.hidden), [false, false, false, true, true, true, true, true, true, true]);
    d.click(d.next); d.click(d.next);
    assert.equal(saved, 2);
    assert.equal(d.info.textContent, '第 3 / 4 页');
    assert.deepEqual(d.kids.map((k, i) => k.hidden ? null : i).filter(i => i !== null), [6, 7, 8]);
    d.click(d.next); d.click(d.next);
    assert.equal(saved, 3, '最后一页再点下一页不越界');
    assert.equal(d.next.disabled, true);
  } finally { delete global.getComputedStyle; }
});

test('窗口变矮：重新量高后页数变多，记住的页码超出时收回到最后一页；放得下时收起页码条', () => {
  global.getComputedStyle = () => ({ paddingTop: '0', paddingBottom: '0', borderTopWidth: '0' });
  try {
    const d = fakeDom(Array(6).fill(100), 1000);
    let saved = 0;
    const p = mountPager({ box: d.box, pager: d.pager, getPage: () => saved, setPage: v => { saved = v; } });
    assert.equal(p.pages(), 1);
    assert.equal(d.pager.hidden, true);
    assert.ok(d.kids.every(k => !k.hidden));
    d.box.clientHeight = 252;
    p.measure();
    assert.equal(p.pages(), 3);
    assert.equal(d.pager.hidden, false);
    saved = 9;
    p.measure();
    assert.equal(d.info.textContent, '第 3 / 3 页');
  } finally { delete global.getComputedStyle; }
});

test('接线：规则页正文、场景、送达表分页并记住页签；资源页能力列表分页、详情超高折叠', () => {
  const rules = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'rules.js'), 'utf8');
  assert.match(rules, /paged\(content, 'official:'/);
  assert.match(rules, /paged\(content, 'scene:'/);
  assert.match(rules, /paged\(table, 'delivery'/);
  assert.match(rules, /positionStore\([^)]*'hub\.rules\.position'\)/);
  assert.match(rules, /S\.view = view;\s*\n\s*savePos\(\);/);
  const caps = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'capability-panel.js'), 'utf8');
  assert.match(caps, /class="cp-list-pager"/);
  assert.match(caps, /data-cp-list-page/);
  assert.match(caps, /function foldDetail\(\)/);
  assert.match(caps, /'hub\.capabilities\.listPage'/);
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'capability-panel.css'), 'utf8');
  assert.match(css, /\.cp-fit-mode \.cp-scroll\{display:flex;flex-direction:column;overflow:hidden\}/);
  const rcss = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'rules.css'), 'utf8');
  assert.match(rcss, /\.rl-view \{[^}]*height: 100%; min-height: 0;/);
});

const { rowFit, flattenBlocks } = require('../renderer/screen-pager');

// 模拟资源页「量列表 → 改每页条数 → 重绘」的循环：第 4 行摘要 3 行高 110，其余 66，列表高 330。
function settle(fitNext, maxRounds = 20) {
  const heights = [66, 66, 66, 110, 66, 66, 66, 66, 66, 66];
  let size = 6, rounds = 0;
  for (; rounds < maxRounds; rounds++) {
    const next = fitNext(330, heights.slice(0, size));
    if (next === size) return { size, rounds };
    size = next;
  }
  return { size, rounds };
}

test('行高不等：按「当前页最高行」算会 6→3→5→3 来回震荡；改为最高行只增不减后一轮就稳定', () => {
  const old = settle((box, hs) => perPage(box, Math.max(...hs)));
  assert.equal(old.rounds, 20, '旧算法不收敛（界面会无限重绘直到栈溢出）');
  const fit = rowFit();
  const now = settle((box, hs) => fit.next(box, hs, 'all|800'));
  assert.ok(now.rounds <= 2, `新算法 ${now.rounds} 轮才稳定`);
  assert.equal(now.size, 3);
});

test('行高不等：筛选条件或列表宽度变了才重新量最高行', () => {
  const fit = rowFit();
  assert.equal(fit.next(330, [66, 110], 'a|800'), 3);
  assert.equal(fit.next(330, [66], 'a|800'), 3, '同条件下最高行不回落');
  assert.equal(fit.next(330, [66], 'b|800'), 5, '换了筛选从头量');
  assert.equal(fit.next(330, [66], 'b|600'), 5);
});

function el(tag, kids = [], attrs = {}) {
  return { tagName: tag, children: kids, getAttribute: k => (k in attrs ? attrs[k] : null), hasAttribute: k => k in attrs };
}

test('正文拆块：长列表按列表项拆开，有序列表保留原编号；单项列表和其他块整块', () => {
  const ul = el('UL', [el('LI'), el('LI'), el('LI')]);
  const ol = el('OL', [el('LI'), el('LI')], { start: '3' });
  const one = el('UL', [el('LI')]);
  const p = el('P'), pre = el('PRE');
  const out = flattenBlocks({ children: [p, ul, ol, one, pre] });
  assert.equal(out.length, 1 + 3 + 2 + 1 + 1);
  assert.equal(out[0], p);
  assert.equal(out[1], ul.children[0]);
  assert.deepEqual([ol.children[0].value, ol.children[1].value], [3, 4]);
  assert.equal(out[6], one);
  assert.equal(out[7], pre);
});

test('接线 r2：原文模式不分页（卡片内滚动、可全选复制）；详情里正在编辑的段落保持展开；重绘有次数上限', () => {
  const rules = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'rules.js'), 'utf8');
  assert.match(rules, /S\.officialMode !== 'raw'\) pager = paged\(/);
  assert.match(rules, /S\.sceneMode !== 'sent'\) pager = paged\(/);
  assert.match(rules, /h\('pre', \{ class: 'rl-raw rl-raw-scroll'/);
  const caps = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'capability-panel.js'), 'utf8');
  assert.match(caps, /box\.querySelector\('form,input,textarea,select'\)/);
  assert.match(caps, /listFit\.next\(/);
  assert.match(caps, /fitDepth>=2\)return;/);
});

const { repage } = require('../renderer/screen-pager');

test('每页条数变了按当前页第一条换算页码：翻页时不漏项（复审反例：第 1 页 4 条 → 下一页变 5 条，第 5 条消失）', () => {
  assert.equal(repage(1, 4, 5), 0, '原来第 2 页从第 5 条开始，换成每页 5 条后它在第 1 页');
  assert.equal(repage(2, 3, 3), 2);
  assert.equal(repage(3, 5, 2), 7);
  // 模拟真实翻页：行高不等，每次重绘按新量到的行重算条数，一路点「下一页」到底，所有条目都看到过
  const heights = Array.from({ length: 31 }, (_, i) => (i % 4 === 3 ? 110 : i % 7 === 0 ? 88 : 66));
  const fit = rowFit();
  let size = 6, pg = 0;
  const seen = new Set();
  const draw = () => {
    for (let k = 0; k < 3; k++) {
      const rows = heights.slice(pg * size, (pg + 1) * size);
      const next = fit.next(330, rows, 'all|800');
      if (next === size) break;
      pg = repage(pg, size, next); size = next;
    }
    pg = clampPage(pg, Math.ceil(heights.length / size));
    heights.slice(pg * size, (pg + 1) * size).forEach((_, i) => seen.add(pg * size + i));
  };
  draw();
  for (let guard = 0; guard < 60 && pg < Math.ceil(heights.length / size) - 1; guard++) { pg++; draw(); }
  assert.equal(seen.size, heights.length, `漏看了 ${heights.length - seen.size} 条`);
});

test('记住的页码比现在的页数大时，第一次点「上一页」就往前翻', () => {
  global.getComputedStyle = () => ({ paddingTop: '0', paddingBottom: '0', borderTopWidth: '0' });
  try {
    const d = fakeDom(Array(6).fill(100), 252);
    let saved = 8;
    mountPager({ box: d.box, pager: d.pager, getPage: () => saved, setPage: v => { saved = v; } });
    assert.equal(d.info.textContent, '第 3 / 3 页');
    d.click(d.prev);
    assert.equal(saved, 1);
    assert.equal(d.info.textContent, '第 2 / 3 页');
  } finally { delete global.getComputedStyle; }
});

test('接线 r2b：加载中不收页码不写回；AI 覆盖段不吞「来源与配置」「如何使用」；重绘保留已展开段落；规则页重绘断开旧监听', () => {
  const caps = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'capability-panel.js'), 'utf8');
  assert.match(caps, /if\(listLoaded\)\{listPage=clampPage\(listPage,listPages\);listStore\.write/);
  assert.match(caps, /n\.tagName==='DETAILS'\|\|n\.classList\?\.contains\('cp-next'\)/);
  assert.match(caps, /listPage=repage\(listPage,listPageSize,size\)/);
  assert.match(caps, /function restoreDetailOpen\(\)/);
  const rules = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'rules.js'), 'utf8');
  assert.match(rules, /livePagers\.forEach\(p => p\.disconnect\(\)\)/);
});
