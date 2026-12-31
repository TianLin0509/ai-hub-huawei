'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const proxy=require('../core/company-model-proxy');
const catalog=require('../core/company-proxy/model-catalog.cjs');
const {AcpSession}=require('../core/acp-session');

test('DSH 只使用当前上游明确声明的图片能力，同名自有接口不继承',t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-image-'));
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
  proxy.ensureEndpoint(dataDir,{preferredPort:18998});
  const models=[{id:'probe-vision',textOnly:false},{id:'probe-text',textOnly:true},{id:'probe-legacy'}];
  catalog.writeCache(dataDir,{schema:1,accounts:{personal:{models}}});
  const route=proxy.dshRoute({dataDir,sessionId:'probe',model:'probe-vision'});
  const input=id=>route.providerConfig.models.find(m=>m.id===id).input;
  const {dshImageModels}=require('../core/acp-profiles');
  assert.deepEqual(dshImageModels(route),['probe-vision']);
  assert.deepEqual(dshImageModels({...route,own:true}),[]);
  assert.deepEqual(dshImageModels(route,'gateway'),[]);
  assert.deepEqual(input('probe-vision'),['text','image']);
  assert.deepEqual(input('probe-text'),['text']);
  assert.equal(input('probe-legacy'),undefined);
  const own=proxy.dshOwnRoute({dataDir,baseURL:'http://127.0.0.1:1/v1',model:'probe-vision',modelList:['probe-vision']});
  assert.equal(own.providerConfig.models[0].input,undefined);
});

test('连接支持图片时仍按本轮模型判断，纯文本和未知模型只转发原文',()=>{
  const options={dshImageModels:['probe-vision']};
  const capabilities={promptCapabilities:{image:true}};
  const image={type:'image',url:'data:image/png;base64,aW1n'};
  const plan=model=>AcpSession.prototype._planAttachments.call({options,capabilities,imageModel:model},'原文',{attachments:[image]});
  assert.deepEqual(plan('probe-vision').attachments,[image]);
  assert.deepEqual(plan('probe-text').attachments,[]);
  assert.deepEqual(plan('unknown').attachments,[]);
  assert.equal(plan('probe-text').imageNote,'');
  capabilities.promptCapabilities.image=false;
  assert.deepEqual(plan('probe-vision').attachments,[]);
});
