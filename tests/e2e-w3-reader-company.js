'use strict';
// w3 只读取数的公司真机隔离实测（2026-12-08，绿区 / 黄区）：真门户、真 xGate、真 Edge；隔离数据目录（全新 Hub 专用资料），
//   R0 登录中心（管道模式）静默确认：全新资料靠 xGate 免密能否登上；
//   R1 门户首页（网页）经登录中心读取；R2 同一实例温热再读；R3 门户接口地址（JSON）读取；R4 同公司另一子站读取；
//   Q1 对照：旧路线端口模式（launchHeadlessEdge 冷启动、空白资料）读门户首页的耗时。
// 用法：node tests/e2e-w3-reader-company.js [--skip-port]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-reader-co-m2-'));
process.env.CLAUDE_HUB_DATA_DIR = path.join(ROOT, 'data');
fs.mkdirSync(process.env.CLAUDE_HUB_DATA_DIR, { recursive: true });
delete process.env.ELECTRON_RUN_AS_NODE;

const { createW3LoginCenter } = require('../main/w3-login-center');
const { runInEdge } = require('../main/company-edge-capture');
const { W3Reader, EXTRACT_SCRIPT, readyPattern } = require('../core/w3-reader/service');
const domain = require('../core/company-domain').knownDomain(process.env.CLAUDE_HUB_DATA_DIR).domain;
const portalUrl = require('../core/company-w3/service').portalUrl(domain);
const site = sub => `https://${sub}.${domain}/`;

const quiet = { log() {}, warn() {}, error() {} };
const results = [];
const record = (name, pass, ms, evidence) => { const r = { case: name, pass: !!pass, ms, ...evidence }; results.push(r); console.log(JSON.stringify(r)); };
const brief = r => ({ ok: !!r.ok, via: r.via || '', code: r.code || '', chars: r.totalChars || 0, ...(r.ok ? {} : { err: String(r.message || '').split(domain).join('<d>').slice(0, 50) }) });

(async () => {
  const hard = setTimeout(() => { console.log(JSON.stringify({ summary: 'TIMEOUT', passed: results.filter(r => r.pass).length, total: results.length })); process.exit(2); }, 600000);
  const center = createW3LoginCenter({ dataDir: process.env.CLAUDE_HUB_DATA_DIR, portalUrl: () => portalUrl, logger: quiet });
  const noWeclaw = new W3Reader({ dataDir: process.env.CLAUDE_HUB_DATA_DIR, center: () => center, domain: () => domain, runInEdge, logger: quiet });
  try {
    let t = Date.now();
    const st = await center.check({ reason: 'user' });
    record('R0 center check (pipe)', st.state === 'ok', Date.now() - t, { state: st.state, reason: st.reason || '', hasDomain: !!domain });
    const loggedIn = st.state === 'ok';

    let r = await noWeclaw.read({ url: portalUrl, maxChars: 30000, callerSessionId: 'e2e' });
    record('R1 portal page via center', loggedIn ? r.ok && r.via === 'center' && r.totalChars > 200 : r.code === 'need-login', r.tookMs, brief(r));
    r = await noWeclaw.read({ url: portalUrl, maxChars: 30000, callerSessionId: 'e2e' });
    record('R2 warm second read', loggedIn ? r.ok : r.code === 'need-login', r.tookMs, brief(r));
    r = await noWeclaw.read({ url: new URL('/service/rest/task/getappinfocount?lan=cn&type=2', portalUrl).toString(), callerSessionId: 'e2e' });
    record('R3 portal JSON api via center', loggedIn ? r.ok && r.via === 'center' : r.code === 'need-login', r.tookMs, brief(r));
    r = await noWeclaw.read({ url: site('3ms'), callerSessionId: 'e2e' });
    record('R4 another company site (3ms)', loggedIn ? r.ok : r.code === 'need-login', r.tookMs, brief(r));

    const weclaw = require('../core/weclaw-fetch').sharedWeclawFetch();
    const online = await weclaw.online().catch(() => false);
    if (online) {
      const withWeclaw = new W3Reader({ dataDir: process.env.CLAUDE_HUB_DATA_DIR, center: () => center, weclaw, domain: () => domain, runInEdge, logger: quiet });
      r = await withWeclaw.read({ url: portalUrl, callerSessionId: 'e2e' });
      record('R5 portal page via employee assistant', r.ok, r.tookMs, brief(r));
    } else record('R5 employee assistant (not online here, skipped)', true, 0, { skipped: true, reason: weclaw.status().reason || '' });

    t = Date.now();
    r = await noWeclaw.read({ url: 'https://www.example.org/', callerSessionId: 'e2e' });
    record('R6 public address rejected', !r.ok && r.code === 'not-company', Date.now() - t, brief(r));

    try { await center.stop?.(); } catch { /* 已停 */ }
    if (!process.argv.includes('--skip-port')) {
      t = Date.now();
      const q = await runInEdge({ url: portalUrl, readyUrl: readyPattern(domain), script: EXTRACT_SCRIPT, copyLoginState: false, timeoutMs: 90000, tag: 'hub-w3-reader-e2e', logger: quiet });
      record('Q1 legacy port-mode cold read (blank profile)', q.ok && (q.value?.text || '').length > 200, Date.now() - t, { ok: q.ok, needsLogin: !!q.needsLogin, chars: (q.value?.text || '').length, err: String(q.error || '').slice(0, 40) });
    }
  } catch (error) {
    record('fatal', false, 0, { error: String(error?.message || error).slice(0, 200) });
  } finally {
    try { await center.stop?.(); } catch { /* 已停 */ }
    clearTimeout(hard);
    const pass = results.every(r => r.pass);
    console.log(JSON.stringify({ summary: pass ? 'PASS' : 'FAIL', passed: results.filter(r => r.pass).length, total: results.length }));
    setTimeout(() => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Edge 刚退，下次清 */ } process.exit(pass ? 0 : 1); }, 3000);
  }
})();
