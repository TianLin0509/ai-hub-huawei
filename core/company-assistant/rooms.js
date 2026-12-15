'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const component = require('./room-component');
const { createRuntimeDownload } = require('./room-runtime-download');
const S = require('./room-schedule');
const { RoomOfflineRetry } = require('./room-offline-retry');
const { RoomW3Retry, helperRules } = require('./room-w3-retry');

const STALE_HELPER_MS = 3 * 60000; // 同一个 exe 的自家组件状态超过 3 分钟没更新才算失联
const SOON_MS = 10 * 60000;   // 订到的会开始前 10 分钟，桌宠提醒一次
const SEEN_KEEP = 200;
// Hub 盯登录结果的上限，必须大于组件登录的最长时长（资料夹锁 2 分钟 + 等登录 10 分钟），否则会提前判结束、提前恢复守护。
const ROOM_LOGIN_WATCH_MS = 13 * 60000;        // 抢订结果去重表保留的条数
const RULES = ['主题', '开始时间', '时长小时', '时长分钟', '优先会议室', '抢订日', '分日时段', '抢订设置', '会后动作', '系统', '高级', '地域'];
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw new Error('会议室文件读取失败：' + path.basename(file) + '（' + error.message + '）'); }
}
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
// Issue #22：组件日志里最近一次「打开浏览器供你登录」之后的结果，翻成一句人话（成功或还没结束返回 null）。
// 原文来自组件 engine.py launch / interactive_login 与 gui.py do_login。
function loginFailure(logs) {
  const text = String(logs || ''), at = text.lastIndexOf('打开浏览器供你登录');
  if (at < 0) return null;
  const tail = text.slice(at);
  // 组件开窗时的提示语里就有「登录成功后会自动关闭」，不能算成功（2026-12-04：以前因此关窗、超时都不给提示和「重试登录」）。
  if (/登录成功(?!后)/.test(tail)) return null;
  const raw = ((/打开登录浏览器失败[：:]\s*([^\r\n]+)/.exec(tail) || [])[1] || '').trim();
  // 组件 2.1.9 起打开会议室网址出错时不再关窗，原因记一条 warn，收尾时一起说。
  const nav = ((/会议室页面没能直接打开[：:]\s*([^\r\n。]+)/.exec(tail) || [])[1] || '').trim();
  const issue = (reason, hint) => ({ reason, hint, raw: (raw || nav).slice(0, 200) });
  // 打开途中用户就关了窗口，Playwright 报的是英文「…has been closed」：按关窗说，不当成网页或浏览器打不开。
  const closedWhileOpening = s => /has been closed|Target closed|Browser closed/i.test(s);
  if ((raw && closedWhileOpening(raw)) || (nav && closedWhileOpening(nav))) return issue('登录窗口被关掉了，还没登录成功', '点「重试登录」再开一次，登录成功后窗口会自动关');
  if (/资料夹|already in use|ProcessSingleton/i.test(raw)) return issue('会议室登录用的浏览器还开着（上次的登录窗口或后台抢订的浏览器没退干净），新的登录窗口打不开', '关掉那个浏览器窗口（任务栏里的 Edge），再点「重试登录」');
  if (/找不到可用的浏览器/.test(raw)) return issue('这台电脑上 Edge 和 Chrome 都没能启动', '先确认 Edge 能正常打开，再点「重试登录」；仍不行请点「一键反馈」');
  if (raw) return issue('登录浏览器没能打开：' + raw.slice(0, 120), '点「重试登录」；仍不行请点「一键反馈」');
  if (nav && /登录窗口被关闭|等待登录超时/.test(tail)) return issue('会议室网页没能打开（' + nav.replace(/^Page\.goto:\s*/, '').replace(/\s+at\s+\S+$/, '').slice(0, 80) + '），窗口里也没完成登录', '确认电脑连着公司内网后点「重试登录」；窗口里可以刷新页面，或直接用工号密码、扫码登录');
  if (/登录窗口被关闭/.test(tail)) return issue('登录窗口被关掉了，还没登录成功', '点「重试登录」再开一次，登录成功后窗口会自动关');
  if (/等待登录超时/.test(tail)) return issue('10 分钟内没完成登录，登录窗口已自动关闭', '点「重试登录」再开一次');
  return null;
}
// 「10-27（周一）14:00–16:00 · 会议室」：由记录里的日期、开始时间与时长计算；字段不全就原样显示。
const WEEK = '日一二三四五六';
function slotText(r = {}) {
  const room = r['会议室'] || '未选定', raw = `${r['日期'] || ''} ${r['时间'] || ''}`.trim();
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(r['日期'] || '').trim());
  const t = /^(\d{1,2}):(\d{2})\s*起\s*(\d+)h(\d+)m$/.exec(String(r['时间'] || '').trim());
  if (!d || !t) return `${raw} · ${room}`;
  const day = new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]));
  const start = Number(t[1]) * 60 + Number(t[2]), end = start + Number(t[3]) * 60 + Number(t[4]);
  if (day.getMonth() !== Number(d[2]) - 1 || Number(t[2]) > 59 || end <= start || end > 24 * 60) return `${raw} · ${room}`;
  const hm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return `${d[2]}-${d[3]}（周${WEEK[day.getDay()]}）${hm(start)}–${hm(end)} · ${room}`;
}
class RoomBooking {
  constructor(a, deps = {}) {
    this.a = a; this.deps = deps; this.timer = null; this.starting = null; this.ticking = false;
    this.error = ''; this.preparationError = ''; this.lastStart = 0; this.child = null; this.runtime = null;
    this.offlineRetry = new RoomOfflineRetry(this);
    // w3 登录中心（2026-12-06）：主进程注入 { status, enabled, login, reportNeedLogin, writeFlag }；没注入（个人版、测试）时一切照旧。
    this.w3 = null; this.w3Told = 0;
    this.w3Retry = new RoomW3Retry(this);
  }
  setW3(api) { this.w3 = api || null; }
  // 会议室页 / 横幅用：预订是不是因为 HUB-H 的 w3 登录失效而没成功（组件 2.2.0 起报：共享资料 + 真停在登录页）。
  w3View(helper) {
    if (!this.w3) return null;
    let center = null;
    try { center = this.w3.status(); } catch { center = null; }
    const shared = helper?.loginProfileKind === 'shared';
    const needLogin = !!(shared && helper?.loginState === false && helper?.loginReason === 'password-page');
    let retryable = false;
    if (needLogin && center?.enabled && !center.paused) {
      try { retryable = !!this.w3Retry.eligible(this.readHistory(), helper, this.a.now()); } catch { /* 历史不可用时只登录 */ }
    }
    return { on: !!center?.enabled, state: center?.state || 'unknown', paused: !!center?.paused, supported: Array.isArray(helper?.capabilities) && helper.capabilities.includes('shared-w3-profile'),
      shared, needLogin, retryable, netIssue: !!(shared && helper?.loginState === false && ['timeout', 'net-error'].includes(helper?.loginReason)), retry: this.w3Retry.summary() };
  }
  // 「登录 w3 并重试」：能确认是同一件事时记下自动重试，然后打开 HUB-H 的 w3 登录小窗（立即返回，进度看右上角胶囊）。
  loginW3({ retry = true } = {}) {
    if (!this.w3?.status().enabled) throw new Error('w3 登录中心没有启用');
    let armed = false;
    if (retry && !this.w3.status().paused) {
      try {
        const helper = this.helper();
        const history = this.readHistory();
        armed = this.w3Retry.arm(history, helper, this.a.now());
      } catch { armed = false; }
    }
    const center = this.w3.login();
    this.wakeTimer();
    this.a.changed();
    return { ...this.status(), w3RetryArmed: armed, w3: center };
  }
  cancelW3Retry() {
    this.w3Retry.cancel();
    this.a.changed();
    return this.status();
  }
  w3LoginFailed() {
    if (this.w3Retry.task()?.phase !== 'login') return;
    this.w3Retry.cancel('登录 w3 未完成，已取消自动重试');
    this.a.changed();
  }
  saved() { const exe = this.settings().exePath; return !!(exe && fs.existsSync(exe)); }
  // 会议室运行时（77MB 的秘书终结者）第一次用时才下载：这里只做一次性的准备，不联网。
  runtimeDownloader() {
    if (this.deps.roomCommand) return null;
    if (this.runtime && this.runtime.bundle === this.deps.roomBundle) return this.runtime.downloader;
    let downloader = null, error = '';
    try {
      const { baseline } = component.bundledRuntime(this.deps.roomBundle);
      // 'roomDownloader' in deps：测试要能明确说「这台机器不联网」，传 null 就别再建下载器。
      downloader = 'roomDownloader' in this.deps ? this.deps.roomDownloader
        : createRuntimeDownload({ dataDir: this.a.dir, baseline, sources: this.deps.roomRuntimeSources,
          fetchImpl: this.deps.roomFetch,
          // 下载器每 250ms 报一次进度，不能每次都把整页重画（下面还有 3 秒轮询）：1 秒最多推一次；
          // 结束态（成功/失败/取消）立即推，让界面马上换按钮。
          onState: state => {
            const now = Date.now();
            if (state.phase === 'downloading' && now - (this.runtime?.pushedAt || 0) < 1000) return;
            if (this.runtime) this.runtime.pushedAt = now;
            this.a.changed();
          } });
    } catch (e) { error = e.message; }
    this.runtime = { bundle: this.deps.roomBundle, downloader, error, pushedAt: 0 };
    return downloader;
  }
  runtimeState() {
    const dl = this.runtimeDownloader(), status = dl ? dl.status() : null;
    let info = { cached: false, bundled: false, bytes: null, sha256: null, error: '' };
    try {
      const now = component.runtimeInfo(this.a, { bundle: this.deps.roomBundle });
      info = { cached: now.cached, bundled: now.bundled, bytes: now.bytes, sha256: now.sha256, error: '' };
    } catch (error) { info = { ...info, error: error.message }; }
    return { ...info, ...(status || {}), installed: info.cached || info.bundled || !!(status && status.installed),
      phase: status ? status.phase : 'unavailable', error: (status && status.error) || info.error || this.runtime?.error || '' };
  }
  settings() { return this.a.settings().rooms || {}; }
  home() { return this.deps.roomHome || this.settings().home || require('../work-file-root').directory('meeting-room', path.join(this.a.dir, 'meeting-room')); }
  file(...parts) { return path.join(this.home(), ...parts); }
  helper() { return this.home() ? readJson(this.file('hub-control', 'status.json'), null) : null; }
  status() {
    let helper;
    try { helper = this.helper(); } catch (e) { this.error = e.message; }
    const live = !this.blockedExternal && helper?.protocol === 1 && (!helper.pid || processAlive(helper.pid))
      && this.a.now() - helper.at < 30000 && helper.at <= this.a.now() + 5000;
    const runtime = this.runtimeState();
    return { available: !!this.deps.roomCommand || runtime.installed, download: runtime, embedded: true, preparing: !!this.starting,
      connected: !!live, running: !!(live && helper.running), mode: live ? helper.mode : null,
      loginNeeded: !!helper?.loginNeeded, loginBusy: !!(live && helper.loginBusy), loginIssue: this.loginIssue || null, loginWatching: !!this.loginWatch, loginSince: this.loginWatch?.since || null,
      rules: helper?.rules || null, phases: live ? helper.phases : {}, nextOpen: helper?.nextOpen,
      error: this.preparationError || this.error, external: this.blockedExternal ? (this.external || []) : [], home: this.home(), homeMissing: !!this.homeMissing(), enabled: !!this.settings().enabled,
      ...this.scheduleState(helper), w3: this.w3View(helper), events: (this.a.state().roomEvents || []).map(e => ({ ...e, record: this.offlineRetry.decorate(e.record), slot: slotText(e.record) })) };
  }
  // 会议室名称与近期日程地点用来推断园区；日程快照每 10 分钟最多读一次。
  meetingLocations() {
    const now = this.a.now();
    if (this.locCache && now - this.locCache.at < 10 * 60000) return this.locCache.list;
    let list = [];
    try {
      const snap = this.a.snapshot?.();
      list = [...(snap?.meetings || []), ...(snap?.calendar || [])].map(m => String(m.location || '')).filter(Boolean).slice(0, 200);
    } catch { list = []; }
    this.locCache = { at: now, list };
    return list;
  }
  // 生效的抢订节奏 + 组件是否能按非 7 天抢。
  schedule(helper = null) {
    try { helper = helper || this.helper(); } catch { helper = null; }
    const rooms = [...(helper?.rules?.['优先会议室'] || []), ...((helper?.history || []).map(r => r['会议室']).filter(Boolean))];
    const inferred = S.inferCampus({ rooms, locations: this.meetingLocations() });
    const componentOpenTime = helper?.preferences?.['抢订设置']?.['开放时间'] || helper?.rules?.['抢订设置']?.['开放时间'] || null;
    const schedule = S.resolveSchedule({ saved: this.settings().schedule, inferred, componentOpenTime });
    const caps = Array.isArray(helper?.capabilities) ? helper.capabilities : [];
    const advanceDaysSupported = caps.includes('advance-days');
    // 组件能抢的最大天数：不认提前天数的组件只抢 7 天；认但没报上限的旧组件是 14 天；新组件自己报 advanceDaysMax。
    const reported = helper?.advanceDaysMax;
    const componentMaxDays = !advanceDaysSupported ? S.DEFAULT_ADVANCE_DAYS
      : Number.isInteger(reported) && reported >= S.MIN_DAYS ? Math.min(reported, S.MAX_DAYS) : S.LEGACY_COMPONENT_MAX_DAYS;
    const componentOk = advanceDaysSupported ? schedule.advanceDays <= componentMaxDays : schedule.advanceDays === S.DEFAULT_ADVANCE_DAYS;
    return { ...schedule, componentOpenTime: S.normalizeOpenTime(componentOpenTime), advanceDaysSupported, componentMaxDays, componentOk,
      minDays: S.MIN_DAYS, maxDays: S.MAX_DAYS };
  }
  scheduleState(helper) {
    const schedule = this.schedule(helper), openAt = S.nextOpenAt(this.a.now(), schedule.openTime);
    return { schedule: { ...schedule, text: S.describe(schedule), hubNextOpen: openAt.toISOString(), hubTargetDate: S.targetDateFor(openAt, schedule.advanceDays) },
      targetOffsetDays: schedule.advanceDays };
  }
  saveSchedule({ advanceDays, openTime } = {}) {
    const days = Number(advanceDays), open = S.normalizeOpenTime(openTime);
    if (!S.validDays(days)) throw new Error(`提前天数请填 ${S.MIN_DAYS}–${S.MAX_DAYS} 的整数`);
    if (!open) throw new Error('开放时刻请填 00:00–23:59 的时间');
    this.w3Retry.cancel();
    this.a.setSettings({ rooms: { schedule: { advanceDays: days, openTime: open, confirmed: true, at: this.a.now() } } });
    this.a.changed();
    return this.status();
  }
  // 开抢前把生效的节奏交给组件：开放时刻组件本来就收；提前天数要新版组件才收。
  // 规则不是 7 天而组件只会抢 7 天：启动守护、立即抢一次都会白跑，在准备组件之前就拒绝。测试填表不提交，照常放行。
  checkSchedule(op) {
    const s = this.schedule();
    if (['start', 'once'].includes(op) && !s.componentOk) {
      const who = s.source === 'campus' ? `${s.campus}园区是提前 ${s.advanceDays} 天放号` : `你设置的是提前 ${s.advanceDays} 天`;
      const can = s.advanceDaysSupported ? `最多只能抢 ${s.componentMaxDays} 天后的会议室` : '只会抢 7 天后的会议室';
      const back = s.advanceDaysSupported ? `改成 ${s.componentMaxDays} 天以内` : '改回 7 天';
      throw new Error(`${who}，当前会议室组件${can}，按这个规则抢不到；需要更新会议室组件后才能按 ${s.advanceDays} 天抢。本次未启动，可在「设置 · 抢订节奏」${back}`);
    }
    return s;
  }
  async applySchedule() {
    const s = this.schedule();
    const patch = {};
    // 组件开放时刻已知且不同，或不知道组件当前值而规则来自园区/用户设置时才下发；默认规则不动组件原设置。
    if (s.componentOpenTime ? s.componentOpenTime !== s.openTime : s.source !== 'default') patch['开放时间'] = s.openTime;
    // 超出组件上限的天数不下发：旧组件会整条拒收；启动与立即抢一次已在 checkSchedule 拦下。
    if (s.advanceDaysSupported && s.componentOk) patch['提前天数'] = s.advanceDays;
    if (Object.keys(patch).length) await this.command('configure', { '抢订设置': patch }, { user: true, internal: true });
  }
  details() {
    const state = this.status(), helper = this.helper() || {};
    const keys = ['version', 'capabilities', 'loginState', 'loginCheckedAt', 'serverNow', 'targetDate', 'preferences',
      'history', 'logs', 'pending', 'roomRead', 'messageTest', 'cliAvailable'];
    for (const key of keys) state[key] = helper[key];
    state.controlBusy = state.connected ? helper.controlBusy : null;
    // The original exe history includes entries made before Hub was connected.
    if (!state.history) {
      const history = readJson(this.file('booking_history.json'), []);
      if (!Array.isArray(history)) throw new Error('会议室历史格式不正确，原文件已保留');
      state.history = history.slice(-50);
    }
    state.history = this.offlineRetry.history(state.history);
    return state;
  }
  // 可选功能「会议室」关着（2026-11-19 反馈 1b517a0b）：不轮询、不自动开抢、不拉起组件进程。默认开，由 main.js 按开关设。
  setEnabled(on) { this.off = !on; if (this.off) this.close(); }
  // 关之前先确认不会让已经安排好的抢订落空；返回拦下的原因，空串表示可以关。
  offBlocker() {
    const s = this.status();
    let helper = null;
    try { helper = this.helper(); } catch { helper = null; }
    if (s.running || this.settings().enabled) return '自动抢订还开着，关掉会让之后的放号抢订落空；先在会议室页点「暂停」再关';
    if (s.loginBusy || this.loginBusyHere()) return '会议室助手正在登录，等登录结束再关';
    if (s.connected && helper?.controlBusy) return '会议室组件正在执行操作（如读取会议室），等它做完再关';
    if (Array.isArray(helper?.pending) && helper.pending.length) return `还有 ${helper.pending.length} 个会后动作（提醒或自动释放）等着执行，关掉会落空；先在会议室页处理掉再关`;
    if (this.offlineRetry.active()) return '正在等网络恢复后自动补抢，先在会议室页停掉补抢再关';
    if (this.starting) return '会议室组件正在启动，稍等几秒再关';
    return '';
  }
  // 关掉：停轮询，并结束 Hub 拉起的会议室组件进程（只按登记的进程号、核对过程序路径才结束），之后不常驻。
  async shutdown() {
    this.setEnabled(false);
    let helper = null;
    try { helper = this.helper(); } catch { helper = null; }
    const exe = this.settings().exePath;
    if (!this.status().connected || !helper?.pid || !exe) return { stopped: false };
    await component.stopManagedHelper(helper, exe);
    // 结束命令返回不代表进程真的没了：最多等 5 秒核一次，还在就报错（main.js 会把开关恢复成开着）。
    for (let i = 0; i < 25 && processAlive(Number(helper.pid)); i++) await new Promise(r => setTimeout(r, 200));
    if (processAlive(Number(helper.pid))) throw new Error('会议室组件进程没有结束');
    this.child = null;
    return { stopped: true };
  }
  // 15 秒巡检只在有事可做时才跑（2026-11-23 开销优化）：组件装过（有控制状态或抢订历史、记住了 exe）、
  // 自动抢订开着、正在准备组件、或有补抢在等。都没有时（没用过会议室的人）不再每 15 秒读写状态、刷新界面；
  // 之后一旦装组件、开抢、打开会议室页看状态，就由 wakeTimer() 按需拉起。
  needsTimer() {
    if (this.starting || this.child || this.settings().enabled || this.offlineRetry.active() || this.w3Retry?.active() || this.saved()) return true;
    try { return fs.existsSync(this.file('hub-control', 'status.json')) || fs.existsSync(this.file('booking_history.json')); }
    catch { return false; }
  }
  start() {
    if (this.off) return;
    this.offlineRetry.start();
    this.wakeTimer();
  }
  wakeTimer() {
    if (this.off || this.deps.noTimer || this.timer || !this.needsTimer()) return;
    // 报错时作废上次广播的页面签名：恢复正常的那一拍一定广播，页面上的报错能及时清掉（R40b 审查）。
    this.timer = setInterval(() => { void this.tick().catch(e => { this.error = e.message; this.lastView = ''; this.a.changed(); }); }, 15000);
  }
  stopTimer() { clearInterval(this.timer); this.timer = null; }
  // 关 Hub 时只停 Hub 自己的定时器，不结束会议室组件进程：组件是常驻的抢订守护，Hub 退出后照样按放号时刻抢，
  // 结束它会让已经安排好的抢订落空。真正要停组件走 shutdown()（「可选功能」里关掉会议室时，按进程号核对后结束）。
  close() { this.stopTimer(); this.offlineRetry.close(); this.loginWatch = null; clearTimeout(this.loginTimer); }
  // 抢订历史和每条的去重编号：文件大小和修改时刻都没变就沿用上一拍的（2026-11-25 R40b），变了才重读、每条只算一遍 SHA-256。
  historyWithIds() {
    let key = '';
    try { const st = fs.statSync(this.file('booking_history.json')); key = `${this.file('booking_history.json')}|${st.size}|${st.mtimeMs}`; } catch { key = ''; }
    if (key && this.historyCache?.key === key) return this.historyCache;
    const history = this.readHistory();
    const ids = history.map(r => createHash('sha256').update(JSON.stringify(r)).digest('hex'));
    this.historyCache = key ? { key, history, ids } : null;
    return { history, ids };
  }
  readHistory() {
    const history = readJson(this.file('booking_history.json'), []);
    if (!Array.isArray(history)) throw new Error('秘书历史格式不正确，已保留之前的结果');
    return history;
  }
  async discover() { return this.status(); }
  async install() { return this.ensure({ user: true }); }
  // background（2026-12-15，公司要求后台不从内源下载）：空闲时自动换新版只用本机已有的运行时；本机没有就不换，等用户在会议室页点。
  async reconnect({ background = false } = {}) {
    const helper = this.helper(), live = this.status();
    const desired = component.manifest(path.join(this.deps.roomBundle || path.join(__dirname, 'room-component'), 'control.json'));
    if (live.connected && helper?.version !== desired.version) {
      const versionNumber = v => String(v || '').split('.').map(Number).reduce((n, x) => n * 1000 + x, 0);
      if (versionNumber(helper.version) > versionNumber(desired.version)) throw new Error('本机会议室组件较新，请升级 Hub 后继续，现有组件已保留');
      const runtime = await component.prepareRuntime(this.a, { bundle: this.deps.roomBundle, downloader: background ? null : this.runtimeDownloader() });
      await component.stopManagedHelper(helper, runtime.exe);
    }
    return this.ensure({ user: !background });
  }
  useExecutable(exePath) {
    if (!/\.exe$/i.test(exePath) || !fs.existsSync(exePath)) throw new Error('请选择已安装的秘书终结者 exe');
    this.a.setSettings({ rooms: { exePath, home: path.dirname(exePath), enabled: false } });
    this.wakeTimer();
    this.error = ''; return this.status();
  }
  // 原来的数据目录（含配置、历史、登录资料）现在在哪：设置过却不在了，多半是被整体搬走（2026-12-08）。
  homeMissing() {
    const saved = this.deps.roomHome ? '' : this.settings().home;
    try { return saved && !fs.existsSync(saved) ? saved : ''; } catch { return ''; }
  }
  // 「更换位置」（2026-12-08）：数据目录被搬到别处后，Hub 改用新位置，规则、历史和登录资料跟着走。
  // 先结束连着旧目录的 Hub 组件（只结束带 --hub-control 的，单独运行的旧秘书终结者仍按原来的拦截流程处理），再接通新目录。
  async useHome(dir) {
    const target = path.resolve(String(dir || ''));
    let st = null;
    try { st = fs.statSync(target); } catch { st = null; }
    if (!st?.isDirectory()) throw new Error('请选择一个文件夹');
    const has = f => fs.existsSync(path.join(target, f));
    if (!has('config.json') && !has('booking_history.json') && fs.readdirSync(target).length)
      throw new Error('这个文件夹里没有会议室的配置和历史（config.json、booking_history.json）；请选原来会议室数据所在的文件夹，或一个空文件夹');
    if (this.starting) throw new Error('会议室组件正在接通，稍等几秒再换位置');
    const now = this.a.now(), next = S.nextOpenAt(now, this.schedule().openTime).getTime();
    if (next - now < 3 * 60000 || now - (next - 86400000) < 3 * 60000)
      throw new Error('正在放号抢订前后 3 分钟内，换位置会打断这一轮抢订；过几分钟再换');
    // 在线组件正忙或还有会后动作：换位置会打断或让它们落空（独立审查 P1）。
    if (this.status().connected) {
      let live = null;
      try { live = this.helper(); } catch { live = null; }
      if (live?.loginBusy || live?.controlBusy) throw new Error('会议室组件正在登录或执行操作，等它做完再换位置');
      if (Array.isArray(live?.pending) && live.pending.length) throw new Error(`还有 ${live.pending.length} 个会后动作（提醒或自动释放）等着执行，换位置会让它们落空；先在会议室页处理掉再换`);
    }
    if (!this.homeMissing() && component.samePath(this.home(), target)) return this.ensure({ user: true });
    if (!this.deps.roomCommand) {
      const runtime = await component.prepareRuntime(this.a, { bundle: this.deps.roomBundle, downloader: this.runtimeDownloader() });
      let helper = null;
      try { helper = this.helper(); } catch { helper = null; }
      const pids = (await this.externalInstances(runtime.exe)).filter(p => p.managed).map(p => p.pid);
      if (this.status().connected && helper?.pid) { await component.stopManagedHelper(helper, this.settings().exePath || runtime.exe); pids.push(Number(helper.pid)); }
      else if (pids.length) await (this.deps.roomStopProcesses || component.stopProcesses)(pids);
      for (let i = 0; i < 25 && pids.some(pid => processAlive(pid)); i++) await new Promise(r => setTimeout(r, 200));
      const left = pids.filter(pid => processAlive(pid));
      if (left.length) throw new Error(`连着旧位置的会议室组件（进程 ${left.join('、')}）没能结束，位置没有更换；请在任务管理器里结束它后再试`);
    }
    this.child = null; this.historyCache = null;
    this.blockedExternal = false; this.external = []; this.preparationError = ''; this.error = '';
    this.a.setSettings({ rooms: { home: target } });
    // 新位置里已有的历史当作「已经知道」，不把老记录当成新订到的再提醒一遍。
    const history = readJson(path.join(target, 'booking_history.json'), []);
    this.a.saveState({ roomSeen: (Array.isArray(history) ? history : []).map(r => createHash('sha256').update(JSON.stringify(r)).digest('hex')) });
    this.a.changed();
    return this.ensure({ user: true });
  }
  baselineHistory() {
    if (this.a.state().roomSeen !== undefined || !this.home()) return;
    const history = readJson(this.file('booking_history.json'), []);
    if (!Array.isArray(history)) throw new Error('秘书历史格式不正确，未启动抢订');
    this.a.saveState({ roomSeen: history.map(r => createHash('sha256').update(JSON.stringify(r)).digest('hex')) });
  }
  // 和 Hub 当前组件抢同一份登录资料夹的其他秘书终结者进程（2026-11-27 R51 反馈：重启 Hub 也一直提示「旧秘书终结者正在运行」）。
  // 原来只要名字对上、路径和本次组件不同就拦，可 Hub 拉起的组件本来就常驻（关 Hub 不结束），换过助理数据目录或升级后，
  // 组件缓存换了路径，上一份还在跑的 Hub 组件就被当成「旧秘书终结者」，它又没有托盘图标，用户退不掉、重启也没用。
  // 现在：本数据目录的状态文件新鲜、进程号还活着的那一份就是我们的组件（不管从哪个路径启动），连同它的父子进程照常接通；
  // 其余的才拦，并分清「Hub 早先拉起的组件」和「单独安装的旧秘书终结者」，界面上可以重新检测或一键结束。
  async externalInstances(exe) {
    const list = await component.foreignInstances(exe, { listProcesses: this.deps.roomProcesses });
    let helper = null;
    try { helper = this.helper(); } catch { helper = null; }
    const fresh = helper?.protocol === 1 && helper.pid && processAlive(Number(helper.pid)) && this.a.now() - helper.at < 30000 && helper.at <= this.a.now() + 5000;
    const own = new Set(), ownPaths = [];
    if (fresh) {
      const pid = Number(helper.pid), self = list.find(p => p.pid === pid);
      // 只认命令行带 --hub-control 的：进程号被单独运行的旧版复用时不会被当成自己的。
      for (const p of list) if (p.managed && (p.pid === pid || p.parent === pid || (self && p.pid === self.parent))) { own.add(p.pid); if (p.path) ownPaths.push(p.path); }
    }
    // 与本次组件同一个 exe、带 --hub-control、却不是上面那份在线组件的（2026-12-08）：Hub 早先拉起的组件
    // 已经和本数据目录失联（数据目录被搬走、换过位置）。以前按路径相同直接放过，Hub 又起一份新的，
    // 新的被单实例挡下秒退，连续 3 次后被误判成「组件启动失败已回退」。现在当成旧组件拦下，走「帮我结束它」。
    // 健康组件每 10 秒写一次状态，忙（登录、读会议室、抢订）、Hub 刚重启、电脑刚唤醒时也可能晚几十秒：
    // 状态文件超过 3 分钟没更新（或根本没有）才算失联，免得把正在干活的组件当旧的结束掉（独立审查 P1）。
    // 本次刚拉起、还在等它上线的那份（this.child）及其子进程不算。
    const age = helper?.at ? this.a.now() - Number(helper.at) : Infinity, silent = !fresh && age > STALE_HELPER_MS;
    const child = Number(this.child?.pid) || 0;
    return list.filter(p => !own.has(p.pid) && (!child || (p.pid !== child && p.parent !== child))
        && (p.same ? p.managed && silent : !ownPaths.some(o => component.samePath(o, p.path))))
      .map(p => ({ pid: p.pid, path: p.path, managed: p.managed }));
  }
  externalMessage(list) {
    const pids = list.map(p => p.pid).join('、');
    return list.every(p => p.managed)
      ? `之前由 Hub 拉起的会议室组件还在后台运行（进程 ${pids}，没有托盘图标，多半是换过助理数据目录或升级前留下的），和这次的组件接不上；点「帮我结束它」后会自动重新接通。当前未启动第二份抢订`
      : `旧秘书终结者正在运行（进程 ${pids}），请先在它的托盘退出，再点「我已退出，重新检测」；找不到托盘图标可以点「帮我结束它」。当前未启动第二份抢订`;
  }
  // 「我已退出，重新检测」：清掉上次的拦截结论，重新查一遍；没有别的实例就直接接通。
  async recheck() {
    this.blockedExternal = false; this.external = []; this.preparationError = '';
    return this.ensure({ user: true });
  }
  // 「帮我结束它」：在主进程里重新查一遍名单，只结束名单上的进程（按进程号连同子进程），不接受页面传来的进程号。
  async stopExternal() {
    if (this.deps.roomCommand) return this.recheck();
    const runtime = await component.prepareRuntime(this.a, { bundle: this.deps.roomBundle, downloader: this.runtimeDownloader() });
    const list = await this.externalInstances(runtime.exe);
    if (list.length) {
      const pids = list.map(p => p.pid);
      await (this.deps.roomStopProcesses || component.stopProcesses)(pids);
      for (let i = 0; i < 25 && pids.some(pid => processAlive(pid)); i++) await new Promise(r => setTimeout(r, 200));
      const left = pids.filter(pid => processAlive(pid));
      if (left.length) {
        // 横幅和下面的报错说同一件事：名单缩成还没结束的那几个。
        this.external = list.filter(p => left.includes(p.pid)); this.blockedExternal = true;
        this.preparationError = `进程 ${left.join('、')} 没能结束（可能是以管理员身份运行的），请在任务管理器里结束后点「我已退出，重新检测」`;
        throw new Error(this.preparationError);
      }
    }
    return this.recheck();
  }
  // Preparing the embedded control component does not start a booking. Only the
  // explicit start command (or an already enabled schedule) may enter daemon mode.
  async ensure({ user = false } = {}) {
    if (this.off) throw new Error('会议室已在「可选功能」里关闭；在会议室页点「开启会议室」后再用');
    if (this.starting) return this.starting;
    this.starting = (async () => {
      // 2026-12-15：只有用户点的（user）才允许从内源下载运行时；后台定时启动、自动重试用本机已有的，没有就报错等用户点。
      const runtime = this.deps.roomCommand ? null
        : await component.prepareRuntime(this.a, { bundle: this.deps.roomBundle, downloader: user ? this.runtimeDownloader() : null });
      const command = this.deps.roomCommand || [runtime.exe];
      if (!command[0] || !fs.existsSync(command[0])) throw new Error('会议室组件不可用，请修复 Hub 安装包');
      if (!this.deps.roomCommand) {
        const foreign = await this.externalInstances(runtime.exe);
        this.external = foreign; this.blockedExternal = foreign.length > 0;
        if (this.blockedExternal) throw new Error(this.externalMessage(foreign));
      }
      if (this.status().connected) { this.baselineHistory(); this.error = ''; this.preparationError = ''; return { ...this.status(), preparing: false }; }
      // 设置过的数据目录不见了：不悄悄新建一个空目录从头来（规则、历史、登录全丢），就地请用户指到新位置。
      const missing = this.homeMissing();
      if (missing) throw new Error(`会议室数据目录不见了：${missing}（可能被移动或删除）。点「选择新位置」指向它现在所在的文件夹；没有旧数据也可以选一个空文件夹`);
      component.initializeHome(this.home());
      try { this.w3?.writeFlag?.(); } catch { /* 写不了就按组件自己的登录 */ }
      if (runtime) {
        await component.stage(this.a, runtime.exe, this.home(), { baseline: runtime.baseline, bundle: this.deps.roomBundle, retry: user });
        this.a.setSettings({ rooms: { exePath: runtime.exe, home: this.home(), enabled: !!this.settings().enabled } });
      }
      this.baselineHistory();
      const child = (this.deps.roomSpawn || spawn)(command[0], [...command.slice(1), '--hub-control'], {
        cwd: path.dirname(command[0]), windowsHide: true,
        env: component.runtimeEnv(this.a, process.env, { ...(this.deps.roomEnv || {}), MSZ_HOME: this.home(), MSZ_NO_TRAY: '1', QT_QPA_PLATFORM: 'offscreen' }), stdio: 'ignore',
      });
      this.child = child;
      let failed = null, exited = false;
      child.on('error', e => { failed = e; });
      child.on('exit', () => { exited = true; });
      child.unref?.();
      const end = Date.now() + (this.deps.roomReadyTimeoutMs || 120000);
      while (Date.now() < end) {
        if (failed) throw failed;
        if (this.status().connected) { this.error = ''; this.preparationError = ''; return { ...this.status(), preparing: false }; }
        if (exited) throw new Error('会议室组件未接通。若旧秘书终结者正在运行，请先退出旧实例；当前未启动第二份抢订');
        await new Promise(r => setTimeout(r, 250));
      }
      await (this.deps.roomKill || component.killTree)(child);
      throw new Error('会议室组件准备超时，本次后台进程已关闭；请稍后重试');
    })().catch(error => { this.preparationError = error.message; throw error; }).finally(() => { this.starting = null; this.wakeTimer(); this.a.changed(); });
    this.a.changed();
    return this.starting;
  }
  // Issue #22（2026-12-01）「点打开登录无法打开浏览器」：登录失效多半是守护开抢前自检发现的，这时守护还在跑，
  // 「打开登录」按钮被灰掉（组件也拒绝在任务中登录），点了没反应；就算打开失败（浏览器资料夹被占用、Edge 起不来），
  // 原因也只写在组件日志里，界面照样说「请在打开的浏览器中完成登录」。
  // 现在一键完成：守护在跑就先暂停、等它停下再开登录浏览器，登录结束后照原样恢复守护；
  // 组件报的失败原因翻成人话放在 loginIssue，页面就地显示并给「重试登录」。真正在抢订 / 测试填表时不打断。
  // 返工 r1 防重入：上一次「打开登录」还在暂停守护、开浏览器时，再点直接沿用那一次；
  // 上一次的登录还在盯结果（watchLogin）时再点，接过它「登完要恢复守护」的约定，不会因为第二次点击把守护丢在暂停状态。
  login(args = {}, opts = {}) {
    if (this.loginPending) return this.loginPending;
    this.loginPending = this.loginOnce(args, opts).finally(() => { this.loginPending = null; });
    return this.loginPending;
  }
  // Hub 这边的登录流程还没收尾（正在暂停守护、开浏览器，或还在盯登录结果）。
  loginBusyHere() { return !!(this.loginPending || this.loginWatch); }
  async loginOnce(args = {}, { user = false } = {}) {
    await this.ensure({ user });
    const live = this.status();
    if (live.loginBusy) return { ...live, loginOpened: true };
    if (live.running && live.mode !== 'daemon') throw new Error('正在抢订或测试填表，等这一轮结束再登录（不会打断正在进行的预订）');
    const resume = !!(live.running && this.settings().enabled) || !!this.loginWatch?.resume;
    // 返工 r2：「登完要恢复守护」记到状态文件里，登录途中 Hub 被关掉或重启，下次巡检照样恢复（见 tick）。
    if (resume) this.a.saveState({ roomLoginPause: this.a.now() });
    // 接管上一次的盯梢（含恢复守护的责任），旧的不再各自恢复，免得守护被启动两次。
    if (this.loginWatch) { this.loginWatch = null; clearTimeout(this.loginTimer); }
    this.loginIssue = null;
    if (live.running) {
      await this.command('pause', {}, { internal: true });
      const end = Date.now() + (this.deps.roomStopWaitMs ?? 20000);
      while (this.helper()?.running && Date.now() < end) await new Promise(r => setTimeout(r, this.deps.roomPollMs ?? 300));
      if (this.helper()?.running) {
        if (resume) await this.resumeAfterLogin();
        throw new Error('守护没能在 20 秒内停下，登录浏览器没有打开；稍等一会儿再点「打开登录」');
      }
    }
    let result;
    try { result = await this.command('login', args, { user, internal: true }); }
    catch (error) {
      if (resume) await this.resumeAfterLogin();
      throw error;
    }
    this.watchLogin({ resume });
    this.a.changed();
    return { ...result, loginOpened: true, pausedForLogin: !!live.running, resumeAfterLogin: resume };
  }
  // 为登录暂停的守护照约定恢复：清掉状态文件里的记号；「自动抢订」仍开着才启动（中途用户自己关了就不启动）。
  async resumeAfterLogin() {
    this.a.saveState({ roomLoginPause: 0 });
    if (!this.settings().enabled) return;
    await this.command('start').catch(e => {
      this.a.bus?.publish?.({ id: 'room-login-resume:' + this.a.now(), kind: 'room', notify: true, page: 'rooms', tone: 'bad', cta: '打开会议室',
        title: '会议室自动抢订需要重新开启', text: '为登录暂停的守护没能自动恢复：' + e.message + '。打开会议室页点「启动守护」即可。' });
    });
  }
  // 登录浏览器打开后盯一下结果（最多 13 分钟：组件等浏览器资料夹最多 2 分钟 + 等登录 10 分钟（含打开网址）+ 收尾余量）：结束时成功就清提示，失败把组件日志里的原因翻成人话；
  // 原来开着守护的，结束后照旧恢复。
  watchLogin({ resume = false } = {}) {
    clearTimeout(this.loginTimer);
    const token = this.loginWatch = { resume, since: this.a.now() };
    const startedAt = Date.now(), poll = this.deps.roomLoginPollMs ?? 1000, limit = this.deps.roomLoginWatchMs ?? ROOM_LOGIN_WATCH_MS;
    let sawBusy = false;
    const step = async () => {
      if (this.loginWatch !== token) return;
      let helper = null;
      try { helper = this.helper(); } catch { helper = null; }
      if (helper?.loginBusy) sawBusy = true;
      const settled = helper && !helper.loginBusy && (sawBusy || Date.now() - startedAt > (this.deps.roomLoginSettleMs ?? 8000));
      if (!settled && Date.now() - startedAt < limit) { this.loginTimer = setTimeout(() => void step(), poll); this.loginTimer.unref?.(); return; }
      this.loginWatch = null;
      const ok = helper?.loginState === true && !helper?.loginNeeded;
      this.loginIssue = ok ? null : loginFailure(helper?.logs);
      if (resume) await this.resumeAfterLogin();
      this.a.changed();
    };
    this.loginTimer = setTimeout(() => void step(), poll); this.loginTimer.unref?.();
  }
  async command(op, args = {}, { user = false, internal = false } = {}) {
    if (!['status', 'configure', 'start', 'pause', 'login', 'show', 'test', 'once', 'read-rooms', 'test-message', 'remove-pending'].includes(op)) throw new Error('不支持的会议室操作');
    if (['once', 'test-message', 'remove-pending'].includes(op) && !user) throw new Error('请在会议室页面亲自执行此操作');
    if (op === 'configure' && !user && ['抢订设置', '会后动作', '系统', '高级'].some(k => Object.hasOwn(args, k))) throw new Error('请在会议室页面亲自修改高级设置');
    if (op === 'configure' && Object.keys(args).some(k => !RULES.includes(k))) {
      const s = this.schedule();
      throw new Error(`目标日期按抢订节奏自动算（每天 ${s.openTime.slice(0, 5)} 放号，抢 ${s.advanceDays} 天后），不支持指定某一天；请提供主题、时段、会议室和星期`);
    }
    if (op === 'status') return this.status();
    if (!internal) this.w3Retry.cancel();
    if (op === 'login' && !internal) return this.login(args, { user });
    if (!internal && ['pause', 'once', 'test', 'configure', 'start'].includes(op)) this.offlineRetry.cancel();
    if (!internal) this.checkSchedule(op);
    if (!internal) await this.ensure({ user });
    if (!internal && ['start', 'once', 'test'].includes(op)) await this.applySchedule();
    if (['start', 'once', 'test', 'read-rooms'].includes(op)) {
      // 组件最多短等资料锁。先发起关闭闲置 Edge，组件可在等待期复用共享登录资料。
      void this.w3?.releaseIdle?.().catch(() => {});
    }
    const id = randomUUID(), req = this.file('hub-control', 'requests', id + '.json'), reply = this.file('hub-control', 'replies', id + '.json');
    fs.mkdirSync(path.dirname(req), { recursive: true });
    // 回执目录也由 Hub 补建（2026-12-08）：组件只在启动那一刻建一次，数据目录被搬走又被 Hub 重建后，
    // 还在跑的组件每秒报「找不到 replies」、永远回不了话，页面一直显示未连接。
    fs.mkdirSync(path.dirname(reply), { recursive: true });
    const commandArgs = op === 'once' ? { ...args, w3Manual: user && !internal } : args;
    const tmp = req + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ id, op, args: commandArgs, at: this.a.now() }), 'utf8'); fs.renameSync(tmp, req);
    const end = Date.now() + 25000;
    while (Date.now() < end) {
      const result = readJson(reply, null);
      if (result) {
        if (result.requestId !== id) throw new Error('秘书回执编号不一致');
        if (!result.ok) throw new Error(result.error || '秘书未执行这项操作');
        if (!internal && (op === 'start' || op === 'pause')) this.a.setSettings({ rooms: { enabled: op === 'start' } });
        this.wakeTimer();
        this.error = ''; this.a.changed(); return { ...this.status(), ...result, connected: true };
      }
      await new Promise(r => setTimeout(r, 200));
    }
    throw new Error('秘书尚未回报结果，请查看当前状态；没有自动重复执行');
  }
  // 2026-11-20：Hub 升级后，常驻的旧组件进程不会自己换新版（抢订提速修复在 2.1.4 里）。
  // 远离放号时段、组件空闲（只在守护里等下一次放号）时自动换上新版，原来开着的守护照旧恢复；
  // 放号前 45 分钟到放号后 15 分钟、正在立即抢/测试/登录、有会后动作或补抢在等时都不动。
  async upgradeIdleHelper(live, minute, win, now) {
    if (this.deps.roomCommand || !live.connected || this.upgrading || now - (this.lastUpgrade || 0) < 30 * 60000) return;
    let helper, desired;
    try {
      helper = this.helper();
      desired = component.manifest(path.join(this.deps.roomBundle || path.join(__dirname, 'room-component'), 'control.json')).version;
    } catch { return; }
    const num = v => String(v || '').split('.').map(Number).reduce((n, x) => n * 1000 + x, 0);
    if (!helper?.version || num(helper.version) >= num(desired)) return;
    if (minute >= win.from - 15 && minute < win.to + 15) return;
    if (live.loginBusy || this.loginBusyHere() || helper.controlBusy || (live.running && live.mode !== 'daemon')) return;
    if ((Array.isArray(helper.pending) && helper.pending.length) || this.offlineRetry.active()) return;
    // 第 2 轮审查 P1-新02：后台不下载新版运行时；本机没有就不动正在守护的旧组件（不暂停），等用户在会议室页点更新。
    try { await component.prepareRuntime(this.a, { bundle: this.deps.roomBundle, downloader: null }); }
    catch { this.lastUpgrade = now; return; }
    const resume = !!(live.running && this.settings().enabled);
    this.upgrading = true; this.lastUpgrade = now;
    try {
      // 守护在跑时组件拒绝被结束：先内部暂停（不改「自动抢订」开关），等它真的停下再换。
      if (live.running) {
        await this.command('pause', {}, { internal: true });
        const end = Date.now() + 15000;
        while (this.helper()?.running && Date.now() < end) await new Promise(r => setTimeout(r, 300));
      }
      await this.reconnect({ background: true });
      console.log(`[company-assistant] 会议室组件已自动从 ${helper.version} 换到 ${desired}`);
    } catch (e) {
      console.warn('[company-assistant] 会议室组件自动换新版没做成：', e.message);
    }
    try {
      if (resume) {
        try { await this.command('start'); } catch { await new Promise(r => setTimeout(r, 3000)); await this.command('start'); }
      }
    } catch (e) {
      this.a.bus?.publish?.({ id: 'room-upgrade:' + new Date(now).toISOString().slice(0, 10), kind: 'room', notify: true, page: 'rooms', tone: 'bad',
        cta: '打开会议室', title: '会议室自动抢订需要重新开启', text: '会议室组件换新版后没能恢复自动抢订：' + e.message + '。打开会议室页点「开始」即可。' });
    } finally { this.upgrading = false; }
  }
  // 桌宠联动（2026-11-09）：抢订有了新结果、订到的会快开始、会议室助手要重新登录，都交给提醒总线，
  // 开着桌宠时由桌宠举卡片说（点开到会议室页），没开桌宠时照旧是右下角通知卡。每件事只说一次。
  tellPet(added, history, live, now) {
    const bus = this.a.bus;
    if (!bus?.publish) return;
    // 一轮里新结果不超过 3 条就逐条说；更多时（集中抢订、暂停后恢复）并成一张汇总卡，一条都不漏。
    if (added.length > 3) {
      const won = added.filter(x => booked(x.record)).length;
      bus.publish({ id: 'room-batch:' + added[0].id, kind: 'room', notify: true, page: 'rooms', tone: won ? '' : 'bad', cta: '打开会议室',
        title: `抢订有 ${added.length} 条新结果：抢到 ${won} 条`, text: added.slice(0, 6).map(x => `${booked(x.record) ? '✓' : '✗'} ${slotText(x.record)}`).join('\n') + (added.length > 6 ? `\n……另有 ${added.length - 6} 条` : '') });
    } else for (const { id, record: r } of added) {
      const ok = booked(r), topic = String(r['主题'] || '').trim();
      bus.publish({ id: 'room:' + id, kind: 'room', notify: true, page: 'rooms', tone: ok ? '' : 'bad', cta: '打开会议室',
        title: ok ? '抢到会议室了' : `会议室${r['状态'] || '没抢到'}`, text: [slotText(r), topic, r['备注'] || ''].filter(Boolean).join('\n') });
    }
    const st = this.a.state(), told = new Set(st.roomSoonTold || []);
    let changed = false;
    for (const r of history.slice(-50)) {
      const at = slotStart(r);
      if (!booked(r) || at == null || at - now > SOON_MS || at - now <= 0) continue;
      const key = createHash('sha256').update(JSON.stringify(r)).digest('hex').slice(0, 16);
      if (told.has(key)) continue;
      told.add(key); changed = true;
      const mins = Math.max(1, Math.round((at - now) / 60000)), topic = String(r['主题'] || '').trim();
      bus.publish({ id: 'room-soon:' + key, kind: 'room', notify: true, page: 'rooms', cta: '打开会议室',
        title: `${mins} 分钟后开会：${r['会议室'] || '会议室'}`, text: [slotText(r), topic].filter(Boolean).join('\n') });
    }
    if (changed) this.a.saveState({ roomSoonTold: [...told].slice(-60) });
    const needLogin = !!(live && live.loginNeeded);
    if (needLogin && !this.loginTold) {
      const day = new Date(now).toISOString().slice(0, 10);
      const w3 = live.w3?.needLogin;
      bus.publish({ id: 'room-login:' + day, kind: 'room', notify: true, page: 'rooms', tone: 'bad', cta: '打开会议室',
        title: w3 ? 'w3 未登录，会议室预订没成功' : '会议室助手要重新登录',
        text: w3 ? '打开会议室页点「登录 w3 并重试」，登上后会自动再订一次。' : '登录过期后自动抢订会落空；打开会议室页扫码登录一次就好。' });
    }
    this.loginTold = needLogin;
  }
  async tick() {
    if (this.off || this.ticking || !this.home()) return;
    // 没装组件、没开抢、没有补抢在等：这一轮什么都不读写，并停掉 15 秒巡检（有事时 wakeTimer 再拉起）。
    if (!this.needsTimer()) { this.stopTimer(); return; }
    this.wakeTimer();
    this.ticking = true;
    try {
      const now = this.a.now(), d = new Date(now), minute = d.getHours() * 60 + d.getMinutes();
      let live = this.status();
      // 返工 r2：Hub 在登录途中重启过（记号还在、本进程没在盯）：组件那边登录已结束就照约定恢复守护。
      if (Number(this.a.state().roomLoginPause || 0) && !this.loginBusyHere() && live.connected && !live.loginBusy && !live.running) {
        await this.resumeAfterLogin();
        live = this.status();
      }
      // 返工 r2：为登录临时暂停的守护（loginPending / loginWatch）不算「在原界面停掉了」，不抹掉「自动抢订」开关。
      if (this.settings().enabled && live.connected && !live.running && !this.offlineRetry.active() && !this.w3Retry.active() && !live.loginBusy && !this.loginBusyHere()) this.a.setSettings({ rooms: { enabled: false } });
      const win = S.autoStartWindow(live.schedule?.openTime);
      if (this.settings().enabled && minute >= win.from && minute < win.to && !live.connected && now - this.lastStart >= 10 * 60000) {
        this.lastStart = now; await this.command('start');
      }
      await this.upgradeIdleHelper(live, minute, win, now);
      const { history, ids } = this.historyWithIds();
      const stored = this.a.state(), prior = stored.roomSeen;
      const seen = new Set(prior || ids);
      let events = stored.roomEvents || [];
      const added = [];
      // 去重表只留最近 200 条：历史超过 200 条时更早的记录不在表里，原来每一拍都把它们当新结果重报（并整份重写、广播），只比最近 200 条。
      const from = Math.max(0, history.length - SEEN_KEEP);
      if (prior) history.forEach((record, i) => {
        const id = ids[i];
        if (i < from || seen.has(id)) return;
        seen.add(id);
        added.push({ id, record });
        events = [{ id, at: now, record, phoneSent: false }, ...events].slice(0, 30);
      });
      // 没有新结果、去重表也没变时不重写 state.json（2026-11-25 R40b：原来每 15 秒整份重写一次，一天 5760 次）。
      // 最近的记录排在表尾（原来旧表在前、整份历史接在后面，历史超过 200 条时截出来的是更早的记录，表每拍都在变）。
      const recent = ids.slice(from), recentSet = new Set(recent);
      const nextSeen = [...new Set([...(prior || []).filter(id => !recentSet.has(id)), ...recent])].slice(-SEEN_KEEP);
      if (added.length || !prior || nextSeen.length !== prior.length || nextSeen.some((id, i) => id !== prior[i])) this.a.saveState({ roomSeen: nextSeen, roomEvents: events });
      await this.offlineRetry.tick(history, live, now);
      if (this.w3) {
        const helper = this.helper();
        let center = null;
        try { center = this.w3.status(); } catch { center = null; }
        // 组件报「共享资料停在登录页」：胶囊闪一下并复核一次（每次失败只报一次）。
        if (live.w3?.needLogin && helper?.loginFailedAt && helper.loginFailedAt !== this.w3Told) {
          this.w3Told = helper.loginFailedAt;
          // Helper 更新状态比登录中心慢一拍。登录前的失败已经由本次登录处理。
          if (helper.loginFailedAt > (center?.lastConfirmedAt || 0)) {
            try { this.w3.reportNeedLogin('rooms'); } catch { /* 中心没起来 */ }
          }
        }
        const t = this.w3Retry.task();
        const loginOk = !!(center && center.state === 'ok' && t && (center.lastConfirmedAt || 0) >= t.at);
        await this.w3Retry.tick(history, live, now, { loginOk, rules: helperRules(helper), generation: helper?.sharedGeneration, paused: center?.paused });
      }
      this.tellPet(added, history, live, now);
      for (const event of events.filter(e => !e.phoneSent).slice(0, 3)) {
        if (!this.a.phone?.active()) break;
        const r = event.record;
        const text = `会议室${r['状态'] || '结果'}：${slotText(r)}${r['备注'] ? '\n' + r['备注'] : ''}`;
        if (await this.a.phone.send(text, 'room')) {
          const latest = this.a.state().roomEvents || [];
          this.a.saveState({ roomEvents: latest.map(e => e.id === event.id ? { ...e, phoneSent: true } : e) });
        } else break;
      }
      this.error = '';
      // 页面能看到的状态（连接、守护、登录、结果、补抢……）和上一拍一样就不广播（原来每 15 秒无条件广播，助理页开着时每次整页重载）。
      // 会议室页开着时自己每 3 秒读一次，不依赖这里。
      const view = this.viewSignature();
      if (added.length || view !== this.lastView) { this.lastView = view; this.a.changed(); }
    } finally { this.ticking = false; }
  }
  viewSignature() {
    try { return JSON.stringify(this.status()) + '|' + JSON.stringify(this.offlineRetry.tasks()); }
    catch (error) { return 'error:' + error.message + ':' + this.a.now(); }
  }
}
// 记录里的开始时刻（本地时间毫秒）；字段不全返回 null。
function slotStart(r = {}) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(r['日期'] || '').trim());
  const t = /^(\d{1,2}):(\d{2})/.exec(String(r['时间'] || '').trim());
  if (!d || !t) return null;
  const at = new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]), Number(t[2])).getTime();
  return Number.isFinite(at) ? at : null;
}
const booked = r => /成功|已预订|已预定|抢到/.test(String(r['状态'] || ''));
module.exports = { RoomBooking, RULES, readJson, slotText, slotStart, SOON_MS, loginFailure, ROOM_LOGIN_WATCH_MS };
