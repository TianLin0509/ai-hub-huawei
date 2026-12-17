'use strict';

// P24（2026-12-09）自有接口「测试连接」的错误形态：每种都要一句人话原因 + 下一步。
// 起因：真机对 DeepSeek 实测——Anthropic 格式接口（/anthropic）没有模型列表，Claude Code 测试连接必失败；
// 地址多一级 /v1、路径写错只回一句「详情里是接口原话」；连不上时提示公司内网 / VPN、让点不存在的「重试」。
// 全部用假的 fetch，不发真实请求。
const test = require('node:test');
const assert = require('node:assert/strict');
const { probeOwnApi } = require('../main/ipc/company-api-probe');

const KEY = 'k-p24-abcdef123';
const json = (status, body) => new Response(JSON.stringify(body), { status });

// 只有 Anthropic 格式的接口（DeepSeek /anthropic 这类）：没有 /models，只认 {root}/v1/messages。
function anthropicOnly(root = '/anthropic', models = ['deepseek-chat']) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: init.method || 'GET' });
    if (path === root + '/v1/messages' && init.method === 'POST') {
      // Claude Code 自有接口由 ANTHROPIC_AUTH_TOKEN 发 Bearer。原生 x-api-key 由部门来源单独覆盖。
      assert.equal(init.headers?.['x-api-key'], undefined);
      if (init.headers?.authorization !== 'Bearer ' + KEY) return json(401, { error: { message: 'Authentication Fails' } });
      const body = JSON.parse(init.body);
      if (!models.includes(body.model)) return json(400, { error: { message: `Model Not Exist: ${body.model}` } });
      return json(200, { content: [{ type: 'text', text: 'p' }] });
    }
    return new Response('', { status: 404 });
  };
  return { impl, calls };
}

// OpenAI 兼容接口，只在 /v1 下：/v1/models、/v1/chat/completions。
function openaiV1(models = ['deepseek-chat']) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: init.method || 'GET' });
    if (init.headers?.authorization !== 'Bearer ' + KEY) return json(401, { error: { message: 'bad key' } });
    if (path === '/v1/models') return json(200, { data: models.map(id => ({ id })) });
    if (path === '/v1/chat/completions') return json(200, { choices: [{ message: { content: 'p' } }] });
    return new Response('{"detail":"Not Found"}', { status: 404 });
  };
  return { impl, calls };
}

const run = (req, fetchImpl) => probeOwnApi({ apiKey: KEY, ...req }, { raw: {}, fetchImpl, chatTimeoutMs: 2000 });

test('Claude + Anthropic 格式接口（没有模型列表）+ 填了模型：直接按对话测试判定，通过', async () => {
  const f = anthropicOnly();
  const r = await run({ kind: 'claude', baseURL: 'https://api.example.com/anthropic', model: 'deepseek-chat' }, f.impl);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.model, 'deepseek-chat');
  assert.equal(r.chat.ok, true);
  assert.equal(r.noModelList, true);
  assert.deepEqual(r.models, ['deepseek-chat']);
  assert.ok(f.calls.some(c => c.path === '/anthropic/v1/messages'), '确实发了对话测试');
});

test('Claude + Anthropic 接口地址多写了 /v1：对话测试去掉多余 /v1 后通过，并回传根地址', async () => {
  const f = anthropicOnly();
  const r = await run({ kind: 'claude', baseURL: 'https://api.example.com/anthropic/v1', model: 'deepseek-chat' }, f.impl);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.baseURL, 'https://api.example.com/anthropic');
  assert.equal(r.baseChange, 'removed-v1');
});

test('没有模型列表、也没填模型：说清要填模型名（或核对地址），不说「详情里是接口原话」', async () => {
  const f = anthropicOnly();
  const r = await run({ kind: 'claude', baseURL: 'https://api.example.com/anthropic', model: '' }, f.impl);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'model_needed');
  assert.match(r.error, /模型/);
  assert.match(r.error, /填/);
  assert.doesNotMatch(r.error, /详情里是/);
});

test('Anthropic 接口 Key 不对：说 Key 无效，不误报成地址问题', async () => {
  const f = anthropicOnly();
  const r = await probeOwnApi({ kind: 'claude', baseURL: 'https://api.example.com/anthropic', apiKey: 'k-wrong-000000', model: 'deepseek-chat' }, { raw: {}, fetchImpl: f.impl, chatTimeoutMs: 2000 });
  assert.equal(r.ok, false);
  assert.match(r.error, /key|Key/);
  assert.doesNotMatch(r.error, /地址不对/);
});

test('地址重复写了 /v1/v1：自动去掉一层再测，通过并告诉界面', async () => {
  const f = openaiV1();
  const r = await run({ kind: 'deepseek-acp', baseURL: 'https://api.example.com/v1/v1', model: 'deepseek-chat', wireApi: 'chat' }, f.impl);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.baseURL, 'https://api.example.com/v1');
  assert.equal(r.baseChange, 'dedup-v1');
});

test('路径写错（/api）：说「地址不对」并给出示例，不说「详情里是接口原话」', async () => {
  const f = openaiV1();
  for (const kind of ['deepseek-acp', 'codex']) {
    const r = await run({ kind, baseURL: 'https://api.example.com/api', model: 'deepseek-chat', wireApi: 'chat' }, f.impl);
    assert.equal(r.ok, false, kind);
    assert.equal(r.code, 'bad_path', kind);
    assert.match(r.error, /地址/);
    assert.match(r.error, /例如 https?:\/\//);
    assert.doesNotMatch(r.error, /详情里是/);
  }
});

test('连不上：自有接口不提公司内网 / VPN / 不存在的「重试」按钮，下一步是核对地址后再点「测试连接」', async () => {
  const down = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  const r = await run({ kind: 'deepseek-acp', baseURL: 'http://127.0.0.1:9/v1', model: 'deepseek-chat', wireApi: 'chat' }, down);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'unreachable');
  assert.doesNotMatch(r.error, /内网|VPN|「重试」|网关/);
  assert.match(r.error, /地址/);
  assert.match(r.error, /测试连接/);
});
