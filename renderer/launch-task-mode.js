'use strict';

const { normalizeTaskMode, supportsTaskMode } = require('../core/task-mode');

const LABELS = { lean: '精简', standard: '标准', native: '原生' };
const taskModeLabel = mode => LABELS[normalizeTaskMode(mode)] || '';

// 每次打开启动中心独立保存各外壳的临时选择。只有显式设为默认才改变下次新建的初值。
function createTaskModeSelection({ defaults = {}, recent = [], lastTuning = {}, storage } = {}) {
  const choices = new Map();
  // Snapshot only the old kinds at upgrade. A one-off choice can displace
  // older history but must not migrate the user's default on the next open.
  const seenMode = new Set(recent.filter(r => normalizeTaskMode(r.taskMode)).map(r => r.kind));
  let legacy = new Set(Object.keys(lastTuning).filter(k => supportsTaskMode(k) && !seenMode.has(k)));
  for (const r of recent) if (supportsTaskMode(r.kind) && !normalizeTaskMode(r.taskMode)) legacy.add(r.kind);
  const key = 'hub.launch.legacyTaskKinds.v2';
  try {
    const stored = JSON.parse(storage?.getItem(key) || 'null');
    if (Array.isArray(stored)) legacy = new Set(stored.filter(supportsTaskMode));
    else {
      // v1 拍快照时五个新入口还不能选档，升级只补这些入口的旧偏好。
      const previous = JSON.parse(storage?.getItem('hub.launch.legacyTaskKinds.v1') || 'null');
      if (Array.isArray(previous)) {
        const extra = [...legacy].filter(k => k === 'hermes' || require('../core/acp-cli-families').isAcpCliKind(k));
        legacy = new Set([...previous.filter(supportsTaskMode), ...extra]);
      }
      storage?.setItem(key, JSON.stringify([...legacy]));
    }
  } catch { /* Disabled storage: keep the in-memory choice for this opening. */ }
  function initial(kind, hubDefaults = {}, defaultModels = {}) {
    if (!supportsTaskMode(kind)) return undefined;
    const saved = (typeof defaults === 'function' ? defaults() : defaults)[kind] || hubDefaults[kind];
    if (saved) return normalizeTaskMode(saved.taskMode);
    // 早期用户只保存过模型，对应 models.defaults，未必有整组 launch.defaults。
    return legacy.has(kind) || defaultModels[kind] ? '' : 'lean';
  }
  function current(kind, hubDefaults, defaultModels) {
    return choices.has(kind) ? choices.get(kind) : initial(kind, hubDefaults, defaultModels);
  }
  function pick(kind, mode) {
    // 原生是一条独立的终端启动路径，仅本次生效，不写入卡片策略或最近默认。
    const value = kind === 'codeagent' && mode === 'native' ? mode : normalizeTaskMode(mode);
    if (!supportsTaskMode(kind) || !value) return false;
    choices.set(kind, value);
    return true;
  }
  function restore(kind, record) {
    // 没有字段的旧记录也要覆盖本次手选和新默认。空串只用于显示，创建时省略该字段。
    if (supportsTaskMode(kind)) choices.set(kind, normalizeTaskMode(record.taskMode));
  }
  return { initial, current, pick, restore };
}

function mountTaskMode(row, onPick) {
  row.r.hidden = true;
  row.c.innerHTML = '<div class="tm-actions" role="group" aria-label="任务模式"></div><span class="tm-note" aria-live="polite"></span>';
  const group = row.c.querySelector('.tm-actions');
  const note = row.c.querySelector('.tm-note');
  const icons = { native: 'M3 5h18v14H3z M6 9l3 3-3 3 M12 15h5', lean: 'M14 2 4 14h7l-1 8 10-12h-7z', standard: 'M21 11v1a9 9 0 1 1-5.3-8.2 M8 11.5l4 4 9-11' };
  const buttons = Object.keys(LABELS).map(mode => {
    const button = group.ownerDocument.createElement('button');
    button.type = 'button';
    button.className = 'tm-pick';
    button.dataset.mode = mode;
    button.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="' + icons[mode] + '"/></svg><b>' + LABELS[mode] + '</b><small>' + (mode === 'native' ? 'CLI' : mode === 'lean' ? '响应优先' : '完成优先') + '</small>';
    button.addEventListener('click', event => { event.stopPropagation(); onPick(mode); });
    group.append(button);
    return button;
  });
  return ({ taskMode, submitting, kind, remote, guard }) => {
    row.r.hidden = taskMode == null;
    if (row.r.hidden) return;
    for (const button of buttons) {
      const native = button.dataset.mode === 'native';
      button.hidden = native && (kind !== 'codeagent' || !!remote);
      button.disabled = !!submitting || (native && !!guard);
      if (native) button.title = guard ? '已选工作目录限制，请先在更多设置中核对该选项。' : '使用本机 CodeAgent 的账号、模型、工具和权限，直接在终端交互。';
      button.setAttribute('aria-pressed', String(button.dataset.mode === taskMode));
    }
    const text = taskMode === 'native' ? '在终端直接使用本机 CodeAgent。'
      : taskMode === 'lean' ? '直接给结果，保留模型、工具和权限设置。'
      : taskMode === 'standard' ? '适合跨文件修改，按任务要求逐项核对结果。' : '沿用原配置。选择模式只影响这次新建。';
    if (note.textContent !== text) note.textContent = text;
  };
}

module.exports = { createTaskModeSelection, taskModeLabel, mountTaskMode };
