/* 负责人组队（2026-11-01）的界面：
 *   ① 侧栏：负责人会话下挂成员子行（session-list-renderer.js 调 window.__teamUi）；负责人行带「负责人」标签，
 *      有待批准的招人计划时换成橙色「待批准」按钮；
 *   ② 批准弹窗：列出负责人提交的每个人（分工、类型、账号、目录、开工任务），账号旁边是右侧看板同一份额度
 *      （5h / 7d 剩余、活跃会话数），用户可以改账号，然后批准或驳回。只有这里能批准，会话里的模型做不到。 */
(function () {
  'use strict';
  const { ipcRenderer } = require('electron');
  // 样式表由本脚本自己挂上（不改 index.html）。
  if (typeof document.querySelector === 'function' && document.head && !document.querySelector('link[data-team-ui]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet'; link.href = 'team-ui.css'; link.dataset.teamUi = '1'; // 与 index.html 同在 renderer/ 目录
    document.head.appendChild(link);
  }
  const teams = new Map();   // leadSid → 主进程 publicView
  const collapsedTeams = new Set();
  const collapseKey = 'hubSidebarCollapsedTeams';
  try {
    const saved = JSON.parse(localStorage.getItem(collapseKey) || '[]');
    if (Array.isArray(saved)) for (const id of saved) if (typeof id === 'string') collapsedTeams.add(id);
  } catch { /* 存储不可用时，本次界面仍可展开和折叠。 */ }
  let modal = null;
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function modelWarning(m) {
    if (!m || m.status === 'dismissed') return '';
    return m.modelMismatch ? 'mismatch' : m.replyModelUnverified ? 'unverified' : '';
  }
  function memberIdTag(m) {
    const warning = modelWarning(m);
    const id = esc(m.memberId);
    if (!warning) return `<span class="team-member-tag${m.status === 'dismissed' ? ' dismissed' : ''}" title="${esc(m.role)}${m.status === 'dismissed' ? '（已离队）' : ''}">${id}</span>`;
    const { t } = require('../core/i18n');
    const differs = warning === 'mismatch';
    const label = differs ? t('型号不符') : t('型号待核');
    const detail = differs
      ? t('点名 {0}，实际由 {1} 作答。已转给负责人，未计交卷。', m.model, m.replyModel)
      : t('点名 {0}，本轮型号尚未核实。已转给负责人，未计交卷。', m.model);
    const title = [m.role, detail].filter(Boolean).join(' · ');
    return `<span class="team-member-tag" data-team-review="${warning}" title="${esc(title)}">${id} · ${esc(label)}</span>`;
  }
  const rerender = () => { if (typeof scheduleSessionListRender === 'function') scheduleSessionListRender(); };

  let lastTeamSig = '[]';
  function accept(list) {
    teams.clear();
    for (const t of list || []) if (t && t.leadSid) teams.set(t.leadSid, t);
    const nextSig = JSON.stringify([...teams.entries()]);
    if (nextSig !== lastTeamSig) { lastTeamSig = nextSig; rerender(); }
    if (teams.size) { try { window.__progressRefreshStrip?.(); } catch { /* 同上 */ } }
  }
  async function refresh() {
    try { const r = await ipcRenderer.invoke('team:list'); if (r && r.ok) accept(r.result); }
    catch (e) { console.warn('[team-ui] 读取失败：', e && e.message); }
    refreshTree();
  }
  // 多级负责人树（2026-12-10）：五态、一句话、细分原因由主进程 team:tree 给。
  // 只在树有变化（team:changed）或树上某个会话的本地运行状态变了（noteLocalState）时重取，合并去抖；不轮询。
  // 零怠速：一个组队都没有时不发任何 IPC。
  const treeNodes = new Map();
  const localStates = new Map();
  let treeTimer = null, treeInFlight = false, treeAgain = false, treeSig = '';
  async function refreshTree() {
    if (!teams.size) { if (treeNodes.size) { treeNodes.clear(); treeSig = ''; rerender(); } return; }
    if (treeInFlight) { treeAgain = true; return; }
    treeInFlight = true;
    try {
      const r = await ipcRenderer.invoke('team:tree', {});
      if (r && r.ok && Array.isArray(r.result)) {
        const sig = JSON.stringify(r.result.map(n => n && [n.sid, n.parentSid, n.state5, n.detail, n.oneLine, n.waitNote, n.memberId]));
        treeNodes.clear();
        for (const n of r.result) if (n && n.sid) treeNodes.set(n.sid, n);
        if (sig !== treeSig) { treeSig = sig; rerender(); }
      }
    } catch (e) { console.warn('[team-ui] 读取负责人树失败：', e && e.message); }
    finally {
      treeInFlight = false;
      if (treeAgain) { treeAgain = false; scheduleTree(); }
    }
  }
  function scheduleTree() {
    if (typeof setTimeout !== 'function') { refreshTree(); return; }
    if (treeTimer) clearTimeout(treeTimer);
    treeTimer = setTimeout(() => { treeTimer = null; refreshTree(); }, 250);
  }
  ipcRenderer.on('team:changed', (_e, p) => {
    if (!p || !p.leadSid) return;
    if (p.team) teams.set(p.leadSid, p.team); else teams.delete(p.leadSid);
    scheduleTree();
    rerender();
    try { window.__progressRefreshStrip?.(); } catch { /* 进展条没加载时只影响团队事项 */ }
    if (modal && modal.dataset.leadSid === p.leadSid && !pendingPlan(p.leadSid)) closeModal();
  });

  // 移到顶层（detached）或移到别的上级（moved）的旧成员记录只是历史，不再挂在原上级下面。
  // 已脱离原队：与 main/team/tree.js 的 LEFT_REASONS 一致（单测比对）。
  const LEFT_REASONS = ['detached', 'moved', 'deleted', 'lead-deleted'];
  const left = m => !!m && m.status === 'dismissed' && LEFT_REASONS.includes(m.dismissReason);
  const pendingPlan = leadSid => (teams.get(leadSid)?.plans || []).find(p => p.status === 'pending') || null;
  const sessionExists = (sessionMap, id) => !sessionMap || !sessionMap.get || !!sessionMap.get(id);
  // 侧栏每次重绘对每个会话都问一遍「是不是某个会议的成员」，原来每问一次就把所有会议翻一遍
  // （生产实测重绘 45 秒内耗 0.3 秒）。同一轮同步计算里会议表不变，集合在本轮结束（微任务）时丢弃。
  let meetingSubIds = null;
  const subSessionIds = meetings => {
    if (meetingSubIds && meetingSubIds.meetings === meetings) return meetingSubIds.ids;
    const ids = new Set();
    for (const m of Object.values(meetings || {})) for (const id of m.subSessions || []) ids.add(id);
    meetingSubIds = { meetings, ids };
    Promise.resolve().then(() => { meetingSubIds = null; });
    return ids;
  };
  const canNestTeam = (leadSid, sessionMap, meetings) => sessionExists(sessionMap, leadSid)
    && !sessionMap?.get(leadSid)?.meetingId
    && !subSessionIds(meetings).has(leadSid);

  window.__teamUi = {
    // 挂在某位负责人下面的成员（负责人会话还在才挂，负责人关掉后成员回到顶层）。
    membersOf(leadSid, sessionMap, meetings) {
      const t = teams.get(leadSid);
      if (!t || !canNestTeam(leadSid, sessionMap, meetings)) return [];
      return t.members.filter(m => !left(m)).map(m => m.sid).filter(id => id && sessionExists(sessionMap, id));
    },
    memberIdSet(sessionMap, meetings) {
      const set = new Set();
      for (const t of teams.values()) for (const id of this.membersOf(t.leadSid, sessionMap, meetings)) set.add(id);
      return set;
    },
    isLead: leadSid => teams.has(leadSid),
    // 事项黑板（renderer/team-board-view.js）读全部团队的公开视图；没有团队时是空数组。
    teamList: () => [...teams.values()],
    // 主进程 team:tree 的节点 {sid, parentSid, depth, isLead, memberId, state5, rollup, oneLine, detail, …}；不在树上为 null。
    // 本地组队名册已经不认它（刚移到顶层、刚解散）时不等重取，立刻不再当树上的会话画。
    treeNode(sid) { const n = treeNodes.get(sid); return n && (teams.has(sid) || this.parentOf(sid)) ? n : null; },
    hasTree: () => treeNodes.size > 0,
    treeChildren(sid) { const out = []; for (const n of treeNodes.values()) if (n.parentSid === sid && n.sid !== sid) out.push(n.sid); return out; },
    refreshTree,
    // 侧栏每轮渲染报一次树上会话的本地运行状态；某个会话从「在跑」变「空闲」这类变化不会触发 team:changed，
    // 状态真变了才去抖重取一次树（事件驱动，不轮询）。不在树上的会话直接忽略。
    noteLocalState(sid, state) {
      if (!treeNodes.has(sid)) return;
      const prev = localStates.get(sid);
      localStates.set(sid, state);
      if (prev !== undefined && prev !== state) scheduleTree();
    },
    // 整棵子树（不含自己），按层序；seen 防坏数据成环。sessionMap 给了就只算还在的会话。
    descendantsOf(leadSid, sessionMap, meetings) {
      const out = [], seen = new Set([leadSid]), queue = [leadSid];
      while (queue.length) {
        const id = queue.shift();
        const kids = sessionMap ? this.membersOf(id, sessionMap, meetings) : (teams.get(id)?.members || []).filter(m => !left(m)).map(m => m.sid).filter(Boolean);
        for (const k of kids) if (!seen.has(k)) { seen.add(k); out.push(k); queue.push(k); }
      }
      return out;
    },
    // 直属上级（没有就是顶层）。口径同 membersOf：交付后离队休眠的成员仍挂在原上级下，只有移到顶层 / 移走的不算。
    parentOf(sid) {
      for (const t of teams.values()) if ((t.members || []).some(m => m.sid === sid && !left(m))) return t.leadSid;
      return null;
    },
    // 从顶层负责人往下的祖先链（不含自己），最多 8 层防环。
    ancestorsOf(sid) {
      const out = [];
      for (let p = this.parentOf(sid); p && out.length < 8 && !out.includes(p) && p !== sid; p = this.parentOf(p)) out.unshift(p);
      return out;
    },
    depthOf(sid) { return this.ancestorsOf(sid).length + 1; },
    heightOf(sid, seen = new Set()) {
      if (seen.has(sid)) return 1; seen.add(sid);
      const kids = (teams.get(sid)?.members || []).filter(m => m.sid && !left(m)).map(m => m.sid);
      return 1 + Math.max(0, ...kids.map(k => this.heightOf(k, seen)));
    },
    isCollapsed: leadSid => collapsedTeams.has(leadSid),
    setCollapsed(leadSid, collapsed) {
      if (collapsed) collapsedTeams.add(leadSid); else collapsedTeams.delete(leadSid);
      try { localStorage.setItem(collapseKey, JSON.stringify([...collapsedTeams])); } catch {}
      rerender();
    },
    leadOf(sid, sessionMap, meetings) {
      for (const t of teams.values()) if (this.membersOf(t.leadSid, sessionMap, meetings).includes(sid)) return t.leadSid;
      return null;
    },
    // 同一会话在多队有记录（被移动过）时取还在队的那条，编号才对得上现在的上级。
    memberInfo(sid) {
      let found = null;
      for (const t of teams.values()) for (const m of t.members || []) {
        if (!m || m.sid !== sid || left(m)) continue;
        if (!found || (found.status === 'dismissed' && m.status !== 'dismissed')) found = m;
      }
      return found;
    },
    signature(id, sessionMap, meetings) {
      const t = teams.get(id);
      const n = treeNodes.get(id);
      // 树节点的五态、细分与一句话进签名：后端推来新树时侧栏不走「没变化」的捷径。
      const tree = n ? '|T' + [n.state5, n.detail, n.oneLine, n.waitNote, this.treeChildren(id).join(',')].join('|') : '';
      const mine = this.memberInfo(id);
      const warning = modelWarning(mine);
      const proof = warning ? '|' + [warning, mine.model, mine.replyModel].join('|') : '';
      if (t) return 'L' + (mine ? mine.memberId + mine.status : '') + t.members.map(m => m.sid + m.status + (m.dismissReason || '')).join(',')
        + ':' + this.membersOf(id, sessionMap, meetings).join(',') + (pendingPlan(id) ? ':P' : '')
        + (this.isCollapsed(id) ? ':C' : ':E') + tree + proof;
      return mine ? 'M' + mine.memberId + mine.status + tree + proof : tree;
    },
    // 会话栏 S2：折叠键放行首、标签放标题后，所以分开给。负责人不再写「负责人」字样（粗体 + 折叠键表示），待批准照旧。
    rowTagParts(id, sessionMap, meetings) {
      const count = this.membersOf(id, sessionMap, meetings).length;
      const collapsed = this.isCollapsed(id);
      const toggle = count ? `<button type="button" class="team-collapse-toggle" data-team-toggle="${esc(id)}" data-sidebar-control="team:${esc(id)}" aria-expanded="${!collapsed}" aria-label="${collapsed ? '展开' : '折叠'} ${count} 个团队成员" title="负责人：${collapsed ? '展开' : '折叠'} ${count} 个成员（不影响后台工作）">${collapsed ? '▸' : '▾'}</button>` : '';
      const plan = pendingPlan(id);
      if (plan) return { toggle, hidden: count && collapsed ? count : 0, tags: `<button type="button" class="team-pending-badge" data-team-approve="${esc(id)}" title="负责人提交了招人计划（${plan.members.length} 人），点开批准或驳回">待批准</button>` };
      // 中层负责人：S2 行里同样带它在上级队里的编号（mN）。
      if (count || (teams.get(id)?.members || []).some(m => !left(m))) return { toggle, tags: this.memberTagHtml(id), hidden: count && collapsed ? count : 0 };
      const m = this.memberInfo(id);
      return { toggle: '', tags: m ? `${memberIdTag(m)}${m.status === 'dismissed' ? '<span class="team-member-tag dismissed" title="已离队">已离队</span>' : ''}${m.sharedNote && m.status !== 'dismissed' ? `<span class="team-member-tag shared" title="${esc(m.sharedNote)}">共用</span>` : ''}` : '' };
    },
    // 负责人行标题后的标签；成员行标题前的编号。返回 HTML 片段。
    rowTagHtml(id, sessionMap, meetings) {
      const count = this.membersOf(id, sessionMap, meetings).length;
      const collapsed = this.isCollapsed(id);
      const toggle = count ? `<button type="button" class="team-collapse-toggle" data-team-toggle="${esc(id)}" data-sidebar-control="team:${esc(id)}" aria-expanded="${!collapsed}" aria-label="${collapsed ? '展开' : '折叠'} ${count} 个团队成员" title="${collapsed ? '展开' : '折叠'} ${count} 个成员（不影响后台工作）">${collapsed ? '▸' : '▾'}</button>` : '';
      const plan = pendingPlan(id);
      if (plan) return `${toggle}<button type="button" class="team-pending-badge" data-team-approve="${esc(id)}" title="负责人提交了招人计划（${plan.members.length} 人），点开批准或驳回">待批准</button>`;
      // 中层负责人（既是上级队里的成员、又有自己的队）：折叠键后面写它在上级队里的编号，不再写「负责人」（缩进后宽度留给标题，折叠键已表明它下面有人）。
      const mine = this.memberTagHtml(id);
      if ((teams.get(id)?.members || []).some(m => !left(m))) return toggle + (mine || '<span class="sl-orch-tag" title="负责人：下面挂着它招的成员会话">负责人</span>');
      return this.memberTagHtml(id, true);
    },
    // 成员编号小标签（m1 / m2…）。
    memberTagHtml(id, withShared = false) {
      const m = this.memberInfo(id);
      return m ? `${memberIdTag(m)}${withShared && m.sharedNote && m.status !== 'dismissed' ? `<span class="team-member-tag shared" title="${esc(m.sharedNote)}">共用</span>` : ''}` : '';
    },
    openApproval,
  };

  // 侧栏在按下时捕获指针、松开时切换会话（session-list-renderer.js），点击事件就到不了角标；
  // 在捕获阶段先截住角标上的按下，侧栏不接手，随后的 click 落在角标本身。
  for (const type of ['pointerdown', 'mousedown', 'keydown']) document.addEventListener(type, event => {
    if (event.target && event.target.closest && event.target.closest('[data-team-approve], [data-team-toggle]')) event.stopPropagation();
  }, true);
  document.addEventListener('click', event => {
    const btn = event.target && event.target.closest && event.target.closest('[data-team-approve], [data-team-toggle]');
    if (!btn) return;
    event.preventDefault(); event.stopPropagation();
    if (btn.dataset.teamToggle) window.__teamUi.setCollapsed(btn.dataset.teamToggle, !window.__teamUi.isCollapsed(btn.dataset.teamToggle));
    else openApproval(btn.dataset.teamApprove);
  }, true);

  async function accounts() {
    const r = await ipcRenderer.invoke('team:accounts');
    if (!r?.ok) throw Error(r?.error || '号池读取失败');
    return { rows: r.result.rows || [], backends: r.result.backends || [], sources: r.result.sources || [] };
  }
  // 成员后端的显示名（R58b：公司版组队成员可用 Claude Code、Codex）。
  const KIND_LABELS = { codeagent: 'CodeAgent', claude: 'Claude Code', codex: 'Codex', 'deepseek-acp': 'DSH' };
  const kindLabel = kind => KIND_LABELS[kind] || kind || 'CodeAgent';
  const isCodeAgentMember = kind => !kind || kind === 'codeagent';
  function accountText(a) {
    return `${a.label || a.id} · ${a.activeSessions || 0} 个会话${a.usable ? '' : ' · ' + (a.unavailableReason || '暂不可用')}`;
  }
  function accountShortText(a) {
    const label = String(a.label || a.id);
    const parts = label.match(/^(.*?)（(.*)）$/);
    const who = parts ? parts[1] : label;
    const tail = who.includes('*') ? (who.replace(/^.*\*+/, '') || who.slice(-4)) : who.slice(-4);
    return `${parts ? parts[2] + ' · ' : ''}${tail} · ${a.usable ? '可用' : (a.unavailableReason || '不可用')}`;
  }

  function updatePlanSummary(opened, accountOptions = [], backends = []) {
    const selected = [...opened.querySelectorAll('[data-team-account]')].map(sel => sel.value).filter(Boolean);
    const models = new Map();
    opened.querySelectorAll('[data-team-model]').forEach(sel => {
      const accountSel = opened.querySelector(`[data-team-account="${sel.dataset.teamModel}"]`);
      const account = accountSel?.value, kind = accountSel?.dataset.teamKind;
      const model = sel.value || (isCodeAgentMember(kind) ? accountOptions.find(a => a.id === account)?.defaultModel || '沿用账号模型'
        : accountSel?.dataset.sourceDefault || backends.find(b => b.kind === kind)?.defaultModel || '沿用线路默认模型');
      models.set(model, (models.get(model) || 0) + 1);
    });
    const items = [...models].map(([model, count]) => `${model} × ${count}`);
    opened.querySelector('[data-team-summary-accounts]').textContent = `${new Set(selected).size} 个账号`;
    const modelSummary = opened.querySelector('[data-team-summary-models]');
    modelSummary.textContent = items.join(' / ');
    modelSummary.title = items.join('\n');
  }

  function closeModal() { if (modal) { modal.remove(); modal = null; } }
  async function openApproval(leadSid) {
    const plan = pendingPlan(leadSid);
    if (!plan) return;
    closeModal();
    const leadTitle = (typeof sessions !== 'undefined' && sessions.get && sessions.get(leadSid)?.title) || '负责人';
    modal = document.createElement('div');
    modal.className = 'team-modal-backdrop';
    modal.dataset.leadSid = leadSid;
    const memberRows = plan.members.map((m, i) => {
      const options = m.account ? `<option value="${esc(m.account)}" selected>${esc(m.account)}（正在读取账号…）</option>` : '';
      const [firstTask, ...taskRest] = String(m.task || '').split(/\r?\n/);
      return `<section class="team-member" style="--team-accent:var(${['--hw-brand', '--hw-tint-meet', '--hw-tint-assist'][i % 3]})">
        <div class="team-member-head"><span class="team-member-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.5" fill="currentColor"/><circle cx="17" cy="9" r="2.6" fill="currentColor"/><path d="M2 20c0-4 3-6 7-6s7 2 7 6zM16 14c3 0 6 1.6 6 5h-4" fill="currentColor"/></svg></span>
          <div class="team-member-heading"><b>${esc(m.role || m.title)}</b><div class="team-sub">${m.title && m.title !== m.role ? esc(m.title) + ' · ' : ''}${esc(kindLabel(m.kind))}</div></div><span class="team-col-no">${i + 1}</span></div>
        <div class="team-task"><strong>${esc(firstTask)}</strong>${taskRest.length ? '\n' + esc(taskRest.join('\n')) : ''}</div>
        <div class="team-workdir" title="${esc(m.cwd || '与负责人相同目录')}">${esc(m.cwd || '与负责人相同目录')}</div>
        <div class="team-member-fields"><label><span>账号</span><select data-team-account="${i}" data-team-kind="${esc(m.kind)}">${options}</select><div class="team-sub" data-team-account-hint="${i}" hidden></div></label>
          <label><span>模型</span><select data-team-model="${i}"><option value="${esc(m.model || '')}">${esc(m.model || '沿用账号模型')}</option></select><div class="team-sub" data-team-model-hint="${i}" hidden>模型权限未核实</div></label></div>
      </section>`;
    }).join('');
    modal.innerHTML = `<div class="team-modal" role="dialog" aria-modal="true" aria-label="批准招人计划">
      <header class="team-modal-head"><div><h3>负责人想招 ${plan.members.length} 位成员</h3><p class="team-goal">${esc(plan.goal)}</p><p class="team-sub" title="${esc(leadTitle)}">${esc(leadTitle)} · 批准后按下面的账号和模型开会话</p></div><button type="button" class="team-close" data-team-close aria-label="关闭审批">×</button></header>
      <div class="team-plan-summary" aria-label="计划摘要"><div><b>${plan.members.length} 位成员</b><span data-team-summary-accounts></span></div><p data-team-summary-models></p></div>
      <div class="team-modal-body"><div class="team-plan">${memberRows}</div></div>
      <div class="team-modal-foot"><label class="team-note">备注（可选，会转给负责人）<textarea rows="2" data-team-note></textarea></label><div class="team-error" hidden></div>
      <div class="team-actions">
        <button type="button" data-team-act="reject">驳回</button>
        <button type="button" class="primary" data-team-act="approve">批准并建 ${plan.members.length} 个会话</button>
      </div></div>
    </div>`;
    modal.addEventListener('click', async event => {
      if (event.target === modal) { closeModal(); return; }
      if (event.target.closest?.('[data-team-close]')) { closeModal(); return; }
      const act = event.target.closest && event.target.closest('[data-team-act]');
      if (!act) return;
      const approve = act.dataset.teamAct === 'approve';
      const edits = plan.members.map((_m, i) => { const sel = modal.querySelector(`[data-team-account="${i}"]`); return sel ? { account: sel.value,model:modal.querySelector(`[data-team-model="${i}"]`).value } : {}; });
      modal.querySelectorAll('button').forEach(b => { b.disabled = true; });
      // 建会话时按钮上读秒（2026-11-06 用户：等 CodeAgent 要看到等了多久）。
      const wait = require('./wait-progress');
      let stopTick = () => {};
      if (approve) {
        act.innerHTML = wait.waitHtml({ label: `正在建 ${plan.members.length} 个会话`, from: Date.now(), hint: '逐个开成员会话' });
        stopTick = wait.startWaitTicker(() => act);
      } else act.textContent = '正在驳回…';
      const r = await ipcRenderer.invoke('team:decide', { leadSid, planId: plan.id, approve, note: modal.querySelector('[data-team-note]').value, edits });
      stopTick();
      if (r && r.ok) { closeModal(); return; }
      const err = modal.querySelector('.team-error');
      err.hidden = false; err.textContent = (r && r.error) || '操作失败';
      modal.querySelectorAll('button').forEach(b => { b.disabled = false; });
      act.textContent = approve ? '批准' : '驳回';
    });
    modal.addEventListener('keydown', event => { if (event.key === 'Escape') closeModal(); });
    document.body.appendChild(modal);
    const opened = modal;
    updatePlanSummary(opened);
    modal.querySelector('[data-team-act="approve"]').disabled=true;
    accounts().then(({ rows: accountOptions, backends, sources }) => {
      if (modal !== opened) return;
      const selects = [...opened.querySelectorAll('select[data-team-account]')];
      if(!accountOptions.length && selects.some(sel => isCodeAgentMember(sel.dataset.teamKind)))throw Error('号池里还没有账号，请先在账号管理里添加账号。');
      const backendOf = sel => {
        const backend = backends.find(b => b.kind === sel.dataset.teamKind);
        const source = plan.members[Number(sel.dataset.teamAccount)]?.source;
        return source ? require('../core/coding-team-sources').forBackend(backend, sources, source) : backend;
      };
      const updateApproval = () => {
        opened.querySelector('[data-team-act="approve"]').disabled = selects
          .some(sel => isCodeAgentMember(sel.dataset.teamKind) ? !accountOptions.some(a => a.id === sel.value && a.usable) : !backendOf(sel)?.ready);
        updatePlanSummary(opened, accountOptions, backends);
      };
      // 负责人选择的来源随计划绑定。普通旧计划照旧显示启动中心的配置。
      selects.filter(sel => !isCodeAgentMember(sel.dataset.teamKind)).forEach(sel => {
        const i = sel.dataset.teamAccount, backend = backendOf(sel), model = opened.querySelector(`[data-team-model="${i}"]`);
        const chosen = model.value;
        if (plan.members[Number(i)]?.source) sel.dataset.sourceDefault = backend?.defaultModel || '';
        sel.innerHTML = `<option value="">${esc(backend ? '不点名账号 · ' + backend.routeLabel : '这台电脑上不可用')}</option>`;
        sel.value = ''; sel.disabled = true;
        const hint = opened.querySelector(`[data-team-account-hint="${i}"]`);
        hint.textContent = backend && !backend.ready ? (backend.unavailableReason || '没有就绪') : '';
        hint.hidden = !hint.textContent;
        opened.querySelector(`[data-team-model-hint="${i}"]`).hidden = true;
        const available = backend?.models || [];
        model.innerHTML = `<option value="">沿用线路默认模型${backend?.defaultModel ? ' · ' + esc(backend.defaultModel) : ''}</option>`
          + available.map(m => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
        if (chosen && !available.includes(chosen)) model.insertAdjacentHTML('beforeend', `<option value="${esc(chosen)}">${esc(chosen)}</option>`);
        model.value = chosen;
        model.addEventListener('change', () => updatePlanSummary(opened, accountOptions, backends));
      });
      selects.filter(sel => isCodeAgentMember(sel.dataset.teamKind)).forEach(sel => {
        const rows = accountOptions;
        if (!rows) return;
        const keep = sel.value;
        sel.innerHTML = rows.map(a => `<option value="${esc(a.id)}" title="${esc(accountText(a))}"${!a.usable?' disabled':''}>${esc(accountShortText(a))}</option>`).join('');
        if (keep && !rows.some(a => a.id === keep)) sel.insertAdjacentHTML('beforeend', `<option value="${esc(keep)}">${esc(keep)}（看板里没有这个账号）</option>`);
        sel.value = keep;
        {
          const model=modal.querySelector(`[data-team-model="${sel.dataset.teamAccount}"]`);
          const fill=initial=>{
            const row=rows.find(a=>a.id===sel.value),chosen=initial?model.value:'';
            sel.title = row ? accountText(row) : sel.value;
            const accountHint=modal.querySelector(`[data-team-account-hint="${sel.dataset.teamAccount}"]`);
            accountHint.textContent=row?.sharedNote||'';accountHint.hidden=!row?.sharedNote;
            modal.querySelector(`[data-team-model-hint="${sel.dataset.teamAccount}"]`).hidden=!row || row.modelsAuthoritative===true;
            const available=row?.models || [];
            model.innerHTML=`<option value="">沿用账号模型${row?.defaultModel?' · '+esc(row.defaultModel):''}</option>`+available.map(m=>`<option value="${esc(m)}">${esc(m)}</option>`).join('');
            if(chosen&&!available.includes(chosen))model.insertAdjacentHTML('beforeend',`<option value="${esc(chosen)}">${esc(chosen)}（需核对权限）</option>`);
            model.value=chosen;
          };
          fill(true);sel.addEventListener('change',()=>{fill(false);updateApproval();});
          model.addEventListener('change', () => updatePlanSummary(opened, accountOptions, backends));
        }
      });
      updateApproval();
    }).catch(error=>{if(modal!==opened)return;const e=modal.querySelector('.team-error');e.hidden=false;e.textContent=`${error.message} 处理后重新打开这份计划即可继续。`;});
    modal.querySelector('[data-team-act="approve"]').focus();
  }

  refresh();
})();
