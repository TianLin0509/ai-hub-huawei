'use strict';
// 它们的公司线路要本机反代的端点（company-model-proxy.js dshRoute → requireEndpoint），而反代以前只在 Claude / Codex / DSH
// 建公司会话时才拉起：新开 Hub 第一个就开 pi，公司线路算不出来，pi 不带 --provider 起到它自带的模型，一发消息就报缺 Key。
// 这里统一两件事：启动中心查状态、新建会话时先把反代拉起来；拉不起来时给出带原因、不可选的一项，不静默落到自带模型。
const HUB_ROUTE_KINDS = new Set(['pi', 'kimi', 'qwen', 'opencode', 'hermes']);
// 各工具公司线路的模型名前缀（pi 用反代自己的 provider 名，其余用 hub-company）。
const COMPANY_PREFIX = { pi: 'company-proxy/', kimi: 'hub-company/', qwen: 'hub-company/', opencode: 'hub-company/', hermes: 'hub-company/' };
const STATUS_WAIT_MS = 15_000;

const baseKind = kind => String(kind || '').replace(/-resume$/, '');
// 公司版 ZCode（会话种类仍是 glm，开关见 core/zcode-acp-profile.js enabled）只走公司线路，也靠本机反代；开关关着时 glm 是原来的 Token Plan 老路，不经反代。
const zcodeCompany = kind => { if (baseKind(kind) !== 'glm') return false; try { return require('./zcode-acp-profile').enabled(); } catch { return false; } };
const isHubRouteKind = kind => HUB_ROUTE_KINDS.has(baseKind(kind)) || zcodeCompany(kind);
const gatewayLine = (config = {}) => config.dshBackend === 'proxy' && config.dshUpstream === 'gateway';

function sharedHostEnabled(dataDir) {
  try { return !!require('./lan-pool').read(dataDir).client?.enabled; } catch { return false; }
}

// 公司版、是这几种工具、没用团队共享主机（共享主机不用本机反代）时才需要本机反代。
function needsProxy(kind, config = {}, { dataDir } = {}) {
  return !!config.companyCli && isHubRouteKind(kind) && !sharedHostEnabled(dataDir);
}

// 新建会话是否走公司线路：没指定模型（公司版默认就是公司线路排最前），或模型带公司线路前缀，或卡片记的是 <kind>:company。
// 公司版 DSH 选了自有接口时，Kimi / Qwen / opencode / Hermes 的默认线路是 hub-own（opencode-cli-profile.js availableRoutes），不经反代；pi 没有这条线。
function usesCompanyLine(kind, opts = {}, config = {}) {
  const base = baseKind(kind);
  if (zcodeCompany(kind)) return true; // 公司版 ZCode 没有别的线路，模型名也不带前缀。
  const model = String(opts.model || '').trim();
  if (!model) return !(base !== 'pi' && !config?.dshImportedOnly && config?.dshBackend === 'api' && String(config?.dshApiBaseUrl || '').trim());
  if (model.startsWith(COMPANY_PREFIX[base] || '\0')) return true;
  const profiles = [opts.piProfileId, opts.acpProfileId, opts.profileId].map(id => String(id || '')).filter(Boolean);
  if (profiles.includes(`${base}:company`)) return true;
  // Qwen 只走 Hub 线路：不带线路前缀的旧模型名（反代停着时模型清单回落静态表，建群 / 加成员传来的就是它，如 qwen3.8-max）
  // 启动时按默认线路走（qwen-acp-profile.js groupDefaultModel），这里同样按默认线路判（审查 P1，12-16）；点名了别的线路照旧放行。
  if (base === 'qwen' && !/^hub-[a-z]+\//.test(model) && !profiles.some(id => id.startsWith(`${base}:`))) return usesCompanyLine(kind, { ...opts, model: '' }, config);
  return false;
}

const withTimeout = (promise, ms) => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve({ state: 'starting', timedOut: true }), ms).unref?.())]);

// 启动中心查状态前：拉起反代（只等进程起来、端点写好，不等公司上游签名），最多等 15 秒。返回 { ok } 或 { ok:false, pending, message }。
// 只有「启动中」和公司上游首次签名初始化算正在准备（与 company-proxy-service.js readyFailureMessage 同口径）；
// 未登录、没装 CodeAgent、区域未知等 not-ready 是终态，直接说原因。
const preparing = status => status?.state === 'starting' || (status?.state === 'not-ready' && (!status.code || status.code === 'INITIALIZING'));
function skipBackgroundPull(config = {}, { installed = true } = {}) {
  return !installed || (!config.dshImportedOnly && config.dshBackend === 'api') || config.companyProxyEnabled === false;
}
async function prepareForStatus(kind, config, service, { dataDir, timeoutMs = STATUS_WAIT_MS, background = false, installed = true } = {}) {
  if (!needsProxy(kind, config, { dataDir }) || !service) return { ok: true };
  if (background && skipBackgroundPull(config, { installed })) return { ok: true };
  const last = typeof service.status === 'function' ? service.status() : null;
  if (last?.state === 'failed') return { ok: false, pending: false, message: last.message || '本机模型通道没有启动' };
  let status;
  try { status = await withTimeout(service.ensureRunning(), timeoutMs); }
  catch (error) { return { ok: false, pending: false, message: String(error?.message || error || '本机模型通道启动失败') }; }
  if (status?.state === 'running') {
    if (status.catalogPending && !gatewayLine(config)) return { ok: false, pending: true, message: '正在加载公司模型列表…' };
    return { ok: true };
  }
  if (status?.state === 'failed' || status?.state === 'stopped') return { ok: false, pending: false, message: status.message || '本机模型通道没有启动' };
  // 网关线路只要本机端点在跑（公司上游没准备好是常态 not-ready，和 main.js 对 Claude/Codex/DSH 网关会话同一口径）。
  if (gatewayLine(config) && status?.state === 'not-ready') return { ok: true };
  if (preparing(status)) return { ok: false, pending: true, message: '公司模型通道正在准备…' };
  return { ok: false, pending: false, message: status?.message || '公司模型通道还没准备好' };
}

// 新建会话前：公司线路要等反代就绪（公司上游要等签名就绪，网关线路只要反代在跑），没就绪就报原因，不起会话。
async function prepareForLaunch(kind, opts, config, service, { dataDir, readyFailureMessage } = {}) {
  if (!needsProxy(kind, config, { dataDir }) || !usesCompanyLine(kind, opts, config) || !service) return;
  if (gatewayLine(config)) {
    const status = await service.ensureRunning();
    if (status?.state === 'failed' || status?.state === 'stopped') throw new Error(status?.message || '本机模型通道没有启动，API 网关会话暂时开不了');
    return;
  }
  const from = Date.now();
  const status = await service.ensureReady({ waitForCatalog: true });
  const notReady = typeof readyFailureMessage === 'function' ? readyFailureMessage(status, Date.now() - from)
    : (status?.state === 'running' && status?.upstreamReady !== false ? '' : status?.message || '公司模型通道还没准备好');
  if (notReady) throw new Error(notReady);
}

// 群聊建成员、建群预检、卡片 ⇄ 终端交接这几个不经 main.js ensureSessionLaunchAuth 的入口共用的反代准备（2026-12-15）：
// 公司版 ZCode 与 pi、Kimi、Qwen、opencode、Hermes 走同一套判定（isHubRouteKind → needsProxy → usesCompanyLine），走公司线路就先等反代就绪，
// 没就绪报原因、不建成员 / 不交接。非 Hub 线路工具、非公司版、开关关着的 glm（Token Plan 老路）、共享主机、非公司线路一律直接放行，不碰反代。
async function prepareRouteLaunch(kind, opts, config, service, extra = {}) {
  if (!isHubRouteKind(kind)) return;
  await prepareForLaunch(kind, opts || {}, config, service, extra);
}

// 并准备反代；其余 Hub 线路工具只准备反代。prepareRoute 由 main 注入（即 prepareRouteLaunch 带上配置与反代服务）。
async function precheckHandoff(meta = {}, channel, prepareRoute) {
  if (baseKind(meta?.kind) === 'glm') return require('./zcode-acp-profile').precheckHandoff(meta, channel, { prepareRoute });
  if (typeof prepareRoute === 'function') await prepareRoute(meta?.kind, meta || {});
}

function problemOption(result) {
  const label = result.pending ? '公司模型通道正在准备…（稍候自动刷新）' : `公司模型暂不可用：${result.message}`;
  return { id: '', label, disabled: true, source: 'company-proxy-problem', reason: result.message, pending: !!result.pending };
}

// 公司版一条 Hub 线路都没有、也没指定模型：不静默起到工具自带的模型，当场说原因（Kimi / opencode / Hermes 同一句）。
function noRouteError(label, code) {
  return Object.assign(new Error(`公司模型暂不可用：本机模型通道还没准备好。Hub 没有改用 ${label} 自带的模型。`
    + '等左下角公司模型就绪（或在启动中心点「重新启动模型通道」）后再新建会话。'), { code });
}

module.exports = { noRouteError, skipBackgroundPull, HUB_ROUTE_KINDS, COMPANY_PREFIX, isHubRouteKind, needsProxy, usesCompanyLine, prepareForStatus, prepareForLaunch, prepareRouteLaunch, precheckHandoff, problemOption, gatewayLine };
