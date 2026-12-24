'use strict';
// 启动中心「AI 群聊」记住上次的选择（2026-12-02 同事需求：启动中心每个可选点都默认沿用上次）。
// 不记：群聊标题（每次都是新话题）。只在群聊真的建成后才记。
// 恢复时逐项校验：成员类型被发行版禁用或确认没装的去掉；一个都不剩就当没记过，走原来的默认成员；
// 模型不在清单里由调用方的 resolveSessionTuning 回落默认；目录不在了由调用方退回默认工作目录。
const STORAGE_KEY = 'hub.launch.lastGroup.v1';
const WORKSPACE_MODES = ['default', 'scratch', 'existing'];
// 群聊模式（E7，2026-12-11）：讨论群已取消，只剩开发模式（全部权限）/ 负责人模式。
// 旧记录里的讨论群（talk）或没有这一项的，按负责人开关推断：开着是负责人模式，否则开发模式。
const GROUP_MODES = ['dev', 'lead'];
const modeOf = (groupMode, orchestration) => (groupMode === 'lead' || (!GROUP_MODES.includes(groupMode) && orchestration === true) ? 'lead' : 'dev');
const MEMBER_FIELDS = ['effort', 'mcpProfile', 'codexSpeedTier', 'deepseekRoute'];

function cleanMember(spec) {
  if (!spec || typeof spec !== 'object' || typeof spec.kind !== 'string' || !spec.kind) return null;
  // 显式选了空模型（公司版「沿用本机 CLI 配置」的 id 就是空串）也要记住，不能当成跟随默认。
  const member = { kind: spec.kind, followDefault: spec.followDefault === true || (spec.followDefault !== false && !spec.model) };
  if (!member.followDefault) member.model = typeof spec.model === 'string' ? spec.model : '';
  for (const key of MEMBER_FIELDS) if (typeof spec[key] === 'string' && spec[key]) member[key] = spec[key];
  // 点名的 API 来源 / 账号只记编号，不记密钥。不记的话，再开时会按同名模型落到别的线路上（398）。
  if (/^[a-z0-9_]{1,24}$/.test(String(spec.companyGatewayId || ''))) member.companyGatewayId = String(spec.companyGatewayId);
  else if (/^[A-Za-z0-9_-]{1,64}$/.test(String(spec.detail?.cliApiProfileId || ''))) member.detail = { cliApiProfileId: String(spec.detail.cliApiProfileId) };
  if (spec.effortExplicit === true) member.effortExplicit = true;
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
    groupMode: modeOf(groupMode, orchestration),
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
      groupMode: modeOf(raw.groupMode, raw.orchestration === true),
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
