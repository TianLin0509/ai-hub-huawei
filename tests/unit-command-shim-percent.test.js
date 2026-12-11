'use strict';
// #1071：hub-team / hub 的 .cmd 入口在安装目录或脚本路径含 % 时，cmd 会把 %…% 当变量展开，路径损坏。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const shim = require('../main/team/command-shim');

test('.cmd 模板对路径里的 % 转义成 %%', () => {
  const body = shim.commandBody({ nodeExecutable: 'C:/A%PATH%/node.exe', runAsNode: false, script: 'C:/b%1y/hub.js' }, 'win32');
  assert.ok(body.includes('"C:/A%%PATH%%/node.exe" "C:/b%%1y/hub.js" %*\r\n'), body);
  assert.ok(body.includes('exit /b %errorlevel%'));
});

test('POSIX 入口不受影响', () => {
  const body = shim.shBody({ nodeExecutable: '/opt/a%b/node', runAsNode: false, script: '/s%PATH%/hub.js' });
  assert.match(body, /'\/opt\/a%b\/node' '\/s%PATH%\/hub\.js'/);
});

test('Windows 真跑：脚本目录含 %PATH% 时 .cmd 仍能找到脚本并收到参数', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-1071-'));
  const appDir = path.join(dir, 'app%PATH%dir');
  fs.mkdirSync(appDir);
  const script = path.join(appDir, 'hub.js');
  fs.writeFileSync(script, "process.stdout.write('ARGS=' + JSON.stringify(process.argv.slice(2)));\n");
  const cmd = path.join(dir, 'hub.cmd');
  fs.writeFileSync(cmd, shim.commandBody({ nodeExecutable: process.execPath, runAsNode: false, script }, 'win32'));
  try {
    const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `""${cmd}" alpha beta"`],
      { windowsHide: true, encoding: 'utf8', timeout: 60000, windowsVerbatimArguments: true });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ARGS=\["alpha","beta"\]/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
