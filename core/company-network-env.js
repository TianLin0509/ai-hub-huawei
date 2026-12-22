'use strict';
// 撞 407（代理要鉴权）或超时。公司员工助手官方维护一份「内网直连表」（运行时配置 defaultSettings627 的 extraNoProxy，
// 绿区实测免鉴权 HTTP 200，12 项），这里拉来合进 NO_PROXY / no_proxy / npm_config_noproxy。
// - 只在公司版生效；公司域名一律从 core/company-domain.js 取，本文件不写死域名。
// - 后台拉取：3 秒超时、5 分钟内复用；拉不到静默退回按域名拼出的同款 12 项兜底表，不弹窗、不报错。
// - 用户自己写的 NO_PROXY 条目保留，大小写不敏感去重后合并。
// - 配置里还有一批环境变量，只取三个内网镜像（npm / bun 源、uv 的 Python 下载镜像），且只在用户没自己配时才写；
//   其余一律不取——特别是 NODE_TLS_REJECT_UNAUTHORIZED=0（关证书校验）坚决不写。
const fs = require('fs');
const os = require('os');
const path = require('path');

const TTL_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 3000;
const MAX_BODY = 512 * 1024;
const MIRROR_KEYS = ['NPM_CONFIG_REGISTRY', 'BUN_CONFIG_REGISTRY', 'UV_PYTHON_INSTALL_MIRROR'];
const NO_PROXY_KEYS = ['NO_PROXY', 'no_proxy', 'npm_config_noproxy'];
const ENTRY_RE = /^\.?[A-Za-z0-9.-]+(?:\/\d{1,2})?$|^\*$/;

function companyDomain() {
  try {
    const cd = require('./company-domain');
    let dataDir = '';
    try { dataDir = require('./data-dir').getHubDataDir(); } catch { dataDir = ''; }
    const d = dataDir ? cd.knownDomain(dataDir).domain : '';
    return d || cd.DEFAULT_DOMAIN || '';
  } catch { return ''; }
}

function companyEdition() {
  try { return require('./distribution').target === 'company'; } catch { return false; }
}

// 兜底表：与官方 extraNoProxy 同款 12 项，公司域名动态拼。
function fallbackNoProxy(domain = companyDomain()) {
  const d = String(domain || '').trim().replace(/^\.+/, '');
  const list = ['127.0.0.1', 'localhost', '10.0.0.0/8', '100.64.0.0/11', '100.96.0.0/12', '7.0.0.0/8', '192.168.0.0/16', '.hwcloudtest.cn', '.yinwang.com'];
  if (d) list.splice(2, 0, '.' + d), list.push(`open.inner.welink.${d}`, `weem-ai.his.${d}`);
  return list;
}

function configUrl(domain = companyDomain()) {
  const d = String(domain || '').trim().replace(/^\.+/, '');
  return d ? `https://employee-assistant.his.${d}/digital-assistant/assistant-runtime/v1/config?env=pro&subsystem=plugin&module=weclaw&key=defaultSettings627` : '';
}

// 把官方配置解析成 { noProxy: [...], mirrors: { KEY: value } }；内容不对返回 null。
function parseConfig(text, domain = companyDomain()) {
  let outer;
  try { outer = typeof text === 'string' ? JSON.parse(text) : text; } catch { return null; }
  let inner = outer && Object.prototype.hasOwnProperty.call(outer, 'data') ? outer.data : outer;
  if (typeof inner === 'string') { try { inner = JSON.parse(inner); } catch { return null; } }
  if (!inner || typeof inner !== 'object') return null;
  const noProxy = (Array.isArray(inner.extraNoProxy) ? inner.extraNoProxy : [])
    .map(s => String(s || '').trim()).filter(s => s && s.length <= 120 && ENTRY_RE.test(s) && s !== '*');
  if (!noProxy.length) return null;
  const mirrors = {};
  const d = String(domain || '').toLowerCase();
  for (const row of Array.isArray(inner.envVariables) ? inner.envVariables : []) {
    const key = String(row && row.key || '').trim();
    const upper = key.toUpperCase();
    // 白名单：只认三个镜像键；值必须是指向公司域名下主机的 http(s) 地址。
    const hit = MIRROR_KEYS.find(k => k === upper);
    if (!hit || mirrors[hit]) continue;
    const value = String(row && row.value || '').trim();
    let host = '';
    try { const u = new URL(value); if (/^https?:$/.test(u.protocol)) host = u.hostname.toLowerCase(); } catch { host = ''; }
    if (host && d && (host === d || host.endsWith('.' + d))) mirrors[hit] = value;
  }
  return { noProxy, mirrors };
}

let caCache = null;
function systemCaOption() {
  if (caCache) return caCache;
  try {
    const tls = require('tls');
    const ca = [...tls.getCACertificates('default'), ...tls.getCACertificates('system')];
    caCache = ca.length ? { ca } : {};
  } catch { caCache = {}; }
  return caCache;
}

function defaultFetchText(url, { timeoutMs = TIMEOUT_MS } = {}) {
  // 只在 Hub 程序里真去拉（单测、命令行脚本用兜底表，不发网络请求）；AI_HUB_NETENV_FETCH=1 可强制（实测用）。
  if (!process.versions.electron && process.env.AI_HUB_NETENV_FETCH !== '1') return Promise.resolve(null);
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    let req;
    try {
      // 直连（不经代理），证书照常校验；公司站点的证书由公司根证书签发，只在系统证书库里（绿区实测只用 Node 自带证书库报
      // UNABLE_TO_VERIFY_LEAF_SIGNATURE），所以把系统证书库并进来，而不是关校验。
      req = require('https').get(url, { timeout: timeoutMs, headers: { Accept: 'application/json' }, ...systemCaOption() }, res => {
        if (res.statusCode !== 200) { res.resume(); finish(null); return; }
        const chunks = []; let size = 0;
        res.on('data', c => { size += c.length; if (size > MAX_BODY) { req.destroy(); finish(null); return; } chunks.push(c); });
        res.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
        res.on('error', () => finish(null));
      });
      req.on('timeout', () => { req.destroy(); finish(null); });
      req.on('error', () => finish(null));
    } catch { finish(null); }
    setTimeout(() => { try { req && req.destroy(); } catch { /* gone */ } finish(null); }, timeoutMs + 500).unref?.();
  });
}

function createCompanyNetworkEnv({ fetchText = defaultFetchText, now = Date.now, domain = companyDomain, enabled = companyEdition, ttlMs = TTL_MS, homeDir = os.homedir } = {}) {
  let cache = null;      // { noProxy, mirrors, at, source: 'remote' }
  let lastTry = 0;
  let pending = null;

  function refresh({ force = false } = {}) {
    if (!enabled()) return Promise.resolve(null);
    if (pending) return pending;
    if (!force && now() - lastTry < ttlMs) return Promise.resolve(cache);
    lastTry = now();
    const dom = domain();
    const url = configUrl(dom);
    if (!url) return Promise.resolve(cache);
    pending = Promise.resolve().then(() => fetchText(url, { timeoutMs: TIMEOUT_MS })).catch(() => null).then(text => {
      const parsed = text ? parseConfig(text, dom) : null;
      if (parsed) cache = { ...parsed, at: now(), source: 'remote' };
      return cache;
    }).finally(() => { pending = null; });
    return pending;
  }

  // 同步取当前表：有拉到的就用（过期也先用着，后台再刷），没有就用兜底表。
  function snapshot() {
    if (!enabled()) return null;
    if (now() - lastTry >= ttlMs) void refresh();
    if (cache) return { noProxy: cache.noProxy.slice(), mirrors: { ...cache.mirrors }, source: 'remote', at: cache.at };
    return { noProxy: fallbackNoProxy(domain()), mirrors: {}, source: 'fallback', at: null };
  }

  function npmrcHasRegistry() {
    try { return /^\s*registry\s*=/mi.test(fs.readFileSync(path.join(homeDir(), '.npmrc'), 'utf8')); } catch { return false; }
  }

  // 写进子进程环境：preserve 是用户原来的 NO_PROXY（调用方先清过代理变量时传进来）。返回写了什么（给日志 / 测试）。
  function apply(env, { preserve = [] } = {}) {
    const snap = snapshot();
    if (!env || !snap) return null;
    // 通用的 NO_PROXY / no_proxy 只由通用条目合成；npm_config_noproxy 里 npm 专用的条目（会话补的 .npmrc noproxy 等）
    // 不往通用变量里扩散，免得改变 git、pip 等别的程序走法（2026-12-22 审查 P1）。
    const merged = mergeNoProxy([...preserve, env.NO_PROXY, env.no_proxy], snap.noProxy);
    const npmOwn = env.npm_config_noproxy;
    env.NO_PROXY = merged; env.no_proxy = merged;
    env.npm_config_noproxy = mergeNoProxy([npmOwn, merged]);
    const mirrors = [];
    const has = key => Object.keys(env).some(k => k.toUpperCase() === key && String(env[k] || '').trim());
    for (const [key, value] of Object.entries(snap.mirrors)) {
      if (has(key)) continue;
      if ((key === 'NPM_CONFIG_REGISTRY' || key === 'BUN_CONFIG_REGISTRY') && npmrcHasRegistry()) continue;
      env[key] = value; mirrors.push(key);
    }
    // 不管上游配置写了什么，这里都不碰证书校验开关。
    return { source: snap.source, count: merged.split(',').length, mirrors };
  }

  return { refresh, snapshot, apply, _cache: () => cache };
}

// 合并逗号分隔的免代理条目：先放已有的（保留用户顺序），再补公司表；大小写不敏感去重。
function mergeNoProxy(existing, extra = []) {
  const out = [], seen = new Set();
  const add = v => {
    for (const part of String(v || '').split(',')) {
      const s = part.trim();
      if (!s || seen.has(s.toLowerCase())) continue;
      seen.add(s.toLowerCase()); out.push(s);
    }
  };
  for (const v of Array.isArray(existing) ? existing : [existing]) add(v);
  for (const v of extra) add(v);
  return out.join(',');
}

let shared = null;
function sharedNetworkEnv() { if (!shared) shared = createCompanyNetworkEnv(); return shared; }
// 公司版：合并内网免代理表并返回结果；非公司版什么都不做、返回 null。
function applyCompanyNoProxy(env, options) { try { return sharedNetworkEnv().apply(env, options); } catch { return null; } }

const NPM_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
// 公司内网免代理（2026-12-22 用户反馈 504）：用户 .npmrc 里配了 proxy / https-proxy 指向外网代理、没写 noproxy 时，
// npm 把内网源也送去外网代理，约 24 秒后回 E504。起 npm / agentcenter 子进程时把内网免代理表并进
// NO_PROXY / no_proxy / npm_config_noproxy（只对子进程生效，不改 .npmrc）。npm 里环境变量 npm_config_noproxy
// 会顶掉 .npmrc 的 noproxy，所以先把用户 .npmrc 里写的 noproxy 读出来一并保留。
function npmrcNoProxy(env = {}, homeDir = '', fsImpl = fs) {
  const key = Object.keys(env).find(k => k.toLowerCase() === 'npm_config_userconfig');
  const file = (key && env[key]) || (homeDir ? path.join(homeDir, '.npmrc') : '');
  let text = '';
  try { text = file ? String(fsImpl.readFileSync(file, 'utf8')).replace(/^\uFEFF/, '') : ''; } catch { return []; }
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    // noproxy=a,b / no-proxy=… / noproxy[]=a（数组写法）；行尾 # 或 ; 注释去掉
    const m = /^\s*no-?proxy(?:\[\])?\s*=\s*(.*?)\s*$/i.exec(line);
    const v = m ? m[1].replace(/\s+[#;].*$/, '').trim().replace(/^(["'])(.*)\1$/, '$2') : '';
    if (v) out.push(v);
  }
  return out;
}
function withNpmNoProxy(env, { homeDir = '', domain = '', fsImpl = fs, apply = applyCompanyNoProxy } = {}) {
  const out = { ...env };
  const preserve = npmrcNoProxy(out, homeDir, fsImpl);
  const keys = ['NO_PROXY', 'no_proxy', 'npm_config_noproxy'];
  // 用户环境里写法不一的同名变量（No_Proxy 等）也算用户自己的，先收进来，统一由下面三个键带出。
  for (const k of Object.keys(out)) if (keys.some(x => x.toLowerCase() === k.toLowerCase()) && !keys.includes(k)) { preserve.push(out[k]); delete out[k]; }
  // 只取免代理表：apply 顺带写的镜像源（NPM_CONFIG_REGISTRY 等）不带给这里的 npm，下载源仍按用户自己的配置。
  const scratch = { ...out };
  const applied = apply(scratch, { preserve });
  for (const k of keys) if (scratch[k] !== undefined) out[k] = scratch[k];
  const d = String(domain || '').trim().replace(/^\.+/, '');
  const dom = NPM_DOMAIN_RE.test(d.toLowerCase()) ? ['.' + d] : [];
  // 非公司版又没给域名：原样返回，不改子进程环境
  if (!applied && !dom.length) return { ...env };
  const merged = mergeNoProxy([...preserve, ...keys.map(k => out[k])], dom);
  if (merged) for (const k of keys) out[k] = merged;
  return out;
}
// 会话里 agent 自己跑 npm（2026-12-22 用户反馈：按官方说明 npm 安装，前后重试 4 次都 504）：
// 公司版、且用户的 npm 确实配了代理（.npmrc 的 proxy / https-proxy，或环境里的 npm_config_proxy / HTTP(S)_PROXY）时，
// 只补 npm_config_noproxy 这一个变量（只影响 npm）：用户 .npmrc 与环境里已有的免代理条目 + 内网免代理表 + 公司域名。
// 不新增、不改 NO_PROXY / no_proxy，别的程序走法不变；npm 没配代理的用户，会话环境逐字不变。返回是否改了。
const NPM_PROXY_ENV = /^(?:npm_config_(?:https_)?proxy|https?_proxy)$/i;
function npmrcHasProxy(env = {}, homeDir = '', fsImpl = fs) {
  const key = Object.keys(env).find(k => k.toLowerCase() === 'npm_config_userconfig');
  const file = (key && env[key]) || (homeDir ? path.join(homeDir, '.npmrc') : '');
  // 只认有值的 proxy / https-proxy（「proxy=」空值、只有注释的不算）
  try { return !!file && /^[ \t]*(?:https-)?proxy[ \t]*=[ \t]*["']?[^\s#;"']/mi.test(String(fsImpl.readFileSync(file, 'utf8')).replace(/^\uFEFF/, '')); } catch { return false; }
}
function applySessionNpmNoProxy(env, { homeDir, fsImpl = fs, snapshot = () => sharedNetworkEnv().snapshot(), domain = companyDomain } = {}) {
  if (!env) return false;
  let snap = null;
  try { snap = snapshot(); } catch { snap = null; }
  if (!snap) return false; // 非公司版
  const home = homeDir || env.USERPROFILE || env.HOME || os.homedir();
  const proxied = Object.keys(env).some(k => NPM_PROXY_ENV.test(k) && String(env[k] || '').trim()) || npmrcHasProxy(env, home, fsImpl);
  if (!proxied) return false;
  const own = Object.keys(env).filter(k => k.toLowerCase() === 'npm_config_noproxy');
  const existing = [...own.map(k => env[k]), ...npmrcNoProxy(env, home, fsImpl), ...Object.keys(env).filter(k => k.toLowerCase() === 'no_proxy').map(k => env[k])];
  const d = String((typeof domain === 'function' ? domain() : domain) || '').trim().replace(/^\.+/, '');
  const merged = mergeNoProxy(existing, [...snap.noProxy, ...(NPM_DOMAIN_RE.test(d.toLowerCase()) ? ['.' + d] : [])]);
  for (const k of own) delete env[k];
  env.npm_config_noproxy = merged;
  return true;
}
module.exports = { createCompanyNetworkEnv, applyCompanyNoProxy, npmrcNoProxy, withNpmNoProxy, applySessionNpmNoProxy, npmrcHasProxy, sharedNetworkEnv, mergeNoProxy, parseConfig, fallbackNoProxy, configUrl, MIRROR_KEYS, NO_PROXY_KEYS, TTL_MS, TIMEOUT_MS };
