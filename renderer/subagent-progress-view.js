/* 子 Agent 进度一行字（2026-10-29）：卡片视图底部、输入栏上方一行，
 * 例如「2 个子任务进行中 · 最近一步：读取 GDlMeasure.cc」，全部结束后变成「3 个子任务已完成」。
 * 主进程 main/subagent-progress-service.js 只盯这里报上去的会话（当前会话且在卡片视图），推 subagent-progress:changed 过来。
 * 产品负责人只要这一行，不做展开的完整过程视图。 */
(function () {
  'use strict';
  const { ipcRenderer } = require('electron');
  const latest = new Map();   // sessionId → { text, running } | null
  let line = null, watching = undefined;

  function activeId() { try { return typeof activeSessionId !== 'undefined' ? activeSessionId : null; } catch { return null; } }  // renderer.js 的全局
  function inCardView() { try { return typeof currentView === 'undefined' || currentView === 'card'; } catch { return true; } }

  function ensureLine() {
    if (line && line.isConnected) return line;
    const panel = document.getElementById('terminal-panel');
    if (!panel) return null;
    line = document.createElement('div');
    line.id = 'subagent-progress-line';
    line.setAttribute('role', 'status');
    line.hidden = true;
    panel.appendChild(line);
    return line;
  }
  // #927（2026-12-10）：权限确认、选项条浮在输入框上沿，和这一行叠在同一位置且层级更低，会被它挡住。
  // 等用户要做决定的界面在屏上时先让开，选完再回来（render 每 0.5 秒跑一次）：终端会话的选项条、结构化会话的权限卡，
  // CodeAgent serve / 结构化 CodeAgent 会话的一行小字授权（renderQuietPermission，类名 native-quiet-request，不带 codex-native-request），
  // Claude 结构化会话卡片里的批准框（turn-perm，只为待批请求渲染），以及终端会话的快捷答复浮条（composer-quick-replies，
  // 绝对定位在输入框上沿 100%+8px，与提示条同一高度带）。
  const DECISION_SELECTOR = [
    '.pty-attention-controls:not([hidden])',
    '.codex-native-controls:not([hidden]) .codex-native-request',
    '.codex-native-controls:not([hidden]) .native-quiet-request',
    '.turn-perm[data-request-id]',
    '.composer-quick-replies:not([hidden])',
  ].join(', ');
  function decisionVisible() {
    const panel = document.getElementById('terminal-panel');
    if (!panel) return false;
    for (const node of panel.querySelectorAll(DECISION_SELECTOR)) {
      if (node.getClientRects().length) return true;
    }
    return false;
  }
  function render() {
    const el = ensureLine();
    if (!el) return;
    const id = activeId(), p = id && inCardView() ? latest.get(id) : null;
    if (!p || !p.text || decisionVisible()) { el.hidden = true; el._text = ''; return; }
    if (el._text === p.text && !el.hidden) return;
    el._text = p.text;
    el.classList.toggle('sap-running', p.running > 0);
    el.classList.toggle('sap-interrupted', !(p.running > 0) && p.interrupted > 0);   // R46：全都停了但有没跑完的 / all stopped, some unfinished
    el.innerHTML = '<span class="sap-dot" aria-hidden="true"></span><span class="sap-text"></span>';
    el.querySelector('.sap-text').textContent = p.text;
    el.title = p.text;
    el.hidden = false;
  }
  // 只把「当前会话 + 卡片视图」报给主进程；切会话、切到终端视图就换或停。
  function syncWatch() {
    // 窗口最小化、收托盘时（document.hidden，见 real-visibility.js）也停报，主进程就不用盯着子代理进度。
    const id = !document.hidden && inCardView() ? activeId() : null;
    if (id !== watching) { watching = id; ipcRenderer.send('subagent-progress:watch', id); }
    render();
  }

  ipcRenderer.on('subagent-progress:changed', (_e, payload) => {
    if (!payload || typeof payload.sessionId !== 'string') return;
    latest.set(payload.sessionId, payload.progress || null);
    for (const k of latest.keys()) if (k !== payload.sessionId && k !== activeId()) latest.delete(k);
    render();
  });
  function init() {
    ensureLine(); syncWatch();
    // 窗口隐藏时撤掉这个 0.5 秒定时器（包5#1）：隐藏那一刻上面的 visibilitychange 已经 syncWatch 过一次。
    require('./visible-interval.js').visibleInterval(() => { if (!document.hidden || watching) syncWatch(); }, 500, { runOnShow: false, label: 'subagent-strip' });
    document.addEventListener('visibilitychange', syncWatch);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
