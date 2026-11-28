'use strict';
// 看会话状态对账的数字：node scripts/status-audit-report.js [天数，默认 7]
const fs = require('fs');
const path = require('path');
const { getHubDataDir } = require('../core/data-dir.js');

const days = Math.max(1, Number(process.argv[2]) || 7);
const dir = path.join(getHubDataDir(), 'diagnostics');
let summary = { days: {} };
try { summary = JSON.parse(fs.readFileSync(path.join(dir, 'status-audit-summary.json'), 'utf8')); } catch { /* 还没有数据 */ }

const keys = Object.keys(summary.days).sort().slice(-days);
if (!keys.length) {
  console.log('还没有对账数据：Hub 重启到带对账的版本后，每分钟累计一次。');
  process.exit(0);
}
const total = { checks: 0, mismatches: 0, missedWorking: 0, falseWorking: 0 };
console.log('日期        核对次数  不一致  在干活没显示  没干活却显示');
for (const key of keys) {
  const d = summary.days[key];
  for (const name of Object.keys(total)) total[name] += d[name] || 0;
  console.log(`${key}  ${String(d.checks).padStart(8)}  ${String(d.mismatches).padStart(6)}  ${String(d.missedWorking).padStart(12)}  ${String(d.falseWorking).padStart(12)}`);
}
console.log(`合计：${total.checks} 次核对里 ${total.mismatches} 次不一致（在干活没显示 ${total.missedWorking}，没干活却显示 ${total.falseWorking}）`);

let samples = [];
try {
  samples = fs.readFileSync(path.join(dir, 'status-audit.jsonl'), 'utf8').trim().split('\n').slice(-10)
    .map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
} catch { /* 没有不一致样本 */ }
if (samples.length) {
  console.log('\n最近的不一致样本（每段只记开头一条）：');
  for (const s of samples) {
    console.log(`  ${s.at}  ${s.title || s.id.slice(0, 8)}  ${s.mismatch === 'missed-working' ? '在干活没显示' : '没干活却显示'}`
      + `  界面=${s.shown}(${s.source})  记录=${s.record}${s.reason ? '/' + s.reason : ''}`);
  }
}
