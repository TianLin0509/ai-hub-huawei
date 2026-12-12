'use strict';
// 撤登记漏洞 1（2026-12-12 m14）：共享 / 卡片 serve 停止时按 token 补刀用 strict 模式，查询失败不撤启动登记，留给退出和下次启动清扫。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const registry = require('../core/codeagent-serve-registry');
const serve = require('../core/codeagent-serve');
const { ServeHost } = require('../core/codeagent-serve-host');
const tok = c => c.repeat(64);

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-forget-strict-'));
  process.env.AI_HUB_SERVE_REGISTRY_DIR = dir;
  const orig = serve.killByToken;
  t.after(() => { serve.killByToken = orig; delete process.env.AI_HUB_SERVE_REGISTRY_DIR; fs.rmSync(dir, { recursive: true, force: true }); });
  const tokens = () => JSON.parse(fs.readFileSync(registry.registryFile(dir), 'utf8')).map(r => r.token);
  const host = token => { const h = new ServeHost({ command: 'codeagent', configDir: dir, jobQos: () => null }); h.token = token; return h; };
  return { dir, tokens, host };
}

test('按 token 查询失败：不撤登记', async t => {
  const s = setup(t);
  registry.record(tok('a'));
  const calls = [];
  serve.killByToken = async (token, opts) => { calls.push(opts); throw new Error('PowerShell 超时'); };
  await s.host(tok('a')).stop('test');
  assert.equal(calls[0].strict, true, '停止时按 token 补刀用 strict 模式');
  assert.deepEqual(s.tokens(), [tok('a')]);
});

test('按 token 查询成功：撤登记', async t => {
  const s = setup(t);
  registry.record(tok('b'));
  serve.killByToken = async () => [];
  await s.host(tok('b')).stop('test');
  assert.deepEqual(s.tokens(), []);
});

test('补刀没确认结束的 token：Hub 退出时 shutdownHosts 再收一次（m18 审查 P1-2）', async t => {
  const s = setup(t);
  const hostMod = require('../core/codeagent-serve-host');
  const origFinish = serve.finishTokensSync;
  const finished = [];
  serve.finishTokensSync = tokens => { finished.push(...tokens); };
  t.after(() => { serve.finishTokensSync = origFinish; });
  registry.record(tok('c'));
  serve.killByToken = async () => { throw new Error('还在'); };
  await s.host(tok('c')).stop('test');
  assert.ok(hostMod.leftHostTokens().includes(tok('c')));
  hostMod.shutdownHosts();
  assert.ok(finished.includes(tok('c')));
  assert.deepEqual(hostMod.leftHostTokens(), []);
});
