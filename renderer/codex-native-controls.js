'use strict';

const { BACKEND } = require('../core/codex-native-runtime.js');
const { isNativeNoticeDismissed, dismissNativeNotice } = require('./native-notice-dismissal');
const { queuedPromptSummary, splitPeerMessage } = require('./queued-prompt-summary');

// Each form is bound to one server request and transport epoch. A state repaint
// never replaces typed answers, and a second click cannot reply twice.
function createCodexNativeControls({ sessionId, invoke, document: doc = document, openExternal, openBackstage, restoreDraft }) {
  const element = doc.createElement('section');
  element.className = 'codex-native-controls';
  element.hidden = true;
  element.setAttribute('aria-label', '原生会话操作');
  let signature = '';
  const forms = new Map();
  const queueForms = new Map();
  // CodeAgent-Lite 的计时文字（「已 N 秒」）：有计时行时每秒只改这几个文字节点，不重画整块。
  let liteTicker = null;
  const liteClocks = () => (element.querySelectorAll ? [...element.querySelectorAll('[data-lite-since]')] : []);
  const tickLiteClocks = () => {
    const clocks = liteClocks();
    // 节点已离开文档（会话关闭、栏被拆）或没有计时行：停表，不空转。
    if (!clocks.length || element.isConnected === false) { clearInterval(liteTicker); liteTicker = null; return; }
    for (const clock of clocks) {
      const seconds = Math.max(0, Math.round((Date.now() - Number(clock.dataset.liteSince)) / 1000));
      clock.textContent = require('../core/i18n').t(clock.dataset.liteFormat || '已 {0} 秒', seconds);
    }
  };
  const liteClock = (since, format) => {
    const clock = node('span', '', 'lite-clock');
    clock.dataset.i18nSkip = ''; // 每秒自己按当前语言取词
    clock.dataset.liteSince = String(since || Date.now());
    if (format) clock.dataset.liteFormat = format;
    return clock;
  };
  const liteOn = (session, key) => session?.codeagentRunMode === 'serve' && session?.nativeRuntime?.liteParity?.[key] !== false;
  const node = (tag, text, className) => {
    const el = doc.createElement(tag);
    if (text != null) el.textContent = text;
    if (className) el.className = className;
    return el;
  };
  // 2026-11-20：授权请求先说人话（命令、文件、权限），原始数据折叠备查。
  const humanRows = value => require('../core/human-readable').humanFields(value, { max: 6 }).map(([label, text]) => {
    const line = node('p'), val = node('b', text); val.dataset.i18nSkip = ''; // 字段值是请求原文，英文模式不翻
    line.append(node('span', label + '：', 'codex-native-field'), val); return line;
  });
  const rawFold = (title, value) => { const fold = node('details'); fold.append(node('summary', title), node('pre', JSON.stringify(value, null, 2))); return fold; };
  const action = async (payload, form, error) => {
    const buttons = [...form.querySelectorAll('button,select')];
    buttons.forEach(b => { b.disabled = true; });
    error.textContent = '';
    try {
      const result = await invoke('codex:native-action', { sessionId, ...payload });
      if (!result || !result.ok) throw new Error(result && result.message || '原生会话未确认操作');
      if (payload.action === 'reply') error.textContent = '回答已送达，等待原生会话确认';
      else buttons.forEach(b => { b.disabled = false; });
    } catch (err) {
      error.textContent = err.message;
      buttons.forEach(b => { b.disabled = false; });
    }
  };
  // CodeAgent-Lite 的工具授权（2026-11-24 一键反馈 v5.6.99：深色大框太显眼）：一行小字 + 几个小按钮，详情放悬停提示。
  // 结构化 CodeAgent 会话的工具授权（共享服务 permission.asked，适配器映射成 session/request_permission）同样用这一行小字。
  const quietPermission = (session, request) => (session?.codeagentRunMode === 'serve'
      || (session?.channelPrimary === 'structured' && /^codeagent/.test(String(session?.kind || ''))))
    && request.method === 'session/request_permission'
    && !request.params?.toolCall?._meta?.qwenInteractionKind && (request.params?.options || []).length > 0;
  function renderQuietPermission(request, epoch) {
    const form = node('form', null, 'codex-native-request native-quiet-request');
    form.dataset.requestId = String(request.id);
    form.dataset.epoch = String(epoch);
    const p = request.params || {};
    const title = String(p.toolCall?.title || '工具');
    const [tool, ...rest] = title.split(' · ');
    const text = node('span', rest.length ? `允许 ${tool}：${rest.join(' · ')}？` : `允许 ${tool}？`, 'native-quiet-question');
    text.title = p.toolCall?.rawInput ? JSON.stringify(p.toolCall.rawInput, null, 2) : title;
    const error = node('span', '', 'codex-native-error');
    error.setAttribute('role', 'status');
    form.append(text);
    for (const option of p.options) {
      const b = node('button', option.kind === 'allow_once' ? '允许' : option.name || option.optionId, 'native-quiet-option');
      b.type = 'button'; b.dataset.kind = option.kind || '';
      b.addEventListener('click', () => action({ action:'reply', requestId:request.id, epoch, result:{outcome:{outcome:'selected',optionId:option.optionId}} }, form, error));
      form.append(b);
    }
    form.append(error);
    return form;
  }
  function renderRequest(request, epoch, session) {
    if (quietPermission(session, request)) return renderQuietPermission(request, epoch);
    const form = node('form', null, 'codex-native-request');
    form.dataset.requestId = String(request.id);
    form.dataset.epoch = String(epoch);
    const p = request.params || {};
    const error = node('div', '', 'codex-native-error');
    error.setAttribute('role', 'status');
    const controls = node('div', null, 'codex-native-actions');
    const reply = result => action({ action:'reply', requestId:request.id, epoch, result }, form, error);
    const button = (label, run) => {
      const b = node('button', label);
      b.type = 'button';
      b.addEventListener('click', run);
      controls.append(b);
    };
    if (request.method === 'session/request_permission' && p.toolCall?._meta?.qwenInteractionKind==='user_question') {
      form.append(node('strong',p.toolCall._meta.questionTitle || '千问需要你的回答'));
      const fields=[];
      for(const [index,q] of (p.toolCall._meta.qwenQuestions || []).entries()) {
        const label=node('label',q.question || q.header);const input=node('textarea');
        input.required=true;input.setAttribute('aria-label',q.question || q.header);label.append(input);form.append(label);
        for(const option of q.options || []) {const choose=node('button',option.label);choose.type='button';choose.title=option.description || '';
          choose.addEventListener('click',()=>{input.value=q.multiSelect && input.value ? input.value+', '+option.label:option.label;input.focus();});form.append(choose);}
        fields.push([String(index),input]);
      }
      form.addEventListener('submit',event=>{event.preventDefault();if(!form.reportValidity())return;
        const option=p.options.find(o=>o.kind==='allow_once');if(!option){error.textContent='原生提问缺少提交选项';return;}
        reply({outcome:{outcome:'selected',optionId:option.optionId},answers:Object.fromEntries(fields.map(([key,input])=>[key,input.value]))});
      });
      const submit=node('button','提交回答');submit.type='submit';controls.append(submit);button('取消',()=>reply({outcome:{outcome:'cancelled'}}));
    } else if (request.method === 'session/request_permission') {
      form.append(node('strong','原生 Harness 请求授权'),node('p',p.toolCall?.title || p.reason || ''));
      if (p.toolCall?.rawInput) form.append(...humanRows(p.toolCall.rawInput), rawFold('查看原始请求', p.toolCall.rawInput));
      for (const option of p.options || []) button(option.name || option.optionId,
        () => reply({outcome:{outcome:'selected',optionId:option.optionId}}));
      button('取消', () => reply({outcome:{outcome:'cancelled'}}));
    } else if (request.method === 'elicitation/create') {
      form.append(node('strong','需要你的回答'),node('p',p.message || ''));
      const schema = p.requestedSchema || {};
      const fields = [];
      for (const [name, spec] of Object.entries(schema.properties || {})) {
        const label = node('label',spec.title || name);
        if (spec.description) label.append(node('p',spec.description));
        const choices = spec.oneOf || spec.enum?.map((v,i)=>({const:v,title:spec.enumNames?.[i] || String(v)}))
          || spec.items?.anyOf || spec.items?.enum?.map(v=>({const:v,title:String(v)}));
        let input;
        if (choices) {
          input = node('select'); input.multiple = spec.type === 'array';
          if (!input.multiple) { const blank=node('option','请选择'); blank.value=''; input.append(blank); }
          for (const choice of choices) { const option=node('option',choice.title || String(choice.const)); option.value=JSON.stringify(choice.const); input.append(option); }
        } else {
          input = node(spec.type === 'string' ? 'textarea' : 'input');
          if (spec.type === 'boolean') input.type='checkbox';
          if (['number','integer'].includes(spec.type)) {input.type='number';input.step=spec.type==='integer'?'1':'any';}
        }
        input.name=name; input.setAttribute('aria-label',spec.title || name);
        input.required=(schema.required || []).includes(name) && spec.type!=='boolean';
        label.append(input); form.append(label); fields.push({name,spec,input,choices});
      }
      form.addEventListener('submit',event=>{
        event.preventDefault(); if(!form.reportValidity())return;
        try {
          const content={};
          for(const {name,spec,input,choices} of fields) {
            if(spec.type==='boolean') content[name]=input.checked;
            else if(choices && spec.type==='array')content[name]=[...input.selectedOptions].map(o=>JSON.parse(o.value));
            else if(input.value!=='')content[name]=choices?JSON.parse(input.value):['integer','number'].includes(spec.type)?Number(input.value):input.value;
          }
          const result=require('../core/acp-elicitation').validateElicitation({action:'accept',content},schema);
          reply(result);
        }catch(err){error.textContent=err.message;}
      });
      const submit=node('button','提交回答'); submit.type='submit';controls.append(submit);
      button('跳过',()=>reply({action:'decline'}));button('取消',()=>reply({action:'cancel'}));
    } else if (request.method === 'item/tool/requestUserInput') {
      form.append(node('strong', p.isBlocking === false ? 'Codex 有一个问题，可在执行期间回答' : 'Codex 需要你的回答'));
      const fields = [];
      for (const q of p.questions || []) {
        const label = node('label', q.question || q.header || q.id);
        const input = node(q.isSecret ? 'input' : 'textarea');
        if (q.isSecret) input.type = 'password';
        input.name = q.id;
        input.setAttribute('aria-label', q.question || q.id);
        input.required = true;
        input.rows = 2;
        label.append(input);
        form.append(label);
        for (const option of q.options || []) {
          const choose = node('button', option.label);
          choose.type = 'button';
          choose.title = option.description || '';
          choose.addEventListener('click', () => { input.value = option.label; input.focus(); });
          form.append(choose);
        }
        fields.push([q.id,input]);
      }
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (!form.reportValidity()) return;
        reply({ answers:Object.fromEntries(fields.map(([id,input])=>[id,{answers:[input.value]}])) });
      });
      const send = node('button','提交回答');
      send.type = 'submit';
      controls.append(send);
    } else if (request.method === 'mcpServer/elicitation/request') {
      form.append(node('strong', 'MCP 需要确认'), node('p', p.message || ''));
      if (p.url && /^https?:\/\//i.test(p.url)) {
        button('打开验证页面', () => openExternal && openExternal(p.url));
      }
      let input;
      if (p.requestedSchema) {
        const details = node('details');
        details.append(node('summary','查看所需字段'),node('pre',JSON.stringify(p.requestedSchema,null,2)));
        input = node('textarea');
        input.setAttribute('aria-label','MCP 回答 JSON');
        input.placeholder = '按所需字段填写 JSON 对象';
        input.rows = 4;
        form.append(details,input);
      }
      button('确认', () => {
        let content = null;
        try {
          if (input) {
            content = JSON.parse(input.value);
            if (!content || Array.isArray(content) || typeof content !== 'object') throw new Error('请填写 JSON 对象');
          }
          reply({action:'accept',content});
        } catch(err) { error.textContent = err.message; }
      });
      button('拒绝', () => reply({action:'decline',content:null}));
      button('取消', () => reply({action:'cancel',content:null}));
    } else {
      form.append(node('strong', 'Codex 请求授权'));
      form.append(node('p', p.reason || '请查看具体操作后决定'));
      const operation = p.operation || {};
      const command = p.command || operation.command;
      if (command) form.append(node('pre', Array.isArray(command) ? command.join(' ') : command));
      if (p.cwd || operation.cwd) form.append(node('p', `工作目录：${p.cwd || operation.cwd}`));
      for (const change of operation.changes || []) {
        form.append(node('strong', change.path), node('pre', change.diff || '文件内容未随请求提供'));
      }
      if (request.method === 'item/permissions/requestApproval') {
        form.append(...humanRows(p.permissions || {}));
        form.append(node('p', '授权仅用于当前轮次。'));
      }
      const details = node('details');
      details.append(node('summary','查看完整请求'),node('pre',JSON.stringify(p,null,2)));
      form.append(details);
      button('允许本次', () => reply({decision:'accept'}));
      button('拒绝', () => reply({decision:'decline'}));
    }
    form.append(controls,error);
    return form;
  }
  // 待发送消息（2026-12-07）：排队的话不用拍板，不再画成审批用的大浮卡。
  // 每条一行贴在输入框上沿：状态 + 谁发的 + 第一句话；点这一行看全文；× 撤回（Lite 下自己打的话回到输入框）或移除；
  // 只有「已暂停」（重启恢复、上一条出错）才出现「确认发送」。写给 AI 的会话互发说明不显示。
  const toggleClass = (el, name, on) => {
    const names = String(el.className || '').split(/\s+/).filter(n => n && n !== name);
    if (on) names.push(name);
    el.className = names.join(' ');
  };
  function renderQueued(entry, runtime, { queueOrder, order }) {
    const held=entry.status==='held';
    const info=queuedPromptSummary(entry.preview || '');
    // 撤回放回输入框只给 Lite 会话里自己打的话（其他会话照旧移除）。
    const withdraw=queueOrder && info.kind==='own' && typeof restoreDraft==='function';
    const row=node('div',null,'acp-queued-prompt'+(held?' is-held':''));
    row.dataset.submissionId=entry.id;row.dataset.kind=info.kind;
    const stateText=held?'已暂停':queueOrder?`排队中 · 第 ${order} 条`:'待发送';
    const tag=node('span',null,'acp-queued-tag'),tagText=node('span',stateText);tag.append(tagText);
    tag.title=held?`已暂停：${entry.reason || '等你确认后发送'}`:'AI 正在回答上一条，这一轮结束后自动发出';
    const main=node('button',null,'acp-queued-main');main.type='button';main.title='点开看全文';main.setAttribute('aria-expanded','false');
    // 发送方和正文是用户原话，英文模式不翻；为空时的占位是界面文字，照常翻。
    const from=node('span',info.from || (info.kind==='peer' ? '未命名会话' : ''),'acp-queued-from');
    if(info.from)from.dataset.i18nSkip='';
    if(info.from || info.kind==='peer')main.append(from);
    const preview=node('span',info.summary || '（空消息）','acp-queued-preview');
    if(info.summary)preview.dataset.i18nSkip='';
    main.append(preview,node('span',null,'acp-queued-chevron'));
    const actions=node('span',null,'acp-queued-actions');
    if(held && entry.reason && entry.reason!==entry.preview)actions.append(node('span',`原因：${entry.reason}`,'acp-queued-reason'));
    const full=node('div',null,'acp-queued-full');full.hidden=true;
    const error=node('div','','codex-native-error acp-queued-error');
    let loaded=false;
    main.addEventListener('click',async()=>{
      const open=full.hidden;
      full.hidden=!open;toggleClass(row,'is-open',open);main.setAttribute('aria-expanded',String(open));
      error.textContent='';
      if(!open || loaded)return;
      loaded=true;full.textContent='正在读取全文…';
      try{
        const text=String((await invoke('acp:queue',{sessionId,id:entry.id,epoch:runtime.epoch,action:'read'}))?.text ?? '');
        const peer=splitPeerMessage(text);
        full.textContent='';
        if(peer)full.append(node('p','已省略开头写给 AI 的回复说明','acp-queued-note'));
        const body=node('pre',peer?peer.body:text);body.dataset.i18nSkip='';full.append(body);
      }catch(err){loaded=false;full.textContent='';full.hidden=true;toggleClass(row,'is-open',false);main.setAttribute('aria-expanded','false');error.textContent=`读取全文失败：${err.message}`;}
    });
    // 绝不「没有响应」：点下去这一行立刻写明在做什么，失败恢复原样并给出原因。
    const run=async (busyText,work,button)=>{
      const buttons=[...row.querySelectorAll('button')].filter(b=>b!==main),wasDisabled=buttons.map(b=>b.disabled),label=button?.textContent;
      buttons.forEach(b=>{b.disabled=true;});error.textContent='';toggleClass(row,'is-busy',true);tagText.textContent=busyText;
      if(button)button.textContent=busyText;
      try{await work();}
      catch(err){error.textContent=err.message;toggleClass(row,'is-busy',false);tagText.textContent=stateText;if(button)button.textContent=label;buttons.forEach((b,i)=>{b.disabled=wasDisabled[i];});}
    };
    const queueAction=action=>invoke('acp:queue',{sessionId,id:entry.id,epoch:runtime.epoch,action});
    if(held) {
      const resume=node('button','确认发送','acp-queued-resume');resume.type='button';resume.dataset.queueAction='resume';
      resume.disabled=runtime.connection!=='connected' || runtime.submission?.status==='unknown';
      resume.addEventListener('click',()=>run('发送中…',()=>queueAction('resume'),resume));
      actions.append(resume);
    }
    const remove=node('button','×','acp-queued-x');remove.type='button';remove.dataset.queueAction='remove';
    remove.title=withdraw?'撤回到输入框（不发送）':'移除，这条不再发送';remove.setAttribute('aria-label',remove.title);
    remove.addEventListener('click',()=>run(withdraw?'正在撤回…':'移除中…',async()=>{
      if(!withdraw)return queueAction('remove');
      // 先取全文再移出队列，成功后放回输入框；任何一步失败都不丢原文。
      const result=await invoke('acp:queue',{sessionId,id:entry.id,epoch:runtime.epoch,action:'read',withAttachments:true});
      await queueAction('remove');
      // 文字里没带上的图片路径补在后面（加引号，发送时按图片附件识别），图片随原文一起回到输入框。
      const body=String(result?.text || entry.preview || '');
      const extra=(result?.attachmentPaths || []).filter(file=>!body.includes(file)).map(file=>`"${file}"`);
      restoreDraft([body,...extra].filter(Boolean).join('\n'));
    }));
    actions.append(remove);
    row.append(tag,main,actions,full,error);
    return row;
  }
  function update(session) {
    if (!session || ![BACKEND,'acp'].includes(session.runtimeBackend)) {
      element.hidden = true;
      return;
    }
    const runtime = session.nativeRuntime;
    const cancelling = runtime?.cancellation?.status === 'pending';
    const requests = runtime && runtime.connection === 'connected' && !cancelling ? runtime.requests || [] : [];
    const choices = session.nativeThreadChoices || [];
    const next = JSON.stringify([
      session.codeagentRunMode,
      runtime && runtime.epoch,
      runtime?.turnId,
      requests,
      choices,
      session.acpConfigOptions,
      session.nativeActionError,
      runtime?.configurationError,
      runtime?.submission?.status,
      (Array.isArray(runtime?.submission?.priorUnknown) ? runtime.submission.priorUnknown : [runtime?.submission?.priorUnknown]).map(item => item?.id),
      runtime?.state,
      runtime?.connection,
      runtime?.collaborationMode,
      runtime?.cancellation,
      runtime?.emptyRecovery,
      runtime?.queued,
      runtime?.liteWatch,
      runtime?.liteSubtasks,
      runtime?.liteParity,
    ]);
    if (signature === next) return;
    signature = next;
    // Reuse the actual form nodes. Resolving another request must preserve
    // focus, secret answers, draft text and a reply already in flight.
    const keep = new Set(requests.map(r => JSON.stringify([runtime.epoch,r.id])));
    for (const key of forms.keys()) if (!keep.has(key)) forms.delete(key);
    const children = [];
    // 结果不明的消息：之后已有新消息发出的旧消息记在 priorUnknown（列表，旧版是单个对象），加上当前提交本身不明的那条。
    // 每条各给一个标记和「已核对」按钮，按 ID 只收起自己那条。
    const priorList = (Array.isArray(runtime?.submission?.priorUnknown) ? runtime.submission.priorUnknown : [runtime?.submission?.priorUnknown]).filter(item => item && item.id);
    const unknownList = [...priorList, ...(runtime?.submission?.status === 'unknown' ? [runtime.submission] : [])];
    if (session.codeagentRunMode === 'serve' && openBackstage) unknownList.forEach((unknownSubmission, unknownIndex) => {
      const prior = unknownSubmission !== runtime.submission;
      const lastUnknown = unknownIndex === unknownList.length - 1;
      const row = node('div', null, 'codex-native-request');
      const error = node('div', '', 'codex-native-error');
      const view = node('button', '在后台终端查看'); view.type = 'button';
      view.addEventListener('click', async () => {
        try { await openBackstage(); } catch (err) { error.textContent = err.message; }
      });
      row.append(node('p', unknownSubmission.error), view);
      // 连接已恢复（例如后台服务退出后重新接上）：核对过后台终端里的结果，就能接着发下一句；不替用户重发上一轮。
      // 旧消息（prior）的「已核对」只收起它自己的标记，新一轮执行中也可以点。
      if (runtime.connection === 'connected' && (prior || !['running', 'waiting'].includes(runtime.state))) {
        // 一键「继续发送」：被暂停的排队消息随「已核对」一起按原顺序发出（主进程 continueQueue 开关）。
        const heldCount = lastUnknown && unknownList.length === 1 && liteOn(session, 'continueQueue') ? (runtime.queued || []).filter(entry => entry.status === 'held').length : 0;
        const review = node('button', heldCount ? `已核对，继续发送（${heldCount} 条）` : '已核对，继续'); review.type = 'button'; review.setAttribute('data-e2e-review-unknown', '1');
        review.addEventListener('click', () => action({ action: 'review-submission', submissionId: unknownSubmission.id, epoch: runtime.epoch }, row, error));
        row.append(review);
      }
      row.append(error);
      children.push(row);
    });
    const queued=runtime?.queued || [];
    const queueKeys=new Set();
    // 排队状态可见（CodeAgent-Lite queueOrder）：写明第几条，「撤回」把原文放回输入框。
    const queueOrder=liteOn(session,'queueOrder');
    let queueIndex=0;
    for(const entry of queued) {
      const order=entry.status==='queued' ? ++queueIndex : 0;
      const key=JSON.stringify([runtime.epoch,entry.id,entry.status,entry.reason,runtime.connection,runtime.submission?.status,queueOrder?order:0]);
      queueKeys.add(key);
      if(!queueForms.has(key))queueForms.set(key,renderQueued(entry,runtime,{queueOrder,order}));
      children.push(queueForms.get(key));
    }
    for(const key of queueForms.keys())if(!queueKeys.has(key))queueForms.delete(key);
    if (runtime?.collaborationMode === 'plan') {
      const modeBox = node('div', null, 'codex-native-mode');
      modeBox.append(node('span', '计划模式 · 讨论与只读调查；后续消息沿用此模式。'));
      const error = node('div', '', 'codex-native-error');
      const reset = node('button', '切回默认模式'); reset.type = 'button';
      reset.disabled = runtime.connection !== 'connected' || !['idle', 'completed', 'failed', 'interrupted'].includes(runtime.state);
      reset.addEventListener('click', () => action({action:'collaboration-mode',mode:'default',epoch:runtime.epoch}, modeBox, error));
      modeBox.append(reset, error); children.push(modeBox);
    }
    if (cancelling && session.codeagentRunMode === 'serve') {
      const row = node('p', null, 'acp-cancelling');
      row.append(node('span', '正在停止…'), node('span', ' · '), liteClock(runtime.cancellation.requestedAt));
      children.push(row);
    } else if (cancelling) children.push(node('p','正在停止，等待原生 Harness 确认','acp-cancelling'));
    // 卡片绝不整轮沉默（CodeAgent-Lite silenceHint）：主进程只在跨门槛时给状态，计时在这里每秒走。
    const watch = session.codeagentRunMode === 'serve' && !cancelling && runtime?.liteWatch;
    if (watch) {
      const row = node('div', null, 'codex-native-request lite-watch lite-watch-' + watch.phase);
      row.setAttribute('role', 'status');
      const step = node('span', null, 'lite-watch-step');
      if (watch.step) { const value = node('b', watch.step); value.dataset.i18nSkip = ''; step.append(node('span', ' · '), node('span', '最近一步：'), value); }
      if (watch.phase === 'stuck') {
        const head = node('p');
        head.append(node('strong', '可能卡住'), node('span', ' · '), liteClock(watch.since, '{0} 秒没有任何动静'), step);
        const error = node('div', '', 'codex-native-error');
        const view = node('button', '看后台'); view.type = 'button';
        view.addEventListener('click', async () => { try { await openBackstage?.(); } catch (err) { error.textContent = err.message; } });
        const stop = node('button', '停止'); stop.type = 'button';
        stop.addEventListener('click', () => { stop.textContent = '正在停止…'; action({ action: 'interrupt' }, row, error); });
        row.append(head, view, stop, error);
      } else {
        const head = node('p');
        head.append(node('strong', '正在工作'), step, node('span', ' · '), liteClock(watch.since));
        row.append(head);
      }
      children.push(row);
    }
    // 子任务（子 Agent）进度归到这张卡：几个在跑、各自最近一步；正文不进主对话。
    const subtasks = session.codeagentRunMode === 'serve' ? runtime?.liteSubtasks : null;
    if (subtasks?.items?.length) {
      const box = node('div', null, 'codex-native-request lite-subtasks');
      box.append(node('strong', subtasks.running ? `${subtasks.running} 个子任务进行中` : '子任务已结束'));
      for (const item of subtasks.items) {
        const line = node('p', null, 'lite-subtask' + (item.done ? ' lite-subtask-done' : ''));
        const text = node('span', `${item.done ? (item.error ? '✗' : '✓') : '▶'} ${item.title}${item.step ? ' · ' + item.step : ''}${item.error ? ' · ' + item.error : ''}`);
        text.dataset.i18nSkip = '';
        line.append(text); box.append(line);
      }
      children.push(box);
    }
    if (runtime?.connection === 'unstarted') children.push(node('p','尚未开始，收到消息后启动。'));
    if (runtime?.emptyRecovery) {
      const box=node('div',null,'codex-native-request'), error=node('div','','codex-native-error');
      box.append(node('p','旧线程没有可恢复记录，且旧版本没有提交凭证。仅在确认这个席位从未执行任务时，才建立新线程；不会自动重发任务。'));
      const confirm=node('input');confirm.type='checkbox';
      const label=node('label','我确认这个席位从未执行过任务','codex-native-confirm');label.prepend(confirm);box.append(label);
      const restart=node('button','为原席位建立新线程');restart.type='button';restart.disabled=true;
      confirm.addEventListener('change',()=>{restart.disabled=!confirm.checked;});
      restart.addEventListener('click',()=>action({action:'restart-empty',...runtime.emptyRecovery,confirmed:true},box,error));
      box.append(restart,error);children.push(box);
    }
    if(runtime?.configurationError)children.push(node('p',runtime.configurationError,'codex-native-error'));
    if (session.nativeActionError && !isNativeNoticeDismissed(session, session.nativeActionError) && !((runtime?.state === 'unknown' || runtime?.connection === 'disconnected')
        && [runtime?.reason,runtime?.submission?.error].includes(session.nativeActionError))) {
      const row = node('div', null, 'native-dismissible-notice');
      const dismiss = node('button', '忽略本次', 'native-notice-dismiss'); dismiss.type = 'button';
      dismiss.title = '隐藏本次提示，保留实际状态；不会重发消息';
      dismiss.addEventListener('click', () => {
        dismissNativeNotice(session, session.nativeActionError);
        signature = ''; update(session);
      });
      row.append(node('p', session.nativeActionError, 'codex-native-error'), dismiss);
      children.push(row);
    }
    if (choices.length) {
      children.push(node('strong','选择要恢复的 Codex 会话'));
      const list = node('div',null,'codex-native-thread-list');
      const error = node('div','','codex-native-error');
      for (const thread of choices) {
        const b = node('button',(thread.name || thread.preview || thread.id) + ' · ' + (thread.cwd || ''));
        b.type = 'button';
        b.dataset.threadId = thread.id;
        b.addEventListener('click',()=>action({action:'choose-thread',threadId:thread.id},list,error));
        list.append(b);
      }
      children.push(list,error);
    }
    for (const request of requests) {
      const key = JSON.stringify([runtime.epoch,request.id]);
      if (!forms.has(key)) forms.set(key,renderRequest(request,runtime.epoch,session));
      children.push(forms.get(key));
    }
    const focused = doc.activeElement;
    // insertBefore keeps existing nodes attached, unlike replaceChildren.
    children.forEach((child,index) => {
      if (element.children[index] !== child) element.insertBefore(child,element.children[index] || null);
    });
    while (element.children.length > children.length) element.lastElementChild.remove();
    if (focused && element.contains(focused) && doc.activeElement !== focused) focused.focus();
    element.hidden = element.childElementCount === 0;
    if (liteClocks().length) { tickLiteClocks(); if (!liteTicker) liteTicker = setInterval(tickLiteClocks, 1000); }
    else if (liteTicker) { clearInterval(liteTicker); liteTicker = null; }
    element.classList?.toggle('native-controls-quiet', element.childElementCount > 0 && [...element.children].every(child => child.classList?.contains('native-quiet-request')));
    // 只有待发送消息时外框不画卡片（每条细条自带底色和细边框）。
    toggleClass(element, 'is-queue-only', children.length > 0 && children.every(child => String(child.className || '').split(/\s+/).includes('acp-queued-prompt')));
  }
  function dispose() { clearInterval(liteTicker); liteTicker = null; }
  return { element, update, dispose };
}
module.exports = { createCodexNativeControls };
