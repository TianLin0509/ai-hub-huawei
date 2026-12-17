'use strict';
// 2026-12-17（#update-recheck）真机：查过一次「已是最新」后内源发了新版，再从设置菜单点「检查更新」要真查、显示新版并能下载。
// 由 tests/e2e-isolated-hub.js 在测试机上调用（隔离副本 = 安装包 + 本分支代码覆盖）：
//   node tests/e2e-isolated-hub.js --install <解压的安装包目录> --variant member --driver tests/e2e-20261217-update-menu-recheck-real.js --repeat 1 --out <dir>/report.json
// 真实的部分：Hub 程序（隔离副本跑本分支代码）、界面上的菜单与更新窗、公司内源上真实发布的两版签名清单和更新包（Hub 自己验签、下载）。
// 模拟的部分：内源 Pages 索引换成本机小服务（AI_HUB_OPENX_PAGES_URL），条目原样取自真实索引，只是先只放到 V1、再放到 V2；
//   运行版本标成 V1（只改隔离副本的 community-edition.json）；发布列表接口（by_id / by_project_id）指到同一个本机小服务、一律回「要求登录」
//   （只改隔离副本的 core/app-update/openx-config.js 的 api，启动后即还原；--real-api 1 不改）——否则手动检查会兜底查真实发布列表，
//   第一步就直接看到 V2，测不到「已是最新之后再查」；不计内源下载记录（AI_HUB_OPENX_RECORD=0）。2026-12-17 本机离线核对过这套假内源组合：
//   索引只到 V1 → 已是最新，放到 V2 → 查到 V2（openx-source 真代码 + 假 fetch）。
// 结果写 <root>/out/report.json（e2e-isolated-hub 读取）；root 目录名以 hubsess- 开头，由调用方清理。
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const exe = arg('--exe');
const entry = path.resolve(arg('--entry') || path.join(__dirname, '..'));
const port = Number(arg('--port', '19700'));
const fakeApi = arg('--real-api', '0') !== '1';
const downloadWaitMs = Number(arg('--download-wait-min', '8')) * 60000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsess-recheck-real-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const out = path.join(root, 'out'), dataDir = path.join(root, 'data');
for (const d of [out, dataDir, path.join(root, 'work')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(root, 'work', '.aiwork-root'), '');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const report = { case: 'update-menu-recheck-real', argv, startedAt: new Date().toISOString(), root, exe, fakeApi, checks: [], screenshots: [], timeline: [], pids: [], passed: false };
const t0 = Date.now();
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const log = (msg, extra) => { const line = { s: Math.round((Date.now() - t0) / 1000), msg, ...(extra !== undefined ? { extra } : {}) }; report.timeline.push(line); console.log(j(line)); save(); };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); log((ok ? '通过 ' : '失败 ') + name, detail); return !!ok; };
let hub = null, c = null, server = null;

const shot = async name => {
  const s = await c.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(out, `20261217-recheck-real-${name}.png`); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); report.screenshots.push(file); log('截图 ' + name, file);
};
const state = () => c.eval('window.__appUpdate && window.__appUpdate.state()').catch(() => null);
const waitState = async (pred, ms) => { let s = null; for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) { s = await state(); if (s && pred(s)) return s; } return s; };
const brief = s => s ? { phase: s.phase, current: s.current, latest: s.latest && s.latest.version, plan: s.plan && s.plan.kind, progress: s.progress, error: s.error || null } : null;
const dialogText = () => c.eval(`document.querySelector('dialog.app-update-dialog[open]')?.innerText || ''`).catch(() => '');
const oneLine = t => String(t || '').replace(/\s+/g, ' ').slice(0, 240);
// 真实界面：设置菜单里的「检查更新」菜单项（renderer/app-update.js addMenuEntry），点它挂着的真实处理函数。
const clickMenu = async () => {
  for (const end = Date.now() + 30000; Date.now() < end; await sleep(500)) {
    const ok = await c.eval(`(() => { const el = document.getElementById('options-check-update'); if (!el) return false; el.click(); return true; })()`).catch(() => false);
    if (ok) return true;
  }
  return false;
};
const verOf = r => { const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(r && r.version || '')); return m ? m.slice(1).map(Number) : null; };
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const hasManifest = r => { const names = (r.binaryPackages || []).map(p => String(p && p.originalFileName || '').toLowerCase()); return names.includes('latest.json') && names.includes('latest.json.sig'); };

async function main() {
  if (!exe || !fs.existsSync(exe)) throw Error('缺 --exe');
  // 1. 读真实的内源 Pages 索引，挑出带签名清单的最新两版 V1 < V2。
  const ox = require(path.join(entry, 'core', 'app-update', 'openx-source.js'));
  const realUrl = ox.pagesUrlFor(undefined, { AI_HUB_OPENX: '1' });
  if (!realUrl) throw Error('配置里没有内源 Pages 索引地址');
  const res = await fetch(realUrl, { cache: 'no-store' });
  if (!res.ok) throw Error('读真实 Pages 索引失败：HTTP ' + res.status);
  const realIndex = JSON.parse((await res.text()).replace(/^﻿/, ''));
  const apps = (realIndex.releases || []).filter(r => verOf(r) && hasManifest(r)).sort((a, b) => cmp(verOf(b), verOf(a)));
  const distinct = [...new Map(apps.map(r => [verOf(r).join('.'), r])).keys()];
  if (distinct.length < 2) throw Error('真实索引里带签名清单的程序版本不足两版：' + distinct.join(','));
  const [V2, V1] = distinct;
  report.versions = { V1, V2, releases: apps.length };
  log('版本', report.versions);
  // 2. 本机假 Pages 索引：先只放到 V1，换成放到 V2。
  let upTo = V1;
  const requests = [];
  const sliceIndex = () => ({ ...realIndex, generatedAt: new Date().toISOString(),
    releases: (realIndex.releases || []).filter(r => { const v = verOf(r); return !v || cmp(v, upTo.split('.').map(Number)) <= 0; }) });
  server = http.createServer((req, res2) => {
    requests.push({ at: Date.now(), url: req.url, upTo });
    if (req.url.startsWith('/openxApi/')) { res2.setHeader('content-type', 'application/json'); res2.end(j({ code: '401', message: '未认证的请求', data: null })); return; }
    if (req.url.split('?')[0] === '/hub-index.json') { res2.setHeader('content-type', 'application/json'); res2.setHeader('cache-control', 'no-cache'); res2.end(j(sliceIndex())); return; }
    res2.statusCode = 404; res2.end('nope');
  });
  const srvPort = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  const indexReqs = () => requests.filter(r => r.url.startsWith('/hub-index.json')).length;

  // 3. 隔离副本标成 V1 后启动。
  const markerFile = path.join(entry, 'community-edition.json');
  const origMarker = fs.readFileSync(markerFile);
  fs.writeFileSync(markerFile, j({ ...JSON.parse(origMarker.toString('utf8').replace(/^﻿/, '')), version: V1 }, null, 2));
  const cfgFile = path.join(entry, 'core', 'app-update', 'openx-config.js');
  const origCfg = fs.readFileSync(cfgFile, 'utf8');
  if (fakeApi) {
    const patched = origCfg.replace(/(\n\s*api:\s*)'[^']*'/, `$1'http://127.0.0.1:${srvPort}/openxApi/project/version/release/query/'`);
    if (patched === origCfg) throw Error('隔离副本 openx-config.js 里没找到 api 配置');
    fs.writeFileSync(cfgFile, patched);
  }
  try {
    hub = await launchIsolatedHub({ dataDir, port, windowMode: 'hidden', label: 'recheck-real', executablePath: exe, entryPath: entry, cwd: path.dirname(exe),
      extraEnv: { AI_HUB_WORKSPACE_ROOT: path.join(root, 'work'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0',
        AI_HUB_OPENX_PAGES_URL: `http://127.0.0.1:${srvPort}/hub-index.json`, AI_HUB_OPENX_RECORD: '0', AI_HUB_UPDATE_PROGRESS_UI: '0' } });
  } finally { fs.writeFileSync(markerFile, origMarker); fs.writeFileSync(cfgFile, origCfg); }
  report.pids.push(hub.pid);
  c = await connectFirstPage(hub);
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
  await waitState(s => !!s, 60000);
  report.hubVersion = (await state())?.current || null;
  check(`隔离 Hub 按 v${V1} 运行`, report.hubVersion === V1, { current: report.hubVersion });
  await sleep(3000);
  check('启动后不自动查（假索引 0 次请求）', indexReqs() === 0, { indexReqs: indexReqs() });

  // 4. 第一次：从菜单点「检查更新」→ 已是最新。
  check('设置菜单里有「检查更新」并已点击（第 1 次）', await clickMenu());
  let s = await waitState(st => st.phase === 'none' || st.phase === 'error' || st.phase === 'available', 60000);
  await sleep(800);
  let text = await dialogText();
  check(`第 1 次：显示「已是最新版本 v${V1}」`, s && s.phase === 'none' && text.includes('已是最新版本 v' + V1), { ...brief(s), dialog: oneLine(text) });
  check('第 1 次：真的读了一次内源索引', indexReqs() >= 1, { indexReqs: indexReqs() });
  const hasRecheckBtn = await c.eval(`!!document.querySelector('dialog.app-update-dialog[open] .au-foot [data-au="retry"][data-au-recheck]')`).catch(() => false);
  check('「已是最新」窗口底栏有「检查更新」按钮', hasRecheckBtn);
  await shot('1-latest-v' + V1);
  await c.eval(`document.querySelector('dialog.app-update-dialog[open] [data-au="close"]')?.click()`).catch(() => {});
  await sleep(500);

  // 5. 内源「发了」V2：再从菜单点一次。
  upTo = V2;
  const before = indexReqs();
  check('设置菜单里有「检查更新」并已点击（第 2 次）', await clickMenu());
  s = await waitState(st => (st.latest && st.latest.version === V2) || st.phase === 'error', 60000);
  await sleep(800);
  text = await dialogText();
  check('第 2 次：真的又读了一次内源索引', indexReqs() > before, { before, after: indexReqs() });
  check(`第 2 次：窗口显示新版本 v${V2}`, !!(s && s.latest && s.latest.version === V2) && text.includes(V2) && !text.includes('已是最新版本'), { ...brief(s), dialog: oneLine(text) });
  await shot('2-found-v' + V2);

  // 6. 手动检查查到新版即开始下载：等到「已就绪」或终态，记下到了哪一步（不重启、不替换）。
  s = await waitState(st => st.phase === 'ready' || st.phase === 'error' || (st.phase === 'available' && st.plan && st.plan.portable), downloadWaitMs);
  text = await dialogText();
  report.downloadStep = brief(s);
  check(`v${V2} 更新包从内源下载并校验完成（已就绪，未重启）`, s && s.phase === 'ready' && s.latest && s.latest.version === V2, { ...brief(s), dialog: oneLine(text) });
  await c.eval('window.__appUpdate.open()').catch(() => {}); await sleep(600);
  await shot('3-download-' + (s ? s.phase : 'unknown'));
}

main().catch(error => { report.error = String(error.stack || error); console.error(error); })
  .finally(async () => {
    if (c) await c.close().catch(() => {});
    if (hub) await gracefulQuit(hub).catch(() => {});
    if (server) server.close();
    report.passed = !report.error && report.checks.length > 0 && report.checks.every(x => x.ok);
    report.finishedAt = new Date().toISOString();
    save();
    console.log('REPORT ' + path.join(out, 'report.json'));
    process.exit(report.passed ? 0 : 1);
  });
