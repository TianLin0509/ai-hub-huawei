'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { inventory } = require('../core/cli-tools/move-inventory');
const { stageTool } = require('../core/cli-tools/move-copy');
const { writeInstalled } = require('../core/cli-tools/registry');
const { READY_MARK } = require('../core/cli-tools/installer');

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-move-copy-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'old'), target = path.join(base, 'new');
  const id = 'node', sha256 = 'a'.repeat(64);
  for (const version of ['21','22']) {
    const dir = path.join(root, id, version);
    await fs.mkdir(path.join(dir, 'nested', 'empty'), { recursive: true });
    await fs.writeFile(path.join(dir, 'nested', 'node.exe'), Buffer.alloc(512 * 1024, Number(version)));
    await fs.writeFile(path.join(dir, READY_MARK), JSON.stringify({ id, version, sha256 }));
  }
  writeInstalled(root, { tools: { node: { dir:'node/22', version:'22', bin:'nested/node.exe', previous:'21', sha256 } } });
  const plan = await inventory(root, id);
  const checkVolume = async () => ({ freeBytes: plan.bytes * 4 + 320*1048576 });
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'unrelated'), 'unchanged');
  const before = await fs.readFile(path.join(root,'installed.json'));
  async function untouched() {
    assert.deepEqual(await fs.readdir(target), ['unrelated']);
    assert.equal(await fs.readFile(path.join(target, 'unrelated'), 'utf8'), 'unchanged');
    assert.deepEqual(await fs.readFile(path.join(root, 'installed.json')), before);
    for (const version of plan.versions) {
      assert.deepEqual(await fs.readFile(path.join(version.dir, 'nested', 'node.exe')), Buffer.alloc(512 * 1024, Number(version.version)));
    }
  }
  return { plan, target, checkVolume, untouched };
}

test('连续中断的暂存目录按身份和内容核对，半份文件也能认出，不累积副本', async t=>{
  const {plan,target,checkVolume,untouched}=await fixture(t);
  let previousStage;
  for (let i=0;i<3;i++) {
    const stage=await stageTool(plan,target,{checkVolume,previousStage,rememberStage:v=>{previousStage=v;}});
    assert.deepEqual((await fs.readdir(target)).filter(n=>n.startsWith('.move-')),[previousStage.name]);
    if (i<2) await fs.truncate(path.join(stage.dir,'node','22','nested','node.exe'),137);
    else await stage.discard();
  }
  await untouched();
});

test('重启后旧暂存中多出私人文件或目录身份失效，拒绝清理', async t=>{
  const {plan,target,checkVolume}=await fixture(t);
  let previousStage;
  const stage=await stageTool(plan,target,{checkVolume,rememberStage:v=>{previousStage=v;}});
  const extra=path.join(stage.dir,'keep.txt');
  await fs.writeFile(extra,'mine');
  await assert.rejects(stageTool(plan,target,{checkVolume,previousStage}),/未知内容/);
  await assert.rejects(stageTool(plan,target,{checkVolume,previousStage:{...previousStage,file:'999'}}),/替换/);
  assert.equal(await fs.readFile(extra,'utf8'),'mine');
});

test('两版逐字节核对，保留空目录，暂存不切换，撤销只清自己的副本', async t => {
  const { plan, target, checkVolume, untouched } = await fixture(t);
  const seen = {};
  const stage = await stageTool(plan, target, { checkVolume, onProgress(p) { seen[p.phase] = p; } });
  assert.equal(seen.copy.bytes, plan.bytes);
  assert.equal(seen.verify.bytes, plan.bytes * 2);
  for (const v of plan.versions) {
    const dir = path.join(stage.dir, v.relative);
    assert.deepEqual(await fs.readdir(path.join(dir, 'nested', 'empty')), []);
    assert.deepEqual(await fs.readFile(path.join(dir, 'nested', 'node.exe')), await fs.readFile(path.join(v.dir, 'nested', 'node.exe')));
  }
  await assert.rejects(fs.stat(path.join(target, 'installed.json')), { code:'ENOENT' });
  await stage.discard();
  await untouched();
});

for (const phase of ['copy', 'verify']) test(phase + ' 中途取消，原件和原登记不变', async t => {
  const { plan, target, checkVolume, untouched } = await fixture(t);
  const abort = new AbortController();
  await assert.rejects(stageTool(plan, target, { checkVolume, signal: abort.signal, onProgress(p) {
    if (p.phase === phase && p.bytes > 0 && p.bytes < p.total) abort.abort();
  } }), { name: 'AbortError' });
  await untouched();
});

test('副本被等长篡改也不能通过核对', async t => {
  const { plan, target, checkVolume, untouched } = await fixture(t);
  const sync = require('node:fs');
  await assert.rejects(stageTool(plan, target, { checkVolume, onProgress(p) {
    if (p.phase === 'verify' && !p.bytes) {
      const dir = sync.readdirSync(target).find(s => s.startsWith('.move-'));
      sync.writeFileSync(path.join(target, dir, 'node', '22', 'nested', 'node.exe'), Buffer.alloc(512 * 1024, 7));
    }
  } }), /不一致/);
  await untouched();
});

test('目录重叠、余量不足、清点后出现私人文件都在写入前停止', async t => {
  const { plan, target, checkVolume, untouched } = await fixture(t);
  await assert.rejects(stageTool(plan, path.join(plan.root, 'new'), { checkVolume }), /互相包含/);
  await assert.rejects(stageTool(plan, target, { checkVolume: async () => ({ freeBytes: plan.bytes - 1 }) }), /不足/);
  await fs.writeFile(path.join(plan.versions[0].dir, '.npmrc'), 'fixture');
  await assert.rejects(stageTool(plan, target, { checkVolume }), /个人配置/);
  await untouched();
});

test('取消时目标临时目录已被调换，不能清掉后来放进来的文件', async t => {
  const { plan, target, checkVolume } = await fixture(t);
  const stage = await stageTool(plan, target, { checkVolume });
  await fs.rename(stage.dir, stage.dir + '-saved');
  await fs.mkdir(stage.dir);
  await fs.writeFile(path.join(stage.dir, 'other'), 'keep');
  await assert.rejects(stage.discard(), /临时目录发生变化/);
  assert.equal(await fs.readFile(path.join(stage.dir, 'other'), 'utf8'), 'keep');
});
