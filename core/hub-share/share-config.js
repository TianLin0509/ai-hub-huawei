'use strict';
// 底栏「分享」（2026-12-09 同事建议、产品负责人定做）：一键把「下载链接 + 用户群二维码 + 一句介绍」复制到剪贴板，
// 用户自己去 WeLink 粘贴发给同事。本文件只管「分享什么」：兜底默认值、远端覆盖、校验与拼文字/HTML。
//
// 配置来源（逐级兜底）：
//   1. 内源 Pages 上的 hub-share.json（与 hub-index.json 同目录，匿名可读，维护人直接改 hub-pages 分支上的这个文件即可，
//      不用等 Hub 发版）；格式 { "schema": 1, "downloadUrl", "groupQrText", "groupName", "intro" }，每个字段都可省略。
//      样例见 tests/fixtures/20261209-hub-share.sample.json（单测核对它能被正确读取）：省略的字段用默认值，
//      换群码时加上 "groupQrText": "<WeLink 群二维码解码出的短链>"；downloadUrl 省略即用内源下载页的 latest.html。
//   2. 上次读到的远端内容（数据目录 hub-share/share-config-cache.json）。
//   3. 本文件的默认值。下载页由 openx-config.js 的 downloadPage 推导（不另写内源地址），群码内容见下。
// 群二维码：WeLink 群二维码解码后是一条 WeLink 短链，客户端用它自己画二维码（core/vendor/qrcode-generator.js），
// 不随包带图片；群码过期或换群时只改远端 groupQrText。
const fs = require('fs');
const path = require('path');

// 2026-12-09 由用户群二维码图片解码得到（WeLink 群聊码短链）。
const DEFAULT_GROUP_QR_TEXT = 'https://app.huawei.com/qr/A0D0pA-qNkn';
const DEFAULT_GROUP_NAME = 'AI HUB-H 用户群';
// 2026-12-09 产品负责人定的默认介绍。
const DEFAULT_INTRO = 'AI HUB：你的智能Agent助理';
const REMOTE_FILE = 'hub-share.json';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const MAX_REMOTE_BYTES = 16 * 1024;

function openxConfig() {
  try { return require('../app-update/openx-config'); } catch { return null; }
}

// 只认内源站点所在公司域名下的 https 地址（下载链接必须就是内源站点或其子域名）。
function siteHost(cfg = openxConfig()) {
  try { return new URL(cfg && cfg.fileSite).hostname.toLowerCase(); } catch { return ''; }
}
function rootDomain(host) {
  const parts = String(host || '').split('.').filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join('.') : '';
}
function httpsUnder(value, domain, max = 300) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.length > max || !domain || /[\s\\]/.test(text)) return '';
  try {
    const url = new URL(text);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || url.port !== '') return '';
    // 返回规范化后的地址（二维码、链接都用它），不原样透出远端字符串。
    return host === domain || host.endsWith('.' + domain) ? url.href : '';
  } catch { return ''; }
}
function cleanLine(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return text && Array.from(text).length <= max ? text : '';
}

function defaultShareConfig(cfg = openxConfig()) {
  const page = String(cfg && cfg.downloadPage || '').trim();
  return {
    downloadUrl: page ? page.replace(/\/?$/, '/') + 'latest.html' : '',
    groupQrText: DEFAULT_GROUP_QR_TEXT,
    groupName: DEFAULT_GROUP_NAME,
    intro: DEFAULT_INTRO,
  };
}

// 远端/缓存内容与默认值合并：每个字段单独校验，不合格的字段用默认值，整份不合格就等于默认值。
function normalizeShareConfig(raw, { defaults = defaultShareConfig(), cfg = openxConfig() } = {}) {
  const site = siteHost(cfg);
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    downloadUrl: httpsUnder(src.downloadUrl, site) || defaults.downloadUrl,
    groupQrText: httpsUnder(src.groupQrText, rootDomain(site), 200) || defaults.groupQrText,
    groupName: cleanLine(src.groupName, 30) || defaults.groupName,
    intro: cleanLine(src.intro, 80) || defaults.intro,
  };
}

// 粘贴到 WeLink 的文字版：保证下载链接一定在里面；群链接也写成文字，对方点开同样能进群。
function buildShareText(config) {
  const lines = [config.intro];
  if (config.downloadUrl) lines.push(`最新版下载（公司内网）：${config.downloadUrl}`);
  if (config.groupQrText) lines.push(`加入 WeLink ${config.groupName}：${config.groupQrText}`);
  return lines.join('\n');
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// 图文版（富文本输入框粘贴时取它）：介绍 + 可点的链接 + 分享卡片图（imageDataUrl 可省略）。
function buildShareHtml(config, imageDataUrl = '') {
  const parts = [`<p>${escapeHtml(config.intro)}</p>`];
  if (config.downloadUrl) parts.push(`<p>最新版下载（公司内网）：<a href="${escapeHtml(config.downloadUrl)}">${escapeHtml(config.downloadUrl)}</a></p>`);
  if (config.groupQrText) parts.push(`<p>加入 WeLink ${escapeHtml(config.groupName)}：<a href="${escapeHtml(config.groupQrText)}">${escapeHtml(config.groupQrText)}</a></p>`);
  if (/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(String(imageDataUrl || ''))) parts.push(`<p><img src="${imageDataUrl}" alt="AI HUB-H 分享卡片"></p>`);
  return parts.join('');
}

function resolveShareConfigUrl({ env = process.env, cfg = openxConfig() } = {}) {
  const override = env && env.AI_HUB_SHARE_CONFIG_URL;
  if (override !== undefined) {
    const text = String(override).trim();
    if (!text || text === '0') return '';
    return /^https?:\/\//i.test(text) ? text : '';
  }
  const index = String(cfg && cfg.pagesIndexUrl || '').trim();
  if (!/^https:\/\//i.test(index) || !index.endsWith('/hub-index.json')) return '';
  return index.slice(0, -'hub-index.json'.length) + REMOTE_FILE;
}

function readCache(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && data.config && typeof data.config === 'object' ? data : null;
  } catch { return null; }
}
function writeCache(file, payload) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch { /* 缓存写失败不影响分享 */ }
}

// 返回 { config, source: 'remote' | 'cache' | 'default', fetchedAt }。任何失败都落到缓存或默认值，不抛错。
// cachedOnly：只读磁盘缓存（没有就默认值），不联网——点击时远端慢于 1.5 秒用它兜底。
async function loadShareConfig({ dataDir = '', fetchImpl = null, refresh = false, cachedOnly = false, now = Date.now, env = process.env, cfg = openxConfig() } = {}) {
  const defaults = defaultShareConfig(cfg);
  const cacheFile = dataDir ? path.join(dataDir, 'hub-share', 'share-config-cache.json') : '';
  const cached = cacheFile ? readCache(cacheFile) : null;
  const fromCache = () => cached
    ? { config: normalizeShareConfig(cached.config, { defaults, cfg }), source: 'cache', fetchedAt: cached.fetchedAt || 0 }
    : { config: defaults, source: 'default', fetchedAt: 0 };
  const url = resolveShareConfigUrl({ env, cfg });
  if (cachedOnly || !url || typeof fetchImpl !== 'function') return fromCache();
  if (!refresh && cached && cached.fetchedAt && now() - cached.fetchedAt < CACHE_TTL_MS) return fromCache();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null;
  timer?.unref?.();
  try {
    const res = await fetchImpl(url, { method: 'GET', cache: 'no-store', redirect: 'error', signal: controller ? controller.signal : undefined });
    if (!res || !res.ok) return fromCache();
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_REMOTE_BYTES) return fromCache();
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    // 只认约定格式（schema 1）：公司网关的登录页、拦截提示即使是 200 JSON 也不能洗掉已有缓存。
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Number(parsed.schema) !== 1) return fromCache();
    const fetchedAt = now();
    const raw = { downloadUrl: parsed.downloadUrl, groupQrText: parsed.groupQrText, groupName: parsed.groupName, intro: parsed.intro };
    if (cacheFile) writeCache(cacheFile, { v: 1, fetchedAt, config: raw });
    return { config: normalizeShareConfig(raw, { defaults, cfg }), source: 'remote', fetchedAt };
  } catch {
    return fromCache();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = {
  DEFAULT_GROUP_QR_TEXT, DEFAULT_GROUP_NAME, DEFAULT_INTRO, REMOTE_FILE, CACHE_TTL_MS,
  defaultShareConfig, normalizeShareConfig, buildShareText, buildShareHtml, resolveShareConfigUrl, loadShareConfig,
  _internals: { httpsUnder, rootDomain, siteHost },
};
