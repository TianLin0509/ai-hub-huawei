'use strict';

const { createComponentUninstaller, listProcesses, isInside } = require('../component-uninstall');
const path = require('node:path');

// 只复用组件中心的占用判断。这里不调用卸载、安装路径发现或账号清点。
// 每次预览、切换前各取一次快照。进程命令行只在本次查询内部用于匹配路径。
async function inspectToolUse(items, manager, { processes = listProcesses,
  hosts = () => require('../codeagent-serve-host').listHosts() } = {}) {
  if (!items.length) return [];
  const procs = await processes();
  if (!procs?.length) throw Error('无法检查正在运行的程序，暂不搬迁');
  const sessions = [], active = [];
  for (const s of manager.listSessions()) {
    const info = manager.inspectSessionProcess(s.id);
    if (!info) continue;
    const pids = new Set([info.pid, info.terminalPid].filter(Boolean));
    const unknown = !pids.size && info.mode !== 'remote' && !info.notStarted;
    const session = { id: s.id, title: s.title || s.name || '未命名会话', kind: s.kind };
    for (const pid of pids) sessions.push({ ...session, pid });
    active.push({ ...session, unknown, paths: manager.sessionToolPaths(s.id) });
  }
  const checker = createComponentUninstaller({ processes: async () => procs, sessions: () => sessions });
  // 共享后台即使还没有会话也会沿用预热时的工具位置。不回传其环境或账号。
  const held = [];
  for (const {host,stopped} of hosts()) {
    if (stopped || !host?.env) continue;
    const env = host.env;
    for (const key of Object.keys(env)) {
      if (/^path$/i.test(key)) held.push(...String(env[key]).split(path.delimiter));
      if (/^CLAUDE_CODE_GIT_BASH_PATH$/i.test(key)) held.push(env[key]);
    }
  }
  const results = [];
  for (const item of items) {
    const programs = item.versions.map(v => v.dir);
    // 逐工具匹配，同一个 node 进程可能同时占用 Node 和它加载的脚本。
    const usage = await checker.inUse([{ id: item.id, programs, credentials: [] }], { withCredentials: false });
    if (usage.unknown) throw Error('无法检查工具占用，暂不搬迁');
    const names = new Map(usage.sessions.map(s => [s.id, s.title]));
    for (const s of active) {
      if (s.unknown || s.paths.some(file => programs.some(dir => isInside(file, dir)))) names.set(s.id, s.title);
    }
    const others = [...usage.foreign, ...usage.hubBackground].map(p => p.name || '其他程序');
    if (held.some(file => file && programs.some(dir => isInside(String(file).replace(/^"|"$/g,''),dir)))) {
      others.push('CodeAgent 共享后台');
    }
    results.push({ id: item.id, busy: Boolean(names.size || others.length),
      sessions: [...names.values()], programs: [...new Set(others)] });
  }
  return results;
}

module.exports = { inspectToolUse };
