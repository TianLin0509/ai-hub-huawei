'use strict';
// Issue #958：「Hub 工作文件根目录」选整盘 D:\ 保存失败、提示却说「默认工作目录」，用户以为存上又变回 C 盘。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const roots = require('../core/work-file-root');
const storageRoots = require('../core/storage-roots');

// 不往真实盘根写东西：只记录调用，空间给足。
function fakeFs(calls = []) {
  return {
    mkdirSync: p => calls.push(['mkdir', p]),
    statSync: () => ({ isDirectory: () => true }),
    statfsSync: () => ({ bavail: 1n << 30n, bsize: 4096n }),
    writeFileSync: p => calls.push(['write', p]),
    unlinkSync: () => {},
  };
}

test('#958 选整盘根：自动用盘下的 AIHub 文件夹，并说明换成了哪里', () => {
  const drive = path.parse(os.tmpdir()).root;
  const calls = [];
  const checked = roots.validate(drive, { fsModule: fakeFs(calls) });
  assert.equal(checked.ok, true, checked.message);
  assert.equal(checked.value, path.join(drive, 'AIHub'));
  assert.match(checked.note, /工作文件根目录/);
  assert.ok(checked.note.includes(path.join(drive, 'AIHub')));
  assert.ok(calls.every(([, p]) => p.startsWith(path.join(drive, 'AIHub'))), '不在盘根本身建文件或试写');
});

test('#958 启动时不替用户换目录：整盘根照旧按不可用处理', () => {
  const drive = path.parse(os.tmpdir()).root;
  const checked = roots.validate(drive, { fsModule: fakeFs(), requireExisting: true });
  assert.equal(checked.ok, false);
  assert.match(checked.message, /工作文件根目录/);
});

test('#958 拒绝原因写这一项自己的名字，不写「默认工作目录」', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-958-'));
  try {
    const home = path.join(tmp, 'home');
    for (const [value, opts] of [
      ['relative-folder', {}],
      [home, { home }],
      [path.join(tmp, 'data', 'x'), { protectedDirs: [path.join(tmp, 'data')] }],
    ]) {
      const checked = roots.validate(value, { fsModule: fakeFs(), ...opts });
      assert.equal(checked.ok, false, value);
      assert.match(checked.message, /工作文件根目录/, value);
      assert.doesNotMatch(checked.message, /默认工作目录/, value);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('#958 「默认工作目录」那一项的提示不变', () => {
  const drive = path.parse(os.tmpdir()).root;
  assert.match(storageRoots.defaultRootRejectReason(drive), /不能当默认工作目录/);
  assert.match(storageRoots.defaultRootRejectReason('relative'), /^默认工作目录要填完整路径/);
});
