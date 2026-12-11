'use strict';
// 包1 关闭态总验收（复审#5 返工）：助理开着、没活、助理页没开时，跑过 15 秒首轮和 60 秒例行 tick 后
// 只剩每分钟 tick 一个定时器、0 个子进程、0 次 welink-cli、0 个会话；pause() 后当场 0 个定时器。
// 子进程拦截和定时器登记都在 require 助理模块之前装好（模块顶层解构 spawn 也拦得住），不过滤短定时器。全部为合成数据。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const spawned = [];
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  cp[name] = (...args) => { spawned.push([name, String(args[0])]); throw new Error('关闭态不该起子进程：' + name); };
}
// 定时器登记：只记本文件里助理代码建的（测试框架自己的不在这段时间里建）。
const live = new Map();
const real = { setInterval, clearInterval, setTimeout, clearTimeout };
let recording = false;
global.setInterval = (fn, ms, ...rest) => { const h = real.setInterval(fn, ms, ...rest); if (recording) live.set(h, { kind: 'interval', ms, fn, rest, stack: new Error().stack.split('\n').slice(2, 4).join(' | ') }); return h; };
global.clearInterval = h => { live.delete(h); return real.clearInterval(h); };
global.setTimeout = (fn, ms, ...rest) => { const h = real.setTimeout((...a) => { live.delete(h); fn(...a); }, ms, ...rest); if (recording) live.set(h, { kind: 'timeout', ms, fn, rest, stack: new Error().stack.split('\n').slice(2, 4).join(' | ') }); return h; };
global.clearTimeout = h => { live.delete(h); return real.clearTimeout(h); };

const { CompanyAssistant } = require('../core/company-assistant/service');

const NIGHT = Date.parse('2026-11-06T02:00:00+08:00'); // 周五凌晨，取数时段外
const settle = async (n = 60) => { for (let i = 0; i < n; i += 1) await new Promise(r => setImmediate(r)); };
const describe = () => [...live.values()].map(t => `${t.kind}:${t.ms}`).sort();

test('包1 关闭态：start() 跑过 15 秒首轮与 60 秒例行 tick 后只剩每分钟 tick，0 子进程、0 welink-cli、0 会话；pause() 后 0 定时器', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-optin-idle-'));
  const sessions = new Map(), welinkCalls = [];
  let clock = NIGHT;
  const a = new CompanyAssistant({
    dataDir: root, now: () => clock, bus: { latest: () => [], publish: () => true },
    welinkRun: async args => { welinkCalls.push(args); return { code: 0, stdout: '{}', stderr: '' }; },
    createSession: async (kind, opts) => { sessions.set(opts.id, { id: opts.id }); return { id: opts.id, cwd: opts.cwd }; },
    getSession: id => sessions.get(id) || null,
    closeSession: async id => { sessions.delete(id); },
    sendPrompt: async () => ({ ok: true }),
    readFinals: () => [],
    isAgentTurnActive: () => false,
    meetingAsr: { status: () => ({ ready: false }), close() {} },
    powerSaveBlocker: false,
  });
  t.after(async () => { recording = false; a.close(); await settle(); a.welinkGate.flush?.(); fs.rmSync(root, { recursive: true, force: true }); });
  a.cli = () => 'fixture-cli';
  a.settings = (orig => () => ({ ...orig.call(a), archive: false }))(a.settings); // 长期档案的夜间补档另见复审#6 单测

  recording = true;
  a.start();
  await settle();
  const first = [...live.values()].find(x => x.kind === 'timeout' && x.ms === 15000);
  assert.ok(first, '有 15 秒首轮');
  const tick = [...live.values()].find(x => x.kind === 'interval' && x.ms === 60000);
  assert.ok(tick, '有每分钟 tick');
  clock += 15000; live.delete([...live].find(([, v]) => v === first)[0]); first.fn(); await settle();
  clock += 60000; tick.fn(); await settle();
  clock += 60000; tick.fn(); await settle();
  assert.deepEqual(describe(), ['interval:60000'], '只剩每分钟 tick：' + [...live.values()].map(x => `${x.kind}:${x.ms} ${x.stack}`).join('\n'));
  assert.equal(a.collector, null); assert.equal(a.warmSweepTimer, null);
  assert.deepEqual(a.phone.timers, []); assert.ok(!a.meetings.timer);
  assert.deepEqual(spawned, [], '0 个子进程');
  assert.deepEqual(welinkCalls, [], '0 次 welink-cli');
  assert.equal(sessions.size, 0, '0 个预开/留尾会话');

  a.pause(); await settle();
  assert.deepEqual(describe(), [], 'pause() 后当场 0 个定时器：' + [...live.values()].map(x => `${x.kind}:${x.ms} ${x.stack}`).join('\n'));
  assert.deepEqual(spawned, []);
});

test('复审#5 pause()：收答器空闲时当场停，不多留一拍', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-optin-pause-'));
  const a = new CompanyAssistant({ dataDir: root, now: () => NIGHT, noTools: true, bus: { latest: () => [], publish: () => true },
    welinkRun: async () => ({ code: 0, stdout: '{}', stderr: '' }), getSession: () => null, meetingAsr: { status: () => ({ ready: false }), close() {} }, powerSaveBlocker: false });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.started = true;
  a.startCollector();
  assert.ok(a.collector);
  a.pause();
  assert.equal(a.collector, null);
});

test('复审#6 关闭态（开着长期档案、夜里刚重启）：整晚最多为补档核对 1 次登录，其余 0 子进程', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-optin-archive-'));
  const welinkCalls = [];
  let clock = NIGHT;
  const a = new CompanyAssistant({ dataDir: root, now: () => clock, noTools: true, bus: { latest: () => [], publish: () => true },
    welinkRun: async args => { welinkCalls.push(args.join(' ')); return { code: 1, stdout: 'Not logged in', stderr: '' }; },
    getSession: () => null, meetingAsr: { status: () => ({ ready: false }), close() {} }, powerSaveBlocker: false });
  t.after(async () => { a.close(); await settle(); a.welinkGate.flush?.(); fs.rmSync(root, { recursive: true, force: true }); });
  a.cli = () => 'fixture-cli';
  const before = spawned.length;
  let checks = 0; const check = a.auth.check.bind(a.auth); a.auth.check = (...args) => { checks += 1; return check(...args); };
  a.started = true;
  for (let i = 0; i < 10; i++) { await a.tick(); await settle(10); clock += 60000; }
  assert.equal(checks, 1, '整晚只为补档核对 1 次登录');
  assert.ok(welinkCalls.length >= 1 && welinkCalls.every(c => c.startsWith('auth ')), '只有这一次核对里的登录命令：' + welinkCalls.join(','));
  assert.equal(spawned.length, before);
});
