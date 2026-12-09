'use strict';
// 删除群聊真机三处问题（负责人 #1153）：
// 1. 删掉正开着的群聊后回主页：外层选中或群聊面板自己正显示着它，都要清选中、收面板、回主页（原来只认外层选中，右侧面板还开着）。
// 2. 公司版侧栏（A 版）把「详细信息」条整条收起，「最近删除」入口跟着看不见：挪到底部固定区，原按钮节点和点击处理不变。
// 3a. 删除失败的常驻提示写人话，英文错误码、路径进「查看技术详情」。
// 3b. 点下 ✕ 当场（0.3 秒内）在面板顶部出现「正在关闭群聊…」，不再只改按钮的悬停提示。
// 用真实模块（groupchat-close / sidebar-v3 / meeting-trash / groupchat-delete）、真实 EventTarget 点击、真实文件系统报错，不打桩替换被测代码。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');

test('#1153-1 删掉的群聊只在群聊面板里开着（外层已回主页）：也清选中、收面板、回主页', () => {
  const { leaveMeetingView } = require('../renderer/groupchat-close');
  assert.equal(typeof leaveMeetingView, 'function', '要有统一的「关掉 / 删掉后收界面」');
  const run = (outer, room, id) => {
    const view = { outer, room, home: 0, panelClosed: 0 };
    const acted = leaveMeetingView(id, { outerActiveId: view.outer, roomActiveId: view.room,
      clearOuter: () => { view.outer = null; }, closePanel: () => { view.panelClosed++; view.room = null; }, goHome: () => { view.home++; } });
    return { acted, ...view };
  };
  // 真机截图的状态：外层没选中（主区是主页），群聊面板还在右侧开着被删的群
  assert.deepEqual(run(null, 'gd4', 'gd4'), { acted: true, outer: null, room: null, home: 1, panelClosed: 1 });
  // 外层选中着它
  assert.deepEqual(run('gd4', 'gd4', 'gd4'), { acted: true, outer: null, room: null, home: 1, panelClosed: 1 });
  // 正开着的是别的群：什么都不动
  assert.deepEqual(run('other', 'other', 'gd4'), { acted: false, outer: 'other', room: 'other', home: 0, panelClosed: 0 });

  // 删群的两条收尾路径都走这一套：主进程 meeting-closed 事件、右键删除成功后
  const renderer = fs.readFileSync(path.join(root, 'renderer/renderer.js'), 'utf8');
  const handler = renderer.slice(renderer.indexOf("ipcRenderer.on('meeting-closed'"), renderer.indexOf("ipcRenderer.on('meeting-closed'") + 2500);
  assert.match(handler, /leaveMeetingView\(meetingId\)/, 'meeting-closed 收尾要同时认群聊面板正显示的群');
  assert.match(renderer, /roomActiveId: room\?\.getActiveMeetingId\?\.\(\)/, '要把群聊面板自己的当前群聊传进去');
  const menus = fs.readFileSync(path.join(root, 'renderer/context-menus.js'), 'utf8');
  assert.match(menus, /window\.__closeMeetingToHome\(sid\)/, '右键删除成功后和顶栏 ✕ 关群同一套收尾');
});

// 最小 DOM：节点是真实 EventTarget，点击处理挂在节点上，挪位置后仍是同一个节点。
class Node extends EventTarget {
  constructor(tag, doc) { super(); this.tagName = tag.toUpperCase(); this.ownerDocument = doc; this.children = []; this.parent = null; this.dataset = {}; this.id = ''; this.hidden = false; this._html = ''; this.attrs = {};
    const classes = new Set(); this.classList = { add: (...c) => c.forEach(x => classes.add(x)), remove: (...c) => c.forEach(x => classes.delete(x)), toggle: (c, on) => (on ?? !classes.has(c)) ? classes.add(c) : classes.delete(c), contains: c => classes.has(c) };
    Object.defineProperty(this, 'className', { get: () => [...classes].join(' '), set: v => { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach(x => classes.add(x)); } }); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._html = String(v); for (const c of this.children) c.parent = null; this.children = [];
    for (const m of this._html.matchAll(/<(\w+)[^>]*\bid="([^"]+)"/g)) { const n = new Node(m[1], this.ownerDocument); n.id = m[2]; this.append(n); } }
  append(...nodes) { for (const n of nodes) { n.remove(); n.parent = this; this.children.push(n); } }
  prepend(n) { n.remove(); n.parent = this; this.children.unshift(n); }
  after(n) { const p = this.parent; if (!p) return; n.remove(); n.parent = p; p.children.splice(p.children.indexOf(this) + 1, 0, n); }
  insertBefore(n, ref) { n.remove(); n.parent = this; const i = this.children.indexOf(ref); this.children.splice(i < 0 ? this.children.length : i, 0, n); }
  remove() { if (this.parent) { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; } }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest() { return null; }
}
function makeDoc() {
  const doc = { documentElement: { dataset: {} } };
  doc.createElement = tag => new Node(tag, doc);
  const body = new Node('body', doc);
  const walk = (n, id) => { if (n.id === id) return n; for (const c of n.children) { const hit = walk(c, id); if (hit) return hit; } return null; };
  doc.getElementById = id => walk(body, id);
  doc.querySelector = () => null;
  doc.body = body;
  return doc;
}

test('#1153-2 公司版侧栏收起「详细信息」条后，「最近删除」挪到底部固定区，一直看得见、点了照常打开', () => {
  const { installSidebarV3 } = require('../renderer/sidebar-v3');
  const doc = makeDoc();
  const sidebar = doc.createElement('aside'); sidebar.id = 'session-sidebar'; doc.body.append(sidebar);
  const bar = doc.createElement('div'); bar.className = 'session-detail-bar'; sidebar.append(bar);
  const trash = doc.createElement('button'); trash.id = 'btn-meeting-trash'; trash.textContent = '最近删除'; bar.append(trash);
  const list = doc.createElement('div'); list.id = 'session-list'; sidebar.append(list);
  let opened = 0;
  trash.addEventListener('click', () => { opened++; });   // renderer.js 里绑定的打开「最近删除」
  installSidebarV3({ document: doc, window: {}, storage: null });
  const btn = doc.getElementById('btn-meeting-trash');
  assert.equal(btn, trash, '同一个按钮节点');
  assert.notEqual(btn.parent, bar, '不能还留在被 A 版整条收起（display:none）的「详细信息」条里');
  assert.equal(btn.parent?.id, 'sidebar-v3-foot', '放在底部固定区');
  const foot = btn.parent;
  assert.equal(foot.children[foot.children.indexOf(btn) - 1]?.id, 'sidebar-archive-host', '紧跟在归档入口下面');
  assert.match(btn.innerHTML, /最近删除/);
  btn.dispatchEvent(new Event('click'));
  assert.equal(opened, 1, '点击处理不变');
  // 样式：A 版的收起规则不再罩住它；只在助理页签藏
  const css = fs.readFileSync(path.join(root, 'renderer/styles/sidebar-v3.css'), 'utf8');
  assert.match(css, /\.session-detail-bar,[\s\S]*?display: none !important/);
  assert.match(css, /data-side-tab="assistant"\] :is\([^)]*\.sidebar-meeting-trash\)/);
});

test('#1153-2 删除成功的提示带「打开最近删除」按钮', () => {
  const menus = fs.readFileSync(path.join(root, 'renderer/context-menus.js'), 'utf8');
  assert.match(menus, /showDeletedNotice\(outcome\.message\)/);
  assert.match(menus, /label: '打开最近删除'[^\n]*meeting-trash-panel'\)\.open/);
});

test('#1153-3a 没能收进「最近删除」：正文是人话原因，英文错误码和路径只进详情', async () => {
  const trashMod = require('../core/meeting-trash');
  assert.equal(typeof trashMod.trashFailure, 'function');
  // 真实的文件系统报错：在一个普通文件下面建目录
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-trash-fail-'));
  const blocker = path.join(dir, 'trash');
  fs.writeFileSync(blocker, 'x');
  let realError;
  try { fs.mkdirSync(path.join(blocker, 'meetings'), { recursive: true }); } catch (error) { realError = error; }
  assert.ok(realError, '要拿到真实的写盘报错');
  const out = trashMod.trashFailure(realError);
  assert.equal(out.ok, false);
  assert.equal(out.error, 'trash-failed');
  assert.match(out.message, /没能先把群聊放进「最近删除」（磁盘上这个位置写不进去）/);
  assert.match(out.message, /群聊还在原处/);
  assert.doesNotMatch(out.message, /E[A-Z]{3,}|[A-Za-z]:\\|\/tmp|gc-trash-fail/, '正文不出现错误码和路径');
  assert.match(out.detail, /gc-trash-fail/, '原始报错进详情');
  const eperm = Object.assign(new Error(`EPERM: operation not permitted, open '${blocker}'`), { code: 'EPERM' });
  assert.match(trashMod.trashFailure(eperm).message, /没有写入权限/);
  assert.match(trashMod.trashFailure(Object.assign(new Error('no space'), { code: 'ENOSPC' })).message, /磁盘满了/);
  fs.rmSync(dir, { recursive: true, force: true });

  // 界面拿到主进程的结果：正文照用人话，原文带去「查看技术详情」
  const del = require('../renderer/groupchat-delete');
  const res = await del.confirmAndDelete({ meeting: { id: 'm1', title: 'GD4', subSessions: [] }, sessions: new Map(), confirm: async () => true,
    ipcRenderer: { invoke: async () => out } });
  assert.equal(res.status, 'failed');
  assert.match(res.message, /「GD4」：没能先把群聊放进「最近删除」/);
  assert.equal((res.message.match(/还在原处/g) || []).length, 1, '「还在原处」不重复说');
  assert.equal(res.detail, out.detail);
  assert.equal(res.title, '群聊没有删除');
});

test('#1153-3b 点下 ✕（真实 EventTarget 点击）0.3 秒内面板顶部出现「正在关闭群聊…」，结束后收掉', async () => {
  const { bindCloseButton } = require('../renderer/groupchat-close');
  const button = new EventTarget();
  button.title = '关闭群聊'; button.disabled = false;
  let finish;
  const ipcRenderer = { invoke: (channel, id) => new Promise(resolve => { finish = () => resolve({ ok: true, meetingDormant: true, suspended: [id] }); }) };
  const shown = [];
  let banner = null, closed = 0;
  bindCloseButton(button, { meetingId: 'gd4', ipcRenderer, onClosed: () => { closed++; }, showProblem: () => {},
    showProgress: text => { banner = text; shown.push([text, Date.now()]); }, clearProgress: () => { banner = null; } });
  const t0 = Date.now();
  button.dispatchEvent(new Event('click'));
  await new Promise(r => setTimeout(r, 300));
  assert.equal(banner, '正在关闭群聊…', '0.3 秒内要看得见进度文字（原来只改了按钮悬停提示）');
  assert.ok(shown[0][1] - t0 < 300);
  assert.equal(button.disabled, true, '进行中按钮变灰');
  finish();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(banner, null, '结束后收掉进度');
  assert.equal(closed, 1);
  assert.equal(button.disabled, false);
});
