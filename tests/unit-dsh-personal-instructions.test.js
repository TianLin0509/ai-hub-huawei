'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { sharedWorkspaceRules } = require('../core/memory-rule-files');
const { captureNativeRuleCoverage } = require('../core/native-rule-coverage');

test('DSH 用户规则只读，与共享规则及原生项目内容去重', t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(),'dsh-rules-'));
  t.after(()=>fs.rmSync(homeDir,{recursive:true,force:true}));
  const root=path.join(homeDir,'work'), cwd=path.join(root,'project');
  for (const dir of [cwd,path.join(homeDir,'.dsh'),path.join(homeDir,'.agents')])
    fs.mkdirSync(dir,{recursive:true});
  const rules=(kind='deepseek-acp')=>sharedWorkspaceRules({session:{cwd,kind},homeDir,
    workspaceService:{getWorkspaceRoot:()=>root},nativeCoverage:captureNativeRuleCoverage({cwd,kind:kind.replace(/-resume$/,'')})})
    .map(row=>row.content);
  const one=path.join(homeDir,'.dsh','AGENTS.md'),two=path.join(homeDir,'.agents','AGENTS.md');
  fs.writeFileSync(one,'first');fs.writeFileSync(two,'second');
  assert.deepEqual(rules(),['first','second']);
  assert.deepEqual(rules('codex'),[]);
  fs.writeFileSync(path.join(root,'AGENTS.md'),'first');
  fs.writeFileSync(path.join(cwd,'AGENTS.md'),'second');
  assert.deepEqual(rules('deepseek-acp-resume'),['first']);
  assert.equal(fs.readFileSync(one,'utf8'),'first');
  assert.equal(fs.readFileSync(two,'utf8'),'second');
});

test('单份个人规则过大不影响另一份和发送，已同步的基础规则不重复', t => {
  const homeDir=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-personal-'));
  t.after(()=>fs.rmSync(homeDir,{recursive:true,force:true}));
  const isolated=path.join(homeDir,'isolated');
  for(const dir of [isolated,path.join(homeDir,'.agents'),path.join(homeDir,'.dsh')])fs.mkdirSync(dir);
  const content='a'.repeat(34000), warnings=[];
  fs.writeFileSync(path.join(homeDir,'.agents','AGENTS.md'),content);
  fs.writeFileSync(path.join(homeDir,'.dsh','AGENTS.md'),'private'.repeat(10000));
  const session={cwd:homeDir,kind:'deepseek-acp'};
  const collect=()=>sharedWorkspaceRules({session,homeDir,workspaceService:{getWorkspaceRoot:()=>homeDir},
    onPersonalWarning:msg=>warnings.push(msg),
    nativeCoverage:captureNativeRuleCoverage({...session,env:{DSH_HOME:isolated}})});
  assert.deepEqual(collect().map(row=>row.content),[content]);
  assert.equal(warnings.length,1);
  assert.match(warnings[0],/\.dsh/);
  assert.doesNotMatch(warnings[0],/private/);
  fs.writeFileSync(path.join(isolated,'AGENTS.md'),content);
  assert.deepEqual(collect(),[]);
});

test('个人规则跟随文件软链接，失效链接提示一次，缺省文件不提示',t=>{
  const homeDir=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-link-'));
  t.after(()=>fs.rmSync(homeDir,{recursive:true,force:true}));
  const link=path.join(homeDir,'.dsh','AGENTS.md'),target=path.join(homeDir,'rules.md');
  fs.mkdirSync(path.dirname(link));
  fs.writeFileSync(target,'linked rule');
  try { fs.symlinkSync(target,link,'file'); }
  catch(e) {
    if(e.code!=='EPERM'||process.platform!=='win32')throw e;
    // Windows without symlink privilege: emulate the link only for this path.
    for(const name of ['lstatSync','statSync','readFileSync']){
      const original=fs[name];
      t.mock.method(fs,name,(p,...args)=>p!==link?original(p,...args):
        name==='lstatSync'?{isFile:()=>false,isSymbolicLink:()=>true}:original(target,...args));
    }
  }
  const warnings=[];
  const collect=()=>sharedWorkspaceRules({session:{cwd:homeDir,kind:'deepseek-acp'},homeDir,
    workspaceService:{getWorkspaceRoot:()=>homeDir},onPersonalWarning:m=>warnings.push(m)});
  assert.deepEqual(collect(),[{path:link,content:'linked rule'}]);
  assert.deepEqual(warnings,[]);
  fs.unlinkSync(target);
  assert.deepEqual(collect(),[]);
  assert.equal(warnings.length,1);
  assert.match(warnings[0],/\.dsh/);
  assert.match(warnings[0],/链接目标不存在/);
});

test('大规则不阻断提问，跨会话逐文件提示一次，恢复后可再次提示',async t=>{
  const {HubMemoryService}=require('../core/hub-memory-service');
  const {createNoticeGate}=require('../core/notice-gate');
  const gate=createNoticeGate({});
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-warn-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const paths=['.dsh','.agents'].map(dir=>path.join(root,dir,'AGENTS.md'));
  const big='x'.repeat(65537);
  for(const file of paths){fs.mkdirSync(path.dirname(file));fs.writeFileSync(file,big);}
  const notices=[], sessions=new Map();
  const svc=new HubMemoryService({homeDir:root,dataDir:root,workspaceService:{getWorkspaceRoot:()=>root},
    sessionManager:{sessions,getSession:id=>sessions.get(id),emit:(event,n)=>{
      if(event==='session-notice'&&gate.decide(n).show)notices.push(n);
    }}});
  const send=async id=>{
    sessions.set(id,{id,kind:'deepseek-acp',cwd:root});
    assert.equal(await svc.withWorkspaceRules(id,'继续','deepseek-acp',{},text=>text),'继续');
  };
  await send('a');await send('b');
  assert.deepEqual(notices.map(n=>n.sessionId),['a','a']);
  fs.unlinkSync(paths[0]);await send('c');
  fs.writeFileSync(paths[0],big);await send('d');
  assert.deepEqual(notices.map(n=>n.sessionId),['a','a','d']);
});
