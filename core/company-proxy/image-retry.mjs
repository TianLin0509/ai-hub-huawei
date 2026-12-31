import { createHash } from 'node:crypto';
import { rejectsImages } from './image-rejection.cjs';
export { rejectsImages };

// 仅在上游明确说模型不支持图片时重发。格式、大小、鉴权、限流等错误保持原样。
export const IMAGE_REJECTED = Symbol('image-rejected');

const NOTICE = '【HUB-H】上游拒收了图片，本轮已只发文字。\n\n';
const OMITTED = '[上游拒收图片，未提供图片内容]';
const shortName = model => String(model).replace(/-CodeAgent/i, '');
const describedText = d => `[图片转述] 当前模型收不了图片，下面是 ${shortName(d.model)} 看图后转成的文字，请据此回答，不必再读这张图：\n${d.text}\n[图片转述结束]`;
const describedNotice = (model, missed) => `【HUB-H】当前模型收不了图片，已由 ${shortName(model)} 转成文字${missed ? `（另有 ${missed} 张没转成）` : ''}。\n\n`;
const urlOf = p => p.image_url?.url || (p.source?.type === 'base64' ? `data:${p.source.media_type};base64,${p.source.data}` : '');
// 最近一条用户原话，只用来提示看图模型哪些细节重要。
function questionOf(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== 'user') continue;
    const c = messages[i].content;
    const text = (typeof c === 'string' ? c : Array.isArray(c) ? c.filter(p => p?.type === 'text' && !/^Image\(s\) returned by/.test(p.text)).map(p => p.text).join(' ') : '')
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/\s+/g, ' ').trim();
    if (text) return text;
  }
  return '';
}
const image = p => p?.type === 'image_url' || p?.type === 'image';
function digest(p) {
  const data = p.source?.data || p.image_url?.url;
  return createHash('sha256').update(typeof data === 'string' ? data : JSON.stringify(p)).digest('hex');
}
function hasImage(parts) {
  return Array.isArray(parts) && parts.some(p => image(p) || (p?.type === 'tool_result' && hasImage(p.content)));
}
export const includesImages = body => Array.isArray(body?.messages) && body.messages.some(m => hasImage(m?.content));

// 代理收到的是转换后的 Chat 消息或网关原生 Messages。只复制要改动的层，保留工具调用次序和协议标记。
function mapImages(body, replace, { external = false } = {}) {
  function parts(content, index) {
    if (!Array.isArray(content)) return content;
    return content.map(p => {
      if (external && p?.type === 'document') return { type: 'text', text: '[文档内容没有传给模型，PDF 请先转成文字]' };
      if (image(p)) {
        const hit = replace(p, index); // false 留图；字符串换成这段文字；true 换成占位
        return hit ? { type: 'text', text: external ? '[图片未发送到外部地址]' : typeof hit === 'string' ? hit : OMITTED } : p;
      }
      if (p?.type === 'tool_result') return { ...p, content: parts(p.content, index) };
      return p;
    });
  }
  const messages = body.messages.map((m, index) => {
    if (!external && !hasImage(m.content)) return m;
    let content = parts(m.content, index);
    // 公司 Chat 接口只允许带图片的 user 消息使用数组。
    if (!external && Array.isArray(content) && content.every(p => p?.type === 'text')) content = content.map(p => p.text).join('\n');
    return { ...m, content };
  });
  const next = Object.defineProperties({}, Object.getOwnPropertyDescriptors(body));
  next.messages = messages;
  return next;
}

// 外部原生 Messages 仍使用原协议，图片、文档和工具返回里的附件均不外发。
export function stripExternalMedia(body) {
  return Array.isArray(body?.messages) ? mapImages(body, () => true, { external: true }) : body;
}

function noticeBlock(index, NOTICE) {
  return [
    { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index, delta: { type: 'text_delta', text: NOTICE } },
    { type: 'content_block_stop', index },
  ].map(f => 'event: ' + f.type + '\ndata: ' + JSON.stringify(f) + '\n\n').join('');
}

async function jsonNotice(response, init, NOTICE) {
  const bytes = await response.arrayBuffer();
  let value;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { return new Response(bytes, init); }
  const message = value?.choices?.[0]?.message;
  if (Array.isArray(value?.content)) value.content.unshift({ type: 'text', text: NOTICE });
  else if (Array.isArray(message?.content)) message.content.unshift({ type: 'text', text: NOTICE });
  else if (message && typeof message === 'object' && (message.content == null || typeof message.content === 'string')) {
    message.content = NOTICE + (message.content ?? '');
  } else return new Response(bytes, init);
  return new Response(JSON.stringify(value), init);
}

// 仅在降级成功后向第一段可见正文加提示。兼容两种 SSE 和跨帧分块，不改思考、工具参数和计费。
function withNotice(response, NOTICE) {
  if (!response.ok || !response.body) return response;
  const type = response.headers.get('content-type')?.toLowerCase() || '';
  const init = { status: response.status, statusText: response.statusText, headers: new Headers(response.headers) };
  init.headers.delete('content-length');
  if (type.includes('application/json')) return jsonNotice(response, init, NOTICE);
  if (!type.includes('text/event-stream')) return response;
  let pending = '', shown = false, nextIndex = 0, event = '';
  function line(s) {
    // 暂存结束事件名，保证插入的块在 event 和 data 两行之前。
    if (!shown && /^event:\s*message_(delta|stop)\s*$/.test(s)) {
      event = s + '\n';
      return '';
    }
    const prefix = event;
    event = '';
    return format(s, prefix) + '\n';
  }
  function format(s, prefix) {
    const original = prefix + s;
    if (shown || !s.startsWith('data:')) return original;
    let frame;
    try { frame = JSON.parse(s.slice(5)); } catch { return original; }
    if (frame?.type === 'content_block_start' && Number.isSafeInteger(frame.index)) nextIndex = Math.max(nextIndex, frame.index + 1);
    if (prefix || frame?.type === 'message_delta' || frame?.type === 'message_stop') {
      shown = true;
      return noticeBlock(nextIndex, NOTICE) + original;
    }
    const native = frame?.delta?.type === 'text_delta';
    const delta = native ? frame.delta : frame?.choices?.[0]?.delta;
    const key = native ? 'text' : 'content';
    if (typeof delta?.[key] !== 'string' || !delta[key]) {
      // 工具轮可能整条没有正文。单独加一个文本帧，避免更改工具参数或复制计费字段。
      if (!native && (delta?.tool_calls?.length || frame?.choices?.[0]?.finish_reason)) {
        shown = true;
        const { id, object, created, model } = frame;
        const choice = { index: frame.choices[0].index ?? 0, delta: { content: NOTICE }, finish_reason: null };
        return 'data: ' + JSON.stringify({ id, object, created, model, choices: [choice] }) + '\n\n' + s;
      }
      return s;
    }
    delta[key] = NOTICE + delta[key];
    shown = true;
    return 'data: ' + JSON.stringify(frame) + (s.endsWith('\r') ? '\r' : '');
  }
  const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream({
    transform(chunk, controller) {
      if (shown) return controller.enqueue(chunk);
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      for (const s of lines) controller.enqueue(line(s));
      if (shown && pending) { controller.enqueue(pending); pending = ''; }
    },
    flush(controller) { if (event || pending) controller.enqueue(format(pending, event)); },
  })).pipeThrough(new TextEncoderStream());
  return new Response(stream, init);
}

// describe({ url, question, signal }) -> { text, model } | null：可选，拒图后请看图模型转成文字；没给或没转成就只发文字。
export function createImageRetry({ log } = {}) {
  // 只记拒过的图的摘要和它的文字描述，不存图片。新贴的同一张图仍先发，换模型或来源也重新尝试。
  const rejected = new Map(); // 线路 + 模型 -> Map(摘要 -> 描述 | null)
  return async function send(body, { route, signal, complete, describe }) {
    const messages = body.messages;
    if (!includesImages(body)) return complete(body);
    const key = JSON.stringify([route, body.model]);
    const known = rejected.get(key);
    const swap = (map, p) => { const d = map.get(digest(p)); return d ? describedText(d) : true; };
    let request = body;
    if (known) {
      const lastAssistant = messages.findLastIndex(m => m.role === 'assistant');
      if (lastAssistant > 0 && messages.some((m, i) => i < lastAssistant && hasImage(m.content))) {
        request = mapImages(body, (p, i) => i < lastAssistant && known.has(digest(p)) && swap(known, p));
      }
    }
    const response = await complete(request);
    if (response.ok || ![400, 406, 415, 422].includes(response.status) || !includesImages(request)) return response;
    if (!response[IMAGE_REJECTED] && !rejectsImages(response.status, await response.clone().text().catch(() => ''))) return response;
    await response.body?.cancel().catch(() => {});
    signal?.throwIfAborted();
    log?.('image retry HTTP ' + response.status + ' ' + (/^[\w.:/-]{1,128}$/.test(body.model) ? body.model : '-'));
    const pictures = new Map(); // 同一张图只转一次
    mapImages(request, p => { pictures.set(digest(p), p); return false; });
    const next = new Map(known);
    const question = describe ? questionOf(messages) : '';
    await Promise.all([...pictures].map(async ([hash, p]) => {
      let found = known?.get(hash) || null;
      if (!found && describe && urlOf(p)) {
        try { found = await describe({ url: urlOf(p), question, signal }); }
        catch (error) { if (signal?.aborted) throw error; }
      }
      next.delete(hash); next.set(hash, found);
    }));
    signal?.throwIfAborted();
    const retry = await complete(mapImages(request, p => swap(next, p)));
    if (retry.ok) {
      rejected.delete(key);
      rejected.set(key, new Map([...next].slice(-32)));
      if (rejected.size > 512) rejected.delete(rejected.keys().next().value);
    }
    const done = [...pictures.keys()].map(h => next.get(h)).filter(Boolean);
    return withNotice(retry, done.length ? describedNotice(done[0].model, pictures.size - done.length) : NOTICE);
  };
}
