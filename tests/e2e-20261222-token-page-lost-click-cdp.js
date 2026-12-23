'use strict';
// 做法：真实鼠标按下子页签 → 触发页面平时就会收到的「号池有变化」通知，等它重画 → 松开，看有没有切过去；对照组不触发通知。
// 用法：node tests/e2e-20261222-token-page-lost-click-cdp.js [--rounds N]；最后一行是 JSON。不连任何 AI、不带账号。
const fs = require('fs'), os = require('os'), net = require('net'), path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const leftWelink = dir => { try { return fs.readdirSync(dir, { recursive: true }).map(String).filter(p => /\.welink-cli[\\/]credentials\.json$/i.test(p)); } catch (e) { return ['扫描失败 ' + e.message]; } };

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-token-click-')), home = path.join(root, 'home'), data = path.join(root, 'data');
  for (const d of [home, data, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'empty')]) fs.mkdirSync(d, { recursive: true });
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    AI_HUB_WORKSPACE_ROOT: path.join(root, 'work'), [pathKey]: [path.dirname(process.execPath), system].join(';'), CLAUDE_HUB_WELINK_CLI: path.resolve(__dirname, 'fixtures/welink-cli-standin.js'),
    CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_FORUM_TIMER: '0', CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '' };
  for (const p of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${p}_ROOTS`] = path.join(root, 'empty');
  const rounds = Number(arg('--rounds', 3)), report = { rows: [], failures: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'token-click', extraEnv: env });
    c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 60000 });
    const ev = e => c.eval(e);
    const until = async (e, what, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { try { if (await ev(e)) return true; } catch { /* 载入中 */ } await sleep(40); } throw new Error('等待超时：' + what); };
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`window.__hubEarlyClicks?.ready()`, '启动收尾', 60000);
    await ev(`window.__hubTokenOpen('overview').then(()=>true)`); await sleep(2500);
    const mouse = (type, p) => c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...p });
    const now = () => ev(`document.querySelector('#codeagent-accounts-page .caa-main').dataset.tkView`);
    for (let round = 1; round <= rounds; round += 1) for (const push of [false, true]) for (const view of ['codeagent', 'dept', 'free', 'usage', 'overview']) {
      const row = { round, push, view };
      try {
        const sel = `#codeagent-accounts-page [data-tk-navwrap] [data-tk="nav"][data-v="${view}"]`;
        const p = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=document.elementFromPoint(x,y);window.__tkPressed=e;return h&&(h===e||e.contains(h))?{x,y}:null})()`);
        if (!p) throw new Error('点不到 ' + sel);
        await mouse('mousePressed', p);
        if (push) await ev(`(require('electron').ipcRenderer.emit('codeagent-pool:changed',{}),true)`);
        await sleep(90); // 人按一下鼠标大约 80～100 毫秒
        row.replaced = await ev(`!window.__tkPressed.isConnected`);
        await mouse('mouseReleased', p); await sleep(700);
        row.now = await now(); row.ok = row.now === view;
        if (!row.ok) { report.failures.push(`第 ${round} 轮 ${push ? '刷新中' : '对照'} 点「${view}」：停在 ${row.now}`); await ev(`window.__hubTokenOpen('${view}').then(()=>true)`); await sleep(500); }
      } catch (e) { row.error = e.message; report.failures.push(`第 ${round} 轮 ${view}：${e.message}`); }
      report.rows.push(row); console.log(JSON.stringify(row));
    }
  } catch (e) { report.failures.push('fatal：' + e.message); }
  finally { try { await c?.close(); } catch { /* 已断 */ } if (hub) report.exit = await gracefulQuit(hub).catch(e => ({ error: e.message })); }
  report.welinkCopies = leftWelink(root); if (report.welinkCopies.length) report.failures.push('测试目录里有 WeLink 登录文件');
  console.log(JSON.stringify(report)); process.exitCode = report.failures.length ? 1 : 0;
}
main().catch(e => { console.error(e); process.exitCode = 1; });
