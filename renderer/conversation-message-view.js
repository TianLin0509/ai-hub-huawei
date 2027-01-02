'use strict';

function plainProgressText(text) {
  let fence = null;
  return String(text || '').split('\n').map(line => {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) { if (!fence) fence=marker[1]; else if (marker[1][0]===fence[0] && marker[1].length>=fence.length) fence=null; return line; }
    return fence ? line : line.replace(/^(\s*)(?:PLAN|UPDATE)\s*[:：]\s*/,'$1');
  }).join('\n');
}
// #160：已发出的用户消息里，引用块（card-quote.js formatQuoteBlock 的「> 引用自【…】：」加若干「> 」行）超过 3 行时
// 默认只露出来源行和前 3 行，旁边「展开」/「收起」。只改显示：原文一字不删（收起靠 CSS 截断），复制和发给模型的内容不变。
// 开关用 <details>：展开态由 message-disclosure-state 按消息记住（流式补丁、乐观卡转正、群聊刷新后不丢），
// 点 summary 时 card-follow-scroll 自动停止跟底。按钮文字经 core/i18n 取（.turn-body 整体不进 DOM 翻译层）。
const QUOTE_HEAD_RE = /^> 引用自【.*】：$/;
const QUOTE_PREVIEW_LINES = 3;
function quoteLabel(text) { try { return require('../core/i18n').translate(text); } catch { return text; } }
function renderUserText(raw, escapeHtml) {
  const lines = raw.split(/\r?\n/);
  const out = [];
  let plain = [];
  const flush = () => { if (plain.length) out.push({ text: plain.join('\n') }); plain = []; };
  for (let i = 0; i < lines.length; i++) {
    if (!QUOTE_HEAD_RE.test(lines[i])) { plain.push(lines[i]); continue; }
    let end = i + 1;
    while (end < lines.length && /^>(?: |$)/.test(lines[end])) end++;
    if (end - i - 1 <= QUOTE_PREVIEW_LINES) { plain.push(...lines.slice(i, end)); i = end - 1; continue; }
    flush();
    out.push({ quote: lines.slice(i, end).join('\n'), count: end - i - 1 });
    i = end - 1;
  }
  flush();
  if (!out.some(part => part.quote)) return `<div class="conversation-user-text">${escapeHtml(raw)}</div>`;
  // 引用块是块级元素，紧挨它的那一个换行由块边界代替，免得多出空行。
  let foldIndex = 0;
  const html = out.map((part, index) => part.quote
    ? `<div class="conversation-quote-fold"><div class="conversation-quote-text">${escapeHtml(part.quote)}</div>`
      + `<details class="conversation-quote-toggle" data-fold-index="${foldIndex++}" data-copy-exclude><summary>`
      + `<span class="conversation-quote-expand">${escapeHtml(quoteLabel('展开'))}</span><span class="conversation-quote-collapse">${escapeHtml(quoteLabel('收起'))}</span></summary></details></div>`
    : escapeHtml(index > 0 ? part.text.replace(/^\n/, '') : part.text)).join('');
  return `<div class="conversation-user-text">${html}</div>`;
}
// copySlot：回答卡传「会话|回合|段」，Markdown 原文按它登记（流式覆盖同一条）；copyTransform：登记前对原文的处理（如去掉出处编号）。
// 长回答「精要 + 折叠详情」（core/brief-detail-split.js）。briefFold 由回答卡传入：
// { live: 这一轮还在输出, incomplete: 中断或失败, watched: 用户看着它写完, alwaysOpen: 选了「以后都展开」}。
// 折了就接替「长消息」框和按高度折叠，只留这一层；切不开（太短、会切断表格代码、要用户决定的内容会落进折叠区）就和原来一样显示。
function briefFoldLabel(text) { try { return require('../core/i18n').translate(text); } catch { return text; } }
function renderBriefFold(raw, briefFold, {copyMenu, copySlot, copySource, escapeHtml, renderMarkdown}) {
  if (!briefFold || briefFold.incomplete) return null;
  const split = require('../core/brief-detail-split');
  const result = split.splitBriefAndDetail(raw, { allowAutoFold: !briefFold.live && !briefFold.watched });
  if (!result.folded) return result.unchanged === false ? { text: result.text } : null;
  // 还在输出：只在写了分界标记时收起已写的详情，并写明已写了多少字。
  const chars = result.stats?.chars || 0;
  const closedLabel = briefFoldLabel(briefFold.live ? `正在写详情 · 已 ${chars.toLocaleString('zh-CN')} 字` : split.formatDetailSummaryLabel(result.stats));
  const always = briefFold.alwaysOpen === true;
  // 引用式链接的定义可能写在另一半里：两半各带一份，放在最前面（正在写的详情末尾可能有没闭合的代码块）。
  const defs = split.extractReferenceDefinitions(raw), withDefs = part => (defs ? defs + '\n\n' + part : part);
  const html = `<div class="brief-fold" data-brief-mode="${result.mode}">`
    + `<div class="brief-text">${renderMarkdown(withDefs(result.brief))}</div>`
    + `<details class="conversation-long-message brief-detail"${always ? ' open data-always-open="1"' : ''}><summary>`
    + `<span class="brief-toggle"><span class="brief-caret" aria-hidden="true">›</span><span class="conversation-expand-label">${escapeHtml(closedLabel)}</span><span class="conversation-collapse-label">${escapeHtml(briefFoldLabel('收起详情'))}</span></span>`
    + `<span class="brief-always" role="button" tabindex="0" data-action="${always ? 'brief-fold-restore' : 'brief-fold-always-open'}" data-disclosure-skip title="${escapeHtml(briefFoldLabel(always ? '长回答重新先给精要、详情折起' : '以后长回答都整段展开，不再折起详情'))}">${escapeHtml(briefFoldLabel(always ? '恢复折叠' : '以后都展开'))}</span>`
    + `</summary><div class="conversation-full-text brief-detail-body">${renderMarkdown(withDefs(result.detail))}</div></details></div>`;
  return { html: copyMenu ? require('./reply-copy-menu').wrapBody(html, copySource(), copySlot) : html };
}
function renderMessageBody(text, {isUser=false, plainProgress=false, foldLong=true, collapseLong=false, copyMenu=false, copySlot='', copyTransform=null, briefFold=null, escapeHtml, renderMarkdown}) {
  // Hub 附带块（规则、工作区规则、记忆索引）不进卡片（2026-10-13 用户要求），在「发送内容」面板里看。
  const memory = isUser && require('../core/memory-index-envelope').splitMemoryIndex(text);
  if (memory?.indexText) return renderMessageBody(memory.userText,{isUser,plainProgress,foldLong,collapseLong,copyMenu,copySlot,copyTransform,escapeHtml,renderMarkdown});
  let raw=plainProgress && !isUser ? plainProgressText(text) : String(text || '');
  // 2026-12-09：回复正文不论长短，悬停右上角都出「复制 ▾」（renderer/reply-copy-menu.js）；长消息框沿用同一个组件。
  // 复制、导出始终是全文；分界标记只是给界面看的，不带进去。
  const copySource = () => { const full = typeof copyTransform === 'function' ? copyTransform(String(text || '')) : String(text || ''); return isUser ? full : require('../core/brief-detail-split').stripDetailMarkers(full); };
  if (briefFold && !isUser && foldLong) {
    const folded = renderBriefFold(raw, briefFold, {copyMenu, copySlot, copySource, escapeHtml, renderMarkdown});
    if (folded?.html) return folded.html;
    // 切不开的照旧走下面原有的显示（含默认展开的「长消息」框）；只去掉不折时残留的分界标记。
    if (folded?.text != null) raw = folded.text;
    // 走到这里说明要整条露出来（没写完、要他决定、正看着写完）：长消息框也默认展开。
    collapseLong = false;
  }
  const body=isUser ? renderUserText(raw, escapeHtml) : renderMarkdown(raw);
  if(!foldLong || (raw.length<1200 && raw.split('\n').length<32))return copyMenu && raw.trim() ? require('./reply-copy-menu').wrapBody(body, copySource(), copySlot) : body;
  // This is an explicit presentation fold of ONE source message. No invented
  // message boundaries, truncation of the source, or rewritten summary.
  // Reuse the complete, sanitized rendering: slicing Markdown can cut a fence,
  // link or emphasis delimiter. CSS clips the preview without changing source.
  // Keep block Markdown outside summary so tables/lists/code remain valid HTML.
  return `<div class="conversation-long-frame"${require('./reply-copy-menu').hostAttrs(copySource(), copySlot)}><details class="conversation-long-message"${collapseLong?'':' open'}><summary><span>长消息 · ${raw.length.toLocaleString('zh-CN')} 字 · </span><span class="conversation-expand-label">展开全文</span><span class="conversation-collapse-label">收起全文</span></summary>`
    + `<div class="conversation-full-text">${body}</div></details>`
    + `<div class="conversation-long-preview" data-copy-exclude>${body}</div>`
    // 2026-11-28 起悬停长消息出复制按钮；2026-12-09 换成与短回复同一个「复制 ▾」组件，只复制这一块。
    + require('./reply-copy-menu').menuHtml() + '</div>';
}
function gapLabel(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return '';
  if (minutes < 60) return `隔 ${minutes} 分`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return `隔 ${hours} 小时${rest ? ` ${rest} 分` : ''}`;
}
function replyStamp(segment, previous, latest, escapeHtml) {
  const time = require('../core/beijing-time');
  const gap = previous ? gapLabel(segment.ts - previous.ts) : '';
  return `<div class="reply-stamp" data-copy-exclude><time title="${escapeHtml(time.formatBeijingDateTime(segment.ts))}">${escapeHtml(time.formatAbsoluteTime(segment.ts))} 发出</time>`
    + (gap ? `<span class="reply-stamp-gap">${escapeHtml(gap)}</span>` : '')
    + (latest ? '<span class="reply-stamp-latest">最新</span>' : '') + '</div>';
}
// The card head shows when the turn started. Every answer states its own send
// time, unless a lone answer went out in the minute the head already shows.
function renderReplySegments(turn, options) {
  const segments = turn.replySegments || [];
  const time = require('../core/beijing-time');
  const single = segments.length === 1
    && time.formatAbsoluteTime(segments[0].ts) === time.formatAbsoluteTime(turn.ts);
  if (!segments.length || single) return null;
  return segments.map((segment, index) => `<section class="reply-segment" data-message-id="${options.escapeHtml(segment.id || '')}">`
    + replyStamp(segment, segments[index - 1], segments.length > 1 && index === segments.length - 1, options.escapeHtml)
    + renderMessageBody(segment.text, { ...options, copySlot: options.copySlot ? `${options.copySlot}|${segment.id || index}` : '' }) + '</section>').join('');
}
function phaseLabel(phase) {
  return ({commentary:'进展',final_answer:'结果',final:'结果',activity:'活动记录'})[phase] || '消息';
}
function renderActivity(message,escapeHtml) {
  const toolCompact = require('../core/groupchat-tool-compact');
  return `<details class="conversation-activity"><summary>活动 · ${message.toolCalls.length} 项 · 展开执行记录</summary>`
    + message.toolCalls.map(t=>{
      const inputView = toolCompact.boundedToolText(t.input || {}, toolCompact.RENDER_INPUT_PREVIEW_LIMIT);
      const outputView = t.output != null && t.output !== ''
        ? toolCompact.boundedToolText(t.output, toolCompact.RENDER_OUTPUT_PREVIEW_LIMIT)
        : { text: '', truncated: false };
      const isTruncated = !!(t.resultTruncated || outputView.truncated);
      const hasRef = !!(t.resultRef && typeof t.resultRef === 'object');
      const fullBtn = hasRef
        ? `<div class="tc-result-actions"><button type="button" class="tc-result-full gc-tool-full-btn" data-action="gc-open-tool-result" data-tool-ref="${escapeHtml(JSON.stringify(t.resultRef))}">查看全文</button></div>`
        : '';
      const origLen = Number(t.originalLength);
      const lenHint = Number.isFinite(origLen) && origLen > 0 ? ` · 共 ${origLen.toLocaleString('zh-CN')} 字` : '';
      const outputBlock = outputView.text
        ? (isTruncated
          ? `<details class="tc-output-fold"><summary>工具输出（已压缩预览${lenHint}）</summary><pre>${escapeHtml(outputView.text)}</pre></details>${fullBtn}`
          : `<pre>${escapeHtml(outputView.text)}</pre>${fullBtn}`)
        : fullBtn;
      const raw=`<pre>${escapeHtml(inputView.text)}</pre>` + outputBlock;
      // 2026-11-20：MCP 工具说人话，原始入参与结果收进「查看原始数据」。
      const human=require('../core/human-readable').toolHumanSummary({name:t.name,input:t.input,
        result:outputView.text});
      const status=human?.statusText || ({completed:'已完成',running:'进行中',failed:'失败',unknown:'结果未确认'})[t.status] || t.status || '待确认';
      return `<div class="conversation-tool"><strong>${escapeHtml(human ? human.title : (t.name || '工具'))}</strong>${human?.subject ? ' ' + escapeHtml(human.subject) : ''} · ${escapeHtml(status)}`
        + (human ? (human.lines.length ? `<ul class="tc-human">${human.lines.map(l=>`<li>${escapeHtml(l)}</li>`).join('')}</ul>` : '')
          + `<details class="tc-raw"><summary>查看原始数据</summary>${raw}</details>` : raw)+'</div>';
    }).join('')+'</details>';
}
function renderSequenceActivity(messages, escapeHtml) {
  const activities = (messages || []).filter(m => m?.toolCalls?.length);
  if (!activities.length) return '';
  return require('./conversation-header-activity').renderHeaderActivity(activities.map(m =>
    `<div data-message-id="${escapeHtml(m.id || '')}:activity">${renderActivity(m,escapeHtml)}</div>`).join(''),
    activities.reduce((n,m) => n + m.toolCalls.length, 0));
}
const { isPinnedAnswer } = require('../core/answer-marker');
// answerIds：调用方认定为回答的进展行（如群聊里没标结果的已结束回合的最后一句话），同样按 is-answer 显示。
function renderMessageSequence(messages,{escapeHtml,renderMarkdown,plainProgress=false,activityInHeader=false,foldLong=true,answerIds=null}) {
  return messages.filter(m=>m && (m.text || m.toolCalls?.length) && !(activityInHeader && m.toolCalls?.length && !m.text))
    .map(m=>activityInHeader && m.toolCalls?.length ? {...m,toolCalls:[]} : m).map(m=>m.phase==='commentary' && !m.toolCalls?.length
    // 对用户说的 📌 开头的话是回答：不截成两行（is-answer，2026-12-09）；思考里的 📌 仍是思考。
    ? `<section class="conversation-entry conversation-progress-row${!m.fromThinking && (isPinnedAnswer(m.text) || answerIds?.has(m.id)) ? ' is-answer' : ''}" data-message-id="${escapeHtml(m.id || '')}" data-phase="commentary"${m.fromThinking ? ' data-from-thinking="1"' : ''}>`
      + renderProgressRow(m, {escapeHtml,renderMarkdown,plainProgress,foldLong}) + '</section>'
    : `<section class="conversation-entry" data-message-id="${escapeHtml(m.id || '')}" data-phase="${escapeHtml(m.phase || 'message')}">`
    + `<div class="conversation-entry-head"><span class="conversation-phase">${phaseLabel(m.phase)}</span>`
    + `${m.ts ? `<time>${escapeHtml(require('../core/beijing-time').formatBeijingClock(m.ts))}</time>` : ''}`
    + '<button class="conversation-message-copy" data-action="conversation-copy" title="复制这条消息" aria-label="复制这条消息">复制</button></div>'
    + (m.toolCalls?.length ? renderActivity(m,escapeHtml) : renderMessageBody(m.text,{escapeHtml,renderMarkdown,foldLong,plainProgress:plainProgress && m.phase==='commentary'}))+'</section>').join('');
}
// The same time/text grid is used by ordinary cards and meeting replies. The
// provider item remains the copy/selection/disclosure boundary.
function renderProgressRow(message, {escapeHtml,renderMarkdown,plainProgress=false,foldLong=true,actions}) {
  const clock=message.ts ? require('../core/beijing-time').formatBeijingClock(message.ts) : '';
  const fullTime=message.ts ? require('../core/beijing-time').formatBeijingDateTime(message.ts) : '';
  return `<time class="conversation-progress-time" data-copy-exclude title="${escapeHtml(fullTime)}">${escapeHtml(clock.slice(0,5))}</time>`
    + `<div class="conversation-progress-content">${renderMessageBody(message.text,{escapeHtml,renderMarkdown,plainProgress,foldLong})}</div>`
    + `<div class="conversation-progress-actions" data-copy-exclude>${actions ?? '<button class="conversation-message-copy" data-action="conversation-copy" title="复制这条进展" aria-label="复制这条进展">复制</button>'}</div>`
    + '<button type="button" class="conversation-progress-expand" data-progress-expand data-copy-exclude aria-label="展开或收起这条进展"><span class="pe-more">展开</span><span class="pe-less">收起</span></button>';
}

// 进展默认压成两行（2026-10-25 用户：有的 Agent 一次回复几十行过程，太长）。超出的行在悬停时右下角出「展开」，
// 只展开这一条；展开过的按卡片记住，重新渲染（流式更新、切回会话）后保持展开。是否超出在悬停时现量，不在渲染时逐条量。
// 2026-12-01（Issue #23）：记忆按「卡片 + 这一条进展」区分，只展开点过的那一条；流式重画（工具活动、正文追加）
// 都在挂卡时同步补回展开状态（turn-card-renderer 的 _postProcessTurnCard），不再先收起、等下一次整批刷新才展开。
const expandedProgress = new Set();
// 这一条进展在卡片里的身份：有 message id 用 id；没有的（卡片本身就是一条进展）按卡片内无 id 条目的序号兜底，
// 免得几条无 id 的进展共用一个记忆、展开一条连带展开其余。
function progressRowId(row) {
  if (row.dataset.messageId) return row.dataset.messageId;
  const scope = row.closest('.turn-card') || row.parentElement;
  const peers = scope ? Array.from(scope.querySelectorAll('.conversation-progress-row')).filter(r => !r.dataset.messageId) : [row];
  return '#' + Math.max(0, peers.indexOf(row));
}
function progressKey(row) {
  const card = row.closest('.turn-card');
  const turnId = card?.dataset.turnId || '';
  return turnId || row.dataset.messageId ? JSON.stringify([card?.dataset.sessionId || '', turnId, progressRowId(row)]) : '';
}
function installProgressClamp(doc) {
  if (!doc || doc.__progressClampInstalled) return;
  doc.__progressClampInstalled = true;
  doc.addEventListener('mouseover', event => {
    const row = event.target.closest?.('.conversation-progress-row');
    if (!row || row.classList.contains('progress-expanded')) return;
    const content = row.querySelector(':scope > .conversation-progress-content');
    if (content) row.classList.toggle('progress-clamped', content.scrollHeight > content.clientHeight + 1);
  });
  doc.addEventListener('click', event => {
    const button = event.target.closest?.('[data-progress-expand]');
    if (!button) return;
    event.preventDefault(); event.stopPropagation();
    const row = button.closest('.conversation-progress-row');
    const open = !row.classList.contains('progress-expanded');
    row.classList.toggle('progress-expanded', open);
    const key = progressKey(row);
    if (key) { if (open) expandedProgress.add(key); else expandedProgress.delete(key); }
    // 点开一条进展是在读上面的内容：和点开折叠块一样，停止自动跟到底部（本监听拦了冒泡，跟随控制器收不到点击）。
    if (open) {
      let host = row.parentElement;
      while (host && !host._cardFollowController) host = host.parentElement;
      host?._cardFollowController?.pause?.();
    }
  }, true);
}
function syncProgressClamp(container) {
  if (!container?.querySelectorAll) return;
  installProgressClamp(container.ownerDocument);
  for (const row of container.querySelectorAll('.conversation-progress-row')) {
    const key = progressKey(row);
    row.classList.toggle('progress-expanded', !!key && expandedProgress.has(key));
  }
}

function sameResponse(previous, current) {
  return !!(previous && current && previous.role==='assistant' && current.role==='assistant'
    && previous.logicalTurnId && previous.logicalTurnId===current.logicalTurnId
    && previous.sessionId===current.sessionId && previous.agent===current.agent
    && previous.inherited===current.inherited);
}
function cardResponse(card) {
  return card && {role:card.classList.contains('assistant')?'assistant':'user',
    logicalTurnId:card.dataset.responseId,sessionId:card.dataset.sessionId,
    agent:card.dataset.responseAgent,inherited:card.dataset.inherited};
}
function adjacentCard(card, direction) {
  let next=card?.[direction];
  while(next && !next.classList.contains('turn-card'))next=next[direction];
  return next;
}
function syncResponseCard(card) {
  if(!card?.classList?.contains('turn-card'))return;
  // 收进「阶段汇报」的卡看不见，不能当「上一张」：否则留下的这张会没有头像和名字。
  if(card.classList.contains('stage-rolled'))return;
  let previous=adjacentCard(card,'previousElementSibling');
  while(previous?.classList.contains('stage-rolled'))previous=adjacentCard(previous,'previousElementSibling');
  card.classList.toggle('conversation-response-continuation',sameResponse(cardResponse(previous),cardResponse(card)));
}
function syncResponseNeighbors(card) {
  require('./card-stage-rollup').sync(card).forEach(syncResponseCard);
  syncResponseCard(card);
  syncResponseCard(adjacentCard(card,'nextElementSibling'));
  require('./conversation-header-activity').syncHeaderActivities(card?.parentElement,responseCards);
}
function syncResponseGroups(container) {
  require('./card-stage-rollup').syncAll(container);
  syncProgressClamp(container);
  container.querySelectorAll(':scope > .turn-card').forEach(syncResponseCard);
  require('./conversation-header-activity').syncHeaderActivities(container,responseCards);
}
function responseCards(card) {
  const cards=[card];
  for(const direction of ['previousElementSibling','nextElementSibling']) {
    let current=card, next;
    while((next=adjacentCard(current,direction)) && sameResponse(cardResponse(current),cardResponse(next))) {
      if(direction==='previousElementSibling')cards.unshift(next);else cards.push(next);
      current=next;
    }
  }
  return cards;
}
function patchConversationArticle(existing, next) {
  const activity = existing.querySelector('.conversation-header-activity');
  const nextActivity = next.querySelector('.conversation-header-activity');
  if (activity && nextActivity) nextActivity.open = activity.open;
  const delivery = existing.querySelector('.turn-delivery-summary');
  const nextDelivery = next.querySelector('.turn-delivery-summary');
  if (delivery && nextDelivery) nextDelivery.open = delivery.open;
  const doc=existing.ownerDocument;
  const selection=doc.defaultView.getSelection();
  let savedSelection;
  if(selection?.rangeCount && existing.contains(selection.anchorNode) && existing.contains(selection.focusNode)) {
    const range=selection.getRangeAt(0),prefix=doc.createRange();
    prefix.selectNodeContents(existing);prefix.setEnd(range.startContainer,range.startOffset);
    savedSelection={start:prefix.toString().length,length:range.toString().length,text:range.toString()};
  }
  const oldEntries=new Map([...existing.querySelectorAll('[data-message-id]')].map(e=>[e.dataset.messageId,e]));
  for(const entry of next.querySelectorAll('[data-message-id]')) {
    const old=oldEntries.get(entry.dataset.messageId);
    if(!old)continue;
    const oldDetails=new Map();
    for(const detail of old.querySelectorAll('details')) {
      if(!oldDetails.has(detail.className))oldDetails.set(detail.className,[]);
      oldDetails.get(detail.className).push(detail.open);
    }
    for(const detail of entry.querySelectorAll('details')) {
      const states=oldDetails.get(detail.className);
      if(states?.length)detail.open=states.shift();
    }
  }
  // Keep the article anchor and every unchanged node (header, status row, buttons, earlier paragraphs):
  // only nodes that actually differ are touched, so streaming does not rebuild the whole card each frame
  // (负责人 #1151：流式时整卡子树每帧重建，表头 / 状态行 / 按钮行跟着闪).
  syncAttributes(existing,next);
  morphChildren(existing,next);
  require('./message-disclosure-state').restore(existing);
  if(savedSelection) {
    const walker=doc.createTreeWalker(existing,4),nodes=[];let node,offset=0;
    while((node=walker.nextNode())){nodes.push({node,start:offset,end:offset+node.textContent.length});offset+=node.textContent.length;}
    const a=nodes.find(n=>n.end>savedSelection.start) || nodes[nodes.length-1],b=nodes.find(n=>n.end>=savedSelection.start+savedSelection.length);
    if(a && b){const r=doc.createRange();r.setStart(a.node,savedSelection.start-a.start);r.setEnd(b.node,savedSelection.start+savedSelection.length-b.start);
      if(r.toString()===savedSelection.text){selection.removeAllRanges();selection.addRange(r);}}
  }
}
// 逐节点比对：相同的节点原样保留；同名元素只同步属性、继续往下比；文本节点只改字；其余才整节点替换。
function syncAttributes(oldEl,newEl) {
  for(const attr of [...oldEl.attributes]) if(!newEl.hasAttribute(attr.name))oldEl.removeAttribute(attr.name);
  for(const attr of [...newEl.attributes]) if(oldEl.getAttribute(attr.name)!==attr.value)oldEl.setAttribute(attr.name,attr.value);
  if(oldEl.tagName==='DETAILS' && oldEl.open!==newEl.open)oldEl.open=newEl.open;
}
function morphChildren(oldParent,newParent) {
  const oldKids=[...oldParent.childNodes],newKids=[...newParent.childNodes];
  for(let i=0;i<Math.max(oldKids.length,newKids.length);i++) {
    const o=oldKids[i],n=newKids[i];
    if(!n){o.remove();continue;}
    if(!o){oldParent.appendChild(n);continue;}
    if(o.isEqualNode(n))continue;
    if(o.nodeType===3 && n.nodeType===3){o.nodeValue=n.nodeValue;continue;}
    if(o.nodeType===1 && n.nodeType===1 && o.tagName===n.tagName){syncAttributes(o,n);morphChildren(o,n);continue;}
    o.replaceWith(n);
  }
}
module.exports={morphChildren,syncProgressClamp,renderMessageBody,renderMessageSequence,renderSequenceActivity,renderReplySegments,renderProgressRow,sameResponse,syncResponseNeighbors,syncResponseGroups,responseCards,phaseLabel,patchConversationArticle,progressRowId,plainProgressText};
