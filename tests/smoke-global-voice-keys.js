'use strict';
// 真机冒烟（Windows）：起测试模式的键盘助手，模拟按住 / 松开右 Ctrl、组合键，核对上报；关闭后进程退出。
// 不送字、不抢焦点。用法：node tests/smoke-global-voice-keys.js
const assert = require('node:assert');
const { spawn, execFileSync } = require('node:child_process');
const { startKeyHelper } = require('../core/global-voice/key-helper');
const { helperMessage } = require('../main/global-voice-controller');
const inject = require('./helpers/global-voice-inject');

(async () => {
  // 模拟按键会和真人打字串在一起（右 Ctrl+字母 = 快捷键），等电脑空闲 30 秒以上再动
  for (let i = 0; (await inject.idleMs()) < 30000; i++) { if (i > 120) throw new Error('电脑一直在用，放弃模拟按键'); await new Promise(r => setTimeout(r, 5000)); }
  const t0 = Date.now();
  const h = startKeyHelper({ hotkey: 'rctrl', testInjected: true });
  const events = [];
  for (const k of ['down', 'up', 'other']) h.on(k, d => events.push(d ? `${k}:${d.pid > 0}` : k));
  await new Promise((resolve, reject) => { h.once('ready', resolve); h.once('error', reject); });
  console.log(`助手就绪 ${Date.now() - t0} ms，pid ${h.pid}`);
  const fg = await h.foreground();
  assert.ok(fg && /^\d+$/.test(fg.hwnd), '查询前台窗口');
  await inject.run([['down', 0xA3], ['sleep', 400], ['up', 0xA3]]);
  await new Promise(r => setTimeout(r, 300));
  assert.deepStrictEqual(events, ['down:true', 'up'], '单独按住右 Ctrl：一次按下一次松开');
  events.length = 0;
  await inject.run([['down', 0xA3], ['down', 0x43], ['up', 0x43], ['down', 0x56], ['up', 0x56], ['up', 0xA3]]);
  await new Promise(r => setTimeout(r, 300));
  assert.deepStrictEqual(events, ['down:true', 'other', 'up'], '右 Ctrl+C+V：只报一次「按了别的键」，不带键名');
  events.length = 0;
  await inject.run([['down', 0x41], ['up', 0x41], ['down', 0xA2], ['up', 0xA2]]);
  await new Promise(r => setTimeout(r, 300));
  assert.deepStrictEqual(events, [], '热键没按住时其它按键（含左 Ctrl）一律不上报');
  // 管理员窗口判定（UIPI 探测）：当前前台的普通窗口、任务栏都不算被挡（真管理员窗口要点 UAC，留真机）
  const tray = (execFileSync('powershell.exe', ['-NoProfile', '-Command', "Add-Type -Namespace W -Name F -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr FindWindow(string c, string n);'; [W.F]::FindWindow('Shell_TrayWnd', $null).ToInt64()"], { windowsHide: true }).toString().trim());
  const blocked = { foreground: await h.blocked(fg.hwnd), taskbar: await h.blocked(tray) };
  console.log('管理员窗口判定', JSON.stringify(blocked));
  assert.deepStrictEqual(blocked, { foreground: false, taskbar: false });
  const exited = new Promise(r => h.once('exit', r));
  h.stop(); await exited;
  assert.strictEqual(h.isAlive(), false);

  // Ctrl+Win：Win 的松键被吞（模拟锁屏 / UAC 后的状态），之后单按 Ctrl 不应误触发
  const h2 = startKeyHelper({ hotkey: 'ctrl+win', testInjected: true });
  const ev2 = []; for (const k of ['down', 'up', 'other']) h2.on(k, () => ev2.push(k));
  await new Promise((resolve, reject) => { h2.once('ready', resolve); h2.once('error', reject); });
  // 带标记的 Win 按下（助手记下「按着」）→ 插无用键防开始菜单 → 不带标记的 Win 松开（助手看不到，相当于松键被吞）→ 过 3.5 秒（锁屏回来总要几秒）
  await inject.run([['down', 0x5B], ['down', 0xE8], ['up', 0xE8], ['rawup', 0x5B], ['sleep', 3500], ['down', 0xA2], ['sleep', 200], ['up', 0xA2]]);
  await new Promise(r => setTimeout(r, 300));
  assert.deepStrictEqual(ev2, [], 'Win 松键被吞后单按 Ctrl 不触发');
  // 按住 3.5 秒后再来一次 Win 的按下（模拟键盘自动重复）：期间不能提前报松开
  await inject.run([['down', 0xA2], ['down', 0x5B], ['sleep', 3500], ['down', 0x5B], ['sleep', 300], ['up', 0x5B], ['up', 0xA2]]);
  await new Promise(r => setTimeout(r, 300));
  assert.deepStrictEqual(ev2, ['down', 'up'], '真按 Ctrl+Win 仍能触发');
  h2.stop();

  // 受约束语言模式（公司策略常见）：在脚本最前面切到 ConstrainedLanguage，核对报 clm 且提示是中文人话
  const clmSpawn = (cmd, args, opts) => {
    const i = args.indexOf('-EncodedCommand');
    const script = "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n" + Buffer.from(args[i + 1], 'base64').toString('utf16le');
    const next = args.slice(); next[i + 1] = Buffer.from(script, 'utf16le').toString('base64');
    return spawn(cmd, next, opts);
  };
  const h3 = startKeyHelper({ spawnImpl: clmSpawn });
  const err = await new Promise((resolve, reject) => { h3.once('error', resolve); h3.once('ready', () => reject(new Error('受约束模式下不该就绪'))); });
  console.log('受约束语言模式', err.code, '→', helperMessage(err));
  assert.strictEqual(err.code, 'clm'); assert.strictEqual(err.deterministic, true);
  assert.match(helperMessage(err), /公司安全策略限制了键盘监听/);
  console.log('OK 键盘助手冒烟通过');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
