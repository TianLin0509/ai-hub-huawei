/* 团队事项黑板的进展条部分（2026-12-22 轻量版；方案与 mock：第三批方案 v3）。
 * 模型由 core/team-board.js 算，这里只画和处理点击；由 renderer/progress-view.js 的进展条调用，不自己挂监听、不轮询。
 *   负责人：「待你拍板 K · 团队 N 人」，展开为 待你处理 · 执行 · 交付 · 已定；选好后合成一条发给负责人会话（由负责人下发给成员），
 *           提交按钮和补充输入固定在展开区底部；「未选的按推荐」只填没手选过的项。
 *   成员：「所属团队 · 成员编号 · 团队已定 N 条」，展开看团队已定和队友最近交付。
 *   没有团队：model() 返回 null，进展条照旧。 */
'use strict';
const { ipcRenderer, shell } = require('electron');
const Board = require('../core/team-board.js');

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function ago(ms) {
  if (!ms) return '';
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
  return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.floor(m / 60)} 小时前` : `${Math.floor(m / 1440)} 天前`;
}
const hm = ms => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

// 每位负责人一份界面状态：选择、补充一句、上次发送结果。只在内存里，换会话不丢、重启清空。
const ui = new Map();
const stateOf = leadSid => { if (!ui.has(leadSid)) ui.set(leadSid, { picks: {}, note: '', result: null, sending: false, decidedOpen: false, sent: new Set() }); return ui.get(leadSid); };

function teamList() {
  try { return (window.__teamUi && typeof window.__teamUi.teamList === 'function') ? window.__teamUi.teamList() : []; } catch { return []; }
}
function sessionTitle(sid) {
  try { const s = typeof sessions !== 'undefined' && sessions.get(sid); return (s && (s.title || s.name)) || ''; } catch { return ''; }
}
function lastActivity(sid) {
  try { const n = window.__teamUi && window.__teamUi.treeNode(sid); return (n && n.lastActivityAt) || 0; } catch { return 0; }
}

// 负责人树的五态（core/team-tree-state.js）：完结＝空闲或休眠、没有下级在忙、没有待办；其余（工作、等待、决策、卡住）都算还在忙。树里没有这个会话时返回 undefined（不知道）。
function busy(sid) {
  try { const n = window.__teamUi && window.__teamUi.treeNode(sid); return n && n.state5 ? n.state5 !== 'done' : undefined; } catch { return undefined; }
}

// cards：进展条已有的进展卡快照 Map；cardPending(card)：进展条自己的「还在等你拍板」判断（含手动「已处理」）。
// 没有任何团队时直接返回 null（零开销）。
function model(sid, cards, cardPending) {
  const teams = teamList();
  if (!sid || !teams.length) return null;
  const m = Board.buildBoard({ sid, teams, cards, cardPending, now: Date.now(), lastActivityOf: lastActivity, busyOf: busy, titleOf: sessionTitle, opts: { pinLines: false, statusLines: false } });
  if (m && m.role === 'lead') {
    const st = stateOf(m.leadSid);
    // 已确认发给负责人、或手动记为已定的项（按「来源 + 卡版本」记）不再摆出来；进展卡更新后是新的一项，照常出现。
    m.pending = m.pending.filter(p => !st.sent.has(p.id));
    const ids = new Set(m.pending.map(p => p.id));
    for (const k of Object.keys(st.picks)) if (!ids.has(k)) delete st.picks[k];
    // 补充一句跟着这一批待处理走：这批都处理完了就清掉，不带进下一批。
    if (!m.pending.length && !st.sending) st.note = '';
    // 能否收尾按过滤后的待处理算（已发出的不再挡收尾）。
    m.canClose = m.size === 0 && m.pending.length === 0 && (m.delivered.length > 0 || m.decided.some(c => c.recent));
  }
  return m;
}

const STATE_DOT = { ok: 'pg-ok', risk: 'pg-risk', stuck: 'pg-stuck', 'wait-lead': 'pg-decide', delivered: 'pg-done', unknown: 'pg-unknown' };
// 消息还没送进对方会话：时间一栏改成「未送到」和下次重试的时刻，鼠标停上去看说明。
function whenHtml(x) {
  if (!x.held) return x.at ? `<span class="tb-w">${esc(ago(x.at))}</span>` : '';
  const tip = x.held.to === 'lead' ? '这条还没送进负责人的会话，后面的消息按顺序一起等；负责人会话恢复后自动送达' : '派给它的消息还没送进去，后面的消息按顺序一起等；它恢复后自动送达';
  return `<span class="tb-w tb-held" title="${esc(tip)}">${esc(`未送到 · ${hm(x.held.at)} 重试`)}</span>`;
}
function runningRows(m) {
  return m.running.map(r => {
    const line = r.state === 'wait-lead' ? `等负责人：${r.line}` : r.state === 'delivered' ? `已交付：${r.line}` : r.source === 'none' ? `未上报现状${r.at ? ` · 最近活动 ${ago(r.at)}` : ''}` : r.line;
    const tip = r.source === 'none' ? ' title="没有进展卡，也没有发给负责人的话；Hub 不猜内容，只显示最近活动时间"' : ` title="${esc(line)}"`;
    return `<div class="tb-row"><i class="pg-dot ${STATE_DOT[r.state] || 'pg-ok'}"></i><span class="tb-m">${esc(r.memberId)}</span><span class="tb-l${r.source === 'none' ? ' tb-dim' : ''}"${tip}>${esc(line)}</span>${r.held || r.source !== 'none' ? whenHtml(r) : ''}</div>`;
  }).join('');
}
function deliveredRows(list) {
  return list.map(d => `<div class="tb-row"><span class="tb-m">${esc(d.memberId)}</span><span class="tb-l" title="${esc(d.title)}">${esc(d.title)}</span>${d.path ? `<button type="button" class="pg-link tb-path" data-tb-action="open-path" data-path="${esc(d.path)}" title="${esc(d.path)}">打开</button>` : ''}${whenHtml(d)}</div>`).join('');
}
function decidedRows(list) {
  return list.map(c => `<div class="tb-row"><span class="tb-m">${esc(c.at ? hm(c.at) : '')}</span><span class="tb-l" title="${esc(c.title)} · ${esc(c.choice)}">${esc(c.title)} · ${esc(c.choice)}</span></div>`).join('');
}
function pendingHtml(m, st) {
  const locked = !!(st.sending || (st.result && st.result.kind === 'pending'));
  return m.pending.map(p => {
    const opts = (p.options || []).map(o => `<button type="button" class="tb-opt${st.picks[p.id] === o.key ? ' tb-on' : ''}" data-tb-action="pick" data-id="${esc(p.id)}" data-key="${esc(o.key)}" aria-pressed="${st.picks[p.id] === o.key}" title="${esc(o.text)}"${locked ? ' disabled' : ''}>${esc(o.label || o.key)} ${esc(o.text)}${o.recommended && o.key !== 'rec' ? '<i>推荐</i>' : ''}</button>`).join('');
    const own = `<button type="button" class="tb-opt" data-tb-action="own" data-id="${esc(p.id)}" title="在负责人会话的输入框里自己写这件事的回复">我自己写</button>`;
    const handled = p.source === 'card' ? `<button type="button" class="tb-opt" data-tb-action="card-handled" data-sid="${esc(p.cardSessionId || m.leadSid)}" title="这条拍板已经处理过了；进展卡更新后若还有拍板会重新出现">已处理</button>` : '';
    return `<div class="tb-item"><div class="tb-t"><span class="tb-q" title="${esc(p.title)}">${esc(p.title)}</span><span class="tb-who">${p.source === 'card' ? '负责人进展卡' : '负责人'}</span><span class="tb-when">${esc(ago(p.at))}</span></div>${p.note ? `<div class="tb-ctx">${esc(p.note)}</div>` : ''}<div class="tb-opts">${opts}${own}${handled}</div></div>`;
  }).join('');
}

// 进展条一行（head）与展开区（detail + 固定底栏）。cardChip / cardLine：本会话自己进展卡的状态小签与一句话（有卡时由调用方给）。
function headHtml(m, { open, cardChip = '', cardLine = '', cardTools = '' }) {
  const tools = '<button type="button" class="pg-tool" data-tb-action="mini" title="收起团队汇总；有新的待处理时自动重新展开" aria-label="收起团队汇总">收起</button>';
  if (m.role === 'member') {
    const chip = m.me.state === 'wait-lead' ? '<span class="pg-chip"><i class="pg-dot pg-decide"></i>等负责人</span>' : cardChip;
    return `<div class="pg-bar" data-pg-action="toggle" role="button" tabindex="0" aria-expanded="${open}"><span class="pg-caret">${open ? '▾' : '▸'}</span>${chip}
      <span class="tb-team" title="${esc(m.leadTitle)}">${esc(m.leadTitle ? m.leadTitle.slice(0, 16) : '团队')} · 成员 ${esc(m.memberId)}</span>
      <span class="pg-line">${esc(cardLine || m.me.line || '')}</span>${m.decided.length ? `<span class="tb-cnt">团队已定 <b>${m.decided.length}</b> 条</span>` : ''}${cardTools}${tools}</div>`;
  }
  const k = m.pending.length;
  const st = stateOf(m.leadSid);
  const status = k ? `<span class="pg-ask">待你拍板 ${k}</span>` : cardChip;
  const line = k ? (k === 1 ? m.pending[0].title : `${k} 件事等你定`) : (cardLine || (m.running.length ? `${m.running.length} 人在做${m.delivered.length ? `，已交付 ${m.delivered.length} 项` : ''}` : m.size ? `成员都已交付${m.delivered.length ? ` ${m.delivered.length} 项` : ''}` : '成员都已交卷离队'));
  const counts = [m.running.length ? `执行 <b>${m.running.length}</b>` : '', m.delivered.length ? `交付 <b>${m.delivered.length}</b>` : ''].filter(Boolean).join(' · ');
  const warn = st.result && st.result.kind === 'pending' ? '<span class="tb-warn-chip">决定待核对</span>' : '';
  return `<div class="pg-bar" data-pg-action="toggle" role="button" tabindex="0" aria-expanded="${open}"><span class="pg-caret">${open ? '▾' : '▸'}</span>${status}
    <span class="tb-team">${m.size ? `团队 ${m.size} 人` : '团队'}</span><span class="pg-line">${esc(line)}</span>${warn}${counts ? `<span class="tb-cnt">${counts}</span>` : ''}${tools}</div>`;
}
function miniHtml(m) {
  const k = m.role === 'lead' ? m.pending.length : 0;
  return `<button type="button" class="pg-mini" data-tb-action="unmini" title="展开团队汇总">${k ? `<span class="pg-ask">待拍板 ${k}</span>` : ''}团队 ▸</button>`;
}
function bannerHtml(r) {
  if (r.kind === 'pending') return `<div class="tb-banner tb-amber"><span>这批决定可能已送达：${esc(r.message)}。为免负责人收到两遍，不自动重发，也先不记为已定。</span><button type="button" class="pg-btn" data-tb-action="goto-lead">去会话核对</button><button type="button" class="pg-btn" data-tb-action="record-manual" title="核对后确认负责人已收到，就把这几条记为团队已定">已收到，记为已定</button><button type="button" class="pg-btn" data-tb-action="abandon" title="负责人没收到：解锁这批选择，可以改了再发">没收到，重新选</button></div>`;
  if (r.kind === 'failed') return `<div class="tb-banner tb-red"><span>决定没发出：${esc(r.message)}</span><button type="button" class="pg-btn" data-tb-action="send">重发</button></div>`;
  if (r.kind === 'record-failed') return `<div class="tb-banner tb-amber"><span>已发给负责人，但没能记为团队已定：${esc(r.message)}</span><button type="button" class="pg-btn" data-tb-action="record-retry">补记</button></div>`;
  return `<div class="tb-banner tb-green"><span>已发给负责人，${r.count} 条决定已记为团队已定</span></div>`;
}
function detailHtml(m, { cardDetail = '' } = {}) {
  if (m.role === 'member') {
    const parts = [];
    if (m.decided.length) parts.push(`<div class="tb-sec"><h4>团队已定 <span class="tb-n">${m.decided.length}</span></h4>${decidedRows(m.decided)}</div>`);
    if (m.delivered.length) parts.push(`<div class="tb-sec"><h4>队友交付</h4>${deliveredRows(m.delivered)}</div>`);
    return { body: parts.join('') + cardDetail, foot: '' };
  }
  const st = stateOf(m.leadSid);
  const parts = [];
  if (st.result) parts.push(bannerHtml(st.result));
  const locked = !!(st.sending || (st.result && st.result.kind === 'pending'));
  if (m.pending.length) {
    const left = locked ? 0 : Board.unpickedCount(m.pending, st.picks);
    parts.push(`<div class="tb-sec"><h4>待你处理 <span class="tb-n">${m.pending.length}</span>${left ? `<button type="button" class="pg-link tb-r" data-tb-action="fill-rec" title="只给还没手动选过的项填上推荐，不覆盖已手选的">未选的按推荐（${left} 件未选）</button>` : ''}</h4>${pendingHtml(m, st)}</div>`);
  }
  if (m.running.length) parts.push(`<div class="tb-sec"><h4>执行 <span class="tb-n">${m.running.length}</span></h4>${runningRows(m)}</div>`);
  if (m.delivered.length) parts.push(`<div class="tb-sec"><h4>交付 <span class="tb-n">${m.delivered.length}</span>${m.canClose ? '<button type="button" class="pg-link tb-r" data-tb-action="close-round" title="成员都已交卷离队：收起这一轮的交付，之后有新的交付或待处理再出现">收尾本轮</button>' : ''}</h4>${deliveredRows(m.delivered)}</div>`);
  // 没有交付、只剩共识时，「收尾本轮」放在已定这一块。
  const closeBtn = m.canClose && !m.delivered.length ? '<button type="button" class="pg-link" data-tb-action="close-round" title="成员都已离队：收起这一轮，之后有新的交付或待处理再出现">收尾本轮</button>' : '';
  if (m.decided.length) {
    parts.push(st.decidedOpen
      ? `<div class="tb-sec"><h4>已定 <span class="tb-n">${m.decided.length}</span><span class="tb-r"><button type="button" class="pg-link" data-tb-action="decided-toggle">收起</button>${closeBtn ? ' · ' + closeBtn : ''}</span></h4>${decidedRows(m.decided)}</div>`
      : `<div class="tb-row"><span class="tb-l tb-dim">已定 ${m.decided.length} 条：${esc(m.decided.slice(0, 2).map(c => c.title).join('、'))}${m.decided.length > 2 ? '…' : ''}</span><button type="button" class="pg-link" data-tb-action="decided-toggle">展开</button>${closeBtn}</div>`);
  }
  const picked = m.pending.filter(p => st.picks[p.id]).length;
  const label = st.sending ? '正在发送…' : locked ? '先核对上一批' : picked ? `${picked} 条决定发给负责人` : '选好后发给负责人';
  const foot = m.pending.some(p => (p.options || []).length)
    ? `<div class="tb-foot"><input type="text" class="tb-note" data-tb-note="1" maxlength="500" placeholder="补充一句，随决定一起发给负责人（可不填）" value="${esc(st.note)}"${locked ? ' disabled' : ''}><button type="button" class="pg-btn pg-pri" data-tb-action="send"${picked && !st.sending && !locked ? '' : ' disabled'}>${label}</button></div>`
    : '';
  return { body: parts.join('') + cardDetail, foot };
}

// 这批决定确认送达（或用户核对后手动确认）后：记共识、隐藏这几项、清空选择。
async function finalize(m, st, batch, by) {
  for (const id of batch.ids || []) st.sent.add(id);
  st.picks = {}; st.note = '';
  let rec = null;
  try { rec = await ipcRenderer.invoke('team:board-record', { leadSid: m.leadSid, items: batch.records, by }); }
  catch (error) { rec = { ok: false, error: error.message }; }
  st.result = rec && rec.ok ? { kind: 'ok', count: rec.result.recorded } : { kind: 'record-failed', message: (rec && rec.error) || '写入团队文件失败', batch, by };
}
async function send(m, ctx) {
  const st = stateOf(m.leadSid);
  if (st.sending || (st.result && st.result.kind === 'pending')) return;
  const msg = Board.composeDecision(m.pending, st.picks, st.note);
  if (!msg) return;
  st.sending = true; st.result = null; ctx.rerender();
  let r;
  try {
    // preserveInput：负责人会话输入框里的草稿不被这次发送清掉（CodeAgent 输入守卫默认会清空闲草稿）。
    r = await ipcRenderer.invoke('session:send-prompt', { sessionId: m.leadSid, text: msg.text, clientSubmissionId: require('node:crypto').randomUUID(), waitForCliReady: true, preserveInput: true });
  } catch (error) { r = { ok: false, message: error.message }; }
  st.sending = false;
  const out = Board.sendOutcome(r);
  if (out.kind === 'confirmed') await finalize(m, st, msg, 'user');
  else if (out.kind === 'failed') st.result = { kind: 'failed', message: out.message };
  else st.result = { kind: 'pending', message: out.message, batch: msg };
  ctx.rerender();
}

// 点击：返回 true 表示已处理。ctx = { model, rerender, fillComposer(sessionId, text), selectSession(id), dismissCardDecision(sid), setMini(bool) }
function onClick(btn, ctx) {
  const a = btn.dataset.tbAction, m = ctx.model;
  if (!a || !m) return false;
  if (a === 'open-path') {
    const p = btn.dataset.path;
    // 路径来自成员消息：可执行类文件先确认，不直接运行（同卡片链接的口径）。
    if (p) void require('./executable-path.js').confirmIfExecutable(p).then(ok => { if (ok) return shell.openPath(p); }).catch(() => {});
    return true;
  }
  if (a === 'mini') { ctx.setMini(true); return true; }
  if (a === 'unmini') { ctx.setMini(false); return true; }
  const st = m.role === 'lead' ? stateOf(m.leadSid) : null;
  if (!st) return false;
  const locked = !!(st.result && st.result.kind === 'pending');
  if (a === 'pick') { if (locked || st.sending) return true; const id = btn.dataset.id, key = btn.dataset.key; if (st.picks[id] === key) delete st.picks[id]; else st.picks[id] = key; }
  else if (a === 'fill-rec') { if (locked || st.sending) return true; st.picks = Board.fillRecommended(m.pending, st.picks); }
  else if (a === 'own') { const p = m.pending.find(x => x.id === btn.dataset.id); ctx.fillComposer(m.leadSid, p ? `关于「${p.title}」：` : ''); return true; }
  else if (a === 'card-handled') { ctx.dismissCardDecision(btn.dataset.sid || m.leadSid); return true; }
  else if (a === 'send') { void send(m, ctx); return true; }
  else if (a === 'decided-toggle') st.decidedOpen = !st.decidedOpen;
  else if (a === 'goto-lead') { ctx.selectSession(m.leadSid); if (ctx.collapse) ctx.collapse(); return true; }
  else if (a === 'abandon') { if (locked) st.result = null; }
  else if (a === 'record-manual') {
    const batch = locked && st.result.batch;
    if (batch) void finalize(m, st, batch, 'manual').then(() => ctx.rerender());
    return true;
  } else if (a === 'record-retry') {
    const r = st.result;
    if (r && r.kind === 'record-failed') void finalize(m, st, r.batch, r.by).then(() => ctx.rerender());
    return true;
  } else if (a === 'close-round') { void ipcRenderer.invoke('team:board-close', { leadSid: m.leadSid }).catch(() => {}).then(() => ctx.rerender()); return true; }
  else return false;
  ctx.rerender();
  return true;
}
function onInput(el, ctx) {
  if (!el.dataset.tbNote || !ctx.model || ctx.model.role !== 'lead') return;
  stateOf(ctx.model.leadSid).note = el.value;
}

module.exports = { model, headHtml, miniHtml, detailHtml, onClick, onInput, _ui: ui };
