'use strict';
const W = require('./welink');
const Cooldown = require('./welink-cooldown');
const CredLock = require('./welink-cred-lock');
const CHECK_MS = 5 * 60000, RETRY_MS = 10 * 60000, SCAN_LIMIT = 2;
// 已提示扫码后仍每 30 分钟悄悄试一次（2026-11-06）：夜里 WeLink 桌面端没开、早上开了，Hub 自己就续上，不用等人点。
// 一出二维码就立刻停，不打扰；提示只发一次。
const SLOW_RETRY_MS = 30 * 60000;
// 认不出登录状态时（Q-1106-07：1.0.20 自动刷新令牌那一瞬间可能只输出进度行，如「Token refresh complete」）：
// 隔 1.5 秒再查一次；仍认不出、而 10 分钟内确认过在线，就先按在线继续取数，1 分钟后再核对——不因一句没见过的输出停掉整轮取数。
const UNKNOWN_RETRY_MS = 1500, ONLINE_GRACE_MS = 10 * 60000;
// 和 welink.js 共用一张「要重新登录」的说法表（含 1.0.20 的 Not logged in / Token expired and refresh token invalid）。
const authFailure = text => W.authFailed(text);
// Issue #21：令牌过期但可自动续（loginState 的 refreshable）时，跑这条最轻的只读查询让 welink-cli 自己用刷新令牌续上。
// 只读、可重复（取数里同一条命令），不出二维码；auth login 是扫码登录，不能拿来续这种令牌。
const TOUCH_ARGS = ['im', 'query-recent-conversation', '--count', '1'];
const TOUCH_TIMEOUT_MS = 30000;
// 返工 r1：认不出原因的续期失败最多容忍连续 3 次（每次间隔约 5 分钟的例行检查），之后按过期提示扫码。
const REFRESH_FAIL_LIMIT = 3;
// 只保留失败诊断，不把状态输出中的凭据带到 auth.json 或界面。
const safeDiagnostic = text => String(text || '').replace(/((?:token|ticket|secret|password|authorization)\w*["']?\s*[:=]\s*)[^\r\n]+/gi, '$1***')
  .replace(/\bBearer\s+\S+/gi, 'Bearer ***').trim().slice(0, 300);
// Same recognition as the manual login panel (welink.loginNeedsScan): block-character QR art, data URI,
// image path, URL, plus the fixed prompt lines of welink-cli 1.0.14 (Q-1021-14).
const needsScan = text => W.loginNeedsScan(text);
// 自动续期没成功时说清卡在哪（2026-11-21）：1.0.20 续期要先向本机 WeLink 桌面端取签名，桌面端没开或登录在另一台电脑，
// 续期就转成要扫码。以前只说「自动续期没成功，点这里扫码」，同事以为令牌坏了；其实把桌面端开起来，Hub 半小时内自己续上。
const PC_CAUSES = new Set(['pc', 'pc-busy', 'pc-version', 'other-device']);
// 失败输出是不是「取不到本机桌面端签名」一类（2026-12-20 黄区真机：只有一行「Error: Response missing required fields (sign/nonce/timestamp).」，
// 不带「Please run: welink-cli auth login」，authFailure 认不出）。
const signBlocked = text => { const cause = W.loginDiagnosis(text); return !!cause && PC_CAUSES.has(cause.id); };
// 在别的电脑登录、这台被挤下线（12-22 两次）：welink-cli 只报缺签名，桌面端没登也是同一句，所以详情里写「多半」。
const KICKED_TITLE = 'WeLink 在别的电脑登录了，要用就在这里重新登录';
const KICKED_TEXT = '没拿到登录签名，多半是你的账号正登录在另一台电脑上（同一时间只能登一台）。Hub 不会自动抢登录，只隔几分钟看一次是否恢复。要在这里用：先在这台电脑的 WeLink 桌面端登录本人账号，再点「重新登录」；桌面端登回来后多半会自己恢复，急用可点「重新检查」。';
const SIGN_MISSING = /missing\s+required\s+fields\s*\(\s*sign|sign\/nonce\/timestamp/i;
function renewHint(cause) {
  if (!cause) return null;
  const text = PC_CAUSES.has(cause.id)
    ? `${cause.title}。打开并登录这台电脑上的 WeLink 桌面端后，Hub 会在半小时内自动续上，不用扫码；急用可以现在扫码登录。`
    : `${cause.title}。${cause.next}`;
  return { id: cause.id, title: cause.title, text, line: cause.line };
}

// 统一状态文案（胶囊面板、助理页、分身页、蒸馏页共用同一口径）。
const WELINK_STATUS = Object.freeze({
  ONLINE: '已连接',
  RENEWING: '续期中',
  LOGIN: '要登录',
  VERIFYING: '待核对',
  MISSING_CLI: '没装命令行工具',
});
function welinkStatusView(data = {}) {
  const cliMissing = data.cliFound === false || data.cliMissing === true;
  if (cliMissing) return { kind: 'missing', label: WELINK_STATUS.MISSING_CLI, tone: 'warn' };
  const auth = data.auth || {};
  const login = auth.login || data.login || null;
  if (auth.state === 'online' && login?.ok !== false) return { kind: 'online', label: WELINK_STATUS.ONLINE, tone: 'ok' };
  if (data.loginFlow?.state === 'verifying') return { kind: 'login', label: WELINK_STATUS.VERIFYING, tone: 'warn' };
  if (auth.state === 'renewing') return { kind: 'renewing', label: WELINK_STATUS.RENEWING, tone: 'run' };
  return { kind: 'login', label: WELINK_STATUS.LOGIN, tone: 'warn' };
}

class AuthKeeper {
  constructor(a) {
    this.a = a; this.pending = null; this.controller = null; this.closed = false;
    this.current = { state: 'unknown', lastCheckAt: 0, lastAttemptAt: 0, lastRenewAt: 0, scanAttempts: 0, notified: false, login: null, error: '',
      ...a.read('auth.json', {}) };
    // The CLI account may have changed while Hub was stopped. Persisted login
    // is diagnostic history, not proof of identity in this process. Keep retry
    // counters/renewal history, but require a fresh read-only auth status check.
    if (['online', 'renewing'].includes(this.current.state)) this.current.state = 'unknown';
    this.current.login = null;
    this.current.lastCheckAt = 0;
    this.current.lastOkUid = null; // 重启后不拿旧的在线记录兜底
  }
  sharedState() {
    const auth = this.a.blackboard?.read().auth;
    if (auth?.state === 'signed_out') {
      this.controller?.abort();
      this.current = { ...this.current, state: 'signed-out', login: { ok: false, reason: 'expired', checkedAt: auth.updatedAt }, error: '', renewCause: null, lastOkUid: null, queryBlocked: 0, queryBlockedCause: null };
      this.dropVerifying();
    }
    return auth;
  }
  // 待核对期间别处退出了、换了账号：核对的那次登录已不作数，收起面板，自动再查也随之停下。
  dropVerifying() { if (this.a.loginFlow?.state === 'verifying') this.a.loginFlow = null; }
  status() { this.sharedState(); return { ...this.current }; }
  set(patch, { manual = false } = {}) {
    if (this.closed) return;
    if (!manual && this.sharedState()?.state === 'signed_out' && patch.state !== 'signed-out') return;
    this.current = { ...this.current, ...patch };
    // 真实查询取不到桌面端签名（queryBlocked）期间，任何路径（核对、续期、让路复核、宽限）都不能把状态写回「已连接」；
    // 只有一次真实轻查询成功、本人手动登录成功或本人退出才清掉标记。令牌维护流程照常走，只是状态显示为待处理。
    if (this.current.state === 'online' && this.current.queryBlocked) {
      const cause = this.current.queryBlockedCause || null;
      this.current = { ...this.current, state: 'unknown', renewCause: cause, error: cause?.text || this.current.error };
    }
    const saved = this.a.blackboard?.setAuth(this.current, { manual });
    if (saved === false && !manual) this.sharedState();
    this.a.write('auth.json', this.current);
    if (this.current.login?.ok && this.current.login.uid) this.a.phone?.accountSeen?.(String(this.current.login.uid)); // 换了人：助手确认作废
    this.a.changed();
  }
  online(login, renewed = false, manual = false) {
    // 本人在命令行窗口里登上了：不论是哪一页的刷新先发现，都收起「已在命令行窗口里启动」面板（审查 P2-3）。
    const flow = this.a.loginFlow;
    if (flow?.state === 'external' && !this.current.queryBlocked) this.a.loginFlow = { ...flow, state: 'ok' };
    // 扫码后在等核对（verify）的：标记还在就是真实查询还没成功过，光凭令牌有效不收起。
    if (!this.current.queryBlocked && (flow?.state === 'verifying' || flow?.state === 'failed' && flow.verify)) this.a.loginFlow = { ...flow, state: 'ok', error: '', cause: null, verify: null };
    this.set({ state: 'online', login, error: '', renewCause: null, lastCheckAt: this.a.now(), scanAttempts: 0, refreshFails: 0, notified: false, noticeId: '', lastOkAt: this.a.now(), lastOkUid: login?.uid || this.current.lastOkUid || null,
      ...(renewed ? { lastRenewAt: this.a.now(), renewedVia: 'cli' } : {}) }, { manual });
  }
  // 2026-12-20 绿区真机：auth status 一直说令牌有效，真实查询却全部取不到本机 WeLink 桌面端的签名（sign/nonce/timestamp），
  // 最常见是同一账号正登录在另一台电脑上。以前界面一直显示「已连接」，长期档案每 30 分钟静默失败、停了 22 天。
  // 由读查询在核对登录、重放仍失败后调用：转成「要处理」并给出白话原因；之后的定时核对要一次真实轻查询成功才恢复已连接。
  // 真实查询报缺签名、之后还没有一次成功：多半在别的电脑登着。偶发一次的，下一条查询成功就解除。这期间不自动登录、不碰用户目录那份。
  // 只认明确的缺签名；桌面端没开、超时等照常续期。换成别的登录错误，说明不是缺签名了，也解除；
  // 但缺签名是用户那份报的时，助理副本随后报「没登录、已过期」说明不了用户那份，不解除（否则又会自动登录，把另一台电脑挤下线）。
  noteQuery(args, result) {
    if (result?.signMissing) this.signMissing = this.userSignMissing = true; // 用户那份自己报的缺签名（welink-home.js 带出）
    if (args[0] !== 'im') return;
    const gate = require('./welink-gate'), text = `${result?.stdout || ''}\n${result?.stderr || ''}`;
    if (gate.isSignedQuery(args) && gate.signedQueryOk(result)) this.querySucceeded();
    else if (Number(result?.code || 0) !== 0 && !gate.rateLimited(result)) { if (SIGN_MISSING.test(text)) this.signMissing = true; else if (authFailure(text) && !this.userSignMissing) this.signMissing = false; }
  }
  querySucceeded() { this.signMissing = this.userSignMissing = false; this.signRenewFails = 0; }
  kicked() { return !!this.signMissing || !!this.current.queryBlocked && this.current.queryBlockedCause?.id === 'other-device'; }
  // 真实查询连续被拒、但不是缺签名：只说登录失效，自动续期照常。
  queryRejected() {
    if (this.closed || this.current.queryBlocked || ['signed-out', 'account-mismatch'].includes(this.current.state)) return false;
    const hint = { id: 'query-rejected', title: Cooldown.LOST_TEXT, text: 'WeLink 服务器没接受现在的登录，Hub 会自动续期再试；急用可点「重新登录」。' };
    this.set({ state: 'unknown', queryBlocked: this.a.now(), queryBlockedCause: hint, renewCause: hint, error: hint.text });
    return true;
  }
  queryBlocked(text) {
    const cause = W.loginDiagnosis(text);
    if (this.closed || !cause || !PC_CAUSES.has(cause.id) || ['signed-out', 'account-mismatch'].includes(this.current.state)) return false;
    // 取签名的连接一时断了，不等于在别的电脑登着：只说登录失效，自动续期照常。
    if (cause.id === 'other-device' && !SIGN_MISSING.test(text)) return this.queryRejected();
    // 不留原始输出行：查询输出里可能有聊天正文
    const hint = cause.id === 'other-device' ? { id: cause.id, title: KICKED_TITLE, text: KICKED_TEXT } : { id: cause.id, title: Cooldown.LOST_TEXT, text: `${cause.title}。请在这台电脑的 WeLink 桌面端登录本人账号，再点「重新登录」扫码；桌面端登回来后 Hub 最多 5 分钟也会自己恢复，急用可点「重新检查」。` };
    if (this.current.queryBlocked && this.current.state === 'unknown' && this.current.queryBlockedCause?.id === hint.id) return true;
    this.set({ state: 'unknown', queryBlocked: this.a.now(), queryBlockedCause: hint, renewCause: hint, error: hint.text });
    return true;
  }
  // 一次真实查询成功了（不论谁发的）：登录已恢复，清掉待处理标记，马上核对一次并接着取数。
  queryRecovered() {
    this.querySucceeded();
    if (this.closed || !this.current.queryBlocked || ['signed-out', 'account-mismatch'].includes(this.current.state)) return false;
    const uid = this.current.login?.ok ? this.current.login.uid : null;
    this.current = { ...this.current, queryBlocked: 0, queryBlockedCause: null };
    if (uid) this.online(this.current.login); else this.set({ renewCause: null, error: '' });
    this.a.welinkRecovered?.();
    return true;
  }
  // 扫了码、真实查询还没成功：沿用「令牌有效也不算数」的标记，之后哪条真实查询先成功都会清掉。cause 明确没登上的原因，没查通时为空。
  scanUnverified(login, cause = null) {
    if (login?.ok && this.wrongAccount(login, this.a.now(), { manual: true })) return false;
    const old = this.current.queryBlocked ? this.current.queryBlockedCause : null;
    const hint = cause?.id === 'verify-sign' ? { id: 'other-device', title: KICKED_TITLE, text: KICKED_TEXT } : cause ? { id: cause.id, title: cause.title, text: cause.next }
      : old || { id: 'verify-pending', title: '已扫码，暂时没核对上', text: '登录还没确认，Hub 会自动再查；急用可点「重新检查」。' };
    this.set({ state: 'unknown', queryBlocked: this.a.now(), queryBlockedCause: hint, renewCause: hint, error: hint.text, ...(login ? { login } : {}) }, { manual: true });
    return true;
  }
  // 返回 false：扫码的账号和电脑上的 WeLink 不是同一个，不算登上。
  manualSucceeded(login) {
    this.querySucceeded();
    if (this.wrongAccount(login, this.a.now(), { manual: true })) return false;
    this.a.welinkGate?.resetLoginLost?.({ clear: true });
    this.current = { ...this.current, queryBlocked: 0, queryBlockedCause: null }; // 本人刚登录过：先放行，再碰到取不到签名会重新标记
    this.online(login, false, true);
    return true;
  }
  // 换过工号（R32）：令牌有效但和 WeLink 桌面端当前账号不是同一个人，查询会被网关拒成「proxy failed」。
  // 这时不续期（续的还是旧账号），停下来请本人清除旧登录后扫码；同一对账号只提醒一次。
  wrongAccount(login, now, { manual = false } = {}) {
    let wrong = null;
    // 自动续期前的回执也能明确给出工号。没有工号时仍按原流程复核，不拿缓存推断。
    const checkUid = login?.ok || (login?.reason === 'refreshable' && login.uid);
    try { wrong = checkUid ? this.a.accountMismatch?.(login.uid) : null; } catch { wrong = null; }
    if (!wrong) return false;
    this.dropVerifying();
    const cause = { id: 'account-mismatch', title: wrong.text, text: `${wrong.text}。${wrong.next}`, client: wrong.client, cli: wrong.cli };
    const same = this.current.state === 'account-mismatch' && this.current.renewCause?.client === wrong.client && this.current.renewCause?.cli === wrong.cli;
    this.set({ state: 'account-mismatch', login: { ok: false, reason: 'account-mismatch', uid: login.uid, clientAccount: wrong.client, checkedAt: now }, error: '', renewCause: cause, lastCheckAt: now, lastOkUid: null,
      ...(same ? {} : { notified: false, noticeId: '' }) }, { manual });
    if (!this.current.notified) {
      const id = this.current.noticeId || 'welink-account-' + now;
      this.set({ noticeId: id });
      if (this.a.publish({ id, kind: 'welink-login', title: 'WeLink 命令行还登着旧账号', text: cause.text, at: now })) this.set({ notified: true });
    }
    return true;
  }
  // 本人在设置里点了「退出 WeLink 登录」（2026-11-19）：停掉自动续期，不发「续期没成功」提醒，等本人再扫码（manualSucceeded 会恢复）。
  signedOut() {
    this.querySucceeded();
    this.controller?.abort();
    this.set({ state: 'signed-out', queryBlocked: 0, queryBlockedCause: null, login: { ok: false, reason: 'expired', checkedAt: this.a.now() }, error: '', renewCause: null, scanAttempts: 0, notified: false, noticeId: '', lastOkUid: null, lastCheckAt: this.a.now() });
  }
  notifyScan() {
    if (this.closed || this.current.state !== 'needs-scan' || this.current.notified) return;
    const id = this.current.noticeId || 'welink-login-' + this.a.now();
    this.set({ noticeId: id });
    if (this.a.publish({ id, kind: 'welink-login', title: 'WeLink 自动续期没成功', text: this.current.renewCause?.text || '自动续期连续两次没完成；点右上角登录面板里的 WeLink 登录即可继续。', at: this.a.now() })) this.set({ notified: true });
  }
  close() { this.closed = true; this.controller?.abort(); }
  // 本人点了扫码登录：结束正在跑的自动续期登录命令，让本人的扫码马上开始（续期会按「没完成」收尾，不弹提示）。
  // yielded：这一轮核对已给本人让过路，之后本轮不再自己起 auth login（本人那次可能已失败收尾，但续期不该接着抢锁）。
  yieldToManual() { this.yielded = true; this.controller?.abort(); }
  // 本人正在扫码（waiting）或在命令行窗口里登录（external）：自动续期不起 auth login、不请员工助手代办（审查 P1-2）。
  manualActive() { return !!this.yielded || ['waiting', 'external'].includes(this.a.loginFlow?.state) || this.a.loginFlow?.state === 'verifying' && this.a.loginFlow.verify?.nextAt > 0; } // 还在自动再查时不另起续期
  // 员工助手代办 welink-cli 免密登录（2026-11-27，公司真机 probe 31/32）：GET 本机 3008 /v1/welinkcli/login，约 1 秒，
  // 用员工助手自己的身份跑 agent_login，不出二维码（仍要本机 WeLink 桌面端开着）。只在员工助手在线且已登录时试，30 分钟最多一次；
  // 之后用 auth status 复核，确认在线才算续上。返回 true 表示已续上。
  // 2026-12-11 实测：员工助手当前版本只写它自己的 agent 模式凭据，Hub 用的 welink-cli 复核仍是未登录，所以这条路暂时续不上；只保留后台尝试，前台登录不再提它。
  weclaw() { return this.a.weclaw || null; }
  async waitForPeerAuthBusy() {
    const bb = this.a.blackboard;
    if (!bb?.read) return;
    const pollMs = Math.max(5, Number(this.a.authLockPollMs ?? 150));
    const end = Date.now() + Math.max(pollMs, Number(this.a.authLockWaitMs ?? 15000));
    while (Date.now() < end) {
      if (this.closed || this.manualActive() || this.sharedState()?.state === 'signed_out') return;
      if (!bb.read()?.authBusy) return;
      await new Promise(r => setTimeout(r, pollMs));
    }
  }
  preserveUiState() {
    return this.current.state === 'needs-scan' || this.manualActive();
  }
  // 同行续期让路后的统一只读复核（2026-12-20 P0-1 R3）：无论复核超时抛错、退出码非 0 还是返回过渡输出，
  // 若界面当前已是 needs-scan 或用户正在手动登录，均保留原状态不覆写为 unknown。
  async recheckAfterPeerDefer({ early = false } = {}) {
    let after;
    try { after = await this.a.rawWelink(['auth', 'status']); }
    catch {
      if (this.closed || this.sharedState()?.state === 'signed_out') return;
      if (!early && !this.preserveUiState()) {
        this.set({ state: 'unknown', error: '其他进程正在续期 WeLink，复核超时，稍后自动重试' });
      }
      return;
    }
    if (!after || this.closed || this.sharedState()?.state === 'signed_out') return;
    const text = String(after.stdout || '') + '\n' + String(after.stderr || '');
    const confirmed = { ...W.loginState(text), checkedAt: this.a.now(), exitCode: after.code };
    if (after.code === 0 && confirmed.ok) {
      if (!this.wrongAccount(confirmed, this.a.now())) this.online(confirmed, false);
      return;
    }
    if (!early && !this.preserveUiState()) {
      this.set({ state: 'unknown', error: '其他进程正在续期 WeLink，稍后自动复核' });
    }
  }
  credLockOptions(op) {
    const custom = typeof this.a.credLockOptions === 'function' ? this.a.credLockOptions() : this.a.credLock;
    if (custom === false) return null;
    if (custom && typeof custom === 'object') {
      return {
        owner: 'assistant',
        op: Array.isArray(op) ? op.join(' ') : String(op || 'refresh'),
        now: () => this.a.now(),
        ...(this.a.authLockWaitMs ? { waitMs: Math.max(500, Number(this.a.authLockWaitMs)) } : {}),
        ...(this.a.authLockPollMs ? { pollMs: Math.max(5, Number(this.a.authLockPollMs)) } : {}),
        ...custom,
      };
    }
    if (this.a.blackboard?.dir) {
      return {
        lockDir: this.a.blackboard.dir,
        primaryCredFile: '',
        peerCredFiles: [],
        owner: 'assistant',
        op: Array.isArray(op) ? op.join(' ') : String(op || 'refresh'),
        now: () => this.a.now(),
        initialJitter: false,
        jitterMinMs: 0,
        jitterMaxMs: 0,
        ...(this.a.authLockWaitMs ? { waitMs: Math.max(500, Number(this.a.authLockWaitMs)) } : {}),
        ...(this.a.authLockPollMs ? { pollMs: Math.max(5, Number(this.a.authLockPollMs)) } : {}),
      };
    }
    return null;
  }
  async withAuthRenewal(op, fn) {
    const bb = this.a.blackboard;
    const runWithCredLock = async authBusyId => {
      const lockOpts = this.credLockOptions(op);
      if (!lockOpts) return { ran: true, value: await fn(authBusyId, null, null) };
      const res = await CredLock.withCredentialRefreshLock({
        ...lockOpts,
        onPeerFresh: lockOpts.onPeerFresh || (lockOpts.iso && lockOpts.home ? async () => {
          try {
            const H = require('./welink-home');
            return { adopted: !!H.syncFromGlobal({ iso: lockOpts.iso, home: lockOpts.home, force: true, env: lockOpts.env }).synced };
          } catch { return { adopted: false }; }
        } : null),
      }, async ({ lockId, lockFile } = {}) => fn(authBusyId, lockId || null, lockFile || null));
      if (res.reused) return { ran: false, deferredToPeer: true, reused: true, reason: res.reason };
      if (res.unavailable) return { ran: false, unavailable: true, errorCode: res.errorCode || 'unavailable' };
      if (res.timedOut) return { ran: false, lockBusy: true };
      return { ran: true, value: res.value };
    };
    if (!bb?.claimAuthBusyAsync && !bb?.claimAuthBusy) return runWithCredLock(null);
    const waitMs = Math.max(200, Number(this.a.authLockAcquireWaitMs ?? 5000));
    const claim = bb.claimAuthBusyAsync
      ? await bb.claimAuthBusyAsync('assistant', op, { ttlMs: 150000, waitMs })
      : bb.claimAuthBusy('assistant', op, { ttlMs: 150000 });
    if (!claim.ok) {
      if (claim.holder) {
        await this.waitForPeerAuthBusy();
        return { ran: false, deferredToPeer: true };
      }
      if (claim.unavailable) return { ran: false, unavailable: true, errorCode: claim.errorCode || 'unavailable' };
      return { ran: false, lockBusy: true };
    }
    try { return await runWithCredLock(claim.id); }
    finally { if (claim.id) bb.releaseAuthBusy(claim.id); }
  }
  async renewViaWeclaw(refresh, authBusyId = null) {
    const wf = this.weclaw();
    if (!wf) return false;
    try {
      if (!(await wf.usable('welink-login'))) return false;
      if (this.closed || this.manualActive() || (this.sharedState(), this.current.state === 'signed-out')) return false;
      const r = await wf.welinkLogin({ canProceed: () => !this.closed && !this.manualActive() && (this.sharedState(), this.current.state !== 'signed-out') });
      if (this.closed || (this.sharedState(), this.current.state === 'signed-out')) return false;
      if (!r.ok) { if (r.status !== 'throttled' && r.status !== 'cancelled') { wf.fail('welink-login', r.status); console.warn('[company-assistant] 员工助手代办 WeLink 登录没成功：' + r.status); } return false; }
      const after = await this.a.rawWelink(['auth', 'status'], authBusyId ? { authBusyId } : {});
      if (this.closed || (this.sharedState(), this.current.state === 'signed-out')) return false;
      const confirmed = { ...W.loginState(after.stdout + '\n' + after.stderr), checkedAt: this.a.now() };
      if (after.code !== 0 || !confirmed.ok) { wf.fail('welink-login', 'not-confirmed'); return false; }
      if (this.wrongAccount(confirmed, this.a.now())) return true;
      wf.succeed('welink-login');
      console.log('[company-assistant] WeLink 登录已由员工助手代办续上');
      this.online(confirmed, true);
      this.set({ renewedVia: 'weclaw' });
      if (refresh) queueMicrotask(() => { if (!this.closed) void this.a.refresh({ force: true }).catch(e => console.warn('[company-assistant] renew refresh', e.message)); });
      return true;
    } catch { return false; }
  }
  check({ force = false, known = null, refresh = true } = {}) {
    this.sharedState();
    // 本人正在扫码时不核对；在命令行窗口里登录（external）时照常核对（检测得到登上），只是不自己起 auth login（见 perform）。
    if (this.closed || this.a.loginFlow?.state === 'waiting') return Promise.resolve(this.status());
    if (this.pending) return this.pending;
    if (!force && this.current.lastCheckAt && this.a.now() - this.current.lastCheckAt < CHECK_MS) return Promise.resolve(this.status());
    this.yielded = false;
    this.pending = this.perform(known, refresh).finally(() => { this.pending = null; this.yielded = false; });
    return this.pending;
  }
  async perform(known, refresh) {
    const now = this.a.now();
    let login, verified = null;
    try {
      let result = known || await this.a.rawWelink(['auth', 'status']);
      // 能跑 auth status 就说明 welink-cli 已经装上：清掉之前「没找到 welink-cli」的记录，否则处在退出态或十分钟冷却里时
      // 下面会提前返回，界面一直停在「先装命令行工具」，装好了也扫不了码。
      if (this.current.login?.reason === 'missing') this.set({ error: '', login: { ok: false, reason: 'error', checkedAt: now } });
      if (this.sharedState()?.state === 'signed_out') return this.status();
      if (this.closed) return this.status();
      let text = result.stdout + '\n' + result.stderr;
      login = { ...W.loginState(text), checkedAt: now, exitCode: result.code };
      if (login.reason === 'unknown' && result.code === 0) {
        await new Promise(r => setTimeout(r, this.a.unknownRetryMs ?? UNKNOWN_RETRY_MS));
        if (this.closed) return this.status();
        result = await this.a.rawWelink(['auth', 'status']);
        if (this.sharedState()?.state === 'signed_out') return this.status();
        text = result.stdout + '\n' + result.stderr;
        login = { ...W.loginState(text), checkedAt: this.a.now(), exitCode: result.code };
      }
      // Issue #21 + P0-1：令牌过期但 CLI 说「下一条命令自动续」——先认领跨进程单链续期租约再跑只读查询并复核；已有同机进程在续期则让路等待后直接复核。
      if (login.reason === 'refreshable') {
        if (this.current.state === 'signed-out' || this.wrongAccount(login, now)) return this.status();
        let touch = null;
        const lockRes = await this.withAuthRenewal(TOUCH_ARGS, async (authBusyId, credLockId, credLockFile) => {
          const opt = {
            ...(authBusyId ? { authBusyId } : {}),
            ...(credLockId ? { credLock: { credLockId, ...(credLockFile ? { lockFile: credLockFile } : {}) } } : {}),
          };
          try { touch = await this.a.rawWelink(TOUCH_ARGS, { timeoutMs: TOUCH_TIMEOUT_MS, ...opt }); }
          catch (error) { touch = { code: -1, stdout: '', stderr: String(error?.message || error) }; }
          if (this.closed || this.sharedState()?.state === 'signed_out') return null;
          return this.a.rawWelink(['auth', 'status'], opt);
        });
        if (this.closed || this.sharedState()?.state === 'signed_out') return this.status();
        if (lockRes.deferredToPeer) {
          await this.recheckAfterPeerDefer();
          return this.status();
        }
        if (lockRes.unavailable || lockRes.lockBusy) {
          if (!this.preserveUiState()) {
            const msg = lockRes.unavailable ? '无法写入 WeLink 共享状态锁，已跳过本轮自动续期，请检查本机目录权限后重试' : 'WeLink 正在处理其他请求，稍后自动复核续期';
            this.set({ login: { ...login, reason: 'error', error: msg }, state: 'unknown', lastCheckAt: now, error: msg });
          }
          return this.status();
        }
        result = lockRes.value;
        if (!result || this.closed || this.sharedState()?.state === 'signed_out') return this.status();
        if (touch) verified = touch;
        text = result.stdout + '\n' + result.stderr;
        login = { ...W.loginState(text), checkedAt: this.a.now(), exitCode: result.code };
        if (login.reason === 'refreshable') {
          // 续了还是过期：CLI 报刷新令牌失效 / 要重新登录才算真过期（走原来的续期与扫码）；否则多半是网络一时不通，先不叫人扫码，稍后自动再查。
          // 返工 r1：认不出原因的续期失败连续 REFRESH_FAIL_LIMIT 次，也按过期处理、显示扫码——刷新令牌真失效而 CLI 措辞没认出来时，不能永远停在「稍后重查」。
          const touchText = String(touch?.stdout || '') + '\n' + String(touch?.stderr || '');
          const fails = (this.current.refreshFails || 0) + 1;
          if (authFailure(touchText) || fails >= REFRESH_FAIL_LIMIT) {
            login = { ...login, reason: 'expired', refreshable: false };
            this.set({ refreshFails: 0 });
          } else {
            login = { ...login, reason: 'error', error: `登录令牌到期，WeLink 这次没能自动续上（多半是网络一时不通），稍后自动重查（第 ${fails} 次，连续 ${REFRESH_FAIL_LIMIT} 次续不上会请你扫码）` };
            this.set({ refreshFails: fails });
          }
        }
      }
      // 本人正在命令行窗口里登录（external）时不沿用上次的「在线」：要等认得出状态、真查过才算。
      if (login.reason === 'unknown' && result.code === 0 && this.a.loginFlow?.state !== 'external' && this.current.lastOkUid && now - (this.current.lastOkAt || 0) < ONLINE_GRACE_MS) {
        this.set({ state: 'online', login: { ok: true, uid: this.current.lastOkUid, checkedAt: now, unverified: true }, error: '', lastCheckAt: now - CHECK_MS + 60000 });
        return this.status();
      }
      if (result.code !== 0 && login.reason !== 'expired') login = { ...login, ok: false, reason: 'error',
        error: `登录状态查询失败（退出码 ${result.code}）${safeDiagnostic(result.stderr || result.stdout) ? '：' + safeDiagnostic(result.stderr || result.stdout) : ''}` };
      else if (login.reason === 'unknown') login.error = '无法识别 WeLink 登录状态输出，稍后自动重查';
      // 换过工号（R32）：账号和桌面端对不上就停在这里，见 wrongAccount。
      if (login.ok && this.wrongAccount(login, now)) return this.status();
      // 真实查询报过取不到签名：auth status 说有效不算数，跑一条最轻的只读查询验证；成功才清标记。
      // 失败不提前返回——后面的令牌维护（提前续期等）照基线走，状态由 set() 把关保持待处理。本轮自动续期已跑过同一条查询的，直接复用结果。
      // 令牌已过期、又不能自动登录时，也靠这条看是否恢复（不会抢登录）。
      // 本人在命令行窗口里登录的也一样：先真查一次，没过就按扫码后没核对上处理，不凭令牌有效说已连接。
      const windowLogin = login.ok && this.a.loginFlow?.state === 'external' && !this.current.queryBlocked, seq = this.a.loginSeq;
      if (login.ok ? windowLogin || this.current.queryBlocked || this.signMissing && verified : login.reason === 'expired' && this.kicked()) {
        let touch = verified;
        if (!touch) {
          try { touch = await this.a.rawWelink(TOUCH_ARGS, { timeoutMs: TOUCH_TIMEOUT_MS }); }
          catch (error) { touch = { code: -1, stdout: '', stderr: String(error?.message || error) }; }
          if (this.closed || this.sharedState()?.state === 'signed_out' || this.current.state === 'signed-out') return this.status();
        }
        // 要业务上也成功；只看返回码字段，不看聊天正文。
        if (require('./welink-gate').signedQueryOk(touch)) {
          const was = !!this.current.queryBlocked; this.querySucceeded();
          this.current = { ...this.current, queryBlocked: 0, queryBlockedCause: null }; if (was) this.a.welinkRecovered?.();
          if (!login.ok) { result = await this.a.rawWelink(['auth', 'status']); text = result.stdout + '\n' + result.stderr; login = { ...W.loginState(text), checkedAt: this.a.now(), exitCode: result.code }; if (this.closed || this.current.state === 'signed-out') return this.status(); }
        } else if (windowLogin && this.a.loginFlow?.state === 'external' && this.a.loginSeq === seq) {
          const cause = require('./welink-login-verify').queryCause(touch);
          if (cause) this.a.verifyRejected({ cause, login }); else this.a.verifyLater(seq, 0, login);
        } else if (login.ok && this.a.loginFlow?.state === 'verifying') {
          // 本人点「检查」走的也是这里：查明没登上就把原因写到面板上，不一直停在「待核对」。
          const cause = require('./welink-login-verify').queryCause(touch);
          if (cause) this.a.verifyRejected({ cause, login });
        }
      }
      if (!login.ok && this.a.loginFlow?.state === 'verifying') {
        const cause = require('./welink-login-verify').damagedCause(text);
        if (cause || login.reason === 'expired') this.a.verifyRejected({ cause });
      }
      // A still-valid token renewed early must never turn into a scan request.
      const early = !!login.ok;
      if (login.ok) {
        this.online(login);
        const remaining = /expires in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i.exec(text);
        const ms = remaining ? (Number(remaining[1] || 0) * 3600 + Number(remaining[2] || 0) * 60 + Number(remaining[3] || 0)) * 1000 : Infinity;
        if (ms > CHECK_MS) return this.status();
      }
      this.set({ login, lastCheckAt: now, ...(!login.ok && this.current.state === 'online' ? { state: 'unknown', error: '等待自动续期' } : {}) });
      // 本人主动退出过：只记录状态，不自动去跑 auth login。
      if (!login.ok && this.current.state === 'signed-out') { this.set({ login, lastCheckAt: now }); return this.status(); }
      // A network/parse failure is not proof of expiry and must not launch login.
      if (!login.ok && login.reason !== 'expired') { this.set({ state: 'unknown', error: login.error || '暂时无法确认 WeLink 登录，稍后自动重查' }); return this.status(); }
      if (!login.ok && this.current.scanAttempts >= SCAN_LIMIT) this.set({ state: 'needs-scan', error: '' });
      // 被别的电脑挤下线：不自动登录（会把那边挤掉），也不碰用户目录那份；等真实查询恢复，或本人点「重新登录」。
      if (this.kicked()) {
        const cause = this.current.queryBlocked ? this.current.queryBlockedCause : null;
        // 只报过一次缺签名、令牌还有效：这一轮先不续，等下一条查询的结果。
        if (cause) this.set({ state: 'unknown', login, renewCause: cause, error: cause.text, lastCheckAt: now }); else if (!login.ok) this.queryBlocked('sign/nonce/timestamp');
        return this.status();
      }
      const since = this.current.lastAttemptAt ? now - this.current.lastAttemptAt : Infinity;
      if (this.current.scanAttempts >= SCAN_LIMIT ? since < SLOW_RETRY_MS : since < RETRY_MS) { this.notifyScan(); return this.status(); }
      // P0-1：跨进程单链续期租约，保护员工助手代办与 auth login 全程；若同机另一进程已在续期，等待后只读复核即可，绝不双发 auth login 互顶。
      const loginLock = await this.withAuthRenewal(['auth', 'login'], async (authBusyId, credLockId, credLockFile) => {
        const opt = {
          ...(authBusyId ? { authBusyId } : {}),
          ...(credLockId ? { credLock: { credLockId, ...(credLockFile ? { lockFile: credLockFile } : {}) } } : {}),
        };
        // 员工助手在线时先请它代办免密登录（不出二维码）；没装、没开、没登录或没成功就照原样往下走。
        if (!early && await this.renewViaWeclaw(refresh, authBusyId)) return { done: true };
        // 等员工助手的这一两秒里本人可能点了退出、点了扫码，或 Hub 在关：照原来的规矩不再自动登录。
        if (this.closed || this.current.state === 'signed-out' || this.manualActive()) return { done: true };
        // 已在提示扫码时的悄悄重试不改界面状态，「扫码登录」一行照常显示。
        this.set({ state: this.current.state === 'needs-scan' ? 'needs-scan' : 'renewing', lastAttemptAt: now, error: '' });
        this.controller = new AbortController();
        let scan = false, timedOut = false, seen = '';
        let resultLogin;
        try {
          resultLogin = await this.a.rawWelink(['auth', 'login'], { authAutomatic: true, allowSetup: true, timeoutMs: 90000, signal: this.controller.signal, ...opt, onData: text => {
            seen = text;
            if (needsScan(text)) { scan = true; this.controller.abort(); }
          } });
          seen = resultLogin.stdout + '\n' + resultLogin.stderr;
          scan = scan || needsScan(resultLogin.stdout + resultLogin.stderr);
        } catch (error) {
          this.sharedState();
          if (this.closed || this.current.state === 'signed-out') return { done: true };
          timedOut = !scan && error.code === 'WELINK_TIMEOUT';
          if (!scan && !timedOut) {
            const hint = renewHint(W.loginDiagnosis(seen));
            this.set({ state: early ? 'online' : 'unknown', renewCause: early ? null : hint, error: early ? '' : '自动续期没能完成：' + (hint ? hint.text : error.message) });
            return { done: true };
          }
        } finally { this.controller = null; }
        if (this.closed || this.current.state === 'signed-out') return { done: true };
        // Early renewal that asked for a QR code or timed out: the login process is already ended;
        // keep the valid login and let the normal flow handle it once the token has really expired.
        if (early && (scan || timedOut)) { this.set({ state: 'online', error: '' }); return { done: true }; }
        // 新旧凭据都被真实查询拒绝：登录命令说成功也不算续上。
        // 令牌已过期、续期时又取不到签名：连续两次才按被挤下线处理（偶发一次照常隔 10 分钟再续），之后不再自动登录。中间换成别的失败就重新数。
        const noSign = !early && !scan && (resultLogin?.code !== 0 || resultLogin?.credRejected) && SIGN_MISSING.test(`${seen}\n${resultLogin?.credReason || ''}`);
        this.signRenewFails = noSign ? (this.signRenewFails || 0) + 1 : 0;
        if (this.signRenewFails >= 2 && this.queryBlocked('sign/nonce/timestamp')) return { done: true };
        if (resultLogin?.credRejected) { this.queryRejected(); return { done: true }; }
        if (!scan && resultLogin?.code === 0) {
          const after = await this.a.rawWelink(['auth', 'status'], opt);
          if (this.closed || this.current.state === 'signed-out') return { done: true };
          const confirmed = { ...W.loginState(after.stdout + '\n' + after.stderr), checkedAt: this.a.now() };
          if (after.code === 0 && confirmed.ok) {
            if (this.wrongAccount(confirmed, this.a.now())) return { done: true };
            this.a.welinkGate?.resetLoginLost?.({ clear: true });
            this.online(confirmed, !resultLogin.credPending && !resultLogin.credRestored); // 还没验出结果、或换回了原来那份的，不记成续期成功
            // Defer collection until the current auth/collection promise can settle.
            if (refresh) queueMicrotask(() => { if (!this.closed) void this.a.refresh({ force: true }).catch(e => console.warn('[company-assistant] renew refresh', e.message)); });
            return { done: true };
          }
        }
        return { done: false, scan, timedOut, seen };
      });
      if (this.closed || this.current.state === 'signed-out') return this.status();
      if (loginLock.deferredToPeer) {
        await this.recheckAfterPeerDefer({ early });
        return this.status();
      }
      if (loginLock.unavailable) {
        if (!early && !this.preserveUiState()) {
          this.set({ state: 'unknown', error: '无法写入 WeLink 共享状态锁，已暂停自动续期，请检查本机目录权限或手动登录' });
        }
        return this.status();
      }
      if (loginLock.lockBusy) {
        if (!early && !this.preserveUiState()) {
          this.set({ state: 'unknown', error: 'WeLink 正在处理其他请求，稍后自动重试续期' });
        }
        return this.status();
      }
      if (loginLock.value?.done) return this.status();
      const { scan, timedOut, seen } = loginLock.value;
      const hint = renewHint(W.loginDiagnosis(seen));
      if (!scan && !timedOut) {
        this.set({ state: early ? 'online' : 'unknown', renewCause: early ? null : hint, error: early ? '' : hint ? '自动续期没成功：' + hint.text : '自动续期未成功，十分钟后再试；也可手动登录' });
        return this.status();
      }
      // A QR request or a timeout both count; two in a row stop auto login and ask for a scan.
      const attempts = this.current.scanAttempts + 1;
      if (attempts < SCAN_LIMIT) {
        this.set({ state: 'unknown', scanAttempts: attempts, renewCause: hint, error: hint ? '自动续期没成功：' + hint.text : '自动续期没成功，十分钟后再试；也可点「扫码登录」' });
        return this.status();
      }
      this.set({ state: 'needs-scan', scanAttempts: attempts, renewCause: hint, error: '' });
      this.notifyScan();
    } catch (error) {
      if (!this.closed) this.set({ state: this.current.state === 'signed-out' ? 'signed-out' : 'unknown', lastCheckAt: now, error: error.message, login: { ok: false, reason: error.code === 'WELINK_MISSING' ? 'missing' : 'error', checkedAt: now } });
    }
    return this.status();
  }
}
module.exports = { renewHint, AuthKeeper, CHECK_MS, RETRY_MS, SCAN_LIMIT, SLOW_RETRY_MS, authFailure, signBlocked, needsScan, WELINK_STATUS, welinkStatusView };
