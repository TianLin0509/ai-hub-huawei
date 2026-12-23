'use strict';
require('./helpers/no-real-credentials').refuseRealCredentialRun(module, '复制的是本机真实 ~/.cac.json；改成指向原目录或替身前停用。');
// 卡片成员专用 serve「带用户 MCP」的内存探针（2026-12-05）：serve 照读用户目录 ~/.cac.json 顶层登记的 MCP，
// 每个成员 serve 都会各起一份。这里用影子用户目录（真实 .cac.json 去掉 mcpServers 的副本，core/codeagent-serve.js prepareShadowHome）
// 分别登记 0 个、3 个常见形态的 node stdio MCP（仓库里自带的 3 个，启动后挂着等请求，与常见用户 MCP 同形态），
// 量空闲、答完一轮后的进程树内存，以及 3 个成员 serve 都带 3 个 MCP 时的合计。只输出数字。
//   node tests/e2e-serve-mcp-mem-probe.js --out <目录> [--model deepseek-v4.1-flash-1017 --provider w3]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
const outDir = path.resolve(arg('--out', path.join(os.tmpdir(), 'serve-mcp-mem-probe')));
const MODEL = arg('--model', 'deepseek-v4.1-flash-1017');
const PROVIDER = arg('--provider', 'w3');
fs.mkdirSync(outDir, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const realHome = (() => { try { return os.userInfo().homedir; } catch { return os.homedir(); } })();
for (const key of Object.keys(process.env)) if (/^CODEAGENT_HUB_|^CLAUDE_HUB_/.test(key)) delete process.env[key];
const realEnv = { ...process.env, USERPROFILE: realHome, HOME: realHome };
const caConfig = require('../core/codeagent-config').resolveCodeAgentConfig(realEnv);
const serve = require('../core/codeagent-serve');
const { acquireMemberHost, shutdownHosts } = require('../core/codeagent-serve-host');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpmem-'));
const summary = { startedAt: new Date().toISOString(), cases: {}, errors: [] };
const save = () => fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));

function treeMem(pid) {
  if (!pid) return null;
  const ps = `$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,PrivatePageCount; ` +
    `$ids = New-Object System.Collections.Generic.HashSet[int]; [void]$ids.Add(${Number(pid)}); $grew=$true; ` +
    `while($grew){$grew=$false; foreach($p in $all){ if(-not $ids.Contains([int]$p.ProcessId) -and $ids.Contains([int]$p.ParentProcessId)){[void]$ids.Add([int]$p.ProcessId); $grew=$true} } }; ` +
    `$s = $all | Where-Object { $ids.Contains([int]$_.ProcessId) }; ` +
    `'{0} {1} {2}' -f $ids.Count, [math]::Round(($s | Measure-Object WorkingSetSize -Sum).Sum/1MB), [math]::Round(($s | Measure-Object PrivatePageCount -Sum).Sum/1MB)`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { encoding: 'utf8', timeout: 90000, windowsHide: true });
  const parts = String(r.stdout || '').trim().split(/\s+/).slice(-3).map(Number);
  return parts.length === 3 && parts.every(Number.isFinite) ? { procs: parts[0], wsMb: parts[1], privMb: parts[2] } : null;
}

// 影子用户目录：真实 .cac.json 去掉 mcpServers，再登记给定的 MCP。
function shadowHome(name, mcpServers) {
  const dir = path.join(root, 'home-' + name);
  fs.mkdirSync(dir, { recursive: true });
  let state = {};
  try { state = JSON.parse(fs.readFileSync(path.join(realHome, '.cac.json'), 'utf8').replace(/^﻿/, '')); } catch { state = {}; }
  const body = { ...serve.stripMcpServers(state && typeof state === 'object' ? state : {}), mcpServers };
  fs.writeFileSync(path.join(dir, '.cac.json'), JSON.stringify(body, null, 2));
  return dir;
}
const repo = path.resolve(__dirname, '..');
const MCPS = {
  orchestrator: { type: 'stdio', command: process.execPath, args: [path.join(repo, 'scripts', 'orchestrator-mcp.js')], env: {} },
  assistant: { type: 'stdio', command: process.execPath, args: [path.join(repo, 'core', 'company-assistant', 'mcp.js')], env: {} },
};

const hosts = [];
async function memberServe(tag, home) {
  const env = serve.applyShadowHome({ ...realEnv }, home);
  const host = acquireMemberHost('mcpmem-' + tag, { command: caConfig.command, configDir: caConfig.configDir, configDirEnv: caConfig.configDirEnv, cwd: caConfig.configDir, env });
  hosts.push(host);
  const t0 = Date.now();
  await host.ensure();
  return { host, readyMs: Date.now() - t0 };
}
async function oneTurn(tag, host) {
  const cwd = path.join(root, 'w-' + tag); fs.mkdirSync(cwd, { recursive: true });
  const s = new CodeAgentServeSession({ id: 'mcpmem-s-' + tag, kind: 'codeagent', cwd, host, model: MODEL, provider: PROVIDER, permissionMode: 'bypassPermissions',
    title: 'mcp mem ' + tag, profileId: 'codeagent-serve', storeDir: path.join(root, 'store-' + tag), launch: { env: {} }, spawnTerminal: () => { throw new Error('x'); } });
  s.on('action-error', () => {});
  await s.start();
  await s.send('只回复两个字：收到');
  const end = Date.now() + 120000;
  while (Date.now() < end && !(!s.active && ['completed', 'failed', 'interrupted', 'unknown'].includes(s.runtime.state))) await sleep(500);
  return { session: s, state: s.runtime.state };
}

(async () => {
  const cases = [['mcp0', {}], ['mcp2', MCPS]];
  for (const [name, mcps] of cases) {
    try {
      const { host, readyMs } = await memberServe(name, shadowHome(name, mcps));
      await sleep(8000);
      const idle = treeMem(host.pid);
      const t = await oneTurn(name, host);
      await sleep(5000);
      summary.cases[name] = { readyMs, idle, afterTurn: treeMem(host.pid), turnState: t.state };
      try { t.session.kill(); } catch {}
    } catch (error) { summary.cases[name] = { error: String(error?.message || error).slice(0, 200) }; }
    save(); console.log(name, JSON.stringify(summary.cases[name]));
  }
  // 3 个成员 serve 都带 3 个 MCP，各答一轮后的合计。
  try {
    const list = [];
    for (const tag of ['t1', 't2', 't3']) list.push(await memberServe(tag, shadowHome(tag, MCPS)));
    const turns = await Promise.all(list.map((x, i) => oneTurn('t' + (i + 1), x.host)));
    await sleep(5000);
    const mems = list.map(x => treeMem(x.host.pid));
    summary.cases.three_mcp3 = { readyMs: list.map(x => x.readyMs), states: turns.map(t => t.state), per: mems,
      wsMb: mems.reduce((n, m) => n + (m?.wsMb || 0), 0), privMb: mems.reduce((n, m) => n + (m?.privMb || 0), 0) };
    for (const t of turns) { try { t.session.kill(); } catch {} }
  } catch (error) { summary.cases.three_mcp3 = { error: String(error?.message || error).slice(0, 200) }; }
  console.log('three_mcp3', JSON.stringify(summary.cases.three_mcp3));
  summary.realUserMcpCount = (() => { try { const s = JSON.parse(fs.readFileSync(path.join(realHome, '.cac.json'), 'utf8').replace(/^﻿/, '')); return Object.keys(s.mcpServers || {}).length; } catch { return null; } })();
  summary.finishedAt = new Date().toISOString();
  save();
})().catch(error => { summary.errors.push(String(error?.stack || error).slice(0, 400)); save(); })
  .finally(() => { try { shutdownHosts(); } catch {} for (const h of hosts) { try { h.stopSync(); } catch {} } setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(0); }, 3000); });
