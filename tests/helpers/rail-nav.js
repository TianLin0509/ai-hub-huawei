'use strict';
// 像用户一样从左栏进某个功能，都用调用方给的真实鼠标点击：6 大类侧栏走「大类 → 页签」或「头像 → 菜单」，原来的侧栏直接点按钮。
// 旧按钮在 6 大类侧栏里是收起的，不能靠脚本点看不见的它来算通过。click(选择器) 要自己等元素出现、被盖住时报错。
const { CATS } = require('../../renderer/rail-categories');
const ME = ['btn-profile', 'btn-rail-accounts', 'btn-theme', 'btn-options'];
const js = v => JSON.stringify(v);
const grouped = c => c.eval(`!!document.documentElement.dataset.railGroups&&document.documentElement.dataset.cardStyle!=='clean'&&!!document.querySelector('#rail-cats .rail-cat')`);
const compact = c => c.eval(`document.documentElement.hasAttribute('data-hub-compact')&&!!document.getElementById('btn-hub-more')`);
async function railClick(c, click, id) {
  if (await compact(c)) {
    const visibleOnRail = await c.eval(`(()=>{const e=document.getElementById(${js(id)});return !!e&&e.getBoundingClientRect().width>0})()`);
    if (visibleOnRail) return click('#' + id);
    await click('#btn-hub-more');
    const itemSel = `.hub-compact-pop .hub-more-item[data-entry-id=${js(id)}]`;
    return click(itemSel);
  }
  if (!await grouped(c)) return click('#' + id);
  if (ME.includes(id)) { await click('#rail-me'); return click(`.rail-me-menu [data-key="${id}"]`); }
  const cat = CATS.find(x => x.items.includes(id)) || CATS.find(x => x.rest);
  await click(`#rail-cats [data-key="${cat.id}"]`);
  // 只有一项的大类没有页签，点大类就到了；有页签的再点那一个。
  for (const end = Date.now() + 10000; Date.now() < end; await new Promise(r => setTimeout(r, 100))) {
    const at = await c.eval(`(()=>{const t=document.querySelector('#cat-tabs [data-key=${js(id)}]');return{tab:!!t&&t.getClientRects().length>0,on:document.getElementById(${js(id)})?.classList.contains('cw-current')}})()`);
    if (at.tab) return click(`#cat-tabs [data-key="${id}"]`);
    if (at.on) return;
  }
  throw new Error('左栏里没有找到 ' + id);
}
// 用户现在能不能从左栏进到这个功能（没开启、被裁掉的都算不能）。
const railHas = async (c, id) => ((await grouped(c)) || (await compact(c)))
  ? c.eval(`(()=>{const b=document.getElementById(${js(id)});return !!b&&!b.hidden&&b.style.display!=='none'})()`)
  : c.eval(`(()=>{const b=document.getElementById(${js(id)});return !!b&&!b.hidden&&b.getBoundingClientRect().width>0})()`);
module.exports = { railClick, railHas };
