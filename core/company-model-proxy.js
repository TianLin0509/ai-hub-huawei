'use strict';

// 公司模型（经本机反代，用 CodeAgent 账号）：Hub 这一侧的配置与会话环境。
// 反代进程本体在 core/company-proxy/server.mjs，由 main/company-proxy-service.js 起停。
//
// 每个会话拿到的 Key 是「反代主 Key + . + 会话标识」，反代按会话标识把这个会话固定在同一个账号上
// （号池调度见 core/company-proxy/account-router.mjs）。端口与主 Key 存在数据目录，
// Hub 重启后恢复的会话也能同步拿到，不用等反代起好才算环境。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// 公司模型清单跟 CodeAgent 自己的模型目录走（2026-11-20）：反代按账号拉目录、存到 <数据目录>/company-model-proxy/model-catalog.json，
// 这里现读那份文件（读不到用内置的 GLM-5.2-WX、DeepSeek V4.1 Flash）。MODELS / MODEL_IDS / DEFAULT_MODEL 是现取的 getter，
// 启动中心、设置页、会话切模型、Codex 目录、DSH 模型表都读这同一份，CodeAgent 里新出的模型不用发版就能选。
const modelCatalog = require('./company-proxy/model-catalog.cjs');
const hubDataDir = () => { try { return require('./data-dir').getHubDataDir(); } catch { return ''; } };
function companyModels(dataDir = hubDataDir(), shared = require('./lan-pool').clientCatalog(dataDir)) {
  const local = dataDir ? modelCatalog.modelsFor(dataDir) : modelCatalog.unionModels(null);
  // Only reuse capability metadata for an exact ID. Never write host entries into
  // the local account cache. Disconnecting restores the local catalog immediately.
  const byId = shared?.length ? new Map(local.map(m => [m.id, m])) : null;
  const list = byId ? shared.map(id => byId.get(id) || { id, ...modelCatalog.capabilities(id) }) : local;
  return list.map(m => Object.freeze({ id: m.id, label: m.label || m.id, contextWindow: m.contextWindow > 0 ? m.contextWindow : null,
    ...(m.routeOnly ? { routeOnly: true } : {}),
    ...(m.input ? { input: m.input } : {}), ...(m.output ? { output: m.output } : {}), thinking: !!m.thinking,
    textOnly: typeof m.textOnly === 'boolean' ? m.textOnly : null }));
}
const companyModelIds = dataDir => companyModels(dataDir).map(m => m.id);
const companyDefaultModel = dataDir => modelCatalog.defaultModel(companyModels(dataDir)).id;
const DEFAULT_PORT = 18765;
const KEY_ENV = 'AI_HUB_COMPANY_MODEL_KEY';
const PROVIDER_ID = 'company-proxy';
const LABEL = '公司模型（经本机反代，用 CodeAgent 账号）';
const GATEWAY_LABEL = 'API 网关（经本机反代）';
const GATEWAY_SUFFIX = '__gw';
const gatewayConfig = () => require('./api-gateway');
// 多个命名 API 源（R2）：会话属于哪个源。'default' 或空 = 原来唯一的网关（gateway.json）；其他源 id 只含 [a-z0-9_]。
const GATEWAY_ID = /^[a-z0-9_]{1,24}$/;
const gatewayIdOf = id => (GATEWAY_ID.test(String(id || '')) ? String(id) : 'default');
const gwScope = (dataDir, gatewayId) => gatewayConfig().scope(dataDir, gatewayIdOf(gatewayId));
// Codex 在 Windows 上的沙箱，必须和下面的 sandbox_mode = "danger-full-access" 成对使用。
// 公司电脑实测（Q-1106-04 r7，2026-11-06）：默认的 mxc 沙箱会让 apply_patch / exec_command 实际执行失败；
// unelevated + workspace-write 不可用（Codex 报 unelevated restricted-token sandbox cannot enforce split
// writable root sets）；unelevated + danger-full-access 可用，即 Hub 现有 Codex 会话的同一组配置。
// 要改只改这一处（或用环境变量 AI_HUB_COMPANY_CODEX_SANDBOX 临时覆盖）。
const CODEX_WINDOWS_SANDBOX_DEFAULT = 'unelevated';
function codexWindowsSandbox(env = process.env) {
  const value = String(env.AI_HUB_COMPANY_CODEX_SANDBOX || '').trim();
  return /^[a-z][a-z0-9_-]{0,31}$/.test(value) ? value : CODEX_WINDOWS_SANDBOX_DEFAULT;
}

function proxyDir(dataDir) { return path.join(dataDir, 'company-model-proxy'); }
function endpointFile(dataDir) { return path.join(proxyDir(dataDir), 'endpoint.json'); }

// 本进程自己起的反代实际在听的端口（反馈 38a58107，2026-11-19）：同一数据目录开着两个 Hub 时，endpoint.json 只有一份，
// 后开的那个因默认端口被占换了新端口并写进文件，关掉后先开的 Hub 再新建会话就读到已关的端口，报 ECONNREFUSED。
// 本进程的反代在跑时一律用它自己的端口和 Key（成对存：两个 Hub 同时首次启动时，文件里的 Key 可能是另一个生成的，
// Codex 复核 P2）；没在跑（已停、启动中）才读文件。
const liveEndpoints = new Map();
const liveKey = dataDir => path.resolve(String(dataDir || '')).toLowerCase();
const validKey = key => /^[A-Za-z0-9]{32,128}$/.test(String(key || ''));
function noteLiveEndpoint(dataDir, endpoint) {
  const port = endpoint && endpoint.port, key = endpoint && endpoint.key;
  if (Number.isSafeInteger(port) && port > 0 && port <= 65535 && validKey(key)) liveEndpoints.set(liveKey(dataDir), { port, key });
  else liveEndpoints.delete(liveKey(dataDir));
}
function readEndpoint(dataDir) {
  const live = liveEndpoints.get(liveKey(dataDir));
  let value = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(endpointFile(dataDir), 'utf8'));
    if (validKey(parsed.key) && Number.isSafeInteger(parsed.port) && parsed.port >= 0 && parsed.port <= 65535) value = parsed;
  } catch { /* first use */ }
  return live ? { ...(value || {}), port: live.port, key: live.key } : value;
}
function writeEndpoint(dataDir, value) {
  fs.mkdirSync(proxyDir(dataDir), { recursive: true });
  const file = endpointFile(dataDir), tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  return value;
}
// 主 Key 只在本机：反代只听 127.0.0.1，Key 防的是本机其他程序冒用。
function ensureEndpoint(dataDir, { preferredPort = DEFAULT_PORT } = {}) {
  const current = readEndpoint(dataDir);
  if (current) return current;
  return writeEndpoint(dataDir, { port: preferredPort, key: crypto.randomBytes(24).toString('hex') });
}
function setEndpointPort(dataDir, port) {
  const current = ensureEndpoint(dataDir);
  if (current.port === port) return current;
  return writeEndpoint(dataDir, { ...current, port });
}
function rotateEndpointKey(dataDir, { preferredPort = DEFAULT_PORT } = {}) {
  const current = readEndpoint(dataDir);
  const port = current?.port || preferredPort;
  liveEndpoints.delete(liveKey(dataDir));
  return writeEndpoint(dataDir, { port, key: crypto.randomBytes(24).toString('hex') });
}

function sessionTag(sessionId) {
  const tag = String(sessionId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return tag || 'default';
}
// 启动中心给公司模型会话选的号（2026-11-07 用户：和 CodeAgent 一致）：'personal' 个人账号、号池账号 id；
// 其他值（'auto'、空、格式不对）都是自动分配。
const PIN_ID = /^(?:[a-z0-9]{6,16}|personal)$/;
function normalizePin(account) { const value = String(account || '').trim(); return PIN_ID.test(value) ? value : ''; }
function normalizeCompanyEffort(effort) {
  const value = String(effort || '').trim().toLowerCase();
  if (value === 'low' || value === 'medium') return value;
  if (value === 'high' || value === 'xhigh' || value === 'max' || value === 'ultracode') return 'high';
  return '';
}
// 固定了号的会话，Key 的会话标识后面带「__pin_<号>」，反代只用这个号（core/company-proxy/server.mjs parseTag）；
// 粘号和卡片上的号仍按不带后缀的会话标识记。走团队共享主机时号由主机分配，不带后缀。
// 本机反代会话可另带「__eff_<low|medium|high>」传递思考档：Claude Code 对非官方模型名不发 output_config.effort，反代据此拿到会话选定的思考档。
// API 网关会话（部门 API key，2026-11-19）：会话标识后面带「__gw」，反代把它转给网关、不经 CodeAgent 账号，也不固定号。
// 多源（R2）：默认源仍是「__gw」（老会话不变），其他源是「__gw_<源 id>」，反代按它挑对应的源。
function sessionKey(endpoint, sessionId, account = '', { gateway = false, gatewayId = '', effort = '' } = {}) {
  if (gateway) {
    const id = gatewayIdOf(gatewayId);
    return `${endpoint.key}.${sessionTag(sessionId)}${GATEWAY_SUFFIX}${id === 'default' ? '' : '_' + id}`;
  }
  const pin = endpoint.origin ? '' : normalizePin(account);
  const eff = endpoint.origin ? '' : normalizeCompanyEffort(effort);
  return `${endpoint.key}.${sessionTag(sessionId)}${eff ? '__eff_' + eff : ''}${pin ? '__pin_' + pin : ''}`;
}
// 会话中途切换思考档时通知本机反代即时更新，无需重启 CLI 进程；
// - 远端共享主机不支持中途推送，返回 ok:false, reason:'shared-host'；
// - 本机反代尚未启动（如懒加载会话发首条消息前）返回 ok:true, deferred:true，由元数据落盘并在反代启动时 replayActiveSessionEfforts 补推；
// - 本机反代已登记在跑（liveEndpoints 或 proxy-state.json 存在）但请求失败时返回 ok:false，阻止界面假成功。
async function syncSessionEffort(dataDir, sessionId, effort, { fetchImpl = globalThis.fetch } = {}) {
  try {
    if (dataDir && require('./lan-pool').read(dataDir).client?.enabled) {
      return { ok: false, skipped: true, reason: 'shared-host' };
    }
  } catch { /* ignore lan-pool read errors */ }
  const live = dataDir ? liveEndpoints.get(liveKey(dataDir)) : null;
  let statePort = 0;
  if (!live && dataDir) {
    try {
      const st = JSON.parse(fs.readFileSync(path.join(proxyDir(dataDir), 'proxy-state.json'), 'utf8'));
      if (Number.isSafeInteger(st?.port) && st.port > 0) statePort = st.port;
    } catch { /* proxy not running */ }
  }
  if (!live && !statePort) {
    return { ok: true, deferred: true, reason: 'not-running' };
  }
  const endpoint = readEndpoint(dataDir);
  const port = live?.port || statePort || endpoint?.port || 0;
  const key = live?.key || endpoint?.key || '';
  if (!port || !key || typeof fetchImpl !== 'function') {
    return { ok: false, reason: 'endpoint-missing' };
  }
  const normalized = normalizeCompanyEffort(effort);
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/admin/session-effort`, {
      method: 'POST',
      signal: AbortSignal.timeout(3000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ sessionTag: sessionTag(sessionId), effort: normalized }),
    });
    if (!res.ok) return { ok: false, status: res.status, reason: 'http-error' };
    return await res.json();
  } catch (err) {
    return { ok: false, error: err?.message || 'sync failed', reason: 'network-error' };
  }
}
function origin(endpoint) { return endpoint.origin || `http://127.0.0.1:${endpoint.port}`; }
function requireEndpoint(dataDir, { gateway = false } = {}) {
  // 网关会话只走本机反代（团队共享主机没有这个人的 key）。
  const shared = gateway ? null : require('./lan-pool').read(dataDir).client;
  if (shared?.enabled) return { origin: require('./lan-pool').address(shared.address), key: shared.key };
  const endpoint = readEndpoint(dataDir);
  if (!endpoint || !endpoint.port) throw new Error('公司模型反代还没准备好，请稍等几秒再新建会话');
  return endpoint;
}

// 认名字用的清单：本机目录带菜单名，家族和版本有时只写在菜单名里；共享主机只有型号 ID。
function namedModels(dataDir, shared = require('./lan-pool').clientCatalog(dataDir)) {
  return shared?.length ? companyModels(dataDir, shared) : (dataDir ? modelCatalog.modelsFor(dataDir) : modelCatalog.unionModels(null));
}
// 名字 → 公司模型（规则同反代，model-catalog.cjs resolveModel）：以前带 glm 的一律落到 GLM-5.2-WX，要 5.3 也给 5.2；
// 现在目录里有就用它，要的版本没有就报错说明可选项。会抛错，只给用户当场点名的入口用；启动会话用下面的 chooseLaunchModel / launchModel。
function normalizeModel(model, dataDir = hubDataDir()) {
  const value = String(model || '').trim();
  const shared = require('./lan-pool').clientCatalog(dataDir);
  const models = namedModels(dataDir, shared);
  if (!value) return modelCatalog.defaultModel(models).id;
  // 首次安装、目录还没拉到（或共享主机还没回清单）：不判断下架，型号原样往下传，由上游核对。
  if (!(shared ? shared.length : modelCatalog.hasCatalog(dataDir)) && !modelCatalog.isFrameworkName(value) && LAUNCH_NAME.test(value)) {
    const known = models.find(m => [m.id, m.menuId, m.label].some(x => x && String(x).toLowerCase() === value.toLowerCase()));
    return known ? known.id : value;
  }
  if (/^deepseek[-.a-z0-9_]+-\d{4,8}$/i.test(value)) {
    if (shared && !shared.some(id => id.toLowerCase() === value.toLowerCase())) {
      throw Object.assign(new Error('共享主机的模型列表中没有 ' + value + '，请刷新共享状态后重新选择模型'), { code: 'SHARED_MODEL_UNAVAILABLE' });
    }
  }
  const hit = modelCatalog.resolveModel(value, models, '', { strict: require('./coding-model-policy').enabled() });
  if (hit.how === 'default') throw Object.assign(new Error(`公司模型只支持 ${models.map(m => m.id).join('、')}`), { code: 'MODEL_NAME_UNKNOWN', notSent: true });
  return hit.id;
}
const LAUNCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/()+@-]{0,127}$/;

// 会话启动时用哪个型号。永远给得出一个可用的，不因为型号下架抛错（2026-12-30：418–421 改成抛错后，
// 恢复、重启、终端里重拉这些没有用户在场的路径接不住，会话打不开，甚至整个软件退出）。
// 返回 { id, retired }：retired 是被换掉的原型号，没换就是空串；调用方据此在会话里提示一行。
function chooseLaunchModel(model, { gateway = false, dataDir = '', gatewayId = '', recorded = false } = {}) {
  if (gateway) return gatewayConfig().chooseModel(gwScope(dataDir, gatewayId), model, { recorded });
  const dir = dataDir || undefined, value = String(model || '').trim();
  try { return { id: normalizeModel(value, dir), retired: '' }; }
  catch (error) {
    if (!['MODEL_NOT_IN_CATALOG', 'SHARED_MODEL_UNAVAILABLE', 'MODEL_NAME_UNKNOWN'].includes(error.code)) throw error;
    const isPlaceholder = /^(?:default|auto|inherit)$/i.test(value);
    const ignoreNotice = isPlaceholder || (!recorded && modelCatalog.isFrameworkName(value));
    return { id: modelCatalog.closestModel(value, namedModels(dir ?? hubDataDir())), retired: ignoreNotice ? '' : value };
  }
}
// strict 只给用户当场点名型号的入口（点名新建、当场切换、小队招募、独立复核）：没有就抛错，由那个入口接住并提示可选型号。
function launchModel(model, { strict = false, ...route } = {}) {
  if (!strict) return chooseLaunchModel(model, route).id;
  if (route.gateway) return gatewayConfig().resolveModel(gwScope(route.dataDir, route.gatewayId), model, { strict: true });
  try { return normalizeModel(model, route.dataDir || undefined); }
  catch (error) {
    if (error.code !== 'MODEL_NAME_UNKNOWN') throw error;
    // strict 是用户当场显式点名：只有纯默认占位词才落默认，点名不存在的 GPT / Claude / 内部型号一律明确报错列可选项。
    if (/^(?:default|auto|inherit)$/i.test(String(model || '').trim())) return companyDefaultModel(route.dataDir || undefined);
    return modelCatalog.unavailable(String(model).trim(), companyModelIds(route.dataDir || undefined));
  }
}
// 网关模型表含手填测通的模型（R45-3 审查 P1-1）：DSH / Codex 走网关选手填模型时，模型定义里要有它，会话内也能切到它。
function gatewayModelIds(dataDir, gatewayId = '') {
  const scope = gwScope(dataDir, gatewayId);
  const all = gatewayConfig().allModels(scope);
  return all.length ? all : [gatewayConfig().read(scope).model];
}
// 会话内切模型、Codex / DSH 模型表里列的：这个源已勾选展示的模型（R2）；一个都没勾时退回全部。
function gatewayShownIds(dataDir, gatewayId = '') {
  const shown = gatewayConfig().shownModels(gwScope(dataDir, gatewayId));
  return shown.length ? shown : gatewayModelIds(dataDir, gatewayId);
}
// 网关模型的上下文上限：网关目录里的真实值（如 256K），取不到用保守默认 128000（core/api-gateway-catalog.js）。
function gatewayModels(dataDir, gatewayId = '') { return gatewayModelIds(dataDir, gatewayId).map(id => ({ id, input: gatewayConfig().contextOf(gwScope(dataDir, gatewayId), id) })); }

// 发往 127.0.0.1 的请求不能被系统代理或代理环境变量带走（公司电脑实测：Codex 因此一次请求都没发出去）。
function applyNoProxy(env) {
  for (const name of ['NO_PROXY', 'no_proxy']) {
    const parts = String(env[name] || '').split(',').map(s => s.trim()).filter(Boolean);
    for (const host of ['127.0.0.1', 'localhost']) if (!parts.some(p => p.toLowerCase() === host)) parts.push(host);
    env[name] = parts.join(',');
  }
  // 公司版（2026-12-09 零 407）：再合并公司内网直连表，同步写 npm_config_noproxy（core/company-network-env.js）。
  require('./company-network-env').applyCompanyNoProxy(env);
  return env;
}

function applyEndpointNoProxy(env, endpoint) {
  applyNoProxy(env);
  if (!endpoint.origin) return;
  const host = new URL(endpoint.origin).hostname;
  for (const name of ['NO_PROXY', 'no_proxy']) if (!env[name].split(',').includes(host)) env[name] += ',' + host;
}

// 自有接口（2026-12-09 P24）：只有内网 / 私网 / 本机 / 单标签主机才绕开代理直连；公网接口照用会话里的代理。
// 真机：只能经代理上外网的机器上（公司内网访问公网接口同理），把 api.deepseek.com 加进 NO_PROXY 后 Claude Code 连接被拒，去掉立刻通。
// 公司内网域名已由 applyNoProxy 合进公司直连表，这里不用再判断。
const PUBLIC_TLDS = new Set(['com', 'net', 'org', 'cn', 'ai', 'io', 'cloud', 'dev', 'app', 'co', 'xyz', 'top', 'tech', 'info', 'me', 'us', 'uk', 'de', 'jp', 'hk', 'tw', 'sg', 'kr', 'fr', 'eu', 'site', 'online', 'chat', 'so', 'cc', 'run', 'pro', 'biz']);
function privateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '::1' || !h.includes('.') && !h.includes(':')) return true;
  const m = h.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  // 域名：常见公网顶级域算公网；其余（.local / .internal / .corp / 内部自定义后缀）按内网直连。
  if (!m) return !PUBLIC_TLDS.has(h.split('.').pop());
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || a === 7 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
}
function applyOwnEndpointNoProxy(env, endpoint) {
  let host = '';
  try { host = endpoint.origin ? new URL(endpoint.origin).hostname : ''; } catch { host = ''; }
  if (privateHost(host)) applyEndpointNoProxy(env, endpoint);
  else applyNoProxy(env);
}

// Claude Code 认不出公司/网关模型名时按自己的默认窗口（约 200K）提前自动压缩，公司模型目录里的真实输入上限用不上
// （WeLink 反馈：DeepSeek V4.1 输入上限 344064，Claude 会话 200K 就压缩）。按目录的输入上限告诉它（CLAUDE_CODE_MAX_CONTEXT_TOKENS，
// Claude Code 对未知模型的提示里就是这么建议的）；取输入上限不取总窗口，理由同 dshContextOf。读不到真实值（网关目录没缓存时
// contextOf 回的是保守默认）就不设，保持 CLI 默认。
// Issue #44（2026-12-03）：网关目录写的是「总窗口」（DeepSeek V4.1 标 410K = 输入 344064 + 输出 65536），以前原样下发，
// Claude Code 要到约 37.7 万才自动压缩，34.4 万时就先被上游 413 拒收、压缩也救不回来。现在按「实际输入上限」再留 5% 余量下发：
// 同名模型在公司目录里有输入上限就用它；没有就从总窗口里扣掉输出预留（总窗口的 16%，夹在 32768～65536 之间）。
// DeepSeek V4.1 下发 326860，CLI 约在 29.4 万自动压缩，离上游上限还有约 5 万，压缩请求本身也装得下。
const CLAUDE_CONTEXT_MARGIN = 0.95;
const outputReserve = total => Math.min(65536, Math.max(32768, Math.round(total * 0.16)));
function companyInputOf(dataDir, model) {
  const id = String(model || '').toLowerCase();
  const m = id ? companyModels(dataDir).find(x => x.id.toLowerCase() === id) : null;
  return m && Number.isInteger(m.input) && m.input > 0 ? m.input : 0;
}
function claudeContextOf(dataDir, model, gateway, gatewayId = '') {
  let input = companyInputOf(dataDir, model);
  if (gateway && !input) {
    const c = gatewayConfig().contextOf(gwScope(dataDir, gatewayId), model);
    const total = c === require('./api-gateway-catalog').DEFAULT_CONTEXT ? 0 : c;
    input = total > 0 ? total - outputReserve(total) : 0;
  }
  const value = Math.floor(input * CLAUDE_CONTEXT_MARGIN);
  return Number.isInteger(value) && value >= 32000 ? value : 0;
}

function applyClaudeEnv(env, { dataDir, sessionId, model, account, gateway = false, gatewayId = '', effort = '', contextWindowOverride }) {
  const endpoint = requireEndpoint(dataDir, { gateway });
  const chosen = launchModel(model, { gateway, dataDir, gatewayId });
  for (const key of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_SESSION_ACCESS_TOKEN', 'ANTHROPIC_API_BASE_URL']) delete env[key];
  Object.assign(env, {
    ANTHROPIC_BASE_URL: origin(endpoint),
    ANTHROPIC_AUTH_TOKEN: sessionKey(endpoint, sessionId, account, { gateway, gatewayId, effort }),
    ANTHROPIC_MODEL: chosen,
    ANTHROPIC_DEFAULT_OPUS_MODEL: chosen, ANTHROPIC_DEFAULT_SONNET_MODEL: chosen, ANTHROPIC_DEFAULT_HAIKU_MODEL: chosen,
    ANTHROPIC_SMALL_FAST_MODEL: chosen, CLAUDE_CODE_SUBAGENT_MODEL: chosen,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1', API_TIMEOUT_MS: '900000',
  });
  const connection = require('./claude-connection-settings');
  const manual = connection.contextEnv(contextWindowOverride);
  if (manual) Object.assign(env, manual, { ANTHROPIC_MODEL: connection.modelForWindow(chosen, contextWindowOverride) });
  else {
    const window = claudeContextOf(dataDir, chosen, gateway, gatewayId);
    if (window) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(window); else delete env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
  }
  applyEndpointNoProxy(env, endpoint);
  return chosen;
}

const CLAUDE_COMPANY_PROMPT_LABEL = '公司模型执行适配';
const CLAUDE_COMPANY_PROMPT = [
  '## 本机反代模型执行约定 / Local Proxy Execution Guidelines',
  '- 首版先落盘、禁止连续临时脚本空转：读完目标文件并最多运行 1 次基线验证命令后，必须立即用 `Write` 或 `Edit` 将第一版完整可运行的实现直接写入目标交付文件并运行正式评测/测试；严禁在目标文件尚未落盘可运行版本前连续执行 2 次及以上 `python -c` 或临时探查命令，后续调优一律在已落盘的目标文件上增量修改并复测，确保磁盘始终保有最新有效成果。',
  '- 控制单轮思考篇幅、以实测代空想：上游流式吞吐有限，每轮内部思考请控制在 15 句以内、只决定下一步具体读写或验证动作，不要在单轮思考里展开冗长推导或穷举全部分支，用快速改码与运行测试验证数值假设。',
  '- 避免同号并发子代理争抢限流：本会话经本机反代共享上游单账号流式配额，同时启动多个并行 `Task` / `Agent` 子代理会触发上游单号并发降速。优先在主会话直接用 `Grep`、`Glob`、`Read`、`Edit`、`Write`、`Bash` 完成闭环；确需子代理隔离超长输出时请串行调用单个子代理。',
  '- Windows 命令有界非交互：运行 `Bash` 命令时保持非交互、控制单次输出体量并设置合理超时，避免进程挂起。',
].join('\n');
const CLAUDE_COMPANY_PROMPT_VERSION = crypto.createHash('sha256').update(CLAUDE_COMPANY_PROMPT, 'utf8').digest('hex').slice(0, 12);
function claudeCompanyPromptSection(session = {}) {
  if (!/^claude(?:-resume)?$/.test(String(session?.kind || ''))) return null;
  if (session?.companyRoute !== 'proxy') return null;
  // 仅针对经本机反代走 CodeAgent 账号的编程会话；API 网关（默认或命名源）及只读/计划会话不注入该段提示。
  if (session?.companyUpstream === 'gateway' || session?.companyGatewayId || session?.apiGatewayRoute) return null;
  if (session?.memberReadOnly || session?.readOnly || session?.permissionMode === 'plan'
      || session?.visitorAccess === 'read' || session?.visitorAccess === 'readonly') return null;
  return { label: CLAUDE_COMPANY_PROMPT_LABEL, text: CLAUDE_COMPANY_PROMPT, version: CLAUDE_COMPANY_PROMPT_VERSION };
}

const CODEX_INSTRUCTIONS = `You are a coding agent running in the Codex CLI on the user's Windows computer. Work inside the current workspace.
- Use the provided tools to inspect files and run commands; prefer reading code before changing it.
- Make code changes with the apply_patch tool. Keep changes focused and consistent with the existing style.
- Shell commands run in PowerShell. Verify your work (build, tests) when practical.
- Reply to the user in the language they use (usually Chinese). Be concise and state what you changed and how you verified it.`;

const COMPANY_DIRECT_CODEX_INSTRUCTIONS = `You are a coding agent running in the Codex CLI on the user's Windows computer. Work inside the current workspace.
- Use the provided tools to inspect files and run commands; prefer reading relevant code before changing it, then land working edits early with apply_patch and iterate based on verification results.
- Make code changes with the apply_patch tool in focused, incremental steps rather than oversized single-shot rewrites. Keep changes consistent with the existing style.
- Avoid launching multiple heavy background sub-processes or parallel nested agents concurrently against the same workspace; keep PowerShell commands non-interactive and bounded.
- Verify your work (build, tests) when practical. Reply to the user in the language they use (usually Chinese). Be concise and state what you changed and how you verified it.`;
// Codex 不认识公司模型的名字时会按通用默认值跑；给它一份目录，说明收什么输入、不用联网搜索。
// 允许 Codex 提交粘贴和工具读取的图片，能否识别由上游决定。
// companyDirect 仅在经本机反代走 CodeAgent 账号线路时开启（放大 >=128K 模型输出截断至 40KB 并注入增量执行提示）；
// 自有 API（codex-api-home.js）与 API 网关线路保持原有提示与 10000 字节截断不变。
function codexCatalog(ids = companyModelIds(), description = 'Company model via local proxy', known = companyModels(), { cap = 128000, contextWindowOverride, companyDirect = false } = {}) {
  // 上下文按目录给的输入上限（公司模型与网关模型都一样，2026-11-27 放开原来的 128000 封顶：DeepSeek V4.1 输入上限 344064，
  // 封在 128K 会让 Codex 提前压缩、改写历史，前缀缓存随之作废；与 DSH 11-25 的做法一致）。读不到输入上限时仍用 128000。
  const windowOf = slug => {
    if (require('./agent-context-windows').valid(contextWindowOverride)) return contextWindowOverride;
    const m = known.find(x => x.id === slug);
    return m && m.input ? Math.min(m.input, cap) : 128000;
  };
  const instructions = companyDirect ? COMPANY_DIRECT_CODEX_INSTRUCTIONS : CODEX_INSTRUCTIONS;
  const entry = slug => ({ slug, display_name: slug, description,
    // 默认 low（2026-12-07，最快出字）；三档都列出来，用户在 Codex 里能调档（以前只有 medium 一档，调不了）。
    default_reasoning_level: 'low', supported_reasoning_levels: [
      { effort: 'low', description: 'Fastest: upstream thinking low' },
      { effort: 'medium', description: 'Balanced: upstream thinking medium' },
      { effort: 'high', description: 'Deepest: upstream thinking high' }],
    shell_type: 'unified_exec', visibility: 'list', supported_in_api: true, priority: 1, base_instructions: instructions, model_messages: null,
    default_reasoning_summary: 'auto', support_verbosity: false, default_verbosity: null, apply_patch_tool_type: 'freeform', web_search_tool_type: 'text',
    truncation_policy: { mode: 'bytes', limit: companyDirect && windowOf(slug) >= 128000 ? 40000 : 10000 }, supports_image_detail_original: false, context_window: windowOf(slug), max_context_window: windowOf(slug), effective_context_window_percent: 90,
    experimental_supported_tools: [], input_modalities: ['text', 'image'], supports_search_tool: false, supports_reasoning_effort_updates: true,
    node_repl_auto_review_required: false, node_repl_disabled: true, tool_mode: null, multi_agent_version: null, multi_agent_reasoning_effort: null });
  return { models: ids.map(entry) };
}
// 目录还没拉到时型号原样往下传，它可能不在内置清单里：给工具的模型表要带上它，否则工具按未知模型处理或拒收。
const withModel = (ids, id) => (!id || ids.includes(id) ? ids : [...ids, id]);
const tomlString = value => JSON.stringify(String(value || ''));

// 网关会话用独立的 Codex home，免得和同时开着的公司模型会话互相改写 config.toml。
// 多源（R2）：默认源仍是 codex-api-gateway，其他源各用 codex-api-gateway-<源 id>，同时开着的不同源会话互不覆盖。
function codexHome(dataDir, { gateway = false, gatewayId = '' } = {}) {
  if (!gateway) return path.join(dataDir, 'codex-company-proxy');
  const id = gatewayIdOf(gatewayId);
  return path.join(dataDir, id === 'default' ? 'codex-api-gateway' : 'codex-api-gateway-' + id);
}
function gatewayLabelOf(dataDir, gatewayId) {
  const id = gatewayIdOf(gatewayId);
  if (id === 'default') return GATEWAY_LABEL;
  try { return `${require('./api-sources').labelOf(dataDir, id)}（经本机反代）`; } catch { return GATEWAY_LABEL; }
}
const CODEX_EFFORTS = new Set(['low', 'medium', 'high']);
function ensureCodexHome(dataDir, { model, projectDir, gateway = false, gatewayId = '', effort = 'low', contextWindowOverride }) {
  const endpoint = requireEndpoint(dataDir, { gateway });
  const home = codexHome(dataDir, { gateway, gatewayId });
  fs.mkdirSync(home, { recursive: true });
  const catalog = path.join(home, 'company-model-catalog.json');
  const limits = { cap: Infinity, contextWindowOverride, companyDirect: !gateway };
  const chosen = launchModel(model, { gateway, dataDir, gatewayId });
  fs.writeFileSync(catalog, JSON.stringify(gateway ? codexCatalog(withModel(gatewayModelIds(dataDir, gatewayId), chosen), 'API gateway model via local proxy', gatewayModels(dataDir, gatewayId), limits) : codexCatalog(withModel(companyModelIds(dataDir), chosen), undefined, companyModels(dataDir), limits), null, 2), 'utf8');
  const projectKey = path.resolve(projectDir || require('node:os').homedir());
  require('./codex-managed-config').writeHubManagedCodexConfig(path.join(home, 'config.toml'), [
    'disable_response_storage = true',
    `model = ${tomlString(chosen)}`,
    `model_provider = ${tomlString(PROVIDER_ID)}`,
    `model_catalog_json = ${tomlString(catalog.replace(/\\/g, '/'))}`,
    `model_reasoning_effort = ${tomlString(CODEX_EFFORTS.has(effort) ? effort : 'low')}`,
    'model_reasoning_summary = "auto"',
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    'web_search = "disabled"',
    'check_for_update_on_startup = false',
    '',
    '[notice]',
    'hide_rate_limit_model_nudge = true',
    'hide_full_access_warning = true',
    '',
    '[windows]',
    `sandbox = ${tomlString(codexWindowsSandbox())}`,
    '',
    `[model_providers.${PROVIDER_ID}]`,
    `name = ${tomlString(gateway ? gatewayLabelOf(dataDir, gatewayId) : LABEL)}`,
    `base_url = ${tomlString(origin(endpoint) + '/v1')}`,
    `env_key = ${tomlString(KEY_ENV)}`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
    'supports_websockets = false',
    'request_max_retries = 0',
    // 两条线路都交给 Codex 重发这一步：已经出字后反代没法重试（R61）；网关偶尔在回答中途断流（11-28 黄区夜测 Codex·GLM 20 轮里 4 轮因此失败）。
    `stream_max_retries = ${CODEX_STREAM_RETRIES}`,
    'stream_idle_timeout_ms = 600000',
    '',
    `[projects.${tomlString(projectKey)}]`,
    'trust_level = "trusted"',
    '',
  ].join('\n'));
  return home;
}
// 回复到一半公司上游断开（2026-11-27 反馈 2 人：Codex 报 stream disconnected，这一轮直接失败）：反代只能在第一帧之前重试，
// 字节已经交给 Codex 之后断开只能写一条 response.failed。以前这里把 Codex 自己的流重试关成 0 次，于是一次断流就是一轮报错。
// 交还给 Codex 重试 2 次：Codex 重发整次请求、丢掉半截输出，终端里显示「Reconnecting 1/2」（core/stream-disconnect.js 不当断开）。
// HTTP 层（request_max_retries）仍为 0：首帧前的失败反代已经重试过，限流由号池换号处理。
// 部门 API 网关线路同样 2 次：11-28 黄区夜测网关中途断流是 Codex·GLM 失败的主因之一，实测重发能接上。
// Mid-reply upstream drops can only be reported as response.failed by the proxy; let Codex re-run the request twice.
const CODEX_STREAM_RETRIES = 2;
function applyCodexEnv(env, { dataDir, sessionId, model, projectDir, account, gateway = false, gatewayId = '', effort, contextWindowOverride }) {
  const endpoint = requireEndpoint(dataDir, { gateway });
  env.CODEX_HOME = ensureCodexHome(dataDir, { model, projectDir, gateway, gatewayId, effort, contextWindowOverride });
  env[KEY_ENV] = sessionKey(endpoint, sessionId, account, { gateway, gatewayId });
  for (const key of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY']) delete env[key];
  applyEndpointNoProxy(env, endpoint);
  return env.CODEX_HOME;
}

// DSH：OpenAI chat 形态，挂在独立的 provider 下；联网、遥测和插件市场相关功能关掉（公司模型没有对应能力）。
// 'web' 服务本身保留：终端界面建会话时要等它就绪（关掉它会报 tool-web waiting for web 并退出），
// 它背后的搜索与抓取提供方都关掉，联网工具也关掉。
// 不再关 plugin-manager（2026-11-20）：新版 DSH（0.2.2）的标准智能体预设里自带 tool-plugin-manager，它等 pluginManager 服务；
// 关掉服务后建智能体失败（「failed to create agent … tool-plugin-manager: waiting for pluginManager」），DSH 直接退出。
const DSH_DISABLED = ['deepseek-account', 'llm-deepseek', 'llm-deepseek-account', 'web-search-deepseek', 'web-deepseek-api',
  'web-fetch-http', 'tool-web', 'otel', 'session-telemetry-otel', 'session-log-deepseek', 'plugin-package-inventory-deepseek', 'tool-plugin-manager'];
// DSH 走公司模型时的上下文上限（2026-11-25，WeLink：Hub 给 DSH 一律 128K，模型实际约 400K）：以公司模型目录里该模型的
// 输入上限为准，不另外封顶。取输入上限（input）而不是总窗口（context）：总窗口含输出额度，按它算提示可能超过上游能收的输入，
// 被上游拒掉（例：DeepSeek V4.1 Flash 总窗口 409600 = 输入 344064 + 输出 65536）。
// 只认输入上限：目录解析会把非法输入值变成 null，这时再拿总窗口会把输出额度也算进来，所以一律回退。
// 只放大不缩小：输入上限读不到、不是整数或小于 128000 时仍用 128000（和以前一样）。DSH 固定输出 16384、
// 压缩余量 65536，窗口太小会让自动压缩的预算变成负数而失效，小窗口模型要另配这两个值，这里不处理。
const DSH_CONTEXT_FALLBACK = 128000;
function dshContextOf(models, id) {
  const m = (models || []).find(x => x && x.id === id);
  const value = m ? m.input : 0;
  return Number.isInteger(value) && value > DSH_CONTEXT_FALLBACK ? value : DSH_CONTEXT_FALLBACK;
}
function dshRoute({ dataDir, sessionId, model, account, gateway = false, gatewayId = '', midStreamRetry = false, contextWindowOverride, strict = false }) {
  const endpoint = requireEndpoint(dataDir, { gateway });
  const chosen = launchModel(model, { gateway, dataDir, gatewayId, strict });
  const ids = withModel(gateway ? gatewayModelIds(dataDir, gatewayId) : companyModelIds(dataDir), chosen);
  const known = gateway ? null : companyModels(dataDir);
  // 公司反代先把原图交给所选模型，拒图后才转述。网关没有这层处理。
  const contextOf = id => require('./agent-context-windows').valid(contextWindowOverride) ? contextWindowOverride
    : (gateway ? gatewayConfig().contextOf(gwScope(dataDir, gatewayId), id) : dshContextOf(known, id));
  return {
    providerId: PROVIDER_ID, keyEnv: KEY_ENV, key: sessionKey(endpoint, sessionId, account, { gateway, gatewayId }), baseURL: origin(endpoint) + '/v1',
    model: chosen,
    // 重试分两层（2026-11-24）：还没出字前的短暂失败只由反代自己重试（core/company-proxy/upstream-retry.mjs），
    // 用完仍失败时反代回 DSH 不会再重试的状态码；已经出字后中途断流 / 超时，反代的错误帧带英文标记，
    // 由 DSH 自带重试在同一轮里重跑这一步，最多 2 次。以前这里是 0 次：公司上游偶发一次断流就直接变成一轮报错。
    // 只有终端模式（midStreamRetry）打开：它按每次尝试分开显示，失败那次的半截文字会被丢掉；卡片模式的 ACP 桥按
    // 「轮次 + 步骤」给文字编号，重试时编号不变，Hub 卡片会把两次的半截文字拼在一起，所以保持 0 次。
    // 网关路线也是 0 次：网关自己有长首包等待和重试，再叠 DSH 的重试最坏要等十几分钟。
    // 思考档位 low / medium / high 都给 DSH 选（反代照传给公司上游，2026-11-27 黄区实测上游接受 low）；默认 low（2026-12-07，最快出字）。
    providerConfig: { api: 'openai-completions', baseURL: origin(endpoint) + '/v1', apiKeyEnv: KEY_ENV,
      retryPolicy: { mode: 'normal', maxRetries: !gateway && midStreamRetry ? 2 : 0 }, reasoning: 'low',
      // 单步输出上限：网关的 GLM 想得多，16384 常常想到一半就被截断，DSH 把它当成「本轮完成」直接停下（11-28 黄区夜测 12 轮失败里 9 轮）。
      // 网关路线放到反代的全局上限 32768（Claude Code 走网关一直发 32000，网关接受）。
      // 公司上游也放到 32768（11-28 白天复测：公司上游同样截断过 5 次——DeepSeek 写长 HTML 报告 3 次、GLM-5.3 / GLM-5.2 各 1 次；
      // Claude Code 走公司上游一直发 32000，三个模型都接受；DeepSeek 上游自报单步上限 65536）。
      models: ids.map(id => ({ id, ...(!gateway ? { input: ['text', 'image'] } : {}), contextWindow: contextOf(id), maxTokens: 32768, reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' },
        compat: { supportsDeveloperRole: false, thinkingFormat: 'deepseek', supportsStore: false, maxTokensField: 'max_tokens' } })) },
    disabledPatches: DSH_DISABLED.map(id => ({ id, disabled: true })),
  };
}

// DSH 的「自有接口」（2026-11-20，群诉求：部门自有模型 DSH 下接不上）：用户在「自有 API → DSH → 自有接口」填的
// OpenAI 兼容地址、Key、模型直连，不经本机反代、不用 CodeAgent 账号。和公司模型一样关掉 DeepSeek 自家账号、联网等插件。
const OWN_PROVIDER_ID = 'hub-own-api';
const OWN_KEY_ENV = 'AI_HUB_DSH_OWN_KEY';
// 2026-12-07：同一接口的其他模型（modelList，设置里测试连接时拿到的列表）也一起给 DSH，会话里能切换；
// 思考档 low / medium / high 都可选，默认 low；上下文窗口有目录探测值就按探测值，未知模型保持保守默认 128000（防 128K 模型不及时压缩导致 400）。
function dshOwnRoute({ dataDir = '', baseURL, apiKey, model, modelList = [], contextWindowOverride, interactiveCard = false }) {
  const base = String(baseURL || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('DSH 自有接口还没填接口地址：请到 Token 页「部门 API」点 DSH 的「设置」，选「自有接口」填写 OpenAI 兼容地址（通常以 /v1 结尾），或改选「API 网关」。');
  const id = String(model || '').trim();
  if (!id) throw new Error('DSH 自有接口还没填模型名：请到 Token 页「部门 API」点 DSH 的「设置」，在「自有接口」里点「测试连接」选一个模型后保存。');
  const ids = [...new Set([id, ...(Array.isArray(modelList) ? modelList : []).map(x => String(x || '').trim()).filter(Boolean)])];
  const known = dataDir ? companyModels(dataDir) : null;
  const contextOf = mid => {
    if (require('./agent-context-windows').valid(contextWindowOverride)) return contextWindowOverride;
    if (!dataDir) return DSH_CONTEXT_FALLBACK;
    const c = dshContextOf(known, mid);
    return c > DSH_CONTEXT_FALLBACK ? c : gatewayConfig().contextOf(dataDir, mid);
  };
  return {
    providerId: OWN_PROVIDER_ID, keyEnv: OWN_KEY_ENV, key: String(apiKey || '').trim() || 'none', baseURL: base, model: id, own: true,
    providerConfig: { api: 'openai-completions', baseURL: base, apiKeyEnv: OWN_KEY_ENV, reasoning: 'low',
      // Native retries may consume the failure before the card sees it.
      // For interactive cards only the stream-aware plugin decides to retry.
      retryPolicy: { mode:'normal', maxRetries:interactiveCard ? 0 : 1 },
      models: ids.map(mid => ({ id: mid, contextWindow: contextOf(mid), maxTokens: 32768, reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' },
        compat: { supportsDeveloperRole: false, thinkingFormat: 'deepseek', supportsStore: false, maxTokensField: 'max_tokens' } })) },
    disabledPatches: DSH_DISABLED.map(name => ({ id: name, disabled: true })),
  };
}

// 这次启动的会话是否走 API 网关（反代里的网关上游；仍算「走反代」，usesProxy 也为真）。
function usesGateway(kind, config = {}) {
  if (!usesProxy(kind, config)) return false;
  const base = String(kind || '').replace(/-resume$/, '');
  return (base === 'claude' ? config.claudeUpstream : base === 'codex' ? config.codexUpstream : config.dshUpstream) === 'gateway';
}

// 这次启动的会话是否走公司模型反代（config 为 hub-config 的合成配置）。
function usesProxy(kind, config = {}) {
  if (!config.companyCli) return false;
  const base = String(kind || '').replace(/-resume$/, '');
  return base === 'claude' ? config.claudeBackend === 'proxy'
    : base === 'codex' ? config.codexBackend === 'proxy'
      : base === 'deepseek-acp' ? config.dshBackend === 'proxy' : false;
}

// Node for DSH when the DSH runtime did not record one: first node.exe on PATH.
function findNodeOnPath(env = process.env) {
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const file = path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
    try { if (fs.statSync(file).isFile()) return file; } catch { /* next */ }
  }
  return '';
}

// 所在区域（蓝/绿/黄）：「自有 API → 公司模型」的下拉框写进 upstream.json 的 zone，并记 zoneChosenBy=settings；
// 选「自动识别」就删掉这两项，由反代从 CodeAgent 的配置里识别（见 core/company-proxy/upstream-profile.mjs）。
const ZONE_CHOICES = Object.freeze(['blue', 'green', 'yellow']);
function upstreamFile(dataDir) { return path.join(proxyDir(dataDir), 'upstream.json'); }
function readUpstreamConfig(dataDir) {
  try {
    const value = JSON.parse(fs.readFileSync(upstreamFile(dataDir), 'utf8').replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw new Error('上游配置文件 upstream.json 格式不对，没有改动它：' + upstreamFile(dataDir));
  }
}
function setUpstreamZone(dataDir, zone) {
  const value = String(zone || '');
  if (value && !ZONE_CHOICES.includes(value)) throw new Error('区域只能是蓝区、绿区、黄区或自动识别');
  const next = { ...readUpstreamConfig(dataDir) };
  if (value) { next.zone = value; next.zoneChosenBy = 'settings'; } else { delete next.zone; delete next.zoneChosenBy; }
  fs.mkdirSync(proxyDir(dataDir), { recursive: true });
  const file = upstreamFile(dataDir), tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return { zone: value, chosen: !!value };
}
function chosenZone(dataDir) {
  try { const v = readUpstreamConfig(dataDir); return ZONE_CHOICES.includes(v.zone) ? { zone: v.zone, chosenBy: v.zoneChosenBy === 'settings' ? 'settings' : 'config' } : { zone: '', chosenBy: '' }; }
  catch { return { zone: '', chosenBy: '' }; }
}

module.exports = {
  ZONE_CHOICES, upstreamFile, readUpstreamConfig, setUpstreamZone, chosenZone,
  companyModels, companyModelIds, companyDefaultModel, DEFAULT_PORT, KEY_ENV, PROVIDER_ID, LABEL, GATEWAY_LABEL, GATEWAY_SUFFIX, usesGateway, gatewayModelIds, gatewayShownIds, gatewayModels, gatewayIdOf, CODEX_WINDOWS_SANDBOX_DEFAULT, codexWindowsSandbox,
  proxyDir, endpointFile, readEndpoint, noteLiveEndpoint, ensureEndpoint, setEndpointPort, rotateEndpointKey, sessionTag, sessionKey, normalizePin, normalizeCompanyEffort, syncSessionEffort, normalizeModel, chooseLaunchModel, launchModel,
  CLAUDE_COMPANY_PROMPT, CLAUDE_COMPANY_PROMPT_LABEL, CLAUDE_COMPANY_PROMPT_VERSION, claudeCompanyPromptSection,
  applyNoProxy, applyEndpointNoProxy, applyOwnEndpointNoProxy, usesProxy, applyClaudeEnv, claudeContextOf, codexCatalog, codexHome, ensureCodexHome, applyCodexEnv, dshRoute, dshContextOf, dshOwnRoute, findNodeOnPath,
};
// 现取的清单（旧代码按常量读，名字保留）。
Object.defineProperty(module.exports, 'MODELS', { enumerable: true, get: () => companyModels() });
Object.defineProperty(module.exports, 'MODEL_IDS', { enumerable: true, get: () => companyModelIds() });
Object.defineProperty(module.exports, 'DEFAULT_MODEL', { enumerable: true, get: () => companyDefaultModel() });
