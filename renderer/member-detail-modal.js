'use strict';

// 群聊成员「详细配置」弹窗（2026-12-06）。
// 成员卡右下角「详细配置」点开：选项与启动中心新建会话对这种 AI 提供的一致——
// 选项本身由 WorkspaceController.memberLaunchFields 给出（与启动中心同一份来源），这里只负责画和读，不自带任何选项表。
// 建群、给已有群加成员、改已有成员都用这一个弹窗；它有自己的 DOM，不复用启动中心的节点（启动中心是模块级单例状态）。
// 选项多时按「模型与思考 / 运行与权限 / 账号」分页签，1440 宽、常见高度下弹窗里不出现纵向滚动。

const FIELD_SCOPES = Object.freeze({ spec: 'spec', detail: 'detail' });
// 编辑已有成员时不能改的：账号与运行方式（重启沿用原会话，要换请移除后重新添加）。
const EDIT_LOCKED_KEYS = Object.freeze(['codeagentAccount', 'companyProxyPick', 'cliApiProfileId', 'claudeProfile', 'codexProfile',
  'antigravityProfile', 'codeagentRunMode', 'cardRunMode']);

// 按打开方式给选项加只读与说明（纯函数，单测直接测）。
// lockPermission：true = 自动流程群（按完全放开）；'terminal' = 已绑定会话的 CodeAgent 终端成员（续接旧会话沿用开会话时的权限）。
function lockFields(fields, { mode = 'create', lockPermission = false } = {}) {
  return (fields || []).map(field => {
    // 讨论群只读成员：权限一栏已按实际写「只读」并锁住，不再盖成「按完全放开运行」之类的说明（负责人 #1269）。
    if (field.readOnlyMember) return field;
    if (mode === 'edit' && EDIT_LOCKED_KEYS.includes(field.key)) {
      return { ...field, disabled: true, hint: '要换账号或运行方式，请移除成员后重新添加。' };
    }
    if (lockPermission === 'terminal' && field.key === 'permissionMode' && !field.disabled) {
      return { ...field, disabled: true, hint: 'CodeAgent 终端续接旧会话时沿用开会话时的权限，重启换不了。要换权限请移除成员后重新添加。' };
    }
    if (lockPermission && lockPermission !== 'terminal' && field.key === 'permissionMode' && !field.disabled) {
      return { ...field, disabled: true, value: '', hint: '这个群由自动流程驱动、没人盯终端，成员按完全放行运行。' };
    }
    return field;
  });
}

// 模型下拉的值：网关（API 源）模型编成网关卡编号（gw:<模型> / gw@<源>:<模型>，renderer/launch-model-cards.js），其余就是模型名。
const GATEWAY_VALUE = /^gw(?:@([a-z0-9_]{1,24}))?:(.+)$/;
function decodeModelValue(value) {
  const m = GATEWAY_VALUE.exec(String(value ?? ''));
  return m ? { model: m[2], gatewayId: m[1] || 'default' } : { model: String(value ?? ''), gatewayId: '' };
}
// 与键顺序无关的比较（取消再勾回同一项不算改动）。
function sameDetail(a, b) {
  const norm = value => JSON.stringify(Object.keys(value || {}).sort().map(key => [key, value[key]]));
  return norm(a) === norm(b);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// 把弹窗里的取值写回成员规格（纯函数，单测直接测往返）。
// - spec 字段（模型、思考强度…）写顶层；换了模型就不再「跟随默认」。
// - detail 字段为空（''、false）表示「不指定，按群聊成员原来的默认」，从 detail 里删掉；detail 空了整个去掉。
// - 这次没有显示的字段（比如号池没读到时的账号）保留原值，不因为没画出来就被清掉。
function applyFieldValues(spec, fields, values) {
  const next = { ...(spec || {}) };
  const detail = { ...(spec && spec.detail && typeof spec.detail === 'object' ? spec.detail : {}) };
  for (const field of fields || []) {
    if (!Object.prototype.hasOwnProperty.call(values || {}, field.key)) continue;
    const raw = values[field.key];
    const value = field.type === 'check' ? raw === true : String(raw ?? '');
    if (field.scope === FIELD_SCOPES.detail) {
      if (value === '' || value === false) delete detail[field.key];
      else detail[field.key] = value;
      continue;
    }
    if (field.key === 'model') {
      // 用户换了下拉才动 API 源：选了某个源的模型就点名该源，选了非网关模型就去掉；没动保持原样（默认行为不变）。
      const picked = decodeModelValue(value);
      // 落在非默认命名源的模型（gw@<源>:…）走不了全局来源设置，没动下拉也要把源点名带上，否则加人时会改写全局设置。
      if (value !== String(field.value ?? '') || (picked.gatewayId && picked.gatewayId !== 'default')) {
        if (picked.gatewayId) next.companyGatewayId = picked.gatewayId;
        else delete next.companyGatewayId;
      }
      if (picked.model !== String(next.model ?? '')) next.followDefault = false;
      next.model = picked.model;
      continue;
    }
    if (field.key === 'mcpProfile' && value !== String(next.mcpProfile ?? '')) next.mcpProfileExplicit = true;
    next[field.key] = value;
  }
  if (Object.keys(detail).length) next.detail = detail;
  else delete next.detail;
  return next;
}

// 已改了几项（成员卡按钮上的小字）：只数 detail 里的显式选择。
function detailCount(spec) {
  return spec && spec.detail && typeof spec.detail === 'object' ? Object.keys(spec.detail).length : 0;
}

// 打开时各控件的值；保存时与之比较，得出用户这次实际改了哪些模型那一组字段。
function fieldValues(fields) {
  return Object.fromEntries((fields || []).map(field => [field.key, field.type === 'check' ? !!field.value : String(field.value ?? '')]));
}
function changedKeys(initial, spec, fields) {
  return (fields || []).filter(field => field.scope === FIELD_SCOPES.spec && !field.disabled)
    .filter(field => {
      if (!initial || !(field.key in initial)) return false;
      if (field.key === 'model') {
        const before = decodeModelValue(initial.model);
        return String(spec.model ?? '') !== before.model || (!!spec.companyGatewayId && spec.companyGatewayId !== before.gatewayId);
      }
      const now = field.type === 'check' ? spec[field.key] === true : String(spec[field.key] ?? '');
      return now !== initial[field.key];
    }).map(field => field.key);
}

function fieldHtml(field) {
  const id = `mdm-field-${field.key}`;
  const title = field.title ? ` title="${escapeHtml(field.title)}"` : '';
  const hint = field.hint ? `<small class="mdm-hint">${escapeHtml(field.hint)}</small>` : '';
  if (field.type === 'check') {
    return `<div class="mdm-field" data-field="${escapeHtml(field.key)}"><span class="mdm-label"${title}>${escapeHtml(field.label)}</span>`
      + `<span class="mdm-control"><label class="mdm-check"><input id="${id}" type="checkbox" data-key="${escapeHtml(field.key)}"${field.value ? ' checked' : ''}${field.disabled ? ' disabled' : ''}>`
      + ` ${escapeHtml(field.checkLabel || field.label)}</label>${hint}</span></div>`;
  }
  const options = (field.options || []).map(option => `<option value="${escapeHtml(option.value)}"${option.value === String(field.value ?? '') ? ' selected' : ''}`
    + `${option.disabled ? ' disabled' : ''}${option.title ? ` title="${escapeHtml(option.title)}"` : ''}>${escapeHtml(option.label)}</option>`).join('');
  return `<div class="mdm-field" data-field="${escapeHtml(field.key)}"><label class="mdm-label" for="${id}"${title}>${escapeHtml(field.label)}</label>`
    + `<span class="mdm-control"><select id="${id}" data-key="${escapeHtml(field.key)}"${field.disabled ? ' disabled' : ''}>${options}</select>${hint}</span></div>`;
}

// host：弹窗挂在哪个节点下。建群面板嵌在启动中心里时要挂在面板内部——挂到 body 上，
// 点弹窗会被启动中心当成「点了外面」而整个关掉。
function createMemberDetailModal({ document, ipcRenderer, controller, host }) {
  const wc = () => controller || (document.defaultView && document.defaultView.WorkspaceController);
  let overlay = null;
  let state = null;   // { kind, spec, fields, groups, tab, resolve, mode, meetingId, index }
  let keyListener = null;

  const canDismiss = () => !state?.busy && !state?.restarting;

  function ensure() {
    const parent = (typeof host === 'function' ? host() : host) || document.body;
    if (overlay && overlay.parentElement === parent && document.body.contains(overlay)) return overlay;
    if (overlay) { parent.appendChild(overlay); return overlay; }
    overlay = document.createElement('div');
    overlay.className = 'mdm-overlay';
    overlay.id = 'member-detail-modal';
    overlay.hidden = true;
    overlay.innerHTML = `
      <div class="mdm-dialog" role="dialog" aria-modal="true" aria-labelledby="mdm-title">
        <div class="mdm-header">
          <div class="mdm-heading"><span class="mdm-title" id="mdm-title">详细配置</span><small class="mdm-subtitle" id="mdm-subtitle"></small></div>
          <button type="button" class="mdm-close" aria-label="关闭">×</button>
        </div>
        <div class="mdm-tabs" role="tablist"></div>
        <div class="mdm-body"></div>
        <div class="mdm-footer">
          <span class="mdm-status" role="status" aria-live="polite"></span>
          <button type="button" class="mdm-secondary mdm-cancel">取消</button>
          <button type="button" class="mdm-primary mdm-save">保存</button>
        </div>
      </div>`;
    parent.appendChild(overlay);
    // 保存、重启进行中不让关；已保存后关掉返回新规格（×、遮罩、Esc 同一个守卫）。
    overlay.querySelector('.mdm-close').addEventListener('click', () => { if (canDismiss()) close(state?.saved ? state.spec : null); });
    overlay.querySelector('.mdm-cancel').addEventListener('click', () => { if (canDismiss()) close(state?.saved ? state.spec : null); });
    overlay.querySelector('.mdm-save').addEventListener('click', () => { void onPrimary(); });
    overlay.addEventListener('click', event => { if (event.target === overlay && canDismiss()) close(state?.saved ? state.spec : null); });
    overlay.querySelector('.mdm-body').addEventListener('change', onChange);
    return overlay;
  }

  function currentValues() {
    const values = {};
    overlay.querySelectorAll('.mdm-body [data-key]:not(:disabled)').forEach(input => {
      values[input.dataset.key] = input.type === 'checkbox' ? input.checked : input.value;
    });
    return values;
  }

  function compute(spec) {
    const result = wc().memberLaunchFields(state.kind, spec);
    // 建群、加成员时：因为别的选择变得不可选的详细配置项（例如 CodeAgent 切回卡片后权限档置灰）不再保留旧选择，
    // 免得看不见的值照样生效、还计入「已改 N 项」。编辑已有成员不动（锁住的项要原样保留）。
    if (state.mode !== 'edit' && spec && spec.detail) {
      const dropped = result.fields.filter(field => field.scope === FIELD_SCOPES.detail && field.disabled && field.key in spec.detail);
      if (dropped.length) {
        const detail = { ...spec.detail };
        for (const field of dropped) delete detail[field.key];
        state.spec = { ...spec };
        if (Object.keys(detail).length) state.spec.detail = detail; else delete state.spec.detail;
      }
    }
    state.fields = lockFields(result.fields, { mode: state.mode, lockPermission: state.lockPermission });
    state.groups = result.groups;
    if (!state.groups.some(group => group.id === state.tab)) state.tab = state.groups[0]?.id || 'model';
  }

  function paint() {
    const tabs = overlay.querySelector('.mdm-tabs');
    tabs.hidden = state.groups.length <= 1;
    tabs.innerHTML = state.groups.map(group => `<button type="button" role="tab" class="mdm-tab${group.id === state.tab ? ' selected' : ''}"`
      + ` data-tab="${escapeHtml(group.id)}" aria-selected="${group.id === state.tab ? 'true' : 'false'}">${escapeHtml(group.label)}</button>`).join('');
    tabs.querySelectorAll('[data-tab]').forEach(button => button.addEventListener('click', () => {
      state.spec = applyFieldValues(state.spec, state.fields, currentValues());
      state.tab = button.dataset.tab;
      paint();
    }));
    // 所有页签的控件都在 DOM 里（只隐藏非当前页），保存时一次读全。
    overlay.querySelector('.mdm-body').innerHTML = state.groups.map(group => `<div class="mdm-panel" role="tabpanel" data-panel="${escapeHtml(group.id)}"${group.id === state.tab ? '' : ' hidden'}>`
      + state.fields.filter(field => field.group === group.id).map(fieldHtml).join('') + '</div>').join('')
      || '<div class="mdm-empty">这种 AI 没有可以调的启动选项。</div>';
    // 已保存（编辑已有成员）：控件只读，不再造成「还能改」的错觉；要再改就关掉重开。
    if (state.saved) overlay.querySelectorAll('.mdm-body select, .mdm-body input').forEach(control => { control.disabled = true; });
    const save = overlay.querySelector('.mdm-save');
    const cancel = overlay.querySelector('.mdm-cancel');
    if (state.saved) {
      save.textContent = state.restarting ? '正在重启…' : state.restartFailed ? '重试重启' : '立即重启';
      save.disabled = !!state.restarting;
      save.hidden = !!state.restartDone || !!state.noRestart;
      cancel.textContent = state.restartDone || state.noRestart ? '完成' : '稍后重启';
      cancel.disabled = !!state.restarting;
    } else {
      save.hidden = false;
      save.textContent = state.busy ? '正在保存…' : state.mode === 'edit' ? '保存' : '确定';
      save.disabled = !!state.busy;
      cancel.textContent = '取消';
      cancel.disabled = !!state.busy;
    }
  }

  function setStatus(text, tone = '') {
    const el = overlay.querySelector('.mdm-status');
    el.textContent = text || '';
    el.dataset.tone = tone;
  }

  function onChange(event) {
    const key = event.target?.dataset?.key;
    if (!key || state.saved) return;
    const field = state.fields.find(item => item.key === key);
    state.spec = applyFieldValues(state.spec, state.fields, currentValues());
    if (field) { compute(state.spec); paint(); overlay.querySelector(`.mdm-body [data-key="${key}"]`)?.focus(); }
  }

  async function onPrimary() {
    if (!state || state.busy || state.restarting) return;
    if (state.saved) { void restartNow(); return; }
    state.spec = applyFieldValues(state.spec, state.fields, currentValues());
    if (state.mode !== 'edit') { close(state.spec); return; }
    state.busy = true; setStatus('正在保存…'); paint();
    try {
      const changed = changedKeys(state.initial, state.spec, state.fields);
      // 什么都没改：不发请求，也不给「立即重启」。
      if (!changed.length && sameDetail(state.spec.detail, state.initialDetail)) {
        state.saved = true; state.noRestart = true; state.restartDone = true;
        setStatus('没有改动，无需重启。', 'ok');
        return;
      }
      // 讨论群「可写」开关：不走改规格（主进程那边沿用原值），单独走 meeting-member:set-writable——同步会话只读标记并重启这位成员。
      const wantWritable = state.spec.detail?.memberWritable === true;
      const writableChanged = wantWritable !== (state.initialDetail?.memberWritable === true);
      const others = changed.filter(key => key !== 'memberWritable');
      const otherDetail = !sameDetail({ ...(state.spec.detail || {}), memberWritable: undefined }, { ...(state.initialDetail || {}), memberWritable: undefined });
      if (writableChanged && !others.length && !otherDetail) {
        setStatus(wantWritable ? '正在放开并重启这位成员…' : '正在改回只读并重启这位成员…');
        const res = await ipcRenderer.invoke('meeting-member:set-writable', { meetingId: state.meetingId, index: state.index, writable: wantWritable });
        if (!res || res.ok === false) throw new Error(res?.message || '没有设成');
        // 成员忙、暂时重启不了（needsRestart）：留着「立即重启」按钮（meeting-member:restart 按会话记录重建，只读标记已改好），
        // 不把用户关在没有按钮的弹窗里（复审 a1466b25c 新 P1-1）。
        state.saved = true; state.changed = []; state.noRestart = !res.needsRestart; state.restartDone = !res.needsRestart;
        state.initialDetail = { ...(state.initialDetail || {}), memberWritable: wantWritable || undefined };
        setStatus((res.note || '已设好。') + (res.needsRestart ? ' 等它这一轮说完，点下面的「立即重启」。' : ''), res.needsRestart ? 'warn' : 'ok');
        return;
      }
      const result = await ipcRenderer.invoke('meeting-member:update-spec', { meetingId: state.meetingId, index: state.index, spec: state.spec, changed });
      if (!result || !result.ok) throw new Error(result?.message || '保存失败');
      if (writableChanged) {
        const res = await ipcRenderer.invoke('meeting-member:set-writable', { meetingId: state.meetingId, index: state.index, writable: wantWritable });
        if (!res || res.ok === false) throw new Error(res?.message || '其他配置已保存，但讨论群权限没有设成');
        const detail = { ...(result.spec?.detail || {}) };
        if (wantWritable) detail.memberWritable = true; else delete detail.memberWritable;
        state.spec = { ...result.spec, kind: state.kind, detail };
        state.changed = others; state.saved = true; state.noRestart = !res.needsRestart; state.restartDone = !res.needsRestart;
        setStatus('其他配置已保存。' + (res.note || '') + (res.needsRestart ? ' 等它这一轮说完，点下面的「立即重启」。' : ''), res.needsRestart ? 'warn' : 'ok');
        return;
      }
      state.spec = { ...result.spec, kind: state.kind };
      state.changed = changed;
      state.saved = true;
      const restart = result.restart?.kind || 'overrides';
      // 按这位成员的后端说清楚什么时候生效；原生后端原地重启不换配置，不给「立即重启」。
      state.noRestart = restart === 'native' || restart === 'dormant';
      if (restart === 'dormant') state.restartDone = true;
      setStatus(restart === 'native' ? '已保存。这位成员是原生后端会话，原地重启不会换配置，新配置在它下次休眠后恢复时生效。'
        : restart === 'dormant' ? '已保存。这位成员已休眠，下次恢复时直接用新配置。'
        : changed.includes('model') ? '已保存。改模型要点「立即重启」才生效（对话记录保留）；运行方式和账号只对新加入的成员生效。'
        : '已保存，重启该成员后生效（对话记录保留）。运行方式和账号只对新加入的成员生效。', 'ok');
    } catch (error) {
      setStatus(`保存失败：${error && error.message || String(error)}。可以再点一次「保存」。`, 'error');
    } finally { state.busy = false; paint(); }
  }

  async function restartNow() {
    state.restarting = true; state.restartFailed = false; setStatus('正在重启该成员…'); paint();
    const started = Date.now();
    const tick = setInterval(() => { if (state?.restarting) setStatus(`正在重启该成员…已用 ${Math.round((Date.now() - started) / 1000)} 秒`); }, 1000);
    try {
      const result = await ipcRenderer.invoke('meeting-member:restart', { meetingId: state.meetingId, index: state.index, changed: state.changed || [] });
      if (result && result.unsupported) { state.noRestart = true; state.restartDone = true; setStatus(result.message, 'ok'); return; }
      if (!result || !result.ok) throw new Error(result?.message || '重启失败');
      state.restartDone = true;
      setStatus(result.note || '已重启，新配置已生效。', 'ok');
    } catch (error) {
      state.restartFailed = true;
      setStatus(`重启没有成功：${error && error.message || String(error)}。可以点「重试重启」，或稍后在成员会话里手动重启。`, 'error');
    } finally { clearInterval(tick); if (state) { state.restarting = false; paint(); } }
  }

  function close(result) {
    if (!overlay || !state) return;
    const { resolve } = state;
    state = null;
    overlay.hidden = true;
    if (keyListener) { document.defaultView.removeEventListener('keydown', keyListener, true); keyListener = null; }
    resolve(result);
  }

  // open({ kind, spec, title, subtitle, mode, meetingId, index }) -> Promise<新规格 | null>
  // mode='create'：只在本地改规格（建群、加成员前）；mode='edit'：保存即写回该群成员规格，并提供「立即重启」。
  async function open({ kind, spec = {}, title = '', subtitle = '', mode = 'create', meetingId = '', index = -1, onLoading, lockPermission = false } = {}) {
    if (state) close(null);
    ensure();
    // 点击即有反馈：读模型目录与号池时先把弹窗打开、显示「正在读取」。
    let resolveOpen;
    const done = new Promise(resolve => { resolveOpen = resolve; });
    state = { kind, spec: { ...spec, kind }, fields: [], groups: [], tab: 'model', resolve: resolveOpen, mode, meetingId, index, lockPermission };
    overlay.querySelector('#mdm-title').textContent = title || '详细配置';
    overlay.querySelector('#mdm-subtitle').textContent = subtitle || '与新建会话的选项一致；不改的项保持群聊成员默认。';
    overlay.querySelector('.mdm-tabs').innerHTML = '';
    overlay.querySelector('.mdm-body').innerHTML = '<div class="mdm-empty">正在读取可选项…</div>';
    setStatus('');
    overlay.hidden = false;
    const ownState = state;
    keyListener = event => {
      if (event.key !== 'Escape' || !state) return;
      event.stopPropagation();
      event.preventDefault();
      if (canDismiss()) close(state.saved ? state.spec : null);
    };
    document.defaultView.addEventListener('keydown', keyListener, true);
    if (typeof onLoading === 'function') onLoading(true);
    try {
      // 最多等 4 秒：读不到也按已有数据画出来，不让弹窗停在「正在读取」。
      const load = wc().loadMemberLaunchState ? wc().loadMemberLaunchState(kind) : Promise.resolve();
      await Promise.race([Promise.resolve(load).catch(() => {}), new Promise(resolve => setTimeout(resolve, 4000))]);
    } finally { if (typeof onLoading === 'function') onLoading(false); }
    if (state !== ownState) return done;
    try { compute(state.spec); state.initial = fieldValues(state.fields); state.initialDetail = { ...(state.spec.detail || {}) }; }
    catch (error) {
      overlay.querySelector('.mdm-body').innerHTML = `<div class="mdm-empty">可选项读取失败：${escapeHtml(error && error.message || String(error))}</div>`;
      return done;
    }
    paint();
    overlay.querySelector('.mdm-body select, .mdm-body input')?.focus();
    return done;
  }

  return { open, close: () => close(null), isOpen: () => !!state };
}

module.exports = { applyFieldValues, detailCount, changedKeys, fieldValues, lockFields, EDIT_LOCKED_KEYS, createMemberDetailModal, FIELD_SCOPES, decodeModelValue, sameDetail };
