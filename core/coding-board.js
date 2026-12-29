'use strict';
// 公司版团队黑板的命令行视图。由组队服务传入与界面相同的结构化字段转换函数。
const Board = require('./team-board');
const { scrubSecrets } = require('./session-health');

// 先脱敏再截短，避免泄露被截成半个的凭据。只在脱敏后的共识上查找。
function safeText(value) {
  const line = String(value || '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
  if (!line) return '';
  if (/(?:token|secret|password|passwd|api[ _-]?key|cookie|authorization|密钥|令牌|密码|口令|验证码|授权码|工号)["']?(?:\s*[:：=是为]|\s+\S)|(?:bearer|basic)\s+\S|(?:sk|pk|ghp|github_pat)[-_][\w-]{5,}|[A-Za-z0-9+/_=-]{30,}|-----BEGIN .*KEY/i.test(line))
    return '（敏感内容已隐藏）';
  return scrubSecrets(line.replace(/(?:https?|file):\/\/\S+/gi, '<链接>'));
}

function read({ sid, args, getCards, teamOfLead, teamOfMember, boardFields, sessionState, now }) {
  if (!sid || !args || Array.isArray(args) || Object.keys(args).some(k => k !== 'notes')
      || (args.notes !== undefined && args.notes !== true && (typeof args.notes !== 'string' || args.notes.length > 120)))
    throw Error('黑板只支持查看本队或用 --notes 查共识，关键词最多 120 字');

  // 中层沿用进展条的定位。是否在队由组队服务确认，不接受调用方传入的成员、负责人或团队编号。
  const own = teamOfLead(sid);
  const lead = own?.leadSid === sid && Board.locate(sid, [own])?.role === 'lead';
  const up = lead ? null : teamOfMember(sid);
  const team = lead ? own : up?.team;
  if (!team || team.leadDeletedAt || (!lead && (up.member?.sid !== sid || up.member.status !== 'active' || !team.members?.includes(up.member))))
    throw Error('当前会话没有可读的团队黑板，请在负责人或在队成员会话中查看');
  const role = lead ? 'lead' : 'member';
  const keyword = typeof args.notes === 'string' ? args.notes.trim().toLowerCase() : '';
  const decided = (team.consensus || []).slice(-20).reverse()
    .filter(c => c?.title && c.choice)
    .map(c => ({ title: safeText(c.title), choice: safeText(c.choice), at: Number(c.at) || 0 }))
    .filter(c => !keyword || c.title.toLowerCase().includes(keyword) || c.choice.toLowerCase().includes(keyword));
  if (args.notes !== undefined) return { role, decided };

  const members = (team.members || []).filter(m => m?.sid && /^m\d+$/.test(m.memberId)
    && (m.status === 'active' || (m.status === 'dismissed' && ['delivered', 'lead'].includes(m.dismissReason))));
  const byId = new Map(members.map(m => [m.memberId, m]));
  const blind = new Set((team.plans || []).filter(p => p.race && p.status === 'approved' && p.raceState !== 'done').map(p => p.id));
  const canSeeProgress = m => m.status === 'active' && (lead ? !blind.has(m.planId) : m.sid === sid);
  const allowedCards = new Set(members.filter(canSeeProgress).map(m => m.sid));
  if (lead) allowedCards.add(sid);
  const cards = new Map();
  for (const c of getCards?.() || []) {
    if (!allowedCards.has(c.sessionId)) continue;
    const plain = c.plain || {};
    cards.set(c.sessionId, { mtimeMs: c.mtimeMs, decisionAnsweredAt: c.decisionAnsweredAt, plain: {
      status: plain.status, line: safeText(plain.line),
      ...(lead && c.sessionId === sid && plain.decision ? { decision: plain.decision } : {}),
    } });
  }

  // 只取本队近一轮已送达的结构化交付/请示。普通消息只保留先后关系，不读取正文、会话历史或附件。
  const messages = [], since = Math.max(now - Board.RECENT_MS, Number(team.boardClosedAt) || 0);
  for (const x of team.messages || []) {
    if (x.state !== 'sent' || x.at <= since || x.passive || x.copy) continue;
    const toLead = x.to === 'lead';
    const m = byId.get(toLead ? x.from : x.to);
    if (!m || (!toLead && x.from !== 'lead')) continue;
    const delivery = toLead && x.deliver && !blind.has(m.planId) && (lead || !blind.has(up.member.planId));
    if (!delivery && !canSeeProgress(m)) continue;
    const record = { from: x.from, to: x.to, seq: x.seq, at: x.at, state: x.state };
    if (delivery || (toLead && x.ask && canSeeProgress(m))) {
      const fields = boardFields(x, safeText);
      record.brief = fields.brief;
      record.deliver = !!delivery;
      record.ask = !!fields.ask;
    }
    messages.push(record);
  }
  const model = Board.buildBoard({
    sid, teams: [{ leadSid: team.leadSid, members, messages, boardClosedAt: team.boardClosedAt }], cards, now,
    busyOf: id => allowedCards.has(id) ? !['idle', 'dormant'].includes(sessionState(id)) : undefined,
  });
  // 白名单投影。进展卡编号包含本地路径，不能原样返回；成员与界面一样只见自己的进度。
  const pending = lead ? (model?.pending || []).filter(p => !(team.consensus || []).some(c =>
    c.title === p.title && p.at && c.at >= p.at)).map(p => ({
    title: safeText(p.title), recommendation: safeText(p.options[0]?.text), at: p.at,
  })) : [];
  const running = (model?.running || []).filter(r => lead || r.sid === sid)
    .map(r => ({ memberId: r.memberId, state: r.state, line: r.line, at: r.at }));
  const delivered = (model?.delivered || []).map(d => ({ memberId: d.memberId, title: d.title, at: d.at }));
  return { role, pending, running, delivered, decided };
}

const status = { 'wait-lead': '等负责人', delivered: '已交付', stuck: '卡住', risk: '有风险', unknown: '未上报' };
function format(result) {
  const out = [result.role === 'lead' ? '本队黑板 · 负责人' : '本队黑板 · 成员'];
  function section(title, rows, describe) {
    if (!rows?.length) return;
    out.push(title + ' ' + rows.length, ...rows.map(r => '- ' + describe(r)));
  }
  section('待处理', result.pending, p => p.title + (p.recommendation ? '（推荐 ' + p.recommendation + '）' : ''));
  section(result.role === 'lead' ? '执行' : '我的进展', result.running, r =>
    [r.memberId, status[r.state], r.line].filter(Boolean).join(' · '));
  section('交付', result.delivered, d => d.memberId + ' · ' + d.title);
  section('共识', result.decided, d => d.title + ' · ' + d.choice);
  if (out.length === 1) out.push(result.running ? '本轮暂无可见事项' : '未查到相关共识');
  return out.join('\n');
}

module.exports = { read, format };
