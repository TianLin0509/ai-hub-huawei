'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { authFailed, parseJson, READ_ONLY } = require('./welink');
const Cooldown = require('./welink-cooldown');

const WELINK_INTERVAL_MS = 3000;
const WELINK_COOLDOWN_MS = Cooldown.LADDER_MS[0];
const WELINK_RATE_RETRIES = 2;
const WELINK_RATE_LIMITED = 'WELINK_RATE_LIMITED';
const MESSAGE_ROUND_EXPIRED = 'WELINK_MESSAGE_ROUND_EXPIRED';
const PRIORITY = Object.freeze({ phone: 0, user: 1, background: 2 });
const context = new AsyncLocalStorage();
// 要按加长冷却等的只有后台取数；登录状态不占这条限流额度，照短的等，免得长冷却期间误显示登录异常。
const longWait = job => job.priority === PRIORITY.background && Cooldown.countsForRecovery(job.args);
const SIGN_MISSING = /missing\s+required\s+fields\s*\(\s*sign/i;
// 只看失败的 im 命令：成功返回的正文是聊天内容，里面可能有人贴了同样的字。
const loginLostResult = (args, result) => args[0] === 'im' && Number(result?.code || 0) !== 0 && !rateLimited(result)
  && (SIGN_MISSING.test(`${result.stdout || ''}\n${result.stderr || ''}`) || authFailed(`${result.stdout || ''}\n${result.stderr || ''}`));
// 登录失效期间停哪些：im 全停，别的命令只停后台的；本人点「发送」的那一条和续期自带的那条照常放行。
const pausedByLost = job => !job.options.authBusyId && !job.options.credLock?.credLockId && (job.args[0] === 'im' ? !(job.options.sendUser && job.priority === PRIORITY.user) : longWait(job));
// 沿用限流的错误码：各处取数遇到它都会停在这一轮、保留已有内容、下轮接着取。loginLost 用来区分提示文字。
const lostError = () => Object.assign(new Error(Cooldown.LOST_TEXT), { code: WELINK_RATE_LIMITED, loginLost: true });
const REQUEUE = Symbol('requeue'); // 后台请求遇冷却：放回队列让出执行位，手机和本人操作先走
const withWelinkPriority = (priority, run) => context.run({ ...context.getStore(), priority }, run);
const withWelinkCaller = (caller, run) => context.run({ ...context.getStore(), caller }, run);
// 失败流水的一句话原因（没装 / 超时 / 网络不通）；认不出就留空，界面仍写「调用未完成」。
function failureReason(value) {
  const code = String(value?.code || '');
  const text = `${code} ${value?.message || ''} ${value?.stderr || ''}`;
  if (code === 'ENOENT' || /ENOENT|not recognized|不是内部或外部命令|command not found/i.test(text)) return '本机没装 WeLink 命令行工具';
  if (code === 'ETIMEDOUT' || value?.killed || /timed? ?out|超时/i.test(text)) return '超时';
  if (/ECONN|ENOTFOUND|EAI_AGAIN|ENETUNREACH|network/i.test(text)) return '网络不通';
  return '';
}
function rateLimited(result) {
  if ([result?.code, result?.status, result?.statusCode].some(code => String(code) === '429')) return true;
  const business = value => value && typeof value === 'object' && ([value.code, value.resultCode, value.status, value.statusCode, value.error_code, value.error?.code, value.error?.error_code].some(code => String(code) === '429') || business(value.error));
  if (business(result)) return true;
  for (const line of String(result?.stdout || '').split(/\r?\n/)) { try { if (business(JSON.parse(line))) return true; } catch {} }
  try { if (business(JSON.parse(String(result?.stdout || '')))) return true; } catch {}
  return result?.code != null && Number(result.code) !== 0 && /\b(?:status|HTTP(?:\/\d(?:\.\d)?)?)\s*[:=]?\s+429\b/i.test(String(result.stdout || '') + '\n' + String(result.stderr || ''));
}
// 要签名的真实查询：只算 im 的只读命令。
const isSignedQuery = args => args?.[0] === 'im' && READ_ONLY.im.includes(args[1]);
// 真的查成功了：退出码 0、是 JSON，顶层和 data / result / error 各层都没报业务错误或限流。不看消息正文。
function signedQueryOk(result) {
  if (!result || Number(result.code) !== 0 || rateLimited(result)) return false;
  const raw = parseJson(result.stdout);
  if (!raw) return false;
  const bad = (v, depth) => {
    if (!v || typeof v !== 'object' || Array.isArray(v) || depth > 3) return false;
    if (v.ok === false || v.success === false) return true;
    for (const code of [v.code, v.resultCode, v.error_code]) if (code !== undefined && code !== null && code !== '' && !['0', '200', 'IM.0000'].includes(String(code))) return true;
    for (const status of [v.status, v.statusCode]) if (Number(status) >= 400) return true;
    return bad(v.data, depth + 1) || bad(v.result, depth + 1) || bad(v.error, depth + 1);
  };
  return !bad(raw, 0);
}
const exempt = args => args[0] === '--version' || args.includes('--help') || args[0] === 'auth' && args[1] === 'login';
// Exchange commands have not hit rate limits in the observed account. Bypass
// request spacing for these verified commands, but share cooldown and retries.
const EXCHANGE_COMMANDS = new Set(['mail list', 'mail get', 'mail autodiscover', 'calendar list']);

class WelinkGate {
  constructor({ now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), onMinute = () => {}, blackboard = null, minIntervalMs = WELINK_INTERVAL_MS } = {}) {
    this.now = now; this.sleep = sleep; this.onMinute = onMinute;
    this.blackboard = blackboard;
    this.minIntervalMs = this.clampIntervalMs(minIntervalMs);
    this.queue = []; this.lastStart = -Infinity; this.pausedUntil = 0; this.localPausedUntil = 0; this.running = false;
    this.urgentUntil = 0; this.cool = null; // pausedUntil = 后台等到几点；urgentUntil = 手机和本人操作等到几点；cool = 本进程自己的限流记录
    this.minute = null; this.counts = new Map(); this.timer = null;
  }
  clampIntervalMs(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return WELINK_INTERVAL_MS;
    return Math.max(WELINK_INTERVAL_MS, Math.min(30000, Math.round(n)));
  }
  setMinIntervalMs(ms) {
    this.minIntervalMs = this.clampIntervalMs(ms);
    return this.minIntervalMs;
  }
  syncPausedUntil(shared) {
    if (this.now() >= this.localPausedUntil) this.localPausedUntil = 0;
    this.pausedUntil = Math.max(this.localPausedUntil, Cooldown.pausedUntil(shared?.cooldown, true));
    this.urgentUntil = Math.max(this.localPausedUntil ? Cooldown.pausedUntil(this.cool, false) : 0, Cooldown.pausedUntil(shared?.cooldown, false));
    return this.pausedUntil;
  }
  untilFor(job) { return longWait(job) ? this.pausedUntil : Math.min(this.pausedUntil, this.urgentUntil); }
  clearLocalCooldown() { this.pausedUntil = 0; this.localPausedUntil = 0; this.urgentUntil = 0; this.cool = null; }
  record(args, limited) {
    const minute = Math.floor(this.now() / 60000);
    if (this.minute !== null && this.minute !== minute) this.flush();
    this.minute = minute;
    // Only command names, never flags, parameters or CLI output.
    const command = args.slice(0, 2).filter(x => /^[a-z][a-z-]*$/.test(x)).join(' ');
    const counts = this.counts.get(command) || { requests: 0, rateLimited: 0 };
    if (limited) counts.rateLimited += 1; else counts.requests += 1;
    this.counts.set(command, counts);
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = null; this.flush(); }, Math.max(1, (minute + 1) * 60000 - this.now()));
      this.timer.unref?.();
    }
  }
  flush() {
    clearTimeout(this.timer); this.timer = null;
    if (this.counts.size) {
      try { this.onMinute({ minute: this.minute, commands: [...this.counts].map(([command, counts]) => ({ command, ...counts })) }); } catch { /* Diagnostics never affect requests. */ }
      this.counts.clear();
    }
    this.minute = null;
  }
  run(args, execute, options = {}) {
    const caller = options.caller || context.getStore()?.caller || (options.priority === 'phone' || context.getStore()?.priority === 'phone' ? 'phone' : 'assistant');
    // 持有续期租约（黑板 authBusyId 或跨进程 credLockId）的命令绕过本进程 FIFO 队列，
    // 避免被排在前面的普通查询阻塞导致 150s 队头死锁或脱离 ALS 重入自死锁（2026-12-20 P0-1 R2 + P1-3）。
    const priority = PRIORITY[options.priority || context.getStore()?.priority || 'user'] ?? PRIORITY.user;
    if (exempt(args) || options.authBusyId || options.credLock?.credLockId || EXCHANGE_COMMANDS.has(args.slice(0, 2).join(' '))) return this.executeJob({ args, execute, options, caller, priority: PRIORITY.user }, false); // 走别的接口，冷却按短的算
    return new Promise((resolve, reject) => {
      this.queue.push({ args, execute, options, caller, priority, resolve, reject });
      void this.drain();
    });
  }
  // 后台冷却还剩超过第一级：不干等（会占住刷新流程，本人点刷新也得跟着等），直接按限流收工，下一轮接着取。
  dropPausedBackground() {
    if (this.pausedUntil - this.now() <= WELINK_COOLDOWN_MS) return;
    this.queue = this.queue.filter(job => {
      if (!longWait(job)) return true;
      job.reject(Object.assign(new Error('WeLink 限流，后台取数留到下一轮'), { code: WELINK_RATE_LIMITED })); return false;
    });
  }
  lostState() { const shared = this.blackboard?.read(); return (shared ? shared.loginLost : this.lost) || null; }
  loginLost() { const s = this.lostState(); return Cooldown.isLost(s) ? s : null; } // 连续失败、还没有一次查询成功
  lostPaused() { return (this.loginLost()?.until || 0) > this.now(); }
  resetLoginLost(options = {}) { this.lost = options.clear || !this.lost ? null : { ...this.lost, until: 0 }; this.blackboard?.resetLoginLost?.(options); }
  dropLost() {
    if (!this.queue.some(pausedByLost) || !this.lostPaused()) return;
    this.queue = this.queue.filter(job => { if (!pausedByLost(job)) return true; job.reject(lostError()); return false; });
  }
  readyAt(job) { return Math.max(this.lastStart + this.minIntervalMs, this.untilFor(job)); }
  // 等到排在最前的请求可以走。后台冷却可能长达几分钟：分小段等，中途来了手机或本人请求能马上接上。
  async wait(job, deadline = Infinity) {
    const delay = Math.min(this.readyAt(job), deadline) - this.now();
    if (delay > 0) await this.sleep(longWait(job) && this.untilFor(job) > this.now() ? Math.min(1000, delay) : delay);
  }
  check(job) {
    if (Number.isFinite(job.options.deadline) && this.now() >= job.options.deadline)
      throw Object.assign(new Error('本轮消息取数已到时限，下轮继续'), { code: MESSAGE_ROUND_EXPIRED });
  }
  expireQueued() {
    this.queue = this.queue.filter(job => {
      try { this.check(job); return true; } catch (error) { job.reject(error); return false; }
    });
  }
  async executeJob(job, queued) {
    const bypassCooldown = exempt(job.args), background = longWait(job);
    for (let attempt = 0; attempt <= WELINK_RATE_RETRIES; attempt += 1) {
      const shared = this.blackboard?.read();
      if (shared) this.syncPausedUntil(shared);
      if (queued && background && this.now() < this.pausedUntil) return REQUEUE;
      while (!bypassCooldown && this.now() < this.untilFor(job)) {
        this.check(job);
        const until = Math.min(this.untilFor(job), job.options.deadline ?? Infinity);
        await this.sleep(this.blackboard ? Math.min(1000, until - this.now()) : until - this.now());
        if (this.blackboard) this.syncPausedUntil(this.blackboard.read());
      }
      this.check(job);
      if (queued) this.lastStart = this.now();
      this.record(job.args, false);
      const execute = async () => {
        // Recheck after acquiring the shared lease: another process may have
        // hit 429 while this job was waiting for its command to finish.
        const state = this.blackboard?.read();
        const authBlocked = Boolean(state?.authBusy && (!job.options.authBusyId || state.authBusy.id !== job.options.authBusyId));
        const coolUntil = bypassCooldown ? 0 : Cooldown.pausedUntil(state?.cooldown, background);
        if (coolUntil > this.now() || authBlocked) return { deferred: true, requeue: queued && background && coolUntil > this.now(), until: Math.max(coolUntil, authBlocked ? this.now() + 75 : 0) };
        const probeGap = queued && this.loginProbeAt ? this.loginProbeAt + this.minIntervalMs : 0; // 等锁期间扫码那边刚查过一条：也隔够最小间隔
        if (probeGap > this.now()) return { deferred: true, until: probeGap };
        if (pausedByLost(job) && this.lostPaused()) throw lostError();
        this.check(job);
        if (job.options.signal?.aborted) throw Object.assign(new Error('操作已取消'), { code: 'ABORT_ERR' });
        await job.options.beforeRun?.();
        this.check(job);
        if (job.options.authAutomatic && state?.auth.state === 'signed_out') throw Object.assign(new Error('已退出 WeLink 登录，请手动登录后继续'), { code: 'WELINK_SIGNED_OUT' });
        const conservativeRead = state?.policy.groupReadMode === 'conservative_30s' && job.args[0] === 'im' && job.args[1] === 'query-history-message' && job.args.includes('--group-id');
        const readAfter = conservativeRead && state.lastGroupReadAt ? state.lastGroupReadAt + state.policy.conservativeIntervalSec * 1000 : 0;
        if (readAfter > this.now()) return { deferred: true, until: readAfter };
        if (conservativeRead) this.blackboard?.update(s => { s.lastGroupReadAt = this.now(); });
        const started = this.now(), auth = job.args[0] === 'auth' && ['login', 'logout'].includes(job.args[1]);
        const manageAuthBusy = auth && !job.options.authBusyId;
        const skipStats = job.args[0] === '--version' || job.args.includes('--help');
        if (manageAuthBusy) this.blackboard?.setAuthBusy(job.caller, job.args);
        try {
          const result = await job.execute();
          const status = rateLimited(result) ? 'rate_limited' : authFailed(String(result?.stdout || '') + '\n' + String(result?.stderr || '')) ? 'auth_error' : Number(result?.code || 0) ? 'error' : 'ok';
          const lost = loginLostResult(job.args, result), loginOk = status === 'ok' && isSignedQuery(job.args) && signedQueryOk(result);
          if (lost) this.lost = Cooldown.onLost(this.lost, this.now()); else if (loginOk) this.lost = null;
          if (!skipStats) this.blackboard?.record({ caller: job.caller, args: job.args, durationMs: this.now() - started, status, loginLost: lost, loginOk, ...(status === 'error' ? { reason: failureReason(result) } : {}) });
          if (auth && job.args[1] === 'logout' && status === 'ok') this.blackboard?.setAuth({ state: 'signed_out' });
          return { result };
        } catch (error) {
          if (!skipStats) this.blackboard?.record({ caller: job.caller, args: job.args, durationMs: this.now() - started, status: rateLimited(error) ? 'rate_limited' : 'error', reason: failureReason(error) });
          throw error;
        } finally { if (manageAuthBusy) this.blackboard?.clearAuthBusy(); }
      };
      let outcome;
      do {
        this.check(job);
        try { outcome = this.blackboard ? await this.blackboard.withLock(job.caller, job.args, execute, { deadline: job.options.deadline, signal: job.options.signal }) : await execute(); }
        catch (error) { this.check(job); throw error; }
        // 排队等别的调用方登录 / 冷却时也认「取消」（2026-12-09，#668）：以前这里只认时限，扫码这类没时限的请求被取消后
        // 仍在这里空转到对方结束（最长 6 分钟），「重新生成二维码」一直等着它收尾，界面停在「生成中…」。
        if (outcome.requeue) return REQUEUE;
        if (outcome.deferred && job.options.signal?.aborted) throw Object.assign(new Error('操作已取消'), { code: 'ABORT_ERR' });
        if (outcome.deferred) { this.check(job); await this.sleep(Math.max(1, Math.min(1000, Math.min(outcome.until, job.options.deadline ?? Infinity) - this.now()))); }
      } while (outcome.deferred);
      const result = outcome.result;
      if (bypassCooldown) return result;
      if (!rateLimited(result)) {
        if (this.cool && Number(result?.code || 0) === 0 && Cooldown.countsForRecovery(job.args)) this.cool = Cooldown.onOk(this.cool);
        return result;
      }
      this.record(job.args, true);
      // 黑板刚记下这次限流：等级以黑板为准（恢复计数含其他进程的成功）；黑板用不了时才用本进程自己的。
      const board = this.blackboard?.read()?.cooldown;
      this.cool = board?.lastLimitedAt && this.now() - board.lastLimitedAt < 5000 ? { ...board } : Cooldown.onLimited(this.cool, this.now());
      this.localPausedUntil = this.cool.until;
      this.syncPausedUntil(this.blackboard?.read());
      // 后台取数：偶发一次限流，让出执行位、等第一级冷却后再试一次；连着撞就收工，下一轮接着取。
      if (queued && background && !job.retried && this.pausedUntil - this.now() <= WELINK_COOLDOWN_MS) { job.retried = true; return REQUEUE; }
      if (queued && background || attempt === WELINK_RATE_RETRIES)
        throw Object.assign(new Error('WeLink 限流，请稍后重试'), { code: WELINK_RATE_LIMITED });
    }
  }
  // 本人扫码期间，登录命令占着本机的锁最长 5 分钟，排队的查询轮不到：只放一条轻查询直接走。
  // 照样隔 3 秒、限流冷却中就不发（返回 null，等登录命令结束再核对），撞到限流也照记。
  async runDuringLogin(args, execute) {
    const cooling = () => { this.syncPausedUntil(this.blackboard?.read()); return this.now() < Math.min(this.pausedUntil, this.urgentUntil); };
    if (this.loginProbe || cooling()) return null;
    this.loginProbe = true;
    try {
      const gap = this.lastStart + this.minIntervalMs - this.now();
      if (gap > 0) await this.sleep(gap);
      if (cooling()) return null;
      this.lastStart = this.loginProbeAt = this.now(); this.record(args, false);
      const result = await execute();
      if (!rateLimited(result)) return result;
      this.record(args, true);
      this.cool = Cooldown.onLimited(this.cool, this.now()); this.localPausedUntil = this.cool.until; this.syncPausedUntil(this.blackboard?.read());
      this.blackboard?.record({ caller: 'assistant', args, durationMs: 0, status: 'rate_limited' });
      return null;
    } finally { this.loginProbe = false; }
  }
  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        this.expireQueued();
        if (!this.queue.length) break;
        this.syncPausedUntil(this.blackboard?.read());
        this.dropLost(); // 先于限流：两样同时发生时，提示重新登录才有用
        this.dropPausedBackground();
        if (!this.queue.length) break;
        // Select after waiting so phone/user requests can overtake queued background work.
        this.queue.sort((a, b) => a.priority - b.priority);
        await this.wait(this.queue[0], Math.min(...this.queue.map(job => job.options.deadline ?? Infinity)));
        this.expireQueued();
        if (!this.queue.length) continue;
        this.queue.sort((a, b) => a.priority - b.priority);
        if (this.now() < this.readyAt(this.queue[0])) continue;
        const job = this.queue.shift();
        try {
          const result = await this.executeJob(job, true);
          if (result === REQUEUE) this.queue.unshift(job); else job.resolve(result);
        } catch (error) { job.reject(error); }
      }
    } finally { this.running = false; }
  }
}

let shared;
function sharedWelinkGate(options) { return shared || (shared = new WelinkGate({ blackboard: require('./welink-blackboard').sharedBlackboard(), ...options })); }
module.exports = { WelinkGate, sharedWelinkGate, withWelinkPriority, withWelinkCaller, rateLimited, isSignedQuery, signedQueryOk, WELINK_INTERVAL_MS, WELINK_COOLDOWN_MS, WELINK_RATE_RETRIES, WELINK_RATE_LIMITED, MESSAGE_ROUND_EXPIRED };
