'use strict';
// 把 welink-cli 查询结果整理成助理用的统一结构，并给每一条编出处编号（sourceId）。
// 简报和提醒里的每一句话都要能指回这里的一条原始记录：AI 写的条目带的出处在这里找不到，就删掉。
// 已核对字段见各函数注释；兼容字段与合成边界测试不代表新的公司接口契约已获验证。

const { createHash } = require('node:crypto');
const RJ = require('../reply-judge');
const WA = require('./welink-account');
const Identity = require('./identity');
const AvatarRules = require('../avatar/rules');
const { sameStrict } = require('../self-distill/self-ids');
const pad = n => String(n).padStart(2, '0');
const { SHANGHAI_ZONE, DISPLAY_ZONE, IN_SHANGHAI, ZONE_WORD } = require('./display-zone');
const formatters = new Map();
function dateParts(at, timeZone = DISPLAY_ZONE) {
  if (!Number.isFinite(at)) return null;
  if (!formatters.has(timeZone)) formatters.set(timeZone, new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }));
  return Object.fromEntries(formatters.get(timeZone).formatToParts(at).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
}
const dayKey = (at = Date.now()) => { const d = dateParts(at); return d ? `${d.year}-${pad(d.month)}-${pad(d.day)}` : ''; };
const clock = at => { const d = dateParts(at); return d ? `${pad(d.hour)}:${pad(d.minute)}` : '时间待核对'; };
const weekdayOfDate = date => ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][new Date(`${date}T00:00:00Z`).getUTCDay()] || '';
// 该瞬间本机时区相对 UTC 的偏移（毫秒），夏令时按当时算。
function offsetAt(at) { const p = dateParts(at); const whole = at - (((at % 1000) + 1000) % 1000); return p ? Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - whole : 0; }
function zoneLabel(at = Date.now()) {
  if (IN_SHANGHAI) return '上海 UTC+08:00';
  const off = Math.round(offsetAt(Number.isFinite(at) ? at : Date.now()) / 60000), abs = Math.abs(off);
  return `本机时区 UTC${off < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
const displayTime = at => { const d = dateParts(at); return d ? `${dayKey(at)} ${clock(at)}:${pad(d.second)}（${weekdayOfDate(dayKey(at))}，${zoneLabel(at)}）` : '时间待核对'; };
const first = (o, keys) => { for (const k of keys) { const v = o && o[k]; if (v !== undefined && v !== null && v !== '') return v; } return undefined; };
const short = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };

// Outlook/Exchange 常带 Windows 时区名；出差常见地都列上（对照 CLDR windowsZones），没列的仍判待核对，不猜。
const ZONE_ALIASES = {
  'China Standard Time': SHANGHAI_ZONE, 'Taipei Standard Time': 'Asia/Taipei', 'Tokyo Standard Time': 'Asia/Tokyo', 'Korea Standard Time': 'Asia/Seoul',
  'Singapore Standard Time': 'Asia/Singapore', 'SE Asia Standard Time': 'Asia/Bangkok', 'India Standard Time': 'Asia/Kolkata', 'Arabian Standard Time': 'Asia/Dubai',
  'Arab Standard Time': 'Asia/Riyadh', 'Pakistan Standard Time': 'Asia/Karachi', 'AUS Eastern Standard Time': 'Australia/Sydney', 'New Zealand Standard Time': 'Pacific/Auckland',
  'GMT Standard Time': 'Europe/London', 'Greenwich Standard Time': 'Atlantic/Reykjavik', 'W. Europe Standard Time': 'Europe/Berlin', 'Romance Standard Time': 'Europe/Paris',
  'Central Europe Standard Time': 'Europe/Budapest', 'Central European Standard Time': 'Europe/Warsaw', 'W. Central Africa Standard Time': 'Africa/Lagos',
  'E. Europe Standard Time': 'Europe/Chisinau', 'GTB Standard Time': 'Europe/Bucharest', 'FLE Standard Time': 'Europe/Kiev', 'Egypt Standard Time': 'Africa/Cairo',
  'South Africa Standard Time': 'Africa/Johannesburg', 'Turkey Standard Time': 'Europe/Istanbul', 'Russian Standard Time': 'Europe/Moscow',
  'Pacific Standard Time': 'America/Los_Angeles', 'Mountain Standard Time': 'America/Denver', 'Central Standard Time': 'America/Chicago', 'Eastern Standard Time': 'America/New_York',
  'E. South America Standard Time': 'America/Sao_Paulo', 'Central Standard Time (Mexico)': 'America/Mexico_City',
  UTC: 'UTC', GMT: 'UTC', 'Etc/UTC': 'UTC', 'Coordinated Universal Time': 'UTC',
};
function offsetMinutes(zone) {
  if (/^(?:Z|UTC|GMT)$/i.test(zone)) return 0;
  const m = String(zone).match(/^(?:UTC|GMT)?([+-])(\d{2}):?(\d{2})$/i);
  return m && Number(m[2]) <= 23 && Number(m[3]) <= 59 ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : null;
}
// 明确的 epoch/offset/timeZone 才能转换为瞬间。无时区的墙上时间不借用宿主时区猜测。
// DST 重复与缺失小时同样待核对；原始值留作出处，不静默丢弃。
function timeValue(raw, inheritedZone = '') {
  const object = raw && typeof raw === 'object';
  const value = object ? first(raw, ['dateTime', 'DateTime', 'date', 'Date']) : raw;
  const zone = String((object && first(raw, ['timeZone', 'TimeZone', 'timezone', 'time_zone', 'offset'])) || inheritedZone || '').trim();
  const result = (at, status, reason = '', sourceTimeZone = zone || null) => ({ at, status, reason, sourceTimeZone, raw: raw ?? null });
  if (value === undefined || value === null || value === '') return result(null, 'missing', 'missing-time');
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const n = Number(value), at = n < 1e11 ? n * 1000 : n;
    return Number.isFinite(at) && Number.isFinite(new Date(at).getTime()) ? result(at, 'known', '', 'epoch') : result(null, 'invalid', 'invalid-epoch');
  }
  const m = String(value).trim().match(/^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?(Z|[+-]\d\d:?\d\d)?$/i);
  if (!m) return result(null, 'unknown', 'unrecognized-time');
  const parts = m.slice(1, 7).map(x => Number(x || 0)), ms = Number((m[7] || '').padEnd(3, '0').slice(0, 3));
  const [year, month, day, hour, minute, second] = parts;
  const wall = Date.UTC(year, month - 1, day, hour, minute, second, ms), check = new Date(wall);
  if (year < 100 || check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day || check.getUTCHours() !== hour || check.getUTCMinutes() !== minute || check.getUTCSeconds() !== second) return result(null, 'invalid', 'invalid-date');
  const explicitOffset = m[8], fixedOffset = offsetMinutes(explicitOffset || zone);
  if (explicitOffset || fixedOffset !== null) {
    if (fixedOffset === null) return result(null, 'invalid', 'invalid-offset');
    return result(wall - fixedOffset * 60000, 'known', '', explicitOffset || zone);
  }
  if (!zone) return result(null, 'unknown', 'missing-time-zone');
  const canonical = ZONE_ALIASES[zone] || zone;
  // Abbreviations such as CST are ambiguous, even when ICU accepts one meaning.
  if (canonical !== 'UTC' && !canonical.includes('/')) return result(null, 'unknown', 'unknown-time-zone');
  const matches = at => {
    const p = dateParts(at, canonical);
    return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute && p.second === second;
  };
  try {
    const candidates = new Set();
    for (const delta of [-36, -12, 0, 12, 36]) {
      const sample = wall + delta * 3600000, p = dateParts(sample, canonical);
      const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, ms) - sample;
      const candidate = wall - offset;
      if (matches(candidate)) candidates.add(candidate);
    }
    if (candidates.size === 1) return result([...candidates][0], 'known', '', canonical);
    return result(null, 'unknown', candidates.size ? 'ambiguous-time' : 'nonexistent-time', canonical);
  } catch { return result(null, 'unknown', 'unknown-time-zone'); }
}
const toMs = (v, zone) => timeValue(v, zone).at;
// 本机时区某天某个墙上时刻对应的绝对时间（替代写死的 `${day}T00:00:00+08:00`）；夏令时缺失/重复的那一刻按当时偏移就近取。
function zonedAt(day, time = '00:00:00') {
  const v = timeValue({ dateTime: `${day}T${time}`, timeZone: DISPLAY_ZONE });
  if (v.status === 'known') return v.at;
  // 只有夏令时缺失/重复的那一刻才就近取；非法日期（如 2026-02-30）一律 NaN，不让 Date.parse 滚到下个月。
  if (v.reason !== 'ambiguous-time' && v.reason !== 'nonexistent-time') return NaN;
  const wall = Date.parse(`${day}T${time}Z`);
  if (!Number.isFinite(wall)) return NaN;
  const est = wall - offsetAt(wall);
  return wall - offsetAt(est);
}
function dateValue(raw) {
  const text = String(raw && typeof raw === 'object' ? first(raw, ['date', 'Date', 'dateTime', 'DateTime']) || '' : raw || '');
  const match = /^(\d{4}-\d\d-\d\d)(?:$|[ T])/.exec(text), date = match?.[1];
  if (!date) return null;
  const at = Date.parse(date + 'T00:00:00Z');
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === date ? date : null;
}
const rawDateOnly = raw => /^\d{4}-\d\d-\d\d$/.test(String(raw && typeof raw === 'object' ? first(raw, ['date', 'Date', 'dateTime', 'DateTime']) || '' : raw || ''));
const zoneOf = (raw, inherited) => String((raw && typeof raw === 'object' && first(raw, ['timeZone', 'TimeZone', 'timezone', 'time_zone', 'offset'])) || inherited || '').trim();
const shiftDate = (date, days) => new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
function timedRange(start, end, endStatus = 'missing') {
  if (!Number.isFinite(start)) return '日期/时间待核对';
  const left = `${dayKey(start)}（${weekdayOfDate(dayKey(start))}）${clock(start)}`;
  if (endStatus === 'invalid' || endStatus === 'unknown') return `${left} – 结束时间待核对（${zoneLabel(start)}）`;
  const right = Number.isFinite(end) ? (dayKey(end) === dayKey(start) ? clock(end) : `${dayKey(end)}（${weekdayOfDate(dayKey(end))}）${clock(end)}`) : '';
  return `${left}${right ? ' – ' + right : ''}（${zoneLabel(start)}）`;
}
function eventTimes(e, startKeys, endKeys) {
  const zone = first(e, ['timeZone', 'TimeZone', 'timezone', 'time_zone']), startRaw = first(e, startKeys), endRaw = first(e, endKeys);
  const allDay = explicitBoolean(first(e, ['isAllDay', 'allDay', 'IsAllDay', 'is_all_day'])) || rawDateOnly(startRaw);
  const startDate = allDay ? dateValue(startRaw) : null, endDate = allDay ? dateValue(endRaw) : null;
  const startZone = zoneOf(startRaw, zone), endZone = zoneOf(endRaw, zone || startZone);
  const dateTime = (raw, inherited) => rawDateOnly(raw) && inherited ? { ...timeValue({ dateTime: dateValue(raw) + 'T00:00:00', timeZone: inherited }), raw } : timeValue(raw, inherited);
  let start = dateTime(startRaw, startZone), end = dateTime(endRaw, endZone);
  // 明确源时区的单个全天日期覆盖该源日历整天；下一午夜可能相隔 23/25 小时，不能简单加 24h。
  let endDerived = false;
  if (allDay && rawDateOnly(startRaw) && startDate && startZone && start.status === 'known' && end.status === 'missing') {
    end = { ...timeValue({ dateTime: shiftDate(startDate, 1) + 'T00:00:00', timeZone: startZone }), raw: null, derived: true, derivedFrom: 'all-day-next-local-midnight' };
    endDerived = true;
  }
  const dateOnly = allDay && startDate && !startZone && start.status !== 'known' && !/(?:Z|[+-]\d\d:?\d\d)$/i.test(String(startRaw && typeof startRaw === 'object' ? first(startRaw, ['dateTime', 'DateTime']) || '' : startRaw || ''));
  // 全天且未给时区时保留日历日期，不造出宿主时区的午夜瞬间。
  if (dateOnly) {
    start = { ...start, status: 'date-only', reason: '', date: startDate };
    if (endDate) end = { ...end, status: 'date-only', reason: '', date: endDate };
  }
  const reversed = Number.isFinite(start.at) && Number.isFinite(end.at) && end.at < start.at || dateOnly && endDate && endDate < startDate;
  if (reversed) end = { ...end, at: null, status: 'invalid', reason: 'end-before-start' };
  const dateEndExclusive = e.endExclusive === true || e.end_exclusive === true ? true : e.endExclusive === false || e.end_exclusive === false ? false : null;
  const known = start.status === 'known' && (end.status === 'known' || end.status === 'missing');
  const timeStatus = known ? 'known' : dateOnly && !reversed && (end.status === 'date-only' || end.status === 'missing') ? 'date-only' : 'unknown';
  let displayRange = timedRange(start.at, end.at, end.status);
  if (allDay && startDate) {
    const sourceDates = `${startDate} 全天（${weekdayOfDate(startDate)}）`;
    if (dateOnly) {
      if (!endDate || endDate === startDate || dateEndExclusive === true && endDate === shiftDate(startDate, 1)) displayRange = sourceDates + '；日历日期，时区未提供';
      else if (dateEndExclusive === true && !reversed) displayRange = `${startDate} 至 ${shiftDate(endDate, -1)} 全天；日历日期，时区未提供`;
      else displayRange = `${sourceDates}；结束日期 ${endDate}${dateEndExclusive === false ? '（含当日）' : '（是否含当日待核对）'}；时区未提供`;
      if (reversed) displayRange += '；结束早于开始，待核对';
      else if (!endDate && end.status !== 'missing') displayRange += '；结束日期/时间待核对';
    } else if (known) {
      const isShanghaiDay = clock(start.at) === '00:00' && (!Number.isFinite(end.at) || clock(end.at) === '00:00');
      const last = Number.isFinite(end.at) && end.at > start.at ? dayKey(end.at - 1) : dayKey(start.at);
      displayRange = isShanghaiDay ? `${dayKey(start.at)}${last !== dayKey(start.at) ? ' 至 ' + last : ''} 全天（${weekdayOfDate(dayKey(start.at))}${last !== dayKey(start.at) ? '至' + weekdayOfDate(last) : ''}，${zoneLabel(start.at)}）` : `${sourceDates}；${ZONE_WORD}显示范围：${timedRange(start.at, end.at, end.status)}`;
    }
  }
  if (endDerived) displayRange += '；结束边界按全天日期推导';
  return { start: start.at, end: end.at, startDisplay: dateOnly ? `${startDate} 全天（${weekdayOfDate(startDate)}；日历日期）` : displayTime(start.at), endDisplay: end.status === 'missing' ? '' : dateOnly && endDate ? `${endDate}（日历日期）` : displayTime(end.at),
    displayTimeZone: dateOnly ? null : DISPLAY_ZONE, timeStatus, timeEvidence: { start, end }, displayRange,
    ...(allDay ? { allDay: true, startDate, endDate, dateEndExclusive } : {}), ...(endDerived ? { endDerived: true } : {}) };
}
// 回执里第一个对象数组（不同命令把列表放在不同的键下）。
function listIn(obj, keys = []) {
  if (Array.isArray(obj)) return obj;
  if (!obj || typeof obj !== 'object') return [];
  for (const k of keys) if (Array.isArray(obj[k])) return obj[k];
  for (const v of Object.values(obj)) if (Array.isArray(v) && v.some(x => x && typeof x === 'object')) return v;
  for (const v of Object.values(obj)) if (v && typeof v === 'object' && !Array.isArray(v)) { const inner = listIn(v, keys); if (inner.length) return inner; }
  return [];
}
const textOf = v => {
  if (v == null) return '';
  if (typeof v === 'string') { const s = v.trim(); if (/^[{[]/.test(s)) { try { return textOf(JSON.parse(s)); } catch { /* 原样 */ } } return v; }
  if (typeof v === 'object') {
    let card = v.cardContext;
    if (typeof card === 'string') { try { card = JSON.parse(card); } catch { card = null; } }
    if (card?.replyMsg?.content) return textOf(card.replyMsg.content); // 群里「回复」一条消息：正文在回复卡片里
    return String(first(v, ['text', 'content', 'msg', 'title', 'body']) ?? first(card || {}, ['title']) ?? '');
  }
  return String(v);
};

// 出处代表具体记录版本：循环会议共用 ID、同 ID 冲突和跨源同名都不能互相覆盖。
// 对象键排序，避免接口仅调整键顺序就产生一条“新记录”。
function recordHash(value) {
  const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex').slice(0, 32);
}
function eventSource(base, raw, startEvidence) {
  return { sourceId: `${base}:r${recordHash(raw)}`, sourceBaseId: base,
    occurrenceId: `${base}:t${recordHash(Number.isFinite(startEvidence.at) ? startEvidence.at : startEvidence)}` };
}
// 已取消的会议（2026-11-18 群反馈：取消了的会还被检索、识别成今天的会）。
// WeLink 会议接口的取消字段没有真机样本；日历原有样例仅核对 isCancelled。
// 会议和日历共用兼容规则：布尔取消标记为真、状态字段恰好为 cancel/cancelled/已取消。
// PascalCase（Exchange 风格）及 snake_case 是兼容假设，不代表公司接口已验证。
// 不看标题（2026-11-19 审查：主题被人写成「已取消:」开头的正常会会被误滤）；拿不准的（状态是数字码等）照旧保留。
// 取消字段待真实样本核对（2026-11-19 远程取样未成功）：字段缺失或值拿不准时一律不过滤。
const CANCEL_FLAGS = ['isCancelled', 'isCanceled', 'cancelled', 'canceled', 'isCancel', 'IsCancelled', 'IsCanceled', 'is_cancelled', 'is_canceled'];
const CANCEL_STATES = ['meetingStatus', 'meetingState', 'conferenceState', 'confStatus', 'eventStatus', 'calendarStatus', 'status', 'state', 'Status', 'State'];
function isCancelledMeeting(m) {
  if (!m || typeof m !== 'object') return false;
  if (CANCEL_FLAGS.some(k => m[k] === true || m[k] === 'true')) return true;
  return CANCEL_STATES.some(k => typeof m[k] === 'string' && /^(?:cancel(?:l?ed)?|已取消)$/i.test(m[k].trim()));
}
// 组织者（D5 返工，2026-12-10）：只用来判断「是不是同一场会」（防误合、改期挂接），不显示。字段名没有真机样本，按常见写法兼容；
// 对象形式（Exchange 的 { emailAddress: { name, address } }）取地址或名字。拿不到就是空，空值不参与比较。
const ORGANIZER_KEYS = ['organizer', 'Organizer', 'organizerName', 'organizerAccount', 'creator', 'creatorName', 'creatorAccount', 'hostName', 'chairman', 'chairmanName', 'scheduser', 'scheduserName'];
function organizerOf(raw) {
  const v = first(raw, ORGANIZER_KEYS);
  if (v == null) return '';
  if (typeof v !== 'object') return String(v).trim();
  const inner = v.emailAddress && typeof v.emailAddress === 'object' ? v.emailAddress : v;
  return String(first(inner, ['address', 'email', 'account', 'name', 'displayName']) ?? '').trim();
}
const organizerField = raw => { const o = organizerOf(raw); return o ? { organizer: o } : {}; };
// 会前「立即入会」（2026-12-09）：原始记录里的 HiMeeting 入会链接与会议号，只留这两个小字段（见 meeting-link.js）。
const joinInfo = raw => { try { return require('./meeting-link').extractJoinInfo(raw); } catch { return {}; } };
// withCancelled：分页汇总要知道哪些实例被取消（撤回前页的正常版本、按实例计数），此时保留取消的行并标 cancelled。
function meetings(raw, { withCancelled = false } = {}) {
  return listIn(raw, ['meetings', 'data']).filter(m => withCancelled || !isCancelledMeeting(m)).map(m => {
    const id = String(first(m, ['meetingId', 'enMeetingId', 'id', 'confId']) ?? '');
    const times = eventTimes(m, ['meetingStartTime', 'startTime', 'start', 'estimatedStartTime'], ['meetingEndTime', 'endTime', 'end', 'estimatedEndTime']);
    const users = Array.isArray(m.meetingUsers) ? m.meetingUsers : [];
    return { ...eventSource('meeting:' + id, m, times.timeEvidence.start), id, subject: String(first(m, ['subject', 'topic', 'title']) ?? '（无主题）'), ...times,
      location: String(first(m, ['location', 'room']) ?? ''), attendees: users.length,
      hasFiles: Array.isArray(m.files) ? m.files.length : 0, ...joinInfo(m), ...organizerField(m), ...(withCancelled && isCancelledMeeting(m) ? { cancelled: true } : {}) };
  }).filter(m => m.id);
}

function isCancelledCalendarEvent(event) { return isCancelledMeeting(event); }
function calendarEvents(raw) {
  const anonymous = new Map();
  return listIn(raw, ['events', 'items', 'value', 'calendars']).map((e, i) => {
    if (isCancelledCalendarEvent(e)) return null;
    const stableId = first(e, ['id', 'eventId', 'itemId', 'uid']);
    const id = String(stableId ?? i), hash = recordHash(e);
    // 无编号时不把数组下标当作跨刷新身份，也不合并两条内容相同的记录。
    const ordinal = (anonymous.get(hash) || 0) + 1; anonymous.set(hash, ordinal);
    const base = stableId != null ? 'cal:' + id : `cal:anon:${hash}:${ordinal}`;
    const times = eventTimes(e, ['start', 'startTime', 'Start', 'begin'], ['end', 'endTime', 'End']);
    return { ...eventSource(base, e, times.timeEvidence.start), id, subject: String(first(e, ['subject', 'Subject', 'title', 'summary']) ?? '（无标题）'), ...times, location: textOf(first(e, ['location', 'Location'])), ...joinInfo(e), ...organizerField(e) };
  }).filter(Boolean);
}

// 会话列表（im query-recent-conversation --count 50）：真机每个会话只有 8 个字段，没有最后消息时间、免打扰、置顶、未读数（Q-1018-10），
// welink-cli 的其他命令也查不到免打扰和置顶。私聊的 group_id 是 "0"。
function conversations(raw) {
  return (conversationRecords(raw) || []).map(c => {
    const groupId = c.group_id != null && String(c.group_id) !== '0' ? String(c.group_id) : '';
    const group = c.recent_conversation_type !== 'CHAT_TYPE_P2P_MSG' && (c.recent_conversation_type === 'CHAT_TYPE_GROUP_MSG' || (!!groupId && !c.target_account));
    const id = String(group ? groupId : (c.target_account || ''));
    if (group) return { id, group, name: String(first(c, ['group_name', 'native_name']) ?? id) };
    const clean = Identity.cleanSeedName(c.native_name, id) || Identity.cleanSeedName(c.staff_name, id);
    return { id, group, name: clean || String(c.target_account || id) };
  }).filter(c => c.id);
}

// 账号 → 姓名：私聊会话的对方（target_account → 清洗后的中文/真名，排除纯账号和 staff_name）。
function namesOf(conversations) {
  const map = new Map();
  for (const c of conversations || []) {
    if (!c || c.group || !c.id) continue;
    const clean = Identity.cleanSeedName(c.name, c.id);
    if (clean) map.set(c.id, clean);
  }
  return map;
}
// 只认消息列表路径；未知结构返回 null，不能把接口变更误报为“没有消息”。
function recordsAt(raw, keys) {
  if (Array.isArray(raw)) return raw.every(m => m && typeof m === 'object' && !Array.isArray(m)) ? raw : null;
  if (!raw || typeof raw !== 'object') return null;
  for (const key of keys) {
    if (Array.isArray(raw[key])) return recordsAt(raw[key], keys);
  }
  for (const key of ['data', 'result', 'payload', 'respData']) if (raw[key] && typeof raw[key] === 'object') {
    const found = recordsAt(raw[key], keys); if (found !== null) return found;
  }
  return null;
}
const messageRecords = raw => {
  // 1.0.19 真机：增量无新消息时省略 chatInfo；只接受已核实成功码且明确为零的总数。
  if ([0, '0'].includes(raw?.resultCode) && raw.respData && typeof raw.respData === 'object' && !Array.isArray(raw.respData)
    && !Object.prototype.hasOwnProperty.call(raw.respData, 'chatInfo') && raw.respData.msgTotalCount === 0 && raw.respData.maxMsgId === 0) return [];
  return recordsAt(raw, ['chatInfo', 'messages', 'message_list', 'msgList', 'history', 'msgs', 'data']);
};
const conversationRecords = raw => recordsAt(raw, ['conversation_info', 'conversations', 'data']);
const messageId = m => first(m, ['msgId', 'msg_id', 'message_id', 'messageId', 'id']);
const explicitBoolean = v => v === true || v === 1 || (typeof v === 'string' && /^(true|1)$/i.test(v.trim()));

// 群里「回复」某条消息（2026-11-21 真机样本）：CARD_MSG，content 里 cardContext.preMsg.messageID 是被回复那条的编号（长整数）。
// 每层先把长整数编号改成字符串再解析，避免 JSON.parse 舍入后对不上；取不到就返回空串（按没有引用处理）。
const BIG_ID_RE = /("(?:messageID|messageId|msgId|msg_id)"\s*:\s*)(\d{15,})/g;
const objOf = v => {
  if (v && typeof v === 'object') return v;
  if (typeof v === 'string' && /^\s*\{/.test(v)) { try { return JSON.parse(v.replace(BIG_ID_RE, '$1"$2"')); } catch { /* 不是 JSON */ } }
  return null;
};
function replyTargetOf(content) {
  const pre = objOf(objOf(objOf(content)?.cardContext)?.preMsg);
  const id = pre && first(pre, ['messageID', 'messageId', 'msgId', 'msg_id']);
  return id == null ? '' : String(id);
}
// 保留引用卡片里的被引用原话与发言人（2026-12-20 P0-3），避免分身只看到「没看到接口，支持了吗」而丢失上下文；
// 若被引用原话本身含 WeLink 富媒体块 /:um_begin{...}/:um_end（含被截断未闭合块），线性规整为 [图片]，不把原始图片地址送进模型。
// 在 240 字展示截断前对完整原话及嵌套内层 preMsg 完成媒体、截图指代与敏感词检测，避免截断或嵌套卡片绕过守卫。
const QUOTE_MEDIA_CT = /IMAGE|PIC|FILE|VOICE|AUDIO|VIDEO|STICKER|EMOJI|SPAN|MIX|RICHTEXT/i;
const QUOTE_MEDIA_PH = /(?:\[|［)[^\S\r\n]{0,4}(?:图片|照片|图像|截图|文件|语音|视频|动画表情|表情|卡片|非文字消息(?:[^\S\r\n]{0,4}·[^\]］]{1,32})?)[^\S\r\n]{0,4}(?:\]|］)/;
const QUOTE_UM_TRUNCATED = /\/:um_beg(?:i(?:n)?)?$/;
function replaceUmMedia(s) {
  const str = String(s ?? ''), begin = '/:um_begin{', end = '}/:um_end';
  let out = '', pos = 0, blocks = 0;
  if (str.includes(begin)) {
    while (pos < str.length && blocks < 64) {
      const i = str.indexOf(begin, pos);
      if (i < 0) { out += str.slice(pos); break; }
      const j = str.indexOf(end, i + begin.length);
      if (j < 0) { out += str.slice(pos, i) + '[图片]'; pos = str.length; break; }
      out += str.slice(pos, i) + '[图片]';
      pos = j + end.length;
      blocks += 1;
    }
    if (pos < str.length && blocks >= 64) out += str.slice(pos);
  } else out = str;
  return out.replace(QUOTE_UM_TRUNCATED, '[图片]');
}
function inspectQuotedPre(pre, depth = 0) {
  if (!pre || depth > 8) return { media: false, sensitive: '' };
  const raw = first(pre, ['content', 'text', 'msg', 'title', 'body']);
  const preCt = String(first(pre, ['contentType', 'content_type', 'msgType']) ?? '').trim();
  const rawText = textOf(raw);
  const normalized = replaceUmMedia(rawText);
  const innerObj = objOf(raw);
  const innerPre = innerObj ? objOf(objOf(innerObj.cardContext)?.preMsg) : null;
  const isNonQuoteInnerCard = Boolean(!innerPre && (/^(?:CARD|CARD_MSG)$/i.test(preCt) || (innerObj && innerObj.cardType != null)));
  let media = Boolean(
    normalized !== rawText
    || QUOTE_MEDIA_CT.test(preCt)
    || QUOTE_MEDIA_PH.test(normalized)
    || isNonQuoteInnerCard
    || AvatarRules.hasScreenshotRef(normalized)
  );
  let sensitive = AvatarRules.sensitiveHit(normalized);
  if (innerPre) {
    const inner = inspectQuotedPre(innerPre, depth + 1);
    if (inner.media) media = true;
    if (!sensitive && inner.sensitive) sensitive = inner.sensitive;
  }
  return { media, sensitive };
}
function quoteOf(content) {
  const pre = objOf(objOf(objOf(content)?.cardContext)?.preMsg);
  if (!pre) return { quoteText: '', quoteAuthor: '', quoteMedia: false, quoteSensitive: '' };
  const raw = first(pre, ['content', 'text', 'msg', 'title', 'body']);
  const normalized = replaceUmMedia(textOf(raw));
  const quoteText = short(normalized, 240);
  const quoteAuthor = short(String(first(pre, ['nameZH', 'senderName', 'sender_name', 'nickName', 'sender']) ?? '').trim(), 40);
  const { media: quoteMedia, sensitive: quoteSensitive } = inspectQuotedPre(pre, 0);
  return { quoteText, quoteAuthor, quoteMedia, quoteSensitive };
}

// 一个会话的历史消息。me：本人账号（auth status 的 UID），用来判断「最后一句是不是我说的」「有没有 @ 我」。
// 真机字段（Q-1018-04、Q-1018-10）：列表在 chatInfo 里；msgId（长整数）、sender（账号，和 auth status 的 UID 同格式）、content、contentType、
// serverSendTime（毫秒）、at（这条有没有 @ 人）、atAccountList（被点名 @ 的账号；@所有人 时是空数组）。
// names：账号 → 姓名（真机消息只有账号；私聊对方的姓名从会话列表拿）。自己发的显示「我」。
// 消息编号比大小：长整数按 BigInt 比，不是纯数字的按字符串比。同一时刻的多条消息靠它排出先后。
const idCmp = (a, b) => { try { const x = BigInt(a), y = BigInt(b); return x < y ? -1 : x > y ? 1 : 0; } catch { const s = String(a), t = String(b); return s < t ? -1 : s > t ? 1 : 0; } };
// 同一条消息的两种写法：原样的长整数编号，和被普通 JSON.parse 四舍五入后的编号（R36：分身 v5.6.102 及以前存下的 state.json 里是后者）。
// 只在其中一个本身就是舍入后的写法时才按舍入比；两个原样编号必须完全相同（相邻消息舍入后可能撞成同一个数）。只认 16 位以上的纯数字。
const LONG_ID = /^\d{16,}$/;
const sameMsgKey = (a, b) => { const s = String(a ?? ''), t = String(b ?? ''); return s === t || (LONG_ID.test(s) && LONG_ID.test(t) && (String(Number(s)) === s || String(Number(t)) === t) && Number(s) === Number(t)); };

// 本人的几个账号（R66，11-27 反馈「有时候把我自己的账号判断为等你回复」）：同一个人的工号有带字母前缀和不带的写法
// （00200002 / x00200002，welink-account.same），手机设置里还可能加过别的号。以前只按登录 UID 原样比对，
// 换一种写法发出的（手机、另一台电脑、W3 账号）就被当成别人说的，自己的话成了「等你回复」。
function selfIdList(me) { return [...new Set((Array.isArray(me) ? me : [me]).map(x => String(x ?? '').trim()).filter(Boolean))]; }
function isSelfAccount(account, ids) { const a = String(account ?? '').trim(); return !!a && ids.some(id => WA.same(a, id)); }
// 「@我」只认点名本人（Issue #55：@ 别人的消息被当成 @ 我，进了「等你回复」「群里和你相关」）。
// 以前正文里只要出现「@本人姓名」就算，两种情况认错：被 @ 的是名字更长的另一个人（@张三丰 里含 @张三），
// 或 WeLink 给的被 @ 账号表里明明是别人（同名同事）。现在：服务端标了 @本人、或账号表里有本人的号（几种写法都认）算；
// 账号表里只有别人不算；没有账号表时，正文「@姓名」后面须紧跟空白、标点或结尾才算。
// 称呼匹配（#2829）：支持字符串或数组、逗号/顿号/分号/斜杠分隔多称呼，统一压缩普通空格/全角空格/NBSP/零宽空格。
// 英文称呼不分大小写，邮箱里的 @ 不算点名；「@姓名」后紧跟字母/数字/汉字/下划线时不算（@张三丰 不含 @张三）。
const NAME_CHAR = /[\p{L}\p{N}_]/u, MAIL_CHAR = /[A-Za-z0-9._+-]/;
const normMentionSpace = s => String(s ?? '').replace(/[\u00a0\u2000-\u200b\u3000\s]+/g, ' ');
function nameList(myName) {
  const raw = Array.isArray(myName) ? myName : [myName];
  const out = [], seen = new Set();
  for (const item of raw) {
    for (const part of String(item ?? '').split(/[,，、;/；\r\n]+/)) {
      const cleaned = normMentionSpace(part).trim().replace(/^@+/, '').trim();
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(cleaned);
    }
  }
  return out;
}
// 本人称呼别名表（#2829）：用户手填的 myName + 当前登录账号的 WeLink 原始显示名（如拼音+工号）。
// 改了中文称呼后，群里仍按 WeLink 原显示名或去工号前缀 @我 时照样认得出来；换号登录时 myName 与 welinkName 均按所属 uid 隔离，不跨号串用。
const HAS_EMP_ID_SUFFIX = /\s+([A-Za-z]?\d{5,})$/;
const TRAILING_EMP_ID = /^(?:\s+|\s*[(（]\s*)([A-Za-z]?\d{5,})(?![A-Za-z0-9_])/u;
function selfNames(settings, snapshot = null, uid = '') {
  const meUid = String(uid || snapshot?.login?.uid || '').trim();
  const s = settings || {};
  const out = [];
  if (s.myName && (!s.myNameOwner || !meUid || WA.same(s.myNameOwner, meUid))) out.push(s.myName);
  const addOriginal = raw => {
    const cleaned = normMentionSpace(raw).trim().replace(/^@+/, '').trim();
    if (!cleaned) return;
    out.push(cleaned);
    const m = /^(.+?)\s+[A-Za-z]?\d{5,}$/.exec(cleaned);
    if (m && m[1].trim().length >= 2) out.push(m[1].trim());
  };
  if (snapshot?.login?.name && (!meUid || !snapshot.login.uid || WA.same(snapshot.login.uid, meUid))) addOriginal(snapshot.login.name);
  if (s.welinkName && (!s.welinkNameOwner || (meUid && WA.same(s.welinkNameOwner, meUid)))) addOriginal(s.welinkName);
  return nameList(out);
}
function namedInText(text, myName, { ids = [] } = {}) {
  const s = normMentionSpace(text), low = s.toLowerCase();
  const names = nameList(myName);
  const ownIds = selfIdList([...ids, ...names.map(n => HAS_EMP_ID_SUFFIX.exec(n)?.[1]).filter(Boolean)]);
  return names.some(name => {
    const tag = '@' + name.toLowerCase();
    const hasOwnId = HAS_EMP_ID_SUFFIX.test(name);
    for (let i = low.indexOf(tag); i >= 0; i = low.indexOf(tag, i + 1)) {
      if (i > 0 && MAIL_CHAR.test(s.charAt(i - 1))) continue; // 前一位是字母数字或 ._+- 说明是邮箱地址，不是点名
      if (NAME_CHAR.test(s.charAt(i + tag.length))) continue;
      // 短别名后紧跟明确工号（如 @alice 00999999 或 @张三(z00400004)）：只认本人工号，明确指向他人时不得误命中。
      if (!hasOwnId && ownIds.length > 0) {
        const emp = TRAILING_EMP_ID.exec(s.slice(i + tag.length));
        if (emp && !isSelfAccount(emp[1], ownIds)) continue;
      }
      return true;
    }
    return false;
  });
}
// @所有人：服务端显式标了才直接算；只带笼统的 at 标记、账号表又为空时，正文须写了 @所有人/@全体成员/@all，或正文里根本没有 @某人
// （复审 P1-1：以前 @张三丰 这类点名别人的被抬成 @所有人，进简报，小群里还会重进「等你回复」）。
const ALL_TAG = /@(所有人|全体成员|all)(?![\p{L}\p{N}_])/iu, SOMEONE_TAG = /(^|[^A-Za-z0-9._+-])@[\p{L}\p{N}_]/u;
function atAllFrom({ atAll, at, atList = [], text = '' }) {
  if (explicitBoolean(atAll)) return true;
  if (!explicitBoolean(at) || (Array.isArray(atList) && atList.length)) return false;
  const s = String(text || '');
  return ALL_TAG.test(s) || !SOMEONE_TAG.test(s);
}
function atMeFrom({ atSelf, atList = [], text = '', ids = [], myName = '' }) {
  if (explicitBoolean(atSelf)) return true;
  const list = (Array.isArray(atList) ? atList : []).map(String).filter(Boolean);
  if (list.length) return list.some(a => isSelfAccount(a, ids));
  return namedInText(text, myName, { ids });
}
// 旧版存下的行（atMe 按老口径算）：有证据证明点名的是别人时撤掉 @我。认不出本人账号时不按账号表撤，没设姓名时不按正文撤。
function staleAtMe(m, ids, myName) {
  const ev = m.mentionEvidence;
  if (!m.atMe || !ev || typeof ev !== 'object' || explicitBoolean(ev.atself)) return false;
  const list = Array.isArray(ev.atAccountList) ? ev.atAccountList.map(String).filter(Boolean) : [];
  if (list.length) return ids.length > 0 && !list.some(a => isSelfAccount(a, ids));
  return nameList(myName).length > 0 && !namedInText(m.text, myName, { ids });
}
// 已经算好的消息行（含沿用的旧缓存）按当前的本人账号和称呼重新认一遍「是不是我发的 / 是不是 @我」：
// 漏认的补上（含修改「我的名字」后，无账号表且正文命中新称呼的群消息）；#55 起，按老口径错认成 @我 的也撤掉。
function markSelf(rows, me, myName = '') {
  const ids = selfIdList(me), names = nameList(myName);
  if ((!ids.length && !names.length) || !Array.isArray(rows)) return rows;
  return rows.map(m => {
    if (!m || m.mine) return m;
    if (ids.length && isSelfAccount(m.account, ids)) return { ...m, mine: true, atMe: false, atAll: false, sender: '我' };
    const ev = m.mentionEvidence && typeof m.mentionEvidence === 'object' ? m.mentionEvidence : {};
    const atList = Array.isArray(ev.atAccountList) ? ev.atAccountList : [];
    if (!m.atMe && atList.some(a => isSelfAccount(a, ids))) return { ...m, atMe: true, atAll: false };
    if (!m.atMe && !atList.length && names.length > 0 && namedInText(m.text, names, { ids })) return { ...m, atMe: true, atAll: false };
    if (staleAtMe(m, ids, names)) return { ...m, atMe: false, atAll: atAllFrom({ atAll: ev.atall, at: ev.at, atList, text: m.text }) };
    return m;
  });
}
// 快照里能认出的本人账号：登录 UID + 手机设置里加的额外工号。
// 手机设置里「额外属于我的账号」绑定保存时的登录账号（2026-12-04 审查 P2）：共享电脑换号后，前一个人加的号不再算成现在这个人。
// 旧版存的没有绑定账号：先照旧算（由 selfAccounts 第一次用到时绑上当前账号）。
function ownExtraIds(settings, me) {
  const p = (settings && settings.phone) || {}, ids = Array.isArray(p.extraIds) ? p.extraIds : [], owner = String(p.extraIdsOwner || '').trim();
  if (!ids.length) return [];
  if (!owner) return ids;
  return me && WA.same(owner, me) ? ids : [];
}
const snapshotSelfIds = (snapshot, settings) => { const uid = snapshot && snapshot.login && snapshot.login.uid; return selfIdList([uid, ...ownExtraIds(settings, uid)]); };
// 读某个会话的消息时都走这里（R66 审查 P1-3）：等你回复、复核、汇总、简报、提问材料按同一份「我」判定，锚才对得上。
const convRows = (snapshot, settings, convId) => markSelf(((snapshot && snapshot.messages) || {})[convId] || [], snapshotSelfIds(snapshot, settings), selfNames(settings, snapshot));

function messages(raw, conv, me, { myName = '', names = null } = {}) {
  const list = messageRecords(raw) || [];
  const ids = selfIdList(me);
  return list.map((m, i) => {
    const time = timeValue(first(m, ['serverSendTime', 'server_send_time', 'send_time', 'sendTime', 'msg_time', 'msgTime', 'time', 'timestamp', 'create_time', 'createTime']), first(m, ['timeZone', 'TimeZone']));
    const at = time.at;
    const account = String(first(m, ['sender_account', 'senderAccount', 'from_account', 'fromAccount', 'sender_id', 'senderId', 'sender', 'from', 'account']) ?? '');
    const named = first(m, ['sender_name', 'senderName', 'staff_name', 'native_name', 'nick_name', 'from_name']);
    const key = String(first(m, ['msgId', 'msg_id', 'message_id', 'messageId', 'id']) ?? `${at || 0}-${i}`);
    const mine = explicitBoolean(m.is_self) || explicitBoolean(m.isSelf) || m.direction === 'send' || isSelfAccount(account, ids);
    const sender = mine ? '我' : Identity.formatContactName(account, { seed: named ?? '', names }).text;
    const content = first(m, ['content', 'msg_content', 'msgContent', 'text', 'message', 'body']) ?? '';
    const text = textOf(content);
    const contentType = String(first(m, ['contentType', 'content_type', 'msgType']) ?? '');
    const atList = Array.isArray(m.atAccountList) ? m.atAccountList.map(String) : [];
    const atSelf = first(m, ['atself', 'atSelf', 'at_self']);
    const atMe = !mine && atMeFrom({ atSelf, atList, text, ids, myName });
    const atAllRaw = first(m, ['atall', 'atAll', 'at_all']);
    const atAll = !mine && !atMe && atAllFrom({ atAll: atAllRaw, at: m.at, atList, text });
    const quote = quoteOf(content);
    return { sourceId: `msg:${conv.id}:${key}`, conv: conv.id, convName: conv.name, group: conv.group, key, at, sender, account, mine, atMe, atAll, text, content, contentType, replyTo: replyTargetOf(content),
      ...(quote.quoteText ? { quoteText: quote.quoteText } : {}), ...(quote.quoteText && quote.quoteAuthor ? { quoteAuthor: quote.quoteAuthor } : {}), ...(quote.quoteMedia ? { quoteMedia: true } : {}), ...(quote.quoteSensitive ? { quoteSensitive: quote.quoteSensitive } : {}),
      displayTime: displayTime(at), timeStatus: time.status === 'known' ? 'known' : 'unknown', timeEvidence: time,
      mentionEvidence: { at: m.at ?? null, atself: atSelf ?? null, atall: atAllRaw ?? null, atAccountList: atList },
      preview: short(text, 200) || (contentType ? `［非文字消息 · ${contentType}］` : '［消息正文为空］') };
  }).sort((a, b) => (a.at || 0) - (b.at || 0) || idCmp(a.key, b.key));
}

function mails(raw) {
  return listIn(raw, ['mails', 'messages', 'items', 'value', 'data']).map((m, i) => {
    const id = String(first(m, ['id', 'mailId', 'messageId', 'itemId', 'uid']) ?? i);
    const from = first(m, ['from', 'sender', 'From', 'fromName', 'from_name']);
    return { sourceId: 'mail:' + id, id, subject: String(first(m, ['subject', 'Subject', 'title']) ?? '（无主题）'),
      from: typeof from === 'object' ? String(first(from, ['name', 'Name', 'address', 'email']) ?? '') : String(from ?? ''),
      at: toMs(first(m, ['receivedTime', 'received', 'date', 'time', 'sendTime', 'DateTimeReceived', 'dateTimeReceived'])),
      preview: short(textOf(first(m, ['preview', 'summary', 'bodyPreview', 'body', 'content'])), 200),
      important: /high|重要|urgent/i.test(String(first(m, ['importance', 'Importance', 'priority']) ?? '')) };
  });
}

// 私聊最后一句由别人发送；群内@缺少与回复的可靠关联，保留待核对，不能因任意本人发言自动结案。
//   strong 该回（对方在问/托我；群里 @我 且不只是「收到/好的」）：照常提醒、计入汇总与小结；
//   weak 可能要回（对方陈述，24 小时内；我说过稍后回、对方回了好的）：列出、不单条推送（2026-12-11 起提醒处按此执行）；
//   settled 像是已说完（只回了「好的/收到」、只回答了我的问题、群发通知、超过 24 小时的陈述，或 AI 复核判「不用回」）：
//     沿用 11-07 口径，照样列出、排到栏末，不推送、不计数。
// review：公司助理 CodeAgent 的复核结论 { items: { 会话 id: { lastKey, verdict, reason } } }，只对「锚」有效
//   （私聊是最后一条；群是最近一条 @我 或我的发言），默认从 settings.replyReview 读。
// #55：只认行上的 atMe（解析与 markSelf 已按「只认点名本人」算好）；没带证据的更老缓存行，正文按姓名边界补认。
const mentionsMe = (m, myName) => !m.mine && (!!m.atMe || (!m.mentionEvidence && namedInText(m.text, myName)));
// 2026-11-16 定：@所有人 默认不用回，只有 10 人以下的小群才当作 @我（群人数由服务按需查一次，存在 settings.groupSizes）。
// 群里点名 @我 的，AI 复核最多降为「可能要回」，不能判「不用回」。
const SMALL_GROUP_MAX = 9;
const smallGroup = (settings, id) => { const n = Number(settings && settings.groupSizes && settings.groupSizes[id] && settings.groupSizes[id].count) || 0; return n > 0 && n <= SMALL_GROUP_MAX; };
const groupHits = (conv, list, myName, settings) => {
  const small = smallGroup(settings, conv.id);
  return list.filter(m => mentionsMe(m, myName) || (small && m.atAll && !m.mine));
};
function reviewAnchor(conv, list, myName = '', settings = null) {
  if (!list.length) return null;
  if (!conv.group) return list[list.length - 1].key;
  const small = !!settings && smallGroup(settings, conv.id);
  for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].mine || mentionsMe(list[i], myName) || (small && list[i].atAll)) return list[i].key;
  return null;
}
const judgeShape = m => ({ mine: m.mine, kind: m.text ? 'text' : 'other', text: m.text, at: m.at });
// 方括号也用于附件和状态占位；只剥掉明确的表情名，未知标签留作正文。
const TEXT_EMOJI_NAMES = new Set('微笑 大笑 呲牙 露齿 笑哭 偷笑 憨笑 可爱 调皮 眨眼 害羞 得意 酷 大哭 流泪 委屈 难过 失望 惊讶 惊恐 发呆 晕 困 睡 尴尬 无语 疑问 嘘 亲亲 么么哒 爱心 心碎 玫瑰 凋谢 鲜花 咖啡 蛋糕 礼物 太阳 月亮 强 弱 赞 点赞 鼓掌 握手 拥抱 抱拳 合十 胜利 加油 OK ok'.split(' '));
// WeLink 的大表情（表情包）发出去是图片消息（2026-11-22 黄区缓存：图片消息正文是 /:um_begin{图片地址…}/:um_end，有时显示成「[图片]」）。
// 只认「本人发的、恰好一张图、没有任何文字、没引用别的消息」的 PICTURE_MSG；空正文、多张图、带字、引用了别条的都不算。
// 「紧跟在这条 @ 之后」由调用处保证。截图与大表情在数据上分不出来，紧跟 @ 的单张截图同样按回应处理（多半本身就是回答）。
const MEDIA_RE = /\/:um_begin\{[\s\S]*?\}\/:um_end|\[图片\]/g;
const stickerReply = (m, hit) => {
  if (!m.mine || !/^PICTURE_MSG$/i.test(String(m.contentType || ''))) return false;
  const text = String(m.text || ''), blocks = text.match(MEDIA_RE) || [];
  const quoted = m.replyTo ?? replyTargetOf(m.content);
  return blocks.length === 1 && !text.replace(MEDIA_RE, '').trim() && (!quoted || quoted === hit?.key);
};
const emojiReply = (m, hit) => {
  if (stickerReply(m, hit)) return true;
  if (!m.mine || RJ.asks(judgeShape(m))) return false;
  let found = false;
  const rest = String(m.text || '')
    .replace(/\u2060\/[A-Za-z;:]{1,3}|\p{Extended_Pictographic}/gu, () => { found = true; return ''; })
    .replace(/\[([^\]\s]{1,8})\]/g, (tag, name) => { if (!TEXT_EMOJI_NAMES.has(name)) return tag; found = true; return ''; })
    .replace(/[\p{P}\p{S}\s\u2060‍️]/gu, '');
  return found && !rest;
};
const LEVEL_ORDER = { strong: 0, weak: 1, settled: 2 };
// 这条群消息之后我在群里接过话（R66，反馈「已经回过的消息仍提示」）：我后来发的、没有引用别的消息的话都算；
// 引用了另一条的只算回了那一条（甲、乙都 @我、我只引用回复了甲，乙仍算没回）。和定时汇总（digest.js）同一口径。
function repliedAfter(list, hit) {
  return (list || []).some(m => m && m.mine && Number(m.at) > Number(hit.at) && (() => { const q = m.replyTo ?? replyTargetOf(m.content); return !q || q === hit.key; })());
}
function awaiting(snapshot, settings = {}, { now, review } = {}) {
  const myName = selfNames(settings, snapshot);
  const t = Number.isFinite(now) ? now : (Number(snapshot.at) || Date.now());
  const items = ((review === undefined ? settings.replyReview : review) || {}).items || {};
  const out = [];
  const selfIds = snapshotSelfIds(snapshot, settings);
  for (const conv of snapshot.conversations || []) {
    const list = markSelf((snapshot.messages || {})[conv.id] || [], selfIds, myName);
    if (!list.length) continue;
    const last = list[list.length - 1];
    const r = items[conv.id];
    const ai = r && r.lastKey === reviewAnchor(conv, list, myName, settings) ? r : null;
    const aiLevel = ai ? { reply: 'strong', maybe: 'weak', no: 'settled' }[ai.verdict] : null;
    const extra = ai ? { aiVerdict: ai.verdict, aiReason: String(ai.reason || '') } : {};
    if (!conv.group) {
      if (last.mine) continue;
      const v = RJ.judgeDirect(list.map(judgeShape));
      const pick = v.message ? list.find(m => !m.mine && m.at === v.message.at && m.text === v.message.text) || last : last;
      let level = aiLevel || (v.closed ? 'settled' : v.level);
      if (level === 'weak' && Number.isFinite(pick.at) && t - pick.at > RJ.WEAK_EXPIRE_MS) level = 'settled';
      out.push({ ...pick, since: pick.at, level, judge: v.closed || v.reason, ...(v.unsure ? { unsure: true } : {}), ...extra });
      continue;
    }
    for (const hit of groupHits(conv, list, myName, settings)) {
      const named = mentionsMe(hit, myName);
      // 2026-12-11 少打扰：点名 @我 的消息也看内容——去掉 @ 之后只是「收到 / 好的 / 谢谢」或表情的，是对方在应我，按已说完算
      // （反馈「对方回了好的还提醒」）；AI 复核判该回时仍听 AI 的。有别的内容的照旧：点名就算该回，AI 最多降为可能要回。
      // 一条消息 @ 了三个人以上又没有问句：群里布置或通知，不是单独等我，按可能要回列出、不单条提醒。
      const jm = named ? RJ.judgeMention(judgeShape(hit)) : {};
      const ack = !!jm.closed, many = jm.level === 'weak';
      // AI 结论是对着「锚」那一条下的：只是收到、多人点名这两类，只有自己就是锚时才听 AI 的，不让同群另一条 @ 的结论把「收到」抬成该回。
      const aiHere = ai && ai.lastKey === hit.key ? aiLevel : null;
      // 只是收到、好的：没有 AI 结论时按已说完；有结论就听 AI 的（该回 / 可能要回 / 不用回），条目上的 AI 标签和档位保持一致。
      let level = ack ? (aiHere || 'settled') : many ? (aiHere === 'strong' ? 'strong' : 'weak') : named && aiLevel === 'settled' ? 'weak' : aiLevel || 'strong';
      // 纯表情紧跟这条点名消息，且中间没有其他发言，按明确回应处理；群里普通发言仍不能结案。
      const next = list[list.indexOf(hit) + 1];
      const responded = next && next.at > hit.at && emojiReply(next, hit);
      if (responded) level = 'settled';
      // 用 WeLink「回复」引用了这条消息：回复关联明确，算已回复（2026-11-21，反馈「已经回复了还一直提醒」）。
      const quoted = list.some(m => m.mine && (m.replyTo ?? replyTargetOf(m.content)) === hit.key); // 升级前缓存的旧行没有 replyTo，现解析
      if (quoted) level = 'settled';
      // 小群 @所有人：我之后在群里说过话就算回应过了（点名 @我 仍按原口径不自动结案）
      if (!named && !aiLevel && list.some(m => m.mine && m.at > hit.at)) level = 'settled';
      out.push({ ...hit, since: hit.at, needsReplyReview: true, level, ...(named ? {} : { atAllSmallGroup: true }), ...((ack || many) && !aiHere ? {} : extra), ...(ack && level === 'settled' ? { judge: 'ack', ...(jm.unsure ? { unsure: true } : {}) } : many && level === 'weak' ? { judge: 'mention-many' } : {}),
        ...(responded || quoted ? { judge: quoted ? 'quoted-reply' : 'emoji-reply', aiVerdict: undefined, aiReason: undefined } : {}) });
    }
  }
  return out.sort((a, b) => (LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]) || a.since - b.since);
}

// 「群里和你相关」：回看时间内有人 @ 你、提到关注词，或者你自己在群里说过话的群（替代原来要手动勾选的「关注群」）。
// 排序：@ 你的次数 → 提到关注词的 → 你参与的 → 消息多的。
// #920（2026-12-10）：先按当前本人账号重认一遍（手机设置里后加的额外工号发的也算我）；摘要那句只引用别人说的话，
// 群里这段时间只有我自己在说的不列——提醒里不出现我自己发的消息。
function relatedGroups(snapshot, { keywords = [], since = 0, settings = null } = {}) {
  const words = (keywords || []).map(w => String(w).trim()).filter(Boolean);
  const rows = [];
  for (const conv of snapshot.conversations || []) {
    if (!conv.group) continue;
    const list = convRows(snapshot, settings || {}, conv.id).filter(m => !since || !m.at || m.at >= since);
    if (!list.length) continue;
    const atMe = list.filter(m => m.atMe), mine = list.filter(m => m.mine), hits = words.length ? list.filter(m => !m.mine && words.some(w => m.text.includes(w))) : [];
    if (!atMe.length && !mine.length && !hits.length) continue;
    const key = atMe.at(-1) || hits.at(-1) || list.filter(m => !m.mine).at(-1);
    if (!key) continue;
    rows.push({ conv, count: list.length, atMe: atMe.length, mine: mine.length, keyword: hits.length, key });
  }
  return rows.sort((a, b) => b.atMe - a.atMe || b.keyword - a.keyword || b.mine - a.mine || b.count - a.count);
}

// 出处表：sourceId → 这一条原始记录（简报核对与「看出处」都用它）。
// withCancelled（D5，2026-12-10）：今天栏会列出带取消字段的会（划线），简报校验与「查看出处」要能找到它们；其余入口照旧不含取消件。
function sourceIndex(snapshot, { withCancelled = false } = {}) {
  const map = new Map();
  for (const m of snapshot.meetings || []) if (withCancelled || !isCancelledMeeting(m)) map.set(m.sourceId, { kind: 'meeting', label: `会议 · ${m.allDay ? m.displayRange : clock(m.start)} ${m.subject}`, item: m });
  for (const e of snapshot.calendar || []) if (withCancelled || !isCancelledCalendarEvent(e)) map.set(e.sourceId, { kind: 'calendar', label: `日程 · ${e.allDay ? e.displayRange : clock(e.start)} ${e.subject}`, item: e });
  for (const list of Object.values(snapshot.messages || {})) for (const m of list) map.set(m.sourceId, { kind: 'message', label: `${m.group ? '群 ' + m.convName : '私聊'} · ${Identity.personLabel(m)}${m.at ? ' ' + clock(m.at) : ''}`, item: m });
  for (const m of snapshot.mails || []) map.set(m.sourceId, { kind: 'mail', label: `邮件 · ${m.from} · ${m.subject}`, item: m });
  return map;
}

// 今天的会议记录。两源没有已核实的共享事件身份，不能凭标题/时段删除另一条。
// withCancelled（D5，2026-12-10）：今天栏要把带取消字段的会划线显示，此时保留；提醒、会议太满、下班小结仍用默认（不含取消件）。
function todaysMeetings(snapshot, day, { withCancelled = false } = {}) {
  const range = { start: zonedAt(day), end: zonedAt(shiftDate(day, 1)) };
  const inDay = x => Number.isFinite(x.start) ? eventInRange(x, range, { withCancelled }) : x.allDay && x.timeStatus === 'date-only' && (x.startDate === day || x.endDate && x.dateEndExclusive !== null && x.startDate <= day && (x.dateEndExclusive ? day < x.endDate : day <= x.endDate));
  return [...(snapshot.meetings || []), ...(snapshot.calendar || [])].filter(m => (withCancelled || !isCancelledMeeting(m)) && inDay(m)).sort((a, b) => (a.start || 0) - (b.start || 0));
}
function unresolvedMeetings(snapshot) {
  return [...(snapshot.meetings || []), ...(snapshot.calendar || [])].filter(m => !isCancelledMeeting(m) && !Number.isFinite(m.start) && !(m.allDay && m.timeStatus === 'date-only' && m.startDate));
}
// 同一场会的合并显示（2026-11-05 用户定「2 合并」；2026-12-10 D5 加强，同日返工按「宁可不合，也不能把不同的会合成一条、把真实存在的会划掉」收紧）：
// 开始、结束都相差不超过 1 分钟，且主题去掉转发/回复/取消/【会议通知】这类前缀和标点后相同，才可能是同一场；不分来源（同一路重复也合并）。
// 防误合：地点、会议号（没有会议号时比入会链接）双方都有却不相同 → 不合；同一路来源的组织者双方都有却不相同 → 不合
//   （两路的组织者写法不同，一边是账号一边是姓名，跨来源不比，免得同一场会再也合不上）。
// 合并后保留所有出处 sources、merged:true，mergedLabel 按实际来源写；主标题取不带前缀的那条。
// 取消：整组都是取消（取消字段，或主题以 Canceled:/已取消:/【取消】 等开头）才 cancelled:true，保留不删、界面划线（2026-11-19 定论：不能只凭标题删除）；
//   组内还有一条没取消的（取消后同一时段重发）→ 按正常会显示，带 hasCancelledCopy:true，照常出会前卡。
// 改期：取消组与另一时段的正常组能确认是同一场（同一条记录编号、同会议号，或同一路来源的同一组织者）才挂 resched:'HH:MM'、reschedFrom，
//   取消组并进正常组的 sources；确认不了就两条各自显示（取消的那条划线）。
// 只影响显示与交给模型的行，不改快照里的原始记录。
const MEETING_PREFIX = /^\s*(?:【\s*(?:会议通知|会议邀请|会议更新|会议变更|已取消|取消)\s*】|(?:fwd?|fw|re|转发|回复|答复|canceled|cancelled|已取消|取消)\s*[:：])\s*/i;
const CANCEL_PREFIX = /^\s*(?:(?:fwd?|fw|re|转发|回复|答复)\s*[:：]\s*|【\s*(?:会议通知|会议邀请|会议更新|会议变更)\s*】\s*)*(?:(?:canceled|cancelled|已取消|取消)\s*[:：]|【\s*(?:已取消|取消)\s*】)/i;
function meetingBaseSubject(subject) {
  let s = String(subject || '');
  for (let i = 0; i < 8; i += 1) { const next = s.replace(MEETING_PREFIX, ''); if (next === s) break; s = next; }
  return s.trim();
}
const meetingKey = subject => meetingBaseSubject(subject).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
const cancelledByTitle = subject => CANCEL_PREFIX.test(String(subject || ''));
const meetingCancelled = m => isCancelledMeeting(m) || cancelledByTitle(m && m.subject);
const sameTime = (a, b) => Number.isFinite(a) && Number.isFinite(b) ? Math.abs(a - b) <= 60000 : !Number.isFinite(a) && !Number.isFinite(b);
const isCalRow = m => String(m.sourceId || '').startsWith('cal:');
const norm = v => String(v ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
const meetingNoOf = m => String(m.meetingNo ?? '').replace(/\D+/g, '');
const joinOf = m => String(m.joinUrl || '').trim().toLowerCase();
const differ = (a, b) => !!a && !!b && a !== b;
// 两条记录明确不是同一场会（任一身份字段双方都有且不相等）。
function distinctMeetings(a, b) {
  if (differ(norm(a.location), norm(b.location))) return true;
  const na = meetingNoOf(a), nb = meetingNoOf(b);
  if (na && nb ? na !== nb : differ(joinOf(a), joinOf(b))) return true;
  return isCalRow(a) === isCalRow(b) && differ(norm(a.organizer), norm(b.organizer));
}
// 能确认两条是同一场会（改期挂接用）：同一条记录编号（匿名日程不算）、同会议号，或同一路来源的同一组织者。
function sameMeetingIdentity(a, b) {
  if (a.sourceBaseId && a.sourceBaseId === b.sourceBaseId && !/^cal:anon:/.test(a.sourceBaseId)) return true;
  // 会议号或入会链接明确不同，就不是同一场（即便同一组织者）——宁可两条各自显示。
  const na = meetingNoOf(a), nb = meetingNoOf(b);
  if (na && nb) return na === nb;
  if (differ(joinOf(a), joinOf(b))) return false;
  return isCalRow(a) === isCalRow(b) && !!norm(a.organizer) && norm(a.organizer) === norm(b.organizer);
}
function mergedGroup(rows) {
  const cancelled = rows.every(meetingCancelled), someCancelled = !cancelled && rows.some(meetingCancelled);
  if (rows.length === 1) return cancelled && rows[0].cancelled !== true ? { ...rows[0], cancelled: true } : rows[0];
  // 主行：不带前缀的、没取消的、WeLink 的优先，其余按原顺序。
  const rank = m => (String(m.subject || '').trim() === meetingBaseSubject(m.subject) ? 0 : 4) + (meetingCancelled(m) ? 2 : 0) + (isCalRow(m) ? 1 : 0);
  const order = rows.map((m, i) => [m, i]).sort((x, y) => rank(x[0]) - rank(y[0]) || x[1] - y[1]).map(x => x[0]);
  // 组内有没取消的：主行与入会信息都取没取消的那几条。
  const live = cancelled ? order : order.filter(m => !meetingCancelled(m));
  const lead = live[0], pick = key => (live.find(m => m[key]) || {})[key];
  const hasCal = rows.some(isCalRow), hasWelink = rows.some(m => !isCalRow(m));
  const mergedLabel = hasCal && hasWelink ? (rows.length === 2 ? 'WeLink + 日历' : `WeLink + 日历 · 已合并 ${rows.length} 条`) : `已合并 ${rows.length} 条`;
  const join = Object.fromEntries(['joinUrl', 'joinUrls', 'meetingNo', 'organizer'].map(k => [k, pick(k)]).filter(([, v]) => v));
  return { ...lead, ...join, location: pick('location') || lead.location || '', merged: true, mergedLabel, sources: [lead, ...order.filter(m => m !== lead)].map(m => m.sourceId),
    ...(cancelled ? { cancelled: true } : {}), ...(someCancelled ? { hasCancelledCopy: true } : {}) };
}
function mergeMeetings(rows) {
  const groups = [], used = new Set();
  rows.forEach((m, i) => {
    if (used.has(i)) return;
    used.add(i);
    const key = meetingKey(m.subject), list = [m];
    if (key && Number.isFinite(m.start)) rows.forEach((x, k) => {
      if (!used.has(k) && meetingKey(x.subject) === key && sameTime(x.start, m.start) && sameTime(x.end, m.end) && !list.some(y => distinctMeetings(x, y))) { used.add(k); list.push(x); }
    });
    groups.push({ key, rows: list, row: mergedGroup(list) });
  });
  const gone = new Set();
  groups.forEach((c, ci) => {
    if (!c.row.cancelled || !c.key || !Number.isFinite(c.row.start)) return;
    let best = -1;
    groups.forEach((g, gi) => {
      if (gi === ci || gone.has(gi) || g.row.cancelled || g.key !== c.key || !Number.isFinite(g.row.start) || sameTime(g.row.start, c.row.start) || dayKey(g.row.start) !== dayKey(c.row.start)) return;
      if (!c.rows.some(x => g.rows.some(y => sameMeetingIdentity(x, y)))) return;
      if (best < 0 || Math.abs(g.row.start - c.row.start) < Math.abs(groups[best].row.start - c.row.start)) best = gi;
    });
    if (best < 0) return;
    const g = groups[best], extra = c.row.sources || [c.row.sourceId];
    g.row = { ...g.row, ...(g.row.resched ? {} : { resched: clock(c.row.start), reschedFrom: c.row.start }), sources: [...(g.row.sources || [g.row.sourceId]), ...extra] };
    gone.add(ci);
  });
  return groups.filter((_, i) => !gone.has(i)).map(g => g.row);
}
// 日期型全天日程不伪装成瞬间；未知时间仍留在查询里并由 coverage 提示待核对。
function eventTimeUnknown(m) {
  if (m.timeStatus === 'unknown') return true;
  if (m.allDay && m.timeStatus === 'date-only' && m.startDate) return !!(m.endDate && m.endDate !== m.startDate && m.dateEndExclusive === null);
  return !Number.isFinite(m.start);
}
function eventInRange(m, range, { withCancelled = false } = {}) {
  if (!withCancelled && isCancelledMeeting(m)) return false;
  if (Number.isFinite(m.start)) return m.start < range.end && (Number.isFinite(m.end) ? m.end > range.start : m.start >= range.start);
  if (m.allDay && m.timeStatus === 'date-only' && m.startDate) {
    const last = m.endDate && m.endDate >= m.startDate ? (m.dateEndExclusive === true ? shiftDate(m.endDate, -1) : m.endDate) : m.startDate;
    return m.startDate <= dayKey(range.end - 1) && last >= dayKey(range.start);
  }
  return true;
}

// 会话监控筛选模式（#3600/#3374）：
// - 'all'（默认）：全量收取，零惊吓、不漏消息；
// - 'blacklist'：忽略选定群/联系人或名称关键词（旧配置 ignoreConversations/ignoreKeywords 自动无缝承接为黑名单）；
// - 'whitelist'：仅监控选定群/联系人或名称关键词，其余会话跳过采集与简报，大幅降噪省 token。
const FILTER_MODES = Object.freeze(['all', 'whitelist', 'blacklist']);
function effectiveFilterMode(settings) {
  const mode = settings?.filterMode;
  if (mode === 'all' || mode === 'whitelist' || mode === 'blacklist') return mode;
  const hasIgnore = (Array.isArray(settings?.ignoreConversations) && settings.ignoreConversations.length > 0)
    || (Array.isArray(settings?.ignoreKeywords) && settings.ignoreKeywords.length > 0);
  return hasIgnore ? 'blacklist' : 'all';
}

// 汇总时忽略/筛选的群和联系人（Issue #2 + #3600 白/黑名单）：
// 默认 filterMode='all' 且空名单时返回 null，取数与汇总行为和以前完全一样。
function ignoreMatcher(settings) {
  const mode = effectiveFilterMode(settings);
  // 「收集 WeLink 群聊」关掉（2026-12-11）：所有群都按忽略处理，取数、长期档案、读快照三处一起生效；私聊照常。
  const groupsOff = settings?.collectGroups === false;
  if (mode === 'whitelist') {
    const allowList = Array.isArray(settings?.allowConversations) ? settings.allowConversations : [];
    const allowIds = new Set(allowList.map(c => String(c?.id ?? '').trim()).filter(Boolean));
    // 私聊账号 ID 大小写归一并与档案 sameStrict 口径一致，群聊保持精确 ID 匹配（P1-5）。
    const allowP2pList = allowList.filter(c => !c?.group && String(c?.id ?? '').trim()).map(c => String(c.id).trim());
    const allowP2pLower = new Set(allowP2pList.map(id => id.toLowerCase()));
    const allowWords = (Array.isArray(settings?.allowKeywords) ? settings.allowKeywords : []).map(w => String(w).trim().toLowerCase()).filter(Boolean);
    return conv => {
      if (!conv) return false;
      if (groupsOff && !!conv.group) return true;
      const id = String(conv.id ?? '').trim();
      if (id && (allowIds.has(id) || (!conv.group && (allowP2pLower.has(id.toLowerCase()) || allowP2pList.some(a => sameStrict(a, id)))))) return false;
      const name = String(conv.name || '').toLowerCase();
      if (allowWords.length > 0 && allowWords.some(w => name.includes(w))) return false;
      return true;
    };
  }
  if (mode === 'all') {
    if (!groupsOff) return null;
    return conv => !!conv && !!conv.group;
  }
  const ignoreList = Array.isArray(settings?.ignoreConversations) ? settings.ignoreConversations : [];
  const ids = new Set(ignoreList.map(c => String(c?.id ?? '').trim()).filter(Boolean));
  const p2pList = ignoreList.filter(c => !c?.group && String(c?.id ?? '').trim()).map(c => String(c.id).trim());
  const p2pLower = new Set(p2pList.map(id => id.toLowerCase()));
  const words = (Array.isArray(settings?.ignoreKeywords) ? settings.ignoreKeywords : []).map(w => String(w).trim().toLowerCase()).filter(Boolean);
  if (!ids.size && !words.length && !groupsOff) return null;
  return conv => {
    if (!conv) return false;
    if (groupsOff && !!conv.group) return true;
    const id = String(conv.id ?? '').trim();
    if (id && (ids.has(id) || (!conv.group && (p2pLower.has(id.toLowerCase()) || p2pList.some(a => sameStrict(a, id)))))) return true;
    return words.length > 0 && words.some(w => String(conv.name || '').toLowerCase().includes(w));
  };
}
// 读快照时再按当前设置去掉一次：刚改的设置不等下一轮取数就生效，旧快照、限流时沿用的上轮数据也一样。会话目录保留，设置页还要从里面勾选。
// 「收集会议」关掉（2026-12-11 复审 P1-1）：读视图里当天旧的会议与日程也立即隐去，磁盘原件不改，打开即恢复。
const meetingsOff = settings => settings?.collectMeetings === false;
const isEventSource = source => /^(?:meeting|mtg|cal):/.test(String(source || ''));
function withoutIgnored(snapshot, settings) {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  if (meetingsOff(settings)) snapshot = { ...snapshot, meetings: [], calendar: [] };
  const ignored = ignoreMatcher(settings);
  if (!ignored) return snapshot;
  const dir = new Map((snapshot.conversations || []).map(c => [String(c.id), c]));
  const convOf = (id, rows) => dir.get(String(id)) || { id, name: rows?.[0]?.convName || '', group: !!rows?.[0]?.group };
  const messages = {};
  let dropped = 0;
  for (const [id, rows] of Object.entries(snapshot.messages || {})) {
    if (ignored(convOf(id, rows))) { dropped += 1; continue; }
    messages[id] = rows;
  }
  const scope = snapshot.scope && typeof snapshot.scope === 'object' ? { ...snapshot.scope } : snapshot.scope;
  if (scope && Array.isArray(scope.conversations)) scope.conversations = scope.conversations.filter(c => !ignored(convOf(c.id, snapshot.messages?.[c.id])));
  if (scope) {
    scope.filterMode = effectiveFilterMode(settings);
    scope.ignored = Math.max(scope.ignored || 0, dropped, (snapshot.conversations || []).filter(c => c.id !== settings?.phone?.groupId && ignored(c)).length);
  }
  return { ...snapshot, messages, scope };
}
// 消息出处编号 msg:<会话编号>:<消息键> → 会话编号（消息键里没有冒号；会话编号里有也不会切错）。
const convOfSource = source => { const s = String(source || ''); if (!s.startsWith('msg:')) return null; const end = s.lastIndexOf(':'); return end > 4 ? s.slice(4, end) : null; };
// 已生成的简报（brief-<日期>.json）在读出时也去掉被忽略会话的消息条目（会议、日程、邮件、答应的事照留），磁盘不改。
// conversations 用来按名称关键字认会话；条目自带 convName 时也认。
function briefWithoutIgnored(brief, settings, conversations = []) {
  const ignored = ignoreMatcher(settings), offMeetings = meetingsOff(settings);
  if ((!ignored && !offMeetings) || !brief || !Array.isArray(brief.sections)) return brief;
  const dir = new Map((conversations || []).map(c => [String(c.id), c]));
  const hidden = item => { if (offMeetings && isEventSource(item?.source)) return true; if (!ignored) return false; const id = convOfSource(item?.source); return id != null && ignored(dir.get(id) || { id, name: item.convName || '', group: !!item.group }); };
  return { ...brief, sections: brief.sections.map(sec => Array.isArray(sec.items) ? { ...sec, items: offMeetings && sec.key === 'meetings' ? [] : sec.items.filter(item => !hidden(item)) } : sec) };
}

module.exports = { convRows, repliedAfter, selfIdList, isSelfAccount, markSelf, nameList, selfNames, namedInText, atMeFrom, atAllFrom, mentionsMe, ownExtraIds, snapshotSelfIds, idCmp, sameMsgKey, DISPLAY_ZONE, IN_SHANGHAI, ZONE_WORD, zoneLabel, zonedAt, shiftDate, dayKey, clock, displayTime, dateParts, timeValue, toMs, explicitBoolean, listIn, textOf, short, namesOf, messageRecords, conversationRecords, messageId, meetings, isCancelledMeeting, calendarEvents, isCancelledCalendarEvent, conversations, messages, mails, awaiting, reviewAnchor, relatedGroups, sourceIndex, todaysMeetings, unresolvedMeetings, replaceUmMedia, eventTimeUnknown, eventInRange, mergeMeetings, meetingKey, meetingBaseSubject, cancelledByTitle, FILTER_MODES, effectiveFilterMode, ignoreMatcher, withoutIgnored, briefWithoutIgnored, convOfSource, quoteOf };
