'use strict';
// 新用户三条引导提示（2026-12-05，判定与计数见 core/newbie-hints.js，主进程入口 main/ipc/first-run-handlers.js）。
// 只对新用户；老用户第一次判定后整个模块不挂任何监听。每条只在真实触发时就地出现，最多两次，「知道了」永久关闭。
//   ① 鉴权失败或没有权限：在报错卡的说明下面加一行，按钮打开这个会话的后台终端（没有单独的命令行指引页）；
//   ② 第一次提问后卡片视图 45 秒没有任何输出：在卡片区下方加一行，按钮直接切到后台终端；一有输出立即收起；
//   ③ 版本明显落后或缺 welink-cli：首页加一行状态，一键更新（打开现有更新窗口，自带下载进度）或一键安装（就地显示已用秒数和结果）。
//      首次准备页已有这两项检查和修复按钮，这里不重复检测，只读它存下的结果。
(() => {
  const { ipcRenderer } = require('electron');
  const logic = require('../core/newbie-hints');
  const { isCodeAgentKind } = require('../core/ai-kinds');
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let st = null;            // newbie-hints:state 的结果
  const counted = new Set(); // 本次运行里已经计过一次显示的（会话重画不重复计数）

  function injectStyle() {
    if (document.getElementById('newbie-hints-style')) return;
    const style = document.createElement('style');
    style.id = 'newbie-hints-style';
    style.textContent = `
.nbh { display: flex; align-items: center; gap: 10px; margin: 8px 0 0; padding: 7px 12px; border-radius: 8px; font-size: 12.5px; line-height: 1.55;
  color: var(--fg-default); background: var(--brand-tint, rgba(52,120,246,.1)); border: 1px solid var(--border-subtle, #dfe3ea); }
.nbh-text { flex: 1; min-width: 0; }
.nbh button { flex: none; padding: 3px 10px; border-radius: 6px; font: inherit; cursor: pointer; border: 1px solid var(--border-subtle, #dcd9e6); background: transparent; color: inherit; }
.nbh button.primary { border-color: var(--brand, #3478f6); background: var(--brand, #3478f6); color: var(--brand-ink, #fff); }
.nbh button:disabled { opacity: .6; cursor: default; }
#terminal-panel:not(.card-view-active) #newbie-stall { display: none; }
.floating-input-bar > #newbie-stall { position: absolute; z-index: 2; left: 12px; right: 12px; bottom: calc(100% + 8px); margin: 0; box-shadow: 0 6px 18px rgba(0,0,0,.10); background: var(--surface-raised, #fff); }
#newbie-status { margin-top: 14px; max-width: 640px; }
.nbh-text > span + span::before { content: '\\FF1B'; }
`;
    document.head.append(style);
  }

  // 一条提示的骨架：文字 + 主按钮 + 「知道了」。第一次挂出时计一次显示。
  function hintEl(id, key, text, actions) {
    injectStyle(); // 提示②挂在这个会话自己的输入栏里、贴在输入栏上方：跟着会话切换，不会被输入栏挡住
    const el = document.createElement('div');
    el.className = 'nbh';
    el.dataset.nbh = id;
    el.setAttribute('role', 'note');
    el.innerHTML = `<span class="nbh-text">${(Array.isArray(text) ? text : [text]).map(t => `<span>${esc(t)}</span>`).join('')}</span>`
      + actions.map((a, i) => `<button type="button" class="${i === 0 ? 'primary' : ''}" data-nbh-act="${esc(a.act)}">${esc(a.label)}</button>`).join('')
      + '<button type="button" data-nbh-act="dismiss">知道了</button>';
    el.addEventListener('click', event => {
      const act = event.target.closest('[data-nbh-act]')?.dataset.nbhAct;
      if (!act) return;
      if (act === 'dismiss') { dismiss(id); el.remove(); if (id === 'stall') clearStall(); return; }
      const a = actions.find(x => x.act === act);
      if (a) a.run(event.target.closest('button'), el);
    });
    if (!counted.has(key)) { counted.add(key); void ipcRenderer.invoke('newbie-hints:note', { act: 'shown', id }).catch(() => {}); }
    return el;
  }
  function dismiss(id) {
    if (st && st.can) st.can[id] = false;
    void ipcRenderer.invoke('newbie-hints:note', { act: 'dismissed', id }).catch(() => {});
    document.querySelectorAll(`.nbh[data-nbh="${id}"]`).forEach(x => x.remove());
  }
  // 本次运行内同一个触发点重画不算新的一次；换了触发点且已显示满两次就不再出。
  const allowed = (id, key) => !!(st && st.newbie && st.can && st.can[id]) && (counted.has(key) || countedOf(id) < remaining(id));
  const countedOf = id => [...counted].filter(k => k.startsWith(id + ':')).length;
  const remaining = id => (st && st.left && Number.isFinite(st.left[id]) ? st.left[id] : logic.MAX_SHOWS);

  // ① 报错卡（renderer/turn-error-help.js enhanceCard 调过来）
  function onAuthError({ help, kind, text, session, sessionId } = {}) {
    if (!help || !st || !st.newbie) return;
    const authish = kind === 'auth' || logic.isAuthError(text) || (kind === 'model' && /权限/.test(String(text || '')));
    if (!authish) return;
    // 只对 CodeAgent 会话；拿不到会话信息的不出（宁可不提示）
    if (!session || !isCodeAgentKind(session.kind)) return;
    const sid = sessionId || (typeof window.__hubActiveSessionId === 'function' ? window.__hubActiveSessionId() : '');
    if (!sid) return;
    const key = 'auth:' + sid;
    if (!allowed('auth', key) || help.querySelector('.nbh')) return;
    help.append(hintEl('auth', key, '建议先在自己电脑的命令行里跑通 CodeAgent（能正常问答），再回到 Hub 使用',
      [{ act: 'backstage', label: '打开后台终端', run: async (btn, el) => {
        btn.disabled = true; btn.textContent = '正在打开…';
        let r = null;
        try { r = await window.__hubOpenBackstage?.(sid); } catch { r = null; }
        btn.disabled = false; btn.textContent = '打开后台终端';
        if (!r || !r.ok) el.querySelector('.nbh-text').textContent = '没能打开这个会话的后台终端（会话可能已关闭），可以在左侧选中会话后点右上角「后台」';
      } }]));
  }

  // ② 第一次提问没有输出
  let stall = null; // { sid, timer, baseline:Set }
  const overlay = () => document.getElementById('msg-overlay');
  // 卡片区里「有输出」：助手卡出现了正文、思考或工具活动（CodeAgent 终端会话和 Lite 都会画这些），哪一样都算。
  function answerCards() { return [...(overlay()?.querySelectorAll('.turn-card.assistant:not(.turn-render-error)') || [])].filter(c => c.querySelector('.turn-body')?.textContent.trim() || c.querySelector('.turn-thinking, [class*="turn-activity"]')); }
  function clearStall() {
    document.getElementById('newbie-stall')?.remove();
    if (!stall) return;
    clearTimeout(stall.timer);
    stall.observer?.disconnect();
    stall = null;
  }
  const prompted = new Set(); // 本次运行里用户真的发过话的会话：只有它们的回合才计入成功问答
  let stallSeq = 0;
  function onPromptStarted(payload) {
    const sid = payload && (payload.hubSessionId || payload.sessionId);
    if (sid) prompted.add(sid);
    if (!sid || !st || !st.newbie || (Number(st.rounds) || 0) > 0) return;
    // 只看 CodeAgent 类会话（卡在后台的情况只出现在它身上）
    if (!isCodeAgentKind(payload.kind)) return;
    if (stall) { if (stall.sid === sid) return; clearStall(); } // 别的会话的计时让位给最新这一句
    const key = 'stall:' + sid + ':' + (++stallSeq);
    if (!allowed('stall', key)) return;
    const baseline = new Set(answerCards());
    stall = { sid, key, baseline, timer: setTimeout(() => fireStall(), logic.STALL_MS) };
    if (typeof MutationObserver === 'function' && overlay()) {
      stall.observer = new MutationObserver(() => { if (stall && answerCards().some(c => !stall.baseline.has(c))) clearStall(); });
      stall.observer.observe(overlay(), { childList: true, subtree: true, characterData: true });
    }
  }
  function fireStall() {
    if (!stall) return;
    const { sid, key } = stall;
    const panel = document.getElementById('terminal-panel');
    const bar = [...document.querySelectorAll('.floating-input-bar')].find(b => b.dataset.sessionId === sid);
    // 用户已经在后台终端里看着（不在卡片视图）就不用提示
    if (!panel || !bar || !panel.classList.contains('card-view-active') || answerCards().some(c => !stall.baseline.has(c))) { clearStall(); return; }
    const el = hintEl('stall', key, '第一次使用可能卡在后台，点「打开后台」先手动完成一次问答',
      [{ act: 'backstage', label: '打开后台', run: async btn => { btn.disabled = true; btn.textContent = '正在打开…'; try { await window.__hubOpenBackstage?.(sid); } finally { clearStall(); } } }]);
    el.id = 'newbie-stall';
    bar.prepend(el);
  }
  function onOutput(payload) { const sid = payload && (payload.hubSessionId || payload.sessionId); if (stall && sid === stall.sid) clearStall(); }

  // ③ 首页状态行
  let statusBusy = false;
  function paintStatus() {
    if (!st || !st.newbie || !st.can || !st.can.outdated || statusBusy) return;
    const host = document.querySelector('.home-welcome-body');
    if (!host) return;
    const up = window.__appUpdate?.state?.() || {};
    const latest = up.latest && up.latest.version, current = up.current;
    const outdated = logic.isOutdated(current, latest);
    const missing = (st.missing || []).filter(m => m.canInstall);
    const old = document.getElementById('newbie-status');
    if (!outdated && !missing.length) { old?.remove(); return; }
    const key = 'outdated:home';
    if (!allowed('outdated', key)) return;
    const parts = [];
    if (outdated) parts.push(`当前 v${current}，最新 v${latest}，建议先更新`);
    if (missing.length) parts.push(`还缺 ${missing.map(m => m.label).join('、')}`);
    const actions = [];
    if (outdated) actions.push({ act: 'update', label: '一键更新', run: () => window.__appUpdate?.open?.() });
    if (missing.length) actions.push({ act: 'install', label: `安装 ${missing[0].label}`, run: (btn, el) => installComponent(missing[0], btn, el) });
    const el = hintEl('outdated', key, parts, actions);
    el.id = 'newbie-status';
    if (old) old.replaceWith(el); else host.append(el);
  }
  async function installComponent(item, btn, el) {
    if (statusBusy) return;
    statusBusy = true;
    const text = el.querySelector('.nbh-text');
    const started = Date.now();
    btn.disabled = true; btn.textContent = '正在安装…';
    const tick = setInterval(() => { text.textContent = `正在安装 ${item.label}（已用 ${Math.round((Date.now() - started) / 1000)} 秒，通常 1 分钟内）…`; }, 1000);
    text.textContent = `正在安装 ${item.label}（通常 1 分钟内）…`;
    let r;
    try { r = await ipcRenderer.invoke('env-check:fix', { id: item.id, act: 'welink-install' }); } catch (error) { r = { ok: false, error: error.message }; }
    clearInterval(tick);
    statusBusy = false;
    if (r && r.ok) {
      // 装好了：从缺少清单里去掉，整行按剩下的情况重画（只剩版本落后就只留那半句和「一键更新」），并让首次准备结果跟着更新
      st.missing = (st.missing || []).filter(m => m.id !== item.id);
      window.__hubToast?.(r.message || `${item.label} 装好了`);
      void ipcRenderer.invoke('env-check:run').catch(() => {});
      paintStatus();
    } else {
      text.textContent = `没装上：${(r && r.error) || '未知原因'}。可以重试，或到首次准备页看详情`;
      btn.disabled = false; btn.textContent = '重试';
    }
  }

  async function init() {
    // 先问主进程：判过的（老用户、已记下的新用户）直接给结论；只有第一次判定、会话目录又是空的，才要界面报一次含休眠会话的总数。
    // 判定完成前不挂任何监听。
    try { st = await ipcRenderer.invoke('newbie-hints:state', {}); } catch { st = null; }
    if (st && st.needCount) {
      let sessionsCount = 0;
      try {
        const [live, dormant] = await Promise.all([ipcRenderer.invoke('get-sessions').catch(() => []), ipcRenderer.invoke('get-dormant-sessions').catch(() => null)]);
        sessionsCount = (Array.isArray(live) ? live.length : 0) + (Array.isArray(dormant && dormant.sessions) ? dormant.sessions.length : 0);
      } catch { sessionsCount = 0; }
      try { st = await ipcRenderer.invoke('newbie-hints:state', { sessionsCount }); } catch { st = null; }
    }
    if (!st || !st.newbie) return; // 老用户：什么都不挂
    window.__newbieHints = { onAuthError };
    ipcRenderer.on('newbie-hints:prompt-sent', (_e, p) => onPromptStarted(p)); // 主进程在任何一句真正提交成功后发（含默认的 CodeAgent 终端会话）
    ipcRenderer.on('prompt-submitted-event', (_e, p) => onPromptStarted(p));
    ipcRenderer.on('turn-started-event', (_e, p) => onPromptStarted(p));
    ipcRenderer.on('native-agent-item', (_e, p) => onOutput(p));
    ipcRenderer.on('codex-content-updated', (_e, p) => onOutput(p)); // CodeAgent Lite 的思考、工具流式更新
    // 默认 CodeAgent 终端会话在调工具、子任务、回合结束时发 hook-event；等用户批准（permission-request）不算有输出。
    const HOOK_OUTPUT = new Set(['tool-start', 'tool-complete', 'tool-failed', 'subagent-start', 'subagent-stop', 'stop', 'stop-failure']);
    ipcRenderer.on('hook-event', (_e, p) => { if (p && HOOK_OUTPUT.has(p.event)) onOutput(p); });
    ipcRenderer.on('turn-failed-event', (_e, p) => onOutput(p));
    ipcRenderer.on('turn-aborted-event', (_e, p) => onOutput(p));
    ipcRenderer.on('turn-complete-event', (_e, p) => {
      onOutput(p);
      // 只有用户亲自发过话的会话、真正答出了内容才算一轮成功问答（群聊、助理、自动任务的回合不算）
      if (!p || p.meetingId || !String(p.text || '').trim() || !prompted.has(p.hubSessionId)) return;
      st.rounds = (Number(st.rounds) || 0) + 1;
      void ipcRenderer.invoke('newbie-hints:note', { act: 'round' }).catch(() => {});
    });
    ipcRenderer.on('app-update:state', () => setTimeout(paintStatus, 0));
    // 首次准备做完（全新用户首启时它常常晚于这里）：重新读一次缺少的组件
    ipcRenderer.on('first-run:event', async (_e, ev) => {
      if (!ev || ev.type !== 'done') return;
      try { const next = await ipcRenderer.invoke('newbie-hints:state', { sessionsCount: 0 }); if (next && next.newbie) { st.missing = next.missing || []; paintStatus(); } } catch { /* 下次启动再读 */ }
    });
    paintStatus();
    setTimeout(paintStatus, 4000);
  }

  window.__newbieHintsTest = { onAuthError, onPromptStarted, fireStall, paintStatus, clearStall, get state() { return st; }, set state(v) { st = v; } };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => void init(), { once: true }); else void init();
})();
