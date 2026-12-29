// API 网关上游（OpenAI 兼容网关，例如 New API；2026-11-19 定方案 A）。
// 反代的协议转换层（adapters.mjs）先把 Claude / Codex / DSH 的请求转成 chat 形态，这里把它原样发给网关，
// 再把网关的 SSE 调成转换器认的样子：
//   - 思考内容：网关（vLLM）用 delta.reasoning，转换器认 delta.reasoning_content；
//   - 模型名：网关回的是内部简称（实测 deepseek-v4.1-flash 回 "dsv41"），Codex 转换器要求与请求一致，回写成请求名。
//   - 空的 tool_calls（每段都带 `tool_calls: []`）删掉：部分转换器见到这个字段就按工具调用处理，把同一段的正文吞掉；
//   - `data:` 后没空格的行补上空格（只改能解析成 JSON 的行，其余原样透传）。
// 11-19 黄区实测：首包前排队 12–31 秒常见，一次工具调用 60 秒无响应、重试后 90 秒成功。首包等待上限按模型自适应
// （2026-11-21 口径）：至少 150 秒（原来的固定值），体检或最近真实请求测到首字很慢的模型按 首字 × 6 放宽，最多 300 秒
// （算法与依据见 core/api-gateway-healthcheck.js）；没等到就放弃这次、自动重试一次；还不行给出白话错误，不无限等。
// 报错口径与设置页共用 core/api-gateway-errors.js：key 无效、无权限、额度、白名单、分组下没有渠道这几类不重试。
// Key 只在内存里，日志只记状态码、错误类别与耗时。
import { IMAGE_REJECTED, includesImages, rejectsImages } from './image-retry.mjs';
import { createRequire } from 'node:module';
import replyModel from './reply-model.cjs';
import { fileURLToPath } from 'node:url';
// 安装版从 app.asar.unpacked 起这个文件，而 core/api-gateway-*.js 留在 app.asar 里（asarUnpack 只解 core/company-proxy/**）：
// 同 server.mjs 的 accountModelsReader，先试本目录旁边，再试 asar 内（Electron 的 Node 能读 asar）。
function hubModule(name) {
  const here = fileURLToPath(import.meta.url);
  let lastError;
  for (const file of [here, here.replace(/app\.asar\.unpacked([\\/])/, 'app.asar$1')]) {
    try { return createRequire(file)(name); } catch (error) { if (error?.code !== 'MODULE_NOT_FOUND') throw error; lastError = error; }
  }
  throw lastError;
}
const { authHeaders, redactAuth } = hubModule('../gateway-auth.js');
const { withoutEmptyTools } = createRequire(import.meta.url)('./tool-fields.cjs');
const gatewayErrors = hubModule('../api-gateway-errors.js');
const { firstTokenTimeoutMs } = hubModule('../api-gateway-healthcheck.js');
// 共享长连接池（2026-12-07）：Node 自带 fetch 的默认连接空闲 4 秒就断，Agent 两轮请求之间常隔十几秒，每轮都要重新握手。
// 优先用 Node 自带 fetch 内部同版本的 Agent（安装版不带 undici 包；版本一致才不会出握手接口不兼容），其次用 undici 包；
// 都拿不到就照旧用默认连接，不影响功能。第一次真正发请求时才创建。
const POOL_OPTIONS = { keepAliveTimeout: 60_000, keepAliveMaxTimeout: 300_000, connections: 32 };
let poolReady = null;
export function sharedDispatcher() {
  poolReady ||= (async () => {
    try {
      await globalThis.fetch('data:,');
      const Agent = globalThis[Symbol.for('undici.globalDispatcher.1')]?.constructor;
      const agent = typeof Agent === 'function' ? new Agent(POOL_OPTIONS) : null;
      if (typeof agent?.dispatch === 'function') return agent;
    } catch { /* fall through */ }
    try { const { Agent } = hubModule('undici'); return new Agent(POOL_OPTIONS); } catch { return null; }
  })();
  return poolReady;
}

const STRIP_FIELDS = new Set(['thinking', 'reasoning_effort']); // 公司上游专用的思考开关；网关的推理模型默认就思考
// Claude 请求原样直通网关 /v1/messages（server.mjs 给请求体打这个标记；只对网关目录里声明支持 anthropic 接口的模型）。
// 2026-11-27 黄区实测 glm-5.3-flash：同一时段同 5 个真实任务，直通比转 chat 快约 25%，提示缓存命中 98%（chat 接口命中 0），
// 计费输入 token 中位从 10.4 万降到 4.3 万；新 key 所在分组的 chat 接口每轮要等约 52 秒才出第一块，直通边想边推不再卡。
export const NATIVE_MESSAGES = Symbol('gateway-native-messages');
// 「自动直通」（2026-12-16）：目录没声明 anthropic、也没被认定不支持的模型，Claude 请求先试 /v1/messages。
// 打了这个标记的直通请求，网关回「不认这个接口 / 这个模型不能走这个接口」（NATIVE_FALLBACK_STATUS）时，provider 不把它变成报错，
// 而是原样交回并带 NATIVE_FALLBACK_HEADER，由 server.mjs 转成 chat 重发一次（重发成功才记住「这个模型不支持直通」）。
export const NATIVE_AUTO = Symbol('gateway-native-auto');
export const NATIVE_FALLBACK_HEADER = 'x-hub-native-fallback';
// 400 / 422：网关对不支持 messages 的渠道常回参数错误；404 / 405 / 501：接口不存在；415：内容类型不认。
// 401 / 403（key）、429（限流）、5xx（服务端）不回落：换接口也解决不了，照原样报。
export const NATIVE_FALLBACK_STATUS = new Set([400, 404, 405, 415, 422, 501]);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// system 只能出现在第一条（R49，11-26 反馈「网关原话：System message must be at the beginning.」）。
// Qwen 等模型的对话模板只认开头那一条 system，第二条 system（哪怕紧挨着）就报这个 400。实测会出现多条 / 中间 system 的：
// Claude Code 2.1.32x 把环境说明作为对话中间的一条 system 发出（system, user, system）；Codex 的 instructions 加 developer
// 消息转成两条 system（system, system, user…）；DSH 的 developer 消息同理。
// 2026-12-07 改为保前缀：只把开头连续的 system / developer 并成第一条；对话开始后再出现的 system / developer 留在原位，
// 原地改成一条 <system-reminder> 包着的 user 消息。以前把它们抽回第一条末尾，每插一条提醒，第一条就变一次，
// 后面几万 token 的历史在推理服务（vLLM / SGLang 等）的前缀 KV 缓存里整段作废重算；现在前面的历史字节不变。
const systemText = content => (typeof content === 'string' ? content : Array.isArray(content)
  ? content.map(part => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).filter(Boolean).join('\n')
  : content == null ? '' : String(content));
const SERVER_RETRIES = 3; // 网关偶发 5xx / 429 的自动重试次数
const isSystem = m => object(m) && (m.role === 'system' || m.role === 'developer');

export function systemFirst(messages) {
  let lead = 0;
  while (lead < messages.length && isSystem(messages[lead])) lead++;
  const later = messages.slice(lead).some(isSystem);
  if (!later && (lead === 0 || (lead === 1 && messages[0].role === 'system'))) return messages;
  const out = [];
  const text = messages.slice(0, lead).map(m => systemText(m.content)).filter(t => t.trim()).join('\n\n');
  if (text) out.push({ role: 'system', content: text });
  for (const m of messages.slice(lead)) {
    if (!isSystem(m)) { out.push(m); continue; }
    const t = systemText(m.content).trim();
    if (t) out.push({ role: 'user', content: '<system-reminder>\n' + t + '\n</system-reminder>' });
  }
  return out;
}
// noThinking：用户对这个模型关了思考，注入 chat_template_kwargs.enable_thinking=false（网关透传给 vLLM；11-20 黄区实测
// qwen-aw-35b 关思考后首正文从 9.5 秒 / 不出正文变成 0.23 秒）。
// noTemplateKwargs：这个网关不认 chat_template_kwargs（严格校验字段的兼容网关会 400），整个字段不发。
export function gatewayBody(body, { noThinking = false, noTemplateKwargs = false } = {}) {
  const out = {};
  for (const [key, value] of Object.entries(body)) if (!STRIP_FIELDS.has(key)) out[key] = value;
  if (Array.isArray(out.messages)) out.messages = systemFirst(out.messages);
  out.stream = true;
  out.stream_options = { include_usage: true };
  if (noThinking) out.chat_template_kwargs = { ...(object(out.chat_template_kwargs) ? out.chat_template_kwargs : {}), enable_thinking: false };
  if (noTemplateKwargs) delete out.chat_template_kwargs;
  // 没有工具时整组工具字段都不发（tool-fields.cjs）：vLLM / DeepSeek 等见到空 tools 或孤立的 tool_choice 回 400。
  return withoutEmptyTools(out);
}
// 后台小请求（2026-12-07）：不带工具、输出上限不超过 1024 的（起标题、判话题、摘要），或调用方标了 track=false 的，
// 自动关思考——这类请求思考几十秒才出一个标题，用户只看到「卡住」。
// 请求显式开了思考、输出上限又大于 1024（例如不带工具的纯问答特意开思考）：照用户的意思，不关。
export function autoNoThinking(body, track = true) {
  if (body?.thinking?.type === 'enabled' && Number(body?.max_tokens) > 1024) return false;
  if (track === false) return true;
  const max = Number(body?.max_tokens);
  return !(Array.isArray(body?.tools) && body.tools.length) && max > 0 && max <= 1024;
}
// 网关拒收 chat_template_kwargs 的报错特征（严格的 OpenAI 兼容网关：extra_forbidden / unknown field 等）。
const TEMPLATE_KWARGS_REJECTED = /chat_template_kwargs|enable_thinking|extra_forbidden|unknown field|unrecognized/i;
// 只出了思考、到输出上限也没正文：在结束帧前补一句人话正文，告诉用户怎么办（否则界面上就是「没反应」）。
export function thinkOnlyHint(model) {
  return `（网关：「${model}」想了太久，到输出上限还没开始回答。可以重发或换个模型。想让它直接回答：到 Token 页「部门 API」点任一工具的「设置」，选「API 网关」，点「测速已勾选模型」，再在「模型能力表」里对它点「关闭思考」；表里没有它，就换个模型。）`;
}

// 一条 SSE data 的 JSON：reasoning → reasoning_content，model → 请求名，空 tool_calls 删掉。其他字段不动。
export function normalizeChunk(chunk, requestedModel) {
  if (!object(chunk)) return chunk;
  if (typeof chunk.model === 'string' && requestedModel) chunk.model = requestedModel;
  for (const choice of Array.isArray(chunk.choices) ? chunk.choices : []) {
    for (const part of [choice?.delta, choice?.message]) {
      if (!object(part)) continue;
      if (typeof part.reasoning === 'string' && part.reasoning && !part.reasoning_content) part.reasoning_content = part.reasoning;
      delete part.reasoning;
      if (Array.isArray(part.tool_calls) && !part.tool_calls.length) delete part.tool_calls;
    }
  }
  return chunk;
}

// 逐行改写 SSE（按行缓冲，跨块拼接）；解析不了的行原样放过。
// thinkHint：只对用户看得见的对话回合补「想太久」那句；Claude Code 后台起标题、摘要这类请求的输出会被当成标题写进界面，不能注入。
export function normalizeStream(body, requestedModel, { thinkHint = true, strict = false, passthrough = false,
  native = false, keepModel = false, onMismatch = () => {} } = {}) {
  const decoder = new TextDecoder(), encoder = new TextEncoder();
  let buffer = '';
  let thought = false, answered = false, rejected = false, previous = null;
  const rewrite = line => {
    if (rejected) return '';
    if (!line.startsWith('data:')) return line;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return line;
    let chunk;
    try { chunk = JSON.parse(payload); } catch { return line; }
    // 检查发生在改写网关别名和转协议之前，绝不把异源正文或工具帧交给下游。
    const reported = native ? chunk?.message?.model : chunk?.model;
    if (strict && reported && previous !== reported) {
      previous = reported;
      if (replyModel.compareReply(requestedModel, reported) === 'mismatch') {
        rejected = true;
        onMismatch();
        const error = { type: 'invalid_request_error', code: 'MODEL_MISMATCH', status: 422,
          message: '回答使用的模型与本次选择不一致，已停止。请核对模型和账号。' };
        return native ? 'event: error\ndata: ' + JSON.stringify({ type: 'error', error }) + '\n\n'
          : 'data: ' + JSON.stringify({ error }) + '\n\n';
      }
    }
    if (passthrough) return line;
    chunk = normalizeChunk(chunk, keepModel ? '' : requestedModel);
    let hint = '';
    for (const choice of Array.isArray(chunk?.choices) ? chunk.choices : []) {
      const d = choice?.delta || {};
      if (d.reasoning_content) thought = true;
      if ((typeof d.content === 'string' && d.content) || (Array.isArray(d.tool_calls) && d.tool_calls.length)) answered = true;
      if (thinkHint && choice?.finish_reason === 'length' && thought && !answered) {
        answered = true;
        hint = 'data: ' + JSON.stringify({ id: chunk.id, object: chunk.object, model: chunk.model, choices: [{ index: choice.index ?? 0, delta: { content: thinkOnlyHint(requestedModel) }, finish_reason: null }] }) + '\n\n';
      }
    }
    return hint + 'data: ' + JSON.stringify(chunk);
  };
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      if (lines.length) controller.enqueue(encoder.encode(lines.map(l => rewrite(l.replace(/\r$/, ''))).join('\n') + '\n'));
      if (rejected) controller.terminate();
      else if (buffer.length > 16 * 1024 * 1024) throw new Error('Upstream event is too large');
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer) controller.enqueue(encoder.encode(rewrite(buffer)));
    },
  }));
}

// 网关错误 → 白话（与设置页同一份口径：core/api-gateway-errors.js）。给客户端的状态码按「该不该重试」定：
// 不该重试的几类给 4xx（key 无效 401、无权限 403、额度 / 分组无渠道 / 模型下线 / 超上下文 400）——Claude Code、Codex 的 SDK
// 只对 408/409/429/5xx 自动重试，4xx 不会白重试几轮；网关回 503「分组下没有渠道」就是这样改成 400 的。
export function explainGatewayError(status, text = '', ctx = {}) {
  const e = gatewayErrors.classify({ status, body: text, ...ctx });
  return { status: e.status, code: 'GATEWAY_' + e.code.toUpperCase(), kind: e.code, retry: e.retry, message: gatewayErrors.sentence(e) };
}

// headerTimeoutMs：给了就固定用它（测试、或 Hub 用环境变量强制）；不给按模型自适应。
// firstTokenMs：{ 模型名: 体检测到的首字毫秒 }；models / group：这把 key 能用的模型和所在分组，报错时说具体。
export function createGatewayProvider({ baseURL, apiKey, headerAuth, protocol, bearer, fetchImpl = globalThis.fetch, headerTimeoutMs = 0, retries = 1,
  firstTokenMs = {}, models = [], group = '', noThinking = [], ownError, onWait = () => {}, log = () => {}, dispatcher, strict = false } = {}) {
  if (typeof baseURL !== 'string' || !/^https?:\/\//.test(baseURL)) throw new Error('gateway baseURL is required');
  if (typeof apiKey !== 'string' || !apiKey) throw new Error('gateway apiKey is required');
  if (typeof ownError !== 'function') throw new Error('ownError is required');
  const base = baseURL.replace(/\/+$/, '');
  const headers = { ...authHeaders(apiKey, headerAuth, protocol, bearer), 'content-type': 'application/json', accept: 'text/event-stream' };
  const chatTarget = { url: base + '/chat/completions', headers };
  const messagesTarget = { url: base + '/messages', headers: { ...headers, 'anthropic-version': '2023-06-01' } };
  // 最近真实请求的首字时间（按模型，指数平均）：比体检那一刻更贴近当下的排队情况。
  const live = new Map();
  const observe = (model, ms) => { const prev = live.get(model); live.set(model, prev ? Math.round(prev * 0.7 + ms * 0.3) : ms); };
  const timeoutFor = model => (headerTimeoutMs > 0 ? headerTimeoutMs : firstTokenTimeoutMs(live.get(model) ?? firstTokenMs?.[model]));
  // 只有用默认 fetch 时才挂长连接池；测试传入的假 fetch 不受影响。
  const usePool = dispatcher !== undefined || fetchImpl === globalThis.fetch;
  const poolFor = async () => (dispatcher !== undefined ? dispatcher : usePool ? sharedDispatcher() : null);
  // 这个网关不认 chat_template_kwargs：第一次被 400 拒后记住，之后不再发（当场去掉字段重发一次，用户无感）。
  let templateKwargsUnsupported = false;

  // 一次请求：首包超时由 headerTimer 控制，「首包」指正文的第一块数据——网关可能先回响应头、排队时正文才卡住
  // （11-19 换模型审查发现）。读到第一块就清掉计时，之后由客户端自己的超时管；还没给下游输出任何东西，重试才不会重复。
  async function attempt(serialized, signal, waitMs, model, { url, headers }) {
    const controller = new AbortController();
    const relay = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', relay, { once: true });
    let timedOut = false;
    const headerTimer = setTimeout(() => { timedOut = true; controller.abort(); }, waitMs);
    const sent = Date.now();
    try {
      const pool = await poolFor();
      const response = await fetchImpl(url, { method: 'POST', headers, body: serialized, signal: controller.signal, redirect: 'error', ...(pool ? { dispatcher: pool } : {}) });
      if (!response.ok || !response.body) return { response };
      const reader = response.body.getReader();
      const first = await reader.read();
      if (!first.done) observe(model, Date.now() - sent);
      const body = new ReadableStream({
        start(c) { if (first.done) c.close(); else c.enqueue(first.value); },
        async pull(c) { const { done, value } = await reader.read(); if (done) c.close(); else c.enqueue(value); },
        cancel(reason) { return reader.cancel(reason); },
      });
      return { response: new Response(body, { status: response.status, headers: response.headers }) };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { failed: timedOut ? 'timeout' : 'unreachable' };
    } finally { clearTimeout(headerTimer); signal?.removeEventListener('abort', relay); }
  }

  return {
    async listModels() { return []; },
    // track=false：后台请求（Claude Code 起标题等，server.mjs 按「Claude 请求不带工具」判断）——不计入排队提示，也不补「想太久」那句。
    // stripTemplateKwargs：内部重发用，这一次不带 chat_template_kwargs。
    async complete(body, { signal, sessionTag = 'default', track = true, stripTemplateKwargs = false } = {}) {
      const requestedModel = body.model;
      const native = body[NATIVE_MESSAGES] === true;
      if (!native && protocol === 'anthropic') return ownError(400, '这个来源只支持原生 Messages，请改用 Claude Code 或选择支持 Chat 的来源。');
      const target = native ? messagesTarget : chatTarget;
      // 直通 /v1/messages 也过同一道工具字段收口（Claude Code 起标题、压缩等不带工具的请求）。
      const upstreamBody = native ? withoutEmptyTools(body) : gatewayBody(body, { noThinking: noThinking.includes(requestedModel) || autoNoThinking(body, track), noTemplateKwargs: templateKwargsUnsupported || stripTemplateKwargs });
      const sentTemplateKwargs = !native && 'chat_template_kwargs' in upstreamBody;
      const serialized = JSON.stringify(upstreamBody);
      const started = Date.now();
      const waitMs = timeoutFor(requestedModel);
      const request = {}; // 同一会话可能同时有几个请求（Claude Code 主回答 + 后台起标题），按请求记排队，不按会话
      const wait = track ? onWait : () => {};
      wait({ request, sessionTag, waiting: true, since: started, attempt: 1 });
      try {
        let result, serverRetries = 0;
        for (let n = 1; n <= 1 + retries; n++) {
          if (n > 1 && result.failed) { log(`gateway retry ${n - 1} after ${result.failed} (${Date.now() - started}ms)`); wait({ request, sessionTag, waiting: true, since: started, attempt: n }); }
          result = await attempt(serialized, signal, waitMs, requestedModel, target);
          // 网关偶发 5xx / 限流 429（还没给客户端输出任何东西）：自动重试。Codex、DSH 的网关路线客户端重试是 0 次，
          // 2026-11-27 黄区实测网关 GLM 渠道间歇 500，一次抖动就让整轮任务失败；Claude Code 自己会重试，这里先挡一次。
          // 只重试网关自己说「可重试」的（分类见 core/api-gateway-errors.js：服务端错误、限流）；key、额度、模型不存在这类不重试。
          // 11-28 夜里实测 GLM 渠道约 3 成请求 500：一轮任务约 15 次请求，只重试 1 次整轮仍多半失败，所以单独给 3 次、退避 1.5/3/6 秒（不占排队超时的重试次数）。
          const status = result.response && !result.response.ok ? result.response.status : 0;
          // 自动直通被网关拒（501 等「接口不支持」）：不进 5xx 重试和错误分类，直接交回 server.mjs 转 chat（12-16 审查：501 原先先退避重试 10.5 秒）。
          if (status && native && body[NATIVE_AUTO] === true && NATIVE_FALLBACK_STATUS.has(status)) break;
          if (status && serverRetries < SERVER_RETRIES && (status >= 500 || status === 429)) {
            const ra = String(result.response.headers.get('retry-after') || '').trim();
            const raSec = /^\d+$/.test(ra) ? Number(ra) : (Date.parse(ra) - Date.now()) / 1000;
            const retryAfter = Math.min(30, Math.ceil(raSec > 0 ? raSec : 0));
            const text = redactAuth(await result.response.text().catch(() => ''), apiKey, headerAuth);
            const e = explainGatewayError(status, text, { model: requestedModel, usable: models, group });
            if (!e.retry || !['server', 'rate_limited'].includes(e.kind)) {
              log(`gateway HTTP ${status} -> ${e.code}`);
              return ownError(e.status, e.message, e.status === 429 ? { 'retry-after': String(retryAfter || 30) } : {});
            }
            serverRetries++;
            log(`gateway retry ${serverRetries}/${SERVER_RETRIES} after HTTP ${status} (${Date.now() - started}ms)`);
            n--; // 服务端错误的重试单独计数，不占排队超时的次数
            if (signal?.aborted) throw signal.reason || new Error('aborted');
            await new Promise((resolve, reject) => {
              const onAbort = () => { clearTimeout(timer); reject(signal.reason || new Error('aborted')); };
              const timer = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, status === 429 ? Math.max(2, retryAfter) * 1000 : 1500 * 2 ** (serverRetries - 1));
              signal?.addEventListener?.('abort', onAbort, { once: true });
            });
            continue;
          }
          if (result.response) break;
        }
        if (!result.response) {
          return result.failed === 'timeout'
            ? ownError(504, `网关排队太久：「${requestedModel}」每次等 ${Math.round(waitMs / 1000)} 秒还没开始回答，已自动重试 ${retries} 次仍未成功。网关可能正忙，请稍后重发，或新建会话换个首字更快的模型（到 Token 页「部门 API」点任一工具的「设置」，选「API 网关」后给勾选的模型测速，可以看各模型首字时间）。`)
            : ownError(502, '连不上网关：电脑可能不在公司内网（例如在家没连 VPN），或网关地址不对。连上内网后重发即可。');
        }
        const { response } = result;
        if (!response.ok) {
          const text = redactAuth(await response.text().catch(() => ''), apiKey, headerAuth);
          if (native && body[NATIVE_AUTO] === true && NATIVE_FALLBACK_STATUS.has(response.status)) {
            log(`gateway messages HTTP ${response.status} for ${requestedModel}: native not accepted, handing back for chat fallback`);
            return new Response(text, { status: response.status, headers: { 'content-type': 'application/json; charset=utf-8', [NATIVE_FALLBACK_HEADER]: '1' } });
          }
          // 去掉字段重发一次；只有重发成功才记住「这个网关不认」，别的原因的 400（模型名错、不支持图片等）不会误关关思考能力。
          // 并发的几条请求各自重发，不因别人先撞到就不重发。
          if (sentTemplateKwargs && (response.status === 400 || response.status === 422) && TEMPLATE_KWARGS_REJECTED.test(text)) {
            log(`gateway HTTP ${response.status}: chat_template_kwargs not accepted, resending without it`);
            const retry = await this.complete(body, { signal, sessionTag, track, stripTemplateKwargs: true });
            if (retry.ok) templateKwargsUnsupported = true;
            return retry;
          }
          // 错误改写成人话前保留明确拒图的事实，不保留网关返回的原文或认证字段。
          if (includesImages(body) && rejectsImages(response.status, text)) {
            const rejected = ownError(response.status, '上游不支持图片输入。');
            rejected[IMAGE_REJECTED] = true;
            return rejected;
          }
          const e = explainGatewayError(response.status, text, { model: requestedModel, usable: models, group });
          log(`gateway HTTP ${response.status} -> ${e.code}`);
          return ownError(e.status, e.message, e.status === 429 ? { 'retry-after': String(Math.min(30, Number(response.headers.get('retry-after')) || 30)) } : {});
        }
        if (!response.body) return response;
        // 直通：网关回的就是 Anthropic 流，原样交回（模型名、思考块 Claude Code 自己认）。
        // 回包类型照网关原样：不是 SSE（例如 200 的 HTML 拦截页）时交给 transport.mjs 报「上游没给流」。
        const contentType = native ? response.headers.get('content-type') || 'application/octet-stream' : 'text/event-stream; charset=utf-8';
        const readable = native && (!strict || !/^text\/event-stream/i.test(contentType)) ? response.body
          : normalizeStream(response.body, requestedModel, { thinkHint: track, strict, native, passthrough: native,
            keepModel: strict && sessionTag.startsWith('review-'), onMismatch: () => log('gateway MODEL_MISMATCH') });
        return new Response(readable, { status: response.status, headers: { 'content-type': contentType } });
      } finally { wait({ request, sessionTag, waiting: false, since: started }); }
    },
  };
}
