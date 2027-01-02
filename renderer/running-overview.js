/* 在跑一览（2026-11-20）：侧栏「在跑一览」按钮弹出的只读表。
 * 数据来自主进程 core/running-overview.js（running-overview:get），和公司助理的 running_overview 工具同一份，不经过模型，
 * 没有 CodeAgent 的 API 用户也能看。四列按「需要你做什么」排：在等你回复 / 卡住嫌疑 / 运行中 / 刚完成；
 * 每列按窗口高度分页，整个弹窗不出现纵向滚动；点一行跳到该会话。只在打开和点「刷新」时读一次，不加定时器（Codex 审查 P2）。 */
(function () {
  'use strict';
  const { ipcRenderer } = require('electron');
  const GROUPS = [
    ['waiting', '在等你回复', '停在确认、答完等你，或进展卡在等你拍板'],
    ['resume', '续跑', 'Hub 退出时没做完，或活着却疑似停住；外壳或 Hub 自己断的会倒计时 60 秒后自动发「继续」（倒计时条可取消），其余点「续跑」才发'],
    ['suspect', '卡住嫌疑', '运行异常、自报卡住、很久没输出，或进展卡与状态矛盾'],
    ['running', '运行中', '这一刻在跑'],
    ['done', '刚完成', '最近 3 小时答完'],
  ];
  const ROW_H = 94;
  let overlay = null, data = null, pages = {}, lastFocus = null, notice = '';
  const resuming = new Set();
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const hhmm = ms => { const d = new Date(ms); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };

  // 续跑行：里面要放「续跑 / 忽略」两个按钮，外层不能再是按钮，改用 div，点标题跳会话。
  function resumeRowHtml(r) {
    const rs = r.resume || {};
    const busy = resuming.has(rs.key);
    const autoLeft = rs.autoAt ? Math.max(0, Math.ceil((rs.autoAt - Date.now()) / 1000)) : 0;
    const countdown = rs.rateAttempt && rs.autoAt ? require('./auto-resume-countdown').rateCountdown(autoLeft, rs.rateAttempt, rs.autoAt) : `将在约 ${autoLeft} 秒后自动续跑，可在倒计时条取消`;
    const hint = rs.claimedBy ? `已由${rs.claimedLabel || '另一条通道'}处理` : rs.autoAt ? countdown : rs.action === 'login' ? '停在登录失效上，先重新登录' : rs.action === 'quota' ? '停在额度用尽上，等额度恢复或换号' : '';
    const line = rs.autoOffCode === 'rate-timeout' ? rs.reason : hint || r.line;
    return `<div class="ro-row ro-row-resume" data-resume-row="${esc(rs.key)}">
      <button type="button" class="ro-head ro-jump" data-session-id="${esc(r.id)}" title="${esc(rs.reason || '跳到这个会话')}"><strong>${esc(r.title)}</strong>${r.team ? `<span class="ro-team ro-team-${esc(r.team.role)}">${esc(r.team.text)}</span>` : ''}</button>
      <div class="ro-meta"><span>${esc(r.kind || 'AI')}</span><span>${esc(r.state)}</span><span>${esc(r.silent === '没有输出记录' ? r.silent : r.silent + '有输出')}</span></div>
      <div class="ro-line${hint ? ' ro-none' : ''}" title="${esc(line)}">${esc(line)}</div>
      <div class="ro-resume-actions">
        <button type="button" class="ro-btn ro-btn-primary" data-resume-key="${esc(rs.key)}" ${busy || rs.claimedBy || (hint && !rs.autoAt) ? 'disabled' : ''}>${busy ? '正在续…' : '续跑'}</button>
        <button type="button" class="ro-btn" data-dismiss-key="${esc(rs.key)}" ${busy ? 'disabled' : ''}>忽略</button>
        ${rs.autoOffCode === 'session-off' ? `<button type="button" class="ro-btn" data-auto-on="${esc(r.id)}" title="之后这个会话被外壳或 Hub 打断时，倒计时 60 秒自动续跑">恢复自动续跑</button>` : ''}
      </div></div>`;
  }

  function rowHtml(r) {
    if (r.group === 'resume') return resumeRowHtml(r);
    const isMeeting = r.targetType === 'meeting';
    const team = isMeeting
      ? '<span class="ro-team ro-team-group">群聊</span>'
      : (r.team ? `<span class="ro-team ro-team-${esc(r.team.role)}">${esc(r.team.text)}</span>` : '');
    const silent = r.silent === '没有输出记录' ? r.silent : r.silent + '有输出';
    const third = r.decision
      ? `<div class="ro-decision">拍板：${esc(r.decision.question)}${r.decision.recommendation ? `<span>推荐 ${esc(r.decision.recommendation)}</span>` : ''}</div>`
      : r.line ? `<div class="ro-line">${esc(r.line)}</div>` : (isMeeting ? '' : '<div class="ro-line ro-none">没有进展卡</div>');
    const warn = (r.warnings || []).length ? `<div class="ro-warn" title="程序发现的矛盾，照带不解释">⚠ ${esc(r.warnings.join('；'))}</div>` : '';
    const jumpAttr = isMeeting ? `data-meeting-id="${esc(r.meetingId || r.id)}" title="跳到这个 AI 群聊"` : `data-session-id="${esc(r.id)}" title="跳到这个会话"`;
    return `<button type="button" class="ro-row${isMeeting ? ' ro-row-meeting' : ''}" ${jumpAttr}>
      <div class="ro-head"><strong>${esc(r.title)}</strong>${team}</div>
      <div class="ro-meta"><span>${esc(r.kind || 'AI')}</span><span>${esc(r.state)}</span><span>${esc(silent)}</span></div>
      ${third}${warn}</button>`;
  }

  function columnHtml([key, name, hint], cap) {
    const rows = (data.rows || []).filter(r => r.group === key);
    const total = Math.max(1, Math.ceil(rows.length / cap));
    const page = Math.min(pages[key] || 0, total - 1); pages[key] = page;
    const shown = rows.slice(page * cap, page * cap + cap);
    const pager = rows.length > cap
      ? `<div class="ro-pager"><button type="button" data-page="${key}:-1" ${page ? '' : 'disabled'} aria-label="上一页">‹</button><span>${page + 1} / ${total}</span><button type="button" data-page="${key}:1" ${page < total - 1 ? '' : 'disabled'} aria-label="下一页">›</button></div>` : '';
    return `<section class="ro-col ro-col-${key}" aria-label="${esc(name)}">
      <header title="${esc(hint)}"><i aria-hidden="true"></i><span>${esc(name)}</span><b>${rows.length}</b>${pager}</header>
      <div class="ro-list">${shown.length ? shown.map(rowHtml).join('') : '<div class="ro-empty">没有</div>'}</div></section>`;
  }

  function render() {
    if (!overlay || !data) return;
    const body = overlay.querySelector('.ro-body');
    const allRows = Array.isArray(data.rows) ? data.rows : [];
    const c = data.counts || {};
    overlay.querySelector('.ro-sub').textContent = `更新于 ${hhmm(data.at || Date.now())}`;
    // 空态不再铺 4 列全 0 和 4 块「没有」（P2 小修 S10，第一眼只给关键信息）。
    if (!allRows.length) {
      body.style.gridTemplateColumns = '1fr';
      body.innerHTML = '<div class="ro-empty" data-ro-all-empty>当前没有正在运行或等待处理的会话。</div>';
      overlay.querySelector('.ro-foot-text').textContent = (notice ? notice + ' · ' : '') + (c.rest ? `其余 ${c.rest} 个会话空闲或已休眠` : '新建会话后，进行中的任务会汇总在这里');
      return;
    }
    // 每列放几行按窗口能给的最大高度算（弹窗最高 760 或窗口 88%，减去标题栏、列头和底栏），弹窗高度再随内容收缩。
    const room = Math.min(760, window.innerHeight * 0.88) - 56 - 38 - 44 - 10;
    const cap = Math.max(1, Math.floor(room / ROW_H));
    // 「续跑」列只在有候选时出现（平时四列不变）。
    const groups = GROUPS.filter(([k]) => k !== 'resume' || (data.counts && data.counts.resume));
    body.style.gridTemplateColumns = `repeat(${groups.length}, minmax(0, 1fr))`;
    body.innerHTML = groups.map(g => columnHtml(g, cap)).join('');
    overlay.querySelector('.ro-foot-text').textContent = (notice ? notice + ' · ' : '') + `其余 ${c.rest || 0} 个会话（空闲更久、休眠、群聊成员、内部会话）没列出 · 点一行跳到该会话 · ⚠ 是程序发现的矛盾`;
  }

  async function load() {
    try {
      const res = await ipcRenderer.invoke('running-overview:get');
      if (!res || !res.ok) throw new Error((res && res.error) || '主进程没返回数据');
      data = res; render();
    } catch (e) {
      if (!overlay) return;
      overlay.querySelector('.ro-body').innerHTML = `<div class="ro-error">在跑一览没取到：${esc(e.message || e)}。<button type="button" data-action="refresh">重试</button></div>`;
    }
  }

  // 续跑 / 忽略交给 renderer.js 的 window.__hubResume（认领 → 唤醒 → 经提交闭环发出 → 收尾），这里只管按钮状态和结果一句话。
  async function act(key, kind) {
    const api = window.__hubResume;
    if (!api || resuming.has(key)) return;
    resuming.add(key); render();
    let res = null;
    try { res = kind === 'run' ? await api.run(key) : await api.dismiss(key); } catch (e) { res = { ok: false, message: e && e.message }; }
    resuming.delete(key);
    notice = res && res.message ? res.message : kind === 'run' ? (res && res.ok ? '已发出「继续」' : '没续上') : '';
    await load();
  }

  function close() {
    if (!overlay) return;
    overlay.remove(); overlay = null;
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', render);
    document.getElementById('btn-running-overview')?.setAttribute('aria-expanded', 'false');
    try { lastFocus?.focus(); } catch {}
  }
  function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }

  function open() {
    if (overlay) { void load(); return; }
    lastFocus = document.activeElement; pages = {}; notice = '';
    overlay = document.createElement('div');
    overlay.className = 'ro-overlay';
    overlay.innerHTML = `<div class="ro-dialog" role="dialog" aria-modal="true" aria-labelledby="ro-title">
      <header class="ro-top"><div><strong id="ro-title">在跑一览</strong><span class="ro-sub">正在读取…</span></div>
        <button type="button" class="ro-btn" data-action="refresh">刷新</button>
        <button type="button" class="ro-close" data-action="close" aria-label="关闭在跑一览">×</button></header>
      <div class="ro-body"><div class="ro-empty">正在读取…</div></div>
      <footer class="ro-foot"><span class="ro-foot-text"></span></footer></div>`;
    overlay.addEventListener('click', e => {
      if (e.target === overlay) return close();
      const btn = e.target.closest('button'); if (!btn) return;
      if (btn.dataset.action === 'close') return close();
      if (btn.dataset.action === 'refresh') return void load();
      if (btn.dataset.resumeKey) return void act(btn.dataset.resumeKey, 'run');
      if (btn.dataset.dismissKey) return void act(btn.dataset.dismissKey, 'dismiss');
      if (btn.dataset.autoOn) {
        // 「这个会话不自动续」之后恢复（W5 审查 r1 P2-1）：点下即变「已恢复」，之后新出的中断卡照常倒计时。
        btn.disabled = true; btn.textContent = '正在恢复…';
        return void Promise.resolve(window.__hubAutoResume?.setSessionAuto(btn.dataset.autoOn, true))
          .then(r => { notice = r && r.ok ? '已恢复这个会话的自动续跑（下次中断起生效）' : '没恢复成功，可以再点一次'; return load(); })
          .catch(() => { notice = '没恢复成功，可以再点一次'; return load(); });
      }
      if (btn.dataset.page) { const [k, d] = btn.dataset.page.split(':'); pages[k] = (pages[k] || 0) + Number(d); return render(); }
      const meetingId = btn.dataset.meetingId;
      if (meetingId) {
        close();
        const jumpMeeting = typeof selectMeeting === 'function' ? selectMeeting : window.selectMeeting;
        if (typeof jumpMeeting === 'function') void Promise.resolve(jumpMeeting(meetingId, { forceScrollBottom: true })).catch(() => {});
        return;
      }
      const id = btn.dataset.sessionId;
      if (id) { close(); if (typeof selectSession === 'function') void Promise.resolve(selectSession(id, { forceScrollBottom: true })).catch(() => {}); }
    });
    document.body.appendChild(overlay);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', render);
    document.getElementById('btn-running-overview')?.setAttribute('aria-expanded', 'true');
    overlay.querySelector('.ro-close').focus();
    void load();
  }

  function init() {
    const btn = document.getElementById('btn-running-overview');
    if (btn && !btn.dataset.bound) { btn.dataset.bound = '1'; btn.addEventListener('click', open); }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  // 候选清单变了（别处续上、自动撤卡）时，开着的弹窗跟着刷新。
  try { ipcRenderer.on('resume:changed', () => { if (overlay && !resuming.size) void load(); }); } catch {}
  window.__runningOverview = { open, close, isOpen: () => !!overlay };
})();
