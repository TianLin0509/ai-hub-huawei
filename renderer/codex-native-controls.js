'use strict';

const { BACKEND } = require('../core/codex-native-runtime.js');
const { isNativeNoticeDismissed, dismissNativeNotice } = require('./native-notice-dismissal');
const { queuedPromptSummary, splitPeerMessage } = require('./queued-prompt-summary');
const { createNativeStrip, toggleClass, bindEscapeClose, createFoldButton, createFoldedStrip } = require('./native-strip');
const { noticeKind } = require('../core/native-action-notice');
const { clipTip } = require('./hub-tooltip.js');
const { NO_REPLY, INTERRUPTED, warningText, isTurnNotice } = require('../core/session-warning');
// Preserve only live question drafts when switching sessions. Never persist answers.
const questionDrafts = new Map();
function pruneQuestionDrafts(sessionId, runtime) {
  for (const key of questionDrafts.keys()) {
    const [owner, epoch, id]=JSON.parse(key);
    if (owner===sessionId && (epoch!==runtime?.epoch || !runtime?.requests?.some(r=>r.id===id)))
      questionDrafts.delete(key);
  }
}
const NEVER_KEY = 'hub.nativeNotice.never';

// Each form is bound to one server request and transport epoch. A state repaint
// never replaces typed answers, and a second click cannot reply twice.
function createCodexNativeControls({ sessionId, invoke, document: doc = document, openExternal, openBackstage, restoreDraft, queueBubble, queueVisible, reviewToggle, stallAction }) {
  const element = doc.createElement('section');
  element.className = 'codex-native-controls';
  element.hidden = true;
  element.setAttribute('aria-label', '会话操作');
  bindEscapeClose(element);
  let signature = '';
  const forms = new Map();
  const queueForms = new Map();
  // 用户收起的决策卡（ESC 或「收起」）：按请求记，卡片节点仍留在 forms 里，展开后原样回来。
  const folded = new Set();
  const foldedStrips = new Map();
  // ×：只在本窗口里收起这一条（不改实际状态、不重发）；「不再提示」记在本机，同一句以后不再出现。
  const closedKeys = new Set();
  const readNever = () => { try { return new Set(JSON.parse(globalThis.localStorage?.getItem(NEVER_KEY) || '[]')); } catch { return new Set(); } };
  const addNever = key => { const set = readNever(); set.add(key); try { globalThis.localStorage?.setItem(NEVER_KEY, JSON.stringify([...set].slice(-200))); } catch {} };
  const isClosed = key => closedKeys.has(key) || readNever().has(key);
  let lastSession = null;
  const repaint = () => { signature = ''; if (lastSession) update(lastSession); };
  const strip = options => createNativeStrip({ document: doc, ...options });
  // CodeAgent-Lite 的计时文字（「已 N 秒」）：有计时行时每秒只改这几个文字节点，不重画整块。
  let liteTicker = null;
  const liteClocks = () => (element.querySelectorAll ? [...element.querySelectorAll('[data-lite-since]')] : []);
  // 时长写成「45 秒 / 2 分 45 秒 / 1 小时 5 分」，按当前语言取词（2026-12-07：以前一律写秒数，「165 秒」不直观）。
  const liteSpan = seconds => {
    const t = require('../core/i18n').t;
    if (seconds < 60) return t('{0} 秒', seconds);
    const minutes = Math.floor(seconds / 60), rest = seconds % 60;
    if (minutes < 60) return rest ? t('{0} 分 {1} 秒', minutes, rest) : t('{0} 分钟', minutes);
    return t('{0} 小时 {1} 分', Math.floor(minutes / 60), minutes % 60);
  };
  const tickLiteClocks = () => {
    const clocks = liteClocks();
    // 节点已离开文档（会话关闭、栏被拆）或没有计时行：停表，不空转。
    if (!clocks.length || element.isConnected === false) { clearInterval(liteTicker); liteTicker = null; return; }
    for (const clock of clocks) {
      const seconds = Math.max(0, Math.round((Date.now() - Number(clock.dataset.liteSince)) / 1000));
      const value = clock.dataset.liteSpan ? liteSpan(seconds) : seconds;
      clock.textContent = require('../core/i18n').t(clock.dataset.liteFormat || '已 {0} 秒', value);
    }
  };
  const liteClock = (since, format, { span = false } = {}) => {
    const clock = node('span', '', 'lite-clock');
    clock.dataset.i18nSkip = ''; // 每秒自己按当前语言取词
    clock.dataset.liteSince = String(since || Date.now());
    if (format) clock.dataset.liteFormat = format;
    if (span) clock.dataset.liteSpan = '1';
    return clock;
  };
  const liteOn = (session, key) => session?.codeagentRunMode === 'serve' && session?.nativeRuntime?.liteParity?.[key] !== false;
  const node = (tag, text, className) => {
    const el = doc.createElement(tag);
    if (text != null) el.textContent = text;
    if (className) el.className = className;
    return el;
  };
  const closeControls = key => {
    const row = node('span', null, 'native-notice-close');
    const x = node('button', '×', 'native-notice-x'); x.type = 'button'; x.title = '关闭'; x.setAttribute('aria-label', '关闭');
    x.addEventListener('click', () => { closedKeys.add(key); repaint(); });
    row.append(x);
    return row;
  };
  // 2026-11-20：授权请求先说人话（命令、文件、权限），原始数据折叠备查。
  const humanRows = value => require('../core/human-readable').humanFields(value, { max: 6 }).map(([label, text]) => {
    const line = node('p'), val = node('b', text); val.dataset.i18nSkip = ''; // 字段值是请求原文，英文模式不翻
    line.append(node('span', label + '：', 'codex-native-field'), val); return line;
  });
  const rawFold = (title, value) => { const fold = node('details', null, 'native-raw'); fold.append(node('summary', title), node('pre', JSON.stringify(value, null, 2))); return fold; };
  const action = async (payload, form, error) => {
    // 「收起」只是看的动作：提交中、等确认时也能收起。
    const buttons = [...form.querySelectorAll('button,select')].filter(b => !/\bnative-(?:card|strip)-fold\b/.test(String(b.className || '')));
    buttons.forEach(b => { b.disabled = true; });
    error.textContent = '';
    try {
      const result = await invoke('codex:native-action', { sessionId, ...payload });
      if (!result || !result.ok) throw new Error(result && result.message || '操作还未确认，请查看会话记录');
      if (payload.action === 'reply') error.textContent = '回答已送达，等待确认';
      else buttons.forEach(b => { b.disabled = false; });
    } catch (err) {
      error.textContent = warningText(err.message);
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
    // 2026-12-07：外观对齐一行细条（同高度、同字号、主按钮分档），行为不变。
    const form = node('form', null, 'native-strip is-warn native-quiet-request');
    form.dataset.requestId = String(request.id);
    form.dataset.epoch = String(epoch);
    const p = request.params || {};
    const title = String(p.toolCall?.title || '工具');
    const [tool, ...rest] = title.split(' · ');
    const tag = node('span', null, 'native-strip-tag'); tag.append(node('span', '要你确认'));
    const main = node('span', null, 'native-strip-main');
    const text = node('span', rest.length ? `允许 ${tool}：${rest.join(' · ')}？` : `允许 ${tool}？`, 'native-strip-text native-quiet-question');
    // 悬停提示只放命令首行或截断的参数（约 200 字），不塞整段 JSON / heredoc。
    const raw = p.toolCall?.rawInput;
    const cmd = raw && (Array.isArray(raw.command) ? raw.command.join(' ') : raw.command);
    text.title = clipTip(typeof cmd === 'string' && cmd.trim() ? cmd.trim().split(/\r?\n/)[0] : raw ? JSON.stringify(raw) : title);
    main.append(text);
    const acts = node('span', null, 'native-strip-actions');
    const error = node('span', '', 'native-strip-error codex-native-error');
    error.setAttribute('role', 'status');
    for (const option of p.options) {
      const tone = option.kind === 'allow_once' ? ' is-primary' : /^reject/.test(String(option.kind || '')) ? ' is-quiet' : '';
      const b = node('button', option.kind === 'allow_once' ? '允许' : option.name || option.optionId, 'native-strip-btn native-quiet-option' + tone);
      b.type = 'button'; b.dataset.kind = option.kind || '';
      b.addEventListener('click', () => action({ action:'reply', requestId:request.id, epoch, result:{outcome:{outcome:'selected',optionId:option.optionId}} }, form, error));
      acts.append(b);
    }
    form.append(tag, main, acts, error);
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
    // 决策卡按钮分三档：主按钮（允许、提交）醒目，其余普通，取消 / 跳过只是一行字。
    const button = (label, run, tone = '', kind = '') => {
      const b = node('button', label, tone ? 'is-' + tone : null);
      b.type = 'button';
      if (kind) b.dataset.kind = kind;
      b.addEventListener('click', run);
      controls.append(b);
    };
    if (request.method === 'session/request_permission' && p.toolCall?._meta?.qwenInteractionKind==='user_question') {
      let asker = '';
      try { asker = require('../core/ai-kinds').getKindLabel(String(session?.kind || '').replace(/-resume$/, '')); } catch {}
      form.append(node('strong',p.toolCall._meta.questionTitle || (asker || 'AI') + ' 需要你的回答'));
      const fields=[];
      for(const [index,q] of (p.toolCall._meta.qwenQuestions || []).entries()) {
        const label=node('label',q.question || q.header);const input=node('textarea');
        input.required=true;input.setAttribute('aria-label',q.question || q.header);label.append(input);form.append(label);
        for(const option of q.options || []) {const choose=node('button',option.label,'native-choice');choose.type='button';choose.title=option.description || '';
          choose.addEventListener('click',()=>{input.value=q.multiSelect && input.value ? input.value+', '+option.label:option.label;input.focus();});form.append(choose);}
        fields.push([String(index),input]);
      }
      form.addEventListener('submit',event=>{event.preventDefault();if(!form.reportValidity())return;
        const option=p.options.find(o=>o.kind==='allow_once');if(!option){error.textContent='原生提问缺少提交选项';return;}
        reply({outcome:{outcome:'selected',optionId:option.optionId},answers:Object.fromEntries(fields.map(([key,input])=>[key,input.value]))});
      });
      const submit=node('button','提交回答','is-primary');submit.type='submit';controls.append(submit);button('取消',()=>reply({outcome:{outcome:'cancelled'}}),'quiet');
    } else if (request.method === 'session/request_permission') {
      // 授权卡标题写 AI 的名字（2026-12-07），不再写「原生 Harness」。
      let who = '';
      try { who = require('../core/ai-kinds').getKindLabel(String(session?.kind || '').replace(/-resume$/, '')); } catch {}
      form.append(node('strong',(who || 'AI') + ' 请求授权'),node('p',p.toolCall?.title || p.reason || ''));
      if (p.toolCall?.rawInput) form.append(...humanRows(p.toolCall.rawInput), rawFold('查看原始请求', p.toolCall.rawInput));
      const primaryId = ((p.options || []).find(o => /^allow/.test(String(o.kind || ''))) || (p.options || [])[0])?.optionId;
      const KIND_CN = { allow_once: '允许一次', allow_always: '总是允许', reject_once: '拒绝', reject_always: '总是拒绝' };
      // 同类型只有一个选项时才换中文名（重名不换，免得分不清）；按钮带 data-kind 供样式与自动化按类型识别（审查 W2 P1-3 / P2-3）
      const kindCount = (p.options || []).reduce((m, o) => m.set(o.kind, (m.get(o.kind) || 0) + 1), new Map());
      const optionLabel = o => (/^[\x00-\x7F]*$/.test(String(o.name || '')) && kindCount.get(o.kind) === 1 && KIND_CN[o.kind]) || o.name || o.optionId;
      for (const option of p.options || []) button(optionLabel(option),
        () => reply({outcome:{outcome:'selected',optionId:option.optionId}}), option.optionId === primaryId ? 'primary' : '', option.kind || '');
      button('取消', () => reply({outcome:{outcome:'cancelled'}}), 'quiet');
    } else if (request.method === 'elicitation/create' && p.dshQuestions && String(request.id).startsWith('dsh-plan:')) {
      const t=require('../core/i18n').t; // label 内是问题原文，整页翻译会跳过，这里的界面文字自己取词
      form.append(node('strong','DSH 需要你的回答'));
      const key=JSON.stringify([sessionId,epoch,request.id]);
      let draft=questionDrafts.get(key);
      if (!draft) {
        draft=p.dshQuestions.map(()=>({selected:new Set(),text:''}));
        questionDrafts.set(key,draft);
      }
      const fields=p.dshQuestions.map((q,index)=>{
        const label=node('label',q.question+(q.multiSelect?t('（可多选）'):''));
        const input=node('textarea');
        input.rows=2;
        label.dataset.i18nSkip='';
        input.placeholder=t('自己填写');
        const field=draft[index];
        input.value=field.text;
        input.setAttribute('aria-label',q.question);
        label.append(input);
        form.append(label);
        const selected=field.selected, buttons=[];
        for (const option of q.options || []) {
          const choice=node('button',option.label,'native-choice');
          choice.type='button';
          choice.title=option.description || '';
          choice.setAttribute('aria-pressed','false');
          choice.dataset.i18nSkip='';
          buttons.push([choice,option.label]);
          choice.addEventListener('click',()=>{
            const add=!selected.has(option.label);
            if (!q.multiSelect) { selected.clear(); field.text=input.value=''; }
            if (add) selected.add(option.label);
            else selected.delete(option.label);
            update();
          });
          form.append(choice);
        }
        function update() {
          for (const [b,value] of buttons) {
            const on=selected.has(value);
            b.setAttribute('aria-pressed',String(on));
            b.classList.toggle('is-primary',on);
          }
        }
        update();
        input.addEventListener('input',()=>{field.text=input.value;if (!q.multiSelect) {selected.clear();update();}});
        return {input,selected};
      });
      const submit=node('button','提交回答','is-primary');
      submit.type='submit';
      controls.append(submit);
      button('取消',()=>reply({action:'cancel'}),'quiet');
      form.addEventListener('submit',event=>{
        event.preventDefault();
        if (submit.disabled) return;
        const content={};
        for (const [i,{input,selected}] of fields.entries()) {
          if (selected.size) content['s'+i]=[...selected];
          if (input.value.trim()) content['t'+i]=input.value;
          if (!selected.size && !input.value.trim()) {
            error.textContent='请选择选项或自己填写回答';
            input.focus();
            return;
          }
        }
        reply({action:'accept',content});
      });
    } else if (request.method === 'elicitation/create' && p.dshPlanReview && String(request.id).startsWith('dsh-plan:')) {
      const plan = node('p',p.message);
      Object.assign(plan.style, { whiteSpace:'pre-wrap', overflowWrap:'anywhere', maxHeight:'24vh', overflowY:'auto' });
      form.append(node('strong','确认计划'),plan);
      const feedback=node('textarea');
      feedback.placeholder='想调整哪些地方？';
      feedback.setAttribute('aria-label','计划修改意见');
      form.append(feedback);
      form.addEventListener('submit',event=>event.preventDefault());
      button('批准执行',()=>reply({action:'accept',content:{decision:'approve'}}),'primary','plan-approve');
      button('继续讨论',()=>reply({action:'accept',content:{decision:'discuss',feedback:feedback.value}}),'','plan-discuss');
      button('取消',()=>reply({action:'cancel'}),'quiet','plan-cancel');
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
        }catch(err){error.textContent=warningText(err.message);}
      });
      const submit=node('button','提交回答','is-primary'); submit.type='submit';controls.append(submit);
      button('跳过',()=>reply({action:'decline'}),'quiet');button('取消',()=>reply({action:'cancel'}),'quiet');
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
          const choose = node('button', option.label, 'native-choice');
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
      const send = node('button','提交回答','is-primary');
      send.type = 'submit';
      controls.append(send);
    } else if (request.method === 'mcpServer/elicitation/request') {
      form.append(node('strong', (p.serverName ? '「' + p.serverName + '」' : 'MCP 服务') + '需要你确认'), node('p', p.message || ''));
      if (p.url && /^https?:\/\//i.test(p.url)) {
        button('打开验证页面', () => openExternal && openExternal(p.url));
      }
      const schema = p.requestedSchema;
      let read = () => null;
      if (require('../core/acp-elicitation').isFormSchema(schema)) {
        // 2026-12-07：和其他提问同一套表单（renderer/elicitation-form.js），逐项填写，不再要人手写 JSON。
        const shared = require('./elicitation-form');
        const fields = shared.buildElicitationFields({ form, node, schema });
        read = () => shared.readElicitationAnswer(fields, schema).content;
      } else if (schema) {
        const details = node('details', null, 'native-raw');
        details.append(node('summary','查看所需字段'),node('pre',JSON.stringify(schema,null,2)));
        const input = node('textarea');
        input.setAttribute('aria-label','MCP 回答 JSON');
        input.placeholder = '按所需字段填写 JSON 对象';
        input.rows = 4;
        form.append(details,input);
        read = () => {
          const content = JSON.parse(input.value);
          if (!content || Array.isArray(content) || typeof content !== 'object') throw new Error('请填写 JSON 对象');
          return content;
        };
      }
      // 外层是 <form>：单个输入框里按回车会隐式提交，必须拦下（否则整页刷新）；「确认」就是提交按钮，先过浏览器校验。
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (typeof form.reportValidity === 'function' && !form.reportValidity()) return;
        try { reply({action:'accept',content:read()}); }
        catch(err) { error.textContent = warningText(err.message); }
      });
      const confirmMcp = node('button', '确认', 'is-primary'); confirmMcp.type = 'submit'; controls.append(confirmMcp);
      button('拒绝', () => reply({action:'decline',content:null}));
      button('取消', () => reply({action:'cancel',content:null}), 'quiet');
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
      const details = node('details', null, 'native-raw');
      details.append(node('summary','查看完整请求'),node('pre',JSON.stringify(p,null,2)));
      form.append(details);
      button('允许本次', () => reply({decision:'accept'}), 'primary');
      button('拒绝', () => reply({decision:'decline'}));
    }
    form.append(controls,error);
    // 授权、提问、填表卡都能「收起」（没有「取消」的卡也一样）；ESC 同效，不替用户作答。
    const formKey = JSON.stringify([epoch,request.id]);
    form.append(createFoldButton(doc, () => { folded.add(formKey); repaint(); }));
    return form;
  }
  // 待发送消息（2026-12-07）：排队的话不用拍板，不再画成审批用的大浮卡。
  // 每条一行贴在输入框上沿：状态 + 谁发的 + 第一句话；点这一行看全文；× 撤回（Lite 下自己打的话回到输入框）或移除；
  // 只有「已暂停」（重启恢复、上一条出错）才出现「确认发送」。写给 AI 的会话互发说明不显示。
  function renderQueued(entry, runtime, { queueOrder, order }) {
    const held=entry.status==='held';
    const info=queuedPromptSummary(entry.preview || '');
    // 撤回放回输入框只给 Lite 会话里自己打的话（其他会话照旧移除）。
    const withdraw=queueOrder && info.kind==='own' && typeof restoreDraft==='function';
    const row=node('div',null,'acp-queued-prompt'+(held?' is-held':''));
    row.dataset.submissionId=entry.id;row.dataset.kind=info.kind;
    const stateText=entry.status==='steering'?'插话':held?'已暂停':queueOrder?`排队中 · 第 ${order} 条`:'待发送';
    const tag=node('span',null,'acp-queued-tag'),tagText=node('span',stateText);tag.append(tagText);
    tag.title=held?`已暂停：${warningText(entry.reason) || '等你确认后发送'}`:'AI 正在回答上一条，这一轮结束后自动发出';
    const main=node('button',null,'acp-queued-main');main.type='button';main.title='点开看全文';main.setAttribute('aria-expanded','false');
    // 发送方和正文是用户原话，英文模式不翻；为空时的占位是界面文字，照常翻。
    const from=node('span',info.from || (info.kind==='peer' ? '未命名会话' : ''),'acp-queued-from');
    if(info.from)from.dataset.i18nSkip='';
    if(info.from || info.kind==='peer')main.append(from);
    const preview=node('span',info.summary || '（空消息）','acp-queued-preview');
    if(info.summary)preview.dataset.i18nSkip='';
    main.append(preview,node('span',null,'acp-queued-chevron'));
    const actions=node('span',null,'acp-queued-actions');
    if(held && entry.reason && entry.reason!==entry.preview)actions.append(node('span',`原因：${warningText(entry.reason)}`,'acp-queued-reason'));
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
    // DSH moves these buttons to the message bubble after construction.
    // Keep references instead of looking them up in the now empty row.
    let busy=false, buttons=[];
    const run=async (busyText,work,button)=>{
      if (busy) return;
      busy=true;
      const wasDisabled=buttons.map(b=>b.disabled),label=button?.textContent;
      buttons.forEach(b=>{b.disabled=true;});error.textContent='';toggleClass(row,'is-busy',true);tagText.textContent=busyText;
      if(button)button.textContent=busyText;
      try{await work();}
      catch(err){busy=false;error.textContent=warningText(err.message);toggleClass(row,'is-busy',false);tagText.textContent=stateText;if(button)button.textContent=label;buttons.forEach((b,i)=>{b.disabled=wasDisabled[i];});}
    };
    const queueAction=action=>invoke('acp:queue',{sessionId,id:entry.id,epoch:runtime.epoch,action});
    if(entry.canSteer && info.kind==='own') {
      const steer=node('button','插话','channel-queued-action channel-queued-steer');
      steer.type='button';steer.dataset.queueAction='steer';
      steer.addEventListener('click',()=>run('插话中…',()=>queueAction('steer'),steer));
      actions.append(steer);
    }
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
    if(entry.status!=='steering')actions.append(remove);
    buttons=[...actions.querySelectorAll('button')];
    row.append(tag,main,actions,full,error);
    return row;
  }
  const bubbles=new Map();
  function clearBubble(id) {
    const bubble=bubbles.get(id);
    if (!bubble) return;
    bubbles.delete(id);
    if (bubble.card.dataset.optimistic==='true') bubble.card.remove();
  }
  let reviewOpen = false;
  reviewToggle?.addEventListener('click', () => { reviewOpen = !reviewOpen; repaint(); });

  function update(session) {
    if (!session || ![BACKEND,'acp'].includes(session.runtimeBackend)) {
      if (reviewToggle) reviewToggle.hidden = true;
      element.hidden = true;
      return;
    }
    lastSession = session;
    const runtime = session.nativeRuntime;
    const cancelling = runtime?.cancellation?.status === 'pending';
    const requests = runtime && runtime.connection === 'connected' && !cancelling ? runtime.requests || [] : [];
    const choices = session.nativeThreadChoices || [];
    const canMount = !!queueBubble && (!queueVisible || queueVisible());
    const next = JSON.stringify([
      canMount, session.codeagentRunMode,
      runtime && runtime.epoch,
      runtime?.turnId,
      requests,
      choices,
      session.acpConfigOptions,
      session.nativeActionError,
      // 同一句报错换了一次提交（新回合、重连 epoch++）时重新判断要不要显示（native-notice-dismissal 按这三样记）。
      session.nativeActionError ? isNativeNoticeDismissed(session, session.nativeActionError) : false,
      runtime?.configurationError,
      runtime?.submission?.status,
      runtime?.submission?.id,
      runtime?.submission?.error,
      runtime?.progressAfterUnknown,
      runtime?.reason,
      (Array.isArray(runtime?.submission?.priorUnknown) ? runtime.submission.priorUnknown : [runtime?.submission?.priorUnknown]).map(item => item?.id),
      runtime?.state,
      runtime?.connection,
      runtime?.collaborationMode,
      runtime?.cancellation,
      runtime?.emptyRecovery,
      runtime?.queued,
      runtime?.liteWatch,
      runtime?.receiptProgress,
      runtime?.receiptQueued,
      runtime?.receiptTurn,
      runtime?.liteSubtasks,
      runtime?.liteParity,
      session.acpCapabilities?.dshVersionLabel,
      runtime?.dshGoal,
    ]);
    if (signature === next && ![...bubbles.values()].some(b=>!b.card.isConnected)) return;
    signature = next;
    // Reuse the actual form nodes. Resolving another request must preserve
    // focus, secret answers, draft text and a reply already in flight.
    if (runtime) pruneQuestionDrafts(sessionId,runtime);
    const keep = new Set(requests.map(r => JSON.stringify([runtime.epoch,r.id])));
    for (const key of [...forms.keys()]) if (!keep.has(key)) { forms.delete(key); folded.delete(key); foldedStrips.delete(key); }
    const children = [];
    const dshVersion = session.acpCapabilities?.dshVersionLabel;
    // 正常时不占地方，用哪一版在组件中心看；只有新版没起来、换回完整安装时才提示。
    if (dshVersion?.fallback && runtime?.connection === 'connected') {
      const label = doc.createElement('small');
      label.textContent = require('../core/i18n').t('新版启动失败，卡片已改用完整安装的 DSH v{0}', dshVersion.version);
      label.className = 'dsh-card-version';
      children.push(label);
    }
    const goal=runtime?.dshGoal;
    if (goal && runtime.connection==='connected' && !cancelling) {
      const active=goal.phase==='active';
      const control=(command,label)=>({label,data:{goalAction:command},disabled:!!requests.length || (!active && ['running','waiting'].includes(runtime.state)),
        onClick:async(_event,button)=>{
          if(button.disabled)return;
          button.disabled=true;
          try {
            const result=await invoke('session:send-prompt',{sessionId,text:'/goal '+command,
              clientSubmissionId:require('node:crypto').randomUUID()});
            if(result?.ok===false || result?.error)throw Error();
          } catch { bar.error.textContent='目标操作失败，请发送 /goal 查看。'; }
          finally {button.disabled=false;}
        }});
      const bar=strip({kind:'goal',tone:active?'busy':'info',
        tag:active?'目标进行中':goal.phase==='complete'?'目标已完成':goal.phase==='blocked'?'目标遇到阻碍':'目标已暂停',
        text:goal.objective,actions:[
          active?control('pause','暂停目标'):goal.phase!=='complete'&&control('resume','恢复目标'),
          control('clear','清除目标')
        ]});
      children.push(bar.element);
    }
    if (session.codeagentRunMode === 'serve' && runtime?.receiptProgress) {
      const key = 'receipt:' + runtime.turnId + ':' + runtime.receiptProgress;
      if (!isClosed(key)) {
        const bar = strip({ kind: 'receipt', tone: 'info', tag: 'CodeAgent',
          text: runtime.receiptProgress, closeTitle: '收起提示（不会停止发送）',
          actions: runtime.receiptQueued ? [{ label: '取消', onClick: () => action({ action: 'interrupt', queuedOnly: true,
            epoch: runtime.epoch, turnId: runtime.turnId }, bar.element, bar.error) }] : [],
          onClose: () => { closedKeys.add(key); repaint(); } });
        children.push(bar.element);
      }
    }
    // 一次只显示当前的一个问题。先按影响选择，再处理关闭，避免点 × 后下面又冒出一条。
    const current = runtime?.submission;
    const prior = (Array.isArray(current?.priorUnknown) ? current.priorUnknown : [current?.priorUnknown]).filter(item => item?.id);
    const unknown = current?.status === 'unknown' && (!!current.id || session.codeagentRunMode === 'serve');
    const progressed = unknown && !!current.id && runtime.connection === 'connected' && runtime.progressAfterUnknown === current.id;
    const queuedNew = unknown && runtime.queued?.some(item => item.status === 'queued' && item.id !== current.id);
    const needsCheck = unknown && !progressed && !queuedNew;
    const checking = runtime?.receiptTurn?.id && runtime.receiptTurn.id === runtime.turnId && runtime.receiptTurn.epoch === runtime.epoch;
    const message = session.nativeActionError;
    const duplicate = message && ((unknown && (message === current.error || isTurnNotice(message))) ||
      prior.some(item => item.error === message) ||
      ((runtime?.state === 'unknown' || runtime?.connection === 'disconnected') && message === runtime?.reason));
    const actionNotice = message && !duplicate && !readNever().has('err-text:' + message);
    const checkKey = 'unknown:' + sessionId + ':' + (current?.id || runtime?.turnId || runtime?.epoch);
    const showCheck = !runtime?.emptyRecovery && needsCheck && !isClosed(checkKey) && !isNativeNoticeDismissed(session, checkKey);
    const reviewable = item => !!item.id && runtime.connection === 'connected' && (item !== current ||
      (!checking && !progressed && !['running', 'waiting'].includes(runtime.state) &&
        (session.runtimeBackend !== BACKEND || ['idle', 'completed', 'interrupted', 'failed'].includes(runtime.state))));
    const reviewAction = (item, getBar) => {
      const heldCount = prior.length + (unknown ? 1 : 0) === 1 && liteOn(session, 'continueQueue')
        ? (runtime.queued || []).filter(entry => entry.status === 'held').length : 0;
      return { label: heldCount ? `已核对，继续（${heldCount} 条）` : '已核对，继续', primary: true, data: { e2eReviewUnknown: '1' },
        title: heldCount ? `已核对，被暂停的 ${heldCount} 条消息按原顺序发出` : '已核对过后台里的结果，接着发下一句；不会重发上一轮',
        onClick: () => action({ action: 'review-submission', submissionId: item.id, epoch: runtime.epoch }, getBar().element, getBar().error) };
    };
    const backstageAction = getBar => ({ label: '在后台终端查看', onClick: async () => {
      try { await openBackstage(); } catch (err) { getBar().error.textContent = warningText(err.message); }
    } });
    if (showCheck) {
      const actions = openBackstage ? [backstageAction(() => bar)] : [];
      if (runtime.connection === 'connected' && checking) {
        actions.push({ label: '停止本轮', disabled: !!runtime.cancellation,
          onClick: () => action({ action: 'interrupt' }, bar.element, bar.error) });
      } else if (reviewable(current)) actions.push(reviewAction(current, () => bar));
      const handoff = stallAction?.(session, current);
      if (handoff) actions.push(handoff);
      const text = runtime.connection === 'disconnected' || /中断|退出|断开|无终态/.test(current.error || '') ? INTERRUPTED : NO_REPLY;
      const bar = strip({ kind: 'unknown-result', legacy: 'lite-unknown', tone: 'warn', tag: '待核对', text,
        actions, closeTitle: '隐藏这次提示（保留实际状态，不会重发消息）',
        onClose: () => { closedKeys.add(checkKey); dismissNativeNotice(session, checkKey); reviewOpen = false; repaint(); } });
      children.push(bar.element);
    }
    // 旧消息只在用户主动打开核对清单时展示，逐条按原编号确认。收起和关闭都不调用主进程。
    const records = unknown && !showCheck && !progressed ? [...prior, current] : prior;
    if (!records.length || current?.status === 'submitting' || runtime?.emptyRecovery) reviewOpen = false;
    if (reviewToggle) {
      reviewToggle.hidden = !records.length || !!runtime?.emptyRecovery;
      reviewToggle.textContent = reviewOpen ? '收起记录' : `核对记录（${records.length} 条）`;
      reviewToggle.setAttribute('aria-expanded', String(reviewOpen));
    }
    if (records.length && !runtime?.emptyRecovery && (!reviewToggle || reviewOpen)) {
      const list = node(reviewToggle ? 'div' : 'details', null, 'native-review-list');
      if (!reviewToggle) list.append(node('summary', `核对记录（${records.length} 条）`));
      records.forEach((item, index) => {
        const when = Number(item.submittedAt);
        const label = Number.isFinite(when) && when > 0 ? new Date(when).toLocaleString() : `第 ${index + 1} 条`;
        const actions = openBackstage ? [backstageAction(() => row)] : [];
        if (reviewable(item)) actions.push(reviewAction(item, () => row));
        else if (item === current && checking && runtime.connection === 'connected') actions.push({
          label: '停止本轮', disabled: !!runtime.cancellation,
          onClick: () => action({ action: 'interrupt' }, row.element, row.error) });
        const row = strip({ kind: 'review-record', tone: 'info', tag: label,
          text: warningText(item.error) || '请查看会话记录，确认这条消息是否已执行。', actions });
        list.append(row.element);
      });
      children.push(list);
    }
    const queued=runtime?.queued || [];
    const queueKeys=new Set();
    for(const id of bubbles.keys()) if(!queued.some(r=>r.id===id && r.dshQueue)) clearBubble(id);
    // 排队状态可见（CodeAgent-Lite queueOrder）：写明第几条，「撤回」把原文放回输入框。
    const queueOrder=liteOn(session,'queueOrder');
    let queueIndex=0;
    for(const entry of queued) {
      const order=entry.status==='queued' ? ++queueIndex : 0;
      const key=JSON.stringify([runtime.epoch,entry.id,entry.status,entry.reason,runtime.connection,runtime.submission?.status,queueOrder?order:0,entry.canSteer]);
      const own=entry.dshQueue && queuedPromptSummary(entry.preview || '').kind==='own';
      if (own && canMount && entry.status!=='held') {
        const prev=bubbles.get(entry.id);
        if (prev?.key===key && prev.card.isConnected) continue;
        const row=renderQueued(entry,runtime,{queueOrder:true,order});
        const card=queueBubble(entry,row);
        if(card){bubbles.set(entry.id,{key,card});continue;}
      }
      clearBubble(entry.id);
      queueKeys.add(key);
      if(!queueForms.has(key))queueForms.set(key,renderQueued(entry,runtime,{queueOrder:queueOrder || own,order}));
      children.push(queueForms.get(key));
    }
    for(const key of queueForms.keys())if(!queueKeys.has(key))queueForms.delete(key);
    // 2026-12-07：不需要拍板的提示（计划模式、可能卡住、子任务、报错）都是一行细条（renderer/native-strip.js），
    // 和待发送细条同一套外观；「正在停止」「尚未开始」、配置报错与「正在工作 · 最近一步」进输入框状态行
    // （renderer/channel-status.js nativeStatusNotice / liteStepNotice），这里不再重复。
    // 退出计划模式就清掉 × 的记录：下次再进计划模式，细条和「切回默认模式」照常出现（第 2 轮复审）。
    if (runtime?.connection === 'connected' && runtime?.collaborationMode !== 'plan') closedKeys.delete('plan-mode:' + sessionId);
    if (runtime?.collaborationMode === 'plan' && !isClosed('plan-mode:' + sessionId)) {
      const bar = strip({ kind: 'plan-mode', legacy: 'codex-native-mode', tone: 'info', tag: '计划模式',
        text: '只讨论和只读调查，后续消息都沿用这个模式',
        actions: [{ label: '切回默认模式',
          disabled: runtime.connection !== 'connected' || !['idle', 'completed', 'failed', 'interrupted'].includes(runtime.state),
          onClick: () => action({action:'collaboration-mode',mode:'default',epoch:runtime.epoch}, bar.element, bar.error) }],
        onClose: () => { closedKeys.add('plan-mode:' + sessionId); repaint(); } });
      children.push(bar.element);
    }
    // 卡片绝不整轮沉默（CodeAgent-Lite silenceHint）：只有「可能卡住」留在这里，计时每秒走；「正在工作」进状态行。
    const watch = session.codeagentRunMode === 'serve' && !cancelling && runtime?.liteWatch;
    const stuckKey = watch ? 'stuck:' + sessionId + ':' + (runtime.turnId || '') + ':' + watch.since : '';
    if (!needsCheck && (!actionNotice || noticeKind(message) === 'info') && !runtime?.emptyRecovery && !runtime?.configurationError && !runtime?.cancellation &&
        !requests.length && runtime?.state === 'running' && runtime.connection === 'connected' &&
        watch && watch.phase === 'stuck' && (!watch.turnId || !runtime.turnId || watch.turnId === runtime.turnId) &&
        !isClosed(stuckKey) && !isNativeNoticeDismissed(session, stuckKey)) {
      const bar = strip({ kind: 'lite-stuck', legacy: 'lite-watch lite-watch-stuck', tone: 'warn', tag: '可能卡住',
        actions: [
          // 「看后台」只在拿得到后台入口时给：会议成员卡没有后台入口，给了也点不动（12-07 卡片断线修复 r1 审查）。
          ...(openBackstage ? [{ label: '看后台', onClick: async () => { try { await openBackstage(); } catch (err) { bar.error.textContent = warningText(err.message); } } }] : []),
          // 停止没发出去（报错）就把按钮改回「停止」，不留一个永远的「正在停止…」（同上）。
          { label: '停止', onClick: async (event, stop) => { stop.textContent = '正在停止…'; await action({ action: 'interrupt' }, bar.element, bar.error); if (bar.error.textContent) stop.textContent = '停止'; } },
        ],
        closeTitle: '收起这条（不会停止任务）', onClose: () => { closedKeys.add(stuckKey); dismissNativeNotice(session, stuckKey); repaint(); } });
      bar.element.setAttribute('role', 'status');
      bar.textEl.textContent = '';
      // 时长写成「1 分 35 秒」：「95 秒」不直观（12-07 卡片断线修复）。
      bar.textEl.append(liteClock(watch.since, '{0}没有新动静', { span: true }));
      if (watch.step) { const value = node('span', watch.step); value.dataset.i18nSkip = ''; bar.textEl.append(node('span', ' · 最近一步：'), value); }
      children.push(bar.element);
    }
    // 子任务（子 Agent）：一行「子任务 · N 个进行中 · 最近一步」，点开看清单；全部结束且这一轮收尾后自动收起，不挂到下一轮。
    const subtasks = session.codeagentRunMode === 'serve' ? runtime?.liteSubtasks : null;
    const turnBusy = ['running', 'waiting'].includes(runtime?.state);
    const subKey = 'subtasks:' + sessionId + ':' + (runtime?.turnId || '');
    if (subtasks?.items?.length && (subtasks.running || turnBusy) && !isClosed(subKey)) {
      const latest = [...subtasks.items].reverse().find(item => !item.done && item.step) || [...subtasks.items].reverse().find(item => item.step);
      const list = subtasks.items.map(item => `${item.done ? (item.error ? '✗' : '✓') : '▶'} ${item.title}${item.step ? ' · ' + item.step : ''}${item.error ? ' · ' + item.error : ''}`).join('\n');
      const bar = strip({ kind: 'lite-subtasks', legacy: 'lite-subtasks', tone: subtasks.running ? 'busy' : 'info', tag: '子任务',
        text: (subtasks.running ? `${subtasks.running} 个进行中` : '已全部结束') + (latest ? ` · ${latest.title}：${latest.step}` : ''),
        detail: list, onClose: () => { closedKeys.add(subKey); repaint(); } });
      // 清单是子任务原文，英文模式不翻。
      bar.element.querySelector?.('.native-strip-full pre')?.setAttribute('data-i18n-skip', '');
      // 只有一个子任务、一行写得下时也允许点开看清单。
      children.push(bar.element);
    }
    if (runtime?.emptyRecovery && !isClosed('empty:' + sessionId + ':' + runtime.epoch)) {
      const box=node('div',null,'codex-native-request'), error=node('div','','codex-native-error');
      box.append(closeControls('empty:' + sessionId + ':' + runtime.epoch), node('strong','旧线程没法恢复'));
      box.append(node('p','这个会话原来的线程找不到可恢复的记录，也没法判断上次的任务做没做过。只有确定这个会话从没让 AI 干过活，才新开一个线程；不会自动重发任务。'));
      const confirm=node('input');confirm.type='checkbox';
      const label=node('label','我确定这个会话没让 AI 干过活','codex-native-confirm');label.prepend(confirm);box.append(label);
      const restart=node('button','新开线程','is-primary');restart.type='button';restart.disabled=true;
      confirm.addEventListener('change',()=>{restart.disabled=!confirm.checked;});
      restart.addEventListener('click',()=>action({action:'restart-empty',...runtime.emptyRecovery,confirmed:true},box,error));
      box.append(restart,error);children.push(box);
    }
    if (!needsCheck && !runtime?.emptyRecovery && actionNotice && !isNativeNoticeDismissed(session, message)) {
      // 告知（自动接上、思考强度已改发）用「提示」，额度说明用「额度」，真失败才是红色「出错了」（core/native-action-notice.js）。
      // 一行；点开看全文；× 隐藏这一次（不改实际状态、不重发），「不再提示」以后同一句不再出现。
      const kind = noticeKind(message);
      const bar = strip({ kind: 'action-' + kind, legacy: 'native-dismissible-notice', tone: kind === 'error' ? 'error' : kind === 'billing' ? 'warn' : 'info',
        tag: kind === 'error' ? '出错了' : kind === 'billing' ? '额度' : '提示', text: warningText(message),
        actions: [{ label: '不再提示', quiet: true, className: 'native-notice-never', title: '以后同一句不再提示', onClick: () => {
          addNever('err-text:' + message); dismissNativeNotice(session, message); repaint();
        } }],
        closeTitle: '隐藏这次提示（保留实际状态，不会重发消息）',
        // × 只隐藏这一次（native-notice-dismissal 按 epoch、turnId、clientSubmissionId 记）：下一次同文案出错照样显示。
        onClose: () => { dismissNativeNotice(session, message); repaint(); } });
      bar.close.className += ' native-notice-dismiss';
      children.push(bar.element);
    }
    const threadsKey = 'threads:' + sessionId + ':' + JSON.stringify(choices.map(thread => thread.id));
    // 选线程只在启动时推一次，关掉就找不回：只给「收起」，收起后留一行「展开」（2026-12-07 复审）。
    if (choices.length && closedKeys.has(threadsKey)) {
      children.push(createFoldedStrip(doc, null, () => { closedKeys.delete(threadsKey); repaint(); },
        { kind: 'threads-folded', text: `选择要恢复的 Codex 会话（${choices.length} 个）` }));
    } else if (choices.length) {
      // 选线程要你拍板：一张紧凑卡片，一行一个线程（名字 + 目录）。
      const box = node('div', null, 'codex-native-request codex-native-threads');
      const fold = node('span', null, 'native-notice-close');
      const foldButton = node('button', '收起', 'native-card-fold'); foldButton.type = 'button'; foldButton.title = '先收起，之后可以点「展开」再选';
      foldButton.addEventListener('click', () => { closedKeys.add(threadsKey); repaint(); });
      fold.append(foldButton);
      box.append(fold, node('strong','选择要恢复的 Codex 会话'));
      const list = node('div',null,'codex-native-thread-list');
      const error = node('div','','codex-native-error');
      for (const thread of choices) {
        const b = node('button', null, 'codex-native-thread');
        b.append(node('span', thread.name || thread.preview || thread.id, 'codex-native-thread-name'), node('span', thread.cwd || '', 'codex-native-thread-cwd'));
        b.title = (thread.name || thread.preview || thread.id) + (thread.cwd ? ' · ' + thread.cwd : '');
        b.type = 'button';
        b.dataset.threadId = thread.id;
        b.addEventListener('click',()=>action({action:'choose-thread',threadId:thread.id},list,error));
        list.append(b);
      }
      box.append(list,error);
      children.push(box);
    }
    for (const request of requests) {
      const key = JSON.stringify([runtime.epoch,request.id]);
      if (!forms.has(key)) forms.set(key,renderRequest(request,runtime.epoch,session));
      if (!folded.has(key)) { children.push(forms.get(key)); continue; }
      if (!foldedStrips.has(key)) foldedStrips.set(key, createFoldedStrip(doc, forms.get(key), () => { folded.delete(key); foldedStrips.delete(key); repaint(); }));
      children.push(foldedStrips.get(key));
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
  }
  function dispose() {
    clearInterval(liteTicker); liteTicker = null;
    for (const id of bubbles.keys()) clearBubble(id);
  }
  return { element, update, dispose };
}
module.exports = { createCodexNativeControls, pruneQuestionDrafts };
