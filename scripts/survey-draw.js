#!/usr/bin/env node
'use strict';
// 「AI HUB 用户调研」开奖脚本（2026-12-07）：输入内源 Issue 列表 JSON + 种子（公告日上证指数收盘点数），
// 输出资格名单（5 题均有效作答、按首条 Issue 编号排序）与中签名单。纯确定性：同一份 Issue 列表和种子，任何人复算结果都一样。
// 有效作答判定与界面共用 core/survey-answer-rules.js；活动起止与名额默认取 core/feature-survey-config.json（end 留空表示长期开放，可按需传 --end 截止日期）。
// 用法：node scripts/survey-draw.js --issues issues.json --seed 3412.50 [--seats 5] [--start 2026-12-07] [--end YYYY-MM-DD] [--json]
const fs = require('fs');
const path = require('path');
const RULES = require('../core/survey-answer-rules.js');

function loadConfig() {
  try { return require('../core/feature-survey-config.json'); } catch { return {}; }
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

// 接受 GitLab/GitHub 风格的 Issue 数组，或 { issues: [...] } 包一层
function readIssues(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const list = Array.isArray(raw) ? raw : Array.isArray(raw && raw.issues) ? raw.issues : null;
  if (!list) throw new Error(`Issue 列表格式不对：${file}`);
  return list;
}

function runDraw(issues, { seed, seats, start, end } = {}) {
  const cfg = loadConfig();
  const opt = {
    start: start !== undefined ? String(start).trim() : String(cfg.start || '').trim(),
    end: end !== undefined ? String(end).trim() : String(cfg.end || '').trim(),
  };
  const n = Number(seats ?? cfg.seats ?? 5);
  const eligible = RULES.eligibleList(issues, opt);
  const { seed: normSeed, winners } = RULES.draw(eligible, seed, n);
  return { start: opt.start, end: opt.end, seats: n, seed: normSeed, eligible, winners };
}

function formatText(r) {
  const lines = [];
  const periodLabel = r.start && r.end ? `${r.start} 至 ${r.end}`
    : r.start ? `${r.start} 起（长期开放）`
    : r.end ? `截至 ${r.end}`
    : '长期开放';
  lines.push(`活动期：${periodLabel}；名额 ${r.seats}；种子 ${r.seed}`);
  lines.push(`资格名单（${r.eligible.length} 人，按首条 Issue 编号排序）：`);
  r.eligible.forEach((e, i) => lines.push(`  ${i}. ${e.author}  首条 #${e.firstIid}  各题 ${e.iids.map(x => '#' + x).join(' ')}`));
  lines.push(`中签名单（${r.winners.length} 人）：`);
  for (const w of r.winners) lines.push(`  第 ${w.round} 轮：SHA-256("${r.seed}#${w.round}") mod ${w.poolSize} = ${w.index} → ${w.author}（首条 #${w.firstIid}）`);
  return lines.join('\n');
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (!args.issues || args.seed === undefined || args.seed === true || !String(args.seed).trim()) {
    console.error('用法：node scripts/survey-draw.js --issues <Issue 列表.json> --seed <上证收盘点数> [--seats N] [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--json]');
    return 2;
  }
  const r = runDraw(readIssues(path.resolve(String(args.issues))), {
    seed: args.seed,
    seats: args.seats === true ? undefined : args.seats,
    start: args.start === true ? undefined : args.start,
    end: args.end === true ? undefined : args.end,
  });
  console.log(args.json ? JSON.stringify(r, null, 2) : formatText(r));
  return 0;
}

module.exports = { parseArgs, readIssues, runDraw, formatText, main };
if (require.main === module) process.exitCode = main();
