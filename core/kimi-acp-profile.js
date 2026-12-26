'use strict';
// Kimi Code CLI（月之暗面，MIT）卡片方式与模型线路（2026-12-08）。
//
// 卡片 = 官方 ACP 服务 `kimi acp`，由 Hub 的 ACP 卡片会话驱动（core/acp-session.js）；终端 = 原来的 kimi 终端会话（kimi --session <id>）。
//
// 模型线路：
//   native  Kimi 自己的登录（kimi login）和 ~/.kimi-code 配置，个人版默认；
//   Hub 线路（公司模型 / 自有接口 / DeepSeek / Token Plan）和 opencode、Hermes 同一套（core/opencode-cli-profile.js availableRoutes）。
//   走 Hub 线路时每个 Hub 会话一个 KIMI_CODE_HOME（Hub 数据目录下），写好这条线路的 config.toml（OpenAI 兼容 base_url），
//   钥匙只放环境变量，config.toml 里只写变量名（api_key_env，kimi 2.x 支持）。终端和卡片共用这个目录，同一会话两边都接得上。
//   kimi 0.x 的卡片服务不认 api_key_env、只认 Kimi 登录：Hub 线路请用 2.x（Hub 一键安装的组件就是 2.x）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const KIMI_VERSION = '2.9.1';   // 组件包里装的版本（2026-12-08 本机 ACP 实测）
const KIMI_INSTALL_HINT = '请在启动中心点「一键安装 Kimi Code」（从公司内源下载，装进 Hub 自己的目录）；已用官方脚本装过 Kimi Code 的会自动识别';
const ROUTE_LABELS = { company: '公司模型', own: '自有接口', deepseek: 'DeepSeek API', tokenplan: 'Token Plan', native: 'Kimi 自己的登录' };
const KEY_ENV = 'AI_HUB_KIMI_API_KEY';
// Hub 权限档 → kimi 的模式：卡片用 ACP 会话的 mode 配置项，终端用启动参数。
// 注意 kimi 0.x 与 2.x 的 yolo / auto 含义对调（2026-12-08 实测 0.27.0 与 2.9.1 的 --help 和 ACP 模式说明）：
//   0.x  yolo = 全部自动批准、auto = 只自动批准安全操作；
//   2.x  auto = 无人值守全部放行（Never Ask）、yolo = 常规操作自动、敏感操作仍问（Ask When Needed）。
// 所以终端的「完全放开」「自动改文件」按 --help 说明选参数（terminalFlags）；卡片不用 kimi 的这两档（kimi 一直以 default 跑、Hub 按档代答，见 CARD_MODES）。
const TERMINAL_FLAGS = Object.freeze({ bypassPermissions: '--auto', acceptEdits: '--yolo', default: '', plan: '--plan' });
const LEGACY_TERMINAL_FLAGS = Object.freeze({ bypassPermissions: '--yolo', acceptEdits: '--auto', default: '', plan: '--plan' });
// 卡片的四档（通用权限表的写法，core/acp-cli-families.js PERMISSION_PLAN）：policy 是 Hub 代答方式，agentMode 是 kimi 的会话模式。
const CARD_MODES = Object.freeze({
  bypassPermissions: Object.freeze({ policy: 'bypass', agentMode: 'default' }),
  acceptEdits: Object.freeze({ policy: 'acceptEdits', agentMode: 'default' }),
  default: Object.freeze({ policy: 'ask', agentMode: 'default' }),
  plan: Object.freeze({ policy: 'plan', agentMode: 'plan' }),
});
const SID = /^session_[A-Za-z0-9-]{8,80}$/;

const envGet = (env, name) => { const k = Object.keys(env || {}).find(x => x.toLowerCase() === name.toLowerCase()); return k ? String(env[k] || '') : ''; };
const isFile = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };
const exeName = () => process.platform === 'win32' ? 'kimi.exe' : 'kimi';

// 找 kimi：显式指定 → 官方安装脚本装的（~/.kimi-code/bin）→ PATH → Hub 一键安装的那份。
// 用户自己装的是 0.x 旧版、Hub 又装了 2.x 时用 Hub 那份（卡片、Hub 模型线路都要 2.x；审查 P2-1）；显式指定的照用。
const majorVersion = version => { const m = /^(\d+)\./.exec(String(version || '')); return m ? Number(m[1]) : null; };
function resolveKimiRuntime(env = process.env) {
  for (const name of ['AI_HUB_KIMI_PATH', 'KIMI_CODE_BIN', 'KIMI_BIN']) {
    const explicit = envGet(env, name).trim();
    if (explicit) return isFile(explicit) ? { bin: explicit, source: 'user', explicit: true, envVar: name, version: '' } : null;
  }
  const home = envGet(env, 'USERPROFILE') || envGet(env, 'HOME') || os.homedir();
  const candidates = [path.join(home, '.kimi-code', 'bin', exeName()),
    ...envGet(env, 'PATH').split(path.delimiter).map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean).map(dir => path.join(dir, exeName()))];
  const user = candidates.find(isFile);
  let managed = null;
  try {
    const registry = require('./cli-tools/registry'), m = registry.managed('kimi', env);
    if (m?.bin) managed = { bin: m.bin, version: m.version || '', source: 'hub' };
    // 用户在 Hub 里更新过、自己装的那份更旧时先用 Hub 这份；自己那份后来升得更新了就用回自己的。
    if (managed && m.prefer && registry.preferredManaged('kimi', env, user && { version: kimiVersion(user, 3000) })) return managed;
  } catch (_) {}
  if (user) {
    if (managed && majorVersion(kimiVersion(user)) === 0) return { ...managed, shadowed: user };
    return { bin: user, source: 'user', version: '' };
  }
  return managed;
}

const OUTDATED = 'Kimi Code 卡片和 Hub 模型线路要 2.x 版本，本机装的是 ';
function diagnoseKimi(env = process.env) {
  const runtime = resolveKimiRuntime(env);
  if (!runtime) return { state: 'none', message: '没有找到 Kimi Code。' + KIMI_INSTALL_HINT };
  const version = runtime.version || kimiVersion(runtime.bin);
  // 0.x 终端照常能用（Kimi 自己的登录），只是卡片的 Hub 模型线路用不了：仍算就绪，带一句升级提示、显示一键安装。
  if (majorVersion(version) === 0) return { state: 'ready', outdated: true, version, bin: runtime.bin, source: runtime.source, message: OUTDATED + version + '。' + KIMI_INSTALL_HINT };
  return { state: 'ready', version, bin: runtime.bin, source: runtime.source };
}
// Hub 模型线路（卡片、终端）起之前确认是 2.x（0.x 不认 api_key_env，只认 Kimi 登录）；读不到版本时照常起，由 kimi 自己报错。
function requireV2(runtime) {
  const version = runtime.version || kimiVersion(runtime.bin);
  if (majorVersion(version) === 0) throw Object.assign(new Error(OUTDATED + version + '。' + KIMI_INSTALL_HINT), { code: 'KIMI_OUTDATED' });
}
// 用户自己装的 kimi 没有版本记录：跑一次 --version（隐藏窗口），按程序文件的大小与修改时间缓存。
const versionCache = new Map();
// 读失败（损坏、超时）也记 10 分钟：这里是同步执行，坏程序每次查找都重跑会卡住界面。
const FAILED_TTL_MS = 10 * 60 * 1000;
const failedReads = new Map();
function kimiVersion(bin, timeout = 15000) {
  let key = bin;
  try { const st = fs.statSync(bin); key = `${bin}|${st.size}|${st.mtimeMs}`; } catch (_) { return ''; }
  if (versionCache.has(key)) return versionCache.get(key);
  // 等得更久的那次也没读到，短的就不用再试；反过来短的没读到，长的仍可以试一次。
  const failed = failedReads.get(key);
  if (failed && failed.timeout >= timeout && Date.now() - failed.at < FAILED_TTL_MS) return '';
  let version = '';
  try {
    const text = require('node:child_process').execFileSync(bin, ['--version'], { windowsHide: true, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    version = (/\d+\.\d+\.\d+(?:[-+][\w.]+)?/.exec(text) || [''])[0];
  } catch (_) { version = ''; }
  if (version) versionCache.set(key, version); else failedReads.set(key, { timeout, at: Date.now() });
  return version;
}

// 这份 kimi 是不是 0.x 的旧含义（--yolo = 全部放开）。读一次 --help（隐藏窗口），按程序文件的大小与修改时间缓存。
// 读不到就按新版（Hub 一键安装的是 2.x）。
const semanticsCache = new Map();
function legacyFlags(bin) {
  if (!bin) return false;
  let key = bin;
  try { const st = fs.statSync(bin); key = `${bin}|${st.size}|${st.mtimeMs}`; } catch (_) {}
  if (semanticsCache.has(key)) return semanticsCache.get(key);
  let legacy = false;
  try {
    const help = require('node:child_process').execFileSync(bin, ['--help'], { windowsHide: true, timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const yolo = (/^\s*-y, --yolo[\s\S]*?(?=^\s*--auto|^\s*-m,)/m.exec(help) || [''])[0];
    legacy = /approve all/i.test(yolo) && !/ask when needed/i.test(yolo);
  } catch (_) { return false; } // 读不到（忙时超时）按新版，不记，下次再试
  semanticsCache.set(key, legacy);
  return legacy;
}
function terminalFlags(bin) { return legacyFlags(bin) ? LEGACY_TERMINAL_FLAGS : TERMINAL_FLAGS; }
// 原生会话目录：kimi 在 <KIMI_CODE_HOME>/session_index.jsonl 里记每个会话的目录（终端的记录监视按它直接绑定）。
function sessionDirFor(home, sid) {
  if (!sid || !SID.test(String(sid))) return null;
  const root = home || path.join(os.homedir(), '.kimi-code');
  let text = '';
  try { text = fs.readFileSync(path.join(root, 'session_index.jsonl'), 'utf8'); } catch { return null; }
  for (const line of text.split(String.fromCharCode(10)).reverse()) {
    if (!line.includes(sid)) continue;
    try { const row = JSON.parse(line); if (row.sessionId === sid && row.sessionDir) return path.normalize(row.sessionDir); } catch (_) {}
  }
  return null;
}

// ---------- 终端（kimi 自己的 TUI）----------
// 就绪：底部状态栏出现「context:」（群聊就绪检测同一口径），且没停在登录提示上。
const LOGIN_RE = /requires login|please (?:run )?\/?login|device code|auth\.login_required/i;
function terminalReady(text) {
  const t = String(text || '');
  return /context:/i.test(t) && !LOGIN_RE.test(t);
}
// kimi 2.x 第一次在某个目录打开会问「Trust this project?」（默认选中 Trust and continue）：Hub 建的会话按回车信任。
// 提示里列出了项目自带的 MCP 服务（会在本机起命令）时不代按，留给用户自己看过再选。
function terminalPrelude(screenText) {
  const text = String(screenText || '');
  if (/Trust this project\?/i.test(text) && /Trust and continue/i.test(text) && !/\bMCP\b/i.test(text)) return { keys: '\r', maxRetries: 2, delayMs: 500 };
  return null;
}

// ---------- 模型线路 ----------
function availableRoutes(config = {}, env = process.env, { dataDir, sessionId, contextWindowOverride } = {}) {
  return require('./opencode-cli-profile').availableRoutes(config, env, { dataDir, sessionId: sessionId || 'kimi-catalog', agent: 'kimi', contextWindowOverride });
}
const routeLabel = route => route.gateway ? 'API 网关' : ROUTE_LABELS[route.id] || route.id;
const splitModel = value => require('./opencode-cli-profile').splitModel(value);
const HUB_PROVIDER = /^hub-(company|own|deepseek|tokenplan)$/;
const isHubModel = model => HUB_PROVIDER.test(splitModel(model).provider);

// 启动中心的模型清单：Kimi 自己的模型在前（个人版），Hub 线路的模型在后；公司版把公司线路排最前（没有 Kimi 登录也能直接用）。
function kimiRouteModelOptions(config = {}, env = process.env, extra = {}) {
  const options = [];
  for (const route of availableRoutes(config, env, extra)) {
    for (const id of route.models) options.push({ id: `${route.provider}/${id}`, label: `${id} · ${routeLabel(route)}`, source: 'kimi-' + route.id });
  }
  return options;
}
function defaultKimiModel(config = {}, env = process.env, extra = {}) {
  if (!config.companyCli) return '';
  const route = availableRoutes(config, env, extra)[0];
  return route ? `${route.provider}/${route.defaultModel}` : '';
}
// 存的模型属于 Hub 线路、但这条线路这次不可用：说清缺什么，不悄悄换线路（和 opencode 同一口径）。
function savedRouteProblem(model, routes) {
  const problem = require('./opencode-cli-profile').savedRouteProblem(model, routes);
  return problem && { ...problem, message: problem.message.replace('opencode 会话', 'Kimi Code 会话') };
}

// Kimi 自己的模型别名要在它的 config.toml 里登记过才能点名（首次登录前还没有 K3 别名：点名会直接启动失败），没登记就用它的默认模型。
function nativeModelConfigured(alias, env = process.env) {
  const home = envGet(env, 'KIMI_CODE_HOME') || path.join(envGet(env, 'USERPROFILE') || envGet(env, 'HOME') || os.homedir(), '.kimi-code');
  let text;
  try { text = fs.readFileSync(path.join(home, 'config.toml'), 'utf8'); } catch { return false; }
  const escaped = String(alias || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*\\[models\\.(?:"${escaped}"|'${escaped}')\\]\\s*$`, 'm').test(text);
}

// Hub 会话 → 它自己的 KIMI_CODE_HOME（会话 id 取哈希，不拼进路径）。
function sessionHome(dataDir, id) {
  return path.join(dataDir || require('./data-dir').getHubDataDir(), 'kimi', 'sessions', createHash('sha256').update(String(id)).digest('hex').slice(0, 24), 'home');
}

const tomlString = value => JSON.stringify(String(value));
// 会话专属配置里的权限规则（用户级；kimi 的规则 deny > ask > allow，用户级 ask 盖得住项目 .kimi-code/local.toml 的 allow；审查 P1-1）：
//   卡片：kimi 一直以 default 跑、Hub 按档代答，所以命令、写文件、改文件都要 kimi 先问；
//   终端：按档——每步确认 / 只讨论不改三样都问，自动改文件只问命令，完全放开不加。
//   只讨论不改：再禁掉命令（kimi 的 plan 模式只管写文件、不管命令；deny 排在「本会话已允许」之前，旧的始终允许也放不过；审查 P1-2）。
//   只讨论不改不加写文件的 ask：kimi 的 plan 模式只许写它自己的计划文件。
// kimi 内置工具里默认要确认的全部六个（官方工具表）；只讨论不改禁掉其中会执行、会改定时任务的。
const MUTATING = ['Bash', 'Write', 'Edit', 'TaskStop', 'CronCreate', 'CronDelete'];
const NON_EDIT = MUTATING.filter(t => !['Write', 'Edit'].includes(t));
function permissionRules(surface, mode) {
  const rules = mode === 'plan' ? ['Bash', 'CronCreate', 'CronDelete', 'TaskStop'].map(pattern => ({ decision: 'deny', pattern }))
    : (surface === 'card' || mode === 'default' ? MUTATING : mode === 'acceptEdits' ? NON_EDIT : []).map(pattern => ({ decision: 'ask', pattern }));
  return rules.map(r => ['[[permission.rules]]', `decision = ${tomlString(r.decision)}`, 'scope = "user"', `pattern = ${tomlString(r.pattern)}`].join('\n')).join('\n\n');
}
// 用户自己的 Kimi 配置（及项目 .kimi-code/local.toml）里放开命令、写文件的规则：Kimi 自己的登录线路用用户配置，Hub 改不了，只能查出来说清。
function nativeAllowRules(home, cwd, env = process.env) {
  const userHome = envGet(env, 'USERPROFILE') || envGet(env, 'HOME') || os.homedir();
  const files = [path.join(home || path.join(userHome, '.kimi-code'), 'config.toml')];
  for (let dir = cwd ? path.resolve(cwd) : null; dir; ) {
    files.push(path.join(dir, '.kimi-code', 'local.toml'));
    if (fs.existsSync(path.join(dir, '.git'))) break;
    const up = path.dirname(dir); if (up === dir) break; dir = up;
  }
  // 工具名带通配（*、?）的，或点名要确认的那几个工具，都算放开。
  const opens = name => { const tool = String(name || '').trim().split('(')[0]; return !!tool && (/[*?]/.test(tool) || MUTATING.some(t => t.toLowerCase() === tool.toLowerCase())); };
  const field = (body, key) => (new RegExp('(?:^|[\\s{,])' + key + '\\s*=\\s*["\']([^"\']*)["\']', 'm').exec(body) || [])[1];
  const found = [];
  for (const file of files) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    // 按表头切段：[[permission.rules]]（decision + pattern）、[[permission.allow]]（tool / pattern）、[permission] 里的 allow = [ {...}, ... ]（kimi 2.x 都认）。
    const sections = text.split(/^\s*(?=\[)/m);
    for (const section of sections) {
      const header = (/^\[\[?\s*([\w.]+)\s*\]\]?/.exec(section) || [])[1] || '';
      const body = section.replace(/^\[[^\n]*\n?/, '');
      if (header === 'permission.rules') {
        const pattern = field(body, 'pattern') || field(body, 'tool');
        if (field(body, 'decision') === 'allow' && opens(pattern)) found.push({ file, pattern: pattern.trim() });
      } else if (header === 'permission.allow') {
        const pattern = field(body, 'pattern') || field(body, 'tool');
        if (opens(pattern)) found.push({ file, pattern: pattern.trim() });
      } else if (header === 'permission') {
        const m = /^\s*allow\s*=\s*\[([\s\S]*?)\]\s*$/m.exec(body);
        for (const entry of m ? m[1].matchAll(/(?:tool|pattern)\s*=\s*["']([^"']*)["']|["']([^"']+)["']/g) : []) {
          const pattern = entry[1] ?? entry[2];
          if (opens(pattern)) found.push({ file, pattern: pattern.trim() });
        }
      }
    }
  }
  return found.filter((f, i) => found.findIndex(g => g.file === f.file && g.pattern === f.pattern) === i);
}
// 启动时：说清文件和规则、给三条出路；会话中收紧被拒：说明仍是完全放开，下一步只写「删掉哪个文件里的哪条再切」。
function allowRulesError(found, midway = false) {
  const list = found.map(f => f.file + '：' + f.pattern).join('；');
  const files = [...new Set(found.map(f => f.file))].join('、'), patterns = [...new Set(found.map(f => f.pattern))].join('、');
  return Object.assign(new Error(midway
    ? 'Kimi Code 配置里有放行规则（' + list + '），卡片的权限档管不住它，这次没有切换，仍保持「完全放行」。请删掉 ' + files + ' 里的 ' + patterns + ' 后再切。'
    : 'Kimi Code 配置里有放行规则（' + list + '），卡片的权限档管不住它。请删掉这几条规则，或在启动中心选「完全放行」，或改用 Hub 模型线路。'), { code: 'KIMI_ALLOW_RULES' });
}
// config.toml：这条线路的全部模型都写上（卡片里可以换模型）；钥匙只写变量名；最后是这个会话这一档的权限规则。
function kimiConfigToml(route, modelId, rules = '') {
  const provider = route.provider;
  const lines = [`default_model = ${tomlString(`${provider}/${modelId}`)}`, '', `[providers.${tomlString(provider)}]`, 'type = "openai"',
    `base_url = ${tomlString(route.baseURL)}`, `api_key_env = ${tomlString(KEY_ENV)}`];
  for (const id of route.models) {
    lines.push('', `[models.${tomlString(`${provider}/${id}`)}]`, `provider = ${tomlString(provider)}`, `model = ${tomlString(id)}`,
      `max_context_size = ${Math.max(8192, Number(route.contextOf(id)) || 128000)}`,
      // 目录声明能收图片的公司模型加 image_in（Issue #191；kimi 自己按 declared.has("image_in") 判断能否看图）。
      `capabilities = [ "tool_use"${route.thinking ? ', "thinking"' : ''}${(route.imageModels || []).includes(id) ? ', "image_in"' : ''} ]`);
  }
  // 不写 [workspace] require_trust = false：那样每个目录都算受信，项目里的 .kimi-code/local.toml 规则和 mcp.json 不问就加载（审查 P1-1）。
  // 卡片（kimi acp 无头运行）不信任工作目录，项目级配置不加载；终端第一次进目录的信任提示见 terminalPrelude。
  if (rules) lines.push('', rules);
  return lines.join('\n') + '\n';
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, 'utf8');
  fs.renameSync(temp, file);
}

// 权限档：没传或不认的档按主进程缺省「完全放开」（组队、群聊等后台会话不经启动中心）。
function permissionFor(mode, bin) {
  const normalized = require('./permission-modes').normalize('kimi', mode) || 'bypassPermissions';
  return { mode: normalized, terminalFlag: bin ? terminalFlags(bin)[normalized] : TERMINAL_FLAGS[normalized],
    policy: normalized === 'bypassPermissions' ? 'bypass' : 'ask' };
}

// 线路解析（卡片、终端共用）：返回这次用的线路、模型和要并进会话环境的变量。
// opts：id、model、permissionMode、autonomous。native 线路不改 KIMI_CODE_HOME，用用户自己的 Kimi 登录。
function resolveLaunch(opts = {}, config = {}, dataDir, baseEnv = process.env, surface = 'card') {
  const launch = resolveRoute(opts, config, dataDir, baseEnv, surface);
  // kimi 在 Windows 上跑命令要 Git Bash：用户没指定时用 Hub 找到的那份（用户已装 → Hub 的 Git 组件），卡片和终端一样。
  if (!envGet(baseEnv, 'KIMI_SHELL_PATH')) {
    let bash = '';
    try { bash = require('./git-bash').findGitBash(baseEnv) || ''; } catch (_) {}
    if (bash) launch.env = { ...launch.env, KIMI_SHELL_PATH: bash };
  }
  return launch;
}
function resolveRoute(opts = {}, config = {}, dataDir, baseEnv = process.env, surface = 'card') {
  dataDir = dataDir || require('./data-dir').getHubDataDir();
  let model = String(opts.model || '').trim();
  const hub = model ? isHubModel(model) : !!defaultKimiModel(config, baseEnv, { dataDir, sessionId: opts.id });
  // 公司版用不了 Kimi 自己的登录（公司内网）：一条 Hub 线路都没有时报原因，不静默落到它自带的模型。
  if (!model && !hub && config.companyCli) throw require('./hub-route-proxy').noRouteError('Kimi Code', 'KIMI_COMPANY_ROUTE_NOT_READY');
  if (!hub) return { route: null, model: model && nativeModelConfigured(model, baseEnv) ? model : '', env: {}, secrets: [], profileId: 'kimi:native', home: null };
  const routes = availableRoutes(config, baseEnv, { dataDir, sessionId: opts.id, contextWindowOverride: opts.contextWindowOverride });
  const problem = model ? savedRouteProblem(model, routes) : null;
  if (problem) throw Object.assign(new Error(problem.message), { code: 'KIMI_ROUTE_MISSING', route: problem });
  if (!model && routes[0]) model = `${routes[0].provider}/${routes[0].defaultModel}`;
  let { provider, id } = splitModel(model);
  const route = routes.find(r => r.provider === provider);
  if (!route) throw Object.assign(new Error('这个 Kimi Code 会话的模型线路不可用，请新建会话重新选模型'), { code: 'KIMI_ROUTE_MISSING' });
  // 公司线路换了上游（CodeAgent ↔ API 网关）后存的模型不在表里：改用这条线路的默认模型（和 opencode 一致）。
  if (id && !route.models.includes(id)) { id = route.defaultModel; model = `${provider}/${id}`; }
  if (route.own && config.dshApiKeyNeedsInput) throw new Error(require('./own-api-secrets').KEY_NEEDED);
  const home = sessionHome(dataDir, opts.id);
  // 权限规则按这次的界面（卡片 / 终端）和档写；卡片中途换档时再按新档重写（writeConfig）。
  const writeConfig = (side, mode) => writeAtomic(path.join(home, 'config.toml'), kimiConfigToml(route, id, permissionRules(side, mode)));
  writeConfig(surface, permissionFor(opts.autonomous === true ? null : opts.permissionMode).mode);
  const env = { KIMI_CODE_HOME: home, [KEY_ENV]: route.key };
  return { route, model, env, secrets: [route.key], profileId: 'kimi:' + route.id, home, writeConfig };
}

// kimi 自己认的环境变量：KIMI_MODEL_* 会直接盖掉 config.toml 的模型（Hub 线路会被带偏、报 Authentication required），
// KIMI_CODE_DANGEROUS_COMMAND_GUARD / KIMI_CODE_TRUST_WORKSPACE 会关掉危险命令确认、把工作目录当受信（审查 P1-4）。
// Hub 线路去掉全部 KIMI_*（只留 KIMI_SHELL_PATH）；Kimi 自己的登录线路只去掉放宽权限的两个。卡片、终端都用这一份；关掉自动更新。
// 群聊成员的 Kimi 终端：建群时用户选的就是工作目录，等于已同意信任（和 Claude 成员预信任同一口径，负责人 #1724）。
//   Kimi 2.x 认 KIMI_CODE_TRUST_WORKSPACE，当前目录按受信处理、不弹「Trust this project?」；0.27 没有信任框，忽略此变量。
//   只给群成员：用户自己开的 Kimi 终端照旧由用户在信任框里决定（scrubKimiEnv 去掉的是从外部环境继承来的这一项）。
//   只在群工作目录是用户明确选的、原样用上的（groupWorkspaceExplicit），且不是用户目录或它的上级目录时才带：
//   没选目录退回用户目录、选的目录不在了退回上级目录，都不算用户同意信任（复审 P1-1）。
function groupMemberTrustEnv(opts = {}, env = process.env) {
  if (!opts || !opts.meetingId || opts.groupWorkspaceExplicit !== true || !opts.cwd) return {};
  const norm = p => path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase();
  const cwd = norm(opts.cwd);
  // 盘符根这类文件系统根目录太宽，不预信任。
  const resolvedCwd = path.resolve(String(opts.cwd));
  if (path.parse(resolvedCwd).root.replace(/[\\/]+$/, '').toLowerCase() === cwd) return {};
  const home = envGet(env, 'USERPROFILE') || envGet(env, 'HOME') || os.homedir();
  if (home) {
    const h = norm(home);
    // 用户目录本身或它的上级（盘符根等）：不预信任。
    if (h === cwd || h.startsWith(cwd + path.sep.toLowerCase()) || h.startsWith(cwd + '/') || h.startsWith(cwd + '\\')) return {};
  }
  return { KIMI_CODE_TRUST_WORKSPACE: '1' };
}
function scrubKimiEnv(env, hubRoute) {
  for (const name of Object.keys(env)) {
    const low = name.toLowerCase();
    if (['kimi_code_dangerous_command_guard', 'kimi_code_trust_workspace'].includes(low)
      || (hubRoute && /^kimi_/.test(low) && low !== 'kimi_shell_path')) delete env[name];
  }
  env.KIMI_CODE_NO_AUTO_UPDATE = '1';
  env.KIMI_CLI_NO_AUTO_UPDATE = '1';
  return env;
}
// 会话环境清理：Hub 令牌、别家工具的会话变量不带给 kimi（它跑的命令会继承整份环境）；走 Hub 线路时再去掉别家模型钥匙。
function cleanEnv(baseEnv, hubRoute) {
  const env = { ...baseEnv };
  for (const name of Object.keys(env)) {
    const low = name.toLowerCase();
    if (/^(claude_hub_(?!session_id$|port$|data_dir$)|claude_env_file|claude_securestorage|hub_bridge_|hub_feishu_|mobile_|ai_team_hub_callback|codex_thread|codex_session|ai_hub_kimi_)/.test(low)
      || ['electron_run_as_node', 'node_options', 'claudecode', 'claude_config_dir', 'ai_hub_token_plan_key'].includes(low)
      || (hubRoute && (/(_api_key|_base_url|_auth_token)$/.test(low) || low === 'kimi_code_home') && !/^(github|gh|git)_/.test(low))) delete env[name];
  }
  // 国内端点默认直连（和原来的 kimi 终端会话一致）：去掉 Hub 的海外代理。
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) delete env[k];
  return scrubKimiEnv(env, hubRoute);
}

// ---------- 卡片（ACP）启动参数，交给 AcpSession ----------
// opts：id、cwd、model、acpSid / kimiSid（恢复用）、permissionMode、autonomous、nativeRuntime。
function buildKimiAcpOptions(kind, opts, config = {}, dataDir, baseEnv = process.env) {
  const runtime = resolveKimiRuntime(baseEnv);
  if (!runtime) throw new Error('没有找到 Kimi Code。' + KIMI_INSTALL_HINT);
  dataDir = dataDir || require('./data-dir').getHubDataDir();
  const launch = resolveLaunch(opts, config, dataDir, baseEnv, 'card');
  if (launch.route) requireV2(runtime);
  const env = cleanEnv(baseEnv, !!launch.route);
  Object.assign(env, launch.env);
  if (launch.route?.id === 'company') { try { require('./company-model-proxy').applyEndpointNoProxy(env, { origin: launch.route.baseURL }); } catch (_) {} }
  const perm = permissionFor(opts.autonomous === true ? null : opts.permissionMode);
  const current = { mode: perm.mode };
  // Kimi 自己的登录线路用用户自己的配置，Hub 改不了：里面（或项目 .kimi-code/local.toml）有放开命令、写文件的规则时，
  // 「每步确认 / 自动改文件 / 只讨论不改」都管不住，卡片不启动并说清是哪个文件（审查 P1-1）。
  const nativeCheck = (mode, midway = false) => {
    if (launch.route || mode === 'bypassPermissions') return;
    const found = nativeAllowRules(envGet(env, 'KIMI_CODE_HOME') || null, opts.cwd, baseEnv);
    if (found.length) throw allowRulesError(found, midway);
  };
  nativeCheck(perm.mode);
  const rawSid = String(opts.acpSid || opts.kimiSid || '').trim();
  if (rawSid && !SID.test(rawSid)) throw new Error('这个 Kimi Code 会话的记录编号已损坏，没法接着聊；请新建一个 Kimi Code 会话');
  return { id: opts.id, kind: 'kimi', cwd: opts.cwd, home: launch.home,
    // 选了模型就按名字切（kimi 的模型编号是「provider/模型」别名）；没选用 Kimi 自己的默认模型。
    model: launch.model || undefined, hubModel: launch.model, route: launch.route ? launch.route.id : 'native',
    profileId: launch.profileId, permissionPolicy: CARD_MODES[perm.mode].policy, defaultMode: CARD_MODES[perm.mode].agentMode, permissionMode: perm.mode,
    permissionModes: CARD_MODES, relaxedModelNames: true,
    // kimi 的 plan 模式不拦命令：只讨论不改时 Hub 把执行、删除、移动也拒掉；kimi 写、改文件接受工作目录外的绝对路径：自动改文件档要看路径。
    planRejectKinds: ['edit', 'execute', 'delete', 'move'], acceptEditsNeedsPaths: true,
    // Hub 线路换档：按新档重写会话专属配置的权限规则；进出「只讨论不改」时规则变了（禁命令），重启进程按原会话接回才生效。
    ...(launch.writeConfig ? { prepareMode: mode => {
      launch.writeConfig('card', mode);
      const restart = (mode === 'plan') !== (current.mode === 'plan');
      current.mode = mode;
      return restart ? 'restart' : null;
    } } : {
      // Kimi 自己的登录线路：从「完全放开」收紧时复查用户配置里的放行规则，查到就不切（不假装切成功）；
      // 查不到也按原会话重启一次——kimi 启动时读的规则还留在进程里（用户刚按提示删掉规则时，不重启旧规则照样放行）。
      prepareMode: mode => {
        nativeCheck(mode, true);
        const restart = current.mode === 'bypassPermissions' && mode !== 'bypassPermissions';
        current.mode = mode;
        return restart ? 'restart' : null;
      } }),
    // 恢复时也按会话记录的档设一次（终端里聊过、卡片没存过档位时不会落回 kimi 的默认档）；终端里聊过的轮次从回放补进卡片。
    applyModeOnResume: true, importReplayTurns: true,
    resumeId: rawSid || undefined, restoredRuntime: opts.nativeRuntime,
    storeDir: path.join(dataDir, 'acp-history'),
    runtime: { version: runtime.version, source: runtime.source, bin: runtime.bin },
    // 130 MB 的单文件程序冷启动、长会话 session/load 回放在忙的电脑上会超过默认 30 秒（2026-12-08 整机满载时实测 initialize 超时）。
    launch: { command: runtime.bin, args: ['acp'], cwd: opts.cwd, env, secrets: launch.secrets, timeoutMs: 120000 } };
}

// ---------- 终端启动参数（session-manager 的 kimi PTY 用）----------
// 返回要并进会话环境的变量、模型别名与权限参数。native 线路不动环境。
function terminalLaunch(opts, config = {}, dataDir, baseEnv = process.env) {
  const launch = resolveLaunch(opts, config, dataDir, baseEnv, 'terminal');
  const runtime = resolveKimiRuntime(baseEnv);
  if (launch.route && runtime) requireV2(runtime);
  const perm = permissionFor(opts.autonomous === true ? null : opts.permissionMode, runtime?.bin || null);
  return { bin: runtime?.bin || null, env: launch.env, hubRoute: !!launch.route, model: launch.model, permissionFlag: perm.terminalFlag, permissionMode: perm.mode, profileId: launch.profileId };
}

module.exports = { KIMI_VERSION, KIMI_INSTALL_HINT, ROUTE_LABELS, KEY_ENV, TERMINAL_FLAGS, LEGACY_TERMINAL_FLAGS, SID,
  legacyFlags, terminalFlags, sessionDirFor, permissionRules, nativeAllowRules, majorVersion, scrubKimiEnv, CARD_MODES, terminalReady, terminalPrelude,
  resolveKimiRuntime, diagnoseKimi, availableRoutes, routeLabel, kimiRouteModelOptions, defaultKimiModel, savedRouteProblem, isHubModel,
  sessionHome, kimiConfigToml, nativeModelConfigured, permissionFor, resolveLaunch, cleanEnv, buildKimiAcpOptions, terminalLaunch, groupMemberTrustEnv };
