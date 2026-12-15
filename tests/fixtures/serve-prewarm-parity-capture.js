'use strict';
// 任务 F 对照：同一进程里先让真实 SessionManager.createSession('codeagent', 卡片) 走到取共享后台那一步（记下参数后拒绝启动），
// 再让预热模块按启动中心同一组提示真正走一遍取用（同样被拦下），输出两边取的是哪种后台（普通共享 / 工具按需网关镜像）、
// 登记名、命令、账号目录、叠加设置、禁用名单、独立配置目录参数、serve 实际拿到的环境，供单测逐项比对。
// 2026-12-15 审查 P1：按任务档与外接工具选择分情况（参数 2 = 情况名），每种情况单独一个子进程，互不影响冷却与缓存。
//   lean-off      精简、不加载外接工具（启动中心精简默认）
//   standard-on   标准、加载外接工具（用到才启动：有本机 stdio 工具时走网关镜像后台）
//   standard-off  标准、手动选不加载
//   no-mcp        标准、加载，但用户目录没有 .cac.json（没配任何外接工具）
//   native        原生档：只跑预热，应跳过
// 只在子进程里跑（干净的模块缓存与临时数据目录）；不起真实 CLI、不起网关、不碰真实数据目录。参数：输出 JSON 文件、情况名。
const fs = require('fs');
const os = require('os');
const path = require('path');

const outFile = process.argv[2];
const CASES = {
  'lean-off': { taskMode: 'lean', codeagentTools: 'none', cac: true },
  'standard-on': { taskMode: 'standard', codeagentTools: 'all', cac: true },
  'standard-off': { taskMode: 'standard', codeagentTools: 'none', cac: true },
  'no-mcp': { taskMode: 'standard', codeagentTools: 'all', cac: false },
  native: { taskMode: 'native', codeagentTools: '', cac: true, prewarmOnly: true },
};
const caseName = process.argv[3] || 'standard-on';
const kase = CASES[caseName];
if (!kase) { console.error('unknown case ' + caseName); process.exit(2); }
const repo = path.join(__dirname, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-prewarm-parity-'));
const dataDir = path.join(tmp, 'data'), home = path.join(tmp, 'home'), cwd = path.join(tmp, 'work'), acct = path.join(tmp, 'acct');
for (const dir of [dataDir, home, cwd, acct]) fs.mkdirSync(dir, { recursive: true });
for (const key of Object.keys(process.env)) {
  if (/^(CLAUDE|CODEX|CODEAGENT|AI_HUB|HUB_|ANTHROPIC|OPENAI|DEEPSEEK|GEMINI|KIMI|QWEN)/i.test(key)) delete process.env[key];
}
Object.assign(process.env, { CLAUDE_HUB_DATA_DIR: dataDir, CLAUDE_HUB_HOME_DIR: home, USERPROFILE: home, HOME: home,
  AI_HUB_CODEAGENT_COMMAND: 'codeagent', AI_HUB_CODEAGENT_CONFIG_DIR: acct,
  // 工具按需网关在非 Windows 上默认关：这里统一打开，两边都按 Windows 默认行为比
  AI_HUB_CODEAGENT_LAZY_MCP: '1',
  // 外层继承的会话变量：两边都得照样清掉 / 保留
  HUB_BRIDGE_TOKEN: 'leak', CODEAGENT_HUB_X: 'leak', CLAUDE_HUB_CLAUDE_PROFILE: 'p', CLAUDE_HUB_SESSION_ID: 'outer', CLAUDE_HUB_TEAM_TOKEN: 'outer' });
// 用户目录登记两个本机 stdio 外接工具 + 一个远程登记（远程登记不起进程，网关不接管）。
if (kase.cac) {
  fs.writeFileSync(path.join(home, '.cac.json'), JSON.stringify({ mcpServers: {
    'demo-fs': { command: 'node', args: ['fs.js'] }, 'demo-web': { type: 'stdio', command: 'py', args: ['web.py'] }, 'demo-remote': { type: 'http', url: 'http://127.0.0.1:1/mcp' } } }));
}
const req = rel => require(path.join(repo, rel));
// 资源页关掉两个 MCP：禁用名单非空，登记名带摘要。
req('core/codeagent-market-mcp').setMarketMcpEnabled(dataDir, 'm1', false);
req('core/codeagent-market-mcp').setMarketMcpEnabled(dataDir, 'm2', false);

req('core/cli-capabilities').providerForKind = () => null;
req('core/community-setup').findCommand = () => null;
req('core/community-provider').assertProviderAvailable = () => {};
req('core/company-api-config').assertLaunchConfigured = () => {};
req('core/company-ai-policy').assertKind = () => {};
// 网关替身：不起本机接口（取后台在启动前就被拦下，用不到登记与转发）。
req('core/codeagent-mcp-gateway').getGateway = () => ({ start: async () => {}, register: () => ({ url: 'http://127.0.0.1:1/x' }), relayEntry: () => null });
const captured = [];
const hostMod = req('core/codeagent-serve-host');
hostMod.acquireHost = options => { captured.push({ via: 'shared', options }); throw new Error('serve host stubbed'); };
hostMod.acquireMirrorHost = (prefix, options) => { captured.push({ via: 'mirror:' + prefix, options }); throw new Error('serve host stubbed'); };
req('core/pty-host').spawnPty = () => ({ pid: 4242, cols: 120, rows: 30, onData() { return { dispose() {} }; }, onExit() { return { dispose() {} }; },
  write() {}, resize() {}, pause() {}, resume() {}, kill() {} });

(async () => {
  const { SessionManager } = req('core/session-manager');
  req('core/hub-config').clearConfigCache?.();
  const manager = new SessionManager();
  // 本实例的 hook 端口、令牌、hub 命令入口：会话身份变量 serve 会清掉，CLAUDE_HUB_CLI 等留着。
  manager.hookPort = 45678; manager.hookToken = 'hook-token';
  const bin = path.join(tmp, 'hubbin'); fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'hub'), '');
  manager.hubCliCommand = path.join(bin, 'hub.cmd'); manager.hubCliBin = bin;
  const serve = req('core/codeagent-serve');
  const view = c => c && ({ via: c.via,
    key: c.via === 'shared' ? hostMod.sharedHostKey(c.options.configDir, c.options.disabledMcp) : c.via + ':' + hostMod.hostKey(c.options.configDir),
    command: c.options.command, configDir: c.options.configDir, configDirEnv: c.options.configDirEnv, cwd: c.options.cwd,
    settingsFile: c.options.settingsFile, settingsOptional: c.options.settingsOptional, settingsKey: c.options.settingsKey,
    disabledMcp: c.options.disabledMcp, cardHome: c.options.cardHome, dataDir: c.options.dataDir, idleCloseMs: c.options.idleCloseMs, spawnImpl: typeof c.options.spawnImpl,
    serveEnv: serve.serveEnv(c.options.env, { configDirEnv: c.options.configDirEnv, configDir: c.options.configDir }) });
  // 启动中心建会话带的参数（renderer/workspace-controller.js：taskMode、codeagentTools 与预热提示同源）
  let error = null, real = null, realCaptured = 0;
  if (!kase.prewarmOnly) {
    try { await manager.createSession('codeagent', { id: 'case-serve', cwd, title: 'case', openInBackground: true, codeagentRunMode: 'serve',
      taskMode: kase.taskMode, ...(kase.codeagentTools ? { codeagentTools: kase.codeagentTools } : {}) }); }
    catch (e) { error = e && e.message; }
    await new Promise(r => setTimeout(r, 50));
    realCaptured = captured.length;
    real = view(captured[0]);
  }
  const before = captured.length;
  const prewarm = await req('core/codeagent-serve-prewarm').prewarm({ kind: 'codeagent', sessionManager: manager, dataDir, env: process.env, log: () => {},
    hints: { codeagentRunMode: 'serve', codeagentAccount: 'personal', codeagentRemote: false, taskMode: kase.taskMode, codeagentTools: kase.codeagentTools },
    decideOverrides: { config: { codeagentRunMode: 'serve' }, freeBytes: 64 * 1024 ** 3, tier: 'high', poolIsEmpty: true, cooling: false }, readiness: () => '' });
  const warmCaptured = captured.length - before;
  const warm = view(captured[before]);
  fs.writeFileSync(outFile, JSON.stringify({ caseName, error, captured: realCaptured, warmCaptured, prewarm, real, warm }, null, 1));
  try { manager.closeSession?.('case-serve'); } catch {}
  for (const id of manager.openLeases?.keys() || []) { try { manager._releaseOpenSession(id); } catch {} }
  try { manager.openOwners?.close(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  process.exit(0);
})().catch(error => { console.error(error && error.stack || error); process.exit(1); });
