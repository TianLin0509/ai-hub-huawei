'use strict';
// 6 大类侧栏和原来侧栏逐项对齐：悬停和键盘聚焦的说明、角标数字与颜色、方向键、Alt 挪页签、头像菜单上下键、文件库不抢焦点。
// 真 Hub 真页面，隔离数据，不登录。角标用各页面自己那个角标节点写数，等同页面收到新消息。用法：node tests/e2e-20261225-rail-hints-cdp.js [--out 目录]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { CATS } = require('../renderer/rail-categories');
const argv = process.argv.slice(2), j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.resolve(argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : path.join(__dirname, '..', 'artifacts', '20261225-rail-hints'));
const catOf = id => CATS.find(c => c.items.includes(id))?.id || (['btn-profile', 'btn-rail-accounts'].includes(id) ? 'me' : '');
(async () => {
  const root = fs.mkdtempSync(path.join(process.env.HUB_E2E_ROOT || os.tmpdir(), 'rail-hint-')), at = (...p) => path.join(root, ...p), home = at('home');
  for (const d of [OUT, at('data'), at('work'), path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(at('work', '.aiwork-root'), ''); fs.writeFileSync(at('data', 'optional-features.json'), j({ assistant: true, forum: true, attendance: true, rooms: true }));
  // 当成老用户：启动之前就有历史文件（文件时间往前拨，判据只认本次启动之前的）。
  { const f = at('data', 'newbie-hints.json'); fs.writeFileSync(f, '{}'); const t = new Date(Date.now() - 86400000); fs.utimesSync(f, t, t); }
  const checks = [], check = (name, ok, detail) => { checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail === undefined ? '' : j(detail)}`); };
  let hub, c;
  try {
    const port = await new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
    hub = await launchIsolatedHub({ dataDir: at('data'), port, windowMode: 'hidden', label: 'rail-hint', extraEnv: {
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
      let w, ok = false; for (const end = Date.now() + 5000; Date.now() < end && !ok; await sleep(100)) { w = await where(); ok = w.page === id && w.cat === cat && (['office', 'info', 'ability'].includes(cat) ? w.tab === id : !w.tab); }
      check(name, ok, w);
    };
    const goHome = async () => { await click('#rail-cats [data-key="chat"]'); await until(`document.querySelector('#scene-rail .cw-current')?.id==='btn-home'`, '回到主页'); };
    await until(`document.querySelectorAll('#rail-cats .rail-cat').length===6&&!document.querySelector('.boot-splash-layer')&&typeof themeController==='object'`, '界面就绪', 60000);
    await sleep(2000); await c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close())`);

    const cat = k => `#rail-cats [data-key="${k}"]`, tab = id => `#cat-tabs [data-key="${id}"]`, raw = s => s.replace(/\s+/g, ' ');
    // 隐藏窗口里重画被压慢：按正常屏幕的节奏驱动；悬停卡也要窗口「有焦点」才留得住。
    await c.eval(`void(()=>{const T=require('node:timers');window.requestAnimationFrame=cb=>T.setTimeout(()=>cb(performance.now()),16)})()`);
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    const move = (x, y) => c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    const tip = async () => raw(await c.eval(`(()=>{const t=document.getElementById('hub-tip');return t&&!t.hidden?t.innerText:''})()`) || '');
    const away = async () => { await move(1200, 700); await sleep(500); };
    const hover = async sel => { await away(); const p = await until(`(()=>{const r=document.querySelector(${j(sel)})?.getBoundingClientRect();return r&&r.width?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()`, sel); await move(p.x, p.y); await sleep(700); return tip(); };
    const KEYS = { ArrowRight: 39, ArrowLeft: 37, ArrowDown: 40, ArrowUp: 38, Tab: 9, Escape: 27, Enter: 13 };
    const press = async (k, modifiers = 0) => { for (const type of ['rawKeyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: KEYS[k], modifiers }); await sleep(250); };
    const focused = () => c.eval(`document.activeElement?.dataset?.key||document.activeElement?.id||document.activeElement?.className||''`);
    // 1) 悬停：每个大类、每个页签都要有原来那句「什么时候用」；原来就没有这句的，要有原来的说明。
    const data = await c.eval(`(()=>{const f=require('./'+'feature-search'),m=require('./'+'feature-guide').hoverTargets(f.loadFeatureIndex().filter(i=>i.when)),g=require('./'+'rail-categories').CATS;
      return g.map(x=>({id:x.id,items:x.items.map(id=>document.getElementById(id)).filter(b=>b&&!b.hidden&&b.style.display!=='none').map(b=>({id:b.id,title:(b.title||'').split('\\n')[0].replace(/ · (长按调整顺序|Beta 入口固定在末尾，不参与调整顺序)$/,''),when:m.get('#'+b.id)||''}))}))})()`);
    let n = 0;
    for (const g of data) {
      const t = await hover(cat(g.id)), miss = g.items.filter(b => !t.includes(raw(b.when || (g.items.length > 1 ? b.title.split(' · ').slice(1).join(' · ') : b.title))));
      check('悬停大类 ' + g.id + '：每页都有说明', !!t && !miss.length, { t: t.slice(0, 160), 缺: miss.map(b => b.id) }); if (g.id === 'office') await shot('悬停-办公');
      if (g.items.length < 2) continue;
      await click(cat(g.id)); await sleep(500);
      for (const b of g.items) { let x = await hover(tab(b.id)); n++;
        // 有的标题是实时状态（WeLink 黑板：需要处理、升级……），开头记的那句可能过时：以悬停这一刻按钮上的为准，状态正好在变就再悬停一次。
        const now = () => c.eval(`(document.getElementById(${j(b.id)}).title||'').split('\\n')[0].replace(/ · (长按调整顺序|Beta 入口固定在末尾，不参与调整顺序)$/,'')`);
        b.title = await now(); if (!x.includes(raw(b.title))) { x = await hover(tab(b.id)); b.title = await now(); }
        if (!x.includes(raw(b.title)) || (b.when && !(/什么时候用/.test(x) && x.includes(raw(b.when))))) check('悬停页签 ' + b.id, false, { x, b }); }
    }
    check('逐个悬停页签：原来的说明和「什么时候用」都在', n >= 12, n); check('不照抄「长按调整顺序」（这里是拖页签）', !await c.eval(`[...document.querySelectorAll('.rail-cat,.cat-tab')].some(e=>/长按|固定在末尾/.test(e.title+(e.dataset.hubTip||'')))`));
    await hover(tab('btn-rules')); check('反复悬停不叠加', ((await hover(tab('btn-rules'))).match(/什么时候用/g) || []).length === 1);
    // 2) 鼠标点不冒说明；键盘移过去就有。
    await click(cat('office')); await sleep(300); await away(); check('鼠标点大类后不留说明卡', !await tip());
    await click(tab('btn-company-meeting')); await away(); await press('ArrowRight'); let t = await tip(), cur = await focused();
    check('方向键移到 PPT：焦点在页签上，说明跟着出来', cur === 'btn-company-ppt' && /什么时候用/.test(t), { cur, t });
    for (let i = 0; i < 8 && await focused() !== 'btn-file-library'; i++) await press('ArrowRight');
    await sleep(1200); cur = await focused(); check('方向键切到文件库：焦点留在页签上', cur === 'btn-file-library' && await c.eval(`document.body.classList.contains('filelib-page-open')`), cur);
    await press('ArrowLeft'); cur = await focused(); check('还能接着往回切', cur !== 'btn-file-library' && cur.startsWith('btn-company-'), cur);
    await click(tab('btn-company-ppt')); await click(tab('btn-file-library')); await sleep(600); check('用鼠标点文件库：光标照旧进筛选框', !(await focused()).startsWith('btn-'), await focused());
    await c.eval(`void document.querySelector(${j(cat('office'))}).focus()`); await press('Tab', 8); await press('Tab'); t = await tip(); check('Tab 键移到大类按钮：有说明', /什么时候用/.test(t), { at: await focused(), t });
    // 3) Alt+左右挪页签，重画后顺序还在。
    const order = () => c.eval(`[...document.querySelectorAll('#cat-tabs .cat-tab')].map(e=>e.dataset.key)`);
    await click(tab('btn-company-meeting')); const before = await order(); await press('ArrowRight', 1); const after = await order();
    check('Alt+右 把会议挪后一位，焦点跟着它、不换页', after[1] === before[0] && after[0] === before[1] && await focused() === 'btn-company-meeting' && (await where()).tab === 'btn-company-meeting', { before, after }); await press('ArrowLeft', 1); check('Alt+左 挪回来', j(await order()) === j(before));
    // 4) 角标：数字和颜色。
    const badge = sel => c.eval(`(()=>{const i=document.querySelector(${j(sel)}+' .cat-dot');return{看得见:i.getClientRects().length>0,字:i.textContent,色:i.className}})()`);
    const put = (id, cls, text) => c.eval(`void(()=>{const b=document.querySelector(${j('#' + id)}+' '+${j(cls)});b.textContent=${j(text)};b.hidden=${!text}})()`);
    await click(cat('info')); await put('btn-community', '.cmy-unread', '3'); await sleep(300); let a = await badge(cat('info')), b = await badge(tab('btn-community'));
    check('社区 3 条未读：大类和页签都写着 3', a.看得见 && a.字 === '3' && b.看得见 && b.字 === '3', { a, b }); t = await hover(cat('info')); check('大类说明里写明有新消息', /有新消息或需要处理/.test(t), t.slice(0, 80)); await shot('角标-社区3条');
    await put('btn-community', '.cmy-unread', '99+'); await sleep(300); check('超过 99 写 99+', (await badge(cat('info'))).字 === '99+'); await put('btn-community', '.cmy-unread', ''); await sleep(300); check('读完就没有数字', (await badge(cat('info'))).字 === '');
    await c.eval(`void(()=>{const b=document.getElementById('btn-rail-accounts');b.classList.add('tkp-rail-running');b.title='Token · 一键配齐进行中 3/8'})()`); await sleep(300); a = await badge('#rail-me'); t = await hover('#rail-me');
    check('Token 后台配置中：头像上有蓝点，说明写进度', a.看得见 && /busy/.test(a.色) && /3\/8/.test(t), { a, t }); await c.eval(`void(()=>{const b=document.getElementById('btn-rail-accounts');b.classList.remove('tkp-rail-running');b.title='Token · 模型来源与用量'})()`);
    // 5) 头像菜单：每项说明、上下键。
    await click('#rail-me'); await sleep(300); for (const [k, w] of [['btn-profile', '等级'], ['btn-rail-accounts', '模型来源'], ['btn-theme', '皮肤'], ['btn-options', '找不到某个开关']]) { t = await hover(`.rail-me-menu [data-key="${k}"]`); check('头像菜单 ' + k + '：有说明', /什么时候用/.test(t) && t.includes(w), t); }
    await press('ArrowDown'); const first = await focused(); await press('ArrowDown'); const second = await focused(); await press('ArrowUp'); check('头像菜单上下键能走', first !== second && await focused() === first, { first, second });
    await press('Escape'); check('Esc 关菜单、焦点回到头像', await focused() === 'rail-me' && !await c.eval(`!!document.querySelector('.rail-me-menu')`));
    // 6) 英文：说明不漏中文（按钮自己的译文由页面翻译，等它一拍）。
    await c.eval(`require('electron').ipcRenderer.invoke('i18n:set-language','en')`); await sleep(1500);
    for (const k of ['chat', 'office', 'info', 'ability']) { t = await hover(cat(k)); check('英文悬停 ' + k + '：有 When to use、不漏中文', /when to use/i.test(t) && !/[\u4e00-\u9fff]/.test(t), t.match(/.{0,20}[\u4e00-\u9fff]+.{0,20}/) || t.slice(0, 120)); }
  } catch (e) { check('走完', false, e.message); }
  finally {
    try { await c?.close(); } catch { /* 已关 */ }
    if (hub) { try { await gracefulQuit(hub); } catch (e) { console.log('收尾：' + e.message); } }
    fs.writeFileSync(path.join(OUT, 'result.json'), j(checks)); try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
    const bad = checks.filter(x => !x.ok).map(x => x.name); console.log(j({ ok: !bad.length, checks: checks.length, bad })); if (bad.length) process.exitCode = 1;
  }
})();
