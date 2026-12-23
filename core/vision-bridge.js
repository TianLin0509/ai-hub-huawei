'use strict';
// 读图转述（Issue #924 #906 #167）：公司模型大多不能看图。用户在走公司模型代理的会话（Claude Code / Codex / DSH）里贴图时，
// 先把图交给一个能看图的公司侧模型转成文字（图中文字逐字转录 + 画面描述），再把这段文字接在用户原话后面交给当前模型。
//
// 只在这些条件同时满足时才做事，其余一律原样放行（不用这个功能时零开销：只做一次正则匹配）：
//   1. 会话走本机公司模型代理（companyRoute=proxy）：公司上游，或部门 API 网关（默认源、公司内网地址）；
//   2. 消息里有本机存在的图片路径（Hub 粘贴 / 拖入的图片就是以路径插进输入框的）；
//   3. 当前模型看不了图（公司上游一律按看不了：代理把图片换成占位文字；网关按模型名判断）。
// 看图模型自动选：账号模型目录里声明能收图片的、已知的 CodeAgent 看图模型、网关目录里声明看图能力的；用过成功的优先，失败的 10 分钟内不再试。
// 隐私：图片和转出的文字只经本机代理发给公司上游或部门网关（公司内网），不发给自有接口或第三方 API 源；不写日志（日志只记模型名、耗时、成败）。
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DESCRIBE_TIMEOUT_MS = 90 * 1000;
// 一条消息读图的总预算（不论几张图、试几个模型）：到点就按失败照常发出，不让发送卡更久。
const MESSAGE_BUDGET_MS = 90 * 1000;
const FAIL_COOLDOWN_MS = 10 * 60 * 1000;
// CodeAgent 自己的看图位用的模型（账号目录里未必列出；2026-12-10 绿区真机实测见交付记录）。
const KNOWN_COMPANY_VISION = ['Qwen3.6-27B-CodeAgent-VL'];
// 看图模型的名字特征（-VL、VL-xxx、-Vision）；与 core/company-proxy/server.mjs VISION_MODEL 一致。
// 名字带 VL 但其实是向量、重排、生图、语音的（qwen3-vl-embedding-8b 之类）不算：非对话类别与网关目录同一套规则（api-gateway-catalog nonChatKind）。
const VISION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}(?:-VL|-vl|VL-[A-Za-z0-9._-]+|-Vision|-vision)(?:-[A-Za-z0-9._]+)*$/;
const nonChat = id => !!require('./api-gateway-catalog').nonChatKind(id);
const VISION_NAME = { test: name => VISION_NAME_RE.test(String(name || '')) && !nonChat(name) };
const BRIDGE_KINDS = new Set(['claude', 'codex', 'deepseek-acp']);
// Qwen / Kimi / pi / OpenCode 走公司线路时没有 companyRoute 标记（Issue #191 统一图片）：线路记在模型名前缀上
// （pi 是 company-proxy/，其余是 hub-company/），卡片只报裸模型名时看 acpProfileId 是否为 <kind>:company。
const CLI_KINDS = new Set(['qwen', 'kimi', 'pi', 'opencode']);
// 按后端精确认前缀（复审 P2-1）：pi 的公司线路叫 company-proxy，其余三个叫 hub-company。
const companyProviderOf = kind => (kind === 'pi' ? 'company-proxy' : 'hub-company');
// 公司线路上能把原图直接交给模型的后端：CLI 已声明多模态模型能收图、反代也保留图片。只有这些后端遇到目录声明能看图的模型才直发，
// 其余一律先读图转述（宁可看文字版，也不发一张模型收不到的图）。
// Qwen、OpenCode、DSH 的声明字段在本机查不实（没装或宿主未公开），声明错了可能起不来，暂只转述。
const DIRECT_KINDS = new Set(['codex', 'claude', 'pi', 'kimi']);
const SYSTEM = [
  '你是读图助手。另一个看不见图片的模型要根据你的文字回答用户，所以请把图片内容完整、准确地转成文字。',
  '1. 先逐字转录图中所有可见文字（保留原有换行；表格用 Markdown 表格；代码、命令、日志、报错原样放进代码块）。',
  '2. 再用 3–8 句描述画面：图片类型（截图、照片、图表、界面、手写等）、整体布局、关键元素与位置、颜色、数字、高亮或异常之处。',
  '3. 只写看到的内容，看不清的写「看不清」，不猜测，不回答用户的问题，不加开场白。',
].join('\n');

const deps = {
  client: () => require('./feature-runtime/client'),
  dataDir: () => require('./data-dir').getHubDataDir(),
  companyCatalog: dataDir => { try { return require('./company-proxy/model-catalog.cjs').readCache(dataDir); } catch { return null; } },
  gateway: () => require('./api-gateway'),
  gatewayCatalog: () => require('./api-gateway-catalog'),
  // 设置里停用了默认 API 源：读图也不用它。
  sourceEnabled: dataDir => { try { return require('./api-sources').get(dataDir, 'default')?.enabled !== false; } catch { return true; } },
  hubConfig: () => { try { return require('./hub-config').getConfig(); } catch { return null; } },
  companyReady: () => { try { return require('./feature-agent-choice').proxyStatus()?.state === 'running'; } catch { return false; } },
  readFile: file => fs.readFileSync(file),
  stat: file => fs.statSync(file),
  now: () => Date.now(),
  log: () => {},
};
const memory = { good: null, failed: new Map() };
function configure(next = {}) { Object.assign(deps, next); }
function reset() { memory.good = null; memory.failed.clear(); }

// 消息里的图片路径（带引号或不带；只认本机存在的文件）。
function imagePathsIn(text) {
  const raw = String(text || '');
  if (!/\.(png|jpe?g|webp|gif)/i.test(raw)) return [];
  const pattern = /"([A-Za-z]:[\\/][^"\r\n]+\.(?:png|jpe?g|webp|gif))"|([A-Za-z]:[\\/](?:[^\\/:*?"<>|\r\n\s]+[\\/])*[^\\/:*?"<>|\r\n\s]+\.(?:png|jpe?g|webp|gif))(?![A-Za-z0-9])/gi;
  const out = [];
  for (const m of raw.matchAll(pattern)) {
    const file = m[1] || m[2];
    if (out.includes(file)) continue;
    try { if (deps.stat(file).isFile()) out.push(file); } catch { /* 不存在：当普通文字 */ }
  }
  return out;
}

const baseKind = kind => String(kind || '').replace(/-resume$/, '');
// 网关地址是否在公司内网：http(s)，且是公司域名（与考勤、论坛同源：core/company-domain.js DEFAULT_DOMAIN）或私网 IPv4。第三方地址不发图片和描述。
function corpDomain() {
  try { return String(require('./company-domain').DEFAULT_DOMAIN || '').toLowerCase(); } catch { return ''; }
}
function privateIPv4(host) {
  if (!net.isIPv4(host)) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}
function intranetUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  const corp = corpDomain();
  return (!!corp && (host === corp || host.endsWith('.' + corp))) || privateIPv4(host);
}
function gatewayView() {
  try {
    const g = deps.gateway(); const dataDir = deps.dataDir();
    if (!deps.sourceEnabled(dataDir)) return null;
    const view = g.read(g.scope ? g.scope(dataDir, 'default') : dataDir);
    return view && view.keySet && intranetUrl(view.baseURL) ? view : null;
  } catch { return null; }
}

function companySeesImages(model) {
  if (!model) return false;
  try {
    const mc = require('./company-proxy/model-catalog.cjs');
    return mc.seesImages(mc.unionModels(deps.companyCatalog(deps.dataDir())), model);
  } catch { return false; }
}
// 这个会话要不要转述；返回 null（不管）或 { upstream: 'company'|'gateway', model }。
// Qwen / Kimi / pi / OpenCode：是公司线路（不是网关上游、自有接口、套餐、自带登录）就返回去掉线路前缀的模型名，否则 null。
function cliCompanyModel(session) {
  const kind = baseKind(session.kind);
  let raw = '';
  try { raw = String(require('./session-capabilities').sessionModelId(session) || '').trim(); } catch { raw = ''; }
  const at = raw.indexOf('/');
  const provider = at > 0 ? raw.slice(0, at) : '';
  const model = at > 0 ? raw.slice(at + 1) : raw;
  const company = provider ? provider === companyProviderOf(kind) : String(session.acpProfileId || '') === `${kind}:company`;
  if (!company) return null;
  const config = deps.hubConfig();
  if (!config || !config.companyCli) return null;
  if (config.dshBackend === 'proxy' && config.dshUpstream === 'gateway') return null; // 这几个后端走网关上游时行为不变
  return model;
}
function sessionRoute(session) {
  if (session && CLI_KINDS.has(baseKind(session.kind))) {
    const model = cliCompanyModel(session);
    if (model === null) return null;
    if (DIRECT_KINDS.has(baseKind(session.kind)) && companySeesImages(model)) return null;
    return { upstream: 'company', model };
  }
  if (!session || session.companyRoute !== 'proxy' || !BRIDGE_KINDS.has(baseKind(session.kind))) return null;
  const gateway = session.companyUpstream === 'gateway';
  if (gateway && session.companyGatewayId && session.companyGatewayId !== 'default') return null; // 命名 API 源可能在公司外
  let model = '';
  try { model = require('./session-capabilities').sessionModelId(session) || ''; } catch { model = ''; }
  // 已接通直发的后端选了目录声明能收图片的公司模型：反代把原图交给模型（Issue #191），不再先转述。
  if (!gateway && DIRECT_KINDS.has(baseKind(session.kind)) && companySeesImages(model)) return null;
  if (gateway) {
    if (!gatewayView()) return null;
    if (VISION_NAME.test(model) || gatewayVisionModels().includes(model)) return null; // 网关上本来就是看图模型
  }
  return { upstream: gateway ? 'gateway' : 'company', model };
}

// 网关公开目录里声明看图能力的对话模型（名字、标签或说明里带视觉 / VL / 多模态），且这个 key 能用。
// 非对话模型（向量、生图等：设置页归进 nonChatModels、目录标 chat:false、或名字是这类）不算。
function gatewayVisionModels() {
  const view = gatewayView();
  if (!view) return [];
  const skip = new Set((view.nonChatModels || []).map(x => x?.id));
  const usable = new Set([...(view.models || []), ...(view.customModels || [])].filter(id => id && !skip.has(id) && !nonChat(id)));
  let listed = [];
  try {
    const g = deps.gateway();
    const cat = deps.gatewayCatalog();
    const cached = cat.cached ? cat.cached(g.cacheRoot(deps.dataDir()), view.baseURL) : null;
    listed = (cached?.models || []).filter(m => m && m.chat !== false).filter(m => /vision|视觉|看图|图像理解|多模态|multimodal/i.test(`${m.tags || ''} ${m.description || ''}`) || VISION_NAME.test(m.id || '')).map(m => m.id);
  } catch { listed = []; }
  return [...new Set([...listed, ...[...usable].filter(id => VISION_NAME.test(id))])].filter(id => usable.has(id));
}

// 候选看图模型（按顺序试）：[{ source, model }]。会话走哪条线就先试哪条线。
function candidates(prefer = 'company') {
  const company = [];
  if (deps.companyReady()) {
    const cache = deps.companyCatalog(deps.dataDir());
    for (const acct of Object.values(cache?.accounts || {})) for (const m of acct?.models || []) if (m && m.textOnly === false && m.id) company.push(m.id);
    for (const id of KNOWN_COMPANY_VISION) company.push(id);
  }
  const list = [...new Set(company)].map(model => ({ source: 'company', model }));
  const gw = gatewayVisionModels().map(model => ({ source: 'gateway', model }));
  const ordered = prefer === 'gateway' ? [...gw, ...list] : [...list, ...gw];
  const now = deps.now();
  const fresh = ordered.filter(c => !(memory.failed.get(`${c.source}:${c.model}`) > now));
  if (memory.good) {
    const i = fresh.findIndex(c => c.source === memory.good.source && c.model === memory.good.model);
    if (i > 0) fresh.unshift(fresh.splice(i, 1)[0]);
  }
  return fresh;
}

function dataUrl(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  const size = deps.stat(file).size;
  if (size > MAX_IMAGE_BYTES) throw Object.assign(new Error(`图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MB`), { code: 'too-large' });
  return `data:${MIME[ext] || 'image/png'};base64,${deps.readFile(file).toString('base64')}`;
}

// 让一个看图模型描述一张图。返回 { ok, text, model, source } 或 { ok:false, kind, message }。
async function describeOne({ file, question, candidate, signal, timeoutMs = DESCRIBE_TIMEOUT_MS }) {
  const client = deps.client();
  let route;
  try { route = await client.routeFor({ source: candidate.source, model: '', feature: 'vision', signal, noWait: true }); }
  catch (e) { return { ok: false, kind: 'proxy', message: e?.message || '本机模型代理没有启动' }; }
  const content = [{ type: 'text', text: question ? `用户随图提的问题（只用来判断哪些细节重要，不要回答它）：${question}` : '请把这张图转成文字。' },
    { type: 'image_url', image_url: { url: dataUrl(file) } }];
  try {
    const r = await client.call({ ...route, model: candidate.model, feature: 'vision', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content }],
      maxTokens: 2000, temperature: 0, thinking: false, signal, timeoutMs });
    const text = String(r.content || '').trim();
    if (!text) return { ok: false, kind: 'empty', message: '看图模型没有给出描述' };
    return { ok: true, text, model: candidate.model, source: candidate.source };
  } catch (e) {
    const status = Number(e?.status || 0);
    return { ok: false, kind: e?.featureFailure || (status ? `http-${status}` : 'other'), status, message: String(e?.message || '').slice(0, 200) };
  }
}

function shortQuestion(text, files) {
  let q = String(text || '');
  for (const f of files) q = q.split(`"${f}"`).join('').split(f).join('');
  return q.replace(/\s+/g, ' ').trim().slice(0, 500);
}
function modelLabel(model) { return String(model || '').replace(/-CodeAgent/i, ''); }

// 把转述拼进消息：原话不动（图片路径保留，模型需要文件位置时仍可用），后面接转述块。
function bridgedText(text, items, model) {
  const blocks = items.map((it, i) => `--- 图片 ${i + 1}：${path.basename(it.file)} ---\n${it.text}`);
  return `${text}\n\n[读图转述] 下面是 ${modelLabel(model)} 把图片转成的文字，请据此回答，不必再打开图片文件：\n${blocks.join('\n\n')}`;
}

// 发送前调用：返回 { text, note } 表示改写后的消息与一行说明；返回 null 表示原样发送。
// notify(progressPayload) 在开始读图时调一次（界面显示「正在读图」）；失败不抛错，返回 { text: 原文, failure } 让消息照常发出。
async function prepare(request = {}, session, { notify = () => {}, signal } = {}) {
  const text = typeof request.text === 'string' ? request.text : '';
  if (!text || text.trimStart().startsWith('/')) return null;
  const files = imagePathsIn(text);
  if (!files.length) return null;
  const route = sessionRoute(session);
  if (!route) return null;
  const list = candidates(route.upstream);
  const shown = files.slice(0, MAX_IMAGES);
  if (!list.length) {
    if (route.upstream === 'company' && !deps.companyReady()) return { text, failure: { kind: 'proxy', message: failureMessage({ kind: 'proxy', message: '公司模型还在准备' }) } };
    return { text, failure: { kind: 'no-model', message: noModelMessage() } };
  }
  notify({ phase: 'start', count: shown.length, model: modelLabel(list[0].model) });
  const question = shortQuestion(text, files);
  const items = [];
  let used = null, lastFailure = null;
  const deadline = deps.now() + MESSAGE_BUDGET_MS;
  for (const file of shown) {
    let done = null;
    for (const candidate of used ? [used, ...list.filter(c => c !== used)] : list) {
      if (memory.failed.get(`${candidate.source}:${candidate.model}`) > deps.now()) continue;
      const left = deadline - deps.now();
      if (signal?.aborted) { lastFailure = { kind: 'aborted', message: '' }; break; }
      if (left <= 0) { lastFailure = { kind: 'timeout', message: '' }; break; }
      let r;
      try { r = await describeOne({ file, question, candidate, signal, timeoutMs: Math.min(DESCRIBE_TIMEOUT_MS, left) }); }
      catch (e) { r = { ok: false, kind: e?.code || 'other', message: e?.message || '' }; }
      deps.log(`vision-bridge ${candidate.source} ${candidate.model} ${r.ok ? 'ok' : 'fail ' + r.kind}`);
      if (r.ok) { done = r; used = candidate; memory.good = candidate; break; }
      lastFailure = { ...r, model: candidate.model };
      if (r.kind === 'too-large' || r.kind === 'aborted') break;
      // 模型本身不行（不存在、不收图片、不是多模态、没权限）：10 分钟内不再试它；代理没起来、超时、限流、上游 5xx 不记，下次照常试。
      if (/^http-(400|403|404|406|415|422)$/.test(r.kind)) memory.failed.set(`${candidate.source}:${candidate.model}`, deps.now() + FAIL_COOLDOWN_MS);
      if (r.kind === 'proxy') break;
    }
    if (!done) break;
    items.push({ file, text: done.text });
  }
  if (items.length < shown.length) {
    return { text, failure: { kind: lastFailure?.kind || 'other', message: failureMessage(lastFailure) } };
  }
  const extra = files.length > shown.length ? `（一次最多转述 ${MAX_IMAGES} 张，其余 ${files.length - shown.length} 张只按路径发送）` : '';
  return { text: bridgedText(text, items, used.model), model: used.model, source: used.source,
    note: `图片已由 ${modelLabel(used.model)} 转成文字交给当前模型${extra}` };
}

function noModelMessage() {
  return '没找到能看图的公司模型，这条消息只带图片路径发出（当前模型看不到图片内容）。下一步：在 CodeAgent 里确认能用看图模型后重发；还没接过任何 API Key 的，也可以到 Token 页「部门 API」点「添加 API Key」粘贴部门 API key，Hub 会自动用网关上能看图的模型。';
}
function failureMessage(f) {
  if (!f) return noModelMessage();
  if (f.kind === 'too-large') return `图片太大（${f.message}），没有转述，这条消息只带图片路径发出。下一步：截小一点或压缩后重新粘贴。`;
  if (f.kind === 'proxy') return `本机模型代理没准备好（${f.message}），图片没有转述，这条消息只带图片路径发出。下一步：等左下角公司模型就绪后重发。`;
  if (f.kind === 'aborted') return '读图已取消，这条消息只带图片路径发出。';
  if (f.kind === 'timeout') return '看图模型 90 秒内没答完，图片没有转述，这条消息只带图片路径发出。下一步：稍后重发，或把图截小一点。';
  // 公司代理回 403 且说明是没权限（白名单）：重发没用，直接说要找管理员开通哪个模型（2026-12-10 黄区实测）。
  if (f.status === 403 && /无权限|白名单|permission|not allowed|forbidden/i.test(f.message || '')) return `你的号还没有看图模型 ${modelLabel(f.model) || ''} 的使用权限，图片没有转述，这条消息只带图片路径发出。下一步：请管理员给你的号开通这个模型（加入模型白名单）后重发；还没接过任何 API Key 的，也可以到 Token 页「部门 API」点「添加 API Key」粘贴部门 API key，改用网关上能看图的模型。`;
  // 公司上游对非多模态模型回 406（2026-12-10 黄区实测）：这个模型就是看不了图，重发没用。
  if (f.status === 406) return `${modelLabel(f.model) || '这个模型'} 不支持看图，图片没有转述，这条消息只带图片路径发出。下一步：请管理员开通公司的看图模型；还没接过任何 API Key 的，也可以到 Token 页「部门 API」点「添加 API Key」粘贴部门 API key，改用网关上能看图的模型。`;
  if (f.kind === 'login' || f.status === 401) return 'CodeAgent 登录已失效，看图模型用不了，这条消息只带图片路径发出。下一步：重新登录 CodeAgent 后重发。';
  return `看图模型没能读图（${f.message || f.kind}），这条消息只带图片路径发出。下一步：稍后重发；一直不行请在「一键反馈」里说明。`;
}

// 消息里带读图转述块时，给卡片下灰字用的一行说明；没有返回 ''。
// 卡片发送时用：这个会话的模型会自己读原图（已接通直发的后端 + 目录声明能看图的公司模型），不需要「当前模型不读图片」的提示。
function readsImagesDirectly(kind, model) {
  const k = baseKind(kind);
  if (!DIRECT_KINDS.has(k)) return false;
  const raw = String(model || '').trim(), at = raw.indexOf('/');
  if (CLI_KINDS.has(k) && (at <= 0 || raw.slice(0, at) !== companyProviderOf(k))) return false;
  return companySeesImages(at > 0 ? raw.slice(at + 1) : raw);
}
function bridgedNote(text) {
  const m = /\n\[读图转述\] (?:当前模型不能直接看图，)?下面是 (\S+) 把图片转成的文字/.exec(String(text || ''));
  return m ? `图片已由 ${m[1]} 转成文字交给当前模型` : '';
}

module.exports = { bridgedNote, readsImagesDirectly, configure, deps, reset, prepare, imagePathsIn, sessionRoute, candidates, intranetUrl, DIRECT_KINDS, CLI_KINDS, bridgedText, VISION_NAME, KNOWN_COMPANY_VISION, MAX_IMAGES };
