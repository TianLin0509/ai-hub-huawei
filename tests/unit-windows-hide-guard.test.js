'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { scanSource, scanTree, scanUnitTestSource, scanUnitTests } = require('../scripts/check-windows-hide');
const cp = "const { spawn, execFile: execute } = require('node:child_process');\n";

test('运行时 child_process 调用隐藏终端；主动打开的 GUI 有精确登记', () => {
  assert.deepEqual(scanTree(path.resolve(__dirname, '..')), []);
});
test('单元测试直接启动命令行子进程也必须显式隐藏终端窗口', () => {
  assert.deepEqual(scanUnitTests(path.resolve(__dirname, '..')), []);
  assert.equal(scanUnitTestSource(cp + "spawn(process.execPath, ['-e', '1'], { stdio: 'ignore' });", 't.js').length, 1);
  assert.equal(scanUnitTestSource(cp + "spawn(process.execPath, ['-e', '1'], { stdio: 'ignore', windowsHide: true });", 't.js').length, 0);
  assert.equal(scanUnitTestSource("const { fork } = require('node:child_process'); fork(__filename, ['w'], { env: {} });", 't.js').length, 1);
});
test('扫描器逐次检查调用，识别别名、单独的选项和展开；注释中的开关无效', () => {
  assert.equal(scanSource(cp + "spawn('cmd.exe', [], {}); // windowsHide: true").length, 1);
  assert.equal(scanSource(cp + "execute('cmd.exe', [], { windowsHide: false }, done)").length, 1);
  assert.equal(scanSource(cp + "spawn('cmd.exe', [], { windowsHide: true }); spawn('cmd.exe', []);").length, 1);
  assert.equal(scanSource(cp + "const opts={windowsHide:true}; spawn('cmd.exe', [], {...opts, env});").length, 0);
  assert.equal(scanSource(cp + "const opts={env}; spawn('cmd.exe', [], opts);").length, 1);
  assert.equal(scanSource("const {fork}=require('child_process'); fork('job.js', [], {});").length, 1);
});

test('撤掉本轮各处隐藏开关时，静态守卫逐文件报错', () => {
  const fs = require('node:fs');
  for (const file of ['core/off-main-exec.js', 'core/network-egress-monitor.js', 'core/cli-tools/installer.js',
    'core/codeagent-serve.js', 'core/company-assistant/ppt-map-model.js', 'core/owned-process.js', 'scripts/publish-release-assets.js']) {
    // Some distributions intentionally omit optional modules.
    const full = path.join(__dirname, '..', file);
    if (!fs.existsSync(full)) continue;
    const reverted = fs.readFileSync(full, 'utf8').replace(/windowsHide\s*:\s*true/g, 'windowsHide:false');
    assert.ok(scanSource(reverted, file).length > 0, file);
  }
});

test('off-main 的工作线程不可用时，兜底也强制隐藏控制台', async () => {
  const { createOffMainExecFile } = require('../core/off-main-exec');
  let got;
  const exec = createOffMainExecFile({ WorkerImpl: class { constructor() { throw Error('no worker'); } },
    fallback: (_file, _args, options, cb) => { got = options; cb(null, 'ok', ''); } });
  await exec('cmd.exe', [], { windowsHide: false });
  assert.equal(got.windowsHide, true);
});

test('主进程的桌面卡、Windows toast、托盘气球共用关闭通知策略，仍保留要紧提醒', () => {
  const fs = require('node:fs'), vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const fn = source.match(/function desktopNoticesAllowed\(payload = \{\}\) \{[\s\S]*?\n\}/)[0];
  const context = { require: id => require(path.join(__dirname, '..', id)), hubPetController: { getSettings: () => ({ notifyMode: 'off' }) } };
  vm.createContext(context); vm.runInContext(fn, context);
  assert.equal(context.desktopNoticesAllowed({}), false);
  assert.equal(context.desktopNoticesAllowed({ tone: 'bad' }), true);
  assert.equal(context.desktopNoticesAllowed({ kind: 'reminder' }), true);
  context.hubPetController.getSettings = () => ({ notifyMode: 'pet' });
  assert.equal(context.desktopNoticesAllowed({}), true);
  assert.match(source, /canNotify: \(\) => desktopNoticesAllowed\(\)/);
  assert.match(source, /canShow: payload => desktopNoticesAllowed\(payload\)/);
  assert.match(source, /if \(desktopNoticesAllowed\(\{ tone: r.state[\s\S]*?new \(require\('electron'\).Notification\)/);
});

test('命令文本里的 Start-Process 要带 -WindowStyle Hidden（12-16 绿区实测：外壳方式起 ssh 会弹出标题为 ssh.exe 路径的终端窗口）', () => {
  const { scanStartProcess } = require('../scripts/check-windows-hide');
  const bad = "const ps = `Start-Process -FilePath '${ssh}' -ArgumentList $a -WindowStyle Normal`;\n";
  assert.deepEqual(scanStartProcess(bad, 'core/x.js'), [{ file: 'core/x.js', line: 1, call: 'Start-Process' }]);
  assert.deepEqual(scanStartProcess("const ps = \"Start-Process -FilePath git.exe -ArgumentList 'fetch'\";\n", 'main/y.js').length, 1);
  assert.deepEqual(scanStartProcess("const ps = \"Start-Process -FilePath $f -WindowStyle Hidden\";\n", 'core/x.js'), []);
  assert.deepEqual(scanStartProcess("const a = ['-Command', 'Start-Process powershell -WindowStyle','Hidden'];\n", 'core/x.js'), []);
  assert.deepEqual(scanStartProcess('// AI 用 Start-Process 打开文稿时\n', 'core/x.js'), []);
  // 故意可见的只认钉死的那几处，换个文件就不放行
  const runAs = "const s = \"$p=Start-Process -FilePath $env:I -Verb RunAs -Wait\";\n";
  assert.deepEqual(scanStartProcess(runAs, 'main/weclaw-link-service.js'), []);
  assert.equal(scanStartProcess(runAs, 'core/other.js').length, 1);
});

test('Start-Process 按每次调用判定（第二轮核对：换行、内外层、同行两次、大小写、放行次数）', () => {
  const { scanStartProcess } = require('../scripts/check-windows-hide');
  const n = (src, file = 'core/x.js') => scanStartProcess(src, file).length;
  // 隐藏参数续到下一行：不误报
  assert.equal(n("const s = 'Start-Process -FilePath $f `\n  -WindowStyle Hidden';\n"), 0);
  // 外层 PowerShell 隐藏、内层 Start-Process 不隐藏：要报
  assert.equal(n("run('powershell.exe', ['-WindowStyle', 'Hidden', '-Command', 'Start-Process -FilePath ssh.exe']);\n"), 1);
  // 同一行两次启动只隐藏一次：报一次
  assert.equal(n("const s = 'Start-Process a.exe -WindowStyle Hidden; Start-Process b.exe';\n"), 1);
  // 小写命令同样要报；嵌在别的词或正则列表里的不算
  assert.equal(n("const s = 'start-process ssh.exe';\n"), 1);
  assert.equal(n("const m = /CLI_MODE=(private-desktop-start-process|hidden)/;\nconst re = 'kill|start-process|spps';\n"), 0);
  // JS 模板插值里的 } 不截断语句
  assert.equal(n("const s = `$p = Start-Process -FilePath ${q(t)} -ArgumentList '/S' -WindowStyle Hidden`;\n"), 0);
  // 放行有次数上限：同文件第二处 RunAs 要报
  const runAs = "const s = \"Start-Process -FilePath $env:I -Verb RunAs -Wait\";\n";
  assert.equal(n(runAs, 'main/weclaw-link-service.js'), 0);
  assert.equal(n(runAs + runAs, 'main/weclaw-link-service.js'), 1);
});

test('Start-Process 引号内参数里的 ; 和 | 不截断语句（第三轮核对）', () => {
  const { scanStartProcess } = require('../scripts/check-windows-hide');
  const n = src => scanStartProcess(src, 'core/x.js').length;
  assert.equal(n("const s = \"Start-Process powershell.exe -ArgumentList '-Command Write-Output 1; exit' -WindowStyle Hidden\";\n"), 0);
  assert.equal(n("const s = \"Start-Process powershell.exe -ArgumentList '-Command Get-Date | Out-File x' -WindowStyle Hidden\";\n"), 0);
  // 引号外的 ; 仍是语句结束：后面的 -WindowStyle Hidden 不算这次调用的
  assert.equal(n("const s = \"Start-Process ssh.exe -ArgumentList 'a'; Write-Output -WindowStyle Hidden\";\n"), 1);
});
