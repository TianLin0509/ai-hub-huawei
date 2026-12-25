'use strict';
// 团队事项黑板（轻量版，2026-12-22）：把一个团队的「待你处理 · 执行 · 交付 · 已定」汇总成一份只读模型，
// 由进展条（renderer/progress-view.js + renderer/team-board-view.js）画出来。纯函数，不碰文件系统和 IPC。
//
// 数据来源按可靠程度分三级，取不到就不显示，不猜：
//   ① 组队服务的结构化记录：成员 --deliver 交卷、成员发给负责人的请示、负责人进展卡上的「等你拍板」、用户拍板记成的共识；
//   ② 回合首行 📌 结论（opts.pinLines，默认关）；
//   ③ 状态行与「🔔 待处理」条目（opts.statusLines，默认关）。
// ②③ 要等公司模型守格式的命中率统计达标才打开，所以默认只用 ①。
// 没有团队的会话返回 null：界面不画任何东西，调用方也不需要为它注册任何监听。

const RECENT_MS = 24 * 3600 * 1000;
const MAX_DELIVERED = 8;
const MAX_DECIDED = 20;
// 与 main/team/tree.js、renderer/team-ui.js 同口径：这些原因离队的已不在这棵树上；交付后离队休眠（delivered）的仍算本队。
const LEFT_REASONS = new Set(['detached', 'moved', 'deleted', 'lead-deleted']);

// 交付摘要里带的路径单独给「打开」按钮，标题里去掉（连同「见」「：」这类引导词）。
const withoutPath = (brief, p) => (p ? String(brief || '').split(p).join('').replace(/[，,；;：:\s]*(?:见|详见|位于|路径|在)?[：:\s]*$/, '').trim() : String(brief || ''));
const clip = (text, n) => { const chars = [...String(text || '').replace(/\s+/g, ' ').trim()]; return chars.length > n ? chars.slice(0, n).join('') + '…' : chars.join(''); };
const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);

// ---- ②③ 格式解析（默认不启用；与守格式命中率离线统计同一口径） ----
const PIN = '\u{1F4CC}';
const LEAD_MARK = /^\s*(?:#{1,6}[ \t]+)?(?:[*_]{1,3}(?=\S))?/;
function stripCode(text) { return String(text || '').replace(/```[\s\S]*?```/g, ''); }
// 首行 📌 后的那句结论（去掉加粗符号）；首行不是 📌 返回 ''。
function pinLine(text) {
  const t = String(text || '');
  if (!t.slice(0, 400).replace(LEAD_MARK, '').startsWith(PIN)) return '';
  const first = t.replace(/^\s+/, '').split(/\r?\n/)[0];
  return clip(first.replace(LEAD_MARK, '').slice(PIN.length).replace(/\*\*|__/g, ''), 80);
}
const STATUS_RE = /^(?:状态(?:行|自报)?[:：]\s*)?✅\s*已交付\s*(\d+)\s*[·•・]\s*⏳\s*执行中\s*(\d+)\s*[·•・]\s*🔔\s*待处理\s*(\d+)\s*$/;
const CLEARED_RE = /^(?:状态(?:行|自报)?[:：]\s*)?(?:✅\s*)?已全部结清\s*$/;
function parseStatus(text) {
  for (const raw of stripCode(text).split(/\r?\n/)) {
    const line = raw.trim().replace(/^\*\*|\*\*$/g, '');
    const m = STATUS_RE.exec(line);
    if (m) return { delivered: +m[1], running: +m[2], pending: +m[3] };
    if (CLEARED_RE.test(line)) return { delivered: 0, running: 0, pending: 0, cleared: true };
  }
  return null;
}
// 「🔔 待处理」小标题下：「- 标题：说明」，其下缩进的「- A …」为选项（A–H），含「推荐」的为推荐项。没有这一块返回 null。
function parsePending(text) {
  const lines = stripCode(text).split(/\r?\n/);
  const start = lines.findIndex(l => /^\s*(?:\*\*)?\s*🔔\s*待处理\s*(?:\*\*)?\s*$/.test(l));
  if (start < 0) return null;
  const items = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*(?:\*\*)?\s*(?:✅|⏳|🔔|📌)/.test(l) || /^\s*\[\[hub:/.test(l)) break;
    if (!l.trim()) continue;
    const option = /^\s{2,}[-*]\s+([A-H])[\s.、:：)]\s*(.+)$/.exec(l);
    const item = /^[-*]\s+(.+?)[:：]\s*(.*)$/.exec(l);
    if (option && items.length) items[items.length - 1].options.push({ key: option[1], text: clip(option[2].replace(/[（(]\s*推荐\s*[)）]/, ''), 200), recommended: /推荐/.test(option[2]) });
    else if (item && !/^\s/.test(l)) items.push({ title: clip(item[1], 120), note: clip(item[2], 300), options: [] });
    else break;
  }
  return items;
}

// ---- 团队定位 ----
const isLeft = m => !!m && m.status === 'dismissed' && LEFT_REASONS.has(m.dismissReason);
const isActive = m => !!m && m.status !== 'dismissed' && m.status !== 'rejected';
// sid 在哪个团队：负责人优先（中层既是负责人又是成员时，看自己带的队）。
function locate(sid, teams) {
  if (!sid) return null;
  const list = Array.isArray(teams) ? teams : [];
  const led = list.find(t => t && t.leadSid === sid);
  // 负责人：队里还有没离开这棵树的成员（含交卷离队休眠的）才算；成员全挪走的旧队不再认它当负责人。
  if (led && (led.members || []).some(x => x && !isLeft(x))) return { role: 'lead', team: led };
  // 成员：在队的记录优先于已离队（交卷休眠）的记录。
  let fallback = null;
  for (const t of list) {
    for (const m of (t && t.members || [])) {
      if (m.sid !== sid || isLeft(m)) continue;
      if (isActive(m)) return { role: 'member', team: t, member: m };
      fallback = fallback || { role: 'member', team: t, member: m };
    }
  }
  return fallback;
}

// ---- 汇总 ----
// input: { sid, teams: 主进程 publicView 数组, cards: Map|object sessionId→进展卡快照, now,
//          lastActivityOf(sid)→ms, busyOf(sid)→true 在跑或有待办 / false 已完结 / undefined 不知道, titleOf(sid)→string, answers: Map sid→最近一轮回答（只在 ②③ 打开时用）, opts: { pinLines, statusLines } }
function buildBoard(input = {}) {
  const { sid, teams, now = Date.now(), opts = {} } = input;
  const where = locate(sid, teams);
  if (!where) return null;
  const { team } = where;
  const cardOf = id => (input.cards instanceof Map ? input.cards.get(id) : input.cards && input.cards[id]) || null;
  const answerOf = id => (input.answers instanceof Map ? input.answers.get(id) : input.answers && input.answers[id]) || '';
  const activityOf = id => num(typeof input.lastActivityOf === 'function' ? input.lastActivityOf(id) : 0);
  const titleOf = id => (typeof input.titleOf === 'function' ? input.titleOf(id) : '') || '';
  const members = (team.members || []).filter(m => m && m.memberId && m.sid);
  const byId = new Map(members.map(m => [m.memberId, m]));
  // 撤回、退回、提交失败的消息不算数（交付、请示都以对方真收到的为准）。
  const DEAD = new Set(['cancelled', 'returned', 'failed']);
  const messages = (team.messages || []).filter(x => x && !DEAD.has(x.state));
  const closedAt = num(team.boardClosedAt);
  const since = Math.max(now - RECENT_MS, closedAt);

  // 还没送进对方会话、正在等重试的消息：{ at 下次重试时刻 }。
  const heldOf = x => (x && x.state === 'queued' && num(x.retryAt) > now ? { at: num(x.retryAt) } : null);

  // 交付：成员 --deliver 的消息（成员离队后仍在，直到负责人「收尾本轮」或超过 24 小时）。
  const delivered = messages
    .filter(x => x.deliver && x.from !== 'lead' && x.from !== 'hub' && num(x.at) > since)
    .sort((a, b) => num(b.at) - num(a.at)).slice(0, MAX_DELIVERED)
    .map(x => ({ id: x.id, memberId: x.from, title: clip(withoutPath(x.brief, x.path) || '交付', 60), path: x.path || x.bodyPath || '', at: num(x.at), ...(heldOf(x) ? { held: { ...heldOf(x), to: 'lead' } } : {}) }));

  // 共识：用户拍板时记下的（不猜自由文本）。
  const decided = (Array.isArray(team.consensus) ? team.consensus : [])
    .filter(c => c && c.title).slice(-MAX_DECIDED).reverse()
    .map(c => ({ title: clip(c.title, 2000), choice: clip(c.choice, 2000), at: num(c.at), recent: num(c.at) > since }));

  // 执行：每个在队成员一行。一句话优先级：进展卡 > 成员最近一次发给负责人的话（结构化）> ②📌（默认关）> 只报最近活动时间。
  // 先后按团队消息序号 seq（单调递增）比，没有序号才看时间：同一毫秒里的两条也分得清。
  const order = x => (Number.isFinite(Number(x && x.seq)) && Number(x.seq) > 0 ? [Number(x.seq), num(x.at)] : [0, num(x.at)]);
  const later = (a, b) => { const [sa, ta] = order(a), [sb, tb] = order(b); return sa && sb ? sa > sb : ta > tb; };
  // 成员之间互发时抄给负责人的副本（copy）不算成员对负责人说的话。
  const lastTo = (from, to) => messages.filter(x => x.from === from && x.to === to && !x.passive && !x.copy).reduce((a, b) => (!a || later(b, a) ? b : a), null);
  const rows = members.filter(isActive).map(m => {
    const card = cardOf(m.sid);
    const toLead = lastTo(m.memberId, 'lead');
    const fromLead = lastTo('lead', m.memberId);
    // 只认成员显式 --wake 的请示（ask），不认按关键词自动判紧急的；超过 24 小时或收尾后不再算等。
    const waiting = !!(toLead && toLead.ask && !toLead.deliver && num(toLead.at) > since && (!fromLead || later(toLead, fromLead)));
    const cardLine = card && card.plain && card.plain.line;
    const pin = opts.pinLines ? pinLine(answerOf(m.sid)) : '';
    let line = '', state = 'ok', at = 0, source = '';
    if (waiting) { line = clip(toLead.brief || '有事请示负责人', 60); state = 'wait-lead'; at = num(toLead.at); source = 'message'; }
    else if (toLead && toLead.deliver && (!fromLead || later(toLead, fromLead)) && num(toLead.at) > since) { line = clip(withoutPath(toLead.brief, toLead.path) || '已交卷', 60); state = 'delivered'; at = num(toLead.at); source = 'message'; }
    else if (cardLine) { line = clip(cardLine, 60); at = num(card.mtimeMs); source = 'card'; state = card.plain.status === '卡住' ? 'stuck' : card.plain.status === '有风险' ? 'risk' : 'ok'; }
    else if (toLead && toLead.brief && num(toLead.at) > since) { line = clip(toLead.brief, 60); at = num(toLead.at); source = 'message'; }
    else if (pin) { line = pin; at = activityOf(m.sid); source = 'pin'; }
    else { state = 'unknown'; at = activityOf(m.sid); source = 'none'; }
    const out = heldOf(toLead), down = heldOf(fromLead);
    const held = out ? { ...out, to: 'lead' } : down ? { ...down, to: 'member' } : null;
    return { memberId: m.memberId, sid: m.sid, title: titleOf(m.sid) || m.role || m.memberId, line, state, at, source, ...(held ? { held } : {}) };
  });
  // 已交付、负责人之后没再派活、自己也没在跑（busyOf 明确给 false）的成员只算「交付」，不再占「执行」：
  // Hub 要等负责人这一轮结束再过 1 分钟才让它离队休眠，这段时间里它已经收工了。拿不到运行状态（undefined）时照旧算执行，宁可多列不漏列。
  const busyOf = id => (typeof input.busyOf === 'function' ? input.busyOf(id) : undefined);
  const running = rows.filter(r => !(r.state === 'delivered' && busyOf(r.sid) === false));

  // 待你处理：只收负责人提给用户的事（成员找负责人的显示在「执行」里的「等负责人」）。
  const pending = [];
  const leadCard = cardOf(team.leadSid);
  const d = leadCard && leadCard.plain && leadCard.plain.decision;
  // 进展卡上的拍板只有问题和推荐（没有 A/B 选项）：给「按推荐」一项，原文不截断，界面再按宽度省略。
  // cardPending 由进展条给（已在对话里回复、或手动标了「已处理」的不算）；没给时只看主进程的回复记录。
  const cardPending = typeof input.cardPending === 'function' ? input.cardPending : c => !c.decisionAnsweredAt;
  if (d && d.question && cardPending(leadCard)) {
    pending.push({ id: `card:${leadCard.cardPath || team.leadSid}:${num(leadCard.mtimeMs)}`, title: clip(d.question, 2000), source: 'card', at: num(leadCard.mtimeMs),
      cardSessionId: team.leadSid, options: d.recommendation ? [{ key: 'rec', label: '按推荐', text: clip(d.recommendation, 2000), recommended: true }] : [] });
  }
  if (opts.statusLines) {
    for (const [i, item] of (parsePending(answerOf(team.leadSid)) || []).entries()) {
      if (pending.some(p => p.title === item.title)) continue;
      pending.push({ id: `status:${i}:${item.title}`, title: item.title, note: item.note, source: 'status', at: now, options: item.options });
    }
  }

  const activeCount = members.filter(isActive).length;
  const show = activeCount > 0 || delivered.length > 0 || pending.length > 0 || decided.some(c => c.recent);
  if (!show) return null;
  const base = { leadSid: team.leadSid, leadTitle: titleOf(team.leadSid), size: activeCount, pending, running, delivered, decided, closedAt };
  if (where.role === 'lead') return { role: 'lead', ...base, canClose: activeCount === 0 && pending.length === 0 && (delivered.length > 0 || decided.some(c => c.recent)) };
  const me = rows.find(r => r.sid === sid) || { state: 'unknown', line: '' };
  // 成员视角：只看团队已定和队友最近交付（不含自己的），不显示负责人的待处理。
  return { role: 'member', ...base, memberId: where.member.memberId, me, pending: [],
    delivered: delivered.filter(x => x.memberId !== where.member.memberId) };
}

// 「未选的按推荐」：只给还没选过的项填上推荐，已手选的不动。返回新的选择表。
function fillRecommended(pending, picks = {}) {
  const out = { ...picks };
  for (const p of pending || []) {
    if (out[p.id]) continue;
    const rec = (p.options || []).find(o => o.recommended);
    if (rec) out[p.id] = rec.key;
  }
  return out;
}
const unpickedCount = (pending, picks = {}) => (pending || []).filter(p => (p.options || []).length && !picks[p.id]).length;

// 一次拍板合成一条发给负责人的话（由负责人下发给成员）。返回 { text, records }；没有任何选择返回 null。
function composeDecision(pending, picks = {}, note = '') {
  const chosen = (pending || []).map(p => ({ p, o: (p.options || []).find(o => o.key === picks[p.id]) })).filter(x => x.o);
  const extra = String(note || '').trim();
  if (!chosen.length) return null;
  const said = o => (o.key === 'rec' ? `按推荐：${o.text}` : `选 ${o.key}：${o.text}`);
  const lines = chosen.map(({ p, o }) => `- 「${p.title}」${said(o)}`);
  const text = ['【用户拍板 · 来自团队事项】', ...lines, ...(extra ? [`补充：${clip(extra, 500)}`] : []), '请按以上决定安排成员，需要时转告相关成员。'].join('\n');
  return { text, records: chosen.map(({ p, o }) => ({ title: p.title, choice: o.key === 'rec' ? `按推荐：${o.text}` : `${o.key} ${o.text}` })), ids: chosen.map(({ p }) => p.id) };
}

// session:send-prompt 的结果归三类：confirmed（提交已确认，才记共识）/ failed（确认没发出，可以重发）/
// pending（排队、恢复中、卡住、没拿到确认：可能已送达，不重发也不记共识，等用户核对）。
// auto_recovered：终端补回车后确认已提交。queuedWhileBusy：负责人正忙时先排进终端，可能被 CLI 丢弃，按待核对。
const CONFIRMED_STATUS = new Set(['ok', 'dispatched', 'steered', 'auto_recovered']);
function sendOutcome(r) {
  if (!r) return { kind: 'pending', message: '没有拿到提交结果' };
  if (r.notSent === true) return { kind: 'failed', message: r.message || r.error || (r.stopped ? '发送已停止，没发出' : '没发出') };
  if (r.ok === true && !r.unconfirmed && !r.stopped && !r.queued && !r.queuedWhileBusy && (!r.sendStatus || CONFIRMED_STATUS.has(r.sendStatus))) return { kind: 'confirmed' };
  const why = r.queuedWhileBusy ? '负责人正忙，已排进它的输入，但还没确认收到'
    : { queued: '负责人这一轮还没结束，已排队', recovering: '正在恢复负责人会话', stuck: '提交后没看到负责人开始处理', stopped: '发送中途被停止' }[r.sendStatus] || (r.stopped ? '发送中途被停止' : '');
  return { kind: 'pending', message: why || r.message || r.error || '提交没拿到确认' };
}

module.exports = { buildBoard, fillRecommended, unpickedCount, composeDecision, sendOutcome, pinLine, parseStatus, parsePending, locate, RECENT_MS };
