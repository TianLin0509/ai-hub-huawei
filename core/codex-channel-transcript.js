'use strict';
const fs=require('fs'),path=require('path');
const parser=require('./codex-transcript-parser');
const {isReadOnlyTool}=require('./channel/tool-readonly');
const toolName=tool=>tool.name==='commandExecution' ? 'shell' : tool.name;
function context(ctx) {
  const handle=ctx.structured || ctx.handle?.codexAttachedSession || ctx.handle;
  const id=handle?.threadId || ctx.info?.codexThreadId || ctx.info?.codexSid || ctx.options?.resumeId;
  const file=ctx.transcriptPath || handle?.options?.resumePath || ctx.info?.codexTranscriptPath || ctx.info?.transcriptPath;
  if(file && (!id || !parser.isUsableCodexRolloutPath(file,id)))throw Error('Codex 历史路径与会话身份不匹配');
  return {handle,id,file};
}
function transcriptCursor(ctx) {
  const {handle,id,file}=context(ctx);
  if(file){
    parser.parseCodexRolloutToTurns(file,{limit:1,fromTail:true});
    const stat=fs.statSync(file),cache=parser.getCodexSemanticCacheStats(file);
    return {type:'codex-rollout',threadId:id,path:file,offset:cache.safeOffset,line:cache.nextLineIndex,birth:stat.birthtimeMs};
  }
  if(handle?.readTranscript){const users=handle.readTranscript({limit:Infinity}).filter(t=>t.role==='user');
    return {type:'codex-native',threadId:id,lastId:users.at(-1)?.id || null};}
  throw Error('Codex 历史未知，不能记录提交游标');
}
function readAfter(file,cursor) {
  const stat=fs.statSync(file);
  if(parser.normalizePathForCompare(file)!==parser.normalizePathForCompare(cursor.path)
      || cursor.birth!==stat.birthtimeMs || !Number.isSafeInteger(cursor.offset) || cursor.offset<0 || cursor.offset>stat.size){
    return {turns:[],complete:false};
  }
  const descriptor=fs.openSync(file,'r');
  try {
    const buffer=Buffer.alloc(stat.size-cursor.offset);let read=0;
    while(read<buffer.length){const count=fs.readSync(descriptor,buffer,read,buffer.length-read,cursor.offset+read);if(!count)break;read+=count;}
    const text=buffer.subarray(0,read).toString('utf8'),last=text.lastIndexOf('\n');
    const finished=last<0 ? '' : text.slice(0,last+1);
    let valid=Number.isSafeInteger(cursor.line);const entries=[];
    finished.split('\n').forEach((line,index)=>{if(line.trim()){
      try{entries.push({obj:JSON.parse(line),index:(cursor.line || 0)+index});}catch{valid=false;}
    }});
    return {turns:parser.parseCodexRolloutEntries(entries),
      complete:valid && read===buffer.length && (!text || last===text.length-1)};
  }finally{fs.closeSync(descriptor);}
}
function transcriptTail(ctx,{cursor,since}={}) {
  cursor=cursor ?? since;
  const {handle,id,file}=context(ctx);
  if(cursor?.threadId && cursor.threadId!==id)throw Error('Codex 游标属于另一会话');
  let turns,complete=true;
  if(file){
    if(cursor?.type==='codex-rollout')({turns,complete}=readAfter(file,cursor));
    else if(cursor?.lastId){turns=[];complete=false;}
    else turns=parser.parseCodexRolloutToTurns(file,{limit:Infinity});
  }else if(handle?.readTranscript){
    turns=handle.readTranscript({limit:Infinity});
    if(cursor?.lastId){const position=turns.findIndex(t=>t.id===cursor.lastId);if(position<0){turns=[];complete=false;}else turns=turns.slice(position+1);}
  }else throw Error('Codex 历史未知，不能核对待发消息');
  const messages=turns.filter(t=>t.role==='user').map((t,index)=>({
    id:file ? `${id}:rollout:${t.sourceIndex ?? index}` : t.id || `${id}:${index}`,
    text:t.text,ts:handle?.receipts?.get(t.clientSubmissionId)?.submittedAt || t.ts,
    clientSubmissionId:t.clientSubmissionId || null,sourceIndex:t.sourceIndex ?? index}));
  const latest=turns.at(-1),tools=latest?.role==='assistant' ? latest.toolCalls || [] : [];
  // The rollout parser infers tool completion only after a normal turn end.
  // That positive evidence must not turn an already completed operation into
  // an unknown result during the next handoff.
  const completed=latest?.completed || latest?.nativeOutcome==='completed';
  const dangling=!completed && tools.findLast(t=>['running','pending','unknown'].includes(t.status)
    && !isReadOnlyTool({name:toolName(t),input:t.input,kind:t.kind}));
  return {userTexts:messages.map(t=>t.text),userEntries:messages.map(message=>({...message,at:message.ts})),messages,complete,
    danglingTool:dangling ? {id:dangling.callId || dangling.id,name:toolName(dangling),
      ...(dangling.input ? {input:dangling.input} : {}),...(dangling.kind ? {kind:dangling.kind} : {})} : null};
}
module.exports={transcriptCursor,transcriptTail};
