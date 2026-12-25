'use strict';
// 手机助理只放开两类查资料的问题不开会话、直接答（#2994，用户 2026-12-24 定「选 A 只放开这两类」）：
//   next     「下一场会几点、在哪」
//   awaiting 「谁在等我回复」
// 这放宽了 12-05「手机查资料走会话」的约定，范围只有这两类；截止、交付、跨天归纳仍一律走会话——12-05 和 12-23 两次绿区对比，
// 「这周四前要交什么」走接口都会编造截止时间（把别的日子说成周四）。
// 答案由这里按本机快照直接拼，不问模型：时间、地点、人名照抄记录，对方要什么用原话加引号，所以没有编造的可能。
// （第一版是把材料给模型、答完再对账；审查实测「对的字段旁边多说一句错的」对账拦不全，才改成现在这样。）
// 认不准、快照不够新不够全、答案不唯一的，都返回空，照旧走会话。这里只有纯函数。
const D = require('./data');
const AC = require('./answer-context');
const RJ = require('../reply-judge');
const WA = require('./welink-account');
const { personLabel } = require('./identity');

const FRESH_MS = 30 * 60000; // 快照超过 30 分钟就不直接答、走会话（和「今天摘要」判断新不新的口径一致）
const JUST_STARTED_MS = 10 * 60000;
const MAX_ROWS = 5, QUOTE_CHARS = 60; // 手机上扫一眼看完：最多列 5 条，原话最多 60 字

const HEAD = '(?:请问|麻烦|你好|嗯|哎|帮我|帮忙|给我|看看|看一下|看下|查查|查一下|查下|告诉我|说一下|说下|我想知道){0,3}';
const TAIL = '(?:呀|啊|呢|哦|吗|了|来着|谢谢|多谢){0,2}';
const NEXT_WHAT = '(?:我|我的)?(?:今天|现在|今天的)?(?:我|我的)?(?:下一?(?:场|个)|接下来(?:的|(?:的)?一(?:场|个))|马上要开的)(?:的)?(?:会议|会)';
const NEXT_WHEN = '(?:是|在)?(?:几点(?:钟)?(?:开始|开)?|什么时候(?:开始|开)?|什么时间(?:开始|开)?|啥时候(?:开始|开)?|(?:还有|还要)多久(?:开始|开)?|多久(?:后|之后|以后)?(?:开始|开)|(?:开始)?时间(?:是(?:几点|什么时候|多少))?)';
const NEXT_WHERE = '(?:是|在)?(?:哪里|哪儿|哪个(?:会议室|房间|地方)|哪间(?:会议室|房间)|什么(?:地方|地点|会议室)|几楼|哪|会议室(?:是(?:哪个|哪间|哪里)|在哪里?)?|地点(?:是|在)?(?:哪里?|哪儿|什么)?)(?:开始|开)?';
const NEXT_TOPIC = '(?:是)?(?:什么会|什么主题|主题(?:是)?什么|叫什么)';
const NEXT_ASK = `(?:${NEXT_WHEN}|${NEXT_WHERE}|${NEXT_TOPIC})`;
const NEXT_RE = new RegExp(`^${HEAD}${NEXT_WHAT}(?:的)?${NEXT_ASK}(?:(?:和|跟|以及)?${NEXT_ASK}){0,2}${TAIL}$`);
const ME = '(?:我)', REPLY = '(?:回复|回消息|回信息|回信|回话|回)';
// 「今天谁在等我」「还有谁在等我」不收：前一句限定了日期，后一句多半接着上一问说的。
const AWAIT_RE = new RegExp(`^${HEAD}(?:现在|目前|当前)?(?:${[
  `(?:都)?(?:有)?(?:谁|哪些人|哪几个人|哪些同事|什么人|几个人|多少人)(?:现在|目前|都|正)?(?:在)?(?:等|等着)(?:着)?${ME}(?:的)?${REPLY}(?:的)?(?:消息)?`,
  `(?:有没有|有)(?:人|同事|谁)(?:现在|目前|正)?(?:在)?等(?:着)?${ME}(?:的)?${REPLY}(?:的)?(?:消息)?`,
  `(?:在)?等(?:着)?${ME}(?:的)?${REPLY}的(?:人)?(?:都)?(?:有谁|有哪些人?|是谁|有哪几个)`,
  `${ME}(?:现在|目前)?(?:还)?(?:有)?(?:哪些|谁的|哪些人的)(?:消息|信息)(?:还)?(?:没有|没)(?:回复|回)`,
  `(?:谁的|哪些人的|哪些)(?:消息|信息)${ME}(?:还)?(?:没有|没)(?:回复|回)`,
  `${ME}(?:现在)?(?:还)?(?:该回|要回|需要回复?|得回)(?:谁|哪些人)(?:的)?(?:消息|回复)?`,
  // 光说「我还欠谁」问的是承诺，要带「回复」才算这一类
  `${ME}(?:现在)?(?:还)?欠(?:谁|哪些人)(?:的)?(?:一个|个)?(?:消息|回复)`,
].join('|')})${TAIL}$`);
const plain = q => String(q || '').normalize('NFKC').replace(/[\s,，。.！!？?、~～…:：;；"“”'‘’「」]/g, '');
/** 这一问是不是放开的两类之一：整句匹配，认不准就返回空串（走会话）。 */
function kindOf(question) {
  const q = plain(question);
  if (!q || q.length > 40) return '';
  return NEXT_RE.test(q) ? 'next' : AWAIT_RE.test(q) ? 'awaiting' : '';
}

const no = why => ({ text: '', why });
const span = ms => { const m = Math.max(1, Math.floor(ms / 60000)), h = Math.floor(m / 60); return h < 1 ? `${m} 分钟` : h < 48 ? `${h} 小时` : `${Math.floor(h / 24)} 天`; };

// 不是今天的一律写出是哪天；今天的不写。
const dayWord = (at, now) => { const day = D.dayKey(at); return day === D.dayKey(now) ? '' : day === D.shiftDate(D.dayKey(now), -1) ? '昨天 ' : `${Number(day.slice(5, 7))} 月 ${Number(day.slice(8))} 日 `; };

function nextAnswer(snapshot, now) {
  if (snapshot.meetingCoverage?.status !== 'complete' || snapshot.calendarCoverage?.status !== 'complete') return no('meetings-incomplete');
  if (D.unresolvedMeetings(snapshot).length) return no('meeting-time-unknown'); // 有时间没认出来的会：可能正是下一场
  const all = D.mergeMeetings(D.todaysMeetings(snapshot, D.dayKey(now), { withCancelled: true })), cancelled = m => m.cancelled || D.isCancelledMeeting(m) || D.cancelledByTitle(m.subject);
  const rows = all.filter(m => Number.isFinite(m.start) && !m.allDay && !cancelled(m));
  if (rows.some(m => m.start <= now && now - m.start <= JUST_STARTED_MS)) return no('just-started'); // 刚开始的那场也可能是在问的
  const ahead = rows.filter(m => m.start > now).sort((a, b) => a.start - b.start), first = ahead[0];
  if (!first) return no('none-left-today'); // 下一场在明天以后：要再查
  if (ahead.filter(m => m.start - first.start < 60000).length > 1) return no('same-time');
  // 会议和日历一边说取消、一边没取消（两边地点、结束时间写得不一样时不会合并成一条，这里也要认出来）
  if (first.hasCancelledCopy || all.some(m => cancelled(m) && D.meetingKey(m.subject) === D.meetingKey(first.subject) && Math.abs(m.start - first.start) < 60000)) return no('cancel-conflict');
  if ((first.sources || [first.sourceId]).every(id => /^cal:/.test(String(id)))) return no('calendar-only'); // 只在日历里有：可能是私人日程，不一定是会
  const subject = D.short(first.subject, 120), location = D.short(first.location, 120);
  if (!subject || !location || !first.sourceId) return no('missing-field');
  const minutes = Math.max(1, Math.ceil((first.start - now) / 60000)), h = Math.floor(minutes / 60), m = minutes % 60;
  const wait = [h ? `${h} 小时` : '', m || !h ? `${m} 分钟` : ''].filter(Boolean).join(' ');
  return { text: `按 ${D.clock(snapshot.at)} 的会议记录，下一场会是今天 ${D.clock(first.start)}${Number.isFinite(first.end) ? '–' + (D.dayKey(first.end) === D.dayKey(now) ? '' : dayWord(first.end, now)) + D.clock(first.end) : ''} 的「${subject}」，地点：${location}，${wait}后开始 [${first.sourceId}]`,
    coverage: { ok: true, line: `会议和日历 · 截至 ${D.clock(snapshot.at)}`, details: [`来自 Hub 后台快照，采集于 ${D.displayTime(snapshot.at)}；今天的会议和日历都取全了。`] } };
}

// 消息这一轮有没有取全、是不是真的刚取的：限流或查询失败时快照会沿用旧消息，但采集时间照样是新的，不能当最新的答。
// 后台按「会话顺序变了」重取有新消息的会话，没重取的就是没有新消息；只有置顶会话来了消息顺序也不变，靠每 30 分钟单独核一次。
// 所以「截至几点」要算上最久没核的置顶会话，太久就不答。
const PIN_STALE_MS = 45 * 60000;
function asOf(snapshot) {
  const pinned = new Set((snapshot.conversations || []).slice(0, Number(snapshot.scope.pinnedHead) || 0).map(c => c.id));
  return Math.min(snapshot.at, ...(snapshot.scope.conversations || []).filter(c => pinned.has(c.id) && c.dataSource === 'cache').map(c => Number(c.capturedAt) || 0));
}
// 只认写得最明白的「不用回复」；「不用回退」「要不要回复」不算。
const NO_REPLY_RE = /(?:(?<!用)不用|无需|(?<!必)不必|(?<!需)不需要|(?<!要)不要)再?(?:回复|回我|回了|回(?=$|[\s，。,！!；;、哈啊了]))/;
const FYI_RE = /仅供|仅知会|知悉/;
const mentions = m => { const ids = m.mentionEvidence?.atAccountList; return Array.isArray(ids) && ids.length ? new Set(ids).size : (String(m.text || '').match(/(?<![A-Za-z0-9._-])@[^\s@，,：:]+/g) || []).length; };
const SCOPE_GAPS = ['partial', 'neverFetched', 'limited', 'priorityPending', 'retrying', 'rateLimited', 'loginLost', 'cached', 'stale', 'timedOut', 'identityMissing', 'directoryInvalid', 'directoryFallback', 'groupsOff'];
function awaitingAnswer(snapshot, now, settings, done) {
  const scope = snapshot.scope;
  if (settings?.collectGroups === false) return no('messages-groupsOff'); // 刚关掉收集群聊：快照里还没记下来
  if (!scope || (snapshot.errors || []).some(e => /^(?:消息|最近会话|WeLink)/.test(String(e?.label ?? e)))) return no('messages-incomplete');
  const gap = SCOPE_GAPS.find(k => scope[k]);
  if (gap) return no('messages-' + gap);
  if ((scope.conversations || []).some(c => c.unknownTime)) return no('message-time-unknown');
  const at = asOf(snapshot);
  if (now - at > PIN_STALE_MS) return no('pinned-stale');
  const strong = [], weak = [];
  for (const m of D.awaiting(snapshot, settings, { now })) {
    if (m.level === 'settled' || done.has(m.sourceId)) continue; // 点过「处理了」的不再列
    const list = D.convRows(snapshot, settings, m.conv), i = list.findIndex(x => x.sourceId === m.sourceId);
    const later = i >= 0 ? list.slice(i + 1) : [], spoke = m.group && D.repliedAfter(list, m); // 引用回复了别人的那条不算
    const text = String(m.text || ''), promised = m.judge === 'promised';
    const noNeed = NO_REPLY_RE.test(text) || (FYI_RE.test(text) && !RJ.asks({ kind: 'text', text })) || later.some(x => !x.mine && x.account === m.account && NO_REPLY_RE.test(String(x.text || '')));
    const many = m.group && (m.atAllSmallGroup || mentions(m) > 1); // @所有人，或同时点了几个人：不一定是等我
    // 我说过「稍后回你」、对方应了「好的」：引用对方原来问的那句，不引那句「好的」
    const mineAt = promised ? list.slice(0, i).findLastIndex(x => x.mine) : -1, asked = mineAt > 0 ? list.slice(0, mineAt).findLast(x => !x.mine) : null;
    const row = { ...m, spoke, promised, shown: asked || m };
    (m.level === 'strong' && !spoke && !noNeed && !many && (promised || AC.looksLike(m.text) !== '像是已了结') ? strong : weak).push(row);
  }
  // 一个都没有：说「没人等你」万一错了代价大，交给能现查的会话。
  if (!strong.length && !weak.length) return no('none-waiting');
  // 明确在等的按等得最久排前面，占满 5 条就不列拿不准的；没列出的都写明还有几条。
  const shownStrong = [...strong].sort((a, b) => a.shown.at - b.shown.at).slice(0, MAX_ROWS), shownWeak = [...weak].sort((a, b) => b.shown.at - a.shown.at).slice(0, MAX_ROWS - shownStrong.length), shown = [...shownStrong, ...shownWeak];
  if (shown.some(m => !m.sourceId || !Number.isFinite(m.at))) return no('missing-field');
  // 工号不显示；群里只认得出工号、认不出名字的，走会话去查。
  const plainName = s => { const n = String(s || '').replace(/\s+[A-Za-z]{0,3}\d{5,}$/, '').trim(); return /^[A-Za-z]{0,3}\d{5,}$/.test(n) ? '' : n; };
  const name = m => plainName(personLabel(m)) || (m.group ? '' : plainName(m.convName));
  if (shown.some(m => !name(m))) return no('name-unknown');
  // 原话里的「今天」「明天」是按发送那天说的，所以不是今天发的一律写明哪天发的。
  const said = m => D.short(D.replaceUmMedia(String(m.text || '').replace(/\/:um_begin\{[^{}]{0,4096}\}\/:um_end/g, x => (/\|(?:Img|Image|Picture)\|/i.test(x) ? '[图片]' : /\|File\|/i.test(x) ? '[文件]' : x))), 1e6);
  const quote = m => { const t = said(m); return !t ? '（不是文字消息）' : [...t].length > QUOTE_CHARS ? `「${[...t].slice(0, QUOTE_CHARS).join('')}…」（原话较长，已截断）` : `「${t}」`; };
  const row = (m, i) => `${i + 1}. ${name(m)}（${m.group ? `群「${D.short(m.convName, 30)}」` : '私聊'}，${dayWord(m.shown.at, now)}${D.clock(m.shown.at)} 发，已等 ${span(now - m.shown.at)}${m.promised ? '，你说过稍后回' : m.atAllSmallGroup ? '，@所有人' : m.spoke ? '，你之后在群里说过话' : ''}）：${quote(m.shown)}${m.shown.quoteText ? `（回的是「${D.short(m.shown.quoteText, 40)}」）` : ''} [${m.sourceId}]`;
  // 同一个人的工号有几种写法（带不带字母、前导 0）
  const people = strong.filter((m, i) => !strong.slice(0, i).some(x => (m.account && x.account ? WA.same(m.account, x.account) : name(m) === name(x)))).length;
  const asof = `按 ${dayWord(at, now)}${D.clock(at)} 的消息`;
  const lines = strong.length ? [`${asof}，有 ${people} 个人在等你回复${people > 1 ? `，等得最久的是${name(shownStrong[0])}` : ''}：`, ...shownStrong.map(row)] : [`${asof}，没有明确在等你回复的。`];
  if (strong.length > shownStrong.length) lines.push(`还有 ${strong.length - shownStrong.length} 条在等你回复，没有列出。`);
  if (weak.length) lines.push(`${strong.length ? '另外' : ''}拿不准要不要回的有 ${weak.length} 条${!shownWeak.length ? '，没有列出。' : weak.length > shownWeak.length ? `，列最近 ${shownWeak.length} 条，还有 ${weak.length - shownWeak.length} 条没有列出：` : '：'}`, ...shownWeak.map(row));
  return { text: lines.join('\n'), coverage: { ok: true, line: `WeLink 消息 · 截至 ${D.clock(at)}`, details: [`来自 Hub 后台快照，截至 ${D.displayTime(at)}；覆盖最近 ${(snapshot.conversations || []).length} 个会话。`] } };
}

/** 直接答这一问。返回 { text, coverage }；答不了时 text 为空，why 是原因类别（只有类别，可以写日志），走会话。 */
function answer(kind, snapshot, { now = Date.now(), settings = {}, owner = null, done = new Set() } = {}) {
  if (!snapshot?.login?.ok) return no('no-snapshot');
  if (!owner || snapshot.login.uid !== owner) return no('other-account'); // 换过账号：快照还是上一个人的
  if (!Number.isFinite(snapshot.at) || now - snapshot.at > FRESH_MS || snapshot.at - now > 60000 || D.dayKey(snapshot.at) !== D.dayKey(now)) return no('stale');
  return kind === 'next' ? nextAnswer(snapshot, now) : kind === 'awaiting' ? awaitingAnswer(snapshot, now, settings, done) : no('unknown-kind');
}

/** 手机上看的正文：去掉回答里的出处编号（编号里带对方账号，手机上也点不开）；电脑上照样留着，能点开看出处。 */
const forPhone = text => String(text).replace(/ ?\[(?:msg|mtg|meeting|cal):[^\]\s]+\]/g, '');

module.exports = { kindOf, answer, forPhone, FRESH_MS };
