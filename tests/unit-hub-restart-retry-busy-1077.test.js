'use strict';
// Issue #1077：两项以上恢复失败时，A 正在重试再点 B 的「重试」，主进程按 busy 回 {ok:false,message}，
// 渲染端把它当成进度计划去画：摘要变「正在恢复 0 个会话 · 已恢复 0」、失败列表被清空、原因不显示。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHubRestartController } = require('../renderer/hub-restart-controller.js');

function el(tag) {
  const node = {
    tagName: tag, children: [], hidden: false, dataset: {}, textContent: '', title: '', disabled: false, attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; }, addEventListener() {},
    append(...kids) { this.children.push(...kids); }, replaceChildren(...kids) { this.children = kids; },
  };
  return node;
}
function setup() {
  const body = el('body');
  const document = { body, getElementById: () => null, createElement: el };
  const handlers = {}, pending = [];
  const ipcRenderer = {
    on(ch, fn) { handlers[ch] = fn; },
    invoke(ch, id) { return new Promise(resolve => pending.push({ ch, id, resolve })); },
  };
  createHubRestartController({ document, ipcRenderer, flush: async () => {}, getView: () => ({}), restoreView: async () => {} });
  const panel = body.children[0];
  const [row, list] = panel.children;
  const summary = row.children[1];
  const retryOf = id => list.children.find(li => li.children[0].textContent.startsWith(id + ' ·')).children[1];
  return { handlers, pending, summary, list, retryOf };
}
const plan = {
  id: 'p1', phase: 'done', token: 't',
  sessions: [
    { id: 'A', title: 'A', status: 'error', message: '启动失败' },
    { id: 'B', title: 'B', status: 'error', message: '启动失败' },
    { id: 'C', title: 'C', status: 'restored' },
  ],
  groups: [],
};

test('#1077 a refused retry keeps the summary and the failure list, and says why', async () => {
  const ui = setup();
  ui.handlers['hub-restart:progress'](null, plan);
  assert.equal(ui.summary.textContent, '恢复完成 · 2 项需要你看一眼');
  ui.retryOf('A').onclick();            // A 重试中（主进程还没返回）
  const clickB = ui.retryOf('B').onclick();
  const b = ui.pending.find(p => p.id === 'B');
  b.resolve({ ok: false, message: '正在恢复其它会话，等它结束后再重试' });
  await clickB;
  assert.doesNotMatch(ui.summary.textContent, /正在恢复 0 个会话/);
  assert.equal(ui.summary.textContent, '恢复完成 · 2 项需要你看一眼');
  assert.equal(ui.list.children.length, 2, 'failure rows stay');
  const bLabel = ui.list.children.find(li => li.children[0].textContent.startsWith('B ·')).children[0];
  assert.match(bLabel.textContent, /正在恢复其它会话/);
  assert.equal(ui.retryOf('B').textContent, '重试');
  assert.equal(ui.retryOf('B').disabled, false);
});

test('#1077 a successful retry still renders the returned plan', async () => {
  const ui = setup();
  ui.handlers['hub-restart:progress'](null, plan);
  const clickA = ui.retryOf('A').onclick();
  ui.pending.find(p => p.id === 'A').resolve({ ...plan, sessions: plan.sessions.map(s => s.id === 'A' ? { ...s, status: 'restored' } : s) });
  await clickA;
  assert.equal(ui.summary.textContent, '恢复完成 · 1 项需要你看一眼');
  assert.equal(ui.list.children.length, 1);
});
