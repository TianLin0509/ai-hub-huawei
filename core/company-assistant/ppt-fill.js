'use strict';
// 按模板填（2026-12-12）：用户给一份原版模板 .pptx、要填的页码和材料，Hub 复制原稿写一份新文件，
// 只换指定页上的文字，其余页的部件字节不动。Hub 做确定性的部分（读位置、算容量、写回、核对），模型只写文字。
// 全程只读原文件、写新文件，不启动 PowerPoint，不调 COM。
//
// 流程：describe() 读目标页的文字位置（文本框按段、表格按行列）并算出每处能放多少字 →
//       模型按描述交「填写方案」(plan) → checkPlan() 用字宽表复测，超长的列出来让模型缩写 →
//       writeFilled() 在副本上写回：段落按最后一段格式增删、表格增删行，放不下的行复制本页接着填（续页）→
//       核对报告：其余页是否与原稿一致、还剩哪些示例原文、哪些图片还是模板原图、有没有越出页面。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { openZip, readEntry, parseXml } = require('./ppt-slide-preview');
const WIDTHS = require('./ppt-fill-widths.json');

const EMU_PT = 12700;
const FONT = '微软雅黑';
const DEFAULT_INSET = 91440;        // 文本框左右默认内边距 0.1 英寸（7.2pt）
const DEFAULT_INSET_V = 45720;      // 上下默认内边距 0.05 英寸（3.6pt）
const MAX_PAGES = 12;               // 一次最多填几页
const MAX_SLIDES = 400;
const FIXED_MIN_PAGES = 3;          // 同一段文字在这么多页以上出现，算栏目名、页眉页脚
const HINT_RE = /LOGO|logo|Logo|此处插入|插入图片|图片占位|请插入/;
// 模板里待替换的占位提示（「单击此处添加文本」之类）即便每页都有，也不是固定文字，要交给模型换掉。
const FILL_ME_RE = /点击|单击|请输入|在此输入|添加(文字|文本|标题|内容)|^X{2,}$|^x{2,}$/i;
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const SLIDE_REL = R_NS + '/slide';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';

// ---------------------------------------------------------------- 字宽（微软雅黑，单位：字号的倍数）
function charEm(ch, bold) {
  const table = bold ? WIDTHS.bold : WIDTHS.regular;
  if (Object.prototype.hasOwnProperty.call(table, ch)) return table[ch];
  const code = ch.codePointAt(0);
  if (code >= 0x2E80) return table._cjk || 1;
  return 0.6;
}
function textWidthPt(text, size, bold = false, spc = 0) {
  let em = 0, n = 0;
  for (const ch of String(text || '')) { em += charEm(ch, bold); n++; }
  return em * size + n * spc;
}
function linesNeeded(text, availPt, size, bold = false, spc = 0) {
  if (!Number.isFinite(availPt)) return 1;
  return Math.max(1, Math.ceil(textWidthPt(text, size, bold, spc) / Math.max(10, availPt) - 0.02));
}
// 汉字算 1、英文数字算半个左右的「字数」（给模型看的上限用这个口径）
function units(text) { let n = 0; for (const ch of String(text || '')) n += ch === ' ' ? 0.3 : (ch.codePointAt(0) < 0x2E80 ? 0.55 : 1); return n; }

// ---------------------------------------------------------------- XML 小工具（解析用 ppt-slide-preview 的 parseXml，这里补序列化）
const ln = name => String(name || '').replace(/^.*:/, '');
const pfx = name => (String(name || '').includes(':') ? String(name).split(':')[0] + ':' : '');
const kid = (n, name) => (n ? n.children.find(c => ln(c.name) === name) || null : null);
const kids = (n, name) => (n ? n.children.filter(c => ln(c.name) === name) : []);
const at = (n, ...names) => { let cur = n; for (const nm of names) { cur = kid(cur, nm); if (!cur) return null; } return cur; };
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
// XML 里不合法的字符（孤立代理项、U+FFFE/FFFF）写进去 PowerPoint 会提示修复：先去掉
const BAD_XML = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uFFFE\uFFFF\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;
function escText(s) { return String(s).replace(BAD_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;'); }
function escAttr(s) { return String(s).replace(BAD_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;').replace(/\t/g, '&#9;'); }
function serialize(node) {
  if (node.name === '#root') return node.children.map(serialize).join('');
  let s = '<' + node.name;
  for (const [k, v] of Object.entries(node.attrs || {})) s += ` ${k}="${escAttr(v)}"`;
  if (node.children.length) return s + '>' + node.children.map(serialize).join('') + `</${node.name}>`;
  if (node.text) return s + '>' + escText(node.text) + `</${node.name}>`;
  return s + '/>';
}
const clone = node => ({ name: node.name, attrs: { ...node.attrs }, text: node.text, children: node.children.map(clone) });
const el = (name, attrs = {}, children = [], text = '') => ({ name, attrs, children, text });
function removeChild(parent, child) { const i = parent.children.indexOf(child); if (i >= 0) parent.children.splice(i, 1); }
function insertAfter(parent, ref, node) { const i = parent.children.indexOf(ref); parent.children.splice(i < 0 ? parent.children.length : i + 1, 0, node); }
function rootEl(tree) { return tree ? tree.children.find(c => c.name && c.name !== '#root') || null : null; }

// ---------------------------------------------------------------- 包与关系
function resolvePart(base, target) {
  if (!target) return '';
  if (target.startsWith('/')) return target.slice(1);
  const parts = path.posix.dirname(base).split('/').filter(Boolean);
  for (const seg of target.split('/')) { if (seg === '..') parts.pop(); else if (seg && seg !== '.') parts.push(seg); }
  return parts.join('/');
}
const relsPathOf = part => path.posix.join(path.posix.dirname(part), '_rels', path.posix.basename(part) + '.rels');
function relativeTarget(fromPart, toPart) { return path.posix.relative(path.posix.dirname(fromPart), toPart); }

// 部件名规范键：OPC 部件名不区分大小写；有的工具写出反斜杠名，统一成正斜杠
const partKey = name => String(name).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
class Pkg {
  constructor(file) {
    this.file = file;
    this.zip = openZip(file);
    this.cache = new Map();
  }
  has(name) { return this.zip.entries.has(partKey(name)); }
  buf(name) {
    const key = String(name).replace(/\\/g, '/').replace(/^\/+/, '');
    if (this.cache.has(key)) return this.cache.get(key);
    const entry = this.zip.entries.get(key.toLowerCase());
    if (!entry) return null;
    if (!entry.raw) { const empty = Buffer.alloc(0); this.cache.set(key, empty); return empty; } // 空部件（有的工具会写出空的自定义部件）
    const b = readEntry(this.zip, key, Number.MAX_SAFE_INTEGER); // 用规范名查：条目名带反斜杠时原名查不到
    if (!b) throw new Error(`模板里的「${entry.name}」读不出来（压缩格式不支持或文件已损坏）`);
    this.cache.set(key, b);
    return b;
  }
  xml(name) { const b = this.buf(name); return b ? parseXml(b.toString('utf8')) : null; }
  rels(part) {
    const tree = this.xml(relsPathOf(part));
    const list = [];
    for (const r of kids(rootEl(tree), 'Relationship')) {
      const external = r.attrs.TargetMode === 'External';
      list.push({ id: r.attrs.Id, type: String(r.attrs.Type || ''), target: r.attrs.Target, external, part: external ? '' : resolvePart(part, r.attrs.Target) });
    }
    return list;
  }
  names() { return [...this.zip.entries.values()].map(e => e.name).filter(n => !n.endsWith('/')); }
}

function slideList(pkg) {
  const pres = pkg.xml('ppt/presentation.xml');
  if (!pres) throw new Error('这不是有效的 PPT 文件（缺少 presentation.xml）');
  const presEl = rootEl(pres);
  const rels = pkg.rels('ppt/presentation.xml');
  const sz = kid(presEl, 'sldSz');
  const slides = [];
  for (const s of kids(kid(presEl, 'sldIdLst'), 'sldId')) {
    const rid = s.attrs['r:id'] || Object.entries(s.attrs).find(([k]) => ln(k) === 'id' && k !== 'id')?.[1];
    const rel = rels.find(r => r.id === rid);
    if (rel && rel.part) slides.push({ part: rel.part, rid, sldId: num(s.attrs.id) });
  }
  return { slides, w: num(sz?.attrs.cx, 12192000), h: num(sz?.attrs.cy, 6858000), presTree: pres, presRels: rels };
}

// ---------------------------------------------------------------- 形状遍历、位置、字号继承
function xfrmOf(node) {
  const tag = ln(node.name);
  const x = tag === 'graphicFrame' ? kid(node, 'xfrm') : tag === 'grpSp' ? at(node, 'grpSpPr', 'xfrm') : at(node, 'spPr', 'xfrm');
  if (!x) return null;
  const off = kid(x, 'off'), ext = kid(x, 'ext');
  if (!off || !ext) return null;
  const box = { x: num(off.attrs.x), y: num(off.attrs.y), w: num(ext.attrs.cx), h: num(ext.attrs.cy) };
  if (tag === 'grpSp') {
    const co = kid(x, 'chOff'), ce = kid(x, 'chExt');
    box.ch = { x: num(co?.attrs.x), y: num(co?.attrs.y), w: num(ce?.attrs.cx, box.w) || box.w, h: num(ce?.attrs.cy, box.h) || box.h };
  }
  return box;
}
const IDENT = { sx: 1, sy: 1, dx: 0, dy: 0 };
function applyTf(box, tf) { return box && { x: box.x * tf.sx + tf.dx, y: box.y * tf.sy + tf.dy, w: box.w * tf.sx, h: box.h * tf.sy }; }
function groupTf(box, outer) {
  const kx = box.ch.w ? box.w / box.ch.w : 1, ky = box.ch.h ? box.h / box.ch.h : 1;
  return { sx: kx * outer.sx, sy: ky * outer.sy, dx: (box.x - box.ch.x * kx) * outer.sx + outer.dx, dy: (box.y - box.ch.y * ky) * outer.sy + outer.dy };
}
function phInfo(sp) {
  const nvPr = at(sp, 'nvSpPr', 'nvPr') || at(sp, 'nvGraphicFramePr', 'nvPr') || at(sp, 'nvPicPr', 'nvPr');
  const ph = kid(nvPr, 'ph');
  return ph ? { type: ph.attrs.type || 'body', idx: ph.attrs.idx } : null;
}
const phFamily = t => (t === 'title' || t === 'ctrTitle' ? 'title' : ['body', 'subTitle', 'obj', 'tx'].includes(t) ? 'body' : t);
function findPh(tree, info) {
  if (!tree || !info) return null;
  const all = [];
  (function walk(n) { for (const c of n.children || []) { if (ln(c.name) === 'sp') { const p = phInfo(c); if (p) all.push({ sp: c, p }); } else if (ln(c.name) === 'grpSp' || ln(c.name) === 'spTree') walk(c); } })(at(rootEl(tree), 'cSld', 'spTree') || { children: [] });
  if (info.idx != null) { const hit = all.find(x => x.p.idx === info.idx); if (hit) return hit.sp; }
  return (all.find(x => x.p.type === info.type) || all.find(x => phFamily(x.p.type) === phFamily(info.type)) || {}).sp || null;
}
function lvlSize(lst, lvl) {
  const p = kid(lst, `lvl${lvl + 1}pPr`);
  const sz = at(p, 'defRPr')?.attrs.sz;
  return sz ? num(sz) / 100 : 0;
}

// 一页的上下文：版式、母版（占位符的位置和字号从这里继承）
function slideContext(pkg, part, deck) {
  const rels = pkg.rels(part);
  const layoutPart = rels.find(r => r.type.endsWith('/slideLayout'))?.part || '';
  const layout = layoutPart ? pkg.xml(layoutPart) : null;
  const masterPart = layoutPart ? pkg.rels(layoutPart).find(r => r.type.endsWith('/slideMaster'))?.part || '' : '';
  const master = masterPart ? pkg.xml(masterPart) : null;
  return { rels, layoutPart, layout, master, deck };
}
function inheritedSize(sp, lvl, ctx) {
  const info = phInfo(sp);
  const own = lvlSize(at(sp, 'txBody', 'lstStyle'), lvl);
  if (own) return own;
  if (info) {
    for (const tree of [ctx.layout, ctx.master]) {
      const ph = findPh(tree, info);
      const s = ph && lvlSize(at(ph, 'txBody', 'lstStyle'), lvl);
      if (s) return s;
    }
    const tx = at(rootEl(ctx.master), 'txStyles');
    const fam = phFamily(info.type);
    const s = lvlSize(kid(tx, fam === 'title' ? 'titleStyle' : fam === 'body' ? 'bodyStyle' : 'otherStyle'), lvl);
    if (s) return s;
  }
  return ctx.deck.defaultSize;
}
function boxOf(node, tf, ctx) {
  let box = xfrmOf(node);
  if (!box && ln(node.name) === 'sp') {
    const info = phInfo(node);
    for (const tree of [ctx.layout, ctx.master]) {
      const ph = info && findPh(tree, info);
      box = ph && xfrmOf(ph);
      if (box) break;
    }
  }
  return box ? applyTf(box, tf) : null;
}

// ---------------------------------------------------------------- 段落
function paraText(p) {
  let s = '';
  for (const c of p.children) {
    const t = ln(c.name);
    if (t === 'r' || t === 'fld') s += kid(c, 't')?.text || '';
    else if (t === 'br') s += '\n';
  }
  return s.trim();
}
function firstRun(p) { return p.children.find(c => ['r', 'fld'].includes(ln(c.name)) && (kid(c, 't')?.text || '').trim()) || p.children.find(c => ln(c.name) === 'r') || null; }
function paraProps(p, fallbackSize, fontScale = 1) {
  const r = firstRun(p);
  const rPr = r && kid(r, 'rPr');
  const end = kid(p, 'endParaRPr');
  const defR = at(p, 'pPr', 'defRPr');
  const sz = num(rPr?.attrs.sz) || num(end?.attrs.sz) || num(defR?.attrs.sz);
  return {
    size: (sz ? sz / 100 : fallbackSize) * fontScale,
    bold: rPr?.attrs.b === '1' || rPr?.attrs.b === 'true',
    spc: num(rPr?.attrs.spc) / 100,
  };
}
const lvlOf = p => Math.max(0, Math.min(8, num(at(p, 'pPr')?.attrs.lvl)));

// 写一段：文字放进第一个 run，删其余 run、换行和域；需要时把中英文字体设成微软雅黑。
function setFont(run) {
  let rPr = kid(run, 'rPr');
  const P = pfx(run.name);
  if (!rPr) { rPr = el(P + 'rPr', { lang: 'zh-CN', altLang: 'en-US' }); run.children.unshift(rPr); }
  const AFTER = ['ea', 'cs', 'sym', 'hlinkClick', 'hlinkMouseOver', 'rtl', 'extLst'];
  let latin = kid(rPr, 'latin');
  if (!latin) {
    latin = el(P + 'latin');
    const i = rPr.children.findIndex(c => AFTER.includes(ln(c.name)));
    rPr.children.splice(i < 0 ? rPr.children.length : i, 0, latin);
  }
  latin.attrs.typeface = FONT;
  let ea = kid(rPr, 'ea');
  if (!ea) { ea = el(P + 'ea'); insertAfter(rPr, latin, ea); }
  ea.attrs.typeface = FONT;
}
function writePara(p, text, { font = true } = {}) {
  const P = pfx(p.name);
  let runs = kids(p, 'r');
  if (!runs.length) {
    const fld = kid(p, 'fld');
    const src = (fld && kid(fld, 'rPr')) || kid(p, 'endParaRPr');
    const r = el(P + 'r');
    if (src) { const rp = clone(src); rp.name = P + 'rPr'; r.children.push(rp); }
    r.children.push(el(P + 't'));
    const end = kid(p, 'endParaRPr');
    if (end) p.children.splice(p.children.indexOf(end), 0, r); else p.children.push(r);
    runs = [r];
  }
  for (const c of [...p.children]) if (['br', 'fld'].includes(ln(c.name)) || (ln(c.name) === 'r' && c !== runs[0])) removeChild(p, c);
  let t = kid(runs[0], 't');
  if (!t) { t = el(P + 't'); runs[0].children.push(t); }
  t.text = String(text ?? '').replace(/\r?\n/g, ' ');
  t.children = [];
  if (font) setFont(runs[0]);
}

// ---------------------------------------------------------------- 读整份稿的固定文字
function textShapes(spTree) {
  const out = [];
  (function walk(n) {
    for (const c of n.children || []) {
      const t = ln(c.name);
      if (t === 'grpSp') walk(c);
      else if (t === 'sp' && kid(c, 'txBody')) out.push(c);
      else if (t === 'AlternateContent') { const ch = kid(c, 'Choice') || kid(c, 'Fallback'); if (ch) walk(ch); }
    }
  })(spTree);
  return out;
}
function fixedTexts(pkg, slides) {
  const freq = new Map();
  for (const s of slides) {
    const tree = pkg.xml(s.part);
    const seen = new Set();
    for (const sp of textShapes(at(rootEl(tree), 'cSld', 'spTree'))) {
      for (const p of kids(kid(sp, 'txBody'), 'p')) { const t = paraText(p); if (t.length >= 2 && !FILL_ME_RE.test(t)) seen.add(t); }
    }
    for (const t of seen) freq.set(t, (freq.get(t) || 0) + 1);
  }
  return new Set([...freq].filter(([, n]) => n >= FIXED_MIN_PAGES).map(([t]) => t));
}

// ---------------------------------------------------------------- 描述一页：文字位置与容量
function describeSlide(pkg, tree, part, pageNo, deck, fixed) {
  const ctx = slideContext(pkg, part, deck);
  const items = {}, lines = [], fixedKept = [], pictures = [];
  let sN = 0, tN = 0;
  const spTree = at(rootEl(tree), 'cSld', 'spTree');
  const walk = (n, tf) => {
    for (const c of n.children || []) {
      const t = ln(c.name);
      if (t === 'grpSp') { const b = xfrmOf(c); walk(c, b && b.ch ? groupTf(b, tf) : tf); continue; }
      if (t === 'AlternateContent') { const ch = kid(c, 'Choice') || kid(c, 'Fallback'); if (ch) walk(ch, tf); continue; }
      if (t === 'pic') { pictures.push(at(c, 'nvPicPr', 'cNvPr')?.attrs.name || '图片'); continue; }
      if (t === 'graphicFrame') {
        const tbl = at(c, 'graphic', 'graphicData', 'tbl');
        if (tbl) { const it = describeTable(c, tbl, tf, ctx); if (it) { tN++; items['T' + tN] = it; } }
        continue;
      }
      if (t !== 'sp' || !kid(c, 'txBody')) continue;
      const it = describeText(c, tf, ctx);
      if (!it) continue;
      if (it.texts.every(x => fixed.has(x) || HINT_RE.test(x))) { fixedKept.push({ page: pageNo, text: it.texts.join(' / ') }); continue; }
      sN++; items['S' + sN] = it;
    }
  };
  walk(spTree, IDENT);
  // 描述文字（给模型看）
  for (const [key, it] of Object.entries(items)) {
    if (it.type === 'text') {
      lines.push(`${key}｜${it.role}｜${it.texts.length} 段（最多 ${it.cap} 段）｜每段最多字数：${JSON.stringify(it.limits)}｜原文：${JSON.stringify(it.texts)}`);
    } else {
      lines.push(`${key}｜表格 ${it.cols} 列｜表头：${JSON.stringify(it.rows[0] || [])}｜示例行 ${it.rows.length - 1} 行，前两行：${JSON.stringify(it.rows.slice(1, 3))}｜每格最多字数（按列）：${JSON.stringify(it.limits)}`);
    }
  }
  // 并排分栏：同宽、同字号、顶边接近、都有 2 段以上的文本框，视为同一个列表的几栏
  const multi = Object.entries(items).filter(([, v]) => v.type === 'text' && v.texts.length >= 2);
  const used = new Set(), groups = [];
  multi.forEach(([k1, v1], i) => {
    if (used.has(k1)) return;
    const grp = [k1];
    for (const [k2, v2] of multi.slice(i + 1)) {
      if (used.has(k2)) continue;
      if (Math.abs(v1.box.w - v2.box.w) < 0.08 * Math.max(v1.box.w, 1) && Math.abs(v1.box.y - v2.box.y) < 400000 && Math.abs(v1.props[0].size - v2.props[0].size) < 0.6) grp.push(k2);
    }
    if (grp.length > 1) {
      grp.forEach(k => used.add(k));
      groups.push(grp);
      const total = grp.reduce((s, k) => s + items[k].cap, 0);
      lines.push(`注意：${grp.join('、')} 是同一个列表并排的 ${grp.length} 栏（合计最多 ${total} 个位置）。材料条目按顺序先填满第一栏再填下一栏，不重复；条目不够时，后面多出来的位置直接不写（输出更短的数组，可以是空数组）。`);
    }
  });
  const head = `第 ${pageNo} 页（另有图片 ${pictures.length} 张，图片不改）：`;
  return { page: pageNo, part, items, groups, pictures, fixedKept, text: [head, ...(lines.length ? lines : ['（这一页没有可填的文字）'])].join('\n') };
}

function describeText(sp, tf, ctx) {
  const body = kid(sp, 'txBody');
  const paras = kids(body, 'p').filter(p => paraText(p));
  if (!paras.length) return null;
  const box = boxOf(sp, tf, ctx) || { x: 0, y: 0, w: ctx.deck.w, h: 0 };
  const bodyPr = kid(body, 'bodyPr');
  const vert = bodyPr?.attrs.vert && !['horz'].includes(bodyPr.attrs.vert);
  const fontScale = num(at(bodyPr, 'normAutofit')?.attrs.fontScale, 100000) / 100000 || 1;
  const wEmu = vert ? box.h : box.w, hEmu = vert ? box.w : box.h;
  const ins = (num(bodyPr?.attrs.lIns, DEFAULT_INSET) + num(bodyPr?.attrs.rIns, DEFAULT_INSET)) / EMU_PT;
  const insV = (num(bodyPr?.attrs.tIns, DEFAULT_INSET_V) + num(bodyPr?.attrs.bIns, DEFAULT_INSET_V)) / EMU_PT;
  const noWrap = bodyPr?.attrs.wrap === 'none';
  const texts = paras.map(paraText);
  const props = paras.map(p => paraProps(p, inheritedSize(sp, lvlOf(p), ctx), fontScale));
  const baseAvail = Math.max(20, wEmu / EMU_PT - ins);
  const avail = props.map((pr, i) => (noWrap ? Math.max(baseAvail, textWidthPt(texts[i], pr.size, pr.bold, pr.spc)) : baseAvail));
  const origLines = texts.map((t, i) => (noWrap ? 1 : linesNeeded(t || 'XX', avail[i], props[i].size, props[i].bold, props[i].spc)));
  const limits = texts.map((t, i) => Math.max(1, Math.floor(avail[i] * origLines[i] / (props[i].size + props[i].spc))));
  const size0 = props[0].size;
  const cap = hEmu ? Math.max(texts.length, Math.floor((hEmu / EMU_PT - insV) / (size0 * 1.5))) : texts.length;
  const info = phInfo(sp);
  const role = info && phFamily(info.type) === 'title' ? '标题' : '文本框';
  return { type: 'text', node: sp, texts, props, avail, origLines, limits, cap, box, role, insV };
}

function describeTable(frame, tbl, tf, ctx) {
  const box = applyTf(xfrmOf(frame) || { x: 0, y: 0, w: 0, h: 0 }, tf);
  const cols = kids(kid(tbl, 'tblGrid'), 'gridCol').map(g => num(g.attrs.w) * tf.sx);
  const trs = kids(tbl, 'tr');
  if (!trs.length || !cols.length) return null;
  const rows = trs.map(tr => kids(tr, 'tc').map(tc => kids(kid(tc, 'txBody'), 'p').map(paraText).filter(Boolean).join(' ')));
  const sample = trs.length > 1 ? trs.slice(1) : trs;
  const colInfo = cols.map((w, ci) => {
    let size = 0, bold = false, spc = 0, avail = 0, lines = 1;
    sample.forEach(tr => {
      const tc = kids(tr, 'tc')[ci];
      if (!tc) return;
      const tcPr = kid(tc, 'tcPr');
      const a = Math.max(10, w / EMU_PT - (num(tcPr?.attrs.marL, DEFAULT_INSET) + num(tcPr?.attrs.marR, DEFAULT_INSET)) / EMU_PT);
      const p = kids(kid(tc, 'txBody'), 'p').find(q => paraText(q)) || kids(kid(tc, 'txBody'), 'p')[0];
      const pr = p ? paraProps(p, ctx.deck.defaultSize) : { size: ctx.deck.defaultSize, bold: false, spc: 0 };
      if (!size) { size = pr.size; bold = pr.bold; spc = pr.spc; avail = a; }
      const txt = p ? kids(kid(tc, 'txBody'), 'p').map(paraText).filter(Boolean).join(' ') : '';
      lines = Math.max(lines, linesNeeded(txt || 'XX', a, pr.size, pr.bold, pr.spc));
    });
    if (!size) { size = ctx.deck.defaultSize; avail = Math.max(10, w / EMU_PT - 14.4); }
    return { size, bold, spc, avail, lines, limit: Math.max(1, Math.floor(avail * lines / (size + spc))) };
  });
  return { type: 'table', node: frame, tbl, rows, cols: cols.length, colInfo, limits: colInfo.map(c => c.limit), box, dataRows: trs.length - 1 };
}

// ---------------------------------------------------------------- 对外：读模板
function openTemplate(file) {
  const pkg = new Pkg(file);
  const deck = slideList(pkg);
  if (!deck.slides.length) throw new Error('这份 PPT 里没有幻灯片页面');
  if (deck.slides.length > MAX_SLIDES) throw new Error(`这份 PPT 有 ${deck.slides.length} 页，超过 ${MAX_SLIDES} 页的稿子请先拆开再填`);
  const dts = at(rootEl(deck.presTree), 'defaultTextStyle');
  deck.defaultSize = lvlSize(dts, 0) || 18;
  return { pkg, deck };
}
// 页码逐个严格校验：负数、0、小数或别的写法直接说明哪一个不对，不悄悄改成别的页
function normalizePages(pages, total) {
  const raw = Array.isArray(pages) ? pages : String(pages ?? '').split(/[,，、;；\s]+/).filter(Boolean);
  const bad = [], list = [];
  for (const x of raw) {
    const s = String(x).trim();
    if (/^\d+$/.test(s) && Number(s) >= 1) list.push(Number(s)); else bad.push(s || '（空）');
  }
  if (bad.length) throw new Error(`页码只能是 1 起的整数，这些写法不对：${bad.slice(0, 5).join('、')}`);
  const uniq = [...new Set(list)].sort((a, b) => a - b);
  if (!uniq.length) throw new Error('请勾选要填的页');
  const over = uniq.filter(n => n > total);
  if (over.length) throw new Error(`这份 PPT 只有 ${total} 页，没有第 ${over.join('、')} 页`);
  if (uniq.length > MAX_PAGES) throw new Error(`一次最多填 ${MAX_PAGES} 页，请分几次填`);
  return uniq;
}
function describe(file, pages) {
  const { pkg, deck } = openTemplate(file);
  const list = normalizePages(pages, deck.slides.length);
  const fixed = fixedTexts(pkg, deck.slides);
  const out = list.map(n => describeSlide(pkg, pkg.xml(deck.slides[n - 1].part), deck.slides[n - 1].part, n, deck, fixed));
  if (!out.some(d => Object.keys(d.items).length)) throw new Error(`第 ${list.join('、')} 页上没有可填的文字（只有图片或固定的栏目名）`);
  return { pages: out, pageNos: list, totalPages: deck.slides.length, fixedKept: out.flatMap(d => d.fixedKept), fileName: path.basename(file) };
}

// ---------------------------------------------------------------- 填写方案：整理、合并、复测
// 模型偶尔把段落写成 {text:"…"} 这样的对象：取里面的文字，取不到就当空，不写出 [object Object]
function cleanText(v) {
  if (v && typeof v === 'object') v = typeof v.text === 'string' ? v.text : typeof v.t === 'string' ? v.t : '';
  return String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/\s*\n\s*/g, ' ').trim(); }
function normalizePlan(raw) {
  let plan = raw;
  if (typeof plan === 'string') {
    try { plan = JSON.parse(plan); } catch (err) { throw new Error(`填写方案的格式有语法错误，请检查引号与括号后重试（${err.message}）`); }
  }
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('填写方案应为对象：{"页码": {"S1": ["段落"], "T1": {"rows": [["格"]]}}}');
  // 有的模型会把各页再包一层 {"pages": {...}} 或 {"plan": {...}}：拆开
  for (const k of ['plan', 'pages']) {
    const inner = plan[k];
    if (inner && typeof inner === 'object' && !Array.isArray(inner) && !Object.keys(plan).some(x => /^\d+$/.test(x))) {
      plan = { ...inner, 说明: plan['说明'] ?? inner['说明'], 未放下: plan['未放下'] ?? inner['未放下'] };
    }
  }
  const pages = {};
  for (const [k, v] of Object.entries(plan)) {
    const page = /^\d+$/.test(k) ? k : (k.match(/^第?\s*(\d+)\s*页?$/) || [])[1];
    if (!page || !v || typeof v !== 'object') continue;
    const slots = {};
    for (const [key, val] of Object.entries(v)) {
      if (/^S\d+$/.test(key)) slots[key] = (Array.isArray(val) ? val : [val]).map(cleanText).filter(Boolean);
      else if (/^T\d+$/.test(key)) {
        const rows = Array.isArray(val) ? val : Array.isArray(val?.rows) ? val.rows : null;
        if (rows) slots[key] = { rows: rows.filter(r => Array.isArray(r) || typeof r === 'string').map(r => (Array.isArray(r) ? r : [r]).map(cleanText)) };
      }
    }
    pages[page] = { ...(pages[page] || {}), ...slots };
  }
  const notPlaced = [].concat(plan['未放下'] || plan.notPlaced || []).map(cleanText).filter(Boolean).slice(0, 30);
  const note = cleanText(plan['说明'] || plan.note || '').slice(0, 400);
  return { pages, notPlaced, note };
}
function mergePlan(prev, next) {
  if (!prev) return next;
  const pages = { ...prev.pages };
  for (const [pg, slots] of Object.entries(next.pages)) pages[pg] = { ...(pages[pg] || {}), ...slots };
  return { pages, notPlaced: next.notPlaced.length ? next.notPlaced : prev.notPlaced, note: next.note || prev.note };
}
function checkPlan(desc, plan) {
  const tooLong = [], overCap = [], unknown = [];
  for (const d of desc.pages) {
    const slots = plan.pages[String(d.page)] || {};
    for (const [key, val] of Object.entries(slots)) {
      const it = d.items[key];
      if (!it || (it.type === 'text') !== Array.isArray(val)) { unknown.push(`第 ${d.page} 页 ${key}`); continue; }
      if (it.type === 'text') {
        val.forEach((t, i) => {
          const j = Math.min(i, it.texts.length - 1), pr = it.props[j];
          if (linesNeeded(t, it.avail[j], pr.size, pr.bold, pr.spc) > it.origLines[j]) tooLong.push({ page: d.page, key, index: i, limit: it.limits[j], text: t });
        });
        if (val.length > it.cap) overCap.push({ page: d.page, key, cap: it.cap, count: val.length });
      } else {
        val.rows.forEach((row, ri) => row.forEach((t, ci) => {
          const c = it.colInfo[ci];
          if (c && linesNeeded(t, c.avail, c.size, c.bold, c.spc) > c.lines) tooLong.push({ page: d.page, key, row: ri, col: ci, limit: c.limit, text: t });
        }));
      }
    }
  }
  return { tooLong, overCap, unknown };
}
function reminderText(check) {
  const lines = [];
  for (const x of check.tooLong.slice(0, 40)) {
    lines.push(`第 ${x.page} 页 ${x.key}${x.index != null ? ` 第 ${x.index + 1} 段` : ` 第 ${x.row + 1} 行第 ${x.col + 1} 列`}：最多 ${x.limit} 字，现在「${x.text}」`);
  }
  for (const x of check.overCap) lines.push(`第 ${x.page} 页 ${x.key}：写了 ${x.count} 段，这个框最多放 ${x.cap} 段，请合并或精简`);
  return lines;
}

// ---------------------------------------------------------------- 写回
function writeTextShape(it, texts, opts) {
  const body = kid(it.node, 'txBody');
  const paras = kids(body, 'p').filter(p => paraText(p));
  if (!paras.length) return;
  if (!texts.length) { // 空数组：这一栏不写，留一个空段保持框的格式
    paras.slice(1).forEach(p => removeChild(body, p));
    writePara(paras[0], '', opts);
    return;
  }
  const tmpl = clone(paras[paras.length - 1]);
  paras.slice(texts.length).forEach(p => removeChild(body, p));
  let last = paras[Math.min(texts.length, paras.length) - 1];
  const live = paras.slice(0, Math.min(texts.length, paras.length));
  for (let i = paras.length; i < texts.length; i++) { const p = clone(tmpl); insertAfter(body, last, p); last = p; live.push(p); }
  live.forEach((p, i) => writePara(p, texts[i], opts));
}
function writeCell(tc, text, opts) {
  const body = kid(tc, 'txBody');
  if (!body) return;
  const ps = kids(body, 'p');
  ps.slice(1).forEach(p => removeChild(body, p));
  if (ps[0]) writePara(ps[0], text, opts);
}
function fillTable(it, rows, cap, opts, keepHeight = false) {
  const tbl = it.tbl;
  const trs = kids(tbl, 'tr');
  const head = trs[0], data = trs.slice(1);
  const origH = data.reduce((s, tr) => s + num(tr.attrs.h), 0);
  const here = rows.slice(0, cap);
  // 复制出来的行去掉纵向合并标记，免得新行带着悬空的合并
  const tmpl = clone(data[data.length - 1]);
  kids(tmpl, 'tc').forEach(tc => { delete tc.attrs.rowSpan; delete tc.attrs.vMerge; });
  data.slice(here.length).forEach(tr => removeChild(tbl, tr));
  // 删行后，保留行里的纵向合并不能超出表格末尾
  const remain = kids(tbl, 'tr');
  remain.forEach((tr, ri) => kids(tr, 'tc').forEach(tc => { if (tc.attrs.rowSpan && ri + num(tc.attrs.rowSpan) > remain.length) tc.attrs.rowSpan = String(Math.max(1, remain.length - ri)); }));
  let last = data[Math.min(here.length, data.length) - 1] || head;
  for (let i = data.length; i < here.length; i++) { const tr = clone(tmpl); insertAfter(tbl, last, tr); last = tr; }
  const live = kids(tbl, 'tr').slice(1);
  const n = here.length;
  if (n) {
    const h = keepHeight || n >= data.length ? num(data[0].attrs.h) : Math.floor(origH / n);
    live.forEach(tr => { tr.attrs.h = String(h); });
  }
  here.forEach((row, ri) => kids(live[ri], 'tc').forEach((tc, ci) => writeCell(tc, ci < row.length ? row[ci] : '', opts)));
  const ext = at(it.node, 'xfrm', 'ext');
  if (ext) ext.attrs.cy = String(num(head.attrs.h) + live.reduce((s, tr) => s + num(tr.attrs.h), 0));
  return rows.slice(cap);
}

// 续页上已经没有剩余行的表格：只留表头，表格高度跟着收
function clearTable(it) {
  const trs = kids(it.tbl, 'tr');
  trs.slice(1).forEach(tr => removeChild(it.tbl, tr));
  // 表头若是跨行合并，只剩一行后合并标记会越界：去掉
  if (trs[0]) kids(trs[0], 'tc').forEach(tc => { delete tc.attrs.rowSpan; delete tc.attrs.vMerge; });
  const ext = at(it.node, 'xfrm', 'ext');
  if (ext && trs[0]) ext.attrs.cy = String(num(trs[0].attrs.h));
}

// 标题框：占位符标题优先，其次靠上、字号最大的文字框
function findTitle(tree, ctx) {
  const spTree = at(rootEl(tree), 'cSld', 'spTree');
  const cands = [];
  for (const sp of textShapes(spTree)) {
    const paras = kids(kid(sp, 'txBody'), 'p').filter(p => paraText(p));
    if (!paras.length) continue;
    const info = phInfo(sp);
    if (info && phFamily(info.type) === 'title') return { sp, p: paras[0] };
    const box = boxOf(sp, IDENT, ctx) || { y: 0 };
    const size = Math.max(...paras.map(p => paraProps(p, ctx.deck.defaultSize).size));
    cands.push({ sp, p: paras[0], key: [box.y > 1500000 ? 1 : 0, -size, box.y] });
  }
  cands.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2]);
  return cands[0] || null;
}
function markContinued(tree, ctx) {
  const t = findTitle(tree, ctx);
  if (!t) return;
  const runs = t.p.children.filter(c => ['r', 'fld'].includes(ln(c.name)));
  const lastRun = runs[runs.length - 1];
  const tn = lastRun && kid(lastRun, 't');
  if (tn && !/（续）$/.test(tn.text)) tn.text = `${tn.text}（续）`;
}

// 输出包：原有部件按原顺序原样写出，改过的页换成新 XML，续页等新部件追加在后。
class OutPkg {
  constructor(pkg) {
    this.pkg = pkg;
    // 写出的条目名一律用正斜杠（有的工具会写出反斜杠名，PowerPoint 认不全）
    this.names = pkg.names().map(n => n.replace(/\\/g, '/'));
    // 包内部件名按 OPC 规范不区分大小写：改动统一按规范键记，写出时沿用包里原来的大小写
    this.over = new Map();   // 规范部件名 → Buffer|string（替换或新增）
    this.added = [];
    this.lower = new Set(this.names.map(partKey));
  }
  has(name) { return this.over.has(partKey(name)) || this.pkg.has(name); }
  get(name) { const k = partKey(name); return this.over.has(k) ? this.over.get(k) : this.pkg.buf(name); }
  xml(name) { const b = this.get(name); return b ? parseXml(Buffer.isBuffer(b) ? b.toString('utf8') : b) : null; }
  set(name, data) { const k = partKey(name); if (!this.lower.has(k)) { this.added.push(String(name).replace(/\\/g, '/')); this.lower.add(k); } this.over.set(k, data); }
  freeName(dir, base, ext) {
    for (let n = 1; ; n++) { const nm = `${dir}/${base}${n}${ext}`; if (!this.lower.has(partKey(nm))) return nm; }
  }
  // 写出：没改动、且校验过能安全照搬的条目直接拷原压缩字节（连 CRC 一起），大视频模板也不卡；
  // 改过、新增、或照搬不了的（大文件扩展格式、加密、反斜杠名、目录对不上）都解压后重压，绝不写空。
  build() {
    const central = readCentral(this.pkg.file);
    const files = [];
    for (const name of this.names) {
      const k = partKey(name);
      if (this.over.has(k)) files.push({ name, data: this.over.get(k) });
      else files.push({ name, raw: central.get(k) || null, load: () => this.pkg.buf(name) });
    }
    for (const name of this.added) files.push({ name, data: this.over.get(partKey(name)) });
    return writeZipRaw(this.pkg.file, files);
  }
}

// 部件复制时要各自一份的类型（图表、SmartArt、嵌入对象）；图片、媒体、版式、超链接共用原部件即可。
const OWN_COPY = /\/(chart|chartEx|diagramData|diagramLayout|diagramQuickStyle|diagramColors|diagramDrawing|oleObject|package)$/;
function contentTypeOf(ctTree, part) {
  const types = rootEl(ctTree);
  const ov = kids(types, 'Override').find(o => String(o.attrs.PartName || '').replace(/^\//, '').toLowerCase() === part.toLowerCase());
  return ov ? ov.attrs.ContentType : '';
}
function addOverride(ctTree, part, type) {
  if (!type) return;
  const types = rootEl(ctTree);
  types.children.push(el(pfx(types.name) + 'Override', { PartName: '/' + part, ContentType: type }));
}
function relsXml(list) {
  const body = list.map(r => `<Relationship Id="${escAttr(r.id)}" Type="${escAttr(r.type)}" Target="${escAttr(r.target)}"${r.external ? ' TargetMode="External"' : ''}/>`).join('');
  return `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${body}</Relationships>`;
}
const OWN_COPY_DEP = /\/(package|chartStyle|chartColorStyle|oleObject|diagramDrawing)$/;
function copyPart(out, ct, part, depth = 0, copied = new Map()) {
  if (copied.has(partKey(part))) return copied.get(partKey(part));  // 同一张复制页里多处引用同一部件（如 SmartArt 的绘图）只复制一份
  if (out.get(part) == null) return part;           // 原稿里的悬空关系：原样保留，不复制
  const dir = path.posix.dirname(part), ext = path.posix.extname(part);
  const base = path.posix.basename(part, ext).replace(/\d+$/, '');
  const np = out.freeName(dir, base, ext);
  out.set(np, out.get(part));
  copied.set(partKey(part), np);
  addOverride(ct, np, contentTypeOf(ct, part));
  const rp = relsPathOf(part);
  if (out.get(rp)) {
    const list = out.has(rp) ? relsFrom(out, part) : [];
    // 图表依赖的内嵌工作簿、图表样式与配色也各复制一份，免得两张图表共用一份数据
    out.set(relsPathOf(np), relsXml(list.map(r => {
      if (r.external) return r;
      const target = depth < 2 && OWN_COPY_DEP.test(r.type) ? copyPart(out, ct, r.part, depth + 1, copied) : r.part;
      return { ...r, part: target, target: relativeTarget(np, target) };
    })));
  }
  return np;
}
function relsFrom(out, part) {
  const tree = out.xml(relsPathOf(part));
  return kids(rootEl(tree), 'Relationship').map(r => {
    const external = r.attrs.TargetMode === 'External';
    return { id: r.attrs.Id, type: String(r.attrs.Type || ''), target: r.attrs.Target, external, part: external ? '' : resolvePart(part, r.attrs.Target) };
  });
}
// 把第 srcIndex 页（当前状态）复制一份插在它后面，返回新页的部件名与树。
function duplicateSlide(out, state, srcIndex, srcTree) {
  const src = state.slides[srcIndex];
  const np = out.freeName('ppt/slides', 'slide', '.xml');
  out.set(np, ''); // 先占住名字，最后统一写入序列化后的内容
  const tree = parseXml(serialize(srcTree));
  // 关系：同编号指向同目标（图片、版式、超链接共用原部件），图表、SmartArt、嵌入对象各复制一份；备注、批注不带。
  const rels = relsFrom(out, src.part).filter(r => !/\/(notesSlide|comments|commentAuthors)$/.test(r.type) && !/\/comments$/i.test(r.type));
  const copied = new Map();
  const mapped = rels.map(r => {
    if (r.external) return r;
    const target = OWN_COPY.test(r.type) ? copyPart(out, state.ct, r.part, 0, copied) : r.part;
    return { ...r, part: target, target: relativeTarget(np, target) };
  });
  out.set(relsPathOf(np), relsXml(mapped));
  addOverride(state.ct, np, contentTypeOf(state.ct, src.part) || 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml');
  // presentation.xml：新 sldId 插在源页后；presentation 关系里加一条
  // 关系编号不能和包里已有的重复（拿填过、续过页的稿子再填时，里面已经有 rIdFill1 这类编号）
  const usedRids = new Set(state.presRels.map(r => r.id));
  let rid;
  do rid = `rIdFill${state.nextRid++}`; while (usedRids.has(rid));
  state.presRels.push({ id: rid, type: SLIDE_REL, target: relativeTarget('ppt/presentation.xml', np), external: false, part: np });
  const lst = kid(rootEl(state.presTree), 'sldIdLst');
  const srcEl = kids(lst, 'sldId').find(s => num(s.attrs.id) === src.sldId);
  const sldId = nextSlideId(state);
  const ridAttr = Object.keys(srcEl.attrs).find(k => ln(k) === 'id' && k !== 'id') || 'r:id';
  insertAfter(lst, srcEl, el(srcEl.name, { id: String(sldId), [ridAttr]: rid }));
  // 带「节」的文稿：新页放进源页所在的节，否则 PowerPoint 会提示修复
  (function walk(n) {
    for (const c of n.children || []) {
      if (ln(c.name) === 'sldIdLst' && c !== lst) {
        const hit = kids(c, 'sldId').find(s => num(s.attrs.id) === src.sldId);
        if (hit) insertAfter(c, hit, el(hit.name, { id: String(sldId) }));
      } else walk(c);
    }
  })(kid(rootEl(state.presTree), 'extLst') || { children: [] });
  const entry = { part: np, rid, sldId, continuation: true };
  state.slides.splice(srcIndex + 1, 0, entry);
  state.trees.set(np, tree);
  return { part: np, tree, index: srcIndex + 1 };
}

// 新页编号：在已有最大号后面接着排；碰到 ECMA-376 的上限（2147483647）就从 256 往上找空号
function nextSlideId(state) {
  const used = new Set();
  (function walk(n) { for (const c of n.children || []) { if (ln(c.name) === 'sldId') used.add(num(c.attrs.id)); walk(c); } })(rootEl(state.presTree));
  let id = state.maxSldId + 1;
  if (id > 2147483647) { id = 256; while (used.has(id)) id++; } else state.maxSldId = id;
  return id;
}

// ---------------------------------------------------------------- zip：读中央目录、原样透传、只压改过的条目
const CRC_TABLE = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(buf) { let c = -1; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ -1) >>> 0; }
// 读中央目录，给每个条目判断「能不能原样照搬」：只有 32 位字段、没加密、名字是正斜杠、目录项签名对的才标 copy。
// 目录读不懂（含大文件扩展目录读坏）时返回空表：所有条目都走解压重压，不报错、不写空。
function readCentral(file) {
  const map = new Map();
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size, tailLen = Math.min(size, 65557 + 22);
    const tail = Buffer.alloc(tailLen); fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1; for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) return map;
    let count = tail.readUInt16LE(eocd + 10), cdSize = tail.readUInt32LE(eocd + 12), cdOff = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
      // 大文件扩展目录（ZIP64 EOCD）：小文件也可能这么写，按扩展记录读出真实值
      const loc = eocd - 20;
      if (loc < 0 || tail.readUInt32LE(loc) !== 0x07064b50) return map;
      const z64 = Buffer.alloc(56); fs.readSync(fd, z64, 0, 56, Number(tail.readBigUInt64LE(loc + 8)));
      if (z64.readUInt32LE(0) !== 0x06064b50) return map;
      count = Number(z64.readBigUInt64LE(32)); cdSize = Number(z64.readBigUInt64LE(40)); cdOff = Number(z64.readBigUInt64LE(48));
    }
    if (cdSize > 64 * 1024 * 1024 || cdOff + cdSize > size) return map;
    const cd = Buffer.alloc(cdSize); fs.readSync(fd, cd, 0, cdSize, cdOff);
    for (let q = 0, n = 0; n < count && q + 46 <= cd.length; n++) {
      if (cd.readUInt32LE(q) !== 0x02014b50) break;
      const flags = cd.readUInt16LE(q + 8), method = cd.readUInt16LE(q + 10), crc = cd.readUInt32LE(q + 16), comp = cd.readUInt32LE(q + 20), raw = cd.readUInt32LE(q + 24);
      const nl = cd.readUInt16LE(q + 28), xl = cd.readUInt16LE(q + 30), cl = cd.readUInt16LE(q + 32), off = cd.readUInt32LE(q + 42);
      const name = cd.toString('utf8', q + 46, q + 46 + nl);
      const copy = comp !== 0xffffffff && raw !== 0xffffffff && off !== 0xffffffff && !(flags & 1) && !name.includes('\\');
      const k = partKey(name);
      if (!map.has(k)) map.set(k, { method, crc, comp, raw, off, copy });
      q += 46 + nl + xl + cl;
    }
  } catch { map.clear(); } finally { if (fd != null) fs.closeSync(fd); }
  return map;
}
// 原样照搬一个条目的压缩字节：本地头签名、范围、读满都校验，任一不过返回 null（由调用方改走解压重压）
function rawBytes(fd, fileSize, r) {
  if (!r || !r.copy || r.off + 30 > fileSize) return null;
  const head = Buffer.alloc(30);
  if (fs.readSync(fd, head, 0, 30, r.off) !== 30 || head.readUInt32LE(0) !== 0x04034b50) return null;
  if (head.readUInt16LE(6) & 1) return null;
  const start = r.off + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  if (start + r.comp > fileSize) return null;
  const data = Buffer.alloc(r.comp);
  if (r.comp && fs.readSync(fd, data, 0, r.comp, start) !== r.comp) return null;
  return data;
}
function writeZipRaw(srcFile, files) {
  if (files.length > 0xffff) throw new Error(`填好的文件里有 ${files.length} 个部件，超过普通压缩格式的上限，暂不支持：请先在 PowerPoint 里另存一份精简的模板再试`);
  const fd = fs.openSync(srcFile, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    const parts = [], cen = []; let off = 0;
    for (const f of files) {
      const name = Buffer.from(String(f.name).replace(/\\/g, '/'), 'utf8');
      let method, crc, rawSize, data = null;
      if ('raw' in f) {
        // 该照搬的条目：先试原样拷，照搬不了就解压后重压；两样都拿不到直接报错，不写空数据
        data = rawBytes(fd, fileSize, f.raw);
        if (data) { method = f.raw.method; crc = f.raw.crc; rawSize = f.raw.raw; }
        else {
          const buf = f.load ? f.load() : null;
          if (!Buffer.isBuffer(buf)) throw new Error(`模板里的「${f.name}」读不出来（压缩格式不支持或文件已损坏）：请用 PowerPoint 另存一份再填`);
          crc = crc32(buf); rawSize = buf.length; data = zlib.deflateRawSync(buf, { level: 6 }); method = 8;
        }
      } else {
        if (f.data == null) throw new Error(`内部错误：「${f.name}」没有内容`);
        const buf = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
        crc = crc32(buf); rawSize = buf.length; data = zlib.deflateRawSync(buf, { level: 6 }); method = 8;
      }
      const comp = data.length;
      if (off + 30 + name.length + comp > 0xffffffff || rawSize > 0xffffffff) throw new Error('填好的文件会超过 4 GB，暂不支持：请先在 PowerPoint 里删掉视频、压缩图片再试');
      const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(method, 8); h.writeUInt16LE(0, 10); h.writeUInt16LE(0x21, 12); h.writeUInt32LE(crc, 14); h.writeUInt32LE(comp, 18); h.writeUInt32LE(rawSize, 22); h.writeUInt16LE(name.length, 26);
      const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(method, 10); c.writeUInt16LE(0, 12); c.writeUInt16LE(0x21, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(comp, 20); c.writeUInt32LE(rawSize, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(off, 42);
      parts.push(h, name, data); cen.push(c, name); off += 30 + name.length + comp;
    }
    const cd = Buffer.concat(cen), end = Buffer.alloc(22);
    if (off + cd.length > 0xffffffff) throw new Error('填好的文件会超过 4 GB，暂不支持：请先在 PowerPoint 里删掉视频、压缩图片再试');
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
    return Buffer.concat(parts.concat([cd, end]));
  } finally { fs.closeSync(fd); }
}
// 模板体积上限：再大的稿子在内存里拼新文件会拖慢 Hub，先请用户瘦身
const MAX_TEMPLATE_BYTES = 200 * 1024 * 1024;
function checkSize(file) {
  const size = fs.statSync(file).size;
  if (size > MAX_TEMPLATE_BYTES) throw new Error(`这份 PPT 有 ${Math.round(size / 1048576)} MB，超过 ${MAX_TEMPLATE_BYTES / 1048576} MB 暂不支持按模板填：可以先在 PowerPoint 里删掉视频、压缩图片，或只另存要填的那几页再试`);
  return size;
}

function sha1(b) { return crypto.createHash('sha1').update(b).digest('hex'); }

// 主入口：按方案写出新文件。返回核对报告（全是给人看的字段，界面再转成句子）。
function writeFilled({ source, out: outFile, pages, plan, keepFont = false }) {
  const t0 = Date.now();
  const srcStat = fs.statSync(source);
  const desc = describe(source, pages);
  const { pkg, deck } = openTemplate(source);
  const out = new OutPkg(pkg);
  const opts = { font: !keepFont };
  const state = {
    slides: deck.slides.map(s => ({ ...s })), presTree: deck.presTree, presRels: deck.presRels.slice(),
    ct: pkg.xml('[Content_Types].xml'), trees: new Map(), nextRid: 1,
    maxSldId: Math.max(255, ...deck.slides.map(s => s.sldId)),
  };
  const fixed = fixedTexts(pkg, deck.slides);
  const check = checkPlan(desc, plan);
  const filledParts = new Set(), touched = [], dropped = [], rests = new Map();
  let continued = 0;
  // 从后往前写：插入续页不影响前面页的序号
  for (const d of [...desc.pages].sort((a, b) => b.page - a.page)) {
    const slots = plan.pages[String(d.page)] || {};
    const part = deck.slides[d.page - 1].part;
    const tree = pkg.xml(part);
    state.trees.set(part, tree);
    const live = describeSlide(pkg, tree, part, d.page, deck, fixed);
    const ctx = slideContext(pkg, part, deck);
    filledParts.add(part);
    // 先写文本框再写表格：续页复制的是写好文字之后的本页
    const ordered = Object.entries(slots).sort((x, y) => (x[0][0] === 'T') - (y[0][0] === 'T'));
    for (const [key, val] of ordered) {
      const it = live.items[key];
      if (!it) continue;
      if (it.type === 'text' && Array.isArray(val)) {
        let texts = val;
        if (texts.length > it.cap) { dropped.push(...texts.slice(it.cap).map(t => ({ page: d.page, text: t }))); texts = texts.slice(0, it.cap); }
        writeTextShape(it, texts, opts);
        touched.push({ page: d.page, key });
      } else if (it.type === 'table' && val && Array.isArray(val.rows)) {
        if (!it.dataRows || !val.rows.length) continue;
        touched.push({ page: d.page, key });
        const rest = fillTable(it, val.rows, it.dataRows, opts);
        if (rest.length) rests.set(key, { rest, cap: it.dataRows });
      }
    }
    // 放不下的行：本页所有表格都填完第一批后，复制本页（已填好的状态）插在后面，标题加「（续）」；
    // 每张续页上，还有剩余行的表格接着填（保持原行高），已经填完的表格清成没有数据行，免得内容重复。
    let curIdx = d.page - 1, curTree = tree, guard = 0;
    while ([...rests.values()].some(r => r.rest.length) && guard++ < 30) {
      const dup = duplicateSlide(out, state, curIdx, curTree);
      const dupLive = describeSlide(pkg, dup.tree, part, d.page, deck, new Set()); // 续页的版式与本页相同，按本页取上下文
      // 续页上每张表：还有剩余行的接着填，其余（已填完的、本来没要求填的）一律清成只剩表头，免得内容重复
      Object.values(dupLive.items).filter(x => x.type === 'table').forEach((tIt, i) => {
        const r = rests.get('T' + (i + 1));
        if (r && r.rest.length) r.rest = fillTable(tIt, r.rest, r.cap, opts, true);
        else clearTable(tIt);
      });
      markContinued(dup.tree, ctx);
      filledParts.add(dup.part);
      continued += 1;
      curIdx = dup.index; curTree = dup.tree;
    }
    for (const r of rests.values()) dropped.push(...r.rest.map(row => ({ page: d.page, text: row.join(' / ') })));
    rests.clear();
  }
  // 序列化改过的页和包级部件
  for (const [part, tree] of state.trees) out.set(part, XML_HEAD + serialize(rootEl(tree)));
  if (continued) {
    out.set('ppt/presentation.xml', XML_HEAD + serialize(rootEl(state.presTree)));
    out.set(relsPathOf('ppt/presentation.xml'), relsXml(state.presRels));
    out.set('[Content_Types].xml', XML_HEAD + serialize(rootEl(state.ct)));
  }
  const buffer = out.build();
  const tmp = `${outFile}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, outFile);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* 没写出来就没有 */ }
    throw Object.assign(new Error('新文件写不进去（可能上一版正在 PowerPoint 里打开着，或磁盘已满）'), { code: 'FILL_OUT_WRITE', cause: err });
  }
  const report = verify({ source, outFile, deck, state, desc, plan, filledParts, check, dropped, srcStat, touched });
  return { path: outFile, report: { ...report, continued, seconds: Math.round((Date.now() - t0) / 100) / 10 } };
}

// ---------------------------------------------------------------- 核对报告
function verify({ source, outFile, deck, state, desc, plan, filledParts, check, dropped, srcStat, touched }) {
  const after = new Pkg(outFile);
  const afterDeck = slideList(after);
  afterDeck.defaultSize = deck.defaultSize;
  const orig = new Pkg(source);
  const targetParts = new Set(desc.pages.map(d => deck.slides[d.page - 1].part));
  let same = 0, others = 0;
  const changedOthers = [];
  deck.slides.forEach((s, i) => {
    if (targetParts.has(s.part)) return;
    others++;
    const a = orig.buf(s.part), b = after.buf(s.part);
    if (a && b && sha1(a) === sha1(b)) same++; else changedOthers.push(i + 1);
  });
  // 被填的页（含续页）：还剩哪些示例原文、哪些图片、有没有越界
  const leftExample = [], pictures = [], offCanvas = [], overflow = [];
  const touchedKeys = new Set(touched.map(t => `${t.page}|${t.key}`));
  const untouched = [];
  afterDeck.slides.forEach((s, idx) => {
    if (!filledParts.has(s.part)) return;
    const pageNo = idx + 1;
    const tree = after.xml(s.part);
    const ctx = slideContext(after, s.part, afterDeck);
    const now = new Set();
    for (const sp of textShapes(at(rootEl(tree), 'cSld', 'spTree'))) for (const p of kids(kid(sp, 'txBody'), 'p')) { const t = paraText(p); if (t) now.add(t); }
    const d = describeSlide(after, tree, s.part, pageNo, afterDeck, new Set());
    for (const it of Object.values(d.items)) {
      if (it.type === 'table') it.rows.slice(1).forEach(r => r.forEach(c => c && now.add(c)));
      checkFit(it, pageNo, afterDeck, overflow, offCanvas);
    }
    if (d.pictures.length) pictures.push({ page: pageNo, names: d.pictures.slice(0, 8), count: d.pictures.length });
    void ctx;
  });
  // 报告里的页码一律用新文件的页码（续页插入后，后面的页会往后挪）
  const outPage = n => { const i = afterDeck.slides.findIndex(s => s.part === deck.slides[n - 1].part); return i >= 0 ? i + 1 : n; };
  for (const d of desc.pages) {
    for (const [key, it] of Object.entries(d.items)) {
      const origs = it.type === 'text' ? it.texts : it.rows.slice(1).flat();
      if (!touchedKeys.has(`${d.page}|${key}`)) { untouched.push({ page: outPage(d.page), text: (it.type === 'text' ? it.texts.join(' / ') : `表格：${(it.rows[0] || []).join('、')}`).slice(0, 60) }); continue; }
      // 模型在方案里原样写回的文字（如标题与材料主题一致而保留）是有意保留，不算「没换」
      const sent = new Set(Object.values(plan.pages[String(d.page)] || {}).flatMap(v => (Array.isArray(v) ? v : (v.rows || []).flat())));
      for (const o of origs) if (o && o.length >= 4 && !/^\d+$/.test(o) && !sent.has(o) && stillThere(after, afterDeck, filledParts, o)) leftExample.push({ page: outPage(d.page), text: o.slice(0, 60) });
    }
  }
  const srcAfter = fs.statSync(source);
  return {
    slidesBefore: deck.slides.length,
    slidesAfter: afterDeck.slides.length,
    otherPagesSame: same, otherPages: others, changedOthers,
    sourceUnchanged: srcAfter.size === srcStat.size && srcAfter.mtimeMs === srcStat.mtimeMs,
    leftExample: dedupe(leftExample).slice(0, 20),
    untouched: untouched.slice(0, 20),
    pictures,
    notPlaced: [...plan.notPlaced, ...dropped.map(x => x.text)].slice(0, 30),
    offCanvas: offCanvas.slice(0, 20),
    overflow: overflow.slice(0, 20),
    tooLong: check.tooLong.map(x => ({ page: x.page, text: x.text.slice(0, 60), limit: x.limit })).slice(0, 20),
    fixedKept: desc.fixedKept.slice(0, 20).map(x => ({ ...x, page: outPage(x.page) })),
    filledPages: afterDeck.slides.map((s, i) => (filledParts.has(s.part) ? i + 1 : 0)).filter(Boolean),
    note: plan.note || '',
  };
}
function dedupe(list) { const seen = new Set(); return list.filter(x => { const k = x.page + '|' + x.text; if (seen.has(k)) return false; seen.add(k); return true; }); }
const presentCache = new WeakMap();
function stillThere(pkg, deck, parts, text) {
  let set = presentCache.get(pkg);
  if (!set) {
    set = new Set();
    for (const s of deck.slides) {
      if (!parts.has(s.part)) continue;
      const tree = pkg.xml(s.part);
      (function walk(n) { for (const c of n.children || []) { if (ln(c.name) === 'p') { const t = paraText(c); if (t) set.add(t); } else walk(c); } })(rootEl(tree));
      // 表格格子是多段拼起来的，也收一份
      (function walk(n) { for (const c of n.children || []) { if (ln(c.name) === 'tc') set.add(kids(kid(c, 'txBody'), 'p').map(paraText).filter(Boolean).join(' ')); else walk(c); } })(rootEl(tree));
    }
    presentCache.set(pkg, set);
  }
  return set.has(text);
}
function checkFit(it, pageNo, deck, overflow, offCanvas) {
  const slack = 6 * EMU_PT;
  if (it.type === 'text') {
    const need = it.texts.reduce((s, t, i) => s + linesNeeded(t, it.avail[i], it.props[i].size, it.props[i].bold, it.props[i].spc) * it.props[i].size * 1.2, 0);
    const room = it.box.h / EMU_PT - it.insV;
    if (it.box.h && need > room * 1.15 + 2) overflow.push({ page: pageNo, text: it.texts[0].slice(0, 30) });
    if (it.box.y + Math.max(it.box.h, (need + it.insV) * EMU_PT) > deck.h + slack || it.box.x + it.box.w > deck.w + slack) offCanvas.push({ page: pageNo, text: it.texts[0].slice(0, 30) });
  } else {
    // 表格：按每行最多几行字估实际行高，估出来的表格底边越出页面就报
    const trs = kids(it.tbl, 'tr');
    let h = 0;
    trs.forEach((tr, ri) => {
      let rowNeed = num(tr.attrs.h);
      kids(tr, 'tc').forEach((tc, ci) => {
        const c = it.colInfo[ci]; if (!c) return;
        const t = (it.rows[ri] || [])[ci] || '';
        rowNeed = Math.max(rowNeed, (linesNeeded(t || 'X', c.avail, c.size, c.bold, c.spc) * c.size * 1.2 + 7.2) * EMU_PT);
      });
      h += rowNeed;
    });
    if (it.box.y + h > deck.h + slack) offCanvas.push({ page: pageNo, text: `表格：${(it.rows[0] || []).join('、').slice(0, 30)}` });
  }
}

// ---------------------------------------------------------------- 输出文件名
const pad2 = n => String(n).padStart(2, '0');
function outputName(source, now = new Date()) {
  const base = path.basename(source, path.extname(source)).replace(/-已填写-\d{4}-\d{4}(-\d+)?$/, '');
  return `${base}-已填写-${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}.pptx`;
}
// 优先写在原稿旁边；原目录不可写时写到备用目录（调用方告诉用户）。reuse：同一任务再交一版时覆盖自己上一版。
function pickOutput(source, fallbackDir, { reuse = '', now = new Date() } = {}) {
  const name = outputName(source, now);
  const dirs = [path.dirname(source), fallbackDir].filter(Boolean);
  for (const dir of dirs) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, `.hub-fill-${process.pid}-${Date.now()}.tmp`);
      fs.writeFileSync(probe, '');
      fs.unlinkSync(probe);
    } catch { continue; }
    let file = path.join(dir, name);
    if (reuse && path.dirname(reuse).toLowerCase() === dir.toLowerCase() && fs.existsSync(reuse) && canReplace(reuse)) return { path: reuse, fallback: dir !== dirs[0] };
    for (let seq = 2; fs.existsSync(file); seq++) file = path.join(dir, name.replace(/\.pptx$/i, `-${seq}.pptx`));
    return { path: file, fallback: dir !== dirs[0] };
  }
  throw new Error('原稿所在文件夹和 PPT 工作目录都写不进去，请检查磁盘空间或文件夹权限');
}
function canReplace(file) { try { const fd = fs.openSync(file, 'r+'); fs.closeSync(fd); return true; } catch { return false; } }

// 报告转成给人看的几句话（结果卡片与助理回复共用；不出现字段名）
function reportLines(r, { fallbackDir = false } = {}) {
  if (!r) return [];
  const lines = [];
  lines.push(r.otherPages ? (r.otherPagesSame === r.otherPages ? `其余 ${r.otherPages} 页与原稿逐字节一致` : `其余 ${r.otherPages} 页里有 ${r.otherPages - r.otherPagesSame} 页和原稿不一致（第 ${r.changedOthers.join('、')} 页），请打开核对`) : '这份稿子只有被填的这几页');
  if (r.continued) lines.push(`表格放不下，接着复制了 ${r.continued} 页续页（标题末尾加了「（续）」）`);
  if (r.leftExample.length) lines.push(`还有 ${r.leftExample.length} 处模板示例原文没换：${r.leftExample.slice(0, 4).map(x => `第 ${x.page} 页「${x.text}」`).join('、')}`);
  if (r.untouched.length) lines.push(`有 ${r.untouched.length} 个位置保留了模板原文（若是栏目名可忽略）：${r.untouched.slice(0, 3).map(x => `第 ${x.page} 页「${x.text}」`).join('、')}`);
  if (r.pictures.length) lines.push(`被填的页上还有模板原图：${r.pictures.map(p => `第 ${p.page} 页 ${p.count} 张`).join('、')}，需要的话换成自己的图`);
  if (r.notPlaced.length) lines.push(`这些材料没放下：${r.notPlaced.slice(0, 5).map(x => `「${x.slice(0, 30)}」`).join('、')}${r.notPlaced.length > 5 ? ` 等 ${r.notPlaced.length} 条` : ''}`);
  if (r.tooLong.length) lines.push(`有 ${r.tooLong.length} 处文字仍比模板原文长，可能会多占一行`);
  if (r.overflow.length) lines.push(`有 ${r.overflow.length} 个文本框的文字可能超出框：${r.overflow.slice(0, 3).map(x => `第 ${x.page} 页「${x.text}」`).join('、')}`);
  if (r.offCanvas.length) lines.push(`有 ${r.offCanvas.length} 处内容可能越出页面：${r.offCanvas.slice(0, 3).map(x => `第 ${x.page} 页「${x.text}」`).join('、')}`);
  if (fallbackDir) lines.push('原稿所在文件夹写不进去，新文件放在了 PPT 工作目录');
  if (r.sourceUnchanged === false) lines.push('注意：原稿在填写期间被改动过（不是 Hub 改的），请核对');
  return lines;
}

module.exports = {
  describe, checkSize, normalizePlan, mergePlan, checkPlan, reminderText, writeFilled, outputName, pickOutput, reportLines, normalizePages,
  textWidthPt, linesNeeded, units, serialize, writeZipRaw, MAX_PAGES, FONT,
};
