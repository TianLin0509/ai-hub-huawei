'use strict';

// #2847 回归测试：绿区真机实测 CodeAgent CLI 1.2615.02.05 在 /new、/clear 后不发 SessionEnd，
// payload.process_id 与 session_id 相同（UUID，不是系统 PID），并在下次提问时并发乱序发送
// SessionStart(source='startup') 与 UserPromptSubmit。
// Hub 通过 hook 回调进程（X-Hub-Hook-Pid）沿父进程链反查触发它的真实 CLI 进程号并核验其是否为本 PTY 顶层 CLI。
//
// 覆盖：
//   1) 三套 hook 脚本（.js / .ps1 / .py）均发送 X-Hub-Hook-Pid，且 hook-payload 载荷体零漂移；
//   2) evaluateHookLineage：顶层 CodeAgent（直启 / .bat / 2616 launcher / .ps1 / .py）判 top-level 并还原 cliPid；
//      嵌套 codeagent -p、嵌套交互式 !codeagent、PTY 直起伪造脚本（no-cli-owner）、外部终端、已退出、PID 复用、CIM 不可用全覆盖；
//   3) 已知 PID 下：所有来源（含 clear/resume/new）统一校验 PID、同 id 钩子不可覆写已锁定 PID、缺失 PID 拒收；
//   4) 未锁 PID 下：verified-top-level 放行、nested/gone/outside-pty/no-cli-owner 即使敲过 /new 也拒收、缺失 X-Hub-Hook-Pid 拒收、
//      仅携带有效 hookPid 且机器枚举不可用（unavailable）时走硬化版键盘兜底（/ 菜单方向键、/ne+Tab、OSC 分片、>10m、粘贴/Esc 过滤）；
//   5) 截断分支（codeagentPrefixFork）改绑后同步 newSessionId 并可恢复，且仍拒收父身份；
//   6) 改绑遭拒不污染原状态、跨 PTY/原地重拉隔离、Claude Code 契约不变、/new 分割线投影与 main.js/session-manager.js 接线。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const { createClaudeIdentitySwitch } = require('../core/claude-identity-switch');
const {
  evaluateTopLevelProcess,
  evaluateHookLineage,
  verifyHookCodeAgentLineage,
} = require('../core/codeagent-process-lineage');
const { observeIdentitySwitches, projectCommandRecords } = require('../core/codeagent-command-records');
const { recoverCodeAgentFork, identityRejection } = require('../core/codeagent-fork-identity');

const SOURCE = '00000000-0000-4000-8000-000000000000';
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const S3 = '33333333-3333-4333-8333-333333333333';
const NESTED = '99999999-9999-4999-8999-999999999999';

test('all three hook relay scripts send X-Hub-Hook-Pid header without altering hook JSON body schema', () => {
  const jsSrc = fs.readFileSync(require.resolve('../scripts/session-hub-hook.js'), 'utf8');
  const ps1Src = fs.readFileSync(require.resolve('../scripts/session-hub-hook.ps1'), 'utf8');
  const pySrc = fs.readFileSync(require.resolve('../scripts/session-hub-hook.py'), 'utf8');
  assert.match(jsSrc, /'X-Hub-Hook-Pid':\s*String\(process\.pid\)/);
  assert.match(ps1Src, /Headers\.Add\('X-Hub-Hook-Pid',\s*\[string\]\$PID\)/);
  assert.match(pySrc, /'X-Hub-Hook-Pid':\s*str\(os\.getpid\(\)\)/);
});

test('evaluateHookLineage resolves top-level CodeAgent CLI owner across wrappers and blocks nested/forged/external hooks', async () => {
  // 1) 1.2615 公司版 .bat + Electron hook（powershell PTY → cmd → codeagent-node → powershell → cmd → electron）
  const winTop = evaluateHookLineage([
    { pid: 100, ppid: 10, name: 'powershell.exe', cmd: 'powershell.exe', birth: 1000 },
    { pid: 150, ppid: 100, name: 'cmd.exe', cmd: 'cmd.exe /c codeagent.bat --resume S1', birth: 1500 },
    { pid: 200, ppid: 150, name: 'codeagent-node.exe', cmd: 'codeagent-node.exe cli.js --resume S1', birth: 2000 },
    { pid: 250, ppid: 200, name: 'powershell.exe', cmd: 'powershell.exe -Command "& hook.cmd"', birth: 2500 },
    { pid: 260, ppid: 250, name: 'cmd.exe', cmd: 'cmd.exe /c session-hub-hook.cmd session-start', birth: 2600 },
    { pid: 270, ppid: 260, name: 'electron.exe', cmd: 'electron.exe session-hub-hook.js session-start', birth: 2700 },
  ], { ptyPid: 100, hookPid: 270, platform: 'win32' });
  assert.equal(winTop.status, 'top-level');
  assert.equal(winTop.cliPid, 200);
  assert.equal(winTop.cliName, 'codeagent-node.exe');

  // 2) 2616+ launcher + Git Bash hook
  const win2616 = evaluateHookLineage([
    { pid: 100, ppid: 10, name: 'powershell.exe', cmd: 'powershell.exe', birth: 1000 },
    { pid: 150, ppid: 100, name: 'cmd.exe', cmd: 'cmd.exe /c codeagentcli.bat', birth: 1500 },
    { pid: 175, ppid: 150, name: 'codeagent-launcher.exe', cmd: 'codeagent-launcher.exe', birth: 1700 },
    { pid: 200, ppid: 175, name: 'codeagent-node.exe', cmd: 'codeagent-node.exe cli.js', birth: 2000 },
    { pid: 250, ppid: 200, name: 'bash.exe', cmd: 'bash -c session-hub-hook.cmd', birth: 2500 },
    { pid: 260, ppid: 250, name: 'cmd.exe', cmd: 'cmd.exe /c session-hub-hook.cmd', birth: 2600 },
    { pid: 270, ppid: 260, name: 'electron.exe', cmd: 'electron.exe session-hub-hook.js', birth: 2700 },
  ], { ptyPid: 100, hookPid: 270, platform: 'win32' });
  assert.equal(win2616.status, 'top-level');
  assert.equal(win2616.cliPid, 200);

  // 2b) 绿区 1.2615.02.05 实测：codeagentcli.exe 单层自包装（supervisor -> worker -> powershell -> hook）判 top-level；
  //     嵌套双层（经过 tool shell 或多于一层 codeagentcli.exe）以及父进程带 -p 仍判 nested
  const winSelfWrap = evaluateHookLineage([
    { pid: 100, ppid: 10, name: 'powershell.exe', cmd: 'powershell.exe', birth: 1000 },
    { pid: 150, ppid: 100, name: 'cmd.exe', cmd: 'cmd.exe /d /s /c codeagent --disable-update', birth: 1500 },
    { pid: 180, ppid: 150, name: 'codeagentcli.exe', cmd: 'codeagentcli.exe --disable-update', birth: 1800 },
    { pid: 200, ppid: 180, name: 'codeagentcli.exe', cmd: 'codeagentcli.exe --disable-update', birth: 2000 },
    { pid: 250, ppid: 200, name: 'powershell.exe', cmd: 'powershell.exe -Command "& hook"', birth: 2500 },
    { pid: 270, ppid: 250, name: 'node.exe', cmd: 'node.exe session-hub-hook.js', birth: 2700 },
  ], { ptyPid: 100, hookPid: 270, platform: 'win32' });
  assert.equal(winSelfWrap.status, 'top-level');
  assert.equal(winSelfWrap.cliPid, 200);
  assert.deepEqual(winSelfWrap.wrappers, ['codeagentcli.exe', 'cmd.exe']);

  const winSelfWrapNested = evaluateHookLineage([
    { pid: 100, ppid: 10, name: 'powershell.exe', cmd: 'powershell.exe', birth: 1000 },
    { pid: 180, ppid: 100, name: 'codeagentcli.exe', cmd: 'codeagentcli.exe', birth: 1800 },
    { pid: 200, ppid: 180, name: 'codeagentcli.exe', cmd: 'codeagentcli.exe', birth: 2000 },
    { pid: 300, ppid: 200, name: 'cmd.exe', cmd: 'cmd.exe /c codeagentcli.exe', birth: 3000 },
    { pid: 380, ppid: 300, name: 'codeagentcli.exe', cmd: 'codeagentcli.exe', birth: 3800 },
    { pid: 400, ppid: 380, name: 'codeagentcli.exe', cmd: 'codeagentcli.exe', birth: 4000 },
    { pid: 450, ppid: 400, name: 'powershell.exe', cmd: 'powershell.exe -Command "& hook"', birth: 4500 },
    { pid: 470, ppid: 450, name: 'node.exe', cmd: 'node.exe session-hub-hook.js', birth: 4700 },
  ], { ptyPid: 100, hookPid: 470, platform: 'win32' });
  assert.equal(winSelfWrapNested.status, 'nested');
  assert.equal(winSelfWrapNested.cliPid, 400);

  const winSelfWrapPrintParent = evaluateHookLineage([
    { pid: 100, ppid: 10, name: 'powershell.exe', cmd: 'powershell.exe', birth: 1000 },
    { pid: 180, ppid: 100, name: 'codeagentcli.exe', cmd: 'codeagentcli.exe -p hi', birth: 1800 },
    { pid: 200, ppid: 180, name: 'codeagentcli.exe', cmd: 'codeagentcli.exe --worker', birth: 2000 },
    { pid: 250, ppid: 200, name: 'powershell.exe', cmd: 'powershell.exe -Command "& hook"', birth: 2500 },
    { pid: 270, ppid: 250, name: 'node.exe', cmd: 'node.exe session-hub-hook.js', birth: 2700 },
  ], { ptyPid: 100, hookPid: 270, platform: 'win32' });
  assert.equal(winSelfWrapPrintParent.status, 'nested');
  assert.equal(winSelfWrapPrintParent.cliPid, 200);

  // 3) PowerShell (.ps1) 与 Python (.py) 回调脚本同样还原顶层 CLI
  const winPs1 = evaluateHookLineage([
    { pid: 100, ppid: 10, name: 'powershell.exe', cmd: 'powershell.exe', birth: 1000 },
    { pid: 200, ppid: 100, name: 'codeagent.exe', cmd: 'codeagent --disable-update', birth: 2000 },
    { pid: 250, ppid: 200, name: 'powershell.exe', cmd: 'powershell.exe -Command ...', birth: 2500 },
    { pid: 270, ppid: 250, name: 'powershell.exe', cmd: 'powershell.exe -File session-hub-hook.ps1', birth: 2700 },
  ], { ptyPid: 100, hookPid: 270, platform: 'win32' });
  assert.equal(winPs1.status, 'top-level');
  assert.equal(winPs1.cliPid, 200);

  const winPy = evaluateHookLineage([
    { pid: 100, ppid: 10, name: 'powershell.exe', cmd: 'powershell.exe', birth: 1000 },
    { pid: 200, ppid: 100, name: 'codeagent.exe', cmd: 'codeagent', birth: 2000 },
    { pid: 250, ppid: 200, name: 'bash.exe', cmd: 'bash -c python session-hub-hook.py', birth: 2500 },
    { pid: 270, ppid: 250, name: 'python.exe', cmd: 'python session-hub-hook.py', birth: 2700 },
  ], { ptyPid: 100, hookPid: 270, platform: 'win32' });
  assert.equal(winPy.status, 'top-level');
  assert.equal(winPy.cliPid, 200);

  // 4) 嵌套 codeagent -p 触发的 hook → nested（print-flag）
  const nestedPrint = evaluateHookLineage([
    { pid: 100, ppid: 10, name: 'powershell.exe', cmd: 'powershell.exe', birth: 1000 },
    { pid: 200, ppid: 100, name: 'codeagent-node.exe', cmd: 'codeagent-node.exe cli.js --resume S1', birth: 2000 },
    { pid: 300, ppid: 200, name: 'powershell.exe', cmd: 'powershell.exe -c codeagent -p hi', birth: 3000 },
    { pid: 400, ppid: 300, name: 'codeagent-node.exe', cmd: 'codeagent-node.exe cli.js -p hi', birth: 4000 },
    { pid: 450, ppid: 400, name: 'powershell.exe', cmd: 'powershell.exe -c hook', birth: 4500 },
    { pid: 470, ppid: 450, name: 'electron.exe', cmd: 'electron.exe session-hub-hook.js', birth: 4700 },
  ], { ptyPid: 100, hookPid: 470, platform: 'win32' });
  assert.equal(nestedPrint.status, 'nested');
  assert.equal(nestedPrint.cliPid, 400);

  // 5) 嵌套交互式 !codeagent（无 -p）触发的 hook → nested（中间夹有顶层 CLI 与子壳）
  const nestedInteractive = evaluateHookLineage([
    { pid: 100, ppid: 10, name: 'powershell.exe', cmd: 'powershell.exe', birth: 1000 },
    { pid: 150, ppid: 100, name: 'cmd.exe', cmd: 'cmd.exe /c codeagent.bat', birth: 1500 },
    { pid: 200, ppid: 150, name: 'codeagent-node.exe', cmd: 'codeagent-node.exe cli.js', birth: 2000 },
    { pid: 300, ppid: 200, name: 'powershell.exe', cmd: 'powershell.exe -c codeagent', birth: 3000 },
    { pid: 350, ppid: 300, name: 'cmd.exe', cmd: 'cmd.exe /c codeagent.bat', birth: 3500 },
    { pid: 400, ppid: 350, name: 'codeagent-node.exe', cmd: 'codeagent-node.exe cli.js', birth: 4000 },
    { pid: 450, ppid: 400, name: 'powershell.exe', cmd: 'powershell.exe -c hook', birth: 4500 },
    { pid: 470, ppid: 450, name: 'electron.exe', cmd: 'electron.exe session-hub-hook.js', birth: 4700 },
  ], { ptyPid: 100, hookPid: 470, platform: 'win32' });
  assert.equal(nestedInteractive.status, 'nested');
  assert.equal(nestedInteractive.cliPid, 400);

  // 6) 在 PTY 壳里直接伪造请求（无中间 CLI 宿主）→ no-cli-owner
  const directForge = evaluateHookLineage([
    { pid: 100, ppid: 10, name: 'powershell.exe', cmd: 'powershell.exe', birth: 1000 },
    { pid: 150, ppid: 100, name: 'cmd.exe', cmd: 'cmd.exe /c node forge.js', birth: 1500 },
    { pid: 270, ppid: 150, name: 'node.exe', cmd: 'node forge.js', birth: 2000 },
  ], { ptyPid: 100, hookPid: 270, platform: 'win32' });
  assert.equal(directForge.status, 'no-cli-owner');
  assert.equal(directForge.cliPid, null);

  // 7) 外部终端 / hook 已退出 / PID 复用 / 系统枚举不可用
  assert.equal(evaluateHookLineage([
    { pid: 100, ppid: 10, name: 'powershell.exe', cmd: 'powershell.exe', birth: 1000 },
    { pid: 800, ppid: 1, name: 'codeagent.exe', cmd: 'codeagent', birth: 2000 },
    { pid: 850, ppid: 800, name: 'powershell.exe', cmd: 'powershell.exe', birth: 2500 },
    { pid: 870, ppid: 850, name: 'electron.exe', cmd: 'electron.exe', birth: 2700 },
  ], { ptyPid: 100, hookPid: 870, platform: 'win32' }).status, 'outside-pty');

  assert.equal(evaluateHookLineage([
    { pid: 100, ppid: 10, name: 'powershell.exe', cmd: 'powershell.exe', birth: 1000 },
  ], { ptyPid: 100, hookPid: 999, platform: 'win32' }).status, 'gone');

  assert.equal(evaluateTopLevelProcess([
    { pid: 100, ppid: 10, name: 'powershell.exe', cmd: 'powershell.exe', birth: 5000 },
    { pid: 200, ppid: 100, name: 'codeagent.exe', cmd: 'codeagent', birth: 2000 },
  ], { ptyPid: 100, targetPid: 200, platform: 'win32' }).status, 'outside-pty');

  assert.equal((await verifyHookCodeAgentLineage(100, 270, { platform: 'win32', listRows: async () => [] })).status, 'unavailable');
  assert.equal((await verifyHookCodeAgentLineage(100, 270, { platform: 'win32', listRows: async () => { throw new Error('cim-fail'); } })).status, 'unavailable');
});

test('live OS process lineage check resolves hook owner CLI and rejects nested CLI', async () => {
  // 真进程验证：current(模拟 PTY) -> cli(node) -> hook(node) 判 top-level 且 cliPid===cli.pid；
  // current -> cli(node) -> nested(node) -> hook(node) 判 nested。
  const cli = spawn(process.execPath, ['-e', [
    "const { spawn } = require('node:child_process');",
    "const h = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 15000)'], { windowsHide: true });",
    "const n = spawn(process.execPath, ['-e', \"const s=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{windowsHide:true});console.log(s.pid);setTimeout(()=>{try{s.kill()}catch{}},15000);\"], { windowsHide: true });",
    "n.stdout.once('data', d => { console.log(JSON.stringify({ cliPid: process.pid, topHookPid: h.pid, nestedHookPid: Number(String(d).trim()) })); });",
    "setTimeout(() => { try{h.kill()}catch{} try{n.kill()}catch{} }, 15000);",
  ].join('')], { windowsHide: true });
  try {
    const info = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout spawning test tree')), 8000);
      let buf = '';
      cli.stdout.on('data', d => {
        buf += String(d);
        const line = buf.split(/\r?\n/).find(l => l.trim().startsWith('{'));
        if (line) { clearTimeout(t); resolve(JSON.parse(line)); }
      });
      cli.on('error', e => { clearTimeout(t); reject(e); });
    });
    const topRes = await verifyHookCodeAgentLineage(process.pid, info.topHookPid);
    assert.equal(topRes.status, 'top-level', JSON.stringify(topRes));
    assert.equal(topRes.cliPid, info.cliPid);

    const nestedRes = await verifyHookCodeAgentLineage(process.pid, info.nestedHookPid);
    assert.equal(nestedRes.status, 'nested', JSON.stringify(nestedRes));
  } finally {
    try { cli.kill(); } catch {}
  }
});

test('same-process startup/prompt rebinds after /new; known PID blocks all foreign/missing-PID sources and cannot be overwritten', () => {
  const sw = createClaudeIdentitySwitch();
  const pty1 = { id: 'pty-1' };

  assert.equal(sw.noteProcess('hub-1', S1, 4200, pty1), true);
  assert.equal(sw.hasProcess('hub-1', S1, pty1), true);

  // 同 id 的普通钩子不能覆写已锁定的顶层进程号 4200
  assert.equal(sw.noteProcess('hub-1', S1, 9999, pty1), false);
  assert.equal(sw.observe('hub-1', {
    event: 'session-start', boundId: S1, incomingId: S1, source: 'startup', endOptional: true, processId: 9999, processToken: pty1,
  }).action, 'same');

  // 已知 PID 时，不同 PID 或缺失 PID 的任何来源一律拒收
  for (const [event, source] of [
    ['session-start', 'startup'],
    ['prompt', 'startup'],
    ['session-start', 'clear'],
    ['session-start', 'resume'],
    ['session-start', 'new'],
  ]) {
    for (const pid of [9999, null, undefined]) {
      const v = sw.observe('hub-1', {
        event, boundId: S1, incomingId: NESTED, source, endOptional: true, processId: pid, processToken: pty1,
      });
      assert.equal(v.action, 'ignore', `${event}/${source} pid=${pid} must be ignored`);
      assert.equal(v.why, 'foreign-process');
    }
  }

  // 同进程 4200 执行 /new 后发首句（SessionStart source='startup'）→ 允许改绑
  const rebind = sw.observe('hub-1', {
    event: 'session-start', boundId: S1, incomingId: S2, source: 'startup', endOptional: true,
    processId: 4200, processToken: pty1, topLevelCheck: 'top-level', hasProcessEvidence: true,
  });
  assert.equal(rebind.action, 'rebind');
  assert.equal(rebind.via, 'same-process');
  sw.commitRebind('hub-1', S2, 4200, pty1);

  // UserPromptSubmit 抢先于 SessionStart 到达（绿区实测 1ms 乱序竞态）→ 同样允许改绑
  const race = sw.observe('hub-1', {
    event: 'prompt', boundId: S2, incomingId: S3, source: 'startup', endOptional: true,
    processId: 4200, processToken: pty1, topLevelCheck: 'top-level', hasProcessEvidence: true,
  });
  assert.equal(race.action, 'rebind');
  assert.equal(race.via, 'same-process');
  sw.commitRebind('hub-1', S3, 4200, pty1);

  // compact 不换身份
  assert.equal(sw.observe('hub-1', {
    event: 'session-start', boundId: S3, incomingId: NESTED, source: 'compact', endOptional: true, processId: 4200, processToken: pty1,
  }).action, 'ignore');
});

test('unlocked session: verified top-level rebinds without keyboard; nested/missing-hook-pid blocked even after /new', () => {
  const sw = createClaudeIdentitySwitch();
  const pty1 = { id: 'pty-resumed' };

  // 1) 刚恢复未聊过，从 / 菜单选 /new、等很久 → 进程树 top-level 直接放行并锁定 cliPid
  const vTop = sw.observe('hub-r1', {
    event: 'session-start', boundId: S1, incomingId: S2, source: 'startup',
    endOptional: true, processId: 5100, processToken: pty1, topLevelCheck: 'top-level', hasProcessEvidence: true,
  });
  assert.equal(vTop.action, 'rebind');
  assert.equal(vTop.via, 'verified-top-level');

  // 2) 即使键盘刚敲了 /new，nested / gone / outside-pty / no-cli-owner 一律拒收且不消耗 resets
  const sw2 = createClaudeIdentitySwitch();
  assert.equal(sw2.noteInput('hub-r2', '/new\r', { boundId: S1, processToken: pty1 }), true);
  for (const status of ['nested', 'gone', 'outside-pty', 'no-cli-owner']) {
    const vBlocked = sw2.observe('hub-r2', {
      event: 'session-start', boundId: S1, incomingId: NESTED, source: 'startup',
      endOptional: true, processId: 9999, processToken: pty1, topLevelCheck: status, hasProcessEvidence: true,
    });
    assert.equal(vBlocked.action, 'ignore', `topLevelCheck=${status} must block`);
    assert.equal(vBlocked.why, 'foreign-process');
  }

  // 3) 缺失 X-Hub-Hook-Pid（无 incomingPid 且 hasProcessEvidence=false）绝不走键盘兜底
  for (const event of ['session-start', 'prompt']) {
    for (const check of [null, 'unavailable']) {
      const vMissing = sw2.observe('hub-r2', {
        event, boundId: S1, incomingId: NESTED, source: 'startup',
        endOptional: true, processId: null, processToken: pty1, topLevelCheck: check, hasProcessEvidence: false,
      });
      assert.equal(vMissing.action, 'ignore', `missing hookPid (${event}, check=${check}) must be ignored`);
      assert.equal(vMissing.why, 'missing-process-id');
    }
  }
});

test('keyboard fallback (only when hookPid present and OS check unavailable) handles slash menu, OSC, >10m wait, paste & Escape', () => {
  let clock = 1_000_000;
  const sw = createClaudeIdentitySwitch({ now: () => clock });
  const pty1 = { id: 'pty-fb' };

  // 多行粘贴正文含 /new → 不误触发
  assert.equal(sw.noteInput('hub-fb', '\x1b[200~hello\n/new\nworld\x1b[201~', { boundId: S1, processToken: pty1 }), false);
  assert.equal(sw.observe('hub-fb', {
    event: 'session-start', boundId: S1, incomingId: S2, source: 'startup',
    endOptional: true, processId: null, processToken: pty1, topLevelCheck: 'unavailable', hasProcessEvidence: true,
  }).action, 'ignore');

  // 敲 / 后按 Esc 取消、敲 /model 回车 → 不误触发
  sw.noteInput('hub-fb', '/', { boundId: S1, processToken: pty1 });
  sw.noteInput('hub-fb', '\x1b', { boundId: S1, processToken: pty1 });
  assert.equal(sw.noteInput('hub-fb', '\r', { boundId: S1, processToken: pty1 }), false);
  assert.equal(sw.noteInput('hub-fb', '/model\r', { boundId: S1, processToken: pty1 }), false);

  // 敲 / 后用方向键选菜单回车 + 等 30 分钟 → 仍可改绑（注意此时 cliPid=null 但 hasProcessEvidence=true）
  sw.noteInput('hub-fb', '/', { boundId: S1, processToken: pty1 });
  sw.noteInput('hub-fb', '\x1b[B\x1b[B\x1bOB', { boundId: S1, processToken: pty1 });
  assert.equal(sw.noteInput('hub-fb', '\r', { boundId: S1, processToken: pty1 }), true);
  clock += 30 * 60_000;
  const vMenu = sw.observe('hub-fb', {
    event: 'session-start', boundId: S1, incomingId: S2, source: 'startup',
    endOptional: true, processId: null, processToken: pty1, topLevelCheck: 'unavailable', hasProcessEvidence: true,
  });
  assert.equal(vMenu.action, 'rebind');
  assert.equal(vMenu.via, 'armed-reset');

  // 跨分片 OSC 颜色回复后敲 /new → 不留残留 \
  const swOsc = createClaudeIdentitySwitch({ now: () => clock });
  swOsc.noteInput('hub-osc', '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b', { boundId: S1, processToken: pty1 });
  swOsc.noteInput('hub-osc', '\\/new\r', { boundId: S1, processToken: pty1 });
  assert.equal(swOsc.observe('hub-osc', {
    event: 'session-start', boundId: S1, incomingId: S2, source: 'startup',
    endOptional: true, processId: null, processToken: pty1, topLevelCheck: 'unavailable', hasProcessEvidence: true,
  }).action, 'rebind');

  // /ne + Tab + Enter
  const swTab = createClaudeIdentitySwitch({ now: () => clock });
  swTab.noteInput('hub-tab', '/ne\t\r', { boundId: S1, processToken: pty1 });
  assert.equal(swTab.observe('hub-tab', {
    event: 'session-start', boundId: S1, incomingId: S2, source: 'startup',
    endOptional: true, processId: null, processToken: pty1, topLevelCheck: 'unavailable', hasProcessEvidence: true,
  }).action, 'rebind');
});

test('prefix-fork session rebinding after /new updates codeagentPrefixFork.newSessionId and recovers cleanly while still rejecting parent source', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-2847-prefix-'));
  try {
    const configDir = path.join(tmp, 'cac');
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const bucket = path.join(configDir, 'projects', path.resolve(ws).replace(/[^A-Za-z0-9]/g, '-'));
    fs.mkdirSync(bucket, { recursive: true });
    const newTranscript = path.join(bucket, `${S2}.jsonl`);
    fs.writeFileSync(newTranscript, JSON.stringify({
      type: 'user', sessionId: S2, cwd: ws, message: { role: 'user', content: 'after /new' }, timestamp: new Date().toISOString(),
    }) + '\n', 'utf8');

    const mainSrc = fs.readFileSync(require.resolve('../main.js'), 'utf8');
    assert.match(mainSrc, /rebindPrefixFork:\s*true/);
    assert.match(mainSrc, /fields\.rebindPrefixFork === true && isCodeAgentKind\(current\.kind\)/);
    assert.match(mainSrc, /newSessionId:\s*fields\.ccSessionId/);

    const metaAfterRebind = {
      id: 'hub-prefix-1',
      kind: 'codeagent',
      cwd: ws,
      ccSessionId: S2,
      transcriptPath: newTranscript,
      codeagentForkSourceSessionId: SOURCE,
      codeagentPrefixFork: {
        version: 1,
        sourceSessionId: 'hub-parent',
        sourceNativeSessionId: SOURCE,
        cutUserUuid: 'msg-cut-1',
        initialSessionId: S1,
        newSessionId: S2,
        configDir,
      },
    };

    assert.throws(() => recoverCodeAgentFork({
      ...metaAfterRebind,
      codeagentPrefixFork: { ...metaAfterRebind.codeagentPrefixFork, newSessionId: S1 },
    }, { dataDir: tmp }), err => err.code === 'CODEAGENT_FORK_IDENTITY_UNRESOLVED' && err.reason === 'prefix-identity-mismatch');

    const recovered = recoverCodeAgentFork(metaAfterRebind, { dataDir: tmp });
    assert.equal(recovered.meta.ccSessionId, S2);
    assert.equal(path.resolve(recovered.meta.transcriptPath), path.resolve(newTranscript));
    assert.equal(recovered.sourceId, SOURCE);

    assert.equal(identityRejection({ ccSessionId: SOURCE, transcriptPath: path.join(bucket, `${SOURCE}.jsonl`) }, SOURCE), 'fork-source-identity');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rejected rebind does not corrupt state; PTY/relaunch isolation; Claude Code contract untouched', () => {
  const sw = createClaudeIdentitySwitch();
  const pty1 = { id: 'pty-1' };
  const pty2 = { id: 'pty-2' };

  sw.noteProcess('hub-3', S1, 6100, pty1);
  assert.equal(sw.observe('hub-3', {
    event: 'session-start', boundId: S1, incomingId: S2, source: 'startup', endOptional: true, processId: 6100, processToken: pty1,
  }).action, 'rebind');
  assert.equal(sw.observe('hub-3', {
    event: 'session-start', boundId: S1, incomingId: S3, source: 'startup', endOptional: true, processId: 6100, processToken: pty1,
  }).action, 'rebind');
  assert.equal(sw.observe('hub-3', {
    event: 'session-start', boundId: S1, incomingId: S3, source: 'startup', endOptional: true, processId: 6100, processToken: pty2,
  }).action, 'ignore');

  sw.forget('hub-3');
  assert.equal(sw.hasProcess('hub-3', S1, pty1), false);
  assert.equal(sw.observe('hub-3', {
    event: 'session-start', boundId: S1, incomingId: S2, source: 'startup', endOptional: true, processId: 6100, processToken: pty1,
  }).action, 'ignore');

  // Claude Code（endOptional=false）契约完全不变：必须先有 SessionEnd，且只认 clear/resume（不认 new）
  const swClaude = createClaudeIdentitySwitch();
  swClaude.noteProcess('hub-cc', S1, 7000, pty1);
  assert.equal(swClaude.observe('hub-cc', {
    event: 'session-start', boundId: S1, incomingId: S2, source: 'startup', endOptional: false, processId: 7000, processToken: pty1,
  }).action, 'ignore');
  assert.equal(swClaude.observe('hub-cc', {
    event: 'session-end', boundId: S1, incomingId: S1, reason: 'clear', endOptional: false,
  }).action, 'record-end');
  assert.equal(swClaude.observe('hub-cc', {
    event: 'session-start', boundId: S1, incomingId: S2, source: 'new', endOptional: false,
  }).action, 'ignore');
  assert.equal(swClaude.observe('hub-cc', {
    event: 'session-start', boundId: S1, incomingId: S2, source: 'clear', endOptional: false,
  }).action, 'rebind');
});

test('codeagent-command-records projects /new divider on codeagentReset identity switch', () => {
  const manager = new EventEmitter();
  observeIdentitySwitches(manager);
  const ts = 1_700_000_000_000;
  manager.emit('claude-identity-switched', { sessionId: 'hub-5', to: S2, source: 'startup', codeagentReset: true, at: ts + 500 });
  const projected = projectCommandRecords([{
    id: 'cmd-1', role: 'user', source: 'hub-command', text: '/new', ts, commandResult: { ok: true },
  }], { manager, sessionId: 'hub-5', transcriptPath: `C:\\x\\${S2}.jsonl` });
  assert.equal(projected.length, 1);
  assert.equal(projected[0].role, 'divider');
  assert.equal(projected[0].command, 'new');
});

test('main.js and session-manager.js wire X-Hub-Hook-Pid lineage, relaunch token, prefix-fork rebind, and forget hooks', () => {
  const mainSrc = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  const smSrc = fs.readFileSync(require.resolve('../core/session-manager.js'), 'utf8');
  assert.match(mainSrc, /x-hub-hook-pid/);
  assert.match(mainSrc, /verifyHookCodeAgentLineage/);
  assert.match(mainSrc, /session-cli-relaunched/);
  assert.match(mainSrc, /claudeIdentitySwitch\.noteInput/);
  assert.match(mainSrc, /claudeIdentitySwitch\.commitRebind/);
  assert.match(mainSrc, /claudeIdentitySwitch\.forget/);
  assert.match(smSrc, /getSessionPtyPid/);
  assert.match(smSrc, /cliGenerationToken/);
  assert.match(smSrc, /session-cli-relaunched/);
});
