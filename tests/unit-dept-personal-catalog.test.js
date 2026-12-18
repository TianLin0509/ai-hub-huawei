'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('账号目录只查本人，登录异常、代理未启动、共享模式均不取号池结果', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dept-personal-test-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  const oldProfile = process.env.AI_HUB_CODEAGENT_CONFIG_DIR;
  process.env.AI_HUB_CODEAGENT_CONFIG_DIR = path.join(dir, 'empty-account');
  t.after(() => {
    if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prev;
    if (oldProfile === undefined) delete process.env.AI_HUB_CODEAGENT_CONFIG_DIR;
    else process.env.AI_HUB_CODEAGENT_CONFIG_DIR = oldProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const handlers = new Map(), calls = [];
  let state = 'running', shared = false, r = { ok: true, models: ['chat-a'], internal: 'private' };
  let starts = 0, reads = 0, rejected = true;
  const { CompanyProxyService } = require('../main/company-proxy-service');
  const { personalLoginFailed } = require('../core/company-proxy-account');
  const companyProxyService = {
    poll: CompanyProxyService.prototype.poll,
    async pollOnce() {
      const old = ++reads === 1;
      if (old) await new Promise(resolve => setImmediate(resolve));
      rejected = old || !calls.length;
    },
    status: () => ({ state, accounts: [{ id: 'personal', loginFailed: rejected }] }),
    ensureReady: async () => { starts++; return { state }; },
    request: async (url, opts) => { calls.push([url, opts.method]); if (r instanceof Error) throw r; return r; },
  };
  require('../main/ipc/config-handlers').registerConfigIpc({ handle: (name, fn) => handlers.set(name, fn), on() {} }, {
    companyProxyService, lanPoolService: { client: () => ({ enabled: shared }), clientProxyStatus: () => null },
    clearSessionManagerConfigCache() {}, sendToRenderer() {},
  });
  const query = () => handlers.get('company-proxy:personal-models')({}, { id: 'other', url: 'https://example.invalid' });
  // 空白账号应直接引导登录，不受代理首次初始化结果影响。
  state = 'not-ready';
  assert.deepEqual(await query(), { ok: false, code: 'login' });
  assert.equal(starts, 0);
  assert.equal(calls.length, 0);
  fs.mkdirSync(process.env.AI_HUB_CODEAGENT_CONFIG_DIR);
  fs.writeFileSync(path.join(process.env.AI_HUB_CODEAGENT_CONFIG_DIR, '.credentials.json'), 'fixture');
  state = 'running';
  // 模拟目录查询前启动的状态读取，仍带着上次 401。查询返回时启动中心必须能读到新状态。
  const stale = companyProxyService.poll();
  const loginFailed = () => personalLoginFailed(handlers.get('company-proxy:status')().proxy);
  assert.equal(loginFailed(), true);
  assert.deepEqual(await query(), { ok: true, models: ['chat-a'] });
  assert.equal(loginFailed(), false);
  await stale;
  assert.equal(loginFailed(), false);
  assert.deepEqual(calls, [['/admin/personal-models', 'POST']]);
  r = { ok: false, code: 'login', models: ['old'] };
  assert.deepEqual(await query(), { ok: false, code: 'login' });
  r = { ok: true, models: [] };
  assert.deepEqual(await query(), { ok: false, code: 'empty' });
  r = new Error('private');
  assert.deepEqual(await query(), { ok: false, code: 'failed' });
  state = 'starting';
  assert.deepEqual(await query(), { ok: false, code: 'preparing' });
  state = 'not-ready';
  assert.deepEqual(await query(), { ok: false, code: 'not_ready' });
  shared = true;
  assert.deepEqual(await query(), { ok: false, code: 'shared' });
  assert.equal(calls.length, 4);
  assert.equal(reads, 2, 'failed queries must not trigger a status refresh');
});
