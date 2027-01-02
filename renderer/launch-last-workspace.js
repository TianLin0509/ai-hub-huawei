'use strict';
// 启动中心记住上次用的工作目录（用户反馈：每次新建都要重新选目录，默认目录还在快满的 C 盘）。
// 只在真的建成会话后才记；目录已经不在时退回默认工作目录，不打扰用户。
const STORAGE_KEY = 'hub.launch.lastWorkspace.v1';
const DEFAULT_ROOT_SEEN_KEY = 'hub.launch.lastDefaultRoot.v1';

function normalizeRoot(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function remember(storage, { mode, workspace } = {}) {
  const record = mode === 'existing' && workspace?.path
    ? { mode: 'existing', workspace: { path: String(workspace.path), name: String(workspace.name || '') } }
    : mode === 'scratch' ? { mode: 'scratch' } : { mode: 'default' };
  try { storage?.setItem(STORAGE_KEY, JSON.stringify(record)); } catch { /* 存不了就下次重选 */ }
  return record;
}

function recall(storage) {
  try {
    const record = JSON.parse(storage?.getItem(STORAGE_KEY) || 'null');
    if (record?.mode === 'existing' && typeof record.workspace?.path === 'string' && record.workspace.path) return record;
    if (record?.mode === 'scratch') return { mode: 'scratch' };
  } catch { /* 写坏了当没记过 */ }
  return null;
}

function forget(storage) { try { storage?.removeItem(STORAGE_KEY); } catch { /* 无所谓 */ } }

// 用户在设置里修改「新建会话默认工作目录」时：清掉旧的「上次工作目录」覆盖，
// 让下一次打开启动中心立即落到新设的默认目录（修 #3251）；留空则沿用原行为。
function onDefaultRootChanged(storage, nextRoot = '') {
  const cleaned = normalizeRoot(nextRoot);
  try { storage?.setItem(DEFAULT_ROOT_SEEN_KEY, cleaned); } catch { /* 无所谓 */ }
  forget(storage);
  return cleaned;
}

function resolveInitialWorkspace({ requestedWorkspace = null, storage = null, configuredDefaultRoot = '', configuredDefaultRootKnown = true } = {}) {
  if (requestedWorkspace && typeof requestedWorkspace.path === 'string' && requestedWorkspace.path) {
    return { mode: 'existing', workspace: { ...requestedWorkspace }, rememberedPath: '', defaultRootChanged: false };
  }
  if (configuredDefaultRootKnown) {
    const configured = normalizeRoot(configuredDefaultRoot);
    let lastSeen = '';
    try { lastSeen = normalizeRoot(storage?.getItem(DEFAULT_ROOT_SEEN_KEY) || ''); } catch { lastSeen = ''; }
    if (configured && configured !== lastSeen) {
      try { storage?.setItem(DEFAULT_ROOT_SEEN_KEY, configured); } catch { /* 无所谓 */ }
      forget(storage);
      return { mode: 'default', workspace: null, rememberedPath: '', defaultRootChanged: true };
    }
    if (!configured && lastSeen) {
      try { storage?.setItem(DEFAULT_ROOT_SEEN_KEY, ''); } catch { /* 无所谓 */ }
    }
  }
  const remembered = recall(storage);
  if (remembered?.mode === 'existing' && remembered.workspace?.path) {
    return { mode: 'existing', workspace: remembered.workspace, rememberedPath: remembered.workspace.path, defaultRootChanged: false };
  }
  if (remembered?.mode === 'scratch') {
    return { mode: 'scratch', workspace: null, rememberedPath: '', defaultRootChanged: false };
  }
  return { mode: 'default', workspace: null, rememberedPath: '', defaultRootChanged: false };
}

module.exports = { STORAGE_KEY, DEFAULT_ROOT_SEEN_KEY, remember, recall, forget, onDefaultRootChanged, resolveInitialWorkspace };
