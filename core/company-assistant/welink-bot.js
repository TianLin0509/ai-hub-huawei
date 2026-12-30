'use strict';
// 专属 WeLink 助手（2026-11-13 用户要求「不建群就可以有助手」，2026-12-09 参照 we-crew 网关演进协议升级群聊受控接入与长连自愈）：
//   扫一次码向 WeLink 申请一个只属于自己的助手身份（拿到 AK/SK），Hub 用它长连 WeLink 网关；
//   默认保持 1v1 私聊与原体验 100% 向后兼容；群聊默认关闭，显式开启后按群白名单 + @机器人触发 + 管理员/成员白名单分级放行。
// 协议（we-crew + /appstore-gateway/ws/agent）：
//   注册：POST /assistant-api/nologin/we-crew/im-register/qrcode {channel, mac} → qrcode、accessToken、pcUrl、weUrl；
//         GET  …/qrcode-detail/<qrcode>（头 qrcodeToken）→ status 1 已扫 / 2 已确认（带 ak、sk）/ 3 取消，码约 5 分钟过期。
//   网关：wss://<api 主机>/appstore-gateway/ws/agent，子协议 auth.<base64url({ak,ts,nonce,sign})>，sign=HMAC-SHA256(sk, ak+ts+nonce)；
//         每次重连重新计算签名与时间戳；连上发 register 帧，等 register_ok/ready，之后 30 秒一次心跳。
//   收：action=create_session（重连复用已有 tsid，回 session_created）、action=chat（7 字段正文容错、引用卡片、@剥离、闸门后线性富媒体占位）、
//       action=permission_reply / question_reply（群内仅管理员/创建者可操作，私聊未知身份默认拒绝）。
//   发：tool_event 包 text.done + step.done（群聊普通回复支持 quoteMessageId 引用与 all/final/tool 汇报模式）。
// AK/SK 用系统加密（Windows DPAPI）存在本机，不写进明文设置。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const { createHmac, randomUUID, createHash } = require('node:crypto');
const G = require('./welink-bot-group');

const CHANNEL = 'opencode';
const RX_IDLE_MS = 5 * 60000, SILENT_RX_IDLE_MS = 30 * 60000, HEARTBEAT_MS = 30000, CONNECT_TIMEOUT_MS = 10000, POLL_MS = 2000, MAX_ROUNDS = 3;
// 断线根治（2026-11-27 基础上 2026-12-09 增强）：重连不设永久上限，退避 5 秒起翻倍、封顶 5 分钟，生产默认 ±15% 抖动防雷群；
// 服务端支持协议层 pong 时，连续 3 次 ping 无 pong（约 90 秒）即主动掐断假活连接；
// 服务端完全不回应用层心跳与 pong 时，发满 4 次保活后自动识别静默网关，避免每 5 分钟误杀健康连接，但仍保留 30 分钟长保底超时防 TCP 半开永久假活。
const CRYPTO_MISS_LIMIT = 3;
const CRYPTO_MISS_ERROR = '系统加密一直不可用，读不了助手凭据；后台会继续自动重试，也可点「立即重连」，仍不行请重启 Hub';
const BACKOFF_MIN_MS = 5000, BACKOFF_MAX_MS = 5 * 60000, WATCHDOG_MS = 30000, STUCK_MS = 2 * 60000, PROBE_MS = 15000;
const PONG_MISS_LIMIT = 3, SILENT_PROBE_COUNT = 4, DEFAULT_JITTER_RATIO = 0.15, ROUTE_CAP = 60, DIRECT_ROUTE_CAP = 60, EVICTED_GROUP_CAP = 500;
// 唤醒时的「在途窗口」：发起连接后这么久之内不重复打断（连接超时 10 秒 + 余量）；同一助手被别处占用后等 1 分钟再抢。
const IN_FLIGHT_MS = CONNECT_TIMEOUT_MS + 5000, DUPLICATE_HOLD_MS = 60000;

function apiHost(domain) { return domain ? `api.inner.welink.${domain}` : ''; }
function authProtocol(ak, sk, now = Date.now()) {
  const ts = Math.floor(now / 1000).toString();
  const nonce = randomUUID();
  const sign = createHmac('sha256', sk).update(`${ak}${ts}${nonce}`).digest('base64');
  return 'auth.' + Buffer.from(JSON.stringify({ ak, ts, nonce, sign })).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
// 掐断一条连接：能 terminate 就直接掐（半开连接 close() 要等关闭握手超时），否则 close。
function kill(ws) { try { if (ws && typeof ws.terminate === 'function') ws.terminate(); else ws?.close(); } catch { /* 已断 */ } }
function defaultIsOnline() { try { const { net } = require('electron'); return typeof net?.isOnline === 'function' ? net.isOnline() : true; } catch { return true; } }
function macAddress() {
  for (const list of Object.values(os.networkInterfaces())) for (const i of list || []) if (!i.internal && i.mac && i.mac !== '00:00:00:00:00:00') return i.mac;
  return '';
}
// 注册响应里带 AK/SK，证书一律校验（审查 2026-11-27）：在 Electron 里走 net.fetch，用 Windows 系统证书库（含公司根证书）；
// 不在 Electron 里（单测、脚本）才用 Node https，同样校验证书。
async function electronJson(url, { method = 'GET', headers = {}, body } = {}) {
  const { net } = require('electron');
  const r = await net.fetch(String(url), { method, headers, body, signal: AbortSignal.timeout(15000) });
  let json = null; try { json = JSON.parse((await r.text()) || 'null'); } catch { /* 不是 JSON */ }
  return { status: r.status, body: json };
}
function defaultHttp(url, opts) {
  let net = null; try { net = require('electron').net; } catch { /* 非 Electron */ }
  return net && typeof net.fetch === 'function' && !String(url).startsWith('http:') ? electronJson(url, opts) : httpsJson(url, opts);
}
function httpsJson(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const lib = String(url).startsWith('http:') ? http : https; // http 只用于测试替身（见 base()）
    const req = lib.request(url, { method, headers, timeout: 15000 }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => { let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { /* 不是 JSON */ } resolve({ status: res.statusCode, body: json }); });
    });
    req.on('timeout', () => req.destroy(new Error('连接 WeLink 超时')));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const okData = r => r && r.status >= 200 && r.status < 300 && r.body && (r.body.code === '200' || r.body.code === 200) ? r.body.data : null;

function isGroupEntryKey(key, routes = null) {
  const k = String(key || '').trim();
  if (!k) return false;
  if (k.startsWith('group:')) return true;
  if (routes && routes[k] && routes[k].kind === 'group') return true;
  return false;
}

// 正文预处理：先截断 <= 64 KB -> 引用卡片剥离 -> 群前导 @提及 剥离 -> 可选富媒体线性占位解析 -> 斜杠命令识别。
// 在网关入站入口处可传 parseRichMedia=false，待身份与群闸门放行后再做一次性富媒体解析。
function processInboundText(rawText, { isGroup = false, appName = '', parseRichMedia = true } = {}) {
  const clamped = G.clampInboundText(rawText);
  const qc = G.extractQuoteCard(clamped);
  const afterCard = qc.text;
  const mn = isGroup ? G.stripLeadingMention(afterCard, appName) : { text: afterCard, stripped: false, mentionedBot: false, mentions: [] };
  const rich = parseRichMedia ? G.extractAndFormatRichMedia(mn.text) : { attachments: [], text: mn.text, plainText: mn.text };
  const cmd = G.parseSlashCommand(rich.text);
  return {
    rawText: clamped,
    text: rich.text,
    plainText: rich.plainText,
    quoteCard: qc.quoteCard,
    strippedMention: mn.stripped,
    mentionedBot: mn.mentionedBot,
    mentions: mn.mentions,
    attachments: rich.attachments,
    isCommand: cmd.isCommand,
    command: cmd.command,
    commandArg: cmd.arg,
  };
}

// 入站帧 → 路由信息。真实网关把 welinkSessionId、traceId 放在帧顶层，业务字段在 payload 里，两处都要看。
function parseInbound(m, opts = {}) {
  const frame = m && typeof m === 'object' ? m : {};
  const inner = frame.payload && typeof frame.payload === 'object' ? frame.payload : {};
  const ext = inner.extParameters && typeof inner.extParameters === 'object' ? inner.extParameters : {};
  const plat = ext.platformExtParam && typeof ext.platformExtParam === 'object' ? ext.platformExtParam : {};
  const biz = ext.businessExtParam && typeof ext.businessExtParam === 'object' ? ext.businessExtParam : {};
  const rawImGroupId = String(inner.imGroupId || frame.imGroupId || '');
  const hasEmptyImGroupId = ('imGroupId' in inner && inner.imGroupId === '') || ('imGroupId' in frame && frame.imGroupId === '');
  const groupId = G.normalizeGroupId(biz.imGroupId || rawImGroupId);
  const explicitSessionType = plat.businessSessionType === 'group' || plat.businessSessionType === 'direct' ? plat.businessSessionType : '';
  const hasExplicitDirect = explicitSessionType === 'direct' || hasEmptyImGroupId;
  const group = explicitSessionType === 'group' || (explicitSessionType !== 'direct' && !!groupId);
  const sender = String(inner.sendUserAccount || frame.sendUserAccount || '');
  const assistantAccount = String(inner.assistantAccount || frame.assistantAccount || '');
  const tsid = String(frame.toolSessionId || inner.toolSessionId || '');
  const wsid = String(frame.welinkSessionId || inner.welinkSessionId || '');
  const messageId = String(inner.messageId || frame.messageId || '');
  const businessMessageId = String(biz.businessMessageId || messageId || '');
  const atUsers = Array.isArray(inner.atUsers) ? inner.atUsers : (Array.isArray(biz.atUsers) ? biz.atUsers : []);
  const gatewayAtBot = inner.atBot === true
    || inner.isAtBot === true
    || biz.atBot === true
    || biz.isAtBot === true
    || plat.atBot === true
    || plat.isAtBot === true
    || (!!assistantAccount && atUsers.includes(assistantAccount));
  const allowedSlashCommands = Array.isArray(plat.allowedSlashCommands)
    ? plat.allowedSlashCommands.map(x => String(x || '').replace(/^\/+/, '').toLowerCase()).filter(Boolean)
    : undefined;
  const entry = plat.businessSessionId
    || (group && groupId ? 'group:' + groupId : (sender ? 'direct:' + sender : (wsid ? 'ws:' + wsid : 'unknown')));
  const rawText = G.extractChatText(frame);
  const processed = processInboundText(rawText, { isGroup: group, appName: opts.appName || '', parseRichMedia: opts.parseRichMedia !== false });
  return {
    action: frame.action || 'chat',
    kind: group ? 'group' : 'direct',
    explicitSessionType,
    hasExplicitDirect,
    entry,
    hasBusinessSessionId: !!plat.businessSessionId,
    groupId,
    rawImGroupId,
    sender,
    assistantAccount,
    gatewayAtBot,
    // 明确的未点名信号优先于正文中手敲的同名 @；老网关缺省字段时才按名称匹配。
    deniedMention: !gatewayAtBot && (Array.isArray(inner.atUsers) || Array.isArray(biz.atUsers) ||
      [inner, biz, plat].some(p => p.atBot === false || p.isAtBot === false)),
    tsid,
    wsid,
    messageId,
    businessMessageId,
    ...(allowedSlashCommands ? { allowedSlashCommands } : {}),
    text: processed.text,
    rawText: processed.rawText,
    quoteCard: processed.quoteCard,
    strippedMention: processed.strippedMention,
    mentionedBot: processed.mentionedBot,
    mentions: processed.mentions,
    attachments: processed.attachments,
    isCommand: processed.isCommand,
    command: processed.command,
    commandArg: processed.commandArg,
    permissionId: String(inner.permissionId || frame.permissionId || ''),
    permissionResponse: inner.response !== undefined ? inner.response : frame.response,
    questionId: String(inner.questionId || inner.toolCallId || frame.questionId || frame.toolCallId || ''),
    questionAnswers: inner.answers !== undefined ? inner.answers : (inner.answer !== undefined ? inner.answer : (frame.answers !== undefined ? frame.answers : frame.answer)),
  };
}

// 远端关闭原因、拒绝理由：只认已知的几个标识，其余记 other（有原文但不记）。
const KNOWN_REASONS = new Set(['duplicate_connection', 'invalid_sign', 'sign_error', 'auth_failed', 'unauthorized', 'expired', 'timestamp_expired', 'kicked', 'server_shutdown', 'idle_timeout']);
function reasonKind(reason) {
  const r = String(reason || '').trim();
  if (!r) return 'none';
  return KNOWN_REASONS.has(r.toLowerCase()) ? r.toLowerCase() : 'other';
}
// 连接错误：只记类别。
function errorKind(ev) {
  const code = String(ev?.error?.code || ev?.code || '');
  if (/^E[A-Z_]{2,30}$/.test(code)) return code.toLowerCase(); // 日志白名单只收小写标识
  const msg = String(ev?.message || ev?.error?.message || '');
  if (/certificate|self.signed|tls|ssl/i.test(msg)) return 'tls';
  if (/timed? ?out/i.test(msg)) return 'timeout';
  if (/refused/i.test(msg)) return 'refused';
  if (/getaddrinfo|ENOTFOUND|dns/i.test(msg)) return 'dns';
  if (/reset|hang ?up/i.test(msg)) return 'reset';
  const http = /\b([45]\d\d)\b/.exec(msg);
  if (http) return 'http-' + http[1];
  return msg ? 'other' : 'none';
}
// 日志字段白名单：数字、布尔、null，以及本机自己定的短标识（事件阶段、类别）；其余一律丢掉。
const LOG_KEYS = new Set(['code', 'reasonKind', 'kind', 'was', 'phase', 'reason', 'type', 'ms', 'delayMs', 'backoffMs', 'uptimeMs', 'rx', 'hbSent', 'hbReplies', 'wsPongs', 'missedPongs', 'lastRxAgoMs', 'keys', 'role', 'attachments', 'mode', 'stripped']);
function safeLogDetail(detail) {
  const out = {};
  for (const [k, v] of Object.entries(detail || {})) {
    if (!LOG_KEYS.has(k)) continue;
    if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) out[k] = v;
    else if (typeof v === 'string' && (k === 'keys' ? v.length <= 400 && /^[A-Za-z?:{},]*$/.test(v) : /^[a-z][a-z0-9_-]{0,39}$/.test(v))) out[k] = v;
  }
  return out;
}
// 帧的「形状」：只取字段名和类型（两层），不取任何值——用来从真机日志里补文件类消息的协议。
// 字段名也只收纯字母（像 fileUrl、msgType），带数字、符号的记成「?」，免得把值当成键带出来。
function payloadShape(m) {
  const name = k => /^[A-Za-z]{1,24}$/.test(k) ? k : '?';
  const shape = (o, depth) => Object.entries(o || {}).slice(0, 30).map(([k, v]) => name(k) + ':' + (v && typeof v === 'object' && !Array.isArray(v) && depth < 1 ? '{' + shape(v, depth + 1) + '}' : Array.isArray(v) ? 'array' : typeof v)).join(',');
  return shape(m && typeof m.payload === 'object' ? m.payload : {}, 0).slice(0, 400);
}
const fallbackTsid = entry => 'hub-' + createHash('sha1').update(String(entry)).digest('hex').slice(0, 16);

// wss 要认公司内部根证书：Node 自带的证书表里没有，叠加 Windows 系统证书（Node 22+ 有 getCACertificates）。
function tlsOptions() {
  try {
    const tls = require('node:tls');
    if (typeof tls.getCACertificates !== 'function') return {};
    return { ca: [...tls.getCACertificates('default'), ...tls.getCACertificates('system')] };
  } catch { return {}; }
}

function hasMarkdown(text) {
  return /(?:^|\n)\s*(?:#{1,6}\s|[*+-]\s|\d+\.\s|>\s|\|.+\||```)|(?:\*\*|__|~~|`)[^\n]+?(?:\*\*|__|~~|`)|\[[^\]\n]+\]\([^)]+\)/.test(text);
}

class WelinkBot {
  // assistant：CompanyAssistant（用它的 read/write/changed/now/dir）；deps.safeStorage 加密 AK/SK；
  // deps.welinkBot 可注入 { http, WebSocket, domain, mac, groupAccess, getGroupAccess, appName, jitterRatio, random, rxIdleMode, rxIdleMs, silentRxIdleMs, pongMissLimit }。
  constructor(assistant, deps = {}) {
    this.a = assistant; this.deps = deps; this.now = assistant.now;
    const inject = deps.welinkBot || {};
    this.http = inject.http || defaultHttp;
    this.WS = inject.WebSocket || null;
    this.domainOf = inject.domain ? () => inject.domain : () => require('../company-domain').knownDomain(deps.dataDir).domain;
    this.mac = inject.mac != null ? () => inject.mac : macAddress;
    // 扫码轮询和断线重连是用户点了才有的，不受「后台定时取数」开关影响；只有单测用 manual 手动推进。
    this.manual = !!inject.manual;
    this.silentGroups = !!inject.silentGroups;
    this.appNameOverride = typeof inject.appName === 'string' ? inject.appName : '';
    this.jitterRatio = typeof inject.jitterRatio === 'number' && Number.isFinite(inject.jitterRatio)
      ? Math.max(0, Math.min(0.5, inject.jitterRatio))
      : (inject.jitter === false || this.manual ? 0 : DEFAULT_JITTER_RATIO);
    this.random = typeof inject.random === 'function' ? inject.random : Math.random;
    this.rxIdleMode = ['adaptive', 'strict', 'off'].includes(inject.rxIdleMode) ? inject.rxIdleMode : 'adaptive';
    this.rxIdleMs = typeof inject.rxIdleMs === 'number' && inject.rxIdleMs > 0 ? inject.rxIdleMs : RX_IDLE_MS;
    this.silentRxIdleMs = typeof inject.silentRxIdleMs === 'number' && inject.silentRxIdleMs > 0 ? inject.silentRxIdleMs : SILENT_RX_IDLE_MS;
    this.pongMissLimit = typeof inject.pongMissLimit === 'number' && inject.pongMissLimit >= 1 ? inject.pongMissLimit : PONG_MISS_LIMIT;
    this.groupAccessOverride = inject.groupAccess || null;
    this.syncedGroupAccess = null;
    this.getGroupAccessFn = typeof inject.getGroupAccess === 'function' ? inject.getGroupAccess : null;
    this.groupGate = new G.GroupGate(() => this.groupAccessConfig(), () => this.now());
    this.turnBuffers = new Map();
    // 被淘汰的群路由轻量索引（tsid/wsid -> 群路由快照），防淘汰后缺 imGroupId 的续帧回落污染 direct:<owner>。
    this.evictedGroups = new Map();
    this.ws = null; this.hb = null; this.retry = null; this.backoff = BACKOFF_MIN_MS; this.stopped = true;
    this.phase = 'idle'; this.reg = null; this.regTimer = null; this.regSeq = 0; this.regRequest = null; this.gen = 0; this.lastRx = 0;
    this.onChat = null; // 上层挂上来：私聊或已授权群聊消息到达时调用
    this.onPermissionReply = null; // 可选：已鉴权的审批卡片答复
    this.onQuestionReply = null; // 可选：已鉴权的提问卡片答复
    this.onConfirmed = null; // 助理服务挂上来：扫码确认后自动开启手机对话
    // 连接生命周期日志（<数据目录>/logs/welink-bot.log）：只记事件、关闭码、时长、计数与退避值，不记 AK/SK、不记消息正文。
    this.logFn = inject.log || (deps.dataDir ? require('../window-keep-rendering').createWindowEventLog(path.join(deps.dataDir, 'logs', 'welink-bot.log'), { logger: {} }) : null);
    this.isOnline = typeof inject.isOnline === 'function' ? inject.isOnline : defaultIsOnline;
    this.watchdog = null; this.connectAt = 0; this.conn = null; this.wasOnline = true; this.probe = null; this.holdUntil = 0;
  }
  // 日志只收白名单形状（审查 2026-11-27）：数字、布尔、本机自己定的短标识；远端给的原文（关闭原因、错误信息、拒绝理由）
  // 一律先归成固定类别再记，任何其他字符串都丢掉——连接被拒或出错时，远端原文里可能带凭据或消息正文。
  log(event, detail = {}) { try { this.logFn?.(event, safeLogDetail(detail)); } catch { /* 写日志失败不影响连接 */ } }
  credFile() { return path.join(this.a.dir, 'welink-bot.bin'); }
  state() { return { name: '', createdAt: 0, routes: {}, last: '', lastError: '', readyAt: 0, ...this.a.read('welink-bot.json', {}) }; }
  save(patch) {
    const cur = this.state();
    const nextPatch = patch && typeof patch === 'object' ? { ...patch } : {};
    const nextRoutes = nextPatch.routes && typeof nextPatch.routes === 'object' ? nextPatch.routes : cur.routes;
    // 硬锁：st.last 永远只允许存 1v1 私聊路由键，严禁写入 group: 或群路由，防止私人主动推送泄入群聊。
    if ('last' in nextPatch && nextPatch.last && isGroupEntryKey(nextPatch.last, nextRoutes)) {
      this.log('last-group-blocked');
      nextPatch.last = isGroupEntryKey(cur.last, nextRoutes) ? '' : (cur.last || '');
    }
    const s = { ...cur, ...nextPatch };
    this.a.write('welink-bot.json', s);
    return s;
  }
  appName() { return (this.appNameOverride || this.state().name || '').trim(); }
  // 群聊权限配置优先级：动态注入 > 构造覆盖 > 内存同步配置 > 助理设置 phone.groupAccess > welink-bot.json 持久配置 > 默认安全关闭。
  groupAccessConfig() {
    if (this.getGroupAccessFn) return G.normalizeGroupAccess(this.getGroupAccessFn());
    if (this.groupAccessOverride) return G.normalizeGroupAccess(this.groupAccessOverride);
    if (this.syncedGroupAccess) return G.normalizeGroupAccess(this.syncedGroupAccess);
    let fromSettings = null;
    try { fromSettings = this.a.settings?.()?.phone?.groupAccess || null; } catch { /* 最小外壳无 settings */ }
    if (fromSettings) return G.normalizeGroupAccess(fromSettings);
    const st = this.state();
    return G.normalizeGroupAccess(st.groupAccess || null);
  }
  // 供上层（CompanyAssistant.start / setSettings）同步配置而不额外写 welink-bot.json（保持未绑定用户零落盘）。
  syncGroupAccess(raw) {
    this.syncedGroupAccess = raw && typeof raw === 'object' ? G.normalizeGroupAccess(raw) : null;
    return this.groupAccessConfig();
  }
  setGroupAccess(patch) {
    const next = G.normalizeGroupAccess({ ...this.groupAccessConfig(), ...(patch && typeof patch === 'object' ? patch : {}) });
    if (this.groupAccessOverride) this.groupAccessOverride = next;
    else {
      this.syncedGroupAccess = next;
      this.save({ groupAccess: next });
    }
    this.a.changed?.();
    return next;
  }
  safe() { const s = this.deps.safeStorage || require('electron').safeStorage; if (!s?.isEncryptionAvailable?.()) throw new Error('系统加密不可用，没法安全保存助手凭据'); return s; }
  cred() {
    try { return JSON.parse(this.safe().decryptString(fs.readFileSync(this.credFile()))); } catch { return null; }
  }
  hasCred() { return fs.existsSync(this.credFile()); }
  saveCred(c) { fs.mkdirSync(this.a.dir, { recursive: true }); const tmp = this.credFile() + '.tmp'; fs.writeFileSync(tmp, this.safe().encryptString(JSON.stringify(c))); fs.renameSync(tmp, this.credFile()); }
  // 测试替身：CLAUDE_HUB_WELINK_BOT_BASE / _WS 把接口和网关指到本机假服务（界面验收用），平时不设。
  base() { if (process.env.CLAUDE_HUB_WELINK_BOT_BASE) return process.env.CLAUDE_HUB_WELINK_BOT_BASE; const host = apiHost(this.domainOf()); if (!host) throw new Error('还不知道公司域名，在助理页填一下本人邮箱即可'); return 'https://' + host; }
  gateway() { return process.env.CLAUDE_HUB_WELINK_BOT_WS || `wss://${apiHost(this.domainOf())}/appstore-gateway/ws/agent`; }

  // ---- 扫码申请 ----
  // 返回二维码信息；之后后台每 2 秒查一次，确认后自动保存凭据并连上网关。过期自动换码，最多 3 轮。
  async register({ bindOnly = false } = {}) {
    this.stopRegister();
    const regId = ++this.regSeq;
    const round = (this.reg?.round || 0) + 1, gen = this.gen, request = this.regRequest = { id: regId, bindOnly };
    const registeringOwner = this.a.phone?.botOwner?.() || '';
    if (bindOnly) {
      if (!registeringOwner) {
        if (this.regRequest === request) this.regRequest = null;
        throw new Error('请先确认 WeLink 登录后再扫码绑定机器人');
      }
      if (this.hasCred() && !G.matchesBotGroupOwner(registeringOwner, this.state())) {
        if (this.regRequest === request) this.regRequest = null;
        throw new Error('本机已绑定其他账号的 WeLink 机器人，请先确认账号或解除原绑定');
      }
    }
    const r = await this.http(new URL('/assistant-api/nologin/we-crew/im-register/qrcode', this.base()), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ channel: CHANNEL, mac: this.mac() }) });
    const d = okData(r);
    if (this.gen !== gen || this.regRequest !== request) return null;
    this.regRequest = null;
    if (!d || !d.qrcode || !d.accessToken) throw new Error('WeLink 没给出二维码：' + String(r?.body?.message || r?.body?.code || `HTTP ${r?.status}`).slice(0, 120));
    this.reg = { id: regId, round, bindOnly, registeringOwner, qrcode: String(d.qrcode), token: String(d.accessToken), pcUrl: String(d.pcUrl || ''), weUrl: String(d.weUrl || ''), at: this.now(), status: 'waiting', error: '' };
    this.a.changed();
    if (!this.manual) this.regTimer = setTimeout(() => { void this.pollRegister(); }, POLL_MS);
    return this.regInfo();
  }
  stopRegister() { clearTimeout(this.regTimer); this.regTimer = null; }
  cancelRegistration(opts = null) {
    if (!opts || typeof opts !== 'object') {
      this.stopRegister();
      this.regRequest = null;
      if (['waiting', 'scanned'].includes(this.reg?.status)) this.reg = null;
      return true;
    }
    const id = Number(opts.id) || 0;
    const bindOnlyOnly = opts.bindOnlyOnly === true;
    const pendingOnly = opts.pendingOnly === true;
    let cancelled = false;
    if (this.regRequest) {
      const reqMatch = (id > 0 ? this.regRequest.id === id : pendingOnly) && (!bindOnlyOnly || this.regRequest.bindOnly === true);
      if (reqMatch) {
        this.regRequest = null;
        cancelled = true;
      }
    }
    if (!pendingOnly && id > 0 && this.reg && ['waiting', 'scanned'].includes(this.reg.status)) {
      const regMatch = this.reg.id === id && (!bindOnlyOnly || this.reg.bindOnly === true);
      if (regMatch) {
        this.stopRegister();
        this.reg = null;
        cancelled = true;
        this.a.changed?.();
      }
    }
    return cancelled;
  }
  async pollRegister() {
    const g = this.reg, gen = this.gen;
    if (!g || !['waiting', 'scanned'].includes(g.status)) return;
    let x = null;
    try { x = okData(await this.http(new URL(`/assistant-api/nologin/we-crew/im-register/qrcode-detail/${encodeURIComponent(g.qrcode)}`, this.base()), { headers: { qrcodeToken: g.token } })); } catch { /* 网络抖动下一轮再查 */ }
    if (this.reg !== g || this.gen !== gen) return; // 期间关掉了（暂停、退出、删除助手）：晚到的结果作废
    if (x && (x.expired === true || x.expired === 1)) {
      if (g.round >= MAX_ROUNDS) { g.status = 'expired'; this.a.changed(); return; }
      try { await this.register({ bindOnly: g.bindOnly }); } catch (e) { g.status = 'failed'; g.error = e.message; this.a.changed(); }
      return;
    }
    if (x && x.status === 3) { g.status = 'cancelled'; this.a.changed(); return; }
    if (x && x.status === 2 && x.ak && x.sk) {
      const owner = this.a.phone?.botOwner?.() || '';
      if (g.bindOnly && !owner) {
        g.status = 'failed'; g.error = 'WeLink 登录状态已失效，请重新登录后再扫码绑定'; this.a.changed(); return;
      }
      if (g.registeringOwner && !G.matchAccount(owner, [g.registeringOwner])) {
        g.status = 'failed'; g.error = '登录账号已变化，请重新扫码'; this.a.changed(); return;
      }
      if (g.bindOnly && this.hasCred() && !G.matchesBotGroupOwner(owner, this.state())) {
        g.status = 'failed'; g.error = '本机已绑定其他账号的 WeLink 机器人，已取消覆盖'; this.a.changed(); return;
      }
      if (!owner && this.hasCred() && this.state().boundOwner) {
        g.status = 'failed'; g.error = '请先确认 WeLink 登录状态，避免覆盖原有机器人绑定'; this.a.changed(); return;
      }
      this.saveCred({ ak: String(x.ak), sk: String(x.sk) });
      if (!this.stopped || this.ws) this.close();
      this.save({ name: String(x.name || '助手'), createdAt: this.now(), bindingId: randomUUID(), boundOwner: owner,
        owner: '', legacyOwner: '', routes: {}, last: '', lastError: '' });
      g.status = 'confirmed';
      try { this.onConfirmed?.({ bindOnly: g.bindOnly }); } catch (e) { console.warn('[welink-bot] confirmed', e.message); }
      this.a.changed();
      if (!g.bindOnly) this.start();
      return;
    }
    if (x && x.status === 1 && g.status !== 'scanned') { g.status = 'scanned'; this.a.changed(); }
    if (this.now() - g.at > 6 * 60000) { g.status = 'expired'; this.a.changed(); return; }
    if (!this.manual) this.regTimer = setTimeout(() => { void this.pollRegister(); }, POLL_MS);
  }
  regInfo() { const g = this.reg; return g ? { id: g.id || 0, round: g.round, ...(g.bindOnly ? { bindOnly: true } : {}), status: g.status, pcUrl: g.pcUrl, weUrl: g.weUrl, at: g.at, error: g.error } : null; }

  // ---- 网关 ----
  start() {
    if (!this.hasCred()) return;
    this.stopped = false;
    if (!this.ws) this.connect();
    if (!this.watchdog && !this.manual) { this.watchdog = setInterval(() => this.tick(), WATCHDOG_MS); this.watchdog.unref?.(); }
  }
  close() {
    this.gen += 1; this.stopped = true; this.stopRegister();
    clearTimeout(this.retry); this.retry = null; clearInterval(this.hb); this.hb = null;
    clearInterval(this.watchdog); this.watchdog = null; clearTimeout(this.probe); this.probe = null;
    this.turnBuffers.clear();
    const ws = this.ws; this.ws = null; this.phase = 'idle';
    if (ws) this.log('stop', this.connStats());
    try { ws?.close(); } catch { /* 已断 */ }
  }
  // 本次连接的统计（只有计数和时长）：收到几个包、发了几次心跳、服务端回过几次心跳、距上次收包多久。
  connStats() {
    const c = this.conn; if (!c) return {};
    const t = this.now();
    return {
      uptimeMs: c.readyAt ? t - c.readyAt : 0,
      rx: c.rx,
      hbSent: c.hbSent,
      hbReplies: c.hbReplies,
      wsPongs: c.wsPongs || 0,
      missedPongs: c.missedPongs || 0,
      lastRxAgoMs: this.lastRx ? t - this.lastRx : null,
    };
  }
  // 强制断开当前连接并立即重连（看门狗、唤醒、收包超时、pong 超时用）。半开连接 close() 要等关闭握手超时，能 terminate 就直接掐断。
  reconnectNow(reason) {
    if (this.stopped || !this.hasCred()) return false;
    this.log('reconnect-now', { reason, phase: this.phase, ...this.connStats() });
    clearTimeout(this.retry); this.retry = null; clearInterval(this.hb); this.hb = null; clearTimeout(this.probe); this.probe = null;
    const ws = this.ws; this.ws = null; this.phase = 'idle'; this.backoff = BACKOFF_MIN_MS;
    kill(ws);
    this.a.changed();
    this.connect();
    return true;
  }
  // 系统睡眠唤醒、锁屏解锁、网络恢复（main.js 的 powerMonitor 与看门狗调用）。
  wake(reason) {
    if (this.stopped || !this.hasCred()) return;
    // 刚发起的连接还在握手（睡醒、解锁接连触发时常见）：不打断，等它自己出结果；
    // 同一助手被别处占用后的 1 分钟等待期内也不抢（唤醒不能打穿这段退避）。
    const inFlight = this.ws && this.phase !== 'ready' && this.now() - this.connectAt < IN_FLIGHT_MS;
    if (inFlight || this.now() < this.holdUntil) { this.log('wake-skip', { reason, phase: this.phase }); return; }
    this.log('wake', { reason, phase: this.phase });
    // 睡过觉的连接多半已经死了，直接重连；解锁、网络恢复时若还就绪，先发一次心跳探一探，15 秒一个包都没收到再重连。
    if (reason === 'resume' || this.phase !== 'ready' || !this.ws) { this.reconnectNow(reason); return; }
    const before = this.lastRx, ws = this.ws;
    if (!this.sendHeartbeat()) { this.reconnectNow(reason + '-send-failed'); return; }
    clearTimeout(this.probe);
    if (this.manual) return;
    this.probe = setTimeout(() => this.probeCheck(before, reason, ws), PROBE_MS);
    this.probe.unref?.();
  }
  // 探针晚到时先核对还是不是同一条连接：期间已重连过就作废，不掐新连接。
  probeCheck(before, reason, ws = this.ws) {
    this.probe = null;
    if (this.stopped || this.ws !== ws || !ws) return;
    if (this.lastRx === before) this.reconnectNow(reason + '-probe-silent');
  }
  // 看门狗（每 30 秒；单测直接调）：卡在连接中 / 注册中超过 2 分钟、或既没连接也没排着重连，就立即重连；顺带看网络是否刚恢复。
  tick() {
    if (this.stopped || !this.hasCred() || this.credBroken) return null; // 凭据读不出来时重连也没用，等用户重新绑定
    let online = true; try { online = this.isOnline() !== false; } catch { /* 拿不到就当在线 */ }
    const back = online && !this.wasOnline; this.wasOnline = online;
    if (!online) return 'offline';
    if (back) { this.wake('network'); return 'network'; }
    if (this.ws && this.phase !== 'ready' && this.now() - this.connectAt > STUCK_MS) { this.reconnectNow('watchdog-stuck-' + this.phase); return 'stuck'; }
    if (!this.ws && !this.retry && !this.manual) { this.reconnectNow('watchdog-lost'); return 'lost'; }
    return null;
  }
  // 用户在助理页点「立即重连」：清掉上次的错误与「凭据坏了」标记，没在跑就启动，在跑就立刻重连。
  reconnectByUser() {
    if (!this.hasCred()) return false;
    this.credBroken = false; this.save({ lastError: '' });
    // 用户主动点的：这次若加密仍不可用，立刻给出错终态，不让按钮点完又回到无尽的「正在连接」。
    this.cryptoMiss = Math.max(this.cryptoMiss || 0, CRYPTO_MISS_LIMIT - 1);
    if (this.stopped) this.start(); else this.reconnectNow('user');
    this.a.changed();
    return true;
  }
  forget() {
    this.close();
    try { fs.unlinkSync(this.credFile()); } catch (e) {
      if (e.code !== 'ENOENT') throw new Error('未能解除机器人绑定，请检查本机文件权限后重试');
    }
    this.a.write('welink-bot.json', {});
    this.reg = null;
    this.onBindingRemoved?.();
    this.a.changed();
  }
  // 系统加密此刻能不能用。Windows 上 Electron 的 safeStorage 要等 app ready 之后才可用，而 Hub 启动时助理服务在 ready 之前就 start（#537）。
  cryptoReady() { try { return !!this.safe(); } catch { return false; } }
  connect() {
    // 加密还没就绪是暂时的（Hub 刚启动）：不当成凭据坏了，按退避稍后再连；以前这里直接判「凭据读不出来」且看门狗不再重试，每次重启都断（#537）。
    // 但加密长期不可用时不能无限退避、界面一直停在「正在连接 WeLink…」：连续 CRYPTO_MISS_LIMIT 次未就绪就写出错原因（RSI r6 X3，#537 后续）。
    if (this.hasCred() && !this.cryptoReady()) {
      this.cryptoMiss = (this.cryptoMiss || 0) + 1;
      this.log('crypto-not-ready', { kind: this.cryptoMiss >= CRYPTO_MISS_LIMIT ? 'limit' : 'wait' });
      if (this.cryptoMiss >= CRYPTO_MISS_LIMIT && this.state().lastError !== CRYPTO_MISS_ERROR) { this.save({ lastError: CRYPTO_MISS_ERROR }); this.a.changed(); }
      this.later(); return;
    }
    this.cryptoMiss = 0;
    const c = this.cred();
    if (!c) { this.credBroken = true; this.save({ lastError: '助手凭据读不出来，先点「立即重连」，仍不行再点「解除绑定并重新绑定」' }); this.log('cred-unreadable'); return; }
    this.credBroken = false;
    // 每次建连/重连都使用当前时间戳和新 nonce 重新计算 HMAC-SHA256 鉴权子协议，防止重连复用过期签名被拒。
    const connectNow = this.now();
    const authTs = Math.floor(connectNow / 1000);
    let ws;
    try {
      const WS = this.WS || require('ws');
      ws = new WS(this.gateway(), [authProtocol(c.ak, c.sk, connectNow)], tlsOptions());
    } catch (e) { this.save({ lastError: '连不上 WeLink：' + e.message }); this.later(); return; }
    clearTimeout(this.probe); this.probe = null; // 新连接不继承旧连接的探针
    this.ws = ws; this.phase = 'connecting'; this.connectAt = connectNow;
    this.conn = { at: this.connectAt, readyAt: 0, authTs, rx: 0, hbSent: 0, hbReplies: 0, wsPongs: 0, missedPongs: 0, silentLogged: false };
    this.log('connect', { backoffMs: this.backoff });
    const timer = setTimeout(() => { if (this.ws === ws && this.phase !== 'ready') { this.save({ lastError: '连接 WeLink 超时' }); this.log('connect-timeout', { phase: this.phase }); kill(ws); } }, CONNECT_TIMEOUT_MS);
    timer.unref?.();
    // 旧连接（已被关掉或替换）晚到的事件一律不理：不会重新就绪、不会触发提问、不会起心跳。
    const live = () => this.ws === ws && !this.stopped;
    ws.addEventListener('open', () => {
      if (!live()) return;
      this.send1({ type: 'register', deviceName: 'ai-hub-assistant', os: process.platform, toolType: CHANNEL, toolVersion: 'ai-hub', sdkVersion: 'ai-hub', macAddress: this.mac() });
      this.phase = 'registering';
      this.log('open', { ms: this.now() - this.connectAt });
    });
    ws.addEventListener('message', ev => { if (live()) this.onFrame(ev.data); });
    ws.addEventListener('close', ev => {
      clearTimeout(timer);
      if (this.ws !== ws) return;
      clearInterval(this.hb); this.hb = null; this.ws = null;
      const was = this.phase; this.phase = 'idle';
      if (was === 'ready') this.backoff = BACKOFF_MIN_MS;
      this.log('close', { code: Number(ev && ev.code) || 0, reasonKind: reasonKind(ev && ev.reason), was, ...this.connStats() });
      this.a.changed();
      this.later();
    });
    ws.addEventListener('error', ev => { if (this.ws === ws) this.log('error', { kind: errorKind(ev) }); /* 随后会收到 close */ });
    // 协议层 pong（ws 库的 ping/pong）：服务端不回应用层心跳时，靠它确认连接活着并复位 missedPongs。
    if (typeof ws.on === 'function') {
      ws.on('pong', () => {
        if (!live()) return;
        this.lastRx = this.now();
        if (this.conn) {
          this.conn.wsPongs += 1;
          this.conn.missedPongs = 0;
          if (this.conn.wsPongs === 1) this.log('ws-pong');
        }
      });
    }
  }
  nextRetryDelay(base) {
    if (this.jitterRatio <= 0) return base;
    const factor = 1 + (this.random() * 2 - 1) * this.jitterRatio;
    return Math.min(BACKOFF_MAX_MS, Math.max(1000, Math.round(base * factor)));
  }
  later() {
    if (this.stopped || this.retry || this.manual) return;
    const base = this.backoff;
    const delay = this.nextRetryDelay(base);
    this.retry = setTimeout(() => { this.retry = null; if (!this.stopped && !this.ws) this.connect(); }, delay);
    this.retry.unref?.();
    this.backoff = Math.min(base * 2, BACKOFF_MAX_MS);
    this.log('retry', { delayMs: delay, backoffMs: base });
  }
  send1(o) { try { this.ws.send(JSON.stringify(o)); return true; } catch { return false; } }
  heartbeatTick() {
    if (!this.ws) return;
    if (typeof this.ws.readyState === 'number' && this.ws.readyState !== 1) {
      this.reconnectNow('ws-not-open');
      return;
    }
    // 服务端支持协议层 pong 时：连续 N 次 ping 未收到 pong，直接判定假活僵尸连接并重连（无需干等 5 分钟）。
    if (this.conn && this.conn.wsPongs > 0 && this.conn.missedPongs >= this.pongMissLimit) {
      this.save({ lastError: 'WeLink 连接心跳无响应，正在重连' });
      this.reconnectNow('pong-timeout');
      return;
    }
    const idleMs = this.now() - this.lastRx;
    if (idleMs > this.rxIdleMs) {
      const silentGateway = this.rxIdleMode === 'adaptive'
        && this.conn
        && this.conn.hbSent >= SILENT_PROBE_COUNT
        && this.conn.hbReplies === 0
        && this.conn.wsPongs === 0;
      if (this.rxIdleMode === 'off') {
        // 显式关闭静默超时
      } else if (silentGateway) {
        if (!this.conn.silentLogged) {
          this.conn.silentLogged = true;
          this.log('silent-gateway', { hbSent: this.conn.hbSent });
        }
        // 静默网关不按 5 分钟误杀，但仍保留 30 分钟长保底收包超时，防 TCP 半开永久假活。
        if (idleMs > this.silentRxIdleMs) {
          this.save({ lastError: '超过 30 分钟未收到 WeLink 任何消息，正在重连' });
          this.reconnectNow('silent-rx-idle');
          return;
        }
      } else {
        this.save({ lastError: '5 分钟没收到 WeLink 的任何消息，正在重连' });
        this.reconnectNow('rx-idle');
        return;
      }
    }
    if (!this.sendHeartbeat()) {
      this.reconnectNow('heartbeat-send-failed');
    }
  }
  // 应用层心跳 + 协议层 ping 一起发；回没回分别计在 hbReplies、wsPongs（关闭时写进日志，用来判断服务端到底回哪种）。
  sendHeartbeat() {
    const ok = this.send1({ type: 'heartbeat', seq: this.now() });
    if (ok && this.conn) this.conn.hbSent += 1;
    try {
      if (typeof this.ws?.ping === 'function') {
        this.ws.ping();
        if (this.conn) this.conn.missedPongs += 1;
      }
    } catch { /* 不支持或底层已断，由写入失败或 close 处理 */ }
    return ok;
  }

  rememberEvictedGroup(entryKey, route) {
    if (!route || route.kind !== 'group') return;
    const rec = { entryKey, kind: 'group', groupId: route.groupId || '', assistantAccount: route.assistantAccount || '', tsid: route.tsid || '', wsid: route.wsid || '' };
    for (const k of [rec.tsid ? 't:' + rec.tsid : '', rec.wsid ? 'w:' + rec.wsid : '']) {
      if (!k) continue;
      this.evictedGroups.delete(k);
      this.evictedGroups.set(k, rec);
      if (this.evictedGroups.size > EVICTED_GROUP_CAP) {
        const oldest = this.evictedGroups.keys().next().value;
        if (oldest !== undefined) this.evictedGroups.delete(oldest);
      }
    }
  }

  findEvictedGroup(r) {
    if (r.tsid && this.evictedGroups.has('t:' + r.tsid)) return this.evictedGroups.get('t:' + r.tsid);
    if (r.wsid && this.evictedGroups.has('w:' + r.wsid)) return this.evictedGroups.get('w:' + r.wsid);
    return null;
  }

  // 私聊路由与群路由分开淘汰：群路由再多也永不淘汰任何私聊路由（st.last 与所有 direct 路由独立保留）。
  pruneRoutes(routes, lastKey) {
    const directs = [];
    const groups = [];
    for (const [k, v] of Object.entries(routes || {})) {
      if (!v || typeof v !== 'object') continue;
      if (v.kind === 'group' || k.startsWith('group:')) groups.push([k, v]);
      else directs.push([k, v]);
    }
    directs.sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
    groups.sort((a, b) => (b[1].at || 0) - (a[1].at || 0));

    const keptDirect = directs.filter(([k]) => k !== lastKey).slice(0, DIRECT_ROUTE_CAP - (lastKey && routes[lastKey] && !isGroupEntryKey(lastKey, routes) ? 1 : 0));
    if (lastKey && routes[lastKey] && !isGroupEntryKey(lastKey, routes)) keptDirect.push([lastKey, routes[lastKey]]);

    const keptGroups = groups.slice(0, ROUTE_CAP);
    for (const [k, v] of groups.slice(ROUTE_CAP)) this.rememberEvictedGroup(k, v);

    return Object.fromEntries([...keptDirect, ...keptGroups]);
  }

  // 解析并合并持久路由：
  //   1. 支持按 businessSessionId、toolSessionId、welinkSessionId 反查（含已淘汰群索引），防止省略 imGroupId 的续帧/卡片帧漏判为私聊；
  //   2. 一旦路由被观测为 group，后续缺省字段帧绝不降级回 direct，并保留已缓存的 groupId 与 assistantAccount；
  //   3. create_session 重连重发时按 wsid / entry 复用原 tsid，不重置对话上下文；
  //   4. 缺失 imGroupId 且 tsid 不匹配已知群或私聊的异常续帧，绝不覆写已有 direct:<owner> 的 tsid。
  resolveRoute(st, r) {
    const routes = st.routes || {};
    let entryKey = r.entry;
    let prev = entryKey && entryKey !== 'unknown' ? routes[entryKey] : null;
    let matchedKnown = !!(prev && (!r.tsid || !prev.tsid || prev.tsid === r.tsid));

    if ((!prev || !r.hasBusinessSessionId) && r.explicitSessionType !== 'direct') {
      const byTsid = r.tsid ? Object.entries(routes).find(([, v]) => v && v.tsid === r.tsid) : null;
      const byWsid = !byTsid && r.wsid ? Object.entries(routes).find(([, v]) => v && v.wsid === r.wsid) : null;
      const hit = byTsid || byWsid;
      if (hit) {
        const [hitKey, hitRoute] = hit;
        matchedKnown = true;
        if (hitRoute.kind === 'group' && (!prev || !r.hasBusinessSessionId)) {
          entryKey = hitKey;
          prev = hitRoute;
        } else if (!prev) {
          prev = hitRoute;
          if (!hitKey.startsWith('ws:') || !entryKey || entryKey === 'unknown' || entryKey.startsWith('ws:')) {
            entryKey = hitKey;
          }
        }
      } else {
        const evicted = this.findEvictedGroup(r);
        if (evicted) {
          matchedKnown = true;
          entryKey = evicted.entryKey;
          prev = evicted;
        }
      }
    }

    // 异常续帧防覆写 direct:<owner> 的 tsid：
    //   1. 非 chat 卡片/续帧缺失 imGroupId/businessSessionId 且不匹配任何已知路由 -> 不落盘覆盖已有私聊路由；
    //   2. 已有明确私聊建立的 direct 路由（explicitDirect=true），若收到缺失 imGroupId、缺失 businessSessionType 且 tsid 陌生的异常帧 -> 不覆写其 tsid。
    let persistRoute = true;
    const isCardAction = r.action === 'permission_reply' || r.action === 'question_reply';
    if (prev && prev.kind !== 'group' && !r.hasBusinessSessionId && !r.hasExplicitDirect && !matchedKnown) {
      if (isCardAction || (prev.explicitDirect && r.tsid && prev.tsid && r.tsid !== prev.tsid)) {
        persistRoute = false;
      }
    }
    if (!prev && isCardAction && !r.hasBusinessSessionId && !r.hasExplicitDirect && !r.groupId) {
      persistRoute = false;
    }

    const basePrev = prev || {};
    const kind = basePrev.kind === 'group' && r.explicitSessionType !== 'direct' ? 'group' : r.kind;
    const groupId = r.groupId || basePrev.groupId || (kind === 'group' ? G.normalizeGroupId(entryKey.startsWith('group:') ? entryKey.slice(6) : entryKey) : '');
    const assistantAccount = r.assistantAccount || basePrev.assistantAccount || '';
    const tsid = r.action === 'create_session'
      ? (basePrev.tsid || r.tsid || fallbackTsid(entryKey))
      : (r.tsid || basePrev.tsid || fallbackTsid(entryKey));
    const wsid = r.wsid || basePrev.wsid || '';
    const explicitDirect = kind === 'direct' && !!(r.hasExplicitDirect || basePrev.explicitDirect);
    const route = {
      tsid,
      wsid,
      kind,
      ...(groupId ? { groupId } : {}),
      ...(assistantAccount ? { assistantAccount } : {}),
      ...(explicitDirect ? { explicitDirect: true } : {}),
      sender: r.sender || basePrev.sender || '',
      at: this.now(),
    };
    return { entryKey, route, prev: basePrev, persistRoute, matchedKnown };
  }

  onFrame(raw) {
    let m; try { m = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')); } catch { return; }
    if (!m || typeof m !== 'object') return;
    this.lastRx = this.now();
    if (this.conn) { this.conn.rx += 1; this.conn.missedPongs = 0; }
    if (m.type === 'register_ok' || m.type === 'ready') {
      if (this.phase === 'ready') return; // register_ok 和 ready 都来时只就绪一次，不重复起心跳
      this.phase = 'ready'; this.backoff = BACKOFF_MIN_MS; this.save({ readyAt: this.now(), lastError: '' }); this.a.changed();
      if (this.conn) this.conn.readyAt = this.now();
      this.log('ready', { type: m.type === 'ready' ? 'ready' : 'register_ok', ms: this.now() - this.connectAt });
      clearInterval(this.hb);
      this.hb = setInterval(() => this.heartbeatTick(), HEARTBEAT_MS);
      this.hb.unref?.();
      return;
    }
    if (m.type === 'register_rejected') {
      this.log('register-rejected', { reasonKind: reasonKind(m.reason) });
      // 同一个助手同时只能连一处（reason=duplicate_connection，关闭码 4409）：另一台电脑或另一个 Hub 正连着，
      // 那边断开后这边自动接上，每分钟试一次。其他原因（身份作废等）才需要重新创建。
      if (m.reason === 'duplicate_connection') { this.save({ lastError: '这个助手正在另一处连着（另一台电脑或另一个 Hub），那边断开后自动接上' }); this.backoff = 60000; this.holdUntil = this.now() + DUPLICATE_HOLD_MS; }
      else {
        this.save({ lastError: `WeLink 拒绝了这个助手身份（${String(m.reason || '未说明原因').slice(0, 40)}），请重新创建助手` });
        // 身份作废：停下，看门狗和探针一并收掉（不再空转）。
        this.stopped = true; clearInterval(this.watchdog); this.watchdog = null; clearTimeout(this.probe); this.probe = null;
      }
      kill(this.ws);
      return;
    }
    if (m.type === 'heartbeat' || m.type === 'heartbeat_ack' || m.type === 'pong') {
      if (this.conn) { this.conn.hbReplies += 1; if (this.conn.hbReplies === 1) this.log('heartbeat-reply', { type: m.type === 'pong' ? 'pong' : m.type === 'heartbeat_ack' ? 'heartbeat_ack' : 'heartbeat' }); }
      return;
    }
    const appName = this.appName();
    // 闸门前先不做富媒体深度扫描（parseRichMedia: false），只做 <= 64 KB 截断与基础路由提取。
    const r = parseInbound(m, { appName, parseRichMedia: false });
    // 每个对话记下网关给的会话编号与群聊属性：回复、卡片鉴权和之后的主动提醒都靠它，重启后也要能用，所以落盘。
    const st = this.state();
    const { entryKey, route, persistRoute } = this.resolveRoute(st, r);
    if (persistRoute) {
      const merged = { ...st.routes, [entryKey]: route };
      this.save({ routes: this.pruneRoutes(merged, st.last) });
    }

    // 一条网关连接同时服务私聊助理和群分身。已指定给分身的群即使暂停也不能转交旧的群问答或卡片审批。
    const groupAvatar = route.kind === 'group' && this.claimAvatarGroup?.(route.groupId);
    const allowPhone = this.allowPhone?.(route.kind) !== false;
    // 旧版换号会更新最后私聊账号，群指令和审批权只认原归属。
    const groupOwner = G.botGroupOwner(st);
    const ownerFallback = groupOwner && G.matchesBotGroupOwner(groupOwner, st) ? groupOwner : '';
    if (r.action === 'create_session') {
      this.send1({ type: 'session_created', toolSessionId: route.tsid, ...(route.wsid ? { welinkSessionId: route.wsid } : {}) });
      return;
    }
    if (r.action === 'query_slash_commands') {
      this.send1({ type: 'slash_commands_result', toolSessionId: route.tsid, commands: [] });
      return;
    }
    if (r.action === 'permission_reply' || r.action === 'question_reply') {
      if (groupAvatar || !allowPhone) return;
      const gate = this.groupGate.evaluateCardReply({
        kind: route.kind,
        groupId: route.groupId || '',
        sender: r.sender,
        assistantAccount: route.assistantAccount || '',
        ownerFallback: route.kind === 'group' ? ownerFallback : (st.owner || ''),
      });
      if (!gate.allowed) {
        this.log('card-reply-denied', { kind: route.kind, reason: gate.reason });
        return;
      }
      const directKey = entryKey.startsWith('direct:') ? entryKey : 'direct:' + entryKey;
      const cardSessionKey = route.kind === 'group' ? 'group:' + (route.groupId || entryKey) : directKey;
      if (r.action === 'permission_reply') {
        void Promise.resolve(this.onPermissionReply?.({
          permissionId: r.permissionId,
          response: r.permissionResponse,
          sender: r.sender,
          entry: entryKey,
          kind: route.kind,
          groupId: route.groupId || '',
          sessionKey: cardSessionKey,
          role: gate.role,
          tsid: route.tsid,
          wsid: route.wsid,
        })).catch(e => console.warn('[welink-bot] permission_reply', e.message));
      } else {
        void Promise.resolve(this.onQuestionReply?.({
          questionId: r.questionId,
          answers: r.questionAnswers,
          sender: r.sender,
          entry: entryKey,
          kind: route.kind,
          groupId: route.groupId || '',
          sessionKey: cardSessionKey,
          role: gate.role,
          tsid: route.tsid,
          wsid: route.wsid,
        })).catch(e => console.warn('[welink-bot] question_reply', e.message));
      }
      return;
    }
    if (r.action !== 'chat') return;

    // 续帧省略了 imGroupId 但经持久化路由恢复为 group 时，补跑前导 @剥离与命令识别（仍先不扫富媒体）。
    const parsed = route.kind === 'group' && r.kind !== 'group'
      ? processInboundText(r.rawText, { isGroup: true, appName, parseRichMedia: false })
      : r;

    if (route.kind === 'group') {
      if (this.silentGroups) return;
      if (groupAvatar) {
        if (!persistRoute || !r.sender || r.deniedMention || !(parsed.mentionedBot || r.gatewayAtBot) || parsed.isCommand) return;
        const rich = G.extractAndFormatRichMedia(parsed.text);
        const text = rich.text.trim();
        if (!text || G.parseSlashCommand(text).isCommand) return;
        // 不把原始报文、附件地址、权限回执或可执行命令交给分身。
        void Promise.resolve(this.onAvatarChat?.({
          text, sender: r.sender, kind: 'group', groupId: route.groupId, entry: entryKey,
          messageId: r.businessMessageId || r.messageId, mentionedBot: true, gatewayAtBot: r.gatewayAtBot,
          route: { kind: 'group', groupId: route.groupId, tsid: route.tsid, wsid: route.wsid, assistantAccount: route.assistantAccount || '' },
          hasMedia: !!rich.attachments.length || !!G.extractFrameAttachments(m).length,
        })).catch(() => this.log('avatar-chat-failed'));
        return;
      }
      if (!allowPhone) return;
      const decision = this.groupGate.evaluateChat({
        groupId: route.groupId || '',
        sender: r.sender,
        assistantAccount: route.assistantAccount || '',
        mentionedBot: parsed.mentionedBot,
        gatewayAtBot: r.gatewayAtBot,
        isCommand: parsed.isCommand,
        command: parsed.command,
        ownerFallback,
        now: this.now(),
      });
      if (!decision.allowed) {
        this.log('group-denied', { reason: decision.reason, role: decision.role });
        if (decision.reason === 'group_disabled' && this.hasAvatarGroups?.()) return;
        if (!decision.silent && decision.replyText) this.reply(entryKey, decision.replyText, { isSystem: true });
        return;
      }
      // 仅在群闸门放行后执行线性富媒体单遍解析与格式化。
      const rich = G.extractAndFormatRichMedia(parsed.text);
      const finalText = rich.text;
      const cmd = G.parseSlashCommand(finalText);
      const nonText = !finalText.trim() && !rich.attachments.length;
      if (nonText) this.log('non-text-chat', { keys: payloadShape(m), kind: 'group' });
      const groupId = route.groupId || '';
      const sessionKey = 'group:' + (groupId || entryKey);
      const contextPrefix = G.buildContextPrefix({ kind: 'group', groupId, sender: r.sender, isCommand: cmd.isCommand });
      void Promise.resolve(this.onChat?.({
        text: finalText,
        rawText: parsed.rawText,
        sender: r.sender,
        entry: entryKey,
        route: { tsid: route.tsid, wsid: route.wsid, kind: 'group', groupId },
        messageId: r.messageId,
        businessMessageId: r.businessMessageId,
        kind: 'group',
        groupId,
        sessionKey,
        assistantAccount: route.assistantAccount || '',
        strippedMention: parsed.strippedMention,
        mentionedBot: parsed.mentionedBot || r.gatewayAtBot,
        mentions: parsed.mentions,
        isCommand: cmd.isCommand,
        command: cmd.command,
        commandArg: cmd.arg,
        role: decision.role,
        reportMode: decision.reportMode,
        attachments: rich.attachments,
        quoteCard: parsed.quoteCard,
        contextPrefix,
        ...(r.allowedSlashCommands ? { allowedSlashCommands: r.allowedSlashCommands } : {}),
        ...(nonText ? { nonText: true } : {}),
      })).catch(e => console.warn('[welink-bot] chat', e.message));
      return;
    }

    if (!allowPhone) return;
    // 私聊：保留受限的富媒体与结构化附件元数据（纯内存解析、零网络下载，上限 MAX_UM_BLOCKS）；
    // 实际下载严格延后到 phone.receive() 通过 meStrict() 实时确认本人之后，避免换号首条或旧版手动工号变体静默丢附件，
    // 同时保持非本人与群聊 100% 零下载。
    const rich = G.extractAndFormatRichMedia(parsed.text);
    const frameAttachments = G.extractFrameAttachments(m);
    const seenAtt = new Set(rich.attachments.map(a => a.link || a.cdnUrl || '').filter(Boolean));
    const mergedAttachments = [
      ...rich.attachments,
      ...frameAttachments.filter(a => {
        const key = a.link || a.cdnUrl || '';
        if (!key) return true;
        if (seenAtt.has(key)) return false;
        seenAtt.add(key);
        return true;
      }),
    ].slice(0, G.MAX_UM_BLOCKS);
    const finalText = rich.text;
    const plainText = typeof rich.plainText === 'string' ? rich.plainText : finalText;
    const cmd = G.parseSlashCommand(finalText);
    const nonText = !finalText.trim();
    if (nonText) this.log('non-text-chat', { keys: payloadShape(m) });
    if (mergedAttachments.length) this.log('inbound-media', { kind: 'direct', attachments: mergedAttachments.length });
    const sessionKey = entryKey.startsWith('direct:') ? entryKey : 'direct:' + entryKey;
    const contextPrefix = G.buildContextPrefix({ kind: 'direct', sender: r.sender, isCommand: cmd.isCommand });
    void Promise.resolve(this.onChat?.({
      text: finalText,
      plainText,
      rawText: parsed.rawText,
      sender: r.sender,
      entry: entryKey,
      route: { tsid: route.tsid, wsid: route.wsid, kind: 'direct' },
      messageId: r.messageId,
      businessMessageId: r.businessMessageId,
      kind: 'direct',
      groupId: '',
      sessionKey,
      assistantAccount: route.assistantAccount || '',
      isCommand: cmd.isCommand,
      command: cmd.command,
      commandArg: cmd.arg,
      reportMode: 'all',
      attachments: mergedAttachments,
      quoteCard: parsed.quoteCard,
      contextPrefix,
      ...(r.allowedSlashCommands ? { allowedSlashCommands: r.allowedSlashCommands } : {}),
      ...(nonText ? { nonText: true } : {}),
    })).catch(e => console.warn('[welink-bot] chat', e.message));
  }

  resolveOutboundRoute(entry) {
    const st = this.state();
    if (entry && typeof entry === 'object' && entry.tsid) {
      return { key: entry.tsid, route: entry };
    }
    if (typeof entry === 'string' && entry) {
      return { key: entry, route: st.routes[entry] || null };
    }
    // 无 entry 的主动推送（reply(null, ...)）只允许取本人 1v1 私聊 st.last，绝不读取群路由！
    const lastKey = st.last;
    if (!lastKey || isGroupEntryKey(lastKey, st.routes)) {
      return { key: '', route: null };
    }
    return { key: lastKey, route: st.routes[lastKey] || null };
  }

  reportModeFor(entry) {
    const { key, route } = this.resolveOutboundRoute(entry);
    if (route && route.kind === 'group') {
      const gid = route.groupId || G.normalizeGroupId(key.startsWith('group:') ? key.slice(6) : key);
      return this.groupGate.effectivePolicy(gid).reportMode;
    }
    return 'all';
  }

  // 发到某个对话；不传 entry 就发到最近一次私聊（主动提醒用，严禁落到群）。
  // entry 也可以直接传当时记下的路由（{tsid, wsid, kind}）：同一对话里网关换了会话编号时，回答仍回到提问那一轮。
  // 群聊普通回复可通过 opts.quoteMessageId 引用触发消息（/ 命令、系统/心跳通知不携带）。
  reply(entry, text, opts = {}) {
    const { route } = this.resolveOutboundRoute(entry);
    if (this.phase !== 'ready' || !route) return false;
    if (route.kind !== 'group' && this.maySendDirect?.(entry) === false) return false;
    const mid = (opts && opts.messageId) || randomUUID();
    const qid = opts && opts.quoteMessageId && !opts.isCommand && !opts.isSystem && (route.kind === 'group' || opts.forceQuote)
      ? String(opts.quoteMessageId)
      : '';
    const env = event => ({ type: 'tool_event', toolSessionId: route.tsid, ...(route.wsid ? { welinkSessionId: route.wsid } : {}), event });
    const markdown = !!(opts.markdown && !opts.isSystem && !opts.isCommand && hasMarkdown(text));
    const props = {
      messageId: mid,
      partId: 'prt_' + mid.replace(/-/g, ''),
      content: require('../brief-detail-split').stripDetailMarkers(String(text)),
      ...(qid || markdown ? { extParameters: { businessExtParam: {
        ...(qid ? { quoteMessageId: qid } : {}), ...(markdown ? { messageType: 'MARKDOWN_MSG' } : {}),
      } } } : {}),
    };
    const ok = this.send1(env({ protocol: 'cloud', type: 'text.done', properties: props }));
    if (!opts || !opts.keepStepOpen) {
      this.send1(env({ protocol: 'cloud', type: 'step.done', properties: { messageId: mid, reason: 'completed' } }));
    }
    return ok;
  }

  sendDelta(entry, delta, opts = {}) {
    const { route } = this.resolveOutboundRoute(entry);
    if (this.phase !== 'ready' || !route) return false;
    const mid = (opts && opts.messageId) || randomUUID();
    const partId = (opts && opts.partId) || ('prt_' + mid.replace(/-/g, ''));
    return this.send1({
      type: 'tool_event',
      toolSessionId: route.tsid,
      ...(route.wsid ? { welinkSessionId: route.wsid } : {}),
      event: { protocol: 'cloud', type: 'text.delta', properties: { messageId: mid, partId, delta: String(delta) } },
    });
  }

  // 回合级汇报控制（支持 all / final / tool 三模式，按对话独立缓冲，防止群聊过程流式刷屏）。
  turnKey(entry) {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object' && entry.tsid) return 'tsid:' + entry.tsid;
    return this.state().last || '_default';
  }
  beginTurn(entry, opts = {}) {
    const key = this.turnKey(entry);
    const mode = opts.reportMode ? G.normalizeReportMode(opts.reportMode, 'final') : this.reportModeFor(entry);
    const rec = { mode, quoteMessageId: String(opts.quoteMessageId || ''), lastText: '', sentAny: false };
    this.turnBuffers.set(key, rec);
    return rec;
  }
  emitTurnText(entry, text, opts = {}) {
    const key = this.turnKey(entry);
    const buf = this.turnBuffers.get(key) || this.beginTurn(entry, opts);
    const mode = opts.reportMode ? G.normalizeReportMode(opts.reportMode, buf.mode) : buf.mode;
    if (opts.bypassReportMode || mode === 'all') {
      buf.sentAny = true;
      return this.reply(entry, text, { ...opts, quoteMessageId: opts.quoteMessageId ?? buf.quoteMessageId });
    }
    buf.lastText = String(text ?? '');
    return true;
  }
  finishTurn(entry, opts = {}) {
    const key = this.turnKey(entry);
    const buf = this.turnBuffers.get(key);
    this.turnBuffers.delete(key);
    if (!buf) return false;
    const mode = opts.reportMode ? G.normalizeReportMode(opts.reportMode, buf.mode) : buf.mode;
    const finalText = opts.finalText !== undefined ? String(opts.finalText) : buf.lastText;
    if (mode === 'final' && finalText.trim()) {
      return this.reply(entry, finalText, { ...opts, quoteMessageId: opts.quoteMessageId ?? buf.quoteMessageId });
    }
    return false;
  }

  status() {
    const st = this.state();
    const ga = this.groupAccessConfig();
    return {
      hasCred: this.hasCred(),
      name: st.name,
      createdAt: st.createdAt,
      phase: this.phase,
      readyAt: st.readyAt,
      lastError: st.lastError,
      ...(st.lastError && this.hasAvatarGroups?.() ? { avatarNeedsReconnect: true } : {}),
      talked: !!st.last && !isGroupEntryKey(st.last, st.routes),
      register: this.regInfo(),
      groupAccess: { enabled: ga.enabled, enabledGroupsCount: ga.enabledGroups.length, reportMode: ga.reportMode },
    };
  }
}

// 二维码图（data URL），给设置页显示，手机 WeLink 扫一扫用。
function qrImage(text) {
  if (!text) return '';
  const qr = require('../vendor/qrcode-generator')(0, 'M');
  qr.addData(String(text)); qr.make();
  return qr.createDataURL(5, 4);
}

module.exports = {
  CRYPTO_MISS_LIMIT,
  CRYPTO_MISS_ERROR,
  WelinkBot,
  qrImage,
  parseInbound,
  authProtocol,
  apiHost,
  CHANNEL,
  safeLogDetail,
  reasonKind,
  errorKind,
  isGroupEntryKey,
  BACKOFF_MIN_MS,
  BACKOFF_MAX_MS,
  STUCK_MS,
  RX_IDLE_MS,
  SILENT_RX_IDLE_MS,
  PONG_MISS_LIMIT,
  SILENT_PROBE_COUNT,
  DEFAULT_JITTER_RATIO,
  ROUTE_CAP,
  DIRECT_ROUTE_CAP,
  ...G,
};
