'use strict';
// Issue #958 复审返工：盘根判定收紧、校验失败不留空目录、英文界面分行翻译。
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os'), path = require('node:path');
const roots = require('../core/work-file-root');
const storageRoots = require('../core/storage-roots');

const BS = String.fromCharCode(92); // 反斜杠，避免转义层层叠加看不清
function fakeFs(calls = []) {
  return {
    mkdirSync: p => { calls.push(['mkdir', p]); },
    statSync: () => ({ isDirectory: () => true }),
    statfsSync: () => ({ bavail: 1n << 30n, bsize: 4096n }),
    writeFileSync: p => calls.push(['write', p]),
    unlinkSync: () => {},
    rmdirSync: p => calls.push(['rmdir', p]),
  };
}

// P1-1：Windows 上 \ / \\ 会被 path.resolve 解析成当前进程所在盘根，不能当「选了整盘」替用户建 <盘>\AIHub。
test('#958 没写盘符的 \\ / \\\\ 一律拒绝，不建目录', { skip: process.platform !== 'win32' }, () => {
  for (const value of [BS, '/', BS + BS, BS + BS + 'server', '.', '..', '']) {
    assert.equal(storageRoots.isDriveRoot(value), false, JSON.stringify(value));
  }
  for (const value of ['D:' + BS, 'd:/', 'C:' + BS + BS, BS + BS + 'server' + BS + 'share', BS + BS + 'server' + BS + 'share' + BS]) {
    assert.equal(storageRoots.isDriveRoot(value), true, JSON.stringify(value));
  }
  for (const value of [BS, '/', BS + BS]) {
    const calls = [];
    const checked = roots.validate(value, { fsModule: fakeFs(calls) });
    assert.equal(checked.ok, false, JSON.stringify(value));
    assert.match(checked.message, /工作文件根目录/);
    assert.deepEqual(calls, [], '被拒时不建目录、不试写');
  }
});

// P2-2：本次新建的目录检查没过（空间不足、写不进）就删掉，不留空文件夹；用户原有的目录不动。
test('#958 校验失败时删掉本次新建的空目录，已有目录不动', () => {
  const drive = path.parse(os.tmpdir()).root;
  const target = path.join(drive, 'AIHub');
  const lowSpace = (calls, made) => ({
    ...fakeFs(calls),
    mkdirSync: () => made, // recursive 模式返回本次新建的第一层，原本就在时返回 undefined
    statfsSync: () => ({ bavail: 1n, bsize: 4096n }),
  });
  const removed = [];
  assert.equal(roots.validate(drive, { fsModule: lowSpace(removed, target) }).ok, false);
  assert.deepEqual(removed.filter(c => c[0] === 'rmdir').map(c => c[1]), [target]);
  const deep = path.join(drive, 'a', 'b'), deepCalls = [];
  assert.equal(roots.validate(deep, { fsModule: lowSpace(deepCalls, path.join(drive, 'a')) }).ok, false);
  assert.deepEqual(deepCalls.filter(c => c[0] === 'rmdir').map(c => c[1]), [deep, path.join(drive, 'a')], '只删到本次新建的第一层');
  const kept = [];
  assert.equal(roots.validate(drive, { fsModule: lowSpace(kept, undefined) }).ok, false);
  assert.deepEqual(kept.filter(c => c[0] === 'rmdir'), [], '目录原本就在，不删');
});

// P2-1：英文界面逐行翻译，换行拼接的两句各自命中词条，不被 {1} 吞掉后半句；启动期拒绝词也有译文。
test('#958 英文界面：改道说明与「已保存」分行各自翻译', () => {
  const i18n = require('../core/i18n');
  const drive = path.parse(os.tmpdir()).root;
  const { note } = roots.validate(drive, { fsModule: fakeFs() });
  i18n.setLanguage('en');
  try {
    const out = i18n.translate(`${note}\n已保存，重启 Hub 后使用新位置。`);
    assert.doesNotMatch(out, /[\u3400-\u9fff]/, out);
    assert.match(out, /inside it\.\nSaved\. Restart Hub/);
    const reject = roots.validate(drive, { fsModule: fakeFs(), requireExisting: true }).message;
    assert.doesNotMatch(i18n.translate(reject), /[\u3400-\u9fff]/, reject);
    const msg = i18n.translate(`连接配置已保存。打开需要关注的会话后，可在顶栏单独开启通知。\n${note}\n工作文件根目录已保存，重启 Hub 后生效。`);
    assert.doesNotMatch(msg, /[\u3400-\u9fff]/, msg);
  } finally { i18n.setLanguage('zh'); }
});
