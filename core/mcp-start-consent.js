'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const personal=new Set(['web','desktop','shared','claude','codex']);

// Never put command lines, environment values or server names on disk.
// A changed definition stays untrusted until this exact command is accepted.
function startConsent(dataDir){
  const seen=new Map();
  return (key,row)=>{
    const cfg=row.options;
    const id=digest([key]);
    const signature=cfg.transport==='streamable-http'?digest([cfg.transport,cfg.url,Object.entries(cfg.headers??{}).sort()]):
      digest([cfg.command,cfg.args??[],cfg.cwd??'',Object.entries(cfg.env??{}).sort(([a],[b])=>a<b?-1:a>b?1:0)]);
    const file=dataDir && path.join(dataDir,'runtime','mcp-starts',id);
    if(!seen.has(id))seen.set(id,signature);
    return {
      get ask(){
        if(!personal.has(row.source)||row.project===true)return true;
        // A different open card may have accepted a new definition since discovery.
        if(file){
          try {seen.set(id,fs.readFileSync(file,'utf8'));}
          catch(error){if(error.code!=='ENOENT')return true;}
        }
        return seen.get(id)!==signature;
      },
      accept(){
        if(file){
          fs.mkdirSync(path.dirname(file),{recursive:true});
          const tmp=file+'.'+randomUUID();
          try{
            fs.writeFileSync(tmp,signature,{flag:'wx',mode:0o600});
            fs.renameSync(tmp,file);
          }finally{fs.rmSync(tmp,{force:true});}
        }
        seen.set(id,signature);
      }
    };
  };
}
module.exports={startConsent};
