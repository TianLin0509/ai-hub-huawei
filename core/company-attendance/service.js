'use strict';
// 公司版「考勤」（2026-11-07）：每天在后台无头打开一次考勤页，截下「打卡记录」接口返回的最近 8 天，
// 按日期并进本地记录（同一天以最新为准），界面据此算加班、80 小时红线和年度统计。数据只留在本机 Hub 数据目录。
//   - 默认关闭，用户在可选功能里手动开启；关着时不访问考勤系统（main.js 不调 start()）；
//   - 取数先用 Hub 自己的隐藏浏览器窗口（和「论坛」共用登录分区，公司电脑一般经安全终端免密登录），
//     拿不到再用本机 Edge 的登录状态在无头 Edge 里打开（公司真机探针 Q-1107-25 两轮验证）；
//   - 一天成功一次就不再访问；失败隔 1 小时再试；漏几天没关系，8 天窗口内抓到一次就连得上。
const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('../atomic-write');
const calc = require('../attendance-calc');
const { domainFromEmail, normalizeDomain } = require('../company-forum/sites');
const companyDomain = require('../company-domain');

const RETRY_MS = 60 * 60 * 1000;
const FIRST_DELAY_MS = 45 * 1000;
const TICK_MS = 10 * 60 * 1000;
const LOG_KEEP = 30;
const CARD_API = /(?:^|\/)query(?:Card|Clock)Record(?:[/?#]|$)/i;
const HOLIDAY_API = /queryHolidayCalendarDetails/;
const KEEP_API = /attendanceCompanion|attendanceDocument/;

function extractCardRecords(json) {
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    const st = json.status !== '' && json.status != null ? Number(json.status) : NaN;
    if (json.ok === false || (Number.isFinite(st) && st >= 400)) return null;
  }
  return Array.isArray(json) ? json : (Array.isArray(json?.data) ? json.data : null);
}

function looksLikeCardRecords(arr) {
  if (!Array.isArray(arr) || !arr.length) return false;
  let hasClockField = false;
  for (const x of arr) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
    if (typeof x.attendanceDate !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(x.attendanceDate)) return false;
    if ('holidayDate' in x) return false;
    if ('earlyClockInTime' in x || 'lateClockInTime' in x) hasClockField = true;
  }
  return hasClockField;
}
const { transientEdgeError } = require('../company-xgate');
const extras = require('./extras');
const reminders = require('./reminders');
const backgrounds = require('../attendance-backgrounds');
const hicampus = require('./hicampus');
const HC_RETRY_MS = 60 * 60 * 1000;
const HC_TODAY_RECHECK_MS = 30 * 60 * 1000;
// Edge 错误页文字里的 DNS_PROBE_*（如 DNS_PROBE_FINISHED_NXDOMAIN）也是解析不到（复审 P1）。
const DNS_FAIL = /ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|DNS_PROBE_[A-Z_]+/;
// 连接层失败（浏览器原始报错，如 ERR_CONNECTION_CLOSED (-100) loading '…'）：翻成人话并给下一步，原始代码留在括号里方便排查（11-21 深查 #11）。
const NET_FAIL = /\b(ERR_(?:CONNECTION_(?:CLOSED|REFUSED|RESET|TIMED_OUT|ABORTED|FAILED)|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|NETWORK_CHANGED|NETWORK_ACCESS_DENIED|TIMED_OUT|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|SSL_PROTOCOL_ERROR|EMPTY_RESPONSE))\b/;
function netFailMessage(domain, error) {
  const code = (String(error || '').match(NET_FAIL) || [])[1];
  if (!code) return '';
  return `连不上考勤页 hr.${domain}（网络报错 ${code}）：多半是这台电脑现在没连公司内网（在外面先连 VPN 或回到公司网络），也可能是网络刚好抖了一下。连上内网后点「现在读取」重试；一直这样就点「一键反馈」。`;
}

function hostOf(u) { try { return u ? `（停在 ${new URL(u).host}）` : ''; } catch { return ''; } }

// 考勤页有两种（2026-11-17 同事反馈）：正式员工用 attendanceflow；OD 员工用 servicetimeflow，前一个页读不到他们的打卡。
// 默认先试正式员工页，没截到打卡数据（不是要登录）再试 OD 页；哪页读成功就记下，以后先用它。也可以在考勤设置里指定。
const PAGES = Object.freeze({
  attendance: { label: '正式员工考勤页', path: '/apps/attendanceflow/#/myAttendance' },
  servicetime: { label: 'OD 考勤页', path: '/apps/servicetimeflow/#/myServicetime' },
});
const PAGE_MISS_HINT = '考勤页打开了，但一直没出现打卡记录：多半是考勤系统临时出错或页面改了版，不是你的设置问题。过一会儿点「现在读取」再试；连着几次都这样，请在反馈里附上这条记录。';
const PAGE_ORDER = Object.freeze(['attendance', 'servicetime']);
const normalizePage = (v) => (PAGES[v] ? v : 'auto');

function attendanceUrl(domain, env = process.env, page = 'attendance') {
  if (env.CLAUDE_HUB_ATTENDANCE_URL && env.CLAUDE_HUB_DATA_DIR) {
    // 测试替身：OD 页另给一个地址（CLAUDE_HUB_SERVICETIME_URL），没给就沿用同一个。
    return page === 'servicetime' && env.CLAUDE_HUB_SERVICETIME_URL ? env.CLAUDE_HUB_SERVICETIME_URL : env.CLAUDE_HUB_ATTENDANCE_URL;
  }
  const def = PAGES[page] || PAGES.attendance;
  return domain ? `https://hr.${domain}${def.path}` : '';
}

// 要试的页：用户指定了就只试那一页；自动时上次成功的页排第一，其余按默认顺序。
function pagesToTry(settings = {}) {
  if (PAGES[settings.page]) return [settings.page];
  const last = PAGES[settings.lastPage] ? [settings.lastPage] : [];
  return [...last, ...PAGE_ORDER.filter((p) => !last.includes(p))];
}

// OD 考勤页的接口名和字段名没在真机上核对过：不认接口名，在页面返回的 JSON 里找「一组带日期和打卡时刻的记录」。
// 2026-11-18 审查返工：只认明确表示「实际打卡」的字段（card/clock/punch/sign），startTime/endTime、onDuty/offDuty 这类
// 排班也会用的通用字段一律不认；排班、日历类接口整段跳过；认出不止一组且内容不一致时宁可报「读不到」，不写错考勤。
const DATE_KEYS = ['attendanceDate', 'clockInDate', 'workDate', 'cardDate', 'serviceDate', 'recordDate', 'punchDate', 'signDate', 'date', 'day'];
const FIRST_KEYS = ['earlyClockInTime', 'firstCardTime', 'firstClockTime', 'firstPunchTime', 'clockInTime', 'signInTime', 'firstSignTime', 'punchInTime', 'cardInTime'];
const LAST_KEYS = ['lateClockInTime', 'lastCardTime', 'lastClockTime', 'lastPunchTime', 'clockOutTime', 'signOutTime', 'lastSignTime', 'punchOutTime', 'cardOutTime'];
// 排班 / 日历 / 计划类：接口路径或外层字段名带这些词的，里面的时段不是打卡。
const SCHEDULE_WORD = /shift|schedul|calendar|roster|plan|duty|holiday|排班|班次|日历|计划/i;
const pickKey = (o, keys) => { for (const k of keys) if (o[k] != null && o[k] !== '') return o[k]; return null; };
const clockOf = (v) => { const m = /(?:^|\D)(\d{1,2}):(\d{2})(?!\d)/.exec(String(v ?? '')); return m && Number(m[1]) < 24 ? m[1].padStart(2, '0') + ':' + m[2] : ''; };
const dayOf = (v) => { const m = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(String(v ?? '')); return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : ''; };
function guessRecord(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const first = pickKey(o, FIRST_KEYS), last = pickKey(o, LAST_KEYS);
  const date = dayOf(pickKey(o, DATE_KEYS) || first || last);
  const a = clockOf(first), b = clockOf(last);
  if (!date || (!a && !b)) return null;
  return { attendanceDate: date, earlyClockInTime: a || b, lateClockInTime: b || a, earlyClockTag: o.earlyClockTag || '', lateClockTag: o.lateClockTag || '' };
}
function guessRecords(captured) {
  const found = [];
  const visit = (v, depth, key) => {
    if (depth > 5 || v == null || typeof v !== 'object') return;
    if (key && SCHEDULE_WORD.test(key)) return;
    if (Array.isArray(v)) {
      const recs = v.map(guessRecord).filter(Boolean);
      if (recs.length && recs.length * 2 >= v.length) found.push(recs);
      for (const x of v.slice(0, 50)) visit(x, depth + 1, '');
      return;
    }
    for (const [k, x] of Object.entries(v)) visit(x, depth + 1, k);
  };
  for (const r of captured || []) {
    let p = '';
    try { p = new URL(String(r.url)).pathname; } catch { p = String(r.url || ''); }
    if (SCHEDULE_WORD.test(p)) continue;
    visit(r.json, 0, '');
  }
  if (!found.length) return null;
  // 多组候选：同一份数据重复出现可以，内容互相矛盾就拿不准，按读不到处理。
  const sig = (recs) => JSON.stringify(recs.map((x) => [x.attendanceDate, x.earlyClockInTime, x.lateClockInTime]).sort());
  return found.every((x) => sig(x) === sig(found[0])) ? found[0] : null;
}
// 没认出数据时记下页面调过哪些接口（只留路径末两段，不带参数和内容），下次反馈里就能看到 OD 页实际用的接口名。
// 路径里可能夹着工号、姓名拼音、会话号、令牌，单看字符种类分不出来（纯字母的令牌也有），所以按路径结构处理：
// 1. 紧跟在 profile、session、user、token 这类「身份名词」后面的那一段是取值，一律换成 *；
// 2. 其余段只有能整段拆成常见接口用词（query、attendance、clock、record、list 等）才原样保留，拆不开的都换成 *。
const API_WORDS = new Set(('api apis rest service services servicetime time times flow flows attend attendance attendances companion document documents '
  + 'clock clockin clockout card cards punch record records list lists query get fetch load search find detail details info data page pages paging '
  + 'month monthly day daily week weekly date dates holiday holidays calendar calendars shift shifts schedule schedules work workday workdays '
  + 'user users profile profiles session sessions account accounts employee employees person staff member members auth login logout token tokens '
  + 'config configs setting settings menu menus home index common base public portal ess self current sign signin signout checkin checkout '
  + 'duty overtime leave leaves apply approval approve process task tasks todo message messages notice notices count summary stat stats statistics '
  + 'report reports export sync check status type types dict dictionary enum enums org orgs dept department unit lang resource resources permission '
  + 'permissions role roles batch history absence exception exceptions abnormal rule rules result results view views init item items location area '
  + 'zone timezone team group project version upload file image log logs event events health ping refresh mobile web app front gateway open inner '
  + 'internal external hr pc h5 by of for to in on all new my apps micro').split(' '));
const SHORT_OK = new Set(['hr', 'pc', 'h5', 'by', 'of', 'to', 'in', 'on', 'my']);
const ID_NOUNS = new Set('user users profile profiles session sessions employee employees emp person persons people staff member members account accounts token tokens uid id ids key keys ticket tickets sid auth'.split(' '));
const VERSION_SEG = /^v\d{1,2}$/i;
function splitsIntoWords(word) {
  // 小写串能否整段拆成 API_WORDS 里的词（动态规划），短词只认白名单里的几个，避免随便拼出人名或令牌。
  const ok = [true];
  for (let i = 1; i <= word.length; i++) {
    ok[i] = false;
    for (let j = Math.max(0, i - 16); j < i && !ok[i]; j++) {
      const w = word.slice(j, i);
      ok[i] = ok[j] && API_WORDS.has(w) && (w.length >= 3 || SHORT_OK.has(w));
    }
  }
  return ok[word.length];
}
function isStaticApiSegment(seg) {
  if (VERSION_SEG.test(seg)) return true;
  if (!/^[A-Za-z][A-Za-z_-]{0,39}$/.test(seg)) return false;
  // 驼峰和下划线、连字符都拆开逐个看：queryAttendList → query attend list。
  const parts = seg.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[\s_-]+/).filter(Boolean);
  return parts.length > 0 && parts.every((x) => splitsIntoWords(x.toLowerCase()));
}
function maskPath(segments) {
  return segments.map((x, i) => {
    const prev = i > 0 ? segments[i - 1].toLowerCase() : '';
    return ID_NOUNS.has(prev) || !isStaticApiSegment(x) ? '*' : x;
  });
}
function apiPaths(captured) {
  const out = [];
  for (const r of captured || []) {
    try {
      const p = maskPath(new URL(r.url).pathname.split('/').filter(Boolean)).slice(-2).join('/');
      if (p && /[A-Za-z]/.test(p) && !out.includes(p)) out.push(p);
    } catch { /* 不是完整网址 */ }
  }
  return out.slice(0, 8);
}
// 写进错误、日志前：网址只留主机名（路径和参数里可能有身份信息），邮箱打码。
function scrubError(text) {
  return String(text || '')
    .replace(/\b(?:https?|wss?):\/\/([A-Za-z0-9.:-]+)[\x21-\x7e]*/gi, (_, host) => host)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '***@***');
}

// 计算口径：用户以前自己改过核心工作时间或开过弹性制的，保持手动（不擅自换掉他选的）；其余默认自动按公司班次。
// 只点过「保存」、时间没改的（存下的就是默认值）不算改过。
function shiftModeOf(s = {}) {
  if (s.shiftMode === 'auto' || s.shiftMode === 'manual') return s.shiftMode;
  const wt = s.workTime ? calc.normalizeWorkTime(s.workTime).workTime : null;
  const custom = !!wt && Object.keys(calc.DEFAULT_WORK_TIME).some((k) => wt[k] !== calc.DEFAULT_WORK_TIME[k]);
  return custom || (s.flex && s.flex.on) ? 'manual' : 'auto';
}

function holidaysFrom(list) {
  const out = {};
  for (const h of Array.isArray(list) ? list : []) {
    const d = String(h?.holidayDate || '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) out[d] = String(h.holidayName || h.holidayType || '假期').slice(0, 40);
  }
  return out;
}

class CompanyAttendance {
  constructor(deps = {}) {
    this.deps = deps;
    this.dir = path.join(deps.dataDir, 'company-attendance');
    this.timers = [];
    this.syncing = null;
  }
  file(name) { return path.join(this.dir, name + '.json'); }
  read(name, fallback) { try { return JSON.parse(fs.readFileSync(this.file(name), 'utf8')); } catch { return fallback; } }
  write(name, value) { fs.mkdirSync(this.dir, { recursive: true }); writeFileAtomic(fs, this.file(name), JSON.stringify(value, null, 1)); }
  now() { return this.deps.now ? this.deps.now() : new Date(); }
  todayKey() { return calc.dateKey(this.now()); }

  settings() {
    const s = this.read('settings', {});
    const own = companyDomain.siteDomain(s.domain || '');
    const fromEmail = companyDomain.companyDomainOf((() => { try { return this.deps.accountEmail?.() || ''; } catch { return ''; } })());
    const known = own || fromEmail ? null : companyDomain.knownDomain(this.deps.dataDir);
    return { domain: own || fromEmail || known.domain, domainFrom: own ? 'settings' : fromEmail ? 'assistant-email' : known.from, autoDaily: s.autoDaily !== false, workTime: calc.normalizeWorkTime(s.workTime).workTime, flex: calc.normalizeFlex(s.flex).flex,
      shiftMode: shiftModeOf(s), otWindow: s.otWindow === true, reminders: reminders.normalizeReminders(s.reminders), hicampus: s.hicampus !== false, calendarMarks: s.calendarMarks !== false, calendarBg: backgrounds.normalizeId(s.calendarBg),
      page: normalizePage(s.page), lastPage: PAGES[s.lastPage] ? s.lastPage : '' };
  }
  // 设置里没有时自动找（内置默认、WeLink 账号），找到就记下，用户不用手填。
  async ensureDomain() {
    const cur = this.settings();
    if (cur.domain) return cur.domain;
    const r = await companyDomain.resolveDomain(this.deps.dataDir, { lookupEmail: this.deps.lookupEmail || null, gitEmail: this.deps.gitEmail || null });
    if (r.domain) this.changed();
    return r.domain;
  }
  setSettings(input = {}) {
    // 入参归一（终审必改 5）：null、非对象当空补丁；值为 undefined 的键当没给，不覆盖已存的值。
    const clean = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
    const patch = input && typeof input === 'object' ? clean(input) : {};
    const s = this.read('settings', {});
    // 填公司邮箱或域名都行。
    if (patch.domain !== undefined) s.domain = String(patch.domain).includes('@') ? domainFromEmail(patch.domain) : normalizeDomain(patch.domain);
    if (patch.autoDaily !== undefined) s.autoDaily = !!patch.autoDaily;
    if (patch.page !== undefined) s.page = normalizePage(patch.page);
    if (patch.hicampus !== undefined) s.hicampus = !!patch.hicampus;
    if (patch.calendarMarks !== undefined) s.calendarMarks = !!patch.calendarMarks;
    if (patch.calendarBg !== undefined) s.calendarBg = backgrounds.normalizeId(patch.calendarBg);
    if (patch.otWindow !== undefined) s.otWindow = !!patch.otWindow;
    if (patch.shiftMode !== undefined) s.shiftMode = patch.shiftMode === 'manual' ? 'manual' : 'auto';
    if (patch.workTime !== undefined) {
      if (patch.workTime === null) delete s.workTime;
      else {
        // 只给了部分时间：先和已存的（没有就默认）合并再校验，没给的字段不被重置成默认值。
        const n = calc.normalizeWorkTime({ ...calc.DEFAULT_WORK_TIME, ...(s.workTime || {}), ...(typeof patch.workTime === 'object' ? clean(patch.workTime) : {}) });
        if (!n.ok) throw new Error('核心工作时间不对：' + n.error);
        s.workTime = n.workTime;
      }
    }
    // 日常提醒开关（满工时、缺卡、周末上班、节假日、晚走关怀），只认这 5 个布尔值，没给的保持原样。
    if (patch.reminders && typeof patch.reminders === 'object') s.reminders = reminders.normalizeReminders({ ...reminders.normalizeReminders(s.reminders), ...clean(patch.reminders) });
    if (patch.flex !== undefined) {
      if (patch.flex === null) delete s.flex;
      else if (typeof patch.flex === 'object') {
        const f = clean(patch.flex);
        const merged = { ...calc.normalizeFlex(s.flex).flex, ...f };
        if (merged.on === false) {
          // 没开弹性制：只记「关」，已存的其他弹性制参数原样保留，不校验这次表单里的其他项。
          s.flex = { ...(s.flex || calc.DEFAULT_FLEX), on: false };
        } else {
          const n = calc.normalizeFlex(merged);
          if (!n.ok) throw new Error('弹性工作制设置不对：' + n.error);
          s.flex = n.flex;
        }
      }
    }
    this.write('settings', s);
    this.changed();
    return this.settings();
  }

  start() {
    this.stop();
    void this.ensureDomain().catch(() => {});
    if (this.deps.noTimer) return;
    this.timers.push(setTimeout(() => { void this.tick().catch(() => {}); }, FIRST_DELAY_MS));
    this.timers.push(setInterval(() => { void this.tick().catch(() => {}); }, TICK_MS));
  }
  stop() { for (const t of this.timers) { clearTimeout(t); clearInterval(t); } this.timers = []; }
  close() { this.stop(); }

  // 今天还没成功、距上次尝试超过 1 小时、不在 0–6 点：才去访问。
  // allowNight：用户此刻打开了考勤页，不受夜间限制；后台定时仍然避开 0–6 点。
  shouldRun({ allowNight = false } = {}) {
    const st = this.read('state', {});
    const now = this.now();
    if (!this.settings().autoDaily) return false;
    if (st.lastSuccessDay === this.todayKey()) return false;
    // 上次因为没找到域名失败、现在找到了：不用等 1 小时。
    // （旧版本的这类失败没有 needsDomain 标记，按报错文字认。）
    const domainFail = st.lastResult && !st.lastResult.ok && (st.lastResult.needsDomain || (!st.lastResult.dnsFail && /公司域名/.test(String(st.lastResult.error || ''))));
    if (domainFail && this.settings().domain) return allowNight || now.getHours() >= 6;
    if (!allowNight && now.getHours() < 6) return false;
    return !st.lastAttemptAt || now.getTime() - Date.parse(st.lastAttemptAt) >= RETRY_MS;
  }
  // 补读上班卡（2026-12-08，满工时提醒要用）：今天已经读成功、但那次读得早，还没有今天的上班卡时，
  // 工作日 10:00 后再读一次；不论成败，每天最多补这一次。
  arrivalRetryDue() {
    const st = this.read('state', {});
    const today = this.todayKey();
    if (!this.settings().autoDaily || st.lastSuccessDay !== today || st.arrivalRetryDay === today) return false;
    if (this.now().getHours() < 10) return false;
    const holidays = {};
    for (const k of Object.keys(this.read('holidays', {}) || {})) holidays[k] = true;
    if (!calc.isWorkKind(calc.dayKind(today, { holidays }))) return false;
    return !this.read('records', []).some((r) => r && r.date === today);
  }
  async tick() {
    if (this.shouldRun()) await this.sync({ reason: 'daily' });
    // 已有读取在跑（手动刷新、打开页面触发的）时不补读、也不先记标记：等它跑完，下一次 tick 再看拿没拿到上班卡（终审必改 3）。
    else if (!this.syncing && this.arrivalRetryDue()) {
      this.write('state', { ...this.read('state', {}), arrivalRetryDay: this.todayKey() });
      await this.sync({ reason: 'arrival' });
    }
    this.redLine(); this.dailyReminders();
  }

  // 日常提醒（reminders.js）：满工时、缺卡、周末上班、节假日倒计时、晚走关怀；每天最多 2 条，红线提醒另算。只用本机记录。
  dailyReminders() {
    const publish = this.deps.publish;
    if (typeof publish !== 'function') return [];
    try {
      const status = this.status();
      const st = this.read('state', {});
      const r = reminders.dueNotices(st.remindersTold || null, this.now(), { records: status.records, rules: status.rules, holidays: status.holidays, forms: status.forms, reminders: status.settings.reminders });
      if (r.notices.length || JSON.stringify(r.state) !== JSON.stringify(st.remindersTold || null)) this.write('state', { ...this.read('state', {}), remindersTold: r.state });
      for (const n of r.notices) publish(n);
      return r.notices;
    } catch { return []; }
  }

  // 加班红线提醒（2026-11-09，交给桌宠说）：按本月节奏会超 80 小时时，每天说两次——
  // 取到当天数据后说一次「今天约几点前走」，快到那个时刻（前 20 分钟内）再提醒一次。数据只用本机记录，不额外访问考勤系统。
  redLine() {
    const publish = this.deps.publish;
    if (typeof publish !== 'function') return null;
    try {
      const status = this.status();
      const holidays = {};
      for (const k of Object.keys(status.holidays || {})) holidays[k] = true;
      const r = status.rules || calc.rulesFromWorkTime({});
      const opts = { holidays, rules: calc.calcRules(r), forms: status.forms || {} };
      const today = status.today, days = calc.buildDays(status.records || [], opts);
      const m = calc.monthReport(days, today.slice(0, 7), today, opts);
      if (!(m.willExceed || m.over) || m.workdays < 2 || !calc.isWorkKind(calc.dayKind(today, opts))) return null;
      const st = this.read('state', {}), told = st.redLineTold || {};
      const projected = Math.round(m.projected / 60), leave = m.perDayAllowance >= 0 ? calc.formatLeaveBy(m.leaveBy) : '';
      const base = { kind: 'attendance', notify: true, page: 'attendance', tone: 'bad', cta: '打开考勤' };
      let notice = null;
      const now = this.now(), minute = now.getHours() * 60 + now.getMinutes();
      if (told.day !== today) {
        notice = { ...base, id: 'attendance-redline:' + today, title: m.over ? '本月加班已过 80 小时红线' : `本月加班预计 ${projected} 小时，会超红线`,
          text: leave
            ? `想守住 80 小时：剩 ${m.leftWorkdays} 个工作日，${leave.startsWith('次日') ? '' : '今天'}约 ${leave} 前走。`
            : m.over
              ? '本月净加班已超过红线，后面几天尽量早点走、周末别来。'
              : m.workdayCapped
                ? `剩 ${m.leftWorkdays} 个工作日按 ${calc.fmtClock(r.workTo)} 截止算不会再超，周末别来。`
                : `剩 ${m.leftWorkdays} 个工作日，请留意本月剩余加班额度。` };
        this.write('state', { ...st, redLineTold: { day: today, evening: false } });
      } else if (!told.evening && leave && m.leaveBy - minute <= 20 && m.leaveBy - minute >= 0) {
        notice = { ...base, id: 'attendance-leave:' + today, title: `该准备走了：约 ${leave} 前离开`, text: `按 80 小时红线算的${leave.startsWith('次日') ? '次日凌晨' : '今天'}离开时间；本月预计 ${projected} 小时。` };
        this.write('state', { ...st, redLineTold: { ...told, evening: true } });
      }
      if (notice) publish(notice);
      return notice;
    } catch { return null; }
  }

  // 取数顺序（2026-12-02 改）：先用无头 Edge（复用本机 Edge 登录状态，公司 xGate 免密在 Edge 里生效，真机 7–8 秒登上）；
  // Edge 用不了（没装、没资料、起不来）或没读到才退到 Hub 自己的隐藏窗口。没注入 Edge 的环境（测试假站点）照旧只走 Hub 窗口。
  // 审查返工（P0、P1-2）：
  //   - Edge 停在登录页时，只有 Hub 窗口以前登上过（hubKnown）才再试它，没登过的不白等 25–55 秒（xGate 免密在 Hub 窗口里不生效）；
  //   - Edge 是断网、没连内网这类网络失败时，不再试 Hub 窗口（同一个网络，只会再白等），原样报网络原因；
  //     Hub 窗口停在登录页时不算「要登录」，同步才会接着换 OD 考勤页试，网络失败也不会被说成「要登录」。
  async capture(url, page = 'attendance', { hubKnown = false, alsoHicampus = null } = {}) {
    const paused = () => this.deps.w3Paused?.() ? { ok: false, paused: true, needsLogin: true, error: '已退出 w3 登录，自动登录已暂停' } : null;
    const signedOut = paused();
    if (signedOut) return signedOut;
    const tries = [];
    const od = page === 'servicetime';
    const pick = (r) => (r ? (Array.isArray(r.json) ? r.json : r.json?.data) : null);
    const pickCard = (r) => {
      if (!r) return null;
      const httpStatus = r.status !== '' && r.status != null ? Number(r.status) : NaN;
      if (Number.isFinite(httpStatus) && httpStatus >= 400) return null;
      return extractCardRecords(r.json);
    };
    const fromCap = (cap, via) => {
      const card = (cap.json || []).find((r) => CARD_API.test(String(r.url)) && pickCard(r) !== null)
        || (!od ? (cap.json || []).find((r) => KEEP_API.test(String(r.url)) && !HOLIDAY_API.test(String(r.url)) && looksLikeCardRecords(pickCard(r))) : null);
      const hol = (cap.json || []).find((r) => HOLIDAY_API.test(String(r.url)));
      const more = () => { const acc = { shift: null, forms: [], stats: [] }; for (const r of cap.json || []) { try { extras.collect(acc, r.url, r.json, r.post); } catch { /* 认不出就跳过 */ } } return acc.shift || acc.forms.length || acc.stats.length ? acc : null; };
      if (card) return { ok: true, via, records: pickCard(card), holidays: pick(hol), extras: more() };
      const guessed = od && !cap.needsLogin ? guessRecords(cap.json) : null;
      if (guessed) return { ok: true, via, records: guessed, holidays: pick(hol), extras: more() };
      const seen = od && !cap.needsLogin ? apiPaths(cap.json) : [];
      tries.push({ via, needsLogin: !!cap.needsLogin, error: cap.needsLogin ? `需要登录${hostOf(cap.finalUrl)}` : '没截到打卡记录' + (seen.length ? `（页面接口：${seen.join('、')}）` : '') });
      return null;
    };
    const browserOpts = { url, clickText: '打卡记录', clickUnless: CARD_API, api: od ? null : KEEP_API, maxMs: 30000, loginGraceMs: 25000 };
    if (this.deps.edgeCapture && !od) {
      let r;
      // alsoHicampus：HR 读成功后在同一个 Edge 里顺路查园区门禁（不另起 Edge），需要时才带。
      try { r = await this.deps.edgeCapture(alsoHicampus ? { url, alsoHicampus } : { url }); } catch (e) { r = { ok: false, error: e.message, unavailable: true }; }
      if (r.paused || r.busy) return r;
      if (r.ok) return r;
      tries.push({ via: 'edge', needsLogin: !!r.needsLogin, unavailable: !!r.unavailable, transient: !!r.unavailable && transientEdgeError(r.error), pageMiss: !!r.pageMiss, error: r.error || (r.needsLogin ? '需要登录' : '失败') });
    } else if (this.deps.edgeBrowser && od) {
      let got = null;
      // 通用 Edge 抛错 = 没起来或连不上（拿到的页面结果都走返回值），按「没用上」算。
      try { got = fromCap(await this.deps.edgeBrowser.capture(browserOpts), 'edge'); } catch (e) { tries.push({ via: 'edge', needsLogin: false, unavailable: true, transient: transientEdgeError(e.message), error: e.message }); }
      if (got) return got;
    }
    const pausedAfterEdge = paused();
    if (pausedAfterEdge) return pausedAfterEdge;
    const edge = tries.find((t) => t.via === 'edge');
    const edgeNetFail = !!edge && !edge.needsLogin && !edge.pageMiss && (DNS_FAIL.test(edge.error) || NET_FAIL.test(edge.error));
    let hubAtLogin = false;
    if (this.deps.browser && !edgeNetFail && !(edge?.needsLogin && !hubKnown)) {
      let cap;
      try { cap = await this.deps.browser.capture(browserOpts); } catch (e) { cap = null; tries.push({ via: 'hub', needsLogin: false, unavailable: true, error: e.message }); }
      if (cap) { const got = fromCap(cap, 'hub'); if (got) return got; hubAtLogin = !!cap.needsLogin; }
    }
    const ran = tries.filter((t) => !t.unavailable);
    return { ok: false, needsLogin: ran.length > 0 && ran.every((t) => t.needsLogin), edgeUnavailable: !!edge?.unavailable, edgeTransient: !!edge?.transient, hubAtLogin, pageMiss: !!edge?.pageMiss,
      error: tries.map((t) => (t.via === 'hub' ? 'Hub 窗口：' : 'Edge：') + t.error).join('；') || '没有可用的取数方式' };
  }
  // 班次、请假公干单据、公司月度统计（extras.js）：各存一个文件；读不到的保留上次的，不清空。
  saveExtras(x, at) {
    if (!x) return;
    try {
      if (x.shift) this.write('shift', { ...x.shift, fetchedAt: at });
      if (x.forms && x.forms.length) this.write('forms', extras.mergeForms(this.read('forms', {}), x.forms));
      if (x.stats && x.stats.length) this.write('company-stats', extras.mergeStats(this.read('company-stats', {}), x.stats));
    } catch { /* 补充数据写失败不影响打卡记录 */ }
  }
  readShift() {
    return extras.normalizeShiftRests(this.read('shift', null));
  }
  // 当前计算口径：自动（默认）且读到过班次 → 按公司班次；否则用设置里的核心工作时间 / 弹性制。
  rules(settings = this.settings(), shift = this.readShift()) {
    const normalizedShift = extras.normalizeShiftRests(shift);
    if (settings.shiftMode === 'auto' && normalizedShift) { const r = calc.rulesFromShift(normalizedShift, { otWindow: settings.otWindow }); if (r) return r; }
    return calc.rulesFromWorkTime(settings.workTime, settings.flex);
  }
  // Hub 隐藏窗口以前登上过考勤（读成功过，或在 Hub 登录窗口里登过）：Edge 停在登录页时仍值得再试它（审查 P1-2，不丢旧登录）。
  // 老版本没记 hubOkAt：看读取记录里有没有晚于上次失效的 Hub 窗口成功。
  hubKnown(st = this.read('state', {})) {
    if (st.hubOkAt || st.hubLoginAt) return true;
    const gone = String(st.hubExpiredAt || '');
    return (st.log || []).some((e) => e && e.ok && e.via === 'hub' && String(e.at || '') > gone);
  }

  sync({ reason = 'manual' } = {}) {
    if (this.syncing) return this.syncing;
    this.syncing = (async () => {
      // state.json 里还有别人写的字段（提醒防重复、红线、补读标记）：同步要 8–55 秒，期间 tick 可能写过它们。
      // 所以开头读到的 st 只用来判断，结尾重读一次、只合并同步自己负责的字段（终审必改 3）。
      const st = this.read('state', {});
      const at = this.now().toISOString();
      const own = { lastAttemptAt: at }, drop = [];
      st.lastAttemptAt = at;
      this.write('state', { ...this.read('state', {}), lastAttemptAt: at });
      this.changed();
      const domain = await this.ensureDomain().catch(() => '');
      let entry;
      if (!attendanceUrl(domain)) entry = { at, reason, ok: false, needsDomain: true, error: '没能自动找到公司域名（助理设置、WeLink 账号里都没有公司邮箱）：在下面填一下你的公司邮箱就行' };
      else {
        // 依次试各考勤页，读到就停；要登录时不换页（各页是同一个登录）。
        let r, page;
        const fails = [];
        const hubKnown = this.hubKnown(st);
        let hubAtLogin = false, pageMiss = false;
        // 园区门禁顺路取：HR 刚读成功时按这次读到的日期判断还缺什么，缺才让同一个 Edge 顺路去查（真机只起一次 Edge）。
        let hcReq = null;
        const alsoHicampus = (hr) => {
          if (this.hcRun) return null;
          const dates = (hr && Array.isArray(hr.records) ? hr.records : []).map((x) => calc.normalizeRecord(x)?.date).filter(Boolean);
          hcReq = this.hicampusGate({ reason, extraDates: dates });
          return hcReq ? { url: hcReq.url, ranges: hcReq.plan.ranges } : null;
        };
        for (page of pagesToTry(this.settings())) {
          try { r = await this.capture(attendanceUrl(domain, process.env, page), page, { hubKnown, alsoHicampus }); } catch (e) { r = { ok: false, error: e.message }; }
          if (r.hubAtLogin) hubAtLogin = true;
          // 前一页已登上但认不出打卡记录、这一页却停在登录页：不改口报「要登录」，两页的原话都留在详情里（审查 P2）。
          if (!r.ok && r.needsLogin && pageMiss && !r.paused) { fails.push(`${PAGES[page].label}：${r.error || '需要登录'}`); r = { ...r, needsLogin: false }; break; }
          if (r.pageMiss) pageMiss = true;
          // 要登录、或连不上网（断网、没连内网）时不换页：各页是同一个登录、同一个网络，换页只会再白等（审查 P0/P1-2）。
          if (r.ok || r.needsLogin || r.busy || DNS_FAIL.test(String(r.error || '')) || NET_FAIL.test(String(r.error || ''))) break;
          fails.push(`${PAGES[page].label}：${r.error || '失败'}`);
        }
        if (!r.ok && !r.needsLogin && fails.length > 1) r = { ...r, error: fails.join('；'), triedPages: true };
        if (!r.ok && !r.needsLogin && !r.busy && pageMiss && !DNS_FAIL.test(String(r.error || '')) && !NET_FAIL.test(String(r.error || ''))) {
          r = { ...r, error: `${PAGE_MISS_HINT}详情：${r.error || '失败'}` };
        }
        // 地址解析不到（ERR_NAME_NOT_RESOLVED）：换哪个考勤页都没用，说清两种可能，界面就地给改域名的输入框。
        if (!r.ok && !r.needsLogin && DNS_FAIL.test(String(r.error || ''))) {
          r = { ...r, dnsFail: true, triedPages: false, error: `打不开 hr.${domain}（这个地址解析不到）：多半是这台电脑现在没连公司内网（在外面先连 VPN 或回到公司网络），或者公司域名不对。连上内网后点「现在读取」；域名不对就在下面改成公司主域名再读。` };
        }
        else if (!r.ok && !r.needsLogin && NET_FAIL.test(String(r.error || ''))) {
          r = { ...r, netFail: true, triedPages: false, error: netFailMessage(domain, r.error) };
        }
        if (r.ok && Array.isArray(r.records)) {
          const merged = calc.mergeRecords(this.read('records', []), r.records, at);
          this.write('records', merged.list);
          const hol = holidaysFrom(r.holidays);
          if (Object.keys(hol).length) this.write('holidays', { ...this.read('holidays', {}), ...hol });
          this.saveExtras(r.extras, at);
          entry = { at, reason, ok: true, via: r.via, page, got: r.records.length, added: merged.added, updated: merged.updated };
          const saved = this.read('settings', {});
          if (saved.lastPage !== page) this.write('settings', { ...saved, lastPage: page });
          own.lastSuccessAt = at;
          own.lastSuccessDay = this.todayKey();
          if (hcReq && r.hicampus) { try { this.hicampusApply(hcReq.plan, r.hicampus, at, reason); } catch { /* 门禁写不进不影响 HR */ } }
          if (r.via === 'hub') own.hubOkAt = at;
        } else entry = { at, reason, ok: false, needsLogin: !!r.needsLogin, triedPages: !!r.triedPages, ...(r.edgeUnavailable ? { edgeUnavailable: true } : {}), ...(r.edgeTransient ? { edgeTransient: true } : {}), ...(r.dnsFail ? { dnsFail: true } : {}), ...(r.netFail ? { netFail: true } : {}), error: scrubError(r.error) || '失败' };
        // 员工助手（在线才试）顺带读考勤首页上的「待处理考勤异常」和月结截止提示；打卡明细它取不到（接口请求加密，见 weclawSummary）。
        // 不等它：同步照原样先结束、先存状态，摘要读到后单独补写。
        this.summaryPending = this.weclawSummary(domain).then((sum) => {
          if (!sum) return;
          // 单独一个文件：不和同步写 state 抢（同步开头读、结尾写 state，中间补写会被覆盖）。
          this.write('weclaw-summary', sum);
          this.changed();
        }).catch(() => {});
        // 打卡记录卡在登录上：装了员工助手的人提示可以打开它（没装的不提）。
        if (!entry.ok && entry.needsLogin && this.weclawInstalled()) entry.weclawHint = 'open';
        // Hub 窗口里那份旧登录这次也停在登录页：已经失效，之后 Edge 停在登录页时不再陪着白等它。
        if (!entry.ok && hubAtLogin) { drop.push('hubOkAt', 'hubLoginAt'); own.hubExpiredAt = at; }
        // 停在登录页：体检本机 xGate，提醒是没运行还是没打开 w3 免密登录（core/company-xgate.js）。
        if (!entry.ok && entry.needsLogin) { try { entry.loginHint = await (this.deps.diagnoseLogin || require('../company-xgate').diagnoseLogin)(); } catch { /* 体检失败不影响 */ } }
      }
      const cur = this.read('state', {});
      for (const k of drop) delete cur[k];
      Object.assign(cur, own, { log: [entry, ...(cur.log || [])].slice(0, LOG_KEEP), lastResult: entry });
      this.write('state', cur);
      return entry;
    })().finally(() => { this.syncing = null; this.changed(); });
    return this.syncing;
  }

  // 「YYYY年M月考勤数据处理将于…截止」，但没有逐日打卡时刻（打卡记录的请求是加密的，换几个页面地址都回到首页），
  // 所以打卡明细仍走原来的 Hub 窗口 / 无头 Edge，员工助手只补这两项摘要。不在线、没登录、被熔断时直接跳过，不影响原流程。
  async weclawSummary(domain) {
    const wf = this.deps.weclaw;
    if (!wf || !domain || pagesToTry(this.settings())[0] !== 'attendance') return null;
    try {
      if (!(await wf.usable('attendance'))) return null;
      const r = await wf.fetchPage(attendanceUrl(domain, process.env, 'attendance'), { format: 'text' });
      const sum = r.ok ? require('../weclaw-fetch').attendanceSummary(r.content) : null;
      if (!sum) { wf.fail('attendance', r.ok ? 'parse' : r.code); return null; }
      wf.succeed('attendance');
      return { at: this.now().toISOString(), anomalies: sum.anomalies, deadline: sum.deadline };
    } catch { return null; }
  }
  weclawInstalled() { try { return !!this.deps.weclaw?.isInstalled(); } catch { return false; } }

  // 「免密登录」按钮（2026-12-02 改）：不再弹 Hub 自己的登录窗口（xGate 免密在里面不生效），直接用无头 Edge 免密读一次；
  // 还停在登录页时，结果里带 xGate 体检的提醒。
  // 审查返工：
  //   - P1-4 并发：连点两次、或点时正好在自动读取，都只跑一轮「登录读取」；先等手头的读取结束，再读一次新的（不拿点之前开始的旧结果当登录结果）；
  //   - P1-1 兜底：本机没有 Edge 或没有 Edge 用户资料（没用过 Edge）、或这次 Edge 根本没起来时，退回原来的 Hub 登录窗口，让人能照旧登录。
  login() {
    if (this.loginRun) return this.loginRun;
    this.loginRun = (async () => {
      if (!this.edgeUsable().ok && this.deps.browser?.login) return this.hubWindowLogin();
      let entry = await this.freshSync('login');
      // Edge 只是偶发没起来（排队、内存、取消）：先再试一次，仍起不来才退回 Hub 登录窗口（复审 P2）。
      if (entry && !entry.ok && entry.needsLogin && entry.edgeUnavailable && entry.edgeTransient) entry = await this.freshSync('login');
      if (entry && !entry.ok && entry.needsLogin && entry.edgeUnavailable && this.deps.browser?.login) return this.hubWindowLogin();
      return this.loginResult(entry);
    })().finally(() => { this.loginRun = null; });
    return this.loginRun;
  }
  loginResult(r) { return r && r.ok ? { ok: true, entry: r } : { ok: false, needsLogin: !!r?.needsLogin, loginHint: r?.loginHint || null, error: r?.loginHint?.text || r?.error || '没能登录' }; }
  // 等手头的读取（自动、打开页面触发的）结束后，再开一轮新的读取。
  async freshSync(reason) {
    while (this.syncing) { try { await this.syncing; } catch { /* 上一轮失败不影响 */ } }
    return this.sync({ reason });
  }
  // 只有本机体检明确说 Edge 用不了才退回登录窗口；体检本身出错按能用处理（照新路线走，不弹窗）。
  edgeUsable() {
    try { return this.deps.edgeReady ? this.deps.edgeReady() || { ok: true } : { ok: true }; } catch { return { ok: true }; }
  }
  // 原来的登录路径：弹 Hub 自己的登录窗口登一次（Cookie 存在 Hub 的登录分区），登好后记下，再读一次。
  async hubWindowLogin() {
    const url = attendanceUrl(await this.ensureDomain().catch(() => ''), process.env, pagesToTry(this.settings())[0]);
    if (!url) return { ok: false, error: '没能自动找到公司域名：在考勤设置里填一下你的公司邮箱就行' };
    let w;
    try { w = await this.deps.browser.login({ url, base: url, title: '登录（AI Hub 考勤）' }); } catch (e) { w = { ok: false, error: e.message }; }
    if (!w?.ok) return { ok: false, viaWindow: true, error: w?.error || '登录窗口关掉了，没有登录完成；需要时再点一次' };
    // 先等手头的读取写完 state 再记登录（否则会被它结尾的写回盖掉），记完紧接着开新一轮读取。
    while (this.syncing) { try { await this.syncing; } catch { /* 上一轮失败不影响 */ } }
    const st = this.read('state', {});
    st.hubLoginAt = this.now().toISOString();
    this.write('state', st);
    return { ...this.loginResult(await this.sync({ reason: 'login' })), viaWindow: true };
  }

  // ---------- 园区门禁估算（2026-12-10，A 历史回填 + B 今日首卡）----------
  // 只在三个时机按需取：HR 例行/手动读取成功后、用户打开考勤页、点「刷新」；不加任何定时轮询。
  // 历史：只补今年本地缺的月份，拉过的旧月份不再拉；今天：HR 还没有今天的记录时取首卡，取到就缓存（手动刷新才更新末卡）。
  hicampusOn(settings = this.settings()) {
    return !!settings.hicampus && process.env.CLAUDE_HUB_ATTENDANCE_HICAMPUS !== '0' && typeof this.deps.edgeCapture === 'function';
  }
  holidayOpts() { const holidays = {}; for (const k of Object.keys(this.read('holidays', {}) || {})) holidays[k] = true; return { holidays }; }
  hicampusPlan({ reason = 'open', extraDates = [] } = {}) {
    const hc = this.read('hicampus', {}) || {};
    const today = this.todayKey();
    const hrDates = [...this.read('records', []).map((r) => r && r.date).filter(Boolean), ...extraDates];
    const months = hicampus.monthsToFetch(hc, hrDates, today, this.holidayOpts());
    const ranges = hicampus.rangesOf(months, today);
    const t = hc.today && hc.today.date === today ? hc.today : null;
    const checked = t ? Date.parse(t.checkedAt || t.at || '') || 0 : 0;
    // 今天：HR 已有今天记录就不取；已经拿到首卡时只有手动刷新才再取（更新最新末卡）；还没刷卡的，30 分钟内不重复看。
    const needToday = !hrDates.includes(today) && (reason === 'manual' || !t || (!t.first && this.now().getTime() - checked >= HC_TODAY_RECHECK_MS));
    if (needToday && !ranges.some((r) => r.to >= today)) {
      const last = ranges[ranges.length - 1];
      if (last && calc.shiftDay(last.to, 1) === today) last.to = today; else ranges.push({ from: today, to: today });
    }
    return { months, ranges, needToday };
  }
  // 这次要不要取门禁：开关、失败冷却（手动刷新除外 1 小时内不再试）、后台例行避开 0–6 点、确实缺东西才取。返回 { plan, url } 或 null。
  hicampusGate({ reason = 'open', extraDates = [] } = {}) {
    const settings = this.settings();
    if (!this.hicampusOn(settings)) return null;
    const lr = (this.read('hicampus', {}) || {}).lastResult;
    if (reason !== 'manual' && lr && !lr.ok && this.now().getTime() - (Date.parse(lr.at || '') || 0) < HC_RETRY_MS) return null;
    if (reason === 'daily' && this.now().getHours() < 6) return null;
    const plan = this.hicampusPlan({ reason, extraDates });
    const url = hicampus.portalUrl(settings.domain);
    if (!plan.ranges.length || !url) return null;
    return { plan, url };
  }
  // 把一次门禁查询结果并进 hicampus.json（顺路取和单独取共用）。
  hicampusApply(plan, r, at, reason) {
    const today = this.todayKey();
    const hc = this.read('hicampus', {}) || {};
    let next = { ...hc };
    if (r && r.ok) {
      // 只记查成功的时段覆盖的月份；整月一条都没有的月份先不记，下次再确认一次（探路见过偶发回 0 条），连续两次都空才算拉过。
      const zero = { ...(hc.zero || {}) };
      const done = [];
      for (const ym of plan.months) {
        const rg = (r.ranges || []).find((x) => x.from <= `${ym}-31` && x.to >= `${ym}-01`);
        if (!rg || !rg.ok) continue;
        const has = Object.keys(r.days || {}).some((k) => k.startsWith(ym));
        if (!has && (zero[ym] || 0) < 1) { zero[ym] = (zero[ym] || 0) + 1; continue; }
        delete zero[ym];
        done.push(ym);
      }
      next = hicampus.mergeFetch(hc, { dayMap: r.days || {}, months: done, todayKey: today, at, today: plan.needToday });
      next.zero = zero;
    }
    next.lastResult = { at, reason, ok: !!(r && r.ok), ...(r && r.ok ? { days: Object.keys(r.days || {}).length } : { needsLogin: !!(r && r.needsLogin), error: scrubError(r && r.error) || '失败' }) };
    this.write('hicampus', next);
    return next.lastResult;
  }
  // 单独取（打开考勤页时 HR 已是新的、不跑 HR 读取，只差门禁）：自己起一次 Edge。
  hicampusSync({ reason = 'open' } = {}) {
    if (this.hcRun) return this.hcRun;
    if (this.syncing) return Promise.resolve(null); // HR 读取进行中：由它顺路取，不并行再起 Edge
    const g = this.hicampusGate({ reason });
    if (!g) return Promise.resolve(null);
    this.hcRun = (async () => {
      const at = this.now().toISOString();
      this.changed();
      let r;
      try { r = await this.deps.edgeCapture({ url: g.url, hicampus: { ranges: g.plan.ranges } }); } catch (e) { r = { ok: false, error: e.message }; }
      return this.hicampusApply(g.plan, r, at, reason);
    })().finally(() => { this.hcRun = null; this.changed(); });
    return this.hcRun;
  }
  // 给界面的园区估算：只给 HR 没有的日子（HR 永远优先），今天单独给「到岗 · 预计满工时」。
  hicampusStatus(records, rules, settings) {
    const hc = this.read('hicampus', null);
    const today = this.todayKey();
    const hrDates = new Set(records.map((r) => r && r.date));
    const days = {};
    for (const [k, v] of Object.entries((hc && hc.days) || {})) if (!hrDates.has(k) && k < today) days[k] = { first: v.first, last: v.last };
    return {
      on: this.hicampusOn(settings), days, estimatedDays: Object.keys(days).length,
      today: hicampus.todayEstimate(hc && hc.today, rules, today, hrDates.has(today)),
      calib: hicampus.calibrate(records, (hc && hc.days) || {}),
      lastResult: (hc && hc.lastResult) || null, running: !!this.hcRun,
    };
  }

  status() {
    const st = this.read('state', {});
    const records = this.read('records', []);
    const settings = this.settings();
    const shift = this.readShift();
    const lastSuccess = st.lastSuccessAt ? Date.parse(st.lastSuccessAt) : 0;
    const staleDays = lastSuccess ? Math.floor((this.now().getTime() - lastSuccess) / 86400000) : null;
    return {
      ok: true, today: this.todayKey(), syncing: !!this.syncing, settings, rules: this.rules(settings, shift),
      shift, forms: this.read('forms', {}), companyStats: this.read('company-stats', {}),
      url: attendanceUrl(settings.domain, process.env, pagesToTry(settings)[0]), pages: Object.entries(PAGES).map(([id, p]) => ({ id, label: p.label })), records, holidays: this.read('holidays', {}),
      lastResult: st.lastResult || null, lastSuccessAt: st.lastSuccessAt || null, lastAttemptAt: st.lastAttemptAt || null,
      weclawSummary: this.read('weclaw-summary', null),
      hicampus: this.hicampusStatus(records, this.rules(settings, shift), settings),
      log: (st.log || []).slice(0, 10), staleDays, gapRisk: staleDays != null && staleDays >= 6,
      firstDate: records.length ? records[0].date : null,
    };
  }
  changed() { try { this.deps.onChanged?.(); } catch { /* 界面没开 */ } }
}

module.exports = { CompanyAttendance, CARD_API, extractCardRecords, looksLikeCardRecords, attendanceUrl, holidaysFrom, guessRecords, pagesToTry, apiPaths, maskPath, scrubError, netFailMessage, shiftModeOf };
