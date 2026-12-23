'use strict';
// 公司内部 Code Agent CLI 的启动配置。
//
// 这个 CLI 的界面、配置文件、会话记录与 hook 都是 Claude Code 形态（2026-10-08 两轮公司实测），
// Hub 按 Claude 家族接入，只在这里集中描述它与 Claude 不同的地方：
//   - 命令名默认 `codeagent`（安装目录里的 .bat 包装，负责企业证书与代理环境）；
//   - 配置目录由 CODEAGENT3_CONFIG_DIR 指定，默认 ~/.cac（相当于 CLAUDE_CONFIG_DIR / ~/.claude）；Hub 启动会话时显式写这个变量，
//     Hub 继承来的这个变量只在注册表里也这样设、且不在号池里时才当个人目录（见 resolveCodeAgentConfig），
//     状态文件是 .cac.json（相当于 .claude.json）；
//   - 不认 --session-id 与 --settings：会话身份只能等第一个 hook 上报后绑定，Hub 的 hook
//     只能写进配置目录的 settings.json；
//   - 必须带 --disable-update，否则启动时弹出阻塞的「版本更新提醒」。
//
// 命令名、配置目录变量名和配置目录都可覆盖（AI_HUB_CODEAGENT_* 环境变量优先；命令其次用选择器结果，
// 再回退 config.json 的 providers.codeagent），没有这个 CLI 的电脑可以指向测试替身
// tests/fixtures/codeagent-standin/codeagent.cmd（内部启动真 Claude Code）。
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_COMMAND = 'codeagent';
const LEGACY_COMMAND = 'cac';
const DEFAULT_CONFIG_ENV = 'CODEAGENT3_CONFIG_DIR';
const STATE_FILE = '.cac.json';
// 已知模型；公司内部还有 deepseek… 等名字，按字符校验放行（见 core/codeagent-models.js）。
const codeAgentModels = require('./codeagent-models');
const MODELS = Object.freeze(codeAgentModels.KNOWN.map(option => option.id));
const DEFAULT_MODEL = codeAgentModels.DEFAULT_MODEL;
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'max']);
// 实测能从 settings.json 触发的事件（公司探测第一轮 P5 与 CodeTeam 现有登记的并集）。
// 只登记这些，避免未知事件名让整份 settings.json 校验失败——这份文件同事的其他工具也在用。
const HOOK_EVENTS = Object.freeze(['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'PermissionRequest',
  'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop', 'Notification']);

function hubProviderConfig() {
  try {
    const config = require('./hub-config').getConfig();
    const value = config && config.providers && config.providers.codeagent;
    return value && typeof value === 'object' ? value : {};
  } catch { return {}; }
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// Hub 设置里指定的个人目录 providers.codeagent.configDir 能不能用（2026-12-22）：v5.3.0 起这项一直没生效
// （getConfig 不带 providers），修好后才真正采用。目录不存在、不是目录、或落在号池账号目录里一律不采用，
// 当没写，回到原来的默认判定（继承值 / ~/.cac），并把原因交给调用方给人话提示。
// 隔离 Hub（CLAUDE_HUB_DATA_DIR / CLAUDE_HUB_HOME_DIR）只采用落在隔离目录里的，指向真实目录的一律不用（problem 'isolated'），
// 免得测试实例建会话时往用户真实的 CodeAgent 目录写信任记录等文件。
// 返回 { dir }（可用）或 { dir: '', problem: 'missing' | 'isolated' | 'in-pool', wanted }；没写返回 { dir: '' }。
function settingConfigDir(provider = {}, { fsModule = fs, dataDir, env = process.env } = {}) {
  const raw = cleanString(provider && provider.configDir);
  if (!raw) return { dir: '' };
  const wanted = path.resolve(raw);
  let st = null;
  try { st = fsModule.statSync(wanted); } catch { st = null; }
  if (!st || !st.isDirectory()) return { dir: '', problem: 'missing', wanted };
  const isolatedRoots = [env && env.CLAUDE_HUB_DATA_DIR, env && env.CLAUDE_HUB_HOME_DIR].map(cleanString).filter(Boolean);
  if (isolatedRoots.length && !isolatedRoots.some(root => sameDir(root, wanted) || isInside(root, wanted))) return { dir: '', problem: 'isolated', wanted };
  let root = dataDir;
  if (root === undefined) { try { root = require('./data-dir').getHubDataDir(); } catch { root = null; } }
  let inPool = null;
  try { inPool = root ? require('./codeagent-pool').poolDirMatch(root, wanted, { fsModule }) : null; } catch { inPool = null; }
  if (inPool) return { dir: '', problem: 'in-pool', wanted };
  return { dir: wanted };
}

function configDirEnvName(env = process.env, provider = hubProviderConfig()) {
  const name = cleanString(env.AI_HUB_CODEAGENT_CONFIG_ENV) || cleanString(provider.configDirEnv) || DEFAULT_CONFIG_ENV;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`CodeAgent 配置目录变量名无效：${name}`);
  return name;
}

// 个人账号的配置目录（2026-10-19 公司真机事故后收紧），按优先级：
//   1. AI_HUB_CODEAGENT_CONFIG_DIR；2. Hub 设置 providers.codeagent.configDir；
//   3. Hub 进程继承来的 CODEAGENT3_CONFIG_DIR——只有它同时满足两条才采用：①注册表里的用户级或系统级环境变量就是它（同一目录）；
//      ②它和号池不重叠。判定在 Hub 启动时做一次（loadInheritedDecision，读注册表），结果缓存；这里只比缓存，不读注册表；
//   4. 默认 ~/.cac。
// 事故：公司 Hub 曾带着号池号 1 的目录启动（从某个号池会话的进程树里启动，之后的远程重启 / 更新又原样带下去），
// 「个人账号」会话全开在号 1 的目录里、号池同步又把号 1 的模型写回「个人」settings.json。
// 有的同事在用户级 / 系统级环境变量里把它指向自己的 CodeAgent 目录（不在号池里），这种照旧采用（审核 2026-10-19）。
// 注册表读不出来、出错时一律忽略：宁可落到 ~/.cac，也不回到号 1。
// 变量名本身照旧用：启动 CodeAgent 时由 Hub 把真正的配置目录显式写进这个变量。
function resolveCodeAgentConfig(env = process.env, provider = hubProviderConfig(), { decision = inheritedDecision, discovered = discoveredCommand } = {}) {
  // 指定的是安装目录里的 Node 运行时（codeagent-node.exe）或辅助程序：换成同一份安装的正确入口，找不到当没指定（2026-12-16）。
  const envCommand = entryCommand(cleanString(env.AI_HUB_CODEAGENT_COMMAND), env);
  const isIde = file => path.isAbsolute(file) && require('./tool-discovery/ide-shell').isIdeShell(file);
  const explicitCommand = [envCommand, entryCommand(cleanString(provider.command), env)].find(c => c && !isIde(c)) || '';
  // 1.2605.01-IN（3.0 首版）的启动命令叫 cac，之后改名 codeagent（公司回执 Q-1028-06，FAQ 原文）。没指定命令、PATH 里没有 codeagent 但有 cac 时用 cac。
  const onPath = !commandOnPath(DEFAULT_COMMAND, env) && commandOnPath(LEGACY_COMMAND, env) ? LEGACY_COMMAND : DEFAULT_COMMAND;
  // 指定的是完整路径但文件已经不在（被卸载 / 移动）：不再一直报错，回到自动发现的结果（2026-11-07）。
  const explicitUsable = explicitCommand && commandFile(explicitCommand, env);
  const selectedCommand = discoveredFor(discovered, onPath, env);
  // 设置里的 command 路径失效时不压过 PATH 里能用的命令（环境变量指定的照旧，R13 复审）
  const command = envCommand && explicitCommand === envCommand && explicitUsable ? envCommand
    : selectedCommand || (explicitCommand === envCommand || explicitUsable ? explicitCommand : '') || pathFallback(onPath, env);
  if (/[\r\n"`$;&|<>]/.test(command)) throw new Error('CodeAgent 命令包含不允许的字符');
  return { command, ...resolveCodeAgentConfigDir(env, provider, { decision }), stateFile: STATE_FILE };
}
// 只要配置目录、不要启动命令时用它（2026-11-30）：目录与 PATH 无关，不扫 PATH；会议页每 2.5 秒读一次账号默认模型就走这里。
function resolveCodeAgentConfigDir(env = process.env, provider = hubProviderConfig(), { decision = inheritedDecision } = {}) {
  const configDirEnv = configDirEnvName(env, provider);
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const envDir = cleanString(env.AI_HUB_CODEAGENT_CONFIG_DIR);
  const setting = envDir ? { dir: '' } : settingConfigDir(provider, { env });
  const explicit = envDir || setting.dir;
  let configDir = explicit ? path.resolve(explicit) : '';
  if (!configDir) {
    const adopted = adoptedInheritedDir(env, provider, decision);
    configDir = adopted || path.resolve(path.join(home, '.cac'));
  }
  // 设置里指定了但用不了：带上原因，建会话时给提示（没写这一项的用户返回值逐字不变）
  return setting.problem ? { configDirEnv, configDir, configDirIgnored: { reason: setting.problem, dir: setting.wanted } } : { configDirEnv, configDir };
}

// 缓存的判定只认当时那一份继承值（变量名与值都要一样）：不读注册表、不碰磁盘，纯字符串比较。
function adoptedInheritedDir(env, provider, decision) {
  if (!decision || !decision.adopt) return '';
  const inherited = inheritedConfigDir(env, provider);
  return inherited && decision.variable === configDirEnvName(env, provider) && decision.inherited === inherited ? inherited : '';
}

// 比较两个目录是否同一个 / 互相包含：先 realpath（解开 junction、符号链接和 8.3 短名；目录还不存在时解开它最近的已存在上级），
// Windows 上再统一分隔符、转小写。只用于判定，不用于拼路径。
// UNC 路径（\\server\share）不做 realpath，只按字面比：网络盘不通时 realpath 会卡住（审核 2026-10-19）。
function canonicalDir(dir, { fsModule = fs, platform = process.platform } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  let abs = p.resolve(String(dir || ''));
  const unc = platform === 'win32' && /^[\\/]{2}/.test(abs);
  const tail = [];
  for (let cur = abs; !unc;) {
    let real = null;
    try { real = (fsModule.realpathSync && (fsModule.realpathSync.native || fsModule.realpathSync))(cur); } catch { real = null; }
    if (typeof real === 'string' && real) { abs = tail.length ? p.join(real, ...tail.slice().reverse()) : real; break; }
    const parent = p.dirname(cur);
    if (parent === cur) break;
    tail.push(p.basename(cur));
    cur = parent;
  }
  if (platform === 'win32') abs = abs.replace(/\//g, '\\').replace(/^\\\\\?\\(UNC\\)?/i, (m, u) => (u ? '\\\\' : '')).toLowerCase();
  const sep = platform === 'win32' ? '\\' : '/';
  while (abs.length > 1 && abs.endsWith(sep) && !/^[a-z]:\\$/i.test(abs)) abs = abs.slice(0, -1);
  return abs;
}
function isInside(root, dir, opts = {}) {
  if (!root || !dir) return false;
  const rel = path.relative(canonicalDir(root, opts), canonicalDir(dir, opts));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}
function sameDir(a, b, opts = {}) {
  if (!a || !b) return false;
  return canonicalDir(a, opts) === canonicalDir(b, opts);
}
// 相同，或一个在另一个里面
function dirsOverlap(a, b, opts = {}) {
  if (!a || !b) return false;
  const x = canonicalDir(a, opts), y = canonicalDir(b, opts);
  if (x === y) return true;
  const sep = (opts.platform || process.platform) === 'win32' ? '\\' : '/';
  const under = (child, parent) => child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
  return under(x, y) || under(y, x);
}

// Hub 进程继承来的配置目录变量：没有返回 ''。
function inheritedConfigDir(env = process.env, provider = hubProviderConfig()) {
  // 隔离测试的启动快照即使还带着宿主机的值，也不查注册表、不采用缓存。
  // 单独指定数据目录的正常启动不受影响；显式配置目录仍由 resolveCodeAgentConfigDir 处理。
  if (env.CLAUDE_HUB_DATA_DIR && (env.CLAUDE_HUB_E2E_WINDOW_MODE || env.CLAUDE_HUB_E2E === '1')) return '';
  let name;
  try { name = configDirEnvName(env, provider); } catch { return ''; }
  const value = cleanString(env[name]);
  return value ? path.resolve(value) : '';
}

// 读注册表里用户级、系统级环境变量（.NET [Environment]::GetEnvironmentVariable(name, 'User'/'Machine')，隐藏窗口，有超时）。
// 输出先转 UTF-8 再 base64，和本机代码页无关，中文用户名路径也比得上（reg.exe 的输出是 GBK，审核 2026-10-19）。
// 返回 { user, system, error }：没设置是 null；读取出错 / 超时 error 是原因（调用方按「读不到」处理，不当成「没设置」）。
function readPersistentEnv(name, { execFileImpl = null, timeoutMs = 8000, platform = process.platform } = {}) {
  if (platform !== 'win32') return Promise.resolve({ user: null, system: null, error: '不是 Windows' });
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(name || ''))) return Promise.resolve({ user: null, system: null, error: '变量名无效' });
  const run = execFileImpl || require('child_process').execFile;
  const script = `$u=[Environment]::GetEnvironmentVariable('${name}','User');$m=[Environment]::GetEnvironmentVariable('${name}','Machine');`
    + `[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress @{u=$u;m=$m})))`;
  return new Promise(resolve => {
    let done = false;
    const finish = value => { if (!done) { done = true; resolve(value); } };
    try {
      const shell = require('./windows-powershell');
      run(shell.windowsPowerShellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
        { env: shell.windowsPowerShellEnv(), windowsHide: true, timeout: timeoutMs, encoding: 'utf8' }, (error, stdout) => {
          if (error) return finish({ user: null, system: null, error: error.killed || error.signal ? '读取超时' : String(error.message || error).slice(0, 200) });
          try {
            const parsed = JSON.parse(Buffer.from(String(stdout || '').trim(), 'base64').toString('utf8'));
            const pick = v => (typeof v === 'string' && v.trim() ? v.trim() : null);
            finish({ user: pick(parsed && parsed.u), system: pick(parsed && parsed.m), error: null });
          } catch (e) { finish({ user: null, system: null, error: '输出解析不了：' + String(e.message || e).slice(0, 120) }); }
        });
    } catch (error) { finish({ user: null, system: null, error: String(error.message || error).slice(0, 200) }); }
  });
}

// 对继承值下结论（纯函数，给定注册表读数）。返回 null（没有继承值，或它就是默认 ~/.cac）或：
//   { variable, inherited, adopt, reason, origin, inPool, inPoolAccount }
// reason：adopted-user-env / adopted-system-env（采用）；process-only（只在进程里出现，忽略）；in-pool（落在号池，忽略）；
//         unverified（注册表读不到，忽略）；explicit（个人目录已显式指定，不看它）。
// origin：user-env / system-env / process-only / unknown（读注册表出错）。
function decideInherited({ env = process.env, provider = hubProviderConfig(), dataDir = null, persisted = null } = {}) {
  const inherited = inheritedConfigDir(env, provider);
  if (!inherited) return null;
  let variable = DEFAULT_CONFIG_ENV;
  try { variable = configDirEnvName(env, provider); } catch { return null; }
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const explicit = cleanString(env.AI_HUB_CODEAGENT_CONFIG_DIR) || settingConfigDir(provider, { env, ...(dataDir ? { dataDir } : {}) }).dir;
  const base = { variable, inherited, adopt: false, inPool: false, inPoolAccount: null };
  if (explicit && sameDir(inherited, explicit)) return null;
  if (!explicit && sameDir(inherited, path.join(home, '.cac'))) return null;
  const origin = !persisted || persisted.error ? 'unknown'
    : sameDir(persisted.user, inherited) ? 'user-env' : sameDir(persisted.system, inherited) ? 'system-env' : 'process-only';
  let match = null, poolError = false;
  if (dataDir) { try { match = require('./codeagent-pool').poolDirMatch(dataDir, inherited); } catch { poolError = true; } }
  const out = { ...base, origin, inPool: !!match, inPoolAccount: match && match.id ? match.id : null };
  // 继承值落在号池时，即使个人目录已显式指定也报 in-pool：Hub 自己的环境要把这个被污染的变量清掉（R13 复审）
  if (match) return { ...out, reason: 'in-pool' };
  // 显式指定时不采用继承值，但记下「没指定的话会不会采用」：换目录提示、恢复旧会话要知道以前实际用的是哪个目录
  if (explicit) return { ...out, reason: 'explicit', wouldAdopt: !poolError && !!dataDir && (origin === 'user-env' || origin === 'system-env') };
  if (origin === 'unknown' || poolError || !dataDir) return { ...out, reason: 'unverified' };
  if (origin === 'user-env' || origin === 'system-env') return { ...out, adopt: true, reason: 'adopted-' + origin };
  return { ...out, reason: 'process-only' };
}

// Hub 启动时调用一次：只有继承值存在且不是默认目录时才读注册表；结果缓存给 resolveCodeAgentConfig 用。
let inheritedDecision = null;
async function loadInheritedDecision({ env = process.env, provider = hubProviderConfig(), dataDir = null, read = readPersistentEnv } = {}) {
  let decision = decideInherited({ env, provider, dataDir, persisted: { user: null, system: null, error: '还没读' } });
  // 落在号池、或个人目录已显式指定时也读一次：结论不变（忽略），但直查要报它来自哪一层，用来查继承从哪来
  if (decision) {
    let persisted;
    try { persisted = await read(decision.variable); } catch (error) { persisted = { user: null, system: null, error: String(error.message || error) }; }
    decision = decideInherited({ env, provider, dataDir, persisted });
  }
  inheritedDecision = decision;
  return decision;
}
function setInheritedDecision(decision) { inheritedDecision = decision || null; }
function getInheritedDecision() { return inheritedDecision; }

// 建个人账号 CodeAgent 会话时给的人话提示（2026-12-22，providers.codeagent.configDir 修好后）：
// - 设置里指定的目录用不了（不存在 / 落在号池里）：每次 Hub 运行期间同一原因同一目录只提示一次；
// - 设置第一次真正生效、且和默认 ~/.cac 不同：这项以前没生效，原来的会话和登录还在 ~/.cac，只提示一次（记在数据目录）。
// 返回 { level, message } 或 null。
const ignoredNoticeShown = new Set();
const SWITCH_NOTICE_FILE = 'codeagent-configdir-notice.json';
function configDirNotice(cfg, { env = process.env, provider = hubProviderConfig(), dataDir = null, fsModule = fs } = {}) {
  if (!cfg) return null;
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const defaultDir = path.resolve(path.join(home, '.cac'));
  if (cfg.configDirIgnored) {
    const key = cfg.configDirIgnored.reason + '|' + cfg.configDirIgnored.dir;
    if (ignoredNoticeShown.has(key)) return null;
    ignoredNoticeShown.add(key);
    // 'isolated'：手册教过用 CLAUDE_HUB_DATA_DIR 挪数据目录，真实用户也会命中，文案按用户能懂的说（已知限制：这种情况暂不支持另外指定目录）
    if (cfg.configDirIgnored.reason === 'isolated') {
      return { level: 'warning', message: `你用环境变量改过 Hub 的数据目录，这种情况下暂不支持另外指定 CodeAgent 目录（${cfg.configDirIgnored.dir}），`
        + `这次改用 ${cfg.configDir}。想用指定的目录，请去掉改数据目录的环境变量，或删掉 config.json 里的 providers.codeagent.configDir。` };
    }
    const why = cfg.configDirIgnored.reason === 'in-pool' ? '落在号池账号的目录里，为免个人会话占用号池账号' : '不存在';
    return { level: 'warning', message: `配置文件里指定的 CodeAgent 目录（${cfg.configDirIgnored.dir}）${why}，这次改用 ${cfg.configDir}。`
      + '要用别的目录，请改 config.json 里的 providers.codeagent.configDir，或删掉这一项。' };
  }
  if (configDirSource(env, provider) !== 'hub-config' || !dataDir) return null;
  const previousDir = previousConfigDir(env, provider);
  if (sameDir(cfg.configDir, previousDir)) return null;
  // 继承来的目录变量本来就指向这里（用户级 / 系统级环境变量设的同一个目录）：不算换目录，不提示
  if (sameDir(cfg.configDir, inheritedConfigDir(env, provider))) return null;
  const file = path.join(dataDir, SWITCH_NOTICE_FILE);
  let seen = null;
  try { seen = JSON.parse(fsModule.readFileSync(file, 'utf8')).dir || null; } catch { seen = null; }
  if (seen && sameDir(seen, cfg.configDir)) return null;
  try { fsModule.writeFileSync(file, JSON.stringify({ dir: cfg.configDir, at: new Date().toISOString() })); } catch { /* 记不下就下次再提示 */ }
  return { level: 'info', message: `已按配置文件改用 CodeAgent 目录 ${cfg.configDir}。这项设置以前没有生效，一直用的是 ${previousDir}，`
    + `所以原来的会话和登录还在那里；想回到原来的目录，删掉 config.json 里的 providers.codeagent.configDir 即可。` };
}

// 没有 providers.codeagent.configDir 时实际会用的目录（换目录前用的那个）：启动时的继承判定是带着这一项算的（reason explicit），
// 没写这一项时会采用的继承目录记在 wouldAdopt 上；否则按原判定（继承值 / ~/.cac）重算。
function previousConfigDir(env = process.env, provider = hubProviderConfig(), { decision = inheritedDecision } = {}) {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const defaultDir = path.resolve(path.join(home, '.cac'));
  try {
    if (decision && decision.reason === 'explicit' && decision.wouldAdopt && decision.variable === configDirEnvName(env, provider)
      && decision.inherited === inheritedConfigDir(env, provider)) return decision.inherited;
    return resolveCodeAgentConfigDir(env, { ...provider, configDir: '' }, { decision }).configDir || defaultDir;
  } catch { return defaultDir; }
}

// 恢复 / 分支旧会话时用哪个目录（2026-12-22，负责人定）：只管 config.json 里写了 configDir 且已生效的人。
// 新目录里有这条记录 → 照常；新目录没有、换目录前的目录里有 → 接着用原来的目录恢复，并给一句提示；两处都没有 → 明确报错，不静默新开。
// 返回 null（不归这里管，行为不变）、{ dir }、{ dir, notice } 或 { error }。
function resumeConfigDir(cfg, sessionId, { env = process.env, provider = hubProviderConfig(), cwd, decision = inheritedDecision, findHistory, dataDir } = {}) {
  if (!cfg || !cfg.configDir || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(sessionId || ''))) return null;
  if (configDirSource(env, provider, { decision }) !== 'hub-config') return null;
  // 账号目录的原生记录，或 CodeAgent-Lite 卡片独立目录 / 归档里的记录（选定目录后由原有 ensureResumable 整理回账号目录，R17 核对）
  const find = findHistory || ((id, dir) => require('./claude-native-history').findNativeClaudeHistory(id, { cwd, env: { ...env, CLAUDE_CONFIG_DIR: dir } })
    || require('./codeagent-card-home').bestSessionCopy({ configDir: dir, dataDir: dataDir || require('./data-dir').getHubDataDir(), cwd, sessionId: id }));
  const has = dir => { try { return !!find(sessionId, dir); } catch { return false; } };
  if (has(cfg.configDir)) return { dir: cfg.configDir };
  const previousDir = previousConfigDir(env, provider, { decision });
  if (previousDir && !sameDir(previousDir, cfg.configDir) && has(previousDir)) {
    return { dir: previousDir, notice: { level: 'info', message: `这条会话是换 CodeAgent 目录前建的，记录在 ${previousDir}，这次接着用原来的目录恢复（新目录 ${cfg.configDir} 里没有它）。` } };
  }
  return { error: `找不到这条 CodeAgent 会话的记录：配置文件指定的目录 ${cfg.configDir}`
    + (previousDir && !sameDir(previousDir, cfg.configDir) ? ` 和原来的目录 ${previousDir}` : '') + ' 里都没有。为免丢掉上下文，没有新开；要新对话请直接新建会话。' };
}

// 个人账号配置目录从哪来（直查用，不带路径）：hub-env = AI_HUB_CODEAGENT_CONFIG_DIR；hub-config = config.json 的 providers.codeagent.configDir；
// inherited-user-env / inherited-system-env = 采用了继承来的值（注册表里用户级 / 系统级设置的就是它）；
// ignored-inherited-env = 默认 ~/.cac，Hub 进程继承了一个指向别处的值但没采用；default = ~/.cac。
// 2.1.14 以前继承来的值一律当成个人目录（当时这里报 codeagent-env）。
function configDirSource(env = process.env, provider = hubProviderConfig(), { decision = inheritedDecision } = {}) {
  if (cleanString(env.AI_HUB_CODEAGENT_CONFIG_DIR)) return 'hub-env';
  if (settingConfigDir(provider, { env }).dir) return 'hub-config';
  if (adoptedInheritedDir(env, provider, decision)) return decision.origin === 'system-env' ? 'inherited-system-env' : 'inherited-user-env';
  const inherited = inheritedConfigDir(env, provider);
  if (inherited) {
    const home = env.USERPROFILE || env.HOME || os.homedir();
    if (!sameDir(inherited, path.join(home, '.cac'))) return 'ignored-inherited-env';
  }
  return 'default';
}

const INHERITED_NOTE = 'Hub 进程继承了一个指向别处的 CodeAgent 配置目录';
const INHERITED_NOTES = {
  'adopted-user-env': 'Hub 进程继承的 CodeAgent 配置目录就是用户级环境变量里设的，已采用为个人目录',
  'adopted-system-env': 'Hub 进程继承的 CodeAgent 配置目录就是系统级环境变量里设的，已采用为个人目录',
  'process-only': INHERITED_NOTE + '（只在进程里出现），已忽略',
  'in-pool': INHERITED_NOTE + '（落在号池里），已忽略',
  unverified: INHERITED_NOTE + '（读不到用户级 / 系统级设置，无法确认），已忽略',
  explicit: INHERITED_NOTE + '（个人目录已显式指定），已忽略',
};
// 直查与日志用的说明（不带路径）：{ adopted, ignored, reason, origin, variable, note, inPool, inPoolAccount }；
// inPoolAccount 是号的编号（调用方换成代称）。没有继承值或它就是默认目录时返回 null。
// decision 默认用启动时缓存的；还没缓存（启动判定没跑完）时按「读不到注册表」现算。
function inheritedConfigDirInfo(env = process.env, provider = hubProviderConfig(), { dataDir = null, decision } = {}) {
  let d = decision !== undefined ? decision : inheritedDecision;
  const inherited = inheritedConfigDir(env, provider);
  if (!inherited) return null;
  if (!d || d.inherited !== inherited) d = decideInherited({ env, provider, dataDir, persisted: { user: null, system: null, error: '还没读' } });
  if (!d) return null;
  return { adopted: !!d.adopt, ignored: !d.adopt, reason: d.reason, origin: d.origin, variable: d.variable,
    note: INHERITED_NOTES[d.reason] || INHERITED_NOTE, inPool: !!d.inPool, inPoolAccount: d.inPoolAccount || null };
}

// PowerShell 里键入的命令头：普通命令名原样；带路径或空格的用调用运算符。
function commandHead(command) {
  if (/^[A-Za-z0-9_.-]+$/.test(command)) return command;
  return `& '${command.replace(/'/g, "''")}'`;
}

// 只查文件、不启动进程：命令是完整路径就看文件在不在；否则按 PATH + Windows 可执行扩展名找。
// PATH 查找结果短暂缓存（2026-12-04）：一次建 CodeAgent 会话要找同一个命令好几次，每次在 PATH 每个目录 × 3 个扩展名上
// 同步 stat（几十到上百次），内存紧张换页时主线程卡在这里（低配实测剖面）。找到的按（命令, 是否跳过 IDE 壳, PATH 原文）
// 缓存 30 秒、用前再确认文件还在（1 次 stat）；没找到的只缓存 5 秒，刚装好的命令很快就能被发现。
const PATH_HIT_TTL_MS = 30_000, PATH_MISS_TTL_MS = 5_000;
const pathLookups = new Map();
function commandFile(command, env = process.env, { skipIde = true } = {}) {
  const exists = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };
  // 指定的完整路径是 IDE 版主程序或壳（旧配置、手选）时也当找不到，不拿它启动（Issue #119 #54）。
  if (path.isAbsolute(command)) return exists(command) && !(skipIde && require('./tool-discovery/ide-shell').isIdeShell(command)) ? command : '';
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const key = command + '|' + (skipIde ? 1 : 0) + '|' + String(env[pathKey] || '');
  const hit = pathLookups.get(key), now = Date.now();
  if (hit && now - hit.at < (hit.file ? PATH_HIT_TTL_MS : PATH_MISS_TTL_MS) && (!hit.file || exists(hit.file))) return hit.file;
  const file = commandFileUncached(command, env, pathKey, exists, skipIde);
  if (pathLookups.size > 64) pathLookups.clear();
  pathLookups.set(key, { file, at: now });
  return file;
}
function commandFileUncached(command, env, pathKey, exists, skipIde) {
  const dirs = String(env[pathKey] || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? (/\.(exe|cmd|bat)$/i.test(command) ? [''] : ['.exe', '.cmd', '.bat']) : [''];
  for (const dir of dirs) for (const ext of exts) {
    const file = path.join(dir.replace(/^"|"$/g, ''), command + ext);
    // PATH 上 IDE 版的 bin\codeagent.cmd 会打开编辑器，不当命令行用（见 tool-discovery/ide-shell）。
    if (exists(file) && !(skipIde && require('./tool-discovery/ide-shell').isIdeShell(file))) return file;
  }
  return '';
}
function commandOnPath(command, env = process.env) { return !!commandFile(command, env); }
// 装好 / 重新扫描命令后清掉 PATH 查找缓存，刚装好的命令立即能被发现（审查 P2-1）。
function clearCommandCache() { pathLookups.clear(); }

// 自动发现选定的 CodeAgent（core/tool-discovery：PATH、npm 全局目录、注册表里最新的 PATH、常见安装目录，多个版本时默认最新或用户选的那份）。
// 主进程扫描完成后写进来；单元测试和没扫描过时是 null，行为和以前一样只看 PATH。
// 选中后一律用完整路径（2026-12-04）：运行时按 PATH 顺序找命令名，可能先命中 CodeAgent IDE 版 bin 里的同名壳、打开编辑器（Issue #119 #54）。
let discoveredCommand = null;
function setDiscoveredCommand(file) { discoveredCommand = cleanString(file) || null; clearCommandCache(); }
function getDiscoveredCommand() { return discoveredCommand; }
// 完整路径是 Node 运行时、卸载程序这类「不是入口」的文件时换成同一份安装的正确入口（core/codeagent-entry.js），找不到返回 ''。
// 旧版本存下的错误选择（手动选中了 codeagent-node.exe）升级后在这里自动纠正，不用同事自己改设置。
// 只写命令名的（codeagent-node、cacu.bat）按 PATH 找到文件再纠正，找不到当没指定（审查 P1）。
function entryCommand(command, env = process.env) {
  if (!command) return command;
  return require('./codeagent-entry').entryOrSelf(command, { resolve: name => commandFile(name, env, { skipIde: false }) });
}
function discoveredFor(discovered, onPath, env) {
  const file = entryCommand(cleanString(discovered), env);
  if (!file || !path.isAbsolute(file) || !commandFile(file, env)) return '';
  // 旧版本可能把 IDE 版的壳选中并记住了（Issue #54）：不用它，回到 PATH 与配置。
  if (require('./tool-discovery/ide-shell').isIdeShell(file)) return '';
  if (/[\r\n"`$;&|<>]/.test(file)) return '';
  return file;
}
// 没有发现结果时用命令名；但 PATH 上排在前面的同名命令是 IDE 版的壳时，改用跳过它之后找到的完整路径。
function pathFallback(onPath, env) {
  const first = commandFile(onPath, env, { skipIde: false });
  if (!first || !require('./tool-discovery/ide-shell').isIdeShell(first)) return onPath;
  return commandFile(onPath, env) || onPath;
}

// 用于界面默认选中 CodeAgent（公司电脑），不作为能否登录或调用模型的证据。
function isCodeAgentInstalled(env = process.env, provider = hubProviderConfig()) {
  let command;
  try { ({ command } = resolveCodeAgentConfig(env, provider)); } catch { return false; }
  return commandOnPath(command, env);
}

function normalizeCodeAgentModel(model) {
  return codeAgentModels.normalizeModel(model);
}

// 模型菜单：已知模型 + 本机 CodeAgent 配置目录里的模型 + 回答里见过的模型（core/codeagent-models.js）。
function localModelOptions(dataDir, env = process.env) {
  let configDir = null;
  try { configDir = resolveCodeAgentConfig(env).configDir; } catch { configDir = null; }
  return codeAgentModels.modelOptions(dataDir, { configDir });
}

// 公司模型反代要的是 CodeAgent 安装目录（含 bin\codeagentcli.exe 的那层），不是启动命令。
// 同事常装在 D 盘等自定义目录，反代不能只认 C:\Program Files\CodeAgentCLI（2026-11-09）。按顺序找，找不到返回 ''：
//   1. Hub 实际用的 CodeAgent 命令（自动发现 / 手选）：它所在目录或上一层就是安装目录；
//   2. 命令是 .cmd/.bat 转发入口（npm 全局安装、自建的启动脚本）：读出它转去的路径，从那里往上找；
//   3. PATH 里直接能找到的 codeagentcli.exe。
// 只读文件文本，不运行任何程序。
const CLI_EXE = 'codeagentcli.exe';
function installDirAround(start, levels = 5) {
  // 旧布局 bin\codeagentcli.exe、新布局 versions\<版本>\bin\codeagentcli.exe 都算（Issue #850）。
  const cli = dir => require('./company-proxy/codeagent-cli-path.cjs').hasCodeAgentCli(dir);
  let dir = start;
  for (let i = 0; i <= levels && dir; i++) {
    if (path.basename(dir).toLowerCase() === CLI_EXE) { dir = path.dirname(dir); continue; }
    // 走到了新布局的版本目录里：安装目录是 versions 的上一层。
    if (path.basename(path.dirname(dir)).toLowerCase() === 'versions' && cli(path.dirname(path.dirname(dir)))) return path.dirname(path.dirname(dir));
    if (cli(dir)) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return '';
}
// .cmd/.bat 里引号中的路径（%~dp0 / %dp0% 换成脚本所在目录）。
function shimTargets(file) {
  let body = '';
  try { if (fs.statSync(file).size <= 64 * 1024) body = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const base = path.dirname(file);
  const out = [];
  for (const m of body.matchAll(/"([^"\r\n]{1,400})"/g)) {
    let target = m[1].replace(/%~dp0%?\\?|%dp0%\\?/gi, base + path.sep);
    if (/%|[*?<>|]/.test(target)) continue;
    target = target.replace(/[\\/]+/g, path.sep);
    if (!path.isAbsolute(target)) continue;
    out.push(path.normalize(target));
  }
  return out;
}
function codeagentInstallDir(env = process.env, options) {
  let file = '';
  try { file = commandFile(resolveCodeAgentConfig(env, undefined, options).command, env); } catch { file = ''; }
  if (file) {
    const own = installDirAround(path.dirname(file), 1);
    if (own) return own;
    if (/\.(cmd|bat)$/i.test(file)) for (const target of shimTargets(file)) { const dir = installDirAround(target); if (dir) return dir; }
  }
  const onPath = commandFile(CLI_EXE.replace(/\.exe$/, ''), env) || commandFile(CLI_EXE, env);
  return onPath && path.basename(onPath).toLowerCase() === CLI_EXE ? installDirAround(onPath, 2) : '';
}

module.exports = {
  resolveCodeAgentConfigDir,
  settingConfigDir,
  configDirNotice,
  previousConfigDir,
  resumeConfigDir,
  DEFAULT_COMMAND,
  DEFAULT_CONFIG_ENV,
  STATE_FILE,
  MODELS,
  DEFAULT_MODEL,
  EFFORTS,
  HOOK_EVENTS,
  LEGACY_COMMAND,
  commandOnPath,
  resolveCodeAgentConfig,
  codeagentInstallDir,
  configDirEnvName,
  configDirSource,
  inheritedConfigDir,
  inheritedConfigDirInfo,
  INHERITED_NOTE,
  INHERITED_NOTES,
  readPersistentEnv,
  decideInherited,
  loadInheritedDecision,
  setInheritedDecision,
  getInheritedDecision,
  canonicalDir,
  sameDir,
  dirsOverlap,
  commandHead,
  normalizeCodeAgentModel,
  localModelOptions,
  isCodeAgentInstalled,
  commandFile,
  clearCommandCache,
  setDiscoveredCommand,
  getDiscoveredCommand,
};
