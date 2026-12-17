'use strict';

// 验证、体检和会话转发共用一套认证规则。禁止改写路由、传输和协议本身使用的头。
const RESERVED = /^(?:authorization|host|cookie2?|set-cookie|connection|keep-alive|transfer-encoding|upgrade|te|trailer|expect|forwarded|origin|referer|user-agent|via|accept(?:-.*)?|content-.*|proxy-.*|sec-.*|anthropic-.*|x-(?:forwarded-.*|real-ip|original-url|rewrite-url|http-method-override))$/i;
function validateHeaderAuth(header) {
  if (header == null) return null;
  const { name, mode, value } = header;
  if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) || RESERVED.test(name)) {
    throw new Error('请求头名称无效或已被占用，请按接口文档填写认证头名，例如 X-Auth-Token。');
  }
  if (mode !== 'replace' && mode !== 'extra') throw new Error('请选择替代默认认证或附加请求头。');
  if (mode === 'replace') return { name, mode };
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[^\x20-\x7e]/.test(value)) {
    throw new Error('请填写额外请求头的值，不能包含换行或特殊控制字符。');
  }
  return { name, mode, value: value.trim() };
}

function authHeaders(apiKey, headerAuth, protocol = 'chat', bearer = false) {
  if (typeof apiKey !== 'string' || !apiKey || /[^\x21-\x7e]/.test(apiKey)) throw new Error('请检查 API key，不能包含空格或换行。');
  const header = validateHeaderAuth(headerAuth);
  const headers = protocol === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {};
  const name = header?.name.toLowerCase();
  if (header?.mode !== 'replace') {
    if (protocol === 'anthropic' && !bearer) {
      if (name === 'x-api-key') throw new Error('X-Api-Key 已是默认认证头，请改用替代模式。');
      headers['x-api-key'] = apiKey;
    } else headers.authorization = 'Bearer ' + apiKey;
  }
  if (header) headers[name] = header.mode === 'replace' ? apiKey : header.value;
  return headers;
}

// 部分自建服务的错误正文会原样回显请求头，短令牌也必须去掉。
function redactAuth(text, apiKey, headerAuth) {
  let safe = String(text || '');
  for (const value of [apiKey, headerAuth?.value].filter(Boolean).sort((a, b) => b.length - a.length)) {
    // 在 JSON 错误正文里引号和反斜线可能已被转义。
    safe = safe.split(JSON.stringify(value).slice(1, -1)).join('***').split(value).join('***');
  }
  return safe;
}
module.exports = { authHeaders, validateHeaderAuth, redactAuth };
