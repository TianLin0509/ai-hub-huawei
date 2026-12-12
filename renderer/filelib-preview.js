'use strict';
// 文件库 + 统一搜索（2026-12-11）右栏的文件预览：图片直接显示，文本 / 代码 / Markdown 取开头几行，CSV 画成小表格，
// 其余（Excel、Word、PPT 等）显示大图标，并给「在 Hub 里预览」走现有预览面板（renderer/preview-panel-controller.js）。
// 只在用户选中一条时读这一个文件的开头（最多 16 KB），不全量读、不读大文件。
const F = require('./filelib-format');

const TEXT_EXT = new Set(['md', 'markdown', 'txt', 'log', 'py', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'json', 'yaml', 'yml', 'toml', 'ini', 'xml', 'html', 'htm', 'css', 'c', 'h', 'cpp', 'hpp', 'cc', 'java', 'go', 'rs', 'm', 'ps1', 'sh', 'bat', 'sql']);
const TABLE_EXT = new Set(['csv', 'tsv']);
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg']);
const PEEK_BYTES = 16 * 1024;

function peekKind(item) {
  const ext = String(item?.ext || F.extOf(item?.path || item?.name)).replace(/^\./, '').toLowerCase();
  if (IMAGE_EXT.has(ext)) return 'image';
  if (TABLE_EXT.has(ext)) return 'table';
  if (TEXT_EXT.has(ext)) return 'text';
  return 'none';
}

// CSV/TSV 的一行：支持双引号包起来的逗号。
function splitRow(line, sep) {
  const out = []; let cur = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') quoted = false; else cur += c; }
    else if (c === '"') quoted = true;
    else if (c === sep) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}
function tableFrom(text, ext, { rows = 7, cols = 5 } = {}) {
  const sep = ext === 'tsv' ? '\t' : ',';
  return String(text || '').replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim()).slice(0, rows).map(l => splitRow(l, sep).slice(0, cols));
}

// 读文件开头：{ type:'image', src } | { type:'text', text } | { type:'table', rows } | { type:'none' } | { type:'gone' }
async function peekFile(item, { fs = require('fs'), url = require('url') } = {}) {
  const kind = peekKind(item);
  if (item?.exists === false) return { type: 'gone' };
  if (kind === 'none' || !item?.path) return { type: 'none' };
  // 网络共享（\\host\share）和设备路径：读一下就会触发 SMB 外连，不预览。
  if (/^[\\/]{2}/.test(String(item.path))) return { type: 'none' };
  try {
    if (kind === 'image') return { type: 'image', src: url.pathToFileURL(item.path).href };
    const fh = await fs.promises.open(item.path, 'r');
    try {
      const buf = Buffer.alloc(PEEK_BYTES);
      const { bytesRead } = await fh.read(buf, 0, PEEK_BYTES, 0);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      if (/\u0000/.test(text.slice(0, 2000))) return { type: 'none' };
      if (kind === 'table') return { type: 'table', rows: tableFrom(text, F.extOf(item.path)) };
      return { type: 'text', text: text.split(/\r?\n/).slice(0, 14).join('\n') };
    } finally { await fh.close(); }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { type: 'gone' };
    return { type: 'none', error: error && error.message };
  }
}

function peekHtml(peek, item) {
  const esc = F.esc;
  const big = `<div class="fl-peek-icon k-${F.kindOf(item)}"><i class="fl-badge lg k-${F.kindOf(item)}">${esc(F.badgeOf(item))}</i><span>${esc(F.KINDS.find(k => k.key === F.kindOf(item))?.label || '')}</span></div>`;
  if (!peek) return `<div class="fl-peek is-loading">${big}</div>`;
  if (peek.type === 'gone') return `<div class="fl-peek is-gone">${big}<p>文件已不在原位置（被移动、改名或删除）</p></div>`;
  if (peek.type === 'image') return `<div class="fl-peek is-image"><img alt="" src="${esc(peek.src)}" loading="lazy"></div>`;
  if (peek.type === 'table' && peek.rows?.length) {
    const [head, ...body] = peek.rows;
    return `<div class="fl-peek is-table"><table><thead><tr>${head.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${body.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  }
  if (peek.type === 'text' && peek.text.trim()) return `<div class="fl-peek is-text"><pre data-i18n-skip>${esc(peek.text)}</pre></div>`;
  return `<div class="fl-peek">${big}</div>`;
}

module.exports = { peekKind, peekFile, peekHtml, tableFrom, splitRow, PEEK_BYTES };
