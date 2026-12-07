'use strict';
// Codex 自有接口的 chat 协议转换（RSI r1-b，Issue #149 / #197）。
// Codex 0.167 起（本机实测 0.171 同样）删掉了 wire_api = "chat"：配置里写 chat，Codex 读配置就报错退出（「每次都失败」）；
// 写 responses，只认 /chat/completions 的接口（公司内多数 OpenAI 兼容接口、部分网关）回 404 / 504。
// 这里在 Hub 主进程里起一个只听 127.0.0.1 的小转换口：Codex 照常发 /v1/responses，转换口用公司反代那套已在真机跑通的
// Codex 适配（core/company-proxy/adapters.mjs createCodexAdapter）改写成 /chat/completions 发给用户填的接口，
// 再把 chat 的流式回答改写回 responses 事件。Key 由 Codex 放在请求头里带来，转换口原样转发、不落盘、不记日志。
// 每个接口地址分到一个随机路由号，路由号之外的路径一律 404，本机其他程序不能借它访问任意地址。
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Readable } = require('node:stream');

const HOST = '127.0.0.1';
const MAX_BODY = 64 * 1024 * 1024;
let server = null, origin = '', starting = null, adapterLoad = null, lastError = '';
const routes = new Map(); // 路由号 -> { baseURL }
const idOf = new Map(); // 接口地址 -> 路由号

// 打包后 .mjs 在 app.asar.unpacked（package.json asarUnpack 已含 core/company-proxy/**）。
const moduleUrl = name => pathToFileURL(path.join(__dirname, 'company-proxy', name).replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')).href;
// Codex 适配（请求与流式回答的改写）复用公司反代；system 合并、流的规整复用 API 网关那一套（gateway-provider.mjs），不另写。
function loadAdapter() {
  adapterLoad ||= Promise.all([import(moduleUrl('adapters.mjs')), import(moduleUrl('gateway-provider.mjs'))]).then(([a, g]) => ({
    adapter: a.createCodexAdapter({
      defaultModel: '',
      // 自有接口：模型名按用户填的原样发，不套公司模型目录。
      resolve: name => String(name || ''),
      maxReasoningBytes: 8 * 1024 * 1024, // 思考内容回放缓存：单个 Hub 进程内共用，8 MB 足够几百轮
      keepImages: true, // 自有接口多是 OpenAI 兼容接口，图片按 chat 的 image_url 发；接口不收图时由它自己报错
      // 自有接口常回别名或不回模型名：流里的模型名由 normalizeStream 统一改成请求名，不再强校。
      requireUpstreamModel: false,
      failureWho: '自有接口',
    }),
    systemFirst: g.systemFirst,
    normalizeStream: g.normalizeStream,
  })).catch(error => { adapterLoad = null; throw error; });
  return adapterLoad;
}

function ready() { return !!origin; }

function ensure() {
  if (origin) return Promise.resolve(origin);
  if (starting) return starting;
  starting = new Promise((resolve, reject) => {
    const s = http.createServer((req, res) => { handle(req, res).catch(error => fail(res, 502, `Hub 的 chat 协议转换出错：${scrub(error?.message || error)}`)); });
    s.keepAliveTimeout = 65_000;
    s.headersTimeout = 70_000;
    s.requestTimeout = 0; // 长回答不按 Node 默认的 5 分钟切断
    s.once('error', error => { starting = null; reject(error); });
    s.listen(0, HOST, () => { server = s; origin = `http://${HOST}:${s.address().port}`; s.unref(); resolve(origin); });
  });
  return starting;
}

function normalizeBase(baseURL) { return String(baseURL || '').trim().replace(/\/+$/, ''); }

// 启动会话前用：等转换口就绪，最多 timeoutMs；起不来不抛，留到写配置时给一句带原因的人话（baseUrlFor）。
function prepare(timeoutMs = 10_000) {
  if (origin) return Promise.resolve(origin);
  let timer;
  return Promise.race([ensure(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${Math.round(timeoutMs / 1000)} 秒内没起来`)), timeoutMs); })])
    .catch(error => { lastError = error?.code || error?.message || String(error); return ''; })
    .finally(() => clearTimeout(timer));
}

// 给这个接口地址一个 Codex 用的 base_url（调用方先 await prepare() / ensure()）。
function baseUrlFor(baseURL) {
  if (!origin) throw Object.assign(new Error(`Codex 的 chat 协议转换没能启动${lastError ? `（${lastError}）` : ''}，会话没有启动。请重开 Hub 后再试；接口支持 responses 协议的话，也可以到「设置 → 自有 API → Codex」把协议改回 responses。`), { code: 'CODEX_CHAT_BRIDGE_NOT_READY' });
  const base = normalizeBase(baseURL);
  if (!/^https?:\/\//i.test(base)) throw new Error('接口地址必须是完整的 HTTP 或 HTTPS 地址');
  let id = idOf.get(base);
  if (!id) { id = crypto.randomBytes(12).toString('hex'); idOf.set(base, id); routes.set(id, { baseURL: base }); }
  return `${origin}/c/${id}/v1`;
}

// 这次启动可能走 chat 协议（启动会话前据此先把转换口起好）：全局协议是 chat；按「API 账号」启动或恢复
// （协议取自账号本身，见 core/cli-api-profiles.js prepareLaunch）；或设置里任一 Codex 账号 / 保留的自有接口是 chat。
// 宁可多起一个只听本机的空闲转换口，也不让第一次启动失败。
function wanted(config, opts = {}) {
  if (config && config.codexApiWireApi === 'chat') return true;
  if (opts && (opts.cliApiProfileId || opts.cliApiRevision)) return true;
  try {
    const c = require('./hub-config').readConfigJsonForUpdate()?.providers?.codex || {};
    return c.wire_api === 'chat' || c.own_api?.wire_api === 'chat'
      || (Array.isArray(c.api_profiles) && c.api_profiles.some(p => p && (p.wireApi === 'chat' || p.wire_api === 'chat')));
  } catch { return false; }
}

function fail(res, status, message) {
  if (res.headersSent) { try { res.destroy(); } catch { /* gone */ } return; }
  const body = JSON.stringify({ error: { type: 'api_error', message } });
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, over = false;
    req.on('data', c => { if (over) return; size += c.length; if (size > MAX_BODY) { over = true; chunks.length = 0; } else chunks.push(c); });
    req.on('end', () => (over
      ? reject(Object.assign(new Error('请求超过 64 MB（多半是一次贴了太多大图），请减少图片后重试'), { status: 413 }))
      : resolve(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

function forwardHeaders(req, accept) {
  const out = { 'content-type': 'application/json', accept };
  if (req.headers.authorization) out.authorization = req.headers.authorization;
  return out;
}

// 发往用户填的接口：Hub 主进程里用 Electron 专用分区的 fetch（Chromium 网络栈，认 Windows 证书库里的公司自签根证书）；
// 单测等纯 Node 环境退回全局 fetch。重定向一律不跟（Key 不能被带去别的地址）。
// 代理一律直连：与 session-manager「Codex API 模式必须直连，否则代理 60s idle 切长任务」的约定一致（以前 Codex 直连时就清掉代理变量），
// 所以用一个专用的内存分区并 setProxy({ mode: 'direct' })；证书仍走 Chromium 的 Windows 证书库。
let directSession = null;
function bridgeSession() {
  directSession ||= (async () => {
    const { session, app } = require('electron');
    if (!session || typeof session.fromPartition !== 'function' || !app?.isReady?.()) return null;
    const ses = session.fromPartition('codex-chat-bridge');
    if (typeof ses.fetch !== 'function') return null;
    await ses.setProxy({ mode: 'direct' });
    return ses;
  })().catch(() => null).then(ses => { if (!ses) directSession = null; return ses; });
  return directSession;
}
async function upstreamFetch(url, init) {
  let ses = null;
  try { ses = await bridgeSession(); } catch { /* 不在 Electron 里 */ }
  return ses ? ses.fetch(url, { ...init, redirect: 'error' }) : globalThis.fetch(url, { ...init, redirect: 'error' });
}

// 报错正文只留短摘要：去掉 HTML 标签、Key 和令牌样子的串。
function scrub(text) {
  return String(text || '').replace(/<[^>]*>/g, ' ').replace(/(Bearer\s+)\S+/gi, '$1…')
    .replace(/\b(sk|ak|key|token)([-_])[A-Za-z0-9_-]{8,}/gi, '$1$2…')
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, '…') // 无前缀的长串（十六进制 / Base64 类 Key）
    .replace(/\s+/g, ' ').trim().slice(0, 300);
}

async function send(res, response) {
  const headers = {};
  response.headers.forEach((v, k) => { if (!['content-length', 'content-encoding', 'transfer-encoding', 'connection'].includes(k)) headers[k] = v; });
  res.writeHead(response.status, headers);
  if (!response.body) return res.end();
  const stream = Readable.fromWeb(response.body);
  res.on('close', () => stream.destroy());
  stream.on('error', () => { try { res.destroy(); } catch { /* gone */ } });
  stream.pipe(res);
}

async function handle(req, res, { fetchImpl = upstreamFetch } = {}) {
  const url = new URL(req.url, origin || 'http://127.0.0.1');
  const m = /^\/c\/([0-9a-f]{24})\/v1(\/.*)$/.exec(url.pathname);
  const route = m && routes.get(m[1]);
  if (!route) return fail(res, 404, 'not found');
  const rest = m[2];
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableFinished) controller.abort(); });
  if (req.method === 'GET' && rest === '/models') {
    const r = await fetchImpl(route.baseURL + '/models', { headers: forwardHeaders(req, 'application/json'), signal: controller.signal }).catch(() => null);
    if (!r) return fail(res, 502, `自有接口连不上：${route.baseURL}`);
    if (!r.ok) return fail(res, r.status, `自有接口回 HTTP ${r.status}：${scrub(await r.text().catch(() => '')) || '无正文'}`);
    return send(res, r);
  }
  if (req.method !== 'POST' || rest !== '/responses') return fail(res, 404, 'Codex 经 chat 协议转换时只支持 /responses');
  let body;
  try { body = JSON.parse(await readBody(req)); }
  catch (error) { return fail(res, error.status || 400, error.status ? error.message : '请求不是有效的 JSON'); }
  const { adapter, systemFirst, normalizeStream } = await loadAdapter();
  let converted;
  try { converted = adapter.convertRequest(body); }
  catch (error) { return fail(res, error.status || 422, `这条请求无法转成 chat 协议：${scrub(error.message)}`); }
  // 思考档（2026-12-07）：标准字段 reasoning_effort 照发，用户在 Codex 里调的档位才生效；公司上游专用的 thinking 开关不发。
  // 接口不认 reasoning_effort（回 400 / 422 说未知字段）时记住这个接口，当场去掉重发一次，之后都不再发。上游自己给的思考内容照常回放。
  delete converted.thinking;
  if (noEffortRoutes.has(route.baseURL)) delete converted.reasoning_effort;
  // 没有工具时不发工具开关（部分接口见到 tool_choice 却没有 tools 会回 400）。
  if (!Array.isArray(converted.tools) || !converted.tools.length) { delete converted.tools; delete converted.tool_choice; delete converted.parallel_tool_calls; }
  // Codex 的 instructions 加 developer 消息会转成多条 system：Qwen 等模板只认开头一条，合并成一条放最前。
  const upstream = { ...converted, messages: systemFirst(converted.messages), stream: true };
  let response;
  const post = payload => fetchImpl(route.baseURL + '/chat/completions', { method: 'POST', headers: forwardHeaders(req, 'text/event-stream'), body: JSON.stringify(payload), signal: controller.signal });
  try {
    response = await post(upstream);
    if (!response.ok && 'reasoning_effort' in upstream && (response.status === 400 || response.status === 422)) {
      const text = await response.text().catch(() => '');
      if (EFFORT_REJECTED.test(text)) {
        delete upstream.reasoning_effort;
        response = await post(upstream);
        // 去掉后成功才记住这个接口不认 reasoning_effort；别的原因的 400 不会永久关掉调档。
        if (response.ok) noEffortRoutes.add(route.baseURL);
      } else response = new Response(text, { status: response.status, headers: response.headers });
    }
  } catch (error) {
    if (controller.signal.aborted) return undefined;
    return fail(res, 502, `自有接口连不上：${route.baseURL}/chat/completions（${scrub(error?.cause?.code || error?.message || error)}）`);
  }
  if (!response.ok) {
    // 上游的状态码原样交回（Codex 按它决定要不要重试），正文换成短摘要，Codex 里能看到真实原因。
    const text = await response.text().catch(() => '');
    return fail(res, response.status, `自有接口回 HTTP ${response.status}：${scrub(text) || '无正文'}`);
  }
  const ct = response.headers.get('content-type') || '';
  if (!ct.includes('text/event-stream')) {
    const text = await response.text().catch(() => '');
    return fail(res, 502, `自有接口没有按流式返回（content-type: ${ct || '无'}）：${scrub(text)}`);
  }
  // 流里的模型名统一成请求名（接口常回别名），reasoning 字段规整成 reasoning_content。
  const normalized = new Response(normalizeStream(response.body, body.model, { thinkHint: false }), { status: response.status, headers: response.headers });
  return send(res, await adapter.convertResponse(normalized, { signal: controller.signal, request: body }));
}

// 不认 reasoning_effort 的接口（按接口地址记，Hub 运行期间有效）与这类报错的特征。
const noEffortRoutes = new Set();
const EFFORT_REJECTED = /reasoning_effort|unknown (?:field|parameter)|unrecognized|extra_forbidden|not (?:permitted|supported)|additional properties/i;

function stop() {
  const s = server; server = null; origin = ''; starting = null; routes.clear(); idOf.clear();
  return new Promise(resolve => (s ? s.close(() => resolve()) : resolve()));
}

module.exports = { ensure, prepare, ready, baseUrlFor, wanted, stop, _handle: handle };
