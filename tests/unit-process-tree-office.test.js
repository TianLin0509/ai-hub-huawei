'use strict';
// 都不碰 Office／WPS 及其后代（2026-12-05 r5）。真机用例用无窗口的 PING.EXE 代替 POWERPNT，不碰真实 Office。
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { snapshot } = require('../core/channel/process-tree');
const serve = require('../core/codeagent-serve');
const { treeKillStatements, killTreeSparingOfficeSync } = require('../core/office-safe-kill');

const WIN = process.platform === 'win32';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
async function until(fn, timeoutMs = 8000) { const end = Date.now() + timeoutMs; while (Date.now() < end) { if (await fn()) return true; await sleep(50); } return !!(await fn()); }

test('process-tree 快照：Office（POWERPNT）连同它的子进程剪掉，其余子孙照常授权', async () => {
  const rows = [
    { pid: 81, ppid: 1, birth: 100, name: 'node.exe' },
    { pid: 82, ppid: 81, birth: 110, name: 'POWERPNT.EXE' },
    { pid: 83, ppid: 82, birth: 120, name: 'splwow64.exe' },
    { pid: 84, ppid: 81, birth: 130, name: 'python.exe' },
    { pid: 85, ppid: 84, birth: 140, name: 'WINWORD.EXE' },
    { pid: 86, ppid: 84, birth: 150, name: 'my-excel-tool.exe' },
  ];
  const captured = await snapshot(81, { killablePids: [81], listProcesses: async () => rows });
  assert.deepEqual(captured.map(row => row.pid).sort((a, b) => a - b), [81, 84, 86]);
});

test('process-tree 结束脚本：按名字再核一次，Office 跳过（reason=office）', async () => {
  const { killFromSnapshot } = require('../core/channel/process-tree');
  let script = '';
  await killFromSnapshot([{ pid: 91, birth: 100 }], { killablePids: [91], platform: 'win32', exec: (command, args, opts, done) => {
    script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    done(null, JSON.stringify({ killed: [], skipped: [{ pid: 91, reason: 'office' }], failed: [] }));
  } });
  assert.match(script, /\$p\.ProcessName -match '\^\(\?:POWERPNT\|WINWORD\|/);
  assert.match(script, /reason='office'/);
});

test('serve 后台按 token 收尾：不再 taskkill /T，按树结束但跳过 Office', { skip: !WIN }, () => {
  const spawned = [];
  const token = 'ab'.repeat(32);
  assert.equal(serve.killByTokenInBackground(token, { spawnImpl: (file, args, opts) => { spawned.push({ file, args, opts }); return { unref() {} }; } }), true);
  const script = spawned[0].args.at(-1);
  assert.doesNotMatch(script, /taskkill/i);
  assert.ok(script.includes(`--token ${token}`));
  assert.match(script, /POWERPNT\|WINWORD/);
  assert.match(script, /\$og\.Kill\(\)/);
});

const ROOT = `
const { spawn } = require('child_process');
const ping = spawn('ping', ['-n', '120', '127.0.0.1'], { detached: true, stdio: 'ignore', windowsHide: true });
const node = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
process.stdout.write('ping ' + ping.pid + '\\nnode ' + node.pid + '\\n');
setInterval(() => {}, 1000);`;
function spawnRoot(t) {
  const proc = spawn(process.execPath, ['-e', ROOT], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const pids = {};
  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', c => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = buf.slice(0, i).match(/^(ping|node) (\d+)/); buf = buf.slice(i + 1); if (m) pids[m[1]] = Number(m[2]); } });
  t.after(() => { for (const pid of [proc.pid, pids.ping, pids.node]) { try { if (pid) process.kill(pid); } catch { /* 已结束 */ } } });
  return { pid: proc.pid, pids };
}

test('单行形式（serve 后台收尾用的 -Command）真机可执行：结束根和 node，PING（代替 Office）留下', { skip: !WIN }, async t => {
  const r = spawnRoot(t);
  assert.ok(await until(() => r.pids.ping && r.pids.node));
  const script = treeKillStatements(String(r.pid), ['PING']).join('; ');
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], { windowsHide: true, stdio: 'ignore', timeout: 20000 });
  assert.ok(await until(() => !alive(r.pid) && !alive(r.pids.node)), '根和 node 已结束');
  await sleep(300);
  assert.ok(alive(r.pids.ping), 'PING 仍在');
});

test('有 Office 时逐个结束：快照里的非 Office 后代自底向上结束，根最后；结束后根还活着如实返回 false', () => {
  const rows = [{ pid: 50, ppid: 1, birth: 10, name: 'node.exe' }, { pid: 51, ppid: 50, birth: 20, name: 'claude.exe' }, { pid: 52, ppid: 50, birth: 30, name: 'POWERPNT.EXE' }];
  const killed = [];
  const ok = killTreeSparingOfficeSync(50, { platform: 'win32', snapshot: () => rows, kill: pid => killed.push(pid), alive: () => true, followUp: () => {} });
  assert.deepEqual(killed, [51, 50]);
  assert.equal(ok, false);
});

test('其余按树结束的入口都改走跳过 Office 的逻辑（PTY 超时强杀、ACP、Codex App Server、serve 后台补刀）', () => {
  const fs = require('node:fs'), path = require('node:path');
  const src = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const sm = src('core/session-manager.js');
  const block = sm.slice(sm.indexOf('Recheck the exact generation inside the terminating process'), sm.indexOf('Successful taskkill is still not the native onExit acknowledgement'));
  assert.match(block, /office-safe-kill'\)\.treeKillStatements/);
  assert.doesNotMatch(block, /taskkill\.exe/);
  assert.match(src('main/acp-client.js'), /killTreeSparingOfficeSync\(this\.proc\.pid\)/);
  assert.match(src('main/codex-app-server-client.js'), /killTreeSparingOffice\(proc\.pid\)/);
  assert.match(src('core/company-assistant/ppt-doctor.js'), /killTreeSparingOffice\(child\.pid\)/);
  const serveSrc = src('core/codeagent-serve.js');
  const bg = serveSrc.slice(serveSrc.indexOf('function killInBackground'), serveSrc.indexOf('const pidAlive'));
  assert.doesNotMatch(bg, /taskkill/);
  assert.match(bg, /killTreeSparingOfficeInBackground/);
});
