'use strict';
// Qwen Code（千问官方开源 CLI，Apache-2.0）卡片方式与模型线路（2026-12-08）。
//
// 卡片 = 官方 ACP 服务 `qwen --acp`，由 Hub 的 ACP 卡片会话驱动（core/acp-session.js）；终端 = qwen 自己的 TUI（qwen --resume <id>）。
// 两边用同一个原生会话编号（uuid，ACP 的 sessionId 就是 qwen 落盘的 chats/<id>.jsonl），卡片 ⇄ 终端由通用冷交接适配器接续
// （core/channel/adapters/acp-cli.js，族表 core/acp-cli-families.js）。
//
// 模型线路：Hub 线路（公司模型 / 自有接口 / DeepSeek / Token Plan），和 opencode、Kimi 同一套（core/opencode-cli-profile.js availableRoutes）。
// qwen 自己的登录（Qwen OAuth）已被官方移除（0.29 的 `qwen auth` 标注 removed），所以只走 Hub 线路。
// 每个 Hub 会话一个 QWEN_HOME（Hub 数据目录下），写好这条线路的 settings.json（OpenAI 兼容 baseUrl），钥匙只放环境变量（envKey）。
// 终端和卡片共用这个目录，同一会话两边都接得上。
//
// 权限（前两批审查的教训，2026-12-08 用 qwen 0.29.6 真机探针核过）：
//   - 项目 .qwen/settings.json 里的 permissions.allow / tools.approvalMode:"yolo" 会让 qwen 不问就写文件（实测：不开目录信任时写文件 0 次确认）。
//     Hub 打开 qwen 的目录信任（security.folderTrust.enabled，放在 Hub 指定的系统级设置里，项目改不掉），信任清单用会话自己的空文件：
//     工作目录一律按不受信处理，项目级设置整段不加载（实测：同样的项目配置下写文件仍弹 1 次确认）。
//   - 用户级配置就是会话自己的 QWEN_HOME/settings.json（Hub 写），用户自己 ~/.qwen 的放行规则不进来。
//   - 「始终允许」：卡片不给（core/acp-session.js 有「允许一次」时去掉始终允许）；终端里用户点的始终允许只记在这个会话自己的目录里，
//     收紧档位时按原会话重启进程（prepareMode 返回 restart），进程里记着的放行一并清掉。
//   - 环境变量：QWEN_* / OPENAI_* / DASHSCOPE_* 等会改模型、地址、权限的变量全部去掉，再由 Hub 写回这条线路的值。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const QWEN_VERSION = '0.29.6';   // 组件包里装的版本（2026-12-08 本机 ACP 实测）
const QWEN_PACKAGE = '@qwen-code/qwen-code';
const QWEN_ENTRY = QWEN_PACKAGE + '/cli.js';
const QWEN_MIN_NODE = '22.0.0';  // package.json engines
const QWEN_INSTALL_HINT = '请在启动中心点「一键安装 Qwen Code」（从公司内源下载，装进 Hub 自己的目录）；用 npm 全局装过的会自动识别';
const ROUTE_LABELS = { company: '公司模型', own: '自有接口', deepseek: 'DeepSeek API', tokenplan: 'Token Plan' };
const KEY_ENV = 'AI_HUB_QWEN_API_KEY';
// Hub 权限档 → qwen 的 approval-mode（终端启动参数；卡片里 qwen 一直以 default 跑、Hub 按档代答，见 CARD_MODES）。
// qwen 的 auto 档是「模型分类器判断安全的自动放行」，不对应 Hub 的任何一档，不用。
const TERMINAL_MODES = Object.freeze({ bypassPermissions: 'yolo', acceptEdits: 'auto-edit', default: 'default', plan: 'plan' });
const CARD_MODES = Object.freeze({
  bypassPermissions: Object.freeze({ policy: 'bypass', agentMode: 'default' }),
  acceptEdits: Object.freeze({ policy: 'acceptEdits', agentMode: 'default' }),
  default: Object.freeze({ policy: 'ask', agentMode: 'default' }),
  plan: Object.freeze({ policy: 'plan', agentMode: 'plan' }),
});
const SID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const envGet = (env, name) => { const k = Object.keys(env || {}).find(x => x.toLowerCase() === name.toLowerCase()); return k ? String(env[k] || '') : ''; };
const isFile = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { return null; } };

// ---------- 找 qwen 与 Node ----------
function runtimeAt(root, source) {
  const entryPath = path.join(root, 'node_modules', ...QWEN_ENTRY.split('/'));
  if (!isFile(entryPath)) return null;
  return { root, entryPath, source, version: readJson(path.join(root, 'node_modules', QWEN_PACKAGE, 'package.json'))?.version || '' };
}
// 用户自己全局装的 qwen 可能在的根目录（根目录下有 node_modules）：npm 全局目录、PATH 上 qwen.cmd 所在目录。
function userRoots(env = process.env) {
  const roots = [envGet(env, 'NPM_CONFIG_PREFIX')];
  const appdata = envGet(env, 'APPDATA');
  if (appdata) roots.push(path.join(appdata, 'npm'));
  for (const dir of envGet(env, 'PATH').split(path.delimiter).map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    if (['qwen.cmd', 'qwen.ps1', 'qwen'].some(name => isFile(path.join(dir, name)))) roots.push(dir, path.dirname(dir));
  }
  const seen = new Set();
  return roots.filter(r => r && path.isAbsolute(r)).filter(r => { const k = path.resolve(r).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}
// 找 qwen：显式指定（cli.js 或包目录）→ 用户全局装的 → Hub 一键安装的那份。只读文件、不起进程。
function resolveQwenRuntime(env = process.env) {
  const explicit = envGet(env, 'AI_HUB_QWEN_PATH').trim();
  if (explicit) {
    const file = isFile(explicit) ? explicit : path.join(explicit, 'cli.js');
    return isFile(file) ? { root: null, entryPath: file, source: 'user', explicit: true, envVar: 'AI_HUB_QWEN_PATH', version: readJson(path.join(path.dirname(file), 'package.json'))?.version || '' } : null;
  }
  let own = null;
  for (const root of userRoots(env)) { own = runtimeAt(root, 'user'); if (own) break; }
  // 用户在 Hub 里更新过、自己装的那份更旧时，先用 Hub 这份；自己那份更新时用回自己的（core/cli-tools/registry.js preferredManaged）。
  try { const m = require('./cli-tools/registry').preferredManaged('qwen', env, own), hit = m && runtimeAt(m.dir, 'hub'); if (hit) return hit; } catch (_) {}
  if (own) return own;
  try {
    const m = require('./cli-tools/registry').managed('qwen', env);
    const hit = m && runtimeAt(m.dir, 'hub');
    if (hit) return hit;
  } catch (_) {}
  return null;
}
// 给 qwen 用的 Node（22 以上）：和 pi 同一份查找（Hub 一键安装的 Node、本机常见安装目录、定位中心的清单）。
function nodeFor(env = process.env) {
  try { return require('./pi-cli-profile').nodeFor(env, QWEN_MIN_NODE) || ''; } catch (_) { return ''; }
}
function diagnoseQwen(env = process.env) {
  const runtime = resolveQwenRuntime(env);
  if (!runtime) return { state: 'none', message: '没有找到 Qwen Code。' + QWEN_INSTALL_HINT };
  const node = nodeFor(env);
  if (!node) return { state: 'no-node', version: runtime.version, source: runtime.source,
    message: 'Qwen Code 需要 Node.js 22 或更新版本，本机没有找到；一键安装 Qwen Code 时会顺带装好 Node.js' };
  return { state: 'ready', version: runtime.version, source: runtime.source, entryPath: runtime.entryPath, node };
}
function requireRuntime(env) {
  const runtime = resolveQwenRuntime(env);
  if (!runtime) throw Object.assign(new Error('没有找到 Qwen Code。' + QWEN_INSTALL_HINT), { code: 'QWEN_MISSING' });
  const node = nodeFor(env);
  if (!node) throw Object.assign(new Error('Qwen Code 需要 Node.js 22 或更新版本，本机没有找到。' + QWEN_INSTALL_HINT), { code: 'QWEN_NO_NODE' });
  return { ...runtime, node };
}

// ---------- 终端（qwen 自己的 TUI）----------
// 就绪：输入框或底部状态栏出现，且没停在目录信任、选认证方式这类对话框上（qwen 0.29.6 真机读屏）。
const AUTH_RE = /How would you like to authenticate|Select Auth Method|requires (?:login|authentication)/i;
const TRUST_RE = /Do you trust this folder\?/i;
function terminalReady(text) {
  const t = String(text || '');
  // 输入框前缀随档位变（每步确认「❯」、YOLO「*」），底部状态栏「➜ <目录> · <模型>」各档都有：两者任一出现即可。
  const prompt = /(?:❯|^\s*\*)\s*(?:[─━-]{8,}|输入您的消息|Type your message)/m.test(t) || /➜\s+[^\n·]+·\s*\S/.test(t);
  return prompt && !AUTH_RE.test(t) && !TRUST_RE.test(t);
}
// 信任提示：Hub 在会话自己的信任清单里把工作目录记成 DO_NOT_TRUST（或完全放开时 TRUST_FOLDER），qwen 不再弹「Do you trust this folder?」，
// 不需要代按键（以前按 Esc 会在提示关掉后继续按、误触「回退对话」，审查 P1-2）。仍弹出时不算就绪（terminalReady），交给用户自己看。
function terminalPrelude() { return null; }

// ---------- 模型线路 ----------
function availableRoutes(config = {}, env = process.env, { dataDir, sessionId, contextWindowOverride } = {}) {
  return require('./opencode-cli-profile').availableRoutes(config, env, { dataDir, sessionId: sessionId || 'qwen-catalog', agent: 'qwen', contextWindowOverride });
}
const routeLabel = route => route.gateway ? 'API 网关' : ROUTE_LABELS[route.id] || route.id;
const splitModel = value => require('./opencode-cli-profile').splitModel(value);
const HUB_PROVIDER = /^hub-(company|own|deepseek|tokenplan)$/;
const isHubModel = model => HUB_PROVIDER.test(splitModel(model).provider);
// 线路顺序：按量付费的 DeepSeek API 排最后（有别的线路时不默认用它，审查 P1-4；公司版公司线路仍排第一）。
function orderedRoutes(config = {}, env = process.env, extra = {}) {
  const routes = availableRoutes(config, env, extra);
  return [...routes.filter(r => r.id !== 'deepseek'), ...routes.filter(r => r.id === 'deepseek')];
}
function qwenModelOptions(config = {}, env = process.env, extra = {}) {
  const options = [];
  for (const route of orderedRoutes(config, env, extra)) {
    for (const id of route.models) options.push({ id: `${route.provider}/${id}`, label: `${id} · ${routeLabel(route)}`, source: 'qwen-' + route.id });
  }
  return options;
}
function defaultQwenModel(config = {}, env = process.env, extra = {}) {
  const route = orderedRoutes(config, env, extra)[0];
  return route ? `${route.provider}/${route.defaultModel}` : '';
}
function savedRouteProblem(model, routes) {
  const problem = require('./opencode-cli-profile').savedRouteProblem(model, routes);
  return problem && { ...problem, message: problem.message.replace('opencode 会话', 'Qwen Code 会话') };
}

// Hub 会话 → 它自己的目录（会话 id 取哈希，不拼进路径）；QWEN_HOME 是其中的 .qwen（卡片读用量按 <home>/.qwen/usage，core/acp-session.js）。
function sessionRoot(dataDir, id) {
  return path.join(dataDir || require('./data-dir').getHubDataDir(), 'qwen', 'sessions', createHash('sha256').update(String(id)).digest('hex').slice(0, 24));
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
}
// 只讨论不改时禁用的 qwen 内置工具（审查 P1-3）：这些工具不发权限请求、qwen 的 plan 模式也不拦（不报确认详情的工具 isPlanModeBlocked 一律放过），
// 会建 git worktree / 分支、联网、建定时任务、派子任务、写记忆等。只读的读文件、搜索、列目录、提问、出方案不在里面。
const PLAN_EXCLUDED_TOOLS = Object.freeze(['enter_worktree', 'exit_worktree', 'exit_plan_mode', 'web_fetch', 'web_search', 'write_file', 'edit', 'notebook_edit',
  'cron_create', 'cron_delete', 'task_create', 'task_update', 'task_stop', 'team_create', 'team_delete', 'team_plan_approval', 'send_message',
  'request_shutdown', 'create_sub_session', 'agent', 'exec', 'monitor', 'workflow', 'autofix_pr', 'save_memory', 'manage_memory', 'image_gen',
  'artifact', 'record_artifact', 'record_source', 'report_findings', 'update_goal', 'loop_wakeup']);
// 用户级设置只留这几段（界面偏好、通用、模型、上下文）；其余（hooks、mcpServers、env、extensions、permissions、tools ...）一律不带（审查 P2-2）。
const USER_SETTINGS_KEEP = Object.freeze(['ui', 'general', 'model', 'context', 'output']);
// 会话目录里的三份文件：用户级设置（线路、模型）、Hub 指定的系统级设置（目录信任、只讨论不改时禁用的工具，最高优先级、项目改不掉）、信任清单。
// 信任清单：只有「终端 + 完全放开」信任工作目录（qwen 在不受信目录里不许 yolo）；其余把工作目录明确记成 DO_NOT_TRUST——
// 不写的话 qwen 会弹「Do you trust this folder?」且默认选中「信任」（审查 P1-2）。每次启动、每次换档都整份重写（审查 P1-1）。
function writeQwenFiles(root, route, modelId, { trustCwd = null, cwd = null, mode = null } = {}) {
  const qwenHome = path.join(root, 'home', '.qwen');
  const saved = readJson(path.join(qwenHome, 'settings.json')) || {};
  const kept = Object.fromEntries(USER_SETTINGS_KEEP.filter(k => saved[k] && typeof saved[k] === 'object' && !Array.isArray(saved[k])).map(k => [k, saved[k]]));
  const settings = { ...kept,
    security: { auth: { selectedType: 'openai' }, folderTrust: { enabled: true } },
    model: { ...(kept.model || {}), name: modelId },
    modelProviders: { openai: route.models.map(id => ({ id, name: id, baseUrl: route.baseURL, envKey: KEY_ENV,
      generationConfig: { contextWindowSize: Math.max(8192, Number(route.contextOf(id)) || 128000),
        ...(route.id === 'company' && !route.gateway ? { maxTokens: 32768 } : {}) } })) },
    general: { ...(kept.general || {}), enableAutoUpdate: false, disableAutoUpdate: true } };
  writeAtomic(path.join(qwenHome, 'settings.json'), JSON.stringify(settings, null, 2));
  writeAtomic(path.join(root, 'system-settings.json'), JSON.stringify({ security: { folderTrust: { enabled: true } },
    ...(mode === 'plan' ? { tools: { exclude: PLAN_EXCLUDED_TOOLS } } : {}) }, null, 2));
  writeAtomic(path.join(root, 'system-defaults.json'), '{}');
  const folder = trustCwd || cwd;
  writeAtomic(path.join(root, 'trusted-folders.json'), JSON.stringify(folder ? { [path.resolve(folder)]: trustCwd ? 'TRUST_FOLDER' : 'DO_NOT_TRUST' } : {}, null, 2));
  return { qwenHome };
}

// 起新 qwen 进程前清掉会话记录的归档锁（<编号>.jsonl.archive-generation.lock 目录）：旧进程被 Hub 按进程树结束时
// 若正拿着这把锁，锁会留下，60 秒内新进程拿不到，终端里聊的轮次就不写进记录、切回卡片补不回来（2026-12-09 真机复现：
// 卡片进过只讨论不改档后交接到终端，终端这一轮 0 条记录）。只在建会话（Hub 已确认旧进程退出）时清，只清这个会话自己目录里的。
function clearStaleChatLocks(qwenHome) {
  const projects = path.join(qwenHome, 'projects');
  let dirs = [];
  try { dirs = fs.readdirSync(projects, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(projects, d.name, 'chats')); } catch { return 0; }
  let cleared = 0;
  for (const chats of dirs) {
    let entries = [];
    try { entries = fs.readdirSync(chats, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || !/\.jsonl\.archive-generation\.lock$/.test(e.name)) continue;
      try { fs.rmSync(path.join(chats, e.name), { recursive: true, force: true }); cleared++; } catch (_) {}
    }
  }
  return cleared;
}

function permissionFor(mode) {
  const normalized = require('./permission-modes').normalize('qwen', mode) || 'bypassPermissions';
  return { mode: normalized, terminalMode: TERMINAL_MODES[normalized] };
}

// 旧千问列表的占位名仍按默认线路处理。其他公司型号（含目录里的内部名、菜单名、简写）不带线路时也要保留，供下面按公司目录解析。
function namedCompanyModel(text, route) {
  const family = require('./company-proxy/model-catalog.cjs').familyOf(text);
  return route?.id === 'company' && !!family && family !== 'qwen';
}
// 线路解析（卡片、终端共用）：返回这次用的线路、模型和要并进会话环境的变量。opts：id、model、permissionMode、autonomous。
function resolveLaunch(opts = {}, config = {}, dataDir, baseEnv = process.env, { trustCwd = null, mode = null } = {}) {
  dataDir = dataDir || require('./data-dir').getHubDataDir();
  let model = String(opts.model || '').trim();
  const routes = availableRoutes(config, baseEnv, { dataDir, sessionId: opts.id, contextWindowOverride: opts.contextWindowOverride });
  // 卡片里 qwen 报回的模型是不带线路的名字（如 mock-model）：恢复、交接时按名字找回它所在的线路，找不到再用默认线路。
  if (model && !isHubModel(model)) {
    const hit = routes.find(r => r.models.includes(model)) || (namedCompanyModel(model, routes[0]) && routes[0])
      || (opts.strictModel === true && routes[0] ? routes[0] : null);
    model = hit ? `${hit.provider}/${model}` : '';
  }
  const problem = model ? savedRouteProblem(model, routes) : null;
  if (problem) throw Object.assign(new Error(problem.message), { code: 'QWEN_ROUTE_MISSING', route: problem });
  if (!routes.length) throw Object.assign(new Error('Qwen Code 要用 Hub 的模型线路，Hub 里还没有可用的：请在设置里接好公司模型、自有接口、DeepSeek API 或 Token Plan 其中一条'), { code: 'QWEN_ROUTE_MISSING' });
  if (!model) model = `${routes[0].provider}/${routes[0].defaultModel}`;
  let { provider, id } = splitModel(model);
  let route = routes.find(r => r.provider === provider);
  if (!route) throw Object.assign(new Error('这个 Qwen Code 会话的模型线路不可用，请新建会话重新选模型'), { code: 'QWEN_ROUTE_MISSING' });
  // 公司模型与 API 网关：和 Claude Code / Codex / DSH 用同一套解析（菜单名、简写、下架后换哪个）。
  let modelChange = null;
  if (id && route.id === 'company' && !route.models.includes(id)) {
    const proxy = require('./company-model-proxy'), line = { dataDir, gateway: route.gateway === true };
    if (opts.strictModel === true) proxy.launchModel(id, { ...line, strict: true });
    const picked = proxy.chooseLaunchModel(id, line);
    if (picked.retired) modelChange = { from: picked.retired, to: picked.id };
    id = picked.id;
    model = `${provider}/${id}`;
    // 目录还没拉到时型号原样往下传：给千问的模型表也要带上它。
    if (!route.models.includes(id)) route = { ...route, models: [...route.models, id] };
  }
  // 其他线路换了上游后，沿用原有的默认值；但用户当场点名（strictModel）不存在的型号时明确报错并列出可选型号。
  if (id && !route.models.includes(id)) {
    if (opts.strictModel === true) {
      throw Object.assign(new Error(`当前 Qwen Code 线路里没有 ${id}（当前可用：${route.models.slice(0, 12).join('、') || route.defaultModel}）。请重新选择模型。`),
        { code: 'MODEL_NOT_IN_CATALOG', status: 422, notSent: true });
    }
    id = route.defaultModel; model = `${provider}/${id}`;
  }
  if (route.own && config.dshApiKeyNeedsInput) throw new Error(require('./own-api-secrets').KEY_NEEDED);
  const root = sessionRoot(dataDir, opts.id);
  const files = { trustCwd, cwd: opts.cwd || null, mode };
  const { qwenHome } = writeQwenFiles(root, route, id, files);
  clearStaleChatLocks(qwenHome);
  const env = { QWEN_HOME: qwenHome, [KEY_ENV]: route.key,
    // qwen 也认这几个变量（设置里的 envKey 之外的兜底）：一律写成这条线路的值，项目 .env 里的同名变量盖不过已设置的值。
    OPENAI_API_KEY: route.key, OPENAI_BASE_URL: route.baseURL, OPENAI_MODEL: id,
    QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(root, 'system-settings.json'),
    QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(root, 'system-defaults.json'),
    QWEN_CODE_TRUSTED_FOLDERS_PATH: path.join(root, 'trusted-folders.json'),
    QWEN_CODE_DISABLE_AUTO_UPDATE: '1', QWEN_CODE_NO_RELAUNCH: '1',
    // 用户目录下 ~/.qwen/.env、~/.env 里的同名变量盖不过已设置的值：会改系统提示、认证方式、模型、审批记录位置的这几个都由 Hub 定（审查 P2-1）。
    QWEN_SYSTEM_MD: 'false', QWEN_DEFAULT_AUTH_TYPE: 'openai', QWEN_MODEL: id,
    QWEN_CODE_MCP_APPROVALS_PATH: path.join(root, 'mcp-approvals.json'), QWEN_CODE_HOOK_APPROVALS_PATH: path.join(root, 'hook-approvals.json') };
  // 换档时按新档整份重写（卡片 prepareMode）。
  const rewrite = (nextMode, extra = {}) => writeQwenFiles(root, route, id, { ...files, ...extra, mode: nextMode });
  return { route, model, modelId: id, modelChange, env, secrets: [route.key], profileId: 'qwen:' + route.id, root, home: path.join(root, 'home'), rewrite };
}

// 会话环境清理：Hub 令牌、别家工具的会话变量不带给 qwen（它跑的命令会继承整份环境）；会改模型、地址、权限的 QWEN_* / OPENAI_* 等全部去掉。
function cleanEnv(baseEnv) {
  const env = { ...baseEnv };
  for (const name of Object.keys(env)) {
    const low = name.toLowerCase();
    if (/^(claude_hub_(?!session_id$|port$|data_dir$)|claude_env_file|claude_securestorage|hub_bridge_|hub_feishu_|mobile_|ai_team_hub_callback|codex_thread|codex_session|ai_hub_qwen_|qwen_|openai_|dashscope_|bailian_|gemini_|google_|anthropic_|vertex)/.test(low)
      || ['electron_run_as_node', 'node_options', 'claudecode', 'claude_config_dir', 'ai_hub_token_plan_key', 'cloud_shell'].includes(low)
      || (/(_api_key|_base_url|_auth_token)$/.test(low) && !/^(github|gh|git)_/.test(low))) delete env[name];
  }
  return env;
}
function routeEnv(baseEnv, launch) {
  const env = cleanEnv(baseEnv);
  Object.assign(env, launch.env);
  // 公司模型经本机反代 / 自有接口直连：接口主机绕开外网代理。
  if (launch.route?.id === 'company' || launch.route?.own) { try { require('./company-model-proxy')[launch.route?.own ? 'applyOwnEndpointNoProxy' : 'applyEndpointNoProxy'](env, { origin: new URL(launch.route.baseURL).origin }); } catch (_) {} }
  return env;
}

// ---------- 卡片（ACP）启动参数，交给 AcpSession ----------
// opts：id、cwd、model、acpSid（恢复用）、permissionMode、autonomous、nativeRuntime。
function buildQwenAcpOptions(kind, opts, config = {}, dataDir, baseEnv = process.env) {
  const runtime = requireRuntime(baseEnv);
  dataDir = dataDir || require('./data-dir').getHubDataDir();
  const perm = permissionFor(opts.autonomous === true ? null : opts.permissionMode);
  const launch = resolveLaunch(opts, config, dataDir, baseEnv, { mode: perm.mode });
  const env = routeEnv(baseEnv, launch);
  env.NO_COLOR = '1';
  const current = { mode: perm.mode };
  const rawSid = String(opts.acpSid || '').trim();
  if (rawSid && !SID.test(rawSid)) throw new Error('这个 Qwen Code 会话的记录编号已损坏，没法接着聊；请新建一个 Qwen Code 会话');
  return { id: opts.id, kind: 'qwen', cwd: opts.cwd, home: launch.home,
    model: launch.modelId, hubModel: launch.model, modelChange: launch.modelChange, route: launch.route.id, authMethod: 'openai',
    profileId: launch.profileId, permissionPolicy: CARD_MODES[perm.mode].policy, defaultMode: CARD_MODES[perm.mode].agentMode, permissionMode: perm.mode,
    permissionModes: CARD_MODES, relaxedModelNames: true,
    // 只讨论不改：权限请求只放行只读类别（读、搜索、思考），其余一律拒——切模式（exit_plan_mode）、联网、other、没带类别的都算（审查 P1-3）；
    // 不发权限请求的会改东西的工具由系统级设置在 plan 档禁用（PLAN_EXCLUDED_TOOLS）。写、改文件接受工作目录外的绝对路径：自动改文件档要看路径。
    planAllowKinds: ['read', 'search', 'think'], planRejectKinds: ['edit', 'execute', 'delete', 'move', 'fetch', 'switch_mode', 'other'], acceptEditsNeedsPaths: true,
    // 换档：先按新档整份重写会话配置（清掉会话期间被改过的设置文件），收紧档位、进出只讨论不改（禁用的工具变了）都按原会话重启（审查 P1-1）。
    // 切换失败时 acp-session 会用原档再调一次，配置随之写回原档。
    prepareMode: mode => {
      const rank = { bypassPermissions: 3, acceptEdits: 2, default: 1, plan: 0 };
      launch.rewrite(mode);
      const restart = rank[mode] < rank[current.mode] || (mode === 'plan') !== (current.mode === 'plan');
      current.mode = mode;
      return restart ? 'restart' : null;
    },
    // 首条消息前 qwen 还没把会话落盘（session/load 会报 Resource not found）：零轮换档重启时新开会话（acp-session freshRestartWhenEmpty）。
    freshRestartWhenEmpty: true,
    applyModeOnResume: true, importReplayTurns: true,
    resumeId: rawSid || undefined, restoredRuntime: opts.nativeRuntime,
    storeDir: path.join(dataDir, 'acp-history'),
    runtime: { version: runtime.version, source: runtime.source, entryPath: runtime.entryPath },
    launch: { command: runtime.node, args: [runtime.entryPath, '--acp', '--approval-mode', 'default', '--model', launch.modelId],
      cwd: opts.cwd, env, secrets: launch.secrets, timeoutMs: 120000 } };
}

// ---------- 终端启动参数（session-manager 的 qwen 终端用）----------
// 返回要并进会话环境的变量、可执行与参数。新开（没有原生编号）时预先定好编号（--session-id），卡片接回时按它 session/load。
function terminalLaunch(opts, config = {}, dataDir, baseEnv = process.env) {
  const runtime = requireRuntime(baseEnv);
  const perm = permissionFor(opts.autonomous === true ? null : opts.permissionMode);
  // qwen 在不受信的目录里只许 default / plan（0.29.6 源码：TrustGateError「Cannot enable privileged approval modes in an untrusted folder」）。
  // 完全放开：信任工作目录（项目设置能放开的本来就全放开了）；自动改文件：仍不信任（否则项目里的放行规则能让命令也不问），
  // 终端里按每步确认跑，并把这一点写进提示（不静默降档）；卡片里四档都照常。
  const trust = perm.mode === 'bypassPermissions' && opts.cwd ? opts.cwd : null;
  const launch = resolveLaunch(opts, config, dataDir, baseEnv, { trustCwd: trust, mode: perm.mode });
  const rawSid = String(opts.acpSid || '').trim();
  if (rawSid && !SID.test(rawSid)) throw new Error('这个 Qwen Code 会话的记录编号已损坏，没法接着聊；请新建一个 Qwen Code 会话');
  const sid = rawSid || randomUUID();
  const approvalMode = perm.mode === 'acceptEdits' ? 'default' : perm.terminalMode;
  const notice = perm.mode === 'acceptEdits' ? 'Qwen Code 的真实终端在不受信目录里不允许「自动编辑」，这次终端按「编辑前确认」跑；回到卡片后仍是自动编辑。' : '';
  const args = [runtime.entryPath, '--approval-mode', approvalMode, '--model', launch.modelId, ...(rawSid ? ['--resume', sid] : ['--session-id', sid])];
  return { node: runtime.node, entryPath: runtime.entryPath, args, sid, fresh: !rawSid, env: routeEnv(baseEnv, launch), notice,
    model: launch.model, modelId: launch.modelId, modelChange: launch.modelChange, permissionMode: perm.mode, approvalMode, profileId: launch.profileId, home: launch.home };
}
// ---------- 群聊成员（2026-12-11）：千问 TUI + Hub 钩子（core/qwen-cli-session.js），模型走 Hub 线路 ----------
// 群聊靠每一轮的开始 / 结束信号结算：qwen 自己的 TUI（上面的终端方式）没有这类信号，群里会一直「思考中」；
// 千问终端会话类用 qwen 的钩子（UserPromptSubmit / Stop）给出这两个信号，所以群聊成员用它。
// 老用户在设置里配好了旧千问路线（套餐 Key + 原生 Harness 路径 + Node + 套餐模型）时仍走老路（legacyConfigured），这里只接没配老路的人（公司版、新用户）。
function legacyConfigured(config = {}, env = process.env) {
  if (config.companyCli) return false;
  const profile = config.acp || {};
  const entry = profile.providers?.qwen;
  return !!(entry?.entryPath && profile.nodePath && entry.model && (profile.apiKey || envGet(env, 'AI_HUB_TOKEN_PLAN_KEY')));
}
// 千问会话走哪条路（session-manager 建会话时用）：
//   legacy       旧千问路线（千问终端会话类或 ACP，套餐 Key + 设置里的 Harness 路径）：旧版会话、组队、专用场景、配了老路的群成员；
//   groupHubCli  群聊成员没配老路（公司版、新用户）：千问终端会话类 + Hub 线路（buildQwenCliOptions）；
//   terminal     启动中心新建、选了终端方式：qwen 自己的 TUI（terminalLaunch），没有回合结束信号，不能进群。
const QWEN_OLD_ROUTE_KEYS = ['teamId', 'teamRole', 'hubTeamMember', 'purpose'];
function launchPlan(kind, opts = {}, channelPlan = {}, config = {}, env = process.env) {
  const none = { legacy: false, groupHubCli: false, terminal: false };
  if (String(kind || '').replace(/-resume$/, '') !== 'qwen') return none;
  const newProfile = String(opts.qwenProfileId || opts.acpProfileId || '').startsWith('qwen:');
  const otherOldRoute = QWEN_OLD_ROUTE_KEYS.some(k => !!opts[k]);
  const legacy = !!((opts.acpSid && !newProfile) || otherOldRoute || opts.meetingId);
  const groupHubCli = !!opts.meetingId && !otherOldRoute && (newProfile || (!opts.acpSid && !legacyConfigured(config, env)));
  return { legacy, groupHubCli, terminal: !legacy && channelPlan.runtime !== 'structured' };
}
// 群里没点名模型（或点的是旧列表里的模型名）时的默认线路：有别的线路就不默认用按量付费的 DeepSeek API。
function groupDefaultModel(model, routes) {
  const text = String(model || '').trim();
  if (text && isHubModel(text)) return text;   // 点名了 Hub 线路：照点名的走（线路不在了由 resolveLaunch 报清楚）
  if (text && routes.some(r => r.models.includes(text))) return text;
  const route = routes.find(r => r.id !== 'deepseek') || routes[0];
  if (namedCompanyModel(text, route)) return `${route.provider}/${text}`;
  return route ? `${route.provider}/${route.defaultModel}` : '';
}
function buildQwenCliOptions(kind, opts, config = {}, dataDir, baseEnv = process.env) {
  const runtime = requireRuntime(baseEnv);
  dataDir = dataDir || require('./data-dir').getHubDataDir();
  const perm = permissionFor(opts.autonomous === true ? null : opts.permissionMode);
  const routes = availableRoutes(config, baseEnv, { dataDir, sessionId: opts.id, contextWindowOverride: opts.contextWindowOverride });
  const model = groupDefaultModel(opts.model, routes);
  // 和终端方式同一口径：完全放开才信任工作目录（qwen 在不受信目录里不许 yolo）；自动改文件在终端里按每步确认跑。
  const trust = perm.mode === 'bypassPermissions' && opts.cwd ? opts.cwd : null;
  const launch = resolveLaunch({ ...opts, model }, config, dataDir, baseEnv, { trustCwd: trust, mode: perm.mode });
  const rawSid = String(opts.acpSid || '').trim();
  if (rawSid && !SID.test(rawSid)) throw new Error('这个 Qwen Code 会话的记录编号已损坏，没法接着聊；请新建一个 Qwen Code 会话');
  const approvalMode = perm.mode === 'acceptEdits' ? 'default' : perm.terminalMode;
  const env = routeEnv(baseEnv, launch);
  env.NO_COLOR = '1';
  return { id: opts.id, kind: 'qwen', cwd: opts.cwd, home: launch.home, profileId: launch.profileId,
    model: launch.modelId, hubModel: launch.model, modelChange: launch.modelChange, route: launch.route.id, authMethod: 'openai', mcpServers: [],
    approvalMode, permissionPolicy: approvalMode === 'yolo' ? 'bypass' : 'ask', defaultMode: approvalMode,
    resumeId: rawSid || undefined, restoredRuntime: opts.nativeRuntime, storeDir: path.join(dataDir, 'acp-history'),
    launch: { command: runtime.node, args: [runtime.entryPath], cwd: opts.cwd, env, secrets: launch.secrets } };
}

// ---------- 终端侧的聊天记录（会话停在真实终端时，卡片区按 qwen 自己的记录显示）----------
// qwen 把每个会话写在 <QWEN_HOME>/projects/<工作目录>/chats/<编号>.jsonl；按编号在会话自己的目录里找，不拼工作目录名。
function chatFile(dataDir, hubId, sid) {
  if (!sid || !SID.test(String(sid))) return null;
  const projects = path.join(sessionRoot(dataDir, hubId), 'home', '.qwen', 'projects');
  let dirs = [];
  try { dirs = fs.readdirSync(projects, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return null; }
  for (const dir of dirs) { const file = path.join(projects, dir, 'chats', sid + '.jsonl'); if (isFile(file)) return file; }
  return null;
}
// 读成卡片：和旧的千问终端会话类同一套解析（core/qwen-cli-session.js 的逐行投影），只读文件、不起进程。
function readChatTranscript(file, sid, options = {}) {
  const { QwenCliSession } = require('./qwen-cli-session');
  const reader = Object.create(QwenCliSession.prototype);
  Object.assign(reader, { threadId: sid, transcriptPath: file, records: [], hookTurns: [], currentModel: null, _trimmedRecords: false,
    bindRecord() {}, emit() {} });
  reader.records = reader._readFullRecords();
  // 旧会话类靠钩子判一轮结束；这里按记录判：每轮最后一条不带工具调用的回答就是这一轮的答复，之后又有新一轮的算结束。
  const answers = new Map(); let current = null, lastRow = null;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    let row; try { row = JSON.parse(line); } catch { continue; }
    if (row.sessionId !== sid || !Array.isArray(row.message?.parts)) continue;
    if (row.type === 'user' && row.provenance === 'real_user') current = row.uuid;
    if (row.type === 'assistant' && current) {
      const text = row.message.parts.filter(p => p.text && !p.thought).map(p => p.text).join('');
      const calls = row.message.parts.some(p => p.functionCall);
      answers.set(current, calls ? null : text);
    }
    lastRow = row;
  }
  const settled = lastRow?.type === 'assistant' && !lastRow.message.parts.some(p => p.functionCall);
  reader.records.forEach((record, i) => {
    if (i < reader.records.length - 1 || settled) { record.status = 'completed'; record.finalText = answers.get(record.userMessageId) || ''; }
  });
  return reader.readTranscript(options);
}

// PowerShell 里敲的启动命令（终端会话是 PowerShell 里跑 qwen，和 Kimi 终端同一做法）。
function terminalCommand(launch) {
  const q = s => "'" + String(s).replace(/'/g, "''") + "'";
  return ` & ${q(launch.node)} ${launch.args.map(q).join(' ')}`;
}

module.exports = { QWEN_VERSION, QWEN_PACKAGE, QWEN_ENTRY, QWEN_MIN_NODE, QWEN_INSTALL_HINT, ROUTE_LABELS, KEY_ENV, TERMINAL_MODES, CARD_MODES, SID,
  resolveQwenRuntime, diagnoseQwen, nodeFor, terminalReady, terminalPrelude, availableRoutes, routeLabel, qwenModelOptions, defaultQwenModel,
  PLAN_EXCLUDED_TOOLS, clearStaleChatLocks, savedRouteProblem, isHubModel, sessionRoot, chatFile, readChatTranscript, writeQwenFiles, permissionFor, resolveLaunch, cleanEnv, buildQwenAcpOptions, terminalLaunch, terminalCommand,
  legacyConfigured, groupDefaultModel, buildQwenCliOptions, launchPlan };
