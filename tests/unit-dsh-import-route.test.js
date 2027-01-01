'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-import-'));
  t.after(() => fs.rmSync(home, { recursive:true, force:true }));
  const env = { DSH_HOME:home };
  let reads = 0;
  Object.defineProperty(env,'TEST_KEY',{ get() { reads++; return 'fixture-only'; } });
  const p = { api:'openai-completions', baseURL:'http://127.0.0.1:1234/v1', apiKeyEnv:'TEST_KEY', models:[{id:'a'},{id:'b'}] };
  const write = () => fs.writeFileSync(path.join(home,'cordis.patch.yml'), JSON.stringify([
    { id:'llm-pi-ai',config:{providers:{custom:p}} },
    { id:'agent-default-model',config:{provider:'custom',model:'b'} }
  ]));
  write();
  return { env,p,write,reads:()=>reads,home,route:require('../core/dsh-import-route') };
}
test('DSH 导入只在确认后读指定 Key，不回写原配置', t => {
  const {env,home,route,reads} = fixture(t);
  const read = () => fs.readFileSync(path.join(home,'cordis.patch.yml'),'utf8');
  const original = read();
  assert.equal(route.available({},env),true);
  const preview = route.preview(env);
  assert.equal(preview.model,'b');
  assert.equal(JSON.stringify(preview).includes('fixture-only'),false);
  assert.equal(reads(),0);
  const value = route.request({},preview,env);
  assert.equal(value.apiKey,'fixture-only');
  assert.deepEqual(value.models,['a','b']);
  assert.equal(reads(),1);
  assert.equal(read(),original);
});
test('DSH 里只配过 MCP、没有可用接口时，不显示导入入口，也不读密钥', t => {
  const {env,home,route,reads} = fixture(t);
  fs.writeFileSync(path.join(home,'cordis.patch.yml'), JSON.stringify([{ insert:[{ id:'mcp-demo',config:{} }] }]));
  assert.equal(route.available({},env),false);
  assert.equal(reads(),0);
});
test('带服务前缀的地址从预览、保存到 DSH 会话保持一致', t => {
  const {route,env,p,write,reads}=fixture(t);
  for (const address of ['https://api.example/team/v1','https://api.example/custom/models']) {
    p.baseURL=address;
    write();
    const preview=route.preview(env);
    assert.equal(preview.baseURL,address);
    const raw=route.importSettings({},preview,env);
    const own=require('../core/company-api-config').ownConnection(raw,'deepseek-acp');
    assert.equal(own.baseURL,address);
    assert.equal(require('../core/company-model-proxy').dshOwnRoute(own).providerConfig.baseURL,address);
  }
  const count=reads();
  for (const suffix of ['?auth=fixture','#fragment','?','#']) {
    p.baseURL='https://api.example/team/v1'+suffix;
    write();
    assert.throws(()=>route.preview(env));
  }
  assert.equal(reads(),count);
});
test('配置变化、已有接口和非密钥变量不会读取或覆盖凭据', t => {
  const {route,env,p,write,reads} = fixture(t);
  const before = route.preview(env);
  for (const companyApi of [{baseURL:'https://existing.example'}, {backend:'proxy',own_api:{model:'a'}}]) {
    const raw = {acp:{companyApi}};
    assert.equal(route.available(raw,env),false);
    assert.throws(()=>route.request(raw,before,env));
  }
  p.baseURL='https://other.example/v1'; write();
  assert.throws(()=>route.request({},before,env));
  for (const patch of [{apiKeyEnv:'PATH'},{apiKeyEnv:'TEST_KEY',baseURL:'http://external.example/v1'},{baseURL:'https://user:pass@example.org/v1'}]) {
    Object.assign(p,patch); write(); assert.throws(()=>route.preview(env));
  }
  assert.equal(reads(),0);
});
test('DSH 托管凭据优先于环境，损坏时不改用环境中的同名 Key', t => {
  const {route,env,home,reads} = fixture(t);
  const file=path.join(home,'.credentials.yaml');
  fs.writeFileSync(file,'version: 1\nrefs:\n  TEST_KEY: stored-fixture');
  const view=route.preview(env);
  assert.equal(route.request({},view,env).apiKey,'stored-fixture');
  fs.writeFileSync(file,'[');
  assert.throws(()=>route.request({},view,env));
  assert.equal(reads(),0);
});

test('导入后重新读取目录及切回公司模型均不把 DSH 密钥迁移为共享来源', t => {
  const {route,env} = fixture(t);
  const api = require('../core/company-api-config');
  const { configCandidates } = require('../core/api-sources');
  const raw = route.importSettings({},route.preview(env),env);
  assert.equal(raw.acp.companyApi.model,'b');
  assert.equal(api.ownConnection(raw,'deepseek-acp').apiKey,'fixture-only');
  assert.deepEqual(configCandidates(raw),[]);
  const config = { companyCli:true, dshBackend:'api', dshApiBaseUrl:'http://127.0.0.1:1234/v1',
    dshApiKey:'fixture-only', dshApiModel:'b', dshImportedOnly:true };
  assert.equal(require('../core/hub-route-proxy').usesCompanyLine('opencode',{},config),true);
  assert.equal(require('../core/opencode-cli-profile').availableRoutes(config,{}, {dataDir:env.DSH_HOME}).some(r=>r.own),false);
  const stashed = api.withSettings(raw,{kind:'deepseek-acp',backend:'proxy'});
  assert.deepEqual(configCandidates(stashed),[]);
  assert.equal(configCandidates({acp:{companyApi:raw.acp.companyApi}}).length,1);
});

test('既有网关、禁用补丁、保留变量与非法模型名均不可导入', t => {
  const {env,route,p,write,home,reads} = fixture(t);
  assert.equal(route.available({acp:{companyApi:{backend:'proxy',upstream:'gateway'}}},env),false);
  const file=path.join(home,'cordis.patch.yml');
  const rows=JSON.parse(fs.readFileSync(file,'utf8'));
  fs.writeFileSync(file,JSON.stringify([...rows,{id:'llm-pi-ai',disabled:true}]));
  assert.throws(()=>route.preview(env));
  p.apiKeyEnv='AI_HUB_OPENCODE_OWN_KEY';write();
  assert.throws(()=>route.preview(env));
  p.apiKeyEnv='TEST_KEY';p.models[0].id='_invalid';write();
  assert.throws(()=>route.preview(env));
  assert.equal(reads(),0);
});

test('免费领取失败仍能预览并导入，导入后刷新失败也不自动改用网关', async () => {
  const src = fs.readFileSync(require.resolve('../renderer/launch-f1'),'utf8');
  const part = (a,b) => src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));
  const state = {connStatus:{claim:{phase:'bad',error:'fixture'}}};
  const status = {dataset:{}};
  const snap = {kind:'deepseek-acp',modelCards:true,modelState:'suggest',dshNeedsConnection:true,dshImportAvailable:true};
  let claims = 0;
  const context = {state,status,snap,notes:{children:[]}, event:{detail:1},coding:false,
    selectedButton:()=>null,dirProblem:()=>null,esc:String,t:String,
    wc:()=>({importDshRoute:async()=>({ok:true,refreshFailed:true})}),setNotice(){},schedulePaint(){},
    history:{list:()=>[]}, storage:{}, connView:()=>({claim:()=>claims++})};
  const run = code => require('node:vm').runInNewContext(code,context);
  run(part('function paintStatus(snap)', 'async function openZone()')+';paintStatus(snap)');
  assert.match(status.innerHTML,/dsh-import/);
  assert.match(status.innerHTML,/fixture/);
  state.connStatus={};
  state.dshPreview={model:'b'};
  run("(()=>{const a='dsh-import';"+part("if (a === 'dsh-import')", "if (a === 'conn')")+'})()');
  await new Promise(resolve=>setImmediate(resolve));
  run(part('function maybeAutoClaim(', 'function setNotice(')+';maybeAutoClaim({...snap,dshImportAvailable:false})');
  assert.equal(claims,0);
});
