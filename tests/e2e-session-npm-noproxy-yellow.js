'use strict';
// 会话里 npm 走代理 504 的真机核对（2026-12-22，黄区，经 tests/e2e-isolated-hub.js 当驱动用）：
//   隔离数据目录起已装的 HUB-H（叠本分支代码），开一个 PowerShell 会话，在会话里跑 npm 查官方市场组件版本。
//   会话环境照常继承本机真实 .npmrc（用户配了外网代理、没写 noproxy 的那种），不改 .npmrc、不碰现有会话。
//   先把会话里的 npm_config_noproxy 临时清空跑一次（＝改动前），再原样跑一次（＝改动后）。
//   报告只记退出码、耗时和条目数，不记域名、代理地址和账户名。
//   node tests/e2e-session-npm-noproxy-yellow.js --exe <HUB-H exe> --entry <app dir> --port 19700 --root-file <f>
const fs = require('fs'), path = require('path'), os = require('os');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const exe = arg('--exe'), port = Number(arg('--port', '19700'));
const e2eRoot = process.env.HUB_E2E_ROOT || path.join(os.homedir(), '.hub-e2e-tmp');
fs.mkdirSync(e2eRoot, { recursive: true });
const root = fs.mkdtempSync(path.join(e2eRoot, 'hubsess-npmnp-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const out = path.join(root, 'out'), dataDir = path.join(root, 'data'), home = path.join(root, 'home'), work = path.join(root, 'work');
for (const d of [out, dataDir, home, work]) fs.mkdirSync(d, { recursive: true });
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const report = { case: 'session-npm-noproxy-yellow', startedAt: new Date().toISOString(), checks: [], pids: [], passed: false };
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); save(); return !!ok; };

let rc = ''; try { rc = fs.readFileSync(path.join(os.homedir(), '.npmrc'), 'utf8'); } catch {}
report.npmrc = { exists: !!rc, proxy: /^\s*(?:https-)?proxy\s*=\s*\S/mi.test(rc), noproxy: /^\s*no-?proxy/mi.test(rc) };
const domain = require('../core/company-domain').DEFAULT_DOMAIN;
const args = require('../core/skill-plaza/agentcenter-cloud').npmInstallArgs(domain);
const psq = s => "'" + String(s).replace(/'/g, "''") + "'";
const cache = path.join(root, 'npm-cache');
// 一条 npm 查询，结果写进文件：退出码、耗时（毫秒）、是否见到 E50x、输出末行是不是版本号
function npmLine(tag, clearNoProxy) {
  const res = path.join(out, tag + '.txt');
  const view = `npm view @aimarket/agentcenter version ${psq(args[3])} ${psq(args[4])} --fetch-retries=0 --cache=${psq(cache)}`;
  const body = `$t0=Get-Date; ${clearNoProxy ? '$keep=$env:npm_config_noproxy; $env:npm_config_noproxy=$null; ' : ''}`
    + `$o = (${view} 2>&1 | Out-String); $c=$LASTEXITCODE; ${clearNoProxy ? '$env:npm_config_noproxy=$keep; ' : ''}`
    + `$ms=[int]((Get-Date)-$t0).TotalMilliseconds; $last=($o -split [char]10 | ? { $_ } | Select-Object -Last 1); `
    + `@{code=$c; ms=$ms; e5xx=[bool]($o -match 'E50[234]'); version=[bool]($o -match '(?m)^\\s*\\d+\\.\\d+\\.\\d+\\s*$'); npmNoProxyEntries=(($env:npm_config_noproxy -split ',') | ? { $_ }).Count; noProxySet=[bool]$env:NO_PROXY} | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 -LiteralPath ${psq(res)}`;
  return { res, line: body + '\r' };
}

let hub = null, c = null;
(async () => {
  try {
    check('黄区 .npmrc 配了外网代理、没写 noproxy（出问题的那种环境）', report.npmrc.proxy && !report.npmrc.noproxy, report.npmrc);
    hub = await launchIsolatedHub({ dataDir, port, windowMode: 'hidden', label: 'session-npm-noproxy', executablePath: exe,
      entryPath: arg('--entry') || path.resolve(__dirname, '..'), cwd: path.dirname(exe), extraEnv: {
        CLAUDE_HUB_HOME_DIR: home, AI_HUB_CODEAGENT_CONFIG_DIR: path.join(home, '.cac'), AI_HUB_CODEAGENT_SERVE: '0',
        CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
        DEEPSEEK_API_KEY: '', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0' } });
    report.pids.push(hub.pid);
    c = await connectFirstPage(hub);
    for (let i = 0; i < 120; i++) { if (await c.eval('!!window.require || !!window.ipcRenderer || typeof require==="function"').catch(() => false)) break; await sleep(500); }
    const sid = await c.eval(`(async()=>{const {ipcRenderer}=require('electron');const r=await ipcRenderer.invoke('create-session',{kind:'powershell',opts:{title:'npm 免代理核对',cwd:${j(work)}}});return r?.id||r?.session?.id||r?.sessionId||null})()`);
    check('开出 PowerShell 会话', !!sid);
    await sleep(6000);
    const send = text => c.eval(`(()=>{const {ipcRenderer}=require('electron');ipcRenderer.send('terminal-input',{sessionId:${j(sid)},data:${j(text)}});return true})()`);
    const wait = async (f, ms) => { for (let t = 0; t < ms; t += 1000) { if (fs.existsSync(f)) { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch {} } await sleep(1000); } return null; };
    const before = npmLine('before', true);
    await send(before.line);
    const b = await wait(before.res, 120000);
    check('改动前（会话里清空 npm_config_noproxy）：npm 查不到组件版本', b && b.code !== 0 && !b.version, b);
    const after = npmLine('after', false);
    await send(after.line);
    const a = await wait(after.res, 120000);
    check('改动后（会话原样）：npm 查到组件版本、几秒内返回', a && a.code === 0 && a.version && a.ms < 15000, a);
    check('会话里 npm_config_noproxy 有内网免代理条目', a && a.npmNoProxyEntries >= 2, a && a.npmNoProxyEntries);
    report.passed = report.checks.every(x => x.ok);
  } catch (e) { report.error = String(e.stack || e.message).slice(0, 800); }
  finally {
    save();
    if (hub) await gracefulQuit(hub).catch(() => {});
    console.log(j(report));
    process.exitCode = report.passed ? 0 : 1;
  }
})();
