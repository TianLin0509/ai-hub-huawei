'use strict';

// 员工助手（WeClaw Desktop，agent 内核是 opencode）接入 HUB-H 公司模型（2026-11-26）。
// 员工助手自带「自定义模型」：本机服务 3008 端口有官方配置接口，无鉴权；这里经它合入一个模型来源，
// 指向 HUB-H 本机反代（127.0.0.1），数据只在本机与公司 CodeAgent 之间流动，不改员工助手的程序文件。
// 员工助手 7.9 起本机服务只听 IPv6 的 ::1，所以先试 localhost / [::1]，再试 127.0.0.1。
const fs = require('node:fs');
const path = require('node:path');

const PROVIDER_ID = 'myprovider_hubh';
const PROVIDER_NAME = 'AI HUB-H（CodeAgent 公司模型）';
// 免费模型线路（2026-12-10，C12）：没有 CodeAgent 模型权限、只领了免费 key 的同事，员工助手改走本机反代的 API 网关会话（Key 带 __gw）。
const GATEWAY_PROVIDER_NAME = 'AI HUB-H（免费模型 / API 网关）';
const GATEWAY_CONTEXT = 128000;
// 网关推理模型（GLM / DeepSeek）思考量大：16K 在黄区夜测 12 次里截断 9 次，与 DSH、Claude 网关线路和反代上限一致取 32K。
const GATEWAY_OUTPUT = 32768;
// 签名初始化的其他失败（60 秒超时、CodeAgent 崩溃、没登录或登录过期）只是暂时用不了，不算没权限，不自动切（页面旁边给按钮）。
const NO_PERMISSION = /CodeAgent 认为没有可用的模型|CodeAgent 账号读不到任何可用模型/;
// 没装 CodeAgent（新人常见）：同样用不了公司模型，但只在有 w3 领来的免费 key 时自动切。
const CODEAGENT_MISSING = /公司模型暂时用不了：这台电脑上没找到 CodeAgent/;
const AGENT_PORTS = [3008, 8003];
const AGENT_HOSTS = ['localhost', '[::1]', '127.0.0.1'];
const MODELS_PATH = '/v1/config/opencode/global/models';
const STATE_FILE = 'weclaw-link.json';
const INSTALL_CACHE_FILE = 'weclaw-install.json';
// 会话标识：员工助手整体算一个会话；默认固定本人账号，不占号池里同事的账号。
const SESSION_TAG = 'weclaw';
const PIN_PERSONAL = '__pin_personal';

function installPaths(env = process.env) {
  const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')].filter(Boolean);
  // 不少同事把软件装在 D 盘（11-28 反馈人的 CodeAgent 就在 D:\Program Files\CodeAgentCLI），这几处顺手先看一眼
  if (env['ProgramFiles(x86)'] || env.ProgramFiles) for (const drive of ['D:', 'E:']) roots.push(`${drive}\\Program Files (x86)`, `${drive}\\Program Files`, `${drive}\\`);
  return [...new Set(roots)].map(root => path.join(root, 'UniAssistant', 'WeClaw Desktop.exe'));
}
const EXE_NAME = 'WeClaw Desktop.exe';
// 默认位置之外逐级找到的安装位置（内存缓存 + 数据目录小 JSON 落盘；见 locateInstall）。
let located = { file: '', via: '', at: 0 };
let defaultDataDir = '';
function setInstallCacheDir(dir) { defaultDataDir = typeof dir === 'string' ? dir : ''; }
function installCachePath(dataDir = defaultDataDir) { return dataDir ? path.join(dataDir, INSTALL_CACHE_FILE) : ''; }
function readCachedInstall(dataDir = defaultDataDir) {
  const filePath = installCachePath(dataDir);
  if (!filePath) return { file: '', via: '', at: 0 };
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const file = raw && typeof raw.file === 'string' ? raw.file.trim() : '';
    const via = raw && typeof raw.via === 'string' ? raw.via.trim() : '';
    const at = Number(raw && raw.at) || 0;
    return { file, via, at };
  } catch { return { file: '', via: '', at: 0 }; }
}
function writeCachedInstall(dataDir, entry) {
  const filePath = installCachePath(dataDir);
  if (!filePath || !entry || !entry.file) return;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ file: String(entry.file), via: String(entry.via || 'registry-or-process'), at: Number(entry.at) || Date.now() }, null, 2));
    fs.renameSync(tmp, filePath);
  } catch { /* 落盘失败只影响下次重启前的免扫识别 */ }
}
function findInstall({ env = process.env, exists = fs.existsSync, dataDir = defaultDataDir } = {}) {
  const ok = file => { try { return !!file && exists(file); } catch { return false; } };
  const fixed = installPaths(env).find(ok);
  if (fixed) return fixed;
  const isDefaultScope = dataDir === defaultDataDir;
  if (isDefaultScope && ok(located.file)) return located.file;
  if (dataDir) {
    const cached = readCachedInstall(dataDir);
    if (ok(cached.file)) {
      if (isDefaultScope) located = { file: cached.file, via: cached.via || 'cache', at: cached.at || 0 };
      return cached.file;
    }
  }
  return '';
}

// 安装位置逐级兜底（2026-11-28 反馈：装了员工助手、也接上了，技能广场却说「没找到」）。
// 默认三处之外，员工助手装到 D 盘等自选目录时，只有下面几处记着真实位置：
// ① 卸载登记（HKCU / HKLM / WOW6432Node，按键名或显示名认）的 InstallLocation、DisplayIcon、UninstallString 所在目录；
// ② weclaw:// / uniassistant:// 协议登记的启动命令；③ 正在运行的 WeClaw Desktop 进程路径。
// 一次 PowerShell（隐藏窗口、不读用户配置）查完三处，只回路径；没找到时 2 分钟内不重查（force 例外）。
const LOCATE_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'; $o=@()",
  "foreach($k in 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'){",
  "  Get-ItemProperty $k | Where-Object { $_.PSChildName -match 'UniAssistant|WeClaw' -or $_.DisplayName -match 'WeClaw|UniAssistant|\\u5458\\u5de5\\u52a9\\u624b' } | ForEach-Object {",
  "    if($_.InstallLocation){$o+='dir|'+$_.InstallLocation}; if($_.DisplayIcon){$o+='file|'+$_.DisplayIcon}; if($_.UninstallString){$o+='file|'+$_.UninstallString} } }",
  "foreach($p in 'weclaw','uniassistant'){ foreach($r in \"HKCU:\\Software\\Classes\\$p\\shell\\open\\command\",\"HKLM:\\SOFTWARE\\Classes\\$p\\shell\\open\\command\"){ $v=(Get-ItemProperty -LiteralPath $r).'(default)'; if($v){$o+='file|'+$v} } }",
  "Get-Process -Name 'WeClaw Desktop' | ForEach-Object { if($_.Path){$o+='file|'+$_.Path} }",
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Console]::Out.Write(($o | Select-Object -Unique) -join "`n")',
].join('\n');
const LOCATE_RETRY_MS = 2 * 60 * 1000;

/** PowerShell 回的每一行（dir|路径 或 file|命令行）→ 候选的主程序路径。纯函数，单测用。 */
function installCandidates(lines) {
  const out = [];
  for (const line of String(lines || '').split(/\r?\n/)) {
    const i = line.indexOf('|');
    if (i < 0) continue;
    const kind = line.slice(0, i), raw = line.slice(i + 1).trim();
    if (!raw) continue;
    if (kind === 'dir') { out.push(path.join(raw.replace(/^"|"$/g, ''), EXE_NAME)); continue; }
    // 命令行：取开头那段路径（带引号取引号内；不带引号取到 .exe 为止），图标路径去掉末尾的 ,0
    const m = /^"([^"]+)"/.exec(raw) || /^(.+?\.exe)\b/i.exec(raw);
    const file = (m ? m[1] : raw).replace(/,\s*-?\d+$/, '').trim();
    if (!/\.exe$/i.test(file)) continue;
    out.push(path.basename(file).toLowerCase() === EXE_NAME.toLowerCase() ? file : path.join(path.dirname(file), EXE_NAME));
  }
  return [...new Set(out)];
}

function runLocateScript(execFile = require('node:child_process').execFile) {
  return new Promise(resolve => {
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', LOCATE_SCRIPT],
        { windowsHide: true, timeout: 15000, encoding: 'utf8' }, (_error, stdout) => resolve(String(stdout || '')));
    } catch { resolve(''); }
  });
}

/**
 * 找员工助手主程序：默认位置 → 落盘缓存 → 卸载登记 → 协议登记 → 运行中的进程。返回 { file, via }，没找到 file 为空串。
 *
 * 非 Windows 直接只看默认位置与落盘缓存。
 */
let locating = null;
async function locateInstall({ force = false, env = process.env, exists = fs.existsSync, platform = process.platform, query = runLocateScript, now = Date.now, dataDir = defaultDataDir } = {}) {
  const ok = file => { try { return !!file && exists(file); } catch { return false; } };
  const fixed = installPaths(env).find(ok);
  if (fixed) return { file: fixed, via: 'default' };
  const isDefaultScope = dataDir === defaultDataDir;
  if (isDefaultScope && ok(located.file)) return { file: located.file, via: located.via };
  if (dataDir) {
    const cached = readCachedInstall(dataDir);
    if (ok(cached.file)) {
      const via = cached.via || 'cache';
      if (isDefaultScope) located = { file: cached.file, via, at: cached.at || 0 };
      return { file: cached.file, via };
    }
  }
  if (platform !== 'win32') return { file: '', via: '' };
  if (!force && isDefaultScope && located.at && now() - located.at < LOCATE_RETRY_MS) return { file: '', via: '' };
  const run = () => Promise.resolve().then(() => query()).then(text => {
    const file = installCandidates(text).find(ok) || '';
    const entry = { file, via: file ? 'registry-or-process' : '', at: now() };
    if (file && dataDir) writeCachedInstall(dataDir, entry);
    if (isDefaultScope) located = entry;
    return { file: entry.file, via: entry.via };
  }).catch(() => {
    if (isDefaultScope) located = { file: '', via: '', at: now() };
    return { file: '', via: '' };
  });
  if (!isDefaultScope) return run();
  if (!locating) {
    locating = run().finally(() => { locating = null; });
  }
  return locating;
}
/** 测试用：清掉记住的位置。 */
function resetLocated({ clearDir = false } = {}) {
  located = { file: '', via: '', at: 0 };
  locating = null;
  if (clearDir) defaultDataDir = '';
}

function statePath(dataDir) { return path.join(dataDir, STATE_FILE); }
function readState(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(dataDir), 'utf8'));
    return { enabled: raw.enabled === true, allowPool: raw.allowPool === true, port: Number(raw.port) || 0,
      appliedAt: Number(raw.appliedAt) || 0, models: Array.isArray(raw.models) ? raw.models.filter(m => typeof m === 'string') : [],
      pendingRemove: raw.pendingRemove === true, ...routeFields(raw) };
  } catch { return { enabled: false, allowPool: false, port: 0, appliedAt: 0, models: [], pendingRemove: false, route: '', routeBy: '', gatewayId: '' }; }
}
function writeState(dataDir, state) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = statePath(dataDir), tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}

// 线路：route '' = 自动（有权限走公司模型，没权限且有免费 key 时自动改走免费模型）、'codeagent'、'gateway'；
// routeBy 'auto' | 'user'（用户点过就不再自动改）；gatewayId 是用哪个 API 源（'default' 或命名源 id）。
const GATEWAY_ID = /^[a-z0-9_]{1,24}$/;
function routeFields(raw = {}) {
  return { route: ['codeagent', 'gateway'].includes(raw.route) ? raw.route : '', routeBy: ['auto', 'user'].includes(raw.routeBy) ? raw.routeBy : '',
    gatewayId: GATEWAY_ID.test(String(raw.gatewayId || '')) ? String(raw.gatewayId) : '' };
}
function noPermission(message) { return NO_PERMISSION.test(String(message || '')); }
function codeagentMissing(message) { return CODEAGENT_MISSING.test(String(message || '')); }

/**
 * 这次该走哪条线路（纯函数，单测用）。state：readState；proxy：{ state, message }；gateway：可用的免费模型 / API 源（null = 没有）。
 * 返回 { kind: 'codeagent'|'gateway', gatewayId, auto }，auto=true 表示「刚判定没权限、要记下改走免费模型」。
 */
function pickRoute(state = {}, proxy = {}, gateway = null) {
  // 之前选的 API 源被停用或删除：先走公司模型，不悄悄换成别的源；页面提示重新选（lost）。
  if (state.route === 'gateway') return gateway ? { kind: 'gateway', gatewayId: gateway.id, auto: false } : { kind: 'codeagent', gatewayId: '', auto: false, lost: true };
  if (state.route === 'codeagent' || state.routeBy === 'user') return { kind: 'codeagent', gatewayId: '', auto: false };
  // 自动切只用 w3 领来的免费源：只有部门付费 / 自有 API 源时不替用户花那份额度，页面给按钮、写明源名。
  const cannotUse = proxy?.state === 'not-ready' && (noPermission(proxy.message) || codeagentMissing(proxy.message));
  if (gateway?.free && cannotUse) return { kind: 'gateway', gatewayId: gateway.id, auto: true };
  return { kind: 'codeagent', gatewayId: '', auto: false };
}

function apiKey(masterKey, allowPool, gatewayId = '') {
  // 网关会话的标识与 core/company-model-proxy.js sessionKey 同一写法：默认源 __gw，命名源 __gw_<id>（反代 server.mjs parseTag）。
  if (gatewayId) return `${masterKey}.${SESSION_TAG}__gw${gatewayId === 'default' ? '' : '_' + gatewayId}`;
  return `${masterKey}.${SESSION_TAG}${allowPool ? '' : PIN_PERSONAL}`;
}

/** 员工助手配置里的模型表：id → 显示名、上下文、是否推理。gateway=true 时上下文缺省 128K、输出 32K（网关目录没有输出上限）。 */
function providerModels(models, { gateway = false } = {}) {
  const out = {};
  for (const m of models || []) {
    if (!m || !m.id || out[m.id]) continue;
    out[m.id] = { name: `HUB-H · ${m.label || m.id}`, tool_call: true, reasoning: !!m.thinking,
      limit: { context: m.contextWindow > 0 ? m.contextWindow : (gateway ? GATEWAY_CONTEXT : 200000), output: m.output > 0 ? m.output : (gateway ? GATEWAY_OUTPUT : 32768) },
      modalities: { input: ['text'], output: ['text'] } };
  }
  return out;
}
function buildProvider({ port, key, models, allowPool = false, gatewayId = '' }) {
  if (!(port > 0) || !key) throw new Error('HUB-H 公司模型代理还没准备好');
  return { [PROVIDER_ID]: { name: gatewayId ? GATEWAY_PROVIDER_NAME : PROVIDER_NAME, npm: '@ai-sdk/openai-compatible',
    options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: apiKey(key, allowPool, gatewayId), modelOrigin: 'internal', timeout: 600000, chunkTimeout: 180000 },
    models: providerModels(models, { gateway: !!gatewayId }) } };
}

/**
 * 员工助手能用的免费模型 / API 源：已启用、配好 Key、至少有一个对话模型的源。
 * 指定了 wanted 就只认它（停用或删除了返回 null，不串到别的源）；没指定时 w3 领来的免费源优先，再默认源，再第一个。
 * 只写对话模型（生图、视频、语音的去掉），上下文按网关目录的值。没有可用源返回 null。
 */
function pickGatewaySource(dataDir, wanted = '', { sources = require('./api-sources'), proxyModels = require('./company-model-proxy') } = {}) {
  let list = [];
  try { list = sources.enabledSources(dataDir).filter(s => s && s.keySet && !s.anthropicOnly); } catch { return null; }
  const view = s => {
    const nonChat = new Set((s.nonChatModels || []).map(x => x && x.id));
    const ids = (proxyModels.gatewayShownIds(dataDir, s.id) || []).filter(id => id && !nonChat.has(id));
    if (!ids.length) return null;
    const context = new Map((proxyModels.gatewayModels(dataDir, s.id) || []).map(m => [m.id, m.input]));
    return { id: s.id, label: s.label || '', free: s.origin === 'ascend-free', defaultModel: ids.includes(s.model) ? s.model : ids[0],
      models: ids.map(id => ({ id, label: id, contextWindow: Number(context.get(id)) || GATEWAY_CONTEXT })) };
  };
  if (wanted) { const s = list.find(x => x.id === wanted); return s ? view(s) : null; }
  const rank = s => (s.origin === 'ascend-free' ? 0 : 2) + (s.id === 'default' ? 0 : 1);
  for (const s of list.map((x, i) => [x, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(p => p[0])) {
    const v = view(s);
    if (v) return v;
  }
  return null;
}

async function request(fetchImpl, url, { method = 'GET', body, timeoutMs = 5000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, { method, signal: controller.signal,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) }) });
    const text = await res.text();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON 回复 */ }
    if (!res.ok) throw new Error(`员工助手返回 HTTP ${res.status}${json?.error ? `：${json.error}` : ''}`);
    return json;
  } finally { clearTimeout(timer); }
}

/** 找员工助手本机服务；没开就返回空串。 */
async function findAgentBase(fetchImpl = fetch, { hint = '' } = {}) {
  const candidates = [];
  if (hint) candidates.push(hint);
  for (const port of AGENT_PORTS) for (const host of AGENT_HOSTS) candidates.push(`http://${host}:${port}`);
  for (const base of [...new Set(candidates)]) {
    try { await request(fetchImpl, base + MODELS_PATH, { timeoutMs: 2500 }); return base; } catch { /* 试下一个 */ }
  }
  return '';
}

/** 员工助手当前生效的模型清单里，HUB-H 这一条的情况。 */
function describeLinked(models) {
  const list = Array.isArray(models?.providers) ? models.providers : [];
  const mine = list.find(p => p && p.id === PROVIDER_ID);
  if (!mine) return { present: false, port: 0, models: [] };
  const match = /:(\d+)\/v1\/?$/.exec(String(mine.options?.baseURL || ''));
  return { present: true, port: match ? Number(match[1]) : 0, models: Object.keys(mine.models || {}),
    pinned: String(mine.options?.apiKey || '').endsWith(PIN_PERSONAL) };
}

async function readLinked(fetchImpl, base) { return describeLinked(await request(fetchImpl, base + MODELS_PATH)); }
/** 主进程内部用：员工助手里 HUB-H 这一条的原始配置（含钥匙，不要送到页面）。 */
async function readProvider(fetchImpl, base) {
  const models = await request(fetchImpl, base + MODELS_PATH);
  return (Array.isArray(models?.providers) ? models.providers : []).find(p => p && p.id === PROVIDER_ID) || null;
}
/** 员工助手里的这一条和应写入的是否一致：地址、钥匙、模型清单都对上才算（云端同步来的别机配置、钥匙重建都会对不上）。 */
function matchesExpected(actual, expected) {
  if (!actual || !expected) return false;
  // 模型比 id、显示名和上下文/输出上限（员工助手读回的格式里这几项与写入一致）。
  const ids = value => Object.entries(value || {}).map(([id, m]) => [id, m?.name || '', m?.limit?.context || 0, m?.limit?.output || 0].join('|')).sort().join(',');
  return String(actual.options?.baseURL || '') === expected.options.baseURL && String(actual.options?.apiKey || '') === expected.options.apiKey
    && ids(actual.models) === ids(expected.models);
}
async function applyProvider(fetchImpl, base, provider) {
  return request(fetchImpl, base + MODELS_PATH + '/provider', { method: 'PUT', body: provider, timeoutMs: 15000 });
}
async function toggleProvider(fetchImpl, base, enabled) {
  return request(fetchImpl, base + MODELS_PATH + '/provider-toggle', { method: 'POST', body: { providerId: PROVIDER_ID, enabled }, timeoutMs: 10000 });
}
async function removeProvider(fetchImpl, base) {
  return request(fetchImpl, `${base}${MODELS_PATH}/provider/${encodeURIComponent(PROVIDER_ID)}`, { method: 'DELETE', timeoutMs: 10000 });
}

// ---------------------------------------------------------------- 第二版（四步清单）：模型清单、版本、在线、跳转、试一次

/** 员工助手的整份模型清单拆成：HUB-H 这一条（原始，含钥匙，只在主进程用）和其他来源的显示名（给页面画下拉预览）。 */
async function readModels(fetchImpl, base) {
  const all = await request(fetchImpl, base + MODELS_PATH);
  const list = Array.isArray(all?.providers) ? all.providers : [];
  const mine = list.find(p => p && p.id === PROVIDER_ID) || null;
  const names = p => Object.entries(p?.models || {}).map(([id, m]) => String(m?.name || id)).slice(0, 8);
  return { mine, mineNames: names(mine), others: list.filter(p => p && p.id !== PROVIDER_ID).map(p => ({ name: String(p.name || p.id), models: names(p) })) };
}

/** 员工助手本机自检接口：服务正常、是否已登录（只返回布尔值，不带账号）。 */
async function readHealth(fetchImpl, base) {
  try {
    const h = await request(fetchImpl, base + '/v1/health', { timeoutMs: 3000 });
    return { healthy: h?.status === 'ok', loggedIn: !!(h && typeof h.userId === 'string' && h.userId.trim()) };
  } catch { return { healthy: false, loggedIn: false }; }
}

/** 版本号比较：7.11.100-1130 → [7, 11, 100, 1130]，逐段比数字。 */
function versionParts(v) { return String(v || '').split(/[.\-_]/).map(x => Number.parseInt(x, 10)).filter(Number.isFinite); }
function compareVersions(a, b) {
  const x = versionParts(a), y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0 ? 1 : -1; }
  return 0;
}
function upgradeCacheDir(env = process.env) { return env.APPDATA ? path.join(env.APPDATA, 'weclaw-desktop', 'upgrade-cache') : ''; }
/** 员工助手自己下载好的新版安装包（upgrade-cache 里版本号最高的那个）。 */
function findDownloadedInstaller({ env = process.env, readdir = fs.readdirSync } = {}) {
  const dir = upgradeCacheDir(env);
  if (!dir) return null;
  let best = null;
  try {
    for (const name of readdir(dir)) {
      const m = /^WeclawDesktop_Setup_([0-9][0-9.\-]*[0-9])\.exe$/i.exec(name);
      if (m && (!best || compareVersions(m[1], best.version) > 0)) best = { version: m[1], file: path.join(dir, name) };
    }
  } catch { /* 没有缓存目录 */ }
  return best;
}
/**
 * 员工助手版本号的真实写法（12-06 真机取证，7.11.100）：
 *   卸载登记 / 安装包名 7.11.100-1130；主程序 ProductVersion 7.11.100.1；FileVersion 7.11.100-1130.1。
 * 统一成「前三段 + 构建号」：带「-构建号」的取构建号（其后的 .1 是文件修订号，不算）；
 * 纯四段数字（ProductVersion）的第 4 段是修订号，不当构建号。纯函数，单测用。
 */
function canonicalVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(\d+))?/.exec(String(v || '').trim());
  if (!m) return null;
  return { triple: [Number(m[1]), Number(m[2]), Number(m[3])], build: m[4] != null ? Number(m[4]) : null };
}
/** 1 = a 比 b 新，-1 = 旧，0 = 同一版。前三段不同按前三段；相同且两边都有构建号才比构建号，否则算同一版。 */
function compareRelease(a, b) {
  const x = canonicalVersion(a), y = canonicalVersion(b);
  if (!x || !y) return compareVersions(a, b);
  for (let i = 0; i < 3; i++) if (x.triple[i] !== y.triple[i]) return x.triple[i] > y.triple[i] ? 1 : -1;
  if (x.build != null && y.build != null && x.build !== y.build) return x.build > y.build ? 1 : -1;
  return 0;
}
/** 「latest 是否比 installed 新」（决定是否提示升级）。 */
function isNewerVersion(latest, installed) {
  if (!latest || !installed) return false;
  return compareRelease(latest, installed) > 0;
}

// 已装版本（2026-12-05 反馈 #180：员工助手已自升到 7.11.122，HUB-H 仍按旧版本判断）。
// 卸载登记可能有多份（每台机器一份、每个用户一份），员工助手自己升级后旧的那份不一定改，
// 原来「找到第一份就用」会一直读到旧号。现在：
// ① 三处卸载登记都读，取最高；② 再读主程序文件自带的版本号——这是磁盘上真正在跑的那份，最不会过期；
// 主程序版本比登记新时以它为准；主版本号和登记对不上（读到的不像员工助手自己的版本）时不采用。
const UNINSTALL_KEYS = ['HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\UniAssistant',
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\UniAssistant', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\UniAssistant'];
const REGISTRY_CACHE_MS = 60 * 1000;
let registryCache = { at: 0, list: null, pending: null };
function queryRegistryVersions(execFile) {
  const one = key => new Promise(resolve => {
    try {
      execFile('reg', ['query', key, '/v', 'DisplayVersion'], { windowsHide: true, timeout: 5000 }, (error, stdout) => {
        const m = !error && /DisplayVersion\s+REG_SZ\s+(\S+)/.exec(String(stdout || ''));
        resolve(m ? m[1] : '');
      });
    } catch { resolve(''); }
  });
  return Promise.all(UNINSTALL_KEYS.map(one)).then(list => list.filter(Boolean));
}
function readRegistryVersions({ execFile, query = queryRegistryVersions, now = Date.now } = {}) {
  if (execFile) return queryRegistryVersions(execFile);
  if (registryCache.list && now() - registryCache.at < REGISTRY_CACHE_MS) return Promise.resolve(registryCache.list);
  if (!registryCache.pending) {
    registryCache.pending = Promise.resolve().then(() => query(require('node:child_process').execFile))
      .then(list => { registryCache = { at: now(), list, pending: null }; return list; })
      .catch(() => { registryCache.pending = null; return []; });
  }
  return registryCache.pending;
}
// 主程序文件版本：PowerShell 读 VersionInfo（隐藏窗口、不读用户配置，路径经环境变量传，不拼进命令行）。先 FileVersion（带构建号）后 ProductVersion。
const FILE_VERSION_SCRIPT = "$ErrorActionPreference='SilentlyContinue'; $v=(Get-Item -LiteralPath $env:WECLAW_EXE).VersionInfo; [Console]::Out.Write(\"$($v.FileVersion)|$($v.ProductVersion)\")";
function runFileVersionScript(exe, execFile = require('node:child_process').execFile) {
  return new Promise(resolve => {
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', FILE_VERSION_SCRIPT],
        { windowsHide: true, timeout: 10000, encoding: 'utf8', env: { ...process.env, WECLAW_EXE: exe } }, (_error, stdout) => resolve(String(stdout || '')));
    } catch { resolve(''); }
  });
}
/**
 * "FileVersion|ProductVersion" → 与登记同一写法：有构建号给「三段-构建号」（7.11.100-1130.1 → 7.11.100-1130），
 * 只有四段数字给前三段（7.11.100.1 → 7.11.100）。都读不出返回空串。纯函数，单测用。
 */
function normalizeFileVersion(text) {
  const parsed = String(text || '').split('|').map(x => canonicalVersion(x.trim().replace(/,\s*/g, '.')));
  const pick = parsed.find(c => c && c.build != null) || parsed.find(c => c && c.triple.some(n => n > 0));
  return pick ? pick.triple.join('.') + (pick.build != null ? '-' + pick.build : '') : '';
}
// 文件没变（大小与修改时间相同）就不重读；读失败或超时的空结果 10 分钟后再试，不一直记着空值。
const FILE_VERSION_EMPTY_RETRY_MS = 10 * 60 * 1000;
let fileVersionCache = { key: '', version: '', at: 0 };
async function readFileVersion(exe, { stat = fs.statSync, query = runFileVersionScript, platform = process.platform, now = Date.now } = {}) {
  if (!exe || platform !== 'win32') return '';
  let key = '';
  try { const st = stat(exe); key = `${exe}|${st.size}|${st.mtimeMs}`; } catch { return ''; }
  if (fileVersionCache.key === key && (fileVersionCache.version || now() - fileVersionCache.at < FILE_VERSION_EMPTY_RETRY_MS)) return fileVersionCache.version;
  const version = normalizeFileVersion(await Promise.resolve(query(exe)).catch(() => ''));
  fileVersionCache = { key, version, at: now() };
  return version;
}
/** 多处来源合成一个已装版本。纯函数，单测用。返回 { version, source }。 */
function pickInstalledVersion(registry = [], fileVersion = '') {
  const reg = registry.filter(Boolean).reduce((best, v) => (!best || compareRelease(v, best) > 0 ? v : best), '');
  const file = canonicalVersion(fileVersion), regC = canonicalVersion(reg);
  // 兜底：主版本号对不上（读到的可能是别的组件或外壳的版本）就不信文件版本
  const fileUsable = !!file && (!regC || file.triple[0] === regC.triple[0]);
  if (fileUsable && (!reg || compareRelease(fileVersion, reg) > 0)) return { version: fileVersion, source: 'file' };
  return { version: reg, source: reg ? 'registry' : '' };
}
/** 已装版本：卸载登记（取最高）+ 主程序文件版本，见上。exe 不传时只看登记。 */
async function readInstalledVersion({ exe = '', execFile, readFile = readFileVersion } = {}) {
  const [registry, fileVersion] = await Promise.all([
    readRegistryVersions(execFile ? { execFile } : {}).catch(() => []),
    exe ? Promise.resolve(readFile(exe)).catch(() => '') : '',
  ]);
  return pickInstalledVersion(registry, fileVersion).version;
}
/** 测试用：清掉版本缓存。 */
function resetFileVersionCache() { fileVersionCache = { key: '', version: '', at: 0 }; registryCache = { at: 0, list: null, pending: null }; }

/** 「试一次」：按员工助手同样的方式（OpenAI 兼容、流式）经 HUB-H 代理发一句话，量首字和总耗时。 */
async function probeModel({ fetchImpl = fetch, port, key, model, now = () => Date.now(), timeoutMs = 60000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const t0 = now();
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, stream: true, max_tokens: 16, messages: [{ role: 'user', content: '只回复两个字：收到' }] }) });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let reason = text; try { reason = JSON.parse(text)?.error?.message || text; } catch { /* 不是 JSON 就原样给 */ }
      throw new Error(String(reason || `HUB-H 代理返回 HTTP ${res.status}`).split(/\r?\n/)[0].slice(0, 120));
    }
    let first = -1, reply = '', buf = '';
    const decoder = new TextDecoder();
    let done = false;
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (/^data:\s*\[DONE\]$/.test(line)) { done = true; break; }
        if (!line.startsWith('data:')) continue;
        try {
          const delta = JSON.parse(line.slice(5)).choices?.[0]?.delta || {};
          const piece = delta.content || delta.reasoning_content || '';
          if (piece && first < 0) first = now() - t0;
          reply += delta.content || '';
        } catch { /* 心跳或非 JSON 行 */ }
      }
      if (done) break; // 收到结束标记就不再等连接关闭（for await 的 break 会关掉响应体）
    }
    return { ok: first >= 0, firstTokenMs: Math.max(0, first), totalMs: now() - t0, model, reply: reply.trim().slice(0, 40) };
  } catch (error) {
    return { ok: false, model, totalMs: now() - t0, error: error.name === 'AbortError' ? `超过 ${Math.round(timeoutMs / 1000)} 秒没有回应` : error.message };
  } finally { clearTimeout(timer); }
}

module.exports = { PROVIDER_ID, PROVIDER_NAME, GATEWAY_PROVIDER_NAME, PIN_PERSONAL, noPermission, codeagentMissing, pickRoute, pickGatewaySource, routeFields, INSTALL_CACHE_FILE, setInstallCacheDir, installCachePath, readCachedInstall, writeCachedInstall, installPaths, findInstall, locateInstall, installCandidates, resetLocated, EXE_NAME, LOCATE_SCRIPT, readState, writeState, statePath,
  apiKey, providerModels, buildProvider, findAgentBase, describeLinked, readLinked, readProvider, matchesExpected, applyProvider, toggleProvider, removeProvider,
  readModels, readHealth, compareVersions, compareRelease, canonicalVersion, isNewerVersion, readRegistryVersions, upgradeCacheDir, findDownloadedInstaller, readInstalledVersion, readFileVersion, normalizeFileVersion, pickInstalledVersion, resetFileVersionCache, probeModel };
