'use strict';
// ZCode（智谱开源 Agent，运行时 Apache-2.0）公司版接入（2026-12-12）：卡片、终端、群聊三种用法，模型只走公司线路。
//
// 组成（都装在 Hub 自己的组件目录里，见 scripts/build-cli-components.js planZcode）：
//   - zcode-app-cli：zcode 运行时（vendor/zcode.cjs）+ 终端界面入口 bin/zcode.js；
//   - zcode-acp-server：官方 ACP 桥（dist/cli.js），卡片由 Hub 的 ACP 卡片会话驱动（core/acp-session.js），桥再起 zcode 运行时。
// 卡片 ⇄ 终端：两边用同一个会话目录（每个 Hub 会话一个 HOME），zcode 的原生会话编号是 sess_…：
//   - 卡片 session/new 拿到的是 ACP 编号（uuid），桥把它和 sess_… 的对应关系记在 <HOME>/.zcode/v2/acp-lazy-sessions.json；
//     session/load 两种编号都认，且回放里有终端里聊的轮次（2026-12-12 探针实测）。
//   - 终端 `zcode --resume sess_…`；新开的终端没有「指定编号」参数，编号由 SessionStart 钩子写进会话目录的 hooks.jsonl，Hub 事后读。
// 模型线路：只走公司线路（本机反代：公司模型或部门 API 网关，core/company-model-proxy.js dshRoute），不走 zcode 自己的登录（智谱账号）。
// 钥匙：zcode 的模型配置不支持从环境变量读 Key（运行时 provider_config.json 和桥的 config.json 都只认明文），
//   所以写进会话私有目录（0600，Windows 上这个权限位不起作用，靠目录在 Hub 数据目录里）；写进去的是本机反代的令牌
//   （本机反代主密钥加会话标记，company-model-proxy.js；只在 127.0.0.1 的反代认），不是公司上游的真实凭据。会话关掉后文件留在会话目录，
//   和同级的反代端点文件同一保护范围；反代以后能按会话签短效令牌时再收紧。
// 外连：zcode 默认会连官方服务取配置、装官方插件（image_search 等 MCP）。ZCODE_BASE_URL 指向本机不可达地址、
//   setting.json 关插件与记忆整理后，实测只剩公司线路一条连接。
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const ZCODE_VERSION = '4.2.0-53';         // zcode-app-cli（运行时 0.18.4）
const ZCODE_ACP_VERSION = '0.116.3';      // zcode-acp-server
const ZCODE_PACKAGE = 'zcode-app-cli';
const ZCODE_ACP_PACKAGE = 'zcode-acp-server';
const ZCODE_ENTRY = ZCODE_PACKAGE + '/bin/zcode.js';
const ZCODE_RUNTIME = ZCODE_PACKAGE + '/vendor/zcode.cjs';
const ZCODE_ACP_ENTRY = ZCODE_ACP_PACKAGE + '/dist/cli.js';
const ZCODE_MIN_NODE = '22.19.0';         // zcode-app-cli 的 engines
const ZCODE_INSTALL_HINT = '请在启动中心点「一键安装 ZCode」（从公司内源下载，装进 Hub 自己的目录）';
const PROVIDER_ID = 'hub-company';
// 官方服务地址改成本机不可达的端口：取远程配置、账号、配额这些请求在本机直接失败，不出网。
const OFFLINE_BASE_URL = 'http://127.0.0.1:9';
// Hub 权限档 → zcode 的模式。终端：启动参数 --mode（只认 build / edit / guarded / yolo，plan 要在终端里输入 /plan）。
// 终端启动时进不了「只读」：以前按 build 启动再提示用户输 /plan，实际权限比所选宽（审查 P0-1）。现在终端方式拒绝「只读」，
// 不启动（新建、群聊成员、卡片切终端都一样，见 assertTerminalPermission）。
// 卡片：zcode 按 build（每次改动前都问）跑、Hub 按档代答，四档都能中途即时切；只读用 zcode 的 plan 模式。
const TERMINAL_MODES = Object.freeze({ bypassPermissions: 'yolo', acceptEdits: 'edit', default: 'build' });
const CARD_MODES = Object.freeze({
  bypassPermissions: Object.freeze({ policy: 'bypass', agentMode: 'build' }),
  acceptEdits: Object.freeze({ policy: 'acceptEdits', agentMode: 'build' }),
  default: Object.freeze({ policy: 'ask', agentMode: 'build' }),
  plan: Object.freeze({ policy: 'plan', agentMode: 'plan' }),
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NATIVE_SID = /^sess_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validSid = sid => UUID.test(sid) || NATIVE_SID.test(sid);

const envGet = (env, name) => { const k = Object.keys(env || {}).find(x => x.toLowerCase() === name.toLowerCase()); return k ? String(env[k] || '') : ''; };
const isFile = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { return null; } };

// ---------- 公司版开关 ----------
// 开关在 core/company-ai-policy.js（ZCODE_COMPANY_ENABLED）；只在公司版生效，其他发行版仍是原来的 ZCode（Token Plan 老路）。
function enabled() {
  try { return require('./distribution').target === 'company' && require('./company-ai-policy').ZCODE_COMPANY_ENABLED === true; } catch { return false; }
}

// ---------- 找 zcode 与 Node ----------
function runtimeAt(root, source) {
  const nm = path.join(root, 'node_modules');
  const entryPath = path.join(nm, ...ZCODE_ENTRY.split('/'));
  const runtimePath = path.join(nm, ...ZCODE_RUNTIME.split('/'));
  const acpPath = path.join(nm, ...ZCODE_ACP_ENTRY.split('/'));
  if (!isFile(entryPath) || !isFile(runtimePath) || !isFile(acpPath)) return null;
  return { root, entryPath, runtimePath, acpPath, source, version: readJson(path.join(nm, ZCODE_PACKAGE, 'package.json'))?.version || '' };
}
// 找 zcode：显式指定的目录（下有 node_modules）→ Hub 一键安装的那份。只读文件、不起进程。
function resolveZcodeRuntime(env = process.env) {
  const explicit = envGet(env, 'AI_HUB_ZCODE_PATH').trim();
  if (explicit) {
    const hit = runtimeAt(explicit, 'user');
    return hit ? { ...hit, explicit: true, envVar: 'AI_HUB_ZCODE_PATH' } : null;
  }
  try {
    const m = require('./cli-tools/registry').managed('zcode', env);
    const hit = m && runtimeAt(m.dir, 'hub');
    if (hit) return hit;
  } catch (_) {}
  return null;
}
function nodeFor(env = process.env) {
  try { return require('./pi-cli-profile').nodeFor(env, ZCODE_MIN_NODE) || ''; } catch (_) { return ''; }
}
function diagnoseZcode(env = process.env) {
  const runtime = resolveZcodeRuntime(env);
  if (!runtime) return { state: 'none', message: '没有找到 ZCode。' + ZCODE_INSTALL_HINT };
  const node = nodeFor(env);
  if (!node) return { state: 'no-node', version: runtime.version, source: runtime.source,
    message: 'ZCode 需要 Node.js 22.19 或更新版本，本机没有找到；一键安装 ZCode 时会顺带装好 Node.js' };
  return { state: 'ready', version: runtime.version, source: runtime.source, entryPath: runtime.entryPath, node };
}
function requireRuntime(env) {
  const runtime = resolveZcodeRuntime(env);
  if (!runtime) throw Object.assign(new Error('没有找到 ZCode。' + ZCODE_INSTALL_HINT), { code: 'ZCODE_MISSING' });
  const node = nodeFor(env);
  if (!node) throw Object.assign(new Error('ZCode 需要 Node.js 22.19 或更新版本，本机没有找到。' + ZCODE_INSTALL_HINT), { code: 'ZCODE_NO_NODE' });
  return { ...runtime, node };
}

// ---------- 终端（zcode 自己的界面）----------
// 就绪：底部状态栏「◈ <线路>/<模型> ─ ◉ <模式>」出现，且没停在登录选择上（zcode 0.18.4 真机读屏）。
const LOGIN_RE = /Choose (?:Z\.AI|BigModel)|Sign in through browser|请选择登录/i;
function terminalReady(text) {
  const t = String(text || '');
  return /◈\s*\S+\/\S+\s*─\s*◉\s*[a-z]+/.test(t) && !LOGIN_RE.test(t);
}

// ---------- 模型线路：只用公司线路（公司模型或部门 API 网关，都经本机反代）----------
function availableRoutes(config = {}, env = process.env, { dataDir, sessionId } = {}) {
  let routes = [];
  try { routes = require('./opencode-cli-profile').availableRoutes(config, env, { dataDir, sessionId: sessionId || 'zcode-catalog' }); } catch (_) {}
  return routes.filter(r => r.id === 'company');
}
const routeLabel = route => (route.gateway ? 'API 网关' : '公司模型');
function zcodeModelOptions(config = {}, env = process.env, extra = {}) {
  const options = [];
  for (const route of availableRoutes(config, env, extra)) {
    for (const id of route.models) options.push({ id, label: `${id} · ${routeLabel(route)}`, source: 'zcode-company' });
  }
  return options;
}
function defaultZcodeModel(config = {}, env = process.env, extra = {}) {
  const route = availableRoutes(config, env, extra)[0];
  return route ? route.defaultModel : '';
}
// 存的模型可能带线路前缀（hub-company/x、zcode 卡片报回的 hub-company\x）：只取模型名。
const bareModel = value => String(value || '').trim().replace(/^[^/\\]*[/\\]/, '');

// Hub 会话 → 它自己的目录（会话 id 取哈希，不拼进路径）；HOME 是其中的 home，zcode 的数据在 home/.zcode。
function sessionRoot(dataDir, id) {
  return path.join(dataDir || require('./data-dir').getHubDataDir(), 'zcode', 'sessions', createHash('sha256').update(String(id)).digest('hex').slice(0, 24));
}
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
}
// 钩子：不依赖 Hub 安装目录里的脚本文件（打包后在 asar 里，外部 Node 读不到），直接把几行代码交给 node -e。
// 事件原样追加到 AI_HUB_PROVIDER_HOOK_LOG 指的文件（每个会话、每个群聊成员各自一份）。
const HOOK_CODE = "let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{try{const f=process.env.AI_HUB_PROVIDER_HOOK_LOG;if(f)require('fs').appendFileSync(f,JSON.stringify(JSON.parse(s))+'\\n',{mode:0o600});}catch(e){}});";
const HOOK_EVENTS = Object.freeze(['SessionStart', 'UserPromptSubmit', 'Stop']);
function hookSettings(node) {
  const hook = { type: 'process', command: node, args: ['-e', HOOK_CODE], timeoutMs: 10000 };
  return { enabled: true, timeoutMs: 10000, events: Object.fromEntries(HOOK_EVENTS.map(name => [name, [{ hooks: [hook] }]])) };
}
// 会话目录里的四份文件（每次启动整份重写）：运行时的模型配置、桥的模型配置、界面设置（关插件、关记忆整理、Hub 的钩子）。
function writeZcodeFiles(root, route, modelId, { node } = {}) {
  const zhome = path.join(root, 'home', '.zcode');
  const models = route.models.includes(modelId) ? route.models : [modelId, ...route.models];
  writeAtomic(path.join(zhome, 'v2', 'provider_config.json'), JSON.stringify({ schemaVersion: 1, config: {
    providerConfigRules: { providerRules: [{ providerId: PROVIDER_ID, templateId: null, providerName: routeLabel(route), enabled: true,
      config: { group: 'standard-personal', logo: null,
        access: { type: 'api-key', apiKey: route.key, apiKeyManagementUrl: null },
        api: { type: 'openai-chat-completions', baseUrl: route.baseURL, headers: {} },
        personalModelIds: models, modelOrder: models, visibility: 'visible' } }] },
    modelConfigRules: { providerModelRules: models.map(id => ({ providerId: PROVIDER_ID, modelId: id, config: { enabled: true } })), manualProviderModelRules: [] },
    providerOrder: [PROVIDER_ID],
    defaultModelSelection: { providerId: PROVIDER_ID, modelId, options: {} } } }, null, 2));
  writeAtomic(path.join(zhome, 'v2', 'config.json'), JSON.stringify({ provider: { [PROVIDER_ID]: { name: routeLabel(route), kind: 'openai', enabled: true,
    options: { baseURL: route.baseURL, apiKey: route.key },
    models: Object.fromEntries(models.map(id => [id, route.id === 'company' && !route.gateway
      ? { name: id, contextWindow: Math.max(8192, Number(route.contextOf?.(id)) || 128000), maxTokens: 32768 }
      : { name: id }])) } } }, null, 2));
  const settingFile = path.join(zhome, 'cli', 'setting.json');
  const saved = readJson(settingFile) || {};
  const kept = saved.ui && typeof saved.ui === 'object' ? { ui: saved.ui } : {};
  writeAtomic(settingFile, JSON.stringify({ ...kept, plugins: { enabled: false }, memory: { autoConsolidate: false },
    ...(node ? { hooks: hookSettings(node) } : {}) }, null, 2));
  return { zhome };
}

function permissionFor(mode) {
  const normalized = require('./permission-modes').normalize('glm', mode) || 'bypassPermissions';
  return { mode: normalized, terminalMode: TERMINAL_MODES[normalized] };
}
// 终端方式的权限核对：所选档终端进不去（只读）就报错、不启动，不悄悄放宽。opts 与启动参数同一口径（autonomous 按完全放行）。
function assertTerminalPermission(opts = {}) {
  const perm = permissionFor(opts.autonomous === true ? null : opts.permissionMode);
  if (perm.terminalMode) return perm;
  const reason = require('./permission-modes').terminalBlockedReason('glm', perm.mode) || 'ZCode 的终端方式进不了这一档权限。';
  throw Object.assign(new Error(reason + 'Hub 没有启动终端。'), { code: 'ZCODE_TERMINAL_READONLY' });
}

// 线路解析（卡片、终端、群聊共用）。opts：id、model、cwd。
function resolveLaunch(opts = {}, config = {}, dataDir, baseEnv = process.env, { node } = {}) {
  dataDir = dataDir || require('./data-dir').getHubDataDir();
  const routes = availableRoutes(config, baseEnv, { dataDir, sessionId: opts.id });
  const route = routes[0];
  if (!route) throw Object.assign(new Error('ZCode 走公司模型线路，Hub 里公司模型还没准备好：请稍等几秒再试，或在设置里检查公司模型接入'), { code: 'ZCODE_ROUTE_MISSING' });
  let modelId = bareModel(opts.model);
  // 公司线路换了上游后存的模型不在表里：改用这条线路的默认模型（和千问、opencode 一致）。
  if (!modelId || !route.models.includes(modelId)) modelId = route.defaultModel;
  const root = sessionRoot(dataDir, opts.id);
  writeZcodeFiles(root, route, modelId, { node });
  const home = path.join(root, 'home');
  const zhome = path.join(home, '.zcode');
  const env = { HOME: home, USERPROFILE: home, ZCODE_HOME: zhome, ZCODE_BASE_URL: OFFLINE_BASE_URL,
    ZCODE_PROVIDER: PROVIDER_ID, ZCODE_MODEL: modelId, AI_HUB_PROVIDER_HOOK_LOG: path.join(root, 'hooks.jsonl') };
  return { route, model: modelId, modelId, env, secrets: [route.key], profileId: 'zcode:' + route.id, root, home, zhome };
}

// 会话环境清理：Hub 令牌、别家工具的会话变量、会改 zcode 模型 / 地址 / 登录的变量都去掉，再由 Hub 写回这条线路的值。
function cleanEnv(baseEnv) {
  const env = { ...baseEnv };
  for (const name of Object.keys(env)) {
    const low = name.toLowerCase();
    if (/^(claude_hub_(?!session_id$|port$|data_dir$)|claude_env_file|claude_securestorage|hub_bridge_|hub_feishu_|mobile_|ai_team_hub_callback|codex_thread|codex_session|zcode_|zai_|bigmodel_|zhipu_|glm_|openai_|anthropic_|dashscope_|qwen_|gemini_|google_|vertex)/.test(low)
      || ['electron_run_as_node', 'node_options', 'claudecode', 'claude_config_dir', 'ai_hub_token_plan_key', 'ai_hub_provider_hook_log'].includes(low)
      || (/(_api_key|_base_url|_auth_token)$/.test(low) && !/^(github|gh|git)_/.test(low))) delete env[name];
  }
  return env;
}
function routeEnv(baseEnv, launch) {
  const env = cleanEnv(baseEnv);
  Object.assign(env, launch.env);
  // 公司模型经本机反代：接口主机绕开外网代理。
  try { require('./company-model-proxy').applyEndpointNoProxy(env, { origin: new URL(launch.route.baseURL).origin }); } catch (_) {}
  return env;
}

// ACP 编号（uuid）→ zcode 原生编号（sess_…）：桥的对应表。没有（这个会话还没聊过）返回 null。
function nativeSidOf(home, sid) {
  const value = String(sid || '').trim();
  if (NATIVE_SID.test(value)) return value;
  if (!UUID.test(value)) return null;
  const map = readJson(path.join(home, '.zcode', 'v2', 'acp-lazy-sessions.json')) || {};
  const hit = map[value]?.zcodeSid;
  return NATIVE_SID.test(String(hit || '')) ? hit : null;
}
// 反过来：sess_… → 桥当初给的 ACP 编号（没有返回 null）。
function acpSidOf(home, nativeSid) {
  const map = readJson(path.join(home, '.zcode', 'v2', 'acp-lazy-sessions.json')) || {};
  const hit = Object.keys(map).find(uuid => UUID.test(uuid) && map[uuid]?.zcodeSid === nativeSid);
  return hit || null;
}
// 新开终端的编号：会话目录 hooks.jsonl 里最近一次 SessionStart（工作目录一致）。
function lastStartedSid(root, cwd) {
  let text = '';
  try { text = fs.readFileSync(path.join(root, 'hooks.jsonl'), 'utf8'); } catch { return null; }
  const want = cwd ? path.resolve(cwd).toLowerCase() : null;
  const lines = text.split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    let ev; try { ev = JSON.parse(lines[i]); } catch { continue; }
    if (ev.hookEventName !== 'SessionStart' || !NATIVE_SID.test(String(ev.sessionId || ''))) continue;
    if (want && ev.cwd && path.resolve(ev.cwd).toLowerCase() !== want) continue;
    return ev.sessionId;
  }
  return null;
}
// 通用交接适配器用的原生编号（core/acp-cli-families.js nativeId）：卡片的 ACP 编号换成 sess_…；终端新开的从钩子记录里找。
// 卡片的 ACP 编号还没对应表（卡片没聊过就切去终端）时，终端里新开的 sess_… 就是这个会话（每个 Hub 会话独占一个目录，
// 卡片没聊过就不会有卡片侧的 SessionStart），按它接，终端里聊的轮次才接得回卡片。
function nativeIdFor(info, dataDir) {
  if (!info) return null;
  const root = sessionRoot(dataDir, info.id);
  const home = path.join(root, 'home');
  const sid = String(info.acpSid || '').trim();
  const mapped = nativeSidOf(home, sid);
  if (mapped) return mapped;
  if (!sid || UUID.test(sid)) return lastStartedSid(root, info.cwd) || sid || null;
  return sid;
}
// 交接核对「接回的是不是原会话」：卡片按 ACP 编号（uuid）接回，交接按 sess_… 记，两边先换成同一个 sess_… 再比。
function sameSession(expected, actual, info, dataDir) {
  if (!expected || !actual || expected === actual) return true;
  const home = path.join(sessionRoot(dataDir, info?.id), 'home');
  const norm = id => nativeSidOf(home, id) || String(id);
  return norm(expected) === norm(actual);
}

// 会话停在真实终端时卡片区显示什么：会话目录 hooks.jsonl 里这个原生编号的提问（UserPromptSubmit）和回答（Stop），
// 卡片、终端两侧的轮次都在里面（桥起的 zcode 运行时和终端用同一份钩子设置）。只读文件、不起进程。
// 终端里按 Esc 中断的一轮没有 Stop：下一条提问到来时把它记成「已中断」。options.limit / fromTail 按轮裁剪（和卡片的历史读法一致）。
function readHookTranscript(dataDir, hubId, sid, cwd, options = {}) {
  const root = sessionRoot(dataDir, hubId);
  const native = nativeSidOf(path.join(root, 'home'), sid) || lastStartedSid(root, cwd);
  if (!native) return [];
  let text = '';
  try { text = fs.readFileSync(path.join(root, 'hooks.jsonl'), 'utf8'); } catch { return []; }
  const { captureClaudeMessage, claudeTranscriptTurns } = require('./claude-native-transcript');
  const records = []; let open = null;
  for (const line of text.split(/\r?\n/)) {
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (ev?.sessionId !== native) continue;
    const at = Date.parse(ev.timestamp) || Date.now();
    if (ev.hookEventName === 'UserPromptSubmit' && String(ev.prompt || '').trim()) {
      if (open) Object.assign(open, { status: 'interrupted', completedAt: at });
      open = { userMessageId: `${native}:${records.length}`, text: String(ev.prompt), createdAt: at, status: 'running', accepted: true };
      records.push(open);
    } else if (ev.hookEventName === 'Stop' && open) {
      const answer = String(ev.responseText ?? ev.responsePreview ?? '');
      Object.assign(open, { status: 'completed', completedAt: at, finalText: answer });
      captureClaudeMessage(open, { type: 'assistant', message: { id: open.userMessageId + ':answer', role: 'assistant', content: [{ type: 'text', text: answer }] } });
      open = null;
    }
  }
  const limit = Number(options?.limit);
  const kept = Number.isFinite(limit) && limit >= 0 ? (options.fromTail === false ? records.slice(0, limit) : limit ? records.slice(-limit) : []) : records;
  return claudeTranscriptTurns(kept).map(card => ({ ...card, source: 'provider-cli', kind: 'glm' }));
}

// ---------- 卡片（ACP）启动参数，交给 AcpSession ----------
function buildZcodeAcpOptions(kind, opts, config = {}, dataDir, baseEnv = process.env) {
  const runtime = requireRuntime(baseEnv);
  dataDir = dataDir || require('./data-dir').getHubDataDir();
  const perm = permissionFor(opts.autonomous === true ? null : opts.permissionMode);
  const launch = resolveLaunch(opts, config, dataDir, baseEnv, { node: runtime.node });
  const env = routeEnv(baseEnv, launch);
  Object.assign(env, { NO_COLOR: '1', ZCODE_BIN: runtime.runtimePath, ZCODE_NODE: runtime.node, ZCODE_ACP_RUNTIME: 'node', ZCODE_ACP_REMOTE: '0',
    ZCODE_ACP_MODE: CARD_MODES[perm.mode].agentMode });
  let rawSid = String(opts.acpSid || '').trim();
  if (rawSid && !validSid(rawSid)) throw new Error('这个 ZCode 会话的记录编号已损坏，没法接着聊；请新建一个 ZCode 会话');
  // 从终端切回卡片时拿到的是 sess_…：这个会话最初是卡片开的，就换回卡片当初的 ACP 编号（卡片的显示历史按它存，两边对得上；
  // 桥按它 session/load 时回放里也有终端里聊的轮次）。一直是终端的会话没有 ACP 编号，直接按 sess_… 接。
  if (NATIVE_SID.test(rawSid)) rawSid = acpSidOf(launch.home, rawSid) || rawSid;
  return { id: opts.id, kind: 'glm', cwd: opts.cwd, home: launch.home,
    model: launch.modelId, hubModel: launch.modelId, route: launch.route.id,
    profileId: launch.profileId, permissionPolicy: CARD_MODES[perm.mode].policy, defaultMode: CARD_MODES[perm.mode].agentMode, permissionMode: perm.mode,
    permissionModes: CARD_MODES, relaxedModelNames: true,
    planAllowKinds: ['read', 'search', 'think'], planRejectKinds: ['edit', 'execute', 'delete', 'move', 'fetch', 'switch_mode', 'other'], acceptEditsNeedsPaths: true,
    freshRestartWhenEmpty: true, adoptResumeWhenEmpty: true, applyModeOnResume: true, importReplayTurns: true,
    resumeId: rawSid || undefined, restoredRuntime: opts.nativeRuntime,
    storeDir: path.join(dataDir, 'acp-history'),
    runtime: { version: runtime.version, source: runtime.source, entryPath: runtime.acpPath },
    launch: { command: runtime.node, args: [runtime.acpPath], cwd: opts.cwd, env, secrets: launch.secrets, timeoutMs: 120000 } };
}

// ---------- 终端启动参数（session-manager 的 ZCode 终端用）----------
// 有原生编号就 --resume 接着聊；卡片的 ACP 编号先换成 sess_…（还没聊过的卡片会话没有，开新会话）。
function terminalLaunch(opts, config = {}, dataDir, baseEnv = process.env) {
  const perm = assertTerminalPermission(opts);
  const runtime = requireRuntime(baseEnv);
  dataDir = dataDir || require('./data-dir').getHubDataDir();
  const launch = resolveLaunch(opts, config, dataDir, baseEnv, { node: runtime.node });
  const rawSid = String(opts.acpSid || '').trim();
  if (rawSid && !validSid(rawSid)) throw new Error('这个 ZCode 会话的记录编号已损坏，没法接着聊；请新建一个 ZCode 会话');
  // 编号没记下（新开的终端要第一条消息后才有编号，Hub 重启前没来得及记）时，按这个会话目录钩子记录里最近的一次接上：
  // 每个 Hub 会话独占一个目录，里面只有这个会话自己的 zcode 会话。
  const sid = (rawSid && nativeSidOf(launch.home, rawSid)) || lastStartedSid(launch.root, opts.cwd);
  const notice = '';
  const args = [runtime.entryPath, '--mode', perm.terminalMode, ...(sid ? ['--resume', sid] : [])];
  return { node: runtime.node, entryPath: runtime.entryPath, args, sid, fresh: !sid, env: routeEnv(baseEnv, launch), notice,
    model: launch.model, modelId: launch.modelId, permissionMode: perm.mode, terminalMode: perm.terminalMode, profileId: launch.profileId, home: launch.home, root: launch.root };
}
//   去终端：所选档终端进不去（只读）就拒绝，原卡片留着（审查 P0-1）；
//   两个方向：公司线路的本机反代先准备好（prepareRoute 由 main 注入，即 hub-route-proxy.prepareRouteLaunch；入口 hub-route-proxy.precheckHandoff；审查 P1-1）。
async function precheckHandoff(meta = {}, channel, { prepareRoute } = {}) {
  if (String(meta?.kind || '').replace(/-resume$/, '') !== 'glm' || !enabled()) return;
  if (channel === 'pty') assertTerminalPermission(meta);
  if (typeof prepareRoute === 'function') await prepareRoute(meta.kind, meta);
}
// PowerShell 里敲的启动命令（终端会话是 PowerShell 里跑 zcode，和千问终端同一做法）。
function terminalCommand(launch) {
  const q = s => "'" + String(s).replace(/'/g, "''") + "'";
  return ` & ${q(launch.node)} ${launch.args.map(q).join(' ')}`;
}

// ---------- 群聊成员：zcode 终端界面 + Hub 钩子（core/zcode-cli-session.js）----------
// 群聊靠每一轮的开始 / 结束信号结算：钩子 UserPromptSubmit / Stop 给出这两个信号，Stop 里带着这一轮的回答。
// 会话走哪条路（session-manager 建会话时用）：
//   groupHubCli  群聊成员：ZCode 终端会话类（buildZcodeCliOptions）；
//   terminal     启动中心新建、选了终端方式：zcode 自己的界面（terminalLaunch），群聊信号不用；
//   legacy       开关关着或非公司版：原来的 ZCode（Token Plan 老路）。
function launchPlan(kind, opts = {}, channelPlan = {}) {
  const none = { legacy: false, groupHubCli: false, terminal: false };
  if (String(kind || '').replace(/-resume$/, '') !== 'glm') return none;
  if (!enabled()) return { ...none, legacy: true };
  const groupHubCli = !!opts.meetingId;
  return { legacy: false, groupHubCli, terminal: !groupHubCli && channelPlan.runtime !== 'structured' };
}
function buildZcodeCliOptions(kind, opts, config = {}, dataDir, baseEnv = process.env) {
  const perm = assertTerminalPermission(opts);
  const runtime = requireRuntime(baseEnv);
  dataDir = dataDir || require('./data-dir').getHubDataDir();
  const launch = resolveLaunch(opts, config, dataDir, baseEnv, { node: runtime.node });
  const rawSid = String(opts.acpSid || '').trim();
  if (rawSid && !validSid(rawSid)) throw new Error('这个 ZCode 会话的记录编号已损坏，没法接着聊；请新建一个 ZCode 会话');
  const env = routeEnv(baseEnv, launch);
  env.NO_COLOR = '1';
  return { id: opts.id, kind: 'glm', cwd: opts.cwd, home: launch.home, root: launch.root, profileId: launch.profileId,
    model: launch.modelId, hubModel: launch.modelId, route: launch.route.id, mcpServers: [],
    terminalMode: perm.terminalMode, permissionPolicy: perm.terminalMode === 'yolo' ? 'bypass' : 'ask', defaultMode: perm.terminalMode,
    resumeId: (rawSid && nativeSidOf(launch.home, rawSid)) || lastStartedSid(launch.root, opts.cwd) || undefined, restoredRuntime: opts.nativeRuntime, storeDir: path.join(dataDir, 'acp-history'),
    launch: { command: runtime.node, args: [runtime.entryPath], cwd: opts.cwd, env, secrets: launch.secrets } };
}

module.exports = { ZCODE_VERSION, ZCODE_ACP_VERSION, ZCODE_PACKAGE, ZCODE_ACP_PACKAGE, ZCODE_ENTRY, ZCODE_RUNTIME, ZCODE_ACP_ENTRY, ZCODE_MIN_NODE,
  ZCODE_INSTALL_HINT, PROVIDER_ID, OFFLINE_BASE_URL, TERMINAL_MODES, CARD_MODES, HOOK_CODE, enabled, resolveZcodeRuntime, diagnoseZcode, nodeFor,
  terminalReady, availableRoutes, routeLabel, zcodeModelOptions, defaultZcodeModel, bareModel, sessionRoot, writeZcodeFiles, hookSettings,
  permissionFor, assertTerminalPermission, resolveLaunch, cleanEnv, routeEnv, nativeSidOf, acpSidOf, lastStartedSid, nativeIdFor, sameSession, readHookTranscript, buildZcodeAcpOptions, terminalLaunch, terminalCommand, precheckHandoff,
  launchPlan, buildZcodeCliOptions };
