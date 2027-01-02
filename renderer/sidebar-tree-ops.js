/* 多级负责人树 · 侧栏操作（2026-12-10）：
 *   ① Ctrl / Shift 点会话行多选（不打开会话）；普通单击照旧打开并清空多选；Esc 清空。进不了树的行（终端、群聊成员）照原样处理。
 *   ② 右键三项：新建负责人统筹所选（就地填标题和一句目标 → team:create-parent）、挂到负责人下面…（team:attach-sessions）、
 *      移到顶层（team:detach-session）。
 *   ③ 点下立刻有反馈：小面板里按钮变「正在…」并读秒，或右下角先出「正在…」提示；结束后成功带「撤销」，失败写人话原因。
 * 不做拖拽挂接（侧栏的行已经用原生拖放拖到目录上，两套拖动会互相抢）。校验以主进程为准，这里只做预筛和展示。
 * 纯逻辑（选择、撤销计划、结果文案）放在 createTreeOps 里导出，单测不需要 DOM。 */
'use strict';

function shortTitle(t) { const s = String(t || '会话').replace(/\s+/g, ' ').trim(); return s.length > 18 ? s.slice(0, 18) + '…' : s; }
// IPC 统一返回 { ok, result | error }；兼容直接返回结果对象的写法。
const resultOf = r => (r && r.result && typeof r.result === 'object' ? r.result : r) || {};
const NO_ANSWER = '组队服务没有回应：稍后再试；一直这样就重启 Hub 后再试';
// 给用户看的原因一律是中文人话；程序报的英文原文（如 No handler registered）不直接显示，放进 raw 给悬停看。
const human = text => /[\u4e00-\u9fff]/.test(String(text || ''));
function failure(r, fallback = NO_ANSWER) {
  const res = r && r.result && typeof r.result === 'object' ? r.result : null;
  const raw = String((r && r.error) || (res && (res.error || res.note)) || '').trim();
  return { ok: false, error: raw && human(raw) ? raw : fallback, raw: raw && !human(raw) ? raw : '' };
}
const caught = e => ({ ok: false, error: (e && e.message) || 'IPC 调用失败' });

function createTreeOps({ invoke, teamUi, titleOf, notify }) {
  const picked = new Set();
  let anchor = null;
  const reasonsOf = list => (list || []).map(x => `「${shortTitle(titleOf(x.sid))}」${x.reason || '不能挂'}`);
  const api = {
    picked,
    clear() { const had = picked.size > 0; picked.clear(); anchor = null; return had; },
    toggle(id) { if (picked.has(id)) picked.delete(id); else picked.add(id); anchor = id; },
    // visible：当前侧栏按顺序可见的会话 id；Shift 从上次点的行连选到这一行（含两端）。
    range(id, visible) {
      const b = visible.indexOf(id);
      if (b < 0) return;
      const a = anchor && visible.includes(anchor) ? visible.indexOf(anchor) : b;
      for (const k of visible.slice(Math.min(a, b), Math.max(a, b) + 1)) picked.add(k);
      if (!anchor) anchor = id;
    },
    // 右键一行：它在多选里就操作整组，否则只操作它自己（并把多选换成它）。
    selectionFor(id) {
      if (!picked.has(id)) { picked.clear(); picked.add(id); anchor = id; }
      return [...picked];
    },
    // 「挂到负责人下面…」的候选：现有负责人里，不在所选里、不在所选的子树里、挂上去不超过 3 级的。最终以主进程校验为准。
    attachCandidates(ids, allIds) {
      const sub = new Set(ids.flatMap(id => [id, ...(teamUi.descendantsOf?.(id) || [])]));
      const h = Math.max(1, ...ids.map(id => teamUi.heightOf?.(id) || 1));
      return allIds.filter(id => teamUi.isLead?.(id) && !sub.has(id) && (teamUi.depthOf?.(id) || 1) + h <= 3);
    },
    // 返回 { ok, error? }：error 是给小面板就地显示的人话原因。
    async attach(parentSid, ids) {
      ids = ids.filter(id => id && id !== parentSid);
      if (!ids.length) return { ok: false, error: '没有可挂的会话' };
      const before = new Map(ids.map(id => [id, teamUi.parentOf?.(id) || null]));
      let r;
      try { r = await invoke('team:attach-sessions', { parentSid, sids: ids }); } catch (e) { r = caught(e); }
      if (!r || !r.ok) return failure(r);
      const res = resultOf(r);
      const attached = res.attached || [], warnings = res.warnings || [];
      const reasons = reasonsOf(res.rejected);
      // 后端没抛错但整体失败（{ ok:false, rejected, note }）：一个都没挂上，就地写原因。
      if (!attached.length) { const f = failure(r, '这些会话已经在它下面了'); return { ok: false, error: reasons.join('\n') || f.error, raw: f.raw }; }
      try { if (teamUi.isCollapsed?.(parentSid)) teamUi.setCollapsed?.(parentSid, false); } catch {}
      notify({ title: `已把 ${attached.length} 个会话挂到「${shortTitle(titleOf(parentSid))}」下`,
        text: [...warnings, ...(reasons.length ? ['另有 ' + reasons.length + ' 个没挂上：' + reasons.join('；')] : [])].join('\n'),
        undo: api.undoPlan(attached, before) });
      return { ok: true };
    },
    async detach(ids) {
      const moving = ids.filter(id => teamUi.parentOf?.(id));
      if (!moving.length) { notify({ title: '已经在顶层', text: '所选会话本来就是独立的顶层会话' }); return { ok: true }; }
      const before = new Map(moving.map(id => [id, teamUi.parentOf(id)]));
      notify({ level: 'info', title: `正在把 ${moving.length} 个会话移到顶层…`, text: '', progress: true });
      const done = [], failed = [];
      for (const sid of moving) {
        let r;
        try { r = await invoke('team:detach-session', { sid }); } catch (e) { r = caught(e); }
        if (r && r.ok && resultOf(r).ok !== false) done.push(sid); else failed.push(`「${shortTitle(titleOf(sid))}」${failure(r, '没移动').error}`);
      }
      if (!done.length) { notify({ level: 'error', title: '没移到顶层', text: failed.join('\n') }); return { ok: false, error: failed.join('\n') }; }
      notify({ title: `已把 ${done.length} 个会话移到顶层`, text: failed.length ? '另有 ' + failed.length + ' 个没移动：' + failed.join('；') : '', undo: api.undoPlan(done, before) });
      return { ok: true };
    },
    async createParent({ title, goal, ids, kind }) {
      let r;
      const chosenKind = typeof kind === 'string' ? kind.trim() : '';
      const payload = chosenKind ? { title, goal, sids: ids, kind: chosenKind } : { title, goal, sids: ids };
      try { r = await invoke('team:create-parent', payload); } catch (e) { r = caught(e); }
      if (!r || !r.ok) return failure(r);
      const res = resultOf(r);
      const newSid = res.sessionId || res.sid || res.parentSid || null;
      // 预检全被拒时后端返回 { ok:false, attached:[], rejected, note }、没有建会话：不能报成功。
      if (res.ok === false || !newSid) {
        const reasons = reasonsOf(res.rejected);
        const f = failure(r, '没建成负责人');
        return { ok: false, error: [f.error, ...reasons].join('\n'), raw: f.raw };
      }
      try { if (newSid && teamUi.isCollapsed?.(newSid)) teamUi.setCollapsed?.(newSid, false); } catch {}
      const rejected = reasonsOf(res.rejected);
      notify({ title: `已新建负责人「${shortTitle(title)}」，统筹 ${(res.attached || ids).length} 个会话`,
        text: [...(res.warnings || []), ...(rejected.length ? ['另有 ' + rejected.length + ' 个没挂上：' + rejected.join('；')] : []), '接管简报已发给它'].join('\n') });
      return { ok: true, sessionId: newSid };
    },
    // 撤销 = 逐个移回原上级（原来在顶层的就移回顶层），按原上级分组调用。
    undoPlan(ids, before) {
      const groups = new Map();
      for (const id of ids) { const p = before.get(id) || null; if (!groups.has(p)) groups.set(p, []); groups.get(p).push(id); }
      return async () => {
        notify({ title: `正在撤销，把 ${ids.length} 个会话移回原处…`, text: '', progress: true });
        const bad = [];
        for (const [p, list] of groups) {
          if (p) {
            const r = await invoke('team:attach-sessions', { parentSid: p, sids: list }).catch(() => null);
            // 只把没回去的算失败：已在原上级下（后端不再列进 attached）也算回去了。
            const res = r && r.ok ? resultOf(r) : null;
            const rejected = new Set((res?.rejected || []).map(x => x.sid));
            for (const sid of list) if (!res || res.ok === false && !(res.attached || []).includes(sid) || rejected.has(sid)) bad.push(sid);
          } else for (const sid of list) { const r = await invoke('team:detach-session', { sid }).catch(() => null); if (!r || !r.ok || resultOf(r).ok === false) bad.push(sid); }
        }
        notify(bad.length ? { level: 'error', title: '撤销没有全部完成', text: bad.map(id => '「' + shortTitle(titleOf(id)) + '」').join('、') + ' 没移回原处' }
          : { title: '已撤销，移回原处' });
      };
    },
  };
  return api;
}

function mountSidebarTree(win) {
  const doc = win.document;
  const listEl = doc.getElementById('session-list');
  if (!listEl || win.__sidebarTree) return win.__sidebarTree || null;
  if (doc.head && !doc.querySelector('link[data-sidebar-tree]')) {
    const link = doc.createElement('link'); link.rel = 'stylesheet'; link.href = 'sidebar-tree.css'; link.dataset.sidebarTree = '1';
    doc.head.appendChild(link);
  }
  const { ipcRenderer } = require('electron');
  const feedback = require('./ui-feedback');
  const teamUi = () => win.__teamUi || {};
  // eslint-disable-next-line no-undef
  const sessionsMap = () => { try { return typeof sessions !== 'undefined' ? sessions : null; } catch { return null; } };
  const titleOf = id => { const s = sessionsMap()?.get?.(id); return (s && s.title) || id; };
  const notify = ({ level, title, text, undo, progress, detail }) => feedback.showHubNotice({ document: doc, key: 'sidebar-tree', level: level || 'info', title, text, detail: detail || undefined,
    timeoutMs: progress ? 60000 : level === 'error' ? 12000 : 8000, actions: undo ? [{ label: '撤销', primary: true, onClick: undo }] : [] });
  const proxy = new Proxy({}, { get: (_t, k) => { const v = teamUi()[k]; return typeof v === 'function' ? v.bind(teamUi()) : v; } });
  // 隔离测试实例可指定新负责人的会话类型（PowerShell，不登录 AI）；正式界面不传，后端默认 CodeAgent。
  const ops = createTreeOps({ invoke: (ch, a) => ipcRenderer.invoke(ch, ch === 'team:create-parent' && win.__hubE2E?.treeParentKind ? { ...a, kind: win.__hubE2E.treeParentKind } : a),
    teamUi: proxy, titleOf, notify });

  const ROW = '.session-item[data-session-id]';
  const rowOf = el => el?.closest?.(ROW) || null;
  const visibleIds = () => [...listEl.querySelectorAll(ROW)].filter(e => e.getClientRects().length).map(e => e.dataset.sessionId);
  // 组队功能关着的发行版：不多选、右键不出这三项。
  const enabled = (() => { try { return require('../core/distribution').featureEnabled('leadTeam') !== false; } catch { return true; } })();
  const groupMember = id => { try { return Object.values((typeof meetings !== 'undefined' && meetings) || {}).some(m => (m.subSessions || []).includes(id)); } catch { return false; } }; // eslint-disable-line no-undef
  const { isBackgroundPurpose } = (() => { try { return require('../core/session-background-purpose'); } catch { return { isBackgroundPurpose: () => false }; } })();
  // 后台任务、助理类专用会话不进树：直接用组队后端同一份判定（core/team-tree-state.js specialSessionReason）。
  const { specialSessionReason } = require('../core/team-tree-state');
  // 终端会话不进树；隔离测试实例（CLAUDE_HUB_E2E=1，后端同样放行）里用 PowerShell 会话走通真实后端，不登录 AI。
  const terminalOk = () => !!win.__hubE2E;
  const treeable = id => {
    if (!enabled) return false;
    const s = sessionsMap()?.get?.(id);
    return !!s && !s.readOnly && (terminalOk() || !/powershell|terminal|cmd/i.test(String(s.kind || ''))) && !s.meetingId && !groupMember(id)
      && !isBackgroundPurpose(s.purpose) && !specialSessionReason(s, id);
  };
  function paint() {
    // 已关掉、已进群聊的会话从多选里剔掉。
    for (const id of [...ops.picked]) if (!treeable(id)) ops.picked.delete(id);
    for (const el of listEl.querySelectorAll('.tree-picked')) if (!ops.picked.has(el.dataset.sessionId)) el.classList.remove('tree-picked');
    for (const id of ops.picked) for (const el of listEl.querySelectorAll(`.session-item[data-session-id="${CSS.escape(id)}"]`)) el.classList.add('tree-picked');
    listEl.classList.toggle('has-tree-picked', ops.picked.size > 0);
  }
  let paintQueued = false;
  new win.MutationObserver(() => { if (paintQueued || !ops.picked.size) return; paintQueued = true; Promise.resolve().then(() => { paintQueued = false; paint(); }); })
    .observe(listEl, { childList: true, subtree: true });

  // ① 多选：在侧栏自己的导航（冒泡阶段按下即捕获指针）之前截住带 Ctrl / Shift 的点击；进不了树的行放行。
  const modified = e => e.button === 0 && (e.ctrlKey || e.metaKey || e.shiftKey);
  listEl.addEventListener('pointerdown', e => {
    // 会话栏多选（renderer/sidebar-s2.js，S2 与原版布局都装）管着时交给它，树操作从它的多选取所选（审查 P0-4：不再两套多选打架）。
    if (listEl.dataset.multiOwner === 's2') return;
    const row = modified(e) && rowOf(e.target) && !rowOf(e.target).classList.contains('s2-row') && rowOf(e.target);
    if (row) {
      const id = row.dataset.sessionId;
      if (!treeable(id)) return;
      e.preventDefault(); e.stopPropagation();
      if (e.shiftKey) ops.range(id, visibleIds().filter(treeable)); else ops.toggle(id);
      paint();
      return;
    }
    // 普通单击：照常打开会话，并清掉多选。
    if (e.button === 0 && ops.picked.size && rowOf(e.target)) { ops.clear(); paint(); }
  }, true);
  for (const type of ['click', 'mousedown', 'mouseup']) listEl.addEventListener(type, e => { if (listEl.dataset.multiOwner === 's2') return; const row = modified(e) && rowOf(e.target); if (row && !row.classList.contains('s2-row') && treeable(row.dataset.sessionId)) { e.preventDefault(); e.stopPropagation(); } }, true);
  // Esc：先关就地小面板（焦点不一定在面板里），再按一次清空多选。
  doc.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (pop) { closePop(); return; }
    if (ops.picked.size) { ops.clear(); paint(); }
  });

  // ② 右键：context-menus.js 打开菜单前问一下要显示哪几项，点了再交回这里。小面板非模态、不遮罩，Esc 或点别处关闭。
  let pop = null;
  const closePop = () => { pop?.remove(); pop = null; };
  doc.addEventListener('mousedown', e => { if (pop && !pop.contains(e.target)) closePop(); }, true);
  function placePop(el, x, y) {
    doc.body.appendChild(el);
    const r = el.getBoundingClientRect();
    el.style.left = Math.max(8, Math.min(x, win.innerWidth - r.width - 8)) + 'px';
    el.style.top = Math.max(8, Math.min(y, win.innerHeight - r.height - 8)) + 'px';
  }
  // 按钮读秒：超过 2 秒也看得出在做哪一步、等了多久。返回停止函数。
  function ticking(btn, label, hint) {
    const t0 = Date.now();
    const tick = () => { btn.textContent = `${label} ${Math.round((Date.now() - t0) / 1000)} 秒${hint ? '（' + hint + '）' : ''}`; };
    tick(); const timer = win.setInterval(tick, 1000);
    return () => win.clearInterval(timer);
  }
  function openAttachPicker(ids, x, y) {
    closePop();
    const all = [...(sessionsMap()?.keys?.() || [])];
    const cands = ops.attachCandidates(ids, all);
    const el = doc.createElement('div'); el.className = 'tree-pop context-menu'; el.setAttribute('role', 'menu');
    el.innerHTML = `<div class="tree-pop-sub">挂到负责人下面（已选 ${ids.length} 个）</div>`
      + (cands.length ? cands.map(id => `<button type="button" class="context-menu-item" data-tree-parent="${String(id).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))}"></button>`).join('')
        : '<div class="tree-pop-empty">还没有能挂的负责人：先用「新建负责人统筹所选」建一个</div>')
      + '<p class="tree-pop-error" role="alert" hidden></p>';
    el.querySelectorAll('[data-tree-parent]').forEach(b => { b.textContent = shortTitle(titleOf(b.dataset.treeParent)); b.title = titleOf(b.dataset.treeParent); });
    const err = el.querySelector('.tree-pop-error');
    el.addEventListener('click', async e => {
      const b = e.target.closest('[data-tree-parent]');
      if (!b || b.disabled) return;
      el.querySelectorAll('[data-tree-parent]').forEach(x => { x.disabled = true; });
      err.hidden = true;
      const name = b.textContent;
      const stop = ticking(b, '正在挂接…');
      let r;
      try { r = await ops.attach(b.dataset.treeParent, ids); } finally { stop(); }
      if (r && r.ok) { if (pop === el) closePop(); ops.clear(); paint(); return; }
      // 面板在等待中被关掉了：失败改用右下角提示，保证有终态。
      if (pop !== el) { notify({ level: 'error', title: '没挂上', text: (r && r.error) || '没挂上', detail: r && r.raw }); return; }
      b.textContent = name;
      el.querySelectorAll('[data-tree-parent]').forEach(x => { x.disabled = false; });
      err.textContent = (r && r.error) || '没挂上'; err.title = (r && r.raw) || ''; err.hidden = false;
    });
    el.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); closePop(); } });
    pop = el;
    placePop(el, x, y);
  }
  function openNewParent(ids, x, y) {
    closePop();
    const { normalizeLeadKindOptions } = require('./groupchat-collab-helpers');
    const form = doc.createElement('form'); form.className = 'tree-pop tree-new-parent';
    form.innerHTML = `<div class="tree-pop-sub">新建负责人统筹 ${ids.length} 个会话</div><div class="tree-pop-names"></div>
      <label>标题<input name="title" maxlength="40" placeholder="例如：接口联调总负责"></label>
      <label>一句目标<input name="goal" placeholder="它接手后要达成什么"></label>
      <label>工具<select name="kind" aria-label="负责人使用工具"><option value="">CodeAgent（默认）</option></select></label>
      <p class="tree-pop-error" role="alert" hidden></p>
      <div class="tree-pop-actions"><button type="button" data-act="cancel">取消</button><button type="submit" class="primary">新建并挂上</button></div>`;
    const names = form.querySelector('.tree-pop-names');
    names.textContent = ids.map(id => shortTitle(titleOf(id))).join('、'); names.title = ids.map(titleOf).join('\n');
    const kindSelect = form.querySelector('[name=kind]');
    void Promise.resolve(ipcRenderer.invoke('team:lead-kinds'))
      .catch(() => ipcRenderer.invoke('team:member-kinds').catch(() => null))
      .then(res => {
        if (pop !== form || !kindSelect) return;
        const listed = res?.ok && Array.isArray(res.result) ? res.result : [];
        const opts = normalizeLeadKindOptions(listed);
        const cur = kindSelect.value;
        kindSelect.replaceChildren(...opts.map(item => {
          const opt = doc.createElement('option');
          opt.value = item.kind === 'codeagent' ? '' : item.kind;
          opt.textContent = item.kind === 'codeagent' ? `${item.label}（默认）` : item.label;
          if (item.routeLabel) opt.title = item.routeLabel;
          return opt;
        }));
        if ([...kindSelect.options].some(o => o.value === cur)) kindSelect.value = cur;
      })
      .catch(() => {});
    const submit = form.querySelector('[type=submit]'), err = form.querySelector('.tree-pop-error');
    form.querySelector('[data-act=cancel]').addEventListener('click', closePop);
    form.addEventListener('input', () => { if (!submit.disabled) err.hidden = true; });
    form.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); closePop(); } });
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (submit.disabled) return;
      const title = form.querySelector('[name=title]').value.trim(), goal = form.querySelector('[name=goal]').value.trim();
      const kind = kindSelect ? String(kindSelect.value || '').trim() : '';
      if (!title || !goal) { err.textContent = !title ? '先写个标题' : '写一句目标：新负责人按它开工'; err.hidden = false; return; }
      submit.disabled = true; err.hidden = true;
      // 建会话通常 5–15 秒：按钮上读秒，不让人以为没反应。
      const stop = ticking(submit, '正在新建…', '通常 5–15 秒');
      let r;
      try { r = await ops.createParent(kind ? { title, goal, ids, kind } : { title, goal, ids }); } finally { stop(); }
      if (r && r.ok) { if (pop === form) closePop(); ops.clear(); paint(); return; }
      // 面板在等待中被关掉了（取消、Esc、点别处）：失败改用右下角提示，保证有终态。
      if (pop !== form) { notify({ level: 'error', title: '没建成负责人', text: (r && r.error) || '没建成', detail: r && r.raw }); return; }
      err.textContent = (r && r.error) || '没建成'; err.title = (r && r.raw) || ''; err.hidden = false;
      submit.disabled = false; submit.textContent = '重试';
    });
    pop = form;
    placePop(form, x, y);
    // 用户主动右键选的这一项，输入框就地出现，焦点给标题框。
    form.querySelector('[name=title]').focus();
  }
  const api = {
    ops, paint,
    picked: () => [...ops.picked],
    // 侧栏渲染每行时问一下是否在多选里：class 跟着新行走，原地复用节点（只同步属性）也不会丢高亮。
    isPicked: id => ops.picked.has(id),
    // context-menus.js：这一行能不能做树操作、所选几个（右键的行不在多选里时只算它自己）。
    menuState(id) {
      if (!treeable(id)) return { show: false, count: 0, hasParent: false };
      const ids = ops.picked.has(id) ? [...ops.picked] : [id];
      return { show: true, count: ids.length, hasParent: ids.some(x => teamUi().parentOf?.(x)) };
    },
    // S2 多选菜单直接给一组 id（所选由 S2 管）。只保留能进树的。
    openFor(action, ids, point = { x: 0, y: 0 }) {
      const list = (ids || []).filter(treeable);
      if (!list.length) { notify({ level: 'error', title: '所选会话不能进负责人树', text: '终端、群聊成员、后台任务和助理类会话不进树' }); return; }
      ops.clear(); for (const id of list) ops.picked.add(id); paint();
      api.menuAction(action, list[0], point);
    },
    canTree: ids => (ids || []).some(treeable),
    hasParent: ids => (ids || []).some(x => teamUi().parentOf?.(x)),
    menuAction(action, id, point = { x: 0, y: 0 }) {
      const ids = ops.selectionFor(id); paint();
      if (action === 'tree-attach-to') openAttachPicker(ids, point.x, point.y);
      else if (action === 'tree-detach') { ops.clear(); paint(); void ops.detach(ids); }
      else if (action === 'tree-new-parent') openNewParent(ids, point.x, point.y);
    },
  };
  win.__sidebarTree = api;
  return api;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.getElementById) {
  const go = () => { try { return mountSidebarTree(window); } catch (error) { console.warn('[sidebar-tree] 未加载：', error && error.message); return null; } };
  // 侧栏列表还没进 DOM 时等页面装完再挂一次。
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go, { once: true });
  else if (!go() && typeof window.addEventListener === 'function') window.addEventListener('load', go, { once: true });
}

module.exports = { createTreeOps, mountSidebarTree, shortTitle };
