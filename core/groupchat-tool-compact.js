'use strict';

// 群聊工具输出压缩与按需读全文（修 #3449）：
// 复用单会话 core/transcript-tool-compact.js 与 core/tool-images.js 的大输出压缩思路：
// 1. 超过阈值或含内嵌 base64 图片的工具输出，不把整段 10MB+ 文本塞进 <meetingId>-groupchat.json 和渲染 DOM；
// 2. 原始完整输出原子落盘到 arena-prompts/<meetingId>-tool-outputs/<refId>.txt，卡片保留精简预览 + resultRef；
// 3. 点击「查看全文」通过 IPC groupchat:read-tool-result 按需读回原始全文，绝不丢失关键报错或日志。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { compactToolOutput } = require('./transcript-tool-compact');
const { collectToolImages, toolImageMeta, withoutImageData } = require('./tool-images');
const { preview } = require('./acp-tool-preview');

const REF_SOURCE = 'groupchat-tool-output';
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,180}$/;

// 群聊状态 JSON 会被所有成员与多轮累加共享，且流式阶段反复刷盘，因此单条工具输出内联上限更克制。
const GROUPCHAT_OUTPUT_COMPACT_OVER = 12000;
const GROUPCHAT_OUTPUT_HEAD_KEEP = 8000;
const GROUPCHAT_OUTPUT_TAIL_KEEP = 2000;
const GROUPCHAT_INPUT_COMPACT_OVER = 8000;
const GROUPCHAT_INPUT_KEEP = 4000;
const RENDER_OUTPUT_PREVIEW_LIMIT = 8000;
const RENDER_INPUT_PREVIEW_LIMIT = 4000;
const DATA_IMAGE_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{2048,}/g;

const omittedMiddle = chars => `\n\n［中间省略 ${chars.toLocaleString('zh-CN')} 字；点「查看全文」读取完整输出］\n\n`;
const omittedDataUrl = chars => `［图片约 ${Math.max(1, Math.round(chars * 3 / 4 / 1024))} KB，群聊卡片不内联原图；点「查看全文」读取原始输出］`;

function toolOutputsDir(hubDataDir, meetingId) {
  if (!hubDataDir || !SAFE_ID_RE.test(String(meetingId || ''))) return '';
  return path.join(hubDataDir, 'arena-prompts', `${meetingId}-tool-outputs`);
}

function makeRefId(attemptId, messageId, toolId, index) {
  const raw = `${attemptId || 'a'}|${messageId || 'm'}|${toolId || index}`;
  const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16);
  const prefix = String(toolId || `t${index}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || `t${index}`;
  return `${prefix}-${hash}`;
}

function serializeFullOutput(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try { return JSON.stringify(value, null, 2); }
  catch { return String(value); }
}

function stripInlineDataImages(text) {
  if (typeof text !== 'string' || !text.includes('data:image/')) return { text, changed: false };
  let changed = false;
  const next = text.replace(DATA_IMAGE_RE, match => {
    changed = true;
    const comma = match.indexOf(',');
    const payloadLen = comma >= 0 ? match.length - comma - 1 : match.length;
    return omittedDataUrl(payloadLen);
  });
  return { text: next, changed };
}

function headAndTailGroupText(text) {
  if (typeof text !== 'string' || text.length <= GROUPCHAT_OUTPUT_COMPACT_OVER) return { text, truncated: false };
  const omitted = Math.max(1, text.length - GROUPCHAT_OUTPUT_HEAD_KEEP - GROUPCHAT_OUTPUT_TAIL_KEEP);
  return {
    text: text.slice(0, GROUPCHAT_OUTPUT_HEAD_KEEP) + omittedMiddle(omitted) + text.slice(-GROUPCHAT_OUTPUT_TAIL_KEEP),
    truncated: true,
  };
}

function compactOutputValue(value) {
  if (value == null) return { value, changed: false, images: null };
  // 先复用单会话 compactToolOutput 剥离 Anthropic/Claude image 块与超长文本
  const baseCompacted = compactToolOutput(value);
  const baseChanged = baseCompacted !== value;
  const images = collectToolImages(value);
  const stripped = images.some(img => img.data) ? withoutImageData(baseCompacted) : baseCompacted;
  const imageChanged = stripped !== baseCompacted;

  if (typeof stripped === 'string') {
    const noDataUrl = stripInlineDataImages(stripped);
    const bounded = headAndTailGroupText(noDataUrl.text);
    const changed = baseChanged || imageChanged || noDataUrl.changed || bounded.truncated;
    return { value: changed ? bounded.text : value, changed, images: images.length ? toolImageMeta(images) : null };
  }

  let json;
  try { json = JSON.stringify(stripped, null, 2); } catch { json = preview(stripped, GROUPCHAT_OUTPUT_HEAD_KEEP).text; }
  const noDataUrl = stripInlineDataImages(json);
  const over = noDataUrl.text.length > GROUPCHAT_OUTPUT_COMPACT_OVER;
  if (!baseChanged && !imageChanged && !noDataUrl.changed && !over) {
    return { value, changed: false, images: images.length ? toolImageMeta(images) : null };
  }
  const bounded = over ? headAndTailGroupText(noDataUrl.text).text : noDataUrl.text;
  return { value: bounded, changed: true, images: images.length ? toolImageMeta(images) : null };
}

function compactInputValue(value) {
  if (value == null) return { value, changed: false };
  if (typeof value === 'string') {
    const noDataUrl = stripInlineDataImages(value);
    if (!noDataUrl.changed && noDataUrl.text.length <= GROUPCHAT_INPUT_COMPACT_OVER) return { value, changed: false };
    return {
      value: noDataUrl.text.slice(0, GROUPCHAT_INPUT_KEEP) + `\n…（入参已省略 ${Math.max(0, noDataUrl.text.length - GROUPCHAT_INPUT_KEEP)} 字）`,
      changed: true,
    };
  }
  if (typeof value !== 'object') return { value, changed: false };
  let json;
  try { json = JSON.stringify(value); } catch { return { value: preview(value, GROUPCHAT_INPUT_KEEP).text, changed: true }; }
  if (json.length <= GROUPCHAT_INPUT_COMPACT_OVER && !json.includes('data:image/')) return { value, changed: false };
  const shown = preview(value, GROUPCHAT_INPUT_KEEP);
  const noDataUrl = stripInlineDataImages(shown.text);
  return {
    value: noDataUrl.text + (shown.truncated ? '\n…（长入参已压缩预览）' : ''),
    changed: true,
  };
}

function writeSidecarAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, filePath);
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

function persistFullToolOutput(hubDataDir, meetingId, refId, fullText) {
  const dir = toolOutputsDir(hubDataDir, meetingId);
  if (!dir || !SAFE_ID_RE.test(String(refId || ''))) return null;
  const target = path.join(dir, `${refId}.txt`);
  const byteLen = Buffer.byteLength(fullText, 'utf8');
  try {
    const stat = fs.statSync(target);
    if (stat.isFile() && stat.size === byteLen) {
      // 同一 toolCall 在流式更新期间若内容完全一致，跳过重复落盘
      if (fs.readFileSync(target, 'utf8') === fullText) return target;
    }
  } catch {}
  writeSidecarAtomic(target, fullText);
  return target;
}

function compactGroupToolCall(tool, { hubDataDir = '', meetingId = '', attemptId = '', messageId = '', index = 0 } = {}) {
  if (!tool || typeof tool !== 'object') return { tool, changed: false };
  const inputRes = compactInputValue(tool.input);
  const outputRes = compactOutputValue(tool.output);
  if (!inputRes.changed && !outputRes.changed) return { tool, changed: false };

  const next = { ...tool };
  if (inputRes.changed) {
    next.input = inputRes.value;
    next.inputTruncated = true;
  }
  if (outputRes.changed) {
    const fullText = serializeFullOutput(tool.output);
    next.output = outputRes.value;
    next.resultTruncated = true;
    next.originalLength = fullText.length;
    if (outputRes.images) next.images = outputRes.images;
    const refId = makeRefId(attemptId, messageId, tool.id, index);
    if (hubDataDir && SAFE_ID_RE.test(String(meetingId || ''))) {
      try {
        persistFullToolOutput(hubDataDir, meetingId, refId, fullText);
        next.resultRef = { source: REF_SOURCE, meetingId: String(meetingId), refId };
      } catch (error) {
        // 写侧车文件失败时不阻塞群聊状态保存，但保留已有可用引用
        console.warn('[groupchat-tool-compact] 写入完整工具输出失败:', error && error.message);
      }
    }
  }
  return { tool: next, changed: true };
}

function compactGroupDisplayMessages(messages, { hubDataDir = '', meetingId = '', attemptId = '' } = {}) {
  if (!Array.isArray(messages) || !messages.length) return { messages, changed: false };
  let changedAny = false;
  const next = messages.map((msg, msgIndex) => {
    if (!msg || !Array.isArray(msg.toolCalls) || !msg.toolCalls.length) return msg;
    let msgChanged = false;
    const toolCalls = msg.toolCalls.map((tool, toolIndex) => {
      const res = compactGroupToolCall(tool, {
        hubDataDir,
        meetingId,
        attemptId,
        messageId: msg.id || `m${msgIndex}`,
        index: toolIndex,
      });
      if (res.changed) msgChanged = true;
      return res.tool;
    });
    if (!msgChanged) return msg;
    changedAny = true;
    return { ...msg, toolCalls };
  });
  return { messages: changedAny ? next : messages, changed: changedAny };
}

function readGroupToolOutput(hubDataDir, reference = {}) {
  if (!reference || reference.source !== REF_SOURCE) {
    throw new Error('无效的群聊工具输出引用');
  }
  const meetingId = String(reference.meetingId || '');
  const refId = String(reference.refId || '');
  if (!SAFE_ID_RE.test(meetingId) || !SAFE_ID_RE.test(refId)) {
    throw new Error('群聊工具输出引用参数无效');
  }
  const dir = toolOutputsDir(hubDataDir, meetingId);
  if (!dir) throw new Error('群聊数据目录不可用');
  const resolvedDir = path.resolve(dir);
  const target = path.resolve(resolvedDir, `${refId}.txt`);
  if (!target.startsWith(resolvedDir + path.sep)) {
    throw new Error('拒绝越界读取群聊工具输出');
  }
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error('找不到这段群聊工具输出的全文记录（可能已被清理）');
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('拒绝读取非普通文件或符号链接');
  }
  const realHubDir = fs.realpathSync(path.resolve(hubDataDir));
  const realDir = fs.realpathSync(resolvedDir);
  const relDir = path.relative(realHubDir, realDir);
  if (!relDir || relDir.startsWith('..') || path.isAbsolute(relDir)) {
    throw new Error('拒绝越界读取群聊工具输出');
  }
  const realTarget = fs.realpathSync(target);
  const relTarget = path.relative(realDir, realTarget);
  if (!relTarget || relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
    throw new Error('拒绝越界读取群聊工具输出');
  }
  return fs.readFileSync(realTarget, 'utf8');
}

function cleanupGroupToolOutputs(hubDataDir, meetingId) {
  const dir = toolOutputsDir(hubDataDir, meetingId);
  if (!dir) return false;
  try {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    }
  } catch {}
  return false;
}

// 渲染侧安全截断：即便流式推送绕过落盘直接到渲染层，也不让单条工具入参/输出把 DOM 撑爆。
function boundedToolText(value, limit = RENDER_OUTPUT_PREVIEW_LIMIT) {
  if (value == null || value === '') return { text: '', truncated: false };
  if (typeof value === 'string') {
    const clean = stripInlineDataImages(value);
    if (clean.text.length <= limit) return { text: clean.text, truncated: clean.changed };
    return {
      text: clean.text.slice(0, limit) + `\n\n［已截断，还有 ${(clean.text.length - limit).toLocaleString('zh-CN')} 字；点「查看全文」读取完整输出］`,
      truncated: true,
    };
  }
  const shown = preview(value, limit);
  const clean = stripInlineDataImages(shown.text);
  const truncated = shown.truncated || clean.changed;
  return {
    text: truncated ? (clean.text + '\n…（超长内容已折叠预览）') : clean.text,
    truncated,
  };
}

module.exports = {
  REF_SOURCE,
  GROUPCHAT_OUTPUT_COMPACT_OVER,
  GROUPCHAT_OUTPUT_HEAD_KEEP,
  GROUPCHAT_OUTPUT_TAIL_KEEP,
  GROUPCHAT_INPUT_COMPACT_OVER,
  GROUPCHAT_INPUT_KEEP,
  RENDER_OUTPUT_PREVIEW_LIMIT,
  RENDER_INPUT_PREVIEW_LIMIT,
  toolOutputsDir,
  makeRefId,
  compactGroupToolCall,
  compactGroupDisplayMessages,
  readGroupToolOutput,
  cleanupGroupToolOutputs,
  boundedToolText,
};
