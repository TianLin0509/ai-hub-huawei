'use strict';
// 新手 w3 兜底链 真机验收（2026-12-09，设计稿 B v2 §8）：在公司电脑上，用全新的空白数据目录跑真实的 w3 登录中心
// （真管道 Edge、真门户、真 xGate），按三种环境各走一遍「新手来源」的登录链：
//   xgate    有 xGate：第 ① 步免密应直接登上，不打开浏览器
//   noxgate  无 xGate（测试钩子屏蔽登录中心 Edge 里的免密请求）：① 失败 → ② 日常浏览器回传（用一个无头 Edge + 空白资料充当用户的浏览器）→ 登上
//   noedge   Edge 不可用（在启动层注入「本机没有找到 Edge」，与真缺 Edge 时 w3-edge-pipe 抛出的报错一致）：应就地出结论 no-edge，不打开浏览器
// 全程无窗口（登录小窗走测试钩子无头）；每种环境结束删临时目录。只输出一行小 JSON：结果、各步、耗时，不含任何 Cookie、网址或账号。
//   node tests/real-w3-newbie-chain.js [--envs xgate,noxgate,noedge] [--runs 1]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createW3LoginCenter } = require('../main/w3-login-center');
const DOMAIN = require('../core/company-domain').DEFAULT_DOMAIN;
const chainDiag = require('../core/w3-login/chain-diag');

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const ENVS = String(opt('--envs', 'xgate,noxgate,noedge')).split(',').filter(Boolean);
const RUNS = Math.max(1, Math.min(5, Number(opt('--runs', 1)) || 1));
const EDGE = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
  .filter(Boolean).map(d => path.join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(f => fs.existsSync(f));

async function once(kind) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w3chain-real-'));
  const dataDir = path.join(root, 'data'); fs.mkdirSync(dataDir, { recursive: true });
  const userBrowserDir = path.join(root, 'user-browser');
  let userBrowser = null, opened = 0;
  const env = { ...process.env, AI_HUB_W3_TEST_LOGIN_HEADLESS: '1', ...(kind === 'noxgate' ? { AI_HUB_W3_TEST_BLOCK_XGATE: '1' } : {}) };
  delete env.AI_HUB_W3_BROWSER_LOGIN;
  const center = createW3LoginCenter({
    dataDir, env, testHooks: true, logger: { info() {}, warn() {} },
    portalUrl: () => `https://w3.${DOMAIN}/`,
    // Edge 不可用：启动层抛「本机没有找到 Edge」（与 w3-edge-pipe 真缺 Edge 时一致），前置检查也按「找不到」答。
    ...(kind === 'noedge' ? { launchBrowser: async () => { throw new Error('本机没有找到 Edge'); }, edgePrecheck: () => 'no-edge' } : {}),
    // 充当用户的日常浏览器：无头 Edge + 空白资料，打开回调地址后走公司登录页（公司网络里由 xGate 免密完成「用户登录」）。
    openExternal: async url => {
      opened += 1;
      userBrowser = spawn(EDGE, ['--headless=new', `--user-data-dir=${userBrowserDir}`, '--no-first-run', '--no-default-browser-check',
        '--disable-features=LocalNetworkAccessChecks', url], { windowsHide: true, stdio: 'ignore' });
    },
  });
  const t0 = Date.now();
  const seen = new Set();
  const tick = setInterval(() => { const s = center.status(); if (s.reason) seen.add(s.reason); }, 100);
  try {
    const st = center.login({ source: 'onboarding' });
    const r = await Promise.race([center._loginPromise(), new Promise(res => setTimeout(() => res({ timeout: true }), 8 * 60000))]);
    const last = chainDiag.read(dataDir).pop() || {};
    return { env: kind, steps0: st.chain && st.chain.steps, state: r.state || (r.timeout ? 'timeout' : ''), reason: r.reason || '', lastStep: r.chain && r.chain.lastStep, xgate: r.xgate,
      ms: Date.now() - t0, opened, diag: (last.steps || []).map(s => `${s.step}:${s.outcome}:${s.reason}:${s.ms}`), reasons: [...seen].slice(0, 8) };
  } finally {
    clearInterval(tick);
    try { await center.stop(); } catch { /* */ }
    try { userBrowser && userBrowser.kill(); } catch { /* 已退出 */ }
    await new Promise(r => setTimeout(r, 2000));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Edge 仍占用就留给系统清 */ }
  }
}

const EXPECT = {
  xgate: r => r.state === 'ok' && r.lastStep === 'xgate' && r.opened === 0,
  noxgate: r => r.state === 'ok' && r.lastStep === 'browser' && r.opened === 1,
  noedge: r => r.state === 'error' && r.reason === 'no-edge' && r.opened === 0 && r.ms < 15000,
};

(async () => {
  const out = { edge: !!EDGE, runs: [] };
  if (!EDGE) { console.log(JSON.stringify(out)); return; }
  for (const kind of ENVS) for (let i = 0; i < RUNS; i += 1) {
    const r = await once(kind);
    r.pass = !!(EXPECT[kind] && EXPECT[kind](r));
    out.runs.push(r);
    console.log(JSON.stringify(r));
  }
  out.summary = ENVS.map(k => `${k} ${out.runs.filter(r => r.env === k && r.pass).length}/${out.runs.filter(r => r.env === k).length}`).join('; ');
  console.log(JSON.stringify({ summary: out.summary }));
})().catch(e => console.log(JSON.stringify({ fatal: String(e && e.message).slice(0, 200) })));
