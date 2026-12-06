'use strict';
// 本次用哪种方式、哪条模型来源。
// 方式：用户在「功能使用的 Agent」该行选了「方式」就用它（manual，失败不自动换，只提示）；没选（自动）按功能默认兜底链，
//   此前因失败自动降过级、且在 30 分钟内的，从降级后的那档起（界面「改回」= revert）。
// 来源：company（本机公司模型代理，用 CodeAgent 登录）| gateway（部门 API 网关密钥）。
//   跟着该行已有的「后端 + 模型来源」走：选了部门 API key（网关）或外壳 + 网关来源 → gateway；否则有 CodeAgent → company，
//   没有 CodeAgent 但存了部门 key → gateway（开箱即用：API 网关用户什么都不用配）。两样都没有时接口两档不可用，直接从卡片 / 终端起。
const catalog = require('./catalog');

// 设置里给用户看的四档（「接口」对工具类功能就是接口 + 工具）。
const USER_MODES = ['interface', 'card', 'pty', 'print'];
const STICKY_MS = 30 * 60 * 1000;
const sticky = new Map(); // feature → { mode, from, reason, until }

const deps = {
  now: () => Date.now(),
  dataDir: () => { try { return require('../data-dir').getHubDataDir(); } catch { return ''; } },
  routes: () => require('../codeagent-assistant-route'),
  // 有没有可用的 CodeAgent / 部门 key（30 秒缓存，查命令有开销）。
  detect: dataDir => {
    let isCompany = false;
    try { isCompany = require('../company-api-config').isCompany(); } catch { isCompany = false; }
    if (!isCompany) return { company: false, gateway: false };
    let company = true, gateway = false;
    try { company = !require('../assistant-gateway-route').codeagentMissing(dataDir); } catch { company = true; }
    try { gateway = !!require('../api-gateway').configured(dataDir); } catch { gateway = false; }
    // 全新实例刚启动、定位中心还没读完注册表：「没找到 CodeAgent」还不算数，标成检测中（界面写「正在检测…」，不猜）。
    let pending = false;
    if (!company) { try { pending = !require('../harness-locator').settled('codeagent'); } catch { pending = false; } }
    return pending ? { company, gateway, pending } : { company, gateway };
  },
};
let detectCache = { at: 0, dataDir: null, value: null };
function configure(next = {}) { Object.assign(deps, next); detectCache = { at: 0, dataDir: null, value: null }; }
function available(dataDir) {
  const now = deps.now();
  if (detectCache.value && detectCache.dataDir === dataDir && now - detectCache.at < 30000) return detectCache.value;
  const value = deps.detect(dataDir);
  // 检测中的结论只缓存 2 秒（定位中心读完会主动清缓存，见 main.js）。
  detectCache = { at: value.pending ? now - 28000 : now, dataDir, value };
  return value;
}

function sourceOf(pref, avail) {
  const wantsGateway = pref && (pref.kind === 'api-gateway' || pref.source === 'gateway');
  const wantsCompany = pref && (pref.source === 'company' || /^codeagent/.test(String(pref.kind || '')));
  if (wantsGateway && avail.gateway) return 'gateway';
  if (wantsCompany && avail.company) return 'company';
  return avail.company ? 'company' : avail.gateway ? 'gateway' : null;
}
function modelOf(pref, source) {
  if (!pref?.model) return '';
  const prefSource = pref.kind === 'api-gateway' || pref.source === 'gateway' ? 'gateway' : 'company';
  return prefSource === source && (!pref.source || ['gateway', 'company'].includes(pref.source)) ? String(pref.model) : '';
}
// 用户档 → 本功能实际方式：「接口」对只有工具循环的功能就是 toolloop。
function mapUserMode(f, mode, prefer) {
  if (mode !== 'interface') return f.modes.includes(mode) ? mode : '';
  if (prefer && catalog.PROXY_MODES.includes(prefer) && f.modes.includes(prefer)) return prefer;
  return f.modes.find(m => catalog.PROXY_MODES.includes(m)) || '';
}
// 默认链；prefer 把某档提到最前（如分身挂了资料用 toolloop），并去掉排在它前面的另一种接口档。
function baseOrder(f, prefer) {
  if (!prefer || !f.modes.includes(prefer)) return [...f.modes];
  const at = f.modes.indexOf(prefer);
  return [prefer, ...f.modes.filter((m, i) => m !== prefer && !(catalog.PROXY_MODES.includes(m) && i < at))];
}

/**
 * @param {string} feature
 * @param {{dataDir?:string, prefer?:string, available?:{company:boolean,gateway:boolean}}} [opts]
 */
function resolveRuntime(feature, opts = {}) {
  const f = catalog.featureOf(feature);
  const dataDir = opts.dataDir ?? (typeof deps.dataDir === 'function' ? deps.dataDir() : deps.dataDir);
  const routes = deps.routes();
  let pref = null, userMode = '';
  try { pref = f.settingId ? routes.featurePreference(dataDir, f.settingId) : null; } catch { pref = null; }
  try { userMode = f.settingId ? routes.featureMode(dataDir, f.settingId) : ''; } catch { userMode = ''; }
  const avail = opts.available || available(dataDir);
  const source = sourceOf(pref, avail);
  const model = source ? modelOf(pref, source) : '';
  const reasons = [];
  let order = baseOrder(f, opts.prefer);
  let manual = false;
  const mapped = userMode ? mapUserMode(f, userMode, opts.prefer) : '';
  if (userMode && mapped) { order = [mapped]; manual = true; }
  else if (userMode) reasons.push(`这个功能不支持「${catalog.MODE_LABELS[userMode] || userMode}」，按默认方式`);
  if (!source) {
    const before = order.length;
    order = order.filter(m => !catalog.PROXY_MODES.includes(m));
    if (order.length < before) reasons.push('没有可用的 CodeAgent 登录或部门 API 网关密钥，接口方式不可用');
  }
  if (!manual && order.length > 1) {
    const s = sticky.get(f.id);
    if (s && s.until > deps.now() && order.includes(s.mode)) {
      order = order.slice(order.indexOf(s.mode));
      reasons.push(`此前已改用${catalog.MODE_LABELS[s.mode]}（原因：${s.reason}）`);
    } else if (s) sticky.delete(f.id);
  }
  return { feature: f.id, mode: order[0] || null, source, model, chain: order.slice(1), manual, reason: reasons.join('；'), ...(avail.pending && !source ? { detecting: true } : {}) };
}

// 兜底链降级后记住 30 分钟，免得每次都先撞一遍失败；「改回」清掉。
function noteDowngrade(feature, mode, from, reason) { sticky.set(feature, { mode, from, reason, until: deps.now() + STICKY_MS }); }
function revert(feature) { return sticky.delete(feature); }
function downgraded(feature) { const s = sticky.get(feature); return s && s.until > deps.now() ? { ...s } : null; }

// 设置页用：某行可选的用户档（该行下任一运行时功能支持即列出）。
function userModesOf(settingId) {
  const rows = catalog.featuresOfSetting(settingId);
  return USER_MODES.filter(m => rows.some(f => mapUserMode(f, m)));
}
function setMode(dataDir, settingId, mode) {
  if (mode && !userModesOf(settingId).includes(mode)) throw new Error(`这一项不能选「${catalog.MODE_LABELS[mode] || mode}」`);
  deps.routes().setFeatureMode(dataDir, settingId, mode || '');
  for (const f of catalog.featuresOfSetting(settingId)) sticky.delete(f.id);
}

module.exports = { USER_MODES, resolveRuntime, noteDowngrade, revert, downgraded, userModesOf, setMode, configure, mapUserMode };
