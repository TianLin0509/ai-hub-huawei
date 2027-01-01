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
