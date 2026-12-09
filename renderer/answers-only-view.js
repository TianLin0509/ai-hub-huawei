'use strict';

// 「只看回答」开关（2026-12-09）：输入框工具行「文件」旁边一个按钮，群聊输入框「工具」右边也有一个，两颗共用同一个开关。
// 打开后只留用户的提问和 Agent 的回答（白色卡片，含 📌 开头的回答，见 core/answer-marker.js），思考、进展、工具、文件改动、
// 压缩记录、组队与程序消息都隐藏；再点一次恢复。单会话卡片和群聊卡片都生效。
// 只切换 <html> 上的一个类，隐藏规则写在 styles/simple-chat.css；不重画卡片，切换是即时的，分屏和新来的卡片自动生效。
// 全局一个开关、记在本机（不按会话），重开 Hub 保持上次的选择。
const STORAGE_KEY = 'hub.answersOnly.v1';
const ROOT_CLASS = 'hub-answers-only';

function createAnswersOnlyView({ document, storage }) {
  let on = false;
  try { on = storage?.getItem(STORAGE_KEY) === '1'; } catch { on = false; }
  const buttons = [];
  function paintButton(button) {
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', String(on));
    button.title = on
      ? '正在只看回答：思考、进展、工具和文件改动已隐藏。再点一次恢复完整显示'
      : '只看回答：只显示你的提问和 Agent 的回答，隐藏思考、进展、工具和文件改动';
  }
  function paint() {
    document.documentElement.classList.toggle(ROOT_CLASS, on);
    for (const button of buttons) paintButton(button);
  }
  // 切换会一下子藏起或放出大量内容：记住视口里第一张仍会显示的卡片（用户提问或回答卡）在屏幕上的位置，切完把它放回原处，
  // 用户正在读的地方不跳走。分屏、群聊时每个可见的对话区各记各的。
  function anchorCards() {
    const out = [];
    for (const view of [...document.querySelectorAll('.msg-overlay, .mr-gc-messages')].filter(v => v.getClientRects?.().length)) {
      const top = view.getBoundingClientRect().top;
      const selector = view.matches('.mr-gc-messages') ? '.mr-gc-msg' : ':scope > .turn-card.user, :scope > .turn-card.assistant';
      const card = [...view.querySelectorAll(selector)].find(c => { const r = c.getBoundingClientRect(); return r.height > 0 && r.bottom > top; });
      if (card) out.push({ view, card, offset: card.getBoundingClientRect().top - top });
    }
    return out;
  }
  function restoreAnchor(a) {
    if (!a || !a.card.isConnected) return;
    let card = a.card;
    // 原卡片在新模式下被藏了，就往前找最近一张还看得见的。
    while (card && !card.getClientRects().length) card = card.previousElementSibling;
    if (!card) return;
    // 卡片变矮时，原来露在上方的那截可能已不存在：至少留卡片底部 40px 在视口里。
    const offset = card === a.card ? Math.max(a.offset, 40 - card.getBoundingClientRect().height) : 0;
    a.view.scrollTop += card.getBoundingClientRect().top - a.view.getBoundingClientRect().top - offset;
  }
  function set(value) {
    on = !!value;
    try { storage?.setItem(STORAGE_KEY, on ? '1' : '0'); } catch { /* 记不住只影响下次启动的默认值 */ }
    let anchors = [];
    try { anchors = anchorCards(); } catch { anchors = []; }
    paint();
    for (const anchor of anchors) { try { restoreAnchor(anchor); } catch { /* 定位失败只影响滚动位置 */ } }
    try { document.dispatchEvent(new (document.defaultView?.CustomEvent || CustomEvent)('hub:answers-only-changed', { detail: { on } })); } catch { /* 无监听者也不影响切换 */ }
  }
  function makeButton(className = 'btn-zoom composer-answers-only-btn') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = '只看回答';
    button.addEventListener('click', event => { event?.preventDefault?.(); event?.stopPropagation?.(); set(!on); });
    buttons.push(button);
    paintButton(button);
    return button;
  }
  const button = makeButton();
  paint();
  return { button, makeButton, set, isOn: () => on };
}

function mountAnswersOnlyView(win = typeof window !== 'undefined' ? window : null) {
  if (!win || !win.document) return null;
  if (win.__answersOnlyView) return win.__answersOnlyView;
  let storage = null;
  try { storage = win.localStorage; } catch { storage = null; }
  win.__answersOnlyView = createAnswersOnlyView({ document: win.document, storage });
  return win.__answersOnlyView;
}

module.exports = { createAnswersOnlyView, mountAnswersOnlyView, STORAGE_KEY, ROOT_CLASS };
