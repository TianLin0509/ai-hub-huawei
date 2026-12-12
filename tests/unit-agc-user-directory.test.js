'use strict';
// #2242。只用临时目录，拒写与下载均由测试替身返回。命令路径由产品本身查找。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { AgcInstaller } = require('../core/skill-plaza/agentcenter-cloud');
const denied = { code: 1, err:'npm error code EPERM\nnpm error syscall mkdir\nnpm error path C:/private/node_modules/@aimarket\nnpm error A complete log is at C:/private/npm-cache/_logs/example.log' };
function setup(t, options={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-agc-test-'));
  t.after(()=>{ if(path.dirname(root)===path.resolve(os.tmpdir()) && path.basename(root).startsWith('hub-agc-test-')) fs.rmSync(root,{recursive:true,force:true}); });
  const dataDir=path.join(root,'本机 Hub');
  const env={ PATH:root, npm_config_prefix:path.join(root,'old'), NODE_EXTRA_CA_CERTS:'unchanged' };
  const calls=[];
  let bin;
  const opts={dataDir, env, domain:()=> 'example.com', refreshNodeDirs:async()=>{}, findNpm:()=> 'npm.cmd', findAgc:()=>'', nodeDir:()=>root,
    run:async(command,args,req)=>{
      calls.push({command,args,...req});
      if(calls.length===1) return options.failure || denied;
      if(calls.length>2) throw Error('不应重复尝试');
      const prefix=req.env.NPM_CONFIG_PREFIX;
      assert.ok(prefix && path.relative(dataDir,prefix).split(path.sep)[0] !== '..');
      assert.notEqual(prefix,dataDir);
      const dir=process.platform==='win32'?prefix:path.join(prefix,'bin');
      fs.mkdirSync(dir,{recursive:true});
      bin=path.join(dir,process.platform==='win32'?'agentcenter.cmd':'agentcenter');
      if(!options.noBin) fs.writeFileSync(bin,'');
      return options.final || {code:0};
    }};
  return {root,opts,calls,bin:()=>bin};
}
test('官方市场组件写入受拒：同批切到 Hub 用户目录一次，重启也能复用，不改用户的 npm 或证书设置', async t=>{
  const {root,opts,calls,bin}=setup(t);
  const a=new AgcInstaller(opts);
  const pair=await Promise.all([a.setup(),a.setup()]);
  assert.deepEqual(pair,[{ok:true},{ok:true}]);
  assert.equal(calls.length,2);
  assert.equal(calls[0].command,calls[1].command);
  assert.deepEqual(calls[0].args,calls[1].args);
  assert.equal(opts.env.npm_config_prefix,path.join(root,'old'));
  assert.equal(opts.env.NPM_CONFIG_PREFIX,undefined);
  assert.equal(calls[1].env.npm_config_prefix,undefined);
  assert.equal(calls[1].env.NODE_EXTRA_CA_CERTS,'unchanged');
  assert.equal(calls[1].env.NODE_USE_SYSTEM_CA,'1');
  assert.ok(calls[1].timeoutMs>0 && calls[1].timeoutMs<=calls[0].timeoutMs);
  assert.equal(a.find(),bin());
  const restarted=new AgcInstaller(opts);
  assert.equal(restarted.present(),true);
  assert.deepEqual(await restarted.setup(),{ok:true});
  assert.equal(calls.length,2);
});
test('旧版 npm 拒绝改名可以恢复，用户已有工具直接复用', async t=>{
  const {opts,calls}=setup(t,{failure:{code:1,err:'npm ERR! code EACCES\nnpm ERR! syscall rename'}});
  assert.ok((await new AgcInstaller({...opts,findAgc:()=> 'already-installed'}).setup()).ok);
  assert.equal(calls.length,0);
  assert.ok((await new AgcInstaller(opts).setup()).ok);
  assert.equal(calls.length,2);
});
test('权限之外以及启动程序、只读配置、未知用途的拒绝均保留原提示，不改目录重试',async t=>{
  for(const err of ['npm error code E403','npm error code ETIMEDOUT','npm error code EINTEGRITY','npm error code EPERM\nnpm error syscall spawn','npm error code EPERM\nnpm error syscall open\nnpm error path C:/private/.npmrc','npm error code EPERM\nnpm error syscall unlink\nnpm error path C:/private/npm-cache/log','npm error code EPERM','spawn npm.cmd EPERM']){
    const {opts,calls}=setup(t,{failure:{code:1,err}});
    const r=await new AgcInstaller(opts).setup();
    assert.equal(r.ok,false);
    assert.doesNotMatch(r.error,/private|npm-cache/);
    assert.equal(calls.length,1,err);
  }
});
test('用户目录首装失败、遗留半成品或缺命令都不得误报成功', async t=>{
  for(const option of [{final:{code:1,err:'npm error code ENOSPC\nnpm error path C:/private'}},{noBin:true}]){
    const {opts,calls}=setup(t,option);
    const r=await new AgcInstaller(opts).setup();
    assert.equal(calls.length,2);
    assert.equal(r.ok,false);
    assert.doesNotMatch(r.error,/private/);
    if(option.final)assert.match(r.error,/ENOSPC/);
    assert.equal(new AgcInstaller(opts).present(),false);
  }
});
