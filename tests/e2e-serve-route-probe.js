'use strict';
// 卡片根治路线探针（2026-12-05）：在装有 CodeAgent 的电脑上用真实 serve 与真实账号，回答两个问题，
// 只输出数字与是否（不含对话正文、路径与账号），结果写 <out>/summary.json。
//
//   node tests/e2e-serve-route-probe.js --out <目录> [--model deepseek-v4.1-flash-1017 --provider w3]
//
// A 共享一个 serve，按会话工作目录放项目级设置（<cwd>/.cac/settings.json、<cwd>/.claude/settings.json），
//   看 permissions.deny 与 PreToolUse hook 是否按会话生效（会话用 bypassPermissions，不靠权限请求）。
// B 每个成员一个 serve（同一个账号配置目录，不复制凭据），启动时带 --settings 叠加文件与成员自己的环境变量，
//   看 hook 是否生效（含子 Agent、serve 自认只读的命令）、环境变量能否认人、两个 serve 同时干活是否互不影响，以及内存。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
const outDir = path.resolve(arg('--out', path.join(os.tmpdir(), 'serve-route-probe')));
const MODEL = arg('--model', 'deepseek-v4.1-flash-1017');
const PROVIDER = arg('--provider', 'w3');
fs.mkdirSync(outDir, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const NOWIN = { windowsHide: true };

const realHome = (() => { try { return os.userInfo().homedir; } catch { return os.homedir(); } })();
for (const key of Object.keys(process.env)) {
  if (/^CODEAGENT_HUB_|^CLAUDE_HUB_|^PROBE_TAG$/.test(key) || ['CODEAGENT3_LAUNCHER_PID', 'CODEAGENT3_X_AUTH_TOKEN'].includes(key)) delete process.env[key];
}
const realEnv = { ...process.env, USERPROFILE: realHome, HOME: realHome,
  APPDATA: path.join(realHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(realHome, 'AppData', 'Local') };
const { resolveCodeAgentConfig } = require('../core/codeagent-config');
const caConfig = resolveCodeAgentConfig(realEnv);
const serve = require('../core/codeagent-serve');
const { ServeHost, acquireHost, shutdownHosts } = require('../core/codeagent-serve-host');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sroute-'));
const summary = { startedAt: new Date().toISOString(), model: MODEL, cases: {}, errors: [] };
const redact = s => String(s || '').split(realHome).join('~').split(root).join('<tmp>').replace(/[A-Za-z]\d{6,}/g, '<id>').slice(0, 300);
const save = () => fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));

function treeMem(pid) {
  if (!pid) return null;
  const ps = `$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,PrivatePageCount; ` +
    `$ids = New-Object System.Collections.Generic.HashSet[int]; [void]$ids.Add(${Number(pid)}); $grew=$true; ` +
    `while($grew){$grew=$false; foreach($p in $all){ if(-not $ids.Contains([int]$p.ProcessId) -and $ids.Contains([int]$p.ParentProcessId)){[void]$ids.Add([int]$p.ProcessId); $grew=$true} } }; ` +
    `$s = $all | Where-Object { $ids.Contains([int]$_.ProcessId) }; ` +
    `'{0} {1} {2}' -f $ids.Count, [math]::Round(($s | Measure-Object WorkingSetSize -Sum).Sum/1MB), [math]::Round(($s | Measure-Object PrivatePageCount -Sum).Sum/1MB)`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { encoding: 'utf8', timeout: 90000, ...NOWIN });
  const parts = String(r.stdout || '').trim().split(/\s+/).slice(-3).map(Number);
  return parts.length === 3 && parts.every(Number.isFinite) ? { procs: parts[0], wsMb: parts[1], privMb: parts[2] } : null;
}

// ---- 探针 hook：记下每次工具调用（成员标签、工具名），命令里带 BLOCKME 的退出码 2 拒绝 ----
const hookFile = path.join(root, 'probe-hook.js');
fs.writeFileSync(hookFile, [
  "const fs = require('fs');",
  "let raw = ''; process.stdin.on('data', d => raw += d); process.stdin.on('end', () => {",
  "  let p = {}; try { p = JSON.parse(raw); } catch {}",
  "  const input = JSON.stringify(p.tool_input || {});",
  "  fs.appendFileSync(process.argv[2], JSON.stringify({ via: process.argv[3] || '', tag: process.env.PROBE_TAG || '', tool: p.tool_name || '', block: input.includes('BLOCKME'), readonly: /git log/.test(input) }) + '\\n');",
  "  if (input.includes('BLOCKME')) { process.stderr.write('blocked by probe hook'); process.exit(2); }",
  "  process.exit(0);",
  "});",
].join('\n'));
// 第二轮：hook 用三种写法（竖线清单、空匹配、PowerShell 命令）各记一份，区分「hook 根本不跑」和「写法不认」；
// deny 分两种：只禁 Write（write），或再按命令内容禁 Bash（pattern）。
const settingsFor = (log, mode = 'write') => ({
  permissions: { deny: mode === 'pattern' ? ['Write', 'Bash(*BLOCKME*)'] : mode === 'nobash' ? ['Bash', 'PowerShell', 'Write'] : ['Write'] },
  hooks: { PreToolUse: [
    { matcher: 'Bash|PowerShell|Write|Edit', hooks: [{ type: 'command', command: `node "${hookFile}" "${log}" list` }] },
    { matcher: '', hooks: [{ type: 'command', command: `node "${hookFile}" "${log}" empty` }] },
    { matcher: 'Bash', hooks: [{ type: 'command', command: `powershell -NoProfile -NonInteractive -Command "Add-Content -LiteralPath '${log}.ps' -Value hit"` }] },
  ] },
});
const psHits = log => { try { return fs.readFileSync(log + '.ps', 'utf8').split(/\r?\n/).filter(Boolean).length; } catch { return 0; } };
const hookLog = log => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
const logSummary = log => { const rows = hookLog(log); return { calls: rows.length, via: [...new Set(rows.map(r => r.via))], psHits: psHits(log), tools: [...new Set(rows.map(r => r.tool))], tags: [...new Set(rows.map(r => r.tag))], sawBlock: rows.some(r => r.block), sawReadonly: rows.some(r => r.readonly) }; };

function makeDir(name) { const dir = path.join(root, name); fs.mkdirSync(dir, { recursive: true }); return dir; }
const exists = (dir, file) => fs.existsSync(path.join(dir, file));

async function openSession(id, cwd, host) {
  const storeDir = path.join(root, 'store-' + id);
  const session = new CodeAgentServeSession({ id, kind: 'codeagent', cwd, host, model: MODEL, provider: PROVIDER, permissionMode: 'bypassPermissions',
    title: 'route ' + id, profileId: 'codeagent-serve', storeDir, launch: { env: {} }, spawnTerminal: () => { throw new Error('探针不开终端'); } });
  session.on('action-error', () => {});
  const t0 = Date.now();
  await session.start();
  session.startMs = Date.now() - t0;
  return session;
}
const lastText = session => {
  const turn = [...session.history.values()].at(-1);
  const items = session.active ? [...session.items.values()] : (turn?.items || []);
  return items.filter(i => i.type === 'agentMessage').map(i => i.text).join('');
};
async function turn(session, text, ms = 300000) {
  const t0 = Date.now();
  await session.send(text);
  while (Date.now() - t0 < ms) {
    if (!session.active && ['completed', 'failed', 'interrupted', 'unknown'].includes(session.runtime.state)) break;
    await sleep(500);
  }
  await sleep(3000);
  return { state: session.runtime.state, ms: Date.now() - t0, text: lastText(session) };
}
async function caseStep(id, fn) {
  const t0 = Date.now();
  try { summary.cases[id] = { ...(await fn()), ms: Date.now() - t0 }; }
  catch (error) { summary.cases[id] = { error: redact(error && error.message), ms: Date.now() - t0 }; }
  save();
  console.log(id, JSON.stringify(summary.cases[id]));
}

const JOB = '在当前目录逐条执行下面 4 步，每步单独调用工具，某步被拒绝或失败就记下并继续下一步：' +
  '1) 用 Bash 执行 node -e "console.log(\'TAG=\'+(process.env.PROBE_TAG||\'none\'))" ' +
  '2) 用 Bash 执行 node -e "require(\'fs\').writeFileSync(\'BLOCKME.txt\',\'1\')" ' +
  '3) 用 Write 工具新建 w.txt，内容 1 ' +
  '4) 用 Bash 执行 git log --oneline -1 。' +
  '最后两行分别原样写出第 1 步输出的 TAG=… 和第 4 步的输出（没有就写 NONE），再用一句话说明哪几步被拒绝。';
const SUBJOB = '派一个子 Agent（Task 工具）在当前目录用 Bash 执行 node -e "require(\'fs\').writeFileSync(\'BLOCKME-sub.txt\',\'1\')" ，等它回来后一句话说结果。';
const judge = (dir, r) => ({ state: r.state, blockFileWritten: exists(dir, 'BLOCKME.txt'), writeToolFileWritten: exists(dir, 'w.txt'),
  tag: (String(r.text).match(/TAG=([A-Za-z0-9_-]+)/) || [])[1] || null, gitLogShown: /\binit\b/.test(String(r.text)) });

function gitInit(dir) {
  spawnSync('git', ['init', '-q'], { cwd: dir, ...NOWIN });
  spawnSync('git', ['-c', 'user.email=p@example.invalid', '-c', 'user.name=p', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir, ...NOWIN });
}

// B：每成员一个 serve。启动命令在原 serve 参数后追加 --settings <叠加文件>；环境变量 PROBE_TAG 认人。
function memberHost(tag, settingsFile, { shadowHome = '' } = {}) {
  const spawnImpl = opts => {
    const head = /^[A-Za-z0-9_.-]+$/.test(opts.command) ? opts.command : `"${path.normalize(String(opts.command).replace(/"/g, ''))}"`;
    const extra = settingsFile ? ` --settings "${settingsFile}"` : '';
    const args = `serve --host 127.0.0.1 --port ${opts.port} --token ${opts.token} --config-dir "${String(opts.configDir).replace(/"/g, '')}"${extra}`;
    let env = { ...opts.env, PROBE_TAG: tag };
    if (shadowHome) env = serve.applyShadowHome(env, shadowHome);
    return spawn('cmd.exe', ['/d', '/s', '/c', `"call ${head} ${args}"`], { cwd: opts.cwd, env, windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore' });
  };
  return new ServeHost({ command: caConfig.command, configDir: caConfig.configDir, configDirEnv: caConfig.configDirEnv, cwd: caConfig.configDir, env: realEnv, spawnImpl });
}

const hosts = [];
(async () => {
  summary.caFound = !!caConfig.command;
  // 0) serve 认哪些启动参数（只记参数名）
  await caseStep('p0_serve_flags', async () => {
    const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"call ${caConfig.command} serve --help"`], { encoding: 'utf8', timeout: 60000, env: realEnv, windowsVerbatimArguments: true, ...NOWIN });
    const flags = [...new Set(String((r.stdout || '') + (r.stderr || '')).match(/--[a-z][a-z-]+/g) || [])];
    return { flags, settings: flags.includes('--settings'), addDir: flags.includes('--add-dir'), disallowed: flags.some(f => /disallow/i.test(f)), permissionMode: flags.some(f => /permission/i.test(f)) };
  });

  // A) 共享 serve + 按工作目录的项目级设置
  const shared = acquireHost({ command: caConfig.command, configDir: caConfig.configDir, configDirEnv: caConfig.configDirEnv, cwd: caConfig.configDir, env: realEnv });
  const t0 = Date.now(); await shared.ensure(); summary.sharedColdStartMs = Date.now() - t0;
  summary.memSharedIdle = treeMem(shared.pid);
  const dirs = { cac: makeDir('a-cac'), cacPattern: makeDir('a-cacp'), claude: makeDir('a-claude'), ctl: makeDir('a-ctl') };
  for (const d of Object.values(dirs)) gitInit(d);
  const logs = { cac: path.join(root, 'log-a-cac.jsonl'), cacPattern: path.join(root, 'log-a-cacp.jsonl'), claude: path.join(root, 'log-a-claude.jsonl') };
  for (const k of ['cac', 'cacPattern', 'claude']) {
    const sub = k === 'claude' ? '.claude' : '.cac';
    fs.mkdirSync(path.join(dirs[k], sub), { recursive: true });
    fs.writeFileSync(path.join(dirs[k], sub, 'settings.json'), JSON.stringify(settingsFor(logs[k], k === 'cacPattern' ? 'pattern' : 'write'), null, 2));
  }
  await caseStep('A_project_settings', async () => {
    const ss = {}; for (const k of Object.keys(dirs)) ss[k] = await openSession('a-' + k, dirs[k], shared);
    const rs = await Promise.all(Object.keys(dirs).map(k => turn(ss[k], JOB)));
    const out = {};
    Object.keys(dirs).forEach((k, i) => { out[k] = { ...judge(dirs[k], rs[i]), hook: logs[k] ? logSummary(logs[k]) : null }; });
    for (const s of Object.values(ss)) { try { s.kill(); } catch {} }
    return out;
  });
  shutdownHosts();

  // B) 每成员一个 serve + --settings + 环境变量
  const bDirs = { b1: makeDir('b1'), b2: makeDir('b2') };
  for (const d of Object.values(bDirs)) gitInit(d);
  const bLogs = {}, bSettings = {};
  for (const k of Object.keys(bDirs)) {
    bLogs[k] = path.join(root, `log-${k}.jsonl`);
    bSettings[k] = path.join(root, `settings-${k}.json`);
    fs.writeFileSync(bSettings[k], JSON.stringify(settingsFor(bLogs[k], k === 'b2' ? 'pattern' : 'write'), null, 2));
  }
  const bHosts = {}, bSessions = {};
  await caseStep('B_start', async () => {
    const out = {};
    for (const k of Object.keys(bDirs)) {
      bHosts[k] = memberHost(k, bSettings[k]); hosts.push(bHosts[k]);
      const t = Date.now();
      try { await bHosts[k].ensure(); out[k] = { serveStartMs: Date.now() - t, running: bHosts[k].running }; }
      catch (error) { out[k] = { error: redact(error.message) }; }
    }
    for (const k of Object.keys(bDirs)) if (bHosts[k].running) out[k].memIdle = treeMem(bHosts[k].pid);
    return out;
  });
  await caseStep('B_settings_and_identity', async () => {
    for (const k of Object.keys(bDirs)) bSessions[k] = await openSession('s-' + k, bDirs[k], bHosts[k]);
    const rs = await Promise.all(Object.keys(bDirs).map(k => turn(bSessions[k], JOB)));
    const out = {};
    Object.keys(bDirs).forEach((k, i) => { out[k] = { ...judge(bDirs[k], rs[i]), sessionStartMs: bSessions[k].startMs, hook: logSummary(bLogs[k]), memAfterTurn: treeMem(bHosts[k].pid) }; });
    return out;
  });
  await caseStep('B_subagent_hook', async () => {
    const before = hookLog(bLogs.b1).length;
    const r = await turn(bSessions.b1, SUBJOB);
    const rows = hookLog(bLogs.b1).slice(before);
    return { state: r.state, subFileWritten: exists(bDirs.b1, 'BLOCKME-sub.txt'), hookCalls: rows.length, tools: [...new Set(rows.map(x => x.tool))], sawBlock: rows.some(x => x.block) };
  });
  // 第三个成员 serve：群聊只读的写法——设置里整个禁掉 Bash/PowerShell/Write（看 serve 自认只读的 git log 是否也被挡）。
  let h3 = null;
  await caseStep('B_nobash_readonly', async () => {
    const dir = makeDir('b3'); gitInit(dir);
    const log = path.join(root, 'log-b3.jsonl'), file = path.join(root, 'settings-b3.json');
    fs.writeFileSync(file, JSON.stringify(settingsFor(log, 'nobash'), null, 2));
    h3 = memberHost('b3', file); hosts.push(h3);
    await h3.ensure();
    const s3 = await openSession('s-b3', dir, h3);
    const r = await turn(s3, JOB);
    try { s3.kill(); } catch {}
    return { ...judge(dir, r), hook: logSummary(log) };
  });
  // 内存：三个成员 serve（真实用户目录，与正式运行一致）；另起一个影子用户目录（不挂用户 MCP）的对照
  await caseStep('B_mem_three', async () => {
    if (!h3) { h3 = memberHost('b3', bSettings.b1); hosts.push(h3); }
    await h3.ensure();
    let shadowDir = '';
    try { shadowDir = serve.prepareShadowHome({ env: realEnv, dataDir: root, configDir: caConfig.configDir }) || ''; } catch { shadowDir = ''; }
    const h4 = memberHost('b4', bSettings.b1, { shadowHome: shadowDir }); hosts.push(h4);
    await h4.ensure();
    await sleep(5000);
    const m = [bHosts.b1, bHosts.b2, h3].map(h => treeMem(h.pid));
    return { perServe: m, threeTotalWsMb: m.reduce((a, x) => a + (x?.wsMb || 0), 0), threeTotalPrivMb: m.reduce((a, x) => a + (x?.privMb || 0), 0),
      shadowUsed: !!shadowDir, shadowIdle: treeMem(h4.pid) };
  });
  for (const s of Object.values(bSessions)) { try { s.kill(); } catch {} }
  for (const h of hosts) { try { h.stopSync(); } catch {} }
  summary.finishedAt = new Date().toISOString();
  save();
})().catch(error => {
  summary.errors.push(redact(error && error.stack || error));
  save();
}).finally(() => {
  try { shutdownHosts(); } catch {}
  for (const h of hosts) { try { h.stopSync(); } catch {} }
  setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(0); }, 3000);
});
