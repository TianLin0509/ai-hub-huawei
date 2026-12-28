'use strict';

// #3214 在隔离的 HUB-H 中让 DSH 会话断开再接回。卡片服务和终端都使用本地替身。
// 第 5、10 秒看用户能读到的输入栏文字，避免只测内部状态而漏掉界面不刷新。
// --quit-during、--quit-failed 分别在交接中、接回失败后退出应用，重启后必须仍能打开原卡片。
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const j = JSON.stringify;
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer().on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function until(fn, what, ms = 35000) {
  const end = Date.now() + ms;
  do {
    if (await fn()) return;
    await wait(155);
  } while (Date.now() < end);
  throw Error('timeout ' + what);
}

// 这段函数单独写入假用户目录，由适配器像启动 DSH 一样启动。
function fixture(root) {
  const fs = require('node:fs');
  const pathOf = n => require('node:path').join(root, n);
  const trace = msg => fs.appendFileSync(pathOf('trace.txt'), msg + '\n');
  if (process.env.AI_HUB_DSH_EVENT_LOG && fs.existsSync(pathOf('terminal-fault'))) {
    // 终端在画出输入框前退出。卡片服务始终能用，排除网络故障、进程抢占等干扰。
    exports.runCli = () => new Promise(() => {
      trace('terminal-start');
      setTimeout(() => { trace('terminal-exit'); process.exit(19); }, 9200);
    });
    return;
  }
  const slow = fs.existsSync(pathOf('slow'));
  trace(slow ? 'open-again' : 'open-initial');
  if (!slow) {
    const timer = setInterval(() => {
      if (fs.existsSync(pathOf('slow'))) {
        trace('controlled-exit');
        process.exit(19);
      }
    }, 110);
    timer.unref();
  }
  process.stdin.once('end', () => process.exit(0));
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const req = JSON.parse(line);
    if (req.id == null || !req.method) return;
    const method = req.method;
    trace(method);
    if (method === 'session/load' && fs.existsSync(pathOf('reject-load')) && !fs.existsSync(pathOf('reopen'))) {
      trace('load-rejected');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'restore unavailable' } }) + '\n');
      return;
    }
    let result = { configOptions: [] };
    if (method === 'initialize') {
      result = { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] };
    } else if (method === 'session/new' || method === 'session/load') {
      result.sessionId = req.params?.sessionId || '00000000-0000-4000-8000-000000000321';
      if (method === 'session/load') trace(req.params?.sessionId === '00000000-0000-4000-8000-000000000321'
        ? 'original-thread' : 'other-thread');
    } else if (method === 'session/prompt') {
      result = { stopReason: 'end_turn' };
    }
    const deliver = () => process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n', () => trace('ok-' + method)
    );
    if (method === 'initialize' && slow) setTimeout(deliver, 15300);
    else deliver();
  });
}

function readScreen(sid) {
  const s = sessions.get(sid), ch = channelUi.store.get(sid);
  const bar = [...document.querySelectorAll('.composer-status-text')]
    .filter(e => e.getClientRects().length)
    .map(e => e.textContent.trim().slice(0, 90)).join(' ');
  return {
    hidden: document.hidden, current: activeSessionId === sid, kind: s?.kind,
    phase: ch?.phase, channel: ch?.channel, dir: ch?.handoffTo, epoch: ch?.epoch,
    bar, count: sessions.size, status: s?.status, view: currentView,
  };
}

// 2026-12-29：切换失败时界面上到底给用户看了什么（弹窗文字、状态行按钮、侧栏）。--shots=<目录> 时另存截图。
async function uiSeen(c, name) {
  const dir = (process.argv.find(a => a.startsWith('--shots=')) || '').slice(8);
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    const shot = await c.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(dir, name + '.png'), Buffer.from(shot.data, 'base64'));
  }
  return c.eval(`({ toasts: window.__seenToasts || [], action: [...document.querySelectorAll('.composer-status-action')]
    .filter(e => e.getClientRects().length).map(e => e.textContent.trim()), body: /交接/.test(document.body.innerText) })`);
}
const watchToasts = c => c.eval(`(() => { window.__seenToasts = []; new MutationObserver(list => { for (const m of list) for (const n of m.addedNodes)
  if (n.nodeType === 1 && /toast/i.test(n.className + ' ' + (n.parentElement?.className || ''))) window.__seenToasts.push(n.textContent.trim().slice(0, 160)); })
  .observe(document.body, { childList: true, subtree: true }); return true; })()`);

async function openTerminal(c, events) {
  const point = await c.eval(`(() => {
    const el = document.getElementById('btn-backstage'), r = el?.getBoundingClientRect();
    if (!r || !r.width || !r.height) return null;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  })()`);
  if (!point) throw Error('后台不可点击');
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await c.send('Input.dispatchMouseEvent', { type, ...point, button: type === 'mouseMoved' ? 'none' : 'left',
      clickCount: type === 'mouseMoved' ? 0 : 1 });
  }
  await until(() => events().includes('terminal-start'), 'terminal did not start', 26000);
}

// 真实入口「后台」→ 终端准备期间异常退出 → 回到原卡片。用 --terminal-exit 单独运行。
async function checkTerminalExit(c, sid, read, events, start) {
  await watchToasts(c);
  await openTerminal(c, events);
  await wait(7520);
  const busy = await read();
  console.log('OBS terminal', j(busy));
  await until(() => events().includes('terminal-exit'), 'terminal did not exit', 8000);
  const main = () => c.eval("ipcRenderer.invoke('channel:get-state',{sessionId:" + j(sid) + "})");
  await until(async () => {
    const s = await read();
    return s.status === 'dormant' || s.phase === 'failed' ||
      (s.phase === 'active' && s.channel === 'structured' && events().includes('ok-session/load'));
  }, 'rollback after early exit', 32000);
  await wait(1550);
  const end = await read(), state = await main(), trace = events(), ui = await uiSeen(c, 'terminal-exit');
  console.log('OBS ui', j(ui));
  console.log('OBS result', j(end), 'main', state?.phase || 'missing', state?.channel || '-');
  function check(name, ok) { console.log(ok ? 'PASS' : 'FAIL', name); if (!ok) process.exitCode = 1; }
  check('no popup, no jargon, one plain line', ui.toasts.length === 0 && !ui.body && /后台这次没打开/.test(end.bar));
  check('elapsed readable', busy.phase === 'handing-off' && /已等待\s*\d+\s*秒/.test(busy.bar) && !/约\s*6\s*秒/.test(busy.bar));
  check('main and renderer agree', state?.phase === 'active' && state.channel === 'structured' &&
    end.channel === state.channel && end.phase === state.phase && end.epoch === state.epoch && end.status !== 'dormant');
  check('original session recovered', end.current && end.view === 'card' && end.count === start.count && trace.includes('original-thread') &&
    trace.includes('ok-session/load') && !trace.includes('other-thread') && !/正在切换|已等待/.test(end.bar));
  check('no unexpected prompt or new session', trace.filter(x => x === 'session/new').length === 1 && !trace.includes('session/prompt'));
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnect-3214-'));
  const put = (rel, data) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  };
  const events = () => {
    try { return fs.readFileSync(path.join(root, 'trace.txt'), 'utf8').trim().split('\n'); }
    catch { return []; }
  };
  let hub, c, read;
  try {
    const [home, data, cwd, tmp] = ['home', 'hub', 'workspaces/issue3214', 'tmp'].map(s => path.join(root, s));
    const roaming = path.join(home, 'AppData/Roaming'), local = path.join(home, 'AppData/Local');
    for (const dir of [home, data, cwd, tmp, local, roaming, path.join(home, '.claude')]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const modules = 'home/AppData/Roaming/npm/node_modules/', dsh = modules + '@deepseek-ai/dsh/';
    const entry = put(dsh + 'lib/bin.js', '(' + fixture.toString() + ')(' + j(root) + ')');
    put(dsh + 'package.json', j({ version: '0.20.1' }));
    put(modules + '@deepseek-harness-tui/dsh-tui/package.json', j({
      version: '0.20.1', peerDependencies: { '@deepseek-ai/dsh': '0.20.1' },
    }));
    const key = 'local-3214-no-network', model = 'deepseek-v4.1-flash';
    const url = 'http://127.0.0.1:' + await freePort() + '/v1';
    put('home/.continue/config.json', j({ models: [{ title: '本地', provider: 'openai', apiBase: url, apiKey: key, model }] }));
    put('hub/config.json', j({ acp: {
      nodePath: process.execPath, providers: { 'deepseek-acp': { entryPath: entry, model } },
      companyApi: { baseURL: url, apiKey: key, model },
    } }));
    const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
    const envPath = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'Path';
    const repo = path.resolve(__dirname, '..');
    const launch = async () => launchIsolatedHub({
      entryPath: repo, cwd: repo, dataDir: data, port: await freePort(), windowMode: 'hidden', label: '3214',
      extraEnv: {
        HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local,
        CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.dirname(cwd),
        HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
        CODEX_HOME: path.join(home, '.codex'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(home, 'ca'),
        [envPath]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell/v1.0')].join(path.delimiter),
        TEMP: tmp, TMP: tmp, AI_HUB_CLI_TOOLS_DIR: path.join(home, 'tools'),
        AI_HUB_CODEAGENT_SERVE: '0', AI_HUB_ONBOARDING: '0', AI_HUB_FIRST_RUN_PREP: '0',
        CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', ANTHROPIC_API_KEY: '',
        ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
      },
    });
    async function openApp() {
      hub = await launch();
      c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 55000 });
      await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await c.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      await until(() => c.eval("typeof sessions!=='undefined' && typeof selectSession==='function'"), 'renderer');
    }
    await openApp();
    const create = { kind: 'deepseek-acp', opts: { cwd, model, channelPrimary: 'structured' } };
    const sid = await c.eval("ipcRenderer.invoke('create-session'," + j(create) + ").then(r => r.id)");
    if (!sid) throw Error('create-session');
    await until(() => c.eval('sessions.has(' + j(sid) + ')'), 'registered DSH');
    await c.eval('selectSession(' + j(sid) + ');true');
    read = () => c.eval('(' + readScreen.toString() + ')(' + j(sid) + ')');
    await until(() => events().includes('ok-session/new'), 'first process ready', 21000);
    await until(async () => {
      const s = await read();
      return !s.hidden && s.current && s.channel === 'structured' && s.phase === 'active' && /已就绪/.test(s.bar);
    }, 'first paint');
    const start = await read();
    const failLoad = process.argv.includes('--quit-failed');
    if (failLoad || process.argv.includes('--quit-during')) {
      put('terminal-fault', 'exit before ready');
      if (failLoad) put('reject-load', 'reject until restart');
      await wait(5000);
      await watchToasts(c);
      await openTerminal(c, events);
      if (failLoad) await until(async () => (await read()).phase === 'failed' && events().includes('load-rejected'), 'rollback failed', 52000);
      await wait(failLoad ? 1200 : 1850);
      const before = await read();
      console.log('OBS before', j(before));
      if (failLoad) {
        const ui = await uiSeen(c, 'both-failed');
        console.log('OBS ui', j(ui));
        if (ui.toasts.length || ui.body || !/需要到后台继续/.test(before.bar) || !ui.action.includes('打开后台')) throw Error('failed state must point to the terminal without a popup');
        console.log('PASS points to the terminal, no popup');
      }
      if (before.phase !== (failLoad ? 'failed' : 'handing-off') || !before.current ||
          before.count !== start.count || events().includes('terminal-exit') !== failLoad) throw Error('wrong case before quit');
      const quitAt = Date.now(), first = hub;
      c.close(); c = null; hub = null;
      await gracefulQuit(first);
      console.log('PASS shutdown', Date.now() - quitAt);
      const saved = JSON.parse(fs.readFileSync(path.join(data, 'sessions', sid + '.json'), 'utf8'));
      if (saved.hubId !== sid || saved.acpSid !== '00000000-0000-4000-8000-000000000321') throw Error('original thread not persisted');
      console.log('PASS saved original ids');
      const seen = events().length;
      put('reopen', 'restore available');
      await openApp();
      await until(() => c.eval('sessions.has(' + j(sid) + ')'), 'original card after restart');
      await c.eval('selectSession(' + j(sid) + ');true');
      await until(async () => {
        const s = await read();
        return s.current && s.view === 'card' && s.count === start.count && s.status !== 'dormant' &&
          s.phase === 'active' && s.channel === 'structured' && /已就绪/.test(s.bar);
      }, 'original card ready after restart', 38000);
      console.log('OBS after', j(await read()));
      const trace = events(), after = trace.slice(seen);
      if (!after.includes('original-thread') || !after.includes('ok-session/load') || trace.includes('other-thread') ||
          trace.filter(x => x === 'session/new').length !== 1 || trace.includes('session/prompt')) throw Error('wrong thread or unexpected prompt');
      console.log('PASS original card ready');
      console.log('PASS no unexpected prompt or new session');
      return;
    }
    if (process.argv.includes('--terminal-exit')) {
      put('terminal-fault', 'exit before ready');
      await checkTerminalExit(c, sid, read, events, start);
      return;
    }
    put('slow', 'controlled restart');
    await until(async () => {
      const s = await read();
      return s.phase === 'handing-off' && s.dir === 'structured';
    }, 'handoff', 21000);
    const at = Date.now(), probes = [];
    await until(async () => /切换|重连|重新连接/.test((await read()).bar), 'initial paint', 3500);
    for (const sec of [0, 5, 10]) {
      await wait(Math.max(0, at + sec * 1000 - Date.now()));
      const snapshot = await read();
      console.log('OBS', sec, snapshot.bar);
      probes.push(snapshot);
    }
    await until(async () => {
      const s = await read();
      return s.phase === 'active' && s.channel === 'structured' && events().includes('ok-session/load');
    }, 'recovered', 34000);
    await until(async () => /已就绪/.test((await read()).bar), 'final paint', 3500);
    const end = await read();
    const check = (what, ok) => {
      console.log(ok ? 'PASS' : 'FAIL', what);
      if (!ok) process.exitCode = 1;
    };
    check('reconnected to original session', end.current && end.count === start.count && end.kind === start.kind &&
      end.epoch > start.epoch && !/切换|重连|重新连接|已等待/.test(end.bar));
    check('initial handoff visible', /切换|重连|重新连接/.test(probes[0].bar));
    for (const [i, sec] of [[1, 5], [2, 10]]) {
      const { current, phase, dir, bar } = probes[i];
      const n = /已等待\s*(\d+)\s*秒/.exec(bar);
      check('elapsed during reconnect ' + sec, current && phase === 'handing-off' && dir === 'structured' &&
        /正在自动重连/.test(bar) && !!n && Math.abs(+n[1] - sec) <= 2 && !/约\s*1\s*秒|请重新连接/.test(bar));
    }
  } catch (e) {
    if (read) { try { console.log('OBS last', j(await read())); } catch {} }
    throw e;
  } finally {
    console.log('OBS sequence', events().slice(0, 26).join('|'));
    c?.close?.();
    if (hub) await gracefulQuit(hub);
    if (path.dirname(root) === os.tmpdir() && path.basename(root).startsWith('reconnect-3214-')) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
    }
  }
}

main().catch(e => {
  console.error('FAIL', e.message?.replace(/[A-Z]:\\\S+/ig, '[path]').slice(0, 175));
  process.exitCode = 1;
});
