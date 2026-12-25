import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { preStreamMessage, upstreamHttpMessage, safeUpstreamDetail, midStreamMessage, midStreamRetryTag, midStreamLogLine, errorFrameFor, isContextOverflow, promptTooLongBody } from './failure-text.mjs';

// Copies a stream into the response without letting a source failure destroy the response (unlike pipeline):
// the caller still has to write the protocol's error frame after the headers.
// `owned` are the upstream streams behind `source` (.pipe() does not pass destroy back to them); they are
// destroyed too, which cancels the upstream body and frees its connection.
async function pump(source, res, signal, owned = [], onChunk = () => {}) {
  const { once } = await import('node:events');
  const all = [source, ...owned];
  const stop = () => { for (const s of all) if (!s.destroyed) s.destroy(signal.reason); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    for await (const chunk of source) {
      signal.throwIfAborted();
      onChunk();
      if (!res.write(chunk)) await Promise.race([once(res, 'drain'), once(res, 'close')]);
      if (res.destroyed) throw signal.reason || new Error('Client disconnected');
    }
  } finally { signal.removeEventListener('abort', stop); for (const s of all) if (!s.destroyed) s.destroy(); }
  res.end();
}

// Watches an OpenAI chat-completions SSE stream as it passes through unchanged.
// complete(): a legal finish_reason was seen, then [DONE], and no error frame or unknown finish_reason.
// Clients such as DSH (pi-ai) close the connection as soon as they have read [DONE]; after complete()
// that is a normal end of the request, before it the request was really cut short.
const LEGAL_FINISH = new Set(['stop', 'length', 'tool_calls', 'content_filter', 'function_call']);
const MAX_SSE_LINE = 16 * 1024 * 1024;
export function chatStreamTracker({ requireDone = true } = {}) {
  const decoder = new StringDecoder('utf8');
  const state = { finish: false, done: false, broken: false, doneLine: false, errorFrame: false };
  let line = '';
  const inspect = raw => {
    const text = raw.trim();
    if (!text.startsWith('data:')) return;
    const data = text.slice(5).trim();
    if (data === '[DONE]') { state.doneLine = true; if (state.finish) state.done = true; else state.broken = true; return; }
    if (state.done) { state.broken = true; return; }
    if (!data.includes('finish_reason') && !data.includes('"error"')) return;
    let event;
    try { event = JSON.parse(data); } catch { return; }
    if (event && typeof event === 'object' && event.error) { state.broken = true; state.errorFrame = true; return; }
    for (const choice of Array.isArray(event?.choices) ? event.choices : []) {
      const reason = choice?.finish_reason;
      if (reason === null || reason === undefined) continue;
      if (typeof reason === 'string' && LEGAL_FINISH.has(reason)) state.finish = true; else state.broken = true;
    }
  };
  const take = text => {
    let at;
    line += text;
    while ((at = line.indexOf('\n')) >= 0) { inspect(line.slice(0, at)); line = line.slice(at + 1); }
    if (line.length > MAX_SSE_LINE) { state.broken = true; line = ''; }
  };
  const stream = new Transform({
    transform(chunk, encoding, done) { take(decoder.write(chunk)); done(null, chunk); },
    flush(done) {
      take(decoder.end() + '\n');
      // 上游自己在流里发了错误帧再关流（不发 [DONE]）：那条错误帧已经原样交给客户端，是上游给的确定性原因，
      // 反代不再追加第二条，更不标成「连接中断」让 DSH 白白重试（审查 P2-2）。
      done(requireDone && !state.doneLine && !state.errorFrame ? new Error('Upstream SSE ended before [DONE]') : null);
    },
  });
  return { stream, complete: () => state.finish && state.done && !state.broken, sawErrorFrame: () => state.errorFrame };
}

// Our own error responses (made by the proxy, already in plain words) carry this header and pass unchanged.
export const OWN_RESPONSE_HEADER = 'x-company-proxy-own';

async function beforeAbort(operation, signal) {
  signal.throwIfAborted();
  let handler;
  const aborted = new Promise((_, reject) => {
    handler = () => reject(signal.reason);
    signal.addEventListener('abort', handler, { once: true });
  });
  const pending = Promise.resolve().then(operation).then(value => {
    if (signal.aborted) {
      if (value instanceof Response && value.body) {
        void value.body.cancel().catch(() => process.stderr.write('Local proxy late response cleanup failed\n'));
      }
      throw signal.reason;
    }
    return value;
  });
  try { return await Promise.race([pending, aborted]); }
  finally { signal.removeEventListener('abort', handler); }
}

// Only the HTTP transport is implemented here. The real company adapter must
// implement this injected contract after its source has been inspected:
// provider.listModels({ signal }) -> array of exact available model IDs
// provider.complete(body, { signal }) -> standard fetch Response (SSE on success)
// It owns credentials, signature, upstream authentication and model access.
export function createProxy({ provider, accessKey, maxBodyBytes = 4 * 1024 * 1024,
  timeoutMs = 120000, maxDurationMs = Math.max(timeoutMs, 60 * 60 * 1000), onEvent = () => {}, protocolAdapters = {},
  noClientRetry = () => false }) {
  if (!provider?.complete || !provider?.listModels) throw new Error('Provider contract is required');
  if (typeof accessKey !== 'string' || accessKey.length < 16) throw new Error('Dedicated local key must have at least 16 characters');
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) throw new Error('maxBodyBytes must be a positive safe integer');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) throw new Error('timeoutMs must be a supported positive integer');
  if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < timeoutMs || maxDurationMs > 2147483647) throw new Error('maxDurationMs must be an integer not below timeoutMs');
  const notify = event => {
    try { Promise.resolve(onEvent(event)).catch(() => process.stderr.write('Local proxy event observer failed\n')); }
    catch { process.stderr.write('Local proxy event observer failed\n'); }
  };
  const expected = Buffer.from(`Bearer ${accessKey}`);
  const server = http.createServer(async (req, res) => {
    const aborter = new AbortController();
    // pumpStop also ends the copy when the client leaves after a complete answer, without aborting the upstream request.
    const pumpStop = new AbortController();
    aborter.signal.addEventListener('abort', () => pumpStop.abort(aborter.signal.reason), { once: true });
    let streamComplete = () => false, closedAfterDone = false, sawUpstreamErrorFrame = () => false, pathname = '';
    // 出字前的失败交给客户端时，noClientRetry(pathname) 为真的请求把 429 / 5xx 换成客户端不会再重试的 400（审查 P1）：
    // 反代已经重试过（或本来就重试不好：未就绪、号被暂停、限流冷却），DSH 见到 429 / 5xx 还会按自己的重试再来几轮，
    // 每轮反代又重试 3 次，叠起来要等好几分钟。原状态码放在 x-company-proxy-status 响应头里，人话原样不变。
    const clientStatus = status => (status === 429 || status >= 500) && status !== 501 && noClientRetry(pathname) ? 400 : status;
    const statusHeaders = (status, headers) => clientStatus(status) === status ? headers : { ...headers, 'x-company-proxy-status': String(status) };
    const clientGone = reason => {
      if (res.writableEnded || aborter.signal.aborted || closedAfterDone) return;
      if (streamComplete()) { closedAfterDone = true; pumpStop.abort(new Error('Client closed after [DONE]')); return; }
      aborter.abort(reason);
    };
    req.once('aborted', () => clientGone(new Error('Client request aborted')));
    res.once('close', () => clientGone(new Error('Client disconnected')));
    const sendJson = (status, value) => {
      res.writeHead(clientStatus(status), statusHeaders(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }));
      res.end(JSON.stringify(value));
    };
    // { type: 'error', error } satisfies both Anthropic and OpenAI-style clients.
    const fail = (status, type, message) => sendJson(status, { type: 'error', error: { type, message } });
    let timedOut = false, streamPath = '';
    // After headers are out: one protocol-defined error frame, then the end of the stream (never a fake success).
    const failStream = (message, retryTag = '') => {
      if (res.destroyed || res.writableEnded) return;
      try { res.end(errorFrameFor(streamPath, message, { retryTag })); } catch { res.destroy(); }
    };
    // 超时按「空闲」计（2026-11-20 一键反馈 v5.6.65）：以前 timeoutMs 是整个请求的总时限（15 分钟），
    // Codex 一轮长回答一直在正常输出，也会在第 900 秒被掐断（「回复中途超时断开」）。现在等回头和流式输出期间，
    // 每转发一块数据就重新计时，连续 timeoutMs 没有数据才断；另留 maxDurationMs 绝对上限（缺省 60 分钟）防挂死。
    const onDeadline = () => {
      if (timedOut) return;
      timedOut = true;
      clearTimeout(timer); clearTimeout(hardTimer);
      aborter.abort(new Error('Request deadline exceeded'));
      if (!res.headersSent && !res.destroyed) {
        res.shouldKeepAlive = false;
        res.once('finish', () => { if (!req.complete) req.destroy(); });
        fail(504, 'timeout_error', preStreamMessage(null, { timedOut: true }));
      } else if (!res.writableEnded && !res.destroyed) {
        if (streamPath) failStream(midStreamMessage(null, { timedOut: true }), midStreamRetryTag(null, { timedOut: true })); else res.destroy();
      }
    };
    let timer = setTimeout(onDeadline, timeoutMs);
    timer.unref();
    const hardTimer = setTimeout(onDeadline, maxDurationMs);
    hardTimer.unref();
    const touch = () => {
      if (timedOut) return;
      clearTimeout(timer);
      timer = setTimeout(onDeadline, timeoutMs);
      timer.unref();
    };
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      const apiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : '';
      const actual = Buffer.from(authorization || (apiKey ? `Bearer ${apiKey}` : ''));
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        fail(401, 'authentication_error', 'A valid local proxy key is required');
        return;
      }
      if (req.method === 'GET' && pathname === '/v1/models') {
        const models = await beforeAbort(() => provider.listModels({ signal: aborter.signal }), aborter.signal);
        if (!Array.isArray(models) || models.some(x => typeof x !== 'string' || !x)) throw new Error('Invalid model list');
        sendJson(200, { object: 'list', data: models.map(id => ({ id, object: 'model', owned_by: 'company' })) });
        return;
      }
      const protocolAdapter = Object.hasOwn(protocolAdapters, pathname) ? protocolAdapters[pathname] : null;
      if (req.method !== 'POST' || (pathname !== '/v1/chat/completions' && !protocolAdapter)) {
        fail(404, 'not_found', 'This endpoint has not been configured');
        return;
      }
      if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
        fail(415, 'invalid_request_error', 'Content-Type must be application/json');
        return;
      }
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBodyBytes) { fail(413, 'invalid_request_error', 'Request exceeds configured size limit'); return; }
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { fail(400, 'invalid_request_error', 'Malformed JSON'); return; }
      if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.model !== 'string') {
        fail(400, 'invalid_request_error', 'A request object with model is required'); return;
      }
      if (body.stream !== true) { fail(501, 'unsupported_request', 'This transport prototype currently requires stream=true'); return; }
      const originalRequest = body;
      if (protocolAdapter) body = protocolAdapter.convertRequest(body);
      if (!body || typeof body.model !== 'string' || !Array.isArray(body.messages)) {
        fail(400, 'invalid_request_error', 'Converted model and messages are required'); return;
      }
      let upstream = await beforeAbort(() => provider.complete(body, { signal: aborter.signal }), aborter.signal);
      if (!(upstream instanceof Response)) throw new Error('Provider did not return a fetch Response');
      if (!upstream.ok) {
        // Upstream HTTP error before any stream: plain words naming the status (and a short, scrubbed reason).
        // The proxy's own error responses (login needed, rate limited, not ready) are already plain words.
        if (upstream.headers.get(OWN_RESPONSE_HEADER)) {
          const own = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
          const retry = upstream.headers.get('retry-after'); if (retry) own['retry-after'] = retry;
          const raw = Buffer.from(await upstream.arrayBuffer());
          // Claude 会话遇到「上下文超过上限」：改成 Claude Code 认得的 400 prompt is too long（见 failure-text.mjs），
          // 它才会显示上下文太长、/compact 时截掉最早几轮重试，而不是写死的「Request too large (max 32MB)」。
          const ownText = raw.subarray(0, 4096).toString('utf8');
          if (pathname === '/v1/messages' && isContextOverflow(upstream.status, ownText)) {
            res.writeHead(400, { ...own, 'x-company-proxy-status': String(upstream.status) }); res.end(promptTooLongBody(upstream.status, ownText));
            notify({ type: 'request_finished', status: upstream.status, contextOverflow: true });
            return;
          }
          res.writeHead(clientStatus(upstream.status), statusHeaders(upstream.status, own)); res.end(raw);
          notify({ type: 'request_finished', status: upstream.status });
          return;
        }
        let detail = '';
        let rawText = '';
        try { rawText = (await upstream.text()).slice(0, 4096); detail = safeUpstreamDetail(rawText); } catch { /* no detail */ }
        // 判定和取数字用原文（只取出 token 数，不回显原文）；人话里不带上游原话。
        if (pathname === '/v1/messages' && isContextOverflow(upstream.status, `${detail} ${rawText}`)) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-company-proxy-status': String(upstream.status) });
          res.end(promptTooLongBody(upstream.status, rawText));
          notify({ type: 'request_finished', status: upstream.status, contextOverflow: true, ...(detail ? { detail } : {}) });
          return;
        }
        const retry = upstream.headers.get('retry-after');
        res.writeHead(clientStatus(upstream.status), statusHeaders(upstream.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(retry ? { 'retry-after': retry } : {}) }));
        res.end(JSON.stringify({ type: 'error', error: { type: upstream.status === 429 ? 'rate_limit_error' : upstream.status === 401 || upstream.status === 403 ? 'authentication_error' : 'api_error',
          message: upstreamHttpMessage(upstream.status, detail) } }));
        notify({ type: 'request_finished', status: upstream.status, ...(detail ? { detail } : {}) });
        return;
      }
      const type = upstream.headers.get('content-type') || 'application/octet-stream';
      if (upstream.ok && !type.toLowerCase().startsWith('text/event-stream')) {
        await upstream.body?.cancel();
        fail(502, 'upstream_protocol_error', 'Expected an SSE response from upstream'); return;
      }
      if (upstream.ok && !upstream.body) {
        fail(502, 'upstream_protocol_error', 'Upstream returned an empty SSE response'); return;
      }
      let passthrough = !protocolAdapter;
      if (protocolAdapter && upstream.ok) {
        const original = upstream;
        try {
          upstream = await beforeAbort(() => protocolAdapter.convertResponse(original, { signal: aborter.signal, request: originalRequest, upstreamRequest: body }), aborter.signal);
        } catch (error) {
          if (original.body && !original.body.locked) await original.body.cancel();
          throw error;
        }
        if (!(upstream instanceof Response)) throw new Error('Protocol adapter did not return a fetch Response');
        // An adapter that hands back the upstream response itself (DSH) is a chat-completions passthrough.
        passthrough = upstream === original && pathname === '/v1/chat/completions';
      }
      const headers = { 'content-type': upstream.headers.get('content-type') || type, 'cache-control': 'no-store', 'x-accel-buffering': 'no' };
      // 实际调用的模型（请求里的名字可能被解析成别的，如不在目录里时换成默认模型）：调用方据此显示真实模型名，不用请求时的猜测。
      if (typeof body.model === 'string' && /^[\w.:/@+-]{1,128}$/.test(body.model)) headers['x-company-proxy-model'] = body.model;
      for (const name of ['retry-after', 'x-request-id']) {
        const value = upstream.headers.get(name);
        if (value) headers[name] = value;
      }
      res.writeHead(upstream.status, headers);
      if ((headers['content-type'] || '').toLowerCase().startsWith('text/event-stream')) streamPath = pathname;
      if (upstream.body && upstream.ok && passthrough) {
        const tracker = chatStreamTracker();
        streamComplete = tracker.complete; sawUpstreamErrorFrame = tracker.sawErrorFrame;
        const source = Readable.fromWeb(upstream.body);
        // .pipe() does not forward source errors. After an upstream error frame the drop is just the upstream closing:
        // end normally so the frame already written still reaches the client (destroy would discard it).
        source.once('error', error => { if (tracker.sawErrorFrame()) tracker.stream.end(); else tracker.stream.destroy(error); });
        await pump(source.pipe(tracker.stream), res, pumpStop.signal, [source], touch);
      }
      else if (upstream.body) await pump(Readable.fromWeb(upstream.body), res, pumpStop.signal, [], touch);
      else res.end();
      notify({ type: 'request_finished', status: upstream.status, ...(closedAfterDone ? { clientClosedAfterDone: true } : {}) });
    } catch (error) {
      if (closedAfterDone && !aborter.signal.aborted) {
        // The answer was complete (legal finish + [DONE]) and the client simply stopped reading: a normal end.
        notify({ type: 'request_finished', status: 200, clientClosedAfterDone: true });
        if (!res.destroyed) res.destroy();
        return;
      }
      // Do not expose raw upstream exceptions, headers, prompts or credentials.
      notify({ type: aborter.signal.aborted ? 'request_aborted' : 'request_failed', ...(streamPath && !aborter.signal.aborted ? { stream: midStreamLogLine(error) } : {}) });
      if (!res.headersSent && !res.destroyed) {
        if (error.code === 'unsupported_protocol' && error.status >= 400 && error.status < 500) fail(error.status, error.code, error.message);
        else if (aborter.signal.aborted && !timedOut) fail(499, 'client_closed', 'The client closed the request');
        else fail(timedOut ? 504 : 502, 'upstream_error', preStreamMessage(error, { timedOut }));
      }
      else if (!res.destroyed && !res.writableEnded) {
        // No synthetic success/[DONE] and no automatic replay; a client that is still there gets the reason.
        // 上游已经发过一条错误帧（原样交给了客户端）之后连接才断：那条就是原因，不再追加、不标成可重试。
        if (streamPath && !aborter.signal.aborted && sawUpstreamErrorFrame()) res.end();
        else if (streamPath && !aborter.signal.aborted) failStream(midStreamMessage(error), midStreamRetryTag(error));
        else res.destroy();
      }
    } finally { clearTimeout(timer); clearTimeout(hardTimer); }
  });
  server.requestTimeout = timeoutMs;
  // 客户端（Claude Code / Codex）两轮请求之间常隔十几秒：Node 默认 5 秒就断开空闲连接，每轮都要重连。保持 65 秒。
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  return {
    server,
    listen(port = 0) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server.address()); });
      });
    },
    close() {
      server.closeIdleConnections();
      return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
