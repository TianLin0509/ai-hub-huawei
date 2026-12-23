'use strict';
// 启动中心 F1「最近配置」与「快速启动」的记录（2026-12-09）：每建成一个会话记一条，最多 50 条，同一组配置只留最新一条。
// 记录只存可安全套回的选择（AI、模型、思考强度、MCP、权限、运行方式、工作目录、负责人）
// 和公司模型用哪个号（只存本机号池里的代号，同一台电脑的 localStorage 本来就记着它），不存账号名、key 或远程地址。
// 纯函数 + localStorage 读写，单测见 tests/unit-launch-f1-history.test.js。

const { normalizeTaskMode, supportsTaskMode } = require('../core/task-mode');
const { taskModeLabel } = require('./launch-task-mode');
const STORAGE_KEY = 'hub.launch.f1History.v1';
const DEFAULTS_KEY = 'hub.launch.f1Defaults.v1';
const LIMIT = 50;
const FIELDS = ['kind', 'kindLabel', 'model', 'modelLabel', 'modelSource', 'modelTouched', 'companyPick', 'companyAccount', 'codeagentRoute', 'codeagentFollowCli', 'codeagentTools',
  'effort', 'mcpProfile', 'mcpLabel', 'fastMode', 'codexSpeedTier', 'deepseekRoute', 'permission', 'permissionLabel', 'runMode',
  'workspaceMode', 'workspace', 'workspacePath', 'leadSid'];

function clean(record) {
  if (!record || typeof record !== 'object' || typeof record.kind !== 'string' || !record.kind) return null;
  const out = {};
  for (const key of FIELDS) {
    const value = record[key];
    if (value === undefined || value === null || value === '') continue;
    if (key === 'workspace') {
      if (value && typeof value.path === 'string' && value.path) out.workspace = { path: value.path, ...(value.tier ? { tier: String(value.tier) } : {}) };
      continue;
    }
    if (key === 'companyPick' || key === 'codeagentRoute') {
      if (typeof value === 'object') out[key] = JSON.parse(JSON.stringify(value));
      continue;
    }
    out[key] = typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value;
  }
  const taskMode = normalizeTaskMode(record.taskMode);
  if (taskMode && supportsTaskMode(record.kind)) out.taskMode = taskMode;
  // 远程（SSH）只管一次，不记成可重放的运行方式。
  if (out.runMode === 'remote') delete out.runMode;
  out.at = Number.isFinite(record.at) ? record.at : Date.now();
  return out;
}

// 同一组配置的判据：AI + 模型（含来源）+ 权限 + 运行方式 + MCP + 工作目录。时间、标签文字不参与。
function signature(record) {
  if (!record) return '';
  const pick = record.companyPick ? [record.companyPick.source, record.companyPick.gatewayId, record.companyPick.profileId, record.companyPick.model].join('/') : '';
  const dir = record.workspaceMode === 'existing' ? String(record.workspace?.path || '').toLowerCase() : record.workspaceMode || '';
  return [record.kind, record.model || '', pick, record.effort || '', record.permission || '', record.runMode || '', record.mcpProfile || '', dir, record.leadSid || '', normalizeTaskMode(record.taskMode)].join('|');
}

function parse(raw) {
  try {
    const list = JSON.parse(raw || '[]');
    return Array.isArray(list) ? list.map(clean).filter(Boolean).slice(0, LIMIT) : [];
  } catch { return []; }
}

function list(storage) {
  try { return parse(storage && storage.getItem(STORAGE_KEY)); } catch { return []; }
}

function readDefaults(storage) {
  try { return JSON.parse(storage.getItem(DEFAULTS_KEY) || '{}') || {}; } catch { return {}; }
}

function add(storage, record) {
  const item = clean(record);
  if (!item) return list(storage);
  const sig = signature(item);
  const next = [item, ...list(storage).filter(old => signature(old) !== sig)].slice(0, LIMIT);
  try { storage && storage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* 存不下时只影响最近配置 */ }
  return next;
}

function last(storage) { return list(storage)[0] || null; }

function clear(storage) { try { storage && storage.removeItem(STORAGE_KEY); } catch { /* ignore */ } }

function shortPath(value, max = 36) {
  const text = String(value || '');
  if (text.length <= max) return text;
  const parts = text.split(/[\\/]/).filter(Boolean);
  const tail = parts.slice(-2).join('\\');
  return tail.length + 4 <= max ? '…\\' + tail : '…' + text.slice(-(max - 1));
}

function folderName(record) {
  if (!record) return '';
  if (record.workspaceMode === 'scratch') return '临时目录';
  if (record.workspaceMode !== 'existing') return '默认工作目录';
  const parts = String(record.workspace?.path || record.workspacePath || '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || '工作目录';
}

const RUN_LABELS = { serve: '卡片视图', pty: '终端视图', remote: '远程（SSH）' };

// 快速条与最近配置的显示文字。short：一行摘要；full：悬停看的完整配置（多行）。
function describe(record, { full = false } = {}) {
  if (!record) return '';
  const model = record.modelLabel || record.model || '默认模型';
  const run = RUN_LABELS[record.runMode] || '';
  const mcp = record.mcpLabel || '';
  const mode = taskModeLabel(record.taskMode);
  if (!full) {
    return [record.kindLabel || record.kind, model, mode, folderName(record), run, record.permissionLabel || '', mcp].filter(Boolean).join(' · ');
  }
  const when = record.at ? new Date(record.at) : null;
  const pad = n => String(n).padStart(2, '0');
  const lines = [
    `Agent：${record.kindLabel || record.kind}`,
    `模型：${model}${record.modelSource ? `（${record.modelSource}）` : ''}`,
    mode ? `任务模式：${mode}` : '',
    `工作目录：${record.workspaceMode === 'existing' ? (record.workspace?.path || record.workspacePath || '') : folderName(record)}`,
    run ? `运行方式：${run}` : '',
    record.permissionLabel ? `权限模式：${record.permissionLabel}` : '',
    mcp ? `MCP 工具：${mcp}` : '',
    record.leadSid ? '所属负责人：已指定' : '',
    when ? `时间：${when.getMonth() + 1}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

// 最近配置的小标签：模型 · 目录名 · 权限，短到一行能放 2–3 个。
function chipText(record) {
  if (!record) return '';
  return [record.modelLabel || record.kindLabel || record.kind, taskModeLabel(record.taskMode), folderName(record), record.permissionLabel || ''].filter(Boolean).join(' · ');
}

module.exports = { STORAGE_KEY, DEFAULTS_KEY, readDefaults, LIMIT, clean, signature, list, add, last, clear, describe, chipText, folderName, shortPath, RUN_LABELS };
