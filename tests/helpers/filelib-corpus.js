'use strict';
// 文件库测试与开销实测用的合成语料：按各家 CLI 的真实落盘格式写 transcript / 历史库。
// 只写测试目录里的文件，不碰真实数据目录。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const iso = ms => new Date(ms).toISOString();
const sha = value => crypto.createHash('sha256').update(String(value)).digest('hex');

function writeLines(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8');
}

// ops: [{ tool: 'Write'|'Edit'|'MultiEdit', path, at }]；text：每轮一句对话正文。
function writeClaude(root, { sid, cwd, ops = [], start = Date.now() - 3600_000, prompt = '帮我整理一下文件' } = {}) {
  const rows = [];
  let at = start;
  rows.push({ type: 'user', uuid: `${sid}-u0`, sessionId: sid, cwd, timestamp: iso(at), message: { role: 'user', content: prompt } });
  ops.forEach((op, index) => {
    at = op.at || at + 1000;
    const input = op.tool === 'Bash' ? { command: op.command || '' } : op.tool === 'MultiEdit'
      ? { file_path: op.path, edits: [{ old_string: 'a', new_string: 'b' }] }
      : op.tool === 'Edit' ? { file_path: op.path, old_string: 'a', new_string: 'b' }
        : { file_path: op.path, content: 'x'.repeat(op.contentChars || 40) };
    rows.push({
      type: 'assistant', uuid: `${sid}-a${index}`, sessionId: sid, cwd, timestamp: iso(at),
      message: { role: 'assistant', content: [
        { type: 'text', text: `已处理第 ${index + 1} 个文件` },
        { type: 'tool_use', id: `toolu_${sid}_${index}`, name: op.tool || 'Write', input },
      ] },
    });
    // 命令输出（tool_result 行）：脚本生成的文件路径常常只出现在这里。
    if (op.result != null) {
      rows.push({ type: 'user', uuid: `${sid}-r${index}`, sessionId: sid, cwd, timestamp: iso(at + 1),
        message: { role: 'user', content: [{ tool_use_id: `toolu_${sid}_${index}`, type: 'tool_result', content: op.result }] } });
    }
  });
  const file = path.join(root, `proj-${sid.slice(0, 6)}`, `${sid}.jsonl`);
  writeLines(file, rows);
  return file;
}

function patchText(entries) {
  const lines = ['*** Begin Patch'];
  for (const entry of entries) {
    lines.push(`*** ${entry.add ? 'Add' : 'Update'} File: ${entry.path}`);
    lines.push(entry.add ? '+新内容' : '@@\n-旧\n+新');
  }
  lines.push('*** End Patch');
  return lines.join('\n');
}

// ops: [{ path, add?: true, at }]，每个 op 一次 apply_patch。
function writeCodex(root, { sid, cwd, ops = [], start = Date.now() - 3600_000, prompt = '改一下这个脚本' } = {}) {
  const rows = [{ timestamp: iso(start), type: 'session_meta', payload: { id: sid, cwd, originator: 'codex_cli_rs', cli_version: '0.60.0', timestamp: iso(start) } }];
  rows.push({ timestamp: iso(start + 10), type: 'event_msg', payload: { type: 'user_message', message: prompt } });
  rows.push({ timestamp: iso(start + 10), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } });
  let at = start + 1000;
  ops.forEach((op, index) => {
    at = op.at || at + 1000;
    rows.push({ timestamp: iso(at), type: 'response_item', payload: { type: 'custom_tool_call', status: 'completed', call_id: `call_${sid}_${index}`, name: 'apply_patch', input: patchText([op]) } });
  });
  rows.push({ timestamp: iso(at + 10), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '改好了' }] } });
  const day = new Date(start);
  const file = path.join(root, String(day.getUTCFullYear()), String(day.getUTCMonth() + 1).padStart(2, '0'), String(day.getUTCDate()).padStart(2, '0'), `rollout-${iso(start).replace(/[:.]/g, '-')}-${sid}.jsonl`);
  writeLines(file, rows);
  return file;
}

// Kimi wire.jsonl：tool.call 事件，WriteFile / StrReplaceFile。
function writeKimi(root, { sid, ops = [], start = Date.now() - 3600_000, prompt = '写个报告' } = {}) {
  const t = ms => ms / 1000;
  const rows = [{ type: 'turn.prompt', time: t(start), input: prompt }];
  let at = start + 1000;
  ops.forEach((op, index) => {
    at = op.at || at + 1000;
    rows.push({ type: 'context.append_loop_event', time: t(at), event: { type: 'tool.call', id: `kimi-call-${index}`, name: op.tool || 'WriteFile', arguments: JSON.stringify({ path: op.path, content: '内容' }) } });
  });
  rows.push({ type: 'context.append_loop_event', time: t(at + 10), event: { type: 'content.part', part: { type: 'text', text: '写好了' } } });
  rows.push({ type: 'context.append_loop_event', time: t(at + 20), event: { type: 'step.end' } });
  const file = path.join(root, `wd_demo_${sid.slice(0, 6)}`, `session_${sid}`, 'agents', 'main', 'wire.jsonl');
  writeLines(file, rows);
  return file;
}

// ACP 历史库：结构与 core/acp-history-store.js 一致（metadata / turns / items）。
function writeAcp(dir, { hubId, cwd, kind = 'qwen', ops = [], start = Date.now() - 3600_000 } = {}) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sha(hubId)}.json.sqlite`);
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS metadata (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS migration (id INTEGER PRIMARY KEY CHECK(id=1), source TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, ordinal INTEGER UNIQUE NOT NULL, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS items (turn_id TEXT NOT NULL, id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      value TEXT NOT NULL, PRIMARY KEY(turn_id,id), UNIQUE(turn_id,ordinal));`);
  db.prepare('INSERT OR REPLACE INTO metadata VALUES (1, ?)').run(JSON.stringify({ backend: 'acp', kind, cwd, sessionId: 'thread-1' }));
  db.prepare('INSERT OR REPLACE INTO turns VALUES (?, ?, ?)').run('t1', 0, JSON.stringify({ id: 't1', status: 'completed' }));
  let at = start;
  db.prepare('INSERT OR REPLACE INTO items VALUES (?, ?, ?, ?)').run('t1', 't1:user', 0, JSON.stringify({ id: 't1:user', type: 'userMessage', text: '改个文件' }));
  ops.forEach((op, index) => {
    at = op.at || at + 1000;
    const item = { id: `t1:tool:c${index}`, type: 'acpTool', toolCallId: `c${index}`, kind: op.kind || 'edit', title: op.title || `Write ${path.basename(op.path)}`,
      status: 'completed', locations: [{ path: op.path }], rawInput: { file_path: op.path }, result: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
      hubStartedAt: at, hubCompletedAt: at + 5, ...(op.item || {}) };
    db.prepare('INSERT OR REPLACE INTO items VALUES (?, ?, ?, ?)').run('t1', item.id, index + 1, JSON.stringify(item));
  });
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  return file;
}

module.exports = { writeClaude, writeCodex, writeKimi, writeAcp, patchText, sha };
