// Daily-use protocol adapters (v0.1).
// Only *normalization* lives here: it trims client requests down to the shape the
// existing, already-verified converters and the personal L1 provider accept.
// The protocol conversion itself is reused unchanged:
//   Claude  /v1/messages        -> clients/20261105-messages-converter-codex.mjs
//   Codex   /v1/responses       -> proxy/20261105-responses-converter-codex.mjs
//   DSH     /v1/chat/completions -> passthrough (already OpenAI chat shape)
import {convertMessagesRequest,convertChatResponse} from './messages-converter.mjs';
import {convertResponsesRequest,convertChatToResponses} from './responses-converter.mjs';

export const MODEL_GLM='GLM-5.2-WX';
export const MODEL_DS='deepseek-v4.1-flash-1017';
export const MODELS=Object.freeze([MODEL_GLM,MODEL_DS]);
export const KIND=Symbol('daily-client-kind'); // non-enumerable routing tag, never serialized
const REPLAY_MARKER='codeagent-chat-reasoning-v1';
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const refused=(message,status=422)=>Object.assign(new Error(message),{code:'unsupported_protocol',status});
// 上游收不了的非文字块换成中性占位（2026-12-11：不写「只支持文本」一类话，免得模型转述成 Hub 不能读图；图片路径仍在用户原文里）。
const placeholder=type=>type==='document'?'[文档内容没有传给模型，PDF 请先转成文字]':/image/i.test(String(type))?'[图片]':`[${type}]`;

export function resolveModel(name,defaultModel){
  if(MODELS.includes(name))return name;
  const lower=typeof name==='string'?name.toLowerCase():'';
  if(lower.includes('glm'))return MODEL_GLM;
  if(lower.includes('deepseek')||lower==='ds')return MODEL_DS;
  return defaultModel; // e.g. claude-haiku-* background calls from Claude Code
}
// chat 要求一次 assistant 发出的所有工具调用先收齐，再接 user。工具回传中
// 夹带的提醒、工具图片等也会转换成 user。只调整本批 ID 完整匹配的结果；
// 不跨系统指令或下一条助手消息，不补造缺失结果，也不合并用户消息。
function groupToolResults(rows) {
  for (let i = 0; i < rows.length; i++) {
    const calls = rows[i].role === 'assistant' && rows[i].tool_calls;
    if (!calls?.length) continue;
    let end = i + 1, left = calls.length, split = false;
    while (left && end < rows.length) {
      if (rows[end].role === 'tool') left--;
      else if (rows[end].role === 'user') split = true;
      else break;
      end++;
    }
    if (left || !split) continue;
    const pending = new Set(calls.map(c => c.id));
    if (pending.size !== calls.length || calls.some(c => typeof c.id !== 'string' || !c.id.trim())) continue;
    const tools = [], notes = [];
    for (let j = i + 1; j < end; j++) {
      const row = rows[j];
      if (row.role === 'user') notes.push(row);
      else if (pending.delete(row.tool_call_id)) tools.push(row);
      else break;
    }
    if (pending.size) continue;
    let at = i + 1;
    for (const row of tools) rows[at++] = row;
    for (const row of notes) rows[at++] = row;
    i = end - 1;
  }
}

function tag(body,kind) {
  // 三个适配器在此处都已新建 messages，原始输入和原生协议直通不受影响。
  groupToolResults(body.messages);
  Object.defineProperty(body,KIND,{value:kind,enumerable:false});
  return body;
}
function capTokens(value,cap){return Number.isSafeInteger(value)&&value>0?Math.min(value,cap):undefined;}

// ---------- Claude Code (Anthropic Messages) ----------
function claudeTextBlocks(content){
  if(typeof content==='string')return content;
  if(!Array.isArray(content))return '';
  return content.map(b=>b?.type==='text'?{type:'text',text:String(b.text??'')}:{type:'text',text:placeholder(b?.type||'unknown')});
}
// images（Issue #191）：公司线路保留用户贴的 image 块和 tool_result 里的图，其余照旧换占位文字。
const claudeImage=b=>b?.type==='image'&&object(b.source)?{type:'image',source:{type:b.source.type,media_type:b.source.media_type,data:b.source.data}}:null;
function claudeToolContent(content,images){
  if(!images||!Array.isArray(content)||!content.some(b=>b?.type==='image'))return claudeTextBlocks(content);
  return content.map(b=>b?.type==='text'?{type:'text',text:String(b.text??'')}:claudeImage(b)||{type:'text',text:placeholder(b?.type||'unknown')});
}
function normalizeClaudeMessages(messages,images=false){
  const out=[];
  for(const msg of Array.isArray(messages)?messages:[]){
    if(!object(msg))continue;
    if(typeof msg.content==='string'){out.push({role:msg.role,content:msg.content});continue;}
    const blocks=[];
    for(const b of Array.isArray(msg.content)?msg.content:[]){
      if(!object(b))continue;
      if(b.type==='text')blocks.push({type:'text',text:String(b.text??'')});
      else if(b.type==='tool_use'&&msg.role==='assistant')blocks.push({type:'tool_use',id:b.id,name:b.name,input:object(b.input)?b.input:{}});
      else if(b.type==='tool_result'&&msg.role==='user')blocks.push({type:'tool_result',tool_use_id:b.tool_use_id,is_error:b.is_error===true,content:claudeToolContent(b.content??'',images)});
      else if(images&&b.type==='image'&&msg.role==='user'&&claudeImage(b))blocks.push(claudeImage(b));
      else if(b.type==='thinking'&&msg.role==='assistant'){if(b.signature===REPLAY_MARKER)blocks.push({type:'thinking',thinking:String(b.thinking??''),signature:REPLAY_MARKER});}
      else if(['redacted_thinking','server_tool_use','web_search_tool_result'].includes(b.type))continue;
      else blocks.push({type:'text',text:placeholder(b.type||'unknown')});
    }
    out.push({role:msg.role,content:blocks});
  }
  return out;
}
// 客户端选的思考档位照传给上游（2026-11-27 黄区实测：CodeAgent --effort low 比 high 输出少约 30%、同任务通过；以前一律改成 high，
// 用户在 Claude Code / DSH 里调低档位不生效）。上游认 low / medium / high，更高的档位都按 high。
export function upstreamEffort(value){const v=String(value||'').toLowerCase();return v==='low'||v==='medium'?v:'high';}
export function resolveClientEffort(explicit,fallback=''){
  const exp=String(explicit||'').trim();
  if(exp)return upstreamEffort(exp);
  const fb=String(fallback||'').trim();
  return fb?upstreamEffort(fb):'high';
}
export function createClaudeAdapter({defaultModel,resolve=null,maxTokensCap=32768,onRequest=()=>{},companyImages=()=>false,onStreamFailure=null,fallbackEffort=null}){
  return {
    convertRequest(body){
      body.model=resolve?resolve(body.model):resolveModel(body.model,defaultModel);
      const thinkingOn=object(body.thinking)&&body.thinking.type!=='disabled';
      const images=companyImages(body.model)===true;
      const clean={model:body.model,messages:normalizeClaudeMessages(body.messages,images),stream:true};
      if(body.system!==undefined)clean.system=claudeTextBlocks(body.system);
      if(Array.isArray(body.tools)){
        const tools=body.tools.filter(t=>object(t)&&(!t.type||t.type==='custom')&&typeof t.name==='string');
        if(tools.length)clean.tools=tools.map(t=>({name:t.name,...(typeof t.description==='string'?{description:t.description}:{}),input_schema:object(t.input_schema)?t.input_schema:{type:'object',properties:{}}}));
      }
      const maxTokens=capTokens(body.max_tokens,maxTokensCap);if(maxTokens)clean.max_tokens=maxTokens;
      if(Number.isFinite(body.temperature))clean.temperature=body.temperature;
      if(Array.isArray(body.stop_sequences)&&body.stop_sequences.length)clean.stop_sequences=body.stop_sequences;
      if(thinkingOn)clean.thinking={type:'enabled'};
      const rawEffort=object(body.output_config)&&typeof body.output_config.effort==='string'?body.output_config.effort:'';
      const effort=resolveClientEffort(rawEffort,typeof fallbackEffort==='function'?fallbackEffort():fallbackEffort);
      const converted=convertMessagesRequest(clean,{mapThinking:()=>({thinking:{type:'enabled'},reasoning_effort:effort}),...(images?{images:true}:{})});
      if(images)converted.messages=budgetChatImages(converted.messages);
      for(const m of converted.messages)if(m.content===null&&!m.tool_calls)m.content='';
      converted.messages=converted.messages.filter(m=>!(m.role==='assistant'&&m.content===''&&!m.tool_calls&&!m.reasoning_content));
      if(converted.messages.length===0)throw refused('Request has no forwardable messages',400);
      onRequest({kind:'claude',model:converted.model,thinking:thinkingOn});
      return tag(converted,'claude');
    },
    convertResponse(response,options){return convertChatResponse(response,{...options,onStreamFailure});},
  };
}
// Collect the converted Anthropic SSE into one non-streaming Message JSON.
export async function collectAnthropicMessage(response){
  // 也收网关原生 /v1/messages 直通的流（gateway-provider NATIVE_MESSAGES）：可能 \r\n 分帧、末尾带 [DONE]、流内 error 帧；
  // 用量 input/缓存在 message_start、output 在 message_delta，两处合并（11-27 Antigravity 审查 P1）。
  const text=(await response.text()).replace(/\r\n/g,'\n');const content=[];let message=null,stopReason=null,usage={input_tokens:0,output_tokens:0},stopped=false;
  const partial=new Map(),open=new Set();
  for(const frame of text.split(/\n\n/)){
    const line=frame.split('\n').find(x=>x.startsWith('data:'));if(!line)continue;
    const payload=line.slice(5).trim();if(!payload||payload==='[DONE]')continue;
    const e=JSON.parse(payload);
    if(e.type==='error')throw refused(String(e.error?.message||'Upstream stream error').slice(0,300),502);
    if(e.type==='message_start'){message=e.message;usage={...usage,...(e.message?.usage||{})};}
    else if(e.type==='content_block_start'){content[e.index]={...e.content_block};open.add(e.index);if(e.content_block.type==='tool_use')partial.set(e.index,'');}
    else if(e.type==='content_block_stop')open.delete(e.index);
    else if(e.type==='message_stop')stopped=true;
    else if(e.type==='content_block_delta'){
      const b=content[e.index];
      if(e.delta.type==='text_delta')b.text+=e.delta.text;
      else if(e.delta.type==='thinking_delta')b.thinking+=e.delta.thinking;
      else if(e.delta.type==='signature_delta')b.signature=(b.signature||'')+e.delta.signature;
      else if(e.delta.type==='input_json_delta')partial.set(e.index,partial.get(e.index)+e.delta.partial_json);
    }else if(e.type==='message_delta'){stopReason=e.delta.stop_reason;usage={...usage,...(e.usage||{})};}
  }
  if(!message)throw refused('Upstream produced no message',502);
  // 残缺的流（12-16 审查 P0，原生直通也会遇到）：没收到 message_stop、有内容块没关、工具参数 JSON 不完整，都报错，
  // 不把半截回答或 {} 工具参数当成功交回（chat 路径的转换器在结尾同样校验，见 messages-converter.mjs）。
  if(!stopped||open.size)throw refused('Upstream stream ended before the message was complete',502);
  for(const [index,json] of partial){let input={};if(json&&json.trim()){try{input=JSON.parse(json);}catch{throw refused('Upstream tool arguments were incomplete',502);}}if(!input||Array.isArray(input)||typeof input!=='object')throw refused('Upstream tool input must be an object',502);content[index].input=input;}
  return {...message,content:content.filter(Boolean),stop_reason:stopReason,usage};
}

// ---------- Codex (OpenAI Responses) ----------
const RESPONSES_FIELDS=new Set(['model','input','instructions','stream','tools','tool_choice','parallel_tool_calls','temperature','max_output_tokens','reasoning','store','include']);
// companyImages：公司上游只认 { type:'image_url', image_url:{ url:data:image… } }（l1-provider.mjs imageParts，读图转述已在真机跑通的形状），
// 所以去掉 detail、只转内联图，外链图换成占位文字。
const INLINE_IMAGE=/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/;
function responsesText(parts,keepImages=false,companyImages=false){
  if(typeof parts==='string')return parts;
  if(!Array.isArray(parts))return '';
  return parts.map(p=>['input_text','output_text','text'].includes(p?.type)&&typeof p.text==='string'?{type:'input_text',text:p.text}
    :keepImages&&p?.type==='input_image'&&typeof p.image_url==='string'&&p.image_url&&(!companyImages||INLINE_IMAGE.test(p.image_url))
      ?{type:'input_image',image_url:p.image_url,...(!companyImages&&typeof p.detail==='string'?{detail:p.detail}:{})}
    :{type:'input_text',text:placeholder(p?.type||'unknown')});
}
// 公司上游的图片预算（Issue #191 复审）：Codex 不存状态，每轮把历史里的图全部重传。只从最新往前留最多 4 张、合计不超 16 MB，
// 单张 base64 超 5 MB 的不发；更早的图换成原来的占位文字，过大的写明原因。单条消息的相邻文字段合并，分段数远低于 l1-provider 的 32 段上限。
const COMPANY_MAX_IMAGES=4,COMPANY_MAX_IMAGE_CHARS=5*1024*1024,COMPANY_MAX_IMAGE_TOTAL=16*1024*1024;
const tooLarge=chars=>`[图片过大未发送：约 ${(chars/1024/1024).toFixed(1)} MB，单张上限 ${COMPANY_MAX_IMAGE_CHARS/1024/1024} MB]`;
function mergeTexts(parts){
  const out=[];
  for(const p of parts){const last=out[out.length-1];if(p.type==='input_text'&&last?.type==='input_text')out[out.length-1]={type:'input_text',text:last.text+'\n'+p.text};else out.push(p);}
  return out;
}
function budgetCompanyImages(input){
  let kept=0,total=0;
  const fit=part=>{
    const chars=part.image_url.length;
    if(chars>COMPANY_MAX_IMAGE_CHARS)return {type:'input_text',text:tooLarge(chars)};
    if(kept>=COMPANY_MAX_IMAGES||total+chars>COMPANY_MAX_IMAGE_TOTAL)return {type:'input_text',text:placeholder('input_image')};
    kept++;total+=chars;return part;
  };
  const out=input.slice();
  for(let i=out.length-1;i>=0;i--){
    const item=out[i],key=!item.type||item.type==='message'?'content':(item.type==='function_call_output'||item.type==='custom_tool_call_output')?'output':'';
    const parts=key&&Array.isArray(item[key])?item[key]:null;
    if(!parts||!parts.some(p=>p?.type==='input_image'))continue;
    const next=new Array(parts.length);
    for(let j=parts.length-1;j>=0;j--)next[j]=parts[j]?.type==='input_image'?fit(parts[j]):parts[j];
    out[i]={...item,[key]:mergeTexts(next)};
  }
  return out;
}
// 同一套预算用在 chat 消息上（Claude、DSH 入口，Issue #191 统一图片）：只看 user 消息里的 image_url 段。
// 图全被降级的消息改回一段文字（公司上游的 user 多段内容必须至少有一张图）。
const TOOL_PICS=Symbol('toolPics');
function budgetChatImages(messages){
  let kept=0,total=0;
  const fit=part=>{
    const chars=String(part.image_url?.url||'').length;
    if(chars>COMPANY_MAX_IMAGE_CHARS)return {type:'text',text:tooLarge(chars)};
    if(kept>=COMPANY_MAX_IMAGES||total+chars>COMPANY_MAX_IMAGE_TOTAL)return {type:'text',text:placeholder('image_url')};
    kept++;total+=chars;return {type:'image_url',image_url:{url:part.image_url.url}};
  };
  const out=messages.slice();
  for(let i=out.length-1;i>=0;i--){
    const m=out[i];
    if(m.role!=='user'||!Array.isArray(m.content)||!m.content.some(p=>p?.type==='image_url'))continue;
    const next=new Array(m.content.length);
    for(let j=m.content.length-1;j>=0;j--)next[j]=m.content[j]?.type==='image_url'?fit(m.content[j]):m.content[j];
    const merged=[];
    for(const p of next){const last=merged[merged.length-1];if(p.type==='text'&&last?.type==='text')merged[merged.length-1]={type:'text',text:last.text+'\n'+p.text};else merged.push(p);}
    out[i]={...m,content:merged.some(p=>p.type==='image_url')?merged:merged.map(p=>p.text).join('\n')};
  }
  return out;
}
const summaryText=item=>Array.isArray(item?.summary)?item.summary.filter(p=>p?.type==='summary_text'&&typeof p.text==='string').map(p=>p.text).join(''):'';
const CODEX_ITEMS=new Set(['reasoning','function_call','custom_tool_call','function_call_output','custom_tool_call_output','message']);
function normalizeCodexTools(tools){
  const out=[];
  for(const t of Array.isArray(tools)?tools:[]){
    if(!object(t))continue;
    if(t.type==='function'&&typeof t.name==='string'){const {strict,...rest}=t;out.push(rest);}
    else if(t.type==='custom'&&typeof t.name==='string')out.push({type:'custom',name:t.name,...(t.description!==undefined?{description:t.description}:{}),...(t.format!==undefined?{format:t.format}:{})});
    else if(t.type==='namespace'&&Array.isArray(t.tools)){const inner=normalizeCodexTools(t.tools);if(inner.length)out.push({type:'namespace',name:t.name,...(t.description!==undefined?{description:t.description}:{}),tools:inner});}
    // web_search / local_shell / image_generation etc. are dropped: no upstream equivalent.
  }
  return out;
}
// chat 出口没有 Responses 的 text.format。只把客户端明确要求的单标题结构
// 转成固定格式提示，不复制请求里的描述、枚举或任意键名，也不改普通会话和工具列表。
function applyTitleFormat(format, messages) {
  const schema = format?.schema;
  if (format?.type !== 'json_schema' || schema?.type !== 'object' ||
      !object(schema.properties) || Object.keys(schema.properties).length !== 1 ||
      schema.properties.title?.type !== 'string' ||
      !Array.isArray(schema.required) || schema.required.length !== 1 || schema.required[0] !== 'title') return;
  const hint = '最终只返回一个 JSON 对象，唯一字段 title 的值为字符串，不加代码块或额外说明。';
  const first = messages[0];
  if (first?.role === 'system' && typeof first.content === 'string') first.content += '\n' + hint;
  else messages.unshift({ role: 'system', content: hint });
}

export function createCodexAdapter({defaultModel,resolve=null,maxTokensCap=32768,maxReasoningItems=4096,maxReasoningBytes=64*1024*1024,onRequest=()=>{},keepImages=false,companyImages=false,requireUpstreamModel=true,failureWho='',onModelAlias=null,onStreamFailure=null,fallbackEffort=null}){
  const store=new Map();let bytes=0;
  const toolArgs=new Map(); // call id -> original custom-tool argument text, newest maxReasoningItems kept
  const rememberToolArguments=(id,value)=>{toolArgs.delete(id);toolArgs.set(id,value);while(toolArgs.size>maxReasoningItems)toolArgs.delete(toolArgs.keys().next().value);};
  const remember=(id,value)=>{
    if(store.has(id)){bytes-=Buffer.byteLength(store.get(id));store.delete(id);}
    store.set(id,value);bytes+=Buffer.byteLength(value);
    for(const [old,v] of store){if(store.size<=maxReasoningItems&&bytes<=maxReasoningBytes)break;store.delete(old);bytes-=Buffer.byteLength(v);} // oldest first
  };
  return {
    convertRequest(body){
      // The transport passes this same object as `request` to the response side,
      // so the resolved model must be written back in place.
      body.model=resolve?resolve(body.model):resolveModel(body.model,defaultModel);
      // keepImages 可以是开关，也可以按模型判断（公司反代按线路判断）。
      const images=typeof keepImages==='function'?keepImages(body.model)===true:keepImages===true;
      const clean={};
      for(const k of Object.keys(body))if(RESPONSES_FIELDS.has(k))clean[k]=body[k];
      clean.store=false;delete clean.previous_response_id;
      if(clean.include!==undefined){clean.include=(Array.isArray(clean.include)?clean.include:[]).filter(x=>x==='reasoning.encrypted_content');if(!clean.include.length)delete clean.include;}
      if(clean.tools!==undefined)clean.tools=normalizeCodexTools(clean.tools);
      if(clean.tool_choice!==undefined&&typeof clean.tool_choice!=='string')clean.tool_choice='auto';
      const input=typeof clean.input==='string'?[{role:'user',content:clean.input}]:Array.isArray(clean.input)?clean.input:[];
      clean.input=input.filter(item=>object(item)&&(item.type===undefined||CODEX_ITEMS.has(item.type))).map(item=>{
        if(!item.type||item.type==='message')return {...item,content:responsesText(item.content,images&&item.role==='user',companyImages)};
        if(item.type==='function_call_output'||item.type==='custom_tool_call_output')return {...item,output:responsesText(item.output,images,companyImages)};
        return item;
      });
      if(images&&companyImages)clean.input=budgetCompanyImages(clean.input);
      // 思考档按 Codex 请求里的 reasoning.effort 走；没给时优先走会话思考档（如本机反代默认 low），独立无回调调用保持 high。
      const rawEffort=object(body.reasoning)?body.reasoning.effort:body.reasoning_effort;
      const effort=resolveClientEffort(rawEffort,typeof fallbackEffort==='function'?fallbackEffort():fallbackEffort);
      clean.reasoning={effort};
      // Reasoning replay: this process's store first; after a restart or eviction, the full thinking text
      // the client echoes back in the item's summary (Hub sends the whole thinking there). Tool history
      // without any reasoning item is normal when the model did not think (DeepSeek often does not).
      const converted=convertResponsesRequest(clean,{mapReasoning:()=>({thinking:{type:'enabled'},reasoning_effort:effort}),
        resolveReasoning:item=>store.get(item.id)??summaryText(item),resolveToolArguments:id=>toolArgs.get(id),images});
      // The verified Codex upstream contract requires exactly these controls.
      converted.tool_choice='auto';converted.parallel_tool_calls=true;delete converted.top_p;
      // 空工具表（Codex 上下文压缩等）在各上游出口统一去掉（tool-fields.cjs withoutEmptyTools），这里不再各删一份。
      for(const t of converted.tools||[])if(t.function&&t.function.strict!==false)delete t.function.strict;
      const maxTokens=capTokens(converted.max_tokens,maxTokensCap);if(maxTokens)converted.max_tokens=maxTokens;else delete converted.max_tokens;
      for(const m of converted.messages)if(m.content===null&&!m.tool_calls)m.content='';
      applyTitleFormat(body.text?.format, converted.messages);
      onRequest({kind:'codex',model:converted.model,thinking:true});
      return tag(converted,'codex');
    },
    convertResponse(response,options){return convertChatToResponses(response,{...options,rememberReasoning:remember,rememberToolArguments,requireUpstreamModel,failureWho,onModelAlias,onStreamFailure});},
    stats:()=>({reasoningItems:store.size,reasoningBytes:bytes}),
  };
}

// ---------- DSH (OpenAI Chat Completions passthrough) ----------
const CHAT_FIELDS=['model','messages','stream','tools','temperature','max_tokens','stop'];
function chatText(content,keepImages=false){
  if(typeof content==='string'||content===null)return content;
  if(!Array.isArray(content))return '';
  // 读图转述（Hub 的 vision 功能，会话标识 feature-vision*）才保留图片：其余请求照旧把图片换成占位文字，默认行为不变。
  if(keepImages&&content.some(chatImageUrl))return content.map(p=>{
    const url=chatImageUrl(p);
    return url?{type:'image_url',image_url:{url}}:{type:'text',text:p?.type==='text'&&typeof p.text==='string'?p.text:placeholder(p?.type||'unknown')};
  });
  return content.map(p=>p?.type==='text'&&typeof p.text==='string'?p.text:placeholder(p?.type||'unknown')).join('\n');
}
// 只认 data:image/… 内联图（Hub 自己读本机文件转的），不转发外链地址。
function chatImageUrl(p){
  if(p?.type!=='image_url')return '';
  const url=typeof p.image_url==='string'?p.image_url:p.image_url?.url;
  return typeof url==='string'&&/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(url)?url:'';
}
// chat_template_kwargs（关思考开关，如 {enable_thinking:false}）只在网关会话放行（2026-11-29 会议实时字幕要关思考）：网关透传给 vLLM，
// 黄区实测 qwen3.8-27b、deepseek-v4.1-flash 关掉后单句 0.5–1.2 秒；公司上游不认这个字段（l1-provider 未核实字段一律 422），公司会话照旧剥掉。
// 只留布尔、数字、短字符串这类开关值，不转发嵌套对象。
function templateKwargs(value){
  if(!object(value))return undefined;
  const out={};for(const [k,v] of Object.entries(value))if(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)&&(typeof v==='boolean'||Number.isFinite(v)||(typeof v==='string'&&v.length<=64)))out[k]=v;
  return Object.keys(out).length?out:undefined;
}
export function createDshAdapter({defaultModel,resolve=null,maxTokensCap=32768,onRequest=()=>{},keepTemplateKwargs=()=>false,keepImages=()=>false,companyImages=()=>false,fallbackEffort=null}){
  return {
    convertRequest(body){
      body.model=resolve?resolve(body.model):resolveModel(body.model,defaultModel);
      const clean={};for(const k of CHAT_FIELDS)if(body[k]!==undefined)clean[k]=body[k];
      clean.stream=true;
      const kwargs=keepTemplateKwargs()?templateKwargs(body.chat_template_kwargs):undefined;if(kwargs)clean.chat_template_kwargs=kwargs;
      if(typeof clean.max_tokens!=='number'&&Number.isSafeInteger(body.max_completion_tokens))clean.max_tokens=body.max_completion_tokens;
      const maxTokens=capTokens(clean.max_tokens,maxTokensCap);if(maxTokens)clean.max_tokens=maxTokens;else delete clean.max_tokens;
      const thinkingOn=(object(body.thinking)&&body.thinking.type!=='disabled')||(typeof body.reasoning_effort==='string'&&!object(body.thinking));
      if(thinkingOn){clean.thinking={type:'enabled'};clean.reasoning_effort=resolveClientEffort(body.reasoning_effort,typeof fallbackEffort==='function'?fallbackEffort():fallbackEffort);}
      // keepImages：读图转述自己的请求，图片原样保留、不走预算。companyImages（Issue #191）：公司线路，
      // user 图照留，tool 消息里的图（Qwen / pi / OpenCode 等读图工具返回的）补成紧随的 user 消息，再按预算裁剪。
      const legacyImages=keepImages()===true,company=!legacyImages&&companyImages(clean.model)===true,images=legacyImages||company;
      let messages=(Array.isArray(body.messages)?body.messages:[]).filter(object).map(m=>{
        const role=m.role==='developer'?'system':m.role;
        const out={role,content:chatText(m.content,images&&role==='user')};
        if(out.content===null&&!(role==='assistant'&&Array.isArray(m.tool_calls)))out.content='';
        if(role==='assistant'&&Array.isArray(m.tool_calls)&&m.tool_calls.length)out.tool_calls=m.tool_calls.map(c=>({id:c.id,type:'function',function:{name:c.function?.name,arguments:typeof c.function?.arguments==='string'?c.function.arguments:JSON.stringify(c.function?.arguments??{})}}));
        else if(out.content===null)out.content='';
        if(role==='tool'&&typeof m.tool_call_id==='string')out.tool_call_id=m.tool_call_id;
        if(role==='assistant'&&typeof m.reasoning_content==='string'&&m.reasoning_content)out.reasoning_content=m.reasoning_content;
        if(company&&role==='tool'&&Array.isArray(m.content)&&m.content.some(chatImageUrl)){
          const pics=m.content.map(chatImageUrl).filter(Boolean).map(url=>({type:'image_url',image_url:{url}}));
          const words=m.content.filter(p=>!chatImageUrl(p)).map(p=>p?.type==='text'&&typeof p.text==='string'?p.text:placeholder(p?.type||'unknown')).join('\n');
          out.content=(words?words+'\n':'')+`[${pics.length} image(s) attached in the next message]`;
          Object.defineProperty(out,TOOL_PICS,{value:pics,enumerable:false});
        }
        return out;
      });
      if(company){
        const withPics=[];let pending=[];
        const flushPics=()=>{if(pending.length){withPics.push({role:'user',content:[{type:'text',text:'Image(s) returned by the tool call above:'},...pending]});pending=[];}};
        for(const m of messages){if(m.role!=='tool')flushPics();withPics.push(m);if(m[TOOL_PICS])pending.push(...m[TOOL_PICS]);}
        flushPics();
        messages=budgetChatImages(withPics);
      }
      clean.messages=messages;
      if(Array.isArray(clean.tools))clean.tools=clean.tools.filter(t=>t?.type==='function'&&object(t.function)).map(t=>({type:'function',function:{name:t.function.name,
        ...(typeof t.function.description==='string'?{description:t.function.description}:{}),parameters:object(t.function.parameters)?t.function.parameters:{type:'object',properties:{}}}}));
      onRequest({kind:'dsh',model:clean.model,thinking:thinkingOn});
      return tag(clean,'dsh');
    },
    convertResponse(response){return response;}, // bytes pass through unchanged
  };
}
