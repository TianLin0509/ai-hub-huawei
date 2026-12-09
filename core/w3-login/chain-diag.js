'use strict';
// w3 登录兜底链诊断（2026-12-09，设计稿 B v2 §6）：只在本机记最近 20 次登录尝试「每一步怎么了」，便于定位「不同人情况不一样」。
// 严格白名单：只存枚举、原因键、毫秒数与取整后的数字；不存域名、IP、路径、网址、Cookie、令牌、key、账号、邮箱、工号或任何自由文本。
// 一键反馈只取 feedbackSummary() 的 1–2 行受控文本（接 core/hub-feedback-slim.js），不倾倒整份文件。
const fs = require('node:fs');
const path = require('node:path');

const FILE = 'chain-diag.json';
const KEEP = 20;
const SOURCES = ['pill', 'onboarding', 'feature'];
const STEPS = ['xgate', 'browser', 'edge', 'builtin'];
const STEP_OUTCOMES = ['done', 'next', 'blocked', 'ok', 'need-login', 'error', 'aborted'];
const OUTCOMES = ['ok', 'need-login', 'error', 'unknown', 'checking', 'logging-in'];
const XGATE = ['on', 'off', 'no-xgate', 'unknown'];
const COMPAT = ['none', 'hkcu', 'hklm'];
const CLAIM = ['ok', 'needs_login', 'w3_paused', 'timeout', 'network', 'failed', 'other'];
// 原因键：只收已知枚举（登录状态原因 + 链内与回传原因），其它一律丢（复审 P2-1：宽松正则会放过形如 key、工号的串）。
const EXTRA_REASONS = ['advance', 'auto-advance', 'no-xgate', 'fallback', 'not-accepted', 'need-login', 'error', 'ok', 'cancel', 'no-progress', 'browser-waiting', 'browser-importing', 'opening-edge',
  'cb-busy', 'cb-dns', 'cb-loop', 'cb-no-cookie', 'cb-not-user', 'cb-open-failed', 'cb-port', 'cb-timeout', 'cb-cancelled'];
let reasonSet = null;
const knownReason = r => {
  if (!reasonSet) { reasonSet = new Set(EXTRA_REASONS); try { for (const k of Object.keys(require('./state').REASONS)) reasonSet.add(k); } catch { /* 只用内置表 */ } }
  return reasonSet.has(r);
};

const fileOf = dataDir => path.join(dataDir, 'w3-login', FILE);
const pick = (v, list, dflt) => (list.includes(v) ? v : dflt);
const int = (v, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : 0; };

function cleanEntry(e) {
  if (!e || typeof e !== 'object') return null;
  const steps = (Array.isArray(e.steps) ? e.steps : []).slice(0, 6).map(s => (s && typeof s === 'object' && STEPS.includes(s.step) ? {
    step: s.step, outcome: pick(s.outcome, STEP_OUTCOMES, 'error'), reason: knownReason(String(s.reason || '')) ? String(s.reason) : '', ms: int(s.ms, 3600000),
  } : null)).filter(Boolean);
  const out = { at: int(e.at, 1e14), source: pick(e.source, SOURCES, 'pill'), steps, outcome: pick(e.outcome, OUTCOMES, 'unknown'),
    xgate: pick(e.xgate, XGATE, 'unknown'), edgeCompat: pick(e.edgeCompat, COMPAT, 'none') };
  if (e.freeMB != null) out.freeMB = Math.floor(int(e.freeMB, 1 << 20) / 256) * 256;
  if (e.claimCode != null) out.claimCode = pick(e.claimCode, CLAIM, 'other');
  return out;
}

function read(dataDir, fsModule = fs) {
  let v;
  try { v = JSON.parse(fsModule.readFileSync(fileOf(dataDir), 'utf8')); } catch { return []; }
  return (Array.isArray(v?.entries) ? v.entries : []).map(cleanEntry).filter(Boolean).slice(-KEEP);
}

function write(dataDir, entries, fsModule = fs) {
  const file = fileOf(dataDir);
  fsModule.mkdirSync(path.dirname(file), { recursive: true });
  require('../atomic-write').writeFileAtomic(fsModule, file, JSON.stringify({ entries: entries.slice(-KEEP) }));
}

function record(dataDir, entry, { fsModule = fs } = {}) {
  if (!dataDir) return false;
  const e = cleanEntry(entry);
  if (!e) return false;
  try { write(dataDir, [...read(dataDir, fsModule), e], fsModule); return true; } catch { return false; }
}

// 把领 key 的结果码补到最近一条（一道题「登录并继续领取」用）。since：只补这次点击之后开始的那条，
// 本次登录没留下记录时不去改上一条历史（复审 P1-1）。
function noteClaim(dataDir, code, { fsModule = fs, since = 0 } = {}) {
  if (!dataDir) return false;
  const list = read(dataDir, fsModule);
  if (!list.length) return false;
  if (since && list[list.length - 1].at < since) return false;
  list[list.length - 1].claimCode = pick(code, CLAIM, 'other');
  try { write(dataDir, list, fsModule); return true; } catch { return false; }
}

const STEP_TEXT = { xgate: '免密', browser: '日常浏览器', edge: '登录小窗', builtin: '内置窗口' };
const SOURCE_TEXT = { pill: '右上角', onboarding: '首次准备 / 领 key', feature: '功能页' };

// 一键反馈「当时的状态」里的 1–2 行；没有记录返回空串。只拼白名单枚举，不含任何原文。
function feedbackSummary({ dataDir = '', now = Date.now(), fsModule = fs } = {}) {
  if (!dataDir) return '';
  const list = read(dataDir, fsModule);
  if (!list.length) return '';
  const last = list[list.length - 1];
  const path_ = last.steps.map(s => `${STEP_TEXT[s.step]}${s.outcome === 'blocked' ? '（Edge 不可用）' : ''}${s.reason ? ` ${s.reason}` : ''}`).join(' → ') || '无';
  const mins = Math.max(0, Math.round((now - last.at) / 60000));
  const tail = `${last.claimCode ? `，领 key ${last.claimCode}` : ''}，免密 ${last.xgate}${last.edgeCompat !== 'none' ? `，Edge 兼容层 ${last.edgeCompat}` : ''}`;
  const fails = list.filter(e => e.outcome !== 'ok').length;
  return `最近一次 w3 登录（${SOURCE_TEXT[last.source]}，${mins} 分钟前）：${path_}，结果 ${last.outcome}${tail}；近 ${list.length} 次里 ${fails} 次没登上`;
}

module.exports = { FILE, KEEP, record, noteClaim, read, feedbackSummary, cleanEntry };
