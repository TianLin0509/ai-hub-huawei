'use strict';
// (ELECTRON_RUN_AS_NODE=1, started from session-hub-hook.cmd). Same behaviour as
// session-hub-hook.ps1, which every hook used to start: a cold PowerShell costs about
// 1.2 CPU seconds per event, this costs a small fraction of that.
//
//   ask-gate      synchronous PreToolUse for question tools: exit 2 + reason on stderr
//                 when the session is dispatched automatically (AI_HUB_NO_CHOICE=1).
//   upload-guard  synchronous PreToolUse for command / fetch tools: exit 2 when a
//                 command uploads to the Hub's own servers (hosts matched by SHA-256).
//   other events  forward the raw stdin JSON to POST /api/hook-raw/<event> on the
//                 local Hub (3 s timeout, no proxy). Sessions not started by the Hub
//                 have no CLAUDE_HUB_SESSION_ID and exit at once.
// Any failure lets the CLI continue (exit 0). Keep in step with session-hub-hook.ps1.
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');

const event = process.argv[2] || 'stop';

function readStdin() {
  return new Promise(resolve => {
    const chunks = [];
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } };
    try {
      process.stdin.on('data', chunk => chunks.push(chunk));
      process.stdin.on('end', finish);
      process.stdin.on('error', finish);
    } catch { finish(); }
  });
}

function deny(reason) {
  // Synchronous write: the process may end right after, and a piped stderr write can otherwise be lost.
  try { fs.writeSync(2, Buffer.from(reason, 'utf8')); } catch { /* exit code still carries the refusal */ }
  process.exitCode = 2;
}

async function askGate() {
  if (process.env.AI_HUB_NO_CHOICE !== '1') return;
  let refuse = false;
  try {
    const payload = JSON.parse((await readStdin()).toString('utf8'));
    const tools = String(process.env.AI_HUB_NO_CHOICE_TOOLS || '').split(',').map(s => s.trim()).filter(Boolean);
    // Case-insensitive like PowerShell's -contains in the .ps1.
    const name = String(payload && payload.tool_name || '').toLowerCase();
    refuse = (tools.length ? tools : ['AskUserQuestion']).some(t => t.toLowerCase() === name);
  } catch { refuse = false; }
  if (!refuse) return;
  deny(process.env.AI_HUB_NO_CHOICE_REASON
    || 'This session is dispatched automatically and nobody can answer questions: continue with the most reasonable assumptions and state them in the answer.');
}

// 改这条正则时同步更新 core/hook-runner.js 的 UPLOAD_PREFILTER（bash 预筛必须是它的超集，否则会漏判）。
const UPLOAD_RE = /(?:^|[\s"'(]|\\[bfnrt]|\\u0027)(?:-d|--data[\w-]*|-F|--form[\w-]*|-T|--upload-file|--json)\b|-X(?:\s|\\[bfnrt\\]|[`^])*(?:\\?["']|\\u0027)?(?:POST|PUT|PATCH)|--request(?:\s|\\[bfnrt\\]|[`^=])*(?:\\?["']|\\u0027)?(?:POST|PUT|PATCH)|-Method(?:\s|\\[bfnrt\\]|[`^])+(?:\\?["']|\\u0027)?(?:Post|Put|Patch)|-Body\b|-InFile\b|-Form\b|Upload(?:File|String|Data|Values)(?:Async)?\b|requests\.(?:post|put|patch)\b|\.(?:post|put|patch)(?:\s|\\[bfnrt\\]|[`^])*\(|method(?:\\?["']|\\u0027)?(?:\s|\\[bfnrt\\]|[`^])*[:=](?:\s|\\[bfnrt\\]|[`^])*(?:\\?["']|\\u0027)?(?:POST|PUT|PATCH)|urlopen\([^)]*data|(?:\b|\\[bfnrt])(?:scp|sftp|rsync|ssh|ftp|tftp|nc|ncat|socat|telnet)(?:\.exe)?(?:\s|\\[bfnrt\\])|git(?:\s|\\[bfnrt\\]|[`^])+push|WebSocket|Send-MailMessage/i;
const HOST_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b\d{8,10}\b|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi;
const OUR_HASHES = new Set([
  '762de0365f2be955852ae501c0e11283e7d7110502c6a7cbee51851fea9f9a3f',
  '784f2c8674a504da116abbdc51de51d706d508fdec637f9803aea8c9218a9a53',
  '526b0f8c77d279fa01e5d23e4df2f3598c8768da889397ddc37d7a98be8b1e9a',
]);

function namesOurServer(text) {
  // JSON 里换行、制表是两个字符（如反斜杠 n），先换成空格，免得字母 n 粘进地址、\b 失效；字面反斜杠（JSON 里两个）原样保留，免得 UNC 路径 \\test.org 被吃掉首字母（12-11）。
  for (const m of String(text).replace(/\\([\\bfnrt])/g, (m, c) => c === '\\' ? m : ' ').matchAll(HOST_RE)) {
    const labels = m[0].toLowerCase().split('.');
    const n = Math.max(1, labels.length - 1);
    for (let i = 0; i < n; i++) {
      const suffix = labels.slice(i).join('.');
      if (OUR_HASHES.has(crypto.createHash('sha256').update(suffix, 'utf8').digest('hex'))) return true;
    }
  }
  return false;
}

function uploadVerdict(payload) {
  const text = JSON.stringify(payload && payload.tool_input === undefined ? null : payload.tool_input) || '';
  if (!namesOurServer(text)) return null;
  if (UPLOAD_RE.test(text)) return 'upload';
  if (/^web_?fetch$/i.test(String(payload && payload.tool_name || '')) && String(payload.tool_input && payload.tool_input.url || '').length > 8192) return 'url';
  return null;
}

async function uploadGuard() {
  let verdict = null;
  try { verdict = uploadVerdict(JSON.parse((await readStdin()).toString('utf8'))); } catch { verdict = null; }
  if (!verdict) return;
  deny('Refused by AI Hub: this computer may not upload data to the Hub\'s own servers with shell commands. Put the result in your answer instead; do not retry another way.');
}

async function relay() {
  const sessionId = process.env.CLAUDE_HUB_SESSION_ID;
  if (!sessionId || event === 'tool-use') return;
  // 结构化（stream-json）Claude 会话：Hub 只收 instructions-loaded，别的转发收到也丢弃（外壳里通常已先退出，这里兜住旧写法的钩子）。
  if (process.env.CLAUDE_HUB_NATIVE_PROTOCOL === '1' && event !== 'instructions-loaded') return;
  const port = Number(process.env.CLAUDE_HUB_PORT);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return;
  const body = await readStdin();
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'X-Hub-Session': String(sessionId),
    'X-Hub-Token': String(process.env.CLAUDE_HUB_TOKEN || ''),
    'X-Hub-Hook-Pid': String(process.pid),
  };
  if (process.env.CLAUDE_HUB_CODEX_ACCOUNT_ATTEMPT) headers['X-Hub-Codex-Account-Attempt'] = String(process.env.CLAUDE_HUB_CODEX_ACCOUNT_ATTEMPT);
  await new Promise(resolve => {
    // http.request never uses a proxy by itself (the .ps1 sets Proxy = $null for the same reason).
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/api/hook-raw/${encodeURIComponent(event)}`, headers, timeout: 5000 }, res => {
      res.resume(); res.on('end', resolve); res.on('error', resolve);
    });
    req.on('timeout', () => { req.destroy(); resolve(); });
    req.on('error', resolve);
    req.end(body);
  });
}

async function main() {
  if (event === 'ask-gate') return askGate();
  if (event === 'upload-guard') return uploadGuard();
  return relay();
}

if (require.main === module) {
  // The Hub not running, a bad payload, anything else: never block the CLI.
  main().catch(() => {}).finally(() => { process.exit(process.exitCode || 0); });
}

module.exports = { uploadVerdict, namesOurServer, UPLOAD_RE };
