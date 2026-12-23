'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { inventory } = require('../core/cli-tools/move-inventory');
const { strictRead, registerCopy } = require('../core/cli-tools/move-register');
const { writeInstalled, managed } = require('../core/cli-tools/registry');
const { READY_MARK } = require('../core/cli-tools/installer');

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'tool-registration-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'old'), target = path.join(base, 'new');
  const record = { version: '22', dir: 'node/22', bin: 'node.exe', pathDirs: ['.'], sha256: 'a'.repeat(64) };
  for (const parent of [root, target]) {
    const dir = path.join(parent, record.dir);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, record.bin), 'fixture');
    await fs.writeFile(path.join(dir, READY_MARK), JSON.stringify({ ...record, id: 'node' }));
  }
  writeInstalled(root, { tools: { node: record } });
  const item = await inventory(root, 'node');
  const env = { AI_HUB_CLI_TOOLS_DIR: target };
  const opts = { env, probe: async () => {}, ensureIdle: async () => true };
  const file = path.join(target, 'installed.json');
  return { root, target, file, item, env, opts, record };
}

test('最终位置先试跑，再复核占用，登记切换后按原路径解析器读回，原工具保留', async t => {
  const { item, root, target, env, opts, record } = await fixture(t);
  const extra = { version: 'x', dir: 'unknown/x', metadata: { keep: true } };
  const order = [];
  const hit = await registerCopy(item, target, { ...opts, probe: async (_, dir) => {
    assert.equal(dir, path.join(target, record.dir));
    assert.equal(managed('node', env), null);
    order.push('probe');
  }, ensureIdle: async () => {
    order.push('idle');
    writeInstalled(target, { tools: { unknown: extra } });
    return true;
  } });
  assert.deepEqual(order, ['probe', 'idle']);
  assert.equal(hit.bin, path.join(target, record.dir, record.bin));
  assert.deepEqual(strictRead(target).tools, { unknown: extra, node: record });
  assert.deepEqual(strictRead(root).tools, { node: record });
  assert.equal(await fs.readFile(path.join(root, record.dir, record.bin), 'utf8'), 'fixture');
});

test('损坏、未知格式和已有同名记录均不覆盖，不调用工具', async t => {
  const { item, target, opts, file } = await fixture(t);
  for (const body of ['{', '{"schema":2,"tools":{}}', '{"schema":1,"tools":[]}', '{"schema":1,"tools":{"node":null}}']) {
    await fs.writeFile(file, body);
    await assert.rejects(registerCopy(item, target, { ...opts, probe: () => assert.fail('不应运行') }), /登记/);
    assert.equal(await fs.readFile(file, 'utf8'), body);
  }
});

test('取消、试启动异常、重新占用、源登记改变均不写入目标', async t => {
  const { item, root, target, file, opts } = await fixture(t);
  const c = new AbortController();
  await assert.rejects(registerCopy(item, target, { ...opts, signal: c.signal, probe: () => c.abort() }), { name: 'AbortError' });
  await assert.rejects(registerCopy(item, target, { ...opts, probe: () => { throw Error('试启动失败'); } }), /试启动失败/);
  await assert.rejects(registerCopy(item, target, { ...opts, ensureIdle: () => false }), /仍在使用/);
  await assert.rejects(registerCopy(item, target, { ...opts, ensureIdle: () => {
    writeInstalled(root, { tools: {} });
    return true;
  } }), /原工具登记已变化/);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

test('登记写入后解析不到新程序，撤销本项，保留其他登记和原版', async t => {
  const { item, root, target, opts, record } = await fixture(t);
  const tools = { other: { version: '1', dir: 'other/1' } };
  writeInstalled(target, { tools });
  await assert.rejects(registerCopy(item, target, { ...opts, ensureIdle: async () => {
    await fs.unlink(path.join(target, record.dir, record.bin));
    return true;
  } }), /已撤销本次登记/);
  assert.deepEqual(strictRead(target).tools, tools);
  assert.deepEqual(strictRead(root).tools, { node: record });
});
