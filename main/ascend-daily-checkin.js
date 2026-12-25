'use strict';

// 模型网关每日自动签到（2026-12-09，Token 页后端第 1 步）：网关每天签到送 $1～$10 额度，同事们原来要自己配定时脚本。
// 只对「本机已经在用这个网关的 key」的用户生效（领过免费 key 或手填过网关 key），没用过的人不会被悄悄注册或登录。
// 节奏：每天本地 08:05–08:35 之间错开去签（网关不是零点换日，见 core/checkin-day.js；8:05 后才开机的启动 2 分钟后签）；按本地自然日记 lastCheckinDate；当天没签过时，先用一次免登录的 GET /api/status 判断内网通不通，通了才开无头 Edge 签到；
// 每天最多尝试 MAX_TRIES 次、两次间隔至少 RETRY_GAP_MS，失败静默退避、不弹窗不报错（网关单点登录短时连续 5–6 次会 429）。
// 开关默认开，Token 页可关（setAuto）；状态落盘在数据目录 token-channels/ascend.json，不含 key、cookie 或令牌。
const fs = require('node:fs');
const path = require('node:path');

const MAX_TRIES = 2;
const RETRY_GAP_MS = 45 * 60_000;
const FIRST_DELAY_MS = 2 * 60_000; // 启动后等 2 分钟再看，不和启动抢资源
const OFFLINE_RETRY_MS = 30 * 60_000; // 当天还没签、内网不通时，半小时后再单发一次探测
const TICK_MS = OFFLINE_RETRY_MS; // 兼容旧名
// 怠速零开销（12-09 全队红线）：不轮询。没开自动签到、或本机没在用网关 key 时不挂任何定时器；
// 在用时只挂一个一次性定时器，指向「下一次真正要做事」的时刻（重试间隔到点、内网恢复后的下一次探测、或次日早上），做完再按需挂下一个。
const SPREAD_MS = 30 * 60_000; // 各台电脑在 08:05 后的半小时里错开
// 待确认（网关说签过，但不是今天的）：另给 2 次复查，不占失败重试次数；最后一次放到网关一定已换日之后。
const MAX_RECHECKS = 2;
const RECHECK_GAP_MS = 90 * 60_000;
const STATE_V = 1;
const BALANCE_COOLDOWN_MS = 10 * 60_000;
const MANUAL_COOLDOWN_MS = 60_000;
const REACH_TIMEOUT_MS = 5_000;

const { localDate, gatewayDayAtLeast, openAt, sureAt, dayOf, isToday } = require('../core/checkin-day');
const minuteSpread = day => parseInt(require('node:crypto').createHash('sha256').update(require('node:os').hostname() + '|' + day).digest('hex').slice(0, 8), 16) % SPREAD_MS;
function stateFile(dataDir) { return path.join(dataDir, 'token-channels', 'ascend.json'); }
const DEFAULTS = Object.freeze({ auto: true, lastCheckinDate: '', tryDate: '', tries: 0, lastTryAt: 0, lastAwardQuota: null, lastAwardDate: '',
  balanceQuota: null, usedQuota: null, balanceAt: 0, lastCode: '', lastManualAt: 0, balanceCode: '', v: STATE_V, pendingDate: '', pendingAt: 0, rechecks: 0 });
function readState(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(dataDir), 'utf8').replace(/^\uFEFF/, ''));
    const out = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS)) {
      if (!raw || !Object.prototype.hasOwnProperty.call(raw, k)) continue;
      const v = raw[k], d = DEFAULTS[k];
      if (d === null ? (v === null || Number.isFinite(v)) : typeof v === typeof d) out[k] = v;
    }
    out.auto = raw && raw.auto !== false;
    // 旧版本零点后就去签，会把网关前一天的「已签过」记成今天：签的时候网关不能确定已到那一天的，重新打开再查一次。
    if (raw && raw.v !== STATE_V) {
      const day = out.lastCheckinDate, at = Math.max(out.lastTryAt, out.lastManualAt);
      const paid = out.lastAwardDate === day && localDate(at) === day && at >= openAt(at);
      if (day && out.lastCode !== 'checkin_disabled' && !paid && gatewayDayAtLeast(at) < day) {
        out.lastCheckinDate = '';
        if (out.lastAwardDate === day) out.lastAwardDate = '';
        if (out.tryDate === day) { out.tryDate = ''; out.tries = 0; }
      }
      out.v = STATE_V;
    }
    return out;
  } catch { return { ...DEFAULTS }; }
}
function writeState(dataDir, value) {
  const file = stateFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

// 本机是否有一键领取的免费 key（只认来源标记，不按同网关地址猜：部门付费 key 不该被拉去签到，审查 P0-1/P1-1）。
// 只读两个小 JSON，不加载网关模块。
function defaultHasAccount(dataDir) { return require('../core/token-free-source').hasFreeSourceOnDisk(dataDir); }
// 内网连通：免鉴权的 /api/status，5 秒内回 2xx 就算通。不带任何凭据，不触发登录限流。
async function defaultReachable({ fetchImpl = globalThis.fetch } = {}) {
  try {
    const origin = new URL(require('../core/api-gateway').DEFAULT_BASE_URL).origin;
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), REACH_TIMEOUT_MS);
    try { const r = await fetchImpl(origin + '/api/status', { signal: c.signal }); return !!(r && r.ok); }
    finally { clearTimeout(t); }
  } catch { return false; }
}

// 当前实例（主进程只建一个）：领 key 成功后由别的模块 poke 一下，让它重新判断要不要挂定时器。
let current = null, factory = null;
// 主进程登记「用到时才建」的工厂：领到 key 等事件 poke 时才建调度实例（启动时没免费 key 就一直不建）。
function setFactory(fn) { factory = typeof fn === 'function' ? fn : null; }
function poke(reason = 'poke') { try { const c = current || (factory ? factory() : null); return c ? c.nudge(reason) : null; } catch { return null; } }
// 启动时的轻量判断（只读本地小文件）：有免费 key 且没关自动签到，才值得建调度。
function shouldStart(dataDir) { try { return readState(dataDir).auto !== false && defaultHasAccount(dataDir); } catch { return false; } }

// 待确认时给用户看的一句（Token 页、立即签到共用）。
const pendingText = mode => (mode === 'auto' ? '网关还没到新的一天，稍后自动再签' : '网关还没到新的一天，请稍后再点一次签到');

function createAscendCheckin({ dataDir, hasAccount = null, reachable = defaultReachable, account = null, now = Date.now,
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, clearTimer = t => clearTimeout(t),
  onChange = () => {}, logger = console, spread = minuteSpread } = {}) {
  if (!dataDir) throw new Error('dataDir required');
  const run = account || (opts => require('./ascend-free-key').accountCheckin({ logger, ...opts }));
  const owns = hasAccount || (() => defaultHasAccount(dataDir));
  const free = () => require('./ascend-free-key');
  let state = readState(dataDir), timer = null, running = null, stopped = false;
  const save = () => { try { writeState(dataDir, state); } catch (e) { logger.warn?.('[ascend-checkin] 状态写盘失败：' + (e && e.code || e)); } };
  const usd = q => free().quotaToUsd(q);
  // 今天待确认：网关说签过了，但还不是今天的。
  const pendingToday = () => state.pendingDate === localDate(now()) && state.lastCheckinDate !== state.pendingDate;
  // 开窗前手动点出来的待确认不算复查起点：08:05 后照常去签。
  const inRecheck = () => pendingToday() && state.pendingAt >= openAt(now());
  const rechecksUsed = () => (state.tryDate === localDate(now()) ? state.rechecks : 0);
  function recheckAt() {
    const today = localDate(now()), next = Math.max(state.pendingAt, state.lastTryAt) + RECHECK_GAP_MS;
    return rechecksUsed() >= MAX_RECHECKS - 1 ? Math.max(next, sureAt(today) + 5 * 60_000 + spread(today)) : next;
  }

  function view() {
    const today = localDate(now());
    return {
      auto: state.auto,
      today: state.lastCheckinDate === today,
      // 'auto' = 稍后会自动再签；'manual' = 自动签到关着或复查次数用完，要用户再点一次
      pending: !pendingToday() ? '' : state.auto && !(inRecheck() && rechecksUsed() >= MAX_RECHECKS) ? 'auto' : 'manual',
      awardedUsd: state.lastAwardDate === today && state.lastAwardQuota != null ? usd(state.lastAwardQuota) : null,
      balanceUsd: state.balanceQuota != null ? usd(state.balanceQuota) : null,
      usedUsd: state.usedQuota != null ? usd(state.usedQuota) : null,
      balanceAt: state.balanceAt || 0,
      lastDate: state.lastCheckinDate || '',
      lastTryAt: state.lastTryAt || 0,
      triesToday: state.tryDate === today ? state.tries : 0,
      code: state.lastCode || '',
      balanceCode: state.balanceCode || '',
      running: !!running,
    };
  }
  const emit = () => { try { onChange(view()); } catch { /* 界面不在也没关系 */ } };

  // 把一趟 accountCheckin 的结果记进状态（自动、手动共用）。
  function absorb(r, { checkin }) {
    const today = localDate(now());
    // 网关未开放时保留当天的调度标记。之后若手动复查失败，不能把它抹成“今天已签”。
    const disabled = state.lastCode === 'checkin_disabled';
    const confirmed = state.lastCheckinDate === today && !disabled;
    if (checkin && disabled && state.lastCheckinDate !== today) state.lastCheckinDate = '';
    if (r && r.ok) {
      if (r.account) { state.balanceQuota = r.account.quota; state.usedQuota = r.account.usedQuota; state.balanceAt = now(); state.balanceCode = ''; }
      const c = r.checkin;
      if (checkin && c) {
        if (c.done) {
          const mine = confirmed || isToday(c, now());
          // 额度按签到记录的日期记：手机上先签过的也有金额；签到网关前一天的，不算今天的到账。
          if (c.quota != null && (!c.already || dayOf(c))) { const day = dayOf(c); if (!confirmed || day >= today || !day) { state.lastAwardQuota = c.quota; state.lastAwardDate = mine ? today : day; } }
          if (mine) { state.lastCheckinDate = today; state.pendingDate = ''; }
          else { if (state.lastCheckinDate === today) state.lastCheckinDate = ''; state.pendingDate = today; state.pendingAt = now(); }
          state.lastCode = '';
        } else if (c.enabled === false) {
          state.lastCheckinDate = today;
          state.lastCode = confirmed ? '' : 'checkin_disabled';
        }
        else state.lastCode = c.code || 'failed';
      }
    } else if (checkin) state.lastCode = (r && r.code) || 'failed';
    else state.balanceCode = (r && r.code) || 'failed';
    if (checkin && disabled && state.lastCheckinDate === today && !r?.checkin?.done) state.lastCode = 'checkin_disabled';
    save();
  }

  // 余额和签到共用浏览器，但读余额的结果不能当作签到回执。
  function request(checkin) {
    const promise = (async () => {
      let r;
      try { r = await run({ checkin }); } catch { r = { ok: false, code: 'failed' }; }
      absorb(r, { checkin });
      return r;
    })().finally(() => { running = null; emit(); });
    running = { checkin, promise };
    return promise;
  }

  function autoSkip() {
    if (running) return 'running';
    state = readState(dataDir);
    const today = localDate(now());
    if (stopped || !state.auto) return 'off';
    if (state.lastCheckinDate === today) return 'done';
    if (now() < openAt(now())) return 'early';
    if (inRecheck()) return rechecksUsed() >= MAX_RECHECKS ? 'exhausted' : now() < recheckAt() ? 'backoff' : owns() ? '' : 'no_account';
    if (state.tryDate === today && state.tries >= MAX_TRIES) return 'exhausted';
    if (state.tryDate === today && now() - (state.lastTryAt || 0) < RETRY_GAP_MS) return 'backoff';
    return owns() ? '' : 'no_account';
  }

  // 探测内网期间可能退出、关闭开关、移除账号，或由别的入口完成签到。
  async function tick(reason = 'timer') {
    let skipped = autoSkip();
    if (skipped) return { ran: false, skipped };
    if (!(await reachable())) return { ran: false, skipped: 'offline' };
    skipped = autoSkip();
    if (skipped) return { ran: false, skipped };
    const today = localDate(now());
    // 先记「今天试过一次」再开 Edge：中途崩了也不会在下次启动时连着再试。
    if (state.tryDate !== today) { state.tryDate = today; state.tries = 0; state.rechecks = 0; }
    if (inRecheck()) state.rechecks += 1; else state.tries += 1;
    state.lastTryAt = now(); save();
    const r = await request(true);
    logger.info?.(`[ascend-checkin] 自动签到（${reason}）：${r && r.ok && r.checkin && r.checkin.done ? (pendingToday() ? '网关还没到今天，待确认' : '完成') : '未成 ' + state.lastCode}`);
    return { ran: true };
  }

  // 「立即签到」不受每日自动次数限制，1 分钟内重复点只回状态。
  async function checkinNow() {
    while (running && !running.checkin) await running.promise;
    // 旧窗口可能仍显示已被移除的免费来源。关闭自动签到不影响有账号的手动操作。
    if (stopped || !owns()) return { ...view(), ok: false, code: 'unavailable', message: '未执行签到，请确认模型网关账号仍可用。' };
    let r;
    if (running) r = await running.promise;
    else {
      state = readState(dataDir);
      if (now() - (state.lastManualAt || 0) < MANUAL_COOLDOWN_MS) return { ...view(), ok: false, code: 'cooldown', message: '距离上次尝试不足 1 分钟，请稍后重试。' };
      state.lastManualAt = now(); save();
      r = await request(true);
    }
    const c = r && r.checkin;
    // 手动点出待确认：定时器可能已指到明天，按复查时刻重挂。
    if (timer && pendingToday()) arm();
    if (r && r.ok && c && c.done && pendingToday()) return { ...view(), ok: false, code: 'pending_day', already: false, message: pendingText(view().pending) };
    const ok = !!(r && r.ok && c && (c.done || c.enabled === false));
    const code = ok ? (!c.done && c.enabled === false ? 'checkin_disabled' : '') : r?.code || c?.code || 'failed';
    return { ...view(), ok, code, message: ok ? '' : r?.message || free().MESSAGES[code] || free().MESSAGES.failed,
      already: !!(c && c.already) };
  }

  // 刷新余额：10 分钟内读过就直接回缓存（force 也至少隔 1 分钟），每次都要开一趟无头 Edge。
  async function refreshBalance({ force = false } = {}) {
    state = readState(dataDir);
    const age = now() - (state.balanceAt || 0);
    if (age < (force ? MANUAL_COOLDOWN_MS : BALANCE_COOLDOWN_MS)) return { ...view(), ok: true, cached: true };
    const r = await (running ? running.promise : request(false));
    if (r && r.ok && r.account) return { ...view(), ok: true };
    return { ...view(), ok: false, code: (r && r.code) || 'failed', message: (r && r.message) || '未读到余额，请稍后重试。' };
  }

  function setAuto(enabled) {
    state = readState(dataDir);
    state.auto = !!enabled; save(); emit();
    if (state.auto) nudge('auto-on'); else if (timer) { clearTimer(timer); timer = null; }
    return view();
  }

  // 下一次该醒的时刻；null = 不需要任何定时器。
  function nextWakeMs() {
    if (stopped || !state.auto || !owns()) return null;
    const t = now(), today = localDate(t);
    const slot = ms => openAt(ms) + spread(localDate(ms)) - t;
    const d = new Date(t); d.setHours(36, 0, 0, 0);
    const tomorrow = slot(d.getTime());
    if (state.lastCheckinDate === today) return tomorrow;
    if (t < openAt(t)) return slot(t);
    if (inRecheck()) return rechecksUsed() >= MAX_RECHECKS ? tomorrow : lastSkip === 'offline' ? Math.max(OFFLINE_RETRY_MS, recheckAt() - t) : Math.max(1_000, recheckAt() - t);
    if (state.tryDate === today && state.tries >= MAX_TRIES) return tomorrow;
    if (state.tryDate === today && t - (state.lastTryAt || 0) < RETRY_GAP_MS) return Math.max(1_000, (state.lastTryAt || 0) + RETRY_GAP_MS - t);
    return lastSkip === 'offline' ? OFFLINE_RETRY_MS : 1_000;
  }
  let lastSkip = '';
  function arm(firstMs = null) {
    if (timer) { clearTimer(timer); timer = null; }
    state = readState(dataDir);
    const wake = nextWakeMs();
    if (wake == null) return null;
    const ms = firstMs != null ? Math.max(firstMs, wake) : wake;
    timer = setTimer(async () => {
      timer = null;
      try { const r = await tick('timer'); lastSkip = r && r.skipped || ''; }
      catch (e) { logger.warn?.('[ascend-checkin] 本次出错（已忽略）：' + (e && e.message || e)); lastSkip = 'offline'; }
      arm();
    }, ms);
    return ms;
  }
  function schedule(ms) { return arm(ms); }
  // 启动：只做一次本地判断（不触网），需要时挂一个一次性定时器，首次至少等 FIRST_DELAY_MS，不和启动抢资源。
  function start() { stopped = false; return arm(FIRST_DELAY_MS); }
  function stop() { stopped = true; if (timer) clearTimer(timer); timer = null; }
  // W3 刚登录成功、刚领到 key、开关刚打开：重新判断一次（仍受每日次数与间隔限制），没在用网关就仍然什么都不挂。
  function nudge(reason = 'nudge') { if (stopped) return null; lastSkip = ''; return arm(3_000); }
  const armed = () => !!timer;
  // 领 key 时网关页面已经顺手签过到（claimed.checkin）：直接入账，不再 3 秒后另起一趟无头浏览器去签（审查 R2 P1-B）。
  // 签成或今天已签过：记下日期与首签金额，定时器改指次日早上；签到的是网关前一天的，按待确认处理；没签成的，交给 nudge 按正常节奏重试。
  function recordCheckin(checkin) {
    if (!checkin || !(checkin.done || checkin.enabled === false)) return nudge('claim');
    state = readState(dataDir);
    absorb({ ok: true, checkin }, { checkin: true });
    emit();
    return arm();
  }

  const api = { tick, checkinNow, refreshBalance, setAuto, view, start, stop, nudge, armed, recordCheckin };
  current = api;
  return api;
}

module.exports = { createAscendCheckin, poke, setFactory, shouldStart, readState, writeState, stateFile, localDate, defaultHasAccount, defaultReachable,
  pendingText, MAX_TRIES, MAX_RECHECKS, RECHECK_GAP_MS, SPREAD_MS, RETRY_GAP_MS, FIRST_DELAY_MS, TICK_MS, OFFLINE_RETRY_MS, BALANCE_COOLDOWN_MS, MANUAL_COOLDOWN_MS };
