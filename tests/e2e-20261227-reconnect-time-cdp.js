'use strict';

// #3214 让真实 DSH 会话断开再接回，只有 ACP 子进程是本地替身。
// 第 5、10 秒看用户能读到的输入栏文字，避免只测内部状态而漏掉界面不刷新。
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
    let result = { configOptions: [] };
    if (method === 'initialize') {
      result = { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] };
    } else if (method === 'session/new' || method === 'session/load') {
      result.sessionId = req.params?.sessionId || '00000000-0000-4000-8000-000000000321';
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
    bar, count: sessions.size,
  };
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
    hub = await launchIsolatedHub({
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
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 55000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await until(() => c.eval("typeof sessions!=='undefined' && typeof selectSession==='function'"), 'renderer');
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
    put('slow', 'controlled restart');
    await until(async () => {
      const s = await read();
      return s.phase === 'handing-off' && s.dir === 'structured';
    }, 'handoff', 21000);
    const at = Date.now(), probes = [];
    await until(async () => /交接|重连|重新连接/.test((await read()).bar), 'initial paint', 3500);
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
      end.epoch > start.epoch && !/交接|重连|重新连接|已等待/.test(end.bar));
    check('initial handoff visible', /交接|重连|重新连接/.test(probes[0].bar));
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
