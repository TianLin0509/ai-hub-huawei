'use strict';
// 2026-12-30：社区页 30 天趋势图遇到缺字段的旧数据按 0 画；图宽为 0 时点一下不报错，之后照常刷新。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { viewModel, pageHtml, createCommunityPage } = require('../renderer/community-page');
const mock = require('./fixtures/community-board-mock');
const { mountWorkspaceController } = require('./helpers/workspace-controller-headless');

test('缺合计、缺分区、空记录：整张图照常画出，缺的按 0', () => {
  const board = mock.hostBoard();
  board.daily = [{ d: '2026-12-27', dau: 32 }, { d: '2026-12-28' }, null, { d: '2026-12-29', dau: 30, zones: { yellow: 20, green: 10 } },
    { d: '2026-12-30', dau: 'x', zones: { yellow: 25, green: null, other: 5 } }];
  const vm = viewModel(board), html = pageHtml(vm);
  assert.doesNotMatch(html, /NaN|undefined/);
  assert.match(html, /data-max="32"/);
  assert.deepEqual(vm.daily.map(d => d.dau), [32, 0, 30, 0]);
  assert.deepEqual(vm.daily[2].zones, { yellow: 20, green: 10, other: 0 });
  assert.equal(viewModel({ ...board, daily: [{ d: '2026-12-30', missing: true }] }).daily[0].missing, true, '没有记录的日子仍标为缺数');
});

test('图宽为 0 时点一下不报错，恢复宽度后照常显示和刷新', async t => {
  const env = mountWorkspaceController(); t.after(env.cleanup);
  for (const [tag, id] of [['button', 'btn-community'], ['div', 'hub-system-footer']]) { const el = env.document.createElement(tag); el.id = id; env.document.body.appendChild(el); }
  const data = mock.hostBoard(); let push;
  const page = createCommunityPage({ document: env.document, window: env.window, ipcRenderer: {
    on: (ch, fn) => { if (ch === 'community:summary') push = fn; },
    invoke: async ch => (ch === 'community:get-board' ? { ...data, at: Date.now() } : { ok: true }) } });
  await page.open();
  const plot = env.document.getElementById('community-page').querySelector('.cmy-trend-plot');
  let width = 400;
  plot.getBoundingClientRect = () => ({ left: 0, width });
  plot.dispatchEvent({ type: 'pointermove', clientX: 200 });
  const tip = plot.querySelector('.cmy-trend-tip'), before = tip.innerHTML;
  assert.equal(tip.hidden, false);
  width = 0;
  assert.doesNotThrow(() => plot.dispatchEvent({ type: 'pointerdown', clientX: 0 }));
  assert.equal(tip.innerHTML, before);
  const errors = []; const onError = e => errors.push(e); process.on('unhandledRejection', onError); t.after(() => process.off('unhandledRejection', onError));
  push({}, { state: 'ok', online: 99, at: Date.now() + 5000 });
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(errors, []);
  assert.notEqual(env.document.getElementById('community-page').querySelector('.cmy-trend-plot'), plot, '页面已用新数据重画');
});
