'use strict';
// node scripts/dsh-environment-parity.cjs <DSH node_modules> <candidate repository> [--child]
// Only the child evaluates the native environment policy. No endpoint is contacted.
const cp=require('node:child_process');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const [modules,repo,mode]=process.argv.slice(2);
const childMode=process.argv.includes('--child');

function echoTool(){
  const {createHash}=require('node:crypto');
  const hashes=Object.fromEntries(Object.entries(process.env).map(([key,value])=>
    [key,createHash('sha256').update(value).digest('hex')]));
  fs.writeFileSync('received.json',JSON.stringify(hashes),{flag:'wx'});
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,method,params}=JSON.parse(line);
    if(id==null)return;
    const result=method==='initialize'?{protocolVersion:params.protocolVersion,
      capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:{tools:[]};
    console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
  });
}

async function received(pkg,config,gw,entry){
  const {createTransport}=await import(pathToFileURL(path.join(pkg('dsh-mcp-client'),'lib/types/transport.js')).href);
  const native=createTransport(config);
  function read(){
    const data=JSON.parse(fs.readFileSync('received.json','utf8'));
    fs.unlinkSync('received.json');
    if(!data.MY_TOKEN || !data.CUSTOM_SERVICE || data.SECRET_TEST || data.DSH_HOME)
      throw Error('invalid fixture environment');
    return data;
  }
  let expected;
  try{
    const ready=Promise.withResolvers();
    native.onmessage=m=>{if(m.id===1 && m.result?.serverInfo?.name==='fixture')ready.resolve();};
    native.onerror=ready.reject;
    const timer=setTimeout(()=>ready.reject(Error('handshake timeout')),5000);
    try{
      await native.start();
      await native.send({jsonrpc:'2.0',id:1,method:'initialize',params:{
        protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fixture',version:'1'}}});
      await ready.promise;
      expected=read();
    }finally{clearTimeout(timer);}
  }finally{await native.close();}
  await gw._upstream(entry,'fixture').ensure();
  return [expected,read()];
}

async function compare(){
  const pkg=name=>path.join(modules,'@deepseek-ai',name);
  const version=JSON.parse(fs.readFileSync(path.join(pkg('dsh'),'package.json'),'utf8')).version;
  if(version!=='0.4.0-rc.1')throw Error('unexpected DSH version');
  const load=name=>import(pathToFileURL(path.join(pkg(name),'lib','index.js')).href);
  const {scrubbedParentEnv}=await load('dsh-subprocess');
  const {installProxyFromEnvironment}=await load('dsh-http-proxy');
  const input={...process.env};
  const explicit={MY_TOKEN:'fixture',DSH_TEST_OVERRIDE:'yes',SAMPLE:'${LANG}'};
  const {sessionFactory}=require(path.join(repo,'core','dsh-session-tools.js'));
  const config={command:process.execPath,args:[__filename,'--echo-tool'],cwd:process.cwd(),transport:'stdio',env:explicit};
  fs.writeFileSync(path.join(input.DSH_HOME,'cordis.patch.yml'),JSON.stringify([
    {id:'mcp-manager',config:{servers:{fixture:config}}}
  ]));
  const gw=sessionFactory(input,input.DSH_HOME,[])();
  const environment=new Map(Object.entries(input).map(([key,value])=>[key,{value}]));
  const dispose=await installProxyFromEnvironment(environment,()=>{});
  try {
    gw.refresh();
    const target=gw.targets.get('fixture');
    const entry=gw.entries.get(target.key);
    const [expected,actual]=childMode?await received(pkg,config,gw,entry):
      [{...scrubbedParentEnv(),...explicit},gw.envFor(entry)];
    const names=new Set([...Object.keys(input),...Object.keys(expected),...Object.keys(actual)]);
    const diff=[...names].filter(k=>expected[k]!==actual[k]);
    console.log(JSON.stringify({mode,version,childMode,compared:names.size,diff}));
    if(diff.length)process.exitCode=1;
  }finally{gw.dispose();await dispose();}
}
if(modules==='--echo-tool')echoTool();
else if(mode && mode!=='--child')compare().catch(err=>{console.error('comparison failed',err.code||err.name,err.stack?.match(/parity\.cjs:\d+/)?.[0]);process.exitCode=2;});
else {
  for(let round=1;round<=2;round++)for(const test of ['plain','http','all','bypass']){
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-env-check-'));
    const env={NODE_PATH:path.resolve(modules),USERPROFILE:home,HOME:home,TEMP:home,TMP:home,DSH_HOME:home,APPDATA:home,LOCALAPPDATA:home,
      JAVA_HOME:'fixture',LANG:'zh_CN.UTF-8',CUSTOM_SERVICE:'test',SSL_CERT_DIR:home,
      SECRET_TEST:'fixture',EXAMPLE_KEY:'fixture',db_password:'fixture',api_Token:'fixture',dSh_private:'fixture'};
    for(const k of ['SystemRoot','windir','ComSpec','PATH','PATHEXT','SystemDrive'])if(process.env[k])env[k]=process.env[k];
    if(test!=='plain')env[test==='all'?'ALL_PROXY':'HTTP_PROXY']='http://127.0.0.1:1';
    if(test==='bypass')env.NO_PROXY='local,localhost';
    try{
      const r=cp.spawnSync(process.execPath,[__filename,path.resolve(modules),path.resolve(repo),test,...(childMode?['--child']:[])],{
        cwd:home,env,timeout:20000,windowsHide:true,encoding:'utf8'});
      console.log(round,r.status,r.stdout.trim(),r.stderr.match(/comparison failed [\w-]+(?: parity\.cjs:\d+)?/)?.[0]||'');
      if(r.status!==0)process.exitCode=1;
    }finally{fs.rmSync(home,{recursive:true,maxRetries:3});}
  }
}
