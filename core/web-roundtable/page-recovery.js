// Loaded inside the lite closure by web-page-agent. Keep the upstream files pristine.
// Use lite's ownership, URL, draft, blocker, markdown and finalization checks for every strategy.
(() => {
  const native = { users, answers, composerInput, inspect, reread, emit, completionMarker, prepare, send, fill };
  const userRoles = '[data-role="user"],[data-message-role="user"],[data-message-author-role="user"],[data-author="user"]';
  const botRoles = '[data-role="assistant"],[data-message-role="assistant"],[data-message-author-role="assistant"],[data-author="assistant"]';
  const outside = 'nav,aside,header,footer,[role="navigation"],[role="dialog"],[aria-hidden="true"],[hidden],form,[contenteditable="true"]';
  const ignore = outside + ',pre,code';
  const reasoning = 'model-thoughts,.ds-think-content,.thinking-container,.toolcall-content,.toolcall-content-text,[data-role="thinking"],[data-testid="thinking"]';
  const extra = {
    gemini: ['[data-test-id="user-query"],.user-query-container', 'response-container,message-content.model-response-text,[data-test-id="model-response"]'],
    chatgpt: ['[data-turn="user"]', '[data-turn="assistant"]'],
    deepseek: ['[data-testid="user-message"]', '.ds-assistant-message-main-content'],
    qwen: ['.question-content', '.answer-common-card'],
    doubao: ['[data-testid="send_message"]', '[data-testid="receive_message"]'],
    kimi: ['.user-content__text', '.assistant-content']
  };
  const all = (root, selector) => [...root.querySelectorAll(selector)];
  const allowed = el => visible(el) && !el.closest(ignore + ',' + reasoning);
  const label = el => (el.getAttribute('aria-label') ||
    [...(el.ariaLabelledByElements || [])].map(e => e.textContent).join(' ') ||
    (el.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => document.getElementById(id)?.textContent).join(' ')).trim();
  const roles = new WeakMap();
  const original = c => c.base || c;
  for (const [id, c] of Object.entries(globalThis.YuanzhuoAdapters)) {
    if (!extra[id]) continue;
    roles.set(c, id);
    c.stop.push('button[aria-label="停止生成"]','[role="button"][aria-label="Stop generating" i]');
    c.busy = [...(c.busy || []), '[data-role="assistant"][aria-busy="true"]','[data-message-role="assistant"][aria-busy="true"]'];
  }

  composerInput = function (c) {
    const primary = native.composerInput(c);
    if (primary || !roles.has(original(c))) return primary;
    // Never type into a search box, an edit-in-place field or an ambiguous second composer.
    const fields = all(document, 'textarea,[contenteditable="true"],[contenteditable="plaintext-only"]').filter(el => {
      if (!visible(el) || el.disabled || el.readOnly || el.closest('nav,aside,[role="dialog"],[role="search"],article,' + userRoles + ',' + botRoles) || inMessage(el,c)) return false;
      const name = label(el) || el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || '';
      return !/搜索|查找|search|edit|编辑/i.test(name) && /消息|提问|问问|提示词|对话|message|prompt|ask/i.test(name)
        && !!el.closest('main,[role="main"],form,rich-textarea') && !!composerRoot(el,c);
    });
    return fields.length === 1 ? fields[0] : null;
  };

  // Return only flags. Never copy a pre-existing draft to the host.
  let submitted = false;
  globalThis.__hubLiteShim.probeComposer = provider => {
    const c = globalThis.YuanzhuoAdapters[provider];
    const input = composerInput(c);
    const draft = !!(input && value(input).trim()) || !!(c.draftAttachment && find(c.draftAttachment));
    const blocker = pageBlocker(c);
    if (blocker) return {login:['login','verify'].includes(blocker.kind), draft};
    if (document.readyState !== 'complete' || !input || disabledInput(input)) return {ready:false, draft};
    const stop = !!stopControl(c);
    const unused = !submitted && !draft && !users(c).length && !answers(c).length && !stop;
    const busy = stop || !!(c.busy && find(c.busy)) || !!find(['[aria-busy="true"]','[data-streaming="true"]']);
    return {ready:true, unused, draft, busy};
  };

  // Never infer draft ownership from text alone. Lite drops ownDraft before every dispatch.
  // Keep the proof local to this editor, document and conversation, including across async waits.
  let draft = null, edits = 0;
  document.addEventListener('input', e => {
    if (e.isTrusted) { edits++; draft = null; }
  }, true);
  fill = async function (input, text, config, cancelled) {
    const epoch = edits, url = cleanUrl();
    draft = null;
    await native.fill(input, text, config, cancelled);
    if (epoch === edits && url === cleanUrl() && input.isConnected && sameText(value(input), text))
      draft = { input, url, text, value:value(input) };
  };
  const draftError = () => Object.assign(new Error('原网页输入框已有内容，无法确认是圆桌留下的。已保留草稿，本轮未发送。请打开原网页处理后再试。'),
    {code:'PAGE_DRAFT',notSent:true});
  prepare = async function (message) {
    // Make even an identical pre-existing draft take the ownership check. Do not return its text.
    const check = {...message, prompt:'', stale:[], clearDraft:null};
    const verifyTarget = () => {
      if (!message.target) return;
      const config = globalThis.YuanzhuoAdapters[message.provider];
      const fresh = !config.conversation.test(location.pathname) ||
        /^\/(?:chat\/local[_-]|c\/local-chatgpt)/.test(decodeURIComponent(location.pathname));
      if (message.target.url ? cleanUrl() !== message.target.url : !fresh)
        throw new Error('网页对话已切换，本轮未发送。请回到原对话再试。');
      return fresh;
    };
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await native.prepare(check);
        return {...result, fresh:verifyTarget()};
      }
      catch (error) {
        if (error.code !== 'PAGE_DRAFT') throw error;
        verifyTarget();
        const input = composerInput(globalThis.YuanzhuoAdapters[message.provider]);
        if (attempt || !input || !draft || draft.input !== input || draft.url !== cleanUrl() ||
            ownDraft !== draft.text || draft.value !== value(input) || !message.stale?.includes(draft.text))
          throw draftError();
        draft = null;
        ownDraft = null;
        clearInput(input);
        if (normalized(value(input))) throw draftError();
      }
    }
  };
  send = function (message) {
    const c = globalThis.YuanzhuoAdapters[message.provider];
    if (c && !jobs.has(message.requestId) && normalized(value(composerInput(c)))) throw draftError();
    submitted = true;
    return native.send(message);
  };

  // Some Qwen conversations have no message wrappers. Count pairs even in the
  // pre-send snapshot, otherwise a repeated question could claim a previous turn.
  function qwenPairs(base, prompt) {
    if (location.hostname !== 'www.qianwen.com' || !base.conversation.test(location.pathname)) return [];
    const body = '.qk-markdown,.qk-markdown-complete';
    const toolbar = '[data-answer-feedback-toolbar],button[aria-label="复制回答"]';
    const invalid = outside + ',' + reasoning + ',' + userRoles + ',' + botRoles +
      ',textarea,input,[role="textbox"],[role="search"],[role="alert"],[role="status"],[contenteditable]';
    const pairs = [];
    for (const node of all(document,body + ',' + toolbar)) {
      if (node.closest(invalid) || !allowed(node) || node.parentElement?.closest(body)) continue;
      let pane = node.matches(body) ? node : node.parentElement;
      for (let i=0; pane && i<5 && pane !== document.body; i++,pane=pane.parentElement) {
        const prev = pane.previousElementSibling;
        if (!prev || !visible(prev) || !normalized(prev.textContent)) continue;
        if (prev.matches(invalid + ',' + body + ',button,a,pre,code') || prev.querySelector(invalid + ',' + body + ',button,a,pre,code') ||
            prev.closest(outside) || nameForAssistant(prev) || pane.parentElement === document.body) break;
        const reply = node.matches(body) ? node : pane;
        if (!node.matches(body) && (!pane.querySelector('p') || pane.querySelector(body))) break;
        if (!normalized(reply.textContent) || pane.querySelector(invalid) ||
            all(pane,body).filter(el=>!el.parentElement.closest(body)).length>1) break;
        if (!pairs.some(p=>p.user===prev)) pairs.push({user:prev,reply,pane});
        break;
      }
    }
    const last = pairs.at(-1);
    if (!last) return [];
    // Never adopt an old pair if another message or answer follows it.
    for (let next=last.pane.nextElementSibling; next; next=next.nextElementSibling)
      if (visible(next) && normalized(next.textContent) && !next.matches(toolbar)) return [];
    if (prompt) {
      const compact = s => normalized(s).replace(/\s+/g,'');
      const matches = pairs.filter(p=>compact(userText(p.user,base))===compact(prompt));
      if (matches.length !== 1 || matches[0] !== last) return [];
    }
    return pairs;
  }

  // A single page can contain both the old and the new message layout. Merge in DOM order.
  function turns(c, side, prompt) {
    const base = original(c), id = roles.get(base);
    const primary = side ? native.answers(base) : native.users(base);
    if (!id) return primary;
    const fallback = all(document, extra[id][side] + ',' + (side ? botRoles : userRoles)).filter(allowed);
    const aria = all(document, 'article[aria-label],article[aria-labelledby],[role="article"],[role="listitem"][aria-label],[role="listitem"][aria-labelledby]');
    const name = side ? /^(assistant|model|AI|Gemini|ChatGPT|DeepSeek|Kimi|千问|豆包|助手|回答)(?:\s*(?:said|回复|回答|说))?[:：]?$/i
      : /^(you|user|你|您|用户|我的提问|提问)(?:\s*(?:said|说|提问))?[:：]?$/i;
    fallback.push(...aria.filter(el => allowed(el) && name.test(label(el))));
    if (!side && prompt && !primary.length && !fallback.length) {
      // A text anchor needs a message container. Do not match a quote in a reply or sidebar.
      const boxes = all(document, 'main article,main [role="listitem"],[role="log"] > [data-message-id],[role="main"] [data-turn-id]');
      const exact = boxes.filter(el => allowed(el) && !el.matches(botRoles) && !el.querySelector(botRoles)
        && !nameForAssistant(el) && normalized(userText(el,base)) === normalized(prompt));
      if (exact.length === 1 && boxes.indexOf(exact[0]) === boxes.length - 2 && !boxes.at(-1).matches(userRoles)) fallback.push(exact[0]);
    }
    if (id === 'qwen' && !primary.length && !fallback.length) {
      const pairs = qwenPairs(base,c.hubPrompt);
      return pairs.map(p => side ? p.reply : p.user);
    }
    const result = [...primary];
    for (const el of fallback) {
      // Match the native reader: empty slots can follow the real answer while rendering.
      if (side && !normalized(el.textContent)) continue;
      if (el.closest(side ? userRoles : botRoles) || el.querySelector(side ? userRoles : botRoles)) continue;
      if (!result.some(n => n.contains(el) || el.contains(n))) result.push(el);
    }
    return result.sort((a,b) => a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  }
  function nameForAssistant(el) { return /assistant|model|Gemini|ChatGPT|DeepSeek|Kimi|千问|豆包|助手|回答/i.test(label(el)); }
  users = c => c.sampleUsers || turns(c, 0, c.hubPrompt);
  answers = c => c.sampleAnswers || turns(c, 1);
  // A long follow-up can be rendered in several pre-wrap blocks. Lite reads only
  // the first. Compare the *whole* message; a similar prefix is not evidence.
  const liteOwns = ownsUser;
  // Clone in document order. Computed styles are only reliable on the live page.
  // Never mutate a site node to extract it. Limit style reads to fallback paths.
  function visibleClone(root) {
    const copy = root.cloneNode(true);
    const live = root.querySelectorAll('*'), clones = copy.querySelectorAll('*');
    for (let i = 0; i < live.length; ++i) {
      const el = live[i];
      if (!copy.contains(clones[i])) continue;
      const css = getComputedStyle(el);
      if (el.matches('[hidden],[aria-hidden="true"],[inert],script,style,template,.sr-only,.visually-hidden') ||
          css.display === 'none' || css.visibility !== 'visible' || css.opacity === '0' || css.contentVisibility === 'hidden')
        clones[i].remove();
    }
    return copy;
  }
  const plainText = visibleText, richText = answerMarkdown;
  visibleText = (node,config) => plainText(config.hubRaw ? visibleClone(node) : node,config);
  answerMarkdown = (node,config) => richText(config.hubRaw && node ? visibleClone(node) : node,config);
  const wholePrompt = (node,c) => userText(visibleClone(node), {...c,userBody:null});
  const fullKey = s => String(s).normalize('NFC').replace(/[\s\u200b\u2060\ufeff]/gu, '');
  ownsUser = function (job, nodes) {
    if (job.anchor?.wholeHash && (!nodes.length ||
        job.anchor.wholeHash !== hash(wholePrompt(nodes.at(-1), job.config)))) return false;
    if (liteOwns(job, nodes)) return true;
    const c = job.config, last = nodes.at(-1), before = job.baseline;
    if (job.anchor || !before || !last || !job.prompt || !allowed(last) ||
        nodes.length !== before.userCount + 1 || !c.userBody ||
        last.closest(botRoles) || last.querySelector(botRoles)) return false;
    const key = userKey(last, c);
    if (key && key === before.userKey) return false;
    const want = fullKey(job.prompt);
    if (!want) return false;
    const whole = wholePrompt(last, c);
    if (fullKey(whole) !== want) return false;
    // Keep verifying the full bubble after completion, not just its first fragment.
    job.anchor = {userCount:nodes.length, key, textHash:hash(userText(last,c)), wholeHash:hash(whole)};
    return true;
  };
  function adapt(job) {
    const base = original(job.config), c = { ...base, base, hubPrompt: job.prompt };
    const list = users(c), last = list.at(-1), replies = answers(c), reply = replies.at(-1);
    // Reuse only within this synchronous inspection. Do not cache nodes across mutations.
    c.sampleUsers = list;
    c.sampleAnswers = replies;
    const ownedPair = followsUser(reply,last);
    const regular = ownedPair && native.answers(base).includes(reply);
    const exact = regular && bodyNodes(reply,base).some(node => !node.closest(reasoning));
    c.exclude = [base.exclude,reasoning,'[aria-hidden="true"],[hidden],.message-actions,message-actions,button,[role="button"]'].filter(Boolean).join(',');
    if (ownedPair && !exact) {
      const selectors = ['[data-assistant-markdown-root]','[data-message-content]','.markdown','.qk-markdown','.md-box-root','.ds-markdown','[class~="prose"]'];
      // Gemini may keep its answer shell but replace the Markdown panel with a
      // structured message-content. A bare shell may still contain only a spinner.
      if (roles.get(base) === 'gemini') selectors.push('message-content:has(:is(p,pre,table,ul,ol))');
      c.body = selectors.find(s => all(reply,s).some(el => allowed(el))) || '';
      if (c.body) c.body += ':not(:is(' + reasoning + ') *):not([hidden],[aria-hidden="true"])';
      if (c.body.startsWith('message-content:')) {
        // Some responses append plain paragraphs immediately after the rich block.
        c.body += ',:scope > message-content + p:not([class],[role],[hidden],[aria-hidden="true"],[data-role])';
      }
      // Native shells can contain only a thinking indicator. A supplemental reply
      // may instead be a bare text node: read its container with c.exclude applied.
      if (!c.body && regular && base.body) {
        // When the site changes just its Markdown wrapper, use the completed
        // assistant bubble. Copy controls alone can appear during streaming.
        const ended = reply.matches('[data-message-complete]:not([data-message-complete="false"]),[data-status="completed"],[data-streaming="false"]');
        const action = ended && all(reply, 'button,[role="button"]').some(el =>
          !el.closest('pre,code,'+reasoning) && /^(?:复制(?:回答|全文|回复|内容)?|copy(?: response| answer| text)?)$/i.test(label(el) || el.textContent.trim()));
        if (!action || !allowed(reply) || reply.querySelector(userRoles) ||
            reply.querySelector('form,[contenteditable="true"],[role="alert"],[role="status"],[data-assistant-placeholder-slot]'))
          c.body = base.body;
        else {
          c.hubRaw = true;
          c.exclude += ',[role="toolbar"],.sr-only,.visually-hidden,script,style,svg,textarea,select';
        }
      }
    }
    const busy = !!(ownedPair && (reply.matches('[aria-busy="true"],[data-streaming="true"]') || reply.querySelector('[aria-busy="true"],[data-streaming="true"]')));
    if (busy) c.busy = [...base.busy, '[aria-busy="true"],[data-streaming="true"]'];
    job.config = c;
    job.layout = { questions:list.length, replies:replies.length, question:!last ? 0 : native.users(base).includes(last) ? 1 : 2,
      answer:!ownedPair ? 0 : exact ? 1 : 2, busy, body:ownedPair ? bodyNodes(reply,c).length : 0 };
    job.layout.fingerprint = hash(JSON.stringify([roles.get(base),job.layout.question,job.layout.answer,c.body,!!last?.hasAttribute('aria-labelledby')]));
    return { last, reply:ownedPair ? reply : null };
  }

  // Only complete from a fresh sample. A quiet interval alone is not enough during generation.
  inspect = function (job, force) {
    if (job.cancelled || !job.dispatched) return;
    const { last, reply } = adapt(job);
    const c = job.config;
    // Virtual lists trim older turns. A count change alone cannot establish
    // ownership. Keep the original node, text hash and URL checks together.
    if (last && last === job.hubUser && job.anchor && !job.anchor.key &&
        job.expectedUrl === cleanUrl() && hash(userText(last,c)) === job.anchor.textHash &&
        c.sampleUsers.length < job.anchor.userCount) {
      job.anchor.userCount = c.sampleUsers.length;
    }
    const busy = !!stopControl(c) || !!find(c.busy);
    if (busy) job.idleSince = null;
    else if (job.idleSince == null) {
      job.idleSince = Date.now();
      if (job.sawBusy) job.changedAt = job.idleSince;
    }
    const idle = job.idleSince == null ? 0 : Date.now() - job.idleSince;
    c.hubIdle = idle;
    const qwenDone = roles.get(original(c)) === 'qwen' && reply &&
      (reply.matches('.qk-markdown-complete') || !!reply.querySelector('button[aria-label="复制回答"]'));
    c.stable = reply && (qwenDone || reply.matches('[data-message-complete]:not([data-message-complete="false"]),[data-streaming="false"],[data-status="completed"]')) &&
      job.anchor && job.lastElement === reply && job.lastText && idle >= 8000 &&
      Date.now()-job.changedAt >= 8000 && normalized(answerText(reply,c)) === normalized(job.lastText) &&
      !reply.querySelector('[data-assistant-placeholder-slot]') && !c.pending?.some(s => find([s], reply));
    try { native.inspect(job, true); }
    finally { delete c.sampleUsers; delete c.sampleAnswers; }
    if (!job.cancelled && job.anchor) job.hubUser = last;
    if (job.cancelled || busy) return;
    if (!job.cancelled && job.hubRetry && !job.lastText && Date.now()-job.startedAt >= 12000) {
      emit(job,'attention','','已重试网页标签、角色和提问原文，仍未读到本轮回答。请在原网页核对并选中回答，点「复制回答进圆桌」。不会重发。');
      retire(job);
    }
  };
  completionMarker = (c, el) => {
    if (c.hubIdle == null) return native.completionMarker(c,el);
    if (!el || c.hubIdle < 2200) return false;
    if (c.stable || c.complete.some(s => el.matches(s)) || find(c.complete,el)) return true;
    // An action bar may be a sibling. Never search past a different reply, including
    // fallback roles, or accept an orphaned toolbar from before the current prompt.
    const replies = answers(c), user = users(c).at(-1);
    let root = el.parentElement;
    for (let depth = 1; root && depth < 4; depth++, root = root.parentElement) {
      if (replies.some(other => other !== el && root.contains(other)) ||
          c.answer.some(s => root.querySelectorAll(s).length > 1)) break;
      if (c.complete.some(s => all(root,s).some(n => visible(n) && followsUser(n,user)))) return true;
    }
    return false;
  };
  // Only a bounded structural trace, never HTML, page text, identifiers, form values or links.
  // Keep nesting even if all vendor selectors missed. Unknown elements collapse to "other".
  function structure() {
    const tags = /^(main|section|article|div|p|ol|ul|li|pre|code|table|tr|td|th|textarea|rich-textarea|user-query|model-response|message-content|response-container)$/;
    const roles = /^(main|log|article|list|listitem|textbox|status|user|assistant|model)$/;
    const root = document.querySelector('main,[role="main"],[role="log"]') || document;
    const nodes = all(root,'article,[role],[data-role],[data-message-author-role],user-query,model-response,p,pre,table,textarea,[contenteditable="true"]');
    return nodes.slice(-48).map(el => {
      const path = [];
      for (let depth=0; el && depth<5; depth++,el=el.parentElement) {
        const role = el.getAttribute('role') || el.getAttribute('data-role') || el.getAttribute('data-message-author-role');
        path.push((tags.test(el.localName) ? el.localName : 'other') + (roles.test(role) ? '/' + role : ''));
        if (el === root) break;
      }
      return path.reverse().join('>');
    });
  }
  emit = function (job, status, text, error, more) {
    const recovery = status === 'attention' && !more?.code && !/登录|验证|额度|切换|混入|文档卡片/.test(error || '');
    if (recovery) {
      const { last,reply } = adapt(job);
      job.layout.structure = structure();
      const owned = !!last && ownsUser(job,users(job.config));
      if (owned) (reply || last).scrollIntoView?.({block:'center'});
      more = {...more, allowSelection:!!owned};
      if (!owned) error = '未找到可核对的本轮提问，请打开原网页核对对话后重新提取。不会重发。';
    }
    native.emit(job,status,text,error,{...more,recovery,layout:job.layout});
  };

  // For a user-requested preview only. No site button clicks, clipboard reads or
  // synthetic "done" events. A preview has no effect until the user adopts it.
  globalThis.__hubLiteShim.previewReply = message => {
    const base = globalThis.YuanzhuoAdapters[message.provider];
    if (!roles.has(base) || !message.url || cleanUrl() !== message.url ||
        !base.conversation.test(location.pathname)) return {reason:'page'};
    if (loginRequired(base) || pageBlocker(base,{after:true}) ||
        (base.blocked && find(base.blocked))) return {reason:'blocked'};
    const probe = {...message,config:base}, {last,reply} = adapt(probe);
    const c = probe.config, before = message.baseline;
    if (!last || !reply || !before || !allowed(reply) || reply.closest(userRoles) ||
        last.closest(botRoles) || reply.querySelector(userRoles)) return {reason:'missing'};
    if (stopControl(c) || find(c.busy) || probe.layout.busy ||
        reply.querySelector('[data-assistant-placeholder-slot]') ||
        c.pending?.some(s => find([s],reply))) return {reason:'busy'};
    const key = userKey(last,c);
    if ((key && before.userKey === key) || (!key && c.sampleUsers.length <= before.userCount) ||
        (message.anchor && !ownsUser(probe,c.sampleUsers)) ||
        (!message.anchor && c.sampleUsers.length !== before.userCount+1)) return {reason:'changed'};
    const blocked = outside + ',' + reasoning + ',button,[role="button"],textarea,input,select,script,style,svg,[role="toolbar"],[role="status"],[role="alert"],[role="textbox"]';
    const sel = getSelection(), range = sel?.rangeCount===1 && sel.getRangeAt(0);
    const inside = n => reply.contains(n) && !(n.nodeType===1 ? n : n.parentElement)?.closest(blocked);
    const selection = range && inside(range.startContainer) && inside(range.endContainer) &&
      !range.cloneContents().querySelector(blocked) && sel.toString().trim();
    const action = all(reply, 'button[data-clipboard-text],[role="button"][data-clipboard-text]').find(el =>
      !el.closest('pre,code,'+reasoning) && /^(?:复制(?:回答|全文|回复|内容)?|copy(?: response| answer| text)?)$/i.test(label(el) || el.textContent.trim()));
    const clean = visibleClone(reply);
    clean.querySelectorAll([blocked,c.exclude,'.sr-only,.visually-hidden,.message-actions,message-actions'].filter(Boolean).join(',')).forEach(el=>el.remove());
    clean.querySelectorAll('br,p,li,div,tr,pre,h1,h2,h3,h4').forEach(el=>el.append('\n'));
    const raw = clean.textContent.replace(/\n{3,}/g,'\n\n').trim();
    const copy = action?.getAttribute('data-clipboard-text')?.trim();
    const match = copy && raw && fullKey(copy) === fullKey(raw);
    const text = selection || (match ? copy : raw);
    if (!text || text.length > 200000) return {reason:'missing'};
    const question = wholePrompt(last,c);
    if (question.length > 200000) return {reason:'changed'};
    return {text, source: selection ? 'selection' : match ? 'copy' : 'page', question,
      mismatch:!message.prompt || fullKey(question) !== fullKey(message.prompt)};
  };
  reread = function (message) {
    const base = globalThis.YuanzhuoAdapters[message.provider];
    if (!base || !roles.has(base)) return native.reread(message);
    // Set the text anchor before lite's initial ownership check, not just on the next observer tick.
    const probe = { ...message, config:base };
    const { last,reply } = adapt(probe);
    if (message.copyAnswer) {
      if (loginRequired(base) || pageBlocker(base,{after:true}) || (base.blocked && find(base.blocked)))
        throw new Error('请先在原网页完成登录或验证。');
      if (!message.url || new URL(message.url).origin !== location.origin ||
          (base.conversation.test(new URL(message.url).pathname) && cleanUrl() !== message.url))
        throw new Error('已切换对话，请先回到本轮原网页。');
      const selection = getSelection(), range = selection?.rangeCount === 1 && selection.getRangeAt(0);
      const selected = selection?.toString().trim();
      const blocked = outside + ',input,textarea,script,[role="textbox"],[role="alert"],[role="status"],' + reasoning;
      const endpoint = node => node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
      const belongs = node => {
        const el = endpoint(node);
        if (!el || el.closest(blocked)) return false;
        if (reply) return reply.contains(el);
        const root = last?.closest('main,[role="main"],[role="log"]');
        return root?.contains(el) && followsUser(el,last) && !el.closest(userRoles);
      };
      if (!range || !selected || selected.length > 200000 || !last || !ownsUser(probe,users(probe.config)) ||
          !belongs(range.startContainer) || !belongs(range.endContainer) ||
          range.cloneContents().querySelector(blocked)) {
        throw new Error('无法核对选区。请在本轮原网页只选中回答正文，再点「复制回答进圆桌」。');
      }
      return { copied:selected, layout:probe.layout };
    }
    base.hubPrompt = message.prompt;
    try { return native.reread({...message,hubRetry:true}); }
    finally { delete base.hubPrompt; }
  };
})();
