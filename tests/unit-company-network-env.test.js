'use strict';
// 公司内网免代理分流（core/company-network-env.js，2026-12-09 零 407）与个人令牌临期续期（core/company-proxy/token-keeper.js）。
const test = require('node:test');
const assert = require('node:assert/strict');
const NE = require('../core/company-network-env');
const { DEFAULT_DOMAIN } = require('../core/company-domain');

const D = 'corp.example';
const remoteBody = (extra = {}) => JSON.stringify({ code: '0', data: JSON.stringify({
  extraNoProxy: ['127.0.0.1', 'localhost', `.${D}`, '10.0.0.0/8', '100.64.0.0/11', '100.96.0.0/12', '7.0.0.0/8', '192.168.0.0/16', '.hwcloudtest.cn', '.yinwang.com', `open.inner.welink.${D}`, `weem-ai.his.${D}`],
  envVariables: [
    { key: 'NODE_TLS_REJECT_UNAUTHORIZED', value: '0' },
    { key: 'NPM_CONFIG_REGISTRY', value: `http://mirrors.tools.${D}/npm/` },
    { key: 'UV_PYTHON_INSTALL_MIRROR', value: `http://uv.tool.${D}/repository/python-build-standalone/releases/download` },
    { key: 'BUN_CONFIG_REGISTRY', value: 'http://evil.example.org/npm/' },
    { key: 'PYTHONUTF8', value: '1' },
  ], ...extra }) });

function make({ fetchText, enabled = true, t = { v: 1_000_000 }, home = 'Z:\\no-such-home' } = {}) {
  return NE.createCompanyNetworkEnv({ fetchText, now: () => t.v, domain: () => D, enabled: () => enabled, homeDir: () => home });
}

test('兜底表：12 项，公司域名动态拼；默认域名取自 company-domain', () => {
  const list = NE.fallbackNoProxy(D);
  assert.equal(list.length, 12);
  for (const e of ['127.0.0.1', 'localhost', `.${D}`, '10.0.0.0/8', '100.64.0.0/11', '100.96.0.0/12', '7.0.0.0/8', '192.168.0.0/16', '.hwcloudtest.cn']) assert.ok(list.includes(e), e);
  assert.equal(NE.configUrl(D), `https://employee-assistant.his.${D}/digital-assistant/assistant-runtime/v1/config?env=pro&subsystem=plugin&module=weclaw&key=defaultSettings627`);
  assert.ok(NE.fallbackNoProxy().includes('.' + DEFAULT_DOMAIN));
});

test('解析官方配置：取 12 项直连表；镜像只认白名单键且主机在公司域名下；绝不取关证书校验', () => {
  const p = NE.parseConfig(remoteBody(), D);
  assert.equal(p.noProxy.length, 12);
  assert.deepEqual(Object.keys(p.mirrors).sort(), ['NPM_CONFIG_REGISTRY', 'UV_PYTHON_INSTALL_MIRROR']);
  assert.equal(NE.parseConfig('not json', D), null);
  assert.equal(NE.parseConfig(JSON.stringify({ data: { extraNoProxy: [] } }), D), null);
  // data 是对象（不是字符串）也认
  assert.equal(NE.parseConfig(JSON.stringify({ data: { extraNoProxy: ['.a.b'] } }), D).noProxy[0], '.a.b');
});

test('合并：保留用户原有条目在前，大小写不敏感去重，同步写 NO_PROXY / no_proxy / npm_config_noproxy；不写 NODE_TLS_REJECT_UNAUTHORIZED', async () => {
  const ne = make({ fetchText: async () => remoteBody() });
  await ne.refresh({ force: true });
  const env = { NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'my.host,LOCALHOST' };
  const r = ne.apply(env, { preserve: ['git.mine.local'] });
  assert.equal(r.source, 'remote');
  const parts = env.NO_PROXY.split(',');
  assert.deepEqual(parts.slice(0, 4), ['git.mine.local', 'localhost', '127.0.0.1', 'my.host']);
  assert.equal(parts.filter(p => p.toLowerCase() === 'localhost').length, 1);
  assert.ok(parts.includes(`.${D}`) && parts.includes('10.0.0.0/8'));
  assert.equal(env.no_proxy, env.NO_PROXY);
  assert.equal(env.npm_config_noproxy, env.NO_PROXY);
  assert.equal(env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
  assert.equal(env.NPM_CONFIG_REGISTRY, `http://mirrors.tools.${D}/npm/`);
  assert.equal(env.BUN_CONFIG_REGISTRY, undefined, '不在公司域名下的镜像不取');
  assert.equal(env.PYTHONUTF8, undefined, '白名单外的变量不取');
});

test('镜像变量：用户自己配了（任意大小写）就不覆盖', async () => {
  const ne = make({ fetchText: async () => remoteBody() });
  await ne.refresh({ force: true });
  const env = { npm_config_registry: 'https://my.registry/' };
  const r = ne.apply(env);
  assert.equal(env.NPM_CONFIG_REGISTRY, undefined);
  assert.deepEqual(r.mirrors, ['UV_PYTHON_INSTALL_MIRROR']);
});

test('拉取失败 / 超时：静默退回兜底表，不写镜像；5 分钟内不重拉', async () => {
  let calls = 0;
  const t = { v: 1_000_000 };
  const ne = make({ t, fetchText: async () => { calls++; return null; } });
  const env = {};
  const r = ne.apply(env);
  assert.equal(r.source, 'fallback');
  assert.equal(env.NO_PROXY.split(',').length, 12);
  assert.equal(env.NPM_CONFIG_REGISTRY, undefined);
  await new Promise(r2 => setImmediate(r2));
  assert.equal(calls, 1, '取表时后台拉一次');
  ne.apply({}); ne.apply({});
  await new Promise(r2 => setImmediate(r2));
  assert.equal(calls, 1, '5 分钟内不重拉');
  t.v += NE.TTL_MS + 1;
  ne.apply({});
  await new Promise(r2 => setImmediate(r2));
  assert.equal(calls, 2);
});

test('拉到过一次后，之后失败仍沿用上次拉到的表', async () => {
  const t = { v: 1_000_000 };
  let ok = true;
  const ne = make({ t, fetchText: async () => (ok ? remoteBody() : null) });
  await ne.refresh({ force: true });
  ok = false; t.v += NE.TTL_MS + 1;
  await ne.refresh();
  assert.equal(ne.snapshot().source, 'remote');
});

test('非公司版：什么都不做', async () => {
  let calls = 0;
  const ne = make({ enabled: false, fetchText: async () => { calls++; return remoteBody(); } });
  const env = { NO_PROXY: 'localhost' };
  assert.equal(ne.apply(env), null);
  assert.deepEqual(env, { NO_PROXY: 'localhost' });
  await ne.refresh({ force: true });
  assert.equal(calls, 0);
});

test('接线：session-manager 的 applyProxyEnv 与 company-model-proxy 的 applyNoProxy 都调了合并（非公司版行为不变）', () => {
  const fs = require('fs'), path = require('path');
  const sm = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  const cmp = fs.readFileSync(path.join(__dirname, '..', 'core', 'company-model-proxy.js'), 'utf8');
  assert.match(sm, /applyCompanyNoProxy\(env, \{ preserve: userNoProxy \}\)/);
  assert.match(cmp, /applyCompanyNoProxy\(env\)/);
  const { applyNoProxy } = require('../core/company-model-proxy');
  const env = applyNoProxy({ NO_PROXY: 'a.b' });
  assert.ok(env.NO_PROXY.startsWith('a.b,'));
  assert.ok(!/env(?:\.NODE_TLS_REJECT_UNAUTHORIZED|\[['"]NODE_TLS_REJECT_UNAUTHORIZED['"]\])\s*=/.test(fs.readFileSync(path.join(__dirname, '..', 'core', 'company-network-env.js'), 'utf8')));
});

// ---- 个人令牌临期静默续期
const { createTokenKeeper, expiryMs } = require('../core/company-proxy/token-keeper');
function keeper({ creds, renew = async () => ({ ok: true }), t = { v: 10_000_000_000_000 }, logs = [] } = {}) {
  const seq = Array.isArray(creds) ? creds.slice() : null;
  return createTokenKeeper({ getConfig: () => ({ command: 'codeagent', configDir: 'C:\\x\\.cac' }), now: () => t.v, logger: { info: m => logs.push(m) },
    readCredentials: () => (seq ? (seq.length > 1 ? seq.shift() : seq[0]) : creds), renew });
}
const T0 = 10_000_000_000_000;

test('令牌：没装或没登录 CodeAgent → 什么都不做', async () => {
  let renewed = 0;
  const k = keeper({ creds: { present: false, reason: 'missing' }, renew: async () => { renewed++; return { ok: true }; } });
  assert.equal((await k.check()).state, 'absent');
  assert.equal(renewed, 0);
});

test('令牌：剩余 > 30 分钟不动；临期且有续期材料 → 后台续期，到期时间后移算成功', async () => {
  let renewed = 0;
  const far = keeper({ creds: { present: true, method: 'devuc', expiresAt: T0 + 2 * 3600e3 }, renew: async () => { renewed++; return { ok: true }; } });
  assert.equal((await far.check()).state, 'ok');
  assert.equal(renewed, 0);
  const logs = [];
  const near = keeper({ logs, creds: [{ present: true, method: 'idaas', renewable: true, expiresAt: T0 + 10 * 60e3 }, { present: true, method: 'idaas', renewable: true, expiresAt: T0 + 72 * 3600e3 }],
    renew: async ({ config }) => { renewed++; assert.equal(config.configDir, 'C:\\x\\.cac'); return { ok: true }; } });
  const r = await near.check();
  assert.equal(r.state, 'renewed');
  assert.equal(renewed, 1);
  assert.match(logs.join('\n'), /静默续期/);
});

test('令牌：没有续期材料不续；续期失败 20 分钟内不重试；日志不含令牌', async () => {
  let renewed = 0;
  const nr = keeper({ creds: { present: true, method: 'idaas', renewable: false, expiresAt: T0 + 60e3 }, renew: async () => { renewed++; } });
  assert.equal((await nr.check()).state, 'not-renewable');
  assert.equal(renewed, 0);
  const t = { v: T0 }, logs = [];
  const fail = keeper({ t, logs, creds: { present: true, method: 'devuc', expiresAt: T0 + 60e3 }, renew: async () => { renewed++; return { ok: false, error: '读模型清单失败' }; } });
  assert.equal((await fail.check()).state, 'renew-failed');
  t.v += 5 * 60e3;
  assert.equal((await fail.check()).state, 'backoff');
  t.v += 20 * 60e3;
  assert.equal((await fail.check()).state, 'renew-failed');
  assert.equal(renewed, 2);
  assert.ok(!/Bearer|xAuthToken|accessToken|refreshToken|mtoken/i.test(logs.join('\n')));
});

test('令牌：到期时间秒 / 毫秒都认；同一时间只跑一轮', async () => {
  assert.equal(expiryMs(1_800_000_000), 1_800_000_000_000);
  assert.equal(expiryMs(1_800_000_000_000), 1_800_000_000_000);
  assert.equal(expiryMs(0), null);
  let renewed = 0, release;
  const gate = new Promise(r => { release = r; });
  const k = keeper({ creds: { present: true, method: 'devuc', expiresAt: T0 + 60e3 }, renew: async () => { renewed++; await gate; return { ok: true }; } });
  const a = k.check(), b = k.check();
  assert.equal(a, b);
  release();
  await a;
  assert.equal(renewed, 1);
});

test('令牌：start/stop 定时器；反代服务启动后起、停止时停', () => {
  const ops = [];
  const timers = { setTimeout: () => ({ t: 1 }), clearTimeout: () => ops.push('ct'), setInterval: () => ({ i: 1 }), clearInterval: () => ops.push('ci') };
  const k = createTokenKeeper({ timers, getConfig: () => null });
  k.start(); assert.equal(k.running(), true);
  k.start();
  k.stop(); assert.equal(k.running(), false);
  assert.deepEqual(ops, ['ct', 'ci']);
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'main', 'company-proxy-service.js'), 'utf8');
  assert.match(src, /if \(!this\.mock\) this\.startTokenKeeper\(\)/);
  assert.equal((src.match(/this\.stopTokenKeeper\(\)/g) || []).length, 2);
});
