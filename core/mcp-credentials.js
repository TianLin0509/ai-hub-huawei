'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const reserved=/^(?:HUB_|AI_HUB_|CLAUDE_HUB_|DSH_|ANTHROPIC_|OPENAI_|CLAUDE_CODE_|CODEX_|DEEPSEEK_|GOOGLE_API_KEY$|GEMINI_API_KEY$)/i;
const variable=/^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const placeholder=/\$\{(credential:)?([a-zA-Z0-9_.:/-]{1,160})\}/g;
function storage(context){
  const safe=context.safeStorage??require('electron').safeStorage;
  if(!safe?.isEncryptionAvailable()||safe.getSelectedStorageBackend?.()==='basic_text')throw Error('encryption unavailable');
  return safe;
}
function file(context,id){
  return path.join(context.dataDir,'mcp-credentials',id+'.enc');
}
function read(context,id){
  try{
    const bytes=fs.readFileSync(file(context,id));
    const data=JSON.parse(storage(context).decryptString(bytes));
    if(data.id===id&&typeof data.value==='string')return data.value;
  }catch{ /* Missing or unreadable values must leave the row disabled. */ }
  return '';
}
function clear(context,id){
  if(typeof id!=='string'||!/^[0-9a-f]{64}$/.test(id))throw Error('invalid credential');
  fs.rmSync(file(context,id),{force:true});
}
function store(context,id,value){
  if(!/^[0-9a-f]{64}$/.test(id)||typeof value!=='string'||!value.trim()||value.length>8192||/[\r\n\0]/.test(value))throw Error('invalid credential');
  const dest=file(context,id),tmp=dest+'.'+randomUUID();
  const cipher=storage(context).encryptString(JSON.stringify({id,value}));
  fs.mkdirSync(path.dirname(dest),{recursive:true,mode:0o700});
  try{
    fs.writeFileSync(tmp,cipher,{flag:'wx',mode:0o600});
    fs.renameSync(tmp,dest);
  }finally{fs.rmSync(tmp,{force:true});}
}

// Only resolve references from the original user config. Never use the
// account-specific environment of a running Claude/Codex subprocess.
function resolveCredentials(item,context,replacement){
  const cfg=item.options;
  const remote=cfg.transport==='streamable-http';
  const refs=new Map();
  const credentials=[];
  let missing,scope;
  function lookup(ref){
    if(refs.has(ref))return refs.get(ref);
    const inherited=context.env?.[ref]??(context.inheritUserEnv?process.env[ref]:undefined);
    let value=variable.test(ref)&&!reserved.test(ref)&&typeof inherited==='string'?inherited:'';
    if(!value){
      scope??=digest([item.source,item.name,cfg]);
      const id=digest([scope,ref]);
      value=replacement?.id===id?replacement.value:read(context,id);
      const field={id,label:variable.test(ref)?ref:'服务凭据 '+(credentials.length+1),saved:!!value};
      credentials.push(field);
      if(!value)missing??=field;
    }
    refs.set(ref,value);
    return value;
  }
  const expand=value=>typeof value==='string'?value.replace(placeholder,(all,prefix,ref)=>
    prefix||item.source==='claude'&&variable.test(ref)?lookup(ref):all):value;
  const map=values=>Object.fromEntries(Object.entries(values).map(([k,v])=>[k,expand(v)]));
  const options={...cfg};
  if(remote){
    if(cfg.url?.includes('${'))throw Error('unsupported address template');
    const headers=Object.fromEntries(Object.entries(cfg.headers??{}).map(([name,value])=>{
      if(typeof value!=='string')throw Error('invalid header');
      const expanded=value.replace(placeholder,(match,prefix,ref)=>{
        if(!prefix&&(item.source!=='claude'||!variable.test(ref)))throw Error('unsupported reference');
        return lookup(ref);
      });
      if(value.replace(placeholder,'').includes('${'))throw Error('unsupported reference');
      return [name,expanded];
    }));
    function add(name,ref,prefix=''){
      if(!variable.test(ref)||typeof ref!=='string'||Object.keys(headers).some(k=>k.toLowerCase()===name.toLowerCase()))throw Error('invalid header');
      Object.defineProperty(headers,name,{enumerable:true,value:prefix+lookup(ref)});
    }
    if(cfg.bearer!=null)add('Authorization',cfg.bearer,'Bearer ');
    for(const [k,ref] of Object.entries(cfg.envHeaders||{}))add(k,ref);
    options.headers=headers;
    delete options.bearer;delete options.envHeaders;
  }else{
    if(cfg.command?.includes('${credential:')||cfg.cwd?.includes('${credential:'))throw Error('unsupported command template');
    if(Array.isArray(cfg.args))options.args=cfg.args.map(expand);
    if(cfg.env&&typeof cfg.env==='object'&&!Array.isArray(cfg.env))options.env=map(cfg.env);
  }
  const row={...item};
  Object.defineProperty(row,'options',{value:options});
  return {row,missing,credentials};
}
module.exports={resolveCredentials,store,clear};
