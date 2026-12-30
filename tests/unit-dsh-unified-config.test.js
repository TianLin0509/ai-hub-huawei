'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');

test('统一入口默认开启，保存关闭并重新加载后仍关闭',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-setting-'));
  const old=process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR=dir;
  t.after(()=>{
    if(old===undefined)delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR=old;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const config=require('../core/hub-config');
  assert.equal(config.getConfigPath(),path.join(dir,'config.json'));
  assert.equal(config.getConfig().unifiedTools,true);
  config.saveConfig({unifiedTools:false});
  config.clearConfigCache();
  assert.equal(config.getConfig().unifiedTools,false);
});
