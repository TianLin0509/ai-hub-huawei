#!/usr/bin/env node
// 用法：node channel-fake-cli.js <transcript.jsonl> <label>
//   {"type":"prompt","id":"…","text":"…","fence":3,"delay":120}
//     delay 毫秒后写 user 条目并回 {"type":"ack","id"}；text 以 "tool:" 开头时再写 tool_use，
//     6 秒后写 tool_result（被杀就永远不会写，留下悬空工具）。
'use strict';
const fs = require('fs');
const readline = require('readline');
const [file, label] = process.argv.slice(2);
const append = obj => fs.appendFileSync(file, JSON.stringify({ ...obj, pid: process.pid, label, at: Date.now() }) + '\n');
const out = obj => process.stdout.write(JSON.stringify(obj) + '\n');
let toolSeq = 0;
readline.createInterface({ input: process.stdin }).on('line', line => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  // 探针核对前的心跳：能马上回就说明这个进程活着、在读 stdin（区分「环境卡死」与「话真没送到」）。
  if (msg.type === 'ping') { out({ type: 'pong', id: msg.id }); return; }
  if (msg.type !== 'prompt') return;
  setTimeout(() => {
    append({ type: 'user', text: msg.text, fence: msg.fence });
    out({ type: 'ack', id: msg.id });
    if (String(msg.text).startsWith('tool:')) {
      const id = `${process.pid}-${++toolSeq}`;
      append({ type: 'tool_use', id, name: String(msg.text).slice(5) || 'Bash' });
      setTimeout(() => { append({ type: 'tool_result', id }); out({ type: 'done', id: msg.id }); }, Number(process.env.FAKE_TOOL_MS) || 6000);
    } else out({ type: 'done', id: msg.id });
  }, Math.max(0, Number(msg.delay) || 0));
});
setTimeout(() => out({ type: 'ready' }), 30);
setInterval(() => {}, 1 << 30);
