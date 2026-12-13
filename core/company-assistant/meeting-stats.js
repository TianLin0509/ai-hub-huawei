'use strict';
// 会议按天统计（Issue #2223 第 1 期）：一天开了几场会、总时长、按小时的时间分布。
// 数据只取本机已有的两处，打开统计页签时现算，不加后台任务、不发新查询：
//   ① 本机会议记录（会议页录过的会）：开始时刻 + 实际录到的时长；
//   ② 助理已取到的 WeLink 会议与日历（raw-<日期>.json）：开始、结束时刻。
// 合并规则：同一时段既有日程又有录制算一场（时段重叠达较短一方的一半），时长用实际录制时长，来源两边都标；
// 日程之间按「主题相同 + 时段重叠过半」去重（WeLink 会议和日历里常是同一场）。
// 跨零点的会按天切开，两天各算一场、各算各的分钟。还没开始的日程不计入（页面另写「今天还有 N 场日程」）。
// WeLink 临时呼叫（点对点 / 语音）没有数据源，第 1 期不统计；开了录制的临时会会作为本机录制出现。
const fs = require('node:fs');
const D = require('./data');

const MINUTE = 60000, HOUR = 3600000;
const AGENDA_DEFAULT_MS = HOUR; // 日程没给结束时间按 1 小时算
const MAX_DAYS = 31;
const OVERLAP_RATIO = 0.5;

const overlap = (a, b) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
const shorter = (a, b) => Math.max(1, Math.min(a.end - a.start, b.end - b.start));
const sameSlot = (a, b) => overlap(a, b) >= shorter(a, b) * OVERLAP_RATIO;

// 本机会议记录 → { start, end, ms }。时长取录到的会议时间（暂停不算），没有时长的（刚开始就停）不计。
function recordingItems(list, now) {
  const out = [];
  for (const m of Array.isArray(list) ? list : []) {
    const start = Number(m?.startedAt), live = m?.state === 'recording' || m?.state === 'paused';
    let ms = Math.max(0, Number(m?.durationMs) || 0);
    if (live && Number.isFinite(start) && m?.state === 'recording') ms = Math.max(ms, Math.min(now - start, 24 * HOUR));
    if (!Number.isFinite(start) || ms < MINUTE) continue;
    out.push({ id: 'rec:' + m.id, meetingId: m.id, title: String(m.title || '').trim() || '未命名会议', start, end: start + ms, ms, sources: ['record'], live });
  }
  return out;
}

// 助理快照里的 WeLink 会议与日历 → 去重后的日程。全天、取消、没有开始时刻的不算。
// snapshots 由旧到新：相邻几天的快照会重复带同一场（助理会预取后几天），较新的那份说了算——
// 改期按新时间，后来取消了就删掉旧记录（复审 P1-2）。
function agendaItems(snapshots) {
  const byKey = new Map();
  for (const snap of Array.isArray(snapshots) ? snapshots : []) {
    for (const [kind, list] of [['meeting', snap?.meetings], ['calendar', snap?.calendar]]) {
      for (const row of Array.isArray(list) ? list : []) {
        if (!row || typeof row !== 'object') continue;
        const start = Number(row.start);
        const key = row.sourceId || (row.id != null && row.id !== '' ? `${kind}:${row.id}` : `${kind}:${start}:${row.subject || ''}`);
        if (row.cancelled || D.isCancelledMeeting(row) || D.cancelledByTitle(row.subject)) { byKey.delete(key); continue; }
        if (!Number.isFinite(start) || row.allDay) { byKey.delete(key); continue; }
        const end = Number.isFinite(Number(row.end)) && Number(row.end) > start ? Number(row.end) : start + AGENDA_DEFAULT_MS;
        byKey.delete(key); // 重新插入：保持「最新一份」的语义
        byKey.set(key, { id: key, title: String(row.subject || '').trim() || '（无主题）', start, end, kind, key: D.meetingKey(row.subject) });
      }
    }
  }
  const rows = [...byKey.values()];
  rows.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const r of rows) {
    const twin = merged.find(x => x.key && x.key === r.key && sameSlot(x, r));
    if (twin) { twin.kinds.add(r.kind); twin.end = Math.max(twin.end, r.end); continue; }
    merged.push({ ...r, kinds: new Set([r.kind]) });
  }
  return merged.map(({ key, kinds, kind, ...r }) => ({ ...r, ms: r.end - r.start, sources: [...kinds].sort().reverse() }));
}

// 录制与日程合并：每段录制找重叠最多、且重叠过半的日程，算同一场（名字优先用日程主题，时长用录制）。
function mergeAll(records, agenda) {
  const used = new Set(), out = [];
  for (const r of records) {
    let best = null, bestMs = 0;
    for (const a of agenda) {
      if (used.has(a.id) || !sameSlot(r, a)) continue;
      const ms = overlap(r, a); if (ms > bestMs) { best = a; bestMs = ms; }
    }
    if (best) {
      used.add(best.id);
      const title = r.title === '未命名会议' ? best.title : r.title;
      out.push({ ...r, title, sources: ['record', ...best.sources] });
    } else out.push(r);
  }
  for (const a of agenda) if (!used.has(a.id)) out.push(a);
  return out.sort((a, b) => a.start - b.start);
}

// 一场会按天切开（跨零点的两边各算）；只留统计窗口内的天。
function splitByDay(item, dayBounds) {
  const parts = [];
  for (const d of dayBounds) {
    const start = Math.max(item.start, d.start), end = Math.min(item.end, d.end);
    if (end <= start) continue;
    // 录制时长按墙上时间比例分到各天（录制时长 = 墙上跨度，没有暂停信息时两者相同）。
    const ms = Math.round(item.ms * (end - start) / Math.max(1, item.end - item.start));
    parts.push({ day: d.day, part: { id: item.id, title: item.title, start, end, ms, sources: item.sources, ...(item.live ? { live: true } : {}),
      ...(item.start < d.start ? { fromPrevDay: true } : {}), ...(item.end > d.end ? { toNextDay: true } : {}) } });
  }
  return parts;
}

function hourMinutes(parts, dayStart) {
  const hours = new Array(24).fill(0);
  for (const p of parts) {
    for (let h = 0; h < 24; h++) {
      const hs = dayStart + h * HOUR, he = hs + HOUR;
      const ms = Math.max(0, Math.min(p.end, he) - Math.max(p.start, hs));
      if (ms) hours[h] += ms / MINUTE;
    }
  }
  return hours.map(v => Math.min(60, Math.round(v)));
}

// 统计窗口：以 endDay（含）往前 days 天，默认今天往前 7 天。
function dayWindow(endDay, days) {
  const n = Math.max(1, Math.min(MAX_DAYS, Math.floor(Number(days) || 7)));
  const list = [];
  for (let i = n - 1; i >= 0; i--) {
    const day = D.shiftDate(endDay, -i), next = D.shiftDate(day, 1);
    const start = D.zonedAt(day), end = D.zonedAt(next);
    if (Number.isFinite(start) && Number.isFinite(end)) list.push({ day, start, end });
  }
  return list;
}

// 纯函数：给定本机会议列表、各天快照、窗口，算出按天统计。
function computeStats({ recordings = [], snapshots = [], endDay, days = 7, now = Date.now() } = {}) {
  const today = D.dayKey(now);
  const last = /^\d{4}-\d{2}-\d{2}$/.test(String(endDay || '')) ? String(endDay) : today;
  const bounds = dayWindow(last, days);
  const items = mergeAll(recordingItems(recordings, now), agendaItems(snapshots));
  const byDay = new Map(bounds.map(b => [b.day, []]));
  const showsToday = bounds.some(b => b.day === today); // 看的是过去几天时不报「今天还有 N 场」
  let upcoming = 0;
  for (const it of items) {
    // 只有日程、还没开始的不计（不知道会不会真去开）；已开始未结束的按到现在为止算。
    if (!it.sources.includes('record')) {
      if (it.start > now) { if (showsToday && D.dayKey(it.start) === today) upcoming++; continue; }
      if (it.end > now) { it.end = now; it.ms = it.end - it.start; }
      if (it.ms < MINUTE) continue;
    }
    for (const { day, part } of splitByDay(it, bounds)) byDay.get(day)?.push(part);
  }
  const dayRows = bounds.map(b => {
    const meetings = byDay.get(b.day);
    const totalMs = meetings.reduce((n, p) => n + p.ms, 0);
    return { day: b.day, start: b.start, count: meetings.length, totalMinutes: Math.round(totalMs / MINUTE),
      recorded: meetings.filter(p => p.sources.includes('record')).length, hours: hourMinutes(meetings, b.start), meetings };
  });
  const totalMinutes = dayRows.reduce((n, d) => n + d.totalMinutes, 0), count = dayRows.reduce((n, d) => n + d.count, 0);
  return { ok: true, endDay: last, today, days: dayRows, count, totalMinutes, upcomingToday: upcoming, empty: count === 0 };
}

// 会议管理器上取数（IPC 'meeting-stats'）：本机列表走已有缓存；日程按天异步只读 raw-<日>.json（复审 P1-1）。
// 不走 service.snapshot()：那条路同步读整包（含全部消息），还可能回写快照和简报；统计全程不写任何文件。
// 只取 meetings / calendar；单文件超过上限不读。没有文件记「缺失」，读坏 / 超限记「读不了」，页面就地提示。
// 快照按窗口外扩一天读：前一晚开到凌晨的会只在前一天的快照里。关掉「收集会议」时不读日程（与助理读视图一致）。
const RAW_MAX_BYTES = 32 * 1024 * 1024;
async function readAgenda(a, day, maxBytes) {
  if (typeof a?.file !== 'function') {
    // 兼容只有 snapshot() 的调用方（测试替身等）。
    try { return { snap: a?.snapshot?.(day) || null }; } catch { return { snap: null, corrupt: true }; }
  }
  const file = a.file(`raw-${day}.json`);
  try {
    const st = await fs.promises.stat(file);
    if (!st.isFile() || st.size > maxBytes) return { snap: null, corrupt: true };
    const raw = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    if (!raw || typeof raw !== 'object') return { snap: null, corrupt: true };
    return { snap: { meetings: Array.isArray(raw.meetings) ? raw.meetings : [], calendar: Array.isArray(raw.calendar) ? raw.calendar : [] } };
  } catch (error) {
    return error?.code === 'ENOENT' ? { snap: null } : { snap: null, corrupt: true };
  }
}
async function meetingStats(manager, { endDay, days = 7, maxBytes = RAW_MAX_BYTES } = {}) {
  const now = manager.now ? manager.now() : Date.now();
  const last = /^\d{4}-\d{2}-\d{2}$/.test(String(endDay || '')) ? String(endDay) : D.dayKey(now);
  const n = Math.max(1, Math.min(MAX_DAYS, Math.floor(Number(days) || 7)));
  let settings = null;
  try { settings = manager.a?.settings?.() || null; } catch { settings = null; }
  const agendaOff = settings?.collectMeetings === false;
  const snapshots = [], missing = [], corrupt = [];
  if (!agendaOff) {
    const list = [];
    for (let i = n; i >= 0; i--) list.push({ day: D.shiftDate(last, -i), inWindow: i < n });
    const results = await Promise.all(list.map(x => readAgenda(manager.a, x.day, maxBytes)));
    results.forEach((r, k) => { // 由旧到新，较新的快照覆盖较旧的
      if (r.snap) snapshots.push(r.snap);
      else if (list[k].inWindow) (r.corrupt ? corrupt : missing).push(list[k].day);
    });
  }
  const stats = computeStats({ recordings: manager.list(), snapshots, endDay: last, days: n, now });
  return { ...stats, agendaMissingDays: missing, agendaCorruptDays: corrupt, ...(agendaOff ? { agendaOff: true } : {}) };
}

module.exports = { computeStats, meetingStats, agendaItems, recordingItems, mergeAll, MAX_DAYS };
