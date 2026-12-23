'use strict';
// Claude Code `--print` 的替身（隔离测试不借号）：不联网、不读任何凭据。
// 「问一下」这样调用：claude --print --resume <会话记录 id> --fork-session --no-session-persistence --output-format text|stream-json ...
// 这里按 --resume 的编号在 CLAUDE_CONFIG_DIR/projects 下找主会话记录，按回放文件（REPLY_FILE，默认同目录 ask-aside-reply.txt）
// 生成答复：{codeword} 换成主会话里最近一次「暗号：xxx」。回放文本取自真机 Haiku 的答复格式（只回暗号）。
// 不写任何记录文件：--no-session-persistence 下真 CLI 也不写，主会话记录不应增长。
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
const value = flag => { const i = argv.indexOf(flag); return i < 0 ? '' : argv[i + 1] || ''; };
const resume = value('--resume');
const format = value('--output-format') || 'text';
const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.USERPROFILE || process.env.HOME || '', '.claude');

function mainTranscript() {
  const projects = path.join(configDir, 'projects');
  if (!resume || !fs.existsSync(projects)) return '';
  for (const dir of fs.readdirSync(projects)) {
    const file = path.join(projects, dir, resume + '.jsonl');
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
  }
  return '';
}

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { stdin += chunk; });
process.stdin.on('end', () => {
  const transcript = mainTranscript();
  if (resume && !transcript) { process.stderr.write(`No conversation found with session ID: ${resume}\n`); process.exit(1); }
  const codes = [...transcript.matchAll(/暗号：([^。"\\\s]+)/g)].map(m => m[1]);
  const template = fs.readFileSync(process.env.CLAUDE_PRINT_REPLAY_FILE || path.join(__dirname, 'ask-aside-reply.txt'), 'utf8').trim();
  const answer = template.replace('{codeword}', codes.at(-1) || '（主会话里没有暗号）');
  if (format === 'stream-json') {
    const sid = require('node:crypto').randomUUID();
    const out = value => process.stdout.write(JSON.stringify(value) + '\n');
    out({ type: 'system', subtype: 'init', session_id: sid, model: value('--model') || 'replay' });
    if (argv.includes('--include-partial-messages')) out({ type: 'stream_event', session_id: sid, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } } });
    out({ type: 'assistant', session_id: sid, message: { role: 'assistant', content: [{ type: 'text', text: answer }] } });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: answer });
  } else process.stdout.write(answer + '\n');
});
