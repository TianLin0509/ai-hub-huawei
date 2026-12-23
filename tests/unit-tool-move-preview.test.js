'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createMovePreview } = require('../core/cli-tools/move-preview');
const { READY_MARK } = require('../core/cli-tools/installer');
const registry = require('../core/cli-tools/registry');
const work = require('../core/work-file-root');

async function setup(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(),'mv-'));
  t.after(() => fs.rm(base, {recursive:true,force:true}));
  work.configure();
  const env = { CLAUDE_HUB_DATA_DIR: path.join(base,'home') };
  const root = registry.defaultToolsRoot(env);
  const dest = path.join(base, 'next');
  const tools = {};
  for (const id of ['git','node']) {
    const record = { version:'22', dir:id+'/22', bin:id+'.exe', sha256:'b'.repeat(64) };
    const dir = path.join(root, record.dir);
    await fs.mkdir(dir, {recursive:true});
    await fs.writeFile(path.join(dir,READY_MARK),JSON.stringify({id,version:'22',sha256:record.sha256}));
    await fs.writeFile(path.join(dir,record.bin), 'program');
    tools[id] = record;
  }
  registry.writeInstalled(root,{tools});
  const scheduled=[];
  const volume = {freeBytes:1e9};
  const opts = { env, rootOptions:{protectedDirs:[env.CLAUDE_HUB_DATA_DIR]},
    plan:{ schedule(items,target,retry) {scheduled.push({ids:items.map(t=>t.id),target,retry});},canResume:()=>false },
    checkVolume:async () => volume,
    usage:async items=>items.map(t=>({id:t.id,busy:t.id==='git',sessions:t.id==='git'?['周报整理']:[],programs:[]})) };
  const api = createMovePreview(opts);
  return { api,opts,volume,base,root,dest,scheduled };
}
test('不碰目标和个人目录，按使用状态列出工具、关联会话、时间和空间', async t => {
  const { api,dest,scheduled } = await setup(t);
  const p = await api.preview(dest);
  assert.ok(p.now.bytes>0 && p.all.bytes>p.now.bytes && p.now.seconds>0);
  assert.equal(p.freeBytes,1e9);
  assert.deepEqual(p.tools.find(x=>x.id==='git').sessions,['周报整理']);
  assert.ok(!JSON.stringify(p).includes('sha256'));
  await assert.rejects(fs.stat(dest),{code:'ENOENT'});
  const schedule=await api.confirm({token:p.token,items:['git']},dest);
  assert.deepEqual(scheduled,[]);
  schedule();
  assert.deepEqual(scheduled,[{ids:['node'],target:path.join(dest,'tools'),retry:false}]);
  assert.throws(schedule,/过期/);
});

test('勾选延后搬迁的工具也算空间，保存时再查可用容量', async t => {
  const {api,volume,dest,scheduled}=await setup(t);
  const p=await api.preview(dest);
  volume.freeBytes=p.all.bytes+255*1024*1024;
  await assert.rejects(api.confirm({token:p.token,retryBusy:true},dest),/空间不足/);
  volume.freeBytes=p.all.bytes+320*1024*1024;
  (await api.confirm({token:p.token,retryBusy:true},dest))();
  assert.deepEqual(scheduled[0].ids.sort(),['git','node']);
  assert.equal(scheduled[0].retry,true);
});

test('搬完后目标空间不足或只读，重启保留可执行工具的读取路径，不再向该盘写入', async t => {
  const {root,dest,opts:{env}}=await setup(t);
  t.after(()=>work.configure());
  const target=path.join(dest,'tools');
  await fs.mkdir(dest);
  await fs.rename(root,target);
  const io = require('node:fs');
  for (const fsModule of [
    {...io,statfsSync:()=>({bsize:1048576,bavail:100})},
    {...io,writeFileSync(){throw Object.assign(Error('只读'),{code:'EROFS'});}}
  ]) {
    work.configureAtStartup(dest,[],{fsModule});
    assert.equal(work.current(),'');
    assert.equal(registry.toolsRoot(env),root);
    assert.equal(registry.managed('node',env)?.dir,path.join(target,'node','22'));
    assert.deepEqual(work.previousDirectories('transcripts',null),[]);
  }
  work.configure();
  assert.equal(registry.managed('node',env),null);
});

test('目录变更或取消预览后旧回执不能创建计划，保护目录不能作为目标', async t => {
  const {api,dest,base,root,scheduled}=await setup(t);
  const p=await api.preview(dest);
  await assert.rejects(api.confirm(p,path.join(base,'different')),/已变化/);
  const schedule=await api.confirm(p,dest);
  api.cancel();
  assert.throws(schedule,/过期/);
  await assert.rejects(api.preview(root),/数据目录/);
  await assert.rejects(api.preview(path.join(base,'x'.repeat(95))),/路径过长/);
  assert.deepEqual(scheduled,[]);
});

test('不覆盖目标同名目录，不搬夹有登录文件的整项', async t => {
  const {api,dest,root}=await setup(t);
  await fs.mkdir(path.join(dest,'tools','git'),{recursive:true});
  await fs.writeFile(path.join(root,'node','22','auth.json'),'{}');
  const p=await api.preview(dest);
  assert.deepEqual(p.tools,[]);
  assert.equal(p.skipped.length,2);
  assert.match(p.skipped.find(x=>x.id==='git').reason,/同名/);
  assert.match(p.skipped.find(x=>x.id==='node').reason,/个人配置/);
  await assert.rejects(api.confirm(p,dest),/没有可以/);
});

test('过期扫描不抢回最新选择，盘类型无法确认时不创建计划', async t => {
  const {opts,dest}=await setup(t);
  let release;
  const api=createMovePreview({...opts,checkVolume:()=>new Promise(resolve=>{release=resolve;})});
  const first=api.preview(dest);
  api.cancel();
  release({freeBytes:1e9});
  await assert.rejects(first,{name:'AbortError'});
  const bad=createMovePreview({...opts,checkVolume:async()=>{throw Error('非固定盘');}});
  await assert.rejects(bad.preview(dest),/非固定盘/);
});
