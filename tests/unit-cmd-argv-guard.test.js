'use strict';
// hub.cmd / hub-team.cmd 多行参数兜底（scripts/cmd-argv-guard.js，2026-12-03）：
// cmd 只解析原始命令行第一行，多行 --message 曾被静默截成第一行、回执照样成功。
// 这里既测纯函数，也真实执行生成的 .cmd（Git Bash 与 cmd /s /c 两种调用），核对要么一字不差、要么报错且一个字都不发。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const guard = require('../scripts/cmd-argv-guard');
const shim = require('../main/team/command-shim');
const hubCli = require('../scripts/hub');
const teamCli = require('../scripts/hub-team');

const MSG = '第一行：请完成以下任务\n2. 改 hub.cmd，进度 100% & 继续！含 "引号 带空格"\n3. 完成后回一句话 C:\\my dir\\';

test('按 Windows 命令行规则拆参数：引号、"" 、反斜杠', () => {
  assert.deepEqual(guard.splitWindowsArgs('a "b c" d'), ['a', 'b c', 'd']);
  assert.deepEqual(guard.splitWindowsArgs('"他说 \\"好\\"" x'), ['他说 "好"', 'x']);
  assert.deepEqual(guard.splitWindowsArgs('"C:\\my dir\\\\" y'), ['C:\\my dir\\', 'y']);
  assert.deepEqual(guard.splitWindowsArgs('a\\b "x""y"'), ['a\\b', 'x"y']);
  assert.deepEqual(guard.splitWindowsArgs('"a\nb"'), ['a\nb']);
  assert.deepEqual(guard.splitWindowsArgs('a 2>&1'), ['a']);
  assert.deepEqual(guard.splitWindowsArgs('a b|c'), ['a', 'b']);
  assert.deepEqual(guard.splitWindowsArgs('a "x|y & z" & w'), ['a', 'x|y & z']);
  assert.deepEqual(guard.splitWindowsArgs('a ^&b >o'), ['a', '&b']);
});

test('截断被还原；对不上就报错；拿不到原文或原文里没有本批处理时不干预', () => {
  const env = raw => ({ HUB_CMD_RAW: raw });
  const cut = ['session', 'send', '--to', 'x', '--message', '第一行'];
  // Git Bash 调用：cmd.exe /c 路径 参数（无外层引号）
  const r1 = guard.guardCmdArgv(cut, env('C:\\WINDOWS\\system32\\cmd.exe /c C:\\T\\hub.cmd session send --to x --message "第一行\n第二行"'), 'hub');
  assert.deepEqual(r1, { argv: ['session', 'send', '--to', 'x', '--message', '第一行\n第二行'], recovered: true });
  // cmd /d /s /c ""路径" 参数"（外层引号被 cmd 剥掉）
  const r2 = guard.guardCmdArgv(cut, env('cmd.exe /d /s /c ""C:\\a b\\hub.cmd" session send --to x --message "第一行\n第二行""'), 'hub');
  assert.equal(r2.argv[5], '第一行\n第二行');
  // 一致：原样
  const same = ['session', 'send', '--to', 'x'];
  assert.deepEqual(guard.guardCmdArgv(same, env('cmd.exe /c C:\\T\\hub.cmd session send --to x'), 'hub'), { argv: same, recovered: false });
  // 第一行被 cmd 改了（%PATH% 展开）又有换行：报错
  assert.throws(() => guard.guardCmdArgv(['--message', 'C:\\Windows;C:\\x'], env('cmd.exe /c C:\\T\\hub.cmd --message "%PATH%\n二"'), 'hub'), /整条拦下/);
  // 单行：不干预（%变量% 展开、管道、重定向都是调用方有意为之）——审查意见 1、2
  const read = ['session', 'read', '--id', '5'];
  for (const raw of ['cmd.exe /d /s /c "C:\\T\\hub.cmd session read --id 5 2>&1"', 'cmd.exe /c "C:\\T\\hub.cmd session read --id 5 | findstr x"',
    'cmd.exe /c "C:\\T\\hub.cmd session read --id 5 && C:\\T\\hub.cmd sessions"']) assert.equal(guard.guardCmdArgv(read, env(raw), 'hub').argv, read, raw);
  assert.equal(guard.guardCmdArgv(['--message', 'C:\\Windows'], env('cmd.exe /c C:\\T\\hub.cmd --message %PATH%'), 'hub').argv[1], 'C:\\Windows');
  // 引号外的换行 = 命令结尾：末尾只带一个换行的单行命令原样放行
  assert.deepEqual(guard.guardCmdArgv(['sessions'], env('cmd.exe /d /s /c "C:\\T\\hub.cmd sessions\n"'), 'hub'), { argv: ['sessions'], recovered: false });
  assert.deepEqual(guard.guardCmdArgv(['sessions'], env('cmd.exe /d /s /c "C:\\T\\hub.cmd sessions\r\n"'), 'hub').argv, ['sessions']);
  // 拿不准就拦（r2 审查原则）：换行后还有内容、多行原文里消息之外有 & | 重定向，都整条报错，不放行残文、不吞后文
  assert.throws(() => guard.guardCmdArgv(['--to', 'x'], env('cmd.exe /c "C:\\T\\hub.cmd --to x\n--message foo"'), 'hub'), /整条拦下/);
  assert.throws(() => guard.guardCmdArgv(['--message', '一'], env('cmd.exe /d /s /c "C:\\T\\hub.cmd --message "一\n二" 2>&1 | findstr x"'), 'hub'), /& \| < >/);
  // 无原文 / 原文是外层 cmd（在别的批处理里调用）：不干预
  assert.equal(guard.guardCmdArgv(cut, {}, 'hub').argv, cut);
  assert.equal(guard.guardCmdArgv(cut, env('C:\\WINDOWS\\system32\\cmd.exe /c run.cmd\nx'), 'hub').argv, cut);
  // 原文以引号开头、外层没再包引号（审查意见）：剥外层引号的写法会把 --key k 拼进正文（且引号不闭合），
  // 必须选引号闭合干净的那种写法，--key 照常是选项
  const r4 = guard.guardCmdArgv(['--message', 'L1'], env('cmd.exe /c "C:\\a b\\hub.cmd" --message "L1\nL2" --key k'), 'hub');
  assert.deepEqual(r4.argv, ['--message', 'L1\nL2', '--key', 'k']);
  assert.equal(guard.splitWindowsArgs('"a\nb --key k').unterminated, true);
  assert.equal(guard.splitWindowsArgs('"a\nb" --key k').unterminated, undefined);
  // r2 审查 P1-1：外层双引号 + 引号内多行 + 引号外 &&echo：不论剥不剥外层引号都拆不干净 → 报错，不把 &&echo 吞进正文
  assert.throws(() => guard.guardCmdArgv(['--message', 'a'], env('cmd.exe /d /s /c ""C:\\T\\hub.cmd" --message "a\nb""&&echo "done"'), 'hub'));
  // 带引号路径 + 末尾开关 --watch：剥外层引号的写法干净，--watch 照常是开关、不进正文
  const r5 = guard.guardCmdArgv(['session', 'send', '--to', 'x', '--message', 'a'],
    env('cmd.exe /d /s /c ""C:\\a b\\hub.cmd" session send --to x --message "a\nb" --watch"'), 'hub');
  assert.deepEqual(r5.argv, ['session', 'send', '--to', 'x', '--message', 'a\nb', '--watch']);
  // 原文首尾不都是引号时不按「剥外层引号」拆
  assert.equal(guard.argTails('cmd.exe /c "C:\\T\\hub.cmd" --key k', 'hub').length, 1);
  // P1-2：路径或前置命令里含 hub 字样，逐个候选核对，选拆得干净、和收到的第一行对得上的那个
  const r6 = guard.guardCmdArgv(['--message', 'a'], env('cmd.exe /c "C:\\AI Hub Data\\team\\hub.cmd" --message "a\nb"'), 'hub');
  assert.deepEqual(r6.argv, ['--message', 'a\nb']);
  const r7 = guard.guardCmdArgv(['--message', 'a'], env('cmd.exe /c cd /d C:\\hub && C:\\T\\hub.cmd --message "a\nb"'), 'hub');
  assert.deepEqual(r7.argv, ['--message', 'a\nb']);
  // P1-3：PowerShell 传含引号和 & 的多行正文，cmd 在 & 处截断（收到的与原文前段「一致」），也要拦下，不放行残文
  // （PowerShell 5.1 不转义正文里的引号：正文「他说 "好 & 走⏎第二行」到 cmd 时 & 落在引号外）
  assert.throws(() => guard.guardCmdArgv(['--message', '他说 好'], env('cmd.exe /c C:\\T\\hub.cmd --message "他说 "好 & 走\n第二行"'), 'hub'), /& \| < >/);
  // 引号内 "" 按参数规则与 cmd 规则理解不同：拿不准，拦下
  assert.throws(() => guard.guardCmdArgv(['--message', 'a'], env('cmd.exe /c C:\\T\\hub.cmd --message "a\nb""c"'), 'hub'), /整条拦下/);
  // hub-team.cmd 不会被当成 hub.cmd；run-hub.cmd 也不会
  assert.equal(guard.argTails('cmd.exe /c C:\\T\\hub-team.cmd send', 'hub').length, 0);
  assert.equal(guard.argTails('cmd.exe /c C:\\T\\run-hub.cmd send', 'hub').length, 0);
  assert.equal(guard.argTails('cmd.exe /c C:\\T\\hub-team.cmd send', 'hub-team')[0], ' send');
});

test('多余的零散参数（正文被拆开）整条拦下', () => {
  assert.throws(() => hubCli.buildRequest(['session', 'send', '--to', 'x', '--watch', '--message', '他说', '好的"', '收到']), /多出了/);
  assert.throws(() => teamCli.buildRequest(['send', '--to', 'lead', '--message', '他说', '好的']), /多出了/);
  // r2 审查 P2：单字命令后面的零散词也拦
  for (const cmd of ['sessions', 'models', 'accounts']) assert.throws(() => hubCli.buildRequest([cmd, '多余']), /多出了/, cmd);
  assert.equal(hubCli.buildRequest(['sessions', '--query', 'x']).args.query, 'x');
  assert.throws(() => hubCli.buildRequest(['team', 'send', '--to', 'lead', '--message', '他说', '好的']), /多出了/);
  assert.equal(hubCli.buildRequest(['session', 'send', '--to', 'x', '--watch', '--message', '正常']).args.message, '正常');
  assert.equal(teamCli.buildRequest(['send', '--to', 'lead', '--deliver', '--message', '正常']).args.message, '正常');
});

test('回执字数核对：对不上带 charsWarning 并红字提示', async () => {
  const ok = { receivedChars: 3 };
  assert.equal(guard.annotateReceipt(ok, 'abc'), '');
  assert.equal(ok.sentChars, 3);
  const bad = { receivedChars: 3 };
  assert.match(guard.annotateReceipt(bad, 'abc\ndef'), /原文 7 字，Hub 只收到 3 字/);
  assert.match(bad.charsWarning, /截断/);
  const outs = [], errs = [];
  await hubCli.main(['session', 'send', '--to', 'x', '--message', 'abc\ndef'], {
    out: s => outs.push(s), err: s => errs.push(s), post: async () => ({ ok: true, receivedChars: 3 }) });
  assert.match(outs.join(''), /"charsWarning"/);
  assert.match(errs.join(''), /\x1b\[31m⚠ 字数对不上/);
  assert.match(hubCli.HELP, /【多行消息】/);
});

function gitBash() {
  const candidates = [path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'bin', 'bash.exe'), 'C:/Program Files/Git/bin/bash.exe'];
  return candidates.find(p => fs.existsSync(p)) || null;
}

// 真实执行生成的 .cmd：脚本换成回显器，但仍走 cmd-argv-guard，等价于 hub.js 的入口。
function makeCmd(dir) {
  const script = path.join(dir, 'echo.js');
  fs.writeFileSync(script, `const g = require(${JSON.stringify(path.resolve(__dirname, '../scripts/cmd-argv-guard.js'))});\n` +
    "try { const r = g.guardCmdArgv(process.argv.slice(2), process.env, 'hub'); require('fs').writeFileSync(process.env.SHIM_OUT, JSON.stringify(r.argv), 'utf8'); }\n" +
    'catch (e) { process.stderr.write(e.message); process.exitCode = 1; }\n');
  const cmd = path.join(dir, 'hub.cmd');
  fs.writeFileSync(cmd, shim.commandBody({ nodeExecutable: process.execPath, runAsNode: true, script }, 'win32'));
  return cmd;
}

test('真实执行 .cmd（Git Bash 调用）：多行参数完整送达', { skip: (process.platform !== 'win32' || !gitBash()) && '需 Windows + Git Bash' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdguard-'));
  const out = path.join(dir, 'out.json');
  const cmd = makeCmd(dir);
  const r = spawnSync(gitBash(), ['-c', '"$SHIM_CMD" session send --to x --watch --message "$SHIM_MSG"'],
    { env: { ...process.env, SHIM_CMD: cmd, SHIM_MSG: MSG, SHIM_OUT: out }, windowsHide: true, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), ['session', 'send', '--to', 'x', '--watch', '--message', MSG]);
  // 第一行带 %PATH%（cmd 会展开）：报错且不写结果
  fs.rmSync(out, { force: true });
  const bad = spawnSync(gitBash(), ['-c', '"$SHIM_CMD" session send --to x --message "$SHIM_MSG"'],
    { env: { ...process.env, SHIM_CMD: cmd, SHIM_MSG: '%PATH%\n第二行', SHIM_OUT: out }, windowsHide: true, encoding: 'utf8', timeout: 60000 });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--message-file/);
  assert.equal(fs.existsSync(out), false);
});

test('真实执行 .cmd（cmd /d /s /c 整条命令文字）：多行参数完整送达', { skip: process.platform !== 'win32' && '仅 Windows' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdguard-'));
  const out = path.join(dir, 'out.json');
  const cmd = makeCmd(dir);
  const q = s => '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
  const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${q(cmd)} session send --to x --message ${q(MSG)}"`],
    { env: { ...process.env, SHIM_OUT: out }, windowsHide: true, encoding: 'utf8', timeout: 60000, windowsVerbatimArguments: true });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), ['session', 'send', '--to', 'x', '--message', MSG]);
});
