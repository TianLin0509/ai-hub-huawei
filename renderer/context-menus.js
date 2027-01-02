'use strict';

const { isBackgroundPurpose } = require('../core/session-background-purpose');
const { isAiKind } = require('../core/ai-kinds');
const { SPECIAL: SPECIAL_SESSIONS } = require('../core/hub-session-directory');
const { supportsRecoverableSession } = require('../core/session-capabilities.js');
const { buildReferenceText, referenceableRows } = require('../core/session-reference.js');
const { showForkToast } = require('./groupchat-fork-ui.js');

function supportsRecoverableSessionKind(session) {
  return !!(session && session.purpose !== 'xresearch-research' && supportsRecoverableSession(session));
}

// #574 夹紧逻辑在 ./menu-viewport.js（RSI r6 X3 起与其余浮层菜单共用），这里沿用原导出名。
const { placeMenuInViewport } = require('./menu-viewport.js');

function createSessionContextMenuController({
  document,
  window,
  contextMenuEl,
  sessions,
  meetings,
  ipcRenderer,
  getActiveSessionId,
  setActiveSessionId,
  getActiveMeetingId,
  setActiveMeetingId,
  closeMeetingPanel,
  emptyStateEl,
  renderSessionList,
  schedulePersist,
  notify,
  copyText,
  wakeDormantSession,
  // 重启当前打开的会话时，重启期间保持选中并显示「正在唤醒」（renderer.js restartSessionInPlace）。
  restartSession = sessionId => ipcRenderer.invoke('restart-session', sessionId),
  confirmAction = (message, options) => require('./ui-feedback').confirmHubAction(message, { document, ...options }),
  selectMeeting = null,
  requestRename = null,
  openSchedule = null,
  sidebarFolders = null,
  sidebarArchive = null,
  enterBatchSelect = null,
  folderEntityKey = () => null,
  requestAnimationFrameFn = requestAnimationFrame,
  // 删掉一个会话后的界面收尾（renderer.js 给：与 session-closed 同一套，正看着的会话被删就回主页）。
  afterSessionDeleted = null,
}) {
  let contextMenuSessionId = null;
  let lastContextMenuPoint = { x: 0, y: 0 };
  // 批 D（D45）：右键操作失败默认走右下角轻提示，不再弹模态框；只有「永久删除失败」仍用模态（涉及数据去留，要用户看清）。
  const showNotice = typeof notify === 'function'
    ? notify
    : (message) => {
      const toast = window?.__hubErrorToast || window?.__hubToast;
      if (typeof toast === 'function') toast(message);
      else showForkToast(document, message, 'error');
    };
  const showBlockingNotice = typeof notify === 'function'
    ? notify
    : (message, extra = {}) => {
      // 永久删除类失败要用户看清：常驻到手动关（复核 0f43577fe P2-1）。原始报错（英文错误码、路径）只进「查看技术详情」（#1153 第 3 项）。
      require('./ui-feedback').showHubAlert(message, { document, sticky: true, ...extra });
    };
  // 删除成功：提示里带「打开最近删除」，一点就能找回（负责人 #1153 第 2 项）。
  const showDeletedNotice = typeof notify === 'function'
    ? notify
    : (message) => require('./ui-feedback').showHubNotice({ document, key: 'groupchat-deleted', level: 'info', text: message, timeoutMs: 15000,
      actions: [{ label: '打开最近删除', primary: true, onClick: () => require('./meeting-trash-panel').open({ document, ipcRenderer }) }] });
  const deletingMeetings = new Set();   // 正在删除的群聊：确认后删除还没返回时再点一次不重复发（P2-1）
  const forkUi = require('./groupchat-fork-ui.js').createGroupChatForkUi({
    document,
    ipcRenderer,
    notify: showNotice,
    getMeetings: () => meetings,
    selectMeeting: (id, options) => {
      if (options?.created) window.__revealCreatedMeeting?.(id);
      return selectMeeting?.(id);
    },
    confirmAction,
  });
  const roomAlreadyAsleep = meeting => meeting?.status === 'dormant'
    && !(meeting.subSessions || []).some(id => sessions.has(id) && sessions.get(id).status !== 'dormant');
  // 定时发送（Issue #18 #27）：AI 会话和群聊可以收预设指令；终端、助理、群聊成员、后台会话不给（与主进程会话目录同一口径）。
  const schedulable = (session, meeting) => meeting ? !!meeting.groupChat
    : !!session && !session.meetingId && !session.readOnly && session.autonomous !== true && session.hiddenFromSidebar !== true && !isBackgroundPurpose(session.purpose)
      && !SPECIAL_SESSIONS.has(session.purpose)
      && isAiKind(String(session.kind || '').replace(/-resume$/, ''));
  const canReference = session => typeof copyText === 'function' && referenceableRows([session]).length > 0;
  // 团队 tab v2「设为团队分身」：团队功能可用（左栏「团队」按钮已显示）且是 AI 会话才给，终端不给。
  const teammatesAvailable = () => {
    const btn = typeof document?.getElementById === 'function' ? document.getElementById('btn-teammates') : null;
    return !!btn && !btn.hidden && btn.style?.display !== 'none';
  };
  const canBeMateAvatar = session => !!session && !session.readOnly && !isBackgroundPurpose(session.purpose)
    && isAiKind(String(session.kind || '').replace(/-resume$/, '')) && teammatesAvailable();

  function open(sessionId, x, y) {
    contextMenuSessionId = sessionId;
    lastContextMenuPoint = { x, y };
    contextMenuEl.style.display = 'block';
    contextMenuEl.style.left = `${x}px`;
    contextMenuEl.style.top = `${y}px`;
    requestAnimationFrameFn(() => placeMenuInViewport(contextMenuEl, x, y, window));
    const pinBtn = contextMenuEl.querySelector('[data-action="pin"]');
    const restartBtn = contextMenuEl.querySelector('[data-action="restart"]');
    const closeBtn = contextMenuEl.querySelector('[data-action="close"]');
    const deleteBtn = contextMenuEl.querySelector('[data-action="delete"]');
    const bottomBtn = contextMenuEl.querySelector('[data-action="bottom"]');
    if (pinBtn) pinBtn.style.display = '';
    const session = sessions.get(sessionId);
    const meeting = meetings[sessionId];
    const folderBtn = contextMenuEl.querySelector('[data-action="folder-move"]');
    if (folderBtn) {
      folderBtn.style.display = sidebarFolders && (session || meeting) ? '' : 'none';
      folderBtn.disabled = isBackgroundPurpose(session?.purpose) || !folderEntityKey(sessionId) || !!sidebarFolders?.error();
      folderBtn.title = isBackgroundPurpose(session?.purpose) ? '后台任务统一显示在独立分组中' : folderEntityKey(sessionId) ? '分类只影响侧栏，不改变工作目录' : '成员跟随所属群聊或团队的目录';
    }
    const renameBtn = contextMenuEl.querySelector('[data-action="rename"]');
    if (renameBtn) {
      renameBtn.style.display = requestRename && (session || meeting) ? '' : 'none';
      renameBtn.disabled = !!(session || meeting)?.readOnly;
      const teamMember = !meeting && window.__teamUi?.memberInfo?.(sessionId);
      // 组队成员行写明「成员」和编号，和负责人行对齐；成员还可以双击名字直接改（#1684）。
      renameBtn.textContent = meeting ? '重命名群聊' : window.__teamUi?.isLead(sessionId) ? '重命名负责人（团队）'
        : teamMember && teamMember.status !== 'dismissed' ? `重命名成员（${teamMember.memberId}）` : '重命名会话';
    }
    const scheduleBtn = contextMenuEl.querySelector('[data-action="schedule"]');
    if (scheduleBtn) scheduleBtn.style.display = openSchedule && schedulable(session, meeting) ? '' : 'none';
    const referenceBtn = contextMenuEl.querySelector('[data-action="reference"]');
    if (referenceBtn) referenceBtn.style.display = (canReference(session) || (meeting && typeof copyText === 'function')) ? '' : 'none';
    // 导出（2026-12-06 标题栏去掉「⋯」后迁到这里）：只对单个会话，导出逻辑由 renderer.js 挂在 window.__exportSession。
    const canExport = !!session && !meeting && typeof window !== 'undefined' && typeof window.__exportSession === 'function';
    for (const action of ['export-md', 'export-html']) {
      const btn = contextMenuEl.querySelector(`[data-action="${action}"]`);
      if (btn) btn.style.display = canExport ? '' : 'none';
    }
    // 会话「详细信息 · 体检」（2026-12-11，renderer/session-health-view.js）：只对单个会话。
    const healthBtn = contextMenuEl.querySelector('[data-action="health"]');
    if (healthBtn) healthBtn.style.display = session && !meeting && typeof window !== 'undefined' && window.__sessionHealth ? '' : 'none';
    // CodeAgent 卡片模式与终端模式的差异（#157）：本机卡片模式会话多一项「改用终端模式继续」（#3050 起原地改终端、接着原对话），悬停看卡片模式不支持的功能。
    // 是否显示、点了做什么由 renderer.js 挂在 window.__liteToTerminal；新建进行中显示禁用的「正在…」。
    const liteBtn = contextMenuEl.querySelector('[data-action="lite-to-terminal"]');
    if (liteBtn) {
      const liteApi = typeof window !== 'undefined' ? window.__liteToTerminal : null;
      const show = !!session && !meeting && !!liteApi && liteApi.eligible(sessionId);
      liteBtn.style.display = show ? '' : 'none';
      if (show) {
        const limits = require('../core/codeagent-lite-limits');
        const busy = !!liteApi.busy();
        liteBtn.disabled = busy;
        liteBtn.textContent = busy ? limits.MENU_BUSY : limits.MENU_LABEL;
        liteBtn.title = limits.MENU_TIP + '\n\n' + limits.liteDiffText();
      }
    }
    if (restartBtn) {
      const restartAllowed = !!(session && session.purpose !== 'xresearch-research');
      restartBtn.style.display = restartAllowed ? '' : 'none';
      if (restartAllowed) {
        restartBtn.textContent = '重启';
        restartBtn.title = session.status === 'dormant'
          ? '唤醒并继续该休眠会话'
          : (supportsRecoverableSessionKind(session) ? '重启并继续当前会话' : '重启终端');
      }
    }
    if (closeBtn) {
      closeBtn.style.display = meeting || session ? '' : 'none';
      closeBtn.disabled = !!(session && session.status === 'dormant') || roomAlreadyAsleep(meeting);
      closeBtn.textContent = meeting
        ? '休眠会议室'
        : (supportsRecoverableSessionKind(session) ? '休眠' : '关闭');
      if (closeBtn.classList && typeof closeBtn.classList.toggle === 'function') {
        closeBtn.classList.toggle('danger', false);
      }
    }
    if (deleteBtn) {
      deleteBtn.style.display = session || meeting ? '' : 'none';
      deleteBtn.textContent = meeting ? (meeting.groupChat ? '删除群聊…' : '删除会议室…') : '删除';
    }
    if (pinBtn) {
      const target = session || meeting;
      pinBtn.textContent = target && target.pinned ? '取消置顶' : '置顶';
    }
    const neverArchiveBtn = contextMenuEl.querySelector('[data-action="never-archive"]');
    if (neverArchiveBtn) {
      const target = session || meeting;
      const entityKey = target ? folderEntityKey(sessionId) : null;
      const show = !!(sidebarArchive && target && entityKey && !isBackgroundPurpose(session?.purpose));
      neverArchiveBtn.style.display = show ? '' : 'none';
      if (show) {
        const keep = !!(sidebarArchive.isNeverArchived?.(meeting ? { ...meeting, id: sessionId, _isMeeting: true } : session));
        neverArchiveBtn.disabled = !!sidebarArchive.error?.();
        neverArchiveBtn.textContent = keep ? '取消钉选（允许自动归档）' : '钉选（永不自动归档）';
        neverArchiveBtn.title = keep ? '取消后恢复按自动归档规则归档' : '钉选后留在当前位置，永不被自动归档';
      }
    }
    const batchSelectBtn = contextMenuEl.querySelector('[data-action="batch-select"]');
    if (batchSelectBtn) {
      const show = !!(enterBatchSelect && session && !meeting && !isBackgroundPurpose(session.purpose)
        && !session.meetingId && !Object.values(meetings || {}).some(m => (m?.subSessions || []).includes(sessionId)));
      batchSelectBtn.style.display = show ? '' : 'none';
    }
    if (bottomBtn) {
      const target = session || meeting;
      bottomBtn.style.display = target ? '' : 'none';
      bottomBtn.textContent = target && target.bottomed ? '取消置底' : '置底';
    }
    // 群聊分支入口：会话看到「加入群聊…」，群聊看到「分支群聊」。能不能分支由主进程
    // 最终判定（要有原生会话 ID），这里只做最粗的类型过滤，不在前端复制那套规则。
    // 负责人多一项「创建子会话…」：打开启动中心并预选这位负责人（renderer/launch-center-lead-picker.js）。
    const childBtn = contextMenuEl.querySelector('[data-action="create-child"]');
    // 休眠的负责人不给这一项：挂成员要负责人醒着收通知，先点开它叫醒再来。
    if (childBtn) childBtn.style.display = session && !meeting && session.status !== 'dormant' && typeof window !== 'undefined' && window.__teamUi?.isLead?.(sessionId) ? '' : 'none';
    // 多级负责人树（2026-12-10）：右键三项，所选几个由侧栏多选决定（renderer/sidebar-tree-ops.js）。群聊不进树。
    const tree = session && !meeting && typeof window !== 'undefined' ? window.__sidebarTree?.menuState?.(sessionId) : null;
    const treeNew = contextMenuEl.querySelector('[data-action="tree-new-parent"]');
    const treeAttach = contextMenuEl.querySelector('[data-action="tree-attach-to"]');
    const treeDetach = contextMenuEl.querySelector('[data-action="tree-detach"]');
    if (treeNew) { treeNew.style.display = tree?.show ? '' : 'none'; treeNew.textContent = tree?.count > 1 ? `新建负责人统筹所选（${tree.count} 个）` : '新建负责人统筹所选'; }
    if (treeAttach) { treeAttach.style.display = tree?.show ? '' : 'none'; treeAttach.textContent = tree?.count > 1 ? `挂到负责人下面…（${tree.count} 个）` : '挂到负责人下面…'; }
    if (treeDetach) treeDetach.style.display = tree?.show && tree.hasParent ? '' : 'none';
    const mateAvatarBtn = contextMenuEl.querySelector('[data-action="mate-avatar"]');
    if (mateAvatarBtn) mateAvatarBtn.style.display = !meeting && canBeMateAvatar(session) ? '' : 'none';
    const joinGroupBtn = contextMenuEl.querySelector('[data-action="join-group"]');
    if (joinGroupBtn) {
      joinGroupBtn.style.display = session && !meeting && forkUi && session.purpose !== 'xresearch-research' ? '' : 'none';
    }
    const forkMeetingBtn = contextMenuEl.querySelector('[data-action="fork-meeting"]');
    if (forkMeetingBtn) {
      forkMeetingBtn.style.display = meeting && meeting.groupChat && forkUi ? '' : 'none';
    }
  }

  function close() {
    contextMenuEl.style.display = 'none';
    contextMenuSessionId = null;
  }

  function init() {
    document.addEventListener('mousedown', (e) => {
      if (contextMenuEl.style.display === 'block' && !contextMenuEl.contains(e.target)) {
        close();
      }
    });

    for (const btn of contextMenuEl.querySelectorAll('.context-menu-item')) {
      btn.addEventListener('click', async () => {
        const action = btn.dataset.action;
        const sid = contextMenuSessionId;
        close();
        if (!sid) return;

        const session = sessions.get(sid);
        const meeting = meetings[sid];

        if (action === 'create-child') {
          window.LaunchCenter?.openSubSession?.(sid);
          return;
        }
        if (action === 'tree-new-parent' || action === 'tree-attach-to' || action === 'tree-detach') {
          window.__sidebarTree?.menuAction?.(action, sid, lastContextMenuPoint);
          return;
        }

        if (action === 'mate-avatar') {
          if (meeting || !canBeMateAvatar(session)) return;
          showForkToast(document, '正在设为团队分身…');
          try {
            const result = await ipcRenderer.invoke('teammates:avatar-from-session', { sessionId: sid });
            if (!result?.ok) { showNotice('设为团队分身失败：' + (result?.error || result?.message || '请稍后重试')); return; }
            const name = result.avatar?.name || session.title || '分身';
            showForkToast(document, `已设为团队分身「${name}」，可在「团队」页修改说明`);
          } catch (error) {
            showNotice('设为团队分身失败：' + (error?.message || String(error)));
          }
          return;
        }

        if (action === 'folder-move') {
          const key = folderEntityKey(sid);
          if (key && sidebarFolders && !isBackgroundPurpose(session?.purpose)) await sidebarFolders.showAssign(key);
          return;
        }

        if (action === 'never-archive') {
          const key = folderEntityKey(sid);
          const target = session || meeting;
          if (!key || !target || !sidebarArchive || isBackgroundPurpose(session?.purpose)) return;
          const keepNow = !!(sidebarArchive.isNeverArchived?.(meeting ? { ...meeting, id: sid, _isMeeting: true } : session));
          try {
            await sidebarArchive.setNeverArchive(key, !keepNow);
            renderSessionList();
            showForkToast(document, !keepNow
              ? `已钉选「${target.title || '会话'}」，将永久跳过自动归档`
              : `已取消钉选「${target.title || '会话'}」，恢复按规则自动归档`);
          } catch (error) {
            showNotice('保存钉选状态失败：' + (error?.message || String(error)));
          }
          return;
        }

        if (action === 'batch-select') {
          if (typeof enterBatchSelect === 'function' && session && !meeting) enterBatchSelect(sid);
          return;
        }

        if (action === 'schedule') {
          if (openSchedule && schedulable(session, meeting)) openSchedule(meeting
            ? { type: 'meeting', id: sid, title: meeting.title || '群聊' }
            : { type: 'session', id: sid, title: session.title || session.name || '会话' });
          return;
        }

        if (action === 'health') {
          if (session && typeof window !== 'undefined') window.__sessionHealth?.open(sid);
          return;
        }

        if (action === 'export-md' || action === 'export-html') {
          if (session && typeof window !== 'undefined') window.__exportSession?.(sid, action === 'export-html' ? 'html' : 'md');
          return;
        }

        if (action === 'lite-to-terminal') {
          if (session && !meeting && typeof window !== 'undefined') await window.__liteToTerminal?.run?.(sid);
          return;
        }

        if (action === 'rename') {
          if (requestRename) await requestRename(sid);
          return;
        }

        if (action === 'reference') {
          if (!canReference(session) && !(meeting && typeof copyText === 'function')) return;
          showForkToast(document, '正在准备会话引用…');
          try {
            const result = await ipcRenderer.invoke('session-reference:resolve', meeting ? { meetingId: sid } : { sessionId: sid });
            if (!result?.ok || !result.path) {
              showNotice('引用失败：' + (result?.message || result?.error || '没有可读取的聊天记录'));
              return;
            }
            const text = buildReferenceText({ title: (meeting || session).title || result.title, kind: meeting ? 'meeting' : session.kind, path: result.path, bytes: result.bytes, cardPath: result.cardPath });
            const copied = await copyText(text, { source: 'session-reference', silent: true });
            if (!copied?.ok) {
              showNotice('引用复制失败：剪贴板暂时不可用，请重试。');
              return;
            }
            showForkToast(document, result.fresh
              ? '已复制会话引用，切换到目标会话后粘贴即可'
              : '已复制会话引用；源会话最新的内容可能还没写进记录');
          } catch (error) {
            showNotice('引用失败：' + (error?.message || String(error)));
          }
          return;
        }

        if (action === 'close' && meeting) {
          if (roomAlreadyAsleep(meeting)) return;
          try {
            const result = await ipcRenderer.invoke('suspend-meeting', sid);
            if (!result?.ok || !result.meetingDormant) {
              const blocked = (result?.blocked || []).map(item => {
                const index = meeting.subSessions?.indexOf(item.sessionId) ?? -1;
                const title = sessions.get(item.sessionId)?.title;
                const name = title?.match(/^成员\s*\d+(?= · |$)/)?.[0] || title || (index >= 0 ? '成员 ' + (index + 1) : item.sessionId);
                if (item.error === 'native-session-id-missing') {
                  return name + ' 还没就绪（可能正在启动、回答或需要登录确认），请查看该成员，就绪后再试';
                }
                return name + '：' + (item.message || item.error);
              }).join('；');
              const prefix = result?.suspended?.length ? '部分成员未能休眠：' : '未休眠任何成员：';
              showNotice(blocked ? prefix + blocked : (result?.message || '会议室休眠失败，请稍后重试。'));
            }
          } catch (error) {
            showNotice('会议室休眠失败：' + (error?.message || String(error)));
          }
          return;
        }

        if (action === 'fork-meeting' && meeting) {
          await forkUi.forkMeeting(sid);
          return;
        }

        if (action === 'join-group' && !meeting && session) {
          await forkUi.openJoinGroupMenu(sid, lastContextMenuPoint.x, lastContextMenuPoint.y);
          return;
        }

        if (action === 'delete' && meeting) {
          // 先确认（「取消」默认聚焦）；点了马上显示进行中；取消 / 删除成功 / 删除失败都有明确结果（负责人 #1075）。
          if (deletingMeetings.has(sid)) return;
          deletingMeetings.add(sid);
          const progress = window?.__hubToast || showNotice;
          let outcome;
          try {
            outcome = await require('./groupchat-delete').confirmAndDelete({ meeting: { ...meeting, id: sid }, sessions, ipcRenderer,
              confirm: confirmAction, onProgress: message => progress(message) });
          } finally { deletingMeetings.delete(sid); }
          if (outcome.status === 'cancelled') return;
          if (outcome.status === 'failed') { showBlockingNotice(outcome.message, outcome.detail ? { title: outcome.title, detail: outcome.detail } : undefined); return; }
          showDeletedNotice(outcome.message);
          delete meetings[sid];
          // 正开着（外层选中或群聊面板正显示）就和顶栏 ✕ 关群同一套收尾：清选中、收面板、回主页（负责人 #1153 第 1 项）。
          if (typeof window?.__closeMeetingToHome === 'function') window.__closeMeetingToHome(sid);
          else if (getActiveMeetingId() === sid) {
            setActiveMeetingId(null);
            closeMeetingPanel();
            if (emptyStateEl) emptyStateEl.style.display = '';
          }
          renderSessionList();
          schedulePersist();
          return;
        }

        if (action === 'pin' && meeting) {
          meeting.pinned = !meeting.pinned;
          if (meeting.pinned) meeting.bottomed = false;
          ipcRenderer.send('update-meeting', {
            meetingId: sid,
            fields: { pinned: !!meeting.pinned, bottomed: !!meeting.bottomed },
          });
          renderSessionList();
          schedulePersist();
          return;
        }

        if (action === 'bottom' && meeting) {
          meeting.bottomed = !meeting.bottomed;
          if (meeting.bottomed) meeting.pinned = false;
          ipcRenderer.send('update-meeting', {
            meetingId: sid,
            fields: { pinned: !!meeting.pinned, bottomed: !!meeting.bottomed },
          });
          renderSessionList();
          schedulePersist();
          return;
        }

        if (!session) return;

        if (action === 'pin') {
          session.pinned = !session.pinned;
          if (session.pinned) session.bottomed = false;
          ipcRenderer.send('update-session-placement', {
            sessionId: sid,
            pinned: !!session.pinned,
            bottomed: !!session.bottomed,
          });
          renderSessionList();
          schedulePersist();
        } else if (action === 'bottom') {
          session.bottomed = !session.bottomed;
          if (session.bottomed) session.pinned = false;
          ipcRenderer.send('update-session-placement', {
            sessionId: sid,
            pinned: !!session.pinned,
            bottomed: !!session.bottomed,
          });
          renderSessionList();
          schedulePersist();
        } else if (action === 'restart') {
          if (session.status === 'dormant') {
            if (typeof wakeDormantSession !== 'function') {
              showNotice('休眠会话唤醒服务尚未就绪');
              return;
            }
            try {
              const resumed = await wakeDormantSession(sid);
              if (!resumed) showNotice('会话唤醒失败，请稍后重试。');
            } catch (error) {
              showNotice(`会话唤醒失败：${error && error.message ? error.message : String(error)}`);
            }
            return;
          }
          try {
            const result = await restartSession(sid);
            if (result && result.ok === false) {
              showNotice(result.message || '会话重启失败，请稍后重试。');
            }
          } catch (error) {
            showNotice(`会话重启失败：${error && error.message ? error.message : String(error)}`);
          }
        } else if (action === 'close') {
          if (session.status === 'dormant') return;
          // 用户主动关闭就是休眠：即便本轮仍在运行，也允许中断 PTY 并保留恢复入口。
          // 自动休眠仍由主进程的 active watcher/loop 保护，不受这里影响。
          const result = await ipcRenderer.invoke('close-session', sid);
          if (!result || !result.ok) {
            showNotice((result && result.message) || '关闭休眠失败，请稍后重试。');
          }
        } else if (action === 'delete') {
          // 负责人 / 成员：说清删掉后组队怎么变（复核 r2 P1-6；组队登记由主进程删除成功后统一整理）。
          const teamNoteFor = id => {
            try {
              const ui = window.__teamUi;
              const members = ui?.membersOf?.(id, sessions, meetings) || [];
              const lead = ui?.leadOf?.(id, sessions, meetings);
              const notes = [];
              if (members.length) notes.push(`它是负责人：下面的 ${members.length} 个成员不删，会回到顶层。`);
              if (lead) notes.push(`它会从负责人“${sessions.get(lead)?.title || '负责人'}”名下移走。`);
              return notes.length ? '\n\n' + notes.join('\n') : '';
            } catch { return ''; }
          };
          // 群聊成员是从群里移除（另一条路径）；普通会话先收进「最近删除」，30 天内可恢复（2026-12-10 统一，Issue #89）。
          // 群聊成员按群聊名单认（与主进程同口径，复核 r2 P2-3）：成员记录里没写 meetingId 也算。
          const roomId = session.meetingId && meetings[session.meetingId] ? session.meetingId
            : Object.keys(meetings).find(k => (meetings[k]?.subSessions || []).includes(sid)) || null;
          const inRoom = !!roomId;
          const confirmed = inRoom
            ? await confirmAction(`从群聊里删除“${session.title || '此会话'}”？\n\n这会终止它的进程并把它从群聊里移除。`, { title: '删除这个群聊成员？', acceptLabel: '删除', cancelLabel: '保留', danger: true })
            : await confirmAction(`把“${session.title || '此会话'}”移到「最近删除」？\n\n会结束它正在运行的进程；30 天内可以在侧栏的「最近删除」里恢复，恢复后直接回到左侧。${teamNoteFor(sid)}`, { title: '删除这个会话？', acceptLabel: '移到最近删除', cancelLabel: '保留会话', danger: true });
          if (!confirmed) return;
          if (inRoom) {
            // Remove membership and its dependent participant/workflow indices
            // through the room API, including when the member is already asleep.
            try {
              const result = await ipcRenderer.invoke('remove-meeting-sub', { meetingId: roomId, sessionId: sid });
              if (!result?.ok) {
                const reasons = { last_member: '这是最后一个成员，请使用删除会议室。', turn_in_progress: '本轮群聊正在进行，请结束后再删除成员。',
                  turn_state_unavailable: '无法确认群聊状态，请稍后重试。' };
                showNotice(reasons[result?.reason] || result?.message || '删除会议室成员失败，请稍后重试。');
                return;
              }
              require('./card-edit-resend').clearStoppedTurns(window.localStorage, sid);
              sessions.delete(sid);
              require('./sticky-notice').removeSessionNotices(document, sid);
              if (getActiveSessionId() === sid) setActiveSessionId(null);
              renderSessionList();
              schedulePersist();
            } catch (error) {
              showNotice('删除会议室成员失败：' + (error?.message || String(error)));
            }
            return;
          }
          const title = session.title || '此会话';
          const result = await ipcRenderer.invoke('delete-session', { sessionId: sid, trash: true });
          if (!result?.ok) {
            showBlockingNotice(result?.message || '删除没有完成，请稍后重试。', result?.detail ? { detail: result.detail } : {});
            return;
          }
          require('./card-edit-resend').clearStoppedTurns(window.localStorage, sid);
          if (typeof afterSessionDeleted === 'function') afterSessionDeleted(sid);
          else {
            sessions.delete(sid);
            // 已休眠会话删除时主进程不发 session-closed：它的会话提示在这里一并收掉。
            require('./sticky-notice').removeSessionNotices(document, sid);
            if (getActiveSessionId() === sid) setActiveSessionId(null);
            schedulePersist();
          }
          renderSessionList();
          showDeletedNotice(`已把“${title}”移到「最近删除」，30 天内可以恢复。`);
        }
      });
    }
  }

  return { init, open, close };
}

function createTerminalContextMenuController({
  document,
  window,
  termCtxMenuEl,
  openPreviewPanel,
  copyText,
  syncSelection,
  requestAnimationFrameFn = requestAnimationFrame,
}) {
  let termCtxMenuSelection = null;

  function open(selection, x, y) {
    termCtxMenuSelection = selection;
    termCtxMenuEl.style.display = 'block';
    termCtxMenuEl.style.left = `${x}px`;
    termCtxMenuEl.style.top = `${y}px`;
    requestAnimationFrameFn(() => placeMenuInViewport(termCtxMenuEl, x, y, window));
  }

  function close() {
    termCtxMenuEl.style.display = 'none';
    termCtxMenuSelection = null;
  }

  function init() {
    document.addEventListener('mousedown', (e) => {
      if (termCtxMenuEl.style.display === 'block' && !termCtxMenuEl.contains(e.target)) {
        close();
      }
    });

    const previewBtn = termCtxMenuEl.querySelector('[data-action="preview"]');
    if (previewBtn) {
      previewBtn.addEventListener('click', () => {
        const sel = termCtxMenuSelection;
        close();
        if (sel) openPreviewPanel(sel.trim());
      });
    }
    const syncBtn = typeof syncSelection === 'function'
      ? termCtxMenuEl.querySelector('[data-action="sync-chatgpt"]')
      : null;
    const copyBtn = typeof copyText === 'function' ? termCtxMenuEl.querySelector('[data-action="copy"]') : null;
    if (copyBtn) copyBtn.addEventListener('click', async () => {
      const selection = termCtxMenuSelection;
      close();
      if (selection) await copyText(selection, { source: 'terminal-context-menu' });
    });
    if (syncBtn) {
      syncBtn.addEventListener('click', async () => {
        const sel = termCtxMenuSelection;
        close();
        if (sel && typeof syncSelection === 'function') await syncSelection(sel);
      });
    }
  }

  return { init, open, close };
}

module.exports = {
  placeMenuInViewport,
  createSessionContextMenuController,
  createTerminalContextMenuController,
  supportsRecoverableSessionKind,
};
