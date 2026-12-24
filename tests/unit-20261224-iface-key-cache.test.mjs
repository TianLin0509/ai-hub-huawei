// 内源 398 安装包冒烟：刚存下部门 API key 的 30 秒里，「功能使用的 Agent」第三格整组灰着写「Key 不能用」，提问发去别的来源。
// 走真的主进程处理函数、真的本机反代和真的提问引擎，只有网关是假的；有没有 key 用真的检测，不替换。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { main } from '../core/company-proxy/server.mjs';
const require = createRequire(import.meta.url);
const { startFakeAscend } = require('./helpers/fake-ascend-gateway');
const MODEL = 'deepseek-v4.1-flash', VALUE = 'src:gateway:' + MODEL;

test('存下部门 key 立刻能选、问一句就到这把 key；删掉立刻不可用；加来源、停用来源同样当场生效', { timeout: 90000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iface-key-')), proxyKey = 'c'.repeat(48), a = await startFakeAscend(), b = await startFakeAscend({ key: 'fake-mine-key-0002', keyModels: [MODEL] });
  const old = process.env.CLAUDE_HUB_DATA_DIR, el = require.resolve('electron'), previous = require.cache[el];
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  require.cache[el] = { exports: { safeStorage: { isEncryptionAvailable: () => true, encryptString: v => Buffer.from(v), decryptString: x => String(x) } } };
  const running = main(['--data-dir', dir, '--port', '0', '--mock-upstream'], { env: { AI_HUB_COMPANY_PROXY_KEY: proxyKey, AI_HUB_API_GATEWAY_URL: a.baseURL, AI_HUB_API_GATEWAY_KEY: a.key, AI_HUB_API_GATEWAY_MODELS: MODEL, AI_HUB_API_GATEWAY_MODEL: MODEL } });
  let port = 0;
  for (const end = Date.now() + 15000; Date.now() < end && !port; await new Promise(r => setTimeout(r, 25))) { try { port = JSON.parse(fs.readFileSync(path.join(dir, 'company-model-proxy', 'proxy-state.json'), 'utf8')).port; } catch { /* 还没起 */ } }
  t.after(async () => {
    await fetch(`http://127.0.0.1:${port}/admin/shutdown`, { method: 'POST', headers: { authorization: 'Bearer ' + proxyKey } }).catch(() => {});
    await running.catch(() => {}); await a.close?.(); await b.close?.();
    if (previous) require.cache[el] = previous; else delete require.cache[el];
    if (old === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = old;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  assert.ok(port, '反代起来了'); require('../core/company-model-proxy').noteLiveEndpoint(dir, { port, key: proxyKey });
  t.mock.method(require('../core/assistant-gateway-route'), 'codeagentMissing', () => false); // 本机装没装 CodeAgent 不影响这里
  const rt = require('../core/feature-runtime'); rt.configure({ dataDir: () => dir, ensureProxy: async () => ({}) });
  const handlers = new Map(), on = (ch, req) => handlers.get(ch)({ sender: { id: 1 } }, req);
  require('../main/ipc/config-handlers').registerConfigIpc({ handle: (n, fn) => handlers.set(n, fn), on() {} }, { clearSessionManagerConfigCache() {}, sendToRenderer() {} });
  const groups = async () => (await on('feature-agents:get')).features.find(f => f.id === 'help').iface?.groups || [];
  const usable = async value => (await groups()).some(g => g.options.some(o => o.value === value && !o.unavailable));
  const plan = () => { const p = rt.resolveRuntime('help', { dataDir: dir }); return [p.source, p.model || '', p.gatewayId || '']; };

  assert.equal(await usable(VALUE), false, '还没有 key（这一次读把「没有」记进了缓存）');
  assert.equal(plan()[0], 'company');
  const saved = await on('api-gateway:save', { baseURL: a.baseURL, apiKey: a.key, useFor: [] });
  assert.equal(saved.ok, true, saved.error);
  assert.equal(await usable(VALUE), true, '刚存下 key，第三格马上能选');
  const picked = await on('feature-agents:set', { feature: 'help', ui: { backend: 'interface', model: VALUE } });
  assert.notEqual(picked.ok, false, picked.error);
  assert.deepEqual(plan(), ['gateway', MODEL, '']);
  // 另加的来源：加上当场能选，停用当场不能选
  const added = await on('api-sources:add', { label: '组里的接口', baseURL: b.baseURL, apiKey: b.key });
  assert.equal(added.ok, true, added.error);
  const mine = `src:gateway@${added.sourceId}:${MODEL}`;
  assert.equal(await usable(mine), true);
  a.seen.length = b.seen.length = 0;
  const legacy = () => { throw new Error('不该走到原路径'); };
  await require('../core/help-ask/engine').createHelpAskEngine({ dataDir: dir, edition: 'member', env: {}, runtime: rt, getConfig: () => ({}), findCommand: () => null, runOnce: legacy }).ask({ question: '怎么改主题' });
  assert.ok(a.seen.length > 0 && a.seen.every(q => q.model === MODEL), '问一句到了部门 key');
  assert.equal(b.seen.length, 0, '没有发到另一个来源');

  // 停用另加的来源，当场不能选
  await on('api-sources:update', { sourceId: added.sourceId, enabled: false });
  assert.equal(await usable(mine), false, '停用后不再列成能选');

  assert.equal((await on('api-gateway:clear')).ok, true);
  assert.equal(await usable(VALUE), false, '删掉 key 后马上不可选');
  assert.equal(plan()[0], 'company', '删掉 key 后不再发给它');
});
