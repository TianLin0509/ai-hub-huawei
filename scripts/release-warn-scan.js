#!/usr/bin/env node
'use strict';
// 发版冒烟的告警/乱码扫描（2026-12-12）。
// 起因：12-11 一次改动往 CodeAgent 注入了带不配对括号的 permissions.deny 规则，真实会话里刷满
// 「Invalid permission rule」「Mismatched parentheses」（用户看到的是「后台大量乱码」），单测和替身冒烟都没拦住。
// 这里只认几类明确的坏信号，宁漏勿误：
//   1. 权限规则无效：Invalid permission rule
//   2. 括号/引号不配对：Mismatched parentheses / brackets / braces / quotes
//   3. 设置文件解析失败：Failed to parse settings；或同一行里提到 settings*.json 又出现 parse error / SyntaxError / Unexpected token / 解析失败
//   4. 不可读字符：同一行连续 ≥3 个 U+FFFD；「锟斤拷」「烫烫烫」；同一行连续 ≥12 个 U+0080–U+00FF（cp1252 的标点也算进这一串）——UTF-8 被当 Latin-1/cp1252 解出的典型样子
// ANSI 转义序列（含 JSON 里转义成 \u001b 的写法）先剥掉再判。
//
//   node scripts/release-warn-scan.js <文件或目录>...     有命中退出码 1，逐条打印
const fs = require('fs');
const path = require('path');

const MAX_HITS = 50;
const MAX_LINE = 300;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 5000;
const MAX_DEPTH = 16;
const EXTS = new Set(['.log', '.txt', '.json', '.jsonl', '.md']);
// Chromium 的二进制存储目录（leveldb 的 *.log 是二进制，按文本解会出一串 U+FFFD）；隔离 Hub 数据目录里都有
const SKIP_DIRS = new Set(['node_modules', '.git', 'local storage', 'session storage', 'indexeddb', 'cache', 'code cache', 'gpucache', 'dawncache', 'dawngraphitecache', 'dawnwebgpucache', 'grshadercache', 'graphitedawncache', 'shadercache', 'blob_storage', 'service worker', 'shared_proto_db', 'databases', 'webstorage', 'crashpad',
  // 会话转写：Hub 从本机历史会话原文生成，内容是用户与模型的对话（可能本来就带坏字），不是这次运行的日志（12-12 322 冒烟误报）
  'transcripts']);

// cp1252 在 0x80–0x9F 放的那些标点（UTF-8 中文按 cp1252 解出来会夹着它们）
const LATIN1_RUN = /[\u0080-\u00FF\u20AC\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u017D\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u017E\u0178]{12,}/g;
// 一串里至少 8 个是 U+0080–U+00FF、且至少 4 种不同字符：排除「——————」「······」「……」这类分隔线
function latin1Garbled(line) {
  for (const m of line.match(LATIN1_RUN) || []) {
    if ((m.match(/[\u0080-\u00FF]/g) || []).length >= 8 && new Set(m).size >= 4) return true;
  }
  return false;
}
const RULES = [
  { id: 'invalid-permission-rule', test: line => /Invalid permission rule/i.test(line) },
  // 12-17：规则中间的「:*」——较严版本报 Invalid permission rule（上一条已认），较宽松的 Claude Code 只打这句告警、照用通配，也算坏信号
  { id: 'colon-star-mid', test: line => /:\* (that )?is not at the end|The :\* pattern must be at the end|Files with errors are skipped entirely/i.test(line) },
  { id: 'mismatched', test: line => /Mismatched (parenthes|bracket|brace|quote)/i.test(line) },
  { id: 'settings-parse', test: line => /Failed to parse settings/i.test(line)
    || (/settings(\.[\w-]+)?\.json/i.test(line) && /parse error|SyntaxError|Unexpected token|解析失败/i.test(line)) },
  { id: 'garbled', test: line => /\uFFFD{3,}/.test(line) || /锟斤拷|烫烫烫/.test(line) || latin1Garbled(line) },
];

// CSI / OSC / 单字符转义；以及 JSON 文本里转义后的 \u001b[...m
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\\u001b\[[0-?]*[ -/]*[@-~]/gi;
function stripAnsi(text) { return String(text || '').replace(ANSI, ''); }

// 返回命中行（「[来源][规则] 行内容」，每条 ≤300 字），同样的行只记一次，最多 50 条
function scanText(text, from = 'text', hits = []) {
  const seen = new Set(hits);
  for (const raw of stripAnsi(text).split(/\r?\n/)) {
    if (hits.length >= MAX_HITS) break;
    const line = raw.trim();
    if (!line) continue;
    const rule = RULES.find(r => r.test(line));
    if (!rule) continue;
    const entry = `[${from}][${rule.id}] ${line}`.slice(0, MAX_LINE);
    if (seen.has(entry)) continue;
    seen.add(entry);
    hits.push(entry);
  }
  return hits;
}

// 前 8 KB 里有 NUL 字节就当二进制，不扫（leveldb、崩溃转储之类）
function looksBinary(buf) { return buf.subarray(0, 8192).includes(0); }

function readHead(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, MAX_FILE_BYTES));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n);
  } finally { fs.closeSync(fd); }
}

// paths：文件或目录（递归）；只读 .log/.txt/.json/.jsonl/.md，单文件读前 4 MB；跳过 node_modules、Chromium 二进制存储目录、
// 符号链接和目录联接（卡片成员的镜像用户目录全是联接，不能顺着扫到真实用户目录）。读不了的文件跳过。
// 硬链接（链接数 > 1）的文件同样跳过：镜像用户目录里的文件、卡片独立配置目录里的登录与设置文件都是用户真实文件的硬链接，
// 内容是用户自己的（例如主目录里别的软件留下的 GBK 文本），不是这次运行的输出（2026-12-15 338 黄区网关包级测 garbled 11 处误报）。
function scanPaths(paths, { onFile = null } = {}) {
  const hits = [];
  const visited = new Set();
  let files = 0;
  const visit = (p, depth, explicit) => {
    if (hits.length >= MAX_HITS || files >= MAX_FILES || !p) return;
    const abs = path.resolve(String(p));
    const key = abs.toLowerCase();
    if (visited.has(key)) return;
    visited.add(key);
    let st;
    try { st = fs.lstatSync(abs); } catch { return; }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      if (depth >= MAX_DEPTH || (!explicit && SKIP_DIRS.has(path.basename(abs).toLowerCase()))) return;
      let names = [];
      try { names = fs.readdirSync(abs); } catch { return; }
      for (const name of names.sort()) visit(path.join(abs, name), depth + 1, false);
      return;
    }
    if (!st.isFile() || !EXTS.has(path.extname(abs).toLowerCase()) || Number(st.nlink) > 1) return;
    let buf;
    try { buf = readHead(abs); } catch { return; }
    files += 1;
    if (onFile) onFile(abs);
    if (looksBinary(buf)) return;
    scanText(buf.toString('utf8'), abs, hits);
  };
  for (const p of [].concat(paths || [])) visit(p, 0, true);
  return hits;
}

module.exports = { scanText, scanPaths, stripAnsi, RULES, MAX_HITS, MAX_LINE };

if (require.main === module) {
  const hits = scanPaths(process.argv.slice(2));
  for (const h of hits) console.log(h);
  console.log(hits.length ? `告警/乱码命中 ${hits.length} 条` : '没有告警/乱码');
  process.exitCode = hits.length ? 1 : 0;
}
