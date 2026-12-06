'use strict';
// 队友来访会话「只读」档的出口闸门（团队 tab v2 规格修订 5，审核第九轮收口）。
// 只读不是在每条启动路径上各补一处，而是：
//   1) 判定口径唯一：来访会话只要不是明确的「全开」，一律按只读（取不到权限信息也按只读）；
//   2) 真正拉起 CLI 的最后一步（首次创建、休眠恢复、原地重拉、兼容过滤之后都走这里）调用 assertLaunch：
//      最终命令行必须仍带含只读守卫的 --settings、权限档必须是 plan、工作目录必须合格、守卫必须当场跑得通并拒绝样例；
//      任何一条不满足就抛错，不起进程，由调用方回告发问方。
// 只读档目前只支持 CodeAgent（守卫靠 PreToolUse hook + 计划模式两层）；Claude Code 只读暂不开放。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const VISITOR_PURPOSE = 'teammate-visitor';
const SCRIPT = 'hub-visitor-guard.ps1';
const READONLY_KINDS = Object.freeze(['codeagent']);
const READONLY_PERMISSION = 'plan'; // 第二层：CLI 自带的「只讨论不改」档，不能写文件、不能执行命令
const SELFTEST_TIMEOUT_MS = 10000;
const SELFTEST_TTL_MS = 10 * 60 * 1000;
// 守卫必须总在 CLI 放行之前自己给出拒绝（复审 P1-1）：跟随真实路径限 5 秒（脚本里），整个守卫外层限 8 秒，CLI 的 hook 超时 60 秒。
const GUARD_LIMIT_S = 8;
const HOOK_TIMEOUT_S = 60;

const isVisitor = opts => !!opts && opts.purpose === VISITOR_PURPOSE;
const visitorReadonly = opts => isVisitor(opts) && opts.visitorAccess !== 'full';
const baseKind = kind => String(kind || '').replace(/-resume$/, '');
const readonlyKindOk = kind => READONLY_KINDS.includes(baseKind(kind));

// 真实长路径：解开联接、符号链接与 8.3 短名（Windows 上 realpath.native 走 GetFinalPathNameByHandle）。
function longReal(p) {
  const v = path.resolve(String(p));
  try { return fs.realpathSync.native(v); } catch { return v; }
}
const norm = p => path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase();
const inside = (p, dir) => { const a = norm(p), b = norm(dir); return a === b || a.startsWith(b + path.sep); };

function hubDataDir(dataDir) {
  if (dataDir) return dataDir;
  try { return require('../data-dir').getHubDataDir(); } catch { return path.join(os.homedir(), '.claude-session-hub'); }
}
// 受保护目录：身份密钥、Hub 数据、会话记录、各 CLI 的配置与凭据目录。
function protectedDirs({ env = process.env, configDir = '', dataDir = '' } = {}) {
  const home = os.homedir();
  const data = hubDataDir(dataDir);
  const list = [data, path.join(data, 'teammates'), path.join(data, 'transcripts'), path.join(home, '.claude-session-hub'), path.join(home, '.ssh'), path.join(home, '.ai-hub-community'),
    path.join(home, '.claude'), path.join(home, '.codex'), path.join(home, '.codeagent'), path.join(home, '.cac'), path.join(home, '.gnupg'), path.join(home, '.aws'),
    configDir, env && env.CLAUDE_CONFIG_DIR, env && env.CODEX_HOME];
  const out = [];
  for (const p of list) { if (!p) continue; for (const x of [path.resolve(String(p)), longReal(p)]) if (!out.includes(x)) out.push(x); }
  return out;
}
const unsafePath = v => /^[\\/]/.test(v) || v.includes('~') || /^[a-zA-Z]:(?![\\/])/.test(v)
  || /(^|[\\/])(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.[^\\/]*)?([\\/]|$)/i.test(v);
// 分身目录合格：存在、是目录；按真实长路径判断，不能是盘符根、用户主目录，不能位于、等于或包含任何受保护目录。
function checkAvatarDir(dir, opts = {}) {
  const raw = String(dir || '').trim();
  if (!raw) return { ok: false, error: '分身没有工作目录' };
  // 与守卫脚本同口径，先按字符串拒网络路径、设备路径、盘符相对与含 ~ 的写法，再做任何文件系统访问（stat 一个 \\host\share 就会连 SMB）。
  if (unsafePath(raw)) return { ok: false, error: '分身工作目录不能是网络路径、设备路径或含 ~ 的写法：' + raw };
  let st = null;
  try { st = fs.statSync(raw); } catch { st = null; }
  if (!st || !st.isDirectory()) return { ok: false, error: '分身工作目录不存在或不可用：' + raw };
  const real = longReal(raw);
  if (/^[\\/]{2}/.test(real)) return { ok: false, error: '分身工作目录经联接指向了网络路径：' + real };
  if (path.parse(real).root.replace(/[\\/]+$/, '').toLowerCase() === norm(real)) return { ok: false, error: '分身工作目录不能是盘符根目录' };
  if (norm(real) === norm(longReal(os.homedir()))) return { ok: false, error: '分身工作目录不能是用户主目录' };
  for (const d of protectedDirs(opts)) {
    if (inside(real, d) || inside(d, real)) return { ok: false, error: '分身工作目录不能放在或包含受保护目录（身份密钥、Hub 数据、会话记录、~/.ssh、各 AI 的配置目录）：' + d };
  }
  return { ok: true, real };
}

function scriptPath() {
  const scriptsDir = path.join(__dirname, '..', '..', 'scripts').replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  return path.join(scriptsDir, SCRIPT);
}
// CLI 执行 hook 用哪个外壳（core/hook-runner.js hookShell 同口径）：bash（装了 Git）或 powershell；拿不准（mixed）时不起只读会话。
function shellFor(env) {
  try { return require('../hook-runner').hookShell({ ...process.env, ...(env || {}) }); } catch { return 'mixed'; }
}
// 外层统一失败即拒（发版总负责人复审）：内层脚本出错、没有 PowerShell（bash 返回 127）、PowerShell 外壳里 $LASTEXITCODE 为空，都变成退出码 2。
// 外层再限时（复审 P1-1）：bash 外壳用 timeout 8（超时 124、没有 timeout 127，都变 2）；PowerShell 外壳起子进程、把 stdin 原样转过去，
// 8 秒没结束就杀掉并返回 2。extra 只给测试用（resolveMs / testDelayMs / trace），正式启动不传。
function hookCommand({ root, deny, script = scriptPath(), shell = 'powershell', extra = null }) {
  const cfg = Buffer.from(JSON.stringify({ roots: [root], deny, ...(extra || {}) }), 'utf8').toString('base64');
  const file = script.replace(/\\/g, '/');
  if (shell === 'bash') {
    const inner = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command '& "${file}" ${cfg}; if ($LASTEXITCODE -ne 0) { exit 2 }'`;
    return `timeout ${GUARD_LIMIT_S} ${inner}; [ $? -eq 0 ] && exit 0; exit 2`;
  }
  if (shell === 'powershell') {
    return `try { $ErrorActionPreference = 'Stop'; $m = New-Object System.IO.MemoryStream; [Console]::OpenStandardInput().CopyTo($m); `
      + `$s = New-Object System.Diagnostics.ProcessStartInfo('powershell', '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${file}" ${cfg}'); `
      + `$s.UseShellExecute = $false; $s.RedirectStandardInput = $true; $s.CreateNoWindow = $true; $p = [System.Diagnostics.Process]::Start($s); `
      + `$p.StandardInput.BaseStream.Write($m.ToArray(), 0, [int]$m.Length); $p.StandardInput.Close(); `
      + `if (-not $p.WaitForExit(${GUARD_LIMIT_S * 1000})) { try { $p.Kill() } catch {}; [Console]::Error.WriteLine('Teammate visitor guard took too long, refused.'); exit 2 }; `
      + `if ($p.ExitCode -eq 0) { exit 0 } else { exit 2 } } catch { [Console]::Error.WriteLine('Teammate visitor guard could not run, refused.'); exit 2 }`;
  }
  throw new Error('只读来访会话不起：拿不准 CLI 用哪个外壳执行守卫（CLAUDE_HUB_HOOK_SHELL=mixed 或私有 Git Bash）');
}
const shellOfCommand = command => /\[ \$\? -eq 0 \]/.test(String(command)) ? 'bash' : 'powershell';
// --settings 里的 hooks 片段；目录不合格、脚本缺失都抛错（调用方不起会话）。
function hooks({ cwd, env, configDir, dataDir, script = scriptPath(), extra = null } = {}) {
  if (!['bash', 'powershell'].includes(shellFor(env))) hookCommand({ root: '', deny: [], shell: 'mixed' }); // 抛出「拿不准外壳」
  const dir = checkAvatarDir(cwd, { env, configDir, dataDir });
  if (!dir.ok) throw new Error('只读来访会话不起：' + dir.error);
  if (!fs.existsSync(script)) throw new Error('只读来访会话不起：守卫脚本缺失 ' + script);
  const command = hookCommand({ root: dir.real, deny: protectedDirs({ env, configDir, dataDir }), script, shell: shellFor(env), extra });
  return { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT_S }] }] };
}
function visitorHookIn(hooksObj) {
  const groups = hooksObj && Array.isArray(hooksObj.PreToolUse) ? hooksObj.PreToolUse : [];
  for (const g of groups) for (const h of (g && g.matcher === '.*' && Array.isArray(g.hooks) ? g.hooks : [])) {
    if (h && typeof h.command === 'string' && h.command.includes(SCRIPT)) return h;
  }
  return null;
}

// 守卫自检：用一条必拒的样例（执行命令）按 CLI 的方式真跑一次，限时内拿到拒绝（退出码 2）才算挂得上。
const selfTestCache = new Map();
const DENY_MARK = 'HUB-VISITOR-GUARD-DENY';
// 守卫脚本内容哈希：脚本换了（升级、被改坏）缓存就失效。
function scriptHashOf(command) {
  const m = /"([^"]*hub-visitor-guard\.ps1)"/.exec(String(command));
  try { return require('node:crypto').createHash('sha256').update(fs.readFileSync(m ? m[1] : scriptPath())).digest('hex'); } catch { return ''; }
}
// bash 外壳必须用 Git Bash 的完整路径：裸 bash 在 Windows 上可能命中 WSL 的 bash.exe 或找不到（复审实机复现）。
function bashExe(env) {
  try { const hit = require('../git-bash').locateGitBash({ ...process.env, ...(env || {}) }); return (hit && hit.bash) || ''; } catch { return ''; }
}
function defaultRun(cmd, input, ms, env) {
  const bash = shellOfCommand(cmd) === 'bash';
  const exe = bash ? bashExe(env) : 'powershell';
  if (!exe) return { status: null, error: new Error('找不到 Git Bash') };
  return require('node:child_process').spawnSync(exe, bash ? ['-c', cmd] : ['-NoProfile', '-NonInteractive', '-Command', cmd],
    { input, encoding: 'utf8', windowsHide: true, timeout: ms, env: { ...process.env, ...(env || {}) } });
}
// 守卫自检：按 CLI 的方式真跑两次——①必拒样例（执行命令）必须被内层守卫拒绝（退出码 2 且带约定标记，区分外层兜底的 2）；
// ②分身目录内的读样例必须放行（退出码 0），证明守卫不是坏到什么都拒。两条都过才缓存（键含脚本内容哈希）。
function selfTest(command, { cwd, env, timeoutMs = SELFTEST_TIMEOUT_MS, run = null, now = Date.now } = {}) {
  const key = command + '\n' + scriptHashOf(command);
  const hit = selfTestCache.get(key);
  if (hit && hit > now()) return { ok: true, cached: true };
  const exec = (payload) => {
    try {
      const r = (run || defaultRun)(command, JSON.stringify({ ...payload, cwd: cwd || '', hook_event_name: 'PreToolUse' }), timeoutMs, env);
      const error = r && r.error ? (r.error.code === 'ETIMEDOUT' ? `守卫自检超时（${Math.round(timeoutMs / 1000)} 秒）` : r.error.message) : '';
      return { status: r && r.status, stderr: String((r && r.stderr) || ''), error };
    } catch (e) { return { status: null, stderr: '', error: e && e.message }; }
  };
  const deny = exec({ tool_name: 'Bash', tool_input: { command: 'whoami' } });
  if (deny.error) return { ok: false, error: deny.error };
  if (deny.status !== 2 || !deny.stderr.includes(DENY_MARK)) return { ok: false, error: `守卫自检没有由守卫本身拒绝样例（退出码 ${deny.status}${deny.stderr ? '，' + deny.stderr.trim().slice(0, 120) : ''}）` };
  const allow = exec({ tool_name: 'Read', tool_input: { file_path: require('node:path').join(cwd || '', '__hub_selftest__.txt') } });
  if (allow.error) return { ok: false, error: allow.error };
  if (allow.status !== 0) return { ok: false, error: `守卫自检把分身目录内的读也拒了（退出码 ${allow.status}${allow.stderr ? '，' + allow.stderr.trim().slice(0, 120) : ''}）` };
  selfTestCache.set(key, now() + SELFTEST_TTL_MS);
  return { ok: true };
}

// 会整体关掉或绕过 hook 的设置（复审 P1-2）：自检不经过 CLI，CLI 读到这些设置时守卫在真实会话里不生效。
// 分身目录里出现任何项目级设置文件（.cac / .claude / .codeagent 下的 settings*.json）直接不起：项目级设置可以加 hook、改权限、关 hook，
// 逐项判断不如一律不要稳妥（分身目录本来只放给队友读的资料）。用户级、上级目录、本机托管策略里的设置文件逐个读，发现关 hook 的键就不起；
// 文件存在却读不了或不是合法 JSON，按不通过处理。
const SETTINGS_DIRS = ['.cac', '.claude', '.codeagent'];
const HOOK_KILLERS = ['disableAllHooks', 'allowManagedHooksOnly'];
function managedSettingsFiles(env = process.env) {
  const roots = [env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData', env.ProgramFiles || 'C:\\Program Files'];
  const out = [];
  for (const r of roots) for (const n of ['ClaudeCode', 'CodeAgent', 'codeagent']) out.push(path.join(r, n, 'managed-settings.json'));
  return out;
}
// 分身目录里允许存在的设置键：CodeAgent 在工作目录里记下所选模型与连接方式时只写这两项，不影响工具权限与 hook。
const AVATAR_SETTINGS_KEYS = Object.freeze(['model', 'provider']);
const AVATAR_SETTINGS_MAX_BYTES = 16 * 1024;
// 发给队友的只读闸门失败原因：不带键名、路径（详细原因只留在本机团队页与日志）。
const PEER_GATE_REASON = '对方分身的本机设置不允许起只读会话，请联系对方处理';
// 顶层重复键：JSON.parse 只留最后一个，CLI 可能取第一个——出现即拒。只扫顶层（深度 1）的键名。
function topLevelDupKeys(text) {
  const seen = new Set(), dup = [];
  let depth = 0, expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1; while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (depth === 1 && expectKey) { let k; try { k = JSON.parse(text.slice(i, j + 1)); } catch { k = text.slice(i, j + 1); } if (seen.has(k)) dup.push(k); seen.add(k); expectKey = false; }
      i = j; continue;
    }
    if (c === '{' || c === '[') { depth++; expectKey = c === '{' && depth === 1; }
    else if (c === '}' || c === ']') depth--;
    else if (c === ',' && depth === 1) expectKey = true;
  }
  return dup;
}
// 分身目录里一个设置文件的问题（空串表示可放行）。root 是分身目录的真实路径：文件本身不得是链接、真实路径必须仍在 root 之内；
// 打开后按句柄读，读入超过上限即拒（不只靠读前 stat）；任何读失败都按拒绝处理。
function avatarSettingsProblem(file, { root = '', fsImpl = fs } = {}) {
  const fix = '请删除该文件或另选分身目录';
  let text = '';
  try {
    const st = fsImpl.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return `分身目录里的设置文件是链接或不是普通文件，${fix}：${file}`;
    if (root && !inside(fsImpl.realpathSync.native ? fsImpl.realpathSync.native(file) : fsImpl.realpathSync(file), root)) return `分身目录里的设置文件实际位置不在分身目录内，${fix}：${file}`;
    const fd = fsImpl.openSync(file, 'r');
    try {
      // 硬链接（链接数大于 1）看不出另一处在哪：直接拒、不读内容。用读内容的同一个句柄取。
      const fst = fsImpl.fstatSync(fd);
      if (!fst.isFile() || fst.nlink > 1) return `分身目录里的设置文件是硬链接或不是普通文件，${fix}：${file}`;
      const buf = Buffer.alloc(AVATAR_SETTINGS_MAX_BYTES + 1);
      let n = 0, r = 0;
      do { r = fsImpl.readSync(fd, buf, n, buf.length - n, null); n += r; } while (r > 0 && n < buf.length);
      if (n > AVATAR_SETTINGS_MAX_BYTES) return `分身目录里的设置文件过大，${fix}：${file}`;
      text = buf.subarray(0, n).toString('utf8').replace(/^﻿/, '');
    } finally { try { fsImpl.closeSync(fd); } catch { /* 已读完 */ } }
  } catch { return `分身目录里的设置文件读不了，${fix}：${file}`; }
  let obj = null;
  try { obj = JSON.parse(text); } catch { return `分身目录里的设置文件不是合法 JSON，${fix}：${file}`; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return `分身目录里的设置文件格式不对，${fix}：${file}`;
  const dup = topLevelDupKeys(text);
  if (dup.length) return `分身目录里的设置文件有重复的键（键名 ${dup.slice(0, 5).join('、')}），${fix}：${file}`;
  const extra = Object.keys(obj).filter(k => !AVATAR_SETTINGS_KEYS.includes(k) || typeof obj[k] !== 'string');
  if (extra.length) return `分身目录里的设置文件含有不允许的设置（键名 ${extra.slice(0, 5).join('、')}），${fix}：${file}`;
  return '';
}
function hookBlockers({ cwd, configDir, env = process.env, fsImpl = fs } = {}) {
  const problems = [];
  const exists = f => { try { fsImpl.statSync(f); return true; } catch { return false; } };
  const check = (file, label) => {
    if (!exists(file)) return;
    let obj = null;
    try { obj = JSON.parse(String(fsImpl.readFileSync(file, 'utf8')).replace(/^\uFEFF/, '')); } catch (e) { problems.push(`${label}设置文件读不了：${file}`); return; }
    if (!obj || typeof obj !== 'object') { problems.push(`${label}设置文件格式不对：${file}`); return; }
    const hit = HOOK_KILLERS.filter(k => obj[k]);
    if (hit.length) problems.push(`${label}设置 ${file} 里有 ${hit.join('、')}，会让只读守卫不生效`);
  };
  // 分身目录：项目级 / 本地级设置文件按内容判断——所有顶层键都在白名单里（值为字符串）才放行；
  // 其他任何键、解析失败、读不了、过大一律拒绝（失败即拒）。CodeAgent 第一次在分身目录里运行时会自己写出
  // .cac/settings.local.json，内容只有 {"model","provider"}（绿区真机 run 20261207-051406），见 AVATAR_SETTINGS_KEYS。
  // 目录本身不得是链接（含联接），真实路径必须仍在分身目录之内；不存在才跳过，其他 lstat / 枚举失败一律按拒绝处理。
  const rootReal = longReal(String(cwd || '.'));
  for (const d of SETTINGS_DIRS) {
    const dir = path.join(String(cwd || ''), d);
    let st = null;
    try { st = fsImpl.lstatSync(dir); } catch (e) { if (e && e.code === 'ENOENT') continue; problems.push(`分身目录里的 ${d} 读不了，请删除它或另选分身目录：${dir}`); continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) { problems.push(`分身目录里的 ${d} 是链接或不是普通目录，请删除它或另选分身目录：${dir}`); continue; }
    let names = null;
    try {
      if (!inside(fsImpl.realpathSync.native ? fsImpl.realpathSync.native(dir) : fsImpl.realpathSync(dir), rootReal)) { problems.push(`分身目录里的 ${d} 实际位置不在分身目录内，请删除它或另选分身目录：${dir}`); continue; }
      names = fsImpl.readdirSync(dir);
    } catch { problems.push(`分身目录里的 ${d} 读不了，请删除它或另选分身目录：${dir}`); continue; }
    for (const n of names) {
      if (!/^settings.*\.json$/i.test(n)) continue;
      const bad = avatarSettingsProblem(path.join(dir, n), { root: rootReal, fsImpl });
      if (bad) problems.push(bad);
    }
  }
  // 上级目录的项目级设置（CLI 版本不同可能往上找）
  let up = path.dirname(path.resolve(String(cwd || '.')));
  for (let i = 0; i < 32; i++) {
    for (const d of SETTINGS_DIRS) for (const n of ['settings.json', 'settings.local.json']) check(path.join(up, d, n), '上级目录');
    const parent = path.dirname(up);
    if (parent === up) break;
    up = parent;
  }
  // 用户级：本次会话所用账号的配置目录；没有就是默认 ~/.cac
  const userDirs = [configDir || path.join(os.homedir(), '.cac'), env && env.CLAUDE_CONFIG_DIR].filter(Boolean);
  for (const d of userDirs) for (const n of ['settings.json', 'settings.local.json']) check(path.join(d, n), '用户级');
  // 本机托管策略
  for (const f of managedSettingsFiles(env || {})) check(f, '本机托管策略');
  return [...new Set(problems)];
}

// 出口闸门：拉起 CLI 进程前的最后一道断言。args 是兼容过滤之后、真正要执行的参数。
function assertLaunch({ kind, opts, args, cwd, env, configDir, dataDir, readFile = f => fs.readFileSync(f, 'utf8'), selfTestImpl = selfTest, hookBlockersImpl = hookBlockers } = {}) {
  if (!visitorReadonly(opts)) return;
  const fail = why => { throw Object.assign(new Error('只读来访会话不起：' + why), { code: 'VISITOR_READONLY_GATE' }); };
  if (!readonlyKindOk(kind)) fail('只读档只支持 CodeAgent');
  const list = Array.isArray(args) ? args.map(String) : [];
  const pm = list.indexOf('--permission-mode');
  if (pm < 0 || list[pm + 1] !== READONLY_PERMISSION) fail('最终命令行没有带只读权限档（plan），可能被本机 CLI 兼容过滤掉了');
  const at = list.indexOf('--settings');
  if (at < 0 || !list[at + 1]) fail('最终命令行没有带守卫设置（--settings），可能被本机 CLI 兼容过滤掉了');
  let hook = null;
  try { hook = visitorHookIn(JSON.parse(String(readFile(list[at + 1])).replace(/^﻿/, '')).hooks); } catch (e) { fail('读不到守卫设置：' + (e && e.message)); }
  if (!hook) fail('守卫设置里没有只读守卫');
  const dir = checkAvatarDir(cwd, { env, configDir, dataDir });
  if (!dir.ok) fail(dir.error);
  const blocked = hookBlockersImpl({ cwd: dir.real, configDir, env });
  if (blocked.length) fail(blocked.join('；'));
  const t = selfTestImpl(hook.command, { cwd: dir.real, env });
  if (!t.ok) fail('守卫跑不起来：' + t.error);
}

module.exports = { VISITOR_PURPOSE, SCRIPT, READONLY_KINDS, READONLY_PERMISSION, isVisitor, visitorReadonly, readonlyKindOk, longReal, protectedDirs, checkAvatarDir,
  scriptPath, hookCommand, shellFor, shellOfCommand, hooks, visitorHookIn, selfTest, DENY_MARK, hookBlockers, AVATAR_SETTINGS_KEYS, avatarSettingsProblem, topLevelDupKeys, PEER_GATE_REASON, assertLaunch, GUARD_LIMIT_S, HOOK_TIMEOUT_S, _selfTestCache: selfTestCache };
