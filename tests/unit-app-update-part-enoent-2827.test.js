'use strict';
// #2827（2026-12-20）：一键更新下载完成后改名报原始英文 ENOENT: rename '<路径>.part' -> '<路径>'。
// 根因 1：downloadOne 写死单一 dest + '.part'，前次中止/并发下载的 finally 会删掉在途下载的 .part；
// 根因 2：promote() 仅对 EPERM/EACCES/EBUSY 检查 alreadyComplete，遇 ENOENT 直接裸抛英文错误。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { downloadWithFallback, promote, alreadyComplete } = require('../core/app-update/downloader.js');

const body = Buffer.from('HUBH-UPDATE-PAYLOAD-'.repeat(400));
const expect = { file: 'AIHubHuawei-Setup-6.0.1.exe', bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') };
const sources = [{ id: 's1', name: '测试源', files: 'https://example.invalid/v{version}/' }];
const makeDir = t => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-2827-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const leftParts = dir => fs.readdirSync(dir).filter(f => f.endsWith('.part'));

test('#2827.1 前次已取消下载的延迟 finally 不得删掉新下载的 .part 文件', async t => {
  const dir = makeDir(t), dest = path.join(dir, expect.file);
  const ac1 = new AbortController();
  let releaseCancelCleanup;
  const cancelCleanupGate = new Promise(res => { releaseCancelCleanup = res; });
  let downloadBReadyToPromote;
  const bReady = new Promise(res => { downloadBReadyToPromote = res; });
  let releaseBEnd;
  const bEndGate = new Promise(res => { releaseBEnd = res; });
  t.after(() => { releaseCancelCleanup?.(); releaseBEnd?.(); });

  let seq = 0;
  const fetchImpl = async (_url, init = {}) => {
    const id = ++seq;
    if (id === 1) {
      let sent = false;
      const stream = new ReadableStream({
        pull(ctrl) {
          if (!sent) { sent = true; ctrl.enqueue(body.subarray(0, 1024)); return; }
          return new Promise((_res, rej) => {
            init.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
          });
        },
        async cancel() {
          // 模拟 A 取消后的异步收尾晚于 B 打开文件、早于 B 改名
          await cancelCleanupGate;
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-length': String(body.length) } });
    }
    let stage = 0;
    const stream = new ReadableStream({
      async pull(ctrl) {
        if (stage === 0) {
          stage = 1;
          ctrl.enqueue(body);
          downloadBReadyToPromote();
          await bEndGate;
          ctrl.close();
        }
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-length': String(body.length) } });
  };

  // 先启动 A，写了一半后取消（A 停在 finally 的 reader.cancel() 上）
  const pA = downloadWithFallback({ sources, version: '6.0.1', expect, dest, fetchImpl, signal: ac1.signal, openx: false });
  await new Promise(r => setTimeout(r, 30));
  ac1.abort();

  // 立即启动 B 下载同一个 dest，B 写完正文后让 A 的 finally 执行清理，再让 B 收尾改名
  const pB = downloadWithFallback({ sources, version: '6.0.1', expect, dest, fetchImpl, openx: false });
  await bReady;
  releaseCancelCleanup();
  await pA;
  releaseBEnd();
  const resB = await pB;

  assert.equal(resB.ok, true, `新下载不得因前次取消清理报 ENOENT，实际=${JSON.stringify(resB.attempts)}`);
  assert.equal(alreadyComplete(dest, expect), true);
  assert.deepEqual(leftParts(dir), [], '完成后不得残留任何 .part 文件');
});

test('#2827.2 两个并发下载指向同一目标文件均成功落盘且不留 .part', async t => {
  const dir = makeDir(t), dest = path.join(dir, expect.file);
  const fetchImpl = async () => new Response(new ReadableStream({
    async start(ctrl) {
      ctrl.enqueue(body.subarray(0, 2000));
      await new Promise(r => setTimeout(r, 25));
      ctrl.enqueue(body.subarray(2000));
      ctrl.close();
    },
  }), { status: 200, headers: { 'content-length': String(body.length) } });

  const [r1, r2] = await Promise.all([
    downloadWithFallback({ sources, version: '6.0.1', expect, dest, fetchImpl, openx: false }),
    downloadWithFallback({ sources, version: '6.0.1', expect, dest, fetchImpl, openx: false }),
  ]);
  assert.equal(r1.ok, true, JSON.stringify(r1.attempts));
  assert.equal(r2.ok, true, JSON.stringify(r2.attempts));
  assert.equal(alreadyComplete(dest, expect), true);
  assert.deepEqual(leftParts(dir), []);
});

test('#2827.3 promote 遇 ENOENT 但目标文件已完整且校验一致时视为成功', async t => {
  const dir = makeDir(t), dest = path.join(dir, expect.file), missingPart = dest + '.missing.part';
  fs.writeFileSync(dest, body);
  await promote(missingPart, dest, expect, { waitMs: 1 });
  assert.equal(alreadyComplete(dest, expect), true);
});

test('#2827.4 promote 遇 ENOENT 且目标文件不存在时给出中文人话原因，不裸抛英文 ENOENT', async t => {
  const dir = makeDir(t), dest = path.join(dir, expect.file), missingPart = dest + '.missing.part';
  await assert.rejects(
    promote(missingPart, dest, expect, { waitMs: 1 }),
    err => {
      assert.match(err.message, /安全软件|临时文件|消失/);
      assert.doesNotMatch(err.message, /ENOENT/);
      return true;
    },
  );
});

test('#2827.5 安全软件锁定临时文件致首次改名与删除均 EBUSY，解锁后重试成功且残包为 0（不误删在途并发包）', async t => {
  const dir = makeDir(t), dest = path.join(dir, expect.file);
  const fetchImpl = async () => new Response(body, { status: 200, headers: { 'content-length': String(body.length) } });
  const realRename = fs.renameSync, realRm = fs.rmSync;
  let lockArmed = true, lockedPart = null;
  // 模拟首次下载期间安全软件锁住 .part：改名与 finally 删除均报 EBUSY
  fs.renameSync = (from, to) => {
    if (lockArmed && String(from).endsWith('.part')) {
      lockArmed = false;
      lockedPart = from;
    }
    if (lockedPart && from === lockedPart) {
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    }
    return realRename(from, to);
  };
  fs.rmSync = (p, opts) => {
    if (lockedPart && p === lockedPart) {
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    }
    return realRm(p, opts);
  };
  try {
    // 第一次下载：promote 耗尽重试且 finally 删除也报 EBUSY，留下 lockedPart
    const r1 = await downloadWithFallback({ sources, version: '6.0.1', expect, dest, fetchImpl, openx: false });
    assert.equal(r1.ok, false);
    assert.ok(lockedPart && fs.existsSync(lockedPart), '首次锁定失败后 lockedPart 暂时仍在盘上');
    // 顺带放一个模拟「同进程另一并发下载」的在途 .part（未进入 abandonedParts），必须不被误删
    const livePeer = `${dest}.${process.pid}.11223344.part`;
    fs.writeFileSync(livePeer, 'in-flight');
    // 模拟安全软件释放锁定
    lockedPart = null;
    const r2 = await downloadWithFallback({ sources, version: '6.0.1', expect, dest, fetchImpl, openx: false });
    assert.equal(r2.ok, true);
    assert.equal(alreadyComplete(dest, expect), true);
    assert.deepEqual(leftParts(dir), [path.basename(livePeer)], '解锁重试后旧残包必须清零，且不得误删在途并发 .part');
    realRm(livePeer, { force: true });
  } finally {
    fs.renameSync = realRename;
    fs.rmSync = realRm;
  }
});

test('#2827.6 已退出旧进程残留的 .part 在下次下载自动清扫，存活进程或未知文件不动', async t => {
  const dir = makeDir(t), dest = path.join(dir, expect.file);
  const deadPart = `${dest}.99999999.deadbeef.part`;
  const otherFile = path.join(dir, 'unrelated.part');
  fs.writeFileSync(deadPart, 'crashed');
  fs.writeFileSync(otherFile, 'keep');
  const fetchImpl = async () => new Response(body, { status: 200, headers: { 'content-length': String(body.length) } });
  const r = await downloadWithFallback({ sources, version: '6.0.1', expect, dest, fetchImpl, openx: false });
  assert.equal(r.ok, true);
  assert.equal(fs.existsSync(deadPart), false, '死进程同目标残包应自动清理');
  assert.equal(fs.existsSync(otherFile), true, '非本目标文件绝不误删');
});

test('#2827.7 promote 目标父目录缺失只重建重试 1 次；ENOSPC 原样一次抛出', async t => {
  const dir = makeDir(t), sub = path.join(dir, 'sub'), dest = path.join(sub, expect.file);
  const part = path.join(dir, 'src.part');
  fs.writeFileSync(part, body);
  // sub 目录未建 → 首次 renameSync 报 ENOENT 但 part 存在 → 重建 sub 后第二次成功
  await promote(part, dest, expect, { waitMs: 1 });
  assert.equal(alreadyComplete(dest, expect), true);

  // 持续 ENOENT（stub 假定 part 仍在但始终 ENOENT）：最多重试 1 次（共 2 次 rename），绝不死循环
  const part2 = path.join(dir, 'src2.part');
  fs.writeFileSync(part2, body);
  const realRename = fs.renameSync;
  let calls = 0;
  fs.renameSync = () => { calls++; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
  try {
    await assert.rejects(promote(part2, path.join(dir, 'nope.exe'), expect, { waitMs: 1 }), /安全软件|临时文件|消失/);
    assert.equal(calls, 2, '目录重建重试上限为 1 次（共 2 次改名尝试）');
  } finally { fs.renameSync = realRename; }
});

test('#2827.8 升级前旧版本遗留固定名 ${dest}.part 清扫：超 5 分钟旧包或本次下载完成后清扫，进行中未超时旧包不误删', async t => {
  const dir = makeDir(t), dest = path.join(dir, expect.file);
  const legacyPart = dest + '.part';
  // 1) 超 5 分钟的升级前旧残包：即使新下载中途失败，起跑清扫也应清掉，不再永久占 46MB+
  fs.writeFileSync(legacyPart, 'old-version-stale-part');
  const oldTime = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(legacyPart, oldTime, oldTime);
  const failFetch = async () => new Response('boom', { status: 500 });
  const rFail = await downloadWithFallback({ sources, version: '6.0.1', expect, dest, fetchImpl: failFetch, openx: false });
  assert.equal(rFail.ok, false);
  assert.equal(fs.existsSync(legacyPart), false, '超过 5 分钟的升级前固定名 .part 应被清扫');

  // 2) 刚写入（<5 分钟）的固定名 .part：若新下载没完成，暂不动（防误删仍在跑的旧版本）；一旦目标成功落盘则一并清扫
  fs.writeFileSync(legacyPart, 'fresh-old-version-part');
  const rFail2 = await downloadWithFallback({ sources, version: '6.0.1', expect, dest, fetchImpl: failFetch, openx: false });
  assert.equal(rFail2.ok, false);
  assert.equal(fs.existsSync(legacyPart), true, '新下载未完成且旧 .part 刚修改过时暂不误删');

  const okFetch = async () => new Response(body, { status: 200, headers: { 'content-length': String(body.length) } });
  const rOk = await downloadWithFallback({ sources, version: '6.0.1', expect, dest, fetchImpl: okFetch, openx: false });
  assert.equal(rOk.ok, true);
  assert.equal(alreadyComplete(dest, expect), true);
  assert.equal(fs.existsSync(legacyPart), false, '目标正式文件落盘后，旧固定名 .part 必须清扫干净');

  // 3) 目标已完整（reused）时也清扫残留的旧固定名 .part
  fs.writeFileSync(legacyPart, 'leftover-after-complete');
  const rReused = await downloadWithFallback({ sources, version: '6.0.1', expect, dest, fetchImpl: failFetch, openx: false });
  assert.equal(rReused.ok, true);
  assert.equal(rReused.reused, true);
  assert.equal(fs.existsSync(legacyPart), false, '复用已下好文件时也应清扫残留的旧固定名 .part');

  // 4) 遇锁（EBUSY）删不掉旧固定名 .part 时记入 abandonedParts，解锁后下一次清扫自动补删
  fs.writeFileSync(legacyPart, 'locked-legacy-part');
  const realRm = fs.rmSync;
  let blockOnce = true;
  fs.rmSync = (p, opts) => {
    if (blockOnce && path.resolve(String(p)) === path.resolve(legacyPart)) {
      blockOnce = false;
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    }
    return realRm.call(fs, p, opts);
  };
  try {
    const rLocked = await downloadWithFallback({ sources, version: '6.0.1', expect, dest, fetchImpl: failFetch, openx: false });
    assert.equal(rLocked.ok, true);
    assert.equal(fs.existsSync(legacyPart), true, '被锁时跳过不抛错');
  } finally {
    fs.rmSync = realRm;
  }
  // 解锁后哪怕去下别的目标，sweepStaleParts 也会把登记在 abandonedParts 里的旧固定名 .part 补删干净
  const otherDest = path.join(dir, 'other-update.exe');
  await downloadWithFallback({ sources, version: '6.0.2', expect, dest: otherDest, fetchImpl: failFetch, openx: false });
  assert.equal(fs.existsSync(legacyPart), false, '解锁后登记在 abandonedParts 的旧固定名 .part 应被自动补删');
});
