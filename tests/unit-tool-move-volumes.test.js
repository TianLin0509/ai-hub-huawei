'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { listVolumes, checkDestination } = require('../core/cli-tools/move-volumes');

test('只接受本机固定磁盘，排除 USB 固态盘、SD 卡和来源未知的磁盘', async () => {
  const rows = ['NVMe','SATA','USB','SD','iSCSI','Unknown','File Backed Virtual'].map((bus,i) =>
    ({ letter: 'CDEFGHI'[i], bus, free:'16000000000' }));
  const exec = async (exe, args, opts) => {
    assert.equal(opts.windowsHide, true);
    assert.match(args.at(-1), /DriveType -ne "Fixed"/);
    return { stdout: JSON.stringify(rows) };
  };
  assert.deepEqual(await listVolumes({exec, platform:'win32'}), [
    {drive:'C:\\',freeBytes:16000000000},{drive:'D:\\',freeBytes:16000000000}
  ]);
  await assert.rejects(listVolumes({exec:async () => { throw Error('access denied'); }, platform:'win32'}), /无法核实/);
});
test('网络盘、映射盘和父级目录链接都在创建文件前拒绝，切换时重新核实掉盘', async () => {
  let available = true, reads = 0;
  const list = async () => available ? [{drive:'D:\\', freeBytes:42}] : [];
  const lstat = async dir => {
    reads++;
    return { isSymbolicLink:() => dir === 'D:\\link', isDirectory:() => true };
  };
  const check = dir => checkDestination(dir,{list,lstat});
  for (const bad of ['\\\\server\\share','Z:\\tools','D:relative','D:\\..\\tools','D:\\tools:other']) {
    await assert.rejects(check(bad), /固定盘/);
  }
  assert.equal(reads,0);
  await assert.rejects(check('D:\\link\\work'), /目录链接/);
  assert.equal((await check('D:\\工具')).freeBytes,42);
  available = false;
  await assert.rejects(check('D:\\工具'),/固定盘/);
});
