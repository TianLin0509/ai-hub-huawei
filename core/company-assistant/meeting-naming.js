'use strict';
// 会议自动起名（2026-12-03 用户反馈：历史会议的文件夹是一串编号，看不出是哪场会）。
// 名字只写进 meeting.json 的 title，文件夹仍用编号：编号是会议的主键，搜索、录像索引、两个 AI 会话的工作目录、
// 删除墓碑都按它找，改目录名会断链。页面和导出处一律显示「日期 时间 会议名」。
// 名字来源按可信度：用户自己填的 → WeLink 会议 / 日历里同一时段的主题 → 共享窗口标题里的会议名 →
// 会后最终复核时 AI 按内容起的名（≤20 字）→ 旧会议「一键补名」时取纪要第一条议题。每一步都可以在页面上手动改。
const DEFAULT_TITLE = '未命名会议';
const AI_TITLE_CHARS = 20;
const EARLY_MS = 15 * 60000; // 提前 15 分钟进会也算这一场
const DEFAULT_SPAN_MS = 2 * 3600000; // 日程没给结束时间时按 2 小时算

const clean = (value, max = 160) => String(value || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const isDefaultTitle = title => !clean(title) || clean(title) === DEFAULT_TITLE;
const PLACEHOLDER = /^[（(]?\s*无(?:主题|标题)\s*[)）]?$/;

// 同一时段的 WeLink 会议或日历：开录时刻落在 [开始前 15 分钟, 结束]；几场都对得上取开始时刻最近的。
function agendaTitle(snapshot, at) {
  if (!snapshot || !Number.isFinite(at)) return '';
  const rows = [...(Array.isArray(snapshot.meetings) ? snapshot.meetings : []), ...(Array.isArray(snapshot.calendar) ? snapshot.calendar : [])];
  let best = null;
  for (const row of rows) {
    // 助理快照里的会议 / 日历行，开始、结束是毫秒数（data.js 摊平过）；也兼容 { at } 形态。
    const at0 = v => (Number.isFinite(v) ? v : v?.at);
    const start = at0(row?.start), subject = clean(row?.subject, 60), endAt = at0(row?.end);
    if (!Number.isFinite(start) || !subject || PLACEHOLDER.test(subject) || row.cancelled || row.allDay) continue; // 全天日程（出差、年假）不当会议名
    const end = Number.isFinite(endAt) && endAt > start ? endAt : start + DEFAULT_SPAN_MS;
    if (at < start - EARLY_MS || at > end) continue;
    const gap = Math.abs(at - start);
    if (!best || gap < best.gap) best = { gap, subject };
  }
  return best ? best.subject : '';
}

// 共享的是会议软件窗口、标题里带着会议名（「周例会 - XX云会议」这类）时取前半段；只有软件名的不算。
// 各会议软件窗口标题的真实格式未逐一核对，认不出就返回空，交给后面的来源。
const APP = '(?:[^\\s|·]{0,4}云会议|WeLink(?:\\s*Meeting)?|WeMeeting|CloudMeeting|CloudLink|会议)';
const WINDOW_RE = new RegExp(`^(.{2,60}?)\\s*[-–—|·]\\s*${APP}\\s*$`, 'i');
const APP_ONLY = new RegExp(`^${APP}$`, 'i');
function windowTitle(sourceName) {
  const name = clean(sourceName, 250);
  const hit = WINDOW_RE.exec(name);
  const title = hit ? clean(hit[1], 60) : '';
  return title && !APP_ONLY.test(title) ? title : '';
}

// AI 在最终复核回复里另起一行写的「会议标题：……」。
const TITLE_LINE = /^\s*(?:[-*•]\s*)?(?:\*\*)?会议标题(?:\*\*)?\s*[:：]\s*(.+?)\s*$/m;
function stripTitle(value) {
  return clean(value, 80).replace(/^[「『“"'《【*\s]+|[」』”"'》】。.*\s]+$/g, '').slice(0, AI_TITLE_CHARS).trim();
}
function parseTitleLine(text) {
  const hit = TITLE_LINE.exec(String(text || ''));
  const title = hit ? stripTitle(hit[1]) : '';
  return title && !isDefaultTitle(title) ? title : '';
}
function withoutTitleLine(text) {
  return String(text || '').replace(new RegExp(TITLE_LINE.source, 'gm'), '').replace(/\n{3,}/g, '\n\n').trim();
}

// 旧会议补名：纪要里第一条议题（[T1] …），去掉「[事件 N]」引用。
function summaryTitle(summary) {
  const hit = /^\s*-\s*\[T\d+\]\s*(.+)$/m.exec(String(summary || ''));
  if (!hit) return '';
  return stripTitle(hit[1].replace(/\[事件[^\]]*\]/g, '').replace(/[，,；;。].*$/, ''));
}

const pad = n => String(n).padStart(2, '0');
function stamp(at) {
  const d = new Date(at);
  return Number.isFinite(d.getTime()) ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` : '';
}
// 用户一眼能认的名字：「2026-12-03 14:30 周例会」。
function displayName(m) {
  return [stamp(m?.startedAt), clean(m?.title) || DEFAULT_TITLE].filter(Boolean).join(' ');
}

module.exports = { DEFAULT_TITLE, AI_TITLE_CHARS, isDefaultTitle, agendaTitle, windowTitle, parseTitleLine, withoutTitleLine, summaryTitle, displayName, stamp };
