'use strict';
// First-run diagnostic for the community edition: which official CLIs are on
// this machine, and whether the runtime pieces the Hub itself needs are here.
// It never reads credentials; "installed" is not proof of login or model access.
const fs = require('fs');
const path = require('path');
const os = require('os');

const PROVIDERS = Object.freeze([
  { id: 'claude', name: 'Claude Code', command: 'claude', login: 'claude auth login', docs: 'https://code.claude.com/docs/en/setup' },
  { id: 'codex', name: 'Codex', command: 'codex', login: 'codex login', docs: 'https://developers.openai.com/codex/cli/' },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', login: 'gemini', docs: 'https://github.com/google-gemini/gemini-cli' },
  { id: 'kimi', name: 'Kimi Code', command: 'kimi', login: 'kimi login', docs: 'https://github.com/MoonshotAI/kimi-cli' },
  // 公司内网的 Code Agent CLI（Claude 形态，见 docs/COMPANY-CODE-AGENT.md）；只在公司电脑上会被检测到。
  { id: 'codeagent', name: 'CodeAgent', command: 'codeagent', login: 'codeagent auth login', docs: 'https://agent.huawei.com/', bundledGuide: 'codeagent' },
]);

function searchDirs(command, env, platform) {
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path');
  const dirs = String(env[pathKey] || '').split(path.delimiter).filter(Boolean);
  if (platform === 'win32') {
    if (env.APPDATA) dirs.push(path.join(env.APPDATA, 'npm'));
    dirs.push(path.join(env.USERPROFILE || os.homedir(), '.local', 'bin'));
    // Hub 一键安装的 CLI（core/cli-tools/registry.js）排在用户自己的安装之后：用户装过就用用户的。
    try { dirs.push(...require('./cli-tools/registry').managedSearchDirs(command, env)); } catch (_) {}
  }
  return dirs;
}

const LOCATOR_IDS = Object.freeze({ claude: 'claude', gemini: 'gemini', kimi: 'kimi', node: 'node', dsh: 'dsh', pi: 'pi', agy: 'antigravity' });
function findCommand(command, env = process.env, platform = process.platform) {
  // Code Agent 的命令可以配置成完整路径（例如没有这个 CLI 的电脑上的测试替身）。
  if (command === 'codeagent') {
    const configured = require('./codeagent-config').resolveCodeAgentConfig(env, {}).command;
    // 配成 IDE 版主程序或壳的当没配（拿它启动会打开编辑器，Issue #119 #54）；resolveCodeAgentConfig 已经跳过它们。
    if (path.isAbsolute(configured)) { try { return fs.statSync(configured).isFile() && !require('./tool-discovery/ide-shell').isIdeShell(configured) ? configured : null; } catch { return null; } }
    command = configured;
  }
  // Codex: the same lookup that actually starts it (account check, login, sessions, App Server),
  // so the first-run panel can never report an install the Hub then fails to launch.
  if (command === 'codex' && platform === 'win32') {
    const found = require('../main/codex-windows-command').locateWindowsCodex(env);
    return found ? (found.command || found.shim) : null;
  }
  // 定位中心认识的 CLI（2026-11-20）：改为问定位中心，和体检、建会话、账号页同一份结论；返回能在终端里直接运行的那个文件（.exe/.cmd/.bat）。
  if (platform === 'win32' && LOCATOR_IDS[command]) {
    try {
      const list = require('./harness-locator').quickAll(LOCATOR_IDS[command], { env, platform });
      // 命令壳转发的程序不在（安装中断、被隔离，#2633）的不算：拿它启动必然「不是内部或外部命令」。
      const hit = list.find(c => /\.(?:exe|cmd|bat)$/i.test(c.path) && !(c.form && c.form.brokenTarget));
      return hit ? hit.path : null;
    } catch (error) { console.warn('[community-setup] 定位中心不可用，改用旧的查找：' + error.message); }
  }
  const extensions = platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  for (const dir of searchDirs(command, env, platform)) for (const extension of extensions) {
    const candidate = path.join(dir.replace(/^"|"$/g, ''), command + extension);
    // CodeAgent 不认 IDE 版的主程序和 bin 壳（拿它启动会打开编辑器，Issue #119 #54）。
    const ide = (command === 'codeagent' || command === 'cac') && require('./tool-discovery/ide-shell').isIdeShell(candidate);
    try { if (!ide && fs.statSync(candidate).isFile()) return candidate; } catch (e) { if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(e.code)) throw e; }
  }
  return null;
}

// Claude Code on Windows prefers Git Bash and falls back to PowerShell without it.
// Where we look (and in which order) lives in core/git-bash.js.
function findGitBash(env = process.env) { return require('./git-bash').findGitBash(env); }

// Managed machines can block the hook script: a Group Policy execution policy
// overrides -ExecutionPolicy Bypass, and Constrained Language Mode blocks the
// .NET calls it needs. Either way the CLI would run but cards never complete.
const POLICY_SCRIPT = '$ExecutionContext.SessionState.LanguageMode; Get-ExecutionPolicy -Scope MachinePolicy; Get-ExecutionPolicy -Scope UserPolicy';

function parsePolicy(error, stdout, stderr) {
  if (error) return { ok: false, detail: String(error.message || stderr || '').trim() };
  const [languageMode, machine, user] = String(stdout).trim().split(/\r?\n/).map(s => s.trim());
  const blocked = ['Restricted', 'AllSigned'];
  return { ok: languageMode === 'FullLanguage' && !blocked.includes(machine) && !blocked.includes(user), languageMode, machine, user };
}

function probePowerShellPolicy(env = process.env) {
  const shell = require('./windows-powershell');
  const result = require('child_process').spawnSync(shell.windowsPowerShellPath(env), ['-NoProfile', '-NonInteractive', '-Command', POLICY_SCRIPT],
    { env: shell.windowsPowerShellEnv(env), encoding: 'utf8', windowsHide: true, timeout: 15000 });
  return parsePolicy(result.error || (result.status !== 0 ? new Error('exit ' + result.status) : null), result.stdout, result.stderr);
}

function inspectSetup({ root = path.resolve(__dirname, '..'), env = process.env, platform = process.platform,
  version = process.versions.node, packaged = false, probePolicy = false, knownPolicy = undefined } = {}) {
  const electron = path.join(root, 'node_modules', 'electron', 'dist', platform === 'win32' ? 'electron.exe' : 'electron');
  // 只保留部分 AI 的发行版（公司纯净版只留 CodeAgent）只检查这些。
  const { kindAllowed } = require('./distribution');
  const providers = PROVIDERS.filter(p => kindAllowed(p.id))
    .map(p => ({ ...p, installed: !!findCommand(p.command, env, platform), auth: 'not_checked' }));
  // CLI status hooks run through Windows PowerShell, so no Python or Node is needed for them.
  const requirements = {
    windows: platform === 'win32',
    powershell: platform !== 'win32' || fs.existsSync(require('./windows-powershell').windowsPowerShellPath(env)) || !!findCommand('powershell', env, platform),
    electron: packaged || fs.existsSync(electron),
    ...(packaged ? {} : { node22: Number(String(version).split('.')[0]) >= 22 }),
  };
  const advisories = [];
  const advisoryDetails = [];
  if (providers.find(p => p.id === 'claude')?.installed && platform === 'win32' && !findGitBash(env)) {
    advisories.push('没找到 Git for Windows（Git Bash）：Claude Code 会改用 PowerShell 执行命令（官方预览功能），建议安装 Git for Windows。');
  }
  const policy = knownPolicy !== undefined ? knownPolicy : probePolicy ? probePowerShellPolicy(env) : null;
  if (policy && !policy.ok) {
    // 人话在前；策略名和 INSTALL.md 这类字眼只进 advisoryDetails（界面上收在「详情」里）。策略值读不到时不再出现空括号。
    advisories.push('这台电脑的 PowerShell 策略会拦下 Hub 用来判断「会话做完了」的小脚本：会话照常能跑，但卡片可能一直不显示完成。请联系管理员放行。');
    const policyText = [policy.languageMode, policy.machine, policy.user].filter(Boolean).join(' / ');
    advisoryDetails.push(`被拦的是 Hub 的状态回报脚本（hooks 目录下的 PowerShell 脚本）${policyText ? `；当前策略：${policyText}` : ''}。放行办法见安装包里的 INSTALL.md。`);
  }
  return { schemaVersion: 2, edition: 'community', runtime: packaged ? 'bundled' : 'source', hookRunner: 'powershell',
    requirements, ready: Object.values(requirements).every(Boolean), providers, advisories, advisoryDetails, powershellPolicy: policy,
    next: providers.some(p => p.installed) ? 'Open Accounts, check login, then create a session.' : 'Install one provider with scripts/install-provider.ps1, then sign in.',
    note: 'Command discovery is not proof of login or model access. No credentials are read by this diagnostic.' };
}

// The Hub's first-run panel: probe the PowerShell policy once, off the main
// thread's critical path, and reuse the answer for later refreshes.
let policyProbe = null;
async function inspectSetupAsync(options = {}) {
  if (process.platform === 'win32' && !policyProbe) {
    policyProbe = new Promise(resolve => {
      const shell = require('./windows-powershell');
      require('child_process').execFile(shell.windowsPowerShellPath(options.env), ['-NoProfile', '-NonInteractive', '-Command', POLICY_SCRIPT],
        { env: shell.windowsPowerShellEnv(options.env || process.env), encoding: 'utf8', windowsHide: true, timeout: 15000 }, (error, stdout, stderr) => resolve(parsePolicy(error, stdout, stderr)));
    });
  }
  const knownPolicy = policyProbe ? await policyProbe : null;
  return inspectSetup({ ...options, knownPolicy });
}

function searchGitBash(env = process.env, options) { return require('./git-bash').searchGitBash(env, options); }
module.exports = { PROVIDERS, findCommand, findGitBash, searchGitBash, inspectSetup, inspectSetupAsync, probePowerShellPolicy };
