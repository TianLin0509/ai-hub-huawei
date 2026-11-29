'use strict';
// 会议实时字幕的「关思考」字段经本机代理：网关会话放行 chat_template_kwargs（只这一个、只留开关值），公司会话照旧剥掉
// （公司上游对未核实字段一律 422）。最后一条用真实代理进程逻辑 + 假网关，从字幕服务一路走到网关再回中文。
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const test = require('node:test');

const load = name => import(require('node:url').pathToFileURL(path.join(__dirname, '..', 'core', 'company-proxy', name)).href);
const BODY = () => ({ model: 'qwen3.8-27b', stream: true, messages: [{ role: 'user', content: 'hi' }],
  chat_template_kwargs: { enable_thinking: false, thinking: false, nested: { a: 1 }, 'bad key': true, long: 'x'.repeat(100) }, other_field: 1 });

test('DSH 适配：网关会话放行 chat_template_kwargs 的开关值，嵌套对象、怪名字、长串和别的未知字段都不转', async () => {
  const { createDshAdapter } = await load('adapters.mjs');
  const out = createDshAdapter({ defaultModel: 'GLM-5.2-WX', resolve: x => x, keepTemplateKwargs: () => true }).convertRequest(BODY());
  assert.deepEqual(out.chat_template_kwargs, { enable_thinking: false, thinking: false });
  assert.equal(out.other_field, undefined);
  const none = createDshAdapter({ defaultModel: 'GLM-5.2-WX', resolve: x => x, keepTemplateKwargs: () => true }).convertRequest({ ...BODY(), chat_template_kwargs: { nested: {} } });
  assert.equal('chat_template_kwargs' in none, false, '全被滤掉就不带空对象');
});
test('DSH 适配：公司会话（默认）照旧剥掉 chat_template_kwargs', async () => {
  const { createDshAdapter } = await load('adapters.mjs');
  const out = createDshAdapter({ defaultModel: 'GLM-5.2-WX' }).convertRequest(BODY());
  assert.equal('chat_template_kwargs' in out, false);
});
test('网关转发层不剥 chat_template_kwargs', async () => {
  const { gatewayBody } = await load('gateway-provider.mjs');
  assert.deepEqual(gatewayBody({ model: 'm', messages: [], chat_template_kwargs: { enable_thinking: false } }).chat_template_kwargs, { enable_thinking: false });
});

// ---------- 真实代理 + 假网关 + 字幕服务 ----------
const GW_KEY = 'sk-caption-gateway', MODELS = ['qwen3.8-27b', 'deepseek-v4.1-flash'];
async function startGateway() {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    if (req.headers.authorization !== 'Bearer ' + GW_KEY) { res.writeHead(401); return res.end(); }
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: MODELS.map(id => ({ id })) })); }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')); seen.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ id: 'c', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: '我们先看 SRS 配置' } }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ id: 'c', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, seen, origin: `http://127.0.0.1:${server.address().port}` };
}
test('端到端：字幕服务 → 本机代理（网关会话）→ 网关收到关思考字段 → 推回中文', async t => {
  const gw = await startGateway(); t.after(() => gw.server.close());
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caption-proxy-')), key = 'c'.repeat(48);
  const { main } = await load('server.mjs');
  const running = main(['--data-dir', dataDir, '--port', '0', '--mock-upstream'], { env: { AI_HUB_COMPANY_PROXY_KEY: key,
    AI_HUB_API_GATEWAY_URL: gw.origin + '/v1', AI_HUB_API_GATEWAY_KEY: GW_KEY, AI_HUB_API_GATEWAY_MODELS: MODELS.join(','), AI_HUB_API_GATEWAY_MODEL: MODELS[0] } });
  let port = 0;
  for (let i = 0; i < 100 && !port; i++) { try { port = JSON.parse(fs.readFileSync(path.join(dataDir, 'company-model-proxy', 'proxy-state.json'), 'utf8')).port; } catch { await new Promise(r => setTimeout(r, 50)); } }
  assert.ok(port, 'proxy listening');
  t.after(async () => {
    await fetch(`http://127.0.0.1:${port}/admin/shutdown`, { method: 'POST', headers: { authorization: 'Bearer ' + key } }).catch(() => {});
    await running.catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  // Hub 侧看到的配置：endpoint.json（反代地址和 key）+ 网关已保存 key
  fs.writeFileSync(path.join(dataDir, 'company-model-proxy', 'endpoint.json'), JSON.stringify({ port, key }));
  fs.mkdirSync(path.join(dataDir, 'api-gateway'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'api-gateway', 'gateway.json'), JSON.stringify({ encryptedKey: 'x', models: MODELS, model: MODELS[0] }));

  const { MeetingCaption } = require('../core/company-assistant/meeting-caption');
  const meeting = { id: 'meet-e2e', state: 'recording' }, events = [];
  const companion = { a: { deps: { dataDir } }, load: () => meeting, peek: () => meeting, glossary: { apply: s => s, read: () => ({ terms: [] }) },
    asr: { status: () => ({ ready: true }), transcribe: async () => ({ text: 'Let us check the SRS configuration first', lang: '<|en|>' }) },
    engineFor: () => ({ harness: 'api-gateway', model: 'qwen3.8-27b', choice: { kind: 'api-gateway', model: 'qwen3.8-27b' } }) };
  const tmpDir = path.join(dataDir, 'cap');
  const cap = new MeetingCaption(companion, { send: (ch, p) => events.push([ch, p]), tmpDir });
  const on = await cap.set({ meetingId: meeting.id, enabled: true });
  assert.equal(on.ok, true, JSON.stringify(on)); assert.equal(on.route.gateway, true);
  await cap.audio({ meetingId: meeting.id, at: 100, data: Buffer.from('RIFF').toString('base64') });
  const t0 = Date.now(); while (!events.some(e => e[1].state === 'zh' || e[1].state === 'skip') && Date.now() - t0 < 8000) await new Promise(r => setTimeout(r, 20));
  const zh = events.find(e => e[1].state === 'zh' || e[1].state === 'skip')[1];
  assert.equal(zh.state, 'zh', JSON.stringify(zh)); assert.equal(zh.zh, '我们先看 SRS 配置');
  assert.equal(gw.seen.length, 1);
  assert.equal(gw.seen[0].model, 'qwen3.8-27b');
  assert.deepEqual(gw.seen[0].chat_template_kwargs, { enable_thinking: false, thinking: false });
  cap.close();
});

// 网关 GLM 关思考不生效：只出思考、到上限 finish_reason=length 也没正文。别的会话反代会补一句「想了太久」的人话正文，
// 字幕请求（会话标识 meeting-caption）不补——补了会被当成译文显示，也不会换备选快模型。
test('真实反代：字幕请求遇到只想不答的网关模型，不注入「想了太久」提示；别的会话照旧注入', async t => {
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'glm-5.3-flash' }] })); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ id: 'c', model: 'glm-5.3-flash', choices: [{ index: 0, delta: { reasoning_content: '让我想想……' } }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ id: 'c', model: 'glm-5.3-flash', choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caption-think-')), key = 'd'.repeat(48);
  const { main } = await load('server.mjs');
  const running = main(['--data-dir', dataDir, '--port', '0', '--mock-upstream'], { env: { AI_HUB_COMPANY_PROXY_KEY: key,
    AI_HUB_API_GATEWAY_URL: `http://127.0.0.1:${server.address().port}/v1`, AI_HUB_API_GATEWAY_KEY: GW_KEY, AI_HUB_API_GATEWAY_MODELS: 'glm-5.3-flash', AI_HUB_API_GATEWAY_MODEL: 'glm-5.3-flash' } });
  let port = 0;
  for (let i = 0; i < 100 && !port; i++) { try { port = JSON.parse(fs.readFileSync(path.join(dataDir, 'company-model-proxy', 'proxy-state.json'), 'utf8')).port; } catch { await new Promise(r => setTimeout(r, 50)); } }
  assert.ok(port);
  t.after(async () => {
    await fetch(`http://127.0.0.1:${port}/admin/shutdown`, { method: 'POST', headers: { authorization: 'Bearer ' + key } }).catch(() => {});
    await running.catch(() => {}); fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const ask = tag => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}.${tag}__gw` },
    body: JSON.stringify({ model: 'glm-5.3-flash', stream: true, max_tokens: 200, messages: [{ role: 'user', content: 'Translate: hello' }] }) }).then(r => r.text());
  assert.doesNotMatch(await ask('meeting-caption'), /想了太久/);
  assert.match(await ask('dsh-other'), /想了太久/, '对照：普通会话仍补提示（证明上面不是因为网关没回思考）');
});
