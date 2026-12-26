'use strict';
const { isNativeNoticeDismissed, dismissNativeNotice } = require('./native-notice-dismissal');
const { createNativeStrip, toggleClass, bindEscapeClose, createFoldButton, createFoldedStrip } = require('./native-strip');
const { warningText } = require('../core/session-warning');

function createClaudeNativeControls({ sessionId, ipcRenderer, onHistory, onRestoreDraft }) {
  const element = document.createElement('section');
  element.className = 'claude-native-controls codex-native-controls';
  element.hidden = true;
  element.setAttribute('aria-label', '会话操作');
  bindEscapeClose(element);
  // Only for what needs the user: the same contract as the Codex panel, which
  // stays hidden unless there is an approval, a recovery step or an error.
  // Runtime status belongs to the composer and is not repeated here.
  const notice = document.createElement('div');
  notice.className = 'claude-native-notice';
  // Plan mode is a session-wide setting, so it gets the same banner and
  // "切回默认模式" button as the Codex panel instead of a bare /plan off.
  // Built and mounted only while plan mode is on: a hidden button here would
  // still be the panel's first button and swallow clicks meant for a form.
  let modeBox = null, modeReset = null, modeClosed = false;
  function mountModeBox(runtime) {
    if (!modeBox) {
      // 2026-12-07：计划模式是一行细条（renderer/native-strip.js），可 × 关掉（本窗口内不再出）。
      const bar = createNativeStrip({ document, kind: 'plan-mode', legacy: 'codex-native-mode', tone: 'info', tag: '计划模式',
        text: '只讨论不改文件，后续消息都沿用这个模式',
        actions: [{ id: 'reset', label: '切回默认模式', onClick: async (event, button) => {
          button.disabled = true; bar.error.textContent = '';
          try {
            const result = await ipcRenderer.invoke('claude-native:set-permission-mode', { sessionId, mode: 'default' });
            if (!result?.ok) throw new Error(result?.error || '引擎未确认');
          } catch (failure) { bar.error.textContent = warningText(failure.message); button.disabled = false; }
        } }],
        onClose: () => { modeClosed = true; modeBox.remove(); refreshVisibility(); } });
      modeBox = bar.element; modeReset = bar.buttons.reset;
    }
    if (!modeBox.isConnected) element.insertBefore(modeBox, requests);
    modeReset.disabled = viewer || runtime.connection !== 'connected'
      || !['idle', 'completed', 'failed', 'interrupted'].includes(runtime.state);
  }
  const requests = document.createElement('div'); requests.className = 'claude-native-requests';
  // 报错一行：「出错了」+ 一句话（点一下展开全文）+ ×；× 只隐藏这一次，不改实际状态、不重发。
  const error = document.createElement('div'); error.className = 'claude-native-error'; error.setAttribute('role', 'alert');
  error.title = '点一下看全文';
  const errorRow = document.createElement('div'); errorRow.className = 'native-strip is-error native-dismissible-notice';
  const errorTag = document.createElement('span'); errorTag.className = 'native-strip-tag'; errorTag.textContent = '出错了';
  const errorActions = document.createElement('span'); errorActions.className = 'native-strip-actions';
  const dismiss = document.createElement('button'); dismiss.type = 'button'; dismiss.textContent = '×';
  dismiss.className = 'native-strip-x native-notice-x native-notice-dismiss';
  dismiss.title = '隐藏这次提示（保留实际状态，不会重发消息）'; dismiss.setAttribute('aria-label', dismiss.title);
  errorActions.append(dismiss);
  errorRow.append(errorTag, error, errorActions);
  error.addEventListener('click', () => toggleClass(errorRow, 'is-open', !String(errorRow.className).includes('is-open')));
  let currentSession = null;
  dismiss.addEventListener('click', () => { dismissNativeNotice(currentSession, error.textContent); refreshVisibility(); });
  let displayedActionError = null;
  element.append(notice, requests, errorRow);
  const refreshVisibility = () => {
    errorRow.hidden = !error.textContent || isNativeNoticeDismissed(currentSession, error.textContent);
    element.hidden = !(notice.textContent || modeBox?.isConnected || requests.childElementCount
      || !errorRow.hidden);
  };
  let signature = '';
  let viewer = false;
  const forms = new Map();
  const pendingForms = new WeakSet();
  // 用户收起的决策卡（ESC 或「收起」）：卡片节点仍留在 forms 里，展开后原样回来。
  const folded = new Set();
  const foldedStrips = new Map();
  const refold = () => { signature = ''; if (currentSession) update(currentSession); };
  const notFold = control => !/\bnative-card-fold\b/.test(String(control.className || ''));
  async function act(request, decision, button) {
    if(viewer)return;
    const form = button.closest('form');
    if (pendingForms.has(form)) return;
    pendingForms.add(form);
    form.querySelectorAll('button,input,textarea,select').forEach(control => { if (notFold(control)) control.disabled = true; });
    error.textContent = '';
    try {
      const result = await ipcRenderer.invoke('claude-native:respond', { sessionId, requestId: request.id,
        epoch: request.epoch, submissionId: request.submissionId, decision });
      if (!result?.ok) throw new Error(result?.error || '操作未确认');
    } catch (failure) {
      error.textContent = warningText(failure.message); pendingForms.delete(form);
      form.querySelectorAll('button,input,textarea,select').forEach(control => { if (notFold(control)) control.disabled = viewer; });
    }
    refreshVisibility();
  }
  function update(session) {
    if (session?.runtimeBackend !== 'claude-stream-json') { element.hidden = true; return; }
    currentSession = session;
    const runtime = session.nativeRuntime || {};
    viewer = require('../core/session-observer-policy').isSessionViewer(session);
    // 「正在更新设置」「正在停止」「停止结果未确认」「尚未开始」不需要用户决定：放输入框状态行
    // （renderer/channel-status.js nativeStatusNotice，2026-12-07），这里不再重复。
    notice.textContent = '';
    // 退出计划模式就清掉 × 的记录：下次再进计划模式照常出现（第 2 轮复审）。
    if (runtime.permissionMode !== 'plan') modeClosed = false;
    if (runtime.permissionMode === 'plan' && !modeClosed) mountModeBox(runtime);
    else if (modeBox?.isConnected) modeBox.remove();
    const recovering = runtime.state === 'unknown' || runtime.connection === 'disconnected';
    const actionError = recovering && session.nativeActionError === runtime.reason ? null
      : warningText(session.nativeActionError) || null;
    if (actionError !== displayedActionError) {
      if (actionError) error.textContent = actionError;
      else if (error.textContent === displayedActionError) error.textContent = '';
      displayedActionError = actionError;
    }
    // 结构化会话：工具审批已在对应回答卡片里显示时，这里不再重复一份；卡片不在界面上（切到别的视图、该轮卡片没挂出来）时
    // 仍在这里兜底，不会让请求没人看见。其他会话（卡片接力试点等）卡片里没有批准框，照旧全部在这里。
    const structured = session.channelPrimary === 'structured';
    const shownInCard = request => structured && request.method === 'claude/requestApproval' && !!element.ownerDocument
      ?.querySelector?.(`.turn-card[data-session-id="${CSS.escape(String(sessionId))}"] .turn-perm[data-request-id="${CSS.escape(String(request.id))}"]`)
      ?.getClientRects?.().length;
    const activeRequests = (runtime.cancellation?.status === 'pending' ? [] : runtime.requests || []).filter(request => !shownInCard(request));
    const next = JSON.stringify([runtime.epoch, viewer, activeRequests.map(item => [item.id,item.submissionId])]);
    if (next === signature) { refreshVisibility(); return; }
    signature = next;
    const children = [];
    const liveKeys = new Set();
    const foldedFor = key => {
      if (!foldedStrips.has(key)) foldedStrips.set(key, createFoldedStrip(document, forms.get(key), () => { folded.delete(key); foldedStrips.delete(key); refold(); }));
      return foldedStrips.get(key);
    };
    for (const request of activeRequests) {
      const key = JSON.stringify([runtime.epoch, request.id, request.submissionId]);
      liveKeys.add(key);
      if (forms.has(key)) { children.push(folded.has(key) ? foldedFor(key) : forms.get(key)); continue; }
      const box = document.createElement('form'); box.dataset.requestId = request.id;
      box.className = 'codex-native-request';
      box.dataset.epoch = String(runtime.epoch);
      if (request.method === 'claude/elicitation') {
        // MCP 填表 / 登录（只在结构化会话出现，Claude 原生层已门控）：与 ACP 会话同一套表单（renderer/elicitation-form.js）。
        buildElicitationBox(box, request);
        box.append(createFoldButton(document, () => { folded.add(key); refold(); }));
        forms.set(key, box); children.push(box); continue;
      }
      const title = document.createElement('strong');
      title.textContent = request.method === 'claude/requestUserInput' ? 'Claude 需要你回答' : `工具审批：${request.params.toolName}`;
      box.append(title);
      const inputs = [];
      if (request.method === 'claude/requestUserInput') {
        for (const question of request.params.questions || []) {
          const label = document.createElement('label'); label.style.display = 'block';
          label.textContent = question.question;
          const input = document.createElement(question.isSecret ? 'input' : 'textarea'); input.required = true;
          if (question.isSecret) input.type = 'password';
          input.rows = 2; input.setAttribute('aria-label', question.question);
          input.disabled = viewer;
          label.append(input); box.append(label); inputs.push([question.question, input]);
          for (const option of question.options || []) {
            const choose = document.createElement('button'); choose.type = 'button'; choose.className = 'native-choice';
            choose.textContent = option.label; choose.title = option.description || '';
            choose.addEventListener('click', () => {
              if (viewer || pendingForms.has(box)) return;
              if (question.multiSelect) {
                const values = input.value ? input.value.split(', ') : [];
                input.value = values.includes(option.label) ? values.filter(value=>value!==option.label).join(', ')
                  : [...values, option.label].join(', ');
              } else input.value = option.label;
              input.focus();
            });
            box.append(choose);
          }
        }
      } else {
        // 2026-11-20：授权卡先说人话（要跑什么命令、改哪个文件），原始请求折叠备查。
        const rows = require('../core/human-readable').humanFields(request.raw.input, { max: 6 });
        for (const [label, value] of rows) {
          const line = document.createElement('p');
          const key = document.createElement('span'); key.textContent = label + '：'; key.className = 'codex-native-field';
          const val = document.createElement('b'); val.textContent = value; val.style.overflowWrap = 'anywhere'; val.dataset.i18nSkip = ''; // 字段值是请求原文（命令、路径），英文模式不翻
          line.append(key, val); box.append(line);
        }
        const raw = document.createElement('details'); raw.className = 'native-raw';
        const summary = document.createElement('summary'); summary.textContent = '查看原始请求';
        const detail = document.createElement('pre');
        detail.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;max-height:18vh;overflow:auto';
        detail.textContent = JSON.stringify(request.raw.input, null, 2);
        raw.append(summary, detail); box.append(raw);
      }
      // 决策卡按钮分档：允许 / 提交是主按钮，拒绝普通。
      const allow = document.createElement('button'); allow.type = 'submit'; allow.className = 'is-primary';
      allow.textContent = inputs.length ? '提交回答' : '允许本次';
      const deny = document.createElement('button'); deny.type = 'button'; deny.textContent = '拒绝';
      allow.disabled = viewer; deny.disabled = viewer;
      const actions = document.createElement('div'); actions.className = 'codex-native-actions';
      actions.append(allow, deny); box.append(actions);
      box.addEventListener('submit', event => {
        event.preventDefault();
        if (!box.reportValidity()) return;
        act(request, { behavior: 'allow', updatedInput: inputs.length
          ? { ...request.raw.input, answers: Object.fromEntries(inputs.map(([question, input]) => [question, input.value])) }
          : request.raw.input }, allow);
      });
      deny.addEventListener('click', () => act(request, { behavior: 'deny' }, deny));
      box.append(createFoldButton(document, () => { folded.add(key); refold(); }));
      forms.set(key, box); children.push(box);
    }
    const focused = document.activeElement;
    for (const key of [...forms.keys()]) if (!liveKeys.has(key)) { forms.delete(key); folded.delete(key); foldedStrips.delete(key); }
    children.forEach((child,index) => {
      if (requests.children[index] !== child) requests.insertBefore(child,requests.children[index] || null);
      if (String(child.tagName || '').toUpperCase() !== 'FORM') return;
      child.querySelectorAll('button,input,textarea,select').forEach(control => {
        // 「收起」只是看的动作，观看者、提交中也能点。
        if (!notFold(control)) return;
        control.disabled = viewer || pendingForms.has(child);
      });
    });
    while (requests.children.length > children.length) requests.lastElementChild.remove();
    if (focused && requests.contains(focused) && document.activeElement !== focused) focused.focus();
    refreshVisibility();
  }
  function buildElicitationBox(box, request) {
    const el = (tag, text, className) => {
      const node = document.createElement(tag);
      if (text != null) node.textContent = text;
      if (className) node.className = className;
      return node;
    };
    const actions = el('div', null, 'codex-native-actions');
    // 决策卡按钮分三档：主按钮醒目，其余普通，跳过 / 取消 / 不登录只是一行字。
    const addButton = (label, type, onClick, tone = '') => {
      const b = el('button', label, tone ? 'is-' + tone : null); b.type = type; b.disabled = viewer;
      if (onClick) b.addEventListener('click', () => onClick(b));
      actions.append(b); return b;
    };
    const p = request.params || {};
    const server = p.serverName ? `「${p.serverName}」` : 'MCP 服务';
    box.dataset.elicitation = p.mode === 'url' ? 'url' : 'form';
    box.append(el('strong', server + (p.mode === 'url' ? '需要你登录验证' : '需要你填写信息')));
    if (p.title && p.title !== p.serverName) box.append(el('p', p.title));
    if (p.message) box.append(el('p', p.message));
    if (p.mode === 'url') {
      if (p.url) box.append(el('p', p.url, 'codex-native-field'));
      if (p.url && /^https?:\/\//i.test(p.url)) addButton('打开验证页面', 'button', () => { try { require('electron').shell.openExternal(p.url); } catch (failure) { error.textContent = warningText(failure.message); refreshVisibility(); } });
      addButton('我已完成', 'button', b => act(request, { action: 'accept' }, b), 'primary');
      addButton('不登录', 'button', b => act(request, { action: 'decline' }, b), 'quiet');
    } else {
      const schema = p.requestedSchema || { type: 'object', properties: {} };
      const shared = require('./elicitation-form');
      const fields = shared.buildElicitationFields({ form: box, node: el, schema, order: p.propertyOrder, disabled: viewer });
      for (const field of fields) if (field.input.parentNode?.style) field.input.parentNode.style.display = 'block';
      const submit = addButton('提交', 'submit', null, 'primary');
      box.addEventListener('submit', event => {
        event.preventDefault();
        if (!box.reportValidity()) return;
        try { act(request, shared.readElicitationAnswer(fields, schema), submit); }
        catch (failure) { error.textContent = warningText(failure.message); refreshVisibility(); }
      });
      addButton('跳过', 'button', b => act(request, { action: 'decline' }, b), 'quiet');
      addButton('取消', 'button', b => act(request, { action: 'cancel' }, b), 'quiet');
    }
    box.append(actions);
  }
  // 卡片里的批准框挂出或撤下后重新核对一次，避免两处同时显示或两处都不显示（结构化会话的卡片挂载后由渲染端调用）。
  function recheck() { if (currentSession && element.isConnected) { signature = ''; update(currentSession); } }
  return { element, update, recheck };
}

module.exports = { createClaudeNativeControls };
