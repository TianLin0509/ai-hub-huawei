'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {grouped,createUnifiedPanel}=require('../renderer/unified-tools-panel');
const esc=value=>String(value).replace(/</g,'&lt;').replace(/"/g,'&quot;');
test('异常原因放在工具名称下，按行展开修复提示，关闭后不改变工具状态',async()=>{
  const panel=createUnifiedPanel({esc,render(){},active:()=>true,ipcRenderer:{
    async invoke(){return {ok:true,data:{rows:[row('broken','claude',[],{reason:'原配置已停用'})]}};}
  }});
  await panel.load();
  const draw=()=>panel.view({},760,false);
  assert.match(draw(),/broken<\/b><small class="ut-warning"/);
  assert.match(draw(),/data-ut-repair="0"/);
  panel.click({dataset:{utRepair:'0'}});
  assert.match(draw(),/在 Claude 中启用此工具/);
  panel.click({dataset:{utRepair:'0'}});
  assert.doesNotMatch(draw(),/在 Claude 中启用此工具/);
});
const row=(name,source,agents=[],extra={})=>({name,source,agents,enabled:true,...extra});
test('资源页把刷新放在我装的标题行，独立窗口沿用原有刷新',async()=>{
  const panel=createUnifiedPanel({esc,render(){},active:()=>true,ipcRenderer:{
    async invoke(){return {ok:true,data:{rows:[]}};}
  }});
  await panel.load();
  assert.match(panel.view({},760,false,true),/class="ut-head".*data-cp-action="refresh" >刷新/);
  assert.match(panel.view({},760,true,true),/data-cp-action="refresh" disabled/);
  assert.doesNotMatch(panel.view({},760,false),/data-cp-action="refresh"/);
});
test('可从 DSH 批量导入到 Claude，保留之前停用的选择',async()=>{
  const calls=[];
  const data={rows:[row('native','dsh',['dsh']),row('skip','dsh',[],{assigned:true})]};
  const panel=createUnifiedPanel({esc,render(){},active:()=>true,ipcRenderer:{
    async invoke(name,params){if(params)calls.push(params);return {ok:true,data};}
  }});
  await panel.load();
  panel.click({dataset:{utImport:''}});
  assert.match(panel.view({},900,false),/data-ut-target/);
  panel.input({dataset:{utTarget:''},value:'claude'});
  assert.match(panel.view({},900,false),/从 DSH 导入 1 个/);
  panel.click({dataset:{utBatch:'dsh'}});
  assert.deepEqual(calls,[{agent:'claude',changes:[{source:'dsh',name:'native',enabled:true}]}]);
});
const data={rows:[row('Demo','dsh',['dsh']),row('DEMO','codex'),row('second','claude'),
  row('skip','claude',[],{assigned:true}),row('restricted','claude',[],{reason:'暂不支持'}),
  row('<script>','codex')]};
const catalog={rows:[{type:'skill',name:'guide',agents:['deepseek-acp'],id:'item'}]};

test('入口关闭不再读取个人工具，重新打开恢复清单',async()=>{
  let enabled=false,scans=0;
  const panel=createUnifiedPanel({esc,render(){},active:()=>true,ipcRenderer:{
    async invoke(name,params){
      if(name==='capabilities:unified-toggle')enabled=params.enabled;
      if(name==='capabilities:unified-mcp-preview'){scans++;return {ok:true,data};}
      return {ok:true,data:{enabled}};
    }
  }});
  await panel.load();
  assert.equal(scans,0);
  assert.match(panel.view(catalog,1000,false),/aria-checked="false"/);
  panel.click({dataset:{utToggle:''}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(scans,1);
  assert.match(panel.view(catalog,1000,false),/Demo/);
  panel.click({dataset:{utToggle:''}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(scans,1);
  assert.doesNotMatch(panel.view(catalog,1000,false),/Demo/);
});

test('同名工具一行，优先显示原生已启用来源，异常靠前',()=>{
  const rows=grouped(data,catalog);
  assert.equal(rows.length,6);
  assert.equal(rows[0].name,'restricted');
  assert.equal(rows[1].options.length,2);
  assert.equal(rows[1].source,'dsh');
  assert.deepEqual(rows.at(-1).agents,['dsh']);
});

test('批量导入跳过同名、先前停用及受限制配置，开关只提交真实目标',async()=>{
  const calls=[];
  const panel=createUnifiedPanel({esc,render(){},active:()=>true,ipcRenderer:{
    async invoke(name,params){if(params)calls.push(params);return {ok:true,data};}
  }});
  await panel.load();
  const html=panel.view(catalog,1000,false);
  assert.ok(html.includes('&lt;script>'));
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('data-ut-source'));
  panel.click({dataset:{utBatch:'claude'}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls[0],{agent:'dsh',changes:[{name:'second',source:'claude',enabled:true}]});
  panel.click({dataset:{utRow:'1',utAgent:'codex'}});
  assert.deepEqual(calls[1],{agent:'codex',changes:[{name:'Demo',source:'dsh',enabled:true}]});
});
test('登录提示只属于当前来源，缺少凭据字段时也能切换来源',async()=>{
  const rows=[row('demo','claude',[],{notice:'这个服务需要登录授权'}),row('demo','codex')];
  const panel=createUnifiedPanel({esc,render(){},active:()=>true,ipcRenderer:{
    async invoke(){return {ok:true,data:{rows}};}
  }});
  await panel.load();
  const draw=()=>panel.view({},760,false);
  assert.match(draw(),/这个服务需要登录授权/);
  assert.match(draw(),/data-ut-source="0"/);
  panel.input({dataset:{utSource:'0'},value:'codex'});
  assert.doesNotMatch(draw(),/这个服务需要登录授权/);
  panel.input({dataset:{utSource:'0'},value:'claude'});
  assert.match(draw(),/这个服务需要登录授权/);
});
