'use strict';
// 手机 WeLink 对话（2026-10-18 用户定）：手机上永远只和公司「助理」说话，助理用 hub-tools.js 的工具去管其他会话。
//   收：每 6 秒查一次这个群的新消息，与其他 Hub 请求共用队列，避免叠加请求触发限流。
//   发：Hub 只往这个群发文字（welink.js 的 sendAllowed 只放行选定的群号）；助理会话本身仍然只读、不发消息。
//   防误触发（借鉴同事的 WeRemoteControl）：只认本人账号发的；Hub 自己发的都带「【助理】」开头并记下，不当成指令；
//     同一条只处理一次；超过 120 秒的旧消息不执行（Hub 重启时不补跑积压）；每分钟最多 20 条。
//   推送：助理发过话、新建的会话（或让它盯的）答完或卡住时推到群里；其他会话卡住时也推，但电脑前 5 分钟内有人操作就不推。
// 2026-11-27 可选「WeLink 私聊助理（beta）」（welink-bot.js）：用户主动点「绑定到 WeLink」扫码后才启用，手机上私聊这个助手即可，不用建群；
//   没绑定的用户一切照旧（专用群方式、设置内容、网络请求都和以前一样）。网关主动推消息过来，不用轮询。
// 2026-11-27 回落：选了私聊助理但它离线超过 2 分钟、且以前配过专用群时，临时改回群轮询（60 秒一次）；私聊助理一恢复就停。
//   切换时往群里推一行；回落期间群里问的只回群里，私聊里问的仍只回私聊（不互相串）。
const crypto = require('node:crypto');
const welink = require('./welink');
const welinkAccount = require('./welink-account');
const D = require('./data');
const Identity = require('./identity');
const welinkMedia = require('./welink-media');
const sendMedia = require('./welink-send-media');
const { extractAndFormatRichMedia, richMediaPlaceholder, extractCreatorAccountFromAssistant, matchesBotBinding, matchesBotGroupOwner } = require('./welink-bot-group');
const { FALLBACK_POLL_MS, OFFLINE_TEXT, RECOVERED_TEXT, quietGapMs } = require('../welink-native/fallback');
const BOT_DOWN_MS = 2 * 60000, BOT_QUEUE_MAX = 20, BOT_QUEUE_TTL_MS = 2 * 3600000, SESSION_LIST_TTL_MS = 30 * 60000;

const PREFIX = '【助理】';
const DEFAULT_PHONE = Object.freeze({ enabled: false, groupId: '', groupName: '', pushWatched: true, pushStuck: true, since: 0, extraIds: Object.freeze([]) });
const POLL_MS = 6000, WATCH_TICK_MS = 10000;
const POLL_INTERVAL_MIN_SEC = 6, POLL_INTERVAL_MAX_SEC = 300;
const PHONE_RATE_BACKOFF_MS = Object.freeze([60000, 120000, 240000, 300000]);
function normalizePollIntervalSec(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(POLL_INTERVAL_MIN_SEC, Math.min(POLL_INTERVAL_MAX_SEC, Math.round(n)));
}
const { LOST_TEXT } = require('./welink-cooldown');
const { signedQueryOk, rateLimited } = require('./welink-gate');
const LOST_KEEP_MS = 12 * 3600000; // 登录失效、限流、断网期间收发的消息，恢复后最多补这么久以内的
const RESEND_MAX = 5; // 同一条最多补发几次
// 明确没发出去的：限流，或连服务器都没连上。超时等说不准的不重发（可能已经到了），只提醒一句。
const NOT_CONNECTED = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|no such host|connection refused|network is unreachable/i;
const surelyNotSent = error => error?.code === 'WELINK_RATE_LIMITED' || error?.limited || NOT_CONNECTED.test(`${error?.code || ''} ${error?.message || ''}`);
const FRESH_MS = 120000, RATE_PER_MIN = 20, CHUNK = 1500, ACK_MS = 20000, AT_DESK_S = 300, WATCH_TTL_MS = 24 * 3600000;
const PHONE_NOTE = '（这句是我在手机 WeLink 上发的，你的回答会由 Hub 发回我手机：先说结论，尽量 300 字以内，不用表格。）';
// 手机页「回答风格：完整」（2026-11-27，默认仍是简洁）：不限字数，只要求手机上好读。
const PHONE_NOTE_FULL = '（这句是我在手机 WeLink 上发的，你的回答会由 Hub 发回我手机：先说结论，再把理由和细节完整讲清楚，分段写，不用表格。）';
const { CODE: OWNER_CHANGED } = require('./welink-owner-guard');
const NON_TEXT_HINT = '现在只看得懂文字消息，图片和文件请在电脑上处理。';
// 手机上的斜杠命令（借鉴 CodeAgent /welink）：没识别的斜杠开头的话照常当问题交给助理。
const COMMANDS_HELP = ['可用命令：', '/new 开始新话题（不再带前面的对话）', '/model 看助理用的模型，/model 2 改用第 2 个', '/dir 看工作目录', '/session 列出 Hub 里的会话，/session 2 接着做XX 把话交给第 2 个会话', '/ok、/no 确认或拒绝助理要执行的动作', '/help 看这份说明'].join('\n');
// 群聊受控指令边界：严禁暴露主人本机会话清单、工作目录、模型切换或替主人拍板。
const GROUP_COMMANDS_HELP = ['群聊可用命令：', '/new（或 /clear）重置本群对话上下文（仅管理员，不影响私聊）', '/help 查看群聊可用命令'].join('\n');
const GROUP_PRIVATE_CMD_DENIED = '该指令仅支持在私聊中使用。';
const GROUP_PRIVATE_COMMANDS = new Set(['session', 'sessions', 'ok', 'no', 'model', 'dir']);
// 判了没答上、后台稍后答完补发回 WeLink 时的开头（#2602）：中英各一句，说明这是迟到的答复。
const LATE_REPLY_HEAD = '【迟到的答复 Late reply】前面报了没答上，后台稍后答完了。(The earlier attempt timed out; here is the answer.)';
const WELCOME = '手机对话已接通。在这个群里直接跟我说话就行，例如「现在有哪些会话在跑？」「让某某会话接着做，做完告诉我」。会话做完或卡住时我也会在这里提醒你。';

function normalizeExtraIds(value) {
  const entries = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,，\r\n]+/) : [];
  return [...new Set(entries.filter(x => typeof x === 'string').map(x => x.trim()).filter(Boolean))];
}
const EMPLOYEE_ID = /^[a-zA-Z]?([0-9]{8})$/;
const WELINK_EMP_ID = /^[a-zA-Z]{0,3}[0-9]{5,10}$/;
const AUTH_STRICT_DENY = new Set(['signed-out', 'account-mismatch', 'needs-scan', 'missing']);
// 群里另一个账号的形态：employee = 工号形态（含外包、合作方 wx/lwx 等前缀，以及带分隔符或后缀的写法），一律不许确认为助手；
// unsure = 看不出是机器人（可能是拼音账号的真人），确认前多提醒一句；bot = 账号里带机器人字样。
function assistantAccountKind(account) {
  const s = String(account || '').trim().normalize('NFKC');
  // 只要含一段 4–12 位数字就按工号形态拒（前缀、分隔符、后缀写法太多，宁可错拒）；更长的数字串是系统编号，按拿不准提醒。
  if (!s || /(?<!\d)\d{4,12}(?!\d)/.test(s)) return 'employee';
  return /bot|robot|assistant|xiaowei/i.test(s) && !/\d{5,}/.test(s) ? 'bot' : 'unsure';
}
const AUTH_STRICT_CHECK_TIMEOUT_MS = 15000;
const AUTH_STRICT_FORCE_COOLDOWN_MS = 10000;
const CONFIRM_REPLAY_TTL_MS = 60000;
function validateExtraIds(value) {
  if (value != null && typeof value !== 'string' && !Array.isArray(value) || Array.isArray(value) && value.some(x => typeof x !== 'string'))
    throw new Error('额外账号请填写 8 位数字工号，不要带字母；多个工号用换行或逗号分隔');
  const ids = normalizeExtraIds(value);
  if (ids.length > 5) throw new Error('额外账号最多填写 5 个');
  const invalid = ids.filter(id => !/^[0-9]{8}$/.test(id));
  if (invalid.length) throw new Error(`额外账号格式不正确：${invalid.map(id => `「${id.slice(0, 40)}」`).join('、')}。请只填写 8 位数字工号，不要带字母，前导零要保留`);
  return ids;
}
function sameOwnId(a, b) {
  const x = String(a ?? '').trim();
  const y = String(b ?? '').trim();
  if (!x || !y) return false;
  if (x === y) return true;
  // 复用仓库统一的 welink-account.same（P1-7）：放行规范工号/合作方工号大小写与单前缀等价
  // （00123456 ↔ z00123456、Z00123456 ↔ z00123456、wx1234567 ↔ lwx1234567）；
  // 严禁不同单字母前缀（a00123456 vs b00123456）、外包冒充正式工号（wx00123456 vs 00123456）
  // 以及旧非工号字符串的大小写放宽。
  return WELINK_EMP_ID.test(x) && WELINK_EMP_ID.test(y) && welinkAccount.same(x, y);
}
function isVerifiedOnlineAuth(auth) {
  return Boolean(auth && auth.state === 'online' && auth.login?.ok === true && auth.login.unverified !== true && auth.login.uid);
}
// 手机收消息和群成员展示共用；别名只用于匹配，不改登录身份。
function isOwnAccount(account, uid, extraIds = [], { desktopAccount = '' } = {}) {
  const sender = String(account ?? '').trim();
  if (!sender) return false;
  const automatic = String(uid ?? '').trim();
  const desktop = String(desktopAccount ?? '').trim();
  if (automatic && sameOwnId(sender, automatic)) {
    // 桌面端账号已知时同时受桌面端约束：避免纯数字 CLI UID（00123456）在桌面端 z00123456 与私聊 m00123456 之间搭桥，
    // 以及合作方 wx1234567 在桌面端 lwx1234567 与私聊 zwx1234567 之间跨前缀串联。
    if (!desktop || (sameOwnId(automatic, desktop) && sameOwnId(sender, desktop))) return true;
  }
  const ids = normalizeExtraIds(extraIds);
  if (ids.includes(sender)) return true; // 兼容此前已保存的精确账号写法，不放宽旧版非 8 位手动列表契约。
  const digits = EMPLOYEE_ID.exec(sender)?.[1];
  // 手动授权列表中的 8 位工号仍兼容同数字单字母变体；自动登录账号本身严格按 welink-account.same + 桌面端约束校验。
  return !!digits && ids.some(id => EMPLOYEE_ID.exec(id)?.[1] === digits);
}

const short = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
// 截短但保留换行（推到手机的会话回答要分段好读）。
const clip = (s, n) => { s = String(s ?? '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
const digest = t => crypto.createHash('sha256').update(String(t || '').replace(/\s+/g, '')).digest('hex').slice(0, 16);
// 手机上看 Markdown 符号很乱：去掉加粗、标题井号、代码围栏，保留换行和列表。
function plain(md) {
  return String(md || '').replace(/\r/g, '').replace(/^```[^\n]*\n?/gm, '').replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/__([^_\n]+)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '').replace(/`([^`\n]+)`/g, '$1').replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, '$1（$2）').replace(/\n{3,}/g, '\n\n').trim();
}
// 长回答按段落切成几条（单条上限没实测过，按 1500 字保守切）。
function chunks(text, max = CHUNK) {
  const out = []; let cur = '';
  for (const para of String(text || '').split(/\n/)) {
    let p = para;
    while (p.length > max) { if (cur) { out.push(cur); cur = ''; } out.push(p.slice(0, max)); p = p.slice(max); }
    if ((cur ? cur.length + 1 : 0) + p.length > max) { out.push(cur); cur = p; } else cur = cur ? cur + '\n' + p : p;
  }
  if (cur.trim()) out.push(cur);
  return out.filter(x => x.trim());
}

class PhoneChannel {
  constructor(assistant, deps = {}) {
    this.a = assistant; this.deps = deps; this.now = assistant.now;
    this.timers = []; this.polling = false; this.watching = false; this.outbox = Promise.resolve(); this.backoffUntil = 0;
    this.lateRoutes = new Map(); // 没答上、还在等后台迟到回答的手机提问：记下原回复路径，补回时按它补发一次（#2602，只在内存）
    // 2026-11-20 运行时风暴排查：每 6 秒起一次 welink-cli，开着手机对话就是每小时约 600 次。群里安静久了放慢：
    // 10 分钟没有新消息（谁发的都算）、Hub 也没往群里发，改 15 秒一查；30 分钟改 30 秒；一有新消息或 Hub 发了话立刻回到 6 秒。
    this.lastTalkAt = this.now(); this.lastPollStartAt = 0;
    this.botDownSince = 0; this.fallingBack = false;
    this.inFlightBotSeen = new Set();
    this.mediaSending = 0; this.mediaQuietUntil = 0; // 正在往手机群回传附件 / 回执没给编号时的短暂静默：轮询别把自己发的图当成本人发来的
    this.transientConfirmBindings = new Map(); // messageId -> { actionId, at }，防止 /ok /no 因瞬态延迟重放误确认后续动作
  }
  desktopAccountFor(cliUid = '') {
    try {
      const info = typeof this.a.welinkAccounts === 'function' ? this.a.welinkAccounts(cliUid) : null;
      const acc = info?.client?.account || info?.client || '';
      if (acc) return String(acc).trim();
    } catch { /* 读取桌面端失败时回退单源 CLI 校验 */ }
    const st = this.a.auth?.status?.();
    const fromAuth = st?.desktopAccount || st?.login?.clientAccount || st?.renewCause?.client || '';
    return String(fromAuth || '').trim();
  }
  currentPhonePendingActionId() {
    const pending = this.a.pendingActions;
    if (!pending || typeof pending.entries !== 'function') return '';
    const phoneChats = new Set((this.a.chat?.() || []).filter(c => c.via === 'phone').map(c => c.id));
    const last = [...pending.entries()].reverse().find(([, v]) => phoneChats.has(v.chatId));
    return last ? String(last[0]) : '';
  }
  settings() { return { ...DEFAULT_PHONE, ...(this.a.settings().phone || {}) }; }
  // 额外属于本人的账号只算给保存时的那个账号（审查 r3 P1-1；P1-7 R3 增加桌面端约束防纯数字 CLI 串联旧属主）：
  // 共享电脑换号后，前一个人加的号不能再从手机上替现在的人下指令。
  ownIds(me, desktopAccount = '') {
    const p = this.settings();
    const desktop = String(desktopAccount || '').trim();
    const savedOwner = String(p.extraIdsOwner || '').trim();
    if (desktop && savedOwner && !sameOwnId(savedOwner, desktop)) return [];
    return D.ownExtraIds({ phone: p }, me || String.fromCharCode(0));
  }
  // 手机提问附带的说明：默认简洁；用户在手机页选了「完整」才放开字数。
  askNote(p = this.settings()) { return p.style === 'full' ? PHONE_NOTE_FULL : PHONE_NOTE; }
  // 接通方式：只有用户自己绑定并选了私聊助理（transport 存成 'bot'）才走私聊；其余一律是原来的专用群方式。
  transport(p = this.settings()) { return p.transport === 'bot' ? 'bot' : 'group'; }
  viaBot(p = this.settings()) { return this.transport(p) === 'bot'; }
  active() { const p = this.settings(); return !!(p.enabled && (this.viaBot(p) ? this.a.bot?.hasCred() : p.groupId)); }
  // 收问时的接通方式与群号（#2602）：迟到答复补发前核对还是同一套，关了或换了群就不发。
  bindKey(p = this.settings()) { return p.enabled ? (this.viaBot(p) ? 'bot' : 'group|' + (p.groupId || '')) : ''; }
  origin(p = this.settings(), me = '') { return { bind: this.bindKey(p), ...(me ? { me } : {}) }; } // me：收问时核对过发件人的那个账号，回答只用它发
  // 连接可以由群分身维持。私聊授权必须独立检查，不能凭连接在线、旧登录缓存或最近的会话来推定。
  botOwner() {
    const auth = this.a.auth?.status?.();
    if (auth) return isVerifiedOnlineAuth(auth) ? String(auth.login.uid) : '';
    const login = this.a.snapshot?.()?.login;
    return login?.ok && !login.unverified ? String(login.uid || '') : '';
  }
  matchesBotOwner(uid, bs = this.a.bot?.state?.() || {}) {
    return matchesBotGroupOwner(uid, bs);
  }
  // 1v1 私聊入站归属校验：新版已绑定归属（boundOwner）或路由含他人助手创建者时严拒换号接管；
  // 旧版未记录 boundOwner（仅有历史缓存 owner）且无他人创建者证据时，允许经 meStrict+isOwnAccount 实时核实的当前登录本人首条私聊。
  canReceiveDirectBot(uid, bs = this.a.bot?.state?.() || {}) {
    return matchesBotBinding(uid, bs);
  }
  isBotGroupEntry(entry, bs) {
    if (typeof entry === 'string') return entry.startsWith('group:') || bs.routes?.[entry]?.kind === 'group';
    return entry?.kind === 'group' || !!entry?.groupId;
  }
  botOrigin(entry, uid = this.botOwner()) {
    if (!entry) return {};
    return { entry, botBinding: this.a.bot?.state?.()?.bindingId || '', botOwner: uid };
  }
  canReplyBot(expected, entry) {
    if (!this.viaBot() || !this.active()) return false;
    const uid = this.botOwner(), bs = this.a.bot?.state?.() || {};
    if (!uid || (expected && !welinkAccount.same(uid, expected))) return false;
    const group = this.isBotGroupEntry(entry, bs);
    if (this.a.bot?.allowPhone?.(group ? 'group' : 'direct') === false) return false;
    if (group) return this.matchesBotOwner(uid, bs);
    if (!this.canReceiveDirectBot(uid, bs) || (bs.owner && !welinkAccount.same(bs.owner, uid))) return false;
    // 旧绑定以第一次通过身份核实的私聊为准。未验证过的会话不能接收主动推送。
    return !!entry || !!(bs.last && bs.owner && welinkAccount.same(bs.owner, uid));
  }
  // 登录续期不等于换号。只允许已核实过的同一人、同一私聊在本机暂存，不凭缓存授权发送。
  deferredDirectOwner(expected, entry) {
    const auth = this.a.auth?.status?.();
    if (!(['renewing', 'checking'].includes(auth?.state) || (auth?.state === 'online' && auth.login?.unverified))) return '';
    const bs = this.a.bot?.state?.() || {};
    if (!this.active() || !this.viaBot() || this.isBotGroupEntry(entry, bs) || this.a.bot?.allowPhone?.('direct') === false) return '';
    const uid = expected || bs.owner;
    if (!uid || !this.canReceiveDirectBot(uid, bs) || !bs.owner || !welinkAccount.same(bs.owner, uid) ||
        (auth.login?.uid && !welinkAccount.same(auth.login.uid, uid)) || (!entry && !bs.last)) return '';
    return uid;
  }
  peekChannel(p = this.settings()) {
    if (!this.active()) return 'off';
    if (!this.viaBot(p)) return 'group';
    // 私聊助理此刻已经连上，就算巡检还没来得及切回，也按私聊算（不再执行群里的话、提醒不再发群）。
    return p.botFallback !== false && this.fallingBack && p.groupId && this.a.bot?.status?.().phase !== 'ready' ? 'group-fallback' : 'bot';
  }
  // 巡检（poll 每 6 秒调一次）：更新「私聊助理从什么时候起不在线」，满 2 分钟切入回落、恢复切回；切换时往群里推一行，
  // 恢复时补发排队的私聊消息。有写盘和推群，所以只在巡检里调，状态页用 peekChannel。
  channel(p = this.settings()) {
    if (!this.active()) { this.botDownSince = 0; this.fallingBack = false; return 'off'; }
    if (!this.viaBot(p)) { this.fallingBack = false; return 'group'; }
    const ready = this.a.bot?.status?.().phase === 'ready';
    if (ready) this.botDownSince = 0; else if (!this.botDownSince) this.botDownSince = this.now();
    const fallback = p.botFallback !== false && !!p.groupId && !ready && this.now() - this.botDownSince >= BOT_DOWN_MS;
    if (fallback !== this.fallingBack) {
      this.fallingBack = fallback;
      // 切入回落：从「现在」起收，只执行这之后发到群里的话（离线前和私聊期间群里的旧消息不补执行）。
      if (fallback) { this.fallbackSince = this.now(); this.save({ cursor: '', cursorGroup: '' }); }
      if (p.botFallback !== false && p.groupId) void this.send(fallback ? OFFLINE_TEXT : RECOVERED_TEXT, 'info', p.groupId);
    }
    if (ready && (this.state().botQueue || []).length) this.flushBotQueue();
    return fallback ? 'group-fallback' : 'bot';
  }
  // 私聊助理离线时没发出去的消息：排队等它恢复再发。
  // 丢弃策略：最多留 20 条、超过 2 小时的不再发（过时的回答和提醒发出去反而误导），丢掉的在往来里记一行。
  queueBot(body, kind, entry, opts = null, botOwner = this.botOwner()) {
    const now = this.now();
    const bindingId = this.a.bot?.state?.()?.bindingId;
    this.update(cur => ({ botQueue: [...(cur.botQueue || []), { body, kind, entry: entry || null, botOwner, ...(bindingId ? { bindingId } : {}), ...(opts && Object.keys(opts).length ? { opts } : {}), at: now }].slice(-BOT_QUEUE_MAX) }));
  }
  flushBotQueue() {
    const now = this.now(), all = this.state().botQueue || [];
    if (!this.botOwner()) return;
    this.save({ botQueue: [] });
    const bindingId = this.a.bot?.state?.()?.bindingId;
    const fresh = all.filter(x => now - x.at <= BOT_QUEUE_TTL_MS && (x.bindingId || '') === (bindingId || '') &&
      this.canReplyBot(x.botOwner || this.a.bot?.state?.()?.owner, x.entry));
    if (all.length > fresh.length) this.note('out', `私聊助理离线期间有 ${all.length - fresh.length} 条超过 2 小时或已换绑定，没再发`, 'stale');
    for (const x of fresh) void this.sendBot(x.body, x.kind, x.entry, x.opts || {}, x.botOwner || '');
  }
  state() { return { cursor: '', cursorGroup: '', me: '', meAt: 0, sent: [], seen: [], inbound: [], log: [], watches: {}, stuck: {}, pending: {}, lastPollAt: null, lastOkAt: null, lastError: '', groupCheck: null, ...this.a.read('phone.json', {}) }; }
  save(patch) { const s = { ...this.state(), ...patch }; this.a.write('phone.json', s); return s; }
  // 读、改、存一气呵成（中间没有 await）：收消息、盯会话、助理工具三处都会改这份状态，不能拿旧副本覆盖别人的改动。
  update(fn) { return this.save(fn(this.state())); }
  note(dir, text, kind = '') {
    const st = this.state();
    this.save({ log: [{ at: this.now(), dir, kind, text: short(text, 300) }, ...st.log].slice(0, 40) });
    this.a.changed();
  }

  start() { this.started = true; this.sync(); }
  close() { this.started = false; clearInterval(this.pollTimer); clearInterval(this.watchTimer); this.pollTimer = this.watchTimer = null; this.timers = []; }
  // 包1#F：两个定时器有活才建、空了就停（原来没开手机对话也常驻 6 秒、10 秒两个空转定时器）。
  //   收消息巡检（6 秒）：手机对话开着才要；盯会话与回执（10 秒）：手机对话开着、或有盯着的会话时才要。
  //   手机设置变了、盯上新会话、每轮盯会话结束、助理每分钟 tick 都会调一次。
  sync() {
    if (this.deps.noTimer || !this.started) return;
    // 和 watchTick 的入口同一口径（复审#3）：手机对话没开时只看有没有盯着的会话；待回执只在手机对话开着时有用，
    // 没开时留下的由答完时的 settle 或下次开启后的盯会话按 30 分钟超时清掉，不为它空转。
    const active = this.active(), st = active ? null : this.state();
    const watchNeeded = active || Object.keys(st.watches || {}).length > 0;
    if (active && !this.pollTimer) this.pollTimer = setInterval(() => { void this.poll().catch(() => {}); }, POLL_MS);
    else if (!active && this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; this.wasActive = false; this.channel(); }
    if (watchNeeded && !this.watchTimer) this.watchTimer = setInterval(() => { void this.watchTick().catch(e => console.warn('[company-phone] watch', e.message)).finally(() => this.sync()); }, WATCH_TICK_MS);
    else if (!watchNeeded && this.watchTimer) { clearInterval(this.watchTimer); this.watchTimer = null; }
    this.timers = [this.pollTimer, this.watchTimer].filter(Boolean);
  }

  // 私聊身份更严（审查复核 #5；P1-7 R2 收敛）：
  //   1) 硬拒状态（signed-out / account-mismatch / needs-scan / missing）永远优先拒收；
  //   2) 登录守护存在在途核对（checking / renewing / pending）时必须先等核对结束再判断，避免旧 online 抢跑；
  //   3) 仅认已验证在线（state === 'online' && login.ok === true && login.unverified !== true && login.uid），
  //      绝不凭残留 refreshable 标记或 10 分钟 unverified 历史兜底放行；
  //   4) 可续期 / 冷启动未首查 / unverified 时允许触发带冷却与超时的实时复核，陌生人不再消耗强制复核次数。
  async meStrict({ mayForce = true } = {}) {
    const fail = (message, transient = false) => {
      const err = new Error(message);
      err.transient = transient;
      return err;
    };
    if (this.a.auth) {
      const auth = this.a.auth.status?.();
      if (!auth || AUTH_STRICT_DENY.has(auth.state)) {
        throw fail('WeLink 命令行没有确认在线，私聊暂停', false);
      }
      const inFlight = auth.state === 'checking' || auth.state === 'renewing' || Boolean(this.a.auth.pending);
      const refreshable = auth.login?.refreshable === true || auth.login?.reason === 'refreshable';
      const unverified = auth.login?.unverified === true;
      if (!inFlight && isVerifiedOnlineAuth(auth)) return auth.login.uid;
      if (!inFlight && auth.state === 'expired' && !refreshable) {
        throw fail('WeLink 命令行没有确认在线，私聊暂停', false);
      }
      const coldUnknown = auth.state === 'unknown' && !auth.lastCheckAt;
      const needsVerify = inFlight || refreshable || coldUnknown || unverified;
      const hasCheck = (inFlight && this.a.auth.pending) || typeof this.a.auth.check === 'function';
      if (needsVerify && hasCheck) {
        const now = this.now();
        const canForce = mayForce && (!this._lastStrictCheckAt || (now - this._lastStrictCheckAt >= AUTH_STRICT_FORCE_COOLDOWN_MS));
        const shouldCall = inFlight || canForce;
        if (!shouldCall) {
          throw fail('WeLink 登录复核冷却中，私聊暂停', Boolean(mayForce));
        }
        if (!inFlight) this._lastStrictCheckAt = now;
        const timeoutMs = Number(this.deps.strictCheckTimeoutMs) > 0 ? Number(this.deps.strictCheckTimeoutMs) : AUTH_STRICT_CHECK_TIMEOUT_MS;
        let timer = null;
        try {
          const pendingPromise = inFlight && this.a.auth.pending
            ? Promise.resolve(this.a.auth.pending)
            : Promise.resolve(this.a.auth.check({ force: !inFlight, refresh: false }));
          const checked = await Promise.race([
            pendingPromise,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(fail('WeLink 登录复核超时，私聊暂停', true)), timeoutMs);
              timer.unref?.();
            }),
          ]);
          const latest = this.a.auth.status?.();
          if (latest && (AUTH_STRICT_DENY.has(latest.state) || latest.login?.unverified === true
              || (latest.state === 'expired' && latest.login?.refreshable !== true))) {
            throw fail('WeLink 命令行没有确认在线，私聊暂停', latest.login?.unverified === true);
          }
          const next = (latest && latest !== auth) ? latest : (checked || latest);
          if (isVerifiedOnlineAuth(next) && !this.a.auth.pending) return next.login.uid;
          if (next && (AUTH_STRICT_DENY.has(next.state) || (next.state === 'expired' && next.login?.refreshable !== true))) {
            throw fail('WeLink 命令行没有确认在线，私聊暂停', false);
          }
          throw fail('WeLink 登录复核未确认在线，私聊暂停', true);
        } catch (err) {
          if (err && typeof err.transient === 'boolean') throw err;
          throw fail(err?.message || 'WeLink 登录复核失败，私聊暂停', true);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      const isTransient = auth.state === 'unknown' || auth.state === 'checking' || auth.state === 'renewing' || unverified || refreshable;
      throw fail('WeLink 命令行没有确认在线，私聊暂停', isTransient);
    }
    const snap = this.a.snapshot();
    if (snap?.login?.ok === true && snap.login.unverified !== true && snap?.login?.uid) return snap.login.uid;
    throw fail('WeLink 没登录', false);
  }
  // 本人账号：取数时 auth status 读到的 UID；群里只有它发的消息才交给助理。
  async me() {
    // R32 换过工号：命令行还登着旧账号时不认旧账号（缓存的也不认），等本人在助理页重新登录。
    const auth = this.a.auth?.status?.();
    if (auth?.state === 'signed-out') throw Object.assign(new Error('已退出 WeLink 登录，手机对话暂停；重新登录后自动恢复'), { noCatchUp: true });
    if (auth?.state === 'account-mismatch') throw Object.assign(new Error('WeLink 命令行还登着旧账号，手机对话暂停；在助理页点「重新登录」后自动恢复'), { noCatchUp: true });
    // 刚重新登录：登录守护里已是新账号，快照和 1 小时缓存可能还是旧的，以守护为准（审查 #6）。
    if (auth?.state === 'online' && auth.login?.ok && auth.login.uid) {
      if (this.state().me !== auth.login.uid) this.save({ me: auth.login.uid, meAt: this.now() });
      return auth.login.uid;
    }
    const snap = this.a.snapshot();
    if (snap?.login?.ok && snap.login.uid) return snap.login.uid;
    const st = this.state();
    if (st.me && this.now() - st.meAt < 3600000) return st.me;
    const r = await this.a.welink(['auth', 'status'], { priority: 'phone' });
    const login = welink.loginState(r.stdout + '\n' + r.stderr);
    // Issue #21：令牌到期但会自动续（refreshable）时账号照样认得出，不算没登录。
    if ((!login.ok && !login.refreshable) || !login.uid) throw Object.assign(new Error('WeLink 没登录或登录过期，手机对话暂停；在助理页扫码登录后自动恢复'), { loginGap: true });
    this.save({ me: login.uid, meAt: this.now() });
    return login.uid;
  }

  // ---- 收 ----
  async poll() {
    const channel = this.channel();
    if (channel === 'off' || channel === 'bot') { this.wasActive = false; return; }
    if (!this.wasActive) { this.wasActive = true; this.lastTalkAt = this.now(); } // 刚开启手机对话：从正常节奏起步，不沿用 Hub 启动以来的安静时长
    if (this.polling || this.now() < this.backoffUntil) return;
    const fallback = channel === 'group-fallback', groupOut = fallback ? this.settings().groupId : '';
    const customSec = normalizePollIntervalSec(this.settings().pollIntervalSec);
    const adaptiveGap = fallback ? FALLBACK_POLL_MS : quietGapMs(this.now() - this.lastTalkAt);
    const gap = Math.max(adaptiveGap, customSec > 0 ? customSec * 1000 : 0);
    if (gap && this.now() - this.lastPollStartAt < gap - 500) return;
    this.lastPollStartAt = this.now();
    this.polling = true;
    const p = this.settings(), now = this.now();
    try {
      const me = await this.me();
      const st = this.state();
      const fresh = st.cursorGroup !== p.groupId || !st.cursor;
      const args = ['im', 'query-history-message', '--group-id', p.groupId, '--query-count', fresh ? '10' : '30'];
      // help 里写 0 是更新的，公司实测正好相反：1 才是「比这条更新的」（Q-1018-04 第 2 轮）。
      if (!fresh) args.push('--message-id', st.cursor, '--query-direction', '1');
      const r = await this.a.welink(args, { timeoutMs: 20000, priority: 'phone' });
      if (this.peekChannel() !== channel) return;
      const list = welink.groupMessages(r.stdout);
      // 退出码 0 但业务报错（限流、500）时也解析得出空列表：不能当成「没有新消息」，否则会以为已经恢复。
      if (list == null || !list.length && !signedQueryOk(r)) throw new Error(short(r.stderr || r.stdout || 'welink-cli 没有输出', 160));
      const cursor = fresh ? null : BigInt(st.cursor);
      const seen = new Set(st.seen), sent = st.sent.filter(x => now - x.at < 30 * 60000);
      let inbound = st.inbound.filter(t => now - t < 60000), top = cursor, throttled = false;
      const added = {};
      let skipped = 0, stale = 0, held = false; const loginGap = st.lostFrom && st.lostLogin !== false;
      for (const m of list) {
        // 补答积压时一分钟的名额用完：停在这里，游标不越过没处理的，下次接着补。
        if (st.lostFrom && inbound.length >= RATE_PER_MIN) { held = true; break; }
        if (top === null || m.n > top) top = m.n;
        if ((cursor !== null && m.n <= cursor) || seen.has(m.id)) continue;
        seen.add(m.id);
        if (!fresh || (m.at && now - m.at < FRESH_MS)) this.lastTalkAt = this.now(); // 首次取历史时只认 2 分钟内的新消息
        const text = m.text.trim();
        if (!text) continue;
        // 小微助手和别人的消息不理；记在往来里并写明发件账号：真机上要是本人账号和发件人格式对不上，一眼能看出来。
        const pollDesktop = this.desktopAccountFor(me);
        if (!isOwnAccount(m.sender, me, this.ownIds(me, pollDesktop), { desktopAccount: pollDesktop })) { this.note('in', `${short(text, 40)}（${m.sender || '未知账号'} 发的，你的账号是 ${me}）如果这是你本人，可在手机设置里添加该账号。`, 'other'); continue; }
        if (text.startsWith(PREFIX) || sent.some(x => x.hash === digest(text))) continue; // Hub 自己发出去的
        // 只认开启（或换群）之后发的，关掉期间发的重新开启后也不补执行；平时超过 120 秒的旧消息不执行（时间以 WeLink 服务器为准）。
        if (m.at ? m.at < Math.max(p.since || 0, st.ignoreBefore || 0) : fresh || st.dropUntimed) continue; // 退出后第一次查：没写时间的分不清是不是退出前发的，也不处理
        if (fallback && m.at && m.at < (this.fallbackSince || 0)) continue; // 回落前发到群里的不补执行
        // Hub 自己回传的图片和文件（发件人也是本人账号）：按消息编号认；上传途中编号还没回来，先不提示。放在最前：掉线恢复后补看时也不能当成他发的。
        const nonText = !!m.type && !/TEXT/i.test(m.type);
        if (nonText && (this.mediaSending || this.now() < this.mediaQuietUntil || (this.state().sentMedia || []).includes(m.id))) continue;
        // 登录失效、限流、断网期间发来的：恢复后补答（最多 12 小时内）；斜杠命令可能是在确认当时的动作，过后不替他执行（限流、断网时 2 分钟内的照常）。
        const missed = m.at && now - m.at > FRESH_MS;
        if (missed && !(st.lostFrom && m.at >= st.lostFrom - FRESH_MS && now - m.at < LOST_KEEP_MS)) { this.note('in', text, 'stale'); stale += 1; continue; }
        // 图片、文件的原文以「/:um_begin{」开头，不是斜杠命令。
        if (st.lostFrom && !nonText && text.startsWith('/') && (loginGap ? !m.at || m.at >= st.lostFrom : missed)) { this.note('in', text, 'stale'); skipped += 1; continue; }
        if (nonText) { this.note('in', '（' + m.type + '）', 'unsupported'); void this.send(NON_TEXT_HINT, 'info', groupOut); continue; }
        if (inbound.length >= RATE_PER_MIN) { if (!throttled) { throttled = true; void this.send(`一分钟内超过 ${RATE_PER_MIN} 条，先歇一下，这条没处理。`, 'info', groupOut); } this.note('in', text, 'throttled'); continue; }
        inbound.push(now);
        this.note('in', text);
        if (this.command(text, reply => this.send(reply, 'info', fallback ? p.groupId : ''), { group: fallback ? p.groupId : '', me })) continue;
        const item = this.a.ask(text, { via: 'phone' });
        added[item.id] = { at: now, acked: false, ...this.origin(p, me), ...(fallback ? { group: p.groupId } : {}) };
        this.update(cur => ({ pending: { ...cur.pending, ...added } }));
      }
      if (skipped) void this.send(`${loginGap ? 'WeLink 登录失效' : 'WeLink 限流或没连上'}期间你发的 ${skipped} 条命令没有执行，还需要的话请重发。`, 'info', groupOut);
      if (stale && !st.dropUntimed) void this.send(`有 ${stale} 条消息我收到时已经过了 2 分钟，没有处理，还需要的话请重发。`, 'info', groupOut);
      // 一页装满说明后面还有没取完的，下一次接着补，补完才算接上。
      this.save({ cursor: top === null ? '' : String(top), cursorGroup: p.groupId, seen: [...seen].slice(-300), inbound, lastPollAt: now, lastOkAt: now, lastError: '', ...(st.dropUntimed && (fresh || list.length < 30) ? { dropUntimed: false } : {}), ...(st.lostFrom && !held && (fresh || list.length < 30) ? { lostFrom: 0 } : {}) });
      this.backoffUntil = 0;
      this.rateLimitStreak = 0;
      this.flushLost();
    } catch (error) {
      const lost = error.loginLost || !!this.a.welinkGate?.loginLost?.(), cur = this.state(), byLogin = lost || !!error.loginGap;
      // 本人退出、账号对不上（noCatchUp）：期间的消息不补。
      this.save({ lastPollAt: now, lastError: lost ? LOST_TEXT : error.message, ...(error.noCatchUp ? {} : !cur.lostFrom ? { lostFrom: cur.lastOkAt || now, lostLogin: byLogin } : byLogin && cur.lostLogin === false ? { lostLogin: true } : {}) });
      const isRate = !lost && (error?.code === 'WELINK_RATE_LIMITED' || rateLimited(error));
      if (isRate) {
        this.rateLimitStreak = (this.rateLimitStreak || 0) + 1;
        const stepMs = PHONE_RATE_BACKOFF_MS[Math.min(this.rateLimitStreak - 1, PHONE_RATE_BACKOFF_MS.length - 1)];
        this.backoffUntil = Math.max(this.now() + stepMs, Number(this.a.welinkGate?.pausedUntil) || 0);
      } else {
        this.rateLimitStreak = 0;
        this.backoffUntil = this.now() + 60000; // 出错（多半是登录过期）时一分钟后再试
      }
      this.a.changed();
    } finally { this.polling = false; }
  }

  // 登录恢复：不等退避，马上查一次群。
  resumeAfterLogin() { this.backoffUntil = 0; this.rateLimitStreak = 0; this.lastPollStartAt = 0; if (this.started && this.pollTimer) void this.poll().catch(() => {}); }
  // 本人退出登录：掉线期间攒下的提问和回答都不要了，免得下次登录（可能是别的账号）时补出来。
  // 退出之前发的消息（含 /ok）马上重新登录也不再处理；等 /ok 的动作一并取消。
  signedOut() { this.save({ lostFrom: 0, lostOut: [], botQueue: [], ignoreBefore: this.now(), dropUntimed: true }); this.a.declinePhoneActions?.(); }
  // 登录账号确认为另一个人：上一个人对小微助手的确认作废，换回来也要重新点。掉线后同一账号恢复不受影响。
  // 同时一次清掉上一个人留下的全部手机积压：待答、盯着的会话、卡住提醒、补发队列、会话清单、往来记录，停掉他从手机发起的任务，
  // 没推出去的会议室通知也不再推。之后产生的内容才算新账号的（在途的由 welink-owner-guard.js 在发送前拦）。
  accountSeen(uid) {
    if (!uid) return;
    const pin = this.settings().assistantPin, st = this.state(), bot = this.a.bot, bs = bot?.state?.() || {};
    const prev = st.owner || st.groupCheck?.owner || st.me || bs.owner || bs.boundOwner || '';
    if (pin && !welinkAccount.same(pin.owner, uid)) this.a.setPhoneAssistantPin?.(null);
    if (prev && welinkAccount.same(prev, uid)) { if (!st.owner) this.save({ owner: uid }); return; }
    if (!prev) { this.save({ owner: uid }); return; }
    // 先清别处的，成功了才记新账号：中途写盘失败时归属仍是上一个人，手机发送照旧被拦，下次核对登录再清。
    try { this.a.dropPhoneBacklog?.(); } catch (e) { console.warn('[company-phone] 换账号后清理积压失败，下次核对登录时再清：', e.message); return; }
    this.lateRoutes.clear();
    this.transientConfirmBindings.clear();
    if (bot?.save && (bs.last || Object.keys(bs.routes || {}).length)) {
      // 不把上个人的私聊交给下一个登录账号。共享连接只保留群路由，由各自的授权逻辑核验。
      bot.save({ last: '', routes: Object.fromEntries(Object.entries(bs.routes || {}).filter(([, r]) => r?.kind === 'group')) });
    }
    // 此刻已经卡住的会话是上一个人留下的：记成已提醒，等它解除后再卡住才提醒。
    const stuck = {}; try { for (const r of this.a.tools?.rows?.({ closed: 0 }) || []) if (r.state === 'stuck') stuck[r.id] = this.now(); } catch { /* 会话列表读不到 */ }
    this.save({ owner: uid, ownerSince: this.now(), pending: {}, watches: {}, stuck, botQueue: [], botSeen: [], lostOut: [], lostFrom: 0, sessionList: null, groupCheck: null,
      log: [{ at: this.now(), dir: 'out', kind: 'stale', text: '换了 WeLink 登录账号：上一个账号没发出的内容已丢弃' }] });
  }
  flushLost() {
    const waiting = this.state().lostOut || [];
    if (!waiting.length) return;
    this.save({ lostOut: [] });
    // 关了手机对话、换了群：旧的不再发。是不是换了账号由发送前的统一把关核对；没记账号的说不清是谁的，丢弃并记一行。
    const bind = this.bindKey();
    for (const x of waiting) {
      if (this.now() - x.at >= LOST_KEEP_MS || x.bind !== bind || x.group !== this.settings().groupId) continue;
      if (x.me) void this.send(x.text, x.kind, x.group, x.me, x.tries || 0); else this.note('out', '（分不清是哪个账号的，没有补发）', 'stale');
    }
  }

  // 从带附件的私聊消息中提取用户实际输入的文字（剥离富媒体占位符，保留正常换行，避免把纯发图误判为带文字提问）。
  extractUserMediaText({ body = '', plainText, rawText = '', attachments = [] } = {}) {
    const tidy = s => String(s || '').replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
    if (typeof plainText === 'string') return tidy(plainText);
    if (typeof rawText === 'string' && rawText.includes('/:um_begin{')) {
      return tidy(extractAndFormatRichMedia(rawText).plainText);
    }
    let s = String(body || '');
    for (const att of attachments || []) {
      if (!att || typeof att !== 'object') continue;
      const ph = richMediaPlaceholder(att);
      if (ph) s = s.split(ph).join(' ');
    }
    return tidy(s);
  }

  // 专属助手收到消息（网关推来的，不用轮询）：
  //   - kind === 'group'（已过 WelinkBot 群白名单与 @机器人 门禁）：走独立 receiveGroup，绝不写 st.last、不走私聊工具与私密指令、绝不下载群内任何附件；
  //   - kind !== 'group'（1v1 私聊）：只认本人 WeLink 登录账号；确认本人后才允许安全拉取图片/附件（welink-media.js）。
  async receive(msg = {}) {
    if (msg && msg.kind === 'group') return this.receiveGroup(msg);
    const { text, plainText, rawText = '', sender, entry, messageId, nonText = false, attachments: rawAtts = [] } = msg;
    if (!this.active() || !this.viaBot()) return;
    const body = String(text || '').trim();
    const hasRawAtts = Array.isArray(rawAtts) && rawAtts.length > 0;
    if (!body && !nonText && !hasRawAtts) return;
    const bot = this.a.bot, gen = bot.gen, bindingId = bot.state().bindingId;
    // 路由在第一次等待之前就记下：连着两条消息时，各自的回答回到各自那一轮。
    const r0 = entry && bot.state().routes[entry], route = r0 ? { tsid: r0.tsid, wsid: r0.wsid } : null;
    const dedupId = messageId || msg.businessMessageId || '';
    const isConfirmCmd = /^\/(ok|no)(?:\s|$)/i.test(body);
    // 网关重投同一条消息只执行一次：私聊统一按 messageId || businessMessageId 去重与绑定，
    // 在途查身份期间用内存去重，确认身份或明确硬拒后再落盘 botSeen，避免复核异常/超时导致重投也无法恢复；
    // /ok /no 即使无消息编号也在首次等待前绑定待确认动作编号，防延迟或慢核对误确认后续新动作。
    if (dedupId) {
      const seen = this.state().botSeen || [];
      if (seen.includes(dedupId) || this.inFlightBotSeen.has(dedupId)) return;
      this.inFlightBotSeen.add(dedupId);
    }
    const persistSeen = () => {
      if (!dedupId) return;
      this.update(cur => {
        const curSeen = cur.botSeen || [];
        return curSeen.includes(dedupId) ? {} : { botSeen: [...curSeen, dedupId].slice(-200) };
      });
    };
    const safePreview = body.includes('/:um_begin{') ? '（含富媒体）' : short(body || (hasRawAtts ? '（含附件）' : ''), 40);
    const localConfirmBinding = isConfirmCmd ? { actionId: this.currentPhonePendingActionId(), at: this.now() } : null;
    try {
      if (isConfirmCmd && dedupId && !this.transientConfirmBindings.has(dedupId)) {
        if (this.transientConfirmBindings.size > 100) {
          const oldest = this.transientConfirmBindings.keys().next().value;
          if (oldest !== undefined) this.transientConfirmBindings.delete(oldest);
        }
        this.transientConfirmBindings.set(dedupId, localConfirmBinding);
      }
      const preAuth = this.a.auth?.status?.();
      const preUid = preAuth?.login?.uid || '';
      const preOwner = bot.state().owner || '';
      const preDesktop = this.desktopAccountFor(preUid);
      let mayForce = false;
      if (preUid) {
        mayForce = isOwnAccount(sender, preUid, this.ownIds(preUid, preDesktop), { desktopAccount: preDesktop });
      } else if (preDesktop) {
        mayForce = isOwnAccount(sender, preDesktop, this.ownIds(preDesktop, preDesktop), { desktopAccount: preDesktop });
      } else if (preOwner) {
        mayForce = isOwnAccount(sender, preOwner, this.ownIds(preOwner));
      } else {
        mayForce = true; // 仅在没有任何已知身份线索的冷启动时允许首次强查
      }

      let login = '';
      let transientAuthFail = false;
      try {
        login = await this.meStrict({ mayForce });
      } catch (err) {
        login = '';
        transientAuthFail = Boolean(err && err.transient);
      }
      if (bot.gen !== gen || bot.state().bindingId !== bindingId || !this.active() || !this.viaBot() || bot.allowPhone?.('direct') === false) return;
      if (!login && transientAuthFail) {
        this.note('in', `${safePreview}（${sender || '未知账号'} 发的，WeLink 登录复核暂时未确认，待恢复后重发可重试）`, 'other');
        return;
      }
      persistSeen();
      const bs = bot.state();
      const owner = login || '';
      // 等待登录复核时 accountSeen 可能已清掉私聊路由，仍须校验收到的这一帧。
      const creator = extractCreatorAccountFromAssistant(msg.assistantAccount || r0?.assistantAccount);
      if (login && (!this.canReceiveDirectBot(login, bs) || (creator && !welinkAccount.same(creator, login)))) {
        this.note('in', '当前登录账号与私聊机器人不匹配，请在助理页重新绑定', 'other');
        return;
      }
      const desktopAccount = owner ? this.desktopAccountFor(owner) : '';
      if (!owner || !isOwnAccount(sender, owner, this.ownIds(owner, desktopAccount), { desktopAccount })) {
        if (dedupId) this.transientConfirmBindings.delete(dedupId);
        this.note('in', `${safePreview}（${sender || '未知账号'} 发的，${owner ? '你的账号是 ' + owner : '还确认不了你的账号：在助理页登录 WeLink 后自动恢复'}）如果这是你本人，可在下面添加该账号。`, 'other');
        return;
      }
      if (isConfirmCmd) {
        const binding = (dedupId && this.transientConfirmBindings.get(dedupId)) || localConfirmBinding;
        if (dedupId) this.transientConfirmBindings.delete(dedupId);
        if (binding) {
          const curActionId = this.currentPhonePendingActionId();
          const expired = this.now() - binding.at > CONFIRM_REPLAY_TTL_MS;
          const actionChanged = Boolean(binding.actionId !== curActionId && (binding.actionId || curActionId));
          if (expired || actionChanged) {
            this.note('in', `${body}（原待确认动作已变化或过期，未执行延迟重放）`, 'stale');
            void this.sendBot('这条确认已过期或待确认动作已变化，请重新回复 /ok 或 /no。', 'info', route || entry);
            return;
          }
        }
      }
      const isDirectEntry = msg.kind !== 'group' && r0?.kind !== 'group' && msg.route?.kind !== 'group' && !String(entry || '').startsWith('group:');
      // 旧版无 boundOwner 且从另一账号换号而来时，保留原归属证据至 legacyOwner、不把 boundOwner 授予新账号，防止绕过群机器人归属阻断。
      if (entry && isDirectEntry) {
        const legacyEvidence = bs.legacyOwner || (!bs.boundOwner ? bs.owner : '');
        const hasForeignLegacyOwner = !!(legacyEvidence && !welinkAccount.same(legacyEvidence, owner));
        const patch = { last: entry, owner };
        // 首条私聊触发换号时，仅恢复已核对发送人和会话的当前路由，不带回之前的地址。
        if (!bs.routes?.[entry] && r0?.kind === 'direct' && r0.tsid && r0.tsid === msg.route?.tsid &&
            r0.sender && welinkAccount.same(r0.sender, sender)) {
          patch.routes = { ...bs.routes, [entry]: r0 };
        }
        if (!bs.boundOwner) {
          if (hasForeignLegacyOwner) {
            if (!bs.legacyOwner) patch.legacyOwner = legacyEvidence;
          } else {
            patch.boundOwner = owner;
            patch.legacyOwner = '';
          }
        }
        bot.save(patch);
      }
      const now = this.now(), st = this.state();
      const inbound = st.inbound.filter(t => now - t < 60000);
      if (inbound.length >= RATE_PER_MIN) { this.note('in', body.includes('/:um_begin{') ? '（含富媒体）' : (body || '（含附件）'), 'throttled'); void this.sendBot(`一分钟内超过 ${RATE_PER_MIN} 条，先歇一下，这条没处理。`, 'info', entry); return; }
      inbound.push(now);
      this.save({ inbound, lastPollAt: now, lastOkAt: now, lastError: '' });

      // 仅限已确认本人的 1v1 私聊解析并安全拉取图片/附件；群路由与非本人绝不触碰下载逻辑。
      let inboundAtts = hasRawAtts ? rawAtts : [];
      let userText = body;
      if (isDirectEntry) {
        if (hasRawAtts) {
          userText = this.extractUserMediaText({ body, plainText, rawText, attachments: rawAtts });
        } else if (body.includes('/:um_begin{')) {
          const parsed = extractAndFormatRichMedia(body);
          if (parsed.attachments.length > 0) {
            inboundAtts = parsed.attachments;
            userText = this.extractUserMediaText({ plainText: parsed.plainText });
          }
        }
        if (inboundAtts.length > 0) {
          const media = await welinkMedia.fetchPhoneAttachments(inboundAtts, {
            kind: 'direct',
            isOwner: true,
            assistantDir: this.a.dir,
            dataDir: this.deps.dataDir || this.a.deps?.dataDir || '',
            domain: typeof bot?.domainOf === 'function' ? bot.domainOf() : '',
            now: this.now,
            cliPath: typeof this.a.cli === 'function' ? this.a.cli() : '',
            welinkGate: this.a.welinkGate || null,
            ...(this.deps.welinkMedia || {}),
          });
          if (bot.gen !== gen || bot.state().bindingId !== bindingId || !this.canReplyBot(owner, route || entry)) return;
          if (!media.items.length) {
            const hint = welinkMedia.formatMediaFailureHint(media);
            const replyText = userText
              ? `附件未能获取（${hint.replace(/。$/, '')}），本次提问已暂停；请重新发送或在电脑上处理，也可以直接发文字提问。`
              : hint;
            this.note('in', `${userText ? short(userText, 60) + ' ' : ''}（附件未处理：${short(hint, 120)}）`, 'unsupported');
            void this.sendBot(replyText, 'info', route || entry);
            return;
          }
          const skipNote = welinkMedia.formatPartialSkipNotice(media);
          if (skipNote) {
            void this.sendBot(`已收到 ${media.items.length} 个附件并交给助理处理；另：${skipNote}。`, 'info', route || entry);
          }
          const question = userText || welinkMedia.defaultPromptForAttachments(media.items);
          this.note('in', userText ? `${short(userText, 240)}（附 ${media.items.length} 个附件）` : `（发来 ${media.items.length} 个附件）`);
          const item = this.a.ask(question, { via: 'phone', attachments: media.items });
          this.update(cur => ({ pending: { ...cur.pending, [item.id]: { at: now, acked: false, ...this.botOrigin(route || entry, owner) } } }));
          return;
        }
      }

      if (!body) { this.note('in', '（不是文字）', 'unsupported'); void this.sendBot(NON_TEXT_HINT, 'info', route || entry); return; }
      this.note('in', body);
      if (this.command(body, reply => this.sendBot(reply, 'info', route || entry), { route: route || entry, me: owner })) return;
      const item = this.a.ask(body, { via: 'phone' });
      // 记下这一问从哪个对话来：回答回到原对话，不跟着「最近私聊」跑。
      this.update(cur => ({ pending: { ...cur.pending, [item.id]: { at: now, acked: false, ...this.botOrigin(route || entry, owner) } } }));
    } finally {
      if (dedupId) this.inFlightBotSeen.delete(dedupId);
    }
  }

  // 受控群聊入站处理：
  //   1. 已通过 WelinkBot.GroupGate 校验（群白名单 + @机器人 + 管理员/白名单成员），不再用「仅限本人」拦死白名单群友；
  //   2. 严禁修改 bot.state().last（私人主动提醒永远只走 1v1 私聊）；
  //   3. 严禁执行暴露本机会话、工作目录、模型或拍板确认的私密指令；
  //   4. 提问路由到按 groupId 隔离的独立零工具队列（绝不创建持久 CLI 会话、绝不用 autonomous/bypassPermissions，零私人记忆与摘要），答完仅带 quoteMessageId 回发原群；
  //   5. 严禁开放群聊附件下载：100% 保持纯文本占位零下载，绝不读取或拉取 msg.attachments。
  async receiveGroup(msg) {
    if (!this.active() || !this.viaBot()) return;
    const body = String(msg.text || '').trim();
    if (!body && !msg.nonText) return;
    const bot = this.a.bot;
    if (!bot) return;
    const r0 = msg.entry && bot.state().routes[msg.entry];
    const groupId = String(msg.groupId || r0?.groupId || '').trim();
    const route = msg.route && msg.route.tsid
      ? { tsid: msg.route.tsid, wsid: msg.route.wsid || '', kind: 'group', groupId }
      : (r0 ? { tsid: r0.tsid, wsid: r0.wsid || '', kind: 'group', groupId } : null);
    const target = route || msg.entry;
    if (!target || !groupId) return;
    const dedupId = msg.messageId || msg.businessMessageId;
    if (dedupId) {
      const seen = this.state().botSeen || [];
      if (seen.includes(dedupId)) return;
      this.save({ botSeen: [...seen, dedupId].slice(-200) });
    }
    const now = this.now(), st = this.state();
    const gMap = { ...(st.groupInbound || {}) };
    const gInbound = (gMap[groupId] || []).filter(t => now - t < 60000);
    if (gInbound.length >= RATE_PER_MIN) {
      this.note('in', `[群:${groupId}] ${body}`, 'throttled');
      void this.sendBot(`一分钟内超过 ${RATE_PER_MIN} 条，先歇一下，这条没处理。`, 'info', target, { isSystem: true });
      return;
    }
    gInbound.push(now);
    gMap[groupId] = gInbound;
    const gKeys = Object.keys(gMap);
    if (gKeys.length > 60) delete gMap[gKeys[0]];
    this.save({ groupInbound: gMap, lastPollAt: now, lastOkAt: now, lastError: '' });

    const quoteId = msg.businessMessageId || '';
    if (!body) {
      this.note('in', `[群:${groupId}] （不是文字）`, 'unsupported');
      void this.sendBot(NON_TEXT_HINT, 'info', target, quoteId ? { quoteMessageId: quoteId } : {});
      return;
    }
    this.note('in', `[群:${groupId}] ${body}`);
    if (this.groupCommand(body, { groupId, role: msg.role || '', target, now })) return;
    if (typeof this.a.askGroup !== 'function') return;
    const item = this.a.askGroup(body, {
      groupId,
      sender: msg.sender || '',
      role: msg.role || '',
      contextPrefix: msg.contextPrefix || '',
      quoteCard: msg.quoteCard || null,
      reportMode: msg.reportMode || 'final',
    });
    this.update(cur => ({
      pending: {
        ...cur.pending,
        [item.id]: {
          at: now,
          acked: false,
          ...this.botOrigin(target),
          botGroup: true,
          groupId,
          quoteMessageId: quoteId,
          reportMode: msg.reportMode || 'final',
        },
      },
    }));
  }

  groupCommand(text, { groupId, role, target, now }) {
    const m = /^\/([a-zA-Z][a-zA-Z0-9_-]{0,31})(?:\s+([\s\S]*))?$/.exec(String(text || '').trim());
    if (!m) return false;
    const name = m[1].toLowerCase();
    if (GROUP_PRIVATE_COMMANDS.has(name)) {
      void this.sendBot(GROUP_PRIVATE_CMD_DENIED, 'info', target, { isCommand: true });
      return true;
    }
    if (name === 'help') {
      void this.sendBot(GROUP_COMMANDS_HELP, 'info', target, { isCommand: true });
      return true;
    }
    if (name === 'new' || name === 'clear') {
      if (role !== 'admin') {
        void this.sendBot('群内斜杠命令仅限助手管理员使用。', 'info', target, { isCommand: true });
        return true;
      }
      // 仅更新本群独立上下文重置时刻，严禁改动私聊的 resetAt。
      this.update(cur => ({ groupResetAt: { ...(cur.groupResetAt || {}), [groupId]: now } }));
      try { void this.a.resetGroupSession?.(groupId); } catch { /* 清理旧会话失败不阻断回复 */ }
      void this.sendBot('好，本群接下来是新话题，不再带前面的群对话。', 'info', target, { isCommand: true });
      return true;
    }
    return false;
  }

  // ---- 斜杠命令 ----
  // 认出就回一行并返回 true；不是命令（或不认识的斜杠命令）返回 false，照常交给助理。
  command(text, reply, { group = '', route = null, me = '' } = {}) {
    const m = /^\/(new|clear|model|dir|session|sessions|help|ok|no)(?:\s+([\s\S]*))?$/i.exec(String(text || '').trim());
    if (!m) return false;
    const name = m[1].toLowerCase(), arg = String(m[2] || '').trim();
    try {
      // 助理要执行的动作在等确认（工具循环里读过外部材料后的建会话、发话、提醒等）：/ok 执行，/no 不执行。
      if (name === 'ok' || name === 'no') {
        const done = this.a.confirmPhoneAction?.(name === 'ok');
        void reply(done ? (name === 'ok' ? '好，执行。' : '好，不执行。') : '现在没有等你确认的动作。');
        return true;
      }
      if (name === 'help') { void reply(COMMANDS_HELP); return true; }
      if (name === 'new' || name === 'clear') {
        this.save({ resetAt: this.now() });
        void reply('好，接下来是新话题，不再带前面的对话。');
        return true;
      }
      if (name === 'dir') {
        const wd = this.a.userWorkDir?.() || {};
        void reply([`助理的工作目录：${this.a.dir || '（未知）'}`, `你的工作目录：${wd.path || (wd.missing ? `之前选的 ${wd.missing} 已不存在` : '还没有（可在助理设置里选）')}`].join('\n'));
        return true;
      }
      if (name === 'model') return this.modelCommand(arg, reply);
      return this.sessionCommand(arg, reply, { group, route, me });
    } catch (error) {
      void reply(`${'/' + name} 没办成：${short(error.message, 120)}`);
      return true;
    }
  }
  modelCommand(arg, reply) {
    if (typeof this.a.modelSettings !== 'function') return false;
    const info = this.a.modelSettings('personal'), C = require('../codeagent-model-choice');
    const options = (info.options || []).slice(0, 12), cur = info.choice?.model || '';
    // 同名模型可能挂在不同供应商下：「当前」要模型和供应商都对上（没记供应商的旧选择只比模型）。
    const curProvider = info.choice?.codeagentModelProvider || '';
    const isCur = o => o.id === cur && (!curProvider || (o.provider || '') === curProvider);
    if (!arg) {
      const list = options.map((o, i) => `${i + 1}. ${o.label || o.id}${isCur(o) ? '（当前）' : ''}`);
      void reply([cur ? `助理现在用：${cur}` : '助理现在用默认模型', ...(list.length ? ['可选：', ...list, '回「/model 编号」改用'] : ['还没有可选的模型清单，在电脑上的助理设置里看'])].join('\n'));
      return true;
    }
    const hit = options[Number(arg) - 1] || options.find(o => o.id === arg);
    if (!hit) { void reply(`没有「${short(arg, 30)}」这个选项，回 /model 看清单`); return true; }
    this.a.setModelChoice({ account: 'personal', value: C.choiceValue(hit) });
    void reply(`好，之后改用 ${hit.label || hit.id}（正在答的这一问不受影响）。`);
    return true;
  }
  sessionCommand(arg, reply, { group = '', route = null, me = '' } = {}) {
    const tools = this.a.tools;
    if (!tools || typeof tools.rows !== 'function') { void reply('现在看不到 Hub 会话列表'); return true; }
    const STATE = { running: '在跑', stuck: '卡住等你', reply: '等你回复', idle: '空闲', closed: '已关闭' };
    const label = r => r.label || STATE[r.state] || '状态未知';
    // 只列、只认此刻打开着的会话：编号不会指到早已休眠或关掉的会话上。
    const rows = tools.rows({ closed: 0 }).filter(r => r.open !== false).slice(0, 10);
    const n = /^(\d{1,2})(?:\s+([\s\S]+))?$/.exec(arg);
    if (!n) {
      this.save({ sessionList: rows.map(r => r.id), sessionListAt: this.now() });
      void reply(rows.length ? ['Hub 里的会话：', ...rows.map((r, i) => `${i + 1}. ${short(r.title || r.id, 30)}（${label(r)}）`), '回「/session 编号 要它做的事」交给那个会话（清单 30 分钟内有效）'].join('\n') : 'Hub 里现在没有打开的会话');
      return true;
    }
    // 编号对应的是上次 /session 列出的清单；超过 30 分钟就作废，免得隔天按旧编号指错会话。
    const st = this.state();
    if (!st.sessionList || this.now() - (Number(st.sessionListAt) || 0) > SESSION_LIST_TTL_MS) { void reply('会话清单过期了（超过 30 分钟），先回 /session 看最新的'); return true; }
    const id = st.sessionList[Number(n[1]) - 1], r = id && rows.find(x => x.id === id);
    if (!r) { void reply('没有这个编号，或那个会话已经关掉了，先回 /session 看最新清单'); return true; }
    if (!n[2]) { void reply(`第 ${n[1]} 个是「${short(r.title || r.id, 40)}」（${label(r)}）。回「/session ${n[1]} 要它做的事」交给它`); return true; }
    // 接续交给助理用会话工具办（推进、盯着、做完推回手机），和直接说「让某某会话接着做」走同一条路。
    const item = this.a.ask(`请让会话「${r.title || r.id}」（会话编号 ${r.id}）接着做下面这件事，做完或卡住时告诉我：\n${n[2].trim()}`, { via: 'phone' });
    const now = this.now();
    this.update(cur => ({ pending: { ...cur.pending, [item.id]: { at: now, acked: false, ...this.origin(undefined, me), ...this.botOrigin(route, me || this.botOwner()), ...(group ? { group } : {}) } } }));
    return true;
  }

  // ---- 发 ----
  // owner：这条是替谁发的（提问人）；不传按入队时的登录账号。排队、掉线补发期间换了人，执行前会核对出来、不发。
  send(text, kind = 'answer', targetGroup = '', owner = '', tries = 0) {
    const p = this.settings(), expectUid = owner || this.state().owner || this.a.senderUid?.() || '';
    if (!targetGroup && this.viaBot(p)) { if (this.peekChannel(p) === 'group-fallback') targetGroup = p.groupId; else return this.sendBot(text, kind, null, {}, expectUid); }
    if (targetGroup) p.groupId = targetGroup;
    if (!p.groupId) return Promise.resolve(false);
    const parts = chunks(plain(text));
    this.lastTalkAt = this.now();
    this.outbox = this.outbox.then(async () => {
      for (let i = 0; i < parts.length; i += 1) {
        const body = PREFIX + (parts.length > 1 ? `（${i + 1}/${parts.length}）` : '') + parts[i];
        try {
          const r = await this.a.welink(['im', 'send-to-group', '--group-id', p.groupId, '--text', body], { sendGroup: p.groupId, ...(expectUid ? { expectUid } : {}), timeoutMs: 30000, priority: 'phone' });
          if (r.code !== 0) throw Object.assign(new Error(short(r.stderr || r.stdout || '发送命令失败', 160)), { limited: rateLimited(r), loginLost: /sign\/nonce\/timestamp/i.test(String(r.stderr || '') + String(r.stdout || '')) }); // 缺签名：服务端没收，可以补发
          const receipt = welink.parseJson(r.stdout), code = receipt?.code ?? receipt?.resultCode ?? receipt?.error?.error_code;
          if (receipt?.ok === false || receipt?.success === false || code !== undefined && !['0', '200'].includes(String(code)))
            throw Object.assign(new Error(short(receipt?.error?.error_msg || receipt?.message || receipt?.resultContext || `发送业务码 ${code}`, 160)), { limited: rateLimited(r) });
          this.update(cur => ({ sent: [...cur.sent.filter(x => this.now() - x.at < 30 * 60000), { hash: digest(body), at: this.now() }].slice(-100) }));
          this.note('out', body, kind);
        } catch (error) {
          // 登录失效、限流、没连上，确定没发出去：这一段和后面的先留着，恢复后补发。说不准的那一段不重发，恢复后提醒一句；它后面的段照补。
          const sure = error.loginLost || surelyNotSent(error);
          if (error.code !== OWNER_CHANGED && !['welcome', 'ack', 'unsure'].includes(kind) && tries < RESEND_MAX) {
            const keep = (text, k) => ({ at: this.now(), bind: this.bindKey(), me: expectUid || this.state().me || '', group: p.groupId, kind: k, text, tries: tries + 1 });
            const rest = [...(sure ? [] : [keep(`刚才有一条消息没确认发到你手机，开头是「${short(parts[i], 30)}」。没看到的话，请到电脑上看。`, 'unsure')]), ...parts.slice(sure ? i : i + 1).map(part => keep(part, kind))];
            this.update(cur => ({ lostOut: [...(cur.lostOut || []), ...rest].slice(-20), lastError: error.loginLost ? LOST_TEXT : '发到手机没成功，恢复后补发：' + error.message }));
            this.note('out', body, sure ? 'queued' : 'failed');
            return false;
          }
          this.save({ lastError: '发到手机没成功：' + error.message });
          this.note('out', error.code === OWNER_CHANGED ? '（换了 WeLink 登录账号，这条没有发出）' : body, 'failed');
          return false;
        }
      }
      return true;
    }).catch(() => false);
    return this.outbox;
  }
  // 手机助理把本次会话生成的成品图片/文件回传到用户自己绑定的手机专用群（仅发给本人，绝不发给他人）。
  async sendMedia(rawAttachments, caption = '', { allowedDirs = [], excludedDirs = [], sessionStartedAt = 0, fsModule = null, owner = '' } = {}) {
    const p = this.settings();
    if (!p.enabled) throw new Error('手机对话没有开启，未能回传图片或文件');
    const targetGroup = String(p.groupId || '').trim();
    if (!targetGroup) {
      throw new Error('当前还没有绑定本人专用手机群（私聊助理暂不支持直接发文件）；请在助理设置「手机」页绑定本人专用群，或到电脑上查看文件');
    }
    const items = Array.isArray(rawAttachments) ? rawAttachments : [];
    if (!items.length) throw new Error('没有要回传的附件');
    if (items.length > sendMedia.MAX_ATTACHMENTS_PER_DRAFT) {
      throw new Error(`单次回传最多 ${sendMedia.MAX_ATTACHMENTS_PER_DRAFT} 个附件`);
    }

    // 实时核对在线身份与目标群里只有本人（最多另加经确认的小微系统号），绝不复用旧缓存，防拉入同事或切号后误发。
    const startUid = typeof this.a.currentUid === 'function' ? String(this.a.currentUid() || '').trim() : '';
    if (!startUid) {
      throw new Error('当前未确认 WeLink 登录账号，请先完成 WeLink 扫码登录后再回传附件');
    }
    if (owner && !welinkAccount.same(owner, startUid) || sessionStartedAt && sessionStartedAt < (this.state().ownerSince || 0)) throw new Error('提问之后换了 WeLink 登录账号，这些文件没有回传');
    const firstCheck = await this.checkGroup(targetGroup);
    if (!firstCheck.selfOnly) {
      throw new Error(firstCheck.assistant && firstCheck.assistant.kind !== 'employee'
        ? '还没确认手机专用群里的助手账号，暂不回传文件；请到助理设置「手机」页点「查看群成员」，核对后点「这是我的小微助手」'
        : '手机专用群里包含其他成员或成员校验未通过，为防信息外泄已拒绝自动回传文件；请先把同事移出该群，或到电脑上查看文件');
    }

    const validated = [];
    const warnings = [];
    const seen = new Set();
    const norm = s => (process.platform === 'win32' ? String(s).toLowerCase() : String(s));
    for (const item of items) {
      const filePath = typeof item === 'string' ? item : String(item?.path || '');
      const kind = typeof item === 'object' && item?.kind ? String(item.kind) : 'auto';
      const att = sendMedia.inspectAttachment(filePath, {
        origin: 'session-generated',
        kind,
        allowedDirs,
        excludedDirs,
        sessionStartedAt,
        autoDowngradeLargeImage: true,
        withPreview: false,
        ...(fsModule ? { fsModule } : {}),
      });
      if (seen.has(norm(att.path))) continue;
      seen.add(norm(att.path));
      validated.push(att);
      if (att.warning) warnings.push(att.warning);
    }
    if (!validated.length) throw new Error('没有通过校验的可回传附件');

    const cap = plain(String(caption || '')).slice(0, 1000);
    const fullText = cap ? PREFIX + cap : '';
    this.lastTalkAt = this.now();

    let sendResult = null;
    this.outbox = this.outbox.then(async () => {
      try {
        // 排队轮到真正执行时再做一次实时核对：启用状态、绑定群号、登录账号与群成员必须全部仍然匹配。
        const verifyLiveTarget = async () => {
          const curSettings = this.settings();
          if (!curSettings.enabled || String(curSettings.groupId || '').trim() !== targetGroup) {
            throw new Error('手机对话已关闭或绑定的专用群已变更，已中止回传');
          }
          const liveUid = typeof this.a.currentUid === 'function' ? String(this.a.currentUid() || '').trim() : '';
          if (!liveUid || !welinkAccount.same(startUid, liveUid)) {
            throw new Error('WeLink 登录账号已变化或未在线，已中止回传');
          }
          const liveCheck = await this.checkGroup(targetGroup);
          if (!liveCheck.selfOnly) {
            throw new Error('手机专用群成员已变化（包含其他成员或校验未通过），已中止后续回传');
          }
        };
        await verifyLiveTarget();
        let pkg;
        this.mediaSending += 1;
        try { pkg = await sendMedia.sendWelinkPackage({
          welinkRun: (args, opts) => this.a.welink(args, { ...opts, expectUid: startUid }),
          cli: typeof this.a.cli === 'function' ? this.a.cli() : '',
          target: { group: true, id: targetGroup },
          text: fullText,
          attachments: validated,
          priority: 'phone',
          beforeRun: async () => {
            const curSettings = this.settings();
            if (!curSettings.enabled || String(curSettings.groupId || '').trim() !== targetGroup) {
              throw new Error('手机对话已关闭或绑定的专用群已变更，已中止后续回传');
            }
            const liveUid = typeof this.a.currentUid === 'function' ? String(this.a.currentUid() || '').trim() : '';
            if (!liveUid || !welinkAccount.same(startUid, liveUid)) {
              throw new Error('WeLink 登录账号已变化或未在线，已中止后续回传');
            }
          },
          ...(fsModule ? { fsModule } : {}),
        });
          const done = pkg.attachments.filter(a => a.sent), ids = done.map(a => String(a.messageId || '')).filter(Boolean);
          let saved = true;
          try { if (ids.length) this.update(cur => ({ sentMedia: [...(cur.sentMedia || []), ...ids].slice(-100) })); } catch { saved = false; } // 附件已发出，记编号失败不能报成发送失败
          if (!saved || ids.length < done.length || !pkg.ok) this.mediaQuietUntil = this.now() + 60000; // 缺编号或结果不明：静默一分钟
        } finally { this.mediaSending -= 1; }
        if (fullText && pkg.textSent) {
          this.update(cur => ({ sent: [...cur.sent.filter(x => this.now() - x.at < 30 * 60000), { hash: digest(fullText), at: this.now() }].slice(-100) }));
        }
        const sentFiles = pkg.attachments.filter(a => a.sent).map(a => ({ name: a.name, kind: a.kind, sizeText: a.sizeText, messageId: a.messageId || '' }));
        const failedFiles = pkg.attachments.filter(a => !a.sent).map(a => ({ name: a.name, kind: a.kind, sizeText: a.sizeText, error: a.error || '' }));
        const names = validated.map(a => `${a.name}（${a.kind === 'image' ? '图片' : '文件'}，${a.sizeText}）`).join('、');
        if (!pkg.ok) {
          const cleanErr = sendMedia.sanitizeMediaError(pkg.error, 160);
          this.save({ lastError: '回传附件到手机群未完成：' + cleanErr });
          this.note('out', `回传附件未全完成（已发 ${sentFiles.length}/${pkg.attachments.length}）：${names}（${cleanErr}）`, 'failed');
          sendResult = {
            ok: false,
            partial: !!pkg.partial,
            textSent: !!pkg.textSent,
            error: cleanErr,
            sentCount: sentFiles.length,
            total: pkg.attachments.length,
            sentFiles,
            failedFiles,
            messageIds: pkg.messageIds || [],
            warnings,
            ...(pkg.partial ? { note: '部分内容已发到手机群，请只针对 failedFiles 重试或让用户查看已发部分，切勿整包重发' } : {}),
          };
          return false;
        }
        this.note('out', `已回传 ${validated.length} 个附件到本人手机群：${names}`, 'artifact');
        sendResult = {
          ok: true,
          partial: false,
          textSent: !!pkg.textSent,
          sentCount: validated.length,
          total: validated.length,
          groupId: targetGroup,
          items: sentFiles,
          sentFiles,
          failedFiles: [],
          messageIds: pkg.messageIds || [],
          warnings,
        };
        return true;
      } catch (error) {
        const cleanErr = sendMedia.sanitizeMediaError(error?.message || '回传失败', 160);
        this.save({ lastError: '回传附件到手机群失败：' + cleanErr });
        this.note('out', `回传附件失败：${cleanErr}`, 'failed');
        sendResult = { ok: false, partial: false, textSent: false, error: cleanErr, sentCount: 0, total: validated.length, sentFiles: [], failedFiles: validated.map(a => ({ name: a.name, kind: a.kind, sizeText: a.sizeText })), messageIds: [], warnings };
        return false;
      }
    }).catch(() => false);
    await this.outbox;
    if (!sendResult?.ok) {
      if (sendResult?.partial) return sendResult;
      throw new Error(sendResult?.error || '回传附件失败');
    }
    return sendResult;
  }
  // 专属助手：私聊里的消息天然分得清谁发的，不用加「【助理】」前缀。助手只能回到对应对话，没说过话之前发不出去。
  sendBot(text, kind, entry = null, opts = {}, expected = '') {
    const binding = this.a.bot?.state?.()?.bindingId;
    const owner = expected || this.botOwner() || this.deferredDirectOwner('', entry);
    // 保留短回答的标题、加粗、链接和列表。系统提示、命令、队列及长消息沿用原来的纯文本分段。
    const markdown = kind === 'answer' && !!entry && this.a.bot?.phase === 'ready' && typeof text === 'string'
      && text.trim() && text.length <= CHUNK && !opts?.isSystem && !opts?.isCommand;
    if (markdown) opts = { ...opts, markdown: true };
    const parts = markdown ? [text] : chunks(plain(text));
    const { noQueue = false, ...sendOpts } = opts && typeof opts === 'object' ? opts : {}; // noQueue：迟到答复发不出去就算了，不进离线队列（#2602）
    this.outbox = this.outbox.then(() => {
      if (!noQueue && owner && this.a.bot?.state?.()?.bindingId === binding && this.deferredDirectOwner(owner, entry)) {
        this.queueBot(text, kind, entry, sendOpts, owner);
        this.note('out', '正在核对登录，确认仍是本人后补发到原私聊', 'queued');
        return false;
      }
      if (!owner || !this.canReplyBot(owner, entry) || this.a.bot?.state?.()?.bindingId !== binding || (entry?.groupId && this.a.bot?.claimAvatarGroup?.(entry.groupId))) {
        this.note('out', '对话绑定已变化，未补发之前的回答', 'stale'); return false;
      }
      for (let i = 0; i < parts.length; i += 1) {
        const body = (parts.length > 1 ? `（${i + 1}/${parts.length}）` : '') + parts[i];
        const partOpts = i === 0 ? sendOpts : { ...sendOpts, quoteMessageId: '' };
        if (!this.a.bot?.reply(entry, body, partOpts)) {
          const bs = this.a.bot?.status() || {};
          // 私聊助理没连上：这条和后面几段排队，等恢复再发（不丢、不串到群里）。
          if (!noQueue && bs.phase !== 'ready' && (entry || bs.talked)) {
            for (let j = i; j < parts.length; j += 1) {
              const qOpts = j === i ? partOpts : { ...sendOpts, quoteMessageId: '' };
              this.queueBot((parts.length > 1 ? `（${j + 1}/${parts.length}）` : '') + parts[j], kind, entry, qOpts);
            }
            this.note('out', body, 'queued');
            return false;
          }
          this.save({ lastError: bs.phase !== 'ready' ? '私聊助理还没连上 WeLink，连上后再发' : '还没在 WeLink 上和私聊助理说过话：先私聊它一句，之后就能收到提醒' });
          this.note('out', body, 'failed');
          return false;
        }
        this.note('out', body, kind);
      }
      return true;
    }).catch(() => false);
    return this.outbox;
  }
  // 手机问的那句答完（或没答上）：把回答发回原对话。
  // silent：关助理时停下的这一问只撤掉待回、不往手机发（R66）。
  // awaitLate：这一问判了没答上、助理还在等后台的迟到回答；迟到回答补回（item.lateAnswer）时按同一路径补发一次，发过即删、不重试。
  settle(item, { silent = false, awaitLate = false } = {}) {
    let p = item && this.state().pending[item.id];
    const late = !p && item?.state === 'done' && !!item.lateAnswer && this.lateRoutes.has(item.id);
    if (late) { p = this.lateRoutes.get(item.id); this.lateRoutes.delete(item.id); }
    if (!p) return;
    if (late && (!this.active() || p.bind !== this.bindKey())) { this.note('out', '迟到的答复没补发：手机对话已关闭或换了绑定', 'stale'); return; }
    if (!late) this.update(cur => { const pending = { ...cur.pending }; delete pending[item.id]; return { pending }; });
    if (silent) return;
    if (p.entry && ((p.botBinding || '') !== (this.a.bot?.state?.()?.bindingId || '') ||
        (!this.canReplyBot(p.botOwner, p.entry) && (p.botGroup || !this.deferredDirectOwner(p.botOwner, p.entry))))) {
      this.note('out', '手机助理已关闭或已换绑定，未发送之前的回答', 'stale'); return;
    }
    if (awaitLate && item.state === 'error') {
      for (const [id, r] of this.lateRoutes) if (this.now() - r.failedAt > 31 * 60000) this.lateRoutes.delete(id); // 助理最多等 30 分钟
      this.lateRoutes.set(item.id, { bind: this.bindKey(), ...p, failedAt: this.now() }); // 收问时没记绑定的（私聊）按此刻的算
    }
    const text = item.state === 'done' ? (late ? LATE_REPLY_HEAD + '\n\n' : '') + (item.phoneText || item.a) : '这句没答上：' + short(item.error || '原因不明', 120) + '。可以再说一次。';
    const kind = item.state === 'done' ? 'answer' : 'error';
    const lateOpts = late ? { noQueue: true } : {};
    // 受控群聊问的只回原群（带 quoteMessageId），绝不回落到私聊或专用群。
    if (p.botGroup) {
      if (this.viaBot() && p.entry) {
        const replyOpts = { ...lateOpts, ...(p.quoteMessageId ? { quoteMessageId: p.quoteMessageId } : {}) };
        void this.sendBot(text, kind, p.entry, replyOpts);
      } else {
        this.note('out', text, 'failed');
      }
      return;
    }
    // 私聊里问的只回私聊：答完前改回了专用群，这条不往群里发（群里的人看不到上下文，也可能不止本人），只记一行。
    if (p.entry) { if (this.viaBot()) void this.sendBot(text, kind, p.entry, lateOpts, p.botOwner); else this.note('out', text, 'failed'); return; }
    // 在旧群里问的，回答生成期间换了群：不发到新群（新群的人看不到上下文，也可能不止本人），只记一行。
    const now = this.bindKey();
    if (!p.group && String(p.bind || '').startsWith('group|') && now.startsWith('group|') && p.bind !== now) { this.note('out', text, 'failed'); return; }
    // 回落期间在群里问的：回答回到群里（私聊助理这时多半还没恢复）。
    void this.send(text, kind, p.group || '', p.me || '');
  }

  // ---- 盯会话 ----
  watch(id, { baseline = null, title = '', why = '' } = {}) {
    this.update(cur => ({ watches: { ...cur.watches, [id]: { at: this.now(), baseline, title, why } } }));
    this.sync();
  }
  // 没开手机对话时（5.6.2）：盯着的会话做完或卡住改弹电脑桌面通知；「没盯的会话卡住」只推手机，电脑上 Hub 本身已有提示。
  async watchTick() {
    const phone = this.active();
    if (this.watching || (!phone && !Object.keys(this.state().watches).length)) return;
    this.watching = true;
    try {
      const p = { ...this.settings(), ...(phone ? {} : { pushWatched: true, pushStuck: false }) }, now = this.now();
      let ack = 0; const ackGroups = new Set(); const ackBotGroups = new Map();
      this.update(cur => {
        const pending = { ...cur.pending };
        for (const [id, x] of Object.entries(pending)) {
          if (now - x.at > 30 * 60000) delete pending[id];
          else if (!x.acked && now - x.at > ACK_MS) {
            pending[id] = { ...x, acked: true };
            if (x.entry && ((x.botBinding || '') !== (this.a.bot?.state?.()?.bindingId || '') || !this.canReplyBot(x.botOwner, x.entry))) continue;
            if (x.botGroup && x.entry) ackBotGroups.set(x.groupId || String(x.entry.tsid || x.entry), x.entry);
            else if (x.group) ackGroups.add(x.group);
            else ack += 1;
          }
        }
        return { pending };
      });
      if (ack) void this.send('收到，正在处理…', 'ack');
      for (const g of ackGroups) void this.send('收到，正在处理…', 'ack', g);
      for (const entry of ackBotGroups.values()) void this.sendBot('收到，正在处理…', 'ack', entry, { isSystem: true });
      const tools = this.a.tools, st = this.state();
      const watches = { ...st.watches }, stuck = { ...st.stuck }, dropped = new Set();
      if (tools) {
        const rows = tools.rows({ closed: 0 }), byId = new Map(rows.map(r => [r.id, r]));
        for (const [id, w] of Object.entries(watches)) {
          if (now - w.at > WATCH_TTL_MS) { dropped.add(id); continue; }
          const r = byId.get(id);
          if (!r || r.state === 'running') continue;
          if (r.state === 'stuck') { if (p.pushWatched) await this.pushStuck(r, stuck); continue; }
          const final = tools.lastFinal(id);
          if (final && final.id !== w.baseline && String(final.text || '').trim()) {
            dropped.add(id);
            if (p.pushWatched) void this.tell(`「${r.title}」这一轮答完了：\n${clip(plain(final.text), 600)}`, 'done', r);
          }
        }
        const idle = typeof this.deps.systemIdleSeconds === 'function' ? Number(this.deps.systemIdleSeconds()) : Infinity;
        if (p.pushStuck && idle >= AT_DESK_S) for (const r of rows) if (r.state === 'stuck' && !watches[r.id]) await this.pushStuck(r, stuck);
        for (const id of Object.keys(stuck)) if (byId.get(id)?.state !== 'stuck') delete stuck[id];
      }
      // 期间助理可能又盯上了别的会话：以最新状态为底，只删这一轮处理掉的。
      this.update(cur => { const next = { ...cur.watches }; for (const id of dropped) if (next[id] && next[id].at <= (watches[id]?.at ?? Infinity)) delete next[id]; return { watches: next, stuck }; });
    } finally { this.watching = false; }
  }
  // 推给用户：手机对话开着发手机群，没开发到提醒总线（桌面通知、桌宠）。
  tell(text, kind, r) {
    if (this.active()) return this.send(text, kind, this.peekChannel() === 'group-fallback' ? this.settings().groupId : ''); // 回落期间发群
    const cut = text.indexOf('\n');
    return this.a.bus?.publish({ id: `session-${kind}:${r.id}:${this.now()}`, kind: 'session', notify: true, title: cut < 0 ? text : text.slice(0, cut), text: cut < 0 ? '' : text.slice(cut + 1) });
  }
  async pushStuck(r, stuck) {
    if (stuck[r.id]) return;
    stuck[r.id] = this.now();
    const screen = await this.a.tools.screen(r.id);
    const tail = (screen || []).filter(l => l.trim()).slice(-10).join('\n');
    void this.tell(`「${r.title}」卡住了，在等你：\n${r.waitingText || tail || '（看不到终端画面）'}\n\n直接回我怎么处理就行，例如「${short(r.title, 10)} 选 1」或「先停下」。`, 'stuck', r);
  }

  // ---- 设置页用 ----
  // 本人确认过的助手：本人账号、群、助手账号三项都一致才算；换号、换群、换助手自动失效。
  assistantPinned(groupId, account, me) {
    const pin = this.settings().assistantPin, norm = v => String(v || '').trim().toLowerCase();
    return !!(pin && me && norm(account) && norm(pin.account) === norm(account) && String(pin.groupId) === String(groupId) && welinkAccount.same(pin.owner, me));
  }
  // 本人在「手机」页点「这是我的小微助手」：点的那一刻重新查一次成员，和页面上显示的账号一致才记。
  async confirmAssistant({ groupId = '', account = '' } = {}) {
    const gid = String(groupId || '').trim(), shown = String(account || '').trim();
    if (!gid || !shown) throw new Error('请先点「查看群成员」');
    if (gid !== String(this.settings().groupId || '').trim()) throw new Error('这个群还没接通，请先点「接通」再确认');
    const live = await this.checkGroup(gid), a = live.assistant;
    if (!a || a.account !== shown) throw new Error('群成员和刚才显示的不一样了，请重新点「查看群成员」');
    if (a.kind === 'employee') throw new Error('这是工号形态的账号（同事、外包或合作方），不能确认为助手');
    const owner = live.owner, current = typeof this.a.currentUid === 'function' ? this.a.currentUid() : owner;
    if (!owner || !current || !welinkAccount.same(owner, current)) throw new Error('WeLink 登录账号刚变过，请重新点「查看群成员」');
    if (gid !== String(this.settings().groupId || '').trim()) throw new Error('绑定的群刚变过，请重新点「查看群成员」');
    this.a.setPhoneAssistantPin({ owner, groupId: gid, account: a.account, at: this.now() });
    return this.checkGroup(gid);
  }
  async checkGroup(groupId = this.settings().groupId) {
    if (!groupId) throw new Error('请先填群 ID');
    const r = await this.a.welink(['im', 'query-group-member', '--group-id', String(groupId)], { timeoutMs: 20000, priority: 'phone' });
    const strict = welink.groupMembersStrict(r);
    const members = strict.ok ? strict.members : welink.groupMembers(r.stdout);
    if (!members.length && r.code !== 0) throw new Error(short(r.stderr || r.stdout || '没查到群成员', 160));
    let me = ''; try { me = await this.me(); } catch { /* 没登录也能看成员 */ }
    if (!me && typeof this.a.currentUid === 'function') me = this.a.currentUid() || '';
    const seeds = new Map();
    for (const m of members) {
      const clean = Identity.cleanSeedName(m.name, m.account);
      if (m.account && clean) seeds.set(m.account, clean);
    }
    let resolvedEntries = null;
    if (members.some(m => m.account && !seeds.has(m.account))) {
      const res = await Identity.resolveNames({
        run: (args, opts) => this.a.welink(args, { ...opts, priority: 'phone' }),
        cacheDir: this.a.dir,
        identity: me,
        accounts: members.map(m => m.account).filter(Boolean),
        seeds,
        now: this.now(),
        maxCalls: 8,
        budgetMs: 25000,
      }).catch(() => null);
      resolvedEntries = res?.entries || null;
    }
    const labelOf = m => Identity.formatContactName(m.account, { seed: m.name, names: resolvedEntries }).text;
    const desktop = this.desktopAccountFor(me);
    const isSelf = m => isOwnAccount(m.account, me, this.ownIds(me, desktop), { desktopAccount: desktop });
    // 回传判定只认当前在线的登录账号，不用缓存的旧账号，也不认「额外属于我的账号」（那份只用来收消息，填错会把同事当成本人）。
    const live = typeof this.a.currentUid === 'function';
    if (live && !this.a.currentUid()) { try { await this.a.auth?.check?.({ force: true, refresh: false }); } catch { /* 下面按未确认登录处理 */ } }
    const uid = live ? this.a.currentUid() : me;
    const isLogin = m => !!uid && isOwnAccount(m.account, uid, [], { desktopAccount: this.desktopAccountFor(uid) });
    const others = members.filter(m => !isLogin(m)), only = strict.ok && uid && members.length === 2 && others.length === 1 ? others[0] : null;
    const kind = only ? assistantAccountKind(only.account) : '';
    const assistant = only ? { account: only.account, name: String(only.name || '').trim() || Identity.lookupEntry(resolvedEntries, only.account)?.name || '', kind,
      confirmed: kind !== 'employee' && this.assistantPinned(groupId, only.account, uid) } : null;
    // 回传文件的唯一判定，页面的「成员没问题」也用它：成员列表完整，且恰好只有本人，或恰好是本人 + 本人亲手确认过的那个助手账号。
    const selfOnly = Boolean(strict.ok && uid && members.length - others.length === 1 && (others.length === 0 || assistant?.confirmed));
    // 变化即失效：完整名单和确认时对不上，就删掉那次确认；人再变回来也要重新点。
    const pin = this.settings().assistantPin;
    if (strict.ok && uid && pin && String(pin.groupId) === String(groupId) && !assistant?.confirmed) this.a.setPhoneAssistantPin?.(null);
    const note = selfOnly ? (assistant ? `群里只有你和已确认的助手「${assistant.name || assistant.account}」，可以回传图片和文件。` : '群里只有你自己，可以回传图片和文件。')
      : !strict.ok ? '群成员没查完整，暂时不能回传图片和文件，请稍后再点「查看群成员」。'
        : !uid ? '还没确认 WeLink 登录账号，请先确认 WeLink 已登录，再点「查看群成员」。'
          : !others.length ? `群里有 ${members.length} 个成员记录，和「只有你自己」对不上，暂时不能回传图片和文件。`
          : assistant ? (kind === 'employee' ? `另一个成员 ${labelOf(only)} 是工号形态的账号（同事、外包或合作方），不能当作助手，不会往这个群回传图片和文件。` : '群里除了你还有 1 个账号，确认它是你的小微助手后才能回传图片和文件。')
            : `群里有 ${members.length} 个成员（${(members.filter(m => !isSelf(m)).length ? members.filter(m => !isSelf(m)) : others).map(labelOf).slice(0, 5).join('、')}）。别人也能看到 Hub 发的回答，建议先把同事移出群。`;
    const check = { at: this.now(), groupId: String(groupId), count: members.length, names: members.map(labelOf).slice(0, 10), ok: selfOnly, selfOnly, assistant, note, v: 2, owner: uid || '' };
    this.save({ groupCheck: check });
    return check;
  }
  // 上次查到的成员结果：旧版记的（只按人数判断）不再显示；换号、换群、改过确认后，旧的「成员没问题」作废。
  validGroupCheck(check, uid) {
    if (!check || check.v !== 2 || !uid || !welinkAccount.same(check.owner, uid)) return null;
    const a = check.assistant;
    return a && a.confirmed !== (a.kind !== 'employee' && this.assistantPinned(check.groupId, a.account, uid)) ? null : check;
  }
  status() {
    // 设置页显示的额外账号只给当前已确认登录账号名下的那份（换号后不把前一个人的号回填进表单）。
    const p0 = this.settings(), st = this.state(), uid = typeof this.a.currentUid === 'function' ? this.a.currentUid() : '';
    const p = { ...p0, extraIds: D.ownExtraIds({ phone: p0 }, uid || String.fromCharCode(0)) }; delete p.extraIdsOwner; delete p.assistantPin;
    return { settings: p, transport: this.transport(p), channel: this.peekChannel(p), bot: this.a.bot?.status() || null, active: this.active(), lastPollAt: st.lastPollAt, lastOkAt: st.lastOkAt, lastError: st.lastError, log: st.log.slice(0, 15),
      watching: Object.entries(st.watches).map(([id, w]) => ({ id, title: w.title, at: w.at })), pending: Object.keys(st.pending).length, groupCheck: this.validGroupCheck(st.groupCheck, uid) };
  }
}

module.exports = { assistantAccountKind, POLL_MS, POLL_INTERVAL_MIN_SEC, POLL_INTERVAL_MAX_SEC, PHONE_RATE_BACKOFF_MS, normalizePollIntervalSec, PhoneChannel, LATE_REPLY_HEAD, DEFAULT_PHONE, PREFIX, PHONE_NOTE, PHONE_NOTE_FULL, NON_TEXT_HINT, GROUP_COMMANDS_HELP, GROUP_PRIVATE_CMD_DENIED, GROUP_PRIVATE_COMMANDS, WELCOME, plain, chunks, normalizeExtraIds, validateExtraIds, isOwnAccount };
