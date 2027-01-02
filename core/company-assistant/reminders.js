'use strict';
// 助理的 6 条主动提醒（2026-10-16 定：6 条都要）。这里只算「现在该发哪些」，发不发、发几条由服务按限流决定：
//   会前准备卡（开会前 N 分钟）、等你回复太久、答应的事快到期（前一天傍晚、当天上午）、会议排太满、下班前小结、关注词。
//   「等你回复太久」只提醒规则或 AI 判成「该回」的；「可能要回」不单条提醒（2026-12-11）。
// 每条提醒的 id 固定（同一件事只提醒一次）；每小时最多几条（默认 3），超出的下一轮再算、顺延发出。
const D = require('./data');
const ML = require('./meeting-link');

const PRIORITY = { reminder: -1, digest: 0, 'meeting-prep': 0, overbooked: 1, 'commitment-due': 2, 'awaiting-reply': 3, keyword: 4, 'day-summary': 5, brief: 0 };
const minutesOf = hhmm => { const [h, m] = String(hhmm || '').split(':').map(Number); return (Number(h) || 0) * 60 + (Number(m) || 0); };
const nowMinutes = now => { const d = D.dateParts(now); return d ? d.hour * 60 + d.minute : NaN; };
const isWorkday = (now, settings) => (settings.workdays || [1, 2, 3, 4, 5]).includes(new Date(D.dayKey(now) + 'T00:00:00Z').getUTCDay());

// 会议排太满：有重叠，或首尾相接（间隔不超过 15 分钟）连着开满 3 小时。
function overbooked(list, { blockHours = 3, gapMinutes = 15 } = {}) {
  const ms = list.filter(m => !m.allDay && !D.eventTimeUnknown(m) && Number.isFinite(m.start) && Number.isFinite(m.end) && m.end > m.start).sort((a, b) => a.start - b.start);
  const overlaps = [];
  let block = null, longest = null;
  for (let i = 0; i < ms.length; i += 1) {
    const m = ms[i];
    if (i > 0 && m.start < ms[i - 1].end) overlaps.push([ms[i - 1], m]);
    if (block && m.start - block.end <= gapMinutes * 60000) { block.end = Math.max(block.end, m.end); block.items.push(m); }
    else block = { start: m.start, end: m.end, items: [m] };
    if (!longest || block.end - block.start > longest.end - longest.start) longest = { ...block, items: [...block.items] };
  }
  const long = longest && longest.end - longest.start >= blockHours * 3600000 && longest.items.length > 1 ? longest : null;
  return overlaps.length || long ? { overlaps, long } : null;
}

function dueNotices({ snapshot, settings, now, commitments = [], sessionId = null, done = new Set(), replyStats = null }) {
  if (!snapshot || !isWorkday(now, settings)) return [];
  const day = D.dayKey(now), minute = nowMinutes(now), out = [];
  const add = n => out.push({ sessionId, at: now, ...n });
  // D5（2026-12-10）：按合并后的会议算（同一场会的重复记录不再各出一张会前卡、不再误触发「排太满」），整组取消的会不算。
  // 合并前带上取消件：一路已取消、另一路还没同步的同一场会，合并后整组取消就不再提醒；组内还有没取消的照常提醒。
  // 「收集会议」关掉后（2026-12-11）当天旧快照里的会也不再出会前卡、不算排太满。
  const meetings = settings.collectMeetings === false ? [] : D.mergeMeetings(D.todaysMeetings(snapshot, day, { withCancelled: true })).filter(m => !m.cancelled);
  // 1. 会前准备卡
  const prepMs = (Number(settings.prepMinutes) || 15) * 60000;
  for (const m of meetings) {
    if (m.allDay || D.eventTimeUnknown(m)) continue;
    const left = m.start - now;
    if (left > 0 && left <= prepMs) {
      // 有 HiMeeting 入会链接就附上（按公司域名校验过），卡片上出「立即入会」；会议号只显示。
      const join = ML.joinFor(m, ML.companyDomain(settings));
      add({ id: `prep:${m.occurrenceId || m.sourceId}:${day}`, kind: 'meeting-prep', title: `${Math.max(1, Math.round(left / 60000))} 分钟后开会：${D.short(m.subject, 40)}`,
        text: [`${D.clock(m.start)}${m.end ? '–' + D.clock(m.end) : ''} ${m.subject}`, m.location ? '地点：' + m.location : '', m.attendees ? `参会 ${m.attendees} 人${m.hasFiles ? '，会议附了材料' : ''}` : '',
          join.meetingNo ? '会议号：' + ML.showMeetingNo(join.meetingNo) : '', join.joinUrl ? '点「立即入会」直接用 WeLink 进会。' : '',
          '在助理页点「下午会前准备」，助理会把相关消息、邮件和材料整理成要点。'].filter(Boolean).join('\n'),
        // start/end：开会的绝对时间，界面按它现算「N 分钟后」；会开完的由 status() 滤掉（title 里的分钟数只是生成那一刻的）。
        detail: { source: m.sourceId, subject: m.subject, start: m.start, ...(Number.isFinite(m.end) ? { end: m.end } : {}), ...join } });
    }
  }
  // 2. 会议排太满（简报时间之后、最后一场会结束前）
  const busy = overbooked(meetings);
  if (busy && minute >= minutesOf(settings.briefTime || '08:20') && meetings.some(m => (m.end || m.start) > now)) {
    const parts = [];
    if (busy.long) parts.push(`${D.clock(busy.long.start)}–${D.clock(busy.long.end)} 有 ${busy.long.items.length} 条会议/日程记录、覆盖 ${(Math.round((busy.long.end - busy.long.start) / 360000) / 10)} 小时`);
    for (const [a, b] of busy.overlaps.slice(0, 3)) parts.push(`「${D.short(a.subject, 16)}」和「${D.short(b.subject, 16)}」时间重叠`);
    add({ id: `overbooked:${day}`, kind: 'overbooked', title: '今天的会议/日程记录有重叠或连续安排', text: parts.join('\n') + '\n请先核对：不同来源可能记录了同一场会；确认是不同会议后再调整安排。' });
  }
  // 3. 答应的事快到期：前一天 17:00 后提醒一次，当天 09:00 后再提醒一次
  const tomorrow = D.dayKey(now + 86400000);
  for (const c of commitments) {
    if (!c || !c.due || c.done || done.has(c.source)) continue;
    if (c.due === tomorrow && minute >= 17 * 60) add({ id: `commit:${c.source}:${c.due}:eve`, kind: 'commitment-due', title: '明天到期：' + D.short(c.text, 40), text: c.text + (c.sourceLabel ? '\n出处：' + c.sourceLabel : '') });
    if (c.due === day && minute >= 9 * 60) add({ id: `commit:${c.source}:${c.due}:day`, kind: 'commitment-due', title: '今天到期：' + D.short(c.text, 40), text: c.text + (c.sourceLabel ? '\n出处：' + c.sourceLabel : '') });
  }
  // 4. 等你回复太久（上班时间里才提醒）
  const waitMs = (Number(settings.waitHours) || 4) * 3600000;
  if (!(Number(settings.digestHours) > 0) && minute >= 9 * 60 && minute < 20 * 60) {
    const selfIds = D.snapshotSelfIds(snapshot, settings);
    for (const m of D.awaiting(snapshot, settings, { now })) {
      // 群里 @我 之后我已经在群里接过话：今天栏照样列着待核对，不再弹提醒（R66）。
      if (m.group && D.repliedAfter(D.markSelf((snapshot.messages || {})[m.conv] || [], selfIds), m)) continue;
      // 2026-12-11 少打扰：只有「该回」（对方在问、在托我）才单条提醒；「可能要回」的陈述只列在助理页和定时汇总里，不再弹
      // （真实记录回放：改前弹出的条目里一半以上是陈述和收尾话）。
      if (m.level !== 'strong' || done.has(m.sourceId) || !Number.isFinite(m.since) || now - m.since < waitMs) continue;
      // 我说过稍后回、对方应了「好的」、我一直没再说话：换一句说法，提醒的是我自己的承诺
      const promised = !m.group && m.judge === 'promised' && !m.aiVerdict;
      add({ id: `await:${m.conv}:${m.key}`, kind: 'awaiting-reply', title: promised ? `你说过稍后回复 ${D.short(m.sender, 12)}，已过 ${Math.round((now - m.since) / 3600000)} 小时` : `${D.short(m.sender, 12)} ${m.needsReplyReview ? '@你的消息已过' : '等你回复'} ${Math.round((now - m.since) / 3600000)} 小时`,
        text: `${m.group ? '群「' + m.convName + '」' : '私聊'} ${D.clock(m.since)}：${D.short(m.text, 120)}${promised ? '\n你之前说过稍后给答复，之后还没在这个会话里再说话。' : ''}${m.aiReason ? '\nAI：' + m.aiReason : m.needsReplyReview ? '\n回复关联不明确，请核对是否已处理。' : ''}`, detail: { source: m.sourceId, conv: m.conv, group: !!m.group } });
    }
  }
  // 5. 关注词：别人新说的话里出现关注词（keywordSince 之前的旧消息不算）
  const words = (settings.keywords || []).map(w => String(w).trim()).filter(Boolean);
  if (words.length) {
    const since = Number(settings.keywordSince) || 0;
    // #920：按当前本人账号重认（后加的额外工号发的也算我），我自己说的话不弹关注词提醒。
    for (const id of Object.keys(snapshot.messages || {})) for (const m of D.convRows(snapshot, settings, id)) {
      if (m.mine || !m.at || m.at <= since) continue;
      const hit = words.find(w => m.text.includes(w));
      if (hit) add({ id: `kw:${m.conv}:${m.key}`, kind: 'keyword', title: `关注词「${D.short(hit, 10)}」：${D.short(m.sender, 10)}${m.group ? ' 在 ' + D.short(m.convName, 12) : ''}`, text: D.short(m.text, 200), detail: { source: m.sourceId } });
    }
  }
  // 6. 下班前小结
  if (minute >= minutesOf(settings.summaryTime || '18:00')) {
    const open = D.awaiting(snapshot, settings, { now }).filter(m => m.level !== 'settled' && !done.has(m.sourceId));
    const waiting = open.filter(m => m.level === 'strong').length, maybe = open.length - waiting;
    const dueTomorrow = commitments.filter(c => c && !c.done && !done.has(c.source) && c.due === tomorrow).length;
    const ended = meetings.filter(m => Number.isFinite(m.end) && m.end <= now).length;
    add({ id: `summary:${day}`, kind: 'day-summary', title: '下班前小结',
      text: [`已获取今天 ${meetings.length} 条会议/日程记录，其中 ${ended} 条已到计划结束时间；不同来源可能对应同一场会。`, waiting ? `还有 ${waiting} 条私聊待回或@你待核对${maybe ? `，另有 ${maybe} 条可能要回` : ''}。` : maybe ? `没有明确在等你回复的消息，不过有 ${maybe} 条可能要回。` : '已获取范围内没有私聊待回或@你待核对。', dueTomorrow ? `明天到期 ${dueTomorrow} 件答应过的事。` : '',
        // 提醒准不准的事后统计（2026-12-11）：近 7 天确实提醒过才说这一句
        replyStats && replyStats.pushed ? `近 ${replyStats.days} 天提醒你回复 ${replyStats.pushed} 条，其中 ${replyStats.replied} 条你随后回了。` : '',
        '想要详细版就在助理页问「今天做了什么、明天要准备什么」。'].filter(Boolean).join('\n') });
  }
  return out.sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind]);
}

// 每小时最多 max 条：sentAt 是已发提醒的时间。返回这一轮还能发几条。
function quota(sentAt, now, max = 3) { return Math.max(0, max - sentAt.filter(t => now - t < 3600000).length); }

module.exports = { dueNotices, overbooked, quota, minutesOf, isWorkday };
