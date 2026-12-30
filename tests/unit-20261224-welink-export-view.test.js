'use strict';
// 看着它导：弹层和右下角小条共用的文字，以及小条窗口什么时候出现、什么时候收起。
const test = require('node:test'), assert = require('node:assert/strict'), { EventEmitter } = require('node:events');
const { exportView, span } = require('../core/company-assistant/welink-export-view');
const { createExportStrip } = require('../main/annual-export-strip');
const run = { visible: true, state: 'running', current: '示例同事', step: 'date', why: '', done: 2, failed: 0, total: 31, missed: [], startedAt: 5, endedAt: 0 };

test('分批估时与进度条一致，单人和不足一分钟的批次也有预计时间', () => {
  assert.deepEqual([1, 10, 30].map(span), ['约 1 分钟', '约 2 分钟', '约 6 分钟']);
  assert.match(exportView({ ...run, total: 30, done: 0 }).count, /还要约 6 分钟/);
});
test('停止收尾中保持进度可见，停止结果与未关标签数量同时展示', () => {
  const v = exportView({ ...run, state: 'stopping', why: '正在停止上一轮，请稍候…' });
  assert.ok(v.live && !v.paused); assert.match(v.now, /正在停止/);
  const done = exportView({ ...run, state: 'stopped', why: '已停止', mixed: 5 });
  assert.match(done.why, /已停止.*5.*标签/);
});
test('直达阶段不提示自动暂停，不覆盖手动暂停或收尾文字', () => {
  const a = { ...run, step: 'front' };
  assert.equal(exportView(a).now, '正在打开聊天');
  assert.equal(exportView({ ...a, single: true }).now, '正在打开聊天');
  assert.equal(exportView({ ...a, state: 'paused', why: '暂停中' }).now, '暂停中');
  assert.equal(exportView({ ...a, step: 'done' }).now, '正在补进统计');
});
test('导出中：第几位、还要多久、做到哪一步；步骤名不直接给人看', () => {
  const v = exportView(run); assert.equal(v.title, '正在导出 示例同事'); assert.equal(v.count, '第 3 / 31 位，还要约 6 分钟'); assert.equal(v.now, '正在选日期：1 月 1 日到今天');
  assert.doesNotMatch(exportView({ ...run, step: 'something-new' }).now, /[a-z]/);
  assert.equal(exportView({ ...run, current: '', why: '正在看哪些同事有未读，最多约 5 分钟' }).now, '正在看哪些同事有未读，最多约 5 分钟');
  assert.equal(exportView({ ...run, total: 0, done: 0, current: '' }).count, '');
});
test('驱动里每个步骤名都有人话', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../core/company-assistant/welink-export-driver.ps1'), 'utf8');
  const steps = [...new Set([...src.matchAll(/\$step='([a-z]+)'/g)].map(m => m[1]))]; assert.ok(steps.length >= 10);
  for (const step of steps) {
    assert.notEqual(exportView({ ...run, step }).now, '正在核对有没有未读', step);
    assert.notEqual(exportView({ ...run, step }).now, '正在准备', step);
  }
});
test('停下和做完：先说补好几位，没导成的按原因归在一起', () => {
  const p = exportView({ ...run, state: 'paused', why: '你点了 WeLink，先停在这一位' }); assert.ok(p.live && p.paused); assert.equal(p.title, '停在 示例同事'); assert.match(p.now, /你点了 WeLink/);
  const d = exportView({ ...run, state: 'done', done: 29, failed: 2, added: 12480, startedAt: 1, endedAt: 1 + 15 * 60000, missed: [{ name: '甲', why: '有未读' }, { name: '乙', why: '有未读' }] });
  assert.equal(d.title, '29 位的全年消息补好了'); assert.equal(d.facts, '补进 12,480 条，用了 15 分钟'); assert.deepEqual(d.missed, [{ why: '有未读', names: ['甲', '乙'] }]);
  const s = exportView({ ...run, state: 'stopped', why: '连着几位都没导出成功，已停下' }); assert.equal(s.title, '已停下，补好了 2 位'); assert.match(s.why, /连着几位/);
  assert.equal(exportView({ ...run, state: 'done', done: 0, total: 1, failed: 1 }).title, '这次没有补进新的'); assert.equal(exportView(null), null); assert.ok(exportView({ ...run, state: 'done', done: 0, total: 0 }).title);
});

function rig(keepHidden = false) {
  const made = [], ipcMain = new EventEmitter(), acts = [];
  class Win extends EventEmitter {
    constructor(o) { super(); this.o = o; this.sent = []; this.did = []; this.shown = 0; this.dead = false; this.webContents = Object.assign(new EventEmitter(), { send: (c, v) => this.sent.push(v), setWindowOpenHandler() {} }); made.push(this); }
    loadFile() { return Promise.resolve(); } showInactive() { this.shown++; } setFocusable(v) { this.did.push('focusable ' + v); } focus() { this.did.push('focus'); } setSkipTaskbar() {} isDestroyed() { return this.dead; } destroy() { this.dead = true; this.emit('closed'); } getBounds() { return this.b || this.o; } setBounds(b) { this.b = b; this.did.push(`at ${b.x + b.width},${b.y + b.height}`); }
  }
  const area = { workArea: { x: 1920, y: 0, width: 1920, height: 1040 } }, far = { workArea: { x: 3840, y: 0, width: 1920, height: 1040 } };
  const strip = createExportStrip({ BrowserWindow: Win, screen: { getDisplayMatching: r => (r.x >= 3840 ? far : area), getPrimaryDisplay: () => area }, ipcMain, keepHidden, act: n => acts.push(n) });
  const main = new Win({}); made.length = 0; strip.attach(main);
  const press = n => ipcMain.emit('annual-export-strip:act', { sender: made.at(-1).webContents }, n);
  return { strip, made, main, acts, press, ipcMain, ready: () => made.at(-1).webContents.emit('did-finish-load') };
}
test('小条：开始才出现，置顶、不抢焦点，在主窗口那块屏幕右下角；进度变了只更新不重建', () => {
  const { strip, made, ready } = rig(); strip.update(null); assert.equal(made.length, 0);
  strip.update(run); ready(); assert.equal(made.length, 1); const { o } = made[0];
  assert.ok(o.alwaysOnTop && o.focusable === false && o.skipTaskbar && o.webPreferences.sandbox); assert.equal(o.x + o.width, 3820); assert.equal(o.y + o.height, 1020); assert.equal(made[0].shown, 1);
  strip.update({ ...run, done: 3 }); assert.equal(made.length, 1); assert.match(made[0].sent.at(-1).count, /第 4/);
});
test('小条跟着 WeLink 到它那块屏幕；跨缩放尺寸不符会再纠一次；本人拖走了就不再替他挪', () => {
  const { strip, made, ready } = rig(), at = { x: 3840, y: 0, width: 1000, height: 800 }; strip.update(run); ready();
  // 模拟 Windows 跨不同 DPI 屏幕第一次 setBounds 导致宽度被缩放走样：小条应立刻复核并再设一次
  let calls = 0; const origSet = made[0].setBounds.bind(made[0]);
  made[0].setBounds = b => { calls += 1; origSet(calls === 1 ? { ...b, width: b.width + 80 } : b); };
  strip.update({ ...run, at }); assert.equal(made.length, 1); assert.equal(calls, 2); assert.deepEqual(made[0].did, ['at 5820,1020', 'at 5740,1020']);
  strip.update({ ...run, at, done: 3 }); assert.equal(made[0].did.length, 2);
  made[0].emit('will-move'); strip.update({ ...run, at: { ...at, x: 1920 } }); assert.equal(made[0].did.length, 2);
  strip.update(null); strip.update({ ...run, at, startedAt: 9 }); const { o } = made[1]; assert.equal(o.x + o.width, 5740); // 下一趟直接出现在那块屏上
});
test('这一位做到第几步看得出来；暂停后点继续过渡不写核对未读；关掉旧整批结果后跑单独看不会重新冒出旧结果', () => {
  const v = exportView(run); assert.deepEqual([v.stages, v.stage], [['打开聊天', '选日期', '保存', '补进统计'], 1]);
  assert.deepEqual(['link', 'quiet', 'date', 'file', 'done'].map(step => exportView({ ...run, step }).stage), [0, 0, 1, 2, 3]); assert.equal(exportView({ ...run, step: 'quiet' }).now, '正在打开聊天');
  assert.equal(exportView({ ...run, state: 'paused', closing: true, why: '已暂停' }).now, '正在停手，马上就好'); assert.equal(exportView({ ...run, state: 'paused', why: '已暂停' }).stages, undefined);
  assert.equal(exportView({ ...run, state: 'waiting', step: '', why: '' }).now, '正在准备');
  assert.equal(exportView({ ...run, visible: false, state: 'waiting', step: '', why: '' }).now, '正在核对有没有未读');
  const one = exportView({ visible: true, single: true, state: 'running', current: '示例同事', step: 'date', done: 0, failed: 0, total: 1 }); assert.deepEqual([one.live, one.single, one.stage, one.count], [true, true, 1, '约半分钟']);
  // B2 回归：关掉旧整批结果(key=5) -> 单独看(key=20)停掉 -> 再来一次单独看(key=21)结束回落到旧整批结果(key=5)，旧结果不能重新冒出
  const r = rig(); r.strip.update({ ...run, startedAt: 5 }); r.ready(); r.strip.update({ ...run, startedAt: 5, state: 'done', done: 3 }); r.press('close');
  r.strip.update({ ...run, single: true, startedAt: 20, total: 1, done: 0 }); r.ready(); r.press('stop');
  r.strip.update({ ...run, startedAt: 5, state: 'done', done: 3 }); assert.equal(r.made.length, 2);
});
test('小条按钮：暂停、继续照转；停止后收起、同一次不再冒出来；别的窗口发来的不认', () => {
  const { strip, made, acts, press, ipcMain, ready } = rig(); strip.update(run); ready();
  ipcMain.emit('annual-export-strip:act', { sender: {} }, 'stop'); press('format-disk'); assert.deepEqual(acts, []);
  press('pause'); assert.deepEqual(made[0].did, []); press('resume'); assert.deepEqual(acts, ['pause', 'resume']); assert.deepEqual(made[0].did, ['focusable true', 'focus']); made[0].emit('blur'); made[0].emit('blur'); assert.deepEqual(made[0].did, ['focusable true', 'focus', 'focusable false']); // 继续时把前台从 WeLink 接过来，不然马上又当成在用 WeLink assert.equal(made[0].dead, false);
  press('stop'); assert.ok(made[0].dead); strip.update({ ...run, state: 'stopped', why: '已停止，已导出的保留' }); assert.equal(made.length, 1);
  strip.update({ ...run, startedAt: 9 }); assert.equal(made.length, 2);
});
test('做完留着报结果，点「看结果」才收；本人在页面上点停止、撤销、关 Hub 就直接收起；主窗口关了小条跟着关', () => {
  const a = rig(); a.strip.update(run); a.ready(); a.strip.update({ ...run, state: 'done', done: 31 }); assert.equal(a.made[0].sent.at(-1).live, false); a.press('see'); assert.deepEqual(a.acts, ['see']); assert.ok(a.made[0].dead);
  for (const why of ['已停止，已导出的保留', '已撤销', 'Hub 已关闭']) { const b = rig(); b.strip.update(run); b.ready(); b.strip.update({ ...run, state: 'stopped', why }); assert.ok(b.made[0].dead, why); }
  const c = rig(); c.strip.update(run); c.main.emit('closed'); assert.ok(c.made[0].dead); assert.deepEqual(c.acts, ['stop']); c.strip.update({ ...run, done: 5 }); assert.equal(c.made.length, 1);
  const d = rig(); d.strip.update({ ...run, state: 'done' }); assert.equal(d.made.length, 0);
  const e = rig(true); e.strip.update(run); e.ready(); assert.equal(e.made[0].shown, 0); assert.equal(e.made[0].sent.length, 1);
});

test('小条的最后一句：本来就有全年的不算没导成；可能有未读的写成等你点头', () => {
  const end = missed => exportView({ ...run, state: 'done', done: 3, failed: missed.length, missed }).tip, whole = { name: '甲', why: '已经有全年记录了', unsure: false }, ask = { name: '乙', why: '最后一条是对方发的', unsure: true }, bad = { name: '丙', why: '没导出成功', unsure: false };
  assert.equal(end([whole]), ''); assert.equal(end([whole, ask]), '1 位可能有未读等你点头'); assert.equal(end([bad, ask, whole]), '1 位没导成，1 位可能有未读等你点头');
});
test('进度条拒绝跨阶段操作，单独导出只能停止，完成后能打开报告', () => {
  const r = rig();
  r.strip.update({ ...run, single: true }); r.ready();
  for (const cmd of ['pause', 'resume', 'report', 'close']) r.press(cmd);
  assert.deepEqual(r.acts, []);
  r.strip.update({ ...run, state: 'done', added: 32, missed: [{ name: '云朵', why: '没有找到聊天' }] });
  for (const cmd of ['stop', 'resume', 'pause']) r.press(cmd);
  assert.deepEqual(r.acts, []);
  r.press('report'); assert.deepEqual(r.acts, ['report']);
  assert.ok(r.made[0].dead);
});
