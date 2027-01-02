'use strict';

const { KINDS } = require('./config-structured-primary');
const { AGENTS } = require('../core/agent-context-windows');

// 只跟踪需要点击保存的偏好。账号编辑器、授权字段和各自独立保存的模块不进入草稿。
const fields = new Map([
  ['model-unavailable-policy', 'sessionModelUnavailablePolicy', '会话原模型不可用时'],
  ['proxy', 'proxy', 'HTTP 代理'],
  ['card-font-size', 'cardFontSize', '卡片正文字号'],
  ['card-font-family', 'cardFontFamily', '卡片字体风格'],
  ['card-open-at-question', 'cardOpenAt', '打开时定位到最新提问'],
  ['card-selection-ask', 'cardSelectionAsk', '卡片选中文字后浮出问一下'],
  ['workspace-root', 'defaultWorkspaceRoot', '新建会话默认工作目录'],
  ['work-file-root', 'workFileRoot', 'Hub 工作文件根目录'],
  ['move-installed-tools', null, '把已装的工具也搬过去'],
  ['move-defer', null, '正在用的工具下次启动时再搬'],
  ['team-auto-approve', 'teamAutoApproveLeads', '负责人组队自动批准'],
  ['team-member-permission-mode', 'teamMemberPermissionMode', '群聊与组队成员权限模式'],
  ['notification-enabled', null, '当前会话通知'],
  ['notification-include-preview', 'notificationIncludePreview', '附带回答与成果快递'],
  ['notification-group-chats', 'notificationNotifyGroupChats', '群聊完成通知'],
  ['feishu-target', 'feishuTarget', '通知接收对象'],
  ['aliyun-enabled', 'aliyunMonitorEnabled', '在工作台监控服务器'],
  ['aliyun-label', 'aliyunMonitorLabel', '服务器显示名称'],
  ['aliyun-health-url', 'aliyunHealthUrl', '健康检查 URL'],
  ['aliyun-metrics-url', 'aliyunMetricsUrl', '指标 URL'],
  ['operations-restore-root', 'operationsRestoreRoot', 'Checkpoint 恢复目录'],
  ...KINDS.map(kind => ['structured-primary-' + kind, 'structuredPrimaryByKind', '结构化主通道 · ' + kind]),
  ...Object.entries(AGENTS).map(([key, name]) => ['window-' + key, 'agentContextWindows', '上下文窗口 · ' + name]),
].map(([id, key, title]) => ['cfg-' + id, { key, title }]));

function valueOf(el) {
  return el.type === 'checkbox' ? el.checked : el.value;
}

function writeValue(el, value) {
  if (el.type === 'checkbox') el.checked = value;
  else el.value = value;
}

// 跨页直接保留原控件。离开设置时仅在本次窗口中保留改过的值。
// 下次进入先取最新配置，再叠加草稿，不把上一次的未修改字段带回去。
function createDraft(document) {
  const baseline = new Map();
  const changed = new Map();
  const ownerOf = target => target && target.type + ':' + target.id;
  let owner;
  function update() {
    changed.clear();
    for (const [id, original] of baseline) {
      const el = document.getElementById(id);
      if (!el || el.disabled) continue;
      const value = valueOf(el);
      if (value !== original) changed.set(id, value);
    }
    return changed.size;
  }
  function start(target) {
    const next = ownerOf(target);
    if (next !== owner) changed.delete('cfg-notification-enabled');
    owner = next;
    baseline.clear();
    for (const id of fields.keys()) {
      const el = document.getElementById(id);
      // 计划进行中复选框暂时锁定；仍记住未勾选基线，取消/搬完后可在本页重新选择。
      if (!el || (el.disabled && id !== 'cfg-move-installed-tools')) continue;
      baseline.set(id, valueOf(el));
      if (changed.has(id)) writeValue(el, changed.get(id));
    }
    return update();
  }
  function reset() {
    for (const [id, value] of baseline) {
      const el = document.getElementById(id);
      if (el && !el.disabled) writeValue(el, value);
    }
    changed.clear();
  }
  function patch(config) {
    const result = {};
    for (const id of changed.keys()) {
      const { key } = fields.get(id);
      if (!key || !Object.hasOwn(config, key)) continue;
      if (key === 'structuredPrimaryByKind' || key === 'agentContextWindows') {
        const family = id.slice(key === 'agentContextWindows' ? 'cfg-window-'.length : 'cfg-structured-primary-'.length);
        (result[key] ||= {})[family] = config[key][family];
      } else result[key] = config[key];
    }
    return result;
  }
  return { changed, start, update, reset, patch, sameTarget: target => owner === ownerOf(target) };
}

// 用原有控件回放一次更改，不另写存储。异步模块与原来的保存错误提示仍走同一套事件。
const instant = new Set([
  'cfg-home-layout', 'cfg-ui-language', 'cfg-ui-zoom', 'cfg-ui-font-family', 'cfg-session-title-font',
  'cfg-boot-splash-frequency', 'cfg-composer-enter', 'cfg-codeagent-quota-placement',
  'cfg-session-details-usage', 'cfg-skill-market', 'cfg-roundtable-gate', 'cfg-fail-notice', 'cfg-approval-chime', 'cfg-community-offline',
  'cfg-notify-mode', 'cfg-codeagent-cli-notify', 'cfg-hub-pet-enabled', 'cfg-hub-pet-mode', 'cfg-hub-pet-role',
]);
const resetTargets = { zoomPercent: 'cfg-ui-zoom', uiFont: 'cfg-ui-font-family', sessionTitleFontSize: 'cfg-session-title-font' };

function bindUndo(document, modal, undo) {
  let previous = new WeakMap();
  let replay = null, timer;
  const hide = () => { clearTimeout(timer); undo.hidden = true; replay = null; };
  const remember = el => { if (el) previous.set(el, valueOf(el)); };
  let prevRailMode = null;
  const currentRailMode = () => modal.querySelector('input[name="cfg-rail-mode"]:checked')?.value || null;
  const init = () => {
    hide();
    previous = new WeakMap();
    for (const id of instant) remember(document.getElementById(id));
    prevRailMode = currentRailMode();
  };
  const offer = fn => {
    hide();
    replay = fn;
    undo.querySelector('span').textContent = '更改即时生效';
    undo.hidden = false;
    timer = setTimeout(hide, 6000);
  };
  // 动态生成的桌宠等选项，在用户动手前才有可靠的当前值。
  for (const name of ['pointerdown', 'focusin', 'keydown']) {
    modal.addEventListener(name, e => {
      const el = e.target;
      if (el?.name === 'cfg-rail-mode' || el?.closest?.('#cfg-rail-mode')) prevRailMode = currentRailMode();
      if (instant.has(el.id) || el.matches?.('[data-bg-id], select[data-bg], input[data-bg="mode"]')) remember(el);
    }, true);
  }
  function offerField(el, before) {
    if (!el) return;
    if (el.name === 'cfg-rail-mode' && el.checked) {
      const beforeMode = prevRailMode;
      const afterMode = el.value;
      prevRailMode = afterMode;
      if (!beforeMode || beforeMode === afterMode) return;
      offer(() => {
        const target = modal.querySelector('input[name="cfg-rail-mode"][value="' + beforeMode + '"]');
        if (!target || target.disabled) return false;
        if (currentRailMode() !== afterMode) return true;
        target.checked = true;
        prevRailMode = beforeMode;
        target.dispatchEvent(new document.defaultView.Event('change', { bubbles: true }));
        return true;
      });
      return;
    }
    if (before === undefined || before === valueOf(el)) return;
    const after = valueOf(el);
    remember(el);
    const bgId = el.dataset.bgId, bg = el.dataset.bg;
    offer(() => {
      // 后台功能保存时会重绘控件，需要取新节点。
      const target = bgId ? modal.querySelector('[data-bg-id="' + bgId + '"]')
        : bg ? modal.querySelector('[data-bg="' + bg + '"]') : el;
      if (!target?.isConnected || target.disabled) return false;
      if (valueOf(target) !== after) return true;
      writeValue(target, before);
      remember(target);
      target.dispatchEvent(new document.defaultView.Event(target.type === 'range' ? 'input' : 'change', { bubbles: true }));
      return true;
    });
  }
  modal.addEventListener('change', e => offerField(e.target, previous.get(e.target)), true);
  modal.addEventListener('click', e => {
    const el = e.target.closest('[data-setting-action], [data-appearance-reset]');
    if (!el) return;
    const field = document.getElementById(resetTargets[el.dataset.appearanceReset] || '');
    if (field) {
      const before = valueOf(field);
      // 原按钮在目标阶段重绘。真实鼠标事件中，捕获阶段的微任务可能早于按钮回调。
      el.addEventListener('click', () => offerField(field, before), { once:true });
    } else if (['options-compact-rail', 'options-rail-wide'].includes(el.dataset.settingAction)) {
      const before = el.getAttribute('aria-checked');
      const selector = '[data-setting-action="' + el.dataset.settingAction + '"]';
      offer(() => {
        const current = modal.querySelector(selector);
        if (!current || current.disabled) return false;
        if (current.getAttribute('aria-checked') !== before) current.click();
        return true;
      });
    }
  }, true);
  undo.querySelector('button').addEventListener('click', () => {
    if (replay?.()) hide();
    else undo.querySelector('span').textContent = '设置正在更新，请稍后重试';
  });
  return { init, hide };
}

function mountSettingsChanges(document, preview) {
  const modal = document.getElementById('config-modal');
  const content = modal.querySelector?.('.config-modal-content');
  const actions = content?.querySelector('.config-modal-actions');
  if (!actions) return null;
  const get = id => document.getElementById(id);
  const draft = createDraft(document);
  const review = document.createElement('button');
  review.type = 'button';
  review.id = 'cfg-changes-review';
  review.setAttribute('aria-controls', 'cfg-changes-list');
  actions.prepend(review);
  const list = document.createElement('div');
  list.id = 'cfg-changes-list';
  const undo = document.createElement('div');
  undo.id = 'cfg-instant-undo';
  undo.setAttribute('role', 'status');
  undo.innerHTML = '<span>更改即时生效</span><button type="button">撤销</button>';
  list.hidden = undo.hidden = actions.hidden = true;
  content.append(list, undo);
  const instantUndo = bindUndo(document, modal, undo);
  const message = get('config-save-msg');
  get('config-cancel').textContent = '放弃更改';
  get('config-save').textContent = '保存更改';

  function fold() {
    review.setAttribute('aria-expanded', 'false');
    list.hidden = true;
  }
  function refresh() {
    fold();
    const count = draft.update();
    actions.hidden = !count;
    modal.dataset.cfgDirty = String(count > 0);
    review.textContent = count + ' 项待保存 · 查看更改';
    message.style.display = 'none';
  }
  function start(target, { previewDraft = true } = {}) {
    if (draft.start(target) && previewDraft) preview();
    require('./config-context-windows').refresh(document);
    refresh();
    instantUndo.init();
  }
  function discard() {
    draft.reset();
    require('./config-context-windows').refresh(document);
    preview();
    refresh();
  }
  function close() {
    fold();
    instantUndo.hide();
  }
  function onEdit(e) {
    if (!fields.has(e.target.id)) return;
    if (e.target.id === 'cfg-work-file-root') get('cfg-work-file-root-status').textContent = '';
    refresh();
  }
  modal.addEventListener('input', onEdit);
  modal.addEventListener('change', onEdit);
  modal.addEventListener('click', e => {
    if (!list.hidden && !list.contains(e.target) && e.target !== review) fold();
  }, true);
  review.addEventListener('click', () => {
    if (!list.hidden) return fold();
    instantUndo.hide();
    list.replaceChildren();
    for (const id of draft.changed.keys()) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = fields.get(id).title;
      button.addEventListener('click', () => {
        fold();
        const field = get(id);
        document.defaultView?.__hubSettingsTabs?.reveal(field);
        field?.focus();
      });
      list.appendChild(button);
    }
    review.setAttribute('aria-expanded', 'true');
    list.hidden = false;
  });
  return {
    start, refresh, close, discard,
    has: id => draft.changed.has(id),
    sameTarget: draft.sameTarget,
    patch: draft.patch,
    saved(target) { draft.changed.clear(); start(target); },
    foldList() { if (list.hidden) return false; fold(); review.focus(); return true; },
  };
}

module.exports = { createDraft, mountSettingsChanges };
