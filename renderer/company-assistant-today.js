'use strict';
// 助理页右侧「今天」栏 · D5 来源折叠（2026-12-10 用户定稿）。
// 总览按「现在 / 今天 / 稍后」三组卡片排；「今天」「稍后」里同一来源的多条合成一行（「3 人在等你回复：…」），点了去对应 Tab；
// 已结束的会、已处理的、像是已说完的默认收起。底部 4 个 Tab：总览 / 消息 / 会议 / 待办。
// 这里只把数据整理成模型并拼 HTML（纯函数，便于单测）；点击、取数、折叠记忆在 company-assistant-page.js。

const TABS = [
  { key: 'all', label: '总览' },
  { key: 'msg', label: '消息', src: ['awaiting', 'groups', 'mail'] },
  { key: 'mtg', label: '会议', src: ['meetings'] },
  { key: 'todo', label: '待办', src: ['reminder', 'todo', 'commitments', 'portal'] },
];
const TAB_OF = Object.fromEntries(TABS.filter(t => t.src).flatMap(t => t.src.map(s => [s, t.key])));
// 来源 → 图标类别：会议用强调色，沟通类（消息）用辅助色一，事务类（待办）用辅助色二。
const TONE = { meetings: 'mtg', awaiting: 'msg', groups: 'msg', mail: 'msg', reminder: 'task', todo: 'task', commitments: 'task', portal: 'task' };
const SRC_NAME = { meetings: '会议', awaiting: '等你回复', groups: '群聊', mail: '邮件', reminder: '提醒', todo: '我的待办', commitments: '答应过的事', portal: '门户' };
// 合成一行时的说法。
const AGG = {
  awaiting: n => `${n} 人在等你回复`, groups: n => `${n} 条群聊和你相关`, mail: n => `${n} 封重要邮件`,
  reminder: n => `${n} 条提醒`, todo: n => `${n} 项我的待办`, commitments: n => `${n} 件答应过的事`, portal: n => `${n} 条门户待办`,
};
const NOTICE_NAMES = { reminder: '提醒', digest: '定时汇总', 'meeting-prep': '会前准备', overbooked: '会议太满', 'day-summary': '下班小结', keyword: '关注词', w3: '门户', welink: 'WeLink', 'welink-login': 'WeLink 登录', answer: '回答', room: '会议室', attendance: '考勤', crew: '团队', session: '会话', docs: '公司发文' };
// 这些提醒和栏里的条目是同一件事（等你回复太久、答应的事快到期、简报本身），不再单列。
const NOTICE_DUP = new Set(['brief', 'awaiting-reply', 'commitment-due']);

const svg = d => `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  all: svg('<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>'),
  meetings: svg('<rect x="4" y="5.5" width="16" height="14" rx="2"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>'),
  awaiting: svg('<path d="M5 18.5V6.5A1.5 1.5 0 0 1 6.5 5h11A1.5 1.5 0 0 1 19 6.5v8a1.5 1.5 0 0 1-1.5 1.5H8z"/>'),
  groups: svg('<circle cx="12" cy="12" r="3.5"/><path d="M15.5 12v1.5a2.5 2.5 0 0 0 5 0V12a8.5 8.5 0 1 0-3.3 6.7"/>'),
  mail: svg('<rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="M4 7l8 6 8-6"/>'),
  reminder: svg('<circle cx="12" cy="13" r="7"/><path d="M12 9.5V13l2.5 1.5M4.5 5 7 3.2M19.5 5 17 3.2"/>'),
  todo: svg('<rect x="4.5" y="4.5" width="15" height="15" rx="3"/><path d="M8.5 12l2.5 2.5 4.5-5"/>'),
  commitments: svg('<path d="M5.5 20.5V4.5M5.5 5h11l-2 4 2 4h-11"/>'),
  portal: svg('<path d="M4 13.5l2.5-8h11l2.5 8v5H4z"/><path d="M4 13.5h5l1 2h4l1-2h5"/>'),
  now: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
  later: svg('<path d="M4 13.5l2.5-8h11l2.5 8v5H4z"/><path d="M4 13.5h5l1 2h4l1-2h5"/>'),
  chev: svg('<path d="m9 6 6 6-6 6"/>'),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
};

const short = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
// 「李康发来的私聊待回复，已过 4 小时：…」「李康：…」→ 李康；取不到就用正文前几个字。
function personOf(item) {
  const t = String(item.text || '');
  const m = t.match(/^([^，,：:（(\s]{1,12}?)(?:发来|的私聊|（|：|:|\s@)/);
  return m ? m[1] : short(t, 6);
}
const minutesText = m => (m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时${m % 60 ? ` ${m % 60} 分` : ''}`);

// data：company-assistant:status 的结果；now：毫秒；helpers：{ clock(at)→'HH:MM', day:'YYYY-MM-DD', meetingWhen(i, day) }。
function buildToday(data = {}, now = Date.now(), helpers = {}) {
  const clock = helpers.clock || (at => new Date(at).toTimeString().slice(0, 5));
  const day = helpers.day || data.brief?.day || data.day || '';
  const b = data.brief, sections = b?.sections || [];
  const rows = [];
  const push = r => rows.push({ tone: TONE[r.src], tab: TAB_OF[r.src], ...r });

  // 会议：进行中 / 1 小时内开始 → 现在；今天稍后 → 今天；已结束、已取消 → 收进会议 Tab。
  const meetings = (sections.find(s => s.key === 'meetings')?.items || []);
  const next = meetings.filter(i => !i.cancelled && Number.isFinite(i.start) && i.start > now).sort((a, b2) => a.start - b2.start)[0];
  for (const i of meetings) {
    const live = Number.isFinite(i.start) && i.start <= now && (!Number.isFinite(i.end) || i.end > now);
    const past = Number.isFinite(i.end) ? i.end <= now : Number.isFinite(i.start) && i.start <= now && !live;
    const state = i.cancelled ? 'cancelled' : past ? 'past' : live ? 'live' : i === next ? 'next' : 'later';
    const mins = Number.isFinite(i.start) ? Math.round((i.start - now) / 60000) : null;
    const when = helpers.meetingWhen ? helpers.meetingWhen(i, day) : (Number.isFinite(i.start) ? clock(i.start) : i.when || '');
    const urg = state === 'live' || (state !== 'past' && state !== 'cancelled' && mins != null && mins <= 60) ? 'now' : state === 'past' || state === 'cancelled' ? 'hidden' : 'today';
    push({ src: 'meetings', id: i.source, item: i, state, urg,
      title: i.subject || short(i.text, 60),
      sub: [when, i.location, i.resched ? `改期 · 原 ${i.resched} 已取消` : '', i.preparation ? '需准备' : ''].filter(Boolean).join(' · '),
      time: state === 'live' ? '进行中' : state === 'cancelled' ? '已取消' : state === 'past' ? '已结束' : mins != null && mins <= 60 ? `${Math.max(0, mins)} 分钟后` : Number.isFinite(i.start) ? clock(i.start) : '',
      hot: state === 'live', canDone: state !== 'past' && state !== 'cancelled', sort: Number.isFinite(i.start) ? i.start : Infinity });
  }
  // 等你回复：像是已说完 / 可能要回的算低优先（默认收起）。
  for (const i of sections.find(s => s.key === 'awaiting')?.items || []) {
    const low = !!(i.settledLabel || i.maybe);
    push({ src: 'awaiting', id: i.source, item: i, urg: 'today', low, who: personOf(i), title: i.text, sub: [i.sourceLabel, i.settledLabel || (i.maybe ? '可能要回' : ''), i.guess ? '推测' : ''].filter(Boolean).join(' · '),
      time: i.hours ? `等 ${i.hours} 小时` : '', sort: 2000 - (i.hours || 0), canDone: true });
  }
  for (const i of sections.find(s => s.key === 'groups')?.items || []) push({ src: 'groups', id: i.source, item: i, urg: 'today', title: i.text, sub: [i.sourceLabel, i.guess ? '推测' : ''].filter(Boolean).join(' · '), time: '', sort: 3000, canDone: true, who: short(String(i.text).split(/[：:]/)[0], 10) });
  for (const i of sections.find(s => s.key === 'mail')?.items || []) push({ src: 'mail', id: i.source, item: i, urg: 'today', title: i.text, sub: [i.sourceLabel || '邮件', i.guess ? '推测' : ''].filter(Boolean).join(' · '), time: i.due ? `截止 ${i.due}` : '', sort: 3100, canDone: true, who: short(String(i.text).split(/[：:]/)[0], 10) });
  // 答应过的事：已过截止 → 现在且固定露出；今天截止 → 现在；以后 → 稍后。
  for (const i of sections.find(s => s.key === 'commitments')?.items || []) {
    const due = /^\d{4}-\d\d-\d\d$/.test(String(i.due || '')) ? i.due : '';
    const overdue = !!(due && day && due < day), today = !!(due && due === day);
    push({ src: 'commitments', id: i.source, item: i, urg: overdue || today ? 'now' : 'later', overdue, title: i.text, sub: [i.sourceLabel, i.guess ? '推测' : ''].filter(Boolean).join(' · '),
      time: overdue ? '已逾期' : due ? (today ? '今天截止' : `${due.slice(5)} 截止`) : '', sort: overdue ? -1 : 4000, canDone: true, who: short(i.text, 10) });
  }
  for (const i of sections.find(s => s.key === 'portal')?.items || data.portalItems || []) push({ src: 'portal', id: i.source, item: i, urg: 'today', title: i.text, sub: '门户待办', time: '', sort: 5000, canDone: false, who: short(i.text, 10) });
  // 提醒（桌宠提醒与助理提醒）：定时提醒到点的带「完成 / 10 分钟后」，放「现在」；其余放今天。
  const notices = (data.notices || []).filter(n => !NOTICE_DUP.has(n.kind) && (!n.detail?.start || !Number.isFinite(n.detail?.end) || n.detail.end > now));
  for (const n of notices) {
    const timer = n.kind === 'reminder';
    let title = n.title;
    // 会前准备的「N 分钟后开会」按开会时间现算（数据层给 detail.start 时），不用发出那一刻写死的文字。
    // 主题优先用数据层给的 detail.subject；旧卡没有时从标题里去掉「N 分钟后开会：」和开头的时间段，免得窄栏里只看到时间。
    if (n.kind === 'meeting-prep') {
      const subject = n.detail?.subject || String(n.title || '').replace(/^.*?开会[：:]\s*/, '').replace(/^\s*\d{1,2}:\d{2}\s*[–—~-]\s*\d{1,2}:\d{2}\s*/, '') || short(n.text, 30);
      const m = Number.isFinite(n.detail?.start) ? Math.round((n.detail.start - now) / 60000) : null;
      title = m != null && m > 0 ? `${minutesText(m)}后开会：${subject}` : `会前准备：${subject}`;
    }
    push({ src: 'reminder', id: n.id, notice: n, urg: timer || n.kind === 'meeting-prep' ? 'now' : 'today', timer, title, sub: NOTICE_NAMES[n.kind] || '提醒',
      time: n.at ? clock(n.at) : '', sort: -2 + (n.at ? 0 : 1), canDone: false, who: short(title, 10) });
  }
  // 我的待办（桌宠待办，同一份数据）：到点的放现在，今天的放今天，以后的放稍后。
  const td = data.todos;
  // 到点的定时待办同时是一条桌宠提醒（同一个 id）：只留提醒那一行（带「完成 / 10 分钟后」），不重复列、不重复计数。
  const asNotice = new Set(notices.map(n => n.detail?.reminderId).filter(Boolean));
  for (const t of (td?.today || []).filter(x => !asNotice.has(x.id))) push({ src: 'todo', id: t.id, todo: t, urg: t.due ? 'now' : 'today', title: t.title, sub: [t.daily ? '每日提醒' : '', t.missed ? '错过的提醒' : ''].filter(Boolean).join(' · '), time: t.when || '今天', sort: t.due ? -1.5 : 2500, canDone: true, who: short(t.title, 10) });
  for (const t of td?.later || []) push({ src: 'todo', id: t.id, todo: t, urg: 'later', title: t.title, sub: '', time: t.when || '以后', sort: 6000, canDone: true, who: short(t.title, 10) });
  const doneTodos = (td?.done || []).map(t => ({ src: 'todo', tone: 'task', tab: 'todo', id: t.id, todo: t, urg: 'done', title: t.title, sub: '', time: t.when || '', done: true }));

  const open = rows.filter(r => r.urg !== 'hidden');
  // 会前准备提醒和它那场会是同一件事：总览里只留会议本身（会议行已写「N 分钟后」），提醒在「待办」Tab 里照常可见、可入会。
  const meetingSubjects = rows.filter(r => r.src === 'meetings' && r.urg !== 'hidden').map(r => r.title).filter(Boolean);
  const dupPrep = r => r.src === 'reminder' && r.notice?.kind === 'meeting-prep' && (meetingSubjects.some(t => String(r.notice.title || '').includes(t) || String(r.notice.text || '').includes(t) || r.notice.detail?.subject === t));
  const visible = open.filter(r => !r.low && !dupPrep(r));
  const pri = r => (r.state === 'live' ? 0 : r.overdue ? 1 : r.timer ? 2 : 3);
  const groups = [
    { key: 'now', label: '现在', items: visible.filter(r => r.urg === 'now').sort((a, b2) => pri(a) - pri(b2) || a.sort - b2.sort) },
    { key: 'today', label: '今天', items: visible.filter(r => r.urg === 'today').sort((a, b2) => a.sort - b2.sort) },
    { key: 'later', label: '稍后', items: visible.filter(r => r.urg === 'later').sort((a, b2) => a.sort - b2.sort) },
  ];
  const counts = { all: open.filter(r => !r.low).length };
  for (const t of TABS.filter(x => x.src)) counts[t.key] = open.filter(r => r.tab === t.key && !r.low).length;
  const s = summary(open);
  return { rows, open, groups, counts, doneTodos, summary: s, low: open.filter(r => r.low).length };
}

// 一句当天小结：只说有的，按要紧程度排。
function summary(open) {
  const m = open.filter(r => r.src === 'meetings').length, w = open.filter(r => r.src === 'awaiting' && !r.low).length, o = open.filter(r => r.overdue).length;
  const parts = [];
  if (m) parts.push(`还有 ${m} 个会`); if (w) parts.push(`${w} 人在等你回复`); if (o) parts.push(`${o} 件已逾期`);
  return parts.length ? '今天' + parts.join('，') : '今天的事都处理完了';
}

// 「今天」「稍后」组里同一来源 2 条以上合成一行；会议不合并（时间各不相同，逐条更有用）。「现在」组逐条显示。
function foldGroup(items, key) {
  if (key === 'now') return items.map(r => ({ kind: 'row', row: r }));
  const out = [], seen = new Map();
  for (const r of items) {
    if (r.src === 'meetings') { out.push({ kind: 'row', row: r }); continue; }
    const same = items.filter(x => x.src === r.src);
    if (same.length < 2) { out.push({ kind: 'row', row: r }); continue; }
    if (seen.has(r.src)) continue;
    const agg = { kind: 'agg', src: r.src, tab: r.tab, tone: r.tone, rows: same, title: AGG[r.src](same.length), sub: same.slice(0, 3).map(x => x.who || short(x.title, 8)).join('、') + (same.length > 3 ? ' 等' : ''), time: same[0].time };
    seen.set(r.src, agg); out.push(agg);
  }
  return out;
}

module.exports = { TABS, TAB_OF, TONE, SRC_NAME, AGG, NOTICE_NAMES, ICON, buildToday, foldGroup, summary, personOf, minutesText, short };
