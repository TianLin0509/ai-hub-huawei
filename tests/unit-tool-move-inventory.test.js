'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { inventory } = require('../core/cli-tools/move-inventory');
const { writeInstalled } = require('../core/cli-tools/registry');
const { READY_MARK } = require('../core/cli-tools/installer');

async function fixture(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-tools-inventory-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const digest = 'c'.repeat(64);
  const record = { dir: 'node/22.1', bin: 'node.exe', version: '22.1', sha256: digest, ...overrides };
  let expected = 0;
  for (const version of ['22.1','20.0','18.0']) {
    const dir = path.join(root, 'node', version);
    await fs.mkdir(dir,{recursive:true});
    const mark = JSON.stringify({ id:'node', version, sha256:digest });
    await fs.writeFile(path.join(dir, READY_MARK), mark);
    await fs.writeFile(path.join(dir, 'node.exe'), 'test');
    if (version === record.version || version === record.previous) expected += Buffer.byteLength(mark) + 4;
  }
  writeInstalled(root, { tools:{node:record} });
  return { root, dir:path.join(root,'node','22.1'), expected };
}

test('仅统计登记的当前版和上个版本，忽略其他版本与工具目录外的文件', async t => {
  const {root, expected} = await fixture(t,{previous:'20.0',previousDir:'node/20.0'});
  await fs.writeFile(path.join(root,'个人资料.txt'),'不可搬迁');
  const item = await inventory(root,'node');
  assert.equal(item.bytes,expected);
  assert.equal(item.files,4);
  assert.deepEqual(item.versions.map(v => v.version),['22.1','20.0']);
  assert.equal(await fs.readFile(path.join(root,'个人资料.txt'),'utf8'),'不可搬迁');
});
test('取消、主程序缺失、安装标记不符均不改源文件', async t => {
  const {root,dir} = await fixture(t);
  await assert.rejects(inventory(root,'node',{signal:AbortSignal.abort()}),{name:'AbortError'});
  assert.equal(await fs.readFile(path.join(dir,'node.exe'),'utf8'),'test');
  await fs.unlink(path.join(dir,'node.exe'));
  await assert.rejects(inventory(root,'node'), /不完整/);
  await fs.writeFile(path.join(dir,READY_MARK),'{}');
  await assert.rejects(inventory(root,'node'), /不一致/);
});
test('个人设置、硬链接与目录链接均保留，不沿链接遍历', async t => {
  const {root,dir} = await fixture(t);
  const file = path.join(dir,'.npmrc');
  await fs.writeFile(file,'');
  await assert.rejects(inventory(root,'node'),/个人配置/);
  await fs.unlink(file);
  const linked = path.join(dir,'cross');
  await fs.link(path.join(root,'installed.json'),linked);
  await assert.rejects(inventory(root,'node'), /普通文件/);
  await fs.unlink(linked);
  await fs.symlink(path.join(root,'node','18.0'), linked, 'junction');
  await assert.rejects(inventory(root,'node'), /链接/);
  await fs.unlink(linked);
});
test('拒绝跨组件路径、路径穿越与非托管目录', async t => {
  for (const overrides of [{dir:'git/22.1'}, {dir:'node/user-npm'}, {bin:'../node.exe'}, {pathDirs:['../bin']}]) {
    const {root} = await fixture(t,overrides);
    await assert.rejects(inventory(root,'node'),/保留|无效/);
  }
});
