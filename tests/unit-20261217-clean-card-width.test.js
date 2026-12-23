'use strict';
// 清爽视图也能调卡片宽度（ROI ①）：宽度按钮不再被藏，阅读栏随三档放宽，默认仍 720。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cw = require('../renderer/card-width');

const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'clean-paper.css'), 'utf8');

test('清爽视图不再把卡片宽度按钮藏掉', () => {
  const hideRule = css.split('\n').filter(l => /display:\s*none\s*!important/.test(l) && l.includes('#btn-card-width') && !l.includes('[hidden]'));
  assert.deepEqual(hideRule, [], '清爽视图里不应有无条件藏 #btn-card-width 的规则');
  const groupHide = css.match(/#app-toolbar #toolbar-crumb\[data-mode="view"\],[\s\S]*?\{ display: none !important; \}/);
  assert.ok(groupHide && !groupHide[0].includes('#btn-card-width'));
});

test('阅读栏宽度跟着卡片宽度设置走，默认 720 不变', () => {
  assert.match(css, /:root\[data-card-style="clean"\] \{ --cp-col: 720px;/);
  assert.match(css, /\[data-card-width="wide"\] \{ --cp-col: 1200px; \}/);
  assert.match(css, /\[data-card-width="fill"\] \{ --cp-col: 100%;/);
  assert.match(css, /> \.turn-card \{[^}]*max-width: var\(--cp-col\) !important/);
  assert.doesNotMatch(css, /> \.turn-card \{[^}]*max-width: 720px/);
  assert.match(css, /calc\(\(100% - var\(--cp-col\)\) \/ 2\)/);
});

test('清爽视图标准档是 720，两侧空位按 720 算', () => {
  assert.equal(cw.CLEAN_STANDARD_PX, 720);
  const at = cw.CLEAN_STANDARD_PX + cw.ROOM_SLACK_PX; // 880
  assert.equal(cw.quickButtonVisible({ sessionView: true, split: false, mode: 'standard', available: at, clean: true }), true);
  assert.equal(cw.quickButtonVisible({ sessionView: true, split: false, mode: 'standard', available: at - 1, clean: true }), false);
  assert.equal(cw.quickButtonVisible({ sessionView: true, split: false, mode: 'standard', available: at, clean: false }), false, '经典视图门槛不变（880+160）');
});

// 审查 r1 后回归（e2e-20261211-clean-paper 实测）：顶栏刚好差一点时，宽度按钮收进「⋯」→「⋯」冒出来占掉同样宽度 → 视图开关也被挤进去。
// 清爽下宽度按钮放不下就直接藏起（基线清爽本就不显示它），不进「⋯」，视图开关保留。
test('清爽顶栏差一点放不下：宽度按钮直接藏起，不连带把视图开关收进「⋯」', () => {
  const { fit } = require('../renderer/toolbar-overflow');
  const cls = () => { const s = new Set(); return { add: c => s.add(c), remove: c => s.delete(c), contains: c => s.has(c) }; };
  const make = () => {
    const bar = { classList: cls() };
    const items = [['width', 30], ['view', 130], ['layout', 60]].map(([name, width]) => {
      const el = { name, width, id: name === 'width' ? 'btn-card-width' : name, classList: cls() };
      el.getClientRects = () => (el.classList.contains('tb-collapsed') ? [] : [{}]);
      return el;
    });
    const used = () => items.reduce((n, el) => n + (el.getClientRects().length ? el.width : 0), 0) + (bar.classList.contains('tb-overflowing') ? 30 : 0);
    return { bar, items, tight: () => used() > 200 }; // 220 > 200：差 20px
  };
  const old = make();
  assert.deepEqual(fit(old.bar, old.items, old.tight).map(e => e.name), ['width', 'view'], '不区分时：视图开关被连带收起（问题复现）');
  const now = make();
  const out = fit(now.bar, now.items, now.tight, () => null, el => el.id === 'btn-card-width');
  assert.deepEqual(out, [], '「⋯」里没有东西');
  assert.equal(now.bar.classList.contains('tb-overflowing'), false, '「⋯」不出现');
  assert.equal(now.items[0].classList.contains('tb-collapsed'), true, '宽度按钮藏起');
  assert.equal(now.items[1].classList.contains('tb-collapsed'), false, '视图开关保留');
});
