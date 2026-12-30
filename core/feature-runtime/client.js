'use strict';
// 模型代理客户端：经本机公司模型代理（CodeAgent 账号线路）或部门 API 网关（同一个代理，key 带网关后缀）的
// OpenAI 兼容 /v1/chat/completions。和会议字幕同一条路（company-assistant/meeting-caption.js）。
// 代理的 DSH 直通强制流式、丢弃 tool_choice（company-proxy/adapters.mjs），所以这里一律按流式 SSE 解析、不发 tool_choice；
// 返回非流式 JSON 时也兼容。每次请求先向 scheduler 拿并发名额（全局 4 个，字幕优先）。
// 隐私：日志只记功能、模型、时延、状态码，不记提问和回答原文。
const catalog = require('./catalog');
const failure = require('./failure');
const scheduler = require('./scheduler');

// 可注入（单测、隔离冒烟）：route(source, model, feature) → { baseURL, key, model }；fetchImpl；ensureProxy(source)；dataDir()。
const deps = {
  fetchImpl: (...a) => globalThis.fetch(...a),
  dataDir: () => { try { return require('../data-dir').getHubDataDir(); } catch { return ''; } },
  route: null,
  ensureProxy: source => require('../feature-agent-choice').ensureProxy(source),
  log: () => {},
  // 账号模型目录是否已落盘（反代启动后刷新一次）。没落盘时 Hub 只能用内置默认模型，这个号未必有。
  catalogReady: dataDir => {
    try {
      const shared = require('../lan-pool').clientCatalog(dataDir);
      return shared ? shared.length > 0 : !!require('../company-proxy/model-catalog.cjs').readCache(dataDir);
    } catch { return true; }
  },
  catalogWaitMs: 8000,
  // 单测注入了 route 时默认不等目录；要测这段时打开。
  waitCatalogWithInjectedRoute: false,
};
// 默认模型不写死：公司模型、调用方没指定模型时，先等账号模型目录落盘（首次打开时反代就绪后约 1 秒内写出），
// 最多等 catalogWaitMs；等不到再用内置默认（仍有 404 兜底重试）。
// 每个数据目录只等一次：目录一直不落盘（断网、没权限）时记「已等过」，之后的调用不再白等。
const catalogWaited = new Set();
async function waitForCatalog(dataDir, signal) {
  const key = String(dataDir || '');
  if (catalogWaited.has(key)) return deps.catalogReady(dataDir);
  const until = Date.now() + deps.catalogWaitMs;
  while (!deps.catalogReady(dataDir)) {
    if (signal?.aborted) return false;
    if (Date.now() >= until) { catalogWaited.add(key); return false; }
    await new Promise(r => setTimeout(r, 200));
  }
  catalogWaited.add(key);
  return true;
}
function resetCatalogWait() { catalogWaited.clear(); }
function configure(next = {}) { Object.assign(deps, next); }

// 设置页第三格选了另加的 API 源时，这次请求用那个源的 key。各功能只传来源和模型，源编号在这里按设置取。
function gatewayIdFor({ source, model, feature, dataDir }) {
  if (source !== 'gateway' || !model) return '';
  try {
    // 按运行计划取，不直接读存盘的选择：那个来源删了、模型下架时计划已改走别处，同名模型不能再指回去。
    const plan = require('./resolve').resolveRuntime(feature, { dataDir });
    return plan.source === 'gateway' && plan.model === model ? plan.gatewayId || '' : '';
  } catch { return ''; }
}
// gatewayId：调用方已经定好发给哪个源（'' = 部门 API key），就照它，不再按设置重算。
function defaultRoute({ source, model, feature, dataDir, gatewayId }) {
  const proxy = require('../company-model-proxy');
  const r = proxy.dshRoute({ dataDir, sessionId: `feature-${feature}`, model: model || '', gateway: source === 'gateway', gatewayId: gatewayId ?? gatewayIdFor({ source, model, feature, dataDir }) });
  return { baseURL: r.baseURL, key: r.key, model: r.model };
}
// 反代保活：接口调用进行中或最近 10 分钟用过，主进程判断反代是否常驻时算「在用」（main.js companyProxyService isEnabled），
// 免得纯 CodeAgent / 纯网关用户刚被拉起的反代在配置同步时被当成空闲收掉。
const usage = { inflight: 0, lastAt: 0 };
const KEEP_ALIVE_MS = 10 * 60 * 1000;
function inUse(now = Date.now()) { return usage.inflight > 0 || (usage.lastAt > 0 && now - usage.lastAt < KEEP_ALIVE_MS); }
// 拉起反代（首次最长约 90 秒）可被用户取消：取消立即返回 aborted，拉起本身在后台继续（下次直接可用）。
async function ensureProxyCancellable(source, signal) {
  if (signal?.aborted) throw Object.assign(failure.fail('aborted', '已取消'), { userAbort: true });
  const work = Promise.resolve().then(() => deps.ensureProxy(source));
  if (!signal) return work;
  let onAbort;
  const aborted = new Promise((_, reject) => { onAbort = () => reject(Object.assign(failure.fail('aborted', '已取消'), { userAbort: true })); signal.addEventListener('abort', onAbort, { once: true }); });
  work.catch(() => {});
  try { return await Promise.race([work, aborted]); } finally { signal.removeEventListener('abort', onAbort); }
}
async function routeFor({ source, model, feature, signal, noWait = false, gatewayId, dataDir: requestedDir }) {
  usage.lastAt = Date.now();
  try { await ensureProxyCancellable(source, signal); }
  catch (e) { if (e?.featureFailure === 'aborted') throw e; throw failure.fail('proxy', e.message || '本机模型代理没有启动'); }
  const dataDir = requestedDir ?? (typeof deps.dataDir === 'function' ? deps.dataDir() : deps.dataDir);
  if (!noWait && !model && source !== 'gateway' && (!deps.route || deps.waitCatalogWithInjectedRoute)) await waitForCatalog(dataDir, signal);
  try { return (deps.route || defaultRoute)({ source, model, feature, dataDir, ...(gatewayId === undefined ? {} : { gatewayId }) }); }
  catch (e) { throw failure.fail('proxy', e.message || '本机模型代理没有准备好'); }
}

const stripThink = s => String(s || '').replace(/<think>[\s\S]*?<\/think>\s*/g, '');

// 一次请求：流式读完，返回 { content, reasoning, toolCalls, finish, usage, ms, firstByteMs }。失败抛已分类错误。
async function chat({ baseURL, key, model, messages, tools, maxTokens = 4096, temperature = 0.2, thinking, signal, timeoutMs = 120000, firstByteMs: firstLimit, onText, forbidRedirect = false, verifyReplyModel = false }) {
  const ctrl = new AbortController();
  let why = '';
  const stop = reason => { if (!ctrl.signal.aborted) { why = reason; ctrl.abort(); } };
  const onAbort = () => stop('user');
  if (signal) { if (signal.aborted) stop('user'); else signal.addEventListener('abort', onAbort, { once: true }); }
  const timer = setTimeout(() => stop('timeout'), timeoutMs);
  const firstTimer = firstLimit ? setTimeout(() => stop('timeout'), firstLimit) : null;
  const started = Date.now();
  let firstMs = null, emitted = false;
  const mapError = e => {
    if (why === 'user') return Object.assign(failure.fail('aborted', '已取消'), { userAbort: true });
    if (why === 'timeout') return failure.fail('timeout', `超过 ${Math.round(timeoutMs / 1000)} 秒没有答完`);
    if (e?.featureFailure || e?.status) return e;
    if (emitted || firstMs !== null) return failure.fail('stream', e?.message || 'stream interrupted', { emitted });
    return e;
  };
  try {
    const body = { model, messages, stream: true, max_tokens: maxTokens, temperature };
    if (tools?.length) body.tools = tools;
    // 关思考：网关透传给推理服务；公司模型路线由代理剥掉（同字幕）。
    if (thinking === false) body.chat_template_kwargs = { enable_thinking: false, thinking: false };
    let res;
    try {
      res = await deps.fetchImpl(String(baseURL).replace(/\/+$/, '') + '/chat/completions', {
        method: 'POST', signal: ctrl.signal, ...(forbidRedirect ? { redirect: 'error' } : {}),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
      });
    } catch (e) { throw mapError(e); }
    if (!res.ok) {
      let text = '';
      try { text = await res.text(); } catch { /* 忽略 */ }
      let msg = '';
      try { msg = JSON.parse(text)?.error?.message || ''; } catch { msg = ''; }
      // 公司代理会把出字前的 429/5xx 改成 400 交回（transport.mjs clientStatus，防 DSH 叠加重试），原状态码在响应头里：按原码报，限流、上游忙不被当成「模型不行」。
      const status = Number(res.headers?.get?.('x-company-proxy-status')) || res.status;
      throw Object.assign(new Error(msg || `HTTP ${status}`), { status });
    }
    const ctype = String(res.headers?.get?.('content-type') || '').toLowerCase();
    // 响应头是代理调度的型号，不能证明实际作答者。独立复核只采信返回正文里的型号。
    const routed = String(res.headers?.get?.('x-company-proxy-model') || '').trim();
    let actualModel = verifyReplyModel ? '' : routed;
    const mismatch = () => Object.assign(new Error('未确认作答模型'), { status: 422, code: 'MODEL_MISMATCH' });
    if (verifyReplyModel && routed && routed.toLowerCase() !== model.toLowerCase()) {
      await res.body?.cancel().catch(() => {});
      throw mismatch();
    }
    const observe = id => {
      if (!id || id === actualModel) return;
      if (verifyReplyModel && require('../company-proxy/reply-model.cjs').compareReply(model, id) !== 'match') throw mismatch();
      if (!actualModel && typeof id === 'string') actualModel = id;
    };
    const reported = () => verifyReplyModel ? actualModel : actualModel || model;
    if (!ctype.includes('event-stream')) {
      let j;
      try { j = await res.json(); } catch (e) { throw mapError(e); }
      firstMs = Date.now() - started;
      if (j.error) throw Object.assign(new Error(j.error.message || 'upstream error'), { status: errorFrameStatus(j.error) || 502 });
      observe(j.model);
      const m = j.choices?.[0]?.message || {};
      const content = stripThink(m.content || '');
      if (content && onText) { emitted = true; onText(content); }
      return { content, reasoning: m.reasoning_content || '', toolCalls: (m.tool_calls || []).map(normCall), finish: j.choices?.[0]?.finish_reason || null, usage: j.usage || null, ms: Date.now() - started, firstByteMs: firstMs, model: reported() };
    }
    const dec = new TextDecoder();
    let buf = '', content = '', reasoning = '', finish = null, usage = null;
    const calls = [];
    const handle = data => {
      let j; try { j = JSON.parse(data); } catch { return; }
      if (j.error) {
        if (verifyReplyModel && j.error.code === 'MODEL_MISMATCH') throw mismatch();
        const status = errorFrameStatus(j.error);
        throw Object.assign(new Error(String(j.error.message || 'stream error').slice(0, 300)), status ? { status } : { code: 'STREAM_BROKEN' });
      }
      if (j.usage) usage = j.usage;
      observe(j.model);
      const ch = j.choices?.[0]; if (!ch) return;
      const d = ch.delta || ch.message || {};
      if (typeof d.content === 'string' && d.content) { content += d.content; if (onText) { emitted = true; onText(d.content); } }
      if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content;
      for (const tc of d.tool_calls || []) {
        const i = Number.isInteger(tc.index) ? tc.index : calls.length;
        const slot = calls[i] || (calls[i] = { id: '', name: '', args: '' });
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.name += tc.function.name;
        if (tc.function?.arguments != null) slot.args += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
      }
      if (ch.finish_reason) finish = ch.finish_reason;
    };
    try {
      for await (const chunk of res.body) {
        if (firstMs === null) { firstMs = Date.now() - started; if (firstTimer) clearTimeout(firstTimer); }
        buf += dec.decode(chunk, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          handle(data);
        }
      }
      const tail = buf.trim();
      if (tail.startsWith('data:') && tail.slice(5).trim() !== '[DONE]') handle(tail.slice(5).trim());
    } catch (e) {
      // 已经拿到响应头、读正文时断开：算流中断（可重试一次），除非是超时 / 取消或上游错误帧。
      if (why || e?.featureFailure || e?.status) throw mapError(e);
      throw failure.fail('stream', e?.message || 'stream interrupted', { emitted });
    }
    if (why) throw mapError(new Error(why));
    const toolCalls = calls.filter(Boolean).map((c, i) => normCall({ id: c.id || `call_${i}_${started}`, type: 'function', function: { name: c.name, arguments: c.args || '{}' } }));
    return { content: stripThink(content), reasoning, toolCalls, finish, usage, ms: Date.now() - started, firstByteMs: firstMs, model: reported() };
  } finally {
    clearTimeout(timer); if (firstTimer) clearTimeout(firstTimer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}
// 流里的错误帧 → HTTP 状态：认数字 status / code，也认 OpenAI / Anthropic 风格的 type 与英文代码（代理鉴权失败常以错误帧下发）。
function errorFrameStatus(err = {}) {
  for (const v of [err.status, err.code, err.http_status, err.statusCode]) { const n = Number(v); if (Number.isInteger(n) && n >= 400 && n < 600) return n; }
  const tag = `${err.type || ''} ${typeof err.code === 'string' ? err.code : ''}`.toLowerCase();
  if (/authentication|unauthori[sz]ed|invalid_api_key|login_needed|token_expired/.test(tag)) return 401;
  if (/permission|forbidden/.test(tag)) return 403;
  if (/rate_limit|too_many|overloaded/.test(tag)) return 429;
  return 0;
}
function normCall(c) {
  const args = c.function?.arguments;
  return { id: c.id || '', type: 'function', function: { name: c.function?.name || '', arguments: typeof args === 'string' ? args : JSON.stringify(args || {}) } };
}

// 上游说这个模型在本账号下不存在（404 / 422「模型未注册」「不支持」）。
function isModelMissing(e) {
  const status = Number(e?.status || 0), msg = String(e?.message || '');
  return (status === 404 || status === 422) && /model|模型/i.test(msg) && /not (be )?registered|not found|not exist|unsupported|未注册|不存在|不支持/i.test(msg);
}
// 等账号模型目录落盘后重新取默认模型；模型没变（目录还没更新或本来就是它）返回 null，不重试。
// 最多等 maxMs（默认 3 秒，工具循环传剩余时限）；重取路由不再走首次等待（noWait）。网关不走这段。
async function rerouteAfterCatalog({ dataDir, source, feature, signal, was, maxMs = 3000 }, { waitMs = 750 } = {}) {
  if (source === 'gateway') return null;
  const until = Date.now() + Math.max(0, maxMs);
  while (Date.now() + waitMs <= until) {
    await new Promise(r => setTimeout(r, waitMs));
    if (signal?.aborted) return null;
    let next;
    try { next = await routeFor({ dataDir, source, model: '', feature, signal, noWait: true }); } catch { return null; }
    if (next.model && next.model !== was) return next;
  }
  return null;
}

// 按功能优先级拿名额 → 请求；流中断（还没出字）重试 1 次，「连续 2 次流中断」才算失败。
async function call(o) {
  const f = catalog.featureOf(o.feature);
  const release = await scheduler.acquire({ priority: f.priority, signal: o.signal, maxWaitMs: o.queueMs });
  usage.inflight++; usage.lastAt = Date.now();
  try {
    for (let attempt = 0; ; attempt++) {
      try { o.beforeSend?.(); return await chat(o); }
      catch (e) {
        if (attempt === 0 && e?.featureFailure === 'stream' && !e.emitted && !o.signal?.aborted) continue;
        throw e;
      }
    }
  } finally { usage.inflight--; usage.lastAt = Date.now(); release(); }
}

// 纯接口：不抛异常。models 可给备选模型（如字幕的快模型），可降级的失败（非登录失效、非取消）时按序换下一个模型。
async function runInterface(o = {}) {
  const started = Date.now();
  let f, source = o.source || 'company', wanted = o.model || '';
  try {
    f = catalog.featureOf(o.feature);
    if (!Array.isArray(o.messages) || !o.messages.length) throw failure.fail('other', 'messages 不能为空');
    // 调用方没给来源：来源和模型都按设置走（只取来源的话，用户选的模型不生效）。
    if (!o.source) { const plan = require('./resolve').resolveRuntime(f.id, { dataDir: o.dataDir }); source = plan.source || 'company'; wanted ||= plan.model || ''; }
  } catch (e) { return { ok: false, failure: failure.classify(e, { source }), ms: Date.now() - started }; }
  const models = o.strictModel ? [wanted] : [wanted, ...(o.models || [])].filter((m, i, a) => i === 0 || (m && a.indexOf(m) === i));
  const messages = o.system ? [{ role: 'system', content: o.system }, ...o.messages] : o.messages;
  let last = null;
  for (const want of models) {
    try {
      let route = await routeFor({ dataDir: o.dataDir, source, model: want, feature: f.id, signal: o.signal, gatewayId: o.gatewayId });
      const send = rt => call({ ...rt, feature: f.id, messages, maxTokens: o.maxTokens, temperature: o.temperature, thinking: o.thinking,
        ...(o.strictModel ? { forbidRedirect: true, beforeSend: () => {
          if (!want || rt.model !== want) throw failure.fail('other', '所选模型已经变化，请重新选择', { code: 'MODEL_SELECTION_CHANGED' });
          o.beforeSend?.();
        } } : {}),
        signal: o.signal, timeoutMs: o.timeoutMs || catalog.timeoutOf(f), queueMs: o.queueMs, onText: o.onText });
      let r;
      try { r = await send(route); }
      catch (e) {
        // 首次打开的竞态：账号模型目录刚刷新，内置默认模型这个号用不了（上游 404「模型未注册」）。调用方没指定模型时，
        // 重新取一次默认模型（目录已更新）再试一次，不降级。
        const again = !want && source !== 'gateway' && isModelMissing(e) ? await rerouteAfterCatalog({ dataDir: o.dataDir, source, feature: f.id, signal: o.signal, was: route.model }) : null;
        if (!again) throw e;
        route = again; r = await send(route);
      }
      deps.log(`feature-runtime interface ${f.id} ${route.model} ok ${r.ms}ms`);
      return { ok: true, text: r.content.trim(), model: r.model || route.model, source, usage: r.usage || undefined, finish: r.finish || null, ms: Date.now() - started };
    } catch (e) {
      last = failure.classify(e, { source });
      deps.log(`feature-runtime interface ${f.id} ${want || 'default'} fail ${last.kind}${last.status ? ' ' + last.status : ''}`);
      if (!last.fallback || last.kind === 'proxy') break;
    }
  }
  return { ok: false, failure: last, ms: Date.now() - started };
}

module.exports = { configure, deps, chat, call, routeFor, runInterface, errorFrameStatus, inUse, isModelMissing, rerouteAfterCatalog, resetCatalogWait };
