'use strict';

// 常驻提示条：要用户手动关的提示（公司模型换号、退回个人号、反代没就绪的原因和处理办法）。
// 2.6 秒的轻提示（groupchat-fork-ui showForkToast）来不及读完这类较长的说明，2026-11-06 改为常驻、手动关。
// 同样的文字已经在显示就不再叠一条；多条按到达顺序叠放在右上角。

const STACK_ID = 'hub-sticky-notices';

function appendActionButton(document, host, label, run) {
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'hub-sticky-notice-close'; button.textContent = label;
  Object.assign(button.style, { marginLeft: '8px', cursor: 'pointer', font: 'inherit', flex: 'none' });
  button.addEventListener('click', async () => {
    button.disabled = true;
    try { await run(); }
    catch (error) { button.textContent = `${error.message || '操作失败'}，点击重试`; }
    finally { button.disabled = false; }
  });
  host.appendChild(button);
  return button;
}

function appendCodeAgentLoginButton(document, host, ipcRenderer) {
  return appendActionButton(document, host, '登录', async () => {
    const result = await ipcRenderer.invoke('codeagent-pool:personal-login');
    if (result?.ok === false) throw new Error(result.error || '登录窗口未能打开');
  });
}

// 登录过期的会话（Issue #17）：在终端外重新登录后，正在跑的 CodeAgent 还停在登录提示、读不到新凭据，输入框回不来。
// 提示条上第二个按钮「登录好了，重启会话」：按原对话重启这个会话（restart-session），成功后收起提示条；进行中按钮写「正在重启…」。
// restart：界面的原地重启（renderer.js restartSessionInPlace，画面留在会话里）；没给时才直接调 restart-session。
function appendCodeAgentRestartButton(document, host, ipcRenderer, sessionId, onDone, restart = null) {
  let button = null;
  button = appendActionButton(document, host, '登录好了，重启会话', async () => {
    button.textContent = '正在重启会话…';
    const result = typeof restart === 'function' ? await restart(sessionId) : await ipcRenderer.invoke('restart-session', sessionId);
    // 失败原因放悬停说明，按钮上只写短句，免得挤掉提示正文（审查 P2-1）。
    if (!result || result.ok === false) { button.title = (result && result.message) || ''; throw new Error('会话重启失败'); }
    button.textContent = '已重启';
    if (typeof onDone === 'function') onDone();
  });
  return button;
}

function stack(document) {
  let el = document.getElementById(STACK_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = STACK_ID;
    Object.assign(el.style, {
      // 右上角：右下角会挡住输入框和发送按钮（2026-11-06 1440 宽截图自查）。
      position: 'fixed', right: '20px', top: '64px', zIndex: '100001', display: 'flex', flexDirection: 'column', gap: '8px',
      maxWidth: 'min(460px, calc(100vw - 40px))',
    });
    document.body.appendChild(el);
  }
  return el;
}

// 属于某个会话的常驻提示（2026-12-05 巡逻）：只在该会话的面板露在屏上时显示；切到别的页面或会话先藏起来，回来再出现。
// 原先一直挂在右上角，跨页遮住资源页「返回」等页头按钮。只改显示范围，提示本身、文案和次数不变；不带会话的全局提示照旧常显。
function cssEscape(document, value) {
  const css = document.defaultView && document.defaultView.CSS;
  return css && typeof css.escape === 'function' ? css.escape(String(value)) : String(value).replace(/["\\]/g, '\\$&');
}

// 判「该会话的面板在屏上」：以输入框为锚点；输入框高 0（群聊成员、只读、折叠态）就往上找第一个有尺寸的外层面板。
// 找不到该会话的输入框时：
//   有外层锚点（群聊成员：所在群聊面板）就看锚点在不在屏上；
//   要用户动手的提示（带「打开后台」等按钮）照旧常显——成员卡在等授权时群聊会静默停住，不能藏；
//   纯说明类提示出现 10 秒内（新建会话、输入框还没挂上）显示，之后藏。
// 休眠、关闭、删除、进程丢失都会直接收掉提示（removeSessionNotices），不会再把已休眠会话的提示亮到全站。
const MOUNT_GRACE_MS = 10000;
function elementOnScreen(document, el) {
  if (!el || !el.getBoundingClientRect) return false;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 20));
  return !!hit && (hit === el || el.contains(hit));
}
function sessionOnScreen(document, sessionId, shownAt = 0, item = null) {
  if (typeof document.querySelectorAll !== 'function' || typeof document.elementFromPoint !== 'function') return true;
  const bars = [...document.querySelectorAll(`.floating-input-bar[data-session-id="${cssEscape(document, sessionId)}"]`)];
  if (!bars.length) {
    if (item && typeof item._stickyAnchor === 'function') {
      let anchor = null;
      try { anchor = item._stickyAnchor(); } catch { anchor = null; }
      return elementOnScreen(document, anchor);
    }
    if (item && item.dataset && item.dataset.needsAction === '1') return true;
    return Date.now() - shownAt < MOUNT_GRACE_MS;
  }
  for (const bar of bars) {
    let anchor = bar;
    while (anchor && anchor !== document.body) {
      const r = anchor.getBoundingClientRect();
      if (r.width && r.height) break;
      anchor = anchor.parentElement;
    }
    if (!anchor || anchor === document.body) continue;
    const r = anchor.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 20));
    if (hit && (hit === anchor || anchor.contains(hit))) return true;
  }
  return false;
}

function stopScopeWatch(document) {
  const win = document.defaultView;
  if (!win) return;
  if (win.__hubStickyScopeTimer) { win.clearTimeout(win.__hubStickyScopeTimer); win.__hubStickyScopeTimer = null; }
  if (win.__hubStickyScopeClick && typeof document.removeEventListener === 'function') {
    document.removeEventListener('click', win.__hubStickyScopeClick, true);
  }
  win.__hubStickyScopeClick = null;
}

// 返回会话提示条数；document.__hubStickyShown 记下其中正显示的条数，供轮询决定快慢。
function syncSessionScopedNotices(document) {
  const root = document.getElementById(STACK_ID);
  let scoped = 0, shown = 0;
  for (const item of root ? [...root.children] : []) {
    if (!item.dataset || !item.dataset.sessionId) continue;
    scoped += 1;
    const show = sessionOnScreen(document, item.dataset.sessionId, Number(item.dataset.shownAt) || 0, item);
    const display = show ? 'flex' : 'none';
    if (show) shown += 1;
    if (item.style.display === display) continue;
    item.style.display = display;
    if (show) item._stickyAutoClose?.resume(); else item._stickyAutoClose?.pause();
  }
  try { document.__hubStickyShown = shown; } catch { /* 只读文档对象 */ }
  return scoped;
}

// 会话关闭或删除时收掉它的提示（带按钮的不会自动收），没有会话提示后轮询和点击监听随之停止。
function removeSessionNotices(document, sessionId) {
  const root = document.getElementById(STACK_ID);
  if (!root || sessionId == null) return 0;
  let removed = 0;
  for (const item of [...root.children]) {
    if (item.dataset && item.dataset.sessionId === String(sessionId)) { item._stickyAutoClose?.pause(); item.remove(); removed += 1; }
  }
  if (![...root.children].some(item => item.dataset && item.dataset.sessionId)) stopScopeWatch(document);
  return removed;
}

// 页面切换的入口很多（左栏、快捷键、弹窗），统一用一个轻量轮询兜住；没有会话提示时自动停。点击后立刻再对一次，减少闪现。
function watchSessionScopedNotices(document) {
  const win = document.defaultView;
  syncSessionScopedNotices(document);
  if (!win || typeof win.setTimeout !== 'function' || win.__hubStickyScopeTimer) return;
  // 有提示正显示时 400ms 对一次（切走要及时藏）；全都藏着时（会话没打开、群聊成员）降到 2 秒一次，点击时另外立刻对一次。
  const delay = () => (document.__hubStickyShown ? 400 : 2000);
  const tick = () => {
    win.__hubStickyScopeTimer = null;
    if (!syncSessionScopedNotices(document)) { stopScopeWatch(document); return; }
    win.__hubStickyScopeTimer = win.setTimeout(tick, delay());
  };
  win.__hubStickyScopeTimer = win.setTimeout(tick, delay());
  if (!win.__hubStickyScopeClick && typeof document.addEventListener === 'function') {
    win.__hubStickyScopeClick = () => win.setTimeout(() => syncSessionScopedNotices(document), 0);
    document.addEventListener('click', win.__hubStickyScopeClick, true);
  }
}

function showStickyNotice(document, message, level = 'warning', options = {}) {
  const text = String(message || '').trim();
  if (!text) return null;
  const root = stack(document);
  const key = options.key || text;
  for (const item of root.children) {
    if ((item.dataset.noticeKey || item.dataset.text) !== key) continue;
    // 同一个 key 来了新文字（例如同类故障的原因细节变了）：就地换成新文字，不留过期内容。
    if (item.dataset.text !== text) {
      item.dataset.text = text; item.title = text;
      const line = item.querySelector?.('.hub-sticky-notice-line') || item.children?.[0]?.children?.[0];
      if (line) line.textContent = text.split(/\r?\n/)[0];
    }
    // 同一条提示升级为必须看到的（登录失效、阻断、错误等）：取消按会话显隐，立刻常显。
    if (options.keepVisible && item.dataset.sessionId) {
      delete item.dataset.sessionId; item.style.display = 'flex'; item._stickyAutoClose?.resume();
    }
    return item;
  }
  const item = document.createElement('div');
  item.className = 'hub-sticky-notice';
  item.dataset.text = text;
  item.dataset.noticeKey = key;
  item.dataset.level = level === 'error' ? 'error' : 'warning';
  item.setAttribute('role', level === 'error' ? 'alert' : 'status');
  // 一行紧凑样式（2026-11-24 提示大清理）：只显示第一行，完整文字悬停看；细色条、无大阴影。
  Object.assign(item.style, {
    display: 'flex', alignItems: 'center', gap: '6px', padding: '2px 4px 2px 8px', borderRadius: '6px',
    background: 'var(--hw-surface, #ffffff)', color: 'var(--hw-text-1, #182431)',
    border: '1px solid var(--hw-line, rgba(24,36,49,.14))',
    borderLeft: `2px solid ${level === 'error' ? 'var(--hw-red, #d63b3b)' : 'var(--hw-amber, #e8780c)'}`,
    boxShadow: '0 1px 4px rgba(0,0,0,.08)', font: '12px/1.5 "Microsoft YaHei", "Segoe UI", sans-serif',
  });
  item.title = text;
  const body = document.createElement('div');
  body.className = 'hub-sticky-notice-text';
  Object.assign(body.style, { flex: '1', minWidth: '0', display: 'flex', alignItems: 'center', gap: '6px', whiteSpace: 'nowrap' });
  const line = document.createElement('span');
  line.className = 'hub-sticky-notice-line';
  Object.assign(line.style, { minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis' });
  line.textContent = text.split(/\r?\n/)[0];
  body.appendChild(line);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'hub-sticky-notice-close';
  close.textContent = '×';
  close.title = '关闭这条提示';
  Object.assign(close.style, {
    flex: 'none', border: '1px solid var(--hw-line, #d5dae0)', borderRadius: '6px', background: 'transparent',
    color: 'var(--hw-text-2, #58626d)', font: 'inherit', fontSize: '12px', padding: '2px 8px', cursor: 'pointer',
  });
  close.addEventListener('click', () => {
    if (close.disabled) return;
    item._stickyAutoClose?.pause();
    item.remove();
    if (item.dataset.sessionId) syncSessionScopedNotices(document) || stopScopeWatch(document);
    if (options.onClose) Promise.resolve(options.onClose()).catch(error => console.warn('[model-confirmation] 取消失败：', error.message));
  });
  // 错误类（5.5.24）：命中已知问题时在原文下直接给解法；悬停这条提示时出现「问问 Agent」「一键反馈」。
  if (level === 'error') {
    try {
      const card = require('./hub-error-card');
      const ctx = { area: 'notice', title: text.split(/\r?\n/)[0].slice(0, 120), symptom: text, details: text };
      const extra = document.createElement('div');
      extra.innerHTML = card.knownHtml(ctx) + card.assistHtml(ctx);
      body.append(...extra.childNodes);
    } catch (error) { console.warn('[sticky-notice] 求助按钮没挂上：', error && error.message); }
  }
  item.append(body, close);
  root.appendChild(item);
  // 不常驻：没有要用户点的按钮的，15 秒后自己收起（悬停时不收）；带「登录」等按钮的留到用户处理。
  const autoCloseMs = options.onClose ? 0 : (options.autoCloseMs ?? 15000);
  if (autoCloseMs > 0) {
    // 计的是「露在屏上的累计时长」：按会话藏起时暂停并扣掉已显示的时间，再露出来按剩余时间接着算（反复切会话也会到点收起）。
    let timer = null, remaining = autoCloseMs, armedAt = 0;
    const fire = () => { timer = null; if (!item.dataset.action && item.isConnected !== false) item.remove(); };
    const run = () => { clearTimeout(timer); armedAt = Date.now(); timer = setTimeout(fire, Math.max(0, remaining)); timer?.unref?.(); };
    const pause = () => { if (!timer) return; clearTimeout(timer); timer = null; remaining = Math.max(0, remaining - (Date.now() - armedAt)); };
    item.addEventListener('mouseenter', pause);
    // 悬停看完再移开：照旧从头给满 15 秒。
    item.addEventListener('mouseleave', () => { remaining = autoCloseMs; if (item.style.display !== 'none') run(); });
    item._stickyAutoClose = { pause, resume: () => { if (!timer) run(); } };
    run();
  }
  if (options.sessionId) {
    item.dataset.sessionId = String(options.sessionId);
    item.dataset.shownAt = String(Date.now());
    if (options.needsAction) item.dataset.needsAction = '1';
    if (typeof options.anchor === 'function') item._stickyAnchor = options.anchor;
    watchSessionScopedNotices(document);
  }
  return item;
}

// 按 key 收掉提示条（后台状态已恢复时用）；key 也按前缀匹配（'lan-pool:host-error' 收掉 'lan-pool:host-error:EADDRINUSE'）。返回收掉的条数。
function dismissStickyNotice(document, key) {
  const root = document.getElementById(STACK_ID);
  if (!root || !key) return 0;
  let removed = 0;
  for (const item of [...root.children]) {
    const itemKey = item.dataset.noticeKey || item.dataset.text;
    if (itemKey !== String(key) && !String(itemKey).startsWith(String(key) + ':')) continue;
    item._stickyAutoClose?.pause(); item.remove(); removed += 1;
  }
  return removed;
}

// 「原模型不可用，换一个继续」卡片（2026-11-12 重做版式）：标题一句话说清要做什么，原模型和原因单列，
// 下拉框选替代模型，底部「保持暂停 / 切换并继续」两个胶囊按钮。样式在 styles/model-notice.css，颜色走 --hw-* 主题变量。
function ensureModelNoticeStyle(document) {
  if (!document.head || document.getElementById('hub-model-notice-style')) return;
  const link = document.createElement('link');
  link.id = 'hub-model-notice-style'; link.rel = 'stylesheet'; link.href = 'styles/model-notice.css';
  document.head.appendChild(link);
}

function el(document, tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function modelNoticeReason(payload) {
  if (payload.reason) return String(payload.reason);
  const hit = String(payload.message || '').match(/不可用（([^）]+)）/);
  return hit ? hit[1] : '';
}

function showUnavailableModelNotice(document, payload, onSelect, onCancel) {
  const creating = payload.creation === true;
  const models = [...new Set([...(payload.availableModels || []), payload.suggestedModel])].filter(id => require('../core/codeagent-models').isSafeModelId(id));
  const suggested = models.includes(payload.suggestedModel) ? payload.suggestedModel : models[0];
  const original = payload.originalModel || '';
  const reason = modelNoticeReason(payload);
  const context = String(payload.contextLabel || '').replace(/^会话\s+/, '');
  const outcome = suggested
    ? (creating ? '确认后用新模型创建会话；取消则不创建。' : '确认后用新模型继续发送原消息；取消则会话保持暂停。')
    : (creating ? '暂无可用替代模型，未创建会话。' : '暂无可用替代模型，本条消息未发送。') + '请到「Token」页确认登录，再点击模型重新获取清单；恢复后重新发送。';
  const text = [payload.message, original && !String(payload.message).includes(original) ? `原模型 ${original} 不可用。` : '',
    suggested ? `建议换成 ${suggested}。` : '', outcome].filter(Boolean).join('\n');
  const root = stack(document);
  const key = payload.requestId || (payload.sessionId ? `model:${payload.sessionId}:${text}` : text);
  for (const item of root.children) if ((item.dataset.noticeKey || item.dataset.text) === key) return item;
  // 没有可换的模型（2026-12-07）：没什么可选，不出大卡（原先只剩一个「知道了」）；改成右上角一行可 × 的提示，
  // 写清原因和下一步，旁边一个「去账号页」。新建会话的确认这时直接按取消回给主进程，不让它一直等。
  if (!models.length) return showNoAlternativeNotice(document, { payload, key, creating, original, reason, onCancel });
  ensureModelNoticeStyle(document);

  const title = creating ? '新建会话需要换个模型' : '需要换个模型才能继续';
  const item = el(document, 'div', 'hub-sticky-notice hub-model-notice');
  Object.assign(item.dataset, { text, noticeKey: key, level: 'warning' });
  item.setAttribute('role', 'alertdialog');
  item.setAttribute('aria-label', title);

  const body = el(document, 'div', 'hmn-body');
  const head = el(document, 'div', 'hmn-head');
  const titles = el(document, 'div', 'hmn-titles');
  titles.appendChild(el(document, 'div', 'hmn-title', title));
  if (context) { const sub = el(document, 'div', 'hmn-context', context); sub.title = context; titles.appendChild(sub); }
  const closeX = el(document, 'button', 'hmn-close', '×');
  closeX.type = 'button';
  closeX.title = creating ? '关闭（不创建会话）' : '关闭（会话继续暂停）';
  closeX.setAttribute('aria-label', closeX.title);
  head.append(el(document, 'span', 'hmn-icon', '!'), titles, closeX);
  body.appendChild(head);

  if (original) {
    const fact = el(document, 'div', 'hmn-fact');
    const line = el(document, 'div', 'hmn-fact-line');
    line.append(el(document, 'span', 'hmn-fact-label', '原模型'), el(document, 'code', 'hmn-model', original), el(document, 'span', 'hmn-badge', '暂时用不了'));
    fact.appendChild(line);
    if (reason) fact.appendChild(el(document, 'div', 'hmn-fact-reason', `原因：${reason}`));
    body.appendChild(fact);
  } else body.appendChild(el(document, 'div', 'hmn-message', String(payload.message || '')));

  const parts = {};
  if (models.length) {
    const field = el(document, 'label', 'hmn-field');
    const select = el(document, 'select', 'hmn-select');
    select.setAttribute('aria-label', '选择可用模型');
    for (const model of models) {
      const option = el(document, 'option', '', model === suggested ? `${model}（推荐）` : model);
      option.value = model; select.appendChild(option);
    }
    select.value = suggested;
    select.title = suggested;
    select.addEventListener('change', () => { select.title = select.value; });
    field.append(el(document, 'div', 'hmn-field-label', '换成'), select);
    body.appendChild(field);
    parts.select = select;
  }
  body.appendChild(el(document, 'div', 'hmn-note', outcome));
  const errorLine = el(document, 'div', 'hmn-error');
  errorLine.setAttribute('role', 'alert');
  body.appendChild(errorLine);

  const actions = el(document, 'div', 'hmn-actions');
  const cancel = el(document, 'button', 'hmn-btn', creating ? '取消，不创建' : '保持暂停');
  cancel.type = 'button';
  cancel.title = creating ? '取消这次创建，不启动会话' : '关闭这张卡片，会话继续暂停';
  // ×、ESC（焦点在卡片里）和「保持暂停 / 取消」是同一个动作；切换进行中不响应。
  const dismiss = () => {
    if (cancel.disabled) return;
    item.remove();
    if (onCancel) Promise.resolve(onCancel()).catch(error => console.warn('[model-confirmation] 取消失败：', error.message));
  };
  cancel.addEventListener('click', dismiss);
  closeX.addEventListener('click', dismiss);
  item.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation?.(); dismiss(); } });
  actions.appendChild(cancel);
  parts.cancel = cancel;
  if (models.length) {
    const confirm = el(document, 'button', 'hmn-btn hmn-primary', creating ? '换成它并创建' : '切换并继续');
    confirm.type = 'button';
    confirm.addEventListener('click', async () => {
      const label = confirm.textContent;
      confirm.disabled = true; parts.select.disabled = true; cancel.disabled = true;
      confirm.textContent = '正在切换…'; errorLine.textContent = '';
      try {
        const result = await onSelect(parts.select.value);
        if (!result?.ok) throw new Error(result?.message || '模型未能切换');
        item.remove();
      } catch (error) { errorLine.textContent = `${error.message || '模型未能切换'}；可以换一个模型或再试一次。`; }
      finally { confirm.disabled = false; parts.select.disabled = false; cancel.disabled = false; confirm.textContent = label; }
    });
    actions.appendChild(confirm);
    parts.confirm = confirm;
    item.dataset.modelAction = payload.sessionId;
    item.dataset.modelRequestId = payload.requestId || '';
  }
  item.append(body, actions);
  item.modelParts = parts;
  parts.close = closeX;
  root.appendChild(item);
  return item;
}

function showNoAlternativeNotice(document, { payload, key, creating, original, reason, onCancel }) {
  const line = `暂无可用替代模型：${original ? `原模型 ${original} 用不了` : '当前模型用不了'}，${creating ? '会话没有创建' : '这条消息没有发出'}`;
  const detail = [reason ? `原因：${reason}` : '', `下一步：到「Token」页确认登录，再点模型重新获取清单；恢复后重新${creating ? '新建会话' : '发送'}。`].filter(Boolean).join('\n');
  const item = showStickyNotice(document, `${line}\n${detail}`, 'warning', { key, autoCloseMs: 0,
    ...(!creating && payload.sessionId ? { sessionId: payload.sessionId, needsAction: true } : {}) });
  if (!item) return null;
  item.classList?.add('hub-model-notice-line');
  item.modelParts = {};
  const host = item.querySelector?.('.hub-sticky-notice-text') || item.children?.[0];
  if (host && document.getElementById) {
    const go = appendActionButton(document, host, '去 Token 页', async () => {
      const rail = document.getElementById('btn-rail-accounts');
      if (!rail) throw new Error('这个版本没有 Token 页');
      rail.click();
    });
    Object.assign(go.style, { flex: 'none', border: '1px solid var(--hw-line, #d5dae0)', borderRadius: '6px', background: 'transparent',
      color: 'var(--hw-brand, #0A59F7)', fontSize: '12px', padding: '1px 8px' });
  }
  if (creating && onCancel) Promise.resolve(onCancel()).catch(error => console.warn('[model-confirmation] 取消失败：', error.message));
  return item;
}

function registerModelCreationConfirmation(ipcRenderer, document) {
  ipcRenderer.on('session-model-confirmation-dismissed', (_event, payload) => {
    const root = document.getElementById(STACK_ID);
    if (root) for (const item of [...root.children]) if (item.dataset.noticeKey === payload.requestId) item.remove();
  });
  ipcRenderer.on('session-model-create-confirm', (_event, payload) => {
    if (payload.creation === false && payload.sessionId) {
      const root = document.getElementById(STACK_ID);
      if (root) for (const item of [...root.children]) {
        if (item.dataset.modelAction === payload.sessionId && !item.dataset.modelRequestId) item.remove();
      }
    }
    showUnavailableModelNotice(document, { ...payload, creation: payload.creation !== false },
      modelId => ipcRenderer.invoke('session:model-create-decision', { requestId: payload.requestId, modelId }),
      () => ipcRenderer.invoke('session:model-create-decision', { requestId: payload.requestId, cancel: true }));
  });
}

module.exports = { appendActionButton, appendCodeAgentLoginButton, appendCodeAgentRestartButton, showStickyNotice, dismissStickyNotice, syncSessionScopedNotices, removeSessionNotices, showUnavailableModelNotice, registerModelCreationConfirmation, STACK_ID };
