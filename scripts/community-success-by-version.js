#!/usr/bin/env node
'use strict';
// 收件机上看「每个版本的对话成功率」（2026-12-09 D2）：读本机收件存储里按版本累计的对话结果计数，
// 列出各版本的设备数、发出、回复、失败与成功率，并把最新版和上一版对比。只读，不改任何文件。
// 用法：node scripts/community-success-by-version.js [--data-dir <Hub 数据目录>] [--days 7] [--json]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { summarizeByVersion, WORDS } = require('../core/turn-outcome');

function arg(name, fallback) { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; }
const dataDir = arg('--data-dir', process.env.CLAUDE_HUB_DATA_DIR || path.join(os.homedir(), '.claude-session-hub'));
const days = Math.max(1, Math.min(30, Number(arg('--days', 7)) || 7));
const file = path.join(dataDir, 'community', 'hub-store.json');

let state;
try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
  console.error(`读不到收件存储 ${file}：${error.message}（这台不是收件机，或还没收到过心跳）`);
  process.exit(1);
}
const s = summarizeByVersion(state, { days, now: Date.now() });
if (process.argv.includes('--json')) { console.log(JSON.stringify(s, null, 2)); process.exit(0); }

const pct = r => (r == null ? '—' : (r * 100).toFixed(1) + '%');
const top = v => Object.entries(v.errors).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w, n]) => `${WORDS[w] || w} ${n}`).join('、') || '无';
console.log(`最近 ${days} 天按版本的对话成功率（成功率 = 回复 ÷（回复 + 失败））`);
console.log('版本\t设备\t发出\t回复\t失败\t成功率\t主要失败');
for (const v of s.versions) console.log(`${v.ver}\t${v.devices}\t${v.sent}\t${v.ok}\t${v.failed}\t${pct(v.rate)}\t${top(v)}`);
if (s.latest && s.previous) {
  const d = (s.latest.rate - s.previous.rate) * 100;
  console.log(`\n${s.latest.ver} 比 ${s.previous.ver}：成功率 ${pct(s.latest.rate)} vs ${pct(s.previous.rate)}（${d >= 0 ? '+' : ''}${d.toFixed(1)} 个百分点；样本 ${s.latest.ok + s.latest.failed} vs ${s.previous.ok + s.previous.failed} 轮）`);
} else console.log('\n还不够两个版本的数据，暂时没法对比。');
