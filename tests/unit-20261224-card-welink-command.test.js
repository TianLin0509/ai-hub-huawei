'use strict';
// 卡片里用 CodeAgent 自带的 /welink（2026-12-24 用户反馈：卡片点不出来、识别不了；连上后点回卡片 3 分钟连接就断）。
// 终端用替身，不碰真 WeLink。菜单画面取自公司真机 1.2615.02.05 实录的关键几行。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
const { createWelinkLinkDetector } = require('../core/welink-native/link-detector');
const lite = require('../core/codeagent-lite-commands');
const old = require('../core/slash-command-route');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const MENU = ['  连接WeLink', '  Connect to Welink', '  ❯ Scan QR code to create a new bot automatically (recommended)', ' Navigate ↑↓ | Select 1/2 | Confirm enter | Back esc'];
const QR = ['  请用 weLink 扫描二维码', '  Waiting for scan...', '  Refresh r | Scroll ↑↓ | Back esc'];
const IDLE = ['│ > Anything I can assist you with? (Ctrl+J 换行 · esc×2 清空)'];
const SKILL = [{ name: 'welink', type: 'prompt', description: '自己装的技能' }];

// 只测命令与终端保留：连接、对话号用现成值，不起 serve。
function setup(t, { commands = async () => [], live = () => true } = {}) {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'card-welink-'));
  const terminals = [], notices = [];
  let screen = IDLE, line = '';
  // 与真机一样，打进去的字显示在输入框里；live() 为假时像刚启动那几秒，收到的键直接丢掉
  const echo = data => {
    const at = screen.findLastIndex(row => /^\s*│ >/.test(row)); if (!live() || at < 0) return;
    if (data === '\r' && line) screen = [` ┃  ${line}`, ' ┃  1分钟前', ...screen];
    if (data === '\r' || data === '\x15') line = ''; else line += data;
    const box = screen.findLastIndex(row => /^\s*│ >/.test(row)); screen = screen.map((row, i) => i !== box ? row : line ? `│ > ${line}` : IDLE[0]);
  };
  const session = new CodeAgentServeSession({ id: 'hub-w', kind: 'codeagent', cwd: storeDir, host: { release() {}, on() {}, off() {}, url: 'http://127.0.0.1:1', running: true },
    model: 'm1', provider: 'p', permissionMode: 'default', profileId: 'codeagent-serve', storeDir, launch: { env: {} },
    spawnTerminal: () => {
      const term = Object.assign(new EventEmitter(), { written: [], resize() {}, onExit(fn) { this.on('exit', fn); }, write(data) { this.written.push(data); echo(data); },
        onData(fn) { this.on('data', fn); return { dispose: () => this.off('data', fn) }; }, kill() { this.killed = true; this.emit('exit', {}); } });
      terminals.push(term); setTimeout(() => term.emit('data', 'ready'), 10);
      return term;
    } });
  session.start = async () => {};
  session.tuiServerUrl = async () => 'http://127.0.0.1:1';
  session.threadId = '253357d3-c8b8-48bc-9baf-e5bfdd2dae64';
  session.runtime = { ...session.runtime, connection: 'connected' };
  session.client = { closed: false, listCommands: commands, model: 'm1' };
  session.on('action-error', message => notices.push(message));
  const detector = createWelinkLinkDetector({ dataDir: null });
  session.welinkHooks = { arm: () => detector.arm('hub-w'), status: () => detector.status('hub-w'), closed: () => detector.noteExit('hub-w', 'terminal-closed'), readScreen: async () => screen };
  session.terminalLines = async () => session.welinkHooks.readScreen(); // 替身终端不真的画屏；真实读屏见「停了很久」那条
  t.after(() => { session.closeTerminal(); fs.rmSync(storeDir, { recursive: true, force: true }); });
  return { session, terminals, notices, detector, show: lines => { screen = lines; const e = detector._sessions.get('hub-w'); if (e) e.tail = ''; /* 真机是整屏重画，旧画面不残留 */ detector.noteOutput('hub-w', '\n' + lines.join('\n') + '\n'); } };
}

test('分流：/welink 与旧写法 /welink-access 都开终端执行 /welink；装了同名技能照旧走技能，旧写法拦下说明', () => {
  for (const text of ['/welink', '/welink-access', ' /WeLink ']) {
    const route = lite.routeLiteSlash(text, { engine: [] });
    assert.equal(route.action, 'terminal', text); assert.equal(route.raw, '/welink', text);
  }
  assert.equal(lite.routeLiteSlash('/welink', { engine: SKILL }), null, '同名技能照旧发给引擎');
  assert.match(lite.routeLiteSlash('/welink-access', { engine: SKILL }).message, /同名技能/);
  assert.equal(lite.routeLiteSlash('/welink', { engine: [{ name: 'welink', type: 'local-jsx' }] }).action, 'terminal', '清单里列出的内置命令不是技能');
  assert.equal(lite.routeLiteSlash('/welink 怎么用', { engine: [] }), null, '带字的是普通的话');
});

test('真机 1.2615.02.03 的其他内置命令：开终端，会换会话或目录的拦下；普通的话不误判', () => {
  for (const name of ['xiaoluban', 'model-config', 'update', 'credit', 'plugin', 'btw', 'settings', 'commands']) assert.equal(lite.routeLiteSlash('/' + name, { engine: [] })?.action, 'terminal', name);
  for (const text of ['/cd D:/x', '/sessions', '/continue', '/abort']) assert.equal(lite.routeLiteSlash(text, { engine: [] })?.action, 'blocked', text);
  for (const text of ['/docs 目录里有什么', '/plugin 目录里有什么', '/commit 规范是什么', '/plan 给个方案', '/cd 是什么意思', '/continue 刚才的话', '/tmp 满了怎么办']) assert.equal(lite.routeLiteSlash(text, { engine: [] }), null, text);
  assert.equal(lite.routeLiteSlash('/constructor', { engine: [] }).action, 'unknown');
});

test('/help 列出 /welink，并分清内置命令和同名技能；旧结构化路径同样认', () => {
  assert.match(lite.helpText([]), /\/welink  连接 WeLink 个人助手/);
  assert.match(lite.helpText(SKILL), /\/welink  本机装了同名技能/);
  for (const name of ['welink', 'welink-access']) assert.equal(old.routeSlash({ kind: 'codeagent', text: '/' + name, engineCommands: ['x'] }).action, 'terminal');
  assert.equal(old.routeSlash({ kind: 'codeagent', text: '/welink', engineCommands: ['welink'] }).action, 'engine');
});

test('「/」列表：清单没读到也有 /welink，选中即执行；同名技能占用时只留技能；读到清单后不列这个版本没有的命令', () => {
  const row = lite.pickerCommands([]).find(item => item.name === 'welink');
  assert.equal(row.run, true); assert.match(row.description, /打开后台终端/);
  assert.equal(lite.pickerCommands([{ name: 'welink', aliases: [], description: 'WeLink 连接管理', kind: 'command' }], { skills: [{ name: 'welink' }] }).some(item => item.name === 'welink'), false);
  const known = lite.pickerCommands([{ name: 'config', aliases: ['settings'], description: '配置编辑', kind: 'command' }]);
  assert.equal(known.filter(item => item.name === 'config').length, 1);
  assert.equal(known.some(item => item.name === 'doctor'), false);
  assert.deepEqual(lite.pickerCommands([], { card: false }).map(item => item.name), ['welink'], '终端方式的会话只补 /welink');
});

test('执行 /welink：只输入命令和一次回车；清单没读到时再读一次，不发给模型', async t => {
  let calls = 0;
  const { session, terminals } = setup(t, { commands: async () => { calls += 1; throw new Error('读不到'); } });
  const result = await session.liteSlash('/welink');
  assert.equal(calls, 2);
  assert.equal(result.openBackstage, true); assert.match(result.commandOutput, /选助手或扫码/);
  assert.deepEqual(terminals[0].written, ['/welink', '\r']);
});

test('补读清单发现是同名技能：照旧交给引擎，不开终端', async t => {
  let calls = 0;
  const { session, terminals } = setup(t, { commands: async () => { calls += 1; if (calls === 1) throw new Error('读不到'); return SKILL; } });
  assert.equal(await session.liteSlash('/welink'), null);
  assert.equal(terminals.length, 0);
});

test('终端已停在 WeLink 连接页：再发 /welink 只切过去，不输入、不按回车；别的命令也不往里打', async t => {
  const { session, terminals, show } = setup(t);
  await session.liteSlash('/welink');
  show(MENU);
  const again = await session.liteSlash('/welink');
  assert.equal(again.openBackstage, true);
  await assert.rejects(session.liteSlash('/memory'), error => error.notSent === true && /WeLink 连接页/.test(error.message));
  assert.deepEqual(terminals[0].written, ['/welink', '\r'], '没有多按任何键');
  show(['  my-bot   ● 状态文案认不出']);
  await assert.rejects(session.liteSlash('/memory'), error => error.code === 'lite-welink-page', '不能当成「回答中」去排队重发');
  await session.liteSlash('/welink');
  assert.deepEqual(terminals[0].written, ['/welink', '\r'], '认不出的页面也不输入');
  show(IDLE);
  await session.liteSlash('/welink');
  assert.deepEqual(terminals[0].written.slice(2), ['/welink', '\r'], '回到空闲输入框才再输入');
});

test('点回卡片：连着（或可能连着）WeLink 的终端到点不关，换模型也不关；看到已断开才照常收起', async t => {
  const { session, terminals, show } = setup(t);
  await session.liteSlash('/welink');
  show(MENU); show(['WeLink 已连接']);
  assert.equal(session.welinkHold(), true);
  session.detachTerminal({ delayMs: 20 });
  await wait(120);
  assert.equal(terminals[0].killed, undefined, '到点没关');
  session.options.model = 'm2';
  session.detachTerminal({ delayMs: 20 });
  assert.equal((await session.attachTerminal({})).reused, true, '换了模型也复用');
  assert.equal(terminals.length, 1);
  session.options.model = 'm1';
  show(['WeLink 已断开']); show(IDLE);
  session.detachTerminal({ delayMs: 20 });
  await wait(120);
  assert.equal(terminals[0].killed, true, '断开后照常收起');
});

test('没用过 WeLink 的终端照旧到点关', async t => {
  const { session, terminals, notices } = setup(t);
  await session.liteSlash('/memory');
  session.detachTerminal({ delayMs: 20 });
  await wait(120);
  assert.equal(terminals[0].killed, true); assert.deepEqual(notices, []);
});

test('不悄悄断：切权限先问；终端意外退出时说明并清掉「已连」', async t => {
  const { session, terminals, notices, detector, show } = setup(t);
  await session.liteSlash('/welink');
  show(MENU); show(['WeLink 已连接']);
  assert.deepEqual([...detector.linkedIds()], ['hub-w'], '代输的 /welink 也进休眠保护');
  await assert.rejects(session.releaseTerminalForSwitch(false), error => error.code === 'terminal-open' && /连着 WeLink，关掉后连接会断开/.test(error.message));
  terminals[0].emit('exit', {});
  assert.match(notices.join(), /WeLink 连接（如果连着）也随之断开/);
  assert.equal(detector.linkedIds().size, 0);
});

test('主进程接线：卡片会话只在后台终端开着时跟踪', () => {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  assert.match(main, /codeagentRunMode !== 'serve' \|\| !!s\.pty\?\.terminal/);
  assert.match(main, /sessionManager\.welinkDetector = welinkLinkDetector/);
  assert.match(fs.readFileSync(path.join(__dirname, '../core/session-manager.js'), 'utf8'), /ptyProcess\.welinkHooks = \{/);
});

test('选已有助手那一页文案认不出：刚代输完立刻再发也不输入，终端照样保留', async t => {
  const { session, terminals, show } = setup(t);
  await session.liteSlash('/welink');
  session.welinkHooks.readScreen = async () => ['  my-bot   文案没核过'];
  await session.liteSlash('/welink');
  assert.deepEqual(terminals[0].written, ['/welink', '\r']);
  show(['  my-bot   文案没核过']); show(IDLE);
  assert.equal(session.welinkHold(), true);
});

test('回到空闲输入框后，输入框里有草稿：不再误说停在连接页，如实说有没发出的内容', async t => {
  const { session, terminals, show } = setup(t);
  await session.liteSlash('/welink');
  show(MENU); show(IDLE); show(['│ > 写了一半的草稿']);
  await assert.rejects(session.liteSlash('/memory'), error => error.code === 'terminal-draft');
  assert.equal(terminals[0].written.length, 2);
});

test('回合进行中换了对话号：答完离开后台时关掉旧终端并说明', async t => {
  const { session, terminals, notices, show } = setup(t);
  await session.liteSlash('/welink');
  show(MENU); show(QR);
  assert.equal(session.terminalKeepBusy(), true);
  session.threadId = '11111111-c8b8-48bc-9baf-e5bfdd2dae64';
  session.detachTerminal({ delayMs: 20 });
  assert.equal(terminals[0].killed, true); assert.match(notices.join(), /也随之断开/);
});

test('断开后再发 /welink 重连：扫码途中终端照样保留', async t => {
  const { session, show } = setup(t);
  await session.liteSlash('/welink');
  show(MENU); show(['WeLink 已断开']); show(IDLE);
  assert.equal(session.welinkHold(), false);
  await session.liteSlash('/welink');
  assert.equal(session.welinkHold(), true);
  show(['WeLink 已断开']); show(IDLE); show(MENU);
  assert.equal(session.welinkHold(), true, '用户自己在终端里重新进连接页也一样');
});

test('终端方式的会话：停在 WeLink 页时不送字；命令末尾空格不带进终端；列表里只补全不直接发', async () => {
  const { atWelinkPage } = require('../core/welink-native/link-detector');
  let reads = 0; const read = lines => async () => { reads += 1; return lines; };
  assert.equal(await atWelinkPage(null, read(MENU)), false); assert.equal(reads, 0, '没用过 /welink 不读屏');
  assert.equal(await atWelinkPage({ armed: true, onPage: false }, read(MENU)), true);
  assert.equal(await atWelinkPage({ armed: true, onPage: false }, read(['在回答'])), false);
  assert.equal(lite.pickerCommands([], { card: false })[0].run, undefined);
assert.match(fs.readFileSync(path.join(__dirname, '../main/ipc/prompt-submit-handlers.js'), 'utf8'), /text = text\.trim\(\);/);
  assert.equal(old.routeSlash({ kind: 'codeagent', text: '/welink 怎么用', engineCommands: ['x'] }).action, 'engine');
  assert.equal(lite.routeLiteSlash('/settings 在哪改', { engine: [] }), null);
});

// 2026-12-24 总负责人复现：离开连接页只认「Anything I can assist you with?」一句，其余画面一直拦、按 Esc 也解不开。
function pageProbe() {
  let screen = MENU, clock = 1000;
  const { atWelinkPage } = require('../core/welink-native/link-detector');
  const d = createWelinkLinkDetector({ dataDir: null, now: () => clock, readScreen: async () => screen });
  return { d, tick: ms => { clock += ms; }, see: async lines => { screen = lines; await d.evaluate('s'); return atWelinkPage(d.status('s'), async () => screen); },
    start: async () => { d.noteInput('s', '/welink\r'); await d.evaluate('s'); assert.equal(await atWelinkPage(d.status('s'), async () => screen), true); } };
}
const FOOT = ' │ Bypass (Cycle shift+tab) | GLM   @ │';
const BACK_TO_INPUT = {
  '有对话、框里没有占位句': ['> 帮我看下日志', '日志里有 3 处报错。', ' │ >                       │', FOOT],
  'AI 正在回答，占位是补充指令': ['Thinking… (esc to interrupt)', ' │ > 补充指令（Enter 排队等待发送） │', FOOT],
  '占位句改了文案': [' │ > Ask me anything (Ctrl+J) │', FOOT],
  '1.2616.01 真机空闲屏（底栏同行是图标，右侧有信息栏）': ['  好的', ' ╭────────────────────────╮  Stats', ' │ > Anything I can assist you with? │  Context', ' │ Bypass (Cycle shift+tab)   @ ✲ ↵ ▷ │  SESSION x', ' │ DeepSeek-V4.1-Flash-1017 │  VERSION', ' ╰────────────────────────╯', ' Alt+P switch model │ Ctrl+G editor'],
  '窄屏占位折行': [' │ > Anything I can assist  │', ' │   you with? (Ctrl+J 换   │', ' │ Bypass (Cycle shift+t…   │'],
  '窄屏占位截短': [' │ > Anything I can assi… │'],
  '没有框线的输入行': ['> 帮我看下日志', 'Thinking… (esc to interrupt)', '> '],
  '对话里有单独一行 AppKey': ['配置这样写：', 'AppID:', 'AppKey:', ' │ >    │', FOOT],
  'AI 回答里引用了连接页的字': ['先 Connect to Welink，再 Select 1/2，然后 Confirm enter', ' │ >    │', FOOT],
};
for (const [name, lines] of Object.entries(BACK_TO_INPUT)) test('离开连接页后照常能发：' + name, async () => {
  const p = pageProbe(); await p.start();
  assert.equal(await p.see(lines), false);
});

test('仍在连接页：实录三屏、窄屏认不出页名的操作条与 AppKey 栏，过多久都拦；回到输入框即放开', async () => {
  const dir = path.join(__dirname, 'fixtures', 'welink-native');
  const pages = fs.readdirSync(dir).map(file => fs.readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/));
  assert.equal(pages.length, 3);
  for (const lines of [...pages, ['  my-bot', ' Navigate ↑↓ |', ' Back esc'], ['  AppKey:', '  │ Please enter │'], [' ┃ > 引用一句', ' Refresh r | Back esc      SESSION 1'], [' ┃ > 引用一句', ' Refresh r | Back', ' esc']]) {
    const p = pageProbe(); await p.start();
    assert.equal(await p.see(lines), true); p.tick(3600000); assert.equal(await p.see(lines), true, lines.join('/').slice(0, 80));
    assert.equal(await p.see(BACK_TO_INPUT['占位句改了文案']), false);
  }
});

test('完全认不出的画面：先拦，满 1 分钟放行；刚代输的 /welink 还在框里不算离开', async () => {
  const p = pageProbe(); await p.start();
  assert.equal(await p.see(['  新版页面']), true);
  p.tick(59000); assert.equal(await p.see(['  新版页面']), true);
  p.tick(1000); assert.equal(await p.see(['  新版页面']), false);
  const q = pageProbe(); q.d.arm('s');
  assert.equal(await q.see([' │ > /welink │', FOOT]), true);
});

test('新补的命令：清单读取失败时补读一次，是技能照旧走技能；一直读不到也不抢，交给引擎', async t => {
  let calls = 0;
  const a = setup(t, { commands: async () => { calls += 1; if (calls === 1) throw new Error('读不到'); return [{ name: 'commit', type: 'prompt' }]; } });
  assert.equal(await a.session.liteSlash('/commit'), null);
  const b = setup(t, { commands: async () => { throw new Error('读不到'); } });
  assert.equal(await b.session.liteSlash('/commit'), null);
  assert.equal(a.terminals.length + b.terminals.length, 0);
});

test('只看了一眼首次菜单就按 Esc：不当成连着，终端照常收起、换模型照常重开', async t => {
  const { session, terminals, detector, show } = setup(t);
  await session.liteSlash('/welink');
  show(MENU); assert.equal(session.welinkHold(), true, '还停在菜单页时不收');
  show(IDLE); assert.equal(session.welinkHold(), false);
  assert.equal(detector.protectedIds().size, 0);
  session.options.model = 'm2';
  await session.attachTerminal({});
  assert.equal(terminals.length, 2);
});

test('连上了但「已连接」文案认不出：也免于闲置休眠；保留旧终端时说明一次仍是旧设置；小标不乱显示', async t => {
  const { session, terminals, notices, detector, show } = setup(t);
  await session.liteSlash('/welink');
  show(MENU); show(QR); show(IDLE);
  assert.deepEqual([...detector.protectedIds()], ['hub-w']);
  assert.equal(detector.isLinked('hub-w'), false);
  session.options.model = 'm2';
  await session.attachTerminal({}); await session.attachTerminal({});
  assert.equal(terminals.length, 1);
  assert.equal(notices.filter(text => /仍按原来的模型/.test(text)).length, 1);
  assert.equal(require('../core/native-action-notice').noticeKind(notices[0]), 'info');
  show(['WeLink 已断开']);
  assert.equal(detector.protectedIds().size, 0, '看到断开就不再保护');
  assert.equal((fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8').match(/getWelinkLinkedIds: \(\) => welinkLinkDetector\.protectedIds\(\)/g) || []).length, 3);
});

test('窄屏直接进连接页、页名认不出：刚敲完 /welink 看到操作条也拦；超时放行后开别的菜单不重新锁', async () => {
  const p = pageProbe(); p.d.noteInput('s', '/welink\r');
  assert.equal(await p.see([' Back esc']), true);
  await p.see(['  新版页面']); p.tick(60000);
  assert.equal(await p.see(['  新版页面']), false);
  assert.equal(await p.see(['  Select model', ' Navigate | Back esc']), false);
  assert.equal(await p.see(['  新版页面']), false);
});
test('没用过 /welink 的卡片终端：对话里有连接页的字，照常执行终端命令', async t => {
  const { session, terminals, show } = setup(t);
  await session.liteSlash('/memory');
  show(['AppID:', 'AppKey:', 'Connect enter', ' │ >    │', FOOT]);
  await session.liteSlash('/memory');
  assert.equal(terminals[0].written.filter(x => x === '/memory').length, 2);
});

test('只看首次菜单不算连着：屏上有「空格」「my-space」、或上次已断开再看一眼，都一样；上次可能还连着的不丢', async t => {
  const { session, show } = setup(t);
  await session.liteSlash('/welink');
  show(['D:\\my-space  │ 按空格键', ...MENU]); show(IDLE);
  assert.equal(session.welinkHold(), false);
  await session.liteSlash('/welink');
  show(QR); show(IDLE); assert.equal(session.welinkHold(), true);
  await session.liteSlash('/welink');
  show(MENU); show(IDLE); assert.equal(session.welinkHold(), true, '可能还连着');
  show(['WeLink 已断开', ...IDLE]);
  await session.liteSlash('/welink');
  show(MENU); show(IDLE); assert.equal(session.welinkHold(), false);
});
test('敲完 /welink 又回到输入框，随后开 /model 菜单：不当成连接页，也不算连着', async () => {
  const p = pageProbe(); p.d.noteInput('s', '/welink\r');
  await p.see([' │ >    │', FOOT]);
  assert.equal(await p.see(['Select model', ' Confirm enter | Back esc']), false);
  assert.equal(p.d.protectedIds().size, 0);
});

test('用户自己在终端里敲 /welink，直接进选助手页（页名认不出）：选完也按可能连着保护', async () => {
  const p = pageProbe(); p.d.noteInput('s', '/welink\r');
  assert.equal(await p.see(['连接WeLink', '  my-bot', ' Navigate | Toggle space | Back esc']), true);
  assert.equal(await p.see([' │ >    │', FOOT]), false);
  assert.deepEqual([...p.d.protectedIds()], ['s']);
});

// 2026-12-25 绿区真机：欢迎页画完了键盘还没接上，打进去的 /about 被丢掉，Hub 却说已代输。
test('终端刚打开时吞了键：看到输入框里真有命令才按回车，没有就重打；命令只执行一次', { timeout: 30000 }, async t => {
  let born = 0; const { session, terminals } = setup(t, { live: () => { born ||= Date.now(); return Date.now() - born > 1000; } });
  const result = await session.liteSlash('/about');
  assert.equal(result.ok, true);
  assert.deepEqual(terminals[0].written, ['/about', '\x15', '/about', '\r']);
});

test('终端一直收不进字：如实说没有执行，不按回车', { timeout: 60000 }, async t => {
  const { session, terminals } = setup(t, { live: () => false });
  await assert.rejects(session.liteSlash('/about'), error => error.notSent === true && /没有执行/.test(error.message));
  assert.equal(terminals[0].written.includes('\r'), false);
});

test('打进去的字迟到叠成两遍：清掉重打，不把叠字提交', { timeout: 30000 }, async t => {
  const { session, terminals } = setup(t); let n = 0; const real = session.welinkHooks.readScreen;
  session.welinkHooks.readScreen = async () => { n += 1; return n < 4 ? ['│ > /about/about'] : real(); };
  const type = session.typeTerminalCommand({ write: d => { (terminals.x ||= []).push(d); } }, '/about');
  session.terminal = null; assert.equal(await type, false, '终端已换掉就停手');
});

// 绿区真机 2026-12-25 录到的时序（两次失败、两次成功）：0.1 秒吐几个字节 → 静默约 3 秒 → 清屏、丢掉之前收到的键 → 3.4～4.7 秒画出输入框，
// 之后欢迎页一直有动画；真执行时 0.3 秒内回显「┃  /about」。
function realTerminal(session, { boxAt = 3700, wipe = false, menu = false } = {}) {
  const spawn = session.options.spawnTerminal, state = { submitted: [], line: '', early: 0 }; let born = 0, echo = [], open = false;
  const ready = () => born && Date.now() - born >= boxAt;
  session.options.spawnTerminal = (...args) => {
    const term = spawn(...args); born = Date.now(); state.born = born;
    const tick = setInterval(() => { if (ready() && !term.killed) term.emit('data', '⠋'); }, 80); term.on('exit', () => clearInterval(tick)); // 动画：永远不静默
    term.write = data => { term.written.push(data); if (!ready()) { state.early += 1; return; }
      if (data === '\r') { state.enterAt = Date.now(); if (wipe) { state.line = ''; return; } if (state.line) { state.submitted.push(state.line); echo = [' ┃  ' + state.line + '        Stats', ' ┃  1分钟前']; open = menu; } state.line = ''; }
      else if (data === '\x15') state.line = ''; else state.line += data; };
    return term;
  };
  session.welinkHooks.readScreen = async () => !ready() ? ['', ''] : open ? [...echo, '  Memory', ' Open enter | Exit esc']
    : [...echo, ...(echo.length ? ['Commit ID: x'] : ['│ RECENT SESSIONS  /sessions  │']), `│ > ${state.line || 'Anything I can assist you with? (Ctrl+J 换行 · esc×2 清空)'}`];
  return state;
}
for (const boxAt of [3700, 4700]) test(`真机时序：输入框 ${boxAt / 1000} 秒才出现、之后一直有动画，命令真的执行一次，也不白等到上限`, { timeout: 40000 }, async t => {
  const { session } = setup(t), state = realTerminal(session, { boxAt });
  const result = await session.liteSlash('/about');
  assert.deepEqual(state.submitted, ['/about'], '说成功就得真的执行了'); assert.equal(state.early, 0, '输入框出现前一个字都不打');
  assert.equal(result.ok, true); assert.equal(result.unconfirmed, undefined);
  assert.ok(Date.now() - state.born < boxAt + 3000, '框一出来就打，不等静默');
});

test('回车后字被重画冲掉、没有回显：说「没确认执行」并切到后台，不报成功、不补回车', { timeout: 40000 }, async t => {
  const { session, terminals } = setup(t), state = realTerminal(session, { boxAt: 300, wipe: true });
  const result = await session.liteSlash('/about');
  assert.deepEqual(state.submitted, []); assert.equal(result.unconfirmed, true); assert.equal(result.openBackstage, true);
  assert.match(result.commandOutput, /没确认 \/about 是否执行，请到后台看一眼/); assert.doesNotMatch(result.commandOutput, /已在后台终端|代你输入/);
  assert.equal(terminals[0].written.filter(x => x === '\r').length, 1);
});

test('命令打开菜单（输入框没了）：看到回显或菜单操作说明算执行；真机录的 WeLink 三屏都认得出', { timeout: 40000 }, async t => {
  const { session } = setup(t), state = realTerminal(session, { boxAt: 300, menu: true });
  const result = await session.liteSlash('/memory'); assert.equal(result.unconfirmed, undefined); assert.deepEqual(state.submitted, ['/memory']);
  const dir = path.join(__dirname, 'fixtures', 'welink-native');
  for (const file of fs.readdirSync(dir)) { const env = setup(t); env.session.terminal = {}; const lines = fs.readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/);
    env.session.welinkHooks.readScreen = async () => lines; assert.equal(await env.session.terminalCommandOutcome(env.session.terminal, '/welink', ''), 'executed', file); env.session.terminal = null; }
});

test('同名命令上一次的回显不算这一次的', { timeout: 40000 }, async t => {
  const { session } = setup(t); session.terminal = {}; session.welinkHooks.readScreen = async () => [' ┃  /about', ' ┃  1分钟前', IDLE[0]];
  assert.equal(await session.terminalCommandOutcome(session.terminal, '/about', await session.terminalEcho('/about')), 'unknown'); session.terminal = null;
});

// 用真实字节流和真实读屏：框里的字是谁的。gray 是占位和推荐输入的颜色；光标停在哪由 home 决定。
async function drawn(t, { gray = '\x1b[90m' } = {}) {
  const env = setup(t), { session, terminals } = env; delete session.terminalLines;
  const spawn = session.options.spawnTerminal, submitted = []; let line = '', ghost = '';
  const paint = (term, { home = false } = {}) => { const text = line || ghost || 'Anything I can assist you with? (Ctrl+J)', soft = !line;
    term.emit('data', `\x1b[5;1H\x1b[2K │ > ${soft ? gray : ''}${text}\x1b[0m${soft || home ? '\x1b[5;6H' : ''}`); };
  session.options.spawnTerminal = (...args) => { const term = spawn(...args); setTimeout(() => { term.emit('data', '\x1b[2J'); paint(term); }, 40);
    term.write = data => { term.written.push(data); if (data === '\r') { if (env.stuck) return; submitted.push(line); term.emit('data', `\x1b[1;1H\x1b[2K ┃  ${line} \x1b[${submitted.length + 1};1H`); line = ''; ghost = ''; } else if (data === '\x15') line = ''; else line += data; paint(term); };
    return term; };
  await session.attachTerminal({ cols: 113, rows: 27 }); await wait(80); await session.terminalDraft?.();
  return Object.assign(env, { submitted, set: (text, options = {}) => { if (options.ghost) { ghost = text; line = ''; } else line = text; paint(terminals[0], options); }, box: () => line });
}
const press = sid => require('../core/codeagent-model-picker').noteUserInput(sid, 'x', Date.now() - 60_000);

test('终端里有用户很久以前留下的草稿：不清、不打，说「有没发出的内容」；光标移到开头也一样', { timeout: 20000 }, async t => {
  const env = await drawn(t); press('hub-w');
  for (const options of [{}, { home: true }]) {
    env.set('写了一半的话', options);
    await assert.rejects(env.session.liteSlash('/about'), error => error.notSent && error.code === 'terminal-draft' && /终端里有没发出的内容，先处理再试/.test(error.message));
    assert.deepEqual(env.terminals[0].written, []); assert.equal(env.box(), '写了一半的话');
  }
});

test('灰色占位、推荐输入不算草稿：用户按过键之后照样能发；同样的字是普通颜色就是草稿', { timeout: 20000 }, async t => {
  const env = await drawn(t); press('hub-w');
  env.set('帮我看看这个项目的结构', { ghost: true });
  assert.equal(await env.session.terminalDraft(), '');
  assert.equal((await env.session.liteSlash('/about')).ok, true); assert.deepEqual(env.submitted, ['/about']);
  env.set('帮我看看这个项目的结构'); assert.equal(await env.session.terminalDraft(), 'user');
  const dim = await drawn(t, { gray: '\x1b[2m' }); press('hub-w'); dim.session.terminalHintStyle = null;
  dim.set('推荐的一句', { ghost: true }); assert.equal(await dim.session.terminalDraft(), '', '终端标成暗色的也认');
});

test('审查：占位没上色、框空白、用户没按过键，光标在开头的字都当草稿；/welink 被草稿拦下不算进过连接页', { timeout: 20000 }, async t => {
  const plain = await drawn(t, { gray: '' }); press('hub-w');
  assert.equal(plain.session.terminalHintStyle, null, '普通颜色不记成灰字');
  for (const command of ['/about', '/welink']) { plain.set('还没写完', { home: true }); await assert.rejects(plain.session.liteSlash(command), error => error.code === 'terminal-draft'); }
  assert.equal(plain.session.welinkHold(), false); assert.deepEqual(plain.terminals[0].written, []); assert.deepEqual(plain.submitted, []);
  const fresh = await drawn(t); fresh.set('停止后放回来的提问', { home: true }); assert.equal(await fresh.session.terminalDraft(), 'user');
  const { menuShown } = require('../core/codeagent-command-outcome');
  for (const line of ['Please enter your API key', 'You can enter any path', 'Press esc to cancel', 'Thinking… (esc to interrupt)']) assert.equal(menuShown([line]), false, line);
  assert.equal(menuShown(['Memory', ' Open enter | Exit esc', '']), true);
});

test('Hub 自己上次打进去、没提交的才清掉重来；一字之差、用户又按过键、没有记录都当草稿', { timeout: 40000 }, async t => {
  const env = await drawn(t); env.stuck = true;
  await assert.rejects(env.session.liteSlash('/about'), error => error.code === 'terminal-not-submitted'); assert.equal(env.box(), '/about');
  const mine = env.session.terminalTyped;
  env.set('/about '.trim() + 'x'); assert.equal(await env.session.terminalDraft(), 'user', '一字之差');
  env.set('/about'); assert.equal(await env.session.terminalDraft(), 'hub');
  env.session.terminalTyped = null; assert.equal(await env.session.terminalDraft(), 'user', '没有记录（Hub 重启后）');
  env.session.terminalTyped = mine; env.stuck = false;
  assert.equal((await env.session.liteSlash('/about')).ok, true); assert.deepEqual(env.submitted, ['/about'], '没有叠成两遍');
  env.stuck = true; await assert.rejects(env.session.liteSlash('/about')); press('hub-w');
  assert.equal(await env.session.terminalDraft(), 'user', '用户按过键就不再当成 Hub 的');
});

// 复核 2026-12-25：欢迎页动画约每秒 4 KB，只回放末尾一段时，停几分钟就看不到输入框，命令被误拒。用真实字节流和真实读屏。
test('后台停在欢迎页很久、动画刷了 1 MB：照样认得出输入框，命令执行一次；尺寸变了也跟着变', { timeout: 40000 }, async t => {
  const { session, terminals } = setup(t); delete session.terminalLines;
  const spawn = session.options.spawnTerminal, submitted = []; let line = '';
  session.options.spawnTerminal = (...args) => { const term = spawn(...args);
    const box = () => term.emit('data', `\x1b[5;1H\x1b[2K │ > ${line || 'Anything I can assist you with? (Ctrl+J)'}`);
    setTimeout(() => { term.emit('data', '\x1b[2J'); box(); }, 60);
    term.write = data => { term.written.push(data); if (data === '\r') { submitted.push(line); term.emit('data', `\x1b[1;1H ┃  ${line}\r\n ┃  1分钟前`); line = ''; } else if (data === '\x15') line = ''; else line += data; box(); };
    return term; };
  await session.attachTerminal({ cols: 113, rows: 27 }); await wait(100);
  for (let i = 0; i < 1000; i++) terminals[0].emit('data', '\x1b7\x1b[12;1H' + '⠋⠙'.repeat(250) + '\x1b[12;1H\x1b[2K\x1b8');
  const at = Date.now(), result = await session.liteSlash('/about');
  assert.equal(result.ok, true); assert.equal(result.unconfirmed, undefined); assert.deepEqual(submitted, ['/about']); assert.ok(Date.now() - at < 3000);
  session.resize(80, 20); assert.equal((await session.terminalLines()).length, 20);
  session.closeTerminal(); assert.equal(session.terminalScreen, null, '终端关了就释放');
});

test('刚点开后台就从卡片发命令：等输入框出现再打，不误说「不在输入框」', { timeout: 40000 }, async t => {
  const { session } = setup(t), state = realTerminal(session, { boxAt: 4700 });
  await session.attachTerminal({}); await wait(300);
  assert.equal((await session.liteSlash('/about')).ok, true); assert.deepEqual(state.submitted, ['/about']); assert.equal(state.early, 0);
});

test('一直认不出输入框：不打字、不按回车，说没有执行；已开着的终端停在别的界面，也不往里送键', { timeout: 60000 }, async t => {
  const { session, terminals } = setup(t); session.welinkHooks.readScreen = async () => ['看不出是什么'];
  await assert.rejects(session.liteSlash('/about'), error => error.notSent && /没有执行/.test(error.message));
  assert.deepEqual(terminals[0].written, []);
  session.terminalOpenedAt = Date.now() - 60_000;
  await assert.rejects(session.liteSlash('/about'), error => error.notSent && /按 Esc 回到输入框再试/.test(error.message));
  assert.deepEqual(terminals[0].written, []);
});

test('用户正好在后台终端里打字：不清他的字、不重打、不按回车，直接说没有执行', { timeout: 30000 }, async t => {
  const picker = require('../core/codeagent-model-picker');
  t.after(() => picker.noteUserInput('hub-w', 'x', Date.now() - 60_000));
  const { session, terminals } = setup(t); await session.liteSlash('/memory'); const base = terminals[0].written.length;
  const idle = session.welinkHooks.readScreen;
  session.welinkHooks.readScreen = async () => ['│ > 我的草稿']; picker.noteUserInput('hub-w', '稿');
  await assert.rejects(session.liteSlash('/about'), error => error.notSent && error.code === 'terminal-draft');
  assert.equal(terminals[0].written.length, base, '一个键都没送');
  // 打进去之后用户才开始打字
  picker.noteUserInput('hub-w', 'x', Date.now() - 60_000); session.welinkHooks.readScreen = idle;
  const run = session.liteSlash('/about'); await wait(60);
  session.welinkHooks.readScreen = async () => ['│ > /about 我的字']; picker.noteUserInput('hub-w', '字');
  await assert.rejects(run, error => error.code === 'terminal-user-typing');
  assert.deepEqual(terminals[0].written.slice(base), ['/about'], '之后没再动');
});

test('按了回车但命令还留在输入框里：不说已代输，也不补回车', { timeout: 30000 }, async t => {
  const { session, terminals } = setup(t); session.welinkHooks.readScreen = async () => terminals[0].written.length ? ['│ > /about'] : IDLE;
  await assert.rejects(session.liteSlash('/about'), error => error.notSent && /没有提交/.test(error.message));
  assert.deepEqual(terminals[0].written, ['/about', '\r']);
});

// 复核（2026-12-25）：终端慢、字晚几秒才显示时，重打会叠成两遍提交。按实际提交了什么判断，不看写了哪些键。
for (const delay of [800, 2000, 3500]) test(`按键晚 ${delay} 毫秒才显示：实际只提交一次 /about`, { timeout: 40000 }, async t => {
  const { session, terminals } = setup(t); let line = ''; const submitted = [];
  session.welinkHooks.readScreen = async () => [`│ > ${line || 'Anything I can assist you with? (Ctrl+J 换行 · esc×2 清空)'}`];
  const spawn = session.options.spawnTerminal;
  session.options.spawnTerminal = (...args) => { const term = spawn(...args); term.write = data => { term.written.push(data); setTimeout(() => { if (data === '\r') { submitted.push(line); line = ''; } else if (data === '\x15') line = ''; else line += data; }, delay); }; return term; };
  const result = await session.liteSlash('/about');
  assert.equal(result.ok, true); assert.deepEqual(submitted, ['/about']); assert.equal(terminals[0].written.filter(x => x === '\r').length, 1);
});

test('输入框在命令后面带灰色参数提示：照样执行', { timeout: 30000 }, async t => {
  const { session, terminals } = setup(t); let line = '';
  const spawn = session.options.spawnTerminal;
  session.options.spawnTerminal = (...args) => { const term = spawn(...args); term.write = data => { term.written.push(data); line = data === '\r' || data === '\x15' ? '' : line + data; }; return term; };
  session.welinkHooks.readScreen = async () => line ? [`│ > ${line} [name]`] : IDLE;
  assert.equal((await session.liteSlash('/memory')).ok, true); assert.deepEqual(terminals[0].written, ['/memory', '\r']);
});
