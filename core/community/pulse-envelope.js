'use strict';
// 社区心跳的「信封」（2026-11-29，第二阶段基座）：绿区连不到收件机时，把同一份匿名心跳装进一条群机器人文本消息，
// 收件机再从群里把消息读回来、拆信封、按原来的白名单清洗后入库。
// 只认这一种格式：第一行是固定标记，第二行是紧凑 JSON；内容只有 schema.js sanitizePulse 白名单里的字段（不含姓名、工号、IP、对话）。
const crypto = require('node:crypto');
const { sanitizePulse, MAX_BODY_BYTES } = require('./schema');

const PULSE_TAG = '#community-pulse v1';
const MAX_MESSAGE_BYTES = MAX_BODY_BYTES;
const MAX_WEBHOOKS = 15;
const WEBHOOK_PATH = '/api/werobot/v1/webhook/send';
const RELAY_PATH = '/community/pulse';
const MAX_PULSES_PER_MESSAGE = 60;

const bytes = s => Buffer.byteLength(String(s), 'utf8');

// 心跳 → 一条文本。清洗不过或超长返回 ''（超长先去掉可选的自检计数再试一次）。
function encodePulseMessage(pulse) {
  const clean = sanitizePulse(pulse);
  if (!clean) return '';
  const wrap = obj => `${PULSE_TAG}\n${JSON.stringify(obj)}`;
  let text = wrap(clean);
  if (bytes(text) > MAX_MESSAGE_BYTES && clean.dg) { const { dg, ...rest } = clean; text = wrap(rest); }
  return bytes(text) <= MAX_MESSAGE_BYTES ? text : '';
}

// 一条文本 → 心跳。不是本协议、超长、JSON 坏掉、缺编号或版本不对一律返回 null。
function decodePulseMessage(text) {
  if (typeof text !== 'string' || !text || bytes(text) > MAX_MESSAGE_BYTES) return null;
  const s = text.trim();   // trim 也去掉开头的字节序标记
  const nl = s.indexOf('\n');
  if (nl < 0 || s.slice(0, nl).trim() !== PULSE_TAG) return null;
  let raw;
  try { raw = JSON.parse(s.slice(nl + 1).trim()); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.v !== 1) return null;
  return sanitizePulse(raw);
}

// 一条群消息里可能是中继合并的多份心跳（每份「标记行 + JSON 行」，份与份之间空行隔开）→ 心跳数组；不是本协议返回 []。
function decodePulseMessages(text) {
  if (typeof text !== 'string' || !text || bytes(text) > 64 * 1024) return [];
  const out = [];
  for (const piece of text.split(PULSE_TAG).slice(1, MAX_PULSES_PER_MESSAGE + 1)) {
    const p = decodePulseMessage(PULSE_TAG + piece.replace(/\s+$/, ''));
    if (p) out.push(p);
  }
  return out;
}

// 按安装编号的哈希固定选一个机器人：同一台电脑总打同一个，不同电脑大致均匀分到各个机器人（单个机器人有每分钟条数上限）。
function pickWebhook(urls, installId) {
  const list = Array.isArray(urls) ? urls.filter(u => typeof u === 'string' && u) : [];
  if (!list.length) return '';
  const h = crypto.createHash('sha256').update(String(installId || '')).digest();
  return list[h.readUInt32BE(0) % list.length];
}

// 机器人地址只认这一个主机：由内源站点的主域推出来（代码里不写公司名），单测可显式传 allowedHost。
function defaultWebhookHost() {
  try {
    const cfg = require('../app-update/openx-config');
    const domain = new URL(cfg.fileSite).hostname.toLowerCase().split('.').slice(-2).join('.');
    const base = domain.split('.')[0];
    return /^[a-z0-9-]{2,30}$/.test(base) ? `open.welink.${base}cloud.com` : '';
  } catch { return ''; }
}

// 只接受 https、主机精确等于白名单主机、默认端口、路径精确、无账号与锚点、带非空 token 的地址；其余返回 ''。
function cleanWebhookUrl(value, { allowedHost } = {}) {
  const host = String(allowedHost === undefined ? defaultWebhookHost() : allowedHost || '').toLowerCase();
  if (!host || typeof value !== 'string' || value.length > 512) return '';
  let u; try { u = new URL(value.trim()); } catch { return ''; }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== host || u.port || u.username || u.password || u.hash) return '';
  if (u.pathname !== WEBHOOK_PATH) return '';
  const token = u.searchParams.get('token');
  if (!token || token.length > 256 || /\s/.test(token)) return '';
  return u.href;
}
// 中继地址：内网 http、主机名落在内源站点同一主域下、显式端口 1024–65535、路径精确、带非空 token；其余返回 ''。
function defaultRelayDomain() {
  try {
    const cfg = require('../app-update/openx-config');
    const domain = new URL(cfg.fileSite).hostname.toLowerCase().split('.').slice(-2).join('.');
    return /^[a-z0-9-]{2,30}\.[a-z]{2,10}$/.test(domain) ? domain : '';
  } catch { return ''; }
}
function cleanRelayUrl(value, { allowedDomain } = {}) {
  const dom = String(allowedDomain === undefined ? defaultRelayDomain() : allowedDomain || '').toLowerCase();
  if (!dom || typeof value !== 'string' || value.length > 512) return '';
  let u; try { u = new URL(value.trim()); } catch { return ''; }
  const port = Number(u.port);
  if (u.protocol !== 'http:' || !u.hostname.toLowerCase().endsWith('.' + dom) || !(port >= 1024 && port <= 65535) || u.username || u.password || u.hash) return '';
  if (u.pathname !== RELAY_PATH) return '';
  const token = u.searchParams.get('token');
  if (!token || token.length > 256 || /\s/.test(token)) return '';
  return u.href;
}
function cleanPulseWebhooks(list, opts = {}) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(v => cleanWebhookUrl(v, opts) || cleanRelayUrl(v, opts)).filter(Boolean))].slice(0, MAX_WEBHOOKS);
}

// 2026-12-01：云文档心跳表主机同样由内源站点的主域动态推导，源码里不写公司域名；单测可显式传 allowedHost。
const CLOUDDOC_ID_RE = /^[0-9a-f-]{16,64}$/i;
const CLOUDDOC_CODE_RE = /^[A-Za-z0-9_-]{4,32}$/;
const CLOUDDOC_APPID_RE = /^[0-9A-Za-z_-]{8,64}$/;
function defaultCloudDocsHost() {
  const dom = defaultRelayDomain();
  return dom ? `clouddocs.${dom}` : '';
}
function cleanPulseCloudDoc(raw, { allowedHost } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hostExpected = String(allowedHost === undefined ? defaultCloudDocsHost() : allowedHost || '').toLowerCase();
  if (!hostExpected) return null;
  const docId = typeof raw.docId === 'string' ? raw.docId.trim() : '';
  const sheetId = typeof raw.sheetId === 'string' ? raw.sheetId.trim() : '';
  if (!CLOUDDOC_ID_RE.test(docId) || !CLOUDDOC_ID_RE.test(sheetId)) return null;
  const host = typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim().toLowerCase() : hostExpected;
  if (host !== hostExpected) return null;
  const code = typeof raw.code === 'string' ? raw.code.trim() : '';
  if (code && !CLOUDDOC_CODE_RE.test(code)) return null;
  const appId = typeof raw.appId === 'string' ? raw.appId.trim() : '';
  if (appId && !CLOUDDOC_APPID_RE.test(appId)) return null;
  return { docId, sheetId, host, ...(code ? { code } : {}), ...(appId ? { appId } : {}) };
}

// 机器人请求体（字段名按公司回执里的官方格式；uuid 按官方文档用 32 位无连字符十六进制）。心跳不合格返回 null。
function buildWebhookBody(pulse, { now = Date.now, uuid = () => crypto.randomBytes(16).toString('hex') } = {}) {
  const text = encodePulseMessage(pulse);
  if (!text) return null;
  return { messageType: 'text', content: { text }, timeStamp: now(), uuid: String(uuid()) };
}

module.exports = { PULSE_TAG, MAX_MESSAGE_BYTES, MAX_WEBHOOKS, WEBHOOK_PATH, RELAY_PATH, encodePulseMessage, decodePulseMessage, decodePulseMessages, pickWebhook,
  defaultWebhookHost, cleanWebhookUrl, defaultRelayDomain, cleanRelayUrl, cleanPulseWebhooks, defaultCloudDocsHost, cleanPulseCloudDoc, buildWebhookBody };
