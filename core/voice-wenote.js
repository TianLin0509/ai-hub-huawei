'use strict';
// 公司版内网实时语音（2026-12-09，Top 4A）：走公司官方 WeNote 的流式语音转写，免装模型、边说边出字。
// 协议依据：Wave 3 规格书 4.1（WeNote 5 步握手）与 4.2（本机 SPES5 四步免密取单点 Cookie）。
// 原则：
//   - 公司域名不写死：父域取自 core/company-domain（已获准的默认公司域名 / 用户邮箱），各站点按「子域.父域」现拼；
//   - 单点 Cookie、CSRF 只放内存，不写日志、不落盘；磁盘上只记固定文档编号与附件编号（不是凭据），便于下次直接复用；
//   - 本机 SPES5 回环（localhost:18080 / 63735）才放行自签证书，远端一律校验证书（Node 自带 + 系统证书库）；
//   - 与 core/voice-input.js 的 VoiceStream 同一套事件契约（partial / done / error），渲染层不用区分识别方式。
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');

const RATE = 16000;
const FRAME_SAMPLES = 480;             // 30 ms / 帧
const FRAME_BYTES = FRAME_SAMPLES * 2; // 960 字节
const MAX_SECONDS = 300;
const KEEPALIVE_MS = 120000;           // WeNote 按空闲回收会话：活动期内每 2 分钟轻调一次 csrfToken
const KEEPALIVE_IDLE_MS = 10 * 60000;  // 10 分钟没再说话就停保活，不常驻刷请求
const CSRF_FRESH_MS = 100000;          // 100 秒内验过的会话直接复用，不每次开口都多一次往返
const SENTENCE_GAP_MS = 1200;          // 没收到 sentence 帧、但隔了这么久：按长停顿开新句
const DRAIN = { minMs: 600, quietMs: 400, maxMs: 2500 };
const SPES_PORTS = [18080, 63735];
const SSO_NAMES = ['hwsso_login', 'login_sid', 'hwssot3', 'x_sso_token'];
const DOC_TITLE = 'AI HUB 语音输入';
const META_FILE = 'voice-wenote-meta.json';

const MESSAGES = Object.freeze({
  login: '语音服务未能确认登录，请检查右上角的 W3 登录状态或 xGate 免密设置',
  session: '语音服务未能建立会话，请稍后重试',
  network: '连不上公司内网语音服务，请确认电脑已接入公司网络后重试',
  service: '内网语音服务暂时不可用，请稍后重试',
  connect: '内网语音连接失败，请稍后重试',
  broken: '内网语音连接中断，已识别的文字保留在输入框',
  noDomain: '没找到公司域名，暂时用不了内网实时语音',
});
const failure = (key, extra = {}) => Object.assign(new Error(MESSAGES[key]), { code: 'WENOTE_' + key.toUpperCase(), ...extra });

// ---------- 地址：父域动态拼装 ----------
function parentDomain(dataDir) {
  try {
    const d = require('./company-domain');
    return (dataDir && d.knownDomain(dataDir).domain) || d.DEFAULT_DOMAIN || '';
  } catch { return ''; }
}
// testBase：隔离测试时把所有远端都指到本机假服务（只有 w3 测试钩子开着才会传进来）。
function endpointsFor(parent, testBase = '') {
  if (testBase) {
    const base = String(testBase).replace(/\/+$/, '');
    const u = new URL(base);
    return { login: base, wenote: base, ws: base.replace(/^http/i, 'ws'), cookieRoot: u.hostname,
      spes: (port, iface) => `${base}/spes/${port}/${iface}`, probe: async ports => ports };
  }
  if (!parent) return null;
  return { login: `https://login.${parent}`, wenote: `https://wenote.${parent}`, ws: `wss://wenote.${parent}`, cookieRoot: parent,
    spes: (port, iface) => `https://localhost:${port}/${iface}`, probe: probePorts };
}

// 本机 SPES5 端口快探（200 ms TCP），只连不发数据。
function probePorts(ports = SPES_PORTS, { timeoutMs = 200, connect = net.connect } = {}) {
  const one = port => new Promise(resolve => {
    let done = false;
    const sock = connect({ host: '127.0.0.1', port });
    const finish = ok => { if (done) return; done = true; try { sock.destroy(); } catch {} resolve(ok ? port : 0); };
    sock.setTimeout?.(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
  return Promise.all(ports.map(one)).then(list => list.filter(Boolean));
}

// ---------- HTTPS ----------
let caCache;
function systemCa() {
  if (caCache !== undefined) return caCache;
  try {
    caCache = typeof tls.getCACertificates === 'function'
      ? [...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])] : null;
  } catch { caCache = null; }
  return caCache;
}
// 只有本机 SPES5 回环端口才放行自签证书。
function isSpesLoopback(u) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) && SPES_PORTS.includes(Number(u.port));
}
// 统一的请求：网络错误、超时都记成 status 0，不抛出（按状态码分流）。
function httpRequest(url, { method = 'GET', headers = {}, body = null, timeoutMs = 8000, maxBytes = 2 * 1024 * 1024 } = {}) {
  return new Promise(resolve => {
    let u;
    try { u = new URL(url); } catch { resolve({ status: 0, headers: {}, body: '' }); return; }
    const secure = u.protocol === 'https:';
    const opts = { method, headers: { ...headers }, timeout: timeoutMs };
    if (body != null) opts.headers['Content-Length'] = Buffer.byteLength(body);
    if (secure) { if (isSpesLoopback(u)) opts.rejectUnauthorized = false; else if (systemCa()) opts.ca = systemCa(); }
    let settled = false;
    const done = v => { if (!settled) { settled = true; resolve(v); } };
    const req = (secure ? https : http).request(u, opts, res => {
      const chunks = []; let size = 0;
      res.on('data', c => { size += c.length; if (size > maxBytes) { req.destroy(); return; } chunks.push(c); });
      res.on('end', () => done({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => done({ status: 0, headers: {}, body: '' }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => done({ status: 0, headers: {}, body: '' }));
    req.end(body == null ? undefined : body);
  });
}
const jsonOf = text => { try { return JSON.parse(text); } catch { return null; } };

// ---------- Cookie：按域分桶，父域（根域）桶优先 ----------
// 跨站单点 Cookie 一律放根域桶；同名的子域旧值在根域写入时清掉，组 Cookie 头时根域值覆盖子域值
// （规格书避坑 1：旧主机桶盖住新根域值会让网关一直回 400）。
class CookieJar {
  constructor(root) { this.root = String(root || '').toLowerCase(); this.buckets = new Map(); }
  set(domain, name, value) {
    domain = String(domain || this.root).toLowerCase().replace(/^\./, '');
    if (!name) return;
    for (const [d, m] of this.buckets) if (d !== domain && d.endsWith('.' + domain)) m.delete(name);
    if (value == null) { this.buckets.get(domain)?.delete(name); return; }
    if (!this.buckets.has(domain)) this.buckets.set(domain, new Map());
    this.buckets.get(domain).set(name, String(value));
  }
  setRoot(name, value) { this.set(this.root, name, value); }
  // 收下一次应答的 Set-Cookie。
  store(host, setCookie) {
    host = String(host || '').toLowerCase();
    for (const line of [].concat(setCookie || [])) {
      const [pair, ...attrs] = String(line).split(';');
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
      let domain = host, expired = false;
      for (const a of attrs) {
        const i = a.indexOf('='), k = (i < 0 ? a : a.slice(0, i)).trim().toLowerCase(), v = i < 0 ? '' : a.slice(i + 1).trim();
        if (k === 'domain' && v) {
          const d = v.toLowerCase().replace(/^\./, '');
          if (host === d || host.endsWith('.' + d)) domain = d;
        } else if (k === 'max-age' && Number(v) <= 0) expired = true;
        else if (k === 'expires' && Date.parse(v) < Date.now()) expired = true;
      }
      this.set(domain, name, expired ? null : value);
    }
  }
  header(host) {
    host = String(host || '').toLowerCase();
    const merged = new Map();
    const hits = [...this.buckets.keys()].filter(d => host === d || host.endsWith('.' + d)).sort((a, b) => b.length - a.length);
    for (const d of hits) for (const [k, v] of this.buckets.get(d)) merged.set(k, v); // 越往后越宽，根域覆盖子域
    return [...merged].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  has(names) { return [...this.buckets.values()].some(m => names.some(n => m.has(n))); }
  drop(names) { for (const m of this.buckets.values()) for (const n of names) m.delete(n); }
  clear() { this.buckets.clear(); }
}

// SPES5 应答是 k1=v1&k2=v2：按首个 = 切，不解码（key / content 是含 + 的 Base64，规格书避坑 4）。
function parseSpesBody(text) {
  const out = {};
  for (const part of String(text || '').trim().split('&')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}
function spesForm(version, info) {
  const e = encodeURIComponent;
  return `version=${e(version)}&certificate=${e(info.certificate || '')}&sTimeStamp=${e(info.stimeStamp || '')}&cTimeStamp=&account=`;
}
// 推荐探测序：在线端口优先打 getSpesInfo v3（getDeviceAuthInfo 在新版 SPES5 上会白白卡满超时，排最后）。
const SPES_ORDER = [[18080, 'getSpesInfo', 'v3'], [63735, 'getSpesInfo', 'v3'], [18080, 'getSpesInfo', 'v1'], [63735, 'getDeviceAuthInfo', 'v1'], [18080, 'getDeviceAuthInfo', 'v1']];

// 本机 SPES5 四步免密：成功时单点 Cookie 已进 jar，返回 { ok: true }；否则 { ok: false, reason }。不抛出。
async function spesLogin({ endpoints, jar, request = httpRequest, targetUrl, appId = '', log = () => {} }) {
  const login = endpoints.login, loginHost = new URL(login).hostname;
  const origin = new URL(login).origin;
  const send = async (url, opts = {}) => {
    const u = new URL(url);
    const cookie = jar.header(u.hostname);
    const r = await request(url, { ...opts, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(opts.headers || {}) } });
    jar.store(u.hostname, r.headers?.['set-cookie']);
    return r;
  };
  const online = await endpoints.probe(SPES_PORTS).catch(() => []);
  if (!online.length) return { ok: false, reason: 'spes-absent' };
  jar.drop(SSO_NAMES); // 旧的单点 Cookie 先清掉：既不带脏值去登录，也不会让「登录后有 Cookie」的判据被旧值蒙混过关
  await send(`${login}/login1/?redirect=${encodeURIComponent(targetUrl)}`, { headers: { 'User-Agent': 'Mozilla/5.0 AIHub' } });
  const infoRes = await send(`${login}/login1/rest/hwidcenter/spes-info?_t=${Date.now()}&x_app_id=${encodeURIComponent(appId)}`,
    { headers: { Accept: 'application/json', Referer: `${origin}/login1/` } });
  const info = jsonOf(infoRes.body)?.result;
  if (!info || info.spesLoginSwitch !== 'on' || ['1', '2'].includes(String(info.spesLogoutFlg))) return { ok: false, reason: 'spes-off' };
  let spes = null;
  for (const [port, iface, version] of SPES_ORDER) {
    if (!online.includes(port)) continue;
    const r = await request(endpoints.spes(port, iface), { method: 'POST', timeoutMs: 2000, body: spesForm(version, info),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin, Referer: `${origin}/` } });
    const p = r.status === 200 ? parseSpesBody(r.body) : {};
    if (p.key && p.content && String(p.enablePwFree || '').includes('w3login')) { spes = { ...p, version: p.version || 'v1' }; break; }
    log(`spes ${port}/${iface}/${version} -> ${r.status}`);
  }
  if (!spes) return { ok: false, reason: 'spes-unsigned' };
  const jsonHeaders = { 'Content-Type': 'application/json', Origin: origin, Referer: `${origin}/` };
  const vRes = await send(`${login}/login1/rest/hwidcenter/spes-verify?x_app_id=${encodeURIComponent(appId)}`, { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ version: spes.version, key: spes.key, content: spes.content, fingerPrint: {}, appId, random: info.random, targetUrl }) });
  const v = jsonOf(vRes.body)?.result;
  if (!v || String(v.code) !== '200' || !v.spesKey) return { ok: false, reason: v?.bifactor ? 'spes-mfa' : 'spes-verify' };
  const lRes = await send(`${login}/login1/rest/hwidcenter/spes-login?x_app_id=${encodeURIComponent(appId)}`, { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ version: spes.version, key: spes.key, content: spes.content, targetUrl, appId, spesKey: v.spesKey, random: info.random }) });
  const l = jsonOf(lRes.body) || {};
  const res = l.result || l;
  // 严格判 0：空串、null 不能算成功（Number('') === 0 的坑）；要求二次认证（bifactor）时退回兜底
  const isZero = x => x === 0 || x === '0';
  if (res.bifactor === true || v.bifactor === true) return { ok: false, reason: 'spes-mfa' };
  if (!(isZero(l.statusCode) || isZero(l.statusText) || isZero(res.statusCode))) return { ok: false, reason: 'spes-login' };
  if (!jar.has(SSO_NAMES)) return { ok: false, reason: 'spes-no-cookie' };
  if (res.redirect) await followRedirects(send, new URL(res.redirect, login).toString(), endpoints.cookieRoot).catch(() => {});
  log(`spes ok via ${loginHost}`);
  return { ok: true };
}

// 跟随跳转收 Cookie：只在公司父域内跟，最多 8 跳。
async function followRedirects(send, url, root, hops = 8) {
  let r;
  for (let i = 0; i < hops; i++) {
    r = await send(url);
    const loc = r.headers?.location;
    if (!(r.status >= 300 && r.status < 400 && loc)) return r;
    const next = new URL(loc, url);
    if (new URL(url).protocol === 'https:' && next.protocol !== 'https:') return r; // 不从 https 降级跳到 http
    const h = next.hostname.toLowerCase();
    if (!(h === root || h.endsWith('.' + root))) return r;
    url = next.toString();
  }
  return r;
}

// ---------- WeNote 会话（进程内单例，Cookie 只在内存） ----------
class WenoteSession {
  constructor({ dataDir, endpoints, request = httpRequest, socketFactory = null, cookieProvider = null, spes = spesLogin,
    now = Date.now, timers = { setInterval, clearInterval }, log = () => {} }) {
    if (!endpoints) throw failure('noDomain');
    Object.assign(this, { dataDir, endpoints, request, cookieProvider, spes, now, timers, log });
    this.socketFactory = socketFactory || ((url, opts) => new (require('ws'))(url, opts));
    this.jar = new CookieJar(endpoints.cookieRoot);
    this.wenoteHost = new URL(endpoints.wenote).hostname;
    this.csrf = ''; this.checkedAt = 0; this.docVerified = false; this.pending = null;
    this.keepTimer = null; this.lastUse = 0;
  }
  metaFile() { return this.dataDir ? path.join(this.dataDir, META_FILE) : ''; }
  readMeta() { try { return JSON.parse(fs.readFileSync(this.metaFile(), 'utf8')) || {}; } catch { return {}; } }
  writeMeta(patch) {
    if (!this.metaFile()) return;
    try {
      const next = { ...this.readMeta(), ...patch, updatedAt: new Date(this.now()).toISOString() };
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.metaFile() + '.tmp', JSON.stringify(next, null, 2), 'utf8');
      fs.renameSync(this.metaFile() + '.tmp', this.metaFile());
    } catch (e) { this.log('meta write failed: ' + e.code); }
  }
  async send(pathOrUrl, opts = {}) {
    const url = /^https?:/i.test(pathOrUrl) ? pathOrUrl : this.endpoints.wenote + pathOrUrl;
    const u = new URL(url);
    const cookie = this.jar.header(u.hostname);
    const headers = { Accept: 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(this.csrf && !opts.noCsrf ? { 'X-CSRF-TOKEN': this.csrf } : {}), ...(opts.headers || {}) };
    const { noCsrf, ...rest } = opts; void noCsrf;
    const r = await this.request(url, { ...rest, headers });
    this.jar.store(u.hostname, r.headers?.['set-cookie']);
    return r;
  }
  // S2：唯一成功判据是 HTTP 200 且 data 为非空字符串（未登录时服务端也回 200 + {"flag":"in"}，规格书避坑 2）。
  async checkCsrf() {
    const r = await this.send('/wenote/app/v1/csrfToken', { noCsrf: true });
    const data = jsonOf(r.body)?.data;
    if (r.status === 200 && typeof data === 'string' && data.length > 0) { this.csrf = data; this.checkedAt = this.now(); return 'ok'; }
    this.csrf = '';
    return r.status === 0 || r.status >= 500 ? 'network' : 'login';
  }
  // S1：落 WeNote 会话（跟随跳转收 Cookie）。
  async landSession() {
    await followRedirects((u) => this.send(u, { headers: { Accept: 'text/html' } }), `${this.endpoints.wenote}/wenoteapp/ssoCallback.html`, this.endpoints.cookieRoot);
  }
  async acquireSso() {
    const target = `${this.endpoints.wenote}/wenoteapp/ssoCallback.html`;
    const r = await this.spes({ endpoints: this.endpoints, jar: this.jar, request: this.request, targetUrl: target, log: this.log }).catch(() => ({ ok: false }));
    if (r.ok) return true;
    if (typeof this.cookieProvider === 'function') {
      try {
        const list = await this.cookieProvider({ endpoints: this.endpoints });
        // 带 domain 的按原作用域入桶（.父域 → 根域桶，主机 → 主机桶）；不带的当单点 Cookie 放根域桶
        for (const c of list || []) {
          if (!c?.name) continue;
          const d = String(c.domain || '').toLowerCase().replace(/^\./, '');
          const root = this.endpoints.cookieRoot;
          if (d && !(d === root || d.endsWith('.' + root))) continue; // 外域 Cookie 直接丢弃
          this.jar.set(d || root, c.name, c.value);
        }
        return !!(list && list.length);
      } catch (e) { this.log('cookie provider failed'); }
    }
    return false;
  }
  async ensureLogin() {
    if (this.csrf && this.now() - this.checkedAt < CSRF_FRESH_MS) return;
    let state = await this.checkCsrf();
    if (state === 'ok') return;
    if (state === 'network') throw failure('network');
    if (this.jar.has(SSO_NAMES)) { await this.landSession(); state = await this.checkCsrf(); if (state === 'ok') return; }
    if (!await this.acquireSso()) throw failure('login');
    await this.landSession();
    state = await this.checkCsrf();
    if (state === 'ok') return;
    // 单点登录已返回，语音服务仍未确认自己的会话。保留原错误码，不推断 W3 已退出。
    if (state === 'network') throw failure('network');
    throw failure('login', { message: MESSAGES.session });
  }
  // S3：固定容器文档（标题「AI HUB 语音输入」），首次创建后复用；失效自动重建。
  async ensureDoc() {
    const meta = this.readMeta();
    if (meta.docId && this.docVerified) return meta.docId;
    if (meta.docId) {
      const r = await this.send(`/wenote/app/v1/document/${encodeURIComponent(meta.docId)}`);
      if (r.status === 200 && jsonOf(r.body)?.data?.docId) { this.docVerified = true; return meta.docId; }
      if (r.status === 0 || r.status >= 500) throw failure('network');
    }
    const net = r => { if (r.status === 0 || r.status >= 500) throw failure('network'); return r; };
    const user = jsonOf(net(await this.send('/wenote/app/v1/user')).body)?.data || {};
    const wikiData = jsonOf(net(await this.send('/wenote/app/v1/wiki/list')).body)?.data;
    const wiki = (Array.isArray(wikiData) ? wikiData : Array.isArray(wikiData?.list) ? wikiData.list : [])[0] || {};
    const wikiId = wiki.wikiId || wiki.id, orgId = user.orgId || wiki.orgId;
    if (!wikiId) throw failure('service');
    const c = await this.send('/wenote/app/v1/document?cloudDocLanguage=zh_CN', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ docType: '2', wikiId: String(wikiId), orgId: String(orgId || ''), docTitle: DOC_TITLE }) });
    const docId = jsonOf(c.body)?.data?.docId;
    if (c.status !== 200 || !docId) throw failure(c.status === 0 || c.status >= 500 ? 'network' : 'service');
    this.docVerified = true;
    this.writeMeta({ docId: String(docId), attachmentId: '' });
    return String(docId);
  }
  // S4：语音附件编号。
  async renewAttachment(docId) {
    const r = await this.send(`/wenote/voice/app/v1/document/${encodeURIComponent(docId)}/asrAttachmentInfo`, { method: 'POST', body: '' });
    const id = jsonOf(r.body)?.data;
    if (r.status !== 200 || typeof id !== 'string' || !id) throw failure(r.status === 0 || r.status >= 500 ? 'network' : 'service');
    this.writeMeta({ attachmentId: id });
    return id;
  }
  async prepareOnce() {
    await this.ensureLogin();
    const docId = await this.ensureDoc();
    const attachmentId = this.readMeta().attachmentId || await this.renewAttachment(docId);
    this.touch();
    return { docId, attachmentId };
  }
  prepare() {
    if (!this.pending) this.pending = this.prepareOnce().finally(() => { this.pending = null; });
    return this.pending;
  }
  // S5：WebSocket 地址与请求头（Cookie + Origin 必带）。
  openSocket({ docId, attachmentId }, lang = 'cn') {
    const q = `lang=${encodeURIComponent(lang)}&docId=${encodeURIComponent(docId)}&sceneCode=VIP&clientType=web&attachmentId=${encodeURIComponent(attachmentId)}`;
    const url = `${this.endpoints.ws}/wenote/voice/audio-to-text?${q}`;
    const opts = { headers: { Cookie: this.jar.header(this.wenoteHost), Origin: new URL(this.endpoints.wenote).origin }, handshakeTimeout: 10000, maxPayload: 1024 * 1024 };
    if (/^wss:/i.test(url) && systemCa()) opts.ca = systemCa();
    return this.socketFactory(url, opts);
  }
  // 保活：录音期间每 120 秒轻调一次 csrfToken；10 分钟没再用就停。
  touch() {
    this.lastUse = this.now();
    if (this.keepTimer) return;
    this.keepTimer = this.timers.setInterval(() => {
      if (this.now() - this.lastUse > KEEPALIVE_IDLE_MS) { this.stopKeepalive(); return; }
      void this.checkCsrf().then(state => { if (state === 'login') this.stopKeepalive(); }, () => {});
    }, KEEPALIVE_MS);
    this.keepTimer.unref?.();
  }
  stopKeepalive() { if (this.keepTimer) this.timers.clearInterval(this.keepTimer); this.keepTimer = null; }
  forget() { this.stopKeepalive(); this.jar.clear(); this.invalidate(); }
  // 会话、文档、附件的缓存都作废（会话被踢、文档被删时用），下一次 prepare 从验 CSRF 开始完整重来；单点 Cookie 保留。
  invalidate() { this.csrf = ''; this.checkedAt = 0; this.docVerified = false; this.writeMeta({ attachmentId: '' }); }
}

// ---------- 音频：重采样到 16 kHz、切 30 ms 帧、近场门限 ----------
// 任意采样率 → 16 kHz：降采样按窗口求平均（顺带抑制混叠），升采样线性插值；跨块保留余数，块与块之间无缝。
class Resampler16k {
  constructor(rate) { this.step = rate / RATE; this.pos = 0; this.buf = new Int16Array(0); }
  push(input) {
    if (this.step === 1) return Int16Array.from(input);
    const src = new Int16Array(this.buf.length + input.length);
    src.set(this.buf); src.set(input, this.buf.length);
    const out = [];
    for (;;) {
      const a = Math.floor(this.pos);
      if (this.step >= 1) {
        const b = Math.max(a + 1, Math.floor(this.pos + this.step));
        if (b > src.length) break;
        let sum = 0; for (let j = a; j < b; j++) sum += src[j];
        out.push(Math.round(sum / (b - a)));
      } else {
        if (a + 1 >= src.length) break;
        const f = this.pos - a;
        out.push(Math.round(src[a] * (1 - f) + src[a + 1] * f));
      }
      this.pos += this.step;
    }
    const drop = Math.min(Math.floor(this.pos), src.length);
    this.buf = src.slice(drop); this.pos -= drop;
    return Int16Array.from(out);
  }
}
// 近场自适应门限（规格书避坑 7）：前 15 帧取最小 RMS 建底噪，之后慢跟随；低于「底噪 + 12 dB」的帧置零，旁人远场说话不进识别。
class NearFieldGate {
  constructor(db = 12) { this.ratio = 10 ** (db / 20); this.count = 0; this.floorMin = Infinity; this.floor = 0; }
  apply(frame) {
    let sq = 0; for (let i = 0; i < frame.length; i++) sq += frame[i] * frame[i];
    const rms = Math.sqrt(sq / frame.length);
    if (this.count < 15) {
      this.count += 1; this.floorMin = Math.min(this.floorMin, rms);
      if (this.count === 15) this.floor = Math.max(4, this.floorMin);
      return true;
    }
    const pass = rms >= this.floor * this.ratio;
    this.floor = rms < this.floor ? 0.9 * this.floor + 0.1 * rms : this.floor + 0.002 * (rms - this.floor);
    if (!pass) frame.fill(0);
    return pass;
  }
}

// ---------- 流式识别：与 VoiceStream 同一套接口 ----------
class WenoteStream {
  constructor({ session, sampleRate, onEvent, lang = 'cn', nearField = true, gateDb = 12, timeoutMs = 15000, now = Date.now, drain = DRAIN }) {
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) throw new Error('麦克风采样率不受支持');
    Object.assign(this, { session, onEvent, lang, timeoutMs, now, drain });
    this.rate = sampleRate; this.bytes = 0; this.state = 'connecting';
    this.resampler = new Resampler16k(sampleRate);
    this.gate = nearField ? new NearFieldGate(gateDb) : null;
    this.rest = Buffer.alloc(0); this.outbox = [];
    this.sentences = []; this.lastClosed = true; this.lastResultAt = 0; this.lastMsgAt = 0;
    this.taskId = null; this.socket = null;
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    this.ready.catch(() => {});
    void this.open();
  }
  get ended() { return ['done', 'error', 'cancelled'].includes(this.state); }
  text() { return this.sentences.join(''); }
  async open() {
    let info;
    try { info = await this.session.prepare(); }
    catch (e) { this.fail(e.message || MESSAGES.connect); return; }
    if (this.ended) return;
    try { await this.connect(info); }
    catch {
      if (this.ended) return;
      // 附件编号可能过期：重建一次附件再连（规格书避坑 5）
      try { info = { ...info, attachmentId: await this.session.renewAttachment(info.docId) }; await this.connect(info); }
      catch (e) {
        if (this.ended) return;
        if (e.code === 'WENOTE_NETWORK') { this.fail(e.message); return; }
        // 附件也换不到或仍连不上：多半是会话被踢或文档被删。缓存全部作废，完整重来一次（重新验登录、建文档、拿附件）
        try { this.session.invalidate?.(); info = await this.session.prepare(); if (this.ended) return; await this.connect(info); }
        catch (e2) { this.fail(e2.code ? e2.message : MESSAGES.connect); return; }
      }
    }
    if (this.ended) { this.closeSocket(); return; }
    // 欢迎帧可能紧跟握手、在这里恢复之前就已到达（taskId 已设好）：那就不用再等，不能再种超时定时器
    if (!this.taskId) this.timer = setTimeout(() => { if (!this.taskId) this.fail(MESSAGES.connect); }, this.timeoutMs);
  }
  connect(info) {
    return new Promise((resolve, reject) => {
      let opened = false;
      const socket = this.session.openSocket(info, this.lang);
      this.socket = socket;
      socket.on('open', () => { opened = true; resolve(); });
      socket.on('unexpected-response', () => { if (!opened) { try { socket.terminate(); } catch {} reject(new Error('ws-rejected')); } });
      socket.on('error', () => { if (!opened) reject(new Error('ws-error')); else this.fail(MESSAGES.broken); });
      socket.on('message', raw => this.receive(raw));
      socket.on('close', () => {
        if (!opened) { reject(new Error('ws-closed')); return; }
        if (this.state === 'finishing') this.complete();
        else if (!this.ended) this.fail(MESSAGES.broken);
      });
    });
  }
  sendFrame(pcm16) {
    if (!this.taskId) { this.outbox.push(pcm16); return; } // 欢迎帧到之前先排队，拿到 taskId 后按序冲刷
    const frame = new Int16Array(pcm16.buffer, pcm16.byteOffset, FRAME_SAMPLES);
    if (this.gate) this.gate.apply(frame);
    const payload = JSON.stringify({ taskId: this.taskId, data: Buffer.from(frame.buffer, frame.byteOffset, FRAME_BYTES).toString('base64'), end: false });
    try { this.socket.send(payload); } catch { this.fail(MESSAGES.broken); }
  }
  // 16 kHz 字节流切成 960 字节一帧；pad=true 时把尾巴补零凑一帧（停止时用）。
  pump(pad = false) {
    while (this.rest.length >= FRAME_BYTES) {
      const frame = Buffer.from(this.rest.subarray(0, FRAME_BYTES)); this.rest = this.rest.subarray(FRAME_BYTES);
      this.sendFrame(frame);
    }
    if (pad && this.rest.length) { const frame = Buffer.alloc(FRAME_BYTES); this.rest.copy(frame); this.rest = Buffer.alloc(0); this.sendFrame(frame); }
  }
  async audio(data) {
    if (this.state !== 'recording') throw new Error('语音服务尚未就绪或已经结束');
    const bytes = Buffer.from(data);
    if (!bytes.length || bytes.length % 2 || bytes.length > 32768) { this.fail('录音数据格式异常'); throw new Error('录音数据格式异常'); }
    this.bytes += bytes.length;
    if (this.bytes > this.rate * 2 * MAX_SECONDS || (this.socket?.bufferedAmount || 0) > 512 * 1024) {
      this.fail('录音过长或网络发送积压，请分段重试'); throw new Error('录音过长或网络发送积压');
    }
    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
    const out = this.resampler.push(samples);
    this.rest = Buffer.concat([this.rest, Buffer.from(out.buffer, out.byteOffset, out.byteLength)]);
    this.pump();
    this.session.touch?.();
  }
  // 停止：补齐尾帧、发结束帧，然后等排空（至少 600 ms，最后一条消息后静默 400 ms，最长 2.5 秒）再关。
  finish() {
    if (this.state !== 'recording') throw new Error('当前录音无法停止，请取消后重试');
    this.pump(true);
    this.state = 'finishing';
    try { this.socket.send(JSON.stringify({ taskId: this.taskId, data: '', end: true })); }
    catch { this.fail(MESSAGES.broken); return Promise.resolve(false); }
    const start = this.now(); this.lastMsgAt = start;
    this.drainTimer = setInterval(() => {
      const t = this.now();
      if (t - start >= this.drain.maxMs || (t - start >= this.drain.minMs && t - this.lastMsgAt >= this.drain.quietMs)) this.complete();
    }, 50);
    return Promise.resolve(true);
  }
  receive(raw) {
    if (this.ended) return;
    const rawText = raw.toString();
    this.lastMsgAt = this.now();
    const outer = jsonOf(rawText);
    const body = outer?.data?.messageBody?.text;
    if (!this.taskId) {
      const m = /"taskId"\s*:\s*"([^"]+)"/.exec(typeof body === 'string' ? body : rawText);
      if (!m) return;
      this.taskId = m[1];
      clearTimeout(this.timer);
      this.state = 'recording';
      for (const f of this.outbox.splice(0)) this.sendFrame(f);
      this.resolveReady();
      return;
    }
    const inner = typeof body === 'string' ? jsonOf(body) : (body && typeof body === 'object' ? body : null);
    if (!inner || (inner.code != null && Number(inner.code) !== 0)) return;
    const attrs = inner.data?.attributes;
    if (!attrs || typeof attrs.text !== 'string') return;
    const t = this.now();
    if (!this.lastClosed && this.sentences.length && t - this.lastResultAt > SENTENCE_GAP_MS) this.lastClosed = true;
    this.lastResultAt = t;
    if (attrs.msgtype !== 'progressive' && attrs.msgtype !== 'sentence') return;
    // progressive：当前句整句重解码（开头也可能改），原地替换；sentence：定稿当前句，下一帧开新句。
    if (this.lastClosed) { this.sentences.push(attrs.text); this.lastClosed = false; }
    else this.sentences[this.sentences.length - 1] = attrs.text;
    if (attrs.msgtype === 'sentence') this.lastClosed = true;
    this.onEvent({ type: 'partial', text: this.text() });
  }
  complete() {
    if (this.ended) return;
    this.state = 'done'; this.cleanup();
    this.onEvent({ type: 'done', text: this.text(), via: { wenote: this.sentences.filter(Boolean).length } });
  }
  closeSocket() { try { this.socket?.close(); } catch {} setTimeout(() => { try { this.socket?.terminate(); } catch {} }, 500).unref?.(); }
  cleanup() { clearTimeout(this.timer); clearInterval(this.drainTimer); this.closeSocket(); }
  fail(message) {
    if (this.ended) return;
    this.state = 'error'; this.cleanup(); this.rejectReady(new Error(message));
    this.onEvent({ type: 'error', message, text: this.text() });
  }
  cancel() {
    if (this.ended) return;
    this.state = 'cancelled'; this.cleanup(); this.rejectReady(new Error('已取消录音'));
  }
}

// 借 W3 登录中心的浏览器取单点 Cookie（本机 SPES5 被浏览器指纹拦下时的兜底，2026-12-09 绿区实测纯 Node 调 spes-verify 回 code -1）。
// center.withPage 在临时浏览器上下文里打开页面（已带上 W3 登录态；开了 xGate 的电脑浏览器内核会自动免密）。
// 从 W3 登录页进、目标指回 WeNote 单点回调：已登录时登录页直接跳回，没登录时浏览器里走 xGate 免密。
// （绿区实测：直接打开回调页、手里又没有单点 Cookie 时，页面停在空白回调页不会自己去登录。）
// 落回 WeNote 主机且已有单点 Cookie 就算成功，再读这两个站点的 Cookie。Cookie 只回内存，不写日志；拿不到返回空数组。
// W3 退出登录时清语音内存会话：main.js 在语音注册处就挂好（forgetShared）。
async function w3PageCookies(center, endpoints, { timeoutMs = 25000, pollMs = 500, settleMs = 1000, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  if (!center?.withPage || !endpoints) return [];
  const callback = `${endpoints.wenote}/wenoteapp/ssoCallback.html`;
  const entry = `${endpoints.login}/login1/?redirect=${encodeURIComponent(callback)}`;
  const wenoteHost = new URL(endpoints.wenote).hostname;
  const urls = [`${endpoints.wenote}/`, `${endpoints.login}/`];
  const signal = AbortSignal.timeout(timeoutMs);
  const read = async page => ((await page.send('Network.getCookies', { urls }, 8000))?.result?.cookies || []).map(c => ({ name: c.name, value: c.value, domain: c.domain }));
  const r = await center.withPage({ feature: 'voice-wenote', signal }, async page => {
    await page.send('Page.enable', {}, 5000);
    await page.send('Page.navigate', { url: entry }, 10000);
    const t0 = Date.now();
    let landed = false;
    while (!landed && Date.now() - t0 < timeoutMs - 3000 && !page.closed) {
      await sleep(pollMs);
      const ev = await page.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, 5000);
      let host = '';
      try { host = new URL(ev?.result?.result?.value || '').hostname; } catch { /* 页面还在跳转 */ }
      if (host === wenoteHost && (await read(page)).some(c => SSO_NAMES.includes(c.name))) landed = true;
    }
    if (landed) await sleep(settleMs); // 回调页落 WeNote 自己的会话 Cookie
    const cookies = await read(page);
    return { ok: landed && cookies.some(c => SSO_NAMES.includes(c.name)), landed, cookies }; // 没落回 WeNote 不算成功
  }).catch(() => null);
  return r?.ok ? r.cookies : [];
}

// 进程内共享一个会话（单点 Cookie 只在内存里，跨录音复用）。
let shared = null;
function getSession(dataDir, { testBase = '', ...opts } = {}) {
  const endpoints = endpointsFor(parentDomain(dataDir), testBase);
  const key = `${dataDir}|${endpoints?.wenote || ''}`;
  if (!shared || shared.key !== key) { shared?.session.stopKeepalive(); shared = { key, session: new WenoteSession({ dataDir, endpoints, ...opts }) }; }
  return shared.session;
}

// 退出时停掉共享会话的保活定时器
function stopShared() { shared?.session.stopKeepalive(); }
// W3 退出登录时清掉内存里的会话与 Cookie
function forgetShared() { shared?.session.forget(); }

module.exports = { stopShared, forgetShared, w3PageCookies, SSO_NAMES, WenoteStream, WenoteSession, CookieJar, Resampler16k, NearFieldGate, spesLogin, parseSpesBody, spesForm, endpointsFor, parentDomain,
  getSession, httpRequest, probePorts, isSpesLoopback, MESSAGES, SPES_ORDER, FRAME_BYTES, FRAME_SAMPLES, DOC_TITLE, META_FILE, DRAIN };
