'use strict';
// 启动收尾还没走完时，从各个入口打开启动中心都要有结果（2026-12-22，393 真机 5 轮里 1 轮「刚就绪点新建没反应」）。
// 做法：重新载入界面，把启动取数（get-dormant-sessions）拖慢几秒，在收尾之前用真实鼠标 / 键盘点入口，收尾之后窗口必须开着。
// 用法：node tests/e2e-20261222-startup-early-entries-cdp.js [--rounds N] [--stall 毫秒]；最后一行是 JSON。不连任何 AI、不带账号。
const fs = require('fs'), os = require('os'), net = require('net'), path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const leftWelink = dir => { try { return fs.readdirSync(dir, { recursive: true }).map(String).filter(p => /\.welink-cli[\\/]credentials\.json$/i.test(p)); } catch (e) { return ['扫描失败 ' + e.message]; } };

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-early-entries-')), home = path.join(root, 'home'), data = path.join(root, 'data');
  for (const d of [home, data, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'empty')]) fs.mkdirSync(d, { recursive: true });
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    AI_HUB_WORKSPACE_ROOT: path.join(root, 'work'), [pathKey]: [path.dirname(process.execPath), system].join(';'), CLAUDE_HUB_WELINK_CLI: path.resolve(__dirname, 'fixtures/welink-cli-standin.js'),
    CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_FORUM_TIMER: '0', CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '' };
  for (const p of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${p}_ROOTS`] = path.join(root, 'empty');
  const stall = Number(arg('--stall', 4000)), rounds = Number(arg('--rounds', 2)), report = { stall, rows: [], failures: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'early-entries', extraEnv: env });
    c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 60000 });
    const ev = e => c.eval(e);
    const until = async (e, what, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { try { if (await ev(e)) return true; } catch { /* 载入中 */ } await sleep(40); } throw new Error('等待超时：' + what); };
    await c.send('Page.enable'); await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`window.__hubEarlyClicks?.ready()`, '首次启动收尾', 60000);
    await c.send('Page.addScriptToEvaluateOnNewDocument', { source: `try{const ipc=require('electron').ipcRenderer,inv=ipc.invoke.bind(ipc);window.__stalled=0;ipc.invoke=(ch,...a)=>ch==='get-dormant-sessions'?(window.__stalled++,new Promise((ok,no)=>setTimeout(()=>inv(ch,...a).then(ok,no),${stall}))):inv(ch,...a)}catch(e){window.__stallError=e.message}` });
    const click = async sel => { const p = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}),r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=document.elementFromPoint(x,y);return h&&(h===e||e.contains(h))?{x,y}:null})()`); if (!p) throw new Error('点不到 ' + sel);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...p }); };
    const ctrlN = async () => { for (const type of ['rawKeyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: 'n', code: 'KeyN', windowsVirtualKeyCode: 78, modifiers: 2 }); };
    const entries = [['主页「新建会话」', () => click('#home-create-session')], ['会话栏「新建会话」', () => click('#btn-new')], ['小箭头', () => click('#btn-new-more')], ['Ctrl+N', ctrlN],
      ['快捷图标', () => click('#sidebar-quick-launch button[data-quick-kind]')]];
    for (let round = 1; round <= rounds; round += 1) for (const [name, act] of entries) {
      const row = { round, name };
      try {
        await c.send('Page.reload'); await sleep(150);
        await until(`typeof selectSession==='function'&&!!window.LaunchCenter&&document.readyState==='complete'&&!window.__hubEarlyClicks.ready()`, '界面脚本挂上、收尾没走完', 20000);
        row.stalled = await ev('window.__stalled'); if (name === '小箭头' && !(await ev(`document.querySelector('#btn-new-more').getBoundingClientRect().width>0`))) { row.skip = '这一版不显示'; report.rows.push(row); continue; }
        await act(); await sleep(300); row.duringBusy = await ev(`!!document.querySelector('[data-early-click]')`); row.duringOpen = await ev(`document.getElementById('new-session-menu').style.display!=='none'`);
        await until(`window.__hubEarlyClicks.ready()`, '收尾', stall + 15000); await sleep(1500);
        // 快捷图标在后台开会话：等它自己走完（露出启动窗口，或建好会话），不能悄悄没了。
        if (name === '快捷图标') { await until(`!document.documentElement.dataset.quickLaunching`, '快捷图标露出窗口或建好会话', 40000); row.sessions = await ev(`require('electron').ipcRenderer.invoke('get-sessions').then(s=>s.length)`); }
        row.outcome = await ev(`window.__hubEarlyClicks.outcome()`); row.open = await ev(`document.getElementById('new-session-menu').style.display!=='none'`);
        if (!row.stalled) report.failures.push(`${name}：拖慢没生效，这一行不算数`); if (!row.open && !row.sessions) report.failures.push(`第 ${round} 轮 ${name}：收尾后启动中心没开着`);
      } catch (e) { row.error = e.message; report.failures.push(`第 ${round} 轮 ${name}：${e.message}`); }
      report.rows.push(row); console.log(JSON.stringify(row));
    }
  } catch (e) { report.failures.push('fatal：' + e.message); }
  finally { try { await c?.close(); } catch { /* 已断 */ } if (hub) report.exit = await gracefulQuit(hub).catch(e => ({ error: e.message })); }
  report.welinkCopies = leftWelink(root); if (report.welinkCopies.length) report.failures.push('测试目录里有 WeLink 登录文件');
  console.log(JSON.stringify(report)); process.exitCode = report.failures.length ? 1 : 0;
}
main().catch(e => { console.error(e); process.exitCode = 1; });
