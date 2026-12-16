'use strict';
// 启动中心 F1 布局（2026-12-09）把一批控件挪进了弹层：工作目录三选项 / 项目库 / 最近工作区 / 默认目录页脚 → 「工作目录」弹层，
// 老 e2e 直接点这些控件会因「不可见」失败。用法：点之前先 await revealLaunchControl(cdp, selector, click)，
// 它判断目标在哪个弹层里、弹层没开就先用鼠标点开对应按钮；不在弹层里（或关掉了 F1）时什么都不做。不改断言、不改点击方式。
const OPENERS = Object.freeze({
  'lc-f1-pop-dir': '#lc-f1-dir',
  'lc-f1-pop-model': '#lc-f1-model',
  'lc-f1-pop-more': '#lc-f1-more',
  'lc-f1-pop-mcp': '#lc-f1-mcp',
});

// 在页面里求值：目标所在弹层的 id（不在弹层里、或弹层已开、或元素不存在返回空串）。
function popOfExpression(selector) {
  const s = JSON.stringify(selector);
  return `(()=>{const e=document.querySelector(${s});if(!e)return '';const p=e.closest('.lc-f1-pop');if(!p||!p.hidden)return '';return p.id||'';})()`;
}

// 「高级设置」（2026-12-16）收着时，高级区里的控件看不见：先点开关展开（展开状态记在本地，之后不用再点）。
const advCollapsedExpression = selector => `(()=>{const e=document.querySelector(${JSON.stringify(selector)});const w=e&&e.closest('#lc-f1-adv');return !!(w&&w.hidden);})()`;

async function revealLaunchControl(cdp, selector, click, { sleep = ms => new Promise(r => setTimeout(r, ms)), timeoutMs = 5000 } = {}) {
  if (await cdp.eval(advCollapsedExpression(selector))) {
    await click('#lc-f1-adv-toggle');
    const deadline = Date.now() + timeoutMs;
    while (await cdp.eval(advCollapsedExpression(selector))) { if (Date.now() > deadline) throw new Error('点「高级设置」后高级区没展开'); await sleep(100); }
    return true;
  }
  const pop = await cdp.eval(popOfExpression(selector));
  if (!pop) return false;
  const opener = OPENERS[pop];
  if (!opener) throw new Error(`F1 弹层 ${pop} 没有已知的打开按钮`);
  await click(opener);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cdp.eval(`!document.getElementById(${JSON.stringify(pop)}).hidden`)) return true;
    await sleep(100);
  }
  throw new Error(`点 ${opener} 后弹层 ${pop} 没打开`);
}

// 未安装的 Agent 行在「一键安装」列表（.lc-f1-missing）里，选择器 .new-session-option[data-kind=X] 照样能找到，不用改。
module.exports = { OPENERS, popOfExpression, advCollapsedExpression, revealLaunchControl };
