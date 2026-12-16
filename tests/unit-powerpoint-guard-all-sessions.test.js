'use strict';
// PowerPoint 底线覆盖全部会话（2026-12-11，core/powerpoint-guard.js）。
// 撤掉 session-manager 里追加 promptSection 的那一项，用例 1、2 失败；撤掉共享 serve 的 settingsFile，用例 5 失败；
// 成员 serve 叠加了 DENY，用例 6 失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SessionManager } = require('../core/session-manager');
const { createHubRulesStore } = require('../core/hub-rules');
const guard = require('../core/powerpoint-guard');

function manager(t, { rulesOn = true } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-guard-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = createHubRulesStore({ dataDir, env: {}, loadPersonal: () => null });
  store.setEnabled(rulesOn);
  const m = Object.create(SessionManager.prototype);
  m.memoryService = { hubRules: store };
  return m;
}
const read = r => fs.readFileSync(r.file, 'utf8');

// serve 的 deny 规则按字面通配匹配（* 任意串）；这里按区分大小写模拟，最严的情形。
function denied(tool, command, rules = guard.DENY) {
  return rules.some(rule => {
    const m = /^(\w+)\((.*)\)$/.exec(rule);
    if (!m || m[1] !== tool) return false;
    const re = new RegExp('^' + m[2].split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 's');
    return re.test(command);
  });
}

test('用例 1：普通 CodeAgent 会话、Claude 会话、规则页全关时都带 PowerPoint 底线（含「先复制再改」）', t => {
  for (const rulesOn of [true, false]) {
    const m = manager(t, { rulesOn });
    for (const kind of ['codeagent', 'claude']) {
      const r = m.hubRulesSystemPrompt({ kind });
      assert.ok(r && r.file, `${kind} rulesOn=${rulesOn}`);
      const text = read(r);
      assert.ok(text.includes('## PowerPoint 底线'));
      assert.ok(text.includes('只关闭自己打开的那一份'));
      assert.ok(text.includes('先复制一份新文件'));
      assert.match(r.label, /PowerPoint 底线/);
    }
  }
});

test('用例 2：组队成员、群聊成员、自动分配任务会话也带；写作、场景会话照旧整体跳过', t => {
  const m = manager(t);
  for (const opts of [{ hubTeamMember: true }, { meetingId: 'm1' }, { purpose: 'company-assistant' }]) {
    assert.ok(read(m.hubRulesSystemPrompt({ kind: 'codeagent', ...opts })).includes('## PowerPoint 底线'), JSON.stringify(opts));
  }
  assert.equal(m.hubRulesSystemPrompt({ kind: 'codeagent', purpose: 'writing' }), null);
  assert.equal(m.hubRulesSystemPrompt({ kind: 'codeagent', purpose: 'scene-life' }), null);
});

test('用例 3：deny 拦下按进程名结束 PowerPoint、命令里退出 PowerPoint 的常见写法', () => {
  const bad = [
    ['PowerShell', 'Stop-Process -Name POWERPNT -Force'],
    ['PowerShell', 'Get-Process powerpnt | Stop-Process'],
    ['PowerShell', 'Get-Process POWERPNT | ForEach-Object { $_.Kill() }'],
    ['PowerShell', 'kill -Name POWERPNT'],
    ['PowerShell', 'spps -n powerpnt'],
    ['Bash', 'taskkill /F /IM POWERPNT.EXE'],
    ['Bash', 'taskkill //f //im powerpnt.exe'],
    ['Bash', 'cmd /c "taskkill /im POWERPNT.EXE /t /f"'],
    ['Bash', 'wmic process where name="POWERPNT.EXE" call terminate'],
    ['PowerShell', '$pp = New-Object -ComObject PowerPoint.Application; $p = $pp.Presentations.Open($f); $p.SaveAs($o); $pp.Quit()'],
    ['Bash', 'python -c "import win32com.client as w; a=w.Dispatch(\'PowerPoint.Application\'); a.Quit()"'],
    // 复审 12-11 补的写法
    ['PowerShell', 'Stop-Process -Name PowerPnt -Force'],
    ['Bash', 'TaskKill /F /IM POWERPNT.EXE'],
    ['PowerShell', 'Get-Process powerpnt | kill'],
    ['PowerShell', 'Get-Process POWERPNT | spps'],
    ['Bash', 'wmic process where name="POWERPNT.EXE" Delete'],
    ['PowerShell', '(Get-Process POWERPNT).CloseMainWindow()'],
    ['PowerShell', 'Get-CimInstance Win32_Process -Filter "Name=\'POWERPNT.EXE\'" | Invoke-CimMethod -MethodName Terminate'],
    ['PowerShell', '$pp = [Runtime.InteropServices.Marshal]::GetActiveObject("PowerPoint.Application"); $pp.ActivePresentation.Close()'],
  ];
  for (const [tool, cmd] of bad) assert.ok(denied(tool, cmd), `应拦：${tool} ${cmd}`);
});

test('用例 4：正常的查看、生成、只关自己那一份不被误拦', () => {
  const ok = [
    ['PowerShell', 'Get-Process POWERPNT -ErrorAction SilentlyContinue'],
    ['Bash', 'tasklist /FI "IMAGENAME eq POWERPNT.EXE"'],
    ['Bash', 'wmic process where name="POWERPNT.EXE" get ProcessId'],
    ['Bash', 'grep -rn POWERPNT skills/ppt-make.md'],
    ['Bash', 'python make_deck.py --out D:/work/汇报-AI修改-1211.pptx'],
    ['PowerShell', '$pp = New-Object -ComObject PowerPoint.Application; $p = $pp.Presentations.Open($f, -1, 0, 0); try { $p.SaveAs($o) } finally { $p.Close() }'],
    ['Bash', 'npm run lint && echo skill ok'],
    ['PowerShell', 'Get-Service sppsvc; Get-Process POWERPNT'],
    ['Bash', 'wmic process where name="POWERPNT.EXE" get ProcessId && git branch --delete feat-ppt'],
  ];
  for (const [tool, cmd] of ok) assert.ok(!denied(tool, cmd), `不应拦：${tool} ${cmd}`);
});

test('用例 5：共享 serve 的叠加设置文件：内容是 deny、重复调用不重写、开关为 0 时不挂；会话启动处把它交给共享 serve', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-guard-serve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = guard.serveSettingsFile(dir, { env: {} });
  assert.ok(file && fs.existsSync(file));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).permissions.deny, guard.DENY);
  const mtime = fs.statSync(file).mtimeMs;
  assert.equal(guard.serveSettingsFile(dir, { env: {} }), file);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.equal(guard.serveSettingsFile(dir, { env: { AI_HUB_PPT_HOOK: '0' } }), '');
  assert.equal(guard.serveSettingsFile('', { env: {} }), '');
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  // 个人共享后台统一由 personalSharedServe 取（预热共用同一入口）：普通后台和按需网关两条路都带 PowerPoint 叠加设置，建会话走这个入口。
  const fn = src.slice(src.indexOf('function personalSharedServe'), src.indexOf('return { disabledMcp, acquire }'));
  // 2026-12-17：设置改由 core/serve-guard-settings.js 出（不受限、没配对时就是这份 PowerPoint 设置；受限时再加上传拦截）。
  assert.match(fn, /const settings = \(\) => require\('\.\/serve-guard-settings'\)\.sharedServeSettings\(dataDir, \{ env \}\);/);
  assert.ok(fn.includes('const plain = () => { const s = settings(); return acquireHost({') && fn.includes('disabledMcp, cardHome: true, dataDir, settingsFile: s.file, settingsOptional: !s.required,'));
  assert.ok(fn.includes('acquireLazyMcpHost({ config, env, dataDir, disabledMcp,') && fn.includes('settingsFile: s.file, settingsOptional: !s.required, shared: plain });'));
  assert.match(src, /personalSharedServe\(\{ opts, config, env, dataDir,/);
});

test('用例 6：卡片成员专用 serve 不叠加 PowerPoint deny（成员守卫逐条精判，负责人可放行）', () => {
  const { memberSettings } = require('../core/member-card-serve');
  const deny = memberSettings({ dataDir: path.join(os.tmpdir(), 'x'), sid: 's1' }).permissions.deny;
  for (const rule of guard.DENY) assert.ok(!deny.includes(rule), rule);
});

test('用例 7：系统提示告诉模型卡片里退出 PowerPoint 会被拦、被拦后怎么改；共享 serve 的设置是可去掉的加固项', () => {
  assert.ok(guard.PROMPT_TEXT.includes('会被 Hub 直接拦下'));
  assert.ok(guard.PROMPT_TEXT.includes('只关闭自己打开的那一份'));
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  // 只有 PowerPoint 拦截时可去掉；带上传拦截（受限电脑）时不可去掉（core/serve-guard-settings.js required）。
  assert.ok(src.includes('settingsFile: s.file, settingsOptional: !s.required,'));
  const { sharedServeSettings } = require('../core/serve-guard-settings');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-guard-opt-'));
  try { assert.deepEqual(sharedServeSettings(dir, { env: {}, uploadDeny: () => [] }), { file: guard.serveSettingsFile(dir, { env: {} }), required: false }); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// 共享 serve：设置变了且空闲 → 换新；还有会话在用 → 沿用；带设置起不来 → 去掉设置重起一次（成员 serve 不去掉）。
test('用例 8：共享 serve 按叠加设置换新与兜底', async t => {
  const { ServeHost, acquireHost } = require('../core/codeagent-serve-host');
  const configDir = path.join(os.tmpdir(), 'ppt-guard-host-' + process.pid);
  const realStart = ServeHost.prototype._start, realStop = ServeHost.prototype.stop;
  const starts = [];
  ServeHost.prototype._start = async function () {
    starts.push(this.settingsFile);
    if (this.failWith && this.settingsFile) throw new Error('unknown option --settings');
    this.proc = { pid: 1 }; return this;
  };
  ServeHost.prototype.stop = async function () { this.stopped = true; clearTimeout(this.idleTimer); };
  t.after(() => { ServeHost.prototype._start = realStart; ServeHost.prototype.stop = realStop; });
  const a = acquireHost({ command: 'codeagent', configDir, settingsFile: '' });
  a.release(); clearTimeout(a.idleTimer);
  const b = acquireHost({ command: 'codeagent', configDir, settingsFile: 'S1' });
  assert.notEqual(a, b, '空闲时设置变了换新');
  assert.ok(a.stopped);
  // 2026-12-17 起：还有会话在用时旧 serve 改名留给它们，新会话起新 serve（审查 P0-2：配对后新卡片不能借到没有上传拦截的旧后台）。
  const c = acquireHost({ command: 'codeagent', configDir, settingsFile: '' });
  assert.notEqual(c, b, '还有会话在用：新会话起新 serve');
  assert.ok(!b.stopped, '旧 serve 留给在用的会话');
  assert.match(b.key, /#retired-\d+$/);
  assert.equal(acquireHost({ command: 'codeagent', configDir, settingsFile: '' }), c, '同设置照常共用');
  c.release(); c.release(); await c.stop(); b.release(); await b.stop();
  const opt = new ServeHost({ command: 'codeagent', configDir, settingsFile: 'S2', settingsOptional: true });
  opt.failWith = true;
  await opt.ensure();
  assert.equal(opt.settingsFile, '');
  assert.equal(opt.settingsWanted, 'S2', '仍按原请求比对，不每次停掉重起');
  const strict = new ServeHost({ command: 'codeagent', configDir, settingsFile: 'S3' });
  strict.failWith = true;
  await assert.rejects(strict.ensure());
  assert.deepEqual(starts.slice(-3), ['S2', '', 'S3']);
});

// 12-11 急修：CodeAgent 解析 Tool(...) 时中间多出的括号报「Invalid permission rule ... Mismatched parentheses」、整条跳过。
test('用例 9：每条 deny 规则去掉外层 Tool(...) 后不含括号；生成的设置文件同样逐条检查', t => {
  const check = rules => {
    for (const rule of rules) {
      const m = /^(Bash|PowerShell)\((.*)\)$/s.exec(rule);
      assert.ok(m, `格式：${rule}`);
      assert.ok(!/[()]/.test(m[2]), `中间带括号：${rule}`);
    }
  };
  check(guard.DENY);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-guard-parens-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  check(JSON.parse(fs.readFileSync(guard.serveSettingsFile(dir, { env: {} }), 'utf8')).permissions.deny);
  for (const cmd of ['(Get-Process POWERPNT).Kill()', '(Get-Process powerpnt).CloseMainWindow()']) assert.ok(denied('PowerShell', cmd), cmd);
});
