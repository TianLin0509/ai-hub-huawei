'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs'),os=require('node:os');
const {run}=require('../core/feature-agent-run');
function fixture(t) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-feature-probe-'));
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
  const exe=path.join(dataDir,'test.exe');
  fs.writeFileSync(exe,'v1');
  const calls=[];
  let help={code:0,stdout:'-p --print --model --tools <tools> --permission-mode --strict-mcp-config --no-session-persistence --max-turns'};
  const runOnce=async spec=>{
    calls.push(spec);
    if (spec.args.includes('--help')) return help;
    return {code:0,stdout:'ok'};
  };
  return {calls,exe,setHelp:h=>{help=h},probes:()=>calls.filter(s=>s.args.includes('--help')).length,
    invoke:(kind,over={},model='model-a')=>run({kind,model},'question',{dataDir,findCommand:()=>exe,runOnce,env:{CODEX_HOME:dataDir},...over})};
}
test('Codex executes only the actual read-only command and respects pre-cancellation',async t=>{
  const f=fixture(t);
  assert.equal(await f.invoke('codex'),'ok');
  assert.equal(f.calls.length,1);
  const args=f.calls[0].args;
  assert.equal(args[args.indexOf('--model')+1],'model-a');
  assert.equal(args[args.indexOf('--sandbox')+1],'read-only');
  assert.ok(args.includes('--ephemeral'));
  const c=new AbortController();c.abort();
  await assert.rejects(f.invoke('codex',{signal:c.signal}),/取消/);
  assert.equal(f.calls.length,1);
});
test('feature runs reuse only flags of an unchanged binary and environment, never model or arguments',async t=>{
  const f=fixture(t);
  await f.invoke('claude');
  await f.invoke('claude',{},'model-b');
  assert.equal(f.probes(),1);
  for(const [i,model] of [[1,'model-a'],[2,'model-b']]){
    const args=f.calls[i].args;
    assert.equal(args[args.indexOf('--tools')+1],'');
    assert.equal(args[args.indexOf('--model')+1],model);
    assert.ok(args.includes('--strict-mcp-config'));
  }
  await f.invoke('claude',{env:{CLAUDE_CONFIG_DIR:'alternate'}});
  assert.equal(f.probes(),2);
  fs.appendFileSync(f.exe,'upgraded');
  f.setHelp({code:0,stdout:'-p --print'});
  await assert.rejects(f.invoke('claude',{env:{CLAUDE_CONFIG_DIR:'alternate'}}),/不能关闭工具/);
  assert.equal(f.probes(),3);
  assert.deepEqual(f.calls.at(-1).args,['--help']);
});
test('failed, incomplete and cancelled probes never suppress a new check',async t=>{
  const f=fixture(t);
  for(const help of [{code:1,stderr:'unavailable'},{code:0,stdout:'-p'},{aborted:true,stdout:'-p --tools'}]){
    f.setHelp(help);await assert.rejects(f.invoke('claude'),/不能关闭工具|已取消/);
  }
  f.setHelp({code:0,stdout:'-p --tools'});
  await f.invoke('claude'); await f.invoke('claude');
  assert.equal(f.probes(),4);
  const c=new AbortController();c.abort();
  await assert.rejects(f.invoke('claude',{signal:c.signal}),/已取消/);
  assert.equal(f.calls.length,6);
  for(let i=0;i<2;i++)await f.invoke('claude',{findCommand:()=>path.join(path.dirname(f.exe),'wrapper.cmd')});
  assert.equal(f.probes(),6);
});
