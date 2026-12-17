'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const gateway = require('../core/api-gateway');
const sources = require('../core/api-sources');
const { authHeaders, validateHeaderAuth } = require('../core/gateway-auth');
const { CompanyProxyService } = require('../main/company-proxy-service');

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: text => Buffer.from('local:' + text),
  decryptString(buffer) {
    if (!buffer.toString().startsWith('local:')) throw new Error('unreadable');
    return buffer.toString().slice(6);
  },
};
const baseURL = 'https://example.test/team/v1', apiKey = 'test-primary';
const replace = { name: 'X-codehub-token', mode: 'replace' };
const extra = { name: 'X-team', mode: 'extra', value: 'test-extra' };
const verified = { models: ['a', 'b'], model: 'manual', protocol: 'chat' };
const opts = { safeStorage, fetchImpl: () => assert.fail('保存验证结果不应再发请求') };
const dir = t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-header-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};

test('自定义认证只发指定头，拒绝改写传输、协议和路由', () => {
  assert.deepEqual(authHeaders(apiKey, replace), { 'x-codehub-token': apiKey });
  assert.deepEqual(authHeaders(apiKey, extra), { authorization: 'Bearer ' + apiKey, 'x-team': extra.value });
  assert.deepEqual(authHeaders(apiKey, null, 'anthropic'), { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' });
  assert.deepEqual(authHeaders(apiKey, replace, 'anthropic'), { 'x-codehub-token': apiKey, 'anthropic-version': '2023-06-01' });
  for (const name of ['Authorization', 'HOST', 'x-forwarded-host', 'Content-Type', 'Proxy-Authorization', 'cookie', 'x-name\n', '__proto__']) {
    assert.throws(() => validateHeaderAuth({ ...replace, name }), /请求头/);
  }
  assert.throws(() => validateHeaderAuth({ ...extra, value: 'a\r\nb' }), /请求头/);
  assert.throws(() => authHeaders(apiKey, { ...extra, name: 'X-Api-Key' }, 'anthropic'), /替代/);
});

test('默认与命名源只持久化密文，读回不含秘密；换地址和改名不能借用原值', async t => {
  const root = dir(t);
  let calls = 0;
  const saveOptions = { safeStorage, fetchImpl: () => { ++calls; throw new Error('unexpected'); } };
  const first = await sources.add(root, { baseURL, apiKey, headerAuth: extra, verified }, saveOptions);
  const second = await sources.add(root, { baseURL, apiKey, headerAuth: replace, verified: { ...verified, protocol: 'anthropic' } }, saveOptions);
  assert.equal(calls, 0);
  assert.equal(first.id, 'default');
  assert.equal(second.source.anthropicOnly, true);
  assert.deepEqual(first.source.headerAuth, { name: extra.name, mode: extra.mode });
  assert.ok(first.source.enabledModels.includes(verified.model));
  assert.equal(gateway.read(root).model, verified.model);
  const scope = gateway.scope(root, second.id);
  const service = new CompanyProxyService({ dataDir: root, safeStorage });
  assert.deepEqual(service.gatewaySources().map(g => [g.protocol, g.headerAuth, g.nativeAuto]), [['chat', extra, false], ['anthropic', replace, false]]);
  const raw = fs.readFileSync(gateway.file(root), 'utf8') + fs.readFileSync(sources.file(root), 'utf8');
  const views = JSON.stringify([first, second, sources.list(root)]);
  assert.doesNotMatch(raw + views, /test-primary|test-extra/);
  assert.doesNotMatch(views, /encrypted(Key|Value)/);
  assert.deepEqual(gateway.resolveConnection(root, { headerAuth: first.headerAuth }, safeStorage).headerAuth, extra);
  assert.deepEqual(gateway.resolveConnection(scope, {}, safeStorage).headerAuth, replace);
  const other = baseURL + '/other';
  assert.throws(() => gateway.resolveConnection(root, { baseURL: other }, safeStorage), /地址已变化/);
  assert.equal(gateway.resolveConnection(root, { baseURL: other, apiKey }, safeStorage).headerAuth, null);
  assert.throws(() => gateway.resolveConnection(root, { headerAuth: { mode: 'extra', name: 'X-New' } }, safeStorage), /额外/);
  await assert.rejects(gateway.save(root, { baseURL: other, verified }, opts), /地址已变化/);
  gateway.setEnabledModels(root, ['a']);
  await gateway.save(root, { baseURL, headerAuth: null, verified }, opts);
  assert.ok(gateway.read(root).enabledModels.includes(verified.model));
  assert.equal(gateway.read(root).headerAuth, null);
  gateway.clear(scope);
  assert.equal(gateway.read(scope).headerAuth, null);
});

test('列表、额度与取消。HTML 和错误对象不能当作空列表，回显不可带值', async () => {
  const input = { baseURL, apiKey, headerAuth: extra };
  for (const [body, code] of [['<html>sign in</html>', 'invalid_response'], ['{"data":[]}', 'no_models'],
    ['{"error":{"message":"invalid token test-primary test-extra"},"data":[]}', 'bad_key']]) {
    const r = await gateway.probe({ ...input, fetchImpl: async () => new Response(body) });
    assert.equal(r.code, code);
    assert.doesNotMatch(JSON.stringify(r), /test-primary|test-extra/);
  }
  let calls = 0;
  const fetchImpl = async (url, init) => {
    ++calls;
    assert.equal(init.headers['x-team'], extra.value);
    assert.equal(init.headers.authorization, 'Bearer ' + apiKey);
    assert.equal(init.redirect, 'error');
    return new Response('{"data":{"total_used":42}}');
  };
  assert.equal((await gateway.usage({ ...input, fetchImpl })).code, 'unsupported');
  assert.equal((await gateway.usage({ ...input, baseURL: gateway.DEFAULT_BASE_URL, fetchImpl })).used, 42);
  assert.equal((await gateway.probe({ ...input, fetchImpl, signal: AbortSignal.abort() })).code, 'cancelled');
  assert.equal(calls, 1);
});

test('取消或损坏的密文不发送未授权请求，不改旧配置', async t => {
  const root = dir(t);
  const ac = new AbortController();
  const fetchImpl = async () => { ac.abort(); return new Response('{"data":[{"id":"x"}]}'); };
  const result = await gateway.save(root, { baseURL, apiKey, headerAuth: replace }, { safeStorage, fetchImpl, signal: ac.signal });
  assert.equal(result.code, 'cancelled');
  assert.equal(fs.existsSync(gateway.file(root)), false);
  assert.equal((await sources.add(root, { baseURL, apiKey, verified }, { ...opts, signal: ac.signal })).code, 'cancelled');
  assert.equal(fs.existsSync(sources.file(root)), false);
  await gateway.save(root, { baseURL, apiKey, headerAuth: extra, verified }, opts);
  const raw = gateway.readRaw(root);
  raw.headerAuth.encryptedValue = '';
  gateway.writeRaw(root, raw);
  assert.throws(() => gateway.resolveConnection(root, {}, safeStorage), /额外/);
  assert.deepEqual(new CompanyProxyService({ dataDir: root, safeStorage, logger: {} }).gatewaySources(), []);
});

for (const protocol of ['chat', 'anthropic']) test('刷新与手填、无列表的体检沿用同一认证和协议 ' + protocol, async t => {
  const root = dir(t);
  const target = protocol === 'chat' ? '/chat/completions' : '/messages';
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, headers: init.headers });
    if (url.endsWith(target)) return new Response(protocol === 'chat'
      ? 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
      : 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n');
    return new Response('{}', { status: 404 });
  };
  await gateway.save(root, { baseURL, apiKey, headerAuth: replace, verified: { ...verified, protocol } }, opts);
  assert.equal((await gateway.addCustomModel(root, 'manual-2', { safeStorage, fetchImpl })).ok, true);
  const r = await gateway.healthcheck(root, { safeStorage, fetchImpl, models: ['manual'] });
  assert.equal(r.ok, true);
  assert.equal(r.health.rows.find(row => row.id === 'manual').ok, true);
  const connected = sent.filter(x => x.url.startsWith(baseURL + '/'));
  assert.deepEqual(connected.map(x => x.url.slice(baseURL.length)), [target, '/models', target]);
  for (const { headers } of connected) {
    assert.equal(headers['x-codehub-token'], apiKey);
    assert.equal(headers.authorization, undefined);
    assert.equal(headers['x-api-key'], undefined);
    assert.equal(!!headers['anthropic-version'], protocol === 'anthropic');
  }
  for (const x of sent.filter(x => !connected.includes(x))) assert.doesNotMatch(JSON.stringify(x), /test-primary|test-extra/);
});

test('设置和启动对默认、命名的纯 Messages 来源只允许 Claude Code', async t => {
  const root = dir(t);
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = root;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; });
  const api = require('../core/company-api-config');
  const settings = { baseURL, apiKey, headerAuth: extra, verified: { ...verified, protocol: 'anthropic' } };
  const first = await sources.add(root, settings, opts);
  const second = await sources.add(root, settings, opts);
  const view = api.gatewayView();
  assert.equal(view.anthropicOnly, true);
  assert.equal(view.protocol, 'anthropic');
  assert.doesNotMatch(JSON.stringify(view), /test-primary|test-extra/);
  const cards = api.settings({});
  assert.ok(cards.claude.gatewayModels.length && cards.claude.apiSources.length);
  for (const kind of ['deepseek-acp', 'codex']) {
    assert.equal(cards[kind].gatewayModels, undefined);
    assert.equal(cards[kind].apiSources, undefined);
    assert.throws(() => api.withSettings({}, { backend: 'gateway', kind }), /Claude Code/);
    if (api.isCompany()) for (const { id } of [first, second]) {
      const route = { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: id };
      assert.throws(() => api.assertLaunchConfigured(kind, {}, route), err => err.code === 'API_SOURCE_PROTOCOL' && err.notSent);
      assert.doesNotThrow(() => api.assertLaunchConfigured('claude', {}, route));
    }
  }
});

test('旧版 Claude 专用来源再次验证并保存时保留 Messages 和原来的 Bearer', async t => {
  const root = dir(t);
  const id = 'oldclaude';
  sources.writeRawOf(root, id, { baseURL, encryptedKey: safeStorage.encryptString(apiKey).toString('base64'),
    model: 'chat', fetchedModels: ['chat'], enabledModels: ['chat'], migratedFrom: 'providers.claude.own', supportsAnthropic: true }, { create: true });
  const scope = gateway.scope(root, id);
  assert.equal(gateway.read(scope).protocol, 'anthropic');
  const calls = [];
  const result = await require('../core/gateway-verification').verify(scope, { model: 'chat' }, {
    safeStorage, signal: new AbortController().signal, fetchImpl: async (url, { headers }) => {
      calls.push(url);
      assert.equal(headers.authorization, 'Bearer ' + apiKey);
      assert.equal(headers['x-api-key'], undefined);
      return url.endsWith('/models') ? Response.json({ data: [{ id: 'chat' }] }) : Response.json({ content: [{ type: 'text', text: 'OK' }] });
    }, commit: input => gateway.save(scope, input, opts),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [baseURL + '/models', baseURL + '/messages']);
  assert.equal(gateway.resolveConnection(scope, {}, safeStorage).bearer, true);
  assert.ok(sources.get(root, id).anthropicOnly);
});

test('已启用 Messages 直通的双协议源，保存连接设置后不应退化为 Chat 单协议', async t => {
  const root = dir(t);
  const r = await sources.add(root, { baseURL, apiKey, verified }, { ...opts, named: true });
  const scope = gateway.scope(root, r.id);
  sources.update(root, r.id, { supportsAnthropic: true });
  assert.equal(gateway.read(scope).supportsAnthropic, true);
  await gateway.save(scope, { baseURL, verified, label: 'renamed' }, opts);
  assert.equal(gateway.read(scope).supportsAnthropic, true);
  assert.equal(gateway.read(scope).protocol, 'chat');
  assert.ok(!sources.get(root, r.id).anthropicOnly);
});
test('斜杠或缺协议的地址不回退默认源', () => {
  for (const url of ['/', '  ///', 'https:other.invalid']) assert.throws(() => gateway.resolveConnection(null, { baseURL: url, apiKey }, safeStorage));
});
