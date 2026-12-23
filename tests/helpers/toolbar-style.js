'use strict';
// 顶栏「样式」面板里选一项（12-22 起外观、内容宽度、布局都收在这里）：真点按钮、真点选项，再按 Esc 收起。
// v：classic / clean / standard / wide / fill / single / two。clickSel、evaluate 由用例传进来。
async function pickToolbarStyle({ evaluate, clickSel, press }, v, { keepOpen = false } = {}) {
  const has = sel => evaluate(`!!document.querySelector(${JSON.stringify(sel)})`);
  const wait = async sel => { for (let i = 0; i < 25; i += 1) { if (await has(sel)) return; await new Promise(r => setTimeout(r, 200)); } throw new Error('样式面板里没有：' + sel); };
  if (!(await has('#toolbar-style-panel'))) await clickSel('#btn-toolbar-style');
  const item = `#toolbar-style-panel [data-pick="${v}"]`;
  await wait(item); await clickSel(item);
  await new Promise(r => setTimeout(r, 200));
  if (!keepOpen && await has('#toolbar-style-panel')) await press('Escape', 27);
}
module.exports = { pickToolbarStyle };
