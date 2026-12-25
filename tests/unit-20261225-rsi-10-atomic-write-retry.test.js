'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ROOT = process.env.HUB_TEST_ROOT ? path.resolve(process.env.HUB_TEST_ROOT) : path.join(__dirname, '..');

test('RSI-Heavy-4 原子写 Windows 杀软短锁重试与更新计划原子落盘：renameSync 连续 EPERM 后恢复可写成功，重入临时名不互踩', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rsi2-atomic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { writeFileAtomic } = require(path.join(ROOT, 'core', 'atomic-write.js'));

  const target = path.join(dir, 'config.json');
  let renameAttempts = 0;
  const seenTmps = [];
  const pauses = [];
  const mockFs = {
    writeFileSync: (f, txt, enc) => { seenTmps.push(f); fs.writeFileSync(f, txt, enc); },
    renameSync: (from, to) => {
      renameAttempts += 1;
      if (renameAttempts <= 2) {
        const err = new Error('EPERM: operation not permitted, rename');
        err.code = renameAttempts === 1 ? 'EPERM' : 'EBUSY';
        throw err;
      }
      fs.renameSync(from, to);
    },
    rmSync: (f, opts) => fs.rmSync(f, opts),
  };

  writeFileAtomic(mockFs, target, '{"ok":1}', { pause: ms => pauses.push(ms) });
  assert.equal(renameAttempts, 3, '前两次杀软短锁自动重试，第 3 次改名成功');
  assert.equal(pauses.length, 2, '触发两次退避等待');
  assert.equal(fs.readFileSync(target, 'utf8'), '{"ok":1}');

  renameAttempts = 10;
  writeFileAtomic(mockFs, target, '{"ok":2}', { pause: () => {} });
  assert.notEqual(seenTmps[0], seenTmps[1], '同进程连续写入使用不同临时文件名');

  const updateCtrlSrc = fs.readFileSync(path.join(ROOT, 'main', 'app-update-controller.js'), 'utf8');
  assert.match(updateCtrlSrc, /writeFileAtomic\(fs,\s*planFile/, '退出静默更新计划改走原子写');
});
