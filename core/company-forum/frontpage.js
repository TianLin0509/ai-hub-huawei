'use strict';
// 帖子页「今日看点」头版（第 1 期，2026-12-11）：全部由程序从本机存档算出，不调模型、不读跟帖。
// 输入是若干天的快照（service.js 每天存一份 forum-YYYY-MM-DD.json），输出一份可直接渲染的头版数据。
// 底线：标题一律原文引用，不改写；不展示帖子正文摘录（摘录里可能带人名、跟帖原话，复审 P1-4），正文只用来数数和抽日期；
//       任免类发文只计份数和部门数，标题不进头版任何栏目、不进复制文字；某栏没数据就不给（界面整栏隐藏），不造样例。

const R = require('./replies');
const DAY_MS = 86400000;
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const pad = n => String(n).padStart(2, '0');
const dayKey = at => { const d = new Date(at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const dayStart = day => { const [y, m, d] = String(day).split('-').map(Number); return new Date(y, m - 1, d).getTime(); };
const daysBetween = (a, b) => Math.round((dayStart(b) - dayStart(a)) / DAY_MS);
const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const num = v => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);

// 任免类发文：标题（或所在栏目名）含这些写法的只计数，不展示标题（标题里常带人名）。宁可多认，不可漏认。
const APPOINT_RE = /任免|任命|任用|任前公示|不再担任|免去|免职|聘任|聘用|解聘|任职|调任|兼任|拟任|拟提拔|提拔|晋升|人事调整|人事变动|人事安排|干部调整|职务调整|调整[^，。；]{0,16}职务|职务[^，。；]{0,4}(?:调整|变动|任免)|试用期满/;
const isAppoint = p => APPOINT_RE.test(String(p?.title || '')) || /任免|人事/.test(String(p?.listLabel || ''));
// 帖子身份：链接 > 编号 > 标题，用来跨天、跨榜比对。
const postKey = p => clean(p?.url || '') || clean(p?.id || '') || clean(p?.title || '');
const titleKey = p => clean(p?.title || '').replace(/[\s\p{P}]/gu, '');

function sitesOf(snap) { return Array.isArray(snap?.sites) ? snap.sites.filter(s => s && s.ok !== false) : []; }
function isDocsSite(site) { return site.id === 'w3'; }
function forumLists(snap) {
  const out = [];
  for (const site of sitesOf(snap)) if (!isDocsSite(site)) for (const list of site.lists || []) out.push({ site, list });
  return out;
}
function docsOf(snap) {
  const seen = new Map();
  for (const site of sitesOf(snap)) if (isDocsSite(site)) for (const list of site.lists || []) for (const p of list.posts || []) {
    const k = postKey(p);
    if (k && !seen.has(k)) seen.set(k, { ...p, listKey: list.key, listLabel: list.label });
  }
  return [...seen.values()];
}
// 这一天的存档算不算「有看点」：任一站点抓到了帖子或发文。
function hasContent(snap) { return sitesOf(snap).some(s => (s.lists || []).some(l => (l.posts || []).length)); }

// ---------- 头条 ----------
// 选题规则（第 1 期，全程序判断，不调模型）：
//   1. 只在论坛类榜单（稼先、心声）里选；任免类标题不选。
//   2. 有回复数（稼先 commentCount 记作 replies；心声从详情页取到时也有）时，回复最多的当头条，平手比阅读数。
//   3. 一条回复数都没有（心声只给标题）时，依次比：跨站 / 跨榜出现次数多、连续在榜天数多、名次靠前。
//   4. 没有可选的帖子就不出头条，版面上移。
function streakOf(key, days, snaps, matchIn) {
  let n = 0;
  for (let i = days.length - 1; i >= 0; i--) { if (matchIn(snaps[days[i]], key)) n++; else break; }
  return n;
}
const inForum = (snap, key) => forumLists(snap).some(({ list }) => (list.posts || []).some(p => postKey(p) === key));

function pickLead(snap, history) {
  const cands = [];
  const appear = new Map();
  for (const { site, list } of forumLists(snap)) for (const p of list.posts || []) {
    // 标题不能引用（带账号、英文人名形状、标记符号等，见 replies.js isQuotable）的帖子不当头条。
    if (!clean(p.title) || isAppoint(p) || !R.titleSafe(p.title)) continue;
    const tk = titleKey(p);
    appear.set(tk, (appear.get(tk) || 0) + 1);
    cands.push({ p, site, list });
  }
  if (!cands.length) return null;
  const best = new Map();
  for (const c of cands) { const k = postKey(c.p); const was = best.get(k); if (!was || (num(c.p.rank) ?? 99) < (num(was.p.rank) ?? 99)) best.set(k, c); }
  const rows = [...best.values()].map(c => ({ ...c, replies: num(c.p.replies), views: num(c.p.views), cross: appear.get(titleKey(c.p)) || 1, rank: num(c.p.rank) ?? 99 }));
  const withReplies = rows.filter(r => r.replies !== null && r.replies > 0);
  let pick;
  if (withReplies.length) pick = withReplies.sort((a, b) => b.replies - a.replies || (b.views ?? 0) - (a.views ?? 0) || a.rank - b.rank)[0];
  else {
    for (const r of rows) r.streak = streakOf(postKey(r.p), history.days, history.snaps, inForum) + 1;
    pick = rows.sort((a, b) => b.cross - a.cross || b.streak - a.streak || a.rank - b.rank)[0];
  }
  const days = pick.streak ?? (streakOf(postKey(pick.p), history.days, history.snaps, inForum) + 1);
  const facts = [`在榜第 ${days} 天`];
  if (pick.views !== null) facts.push(`阅读 ${pick.views}`);
  if (pick.replies !== null) facts.push(`回复 ${pick.replies}`);
  facts.push(`${pick.site.short || pick.site.name || pick.site.id}·${pick.list.label || pick.list.key}`);
  return { key: postKey(pick.p), title: clean(pick.p.title), url: pick.p.url || '', site: pick.site.id, list: pick.list.key, days, views: pick.views, replies: pick.replies, facts,
    rule: withReplies.length ? 'replies' : 'cross' };
}

// ---------- 今日数字 ----------
const docDay = (p, fallback) => (num(p.time) ? dayKey(num(p.time)) : (num(p.firstSeen) ? dayKey(num(p.firstSeen)) : fallback));
function countWord(text, word) { if (!word) return 0; let n = 0, i = 0; while ((i = text.indexOf(word, i)) >= 0) { n++; i += word.length; } return n; }

function numbers(day, history, watchWords) {
  const { days, snaps } = history;
  const all = [...days, day];
  const items = [];
  const earliest = all[0];
  // 1) 本月任免通知份数 vs 上月同期：两个时段内发布的任免类发文去重计数，按存档里所有天的发文合并。
  {
    const [y, m, d] = day.split('-').map(Number);
    const monthStart = `${y}-${pad(m)}-01`;
    const lm = new Date(y, m - 2, 1), lmY = lm.getFullYear(), lmM = lm.getMonth() + 1;
    const lmDays = new Date(lmY, lmM, 0).getDate();
    const lastStart = `${lmY}-${pad(lmM)}-01`, lastEnd = `${lmY}-${pad(lmM)}-${pad(Math.min(d, lmDays))}`;
    const need = daysBetween(lastStart, day) + 1, have = daysBetween(earliest, day) + 1;
    const docs = new Map();
    // 没有发布时间、也没记首次看到的任免文：按第一次出现在存档里的那天算，后面几天再出现不挪日子（复审 P2-2）。
    for (const k of all) for (const p of docsOf(snaps[k])) if (isAppoint(p)) {
      const key = postKey(p), was = docs.get(key);
      if (!was || (!num(was.p.time) && num(p.time))) docs.set(key, { p, on: docDay(p, was ? was.first : k), first: was ? was.first : k });
    }
    const cur = [...docs.values()].filter(x => x.on >= monthStart && x.on <= day);
    const prev = [...docs.values()].filter(x => x.on >= lastStart && x.on <= lastEnd);
    const depts = new Set(cur.map(x => clean(x.p.board)).filter(Boolean)).size;
    const anyDocs = all.some(k => docsOf(snaps[k]).length);
    if (anyDocs) {
      if (have < need) items.push({ key: 'appoint', pending: true, text: `本月任免通知 vs 上月同期：存档满 ${need} 天后出现（现有 ${have} 天）` });
      else items.push({ key: 'appoint', value: cur.length, prev: prev.length, unit: '份', label: '本月任免通知', prevLabel: '上月同期',
        text: `本月任免通知 ${cur.length} 份${depts ? `，涉及 ${depts} 个部门` : ''}；上月同期 ${prev.length} 份` });
    }
  }
  // 2) 今天新增发文数：发布日期（没有就用第一次看到的日子）落在这一天的发文，对比上一份存档那天。
  {
    const count = k => (snaps[k] ? docsOf(snaps[k]).filter(p => docDay(p, '') === k).length : null);
    const today = count(day);
    if (snaps[day] && docsOf(snaps[day]).length) {
      const prevDay = days[days.length - 1];
      const prev = prevDay ? count(prevDay) : null;
      items.push({ key: 'docs', value: today, prev, unit: '篇', label: '今天新增发文', prevLabel: prevDay ? '上一期' : '',
        text: `今天新增发文 ${today} 篇${prev !== null ? `；上一期 ${prev} 篇` : ''}` });
    }
  }
  // 3) 讲话类发文里关注词出现次数 vs 上一篇：存档里所有「政策讲话」按发布时间排，取最新两篇比。
  {
    const words = (watchWords || []).filter(Boolean);
    const speeches = new Map();
    for (const k of all) for (const p of docsOf(snaps[k])) if (p.listKey === 'policy' && !isAppoint(p)) speeches.set(postKey(p), p);
    const list = [...speeches.values()].sort((a, b) => (num(b.time) ?? 0) - (num(a.time) ?? 0));
    if (words.length && list.length >= 2) {
      const hits = p => { const t = clean([p.title, p.abstract, p.excerpt].filter(Boolean).join(' ')); return words.reduce((n, w) => n + countWord(t, w), 0); };
      const a = hits(list[0]), b = hits(list[1]);
      items.push({ key: 'speech', value: a, prev: b, unit: '次', label: `最新讲话里提到「${words.join('/')}」`, prevLabel: '上一篇',
        text: `最新讲话里提到「${words.join('/')}」${a} 次；上一篇 ${b} 次`, plain: `最新讲话里提到关注词 ${a} 次；上一篇 ${b} 次` });
    }
  }
  if (!items.length) return null;
  // 反差：|今 − 比| ÷ max(比, 1)；没有对比值的不参加。反差最大的一条当大数字。
  const ready = items.filter(x => !x.pending && x.prev !== null && x.prev !== undefined);
  for (const x of ready) x.contrast = Math.abs(x.value - x.prev) / Math.max(x.prev, 1);
  let big = ready.sort((a, b) => b.contrast - a.contrast)[0] || items.find(x => !x.pending && x.value > 0) || null;
  return { big: big ? big.key : null, items };
}

// ---------- 别错过：从发文标题和正文里按规则抽日期 ----------
const DATE_RES = [
  // 「2026 年 12 月 15 日」「12 月 15 日」
  { re: /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g, needWord: false },
  // 「12-18 截止」「2026/12/18 前」：纯数字写法容易误抓，后面紧跟截止 / 起之类的词才算。
  { re: /(?<![\d.])(?:(\d{4})[-/.])?(\d{1,2})[-/.](\d{1,2})(?![\d.])/g, needWord: true },
];
function resolveYear(day, y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const base = Number(day.slice(0, 4));
  const yy = y ? Number(y) : base;
  let k = `${yy}-${pad(m)}-${pad(d)}`;
  if (!y && k < day && Number(day.slice(5, 7)) - m >= 6) k = `${yy + 1}-${pad(m)}-${pad(d)}`;
  const dt = new Date(Number(k.slice(0, 4)), m - 1, d);
  if (dt.getMonth() !== m - 1) return null;
  return k;
}
// skip：不算的日子（发文自己的发布日，复审 P2-2）。今天的日期没有截止 / 起之类的词也不算，免得把落款日当「今天」。
function extractDates(text, day, maxAhead = 90, skip = '') {
  const out = [];
  const t = String(text || '');
  for (const { re, needWord } of DATE_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(t))) {
      const after = t.slice(m.index + m[0].length, m.index + m[0].length + 6);
      const before = t.slice(Math.max(0, m.index - 6), m.index);
      const startWord = /^\s*(起|开始|启动|生效|施行|实施|上线|举行|召开)/.test(after);
      const endWord = /^\s*(前|之前|以前|截止|截至|止|为止)/.test(after) || /(截止|截至|不晚于|最晚)[^\d]{0,3}$/.test(before);
      if (needWord && !startWord && !endWord) continue;
      const k = resolveYear(day, m[1], Number(m[2]), Number(m[3]));
      if (!k) continue;
      const left = daysBetween(day, k);
      if (left < 0 || left > maxAhead || (k === skip && !startWord && !endWord) || (left === 0 && !startWord && !endWord)) continue;
      out.push({ date: k, left, kind: endWord ? 'deadline' : 'start' });
    }
  }
  return out;
}
function dueLabel(x) {
  if (x.left === 0) return x.kind === 'deadline' ? '今天截止' : '今天';
  return x.kind === 'deadline' ? `还剩 ${x.left} 天` : `${x.left} 天后`;
}
function deadlines(day, history, watchWords, limit = 4) {
  const { days, snaps } = history;
  const words = (watchWords || []).filter(Boolean);
  const docs = new Map();
  // 同一篇发文连着几天都在榜上：按标题去重，留最新一天的那份（正文可能更全）。
  for (const k of [...days.slice(-30), day]) for (const p of docsOf(snaps[k])) if (!isAppoint(p)) docs.set(titleKey(p) || postKey(p), p);
  const rows = [];
  for (const p of docs.values()) {
    const body = [p.title, p.abstract, p.excerpt].filter(Boolean).join('\n');
    const found = extractDates(body, day, 90, docDay(p, ''));
    if (!found.length) continue;
    const first = found.sort((a, b) => a.left - b.left)[0];
    const me = words.some(w => body.includes(w));
    rows.push({ date: first.date, left: first.left, kind: first.kind, label: dueLabel(first), title: clean(p.title), url: p.url || '', me });
  }
  rows.sort((a, b) => a.left - b.left || (b.me - a.me));
  return rows.slice(0, limit);
}

// ---------- 榜单速览：三个榜各前 3，徽标对比上一份存档 ----------
function boards(day, history, perBoard = 3) {
  const { days, snaps } = history;
  const prevDay = days[days.length - 1] || null;
  const listOf = (snap, siteId, key) => { const s = sitesOf(snap).find(x => x.id === siteId); const l = s && (s.lists || []).find(x => x.key === key); return l ? l.posts || [] : null; };
  const out = [];
  for (const { site, list } of forumLists(snaps[day])) {
    const posts = (list.posts || []).filter(p => clean(p.title) && !isAppoint(p)).slice(0, perBoard);
    if (!posts.length) continue;
    const prev = prevDay ? listOf(snaps[prevDay], site.id, list.key) : null;
    const rows = posts.map((p, i) => {
      const k = postKey(p), rank = num(p.rank) ?? i + 1;
      const badges = [];
      if (prev) {
        const was = prev.findIndex(q => postKey(q) === k);
        if (was < 0) badges.push({ kind: 'new', text: '新' });
        else {
          const before = num(prev[was].rank) ?? was + 1;
          if (before > rank) badges.push({ kind: 'up', text: `↑${before - rank}` });
          else if (before < rank) badges.push({ kind: 'down', text: `↓${rank - before}` });
          let streak = 1;
          for (let j = days.length - 1; j >= 0; j--) { const l = listOf(snaps[days[j]], site.id, list.key); if (l && l.some(q => postKey(q) === k)) streak++; else break; }
          if (streak >= 2) badges.push({ kind: 'streak', text: `连续在榜 ${streak} 天` });
        }
      }
      return { rank, title: clean(p.title), url: p.url || '', replies: num(p.replies), views: num(p.views), badges };
    });
    out.push({ site: site.id, key: list.key, name: `${site.short || site.name || site.id}·${list.label || list.key}`, rows });
  }
  return out.length ? { compared: !!prevDay, prevDay, lists: out } : null;
}

// ---------- 第 2 期：跟帖栏目（数据来自 replies-YYYY-MM-DD.json 和模型结果 snap.frontAi） ----------
const SITE_SHORT = { xinsheng: '心声', jx: '稼先', w3: '发文' };
function titleIndex(snap) {
  const m = new Map();
  for (const site of sitesOf(snap)) for (const l of site.lists || []) for (const p of l.posts || []) { const k = postKey(p); if (k && !m.has(k)) m.set(k, { title: clean(p.title), url: p.url || '', site: site.id }); }
  return m;
}
// 今日神评：冠军 + 亚军，原话、赞数、出处（站、帖子标题、楼层）。没有跟帖数据就不出。
function shenOf(replies, idx) {
  // 先排除任免类帖子再取前 2（复审 P2-4：以前先取前 2 再滤，会少一条）。
  const top = R.topComments(replies, k => idx.get(k)?.title || '', 2, (k, post) => isAppoint({ title: idx.get(k)?.title || post.title }));
  if (!top.length) return null;
  const row = c => ({ text: c.text, likes: c.likes, floor: c.floor, sub: !!c.sub, site: c.site, siteName: SITE_SHORT[c.site] || c.site, title: c.title, url: c.url });
  return { first: row(top[0]), second: top[1] ? row(top[1]) : null };
}
// 吵架现场：模型归派 + 程序计数（按楼层、按赞加权两种口径）；只给头条帖，且模型结果要对得上今天的头条。
function fightOf(replies, ai, lead) {
  if (!lead || !ai || !ai.factions || ai.leadKey !== lead.key) return null;
  const raw = Array.isArray(ai.factions.names) ? ai.factions.names : [];
  if (!raw.length || !raw.every(x => typeof x === 'string' && R.isQuotable(x))) return null;
  const names = raw.map(clean);
  const list = R.leadListOf(replies, lead.key);
  const stored = (replies.posts?.[lead.key]?.list || []).filter(c => c && c.x).length;
  if (!list.length || list.length !== Math.min(100, stored)) return null; // 有条目被新规则滤掉：归派下标会错位，宁可不出
  const t = R.tallyFactions(list, ai.factions.pick || [], names);
  // 只有一派（或全是围观）算不上吵架，不出（复审 P2-4）。
  if (!t || t.groups.filter(g => g.id !== 0).length < 2) return null;
  const total = Number(replies.posts?.[lead.key]?.total) || list.length;
  return { read: t.total, total, skipped: Number(replies.posts?.[lead.key]?.skipped) || 0, groups: t.groups.sort((a, b) => (a.id === 0) - (b.id === 0) || b.n - a.n) };
}
// 官方说·大家说：当天讲话 / 制度发文（模型挑的原句）配上标题对得上的论坛帖里赞最高的跟帖。
function officialOf(replies, ai, snap) {
  const quotes = ai && ai.quotes || {};
  const posts = forumLists(snap).flatMap(({ site, list }) => (list.posts || []).filter(p => !isAppoint({ title: p.title, listLabel: list.label }) && R.titleSafe(p.title)).map(p => ({ ...p, site: site.id })));
  const out = [];
  for (const [key, d] of Object.entries(replies && replies.docs || {})) {
    const quote = quotes[key];
    if (!quote || isAppoint({ title: d.title }) || !R.isQuotable(quote) || !R.titleSafe(d.title)) continue;
    const post = R.matchDoc(d.title, posts);
    const rep = post && R.leadListOf(replies, postKey(post))[0];
    if (!rep) continue;
    out.push({ docTitle: clean(d.title), docUrl: d.url || '', quote, postTitle: clean(post.title), postUrl: post.url || '', site: post.site, siteName: SITE_SHORT[post.site] || post.site, reply: { text: rep.x, likes: num(rep.l) || 0, floor: rep.f || 0 } });
    if (out.length >= 2) break;
  }
  return out.length ? out : null;
}
function replyCount(replies) { return Object.values(replies && replies.posts || {}).reduce((n, p) => n + (p.list || []).reduce((m, c) => m + 1 + (c.s || []).length, 0), 0); }

// ---------- 整版 ----------
// snapshots：{ 'YYYY-MM-DD': 快照 }，含目标日及之前若干天；issueDays：存档里有看点的全部日子（升序），用来编期号。
function buildFrontPage({ day, snapshots, issueDays, watchWords = [], streak = 0, readDays, replies = null } = {}) {
  const snap = snapshots?.[day];
  if (!snap || !hasContent(snap)) return null;
  const days = Object.keys(snapshots).filter(k => k < day && hasContent(snapshots[k])).sort();
  const history = { days, snaps: snapshots };
  const issues = (issueDays || [...days, day]).filter(k => k <= day);
  const issue = issues.includes(day) ? issues.indexOf(day) + 1 : issues.length + 1;
  const words = [...new Set((watchWords || []).map(clean).filter(Boolean))];
  const lead = pickLead(snap, history);
  const nums = numbers(day, history, words);
  const due = deadlines(day, history, words);
  const board = boards(day, history);
  // 第 2 期：跟帖栏目。replies 是当天跟帖存档，ai 是当天模型结果（只认当天快照里的）。
  const ai = snap.frontAi || null;
  const rp = replies && replies.day === day ? replies : null;
  if (lead && ai && ai.leadKey === lead.key && ai.title && R.isQuotable(ai.title)) lead.aiTitle = clean(ai.title);
  const shen = rp ? shenOf(rp, titleIndex(snap)) : null;
  const fight = rp ? fightOf(rp, ai, lead) : null;
  const official = rp ? officialOf(rp, ai, snap) : null;
  // 存档里读出来的情绪结果按形状核一遍（复核 P2-5），不对就不出。
  const moodNames = R.MOODS.filter(Boolean);
  const skyOk = ai && ai.mood && typeof ai.mood.sky === 'string' && Object.values(R.SKY).some(x => ai.mood.sky === x || moodNames.some(m => ai.mood.sky === x + '，局部' + m));
  const mood = skyOk && Array.isArray(ai.mood.rows) && ai.mood.rows.every(r => !r || moodNames.includes(r.name)) && Number(ai.mood.total) > 0
    ? { ...ai.mood, total: Number(ai.mood.total), rows: ai.mood.rows.filter(r => r && typeof r === 'object').map(r => ({ ...r, name: String(r.name || ''), share: Number(r.share) || 0, n: Number(r.n) || 0 })) } : null;
  const read = new Set();
  for (const site of sitesOf(snap)) for (const l of site.lists || []) for (const p of l.posts || []) if (clean(p.excerpt)) read.add(postKey(p));
  const w = new Date(dayStart(day)).getDay();
  const page = {
    day, issue, weekday: `星期${WEEK[w]}`, dateText: `${Number(day.slice(5, 7))} 月 ${Number(day.slice(8, 10))} 日`, year: day.slice(0, 4),
    readCount: read.size, replyCount: rp ? replyCount(rp) : 0, lead, numbers: nums, deadlines: due.length ? due : null, boards: board, watchWords: words,
    shen, fight, official, mood,
    toc: { lead: lead ? 1 : 0, shen: shen ? 1 : 0, official: official ? official.length : 0, numbers: nums && nums.big ? 1 : 0, todo: due.length, mine: words },
    streak: Number(streak) || 0, readDays: readDays || null,
    prevIssue: issues.filter(k => k < day).slice(-1)[0] || null,
    nextIssue: (issueDays || []).filter(k => k > day)[0] || null,
  };
  page.minutes = readMinutes(page);
  return page;
}
// 读完分钟：按头版上要读的文字字数估，每分钟约 400 字，至少 1 分钟。
function plainLines(page) {
  const lines = [];
  if (page.lead) lines.push(`头条：${page.lead.title}（${page.lead.facts.join(' · ')}）`);
  if (page.numbers) for (const x of page.numbers.items) lines.push(x.text);
  if (page.deadlines) for (const x of page.deadlines) lines.push(`${x.date.slice(5)} ${x.label}：${x.title}${x.me ? '（与你有关）' : ''}`);
  if (page.boards) for (const b of page.boards.lists) for (const r of b.rows) lines.push(`${b.name} ${r.rank}. ${r.title}`);
  if (page.shen) lines.push(page.shen.first.text, page.shen.second?.text || '');
  if (page.official) for (const o of page.official) lines.push(o.quote, o.reply.text);
  return lines.filter(Boolean);
}
function readMinutes(page) { const chars = plainLines(page).join('').length; return Math.max(1, Math.round(chars / 400)); }
// 复制成文字：只有标题和数字，不含任何正文和跟帖原话，也不带关注词（关注词默认是本机部门名，复审 P1-4）。
// 复制文字里的标题按「标题规则」过（命中 @、回复类、工号形状的那条不复制，页面照常显示）；模型给的标题、派名按跟帖口径再检一次。
function copyText(page) {
  if (!page) return '';
  const T = t => R.titleSafe(t);
  const out = [`今日看点 第 ${page.issue} 期 · ${page.year} 年 ${page.dateText} ${page.weekday}`];
  if (page.mood) out.push(`情绪天气：${page.mood.sky}（${page.mood.rows.map(r => `${r.name}约 ${r.share}%`).join('，')}，${page.mood.total} 条跟帖）`);
  const leadTitle = page.lead && (page.lead.aiTitle && R.isQuotable(page.lead.aiTitle) ? page.lead.aiTitle : T(page.lead.title) ? page.lead.title : '');
  if (leadTitle) out.push('', `【头条】${leadTitle}`, page.lead.facts.join(' · '));
  if (page.fight && page.fight.groups.every(g => g.id === 0 || R.isQuotable(g.name))) out.push(`吵架现场：读了 ${page.fight.read} 条跟帖，${page.fight.groups.map(g => `${g.name}约 ${g.share}%`).join('，')}`);
  if (page.shen && T(page.shen.first.title)) out.push('', `【今日神评】赞 ${page.shen.first.likes} · ${page.shen.first.siteName}《${page.shen.first.title}》${page.shen.first.floor ? ` ${page.shen.first.floor} 楼` : ''}`);
  if (page.official) { out.push('', '【官方说·大家说】'); for (const o of page.official) if (T(o.docTitle) && T(o.postTitle)) out.push(`${o.docTitle} ↔ ${o.siteName}《${o.postTitle}》，最高赞跟帖赞 ${o.reply.likes}`); }
  if (page.numbers) { out.push('', '【今日数字】'); for (const x of page.numbers.items) out.push(x.plain || x.text); }
  if (page.deadlines) { out.push('', '【别错过】'); for (const x of page.deadlines) if (T(x.title)) out.push(`${x.date.slice(5)} ${x.label}  ${x.title}`); }
  if (page.boards) { out.push('', '【榜单速览】'); for (const b of page.boards.lists) { out.push(b.name); for (const r of b.rows) if (T(r.title)) out.push(`  ${r.rank}. ${r.title}${r.badges.length ? '  ' + r.badges.map(x => x.text).join(' ') : ''}`); } }
  return out.join('\n');
}
// 连续看了 N 天：从今天往回数，打开过看点的日子连成一串；非工作日没打开不算断。
function readStreak(readDays, today, workdays = [1, 2, 3, 4, 5]) {
  const set = new Set(readDays || []);
  let n = 0;
  for (let i = 0; i < 400; i++) {
    const k = dayKey(dayStart(today) - i * DAY_MS + 12 * 3600000);
    if (set.has(k)) { n++; continue; }
    if (i === 0) continue;
    if (!workdays.includes(new Date(dayStart(k)).getDay())) continue;
    break;
  }
  return n;
}

module.exports = { buildFrontPage, pickLead, numbers, extractDates, deadlines, boards, copyText, readStreak, readMinutes, hasContent, isAppoint, dayKey, daysBetween };
