'use strict';

// Stop traversing when the preview is full. JSON.stringify(...).slice(...) still
// serializes megabytes of hidden tool output on every text update.
function preview(value, limit = 2048) {
  let text = '', truncated = false;
  function append(part) {
    const remaining = limit-text.length;
    if (part.length>remaining) truncated = true;
    text += part.slice(0, Math.max(0,remaining));
  }
  function visit(value, depth = 0) {
    if(text.length>=limit || depth>12){truncated=true;return;}
    if(typeof value==='string'){append(value);return;}
    if(value==null || typeof value!=='object'){append(String(value));return;}
    const array=Array.isArray(value);append(array?'[':'{');
    let first=true;
    for(const key of Object.keys(value)) {
      if(text.length>=limit){truncated=true;break;}
      if(!first)append(', ');first=false;
      if(!array)append(key+': ');
      visit(value[key],depth+1);
    }
    append(array?']':'}');
  }
  visit(value);
  return {text,truncated};
}
const cache = new WeakMap();
function toolPreview(tool, {hubSessionId,threadId,turnId}) {
  const item = tool.input;
  let compact=cache.get(item);
  if(!compact) {
    const output=item.result ?? item.content ?? item.error;
    const result=output==null?{text:'',truncated:false}:preview(output);
    // Preserve the normal activity summary and changed-file identity, without
    // putting rawOutput / repeated content copies into renderer snapshots.
    const input={id:item.id,type:item.type,title:item.title,kind:item.kind,locations:item.locations,...(item.hubTool?{hubTool:item.hubTool}:{})};
    for(const key of ['file_path','path','command','pattern','query','url','target_path','destination','new_path']) {
      const value=item.rawInput?.[key] ?? item[key];
      if(typeof value==='string')input[key]=value.slice(0,512);
    }
    compact={input,output:result.text,resultTruncated:output!=null,
      resultPreviewTruncated:result.truncated};
    cache.set(item,compact);
  }
  return {...tool,...compact,resultRef:{hubSessionId,threadId,turnId,itemId:item.id}};
}
// CodeAgent-Lite 归一过的工具（core/codeagent-serve-client.js normalizeTool 写进 item.hubTool）：按 Claude 工具名和字段交给卡片，
// 卡片沿用现成的工具图标、改动 diff（有上限的 editDiff，不传改动原文）、改动文件标签和待办清单。
const LIGHT_KEYS = ['file_path', 'command', 'description', 'pattern', 'url', 'query', 'subagent_type'];
const hubCache = new WeakMap();
function hubToolView(tool) {
  const item = tool.input || {};
  const hub = item.hubTool;
  if (!hub || typeof hub.name !== 'string') return tool;
  let extra = hubCache.get(hub);
  if (!extra) {
    const input = {};
    for (const key of LIGHT_KEYS) if (typeof hub.input?.[key] === 'string') input[key] = hub.input[key].slice(0, 2048);
    if (Array.isArray(hub.input?.todos)) input.todos = hub.input.todos;
    const diff = hub.partial ? null : require('./claude-edit-diff').editDiff(hub.name, hub.input);
    extra = { input, ...(diff ? { editDiff: diff } : {}) };
    hubCache.set(hub, extra);
  }
  const { hubTool, rawInput, ...rest } = item;
  void hubTool; void rawInput;
  return { ...tool, name: hub.name, input: { ...rest, ...extra.input, title: item.title }, ...(extra.editDiff ? { editDiff: extra.editDiff } : {}) };
}
module.exports = { preview, toolPreview, hubToolView };
