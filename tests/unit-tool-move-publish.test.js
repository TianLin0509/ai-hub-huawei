'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { inventory } = require('../core/cli-tools/move-inventory');
const { publishTool } = require('../core/cli-tools/move-publish');
const { writeInstalled, managed } = require('../core/cli-tools/registry');
const { READY_MARK } = require('../core/cli-tools/installer');

async function setup(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'publish-move-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'old'), target = path.join(base, 'target');
  const record = { version: '22', previous: '20', dir: 'node/22', bin: 'node.exe', sha256: 'a'.repeat(64) };
  for (const version of ['22', '20']) {
    const dir = path.join(root, 'node', version);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, record.bin), 'binary-' + version);
    await fs.writeFile(path.join(dir, READY_MARK), JSON.stringify({ id: 'node', version, sha256: record.sha256 }));
  }
  writeInstalled(root, { tools: { node: record } });
  const item = await inventory(root, 'node');
  const env = { AI_HUB_CLI_TOOLS_DIR: target };
  const opts = { env, checkVolume: async () => ({ freeBytes: 1e9 }), probe: async () => {},
    ensureIdle: async () => true, remember: async state => { opts.resume = state; } };
  const run = () => publishTool(item, target, opts);
  const unchanged = async () => {
    assert.deepEqual(await inventory(root, 'node'), item);
    assert.equal(managed('node', env), null);
  };
  return { opts, run, unchanged, root, target, item, env };
}

test('整项放到正式路径后中断，重启重新核对两版、试跑再登记，保留原工具', async t => {
  const { opts, run, unchanged, root, target, item, env } = await setup(t);
  opts.probe = async () => { throw Error('模拟中断'); };
  await assert.rejects(run(), /模拟中断/);
  await unchanged();
  assert.deepEqual((await fs.readdir(target)).sort(), ['node']);
  assert.deepEqual((await fs.readdir(path.join(target, 'node'))).sort(), ['20', '22']);
  opts.remember = () => assert.fail('不应重复复制');
  opts.probe = async (_, dir) => {
    assert.equal(dir, path.join(target, 'node', '22'));
    await unchanged();
  };
  const hit = await run();
  assert.equal(hit.dir, managed('node', env).dir);
  assert.deepEqual(await inventory(root, 'node'), item);
  await assert.rejects(run(), /已有工具登记/);
});

test('取消或无法保存恢复记录时不放置工具，不动源登记', async t => {
  const { run, opts, unchanged, target } = await setup(t);
  opts.remember = () => { throw Error('无法保存'); };
  await assert.rejects(run(), /无法保存/);
  const controller = new AbortController();
  opts.signal = controller.signal;
  opts.remember = () => controller.abort();
  await assert.rejects(run(), { name: 'AbortError' });
  assert.deepEqual(await fs.readdir(target), []);
  await unchanged();
});

test('复用副本须同一目录身份且上一版内容相同，试跑后占用则保持原位', async t => {
  const { run, opts, unchanged, target } = await setup(t);
  let calls = 0;
  opts.ensureIdle = async () => ++calls === 1;
  await assert.rejects(run(), /仍在使用/);
  await unchanged();
  opts.ensureIdle = async () => true;
  const checkpoint = opts.resume;
  delete opts.resume;
  await assert.rejects(run(), /同名目录/);
  opts.resume = { ...checkpoint, identity: { ...checkpoint.identity, file: 'other' } };
  await assert.rejects(run(), /同名目录/);
  opts.resume = checkpoint;
  await fs.writeFile(path.join(target, 'node', '20', 'node.exe'), 'altered20');
  opts.probe = () => assert.fail('被修改副本不应启动');
  await assert.rejects(run(), /不一致/);
  await unchanged();
});

test('记录保存期间另一方创建目录时不覆盖，原文件完整', async t => {
  const { run, opts, unchanged, target } = await setup(t);
  const dest = path.join(target, 'node');
  opts.remember = async () => {
    await fs.mkdir(dest);
    await fs.writeFile(path.join(dest, 'user.txt'), 'untouched');
  };
  await assert.rejects(run(), /未覆盖/);
  assert.equal(await fs.readFile(path.join(dest, 'user.txt'), 'utf8'), 'untouched');
  await unchanged();
});
