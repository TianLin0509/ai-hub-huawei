'use strict';
const os = require('node:os');
const fs = require('node:fs');
// WeLink 导出界面驱动的让路闸门和识别规则（2026-12-23，2026-12-24 改为全程后台）。
// 起因：公司实测时，对方在别的程序里持续工作、停手约 5 秒，探针就把 WeLink 切到前台。现在驱动不碰焦点、鼠标、键盘，
// 但会换掉 WeLink 里打开的会话，所以仍要人不在才动：没锁屏要闲置满 3 分钟；中途有任何输入或解锁，立刻停。
// 这里直接跑驱动脚本自带的 -SelfTest（同一份 C# 代码，换成假的系统接口和画出来的图标），不碰真实窗口。
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'core', 'company-assistant', 'welink-export-driver.ps1');
const win = process.platform === 'win32';

test('自动补齐：注册表拒绝其他程序，回退系统级安装并复用已验证路径', async t => {
  const file = require.resolve('../core/company-assistant/welink-export-driver'), old = require.cache[file];
  const exe = 'C:\\Tests\\WeLinkPC.exe', checked = [], calls = [];
  delete require.cache[file];
  t.after(() => { if (old) require.cache[file] = old; else delete require.cache[file]; });
  t.mock.method(require('node:child_process'), 'execFileSync', (cmd, args, opts) => {
    assert.equal(cmd, 'reg.exe'); assert.equal(args[0], 'query'); assert.ok(opts.windowsHide);
    if (args[2] === '/v') return Buffer.from('  AppData   REG_SZ   C:\\Tests\\AppData\r\n');
    checked.push(args[1].slice(0, 4));
    const value = args[1].startsWith('HKCU') ? 'C:\\Tests\\Another.exe' : exe;
    return Buffer.from('  (default)   REG_SZ   "' + value + '" "%1" --extra\r\n');
  });
  const { openChat } = require(file);
  t.mock.method(fs, 'existsSync', p => p === exe);
  const opts = { appData: 'C:\\Tests\\AppData', spawnImpl: (app, args) => { calls.push([app, args.length]); return { unref() {} }; } };
  for (let i = 0; i < 2; i++) assert.ok((await openChat({ id: '00123456' }, opts)).ok);
  assert.deepStrictEqual(checked, ['HKCU', 'HKLM']);
  assert.deepStrictEqual(calls, [[exe, 1], [exe, 1]]);
});

test('自动补齐：直接唤起只接受合法号码、同一用户目录和单参数，无 shell', async () => {
  const { openChat } = require('../core/company-assistant/welink-export-driver');
  const calls = []; let freed = 0;
  const opts = { appData: 'C:\\App\\', realAppData: 'c:/app', resolveExe: () => 'C:\\WeLinkPC.exe',
    spawnImpl: (...args) => { calls.push(args); return { pid: 88, unref() { freed++; } }; } };
  for (const c of [{ id: '1234&dir' }, { id: '1234', group: true }, { id: 'a12345', group: true }, { id: 'abcde12345' }])
    assert.equal((await openChat(c, opts)).reason, 'bad-id');
  const c = { id: 'wx0123456' };
  assert.equal((await openChat(c, { ...opts, appData: 'D:\\temp' })).reason, 'other-profile');
  assert.equal((await openChat(c, { ...opts, resolveExe: () => '' })).reason, 'no-exe');
  assert.equal((await openChat(c, { ...opts, spawnImpl: () => { throw Error(); } })).reason, 'start-failed');
  assert.equal((await openChat(c, { ...opts, spawnImpl: () => {
    const child = new (require('node:events').EventEmitter)();
    child.unref = () => {}; process.nextTick(() => child.emit('error', new Error('启动失败')));
    return child;
  } })).reason, 'start-failed');
  assert.deepStrictEqual(await openChat(c, opts), { ok: true, pid: 88 });
  assert.ok((await openChat({ id: '12345678', group: true }, opts)).ok);
  assert.equal(freed, 2); assert.equal(calls.length, 2);
  for (const [exe, args, flags] of calls) {
    assert.equal(exe, opts.resolveExe()); assert.equal(args.length, 1);
    assert.deepStrictEqual(flags, { windowsHide: true, detached: true, stdio: 'ignore' });
  }
  assert.match(calls[0][1][0], /account=wx0123456$/); assert.match(calls[1][1][0], /groupId=12345678$/);
});

test('审查回归 B1：同一用户目录经目录联结/短路径别名访问时仍识别为同一目录', { skip: !win }, async t => {
  const { openChat } = require('../core/company-assistant/welink-export-driver');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-prof-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const realDir = path.join(base, 'LongProfileDirName');
  const linkDir = path.join(base, 'SHORTP~1');
  fs.mkdirSync(realDir);
  fs.symlinkSync(realDir, linkDir, 'junction');
  const res = await openChat({ id: 'wx0123456' }, {
    appData: linkDir,
    realAppData: realDir,
    resolveExe: () => 'C:\\WeLinkPC.exe',
    spawnImpl: () => ({ pid: 99, unref() {} }),
  });
  assert.deepStrictEqual(res, { ok: true, pid: 99 });
});

let cases = null;
test('启动等松手，驱动自己拉起后有新输入照常停，未接管才放行', { skip: !win }, () => {
  assert.equal(run().linkPopped, true);
  assert.equal(run().blockedPop, false);
  assert.deepStrictEqual(arr(run().launch), [false, true, 'ok', 'ok', 'user', 'user', 'popped']);
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(src, /if\(Test-Path -LiteralPath \(Join-Path \$Out 'stop'\)\)\{ Quit 'aborted' \$true \}/);
  assert.doesNotMatch(src.split('}finally{').at(-1), /::Push\(/);
  for (const line of src.split(/\r?\n/).filter(l => /::(?:Down|MoveHeld|Up)\(/.test(l))) assert.match(line, /Ok; \[WLDrv\.Win\]::/);
});
function run() {
  if (cases) return cases;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', SCRIPT, '-SelfTest'], { encoding: 'utf8', windowsHide: true, timeout: 90000 });
  const line = out.split(/\r?\n/).find(l => l.startsWith('WLTEST='));
  assert.ok(line, '自测没有输出结果');
  cases = JSON.parse(line.slice(7));
  return cases;
}
const arr = v => (Array.isArray(v) ? v : v == null ? [] : [v]);

test('当前桌面与会话锁状态一致，异常标志、错会话、查询失败回退，图标提示失效仍能找回', { skip: !win }, () => {
  const r = run();
  assert.equal(r.lockAgreement, true);
  assert.equal(r.wtsSession, true);
  assert.deepEqual(r.lockPaths, [true, false, true, false, true, false, true, false]);
  assert.deepEqual(r.toolbarHint, [true, true, true]);
});

test('文件夹对话框只查指定进程，三个控件单次遍历，缺一仍拒绝', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const pick = src.slice(src.indexOf('function Folder-Dialog'), src.indexOf('function Tap('));
  assert.match(pick, /NativeDialogs\(\$owner\)/);
  assert.match(pick, /DialogControls\(\$h\)/);
  assert.doesNotMatch(pick, /Natives|Get-Process|::Ctl\(/);
  const controls = src.match(/public static IntPtr\[\] DialogControls\([^]*?\n  \}/)?.[0] || '';
  assert.equal(controls.match(/EnumChildWindows\(/g)?.length, 1);
  assert.match(controls, /1152/);
  assert.match(src, /HasExplorer\(\)[^\n]*Popped/);
});

test('没锁屏：停手 5 秒、2 分 59 秒都不开始；满 3 分钟才开始，中途有人动键鼠就停住，之后一律不再动', { skip: !win }, () => {
  const r = run(); assert.strictEqual(r.pause5s, 'busy'); assert.deepStrictEqual(arr(r.idle179), ['busy', 'busy']); assert.deepStrictEqual(arr(r.userBack), ['ok', 'ok', 'user', 'user']);
  assert.strictEqual(r.noBegin, 'init');
});

test('锁着屏可以直接开始；一解锁就停，再锁上也不接着动；开始后才锁屏不影响', { skip: !win }, () => {
  const r = run(); assert.deepStrictEqual(arr(r.unlocked), ['ok', 'ok', 'user', 'user']); assert.deepStrictEqual(arr(r.lockedLater), ['ok', 'ok', 'user']); // 中途锁屏不影响，再解锁就是人回来了
});

test('本人同意边用边导：动键鼠不停；刚点开始/挪鼠标时自弹不误停，刚在别处打字时自弹立刻停，WeLink 在前台默认停，停住后零漏点', { skip: !win }, () => {
  // attended 12 步：普通放行 → 刚点开始/挪鼠标(2秒前输入,无新打字/点击)WeLink自弹不误停 → 动手即user且锁死 → WeLink在前台默认busy → 仅上一位自弹且零输入才放行 → 期间有新输入仍busy → 刚在别处打字(KeyRecent)自弹立即popped → 启动后新点击(ClickRecent如点任务栏)切进WeLink立即user
  assert.deepStrictEqual(arr(run().attended), ['ok', 'ok', 'ok', 'user', 'user', 'busy', 'ok', 'busy', 'ok', 'popped', 'ok', 'user']);
  // hands 12 步：初始化/挪鼠标/拖副屏小条(btn,!over)/副屏滚轮(!over)均不算动手也不算打字；键盘(key)算动手且算打字并按窗超时；WeLink上点击和滚轮算动手不算打字
  assert.deepStrictEqual(arr(run().hands), [false, false, false, false, false, true, true, false, false, true, false, true]);
  // 停住后零漏点（直接调用运行期同函数 Ok，覆盖 user、popped、stop 文件三路）：停住前做 1 步，停住后再试 4 次（含恢复前台后）执行次数均为 0
  assert.deepStrictEqual(arr(run().noLeak), ['1,0,user', '1,0,popped', '1,0,']);
  // 静态守卫：运行时（finally 清理外）每次 Win32 动作（Click/ClickFast/Drag/Open/SetText/Push/Raise/Edge/Unfold/Lost/ToBack/Hover）都必须紧贴 Ok 闸门
  const runtime = require('node:fs').readFileSync(SCRIPT, 'utf8').split('# —— 实际运行').pop().split('}finally{')[0];
  const lines = runtime.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    if (/^\s*#/.test(l) || !/\[WLDrv\.Win\]::(Click|ClickFast|Drag|Open|SetText|Push|Raise|Edge|Unfold|UnfoldEdge|Lost|ToBack|Hover)\(/.test(l)) continue;
    const ctx = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
    assert.match(ctx, /\bOk\b/, `第 ${i + 1} 行 Win32 动作前缺少 Ok 闸门: ${l.trim()}`);
  }
});

test('会话列表认人：工号省掉前面的 0 也认；同名不同工号、消息预览、差一位的工号都不当成这个人', { skip: !win }, () => {
  assert.deepStrictEqual(arr(run().who), ['id', 'id', 'name', '', 'bare', '', '']);
  // 导完弹出的文件夹窗口：只认导出目录里的；每种结局都说得出来，不能悄悄吞掉
  assert.deepStrictEqual(arr(run().folder), ['closed', 'none', 'left', 'mixed', 'error']);
  assert.deepStrictEqual(arr(run().within), [true, true, false, false, false]);
  // 翻列表看未读：同名异号、名字后面还有字的，不算看到了这个人
  assert.deepStrictEqual(arr(run().seen), ['id', 'bare', '', '', '', '']);
});

test('群聊预览最后一行正好是目标的姓名工号：不当成这个人的会话', { skip: !win }, () => {
  assert.deepStrictEqual(arr(run().preview), [true, false]);
});

test('日历：月份读不全不乱认；按两个月份标题的位置推出日期格子和翻月箭头，2 倍缩放也对；不在这两个月里不给位置', { skip: !win }, () => {
  const r = run(), j = 2026 * 12; assert.deepStrictEqual(arr(r.month), [j + 8, j + 9, j, -1, -1]);
  assert.deepStrictEqual(arr(r.day), ['531,407', '950,542', '1062,814', true]); // 前两个是真机量到的位置（误差 1 像素内）
  assert.deepStrictEqual(arr(r.prev), ['382,295', '354,295']);
});

test('图标：三种缩放都能认出工具条最右一个和朝上的导出箭头；箭头反过来（导入）或间距不对就不给位置', { skip: !win }, () => {
  const r = run(); assert.deepStrictEqual(arr(r.icons), Array(3).fill('1224,587 1217 True')); assert.strictEqual(r.noIcons, true);
});

test('滚动条：旁边有整行高亮时只认细滑块；没有滑块时不把高亮行当滑块去拖。右侧栏开着时不点栏里的图标', { skip: !win }, () => {
  const r = run(); assert.deepStrictEqual(arr(r.thumb), ['120,150', 'none']); assert.strictEqual(r.panel, true); assert.deepStrictEqual(arr(r.shift), [400, -1]); // 两屏对出内容走了 400 像素；对不上说明跨屏了 assert.deepStrictEqual(arr(r.blue), ['580,500,643,529', '580,500,643,529']); // 蓝色确认按钮
});

// 在模拟的会话列表上跑驱动里翻列表那一段
const simOf = (...a) => new Promise((ok, no) => require('node:child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(__dirname, 'fixtures', 'welink-export-list-sim.ps1'), '-Driver', SCRIPT, ...a.map(String)], { encoding: 'utf8', windowsHide: true, timeout: 90000 }, (e, out, err) => (e ? no(new Error(err.slice(0, 600))) : ok(/SIM=(.*)/.exec(out)?.[1].trim()))));
test('会话列表很长、滑块缩到最小时也不跳过任何人：700 个会话里靠上、中间、最底、只能按姓名认的都找得到；不在列表里的翻到底就停', { skip: !win }, async () => {
  const sim = async (...a) => (await simOf(...a)).split(' ').slice(0, 2).join(' ');
  const got = await Promise.all([['-Target', 12], ['-Target', 433], ['-Target', 698], ['-Target', 351, '-Mode', 'name'], ['-Target', 520, '-Mode', 'bare'], ['-Target', -9], ['-Total', 8, '-Target', 6]].map(a => sim(...a)));
  assert.deepStrictEqual(got, ['12 id', '433 id', '698 id', '351 name', '520 name', '-1 ', '6 id']);
  // 从记下的位置找：几屏就到；位置不准（目标在它上面）就从头再找，照样找得到
  const near = await Promise.all([['-Target', 433, '-FromAt', -1], ['-Target', 12, '-FromAt', 900]].map(a => simOf(...a)));
  assert.match(near[0], /^433 id [1-8]$/); assert.match(near[1], /^12 id /);
});

test('读名单（welink-cli 取不到时）：几百个会话里带工号的私聊都读出来，红点跟对人', { skip: !win }, async () => {
  const [got] = await Promise.all([simOf('-Target', -9, '-Roster')]), m = /^(\d+)\/(\d+) redwrong(\d+) named(\d+) pages\d+ head\d+$/.exec(got);
  assert.ok(m, got); assert.ok(m[1] / m[2] > 0.97, got); assert.equal(m[3], '0'); assert.equal(m[4], m[1]);
  // 只要最近的一批：读够就停，靠前的一个不少，不翻到底
  const few = await simOf('-Target', -9, '-Roster', '-Max', 60), f = /^(\d+)\/(\d+) redwrong(\d+) named(\d+) pages(\d+) head(\d+)$/.exec(few);
  assert.ok(f, few); assert.ok(+f[1] >= 60 && +f[1] < 90, few); assert.equal(f[3], '0'); assert.ok(+f[6] >= 57, few);
});

test('驱动脚本里没有只差大小写、或只差 script: 前缀的同名变量（PowerShell 当成同一个，会互相覆盖）', () => {
  const code = require('node:fs').readFileSync(SCRIPT, 'utf8').replace(/@'[\s\S]*?\n'@/, '').split(/\r?\n/).filter(l => !/^\s*(#|class |function Quit)/.test(l)).join('\n').split('# —— 实际运行').pop(), seen = {};
  for (const [, scope, name] of code.matchAll(/\$(script:)?([A-Za-z_]\w*)/g)) (seen[name.toLowerCase()] ||= new Set()).add((scope || '') + name);
  const clash = Object.values(seen).filter(s => new Set([...s].map(n => n.replace('script:', ''))).size > 1).map(s => [...s].sort().join(' / '));
  assert.deepStrictEqual(clash, []);
  // 2026-12-26 黄区真机回归：PowerShell 5.1 里 scriptblock 内的 ++$pollVar 只改局部副本，导致轮询兜底永远不触发（step=date reason=no-date）；
  // 跨轮询计数必须用可变哈希表（++$xxxPoll.n）或 $script: 前缀。
  const badPoll = [...code.matchAll(/\+\+\$([A-Za-z_]\w*Poll)\b(?!\.)/g)].map(m => m[0]);
  assert.deepStrictEqual(badPoll, []);
});

test('驱动脚本不抢焦点、不动鼠标、不注入键鼠、不往窗口里打字、不碰剪贴板', () => {
  const code = require('node:fs').readFileSync(SCRIPT, 'utf8').split(/\r?\n/).filter(l => !/^\s*(#|\/\/)/.test(l)).join('\n');
  assert.doesNotMatch(code, /SetForegroundWindow|SendInput|mouse_event|keybd_event|SetCursorPos|Clipboard|0x0102|0x0100\b(?!\))|SendKeys/);
});

const fakeDriver = (line, seen = {}) => (exe, args, opts) => {
  const { EventEmitter } = require('node:events'), child = new EventEmitter(); Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
  seen.args = args; seen.env = opts.env; setImmediate(() => { const dir = args[args.indexOf('-Out') + 1]; child.stdout.emit('data', (typeof line === 'function' ? line(dir) : line) + '\n'); child.emit('close', 0); });
  return child;
};
test('名单兼容四列和五列，完整工号只交给调度，计时只收非负整数', async t => {
  const { drive } = require('../core/company-assistant/welink-export-driver');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-timing-')), log = path.join(workDir, 'timing.jsonl');
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const times = { dlgOpenMs: 12, dlgCloseMs: 13, txtFirstMs: 0, txtReadyMs: 900, expCloseMs: 999, shellCalls: 8,
    okN: 220, lockMs: 123, ocrN: 31, txtStopMs: 450 };
  const r = await drive({}, { list: true, workDir, log, since: Date.now(), spawnImpl: fakeDriver(dir => {
    fs.writeFileSync(path.join(dir, 'list.tsv'), '123456\t星星\t2\t0\t00123456\n987654\t月亮\t3\t1\ncut\t木星\t0\t0\t');
    return 'WLDRV=' + JSON.stringify({ ok: true, ...times, trace: 'okN=220 lockMs=123 ocrN=31 txtStopMs=450 ocrN=星星 okN=-1 lockMs=2.3 txtStopMs=123456789' });
  }) });
  assert.deepStrictEqual(r.people.map(c => c.rawId), ['00123456', '']); assert.deepStrictEqual(r.cut, ['木星']);
  const row = JSON.parse(fs.readFileSync(log, 'utf8'));
  assert.equal(row.trace, 'okN=220 lockMs=123 ocrN=31 txtStopMs=450');
  for (const [key, value] of Object.entries(times)) assert.deepStrictEqual([r[key], row[key]], [value, value]);
  assert.doesNotMatch(JSON.stringify(row), /星星|00123456|987654|木星/);
  const bad = await drive({}, { workDir, since: Date.now(), spawnImpl: fakeDriver('WLDRV={"ok":false,"shellCalls":-1,"txtFirstMs":"星星","okN":-1,"lockMs":1.5,"ocrN":"3","txtStopMs":1e20}') });
  for (const k of ['okN', 'lockMs', 'ocrN', 'txtStopMs']) assert.equal(bad[k], undefined);
  assert.equal(bad.shellCalls, undefined); assert.equal(bad.txtFirstMs, undefined);
});
test('驱动结果：有人在用只算让路；导出成功交回文件，临时目录由 cleanup 收走；没成功自己收走', async t => {
  const fs = require('node:fs'), os = require('node:os'), { drive } = require('../core/company-assistant/welink-export-driver');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-drv-')); t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const since = Date.UTC(2026, 0, 1) - 8 * 3600000, seen = {}, conv = { id: 'z00123456', name: '张三', uniqueName: true };
  const busy = await drive(conv, { since, workDir, spawnImpl: fakeDriver('WLDRV={"ok":false,"stop":true,"user":true,"reason":"busy","step":"begin"}', seen) });
  assert.deepStrictEqual([busy.stop, busy.user], [true, true]); assert.match(busy.why, /离开/); assert.deepStrictEqual(fs.readdirSync(workDir), []);
  assert.strictEqual(seen.args[seen.args.indexOf('-Since') + 1], '2026-01-01'); assert.deepStrictEqual([seen.env.WLDRV_NAME, seen.env.WLDRV_ID, seen.env.WLDRV_ALT], ['张三', 'z00123456', '']);
  const alt = {}; await drive({ ...conv, alt: 'z00765432' }, { since, workDir, spawnImpl: fakeDriver('WLDRV={"ok":false,"reason":"no-link"}', alt) }); assert.strictEqual(alt.env.WLDRV_ALT, 'z00765432'); assert.doesNotMatch(alt.args.join(' '), /00765432/);
  assert.doesNotMatch(seen.args.join(' '), /张三|00123456/); // 别的程序能看到进程命令行，里面不带人名工号
  assert.ok(seen.args.includes('-ByName'));
  const min = await drive(conv, { since, workDir, spawnImpl: fakeDriver('WLDRV={"ok":false,"stop":true,"user":false,"reason":"no-window"}') }); assert.match(min.why, /主窗口/);
  const good = await drive(conv, { since, workDir, spawnImpl: fakeDriver(dir => { const f = path.join(dir, 'a.txt'); fs.writeFileSync(f, 'x'); return 'WLDRV=' + JSON.stringify({ ok: true, dateOk: true, by: 'id' }); }) });
  assert.strictEqual(good.ok, true); assert.strictEqual(good.since, since); assert.ok(fs.existsSync(good.file.path)); good.cleanup(); assert.deepStrictEqual(fs.readdirSync(workDir), []);
  const two = await drive(conv, { since, workDir, spawnImpl: fakeDriver(dir => { for (const n of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(dir, n), 'x'); return 'WLDRV={"ok":true,"dateOk":true}'; }) });
  assert.strictEqual(two.reason, 'no-file'); assert.deepStrictEqual(fs.readdirSync(workDir), []);
  // 上次被占用没删掉的，下次开始时收走
  fs.mkdirSync(path.join(workDir, 'x-old')); fs.writeFileSync(path.join(workDir, 'x-old', 'left.txt'), 'x');
  await drive(conv, { since, workDir, spawnImpl: () => { throw new Error('spawn'); } }); assert.deepStrictEqual(fs.readdirSync(workDir), []);
});

test('脚本起的程序迟迟不退、还拿着输出管道：脚本一退出就交回结果，不等到超时；步骤和耗时记进日志，不带人名', async t => {
  const fs = require('node:fs'), { spawn } = require('node:child_process'), { drive } = require('../core/company-assistant/welink-export-driver');
  const workDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wl-pipe-')); t.after(() => fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5 }));
  const log = path.join(workDir, 'log', 'x.jsonl'), line = 'WLDRV={"ok":false,"reason":"no-link","step":"link","trace":"window=1 link=2 end=3 locked=1"}';
  const script = `require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},9000)'],{stdio:['ignore','inherit','inherit'],windowsHide:true,detached:true}).unref();console.log(${JSON.stringify(line)})`;
  const at = Date.now(), r = await drive({ id: 'z00123456', name: '张三' }, { since: 0, workDir: path.join(workDir, 'w'), log, spawnImpl: () => spawn(process.execPath, ['-e', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }) });
  assert.strictEqual(r.reason, 'no-link'); assert.ok(Date.now() - at < 7000, `${Date.now() - at} ms`);
  const text = fs.readFileSync(log, 'utf8'), row = JSON.parse(text.trim()); assert.deepStrictEqual([row.kind, row.ok, row.reason, row.step, row.trace], ['one', false, 'no-link', 'link', 'window=1 link=2 end=3 locked=1']); assert.doesNotMatch(text, /张三|00123456/);
  fs.writeFileSync(log, (text.trim() + '\n').repeat(2000)); await drive({ name: 'x' }, { since: 0, workDir: path.join(workDir, 'w'), log, spawnImpl: fakeDriver(line) }); assert.ok(fs.statSync(log).size < 256 * 1024); JSON.parse(fs.readFileSync(log, 'utf8').split('\n')[0]);
});

test('用链接打开 WeLink 时不把脚本的输出管道交给它', { skip: process.platform !== 'win32' }, async t => {
  const fs = require('node:fs'), { spawn } = require('node:child_process'), dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wl-open-')), js = path.join(dir, 'sleep.js'); t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }));
  fs.writeFileSync(js, 'setTimeout(()=>{},8000)');
  const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-SelfTest'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, WLDRV_TEST_OPEN: `${process.execPath}|${js}` } });
  let out = '', exitAt = 0; c.stdout.on('data', d => { out += d; }); c.on('exit', () => { exitAt = Date.now(); }); await new Promise(r => c.on('close', r));
  const pid = Number(/WLTEST=(\d+)/.exec(out)?.[1]); assert.ok(pid > 0, out); assert.ok(Date.now() - exitAt < 3000); process.kill(pid, 0); process.kill(pid); // 它还在跑，管道已经关了
});

test('WeLink 导出不再按会议软件或麦克风状态自动拦截；全天伴侣的检测模块照常工作', async () => {
  const driver = require('../core/company-assistant/welink-export-driver');
  const D = require('../core/company-assistant/companion/detect');
  assert.strictEqual(driver.occupied, undefined, '不再暴露或启用会议软件自动停导闸门');
  let lists = 0;
  const run = (file, args, opt, cb) => {
    assert.match(file, /tasklist\.exe$/i);
    assert.deepEqual(args, ['/NH', '/FO', 'CSV']);
    lists++;
    cb(null, lists === 1 ? '"Other.exe","1"\r\n' : '"MIC.exe","2"\r\n');
  };
  assert.equal(await D.processAlive('mic.exe', { names: await D.listProcesses({ run }) }), false);
  assert.equal(await D.processAlive('mic.exe', { names: await D.listProcesses({ run }) }), true);
  assert.equal(lists, 2);
  assert.equal(await D.processAlive('mic.exe', { names: null, run }), null);
  assert.equal(await D.meetingOpen({ names: null, run }), null);
  assert.equal(lists, 2);
});

test('全天伴侣麦克风注册表检测：拒绝访问与缺失键值区分清楚', async () => {
  const { readOnce } = require('../core/company-assistant/companion/detect');
  const run = stderr => (exe, args, o, cb) => cb(Object.assign(new Error('x'), { code: 1 }), '', stderr);
  assert.strictEqual((await readOnce({ run: run('ERROR: Access is denied.') })).denied, true);
  // 中文 Windows 的「错误: 拒绝访问。」「错误: 系统找不到指定的注册表项或值。」，GBK 字节
  const gbk = hex => Buffer.from(hex, 'hex');
  assert.strictEqual((await readOnce({ run: run(gbk('b4edcef33a20bedcbef8b7c3cecaa1a3')) })).denied, true);
  assert.strictEqual((await readOnce({ run: run(gbk('b4edcef33a20cfb5cdb3d5d2b2bbb5bdd6b8b6a8b5c4d7a2b2e1b1edcfeebbf2d6b5a1a3')) })).ok, true);
  assert.strictEqual((await readOnce({ run: run('ERROR: The system was unable to find the specified registry key or value.') })).ok, true);
});

test('停止时先请驱动自己收尾（stop 文件），它退出就不强杀', async t => {
  const fs = require('node:fs'), { drive } = require('../core/company-assistant/welink-export-driver'), { EventEmitter } = require('node:events');
  const workDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wl-stop-')); t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  let killed = 0; const ac = new AbortController(), child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() { killed++; } });
  const p = drive({ name: 'x' }, { since: 0, workDir, signal: ac.signal, spawnImpl: (exe, args) => { const f = path.join(args[args.indexOf('-Out') + 1], 'stop'); const w = setInterval(() => { if (fs.existsSync(f)) { clearInterval(w); child.emit('close', 0); } }, 10); return child; } });
  ac.abort(); assert.strictEqual((await p).stop, true); assert.strictEqual(killed, 0); assert.deepStrictEqual(fs.readdirSync(workDir), []);
});

test('停止时等驱动进程真的退出才交回，不会同时有两个', async () => {
  const { drive } = require('../core/company-assistant/welink-export-driver'), { EventEmitter } = require('node:events');
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() { setTimeout(() => { child.gone = true; child.emit('close', 1); }, 60); } }), ac = new AbortController();
  const p = drive({ name: 'x' }, { since: 0, signal: ac.signal, spawnImpl: () => child, killMs: 50 }); ac.abort();
  assert.strictEqual((await p).stop, true); assert.strictEqual(child.gone, true);
});

test('会议程序没开会时也常驻后台：有看得见的窗口才算在开会，查不出来当在开', async () => {
  const { meetingOpen } = require('../core/company-assistant/companion/detect');
  const run = (list, windows) => (exe, args, opts, cb) => (/tasklist/i.test(exe) ? cb(null, Buffer.from(list)) : windows instanceof Error ? cb(windows, Buffer.from('')) : cb(null, Buffer.from(windows)));
  const idle = '"WeLinkPC.exe","1"\r\n"WeLinkMeeting.exe","2"\r\n';
  assert.strictEqual(await meetingOpen({ run: run(idle, '0\r\n') }), false);
  assert.strictEqual(await meetingOpen({ run: run(idle, '1\r\n') }), true);
  assert.strictEqual(await meetingOpen({ run: run(idle, new Error('timeout')) }), null);
  assert.strictEqual(await meetingOpen({ run: run(idle, '') }), null);
  assert.strictEqual(await meetingOpen({ run: run('"WeLinkPC.exe","1"\r\n', new Error('不该查窗口')) }), false);
});

test('离会后注册表读不了：会议伴侣照旧判为离会，不会一直录下去', async () => {
  const { readOnce } = require('../core/company-assistant/companion/detect');
  const run = (exe, args, o, cb) => cb(Object.assign(new Error('x'), { code: 1 }), '', 'ERROR: Access is denied.');
  const r = await readOnce({ run }); assert.strictEqual(r.ok, true); assert.deepStrictEqual(r.entries, []);
});

// 2026-12-25 真机：临时目录写成系统缩写时，7 个文件夹窗口一个没关，还报「没弹过」；用户目录被换掉时，打开指令另起了一个要登录的 WeLink
test('缩写路径换成完整路径再比；用户目录被换成别处就不发打开指令', { skip: !win }, () => {
  const r = run(); assert.strictEqual(r.short, 'closed'); assert.match(r.long, /^C:\\Program Files$/i); assert.deepStrictEqual(arr(r.profile), [false, true, false]);
});

// 2026-12-25 真机有 1 位标题没认出来，事后分不清是认错字还是开错人：留下打码后的线索
test('标题没认出来时的线索只有字的种类、个数和差几位，不带姓名工号', { skip: !win }, () => {
  // 看着做时有没有被挡住，只看窗口是不是真被盖住（2026-12-25 真机：WeLink 在另一块屏上露着，靠画面变没变判断会误停）
  assert.deepStrictEqual(arr(run().blocked), [false, true, false]);
  const ps = require('node:fs').readFileSync(path.join(__dirname, '../core/company-assistant/welink-export-driver.ps1'), 'utf8'); assert.match(ps, /Resolve-Cover \{ \[WLDrv\.Win\]::Covers\(\$mainW\) \}/);
  // 找左侧导航的「消息」：宽的认不出就换窄条，都没有才算没找到（2026-12-25 真机：会话列表截进来一截，整块认不出）
  assert.deepStrictEqual(arr(run().nav), ['48,197', '48,197', '48,197', 'none']);
  // 同一个人两个工号：标题上是另一个工号时，工号和姓名都对上才算；名字不对、同姓不同名、差一位、没有第二个工号的都不放行
  assert.deepStrictEqual(arr(run().alt), ['alt', 'alt', '', '', '', 'id+', 'bare', '']);
  // 切换过程的记录：打开前、还停在前一位（状态字变了也认得出）、换成别人、空白、对上了，五种分得开，又不带姓名工号
  assert.deepStrictEqual(arr(run().turn), ['0-prev-H2D8-off1-diff-name0', '900-prev-H2D8x1H2-off1-diff-name0', '1200-new-H4D8-off5-name0', '1500-blank--off99-name0', '1800-new-H2D8-off0-name1']);
  const h = arr(run().hint); assert.deepStrictEqual(h, ['H2D8-off0-name1', 'H2D1A1D6-off0-name1', 'H2D8-off1-diff-name0', 'H3-off99-name0']);
  assert.deepStrictEqual(arr(run().why), ['H2D7-off99-lost-twin-name1', 'H2D8-off1-diff-twin-name1', 'H2D8-off6-twin-name0']); // 连着的 4 少认一个、4 认成 9、真是别人，三种要分得开
  assert.ok(h.every(x => !/[\u4e00-\u9fff]|\d{5}/.test(x)));
});

// 2026-12-25 真机：对方设了勿扰，标题是「姓名工号-勿扰」，工号一位不差却没认出来，10 位里因此停下
test('标题工号后面带着勿扰、签名也认得；签名行里提到的人、差一位、少几位、群名、同名别人都不认', { skip: !win }, () => { assert.deepStrictEqual(arr(run().head), ['id+', 'id+', 'id+', 'id+', 'id', 'bare', '', '', '', '', '', '', '', '']); assert.deepStrictEqual(arr(run().plain), ['id+', 'id+', '', '', '', '']); }); // plain：welink-cli 取不到时从列表读来的工号没有前面的 0

// 去掉前面的 0，员工 00123456 和外协 WX0123456 是同一串数字：从列表读名单时会并成一位，打开的是另一个也看不出来
test('员工和外协去掉 0 之后数字相同，也不当成同一个人', { skip: !win }, () => {
  const r = run(); assert.deepStrictEqual(arr(r.key), ['123456', 'wx123456', '123456', 'wx123456', '123456', 'wx123456', 'wx123456', '', '537687']);
  assert.deepStrictEqual(arr(r.kin), ['', 'name', 'id', 'id']); // name：同名、工号对不上，后面还要核对标题
  assert.deepStrictEqual(arr(r.ext), ['id+', 'id+', '', '', '', '']); // 找外协：标题上没有 WX 的、差一位的都不认
});
test('名字太长、工号被截掉的单独说明；名字短的少几位、长名字带着别的工号，仍算没认出来', { skip: !win }, () => {
  const r = run(); assert.deepStrictEqual(arr(r.cut), [true, true, true, false, false, false, false, false]); // 最后一个：另一位长英文名，开头对不上
// 列表里的行：WX 认花的改回外协；7 位的拿不准，不收；长名字不管露出 00 还是 84 开头都写明看不全；群名不算
  assert.deepStrictEqual(arr(r.row), ['123456|张三|00123456', 'wx1535295|张三|', 'wx393522|李明|', '', '', '123456|张三|', 'cut|ChristopherAlex', 'cut|ChristopherAlex', 'cut|阿卜杜拉买买提', 'cut|欧阳慕容雪', '', '', '84123456|JohnSmith|84123456', '525629|张三|', '350635|Nichols|', 'wx393522|李明|wx0393522', '123456|张三|']);
  assert.deepStrictEqual(arr(r.short6), ['id+', '']); // 账号里省掉了前面的 0
});

test('翻日历一口气翻到位要点几下：先按年、再按月，翻过头的不点', () => {
  assert.deepStrictEqual(arr(run().hops), ['00000000', '', '10', '11', '']);
});
test('文件夹窗口弹出来了没有：只认自己的临时目录，查不了当没弹（照旧等文件 2 秒不变）', () => {
  assert.deepStrictEqual(arr(run().popped), [true, false, false]);
});
test('群标题只有群名：错一个字也认，别人的名字、短名字差一个字的不认', () => {
  assert.deepStrictEqual(arr(run().alike), [true, true, false, true, false, false]);
});
test('文件写完的判断按真实流程反复看：弹了文件夹窗口很快放行，没弹等 4.5 秒，还在变大、被占用都不算', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-done-')); fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', SCRIPT, '-SelfTest'], { encoding: 'utf8', windowsHide: true, env: { ...process.env, WLDRV_TEST_FILE: dir } });
    assert.deepStrictEqual(arr(JSON.parse(out.split(/\r?\n/).find(l => l.startsWith('WLTEST=')).slice(7)).written), ['fast', 'slow', 'no', 'no']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('无损提速热启动参数：仅看着导且非首轮抬窗时传 -Warm -Scale，成功时透传 scale，扫列表/非法缩放不传', async t => {
  const { drive } = require('../core/company-assistant/welink-export-driver');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-warm-')); t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const since = Date.UTC(2026, 0, 1) - 8 * 3600000, conv = { id: 'z00123456', name: '张三', link: true };
  const seen1 = {};
  const ok1 = await drive(conv, { since, workDir, visible: true, raise: false, warmScale: 1.5, spawnImpl: fakeDriver(dir => { fs.writeFileSync(path.join(dir, 'a.txt'), 'x'); return 'WLDRV=' + JSON.stringify({ ok: true, dateOk: true, by: 'link', scale: 1.5 }); }, seen1) });
  assert.strictEqual(ok1.ok, true); assert.strictEqual(ok1.scale, 1.5); ok1.cleanup();
  assert.ok(seen1.args.includes('-Warm')); assert.strictEqual(seen1.args[seen1.args.indexOf('-Scale') + 1], '1.5');
  const seenRaise = {};
  await drive(conv, { since, workDir, visible: true, raise: true, warmScale: 1.5, spawnImpl: fakeDriver('WLDRV={"ok":false,"reason":"no-link"}', seenRaise) });
  assert.ok(!seenRaise.args.includes('-Warm'));
  const seenBad = {};
  await drive(conv, { since, workDir, visible: true, raise: false, warmScale: 0.5, spawnImpl: fakeDriver('WLDRV={"ok":false,"reason":"no-link"}', seenBad) });
  assert.ok(!seenBad.args.includes('-Warm'));
  const seenScan = {};
  await drive(conv, { since, workDir, visible: true, raise: false, warmScale: 1.5, list: true, spawnImpl: fakeDriver('WLDRV={"ok":false,"reason":"no-list"}', seenScan) });
  assert.ok(!seenScan.args.includes('-Warm'));
});

test('审查回归 A1/A2：空群名标题未变必须退出不进历史导出；热启动高级搜索分支缩放不一致必须回退完整寻栏', { skip: !win }, () => {
  const r = run();
  // A1: 空群名+标题未变 -> ''；空群名+标题切换 -> 'new'；已知群名本来就开着满2.5s -> 'name'；已知群名+标题仍是别人 -> ''
  assert.deepStrictEqual(arr(r.groupOpen), ['', 'new', 'name', '']);
  const ps = fs.readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(ps, /if\(!\$like -and \$Name\)/, '空群名不得绕过群打开核对');
  assert.match(ps, /if\(!\$like\)\{ \$script:facts\.link='not-open'; Quit 'no-link' \}/);
  // A2: 工具条几何匹配(true)、高级搜索+150%导航一致(48/32=1.5 -> true)、150% vs 125%(40/32=1.25 -> false)、125% vs 100%(32/32=1.0 -> false)、无导航读数(0 -> false)
  assert.deepStrictEqual(arr(r.warmScale), [true, true, false, false, false]);
});

test('审查回归：可见模式仅手动暂停（不因键鼠/前台误停且保留打开前静默等停笔），宽会话列加右侧边栏仍能定位聊天记录图标，文案无自相矛盾', { skip: !win }, () => {
  const r = run();
  assert.strictEqual(r.toolbarPanel, '996,566', '左侧会话列拖宽且右侧开着侧边栏时仍须定位到聊天区最右图标');
  assert.deepStrictEqual(arr(r.toolbarEdge), ['1224,587', true, true, '996,566', true], '仅宽列命中、有侧栏缺历史图标拒收、图标不足5个拒收、单像素断点分割线仍准、6连图标紧邻右栏不误点');
  assert.strictEqual(r.manualGate, 'ok,ok,1,0,,ok,user', '可见模式不因前台或键鼠自动停，收到 stop 立即零漏点停，中途锁屏再解锁仍切回重来');
  const ps = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(ps, /New-Object WLDrv\.Gate\(\$real,\[bool\]\$Attended,\[bool\]\$SelfFront,\$PrevInput,\[bool\]\$Visible\)/, '可见模式开启手动暂停闸门');
  assert.match(ps, /function Wait-Pen.*\$real\.Busy\(1500\)[\s\S]*?-ge 15000\)\{ Quit 'typing'/, '打开聊天前保留静默等停笔 1.5 秒，不打断也不让按键落进聊天框');
  assert.doesNotMatch(ps, /\$wlFront\s*-ge\s*45/, '可见模式不得再因 WeLink 在前台自动报 busy');
  assert.doesNotMatch(ps, /Quit 'typing' \$true/, '打字超时交回重试，不弹暂停');
  assert.match(ps, /Shut-Folders\s+\{\s*Folder-Windows\s*\}\s+\$Out 40 \$existing/, '仅清理本次新增的独立文件夹窗口');
  const pageSrc = fs.readFileSync(path.join(__dirname, '../renderer/annual-badges-page.js'), 'utf8');
  assert.doesNotMatch(pageSrc, /直接去用 WeLink|直接操作 WeLink/, '导出弹层文案不得再宣称直接操作 WeLink 会自动停下');
});

test('已在消息页才免点，刚还原、刚移动和扫描名单仍走完整导航；文件快判有双门槛', { skip: !win }, () => {
  const r = run();
  assert.deepStrictEqual(r.skipNav, [true, false, false, false, false]);
  assert.deepStrictEqual(r.stable, [false, true, false, true]);
  assert.deepStrictEqual(r.fastZoom, [2, 1, 1, 3]);
  const code = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(code, /Skip-Nav \(\$null -ne \$mainToolbar[\s\S]*?Tap \$mainW @\(\$nav.X,[^\n]*Rest 900/);
  assert.match(code, /\$calFast=.*?64\*\$histU[\s\S]*?\+\+\$calPoll.n % 2[\s\S]*?else\{ & \$cal \}/);
  assert.match(code, /\$seenAt \$bandY \$false \$sSnap[\s\S]*?!\(& \$band \$sSnap\)/);
});

test('422预览回归：日期框定位兼容带左侧标签的合并行与单日期行，快路径短窗优先并在未出日历时立刻转稳路线重读补点', { skip: !win }, () => {
  const r = run();
  const cases = arr(r.dateTargets).map(s => s.split(',').map(Number));
  assert.equal(cases.length, 4, JSON.stringify(cases));
  // 1) 「时间范围2026/09/30-2026/12/30」(L=400, R=700)：旧逻辑 550-60*1.5=460 点到左侧标签，新逻辑首点落在首个日期框内(>500且<580)
  assert.ok(cases[0][0] >= 510 && cases[0][0] <= 570, '带标签合并行首点应落入首个日期而非左侧标签: ' + cases[0]);
  assert.ok(cases[0][1] >= 620 && cases[0][1] <= 690, '带标签合并行次点应落入结束日期: ' + cases[0]);
  // 2) 「2026/09/30~2026/12/30」(L=480, R=700)：首点在左日期、次点在右日期、第三点在中间
  assert.ok(cases[1][0] >= 510 && cases[1][0] <= 560, '纯日期合并行首点: ' + cases[1]);
  assert.ok(cases[1][1] >= 620 && cases[1][1] <= 680, '纯日期合并行次点: ' + cases[1]);
  // 3) 单日期「2026/09/30」(L=480, R=585)：旧逻辑 532-90=442 点出左边界，新逻辑首点稳落中心 532
  assert.equal(cases[2][0], 532, '单日期行首点不得盲减偏移点出框外: ' + cases[2]);
  // 4) 拆分两行：依次点左日期、右日期、中点
  assert.deepStrictEqual(cases[3], [532, 648, 590]);
  const code = fs.readFileSync(SCRIPT, 'utf8');
  // 快路径先按精确坐标试点 1 次（900ms 短窗），未见日历立即转稳路线（$seenAt 重读刷新日期框 + 最多 3 次有界补点），不再单次点击死等 5000ms
  assert.doesNotMatch(code, /Tap \$histW @\(\$sx,\$fd\[0\]\.Y\); \$c=Until-Date 5000/);
  assert.match(code, /public static int\[\] DateTargets\(Line\[\] fd,double u\)/);
  assert.match(code, /\[WLDrv\.Find\]::DateTargets\(\[WLDrv\.Line\[\]\]@\(\$fd\),\$histU\)/);
  assert.match(code, /if\(\$fastDate\)[\s\S]*?Until-Date 900[\s\S]*?if\(!\$c\)[\s\S]*?\$seenAt \$bandY \$true/);
  assert.match(code, /for\(\$calTry=0;\$calTry -lt 3 -and !\$c;\$calTry\+\+\)[\s\S]*?Tap \$histW @\(\$sx,\$fd\[0\]\.Y\)/);
});

test('真实 PowerShell 进程接两行任务，各自重建状态，quit 后不读下一行', { skip: !win }, () => {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', SCRIPT, '-Worker', '-SelfTest'];
  const job = { Out: os.tmpdir(), Name: '示例伙伴', Id: 'z00123456', Since: '2026-01-01' };
  const input = [JSON.stringify({ ...job, Warm: true, Scale: '1.5', Visible: true }), JSON.stringify(job), 'quit', JSON.stringify(job), ''].join('\n');
  const s = execFileSync('powershell.exe', args, { input, windowsHide: true, encoding: 'utf8', timeout: 30000 });
  assert.match(s, /^WLREADY/m);
  assert.doesNotMatch(s, /示例伙伴|00123456/);
  const rows = s.split(/\r?\n/).filter(l => l.startsWith('WLDRV=')).map(l => JSON.parse(l.slice(6)));
  assert.deepStrictEqual(rows.map(x => [x.ok, x.clean, x.visible, x.warm, x.scale]), [[true, true, true, true, 1.5], [true, true, false, false, 0]]);
});

function batchFixture(t, handle) {
  const { EventEmitter } = require('node:events');
  const { drive, createWorker } = require('../core/company-assistant/welink-export-driver');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-batch-')), worker = createWorker();
  t.after(() => { worker.close(); fs.rmSync(workDir, { recursive: true, force: true }); });
  const procs = [], requests = [];
  function spawnImpl(_, args, opts) {
    assert.ok(args.includes('-Worker')); assert.ok(opts.windowsHide);
    const p = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter() });
    p.exit = () => { p.exitCode = 0; p.emit('exit', 0); p.emit('close', 0); };
    p.kill = () => { p.killed = true; p.exit(); };
    p.stdin.end = () => p.exit(); p.stdin.writable = true;
    p.stdin.write = line => {
      const job = JSON.parse(line); requests.push(job);
      handle(p, job, x => p.stdout.emit('data', 'WLDRV=' + JSON.stringify(x) + '\n'));
    };
    procs.push(p);
    queueMicrotask(() => { p.stdout.emit('data', 'WLRE'); p.stdout.emit('data', 'ADY\r\n'); });
    return p;
  }
  const one = (id, more) => drive({ id, name: '示例', link: true }, { worker, workDir, spawnImpl, since: 0, killMs: 30, ...more });
  return { one, worker, requests, procs, workDir };
}
test('连导两位只开一个进程，结果完整一行就返回，不串文件、进度或退出监听', async t => {
  const x = batchFixture(t, (p, job, send) => {
    fs.writeFileSync(path.join(job.Out, 'row.txt'), job.Id);
    p.stdout.emit('data', 'WLSTEP=nav\nWLDR'); p.stdout.emit('data', 'V={"ok":true,"dateOk":true}\r\n');
  });
  const steps = [];
  for (const id of ['u100', 'u200']) {
    const r = await x.one(id, { visible: true, onStep: s => steps.push(s) });
    assert.equal(fs.readFileSync(r.file.path, 'utf8'), id); r.cleanup();
  }
  assert.deepStrictEqual(steps, ['nav', 'nav']);
  assert.equal(x.procs.length, 1); assert.notEqual(x.requests[0].Out, x.requests[1].Out);
  assert.equal(x.procs[0].stdout.listenerCount('data'), 0);
  x.worker.close(); assert.equal(x.procs[0].exitCode, 0);
});
test('批量中断先放停止标记，等脚本收尾，卡死才强制退出，恢复另开进程', async t => {
  const ac = new AbortController();
  const x = batchFixture(t, (p, job, send) => {
    if (job.Id === 'u100') { ac.abort(); assert.ok(fs.existsSync(path.join(job.Out, 'stop'))); }
    else send({ ok: false, stop: true, user: true, reason: 'popped' });
  });
  const keep = setTimeout(() => {}, 3000);
  try {
    assert.equal((await x.one('u100', { signal: ac.signal })).stop, true);
    assert.ok(x.procs[0].killed);
    assert.equal((await x.one('u200')).reason, 'popped');
    assert.equal(x.procs.length, 2); assert.equal(x.procs[1].exitCode, 0);
    assert.deepStrictEqual(fs.readdirSync(x.workDir), []);
  } finally { clearTimeout(keep); }
});
test('工作进程握手前断开可回退单次；已经发出的任务断链不重放', async t => {
  const x = batchFixture(t, p => p.exit());
  const attempts = [];
  const fallback = (_, args, opts) => {
    attempts.push(args.includes('-Worker'));
    const child = new (require('node:events').EventEmitter)();
    if (!args.includes('-Worker')) return fakeDriver('WLDRV={"ok":false,"reason":"busy"}')(_, args, opts);
    Object.assign(child, { stdin: new (require('node:events').EventEmitter)(), stdout: new (require('node:events').EventEmitter)(), stderr: new (require('node:events').EventEmitter)() });
    queueMicrotask(() => child.emit('exit', 1)); return child;
  };
  assert.equal((await x.one('u100', { spawnImpl: fallback })).reason, 'busy');
  assert.deepStrictEqual(attempts, [true, false]);
  const y = batchFixture(t, p => p.exit());
  assert.equal((await y.one('u200')).reason, 'no-result');
  assert.equal(y.requests.length, 1);
});
