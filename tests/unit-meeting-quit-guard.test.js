'use strict';
// 会议录制中退出（Issue #148）：问一句 → 停录并保存 → 退出；取消不退出；保存超时、保存出错都有人话和「仍然退出」。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMeetingQuitGuard, SAVE_LIMIT_MS } = require('../renderer/meeting-quit-guard');

function fakeDocument() {
  const make = tag => {
    const el = { tag, className: '', textContent: '', dataset: {}, children: [], listeners: {}, attrs: {}, removed: false,
      append(...c) { this.children.push(...c); }, appendChild(c) { this.children.push(c); }, replaceChildren(...c) { this.children = c; },
      setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      showModal() { this.open = true; }, close() { this.open = false; }, remove() { this.removed = true; },
      closest() { return this.dataset.quitAct ? this : null; } };
    return el;
  };
  const doc = { body: make('body'), createElement: make };
  doc.dialog = () => doc.body.children.find(d => d.tag === 'dialog' && !d.removed);
  doc.texts = () => { const d = doc.dialog(); return d ? d.children.slice(0, 2).map(x => x.textContent).join(' | ') : ''; };
  doc.buttons = () => (doc.dialog()?.children[2].children || []).map(b => b.dataset.quitAct);
  doc.click = act => { const d = doc.dialog(), b = d.children[2].children.find(x => x.dataset.quitAct === act); assert.ok(b, 'button ' + act + ' exists'); for (const fn of d.listeners.click) fn({ target: b }); };
  return doc;
}
const until = async (cond, ms = 2000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 5)); } };

test('不在录会议：不弹任何东西，交回主进程的原流程', async () => {
  let asked = 0; const g = createMeetingQuitGuard({ document: fakeDocument(), confirm: async () => { asked++; return true; }, isActive: () => false, stopAndSave: async () => {}, quit: async () => {} });
  assert.equal(await g.handle(), 'idle'); assert.equal(asked, 0);
});

test('点「取消」：不停录、不退出', async () => {
  let stops = 0, quits = 0;
  const g = createMeetingQuitGuard({ document: fakeDocument(), confirm: async () => false, isActive: () => true, stopAndSave: async () => { stops++; }, quit: async () => { quits++; } });
  assert.equal(await g.handle(), 'cancelled'); assert.equal(stops, 0); assert.equal(quits, 0); assert.equal(g.forced(), false);
});

test('「停止并保存后退出」：先显示在做哪一步，存完自动退出；重复点退出只走一遍', async () => {
  const doc = fakeDocument(); let release, quits = 0, confirms = 0;
  const g = createMeetingQuitGuard({ document: doc, confirm: async () => { confirms++; return true; }, isActive: () => true, tickMs: 5,
    stopAndSave: step => { step('正在保存已录内容'); return new Promise(r => { release = r; }); }, quit: async () => { quits++; } });
  const p = g.handle(); assert.equal(g.handle(), p);
  await until(() => /正在保存已录内容（已用 \d+ 秒）/.test(doc.texts()));
  release(); await until(() => quits === 1); assert.equal(confirms, 1);
  assert.match(doc.texts(), /已保存，正在退出/); assert.deepEqual(doc.buttons(), []); assert.equal(g.forced(), false);
  // 主进程收尾失败（hub:quit-failed）：弹窗落到「退出没能完成」+「关闭」
  g.failed('退出被取消：有会话没能安全收尾'); await until(() => doc.buttons().join() === 'cancel,retry');
  assert.match(doc.texts(), /退出没能完成.*有会话没能安全收尾.*会议内容已经存好/); doc.click('cancel');
  assert.equal(await p, 'quit-failed'); assert.equal(doc.dialog(), undefined);
});

test('保存超过上限：说清楚卡住了，给「继续等」「仍然退出」；选仍然退出就不再拦', async () => {
  const doc = fakeDocument(); let quits = 0;
  const g = createMeetingQuitGuard({ document: doc, confirm: async () => true, isActive: () => true, saveLimitMs: 30, tickMs: 5, stopAndSave: () => new Promise(() => {}), quit: async () => { quits++; } });
  const p = g.handle();
  await until(() => doc.buttons().includes('force'));
  assert.match(doc.texts(), /保存比平时慢很多/); assert.deepEqual(doc.buttons(), ['wait', 'force']);
  doc.click('wait'); await until(() => doc.buttons().join() === 'force'); assert.match(doc.texts(), /存完会自动退出/);
  doc.click('force'); await until(() => quits === 1); assert.equal(g.forced(), true);
  g.failed(''); await until(() => doc.buttons().join() === 'cancel,retry');
  assert.equal(g.forced(), false, '退出没成：恢复对还在录的会议的保护'); assert.match(doc.texts(), /会议还没存完的部分仍在/);
  doc.click('cancel'); assert.equal(await p, 'quit-failed');
});

test('超时后继续等，最后存完了：自动退出', async () => {
  const doc = fakeDocument(); let release, quits = 0;
  const g = createMeetingQuitGuard({ document: doc, confirm: async () => true, isActive: () => true, saveLimitMs: 20, quitWaitMs: 40, tickMs: 5, stopAndSave: () => new Promise(r => { release = r; }), quit: async () => { quits++; } });
  const p = g.handle(); await until(() => doc.buttons().includes('wait')); doc.click('wait'); release();
  await until(() => quits === 1); assert.equal(g.forced(), false);
  // 发出退出后 quitWaitMs 内进程没退：同样落到「退出没能完成」
  await until(() => doc.buttons().join() === 'cancel,retry'); assert.match(doc.texts(), /Hub 还没退出/); doc.click('cancel'); assert.equal(await p, 'quit-failed');
});

test('保存出错：给原因和「先不退出 / 重试 / 仍然退出」；重试成功后退出', async () => {
  const doc = fakeDocument(); let calls = 0, quits = 0;
  const g = createMeetingQuitGuard({ document: doc, confirm: async () => true, isActive: () => true, tickMs: 5,
    stopAndSave: async () => { if (++calls === 1) throw new Error('材料保存失败：磁盘已满'); }, quit: async () => { quits++; } });
  const p = g.handle(); await until(() => doc.buttons().includes('retry'));
  assert.match(doc.texts(), /录制没能存完.*磁盘已满/); assert.deepEqual(doc.buttons(), ['cancel', 'retry', 'force']);
  doc.click('retry'); await until(() => quits === 1); assert.equal(calls, 2);
  g.failed('x'); await until(() => doc.buttons().join() === 'cancel,retry'); doc.click('cancel'); assert.equal(await p, 'quit-failed');
});

test('保存出错后选「先不退出」：关掉对话框，Hub 不退出', async () => {
  const doc = fakeDocument(); let quits = 0;
  const g = createMeetingQuitGuard({ document: doc, confirm: async () => true, isActive: () => true, tickMs: 5, stopAndSave: async () => { throw new Error('x'); }, quit: async () => { quits++; } });
  const p = g.handle(); await until(() => doc.buttons().includes('cancel')); doc.click('cancel');
  assert.equal(await p, 'cancelled'); assert.equal(quits, 0); assert.equal(doc.dialog(), undefined);
});

test('保存上限 60 秒（每步最多 10 秒 × 5 步 + 余量）', () => { assert.equal(SAVE_LIMIT_MS, 60000); });

test('退出请求本身报错（如不是主窗口）：落到「退出没能完成」，不卡在「正在退出」', async () => {
  const doc = fakeDocument();
  const g = createMeetingQuitGuard({ document: doc, confirm: async () => true, isActive: () => true, tickMs: 5, stopAndSave: async () => {}, quit: async () => { throw new Error('只接受主窗口的退出请求'); } });
  const p = g.handle(); await until(() => doc.buttons().join() === 'cancel,retry');
  assert.match(doc.texts(), /退出没能完成.*只接受主窗口/); doc.click('cancel'); assert.equal(await p, 'quit-failed');
});

test('还没发出退出时收到 quit-failed（会议自己拦下那一次）：不影响确认框', async () => {
  let asked = 0; const g = createMeetingQuitGuard({ document: fakeDocument(), confirm: async info => { asked++; assert.equal(info.updateRestart, true); return false; }, isActive: () => true, stopAndSave: async () => {}, quit: async () => {} });
  g.failed('x'); assert.equal(await g.handle({ updateRestart: true }), 'cancelled'); assert.equal(asked, 1);
});

test('退出没能完成后点「再试一次退出」：再发一次退出，成功就不再停在弹窗', async () => {
  const doc = fakeDocument(); let quits = 0;
  const g = createMeetingQuitGuard({ document: doc, confirm: async () => true, isActive: () => true, tickMs: 5, stopAndSave: async () => {}, quit: async () => { quits++; } });
  const p = g.handle(); await until(() => quits === 1);
  g.failed('退出被取消：窗口还有未保存的内容'); await until(() => doc.buttons().join() === 'cancel,retry');
  assert.equal(g.forced(), false);
  doc.click('retry'); await until(() => quits === 2); assert.match(doc.texts(), /已保存，正在退出/); assert.deepEqual(doc.buttons(), []);
  g.failed('x'); await until(() => doc.buttons().join() === 'cancel,retry'); doc.click('cancel'); assert.equal(await p, 'quit-failed');
});

test('主进程拒绝退出请求（{ ok:false }）：立即落到「退出没能完成」，写明原因', async () => {
  const doc = fakeDocument();
  const g = createMeetingQuitGuard({ document: doc, confirm: async () => true, isActive: () => true, tickMs: 5, stopAndSave: async () => {}, quit: async () => ({ ok: false, error: '这次退出没有被会议拦下，请再点一次退出' }) });
  const p = g.handle(); await until(() => doc.buttons().join() === 'cancel,retry');
  assert.match(doc.texts(), /退出没能完成.*没有被会议拦下/); doc.click('cancel'); assert.equal(await p, 'quit-failed');
});

test('放行已失效（final 拒绝）：只给「关闭」，不给点了必被拒的「再试一次退出」', async () => {
  const doc = fakeDocument(); let quits = 0;
  const g = createMeetingQuitGuard({ document: doc, confirm: async () => true, isActive: () => true, tickMs: 5, stopAndSave: async () => {},
    quit: async () => { quits++; return { ok: false, final: true, error: '这次退出的放行已失效（没有被会议拦下或已超过 10 分钟），请从托盘或窗口再点一次退出' }; } });
  const p = g.handle(); await until(() => doc.buttons().join() === 'cancel');
  assert.match(doc.texts(), /退出没能完成.*从托盘或窗口再点一次退出/); assert.equal(g.forced(), false);
  doc.click('cancel'); assert.equal(await p, 'quit-failed'); assert.equal(quits, 1);
});

test('确认框点「取消」、存出错后选「先不退出」：都通知主进程撤销放行', async () => {
  let cancels = 0;
  const g1 = createMeetingQuitGuard({ document: fakeDocument(), confirm: async () => false, isActive: () => true, stopAndSave: async () => {}, quit: async () => {}, cancelled: () => { cancels++; } });
  assert.equal(await g1.handle(), 'cancelled'); assert.equal(cancels, 1);
  const doc = fakeDocument();
  const g2 = createMeetingQuitGuard({ document: doc, confirm: async () => true, isActive: () => true, tickMs: 5, stopAndSave: async () => { throw new Error('x'); }, quit: async () => {}, cancelled: () => { cancels++; } });
  const p = g2.handle(); await until(() => doc.buttons().includes('cancel')); doc.click('cancel');
  assert.equal(await p, 'cancelled'); assert.equal(cancels, 2);
});
