'use strict';

// A good DOM hit before hover is not proof that a physical click reached the
// control. Wait for layout *before* pressing. Never re-press on a missed click.
async function clickOnce(page, selector, waitFor) {
  const arg = JSON.stringify(selector);
  const locate = () => page.eval(`(() => {
    const el = document.querySelector(${arg});
    if (!el || el.disabled || !el.offsetHeight || !el.offsetWidth) return null;
    el.scrollIntoView({block: 'nearest', behavior: 'instant'});
    const b = el.getBoundingClientRect(), x = b.x + b.width / 2, y = b.y + b.height / 2;
    return el.contains(document.elementFromPoint(x, y)) ? {x,y} : null;
  })()`);
  const point = await waitFor(async () => {
    const start = await locate();
    if (!start) return null;
    await page.send('Input.dispatchMouseEvent', {type:'mouseMoved', ...start});
    await new Promise(resolve => setTimeout(resolve, 100));
    const end = await locate();
    return end && Math.hypot(end.x - start.x, end.y - start.y) < 1 ? end : null;
  }, '等待控件稳定 ' + selector);
  await page.eval(`(() => {
    const el = document.querySelector(${arg});
    const events = window.__hubClickEvidence = [];
    for (const type of ['pointerdown','pointerup','click']) {
      document.addEventListener(type, event => {
        events.push(event.isTrusted && el?.contains(event.target) ? type : type + ':' + event.target.tagName);
      }, {once:true, capture:true});
    }
    return true;
  })()`);
  for (const type of ['mousePressed','mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', {type, ...point, button:'left', clickCount:1});
  }
  const evidence = await page.eval('window.__hubClickEvidence.join(",")');
  if (evidence !== 'pointerdown,pointerup,click') {
    throw Error('单击未命中 ' + selector + ' at ' + Math.round(point.x) + ',' + Math.round(point.y) +
      ' events=' + (evidence || 'none'));
  }
}
module.exports = { clickOnce };
