'use strict';
// 2026-12-17（#update-count）真机：「检查更新」浏览量、升级下载量按跨过的已发布版本各记 1 次——在测试机上读内源真实计数前后值。
// 由 tests/e2e-isolated-hub.js 在测试机上调用（隔离副本 = 安装包 + 本分支代码覆盖），会给真实内源项目加计数，每次只跑 1 轮：
//   set COUNT_OUT_DIR=<目录>&& node tests/e2e-isolated-hub.js --install <解压的安装包目录> --variant member \
//     --driver tests/e2e-20261217-update-count-real.js --driver-args-b64 <base64 参数> --repeat 1 --out <dir>/e2e-isolated-report.json
// 驱动参数：--from 5.6.342（伪装的本机版本，默认取最新版的 主.次.342）、--manual 1（另测手动完整包入口，默认不测）、--download-wait-min 10、
//          --only token|view|download（只跑一项；默认全跑）、--read-only 1（只读计数不触发任何记账，探字段用）。
// 三项（每项 rc：0 通过 / 1 失败 / 2 未能验证），结果写 COUNT_OUT_DIR（或 <root>/out）下的
//   20261217-count-report.json（详细）与 20261217-count-oneline.txt（一行摘要）：
//   ② 隔离 Hub 标成最新版，从设置菜单点 1 次「检查更新」（已是最新、不下载）：项目浏览量前后 +1，各版本下载量不变；
//   ③ 隔离 Hub 标成 --from 版，点 1 次「检查更新」→ 自动下载最新版并校验到「已就绪」：(from, 最新] 内源实际发布过的每个版本下载量各 +1，
//      浏览量 +1；可选 ④ 同一实例走手动「下载完整安装包」的记账入口（app-update:record-manual，不开外部浏览器），各版本再 +1。
//   项目详情 project-name/<项目>?type=0（type=0 只读，type=1 才计浏览）取 projectVisits；版本列表 by_project_id 与单版详情 by_id
//   取各版本、各附件上的数值字段（字段名先按 /download/i 自动认，认到哪个用哪个，报告里列出全部候选字段的前后值）。
//   读不到计数时如实写「只能验证请求发出且返回成功」（看 Hub 自己的记账诊断与界面「已计入」状态），不臆造。
// 计数是全站共用的：测试窗口里别的用户也可能打开项目页、下载最新版。差值正好等于预期 rc=0；比预期多（且 Hub 记账为成功）rc=2
//   「多出的可能来自他人，未能独立确证」；比预期少 rc=1。
// 不重启、不替换：下载到「已就绪」后先关掉退出时静默替换，再退出 Hub。截图只留在测试机运行目录。
const fs = require('fs'), path = require('path'), os = require('os');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const exe = arg('--exe');
const entry = path.resolve(arg('--entry') || path.join(__dirname, '..'));
const port = Number(arg('--port', '19700'));
const only = arg('--only', '');
const readOnly = arg('--read-only', '0') === '1';
const wantManual = arg('--manual', '0') === '1';
const downloadWaitMs = Number(arg('--download-wait-min', '10')) * 60000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsess-count-real-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const out = path.join(root, 'out');
const keepDir = process.env.COUNT_OUT_DIR ? path.resolve(process.env.COUNT_OUT_DIR) : out;
for (const d of [out, keepDir, path.join(root, 'work')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(root, 'work', '.aiwork-root'), '');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const report = { case: 'update-count-real', argv, startedAt: new Date().toISOString(), root, exe, readOnly, items: {}, reads: [], checks: [], screenshots: [], timeline: [], pids: [], passed: false };
const t0 = Date.now();
const save = () => {
  const body = j(report, null, 1);
  try { fs.writeFileSync(path.join(out, 'report.json'), body); } catch {}
  try { fs.writeFileSync(path.join(keepDir, '20261217-count-report.json'), body); } catch {}
};
const log = (msg, extra) => { const line = { s: Math.round((Date.now() - t0) / 1000), msg, ...(extra !== undefined ? { extra } : {}) }; report.timeline.push(line); console.log(j(line)); save(); };
// 检查名里带前后值：e2e-isolated-hub 的汇总只保留检查名（通过的不带 detail）。
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); log((ok ? '通过 ' : '失败 ') + name, detail); return !!ok; };
const item = (key, rc, extra) => { report.items[key] = { rc, ...extra }; save(); };

const ox = require(path.join(entry, 'core', 'app-update', 'openx-source.js'));
const backfill = require(path.join(entry, 'main', 'openx-history-backfill.js'));
const capture = require(path.join(entry, 'main', 'company-edge-capture.js'));
const { createOpenxCredential } = require(path.join(entry, 'main', 'openx-credential.js'));
const tokenCache = require(path.join(entry, 'main', 'openx-token-cache.js'));
const cfg = require(path.join(entry, 'core', 'app-update', 'openx-config.js'));
const parts = v => { const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(v || '')); return m ? m.slice(1).map(Number) : null; };
const cmpV = (a, b) => { const x = parts(a), y = parts(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };

// ---------------------------------------------------------------- 只读取计数（测试驱动自己的无头 Edge，不经 Hub）
// 与 openx-credential.js 借登录同一个站点首页（下载页地址的 origin）。
const SITE = (() => { for (const u of [ox.downloadPageUrl(), cfg.api]) { try { return new URL(u).origin + '/'; } catch {} } return ''; })();
const PROJECT = ox.projectName();
function readScript(targets) {
  const c = {
    projUrl: `/openxApi/project/query/project-name/${encodeURIComponent(PROJECT)}?type=0`,
    listUrl: `/openxApi/project/version/release/query/by_project_id?projectId=${ox.PROJECT_ID}&currentPage=1&pageSize=60`,
    byIdUrl: '/openxApi/project/version/release/query/by_id?id=',
    targets: targets.map(t => ({ version: t.version, releaseId: String(t.releaseId), packageId: String(t.packageId) })),
  };
  return `(async () => {
  const cfg = ${j(c)};
  let token = '';
  try { token = localStorage.getItem('token') || sessionStorage.getItem('token') || ''; } catch (_) {}
  if (!token) {
    window.__cntSeen = window.__cntSeen || Date.now();
    if (!window.__cntClicked && Date.now() - window.__cntSeen >= 4000) {
      window.__cntClicked = true;
      for (const el of Array.from(document.querySelectorAll('a, button, span, div'))) {
        const r = el.getBoundingClientRect();
        if (!r || r.width < 16 || r.height < 12 || r.top > 120) continue;
        const t = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        if (t === '登录' || t === '立即登录') { el.click(); break; }
      }
    }
    return { needsLogin: true };
  }
  const H = { Authorization: 'Bearer ' + token };
  const get = async u => { try { const r = await fetch(u, { headers: H, credentials: 'include', cache: 'no-store' }); const b = await r.json().catch(() => null); return { status: r.status, code: b ? String(b.code) : '', data: b ? b.data : null }; } catch (e) { return { status: 0, err: String(e && e.message || e).slice(0, 80) }; } };
  const nums = o => { const r = {}; if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { if (typeof v === 'number') r[k] = v; else if (typeof v === 'string' && /^\\d+$/.test(v) && /count|num|visit|view|download|times|total/i.test(k)) r[k] = Number(v); } return r; };
  const keysOf = o => (o && typeof o === 'object' ? Object.keys(o).slice(0, 60) : []);
  const proj = await get(cfg.projUrl);
  const list = await get(cfg.listUrl);
  const recs = list.data && (list.data.records || list.data.list) || [];
  const ids = cfg.targets.map(t => t.releaseId);
  const releases = recs.filter(r => r && ids.includes(String(r.id))).map(r => ({ id: String(r.id), version: String(r.version || ''), n: nums(r) }));
  const details = [];
  let pkgKeys = [];
  for (const t of cfg.targets) {
    const d = await get(cfg.byIdUrl + encodeURIComponent(t.releaseId));
    const data = d.data || {};
    const pkgs = Array.isArray(data.binaryPackages) ? data.binaryPackages : [];
    const pk = pkgs.find(p => p && String(p.id) === t.packageId) || null;
    if (pk && !pkgKeys.length) pkgKeys = keysOf(pk);
    // Hub 实际下的附件不一定是索引优先挑的那个（增量包 / 完整包）：同时给本版所有附件的合计。
    const pkSum = {};
    for (const p of pkgs) for (const [k, v] of Object.entries(nums(p))) pkSum[k] = (pkSum[k] || 0) + v;
    details.push({ id: t.releaseId, version: t.version, status: d.status, code: d.code, n: nums(data), pk: pk ? nums(pk) : null, pkSum: pkgs.length ? pkSum : null });
  }
  return { ok: true, proj: { status: proj.status, code: proj.code, n: nums(proj.data), keys: keysOf(proj.data) },
    list: { status: list.status, code: list.code, records: recs.length, keys: keysOf(recs[0]) }, releases, details, pkgKeys };
})()`;
}
async function readCounts(label, targets) {
  const started = Date.now();
  let r;
  try {
    r = await capture.runInEdge({ url: SITE, readyUrl: new RegExp('^' + SITE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), script: readScript(targets),
      accept: v => !!(v && v.ok), timeoutMs: 90000, loginGraceMs: 60000, tag: 'hub-edge-e2e-count', logger: { info() {}, warn() {}, error() {} }, copyLoginState: true });
  } catch (e) { r = { ok: false, error: String(e && e.message || e) }; }
  const v = r && r.ok ? r.value : null;
  const rec = { label, at: new Date().toISOString(), ms: Date.now() - started, ok: !!v, reason: v ? '' : (r && r.needsLogin ? 'Edge 里没登录上内源' : String(r && r.error || '没读到').slice(0, 120)) };
  if (v) {
    rec.views = Number.isFinite(v.proj.n.projectVisits) ? v.proj.n.projectVisits : null;
    rec.proj = { status: v.proj.status, code: v.proj.code, numeric: v.proj.n, keys: v.proj.keys };
    rec.list = v.list; rec.releases = v.releases; rec.details = v.details; rec.pkgKeys = v.pkgKeys;
  }
  report.reads.push(rec); save();
  log(`读计数 ${label}`, { ok: rec.ok, views: rec.views, reason: rec.reason, ms: rec.ms });
  return rec;
}
// 各版本下载量：在「列表记录 / 单版详情 / 附件」三处、名字含 download 的数值字段里找，每个候选都给前后差。
function downloadDeltas(before, after, targets) {
  const pick = (rec, where, t) => {
    if (where === 'list') return (rec.releases || []).find(x => x.id === String(t.releaseId))?.n || null;
    const d = (rec.details || []).find(x => x.id === String(t.releaseId));
    return d ? (where === 'detail' ? d.n : where === 'pkSum' ? d.pkSum : d.pk) : null;
  };
  const cands = [];
  for (const where of ['pk', 'pkSum', 'detail', 'list']) {
    const keys = new Set();
    for (const t of targets) for (const k of Object.keys(pick(after, where, t) || {})) if (/download/i.test(k)) keys.add(k);
    for (const key of keys) {
      const per = targets.map(t => { const b = pick(before, where, t)?.[key], a = pick(after, where, t)?.[key];
        return { version: t.version, before: Number.isFinite(b) ? b : null, after: Number.isFinite(a) ? a : null, delta: Number.isFinite(a) && Number.isFinite(b) ? a - b : null }; });
      cands.push({ where, key, complete: per.every(x => x.delta != null), per });
    }
  }
  // 12-17 绿区实测：内源版本列表、单版详情、附件上都没有下载量字段，只有项目详情的 projectDownloads（全项目合计）。
  // 认不出分版本字段时退到项目合计：跨过 N 个已发布版本各 +want，合计应 +N×want（scale=N）。
  if (!cands.some(c => c.complete)) {
    const b = before.proj?.numeric?.projectDownloads, a = after.proj?.numeric?.projectDownloads;
    if (Number.isFinite(a) && Number.isFinite(b)) cands.push({ where: 'proj', key: 'projectDownloads', complete: true, scale: targets.length,
      per: [{ version: `项目合计(${targets.length}版)`, before: b, after: a, delta: a - b }] });
  }
  return cands;
}
const okDelta = (cand, want) => !!(cand && cand.complete && cand.per.every(x => x.delta === want * (cand.scale || 1)));
const atLeast = (cand, want) => !!(cand && cand.complete && cand.per.every(x => x.delta >= want * (cand.scale || 1)));
const bestCand = (cands, want) => cands.find(c => okDelta(c, want)) || cands.find(c => atLeast(c, want)) || cands.find(c => c.complete) || cands[0] || null;
// rc：正好 = 0；比预期多 = 2（全站计数，可能有他人同时访问/下载）；少或读不到 = 1。
const rcOf = (delta, want) => (delta === want ? 0 : Number.isFinite(delta) && delta > want ? 2 : 1);
const rcCand = (cand, want) => (okDelta(cand, want) ? 0 : atLeast(cand, want) ? 2 : 1);
const noise = rc => (rc === 2 ? '（多出的可能来自他人，未能独立确证）' : '');
// 服务端计数可能稍有延迟：差值不够时隔 20 秒再读，最多 3 次。
async function readAfter(label, targets, done) {
  let rec = null;
  for (let i = 0; i < 3; i += 1) {
    if (i) await sleep(20000);
    rec = await readCounts(`${label}${i ? `（第 ${i + 1} 次）` : ''}`, targets);
    if (!rec.ok || done(rec)) break;
  }
  return rec;
}

// ---------------------------------------------------------------- 隔离 Hub
let hub = null, c = null;
const state = () => c.eval('window.__appUpdate && window.__appUpdate.state()').catch(() => null);
const waitState = async (pred, ms) => { let s = null; for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) { s = await state(); if (s && pred(s)) return s; } return s; };
const brief = s => s ? { phase: s.phase, current: s.current, latest: s.latest && s.latest.version, plan: s.plan && s.plan.kind, portable: !!(s.plan && s.plan.portable), openxRecord: s.openxRecord || null, error: s.error || null } : null;
const ipc = (ch, ...a) => c.eval(`(async () => await require('electron').ipcRenderer.invoke(${j(ch)}${a.map(x => ', ' + j(x)).join('')}))()`);
const diag = () => ipc('app-update:openx-record-diagnostics').catch(e => ({ error: String(e && e.message || e) }));
const clickMenu = async () => {
  for (const end = Date.now() + 30000; Date.now() < end; await sleep(500)) {
    const ok = await c.eval(`(() => { const el = document.getElementById('options-check-update'); if (!el) return false; el.click(); return true; })()`).catch(() => false);
    if (ok) return true;
  }
  return false;
};
const shot = async name => {
  try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(out, `20261217-count-real-${name}.png`); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); report.screenshots.push(file); } catch {}
};
// 浏览记账跑完：viewStats.attempted 涨了且这一趟有了终态（lastAt 晚于点击）。
const waitView = async (beforeAttempted, clickedAt, ms = 180000) => {
  let d = null;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1500)) {
    d = await diag();
    const vs = d && d.viewStats || {};
    if ((vs.attempted || 0) > beforeAttempted && vs.lastAt && Date.parse(vs.lastAt) >= clickedAt - 1000 && vs.lastStatus) return d;
  }
  return d;
};
async function startHub(version, label) {
  const markerFile = path.join(entry, 'community-edition.json');
  const orig = fs.readFileSync(markerFile);
  fs.writeFileSync(markerFile, j({ ...JSON.parse(orig.toString('utf8').replace(/^﻿/, '')), version }, null, 2));
  try {
    hub = await launchIsolatedHub({ dataDir: path.join(root, 'data-' + label), port, windowMode: 'hidden', label: 'count-' + label, executablePath: exe, entryPath: entry, cwd: path.dirname(exe),
      extraEnv: { AI_HUB_WORKSPACE_ROOT: path.join(root, 'work'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0',
        // 记账本身是被测对象：hub-launcher 默认把 AI_HUB_OPENX_RECORD 设 0（12-15 #1737），这里传空串＝按产品默认开着。
        // 12-17 前两轮漏了这一项，Hub 根本没记账，读到的变化全是他人。
        AI_HUB_OPENX_RECORD: '', AI_HUB_OPENX_HISTORY_BACKFILL: '0', AI_HUB_OPENX_COMPONENT_BACKFILL: '0', AI_HUB_UPDATE_PROGRESS_UI: '0', AI_HUB_UPDATE_PORTABLE: '0' } });
  } finally { fs.writeFileSync(markerFile, orig); }
  report.pids.push(hub.pid);
  c = await connectFirstPage(hub);
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
  await waitState(s => !!s, 60000);
  const cur = (await state())?.current || null;
  check(`隔离 Hub 按 v${version} 运行（${label}）`, cur === version, { current: cur });
  // 下载到「已就绪」后退出时不静默替换隔离副本。
  await ipc('app-update:set-quiet', false).catch(() => {});
  return cur === version;
}
async function stopHub() {
  if (c) await c.close().catch(() => {});
  if (hub) await gracefulQuit(hub).catch(() => {});
  c = null; hub = null;
  await sleep(2000);
}

async function main() {
  if (!readOnly && (!exe || !fs.existsSync(exe))) throw Error('缺 --exe');
  // 0. 真实 Pages 索引：最新公开版、(from, 最新] 内实际发布过的版本（与 Hub 记账同一个函数 rangeReleases）。
  const pages = await ox.loadPages({ fetchImpl: fetch, env: { ...process.env, AI_HUB_OPENX: '1' }, timeoutMs: 15000 });
  const all = backfill.allPublicReleases(pages);
  if (!all.length) throw Error('真实索引里没有公开版程序发布');
  const latest = all[0].version;
  const from = arg('--from') || `${parts(latest)[0]}.${parts(latest)[1]}.342`;
  const span = backfill.rangeReleases(pages, from, latest).sort((a, b) => cmpV(a.version, b.version));
  const lp = parts(from), np = parts(latest);
  const missing = [];
  if (lp[0] === np[0] && lp[1] === np[1]) for (let k = lp[2] + 1; k <= np[2]; k += 1) { const v = `${lp[0]}.${lp[1]}.${k}`; if (!span.some(x => x.version === v)) missing.push(v); }
  report.versions = { latest, from, n: span.length, span: span.map(x => x.version), notPublished: missing };
  log('版本', report.versions);
  const targets = span.map(x => ({ version: x.version, releaseId: x.releaseId, packageId: x.packageId }));

  const pre = (!only || only === 'token') ? await readCounts('取口令前', targets) : null;
  if (!only || only === 'token') {
    tokenCache.clear();
    const opened = [];
    const cred = createOpenxCredential({ env: { ...process.env, AI_HUB_OPENX_LOGIN_LIST: '1' }, logger: { info() {}, warn() {}, error() {} },
      silentAuth: null, w3Center: () => null, enabled: () => true,
      runInEdge: o => { opened.push(o.url); return capture.runInEdge(o); } });
    const t1 = Date.now();
    const tok = await cred.getToken({ reason: 'e2e-count', interactive: true });
    const dg = cred.diagnostics();
    const homeOnly = opened.length > 0 && opened.every(u => u === SITE);
    const res = { ok: !!tok, via: dg.last.via, reason: dg.last.reason, tookMs: Date.now() - t1, openedHomeOnly: homeOnly, opened: opened.map(u => { try { const x = new URL(u); return x.pathname; } catch { return '?'; } }) };
    tokenCache.clear();
    check(`① 借登录开站点首页取到口令：${tok ? 'ok' : '失败 ' + res.reason}（${res.via || '-'}，${Math.round(res.tookMs / 1000)} 秒）`, !!tok && homeOnly, res);
    item('token', tok && homeOnly ? 0 : 1, res);
  }

  const before0 = await readCounts('基线', targets);
  if (pre && pre.ok && before0.ok && pre.views != null && before0.views != null) {
    const dv = before0.views - pre.views;
    // 只记录不判失败：全站浏览量在这段时间里也可能被别人加上去。
    log(`① 开站点首页取口令前后浏览量 ${pre.views} → ${before0.views}（差 ${dv}，应为 0${dv > 0 ? '，多出的可能来自他人' : ''}）`);
    if (report.items.token) report.items.token.viewDeltaByToken = dv;
  }
  if (readOnly) { item('read', before0.ok ? 0 : 1, { views: before0.views, downloads: downloadDeltas(before0, before0, targets).map(x => ({ where: x.where, key: x.key, values: x.per.map(p => [p.version, p.after]) })) }); return; }
  const countsOk = before0.ok && before0.views != null;
  if (!countsOk) log('读不到计数：②③ 只能验证请求发出且返回成功（看 Hub 记账诊断）', { reason: before0.reason, projKeys: before0.proj && before0.proj.keys });

  // ② 已是最新时点 1 次「检查更新」：浏览 +1，下载量不变。
  let base = before0;
  if (!only || only === 'view') {
    await startHub(latest, 'view');
    const d0 = await diag();
    check('记账开关按产品默认开着（不是测试默认的关）', !!(d0 && d0.enabled), JSON.stringify({ enabled: d0 && d0.enabled, active: d0 && d0.active }));
    const att0 = (d0.viewStats && d0.viewStats.attempted) || 0;
    const clickedAt = Date.now();
    check('② 设置菜单「检查更新」已点击', await clickMenu());
    const s = await waitState(st => ['none', 'error', 'available'].includes(st.phase), 90000);
    check(`② 显示已是最新 v${latest}，不下载`, s && s.phase === 'none', brief(s));
    const d1 = await waitView(att0, clickedAt);
    const vs = (d1 && d1.viewStats) || {};
    const sent = vs.lastStatus === 'recorded' && (vs.succeeded || 0) >= 1;
    log('② Hub 浏览记账', { viewStats: vs });
    await shot('2-latest');
    await stopHub();
    if (countsOk) {
      const after = await readAfter('② 之后', targets, r => r.views != null && r.views - base.views >= 1);
      const dv = after.ok && after.views != null ? after.views - base.views : null;
      const dd = after.ok ? downloadDeltas(base, after, targets) : [];
      const dc = bestCand(dd, 0);
      const rv = rcOf(dv, 1), rd = dc ? rcCand(dc, 0) : 1;
      check(`② 浏览量 +1（${base.views} → ${after.views ?? '?'}，差 ${dv ?? '?'}）${noise(rv)}`, rv === 0 || (rv === 2 && sent), { dv, sent, viewStats: vs });
      check(`② 各版本下载量不变（${dc ? dc.where + '.' + dc.key : '没认出下载量字段'}）${noise(rd)}`, rd !== 1, dc);
      item('view', rv === 1 || rd === 1 ? 1 : Math.max(rv, rd), { viewsBefore: base.views, viewsAfter: after.views, delta: dv, hubSent: sent, viewStats: vs, downloadField: dc && `${dc.where}.${dc.key}`,
        downloadsUnchanged: rd === 0 });
      if (after.ok) base = after;
    } else {
      check(`② 只能验证请求发出且返回成功：浏览记账 ${vs.lastStatus || '无终态'}（${vs.lastMethod || '-'}）`, sent, vs);
      item('view', sent ? 2 : 1, { unverifiable: '读不到计数，只能验证请求发出且返回成功', hubSent: sent, viewStats: vs });
    }
  }

  // ③ 伪装成 from 版点 1 次「检查更新」→ 下载最新版到已就绪：跨过的每个已发布版本下载量 +1，浏览 +1。
  if (!only || only === 'download') {
    await startHub(from, 'download');
    const d0 = await diag();
    check('记账开关按产品默认开着（不是测试默认的关）', !!(d0 && d0.enabled), JSON.stringify({ enabled: d0 && d0.enabled, active: d0 && d0.active }));
    const att0 = (d0.viewStats && d0.viewStats.attempted) || 0;
    const clickedAt = Date.now();
    check('③ 设置菜单「检查更新」已点击', await clickMenu());
    let s = await waitState(st => (st.latest && st.latest.version === latest) || st.phase === 'error', 120000);
    check(`③ 查到 v${latest}（计划 ${s && s.plan && s.plan.kind || '-'}）`, !!(s && s.latest && s.latest.version === latest), brief(s));
    s = await waitState(st => st.phase === 'ready' || st.phase === 'error' || (st.phase === 'available' && st.plan && st.plan.portable), downloadWaitMs);
    check(`③ v${latest} 下载校验到已就绪（未重启）`, s && s.phase === 'ready', brief(s));
    // 下载量记账（界面「已计入」）有终态：recorded / partial / failed。
    s = await waitState(st => st.openxRecord && st.openxRecord.status && st.openxRecord.status !== 'pending', 240000);
    const rec = s && s.openxRecord || null;
    const d1 = await waitView(att0, clickedAt);
    const vs = (d1 && d1.viewStats) || {};
    log('③ Hub 记账', { openxRecord: rec, stats: d1 && d1.stats, viewStats: vs });
    await c.eval('window.__appUpdate.open()').catch(() => {}); await sleep(600);
    await shot('3-ready');
    const hubOk = !!(rec && rec.status === 'recorded');
    let manual = null;
    if (wantManual && hubOk) {
      const st = await state();
      const meta = (st && st.fullPackage && st.fullPackage.version === latest) ? st.fullPackage : { version: latest };
      manual = await ipc('app-update:record-manual', meta).catch(e => ({ status: 'error', reason: String(e && e.message || e) }));
      log('④ 手动完整包记账', manual);
    }
    await stopHub();
    if (countsOk) {
      const want = 1 + (manual && manual.status === 'recorded' ? 1 : 0);
      const after = await readAfter('③ 之后', targets, r => atLeast(bestCand(downloadDeltas(base, r, targets), want), want));
      const dd = after.ok ? downloadDeltas(base, after, targets) : [];
      const dc = bestCand(dd, want);
      const dv = after.ok && after.views != null && base.views != null ? after.views - base.views : null;
      const perLine = dc ? dc.per.map(x => `${x.version.split('.').pop()}:${x.before}→${x.after}`).join(' ') : '没认出下载量字段';
      const rd = dc ? rcCand(dc, want) : 1, rv = rcOf(dv, 1);
      check(`③ ${targets.length} 个已发布版本下载量各 +${want}${manual ? '（含④手动 +1）' : ''}：${perLine}${noise(rd)}`, rd === 0 || (rd === 2 && hubOk), { field: dc && `${dc.where}.${dc.key}`, cands: dd.map(x => ({ where: x.where, key: x.key, deltas: x.per.map(p => p.delta) })) });
      check(`③ 浏览量 +1（差 ${dv ?? '?'}）${noise(rv)}`, rv === 0 || (rv === 2 && vs.lastStatus === 'recorded'), { dv, viewStats: vs });
      item('download', rd === 2 && !hubOk ? 1 : rd, { n: targets.length, span: targets.map(t => t.version), notPublished: report.versions.notPublished, want, field: dc && `${dc.where}.${dc.key}`,
        per: dc && dc.per, viewDelta: dv, viewRc: rv, hubRecord: rec, manual });
      if (manual) item('manual', manual.status === 'recorded' && rd !== 1 ? rd : 1, { hub: manual, note: '与③合并读数：每版应 +2' });
    } else {
      const n = rec && Number(rec.count);
      check(`③ 只能验证请求发出且返回成功：下载记账 ${rec ? rec.status : '无终态'}，记上 ${Number.isFinite(n) ? n : '?'}/${targets.length}`, hubOk, rec);
      item('download', hubOk ? 2 : 1, { unverifiable: '读不到计数，只能验证请求发出且返回成功', hubRecord: rec, n: targets.length, manual });
    }
  }
}

main().catch(error => { report.error = String(error.stack || error); console.error(error); })
  .finally(async () => {
    await stopHub().catch(() => {});
    report.passed = !report.error && report.checks.length > 0 && report.checks.every(x => x.ok);
    report.finishedAt = new Date().toISOString();
    const v = report.versions || {};
    const rc = k => (report.items[k] ? report.items[k].rc : '-');
    const it = report.items;
    report.oneLine = `count-real passed=${report.passed} span=${v.from || '?'}->${v.latest || '?'} N=${v.n ?? '?'} notPublished=${(v.notPublished || []).join(',') || '-'}`
      + ` | ①token rc=${rc('token')} via=${it.token ? it.token.via || '-' : '-'}`
      + ` | ②view rc=${rc('view')} ${it.view ? `${it.view.viewsBefore ?? '?'}→${it.view.viewsAfter ?? '?'}` : ''}`
      + ` | ③download rc=${rc('download')} field=${it.download ? it.download.field || '-' : '-'} want=+${it.download ? it.download.want ?? '?' : '?'}`
      + ` ${it.download && it.download.per ? it.download.per.map(x => `${x.version.split('.').pop()}:${x.before ?? '?'}→${x.after ?? '?'}`).join(' ') : ''}`
      + ` view差=${it.download ? it.download.viewDelta ?? '?' : '?'}`
      + ` | ④manual rc=${rc('manual')}` + (report.error ? ` | error=${report.error.split('\n')[0].slice(0, 160)}` : '');
    save();
    try { fs.writeFileSync(path.join(keepDir, '20261217-count-oneline.txt'), report.oneLine + '\n'); } catch {}
    console.log(report.oneLine);
    console.log('REPORT ' + path.join(out, 'report.json'));
    process.exit(report.passed ? 0 : 1);
  });
