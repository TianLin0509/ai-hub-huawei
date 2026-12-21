'use strict';
// 公司版「问一下」抽屉：在 CodeAgent / Claude Code / Codex / DSH 会话旁问一句，正在跑的终端不受影响。
// 外观按 m5 样稿（batch2/m5 20261104-样稿-号池额度与问一下-m5）与 C 令牌重做。主进程接口见 main/ask-aside/service.js。

const ICONS = {
  ask: '<path d="M20.5 12a8.5 8.5 0 0 1-12.3 7.6L3.5 21l1.4-4.5A8.5 8.5 0 1 1 20.5 12z"/><path d="M9.9 9.6a2.2 2.2 0 0 1 4.3.7c0 1.5-2.2 1.9-2.2 3.1"/><path d="M12 16.4h.01"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  warn: '<path d="M12 3.5l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
};
const SUGGESTIONS = ['现在卡在哪？', '为什么这么做？', '还要多久？'];
// 各家的等待预期（2026-11-07 实测：DSH 旁问约 5 秒；Claude Code / Codex 后台分叉十几秒起）。
const ENGINE_WAIT = { codeagent: '30–60 秒', claude: '10–30 秒', codex: '10–40 秒', dsh: '几秒' };
const waitText = engine => ENGINE_WAIT[engine] || ENGINE_WAIT.codeagent;
const ASK_KIND = /^(?:codeagent|claude|codex|deepseek-acp)(?:-resume)?$/;
// 卡片划词问一下（2026-12-21）：选中的文字作为引用随问题一起发。引用的格式固定，历史记录里据此把引用和问题分开显示。
const QUOTE_HEAD = '引用卡片里的这段：\n「';
const QUOTE_TAIL = '」\n\n';
const QUOTE_MAX = 3000;
const QUOTE_CUT_NOTE = '…（引用过长，后面已省略）';
const DEFAULT_QUOTE_QUESTION = '解释一下这段';
// 服务端拒收控制字符（main/ask-aside/service.js），保留换行与制表符。
const cleanQuote = text => String(text || '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').replace(/^\n+|\s+$/g, '');
const MAX_QUESTION = 8000; // 与 main/ask-aside/service.js 一致，按 UTF-16 长度算
function composeQuoteQuestion(quote, question) {
  let q = cleanQuote(quote);
  const ask = String(question || '').trim() || DEFAULT_QUOTE_QUESTION;
  // 引用最多 3000 字，且拼好后的整题不超过服务端上限；截在完整字符上并注明。
  const budget = MAX_QUESTION - QUOTE_HEAD.length - QUOTE_TAIL.length - ask.length - QUOTE_CUT_NOTE.length;
  const chars = Array.from(q);
  if (chars.length > QUOTE_MAX || q.length + QUOTE_HEAD.length + QUOTE_TAIL.length + ask.length > MAX_QUESTION) {
    let kept = chars.slice(0, QUOTE_MAX).join('');
    while (kept.length > budget) kept = Array.from(kept).slice(0, -Math.max(1, Math.ceil((kept.length - budget) / 2))).join('');
    q = kept + QUOTE_CUT_NOTE;
  }
  return q ? `${QUOTE_HEAD}${q}${QUOTE_TAIL}${ask}` : ask;
}
function splitQuoteQuestion(text) {
  const s = String(text || '');
  if (!s.startsWith(QUOTE_HEAD)) return null;
  const end = s.lastIndexOf(QUOTE_TAIL);
  if (end < QUOTE_HEAD.length) return null;
  return { quote: s.slice(QUOTE_HEAD.length, end), question: s.slice(end + QUOTE_TAIL.length) };
}

const pad2 = n => String(n).padStart(2, '0');
function clock(iso) { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; }
function elapsed(fromIso, now = Date.now()) {
  const start = new Date(fromIso).getTime();
  const s = Number.isFinite(start) ? Math.max(0, Math.floor((now - start) / 1000)) : 0;
  return `${Math.floor(s / 60)}:${pad2(s % 60)}`;
}
// 回答是纯文本：空行分段，段内换行保留，`代码` 显示成行内代码；全部走 textContent，不解析 HTML。
function answerBlocks(text) {
  return String(text || '').replace(/\r\n/g, '\n').split(/\n{2,}/).map(p => p.replace(/^\n+|\n+$/g, '')).filter(Boolean)
    .map(p => p.split(/(`[^`\n]+`)/).filter(Boolean).map(part => (/^`[^`]+`$/.test(part) ? { code: part.slice(1, -1) } : { text: part })));
}

function createAskAsideUi({ document, ipcRenderer, getSession, getTitle = s => s?.title || '', now = Date.now, setInterval: tick = setInterval, clearInterval: untick = clearInterval }) {
  const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text != null) node.textContent = text; return node; };
  const icon = name => { const span = el('span'); span.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`; return span.firstChild; };

  const button = el('button', 'ask-entry'); button.type = 'button'; button.hidden = true; button.setAttribute('aria-pressed', 'false');
  button.append(icon('ask'), document.createTextNode('问一下'));
  const drawer = el('section', 'ask ask-aside'); drawer.hidden = true; drawer.setAttribute('aria-label', '问一下');
  const head = el('header', 'ask-h');
  const ttl = el('div', 'ask-ttl'); const subtitle = el('p');
  ttl.append(el('h3', '', '问一下'), subtitle);
  const ic = el('span', 'ask-ic'); ic.append(icon('ask'));
  const close = el('button', 'icon-btn'); close.type = 'button'; close.title = '关闭'; close.setAttribute('aria-label', '关闭问一下'); close.append(icon('x'));
  head.append(ic, ttl, close);
  const body = el('div', 'ask-b');
  const foot = el('footer', 'ask-f'); const box = el('div', 'ask-in');
  const input = el('textarea'); input.rows = 2; input.maxLength = 4000; input.placeholder = '问进展、原因或当前判断…'; input.setAttribute('aria-label', '问一下的问题');
  const row = el('div', 'row'); const hint = el('span'); const send = el('button', 'btn btn-pri btn-sm', '提问'); send.type = 'button';
  row.append(hint, send); box.append(input, row);
  // 引用条：从卡片划词带进来的文字，显示在输入框上方，✕ 去掉。
  const quoteBar = el('div', 'ask-quote'); quoteBar.hidden = true;
  const quoteMain = el('div', 'ask-quote-main'); const quoteText = el('div', 'ask-quote-text');
  quoteMain.append(el('div', 'ask-quote-label', '引用卡片里选中的文字'), quoteText);
  const quoteClose = el('button', 'icon-btn ask-quote-x'); quoteClose.type = 'button'; quoteClose.title = '去掉引用'; quoteClose.setAttribute('aria-label', '去掉引用'); quoteClose.append(icon('x'));
  quoteBar.append(quoteMain, quoteClose);
  foot.append(quoteBar, box);
  drawer.append(head, body, foot);
  document.body.appendChild(drawer);

  let sessionId = null, state = null, requestVersion = 0, capabilityVersion = 0, sending = false, timer = null, panelObserver = null;
  let quote = '';
  // 失败回填的那份草稿：用户没改过时，重试成功或忽略该项才清掉它；改过就不动（审查第 1 轮）。
  let refillDraft = null;
  let askError = '';
  const draftUnchanged = id => !!refillDraft && refillDraft.id === id && refillDraft.quote === quote && refillDraft.text === input.value;
  // 最近一次能力检查：卡片方式的 Claude Code / Codex 会话一直问不了（服务端 unsupportedKind），卡片划词就不浮出。
  let lastSupport = { sessionId: null, unsupportedKind: false };
  function setQuote(text) {
    quote = cleanQuote(text);
    quoteBar.hidden = !quote; quoteText.textContent = quote; quoteText.title = quote;
    input.placeholder = quote ? `补一句想问的（不填就问「${DEFAULT_QUOTE_QUESTION}」）` : '问进展、原因或当前判断…';
  }
  // 看到底部时保持贴底：新回答、窗口变矮后最新一条都不被挤出视野；用户往上翻看旧问答时不打扰。
  let stick = true;
  const atBottom = () => body.scrollHeight - body.scrollTop - body.clientHeight < 40;
  const toBottom = () => { body.scrollTop = body.scrollHeight; };
  const expanded = new Set(), watching = new Set(), refilled = new Set(), dismissed = new Set();
  const call = async (method, args) => { const r = await ipcRenderer.invoke('ask-aside:' + method, args); if (!r || !r.ok) throw new Error(r?.error || '问一下没有响应'); return r.result; };

  // 位置贴着会话区：上沿与会话区对齐，下沿在状态栏之上，右侧留 12px。
  // 让位（2026-12-06）：抽屉原先直接盖在会话区右半边，挡住发送、展开输入框、问题目录和顶部提示条。
  // 会话区放得下「抽屉 + 至少 RESERVE_MIN_CHAT 宽的对话列」时，给会话区右侧让出抽屉宽度，两边都完整可见；放不下时仍浮在上面。
  // 判断用「让位前」的会话区宽度（当前宽度 + 已让出的宽度），让位本身引起的尺寸变化不会让结果来回翻转。
  const RESERVE_MIN_CHAT = 360;
  let reserved = 0, reservedPanel = null;
  function setReserve(panel, width) {
    if (reservedPanel && (reservedPanel !== panel || !width)) {
      reservedPanel.classList.remove('ask-reserved'); reservedPanel.style.removeProperty('--ask-reserve-w');
      reservedPanel = null; reserved = 0;
    }
    if (!panel || !width || width === reserved) return;
    panel.style.setProperty('--ask-reserve-w', `${width}px`); panel.classList.add('ask-reserved');
    reservedPanel = panel; reserved = width;
  }
  function place() {
    const panel = document.getElementById('terminal-panel');
    const win = document.defaultView;
    if (!panel || !win || typeof panel.getBoundingClientRect !== 'function') return;
    const r = panel.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const own = panel === reservedPanel ? reserved : 0;
    const right = r.right + own;
    drawer.style.setProperty('--ask-top', `${Math.round(r.top)}px`);
    drawer.style.setProperty('--ask-right', `${Math.round(win.innerWidth - right + 12)}px`);
    drawer.style.setProperty('--ask-bottom', `${Math.round(win.innerHeight - r.bottom + 12)}px`);
    if (drawer.hidden) return;
    const drawerWidth = Math.round(drawer.getBoundingClientRect?.().width || 0);
    const fits = drawerWidth > 0 && r.width + own - drawerWidth - 24 >= RESERVE_MIN_CHAT;
    setReserve(panel, fits ? drawerWidth + 24 : 0);
  }

  let ticks = 0;
  function updateTimes() {
    for (const node of body.querySelectorAll('[data-since]')) node.textContent = elapsed(node.dataset.since, now());
    // 暂时不能问（例如会话还没落盘第一轮）：抽屉开着时每 5 秒再查一次，能问了自动解锁。
    if (state && state.supported === false && ++ticks % 5 === 0) refresh().catch(() => {});
  }
  function syncTimer(active) {
    if (active && !timer && !drawer.hidden) timer = tick(updateTimes, 1000);
    if ((!active || drawer.hidden) && timer) { untick(timer); timer = null; }
  }

  function renderAnswer(item) {
    const a = el('div', 'ask-a');
    for (const parts of answerBlocks(item.a)) {
      const p = el('p');
      for (const part of parts) p.append(part.code != null ? el('code', '', part.code) : document.createTextNode(part.text));
      a.append(p);
    }
    return a;
  }
  function waitBlock({ thinking, title, small, since }) {
    const w = el('div', 'ask-wait' + (thinking ? ' thinking hw-sweep' : ''));
    if (thinking) { const dots = el('span', 'dots'); dots.append(el('i'), el('i'), el('i')); w.append(dots); }
    const t = el('div', 't', title); t.append(el('small', '', small)); w.append(t);
    if (since) { const time = el('time'); time.dataset.since = since; time.textContent = elapsed(since, now()); w.append(time); }
    return w;
  }
  function renderItem(item, { fold, queuePos }) {
    const qa = el('div', 'ask-qa' + (fold ? ' is-fold' : '')); qa.dataset.id = item.id; qa.dataset.status = item.status;
    const q = el('div', 'ask-q'); const parts = splitQuoteQuestion(item.q);
    if (parts) { const cite = el('blockquote', 'ask-q-quote', parts.quote); cite.title = parts.quote; q.append(cite, el('p', '', parts.question)); }
    else q.append(el('p', '', item.q));
    qa.append(q);
    if (item.status === 'queued') {
      qa.append(waitBlock({ thinking: false, title: queuePos > 1 ? `正在排队，前面还有 ${queuePos - 1} 个问题` : '正在排队，马上开始', small: '前面的问题答完后自动开始' }));
    } else if (item.status === 'running') {
      // 后台答完才整段给出（公司回执：CodeAgent 没有真流式），所以只有「思考中」→ 整段回答，不做逐字。
      qa.append(waitBlock({ thinking: true, title: '正在读这个会话的上下文', small: `通常 ${waitText(item.engine)}，连续 90 秒无输出会停止，会话照常运行`, since: item.startedAt || item.at }));
    } else {
      if (item.a) qa.append(renderAnswer(item));
      if (item.status === 'error') {
        const err = el('div', 'ask-err'); const t = el('div', 't', item.cancelled ? '已取消，可以继续问下一题' : `没问成：${item.error || '原因未知'}`);
        if (refilled.has(item.id)) t.append(el('small', '', '可直接点「重试」，或在输入框里修改后提问。'));
        err.append(icon('warn'), t); qa.append(err);
      }
      if (item.a) {
        const bits = [`用时 ${Math.round(item.wall_s || 0)} 秒`, clock(item.at), '未进入会话记录'];
        if (item.truncated) bits.push('回答较长已截断');
        const meta = el('div', 'ask-meta', bits.filter(Boolean).join(' · '));
        if (fold) { const more = el('button', 'ask-more', '展开'); more.type = 'button'; more.hidden = true; more.dataset.more = item.id; meta.append(more); }
        qa.append(meta);
      }
    }
    if (['queued', 'running', 'error'].includes(item.status) && !dismissed.has(item.id)) {
      const actions = el('div', 'row');
      const action = (label, kind) => {
        const b = el('button', 'btn btn-sm', label); b.type = 'button'; b.dataset.askAction = kind; b.dataset.id = item.id; return b;
      };
      if (item.status === 'error') actions.append(action('重试', 'retry'));
      if (!item.cancelled) actions.append(action('取消', item.status === 'error' ? 'dismiss' : 'cancel'));
      qa.append(actions);
    }
    return qa;
  }

  const enterKey = (() => { try { return require('./composer-enter-key'); } catch { return null; } })();
  const enterMode = () => enterKey ? enterKey.readMode(document.defaultView?.localStorage) : 'send';

  function paintFooter() {
    const items = state?.items || [];
    const busy = items.some(item => item.status === 'queued' || item.status === 'running');
    const blocked = state && state.supported === false;
    // 提问被拒（没入队）的原因留到用户改稿、再次提交或切会话，别的推送重画页脚时不冲掉（审查第 2 轮）。
    hint.className = blocked || askError ? 'warn' : '';
    const keyHint = enterMode() === 'newline' ? 'Ctrl+Enter 发送' : 'Enter 发送，Shift+Enter 换行';
    hint.textContent = blocked ? (state.reason || '这个会话暂时不能问') : askError ? askError : busy ? '这条答完前再问，会排在后面' : `通常 ${waitText(state?.engine)} · ${keyHint}`;
    hint.title = hint.textContent;
    send.disabled = sending || blocked || !(input.value.trim() || quote);
  }

  function paint(data) {
    const prev = new Map((state?.items || []).map(item => [item.id, item.status]));
    state = data;
    const account = data.account ? ` · 用「${data.account}」的额度` : '';
    const session = getSession();
    subtitle.textContent = `${(session && session.id === sessionId && getTitle(session)) || '当前会话'}${account}`;
    subtitle.title = subtitle.textContent;
    // 刚问的那条失败了：问题放回输入框（输入框空着才放，免得覆盖正在写的新问题）。
    for (const item of data.items) {
      const was = prev.get(item.id);
      if (item.status === 'error' && watching.has(item.id) && (was === 'queued' || was === 'running')) {
        watching.delete(item.id);
        if (!item.cancelled && !input.value.trim() && !quote) {
          const parts = splitQuoteQuestion(item.q);
          if (parts) { setQuote(parts.quote); input.value = parts.question === DEFAULT_QUOTE_QUESTION ? '' : parts.question; } else input.value = item.q;
          refilled.add(item.id);
          refillDraft = { id: item.id, quote, text: input.value };
        }
      }
      if (item.status === 'done') watching.delete(item.id);
    }
    body.replaceChildren();
    if (!data.items.length) {
      const intro = el('div', 'ask-intro');
      intro.append(el('p', '', '随时问一句，正在跑的会话照常运行。回答基于这个会话到现在的上下文，问答只留在这里，不写进会话记录。'));
      const chips = el('div', 'ask-chips');
      for (const q of SUGGESTIONS) {
        const chip = el('button', 'ask-chip', q);
        chip.type = 'button';
        // 快捷问题即点即发（P2 小修 S4）；当前会话暂不可问或发送中时回填并聚焦让用户看清原因。
        chip.onclick = () => {
          input.value = q;
          paintFooter();
          if (!sending && state?.supported !== false) void ask();
          else input.focus();
        };
        chips.append(chip);
      }
      intro.append(chips); body.append(intro);
    }
    let queuePos = 0;
    const last = data.items.length - 1;
    data.items.forEach((item, index) => {
      if (item.status === 'queued' || item.status === 'running') queuePos++;
      const fold = index < last && item.status === 'done' && !expanded.has(item.id);
      body.append(renderItem(item, { fold, queuePos }));
    });
    // 只有真被截成两行的才给「展开」。
    for (const more of body.querySelectorAll('[data-more]')) {
      // 折叠态只显示首段、首段截成两行（截断在段落上，见 ask-aside.css）：有第二段或首段被截才算被截断。
      const paras = more.closest('.ask-qa')?.querySelectorAll('.ask-a p') || [];
      if (paras.length > 1 || (paras[0] && paras[0].scrollHeight > paras[0].clientHeight + 2)) more.hidden = false;
    }
    if (stick || !prev.size) { stick = true; toBottom(); }
    syncTimer(data.items.some(item => item.status === 'running') || data.supported === false);
    paintFooter();
  }

  async function refresh() {
    const id = sessionId, version = ++requestVersion;
    const data = await call('list', { sessionId: id });
    if (id === sessionId && version === requestVersion) paint(data);
  }
  async function ask(override, retryOf = null) {
    const typed = override != null ? String(override).trim() : input.value.trim();
    const withQuote = override == null && !!quote;
    const question = withQuote ? composeQuoteQuestion(quote, typed) : typed;
    if (sending || !question || !sessionId) return;
    sending = true; askError = ''; paintFooter();
    const id = sessionId;
    try {
      const result = await call('ask', { sessionId: id, question });
      if (id !== sessionId) return;
      if (result?.id) watching.add(result.id);
      if (override == null) { input.value = ''; if (withQuote) setQuote(''); refillDraft = null; }
      else if (retryOf && draftUnchanged(retryOf)) { input.value = ''; setQuote(''); refillDraft = null; }
      await refresh();
    } catch (error) {
      if (id === sessionId) { askError = error.message; hint.className = 'warn'; hint.textContent = error.message; hint.title = error.message; }
    } finally {
      sending = false;
      // 只更新按钮，不重画提示：失败原因要留到用户再次编辑或提交。
      if (id === sessionId) send.disabled = !(input.value.trim() || quote) || state?.supported === false;
    }
  }
  function open() {
    const session = getSession(); if (!session) return;
    if (sessionId !== session.id) { sessionId = session.id; state = null; input.value = ''; setQuote(''); refillDraft = null; askError = ''; expanded.clear(); refilled.clear(); dismissed.clear(); body.replaceChildren(); }
    drawer.hidden = false; button.classList.add('on'); button.setAttribute('aria-pressed', 'true');
    place();
    if (!panelObserver && typeof document.defaultView?.ResizeObserver === 'function') {
      const panel = document.getElementById('terminal-panel');
      if (panel) { panelObserver = new document.defaultView.ResizeObserver(() => { place(); if (stick) toBottom(); }); panelObserver.observe(panel); panelObserver.observe(body); }
    }
    refresh().then(() => input.focus()).catch(error => { hint.className = 'warn'; hint.textContent = error.message; });
    return true;
  }
  // 卡片划词「问一下」：打开抽屉，选中文字作为引用放在输入框上方，光标停在输入框；不填问题也能直接发。
  function openWithQuote(text) {
    const value = cleanQuote(text);
    if (!value || !getSession()) return false;
    open(); setQuote(value); paintFooter();
    try { input.focus(); } catch {}
    return true;
  }
  function hide() { drawer.hidden = true; setReserve(null, 0); button.classList.remove('on'); button.setAttribute('aria-pressed', 'false'); syncTimer(false); }

  button.onclick = () => (drawer.hidden ? open() : hide());
  close.onclick = hide;
  send.onclick = () => { void ask(); };
  input.addEventListener('input', () => { askError = ''; paintFooter(); });
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (enterKey ? enterKey.isSendKey(event, enterMode()) : (event.key === 'Enter' && !event.shiftKey)) {
      event.preventDefault();
      if (!send.disabled) void ask();
    }
  });
  quoteClose.onclick = () => { setQuote(''); paintFooter(); input.focus(); };
  input.addEventListener('focus', () => box.classList.add('is-focus'));
  input.addEventListener('blur', () => box.classList.remove('is-focus'));
  drawer.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); hide(); } });
  body.addEventListener('click', event => {
    const action = event.target.closest?.('[data-ask-action]');
    if (action) {
      const item = state?.items.find(item => item.id === action.dataset.id);
      if (!item) return;
      if (action.dataset.askAction === 'retry') {
        // 重试原样重发这一条；重新入队后，失败时放回输入框且没改过的草稿随之清掉，免得再发一遍。
        void ask(item.q, item.id);
      }
      else if (action.dataset.askAction === 'dismiss') {
        dismissed.add(item.id);
        // 有引用时输入框里的字是新引用下的追问，不按旧问题原文清（审查第 2 轮）。
        if (!quote && input.value.trim() === item.q) input.value = '';
        else if (draftUnchanged(item.id)) { setQuote(''); input.value = ''; }
        if (refillDraft?.id === item.id) refillDraft = null;
        refilled.delete(item.id);
        paint(state);
      }
      else {
        const sid = sessionId;
        action.disabled = true;
        void call('cancel', { sessionId: sid, id: item.id }).then(() => { if (sid === sessionId) return refresh(); })
          .catch(error => { hint.className = 'warn'; hint.textContent = error.message; action.disabled = false; });
      }
      return;
    }
    const more = event.target.closest && event.target.closest('[data-more]');
    if (!more) return;
    expanded.add(more.dataset.more); if (state) paint(state);
  });
  body.addEventListener('scroll', () => { stick = atBottom(); });
  document.defaultView?.addEventListener?.('resize', () => { if (!drawer.hidden) { place(); if (stick) toBottom(); } });
  ipcRenderer.on('ask-aside:changed', (_event, data) => {
    if (!data || data.sessionId !== sessionId) return;
    requestVersion++; // 推送比更早发出的 list 请求新。
    if (!drawer.hidden) paint(data); else state = data;
  });

  return {
    button, drawer, open, hide, openWithQuote,
    currentSessionId: () => getSession()?.id ?? null,
    // 卡片划词用：当前会话是否「一直问不了」（不是暂时不能问）。
    quoteBlocked() { const id = getSession()?.id ?? null; return !!id && lastSupport.sessionId === id && lastSupport.unsupportedKind; },
    sync(visible) {
      const session = getSession();
      const area = document.getElementById('toolbar-actions');
      const askable = !!session && (require('../core/ai-kinds').isCodeAgentKind(session.kind) || ASK_KIND.test(session.kind || ''));
      button.hidden = !visible || !askable;
      // 2026-12-06 起放在当前会话输入框下方的工具行（renderer.js dockSessionControls 搬进 .composer-session-actions）；
      // 那一行还没建好时才暂放顶栏操作区，输入框建好后会被搬过去。
      const dock = button.closest && button.closest('.composer-session-actions');
      if (!(dock && dock.isConnected) && area && (!button.isConnected || area.firstChild !== button)) area.insertBefore(button, area.firstChild);
      if (sessionId && session?.id !== sessionId) hide();
      if (button.hidden) return;
      const version = ++capabilityVersion;
      void call('support', { sessionId: session.id }).then(result => {
        if (version !== capabilityVersion || getSession()?.id !== session.id) return;
        lastSupport = { sessionId: session.id, unsupportedKind: !!result.unsupportedKind };
        // 按钮不禁用：能力会随会话进展变化（第一轮落盘后才能问），打开抽屉后底部写原因并自动复查。
        button.title = result.supported ? '问一下：基于这个会话的上下文另开后台回答，不打断会话' : `问一下：${result.reason}`;
      }).catch(error => { if (version === capabilityVersion) button.title = `问一下：${error.message}`; });
    },
  };
}

function mountAskAsideUi(win = typeof window !== 'undefined' ? window : null) {
  if (!win || win.__askAsideUi) return win && win.__askAsideUi;
  const doc = win.document, area = doc && doc.getElementById && doc.getElementById('toolbar-actions');
  if (!area || typeof win.MutationObserver !== 'function') return null;
  if (!require('../core/distribution').featureEnabled('btwAsk')) return null;
  /* global sessions, sessionSplit, activeSessionId, currentAppToolbarView */
  const current = () => { try { return sessions.get((typeof sessionSplit !== 'undefined' && sessionSplit?.focusedId()) || activeSessionId) || null; } catch { return null; } };
  const visible = () => { try { return !!activeSessionId && !(typeof currentAppToolbarView === 'function' && currentAppToolbarView()); } catch { return false; } };
  const { sessionDisplayTitle } = require('../core/session-title-guards.js');
  const ui = createAskAsideUi({ document: doc, ipcRenderer: require('electron').ipcRenderer, getSession: current,
    getTitle: session => { try { return sessionDisplayTitle(session); } catch { return session?.title || ''; } } });
  let queued = false;
  new win.MutationObserver(() => {
    if (queued) return; queued = true;
    win.requestAnimationFrame(() => { queued = false; ui.sync(visible()); });
  }).observe(area, { childList: true });
  ui.sync(visible()); win.__askAsideUi = ui; return ui;
}

module.exports = { createAskAsideUi, mountAskAsideUi, answerBlocks, elapsed, composeQuoteQuestion, splitQuoteQuestion, DEFAULT_QUOTE_QUESTION };
