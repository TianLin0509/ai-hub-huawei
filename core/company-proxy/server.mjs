// Company-model proxy process (started and stopped by Hub; loopback only, no window).
//   node server.mjs --data-dir <Hub data> [--port 18765] [--parent-pid N] [--mock-upstream]
// The local key arrives in AI_HUB_COMPANY_PROXY_KEY. Each Hub session authenticates
// with "<key>.<session tag>"; the tag keeps that session on one company account. A tag ending in
// "__pin_<account id | personal>" pins the session to that account (launch center account choice).
// Endpoints:
//   POST /v1/messages (+ /v1/messages/count_tokens)  Claude Code
//   POST /v1/responses                               Codex
//   POST /v1/chat/completions                        DSH
//   GET  /health (public, minimal), GET /admin/status, POST /admin/shutdown (key required)
// Logs carry client kind, model id, status, timing, account id and fixed error codes only.
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { timingSafeEqual, createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';
import tls from 'node:tls';
import { Readable } from 'node:stream';
import { createProxy, OWN_RESPONSE_HEADER } from './transport.mjs';
import { isContextOverflow, promptTooLongBody } from './failure-text.mjs';
import { createCompanyPersonalProvider, tokenFingerprint } from './signed-provider.mjs';
import { readPersonalAccessToken } from './personal-token.mjs';
import { readPoolAccessToken } from './pool-token.mjs';
import { createAccountRouter, PERSONAL } from './account-router.mjs';
import { resolveUpstreamProfile, loadSigner, ProfileError, STRUCTURAL_FALLBACK_CODES, zoneFromLetter } from './upstream-profile.mjs';
import { spawnRecoveredSignerWorker } from './signer-worker.mjs';
import { KIND, createClaudeAdapter, createCodexAdapter, createDshAdapter, collectAnthropicMessage } from './adapters.mjs';
import { createGatewayProvider, normalizeStream, NATIVE_MESSAGES, NATIVE_AUTO, NATIVE_FALLBACK_HEADER } from './gateway-provider.mjs';
import { createNativeProbe, nativeProbeKey, nativeUnsupported, ENDPOINT_STATUS } from './native-probe.mjs';
// 自动直通的回落（只在本文件内用）：TO_CHAT = 把同一条 Claude 请求转成 chat 的函数；FELL_BACK = 实际重发出去的 chat 请求体。
const TO_CHAT = Symbol('gateway-native-to-chat');
const FELL_BACK = Symbol('gateway-native-fell-back');
const CHAT_DONE = Symbol('gateway-native-chat-done'); // 回落后 chat 回答完整收尾时调（记「不支持直通」）
import { createImageRetry, stripExternalMedia } from './image-retry.mjs';
import { createImageDescriber } from './image-describe.mjs';
import { completeWithRetry } from './upstream-retry.mjs';
// 公司模型目录（和 CodeAgent 同一个目录接口，按账号拉）：CommonJS，Hub 主进程也用同一份解析与匹配规则。
const modelCatalog = createRequire(import.meta.url)('./model-catalog.cjs');
// 安装版从 app.asar.unpacked 起这个文件，core/*.js 留在 app.asar 里：先试本目录旁边，再试 asar 内（同 gateway-provider.mjs）。
function hubModule(name) {
  const here = fileURLToPath(import.meta.url);
  let lastError;
  for (const file of [here, here.replace(/app\.asar\.unpacked([\\/])/, 'app.asar$1')]) {
    try { return createRequire(file)(name); } catch (error) { if (error?.code !== 'MODULE_NOT_FOUND') throw error; lastError = error; }
  }
  throw lastError;
}
const { listenWithPortFallback } = createRequire(import.meta.url)('./port-fallback.cjs');

export const VERSION = 'company-model-proxy 1.0';
const SAFE_CODE = /^[A-Za-z0-9_ .:\-]{1,120}$/;
const TAG = /^[A-Za-z0-9_-]{1,64}$/;
const PIN_SUFFIX = /^(.+?)__pin_([a-z0-9]{6,16}|personal)$/;
const EFFORT_SUFFIX = /^(.+?)__eff_(low|medium|high)$/;
// API 网关会话（部门 API key）：会话标识末尾带 "__gw"，请求转给网关，不经 CodeAgent 账号（gateway-provider.mjs）。
// 多个命名 API 源（R2）：默认源仍是 "__gw"（老会话、老测试不变），其他源是 "__gw_<源 id>"（id 只含 [a-z0-9_]）。
const GATEWAY_SUFFIX = '__gw';
// 兼容旧版 feature-vision 标识及看图探针 feature-vision-probe，普通会话不使用这些标识。
export const VISION_TAG = /^feature-vision(?:$|-probe$)/;
// 只看目的地址，不按模型名或模型目录预判。公司常规线路固定走内网。
const { intranetUrl } = hubModule('../vision-bridge.js');
export function keepsImages(_models, _model, { gateway = false, baseURL } = {}) {
  return !gateway || intranetUrl(baseURL);
}
export const codexKeepsImages = keepsImages; // Q2 的旧名字，单测仍在用
// 看图模型在账号目录里未必列出，只给上面两种标识放行目录外的这类模型。
// 名字带 VL 的向量、重排、生图、语音模型（qwen3-vl-embedding-8b 等）不放行：非对话类别与网关目录同一套规则（api-gateway-catalog nonChatKind）。
const VISION_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}(?:-VL|-vl|VL-[A-Za-z0-9._-]+|-Vision|-vision)(?:-[A-Za-z0-9._]+)*$/;
const { nonChatKind } = hubModule('../api-gateway-catalog.js');
export const VISION_MODEL = { test: name => VISION_NAME.test(String(name || '')) && !nonChatKind(name) };
const GATEWAY_SOURCE_SUFFIX = /^(.+?)__gw_([a-z0-9_]{1,24})$/;
export const DEFAULT_GATEWAY_ID = 'default';

// "<session tag>[__eff_<low|medium|high>][__pin_<id>|__gw|__gw_<source>]" -> { sessionTag, pin, gateway?, gatewayId?, effort? } (pin '' = automatic), or null when malformed.
// Sticky assignments and the session card alias stay keyed by the plain session tag.
export function parseTag(raw) {
  let value = String(raw ?? '');
  let gateway = false, gatewayId = '', pin = '';
  const source = GATEWAY_SOURCE_SUFFIX.exec(value);
  if (source) {
    gateway = true; gatewayId = source[2]; value = source[1];
  } else if (value.endsWith(GATEWAY_SUFFIX) && value.length > GATEWAY_SUFFIX.length) {
    gateway = true; gatewayId = DEFAULT_GATEWAY_ID; value = value.slice(0, -GATEWAY_SUFFIX.length);
  } else {
    const match = PIN_SUFFIX.exec(value);
    if (match) { pin = match[2]; value = match[1]; }
  }
  const effMatch = EFFORT_SUFFIX.exec(value);
  const effort = effMatch ? effMatch[2] : '';
  const sessionTag = effMatch ? effMatch[1] : value;
  if (!TAG.test(sessionTag)) return null;
  const base = gateway ? { sessionTag, pin: '', gateway: true, gatewayId } : { sessionTag, pin };
  return effort ? { ...base, effort } : base;
}

// 网关配置来自 Hub（main/company-proxy-service.js 启动反代时经环境变量给；Key 只在内存）。
export function gatewayFromEnv(env = process.env) {
  const baseURL = String(env.AI_HUB_API_GATEWAY_URL || '').trim().replace(/\/+$/, '');
  const apiKey = String(env.AI_HUB_API_GATEWAY_KEY || '').trim();
  if (!/^https?:\/\//.test(baseURL) || !apiKey) return null;
  let headerAuth;
  try { headerAuth = JSON.parse(env.AI_HUB_API_GATEWAY_HEADER || 'null'); } catch { return null; }
  const protocol = env.AI_HUB_API_GATEWAY_PROTOCOL === 'anthropic' ? 'anthropic' : 'chat';
  const models = String(env.AI_HUB_API_GATEWAY_MODELS || '').split(',').map(x => x.trim()).filter(x => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(x));
  const preferred = String(env.AI_HUB_API_GATEWAY_MODEL || '').trim();
  const defaultModel = models.includes(preferred) ? preferred : (models[0] || preferred || 'deepseek-v4.1-flash');
  // 首包等待：环境变量给了就固定用它；不给（默认）按模型自适应（gateway-provider.mjs）。
  const headerTimeoutMs = Number(env.AI_HUB_API_GATEWAY_HEADER_TIMEOUT_MS) > 0 ? Number(env.AI_HUB_API_GATEWAY_HEADER_TIMEOUT_MS) : 0;
  // 一键体检测到的各模型首字毫秒（JSON），和 key 所在分组（报错时说「不对你的 free 分组开放」用）。
  let firstTokenMs = {};
  try {
    const parsed = JSON.parse(String(env.AI_HUB_API_GATEWAY_FIRST_MS || '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      firstTokenMs = Object.fromEntries(Object.entries(parsed).filter(([id, ms]) => models.includes(id) && Number(ms) > 0).map(([id, ms]) => [id, Number(ms)]));
    }
  } catch { firstTokenMs = {}; }
  const group = /^[A-Za-z0-9_-]{1,32}$/.test(String(env.AI_HUB_API_GATEWAY_GROUP || '')) ? String(env.AI_HUB_API_GATEWAY_GROUP) : '';
  // 用户「对这个模型关闭思考」的模型（逗号分隔）：反代给它们的请求注入 enable_thinking=false。
  const noThinking = String(env.AI_HUB_API_GATEWAY_NO_THINK || '').split(',').map(x => x.trim()).filter(x => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(x));
  // 网关目录里声明支持 anthropic 接口的模型（Hub 从目录算好给）：Claude 会话对它们原样直通 /v1/messages（gateway-provider.mjs NATIVE_MESSAGES）。
  const nativeMessages = String(env.AI_HUB_API_GATEWAY_NATIVE || '').split(',').map(x => x.trim()).filter(x => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(x));
  // 后台轻任务快模型（R2）：不带工具的后台小请求（起标题等）改用它；不在模型表里就不用。
  const fast = String(env.AI_HUB_API_GATEWAY_FAST || '').trim();
  const fastModel = fast && (models.includes(fast) || !models.length) && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(fast) ? fast : '';
  // 自动直通（2026-12-16）：目录没声明的模型也先试 /v1/messages，不支持就自动转 chat 并记住（native-probe.mjs）。
  // AI_HUB_API_GATEWAY_NATIVE_AUTO=0 整体关掉（回到「只有目录声明的才直通」）；chatOnly = 用户在能力表里对这个模型点了「改回转 chat」，
  // 目录声明了也不直通。
  const nativeAuto = String(env.AI_HUB_API_GATEWAY_NATIVE_AUTO ?? '1').trim() !== '0';
  const chatOnly = String(env.AI_HUB_API_GATEWAY_CHAT_ONLY || '').split(',').map(x => x.trim()).filter(x => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(x));
  return { baseURL, apiKey, headerAuth, protocol, ...(env.AI_HUB_API_GATEWAY_BEARER === '1' ? { bearer: true } : {}), models, defaultModel, headerTimeoutMs, firstTokenMs, group, noThinking, nativeMessages, fastModel, nativeAuto, chatOnly };
}
// Hub 给的一个源（对象形式：POST /admin/gateway 的载荷、环境变量 AI_HUB_API_GATEWAY_SOURCES 里的一项）→ 反代内部配置。
export function gatewayFromSource(b, headerTimeoutEnv) {
  if (!b || typeof b !== 'object' || !b.baseURL) return null;
  return gatewayFromEnv({ AI_HUB_API_GATEWAY_URL: b.baseURL, AI_HUB_API_GATEWAY_KEY: b.apiKey,
    AI_HUB_API_GATEWAY_HEADER: JSON.stringify(b.headerAuth || null), AI_HUB_API_GATEWAY_PROTOCOL: b.protocol,
    AI_HUB_API_GATEWAY_BEARER: b.bearer ? '1' : '',
    AI_HUB_API_GATEWAY_MODELS: Array.isArray(b.models) ? b.models.join(',') : '', AI_HUB_API_GATEWAY_MODEL: b.model,
    AI_HUB_API_GATEWAY_FIRST_MS: b.firstTokenMs && typeof b.firstTokenMs === 'object' ? JSON.stringify(b.firstTokenMs) : '', AI_HUB_API_GATEWAY_GROUP: b.group || '',
    AI_HUB_API_GATEWAY_NO_THINK: Array.isArray(b.noThinking) ? b.noThinking.join(',') : '',
    AI_HUB_API_GATEWAY_NATIVE: Array.isArray(b.nativeMessages) ? b.nativeMessages.join(',') : '',
    AI_HUB_API_GATEWAY_FAST: typeof b.fastModel === 'string' ? b.fastModel : '',
    // 自动直通只给默认源（部门网关）：命名源保存时已探测过 /v1/messages（supportsAnthropic），支持的整源直通，不支持的就该转 chat。
    AI_HUB_API_GATEWAY_NATIVE_AUTO: b.nativeAuto === true || (b.nativeAuto === undefined && (!b.id || b.id === DEFAULT_GATEWAY_ID)) ? '1' : '0',
    AI_HUB_API_GATEWAY_CHAT_ONLY: Array.isArray(b.chatOnly) ? b.chatOnly.join(',') : '',
    AI_HUB_API_GATEWAY_HEADER_TIMEOUT_MS: headerTimeoutEnv });
}
// 环境变量里的其他源（JSON 数组，每项带 id）→ [[id, config]]。坏的项跳过。
export function gatewaySourcesFromEnv(env = process.env) {
  let list = [];
  try { list = JSON.parse(String(env.AI_HUB_API_GATEWAY_SOURCES || '[]')); } catch { list = []; }
  return (Array.isArray(list) ? list : []).filter(x => x && /^[a-z0-9_]{1,24}$/.test(String(x.id || '')) && x.id !== DEFAULT_GATEWAY_ID)
    .map(x => [x.id, gatewayFromSource(x, env.AI_HUB_API_GATEWAY_HEADER_TIMEOUT_MS)]).filter(([, c]) => c);
}
// 后台轻任务改道（R2）：只认 Claude Code 后台的轻量小请求（起标题、判断话题）——不带工具、输出上限不超过 4096、
// 消息总长不到 32000 字符、不是会议字幕。/compact 上下文压缩同样不带工具，但消息动辄十几万 token，长度这一条把它挡在外面。
// 在 Claude 请求转换之前改模型名，直通判定（nativeMessages）和思考参数都按实际发出的快模型算。
export const FAST_MAX_TOKENS = 4096;
export const FAST_MAX_CHARS = 32000;
export function fastRoute(config, body, { kind = 'claude', sessionTag = '' } = {}) {
  if (kind !== 'claude' || !config?.fastModel || !body || body.model === config.fastModel) return null;
  if (Array.isArray(body.tools) && body.tools.length) return null;
  if (sessionTag === 'meeting-caption' || hasMedia(body)) return null;
  if (body.max_tokens != null && !(Number(body.max_tokens) > 0 && Number(body.max_tokens) <= FAST_MAX_TOKENS)) return null;
  let size = Infinity;
  try { size = JSON.stringify({ s: body.system, m: body.messages }).length; } catch { size = Infinity; }
  if (size >= FAST_MAX_CHARS) return null;
  return config.fastModel;
}
// 公司直连线路上的 Claude Code 后台无工具轻请求（起标题、判话题、Bash 命令前缀与安全预检）：
// 1. 必须无 tools、无图片/文档、非会议字幕、无显式 output_config.effort、消息总长 < 32000 字符（排除 /compact）。
// 2. 与 gateway-provider autoNoThinking 同口径：默认只匹配 max_tokens <= 1024（正常主对话即使带 --tools "" 也发 max_tokens=32000）；
//    若调用方显式传了合法的思考预算（budget_tokens >= 1024 且 < max_tokens，例如外部客户端特意发起短思考问答），保留思考不剥离，
//    除非系统提示明确命中 Claude Code 内置的后台辅助提示（起标题、判新话题、提取命令前缀/安全分类）。
const CLAUDE_BG_HELPER_RE = /\b(?:generate a (?:short|concise|\d+-word) title|title for this (?:conversation|chat|coding session)|isNewTopic|extract.*command prefix|command prefix|bash.*(?:prefix|safety|permission)|classify.*command)\b/i;
export const BG_NO_THINK_MAX_TOKENS = 1024;
export function isClaudeBackgroundRequest(body, { sessionTag = '' } = {}) {
  if (!body || typeof body !== 'object') return false;
  if (Array.isArray(body.tools) && body.tools.length) return false;
  if (sessionTag === 'meeting-caption' || hasMedia(body)) return false;
  if (body.output_config && typeof body.output_config === 'object' && String(body.output_config.effort || '').trim()) return false;
  const max = Number(body.max_tokens);
  if (!(max > 0 && max <= FAST_MAX_TOKENS)) return false;
  let serialized = '';
  try { serialized = JSON.stringify({ s: body.system, m: body.messages }); } catch { return false; }
  if (serialized.length >= FAST_MAX_CHARS) return false;
  const sysText = typeof body.system === 'string' ? body.system
    : Array.isArray(body.system) ? body.system.map(b => (typeof b?.text === 'string' ? b.text : '')).join('\n') : '';
  const isKnownBgHelper = CLAUDE_BG_HELPER_RE.test(sysText) || (max <= 512 && CLAUDE_BG_HELPER_RE.test(serialized));
  if (isKnownBgHelper && max <= 2048) return true;
  if (max > BG_NO_THINK_MAX_TOKENS) return false;
  const budget = body.thinking && typeof body.thinking === 'object' && body.thinking.type === 'enabled'
    ? Number(body.thinking.budget_tokens) : 0;
  if (Number.isFinite(budget) && budget >= 1024 && budget < max) return false;
  return true;
}
// 请求里有没有图片 / 文档块（用户消息或工具结果里）：自动直通只接纯文字请求。
export function hasMedia(body) {
  const scan = content => Array.isArray(content) && content.some(b => b && (b.type === 'image' || b.type === 'document' || (b.type === 'tool_result' && scan(b.content))));
  return Array.isArray(body?.messages) && body.messages.some(m => scan(m?.content));
}
// 网关会话的模型名：网关表里有就原样用；别的名字（Claude Code 后台的 haiku 名、旧的公司模型名）落到默认模型。
export function gatewayModel(gateway, name, strict = false) {
  if (strict) return modelCatalog.gatewayChoice(name, gateway.models, gateway.defaultModel);
  const value = typeof name === 'string' ? name.trim() : '';
  if (value && (gateway.models.includes(value) || !gateway.models.length)) return value;
  return gateway.defaultModel;
}

// Account alias for plain-words errors (个人 / 号 N, the numbering of Hub's account page), never the id.
export function accountAlias(dataDir, id) {
  if (id === PERSONAL) return '个人账号';
  const n = readJsonSync(join(dataDir, 'codeagent-pool', 'quota-aliases.json'))?.map?.[id];
  return Number.isInteger(n) ? `号 ${n}` : '所选的号';
}

// Plain words for a pinned session whose account cannot answer now (the session never switches accounts).
export function pinnedMessage(error, alias) {
  const fresh = '要自动换号请新建会话、账号选「自动挑号」';
  switch (error?.code) {
    case 'COMPANY_PINNED_RATE_LIMITED':
      return `${alias}被限流，本会话固定用它，约 ${Number(error.retryAfterSeconds) || 60} 秒后恢复；${fresh}`;
    case 'COMPANY_PINNED_PAUSED':
      return `${alias}已暂停（Token 页里手动暂停或额度用完），本会话固定用它；请到 Hub「Token」页恢复这个号，或${fresh}`;
    case 'COMPANY_PINNED_MISSING':
      return `本会话固定用的${alias}已不在号池里；请新建会话重新选择账号`;
    case 'COMPANY_PINNED_NO_MODEL':
      return `${alias}没有 ${String(error.model || '这个模型').slice(0, 60)} 的权限，本会话固定用它；请新建会话换一个有权限的号，或选「自动挑号」`;
    default: return '';
  }
}
const stamp = () => new Date().toISOString();

export function formatSignerReadyLine({ codeagentVersion, adapterSha256, firstInit, sources }) {
  const fb = firstInit?.fallback?.active ? firstInit.fallback : null;
  const fbInfo = fb
    ? `; fallback=true used=${fb.usedVersion || codeagentVersion} installed=${fb.installedVersion || 'none'} reason=${fb.reason || 'FALLBACK'}`
    : '';
  const initText = firstInit?.ran ? `ran ${firstInit.ms} ms, cli runs ${firstInit.cliRuns}` : 'not needed';
  return `signer ready (CodeAgent ${codeagentVersion}${fbInfo}; adapter ${String(adapterSha256 || '').slice(0, 12)}; first-init ${initText}; sources ${JSON.stringify(sources)})`;
}

const FALLBACK_REASON_TEXT = Object.freeze({
  SIGNER_NATIVE_LOAD_FAILED: '新版的签名组件没加载成功',
  SIGNER_NATIVE_CREATE_FAILED: '新版的签名组件初始化没成功',
  SIGNER_NATIVE_FILES_MISSING: '没找到新版的签名组件文件',
  CODEAGENT_CLI_MISSING: '没找到新版的命令行程序',
  CODEAGENT_CLI_UNAVAILABLE: '新版的命令行程序暂时无法运行',
  SIGNER_INIT_FAILED: '新版的签名组件运行中断，已自动退回上一版',
});

export function plainFallbackReason(code) {
  return FALLBACK_REASON_TEXT[code] || '新版签名初始化未完成';
}

export async function runWithSignerWorkerHeal(call, { getSigner, healBrokenWorker, isReady, notReadyError, signal } = {}) {
  for (let healTry = 0; ; healTry++) {
    const curSigner = getSigner();
    if (curSigner?.isWorker && !curSigner.isAvailable()) {
      await healBrokenWorker(curSigner, 'pre-request');
      if (!isReady()) throw notReadyError();
    }
    const usedSigner = getSigner();
    try {
      return await call(signal);
    } catch (err) {
      const isWorkerTimeout = err?.code === 'SIGNER_WORKER_TIMEOUT' || err?.code === 'L1_SIGNATURE_TIMEOUT' || err?.workerTimeout === true;
      const isSignerErr = isWorkerTimeout || /SIGNER|SIGNATURE/i.test(String(err?.code || ''));
      if (isWorkerTimeout && !signal?.aborted && usedSigner?.isWorker && usedSigner.isAvailable() && typeof usedSigner.probeAlive === 'function') {
        await usedSigner.probeAlive().catch(() => false);
      }
      if (healTry < 2 && isSignerErr && !signal?.aborted && usedSigner?.isWorker && !usedSigner.isAvailable()) {
        await healBrokenWorker(usedSigner, isWorkerTimeout ? 'worker_timeout' : 'mid-request');
        if (isReady()) continue;
      }
      throw err;
    }
  }
}

export function formatFallbackNotice(fallback) {
  if (!fallback?.active) return null;
  const inst = fallback.installedVersion ? `已装新版 ${fallback.installedVersion}，` : '';
  const tail = fallback.workerReverted
    ? '可重新连接公司模型再次尝试新版。'
    : '后台空闲时会自动重探新版，也可重新连接公司模型立即重试新版。';
  return `当前正在使用旧版 CodeAgent ${fallback.usedVersion} 签名运行（${inst}${plainFallbackReason(fallback.reason)}）。${tail}`;
}

function parseArgs(argv) {
  const o = { port: 18765, dataDir: '', parentPid: 0, mock: false, maxConcurrent: 4, timeoutMs: 15 * 60 * 1000, maxTokensCap: 32768 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--port') { o.port = Number(v); i++; }
    else if (k === '--data-dir') { o.dataDir = resolve(v); i++; }
    else if (k === '--parent-pid') { o.parentPid = Number(v); i++; }
    else if (k === '--max-concurrent') { o.maxConcurrent = Number(v); i++; }
    else if (k === '--mock-upstream') o.mock = true;
    else throw new Error('Unknown argument: ' + k);
  }
  if (!o.dataDir) throw new Error('--data-dir is required');
  if (!Number.isSafeInteger(o.port) || o.port < 0 || o.port > 65535) throw new Error('--port must be 0..65535');
  if (!Number.isSafeInteger(o.maxConcurrent) || o.maxConcurrent < 1 || o.maxConcurrent > 16) throw new Error('--max-concurrent must be 1..16');
  return o;
}

// Company HTTPS endpoints use company roots that live only in the Windows certificate store.
// Hub starts this process with --use-system-ca; when the runtime ignored or lacks the flag the
// system roots are merged into the default store here. Returns what is in effect (for status/tests).
export function ensureSystemCa(api = tls) {
  try {
    if (typeof api.getCACertificates !== 'function') return { mode: 'unavailable', system: 0 };
    const system = api.getCACertificates('system');
    const current = api.getCACertificates('default');
    const have = new Set(current);
    const absent = system.filter(cert => !have.has(cert));
    if (!absent.length) return { mode: system.length ? 'flag' : 'none', system: system.length, total: current.length };
    if (typeof api.setDefaultCACertificates !== 'function') return { mode: 'unavailable', system: system.length };
    api.setDefaultCACertificates([...current, ...absent]);
    return { mode: 'runtime', system: system.length, total: current.length + absent.length };
  } catch { return { mode: 'unavailable', system: 0 }; }
}

function readJsonSync(file) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

// Each pool account's model permission list, read the same way Hub's account page reads it
// (core/codeagent-pool.js accountModels). Packaged builds run this file from app.asar.unpacked;
// the Hub module itself stays inside app.asar, which Electron's Node can read.
let poolModule;
function accountModelsReader() {
  if (poolModule === undefined) {
    poolModule = null;
    const here = fileURLToPath(import.meta.url);
    for (const file of [here, here.replace(/app\.asar\.unpacked([\\/])/, 'app.asar$1')]) {
      try { poolModule = createRequire(file)('../codeagent-pool.js'); break; } catch { /* try the next location */ }
    }
  }
  return poolModule && typeof poolModule.accountModels === 'function' ? poolModule : null;
}
// -> { models, modelsAuthoritative } like Hub's account page, or undefined when unknown. Hub only refuses a model
// outside an authoritative list; a list never probed, empty, or unreadable is "unknown" and allows any model.
function modelsOf(dataDir, id) {
  const pool = accountModelsReader();
  if (!pool) return undefined; // unknown: the router then does not filter by model
  try {
    const info = pool.accountModels(pool.accountDir(dataDir, id)) || {};
    const models = Array.isArray(info.models) ? info.models.filter(m => typeof m === 'string' && m) : [];
    return { models, modelsAuthoritative: info.authoritative === true && models.length > 0 };
  } catch { return undefined; }
}

// 这个号在公司模型目录里能用的模型（上游模型名）：目录拉到过就以它为准（权威），比 Hub 账号页读的 CodeAgent 菜单名更准——
// 菜单名「GLM-5.3-Auto(Volcano-MaaS)」和实际发给上游的模型名不是同一个字串。
function catalogModelsOf(catalog, id) {
  const entry = catalog && catalog.accounts && catalog.accounts[id];
  const models = entry && Array.isArray(entry.models) ? entry.models.map(m => m && m.id).filter(Boolean) : [];
  return models.length ? { models, modelsAuthoritative: true, catalogAuthoritative: true } : null;
}

// Pool registry, manual/automatic pauses kept by Hub's account page and each account's models.
export function poolAccounts(dataDir, now = Date.now(), personalCredential = '', catalog = null) {
  const root = join(dataDir, 'codeagent-pool');
  const registry = readJsonSync(join(root, 'pool.json'));
  const avoid = readJsonSync(join(root, 'quota-avoid.json'))?.accounts || {};
  const paused = id => {
    const entry = avoid[id];
    return !!entry && (entry.until == null ? entry.source === 'manual' : Number(entry.until) > now);
  };
  const list = (Array.isArray(registry?.accounts) ? registry.accounts : [])
    .filter(a => a && typeof a.id === 'string' && /^[a-z0-9]{6,16}$/.test(a.id))
    .map(a => {
      const models = catalogModelsOf(catalog, a.id) || modelsOf(dataDir, a.id);
      return { id: a.id, kind: 'pool', paused: paused(a.id), credentialFile: join(root, 'accounts', a.id, '.credentials.json'), ...(models || {}) };
    });
  list.push({ id: PERSONAL, kind: 'personal', paused: paused(PERSONAL), ...(personalCredential ? { credentialFile: personalCredential } : {}),
    ...(catalogModelsOf(catalog, PERSONAL) || {}) });
  return list;
}

// One identity POST with the personal login, only to read data.region (one letter). Nothing else of the answer
// is kept; no signature, no generation. -> 'y' | 'g' | 'b' | ''.
export async function identityRegion({ identityUrl, credential }, { readToken, fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  if (typeof identityUrl !== 'string' || !identityUrl.startsWith('https://') || !credential) return '';
  const token = await readToken({ credentialPath: credential, expiryUnit: 'milliseconds', minValidityMs: 60_000, timeoutMs: 10_000 });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(identityUrl, { method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token, Accept: 'application/json' }, body: '{}' });
    if (response.status !== 200) { await response.body?.cancel().catch(() => {}); return ''; }
    const text = await response.text();
    if (text.length > 256 * 1024) return '';
    const region = JSON.parse(text)?.data?.region;
    return typeof region === 'string' && /^[ygb]$/i.test(region) ? region.toLowerCase() : '';
  } finally { clearTimeout(timer); }
}

// Plain words for "no usable login": which login and what to do. Logging in again clears it without a restart.
export function loginNeededMessage({ personal = false, poolAccounts = 0 } = {}) {
  const what = [personal ? '你自己的 CodeAgent 登录' : '', poolAccounts ? `号池里 ${poolAccounts} 个号的登录` : ''].filter(Boolean).join('和') || '公司账号的登录';
  const how = [personal ? '到 Hub「Token」页点击个人账号的「登录」' : '', poolAccounts ? '到 Hub「Token」页把这些号重新登录' : ''].filter(Boolean).join('；') || '到 Hub「Token」页点击个人账号的「登录」';
  return `公司模型需要重新登录：${what}过期了或读不出来（不是限流）。请${how}，登录后会自动恢复，不用重启 Hub。`;
}

// Same response, but onEnd runs once when its body is fully read, fails, or is cancelled.
// onEnd receives { chunks, firstMs, lastMs } (ms since the body was handed over): lets the log show whether the
// upstream streamed (many chunks spread over time) or answered in one burst at the end (2026-11-17 feedback:
// "DSH 回答不是流式的，执行完才一次显示").
// 回落的 chat 回答转成 Anthropic 后完整收尾才回调（12-16 审查：HTTP 200 不等于答完）。判断用 chat→Anthropic 转换器的输出：
// 它把 [DONE]、结束原因、工具参数都校验过才发 message_stop，出错发 error 事件（messages-converter.mjs），两边同一套完成标准。
export function onAnthropicCompleted(response, onDone) {
  if (!response?.ok) return response;
  const fire = () => { try { onDone(); } catch { /* bookkeeping only */ } };
  if (!response.body || !String(response.headers.get('content-type') || '').includes('text/event-stream')) { fire(); return response; }
  const decoder = new TextDecoder();
  let tail = '', done = false;
  const body = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      if (!done) {
        const text = tail + decoder.decode(chunk, { stream: true });
        if (/(?:^|\n)event:\s*error\s*(?:\n|$)|(?:^|\n)data:\s*\{"type"\s*:\s*"error"/.test(text)) done = true;
        else if (/(?:^|\n)event:\s*message_stop\s*(?:\n|$)|(?:^|\n)data:\s*\{"type"\s*:\s*"message_stop"/.test(text)) { done = true; fire(); }
        tail = text.slice(-64);
      }
      controller.enqueue(chunk);
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
export function releaseOnEnd(response, onEnd) {
  const reader = response.body.getReader();
  const began = Date.now();
  let ended = false, chunks = 0, firstMs = null, lastMs = null;
  const end = () => { if (!ended) { ended = true; try { onEnd({ chunks, firstMs, lastMs }); } catch { /* bookkeeping only */ } } };
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) { controller.close(); end(); return; }
        chunks++; lastMs = Date.now() - began; if (firstMs === null) firstMs = lastMs;
        controller.enqueue(value);
      } catch (error) { end(); controller.error(error); }
    },
    cancel(reason) { end(); return reader.cancel(reason).catch(() => {}); },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

// 非流式 Claude 调用的时限（2026-11-21）：跟流式路径（transport.mjs）一样按「空闲」计——上游每来一块数据就重新计时，
// 连续 timeoutMs 没数据才断；另有 maxDurationMs 绝对上限（缺省 60 分钟）防挂死。以前这里是 15 分钟总时限，
// 上游一直在正常出数据的长回答也会在第 900 秒被掐断。
export function idleDeadline({ timeoutMs, maxDurationMs = Math.max(timeoutMs, 60 * 60 * 1000) }) {
  if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < timeoutMs) throw new Error('maxDurationMs must be an integer not below timeoutMs');
  const controller = new AbortController();
  let idle = null, done = false;
  const abort = () => { if (done) return; done = true; clearTimeout(idle); clearTimeout(hard); controller.abort(new Error('Request deadline exceeded')); };
  const arm = () => { clearTimeout(idle); idle = setTimeout(abort, timeoutMs); idle.unref?.(); };
  const hard = setTimeout(abort, maxDurationMs); hard.unref?.();
  arm();
  return { signal: controller.signal, abort, touch: () => { if (!done) arm(); },
    clear: () => { done = true; clearTimeout(idle); clearTimeout(hard); } };
}

// 同一个上游回复，但每读到一块就续一次命（deadline.touch）。
export function touchOnEachChunk(response, touch) {
  if (!response.body) return response;
  const body = response.body.pipeThrough(new TransformStream({ transform(chunk, controller) { touch(); controller.enqueue(chunk); } }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

// 非流式 Claude 请求：上游按流式拉，攒成一条 Message；上游非 2xx 原样交回（passthrough）。
export async function completeNonStreamingMessage({ complete, adapter, converted, original, deadline }) {
  const upstreamResponse = await complete(converted, { signal: deadline.signal });
  if (!upstreamResponse.ok) return { passthrough: upstreamResponse };
  deadline.touch();
  const live = touchOnEachChunk(upstreamResponse, deadline.touch);
  return { message: await collectAnthropicMessage(await adapter.convertResponse(live, { signal: deadline.signal, request: original, upstreamRequest: converted })) };
}

const uuidFrom = value => {
  const h = createHash('sha256').update(value).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export async function main(argv = process.argv.slice(2), { env = process.env } = {}) {
  const opts = parseArgs(argv);
  const strict = env.AI_HUB_STRICT_MODEL_SELECTION === '1';
  // 公司目录才按指定版本严格校验。独立的自有地址仍允许用上游别名。
  const strictGateway = config => strict && hubModule('../coding-model-policy.js').trustedGateway(config.baseURL);
  const key = env.AI_HUB_COMPANY_PROXY_KEY || '';
  if (!/^[A-Za-z0-9]{32,128}$/.test(key)) throw new Error('AI_HUB_COMPANY_PROXY_KEY is missing or invalid');
  const workDir = join(opts.dataDir, 'company-model-proxy');
  await mkdir(workDir, { recursive: true });
  const log = line => { try { process.stdout.write(`${stamp()} ${line}\n`); } catch { /* log only */ } };
  const diag = event => log(`provider diagnostic ${SAFE_CODE.test(event?.code || '') ? event.code : 'UNKNOWN'}`);
  log(`${VERSION} starting (${opts.mock ? 'MOCK upstream' : 'company upstream'}) pid ${process.pid}`);
  const systemCa = ensureSystemCa();
  log(`system certificates: ${systemCa.mode} (${systemCa.system} roots from the Windows store)`);
  if (!accountModelsReader()) log('pool model lists unavailable: pool accounts are not filtered by model');

  // ---------- upstream ----------
  // The real upstream is prepared after the port is open: a first-time signer initialization can take
  // longer than Hub waits for the port (it runs the CodeAgent CLI once). Until then requests get 503 with
  // the plain-words state, and /admin/status reports code INITIALIZING.
  const startup = { ready: false, code: 'INITIALIZING', message: '公司模型反代正在准备公司上游…', missing: [], zone: null, firstInit: null };
  let upstream = null; // { signer, profile, tokenFor(account), testOrigin }
  let fallbackSnapshot = null; // { signer, profile, adapterSha256, firstInit } retained in-process when started in fallback
  let mock = null;
  let liveStats = null;
  let isStopping = false;
  let reprobingFallback = null, fallbackTimerTries = 0;
  let workerAutoRestarts = 0, workerCrashPinnedFallback = false, healChain = Promise.resolve(null);
  const retiringWorkers = new Set();
  const customReprobeInterval = Number(env.AI_HUB_FALLBACK_REPROBE_MS) > 0;
  const fallbackReprobeMs = customReprobeInterval
    ? Math.max(50, Number(env.AI_HUB_FALLBACK_REPROBE_MS))
    : 10 * 60_000;
  const prepareUpstream = async () => { try {
    if (opts.mock) {
      const { startMockUpstream, createMockSigner, MOCK_IDENTITY_PATH, MOCK_IDENTITY_FIELDS } = await import('./mock-upstream.mjs');
      mock = await startMockUpstream({ controlFile: join(workDir, 'mock-control.json') });
      const signer = createMockSigner();
      upstream = { signer, testOrigin: mock.origin,
        profile: { appId: 'mock-client', codeagentVersion: signer.codeagentVersion(), personalCredential: 'C:\\mock\\.credentials.json',
          identityAccountField: MOCK_IDENTITY_FIELDS.account, identityDeptField: MOCK_IDENTITY_FIELDS.dept, testOnlyIdentityPath: MOCK_IDENTITY_PATH },
        token: async account => {
          const control = readJsonSync(join(workDir, 'mock-control.json')) || {};
          if ((control.brokenCredentials || []).includes(account.id)) throw Object.assign(new Error('mock credential'), { code: 'MOCK_CREDENTIAL' });
          return 'mock-token-' + account.id;
        } };
    } else {
      let profile;
      try { profile = await resolveUpstreamProfile({ dataDir: opts.dataDir, env }); }
      catch (error) {
        // Zone still unknown: ask the company identity service (the same answer CodeAgent takes its region from).
        if (!(error instanceof ProfileError) || error.code !== 'ZONE_UNKNOWN' || !error.identityProbe) throw error;
        const letter = await identityRegion(error.identityProbe, { readToken: readPersonalAccessToken }).catch(() => '');
        const zone = zoneFromLetter(letter);
        log(`zone from the identity answer: ${zone ? 'region letter found' : 'not available'}`);
        if (!zone) throw error;
        profile = await resolveUpstreamProfile({ dataDir: opts.dataDir, env, zoneOverride: { zone } });
      }
      startup.zone = profile.zoneInfo || null;
      if (profile.signerInit?.needed) {
        startup.message = `公司模型反代正在做首次签名初始化（${profile.signerInit.text}；后台运行 CodeAgent 命令行，不弹窗，通常 10–20 秒，重试时最多约 2 分钟）…`;
        log(`signer first-time initialization: ${profile.signerInit.reason} (tried ${profile.signerInit.tried.map(t => t.source + ':' + t.state).join(',')})`);
      }
      const { signer, adapterSha256, firstInit } = await loadSigner(profile, { workDir });
      startup.firstInit = firstInit;
      if (firstInit?.fallback?.active) {
        fallbackSnapshot = {
          signer,
          profile: { ...profile },
          adapterSha256,
          firstInit: JSON.parse(JSON.stringify(firstInit)),
        };
      } else {
        fallbackSnapshot = null;
      }
      workerAutoRestarts = 0;
      workerCrashPinnedFallback = false;
      log(formatSignerReadyLine({ codeagentVersion: profile.codeagentVersion, adapterSha256, firstInit, sources: profile.sources }));
      if (firstInit.probe?.attempts?.some(attempt => attempt.error)) {
        log(`signer recovered after retry: first-init=${JSON.stringify(firstInit)}`);
      }
      upstream = { signer, profile, token: null };
    }
    startup.ready = true; startup.code = null; startup.message = formatFallbackNotice(startup.firstInit?.fallback);
  } catch (error) {
    startup.code = error instanceof ProfileError ? error.code : 'STARTUP_FAILED';
    startup.message = error instanceof ProfileError ? error.message : '公司模型反代启动失败：' + String(error?.code || error?.message || 'unknown').slice(0, 120);
    startup.missing = error?.missing || [];
    if (error?.diagnostics) startup.diagnostics = error.diagnostics; // categories and file names only
    if (error?.zone) startup.zone = error.zone;
    if (error?.firstInit) startup.firstInit = error.firstInit;
    log(`upstream not ready: ${startup.code}${startup.missing.length ? ' missing=' + startup.missing.join(',') : ''}${error?.diagnostics ? ' diagnostics=' + JSON.stringify(error.diagnostics) : ''}${error?.firstInit ? ' first-init=' + JSON.stringify(error.firstInit) : ''}`);
  } };
  let upstreamReady = prepareUpstream();
  const retireOldSigner = oldSigner => {
    // Only terminate isolated worker subprocesses during live hot-swap; never call FreeLibrary
    // (lib.unload) on an in-process native libsnap_engine.dll while the proxy process is running,
    // because Go/Rust c-shared DLLs on Windows deadlock DllMain(DLL_PROCESS_DETACH) on background threads.
    if (!oldSigner || !oldSigner.isWorker || typeof oldSigner.cleanup !== 'function') return;
    retiringWorkers.add(oldSigner);
    const step = (tries = 0) => {
      if (!isStopping && ((liveStats?.inFlight || 0) > 0 || (liveStats?.queued || 0) > 0) && tries < 30) {
        const t = setTimeout(() => step(tries + 1), 2000);
        t.unref?.();
        return;
      }
      retiringWorkers.delete(oldSigner);
      try { oldSigner.cleanup(); } catch { /* ignore */ }
    };
    step();
  };
  const spawnWorkerWithMonitor = zoneOverride => spawnRecoveredSignerWorker({
    dataDir: opts.dataDir,
    workDir,
    env,
    zoneOverride,
    hubParentPid: opts.parentPid,
    onUnexpectedExit: info => {
      if (!isStopping && info?.signer) void healBrokenWorker(info.signer, `exit:${info.code ?? info.signal ?? 'unknown'}`);
    },
  });
  const healBrokenWorker = (failedSigner, trigger = 'request') => {
    if (isStopping || opts.mock || !failedSigner?.isWorker) return Promise.resolve(upstream?.signer || null);
    const next = healChain.catch(() => null).then(async () => {
      if (isStopping || upstream?.signer !== failedSigner) return upstream?.signer || null;
      const crashedVersion = upstream?.profile?.codeagentVersion || fallbackSnapshot?.firstInit?.fallback?.installedVersion || null;
      const safeTrigger = SAFE_CODE.test(String(trigger || '')) ? trigger : 'worker_exit';
      try { failedSigner.cleanup?.(); } catch { /* already gone */ }
      const zoneOverride = startup.zone?.zone ? { zone: startup.zone.zone } : null;
      let revertReason = 'SIGNER_INIT_FAILED';
      if (workerAutoRestarts < 1) {
        workerAutoRestarts += 1;
        log(`signer worker exited unexpectedly (${safeTrigger}); attempting automatic restart (${workerAutoRestarts}/1)`);
        try {
          const workerRes = await spawnWorkerWithMonitor(zoneOverride);
          if (isStopping) {
            try { workerRes.signer?.cleanup?.(); } catch { /* ignore */ }
            return null;
          }
          if (workerRes.ok && workerRes.signer) {
            const nextProfile = workerRes.profile;
            upstream = { signer: workerRes.signer, profile: nextProfile, token: null };
            startup.firstInit = workerRes.firstInit;
            startup.zone = nextProfile.zoneInfo || startup.zone;
            startup.message = null;
            log(formatSignerReadyLine({ codeagentVersion: nextProfile.codeagentVersion, adapterSha256: workerRes.adapterSha256, firstInit: workerRes.firstInit, sources: nextProfile.sources }));
            log(`signer worker restarted automatically (attempt ${workerAutoRestarts}/1; version=${nextProfile.codeagentVersion}; pid=${workerRes.signer.workerPid || 'unknown'})`);
            return workerRes.signer;
          }
          const candidateReason = String(workerRes?.reason || workerRes?.code || '');
          if (STRUCTURAL_FALLBACK_CODES.has(candidateReason)) revertReason = candidateReason;
        } catch (err) {
          const candidateCode = String(err?.code || '');
          if (STRUCTURAL_FALLBACK_CODES.has(candidateCode)) revertReason = candidateCode;
        }
      }
      if (isStopping) return null;
      if (fallbackSnapshot?.signer && typeof fallbackSnapshot.signer.isAvailable === 'function' && fallbackSnapshot.signer.isAvailable()) {
        workerCrashPinnedFallback = true;
        const restoredProfile = { ...fallbackSnapshot.profile };
        const revertedFallback = {
          active: true,
          usedVersion: restoredProfile.codeagentVersion,
          installedVersion: crashedVersion,
          reason: revertReason,
          workerReverted: true,
        };
        const revertedFirstInit = { ...fallbackSnapshot.firstInit, fallback: revertedFallback };
        upstream = { signer: fallbackSnapshot.signer, profile: restoredProfile, token: null };
        startup.firstInit = revertedFirstInit;
        startup.zone = restoredProfile.zoneInfo || startup.zone;
        startup.message = formatFallbackNotice(revertedFallback);
        log(formatSignerReadyLine({ codeagentVersion: restoredProfile.codeagentVersion, adapterSha256: fallbackSnapshot.adapterSha256, firstInit: revertedFirstInit, sources: restoredProfile.sources }));
        log(`signer worker unavailable after auto-restart; reverted to archived CodeAgent ${restoredProfile.codeagentVersion} (installed=${crashedVersion || 'unknown'} reason=${revertReason})`);
        refreshCatalog('fallback-reverted').catch(() => {});
        return fallbackSnapshot.signer;
      }
      startup.ready = false;
      startup.code = 'SIGNER_INIT_FAILED';
      startup.message = '新版 CodeAgent 签名组件异常退出且无可用旧版归档，请重新连接公司模型重试。';
      log('upstream not ready: SIGNER_INIT_FAILED');
      return null;
    });
    healChain = next;
    return next;
  };
  const reprobeFromFallback = why => {
    if (opts.mock || isStopping || !startup.ready || !startup.firstInit?.fallback?.active) return Promise.resolve({ ok: true, fallback: false });
    if (reprobingFallback) return reprobingFallback;
    if (why === 'timer') {
      if (workerCrashPinnedFallback) return Promise.resolve({ ok: false, skipped: 'worker-crash-pinned' });
      if ((liveStats?.inFlight || 0) > 0 || (liveStats?.queued || 0) > 0) return Promise.resolve({ ok: false, skipped: 'busy' });
      fallbackTimerTries++;
      // After 12 tries (2 hours at default 10-min interval), gently back off to every 3rd tick (30 min) instead of permanently locking out recovery.
      if (!customReprobeInterval && fallbackTimerTries > 12 && fallbackTimerTries % 3 !== 0) {
        return Promise.resolve({ ok: false, skipped: 'backoff' });
      }
    }
    reprobingFallback = (async () => {
      try {
        const zoneOverride = startup.zone?.zone ? { zone: startup.zone.zone } : null;
        // Run recovered-version probing and native FFI loading inside an isolated hidden child process
        // so loading a second koffi.node / libsnap_engine.dll never blocks or deadlocks this proxy process.
        const workerRes = await spawnWorkerWithMonitor(zoneOverride);
        if (!workerRes.ok) {
          if (workerRes.reason) {
            log(`signer fallback reprobe (${why}): installed CodeAgent still unavailable (${SAFE_CODE.test(String(workerRes.reason)) ? workerRes.reason : 'FALLBACK'})`);
            return { ok: false, stillFallback: true, reason: workerRes.reason };
          }
          const errCode = SAFE_CODE.test(String(workerRes.code || '')) ? workerRes.code : 'REPROBE_FAILED';
          log(`signer fallback reprobe (${why}) failed: ${errCode}`);
          return { ok: false, stillFallback: true, code: errCode };
        }
        if (isStopping) {
          try { workerRes.signer?.cleanup?.(); } catch { /* ignore */ }
          return { ok: false, stopping: true };
        }
        const nextProfile = workerRes.profile;
        const prevSigner = upstream?.signer;
        const prevVersion = upstream?.profile?.codeagentVersion || 'old';
        workerAutoRestarts = 0;
        workerCrashPinnedFallback = false;
        upstream = { signer: workerRes.signer, profile: nextProfile, token: null };
        startup.firstInit = workerRes.firstInit;
        startup.zone = nextProfile.zoneInfo || startup.zone;
        startup.message = null;
        fallbackTimerTries = 0;
        log(formatSignerReadyLine({ codeagentVersion: nextProfile.codeagentVersion, adapterSha256: workerRes.adapterSha256, firstInit: workerRes.firstInit, sources: nextProfile.sources }));
        log(`signer recovered from fallback (${prevVersion} -> ${nextProfile.codeagentVersion}; trigger=${why})`);
        refreshCatalog('fallback-recovered').catch(() => {});
        retireOldSigner(prevSigner);
        return { ok: true, upgraded: true, version: nextProfile.codeagentVersion };
      } catch (error) {
        log(`signer fallback reprobe (${why}) failed: ${SAFE_CODE.test(String(error?.code || '')) ? error.code : 'REPROBE_FAILED'}`);
        return { ok: false, stillFallback: true, code: error?.code || 'REPROBE_FAILED' };
      } finally {
        reprobingFallback = null;
      }
    })();
    return reprobingFallback;
  };
  // 首次签名初始化这类暂时性失败（CodeAgent 命令行起得慢、退出太快、超时）：Hub 在下一个调用方到来时可以要求重做一次
  // （POST /admin/retry-upstream），不让整个反代一直停在「未就绪」、之后所有功能都立刻失败（2026-12-06 全新用户验收）。
  // 要用户处理的（区域、登录、版本）不重做。回退运行期间调 retry-upstream 则在后台非中断重探新版。
  const RETRYABLE = new Set(['SIGNER_NATIVE_FILES_MISSING', 'SIGNER_INIT_TIMEOUT', 'SIGNER_INIT_NO_STAMP', 'SIGNER_INIT_CLI_FAILED', 'STARTUP_FAILED']);
  let preparingAgain = null, upstreamRetries = 0;
  const retryUpstream = () => {
    if (startup.ready) {
      if (startup.firstInit?.fallback?.active) {
        workerCrashPinnedFallback = false;
        workerAutoRestarts = 0;
        void reprobeFromFallback('manual');
        return { ok: true, ready: true, reprobing: true };
      }
      return { ok: true, ready: true };
    }
    if (preparingAgain) return { ok: true, retrying: true };
    if (!RETRYABLE.has(startup.code) || upstreamRetries >= 2) return { ok: false, code: startup.code, retries: upstreamRetries };
    upstreamRetries++;
    log(`upstream retry ${upstreamRetries} after ${startup.code}`);
    Object.assign(startup, { code: 'INITIALIZING', message: '公司模型反代正在重新做首次签名初始化（后台运行 CodeAgent 命令行，不弹窗）…', missing: [] });
    preparingAgain = upstreamReady = prepareUpstream().finally(() => { preparingAgain = null; });
    afterUpstream(upstreamReady);
    return { ok: true, retrying: true, retries: upstreamRetries };
  };
  if (opts.mock) await upstreamReady; // the mock is instant; tests see ready as soon as the port is open

  // ---------- company model catalog ----------
  // 反代可用的模型 = 各账号 CodeAgent 模型目录的并集（model-catalog.cjs）。模型很少变（2026-11-20 定）：打开 Hub、反代上游准备好后拉一次；
  // 启动中心「刷新模型」按钮手动拉（POST /admin/refresh-models）；客户端要了目录里没有的版本时补拉一次（最快 1 分钟一次）。
  // 拉不到就用上次存的，都没有用内置的两个。
  const catalog = { cache: modelCatalog.readCache(opts.dataDir), models: [], source: 'builtin', refreshedAt: null, lastError: null, running: null, lastAttempt: 0 };
  const applyCatalog = () => {
    catalog.models = modelCatalog.unionModels(catalog.cache);
    catalog.source = catalog.cache && Object.keys(catalog.cache.accounts || {}).length ? 'catalog' : 'builtin';
  };
  applyCatalog();
  const CATALOG_RETRY_MS = 60 * 1000;
  const fetchAccountCatalog = async (account, includeRoutes = false) => {
    const p = upstream.profile;
    const token = account.kind === 'personal'
      ? await readPersonalAccessToken({ credentialPath: p.personalCredential, expiryUnit: 'milliseconds', minValidityMs: 60000, timeoutMs: 10000 })
      : await readPoolAccessToken({ poolRoot: join(opts.dataDir, 'codeagent-pool'), accountId: account.id, minValidityMs: 60000, timeoutMs: 10000 });
    const idRes = await fetch(p.identityUrl, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token, Accept: 'application/json' }, body: '{}' });
    if (idRes.status !== 200) { await idRes.body?.cancel().catch(() => {}); throw Object.assign(new Error('identity'), { code: `IDENTITY_HTTP_${idRes.status}` }); }
    const detail = await idRes.json();
    const user = (p.identityAccountField ? detail?.data?.[p.identityAccountField] : ''), dept = p.identityDeptField ? detail?.data?.[p.identityDeptField] || '' : '';
    if (typeof user !== 'string' || !user) throw Object.assign(new Error('identity'), { code: 'IDENTITY_UNVERIFIED' });
    const headers = { 'Content-Type': 'application/json', 'X-AUTH-TOKEN': token, 'Agent-Type': 'AgentCenter', area: p.zone,
      'plugin-version': `cli-${p.codeagentVersion}`, 'x-error-propagation': 'true', 'app-id': p.appId, 'x-agent-client-version': p.codeagentVersion,
      'x-agent-user-account': user, ...(dept ? { depart: dept, 'x-agent-user-department': dept } : {}) };
    const res = await fetch(new URL(modelCatalog.CATALOG_PATH, p.identityUrl).href, { method: 'GET', redirect: 'error', headers, signal: AbortSignal.timeout(15000) });
    if (res.status !== 200) { await res.body?.cancel().catch(() => {}); throw Object.assign(new Error('catalog'), { code: `CATALOG_HTTP_${res.status}` }); }
    const raw = await res.text();
    if (raw.length > 2 * 1024 * 1024) throw Object.assign(new Error('catalog'), { code: 'CATALOG_TOO_LARGE' });
    return modelCatalog.parseCatalog(JSON.parse(raw), { includeRoutes });
  };
  const refreshCatalog = why => {
    if (opts.mock || !upstream?.profile?.identityUrl) return Promise.resolve(false);
    if (catalog.running) return catalog.running;
    if (why === 'miss' && Date.now() - catalog.lastAttempt < CATALOG_RETRY_MS) return Promise.resolve(false);
    catalog.lastAttempt = Date.now();
    catalog.running = (async () => {
      const before = catalog.models.map(m => m.id).join(',');
      const next = { schema: 1, at: Date.now(), accounts: { ...(catalog.cache?.accounts || {}) } };
      const accounts = poolAccounts(opts.dataDir, Date.now(), upstream.profile.personalCredential);
      for (const id of Object.keys(next.accounts)) if (!accounts.some(a => a.id === id)) delete next.accounts[id]; // 号已移出号池
      const failed = [];
      for (const account of accounts) {
        try {
          const includeRoutes = account.id === PERSONAL && next.accounts[account.id]?.includeRoutes === true;
          const models = await fetchAccountCatalog(account, includeRoutes);
          if (models.length) next.accounts[account.id] = { at: Date.now(), models, ...(includeRoutes ? { includeRoutes } : {}) };
          else failed.push(`${account.id}:EMPTY`);
        } catch (error) { failed.push(`${account.id}:${SAFE_CODE.test(String(error?.code || '')) ? error.code : (error?.name || 'FAILED')}`); }
      }
      // 此轮刷新期间，个人账号可能已经单独拿到了更新的目录。
      const current = catalog.cache?.accounts?.personal;
      if (current && current.at >= next.at) next.accounts.personal = current;
      catalog.cache = next; applyCatalog();
      catalog.refreshedAt = stamp(); catalog.lastError = failed.length ? failed.join(' ') : null; catalog.lastOk = accounts.length - failed.length;
      const after = catalog.models.map(m => m.id).join(',');
      try { modelCatalog.writeCache(opts.dataDir, next); } catch (error) { log(`model catalog not saved: ${error?.code || 'write failed'}`); }
      log(`model catalog ${why}: ${catalog.models.length} models [${after}]${after !== before ? ` (was [${before}])` : ''}; accounts ok ${accounts.length - failed.length}/${accounts.length}${failed.length ? ' failed ' + failed.join(' ') : ''}`);
      return after !== before;
    })().catch(error => { catalog.lastError = String(error?.code || 'REFRESH_FAILED'); log(`model catalog ${why} failed: ${catalog.lastError}`); return false; })
      .finally(() => { catalog.running = null; });
    return catalog.running;
  };
  // 上游准备好（首次或重做后）：拉一次模型目录，并把 proxy-state.json 的 ready 回写成 true（之前只在开端口时写一次，
  // 一直是 false，排障时会被误导）。
  let writeState = async () => {};
  const afterUpstream = promise => promise.then(() => {
    if (!startup.ready) return;
    refreshCatalog('start');
    void writeState().catch(() => {});
  });
  afterUpstream(upstreamReady);
  // 客户端给的模型名 → 上游模型名（规则见 model-catalog.cjs resolveModel）。
  const resolveCompanyModel = name => {
    const store = als.getStore();
    // 只在 OpenAI 兼容对话出口放行，Claude / Codex 协议出口不放。
    if (store && store.path === '/v1/chat/completions' && VISION_TAG.test(store.sessionTag || '') && VISION_MODEL.test(String(name || '')) && !catalog.models.some(m => m.id === name)) {
      store.visionModel = String(name);
      return store.visionModel;
    }
    try {
      const hit = modelCatalog.resolveModel(name, catalog.models, '', { strict });
      if (hit.how === 'retired-upgrade') log(`model ${String(name).slice(0, 80)} not in catalog any more; using newer ${hit.id}`);
      return hit.id;
    } catch (error) {
      if (error?.code !== 'MODEL_NOT_IN_CATALOG') throw error;
      refreshCatalog('miss').catch(() => {});
      throw Object.assign(new Error(error.message + '。如果 CodeAgent 里刚出现这个模型，等 1 分钟再试'), { code: 'unsupported_protocol', status: 422 });
    }
  };
  const catalogModelMap = () => {
    const map = Object.fromEntries(catalog.models.map(m => [m.id, m.id]));
    // 目录外看图模型已由 resolveCompanyModel 按会话标识核过，只在这次请求的上下文里加进映射。
    const want = als.getStore()?.visionModel;
    if (want && VISION_MODEL.test(want)) map[want] = want;
    return map;
  };
  const thinkingModel = id => modelCatalog.capabilities(id).thinking;

  const makeProvider = (account, { sessionTag, kind, onCredentialFailure }) => {
    const p = upstream.profile;
    let readAccessToken;
    if (upstream.token) readAccessToken = async () => { try { return await upstream.token(account); } catch (e) { onCredentialFailure(); throw e; } };
    else if (account.kind === 'personal') readAccessToken = async args => { try { return await readPersonalAccessToken(args); } catch (e) { onCredentialFailure(); throw e; } };
    else readAccessToken = async ({ signal } = {}) => {
      try { return await readPoolAccessToken({ poolRoot: join(opts.dataDir, 'codeagent-pool'), accountId: account.id, minValidityMs: 120000, timeoutMs: 10000, signal }); }
      catch (e) { onCredentialFailure(); throw e; }
    };
    // 身份接口回 401（公司不认这份登录，本机记录可能还显示没过期）：和读不出登录一样按「登录失效」处理，路由器把这个号放一边、
    // 自动会话换号，固定这个号的会话回 401「请重新登录」（2026-12-17 黄区：个人号 401 被当成暂时故障重试后报 502「直接重试」）。
    // 公司明确拒绝（带令牌指纹）和「读不出登录」分开报：只有前者让启动中心长期标「需重新登录」（12-17 审查 P1）。
    return createCompanyPersonalProvider({ signer: upstream.signer, readAccessToken, onDiagnostic: diag,
      onLoginRejected: info => onCredentialFailure({ reason: 'rejected', fingerprint: info?.fingerprint || '' }),
      appId: p.appId, expectedVersion: p.codeagentVersion, identityUrl: p.identityUrl, chatUrl: p.chatUrl, credentialPath: p.personalCredential,
      identityAccountField: p.identityAccountField, identityDeptField: p.identityDeptField || '',
      ...(p.testOnlyIdentityPath ? { testOnlyIdentityPath: p.testOnlyIdentityPath } : {}),
      upstreamSessionId: uuidFrom(sessionTag + ':' + account.id),
      experimentalNativeThinking: true, experimentalCodexControls: kind === 'codex', modelMap: catalogModelMap, thinkingModel,
      ...(upstream.testOrigin ? { testOnlyLoopbackOrigin: upstream.testOrigin } : {}) });
  };
  // 登录文件变了时核对「是不是换了一份登录」：读出当前令牌只算指纹（CodeAgent 会原样重存同一令牌，文件时间变了不等于重新登录）。
  const credentialFingerprint = async account => {
    const p = upstream.profile;
    const token = upstream.token ? await upstream.token(account)
      : account.kind === 'personal'
        ? await readPersonalAccessToken({ credentialPath: p.personalCredential, expiryUnit: 'milliseconds', minValidityMs: 0, timeoutMs: 10000 })
        : await readPoolAccessToken({ poolRoot: join(opts.dataDir, 'codeagent-pool'), accountId: account.id, minValidityMs: 0, timeoutMs: 10000 });
    return tokenFingerprint(token);
  };
  const router = createAccountRouter({ listAccounts: () => poolAccounts(opts.dataDir, Date.now(), upstream?.profile?.personalCredential, catalog.cache), makeProvider, statSync: opts.mock ? null : statSync, credentialFingerprint,
    onEvent: e => log(`account ${e.type} session=${String(e.session).slice(0, 8)} ${e.account || ''}${e.from ? ' from=' + e.from : ''}${e.to ? ' to=' + e.to : ''}${e.reason ? ' reason=' + e.reason : ''}`) });

  // ---------- request gate ----------
  const als = new AsyncLocalStorage();
  const sendImages = createImageRetry({ log });
  // 公司线路拒图后转文字：用当前会话正在用的号，不换号、不动会话原来的分配；在同一个并发名额里做。
  const describeImage = createImageDescriber({ log,
    models: () => catalog.models.filter(m => m.textOnly === false || VISION_MODEL.test(m.id)).map(m => m.id),
    account: () => router.accountFor(als.getStore()?.sessionTag || 'default') || '',
    call: (body, { signal, account }) => als.run({ ...als.getStore(), visionModel: body.model }, () =>
      router.complete(body, { signal, sessionTag: als.getStore()?.sessionTag || 'default', kind: 'dsh', pin: account, unlisted: true })),
  });
  // ---------- API gateway (部门 API key 会话) ----------
  // 首包前排队中的网关请求（按请求记：同一会话常有两个并发请求，先回的那个不能把另一个的排队状态清掉——11-19 黄区实测发现），
  // 给 Hub 显示「网关排队中」：每个会话报等得最久的那个。
  const gatewayWaiting = new Map(); // request -> { tag, since, attempt }
  const waitingByTag = () => { const out = {};
    for (const w of gatewayWaiting.values()) { const cur = out[w.tag];
      if (!cur || Date.now() - w.since > cur.waitedMs) out[w.tag] = { waitedMs: Date.now() - w.since, attempt: Math.max(w.attempt, cur?.attempt || 1) }; }
    return out; };
  // 多个命名 API 源（R2）：id → { config, provider }。默认源 'default' 即原来唯一的网关。
  const gateways = new Map();
  // 当前请求所属源的配置 / provider（会话标识里的 __gw / __gw_<id> 决定，见 parseTag）。
  const gatewayEntry = () => { const s = als.getStore(); return s?.gateway ? gateways.get(s.gatewayId || DEFAULT_GATEWAY_ID) || null : null; };
  const gatewayConfigNow = () => gatewayEntry()?.config || null;
  // 自动直通的记忆（native-probe.mjs）：哪些「源 + 网关 + 模型」试过直通不行，24 小时内直接转 chat。
  const nativeProbe = createNativeProbe({ dataDir: opts.dataDir, log });
  const nativeKeyNow = model => nativeProbeKey(als.getStore()?.gatewayId || DEFAULT_GATEWAY_ID, gatewayConfigNow()?.baseURL, model);
  // 换 key / 模型 / 地址时 Hub 经 POST /admin/gateway 热更新，不重启反代：同一反代上的公司会话和正在回答的网关请求都不受影响
  // （在途请求继续用旧的 provider 跑完）。11-19 换模型审查发现原来的「重启反代」会打断别的会话。
  const configureGateway = (config, why = 'start', id = DEFAULT_GATEWAY_ID) => {
    if (!config) { if (gateways.delete(id) && why !== 'start') log(`API gateway ${id} cleared (${why})`); return; }
    const provider = createGatewayProvider({ baseURL: config.baseURL, apiKey: config.apiKey, headerAuth: config.headerAuth, protocol: config.protocol, bearer: config.bearer, headerTimeoutMs: config.headerTimeoutMs,
      firstTokenMs: config.firstTokenMs, models: config.models, group: config.group, noThinking: config.noThinking, strict: strictGateway(config),
      ownError: (...args) => errorResponse(...args), log,
      onWait: ({ request, sessionTag, waiting, since, attempt }) => { if (waiting) gatewayWaiting.set(request, { tag: sessionTag, since, attempt }); else gatewayWaiting.delete(request); } });
    gateways.set(id, { config, provider });
    log(`API gateway ${id} configured (${config.models.length} models, default ${config.defaultModel}${config.fastModel ? ', fast ' + config.fastModel : ''}, ${why})`);
  };
  // 整组更新：载荷里没有的源（Hub 那边已删）从反代里去掉。
  const configureSources = (entries, why) => {
    const keep = new Set([DEFAULT_GATEWAY_ID, ...entries.map(([id]) => id)]);
    for (const id of [...gateways.keys()]) if (!keep.has(id)) configureGateway(null, why, id);
    for (const [id, config] of entries) configureGateway(config, why, id);
  };
  const gatewayTimeoutEnv = env.AI_HUB_API_GATEWAY_HEADER_TIMEOUT_MS;
  configureGateway(gatewayFromEnv(env));
  configureSources(gatewaySourcesFromEnv(env), 'start');
  // Key 读进内存后就从环境里删掉，之后反代再起的子进程（如签名初始化用的 CodeAgent CLI）不会继承它。
  delete env.AI_HUB_API_GATEWAY_KEY; delete process.env.AI_HUB_API_GATEWAY_KEY;
  delete env.AI_HUB_API_GATEWAY_HEADER; delete process.env.AI_HUB_API_GATEWAY_HEADER;
  delete env.AI_HUB_API_GATEWAY_SOURCES; delete process.env.AI_HUB_API_GATEWAY_SOURCES;
  const stats = { started: stamp(), requests: 0, ok: 0, failed: 0, retries: 0, inFlight: 0, queued: 0, byKind: { claude: 0, codex: 0, dsh: 0 }, byModel: {}, lastError: null,
    gateway: { requests: 0, ok: 0, failed: 0, inFlight: 0, lastFirstMs: null } };
  liveStats = stats;
  let active = 0; const waiters = [];
  const acquire = () => active < opts.maxConcurrent ? (active++, Promise.resolve()) : new Promise(r => { stats.queued++; waiters.push(r); });
  const release = () => { const next = waiters.shift(); if (next) { stats.queued--; next(); } else active--; };
  const errorResponse = (status, message, extra = {}) => new Response(JSON.stringify({ type: 'error', error: { type: status === 429 ? 'rate_limit_error' : status === 401 ? 'authentication_error' : status === 400 ? 'invalid_request_error' : 'api_error', message } }),
    { status, headers: { 'content-type': 'application/json; charset=utf-8', [OWN_RESPONSE_HEADER]: '1', ...extra } });
  const gated = {
    listModels: async () => catalog.models.map(m => m.id),
    async complete(body, { signal } = {}) {
      const kind = body[KIND] || 'dsh', started = Date.now(), sessionTag = als.getStore()?.sessionTag || 'default', pin = als.getStore()?.pin || '';
      stats.requests++; stats.byKind[kind]++; stats.byModel[body.model] = (stats.byModel[body.model] || 0) + 1;
      if (als.getStore()?.gateway) {
        // 网关会话：不占公司上游的并发名额（网关自己排队），也不受公司上游是否准备好影响。
        stats.gateway.requests++;
        const entry = gatewayEntry();
        if (!entry) {
          stats.failed++; stats.lastError = 'GATEWAY_NOT_CONFIGURED';
          const id = als.getStore()?.gatewayId || DEFAULT_GATEWAY_ID;
          return errorResponse(503, id === DEFAULT_GATEWAY_ID ? 'API 网关还没配置好：请到 Token 页「部门 API」点「添加 API Key」，粘贴 key 并保存。'
            : '这个会话用的 API 源已被删除或 Key 已清空，重新添加也接不回这个会话：请新建会话，换一个模型来源；没有别的来源，先到 Token 页「部门 API」点「添加 API Key」。');
        }
        const { provider: gatewayProvider } = entry;
        // 在途计数：Hub 停反代前（最后一个工具不再用反代）等它们回答完。
        stats.gateway.inFlight++;
        let handed = false;
        try {
          // 「网关排队中」只跟用户真正在等的回答：Claude Code 不带工具的请求是后台小请求（起标题、判断话题），它们排队不提示，
          // 否则回答已经出来了标题栏还显示排队（11-19 黄区实测）。
          // 会议实时字幕（会话标识 meeting-caption）同理：每句一次短请求，不进排队提示，也不补「想太久」那句——补了会被当成译文显示，
          // 字幕要的是失败后换备选快模型（core/company-assistant/meeting-caption.js）。
          const track = !(kind === 'claude' && !(Array.isArray(body.tools) && body.tools.length)) && sessionTag !== 'meeting-caption';
          const dispatch = request => sendImages(request, {
            route: [sessionTag, als.getStore().gatewayId, entry.config.baseURL], signal,
            complete: b => gatewayProvider.complete(b, { signal, sessionTag, track }),
          });
          let response = await dispatch(body);
          if (body[NATIVE_AUTO] === true) {
            const probeKey = nativeKeyNow(body.model);
            if (response.headers.get(NATIVE_FALLBACK_HEADER) === '1') {
              // 网关不认直通：同一条请求当场转 chat 重发。记不记「这个模型不支持直通」见 native-probe.mjs 开头：
              // 只有「接口 / 模型不支持」类拒绝、这个模型没直通成功过（或网关撤了接口）、且 chat 回答完整读到结尾才记；参数类 400 只回落这一条。
              const nativeStatus = response.status;
              const nativeText = await response.text().catch(() => '');
              const remember = nativeUnsupported(nativeStatus, nativeText) && (!nativeProbe.everOk(probeKey) || ENDPOINT_STATUS.has(nativeStatus));
              const chatBody = body[TO_CHAT]();
              body[FELL_BACK] = chatBody;
              log(`${kind} ${body.model} -> gateway messages HTTP ${nativeStatus}, falling back to chat${remember ? '' : ' (this request only)'}`);
              if (signal?.aborted) throw signal.reason || new Error('aborted');
              response = await dispatch(chatBody);
              if (remember && response.ok) body[CHAT_DONE] = () => nativeProbe.markNo(probeKey, nativeStatus); // 回包转换完整收尾才记（convertResponse）
            } else if (response.ok) nativeProbe.markOk(probeKey);
          }
          const firstMs = Date.now() - started;
          if (response.ok) { stats.ok++; stats.gateway.ok++; stats.gateway.lastFirstMs = firstMs; } else { stats.failed++; stats.gateway.failed++; stats.lastError = `gateway HTTP ${response.status}`; }
          log(`${kind} ${body.model} -> gateway${body[NATIVE_MESSAGES] && !body[FELL_BACK] ? ' messages' : ''}${body[NATIVE_AUTO] ? (body[FELL_BACK] ? ' (auto, fell back)' : ' (auto)') : ''} HTTP ${response.status} in ${firstMs}ms`);
          if (!response.ok || !response.body) return response;
          handed = true;
          return releaseOnEnd(response, timing => {
            stats.gateway.inFlight--;
            if (timing?.chunks) log(`${kind} ${body.model} gateway stream: ${timing.chunks} chunks, last +${timing.lastMs}ms after headers (${firstMs}ms)`);
          });
        } finally { if (!handed) stats.gateway.inFlight--; }
      }
      if (!startup.ready) { stats.failed++; stats.lastError = startup.code; return errorResponse(503, startup.message); }
      // 输出长度按目录给这个模型的上限截（目录里有的才截；没写的照旧只受全局上限约束）。
      const outputCap = catalog.models.find(m => m.id === body.model)?.output;
      if (Number.isSafeInteger(outputCap) && outputCap > 0 && Number.isSafeInteger(body.max_tokens) && body.max_tokens > outputCap) body.max_tokens = outputCap;
      await acquire(); stats.inFlight++;
      // The slot is held until the response body has been read to its end (or cancelled), not just until headers.
      let held = true, handedOff = false;
      const done = () => { if (held) { held = false; stats.inFlight--; release(); } };
      try {
        // 短暂失败（连不上、5xx、首帧前断流或假死）在这里重试，客户端看不到（upstream-retry.mjs）。
        // 每次尝试用自己的 attemptSignal：首帧超时只中止这一次，用户取消照样传到底。
        // 若热切后的独立签名子进程（isWorker）在请求前或签名阶段意外退出，先自愈（自动重启一次，再不行退回上一版归档）再透明重签。
        const runWithWorkerHeal = request => attemptSignal => runWithSignerWorkerHeal(
          sig => router.complete(request, { signal: sig, sessionTag, kind, pin, trackStream: true }),
          {
            getSigner: () => upstream?.signer,
            healBrokenWorker,
            isReady: () => startup.ready,
            notReadyError: () => Object.assign(new Error(startup.message || 'COMPANY_SIGNER_UNAVAILABLE'), { code: startup.code || 'COMPANY_SIGNER_UNAVAILABLE' }),
            signal: attemptSignal,
          }
        );
        const response = await sendImages(body, { route: [sessionTag, pin], signal, describe: describeImage,
          complete: request => completeWithRetry(runWithWorkerHeal(request), { signal,
            onRetry: r => { stats.retries++; log(`${kind} ${body.model} upstream ${r.reason}; retry ${r.attempt} in ${r.delayMs}ms`); } }),
        });
        if (response.ok) stats.ok++; else { stats.failed++; stats.lastError = `upstream HTTP ${response.status}`; }
        log(`${kind} ${body.model} -> HTTP ${response.status} via ${router.accountFor(sessionTag) || '-'} in ${Date.now() - started}ms`);
        if (!response.body) return response;
        // 此处已经拿到上游响应，型号冲突直接传给客户端，不进入首包重试或换号。
        const checked = strict && response.ok && /^text\/event-stream/i.test(response.headers.get('content-type') || '')
          ? new Response(normalizeStream(response.body, body.model, { strict, passthrough: true,
            onMismatch() { stats.lastError = 'MODEL_MISMATCH'; log('company MODEL_MISMATCH'); } }),
            { status: response.status, headers: response.headers })
          : response;
        handedOff = true; // the body now releases the slot
        const headersMs = Date.now() - started;
        return releaseOnEnd(checked, timing => {
          done();
          if (response.ok && timing?.chunks) log(`${kind} ${body.model} stream: ${timing.chunks} chunks, first +${timing.firstMs}ms, last +${timing.lastMs}ms after headers (${headersMs}ms)`);
        });
      } catch (error) {
        stats.failed++;
        const code = typeof error?.code === 'string' && SAFE_CODE.test(error.code) ? error.code : 'UPSTREAM_CALL_FAILED';
        stats.lastError = code; log(`${kind} ${body.model} -> FAILED ${code} after ${Date.now() - started}ms`);
        const pinned = pinnedMessage(error, accountAlias(opts.dataDir, error?.account));
        if (pinned) return errorResponse(error.status, pinned, code === 'COMPANY_PINNED_RATE_LIMITED' ? { 'retry-after': String(error.retryAfterSeconds || 60) } : {});
        if (code === 'COMPANY_LOGIN_NEEDED' && error.pinned) return errorResponse(401, loginNeededMessage(error) + `（本会话固定用${accountAlias(opts.dataDir, error.account)}，不会换号）`);
        if (code === 'COMPANY_NO_ACCOUNT_AVAILABLE') return errorResponse(429, '公司模型的所有账号都在限流冷却中，请稍后再试', { 'retry-after': String(error.retryAfterSeconds || 60) });
        if (code === 'COMPANY_LOGIN_NEEDED') return errorResponse(401, loginNeededMessage(error));
        if (code === 'COMPANY_ACCOUNTS_PAUSED') return errorResponse(503, '公司模型的号都被暂停了（Token 页里手动暂停或额度用完），请到 Hub「Token」页恢复一个号');
        throw error;
      } finally { if (!handedOff) done(); }
    },
  };

  // ---------- HTTP ----------
  // 会话思考档实时记忆：支持会话中途经 POST /admin/session-effort 更新，以及启动令牌中的 __eff_<档>；
  // 公司直连线路（!gateway）未带显式思考档时按 HUB-H 约定的默认 low 跑，避免 Claude Code 因未知模型名丢弃 output_config.effort 后被回退锁死在 high。
  const sessionEfforts = new Map();
  const MAX_SESSION_EFFORTS = 512;
  const setSessionEffort = (sTag, eff) => {
    sessionEfforts.delete(sTag);
    if (!eff) return;
    sessionEfforts.set(sTag, eff);
    while (sessionEfforts.size > MAX_SESSION_EFFORTS) sessionEfforts.delete(sessionEfforts.keys().next().value);
  };
  const sessionEffortNow = () => {
    const s = als.getStore();
    if (!s || s.gateway) return '';
    return sessionEfforts.get(s.sessionTag) || s.effort || '';
  };
  const common = { maxTokensCap: opts.maxTokensCap, defaultModel: modelCatalog.defaultModel(catalog.models).id,
    // 网关会话但源不在（已删、没配 key）：模型名原样放过去，到 gated.complete 再说人话，不当成公司模型名校验失败。
    resolve: name => { if (!als.getStore()?.gateway) return resolveCompanyModel(name); const g = gatewayConfigNow(); return g ? gatewayModel(g, name, strictGateway(g)) : (String(name || '').trim() || 'unknown'); } };
  const imagesFor = model => keepsImages(catalog.models, model, { gateway: !!als.getStore()?.gateway, baseURL: gatewayConfigNow()?.baseURL || '' });
  const claude = createClaudeAdapter({ ...common, companyImages: imagesFor, fallbackEffort: sessionEffortNow, onStreamFailure: line => log(`[claude] stream failed ${line}`) }), codex = createCodexAdapter({ ...common, companyImages: true,
    keepImages: imagesFor, fallbackEffort: sessionEffortNow, onStreamFailure: line => log(`[codex] stream failed ${line}`), onModelAlias: ({ requested, upstream }) => log(`[codex] upstream-model-alias requested=${requested} upstream=${upstream}`) }), dsh = createDshAdapter({ ...common, keepTemplateKwargs: () => !!gatewayConfigNow(), companyImages: imagesFor,
    keepImages: () => VISION_TAG.test(als.getStore()?.sessionTag || '') && imagesFor(), fallbackEffort: sessionEffortNow });
  // Claude 会话 + 网关目录声明支持 anthropic 的模型：请求体只改模型名和输出上限，原样直通网关 /v1/messages，回包也原样交回。
  const claudeRoute = adapter => ({
    convertRequest(body) {
      const gatewayConfig = gatewayConfigNow();
      if (!gatewayConfig) {
        const converted = adapter.convertRequest(body);
        if (isClaudeBackgroundRequest(body, { sessionTag: als.getStore()?.sessionTag || '' }) && ('thinking' in converted || 'reasoning_effort' in converted)) {
          delete converted.thinking;
          delete converted.reasoning_effort;
          log(`claude background request ${converted.model} -> company no-thinking`);
        }
        return converted;
      }
      // 后台轻任务改用源配的快模型（R2）：在转换之前改，后面的直通与思考判断都按快模型算。
      const fast = fastRoute(gatewayConfig, body, { kind: 'claude', sessionTag: als.getStore()?.sessionTag || '' });
      if (fast) { log(`claude background request ${body.model} -> fast model ${fast}`); body = { ...body, model: fast }; }
      const model = gatewayModel(gatewayConfig, body.model, strictGateway(gatewayConfig));
      // 直通的三种情况：目录声明了（老规则）；或自动直通开着、这个模型没被认定「不支持」（第一次试，或之前试过可以）。
      // 用户在能力表对这个模型点了「改回转 chat」（chatOnly）一律转 chat。
      const nativeOnly = gatewayConfig.protocol === 'anthropic';
      const chatOnly = !nativeOnly && (gatewayConfig.chatOnly || []).includes(model);
      const declared = nativeOnly || gatewayConfig.nativeMessages.includes(model);
      // 自动直通只接「和 chat 路径发出去的东西一样」的请求（12-16 审查）：
      //   - 带工具的正式请求：后台小请求（不带工具：起标题、判断话题、压缩）chat 路径会关思考、按原上限发，直通没有对等写法，照旧转 chat；
      //   - 这个模型没被用户「关闭思考」（关思考在直通上只有 GLM 实测过的小预算写法，没声明的模型不套）；
      //   - 带图时不额外探测原生接口。
      const autoFits = Array.isArray(body.tools) && body.tools.length > 0 && (als.getStore()?.sessionTag || '') !== 'meeting-caption'
        && !gatewayConfig.noThinking.includes(model) && !hasMedia(body);
      const auto = !declared && autoFits && gatewayConfig.nativeAuto !== false && nativeProbe.shouldTry(nativeKeyNow(model));
      if (chatOnly || (!declared && !auto)) return adapter.convertRequest(body);
      if (!imagesFor(model)) body = stripExternalMedia(body);
      const original = body; // 回落转 chat 时用（已按快模型改过模型名）
      const out = { ...body, model, stream: true };
      if (!Number.isSafeInteger(out.max_tokens) || out.max_tokens <= 0 || out.max_tokens > opts.maxTokensCap) out.max_tokens = opts.maxTokensCap;
      if (auto) {
        // 自动直通不套下面 GLM 的小预算写法：上限、思考照调用方原样发，只守协议（思考预算要小于输出上限）。
        if (out.thinking && out.thinking.type === 'enabled' && !(Number(out.thinking.budget_tokens) < out.max_tokens)) {
          if (out.max_tokens > 1024) out.thinking = { ...out.thinking, budget_tokens: Math.max(1024, Math.floor(out.max_tokens / 2)) }; else delete out.thinking;
        }
      } else {
      // 用户在能力表对这个模型「关闭思考」：直通也照办；思考预算要小于输出上限（截过上限后可能不再成立，网关会拒收）。
      // 关思考用「小预算」写法：11-27 黄区实测 glm-5.3-flash 的 /v1/messages 对 disabled、不传、chat_template_kwargs 都照样思考（12/12），
      // 只有 enabled + budget_tokens 1024 不出思考（3/3，首答快约一半）；网关以后改语义也只是少量思考，不会报错。
      // 协议要求思考预算 ≥1024 且小于输出上限：上限不超过 1024 的小请求（后台起标题等）不带思考参数。
      // 2026-12-07：上限不超过 1024 的后台小请求（不带工具，或这个模型被关了思考）只删思考参数时，GLM 的 /v1/messages 照样长思考，
      // 起个标题要等几十秒；改成把上限抬到 2048、带 1024 的小预算（上面实测这样不出思考）。
      if (out.max_tokens <= 1024 && opts.maxTokensCap >= 2048 && (!(Array.isArray(body.tools) && body.tools.length) || gatewayConfig.noThinking.includes(model))) {
        out.max_tokens = 2048; out.thinking = { type: 'enabled', budget_tokens: 1024 };
      } else if (out.max_tokens <= 1024) delete out.thinking;
      else if (gatewayConfig.noThinking.includes(model)) out.thinking = { type: 'enabled', budget_tokens: 1024 };
      else if (out.thinking && Number(out.thinking.budget_tokens) >= out.max_tokens) out.thinking = { ...out.thinking, budget_tokens: Math.max(1024, Math.floor(out.max_tokens / 2)) };
      }
      Object.defineProperty(out, KIND, { value: 'claude', enumerable: false });
      Object.defineProperty(out, NATIVE_MESSAGES, { value: true, enumerable: false });
      if (auto) {
        // 自动直通：网关不认时由 gated.complete 转 chat 重发（toChat），重发用的 chat 请求体记在 FELL_BACK，回包按它转换。
        Object.defineProperty(out, NATIVE_AUTO, { value: true, enumerable: false });
        Object.defineProperty(out, TO_CHAT, { value: () => adapter.convertRequest(original), enumerable: false });
        Object.defineProperty(out, FELL_BACK, { value: null, enumerable: false, writable: true });
        Object.defineProperty(out, CHAT_DONE, { value: null, enumerable: false, writable: true });
      }
      return out;
    },
    async convertResponse(response, options) {
      const up = options?.upstreamRequest;
      if (up?.[FELL_BACK]) {
        const out = await adapter.convertResponse(response, { ...options, upstreamRequest: up[FELL_BACK] });
        return up[CHAT_DONE] ? onAnthropicCompleted(out, up[CHAT_DONE]) : out;
      }
      return up?.[NATIVE_MESSAGES] ? response : adapter.convertResponse(response, options);
    },
  });
  let claudeGateway = null; // 等 logged 定义后赋值（流式、非流式两个入口共用）
  const logged = (name, adapter) => ({ ...adapter, convertRequest(body) {
    try { return adapter.convertRequest(body); }
    catch (error) { const msg = String(error?.message || 'conversion failed').slice(0, 160); log(`${name} request rejected before upstream: ${msg}`); stats.failed++; stats.lastError = `${name}: ${msg}`; throw error; }
  } });
  claudeGateway = claudeRoute(logged('claude', claude));
  const proxy = createProxy({ provider: gated, accessKey: key, timeoutMs: opts.timeoutMs, maxBodyBytes: 64 * 1024 * 1024,
    onEvent: e => { if (e.type !== 'request_finished') log(`proxy event ${e.type}${e.stream ? ' ' + e.stream : ''}`); else if (e.detail) log(`upstream HTTP ${e.status} reason: ${e.detail}`); },
    protocolAdapters: { '/v1/messages': claudeGateway, '/v1/responses': logged('codex', codex), '/v1/chat/completions': logged('dsh', dsh) },
    // DSH 走公司模型：出字前的失败反代已经重试过，交回时用 DSH 不会再重试的状态码（transport.mjs clientStatus）。
    // 网关会话不动：网关有自己的首包等待和重试，DSH 网关路线的客户端重试是 0 次。
    noClientRetry: pathname => pathname === '/v1/chat/completions' && !als.getStore()?.gateway });
  const keyBytes = Buffer.from(key);
  // Returns { sessionTag, pin } for a valid "<key>[.<tag>]" credential, otherwise null.
  const credential = req => {
    const a = typeof req.headers.authorization === 'string' ? req.headers.authorization.replace(/^Bearer\s+/i, '') : '';
    const raw = a || (typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : '');
    const dot = raw.indexOf('.');
    const head = Buffer.from(dot < 0 ? raw : raw.slice(0, dot));
    if (head.length !== keyBytes.length || !timingSafeEqual(head, keyBytes)) return null;
    return dot < 0 ? { sessionTag: 'default', pin: '' } : parseTag(raw.slice(dot + 1));
  };
  const readJson = async req => { const c = []; let n = 0; for await (const x of req) { n += x.length; if (n > 64 * 1024 * 1024) throw new Error('too large'); c.push(x); } return JSON.parse(Buffer.concat(c).toString('utf8')); };
  const json = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
  const status = () => ({ ok: true, ready: startup.ready, code: startup.code, message: startup.message, missing: startup.missing, diagnostics: startup.diagnostics || null,
    zone: startup.zone, firstInit: startup.firstInit, fallback: startup.firstInit?.fallback?.active ? startup.firstInit.fallback : null,
    version: VERSION, mock: opts.mock, pid: process.pid, workerPid: upstream?.signer?.workerPid || null, port: opts.port, models: catalog.models.map(m => m.id),
    modelCatalog: { source: catalog.source, refreshedAt: catalog.refreshedAt, lastError: catalog.lastError,
      initializing: !!catalog.running && !catalog.refreshedAt, models: catalog.models.map(m => ({ id: m.id, label: m.label })) }, systemCa, stats, router: router.snapshot(),
    gateway: (() => {
      const def = gateways.get(DEFAULT_GATEWAY_ID)?.config;
      const sources = Object.fromEntries([...gateways].map(([id, { config }]) => [id, { models: config.models, defaultModel: config.defaultModel, fastModel: config.fastModel || '' }]));
      return gateways.size ? { configured: true, models: def?.models || [], defaultModel: def?.defaultModel || '', sources, waiting: waitingByTag() } : { configured: false, sources: {}, waiting: {} };
    })(),
    ...(mock ? { mockUpstream: mock.stats } : {}) });
  let stop; const stopped = new Promise(r => { stop = r; });
  const inner = proxy.server.listeners('request')[0];
  proxy.server.removeAllListeners('request');
  proxy.server.on('request', async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    try {
      if ((req.method === 'GET' || req.method === 'HEAD') && (path === '/health' || path === '/')) {
        return json(res, 200, { ok: true, ready: startup.ready, version: VERSION, pid: process.pid });
      }
      const tag = credential(req);
      if (tag === null) return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'A valid local proxy key is required' } });
      // The shared transport checks the plain key; the tag travels in async context.
      req.headers.authorization = `Bearer ${key}`; delete req.headers['x-api-key'];
      if (req.method === 'GET' && path === '/admin/status') return json(res, 200, status());
      if (req.method === 'POST' && path === '/admin/session-effort') {
        const b = await readJson(req);
        const sTag = String(b?.sessionTag || '').trim();
        if (!TAG.test(sTag)) return json(res, 400, { ok: false, error: 'Invalid sessionTag' });
        const rawEff = String(b?.effort || '').trim().toLowerCase();
        const eff = rawEff === 'low' || rawEff === 'medium' ? rawEff : (['high', 'xhigh', 'max', 'ultracode'].includes(rawEff) ? 'high' : '');
        setSessionEffort(sTag, eff);
        return json(res, 200, { ok: true, sessionTag: sTag, effort: eff || null });
      }
      if (req.method === 'POST' && path === '/admin/gateway') {
        const b = await readJson(req);
        // 兼容原单源载荷（顶层 baseURL / apiKey = 默认源）；多源载荷 sources: [{ id, … }] 一次性整组更新。
        if (Array.isArray(b?.sources)) {
          const entries = b.sources.filter(x => x && /^[a-z0-9_]{1,24}$/.test(String(x.id || ''))).map(x => [x.id, gatewayFromSource(x, gatewayTimeoutEnv)]).filter(([, c]) => c);
          if (!entries.some(([id]) => id === DEFAULT_GATEWAY_ID)) configureGateway(b?.baseURL ? gatewayFromSource(b, gatewayTimeoutEnv) : null, 'updated by Hub');
          configureSources(entries, 'updated by Hub');
        } else {
          configureGateway(b?.baseURL ? gatewayFromSource(b, gatewayTimeoutEnv) : null, 'updated by Hub');
          if (!b?.baseURL) configureSources([], 'updated by Hub');
        }
        // 能力表「再试原生 / 恢复原生」：清掉默认源这些模型「不支持直通」的记忆（native-probe.mjs），下一条请求就再试直通。
        if (Array.isArray(b?.forgetNative)) {
          const base = gateways.get(DEFAULT_GATEWAY_ID)?.config?.baseURL;
          for (const m of b.forgetNative.slice(0, 50)) if (typeof m === 'string' && m) nativeProbe.forget(nativeProbeKey(DEFAULT_GATEWAY_ID, base, m));
        }
        return json(res, 200, { ok: true, gateway: status().gateway });
      }
      if (req.method === 'POST' && path === '/admin/personal-models') {
        // 只查本人，本次查询失败时绝不拿号池、内置或上次缓存的模型冒充。
        if (opts.mock || !startup.ready || !upstream?.profile?.identityUrl) return json(res, 200, { ok: false, code: 'not_ready' });
        try {
          const confirmPersonalLogin = router.beginPersonalCatalogCheck();
          const models = await fetchAccountCatalog({ id: PERSONAL, kind: 'personal' }, true);
          if (!models.length) return json(res, 200, { ok: false, code: 'empty' });
          const at = Date.now();
          const next = { schema: 1, at, accounts: { ...(catalog.cache?.accounts || {}), personal: { at, models, includeRoutes: true } } };
          try { modelCatalog.writeCache(opts.dataDir, next); }
          catch { return json(res, 200, { ok: false, code: 'storage' }); }
          catalog.cache = next; applyCatalog();
          confirmPersonalLogin();
          return json(res, 200, { ok: true, models: models.map(m => m.id) });
        } catch (error) {
          const reason = String(error?.code || '');
          const code = /401|TOKEN|CREDENTIAL|PERSONAL_AUTH|UNVERIFIED/.test(reason) ? 'login'
            : /403/.test(reason) ? 'forbidden' : 'failed';
          return json(res, 200, { ok: false, code });
        }
      }
      if (req.method === 'POST' && path === '/admin/refresh-models') {
        if (!opts.mock && !startup.ready) return json(res, 409, { ok: false, error: '公司模型还没准备好，稍后再刷新', modelCatalog: status().modelCatalog });
        if (!opts.mock && !upstream?.profile?.identityUrl) return json(res, 200, { ok: false, error: '公司上游信息不全，取不到模型目录', modelCatalog: status().modelCatalog });
        catalog.lastOk = null;
        const changed = await refreshCatalog('manual');
        // 一个号都没取到（登录过期、断网等）：报没刷新成功，不拿旧缓存冒充（独立审查 2026-11-20）。合成上游不连 CodeAgent，按成功算。
        if (!opts.mock && catalog.lastOk === 0) return json(res, 200, { ok: false, error: `一个号都没取到模型目录（${catalog.lastError || '原因不明'}）`, modelCatalog: status().modelCatalog });
        if (!opts.mock && catalog.lastOk === null) return json(res, 200, { ok: false, error: catalog.lastError || '这次没取成', modelCatalog: status().modelCatalog });
        return json(res, 200, { ok: true, changed, modelCatalog: status().modelCatalog });
      }
      if (req.method === 'POST' && path === '/admin/retry-upstream') return json(res, 200, retryUpstream());
      if (req.method === 'POST' && path === '/admin/shutdown') { json(res, 200, { ok: true, stopping: true }); log('shutdown requested'); setTimeout(() => stop('shutdown'), 50); return; }
      if (req.method === 'POST' && path === '/v1/messages/count_tokens') {
        const body = await readJson(req);
        return json(res, 200, { input_tokens: Math.ceil(JSON.stringify({ s: body.system, m: body.messages, t: body.tools }).length / 3) });
      }
      tag.path = path; // 目录外看图模型只在 /v1/chat/completions 放行（resolveCompanyModel）
      return await als.run(tag, async () => {
        if (req.method === 'POST' && path === '/v1/messages' && String(req.headers['content-type'] || '').startsWith('application/json')) {
          // Non-streaming Claude calls: the shared transport is stream-only, so stream upstream and collect here.
          const body = await readJson(req);
          if (body.stream === true) {
            const replay = Readable.from([Buffer.from(JSON.stringify(body))]);
            Object.assign(replay, { headers: req.headers, method: req.method, url: req.url, httpVersion: req.httpVersion, complete: true, socket: req.socket });
            req.once('aborted', () => replay.emit('aborted'));
            return inner(replay, res);
          }
          const deadline = idleDeadline({ timeoutMs: opts.timeoutMs }); res.once('close', () => { if (!res.writableEnded) deadline.abort(); });
          try {
            body.stream = true;
            const original = { ...body };
            const converted = claudeGateway.convertRequest(body);
            const result = await completeNonStreamingMessage({ complete: (b, o) => gated.complete(b, o), adapter: claudeGateway, converted, original, deadline });
            if (result.passthrough) {
              const up = result.passthrough, raw = Buffer.from(await up.arrayBuffer()), text = raw.subarray(0, 4096).toString('utf8');
              // 非流式（如 /compact 的部分版本）同样把「上下文超上限」改成 Claude Code 认得的 400 prompt is too long（Issue #44）。
              if (isContextOverflow(up.status, text)) { res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'x-company-proxy-status': String(up.status) }); res.end(promptTooLongBody(up.status, text)); return; }
              res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json' }); res.end(raw); return;
            }
            return json(res, 200, result.message);
          } catch (error) {
            if (!res.headersSent) {
              const code = error?.code === 'unsupported_protocol' && error.status >= 400 && error.status < 500 ? error.status : 502;
              return json(res, code, { type: 'error', error: { type: code === 502 ? 'api_error' : 'invalid_request_error', message: code === 502 ? 'The request did not complete' : String(error.message).slice(0, 300) } });
            }
            res.destroy(); return;
          } finally { deadline.clear(); }
        }
        return inner(req, res);
      });
    } catch {
      if (!res.headersSent) json(res, 400, { error: { type: 'invalid_request_error', message: 'Malformed request' } }); else res.destroy();
    }
  });
  const binding = await listenWithPortFallback(proxy.server, { ports: [opts.port] });
  const address = { port: binding.port };
  if (binding.fallback) log(binding.message);
  opts.port = address.port;
  const statePath = join(workDir, 'proxy-state.json');
  writeState = () => writeFile(statePath, JSON.stringify({ version: VERSION, pid: process.pid, port: address.port, mock: opts.mock, ready: startup.ready, started: stats.started }, null, 2), 'utf8');
  await writeState();
  log(`listening on http://127.0.0.1:${address.port} (ready=${startup.ready}; max ${opts.maxConcurrent} concurrent)`);
  process.once('SIGINT', () => stop('SIGINT')); process.once('SIGTERM', () => stop('SIGTERM'));
  const forgetTimer = setInterval(() => router.forget(), 10 * 60_000); forgetTimer.unref();
  const fallbackReprobeTimer = opts.mock ? null : setInterval(() => {
    if (startup.ready && startup.firstInit?.fallback?.active) void reprobeFromFallback('timer');
  }, fallbackReprobeMs);
  fallbackReprobeTimer?.unref?.();
  if (opts.parentPid > 0) {
    const watch = setInterval(() => { try { process.kill(opts.parentPid, 0); } catch (e) { if (e?.code === 'ESRCH') stop('parent exited'); } }, 3000);
    watch.unref();
  }
  const reason = await stopped;
  isStopping = true;
  clearInterval(forgetTimer);
  if (fallbackReprobeTimer) clearInterval(fallbackReprobeTimer);
  try { proxy.server.closeAllConnections(); await Promise.race([proxy.close(), new Promise(r => setTimeout(r, 2000))]); } catch { /* closing */ }
  await mock?.close();
  for (const w of retiringWorkers) { try { w.cleanup?.(); } catch { /* closing */ } }
  retiringWorkers.clear();
  try { if (opts.mock || upstream?.signer?.isWorker) upstream?.signer?.cleanup?.(); } catch { /* closing */ }
  try { const state = JSON.parse(await readFile(statePath, 'utf8')); if (state.pid === process.pid) await rm(statePath, { force: true }); } catch { /* already gone */ }
  log(`stopped (${reason})`);
  return { ok: true, stats };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(() => process.exit(0), error => {
    process.stderr.write('company model proxy failed: ' + String(error?.message || error).slice(0, 200) + '\n');
    process.exit(1);
  });
}
