'use strict';
// 从侧栏打开圆桌：指定的那一场（或「选人」界面）必须真的切过去。
// 打开前的「收起其他视图」会顺带调到圆桌自己的 close()，不能把刚发起的这次打开也作废。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const ui = read('renderer/web-roundtable-ui.js'), main = read('renderer/renderer.js');
const cut = (from, to) => { const i = ui.indexOf(from), j = ui.indexOf(to, i); assert.ok(i > 0 && j > i, `找得到 ${from}`); return ui.slice(i, j); };

// 真跑 open / close；beforeShow 照 renderer.js 的接法调回 close()。
function mount(list = async () => ({ tables: [] })) {
  const targets = [], shown = [];
  const panel = { hidden: true }, surface = { setTarget: t => targets.push(t), settleFullscreen() {}, exitFullscreen: async () => {}, beforeHide() {} };
  const api = new Function('panel', 'document', 'primarySurface', 'place', 'observer', 'call', 'acceptData', 'report', 'notifySubscribers', 'afterShow', 'hook',
    `let openSeq = 0; const beforeShow = () => hook.close();\n${cut('  async function open({ tableId: wanted', '  function leave()')}\nhook.close = close; return { open, close };`)(
    panel, { body: { classList: { add() {}, remove() {} } }, getElementById: () => null }, surface, () => {}, null, list, () => {}, e => { throw e; }, () => {}, () => shown.push(1), {});
  return { ...api, targets, shown, panel };
}

test('接线前提：收起其他视图确实会调到圆桌自己的 close()', () => {
  assert.match(main, /beforeShow: \(\) => \{ escapeToHome\(\); setShellNavActive\(null\); \},\n\s+afterShow: \(\) => \{ hubWebSessionsUi/);
  const from = main.indexOf('function escapeToHome()');
  assert.match(main.slice(from, main.indexOf('\n}\n', from)), /__webRoundtableHide\?\.\(\)/);
  assert.match(main, /__webRoundtableHide = \(\) => hubWebRoundtableUi\.close\(\)/);
});

test('点「＋ 圆桌群聊」进选人界面，点侧栏第二场就打开第二场', async () => {
  const h = mount();
  await h.open({ setup: true });
  assert.equal(h.targets.length, 1, '选人界面没切过去');
  assert.equal(h.targets[0].setup, true);
  await h.open({ tableId: 'second' });
  assert.equal(h.targets.at(-1).tableId, 'second');
  assert.equal(h.shown.length, 2);
  assert.equal(h.panel.hidden, false);
});

test('连着点两场只认后一场；等的时候关掉面板就不再打开', async () => {
  const waits = [], h = mount(() => new Promise(r => waits.push(r)));
  const a = h.open({ tableId: 'a' }), b = h.open({ tableId: 'b' });
  waits[1]({ tables: [] }); await b; waits[0]({ tables: [] }); await a;
  assert.deepEqual(h.targets.map(t => t.tableId), ['b']);
  const c = h.open({ tableId: 'c' }); h.close(); waits[2]({ tables: [] }); await c;
  assert.equal(h.targets.length, 1); assert.equal(h.panel.hidden, true);
});
