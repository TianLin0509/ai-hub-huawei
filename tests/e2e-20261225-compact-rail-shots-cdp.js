'use strict';
// 精简侧栏默认一整条：真实 Electron 窗口（1440 宽）截屏与几何核验（2026-12-25）。
// 产出：output/compact-shots/{01-light-narrow,02-dark-narrow,03-more-expanded,04-pinned-8,05-light-wide,06-settings-radio}.png
// 隔离数据目录、零真实凭据、隐藏窗口，WeLink 用仓库替身。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const argv = process.argv.slice(2);
const j = JSON.stringify;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.resolve(argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : path.join(__dirname, '..', 'output', 'compact-shots'));
const freePort = () => new Promise((ok, no) => {
  const s = net.createServer(); s.on('error', no);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); });
});

(async () => {
  const root = fs.mkdtempSync(path.join(process.env.HUB_E2E_ROOT || os.tmpdir(), 'compact-shots-'));
  const at = (...p) => path.join(root, ...p), home = at('home');
  for (const d of [OUT, at('data'), at('work'), path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(at('work', '.aiwork-root'), '');
  fs.writeFileSync(at('data', 'optional-features.json'), j({ assistant: true, forum: true, attendance: true, rooms: true }));

  const checks = [];
  const check = (name, ok, detail) => {
    checks.push({ name, ok: !!ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail === undefined ? '' : j(detail)}`);
  };

  let hub, c;
  try {
    hub = await launchIsolatedHub({
      dataDir: at('data'), port: await freePort(), windowMode: 'hidden', label: 'compact-shots',
      extraEnv: {
        AI_HUB_WORKSPACE_ROOT: at('work'),
        HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        CLAUDE_HUB_ASSISTANT_TIMER: '0',
        CLAUDE_HUB_FORUM_TIMER: '0',
        CLAUDE_HUB_ATTENDANCE_TIMER: '0',
        USERPROFILE: home, HOME: home,
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
        CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
        CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'),
        CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
      },
    });
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/.test(t.url), { waitMainMs: 60000 });
    await c.send('Runtime.enable');
    await c.send('Page.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    const until = async (expr, what, ms = 30000) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(120)) {
        const v = await c.eval(expr).catch(() => null);
        if (v) return v;
      }
      throw new Error('等待超时：' + what);
    };
    const shot = async name => {
      await sleep(350);
      const { data } = await c.send('Page.captureScreenshot', { format: 'png' });
      const file = path.join(OUT, name + '.png');
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      const size = fs.statSync(file).size;
      console.log(`SHOT ${name}.png ${size}B`);
      return size;
    };
    const measureRail = () => c.eval(`(()=>{
      const rail = document.getElementById('scene-rail');
      const head = rail?.querySelector('.rail-drawer-head');
      const nav = rail?.querySelector('.rail-navigation');
      const util = rail?.querySelector('.rail-utilities');
      const rs = rail ? getComputedStyle(rail) : null;
      const box = e => { if (!e) return null; const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), b: Math.round(r.bottom) }; };
      const navBtns = [...(nav?.querySelectorAll(':scope > button[id], :scope > .rail-group[id]') || [])]
        .filter(e => e.getBoundingClientRect().width > 1 && e.getBoundingClientRect().height > 1)
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
        .map(e => ({ id: e.id, ...box(e) }));
      const utilBtns = ['btn-profile', 'btn-rail-accounts', 'btn-options']
        .map(id => { const e = document.getElementById(id); return { id, ...box(e) }; });
      return {
        compact: document.documentElement.hasAttribute('data-hub-compact'),
        groups: document.documentElement.hasAttribute('data-rail-groups'),
        theme: document.documentElement.dataset.theme || '',
        hwRail: document.documentElement.dataset.hwRail || '',
        railBg: rs?.backgroundColor || '',
        railRadius: rs?.borderRadius || '',
        railShadow: rs?.boxShadow || '',
        railBox: box(rail),
        headBox: box(head),
        navBox: box(nav),
        navScroll: nav ? [nav.scrollHeight, nav.clientHeight] : [0, 0],
        utilBox: box(util),
        navBtns,
        utilBtns,
        innerH: window.innerHeight,
      };
    })()`);

    await until(`document.readyState==='complete'&&!document.querySelector('.boot-splash-layer')&&!!document.getElementById('btn-hub-more')&&!!document.getElementById('btn-company-ppt')&&typeof themeController==='object'`, '精简侧栏就绪', 60000);
    await sleep(2000);
    // 关掉可能弹出的模态框，让截图聚焦在主界面与侧栏
    await c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close());document.getElementById('hub-notice-stack')?.remove();1`);

    // 1. 亮色默认精简侧栏（1440×900 窄栏）
    const mLight = await measureRail();
    check('1-亮色默认是精简侧栏且非6大类', mLight.compact && !mLight.groups, { compact: mLight.compact, groups: mLight.groups, theme: mLight.theme });
    check('1-亮色侧栏是一整条非透明连续底板', mLight.railBg !== 'rgba(0, 0, 0, 0)' && mLight.railBox.h >= 760 && mLight.navBox.b <= mLight.utilBox.y + 2, { bg: mLight.railBg, rail: mLight.railBox, nav: mLight.navBox, util: mLight.utilBox });
    check('1-亮色底部头像Token设置全部可见且设置不被挤扁', mLight.utilBtns.every(b => b.w > 20 && b.h >= 42 && b.b <= mLight.innerH), mLight.utilBtns);
    await shot('01-light-narrow');

    // 2. 暗色默认精简侧栏（1440×900 窄栏）
    await c.eval(`void themeController.setTheme('dark')`);
    await sleep(600);
    const mDark = await measureRail();
    check('2-暗色侧栏是一整条连续深色底板', mDark.theme === 'dark' && mDark.railBg !== 'rgba(0, 0, 0, 0)' && mDark.railBg !== mLight.railBg && mDark.railBox.h >= 760, { bg: mDark.railBg, lightBg: mLight.railBg, rail: mDark.railBox });
    await shot('02-dark-narrow');

    // 切回默认亮色
    await c.eval(`void themeController.setTheme(${j(mLight.theme || 'codex')})`);
    await sleep(500);

    // 3. 「更多」展开（同时给未固定的社区挂 3 条未读，验证「更多」按钮红数字 + 弹层内标注）
    await c.eval(`(()=>{
      const cmy = document.querySelector('#btn-community .cmy-unread');
      if (cmy) { cmy.textContent = '3'; cmy.hidden = false; }
      const wbb = document.querySelector('#btn-welink-blackboard .wbb-dot');
      if (wbb) { wbb.hidden = false; }
      return 1;
    })()`);
    await sleep(300);
    const moreBadge = await c.eval(`(()=>{const b=document.querySelector('#btn-hub-more .hub-more-n');return b?{cls:b.className,text:b.textContent,shown:b.getClientRects().length>0}:null})()`);
    check('3-未固定功能有未读时「更多」显示红数字', !!moreBadge?.shown && moreBadge.text === '3' && /is-unread/.test(moreBadge.cls), moreBadge);
    await c.eval(`document.getElementById('btn-hub-more').click();1`);
    await sleep(400);
    const popInfo = await c.eval(`(()=>{
      const p = document.querySelector('.hub-more-pop.hub-compact-pop');
      if (!p) return null;
      const head = p.querySelector('.hub-compact-heading')?.textContent || '';
      const cmyBadge = p.querySelector('[data-entry-id="btn-community"] .hub-more-badge');
      const fullBtn = p.querySelector('.hub-more-full')?.textContent || '';
      const titles = [...p.querySelectorAll('.hub-more-title')].map(e => e.textContent.trim());
      const hasBetaText = /\\bbeta\\b/i.test(p.innerText || '');
      const hasBetaDom = p.querySelectorAll('.rail-beta, .rail-beta-label, .rail-beta-member').length;
      return { head, cmyNum: cmyBadge?.textContent || '', cmyOn: cmyBadge?.classList.contains('is-on'), fullBtn, pins: p.querySelectorAll('.hub-rail-pin').length, titles, hasBetaText, hasBetaDom };
    })()`);
    check('3-更多弹层标题写清「固定的会放到左侧栏」、显示未读项且无Beta分组与角标', popInfo?.head === '固定的会放到左侧栏' && popInfo?.cmyNum === '3' && popInfo?.cmyOn && popInfo?.pins >= 6 && !popInfo?.hasBetaText && popInfo?.hasBetaDom === 0, popInfo);
    await shot('03-more-expanded');
    // 关闭弹层并清掉演示未读
    await c.eval(`document.getElementById('btn-hub-more').click();
      const cmy = document.querySelector('#btn-community .cmy-unread'); if (cmy) { cmy.textContent = ''; cmy.hidden = true; }
      const wbb = document.querySelector('#btn-welink-blackboard .wbb-dot'); if (wbb) { wbb.hidden = true; } 1`);
    await sleep(300);

    // 4. 固定 8 个功能（含原 Beta 入口社区、WeLink，确保左栏里它们与普通入口完全一致、无蓝框无 Beta 角标）
    const pinTargets = ['btn-company-assistant', 'btn-company-meeting', 'btn-company-ppt', 'btn-file-library', 'btn-company-rooms', 'btn-company-attendance', 'btn-community', 'btn-welink-blackboard'];
    await c.eval(`document.getElementById('btn-hub-more').click();1`);
    await sleep(300);
    await c.eval(`(()=>{
      const want = new Set(${j(pinTargets)});
      for (const b of document.querySelectorAll('.hub-compact-pop .hub-rail-pin')) {
        const should = want.has(b.dataset.pin);
        const now = b.getAttribute('aria-checked') === 'true';
        if (should !== now) b.click();
      }
      return 1;
    })()`);
    await sleep(250);
    await c.eval(`document.getElementById('btn-hub-more').click();1`);
    await sleep(350);
    const mPin8 = await measureRail();
    const noBetaRail = await c.eval(`(()=>{
      const rail = document.getElementById('scene-rail');
      const cmy = document.getElementById('btn-community');
      const wbb = document.getElementById('btn-welink-blackboard');
      const cs = el => el ? { border: getComputedStyle(el).borderTopWidth, shadow: getComputedStyle(el).boxShadow } : null;
      return {
        betaNodes: rail.querySelectorAll('.rail-beta, .rail-beta-label, .rail-beta-member, .rail-beta-first, .rail-beta-last').length,
        railBetaText: /\\bbeta\\b/i.test(rail.innerText || ''),
        langOption: document.querySelector('#cfg-ui-language option[value="en"]')?.textContent || '',
        cmyStyle: cs(cmy),
        wbbStyle: cs(wbb),
      };
    })()`);
    const baseNavBtns = mPin8.navBtns.filter(x => x.id !== 'btn-annual-badges');
    check('4-固定8个功能（含社区、WeLink）后左栏共10项（年末季另含独立限定徽章）且头像Token设置始终可见', baseNavBtns.length === 10 && mPin8.utilBtns.every(b => b.w > 20 && b.h > 20 && b.b <= mPin8.innerH) && mPin8.navBox.b <= mPin8.utilBox.y + 2, { count: mPin8.navBtns.length, baseCount: baseNavBtns.length, ids: mPin8.navBtns.map(x => x.id), util: mPin8.utilBtns });
    check('4-左栏原Beta入口无蓝框无Beta角标且语言选项无Beta', noBetaRail.betaNodes === 0 && !noBetaRail.railBetaText && noBetaRail.langOption === 'English' && noBetaRail.cmyStyle?.border === '0px' && noBetaRail.wbbStyle?.border === '0px', noBetaRail);
    await shot('04-pinned-8');

    // 4b. 验证固定多到放不下时中间区滚动、底部三项仍可见（临时压窗高到 620）
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 620, deviceScaleFactor: 1, mobile: false });
    await sleep(400);
    const mScroll = await measureRail();
    check('4b-矮窗放不下时中间导航区滚动、底部头像Token设置仍可见', mScroll.navScroll[0] > mScroll.navScroll[1] && mScroll.utilBtns.every(b => b.h > 20 && b.b <= mScroll.innerH), { navScroll: mScroll.navScroll, util: mScroll.utilBtns, innerH: mScroll.innerH });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(300);

    // 5. 宽栏精简侧栏（先恢复默认 3 项再切宽栏）
    await c.eval(`(()=>{
      localStorage.setItem('hub.compactRail.v1', JSON.stringify({ enabled: true, pins: ['btn-company-assistant', 'btn-company-meeting', 'btn-company-ppt'] }));
      location.reload();
    })()`);
    await sleep(1200);
    await until(`document.readyState==='complete'&&!document.querySelector('.boot-splash-layer')&&!!document.getElementById('btn-hub-more')&&!!document.getElementById('options-rail-wide')`, '重载就绪', 60000);
    await sleep(1200);
    await c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close());document.getElementById('hub-notice-stack')?.remove();document.getElementById('options-rail-wide').click();1`);
    await sleep(500);
    const mWide = await measureRail();
    check('5-宽栏也是一整条连续底板且底部三项可见', mWide.hwRail === 'wide' && mWide.railBg !== 'rgba(0, 0, 0, 0)' && mWide.railBox.w >= 180 && mWide.utilBtns.every(b => b.h > 20 && b.b <= mWide.innerH), { hwRail: mWide.hwRail, rail: mWide.railBox, util: mWide.utilBtns });
    await shot('05-light-wide');
    // 切回窄栏
    await c.eval(`document.getElementById('options-rail-wide').click();1`);
    await sleep(400);

    // 6. 设置页三选一单选截图
    await c.eval(`document.getElementById('options-settings').click();1`);
    await until(`!document.getElementById('config-modal').classList.contains('hidden')&&!!document.getElementById('cfg-rail-mode')`, '设置页打开', 15000);
    await sleep(400);
    const radioInfo = await c.eval(`(()=>{
      const inputs = [...document.querySelectorAll('input[name="cfg-rail-mode"]')];
      return { count: inputs.length, checked: inputs.find(i => i.checked)?.value || '', values: inputs.map(i => i.value), managePins: !document.getElementById('cfg-manage-pins')?.hidden };
    })()`);
    check('6-设置页为三种单选且默认选中精简侧栏', radioInfo.count === 3 && radioInfo.checked === 'compact' && radioInfo.managePins, radioInfo);
    await shot('06-settings-radio');

    const bad = checks.filter(x => !x.ok).map(x => x.name);
    fs.writeFileSync(path.join(OUT, 'result.json'), j({ ok: !bad.length, checks, out: OUT }, null, 2));
    console.log(j({ ok: !bad.length, checks: checks.length, bad, shots: fs.readdirSync(OUT).filter(f => f.endsWith('.png')) }));
    if (bad.length) process.exitCode = 1;
  } catch (e) {
    console.error('FAIL 异常:', e.stack || e.message);
    process.exitCode = 1;
  } finally {
    try { await c?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
})();
