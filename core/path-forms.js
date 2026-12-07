'use strict';
// 同一路径在 Windows 上的几种写法（2026-12-07）：deny 规则按字面路径匹配（匹配在 CodeAgent serve 内部），
// 8.3 短名（C:\Users\ABCDEF~1\…）与真实长路径互换就可能对不上，读文件 deny 被绕过。
// 受保护的路径一律同时写：给定写法、真实长路径（fs.realpathSync.native）、8.3 短名（取得到才写），去重。
// 路径还不存在时：从最近一级已存在的上级取长名 / 短名，再拼回不存在的部分（不存在的那几级此刻没有短名，只能按原名）。
const fs = require('fs');
const path = require('path');

const shortCache = new Map();

// 最近一级已存在的上级 + 还不存在的部分（顺序从上到下）。
function splitExisting(p, fsModule = fs) {
  let cur = path.win32.resolve(String(p || ''));
  const rest = [];
  for (let i = 0; i < 64; i++) {
    if (fsModule.existsSync(cur)) return { existing: cur, rest: rest.reverse() };
    const parent = path.win32.dirname(cur);
    if (parent === cur) break;
    rest.push(path.win32.basename(cur));
    cur = parent;
  }
  return { existing: '', rest: [] };
}

// 批量取 8.3 短名（一次 cmd，无窗口）：cmd 的 for 变量 %~sI 给出短名，比 PowerShell 快一个数量级，成员启动时同步调用不卡界面。
// 取不到（关了 8dot3、非 Windows、出错）就是空串。
function lookupShortNames(paths, { execFileSync = require('child_process').execFileSync, platform = process.platform } = {}) {
  const out = new Map();
  const todo = [...new Set(paths.filter(Boolean))].filter(p => { if (shortCache.has(p)) { out.set(p, shortCache.get(p)); return false; } return true; });
  if (!todo.length) return out;
  for (const p of todo) out.set(p, '');
  if (platform !== 'win32') return out;
  try {
    const ok = todo.filter(p => !/["\r\n%*?]/.test(p)); // 通配符会被 for 展开（AG P2-5），这类不查
    if (!ok.length) return out;
    const quoted = ok.map(p => `"${p}"`).join(' ');
    const text = String(execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"for %I in (${quoted}) do @echo %~sI"`],
      { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 10000 }));
    const lines = text.split(/\r?\n/).map(v => v.trim()).filter(Boolean);
    if (lines.length === ok.length) ok.forEach((p, i) => { out.set(p, lines[i]); shortCache.set(p, lines[i]); });
  } catch { /* 取不到就只写长名 */ }
  return out;
}

function longOf(existing, fsModule = fs) {
  try { return fsModule.realpathSync.native(existing); } catch { return existing; }
}

// 一组路径 → 每条的全部写法，按小写去重，保持顺序（AG P0-2：长短名混写也要覆盖）：
//   已存在部分逐段取长名与短名（短名 = 这一级前缀的短路径的最后一段），各段长 / 短做组合；
//   典型路径只有 2–5 段有短名，组合 4–32 条；超过 COMBO_MAX 时只让最后几段变化（受保护目录多在后几段），并保留全长、全短两条。
//   还不存在的部分按原名拼回（此刻没有短名）。
const COMBO_MAX = 128;
function pathForms(paths, { fsModule = fs, shortNames = lookupShortNames } = {}) {
  const parts = (Array.isArray(paths) ? paths : [paths]).filter(Boolean).map(p => ({ given: path.win32.resolve(String(p)), ...splitExisting(p, fsModule) }));
  // 每条已存在部分的长名逐段前缀，一次批量查短名。
  const prefixesOf = long => {
    const root = path.win32.parse(long).root;
    const segs = long.slice(root.length).split('\\').filter(Boolean);
    return { root, segs, prefixes: segs.map((_, i) => path.win32.join(root, ...segs.slice(0, i + 1))) };
  };
  const longs = parts.map(x => (x.existing ? longOf(x.existing, fsModule) : ''));
  const split = longs.map(l => (l ? prefixesOf(l) : null));
  const shorts = shortNames([...parts.map(x => x.existing), ...longs, ...split.flatMap(x => (x ? x.prefixes : []))].filter(Boolean));
  const seen = new Set(), out = [];
  const add = v => { if (!v) return; const k = v.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(v); } };
  parts.forEach((x, i) => {
    add(x.given);
    if (!x.existing) return;
    const sp = split[i];
    // 每段的候选：[长名] 或 [长名, 短名]
    const alts = sp.segs.map((seg, k) => {
      const sh = path.win32.basename(shorts.get(sp.prefixes[k]) || '');
      return sh && sh.toLowerCase() !== seg.toLowerCase() ? [seg, sh] : [seg];
    });
    const varying = alts.map((a, k) => (a.length > 1 ? k : -1)).filter(k => k >= 0);
    let free = varying;
    while (2 ** free.length > COMBO_MAX) free = free.slice(1); // 只让最后几段变化
    const combos = [];
    for (let mask = 0; mask < 2 ** free.length; mask++) {
      combos.push(alts.map((a, k) => { const pos = free.indexOf(k); return pos >= 0 && (mask >> pos) & 1 ? a[1] : a[0]; }));
    }
    combos.push(alts.map(a => a[a.length - 1])); // 全短
    for (const segs of combos) add(path.win32.join(sp.root, ...segs, ...x.rest));
    for (const s2 of [shorts.get(x.existing), shorts.get(longs[i])]) if (s2) add(path.win32.join(s2, ...x.rest));
  });
  return out;
}

// 设备前缀与本机 UNC 写法（12-08 绿区真机：\\?\C:\… 能绕过只写盘符路径的 Read deny）：
// 对全长、全短两种写法各加 \\?\、\\.\ 前缀，以及 \\localhost\X$\、\\127.0.0.1\X$\（serve 匹配不分大小写，一种大小写就够）。
// 只叉全长、全短两种，不和逐段长短组合相乘，控制总数。
function prefixedForms(paths, { fsModule = fs, shortNames = lookupShortNames } = {}) {
  const parts = (Array.isArray(paths) ? paths : [paths]).filter(Boolean).map(p => ({ given: path.win32.resolve(String(p)), ...splitExisting(p, fsModule) }));
  const longs = parts.map(x => (x.existing ? path.win32.join(longOf(x.existing, fsModule), ...x.rest) : x.given));
  const shorts = shortNames(parts.map(x => x.existing).filter(Boolean));
  const seen = new Set(), out = [];
  const add = v => { if (!v) return; const k = v.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(v); } };
  parts.forEach((x, i) => {
    const bases = [longs[i]];
    const sh = x.existing && shorts.get(x.existing);
    if (sh) bases.push(path.win32.join(sh, ...x.rest));
    for (const b of bases) {
      if (!/^[a-zA-Z]:\\/.test(b)) continue;
      add('\\\\?\\' + b); add('\\\\.\\' + b);
      const drive = b[0].toLowerCase();
      add(`\\\\localhost\\${drive}$\\` + b.slice(3)); add(`\\\\127.0.0.1\\${drive}$\\` + b.slice(3));
    }
  });
  return out;
}

function _resetForTest() { shortCache.clear(); }

module.exports = { prefixedForms, pathForms, lookupShortNames, splitExisting, _resetForTest };
