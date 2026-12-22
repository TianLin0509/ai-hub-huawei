'use strict';
// 启动中心选中 CodeAgent 时预热卡片共享 serve（任务 F，2026-12-11）。
// 新用户默认走卡片：第一个卡片会话要先冷起共享 serve（健康检查就绪约 2 秒），再建会话。启动中心打开、切到 CodeAgent 时
// 界面会调 session:prepare-launch-auth，这是「马上要建 CodeAgent 会话」的信号：后台按与真正建卡片会话完全相同的
// 命令、账号目录、环境、叠加设置、禁用 MCP 名单（同一个登记名）取一次共享 serve、等它就绪、立刻放手，
// 取用走与建会话同一个入口（session-manager personalSharedServe：精简「不加载外接工具」名单、工具按需网关、独立配置目录都一致，审查 P1），
// 让它按现有的 60 秒空闲规则自然回收（core/codeagent-serve-host.js）。用户 60 秒内建会话就直接复用，不再现起。
//
// 宁可不预热，不起错号、不起白用的 serve：
// - 只预热个人账号：界面明确说个人号，或没提示且号池里一个号也没有（自动挑号必然落到个人号）；拿不准就不预热。
// - 这次不会走卡片的不预热：设置默认终端、界面提示走终端或远程、排除用途（PPT、助理等）、账号在 serve 冷却期。
// - 任务档是原生（直接开 CodeAgent 终端）不预热；界面没说任务档（精简 / 标准）就拿不准禁用名单，也不预热。
// - 环境变量 AI_HUB_CODEAGENT_PREWARM=0 关闭；轻载档位（core/hardware-tier.js light）不预热；可用内存低于门槛不预热
//   （高配 2 GB；标准档 = 档位内存底线 3.5 GB + 一台 serve 0.5 GB，免得预热把整机压进内存紧张自救）。
// - 没装 CodeAgent、个人号没登录（凭证不是 ready）不预热：后者还防「继承父进程登录令牌起的 serve 在用户登录后被复用」。
// - Hub 正在关闭或重启时不预热。
// 失败一律静默：不进 30 分钟终端兜底冷却（core/codeagent-serve-fallback.js），不弹提示；真正建会话时照原逻辑。
// Hub 退出时预热起的 serve 和其他共享 serve 一样由 shutdownHosts 收（同一张登记表），启动登记（C4）也同一套。
const os = require('node:os');
const path = require('node:path');

const MIN_FREE_BYTES = 2 * 1024 ** 3;
const PREWARM_SESSION_ID = 'serve-prewarm';
const inflight = new Map();
let lastResult = null;

const disabledByEnv = env => /^(0|false|off|no)$/i.test(String(env?.AI_HUB_CODEAGENT_PREWARM ?? '').trim());

function currentTier(env, dataDir) {
  const tier = require('./hardware-tier');
  let setting = 'auto';
  try { setting = JSON.parse(require('node:fs').readFileSync(path.join(dataDir, require('./optional-features').FILE), 'utf8'))?.perfTier || 'auto'; } catch { /* 没设置按自动识别 */ }
  return tier.resolveTier({ detected: tier.classify({ totalBytes: os.totalmem(), cores: os.cpus().length }), setting, env: env?.AI_HUB_HW_TIER }).tier;
}

// 号池里有号就拿不准自动挑号落到哪个号；读不了号池也按拿不准处理。直读登记文件：只有文件不存在才算空
// （listAccounts 会把读错、JSON 损坏吞成空列表，不能用它判断）。
function poolEmpty(dataDir) {
  let text;
  try { text = require('node:fs').readFileSync(path.join(dataDir, 'codeagent-pool', 'pool.json'), 'utf8'); }
  catch (error) { return error?.code === 'ENOENT'; }
  try {
    const raw = JSON.parse(String(text).replace(/^\uFEFF/, ''));
    return !!raw && typeof raw === 'object' && Array.isArray(raw.accounts) && raw.accounts.length === 0;
  } catch { return false; }
}

// 可用内存门槛：标准档按档位内存底线加一台 serve 的估算，其余 2 GB。
function minFreeBytesFor(tier) {
  if (tier !== 'standard') return MIN_FREE_BYTES;
  try {
    const t = require('./hardware-tier');
    return Math.max(MIN_FREE_BYTES, t.TABLE.standard.memoryFloorBytes + t.ESTIMATE_BYTES.serve);
  } catch { return 4 * 1024 ** 3; }
}

// 这次要不要预热。hints：界面可选带来的提示（codeagentRunMode / codeagentAccount / codeagentRemote / taskMode / codeagentTools / purpose / featureAgent）。
// 返回 { ok, reason }：reason 是不预热的原因（只进日志，不给用户看）。
function decide({ kind, hints = {}, env = process.env, dataDir, config, freeBytes = os.freemem(), tier, poolIsEmpty, cooling } = {}) {
  if (String(kind || '') !== 'codeagent') return { ok: false, reason: 'not-codeagent' };
  if (disabledByEnv(env)) return { ok: false, reason: 'env-off' };
  const h = hints && typeof hints === 'object' ? hints : {};
  if (h.codeagentRemote) return { ok: false, reason: 'remote' };
  // 原生档强制走终端（main/ipc/session-handlers.js create-session），共享后台用不上；没有任务档就算不准工具名单，宁可不预热。
  if (h.taskMode === 'native') return { ok: false, reason: 'native-mode' };
  if (h.taskMode !== 'lean' && h.taskMode !== 'standard') return { ok: false, reason: 'task-mode-unknown' };
  const runMode = require('./codeagent-run-mode');
  const cfg = config || require('./hub-config').getConfig() || {};
  const wanted = h.codeagentRunMode === 'pty' || h.codeagentRunMode === 'serve' ? h.codeagentRunMode : runMode.configuredRunMode(cfg.codeagentRunMode);
  if (wanted !== runMode.SERVE) return { ok: false, reason: 'terminal-preference' };
  const probe = { codeagentRunMode: runMode.SERVE, ...(h.purpose ? { purpose: String(h.purpose) } : {}), ...(h.featureAgent ? { featureAgent: String(h.featureAgent) } : {}) };
  if (!runMode.usesServeRuntime('codeagent', probe)) return { ok: false, reason: 'excluded-purpose' };
  const account = h.codeagentAccount;
  if (account && account !== 'personal' && account !== 'pool') return { ok: false, reason: 'account-unknown' };
  if (account !== 'personal' && !(poolIsEmpty ?? poolEmpty(dataDir))) return { ok: false, reason: 'pool-uncertain' };
  const tierNow = tier ?? currentTier(env, dataDir);
  if (tierNow === 'light') return { ok: false, reason: 'low-tier' };
  if (!(Number(freeBytes) >= minFreeBytesFor(tierNow))) return { ok: false, reason: 'low-memory' };
  if (cooling) return { ok: false, reason: 'cooldown' };
  return { ok: true, reason: '' };
}

// 与真正建卡片会话（core/session-manager.js createSession → createCodeAgentServeDriver）相同的环境：
// 只做与会话无关的那几步；会话自己的身份变量（会话号、端口、令牌）serveEnv 本来就会清掉，不影响共享 serve。
// 单测 unit-codeagent-serve-prewarm-f 在同一进程里对照真实建会话拿到的取用参数，逐项相等。
function sharedServeEnv({ sessionManager, config, baseEnv = process.env }) {
  const sm = require('./session-manager')._private;
  const env = { ...baseEnv };
  delete env.CLAUDE_HUB_CLAUDE_PROFILE;
  delete env.CLAUDE_HUB_CLAUDE_SCOPE;
  for (const key of Object.keys(env)) if (/^HUB_(?:BRIDGE|W3_READER|ONEBOX_MCP|LOCAL_DOCS)_/i.test(key)) delete env[key];
  try { require('./cli-tools/registry').applySessionPath(env); } catch { /* 同建会话：补 PATH 失败照常 */ }
  sm.applyInteractiveTerminalEnv(env, { truecolor: false });
  require('./auto-dispatch-rules').applySessionEnv(env, undefined);
  env[config.configDirEnv] = config.configDir;
  for (const key of Object.keys(env)) if (/^CODEAGENT_HUB_/.test(key) || key === 'CODEAGENT3_LAUNCHER_PID') delete env[key];
  if (sessionManager && typeof sessionManager._applyHubSessionEnv === 'function') sessionManager._applyHubSessionEnv(env, PREWARM_SESSION_ID);
  if (baseEnv.CLAUDE_HUB_DATA_DIR) env.CLAUDE_HUB_DATA_DIR = baseEnv.CLAUDE_HUB_DATA_DIR;
  if (process.platform === 'win32' && !env.WT_SESSION) env.WT_SESSION = 'ai-hub';
  require('./windows-powershell').ensurePowerShellPath(env);
  require('./codeagent-launch-env').applyAccountEnv(env, config);
  try { require('./codeagent-cli-notify').applyCliNotifyEnv(env); } catch { /* 同建会话：读不了照常 */ }
  // 同建会话：公司版、npm 配了代理时补 npm_config_noproxy（core/session-manager.js 交给驱动前同一步；2026-12-22）
  try { require('./company-network-env').applySessionNpmNoProxy(env); } catch { /* 同建会话：补不上照常 */ }
  return env;
}

// 会话级附加环境（按会话签发的通行证等）：共享 serve 由第一个会话的环境拉起，这些变量绑定那个会话号；
// 预热没有真实会话号，起出来的 serve 会少这几项、依赖它们的工具在卡片里用不了。所以普通 CodeAgent 会话会多出
// 「进得了共享 serve」的会话变量时不预热。只问提供者注册的只读探测（SessionManager.setSessionEnvProbe，
// 不签发通行证、不起本机接口、不解包），不跑 extraMcpProvider 整条链。名字先过一遍 serveEnv：共享 serve 本来就会
// 清掉的变量（如会话号、以后按名单清掉的会话 MCP 变量）不算。探测出错也不预热。
function sessionPlanAddsEnv(sessionManager, config = {}) {
  const probe = sessionManager && sessionManager.sessionEnvProbe;
  if (typeof probe !== 'function') return false;
  try {
    const keys = probe({ kind: 'codeagent', opts: { codeagentRunMode: 'serve' } });
    if (!Array.isArray(keys) || !keys.length) return false;
    const names = Object.fromEntries(keys.filter(k => typeof k === 'string' && k).map(k => [k, '1']));
    const kept = require('./codeagent-serve').serveEnv(names, { configDirEnv: config.configDirEnv || 'CODEAGENT3_CONFIG_DIR', configDir: config.configDir || '', keepHubIdentity: false });
    return Object.keys(names).some(k => Object.prototype.hasOwnProperty.call(kept, k));
  } catch { return true; }
}

// 装没装、个人号登没登录：都是本地读文件，不起子进程。
function installedAndLoggedIn(config, env) {
  if (!require('./codeagent-config').commandOnPath(config.command, env)) return 'not-installed';
  const pool = require('./codeagent-pool');
  const creds = pool.readCredentials(config.configDir);
  if (!(creds?.authMaterialPresent && pool.accountState(creds) === 'ready')) return 'not-logged-in';
  return '';
}

// 预热这一次对应的建会话参数里影响后台的那几项：外接工具选择按主进程建会话同一规则定（effectiveTools：新建、精简没选 → 不加载）。
function sessionOptsFromHints(hints = {}) {
  const h = hints && typeof hints === 'object' ? hints : {};
  const opts = { taskMode: h.taskMode, ...(h.purpose ? { purpose: String(h.purpose) } : {}), ...(h.featureAgent ? { featureAgent: String(h.featureAgent) } : {}),
    ...(h.codeagentTools ? { codeagentTools: h.codeagentTools } : {}) };
  const tools = require('./codeagent-tools-off').effectiveTools(opts, { kind: 'codeagent', freshLaunch: true });
  return { ...opts, codeagentTools: tools || undefined };
}

// 取用共享 serve 的入口：与 createCodeAgentServeDriver 同一个 personalSharedServe（个人账号、本机、非成员）。
// 返回 { env, disabledMcp, acquire }；acquireHost / acquireLazyMcpHost 只给单测换替身。
function sharedServePlan({ sessionManager, dataDir, hints = {}, baseEnv = process.env, config = require('./codeagent-config').resolveCodeAgentConfig(baseEnv),
  acquireHost, acquireLazyMcpHost } = {}) {
  if (!config || !config.command || !config.configDir || !config.configDirEnv) return null;
  const env = sharedServeEnv({ sessionManager, config, baseEnv });
  const plan = require('./session-manager')._private.personalSharedServe({ opts: sessionOptsFromHints(hints), config, env, dataDir,
    ...(acquireHost ? { acquireHost } : {}), ...(acquireLazyMcpHost ? { acquireLazyMcpHost } : {}) });
  return { env, ...plan };
}

// 后台预热；从不抛错。同一登记名正在预热时复用那一次（重复打开启动中心不叠加引用、不重复起）。
// 返回 { status: 'warmed' | 'skipped' | 'failed', reason, key }。判断与取参数放到下一轮事件循环，不拖慢 IPC 回复。
function prewarm(args = {}) {
  return new Promise(resolve => setImmediate(resolve)).then(() => prewarmNow(args)).then(result => {
    // 跳过也留一行（只进主进程日志）：真机探针据此分清「没预热」是内存、档位、号池还是设置挡的。
    if (result?.status === 'skipped') { try { (args.log || (m => console.log(m)))(`[codeagent-serve] 预热跳过：${result.reason}`); } catch { /* 日志失败不影响 */ } }
    return result;
  });
}
function prewarmNow({ kind, hints, sessionManager, dataDir = require('./data-dir').getHubDataDir(), env = process.env,
  acquireHost, acquireLazyMcpHost, log = message => console.log(message), decideOverrides = {},
  readiness = installedAndLoggedIn } = {}) {
  const skip = (reason, extra = {}) => Promise.resolve(lastResult = { status: 'skipped', reason, ...extra });
  if (sessionManager?._isShuttingDown || sessionManager?.restartPending) return skip('shutting-down');
  let plan, key;
  try {
    const verdict = decide({ kind, hints, env, dataDir, ...decideOverrides });
    if (!verdict.ok) return skip(verdict.reason);
    const config = require('./codeagent-config').resolveCodeAgentConfig(env);
    if (!config || !config.command || !config.configDir || !config.configDirEnv) return skip('no-config');
    const notReady = readiness(config, env);
    if (notReady) return skip(notReady);
    plan = sharedServePlan({ sessionManager, dataDir, hints, baseEnv: env, config, acquireHost, acquireLazyMcpHost });
    if (!plan) return skip('no-config');
    // 在途去重的键：账号 + 禁用名单（走不走网关由 .cac.json 定，同一份名单结果相同）。
    key = require('./codeagent-serve-host').sharedHostKey(config.configDir, plan.disabledMcp);
    const cooling = decideOverrides.cooling ?? require('./codeagent-serve-fallback').isCoolingDown(config.configDir).cooling === true;
    if (cooling) return skip('cooldown', { key });
    if (inflight.has(key)) return inflight.get(key);
    if (sessionPlanAddsEnv(sessionManager, config)) return skip('session-env', { key });
  } catch (error) {
    return skip('error: ' + String(error?.message || error).slice(0, 120));
  }
  const started = Date.now();
  // 先登记再开工：取用同步抛错时 finally 也在登记之后才撤，不留一条永远在途的记录。
  const job = Promise.resolve().then(async () => {
    let host = null;
    try {
      host = plan.acquire();
      const wasRunning = !!host.running;
      await host.ensure();
      log(`[codeagent-serve] 预热共享后台：${wasRunning ? '已在跑，空闲计时重算' : '已就绪'}（${Date.now() - started} ms）`);
      return (lastResult = { status: 'warmed', reason: wasRunning ? 'already-running' : '', key });
    } catch (error) {
      // 静默：不记冷却、不提示；真正建会话时照原逻辑起（含去参重试、去设置兜底、冷却）。
      log(`[codeagent-serve] 预热没成（不影响建会话）：${String(error?.message || error).slice(0, 120)}`);
      return (lastResult = { status: 'failed', reason: String(error?.message || error).slice(0, 120), key });
    } finally {
      try { host?.release(); } catch { /* 放手失败不影响 */ }
      inflight.delete(key);
    }
  });
  inflight.set(key, job);
  return job;
}

function status() { return { inflight: inflight.size, last: lastResult }; }
function resetForTest() { inflight.clear(); lastResult = null; }

module.exports = { MIN_FREE_BYTES, PREWARM_SESSION_ID, decide, poolEmpty, minFreeBytesFor, installedAndLoggedIn, sessionPlanAddsEnv, sharedServeEnv, sessionOptsFromHints, sharedServePlan, prewarm, status, resetForTest, disabledByEnv };
