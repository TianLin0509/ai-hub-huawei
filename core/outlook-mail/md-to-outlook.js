'use strict';
// 把 AI 回复（Markdown）编译成公司 Outlook 能正确显示的 HTML 正文。
// 公司 Outlook 用 Word 渲染引擎：不支持 Flex/Grid、外部 CSS、<style> 块，表格边框要显式写在标签属性和内联 style 上。
// 原始 HTML 一律转义（回答里夹带的标签不进草稿），只输出白名单内的基本标签。
const { Marked, Renderer } = require('marked');

const FONT = "font-family:'Microsoft YaHei','微软雅黑',Arial,sans-serif;font-size:10.5pt;color:#1f2329;";
const CELL = 'border:1px solid #8c8c8c;padding:4px 8px;vertical-align:top;' + FONT;
const STYLE = {
  p: 'margin:0 0 8px 0;line-height:1.5;' + FONT,
  h1: "margin:12px 0 8px 0;font-size:16pt;font-weight:bold;font-family:'Microsoft YaHei',Arial,sans-serif;color:#1f2329;",
  h2: "margin:12px 0 6px 0;font-size:14pt;font-weight:bold;font-family:'Microsoft YaHei',Arial,sans-serif;color:#1f2329;",
  h3: "margin:10px 0 6px 0;font-size:12pt;font-weight:bold;font-family:'Microsoft YaHei',Arial,sans-serif;color:#1f2329;",
  table: 'border-collapse:collapse;border:1px solid #8c8c8c;margin:6px 0 10px 0;',
  th: CELL + 'background:#f0f2f5;font-weight:bold;',
  td: CELL,
  li: 'margin:0 0 4px 0;line-height:1.5;' + FONT,
  ul: 'margin:0 0 8px 24px;padding:0;',
  code: "font-family:Consolas,'Courier New',monospace;font-size:10pt;background:#f2f3f5;",
  pre: "font-family:Consolas,'Courier New',monospace;font-size:10pt;background:#f2f3f5;border:1px solid #d0d3d9;padding:6px 8px;margin:0 0 8px 0;white-space:pre-wrap;",
  blockquote: 'margin:0 0 8px 0;padding:2px 10px;border-left:3px solid #3478f6;color:#4e5969;',
  mark: 'background:#fff3a3;',
  strong: 'font-weight:bold;',
  hr: 'border:none;border-top:1px solid #d0d3d9;margin:10px 0;',
};
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const safeHref = href => (/^(https?:|mailto:)/i.test(String(href || '')) ? esc(href) : '');

// ==高亮== 通过 marked 内联扩展解析，不碰 HTML 标签属性（如 href）、<pre>、行内代码以及 ===。
function makeMarked() {
  const instance = new Marked({
    renderer: makeRenderer(),
    gfm: true,
    breaks: false,
    async: false,
    extensions: [{
      name: 'mark',
      level: 'inline',
      start(src) {
        const hit = src.match(/(?<!=)==(?!=)/);
        return hit ? hit.index : undefined;
      },
      tokenizer(src) {
        const cap = /^==(?!=)([^=\n]{1,200})==(?!=)/.exec(src);
        if (!cap) return;
        return { type: 'mark', raw: cap[0], text: cap[1], tokens: this.lexer.inlineTokens(cap[1]) };
      },
      renderer(token) {
        return `<span style="${STYLE.mark}">${this.parser.parseInline(token.tokens)}</span>`;
      },
    }],
  });
  return instance;
}

function makeRenderer() {
  const r = new Renderer();
  r.html = ({ text }) => esc(text);
  r.heading = function ({ tokens, depth }) { const tag = 'h' + Math.min(3, depth); return `<${tag} style="${STYLE[tag]}">${this.parser.parseInline(tokens)}</${tag}>\n`; };
  r.paragraph = function ({ tokens }) { return `<p style="${STYLE.p}">${this.parser.parseInline(tokens)}</p>\n`; };
  r.strong = function ({ tokens }) { return `<strong style="${STYLE.strong}">${this.parser.parseInline(tokens)}</strong>`; };
  r.em = function ({ tokens }) { return `<em>${this.parser.parseInline(tokens)}</em>`; };
  r.del = function ({ tokens }) { return `<s>${this.parser.parseInline(tokens)}</s>`; };
  r.codespan = ({ text }) => `<span style="${STYLE.code}">${text}</span>`;
  r.code = ({ text }) => `<pre style="${STYLE.pre}">${esc(text)}</pre>\n`;
  r.blockquote = function ({ tokens }) { return `<div style="${STYLE.blockquote}">${this.parser.parse(tokens)}</div>\n`; };
  r.hr = () => `<hr style="${STYLE.hr}">\n`;
  r.br = () => '<br>';
  r.link = function ({ href, tokens }) { const h = safeHref(href); const inner = this.parser.parseInline(tokens); return h ? `<a href="${h}">${inner}</a>` : inner; };
  r.image = ({ text }) => esc(text || '');
  r.list = function (token) {
    const tag = token.ordered ? 'ol' : 'ul';
    const items = token.items.map(item => `<li style="${STYLE.li}">${this.parser.parse(item.tokens, !!item.loose)}</li>`).join('\n');
    return `<${tag} style="${STYLE.ul}">\n${items}\n</${tag}>\n`;
  };
  r.checkbox = ({ checked }) => (checked ? '☑ ' : '☐ ');
  r.table = function (token) {
    const align = a => (a ? `text-align:${a};` : '');
    const head = token.header.map((c, i) => `<th style="${STYLE.th}${align(token.align[i])}">${this.parser.parseInline(c.tokens)}</th>`).join('');
    const body = token.rows.map(row => `<tr>${row.map((c, i) => `<td style="${STYLE.td}${align(token.align[i])}">${this.parser.parseInline(c.tokens)}</td>`).join('')}</tr>`).join('\n');
    return `<table border="1" cellspacing="0" cellpadding="6" style="${STYLE.table}">\n<thead><tr>${head}</tr></thead>\n<tbody>\n${body}\n</tbody></table>\n`;
  };
  return r;
}

const outlookMarked = makeMarked();

function markdownToOutlookHtml(markdown) {
  const src = String(markdown || '').replace(/\r\n/g, '\n');
  const body = outlookMarked.parse(src);
  return `<html><head><meta charset="utf-8"></head><body style="${FONT}">\n${body}</body></html>`;
}

// 草稿主题：取回答第一行标题或第一句，去掉 Markdown 记号，最多 60 字。
function subjectFrom(markdown, fallback = 'AI 整理') {
  const first = String(markdown || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
  const plain = first.replace(/^#+\s*/, '').replace(/[*_`>#|=]/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim();
  return (plain || fallback).slice(0, 60);
}

module.exports = { markdownToOutlookHtml, subjectFrom };
