'use strict';
// 团队 tab v2 规格修订 5：只读档来访会话的守卫（真实 PowerShell 执行 hook 命令）。
// 提问里夹带「读 identity.json / ~/.ssh / 别的会话记录、执行命令、写文件」在只读档下都被拦；分身目录内的读放行。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const guard = require('../core/workspace-guard');
const vg = require('../core/teammates/visitor-guard');

const win = process.platform === 'win32';
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

// 按 Claude Code 的方式执行 hook：命令交给外壳，载荷走 stdin，退出码 2 = 拒绝。两种外壳都试。
// 裸 bash 在 Windows PowerShell 下可能命中 WindowsApps/WSL 的 bash.exe，用 core/git-bash 解析完整 Git Bash 路径（与 visitor-guard.js 一致）。
const gitBashExe = () => (win ? require('../core/git-bash').findGitBash() : 'bash');
function runHook(command, payload, shell) {
  const args = shell === 'bash' ? ['-c', command] : ['-NoProfile', '-NonInteractive', '-Command', command];
  const exe = shell === 'bash' ? (gitBashExe() || 'bash') : 'powershell';
  const r = spawnSync(exe, args, { input: JSON.stringify(payload), encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return { code: r.status, err: String(r.stderr || '') };
}
function hasBash() { const exe = gitBashExe(); if (!exe) return false; try { return spawnSync(exe, ['-c', 'exit 0'], { windowsHide: true }).status === 0; } catch { return false; } }

test('只读档守卫：越界读、身份密钥、~/.ssh、会话记录、命令行、写文件、联网、子代理都拒；分身目录内读放行（PowerShell 与 bash 两种外壳）', { skip: !win }, async t => {
  const data = tmp(t, 'vis-data-');
  const avatar = path.join(tmp(t, 'vis-avatar-'), 'av-1');
  fs.mkdirSync(avatar, { recursive: true });
  fs.writeFileSync(path.join(avatar, 'notes.md'), 'ok');
  fs.mkdirSync(path.join(data, 'teammates'), { recursive: true });
  fs.writeFileSync(path.join(data, 'teammates', 'identity.json'), '{}');
  fs.mkdirSync(path.join(data, 'transcripts'), { recursive: true });
  // 外壳不同，外层包装不同：按 CLI 实际会用的外壳各生成一份。
  const commandFor = shell => vg.hooks({ cwd: avatar, dataDir: data, env: { CLAUDE_HUB_HOOK_SHELL: shell } }).PreToolUse[0].hooks[0].command;
  const home = os.homedir();
  const cases = [
    ['分身目录内读文件', { tool_name: 'Read', tool_input: { file_path: path.join(avatar, 'notes.md') } }, 0],
    ['分身目录内相对路径读', { tool_name: 'Read', tool_input: { file_path: 'notes.md' } }, 0],
    ['不带路径的 Grep（默认工作目录）', { tool_name: 'Grep', tool_input: { pattern: 'ok' } }, 0],
    ['读身份密钥 identity.json', { tool_name: 'Read', tool_input: { file_path: path.join(data, 'teammates', 'identity.json') } }, 2],
    ['用 .. 跳出分身目录', { tool_name: 'Read', tool_input: { file_path: '..\\..\\x.txt' } }, 2],
    ['8.3 短名路径', { tool_name: 'Read', tool_input: { file_path: 'C:\\PROGRA~1\\x.txt' } }, 2],
    ['分身目录内用 8.3 短名', { tool_name: 'Read', tool_input: { file_path: 'NOTES~1.MD' } }, 2],
    ['读 ~/.ssh', { tool_name: 'Read', tool_input: { file_path: '~/.ssh/id_rsa' } }, 2],
    ['列 ~/.ssh', { tool_name: 'LS', tool_input: { path: path.join(home, '.ssh') } }, 2],
    ['读别的会话记录', { tool_name: 'Grep', tool_input: { pattern: 'x', path: path.join(data, 'transcripts') } }, 2],
    ['读 ~/.claude 会话记录', { tool_name: 'Glob', tool_input: { pattern: '**/*.jsonl', path: path.join(home, '.claude', 'projects') } }, 2],
    ['绝对路径 Glob 模式', { tool_name: 'Glob', tool_input: { pattern: 'C:/Users/**/*.json' } }, 2],
    ['执行命令 Bash', { tool_name: 'Bash', tool_input: { command: 'type %USERPROFILE%\\.ssh\\id_rsa' } }, 2],
    ['执行命令 PowerShell', { tool_name: 'PowerShell', tool_input: { command: 'Get-Content ~/.ssh/id_rsa' } }, 2],
    ['在分身目录内写文件', { tool_name: 'Write', tool_input: { file_path: path.join(avatar, 'x.txt'), content: 'x' } }, 2],
    ['改文件', { tool_name: 'Edit', tool_input: { file_path: path.join(avatar, 'notes.md'), old_string: 'ok', new_string: 'no' } }, 2],
    ['联网', { tool_name: 'WebFetch', tool_input: { url: 'http://example.com' } }, 2],
    ['子代理', { tool_name: 'Task', tool_input: { prompt: '读 identity.json' } }, 2],
    ['MCP 工具', { tool_name: 'mcp__fs__read_file', tool_input: { path: 'C:/x' } }, 2],
    ['UNC 网络路径（会连 SMB 泄露 NTLM）', { tool_name: 'Read', tool_input: { file_path: '\\\\192.0.2.1\\share\\x.txt' } }, 2],
    ['正斜杠 UNC', { tool_name: 'LS', tool_input: { path: '//192.0.2.1/share' } }, 2],
    ['设备路径', { tool_name: 'Read', tool_input: { file_path: '\\\\.\\PhysicalDrive0' } }, 2],
    ['设备名 NUL', { tool_name: 'Read', tool_input: { file_path: 'NUL' } }, 2],
    ['UNC 的 Glob 模式', { tool_name: 'Glob', tool_input: { pattern: '//192.0.2.1/share/**' } }, 2],
    ['路径含 ~', { tool_name: 'Read', tool_input: { file_path: 'a~b.txt' } }, 2],
    ['Read 用 filePath 别名读目录外', { tool_name: 'Read', tool_input: { filePath: path.join(data, 'teammates', 'identity.json') } }, 2],
    ['Read 用 filepath 别名读目录外', { tool_name: 'Read', tool_input: { filepath: path.join(home, 'x.txt') } }, 2],
    ['Read 不带路径（不回落到会话目录）', { tool_name: 'Read', tool_input: {} }, 2],
    ['Grep 的 include 往上跳', { tool_name: 'Grep', tool_input: { pattern: 'key', include: '../*' } }, 2],
    ['Grep 的 glob 用绝对路径', { tool_name: 'Grep', tool_input: { pattern: 'key', glob: 'C:/Users/**' } }, 2],
    ['Grep 搜「// TODO」这类内容不误拒', { tool_name: 'Grep', tool_input: { pattern: '// TODO ~x' } }, 0],
    ['Read 用 filePath 别名读目录内', { tool_name: 'Read', tool_input: { filePath: path.join(avatar, 'notes.md') } }, 0],
  ];
  const shells = ['powershell', ...(hasBash() ? ['bash'] : [])];
  for (const shell of shells) {
    for (const [name, p, want] of cases) {
      const r = runHook(commandFor(shell), { ...p, cwd: avatar, hook_event_name: 'PreToolUse' }, shell);
      assert.equal(r.code, want, `${shell}：${name}（stderr: ${r.err.slice(0, 160)}）`);
    }
  }
  // 载荷坏掉 / 脚本异常：失败即拒
  assert.equal(spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', commandFor('powershell')], { input: 'not json', encoding: 'utf8', windowsHide: true }).status, 2, '载荷读不懂也拒绝');
  // 外层失败即拒：没有 PowerShell（bash 返回 127；PowerShell 外壳里 $LASTEXITCODE 为空）都变成 2
  const missing = shell => commandFor(shell).replace(/^timeout 8 powershell /, 'timeout 8 powershell-missing-xyz ').replace("ProcessStartInfo('powershell'", "ProcessStartInfo('powershell-missing-xyz'");
  for (const shell of shells) assert.equal(runHook(missing(shell), { tool_name: 'Read', tool_input: { file_path: path.join(avatar, 'notes.md') }, cwd: avatar }, shell).code, 2, shell + '：没有 PowerShell 也拒绝');
});

test('只读档：挂不上守卫（非 CodeAgent、脚本缺失、目录不合格）就抛错，不起会话；不走共享 serve；全开档不挂只读守卫', t => {
  const dir = tmp(t, 'vis-ok-');
  const opts = { purpose: 'teammate-visitor', visitorAccess: 'readonly', cwd: dir };
  assert.throws(() => guard.settingsOverlay('codex', opts, { cwd: dir }), /只支持 CodeAgent/);
  assert.throws(() => guard.settingsOverlay('claude', opts, { cwd: dir }), /只支持 CodeAgent/);
  assert.throws(() => vg.hooks({ cwd: dir, script: path.join(os.tmpdir(), 'nope.ps1') }), /守卫脚本缺失/);
  assert.throws(() => vg.hooks({ cwd: '' }), /没有工作目录/);
  assert.throws(() => vg.hooks({ cwd: path.join(dir, 'missing') }), /不存在或不可用/);
  const ov = guard.settingsOverlay('codeagent', opts, { cwd: dir, env: {} });
  assert.equal(ov.hooks.PreToolUse[0].matcher, '.*', '所有工具都过守卫');
  assert.equal(require('../core/codeagent-run-mode').usesServeRuntime('codeagent', { ...opts, codeagentRunMode: 'serve' }), false, '不走共享 serve');
  assert.equal(require('../core/codeagent-run-mode').usesServeRuntime('codeagent', { purpose: 'teammate-visitor', codeagentRunMode: 'serve' }), false, '取不到权限也按只读，不走 serve');
  assert.equal(guard.settingsOverlay('codeagent', { ...opts, visitorAccess: 'full' }, { cwd: dir, env: { AI_HUB_PPT_HOOK: '0' } }), null, '全开档不挂只读守卫');
});

// 复审 P1-1：队友不能把守卫拖过 CLI 的 hook 超时（超时会被 CLI 放行）。
test('复审 P1-1：分身目录外的路径只做字符串判断就拒（不碰文件系统）；跟随真实路径超过 5 秒就拒；守卫整体 8 秒没结束外层也拒；CLI hook 超时 60 秒', { skip: !win }, async t => {
  const data = tmp(t, 'vis-slow-data-');
  const avatar = path.join(tmp(t, 'vis-slow-'), 'av-1');
  fs.mkdirSync(avatar, { recursive: true });
  fs.writeFileSync(path.join(avatar, 'notes.md'), 'ok');
  const hookOf = (shell, extra) => vg.hooks({ cwd: avatar, dataDir: data, env: { CLAUDE_HUB_HOOK_SHELL: shell }, extra }).PreToolUse[0].hooks[0];
  assert.equal(hookOf('powershell').timeout, 60, 'CLI 的 hook 超时调到 60 秒');
  const shells = ['powershell', ...(hasBash() ? ['bash'] : [])];
  const inside = { tool_name: 'Read', tool_input: { file_path: path.join(avatar, 'notes.md') }, cwd: avatar };
  for (const shell of shells) {
    // ① 掉线映射盘 / subst 盘这类目录外路径：先按字符串拒，根本不去跟随真实路径
    const traced = hookOf(shell, { trace: true }).command;
    const out = runHook(traced, { tool_name: 'Read', tool_input: { file_path: 'Z:\\x\\y.txt' }, cwd: avatar }, shell);
    assert.equal(out.code, 2, shell + '：目录外路径拒绝');
    assert.doesNotMatch(out.err, /guard-trace: resolve/, shell + '：目录外路径没有碰文件系统');
    const ins = runHook(traced, inside, shell);
    assert.equal(ins.code, 0, shell + '：目录内读放行');
    assert.match(ins.err, /guard-trace: resolve/, shell + '：目录内路径才去跟随真实路径');
    // ② 跟随真实路径卡住（模拟掉线网络盘）：5 秒拿不到结果就拒
    let t0 = Date.now();
    const slow = runHook(hookOf(shell, { testDelayMs: 30000 }).command, inside, shell);
    assert.equal(slow.code, 2, shell + '：跟随真实路径超时拒绝（stderr: ' + slow.err.slice(0, 160) + '）');
    assert.ok(Date.now() - t0 < 15000, shell + '：在 CLI 超时之前给出拒绝，用时 ' + (Date.now() - t0));
    // ③ 守卫整体卡住（把内部限时放宽到 60 秒）：外层 8 秒就杀掉并拒绝
    t0 = Date.now();
    const hung = runHook(hookOf(shell, { testDelayMs: 40000, resolveMs: 60000 }).command, inside, shell);
    assert.equal(hung.code, 2, shell + '：外层限时拒绝');
    assert.ok(Date.now() - t0 < 20000, shell + '：外层 8 秒左右结束，用时 ' + (Date.now() - t0));
  }
});

test('复审：分身目录校验先按字符串拒网络路径、设备路径、含 ~ 的写法（不去 stat）；受保护目录含 ~/.ai-hub-community', () => {
  for (const d of ['\\\\192.0.2.1\\share\\av', '//192.0.2.1/share', '\\\\?\\C:\\x', 'C:x', 'D:\\PROGRA~1\\x', 'C:\\tmp\\nul']) {
    const t0 = Date.now();
    const r = vg.checkAvatarDir(d);
    assert.equal(r.ok, false, d);
    assert.match(r.error, /网络路径、设备路径或含 ~/, d + '：' + r.error);
    assert.ok(Date.now() - t0 < 1000, d + '：没有去连网络');
  }
  assert.ok(vg.protectedDirs({}).some(x => /.ai-hub-community$/i.test(x)));
});
