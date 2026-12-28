'use strict';

// 专项只读实测。仅在公司测试机显式指定 --company-read-only 时运行。
// 用仓库启动器拉起隔离 Electron。只把持久分区改成内存分区，不注入个人登录资料。
// 命令由测试进程内交给普通会话的真实分发方法，网页和检索结果不写入验收输出。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const direct = process.argv.includes('--company-read-only') && process.platform === 'win32';
const child = !!process.versions.electron;
const quiet = { log() {}, info() {}, warn() {}, error() {} };
const stat = { stage: 'boot', commands: 0, windows: 0, pages: [], policy: false };
const token = v => typeof v === 'string' && /^[a-z0-9-]{1,40}$/.test(v) ? v : '';

function memoryOnly(el) {
  const name = p => {
    assert(typeof p === 'string' && p.length > 0);
    return p.replace(/^persist:/, 'temporary-');
  };
  const fromPartition = p => {
    const partition = el.session.fromPartition(name(p), { cache: false });
    assert(!partition.isPersistent());
    return partition;
  };
  function BrowserWindow(opts) {
    assert.equal(opts.show, false);
    const prefs = opts.webPreferences;
    assert(prefs.sandbox && prefs.contextIsolation && !prefs.nodeIntegration);
    const win = new el.BrowserWindow({ ...opts, webPreferences: { ...prefs, partition: name(prefs.partition) } });
    assert(!win.isVisible() && !win.webContents.session.isPersistent());
    stat.windows++;
    return win;
  }
  return { app: el.app, BaseWindow: el.BaseWindow, BrowserWindow, session: { fromPartition } };
}

async function examine(el, dataDir) {
  const { createW3LoginCenter } = require('../main/w3-login-center');
  const { runInEdge } = require('../main/company-edge-capture');
  const { createHubCliService } = require('../core/hub-cli/service');
  const { createToolInvoker } = require('../core/hub-tools-mcp/on-demand');
  const { W3Reader } = require('../core/w3-reader/service');
  const { checkUrl } = require('../core/w3-reader/policy');
  const { main } = require('../scripts/hub');
  const domain = require('../core/company-domain').knownDomain(dataDir).domain;
  const portal = require('../core/company-w3/service').portalUrl(domain);
  const ms3 = 'https://3ms.' + domain + '/';
  assert(checkUrl(portal, domain).ok && checkUrl(ms3, domain).ok);
  const center = createW3LoginCenter({ dataDir, logger: quiet, useAccount: false, safeStorage: null,
    portalUrl: () => portal, keepaliveMs: 0, builtinElectron: memoryOnly(el), codeAgentAuth: async () => '',
    legacyEdgeReader: async () => [], env: { ...process.env, AI_HUB_W3_CODEAGENT_SSO: '0', AI_HUB_W3_BROWSER_LOGIN: '0' } });
  const service = new W3Reader({ dataDir, center: () => center, domain: () => domain, weclaw: null, weclawCli: false,
    logger: quiet, runInEdge: opts => opts.page ? runInEdge({ ...opts, logger: quiet, copyLoginState: false })
      : Promise.resolve({ ok: false, error: '本测试只用内置浏览器' }) });
  const sid = 'unit-local-ordinary';
  const cli = createHubCliService({ dataDir, logger: quiet,
    deps: { getSession: id => id === sid ? { id, kind: 'codeagent', status: 'running' } : null,
      hubTool: createToolInvoker({ w3: () => service }) } });
  async function call(argv, input = '') {
    let response, count = 0;
    await main(['w3', ...argv], { env: {}, stdin: Readable.from([Buffer.from(input)]),
      out: s => { response = JSON.parse(s); }, err: () => assert.fail('命令异常'),
      post: ({ action, args }) => {
        assert.equal(action, 'hub-tool');
        assert(['w3_read_page', 'w3_search'].includes(args.tool));
        count++;
        return cli.invoke(sid, action, args);
      } });
    assert(count === 1 && typeof response?.ok === 'boolean');
    stat.commands++;
    return response;
  }
  async function read(site, url, offset = 0) {
    stat.stage = site;
    const r = await call(['read', '-', '--max-chars', '600', '--offset', String(offset)], url + '\r\n');
    stat.pages.push({ site, ok: !!r.ok, code: token(r.code), via: token(r.via), offset: r.offset || 0,
      size: r.totalChars || 0, returned: r.text?.length || 0, ms: r.tookMs || 0 });
    return r;
  }
  try {
    stat.stage = 'policy';
    const rejected = await call(['read', 'https://outside.invalid/']);
    stat.policy = !rejected.ok && rejected.code === 'not-company' && !rejected.text;
    assert(stat.policy && stat.windows === 0);
    stat.stage = 'check';
    const started = Date.now();
    const session = await center.check({ reason: 'user' });
    stat.login = { state: token(session.state), reason: token(session.reason), xgate: token(session.xgate), ms: Date.now() - started };
    if (session.state !== 'ok') return;
    stat.stage = 'search';
    const hits = await call(['search', '免密登录', '--scope', '3ms', '--limit', '5']);
    stat.search = { ok: hits.ok, code: token(hits.code), n: hits.items?.length || 0, ms: hits.tookMs || 0 };
    const item = hits.items?.find(x => x.url && checkUrl(x.url, domain).ok && new URL(x.url).origin + '/' === ms3);
    if (item) {
      const article = await read('article', item.url);
      stat.titleMatch = !!(article.ok && article.title && item.title &&
        (article.title.includes(item.title) || item.title.includes(article.title)));
      stat.topic = /免密|单点登录|xgate/i.test([article.title, article.text].join(' '));
    }
    const first = await read('portal', portal);
    if (first.ok && first.nextOffset) await read('next', portal, first.nextOffset);
    const root = await read('homepage', ms3);
    stat.homeRead = !!(root.ok && root.totalChars > 100 && root.text);
    stat.homeGuided = !root.ok && root.code === 'need-login' && !!root.needsLogin && !root.text &&
      /3MS 首页/.test(root.message) && /w3_search.*3ms/.test(root.message);
    stat.stage = 'done';
    stat.searchAndRead = !!(stat.search.ok && stat.titleMatch && stat.topic &&
      ['portal', 'next', 'article'].every(site => stat.pages.some(r => r.site === site && r.ok &&
        r.size > 100 && r.returned > 0 && r.via === 'center' && (site !== 'next' || r.offset === 600))));
    stat.contract = !!(stat.searchAndRead && (stat.homeRead || stat.homeGuided) && stat.policy &&
      stat.commands === 6 && stat.windows > 0);
  } finally {
    cli.stop();
    await center.stop();
    stat.noCookieFile = !fs.existsSync(path.join(dataDir, 'w3-login', 'sso-cookies.enc'));
    assert(stat.noCookieFile);
  }
}

async function application(el) {
  const { app } = el;
  app.on('window-all-closed', () => {});
  if (!direct || !process.argv.includes('--isolated-web-check') || process.env.CLAUDE_HUB_E2E_WINDOW_MODE !== 'hidden') {
    app.exit(2); return;
  }
  const dataDir = process.env.CLAUDE_HUB_DATA_DIR;
  assert(path.basename(dataDir) === 'data' && path.basename(path.dirname(dataDir)).startsWith('hubsess-builtin-'));
  assert(path.resolve(app.getPath('userData')) === path.join(dataDir, 'electron-userdata'));
  const ack = path.join(dataDir, 'checked');
  const data = path.join(dataDir, 'counts.json');
  await app.whenReady();
  const end = Date.now() + 125000;
  while (!fs.existsSync(ack) && Date.now() < end) await sleep(150);
  assert(fs.existsSync(ack));
  try { await examine(el, dataDir); }
  catch (error) { stat.problem = token(String(error?.code || '').toLowerCase().replaceAll('_', '-')) || 'runtime'; }
  fs.writeFileSync(data, JSON.stringify(stat), { flag: 'wx' });
  app.exit(0);
}

async function launch() {
  assert(direct);
  const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
  const srv = net.createServer();
  await new Promise((resolve, reject) => srv.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  await new Promise(resolve => srv.close(resolve));
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'hubsess-builtin-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  let hub, proof;
  try {
    stat.stage = 'launcher';
    hub = await launchIsolatedHub({ dataDir, port, entryPath: __filename, cwd: path.resolve(__dirname, '..'),
      label: 'intranet-builtin', windowMode: 'hidden', extraArgs: ['--company-read-only', '--isolated-web-check'] });
    assert(hub.identityVerified && hub.isAlive());
    await hub.snapshot();
    fs.writeFileSync(path.join(dataDir, 'checked'), '', { flag: 'wx' });
    stat.stage = 'running';
    const end = Date.now() + 440000;
    while (hub.isAlive() && Date.now() < end) await sleep(500);
    assert(!hub.isAlive() && hub.exitCode() === 0);
    proof = JSON.parse(fs.readFileSync(path.join(dataDir, 'counts.json'), 'utf8'));
    stat.stage = 'checked';
  } finally {
    try {
      if (hub?.isAlive()) await gracefulQuit(hub);
      else if (hub) await hub.reap();
    } finally {
      if ((!hub || !hub.isAlive()) && fs.realpathSync(root) === root && path.dirname(root) === tmp &&
          path.basename(root).startsWith('hubsess-builtin-')) fs.rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 220 });
      stat.cleared = !fs.existsSync(root);
    }
  }
  console.log(JSON.stringify({ ...proof, cleared: stat.cleared }));
  if (!proof?.contract || !proof.noCookieFile || proof.problem || !stat.cleared) process.exitCode = 1;
}

if (child) application(require('electron')).catch(() => require('electron').app.exit(2));
else launch().catch(() => { console.log(JSON.stringify({ stage: stat.stage, cleared: stat.cleared, failed: true })); process.exitCode = 2; });
