'use strict';
// 2026-12-09：已暂存待重启时又发了新版——真实链路：隔离 Hub（隐藏窗口）+ 本机更新源 + 临时安装目录。
// 当前运行 N（对应现场 280）→ 后台静默下好 N+2（282）→ 更新源发布 N+5（285）→ 用户点「检查更新」
// → 后台直接下 N+5、校验后替换暂存，更新窗显示「已准备好最新版」→ 真实退出 Hub → 替换脚本一次换成 N+5。
// 用法：node tests/e2e-20261209-staged-upgrade-cdp.js [截图目录]
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { packPayload } = require('../core/app-update/payload');

const REPO = path.resolve(__dirname, '..');
const SHOTS = process.argv[2] || null;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const check = (results, name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' · ' + detail : ''}`); };

(async () => {
  const current = JSON.parse(fs.readFileSync(path.join(REPO, 'community-edition.json'), 'utf8')).version;
  const [x, y, z] = current.split('.').map(Number);
  const v1 = `${x}.${y}.${z + 2}`, v2 = `${x}.${y}.${z + 5}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-staged-upgrade-'));
  const data = path.join(root, 'data'), resources = path.join(root, 'install', 'resources');
  for (const d of [data, resources, path.join(root, 'work')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(root, 'work', '.aiwork-root'), '');
  fs.writeFileSync(path.join(resources, 'app.asar'), 'old-asar');
  fs.mkdirSync(path.join(resources, 'app.asar.unpacked'), { recursive: true });
  fs.writeFileSync(path.join(resources, 'app.asar.unpacked', 'marker.txt'), 'old');
  const electronVersion = JSON.parse(fs.readFileSync(path.join(REPO, 'node_modules', 'electron', 'package.json'), 'utf8')).version;
  const build = version => {
    const fresh = path.join(root, 'fresh-' + version);
    fs.mkdirSync(path.join(fresh, 'app.asar.unpacked'), { recursive: true });
    fs.writeFileSync(path.join(fresh, 'app.asar'), Buffer.concat([Buffer.from('asar-' + version), crypto.randomBytes(4096)]));
    fs.writeFileSync(path.join(fresh, 'app.asar.unpacked', 'marker.txt'), version);
    const gzFile = path.join(root, version + '.gz'); packPayload(fresh, gzFile);
    const gz = fs.readFileSync(gzFile);
    return { fresh, gz, manifest: { schema: 1, product: 'test', version, publishedAt: new Date().toISOString(), notes: ['测试版本 ' + version],
      runtime: { electron: electronVersion, native: {} },
      incremental: { file: `H-${version}-update.gz`, bytes: gz.length, sha256: sha(gz) },
      installer: { file: `H-Setup-${version}.exe`, bytes: 2048, sha256: sha(Buffer.alloc(2048)) } } };
  };
  const p1 = build(v1), p2 = build(v2);
  let live = p1;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    requests.push(req.url);
    if (req.url === '/latest.json') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(live.manifest)); return; }
    const hit = [p1, p2].find(p => req.url.endsWith(p.manifest.incremental.file));
    if (hit) {
      // N+5 的包故意慢 8 秒，留时间截「正在后台下载」那一屏。
      if (hit === p2) await sleep(8000);
      res.setHeader('content-length', hit.gz.length); res.end(hit.gz); return;
    }
    res.statusCode = 404; res.end('nope');
  });
  const port = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  const results = [];
  let hub, c;
  const shot = async name => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    const r = await c.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(SHOTS, `20261209-staged-upgrade-${name}.png`);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    console.log('SHOT ' + file);
  };
  const waitState = async (pred, ms) => {
    let s = null;
    for (const end = Date.now() + ms; Date.now() < end;) {
      s = await c.eval('window.__appUpdate && window.__appUpdate.state()').catch(() => null);
      if (s && pred(s)) return s;
      await sleep(300);
    }
    return s;
  };
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'staged-upgrade', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: path.join(root, 'work'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0',
      AI_HUB_UPDATE_SOURCES: JSON.stringify([{ id: 'local', name: '本机', manifest: `http://127.0.0.1:${port}/latest.json`, files: `http://127.0.0.1:${port}/v{version}/` }]),
      AI_HUB_UPDATE_RESOURCES: resources, AI_HUB_UPDATE_FORCE_APPLY: '1', AI_HUB_UPDATE_STARTUP_DELAY_MS: '1000' } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
    let s = await waitState(st => st.phase === 'ready', 90000);
    check(results, `运行 ${current}，后台静默下好 ${v1}`, s && s.phase === 'ready' && s.latest?.version === v1 && s.quiet === true, s ? `${s.phase} ${s.latest?.version}` : 'no state');
    const planFile = path.join(data, 'app-update', 'plan.json');
    check(results, `暂存计划是 ${v1}`, JSON.parse(fs.readFileSync(planFile, 'utf8')).version === v1);
    await c.eval('window.__appUpdate.open()');
    await sleep(500);
    await shot('1-staged-v1');

    // 内源发布 N+5，用户点「检查更新」（设置/首页的「检查更新」入口 = 打开更新窗 + app-update:check）。
    live = p2;
    await c.eval(`(async () => { window.__appUpdate.open(); await require('electron').ipcRenderer.invoke('app-update:check'); return true; })()`);
    s = await waitState(st => !!st.stagedUpgrade, 5000);
    check(results, `下载途中暂存仍是 ${v1}`, JSON.parse(fs.readFileSync(planFile, 'utf8')).version === v1);
    check(results, `检查到 ${v2}：后台下载中、界面说明重启一次直达`, s && s.stagedUpgrade?.version === v2 && s.phase === 'ready', JSON.stringify(s && s.stagedUpgrade));
    await sleep(300);
    const dlText = await c.eval(`document.querySelector('[data-au-staged-upgrade]')?.textContent || ''`);
    check(results, '更新窗有「正在后台下载」说明', dlText.includes(v2), dlText);
    await shot('2-downloading-v2');

    s = await waitState(st => st.phase === 'ready' && st.latest?.version === v2, 30000);
    check(results, `暂存已换成 ${v2}`, s && s.latest?.version === v2 && !s.stagedUpgrade, s ? `${s.phase} ${s.latest?.version}` : 'no state');
    check(results, `计划文件指向 ${v2}、基线是当前运行版`, (() => { const p = JSON.parse(fs.readFileSync(planFile, 'utf8')); return p.version === v2 && p.from === current; })());
    await sleep(300);
    const readyText = await c.eval(`document.querySelector('[data-au-replaced]')?.textContent || ''`);
    check(results, '更新窗显示「已准备好最新版」', readyText.includes(v2) && readyText.includes(v1), readyText);
    await shot('3-ready-v2');
    check(results, `只下了一次 ${v2}`, requests.filter(u => u.endsWith(p2.manifest.incremental.file)).length === 1);
    check(results, '安装目录还没动', fs.readFileSync(path.join(resources, 'app.asar'), 'utf8') === 'old-asar');

    await c.close().catch(() => {});
    await gracefulQuit(hub);
    hub = null;
    const resultFile = path.join(data, 'app-update', 'last-result.json');
    for (const end = Date.now() + 60000; Date.now() < end && !fs.existsSync(resultFile);) await sleep(500);
    const result = fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf8').replace(/^﻿/, '')) : null;
    check(results, '退出后替换脚本写了结果', !!result, JSON.stringify(result));
    check(results, `一次替换直接到 ${v2}`, result && result.ok === true && result.version === v2);
    check(results, `app.asar 是 ${v2} 的`, sha(fs.readFileSync(path.join(resources, 'app.asar'))) === sha(fs.readFileSync(path.join(p2.fresh, 'app.asar'))));
    check(results, '解包目录也是新版', fs.readFileSync(path.join(resources, 'app.asar.unpacked', 'marker.txt'), 'utf8') === v2);
  } catch (error) {
    check(results, '运行没有异常', false, error.stack || error.message);
  } finally {
    if (hub) await gracefulQuit(hub).catch(() => {});
    server.close();
  }
  const failed = results.filter(r => !r.ok);
  console.log(JSON.stringify({ pass: results.length - failed.length, fail: failed.length, root }));
  process.exit(failed.length ? 1 : 0);
})();
