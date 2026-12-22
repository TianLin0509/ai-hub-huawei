'use strict';
// 圆桌临时调试端口真机核对（2026-12-22）：真 Hub + 真浏览器停靠 + 本机假网页，不访问外网、不用任何账号。
// 核三件事：只监听 127.0.0.1；端口每次随机；圆桌关掉后端口停、端口文件清掉（网页留着也不等 10 分钟）。
// 会真的打开浏览器窗口，只在绿区跑。用法：node tests/e2e-20261222-roundtable-dock-port-cdp.js [--out 目录]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const { execFileSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const fake = require('./fixtures/roundtable-fake-site');

const argv = process.argv.slice(2), j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
// 默认每家一个地址，和真实网站一样；--same-origin：两家同地址同标题，最难分清哪页是哪家。
const SAME = argv.includes('--same-origin');
const OUT = path.resolve(argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : path.join(__dirname, '..', 'artifacts', '20261222-roundtable-dock-port'));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const listeners = port => execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'latin1', windowsHide: true }).split(/\r?\n/).concat(
  execFileSync('netstat', ['-ano', '-p', 'TCPv6'], { encoding: 'latin1', windowsHide: true }).split(/\r?\n/))
  .map(l => l.trim().split(/\s+/)).filter(p => /^TCP/i.test(p[0]) && p[1]?.endsWith(':' + port) && /:0$/.test(p[2] || '')).map(p => p[1]);

async function main() {
  const root = fs.mkdtempSync(path.join(process.env.HUB_E2E_ROOT || os.tmpdir(), 'rt-dock-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'workspaces'), profiles = path.join(root, 'profiles');
  for (const d of [OUT, data, work, profiles, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(data, 'optional-features.json'), j({ assistant: false, forum: false }));
  fs.writeFileSync(path.join(data, 'web-sessions.json'), j({ version: 1, settings: { dockEnabled: true }, items: [] }));
  const server = http.createServer((q, r) => { r.setHeader('Content-Type', 'text/html; charset=utf-8'); r.end(fake.page(new URL(q.url, 'http://x').searchParams.get('site') || '', ['<p>好</p>'])); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const extraEnv = { HUB_WEB_SESSIONS_FIXTURE_URL: `http://${SAME ? '127.0.0.1' : '{site}.localhost'}:${server.address().port}/`, HUB_WEB_DOCK_SITES: 'chatgpt,gemini', HUB_WEB_DOCK_PROFILE_ROOT: profiles,
    AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'), CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '' };
  const result = { ok: false, checks: [] };
  const check = (name, ok, detail) => { result.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail === undefined ? '' : j(detail)}`); if (!ok) throw new Error('检查不通过：' + name); };
  const portFiles = () => fs.readdirSync(profiles).flatMap(p => ['HubDockPort', 'DevToolsActivePort'].map(f => path.join(profiles, p, f))).filter(f => fs.existsSync(f));
  const until = async (fn, what, ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) { const v = await fn(); if (v) return v; } throw new Error('等待超时：' + what); };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'background', label: 'rt-dock', extraEnv });
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/.test(t.url), { waitMainMs: 60000 });
    await c.send('Runtime.enable');
    const call = (channel, payload) => c.eval(`require('electron').ipcRenderer.invoke(${j(channel)},${j(payload || {})})`);
    const seen = [];
    for (const keepPages of [true, false]) {
      const made = await call('web-roundtable:create', { sites: ['chatgpt', 'gemini'], captainSite: 'chatgpt' });
      const table = made.tables.find(t => t.id === made.tableId);
      const port = await until(() => { const f = portFiles().find(x => x.endsWith('HubDockPort')); return f && Number(fs.readFileSync(f, 'utf8').trim()); }, '浏览器带临时端口打开', 90000);
      const at = await until(() => { const l = listeners(port); return l.length && l; }, '端口开始监听', 30000);
      check(`第 ${seen.length + 1} 次：只监听本机 127.0.0.1`, at.every(a => a === `127.0.0.1:${port}`), at);
      seen.push(port);
      const members = async () => (await call('web-roundtable:list')).tables.find(t => t.id === table.id)?.memberInfo;
      try { await until(async () => (await members())?.every(m => m.warm === 'ready'), '两家都可以提问', 60000); }
      catch (e) { result.members = (await members())?.map(m => [m.site, m.warm, m.status, m.error]); try { console.log('各家认到的网页', j((await call('web-sessions:list')).items.map(i => [i.site, new URL(i.url).searchParams.get('site')]))); } catch { /* 没有网址 */ } console.log('两家状态', j(result.members)); console.log('预热记录', (hub.log?.() || []).join(' ').match(/\[web-roundtable\] warm.{0,400}/g)?.slice(-4).join(' | ')); throw e; }
      check(`第 ${seen.length} 次：没提问前两家都可以提问`, true);
      if (keepPages) { // 用户打开过，再藏起来：关掉圆桌、网页留着，也要尽快收端口
        await call('web-sessions:show', { id: table.members[0], bounds: { x: 300, y: 100, width: 800, height: 600 } });
        await sleep(1500);
        await call('web-sessions:hide', { slot: 'primary' });
      }
      const closing = Date.now();
      await call('web-roundtable:remove', { tableId: table.id, closeMembers: !keepPages });
      await until(() => !listeners(port).length && !portFiles().length, '端口关闭、端口文件清掉', 90000);
      check(`第 ${seen.length} 次：圆桌关掉后端口停了，端口文件也清了${keepPages ? '（网页留着）' : ''}`, true, { 秒: Math.round((Date.now() - closing) / 1000) });
    }
    check('两次端口不同，是随机分配的', seen[0] !== seen[1] && seen.every(p => p > 1024), seen);
    result.ok = true;
  } catch (e) { result.error = e.stack; console.error(e.message, j({ files: portFiles().map(f => path.basename(f)) })); }
  finally {
    try { await c?.close(); } catch { /* 已关 */ }
    server.close();
    if (hub) { try { await gracefulQuit(hub); } catch (e) { result.ok = false; result.teardownError = e.message; } }
    // 只留事件名、计数和耗时，不留网址。
    try { result.dockLog = fs.readFileSync(path.join(data, 'web-dock', 'dock-log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => /cdp|browser|open|fail|error/i.test(j(e))).slice(-14).map(e => { const { url, title, exe, args, ...rest } = e; return rest; }); console.log('停靠日志', j(result.dockLog).slice(-1300)); } catch (e) { console.log('停靠日志读不到', e.code || e.message); }
    if (portFiles().length) { result.ok = false; result.leftFiles = portFiles().length; }
    fs.writeFileSync(path.join(OUT, '20261222-dock-port.json'), JSON.stringify(result, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
    console.log(j({ ok: result.ok, checks: result.checks.length, error: result.error?.split('\n')[0], teardownError: result.teardownError }));
    if (!result.ok) process.exitCode = 1;
  }
}
main().catch(e => { console.error(e.stack); process.exitCode = 1; });
