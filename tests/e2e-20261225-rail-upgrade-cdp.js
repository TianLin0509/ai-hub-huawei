'use strict';
// 老用户升级到「左侧 6 大类」后的第一次打开（2026-12-25）：先用旧版本真开一次、真排顺序，再用新版本开同一份数据。
// 核对：提示只出一次；切回原来的侧栏重启后仍保持；隐藏和排序过的功能还在；清爽界面不受影响。隔离数据、不登录、隐藏窗口。
// 用法：node tests/e2e-20261225-rail-upgrade-cdp.js --old-root <旧版源码目录> 或 --old-exe <旧版安装包 exe> [--new-exe <新版安装包 exe>] [--out 目录]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
// 派单命令里不能带引号：--old-dir / --new-dir 给安装包目录，exe 名自己补。
const arg = n => { const at = k => { const i = process.argv.indexOf(k); return i > 0 ? path.resolve(process.argv[i + 1]) : ''; }; const d = /-exe$/.test(n) && at(n.replace('-exe', '-dir')); return d ? path.join(d, 'AI Hub Community.exe') : at(n); };
const OLD_ROOT = arg('--old-root') || process.env.HUB_OLD_ROOT || '';
const OLD = arg('--old-exe') ? { executablePath: arg('--old-exe'), cwd: path.dirname(arg('--old-exe')) } : { entryPath: OLD_ROOT, cwd: OLD_ROOT };
const NEW = arg('--new-exe') ? { executablePath: arg('--new-exe'), cwd: path.dirname(arg('--new-exe')) } : {};
if (!arg('--old-exe') && !OLD_ROOT) { console.error('要给 --old-exe 或 --old-root'); process.exit(2); }
const OUT = arg('--out') || path.join(__dirname, '..', 'artifacts', '20261225-rail-upgrade');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((ok, no) => { const s = net.createServer(); s.on('error', no); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const TOLD = '左侧功能归成了 6 类', ORDER = 'hub.navigationOrder.hw.v1', STYLE = 'hub.cardViewStyle.v1';
const rows = []; const check = (name, ok, detail) => { rows.push({ name, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail === undefined ? '' : j(detail)}`); };
// 原来的侧栏上看得见的入口，按位置从上到下。
const RAIL = `[...document.querySelectorAll('#scene-rail button[id^="btn-"]')].map(b=>({id:b.id,r:b.getBoundingClientRect()})).filter(x=>x.r.width>1&&x.r.height>1).sort((a,b)=>a.r.top-b.r.top).map(x=>x.id)`;

async function boot(data, which, label, fn) {
  const root = path.dirname(data), home = path.join(root, 'home');
  for (const d of [data, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'work')]) fs.mkdirSync(d, { recursive: true });
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label, ...which, extraEnv: {
      AI_HUB_WORKSPACE_ROOT: path.join(root, 'work'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0',
      USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
      CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'), CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '' } });
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/.test(t.url), { waitMainMs: 60000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, what, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { const v = await c.eval(expr).catch(() => null); if (v) return v; } throw new Error('等不到：' + what); };
    await until(`document.readyState==='complete'&&!document.querySelector('.boot-splash-layer')&&!!document.getElementById('btn-company-ppt')`, label + ' 主界面', 60000);
    // 提示只留 15 秒：从就绪起一直盯着，数它出现过几次。
    await c.eval(`(()=>{let on=false;window.__told=0;const t=()=>{const now=[...document.body.querySelectorAll('*')].some(e=>!e.children.length&&e.textContent.includes(${j(TOLD)})&&e.getClientRects().length);if(now&&!on)window.__told++;on=now;};t();new MutationObserver(t).observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['class','style','hidden']});return 1})()`);
    await sleep(2500);
    await c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close());1`);
    const api = { c, until, rail: () => c.eval(RAIL), get: k => c.eval(`localStorage.getItem(${j(k)})`), told: async () => { await sleep(7000); return c.eval('window.__told'); },
      cats: () => c.eval(`(()=>{const n=document.getElementById('rail-cats');return !!n&&n.getBoundingClientRect().width>0})()`),
      tabs: async id => { await c.eval(`document.querySelector('#rail-cats [data-key="${id}"]').click();1`); await sleep(1200); return c.eval(`[...document.querySelectorAll('#cat-tabs .cat-tab')].filter(b=>b.getClientRects().length).map(b=>b.dataset.key)`); },
      shot: async n => { try { const { data: p } = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, n + '.png'), Buffer.from(p, 'base64')); } catch { /* 隐藏窗口偶尔不出画面 */ } } };
    return await fn(api);
  } finally {
    try { await c?.close(); } catch { /* 已关 */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const base = fs.mkdtempSync(path.join(process.env.HUB_E2E_ROOT || os.tmpdir(), 'rail-up-'));
  const seed = name => { const d = path.join(base, name, 'data'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'optional-features.json'), j({ assistant: true, rooms: true, attendance: true, forum: false, navHidden: ['forum'] })); return d; };
  const alt = async (c, key, code, vk) => { for (const type of ['rawKeyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: vk, modifiers: 1 }); await sleep(250); };
  const press = async (c, key, code, vk) => { for (const type of ['rawKeyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: vk }); await sleep(300); };
  const classic = async () => {
    const data = seed('classic');
    const old = await boot(data, OLD, '旧版第一次', async h => {
      check('旧版没有 6 大类', !(await h.cats()));
      // 启动时别处会抢焦点，两项之间也可能隔着看不见的入口：每次先对准 PPT，按到它真的排到会议前面为止，最多 8 次。
      const at = () => h.c.eval(`document.getElementById('btn-company-ppt').focus();document.activeElement?.id`);
      const moved = async () => { const r = await h.rail(); return r.indexOf('btn-company-ppt') < r.indexOf('btn-company-meeting'); };
      let n = 0; const trail = [];
      for (; n < 8 && !(await moved()); n++) { const f = await at(); if (!(await h.c.eval(`document.getElementById('scene-rail').classList.contains('rail-editing')`))) await press(h.c, 'F2', 'F2', 113); await at(); await alt(h.c, 'ArrowUp', 'ArrowUp', 38); trail.push([f, await h.c.eval(`document.getElementById('scene-rail').classList.contains('rail-editing')`)]); }
      await at(); await press(h.c, 'Escape', 'Escape', 27); await sleep(600); console.log('旧版排序：按了 ' + n + ' 次 ' + j(trail) + ' 记录 ' + await h.get(ORDER));
      return { order: await h.get(ORDER), rail: await h.rail() };
    });
    const list = JSON.parse(old.order || '[]');
    check('旧版里把 PPT 挪到了会议前面', list.includes('btn-company-ppt') && old.rail.indexOf('btn-company-ppt') < old.rail.indexOf('btn-company-meeting'), old.rail);
    check('旧版里帖子是隐藏的', !old.rail.includes('btn-company-forum'));
    await boot(data, NEW, '升级后第一次', async h => {
      check('升级后是 6 大类', await h.cats());
      check('提示出了一次', (await h.told()) === 1, await h.c.eval('window.__told'));
      await h.shot('01-升级后第一次');
      const office = await h.tabs('office');
      check('办公页签沿用排过的顺序：PPT 在会议前', office.indexOf('btn-company-ppt') >= 0 && office.indexOf('btn-company-ppt') < office.indexOf('btn-company-meeting'), office);
      const info = await h.tabs('info');
      check('隐藏过的帖子仍不出现，考勤还在', !info.includes('btn-company-forum') && info.includes('btn-company-attendance'), info);
    });
    await boot(data, NEW, '升级后第二次', async h => {
      check('第二次打开不再提示', (await h.told()) === 0);
      await h.c.eval(`document.getElementById('rail-me').click();1`); await sleep(400);
      await h.c.eval(`document.querySelector('.rail-me-menu [data-key="classic"]').click();1`); await sleep(900);
      check('切回后和旧版的侧栏一模一样', j(await h.rail()) === j(old.rail) && !(await h.cats()), await h.rail());
      await h.shot('02-切回原来的侧栏');
    });
    await boot(data, NEW, '切回后重启', async h => {
      check('重启后仍是原来的侧栏', !(await h.cats()) && j(await h.rail()) === j(old.rail), await h.rail());
      check('重启后没有提示', (await h.told()) === 0);
      check('原来的顺序记录没被改写', (await h.get(ORDER)) === old.order);
    });
  };
  const clean = async () => {
    const data = seed('clean');
    const setClean = h => h.c.eval(`localStorage.setItem(${j(STYLE)},${j(j({ style: 'clean', by: 'user', reason: 'user', at: 1 }))});1`);
    await boot(data, OLD, '旧版选清爽', setClean);
    const old = await boot(data, OLD, '旧版清爽', async h => ({ clean: await h.c.eval(`document.documentElement.dataset.cardStyle==='clean'`), rail: await h.rail() }));
    check('旧版确实是清爽界面', old.clean, old.rail);
    await boot(data, NEW, '清爽升级后', async h => {
      check('升级后仍是清爽界面', await h.c.eval(`document.documentElement.dataset.cardStyle==='clean'`));
      check('清爽界面不出现 6 大类，入口和旧版一样', !(await h.cats()) && j(await h.rail()) === j(old.rail), await h.rail());
      check('清爽界面没有这条提示', (await h.told()) === 0);
      check('清爽界面顶部没有多出页签', await h.c.eval(`(()=>{const t=document.getElementById('cat-tabs');return !t||!t.getClientRects().length})()`));
      await h.shot('03-清爽升级后');
    });
  };
  let error = '';
  const done = await Promise.allSettled([classic(), clean()]);
  for (const d of done) if (d.status === 'rejected') { error += d.reason.message + '；'; console.log('FAIL 没跑完 ' + d.reason.message); }
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
  const bad = rows.filter(r => !r.ok).map(r => r.name);
  console.log(j({ ok: !error && !bad.length, checks: rows.length, bad, error }));
  if (error || bad.length) process.exitCode = 1;
})();
