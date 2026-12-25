'use strict';
// 内嵌网页刚打开、还在准备就被休眠、关闭，或 Hub 正在退出：Hub 不能崩（退出码 0x80000003）。
// 真 Electron 直接跑 main/web-sessions.js，网页是本机假站，不联网、不登录、不显示窗口。
// 用法：node tests/e2e-20261225-web-close-during-setup.js [--runs 每种方式几个进程，默认 5] [--loops 每个进程开关几次，默认 200]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
if (process.versions.electron && process.env.WEB_CLOSE_CHILD) child(); else parent().catch(e => { console.error(e); process.exit(1); });

function child() {
  const { app, BrowserWindow, WebContentsView, session, crashReporter } = require('electron');
  const { mode, loops, out, data } = JSON.parse(process.env.WEB_CLOSE_CHILD), sleep = ms => new Promise(r => setTimeout(r, ms));
  app.setPath('userData', path.join(data, 'ud')); app.disableHardwareAcceleration(); crashReporter.start({ uploadToServer: false });
  let n = 0, cut = 0; const save = extra => fs.writeFileSync(out, JSON.stringify({ n, cut, ...extra }));
  app.on('window-all-closed', () => {});
  app.whenReady().then(async () => {
    const server = require('node:http').createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end('<title>page</title><textarea></textarea>'); });
    await new Promise(r => server.listen(0, '127.0.0.1', r)); process.env.HUB_WEB_SESSIONS_FIXTURE_URL = `http://127.0.0.1:${server.address().port}/`;
    const win = new BrowserWindow({ show: false, width: 800, height: 600 }), { createWebSessions } = require('../main/web-sessions');
    const logger = { log() {}, info() {}, error() {}, warn() {} };
    // 崩的时机是「调试命令已发出、还没返回」。准备时共发 3 条，每轮等其中一条刚发出就关；数一数关的那一刻是否真的有命令没返回，一次都没碰到就不算通过。
    let page = null, waiting = 0, sent = 0;
    app.on('web-contents-created', (_e, wc) => { page = wc; waiting = sent = 0; const dbg = wc.debugger, send = dbg.sendCommand.bind(dbg);
      dbg.sendCommand = (...a) => { const p = send(...a), back = () => { if (page === wc) waiting--; }; if (page === wc) { waiting++; sent++; } p.then(back, back); return p; }; });
    const make = i => createWebSessions({ dataDir: path.join(data, 'd' + i), getWindow: () => win, WebContentsView, BrowserWindow, session, app, logger });
    let web = make(0);
    for (let i = 1; i <= loops; i++) {
      const s = web.create({ site: 'deepseek' }), id = s.id || s.items[0].id;
      web.setAutomation?.(id, true); void web.pageFor(id).catch(() => {});
      if (i % 4) { for (const end = Date.now() + 1000; sent < i % 4 && Date.now() < end;) await new Promise(r => setImmediate(r)); } else await sleep(i % 16 * 4);
      if (waiting > 0) cut++;
      if (mode === 'quit') { web.dispose(); web = make(i); } else if (mode === 'close') web.close(id); else web.suspend(id);
      n = i; if (i % 5 === 0) save(); await sleep(8);
    }
    await sleep(300); save({ done: true }); app.exit(0);
  }).catch(e => { save({ error: String(e && e.stack || e) }); app.exit(9); });
}

async function parent() {
  const { spawn } = require('node:child_process'), arg = (k, d) => process.argv.includes(k) ? +process.argv[process.argv.indexOf(k) + 1] : d;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'web-close-')), runs = arg('--runs', 5), loops = arg('--loops', 200), bad = [];
  const one = (mode, k) => new Promise(done => {
    const data = path.join(root, mode + k), out = path.join(data, 'out.json'); fs.mkdirSync(data, { recursive: true });
    const env = { ...process.env, CLAUDE_HUB_DATA_DIR: data, WEB_CLOSE_CHILD: JSON.stringify({ mode, loops, out, data }) }; delete env.ELECTRON_RUN_AS_NODE;
    const p = spawn(require('electron'), [__filename], { env, windowsHide: true, stdio: 'ignore' }), t = setTimeout(() => p.kill(), 120000);
    p.on('exit', code => { clearTimeout(t); let r = {}; try { r = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* 一开始就崩，没来得及写 */ }
      const ok = code === 0 && r.done && r.cut > 0; if (!ok) bad.push(mode + k);
      console.log(`${ok ? 'PASS' : 'FAIL'} ${mode} 第 ${k} 个进程：开关 ${r.n || 0}/${loops} 次，关时有命令没返回 ${r.cut || 0} 次，退出码 ${code === null ? '超时' : '0x' + (code >>> 0).toString(16)} ${r.error || ''}`); done(); });
  });
  try { for (const mode of ['suspend', 'close', 'quit']) for (let k = 1; k <= runs; k += 2) await Promise.all([k, k + 1].filter(x => x <= runs).map(x => one(mode, x))); }
  finally { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ } }
  console.log(JSON.stringify({ ok: !bad.length, 进程: runs * 3, 没走完: bad.length, bad })); process.exitCode = bad.length ? 1 : 0;
}
