'use strict';
// 老用户升级后真用新侧栏（#5162）：旧版先开一次留下数据，再用新版开同一份；
// 从「会话」大类各做一次：开群聊、新建会话、开圆桌；然后头像菜单切回原侧栏，再从设置菜单切回 6 大类，三样都还在。
// 隔离数据、替身 CLI、本机假网页，不登录、不连模型。用法：--old-exe <旧版 exe> 或 --old-root <旧版源码> [--new-exe <新版 exe>] [--out 目录]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { revealLaunchControl } = require('./helpers/launch-f1-open');
const { railClick } = require('./helpers/rail-nav');
const fake = require('./fixtures/roundtable-fake-site');
const REPO = path.resolve(__dirname, '..'), j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
// 派单命令里不能带引号：--old-dir / --new-dir 给安装包目录，exe 名自己补。
const arg = n => { const at = k => { const i = process.argv.indexOf(k); return i > 0 ? path.resolve(process.argv[i + 1]) : ''; }; const d = /-exe$/.test(n) && at(n.replace('-exe', '-dir')); return d ? path.join(d, 'AI Hub Community.exe') : at(n); };
const exe = p => ({ executablePath: p, cwd: path.dirname(p) });
const OLD = arg('--old-exe') ? exe(arg('--old-exe')) : arg('--old-root') ? { entryPath: arg('--old-root'), cwd: arg('--old-root') } : null;
const NEW = arg('--new-exe') ? exe(arg('--new-exe')) : {};
if (!OLD) { console.error('要给 --old-exe 或 --old-root'); process.exit(2); }
const OUT = arg('--out') || path.join(REPO, 'artifacts', '20261225-rail-upgrade-use');
const freePort = () => new Promise((ok, no) => { const s = net.createServer(); s.on('error', no); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const rows = [], check = (name, ok, detail) => { rows.push({ name, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok || detail === undefined ? '' : j(detail)}`); };

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const root = fs.mkdtempSync(path.join(process.env.HUB_E2E_ROOT || os.tmpdir(), 'rail-use-')), at = (...p) => path.join(root, ...p), home = at('home'), bin = at('bin'), personal = at('personal');
  for (const d of [at('data'), at('work'), at('scan'), at('empty'), bin, personal, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(at('work', '.aiwork-root'), ''); fs.writeFileSync(at('data', 'optional-features.json'), j({ assistant: false, forum: false }));
  fs.writeFileSync(at('data', 'web-sessions.json'), j({ version: 1, settings: { dockEnabled: false }, items: [] }));
  fs.copyFileSync(path.join(REPO, 'tests/fixtures/fake-claude.ps1'), path.join(bin, 'fake-claude.ps1'));
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-claude.ps1" %*\r\n');
  fs.writeFileSync(path.join(personal, '.credentials.json'), j({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'rail-use', expiresAt: Date.now() + 86400000 } }));
  fs.writeFileSync(path.join(personal, 'settings.json'), j({ model: 'GLM-5.2-WX-Auto' }));
  require('../core/codeagent-model-probe').writeProbed(path.join(personal, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
  const server = http.createServer((q, r) => { r.setHeader('Content-Type', 'text/html; charset=utf-8'); r.end(fake.page(new URL(q.url, 'http://x').searchParams.get('site') || '', ['<p>答</p>'])); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = { AI_HUB_WORKSPACE_ROOT: at('work'), HUB_WEB_SESSIONS_FIXTURE_URL: `http://127.0.0.1:${server.address().port}/`, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    [pathKey]: [bin, path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'),
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal, AI_HUB_CODEAGENT_POOL_SCAN_ROOT: at('scan'), CODEAGENT_POOL_FAKE_LOG: at('fake.jsonl'), AI_HUB_COMPANY_PROXY_MOCK: '1',
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '' };
  for (const p of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${p}_ROOTS`] = at('empty');
  let hub, c, error = '';
  const start = async (which, label) => {
    hub = await launchIsolatedHub({ dataDir: at('data'), port: await freePort(), windowMode: 'hidden', label, ...which, extraEnv: env });
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/.test(t.url), { waitMainMs: 60000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof selectSession==='function'&&!!window.LaunchCenter&&document.readyState==='complete'&&!document.querySelector('.boot-splash-layer')`, label + ' 界面就绪', 90000);
    await sleep(2500); await c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close());1`);
  };
  const stop = async () => { try { await c?.close(); } catch { /* 已关 */ } if (hub) await gracefulQuit(hub).catch(() => {}); hub = c = null; };
  const until = async (expr, what, ms = 30000) => { let last; for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } } throw new Error('等不到：' + what + (last ? '（' + last + '）' : '')); };
  // 真鼠标点中心；被盖住、还在动都不点。
  const click = async sel => {
    const pos = `(()=>{const e=[...document.querySelectorAll(${j(sel)})].find(x=>x.getClientRects().length&&!x.disabled);if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=document.elementFromPoint(x,y);return h&&(h===e||e.contains(h))?{x,y}:null})()`;
    let p = await until(pos, '可点击 ' + sel);
    for (let i = 0; i < 20; i++) { await sleep(80); const q = await c.eval(pos); if (q && Math.abs(q.x - p.x) < 1 && Math.abs(q.y - p.y) < 1) break; p = q || p; }
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
  };
  const shot = async n => { try { const { data } = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, n + '.png'), Buffer.from(data, 'base64')); } catch { /* 隐藏窗口偶尔拍不到，不影响结果 */ } };
  const count = () => c.eval(`ipcRenderer.invoke('get-sessions').then(s=>s.filter(x=>!x.meetingId).length)`);
  const tables = () => c.eval(`ipcRenderer.invoke('web-roundtable:list').then(r=>r.tables.length)`);
  const newRail = () => c.eval(`(()=>{const n=document.getElementById('rail-cats');return !!n&&n.getBoundingClientRect().width>0})()`);
  const part = async (name, fn) => { try { await fn(); } catch (e) { check(name + '：没走完', false, e.message); await shot('失败-' + name); } };
  try {
    await start(OLD, '旧版第一次'); check('旧版没有 6 大类', !(await newRail())); await stop();
    await start(NEW, '升级后'); check('升级后是 6 大类', await newRail());
    await part('开群聊', async () => {
      await railClick(c, click, 'btn-home'); await click('#home-create-group');
      await until(`document.querySelector('.mcm-dialog .mcm-create')`, '建群弹窗'); await click('.mcm-dialog .mcm-create');
      await until(`(()=>{const p=document.querySelector('#meeting-room-panel');return p&&p.offsetParent!==null&&document.querySelector('#mr-input-box')})()`, '群聊打开', 45000);
      check('从新侧栏开群聊', true); await shot('1-群聊');
    });
    await part('新建会话', async () => {
      const before = await count();
      await railClick(c, click, 'btn-home'); await click('#home-create-session');
      for (let i = 1; i <= 3; i++) { await click('.new-session-option[data-kind="claude"]'); if (await until(`document.querySelector('.new-session-option[data-kind="claude"]')?.classList.contains('selected')`, '选中', 3000).catch(() => false)) break; }
      const own = '#new-session-model-cards [data-model-card="own"]';
      if (await until(`!!document.querySelector(${j(own)})`, '模型卡', 20000).catch(() => false)) { await revealLaunchControl(c, own, click); await click(own); }
      await until(`(()=>{const s=document.querySelector('#new-session-submit');return !!s&&!s.disabled&&/^(创建会话|启动)/.test(s.textContent.trim())})()`, '创建按钮');
      await click('#new-session-submit');
      await until(`ipcRenderer.invoke('get-sessions').then(s=>s.filter(x=>!x.meetingId).length>${before})`, '会话已创建', 45000);
      await until(`(()=>{const b=document.querySelector('#terminal-panel .floating-input-box');return !!b&&b.offsetParent!==null})()`, '会话输入框', 45000);
      check('从新侧栏新建会话', true); await shot('2-会话');
    });
    await part('开圆桌', async () => {
      // 一场都没有时，侧栏不显示「AI 网页与圆桌」那一栏（400 也这样）；第一次开走「新建会话 → AI 网页 → 建网页圆桌」。
      const before = await tables(); await railClick(c, click, 'btn-home'); await click('#home-create-session'); await click('[data-launch-intent="web"]');
      const go = '[data-f3-act="rt"]'; await until(`!!document.querySelector(${j(go)})`, '网页圆桌按钮');
      for (const site of ['deepseek', 'gemini']) if (!(await c.eval(`document.querySelector('[data-f3-rt="${site}"]').checked`))) { await click(`label[data-f3-key="rt-${site}"]`); await sleep(400); }
      await click(go);
      await until(`ipcRenderer.invoke('web-roundtable:list').then(r=>r.tables.length>${before})`, '圆桌已建');
      await until(`(()=>{const p=document.getElementById('web-roundtable-panel');return !p.hidden&&!p.querySelector('.wrt-setup')?.getClientRects().length})()`, '停在新圆桌');
      await until(`document.querySelector('.sidebar-web-head')?.getClientRects().length>0`, '侧栏出现「AI 网页与圆桌」');
      check('从新侧栏开圆桌', true); await shot('3-圆桌');
    });
    await part('切换侧栏', async () => {
      const had = [await count(), await tables()];
      await click('#rail-me'); await click('.rail-me-menu [data-key="classic"]'); await sleep(900);
      check('切回原来的侧栏', !(await newRail()) && await c.eval(`document.getElementById('btn-home').getBoundingClientRect().width>0`)); await shot('4-原侧栏');
      await click('#btn-home'); await until(`document.querySelector('#home-create-session')?.getBoundingClientRect().width>0`, '原侧栏进主页');
      await c.eval(`document.getElementById('options-rail-groups').click();1`); await sleep(900);
      check('再切回 6 大类', await newRail() && await c.eval(`document.getElementById('btn-home').getBoundingClientRect().width===0`));
      await railClick(c, click, 'btn-home'); await until(`document.querySelector('#home-create-session')?.getBoundingClientRect().width>0`, '新侧栏进主页');
      check('来回切完，会话和圆桌一个不少', j([await count(), await tables()]) === j(had), had); await shot('5-切回新侧栏');
    });
  } catch (e) { error = e.message; console.log('FAIL 没跑完 ' + error); await shot('失败'); } finally { await stop(); server.close(); }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
  const bad = rows.filter(r => !r.ok).map(r => r.name);
  console.log(j({ ok: !error && !bad.length, checks: rows.length, bad, error }));
  process.exit(error || bad.length ? 1 : 0);
})();
