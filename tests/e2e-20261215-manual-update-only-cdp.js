'use strict';
// 2026-12-15（公司要求）：取消后台自动检查更新，只留用户手动点「检查更新」。真实启动路径（隔离 Hub，hub-launcher.js）回归：
//   A 段：按正式配置启动（内源生效），全部网络经本机记录代理（Chromium --proxy-server）+ Node 层 DNS 记录，
//         放着 WATCH_MS（默认 10 分钟）不动，对内源主机的请求数必须为 0。数据目录里预置老用户状态：
//         自动更新开关没关过（默认开）、AI_HUB_QUIET_UPDATE=1、待补记队列里留着一条历史版本补记——都不能触发请求。
//   B 段：把更新源换成本机假内源（AI_HUB_UPDATE_SOURCES），先放 IDLE_B_MS（默认 90 秒）确认 0 请求，
//         再在真实界面点一次设置菜单「检查更新」：恰好 1 次查询（清单）+ 1 次下载（更新包），走到「已就绪」（12-17 起点菜单即查，不再经窗口按钮）。
// 旧代码（v5.6.338 及以前）上：启动 20 秒自动查、3/6/8 分钟后台补记，A、B 段都会失败。
// 用法：node tests/e2e-20261215-manual-update-only-cdp.js
//   HUB_TEST_ENTRY=<另一份代码目录> 用别的代码跑（验证旧代码失败）；WATCH_MS / IDLE_B_MS 可缩短做冒烟（交付证据必须用默认 10 分钟）。
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { packPayload } = require('../core/app-update/payload');
const openxConfig = require('../core/app-update/openx-config');

const REPO = path.resolve(__dirname, '..');
const ENTRY = process.env.HUB_TEST_ENTRY ? path.resolve(process.env.HUB_TEST_ENTRY) : REPO;
const WATCH_MS = Number(process.env.WATCH_MS) || 10 * 60 * 1000;
const IDLE_B_MS = Number(process.env.IDLE_B_MS) || 90 * 1000;
const OPENX_HOST = new URL(openxConfig.fileSite).hostname.toLowerCase();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' · ' + detail : ''}`); };
const stamp = () => new Date().toISOString().slice(11, 19);
// 截图（#1738 要看更新窗口）：SHOT_DIR 指定目录时保存，默认 artifacts/。
const SHOT_DIR = process.env.SHOT_DIR || path.join(REPO, 'artifacts');
async function shot(c, name) {
  try {
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
    const r = await c.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const f = path.join(SHOT_DIR, `20261215-${process.env.HUB_TEST_ENTRY ? 'old' : 'new'}-${name}.png`);
    fs.writeFileSync(f, Buffer.from(r.data || (r.result && r.result.data) || '', 'base64'));
    console.log('截图：' + f);
  } catch (e) { console.log('截图失败：' + (e && e.message)); }
}

// 记录代理：只记下目标主机，一律拒绝（不真的转发），所以测试本身不会给内源造成任何请求。
function startLoggingProxy() {
  const seen = [];
  const server = net.createServer(sock => {
    sock.once('data', buf => {
      const line = buf.toString('latin1').split('\r\n')[0] || '';
      const m = /^CONNECT\s+([^\s:]+)(?::\d+)?\s/i.exec(line) || /^[A-Z]+\s+https?:\/\/([^/:\s]+)/i.exec(line);
      seen.push({ at: Date.now(), host: m ? m[1].toLowerCase() : '?', line: line.slice(0, 200) });
      try { sock.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n'); } catch (_) {}
    });
    sock.on('error', () => {});
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })));
}

const commonEnv = root => ({
  AI_HUB_WORKSPACE_ROOT: path.join(root, 'work'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'),
  HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0',
});

async function phaseA(root) {
  const data = path.join(root, 'a-data');
  fs.mkdirSync(path.join(data, 'app-update'), { recursive: true });
  // 老用户：待补记队列里排着旧版留下的条目（历史版本补记、静默下载、没记完的手动下载），升级后都不能再发出去，并且要被清空。
  const recordFile = path.join(data, 'app-update', 'openx-download-record.json');
  fs.writeFileSync(recordFile, JSON.stringify({ version: 1, recorded: {}, pendingQueue: [
    { version: '5.6.300', releaseVersion: 'v5.6.300', kind: 'history-backfill', queuedAt: Date.now() - 60000, attempts: 0, releaseId: 1, packageId: 2 },
    { version: '5.6.301', releaseVersion: 'v5.6.301', kind: 'quiet-update', queuedAt: Date.now() - 60000, attempts: 0, releaseId: 3, packageId: 4 },
    { version: '5.6.302', releaseVersion: 'v5.6.302', kind: 'manual-update', queuedAt: Date.now() - 60000, attempts: 0, releaseId: 5, packageId: 6 }] }));
  // 主进程里逐条记下发往内源主机的完整地址（electron.net.fetch / net.request / 全局 fetch / https），用来区分「更新地址」和其他；
  // Node 层解析内源主机名也记下。记录钩子经 NODE_OPTIONS --require 在 Hub 主程序之前加载，只记不改。
  const urlLog = path.join(root, 'a-urls.log');
  const hook = path.join(root, 'a-url-hook.js');
  fs.writeFileSync(hook, `const H=${JSON.stringify(OPENX_HOST)};const L=${JSON.stringify(urlLog)};const fs=require('fs');
const note=(tag,u)=>{try{const s=String(u&&u.url||u&&u.href||u||'');const host=(()=>{try{return new URL(s).hostname.toLowerCase();}catch(_){return String(u&&u.hostname||u&&u.host||'').toLowerCase();}})();if(host.endsWith(H)){const st=String(new Error().stack||'').split(String.fromCharCode(10)).slice(2).filter(x=>!/node:|a-url-hook|outbound-gate/.test(x)).slice(0,9).map(x=>x.trim().replace(/^at /,'').replace(/\(.*?([^\\/]+:\d+):\d+\)/,'($1)')).join(' < ');fs.appendFileSync(L,Date.now()+' '+tag+' '+(s||host)+' {'+st+'}'+String.fromCharCode(10));}}catch(_){}};
try{const dns=require('dns');const o=dns.lookup;dns.lookup=function(h,...a){note('dns','https://'+h+'/');return o.call(this,h,...a);};}catch(_){}
try{const https=require('https');for(const k of ['request','get']){const o=https[k];https[k]=function(u,...a){note('https',u);return o.call(this,u,...a);};}}catch(_){}
try{const gf=globalThis.fetch;if(gf)globalThis.fetch=function(u,...a){note('fetch',u);return gf.call(this,u,...a);};}catch(_){}
try{const cp=require('child_process');for(const k of ['spawn','execFile']){const o=cp[k];cp[k]=function(cmd,...a){try{if(/msedge/i.test(String(cmd)))fs.appendFileSync(L+'.edge',Date.now()+' '+k+' '+String(cmd).slice(-60)+String.fromCharCode(10));}catch(_){}return o.call(this,cmd,...a);};}}catch(_){}
try{fs.appendFileSync(L+'.loaded',process.type+' '+process.pid+String.fromCharCode(10));}catch(_){}
const wrapNet=e=>{try{if(!e||!e.net||e.net.__hubTestWrapped)return;const n=e.net;const f=n.fetch;const r=n.request;n.__hubTestWrapped=true;if(f)n.fetch=function(u,...a){note('net.fetch',u);return f.call(this,u,...a);};if(r)n.request=function(u,...a){note('net.request',u);return r.call(this,u,...a);};}catch(_){}};
try{const M=require('module');const o=M._load;M._load=function(req,...a){const m=o.call(this,req,...a);if(req==='electron'||req==='electron/main')wrapNet(m);return m;};}catch(_){}
`);
  const proxy = await startLoggingProxy();
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'manual-update-a',
      extraArgs: [`--proxy-server=http://127.0.0.1:${proxy.port}`],
      extraEnv: { ...commonEnv(root), AI_HUB_QUIET_UPDATE: '1', AI_HUB_OPENX: '1', NODE_OPTIONS: `--require ${hook}`,
        // 跑旧代码对照时关掉旧记账器：它会开无头 Edge、借本机 Edge 登录去内源真的记账（Edge 不经本测试的记录代理），不能让测试本身刷出计数。
        // 旧代码仍会因启动 20 秒查版本清单而失败；新代码不设这个开关，靠「没有拉起无头 Edge」那一条证明不记账。
        // hub-launcher 默认把这三个开关设 0；新代码这里传空串＝按产品默认（记账器开着），才能证明「不点就不记」。
        ...(process.env.HUB_TEST_ENTRY ? { AI_HUB_OPENX_RECORD: '0' } : { AI_HUB_OPENX_RECORD: '', AI_HUB_OPENX_HISTORY_BACKFILL: '', AI_HUB_OPENX_COMPONENT_BACKFILL: '' }) } });
    c = await connectFirstPage(hub);
    const t0 = Date.now();
    console.log(`[${stamp()}] A 段：隔离 Hub 已启动（pid ${hub.child && hub.child.pid}），观察 ${Math.round(WATCH_MS / 1000)} 秒…`);
    while (Date.now() - t0 < WATCH_MS) {
      await sleep(30000);
      const hits = proxy.seen.filter(x => x.host.endsWith(OPENX_HOST)).length;
      console.log(`[${stamp()}] A 段 ${Math.round((Date.now() - t0) / 1000)} 秒：经代理的请求 ${proxy.seen.length} 个，其中内源 ${hits} 个`);
    }
    await c.eval(`(() => { const ipc = require('electron').ipcRenderer; if (!ipc.__followWrapped) { const o = ipc.invoke.bind(ipc); window.__followCalls = [];
      ipc.invoke = (ch, ...a) => { if (ch === 'hub-follow:state') window.__followCalls.push(a[0] || null); return o(ch, ...a); }; ipc.__followWrapped = true; } return 1; })()`).catch(() => null);
    const opened = [];
    for (const [name, expr] of [['一键反馈', 'window.__hubFeedback && window.__hubFeedback.open'], ['用户调研', 'window.__featureSurvey && window.__featureSurvey.open']]) {
      const ok = await c.eval(`(() => { const f = ${expr}; if (typeof f !== 'function') return false; try { const r = f(); if (r && r.catch) r.catch(() => 0); } catch (_) { return false; } return true; })()`).catch(() => false);
      if (ok) opened.push(name);
      await sleep(4000);
      await c.eval(`document.querySelectorAll('dialog[open]').forEach(d => { try { d.close(); } catch (_) {} }), 1`).catch(() => null);
    }
    const followCalls = await c.eval(`window.__followCalls || []`).catch(() => []);
    check('A：打开一键反馈、用户调研时，查关注状态只问本机（不调会记浏览的接口）', opened.length === 2 && followCalls.length >= 1 && followCalls.every(a => a && a.local === true),
      `打开了 ${opened.join('、') || '无'}；查关注 ${followCalls.length} 次：${JSON.stringify(followCalls).slice(0, 120)}`);
    const openxHits = proxy.seen.filter(x => x.host.endsWith(OPENX_HOST));
    const tSentinel = Date.now();
    // 代理确实接管了 Hub 主进程的网络（否则 0 不说明问题）：模拟用户点一次下载来源旁的「重测」（主进程 net.fetch 连内源），代理应当看到它。
    const nBefore = proxy.seen.length;
    await c.eval(`require('electron').ipcRenderer.invoke('download-source:status', { point: 'ppt-doctor', fresh: true }).catch(() => 0)`, { timeoutMs: 60000 }).catch(() => null);
    await sleep(2000);
    const sentinel = proxy.seen.slice(nBefore).some(x => x.host.endsWith(OPENX_HOST));
    const urlLines = fs.existsSync(urlLog) ? fs.readFileSync(urlLog, 'utf8').trim().split(/\r?\n/).filter(Boolean) : [];
    const idleUrls = urlLines.filter(l => Number(l.split(' ')[0]) < tSentinel);
    // 「更新地址」：版本清单与索引、发布接口、组件目录、安装包与附件下载、下载页。
    const UPDATE_RE = /\/openxApi\/|hub-index\.json|cli-components\.json|\/_book\/?(?:$|[?#]|index\.html)|download|attach|release|\.(?:gz|exe|zip|7z|asar)(?:$|\?)/i;
    const urlOf = l => l.split(' ')[2] || '';
    const updHits = idleUrls.filter(l => UPDATE_RE.test(urlOf(l)));
    const RECORD_RE = /\/release_id\/download1|project_version_download\/log1/i, VIEW_RE = /\/project\/query\/project-name\/[^?]*\?[^#]*type=1/i,
      MANIFEST_RE = /hub-index\.json|\/version\/release\/query|by_id|by_project_id|latest\.json|cli-components\.json/i;
    const fmt = list => list.slice(0, 6).map(l => `+${Math.round((Number(l.split(' ')[0]) - t0) / 1000)}s ${l.split(' ').slice(1).join(' ')}`).join(' | ') || '0 个';
    const mins = Math.round(WATCH_MS / 60000);
    check(`A：放着 ${mins} 分钟不点，记账接口（下载计数）请求为 0`, !idleUrls.some(l => RECORD_RE.test(urlOf(l))), fmt(idleUrls.filter(l => RECORD_RE.test(urlOf(l)))));
    check(`A：放着 ${mins} 分钟不点，浏览接口请求为 0`, !idleUrls.some(l => VIEW_RE.test(urlOf(l))), fmt(idleUrls.filter(l => VIEW_RE.test(urlOf(l)))));
    check(`A：放着 ${mins} 分钟不点，版本清单 / 索引请求为 0`, !idleUrls.some(l => MANIFEST_RE.test(urlOf(l))), fmt(idleUrls.filter(l => MANIFEST_RE.test(urlOf(l)))));
    const edgeLines = fs.existsSync(urlLog + '.edge') ? fs.readFileSync(urlLog + '.edge', 'utf8').trim().split(/\r?\n/).filter(Boolean).filter(l => Number(l.split(' ')[0]) < tSentinel) : [];
    check(`A：放着 ${mins} 分钟不点，没有拉起无头 Edge（记账 / 取口令用）`, edgeLines.length === 0, edgeLines.slice(0, 3).join(' | ') || '0 次');
    let queueLeft = -1;
    try { queueLeft = (JSON.parse(fs.readFileSync(recordFile, 'utf8')).pendingQueue || []).length; } catch (_) {}
    check('A：老用户本机的待补记队列已清空（3 条 → 0 条）', queueLeft === 0, `剩 ${queueLeft} 条`);
    const otherHits = idleUrls.filter(l => !updHits.includes(l));
    check('A：主进程地址记录钩子生效（手动「重测」的内源地址被记下）', urlLines.some(l => Number(l.split(' ')[0]) >= tSentinel),
      urlLines.filter(l => Number(l.split(' ')[0]) >= tSentinel).slice(0, 2).map(l => l.split(' ').slice(1).join(' ')).join(' | ') || '没记到');
    check(`A：放着 ${Math.round(WATCH_MS / 60000)} 分钟不点，主进程对内源「更新地址」的请求为 0`, updHits.length === 0,
      updHits.slice(0, 6).map(l => `+${Math.round((Number(l.split(' ')[0]) - t0) / 1000)}s ${l.split(' ').slice(1).join(' ')}`).join(' | ') || '0 个');
    check('A：记录代理接管了 Hub 主进程的网络（手动「重测」的内源连接可见）', sentinel, `点后新增 ${proxy.seen.length - nBefore} 个`);
    console.log(`INFO A：钩子加载于 ${fs.existsSync(urlLog + '.loaded') ? fs.readFileSync(urlLog + '.loaded', 'utf8').trim().replace(/\s+/g, ' ') : '（没加载）'}`);
    console.log(`INFO A：网络层（代理）看到的内源主机连接 ${openxHits.length} 个（含非更新地址，路径见下一行）${openxHits.length ? '：' + openxHits.slice(0, 5).map(x => `+${Math.round((x.at - t0) / 1000)}s`).join(' ') : ''}`);
    console.log(`INFO A：同期主进程对内源的其他请求 ${otherHits.length} 个${otherHits.length ? '：' + otherHits.slice(0, 6).map(l => `+${Math.round((Number(l.split(' ')[0]) - t0) / 1000)}s ${l.split(' ').slice(1).join(' ')}`).join(' | ') : ''}`);
    const st = await c.eval(`window.__appUpdate && window.__appUpdate.state()`).catch(() => null);
    check('A：界面没有「自动更新」开关', st && st.quietFeature === false && st.quietEnabled === false, st ? `quietFeature=${st.quietFeature} quietEnabled=${st.quietEnabled}` : '读不到状态');
  } finally {
    if (c) try { c.close(); } catch (_) {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    proxy.server.close();
  }
}

async function phaseB(root) {
  const current = JSON.parse(fs.readFileSync(path.join(ENTRY, 'community-edition.json'), 'utf8')).version;
  const [x, y, z] = current.split('.').map(Number);
  const next = `${x}.${y}.${z + 1}`;
  const data = path.join(root, 'b-data'), resources = path.join(root, 'install', 'resources'), fresh = path.join(root, 'fresh');
  for (const d of [data, resources, fresh]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(resources, 'app.asar'), 'old-asar');
  fs.mkdirSync(path.join(resources, 'app.asar.unpacked'), { recursive: true });
  fs.writeFileSync(path.join(resources, 'app.asar.unpacked', 'marker.txt'), 'old');
  fs.writeFileSync(path.join(fresh, 'app.asar'), crypto.randomBytes(4096));
  fs.mkdirSync(path.join(fresh, 'app.asar.unpacked'), { recursive: true });
  fs.writeFileSync(path.join(fresh, 'app.asar.unpacked', 'marker.txt'), 'new');
  const gzFile = path.join(root, 'update.gz');
  packPayload(fresh, gzFile);
  const gz = fs.readFileSync(gzFile);
  const installer = crypto.randomBytes(2048);
  // worktree 自身没有 node_modules 时按模块解析（NODE_PATH）找 electron 版本。
  const electronVersion = (() => { try { return JSON.parse(fs.readFileSync(path.join(REPO, 'node_modules', 'electron', 'package.json'), 'utf8')).version; } catch (_) { return require('electron/package.json').version; } })();
  const manifest = { schema: 1, product: 'test', version: next, publishedAt: new Date().toISOString(), notes: ['测试小版本'],
    runtime: { electron: electronVersion, native: {} },
    incremental: { file: `H-${next}-update.gz`, bytes: gz.length, sha256: sha(gz) },
    installer: { file: `H-Setup-${next}.exe`, bytes: installer.length, sha256: sha(installer) } };
  const reqs = [];
  const server = http.createServer((req, res) => {
    reqs.push({ at: Date.now(), url: req.url });
    if (req.url === '/latest.json') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(manifest)); return; }
    if (req.url.endsWith('-update.gz')) { res.setHeader('content-length', gz.length); res.end(gz); return; }
    res.statusCode = 404; res.end('nope');
  });
  const port = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'manual-update-b',
      extraEnv: { ...commonEnv(root), AI_HUB_QUIET_UPDATE: '1',
        AI_HUB_UPDATE_SOURCES: JSON.stringify([{ id: 'local', name: '本机', manifest: `http://127.0.0.1:${port}/latest.json`, files: `http://127.0.0.1:${port}/v{version}/` }]),
        AI_HUB_UPDATE_RESOURCES: resources, AI_HUB_UPDATE_FORCE_APPLY: '1', AI_HUB_UPDATE_PROGRESS_UI: '0' } });
    c = await connectFirstPage(hub);
    console.log(`[${stamp()}] B 段：隔离 Hub 已启动，先放 ${Math.round(IDLE_B_MS / 1000)} 秒不动…`);
    await sleep(IDLE_B_MS);
    check(`B：放着 ${Math.round(IDLE_B_MS / 1000)} 秒不点，对更新源的请求为 0`, reqs.length === 0, reqs.map(r => r.url).join(', ') || '0 个');
    // 被动打开更新窗口（底栏版本号等入口用的 window.__appUpdate.open）：只开窗、不连更新源；看完关掉。
    const passiveBefore = reqs.length;
    const opened = await c.eval(`(() => { if (!window.__appUpdate) return false; window.__appUpdate.open(); return !!document.querySelector('dialog.app-update-dialog[open]'); })()`).catch(() => false);
    await sleep(3000);
    if (!process.env.HUB_TEST_ENTRY) check('B：被动打开更新窗口不连更新源', opened && reqs.length === passiveBefore, `窗口${opened ? '已开' : '没开'}，${reqs.length - passiveBefore} 个请求`);
    await c.eval(`document.querySelector('dialog.app-update-dialog[open] [data-au="close"]')?.click()`).catch(() => {});
    await sleep(500);
    const before = reqs.length;
    // 真实界面：设置菜单里的「检查更新」（renderer/app-update.js addMenuEntry）。
    let clicked = false;
    for (const end = Date.now() + 30000; Date.now() < end && !clicked;) {
      clicked = await c.eval(`(() => { const el = document.getElementById('options-check-update'); if (!el) return false; el.click(); return true; })()`).catch(() => false);
      if (!clicked) await sleep(500);
    }
    check('B：设置菜单里有「检查更新」并已点击', clicked);
    // 12-17（#update-recheck）：菜单写的是「检查更新」，点了就真查一次（查 +（有新版时）下载），不用再点窗口里的按钮。
    // （12-15 版本是「点菜单只开窗口、窗口里再点检查更新」，查过一次「已是最新」后界面会定格到重启，已改。）
    await sleep(3000);
    await shot(c, '更新窗-点菜单后');
    const viaMenu = reqs.length - before;
    if (!process.env.HUB_TEST_ENTRY) check('B：点菜单「检查更新」就真连更新源查一次', viaMenu >= 1, `${viaMenu} 个`);
    let st = null;
    for (const end = Date.now() + 60000; Date.now() < end;) {
      st = await c.eval(`window.__appUpdate && window.__appUpdate.state()`).catch(() => null);
      if (st && ['ready', 'error'].includes(st.phase)) break;
      await sleep(500);
    }
    await sleep(3000); // 再等 3 秒，确认没有多余的请求
    const after = reqs.slice(before).map(r => r.url);
    const q = after.filter(u => u === '/latest.json').length;
    const d = after.filter(u => u.endsWith('-update.gz')).length;
    check('B：点一次后走到「已就绪，重启生效」', st && st.phase === 'ready', st ? `phase=${st.phase} ${st.error || ''}` : '读不到状态');
    check('B：点一次 = 恰好 1 次查询 + 1 次下载', q === 1 && d === 1 && after.length === 2, after.join(', '));
    await shot(c, '更新窗-点检查更新后');
    const dialog = await c.eval(`document.querySelector('dialog.app-update-dialog[open]')?.innerText || ''`).catch(() => '');
    check('B：更新窗照常告诉用户（版本号 + 立即重启）', dialog.includes(next) && /立即重启/.test(dialog), dialog.replace(/\s+/g, ' ').slice(0, 160));
  } finally {
    if (c) try { c.close(); } catch (_) {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    server.close();
  }
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-manual-update-'));
  fs.mkdirSync(path.join(root, 'work'), { recursive: true });
  fs.writeFileSync(path.join(root, 'work', '.aiwork-root'), '');
  console.log(`代码目录：${ENTRY}\n临时目录：${root}`);
  try {
    if (process.env.ONLY !== 'B') await phaseA(root);
    if (process.env.ONLY !== 'A') await phaseB(root);
  } catch (error) {
    check('测试本身没有出错', false, error && error.stack ? error.stack.split('\n').slice(0, 3).join(' | ') : String(error));
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch (_) {}
  }
  const failed = results.filter(r => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
})();
