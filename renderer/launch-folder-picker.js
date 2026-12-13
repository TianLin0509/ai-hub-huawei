'use strict';
// 启动中心「侧栏目录」（#1824）：新建会话时就选好它放在侧栏哪个目录，建好后自动放进去，不用再拖。
// 默认「不放目录」（老用户行为不变）；从侧栏目录标题行的「＋」进来时预选那个目录。
// 没有自建目录时整块不显示；选了负责人时新会话跟随负责人所在目录（成员不单独归目录），这里写明不再另放。
// 写入走侧栏目录唯一的写入口 sidebar-folders.js assign(key, folderId)。

const NONE = '';

function createLaunchFolderPicker({ document, folders, notify = () => {} }) {
  if (!document || !folders) throw new Error('folder picker requires document and sidebar folders');
  let wanted = NONE;
  let section = null, select = null, note = null, row = null;
  const userFolders = () => (typeof folders.folders === 'function' ? folders.folders() : []).filter(f => f && f.id);
  const nameOf = id => userFolders().find(f => f.id === id)?.name || '';

  // host 给了就挂进去（F1 布局的「侧栏目录」一行）；没给就放页脚「取消 / 创建会话」左边，和负责人下拉同一处。
  function mount(host = null, options = {}) {
    if (options.row) row = options.row;
    if (!section) {
      section = document.createElement('div');
      section.className = 'session-folder-inline';
      section.id = 'new-session-folder-section';
      section.innerHTML = '<label for="new-session-sidebar-folder">放到</label><select id="new-session-sidebar-folder" aria-describedby="new-session-folder-note"></select>'
        + '<span class="session-folder-note" id="new-session-folder-note" role="status" hidden></span>';
      select = section.querySelector('#new-session-sidebar-folder');
      note = section.querySelector('#new-session-folder-note');
      select.addEventListener('change', () => { wanted = select.value; paint(); });
      // 打开期间别处新建 / 删除了目录：点开下拉前按最新目录重画一次。
      select.addEventListener('pointerdown', () => paint());
      select.addEventListener('focus', () => paint());
    }
    const target = host || (!section.isConnected ? document.querySelector('#launch-center-session-panel .session-create-footer') : null);
    if (target && section.parentElement !== target) {
      if (host) host.append(section);
      else if (target.lastElementChild) target.insertBefore(section, target.lastElementChild);
      else target.append(section);
    }
    paint();
    return !!section.isConnected;
  }

  function paint() {
    if (!section) return;
    const list = userFolders();
    // 预选的目录已被删掉：回到「不放目录」，不留一个选不中的值。
    if (wanted !== NONE && !list.some(f => f.id === wanted)) wanted = NONE;
    select.replaceChildren(...[{ id: NONE, name: '不放目录' }].concat(list).map(f => {
      const opt = document.createElement('option');
      opt.value = f.id || NONE; opt.textContent = f.name;
      return opt;
    }));
    select.value = wanted;
    const hidden = !list.length;
    section.hidden = hidden;
    if (row) row.hidden = hidden;
    section.classList.toggle('active', wanted !== NONE);
    section.title = wanted !== NONE ? `建好后放进侧栏目录「${nameOf(wanted)}」` : '建好后放在侧栏「未分类」；也可以在这里直接选一个目录';
    const leadOn = !!document.getElementById('new-session-lead')?.value;
    note.hidden = !(leadOn && wanted !== NONE);
    note.textContent = note.hidden ? '' : '选了负责人时，新会话跟随负责人所在目录';
  }

  // 每次打开启动中心调用：folderId 来自侧栏目录标题行的「＋」，普通打开为空 → 不放目录。
  function reset(folderId = NONE) {
    wanted = typeof folderId === 'string' ? folderId : NONE;
    if (!section) mount();
    paint();
  }

  // 点「创建会话」这一刻的选择（建会话要等几秒，期间改下拉不影响这一次）。
  function selection() {
    const id = section ? select.value : wanted;
    return id && userFolders().some(f => f.id === id) ? id : null;
  }

  // 建好后放进目录：失败不影响已建好的会话，只提示原因和下一步。
  async function attach(session, folderId, { lead = null } = {}) {
    if (!session?.id || !folderId) return { ok: true, skipped: true };
    const name = nameOf(folderId) || '所选目录';
    if (lead) { notify(`新会话已作为负责人的成员，跟随负责人所在目录，没有另放进「${name}」`, 'info'); return { ok: true, skipped: true }; }
    const key = 'session:' + session.id;
    try {
      await folders.assign(key, folderId);
      try { folders.reveal?.({ id: session.id }); } catch { /* 展开目录只是方便看到，不影响结果 */ }
      return { ok: true };
    } catch (error) {
      notify(`会话已建好，但没放进目录「${name}」：${error?.message || error}。可在会话上右键「移动到目录…」再放`, 'warning');
      return { ok: false, error: error?.message || String(error) };
    }
  }

  return { mount, reset, selection, attach, paint };
}

module.exports = { createLaunchFolderPicker };
