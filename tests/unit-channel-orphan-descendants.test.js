'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { execFile, spawn } = require('node:child_process');
const { descendantsOf, killFromSnapshot, snapshot } = require('../core/channel/process-tree');

test('Windows finds an explicitly owned orphan after its parent exited', { skip: process.platform !== 'win32' }, async () => {
  // Exercise the PowerShell traversal with a fixed CIM response, including PID reuse.
  const birth = Date.UTC(2026, 10, 23, 1, 2, 3);
  const spawnRow = (pid, ppid, at) => `[pscustomobject]@{ProcessId=${pid};ParentProcessId=${ppid};CreationDate=[DateTimeOffset]::FromUnixTimeMilliseconds(${at}).UtcDateTime}`;
  let rows = [spawnRow(82, 81, birth + 50), spawnRow(83, 82, birth + 60), spawnRow(84, 81, birth - 50)];
  const exec = (command, args, options, callback) => {
    const body = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    const fixture = `function Get-CimInstance { ${rows.join(';')} }\n`;
    const script = Buffer.from(fixture + body, 'utf16le').toString('base64');
    execFile(command, [...args.slice(0, -1), script], options, callback);
  };
  const parent = [{ pid: 81, birth }];
  // 根 81 已退出：只认此前快照记录过的 82，再沿存活的 82 找到 83；返回行带 root，可直接交给 killFromSnapshot。
  const known = [...parent, { pid: 82, birth: birth + 50, root: 81 }];
  const options = { killablePids: [81, 82, 83, 84], exec };
  const expected = [{ pid: 82, birth: birth + 50, root: 81 }, { pid: 83, birth: birth + 60, root: 81 }];
  assert.deepEqual(await descendantsOf(known, options), expected);
  assert.deepEqual(await descendantsOf(parent, { ...options, killablePids: [81] }), [], '没有快照记录：不凭父 PID 猜孤儿');
  assert.deepEqual(await descendantsOf(known, { ...options, protectedPids: [82] }), []);
  assert.deepEqual(await descendantsOf(known, { ...options, killablePids: [81] }), expected);
  assert.deepEqual(await descendantsOf(parent, { ...options, killablePids: [82] }), [], '根不在授权名单里：不找');

  // An unrelated process has recycled the former parent's PID.
  rows = [...rows, spawnRow(81, 1, birth + 10)];
  assert.deepEqual(await descendantsOf(known, { ...options, killablePids: [81] }), []);
});

test('a hidden Windows fixture survives its parent and can be found by its captured identity',
  { skip: process.platform !== 'win32', timeout: 45000 }, async t => {
    // A Node parent closes its libuv job on exit and implicitly terminates its own children on Windows.
    const executable = process.execPath.replace(/'/g, "''");
    const body = `
      $ErrorActionPreference = 'Stop'
      $child = Start-Process -WindowStyle Hidden -PassThru -FilePath '${executable}' -ArgumentList @('-e', 'setTimeout(()=>{},30000)')
      [Console]::WriteLine($child.Id)
      Start-Sleep -Seconds 30
    `;
    const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(body, 'utf16le').toString('base64')];
    const parent = spawn('powershell.exe', args, { windowsHide: true });
    const exited = once(parent, 'exit');
    let captured = [], options = { killablePids: [parent.pid] };
    t.after(async () => {
      if (parent.exitCode === null && parent.signalCode === null) parent.kill();
      await killFromSnapshot(captured, options);
    });
    let announced = '';
    for await (const chunk of parent.stdout) {
      announced += chunk.toString();
      if (announced.includes('\n')) break;
    }
    const childPid = Number(announced.trim());
    assert.ok(Number.isSafeInteger(childPid) && childPid > 0, 'hidden fixture reports its own child PID');
    options = { killablePids: [parent.pid, childPid] };
    captured = await snapshot(parent.pid, options);
    const root = captured.find(row => row.pid === parent.pid);
    const child = captured.find(row => row.pid === childPid);
    assert.ok(root && child);

    parent.kill();
    await exited;
    // 新语义：根的子孙按树关系授权，PowerShell 自带的子进程（如 conhost）也会一并找到；这里只核对点名的孩子在内。
    const found = await descendantsOf(captured, options);
    assert.ok(found.some(r => r.pid === child.pid && r.birth === child.birth), JSON.stringify(found));
    assert.ok(!(await descendantsOf(captured, { ...options, protectedPids: [childPid] })).some(r => r.pid === childPid));
    const result = await killFromSnapshot(captured, options);
    assert.ok(result.killed.includes(childPid), JSON.stringify(result));
    assert.ok(!result.killed.includes(parent.pid), '根已退出，不结束复用者');
    captured = [];
  });
