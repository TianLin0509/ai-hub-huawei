'use strict';
const fs=require('node:fs');
const readline=require('node:readline');
const {preview}=require('./acp-tool-preview');
const {collectToolImages,toolImageMeta,withoutImageData}=require('./tool-images');
const cached=new WeakMap();
// 实时卡片只拿一份有上限的入参：大字段（Write 正文、Edit 原文）不进 150 ms 一次的刷新快照，
// 但人要看的东西都要在：长 Bash 命令、子 Agent 任务说明、TodoWrite 待办、MCP 参数。
// 上限只防异常大输入拖垮渲染进程；被截断时标 inputTruncated，「查看全文」按需读完整入参。
const STRING_LIMITS={command:8192,prompt:4096,description:2048,subject:512,activeForm:512,subagent_type:128,
  file_path:1024,notebook_path:1024,path:1024,pattern:1024,query:1024,url:2048,target_path:1024,destination:1024,
  new_path:1024,skill:256,args:2048,taskId:128,status:64,owner:128,plan:8192};
const TODO_LIMIT=100;
// 已知内置工具的关键参数都在 STRING_LIMITS / todos 里；其余工具（MCP 等）给一段通用预览。
const KNOWN_TOOLS=new Set(['Bash','BashOutput','KillShell','Read','Write','Edit','MultiEdit','NotebookEdit','Glob','Grep',
  'WebFetch','WebSearch','TodoWrite','Task','Agent','TaskCreate','TaskUpdate','TaskGet','TaskList','TaskOutput','TaskStop',
  'Skill','ExitPlanMode','EnterPlanMode','SlashCommand','ToolSearch']);
function compactInput(name,raw) {
  const input={};let truncated=false;
  if(!raw || typeof raw!=='object')return {input,truncated};
  for(const [key,limit] of Object.entries(STRING_LIMITS)) {
    if(typeof raw[key]!=='string')continue;
    input[key]=raw[key].slice(0,limit);
    if(raw[key].length>limit)truncated=true;
  }
  if(Array.isArray(raw.todos)) {
    input.todos=raw.todos.slice(0,TODO_LIMIT).map(todo=>todo && typeof todo==='object' ? {
      content:String(todo.content ?? todo.subject ?? '').slice(0,500),status:String(todo.status ?? '').slice(0,32),
      ...(typeof todo.activeForm==='string'?{activeForm:todo.activeForm.slice(0,500)}:{}),
    } : {content:String(todo ?? '').slice(0,500),status:''});
    if(raw.todos.length>TODO_LIMIT)truncated=true;
  }
  if(!KNOWN_TOOLS.has(name) && Object.keys(raw).length) {
    const shown=preview(raw,2048);
    input.inputPreview=shown.text;
    if(shown.truncated)truncated=true;
  }
  return {input,truncated};
}
// 子 Agent 的正文（--forward-subagent-text）只给实时卡片最后一段，完整正文在原生子 Agent 记录里。
function compactSubagent(subagent) {
  if(!subagent || typeof subagent!=='object')return undefined;
  const text=typeof subagent.text==='string'?subagent.text:'';
  return {...subagent,text:text.length>2000?'…'+text.slice(-2000):text,textLength:text.length,
    thinking:undefined};
}
function compactClaudeTools(cards,{hubSessionId,threadId}) {
  return cards.map(card=>!card.toolCalls?.length?card:{...card,toolCalls:card.toolCalls.map(tool=>{
    const key=tool.input && typeof tool.input==='object'?tool.input:null;
    let compact=key && cached.get(key);
    if(!compact || compact.fullOutput!==tool.output) {
      const {input,truncated}=compactInput(tool.name,tool.input);
      const images=collectToolImages(tool.output);
      const shown=images.some(image=>image.data)?withoutImageData(tool.output):tool.output;
      compact={input,inputTruncated:truncated,output:tool.output==null?'':preview(shown).text,fullOutput:tool.output,
        images:images.length?toolImageMeta(images):null};
      if(key)cached.set(key,compact);
    }
    return {...tool,input:compact.input,...(compact.inputTruncated?{inputTruncated:true}:{}),output:compact.output,
      ...(compact.images?{images:compact.images}:{}),
      ...(tool.subagent?{subagent:compactSubagent(tool.subagent)}:{}),resultTruncated:tool.output!=null,
      resultRef:{source:'claude-stream-json',hubSessionId,threadId,userMessageId:card.userMessageId,itemId:tool.id}};
  })});
}
const asText=value=>typeof value==='string'?value:JSON.stringify(value ?? '',null,2);

// A restored frame carries only a preview-sized head of its tool output (see
// core/native-transcript-trim.js); the provider transcript still holds all of
// it. Streaming and line-filtering keeps this off the main thread's critical
// path — a synchronous read of a multi-megabyte transcript would stall the
// window on a click. A live session never reaches here: its in-memory frames
// are untrimmed.
async function readTrimmedFromTranscript(session,toolUseId) {
  const file=typeof session.historyPath==='function'?session.historyPath():null;
  return readToolResultFromTranscriptFile(file,toolUseId);
}

async function readToolResultFromTranscriptFile(file,toolUseId) {
  if(!file || !toolUseId)return null;
  let stream;
  try { stream=fs.createReadStream(file,{encoding:'utf8'}); }
  catch { return null; }
  const lines=readline.createInterface({input:stream,crlfDelay:Infinity});
  try {
    for await (const line of lines) {
      // Parsing every frame of a large transcript is the cost this avoids.
      if(!line.includes(toolUseId))continue;
      let frame;
      try { frame=JSON.parse(line); } catch { continue; }
      // 旁链/元信息行的 content 是字符串，也可能含这个 id（#1064），跳过即可。
      const content=frame?.message?.content;
      const block=Array.isArray(content) && content.find(b=>b && b.type==='tool_result' && b.tool_use_id===toolUseId);
      if(block)return asText(block.content);
    }
    return null;
  }
  catch { return null; }
  finally { lines.close(); stream.destroy(); }
}

async function readClaudeToolResult(session,reference) {
  if(reference.threadId!==session.sessionId)throw Error('工具详情不属于当前 Claude 会话');
  const record=[...session.records.values(),...session.activities.records.values()].find(record=>record.userMessageId===reference.userMessageId);
  for(const frame of record?.messages?.values() || []) {
    const content=frame?.message?.content;
    const result=Array.isArray(content) && content.find(block=>block?.type==='tool_result' && block.tool_use_id===reference.itemId);
    if(!result)continue;
    if(!result.hubTrimmed)return asText(result.content);
    const full=await readTrimmedFromTranscript(session,reference.itemId);
    if(full!=null)return full;
    // The head Hub kept is still worth showing, but never as if it were whole.
    return `［Claude 原生记录中已找不到这段工具输出的全文（原长 ${result.hubTrimmed.bytes} 字），`
      + `以下是 Hub 保留的开头 ${result.hubTrimmed.kept} 字］\n\n`+asText(result.content);
  }
  throw Error('未找到完整 Claude 工具来源，请重新载入会话');
}
// 「查看全文」同时给完整入参：实时快照里的入参是截短的，原件只在会话内存里的 tool_use 块上。
function readClaudeToolInput(session,reference) {
  if(reference.threadId!==session.sessionId)throw Error('工具详情不属于当前 Claude 会话');
  const record=[...session.records.values(),...session.activities.records.values()].find(record=>record.userMessageId===reference.userMessageId);
  for(const frame of record?.messages?.values() || []) {
    const block=frame.message?.content?.find?.(block=>block?.type==='tool_use' && block.id===reference.itemId);
    if(block)return asText(block.input ?? {});
  }
  throw Error('未找到完整 Claude 工具入参，请重新载入会话');
}
module.exports={compactClaudeTools,readClaudeToolResult,readClaudeToolInput,readToolResultFromTranscriptFile};
