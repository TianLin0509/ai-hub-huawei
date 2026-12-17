'use strict';
// 2026-12-17 终端方式起 CLI 慢 3 秒：自带 ConPTY（OpenConsole，11-07 起默认，core/pty-host.js）一起来就发 DA1 查询 ESC[c，
// 收到回答前整个终端卡住，约 3 秒超时才往下走；renderer 回灌早期输出时滤掉历史查询的回答，所以普通终端会话没人答。
// 绿区 352/356 实测：会话出现 0.7 s，claude.exe 3.7 s 才创建（每次都差 3.0 s）；本机探针（probe/20261217-conpty-cursor-probe.js PROBE_DLL=1）
// 不答 3.4–3.7 s、立刻答 0.54–0.63 s。
// 锁住（core/pty-host.js armStartupDa1）：启动 10 s 内只代答 DA1；renderer 迟到的同一回答 10 s 内剔掉、之后原样放行（审查 P1：不留永久计数）；
// 改动前的代码上：armStartupDa1 不存在、会话不代答、真 ConPTY 仍要 3 秒以上。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const host = require('../core/pty-host');
const DA1 = '\x1b[?1;2c';

function fakeEnv() {
  let t = 0; const timers = [];
  const writes = []; const listeners = [];
  const pty = { write: d => writes.push(d), onData(fn) { listeners.push(fn); return { dispose() { listeners.splice(listeners.indexOf(fn), 1); } }; } };
  return { pty, writes, emit: d => listeners.slice().forEach(fn => fn(d)), listeners,
    clock: { now: () => t, setTimer: fn => { timers.push(fn); return null; } }, advance: ms => { t += ms; }, fire: () => { while (timers.length) timers.shift()(); } };
}

test('启动查询没人答 → 代答一次 DA1；不代答光标位置', () => {
  const f = fakeEnv();
  assert.equal(typeof host.armStartupDa1, 'function', '缺 armStartupDa1');
  const p = host.armStartupDa1(f.pty, { env: {}, ...f.clock });
  f.emit('\x1b[1t\x1b[c\x1b[?1004h\x1b[?9001h\x1b[6n');
  assert.deepEqual(f.writes, [], '先等 renderer 50 ms');
  f.fire();
  assert.deepEqual(f.writes, [DA1]);
  // renderer 迟到的同一回答（夹在按键里）剔掉，按键照写
  p.write('a' + DA1 + 'b');
  assert.deepEqual(f.writes, [DA1, 'ab']);
});

test('renderer 及时回答 → 不代答，回答照写', () => {
  const f = fakeEnv();
  const p = host.armStartupDa1(f.pty, { env: {}, ...f.clock });
  f.emit('\x1b[c');
  p.write(DA1);
  f.fire();
  assert.deepEqual(f.writes, [DA1]);
});

test('审查 P1：代答后 renderer 一直没答，10 s 后程序自己的 DA1 回答照常放行', () => {
  const f = fakeEnv();
  const p = host.armStartupDa1(f.pty, { env: {}, ...f.clock });
  f.emit('\x1b[c'); f.fire();
  assert.deepEqual(f.writes, [DA1]);
  f.advance(15000);
  f.emit('\x1b[c'); f.fire();
  assert.deepEqual(f.writes, [DA1], '10 s 后不再代答');
  p.write('a' + DA1 + 'b');
  assert.deepEqual(f.writes, [DA1, 'a' + DA1 + 'b'], '不留永久「已代答」计数，合法回答不被吞');
});

test('第二轮已知限制：代答后 10–12 s 间程序发新 DA1，renderer 的回答不被吞', () => {
  const f = fakeEnv();
  const p = host.armStartupDa1(f.pty, { env: {}, ...f.clock });
  f.emit('[c'); f.fire();
  f.advance(11000);
  f.emit('[c'); f.fire();
  p.write(DA1);
  assert.deepEqual(f.writes, [DA1, DA1]);
});

test('结构化通道关掉；AI_HUB_PTY_DA1_FALLBACK=0 回旧做法', () => {
  const f = fakeEnv();
  const p = host.armStartupDa1(f.pty, { env: {}, ...f.clock });
  f.emit('\x1b[c');
  p.hubStopStartupDa1();
  f.fire();
  p.write(DA1);
  assert.deepEqual(f.writes, [DA1], '关掉后不代答、不过滤');
  const g = fakeEnv();
  const q = host.armStartupDa1(g.pty, { env: { AI_HUB_PTY_DA1_FALLBACK: '0' }, ...g.clock });
  assert.equal(g.listeners.length, 0);
  assert.equal(q.hubStopStartupDa1, undefined);
});

// 会话层：PowerShell / Claude / Codex 终端经 pty-host 起（采集器替身包上真的 armStartupDa1），喂 DA1 后主进程代答
const CAPTURE = path.join(__dirname, 'fixtures', 'channel-switch-off-capture.js');
function capture(env) {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-da1-out-')), 'snapshot.json');
  const r = spawnSync(process.execPath, [CAPTURE, ROOT, out], { cwd: ROOT, windowsHide: true, encoding: 'utf8', timeout: 120000,
    env: { ...process.env, CAPTURE_CASES: JSON.stringify([['powershell', {}], ['claude', {}], ['codex', {}]]), ...env } });
  assert.equal(r.status, 0, 'capture failed: ' + String(r.stderr || '').slice(-2000));
  const snap = JSON.parse(fs.readFileSync(out, 'utf8'));
  fs.rmSync(path.dirname(out), { recursive: true, force: true });
  return snap.flatMap(c => c.spawns.filter(s => s.mode === 'pty').map(s => ({ kind: c.kind, writes: s.writes.join('|') })));
}
test('会话层：自带 ConPTY 的终端会话启动时代答 DA1、不代答光标；开关 0 时不答', () => {
  const on = capture({ CAPTURE_BUNDLED_CONPTY: '1' });
  assert.ok(on.length >= 2, JSON.stringify(on));
  for (const r of on) { assert.ok(r.writes.includes('?1;2c'), `${r.kind} 没代答：${r.writes.slice(0, 200)}`); assert.ok(!/\d+;\d+R/.test(r.writes), r.kind); }
  const off = capture({ CAPTURE_BUNDLED_CONPTY: '1', CAPTURE_EXTRA_ENV: JSON.stringify({ AI_HUB_PTY_DA1_FALLBACK: '0' }) });
  for (const r of off) assert.ok(!r.writes.includes('?1;2c'), r.kind);
});

// 真 ConPTY：Windows 且装了带 conpty.dll 的 node-pty 才跑（要用 Electron 当 node：ELECTRON_RUN_AS_NODE=1）。走真实的 pty-host.spawnPty。
let ptyModule = null;
try { ptyModule = require('node-pty'); } catch { /* 没有就跳过 */ }
const bundled = process.platform === 'win32' && !!ptyModule && host.bundledConptyWanted();
test('真 ConPTY：经 pty-host 起的 PowerShell 不再等 3 秒', { skip: !bundled && '需要 Windows + node-pty（自带 conpty.dll）' }, async () => {
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // 让 PowerShell 自己退出（不调 kill：Electron 跑 node 时结束活着的 ConPTY 会把测试进程一起带走）
  const once = () => new Promise(resolve => {
    const t0 = Date.now(); let buf = '', at = -1;
    const p = host.spawnPty(ptyModule, ps, ['-NoLogo', '-NoProfile', '-Command', "Write-Output ('hub' + 'ready')"], { name: 'xterm-256color', cols: 120, rows: 30, cwd: os.tmpdir(), env: process.env, useConpty: true, conptyInheritCursor: false });
    p.onData(d => { buf += d; if (at < 0 && /hubready/.test(buf)) at = Date.now() - t0; });
    p.onExit(() => setTimeout(() => resolve(at), 200));
  });
  const fast = await once();
  process.env.AI_HUB_PTY_DA1_FALLBACK = '0';
  const slow = await once();
  delete process.env.AI_HUB_PTY_DA1_FALLBACK;
  console.log(`# 真 ConPTY：代答 ${fast} ms，不答 ${slow} ms`);
  assert.ok(fast > 0 && fast < 2500, `代答后仍慢：${fast} ms`);
  // ConPTY 的读管道句柄会让进程挂着不退：用例做完直接退出（结果已经报出去）
  setTimeout(() => process.exit(process.exitCode || 0), 500).unref?.();
});
