'use strict';
// 2026-12-11 Hub 钩子免起进程：新旧 bash 写法在「没有会话号」时的耗时对比（Git Bash 真跑，按 CLI 的方式 bash -c <命令> 喂载荷）。
// 入口 .cmd 用真实生成的 session-hub-hook.cmd；Electron 用本机 node 代替（同一个 session-hub-hook.js，Electron 冷启动只会更慢）。
// 用法：node tests/perf-hook-shortcut.js [次数=15]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { hookCommand, hookLauncherContent } = require('../core/hook-runner');

const bash = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find(f => fs.existsSync(f));
if (!bash) { console.log('本机没有 Git Bash'); process.exit(0); }
const N = Number(process.argv[2]) || 15;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf hook-'));
try {
  for (const f of ['session-hub-hook.js', 'session-hub-hook.ps1']) fs.copyFileSync(path.join(__dirname, '..', 'scripts', f), path.join(dir, f));
  const cmd = path.join(dir, 'session-hub-hook.cmd');
  fs.writeFileSync(cmd, hookLauncherContent(process.execPath));
  const p = cmd.replace(/\\/g, '\\\\');
  const env = { ...process.env };
  for (const k of ['CLAUDE_HUB_SESSION_ID', 'CLAUDE_HUB_PORT', 'CLAUDE_HUB_TOKEN', 'AI_HUB_NO_CHOICE']) delete env[k];
  const pl = c => JSON.stringify({ session_id: 's', transcript_path: 'C:\\t.jsonl', cwd: 'C:\\w', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: c, description: 'x' } });
  const big = 'echo ' + 'abcdefgh '.repeat(2000); // 约 18 KB 的长命令：预筛逐字节读 stdin 的代价
  const cases = [
    ['prompt', '旧', `"${p}" prompt`, '{"prompt":"hi"}'],
    ['prompt', '新', hookCommand({ name: 'electron', shell: 'bash' }, p, 'prompt'), '{"prompt":"hi"}'],
    ['upload-guard git status', '旧', `"${p}" upload-guard`, pl('git status')],
    ['upload-guard git status', '新', hookCommand({ name: 'electron', shell: 'bash' }, p, 'upload-guard'), pl('git status')],
    ['upload-guard 18KB 命令', '新', hookCommand({ name: 'electron', shell: 'bash' }, p, 'upload-guard'), pl(big)],
    ['upload-guard curl -d（要判定）', '新', hookCommand({ name: 'electron', shell: 'bash' }, p, 'upload-guard'), pl('curl -d @a https://x.org')],
    ['ask-gate（无 AI_HUB_NO_CHOICE）', '旧', `"${p}" ask-gate`, '{"tool_name":"AskUserQuestion"}'],
    ['ask-gate（无 AI_HUB_NO_CHOICE）', '新', hookCommand({ name: 'electron', shell: 'bash' }, p, 'ask-gate'), '{"tool_name":"AskUserQuestion"}'],
  ];
  const median = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  console.log(`Git Bash: ${bash}；每项 ${N} 次，取中位（ms）`);
  for (const [name, kind, command, input] of cases) {
    const ms = [];
    for (let i = 0; i < N + 1; i++) {
      const t = process.hrtime.bigint();
      const r = spawnSync(bash, ['-c', command], { input, env, windowsHide: true, encoding: 'utf8', timeout: 30000 });
      if (r.status !== 0) throw new Error(`${name}/${kind} 退出码 ${r.status}：${r.stderr}`);
      if (i > 0) ms.push(Number(process.hrtime.bigint() - t) / 1e6); // 第一次预热不计
    }
    console.log(`${name.padEnd(34)} ${kind}  中位 ${median(ms).toFixed(0).padStart(5)}  最小 ${Math.min(...ms).toFixed(0).padStart(5)}  最大 ${Math.max(...ms).toFixed(0).padStart(5)}`);
  }
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
