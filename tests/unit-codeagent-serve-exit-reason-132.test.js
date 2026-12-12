'use strict';
// #132：CodeAgent serve 起不来（退出码 1）时，报错只有「退出码 1」，用户和维护人都看不到它自己说了什么。
// 修后：临时 serve 收输出尾部，启动后退出时把清理过的最后几行附在报错后面（截断到合理长度）。
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const serve = require('../core/codeagent-serve');

function fakeProc(lines, code = 1) {
  const proc = new EventEmitter();
  proc.pid = 0;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  setTimeout(() => {
    for (const l of lines) proc.stderr.emit('data', Buffer.from(l));
    proc.emit('exit', code);
    proc.stderr.emit('end'); proc.stderr.emit('close');
  }, 20);
  return proc;
}

test('#132 serve 启动后退出：报错附上它自己的出错原文（去颜色码、截断）', async () => {
  const seen = [];
  const spawnImpl = opts => { seen.push(opts.captureOutput); return fakeProc(['\x1b[31mError: \x1b[0mfailed to load config: unexpected token at line 3\n', 'x'.repeat(5000) + '\n', 'Fatal: cannot bind provider w3\n']); };
  const res = await serve.withTempServe({ command: 'x', configDir: os.tmpdir(), cwd: os.tmpdir(), readyTimeoutMs: 5000, spawnImpl, shadowHome: null, sweepToken: async () => [] }, async () => ({ ok: true }));
  assert.equal(res.ok, false);
  assert.match(res.error, /退出码 1/);
  assert.match(res.error, /cannot bind provider w3/);
  assert.doesNotMatch(res.error, /\x1b/);
  assert.ok(res.error.length <= 600, `长度 ${res.error.length}`);
  assert.deepEqual(seen, [true], '临时 serve 要求收输出');
});

test('#132 没有任何输出时照旧只报退出码', async () => {
  const spawnImpl = () => fakeProc([]);
  const res = await serve.withTempServe({ command: 'x', configDir: os.tmpdir(), cwd: os.tmpdir(), readyTimeoutMs: 5000, spawnImpl, shadowHome: null, sweepToken: async () => [] }, async () => ({ ok: true }));
  assert.equal(res.error, 'CodeAgent serve 启动后退出了（退出码 1）');
});
