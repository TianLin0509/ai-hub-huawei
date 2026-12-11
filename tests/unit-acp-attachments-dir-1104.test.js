'use strict';
// Issue #1104：以 .png/.jpg 结尾的文件夹不能被当成图片附件（否则发送时 EISDIR，整条消息发不出去）。
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {imagePaths,planImages}=require('../core/acp-attachments');

function tmp(){ return fs.mkdtempSync(path.join(os.tmpdir(),'acp-1104-')); }
const caps={promptCapabilities:{image:true}};

test('#1104 imagePaths 跳过以图片扩展名结尾的文件夹，只收普通文件', () => {
  const dir=tmp();
  try {
    const fakeDir=path.join(dir,'shots.png'); fs.mkdirSync(fakeDir);
    const real=path.join(dir,'real.png'); fs.writeFileSync(real,Buffer.from([0x89,0x50,0x4e,0x47]));
    const got=imagePaths(`看这两个 ${fakeDir} 和 ${real}`).map(f=>f.path);
    assert.deepEqual(got,[real]);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('#1104 planImages 遇到文件夹不附带，也不拦消息、不加说明', () => {
  const dir=tmp();
  try {
    const fakeDir=path.join(dir,'a.jpg'); fs.mkdirSync(fakeDir);
    const real=path.join(dir,'b.jpg'); fs.writeFileSync(real,Buffer.alloc(16));
    const plan=planImages([{type:'localImage',path:fakeDir},{type:'localImage',path:real}],'some-vision-model',caps);
    assert.deepEqual(plan.attach.map(f=>f.path),[real]);
    assert.equal(plan.note,'');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
