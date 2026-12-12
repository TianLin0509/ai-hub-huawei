'use strict';
// 功能大全与「什么时候用」真实路径走查（2026-12-11，Issue #823 #805 #724 #729）：隔离数据目录、隐藏窗口，1440×900。
//   node tests/e2e-20261211-feature-guide-cdp.js [产物目录]
// 依次起四个隔离 Hub：中文界面走完整路径；英文界面（ui.language=en）只看悬停两次不叠加（审查 P1-6）；
// 精简首页「干活」「办公」两种（data-hub-layout=agent / office）看收进「更多」的入口在大全里照样直达（第二轮复核 P1-A）。
// 路径：悬停左侧导航 / 设置菜单看「什么时候用」；设置 →「📚 功能大全」逐个页签看是否一屏放下；点「去试试」跳到入口；
// 问问 Hub 开场里的入口；Ctrl+K 搜「功能大全」。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

async function run(out, lang = 'zh') {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-feature-guide-')), data = path.join(root, 'data'), work = path.join(root, 'work');
  for (const dir of [data, work]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  if (lang === 'en') fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ ui: { language: 'en' } }, null, 2));
  const ev = { checks: [], failed: [], shots: [], rendererErrors: [] };
  const check = (ok, label, detail) => { (ok ? ev.checks : ev.failed).push(detail === undefined ? label : `${label}：${JSON.stringify(detail)}`); };
  const extraEnv = { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex') };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'feature-guide-e2e-' + lang, extraEnv });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* ignore */ } });
    await c.send('Runtime.enable');
    const wait = async (expr, label, timeout = 15000) => {
      let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(150); }
      throw Error('Timeout ' + label + (last ? ': ' + last : ''));
    };
    const center = selector => wait(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e||e.disabled)return null;const r=e.getBoundingClientRect();if(!r.width)return null;return {x:r.x+r.width/2,y:r.y+r.height/2}})()`, 'visible ' + selector);
    const click = async selector => { const xy = await center(selector); for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...xy }); };
    const hover = async (selector, { away = true } = {}) => { if (away) { await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1300, y: 160 }); await sleep(300); } const xy = await center(selector); await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...xy }); };
    const key = async (k, code, keyCode, modifiers = 0) => { for (const type of ['rawKeyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: keyCode, modifiers }); };
    const shot = async (name, delay = 400) => {
      await sleep(delay);
      const file = path.join(out, `20261211-feature-guide-${lang === 'zh' ? '' : lang + '-'}${name}-1440.png`);
      fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      ev.shots.push(file);
    };
    let lastTip = null;
    const tipText = async () => {
      const t = await wait(`(()=>{const t=document.getElementById('hub-tip');if(!t||t.hidden||!t.classList.contains('is-on'))return null;const r=t.getBoundingClientRect();return {text:t.innerText.replace(/\\s+/g,' '),x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height),op:getComputedStyle(t).opacity}})()`, 'hover card', 4000);
      (ev.tips = ev.tips || []).push(t);
      lastTip = t;
      return t.text;
    };
    // 截图调用本身会让悬停卡收起（隐藏窗口的截图副作用），截图前把当时的卡片原样复制一份钉在原位置，截完删掉。
    const holdTip = () => c.eval(`(()=>{const t=document.querySelector('.hub-tip.is-on:not([hidden])');if(!t)return false;const r=t.getBoundingClientRect();const k=t.cloneNode(true);k.id='fg-tip-snapshot';k.style.cssText+=';position:fixed;left:'+r.left+'px;top:'+r.top+'px;opacity:1;transform:none;transition:none;pointer-events:none';document.body.appendChild(k);return true})()`);
    const dropTip = () => c.eval(`document.getElementById('fg-tip-snapshot')?.remove()`);
    const closeDialogs = () => c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close())`);
    const guideOpen = `!!document.querySelector('dialog.feature-guide-dialog[open]')`;

    // 截图会让隐藏窗口失焦，悬停卡随之收起；模拟一直有焦点，截下用户真实看到的卡片。
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('typeof selectSession === "function" && !!window.LaunchCenter && !!window.__hubFeatureGuide', 'renderer ready', 40000);
    await sleep(1800);
    // 隐藏窗口里不跑悬停卡的淡入动画（requestAnimationFrame 被节流），截图前把卡片的透明度定死，只影响截图。
    await c.eval(`(()=>{const s=document.createElement('style');s.textContent='.hub-tip.is-on{transition:none!important;opacity:1!important;transform:none!important}';document.head.appendChild(s);return true})()`);

    if (lang === 'agent' || lang === 'office') {
      // （隔离实例读状态时首页固定是完整界面，所以不能靠重载页面来套用。）
      const r = await c.eval(`require('electron').ipcRenderer.invoke('onboarding:layout', { layout: ${JSON.stringify(lang)} }).then(x => JSON.stringify(x)).catch(e => 'ERR ' + e.message)`);
      ev.layoutSwitch = r;
      await wait(`document.documentElement.dataset.hubLayout === ${JSON.stringify(lang)}`, 'layout applied', 15000);
      await sleep(1500);
      const railHidden = await c.eval(`['btn-company-meeting','btn-company-ppt','btn-community','btn-welink-blackboard'].filter(id=>{const e=document.getElementById(id);return e&&getComputedStyle(e).display==='none'})`);
      check(railHidden.length > 0, `精简首页（${lang}）确实把部分入口收进了「更多」`, railHidden);
      await c.eval('window.__hubFeatureGuide.open()');
      await wait(guideOpen, 'guide open simple');
      const rows = {};
      const tabCount = await c.eval(`document.querySelectorAll('.feature-guide-dialog .fg-tab').length`);
      for (let i = 0; i < tabCount; i++) {
        await click(`.feature-guide-dialog .fg-tab:nth-child(${i + 1})`); await sleep(200);
        Object.assign(rows, await c.eval(`Object.fromEntries([...document.querySelectorAll('.feature-guide-dialog .fg-item')].map(li=>[li.querySelector('.fg-name').firstChild.textContent, li.querySelector('[data-fg-go]').textContent]))`));
        if (i === 1) await shot('12-simple-guide-office-tab');
      }
      ev.rows = rows;
      const must = ['会议', 'PPT', '社区 Beta', 'WeLink 公共黑板 Beta'].filter(n => railHidden.length && rows[n] !== '去试试');
      check(must.length === 0, `精简首页（${lang}）下收进「更多」的入口仍在大全里、显示「去试试」`, { missing: must, rows });
      // 「去试试 · 会议」：入口收在「更多」里，照样打开会议页
      await click('.feature-guide-dialog .fg-tab:nth-child(2)'); await sleep(200);
      const mIdx = await c.eval(`[...document.querySelectorAll('.feature-guide-dialog .fg-item')].findIndex(li=>li.querySelector('.fg-name').firstChild.textContent==='会议')`);
      if (mIdx >= 0) {
        await click(`.feature-guide-dialog [data-fg-go="${mIdx}"]`);
        const opened = await wait(`(()=>{const b=document.getElementById('btn-company-meeting');return !!b&&(b.classList.contains('active')||b.getAttribute('aria-current')==='page'||document.body.className.includes('meeting'))})()`, 'meeting open', 8000).catch(() => false);
        check(!!opened, `精简首页（${lang}）点「去试试 · 会议」打开会议页`);
        await shot('13-simple-try-meeting');
      } else check(false, `精简首页（${lang}）大全里找不到「会议」`);
      check(ev.rendererErrors.length === 0, '界面无未捕获异常', ev.rendererErrors.slice(0, 3));
      return;
    }
    if (lang === 'en') {
      // 英文界面：同一个按钮悬停两次（中间移开），卡片里「什么时候用」始终只有一行（审查 P1-6）
      const whenLines = t => (t.match(/什么时候用|When to use/gi) || []).length;
      await hover('#btn-home'); const first = await tipText();
      await hover('#btn-home'); const second = await tipText();
      check(whenLines(first) === 1 && whenLines(second) === 1 && first === second, '英文界面悬停「主页」两次只有一行什么时候用', [first, second]);
      check(await holdTip(), '截图：英文界面第二次悬停'); await shot('09-en-hover-home-twice', 0); await dropTip();
      await click('#btn-options'); await wait('document.getElementById("cfg-sections")?.offsetWidth', 'settings'); await require('./helpers/settings-navigator').visitSetting(click, 'support', 'help');
      await hover('[data-setting-action="options-feedback"]'); const m1 = await tipText();
      await hover('[data-setting-action="options-feedback"]'); const m2 = await tipText();
      check(whenLines(m1) === 1 && whenLines(m2) === 1, '英文界面悬停设置菜单两次只有一行', [m1, m2]);
      check(await holdTip(), '截图：英文界面设置菜单悬停'); await shot('10-en-hover-menu-twice', 0); await dropTip();
      check(!/[一-鿿]/.test(m2), '英文界面设置菜单悬停卡没有中文', m2);
      // 英文界面的功能大全：每项的功能名、所在位置、「什么时候用」都是英文（下一版补词条）
      await click('[data-setting-action="options-feature-guide"]');
      await wait(guideOpen, 'guide open en');
      const enRows = [];
      const enTabs = await c.eval(`document.querySelectorAll('.feature-guide-dialog .fg-tab').length`);
      for (let i = 0; i < enTabs; i++) {
        await click(`.feature-guide-dialog .fg-tab:nth-child(${i + 1})`); await sleep(400);
        enRows.push(...await c.eval(`[...document.querySelectorAll('.feature-guide-dialog .fg-item .fg-main, .feature-guide-dialog .fg-tab[aria-selected="true"], .feature-guide-dialog .au-title')].map(e=>e.innerText.replace(/\s+/g,' '))`));
        (ev.enHeights = ev.enHeights || []).push(await c.eval(`(()=>{const d=document.querySelector('dialog.feature-guide-dialog');const b=d.querySelector('.au-body');return {h:Math.round(d.getBoundingClientRect().height),scroll:d.scrollHeight>d.clientHeight+1||b.scrollHeight>b.clientHeight+1}})()`));
        if (i === 0) await shot('11-en-guide-start');
        if (i === 1) await shot('12-en-guide-office');
      }
      const cjk = enRows.filter(t => /[一-鿿]/.test(t));
      check(cjk.length === 0, '英文界面功能大全六个页签没有中文', cjk.slice(0, 8));
      check(ev.enHeights.every(x => x.h <= 672 && !x.scroll), '英文界面每个页签也一屏放下（≤672px、无滚动）', ev.enHeights);
      await closeDialogs(); await sleep(300);
      // 已在主页时点「去试试 · 主页」：有一句提示
      await click('#btn-home'); await sleep(400);
      await c.eval('window.__hubFeatureGuide.open()'); await wait(guideOpen, 'guide open en 2');
      await click('.feature-guide-dialog .fg-tab:nth-child(1)'); await sleep(300);
      // 记下点击后新出现的文字（提示条几秒后会自动收起，用观察器当场记）
      await c.eval(`(()=>{window.__fgAdded=[];window.__fgObs=new MutationObserver(ms=>{for(const m of ms){for(const n of m.addedNodes){const t=(n.innerText||n.textContent||'').trim();if(t)window.__fgAdded.push(t.slice(0,120))}if(m.type==='characterData'){const t=(m.target.textContent||'').trim();if(t)window.__fgAdded.push(t.slice(0,120))}}});window.__fgObs.observe(document.body,{childList:true,subtree:true,characterData:true});return true})()`);
      await click('.feature-guide-dialog [data-fg-go="0"]');
      const toast = await wait(`(window.__fgAdded||[]).find(t=>/already on|已经在/i.test(t))||null`, 'already-home toast', 4000).catch(() => null);
      ev.added = await c.eval(`(window.__fgObs&&window.__fgObs.disconnect(), (window.__fgAdded||[]).slice(-12))`);
      check(!!toast && /already on/i.test(toast), '已在主页时点「去试试 · 主页」有英文提示', toast || ev.added);
      check(ev.rendererErrors.length === 0, '界面无未捕获异常', ev.rendererErrors.slice(0, 3));
      return;
    }

    // 1) 悬停左侧导航「主页」「规则」：悬停卡里多一行「什么时候用」
    await hover('#btn-home');
    let tip = await tipText();
    check(/什么时候用/.test(tip) && /新开一个 AI 会话/.test(tip), '悬停「主页」显示什么时候用', tip);
    check(await holdTip(), '截图：主页悬停卡'); await shot('01-hover-home', 0); await dropTip();
    // 「规则」在左栏的分组菜单里（规则 / 资源 / 账号），先点开分组
    await click('#btn-rail-group-rules'); await sleep(300);
    await hover('#btn-rules', { away: false });
    tip = await tipText();
    check(/什么时候用/.test(tip) && /默认遵守/.test(tip), '悬停「规则」显示什么时候用', tip);
    await key('Escape', 'Escape', 27); await sleep(200);
    await hover('#btn-home'); tip = await tipText();
    check((tip.match(/什么时候用/g) || []).length === 1, '反复悬停不叠加', tip);

    // 2) 设置菜单：功能大全入口在、悬停一键反馈有什么时候用
    await click('#btn-options'); await wait('document.getElementById("cfg-sections")?.offsetWidth', 'settings'); await require('./helpers/settings-navigator').visitSetting(click, 'support', 'help');
    check(await c.eval(`!!document.querySelector('[data-setting-action="options-feature-guide"]')`), '设置菜单里有「📚 功能大全」');
    await hover('[data-setting-action="options-feedback"]'); tip = await tipText();
    check(/什么时候用/.test(tip) && /报错或有建议/.test(tip), '悬停设置菜单「一键反馈」显示什么时候用', tip);
    const menuBox = await c.eval(`(()=>{const r=document.querySelector('[data-setting-action="options-feedback"]').getBoundingClientRect();return {l:Math.round(r.left),r:Math.round(r.right),t:Math.round(r.top),b:Math.round(r.bottom)}})()`);
    check(lastTip.x >= menuBox.r - 2 || lastTip.x + lastTip.w <= menuBox.l + 2 || lastTip.y >= menuBox.b - 2 || lastTip.y + lastTip.h <= menuBox.t + 2, '反馈提示卡不盖住操作按钮', { tip: lastTip, menu: menuBox });
    check(await holdTip(), '截图：一键反馈悬停卡'); await shot('02-hover-menu-feedback', 0); await dropTip();

    // 3) 打开功能大全：六个场景页签，逐个看一屏放得下
    await click('[data-setting-action="options-feature-guide"]');
    await wait(guideOpen, 'guide open');
    const tabs = await c.eval(`[...document.querySelectorAll('.feature-guide-dialog .fg-tab')].map(t=>t.dataset.fgScene)`);
    check(tabs.length === 6, '功能大全有六个场景页签', tabs);
    await shot('03-guide-start');
    const perTab = [];
    for (let i = 0; i < tabs.length; i++) {
      await click(`.feature-guide-dialog .fg-tab:nth-child(${i + 1})`); await sleep(250);
      perTab.push(await c.eval(`(()=>{const d=document.querySelector('dialog.feature-guide-dialog');const b=d.querySelector('.au-body');return {scene:${JSON.stringify(tabs[i])},items:d.querySelectorAll('.fg-item').length,go:d.querySelectorAll('[data-fg-go]').length,rows:[...d.querySelectorAll('.fg-item')].map(li=>li.querySelector('.fg-name').firstChild.textContent+'｜'+li.querySelector('[data-fg-go]').textContent),dialogScroll:d.scrollHeight>d.clientHeight+1,bodyScroll:b.scrollHeight>b.clientHeight+1,h:Math.round(d.getBoundingClientRect().height)}})()`));
      if (i === 1) await shot('04-guide-office');
      if (i === 5) await shot('05-guide-help');
    }
    check(perTab.every(t => t.items >= 3 && t.go === t.items), '每个页签都有内容，每项都有按钮', perTab);
    check(!perTab.some(t => t.rows.some(r => /网速与显卡/.test(r))), '已下线的「底栏网速与显卡读数」不在大全里', perTab.map(t => t.rows));
    check(!perTab.some(t => t.rows.some(r => /^负责人组队｜/.test(r))), '「负责人组队」自动批准开关不冒充组队入口');
    check(perTab.every(t => !t.dialogScroll && !t.bodyScroll && t.h <= 672), '每个页签一屏放下（无纵向滚动，弹窗高 ≤672px：1080p 开 150% 缩放也放得下）', perTab);

    // 3b) 大全开着时按 Ctrl+K：命令面板不在背后打开；Esc 关掉大全
    await key('k', 'KeyK', 75, 2); await sleep(400);
    check(await c.eval(`(()=>{const o=document.getElementById('hub-cmdk-overlay');return !o||o.hidden||getComputedStyle(o).display==='none'})()`), '大全开着时 Ctrl+K 不穿透到背后');
    await key('Escape', 'Escape', 27);
    check(!!(await wait(`!document.querySelector('dialog.feature-guide-dialog')`, 'esc closes guide', 3000).catch(() => false)), 'Esc 关掉功能大全');
    // 3c) 已开着「社区」页时，从大全点「社区 Beta」的「去试试」：页面留着，不被关掉
    const hasCommunity = await c.eval(`!!document.getElementById('btn-community')`);
    if (hasCommunity) {
      await click('#btn-community');
      await wait(`(()=>{const p=document.getElementById('community-page');return p&&!p.hidden})()`, 'community open', 8000);
      await click('#btn-options'); await wait('document.getElementById("cfg-sections")?.offsetWidth', 'settings'); await require('./helpers/settings-navigator').visitSetting(click, 'support', 'help'); await click('[data-setting-action="options-feature-guide"]'); await wait(guideOpen, 'guide open 2');
      const cIdx = tabs.indexOf('社区、个人与 Beta');
      await click(`.feature-guide-dialog .fg-tab:nth-child(${cIdx + 1})`); await sleep(200);
      const comIdx = await c.eval(`[...document.querySelectorAll('.feature-guide-dialog .fg-item')].findIndex(li=>li.querySelector('.fg-name').firstChild.textContent==='社区 Beta')`);
      await click(`.feature-guide-dialog [data-fg-go="${comIdx}"]`); await sleep(1200);
      check(await c.eval(`(()=>{const p=document.getElementById('community-page');return !!p&&!p.hidden})()`), '社区页开着时点它的「去试试」，页面留着不关');
      await shot('11-try-community-stays');
      await click('#btn-home'); await sleep(500);
    } else check(true, '这个版本没有社区入口，跳过');
    await click('#btn-options'); await wait('document.getElementById("cfg-sections")?.offsetWidth', 'settings'); await require('./helpers/settings-navigator').visitSetting(click, 'support', 'help'); await click('[data-setting-action="options-feature-guide"]'); await wait(guideOpen, 'guide open 3');

    // 4) 「去试试」：开始用 AI → 规则，弹窗关闭并进入规则页
    await click('.feature-guide-dialog .fg-tab:nth-child(1)'); await sleep(200);
    const rulesIdx = await c.eval(`[...document.querySelectorAll('.feature-guide-dialog .fg-item')].findIndex(li=>li.querySelector('.fg-name').firstChild.textContent==='规则')`);
    await click(`.feature-guide-dialog [data-fg-go="${rulesIdx}"]`);
    await wait(`!document.querySelector('dialog.feature-guide-dialog')`, 'guide closed');
    const onRules = await wait(`(()=>{const b=document.getElementById('btn-rules');return b&&(b.classList.contains('active')||b.getAttribute('aria-current')==='page')})()`, 'rules page', 6000).catch(() => false);
    check(!!onRules, '「去试试 · 规则」进入规则页');
    await shot('06-try-rules');

    // 5) 「去试试」：设置与外观 → 低开销模式，打开设置弹窗并高亮那一段
    await click('#btn-options'); await wait('document.getElementById("cfg-sections")?.offsetWidth', 'settings'); await require('./helpers/settings-navigator').visitSetting(click, 'support', 'help'); await click('[data-setting-action="options-feature-guide"]'); await wait(guideOpen, 'guide reopen');
    const setIdx = tabs.indexOf('设置与外观');
    await click(`.feature-guide-dialog .fg-tab:nth-child(${setIdx + 1})`); await sleep(200);
    const lowIdx = await c.eval(`[...document.querySelectorAll('.feature-guide-dialog .fg-item')].findIndex(li=>/低开销模式/.test(li.querySelector('.fg-name').textContent))`);
    await click(`.feature-guide-dialog [data-fg-go="${lowIdx}"]`);
    const flash = await wait(`(()=>{const f=document.querySelector('.hub-search-flash');return f?(f.innerText||'').replace(/\\s+/g,' ').slice(0,40):null})()`, 'flash', 8000).catch(() => null);
    check(!!flash && !(await c.eval(`document.getElementById('config-modal').classList.contains('hidden')`)), '「去试试 · 低开销模式」打开设置并高亮', flash);
    await shot('07-try-low-overhead');
    await c.eval(`document.getElementById('config-close')?.click()`); await sleep(400);

    // 6) 问问 Hub 开场里的入口
    await click('.strip-help-ask[data-help-ask]');
    await wait(`(()=>{const p=document.getElementById('help-ask-panel');return p&&!p.hidden&&!!p.querySelector('[data-ha="guide"]')})()`, 'ask hub guide link', 8000);
    await shot('08-ask-entry');
    await click('#help-ask-panel [data-ha="guide"]');
    await wait(guideOpen, 'guide from ask hub');
    check(await c.eval(`document.getElementById('help-ask-panel').hidden`), '问问 Hub 里点「看看功能大全」：收起问答面板、打开功能大全');
    await closeDialogs(); await sleep(300);

    // 7) Ctrl+K 搜「功能大全」回车
    await click('#btn-home'); await sleep(400);
    // 本机忙时首个 Ctrl+K 偶尔落在页面切换中途：等面板真的出来再打字，没出来再按一次。
    const cmdkOpen = `(()=>{const o=document.getElementById('hub-cmdk-overlay');return !!o&&o.style.display==='flex'})()`;
    for (let i = 0; i < 2 && !(await c.eval(cmdkOpen)); i++) { await key('k', 'KeyK', 75, 2); await wait(cmdkOpen, 'cmdk open', 3000).catch(() => null); }
    // 等输入框拿到焦点再打字、等结果第一条是功能大全再回车（本机忙时打字会早于聚焦，回车就执行了默认第一项）。
    await wait(`(()=>{const a=document.activeElement;return !!a&&!!a.closest&&!!a.closest('#hub-cmdk-overlay')&&a.tagName==='INPUT'})()`, 'cmdk input focus', 3000).catch(() => null);
    await c.send('Input.insertText', { text: '功能大全' });
    await wait(`(()=>{const i=document.querySelector('.hub-cmdk-item');return !!i&&/功能大全/.test(i.innerText)})()`, 'cmdk result', 3000).catch(() => null);
    await key('Enter', 'Enter', 13);
    const viaK = await wait(guideOpen, 'guide via ctrl+k', 5000).catch(() => false);
    check(!!viaK, 'Ctrl+K 搜「功能大全」能打开', viaK ? undefined : await c.eval(`(()=>{const o=document.getElementById('hub-cmdk-overlay');return {overlay:o?{hidden:o.hidden,display:getComputedStyle(o).display}:null,items:[...document.querySelectorAll('.hub-cmdk-item')].map(e=>e.innerText.replace(/\s+/g,' ')).slice(0,3),active:document.activeElement&&(document.activeElement.id||document.activeElement.tagName),dialogs:[...document.querySelectorAll('dialog[open]')].map(d=>d.className),blockers:[...document.querySelectorAll('[aria-modal="true"],.modal-overlay,.config-modal-overlay,.new-session-menu,.hub-cmdk-overlay,[class*="modal-overlay"]')].filter(e=>{let c=e;while(c){if(c.hidden||c.classList&&c.classList.contains('hidden')||c.style&&c.style.display==='none')return false;c=c.parentElement}return true}).map(e=>e.tagName+'#'+e.id+'.'+String(e.className).slice(0,60)),legacy:['search-modal','config-modal','resume-modal','new-session-menu','meeting-create-modal','workflow-config-modal','loop-config-modal','workspace-archive-modal','preview-quick-open'].map(id=>{const e=document.getElementById(id);if(!e)return null;let c=e;while(c){if(c.hidden||c.classList&&c.classList.contains('hidden')||c.style&&c.style.display==='none')return null;c=c.parentElement}return id}).filter(Boolean),modal:[...document.querySelectorAll('[aria-modal="true"]')].filter(e=>e.getClientRects().length).map(e=>e.id||e.className).slice(0,5)}})()`));
    await closeDialogs();
    check(ev.rendererErrors.length === 0, '界面无未捕获异常', ev.rendererErrors.slice(0, 3));
  } catch (error) { ev.error = error.stack || String(error); if (error.logTail) ev.logTail = error.logTail; }
  finally {
    if (c) try { c.close?.(); } catch { /* closed */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    ev.ok = !ev.error && ev.failed.length === 0;
    fs.writeFileSync(path.join(out, `20261211-feature-guide-e2e${lang === 'zh' ? '' : '-' + lang}.json`), JSON.stringify(ev, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* locked logs */ }
  }
  console.log(JSON.stringify({ ok: ev.ok, passed: ev.checks.length, failed: ev.failed, error: ev.error && ev.error.slice(0, 600), shots: ev.shots.length }, null, 1));
  if (!ev.ok) process.exitCode = 1;
}

if (require.main === module) {
  const out = path.resolve(process.argv[2] || path.join(REPO, 'artifacts', 'feature-guide-' + Date.now()));
  (async () => {
    let bad = 0;
    const only = (process.env.FG_MODES || '').split(',').filter(Boolean);
    for (const [dir, lang] of [[out, 'zh'], [path.join(out, 'en'), 'en'], [path.join(out, 'agent'), 'agent'], [path.join(out, 'office'), 'office']].filter(([, l]) => !only.length || only.includes(l))) { process.exitCode = 0; await run(dir, lang); if (process.exitCode) bad = process.exitCode; }
    process.exitCode = bad;
  })().catch(error => { console.error(error); process.exit(1); });
}
