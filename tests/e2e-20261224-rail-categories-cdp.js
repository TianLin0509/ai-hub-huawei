'use strict';
// 左侧功能栏 6 大类 + 页内页签：真 Hub 真页面，鼠标真点。隔离数据、不登录、WeLink 用替身。
// 逐个大类截图；逐个页签点到并核对当前项；进大类回到上次的页签；切回原来的侧栏再切回来各两次，原顺序不变。
// 用法：node tests/e2e-20261224-rail-categories-cdp.js [--out 目录]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const argv = process.argv.slice(2), j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.resolve(argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : path.join(__dirname, '..', 'artifacts', '20261224-rail-categories'));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
(async () => {
  const root = fs.mkdtempSync(path.join(process.env.HUB_E2E_ROOT || os.tmpdir(), 'rail-cats-')), data = path.join(root, 'data'), work = path.join(root, 'work'), home = path.join(root, 'home');
  for (const d of [OUT, data, work, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(data, 'optional-features.json'), j({ assistant: true, forum: true, attendance: true, rooms: true }));
  const result = { ok: false, checks: [] };
  const check = (name, ok, detail) => { result.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail === undefined ? '' : j(detail)}`); };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'rail-cats', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
      CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'), CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '' } });
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/.test(t.url), { waitMainMs: 60000 });
    await c.send('Runtime.enable'); await c.send('Page.enable');
    const errors = []; c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') errors.push(String(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 300)); } catch { /* 协议自己处理 */ } });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, what, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await c.eval(expr).catch(() => null); if (v) return v; } throw new Error('等待超时：' + what); };
    const click = async sel => {
      const p = await c.eval(`(()=>{const e=document.querySelector(${j(sel)});if(!e)return null;const r=e.getBoundingClientRect();if(!r.width)return null;const x=r.x+r.width/2,y=r.y+r.height/2,t=document.elementFromPoint(x,y);return{x,y,hit:e===t||e.contains(t),over:t&&(t.id||String(t.className))}})()`);
      if (!p) throw new Error('看不见：' + sel);
      if (!p.hit) throw new Error('被挡住：' + sel + '，上面是 ' + p.over);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
    };
    // 会议页会列出这台电脑真实打开的窗口和缩略图：截图里一律遮住。
    await c.eval(`document.head.append(Object.assign(document.createElement('style'),{textContent:'.meeting-source-grid{visibility:hidden!important}'}))`);
    const shot = async name => { const { data: png } = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(png, 'base64')); };
    const state = () => c.eval(`({cats:[...document.querySelectorAll('#rail-cats .rail-cat')].map(n=>({id:n.dataset.key,on:n.classList.contains('on'),dot:n.classList.contains('dot')})),tabs:[...document.querySelectorAll('#cat-tabs .cat-tab')].map(n=>({id:n.dataset.key,name:n.innerText.replace(/\\s+/g,' ').trim(),on:n.classList.contains('on')})),current:document.querySelector('#scene-rail .cw-current')?.id||'',scroll:[document.getElementById('rail-cats').scrollHeight,document.getElementById('rail-cats').clientHeight]})`);
    await until(`document.querySelectorAll('#rail-cats .rail-cat').length>=5&&!document.querySelector('.boot-splash-layer')`, '6 个大类出来', 60000);
    await sleep(3000);
    await c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close())`);
    const first = await state(); result.first = first;
    const baseCats = first.cats.filter(x => x.id !== 'annual-badges');
    check('左栏是 6 个常驻大类（年末季另带独立限定徽章入口）', baseCats.length === 6, first.cats.map(x => x.id));
    const lefts = [], tabsLeft = () => c.eval(`Math.round(document.getElementById('cat-tabs').getBoundingClientRect().left)`);
    for (const cat of first.cats) {
      try {
        await click(`#rail-cats [data-key="${cat.id}"]`);
        await until(`document.querySelector('#rail-cats [data-key="${cat.id}"]').classList.contains('on')`, cat.id + ' 亮起'); await sleep(1500);
        const s = await state(); check(`${cat.id}：点大类能进`, s.cats.find(x => x.id === cat.id).on, { 页签: s.tabs.map(t => t.name), 当前: s.current });
        await shot('大类-' + cat.id);
        const tall = await c.eval(`[document.documentElement.scrollHeight,document.body.scrollHeight,innerHeight]`); check(`${cat.id}：整页没有被撑出窗口`, tall[0] <= tall[2] && tall[1] <= tall[2], tall);
        if (s.tabs.length) lefts.push(await tabsLeft());
        for (const t of s.tabs) {
          await click(`#cat-tabs [data-key="${t.id}"]`); const soon = await tabsLeft(); await sleep(1200);
          lefts.push(soon, await tabsLeft());
          const now = await state();
          check(`${cat.id} → ${t.name}：点到并停在这页`, now.current === t.id && now.tabs.find(x => x.id === t.id)?.on, now.current);
          await shot('页签-' + t.id);
          await click(`#rail-cats [data-key="${cat.id}"]`); await sleep(400); const again = (await state()).current;
          await click('#rail-me'); await sleep(300); const menu = (await state()).current; await click('#rail-me'); await sleep(200);
          check(`${cat.id} → ${t.name}：再点一次大类、点开头像菜单，都还停在这页`, again === t.id && menu === t.id, [again, menu]);
        }
        if (s.tabs.length) {
          await click('#rail-cats [data-key="chat"]'); await sleep(700); await click(`#rail-cats [data-key="${cat.id}"]`); await sleep(1000);
          const back = await state(); check(`${cat.id}：再进来回到上次的页签`, back.current === s.tabs.at(-1).id, back.current);
        }
      } catch (e) { check(`${cat.id}：走完`, false, e.message); await shot('出错-' + cat.id); }
    }
    check('各大类、各页签都从同一个位置开始，切换时不横跳', new Set(lefts).size === 1, [...new Set(lefts)]);
    check('收起来的旧按钮没有露出文字', await c.eval(`[...document.querySelectorAll('#scene-rail .rail-utilities *')].filter(e=>!e.closest('.theme-menu,.options-menu')&&e.children.length===0&&e.textContent.trim()&&getComputedStyle(e).visibility==='visible'&&e.getClientRects().length).length===0`));
    await c.eval(`localStorage.setItem('hub.navigationOrder.hw.v1',${j(j(['btn-company-ppt', 'btn-home']))})`);
    for (let i = 1; i <= 2; i++) {
      await click('#rail-me'); await sleep(300); if (i === 1) await shot('头像菜单');
      const names = await c.eval(`[...document.querySelectorAll('.rail-me-menu button')].map(b=>b.textContent)`); check(`第 ${i} 次：头像菜单各项`, j(names) === j(['个人主页', 'Token', '主题', '设置', '切回原来的侧栏']), names);
      await click('.rail-me-menu button:last-child'); await sleep(600); if (i === 1) await shot('切回原来的侧栏');
      check(`第 ${i} 次：切回后原侧栏在、大类不在`, await c.eval(`document.querySelector('#btn-home').getBoundingClientRect().width>0&&document.querySelector('#rail-cats').getBoundingClientRect().width===0`));
      await c.eval(`document.getElementById('options-rail-groups').click()`); await sleep(500);
      check(`第 ${i} 次：再切到 6 大类`, await c.eval(`document.querySelector('#btn-home').getBoundingClientRect().width===0&&document.querySelector('#rail-cats').getBoundingClientRect().width>0`));
    }
    check('原侧栏的顺序没被改写', await c.eval(`localStorage.getItem('hub.navigationOrder.hw.v1')`) === j(['btn-company-ppt', 'btn-home']));
    await click('#rail-me'); await sleep(300); await click('.rail-me-menu button:nth-last-of-type(3)'); await sleep(500);
    check('头像菜单里的「主题」打得开', await c.eval(`(()=>{const m=document.getElementById('theme-menu'),r=m.getBoundingClientRect();return getComputedStyle(m).visibility==='visible'&&r.width>100&&r.left>=0&&r.top>=0&&r.bottom<=innerHeight})()`)); await shot('主题菜单');
    for (const [w, h] of [[1280, 720], [1440, 720]]) {
      await c.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }); await sleep(500);
      await click('#rail-cats [data-key="ability"]').catch(() => {}); await sleep(800);
      const fit = await c.eval(`(()=>{const box=e=>{const r=e?.getBoundingClientRect();return r&&r.width?[Math.round(r.left),Math.round(r.right)]:null},t=[...document.querySelectorAll('#cat-tabs .cat-tab')].map(box),rest=[...document.querySelectorAll('#app-toolbar > *')].filter(e=>e.id!=='cat-tabs').map(box).filter(Boolean);const right=t.at(-1)[1],left=t[0][0];return{left,right,over:rest.filter(r=>r[0]<right-1&&r[1]>left+1),edge:innerWidth}})()`);
      check(`${w}×${h}：7 个页签不压住工具栏别的东西`, !fit.over.length && fit.right < fit.edge, fit);
      const cut = await c.eval(`[...document.querySelectorAll('#cat-tabs .cat-tab-name')].filter(n=>n.scrollWidth>n.clientWidth).map(n=>n.textContent)`);
      check(`${w}×${h}：页签名字没被截断`, !cut.length, cut);
      const s = await state(); check(`${w}×${h}：左栏不滚动`, s.scroll[0] <= s.scroll[1] + 1, s.scroll); await shot(`尺寸-${w}x${h}`);
    }
    check('页面没有报错', !errors.length, errors.slice(0, 3));
    result.ok = result.checks.every(x => x.ok);
  } catch (e) { result.error = e.stack; console.log('FAIL 没跑完 ' + e.message); }
  finally {
    try { await c?.close(); } catch { /* 已关 */ }
    if (hub) { try { await gracefulQuit(hub); } catch (e) { result.teardownError = e.message; } }
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
    console.log(j({ ok: result.ok, checks: result.checks.length, bad: result.checks.filter(x => !x.ok).map(x => x.name) }));
    if (!result.ok) process.exitCode = 1;
  }
})();
