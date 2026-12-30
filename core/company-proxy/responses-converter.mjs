import { midStreamMessage, midStreamLogLine, upstreamStreamError, responsesFailedEvent } from './failure-text.mjs';
import { randomUUID, createHash } from 'node:crypto';
const error = (message, status = 422) => Object.assign(new Error(message), { status, code: 'unsupported_protocol' });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const requestFields = new Set([
  'model', 'input', 'instructions', 'stream', 'tools', 'tool_choice',
  'parallel_tool_calls', 'temperature', 'top_p', 'max_output_tokens',
  'reasoning', 'text', 'store', 'previous_response_id', 'include',
  'prompt_cache_key', 'client_metadata', 'metadata',
]);
function toolEntries(tools = [], namespace = null) {
  return tools.flatMap(tool => tool.type === 'namespace'
    ? toolEntries(tool.tools, namespace ? `${namespace}.${tool.name}` : tool.name)
    : [{ tool, namespace, wireName: namespace ? `ns_${createHash('sha256').update(`${namespace}.${tool.name}`).digest('hex').slice(0, 24)}` : tool.name }]);
}
function wireName(name, namespace) { return namespace ? `ns_${createHash('sha256').update(`${namespace}.${name}`).digest('hex').slice(0, 24)}` : name; }
function text(parts) {
  if (typeof parts === 'string') return parts;
  if (!Array.isArray(parts)) throw error('Expected text content');
  return parts.map(part => {
    if (!['input_text', 'output_text', 'text'].includes(part.type) || typeof part.text !== 'string') throw error('Unsupported non-text content');
    return part.text;
  }).join('\n');
}
// 用户消息里带图（images 打开时）：转成 chat 的多段内容 [{type:'text'},{type:'image_url'}]；没有图时仍是一段文字。
function userContent(parts, images) {
  if (!images || !Array.isArray(parts) || !parts.some(part => part?.type === 'input_image')) return text(parts);
  return parts.map(part => {
    if (part?.type === 'input_image') {
      if (typeof part.image_url !== 'string' || !part.image_url) throw error('Unsupported image content');
      return { type: 'image_url', image_url: { url: part.image_url, ...(typeof part.detail === 'string' ? { detail: part.detail } : {}) } };
    }
    return { type: 'text', text: text([part]) };
  });
}
// Custom tool input goes upstream as {"input": "..."}. When the original argument text from the
// upstream turn is still known and says the same thing, it is replayed byte for byte.
function customArguments(item, resolveToolArguments) {
  const original = resolveToolArguments?.(item.call_id);
  if (typeof original === 'string') {
    try {
      const parsed = JSON.parse(original);
      if (object(parsed) && Object.keys(parsed).length === 1 && parsed.input === item.input) return original;
    } catch { /* fall through */ }
  }
  return JSON.stringify({ input: item.input });
}
export function convertResponsesRequest(body, { mapReasoning, mapText, resolveReasoning, resolveToolArguments, images = false } = {}) {
  if (!body || typeof body.model !== 'string') throw error('model is required', 400);
  for (const key of Object.keys(body)) {
    if (!requestFields.has(key)) throw error(`Unsupported request field: ${key}`);
  }
  if (body.include !== undefined && (!Array.isArray(body.include) || body.include.some(value => value !== 'reasoning.encrypted_content'))) {
    throw error('Unsupported response include selection');
  }
  if (body.previous_response_id) throw error('previous_response_id requires a verified conversation store');
  if (body.store === true) throw error('Persistent response storage is not implemented');
  const messages = [];
  if (body.instructions) messages.push({ role: 'system', content: text(body.instructions) });
  const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input;
  if (!Array.isArray(input)) throw error('input must be text or an array', 400);
  // One upstream assistant turn may come back from the client as several items in either order:
  // [reasoning] [message] [tool calls...] or [reasoning] [tool calls...] [message]. They are folded
  // into one assistant message until a tool output or another role starts. Reasoning is optional:
  // a model that produced no thinking leaves tool history without any reasoning item, and that is
  // valid. A reasoning item that is present but cannot be replayed is refused (thinking was lost).
  let reasoning = '';
  let turn = null; // the assistant message still open for the current upstream turn
  const openTurn = () => {
    if (!turn) { turn = { role: 'assistant', content: null }; messages.push(turn); }
    if (reasoning) { turn.reasoning_content = (turn.reasoning_content || '') + reasoning; reasoning = ''; }
    return turn;
  };
  let toolImages = [];
  const flushToolImages = () => {
    if (!toolImages.length) return;
    messages.push({ role: 'user', content: [{ type: 'text', text: 'Image(s) returned by the tool call above:' }, ...toolImages] });
    toolImages = [];
  };
  // 旧轮次的思考不再回放（2026-12-07）：只有最后一条用户消息之后（当前还没答完的工具链）的思考带回上游；
  // 更早轮次的思考只保留「它开启了新一段回答」这个分段作用，正文不再塞进历史。
  let lastUserIdx = -1;
  input.forEach((item, idx) => { if ((!item?.type || item.type === 'message') && item?.role === 'user') lastUserIdx = idx; });
  for (const [idx, item] of input.entries()) {
    if (item.type !== 'function_call_output' && item.type !== 'custom_tool_call_output') flushToolImages();
    if (item.type === 'reasoning' && idx < lastUserIdx) {
      if (turn && (turn.tool_calls || turn.content !== null)) turn = null;
    } else if (item.type === 'reasoning') {
      const value = resolveReasoning?.(item);
      if (typeof value !== 'string') throw error('Reasoning item needs a verified replay mapping');
      if (!value) throw error('Reasoning item could not be replayed (its thinking text is missing)');
      if (turn && (turn.tool_calls || turn.content !== null)) turn = null; // reasoning after a finished turn starts the next one
      reasoning += value;
    } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      const args = item.type === 'custom_tool_call' ? customArguments(item, resolveToolArguments) : item.arguments;
      const target = openTurn();
      (target.tool_calls ||= []).push({ id: item.call_id, type: 'function', function: { name: wireName(item.name, item.namespace), arguments: args } });
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      turn = null; reasoning = ''; // 没挂上任何回答的半截思考（断流或被打断留下的）不串到下一轮
      // 工具返回图片（Codex 的 view_image：会话里贴的图是以文件路径交给 Codex、由它读图的）：chat 的 tool 消息只收文字，
      // 图片攒起来，等这一批工具结果都排完，再补一条 user 消息带上（images 打开时）。
      const parts = Array.isArray(item.output) ? item.output : null;
      if (images && parts && parts.some(part => part?.type === 'input_image')) {
        const pics = userContent(parts, true).filter(part => part.type === 'image_url');
        const words = parts.filter(part => part?.type !== 'input_image').map(part => text([part])).join('\n');
        messages.push({ role: 'tool', tool_call_id: item.call_id, content: (words ? words + '\n' : '') + `[${pics.length} image(s) attached in the next message]` });
        toolImages.push(...pics);
      } else messages.push({ role: 'tool', tool_call_id: item.call_id, content: text(item.output) });
    } else if (!item.type || item.type === 'message') {
      if (!['system', 'developer', 'user', 'assistant'].includes(item.role)) throw error('Unsupported message role');
      if (item.role === 'assistant') {
        const target = turn && turn.content === null ? turn : (turn = null, openTurn());
        target.content = text(item.content);
        continue;
      }
      turn = null; reasoning = '';
      messages.push({ role: item.role === 'developer' ? 'system' : item.role, content: item.role === 'user' ? userContent(item.content, images) : text(item.content) });
    } else throw error(`Unsupported input item: ${item.type}`);
  }
  // 结尾只剩一段思考、后面没有回答也没有工具调用：是上一次回答中途断流留下的半截（Codex 断流重发会把它带回来，
  // 11-28 黄区夜测 Codex·GLM 走网关重发 4 次都因此被拒 422）。这段思考没挂在任何工具调用上，丢掉让模型重新想即可。
  flushToolImages();
  if (reasoning) reasoning = '';
  const result = { model: body.model, messages, stream: body.stream === true };
  if (body.tools) result.tools = toolEntries(body.tools).map(({ tool, namespace, wireName }) => {
    const description = namespace ? `[Namespace ${namespace}, tool ${tool.name}] ${tool.description || ''}` : tool.description;
    if (tool.type === 'function') return { type: 'function', function: { name: wireName, ...(description !== undefined ? { description } : {}), parameters: tool.parameters, ...(tool.strict !== undefined ? { strict: tool.strict } : {}) } };
    if (tool.type === 'custom') return { type: 'function', function: {
      name: wireName, description: `${description || ''}\nReturn the exact custom tool input in the JSON string field input.${tool.format ? ` Original tool format: ${JSON.stringify(tool.format)}` : ''}`,
      parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false },
    } };
    throw error(`Unsupported tool type: ${tool.type}`);
  });
  if (body.tool_choice !== undefined) {
    if (typeof body.tool_choice === 'string') result.tool_choice = body.tool_choice;
    else if (['function', 'custom'].includes(body.tool_choice.type)) result.tool_choice = { type: 'function', function: { name: wireName(body.tool_choice.name, body.tool_choice.namespace) } };
    else throw error('Unsupported tool choice');
  }
  for (const key of ['parallel_tool_calls', 'temperature', 'top_p']) if (body[key] !== undefined) result[key] = body[key];
  if (body.max_output_tokens !== undefined) result.max_tokens = body.max_output_tokens;
  if (body.reasoning !== undefined) {
    if (!mapReasoning) throw error('reasoning needs a verified upstream mapping');
    Object.assign(result, mapReasoning(body.reasoning));
  }
  if (body.text !== undefined) {
    if (!mapText) throw error('text configuration needs a verified upstream mapping');
    Object.assign(result, mapText(body.text));
  }
  if (result.model !== body.model) throw error('Protocol control mapping must not change the requested model');
  // Only the explicit metadata fields above are omitted. The optional
  // reasoning.encrypted_content selection does not require an opaque value when
  // this upstream supplies none. No native caching or persistence is claimed.
  return result;
}

// custom 工具参数 {"input":"..."} 的流式解码：只认「开头就是 input 这个键」的标准写法，逐段吐出已经完整解码的字符串内容。
// 转义写到一半（\u 只来了几位、代理对只来了高半）先留着等下一段；遇到任何别的写法就停发，剩下的由结尾的整体解析补齐。
const JSON_ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
export function customInputDecoder() {
  let buf = '', stage = 'prefix', stopped = false, carry = '';
  return {
    push(piece) {
      if (stopped) return '';
      buf += piece;
      if (stage === 'prefix') {
        const m = /^\s*\{\s*"input"\s*:\s*"/.exec(buf);
        if (!m) { if (!'{"input":"'.startsWith(buf.replace(/\s+/g, ''))) stopped = true; return ''; }
        buf = buf.slice(m[0].length); stage = 'string';
      }
      if (stage !== 'string') return '';
      let out = carry, i = 0;
      carry = '';
      while (i < buf.length) {
        const ch = buf[i];
        if (ch === '"') { stage = 'end'; break; }
        if (ch !== '\\') { out += ch; i++; continue; }
        if (i + 1 >= buf.length) break;
        const e = buf[i + 1];
        if (e === 'u') {
          if (i + 6 > buf.length) break;
          const hex = buf.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) { stopped = true; break; }
          out += String.fromCharCode(parseInt(hex, 16)); i += 6; continue;
        }
        if (!(e in JSON_ESCAPES)) { stopped = true; break; }
        out += JSON_ESCAPES[e]; i += 2;
      }
      buf = stage === 'string' && !stopped ? buf.slice(i) : '';
      // 高半代理单独发出去会变成非法 UTF-16，留到下一段和低半一起发。
      const last = out.charCodeAt(out.length - 1);
      if (stage === 'string' && !stopped && last >= 0xd800 && last <= 0xdbff) { carry = out.slice(-1); out = out.slice(0, -1); }
      return out;
    },
  };
}

// #2992（12-22）：公司上游在流里回的是后端真实名（maas-deepseek-v4-1-flash-261017），请求里是目录别名
// （maas-deepseek-v4.1-flash-volcengine-codeagent），严格相等就把 Codex 每一轮都掐断。只放过「同一个模型」：
// 两边把 . _ 空格 / 当 -、去掉线路 / 供应商标签后，家族 + 版本 + 规格词必须完全一致；版本段里的数字一律保留。
// 只对「末尾」的 4 位以上日期 / 构建戳网开一面（重档审查 P1：不能放过明确指定的不同日期版本）：
//   两边都有：相同，或短的是长的末尾（1017 ↔ 261017）才算同一个；只有上游有：目录别名不带戳、后端带构建戳，放行；
//   只有请求有：用户明确点了那一版，上游回的不带戳，拦。换家族 / 版本 / 规格、不认识的标签，照旧当成上游换了模型拦下。
const ROUTE_TAGS = new Set(['maas', 'codeagent', 'volcengine', 'volcano', 'ascend', 'wx']);
function modelParts(name) {
  const tokens = String(name || '').toLowerCase().replace(/[._\s/]+/g, '-').split('-').filter(t => t && !ROUTE_TAGS.has(t));
  // 末尾的 YYYY-MM-DD（gpt-4o-2024-08-06）合成一个 8 位日期戳，按下面同一套日期戳规则比（2026-12-30）。
  if (tokens.length > 3 && /^20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(tokens.slice(-3).join('-'))) tokens.push(tokens.splice(-3).join(''));
  const stamp = tokens.length > 1 && /^\d{4,}$/.test(tokens[tokens.length - 1]) ? tokens.pop() : '';
  return { core: tokens.join('-'), stamp };
}
const sameStamp = (a, b) => a === b || (a.length !== b.length && (a.length > b.length ? a.endsWith(b) : b.endsWith(a)) && Math.min(a.length, b.length) >= 4);
const isBuildDateStamp = s => /^(?:(?:20)?\d{2})?(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(String(s || ''));
const cleanAlias = name => String(name || '').toLowerCase().replace(/-auto$/, '').replace(/^dsv41$/, 'deepseek-v4.1-flash');
export function sameUpstreamModel(requested, upstream) {
  if (!requested || !upstream) return false;
  if (requested === upstream) return true;
  const a = modelParts(cleanAlias(requested)), b = modelParts(cleanAlias(upstream));
  if (!a.core || a.core !== b.core) return false;
  if (a.stamp && b.stamp) return sameStamp(a.stamp, b.stamp);
  if (a.stamp && !b.stamp) return isBuildDateStamp(a.stamp); // 目录型号带构建戳、上游只回基础名时与 reply-model.cjs 一致放行
  return true;
}
const logName = v => String(v || '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120);

export async function convertChatToResponses(response, { signal, request, rememberReasoning, rememberToolArguments, requireUpstreamModel = false, failureWho = '', onModelAlias = null, onStreamFailure = null } = {}) {
  if (typeof requireUpstreamModel !== 'boolean') throw error('Invalid upstream model verification option');
  if (!response.ok) return response;
  if (!response.body || !(response.headers.get('content-type') || '').includes('text/event-stream')) throw error('Responses bridge requires Chat SSE', 502);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let cancelled = false;
  const cancel = async () => { cancelled = true; await reader.cancel(); };
  const abort = () => { void cancel().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const output = [];
  const id = `resp_${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const tools = new Map(toolEntries(request?.tools).map(entry => [entry.wireName, entry]));
  const envelope = (status, usage = null, incomplete_details = null) => ({ id, object: 'response', created_at: created, status, model: request?.model, output, error: null, incomplete_details, usage });
  const stream = new ReadableStream({
    async start(controller) {
      let sequence = 0, buffer = '', done = false, finish = null, usage = null, modelObserved = false, aliasLogged = false;
      let message = null, messageIndex = null, reasoning = '', reasoningItem = null, reasoningIndex = null;
      const calls = new Map();
      const emit = (type, data) => { if (cancelled) throw signal?.reason || error('Response cancelled', 499); controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data, sequence_number: sequence++ })}\n\n`)); };
      const openCall = state => {
        const definition = tools.get(state.name);
        const custom = definition.tool.type === 'custom';
        state.custom = custom;
        state.item = { id: `${custom ? 'ctc' : 'fc'}_${randomUUID()}`, type: custom ? 'custom_tool_call' : 'function_call', status: 'in_progress', call_id: state.id, name: definition.tool.name, ...(definition.namespace ? { namespace: definition.namespace } : {}), ...(custom ? { input: '' } : { arguments: '' }) };
        if (custom) state.decoder = customInputDecoder();
        state.outputIndex = output.length; output.push(state.item);
        emit('response.output_item.added', { output_index: state.outputIndex, item: { ...state.item } });
      };
      // 普通工具：参数原文逐段转发；custom 工具（apply_patch 等）：从 {"input":"..."} 里边解边发字符串内容，结尾仍整体校验。
      const streamCall = state => {
        if (state.args.length <= state.emittedLen) return;
        const piece = state.args.slice(state.emittedLen);
        state.emittedLen = state.args.length;
        if (!state.custom) { emit('response.function_call_arguments.delta', { item_id: state.item.id, output_index: state.outputIndex, delta: piece }); return; }
        const text = state.decoder.push(piece);
        if (text) { state.item.input += text; emit('response.custom_tool_call_input.delta', { item_id: state.item.id, output_index: state.outputIndex, delta: text }); }
      };
      const accept = raw => {
        if (raw === '[DONE]') { done = true; return; }
        const chunk = JSON.parse(raw);
        if (chunk.error) throw upstreamStreamError(chunk.error);
        if (chunk.model && request?.model && chunk.model !== request.model) {
          if (!sameUpstreamModel(request.model, chunk.model)) throw error('Upstream model identity differs from the requested model', 502);
          // 同一模型的后端真实名：放行，每个响应首次遇到别名时记一次（与「已见到合法模型名」分开记，审查：首块原名、后块别名时漏记）
          if (!aliasLogged) { aliasLogged = true; try { onModelAlias?.({ requested: logName(request.model), upstream: logName(chunk.model) }); } catch { /* 只是日志 */ } }
        }
        if (typeof chunk.model === 'string' && sameUpstreamModel(request?.model, chunk.model)) modelObserved = true;
        if (chunk.usage) usage = { input_tokens: chunk.usage.prompt_tokens ?? 0, output_tokens: chunk.usage.completion_tokens ?? 0, total_tokens: chunk.usage.total_tokens ?? ((chunk.usage.prompt_tokens ?? 0) + (chunk.usage.completion_tokens ?? 0)), input_tokens_details: { cached_tokens: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0 }, output_tokens_details: { reasoning_tokens: chunk.usage.completion_tokens_details?.reasoning_tokens ?? 0 } };
        const choice = chunk.choices?.[0]; if (!choice) return;
        const delta = choice.delta || {};
        if (delta.reasoning_content) {
          if (!rememberReasoning) throw error('Reasoning output needs a replay store', 502);
          if (!reasoningItem) {
            reasoningIndex = output.length;
            reasoningItem = { id: `rs_${randomUUID()}`, type: 'reasoning', summary: [], status: 'in_progress' };
            output.push(reasoningItem);
            emit('response.output_item.added', { output_index: reasoningIndex, item: reasoningItem });
            reasoningItem.summary.push({ type: 'summary_text', text: '' });
            emit('response.reasoning_summary_part.added', { item_id: reasoningItem.id, output_index: reasoningIndex, summary_index: 0, part: reasoningItem.summary[0] });
          }
          reasoning += delta.reasoning_content;
          reasoningItem.summary[0].text = reasoning;
          emit('response.reasoning_summary_text.delta', { item_id: reasoningItem.id, output_index: reasoningIndex, summary_index: 0, delta: delta.reasoning_content });
        }
        if (delta.content) {
          if (typeof delta.content !== 'string') throw error('Unsupported upstream content', 502);
          if (!message) {
            messageIndex = output.length;
            message = { id: `msg_${randomUUID()}`, type: 'message', status: 'in_progress', role: 'assistant', content: [] };
            output.push(message);
            emit('response.output_item.added', { output_index: messageIndex, item: message });
            message.content.push({ type: 'output_text', text: '', annotations: [], logprobs: [] });
            emit('response.content_part.added', { item_id: message.id, output_index: messageIndex, content_index: 0, part: message.content[0] });
          }
          message.content[0].text += delta.content;
          emit('response.output_text.delta', { item_id: message.id, output_index: messageIndex, content_index: 0, delta: delta.content, logprobs: [] });
        }
        for (const call of delta.tool_calls || []) {
          const state = calls.get(call.index) || { id: '', name: '', args: '', item: null, outputIndex: null, emittedLen: 0, decoder: null };
          if (call.id) state.id += call.id;
          if (call.function?.name) state.name += call.function.name;
          if (call.function?.arguments) state.args += call.function.arguments;
          calls.set(call.index, state);
          // 工具调用边收边发（2026-12-07）：以前憋到上游 [DONE] 才发，写大文件时界面 15–40 秒没动静。
          // 名字可能分几段到，所以等到参数开始到（或下一段不再带名字）才认定名字完整、开工具卡片。
          if (!state.item && state.id && state.name && tools.has(state.name) && (!call.function?.name || call.function?.arguments)) openCall(state);
          if (state.item) streamCall(state);
        }
        if (choice.finish_reason) finish = choice.finish_reason;
      };
      try {
        emit('response.created', { response: envelope('in_progress') });
        emit('response.in_progress', { response: envelope('in_progress') });
        while (!done) {
          const read = await reader.read();
          if (cancelled) throw signal?.reason || error('Response cancelled', 499);
          buffer += decoder.decode(read.value, { stream: !read.done });
          buffer = buffer.replace(/\r\n/g, '\n');
          let boundary;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
            const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
            if (data) accept(data);
          }
          if (read.done) break;
        }
        if (!done || !finish || buffer.trim()) throw error('Truncated upstream SSE response', 502);
        if (requireUpstreamModel && !modelObserved) throw error('Upstream model identity was not observed', 502);
        if (!['stop', 'tool_calls', 'length'].includes(finish)) throw error(`Unsupported upstream finish reason: ${logName(finish).slice(0, 40)}`, 502);
        if (reasoning) {
          // Full upstream reasoning is displayed without claiming OpenAI encryption.
          // Replay requires explicit per-session storage owned by the caller.
          await rememberReasoning(reasoningItem.id, reasoning);
          reasoningItem.status = 'completed';
          emit('response.reasoning_summary_text.done', { item_id: reasoningItem.id, output_index: reasoningIndex, summary_index: 0, text: reasoning });
          emit('response.reasoning_summary_part.done', { item_id: reasoningItem.id, output_index: reasoningIndex, summary_index: 0, part: reasoningItem.summary[0] });
          emit('response.output_item.done', { output_index: reasoningIndex, item: reasoningItem });
        }
        // Items finish in output order (reasoning, text, tool calls), so the client's history replays them in that order.
        if (message) {
          message.status = 'completed';
          emit('response.output_text.done', { item_id: message.id, output_index: messageIndex, content_index: 0, text: message.content[0].text, logprobs: [] });
          emit('response.content_part.done', { item_id: message.id, output_index: messageIndex, content_index: 0, part: message.content[0] });
          emit('response.output_item.done', { output_index: messageIndex, item: message });
        }
        // A length stop can arrive before the first argument or just after a valid JSON value.
        // Preserve streamed previews, but never mark a call executable on an unfinished turn.
        if (finish === 'length' && calls.size) {
          for (const state of calls.values()) {
            if (!state.item) continue;
            state.item.status = 'incomplete';
            if (!state.custom) state.item.arguments = state.args;
          }
          emit('response.incomplete', { response: envelope('incomplete', usage, { reason: 'max_output_tokens' }) });
          controller.close();
          return;
        }
        for (const state of calls.values()) {
          if (!state.id || !state.name || !tools.has(state.name)) throw error('Unknown or incomplete tool identity', 502);
          if (!state.item) openCall(state);
          // An upstream tool call without arguments ("") means no arguments.
          if (!state.args.trim()) {
            if (!state.custom) emit('response.function_call_arguments.delta', { item_id: state.item.id, output_index: state.outputIndex, delta: '{}' });
            state.args = '{}'; state.emittedLen = state.args.length;
          } else streamCall(state);
          let parsed;
          try { parsed = JSON.parse(state.args); } catch { throw error('Invalid upstream tool arguments JSON', 502); }
          if (!object(parsed)) throw error('Tool arguments must be a JSON object', 502);
          const { item, custom } = state;
          if (custom && (typeof parsed.input !== 'string' || Object.keys(parsed).some(key => key !== 'input'))) throw error('Custom tool input must use one string field', 502);
          if (custom) {
            // 边解边发的部分只会是完整值的前缀（解码器遇到看不懂的写法就停发），这里补发剩下的。
            if (!parsed.input.startsWith(item.input)) throw error('Custom tool input stream mismatch', 502);
            const rest = parsed.input.slice(item.input.length);
            if (rest) emit('response.custom_tool_call_input.delta', { item_id: item.id, output_index: state.outputIndex, delta: rest });
            item.input = parsed.input;
          }
        }
        // Codex 收到 output_item.done 就可能执行。等本轮所有工具的参数都合法，再按原顺序交付。
        // 参数预览仍沿用上方的流式事件，异常时既不完成前面的工具，也不保存一半的回放。
        for (const state of calls.values()) {
          const { item, outputIndex: output_index, custom } = state;
          if (custom) {
            rememberToolArguments?.(state.id, state.args);
            item.status = 'completed';
            emit('response.custom_tool_call_input.done', { item_id: item.id, output_index, input: item.input });
          } else {
            item.arguments = state.args;
            item.status = 'completed';
            emit('response.function_call_arguments.done', { item_id: item.id, output_index, arguments: item.arguments });
          }
          emit('response.output_item.done', { output_index, item });
        }
        const incomplete = finish === 'length';
        emit(incomplete ? 'response.incomplete' : 'response.completed', { response: envelope(incomplete ? 'incomplete' : 'completed', usage, incomplete ? { reason: 'max_output_tokens' } : null) });
        controller.close();
      } catch (failure) {
        // The client already has response.created: end the stream the protocol's way, with a readable reason.
        if (cancelled || signal?.aborted) { controller.error(failure); return; }
        try { onStreamFailure?.(midStreamLogLine(failure)); } catch { /* 只是日志 */ }
        try {
          controller.enqueue(encoder.encode(responsesFailedEvent(midStreamMessage(failure, { who: failureWho }), envelope('failed', usage), sequence++)));
          controller.close();
        } catch { controller.error(failure); }
      }
      finally { signal?.removeEventListener('abort', abort); await reader.cancel().catch(() => {}); reader.releaseLock(); }
    },
    cancel,
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
}
