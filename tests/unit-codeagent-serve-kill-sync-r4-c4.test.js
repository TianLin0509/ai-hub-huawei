'use strict';
// C4 r4（复审 c97340e5 的 P1-1 / P1-2）：Hub 退出时同步按 token 结束 serve 的脚本，用真 PowerShell 跑。
// 用同名函数遮住 Get-CimInstance（PowerShell 里函数优先于命令），模拟「系统进程查询失败」和「进程号被复用」两种现场。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');

const serve = require('../core/codeagent-serve');

const win = process.platform === 'win32';
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 把产品脚本拿出来，前面加一段遮挡函数，再交给真 PowerShell 跑（-Command 与 -EncodedCommand 两种传法都认）。
function execWithPrelude(prelude) {
  return (file, args, opts) => {
    const a = [...args];
    const ei = a.indexOf('-EncodedCommand');
    const ci = a.indexOf('-Command');
    if (ei >= 0) {
      const script = Buffer.from(a[ei + 1], 'base64').toString('utf16le');
      a[ei + 1] = Buffer.from(`${prelude}\n${script}`, 'utf16le').toString('base64');
    } else if (ci >= 0) {
      a[ci + 1] = `${prelude}; ${a[ci + 1]}`;
    } else throw new Error('不认识的 PowerShell 传参');
    return execFileSync(file, a, opts);
  };
}
function nodeIdle(extra = []) {
  const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)', '--', ...extra], { windowsHide: true, stdio: 'ignore' });
  return p;
}
function cleanup(t, procs) {
  t.after(() => { for (const p of procs) { try { p.kill(); } catch {} } });
}

test('P1-2：系统进程查询失败（返回空）时不当成「都结束了」：返回 null，登记一条都不撤', { skip: !win }, async t => {
  const tok = crypto.randomBytes(32).toString('hex');
  const root = nodeIdle(['serve', '--host', '127.0.0.1', '--port', '1', '--token', tok]);
  cleanup(t, [root]);
  await sleep(500);
  const exec = execWithPrelude('function Get-CimInstance { }');
  const left = serve.killByTokensSync([tok], { exec, timeoutMs: 20000 });
  assert.equal(left, null, `查询失败应返回 null，实际 ${JSON.stringify(left)}`);
});

test('P1-2：系统进程查询直接报错时同样返回 null', { skip: !win }, async t => {
  const tok = crypto.randomBytes(32).toString('hex');
  const exec = execWithPrelude("function Get-CimInstance { throw 'cim down' }");
  assert.equal(serve.killByTokensSync([tok], { exec, timeoutMs: 20000 }), null);
});

test('P1-1：进程号被复用——比 serve 更早出生、父进程号恰好指向 serve 的无关老进程不被误杀；serve 本身照样结束', { skip: !win }, async t => {
  const older = nodeIdle();          // 无关老进程：先出生
  await sleep(1500);
  const tok = crypto.randomBytes(32).toString('hex');
  const root = nodeIdle(['serve', '--host', '127.0.0.1', '--port', '1', '--token', tok]);
  cleanup(t, [older, root]);
  await sleep(800);
  // 遮住 Get-CimInstance：真实快照里把老进程的父进程号改成 serve 的进程号（它原来的父进程退出、进程号被 serve 复用的现场）。
  const prelude = `function Get-CimInstance { @(CimCmdlets\\Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate) | ForEach-Object { $pp = $_.ParentProcessId; if ([int]$_.ProcessId -eq ${older.pid}) { $pp = ${root.pid} }; [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $pp; Name = $_.Name; CommandLine = $_.CommandLine; CreationDate = $_.CreationDate } } }`;
  const left = serve.killByTokensSync([tok], { exec: execWithPrelude(prelude), timeoutMs: 20000 });
  assert.deepEqual(left, []);
  const end = Date.now() + 3000;
  while (alive(root.pid) && Date.now() < end) await sleep(100);
  assert.equal(alive(root.pid), false, 'serve 应已结束');
  assert.equal(alive(older.pid), true, '比 serve 更早出生的无关进程不能被当成它的孩子结束');
});

test('P1-1：放过 Office 的映像名正则里点号带转义；结束前用 Get-Process 再核出生时间', { skip: !win }, () => {
  let script = '';
  const exec = (file, args) => {
    const ei = args.indexOf('-EncodedCommand');
    script = ei >= 0 ? Buffer.from(args[ei + 1], 'base64').toString('utf16le') : args[args.indexOf('-Command') + 1];
    return '';
  };
  serve.killByTokensSync(['a'.repeat(64)], { exec });
  assert.ok(script.includes('\\.exe$'), '正则应为 \\.exe$');
  assert.ok(!/\)\.exe\$/.test(script), '不能是未转义的 ).exe$');
  assert.match(script, /CreationDate/);
  assert.match(script, /Get-Process -Id \$okid[\s\S]{0,80}StartTime/, '结束前核对出生时间');
});

test('P2-1：没有带这些 token 的 serve 时直接返回 []，不白等', { skip: !win }, () => {
  const t0 = Date.now();
  assert.deepEqual(serve.killByTokensSync([crypto.randomBytes(32).toString('hex')]), []);
  assert.ok(Date.now() - t0 < 8000);
});
