'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const { HubMemoryService }=require('../core/hub-memory-service');
function fixture(t){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-project-rsi-'));
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
  const root=path.join(dataDir,'main'),cwd=path.join(dataDir,'branch');
  const admin=path.join(root,'.git','worktrees','linked');
  fs.mkdirSync(admin,{recursive:true});fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(admin,'commondir'),'../..\n');
  fs.writeFileSync(path.join(admin,'gitdir'),path.join(cwd,'.git')+'\n');
  fs.writeFileSync(path.join(cwd,'.git'),'gitdir: '+admin+'\n');
  const s={id:'lab',kind:'claude',cwd,ccSessionId:'native',contextUsed:100};
  const svc=new HubMemoryService({dataDir,homeDir:dataDir,sessionManager:{getSession:()=>s}});
  const submit=(id,prompt='Q')=>svc.withIndex(s.id,prompt,s.kind,{clientSubmissionId:id},async text=>{
    svc.confirmSend({sessionId:s.id,text});return text;
  });
  return {root,cwd,svc,s,submit};
}
test('index sends never enumerate other checkouts but history search still can',async t=>{
  const {svc,s,root,cwd,submit}=fixture(t);
  const read=fs.readdirSync;let calls=0;
  t.mock.method(fs,'readdirSync',function(dir,...args){if(path.basename(dir)==='worktrees')calls++;return read.call(this,dir,...args)});
  for(const kind of ['codeagent','claude','deepseek-acp','codex','pi','qwen','kimi','opencode','hermes']){
    s.kind=kind;
    assert.equal(await submit('first-'+kind),'Q');
  }
  assert.equal(calls,0);
  const p=svc.project(cwd);
  assert.equal(calls,1);assert.equal(p.cwd,root);assert.ok(p.roots.includes(cwd));
  assert.equal(p.id,svc.project(root).id);
});
test('index follows the live project pointer and still deduplicates, retries and resends on compaction',async t=>{
  const {svc,s,cwd,submit}=fixture(t);
  const p=svc.project(cwd);
  const put=(v,body)=>{
    fs.mkdirSync(path.join(p.dir,'versions',v),{recursive:true});
    fs.writeFileSync(path.join(p.dir,'versions',v,'DREAM_INDEX.md'),body);
    fs.writeFileSync(path.join(p.dir,'current.json'),JSON.stringify({version:v}));
  };
  put('one','FIRST_INDEX');
  const first=await submit('a');
  assert.match(first,/FIRST_INDEX/);assert.equal(await submit('b'),'Q');
  put('two','SECOND_INDEX');
  assert.equal(await submit('a'),first);
  await assert.rejects(submit('a','changed'),/消息已变化/);
  assert.match(await submit('c'),/SECOND_INDEX/);
  s.contextUsed=90000;assert.equal(await submit('d'),'Q');
  s.contextUsed=100;assert.match(await submit('e'),/SECOND_INDEX/);
  put('three','*'.repeat(16001));await assert.rejects(submit('f'),/超过上下文/);
  fs.writeFileSync(path.join(p.dir,'current.json'),JSON.stringify({version:'../bad'}));
  await assert.rejects(submit('g'),/记忆版本无效/);
  assert.equal(await submit('slash','/help'),'/help');
});
