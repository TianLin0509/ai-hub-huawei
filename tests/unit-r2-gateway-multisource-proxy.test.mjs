// R2（2026-12-07）多个命名 API 源同时启用：本机反代按会话标识里的 __gw（默认源）/ __gw_<源 id>（其他源）把请求转给对应的上游；
// 后台不带工具的小请求在源配了快模型时改用快模型；Hub 热更新（POST /admin/gateway）支持整组 sources 载荷，也兼容原单源载荷。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { main, parseTag, gatewayFromSource, gatewaySourcesFromEnv, fastRoute } from '../core/company-proxy/server.mjs';

function sse(res, frames) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const f of frames) res.write('data: ' + (typeof f === 'string' ? f : JSON.stringify(f)) + '\n\n');
  res.end();
}
// 一个模拟上游：只认自己的 key；回一句带上游名字的话，记下收到的请求。
async function startUpstream(name, key, models) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    if (req.headers.authorization !== 'Bearer ' + key) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Invalid token"}}'); }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    seen.push({ url: req.url, model: body.model, tools: Array.isArray(body.tools) ? body.tools.length : 0 });
    if (!models.includes(body.model)) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"model not found"}}'); }
    sse(res, [{ id: 'x', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: name } }] },
      { id: 'x', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, '[DONE]']);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, seen, origin: `http://127.0.0.1:${server.address().port}` };
}
async function startProxy(t, env) {
  const dataDir = await mkdtemp(join(tmpdir(), 'r2-proxy-'));
  const key = 'b'.repeat(48);
  const running = main(['--data-dir', dataDir, '--port', '0', '--mock-upstream'], { env: { AI_HUB_COMPANY_PROXY_KEY: key, ...env } });
  const stateFile = join(dataDir, 'company-model-proxy', 'proxy-state.json');
  let port = 0;
  for (let i = 0; i < 100 && !port; i++) { try { port = JSON.parse(await readFile(stateFile, 'utf8')).port; } catch { await new Promise(r => setTimeout(r, 50)); } }
  assert.ok(port, 'proxy listening');
  const origin = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await fetch(origin + '/admin/shutdown', { method: 'POST', headers: { authorization: 'Bearer ' + key } }).catch(() => {});
    await running.catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });
  return { origin, key };
}
const chat = (p, tag, model) => fetch(p.origin + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key}.${tag}` },
  body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
const textOf = body => body.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).filter(x => x && x !== '[DONE]')
  .map(x => JSON.parse(x)).map(e => e.choices?.[0]?.delta?.content || '').join('');

test('会话标识：__gw = 默认源，__gw_<源 id> = 其他源；坏的源 id 不当网关会话', () => {
  assert.deepEqual(parseTag('s1__gw'), { sessionTag: 's1', pin: '', gateway: true, gatewayId: 'default' });
  assert.deepEqual(parseTag('s1__gw_src_1a2b3c4d'), { sessionTag: 's1', pin: '', gateway: true, gatewayId: 'src_1a2b3c4d' });
  assert.deepEqual(parseTag('s1__pin_personal'), { sessionTag: 's1', pin: 'personal' });
  assert.equal(parseTag('s1__gw_SRC-UPPER').gateway, undefined, '源 id 只收小写字母、数字、下划线');
  assert.equal(parseTag('bad tag__gw_src_1'), null);
});

test('快模型分流：只改 Claude 后台的轻量小请求；带工具、/compact 大请求、会议字幕、其他工具一律不改', () => {
  const cfg = { fastModel: 'fast-1' };
  const small = { model: 'big-1', max_tokens: 64, messages: [{ role: 'user', content: 'title' }] };
  assert.equal(fastRoute(cfg, small), 'fast-1');
  assert.equal(fastRoute(cfg, { ...small, max_tokens: undefined }), 'fast-1', '没写输出上限也算小请求');
  assert.equal(fastRoute(cfg, { ...small, tools: [{ name: 'read' }] }), null, '带工具的正式请求不改');
  assert.equal(fastRoute(cfg, { ...small, max_tokens: 32000 }), null, '输出上限大（/compact 一类）不改');
  assert.equal(fastRoute(cfg, { ...small, messages: [{ role: 'user', content: 'x'.repeat(40000) }] }), null, '上下文大（/compact 压缩请求）不改');
  assert.equal(fastRoute(cfg, small, { sessionTag: 'meeting-caption' }), null, '会议字幕不改');
  assert.equal(fastRoute(cfg, small, { kind: 'codex' }), null, '只认 Claude Code 的后台请求');
  assert.equal(fastRoute({ fastModel: '' }, small), null, '没配快模型不改');
  const c = gatewayFromSource({ baseURL: 'http://x/v1', apiKey: 'k', models: ['a', 'b'], model: 'a', fastModel: 'b' });
  assert.equal(c.fastModel, 'b');
  assert.equal(gatewayFromSource({ baseURL: 'http://x/v1', apiKey: 'k', models: ['a'], fastModel: 'zzz' }).fastModel, '', '快模型不在模型表里就不用');
  const list = gatewaySourcesFromEnv({ AI_HUB_API_GATEWAY_SOURCES: JSON.stringify([{ id: 'src_aa', baseURL: 'http://x/v1', apiKey: 'k', models: ['a'] }, { id: 'BAD', baseURL: 'http://y/v1', apiKey: 'k' }, { id: 'default', baseURL: 'http://z/v1', apiKey: 'k' }]) });
  assert.deepEqual(list.map(([id]) => id), ['src_aa'], '坏 id 与 default 不从这个变量进');
});

test('真实反代：两个源同时启用，按会话标识各走各的上游；后台小请求走快模型；热更新整组 sources', async t => {
  const a = await startUpstream('from-A', 'key-a', ['deepseek-v4.1-flash', 'glm-5.3-flash']); t.after(() => a.server.close());
  const b = await startUpstream('from-B', 'key-b', ['qwen3-235b', 'qwen3-8b']); t.after(() => b.server.close());
  const p = await startProxy(t, {
    AI_HUB_API_GATEWAY_URL: a.origin + '/v1', AI_HUB_API_GATEWAY_KEY: 'key-a', AI_HUB_API_GATEWAY_MODELS: 'deepseek-v4.1-flash,glm-5.3-flash', AI_HUB_API_GATEWAY_MODEL: 'deepseek-v4.1-flash',
    AI_HUB_API_GATEWAY_SOURCES: JSON.stringify([{ id: 'src_b0b0b0b0', baseURL: b.origin + '/v1', apiKey: 'key-b', models: ['qwen3-235b', 'qwen3-8b'], model: 'qwen3-235b', fastModel: 'qwen3-8b' }]),
  });
  // 默认源（__gw）→ 上游 A
  let res = await chat(p, 'sess1__gw', 'glm-5.3-flash');
  assert.equal(res.status, 200); assert.equal(textOf(await res.text()), 'from-A');
  assert.equal(a.seen.at(-1).model, 'glm-5.3-flash');
  // 其他源（__gw_<id>）→ 上游 B，用 B 的 key
  res = await chat(p, 'sess2__gw_src_b0b0b0b0', 'qwen3-235b');
  assert.equal(res.status, 200); assert.equal(textOf(await res.text()), 'from-B');
  assert.equal(b.seen.at(-1).model, 'qwen3-235b');
  assert.equal(a.seen.length, 1, '源 B 的请求没有发到 A');
  // /compact 一类大请求：同样不带工具，但消息很长，不改道
  res = await fetch(p.origin + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': `${p.key}.sess3__gw_src_b0b0b0b0` },
    body: JSON.stringify({ model: 'qwen3-235b', max_tokens: 64, messages: [{ role: 'user', content: 'x'.repeat(40000) }] }) });
  assert.equal(res.status, 200); await res.text();
  assert.equal(b.seen.at(-1).model, 'qwen3-235b', '/compact 大请求不走快模型');
  // Claude Code 后台不带工具的小请求（起标题）：源 B 配了快模型，改用 qwen3-8b
  res = await fetch(p.origin + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': `${p.key}.sess3__gw_src_b0b0b0b0` },
    body: JSON.stringify({ model: 'qwen3-235b', max_tokens: 64, messages: [{ role: 'user', content: 'title' }] }) });
  assert.equal(res.status, 200);
  assert.equal(b.seen.at(-1).model, 'qwen3-8b', '后台小请求改走快模型');
  // 带工具的正式请求不改道
  res = await fetch(p.origin + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': `${p.key}.sess3__gw_src_b0b0b0b0` },
    body: JSON.stringify({ model: 'qwen3-235b', max_tokens: 256, stream: true, tools: [{ name: 'read', input_schema: { type: 'object', properties: {} } }], messages: [{ role: 'user', content: 'go' }] }) });
  assert.equal(res.status, 200); await res.text();
  assert.equal(b.seen.at(-1).model, 'qwen3-235b');
  // 状态里列出两个源
  let status = await (await fetch(p.origin + '/admin/status', { headers: { authorization: 'Bearer ' + p.key } })).json();
  assert.deepEqual(Object.keys(status.gateway.sources).sort(), ['default', 'src_b0b0b0b0']);
  // 不存在的源：说人话，不落到别的源
  res = await chat(p, 'sess4__gw_src_nope', 'qwen3-235b');
  assert.equal(res.status, 503);
  // 热更新：整组 sources 载荷里去掉源 B → B 立即下线，默认源照旧
  const up = await fetch(p.origin + '/admin/gateway', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + p.key },
    body: JSON.stringify({ baseURL: a.origin + '/v1', apiKey: 'key-a', models: ['deepseek-v4.1-flash', 'glm-5.3-flash'], model: 'deepseek-v4.1-flash',
      sources: [{ id: 'default', baseURL: a.origin + '/v1', apiKey: 'key-a', models: ['deepseek-v4.1-flash', 'glm-5.3-flash'], model: 'deepseek-v4.1-flash' }] }) });
  assert.equal(up.status, 200);
  status = await (await fetch(p.origin + '/admin/status', { headers: { authorization: 'Bearer ' + p.key } })).json();
  assert.deepEqual(Object.keys(status.gateway.sources), ['default']);
  res = await chat(p, 'sess2__gw_src_b0b0b0b0', 'qwen3-235b');
  assert.equal(res.status, 503, '已删的源不再转发');
  res = await chat(p, 'sess1__gw', 'deepseek-v4.1-flash');
  assert.equal(res.status, 200); assert.equal(textOf(await res.text()), 'from-A');
  // 兼容原单源载荷：只给顶层字段也能更新默认源；空载荷清掉全部
  const legacy = await fetch(p.origin + '/admin/gateway', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + p.key }, body: '{}' });
  assert.equal(legacy.status, 200);
  status = await (await fetch(p.origin + '/admin/status', { headers: { authorization: 'Bearer ' + p.key } })).json();
  assert.equal(status.gateway.configured, false);
});

test('自定义认证在本机代理启动、热更新和原生 Messages 直通时与来源绑定', async t => {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* 消费请求 */ }
    calls.push({ path: req.url, h: req.headers });
    if (req.url.endsWith('/messages')) {
      sse(res, [{ type: 'message_stop' }]);
    } else {
      sse(res, [{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }, '[DONE]']);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseURL = 'http://127.0.0.1:' + server.address().port + '/v1';
  const replace = { name: 'X-codehub-token', mode: 'replace' };
  const extra = { name: 'X-Team', mode: 'extra', value: 'local-extra' };
  const named = { id: 'src_a', baseURL, apiKey: 'local-other', models: ['m'], headerAuth: extra };
  const p = await startProxy(t, {
    AI_HUB_API_GATEWAY_URL: baseURL, AI_HUB_API_GATEWAY_KEY: 'local-first', AI_HUB_API_GATEWAY_MODELS: 'm',
    AI_HUB_API_GATEWAY_HEADER: JSON.stringify(replace), AI_HUB_API_GATEWAY_SOURCES: JSON.stringify([named]),
  });
  assert.equal(textOf(await (await chat(p, 's1__gw', 'm')).text()), 'ok');
  assert.equal(calls[0].h.authorization, undefined);
  assert.equal(calls[0].h['x-codehub-token'], 'local-first');
  assert.equal(textOf(await (await chat(p, 's2__gw_src_a', 'm')).text()), 'ok');
  assert.equal(calls[1].h['x-team'], 'local-extra');
  assert.equal(calls[1].h.authorization, 'Bearer local-other');
  const hot = await fetch(p.origin + '/admin/gateway', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + p.key },
    body: JSON.stringify({ sources: [{ ...named, protocol: 'anthropic', headerAuth: null }] }) });
  assert.equal(hot.status, 200);
  const response = await fetch(p.origin + '/v1/messages', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': p.key + '.s3__gw_src_a' },
    body: JSON.stringify({ model: 'm', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(calls[2].path, '/v1/messages');
  assert.equal(calls[2].h['x-team'], undefined);
  assert.equal(calls[2].h.authorization, undefined);
  assert.equal(calls[2].h['x-api-key'], 'local-other');
  assert.equal(calls[2].h['anthropic-version'], '2023-06-01');
  assert.equal((await chat(p, 's2__gw_src_a', 'm')).status, 400);
  assert.equal(calls.length, 3);
  const migrated = await fetch(p.origin + '/admin/gateway', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + p.key },
    body: JSON.stringify({ sources: [{ ...named, protocol: 'anthropic', bearer: true, headerAuth: null }] }) });
  assert.equal(migrated.status, 200);
  const legacy = await fetch(p.origin + '/v1/messages', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': p.key + '.s4__gw_src_a' },
    body: JSON.stringify({ model: 'm', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal(legacy.status, 200);
  await legacy.text();
  assert.equal(calls[3].path, '/v1/messages');
  assert.equal(calls[3].h.authorization, 'Bearer local-other');
  assert.equal(calls[3].h['x-api-key'], undefined);
  const status = await fetch(p.origin + '/admin/status', { headers: { authorization: 'Bearer ' + p.key } });
  assert.doesNotMatch(await status.text(), /local-(first|other|extra)/);
});
