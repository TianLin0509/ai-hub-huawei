'use strict';

// 侧栏拖拽归类：把会话、群聊或团队整行拖到目录上（或拖到「＋ 新建目录」上先建再放）。
// 保存走的是右键「移动到目录」同一条路径；侧栏会原地复用节点，所以事件统一挂在列表容器上。
const DRAG_TYPE = 'application/x-hub-sidebar-entity';

// sessionDrop（会话栏 S2，可选）：把会话拖到另一个会话上 = 挂到它下面当成员（多选时一起挂）。
//   { canDrop(dragId, targetId) → bool, drop(dragId, targetId) → Promise }；不给就和原来一样只认目录。
function attachSidebarFolderDrag({ listEl, sidebarFolders, folderEntityKey, notify = () => {}, sessionDrop = null }) {
  let dragging = null, marked = null;
  const mark = node => {
    if (marked && marked !== node) marked.classList.remove('drop-target');
    marked = node || null;
    if (marked) marked.classList.add('drop-target');
  };
  const finish = () => {
    mark(null);
    listEl.classList.remove('folder-dragging');
    listEl.classList.remove('folder-return-empty');
    dragging = null;
  };
  function targetOf(event) {
    const row = sessionDrop ? event.target?.closest?.('.session-item[data-session-id]') : null;
    // 只有能挂成员的会话（CodeAgent 负责人）才截下来；其余会话行照旧落到它所在的目录（S2 审查 P0-3）。
    if (row && dragging.id && row.dataset.sessionId !== dragging.id && sessionDrop.canDrop(dragging.id, row.dataset.sessionId)) {
      return { node: row, sessionId: row.dataset.sessionId };
    }
    const create = event.target?.closest?.('[data-folder-create]');
    if (create) return { node: create, create: true };
    const back = dragging.from && event.target?.closest?.('[data-folder-return]');
    if (back) return { node: back, folderId: null };
    const folder = event.target?.closest?.('.sidebar-folder');
    if (!folder || folder.dataset.sidebarFolder === 'grouped') return null; // 自动分组不是用户目录，不接收拖放
    // 按工作目录自动归拢的组（2026-12-18）：拖到这里 = 回未分类，之后按工作目录自动归组
    const folderId = ['unclassified', 'auto'].includes(folder.dataset.sidebarFolder) ? null : folder.dataset.sidebarFolder;
    return folderId === dragging.from ? null : { node: folder, folderId };
  }
  async function move(key, target, dragId) {
    try {
      if (target.sessionId) return void await sessionDrop.drop(dragId, target.sessionId);
      if (!target.create) return void await sidebarFolders.assign(key, target.folderId);
      const before = new Set(sidebarFolders.getState().folders.map(folder => folder.id));
      await sidebarFolders.showCreate();
      const created = sidebarFolders.getState().folders.find(folder => !before.has(folder.id));
      if (created) await sidebarFolders.assign(key, created.id);
    } catch (error) { notify(error.message); }
  }
  listEl.addEventListener('dragstart', event => {
    const row = event.target?.closest?.('.session-item');
    const id = row?.dataset.sessionId || row?.dataset.meetingId;
    const key = id && !sidebarFolders.error() ? folderEntityKey(id) : null;
    if (!key) { event.preventDefault(); return; }
    const assigned = sidebarFolders.getState().assignments[key];
    dragging = { key, id: row?.dataset.sessionId || '', from: sidebarFolders.getState().folders.some(folder => folder.id === assigned) ? assigned : null };
    event.dataTransfer.setData(DRAG_TYPE, key);
    event.dataTransfer.effectAllowed = 'move';
    // 所有行已归类时，空的未分类组不会渲染。只在从手建目录拖出时恢复原落点。
    if (dragging.from && !listEl.querySelector?.('.sidebar-folder[data-sidebar-folder="unclassified"], .sidebar-folder[data-sidebar-folder="auto"]')) {
      listEl.classList.add('folder-return-empty');
    } else listEl.classList.remove('folder-return-empty');
    listEl.classList.add('folder-dragging');
  });
  // 拖动时贴近列表上下边缘就自动滚动（Issue #61：拖不到屏幕外的目录）。dragover 在拖动期间本来就持续触发，
  // 指针停在边缘也会一直来，所以不另起定时器；越靠边滚得越快。
  const EDGE = 44, MAX_STEP = 18;
  function edgeScroll(event) {
    const box = listEl.getBoundingClientRect?.();
    const y = Number(event.clientY);
    if (!box || !Number.isFinite(y) || !(box.height > EDGE * 2)) return;
    const depth = y < box.top + EDGE ? -(box.top + EDGE - y) : y > box.bottom - EDGE ? y - (box.bottom - EDGE) : 0;
    if (depth) listEl.scrollTop += Math.sign(depth) * Math.max(2, Math.round(MAX_STEP * Math.min(1, Math.abs(depth) / EDGE)));
  }
  listEl.addEventListener('dragover', event => {
    if (!dragging) return;
    edgeScroll(event);
    const target = targetOf(event);
    mark(target?.node);
    if (!target) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  });
  listEl.addEventListener('dragleave', event => {
    if (dragging && !listEl.contains?.(event.relatedTarget)) mark(null);
  });
  listEl.addEventListener('drop', event => {
    if (!dragging) return;
    const target = targetOf(event), key = dragging.key, dragId = dragging.id;
    finish();
    if (!target) return;
    event.preventDefault();
    void move(key, target, dragId);
  });
  listEl.addEventListener('dragend', finish);
}

module.exports = { attachSidebarFolderDrag, DRAG_TYPE };
