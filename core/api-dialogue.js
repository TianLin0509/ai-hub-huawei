'use strict';

// 对话返回的是模型内容才算通过。目录、心跳、空响应、登录页和 200 错误事件都不是回复。
const LIMIT = 512 * 1024;
const hasText = value => typeof value === 'string' && value.trim().length > 0;
function textPart(part) {
  return ['text', 'output_text'].includes(part?.type) && hasText(part.text);
}
function outcome(data, protocol) {
  if (!data || data.error || data.type === 'error' || data.type === 'response.failed' ||
      ['failed', 'cancelled'].includes(data.status)) return -1;
  if (protocol === 'anthropic') {
    return data.content?.some?.(textPart) || textPart(data.content_block) ||
      (data.type === 'content_block_delta' && data.delta?.type === 'text_delta' && hasText(data.delta.text)) ? 1 : 0;
  }
  if (protocol === 'responses') {
    const obj = data.response || data;
    if (obj.error || obj.status === 'failed') return -1;
    return hasText(obj.output_text) || obj.output?.some?.(item => item.type === 'message' && item.content?.some?.(textPart)) ||
      (data.type === 'response.output_text.delta' && hasText(data.delta)) ? 1 : 0;
  }
  const choice = data.choices?.[0];
  const content = (choice?.message || choice?.delta)?.content;
  return hasText(content) || (Array.isArray(content) && content.some(textPart)) ? 1 : 0;
}
function validReply(text, protocol) {
  try {
    const body = text.trim();
    if (body.startsWith('{')) return outcome(JSON.parse(body), protocol) === 1;
    let seen = false;
    for (const line of body.split(/\r?\n/)) {
      if (/^event:\s*error\b/i.test(line)) return false;
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      const state = outcome(JSON.parse(payload), protocol);
      if (state < 0) return false;
      if (state > 0) seen = true;
    }
    return seen;
  } catch { return false; }
}

async function readBounded(response) {
  if (!response.body?.getReader) return (await response.text()).slice(0, LIMIT);
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let size = 0, text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.length;
      if (size > LIMIT) { void reader.cancel().catch(() => {}); return ''; }
      text += decoder.decode(value, { stream: true });
    }
  } finally { reader.releaseLock(); }
}
function invalidReply(text) {
  return /^\s*<(?:!doctype|html|head|body|form)/i.test(text)
    ? '收到了网页登录页。请先完成登录，或核对填写的是模型接口地址。'
    : '没有收到有效的模型回复。请核对模型名、接口协议和使用权限。';
}
module.exports = { validReply, readBounded, invalidReply };
