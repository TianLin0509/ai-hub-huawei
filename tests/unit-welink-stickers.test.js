'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs/promises'),os=require('node:os');
const {prepareStickers}=require('../main/ipc/welink-stickers');
const {createStickers}=require('../renderer/welink-stickers');
const data=require('../renderer/assets/welink-stickers/catalog.json');
const root=path.join(__dirname,'../renderer/assets/welink-stickers');
test('表情下载失败保留套名与原因，保存和启动提示跟随界面语言', async () => {
  const i18n = require('../core/i18n');
  const {userReason} = require('../core/app-update/openx-source');
  const before = i18n.getLanguage();
  const fail = async reason => (await prepareStickers({ids:[data[0].id]}, {
    root, cache:root, download:async()=>({ok:false,attempts:reason?[{reason}]:[]})
  })).error;
  try {
    i18n.setLanguage('zh');
    const zh = await fail();
    assert.equal(zh,data[0].pack+' 下载失败。请检查公司网络后重试。');
    i18n.setLanguage('en');
    const en = await fail();
    assert.equal(en,'Could not download '+data[0].pack+'. Check your company network connection and try again.');
    assert.equal(i18n.translate(zh),en);
    assert.equal(i18n.translate('没有保存成功，请重试。'),'Could not save the stickers. Try again.');
    assert.equal(i18n.translate('请从开始菜单打开 WeLink。'),'Open WeLink from the Start menu.');
    for (const n of [0,2]) {
      const raw = '下载中断'+(n?'（已自动续传 2 次仍断开）':'');
      const msg = await fail(userReason(raw,{file:'sample.zip'}));
      assert.ok(msg.includes('sample.zip') && msg.includes('Download interrupted'));
      if (n) assert.ok(msg.includes('2 retries'));
    }
  } finally { i18n.setLanguage(before); }
});
test('未取得 WeLink 状态仍可打开本地图库，并能回到总览重试',()=>{
  const {viewModel,pageHtml}=require('../renderer/welink-blackboard-page');
  const local = createStickers(()=>{throw new Error('浏览本地图片无需 IPC')},()=>{}).html();
  for (const state of [{loading:true},{loadError:'离线'}]) {
    assert.match(pageHtml(viewModel(null,state)),/data-wbb-tab="stickers"/);
    const html=pageHtml(viewModel(null,{...state,tab:'stickers'}),local);
    assert.match(html,/data-wbb-tab="overview"/);
    assert.match(html,/data-wbst-item="22-04"/);
    assert.doesNotMatch(html,/wbb-emptybox/);
  }
});
test('目录保留缩略图，原图按套取用',async()=>{
  const {packs}=require('../renderer/assets/welink-stickers/packs.json');
  for(const e of data){
    const group=packs[e.id.slice(0,2)];
    assert.ok(group && e.offset>0 && e.bytes>0 && e.offset+e.bytes<=group.bytes);
    await fs.access(path.join(root,e.id+'.webp'));
  }
});
test('选中的图包经内源校验后按字节保存，离线复用，不覆盖用户文件',async(t)=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'hubh-stk-'));
  t.after(()=>fs.rm(temp,{force:false,recursive:true}));
  const dir=path.join(temp,'cache'),pictures=path.join(temp,'pictures');
  await fs.mkdir(dir);
  const head=Buffer.from([137,80,78,71,13,10,26,10]);
  const img=Buffer.concat([head,Buffer.from('a')]),second=Buffer.concat([head,Buffer.from('b')]);
  const bytes=Buffer.concat([Buffer.alloc(33),img,second]);
  const info={bytes:bytes.length,sha256:require('node:crypto').createHash('sha256').update(bytes).digest('hex')};
  const ids=['01-01','01-02','19-02'];
  await fs.writeFile(path.join(temp,'catalog.json'),JSON.stringify(ids.map((id,i)=>({id,pack:id.slice(0,2),text:'x',bytes:img.length,offset:33+(i?img.length:0)}))));
  await fs.writeFile(path.join(temp,'packs.json'),JSON.stringify({version:'1.0.0',packs:{'01':{...info,file:'a.zip'},'19':{...info,file:'b.zip'}}}));
  const calls=[],log=[];
  const opt={root:temp,cache:dir,pictures,openFolder:async d=>{log.push(d);return ''}};
  const download=async args=>{
    assert.deepEqual(args.sources,[]);assert.equal(args.openx.release,'welink-stickers-1.0.0');
    assert.equal(typeof args.fetchImpl,'function');
    calls.push(args.expect.file);await fs.writeFile(args.dest,bytes);return {ok:true};
  };
  const out=await prepareStickers({ids:[...ids,ids[0]]},{...opt,download});
  assert.equal(out.count,3);assert.deepEqual(calls,['a.zip','b.zip']);assert.equal(out.opened,true);assert.deepEqual(log,[out.dir]);
  assert.deepEqual(await fs.readFile(path.join(out.dir,'01-01-x.png')),img);
  assert.deepEqual(await fs.readFile(path.join(out.dir,'01-02-x.png')),second);
  const secondRun=await prepareStickers({ids},{...opt,openFolder:async()=> 'not opened'});
  assert.equal(secondRun.ok,true);assert.notEqual(out.dir,secondRun.dir);assert.equal(secondRun.opened,false);
  for (const bad of [[],['00-00'],['../x'],['01-01','../01-02'],[null]])assert.equal((await prepareStickers({ids:bad},opt)).ok,false);
  const fail=await prepareStickers({ids},{...opt,download:async()=>({ok:false,attempts:[{reason:'测试内源断开'}]})});
  assert.match(fail.error,/测试内源断开/);assert.equal(fail.count,0);
  const abort=new AbortController();
  const stop=await prepareStickers({ids},{...opt,signal:abort.signal,download:async()=>{abort.abort();return {cancelled:true}}});
  assert.equal(stop.cancelled,true);assert.equal((await fs.readdir(path.join(pictures,'AI HUB-H'))).length,2);
});
test('下载原图时给出进度和取消，并保留选择',async()=>{
  let done; const log=[];
  const lib=createStickers((op)=>{
    log.push(op);
    if(op==='cancel-stickers'){done({ok:false,cancelled:true,error:'已取消，选中的表情还在。'});return true}
    return new Promise(r=>{done=r});
  },()=>{});
  const click=dataset=>lib.click({target:{closest:()=>({dataset})}});
  click({wbstItem:'01-01'});click({wbstExport:''});
  lib.progress({index:1,groups:3,pack:'角色',received:1048576,total:2097152,etaSec:9});
  assert.match(lib.html(),/50% · 1.0 \/ 2.0 MB · 约余 9 秒/);
  click({wbstCancel:''});await new Promise(r=>setImmediate(r));
  assert.deepEqual(log,['prepare-stickers','cancel-stickers']);assert.match(lib.html(),/已取消/);assert.match(lib.html(),/已选 1 张/);
});
test('失败可重试，重复点击不会重入，成功只显示已保存',async()=>{
 let calls=0,complete;
 const lib=createStickers(async (action,{ids})=>{
  assert.equal(action,'prepare-stickers');assert.equal(ids.length,1);calls++;
  if(calls===1)throw Error('offline');
  return new Promise(r=>{complete=r});
 },()=>{});
 const click=dataset=>lib.click({target:{closest:()=>({dataset})}});
 click({wbstItem:data[0].id});click({wbstExport:''});await new Promise(r=>setImmediate(r));
 assert.match(lib.html(),/重试/);
 click({wbstExport:''});click({wbstExport:''});assert.equal(calls,2);
 assert.match(lib.html(),/正在准备/);
 complete({ok:true,opened:true,count:1,dir:'local'});
 await new Promise(r=>setImmediate(r));assert.match(lib.html(),/已保存 1 张/);
 assert.doesNotMatch(lib.html(),/导入成功/);
});

test('首屏推荐三位开场角色，切套与查看已选时不丢跨套选择',async()=>{
  let saved;
  const lib=createStickers(async (action,{ids})=>{saved=ids;return {ok:true,count:ids.length,opened:true}},()=>{});
  const click=dataset=>lib.click({target:{closest:()=>({dataset})}});
  const ids=()=>[...lib.html().matchAll(/data-wbst-item="([^"]+)"/g)].map(m=>m[1]);
  const change=value=>lib.change({target:{matches:s=>s==='[data-wbst-set]',value}});
  assert.equal(data.length,576);
  assert.equal(new Set(data.map(x=>x.id)).size,576);
  assert.equal(new Set(data.map(x=>x.pack)).size,24);
  assert.equal((lib.html().match(/data-wbst-feature=/g)||[]).length,4);
  const first=ids();
  assert.deepEqual(first.slice(0,3),['22-04','23-04','24-04']);
  click({wbstNext:''});
  const chosen=first.concat(ids());
  assert.equal(new Set(chosen).size,24);
  for(const id of ['22','23','24']) {
    assert.equal(chosen.filter(k=>k.startsWith(id+'-')).length,8);
    await fs.access(path.join(root,'hero-'+id+'.webp'));
  }
  click({wbstAll:''});
  assert.match(lib.html(),/已选 24 张/);
  for(const key of ['22','23','24']){
    const pack=data.find(x=>x.id.startsWith(key+'-')).pack;
    click({wbstFeature:pack});
    assert.equal(ids()[0],key+'-01');
  }
  change(data[0].pack);
  assert.equal(ids()[0],'01-01');
  click({wbstItem:'01-01'});
  click({wbstReview:''});
  assert.match(lib.html(),/已选 25 张/);
  click({wbstBack:''});
  click({wbstFeature:''});
  assert.deepEqual(ids(),first);
  click({wbstAll:''});
  assert.match(lib.html(),/已选 1 张/);
  click({wbstItem:'22-04'});
  click({wbstExport:''});
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(saved,['01-01','22-04']);
});
test('新旧表情同时保存只访问各自版本，保留原来 21 套的缓存文件名',async()=>{
  const observed=[];
  const download=async({version,openx,expect,dest})=>{
    observed.push([version,openx.release,expect.file,path.basename(dest)]);
    return observed.length===3?{ok:false,attempts:[{reason:'offline'}]}:{ok:true};
  };
  const r=await prepareStickers({ids:['22-04','01-01','22-05','24-03']},{root,cache:root,download});
  assert.equal(r.ok,false);
  assert.match(r.error,/offline/);
  assert.equal(r.count,0);
  assert.deepEqual(observed,[['22','1.1.0'],['01','1.0.0'],['24','1.1.0']].map(([k,v])=>{
    const file='hubh-welink-stickers-'+k+'-'+v+'.zip';
    return [v,'welink-stickers-'+v,file,file];
  }));
  const {packs,version}=require('../renderer/assets/welink-stickers/packs.json');
  for(const [id,pack] of Object.entries(packs)){
    const expected=Number(id)<=21?'1.0.0':'1.1.0';
    assert.equal(pack.version||version,expected);
    assert.equal(pack.file,'hubh-welink-stickers-'+id+'-'+expected+'.zip');
  }
});

test('英文界面能识别两组名称、当前数量和精选的两个操作',()=>{
  const i18n=require('../core/i18n');
  const before=i18n.getLanguage();
  try{
    i18n.setLanguage('en');
    const lib=createStickers(()=>{},()=>{});
    const html=lib.html();
    assert.match(html,/optgroup label="Opening characters"/);
    assert.match(html,/optgroup label="Classic packs"/);
    const size=html.match(/class="wbst-size">([^<]+)/)[1];
    assert.equal(i18n.translate(size),'24 stickers');
    assert.equal(i18n.translate('选中精选'),'Select all picks');
    assert.equal(i18n.translate('取消精选'),'Deselect picks');
  }finally{i18n.setLanguage(before)}
});
