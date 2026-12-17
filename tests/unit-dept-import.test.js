'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');
const detector = require('../core/api-gateway-detect');

test('主进程只在授权后读所选地址，确认前零请求，确认后不接受地址替换或伪造成功，保留默认来源', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delegated-api-'));
  const old = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = root;
  const el = require.resolve('electron');
  const previous = require.cache[el];
  const safeStorage = {
    isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value.split('').reverse().join('')),
    decryptString: b => String(b).split('').reverse().join(''),
  };
  require.cache[el] = { exports: { safeStorage } };
  t.after(() => {
    if (previous) require.cache[el] = previous; else delete require.cache[el];
    if (old === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const handlers = new Map();
  const first = 'https://one.example.invalid/v1', second = 'https://two.example.invalid/v1';
  const key = 'only-the-first-host', alt = 'for-second-only';
  fs.mkdirSync(path.join(root, '.continue'));
  fs.writeFileSync(path.join(root, '.continue/config.json'), JSON.stringify({ models: [
    { apiBase: first, apiKey: key }, { apiBase: second, apiKey: alt },
  ] }));
  const factory = detector.createDetector;
  t.mock.method(detector, 'createDetector', () => factory({ home: root, env: {}, appData: root }));
  require('../main/ipc/config-handlers').registerConfigIpc({ handle: (name, fn) => handlers.set(name, fn), on() {} },
    { clearSessionManagerConfigCache() {}, sendToRenderer() {} });
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    urls.push(url);
    assert.equal(opts.headers.authorization, 'Bearer ' + key);
    if (url.endsWith('/models')) return Response.json({ data: [{ id: 'chat' }] });
    return Response.json({ choices: [{ message: { content: 'OK' } }] });
  });
  const call = (op, req) => handlers.get('api-gateway:' + op)({ sender: { id: 1 } }, req);
  const { found } = await call('detect');
  assert.equal(found.length, 1);
  assert.equal((await call('adopt', { id: found[0].id })).ok, false);
  const { choices } = await call('preview', { id: found[0].id });
  assert.equal(choices.length, 2);
  assert.equal(urls.length, 0);
  assert.ok(!JSON.stringify(choices).includes(key));
  const r = await call('adopt', { id: choices[0].id, baseURL: second, apiKey: alt, verified: { model: 'forged' }, useFor: ['claude'] });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(urls, [first + '/models', first + '/chat/completions']);
  assert.equal(r.source.model, 'chat');
  assert.notEqual(r.sourceId, 'default');
  assert.ok(!JSON.stringify(r).includes(key));
  assert.equal((await call('adopt', { id: choices[1].id })).ok, false);
  assert.equal(urls.length, 2);
});
