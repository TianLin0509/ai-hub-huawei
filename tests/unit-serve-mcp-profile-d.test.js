'use strict';
// 任务 D（2026-12-11）：卡片会话共用的 serve 禁用资源页关掉的 MCP（负责人裁定：不按 MCP 档位）。
// 名单计算（纯函数）、默认路径启动命令逐字不变、host 登记名随名单变、低版本不加参数、加参数起不来去掉重起一次。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const market = require('../core/codeagent-market-mcp');
const serve = require('../core/codeagent-serve');
const hostMod = require('../core/codeagent-serve-host');

const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-mcp-d-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('名单：资源页没关 → 空；关 2 个 → 2 个；非法名字（空白、逗号、分号、- 开头、非字符串）过滤；去重排序', () => {
  assert.deepEqual(market.serveDisabledMcp([]), []);
  assert.deepEqual(market.serveDisabledMcp(undefined), []);
  assert.deepEqual(market.serveDisabledMcp('m1'), []);
  assert.deepEqual(market.serveDisabledMcp(['m2', 'm1']), ['m1', 'm2']);
  assert.deepEqual(market.serveDisabledMcp(['ok', 'x y', 'a,b', 'c;d', '', '-foo', '--x', null, undefined, 3, 'ok', 'read-KIA']), ['ok', 'read-KIA']);
});

test('会话侧：只按资源页开关（与终端同一份 Hub 设置），不按会话记录里的 mcpProfile；设置读不了照常全开', t => {
  const { codeAgentServeDisabledMcp } = require('../core/session-manager')._private;
  const dataDir = tmp(t);
  assert.deepEqual(codeAgentServeDisabledMcp({ dataDir }), []);
  market.setMarketMcpEnabled(dataDir, 'm1', false);
  market.setMarketMcpEnabled(dataDir, 'm2', false);
  assert.deepEqual(codeAgentServeDisabledMcp({ dataDir }), ['m1', 'm2']);
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  const body = src.slice(src.indexOf('function codeAgentServeDisabledMcp'), src.indexOf('function createCodeAgentServeDriver'));
  assert.doesNotMatch(body.replace(/^\s*\/\/.*$/gm, ''), /mcpProfile|codeagent-member-mcp|claude-mcp-profile/);
  fs.writeFileSync(path.join(dataDir, market.SETTINGS_FILE), '{bad');
  assert.deepEqual(codeAgentServeDisabledMcp({ dataDir }), []);
});

test('启动命令：名单为空时与原来逐字一致；有名单时只多一个加了引号、逗号分隔的 --disabled-mcp-servers', t => {
  const cp = require('child_process'), realSpawn = cp.spawn, calls = [];
  const file = require.resolve('../core/codeagent-serve'), cached = require.cache[file];
  delete require.cache[file];
  cp.spawn = (cmd, args) => { calls.push(args[args.length - 1]); return new EventEmitter(); };
  t.after(() => { cp.spawn = realSpawn; require.cache[file] = cached; });
  const fresh = require('../core/codeagent-serve');
  const base = { command: 'codeagent', port: 1234, token: 'tok', configDir: 'C:\\acct', cwd: os.tmpdir(), env: {} };
  fresh.spawnServe(base);
  fresh.spawnServe({ ...base, disabledMcp: [] });
  fresh.spawnServe({ ...base, settingsFile: 'C:\\s.json' });
  fresh.spawnServe({ ...base, settingsFile: 'C:\\s.json', disabledMcp: ['m1', 'bad name', 'a,b', '-x', null, undefined, 'm2'] });
  fresh.spawnServe({ ...base, disabledMcp: 'm1' });
  fresh.spawnServe({ ...base, disabledMcp: [null, undefined] });
  const old = 'serve --host 127.0.0.1 --port 1234 --token tok --config-dir "C:\\acct"';
  const wrap = s => (process.platform === 'win32' ? `"call codeagent ${s}"` : `codeagent ${s}`);
  assert.deepEqual(calls, [wrap(old), wrap(old), wrap(old + ' --settings "C:\\s.json"'),
    wrap(old + ' --settings "C:\\s.json" --disabled-mcp-servers "m1,m2"'), wrap(old), wrap(old)]);
});

test('版本判定：≥1.2616 才加；2615、读不出版本、探测出错都不加；门槛是一个可改的常量', async () => {
  assert.deepEqual(serve.SERVE_DISABLED_MCP_MIN_VERSION, [1, 2616]);
  for (const [v, ok] of [['1.2616.01', true], ['1.2617.0', true], ['2.0.0', true], ['1.2615.02.03', false], ['0.9999.1', false], ['', false], ['abc', false]]) {
    assert.equal(serve.serveDisabledMcpVersionOk(v), ok, v);
  }
  assert.equal(serve.serveDisabledMcpVersionOk('1.2615.02', [1, 2615]), true);
  assert.equal(await serve.serveDisabledMcpSupported('codeagent', { versionOf: async () => '1.2616.01' }), true);
  assert.equal(await serve.serveDisabledMcpSupported('codeagent', { versionOf: async () => '1.2615.02.03' }), false);
  assert.equal(await serve.serveDisabledMcpSupported('codeagent', { versionOf: async () => { throw new Error('8 秒没返回'); } }), false);
});

test('登记名：名单为空（或全是非法名字）与原来一致；名单不同（与顺序无关）登记名不同；名单变了新会话起新 serve、旧会话继续用旧的', async t => {
  const { ServeHost, acquireHost, sharedHostKey, hostKey, runningHost } = hostMod;
  const configDir = path.join(os.tmpdir(), 'serve-mcp-d-key-' + process.pid);
  assert.equal(sharedHostKey(configDir, []), hostKey(configDir));
  assert.equal(sharedHostKey(configDir, undefined), hostKey(configDir));
  assert.equal(sharedHostKey(configDir, ['bad name', '-x', null]), hostKey(configDir));
  assert.equal(sharedHostKey(configDir, ['b', 'a']), sharedHostKey(configDir, ['a', 'b']));
  assert.equal(sharedHostKey(configDir, ['a', 'a', 'bad name']), sharedHostKey(configDir, ['a']));
  assert.notEqual(sharedHostKey(configDir, ['a']), sharedHostKey(configDir, ['a', 'b']));
  assert.deepEqual(new ServeHost({ command: 'c', configDir, disabledMcp: ['b', 'bad name', 'a', 'a'] }).disabledMcp, ['a', 'b']);
  const realStop = ServeHost.prototype.stop;
  ServeHost.prototype.stop = async function () { this.stopped = true; clearTimeout(this.idleTimer); };
  t.after(() => { ServeHost.prototype.stop = realStop; });
  const a = acquireHost({ command: 'codeagent', configDir, settingsFile: '' });
  const a2 = acquireHost({ command: 'codeagent', configDir, settingsFile: '', disabledMcp: [] });
  assert.equal(a2, a, '名单为空：与原来同一个共享 serve');
  assert.equal(a.key, hostKey(configDir));
  const b = acquireHost({ command: 'codeagent', configDir, settingsFile: '', disabledMcp: ['m1'] });
  assert.notEqual(b, a, '名单变了：新会话起新 serve');
  assert.ok(!a.stopped, '旧会话还在用：旧 serve 不停');
  assert.deepEqual(b.disabledMcp, ['m1']);
  assert.equal(acquireHost({ command: 'codeagent', configDir, settingsFile: '', disabledMcp: ['m1'] }), b, '同名单复用');
  b.proc = { pid: 9 };
  assert.equal(runningHost(configDir), b, '读额度：只有带名单的那个在跑时也能借到');
  for (const h of [a, b]) { while (h.refs) h.release(); clearTimeout(h.idleTimer); await h.stop(); }
});

// 真实走 _start / _startOnce：端口与健康检查替身，spawnImpl 记录收到的名单。
// failWhen 返回 true：进程立刻退出（不认参数的表现）；返回 'hang'：进程不退、一直不就绪。
function fakeHost(t, { version = '1.2616.01', failWhen = () => false, ...options } = {}) {
  const realFree = serve.freePort, realReq = serve.request, realKill = serve.killByToken, realTree = serve.killTree;
  serve.freePort = async () => 4321;
  serve.killTree = async () => {};
  serve.request = async () => ({ status: 200 });
  serve.killByToken = async () => [];
  t.after(() => { serve.freePort = realFree; serve.request = realReq; serve.killByToken = realKill; serve.killTree = realTree; });
  const spawns = [];
  const host = new hostMod.ServeHost({ command: 'codeagent', configDir: path.join(os.tmpdir(), 'serve-mcp-d-host'), jobQos: () => null, readyTimeoutMs: 2000,
    mcpFlagSupport: async () => serve.serveDisabledMcpVersionOk(version), ...options,
    spawnImpl: opts => {
      spawns.push({ disabledMcp: opts.disabledMcp || null, settingsFile: opts.settingsFile || '' });
      const proc = new EventEmitter(); proc.pid = 0;
      const fail = failWhen(opts);
      if (fail === 'hang') serve.request = async () => ({ status: 0 });
      else if (fail) { serve.request = async () => ({ status: 0 }); setImmediate(() => proc.emit('exit', 1)); }
      else serve.request = async () => ({ status: 200 });
      return proc;
    } });
  t.after(() => { host.stopped = true; host.proc = null; });
  return { host, spawns };
}

test('低版本（2615）不加参数，名单为空也不加；1.2616 加上', async t => {
  const low = fakeHost(t, { version: '1.2615.02.03', disabledMcp: ['m1'] });
  await low.host.ensure();
  assert.deepEqual(low.spawns, [{ disabledMcp: null, settingsFile: '' }]);
  const empty = fakeHost(t, { disabledMcp: [] });
  await empty.host.ensure();
  assert.deepEqual(empty.spawns, [{ disabledMcp: null, settingsFile: '' }]);
  const high = fakeHost(t, { disabledMcp: ['m1', 'm2'] });
  await high.host.ensure();
  assert.deepEqual(high.spawns, [{ disabledMcp: ['m1', 'm2'], settingsFile: '' }]);
});

test('加参数后 serve 立刻退出：去掉参数重起一次，起来后才记日志；去掉也起不来恢复并报错；就绪超时不重试；与 F2 去掉设置叠加', async t => {
  const logs = [];
  hostMod.setLifecycleLog(event => logs.push(event));
  t.after(() => hostMod.setLifecycleLog(null));
  const one = fakeHost(t, { disabledMcp: ['m1'], failWhen: o => !!o.disabledMcp });
  await one.host.ensure();
  assert.deepEqual(one.spawns.map(s => s.disabledMcp), [['m1'], null]);
  assert.equal(one.host.mcpFlagBroken, true);
  assert.ok(one.host.running);
  assert.equal(logs.filter(e => e === 'serve-mcp-flag-dropped').length, 1);

  logs.length = 0;
  const both = fakeHost(t, { disabledMcp: ['m1'], failWhen: () => true });
  await assert.rejects(both.host.ensure());
  assert.deepEqual(both.spawns.map(s => s.disabledMcp), [['m1'], null]);
  assert.equal(both.host.mcpFlagBroken, false, '不是参数的问题：下次照旧带上');
  assert.equal(logs.filter(e => e === 'serve-mcp-flag-dropped').length, 0, '没起来不记「已去掉」');

  const hang = fakeHost(t, { disabledMcp: ['m1'], readyTimeoutMs: 300, failWhen: () => 'hang' });
  await assert.rejects(hang.host.ensure(), /未能就绪/);
  assert.equal(hang.spawns.length, 1, '就绪超时：不去掉参数再等一轮');
  assert.equal(hang.host.mcpFlagBroken, false);

  const combo = fakeHost(t, { disabledMcp: ['m1'], settingsFile: 'S', settingsOptional: true, failWhen: o => !!o.disabledMcp || !!o.settingsFile });
  await combo.host.ensure();
  assert.ok(combo.host.running);
  assert.equal(combo.host.settingsWanted, 'S');
  assert.deepEqual(combo.spawns[0], { disabledMcp: ['m1'], settingsFile: 'S' });
  assert.deepEqual(combo.spawns[combo.spawns.length - 1], { disabledMcp: null, settingsFile: '' });
});
