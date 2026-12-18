'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sourceRows } = require('../renderer/model-source-picker');
const { verifySourceModel } = require('../main/ipc/verify-source-model');
const { writeCache } = require('../core/company-proxy/model-catalog.cjs');
const gateway = require('../core/api-gateway');
const { prepareLaunch } = require('../core/cli-api-profiles');

test('同名模型分开，来源按领取标记区分，纯 Messages 接口只列给 Claude', () => {
  const def = { id: 'default', label: '部门', baseURL: gateway.DEFAULT_BASE_URL, keySet: true, enabledModels: ['same'] };
  const free = { ...def, id: 'src_free', origin: 'ascend-free' };
  const own = { ...def, id: 'src_a', protocol: 'anthropic', baseURL: 'https://example.invalid/v1' };
  const list = [def, free, own, { ...own, enabled: false }, { ...free, keySet: false }];
  const ids = (group, kind) => sourceRows(group, kind, ['same','same'], list).map(r => r.pick.gatewayId);
  assert.deepEqual(ids('personal', 'claude'), [undefined]);
  assert.deepEqual(ids('dept', 'codex'), ['default']);
  assert.deepEqual(ids('free', 'deepseek-acp'), ['src_free']);
  assert.deepEqual(ids('own', 'claude'), ['src_a']);
  assert.deepEqual(ids('own', 'codex'), []);
  assert.deepEqual(ids('own', 'deepseek-acp'), []);
});
test('显式选择本次本人模型时，已保存的 API 账号不能接管', () => {
  for (const kind of ['claude','codex']) {
    const raw = { providers: { [kind]: { backend: 'api', selected_api_profile: 'stale' } } };
    const opts = { companyProxyPick: 'personal', companyRoute: 'proxy' };
    assert.equal(prepareLaunch(kind, opts, { raw }), null);
    assert.equal(prepareLaunch(kind, { companyProxyAccount: 'personal', companyRoute: 'proxy' }, { raw }), null);
    for (const companyGatewayId of ['default', 'src_free', 'src_own']) {
      const route = { companyGatewayId, companyRoute: 'proxy', companyUpstream: 'gateway' };
      assert.equal(require('../core/api-source-route').sessionSource(kind, route, true).gatewayId, companyGatewayId);
      assert.equal(prepareLaunch(kind, route, { raw }), null);
    }
    assert.throws(() => prepareLaunch(kind, {}, { raw }));
    assert.throws(() => prepareLaunch(kind, { ...opts, cliApiProfileId: 'stale' }, { raw }));
  }
});
function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-source-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const model = 'GLM-5.2-WX';
  writeCache(dataDir, { schema: 1, accounts: { personal: { models: [{ id: model }] }, pool: { models: [{ id: 'other' }] } } });
  const service = { dataDir, child: { pid: 1 }, endpoint: { port: 12345, pid: 1, key: 'fixture' },
    ensureReady: async () => ({ state: 'running' }), ensureRunning: async () => ({}),
    request: async () => ({ gateway: { sources: { default: { models: [model] } } } }) };
  const req = { source: 'company', model, kind: 'claude', url: 'https://example.invalid' };
  const fetch = global.fetch;
  t.after(() => { global.fetch = fetch; });
  return { service, req, check: (options = {}, shared = false) => verifySourceModel({ ...req, ...options }, service, () => shared) };
}
test('三种协议只认文字回复，验证以个人固定号请求，不读号池，不接受界面地址', async t => {
  const { check, req } = setup(t);
  const cases = [
    ['claude', 'messages', { content: [{ type: 'text', text: 'OK' }] }],
    ['deepseek-acp', 'chat/completions', { choices: [{ message: { content: 'OK' } }] }],
    ['codex', 'responses', { output_text: 'OK' }],
  ];
  const calls = [];
  for (const [kind, route, reply] of cases) {
    global.fetch = async (url, init) => { calls.push({ url, init }); return Response.json(reply); };
    assert.deepEqual(await check({ kind }), { ok: true });
    const { url, init } = calls.at(-1);
    assert.equal(url, 'http://127.0.0.1:12345/v1/' + route);
    assert.match(init.headers.authorization, /__pin_personal$/);
    assert.equal(JSON.parse(init.body).model, req.model);
    assert.equal(init.redirect, 'error');
  }
  assert.equal(calls.length, 3);
  for (const args of [{ model: 'other' }, { model: '' }, { kind: 'unknown' }, { source: 'gateway', gatewayId: '../' }]) assert.equal((await check(args)).ok, false);
  assert.equal((await check({}, true)).ok, false);
  assert.equal(calls.length, 3);
  global.fetch = async () => Response.json({ models: ['not chat'], internal: 'private' });
  assert.deepEqual(await check(), { ok: false, code: 'chat' });
  global.fetch = async () => Response.json({ error: 'private' }, { status: 401 });
  assert.deepEqual(await check(), { ok: false, code: 'login' });
  global.fetch = async () => Response.json({}, { status: 403 });
  assert.deepEqual(await check(), { ok: false, code: 'forbidden' });
  global.fetch = async () => Response.json({}, { status: 502 });
  assert.deepEqual(await check(), { ok: false, code: 'unreachable' });
  global.fetch = async () => { throw Error('network'); };
  assert.deepEqual(await check(), { ok: false, code: 'unreachable' });
  assert.deepEqual(await check({ gatewayId: 'default' }), { ok: false, code: 'invalid' });
});
test('网关验证固定来源，代理未更新或模型停用都不发送', async t => {
  const { service, req, check } = setup(t);
  const request = { source: 'gateway', gatewayId: 'default' };
  const raw = { encryptedKey: 'fixture', models: [req.model], model: req.model };
  gateway.writeRaw(service.dataDir, raw);
  const calls = [];
  global.fetch = async (_, init) => { calls.push(init.headers.authorization); return Response.json({ content: [{ type: 'text', text: 'OK' }] }); };
  assert.deepEqual(await check(request), { ok: true });
  assert.match(calls[0], /__gw$/);
  service.request = async () => ({});
  assert.equal((await check(request)).ok, false);
  gateway.writeRaw(service.dataDir, { ...raw, enabled: false });
  assert.equal((await check(request)).ok, false);
  assert.equal(calls.length, 1);
});
test('本人新建和重启都不允许回落到共享号池', () => {
  const { resolveCompanyProxyAccount } = require('../core/company-proxy-account');
  for (const opts of [{ pick: 'personal' }, { stored: 'personal' }]) {
    assert.throws(() => resolveCompanyProxyAccount({ ...opts, shared: true }), /共享号池/);
  }
  assert.equal(resolveCompanyProxyAccount({ pick: 'auto', shared: true }), null);
});

test('真实本机反代与模拟上游：三个协议都能收到本人模型的文字回复', { timeout: 60000 }, async () => {
  const { CompanyProxyService } = require('../main/company-proxy-service');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-source-'));
  const service = new CompanyProxyService({ dataDir, isEnabled: () => true, mock: true });
  try {
    const model = 'GLM-5.2-WX';
    writeCache(dataDir, { schema: 1, accounts: { personal: { at: Date.now(), models: [{ id: model }] } } });
    for (const kind of ['claude', 'deepseek-acp', 'codex']) {
      const result = await verifySourceModel({ kind, source: 'company', model }, service, () => false);
      assert.deepEqual(result, { ok: true }, kind + ' ' + JSON.stringify(result));
    }
    const status = await service.request('/admin/status');
    assert.equal(status.stats.ok, 3);
  } finally {
    await service.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});