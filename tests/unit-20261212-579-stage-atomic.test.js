'use strict';
// #579（2026-12-12，C20 之上补）：已暂存一版、再换成更新的版本时，任一步失败都不能碰原来那一版，也不留半解包的新目录。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { stageIncremental, stagingPaths } = require('../core/app-update/apply.js');
const { packPayload } = require('../core/app-update/payload.js');

function snapshot(dir) {
  const out = {};
  const walk = d => { for (const n of fs.readdirSync(d)) { const f = path.join(d, n); if (fs.statSync(f).isDirectory()) walk(f); else out[path.relative(dir, f)] = fs.readFileSync(f).toString('base64'); } };
  walk(dir);
  return out;
}

function staged() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-579-atomic-'));
  const res = path.join(root, 'res'); fs.mkdirSync(res); fs.writeFileSync(path.join(res, 'app.asar'), 'v1');
  const gz1 = path.join(root, 'p1.gz'); packPayload(res, gz1);
  const dataDir = path.join(root, 'data');
  const r1 = stageIncremental({ dataDir, payloadFile: gz1, resourcesDir: res, version: '1.0.1', from: '1.0.0', exe: 'C:\\x\\Hub.exe' });
  fs.writeFileSync(path.join(res, 'app.asar'), 'v2-longer-content');
  const gz2 = path.join(root, 'p2.gz'); packPayload(res, gz2);
  fs.writeFileSync(path.join(res, 'app.asar'), 'v1');
  const p = stagingPaths(dataDir);
  const before = { plan: fs.readFileSync(p.plan), helper: fs.readFileSync(p.helper), progressUi: fs.readFileSync(p.progressUi), keep: snapshot(r1.plan.newDir) };
  return { root, res, dataDir, gz2, keepDir: r1.plan.newDir, p, before };
}

function assertUntouched(ctx) {
  const { p, before, keepDir } = ctx;
  assert.ok(fs.readFileSync(p.plan).equals(before.plan), 'plan.json 一字节不变');
  assert.ok(fs.readFileSync(p.helper).equals(before.helper), 'apply-update.ps1 不变');
  assert.ok(fs.readFileSync(p.progressUi).equals(before.progressUi), 'upgrade-progress.ps1 不变');
  assert.deepEqual(snapshot(keepDir), before.keep, '原暂存目录不变');
  const left = fs.readdirSync(p.root).filter(n => /^new/.test(n) && path.join(p.root, n) !== keepDir);
  assert.deepEqual(left, [], '这次的新目录已清掉');
  assert.deepEqual(fs.readdirSync(p.root).filter(n => n.endsWith('.tmp')), [], '不留临时文件');
}

test('写脚本失败（磁盘满）：新目录被清，原暂存版本和计划一字节不动', t => {
  const ctx = staged();
  t.after(() => fs.rmSync(ctx.root, { recursive: true, force: true }));
  const real = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (f, ...rest) => {
    if (/upgrade-progress\.ps1(\.tmp)?$/.test(String(f))) { const e = new Error('ENOSPC: no space left on device'); e.code = 'ENOSPC'; throw e; }
    return real.call(fs, f, ...rest);
  });
  assert.throws(() => stageIncremental({ dataDir: ctx.dataDir, payloadFile: ctx.gz2, resourcesDir: ctx.res, version: '1.0.2', from: '1.0.0', exe: 'C:\\x\\Hub.exe', keepDir: ctx.keepDir }), /ENOSPC/);
  assertUntouched(ctx);
});

test('写计划失败（改名一直被占用）：计划仍指向原暂存版本，新目录被清', t => {
  const ctx = staged();
  t.after(() => fs.rmSync(ctx.root, { recursive: true, force: true }));
  const real = fs.renameSync;
  t.mock.method(fs, 'renameSync', (a, b) => { if (String(a).endsWith('plan.json.tmp')) { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; } return real.call(fs, a, b); });
  assert.throws(() => stageIncremental({ dataDir: ctx.dataDir, payloadFile: ctx.gz2, resourcesDir: ctx.res, version: '1.0.2', from: '1.0.0', exe: 'C:\\x\\Hub.exe', keepDir: ctx.keepDir }), /EBUSY/);
  assertUntouched(ctx);
});

test('解包失败（包损坏）：半解包的新目录被清，原暂存版本一字节不动', t => {
  const ctx = staged();
  t.after(() => fs.rmSync(ctx.root, { recursive: true, force: true }));
  const buf = fs.readFileSync(ctx.gz2);
  fs.writeFileSync(ctx.gz2, buf.subarray(0, Math.floor(buf.length / 2)));
  assert.throws(() => stageIncremental({ dataDir: ctx.dataDir, payloadFile: ctx.gz2, resourcesDir: ctx.res, version: '1.0.2', from: '1.0.0', exe: 'C:\\x\\Hub.exe', keepDir: ctx.keepDir }));
  assertUntouched(ctx);
});

test('都成功时：计划换成新版本，指向新目录', t => {
  const ctx = staged();
  t.after(() => fs.rmSync(ctx.root, { recursive: true, force: true }));
  const r = stageIncremental({ dataDir: ctx.dataDir, payloadFile: ctx.gz2, resourcesDir: ctx.res, version: '1.0.2', from: '1.0.0', exe: 'C:\\x\\Hub.exe', keepDir: ctx.keepDir });
  const plan = JSON.parse(fs.readFileSync(ctx.p.plan, 'utf8'));
  assert.equal(plan.version, '1.0.2');
  assert.equal(plan.newDir, r.plan.newDir);
  assert.notEqual(r.plan.newDir, ctx.keepDir);
  assert.equal(fs.readFileSync(path.join(r.plan.newDir, 'app.asar'), 'utf8'), 'v2-longer-content');
  assert.deepEqual(fs.readdirSync(ctx.p.root).filter(n => n.endsWith('.tmp')), []);
});

test('合 C20 复审 P2-1：新目录本身被占用（EPERM）且同一毫秒：备用目录换个名字，不回到被占的那个', () => {
  const { freshStageDir } = require('../core/app-update/apply.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-579-locked-'));
  try {
    const base = path.join(root, 'new-1000');
    const rm = (d, opts) => { if (path.resolve(d) === path.resolve(base)) { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; } return fs.rmSync(d, opts); };
    const dir = freshStageDir(root, base, { rm, now: () => 1000 });
    assert.notEqual(path.resolve(dir), path.resolve(base));
    assert.ok(fs.existsSync(dir));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
