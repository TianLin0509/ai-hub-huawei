'use strict';
// 精简侧栏默认化与一整条全场景真机验收（2026-12-25）：
// 覆盖 9 类必测场景（真 Electron 窗口、隔离数据、零凭据、隐藏窗口）：
//   1) 全新用户：默认精简侧栏一整条、无升级提示（旧 403 失败：旧版默认 6 大类）
//   2) 400 升级：默认精简侧栏、出一次升级提示附「用回完整侧栏」、重启不重复出（旧 403 失败：旧版进 6 大类且弹 6 大类提示）
//   3) 403 用着 6 大类的：升级后迁到精简侧栏、出一次提示（旧 403 失败：旧版继续停 6 大类）
//   4) 403 切回原来的：保持完整侧栏、不提示（旧 403 不失败，新版防回退）
//   5) 开过精简并改过固定项与长按顺序（含「切回原来 + 开精简」组合）：保持精简、固定项与顺序不变、连成一整条、不提示（旧 403 失败：拆成上下两块）
//   6) 明确关过精简的：保持完整侧栏、不提示、原固定项不丢（旧 403 失败：403 强制 6 大类）
//   7) 重启后保持：在「更多」固定/取消固定、在设置页三选一单选切换（精简/完整/6 大类互斥），重启后均保持（旧 403 失败：两开关互斥缺失）
//   8) 未固定功能的红点与数字：「更多」显示红数字/红点，点开看得到是哪一项；固定到左栏后「更多」红点消失（旧 403 失败：旧版精简下「更多」无红点）
//   9) 每个功能从左栏和「更多」都能打开并返回主页/关闭，主区不出空白页（旧 403 失败：默认非精简）
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const j = JSON.stringify;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((ok, no) => {
  const s = net.createServer(); s.on('error', no);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); });
});

const UPGRADE_TIP = '侧栏换成了精简版';
const OLD_403_TIP = '左侧功能归成了 6 类';
const ORDER_KEY = 'hub.navigationOrder.hw.v1';

async function boot(root, name, { oldUser = false, seedOptional = true, setupStorage = null } = {}, fn) {
  const dir = path.join(root, name);
  const data = path.join(dir, 'data');
  const work = path.join(dir, 'work');
  const home = path.join(dir, 'home');
  for (const d of [data, work, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  // 注意：optional-features.json 在 card-view-style.js 的 HISTORY_ENTRIES 中；真正全新用户（01-fresh）必须空数据目录启动。
  if (seedOptional) {
    fs.writeFileSync(path.join(data, 'optional-features.json'), j({ assistant: true, forum: true, attendance: true, rooms: true }));
  }
  if (oldUser) {
    const f = path.join(data, 'newbie-hints.json');
    if (!fs.existsSync(f)) {
      fs.writeFileSync(f, '{}');
      const past = new Date(Date.now() - 86400000);
      fs.utimesSync(f, past, past);
    }
  }

  let hub, c;
  try {
    hub = await launchIsolatedHub({
      dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'cr-' + name,
      extraEnv: {
        AI_HUB_WORKSPACE_ROOT: work,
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
    const watchNotices = async () => {
      await c.eval(`(()=>{
        window.__upTip = 0; window.__oldTip = 0;
        let on1 = false, on2 = false;
        const scan = () => {
          const leaves = [...document.body.querySelectorAll('*')].filter(e => !e.children.length && e.getClientRects().length);
          const n1 = leaves.some(e => e.textContent.includes(${j(UPGRADE_TIP)}));
          const n2 = leaves.some(e => e.textContent.includes(${j(OLD_403_TIP)}));
          if (n1 && !on1) window.__upTip++;
          if (n2 && !on2) window.__oldTip++;
          on1 = n1; on2 = n2;
        };
        scan();
        new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
        return 1;
      })()`);
    };
    await until(`document.readyState==='complete'&&!document.querySelector('.boot-splash-layer')&&!!document.getElementById('btn-company-ppt')`, name + ' 就绪', 60000);
    if (setupStorage) {
      await c.eval(`(()=>{ ${setupStorage}; location.reload(); })()`);
      await sleep(1000);
      await until(`document.readyState==='complete'&&!document.querySelector('.boot-splash-layer')&&!!document.getElementById('btn-company-ppt')`, name + ' 重载就绪', 60000);
    }
    await watchNotices();
    await c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close());1`);

    const state = () => c.eval(`(()=>{
      const rail = document.getElementById('scene-rail');
      const nav = rail.querySelector('.rail-navigation');
      const util = rail.querySelector('.rail-utilities');
      const rs = getComputedStyle(rail);
      const visibleNav = [...nav.querySelectorAll(':scope > button[id], :scope > .rail-group[id]')]
        .filter(e => e.getBoundingClientRect().width > 1 && e.getBoundingClientRect().height > 1)
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
        .map(e => e.id);
      const utilHeights = Object.fromEntries(['btn-profile', 'btn-rail-accounts', 'btn-options'].map(id => {
        const r = document.getElementById(id)?.getBoundingClientRect();
        return [id, r ? Math.round(r.height) : 0];
      }));
      const utilOk = ['btn-profile', 'btn-rail-accounts', 'btn-options'].every(id => {
        const r = document.getElementById(id)?.getBoundingClientRect();
        return r && r.width > 15 && r.height >= 42 && r.bottom <= window.innerHeight;
      });
      const utilBottomRadius = getComputedStyle(util).borderBottomLeftRadius;
      return {
        mode: window.__hubRailMode?.mode || '',
        compact: document.documentElement.hasAttribute('data-hub-compact'),
        groups: document.documentElement.hasAttribute('data-rail-groups'),
        railBg: rs.backgroundColor,
        railH: Math.round(rail.getBoundingClientRect().height),
        navBottom: Math.round(nav.getBoundingClientRect().bottom),
        utilTop: Math.round(util.getBoundingClientRect().top),
        utilOk,
        utilHeights,
        utilBottomRadius,
        visibleNav,
        catsVisible: document.getElementById('rail-cats')?.getBoundingClientRect().width > 0,
        upTip: window.__upTip || 0,
        oldTip: window.__oldTip || 0,
      };
    })()`);

    return await fn({ c, until, state, data });
  } finally {
    try { await c?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
}

(async () => {
  const root = fs.mkdtempSync(path.join(process.env.HUB_E2E_ROOT || os.tmpdir(), 'compact-e2e-'));
  const checks = [];
  const check = (name, ok, detail) => {
    checks.push({ name, ok: !!ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail === undefined ? '' : j(detail)}`);
  };

  try {
    // 1. 全新用户（空数据目录、无任何预写配置）：默认精简一整条、不弹升级提示、底部按钮 44px 且底圆角完整
    await boot(root, '01-fresh', { oldUser: false, seedOptional: false }, async h => {
      await sleep(3600);
      const s = await h.state();
      check('1-全新用户：默认精简侧栏一整条且不弹升级提示',
        s.mode === 'compact' && s.compact && !s.groups && !s.catsVisible && s.railBg !== 'rgba(0, 0, 0, 0)' && s.railH >= 760 && s.utilOk && s.utilBottomRadius !== '0px' && s.upTip === 0 && s.oldTip === 0,
        s);
    });

    // 2. 400 升级（有历史文件、无新键）：默认精简 + 弹一次提示带「用回完整侧栏」；重启不重弹
    await boot(root, '02-up400', { oldUser: true }, async h => {
      await sleep(3800);
      const s = await h.state();
      const hasBtn = await h.c.eval(`[...document.querySelectorAll('#hub-notice-stack button')].some(b => b.textContent.trim() === '用回完整侧栏')`);
      check('2-400升级：默认精简侧栏且弹一次提示附「用回完整侧栏」',
        s.mode === 'compact' && s.compact && !s.groups && s.upTip === 1 && s.oldTip === 0 && hasBtn,
        { ...s, hasBtn });
    });
    await boot(root, '02-up400', { oldUser: true }, async h => {
      await sleep(3600);
      const s = await h.state();
      check('2b-400升级重启：不再重复弹提示，仍保持精简侧栏', s.mode === 'compact' && s.upTip === 0 && s.oldTip === 0, s);
    });

    // 3. 403 用着 6 大类的老用户升级：迁移到精简侧栏 + 弹一次提示
    await boot(root, '03-up403-groups', {
      oldUser: true,
      setupStorage: `localStorage.clear(); localStorage.setItem('hub.railGroups.v1', JSON.stringify({ classic: false, last: { office: 'btn-company-ppt' }, order: ['btn-company-ppt'], told: true }));`,
    }, async h => {
      await sleep(3800);
      const s = await h.state();
      check('3-403用着6大类升级：迁到精简侧栏并弹一次提示、不弹6大类提示',
        s.mode === 'compact' && s.compact && !s.groups && !s.catsVisible && s.upTip === 1 && s.oldTip === 0,
        s);
    });

    // 4. 403 切回原来的侧栏（classic:true，未开精简）：保持完整侧栏、不提示
    await boot(root, '04-up403-classic', {
      oldUser: true,
      setupStorage: `localStorage.clear(); localStorage.setItem('hub.railGroups.v1', JSON.stringify({ classic: true, last: {}, order: [], told: true }));`,
    }, async h => {
      await sleep(3600);
      const s = await h.state();
      check('4-403切回原来：保持完整侧栏、不覆盖、不提示',
        s.mode === 'full' && !s.compact && !s.groups && s.visibleNav.length >= 8 && s.upTip === 0 && s.oldTip === 0,
        { mode: s.mode, count: s.visibleNav.length, upTip: s.upTip });
    });

    // 5. 开过精简并改过固定项与顺序（classic:true + compact.enabled:true + 自定义 pins + 自定义顺序）
    const customOrder = ['btn-company-ppt', 'btn-home', 'btn-file-library', 'btn-company-meeting'];
    await boot(root, '05-custom-compact', {
      oldUser: true,
      setupStorage: `localStorage.clear();
        localStorage.setItem('hub.railGroups.v1', JSON.stringify({ classic: true, last: {}, order: [], told: true }));
        localStorage.setItem('hub.compactRail.v1', JSON.stringify({ enabled: true, pins: ['btn-company-ppt', 'btn-file-library', 'btn-company-meeting'] }));
        localStorage.setItem(${j(ORDER_KEY)}, ${j(j(customOrder))});`,
    }, async h => {
      await sleep(3600);
      const s = await h.state();
      const savedOrder = await h.c.eval(`localStorage.getItem(${j(ORDER_KEY)})`);
      check('5-开过精简并自定义固定项与顺序：保持精简一整条、固定项与顺序不变、不提示',
        s.mode === 'compact' && s.compact && !s.groups && s.railBg !== 'rgba(0, 0, 0, 0)' && s.railH >= 760
        && s.visibleNav.includes('btn-file-library') && !s.visibleNav.includes('btn-company-assistant')
        && s.visibleNav.indexOf('btn-company-ppt') < s.visibleNav.indexOf('btn-company-meeting')
        && savedOrder === j(customOrder) && s.upTip === 0,
        { ...s, savedOrder });
    });

    // 6. 明确关过精简的用户：保持完整侧栏、不提示、原 pins 不丢
    await boot(root, '06-explicit-off', {
      oldUser: true,
      setupStorage: `localStorage.clear();
        localStorage.setItem('hub.compactRail.v1', JSON.stringify({ enabled: false, pins: ['btn-community', 'btn-company-rooms'] }));`,
    }, async h => {
      await sleep(3600);
      const s = await h.state();
      const pins = await h.c.eval(`JSON.parse(localStorage.getItem('hub.compactRail.v1')||'{}').pins`);
      check('6-明确关过精简：保持完整侧栏、不提示、原固定项不丢',
        s.mode === 'full' && !s.compact && !s.groups && s.visibleNav.length >= 8 && s.upTip === 0 && j(pins) === j(['btn-community', 'btn-company-rooms']),
        { mode: s.mode, count: s.visibleNav.length, pins });
    });

    // 7 + 8 + 9. 重启保持 + 固定/取消 + 设置三选一互斥 + 未固定功能红点 + 全部功能左栏/更多打开并返回不出空白页
    await boot(root, '07-interact', { oldUser: false }, async h => {
      await sleep(1200);
      // 8) 未固定功能未读红点与数字（先核对社区红数字 4 压过未登录 WeLink 橙点；再固定社区看数字退为橙点；再把 WeLink 也固定后「更多」角标彻底消失）
      await h.c.eval(`(()=>{
        const cmy = document.querySelector('#btn-community .cmy-unread');
        if (cmy) { cmy.textContent = '4'; cmy.hidden = false; }
        const wbb = document.querySelector('#btn-welink-blackboard .wbb-dot');
        if (wbb) { wbb.className = 'wbb-dot'; wbb.hidden = false; }
        return 1;
      })()`);
      await sleep(250);
      const bBefore = await h.c.eval(`(()=>{const b=document.querySelector('#btn-hub-more .hub-more-n');return{cls:b?.className||'',txt:b?.textContent||'',vis:!!b&&b.getClientRects().length>0}})()`);
      await h.c.eval(`document.getElementById('btn-hub-more').click();1`);
      await sleep(250);
      const inPop = await h.c.eval(`(()=>{
        const b = document.querySelector('.hub-compact-pop [data-entry-id="btn-community"] .hub-more-badge');
        return { on: !!b?.classList.contains('is-on'), txt: b?.textContent || '', head: document.querySelector('.hub-compact-heading')?.textContent || '' };
      })()`);
      // 把社区固定到左栏 → 红数字 4 消失，剩下未固定 WeLink 的橙点
      await h.c.eval(`document.querySelector('.hub-compact-pop .hub-rail-pin[data-pin="btn-community"]').click();1`);
      await sleep(250);
      const bAfterPinCmy = await h.c.eval(`(()=>{const b=document.querySelector('#btn-hub-more .hub-more-n');return{cls:b?.className||'',txt:b?.textContent||'',vis:!!b&&b.getClientRects().length>0}})()`);
      // 再把 WeLink 也固定到左栏 → 所有有提醒的入口都已固定，「更多」角标彻底消失
      await h.c.eval(`document.querySelector('.hub-compact-pop .hub-rail-pin[data-pin="btn-welink-blackboard"]').click();1`);
      await sleep(250);
      const bAfterPinAll = await h.c.eval(`(()=>{const b=document.querySelector('#btn-hub-more .hub-more-n');return{cls:b?.className||'',txt:b?.textContent||'',vis:!!b&&b.getClientRects().length>0}})()`);
      // 取消固定社区与 WeLink 并清演示未读，固定考勤和会议室
      await h.c.eval(`document.querySelector('.hub-compact-pop .hub-rail-pin[data-pin="btn-community"]').click();
        document.querySelector('.hub-compact-pop .hub-rail-pin[data-pin="btn-welink-blackboard"]').click();
        document.querySelector('.hub-compact-pop .hub-rail-pin[data-pin="btn-company-attendance"]')?.click();
        document.querySelector('.hub-compact-pop .hub-rail-pin[data-pin="btn-company-rooms"]')?.click();
        const cmy = document.querySelector('#btn-community .cmy-unread'); if (cmy) { cmy.textContent = ''; cmy.hidden = true; }
        document.getElementById('btn-hub-more').click();1`);
      await sleep(250);
      check('8-未固定功能红点：「更多」显红数字4、弹层标明社区4、固定社区后退为橙点、全部固定后角标消失',
        bBefore.vis && bBefore.txt === '4' && /is-unread/.test(bBefore.cls) && inPop.on && inPop.txt === '4' && inPop.head === '固定的会放到左侧栏'
        && bAfterPinCmy.vis && bAfterPinCmy.txt === '' && /warn/.test(bAfterPinCmy.cls) && !bAfterPinAll.vis,
        { bBefore, inPop, bAfterPinCmy, bAfterPinAll });

      // 9) 每个功能从左栏和「更多」都能打开并返回主页，不出空白页
      const openCheck = await h.c.eval(`(async()=>{
        const wait = ms => new Promise(r => setTimeout(r, ms));
        const visibleMain = () => {
          const bar = document.getElementById('app-toolbar').getBoundingClientRect();
          const x = Math.round(window.innerWidth * 0.62);
          const y = Math.round(window.innerHeight * 0.5);
          const el = document.elementFromPoint(x, y);
          const host = el?.closest('#terminal-panel,#meeting-room-panel,#web-roundtable-panel,#rules-panel,#progress-panel,#preview-panel,#hub-workspace,section[id$="-page"],.company-assistant-page,.company-meeting-page,.company-ppt-page,.company-rooms-page,.company-forum-page,.company-attendance-page,.filelib-page,.profile-page,.community-page,.welink-blackboard-page');
          return host ? (host.id || host.className.split(' ')[0]) : '';
        };
        const bad = [], tested = [];
        // 9a) 左栏可见的每个功能点开再回主页
        const pinned = [...document.querySelectorAll('#scene-rail .rail-navigation > button[id]')]
          .filter(b => b.id !== 'btn-home' && b.id !== 'btn-hub-more' && b.getBoundingClientRect().width > 1);
        for (const b of pinned) {
          b.click(); await wait(350);
          const openHost = visibleMain();
          document.getElementById('btn-home').click(); await wait(300);
          const backHost = visibleMain();
          tested.push('rail:' + b.id);
          if (!openHost || backHost !== 'terminal-panel') bad.push({ from: 'rail', id: b.id, openHost, backHost });
        }
        // 9b) 「更多」里每个未固定的导航页点开再回主页
        document.getElementById('btn-hub-more').click(); await wait(200);
        const moreIds = [...document.querySelectorAll('.hub-compact-pop .hub-more-item[data-entry-id]')]
          .map(b => b.dataset.entryId)
          .filter(id => id && id !== 'options-scheduled-prompts' && !pinned.some(p => p.id === id));
        document.getElementById('btn-hub-more').click(); await wait(150);
        for (const id of moreIds) {
          document.getElementById('btn-hub-more').click(); await wait(180);
          const item = document.querySelector('.hub-compact-pop .hub-more-item[data-entry-id="' + id + '"]');
          if (!item) continue;
          item.click(); await wait(380);
          const openHost = visibleMain();
          // 有返回按钮的优先测返回，再回主页确认不空白
          const closeBtn = [...document.querySelectorAll('#hub-workspace [data-hw-close]')].find(e => e.getClientRects().length);
          if (closeBtn) { closeBtn.click(); await wait(220); }
          document.getElementById('btn-home').click(); await wait(300);
          const backHost = visibleMain();
          tested.push('more:' + id);
          if (!openHost || backHost !== 'terminal-panel') bad.push({ from: 'more', id, openHost, backHost });
        }
        return { testedCount: tested.length, tested, bad };
      })()`);
      check('9-每个功能从左栏和「更多」都能打开并返回、主区不出空白页',
        openCheck.testedCount >= 10 && openCheck.bad.length === 0,
        openCheck);

      // 7a) 设置页三选一单选互斥切换（compact -> groups -> full -> compact），并逐模式核对零 Beta 蓝框/角标/文案
      await h.c.eval(`document.getElementById('options-settings').click();1`);
      await h.until(`!document.getElementById('config-modal').classList.contains('hidden')&&!!document.getElementById('cfg-rail-mode')`, '设置打开');
      const modesSeen = [];
      for (const m of ['groups', 'full', 'compact']) {
        await h.c.eval(`(()=>{ const i = document.getElementById('cfg-rail-mode-' + ${j(m)}); i.checked = true; i.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
        await sleep(250);
        const s = await h.state();
        const betaAudit = await h.c.eval(`(()=>{
          const rail = document.getElementById('scene-rail');
          const tabs = document.getElementById('cat-tabs');
          const langEn = document.querySelector('#cfg-ui-language option[value="en"]')?.textContent || '';
          const badNodes = document.querySelectorAll('.rail-beta, .rail-beta-label, .rail-beta-member, .cmy-beta, .avx-beta, .wbb-beta, .qzp-beta, .tmx-beta, .wcx-beta').length;
          return {
            badNodes,
            railTextBeta: /\\bbeta\\b/i.test(rail?.innerText || ''),
            tabsTextBeta: /\\bbeta\\b/i.test(tabs?.innerText || ''),
            langEn,
          };
        })()`);
        modesSeen.push({ want: m, mode: s.mode, compact: s.compact, groups: s.groups, ...betaAudit });
      }
      await h.c.eval(`document.getElementById('config-close').click();1`);
      check('7a-设置页三种单选互斥生效，且三种侧栏与语言选项均零Beta标志',
        modesSeen.every(x => x.mode === x.want && x.compact === (x.want === 'compact') && x.groups === (x.want === 'groups') && !(x.compact && x.groups) && x.badNodes === 0 && !x.railTextBeta && !x.tabsTextBeta && x.langEn === 'English'),
        modesSeen);
    });

    // 7b) 重启后验证刚才固定的考勤和会议室仍然保持
    await boot(root, '07-interact', { oldUser: false }, async h => {
      await sleep(800);
      const s = await h.state();
      check('7b-重启后保持固定项与精简模式',
        s.mode === 'compact' && s.visibleNav.includes('btn-company-attendance') && s.visibleNav.includes('btn-company-rooms'),
        { mode: s.mode, visibleNav: s.visibleNav });
    });

    const bad = checks.filter(x => !x.ok).map(x => x.name);
    console.log(j({ ok: !bad.length, checks: checks.length, bad }));
    if (bad.length) process.exitCode = 1;
  } catch (e) {
    console.error('FAIL 异常:', e.stack || e.message);
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
})();
