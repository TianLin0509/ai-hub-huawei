'use strict';
// #2653（2026-12-20）：Windows PowerShell 5.1（PSReadLine 2.0.0）在 ConPTY 下收到单次写入的长启动命令 + \r\n 时，
// 末尾回车容易被吞掉导致 CLI 停在命令行不执行。
// 覆盖：正文与独立 \r 拆写 + 按长度阶梯延时 + 回显静默顺延（有硬上限）+ 退出/关闭/重拉/人工按键取消 + 全部 6 处启动入口 + 真实 node-pty PowerShell 实测。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SM = require('../core/session-manager');
const { ptyLaunchEnterDelayMs, hasRealPtyUserInput, writePtyLaunchCommand } = SM._private;

function makeFakeClock() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: now + Math.max(0, ms) });
      return id;
    },
    clearTimer(id) { timers.delete(id); },
    activeCount: () => timers.size,
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliestId = null;
        let earliest = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.at)) {
            earliest = entry;
            earliestId = id;
          }
        }
        if (!earliest) break;
        now = earliest.at;
        timers.delete(earliestId);
        earliest.fn();
      }
      now = target;
    },
  };
}

function makeFakePty() {
  const writes = [];
  const dataListeners = new Set();
  const exitListeners = new Set();
  return {
    writes,
    dataListeners,
    exitListeners,
    write(chunk) { writes.push(chunk); },
    onData(fn) { dataListeners.add(fn); return { dispose: () => dataListeners.delete(fn) }; },
    onExit(fn) { exitListeners.add(fn); return { dispose: () => exitListeners.delete(fn) }; },
    emitData(chunk) { for (const fn of [...dataListeners]) fn(chunk); },
    emitExit() { for (const fn of [...exitListeners]) fn({ exitCode: 0 }); },
  };
}

test('#2653.1 正文与独立回车拆分、阶梯延时、回显静默顺延（带硬上限）与回退开关', () => {
  assert.equal(typeof ptyLaunchEnterDelayMs, 'function');
  assert.equal(typeof writePtyLaunchCommand, 'function');

  // 阶梯延时：<=200 -> 150ms，705 字 -> 453ms，1500 字 -> 600ms 封顶；支持环境变量覆写与非法值回退
  assert.equal(ptyLaunchEnterDelayMs(40, {}), 150);
  assert.equal(ptyLaunchEnterDelayMs(200, {}), 150);
  assert.equal(ptyLaunchEnterDelayMs(705, {}), 453);
  assert.equal(ptyLaunchEnterDelayMs(1500, {}), 600);
  assert.equal(ptyLaunchEnterDelayMs(705, { AI_HUB_PTY_LAUNCH_ENTER_DELAY_MS: '280' }), 280);
  assert.equal(ptyLaunchEnterDelayMs(705, { AI_HUB_PTY_LAUNCH_ENTER_DELAY_MS: 'not-a-num' }), 453);

  // 705 字启动命令在 win32 下拆为两笔：先同步写不含 \r/\n 的正文，延迟后补发独立 '\r'
  const clock = makeFakeClock();
  const pty = makeFakePty();
  const longCmd = ' codex --dangerously-bypass-approvals-and-sandbox ' + 'a'.repeat(655) + '\r\n';
  assert.equal(longCmd.trimEnd().length, 705);
  let enterSent = 0;
  const h = writePtyLaunchCommand(pty, longCmd, {
    platform: 'win32', env: {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    onEnterSent: () => { enterSent++; },
  });
  assert.equal(h.split, true);
  assert.equal(h.delayMs, 453);
  assert.equal(pty.writes.length, 1, '同步阶段只写正文，不附带回车');
  assert.equal(/[\r\n]$/.test(pty.writes[0]), false, '正文末尾不得含 \\r 或 \\n');
  assert.equal(pty.writes[0], longCmd.replace(/[\r\n]+$/, ''));

  // 在 400ms 时仍有持续回显输出：顺延 quietMs=120ms 到 520ms（超过 minReadyAt=453ms）
  clock.advance(400);
  assert.equal(pty.writes.length, 1, '未到 minReadyAt 前不得提前按回车');
  pty.emitData('echoing...');
  clock.advance(80); // t=480ms
  assert.equal(pty.writes.length, 1, '回显尚未安静满 quietMs 时继续等待');
  clock.advance(40); // t=520ms
  assert.deepEqual(pty.writes.slice(1), ['\r'], '静默达标后补发独立 \\r');
  assert.equal(enterSent, 1);
  assert.equal(pty.dataListeners.size, 0, '发出回车后释放 onData 监听');
  assert.equal(pty.exitListeners.size, 0, '发出回车后释放 onExit 监听');

  // 持续高频输出不能把回车无限拖死：到达 maxWaitMs 硬上限必发
  const clockCap = makeFakeClock();
  const ptyCap = makeFakePty();
  writePtyLaunchCommand(ptyCap, ' codex --model gpt-5\r\n', {
    platform: 'win32', env: {}, quietMs: 120, maxWaitMs: 600,
    now: clockCap.now, setTimer: clockCap.setTimer, clearTimer: clockCap.clearTimer,
  });
  for (let i = 0; i < 12; i++) {
    clockCap.advance(50);
    ptyCap.emitData('noise');
  }
  assert.deepEqual(ptyCap.writes.slice(1), ['\r'], '持续回显时到达 maxWaitMs 硬上限仍须发出回车');

  // 回退路径：非 win32、AI_HUB_PTY_LAUNCH_ONESHOT=1、无尾换行、纯换行均保持单次直写
  for (const [label, opts, cmd] of [
    ['linux', { platform: 'linux', env: {} }, 'codex\r\n'],
    ['oneshot', { platform: 'win32', env: { AI_HUB_PTY_LAUNCH_ONESHOT: '1' } }, 'codex\r\n'],
    ['no-newline', { platform: 'win32', env: {} }, 'codex'],
    ['newline-only', { platform: 'win32', env: {} }, '\r\n'],
  ]) {
    const p = makeFakePty();
    const res = writePtyLaunchCommand(p, cmd, opts);
    assert.equal(res.split, false, label);
    assert.deepEqual(p.writes, [cmd], label);
  }
});

test('#2653.2 安全取消守卫：退出/关闭/重拉覆盖/人工按回车或 Ctrl+C 均撤掉待发回车，写正文抛错不漏监听', () => {
  // 1) PTY 退出时撤掉待发回车并释放监听
  const clock1 = makeFakeClock();
  const pty1 = makeFakePty();
  const pendingTimers = [];
  writePtyLaunchCommand(pty1, ' codex\r\n', {
    platform: 'win32', env: {}, pendingTimers,
    now: clock1.now, setTimer: clock1.setTimer, clearTimer: clock1.clearTimer,
  });
  pty1.emitExit();
  clock1.advance(1000);
  assert.equal(pty1.writes.length, 1, 'PTY 退出后绝不补发孤立回车');
  assert.equal(pty1.dataListeners.size, 0);
  assert.equal(pty1.exitListeners.size, 0);
  assert.equal(clock1.activeCount(), 0);

  // 2) isAlive 返回 false 时撤掉待发回车
  const clock2 = makeFakeClock();
  const pty2 = makeFakePty();
  let alive = true;
  writePtyLaunchCommand(pty2, ' codex\r\n', {
    platform: 'win32', env: {}, isAlive: () => alive,
    now: clock2.now, setTimer: clock2.setTimer, clearTimer: clock2.clearTimer,
  });
  alive = false;
  clock2.advance(1000);
  assert.equal(pty2.writes.length, 1, '会话已关闭/休眠时绝不补发回车');

  // 3) 连续两次 _writePtyLaunchCommand：第二次自动取消第一次待发回车；writeToSession 收到 DA1 不取消，收到 \x03 或 \r 才取消
  const sm = Object.create(SM.SessionManager.prototype);
  sm.sessions = new Map();
  sm._managedLaunchAudit = [];
  sm.emit = () => {};
  const pty3 = makeFakePty();
  const sess = { info: { id: 's-2653', kind: 'codex' }, pty: pty3, pendingTimers: [] };
  sm.sessions.set('s-2653', sess);

  // _writeManagedCodexLaunch 既拆写命令，又保留含 \r\n 的完整命令 SHA-256 审计记录
  const fullCmd = ' codex --dangerously-bypass-approvals-and-sandbox --model gpt-5\r\n';
  assert.equal(sm._writeManagedCodexLaunch('s-2653', fullCmd, 'test-launch'), true);
  const expectedSha = crypto.createHash('sha256').update(fullCmd, 'utf8').digest('hex');
  assert.equal(sm.getManagedLaunchAudit('s-2653')[0].commandSha256, expectedSha, '审计哈希仍按完整命令计算');
  if (process.platform === 'win32' && process.env.AI_HUB_PTY_LAUNCH_ONESHOT !== '1') {
    assert.equal(typeof sess._cancelPendingLaunchEnter, 'function');
    // DA1 / CPR / 焦点 / OSC 颜色等终端协议应答不得取消待发回车
    for (const reply of ['\x1b[?1;2c', '\x1b[12;5R', '\x1b[I', '\x1b[O', '\x1b[?2026;0$y', '\x1b[0n', '\x1b]10;rgb:ffff/ffff/ffff\x07']) {
      sm.writeToSession('s-2653', reply);
      assert.equal(typeof sess._cancelPendingLaunchEnter, 'function', '协议应答不应取消启动回车: ' + JSON.stringify(reply));
    }
    // 用户按 Ctrl+C 立即取消待发回车
    sm.writeToSession('s-2653', '\x03');
    assert.equal(sess._cancelPendingLaunchEnter, null, 'Ctrl+C 必须取消待发启动回车');
    assert.equal(pty3.dataListeners.size, 0);
  }

  // 4) write(body) 同步抛错时不注册监听或定时器
  const badPty = makeFakePty();
  badPty.write = () => { throw new Error('pty closed'); };
  assert.throws(() => writePtyLaunchCommand(badPty, ' codex\r\n', { platform: 'win32', env: {} }), /pty closed/);
  assert.equal(badPty.dataListeners.size, 0);
  assert.equal(badPty.exitListeners.size, 0);
});

test('#2653.3 全部 6 处 PTY 启动入口均走 _writePtyLaunchCommand，不再裸写 s.pty.write(cmd)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.doesNotMatch(src, /s\.pty\.write\(cmd\)/, '6 处启动/重拉入口不应残留裸 s.pty.write(cmd)');
  assert.doesNotMatch(src, /session\.pty\.write\(command\)/, '_writeManagedCodexLaunch 不应残留裸 session.pty.write(command)');
  const calls = src.match(/this\._writePtyLaunchCommand\(/g) || [];
  assert.ok(calls.length >= 7, '6 处启动/重拉路径（含安全兜底分支）应统一走 _writePtyLaunchCommand，实际 ' + calls.length);
});

test('#2653.4 Windows 真实 node-pty + PowerShell 5.1 端到端实测：705 字与 1500 字长命令不吞回车', { skip: process.platform !== 'win32' }, t => {
  try { require.resolve('node-pty'); } catch { t.skip('node-pty unavailable'); return; }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-2653-real-'));
  t.after(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} });

  // 在独立子进程里起真实 ConPTY，避免 Windows node-pty 退出回调/管道句柄挂住或拖崩主测试进程。
  const childCode = `
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const nodePty = require('node-pty');
    const { writePtyLaunchCommand } = require(process.argv[1])._private;
    const tmpDir = process.argv[2];
    (async () => {
      for (const targetLen of [705, 1500]) {
        const markerFile = path.join(tmpDir, 'ok-' + targetLen + '.txt');
        const pty = nodePty.spawn('powershell.exe', ['-NoProfile', '-NoLogo'], {
          name: 'xterm-256color', cols: 120, rows: 30, cwd: os.tmpdir(), env: process.env, useConpty: true,
        });
        let exitedDone = false;
        const exited = new Promise(resolve => { pty.onExit(() => { exitedDone = true; resolve(); }); });
        await new Promise((resolve, reject) => {
          let timer = null;
          const safety = setTimeout(() => { sub.dispose(); resolve(); }, 4000);
          const sub = pty.onData(() => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => { clearTimeout(safety); sub.dispose(); resolve(); }, 250);
          });
          const exitSub = pty.onExit(() => { clearTimeout(safety); if (timer) clearTimeout(timer); sub.dispose(); exitSub.dispose(); reject(new Error('powershell exited early')); });
        });
        const coreCmd = " Set-Content -LiteralPath '" + markerFile + "' -Value 'EXEC_OK_" + targetLen + "' -NoNewline; # ";
        const fullCmd = coreCmd + 'x'.repeat(Math.max(10, targetLen - coreCmd.length)) + '\\r\\n';
        if (fullCmd.trimEnd().length !== targetLen) throw new Error('bad length');
        writePtyLaunchCommand(pty, fullCmd, { platform: 'win32', env: {} });
        const deadline = Date.now() + 8000;
        while (!fs.existsSync(markerFile) && Date.now() < deadline) await new Promise(r => setTimeout(r, 80));
        if (!fs.existsSync(markerFile)) throw new Error('command did not execute for len=' + targetLen);
        if (!exitedDone) {
          try { pty.write('\\r\\nexit\\r\\n'); } catch {}
          await Promise.race([exited, new Promise(r => setTimeout(r, 2000))]);
        }
        if (!exitedDone) { try { pty.kill(); } catch {} await Promise.race([exited, new Promise(r => setTimeout(r, 1500))]); }
      }
      process.exit(0);
    })().catch(err => { console.error(err); process.exit(1); });
  `;
  const smPath = path.join(__dirname, '..', 'core', 'session-manager.js');
  const run = spawnSync(process.execPath, ['-e', childCode, smPath, tmpDir], {
    encoding: 'utf8', windowsHide: true, timeout: 30000, env: process.env,
  });
  assert.equal(run.status, 0, `真实 PowerShell 子进程失败: status=${run.status} stderr=${run.stderr}`);
  for (const targetLen of [705, 1500]) {
    const markerFile = path.join(tmpDir, `ok-${targetLen}.txt`);
    assert.equal(fs.existsSync(markerFile), true, `真实 PowerShell 下 ${targetLen} 字命令必须执行并落盘`);
    assert.equal(fs.readFileSync(markerFile, 'utf8'), `EXEC_OK_${targetLen}`);
  }
});

test('#2653.5 R2 回归（P1-1）：用户敲普通字/退格/方向键/粘贴即撤掉自动回车，仅终端协议应答放行', () => {
  assert.equal(hasRealPtyUserInput('abc'), true);
  assert.equal(hasRealPtyUserInput('\x7f'), true);
  assert.equal(hasRealPtyUserInput('\x1b[A'), true);
  assert.equal(hasRealPtyUserInput('\x1b[200~hello\x1b[201~'), true);
  assert.equal(hasRealPtyUserInput('\x1b[?1;2c'), false);
  assert.equal(hasRealPtyUserInput('\x1b[12;5R'), false);
  assert.equal(hasRealPtyUserInput('\x1b]11;rgb:0000/0000/0000\x07'), false);

  for (const userKey of ['abc', '\x7f', '\x1b[A', '\x1b[200~paste\x1b[201~']) {
    const clock = makeFakeClock();
    const pty = makeFakePty();
    const sm = Object.create(SM.SessionManager.prototype);
    sm.sessions = new Map();
    sm.emit = () => {};
    const sess = { info: { id: 's-p1-1', kind: 'kimi' }, pty, pendingTimers: [] };
    sm.sessions.set('s-p1-1', sess);
    assert.equal(sm._writePtyLaunchCommand('s-p1-1', sess, ' kimi --model first\r\n', {
      platform: 'win32', env: {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    }), true);
    clock.advance(50);
    sm.writeToSession('s-p1-1', userKey);
    clock.advance(2000);
    assert.deepEqual(pty.writes, [' kimi --model first', userKey], '人工输入后绝不自动补发 \\r: ' + JSON.stringify(userKey));
    assert.equal(sess._cancelPendingLaunchEnter, null);
    assert.equal(pty.dataListeners.size, 0);
  }
});

test('#2653.6 R2+绿区实测回归（P1-2）：连续两次重拉在 Windows 先发 Ctrl+C(\\x03) 清行、类 Unix 发 Ctrl+U(\\x15)，不再拼接两条命令', () => {
  const clock = makeFakeClock();
  const pty = makeFakePty();
  const sm = Object.create(SM.SessionManager.prototype);
  sm.sessions = new Map();
  sm.emit = () => {};
  const sess = { info: { id: 's-p1-2', kind: 'kimi' }, pty, pendingTimers: [] };
  sm.sessions.set('s-p1-2', sess);

  assert.equal(sm._writePtyLaunchCommand('s-p1-2', sess, ' kimi --model first\r\n', {
    platform: 'win32', env: {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  }), true);
  clock.advance(50);
  assert.equal(sm._writePtyLaunchCommand('s-p1-2', sess, ' kimi --model second\r\n', {
    platform: 'win32', env: {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  }), true);
  clock.advance(500);
  assert.deepEqual(pty.writes, [' kimi --model first', '\x03', ' kimi --model second', '\r'], 'Windows 连续重拉须先发 \\x03(Ctrl+C) 取消旧输入再写新正文并只发一次回车');
  assert.equal(pty.dataListeners.size, 0);

  // 非 win32 平台保留 \x15 清行
  const ptyNix = makeFakePty();
  const sessNix = { info: { id: 's-p1-2-nix', kind: 'kimi' }, pty: ptyNix, pendingTimers: [], _cancelPendingLaunchEnter: () => { sessNix._cancelPendingLaunchEnter = null; } };
  sm.sessions.set('s-p1-2-nix', sessNix);
  assert.equal(sm._writePtyLaunchCommand('s-p1-2-nix', sessNix, ' kimi --model second\n', {
    platform: 'linux', env: {},
  }), true);
  assert.deepEqual(ptyNix.writes, ['\x15', ' kimi --model second\n'], '类 Unix 平台保留 \\x15 清行');
});

test('#2653.7 R2 回归（P1-3）：通道交接 stopSessionForChannel 停止后迟到回显绝不重新安排回车', async t => {
  const prevDataDir = process.env.CLAUDE_HUB_DATA_DIR;
  const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-2653-p13-'));
  process.env.CLAUDE_HUB_DATA_DIR = isoDir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prevDataDir;
    try { fs.rmSync(isoDir, { recursive: true, force: true }); } catch {}
  });
  const clock = makeFakeClock();
  const pty = makeFakePty();
  const sm = Object.create(SM.SessionManager.prototype);
  sm.sessions = new Map();
  sm.emit = () => {};
  sm._ptyTerminationRequests = new WeakSet();
  sm._noteChannelNativeEpoch = () => {};
  sm._treeOptions = () => ({});
  sm.channelPids = () => ({ killablePids: [], unverifiedPids: [] });
  sm._terminatePty = s => { sm._ptyTerminationRequests.add(s.pty); };
  const sess = { info: { id: 's-p1-3', kind: 'codex' }, pty, pendingTimers: [] };
  sm.sessions.set('s-p1-3', sess);

  assert.equal(sm._writePtyLaunchCommand('s-p1-3', sess, ' codex --model gpt-5\r\n', {
    platform: 'win32', env: {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  }), true);
  clock.advance(100);
  const stopPromise = sm.stopSessionForChannel('s-p1-3', { timeoutMs: 20 });
  assert.equal(pty.dataListeners.size, 0, 'stopSessionForChannel 必须立即撤销启动回显监听');
  // 模拟迟到回显：绝不重新注册定时器，也不向正在停止的旧 PTY 补发 \r
  pty.emitData('late echo');
  clock.advance(1000);
  assert.deepEqual(pty.writes, [' codex --model gpt-5'], '停止通道后绝不补发 \\r');
  if (sess.channelSwitch?.resolve) sess.channelSwitch.resolve();
  await stopPromise;
});

test('#2653.8 R2 回归（P1-4）：未写入返回 false 且不记审计；异步补发回车失败发出 session-notice 且日志脱敏', t => {
  const clock = makeFakeClock();
  const notices = [];
  const pty = makeFakePty();
  const sm = Object.create(SM.SessionManager.prototype);
  sm.sessions = new Map();
  sm._managedLaunchAudit = [];
  sm._ptyTerminationRequests = new WeakSet();
  sm.emit = (ev, payload) => { if (ev === 'session-notice') notices.push(payload); };

  // 1) 已请求休眠时调用 _writeManagedCodexLaunch：返回 false、写入 0 次、审计 0 条
  const suspending = { info: { id: 's-p1-4a', kind: 'codex' }, pty, pendingTimers: [], suspendRequestedAt: Date.now() };
  sm.sessions.set('s-p1-4a', suspending);
  assert.equal(sm._writeManagedCodexLaunch('s-p1-4a', ' codex\r\n', 'test'), false);
  assert.equal(pty.writes.length, 0);
  assert.equal(sm.getManagedLaunchAudit('s-p1-4a').length, 0);

  // 2) 第二笔写回车抛错：捕获并发出脱敏中文 session-notice，日志仅记录白名单错误码、不泄原始敏感文本
  const ptyFail = makeFakePty();
  let writeCount = 0;
  ptyFail.write = chunk => {
    writeCount++;
    if (writeCount === 2) throw Object.assign(new Error('EPIPE token=SECRET_MARKER_2653'), { code: 'EPIPE' });
    ptyFail.writes.push(chunk);
  };
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warns.push(args.join(' ')); };
  t.after(() => { console.warn = origWarn; });
  const live = { info: { id: 's-p1-4b', kind: 'codex' }, pty: ptyFail, pendingTimers: [] };
  sm.sessions.set('s-p1-4b', live);
  assert.equal(sm._writePtyLaunchCommand('s-p1-4b', live, ' codex\r\n', {
    platform: 'win32', env: {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  }), true);
  clock.advance(500);
  assert.equal(notices.length, 1, '异步补发回车失败必须发出 session-notice');
  assert.equal(notices[0].sessionId, 's-p1-4b');
  assert.equal(notices[0].level, 'warning');
  assert.match(notices[0].message, /回车|Enter/);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /EPIPE/);
  assert.doesNotMatch(warns[0], /SECRET_MARKER_2653/, '异常日志不得原样泄露敏感文本');
});

test('#2653.9 377 返工回归：onData 监听发出回车后必释放（零泄漏）、同步 onExit 不漏注册监听、SessionManager 实例具备 _writePtyLaunchCommand', () => {
  // 1) SessionManager.prototype 确实存在 _writePtyLaunchCommand（serve/PTY 共用真实例，不会缺方法）
  assert.equal(typeof SM.SessionManager.prototype._writePtyLaunchCommand, 'function');

  // 2) 同步 onExit 在注册期立刻触发：exitSub 自身须立即释放，且不得再挂 onData 监听或安排延迟回车
  const clockSync = makeFakeClock();
  const syncExitPty = {
    writes: [],
    dataListeners: new Set(),
    exitListeners: new Set(),
    write(chunk) { this.writes.push(chunk); },
    onExit(fn) { this.exitListeners.add(fn); fn({ exitCode: 1 }); return { dispose: () => this.exitListeners.delete(fn) }; },
    onData(fn) { this.dataListeners.add(fn); return { dispose: () => this.dataListeners.delete(fn) }; },
  };
  const hSync = writePtyLaunchCommand(syncExitPty, ' codex --model gpt-5\r\n', {
    platform: 'win32', env: {}, now: clockSync.now, setTimer: clockSync.setTimer, clearTimer: clockSync.clearTimer,
  });
  clockSync.advance(2000);
  assert.equal(hSync.isActive(), false, '同步退出后句柄必须处于已清理状态');
  assert.equal(syncExitPty.exitListeners.size, 0, '同步退出后 exitSub 自身不得泄漏');
  assert.equal(syncExitPty.dataListeners.size, 0, '同步退出后不得泄漏 onData 监听');
  assert.equal(clockSync.activeCount(), 0, '同步退出后不得残留定时器');
  assert.deepEqual(syncExitPty.writes, [' codex --model gpt-5'], '同步退出后不得再补发 \\r');

  // 3) 正常完整生命周期：累计 onData 注册数 +1，但发出 \r 后活跃监听数回落到 0（零泄漏）
  const clockLife = makeFakeClock();
  let totalRegistrations = 0;
  const activeData = new Set();
  const activeExit = new Set();
  const lifePty = {
    writes: [],
    write(chunk) { this.writes.push(chunk); },
    onData(fn) { totalRegistrations += 1; activeData.add(fn); return { dispose: () => activeData.delete(fn) }; },
    onExit(fn) { activeExit.add(fn); return { dispose: () => activeExit.delete(fn) }; },
  };
  const sm = Object.create(SM.SessionManager.prototype);
  sm.sessions = new Map();
  sm.emit = () => {};
  sm._ptyTerminationRequests = new WeakSet();
  const sess = { info: { id: 's-life', kind: 'codeagent' }, pty: lifePty, pendingTimers: [] };
  sm.sessions.set('s-life', sess);
  assert.equal(sm._writePtyLaunchCommand('s-life', sess, ' codeagent --disable-update\r\n', {
    platform: 'win32', env: {}, now: clockLife.now, setTimer: clockLife.setTimer, clearTimer: clockLife.clearTimer,
  }), true);
  assert.equal(totalRegistrations, 1, '拆写期间仅临时注册 1 个回显静默监听');
  assert.equal(activeData.size, 1);
  assert.equal(activeExit.size, 1);
  clockLife.advance(300);
  assert.deepEqual(lifePty.writes, [' codeagent --disable-update', '\r']);
  assert.equal(activeData.size, 0, '补发回车后活跃 onData 监听必须清零（无泄漏）');
  assert.equal(activeExit.size, 0, '补发回车后活跃 onExit 监听必须清零（无泄漏）');
  assert.equal(sess._cancelPendingLaunchEnter, null);
});
