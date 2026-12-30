'use strict';
// 6 大类侧栏：从别处跳进功能页（桌宠和通知、功能搜索、专用搜索、助理入口），大类和页签都要落对；各主题看得清；英文放得下、不漏中文；清爽界面不受影响。
// 真 Hub 真页面，隔离数据，不登录，WeLink 用替身。用法：node tests/e2e-20261225-rail-jumps-cdp.js [--out 目录]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { CATS } = require('../renderer/rail-categories');
const argv = process.argv.slice(2), j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.resolve(argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : path.join(__dirname, '..', 'artifacts', '20261225-rail-jumps'));
const catOf = id => CATS.find(c => c.items.includes(id))?.id || (['btn-profile', 'btn-rail-accounts'].includes(id) ? 'me' : '');
(async () => {
  const root = fs.mkdtempSync(path.join(process.env.HUB_E2E_ROOT || os.tmpdir(), 'rail-jump-')), at = (...p) => path.join(root, ...p), home = at('home');
  for (const d of [OUT, at('data'), at('work'), path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(at('work', '.aiwork-root'), ''); fs.writeFileSync(at('data', 'optional-features.json'), j({ assistant: true, forum: true, attendance: true, rooms: true }));
  // 当成老用户：启动之前就有历史文件（文件时间往前拨，判据只认本次启动之前的）。
  { const f = at('data', 'newbie-hints.json'); fs.writeFileSync(f, '{}'); const t = new Date(Date.now() - 86400000); fs.utimesSync(f, t, t); }
  const checks = [], check = (name, ok, detail) => { checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail === undefined ? '' : j(detail)}`); };
  let hub, c;
  try {
    const port = await new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
    hub = await launchIsolatedHub({ dataDir: at('data'), port, windowMode: 'hidden', label: 'rail-jump', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: at('work'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
      CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'), CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '' } });
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/.test(t.url), { waitMainMs: 60000 });
    await c.send('Runtime.enable'); await c.send('Page.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, what, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await c.eval(expr).catch(() => null); if (v) return v; } throw new Error('等待超时：' + what); };
    const click = async sel => {
      const p = await until(`(()=>{const e=document.querySelector(${j(sel)});if(!e)return null;const r=e.getBoundingClientRect();if(!r.width)return null;const x=r.x+r.width/2,y=r.y+r.height/2,t=document.elementFromPoint(x,y);return e===t||e.contains(t)?{x,y}:null})()`, '点得到 ' + sel);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
    };
    // 会议页会列出这台电脑真实打开的窗口：截图里一律遮住。
    await c.eval(`document.head.append(Object.assign(document.createElement('style'),{textContent:'.meeting-source-grid{visibility:hidden!important}'}))`);
    const shot = async name => { const { data } = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(data, 'base64')); };
    const where = () => c.eval(`({cat:document.querySelector('#rail-cats .rail-cat.on')?.dataset.key||(document.getElementById('rail-me').classList.contains('on')?'me':''),tab:document.querySelector('#cat-tabs .cat-tab.on')?.dataset.key||'',page:document.querySelector('#scene-rail .cw-current')?.id||''})`);
    const lands = async (name, id) => {
      const cat = catOf(id);
      // 这一类有几个功能就该有页签条，并且当前页签就是它；只有一个功能的不该有页签条。
      let w, ok = false; for (const end = Date.now() + 5000; Date.now() < end && !ok; await sleep(100)) {
        w = await c.eval(`(()=>{const g=require('./'+'rail-categories').CATS.find(x=>x.id===${j(cat)}),n=g?g.items.map(i=>document.getElementById(i)).filter(b=>b&&!b.hidden&&b.style.display!=='none').length:0;return{cat:document.querySelector('#rail-cats .rail-cat.on')?.dataset.key||(document.getElementById('rail-me').classList.contains('on')?'me':''),tab:document.querySelector('#cat-tabs .cat-tab.on')?.dataset.key||'',page:document.querySelector('#scene-rail .cw-current')?.id||'',many:n>1}})()`);
        ok = w.page === id && w.cat === cat && (w.many ? w.tab === id : !w.tab);
      }
      check(name, ok, w);
    };
    const goHome = async () => { await click('#rail-cats [data-key="chat"]'); await until(`document.querySelector('#scene-rail .cw-current')?.id==='btn-home'`, '回到主页'); };
    await until(`document.querySelectorAll('#rail-cats .rail-cat:not([data-seasonal])').length===6&&!document.querySelector('.boot-splash-layer')&&typeof themeController==='object'`, '界面就绪', 60000);
    await sleep(2000); await c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close())`);

    for (const [page, id] of [['rooms', 'btn-company-rooms'], ['meeting', 'btn-company-meeting'], ['attendance', 'btn-company-attendance'], ['forum', 'btn-company-forum'], ['assistant', 'btn-company-assistant']]) {
      await goHome(); await c.eval(`void require('electron').ipcRenderer.emit('hub-pet:open-page',{},{page:${j(page)}})`); await lands('桌宠、通知打开 ' + page, id);
    }
    const items = await c.eval(`(()=>{const f=require('./'+'feature-search');return f.loadFeatureIndex().filter(i=>i.steps?.length===1&&/^#btn-/.test(i.steps[0].click||'')&&f.availability(document,window,i)==='go').map(i=>({name:i.name,id:i.steps[0].click.slice(1)}))})()`);
    check('功能搜索里能直达的功能页不少于 12 个', items.filter(i => catOf(i.id)).length >= 12, items.map(i => i.name));
    for (const { name, id } of items.filter(i => catOf(i.id))) {
      if (id !== 'btn-home') await goHome();
      await c.eval(`(()=>{const f=require('./'+'feature-search');void f.runFeature(f.loadFeatureIndex().find(i=>i.name===${j(name)}&&i.steps[0].click===${j('#' + id)}),{document,window,showMessage(){}})})()`); await lands('功能搜索 → ' + name, id);
    }
    await goHome(); await click('#unisearch-input'); await c.send('Input.insertText', { text: '方案' }); await click('.us-ded [data-src="ppt"]'); await lands('顶部搜索框 → 专用搜索 PPT', 'btn-company-ppt');
    await goHome(); await click('#rail-me'); await click('.rail-me-menu [data-key="btn-profile"]'); await lands('头像 → 个人主页', 'btn-profile');
    await goHome(); await click('#rail-me'); await click('.rail-me-menu [data-key="btn-rail-accounts"]'); await lands('头像 → Token', 'btn-rail-accounts');
    await click('#rail-me'); await click('.rail-me-menu [data-key="btn-options"]');
    check('头像 → 设置打得开', await until(`!document.getElementById('config-modal').classList.contains('hidden')`, '设置打开').catch(() => false)); await sleep(500); await click('#config-close'); await sleep(300);

    // 主题：字和底的对比至少 4.5:1（Beta 小灰字按 3:1），量的是真实算出来的颜色。
    await click('#rail-cats [data-key="ability"]'); await sleep(800);
    const themes = await c.eval(`require('../core/theme-config').THEMES.map(t=>t.id)`), start = await c.eval(`document.documentElement.dataset.theme`);
    for (const id of themes) {
      await c.eval(`void themeController.setTheme(${j(id)})`); await sleep(500);
      const m = await c.eval(`(()=>{const p=s=>{const a=(s.match(/[\\d.]+/g)||[]).map(Number);return/^color\\(srgb/.test(s)?[a[0]*255,a[1]*255,a[2]*255,a[3]??1]:[a[0]||0,a[1]||0,a[2]||0,a.length>3?a[3]:a.length?1:0]};
        const over=(t,b)=>[0,1,2].map(i=>t[i]*t[3]+b[i]*(1-t[3])).concat(1);const bg=e=>{const s=[];for(let n=e;n;n=n.parentElement){const x=p(getComputedStyle(n).backgroundColor);s.push(x);if(x[3]>=1)break;}let b=s.at(-1)[3]>=1?s.pop():[255,255,255,1];while(s.length)b=over(s.pop(),b);return b};
        const l=x=>{const f=x.slice(0,3).map(v=>{v/=255;return v<=.03928?v/12.92:((v+.055)/1.055)**2.4});return .2126*f[0]+.7152*f[1]+.0722*f[2]};
        const r=q=>{const e=document.querySelector(q);if(!e)return null;const b=bg(e),t=over(p(getComputedStyle(e).color),b),a=l(t),z=l(b);return +((Math.max(a,z)+.05)/(Math.min(a,z)+.05)).toFixed(1)};
        return{大类:r('.rail-cat:not(.on) .rail-cat-name'),当前大类:r('.rail-cat.on .rail-cat-name'),页签:r('.cat-tab:not(.on) .cat-tab-name'),当前页签:r('.cat-tab.on .cat-tab-name'),Beta:r('.cat-tab small')}})()`);
      check('主题 ' + id + '：看得清', Object.entries(m).every(([k, v]) => v >= (k === 'Beta' ? 3 : 4.5)), m); await shot('主题-' + id);
    }
    await c.eval(`void themeController.setTheme(${j(start)})`);

    await c.eval(`require('electron').ipcRenderer.invoke('i18n:set-language','en')`); await sleep(1500);
    for (const cat of ['office', 'info', 'ability']) {
      await click(`#rail-cats [data-key="${cat}"]`); await sleep(900);
      // 头像说明里有用户自己的名字，名字不翻，其余都要是英文。
      const m = await c.eval(`(()=>{const cjk=/[\\u4e00-\\u9fff]/,all=[...document.querySelectorAll('.rail-cat-name,.cat-tab-name')].filter(e=>e.getClientRects().length);return{names:all.map(e=>e.textContent),zh:[...all.map(e=>e.textContent),...[...document.querySelectorAll('.rail-cat,.cat-tab')].map(e=>e.title.replace(/^.*(?= · Lv\\.)/m,''))].filter(t=>cjk.test(t)),cut:all.filter(e=>e.scrollWidth>e.clientWidth+1||e.closest('.rail-cat')&&e.getBoundingClientRect().width>e.closest('.rail-cat').clientWidth).map(e=>e.textContent)}})()`);
      check('英文 ' + cat + '：不漏中文、放得下', !m.zh.length && !m.cut.length, m); await shot('英文-' + cat);
    }
    await click('#rail-me'); await sleep(300); const menu = await c.eval(`document.querySelector('.rail-me-menu').innerText`); check('英文头像菜单不漏中文', !/[\u4e00-\u9fff]/.test(menu), menu); await shot('英文-头像菜单'); await click('#rail-me');
    await c.eval(`require('electron').ipcRenderer.invoke('i18n:set-language','zh')`); await sleep(1200);
    const back = await c.eval(`[...document.querySelectorAll('#rail-cats .rail-cat')].map(e=>e.querySelector('.rail-cat-name').textContent)`);
    const shownCats = await c.eval(`[...document.querySelectorAll('#rail-cats .rail-cat')].map(e=>e.dataset.key)`);
    check('切回中文，大类名还原', j(back) === j(CATS.filter(x => shownCats.includes(x.id)).map(x => x.name)), back);

    const style = await c.eval(`document.documentElement.dataset.cardStyle||''`);
    await c.eval(`void(document.documentElement.dataset.cardStyle='clean')`); await sleep(300);
    check('清爽界面不出现 6 大类和页签', await c.eval(`['rail-cats','rail-me','cat-tabs'].every(id=>!document.getElementById(id).getClientRects().length)`));
    await c.eval(`void(${j(style)}?document.documentElement.dataset.cardStyle=${j(style)}:delete document.documentElement.dataset.cardStyle)`);

    // 选中了却没真打开（页面加载失败）：再点一次要能打开。
    await goHome(); await c.eval(`void document.dispatchEvent(new CustomEvent('hub:nav-current',{detail:'btn-avatar'}))`); await sleep(1200);
    await click('#rail-cats [data-key="avatar"]'); await lands('没打开的功能再点一次能打开', 'btn-avatar');

    // 自动收起的左栏：从左缘唤出，点头像，把鼠标移进菜单停一会儿，再点「主题」，主题面板要看得见。
    const move = (x, y) => c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
    const railShown = () => c.eval(`document.getElementById('scene-rail').getBoundingClientRect().width>0`);
    await goHome(); await click('#rail-pin'); await move(900, 500); await until(`!(document.getElementById('scene-rail').getBoundingClientRect().width>0)`, '左栏收起');
    await move(700, 500); await move(1, 400); await until(`document.getElementById('scene-rail').getBoundingClientRect().width>0`, '左缘唤出');
    const box = sel => c.eval(`(()=>{const r=document.querySelector(${j(sel)}).getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    let b = await box('#rail-me'); await move(b.x, b.y); await sleep(200); await click('#rail-me');
    b = await box('.rail-me-menu [data-key="btn-theme"]'); await move(b.x, b.y); await sleep(700); const held = await railShown();
    await click('.rail-me-menu [data-key="btn-theme"]'); await sleep(600);
    check('自动收起时，头像 → 主题看得见', held && await c.eval(`(()=>{const r=document.getElementById('theme-menu').getBoundingClientRect();return r.width>100&&r.height>100})()`), { 左栏还在: held }); await shot('自动收起-主题');
    await move(900, 500); await c.eval(`void document.body.click()`); await sleep(200); await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await click('main, #terminal-panel').catch(() => {}); await sleep(900);
    check('主题面板关掉后，左栏照常自己收起', !await railShown());

    // 老用户升级：开着精简侧栏的，新侧栏要有完整底板；提示出现一次。用清爽界面的先不提示，切到经典界面再提示。
    const base = await c.eval(`(()=>{const s=getComputedStyle(document.getElementById('scene-rail'));return s.backgroundColor})()`);
    const reload = async js => { await c.eval(`void(()=>{localStorage.removeItem('hub.railGroups.v1');localStorage.setItem('hub.navigationExpanded','true');${js}})()`); await c.send('Page.reload'); await sleep(1500);
      await until(`document.querySelectorAll('#rail-cats .rail-cat:not([data-seasonal])').length===6&&!document.querySelector('.boot-splash-layer')&&typeof themeController==='object'`, '重新载入', 60000); };
    const tip = () => c.eval(`[...document.querySelectorAll('body *')].some(e=>e.children.length===0&&/左侧功能归成了 6 类/.test(e.textContent)&&e.getClientRects().length>0)`);
    await reload(`localStorage.setItem('hub.compactRail.v1',JSON.stringify({enabled:true,pins:[]}))`);
    let seen = false; for (let i = 0; i < 70 && !seen; i++) { seen = await tip(); if (!seen) await sleep(100); }
    const now = await c.eval(`(()=>{const s=getComputedStyle(document.getElementById('scene-rail'));return{bg:s.backgroundColor,compact:document.documentElement.hasAttribute('data-hub-compact'),n:[...document.querySelectorAll('#rail-cats .rail-cat:not([data-seasonal])')].length}})()`);
    check('开着精简侧栏的老用户：底板完整、6 类都在', now.compact && now.bg === base && now.n === 6, { ...now, 平时: base }); check('老用户看到一次切换提示', seen); await shot('精简侧栏');
    await reload(`localStorage.removeItem('hub.compactRail.v1');const s=require('../core/card-view-style');localStorage.setItem(s.STORAGE_KEY,JSON.stringify(s.userRecord('clean')))`);
    await sleep(6500); check('清爽界面不出现侧栏提示，也不记成已读', await c.eval(`document.documentElement.dataset.cardStyle==='clean'`) && !await tip() && !await c.eval(`JSON.parse(localStorage.getItem('hub.railGroups.v1')||'{}').told`));
    await c.eval(`void(()=>{const s=require('../core/card-view-style'),v=JSON.stringify(s.userRecord('classic'));localStorage.setItem(s.STORAGE_KEY,v);window.dispatchEvent(new StorageEvent('storage',{key:s.STORAGE_KEY,newValue:v}))})()`);
    await sleep(500); check('切到经典界面后才提示', await tip());
  } catch (e) { check('走完', false, e.message); }
  finally {
    try { await c?.close(); } catch { /* 已关 */ }
    if (hub) { try { await gracefulQuit(hub); } catch (e) { console.log('收尾：' + e.message); } }
    fs.writeFileSync(path.join(OUT, 'result.json'), j(checks)); try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
    const bad = checks.filter(x => !x.ok).map(x => x.name); console.log(j({ ok: !bad.length, checks: checks.length, bad })); if (bad.length) process.exitCode = 1;
  }
})();
