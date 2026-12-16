// 2026-12-16 Claude Code 在 HUB-H 里提速 ①：网关目录没声明 anthropic 的模型也自动试直通 /v1/messages。
// 背景（绿区 12-16 实测）：部门网关对 deepseek-v4.1-flash 的 /v1/messages 实际可用，但目录没声明，HUB-H 里 Claude Code 的请求
// 一律被转成 chat（反代日志 94 条全是 chat），用不上网关提示缓存，网关 chat 接口变慢时跟着慢；裸跑 claude 直连 messages 不受影响。
// 这里锁住：① 没声明的模型先直通；② 网关不认（400/404…）自动转 chat 重发、客户端拿到正常回答，并记住（文件，重启后仍在），
// 之后直接走 chat 不再先试；③ 内容本身不合法（chat 也失败）不误记；④ 能力表「改回转 chat」（chatOnly）与总开关=0 回到老路径。
// 12-16 两家审查后补（每条在审查前的代码上会失败）：参数类 400 / 直通成功过的模型 / chat 没答完都不记；501 只发一次 messages；
// 后台小请求、带图、关思考的模型不自动直通、直通不改上限和思考；非流式残缺流报错；「再试原生」清记忆；能力表显示实际接口。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { main } from '../core/company-proxy/server.mjs';
import { createNativeProbe, nativeProbeKey, nativeUnsupported, NO_TTL_MS } from '../core/company-proxy/native-probe.mjs';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const GOOD_KEY = 'sk-test-gateway-key';
const MODELS = ['deepseek-v4.1-flash', 'chat-only-model', 'bad-both', 'param-400', 'flaky', 'chat-broken', 'nie-501', 'cut-native', 'cut-tool', 'param-unsup', 'chat-err2', 'chat-empty', 'chat-nofinish', 'cache-400', 'fmt-400', 'generic-400'];
const UNSUPPORTED = '{"error":{"message":"该渠道不支持 Anthropic 接口（/v1/messages）","type":"new_api_error"}}';

function sse(res, frames, named = false) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const f of frames) res.write((named && f.type ? `event: ${f.type}\n` : '') + 'data: ' + (typeof f === 'string' ? f : JSON.stringify(f)) + '\n\n');
  res.end();
}
const nativeOk = model => [
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: 5, cache_read_input_tokens: 900, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'NATIVE' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
  { type: 'message_stop' }];
async function startGateway() {
  const seen = [];
  const state = { flakyOk: true };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seen.push({ path: req.url, model: body.model, body });
    const reject = (status, text) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(text); };
    if (req.url === '/v1/messages') {
      // 网关对这个渠道不支持 messages：New API 常见回法是 400 参数错误
      if (['chat-only-model', 'bad-both', 'chat-broken'].includes(body.model)) return reject(400, UNSUPPORTED);
      // 支持 messages，但这一条的参数不合法（思考签名等）：参数类 400
      if (body.model === 'param-400') return reject(400, '{"error":{"message":"messages.1.content.0.signature: invalid thinking signature","type":"invalid_request_error"}}');
      // 12-16 复核反例：文字里有 unsupported，但说的是参数
      if (body.model === 'param-unsup') return reject(400, '{"error":{"message":"Unsupported parameter: thinking.budget_tokens","type":"invalid_request_error"}}');
      if (['chat-err2', 'chat-empty', 'chat-nofinish'].includes(body.model)) return reject(400, UNSUPPORTED);
      // 12-16 第三轮反例：缓存提示、输出格式被拒，以及只说「转换失败」说不清原因
      if (body.model === 'cache-400') return reject(400, '{"error":{"message":"convert request failed: invalid cache_control","type":"new_api_error"}}');
      if (body.model === 'fmt-400') return reject(400, '{"error":{"message":"Unsupported output format: json_schema","type":"invalid_request_error"}}');
      if (body.model === 'generic-400') return reject(400, '{"error":{"message":"convert request failed: unsupported","type":"new_api_error"}}');
      if (body.model === 'flaky' && !state.flakyOk) return reject(400, UNSUPPORTED);
      if (body.model === 'nie-501') return reject(501, '{"error":{"message":"Not Implemented"}}');
      // 残缺流：出了半句就断（没有 message_stop）
      if (body.model === 'cut-native') return sse(res, nativeOk(body.model).slice(0, 3), true);
      if (body.model === 'cut-tool') return sse(res, [nativeOk(body.model)[0],
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name: 'Read', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_pa' } },
        { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' }], true);
      return sse(res, nativeOk(body.model), true);
    }
    // chat 接口：bad-both 的内容本身不合法，chat 也 400；chat-broken 回 200 但流中途断（没有 [DONE]）
    if (body.model === 'bad-both') return reject(400, '{"error":{"message":"invalid content","type":"invalid_request_error"}}');
    if (body.model === 'chat-broken') return sse(res, [{ id: 'c1', model: 'x', choices: [{ index: 0, delta: { role: 'assistant', content: 'CH' } }] }]);
    // 12-16 复核反例：chat 200 但其实失败——error 不是首字段、只有 [DONE]、有正文没结束原因
    if (body.model === 'chat-err2') return sse(res, [{ id: 'x', error: { message: 'upstream failed' } }, '[DONE]']);
    if (body.model === 'chat-empty') return sse(res, ['[DONE]']);
    if (body.model === 'chat-nofinish') return sse(res, [{ id: 'c1', model: 'x', choices: [{ index: 0, delta: { role: 'assistant', content: 'CH' } }] }, '[DONE]']);
    sse(res, [
      { id: 'c1', model: 'x', choices: [{ index: 0, delta: { role: 'assistant', content: 'CHAT' } }] },
      { id: 'c1', model: 'x', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { id: 'c1', model: 'x', choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }, '[DONE]']);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, seen, state, origin: `http://127.0.0.1:${server.address().port}` };
}
async function startProxy(t, gatewayOrigin, extraEnv = {}, dataDir = null) {
  const own = !dataDir;
  dataDir = dataDir || await mkdtemp(join(tmpdir(), 'gw-auto-'));
  const key = 'c'.repeat(48);
  const env = { AI_HUB_COMPANY_PROXY_KEY: key, AI_HUB_API_GATEWAY_URL: gatewayOrigin + '/v1', AI_HUB_API_GATEWAY_KEY: GOOD_KEY,
    AI_HUB_API_GATEWAY_MODELS: MODELS.join(','), AI_HUB_API_GATEWAY_MODEL: 'deepseek-v4.1-flash', AI_HUB_API_GATEWAY_NATIVE: '', ...extraEnv };
  const running = main(['--data-dir', dataDir, '--port', '0', '--mock-upstream'], { env });
  const stateFile = join(dataDir, 'company-model-proxy', 'proxy-state.json');
  let port = 0;
  for (let i = 0; i < 100 && !port; i++) { try { const s = JSON.parse(await readFile(stateFile, 'utf8')); if (s.pid === process.pid || s.port) port = s.port; } catch { await new Promise(r => setTimeout(r, 50)); } }
  assert.ok(port, 'proxy listening');
  const origin = `http://127.0.0.1:${port}`;
  const stop = async () => {
    await fetch(origin + '/admin/shutdown', { method: 'POST', headers: { authorization: 'Bearer ' + key } }).catch(() => {});
    await running.catch(() => {});
  };
  t.after(async () => { await stop(); if (own) await rm(dataDir, { recursive: true, force: true }); });
  return { origin, key, dataDir, stop };
}
const claudeAsk = (p, tag, body) => fetch(p.origin + '/v1/messages', { method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': `${p.key}.${tag}__gw`, 'anthropic-version': '2023-06-01' }, body: JSON.stringify(body) });
const ask = model => ({ model, max_tokens: 64, stream: true, tools: [{ name: 'Read', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: 'hi' }] });
const memory = async p => { try { return JSON.parse(await readFile(join(p.dataDir, 'company-model-proxy', 'gateway-native.json'), 'utf8')).entries; } catch { return {}; } };
const paths = (gw, from = 0) => gw.seen.slice(from).map(x => x.path);

test('自动直通：目录没声明的模型，Claude 请求先走 /v1/messages，缓存用量原样回到客户端；上限与思考照调用方原样发', async t => {
  const gw = await startGateway(); t.after(() => gw.server.close());
  const p = await startProxy(t, gw.origin);
  const r = await claudeAsk(p, 'a1', ask('deepseek-v4.1-flash'));
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.match(text, /NATIVE/);
  assert.match(text, /"cache_read_input_tokens":900/);
  assert.deepEqual(paths(gw), ['/v1/messages']);
  // 审查前：max_tokens 64 被抬到 2048 并加上 thinking.enabled（GLM 小预算写法套到了没声明的模型）
  assert.equal(gw.seen[0].body.max_tokens, 64);
  assert.equal(gw.seen[0].body.thinking, undefined);
  const mem = await memory(p);
  assert.equal(Object.values(mem)[0].ok, true, '直通成功记下 ok');
});

test('自动回落：网关说不支持（400 unsupported）→ 同一条请求转 chat 重发，客户端拿到正常回答；记住后直接走 chat，重启反代后仍记得', async t => {
  const gw = await startGateway(); t.after(() => gw.server.close());
  const dataDir = await mkdtemp(join(tmpdir(), 'gw-auto-mem-')); t.after(() => rm(dataDir, { recursive: true, force: true }));
  const p = await startProxy(t, gw.origin, {}, dataDir);
  const r1 = await claudeAsk(p, 'b1', ask('chat-only-model'));
  assert.equal(r1.status, 200, '回落后正常回答');
  const t1 = await r1.text();
  assert.match(t1, /CHAT/);
  assert.match(t1, /message_start/, '回落的 chat 回包被转回 Anthropic 流');
  assert.deepEqual(paths(gw), ['/v1/messages', '/v1/chat/completions']);
  const r2 = await claudeAsk(p, 'b1', ask('chat-only-model'));
  assert.equal(r2.status, 200); await r2.text();
  assert.deepEqual(paths(gw, 2), ['/v1/chat/completions'], '记住了：第二次不再先试直通');
  await p.stop();
  const p2 = await startProxy(t, gw.origin, {}, dataDir);
  const before = gw.seen.length;
  const r3 = await claudeAsk(p2, 'b2', ask('chat-only-model'));
  assert.equal(r3.status, 200); await r3.text();
  assert.deepEqual(paths(gw, before), ['/v1/chat/completions'], '反代重启后仍记得');
  // 同一网关上别的模型不受影响
  const r4 = await claudeAsk(p2, 'b2', ask('deepseek-v4.1-flash'));
  await r4.text();
  assert.equal(gw.seen.at(-1).path, '/v1/messages');
});

test('不误记：内容本身不合法（直通 400、chat 也 400）→ 客户端拿到报错，但不记成「不支持直通」', async t => {
  const gw = await startGateway(); t.after(() => gw.server.close());
  const p = await startProxy(t, gw.origin);
  const r1 = await claudeAsk(p, 'c1', ask('bad-both'));
  assert.ok(r1.status >= 400 && r1.status < 500);
  await r1.text();
  const r2 = await claudeAsk(p, 'c1', ask('bad-both'));
  await r2.text();
  assert.deepEqual(paths(gw), ['/v1/messages', '/v1/chat/completions', '/v1/messages', '/v1/chat/completions'], '下一次仍先试直通');
});

test('不误记（审查 P1）：参数类 400（思考签名不合法）只回落这一条，下一条仍先试直通', async t => {
  const gw = await startGateway(); t.after(() => gw.server.close());
  const p = await startProxy(t, gw.origin);
  const r1 = await claudeAsk(p, 'c2', ask('param-400'));
  assert.equal(r1.status, 200); assert.match(await r1.text(), /CHAT/);
  const r2 = await claudeAsk(p, 'c2', ask('param-400'));
  await r2.text();
  assert.deepEqual(paths(gw), ['/v1/messages', '/v1/chat/completions', '/v1/messages', '/v1/chat/completions']);
  assert.deepEqual(await memory(p), {});
});

test('不误记（审查 P1）：直通成功过的模型，单次「不支持」类 400 只回落这一条，不关 24 小时', async t => {
  const gw = await startGateway(); t.after(() => gw.server.close());
  const p = await startProxy(t, gw.origin);
  await (await claudeAsk(p, 'c3', ask('flaky'))).text();
  gw.state.flakyOk = false;
  const r = await claudeAsk(p, 'c3', ask('flaky'));
  assert.match(await r.text(), /CHAT/);
  gw.state.flakyOk = true;
  await (await claudeAsk(p, 'c3', ask('flaky'))).text();
  assert.deepEqual(paths(gw), ['/v1/messages', '/v1/messages', '/v1/chat/completions', '/v1/messages']);
  assert.equal(Object.values(await memory(p))[0].ok, true);
});

test('不误记（审查 P1）：转 chat 后 HTTP 200 但流中途断（没答完）→ 不记', async t => {
  const gw = await startGateway(); t.after(() => gw.server.close());
  const p = await startProxy(t, gw.origin);
  const r = await claudeAsk(p, 'c4', ask('chat-broken'));
  await r.text();
  assert.deepEqual(await memory(p), {});
  await (await claudeAsk(p, 'c4', ask('chat-broken'))).text();
  assert.deepEqual(paths(gw), ['/v1/messages', '/v1/chat/completions', '/v1/messages', '/v1/chat/completions'], '下一条仍先试直通');
});

test('不误记（复核 P1）：报错文字带 unsupported 但说的是参数；chat 200 却没答完（error 非首字段 / 只有 [DONE] / 没结束原因）→ 都不记', async t => {
  const gw = await startGateway(); t.after(() => gw.server.close());
  const p = await startProxy(t, gw.origin);
  for (const m of ['param-unsup', 'cache-400', 'fmt-400', 'generic-400', 'chat-err2', 'chat-empty', 'chat-nofinish']) {
    await (await claudeAsk(p, 'c5', ask(m))).text();
    const before = gw.seen.length;
    await (await claudeAsk(p, 'c5', ask(m))).text();
    assert.equal(gw.seen[before].path, '/v1/messages', `${m}：下一条仍先试直通`);
  }
  assert.deepEqual(await memory(p), {});
  // 非流式同样按转换后的完整性判断
  const r = await claudeAsk(p, 'c5', { ...ask('chat-empty'), stream: false });
  assert.equal(r.status, 502); await r.text();
  assert.deepEqual(await memory(p), {});
});

test('501（审查 P1）：只发一次 messages 就转 chat，不走 5xx 退避重试', async t => {
  const gw = await startGateway(); t.after(() => gw.server.close());
  const p = await startProxy(t, gw.origin);
  const started = Date.now();
  const r = await claudeAsk(p, 'f1', ask('nie-501'));
  assert.equal(r.status, 200); assert.match(await r.text(), /CHAT/);
  assert.ok(Date.now() - started < 1400, `没有退避等待（${Date.now() - started}ms）`);
  assert.deepEqual(paths(gw), ['/v1/messages', '/v1/chat/completions']);
  assert.equal(Object.values(await memory(p))[0].ok, false, '接口不支持（501）记下');
});

test('不自动直通（审查 P1）：后台小请求（不带工具）、带图片、用户关了思考的模型照旧走 chat', async t => {
  const gw = await startGateway(); t.after(() => gw.server.close());
  const p = await startProxy(t, gw.origin, { AI_HUB_API_GATEWAY_NO_THINK: 'chat-only-model' });
  await (await claudeAsk(p, 'g1', { model: 'deepseek-v4.1-flash', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'title' }] })).text();
  const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } };
  await (await claudeAsk(p, 'g1', { ...ask('deepseek-v4.1-flash'), messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, img] }] })).text();
  await (await claudeAsk(p, 'g1', { ...ask('deepseek-v4.1-flash'), messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [img] }] }] })).text();
  await (await claudeAsk(p, 'g1', ask('chat-only-model'))).text();
  assert.deepEqual(paths(gw), ['/v1/chat/completions', '/v1/chat/completions', '/v1/chat/completions', '/v1/chat/completions']);
  assert.doesNotMatch(JSON.stringify(gw.seen.map(x => x.body)), /iVBORw0KGgo/, '原图没发给网关');
});

test('一键切回：能力表「改回转 chat」（CHAT_ONLY）与总开关 NATIVE_AUTO=0 都回到转 chat', async t => {
  const gw = await startGateway(); t.after(() => gw.server.close());
  const p = await startProxy(t, gw.origin, { AI_HUB_API_GATEWAY_CHAT_ONLY: 'deepseek-v4.1-flash' });
  const r = await claudeAsk(p, 'd1', ask('deepseek-v4.1-flash'));
  assert.match(await r.text(), /CHAT/);
  assert.equal(gw.seen.at(-1).path, '/v1/chat/completions');
  const q = await startProxy(t, gw.origin, { AI_HUB_API_GATEWAY_NATIVE_AUTO: '0' });
  const r2 = await claudeAsk(q, 'd2', ask('deepseek-v4.1-flash'));
  assert.match(await r2.text(), /CHAT/);
  assert.equal(gw.seen.at(-1).path, '/v1/chat/completions');
  // 目录声明了的模型，用户点了「改回转 chat」也转 chat
  const s = await startProxy(t, gw.origin, { AI_HUB_API_GATEWAY_NATIVE: 'deepseek-v4.1-flash', AI_HUB_API_GATEWAY_CHAT_ONLY: 'deepseek-v4.1-flash' });
  const r3 = await claudeAsk(s, 'd3', ask('deepseek-v4.1-flash'));
  await r3.text();
  assert.equal(gw.seen.at(-1).path, '/v1/chat/completions');
});

test('「再试原生」（审查 P1）：热更新载荷带 forgetNative 清掉反代里这个模型的「不支持」记忆，下一条再试直通', async t => {
  const gw = await startGateway(); t.after(() => gw.server.close());
  const p = await startProxy(t, gw.origin);
  await (await claudeAsk(p, 'h1', ask('chat-only-model'))).text();
  assert.equal(Object.values(await memory(p))[0].ok, false);
  const admin = await fetch(p.origin + '/admin/gateway', { method: 'POST', headers: { authorization: 'Bearer ' + p.key, 'content-type': 'application/json' },
    body: JSON.stringify({ sources: [{ id: 'default', baseURL: gw.origin + '/v1', apiKey: GOOD_KEY, models: MODELS, model: 'deepseek-v4.1-flash', nativeAuto: true }], forgetNative: ['chat-only-model'] }) });
  assert.equal(admin.status, 200);
  assert.deepEqual(await memory(p), {});
  const before = gw.seen.length;
  await (await claudeAsk(p, 'h1', ask('chat-only-model'))).text();
  assert.equal(gw.seen[before].path, '/v1/messages');
});

test('记忆：记 no 的 24 小时内不再试，过期后再试；按源 + 网关地址 + 模型分开记；只有「不支持」类报错算数', () => {
  let t = 1000;
  const probe = createNativeProbe({ now: () => t });
  const k = nativeProbeKey('default', 'http://gw.example/v1', 'm');
  assert.equal(probe.shouldTry(k), true);
  probe.markNo(k, 400);
  assert.equal(probe.shouldTry(k), false);
  assert.equal(probe.shouldTry(nativeProbeKey('default', 'http://other.example/v1', 'm')), true, '别的网关不受影响');
  t += NO_TTL_MS + 1;
  assert.equal(probe.shouldTry(k), true, '过期后再试');
  probe.markNo(k, 404);
  assert.equal(probe.forget(k), true);
  assert.equal(probe.shouldTry(k), true, 'forget 后立刻再试');
  for (const s of [404, 405, 501]) assert.equal(nativeUnsupported(s, ''), true);
  assert.equal(nativeUnsupported(400, UNSUPPORTED), true);
  assert.equal(nativeUnsupported(400, '{"error":{"message":"该模型不支持此接口"}}'), true);
  assert.equal(nativeUnsupported(400, '{"error":{"message":"messages.1.content.0.signature: invalid thinking signature"}}'), false);
  assert.equal(nativeUnsupported(422, '{"detail":"max_tokens: Input should be less than 8192"}'), false);
  assert.equal(nativeUnsupported(400, '{"error":{"message":"Unsupported parameter: thinking.budget_tokens"}}'), false);
  assert.equal(nativeUnsupported(400, '{"error":{"message":"This model does not support tool_choice=required"}}'), false);
  assert.equal(nativeUnsupported(400, '{"error":{"message":"该渠道不支持 Anthropic 协议"}}'), true);
  assert.equal(nativeUnsupported(400, '{"error":{"message":"convert request failed: invalid cache_control"}}'), false);
  assert.equal(nativeUnsupported(400, '{"error":{"message":"Unsupported output format: json_schema"}}'), false);
  assert.equal(nativeUnsupported(400, '{"error":{"message":"convert request failed: unsupported"}}'), false, '说不清原因的只回落这一条');
  assert.equal(nativeUnsupported(400, '{"error":{"message":"endpoint /v1/messages is not supported for this model"}}'), true);
});

test('自动回落也覆盖非流式带工具请求；非流式后台小请求直接走 chat', async t => {
  const gw = await startGateway(); t.after(() => gw.server.close());
  const p = await startProxy(t, gw.origin);
  const r = await claudeAsk(p, 'e1', { ...ask('chat-only-model'), stream: false });
  assert.equal(r.status, 200);
  const msg = await r.json();
  assert.equal(msg.content.find(b => b.type === 'text')?.text, 'CHAT');
  assert.deepEqual(paths(gw), ['/v1/messages', '/v1/chat/completions']);
  const r2 = await claudeAsk(p, 'e1', { model: 'deepseek-v4.1-flash', max_tokens: 64, messages: [{ role: 'user', content: 'title' }] });
  assert.equal(r2.status, 200); await r2.json();
  assert.deepEqual(paths(gw, 2), ['/v1/chat/completions']);
});

test('非流式残缺流（审查 P0）：没收到 message_stop、工具参数 JSON 不完整 → 报错，不当成功交回半截回答或 {} 参数', async t => {
  const gw = await startGateway(); t.after(() => gw.server.close());
  const p = await startProxy(t, gw.origin);
  const r1 = await claudeAsk(p, 'k1', { ...ask('cut-native'), stream: false });
  assert.equal(r1.status, 502, '半句就断的回答不当成功');
  await r1.text();
  const r2 = await claudeAsk(p, 'k1', { ...ask('cut-tool'), stream: false });
  assert.equal(r2.status, 502, '工具参数不完整不换成 {}');
  await r2.text();
  // 目录声明直通的模型（审查前的老直通）同样校验
  const q = await startProxy(t, gw.origin, { AI_HUB_API_GATEWAY_NATIVE: 'cut-native' });
  const r3 = await claudeAsk(q, 'k2', { model: 'cut-native', max_tokens: 64, messages: [{ role: 'user', content: 'title' }] });
  assert.equal(r3.status, 502);
  await r3.text();
});

test('Hub 侧：能力表按设置和反代记忆显示 Claude 实际走哪条接口；「恢复原生」改设置，反代没在跑时直接清记忆文件', t => {
  const gateway = require('../core/api-gateway.js');
  const health = require('../renderer/api-gateway-health.js');
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'gw-auto-hub-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  fs.mkdirSync(join(dataDir, 'api-gateway'), { recursive: true });
  fs.writeFileSync(gateway.file(dataDir), JSON.stringify({ baseURL: 'http://models.example/v1', models: ['deepseek-v4.1-flash', 'glm-5.3-flash', 'qwen-x'], noThinking: ['qwen-x'] }));
  assert.deepEqual(gateway.read(dataDir).claudeChatOnly, []);
  assert.deepEqual(gateway.setClaudeNative(dataDir, 'deepseek-v4.1-flash', false).claudeChatOnly, ['deepseek-v4.1-flash']);
  assert.equal(gateway.claudeRouteOf(dataDir)('deepseek-v4.1-flash').route, 'chat-manual');
  assert.deepEqual(gateway.setClaudeNative(dataDir, 'deepseek-v4.1-flash', true).claudeChatOnly, []);
  assert.throws(() => gateway.setClaudeNative(dataDir, 'bad name', false), /模型名不对/);
  // 反代记下的「不支持」：能力表显示已自动转 chat 和「现在再试」；清掉后回到「优先原生」
  const memFile = join(dataDir, 'company-model-proxy', 'gateway-native.json');
  fs.mkdirSync(join(dataDir, 'company-model-proxy'), { recursive: true });
  fs.writeFileSync(memFile, JSON.stringify({ version: 1, entries: { 'default|models.example|glm-5.3-flash': { ok: false, at: Date.now(), status: 400 }, 'default|models.example|deepseek-v4.1-flash': { ok: true, at: Date.now() } } }));
  const route = gateway.claudeRouteOf(dataDir);
  assert.equal(route('glm-5.3-flash').route, 'chat-auto');
  assert.equal(route('deepseek-v4.1-flash').route, 'native-ok');
  assert.equal(route('qwen-x').route, 'chat-nothink');
  const ok = { id: 'm', ok: true, firstTextMs: 1000, tools: true, endpoints: ['openai'] };
  assert.match(health.rowHtml({ ...ok, claude: route('glm-5.3-flash') }, false), /自动转 chat[^<]*<button[^>]*data-api-gw-act="claude-native"/);
  assert.match(health.rowHtml({ ...ok, claude: { route: 'auto' } }, false), /data-api-gw-act="claude-chat"/);
  assert.match(health.rowHtml({ ...ok, claude: { route: 'chat-manual' } }, false), /data-api-gw-act="claude-native"/);
  assert.match(health.rowHtml({ id: 'never-checked', pending: true }, false), /data-api-gw-act="claude-chat"/, '没体检过的行也有按钮');
  // 没体检过（health 为空）时按模型名临时建行：用主进程给的 claudeRoutes 显示实际接口（改回 chat 后要看到「恢复原生」）
  const table = health.tableHtml({ gateway: { models: ['deepseek-v4.1-flash'] }, health: null, claudeRoutes: { 'deepseek-v4.1-flash': { route: 'chat-manual' } } }, false);
  assert.match(table, /data-api-gw-act="claude-native"/);
  // 没体检过的手填模型也有行（claudeRoutes 里有，目录 models 里没有）
  const table2 = health.tableHtml({ gateway: { models: ['deepseek-v4.1-flash'] }, health: null, claudeRoutes: { 'deepseek-v4.1-flash': { route: 'auto' }, 'my-model-0101': { route: 'chat-manual' } } }, false);
  assert.match(table2, /data-api-gw-row="my-model-0101"[\s\S]*?data-api-gw-act="claude-native"/);
  // 手填模型也进能力表（之前不列，没有入口）
  const raw = JSON.parse(fs.readFileSync(gateway.file(dataDir), 'utf8'));
  fs.writeFileSync(gateway.file(dataDir), JSON.stringify({ ...raw, customModels: ['my-model-0101'] }));
  fs.writeFileSync(join(dataDir, 'api-gateway', 'health.json'), JSON.stringify({ at: Date.now(), results: { 'my-model-0101': { id: 'my-model-0101', ok: true, firstTextMs: 900, tools: true, endpoints: ['openai'] } } }));
  const row = gateway.healthView(dataDir).rows.find(r => r.id === 'my-model-0101');
  assert.ok(row && row.ok && row.claude?.route, '手填模型有行、有实际接口');
  assert.equal(gateway.forgetNativeMemory(dataDir, ['glm-5.3-flash']), true);
  assert.equal(gateway.claudeRouteOf(dataDir)('glm-5.3-flash').route, 'auto');
  // 总开关关了：如实显示，不显示「优先原生」
  const prev = process.env.AI_HUB_API_GATEWAY_NATIVE_AUTO;
  process.env.AI_HUB_API_GATEWAY_NATIVE_AUTO = '0';
  try {
    assert.equal(gateway.claudeRouteOf(dataDir)('glm-5.3-flash').route, 'off');
    assert.match(health.rowHtml({ ...ok, claude: { route: 'off' } }, false), /整体关闭/);
  } finally { if (prev === undefined) delete process.env.AI_HUB_API_GATEWAY_NATIVE_AUTO; else process.env.AI_HUB_API_GATEWAY_NATIVE_AUTO = prev; }
});
