'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { attachments } = require('../core/skill-plaza/attachments');
const { registerSkillPlazaIpc } = require('../main/ipc/skill-plaza-handlers');
const { ORIGIN_FILE, MARK } = require('../core/skill-plaza/installer');
const { PLAZA_MARK } = require('../core/community-plaza/installer');

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plaza-files-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, 'skills', 'demo');
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '# Demo');
  const item = { id: 'local:demo', source: 'local', use: 'installed', path: dir };
  const service = {
    find: async id => { assert.equal(id, item.id); return item; },
    targets: () => [{ id:'agents', dir:path.dirname(dir) }],
  };
  const run = (action, name, open) => attachments(service, { action, id:item.id, name }, open);
  return { base, dir, service, item, run };
}

test('抽屉只列附带文件，脚本按文本读取，打开文件夹只接收已扫描目录', async t => {
  const { dir, run } = fixture(t);
  const name = 'references/示例 & 图.js';
  const text = '<script>throw Error()</script>';
  for (const n of [name, ORIGIN_FILE, '.env', '_skillhub_meta.json']) fs.writeFileSync(path.join(dir,n),text);
  assert.deepEqual(await run('list'), { files:[name], partial:false });
  assert.deepEqual(await run('read', name), { text });
  let opened;
  assert.deepEqual(await run('folder', 'C:/other', d => { opened=d; return ''; }), { opened:true });
  assert.equal(opened,dir);
  assert.match((await run('folder', '', () => 'system path')).error,/检查/);
  fs.unlinkSync(path.join(dir,name));
  await assert.rejects(run('read',name), /刷新/);
});

test('IPC 不接受任意路径、隐藏文件或目录逃逸，未装和失效条目不可访问', async t => {
  const { service, item, base, dir } = fixture(t);
  fs.writeFileSync(path.join(base,'secret'),'private');
  fs.writeFileSync(path.join(dir,'.env'),'private');
  const handlers = {};
  registerSkillPlazaIpc({ handle: (k,v) => { handlers[k]=v; } }, () => service);
  const invoke = req => handlers['skill-plaza:attachments']({}, { id:item.id, ...req });
  for (const name of ['../../secret','..\\..\\secret', '.env', 'SKILL.md', 'C:/secret','/secret','file:stream',42]) {
    const r = await invoke({action:'read',name});
    assert.equal(r.ok,false);
    assert.ok(!r.error.includes(base) && !r.error.includes('private'));
  }
  assert.equal((await invoke({action:'list',id:'unknown'})).ok,false);
  item.use='ok';
  assert.equal((await invoke({action:'list'})).ok,false);
  item.use='installed';
  fs.unlinkSync(path.join(dir,'SKILL.md'));
  assert.equal((await invoke({action:'list'})).ok,false);
});

test('不跟随嵌套目录联接和硬链接，只接受已知技能位置的同名根链接', async t => {
  const { dir, base, run, item } = fixture(t);
  const external = path.join(base,'outside');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external,'SKILL.md'),'secret');
  fs.writeFileSync(path.join(external,'private.txt'),'secret');
  fs.symlinkSync(external, path.join(dir,'via'),'junction');
  fs.linkSync(path.join(external,'private.txt'),path.join(dir,'link.txt'));
  assert.equal((await run('list')).partial,true);
  for (const name of ['via/private.txt','link.txt']) await assert.rejects(run('read',name),/刷新/);
  fs.symlinkSync(external,path.join(base,'foreign'),'junction');
  item.path=path.join(base,'foreign');
  await assert.rejects(run('folder', null, () => ''),/刷新/);
  fs.symlinkSync(dir,path.join(base,'demo'),'junction');
  item.path=path.join(base,'demo');
  assert.equal((await run('folder', null, d => d===dir?'':'bad')).opened,true);
});

test('精选和员工助手导入项按来源标记核对，防止把同名目录认错',async t => {
  const { item, dir, run } = fixture(t);
  Object.assign(item,{source:'community',id:'demo',installedIn:['agents']});
  await assert.rejects(run('list'),/刷新/);
  fs.writeFileSync(path.join(dir,ORIGIN_FILE),JSON.stringify({id:item.id,from:PLAZA_MARK}));
  assert.deepEqual((await run('list')).files,[]);
  Object.assign(item,{source:'weclaw',name:'demo',id:'weclaw:demo'});
  const moved=path.join(path.dirname(dir),'weclaw-demo');
  fs.renameSync(dir,moved);
  await assert.rejects(run('list'),/刷新/);
  fs.writeFileSync(path.join(moved,ORIGIN_FILE),JSON.stringify({id:item.id,from:MARK}));
  assert.deepEqual((await run('list')).files,[]);
});

test('多账号共享 skills 联接：本机、精选和导入项均能读，技能内部联接仍不能读', async t => {
  const { base, dir, service, item, run } = fixture(t);
  const shared = path.dirname(dir), profile = path.join(base,'profile');
  fs.mkdirSync(profile);
  const skills = path.join(profile,'skills');
  fs.symlinkSync(shared,skills,'junction');
  service.targets = () => [{ id:'claude', dir:skills }];
  item.path = path.join(skills,'demo');
  fs.writeFileSync(path.join(dir,'references','sample.md'),'sample');
  assert.equal((await run('read','references/sample.md')).text,'sample');
  let opened;
  await run('folder',null,d=>{ opened=d; return ''; });
  assert.equal(opened,dir);
  fs.symlinkSync(base, path.join(dir,'redirect'),'junction');
  fs.writeFileSync(path.join(base,'private.txt'),'secret');
  await assert.rejects(run('read','redirect/private.txt'),/刷新/);
  fs.unlinkSync(path.join(dir,'redirect'));
  Object.assign(item,{source:'community',id:'demo'});
  fs.writeFileSync(path.join(dir,ORIGIN_FILE),JSON.stringify({id:item.id,from:PLAZA_MARK}));
  assert.deepEqual((await run('list')).files,['references/sample.md']);
  item.path=dir;
  assert.equal((await run('read','references/sample.md')).text,'sample');
  Object.assign(item,{source:'weclaw',name:'demo',id:'weclaw:demo',installedIn:['claude']});
  const moved=path.join(shared,'weclaw-demo');
  fs.renameSync(dir,moved);
  fs.writeFileSync(path.join(moved,ORIGIN_FILE),JSON.stringify({id:item.id,from:MARK}));
  assert.equal((await run('read','references/sample.md')).text,'sample');
});

test('Codex 个人目录与技能别名可以指向共享根目录，但不能接受无关的上级联接', async t => {
  const { base, dir, service, item, run }=fixture(t);
  service.homeDir=base;
  const codex=path.join(base,'.codex'), skills=path.join(codex,'skills');
  fs.mkdirSync(codex);
  fs.symlinkSync(path.dirname(dir),skills,'junction');
  item.path=path.join(skills,'demo');
  assert.deepEqual((await run('list')).files,[]);
  const other=path.join(base,'unrelated');
  fs.symlinkSync(path.dirname(dir),other,'junction');
  item.path=path.join(other,'demo');
  await assert.rejects(run('list'),/刷新/);
  service.targets=()=>[{id:'claude',dir:skills}];
  item.path=path.join(base,'demo');
  fs.symlinkSync(dir,item.path,'junction');
  assert.deepEqual((await run('list')).files,[]);
});

// 走正式的能力盘点和本机已装项生成路径，验证目录层级、会话归属与真实文件位置。
function catalogFixture(t) {
  const { base } = fixture(t);
  const homeDir = path.join(base,'home'), dataDir = path.join(base,'data'), cwd = path.join(base,'workspace');
  for (const d of [homeDir,dataDir,cwd]) fs.mkdirSync(d);
  const service = new (require('../core/skill-plaza/service').SkillPlazaService)({homeDir,dataDir});
  const projects = [];
  function add(profile, name, group = '') {
    const shared = path.join(base,'shared-'+name);
    const dir = path.join(shared,group,name);
    fs.mkdirSync(dir,{recursive:true});
    fs.mkdirSync(profile,{recursive:true});
    fs.symlinkSync(shared,path.join(profile,'skills'),'junction');
    fs.writeFileSync(path.join(dir,'SKILL.md'),'---\nname: '+name+'\ndescription: local\n---\n# Skill\n');
    fs.writeFileSync(path.join(dir,'sample.md'),name);
    return dir;
  }
  function scan() {
    const {rows}=require('../core/capability-catalog').collectCapabilities({homeDir,dataDir,projects});
    const items=service.localItems(rows,new Set());
    service.cache={byId:new Map(items.map(x=>[x.id,x]))};
    return items;
  }
  const read = (name, action='read', open) => attachments(service,{id:'local:'+name,action,name:'sample.md'},open);
  return {base,homeDir,dataDir,cwd,projects,add,scan,read};
}

test('扫描到的 CodeAgent 市场二级目录与 Codex .system 可经共享根查看，拒绝中间层联接', async t => {
  const {base,homeDir,add,scan,read}=catalogFixture(t);
  const market=add(path.join(homeDir,'.cac'),'market-demo','market');
  add(path.join(homeDir,'.codex'),'system-demo','.system');
  const items=scan();
  for (const name of ['market-demo','system-demo']) {
    assert.ok(items.some(x=>x.name===name));
    assert.deepEqual((await read(name,'list')).files,['sample.md']);
    assert.equal((await read(name)).text,name);
  }
  const moved=path.join(base,'outside');
  fs.renameSync(path.dirname(market),moved);
  fs.symlinkSync(moved,path.dirname(market),'junction');
  scan();
  await assert.rejects(read('market-demo'),/刷新/);
});

test('非默认 Codex 账号和 CodeAgent 号池只认可当前目录扫描记录，联接改指后拒绝旧卡',async t=>{
  const {base,cwd,projects,add,scan,read}=catalogFixture(t);
  const profileHome=path.join(base,'codex-a'),configDir=path.join(base,'pool-a');
  const personal=add(profileHome,'personal');
  add(configDir,'pooled','remote');
  projects.push({kind:'codex',cwd,profileHome},{kind:'codeagent',cwd,configDir});
  const items=scan();
  for (const name of ['personal','pooled']) {
    assert.ok(items.some(x=>x.name===name));
    assert.equal(JSON.stringify(items.find(x=>x.name===name)).includes('attachmentSource'),false);
    assert.equal((await read(name)).text,name);
  }
  const newRoot=path.join(base,'replacement');
  fs.cpSync(path.dirname(personal),newRoot,{recursive:true});
  fs.unlinkSync(path.join(profileHome,'skills'));
  fs.symlinkSync(newRoot,path.join(profileHome,'skills'),'junction');
  await assert.rejects(read('personal'),/刷新/);
});

test('切号运行目录只接受归属和技能根匹配的标记，不需要访问账号凭据',async t=>{
  const {dataDir,cwd,projects,add,scan,read}=catalogFixture(t);
  const profileHome=path.join(dataDir,'codex-account-runtime','session-1');
  const dir=add(profileHome,'switched');
  projects.push({kind:'codex',cwd,profileHome});
  assert.ok(scan().some(x=>x.name==='switched'));
  await assert.rejects(read('switched'),/刷新/);
  const file=path.join(profileHome,require('../core/codex-account-runtime').MARKER);
  const marker={version:1,sessionId:'session-1',home:profileHome,generation:1,resources:{skills:path.dirname(dir)}};
  fs.writeFileSync(file,JSON.stringify(marker));
  let opened;
  await read('switched','folder', d=>{opened=d;return '';});
  assert.equal(opened,dir);
  assert.equal((await read('switched')).text,'switched');
  for(const bad of [{sessionId:'other'},{home:cwd},{resources:{skills:cwd}},{resources:{}}]){
    fs.writeFileSync(file,JSON.stringify({...marker,...bad}));
    await assert.rejects(read('switched'),/刷新/);
  }
  fs.unlinkSync(path.join(profileHome,'skills'));
  fs.cpSync(path.dirname(dir),path.join(profileHome,'skills'),{recursive:true});
  scan();
  assert.equal((await read('switched')).text,'switched');
});

test('图片内嵌，二进制或大文件给打开文件夹提示，列表有上限', async t => {
  const { dir,run }=fixture(t);
  for(const [name,buf] of [['example.png',Buffer.from([137,80,78,71])],['sample.bin',Buffer.alloc(4)],['large',Buffer.alloc(1048577)]]) fs.writeFileSync(path.join(dir,name),buf);
  assert.match((await run('read','example.png')).image,/^data:image\/png;base64,/);
  for(const name of ['large','sample.bin'])assert.match((await run('read',name)).hint,/文件夹/);
  for(let i=0;i<201;i++)fs.writeFileSync(path.join(dir,i+'.txt'),'ok');
  const result=await run('list');
  assert.equal(result.files.length,200);
  assert.equal(result.partial,true);
});
