'use strict';
// 「疑似停住」误报实测用的 CodeAgent 替身（2026-12-05）。不调用任何模型，只按新版命令行的样子写会话记录、报 hook：
// 模式看 STALL_FAKE_MODE，没设时看工作目录名（含 stuck 的按卡住演），同一个 Hub 里两种会话并存。
//   STALL_FAKE_MODE=done ：一轮工具调用 → 正文（end_turn）→ Stop 回执 stop_hook_summary（不写 turn_duration）→ 报 Stop hook，之后空闲。
//   STALL_FAKE_MODE=stuck：一轮工具调用 → 正文写到一半（没有结束原因、没有 Stop 回执、不报 Stop），进程还活着、空闲。
// STALL_FAKE_DELAY_MS：开跑后多久写这一轮（默认 45 秒，晚于 Hub 建会话时的几次输入，和真实「先输入、后回复」的先后一致）。
// STALL_FAKE_BACKDATE_MS：记录时间往前挪（默认不挪）。注意 Hub 把建会话时的输入记为最近操作，记录早于它会一直按「用户刚操作过」不判，所以实测按真实节奏等。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('1.2615.02.01 (codeAgentCLI)\n', () => process.exit(0)); return; }
if (args[0] === '--help' || args[0] === 'serve') { process.exit(0); }
const configDir = process.env.CODEAGENT3_CONFIG_DIR || '';
if (!process.env.CLAUDE_HUB_SESSION_ID) { process.stdout.write('> Anything I can assist you with?\r\n'); setInterval(() => {}, 1 << 30); return; }
const mode = (process.env.STALL_FAKE_MODE || (/stuck/i.test(path.basename(process.cwd())) ? 'stuck' : 'done')) === 'stuck' ? 'stuck' : 'done';
const backdate = Number(process.env.STALL_FAKE_BACKDATE_MS || 0);
const resumeAt = args.indexOf('--resume');
const sessionId = resumeAt >= 0 && /^[0-9a-f-]{36}$/i.test(args[resumeAt + 1] || '') ? args[resumeAt + 1] : crypto.randomUUID();
const cwd = process.cwd();
const dir = path.join(configDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
const transcript = path.join(dir, `${sessionId}.jsonl`);
let tick = 0;
const stamp = () => new Date(Date.now() - backdate + (tick++) * 300).toISOString();
const append = row => fs.appendFileSync(transcript, JSON.stringify({ sessionId, cwd, timestamp: stamp(), ...row }) + '\n');

let hookSettings = null;
function hooksFor(event) {
  if (!hookSettings) { try { hookSettings = JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8')); } catch { hookSettings = {}; } }
  const groups = hookSettings.hooks && hookSettings.hooks[event];
  return Array.isArray(groups) ? groups.flatMap(g => (g.hooks || []).filter(h => h.type === 'command' && h.command)) : [];
}
// 照真实 CodeAgent 在 Windows 上跑 hook 的外壳：有 Git Bash 用 bash -c，否则用 PowerShell；避免 cmd.exe 遇到 bash 前置判断 `[ -n ... ] || exit 0;` 时静默跳过。
let cachedGitBash = undefined;
function findGitBash(env = process.env) {
  const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  const bashIn = root => {
    if (!root || !isFile(path.join(root, 'usr', 'bin', 'ls.exe')) || !isFile(path.join(root, 'usr', 'bin', 'grep.exe'))) return null;
    return [path.join(root, 'bin', 'bash.exe'), path.join(root, 'usr', 'bin', 'bash.exe')].find(isFile) || null;
  };
  if (env.CLAUDE_CODE_GIT_BASH_PATH && isFile(env.CLAUDE_CODE_GIT_BASH_PATH)) return env.CLAUDE_CODE_GIT_BASH_PATH;
  const win = path.resolve(env.SystemRoot || env.windir || 'C:\\Windows').toLowerCase();
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const fromPath = String(env[pathKey] || '').split(path.delimiter).map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean).flatMap(dir => {
    if (path.resolve(dir).toLowerCase().startsWith(win)) return [];
    if (isFile(path.join(dir, 'git.exe')) || isFile(path.join(dir, 'bash.exe'))) { const up = path.dirname(dir); return [up, path.dirname(up)]; }
    return [];
  });
  const roots = [env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)']].filter(Boolean).map(p => path.join(p, 'Git'))
    .concat([env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Git'),
      env.SCOOP && path.join(env.SCOOP, 'apps', 'git', 'current'),
      env.USERPROFILE && path.join(env.USERPROFILE, 'scoop', 'apps', 'git', 'current')], fromPath);
  for (const r of roots) { const b = bashIn(r); if (b) return b; }
  return null;
}
function hookInvocation(command, env = process.env) {
  if (process.platform !== 'win32') return { file: '/bin/sh', args: ['-c', command] };
  const forced = String(env.CLAUDE_HUB_HOOK_SHELL || '').trim().toLowerCase();
  const bash = forced === 'powershell' ? null : (cachedGitBash !== undefined ? cachedGitBash : (cachedGitBash = findGitBash(env)));
  if (bash) return { file: bash, args: ['-c', command] };
  const ps = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return { file: fs.existsSync(ps) ? ps : 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')] };
}
function fireHook(event, extra = {}) {
  const payload = JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd, hook_event_name: event, source: 'startup', ...extra });
  for (const hook of hooksFor(event)) {
    const { file, args: argv } = hookInvocation(hook.command, process.env);
    const child = spawn(file, argv, { windowsHide: true, env: process.env, stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', () => {});
    child.stdin.end(payload);
  }
}
const prompt = mode === 'done' ? '把调度模块的注释补全' : '把调度模块重构一下';
fireHook('SessionStart');
setTimeout(() => {
  // 真停住的替身不报开工：Hub 看不到「正在干活」，才会去读记录判停（开工后卡死的由「正在干活」挡住，不属本替身要测的）。
  if (mode === 'done') fireHook('UserPromptSubmit', { prompt, prompt_id: crypto.randomUUID() });
  append({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: prompt } });
  const toolUseId = 'toolu_' + crypto.randomBytes(12).toString('hex');
  append({ type: 'assistant', uuid: crypto.randomUUID(), message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: toolUseId, name: 'Read', input: { file_path: path.join(cwd, 'sched.js') } }] } });
  append({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: '// 调度器按信道质量分配资源块' }] } });
  if (mode === 'done') {
    append({ type: 'assistant', uuid: crypto.randomUUID(), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '…' }] } });
    append({ type: 'assistant', uuid: crypto.randomUUID(), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '注释补全了，等你看一眼结果再定下一步。' }] } });
    append({ type: 'system', subtype: 'stop_hook_summary', hookCount: 1 });
    append({ type: 'queue-operation' });
    setTimeout(() => fireHook('Stop', { stop_hook_active: false }), 300);
  } else {
    append({ type: 'assistant', uuid: crypto.randomUUID(), message: { role: 'assistant', stop_reason: null, content: [{ type: 'text', text: '先看第一个文件，接着把' }] } });
  }
}, Number(process.env.STALL_FAKE_DELAY_MS || 45000));
process.stdout.write('> Anything I can assist you with?\r\n');
setInterval(() => {}, 1 << 30);
