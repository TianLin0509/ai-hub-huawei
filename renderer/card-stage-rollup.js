'use strict';
// 同一轮里的多次回答收成「阶段汇报 N 条」：用户一句话之后，Agent 先后答了几次（中间可能夹着 Hub 自动发的续跑、通知），
// 只摊开最后一次；前面几次收进最后那张卡正文上方的一行，点开按时间列出每条的第一句，再点哪条就在原位看那条全文。
// - 一轮 = 两句用户真正说的话之间；Hub 的系统提醒、团队消息（带 data-notice-kind 的折叠卡）不算用户说话，不断开。
// - 先后几次回答可能是几张卡，也可能是同一张卡里的几段（.reply-segment），两种一样处理，按时间排在一起。
// - 只收「已经有内容」的回答：新回答开始输出后上一条才收进去，不会出现空白；最后一次出错时前面的成果照样收在这里。
// - 最后一次只是一句短状态时，前面最近那条完整答复也留着，不收。
// - 等用户授权的回答永远摊开；用户停下来正在看的那条不当面收走，搜索命中的那条摊回原位，都等它滚出视口再收。
// - 不搬动卡片：只给收起的卡或段加 stage-rolled（CSS 隐藏），在最后那张卡里插一行；每次重算先清旧标记，可重复执行。
// - 展开状态按「会话 + 第一条被收起的回答」记在内存里，卡片整张重画后照旧。
const ROLLED = 'stage-rolled', BOX = 'stage-rollup';
const { isTaskStatusOnly } = require('../core/answer-marker');
const state = new Map(); // key -> { open: boolean, rows: Set<itemId> }
const pinned = new Set(); // 搜索命中、点「在对话中显示」后摊开的那几条：「会话|编号」

function tr(text) { try { return require('../core/i18n').translate(text); } catch { return text; } }
const isCard = node => !!node?.classList?.contains('turn-card');
function isQuestion(card) {
  return card.classList.contains('user') && !card.dataset.noticeKind && !card.classList.contains('team-notice');
}
// 有正文的回答：进展、活动记录、「无新进展」、渲染失败、只有占位（正在生成…、没有输出文字）的都不算。
function isAnswer(card) {
  const cl = card.classList;
  if (!cl.contains('assistant') || cl.contains('no-update') || cl.contains('turn-render-error')) return false;
  if (['commentary', 'activity'].includes(card.dataset.phase)) return false;
  const body = card.querySelector('.turn-body');
  // 空正文由渲染器标 turn-body-empty：不逐张拼全文，流式时每个增量都会走到这里。
  return !!body && !body.classList.contains('turn-body-empty') && !body.querySelector('.turn-native-outcome');
}
const waitingForUser = card => !!card.querySelector('[data-request-id]');

// 一条回答 = { el, card, id }：el 是要收起的元素，整张卡或卡里的一段。
function itemsOf(card) {
  const segments = Array.from(card.querySelectorAll('.turn-body > .reply-segment'));
  const id = card.dataset.turnId || '';
  if (segments.length < 2) return [{ el: card, card, id }];
  return segments.map((el, i) => ({ el, card, id: id + '|' + (el.dataset.messageId || i) }));
}
const pinKey = item => (item.card.dataset.sessionId || '') + '|' + item.id;
function contentOf(item) {
  const root = item.el === item.card ? item.card.querySelector('.turn-body') : item.el;
  return root?.querySelector('.conversation-full-text:not(.brief-detail-body)') && !root.querySelector('.brief-fold')
    ? root.querySelector('.conversation-full-text') : root;
}
function firstSentence(item) {
  const root = contentOf(item);
  const block = Array.from(root?.querySelectorAll('p,h1,h2,h3,h4,h5,h6,li,td,pre') || []).find(n => n.textContent.trim());
  // 只有图片、流程图的回答没有文字可摘。
  const line = block ? block.textContent.replace(/\s+/g, ' ').trim() : tr('（图片）');
  const cut = line.search(/[。！？!?]/);
  const head = cut > 0 ? line.slice(0, cut + 1) : line;
  return head.length > 90 ? head.slice(0, 90) + '…' : head;
}
function timeOf(item) {
  const own = item.el === item.card ? null : item.el.querySelector('.reply-stamp time');
  if (own) return own.textContent.replace(/\s*发出$/, '').trim();
  return String(item.card.querySelector('.turn-meta')?.textContent || '').trim();
}

// 全文取那条回答渲染好的正文（表格、代码、公式照常），去掉复制按钮、时间行和折叠控件：这一行本身就是开关。
// 不带 turn-body 这个类：卡片的复制、引用、搜索都按「卡里第一个 .turn-body」找正文，不能找到这里来。
function fullCopy(doc, item) {
  const full = doc.createElement('div');
  full.className = 'stage-rollup-full';
  const source = item.el === item.card ? item.card.querySelector('.turn-body') : item.el;
  if (!source) return full;
  full.append(...Array.from(source.cloneNode(true).childNodes));
  full.querySelectorAll('.reply-copy, .reply-stamp, .conversation-long-preview, .conversation-long-message > summary').forEach(n => n.remove());
  full.querySelectorAll('details.conversation-long-message').forEach(d => d.replaceWith(...Array.from(d.childNodes)));
  full.querySelectorAll('.conversation-long-frame, .reply-copy-frame').forEach(n => { n.removeAttribute('data-reply-copy-host'); n.className = 'stage-rollup-body'; });
  full.querySelectorAll('.' + ROLLED).forEach(n => n.classList.remove(ROLLED));
  return full;
}

const roundKey = rolled => JSON.stringify([rolled[0].card.dataset.sessionId || '', rolled[0].id]);
const stateOf = key => state.get(key) || { open: false, rows: new Set() };
// 收起了哪几条、内容有没有更新、展开到哪：都没变就不动 DOM（流式时每个增量都会走到这里）。
// 整张卡看它的重画次数，不拼全文；和最后一段同在一张卡里的，那张卡每个增量都重画，改看这一段自己的长度。
function signature(rolled, st, host) {
  return JSON.stringify([st.open, ...rolled.map(item => [item.id, st.rows.has(item.id),
    item.card === host ? 's' + item.el.textContent.length : 'p' + (item.card.dataset.patchCount || 0)])]);
}

const pauseFollow = host => host.parentElement?._cardFollowController?.pause?.();
function renderBox(host, rolled, key, sig) {
  const doc = host.ownerDocument, st = stateOf(key);
  const update = next => { state.set(key, next); sync(host); };
  const box = doc.createElement('div');
  box.className = BOX + (st.open ? ' is-open' : '');
  box.setAttribute('data-copy-exclude', '');
  box._stageSig = sig;
  const bar = doc.createElement('button');
  bar.type = 'button';
  bar.className = 'stage-rollup-bar';
  bar.setAttribute('aria-expanded', String(st.open));
  bar.innerHTML = '<span class="stage-rollup-caret" aria-hidden="true">›</span><b class="stage-rollup-title"></b><span class="stage-rollup-latest" data-i18n-skip></span>';
  bar.querySelector('.stage-rollup-title').textContent = tr(`阶段汇报 ${rolled.length} 条`);
  const last = rolled[rolled.length - 1];
  if (!st.open) bar.querySelector('.stage-rollup-latest').textContent = [timeOf(last), firstSentence(last)].filter(Boolean).join(' ');
  bar.addEventListener('click', event => {
    event.preventDefault();
    // 点开是在读上面的内容：和点开其他折叠块一样，停止自动跟到底部。
    if (!st.open) pauseFollow(host);
    update({ open: !st.open, rows: st.rows });
  });
  box.appendChild(bar);
  if (!st.open) return box;
  const list = doc.createElement('div');
  list.className = 'stage-rollup-rows';
  for (const item of rolled) {
    const open = st.rows.has(item.id);
    const toggle = () => { if (!open) pauseFollow(host); const rows = new Set(st.rows); if (open) rows.delete(item.id); else rows.add(item.id); update({ open: true, rows }); };
    const row = doc.createElement('div');
    row.className = 'stage-rollup-row' + (open ? ' is-open' : '');
    const head = doc.createElement('button');
    head.type = 'button';
    head.className = 'stage-rollup-head';
    head.setAttribute('aria-expanded', String(open));
    const time = doc.createElement('time');
    time.textContent = timeOf(item);
    const text = doc.createElement('span');
    text.setAttribute('data-i18n-skip', '');
    text.textContent = firstSentence(item);
    head.append(time, text);
    head.addEventListener('click', event => { event.preventDefault(); toggle(); });
    row.appendChild(head);
    if (open) {
      const full = fullCopy(doc, item);
      full.setAttribute('data-i18n-skip', '');
      // 点正文空白处也能收起；点链接、按钮或正在选字时不算。
      full.addEventListener('click', event => {
        if (event.target.closest('a, button, summary, details, img') || String(doc.defaultView?.getSelection?.() || '')) return;
        toggle();
      });
      row.appendChild(full);
      // 产出的文件、工具明细挂在原卡片上，不在正文里：给一个入口把原卡片摊回原位。
      if (item.card !== host && item.card.querySelector('.turn-files, .chat-process, .turn-delivery-summary, .turn-activity-rail')) {
        const show = doc.createElement('button');
        show.type = 'button';
        show.className = 'stage-rollup-show';
        show.textContent = tr('在对话中显示（含文件和工具记录）');
        show.addEventListener('click', event => { event.preventDefault(); pauseFollow(host); reveal(item.card); item.card.scrollIntoView?.({ block: 'start' }); });
        full.appendChild(show);
      }
    }
    list.appendChild(row);
  }
  box.appendChild(list);
  return box;
}

// 插进去的那一行记在卡片上，不用每次整张卡里找；整卡换新后旧的已不在卡里，不算。
const boxesOf = card => (card._stageBox && card.contains(card._stageBox) ? [card._stageBox] : []);
const following = container => container?._cardFollowController?.isFollowing?.() !== false;
function inView(el, container) {
  const view = container.getBoundingClientRect(), r = el.getBoundingClientRect();
  return r.height > 0 && r.bottom > view.top && r.top < view.bottom;
}
// 用户停下来（没在跟随最新输出）正在看的那条：还在视口里就先不收。
const beingRead = (item, container) => !following(container) && !item.el.closest('.' + ROLLED) && inView(item.el, container);

// 因为正在看、或搜索命中而暂时摊开的：停止滚动后再看一次，已经离开视口就照常收起。
const watched = new WeakMap(); // 容器 → { cards, timer }
function watchScroll(container, card) {
  if (!container?.addEventListener || !container._cardFollowController) return;
  let w = watched.get(container);
  if (w) { w.cards.add(card); return; }
  const check = () => {
    const cards = [...w.cards].filter(c => c.parentElement === container);
    w.cards.clear();
    for (const c of cards) {
      for (const item of itemsOf(c)) if (pinned.has(pinKey(item)) && !inView(item.el, container)) pinned.delete(pinKey(item));
      require('./conversation-message-view').syncResponseNeighbors(c);
    }
    container.ownerDocument?.defaultView?._noticeGroups?.apply(container);
    if (!w.cards.size) { container.removeEventListener('scroll', onScroll); watched.delete(container); }
  };
  const onScroll = () => { clearTimeout(w.timer); w.timer = setTimeout(check, 400); };
  w = { cards: new Set([card]), timer: null };
  watched.set(container, w);
  container.addEventListener('scroll', onScroll, { passive: true });
}

// 最后一次只是一句短话（后台任务完成、待办已更新之类），而前面有明显更完整的答复：那条才是用户要看的，一起留着（#3169）。
// 只在最后一次很短时才往前看，最多看 8 条，流式时不会逐张拼全文。
const SHORT_REPLY = 200, LOOK_BACK = 8;
// 复制菜单和时间行也在正文里（一段多出五十多字），不算回答的字数。
function answerText(item) {
  const root = contentOf(item);
  let text = String(root?.textContent || '');
  for (const el of root?.querySelectorAll('.reply-copy, .reply-stamp') || []) text = text.replace(el.textContent, '');
  return text.trim();
}
function fullerAnswer(items) {
  if (items.length < 2) return null;
  const last = answerText(items.at(-1));
  if (last.length >= SHORT_REPLY) return null;
  const statusOnly = isTaskStatusOnly(last);
  let brief = null;  // 没有完整答复时，才把纯任务状态前的短结论补回来。
  // 长答复只看最近一条，比例不够就停止，免得末条边写边变长时更早的答复反复冒出来。
  for (let i = items.length - 2; i >= 0 && i >= items.length - 1 - LOOK_BACK; i--) {
    const text = answerText(items[i]);
    if (text.length >= SHORT_REPLY) return text.length >= last.length * 3 ? items[i] : brief;
    if (statusOnly && !brief && text && !isTaskStatusOnly(text)) brief = items[i];
  }
  return brief;
}
// 先只读：这一轮要收哪几条。没变化返回 null。
function plan(cards) {
  const container = cards[0]?.parentElement;
  const answers = cards.filter(isAnswer);
  const existing = cards.flatMap(boxesOf);
  const host = answers[answers.length - 1], items = answers.flatMap(itemsOf);
  const now = [...cards, ...items.filter(item => item.el !== item.card).map(item => item.el)].filter(el => el.classList.contains(ROLLED));
  if (items.length < 2 && !now.length && !existing.length) return null;
  const fuller = fullerAnswer(items);
  const rolled = items.slice(0, -1).filter(item => {
    if (item === fuller || waitingForUser(item.card)) return false;
    if (!pinned.has(pinKey(item)) && !beingRead(item, container)) return true;
    watchScroll(container, item.card);
    return false;
  });
  // 整张卡的几段都收起时收整张卡，不留空壳；最后那张卡只收它前面几段。
  const gone = new Set(rolled), kept = new Set(items.filter(item => !gone.has(item)).map(item => item.card));
  const want = new Set(rolled.map(item => kept.has(item.card) ? item.el : item.card));
  const changed = now.length !== want.size || now.some(el => !want.has(el));
  const key = rolled.length ? roundKey(rolled) : '', sig = rolled.length ? signature(rolled, stateOf(key), host) : '';
  if (!changed && existing.length === (rolled.length ? 1 : 0) && (!rolled.length || (existing[0]._stageSig === sig && host.contains(existing[0])))) return null;
  return { host, rolled, want, now, existing, key, sig, changed };
}
function apply(p) {
  p.existing.forEach(box => box.remove());
  p.now.forEach(el => { if (!p.want.has(el)) el.classList.remove(ROLLED); });
  p.want.forEach(el => el.classList.add(ROLLED));
  if (!p.rolled.length || !p.host.ownerDocument) return;
  const box = renderBox(p.host, p.rolled, p.key, p.sig), content = p.host.querySelector('.turn-content') || p.host;
  const body = Array.from(content.children).find(n => n.matches('.chat-message-bubble, .turn-primary, .turn-body'));
  if (body) body.before(box); else content.prepend(box);
  p.host._stageBox = box;
}
// 收起上方的内容会让下面整体上移：按视口里第一张收完仍然可见的卡校正，正在看的地方不跳。跟随最新输出时由跟随控制器贴底。
function keepPosition(container, plans, write) {
  let anchor = null;
  if (container?.clientHeight && !following(container)) {
    const hide = new Set(plans.flatMap(p => [...p.want])), top = container.getBoundingClientRect().top;
    for (const card of container.children) {
      if (!isCard(card) || hide.has(card)) continue;
      const r = card.getBoundingClientRect();
      if (r.height > 0 && r.bottom > top) { anchor = { card, offset: r.top - top }; break; }
    }
  }
  write();
  if (!anchor) return;
  const delta = anchor.card.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.offset;
  if (Math.abs(delta) > 1) container.scrollTop += delta;
}

function step(card, direction) {
  let next = card[direction];
  while (next && !isCard(next)) next = next[direction];
  return next;
}
function roundOf(card) {
  const cards = [card];
  for (let c = step(card, 'previousElementSibling'); c && !isQuestion(c); c = step(c, 'previousElementSibling')) cards.unshift(c);
  for (let c = step(card, 'nextElementSibling'); c && !isQuestion(c); c = step(c, 'nextElementSibling')) cards.push(c);
  return cards;
}
// 只重算这张卡所在的那一轮（挂卡、流式更新时每张卡都会调，不扫整页），返回收起状态有变化的卡。
// 提问卡自己不属于哪一轮：它前后各算一次（新提问插进来时，原来连着的一轮要断成两轮）。
function sync(card) {
  // 离屏批量挂卡时不算：整批放进页面后由 syncAll 一次算完（一轮很长时逐张重算会越来越慢）。
  if (!isCard(card) || !card.parentElement || card.isConnected === false) return [];
  const starts = isQuestion(card) ? ['previousElementSibling', 'nextElementSibling'].map(d => step(card, d)).filter(c => c && !isQuestion(c)) : [card];
  const done = starts.map(roundOf).map(round => ({ round, p: plan(round) })).filter(x => x.p);
  if (!done.length) return [];
  const write = () => done.forEach(x => apply(x.p));
  if (done.some(x => x.p.changed)) keepPosition(card.parentElement, done.map(x => x.p), write); else write();
  // 收起状态变了的，调用方要重算头像和名字（被收起的卡不能再当「上一张」）。
  return done.filter(x => x.p.changed).flatMap(x => x.round);
}
// 整页重算：先把每一轮要收的都算好，再一次写完，只校正一次滚动位置。
function syncAll(container) {
  const plans = [];
  let round = [];
  const close = () => { const p = round.length ? plan(round) : null; if (p) plans.push(p); round = []; };
  for (const card of container?.children || []) if (isCard(card)) { if (isQuestion(card)) close(); else round.push(card); }
  close();
  if (plans.length) keepPosition(container, plans, () => plans.forEach(apply));
}

// 搜索命中落在收起的回答里：把那条摊回原位（命中的文字节点就在原卡上，高亮和滚动照常）。
function reveal(node) {
  const card = node?.closest?.('.turn-card');
  if (!card || (!node.closest('.' + ROLLED) && !(node === card && card.querySelector('.reply-segment.' + ROLLED)))) return false;
  // 只知道是哪张卡（全局搜索按卡定位）时整张摊开；命中具体文字时只摊那一段。
  const items = itemsOf(card), hit = node === card ? items : items.filter(item => item.el.contains(node));
  if (!hit.length) return false;
  hit.forEach(item => pinned.add(pinKey(item)));
  require('./conversation-message-view').syncResponseNeighbors(card);
  // 摊开后前后的系统提醒要重新分组：当场做完，调用方紧接着按最终位置滚动。
  card.ownerDocument?.defaultView?._noticeGroups?.apply(card.parentElement);
  return true;
}

module.exports = { sync, syncAll, reveal, _state: state, _pinned: pinned };
