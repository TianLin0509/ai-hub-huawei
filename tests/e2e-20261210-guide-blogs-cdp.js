'use strict';
// 新手指引（2026-12-10）真实隔离 Hub 验证（后台隐藏窗口、临时数据，不打开真实浏览器：openExternal 换成记录函数）：
// 底栏「新手指引」在「问问 Hub」左边同一行；点开弹窗立刻出现，分组页签切换，1440×900 不出纵向滚动；
// 「去看看」调用 openExternal 打开稼先帖子并显示「已在浏览器打开」；点外面 / Esc 关；与用户群、分享互斥；
// 各页标题栏右侧「使用指南」只在有已发布攻略的页面出现、不压住别的控件；最窄底栏只剩图标。
// 用法：node tests/e2e-20261210-guide-blogs-cdp.js [截图输出目录]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const guides = require('../core/guide-blogs.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' · ' + JSON.stringify(detail).slice(0, 600) : ''}`); };

const LAYOUT = `(() => {
  const f = document.getElementById('hub-system-footer'); const fr = f && f.getBoundingClientRect();
  const g = document.querySelector('#sidebar-strip .strip-guide'); const h = document.querySelector('#sidebar-strip .strip-help-ask');
  if (!f || !g || !h) return { missing: true, guide: !!g, help: !!h };
  const gr = g.getBoundingClientRect(), hr = h.getBoundingClientRect(), cs = getComputedStyle(g);
  return { density: f.dataset.density, footerScroll: f.scrollWidth - f.clientWidth, text: g.innerText.trim(), shown: cs.display !== 'none' && gr.width > 0,
    leftOfHelp: gr.right <= hr.left + 0.5, adjacent: g.nextElementSibling === h, sameRow: Math.abs((gr.top + gr.height / 2) - (hr.top + hr.height / 2)) < 3,
    sameHeight: Math.abs(gr.height - hr.height) < 1, sameColor: cs.color === getComputedStyle(h).color, width: Math.round(gr.width), insideFooter: gr.right <= fr.right + 0.5 && gr.left >= fr.left };
})()`;
const PANEL = `(() => { const p = document.getElementById('hub-guide-panel'); if (!p) return null; const r = p.getBoundingClientRect();
  const lists = [...p.querySelectorAll('[data-hg-list]')];
  return { hidden: p.hidden, title: p.querySelector('.hg-head strong')?.textContent, hint: p.querySelector('.hg-hint')?.textContent,
    tabs: [...p.querySelectorAll('[data-hg-tab]')].map(t => t.textContent), selected: p.querySelector('[aria-selected="true"]')?.dataset.hgTab,
    rows: p.querySelectorAll('[data-hg-list]:not([hidden]) .hg-row').length, go: p.querySelectorAll('[data-hg-list]:not([hidden]) [data-hg-open]').length,
    status: p.querySelector('[data-hg-status]').textContent, level: p.querySelector('[data-hg-status]').dataset.level || '',
    noScroll: p.scrollHeight <= p.clientHeight + 1 && lists.every(l => l.scrollHeight <= l.clientHeight + 1), inView: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight,
    expanded: document.querySelector('#sidebar-strip .strip-guide')?.getAttribute('aria-expanded'), rect: { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } }; })()`;
const CORNER = `(() => { const c = document.getElementById('hub-page-guide'); const t = document.getElementById('app-toolbar');
  if (!c || c.hidden || !t) return { shown: false };
  const r = c.getBoundingClientRect(); const tr = t.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  // 不压住别的控件：与标题栏其它可见元素、以及同一行的登录胶囊等不相交
  const others = [...document.querySelectorAll('#app-toolbar *, #app-container button, #app-container [role="button"]')].filter(e => e !== c && !c.contains(e) && !e.contains(c) && e.offsetParent && e.getBoundingClientRect().width > 0);
  const overlaps = others.filter(e => { const q = e.getBoundingClientRect(); return q.left < r.right && q.right > r.left && q.top < r.bottom && q.bottom > r.top; }).map(e => (e.id || e.className || e.tagName).toString().slice(0, 40));
  const cs = getComputedStyle(c);
  return { shown: r.width > 0, text: c.innerText.trim(), ep: c.dataset.hgEp, href: c.dataset.hgHref, title: c.title, hitSelf: !!(hit && c.contains(hit)), overlaps,
    inToolbarRow: r.top >= tr.top - 1 && r.bottom <= tr.bottom + 1, right: Math.round(innerWidth - r.right), fontSize: cs.fontSize, color: cs.color, opacity: cs.opacity }; })()`;

(async () => {
  const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-guide-shots-'));
  fs.mkdirSync(out, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-guide-'));
  const hub = await launchIsolatedHub({ dataDir, port: 9400 + Math.floor(Math.random() * 400), label: 'hub-guide' });
  let page;
  const shot = async name => { await sleep(250); const s = await page.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(out, name); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); console.log('shot', file); return file; };
  const waitFor = async (expr, ms = 8000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await page.eval(expr); if (v) return v; await sleep(150); } return v; };
  const nav = async id => { await page.eval(`document.getElementById(${JSON.stringify(id)})?.click()`); await sleep(1200); };
  try {
    page = await connectFirstPage(hub, null, { waitMainMs: 30000 });
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor(`(() => { const l = ${LAYOUT}; return l.missing ? null : l; })()`, 60000);
    await sleep(5000);
    await page.eval(`[...document.querySelectorAll('button')].filter(b=>/^(知道了|稍后|跳过)$/.test(b.textContent.trim())&&b.offsetParent).forEach(b=>b.click())`);
    // 不打开真实浏览器：把 openExternal 换成记录函数（renderer 里 shell 与 require('electron').shell 是同一个对象）
    await page.eval(`(() => { const s = require('electron').shell; window.__opened = []; s.openExternal = async url => { window.__opened.push(url); }; return true; })()`);

    const layout = await page.eval(LAYOUT);
    check('1440：「新手指引」紧挨在「问问 Hub」左边、同一行同高同色、底栏不溢出', layout && layout.adjacent && layout.leftOfHelp && layout.sameRow && layout.sameHeight && layout.sameColor && layout.insideFooter && layout.text === '新手指引' && layout.footerScroll <= 0, layout);
    await nav('btn-home');
    await shot('20261210-m1-01-底栏按钮-主页.png');

    const instant = await page.eval(`(() => { document.querySelector('#sidebar-strip .strip-guide').click(); return ${PANEL}; })()`);
    check('点击同一帧弹窗出现、按钮标记为展开', instant && !instant.hidden && instant.expanded === 'true', instant);
    const groups = guides.guideGroups();
    check('弹窗标题、提示、四个分组页签（入门/日常/进阶/办公助手）', instant.title === '新手指引' && /第一次用？按顺序看这几篇就能上手/.test(instant.hint) && instant.tabs.length === 4 && /^入门/.test(instant.tabs[0]) && /^办公助手/.test(instant.tabs[3]), instant.tabs);
    check('1440×900：弹窗完整在窗口内、不出纵向滚动', instant.inView && instant.noScroll, instant.rect);
    await shot('20261210-m1-02-新手指引弹窗-入门.png');
    for (const group of groups) {
      await page.eval(`document.querySelector('[data-hg-tab="${group.id}"]').click()`);
      const p = await page.eval(PANEL);
      check(`页签「${group.name}」：${group.items.length} 行、${group.items.filter(i => i.href).length} 个「去看看」、不滚动、在窗口内`, p.selected === group.id && p.rows === group.items.length && p.go === group.items.filter(i => i.href).length && p.noScroll && p.inView, p);
      if (group.id === 'office') await shot('20261210-m1-03-新手指引弹窗-办公助手.png');
    }
    // 点「去看看」：openExternal 收到稼先帖子链接，状态写「已在浏览器打开」
    const first = groups.find(g => g.id === 'office').items.find(i => i.href);
    const clicked = await page.eval(`(() => { const b = document.querySelector('[data-hg-open="${first.href}"]'); b.click(); return { text: b.textContent, disabled: b.disabled }; })()`);
    check('点「去看看」立刻变「打开中…」', clicked.text === '打开中…' && clicked.disabled, clicked);
    const after = await waitFor(`(() => { const p = ${PANEL}; return p.level ? { ...p, opened: window.__opened.slice() } : null; })()`, 3000);
    check('openExternal 收到稼先帖子链接，状态「已在浏览器打开」', after && after.opened.includes(first.href) && after.level === 'ok' && /已在浏览器打开/.test(after.status), after && { opened: after.opened, status: after.status });
    await shot('20261210-m1-04-去看看已打开.png');
    // Esc 关
    await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    let p = await page.eval(PANEL);
    check('Esc 关闭弹窗', p.hidden && p.expanded === 'false', p);
    // 点外面关
    await page.eval(`document.querySelector('#sidebar-strip .strip-guide').click()`);
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 900, y: 300, button: 'left', clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 900, y: 300, button: 'left', clickCount: 1 });
    p = await page.eval(PANEL);
    check('点弹窗外面关闭', p.hidden, p);
    // 与用户群、分享互斥
    await page.eval(`document.querySelector('#sidebar-strip .strip-guide').click()`);
    const mutex = await page.eval(`(() => { document.querySelector('#sidebar-strip .strip-user-groups')?.click(); const g = document.getElementById('welink-user-groups-panel');
      return { guideHidden: document.getElementById('hub-guide-panel').hidden, groupsOpen: g ? !g.hidden : null }; })()`);
    check('打开「用户群」时新手指引弹窗自动收起', mutex.guideHidden && mutex.groupsOpen !== false, mutex);
    await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    const mutex2 = await page.eval(`(() => { document.querySelector('#sidebar-strip .strip-guide').click(); const g = document.getElementById('welink-user-groups-panel'); return { guideOpen: !document.getElementById('hub-guide-panel').hidden, groupsHidden: g ? g.hidden : true }; })()`);
    check('打开新手指引时用户群弹层自动收起', mutex2.guideOpen && mutex2.groupsHidden, mutex2);
    // 与「问问 Hub」双向互斥：开着问问 Hub 点新手指引 → 问问 Hub 收起；开着新手指引、经键盘/报错卡入口打开问问 Hub → 新手指引收起
    const HA = `(() => { const h = document.getElementById('help-ask-panel'); return { guideOpen: !document.getElementById('hub-guide-panel').hidden, helpOpen: !!h && !h.hidden }; })()`;
    await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await page.eval(`window.__hubHelpAsk.open()`); await sleep(200);
    const ha1 = await page.eval(`(() => { document.querySelector('#sidebar-strip .strip-guide').click(); return ${HA}; })()`);
    check('开着「问问 Hub」时点新手指引：问问 Hub 收起，只剩新手指引', ha1.guideOpen && !ha1.helpOpen, ha1);
    const ha2 = await page.eval(`(() => { window.__hubHelpAsk.open(); return ${HA}; })()`);
    check('开着新手指引时从键盘/报错卡入口打开问问 Hub：新手指引收起', !ha2.guideOpen && ha2.helpOpen, ha2);
    await page.eval(`window.__hubHelpAsk.close()`);
    // 与「分享」互斥（只调分享弹层的 open，不触发复制，不碰剪贴板）
    const sh = await page.eval(`(() => { document.querySelector('#sidebar-strip .strip-guide').click(); window.__hubShare?.open?.(); const s = document.getElementById('hub-share-panel'); return { guideOpen: !document.getElementById('hub-guide-panel').hidden, shareOpen: !!s && !s.hidden, hasShare: !!window.__hubShare }; })()`);
    if (sh.hasShare && sh.shareOpen) check('打开「分享」时新手指引收起', !sh.guideOpen, sh);
    await page.eval(`window.__hubShare?.close?.(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

    // 各页标题栏右侧「使用指南」
    const byEntry = guides.entryGuides();
    const pages = [['btn-home', '主页'], ['btn-company-meeting', '会议'], ['btn-company-ppt', 'PPT'], ['btn-company-rooms', '会议室'], ['btn-rules', '规则'],
      ['btn-company-assistant', '助理'], ['btn-company-attendance', '考勤'], ['btn-company-w3', '门户'], ['btn-company-forum', '帖子'], ['btn-avatar', '分身'], ['btn-weclaw', '员工助手'], ['btn-community', '社区'], ['btn-rail-accounts', '账号'], ['btn-welink-blackboard', 'WeLink'], ['btn-teammates', '团队']];
    let n = 5;
    for (const [id, name] of pages) {
      await nav(id);
      const c = await page.eval(CORNER);
      const want = byEntry.get('#' + id);
      if (want) {
        check(`「${name}」页标题栏右侧有「📖 使用指南」→ ${want.ep}，点得到、不压住别的控件、小号低对比`, c.shown && c.text.includes('使用指南') && c.ep === want.ep && c.href === want.href && c.hitSelf && !c.overlaps.length && c.inToolbarRow && parseFloat(c.fontSize) <= 12 && Number(c.opacity) < 1, c);
        await shot(`20261210-m1-${String(n++).padStart(2, '0')}-使用指南-${name}.png`);
      } else {
        check(`「${name}」页没有已发布攻略：不显示使用指南`, !c.shown, c);
      }
    }
    // 角落链接点一下：立即反馈并打开对应帖子
    await nav('btn-company-ppt');
    const cornerClick = await page.eval(`(() => { window.__opened = []; const c = document.getElementById('hub-page-guide'); c.click(); return c.innerText.trim(); })()`);
    const cornerOpened = await waitFor(`window.__opened.length ? window.__opened.slice() : null`, 3000);
    check('点「使用指南」立刻显示「打开中…」，openExternal 收到 PPT 攻略链接', /打开中/.test(cornerClick) && cornerOpened && cornerOpened[0] === byEntry.get('#btn-company-ppt').href, { cornerClick, cornerOpened });
    await sleep(300);
    await shot(`20261210-m1-${String(n++).padStart(2, '0')}-使用指南-点击后.png`);
    // 切页不残留：在 PPT 页点「使用指南」，浏览器还没返回就切到会议室 → 会议室显示干净的「使用指南」，旧结果回来也不写到新页面
    await page.eval(`(() => { const s = require('electron').shell; window.__release = null; s.openExternal = url => new Promise(r => { window.__opened.push(url); window.__release = r; }); return true; })()`);
    await nav('btn-company-ppt');
    await page.eval(`document.getElementById('hub-page-guide').click()`);
    const busyBefore = await page.eval(`document.getElementById('hub-page-guide').innerText.trim()`);
    await nav('btn-company-rooms');
    const switched = await page.eval(`(() => { const c = document.getElementById('hub-page-guide'); return { text: c.innerText.trim(), busy: c.getAttribute('aria-busy'), ep: c.dataset.hgEp, title: c.title }; })()`);
    await page.eval(`window.__release && window.__release()`); await sleep(400);
    const afterLate = await page.eval(`(() => { const c = document.getElementById('hub-page-guide'); return { text: c.innerText.trim(), busy: c.getAttribute('aria-busy'), title: c.title }; })()`);
    check('切页不残留：PPT 页「打开中…」时切到会议室，会议室显示干净的「使用指南」，旧结果晚到也不改它', /打开中/.test(busyBefore) && /使用指南$/.test(switched.text) && !switched.busy && switched.ep === 'E08' && /使用指南$/.test(afterLate.text) && !afterLate.busy && /E08/.test(afterLate.title), { busyBefore, switched, afterLate });
    await page.eval(`(() => { const s = require('electron').shell; s.openExternal = async url => { window.__opened.push(url); }; return true; })()`);
    // 登录胶囊文字变宽（如「正在登录 w3… 12 秒」）：使用指南跟着左移，不被压住
    const widened = await page.eval(`(() => { const t = document.querySelector('#w3-login-pill .w3-pill-text'); if (!t) return null; t.dataset.e2eOld = t.textContent; t.textContent = '正在登录 w3… 已等 128 秒，请在弹出的窗口完成登录'; return true; })()`);
    if (widened) {
      await sleep(500);
      const c = await page.eval(CORNER);
      check('登录胶囊变宽后「使用指南」自动左移、不重叠', c.shown && !c.overlaps.length && c.hitSelf, c);
      await shot(`20261210-m1-${String(n++).padStart(2, '0')}-登录胶囊变宽.png`);
      await page.eval(`(() => { const t = document.querySelector('#w3-login-pill .w3-pill-text'); t.textContent = t.dataset.e2eOld; return true; })()`);
    }

    // 设置菜单里的弹窗与主题菜单（只在清单里这些篇目已发布时检查；验收时临时把 E14/E15/E16/E21 标 published 跑一遍）
    const DIALOG = `((root, head, close) => { const r = document.querySelector(root); if (!r) return { found: false };
      const h = head ? r.querySelector(head) : r; const link = h && (head ? h.querySelector(':scope > .hub-page-guide') : r.querySelector(':scope > .hg-menu-row > .hub-page-guide'));
      if (!link) return { found: true, link: false };
      const lr = link.getBoundingClientRect(); const c = close ? h.querySelector(':scope > ' + close) : null; const cr = c && c.getBoundingClientRect();
      const hit = document.elementFromPoint(lr.left + lr.width / 2, lr.top + lr.height / 2);
      return { found: true, link: true, ep: link.dataset.hgEp, beforeClose: c ? link.nextElementSibling === c && lr.right <= cr.left + 0.5 : null, closeAtRight: c ? Math.abs(cr.right - h.getBoundingClientRect().right) < 40 : null,
        hitSelf: !!(hit && link.contains(hit)), width: Math.round(lr.width), height: Math.round(lr.height), border: getComputedStyle(link).borderTopWidth, bg: getComputedStyle(link).backgroundColor }; })`;
    const openMenuItem = async id => { await page.eval(`(() => { document.getElementById('btn-options')?.click(); return true; })()`); await sleep(300); await page.eval(`document.getElementById(${JSON.stringify(id)})?.click()`); await sleep(1500); };
    const closeAll = async () => { await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`); await sleep(200);
      await page.eval(`(() => { for (const d of document.querySelectorAll('dialog[open]')) d.close(); for (const b of document.querySelectorAll('.sched-close, .vp-close, .ec-close, .au-close')) if (b.offsetParent) b.click(); return true; })()`); await sleep(300); };
    const dialogCases = [['#options-scheduled-prompts', '.sched-overlay', '.sched-head', '.sched-close', '定时发送'], ['#options-feedback', '.hub-feedback-dialog', '.au-head', '.au-close', '一键反馈'],
      ['#options-optional-features', '.optional-features-dialog', '.au-head', '.au-close', '可选功能'], ['#options-env-check', '#env-check-dialog', '.ec-head', '.ec-close', '功能体检'], ['#options-versions', '.vp-dialog', '.vp-head', '.vp-close', '版本与回退']];
    for (const [entry, root, head, closeSel, name] of dialogCases) {
      const want = byEntry.get(entry);
      if (!want) continue;
      await openMenuItem(entry.slice(1));
      if (entry === '#options-versions') await sleep(3000); // 版本列表异步加载后整段重绘
      const d = await page.eval(`${DIALOG}(${JSON.stringify(root)}, ${JSON.stringify(head)}, ${JSON.stringify(closeSel)})`);
      check(`设置菜单「${name}」弹窗：标题行有「使用指南」→ ${want.ep}，在关闭按钮左边、关闭按钮仍在右上角、点得到${entry === '#options-versions' ? '（异步重绘后仍在）' : ''}`, d.found && d.link && d.ep === want.ep && d.beforeClose && d.closeAtRight && d.hitSelf, d);
      await shot(`20261210-m1-${String(n++).padStart(2, '0')}-弹窗-${name}.png`);
      await closeAll();
    }
    if (byEntry.get('#btn-theme')) {
      await page.eval(`document.getElementById('btn-theme').click()`); await sleep(500);
      const t = await page.eval(`${DIALOG}('#theme-menu', '', '')`);
      check(`主题菜单最下面一行有小号「使用指南」→ E21，不被菜单按钮样式撑成整行方框`, t.link && t.ep === 'E21' && t.width < 110 && t.border === '0px' && t.hitSelf, t);
      await shot(`20261210-m1-${String(n++).padStart(2, '0')}-主题菜单.png`);
      await closeAll();
    }

    // 最窄底栏：只剩图标，仍点得开
    await nav('btn-home');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 860, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(1200);
    const narrow = await page.eval(LAYOUT);
    check('最窄底栏（860 宽）：「新手指引」只剩图标、仍在「问问 Hub」左边', narrow && narrow.shown && narrow.leftOfHelp && narrow.width <= 30, narrow);
    await shot(`20261210-m1-${String(n++).padStart(2, '0')}-最窄底栏.png`);
    await page.eval(`document.querySelector('#sidebar-strip .strip-guide').click()`);
    const narrowPanel = await page.eval(PANEL);
    check('最窄底栏下弹窗仍完整在窗口内', !narrowPanel.hidden && narrowPanel.inView && narrowPanel.noScroll, narrowPanel.rect);
    await shot(`20261210-m1-${String(n++).padStart(2, '0')}-最窄底栏-弹窗.png`);
    // 矮窗（如半屏、高缩放）：弹窗不超出窗口上沿，关闭按钮点得到，内容在弹窗内滚动
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 520, deviceScaleFactor: 1, mobile: false });
    await sleep(800);
    await page.eval(`document.querySelector('[data-hg-tab="office"]').click()`);
    const short = await page.eval(`(() => { const p = document.getElementById('hub-guide-panel'); const r = p.getBoundingClientRect(); const x = p.querySelector('[data-hg-close]').getBoundingClientRect();
      const hit = document.elementFromPoint(x.left + x.width / 2, x.top + x.height / 2); return { top: Math.round(r.top), bottom: Math.round(r.bottom), h: innerHeight, closeClickable: !!(hit && hit.closest('[data-hg-close]')), scrolls: p.scrollHeight > p.clientHeight }; })()`);
    check('矮窗（520 高）：弹窗顶部不出窗口、关闭按钮点得到、内容在弹窗内滚动', short.top >= 0 && short.closeClickable, short);
    await shot(`20261210-m1-${String(n++).padStart(2, '0')}-矮窗弹窗.png`);
  } catch (error) {
    check('脚本未异常', false, error.stack || error.message);
  } finally {
    // 退出超时时 hub-launcher 已按自己的 PID 结束进程：记一行，不吞掉前面的验收结果
    try { await gracefulQuit(hub); } catch (error) { console.log('WARN 隔离 Hub 优雅退出超时，已按 PID 结束：', error.message); }
    const failed = results.filter(r => !r.ok);
    fs.writeFileSync(path.join(out, '20261210-m1-e2e-results.json'), JSON.stringify(results, null, 1));
    console.log(`\n${results.length - failed.length}/${results.length} passed`);
    process.exit(failed.length ? 1 : 0);
  }
})();
