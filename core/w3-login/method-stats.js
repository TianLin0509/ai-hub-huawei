'use strict';
// w3 登录方式统计（2026-12-08 定：只存本机）：每次登上 w3 时记一笔「xGate 自动登上」还是「用户手动输入」，按天累加次数。
// 只记日期和两类次数，不记账号、时间点或任何页面内容；不上报，只在一键反馈的「当时的状态」里带一行，便于看同事是否真在用免密。
const fs = require('node:fs');
const path = require('node:path');

const FILE = 'login-methods.json';
const KEEP_DAYS = 30;
const KINDS = ['xgate', 'manual', 'browser']; // browser：默认浏览器回传（2026-12-09）

const pad = n => String(n).padStart(2, '0');
const dayOf = ms => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const fileOf = dataDir => path.join(dataDir, 'w3-login', FILE);

// 读出来只认「YYYY-MM-DD → { xgate, manual 非负整数 }」，文件损坏或有别的字段一律丢掉（审查 m6 P2-2）。
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
function read(file, fsModule = fs) {
  let v;
  try { v = JSON.parse(fsModule.readFileSync(file, 'utf8')); } catch { return { days: {} }; }
  const days = {};
  for (const [d, c] of Object.entries(v && typeof v.days === 'object' && v.days ? v.days : {})) {
    if (!DAY_RE.test(d) || !c || typeof c !== 'object') continue;
    const clean = {};
    for (const k of KINDS) { const n = Number(c[k]); if (Number.isInteger(n) && n > 0) clean[k] = n; }
    if (Object.keys(clean).length) days[d] = clean;
  }
  return { days };
}

// 这次登录算哪一类：页面向 xGate 要票据成功且用户没动键盘鼠标 = xgate；用户在小窗里输入过 = manual；
// 两者都没有（登录态本来就还在）不记。
function kindOf(r) {
  if (!r || r.outcome !== 'ok') return '';
  if (r.manualInput) return 'manual';
  return r.xgateOk ? 'xgate' : '';
}

function bump(dataDir, kind, { now = Date.now(), fsModule = fs } = {}) {
  if (!dataDir || !KINDS.includes(kind)) return false;
  const file = fileOf(dataDir);
  const v = read(file, fsModule);
  const day = dayOf(now);
  const cutoff = dayOf(now - KEEP_DAYS * 86400000);
  const days = {};
  for (const [d, c] of Object.entries(v.days)) if (d > cutoff) days[d] = c;
  days[day] = { ...(days[day] || {}), [kind]: (Number(days[day]?.[kind]) || 0) + 1 };
  try {
    fsModule.mkdirSync(path.dirname(file), { recursive: true });
    require('../atomic-write').writeFileAtomic(fsModule, file, JSON.stringify({ days }, null, 1));
    return true;
  } catch { return false; }
}

// 近 N 天各类合计（browser：默认浏览器回传，2026-12-09 新增）。
function summary(dataDir, { now = Date.now(), fsModule = fs, days = KEEP_DAYS } = {}) {
  const out = { xgate: 0, manual: 0, browser: 0, days: 0 };
  if (!dataDir) return out;
  const v = read(fileOf(dataDir), fsModule);
  const cutoff = dayOf(now - days * 86400000);
  for (const [d, c] of Object.entries(v.days)) {
    if (d <= cutoff || !c) continue;
    out.days += 1;
    for (const k of KINDS) out[k] += Number(c[k]) || 0;
  }
  return out;
}

// 一键反馈「当时的状态」里的一行；没有记录返回空串。
function feedbackSummary({ dataDir = '', now = Date.now(), fsModule = fs } = {}) {
  const s = summary(dataDir, { now, fsModule });
  if (!s.xgate && !s.manual && !s.browser) return '';
  return `近 ${KEEP_DAYS} 天 xGate 自动登上 ${s.xgate} 次，手动输入 ${s.manual} 次${s.browser ? `，日常浏览器登录 ${s.browser} 次` : ''}`;
}

module.exports = { FILE, kindOf, bump, summary, feedbackSummary };
