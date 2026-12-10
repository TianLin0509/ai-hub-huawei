'use strict';
// 桌宠右键菜单压缩（2026-12-10）：主卡片只留常用项，「状态 / 让助理帮我 / 说话 / 形象」收成一行，悬停在旁边弹二级菜单。
// 这里验主进程那一半（窗口宽度、二级菜单方向随屏幕边缘换边、卡片角仍落在鼠标处、名字下不再重复「N 条没看」、专注剩余分钟），
// 以及页面结构（原有每一项都还在、5 个开关放进「说话」二级菜单、关着时不留定时器）。真实界面另有 tests/e2e-pet-menu-compact-cdp.js 截图核对。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { NoticeBus } = require('../core/company-assistant/notice-bus');
const { createHubPetController } = require('../main/hub-pet-controller');

class FakeWindow extends EventEmitter {
  constructor(opts) {
    super(); this.opts = opts; this.bounds = { x: 0, y: 0, width: opts.width, height: opts.height }; this.destroyed = false; this.visible = false;
    this.webContents = new EventEmitter(); this.sent = []; this.webContents.send = (channel, payload) => this.sent.push({ channel, payload });
    FakeWindow.all.push(this);
  }
  isDestroyed() { return this.destroyed; }
  getBounds() { return this.bounds; }
  setBounds(b) { this.bounds = { ...b }; }
  setPosition(x, y) { this.bounds = { ...this.bounds, x, y }; }
  setIgnoreMouseEvents() {} setMenuBarVisibility() {}
  setAlwaysOnTop() {} isAlwaysOnTop() { return true; } moveTop() {}
  loadFile() { return Promise.resolve(); }
  show() { this.visible = true; } showInactive() { this.visible = true; this.emit('show'); } hide() { this.visible = false; }
  focus() {} isVisible() { return this.visible; }
  destroy() { this.destroyed = true; this.emit('closed'); }
}
FakeWindow.all = [];
function fakeIpc() {
  const ipc = new EventEmitter();
  ipc.handle = () => {}; ipc.removeHandler = () => {};
  return ipc;
}

function setup(t, saved = {}, extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-menu-1210-'));
  fs.writeFileSync(path.join(dataDir, 'hub-pet.json'), JSON.stringify({ enabled: true, introduced: true, clickHinted: true, ...saved }));
  FakeWindow.all = [];
  const ipcMain = fakeIpc();
  const display = { workArea: { x: 0, y: 0, width: 1600, height: 900 } };
  const cur = { x: 100, y: 100 };
  const screen = Object.assign(new EventEmitter(), { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ ...cur }) });
  const powerMonitor = Object.assign(new EventEmitter(), { getSystemIdleTime: () => 0 });
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, noticeBus: new NoticeBus(), dataDir,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: path.join(__dirname, '../renderer/hub-pet/pet.html'), preloadPath: 'fixture-preload.js',
    screen, powerMonitor, now: () => Date.now(), watchFullscreen: false, logger: { warn() {} }, sendToRenderer() {}, ...extra });
  c.start();
  const win = c.getWindow();
  win.showInactive();
  t.after(() => { c.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const openAt = (x, y) => {
    cur.x = x; cur.y = y;
    ipcMain.emit('hub-pet:menu', { sender: win.webContents });
    const menu = FakeWindow.all.find(w => w.opts.title === 'AI Hub 桌宠菜单');
    menu.webContents.emit('did-finish-load');
    const origin = menu.sent.filter(m => m.channel === 'hub-pet-menu:open').at(-1).payload;
    return { menu, origin, bounds: menu.getBounds() };
  };
  return { c, win, ipcMain, openAt };
}

test('二级菜单默认开在右边；窗口一直按「卡片 + 二级菜单」的宽度开，卡片左上角落在鼠标处', t => {
  const { openAt } = setup(t);
  const { origin, bounds } = openAt(100, 100);
  assert.equal(origin.fly, 'right');
  assert.equal(bounds.width, 488);
  assert.equal(bounds.x + origin.cardLeft + 14, 100, '卡片左边缘对准鼠标');
  assert.equal(bounds.y + 10, 100);
});

test('靠屏幕右边打开：二级菜单换到卡片左边，窗口不出屏，卡片仍贴着鼠标', t => {
  const { openAt } = setup(t);
  for (const x of [1200, 1500]) {
    const { origin, bounds } = openAt(x, 100);
    assert.equal(origin.fly, 'left', 'x=' + x);
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 1600, 'inside work area x=' + x);
    assert.equal(origin.cardLeft, 228, '卡片在窗口右侧、左边留给二级菜单');
    const cardLeftEdge = bounds.x + origin.cardLeft + 14, cardRightEdge = cardLeftEdge + 232;
    if (x === 1200) assert.equal(cardLeftEdge, 1200, '右边放得下卡片：卡片照旧往右开');
    else assert.equal(cardRightEdge, x, '右边放不下卡片：卡片往左开、右边缘对准鼠标');
  }
});

test('名字下面不再重复「N 条没看」，只留可点的「看 N 条没看的」；专注时带剩余分钟给「说话」那一行', t => {
  const { c } = setup(t, { mode: 'quiet' });
  c.notify({ sessionId: 's1', title: '测试会话', body: '测试消息', completedAt: Date.now() - 1500 });
  const s = c._menuState();
  assert.ok(s.quick.some(q => q.type === 'inbox' && /条没看的/.test(q.label)), JSON.stringify(s.quick));
  assert.doesNotMatch(s.status, /条没看/);
  assert.equal(s.focusLeft, 0);
  c._menuAct({ type: 'focus', value: true });
  const f = c._menuState();
  assert.equal(f.focus, true);
  assert.equal(f.focusLeft, 25);
  assert.match(f.focusText, /剩 25 分/);
});

test('页面结构：原有每一项都还在；4 个「… ›」入口对应 4 个二级菜单；5 个开关进了「说话」；旧的状态宫格拿掉了', () => {
  const html = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet-menu.html'), 'utf8');
  for (const id of ['sound-touch', 'quick', 'live-auto', 'actions', 'modes', 'focus', 'quiet-hour', 'silent-today', 'notice-only', 'always-top', 'roles', 'open-settings', 'hide-pet']) {
    assert.match(html, new RegExp('id="' + id + '"'), id);
  }
  const subs = [...html.matchAll(/class="item sub" id="([\w-]+)"[^>]*data-fly="([\w-]+)"/g)].map(m => [m[1], m[2]]);
  assert.deepEqual(subs, [['live-row', 'fly-live'], ['actions-row', 'fly-actions'], ['talk-row', 'fly-talk'], ['roles-row', 'fly-roles']]);
  for (const [, fly] of subs) assert.match(html, new RegExp('id="' + fly + '" class="fly" role="menu"[^>]*hidden'), fly);
  const talk = html.slice(html.indexOf('id="fly-talk"'), html.indexOf('id="fly-roles"'));
  assert.equal((talk.match(/class="item toggle"/g) || []).length, 5);
  assert.doesNotMatch(html, /live-grid/);
  const card = html.slice(html.indexOf('id="card"'), html.indexOf('id="fly-live"'));
  assert.doesNotMatch(card, /class="item toggle"/, '主卡片里不再有开关行');
});

test('怠速零开销：菜单脚本不用 setInterval；唯一的小定时器在关二级菜单和每次打开时清掉', () => {
  const js = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet-menu.js'), 'utf8');
  assert.doesNotMatch(js, /setInterval\(/);
  assert.equal((js.match(/setTimeout\(/g) || []).length, 1);
  const closeFly = js.slice(js.indexOf('function closeFly'), js.indexOf('function closeFly') + 200);
  assert.match(closeFly, /clearTimeout\(closeTimer\)/);
  const onOpen = js.slice(js.indexOf('api.onOpen('));
  assert.match(onOpen, /closeFly\(\)/);
  // 键盘：上下、朝二级菜单的方向键 / 回车进入、反方向或 Esc 退回
  assert.match(js, /e\.key === into/);
  assert.match(js, /inFly && e\.key === back/);
});

test('复审 P1-1：广场手动选了菜单 8 项以外的状态（查资料），菜单收到名字和「手动」；广场 15 个状态都有名字', t => {
  let live = { status: 'research', manual: true };
  const { c } = setup(t, {}, { getLiveStatus: () => live, setLiveStatus: () => {} });
  const s = c._menuState().liveStatus;
  assert.equal(s.current, 'research');
  assert.equal(s.manual, true);
  assert.deepEqual(s.other, { label: '查资料', img: 'research' });
  live = { status: 'working', manual: false };
  assert.equal(c._menuState().liveStatus.other.label, '搬砖中');
  live = { status: 'coding', manual: false };
  assert.equal('other' in c._menuState().liveStatus, false, '菜单 8 项里的不重复带');
  const { LIVE_STATUSES } = require('../core/community/schema');
  const { LIVE_MENU_STATUSES, LIVE_STATUS_LABELS } = require('../core/hub-pet/state');
  for (const id of LIVE_STATUSES) assert.ok(LIVE_MENU_STATUSES.some(i => i.id === id) || LIVE_STATUS_LABELS[id], id);
  const js = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet-menu.js'), 'utf8');
  assert.match(js, /setHint\(\$\('live-hint'\), live\.manual \? '手动' : cur \? '自动' : ''/, '「手动」只看 manual，不看是否在 8 项里');
});

test('复审 P1-2 / P2-4：原焦点项变灰时落回二级菜单当前项；菜单收起时通知渲染端关二级菜单', () => {
  const js = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet-menu.js'), 'utf8');
  assert.match(js, /fly\.querySelector\('\.item\.on:not\(:disabled\)'\) \|\| focusables\(fly\)\[0\]/);
  assert.match(js, /api\.onHidden\(\(\) => closeFly\(\)\)/);
  const main = fs.readFileSync(path.join(__dirname, '../main/hub-pet-controller.js'), 'utf8');
  assert.match(main, /menuWin\.hide\(\); try \{ menuWin\.webContents\.send\('hub-pet-menu:hidden'\)/);
  const css = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet-menu.css'), 'utf8');
  assert.match(css, /\.item:disabled:hover \.ico \{ color: var\(--pet-muted\); \}/);
});

test('复审 r2 P1-3：冷启动首开不先按过矮的高度亮出——初始高度够全高，渲染完同步报高度（隐藏窗口不跑 rAF）', t => {
  const main = fs.readFileSync(path.join(__dirname, '../main/hub-pet-controller.js'), 'utf8');
  const h = Number((main.match(/let menuSize = \{ width: MENU_W, height: (\d+) \}/) || [])[1]);
  assert.ok(h >= 480, 'initial menu height ' + h);
  const js = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet-menu.js'), 'utf8');
  const tail = js.slice(js.indexOf('const box = () =>'), js.indexOf('// ---------- 二级菜单'));
  assert.ok(/\n\s+api\.size\(box\(\)\);/.test(tail), '同步上报');
  assert.ok(tail.indexOf('api.size(box())') < tail.indexOf('requestAnimationFrame'), '同步上报在 rAF 兜底之前');
  // 首开时主进程拿到的就是真实高度：窗口还没 show 时渲染端先报了高，open() 按它定窗口
  const { openAt } = setup(t);
  const { menu } = openAt(100, 100);
  assert.ok(menu.opts.height >= 480, '窗口建出来就够高');
});
