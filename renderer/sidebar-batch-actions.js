'use strict';
// 侧栏批量删除与归档（2026-12-10，Issue #89「会话目录没有多选全选、没法批量删除」）。
// Ctrl+点击多选后（S2 与原版布局都有），侧栏底部出现一条操作条：已选 N 个 · 全选本目录 · 归档 · 删除… · ✕；
// 右键已选的行弹出的多选菜单里也有同样几项。
// - 删除：二次确认后逐个走主进程 delete-session { trash: true }——先把会话记录收进「最近删除」（30 天内可恢复，
//   core/meeting-trash.js trashSession），收不进去就这一个不删。群聊里的成员不在批量删除里（要在群里「移除成员」）。
// - 归档：走「一键归档」同一份归档记录（sidebar-archive.js archive），之后再有来往自动回到侧栏；
//   在跑、等你回复、未读、置顶的会话按原规则先留在侧栏。负责人或群聊的成员跟着负责人 / 群聊走，不单独归档。
// 每一步点下立刻有反馈：按钮变「正在删除 3/8…」，结束给一句结果；删除结果旁边带「打开最近删除」。

function createSidebarBatchActions({ document: doc = globalThis.document, ipcRenderer, getSessions = () => new Map(), getMeetings = () => ({}),
  folderEntityKey = () => null, sidebarArchive = null, listEl = null,
  getSelected = () => [], selectMany = () => {}, clearSelection = () => {}, dropSelection = () => {},
  isSelectMode = () => false, getVisibleIds = null,
  afterDeleted = () => {}, afterChange = () => {},
  confirm = async () => true, notify = () => {}, openTrash = () => {},
  teamUi = () => globalThis.window?.__teamUi || null, isBackground = () => false } = {}) {
  const titleOf = id => String(getSessions().get(id)?.title || '会话').slice(0, 40);
  const inMeeting = id => Object.values(getMeetings() || {}).some(m => (m?.subSessions || []).includes(id));
  const membersOf = id => { try { return teamUi()?.membersOf?.(id, getSessions(), getMeetings()) || []; } catch { return []; } };
  let busy = false;
  let bar = null;

  const visible = el => !!el && (!el.getClientRects || el.getClientRects().length > 0);
  function rowOf(id) {
    // 「助理」页里的副本、常驻助理占位不算（复核 r2 P1-3，与 sidebar-s2 的 selectable 同口径）。
    return [...(listEl?.querySelectorAll?.('.session-item[data-session-id]') || [])].find(r => r.dataset.sessionId === id && visible(r)
      && !r.closest?.('.sidebar-bg-section') && !r.classList?.contains?.('resident-placeholder')) || null;
  }
  // 只对看得见的行动手（没有列表元素时——单测——不做这道过滤）。
  const isShown = id => !listEl || !!rowOf(id);
  // 「全选本目录」：只在最后选中的那一行看得见、且在某个目录里时才有；只选这个目录里看得见的顶层会话行
  //（负责人下面展开的成员不算，置顶区、按时间排列、「助理」页都没有这个按钮——不越界选到别处，审查 P0-1）。
  function folderPeers(anchorId) {
    const row = anchorId ? rowOf(anchorId) : null;
    const scope = row?.closest?.('.sidebar-folder');
    if (!scope?.querySelectorAll || row.closest?.('.sidebar-group-children')) return [];
    return [...scope.querySelectorAll('.session-item[data-session-id]')]
      .filter(r => visible(r) && !r.classList.contains('resident-placeholder') && !r.closest?.('.sidebar-bg-section') && !r.closest?.('.sidebar-group-children'))
      .map(r => r.dataset.sessionId);
  }
  function selectAllInFolder(ids = getSelected()) {
    const peers = folderPeers(ids[ids.length - 1]);
    const add = peers.filter(id => !ids.includes(id));
    if (add.length) selectMany(add);
    return add.length;
  }

  async function deleteMany(ids = getSelected()) {
    if (busy) return { deleted: 0, busy: true };
    const all = [...new Set(ids)].filter(id => getSessions().has(id));
    // 看不见的（筛掉、折叠、切了页签）一律不删：确认框里列的就是要删的全部（审查 P0-1）。
    const hidden = all.filter(id => !isShown(id));
    const list = all.filter(id => isShown(id));
    const blocked = list.filter(inMeeting);
    const todo = list.filter(id => !blocked.includes(id));
    if (!todo.length) {
      notify(blocked.length ? '所选的都是群聊里的成员：请在群里用「移除成员」，或删除整个群聊。' : '没有可以删除的会话（所选的都不在当前列表里）。', 'error');
      return { deleted: 0 };
    }
    // 确认框列出要删的名字（最多 8 个，多了写「等 N 个」）。
    const shownNames = todo.slice(0, 8).map(id => `「${titleOf(id)}」`).join('、');
    const head = todo.length > 8 ? `把${shownNames}等 ${todo.length} 个会话移到「最近删除」？` : `把${shownNames}移到「最近删除」？`;
    const lines = [head, '会结束它们正在运行的进程；30 天内可以在侧栏的「最近删除」里恢复，恢复后直接回到左侧。'];
    // 负责人：它下面没一起选上的成员不会被删，会回到顶层，在跑的继续跑（审查 P1-5）。
    const leads = todo.filter(id => membersOf(id).length);
    const leftMembers = [...new Set(leads.flatMap(id => membersOf(id)).filter(m => !todo.includes(m)))];
    if (leads.length && leftMembers.length) lines.push(`其中 ${leads.length} 个是负责人，它们下面没选上的 ${leftMembers.length} 个成员不删，会回到顶层（在跑的继续跑）。`);
    if (blocked.length) lines.push(`另有 ${blocked.length} 个是群聊里的成员，不在这次删除里。`);
    if (hidden.length) lines.push(`另有 ${hidden.length} 个当前列表里看不见，不在这次删除里。`);
    let yes = false;
    try { yes = await confirm(lines.join('\n'), { title: `删除 ${todo.length} 个会话？`, acceptLabel: '移到最近删除', cancelLabel: '保留', danger: true }); }
    catch (error) { notify(`确认框没有打开（${error?.message || error}），什么都没删。`, 'error'); return { deleted: 0 }; }
    if (!yes) return { deleted: 0, cancelled: true };
    busy = true;
    const done = [], fails = [];
    try {
      for (let i = 0; i < todo.length; i++) {
        const id = todo[i];
        setBarBusy(`正在删除 ${i + 1}/${todo.length}…`);
        const session = getSessions().get(id);
        let result;
        try { result = await ipcRenderer.invoke('delete-session', { sessionId: id, trash: true }); }
        catch (error) { result = { ok: false, message: error?.message || String(error) }; }
        if (result?.ok) {
          done.push(id);
          try { afterDeleted(id, session); } catch (error) { console.warn('[sidebar-batch] 删除后清理失败：', error?.message); }
        }
        else fails.push(`「${titleOf(id)}」：${result?.message || '删除没有完成'}`);
      }
    } finally {
      busy = false;
      dropSelection(done);
      if (!fails.length) clearSelection();
      afterChange();
      setBarBusy('');
    }
    const parts = [];
    if (done.length) parts.push(`已把 ${done.length} 个会话移到「最近删除」，30 天内可以恢复`);
    if (fails.length) parts.push(`${fails.length} 个没删：${fails.join('；')}`);
    if (blocked.length) parts.push(`${blocked.length} 个群聊成员没动`);
    if (hidden.length) parts.push(`${hidden.length} 个看不见的没动`);
    notify(parts.join(String.fromCharCode(10)), fails.length ? 'error' : 'info', done.length ? [{ label: '打开最近删除', primary: true, onClick: () => openTrash() }] : []);
    return { deleted: done.length, fails, blocked: blocked.length };
  }

  async function archiveMany(ids = getSelected()) {
    if (busy) return { archived: 0, busy: true };
    if (!sidebarArchive || sidebarArchive.error?.()) { notify('归档记录现在读不到，没有归档。请稍后再试。', 'error'); return { archived: 0 }; }
    const list = [...new Set(ids)].filter(id => getSessions().has(id) && isShown(id));
    const keyed = list.map(id => [id, folderEntityKey(id)]).filter(([, key]) => !!key);
    const unkeyed = list.filter(id => !keyed.some(([k]) => k === id));
    // 不能单独归档的分开说原因：后台 / 助理类会话不归档；负责人或群聊的成员跟着负责人 / 群聊走（审查 P2-2）。
    const bg = unkeyed.filter(id => isBackground(getSessions().get(id)));
    const skipped = unkeyed.length - bg.length;
    if (!keyed.length) { notify(bg.length && !skipped ? '所选的是后台任务或助理会话，它们不进归档。' : '所选的都是负责人或群聊里的成员，它们跟着负责人 / 群聊一起归档，不能单独归档。', 'error'); return { archived: 0 }; }
    busy = true;
    setBarBusy('正在归档…');
    try { await sidebarArchive.archive(keyed.map(([, key]) => key)); }
    catch (error) { busy = false; setBarBusy(''); notify(`归档没有保存（${error?.message || error}），什么都没改。`, 'error'); return { archived: 0 }; }
    busy = false;
    clearSelection();
    afterChange();
    setBarBusy('');
    // 按原规则留在侧栏的（在跑、等你回复、未读、置顶）：重画后行还看得见的就是。
    const stay = keyed.filter(([id]) => rowOf(id)).length;
    const parts = [`已归档 ${keyed.length} 个会话，可在侧栏底部的归档里找回`];
    if (stay) parts.push(`其中 ${stay} 个正在跑、等你回复、未读或已置顶，先留在侧栏，之后再有来往也会自动回来`);
    if (skipped) parts.push(`${skipped} 个是负责人或群聊里的成员，跟着负责人 / 群聊走，没有单独归档`);
    if (bg.length) parts.push(`${bg.length} 个是后台任务或助理会话，不进归档`);
    notify(parts.join(String.fromCharCode(10)), 'info');
    return { archived: keyed.length, stay, skipped, background: bg.length };
  }

  // 多选菜单（右键已选的行）里的批量项；renderer.js 把它们插在「新建负责人统筹所选」前面。
  function menuItems(ids) {
    const more = folderPeers(ids[ids.length - 1]).filter(id => !ids.includes(id)).length;
    return [
      ...(more ? [{ label: `全选本目录（再加 ${more} 个）`, onClick: () => selectAllInFolder(ids) }] : []),
      { label: `归档所选（${ids.length}）`, onClick: () => void archiveMany(ids) },
      { label: `删除所选（${ids.length}）…`, danger: true, onClick: () => void deleteMany(ids) },
    ];
  }

  function visibleSelectableIds() {
    if (typeof getVisibleIds === 'function') return getVisibleIds().filter(id => getSessions().has(id));
    if (!listEl?.querySelectorAll) return [];
    return [...listEl.querySelectorAll('.session-item[data-session-id]')]
      .filter(r => visible(r) && !r.classList?.contains?.('resident-placeholder') && !r.closest?.('.sidebar-bg-section') && !r.closest?.('.sidebar-group-children'))
      .map(r => r.dataset.sessionId);
  }
  function selectAllVisible(ids = getSelected()) {
    const all = visibleSelectableIds();
    const add = all.filter(id => !ids.includes(id));
    if (add.length) selectMany(add);
    return add.length;
  }

  // 底部操作条：有多选或进入多选模式时出现，没有就隐藏（静态节点，不跑定时器）。
  function mountBar(afterEl) {
    if (bar || !afterEl?.parentNode) return bar;
    bar = doc.createElement('div');
    bar.id = 'sidebar-batch-bar'; bar.className = 'sidebar-batch-bar'; bar.hidden = true;
    bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', '多选操作');
    bar.innerHTML = '<div class="sbb-head"><span class="sbb-count" role="status"></span>'
      + '<button type="button" class="sbb-btn sbb-x" data-batch="clear" title="退出多选（Esc）" aria-label="退出多选">✕</button></div>'
      + '<div class="sbb-acts"><button type="button" class="sbb-btn" data-batch="all" title="把这个目录里看得见的会话都选上">全选本目录</button>'
      + '<button type="button" class="sbb-btn" data-batch="all-visible" title="选中当前列表里看得见的全部会话" hidden>全选</button>'
      + '<button type="button" class="sbb-btn" data-batch="archive" title="收进归档；再有来往会自动回到侧栏">归档</button>'
      + '<button type="button" class="sbb-btn danger" data-batch="delete" title="移到「最近删除」，30 天内可恢复">删除…</button></div>';
    afterEl.parentNode.insertBefore(bar, afterEl.nextSibling);
    bar.addEventListener('click', event => {
      const act = event.target?.closest?.('[data-batch]')?.dataset.batch;
      if (!act || busy) return;
      event.preventDefault();
      const ids = getSelected();
      if (act === 'all') selectAllInFolder(ids);
      else if (act === 'all-visible') selectAllVisible(ids);
      else if (act === 'archive') void archiveMany(ids);
      else if (act === 'delete') void deleteMany(ids);
      else if (act === 'clear') clearSelection();
    });
    return bar;
  }
  function setBarBusy(text) {
    if (!bar) return;
    for (const b of bar.querySelectorAll('button')) b.disabled = !!text;
    if (text) bar.querySelector('.sbb-count').textContent = text;
    else update(getSelected());
  }
  function update(ids = getSelected()) {
    if (!bar || busy) return;
    const mode = !!isSelectMode();
    bar.hidden = !ids.length && !mode;
    if (bar.hidden) return;
    bar.querySelector('.sbb-count').textContent = ids.length ? `已选 ${ids.length} 个会话` : '多选模式 · 点选会话';
    const moreFolder = ids.length > 0 && folderPeers(ids[ids.length - 1]).some(id => !ids.includes(id));
    const allBtn = bar.querySelector('[data-batch="all"]');
    if (allBtn) allBtn.hidden = !moreFolder;
    const allVisibleBtn = bar.querySelector('[data-batch="all-visible"]');
    const moreVisible = !moreFolder && mode && visibleSelectableIds().some(id => !ids.includes(id));
    if (allVisibleBtn) allVisibleBtn.hidden = !moreVisible;
    const archiveBtn = bar.querySelector('[data-batch="archive"]');
    const deleteBtn = bar.querySelector('[data-batch="delete"]');
    if (archiveBtn) archiveBtn.disabled = !ids.length;
    if (deleteBtn) deleteBtn.disabled = !ids.length;
  }

  return { deleteMany, archiveMany, selectAllInFolder, selectAllVisible, menuItems, mountBar, update, isBusy: () => busy };
}

module.exports = { createSidebarBatchActions };
