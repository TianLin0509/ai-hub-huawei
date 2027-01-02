'use strict';
// 统一容错 JSON 解析器（RB-6）：集中处理模型推理块 <think>、Markdown 代码围栏、
// 尾随逗号、字符串内裸换行、以及超长截断 JSON 的自动闭合修复，供年度徽章全部 AI 模块共享。

function stripThinking(raw) {
  return String(raw ?? '')
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '')
    .replace(/<thinking>[\s\S]*?(?:<\/thinking>|$)/gi, '')
    .trim();
}

function stripCodeFences(raw) {
  const text = stripThinking(raw);
  // 仅剥离整段外层包裹的 Markdown 代码围栏，绝不误切合法 JSON 字符串字面量内部嵌套的 ``` 代码块
  const whole = text.match(/^```(?:json|jsonc|javascript|js)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  if (whole && whole[1]) return whole[1].trim();
  if (/^```/i.test(text)) {
    return text.replace(/^```(?:json|jsonc|javascript|js)?\s*\r?\n?/i, '').replace(/\r?\n?```$/i, '').trim();
  }
  return text;
}

// 在不破坏 JSON 字符串字面量的前提下：
// 1. 将字符串内部未转义的换行/回车/制表符转义；
// 2. 删除对象与数组末尾的尾随逗号（如 ,} 或 ,]）。
function sanitizeJson(input) {
  let out = '';
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inStr) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inStr = false;
        out += ch;
        continue;
      }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j])) j++;
      if (j < input.length && (input[j] === '}' || input[j] === ']')) continue;
    }
    out += ch;
  }
  return out;
}

// 提取第一个平衡的 JSON 对象/数组片段（忽略字符串字面量内的括号）。
function extractFirstBalanced(text, openChar = '{') {
  const closeChar = openChar === '[' ? ']' : '}';
  const start = text.indexOf(openChar);
  if (start < 0) return '';
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  const end = text.lastIndexOf(closeChar);
  if (end > start) return text.slice(start, end + 1);
  return text.slice(start);
}

// 尝试闭合被模型截断的 JSON 对象或数组。
function repairTruncatedJson(input) {
  let s = sanitizeJson(String(input || '').trim());
  const firstObj = s.indexOf('{');
  const firstArr = s.indexOf('[');
  const start = firstObj >= 0 && (firstArr < 0 || firstObj < firstArr) ? firstObj : firstArr;
  if (start < 0) return '';
  s = s.slice(start);

  const stack = [];
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if ((ch === '}' || ch === ']') && stack.length && stack[stack.length - 1] === ch) {
      stack.pop();
    }
  }

  let fixed = s;
  if (inStr) {
    // 去掉结尾悬空的单个反斜杠，避免把补上的引号转义掉
    let slashes = 0;
    for (let i = fixed.length - 1; i >= 0 && fixed[i] === '\\'; i--) slashes++;
    if (slashes % 2 === 1) fixed = fixed.slice(0, -1);
    fixed += '"';
  }
  fixed = fixed.trimEnd();
  // 处理末尾截断在逗号、冒号、未完整键值对（如 ,"foo" 或 ,"foo":）或未完整关键字
  fixed = fixed
    .replace(/,\s*"(?:\\.|[^"\\])*"\s*:\s*$/, '')
    .replace(/,\s*"(?:\\.|[^"\\])*"\s*$/, '')
    .replace(/\{\s*"(?:\\.|[^"\\])*"\s*:\s*$/, '{')
    .replace(/\{\s*"(?:\\.|[^"\\])*"\s*$/, '{')
    .replace(/:\s*(?:tru|tr|t|fals|fal|fa|f|nul|nu|n|-|\d+\.)$/, ': null')
    .replace(/,\s*$/, '');

  // 重新计算栈，避免前面裁切改变了栈深度
  const finalStack = [];
  inStr = false;
  escaped = false;
  for (let i = 0; i < fixed.length; i++) {
    const ch = fixed[i];
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') finalStack.push('}');
    else if (ch === '[') finalStack.push(']');
    else if ((ch === '}' || ch === ']') && finalStack.length && finalStack[finalStack.length - 1] === ch) {
      finalStack.pop();
    }
  }
  while (finalStack.length) fixed += finalStack.pop();
  return sanitizeJson(fixed);
}

function tryParse(text) {
  if (!text) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

function parseJsonLoose(raw, { repair = true, expectObject = true } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const noThink = stripThinking(raw);
  const outerFenced = stripCodeFences(raw);
  const accept = v => {
    if (v === undefined || v === null) return null;
    if (expectObject && (typeof v !== 'object' || Array.isArray(v))) return null;
    return v;
  };

  // 先尝试直接解析去推理块后的原文与首尾围栏剥离文本，最后才考虑散文中的内嵌 ```json 围栏，避免误伤字符串字面量内的代码块
  const sources = [noThink];
  if (outerFenced !== noThink) sources.push(outerFenced);
  const embedded = noThink.match(/```(?:json|jsonc)\s*\r?\n?([\s\S]*?)\r?\n?```/i);
  if (embedded?.[1] && !sources.includes(embedded[1].trim())) sources.push(embedded[1].trim());

  const trySource = text => {
    const candidates = [
      text,
      sanitizeJson(text),
      extractFirstBalanced(text, '{'),
      sanitizeJson(extractFirstBalanced(text, '{')),
    ];
    const s = text.indexOf('{'), e = text.lastIndexOf('}');
    if (s >= 0 && e > s) {
      const slice = text.slice(s, e + 1);
      candidates.push(slice, sanitizeJson(slice));
    }
    if (!expectObject) {
      const arr = extractFirstBalanced(text, '[');
      if (arr) candidates.push(arr, sanitizeJson(arr));
    }
    for (const cand of candidates) {
      const parsed = accept(tryParse(cand));
      if (parsed !== null) return parsed;
    }
    return null;
  };

  for (const src of sources) {
    const parsed = trySource(src);
    if (parsed !== null) return parsed;
  }

  if (repair) {
    for (const src of sources) {
      const repaired = repairTruncatedJson(src);
      const parsed = accept(tryParse(repaired));
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

// 极端截断导致整个对象无法解析时，直接抽出指定字符串字段（如 answer）的纯文本值。
function extractJsonField(raw, fieldName) {
  const cleaned = stripCodeFences(raw);
  const escapedName = String(fieldName || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`"${escapedName}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)`);
  const m = re.exec(cleaned) || re.exec(stripThinking(raw));
  if (!m) return '';
  return m[1]
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

module.exports = {
  stripThinking,
  stripCodeFences,
  sanitizeJson,
  extractFirstBalanced,
  repairTruncatedJson,
  parseJsonLoose,
  extractJsonField,
};
