'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ROOT = process.env.HUB_TEST_ROOT ? path.resolve(process.env.HUB_TEST_ROOT) : path.join(__dirname, '..');

test('RSI-Heavy-1 (#3119 根治)：启动中心选具名 API 网关源（src_*）后跨重启保留所选来源与模型，不污染老会话全局 backend，切回其他来源自动清除', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rsi2-3119-'));
  const prevDir = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => {
    if (prevDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const safe = {
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from('enc:' + s),
    decryptString: b => String(b).replace(/^enc:/, ''),
  };
  const fakeFetch = models => async url => ({
    ok: String(url).endsWith('/models'),
    status: String(url).endsWith('/models') ? 200 : 404,
    text: async () => (String(url).endsWith('/models') ? JSON.stringify({ data: models.map(id => ({ id })) }) : 'not found'),
    body: null,
  });

  const sources = require(path.join(ROOT, 'core', 'api-sources.js'));
  const companyApi = require(path.join(ROOT, 'core', 'company-api-config.js'));
  const cards = require(path.join(ROOT, 'renderer', 'launch-model-cards.js'));

  await sources.add(dir, { label: '免费模型', baseURL: 'http://free.test/v1', apiKey: 'sk-free' }, { safeStorage: safe, fetchImpl: fakeFetch(['free-flash']) });
  const added = await sources.add(dir, { label: '部门网关', baseURL: 'http://dept.test/v1', apiKey: 'sk-dept' }, { safeStorage: safe, fetchImpl: fakeFetch(['deepseek-v3', 'glm-5']) });
  assert.match(added.id, /^src_[0-9a-f]{8}$/);

  let raw = { providers: { claude: { backend: 'proxy', model: 'company-m1' } } };
  let view = companyApi.settings(raw).claude;
  const pickNamed = { source: 'gateway', gatewayId: added.id, model: 'glm-5' };
  assert.equal(cards.saveRequest('claude', view, pickNamed), null, '严格保持 R2 契约：非默认源不改写全局 backend');
  assert.equal(typeof cards.launchPickRequest, 'function', '提供具名源启动中心默认记忆请求');
  const lpReq = cards.launchPickRequest('claude', view, pickNamed);
  assert.deepEqual(lpReq, { kind: 'claude', launchPick: { gatewayId: added.id, model: 'glm-5' } });

  raw = companyApi.withSettings(raw, lpReq);
  assert.equal(raw.providers.claude.backend, 'proxy');
  assert.equal(raw.providers.claude.upstream, undefined, '不把全局 upstream 改成 gateway');
  assert.equal(companyApi.anyProxy(raw), true);
  assert.equal(companyApi.anyGateway(raw), true);

  view = companyApi.settings(raw).claude;
  const restored = cards.defaultPick('claude', view, { codeagentInstalled: true });
  assert.deepEqual(restored, { source: 'gateway', gatewayId: added.id, model: 'glm-5' }, '重启后精确恢复所选具名网关源与模型');
  assert.deepEqual(cards.defaultPick('claude', view, { preferred: 'free-flash' }), restored, '通用偏好不能把新会话切到另一个来源');
  assert.equal(cards.launchPickRequest('claude', view, restored), null, '未改选时不重复写盘');

  const pickCompany = { source: 'company', model: 'company-m1' };
  const clearReq = cards.saveRequest('claude', view, pickCompany) || cards.launchPickRequest('claude', view, pickCompany);
  assert.ok(clearReq, '切回公司模型时必须清除具名源记忆');
  raw = companyApi.withSettings(raw, clearReq);
  view = companyApi.settings(raw).claude;
  assert.equal(view.launchPick, undefined);
  assert.equal(cards.defaultPick('claude', view, { codeagentInstalled: true }).source, 'company');

  let dshRaw = companyApi.withSettings({}, { kind: 'deepseek-acp', launchPick: { gatewayId: added.id, model: 'deepseek-v3' } });
  assert.deepEqual(cards.defaultPick('deepseek-acp', companyApi.settings(dshRaw)['deepseek-acp'], { codeagentInstalled: false }), {
    source: 'gateway', gatewayId: added.id, model: 'deepseek-v3',
  });
  sources.update(dir, added.id, { enabled: false });
  assert.equal(require('../renderer/api-source-models').namedSelection('deepseek-acp', companyApi.settings(dshRaw)['deepseek-acp']), null, '停用后不再提示为已选来源');
  assert.deepEqual(cards.defaultPick('deepseek-acp', companyApi.settings(dshRaw)['deepseek-acp'], { codeagentInstalled: false }), {
    source: 'gateway', gatewayId: 'default', model: 'free-flash',
  }, '具名源被停用后自动回退到可用默认源');
});
