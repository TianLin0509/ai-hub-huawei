'use strict';
// 启动中心「AI 群聊」记住上次的选择（2026-12-02 同事需求：启动中心每个可选点都默认沿用上次）。
// 不记：群聊标题（每次都是新话题）。只在群聊真的建成后才记。
// 恢复时逐项校验：成员类型被发行版禁用或确认没装的去掉；一个都不剩就当没记过，走原来的默认成员；
// 模型不在清单里由调用方的 resolveSessionTuning 回落默认；目录不在了由调用方退回默认工作目录。
const STORAGE_KEY = 'hub.launch.lastGroup.v1';
const WORKSPACE_MODES = ['default', 'scratch', 'existing'];
// 群聊模式（终版 F2，2026-12-10）：讨论群 / 开发模式 / 负责人模式。旧记录没有这一项时按负责人开关推断。
const GROUP_MODES = ['talk', 'dev', 'lead'];
const MEMBER_FIELDS = ['effort', 'mcpProfile', 'codexSpeedTier', 'deepseekRoute'];

function cleanMember(spec) {
  if (!spec || typeof spec !== 'object' || typeof spec.kind !== 'string' || !spec.kind) return null;
  // 显式选了空模型（公司版「沿用本机 CLI 配置」的 id 就是空串）也要记住，不能当成跟随默认。
  const member = { kind: spec.kind, followDefault: spec.followDefault === true || (spec.followDefault !== false && !spec.model) };
  if (!member.followDefault) member.model = typeof spec.model === 'string' ? spec.model : '';
  for (const key of MEMBER_FIELDS) if (typeof spec[key] === 'string' && spec[key]) member[key] = spec[key];
  if (typeof spec.fastMode === 'boolean') member.fastMode = spec.fastMode;
  return member;
}

function cleanWorkspace(value) {
  const mode = value && WORKSPACE_MODES.includes(value.mode) ? value.mode : 'default';
  if (mode !== 'existing') return { mode };
  const path = value.workspace && typeof value.workspace.path === 'string' ? value.workspace.path : '';
  if (!path) return { mode: 'default' };
  return { mode, workspace: { path, label: String(value.workspace.label || '') } };
}

function remember(storage, { members, workspaceMode, workspace, sceneHint, orchestration, groupMode, now = Date.now() } = {}) {
  const list = (Array.isArray(members) ? members : []).map(cleanMember).filter(Boolean);
  if (!list.length) return null;
  const record = {
    members: list,
    workspace: cleanWorkspace({ mode: workspaceMode, workspace }),
    sceneHint: typeof sceneHint === 'string' ? sceneHint : '',
    orchestration: orchestration === true,
    groupMode: GROUP_MODES.includes(groupMode) ? groupMode : (orchestration === true ? 'lead' : 'talk'),
    savedAt: Number(now) || 0,
  };
  try { storage?.setItem(STORAGE_KEY, JSON.stringify(record)); } catch { /* 存不了就下次用默认 */ }
  return record;
}

function recall(storage) {
  try {
    const raw = JSON.parse(storage?.getItem(STORAGE_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return null;
    const members = (Array.isArray(raw.members) ? raw.members : []).map(cleanMember).filter(Boolean);
    return {
      members,
      workspace: cleanWorkspace(raw.workspace),
      sceneHint: typeof raw.sceneHint === 'string' ? raw.sceneHint : '',
      orchestration: raw.orchestration === true,
      groupMode: GROUP_MODES.includes(raw.groupMode) ? raw.groupMode : (raw.orchestration === true ? 'lead' : 'talk'),
      savedAt: Number(raw.savedAt) || 0,
    };
  } catch { return null; } // 写坏了当没记过
}

// 记住的成员里还能用的：allowed(kind) 为发行版与界面允许的类型；available(kind) === false（确认没装）的去掉。
// 一个都不剩返回 null，调用方走原来的默认成员。
function usableMembers(record, { allowed = () => true, available = () => null } = {}) {
  const list = (record && Array.isArray(record.members) ? record.members : [])
    .filter(member => allowed(member.kind) && available(member.kind) !== false);
  return list.length ? list.map(member => ({ ...member })) : null;
}

function forget(storage) { try { storage?.removeItem(STORAGE_KEY); } catch { /* 无所谓 */ } }

module.exports = { STORAGE_KEY, remember, recall, usableMembers, forget };
