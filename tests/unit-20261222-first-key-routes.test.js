'use strict';
// 新手三步、主页「添加 API Key」存下第一把 Key 时：没选过线路的工具一起切过来，选过的不动（2026-12-22 审查）。
// 走真的主进程处理函数和真的配置文件，只把网络换掉。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');

test('加第一把 Key 不换掉已选的公司模型和自己的接口；没选过的工具切到新 Key', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'first-key-'));
  const old = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = root;
  const el = require.resolve('electron');
  const previous = require.cache[el];
  require.cache[el] = { exports: { safeStorage: { isEncryptionAvailable: () => true, encryptString: v => Buffer.from(v), decryptString: b => String(b) } } };
  t.after(() => {
    if (previous) require.cache[el] = previous; else delete require.cache[el];
    if (old === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const companyApi = require('../core/company-api-config');
  const file = path.join(root, 'config.json');
  fs.writeFileSync(file, JSON.stringify(companyApi.withSettings({}, { kind: 'claude', backend: 'proxy', model: 'GLM-5.2-WX-Auto' })));
  const before = companyApi.connection(JSON.parse(fs.readFileSync(file, 'utf8')), 'claude');
  const handlers = new Map();
  require('../main/ipc/config-handlers').registerConfigIpc({ handle: (name, fn) => handlers.set(name, fn), on() {} },
    { clearSessionManagerConfigCache() {}, sendToRenderer() {} });
  t.mock.method(globalThis, 'fetch', async url => String(url).endsWith('/models')
    ? Response.json({ data: [{ id: 'chat' }] }) : Response.json({ choices: [{ message: { content: 'OK' } }] }));
  const r = await handlers.get('api-sources:add')({ sender: { id: 1 } }, { baseURL: 'https://one.example.invalid/v1', apiKey: 'sk-test', label: 'x', useFor: ['claude', 'codex'] });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.sourceId, 'default');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const claude = companyApi.connection(raw, 'claude'), codex = companyApi.connection(raw, 'codex');
  assert.equal(before.upstream, 'company');
  assert.deepEqual(claude, before, '用户选的公司模型不动');
  assert.deepEqual([codex.backend, codex.upstream, codex.model], ['proxy', 'gateway', 'chat']);
});

test('主页粘贴 Key：地址不是部门网关时写明会发到哪里；是部门网关就不多说', () => {
  const connect = require('../renderer/home-connect-hint.js');
  const { DEFAULT_BASE_URL } = require('../core/api-gateway');
  const hint = { mode: 'api-key', text: 't', detail: 'd' };
  assert.match(connect.hintHtml(hint, { address: connect.oldAddress({ baseURL: 'https://old.example.invalid/v1' }) }), /发往你上次填的地址 https:\/\/old\.example\.invalid\/v1/);
  assert.equal(connect.oldAddress({ baseURL: DEFAULT_BASE_URL }), '');
  assert.doesNotMatch(connect.hintHtml(hint), /上次填的地址/);
});
