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

test('#132 复审遗留：报错原文里的临时 token、Bearer 凭据先脱敏再给用户', async () => {
  let token = '';
  const spawnImpl = opts => { token = opts.token; return fakeProc([`cmd: codeagent serve --port 1 --token ${opts.token}\n`, 'GET /x Authorization: Bearer sk-abcDEF123456789\n', `fatal: token=${opts.token} rejected\n`]); };
  const res = await serve.withTempServe({ command: 'x', configDir: os.tmpdir(), cwd: os.tmpdir(), readyTimeoutMs: 5000, spawnImpl, shadowHome: null, sweepToken: async () => [] }, async () => ({ ok: true }));
  assert.equal(res.ok, false);
  assert.ok(token.length >= 32);
  assert.ok(!res.error.includes(token), res.error);
  assert.doesNotMatch(res.error, /sk-abcDEF123456789/);
  assert.match(res.error, /rejected/);
});

test('#132 复审遗留：临时 serve 用完后主动关掉输出管道', async () => {
  let proc = null;
  const spawnImpl = () => {
    proc = fakeProc(['boom\n']);
    for (const s of [proc.stdout, proc.stderr]) { s.destroyed = false; s.destroy = () => { s.destroyed = true; }; }
    return proc;
  };
  await serve.withTempServe({ command: 'x', configDir: os.tmpdir(), cwd: os.tmpdir(), readyTimeoutMs: 5000, spawnImpl, shadowHome: null, sweepToken: async () => [] }, async () => ({ ok: true }));
  assert.equal(proc.stdout.destroyed, true);
  assert.equal(proc.stderr.destroyed, true);
});

// 323 候选包真机（2026-12-12）：serve 起来即退出时先打一句人话，再打 13 行调用栈；原先只取最后 4 行，拿到的全是调用栈。
const REAL_STACK_OUTPUT = [
  'Fatal startup error:',
  'Unknown serve option: --rsi-break-132',
  ...Array.from({ length: 9 }, (_, i) => `    at a$g${i} (C:\Program Files\Agent\bin\app\cli.js:17297:${7000 + i})`),
  '    at <anonymous> (C:\Program Files\Agent\bin\app\cli.js:17297:7520)',
  '    at run (node:async_hooks:144:29)',
  '    at Nwr (C:\Program Files\Agent\bin\app\cli.js:17297:7500)',
  '    at async rwu (C:\Program Files\Agent\bin\app\cli.js:19585:4331)',
  '', '',
].join('\r\n');

test('#132 返工：serve 先打原因再打调用栈 → 报错保留原因，跳过 at 开头的调用栈行', async () => {
  const spawnImpl = () => fakeProc([REAL_STACK_OUTPUT]);
  const res = await serve.withTempServe({ command: 'x', configDir: os.tmpdir(), cwd: os.tmpdir(), readyTimeoutMs: 5000, spawnImpl, shadowHome: null, sweepToken: async () => [] }, async () => ({ ok: true }));
  assert.equal(res.ok, false);
  assert.match(res.error, /Fatal startup error/);
  assert.match(res.error, /Unknown serve option: --rsi-break-132/);
  assert.doesNotMatch(res.error, /\bat (async )?\w+ \(/);
});

test('#132 返工：只有调用栈、没有人话时仍给出最后几行，不留空', async () => {
  const spawnImpl = () => fakeProc(['    at a (x.js:1:1)\n', '    at b (x.js:2:2)\n']);
  const res = await serve.withTempServe({ command: 'x', configDir: os.tmpdir(), cwd: os.tmpdir(), readyTimeoutMs: 5000, spawnImpl, shadowHome: null, sweepToken: async () => [] }, async () => ({ ok: true }));
  assert.match(res.error, /at b \(x\.js:2:2\)/);
});

test('#132 复审 P2：颜色码夹在关键词和凭据之间、JSON 与带引号写法、access_token / x-auth-token 也要隐去', async () => {
  const spawnImpl = () => fakeProc([
    'GET /x \x1b[33mBearer\x1b[0m sk-ansi123456789\n',
    'body {"access_token":"sk-json123456789","max_tokens": 4096}\n',
    'x-auth-token: hdr123456789abc; token="sk-quote123456789" --token="sk-flag123456789"\n',
    'Error: provider rejected\n',
  ]);
  const res = await serve.withTempServe({ command: 'x', configDir: os.tmpdir(), cwd: os.tmpdir(), readyTimeoutMs: 5000, spawnImpl, shadowHome: null, sweepToken: async () => [] }, async () => ({ ok: true }));
  for (const s of ['sk-ansi123456789', 'sk-json123456789', 'hdr123456789abc', 'sk-quote123456789', 'sk-flag123456789']) assert.ok(!res.error.includes(s), `${s} 没隐去：${res.error}`);
  assert.match(res.error, /4096/);
  assert.match(res.error, /provider rejected/);
});

test('#132 复审 P2-1：非 Bearer 的 Authorization 头（Basic / Token / 裸凭据）也隐去；URL 里 token= 不吞后面的参数', async () => {
  const spawnImpl = () => fakeProc([
    'Authorization: Basic dXNlcjpwYXNzd29yZDEyMw==\n',
    '"Authorization": "Token tok-hdr123456789"\n',
    'authorization=rawcred123456789\n',
    'GET https://x.example/api?token=urltok123456789&page=2 failed\n',
  ]);
  const res = await serve.withTempServe({ command: 'x', configDir: os.tmpdir(), cwd: os.tmpdir(), readyTimeoutMs: 5000, spawnImpl, shadowHome: null, sweepToken: async () => [] }, async () => ({ ok: true }));
  for (const s of ['dXNlcjpwYXNzd29yZDEyMw==', 'tok-hdr123456789', 'rawcred123456789', 'urltok123456789']) assert.ok(!res.error.includes(s), `${s} 没隐去：${res.error}`);
  assert.match(res.error, /&page=2/);
});

test('#132 复审 P2-2：原因行后面跟着超长的普通行时，300 字截断仍保留开头的原因行', async () => {
  const spawnImpl = () => fakeProc(['Fatal startup error: bad flag --rsi-x\n', 'Usage: ' + 'opt '.repeat(200) + '\n', 'see help\n']);
  const res = await serve.withTempServe({ command: 'x', configDir: os.tmpdir(), cwd: os.tmpdir(), readyTimeoutMs: 5000, spawnImpl, shadowHome: null, sweepToken: async () => [] }, async () => ({ ok: true }));
  assert.match(res.error, /Fatal startup error: bad flag --rsi-x/);
  assert.ok(res.error.length <= 400, `长度 ${res.error.length}`);
});
