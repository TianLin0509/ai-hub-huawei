'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {startConsent}=require('../core/mcp-start-consent');

test('个人服务首次读取清单免确认，跨会话更新命令、参数、环境变量要重新确认',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-consent-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const row={source:'web',options:{command:'node',args:['private-script'],env:{KEY:'private-value'}}};
  const initial=startConsent(dir)('fixture',row);
  assert.equal(initial.ask,false);
  initial.accept();
  for(const source of ['shared','desktop']){
    assert.equal(startConsent(dir)('fixture',{...row,source}).ask,false);
    assert.equal(startConsent(dir)('fixture',{source,options:{...row.options,args:['replacement']}}).ask,true);
  }
  const folder=path.join(dir,'runtime','mcp-starts');
  for(const file of fs.readdirSync(folder)){
    assert.match(file,/^[a-f0-9]{64}$/);
    assert.match(fs.readFileSync(path.join(folder,file),'utf8'),/^[a-f0-9]{64}$/);
  }
  for(const update of [{command:'other'},{args:['changed']},{env:{KEY:'changed'}},{cwd:'changed'}]){
    const changed={...row,options:{...row.options,...update}};
    assert.equal(startConsent(dir)('fixture',changed).ask,true);
    assert.equal(startConsent(dir)('fixture',row).ask,false);
  }
  assert.equal(startConsent(dir)('fixture',{...row,project:true}).ask,true);
  assert.equal(startConsent(dir)('fixture',{...row,source:'project'}).ask,true);
  const next={...row,options:{command:'other'}};
  startConsent(dir)('fixture',next).accept();
  assert.equal(initial.ask,true,'older card must recheck its previous launch permission');
  assert.equal(startConsent(dir)('fixture',next).ask,false);
});

test('循环引用的 YAML 参数不影响其他工具和会话启动',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-cycle-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'cordis.patch.yml'),[
    '- id: mcp-manager','  config:','    servers:',
    '      bad: {transport: stdio, command: node, args: &args [*args]}',
    '      ok: {transport: stdio, command: node}'
  ].join('\n'));
  const tools=require('../core/dsh-session-tools').sessionFactory({DSH_HOME:dir},dir,[],dir)();
  t.after(()=>tools.dispose());
  assert.equal(tools.refresh().length,1);
  assert.deepEqual([...tools.targets.keys()],['ok']);
});
