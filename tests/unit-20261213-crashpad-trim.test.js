'use strict';
// C28b（2026-12-13）：Hub 启动时清理 <userData>/Crashpad/reports，只留最近 3 个 dmp、且总量 ≤100 MB。
// 起因：Electron 41.2.0 退出时偶发 0x80000003（上游关闭时序竞态，见 C28），每次留一个约 35 MB 的 dmp，不上传、只累积。
// 只删 reports/<id>.dmp 和配套的 attachments/<id>/，不碰 Crashpad 的 metadata、settings.dat 等数据库与设置文件。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MB = 1024 * 1024;
function crashpad(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crashpad-trim-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const d of ['reports', 'attachments']) fs.mkdirSync(path.join(dir, d));
  fs.writeFileSync(path.join(dir, 'metadata'), 'db');
  fs.writeFileSync(path.join(dir, 'settings.dat'), 'settings');
  return dir;
}
// 写一个 dmp（按 ageMin 分钟前设修改时间），带配套 attachments/<id>/
function dump(dir, id, sizeMB, ageMin, { attach = true } = {}) {
  const f = path.join(dir, 'reports', id + '.dmp');
  fs.writeFileSync(f, Buffer.alloc(Math.round(sizeMB * MB)));
  const t = new Date(Date.now() - ageMin * 60000);
  fs.utimesSync(f, t, t);
  if (attach) { fs.mkdirSync(path.join(dir, 'attachments', id)); fs.writeFileSync(path.join(dir, 'attachments', id, 'a.txt'), 'x'); }
  return f;
}
const ids = n => Array.from({ length: n }, (_, i) => `0000000${i}-aaaa-bbbb-cccc-dddddddddddd`);
const left = dir => fs.readdirSync(path.join(dir, 'reports')).sort();

test('只留最近 3 个 dmp：更早的 dmp 与它的 attachments 一起删，metadata / settings.dat 不动', async t => {
  const { trimCrashpadReports } = require('../core/crashpad-trim');
  const dir = crashpad(t);
  const id = ids(5);
  id.forEach((x, i) => dump(dir, x, 1, 50 - i * 10)); // id[4] 最新
  const r = await trimCrashpadReports(dir);
  assert.deepEqual(left(dir), [id[2], id[3], id[4]].map(x => x + '.dmp').sort());
  assert.deepEqual(fs.readdirSync(path.join(dir, 'attachments')).sort(), [id[2], id[3], id[4]].sort());
  assert.equal(fs.readFileSync(path.join(dir, 'metadata'), 'utf8'), 'db');
  assert.equal(fs.readFileSync(path.join(dir, 'settings.dat'), 'utf8'), 'settings');
  assert.equal(r.removed.length, 2);
});

test('总量不超过 100 MB：最近 3 个加起来超了，从旧的往前删', async t => {
  const { trimCrashpadReports } = require('../core/crashpad-trim');
  const dir = crashpad(t);
  const id = ids(3);
  dump(dir, id[0], 40, 30); dump(dir, id[1], 40, 20); dump(dir, id[2], 40, 10); // 共 120 MB
  await trimCrashpadReports(dir);
  assert.deepEqual(left(dir), [id[1], id[2]].map(x => x + '.dmp').sort(), '留最新两个（80 MB）');
});

test('不认识的文件一律不动：非 .dmp、子目录、名字不像报告号的 dmp；没有 Crashpad 目录也不报错', async t => {
  const { trimCrashpadReports } = require('../core/crashpad-trim');
  const dir = crashpad(t);
  const id = ids(4);
  id.forEach((x, i) => dump(dir, x, 1, 40 - i * 10, { attach: false }));
  fs.writeFileSync(path.join(dir, 'reports', 'note.txt'), 'keep');
  fs.mkdirSync(path.join(dir, 'reports', 'sub'));
  fs.writeFileSync(path.join(dir, 'reports', '..evil.dmp'), 'keep');
  fs.mkdirSync(path.join(dir, 'attachments', 'unrelated'));
  await trimCrashpadReports(dir);
  const names = left(dir);
  assert.ok(names.includes('note.txt') && names.includes('sub') && names.includes('..evil.dmp'));
  assert.equal(names.filter(n => /^0000000\d/.test(n)).length, 3);
  assert.ok(fs.existsSync(path.join(dir, 'attachments', 'unrelated')));
  assert.deepEqual(await trimCrashpadReports(path.join(dir, 'missing')), { kept: [], removed: [], bytesFreed: 0 });
});

test('启动时接上：main.js 在 crashReporter.start 之后调用清理（失败只记一行，不影响启动；退出时取消定时器）', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = main.indexOf('crashReporter.start(');
  // 断言文字分段拼接：公开版导出的引用检查会把整段 require 写法当成本文件的相对模块（审查 P0-1）
  const call = main.indexOf('crashpad-trim' + "').trimCrashpadReports(");
  assert.ok(start > 0 && call > start, 'crashpad-trim 在 crashReporter.start 之后接上');
  const block = main.slice(start, call + 400);
  assert.match(block, /try \{/, '加载与调用包在 try 里（审查 P2-1）');
  assert.match(main.slice(start, start + 1500), /will-quit', \(\) => clearTimeout\(crashTrim\)/, '退出时取消定时器（审查 P2-1）');
});

// ---- 审查 r1（agy 2026-12-13）补的边界 ----
const junction = (target, link) => fs.symlinkSync(target, link, 'junction');

test('P1-1：reports / attachments 是目录联接时一律不删联接另一头的文件', async t => {
  const { trimCrashpadReports } = require('../core/crashpad-trim');
  for (const which of ['reports', 'attachments']) {
    const dir = crashpad(t);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'crashpad-outside-'));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const id = ids(5);
    if (which === 'reports') {
      fs.rmSync(path.join(dir, 'reports'), { recursive: true });
      id.forEach((x, i) => { const f = path.join(outside, x + '.dmp'); fs.writeFileSync(f, 'x'); const tm = new Date(Date.now() - (50 - i * 10) * 60000); fs.utimesSync(f, tm, tm); });
      junction(outside, path.join(dir, 'reports'));
      await trimCrashpadReports(dir);
      assert.equal(fs.readdirSync(outside).length, 5, 'reports 是联接：外面的 5 个文件一个不删');
    } else {
      id.forEach((x, i) => dump(dir, x, 1, 50 - i * 10, { attach: false }));
      fs.rmSync(path.join(dir, 'attachments'), { recursive: true });
      id.forEach(x => { fs.mkdirSync(path.join(outside, x)); fs.writeFileSync(path.join(outside, x, 'keep.txt'), 'k'); });
      junction(outside, path.join(dir, 'attachments'));
      await trimCrashpadReports(dir);
      assert.equal(left(dir).length, 3, 'dmp 照常清到 3 个');
      assert.equal(fs.readdirSync(outside).length, 5, 'attachments 是联接：外面的目录一个不删');
    }
  }
});

test('P1-1：attachments/<报告号> 本身是联接时不递归删进去；crashpadDir 为空、相对路径或本身是联接时什么都不做', async t => {
  const { trimCrashpadReports } = require('../core/crashpad-trim');
  const dir = crashpad(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'crashpad-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'k');
  const id = ids(4);
  id.forEach((x, i) => dump(dir, x, 1, 40 - i * 10, { attach: i !== 0 }));
  junction(outside, path.join(dir, 'attachments', id[0]));
  await trimCrashpadReports(dir);
  assert.ok(fs.existsSync(path.join(outside, 'keep.txt')), '联接另一头的文件还在');
  const empty = { kept: [], removed: [], bytesFreed: 0 };
  assert.deepEqual(await trimCrashpadReports(''), empty);
  assert.deepEqual(await trimCrashpadReports('relative/Crashpad'), empty);
  assert.deepEqual(await trimCrashpadReports(undefined), empty);
  const viaLink = path.join(os.tmpdir(), 'crashpad-link-' + process.pid);
  junction(dir, viaLink); t.after(() => fs.rmSync(viaLink, { force: true, recursive: false }));
  assert.deepEqual(await trimCrashpadReports(viaLink), empty, 'Crashpad 目录本身是联接：不动');
});

test('P1-2：超出 100 MB 后不「删新留旧」；最新一个即使单个超过 100 MB 也保留（刚发生的崩溃现场）', async t => {
  const { trimCrashpadReports } = require('../core/crashpad-trim');
  let dir = crashpad(t), id = ids(4);
  [40, 40, 40, 15].forEach((mb, i) => dump(dir, id[i], mb, 10 + i * 10)); // id[0] 最新
  await trimCrashpadReports(dir);
  assert.deepEqual(left(dir), [id[0], id[1]].map(x => x + '.dmp').sort(), '第 3 新超额被删后，更旧的 15 MB 也删');
  dir = crashpad(t); id = ids(3);
  [120, 40, 40].forEach((mb, i) => dump(dir, id[i], mb, 10 + i * 10));
  await trimCrashpadReports(dir);
  assert.deepEqual(left(dir), [id[0] + '.dmp'], '最新的 120 MB 保留，旧的删掉');
});

test('P2-3：.dmp 正被 Crashpad 写着（EBUSY）时跳过它和它的 attachments，继续清后面的；已被别处删掉（ENOENT）不计数', async t => {
  const { trimCrashpadReports } = require('../core/crashpad-trim');
  const dir = crashpad(t);
  const id = ids(6);
  id.forEach((x, i) => dump(dir, x, 1, 60 - i * 10)); // id[5] 最新；id[0..2] 该删
  const busy = path.join(dir, 'reports', id[2] + '.dmp'), gone = path.join(dir, 'reports', id[1] + '.dmp');
  const fsp = { ...fs.promises,
    unlink: async p => { if (p === busy) throw Object.assign(Error('busy'), { code: 'EBUSY' }); if (p === gone) throw Object.assign(Error('gone'), { code: 'ENOENT' }); return fs.promises.unlink(p); } };
  const r = await trimCrashpadReports(dir, { fsp });
  assert.ok(fs.existsSync(busy) && fs.existsSync(path.join(dir, 'attachments', id[2])), 'EBUSY 的 dmp 与附件都留着');
  assert.ok(!fs.existsSync(path.join(dir, 'reports', id[0] + '.dmp')), '后面的照常删');
  assert.deepEqual(r.removed, [id[0] + '.dmp'], 'ENOENT 与 EBUSY 都不计入删除');
});
