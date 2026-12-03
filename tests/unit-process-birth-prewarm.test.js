'use strict';
// 进程出生时间查询的冷启动（2026-12-03）：常驻 PowerShell 空闲 10 分钟会退出，之后第一次占用核对在忙机器上超过 4 秒，
// 会报「身份暂时核对不了」、会话打不开。修法：冷的那一次放宽到 15 秒；打开、唤醒、接管前先异步预热（不卡主进程），
// 预热期间发事件给界面显示「正在核对会话占用…」。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const helper = require('../core/process-birth-helper');
const win = { skip: process.platform !== 'win32' && '只有 Windows 走常驻 PowerShell' };

test('冷启动的 15 秒只在异步预热里等；主线程同步等待上限不超过 5 秒', () => {
  assert.equal(helper.COLD_WAIT_MS, 15000);
  assert.equal(helper.DEFAULT_WAIT_MS, 4000);
  assert.ok(helper.MAX_SYNC_WAIT_MS <= 5000);
});

// 复审 r2 P1-2：冷的时候同步查询不在主线程上等冷启动，立即回「不可用」让调用方走旧的 5 秒路径，同时在后台热起来。
test('冷的时候同步查询立即回不可用、后台顺手热起来；热了之后同步查询能查到', win, async t => {
  t.after(() => helper.stop());
  helper.stop();
  assert.equal(helper.isWarm(), false);
  const s = Date.now();
  const r = helper.birthSync(process.ppid, { waitMs: 30000 });
  assert.deepEqual(r, { ok: false, reason: 'unavailable' });
  assert.ok(Date.now() - s < 1000, '冷时不同步等：' + (Date.now() - s) + 'ms');
  assert.equal(await helper.warmAsync({ timeoutMs: 30000 }), true, '后台预热已在路上，等它完成');
  const hot = helper.birthSync(process.ppid);
  assert.equal(hot.ok, true, JSON.stringify(hot));
  assert.ok(Number.isFinite(hot.birth) && hot.birth > 0);
});

test('异步预热：先发 warming 再发 warm；同时多处调用共用一次；热着时立即返回、不再发事件', win, async t => {
  t.after(() => helper.stop());
  helper.stop();
  const seen = [];
  const onWarming = () => seen.push('warming'), onWarm = e => seen.push('warm:' + e.ok);
  helper.events.on('warming', onWarming); helper.events.on('warm', onWarm);
  t.after(() => { helper.events.off('warming', onWarming); helper.events.off('warm', onWarm); });
  const a = helper.warmAsync(), b = helper.warmAsync();
  assert.equal(a, b, '同时预热共用一个等待');
  assert.equal(await a, true);
  assert.deepEqual(seen, ['warming', 'warm:true']);
  assert.equal(helper.isWarm(), true);
  const s = Date.now();
  assert.equal(await helper.warmAsync(), true);
  assert.ok(Date.now() - s < 50, '热着时立即返回');
  assert.deepEqual(seen, ['warming', 'warm:true'], '热着时不再发事件');
  // 热了之后同步查询是毫秒级
  const q = Date.now(); assert.equal(helper.birthSync(process.ppid).ok, true); assert.ok(Date.now() - q < 2000);
});

test('预热期间主进程不卡：事件循环照常跑', win, async t => {
  t.after(() => helper.stop());
  helper.stop();
  let maxGap = 0, last = Date.now();
  const timer = setInterval(() => { const n = Date.now(); maxGap = Math.max(maxGap, n - last); last = n; }, 10);
  await helper.warmAsync();
  clearInterval(timer);
  assert.ok(maxGap < 1000, `预热时主线程被卡了 ${maxGap} ms`);
});

test('打开、唤醒会话的入口在占用登记前先预热', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'resume-session-handlers.js'), 'utf8');
  const warmAt = src.indexOf('birthHelper.warmAsync()');
  assert.ok(warmAt > 0, '恢复入口调用了 warmAsync');
  assert.match(src.slice(src.lastIndexOf('\n', warmAt), warmAt), /needsBirthCheck\?\.\(reservedId\) && !birthHelper\.isWarm\(\)/, '只在有活着的占用行且还冷时才等');
  assert.ok(warmAt < src.indexOf('sessionManager.reserveSessionOpen?.(reservedId)'), '预热在占用登记之前');
});

// 复审 r2 P1-2：打开 / 唤醒只在「登记表里有活着的别处占用行」时才需要查进程启动时间（才值得先异步预热）。
test('占用登记表：没有行、本 Hub 自己的纯预约、进程已不在时都不用查启动时间', () => {
  const { SessionOpenOwnership } = require('../core/session-open-ownership');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'birth-check-'));
  let aliveSet = new Set();
  const mine = new SessionOpenOwnership({ directory: dir, pid: 111, isAlive: pid => aliveSet.has(pid) });
  const other = new SessionOpenOwnership({ directory: dir, pid: 222, isAlive: pid => aliveSet.has(pid) });
  try {
    assert.equal(mine.needsBirthCheck('s1'), false, '没有行');
    const lease = mine.claim('s1');
    aliveSet = new Set([111]);
    assert.equal(mine.needsBirthCheck('s1'), false, '本 Hub 自己的纯预约');
    mine.bindPid(lease, 333); aliveSet = new Set([111, 333]);
    assert.equal(mine.needsBirthCheck('s1'), true, '绑了服务进程：要核对它是不是原来那个');
    other.claim('s2'); aliveSet = new Set([222]);
    assert.equal(mine.needsBirthCheck('s2'), true, '别的 Hub 占着且活着');
    aliveSet = new Set();
    assert.equal(mine.needsBirthCheck('s2'), false, '占用进程已不在');
  } finally { try { mine.db.close(); other.db.close(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
});
