'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setRuntimeModelOptions, modelOptionsFor, clearRuntimeModelOptions } = require('../core/model-options');
const { optionsForSession } = require('../renderer/launch-model-cards');

test('自有接口菜单说明跟随 DSH 会话线路，套餐和其他 ACP 菜单不变', () => {
  const file=require.resolve('../renderer/model-ui');
  const source=require('node:fs').readFileSync(file,'utf8');
  const picker=source.slice(source.indexOf('  function renderModelPicker('),source.indexOf('  function appendBackstageModelHint('));
  const note=(kind,companyRoute)=>{
    const stop=new Error('first menu note');
    let text;
    const render=require('node:vm').runInNewContext(picker+'\nrenderModelPicker',{
      require:require('node:module').createRequire(file),
      sessions:new Map([['s',{kind,companyRoute}]]),
      sessionModelOptions:()=>[{id:'demo',route:'own'}],
      modelSwitchStrategy:()=> 'acp-native',canSwitchInSession:()=>true,
      menuNote(_menu,line){text=line;throw stop;}
    });
    assert.throws(()=>render({},null,'s'),err=>err===stop);
    return text;
  };
  for(const kind of ['deepseek-acp','deepseek-acp-resume'])assert.match(note(kind,'api'),/自有接口/);
  assert.match(note('deepseek-acp'),/阿里云套餐/);
  assert.match(note('qwen','api'),/阿里云套餐/);
});

test('DSH 先按线路保留同名模型，再按当前会话筛选', t => {
  const catalog = [
    { id:'demo', route:'gateway' },
    { id:'demo', route:'gateway', gatewayId:'default' },
    { id:'demo', route:'gateway', gatewayId:'second' },
    { id:'demo', route:'own' }, { id:'DEMO', route:'own' },
    { id:'demo', route:'company' }
  ];
  for (const kind of ['deepseek-acp','codex','codeagent']) {
    t.after(() => clearRuntimeModelOptions(kind));
    setRuntimeModelOptions(kind, catalog);
  }
  const models = modelOptionsFor('deepseek-acp-resume');
  assert.deepEqual(optionsForSession(models,{companyRoute:'api'}).map(m=>m.id), ['demo']);
  assert.equal(models.length,4);
  assert.deepEqual(optionsForSession(models,{companyRoute:'proxy', companyUpstream:'gateway',
    companyGatewayId:'second'}).map(m=>m.gatewayId), ['second']);
  assert.equal(modelOptionsFor('codex').length,1);
  assert.equal(modelOptionsFor('codeagent').length,1);
});
