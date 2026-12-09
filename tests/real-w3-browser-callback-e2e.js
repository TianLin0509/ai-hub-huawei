'use strict';
// 默认浏览器回传 真机端到端（2026-12-09）：在公司电脑上用「无头 Edge + 临时空白资料」充当用户的日常浏览器，
// 走完 本机回调 → 公司登录页（xGate 免密）→ 跳回本机回调 → 门户账号接口核验 整条链路。不弹窗口；临时资料用完删除。
// 只输出一行小 JSON（结果、耗时、带回的 Cookie 名），不含任何 Cookie 值。
//   node tests/real-w3-browser-callback-e2e.js [--runs 3]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const L2 = require('../core/w3-login/local-callback');
const DOMAIN = require('../core/company-domain').DEFAULT_DOMAIN;

const argv = process.argv.slice(2);
const runs = Math.max(1, Math.min(10, Number(argv[argv.indexOf('--runs') + 1]) || 3));
const EDGE = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
  .filter(Boolean).map(d => path.join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(f => fs.existsSync(f));

async function once() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3cb-'));
  let child = null;
  const t0 = Date.now();
  try {
    const r = await L2.startLocalCallbackLogin({ userInitiated: true, domain: DOMAIN, timeoutMs: 60000,
      openExternal: async url => {
        child = spawn(EDGE, ['--headless=new', `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check',
          '--disable-features=LocalNetworkAccessChecks', url], { windowsHide: true, stdio: 'ignore' });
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

(async () => {
  const out = { edge: !!EDGE, dns: (await L2.checkLocalhostDns({ domain: DOMAIN })).ok, runs: [] };
  if (!EDGE || !out.dns) { console.log(JSON.stringify(out)); return; }
  for (let i = 0; i < runs; i += 1) out.runs.push(await once());
  out.success = `${out.runs.filter(r => r.result === 'ok:ok').length}/${runs}`;
  console.log(JSON.stringify(out));
})().catch(e => console.log(JSON.stringify({ fatal: String(e && e.message).slice(0, 200) })));
