'use strict';
// C30b（2026-12-13）：CodeAgent 会话的卡片方式（serve）没起来、已改用终端继续时，在卡片视图顶部给一句人话：
// 为什么改成了终端、要不要处理。原因用 C30 已脱敏的 codeagentServeFallbackReason（主进程写入，会话文件里也是这份），不另造文案字段。
// 「知道了」按会话 + 原因记在本机（另有本次运行的内存表兜底，存不进本机也不会马上又冒出来）：同一原因不再出现，原因变了会再出现；
// 只在主屏卡片视图显示（后台终端视图、整页面板、改回卡片、切到别的会话时收起）。分屏副屏不显示这条（本期范围只做主屏）。
// 版式照 codeagent-card-hint.js 的顶部提示条（全宽带子盖住背后的终端，卡片层顶部按实测高度让开）；两条同时出现时排在它下面。
// renderer.js 在切会话、切视图（syncBackstageButton）、流式指示刷新（_updateStreamingIndicator）和运行方式字段变化时调 sync()。
const NOTICE_ID = 'codeagent-fallback-notice';
const STORE_KEY = 'hub:codeagentFallbackNoticeDismissed';
const KEEP = 50;

function reasonOf(session, isCodeAgentKind) {
  if (!session || !session.id || !isCodeAgentKind(session.kind) || session.codeagentRunMode === 'serve') return '';
  return typeof session.codeagentServeFallbackReason === 'string' ? session.codeagentServeFallbackReason.trim() : '';
}
function readStore(storage) {
  try { const v = JSON.parse(storage?.getItem(STORE_KEY) || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
// 每个会话记最近确认过的若干条原因（A → B → A 时 A 不再冒出来，Codex 审查 P1）；旧版存的单条字符串照认。
const PER_SESSION = 8;
const reasonsIn = v => (Array.isArray(v) ? v.filter(x => typeof x === 'string') : typeof v === 'string' ? [v] : []);
function isDismissed(id, reason, storage, memory = null) {
  return !!reason && (!!memory?.get(id)?.has(reason) || reasonsIn(readStore(storage)[id]).includes(reason));
}
function rememberDismissed(id, reason, storage, memory = null) {
  if (!id || !reason) return;
  if (memory) { const set = memory.get(id) || new Set(); set.add(reason); memory.set(id, set); }
  if (!storage) return;
  const store = readStore(storage);
  const list = reasonsIn(store[id]).filter(x => x !== reason).concat(reason).slice(-PER_SESSION);
  delete store[id];
  store[id] = list;
  const ids = Object.keys(store);
  for (const old of ids.slice(0, Math.max(0, ids.length - KEEP))) delete store[old];
  try { storage.setItem(STORE_KEY, JSON.stringify(store)); } catch { /* 存不进本机：本次运行靠内存表记住，重开 Hub 后还会再提示一次 */ }
}

// 以主进程推来的会话对象为准同步运行方式和回落原因：改回卡片或不带原因就删掉本地旧原因
// （renderer 多处用 {...旧, ...新} 合并，省略键会让旧原因残留，复审 P1-3）。返回是否有变化。
// 判据：对象带 codeagentRunMode（_toPublic 的公开形状）时以它为准；full=true 表示这是一份完整的会话对象（session-created、休眠恢复回包），
// 主进程建终端会话时 info 里不写 codeagentRunMode（只有 serve 才写，复审 r3 P1-1），这时按终端算。局部更新（不带也不是 full）不动。
function applyRunModeFields(local, session, isCodeAgentKind, { full = false } = {}) {
  if (!local || !session || !isCodeAgentKind(local.kind || session.kind)) return false;
  const mode = typeof session.codeagentRunMode === 'string' ? session.codeagentRunMode : full ? 'pty' : '';
  if (!mode) return false;
  const before = JSON.stringify([local.codeagentRunMode, local.codeagentServeFallbackReason || '']);
  local.codeagentRunMode = mode;
  const reason = mode !== 'serve' && typeof session.codeagentServeFallbackReason === 'string' ? session.codeagentServeFallbackReason : '';
  if (reason) local.codeagentServeFallbackReason = reason; else delete local.codeagentServeFallbackReason;
  return before !== JSON.stringify([local.codeagentRunMode, local.codeagentServeFallbackReason || '']);
}

// 纯判定，单测直接调。
function shouldShow({ session, view = 'card', visible = true, storage, memory = null, isCodeAgentKind }) {
  if (!visible || view !== 'card') return false;
  const reason = reasonOf(session, isCodeAgentKind);
  return !!reason && !isDismissed(session.id, reason, storage, memory);
}

function createFallbackNotice({ document, storage, isCodeAgentKind, t = s => s, ResizeObserver: RO = (typeof ResizeObserver === 'function' ? ResizeObserver : null) }) {
  let styled = false;
  let observer = null;
  const memory = new Map();
  function ensureStyle() {
    if (styled) return;
    styled = true;
    const style = document.createElement('style');
    style.id = `${NOTICE_ID}-style`;
    // .cfn-text 只占一行，过长截断，悬停看全文。最后一条：顶部提示条（codeagent-card-hint）带进度条时的让位规则有两个 :has，
    // 这里重复 id 抬高优先级，保证两条都在时消息区让开两条的高度。样式串里不写中文（界面文字覆盖率检查会当成待翻译文字）。
    style.textContent = `
#${NOTICE_ID} { position: absolute; z-index: 51; left: 0; right: 0; top: calc(var(--term-header-h, 43px) + var(--cch-h, 0px)); padding: 8px 48px 4px 16px;
  background: var(--bg-primary); pointer-events: none; }
#${NOTICE_ID}[hidden], #terminal-panel:not(.card-view-active) > #${NOTICE_ID} { display: none; }
#${NOTICE_ID} .cfn-box { pointer-events: auto; display: flex; align-items: center; gap: 10px; padding: 6px 12px; border: 1px solid var(--border-subtle, #dfe3ea); border-radius: 8px;
  background: var(--surface-raised, #fff); color: var(--fg-muted, #5b6577); font-size: 12.5px; line-height: 1.5; }
#${NOTICE_ID} .cfn-text { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#${NOTICE_ID} .cfn-detail { color: var(--text-primary, #1f2329); }
#${NOTICE_ID} .cfn-ack { flex: none; padding: 2px 10px; border: 1px solid var(--border-subtle, #dcd9e6); border-radius: 6px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
#${NOTICE_ID} .cfn-ack:hover { background: var(--surface-sunken, #f3f4f7); }
#terminal-panel:has(> #session-progress-strip:not([hidden])):not(:has(> #codeagent-card-hint:not([hidden]))) > #${NOTICE_ID} { padding-top: calc(var(--progress-strip-h, 0px) + 14px); }
#terminal-panel#terminal-panel#terminal-panel.card-view-active:has(> #${NOTICE_ID}:not([hidden])) > #msg-overlay { top: calc(var(--term-header-h, 43px) + var(--cch-h, 0px) + var(--cfn-h, 0px)); }
`;
    document.head.appendChild(style);
  }
  function setHeight(el) {
    const panel = document.getElementById('terminal-panel');
    if (panel) panel.style.setProperty('--cfn-h', `${el && !el.hidden ? el.offsetHeight : 0}px`);
  }
  function element() {
    let el = document.getElementById(NOTICE_ID);
    if (el && el.isConnected !== false) return el;
    // 终端面板清空重建过（节点被摘掉）：旧观察者断开，重新建一个（复审 r3 P2-3）。
    if (observer) { try { observer.disconnect(); } catch { /* 已失效 */ } observer = null; }
    const panel = document.getElementById('terminal-panel');
    const overlay = document.getElementById('msg-overlay');
    if (!panel || !overlay) return null;
    ensureStyle();
    el = document.createElement('div');
    el.id = NOTICE_ID;
    el.setAttribute('role', 'status');
    // 整条由本模块用 t() 出字；DOM 翻译器别碰（原因原文和悬停全文里常有中文上游报错，复审 P2-3）。
    el.setAttribute('data-i18n-skip', '');
    el.hidden = true;
    const box = document.createElement('div'); box.className = 'cfn-box';
    const text = document.createElement('span'); text.className = 'cfn-text';
    const lead = document.createElement('span'); lead.className = 'cfn-lead';
    const label = document.createElement('span'); label.className = 'cfn-label';
    const detail = document.createElement('span'); detail.className = 'cfn-detail';
    text.append(lead, label, detail);
    const ack = document.createElement('button'); ack.type = 'button'; ack.className = 'cfn-ack';
    ack.addEventListener('click', () => {
      rememberDismissed(el.dataset.sessionId, el.dataset.reason, storage, memory);
      hide();
    });
    box.append(text, ack);
    el.append(box);
    panel.insertBefore(el, overlay);
    // 进度条、上面那条提示条出现或收起会改变这条的实际高度：尺寸一变就重量，消息区让位始终等于真实高度（复审 P1-1）。
    if (RO) { try { observer = new RO(() => { if (el.isConnected !== false) setHeight(el); }); observer.observe(el); } catch { observer = null; /* 没有 ResizeObserver 时靠每次 sync 重量 */ } }
    return el;
  }
  function hide() {
    const el = document.getElementById(NOTICE_ID);
    if (el && !el.hidden) { el.hidden = true; setHeight(el); }
    else if (!el) { // 节点已被清掉：让位归零、断开旧观察者（复审 r3 P2-3 / r4 P2-2）
      setHeight(null);
      if (observer) { try { observer.disconnect(); } catch { /* 已失效 */ } observer = null; }
    }
  }
  // view：主屏当前视图（'card' | 'pty'）；visible：会话界面在前台（不是主页等整页面板）。
  function sync({ session = null, view = 'card', visible = true } = {}) {
    // 卡片层自己藏着（休眠唤醒占位、切换中的终端占位页）也不画（复审 r3 P2-2）。
    const overlay = document.getElementById('msg-overlay');
    // 渲染层藏卡片层用的是 .hidden 类（唤醒占位页 overlay.classList.add('hidden')），hidden 属性也一并认（复审 r4 P2-1）。
    if (!overlay || overlay.hidden || overlay.classList?.contains('hidden') || !shouldShow({ session, view, visible, storage, memory, isCodeAgentKind })) { hide(); return false; }
    const el = element();
    if (!el) return false;
    const reason = reasonOf(session, isCodeAgentKind);
    const lead = t('卡片方式这次没起来，已自动改用终端继续，对话不受影响，一般不用处理。');
    const label = t('原因：');
    // 会话、原因或界面语言变了才重写文字（切语言后再同步一次就换成新语言）。
    if (el.dataset.sessionId !== session.id || el.dataset.reason !== reason || el.dataset.lead !== lead) {
      el.dataset.sessionId = session.id;
      el.dataset.reason = reason;
      el.dataset.lead = lead;
      el.querySelector('.cfn-lead').textContent = lead;
      el.querySelector('.cfn-label').textContent = label;
      el.querySelector('.cfn-detail').textContent = reason;
      el.querySelector('.cfn-text').title = lead + label + reason; // 一行放不下时截断，鼠标悬停看全文
      el.querySelector('.cfn-ack').textContent = t('知道了');
    }
    el.hidden = false;
    setHeight(el); // 每次都重量：在后台视图里量到的 0 不会留到切回卡片（复审 P1-1）
    return true;
  }
  return { sync, hide };
}

module.exports = { NOTICE_ID, STORE_KEY, KEEP, reasonOf, shouldShow, isDismissed, rememberDismissed, applyRunModeFields, createFallbackNotice };
