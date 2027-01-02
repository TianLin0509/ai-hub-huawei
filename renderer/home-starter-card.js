'use strict';
// 非侵入式「3 步快速起步卡」（#3527/#3504/#3505）：
// 严格遵守「老用户 100% 零打扰」底线：
//   - 老用户（已有任意历史会话/群聊/历史文件，或已点过「我熟悉了，不再显示」）启动后永不显示、零弹窗、零闪烁；
//   - 仅当全新安装、零历史会话且未跳过时，在空白主画布（#empty-state .home-welcome-body）嵌入一张紧凑 3 步起步卡；
//   - 一键「我熟悉了，不再显示」永久关闭，一旦新建出第一个会话也自动毕业收起。

const STORAGE_KEY = 'hub.starterCard.v1';

const STYLE = `
.home-starter-card {
  width: min(760px, 100%);
  margin: 16px auto 0;
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--border-subtle, #e2e6ef);
  background: var(--surface-raised, rgba(255, 255, 255, 0.88));
  backdrop-filter: blur(8px);
  box-shadow: var(--shadow-sm, 0 2px 10px rgba(15, 23, 42, 0.05));
  text-align: left;
  box-sizing: border-box;
}
:root[data-hw-shell] .home-starter-card {
  background: var(--hw-surface, rgba(255, 255, 255, 0.92));
  border-color: var(--hw-line, #e2e6ef);
}
.home-starter-card[hidden] { display: none; }
.hsc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}
.hsc-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--fg-strong, #1f2329);
}
.hsc-sub {
  margin-left: 8px;
  font-size: 12px;
  font-weight: 400;
  color: var(--fg-muted, #6b7080);
}
.hsc-dismiss {
  flex: none;
  border: 0;
  background: transparent;
  color: var(--fg-muted, #6b7080);
  font: inherit;
  font-size: 12px;
  padding: 3px 8px;
  border-radius: 6px;
  cursor: pointer;
}
.hsc-dismiss:hover {
  color: var(--fg-strong, #1f2329);
  background: var(--surface-hover, rgba(var(--rgb-overlay), 0.08));
}
.hsc-steps {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
@media (max-width: 720px) {
  .hsc-steps { grid-template-columns: 1fr; }
}
.hsc-step {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--border-subtle, #e6e9f0);
  background: var(--surface-card, #fff);
}
:root[data-hw-shell] .hsc-step {
  background: var(--hw-surface-2, rgba(248, 250, 253, 0.8));
  border-color: var(--hw-line, #e6e9f0);
}
.hsc-step-top {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--fg-strong, #1f2329);
}
.hsc-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: var(--brand-tint);
  color: var(--brand, #3478f6);
  flex: none;
}
.hsc-step.is-done .hsc-num {
  background: color-mix(in srgb, var(--status-success, #1d6f42) 15%, transparent);
  color: var(--status-success, #1d6f42);
}
.hsc-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--fg-muted, #6b7080);
  flex: 1;
}
.hsc-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
}
.hsc-btn {
  border: 1px solid var(--border-mid, #d4d9e3);
  background: var(--surface-card, #fff);
  color: var(--fg-strong, #1f2329);
  font: inherit;
  font-size: 12px;
  padding: 4px 9px;
  border-radius: 6px;
  cursor: pointer;
  line-height: 1.3;
}
.hsc-btn:hover {
  border-color: var(--brand, #3478f6);
  color: var(--brand, #3478f6);
}
.hsc-btn.primary {
  border-color: var(--brand, #3478f6);
  background: var(--brand, #3478f6);
  color: var(--fg-inverse, #fff);
}
.hsc-btn.primary:hover {
  filter: brightness(1.06);
  color: var(--fg-inverse, #fff);
}
.hsc-link {
  border: 0;
  background: transparent;
  color: var(--brand, #3478f6);
  font: inherit;
  font-size: 12px;
  padding: 3px 4px;
  cursor: pointer;
}
.hsc-link:hover { text-decoration: underline; }
`;

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function readState(storage) {
  if (!storage || typeof storage.getItem !== 'function') return { dismissed: false, graduated: false };
  try {
    const raw = JSON.parse(storage.getItem(STORAGE_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return { dismissed: false, graduated: false };
    return {
      dismissed: raw.dismissed === true,
      dismissedAt: Number(raw.dismissedAt) || 0,
      graduated: raw.graduated === true,
      graduatedAt: Number(raw.graduatedAt) || 0,
    };
  } catch {
    return { dismissed: false, graduated: false };
  }
}

function writeState(storage, next) {
  if (!storage || typeof storage.setItem !== 'function') return false;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

function markDismissed(storage, now = Date.now()) {
  const prev = readState(storage);
  const next = { ...prev, dismissed: true, dismissedAt: now };
  writeState(storage, next);
  return next;
}

function markGraduated(storage, now = Date.now()) {
  const prev = readState(storage);
  if (prev.graduated) return prev;
  const next = { ...prev, graduated: true, graduatedAt: now };
  writeState(storage, next);
  return next;
}

// 严格判定：老用户（有任何历史会话、群聊、历史文件、或已跳过/已毕业）一律返回 false，保证 100% 零打扰。
function shouldShowStarterCard({
  sessionsCount = 0,
  meetingsCount = 0,
  historySessionsCount = 0,
  hasHistoryFiles = false,
  state = null,
} = {}) {
  const st = state && typeof state === 'object' ? state : {};
  if (st.dismissed === true || st.graduated === true) return false;
  if (Number(sessionsCount) > 0 || Number(meetingsCount) > 0) return false;
  if (Number(historySessionsCount) > 0 || hasHistoryFiles === true) return false;
  return true;
}

function cardHtml({ connected = false } = {}) {
  const step1Done = !!connected;
  const step1Desc = step1Done
    ? '已检测到可用模型，可直接新建会话。'
    : '登录公司账号、领取免费模型，或粘贴部门 API Key。';
  const step1Actions = step1Done
    ? '<button type="button" class="hsc-link" data-hsc-act="connect">管理模型来源 ›</button>'
    : '<button type="button" class="hsc-btn primary" data-hsc-act="connect">配好模型</button>';
  return ''
    + '<div class="hsc-head">'
    + '  <h3 class="hsc-title">第一次使用？3 步快速起步<span class="hsc-sub">老用户或开始会话后会自动隐藏</span></h3>'
    + '  <button type="button" class="hsc-dismiss" data-hsc-act="dismiss">我熟悉了，不再显示</button>'
    + '</div>'
    + '<div class="hsc-steps">'
    + `  <div class="hsc-step${step1Done ? ' is-done' : ''}" data-hsc-step="model">`
    + `    <div class="hsc-step-top"><span class="hsc-num" aria-hidden="true">${step1Done ? '✓' : '1'}</span><span>配好模型</span></div>`
    + `    <p class="hsc-desc">${esc(step1Desc)}</p>`
    + `    <div class="hsc-actions">${step1Actions}</div>`
    + '  </div>'
    + '  <div class="hsc-step" data-hsc-step="tool">'
    + '    <div class="hsc-step-top"><span class="hsc-num" aria-hidden="true">2</span><span>选工具开工</span></div>'
    + '    <p class="hsc-desc">选 CodeAgent、DSH 或 Claude Code 开始第一个任务。</p>'
    + '    <div class="hsc-actions">'
    + '      <button type="button" class="hsc-btn primary" data-hsc-act="new-session">新建会话</button>'
    + '      <button type="button" class="hsc-link" data-hsc-act="tool-guide">不知道选哪个？</button>'
    + '    </div>'
    + '  </div>'
    + '  <div class="hsc-step" data-hsc-step="explore">'
    + '    <div class="hsc-step-top"><span class="hsc-num" aria-hidden="true">3</span><span>试试常用能力</span></div>'
    + '    <p class="hsc-desc">体验多 AI 协作，或按需精简左侧栏入口。</p>'
    + '    <div class="hsc-actions">'
    + '      <button type="button" class="hsc-btn" data-hsc-act="new-group">AI 群聊</button>'
    + '      <button type="button" class="hsc-btn" data-hsc-act="feature-guide">功能大全</button>'
    + '      <button type="button" class="hsc-btn" data-hsc-act="module-visibility">精简侧栏</button>'
    + '    </div>'
    + '  </div>'
    + '</div>';
}

function mount({
  document: doc,
  window: win = doc && doc.defaultView,
  ipcRenderer = null,
  storage = null,
  getSessionCounts = null,
  isConnected = null,
  onAction = null,
} = {}) {
  if (!doc) return null;
  let store = storage;
  if (!store) { try { store = win?.localStorage || null; } catch { store = null; } }

  let state = readState(store);
  let factsChecked = false;
  let historySessionsCount = 0;
  let hasHistoryFiles = false;
  let cardEl = null;

  function ensureStyle() {
    if (doc.getElementById('hub-starter-card-style')) return;
    const style = doc.createElement('style');
    style.id = 'hub-starter-card-style';
    style.textContent = STYLE;
    doc.head?.appendChild(style);
  }

  function counts() {
    if (typeof getSessionCounts === 'function') {
      try {
        const c = getSessionCounts() || {};
        return { sessionsCount: Number(c.sessionsCount) || 0, meetingsCount: Number(c.meetingsCount) || 0 };
      } catch {}
    }
    const items = doc.querySelectorAll?.('#session-list .session-item:not(.resident-placeholder)');
    return { sessionsCount: items ? items.length : 0, meetingsCount: 0 };
  }

  function connectedNow() {
    if (typeof isConnected === 'function') {
      try { return !!isConnected(); } catch {}
    }
    // 仅当 home-connect-hint 明确探测完成并标为就绪（'1'）时才算已连接；探测中（''）或未连接（'0'）一律保守按未完成，避免首屏竞态误打绿勾（P1-1）。
    return doc.documentElement?.dataset?.hubModelReady === '1';
  }

  function removeCard() {
    if (cardEl) { cardEl.remove(); cardEl = null; }
  }

  function handleAction(action) {
    if (action === 'dismiss') {
      state = markDismissed(store);
      removeCard();
      return;
    }
    if (typeof onAction === 'function') {
      const handled = onAction(action);
      if (handled) return;
    }
    if (action === 'connect') {
      if (typeof win?.__hubTokenOpen === 'function') { void win.__hubTokenOpen('overview'); return; }
      const expand = doc.querySelector('#home-connect-hint [data-home-connect="expand"]');
      if (expand) { expand.click(); return; }
      doc.getElementById('btn-rail-accounts')?.click();
      return;
    }
    if (action === 'new-session') {
      if (win?.LaunchCenter?.open) win.LaunchCenter.open('session');
      else doc.getElementById('home-create-session')?.click();
      return;
    }
    if (action === 'new-group') {
      if (win?.LaunchCenter?.open) win.LaunchCenter.open('group');
      else doc.getElementById('home-create-group')?.click();
      return;
    }
    if (action === 'tool-guide') {
      try { require('./tool-selection-security-guide').openGuide({ document: doc, window: win, focus: 'tools' }); } catch {}
      return;
    }
    if (action === 'feature-guide') {
      if (win?.__hubFeatureGuide?.open) win.__hubFeatureGuide.open();
      else doc.getElementById('options-feature-guide')?.click();
      return;
    }
    if (action === 'module-visibility') {
      if (win?.__hubModuleVisibility?.openDialog) win.__hubModuleVisibility.openDialog();
      else doc.getElementById('options-settings')?.click();
    }
  }

  function sync() {
    state = readState(store);
    const { sessionsCount, meetingsCount } = counts();
    if (sessionsCount > 0 || meetingsCount > 0) {
      state = markGraduated(store);
      removeCard();
      return false;
    }
    // 历史事实尚未确认前绝不渲染，防止老用户启动瞬间闪现。
    if (!factsChecked) {
      removeCard();
      return false;
    }
    const show = shouldShowStarterCard({
      sessionsCount,
      meetingsCount,
      historySessionsCount,
      hasHistoryFiles,
      state,
    });
    if (!show) {
      removeCard();
      return false;
    }
    const body = doc.querySelector?.('#empty-state .home-welcome-body');
    if (!body) return false;
    ensureStyle();
    if (!cardEl || !cardEl.isConnected) {
      cardEl = doc.getElementById('home-starter-card') || doc.createElement('section');
      cardEl.id = 'home-starter-card';
      cardEl.className = 'home-starter-card';
      cardEl.setAttribute('aria-label', '新手 3 步快速起步');
      cardEl.addEventListener('click', event => {
        const btn = event.target?.closest?.('[data-hsc-act]');
        if (!btn) return;
        event.preventDefault();
        handleAction(btn.dataset.hscAct);
      });
      body.appendChild(cardEl);
    }
    const html = cardHtml({ connected: connectedNow() });
    if (cardEl.dataset.html !== html) {
      cardEl.innerHTML = html;
      cardEl.dataset.html = html;
    }
    return true;
  }

  async function initFacts() {
    state = readState(store);
    if (state.dismissed || state.graduated) {
      factsChecked = true;
      removeCard();
      return;
    }
    const { sessionsCount, meetingsCount } = counts();
    if (sessionsCount > 0 || meetingsCount > 0) {
      state = markGraduated(store);
      factsChecked = true;
      removeCard();
      return;
    }
    if (ipcRenderer && typeof ipcRenderer.invoke === 'function') {
      try {
        const facts = await ipcRenderer.invoke('card-view-style:facts');
        if (facts && facts.ok) {
          historySessionsCount = Math.max(0, Number(facts.sessions) || 0);
          // 隔离测试实例（isolated === true）默认不显示起步卡，避免干扰其他 E2E 首页布局断言（P2-3）。
          hasHistoryFiles = (Array.isArray(facts.historyFiles) && facts.historyFiles.length > 0) || facts.isolated === true;
          if (historySessionsCount > 0 || (Array.isArray(facts.historyFiles) && facts.historyFiles.length > 0)) {
            state = markGraduated(store);
          }
        } else {
          // 读不到事实：宁漏勿扰，保守不弹给可能的老用户。
          hasHistoryFiles = true;
        }
      } catch {
        hasHistoryFiles = true;
      }
    }
    factsChecked = true;
    sync();
  }

  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener('hub:connect-state-changed', () => { if (cardEl) sync(); });
  }
  if (ipcRenderer && typeof ipcRenderer.on === 'function') {
    for (const ch of ['company-api:changed', 'codeagent-pool:changed', 'first-steps:changed']) {
      ipcRenderer.on(ch, () => { if (cardEl) sync(); });
    }
  }

  void initFacts();

  const api = {
    sync,
    dismiss: () => handleAction('dismiss'),
    get visible() { return !!(cardEl && cardEl.isConnected && !cardEl.hidden); },
  };
  if (win) win.__hubStarterCard = api;
  return api;
}

module.exports = {
  STORAGE_KEY,
  readState,
  writeState,
  markDismissed,
  markGraduated,
  shouldShowStarterCard,
  cardHtml,
  mount,
};
