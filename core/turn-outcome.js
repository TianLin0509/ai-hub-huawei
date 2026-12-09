'use strict';
// 对话结果计数（2026-12-09 D2）：每台机器每天「发出几条、拿到回复几条、各类失败几次」，看每个版本的对话成功率。
// 复用 11-26 已批的诊断计数字段（心跳的 dg：「固定词:固定词 → 次数」），不新增字段；只记下面这些固定词和次数，
// 不记对话内容、会话编号、人名。挂在已有的发送 / 收尾 / 失败事件上 +1，不加轮询；随已有的 1 小时心跳送出。
// 失败类别和今晚各线的报错分类对齐（签名初始化、网关排队、连接被拒、连不上、认证过期、无模型权限……）。
const fs = require('node:fs');
const path = require('node:path');

// 第二段固定词 → 一键反馈里显示的中文。键形如 turn:err-refused（满足 dg 键规则：两段小写字母与连字符）。
const WORDS = {
  sent: '发出', ok: '回复',
  'err-signer': '签名初始化', 'err-gw-queue': '网关排队', 'err-refused': '连接被拒', 'err-unreachable': '连不上',
  'err-auth': '认证过期', 'err-no-model': '无模型权限', 'err-quota': '额度用完', 'err-rate': '限流',
  'err-context': '上下文超长', 'err-backend': '后端退出', 'err-proxy-key': '本地通道钥匙', 'err-other': '其他',
};
const FROM = 'turn';
const OWN_RULES = [
  ['err-signer', /首次签名初始化没完成|签名初始化所需的测试输入|签名(?:初始化|探测)[^\n]{0,20}(?:失败|没完成)/],
  ['err-gw-queue', /网关[^\n]{0,30}排队|还没开始回答/],
  ['err-refused', /ECONNREFUSED|connection\s*refused/i],
  // CLI 中途崩退回宿主终端（main.js cli-exit-watch，审查 P1-1）。
  ['err-backend', /CLI 已退出到系统终端/],
];
const KIND_WORD = {
  'too-large': 'err-context', context: 'err-context', 'gateway-key': 'err-auth', auth: 'err-auth',
  'gateway-model': 'err-no-model', model: 'err-no-model', 'gateway-quota': 'err-quota', quota: 'err-quota',
  rate: 'err-rate', 'backend-exit': 'err-backend', 'local-proxy': 'err-proxy-key', refused: 'err-refused',
  service: 'err-unreachable', other: 'err-other',
};

// 一段回复 / 失败原因 → 失败固定词；正常回复返回 null。failed：来自「本轮失败」事件，原文不一定以 API Error 开头。
function categorize(text, { failed = false } = {}) {
  const raw = String(text || '').trim();
  if (!failed && (!raw || raw.length > 800)) return null;
  const help = require('../renderer/turn-error-help');
  const line = failed && !help.isErrorLine(raw) ? 'API Error: ' + raw : raw;
  if (!help.isErrorLine(line)) return null;
  const body = line.slice(0, 2000);
  for (const [word, re] of OWN_RULES) if (re.test(body)) return word;
  // 句号结尾的报错（公司反代的中文原因）也要认：去掉句末标点再交给卡片同一套分类。
  const info = help.classifyError(body.replace(/[。！？]+$/, '').slice(0, 790));
  return (info && KIND_WORD[info.kind]) || 'err-other';
}

// 挂在已有事件上：submitted（发出）、complete（收尾，回复本身是报错的算失败）、error（本轮失败）。
// 同一会话失败与收尾在几秒内先后到达（同一轮的两个信号）只算一次。
function createTurnOutcomeRecorder({ record, now = Date.now, windowMs = 5000 } = {}) {
  const last = new Map();
  const put = (sid, word) => {
    const t = now(), prev = last.get(sid);
    if (prev && t - prev.at <= windowMs && prev.word !== 'sent') return;
    if (last.size > 500) last.clear();
    last.set(sid, { at: t, word });
    try { record(FROM, word); } catch { /* 记不下只影响统计 */ }
  };
  return {
    submitted(sid) { if (sid) { last.set(sid, { at: now(), word: 'sent' }); try { record(FROM, 'sent'); } catch { /* 同上 */ } } },
    complete(sid, text) { if (sid) put(sid, categorize(text) || 'ok'); },
    error(sid, message) { if (sid) put(sid, categorize(message, { failed: true }) || 'err-other'); },
  };
}

// ---- 本机最近 24 小时（一键反馈用；只读本机文件，不发出） ----
const pad = n => String(n).padStart(2, '0');
const hourKey = t => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}`; };
function recentCounts({ dataDir = '', now = Date.now(), fsModule = fs } = {}) {
  let raw;
  try { raw = JSON.parse(fsModule.readFileSync(path.join(dataDir, 'community', 'diag-counts.json'), 'utf8')); } catch { return {}; }
  const from = hourKey(now - 23 * 3600 * 1000), out = {};
  for (const [k, c] of Object.entries(raw && raw.h && typeof raw.h === 'object' ? raw.h : {})) {
    if (k < from || !c || typeof c !== 'object') continue;
    for (const [key, n] of Object.entries(c)) if (Number.isInteger(n) && n > 0) out[key] = (out[key] || 0) + n;
  }
  return out;
}
function feedbackSummary(opts = {}) {
  const c = recentCounts(opts), n = w => c[`${FROM}:${w}`] || 0;
  const errs = Object.keys(WORDS).filter(w => w.startsWith('err-') && n(w)).sort((a, b) => n(b) - n(a)).map(w => `${WORDS[w]} ${n(w)}`);
  if (!n('sent') && !n('ok') && !errs.length) return '';
  return `发出 ${n('sent')} 条、回复 ${n('ok')} 条；失败：${errs.length ? errs.join('、') : '无'}`;
}

// ---- 收件机：按版本汇总（读 hub-store 的 dgv：日期 → 版本 → { c: 计数, h: 设备哈希 }） ----
const verParts = v => String(v || '').split(/[.-]/).map(x => (/^\d+$/.test(x) ? Number(x) : 0));
const verCmp = (a, b) => { const x = verParts(a), y = verParts(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; };
function summarizeByVersion(state, { days = 7, now = Date.now() } = {}) {
  const byVer = {};
  // 起始日按本地日期（和 dg.d 同口径；审查 P1-2：UTC 在北京时间凌晨还是前一天）。
  const fromDay = hourKey(now - (days - 1) * 86400000).slice(0, 10);
  for (const [d, vers] of Object.entries((state && state.dgv) || {})) {
    if (d < fromDay) continue;
    for (const [ver, rec] of Object.entries(vers || {})) {
      const v = byVer[ver] || (byVer[ver] = { ver, sent: 0, ok: 0, failed: 0, freekeyFail: 0, errors: {}, dev: new Set() });
      for (const h of Object.keys(rec.h || {})) v.dev.add(h);
      for (const [k, n] of Object.entries(rec.c || {})) {
        if (k === 'freekey:fail') { v.freekeyFail += n; continue; }
        if (!k.startsWith(FROM + ':')) continue;
        const w = k.slice(FROM.length + 1);
        if (w === 'sent') v.sent += n; else if (w === 'ok') v.ok += n;
        else if (w.startsWith('err-')) { v.failed += n; v.errors[w] = (v.errors[w] || 0) + n; }
      }
    }
  }
  const versions = Object.values(byVer).map(({ dev, ...v }) => ({ ...v, devices: dev.size, rate: v.ok + v.failed ? v.ok / (v.ok + v.failed) : null }))
    .sort((a, b) => verCmp(b.ver, a.ver));
  const withData = versions.filter(v => v.ok + v.failed > 0);
  return { days, versions, latest: withData[0] || null, previous: withData[1] || null };
}

module.exports = { WORDS, FROM, categorize, createTurnOutcomeRecorder, recentCounts, feedbackSummary, summarizeByVersion, hourKey, verCmp };
