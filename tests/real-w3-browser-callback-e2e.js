'use strict';
// 默认浏览器回传 真机端到端（2026-12-09）：在公司电脑上用「无头 Edge + 临时空白资料」充当用户的日常浏览器，
// 走完 本机回调 → 公司登录页（xGate 免密）→ 跳回本机回调 → 门户账号接口核验 整条链路。不弹窗口；临时资料用完删除。
// 只输出一行小 JSON（结果、耗时、带回的 Cookie 名），不含任何 Cookie 值。
//   node tests/real-w3-browser-callback-e2e.js [--runs 3] [--browser edge|chrome] [--lna on|off]
// 2026-12-14：加 --browser chrome 用真 Chrome 充当日常浏览器（「用 Chrome 登录」按钮）；--lna on 不关本机网络访问检查，
//   和用户日常 Chrome 一致（默认 off 保持原用法）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const L2 = require('../core/w3-login/local-callback');
const DOMAIN = require('../core/company-domain').DEFAULT_DOMAIN;

const argv = process.argv.slice(2);
const runs = Math.max(1, Math.min(10, Number(argv[argv.indexOf('--runs') + 1]) || 3));
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const BROWSER = arg('--browser', 'edge') === 'chrome' ? 'chrome' : 'edge';
const LNA_ON = arg('--lna', 'off') === 'on';
const SUB = BROWSER === 'chrome' ? ['Google', 'Chrome', 'Application', 'chrome.exe'] : ['Microsoft', 'Edge', 'Application', 'msedge.exe'];
const EDGE = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
  .filter(Boolean).map(d => path.join(d, ...SUB)).find(f => fs.existsSync(f));

async function once() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3cb-'));
  let child = null;
  const t0 = Date.now();
  try {
    const r = await L2.startLocalCallbackLogin({ userInitiated: true, domain: DOMAIN, timeoutMs: 60000,
      openExternal: async url => {
        child = spawn(EDGE, ['--headless=new', `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check',
          ...(LNA_ON ? [] : ['--disable-features=LocalNetworkAccessChecks']), url], { windowsHide: true, stdio: 'ignore' });
      } });
    const names = (r.cookies || []).map(c => c.name); const httpOnlyAll = (r.cookies || []).every(c => c.httpOnly);
    return { result: `${r.outcome}:${r.reason || 'ok'}`, ms: Date.now() - t0, hits: r.hits, cookieN: names.length, names, httpOnlyAll,
      sso: names.filter(n => /^(hwsso_login|login_sid|hwssot3|x_sso_token)$/.test(n)) };
  } finally {
    try { child && child.kill(); } catch { /* 已退出 */ }
    await new Promise(r => setTimeout(r, 1500));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Edge 仍占用就留给系统清 */ }
  }
}

// --matrix：一次跑 edge(lna off，对照) / chrome(lna on，和日常一致) / chrome(lna off，定位用)，各 --runs 次，输出一行 JSON。
if (argv.includes('--matrix')) {
  const { execFileSync } = require('child_process');
  const runsArg = String(runs);
  const one = (b, l) => { try { const txt = execFileSync(process.execPath, [__filename, '--runs', runsArg, '--browser', b, '--lna', l], { windowsHide: true, encoding: 'utf8', timeout: 10 * 60000 }); const lines = txt.trim().split(String.fromCharCode(10)); return JSON.parse(lines[lines.length - 1]); } catch (e) { return { browser: b, lna: l, fatal: String(e && e.message).slice(0, 200) }; } };
  console.log(JSON.stringify({ matrix: [one('edge', 'off'), one('chrome', 'on'), one('chrome', 'off')] }));
  return;
}

(async () => {
  const out = { browser: BROWSER, lna: LNA_ON ? 'on' : 'off', exe: EDGE ? path.basename(EDGE) : '', version: '', edge: !!EDGE, dns: (await L2.checkLocalhostDns({ domain: DOMAIN })).ok, runs: [] };
  if (!EDGE || !out.dns) { console.log(JSON.stringify(out)); return; }
  for (let i = 0; i < runs; i += 1) out.runs.push(await once());
  out.success = `${out.runs.filter(r => r.result === 'ok:ok').length}/${runs}`;
  console.log(JSON.stringify(out));
})().catch(e => console.log(JSON.stringify({ fatal: String(e && e.message).slice(0, 200) })));
