'use strict';
// main/ipc/memory-handlers.js
//
// 记忆面板的旧 IPC。只读数据走 memory-inspector。
// 旧的定时沉淀（consolidation:*）已于 2026-12-05 随造梦一起下线；config.json 里的 consolidation 段原样保留、不再读取。

const fs = require('fs');
const os = require('os');

const { getHubDataDir } = require('../../core/data-dir.js');
const memoryInspector = require('../../core/memory-inspector.js');
const { mergeIslandBucket } = require('../../core/claude-memory-link.js');

function appendChangelog(hubDataDir, record) {
  const dir = require('path').join(hubDataDir, 'consolidation');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(require('path').join(dir, 'changelog.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n', 'utf8');
}

function registerMemoryIpc(ipcMain, deps) {
  const { workspaceService, logger = console } = deps;
  // 隔离 Hub 验证时 home 也必须指向隔离目录（CLAUDE_HUB_HOME_DIR）——
  // 否则梦境的 memory 孤岛采集会扫真实 home，蒸馏结果会写进真实三件套
  // （2026-08-01 E2E 实测污染的根因，feedback 级教训）。
  const homeDir = process.env.CLAUDE_HUB_HOME_DIR || os.homedir();

  const ctx = () => ({
    homeDir,
    workspaceRoot: workspaceService.getWorkspaceRoot(),
    // 平铺模式下工作根就是会话 cwd，根上的 AGENTS.md 被直接读取而不是被播种出去。
    // 面板要靠这个标志改文案，否则会一直说「seed 源 · 自动播种到未来临时工作区」，
    // 而实际上已经不再有副本可播。
    flatRoot: typeof workspaceService.isFlatWorkRoot === 'function'
      ? workspaceService.isFlatWorkRoot()
      : false,
    hubDataDir: getHubDataDir(),
  });

  ipcMain.handle('memory:get-overview', () => {
    return memoryInspector.getOverview(ctx());
  });

  ipcMain.handle('memory:get-session-files', (_e, payload) => {
    const cwd = typeof payload === 'string' ? payload : payload && payload.cwd;
    const kind = typeof payload === 'object' && payload ? payload.kind : '';
    const runtimeKind = typeof payload === 'object' && payload ? payload.runtimeKind : '';
    const codexSessionsRoot = typeof payload === 'object' && payload ? payload.codexSessionsRoot : '';
    const codexProfile = typeof payload === 'object' && payload ? payload.codexProfile : '';
    const meetingId = typeof payload === 'object' && payload ? payload.meetingId : '';
    const base = ctx();
    // 旧工作根里的会话：规则链按它自己所在的根截断与核对。
    const ownRoot = cwd && typeof workspaceService.workspaceRootFor === 'function'
      ? workspaceService.workspaceRootFor(cwd)
      : null;
    return memoryInspector.getSessionFiles({
      ...base, ...(ownRoot ? { workspaceRoot: ownRoot } : {}), cwd, kind, runtimeKind, codexSessionsRoot, codexProfile, meetingId,
    });
  });

  // 孤岛桶「一键并入规范库」：机械合并（不是 LLM 蒸馏），行为记入梦境 changelog 可回溯。
  ipcMain.handle('memory:merge-island', (_e, payload) => {
    const { root, slug } = payload || {};
    const result = mergeIslandBucket(root, slug, { homeDir, logger });
    const runId = `island-${Date.now()}`;
    appendChangelog(getHubDataDir(), {
      runId, phase: result.error ? 'error' : 'island-merge',
      root, slug,
      merged: result.merged, conflicts: result.conflicts, deduplicated: result.deduplicated,
      backup: result.backup, error: result.error,
    });
    return result;
  });

  ipcMain.handle('memory:get-changelog', (_e, limit) => {
    return memoryInspector.readChangelog(getHubDataDir(), Math.max(1, Math.min(500, parseInt(limit, 10) || 200)));
  });

}

module.exports = { registerMemoryIpc };
