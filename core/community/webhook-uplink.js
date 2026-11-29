'use strict';
// 绿区匿名心跳上行（2026-11-29，第二阶段基座）：本机连不到收件机、但内源通畅时，把匿名心跳经群机器人发进一个私密群，
// 收件机再从群里读回来入库（main/community-webhook-collector.js）。机器人地址由内源上的收件配置下发（pulseWebhooks），没配就整段不动。
// 节奏（单个机器人每分钟有条数上限，全员不能挤在同一时刻）：
//   首次不紧贴开机：本次运行启动后 5–45 分钟内随机一刻；之后每 2–3 小时（再 ±15 分钟错峰）一次；
//   上次发出时间与退避截止时间存在 community/webhook-uplink.json，频繁重启 Hub 也不会每次开机都发；
//   被限流（HTTP 429、限流码或频控提示）或网络失败：静默退避，15 分钟起翻倍，最长 6 小时。
// 用户无感：不弹窗、不提示；失败只记在 status() 里。关掉社区统计 / 纯离线 / 收到刹车时调 abort()：立即中止在途请求、不再发。
const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('../atomic-write');
const { buildWebhookBody, pickWebhook } = require('./pulse-envelope');
const { readLimitedText } = require('./read-limited');

const FIRST_MIN_MS = 5 * 60 * 1000;
const FIRST_SPAN_MS = 40 * 60 * 1000;
const PERIOD_MIN_MS = 2 * 60 * 60 * 1000;
const PERIOD_SPAN_MS = 60 * 60 * 1000;
const PERIOD_JITTER_MS = 15 * 60 * 1000;
const BACKOFF_MIN_MS = 15 * 60 * 1000;
const BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8000;
const MAX_REPLY_BYTES = 16 * 1024;
const RATE_LIMIT_RE = /48503|频控|限流|频繁|too\s*many|rate\s*limit/i;

function createWebhookUplink({
  stateFile = '',
  fetchImpl = (...args) => globalThis.fetch(...args),
  now = Date.now, random = Math.random,
  timers = { setTimeout, clearTimeout },
  uuid = undefined,
  isAllowed = () => true,
  timeoutMs = REQUEST_TIMEOUT_MS,
  // 单测覆写：首次等待与之后的间隔（毫秒，固定值）。
  firstDelayMs = 0, periodMs = 0,
  logger = console,
  // 复审 Codex R07：本次运行的随机首发等待按单调时钟算（系统校时、时钟回拨都不影响）；单测可注入。
  // 注入了 now 而没注入它时跟着 now 走（老单测用假时钟推进）。
  monotonicNow = undefined,
} = {}) {
  const mono = typeof monotonicNow === 'function' ? monotonicNow : (now === Date.now ? () => Number(process.hrtime.bigint() / 1000000n) : now);
  const startedMono = mono();
  const firstDelay = firstDelayMs > 0 ? firstDelayMs : FIRST_MIN_MS + random() * FIRST_SPAN_MS;
  // 换算成「墙上时间」的首发时刻：始终是 现在 + 本次运行还要再等多久，校时后不会被锁在未来或过去。
  const firstAtWall = () => now() + Math.max(0, firstDelay - (mono() - startedMono));
  const pickGap = () => (periodMs > 0 ? periodMs : PERIOD_MIN_MS + random() * PERIOD_SPAN_MS + (random() * 2 - 1) * PERIOD_JITTER_MS);
  let gap = pickGap();
  let fails = 0, inFlight = null, epoch = 0;
  const controllers = new Set();
  let last = { ok: false, at: 0, reason: '还没发过', lastOkAt: 0 };

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const n = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
      return { lastSentAt: n(raw.lastSentAt), backoffUntil: n(raw.backoffUntil) };
    } catch { return { lastSentAt: 0, backoffUntil: 0 }; }
  }
  // 防时钟回拨 / 文件被改成未来时间把上行锁死（审查 Codex F09 / Claude P2-2）：上次发出时间在未来就当没发过（回到本次随机首发），
  // 退避截止超过最长退避就钳到最长退避。
  function repair(t = now()) {
    let changed = false;
    if (state.lastSentAt > t + 60 * 1000) { state.lastSentAt = 0; changed = true; if (last.lastOkAt > t + 60 * 1000) last.lastOkAt = 0; }
    if (state.backoffUntil > t + BACKOFF_MAX_MS) { state.backoffUntil = t + BACKOFF_MAX_MS; changed = true; }
    if (changed) save();
  }
  let state = stateFile ? load() : { lastSentAt: 0, backoffUntil: 0 };
  repair();
  if (state.lastSentAt) last.lastOkAt = state.lastSentAt;
  function save() {
    if (!stateFile) return;
    try { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); writeFileAtomic(fs, stateFile, JSON.stringify(state) + '\n'); } catch { /* 存不下：本次运行内照样按内存节流 */ }
  }

  // 下一次允许发出的时刻（不含退避）：重启后即使早已过了间隔，也要先等本次运行的随机首发时刻（早高峰全员开机不扎堆）。
  const dueAt = () => { const f = firstAtWall(); return state.lastSentAt ? Math.max(state.lastSentAt + gap, f) : f; };
  function backoff(reason) {
    fails += 1;
    const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.min(10, fails - 1));
    state.backoffUntil = now() + wait; save();
    last = { ...last, ok: false, at: now(), reason };
    return wait;
  }

  async function send(url, body, my) {
    const ctl = new AbortController();
    controllers.add(ctl);
    const t = timers.setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal, redirect: 'error', cache: 'no-store' });
      let text = '', tooBig = false;
      try { text = await readLimitedText(res, MAX_REPLY_BYTES); } catch (e) { tooBig = !!(e && e.code === 'BODY_TOO_LARGE'); }
      if (my !== epoch) return { ok: false, aborted: true };
      let json = null; try { json = JSON.parse(text); } catch { /* 不是 JSON */ }
      const obj = json && typeof json === 'object' && !Array.isArray(json) ? json : null;
      const code = obj ? (obj.code ?? obj.errcode ?? obj.errorCode) : undefined;
      const msg = obj ? String(obj.message ?? obj.msg ?? obj.errmsg ?? '') : '';
      if (res.status === 429 || RATE_LIMIT_RE.test(String(code ?? '')) || RATE_LIMIT_RE.test(msg)) return { ok: false, limited: true, reason: `限流（HTTP ${res.status}${code != null ? ` / ${code}` : ''}）` };
      if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
      // 只有「HTTP 成功 + 正文是 JSON 对象 + 业务码明确为 0」才算发出（审查 Codex F05 / Claude P2-1）：
      // 代理登录页、空正文、空对象、code:200 之类一律按失败退避，免得以为发出去了其实没有。
      if (tooBig) return { ok: false, reason: '回复过大' };
      if (!obj) return { ok: false, reason: '回复不是 JSON（可能被代理拦成网页）' };
      if (String(code) !== '0') return { ok: false, reason: code == null ? '回复缺少业务码' : `机器人返回 ${String(code).slice(0, 16)}` };
      return { ok: true };
    } catch (e) {
      if (my !== epoch) return { ok: false, aborted: true };
      return { ok: false, reason: ctl.signal.aborted ? `${Math.round(timeoutMs / 1000)} 秒内没有回复` : `连不上（${(e && e.cause && e.cause.code) || (e && e.message) || ''}）` };
    } finally { timers.clearTimeout(t); controllers.delete(ctl); }
  }

  // 到点且允许时发一条；不到点、在退避、没地址都直接返回 { sent:false, reason }。不抛错。
  async function maybeSend(pulse, urls) {
    const list = Array.isArray(urls) ? urls.filter(Boolean) : [];
    if (!list.length) return { sent: false, reason: 'no-webhooks' };
    if (!isAllowed()) return { sent: false, reason: 'disabled' };
    if (inFlight) return inFlight;
    const t = now();
    repair(t);
    if (t < state.backoffUntil) return { sent: false, reason: 'backoff', until: state.backoffUntil };
    if (t < dueAt()) return { sent: false, reason: 'not-due', at: dueAt() };
    const body = buildWebhookBody(pulse, { now, ...(uuid ? { uuid } : {}) });
    if (!body) return { sent: false, reason: 'bad-pulse' };
    const url = pickWebhook(list, pulse && pulse.iid);
    const my = epoch;
    inFlight = (async () => {
      const r = await send(url, body, my);
      if (r.aborted || my !== epoch || !isAllowed()) return { sent: false, reason: 'aborted' };
      if (r.ok) {
        fails = 0; state = { lastSentAt: now(), backoffUntil: 0 }; gap = pickGap(); save();
        last = { ok: true, at: now(), reason: '', lastOkAt: now() };
        return { sent: true };
      }
      const wait = backoff(r.reason || '发送失败');
      logger.info?.(`[community-uplink] 本次没发出（${r.reason}），${Math.round(wait / 60000)} 分钟后再试`);
      return { sent: false, reason: r.limited ? 'limited' : 'failed', detail: r.reason, retryInMs: wait };
    })().finally(() => { inFlight = null; });
    return inFlight;
  }

  function abort() {
    epoch += 1;
    for (const ctl of controllers) ctl.abort();
  }

  return { maybeSend, abort, status: () => ({ ...last, ...state, fails, dueAt: dueAt() }), hasSent: () => last.lastOkAt > 0, _inFlight: () => inFlight };
}

module.exports = { createWebhookUplink, FIRST_MIN_MS, FIRST_SPAN_MS, PERIOD_MIN_MS, PERIOD_SPAN_MS, PERIOD_JITTER_MS, BACKOFF_MIN_MS, BACKOFF_MAX_MS, RATE_LIMIT_RE };
