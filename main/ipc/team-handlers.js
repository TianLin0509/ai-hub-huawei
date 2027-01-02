'use strict';
// 负责人组队的界面接口（2026-11-01）：列团队、用户批准或驳回招人计划。
// 批准只从这里进来——会话里的模型只能提交计划，不能自己批准。
function registerTeamIpc(ipcMain, getService) {
  const call = fn => async (_event, args = {}) => {
    const service = getService();
    if (!service) return { ok: false, error: '组队服务尚未就绪' };
    try { return { ok: true, result: await fn(service, args || {}) }; }
    catch (error) { return { ok: false, error: error.message }; }
  };
  ipcMain.handle('team:list', call(s => s.listTeams()));
  // 事项黑板（core/team-board.js）：用户在负责人进展条上拍板后记成共识、「收尾本轮」。只接界面传来的结构化选择。
  ipcMain.handle('team:board-record', call((s, a) => s.boardRecord({ leadSid: String(a.leadSid || ''), items: Array.isArray(a.items) ? a.items.slice(0, 16) : [], by: a.by === 'manual' ? 'manual' : 'user' })));
  ipcMain.handle('team:board-close', call((s, a) => s.boardClose({ leadSid: String(a.leadSid || '') })));
  ipcMain.handle('team:accounts', call(s => s.accounts()));
  ipcMain.handle('team:decide', call((s, a) => s.decide({
    leadSid: String(a.leadSid || ''), planId: String(a.planId || ''), approve: a.approve === true,
    note: String(a.note || ''), edits: Array.isArray(a.edits) ? a.edits.slice(0, 16) : null,
  })));
  // 启动中心「负责人」下拉与用户手动加成员（来源 22dff5bd）。
  ipcMain.handle('team:lead-options', call(s => s.leadOptions()));
  // 新建负责人统筹时可选的本机已配置工具（CodeAgent 默认，附带已就绪的 Claude Code / Codex / DSH）。
  ipcMain.handle('team:lead-kinds', call(s => (typeof s.leadKinds === 'function' ? s.leadKinds() : s.memberKinds())));
  // 哪些后端建的会话能挂到负责人名下（R58b 成员后端判定，main/team/service.js memberBackendIssue）。
  ipcMain.handle('team:member-kinds', call(s => s.memberKinds()));
  ipcMain.handle('team:attach-member', call((s, a) => s.attachMember({
    leadSid: String(a.leadSid || ''), sessionId: String(a.sessionId || ''), task: String(a.task || ''), title: String(a.title || '').slice(0, 80),
  })));
  // 多级负责人树（侧栏三级、五态、右键挂接/移顶层/新建负责人）：用户在界面操作不限子树，成环和超过 3 级由组队服务拒绝。
  // 树有变化时组队服务照旧广播 team:changed，侧栏收到后重拉 team:tree；不新增定时器或轮询。
  const sids = raw => (Array.isArray(raw) ? raw : String(raw || '').split(/[,，\s]+/)).map(x => String(x || '').trim()).filter(Boolean).slice(0, 20);
  ipcMain.handle('team:tree', call((s, a) => s.teamTree(a.rootSid ? { rootSid: String(a.rootSid) } : {})));
  ipcMain.handle('team:attach-sessions', call((s, a) => s.attachSessions({ parentSid: String(a.parentSid || ''), sids: sids(a.sids), by: 'ui' })));
  ipcMain.handle('team:detach-session', call((s, a) => s.detachSession({ sid: String(a.sid || '') })));
  ipcMain.handle('team:create-parent', call((s, a) => s.createParent({
    title: String(a.title || '').slice(0, 80), goal: String(a.goal || ''), sids: sids(a.sids), by: 'ui', ...(a.cwd ? { cwd: String(a.cwd) } : {}),
    // 会话类型由组队服务把关（默认 CodeAgent，并支持本机已配置好的 Claude Code / Codex / DSH；隔离测试实例另认 PowerShell）。
    ...(a.kind ? { kind: String(a.kind) } : {}),
  })));
}
module.exports = { registerTeamIpc };
