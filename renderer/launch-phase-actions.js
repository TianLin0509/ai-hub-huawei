'use strict';
// CodeAgent 启动、选模型期间的进度条上的两个按钮（2026-12-24）：新版 CodeAgent 的画面 Hub 认不出时，首条消息可能要等一分多钟，
// 不能让人干等。从第 2 秒起给「现在就发」（不再等切模型，只在真有消息等着发时出现）和「打开后台」。
const SHOW_AFTER_MS = 2000;

// canSendNow 由主进程给：真有消息在等这次选模型，且用户没有要求「模型不可用时停下问」。
function wantedActions(phase, { now = Date.now(), since = phase?.since } = {}) {
  if (!phase?.label || !phase.picking || now - (Number(since) || now) < SHOW_AFTER_MS) return [];
  return phase.canSendNow ? ['send-now', 'open-backstage'] : ['open-backstage'];
}

// 每秒重画时复用已有按钮，不重建：否则正要点的按钮会被换掉。
function syncLaunchPhaseActions(document, indicator, actions, handlers) {
  let box = indicator.querySelector('.launch-phase-actions');
  if (!actions.length) { box?.remove(); return; }
  if (!box) { box = document.createElement('span'); box.className = 'launch-phase-actions'; indicator.appendChild(box); }
  const key = actions.join(',');
  if (box.dataset.actions === key) return;
  box.dataset.actions = key;
  box.textContent = '';
  for (const action of actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.launchAction = action;
    button.textContent = action === 'send-now' ? '现在就发' : '打开后台';
    button.title = action === 'send-now' ? '不再等切换模型，用 CodeAgent 当前的模型发出这条消息' : '打开这个会话的后台终端，看 CodeAgent 停在哪里';
    button.addEventListener('click', async event => {
      event.stopPropagation();
      if (button.disabled) return;
      button.disabled = true;
      if (action === 'send-now') button.textContent = '正在发送…';
      try { await handlers[action](); }
      catch (error) { handlers.onError?.(error); if (action === 'send-now') button.textContent = '现在就发'; button.disabled = false; return; }
      if (action === 'open-backstage') button.disabled = false;
    });
    box.appendChild(button);
  }
}

module.exports = { SHOW_AFTER_MS, wantedActions, syncLaunchPhaseActions };
