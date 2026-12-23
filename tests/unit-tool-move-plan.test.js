'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { inventory } = require('../core/cli-tools/move-inventory');
const { createMovePlan } = require('../core/cli-tools/move-plan');
const { retireOriginal: retire } = require('../core/cli-tools/move-retire');
const { READY_MARK } = require('../core/cli-tools/installer');
const registry = require('../core/cli-tools/registry');

async function setup(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'move-plan-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'old'), target = path.join(base, 'new');
  const id = 'node', version = '22', sha256 = 'a'.repeat(64);
  const dir = path.join(root, id, version);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, READY_MARK), JSON.stringify({ id, version, sha256 }));
  await fs.writeFile(path.join(dir, 'node.exe'), 'source');
  registry.writeInstalled(root, { tools: { node: { version, dir: 'node/22', bin: 'node.exe', sha256 } } });
  const original = await inventory(root, id);
  const env = { AI_HUB_CLI_TOOLS_DIR: target };
  const plan = path.join(base, 'tool-move.json');
  let locked = false;
  const defaults = { dataDir: base, env, roots: () => [root, target],
    installer: { async withToolMove(uninstaller, task) {
      assert.equal(locked, false); locked = true;
      try { return await task(); } finally { locked = false; }
    } },
    usage: async () => [{ id, busy: false }],
    checkVolume: async p => { assert.ok(locked); assert.equal(p,target); return {freeBytes: 1e9}; },
    probe: async () => { assert.ok(locked); }
  };
  const create = extra => createMovePlan({ ...defaults, ...extra });
  const intact = async () => {
    assert.deepEqual(await inventory(root, id), original);
    assert.equal(await fs.readFile(path.join(dir, 'node.exe'),'utf8'), 'source');
  };
  return { create, original, root, target, plan, env, intact, dir };
}

test('切换后从新登记试启动，再仅清理已核验版本，保留相邻文件和其他登记', async t => {
  const { create, root, target, dir, env } = await setup(t);
  await fs.mkdir(path.join(dir,'lib'));
  await fs.writeFile(path.join(dir,'lib','module.js'),'ok');
  const old = path.join(root,'node','21');
  await fs.cp(dir,old,{recursive:true});
  await fs.writeFile(path.join(old,READY_MARK),JSON.stringify({id:'node',version:'21',sha256:'b'.repeat(64)}));
  const extra = path.join(root,'node','keep.txt');
  await fs.writeFile(extra,'mine');
  const other = { dir:'pi/1', version:'1' };
  const reg = registry.readInstalled(root);
  reg.tools.node = { ...reg.tools.node, previous:'21' };
  reg.tools.pi = other;
  registry.writeInstalled(root,reg);
  const original = await inventory(root,'node');
  const checks = [];
  const a = create({ retire, probe: async (item, location) => {
    checks.push(registry.managed(item.id, env)?.dir);
    assert.equal(await fs.readFile(path.join(location,'node.exe'),'utf8'),'source');
    assert.equal(await fs.readFile(path.join(dir,'node.exe'),'utf8'),'source');
  }});
  a.schedule([original],target);
  const result = await a.run();
  assert.equal(result.tools[0].phase,'moved',result.tools[0].reason);
  assert.deepEqual(checks,[undefined,path.join(target,'node','22')]);
  assert.deepEqual(registry.readInstalled(root).tools,{pi:other});
  assert.deepEqual(await fs.readdir(path.dirname(dir)),['keep.txt']);
  assert.equal(await fs.readFile(extra,'utf8'),'mine');
  assert.equal((await inventory(target,'node')).versions.length,2);
  assert.equal((await fs.readdir(root)).some(f=>f.startsWith('.hub-move-')),false);
});

for (const mode of ['试启动失败','同长副本变更','切换后取消']) {
  test(mode+' 时仍能从原位置启动', async t => {
    const { create, original, target, env, intact } = await setup(t);
    const a = create({retire, probe: async (item,location) => {
      if (!registry.managed(item.id,env)) return;
      if (mode === '试启动失败') throw Error('模拟失败');
      if (mode === '切换后取消') return a.cancel();
      await fs.writeFile(path.join(location,'node.exe'),'broken');
    }});
    a.schedule([original],target);
    const result = await a.run();
    assert.equal(result.state,mode === '切换后取消'?'cancelled':'failed');
    assert.equal(registry.readInstalled(target).tools.node,undefined);
    await intact();
  });
}

test('切换复核时新位置入口消失，撤销本次登记而非报告已切换',async t=>{
  const {create,original,target,env,intact}=await setup(t);
  const refresh=[];
  const a=create({retire,installer:{withToolMove:(_,task)=>task(),
    notifyToolMove:()=>refresh.push(registry.readInstalled(target).tools.node?.dir)},checkVolume:async()=>({freeBytes:1e9}),probe:async(item,location)=>{
    if (registry.managed(item.id,env)) {
      await fs.unlink(path.join(location,'node.exe'));
      throw Error('缺少入口');
    }
  }});
  a.schedule([original],target);
  const result=await a.run();
  assert.equal(result.tools[0].phase,'failed');
  assert.deepEqual(refresh,['node/22',undefined]);
  assert.equal(registry.readInstalled(target).tools.node,undefined);
  await intact();
});

test('Git 版本内部硬链接按两份普通文件搬迁，外部引用一律拒绝',async t=>{
  const {create,root,target}=await setup(t);
  const dir=path.join(root,'git','2.1');
  await fs.mkdir(dir,{recursive:true});
  const record={version:'2.1',dir:'git/2.1',sha256:'c'.repeat(64),bin:'git.exe'};
  registry.writeInstalled(root,{tools:{git:record}});
  await fs.writeFile(path.join(dir,READY_MARK),JSON.stringify({...record,id:'git'}));
  const main=path.join(dir,'git.exe');
  await fs.writeFile(main,'git-binary');
  await fs.link(main,path.join(dir,'git-clone.exe'));
  const foreign=path.join(root,'elsewhere');
  await fs.link(main,foreign);
  await assert.rejects(inventory(root,'git'),/链接/);
  await fs.unlink(foreign);
  const original=await inventory(root,'git');
  const a=create({retire,usage:async()=>[{id:'git',busy:false}]});
  a.schedule([original],target);
  const result=await a.run();
  assert.equal(result.tools[0].phase,'moved',result.tools[0].reason);
  await assert.rejects(fs.stat(dir),{code:'ENOENT'});
  for (const name of ['git.exe','git-clone.exe']) {
    const dest=path.join(target,record.dir,name);
    assert.equal((await fs.stat(dest)).nlink,1);
    assert.equal(await fs.readFile(dest,'utf8'),'git-binary');
  }
});

for (const transient of [true,false]) test('旧件删到一半后'+(transient?'暂时占用能恢复':'无法清理时重启仍显示残留位置且不误重试'),async t=>{
  const {create,original,target,root,env}=await setup(t);
  const unlink=fs.unlink;
  let calls=0;
  t.mock.method(fs,'unlink',async file=>{
    if (file.includes('.hub-move-') && ++calls===2) {
      throw Object.assign(Error('模拟占用'),{code:transient?'EBUSY':'EIO'});
    }
    return unlink(file);
  });
  const a=create({retire});
  a.schedule([original],target);
  const result=await a.run();
  assert.equal(registry.managed('node',env).dir,path.join(target,'node','22'));
  assert.ok(calls>=2);
  if (transient) {
    assert.equal(result.tools[0].phase,'moved');
    assert.equal(calls,3);
    return;
  }
  const [held]=(await fs.readdir(root)).filter(name=>name.startsWith('.hub-move-'));
  assert.ok(held);
  const restarted=create({retire});
  const state=restarted.status();
  assert.equal(state.tools[0].phase,'manual');
  const text=require('../renderer/tool-move-settings').describeState(state,false);
  assert.ok(text.includes(path.join(root,held)),text);
  assert.ok(require('../renderer/tool-move-settings').describeState({...state,state:'cancelled'},false).includes(held));
  assert.match(text,/已切换 1\/1/);
  assert.deepEqual(await restarted.run({retryCleanup:true}),state);
  assert.equal(calls,2);
});

test('切换后原目录被占用，保留旧件并明确未回收空间', async t => {
  const { create, original, target, env, intact } = await setup(t);
  const a = create({retire,usage:async()=>[{id:'node',busy:!!registry.managed('node',env)}]});
  a.schedule([original],target);
  const result = await a.run();
  assert.equal(result.tools[0].phase,'retained');
  assert.match(result.tools[0].reason,/仍被占用/);
  await intact();
  const again = create({retire});
  assert.equal((await again.run()).tools[0].phase,'retained');
  assert.equal((await again.run({retryCleanup:true})).tools[0].phase,'moved');
});

test('切换后清理前退出，重启复核两处及目标登记，再回收旧文件',async t=>{
  const {create,original,target,plan,dir,env}=await setup(t);
  let saved;
  const a=create({retire:async()=>{saved=await fs.readFile(plan);throw Error('断电');}});
  a.schedule([original],target);
  await a.run();
  assert.equal(JSON.parse(saved).tools[0].phase,'registered');
  await fs.writeFile(plan,saved);
  const resumed=await create({retire}).run();
  assert.equal(resumed.tools[0].phase,'moved',resumed.tools[0].reason);
  await assert.rejects(fs.stat(dir),{code:'ENOENT'});
  assert.equal(registry.managed('node',env).dir,path.join(target,'node','22'));
});

test('旧登记被其他任务更新不删除，不能覆盖其登记', async t => {
  const { create, original, root, target, env, dir } = await setup(t);
  const a = create({retire,probe:async()=> {
    if (registry.managed('node',env)) {
      registry.writeInstalled(root,{tools:{node:{...original.record,installedAt:1}}});
    }
  }});
  a.schedule([original],target);
  assert.equal((await a.run()).tools[0].phase,'retained');
  assert.equal(registry.readInstalled(root).tools.node.installedAt,1);
  assert.equal(await fs.readFile(path.join(dir,'node.exe'),'utf8'),'source');
});

test('保存后原根仍在使用时只排计划，新根生效再搬，登记完成后再启动不重复搬', async t => {
  const { create, original, root, target, env, intact, plan } = await setup(t);
  env.AI_HUB_CLI_TOOLS_DIR = root;
  const first = create();
  first.schedule([original], target);
  assert.throws(() => first.schedule([original],target), /已有/);
  assert.equal((await first.run()).state, 'pending');
  assert.equal(registry.managed('node',env).dir, original.versions[0].dir);
  env.AI_HUB_CLI_TOOLS_DIR = target;
  const done = await create().run();
  assert.equal(done.state, 'finished');
  assert.equal(done.tools[0].phase, 'registered');
  assert.equal(registry.managed('node',env).dir, path.join(target,'node','22'));
  assert.deepEqual(await create({ probe: () => assert.fail('不应重跑') }).run(), done);
  assert.doesNotMatch(await fs.readFile(plan, 'utf8'), /node\.exe|pathDirs|sha256/);
  await intact();
});

test('Windows 独立入口保存计划遇一次 EPERM，沿用主进程的原子替换规则', { skip: process.platform !== 'win32' }, async t => {
  const { create, original, target, plan } = await setup(t);
  // 正式测试入口已全局预装替换规则。用独立进程复现没有预装的场景，避免改写全局钩子。
  create().schedule([original],target);
  require('node:child_process').execFileSync(process.execPath,['-e',`
    const fs = require('node:fs');
    const rename = fs.renameSync;
    let blocked = false;
    fs.renameSync = (src,dst) => {
      if (!blocked && dst === process.argv[1]) {
        blocked = true;
        throw Object.assign(Error('模拟原文件被临时占用'), { code: 'EPERM' });
      }
      return rename(src,dst);
    };
    const { createMovePlan } = require(['.', 'move-plan'].join('/'));
    createMovePlan({dataDir:require('node:path').dirname(process.argv[1])}).cancel();
    require('node:assert/strict').equal(blocked,true);
  `,plan], { cwd:path.dirname(require.resolve('../core/cli-tools/move-plan')), windowsHide:true,
    env:{SystemRoot:process.env.SystemRoot},timeout:10000 });
  assert.equal(create().status().state,'cancelled');
});

test('勾选延后时占用查询暂时失败不丢计划，下次启动再查',async t=>{
  const {create,original,target,intact}=await setup(t);
  const first=create({usage:async()=>{throw Error('进程列表不可用');}});
  first.schedule([original],target,true);
  assert.equal((await first.run()).tools[0].phase,'deferred');
  await intact();
  assert.equal((await create().run()).tools[0].phase,'registered');
});

test('等待重启时取消，后续启动不动原件、不创建目标', async t => {
  const { create, original, target, intact } = await setup(t);
  const a = create();
  a.schedule([original], target);
  assert.equal(a.cancel().state, 'cancelled');
  assert.equal((await create().run()).state, 'cancelled');
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  await intact();
});

test('复制期间点取消，清掉本次临时目录，不登记未完成副本', async t => {
  const { create, original, target, env, intact } = await setup(t);
  const plan = create();
  plan.schedule([original],target);
  let watcher;
  function watch() {
    if (plan.status().progress?.phase === 'copy') plan.cancel();
    else watcher = setImmediate(watch);
  }
  watcher = setImmediate(watch);
  try { assert.equal((await plan.run()).state, 'cancelled'); }
  finally { clearImmediate(watcher); }
  assert.deepEqual(await fs.readdir(target), []);
  assert.equal(registry.managed('node',env),null);
  assert.equal((await create().run()).state, 'cancelled');
  await intact();
});

test('重启前同名目标目录被替换，即使文件相同也不能复用', async t => {
  const { create, original, target, plan, intact, env } = await setup(t);
  let interrupted;
  const a = create({probe: async () => {
    interrupted = await fs.readFile(plan);
    throw Error('中断');
  }});
  a.schedule([original], target);
  assert.equal((await a.run()).state,'failed');
  const first = path.join(target, 'node'), moved = path.join(target, 'saved');
  await fs.rename(first, moved);
  await fs.cp(moved, first, {recursive: true});
  await fs.writeFile(plan, interrupted);
  const result = await create().run();
  assert.equal(result.state, 'failed');
  assert.match(result.tools[0].reason,/同名目录/);
  assert.equal(registry.managed('node',env),null);
  assert.equal(await fs.readFile(path.join(first,'22','node.exe'),'utf8'),'source');
  await intact();
});

test('试启动时取消，原登记不变，用户重新确认后可复用已核对的副本', async t => {
  const { create, original, target, env, intact } = await setup(t);
  const a = create({ probe: async () => {
    assert.equal(a.status().progress.id, 'node');
    a.cancel();
  } });
  a.schedule([original],target);
  assert.equal((await a.run()).state,'cancelled');
  await intact();
  assert.equal(registry.managed('node',env),null);
  const b = create();
  assert.equal((await b.run()).state,'cancelled');
  b.schedule([original],target);
  assert.equal((await b.run()).state,'finished');
  await intact();
});

test('目录已放好后进程中断，重启按目录身份接续，登记落盘后再次中断也能恢复', async t => {
  const { create, original, target, plan, intact } = await setup(t);
  let interrupted;
  const a = create({ probe: async () => {
    interrupted = await fs.readFile(plan);
    throw Error('试启动失败');
  } });
  a.schedule([original], target);
  const failed = await a.run();
  assert.equal(failed.state, 'failed');
  assert.match(failed.tools[0].reason,/试启动失败/);
  await fs.writeFile(plan,interrupted);
  assert.equal((await create().run()).state, 'finished');
  const installed = path.join(target, 'installed.json');
  const before = await fs.readFile(installed);
  await fs.writeFile(plan,interrupted);
  assert.equal((await create({probe: () => assert.fail('不应重复登记')}).run()).state,'finished');
  assert.deepEqual(await fs.readFile(installed),before);
  await fs.writeFile(plan,interrupted);
  await fs.writeFile(path.join(target,'node','22','node.exe'),'change');
  assert.equal((await create().run()).state,'failed');
  await intact();
});

test('仅勾下次启动时才接着搬在用工具，切换前重新检查忙碌状态', async t => {
  const { create, original, target, env, intact } = await setup(t);
  const busy = async () => [{ id: 'node', busy: true }];
  const first = create({ usage: busy });
  first.schedule([original],target);
  assert.equal((await first.run()).tools[0].phase,'skipped');
  assert.equal((await create().run()).tools[0].phase,'skipped');
  let checks = 0;
  const second = create({ usage: async () => [{ id:'node',busy:++checks > 1 }] });
  second.schedule([original],target,true);
  assert.equal((await second.run()).tools[0].phase,'deferred');
  assert.equal(registry.managed('node',env),null);
  assert.equal((await create().run()).tools[0].phase,'registered');
  await intact();
});

test('目标盘复查失败、旧根失效、登记被改动时不切换', async t => {
  const { create, original, target, env, dir } = await setup(t);
  create().schedule([original],target);
  await assert.rejects(create({checkVolume: async () => {throw Error('不再是固定盘');}}).run(),/固定盘/);
  assert.equal((await create({roots:()=>[target]}).run()).state,'failed');
  create().schedule([original],target);
  await fs.appendFile(path.join(dir,'node.exe'),'new version');
  assert.equal((await create().run()).state,'failed');
  assert.equal(registry.managed('node',env),null);
});

test('并发拒绝重复启动，取消后等待正在执行的复查退出', async t => {
  const { create, original, target, intact } = await setup(t);
  let finish;
  const blocker = new Promise(resolve => {finish = resolve;});
  const a = create({checkVolume: () => blocker});
  a.schedule([original],target);
  const task = a.run();
  await assert.rejects(a.run(), /正在搬迁/);
  a.cancel();
  assert.throws(()=>a.schedule([original],target),/正在搬迁/);
  finish({freeBytes:1e9});
  assert.equal((await task).state,'cancelled');
  await intact();
});

test('日志损坏时不覆盖、不从计划中接受任意工具或路径', async t => {
  const { create, original, plan, target, intact } = await setup(t);
  create().schedule([original],target);
  const value = JSON.parse(await fs.readFile(plan,'utf8'));
  value.tools[0].id = '../node';
  await fs.writeFile(plan,JSON.stringify(value));
  await assert.rejects(create().run(),/计划不完整/);
  assert.throws(()=>create().schedule([original],target),/计划不完整/);
  assert.deepEqual(JSON.parse(await fs.readFile(plan,'utf8')),value);
  await intact();
});
