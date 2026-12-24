'use strict';
// #2987 / #2941：在每个二级页面上用真实鼠标点「设置」「主题」、切设置分类、按 Esc 关掉浮层，页面都要留在原处；「规则」组展开收起也不换页。
//   node tests/e2e-20261224-page-stays-under-settings-cdp.js [--entry <被测仓根>] [--size 1440x900]
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const ENTRY = path.resolve(arg('entry', path.join(__dirname, '..'))), [W, H] = arg('size', '1440x900').split('x').map(Number), j = JSON.stringify;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const GROUP = '#btn-rail-group-rules', MEMBERS = ['#btn-rules', '#btn-rail-capabilities', '#btn-rail-accounts', '#btn-rail-memo'];

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-page-stay-')), data = path.join(root, 'data'), work = path.join(root, 'work');
  for (const d of [data, work]) fs.mkdirSync(d);
  let hub; const bad = [];
  try {
    hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, dataDir: data, port: await freePort(), windowMode: 'background', label: 'page-stay',
      extraEnv: { AI_HUB_WORKSPACE_ROOT: work, CLAUDE_CONFIG_DIR: path.join(root, 'c'), CODEX_HOME: path.join(root, 'x') } });
    const c = await connectFirstPage(hub, null, { commandTimeoutMs: 30000 });
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    for (let i = 0; i < 150 && !await c.eval("document.readyState==='complete'&&typeof selectSession==='function'").catch(() => false); i++) await sleep(200);
    await sleep(1500);
    await c.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
    const at = expr => c.eval(`(()=>{const e=${expr};if(!e||!e.getClientRects().length)return null;const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    const move = p => c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    const click = async p => { await move(p); for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 }); };
    const need = async sel => { for (let i = 0; i < 6; i++) { const p = await at(`document.querySelector(${j(sel)})`); if (p && p.x > 0) return p; await move({ x: 2, y: H / 2 }); await sleep(400); } throw new Error('看不到 ' + sel); };
    const away = async () => { await move({ x: W * 0.7, y: H * 0.5 }); await sleep(350); };
    const escape = async () => { for (const type of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await sleep(300); };
    // 当前页 = 左栏高亮的入口 + 占了大半个窗口的面板
    const page = () => c.eval(`(()=>{const cur=[...document.querySelectorAll('#scene-rail [aria-current=page]')].map(e=>e.id);const big=[...document.querySelectorAll('body *')].filter(e=>e.id&&/(page|panel|workspace)/i.test(e.id)&&e.getClientRects().length&&e.offsetWidth>${W * 0.45}&&e.offsetHeight>${H * 0.5}).map(e=>e.id);return cur.join()+' / '+big.join()})()`);
    const go = async id => {
      if (MEMBERS.includes(id)) { await move(await need(GROUP)); await sleep(450); let p = await at(`document.querySelector(${j(id)})`); if (!p) { await click(await need(GROUP)); await sleep(300); p = await need(id); } await click(p); }
      else await click(await need(id));
      await sleep(600); await away();
    };
    const pages = [...await c.eval("[...document.querySelectorAll('#scene-rail .rail-navigation .btn-shell-nav')].filter(e=>e.getClientRects().length&&!e.dataset.railGroupTrigger&&!e.closest('.rail-group-menu')&&e.id!=='btn-home').map(e=>'#'+e.id)"), ...MEMBERS];
    // 资源页还有两个子页（记忆、当前会话），各有自己的 Esc 处理
    const steps = pages.flatMap(id => (id === '#btn-rail-capabilities' ? [[id], [id, 'memory'], [id, 'context']] : [[id]]));
    for (const [id, tab] of steps) {
      const label = tab ? id + ' ' + tab : id;
      const openPage = async () => { await go(id); if (tab) { await click(await need(`[data-hw-tab="${tab}"]`)); await sleep(500); await away(); } };
      await openPage();
      const before = await page();
      assert.ok(before.includes(id.slice(1)), id + ' 没打开：' + before);
      const expect = async what => { const now = await page(); if (now !== before) { bad.push(`${label} ${what}后变成 ${now}`); await openPage(); } };
      if (MEMBERS.includes(id)) { await click(await need(GROUP)); await sleep(300); await away(); await expect('点「规则」入口'); }
      await click(await need('#btn-options')); await sleep(450);
      const settingsTab = await at("[...document.querySelectorAll('#config-modal button,#config-modal [role=tab],#config-modal a')].find(e=>e.getClientRects().length&&e.innerText.trim()==='会话与文件')");
      assert.ok(settingsTab, '设置没打开'); await click(settingsTab); await sleep(250);
      await expect('点「设置」'); await escape(); await away(); await expect('按 Esc 关设置');
      await click(await need('#btn-theme')); await sleep(300); await expect('点「主题」'); await escape(); await away(); await expect('按 Esc 关主题');
      // 主题浮层里的「显示参数」：点它、再按 Esc 收起，都不该换页
      await click(await need('#btn-theme')); await sleep(300); await click(await need('#display-preset-switch [data-display-mode=desktop]')); await sleep(200); await click(await need('#card-width-switch button')); await sleep(200); await expect('点主题里的显示预设、卡片宽度'); await click(await need('#btn-display-settings')); await sleep(300); await expect('点「显示参数」');
      await escape(); await away(); await expect('按 Esc 关显示参数');
      if (await at("document.querySelector('#display-preset-settings')") || await at("document.querySelector('#theme-menu')")) { await escape(); await away(); }
    }
    console.log(`PAGE_STAY ${j({ pages: steps.length, bad })}`);
  } finally {
    if (hub) await gracefulQuit(hub).catch(error => console.error(error.message));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
  process.exit(bad.length ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
