'use strict';

// 对话流里的决策卡（结果不明 / 可能没送到 / 需要在终端里做）；接管与回到卡片的 IPC。
// 只依赖传入的 document / ipcRenderer，方便单测用假对象驱动。

const { createChannelStateStore, deriveChannelStatus, deriveChannelDecisions } = require('./channel-status.js');

const STACK_CLASS = 'channel-decisions';

function createChannelUi({ document: doc, ipcRenderer, getSession = () => null, getActiveSessionId = () => null,
  terminalSize = () => ({}), onWithdrawn = null, onTakeover = null,
  getOverlay = () => null, onChange = () => {}, showToast = () => {}, store = createChannelStateStore() } = {}) {
  const takeoverBusy = new Set();
  // U06：交接期间发出的话被主进程排进待发箱（{ok:true, queued:true}），气泡标「排队中」，交接完成、待发箱清空后去掉。
  const queuedCards = new Map();
  let observer = null;
  let observedOverlay = null;
  let positioning = false;

  store.onChange(sessionId => {
    releaseQueued(sessionId);
    if (sessionId === getActiveSessionId()) paintDecisions(sessionId);
    onChange(sessionId);
  });

  if (ipcRenderer && typeof ipcRenderer.on === 'function') {
    ipcRenderer.on('channel-state', (_event, payload) => { store.apply(payload); });
  }

  function statusFor(session, { now = Date.now(), runtime = null } = {}) {
    if (!session) return deriveChannelStatus(null, null, { now, runtime });
    return deriveChannelStatus(session, store.get(session.id), { now, runtime });
  }

  async function invoke(channel, payload, failText) {
    try {
      const result = await ipcRenderer.invoke(channel, payload);
      // 热接失败由对话流里的两选卡说明（K5），不再弹错误提示。
      if (result && result.ok === false && result.hotAttachFailed) return result;
      // 已退回原来的方式、或被更新的操作取代：会话照常能用，状态行有一句话，不弹错误提示。
      // failed（两边都没接上）由状态行的「打开后台」按钮说明，也不再叠一条弹窗。
      if (result && result.ok === false && (result.quiet || result.superseded || result.failed)) return result;
      if (result && result.ok === false) {
        showToast(`${failText}：${result.error || result.message || '未确认'}`, 'error');
        return result;
      }
      return result || { ok: true };
    } catch (error) {
      showToast(`${failText}：${error && error.message || error}`, 'error');
      return { ok: false, error: String(error && error.message || error) };
    }
  }

  // to：'pty'（默认本轮结束后切）、'pty-now'（立即切，会打断）、'structured'（交回结构化）、
  // 'force'（强制用终端打开：不排队，交接卡住时用）。extra 里带渲染端终端尺寸 cols/rows（U09）。
  async function takeover(sessionId, to, extra = {}) {
    const key = `${sessionId}:${to}`;
    if (!sessionId || !to || takeoverBusy.has(key)) return { ok: false, error: 'busy' };
    takeoverBusy.add(key);
    onChange(sessionId);
    try {
      if (to === 'force') return await invoke('channel:force-pty', { sessionId, ...extra }, '强制用终端打开没有完成');
      if (to === 'cancel') return await invoke('channel:cancel-deferred', { sessionId }, '取消没有完成');
      if (to === 'send-now') return await invoke('channel:send-queued-now', { sessionId }, '立即发送没有完成');
      if (to === 'cold-after-turn' || to === 'cold-now') {
        return await invoke('channel:takeover', { sessionId, to: 'pty', cold: true, ...(to === 'cold-now' ? { immediate: true } : {}), ...extra },
          '用终端打开没有完成');
      }
      const payload = to === 'pty-now' ? { sessionId, to: 'pty', immediate: true, ...extra }
        : to === 'structured-now' ? { sessionId, to: 'structured', immediate: true }
        : to === 'structured' ? { sessionId, to } : { sessionId, to, ...extra };
      return await invoke('channel:takeover', payload, /^structured/.test(to) ? '收起真实终端没有完成' : '打开真实终端没有完成');
    } finally {
      takeoverBusy.delete(key);
      onChange(sessionId);
    }
  }

  const isTakeoverBusy = (sessionId, to) => takeoverBusy.has(`${sessionId}:${to}`);

  // 只对卡片画出时的那一次「结果不明」生效：带 unknownId + epoch，主进程 CAS 不符就拒绝（旧卡按钮失效）。
  async function resolveUnknown(sessionId, action, card = null) {
    const tool = store.get(sessionId)?.unknownTool;
    const unknownId = card ? card.unknownId : tool?.unknownId;
    const epoch = card ? card.epoch : tool?.epoch;
    if (!tool || tool.unknownId !== unknownId || (tool.epoch ?? null) !== (epoch ?? null)) {
      showToast('这张卡已过期：上一步的状态已经变了，请看最新的卡片', 'error');
      return { ok: false, error: 'stale-unknown' };
    }
    const result = await invoke('channel:resolve-unknown', { sessionId, unknownId, epoch, action }, '这一步没有处理成功');
    if (result && result.ok !== false) store.markUnknownResolved(sessionId, action);
    return result;
  }

  async function resolveOutbox(sessionId, id, action) {
    const result = await invoke('channel:resolve-outbox', { sessionId, id, action }, action === 'resend' ? '重发没有完成' : '没有处理成功');
    if (result && result.ok !== false) store.markSendHandled(sessionId, id, action);
    return result;
  }

  // result 为 session:send-prompt 的返回（{ok:true, queued:true, holdReason, outboxId?, message?}）。
  //   terminal-turn / attached-turn：终端这一轮在跑，排到本轮结束后发送，带「撤回」「打断并发送」；
  //   serve-busy：CodeAgent 共享服务上本会话正忙，服务端排队、上一轮结束后执行（v2.1 R1）——已交给服务端，
  //     只有带 outboxId（还在 Hub 待发箱里）才给「撤回」，「打断并发送」总有；
  //   handing-off：交接中排进待发箱，带 outboxId 时同样给两个按钮。
  function markQueued(sessionId, card, result = null) {
    if (!card || !sessionId) return false;
    const head = card.querySelector ? card.querySelector('.turn-head') : null;
    let chip = card.querySelector ? card.querySelector('.channel-queued-chip') : null;
    const hold = result && result.holdReason;
    const serveBusy = hold === 'serve-busy';
    const turnQueued = serveBusy || (['terminal-turn', 'attached-turn'].includes(hold) && !!result.outboxId);
    const withActions = turnQueued || (hold === 'handing-off' && !!result.outboxId);
    const canWithdraw = withActions && !!result.outboxId;
    if (!chip) {
      chip = doc.createElement('span');
      chip.className = 'turn-branch-chip channel-queued-chip';
      chip.textContent = turnQueued ? String(result.message || (serveBusy ? '已排队 · 上一轮结束后执行' : '排队中 · 这一轮结束后发送'))
        : '排队中 · 稍后自动发出';
      chip.title = serveBusy ? '上一轮结束后自动执行，不会重复发；也可以打断上一轮立即发送'
        : turnQueued ? '这一轮结束后自动发出，不会重复发；也可以撤回或打断这一轮立即发送'
          : '这句话先放进待发箱，准备好后按顺序发出，不会重复发';
      if (turnQueued && chip.dataset) { chip.dataset.turnQueued = 'true'; chip.dataset.baseText = chip.textContent; }
      if (serveBusy && chip.dataset) chip.dataset.serveBusy = 'true';
      (head || card).appendChild(chip);
      if (withActions) {
        const act = (label, cls, fn) => {
          const b = doc.createElement('button');
          b.type = 'button';
          b.className = `channel-queued-action ${cls}`;
          b.textContent = label;
          b.addEventListener('click', async event => {
            event.stopPropagation?.();
            b.disabled = true;
            try { await fn(); } finally { if (b.isConnected !== false) b.disabled = false; }
          });
          (head || card).appendChild(b);
          return b;
        };
        if (canWithdraw) act('撤回', 'channel-queued-withdraw', async () => {
          const r = await invoke('channel:cancel-queued', { sessionId, outboxId: result.outboxId }, '撤回没有完成');
          if (!r || r.ok === false) return;
          clearQueuedMarks(card);
          if (typeof onWithdrawn === 'function') onWithdrawn(sessionId, card, result);
          else if (card.remove) card.remove();
        });
        act('打断并发送', 'channel-queued-now', () => invoke('channel:send-queued-now', { sessionId }, '打断并发送没有完成'));
      }
    }
    card.dataset.channelQueued = 'true';
    if (!queuedCards.has(sessionId)) queuedCards.set(sessionId, new Set());
    queuedCards.get(sessionId).add(card);
    return true;
  }

  // 引擎在当前步骤结束后（纯文字回答则本轮结束后）才读到。气泡写明「排队中」，带「撤回」「打断并发送」（真机 A15：此前静默）。
  // 不进 queuedCards：它不在待发箱里，待发箱清空时不该被去掉；引擎读到后正式记录到达，临时气泡由权威记录替换。
  function markDshQueued(card,entry,row) {
    const head=card?.querySelector('.turn-head');
    if (!head) return false;
    card.dataset.dshQueue='true';
    head.querySelectorAll('[data-dsh-queue]').forEach(node=>node.remove());
    const chip=row.querySelector('.acp-queued-tag span');
    chip.className='turn-branch-chip channel-queued-chip';
    chip.dataset.dshQueue='true';
    chip.textContent=entry.status==='steering'?'插话':'排队中';
    chip.title=entry.status==='steering'?'等待 DSH 在当前步骤结束后读取':'当前轮结束后发送';
    head.append(chip);
    for(const button of row.querySelectorAll('[data-queue-action]')) {
      button.dataset.dshQueue='true';
      if(button.dataset.queueAction==='remove'){
        button.className='channel-queued-action channel-queued-withdraw';
        button.textContent='撤回';
      }
      button.addEventListener('click',event=>event.stopPropagation());
      head.append(button);
    }
    const error=row.querySelector('.acp-queued-error');
    error.dataset.dshQueue='true';
    head.append(error);
    return true;
  }

  function markSteered(sessionId, card, { clientSubmissionId = '', text = '' } = {}) {
    if (!card || !sessionId || !clientSubmissionId) return false;
    if (card.querySelector && card.querySelector('.channel-queued-chip')) return true;
    const head = card.querySelector ? card.querySelector('.turn-head') : null;
    const chip = doc.createElement('span');
    chip.className = 'turn-branch-chip channel-queued-chip';
    chip.textContent = '排队中 · 这一步结束后接上';
    chip.title = 'Claude 正在回答上一句；这句在它做完当前这一步后读到（纯文字回答则这一轮结束后作为下一句发出），不会重复发。读到之前可以撤回，或打断这一轮立即发送';
    if (chip.dataset) { chip.dataset.steered = 'true'; chip.dataset.baseText = chip.textContent; }
    (head || card).appendChild(chip);
    const payload = action => ({ sessionId, clientSubmissionId, action });
    const act = (label, cls, fn) => {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = `channel-queued-action ${cls}`;
      b.textContent = label;
      b.addEventListener('click', async event => {
        event.stopPropagation?.();
        b.disabled = true;
        try { await fn(); } finally { if (b.isConnected !== false) b.disabled = false; }
      });
      (head || card).appendChild(b);
      return b;
    };
    // 按主进程回的真实结果写气泡（窄审：撤不回 / 没打断时不承诺「随后发出」）。
    const settle = (text, keepActions = false) => {
      chip.textContent = text;
      if (keepActions) return;
      for (let i = 0; i < 4 && card.querySelector; i++) { const el = card.querySelector('.channel-queued-action'); if (!el) break; el.remove(); }
    };
    const OUTCOME = {
      read: 'Claude 已读到这句 · 在这一轮里一起回答',
      timeout: '撤回没有答复 · 这句可能已被读到',
      sent: '已发出',
      requeued: '正在打断这一轮 · 这句接着作为下一句发出',
    };
    const steerAction = async action => {
      try { return await ipcRenderer.invoke('claude-native:steer-action', payload(action)); }
      catch (error) { return { ok: false, outcome: 'failed', error: String(error && error.message || error) }; }
    };
    act('撤回', 'channel-queued-withdraw', async () => {
      const r = await steerAction('withdraw');
      if (r && r.ok !== false) {
        clearQueuedMarks(card);
        if (typeof onWithdrawn === 'function') onWithdrawn(sessionId, card, { text });
        else if (card.remove) card.remove();
        return;
      }
      if (OUTCOME[r?.outcome]) { settle(OUTCOME[r.outcome]); return; }
      showToast(`撤回没有完成：${r?.error || '未确认'}`, 'error');
    });
    act('打断并发送', 'channel-queued-now', async () => {
      const r = await steerAction('send-now');
      if (OUTCOME[r?.outcome]) { settle(OUTCOME[r.outcome]); return; }
      showToast(`打断并发送没有完成：${r?.error || '未确认'}`, 'error');
    });
    card.dataset.channelQueued = 'true';
    return true;
  }

  function releaseQueued(sessionId) {
    const cards = queuedCards.get(sessionId);
    if (!cards || !cards.size) return;
    const state = store.get(sessionId);
    // 终端这一轮停在等你确认时，排队气泡写明原因。
    for (const card of cards) {
      const chip = card.querySelector ? card.querySelector('.channel-queued-chip') : null;
      if (!chip || !chip.dataset || chip.dataset.turnQueued !== 'true') continue;
      const text = state && state.terminalNeedsInput && chip.dataset.serveBusy !== 'true' ? '排队中 · 终端在等你确认' : chip.dataset.baseText;
      if (text && chip.textContent !== text) chip.textContent = text;
    }
    if (!state || state.phase === 'handing-off' || state.outboxPending > 0) return;
    // 服务端排队（serve-busy）的不在待发箱里：主进程报了 serverQueued 且归零才去掉；没报这个字段就留到卡片重画。
    const serverDone = state.serverQueued === 0;
    for (const card of Array.from(cards)) {
      const chip = card.querySelector ? card.querySelector('.channel-queued-chip') : null;
      if (chip && chip.dataset && chip.dataset.serveBusy === 'true' && !serverDone) continue;
      clearQueuedMarks(card);
      cards.delete(card);
    }
    if (!cards.size) queuedCards.delete(sessionId);
  }

  function clearQueuedMarks(card) {
    if (!card) return;
    for (const selector of ['.channel-queued-chip', '.channel-queued-action']) {
      for (let i = 0; i < 4 && card.querySelector; i++) {
        const el = card.querySelector(selector);
        if (!el) break;
        el.remove();
      }
    }
    if (card.dataset) delete card.dataset.channelQueued;
  }

  // 发送结果里带 needsTerminal：这条命令只能在终端里做，原话没有发出。
  function handleSubmitResult(sessionId, result, text = '') {
    if (!result || result.needsTerminal !== true) return false;
    const command = String(result.command || String(text).trim().split(/\s+/)[0] || '').trim();
    store.markNeedsTerminal(sessionId, command);
    return true;
  }

  async function refreshState(sessionId) {
    if (!sessionId || !ipcRenderer) return null;
    try {
      const state = await ipcRenderer.invoke('channel:get-state', { sessionId });
      if (state && typeof state === 'object' && (state.sessionId || state.channel)) {
        return store.apply({ sessionId, ...state });
      }
    } catch {}
    return null;
  }

  // 决策卡里的「打开真实终端」等：有 onTakeover 时交给渲染端（切到终端视图、起「已等待 N 秒」秒表），否则直接调主进程。
  const decisionTakeover = (sessionId, to) => (typeof onTakeover === 'function'
    ? onTakeover(sessionId, to) : takeover(sessionId, to, terminalSize(sessionId)));

  async function onDecision(sessionId, card, actionId, button) {
    if (button) button.disabled = true;
    try {
      if (card.kind === 'unknown-result') await resolveUnknown(sessionId, actionId, card);
      else if (card.kind === 'uncertain-send') await resolveOutbox(sessionId, card.sendId, actionId);
      else if (card.kind === 'hot-attach-failed') await decisionTakeover(sessionId, actionId);
      else if (card.kind === 'needs-terminal') {
        if (actionId === 'takeover') {
          const result = await decisionTakeover(sessionId, 'pty');
          if (result && result.ok !== false) store.resolveNeedsTerminal(sessionId, '已在真实终端打开');
        } else store.resolveNeedsTerminal(sessionId, '');
        // U10：卡片处理完通知主进程清掉侧栏「等你」（主进程没有这个处理器时静默，不打扰用户）。
        try { await ipcRenderer.invoke('channel:resolve-needs-terminal', { sessionId, action: actionId }); } catch {}
      }
    } finally {
      if (button && button.isConnected !== false) button.disabled = false;
    }
  }

  // 只在本窗口折起待处理记录。记录和操作保留，每次只展开一张，关闭没有确认或重发的副作用。
  const hiddenCards = new Set();
  const higherPriority = new Set();
  const hiddenKey = (sessionId, card) => `${sessionId}|${card.key}`;
  const decisions = sessionId => deriveChannelDecisions(store.get(sessionId));
  function hasWarning(sessionId) {
    return higherPriority.has(sessionId) || decisions(sessionId).some(card => !card.done && !hiddenCards.has(hiddenKey(sessionId, card)));
  }
  function hideSilenceWarning(sessionId) {
    const line = getOverlay()?.querySelector('.live-silence-line');
    if (line?.dataset.sessionId === String(sessionId) && line.dataset.stuck === '1') line.remove();
  }
  function setWarningVisible(sessionId, visible) {
    if (higherPriority.has(sessionId) === visible) return;
    if (visible) higherPriority.add(sessionId);
    else higherPriority.delete(sessionId);
    if (sessionId !== getActiveSessionId()) return;
    if (visible) hideSilenceWarning(sessionId);
    if (decisions(sessionId).length) paintDecisions(sessionId);
  }
  function foldDecisions(sessionId) {
    const cards = decisions(sessionId);
    if (!cards.length) return;
    for (const card of cards) hiddenCards.add(hiddenKey(sessionId, card));
    if (getActiveSessionId() === sessionId) paintDecisions(sessionId);
  }
  function buildCard(sessionId, card) {
    const el = doc.createElement('div');
    el.className = `channel-decision${card.done ? ' done' : ''}`;
    el.dataset.kind = card.kind;
    el.dataset.key = card.key;
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', card.title);
    if (!card.done) {
      const close = doc.createElement('button');
      close.type = 'button';
      close.className = 'channel-decision-x';
      close.textContent = '×';
      close.title = card.kind === 'uncertain-send' ? '先隐藏这张卡（不会重发，也不算「不发」）' : '收起提示，保留待处理记录';
      close.setAttribute('aria-label', close.title);
      close.addEventListener('click', event => {
        if (event && event.stopPropagation) event.stopPropagation();
        foldDecisions(sessionId);
      });
      el.append(close);
      // 焦点在卡片里时 ESC 等同 ×（只隐藏，不替你选「重发」或「不发」）。
      el.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.isComposing) return;
        if (event.preventDefault) event.preventDefault();
        if (event.stopPropagation) event.stopPropagation();
        close.click();
      });
    }
    const title = doc.createElement('div');
    title.className = 'channel-decision-title';
    title.textContent = card.title;
    const desc = doc.createElement('div');
    desc.className = 'channel-decision-desc';
    desc.textContent = card.desc;
    if (card.quote) {
      // 用户原话：英文界面不翻译（data-i18n-skip），只翻前面那句固定说明。
      const quote = doc.createElement('span');
      quote.className = 'channel-decision-quote';
      quote.setAttribute('data-i18n-skip', '');
      quote.textContent = card.quote;
      desc.append(quote);
    }
    el.append(title, desc);
    if (card.done) {
      const done = doc.createElement('div');
      done.className = 'channel-decision-done';
      done.textContent = `✓ ${card.done}`;
      el.append(done);
    } else {
      const acts = doc.createElement('div');
      acts.className = 'channel-decision-actions';
      for (const action of card.actions) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = action.primary ? 'primary' : '';
        btn.dataset.action = action.id;
        btn.textContent = action.label;
        if (action.title) btn.title = action.title;
        btn.addEventListener('click', event => {
          if (event && event.stopPropagation) event.stopPropagation();
          void onDecision(sessionId, card, action.id, btn);
        });
        acts.append(btn);
      }
      el.append(acts);
    }
    return el;
  }

  // 决策卡堆放在对话流最下方：在「工作中」指示之前，其他卡片之后。
  function placeStack(overlay, stack) {
    const indicator = overlay.querySelector(':scope > .streaming-indicator');
    if (indicator) {
      if (stack.nextElementSibling !== indicator || stack.parentNode !== overlay) overlay.insertBefore(stack, indicator);
    } else if (overlay.lastElementChild !== stack) {
      overlay.appendChild(stack);
    }
  }

  function paintDecisions(sessionId = getActiveSessionId()) {
    const overlay = getOverlay();
    if (!overlay) return null;
    // 只对结构化会话：其他会话不画决策卡、不挂卡片位置守护（MutationObserver），残留的一并清掉。
    if (!sessionId || getSession(sessionId)?.channelPrimary !== 'structured') {
      for (const stale of Array.from(overlay.querySelectorAll(`:scope > .${STACK_CLASS}`))) stale.remove();
      return null;
    }
    ensureObserver(overlay);
    for (const stale of Array.from(overlay.querySelectorAll(`:scope > .${STACK_CLASS}`))) {
      if (stale.dataset.sessionId !== String(sessionId)) stale.remove();
    }
    const cards = decisions(sessionId);
    const pending = cards.filter(card => !card.done);
    const blocked = higherPriority.has(sessionId);
    const current = !blocked && (pending.find(card => !hiddenCards.has(hiddenKey(sessionId, card))) ||
      (!pending.length && cards.find(card => !hiddenCards.has(hiddenKey(sessionId, card)))));
    const remaining = pending.filter(card => card !== current);
    if (current && !current.done) hideSilenceWarning(sessionId);
    let stack = overlay.querySelector(`:scope > .${STACK_CLASS}`);
    if (!current && !remaining.length) { if (stack) stack.remove(); return null; }
    if (!stack) {
      stack = doc.createElement('div');
      stack.className = STACK_CLASS;
      stack.dataset.sessionId = String(sessionId);
    }
    const signature = JSON.stringify([blocked, current?.key, cards.map(card => [card.key, card.done, card.desc, card.quote])]);
    if (stack.dataset.signature !== signature) {
      stack.dataset.signature = signature;
      stack.replaceChildren(...(current ? [buildCard(sessionId, current)] : []));
      if (remaining.length) {
        const more = doc.createElement('button');
        more.type = 'button';
        more.className = 'composer-status-action channel-records';
        more.disabled = blocked;
        more.textContent = current ? `查看下一条（另有 ${remaining.length} 条）` : `待处理记录（${remaining.length} 条）`;
        more.addEventListener('click', () => {
          const next = pending[(pending.indexOf(current) + 1) % pending.length];
          for (const card of pending) hiddenCards.add(hiddenKey(sessionId, card));
          hiddenCards.delete(hiddenKey(sessionId, next));
          paintDecisions(sessionId);
        });
        stack.append(more);
      }
    }
    positioning = true;
    try { placeStack(overlay, stack); } finally { positioning = false; }
    return stack;
  }

  // 卡片列表会增量插入、整页重载；决策卡要始终留在最下方，被清掉时补画。
  function ensureObserver(overlay) {
    if (observedOverlay === overlay || typeof globalThis.MutationObserver !== 'function') return;
    if (observer) observer.disconnect();
    observedOverlay = overlay;
    observer = new globalThis.MutationObserver(() => {
      if (positioning) return;
      const sessionId = getActiveSessionId();
      if (!sessionId || !decisions(sessionId).length) return;
      const stack = overlay.querySelector(`:scope > .${STACK_CLASS}`);
      const indicator = overlay.querySelector(':scope > .streaming-indicator');
      const inPlace = stack && (indicator ? stack.nextElementSibling === indicator : overlay.lastElementChild === stack);
      if (!inPlace) paintDecisions(sessionId);
    });
    observer.observe(overlay, { childList: true });
  }

  return {
    store,
    hasWarning,
    setWarningVisible,
    foldDecisions,
    statusFor,
    takeover,
    isTakeoverBusy,
    resolveUnknown,
    resolveOutbox,
    handleSubmitResult,
    markQueued,
    markSteered,
    markDshQueued,
    refreshState,
    paintDecisions,
    getSession,
  };
}

module.exports = { createChannelUi, STACK_CLASS };
