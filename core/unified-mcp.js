'use strict';

// The shared selection contains references only. Never persist source arguments,
// credentials or arbitrary config paths, or execute project-local imports.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {randomUUID} = require('node:crypto');
const {scanTomlStatements} = require('./toml-statements');
const {readNativeMcp} = require('./dsh-native-mcp');
const {validHttp,httpNotice}=require('./mcp-http-client');
const {resolveCredentials,store}=require('./mcp-credentials');
const sources = new Set(['dsh','claude','codex']);
const agents = new Set(['dsh','claude','codex','codeagent']);
const keyOf = name => name.trim().toLowerCase();
const validName = name => typeof name==='string' && !!name.trim() && !/[\x00-\x1f\x7f]/.test(name);
const selectionFile = dir => path.join(dir,'unified-mcp.json');

// A selection points at the same user configuration shown in the panel,
// independent of the account-specific runtime directories of each client.
function sourceRoots(homeDir=process.env.CLAUDE_HUB_HOME_DIR || os.homedir()){
  const isolated=!!process.env.CLAUDE_HUB_HOME_DIR || path.resolve(homeDir)!==path.resolve(os.homedir());
  const env={USERPROFILE:homeDir,...(!isolated?{
    CODEX_HOME:process.env.CODEX_HOME,CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR
  }:{})};
  const home=(!isolated && process.env.DSH_HOME)||path.join(homeDir,'.dsh');
  return {env,home,inheritUserEnv:!isolated};
}

function read(file) {
  try {
    if(fs.statSync(file).size>8*1024*1024)throw Error('size');
    return fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'');
  } catch(error) {
    if(error.code==='ENOENT')return null;
    throw Error('读取工具配置失败');
  }
}

function normalize(row) {
  if(!sources.has(row?.source) || !validName(row.name) || !Array.isArray(row.agents) ||
      row.agents.some(agent=>!agents.has(agent)))throw Error('工具来源或启用范围无效');
  return {source:row.source,name:row.name.trim(),agents:[...new Set(row.agents)]};
}
function selection(dataDir) {
  const map=new Map();
  if(!dataDir)return map;
  try {
    const raw=read(selectionFile(dataDir));
    if(raw===null)return map;
    const rows=JSON.parse(raw);
    if(!Array.isArray(rows))throw Error();
    for(const item of rows){
      const row=normalize(item);
      map.set(keyOf(row.name),row);
    }
    return map;
  } catch {throw Error('工具启用范围无法读取，请检查统一入口设置');}
}
function setAssignments(dataDir,changes) {
  const map=selection(dataDir);
  for(const item of changes){
    const row=normalize(item);
    map.set(keyOf(row.name),row);
  }
  const file=selectionFile(dataDir), tmp=file+'.'+randomUUID()+'.tmp';
  fs.mkdirSync(dataDir,{recursive:true});
  try {
    fs.writeFileSync(tmp,JSON.stringify([...map.values()]),{mode:0o600,flag:'wx'});
    fs.renameSync(tmp,file);
  } catch {
    try {fs.unlinkSync(tmp);}catch{}
    throw Error('保存工具启用范围失败');
  }
}

// The existing scanner handles quoted table keys and ignores commented-out
// definitions. Reject unsupported values instead of guessing shell arguments.
// Accept only a flat TOML string map. A quoted comma or equals sign belongs
// to the value. Reject partial parses, nested tables and duplicate keys.
function inlineHeaders(raw){
  if(!raw.startsWith('{')||!raw.endsWith('}'))throw Error();
  const table=Object.create(null);
  const text=raw.slice(1,-1).trim();
  const pair=/\s*("(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'|[A-Za-z0-9_-]+)\s*=\s*("(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*')\s*/y;
  const decode=s=>s.startsWith('"')?JSON.parse(s):s.startsWith("'")?s.slice(1,-1):s;
  while(pair.lastIndex<text.length){
    const parts=pair.exec(text);
    if(!parts)throw Error();
    const name=decode(parts[1]);
    if(Object.hasOwn(table,name))throw Error();
    table[name]=decode(parts[2]);
    if(pair.lastIndex===text.length)break;
    if(text[pair.lastIndex++]!==','||pair.lastIndex===text.length)throw Error();
  }
  return table;
}
function codexServers(raw){
  const servers=Object.create(null);
  for(const row of scanTomlStatements(raw).statements){
    const [root,name,key,sub]=row.path;
    if(root!=='mcp_servers'||!name||row.kind!=='kv')continue;
    const cfg=servers[name]??=Object.create(null);
    try{
      const value=row.valueText.trim();
      if(['http_headers','env_http_headers'].includes(key)&&row.path.length===3){
        if(cfg[key])throw Error();
        cfg[key]=inlineHeaders(value);
        continue;
      }
      const parsed=/^'[^'\n]*'$/.test(value)?value.slice(1,-1):JSON.parse(value);
      if(['env','http_headers','env_http_headers'].includes(key) && sub && row.path.length===4)(cfg[key]??=Object.create(null))[sub]=parsed;
      else if(row.path.length===3 && ['command','args','cwd','enabled','url','bearer_token_env_var'].includes(key))cfg[key]=parsed;
      else cfg.unsupported=true;
    } catch {cfg.unsupported=true;}
  }
  return servers;
}

function readSource(source,env,issues){
  const home=env.USERPROFILE||env.HOME;
  const rows=new Map();
  try {
    const dir=source==='codex'?env.CODEX_HOME||path.join(home,'.codex'):env.CLAUDE_CONFIG_DIR||home;
    if(!path.isAbsolute(dir))throw Error();
    const raw=read(path.join(dir,source==='codex'?'config.toml':'.claude.json'));
    if(raw===null)return rows;
    const items=source==='codex'?codexServers(raw):JSON.parse(raw)?.mcpServers;
    for(const [name,cfg] of Object.entries(items||{})){
      if(!validName(name)||!cfg||typeof cfg!=='object')continue;
      const remote=cfg.url!=null;
      const options=remote?{transport:'streamable-http',url:cfg.url,headers:cfg.headers??cfg.http_headers,
        bearer:cfg.bearer_token_env_var,envHeaders:cfg.env_http_headers,oauth:cfg.oauth}:
        {transport:'stdio',command:cfg.command,args:cfg.args,env:cfg.env,cwd:cfg.cwd};
      const unsupported=cfg.unsupported || (remote?cfg.command!=null||!validHttp(options)||!!(cfg.type&&!['http','streamable-http'].includes(cfg.type)):
        !cfg.command || (cfg.type && cfg.type!=='stdio')) ||
        cfg.enabledTools || cfg.disabledTools || cfg.allowedTools || cfg.deniedTools;
      const enabled=!unsupported && (cfg.enabled===undefined||cfg.enabled===true) &&
        (cfg.disabled===undefined||cfg.disabled===false);
      const item={name,source,enabled:!!enabled,unsupported:!!unsupported};
      Object.defineProperty(item,'options',{value:options});
      rows.set(keyOf(name),item);
    }
  }catch{issues.push({source,reason:'read'});}
  return rows;
}

function resolveTools(context){
  const {agent,env,home,dataDir}=context;
  const issues=[],servers=new Map(),loaded=new Map();
  let selected;
  try{selected=selection(dataDir);}
  catch{return {servers,issues:[{source:'hub',reason:'selection'}]};}
  function load(source){
    if(!loaded.has(source)){
      if(source==='dsh'){
        const native=readNativeMcp(home);
        issues.push(...native.issues);
        loaded.set(source,native.servers);
      }else loaded.set(source,readSource(source,env,issues));
    }
    return loaded.get(source);
  }
  if(agent==='dsh')for(const [key,item] of load('dsh'))servers.set(key,item);
  for(const [key,row] of selected){
    // Explicit assignment wins, including an empty target list. Never fall
    // back to another same-named executable on a missing/disabled source.
    servers.delete(key);
    if(!row.agents.includes(agent))continue;
    const item=load(row.source).get(key);
    if(!item||item.unsupported){issues.push({source:row.source,reason:'unavailable'});continue;}
    servers.set(key,item);
  }
  for(const [key,item] of servers){
    if(!item.enabled)continue;
    try{
      const {row,missing}=resolveCredentials(item,context);
      if(!missing&&(row.options.transport!=='streamable-http'||validHttp(row.options))){servers.set(key,row);continue;}
    }catch{ /* Invalid references must not reach the transport. */ }
    servers.delete(key);
    issues.push({source:item.source,reason:'credential'});
  }
  return {servers,issues};
}
function preview(context){
  const {env,home,dataDir}=context;
  const selected=selection(dataDir);
  const {servers,issues}=readNativeMcp(home);
  const rows=[];
  for(const source of sources){
    const entries=source==='dsh'?servers:readSource(source,env,issues);
    for(const [key,item] of entries){
      const row=selected.get(key);
      const cfg=item.options;
      const remote=validHttp(cfg);
      const unsupported=item.unsupported || !remote && (cfg.transport!=='stdio' || typeof cfg.command!=='string' ||
        !cfg.command.trim() || (cfg.args!=null && (!Array.isArray(cfg.args)||cfg.args.some(s=>typeof s!=='string'))) ||
        (cfg.env!=null && (typeof cfg.env!=='object'||Array.isArray(cfg.env)||Object.values(cfg.env).some(v=>typeof v!=='string'))));
      let missing,credentials,notice,invalid=false;
      if(!unsupported&&item.enabled){
        try{
          const resolved=resolveCredentials(item,context);
          ({missing,credentials}=resolved);
          invalid=remote&&!validHttp(resolved.row.options);
          if(remote&&!invalid&&!missing)notice=httpNotice(resolved.row.options);
        }catch{invalid=true;}
      }
      rows.push({source,name:item.name,enabled:item.enabled,
        ...(notice?{notice}:{}),
        ...(missing?{missing}:{}),
        ...(credentials?.length?{credentials}:{}),
        reason:unsupported||invalid?'此配置包含暂不支持的连接方式或工具限制':!item.enabled?'原配置已停用':
          missing?'缺少凭据':'',
        agents:row?(row.source===source?row.agents:[]):source==='dsh'?['dsh']:[],
        assigned:!!row,conflict:!!row?.agents.length && row.source!==source});
    }
  }
  return {rows,issues:issues.map(({source,reason})=>({source,reason}))};
}

function assignTools(context,changes,agent='dsh'){
  if(!['dsh','codex','claude'].includes(agent))throw Error('当前还不支持分配给这个工具');
  if(!Array.isArray(changes)||!changes.length)throw Error('请选择要更新的工具');
  const {rows}=preview(context);
  const selected=selection(context.dataDir);
  const seen=new Set();
  const updates=changes.map(({name,source,enabled})=>{
    if(typeof enabled!=='boolean'||!validName(name)||!sources.has(source))throw Error('工具选择无效');
    const key=keyOf(name);
    if(seen.has(key))throw Error('请为同名工具选择一个来源');
    seen.add(key);
    const item=rows.find(r=>r.name===name&&r.source===source);
    if(!item || item.conflict)throw Error('来源发生变化，请刷新后再选择');
    if(enabled && item.reason)throw Error(item.reason);
    const targets=new Set(selected.get(key)?.agents||item.agents);
    if(enabled)targets.add(agent);else targets.delete(agent);
    return {name,source,agents:[...targets]};
  });
  setAssignments(context.dataDir,updates);
  return preview(context);
}
function claudeContext(opts,mcp){
  if(opts.meetingId||opts.autonomous||opts.purpose||opts.apiGatewayRoute||
     opts.permissionMode==='plan'||opts.sandbox==='read-only')return null;
  const names=new Set(mcp.keptServers);
  if(opts.mcpConfigFile){
    try{
      const servers=JSON.parse(read(opts.mcpConfigFile))?.mcpServers;
      if(!servers||typeof servers!=='object')return null;
      for(const name of Object.keys(servers))names.add(name);
    }catch{return null;}
  }
  return {existing:[...names].map(name=>({name})),sourceRoots:sourceRoots()};
}
function codexEligible(opts,approvalPolicy,sandbox){
  if(opts.permissionMode==='plan'||opts.meetingId||opts.autonomous||opts.purpose)return false;
  return sandbox!=='read-only'||(opts.permissionMode==='default'&&approvalPolicy==='on-request');
}
function fillCredential(context,{source,name,id,value,clear}={}){
  const item=preview(context).rows.find(r=>r.source===source&&r.name===name&&!r.conflict);
  if(!id||!item?.credentials?.some(field=>field.id===id))throw Error('工具配置已变化，请刷新后重试');
  if(clear===true){
    try{require('./mcp-credentials').clear(context,id);}
    catch{throw Error('无法清除凭据，请检查本机文件权限');}
    return preview(context);
  }
  try{
    const raw=(source==='dsh'?readNativeMcp(context.home).servers:readSource(source,context.env,[])).get(keyOf(name));
    const resolved=resolveCredentials(raw,context,{id,value});
    if(!resolved.credentials.some(field=>field.id===id))throw Error();
    const cfg=resolved.row.options;
    if(cfg.transport==='streamable-http'&&!validHttp(cfg))throw Error();
    store(context,id,value);
  }
  catch{throw Error('无法加密保存，请检查输入和系统密钥存储');}
  return preview(context);
}
module.exports={resolveTools,setAssignments,selection,preview,assignTools,sourceRoots,claudeContext,codexEligible,fillCredential};
