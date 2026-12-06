'use strict';
// CodeAgent 卡片视图顶部提示条（2026-12-02）：CodeAgent 自身界面变化（如 11-30 起换成更长的滚动公告，终端逐字重画）
// 会让卡片视图里第一句发出去没反应、卡片空白。这类情况先切到「后台」真实终端把这一句跑通，再切回卡片一般就恢复。
// 这个会话出现第一条回答后自动消失并记住；点「已知晓」后所有会话都不再显示（内容大改时换 ACK_VERSION 重新提示）。
// renderer.js 的 syncBackstageButton 每次切会话、切视图都会调 sync()；卡片层有新回答时由 MutationObserver 再判一次。

const ACK_KEY = 'hub:codeagentCardHintAck';
const ACK_VERSION = 'v1';
const ANSWERED_KEY = 'hub:codeagentCardHintAnswered';
const ANSWERED_MAX = 300;
const SHOW_DELAY_MS = 1200; // 切到会话后等历史卡片挂上再决定，老会话不闪一下
const HINT_ID = 'codeagent-card-hint';

// 纯判定，单测直接调。channelClass 来自 backstage-session-matrix.sessionChannelClass。
function shouldShow({ session, channelClass, view, visible, acked, answered, isCodeAgentKind }) {
  if (!visible || acked || view !== 'card' || !session || !session.id) return false;
  if (!isCodeAgentKind(session.kind) || channelClass !== 'pty') return false;
  return !answered;
}

// 卡片层里算不算「已经拿到回答」：有一张正常渲染的助手卡、且正文不空。
// staleCards 是切会话前就在卡片层里的卡（可能是上一个会话的），不算。
function hasAnswerCard(overlay, staleCards) {
  if (!overlay) return false;
  for (const card of overlay.querySelectorAll('.turn-card.assistant:not(.turn-render-error)')) {
    if (staleCards && staleCards.has(card)) continue;
    const body = card.querySelector('.turn-body');
    if (body && body.textContent.trim()) return true;
  }
  return false;
}

function readAnswered(storage) {
  try { const list = JSON.parse(storage.getItem(ANSWERED_KEY) || '[]'); return Array.isArray(list) ? list : []; }
  catch { return []; }
}

function createCodeAgentCardHint({ document, storage, isCodeAgentKind, channelClassOf, clickBackstage, getActiveSessionId = () => null, setTimeout: later = setTimeout, clearTimeout: cancel = clearTimeout }) {
  let current = { session: null, view: null, visible: false };
  let lastSessionId = null;
  let staleCards = new WeakSet();
  let pending = null;
  let observer = null;
  let styled = false;
  const answeredSet = new Set(readAnswered(storage));
  const acked = () => { try { return storage.getItem(ACK_KEY) === ACK_VERSION; } catch { return false; } };

  function rememberAnswered(id) {
    if (answeredSet.has(id)) return;
    answeredSet.add(id);
    const list = [...answeredSet].slice(-ANSWERED_MAX);
    try { storage.setItem(ANSWERED_KEY, JSON.stringify(list)); } catch { /* 存不下就只在本次运行内记住 */ }
  }

  function ensureStyle() {
    if (styled) return;
    styled = true;
    const style = document.createElement('style');
    style.id = `${HINT_ID}-style`;
    // 外层是一条和卡片层同底色的全宽带子（盖住背后的终端），内层才是提示框；卡片层顶部按外层实测高度让开。
    style.textContent = `
#${HINT_ID} { position: absolute; z-index: 51; left: 0; right: 0; top: var(--term-header-h, 43px); padding: 8px 48px 4px 16px;
  background: var(--bg-primary); pointer-events: none; }
#${HINT_ID}[hidden], #terminal-panel:not(.card-view-active) > #${HINT_ID} { display: none; }
#terminal-panel:has(> #session-progress-strip:not([hidden])) > #${HINT_ID} { padding-top: calc(var(--progress-strip-h, 0px) + 14px); }
#${HINT_ID} .cch-box { pointer-events: auto; display: flex; align-items: center; gap: 10px; padding: 6px 12px; border: 1px solid var(--border-subtle, #dfe3ea); border-radius: 8px;
  background: var(--surface-raised, #fff); color: var(--fg-muted, #5b6577); font-size: 12.5px; line-height: 1.5; }
#${HINT_ID} .cch-text { flex: 1; min-width: 0; }
#${HINT_ID} .cch-link { padding: 0 2px; border: 0; background: none; color: var(--brand-text, var(--brand, #3478f6)); font: inherit; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
#${HINT_ID} .cch-ack { flex: none; padding: 2px 10px; border: 1px solid var(--border-subtle, #dcd9e6); border-radius: 6px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
#${HINT_ID} .cch-ack:hover { background: var(--surface-sunken, #f3f4f7); }
#terminal-panel.card-view-active:has(> #${HINT_ID}:not([hidden])) > #msg-overlay,
#terminal-panel.card-view-active:has(> #${HINT_ID}:not([hidden])):has(> #session-progress-strip:not([hidden])) > #msg-overlay { top: calc(var(--term-header-h, 43px) + var(--cch-h, 0px)); }
`;
    document.head.appendChild(style);
  }

  function element() {
    let el = document.getElementById(HINT_ID);
    if (el) return el;
    const panel = document.getElementById('terminal-panel');
    const overlay = document.getElementById('msg-overlay');
    if (!panel || !overlay) return null;
    ensureStyle();
    el = document.createElement('div');
    el.id = HINT_ID;
    el.setAttribute('role', 'note');
    el.hidden = true;
    el.innerHTML = '<div class="cch-box"><span class="cch-text">卡片显示异常（如第一句发出后没反应、卡片空白）时，先点<button type="button" class="cch-link" data-cch="backstage" title="切到后台真实终端">「后台」</button>在真实终端里把这句跑通，再切回卡片，一般就能恢复。收到第一条回答后这条提示会自动消失。</span>'
      + '<button type="button" class="cch-ack" data-cch="ack">已知晓</button></div>';
    el.addEventListener('click', event => {
      const act = event.target.closest('[data-cch]')?.dataset.cch;
      if (act === 'ack') {
        try { storage.setItem(ACK_KEY, ACK_VERSION); } catch { /* 存不下也先关掉 */ }
        hide();
      } else if (act === 'backstage') {
        clickBackstage();
      }
    });
    panel.insertBefore(el, overlay);
    return el;
  }

  function setHeight(el) {
    const panel = document.getElementById('terminal-panel');
    if (panel) panel.style.setProperty('--cch-h', `${el && !el.hidden ? el.offsetHeight : 0}px`);
  }

  function hide() {
    if (pending) { cancel(pending); pending = null; }
    const el = document.getElementById(HINT_ID);
    if (el && !el.hidden) { el.hidden = true; setHeight(el); }
  }

  function overlay() { return document.getElementById('msg-overlay'); }

  // 有新回答就记住并收起；卡片层整体换内容（切会话、加载历史）也会走到这里。
  function watch() {
    if (observer || typeof MutationObserver === 'undefined') return;
    const target = overlay();
    if (!target) return;
    observer = new MutationObserver(() => evaluate());
    observer.observe(target, { childList: true, subtree: true, characterData: true });
  }

  function evaluate({ allowShow = false } = {}) {
    const { session, view, visible } = current;
    const id = session && session.id;
    // 切会话途中卡片层可能已换成新会话的卡，而 sync 还没到：会话对不上时不记。
    const settled = !getActiveSessionId() || getActiveSessionId() === id;
    if (id && settled && isCodeAgentKind(session.kind) && hasAnswerCard(overlay(), staleCards)) rememberAnswered(id);
    const show = shouldShow({ session, view, visible, acked: acked(), answered: !!id && answeredSet.has(id),
      channelClass: channelClassOf(session), isCodeAgentKind });
    if (!show) { hide(); return; }
    const el = document.getElementById(HINT_ID);
    if (el && !el.hidden) return;
    if (!allowShow) return;
    const node = element();
    if (!node) return;
    node.hidden = false;
    setHeight(node);
  }

  function sync({ session, view, visible }) {
    const id = session && session.id || null;
    if (id !== lastSessionId) {
      // 切会话：此刻卡片层里的卡都属于上一个会话，不能拿来判这个会话「已回答」。
      staleCards = new WeakSet(overlay() ? overlay().querySelectorAll('.turn-card') : []);
      lastSessionId = id;
      hide();
    }
    current = { session, view, visible };
    watch();
    evaluate();
    const el = document.getElementById(HINT_ID);
    if ((!el || el.hidden) && !pending && shouldShow({ session, view, visible, acked: acked(), answered: !!id && answeredSet.has(id), channelClass: channelClassOf(session), isCodeAgentKind })) {
      pending = later(() => { pending = null; evaluate({ allowShow: true }); }, SHOW_DELAY_MS);
    }
  }

  return { sync, hide };
}

module.exports = { createCodeAgentCardHint, shouldShow, hasAnswerCard, ACK_KEY, ACK_VERSION, ANSWERED_KEY, HINT_ID };
