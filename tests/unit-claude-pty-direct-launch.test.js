'use strict';
// 2026-12-16 Claude Code 在 HUB-H 里提速 ②：终端方式启动不再先起交互 PowerShell、等首屏安静再敲命令，
// 改为同一个 PowerShell 用 -NoExit -EncodedCommand 直接执行同一条命令（core/session-manager.js claudePtyShellArgs）。
// 绿区实测（12-16）：HUB-H 终端方式 Claude 就绪 4.9 s，裸跑 claude 1.0 s。
// 锁住：① 启动参数里带的就是原来要敲的那条命令；② 环境开关 AI_HUB_CLAUDE_PTY_TYPED_LAUNCH=1、带启动前复核、非 Windows、
// 编码后超出命令行上限都走旧路；③ （Windows）新旧两种方式里命令看到的环境变量（含代理、PATH）、工作目录一致且等于预设值。
// 直启后首屏没有命令回显，就绪判断见 tests/unit-claude-pty-ready-column-jump.test.js（审查 P1）。
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { _private } = require('../core/session-manager');
const { claudePtyShellArgs } = _private;

const decode = b64 => Buffer.from(b64, 'base64').toString('utf16le');
const CRLF = String.fromCharCode(13, 10);

test('启动参数：-NoProfile -NoLogo 之后加 -NoExit -EncodedCommand，内容就是原来敲进去的命令（去掉回车换行）', () => {
  const cmd = String.raw`& 'C:\tools\b 中文\it''s\claude.exe' --session-id 1234 --model 'deepseek v4'`;
  const launch = { cmd: ' ' + cmd + CRLF };
  const args = claudePtyShellArgs(['-NoProfile', '-NoLogo'], launch, {}, 'win32');
  assert.deepEqual(args.slice(0, 4), ['-NoProfile', '-NoLogo', '-NoExit', '-EncodedCommand']);
  assert.equal(decode(args[4]), cmd);
  assert.equal(launch.direct, true, '标记为已随参数启动，后面不再敲命令');
});

test('旧路：开关 AI_HUB_CLAUDE_PTY_TYPED_LAUNCH=1、带启动前复核、不是 Claude 终端、非 Windows、超出命令行上限，都原样返回', () => {
  const base = ['-NoProfile', '-NoLogo'];
  const a = { cmd: ' claude' + CRLF };
  assert.deepEqual(claudePtyShellArgs(base, a, { AI_HUB_CLAUDE_PTY_TYPED_LAUNCH: '1' }, 'win32'), base);
  assert.equal(a.direct, undefined);
  const b = { cmd: ' claude' + CRLF, visitorRecheck: () => {} };
  assert.deepEqual(claudePtyShellArgs(base, b, {}, 'win32'), base);
  assert.equal(b.direct, undefined);
  assert.deepEqual(claudePtyShellArgs(base, null, {}, 'win32'), base);
  const c = { cmd: ' claude' + CRLF };
  assert.deepEqual(claudePtyShellArgs(base, c, {}, 'linux'), base);
  assert.equal(c.direct, undefined);
  // 附加目录特别多：原命令 12000 字，编码后约 32000 字，超上限
  const d = { cmd: ' claude ' + '--add-dir D:\\x '.repeat(800) + CRLF };
  assert.deepEqual(claudePtyShellArgs(base, d, {}, 'win32'), base);
  assert.equal(d.direct, undefined);
  const e = { cmd: ' claude ' + '--add-dir D:\\x '.repeat(300) + CRLF };
  assert.equal(claudePtyShellArgs(base, e, {}, 'win32').length, 5, '正常长度仍直启');
});

test('Windows：新旧两种方式里命令看到的环境变量（含代理、PATH）与工作目录一致，且等于预设值', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-direct-'));
  const cwd = path.join(dir, "工作 目录 it's");
  fs.mkdirSync(cwd);
  try {
    // 最小环境：只带 PowerShell 能起来所需的系统变量和要核对的几项，不把本机凭据写进临时文件或日志
    const sys = {};
    for (const k of ['SystemRoot', 'windir', 'SystemDrive', 'TEMP', 'TMP', 'ComSpec', 'PSModulePath', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramData']) {
      const v = process.env[k] ?? process.env[k.toUpperCase()];
      if (v) sys[k] = v;
    }
    const PATH = String.raw`C:\hub bin\中文;` + path.join(process.env.SystemRoot || 'C:\\Windows', 'System32') + ';' + path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0');
    const expected = { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: '127.0.0.1,localhost', AI_HUB_TEST_MARK: "x y 中文 it's", Path: PATH };
    const env = { ...sys, ...expected };
    const keys = Object.keys(expected);
    // 只导出要核对的几项和变量名单（不导出值），UTF-8 写文件
    const dump = out => `$o=@{}; foreach($k in @(${keys.map(k => `'${k}'`).join(',')})){ $o[$k]=[Environment]::GetEnvironmentVariable($k,'Process') }; `
      + `$o['__names']=([Environment]::GetEnvironmentVariables('Process').Keys | Sort-Object) -join ','; $o['__cwd']=(Get-Location).Path; `
      + `($o | ConvertTo-Json -Compress) | Set-Content -Encoding UTF8 -LiteralPath '${out.replace(/'/g, "''")}'`;
    const oldOut = path.join(dir, 'old.json'), newOut = path.join(dir, 'new.json');
    // 旧：交互 PowerShell，命令从输入敲进去
    const r1 = spawnSync('powershell.exe', ['-NoProfile', '-NoLogo'], { cwd, env, input: dump(oldOut) + CRLF + 'exit' + CRLF, windowsHide: true, timeout: 60000 });
    assert.equal(r1.error, undefined); assert.equal(r1.status, 0, '旧方式正常退出');
    // 新：同一组启动参数 + -NoExit -EncodedCommand，执行完后从输入收到 exit
    const args = claudePtyShellArgs(['-NoProfile', '-NoLogo'], { cmd: ' ' + dump(newOut) + CRLF }, {}, 'win32');
    const r2 = spawnSync('powershell.exe', args, { cwd, env, input: 'exit' + CRLF, windowsHide: true, timeout: 60000 });
    assert.equal(r2.error, undefined); assert.equal(r2.status, 0, '新方式正常退出');
    const read = f => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const a = read(oldOut), b = read(newOut);
    for (const k of keys) { assert.equal(a[k], expected[k], '旧 ' + k); assert.equal(b[k], expected[k], '新 ' + k); }
    assert.equal(a.__cwd, cwd); assert.equal(b.__cwd, cwd);
    assert.equal(b.__names, a.__names, '环境变量名单一致');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('直启时不再挂「等首屏安静再敲命令」的输出监听和 3 秒兜底（不会把命令再敲一遍）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  const i = src.indexOf('if (!agentPtyLaunch.direct) {');
  assert.ok(i > 0, '整段包在 !direct 里');
  const block = src.slice(i, src.indexOf('pendingTimers.push(setTimeout(launch, 3000));', i));
  assert.match(block, /(?:s\.pty\.write\(cmd\)|this\._writePtyLaunchCommand\(id, s, cmd\))/);
  assert.match(block, /ptyProcess\.onData\(/);
});
