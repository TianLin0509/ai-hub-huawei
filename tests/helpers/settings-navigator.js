'use strict';

// 在真实设置里逐个点开可见分类。不同发行版会裁剪模块，因此只枚举当前确实能点的子页。
async function settingsPages(cdp, click) {
  const sections = await cdp.eval('[...document.querySelectorAll("#cfg-sections [data-cfg-section]")].filter(e=>e.offsetWidth).map(e=>e.dataset.cfgSection)');
  const pages = [];
  for (const section of sections) {
    await click('[data-cfg-section="' + section + '"]');
    const tabs = await cdp.eval('[...document.querySelectorAll("#cfg-tabs [data-cfg-tab-btn]")].filter(e=>e.offsetWidth).map(e=>e.dataset.cfgTabBtn)');
    if (!tabs.length) throw Error('分类里没有可见设置 ' + section);
    for (const tab of tabs) pages.push({ section, tab });
  }
  return pages;
}
async function visitSetting(click, section, tab) {
  await click('[data-cfg-section="' + section + '"]');
  await click('#cfg-tab-' + tab);
}
// 先等到配置异步加载完，再点分类，避免初次打开还在读盘时点到背后的主页。
async function openSettingsAt(cdp, click, tab) {
  const page = require('../../renderer/settings-navigation').TABS.find(t => t.id === tab);
  if (!page) throw Error('未知的设置页 ' + tab);
  await require('./rail-nav').railClick(cdp, click, 'btn-options');
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    if (await cdp.eval('!!document.getElementById("cfg-sections")?.offsetWidth')) {
      await visitSetting(click, page.group, tab);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Error('设置没有打开 ' + tab);
}
module.exports = { settingsPages, visitSetting, openSettingsAt };
