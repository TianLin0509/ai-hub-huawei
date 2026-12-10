'use strict';
// CodeAgent 一键安装 / 升级（core/codeagent-install.js）：已装走 update、未装走官方安装包静默安装、各类失败给人话提示。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCodeAgentInstaller, acceptSignature, findLocalInstallers, explainFailure, verifyInstaller } = require('../core/codeagent-install');

const GOOD_SIG = { status: 'Valid', subject: 'CN=CodeAgentCLI3.0, O=Huawei, C=CN', issuer: 'CN=Enterprise CA 1' };
const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-install-')); made.push(d); return d; };
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
function fakeInstaller(dir, name = 'Cli3.0-Setup.exe', { size = 25 * 1024 * 1024, head = 'MZ' } = {}) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, head);
  fs.truncateSync(file, size);
  return file;
}
function harness({ command = '', versions = [], runResults = [], sig = GOOD_SIG, local = [], afterInstallCommand = 'C:\\Program Files\\CodeAgentCLI\\codeagent.bat', bootLog = { size: () => 0, readFrom: () => '' }, clock, stopOutput = null } = {}) {
  const dataDir = tmp();
  const calls = { run: [], rediscover: 0, states: [] };
  let cmd = command;
  const installer = createCodeAgentInstaller({
    dataDir, platform: 'win32', downloadPage: 'https://example.invalid/csop',
    resolveCommand: () => cmd,
    rediscover: async () => { calls.rediscover++; if (!cmd) cmd = afterInstallCommand; },
    probeVersion: async () => versions.length ? versions.shift() : null,
    run: async (file, args, opts) => {
      const snapshotDir = fs.existsSync(path.join(dataDir, 'codeagent-install')) ? fs.readdirSync(path.join(dataDir, 'codeagent-install')) : [];
      calls.run.push({ file, args, opts, jobs: snapshotDir });
      if (opts && opts.stopWhen && stopOutput && opts.stopWhen(stopOutput)) return { code: 'stopped', stopped: true, stdout: stopOutput, stderr: '' };
      return runResults.length ? runResults.shift() : { code: 0, stdout: '', stderr: '' };
    },
    signature: async () => sig,
    localInstallers: () => (typeof local === 'function' ? local() : local),
    onState: s => { calls.states.push(s.phase); calls.messages = (calls.messages || []).concat(s.message || ''); },
    bootLog, updateLog: { size: () => 0, readFrom: () => '' }, sleep: async ms => { if (clock) clock.t += ms; }, ...(clock ? { now: () => clock.t } : {}),
  });
  return { installer, calls, dataDir };
}

test('已装：隐藏运行 codeagent update --force，读出升级前后版本', async () => {
  const { installer, calls } = harness({ command: 'C:\\Program Files\\CodeAgentCLI\\codeagent.bat', versions: ['1.2615.02.01', '1.2615.02.03'] });
  const r = await installer.start();
  assert.equal(r.phase, 'done');
  assert.equal(r.version, '1.2615.02.03');
  assert.equal(r.previous, '1.2615.02.01');
  assert.match(r.message, /升级完成 v1\.2615\.02\.03（原来 v1\.2615\.02\.01）/);
  assert.equal(calls.run.length, 1);
  assert.equal(calls.run[0].file, 'cmd.exe');
  assert.match(calls.run[0].args.join(' '), /call "C:\\Program Files\\CodeAgentCLI\\codeagent\.bat" update --force/);
  assert.equal(calls.rediscover, 1);
  assert.deepEqual(calls.states.slice(0, 2), ['upgrading', 'rediscovering']);
});

test('已装且已是最新：如实说已是最新版', async () => {
  const { installer } = harness({ command: 'codeagent', versions: ['1.2615.02.03', '1.2615.02.03'] });
  const r = await installer.start();
  assert.equal(r.phase, 'done'); assert.equal(r.upToDate, true);
  assert.match(r.message, /已是最新版/);
});

test('未装 + 下载文件夹里有官方安装包：核签名、拷进一次性目录、管理员静默安装 /S、装完重新查找并清理', async () => {
  const dl = tmp();
  const file = fakeInstaller(dl);
  const { installer, calls, dataDir } = harness({ local: [{ path: file }], versions: ['1.2615.02.03'] });
  const r = await installer.start();
  assert.equal(r.phase, 'done', r.message);
  assert.match(r.message, /安装完成 v1\.2615\.02\.03/);
  const ps = calls.run.find(c => c.file === 'powershell.exe');
  assert.ok(ps, '要经 PowerShell 申请管理员运行安装器');
  const script = ps.args[ps.args.length - 1];
  assert.match(script, /Start-Process -FilePath '.+codeagent-install\\job-[0-9a-f-]+\\Cli3\.0-Setup\.exe' -ArgumentList '\/S' -Verb RunAs -PassThru/);
  assert.match(script, /Set-Content -LiteralPath '.+\\installer\.pid' -Value \$p\.Id/, '安装器进程号写进任务目录，超时时才能按 PID 判断和结束');
  assert.ok(ps.args.includes('-WindowStyle') && ps.args.includes('Hidden'));
  assert.equal(ps.jobs.length, 1, '运行时安装包在 Hub 自己的一次性目录里');
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'codeagent-install')), [], '装完删掉一次性目录');
  assert.ok(fs.existsSync(file), '不动用户下载文件夹里的原文件');
  assert.equal(calls.rediscover, 1);
  assert.deepEqual(calls.states.slice(0, 3), ['verifying', 'installing', 'rediscovering']);
});

test('未装 + 本机没有安装包：提示打开官方下载页（不自己乱下）', async () => {
  const { installer, calls } = harness();
  const r = await installer.start();
  assert.equal(r.phase, 'need-download');
  assert.equal(r.downloadPage, 'https://example.invalid/csop');
  assert.match(r.message, /打开官方下载页/);
  assert.equal(calls.run.length, 0);
});

test('未装 + 本机安装包签名不对：跳过它，不运行，转为请用户到官方页下载', async () => {
  const dl = tmp();
  const { installer, calls } = harness({ local: [{ path: fakeInstaller(dl) }], sig: { status: 'NotSigned', subject: '' } });
  const r = await installer.start();
  assert.equal(r.phase, 'need-download');
  assert.equal(calls.run.length, 0);
});

test('官方页下载回来的文件被代理换成网页：大小不对，停止安装并说明', async () => {
  const dl = tmp();
  const page = path.join(dl, 'Cli3.0-Setup.exe');
  fs.writeFileSync(page, '<html>HIS Proxy Notification</html>');
  const { installer, calls } = harness();
  const r = await installer.installFile(page);
  assert.equal(r.phase, 'error'); assert.equal(r.code, 'CA_INSTALL_SIZE');
  assert.match(r.message, /代理的提示网页/);
  assert.match(r.message, /打开官方下载页/, '失败时给官方页兜底');
  assert.equal(calls.run.length, 0);
});

test('下载回来的不是程序（没有 MZ 头）：拒绝安装', async () => {
  const dl = tmp();
  const { installer } = harness();
  const r = await installer.installFile(fakeInstaller(dl, 'Cli3.0-Setup.exe', { head: '<!' }));
  assert.equal(r.code, 'CA_INSTALL_FORMAT');
});

test('升级被代理拦 / 没登录 / 无权限 / 用户取消管理员确认：各给一句能照做的话', async () => {
  const cases = [
    [{ code: 1, stdout: '', stderr: 'Error: connect ETIMEDOUT 10.1.1.1:443' }, /连不上 CodeAgent 的升级服务器.*公司代理/],
    [{ code: 1, stdout: 'Request failed with status code 401', stderr: '' }, /还没登录或登录已过期.*Token/],
    [{ code: 1, stdout: '', stderr: 'Access is denied.' }, /没有权限写入安装目录/],
  ];
  for (const [result, re] of cases) {
    const { installer } = harness({ command: 'codeagent', runResults: [result] });
    const r = await installer.start();
    assert.equal(r.phase, 'error'); assert.equal(r.code, 'CA_UPDATE_FAILED');
    assert.match(r.message, re);
    assert.match(r.message, /打开官方下载页/);
  }
  const dl = tmp();
  const { installer } = harness({ local: [{ path: fakeInstaller(dl) }], runResults: [{ code: 1223, stdout: '', stderr: 'The operation was canceled by the user.' }] });
  const r = await installer.start();
  assert.equal(r.code, 'CA_INSTALL_UAC');
  assert.match(r.message, /管理员确认.*被取消.*选「是」/);
});

test('同一时间只跑一次：连点两下共用同一个过程', async () => {
  const { installer, calls } = harness({ command: 'codeagent', versions: ['1', '2'] });
  const [a, b] = await Promise.all([installer.start(), installer.start()]);
  assert.deepEqual(a, b);
  assert.equal(calls.run.length, 1);
});

test('签名规则：只认有效且签名者是 CodeAgent 官方', () => {
  assert.equal(acceptSignature(GOOD_SIG).ok, true);
  assert.equal(acceptSignature({ ...GOOD_SIG, status: 'HashMismatch' }).ok, false);
  assert.equal(acceptSignature({ status: 'Valid', subject: 'CN=Other Tool, O=Huawei, C=CN' }).ok, false);
  assert.equal(acceptSignature({ status: 'Valid', subject: 'CN=CodeAgentCLI3.0, O=Someone Else' }).ok, false);
  assert.equal(acceptSignature(null).ok, false);
});

test('本机安装包查找：只认官方文件名、新的在前、太小的不算', () => {
  const dl = tmp();
  const a = fakeInstaller(dl, 'Cli3.0-Setup.exe');
  const b = fakeInstaller(dl, 'Cli3.0-Setup-1793155776571.exe');
  fakeInstaller(dl, 'Cli3.0-Setup (1).exe', { size: 4000 });
  fakeInstaller(dl, 'other-Setup.exe');
  const t = Date.now() / 1000;
  fs.utimesSync(a, t - 100, t - 100); fs.utimesSync(b, t, t);
  assert.deepEqual(findLocalInstallers({ dirs: [dl] }).map(x => path.basename(x.path)), ['Cli3.0-Setup-1793155776571.exe', 'Cli3.0-Setup.exe']);
});

test('超时也给人话', () => {
  assert.match(explainFailure({ timedOut: true }, 'update'), /20 分钟/);
});

test('verifyInstaller 用传入的签名读取器，签名不对抛 CA_INSTALL_SIGNATURE', async () => {
  const dl = tmp();
  await assert.rejects(verifyInstaller(fakeInstaller(dl), { signature: async () => ({ status: 'Valid', subject: 'CN=x' }) }), e => e.code === 'CA_INSTALL_SIGNATURE');
});

test('子进程一律隐藏窗口，不用 detached 或可见控制台', () => {
  for (const file of ['core/codeagent-install.js', 'main/ipc/codeagent-install-handlers.js']) {
    const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.doesNotMatch(text, /detached\s*:\s*true|-NoExit|DETACHED_PROCESS|pythonw/, file);
  }
  assert.match(fs.readFileSync(path.join(__dirname, '../core/codeagent-install.js'), 'utf8'), /windowsHide: true/);
});

// 2026-12-02 公司回执 Q-1202-03：codeagent update 拉起图形安装器就退出；Hub 跟着安装器启动日志等到真正装完。
function scriptedLog(steps) {
  let text = '', i = 0;   // 每读一次日志追加 steps 里的下一段
  return { size: () => 0, readFrom: () => { if (i < steps.length) text += steps[i++]; return text; } };
}
test('升级拉起安装窗口：提示去窗口点「安装」，进入写文件，窗口关闭后按新版本报完成', async () => {
  const bootLog = scriptedLog(['start ver=1.2615.02.06\nwebview2=found\nhost=launch pid=1\n', '', 'mode=worker instdir=C:/x\n', 'host=exit code=0 (tauri handled)\n']);
  const { installer, calls } = harness({ command: 'codeagent', versions: ['1.2615.02.05', '1.2615.02.06'], bootLog, clock: { t: 1e6 } });
  const r = await installer.start();
  assert.equal(r.phase, 'done', r.message);
  assert.match(r.message, /升级完成 v1\.2615\.02\.06（原来 v1\.2615\.02\.05）/);
  assert.ok(calls.states.includes('waiting-installer'));
  assert.ok(calls.messages.some(m => /安装窗口已打开.*点「安装」/.test(m)));
  assert.ok(calls.messages.some(m => /正在安装新版/.test(m)));
});
test('安装窗口关了但版本没变：说没装上，不说「已是最新版」', async () => {
  const bootLog = scriptedLog(['start ver=1.2615.02.06\nhost=launch pid=1\n', 'host=exit code=0\n']);
  const { installer } = harness({ command: 'codeagent', versions: ['1.2615.02.05', '1.2615.02.05'], bootLog, clock: { t: 0 } });
  const r = await installer.start();
  assert.equal(r.phase, 'error');
  assert.equal(r.code, 'CA_UPDATE_NOT_APPLIED');
  assert.doesNotMatch(r.message, /已是最新版/);
});
test('已有安装窗口开着（mutex=busy）：提示先处理那个窗口；20 分钟没装完给超时说明', async () => {
  const bootLog = scriptedLog(['start ver=1.2615.02.06\nmutex=busy host-alive, quit (concurrent install)\n']);
  const { installer, calls } = harness({ command: 'codeagent', versions: Array(400).fill('1.2615.02.05'), bootLog, clock: { t: 0 } });
  const r = await installer.start();
  assert.equal(r.phase, 'error');
  assert.equal(r.code, 'CA_UPDATE_INSTALLER_WAIT');
  assert.ok(calls.messages.some(m => /已经有一个 CodeAgent 安装窗口开着/.test(m)));
});
test('没有安装器日志（更新器直接换文件）：不等待，照旧报结果', async () => {
  const { installer } = harness({ command: 'codeagent', versions: ['1.2615.02.03', '1.2615.02.03'] });
  const r = await installer.start();
  assert.equal(r.phase, 'done'); assert.equal(r.upToDate, true);
});

// 2026-12-02 绿区实测：同一官方安装包带 /S 直接写文件、不出安装窗口。升级时 codeagent update 一下完就结束它，Hub 用 /S 静默装。
test('升级：下到 100% 就接手，核签名后 /S 静默安装，不弹安装窗口', async () => {
  const dl = tmp();
  const file = fakeInstaller(dl, 'Cli3.0-Setup-1796180000000.exe');
  const { installer, calls } = harness({ command: 'codeagent', versions: ['1.2615.02.05', '1.2615.02.06'],
    stopOutput: 'Downloading...: 100%\n', local: () => [{ path: file, size: fs.statSync(file).size, mtime: Date.now() }], clock: { t: Date.now() } });
  const r = await installer.start();
  assert.equal(r.phase, 'done', r.message);
  assert.match(r.message, /升级完成 v1\.2615\.02\.06（原来 v1\.2615\.02\.05）/);
  assert.ok(calls.run[0].opts.stopWhen, '升级命令带接手条件');
  assert.equal(calls.run[0].opts.cwd, os.homedir(), '在用户目录里运行');
  const ps = calls.run.find(c => c.file === 'powershell.exe');
  assert.ok(ps && /'\/S'/.test(ps.args.join(' ')), '用 /S 静默安装');
  assert.ok(calls.messages.some(m => /新版已下载，正在静默安装/.test(m)));
});
test('升级：来不及接手（安装器已被拉起）就跟着安装窗口走', async () => {
  let reads = 0;
  const bootLog = { size: () => 0, readFrom: () => (++reads >= 1 ? 'start ver=1.2615.02.06\nhost=launch pid=1\n' + (reads > 3 ? 'host=exit code=0\n' : '') : '') };
  const { installer, calls } = harness({ command: 'codeagent', versions: ['1.2615.02.05', '1.2615.02.06'], stopOutput: 'Exiting current application to run installation...', bootLog, clock: { t: 0 } });
  const r = await installer.start();
  assert.equal(r.phase, 'done', r.message);
  assert.ok(!calls.run.some(c => c.file === 'powershell.exe'), '没有再跑静默安装');
  assert.ok(calls.states.includes('waiting-installer'));
});
test('升级：下好的包签名不对就回原路（重新跑 codeagent update，跟着安装窗口走）', async () => {
  const dl = tmp();
  const file = fakeInstaller(dl, 'Cli3.0-Setup-1.exe');
  const { installer, calls } = harness({ command: 'codeagent', versions: ['1.2615.02.05', '1.2615.02.05'], sig: { status: 'NotSigned' },
    stopOutput: 'Downloading...: 100%', local: () => [{ path: file, size: fs.statSync(file).size, mtime: Date.now() }], clock: { t: Date.now() } });
  const r = await installer.start();
  assert.equal(calls.run.filter(c => c.file === 'cmd.exe').length, 2, '回原路再跑一次 update');
  assert.ok(r.phase === 'done' || r.phase === 'error');
});
test('runHidden：stdin 一开始就关掉（问 y/N 时不会一直等）；stopWhen 命中就结束进程', async () => {
  const { runHidden } = require('../core/codeagent-install');
  const node = process.execPath;
  const r1 = await runHidden(node, ['-e', "process.stdin.resume();process.stdin.on('end',()=>{console.log('eof');process.exit(0)})"], { timeout: 15000 });
  assert.equal(r1.code, 0); assert.match(r1.stdout, /eof/);
  const r2 = await runHidden(node, ['-e', "console.log('Downloading...: 100%');setInterval(()=>{},1000)"], { timeout: 15000, stopWhen: out => /100%/.test(out) });
  assert.equal(r2.code, 'stopped'); assert.equal(r2.stopped, true);
});
