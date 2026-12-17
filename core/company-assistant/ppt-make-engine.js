'use strict';
// 汇报页引擎：页面说明(JSON) -> 可编辑 pptx。纯 Node，无外部依赖。
// 画布按 1280x720 px 计（1 px = 9525 EMU），字体全部微软雅黑，字号走阶梯。
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const VERSION = '1.0.0';
const EMU = 9525, W = 1280, H = 720;
const FONT = '微软雅黑';
const LADDER = [44, 40, 36, 32, 28, 24, 20, 18, 16, 14, 12, 11, 10];
// 默认调色板只有三类语义色：强调红（结论、关键数字）、深蓝（对照、变化）、黑灰（结构）。
// blue 保留旧键名，值与 dblue 相同（{b:} 不再用纯蓝）；yellow/cream/green/orange 只为兼容显式写法保留，默认不用。
const C = { red: 'C7000B', blue: '1F4E79', dblue: '1F4E79', text: '262626', gray: '7F7F7F', line: 'BFBFBF', soft: 'F7F7F7', head: 'F2F2F2', yellow: 'FFFF00', green: '00B050', white: 'FFFFFF', lblue: 'DEEBF7', mblue: 'BDD7EE', cream: 'FFF2CC', orange: 'ED7D31', dgray: '595959' };

// ---------- 文字 ----------
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function chW(ch) {
  const c = ch.codePointAt(0);
  if (c > 0x2E7F) return 1;
  if (ch === ' ') return 0.3;
  if (/[0-9]/.test(ch)) return 0.58;
  if (/[A-Z]/.test(ch)) return 0.7;
  if (/[a-z]/.test(ch)) return 0.55;
  if (/[.,:;'!|]/.test(ch)) return 0.3;
  if (c > 0x2000) return 1;
  return 0.6;
}
const pt2px = pt => pt * 4 / 3;
const textW = (s, pt, bold) => { let w = 0; for (const ch of String(s)) w += chW(ch); return w * pt2px(pt) * (bold ? 1.04 : 1); };

// ---------- 颜色主题工具（可选：不传 spec.theme 时与默认红蓝汇报页完全一致） ----------
function normHex(v) {
  if (typeof v !== 'string') return '';
  const m = v.trim().replace(/^#/, '');
  return /^[0-9A-Fa-f]{6}$/.test(m) ? m.toUpperCase() : '';
}
const NAMED_COLORS = {
  red: C.red, blue: C.dblue, dblue: C.dblue, green: C.green, gray: C.gray, grey: C.gray,
  orange: C.orange, yellow: C.yellow, white: C.white, black: '000000', dark: C.text,
  text: C.text, soft: C.soft, line: C.line, cream: C.cream, lblue: C.lblue, mblue: C.mblue,
  purple: '7030A0', teal: '1B8A94', gold: 'BF9000',
};
function safeHex(v, fallback = C.text) {
  const h = normHex(v);
  if (h) return h;
  if (typeof v === 'string') {
    const named = NAMED_COLORS[v.trim().toLowerCase()];
    if (named) return named;
  }
  return normHex(fallback) || C.text;
}
function safeToken(v) {
  return typeof v === 'string' && /^[A-Za-z0-9_]+$/.test(v) ? v : '';
}
function isDarkHex(hex) {
  if (!hex || hex.length !== 6) return false;
  const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16);
  return (r * 299 + g * 587 + b * 114) / 1000 < 128;
}
// ---------- 审美体检用的颜色判断 ----------
function hexRgb(hex) { return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)]; }
const hexLum = hex => { const [r, g, b] = hexRgb(hex); return (r * 299 + g * 587 + b * 114) / 1000; };
// 颜色归类：neutral（黑白灰）、red（强调红及其浅色）、blue（深蓝及其浅色）、other（调色板以外）
function colorFamily(hex) {
  const [r, g, b] = hexRgb(hex), mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  if (mx - mn < 32) return 'neutral';
  const d = mx - mn;
  let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  if (h <= 15 || h >= 335) return 'red';
  if (h >= 195 && h <= 230) return 'blue';
  return 'other';
}
const COLOR_NAME = h => { const [r, g, b] = hexRgb(h); if (r > 200 && g > 200 && b < 120) return '黄'; if (g > r && g > b) return b > g * 0.75 ? '青' : '绿'; if (r > 180 && g > 100 && b < 90) return r - g > 90 ? '橙' : '金'; if (b > r && b > g) return '蓝紫'; return '杂色'; };
// 浅色底：非白、亮度高的纯色或渐变（渐变取不透明色标的平均亮度）
function fillIsLight(f) {
  if (!f || f === 'none') return false;
  if (typeof f === 'string') { const h = normHex(f) || normHex(NAMED_COLORS[f.toLowerCase()] || ''); return !!h && h !== 'FFFFFF' && hexLum(h) > 200; }
  if (f.color) { const h = normHex(f.color); return !!h && h !== 'FFFFFF' && hexLum(h) > 200 && num(f.alpha, 100) > 30; }
  if (Array.isArray(f.stops)) {
    const st = f.stops.filter(s => s[2] == null || num(s[2], 100) > 30).map(s => normHex(s[1])).filter(Boolean);
    if (!st.length || st.every(h => h === 'FFFFFF')) return false;
    return st.reduce((a, h) => a + hexLum(h), 0) / st.length > 190;
  }
  return false;
}
function resolveTheme(spec) {
  const t = spec && typeof spec.theme === 'object' && spec.theme ? spec.theme : null;
  if (!t) return { custom: false, bg: C.white, dark: false, red: C.red, dblue: C.dblue, text: C.text, gray: C.gray, line: C.line, soft: C.soft, head: C.head };
  const bg = normHex(t.bg || t.background) || C.white;
  const dark = isDarkHex(bg);
  const accent = normHex(t.accent || t.primary) || C.red;
  const secondary = normHex(t.secondary) || C.dblue;
  const text = normHex(t.text) || (dark ? 'F2F4F8' : C.text);
  const gray = normHex(t.muted || t.gray) || (dark ? 'B8C4D4' : C.gray);
  const line = normHex(t.line) || (dark ? '3A506B' : C.line);
  const soft = normHex(t.soft || t.surface) || (dark ? '1B3249' : C.soft);
  const head = normHex(t.head) || (dark ? '233D58' : C.head);
  return { custom: true, bg, dark, red: accent, dblue: secondary, text, gray, line, soft, head };
}

// 行内标记：**粗**  {r:红} {b:深蓝} {g:绿} {y:兼容旧写法，按红字加粗、不画底色} {k:灰}
function parseRuns(s, base, pal) {
  const P = pal || C;
  const out = []; s = String(s == null ? '' : s);
  const re = /\*\*(.+?)\*\*|\{([rbgyk]):((?:[^{}]|\{[^{}]*\})*?)\}/g; let i = 0, m;
  const push = (t, o) => { if (t) out.push(Object.assign({ t }, base, o)); };
  while ((m = re.exec(s))) {
    push(s.slice(i, m.index));
    if (m[1] != null) push(m[1], { b: true });
    else {
      const k = m[2], t = m[3].replace(/\*\*/g, '');
      if (k === 'r') push(t, { color: P.red, b: true });
      else if (k === 'b') push(t, { color: P.dblue, b: true });
      else if (k === 'g') push(t, { color: C.green, b: true });
      else if (k === 'y') push(t, { color: P.red, b: true });
      else push(t, { color: P.gray });
    }
    i = m.index + m[0].length;
  }
  push(s.slice(i));
  return out.length ? out : [Object.assign({ t: '' }, base)];
}
const plain = s => String(s == null ? '' : s).replace(/\*\*/g, '').replace(/\{[rbgyk]:((?:[^{}])*)\}/g, '$1');

function linesOf(str, pt, widthPx, bold) {
  const max = Math.max(widthPx, pt2px(pt)); let n = 0;
  for (const seg of plain(str).split('\n')) {
    let w = 0, ln = 1;
    for (const ch of seg) { const cw = chW(ch) * pt2px(pt) * (bold ? 1.04 : 1); if (w + cw > max + 0.5) { ln++; w = cw; } else w += cw; }
    n += ln;
  }
  return n;
}
const LH = 1.22;
// paras: [{t, lvl}]；返回能放进 (w,h) 的最大阶梯字号
function fitSize(paras, w, h, want, opt) {
  opt = opt || {}; const min = opt.min || 10;
  for (const sz of LADDER) {
    if (sz > want) continue;
    if (sz < min) break;
    if (parasH(paras, w, sz, opt) <= h + 1) return sz;
  }
  return min;
}
function parasH(paras, w, sz, opt) {
  opt = opt || {}; let hh = 0;
  paras.forEach((p, i) => {
    const s = p.lvl ? Math.max(10, sz - 2) : sz;
    const ind = (opt.bullet === 'none' && !p.lvl ? 0 : pt2px(s) * 1.25) + (p.lvl ? pt2px(s) * 1.1 : 0);
    hh += linesOf(p.t, s, w - ind, p.b) * pt2px(s) * LH + (i ? pt2px(opt.gapPt == null ? 3 : opt.gapPt) : 0);
  });
  return hh;
}

// ---------- 形状 XML ----------
const num = (v, fb = 0) => { const x = Number(v); return Number.isFinite(x) ? x : fb; };
const e = px => Math.round(num(px, 0) * EMU);
const ep = px => Math.max(0, e(px));
function fillXml(f) {
  if (!f || f === 'none') return '<a:noFill/>';
  if (typeof f === 'string') return `<a:solidFill><a:srgbClr val="${safeHex(f, C.soft)}"/></a:solidFill>`;
  if (f.alpha != null && f.color) {
    const alpha = Math.max(0, Math.min(100, num(f.alpha, 100)));
    return `<a:solidFill><a:srgbClr val="${safeHex(f.color, C.soft)}"><a:alpha val="${Math.round(alpha * 1000)}"/></a:srgbClr></a:solidFill>`;
  }
  if (!Array.isArray(f.stops) || !f.stops.length) return '<a:noFill/>';
  const gs = f.stops.map(s => `<a:gs pos="${Math.max(0, Math.min(100000, Math.round(num(s[0], 0) * 1000)))}"><a:srgbClr val="${safeHex(s[1], C.soft)}">${s[2] != null ? `<a:alpha val="${Math.max(0, Math.min(100000, Math.round(num(s[2], 100) * 1000)))}"/>` : ''}</a:srgbClr></a:gs>`).join('');
  return `<a:gradFill rotWithShape="1"><a:gsLst>${gs}</a:gsLst><a:lin ang="${Math.round(num(f.ang == null ? 90 : f.ang, 90) * 60000)}" scaled="0"/></a:gradFill>`;
}
function lineXml(l) {
  if (!l || l === 'none') return '<a:ln><a:noFill/></a:ln>';
  if (typeof l === 'string') l = { color: l };
  const cap = safeToken(l.cap), dash = safeToken(l.dash), head = safeToken(l.head), tail = safeToken(l.tail);
  return `<a:ln w="${Math.max(0, Math.round(num(l.w, 0.75) * 12700))}"${cap ? ` cap="${cap}"` : ''}><a:solidFill><a:srgbClr val="${safeHex(l.color, C.line)}"/></a:solidFill>${dash ? `<a:prstDash val="${dash}"/>` : ''}${l.join === 'round' ? '<a:round/>' : ''}${head ? `<a:headEnd type="${head}"/>` : ''}${tail ? `<a:tailEnd type="${tail}" w="med" len="med"/>` : ''}</a:ln>`;
}
const SHADOW = '<a:effectLst><a:outerShdw blurRad="101600" dist="25400" dir="5400000" algn="t" rotWithShape="0"><a:srgbClr val="000000"><a:alpha val="16000"/></a:srgbClr></a:outerShdw></a:effectLst>';
function rPr(r, sz, pal) {
  const P = pal || C;
  const s = Math.max(600, Math.round(num(r.sz || sz, 14) * 100));
  const fnt = esc(r.font || FONT);
  return `<a:rPr lang="zh-CN" altLang="en-US" sz="${s}" b="${r.b ? 1 : 0}"${r.i ? ' i="1"' : ''}${r.sup ? ' baseline="30000"' : ''} dirty="0"><a:solidFill><a:srgbClr val="${safeHex(r.color, P.text)}"/></a:solidFill>${r.hl ? `<a:highlight><a:srgbClr val="${safeHex(r.hl, C.yellow)}"/></a:highlight>` : ''}<a:latin typeface="${fnt}"/><a:ea typeface="${fnt}"/><a:cs typeface="${fnt}"/></a:rPr>`;
}
const BUL = { '■': ['Wingdings', 'n'], '●': ['Wingdings', 'l'], '✓': ['Wingdings', 'ü'], '➢': ['Wingdings', 'Ø'], '◆': ['Wingdings', 'u'], '•': ['Arial', '•'], '–': ['Arial', '–'] };
function paraXml(p, sz, pal) {
  const P = pal || C;
  const s = num(p.sz || sz, 14);
  const algn = ['l', 'ctr', 'r', 'just'].includes(p.align) ? p.align : 'l';
  let pp = `<a:pPr algn="${algn}"`;
  let inner = '';
  if (p.lnPct && Number.isFinite(Number(p.lnPct))) inner += `<a:lnSpc><a:spcPct val="${Math.round(Number(p.lnPct) * 1000)}"/></a:lnSpc>`;
  if (p.before && Number.isFinite(Number(p.before))) inner += `<a:spcBef><a:spcPts val="${Math.max(0, Math.round(Number(p.before) * 100))}"/></a:spcBef>`;
  if (p.bullet && BUL[p.bullet]) {
    const ind = ep(pt2px(s) * 1.25), ml = ind + (p.lvl ? ep(pt2px(s) * 1.1) : 0);
    pp += ` marL="${ml}" indent="-${ind}"`;
    inner += `<a:buClr><a:srgbClr val="${safeHex(p.bulletColor, P.text)}"/></a:buClr><a:buSzPct val="${p.bullet === '■' ? 70 : 85}000"/><a:buFont typeface="${BUL[p.bullet][0]}"/><a:buChar char="${esc(BUL[p.bullet][1])}"/>`;
  } else if (p.auto) {
    const ind = ep(pt2px(s) * 1.4); pp += ` marL="${ind}" indent="-${ind}"`;
    inner += `<a:buFont typeface="+mj-lt"/><a:buAutoNum type="${safeToken(p.auto) || 'arabicPeriod'}"/>`;
  } else inner += '<a:buNone/>';
  pp += `>${inner}</a:pPr>`;
  const runs = (p.runs || []).map(r => {
    const parts = String(r.t).split('\n');
    return parts.map((t, i) => (i ? '<a:br/>' : '') + (t === '' && parts.length > 1 ? '' : `<a:r>${rPr(r, s, P)}<a:t>${esc(t)}</a:t></a:r>`)).join('');
  }).join('');
  return `<a:p>${pp}${runs}</a:p>`;
}
// o: {x,y,w,h, geom, adj, path, fill, line, shadow, rot, flipH, flipV, paras, sz, anchor, ins, wrap, name}
function sp(ctx, o) {
  const id = ctx.id++;
  let g;
  if (o.path) g = `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst><a:path w="${o.path.w}" h="${o.path.h}"${o.path.nofill ? ' fill="none"' : ''}>${o.path.d}</a:path></a:pathLst></a:custGeom>`;
  else g = `<a:prstGeom prst="${o.geom || 'rect'}"><a:avLst>${(o.adj || []).map((v, i) => `<a:gd name="adj${o.adj.length > 1 ? i + 1 : ''}" fmla="val ${Math.round(num(v, 0))}"/>`).join('')}</a:avLst></a:prstGeom>`;
  const xf = `<a:xfrm${o.rot ? ` rot="${Math.round(num(o.rot, 0) * 60000)}"` : ''}${o.flipH ? ' flipH="1"' : ''}${o.flipV ? ' flipV="1"' : ''}><a:off x="${e(o.x)}" y="${e(o.y)}"/><a:ext cx="${ep(o.w)}" cy="${ep(o.h)}"/></a:xfrm>`;
  let tx = '';
  if (o.paras) {
    const ins = o.ins || [0, 0, 0, 0];
    // ECMA-376 CT_TextBody 要求至少含 1 个 <a:p> 子节点，空列表时补空段落避免 PowerPoint 报文件修复
    const ps = o.paras.length ? o.paras : [{ runs: [{ t: '' }], align: 'l' }];
    tx = `<p:txBody><a:bodyPr wrap="${o.wrap || 'square'}" lIns="${ep(ins[0])}" tIns="${ep(ins[1])}" rIns="${ep(ins[2])}" bIns="${ep(ins[3])}" anchor="${o.anchor || 't'}"${o.vert ? ` vert="${o.vert}"` : ''}><a:noAutofit/></a:bodyPr><a:lstStyle/>${ps.map(p => paraXml(p, o.sz || 14, ctx.pal)).join('')}</p:txBody>`;
  }
  if (ctx.audit && !o.noAudit) {
    const r = { x: num(o.x, 0), y: num(o.y, 0), w: num(o.w, 0), h: num(o.h, 0) };
    const words = o.paras ? o.paras.map(p => (p.runs || []).map(x => x.t).join('')).join('').trim() : '';
    const light = fillIsLight(o.fill);
    if (words) ctx.audit.texts.push(Object.assign({ words, light }, r, o.auditPass ? { pass: o.auditPass } : {}));
    // 放行名单里的样式（如团队素材款屋顶栏头）没有文字时也不登记成浅色底区域；别的浅色底照常登记
    else if (light && r.w * r.h > 400 && !(o.auditPass && AUDIT_PASS.has(o.auditPass))) ctx.audit.fills.push(r);
  }
  ctx.out.push(`<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${esc(o.name || 'shape')} ${id}"/><p:cNvSpPr${o.paras && !o.fill && !o.line ? ' txBox="1"' : ''}/><p:nvPr/></p:nvSpPr><p:spPr>${xf}${g}${fillXml(o.fill)}${lineXml(o.line)}${o.shadow ? SHADOW : ''}</p:spPr>${tx}</p:sp>`);
  return id;
}
// 简易文本框
function txt(ctx, x, y, w, h, str, o) {
  o = o || {};
  const base = { color: o.color, b: o.b, font: o.font, i: o.i };
  const strs = Array.isArray(str) ? str : [str];
  const paras = strs.map(s => ({ runs: parseRuns(s, base, ctx.pal), align: o.align || 'l', lnPct: o.lnPct }));
  let sz = o.sz || 14;
  if (o.fit !== false) sz = fitSize(strs.map(s => ({ t: s, b: o.b })), w - (o.ins ? o.ins[0] + o.ins[2] : 0), h, sz, { bullet: 'none', min: o.min });
  return sp(ctx, Object.assign({ x, y, w, h, paras, sz, anchor: o.anchor || 'ctr', name: o.name || '文字' }, o.box || {}, { ins: o.ins }));
}
function lineSeg(ctx, x1, y1, x2, y2, l) {
  const x = Math.min(x1, x2), y = Math.min(y1, y2), w = Math.abs(x2 - x1), h = Math.abs(y2 - y1);
  const id = ctx.id++;
  ctx.out.push(`<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${id}" name="线 ${id}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm${x2 < x1 ? ' flipH="1"' : ''}${y2 < y1 ? ' flipV="1"' : ''}><a:off x="${e(x)}" y="${e(y)}"/><a:ext cx="${e(w)}" cy="${e(h)}"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom>${lineXml(l)}</p:spPr></p:cxnSp>`);
}
// 屋顶栏头的「团队素材款」：取自团队素材库第一期 v1.2.0 的「灰渐变屋顶栏头·红字」——梯形，线性渐变上 D0D0D0、下 FFFFFF
// （角度 5400000，即 90°），无描边，无阴影。它是样式，不是插入的素材：不读素材包，也不登记素材名。
// 自定义主题页的屋顶栏头原来就用同一组渐变（GRAD.roof 直接引用这里的填充）。
const TEAM_ROOF = Object.freeze({ fill: Object.freeze({ stops: Object.freeze([Object.freeze([0, 'D0D0D0']), Object.freeze([100, 'FFFFFF'])]), ang: 90 }), line: 'none' });
// 两端渐隐栏头的「团队素材款」：取自团队素材库第二期 v1.0.0 的「灰色梯形标题带」「蓝色梯形标题带」「红色梯形标题带」——
// 梯形（常规单行栏头调节值 60000，斜边收进量按 bandAdj 只看栏宽和栏头高收敛），纵向线性渐变（90°），无描边，带轻外阴影（用引擎现成的阴影）。
// 灰款配深灰字，蓝、红款白字；行内强调一律压成底色字（和原生渐隐一样）。
const TEAM_BAND = Object.freeze({
  geom: 'trapezoid', adj: 60000,
  'fade-gray': Object.freeze({ fill: Object.freeze({ stops: Object.freeze([Object.freeze([0, 'E3E3E3']), Object.freeze([100, 'A6A6A6'])]), ang: 90 }), text: '262626', pass: 'teamBandGray' }),
  'fade-blue': Object.freeze({ fill: Object.freeze({ stops: Object.freeze([Object.freeze([0, '3A6EA5']), Object.freeze([100, '163A5C'])]), ang: 90 }), text: 'FFFFFF' }),
  'fade-red': Object.freeze({ fill: Object.freeze({ stops: Object.freeze([Object.freeze([0, 'E0323C']), Object.freeze([100, '8E0008'])]), ang: 90 }), text: 'FFFFFF' }),
});
// 梯形标题带的调节值：只看栏宽和栏头高，不读栏名、不读字号。预设梯形每侧收进 = 调节值 / 100000 × min(宽, 高)，
// 每侧收进取三项里最小的：① 0.6 × min(宽, 高)（预设梯形 60000 的原样）；② 0.6 × 28 = 16.8 像素（单行默认栏头高 28 时的量，
// 栏头变高不放大）；③ 栏宽的 12%。于是顶边至少是栏宽的 76%、底边是整栏宽，全是实色。原生两端渐隐只有两个端点全透明，
// 12% 和 88% 处已是不透明的浅色，中间连续过渡到 35%–65% 的实色；梯形顶边不窄于原生 12%–88% 这一段。
// ① 最小时直接取 60000（常规栏头与原先逐字节相同），其余向下取整；宽或高不是有限正数时取 0。
const BAND_CAP = 28 * 0.6;
function bandAdj(w, hh) {
  if (!(Number.isFinite(w) && w > 0 && Number.isFinite(hh) && hh > 0)) return 0;
  const ss = Math.min(w, hh), full = ss * 0.6, inset = Math.min(full, BAND_CAP, w * 0.12);
  return inset >= full ? TEAM_BAND.adj : Math.floor(inset / ss * 100000);
}
// 体检放行名单：按原因跳过「文字下垫浅色底」的样式（以后加样式要在这里写明原因才放行）
const AUDIT_PASS = new Map([
  ['teamRoof', '团队素材款屋顶栏头是浅灰渐变底配红色粗体字，取自公司评审胶片的标准页签样式，不按「文字下垫浅色底」报'],
  ['teamBandGray', '团队素材款灰色梯形标题带是浅灰渐变底配深灰粗体字，取自公司评审胶片的标准页签样式，不按「文字下垫浅色底」报'],
]);
const GRAD = {
  blue: { stops: [[0, '9DC3E6'], [100, '2E75B6']], ang: 90 }, gray: { stops: [[0, 'E7E6E6'], [100, 'AFABAB']], ang: 90 },
  red: { stops: [[0, 'E3666C'], [100, 'C7000B']], ang: 90 }, orange: { stops: [[0, 'F8CBAD'], [100, 'ED7D31']], ang: 90 },
  roof: TEAM_ROOF.fill, panel: { stops: [[0, 'F2F2F2'], [100, 'FFFFFF']], ang: 90 }, // 仅显式 frame:soft 时用
  fadeRed: { stops: [[0, 'FFFFFF', 0], [12, 'F4B6B6'], [35, 'C7000B'], [65, 'C7000B'], [88, 'F4B6B6'], [100, 'FFFFFF', 0]], ang: 0 },
  fadeBlue: { stops: [[0, 'FFFFFF', 0], [12, 'BDD7EE'], [35, '1F4E79'], [65, '1F4E79'], [88, 'BDD7EE'], [100, 'FFFFFF', 0]], ang: 0 },
  fadeGray: { stops: [[0, 'FFFFFF', 0], [12, 'D9D9D9'], [35, '595959'], [65, '595959'], [88, 'D9D9D9'], [100, 'FFFFFF', 0]], ang: 0 },
  band: { stops: [[0, 'DEEBF7', 0], [30, 'BDD7EE', 70], [50, '9DC3E6', 85], [70, 'BDD7EE', 70], [100, 'DEEBF7', 0]], ang: 0 },
  bandGray: { stops: [[0, 'F2F2F2', 0], [30, 'D9D9D9', 70], [50, 'BFBFBF', 85], [70, 'D9D9D9', 70], [100, 'F2F2F2', 0]], ang: 0 },
    pillB: { stops: [[0, '2E75B6'], [100, '1F4E79']], ang: 90 }, // 旧写法 pill-gold / pill-teal 收进调色板：金色改深灰、青色改深蓝
  pillG: { stops: [[0, '7F7F7F'], [100, '595959']], ang: 90 }, pillT: { stops: [[0, '2E75B6'], [100, '1F4E79']], ang: 90 }, pillR: { stops: [[0, 'D9363E'], [100, 'C7000B']], ang: 90 },
  arrow: { stops: [[0, 'D9D9D9'], [100, 'F2F2F2', 30]], ang: 90 },
};

// ---------- 版面 ----------
const FIXED = { bar: 34, band: 30, chevrons: 38, arrow: 26, heading: 28, metric: 26, tabs: 26, rule: 6, note: 20, gap: 8 };
// AI 常把 text 组件的字号字段 sz 误写成 size（例如 {"type":"text","size":13,"w":4,"items":[...]}）：
// 若按固定高度 13px 布局会把整块多行要点压扁到 13px 导致反复报「文字放不下」。
function parseSizeNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(v)) return Number(v);
  return NaN;
}
function isTextFontAlias(n) {
  if (!n || n.type !== 'text') return false;
  const szNum = parseSizeNum(n.size);
  if (!Number.isFinite(szNum) || szNum < 8 || szNum > 32) return false;
  if (n.w != null) return true;
  if (n.sz == null && szNum <= 32) return true;
  return false;
}
function mainSize(n, horiz) {
  if (n.size != null && !isTextFontAlias(n)) {
    const szNum = parseSizeNum(n.size);
    if (Number.isFinite(szNum) && szNum >= 0) return szNum;
  }
  if (!horiz && FIXED[n.type] != null && n.w == null) return FIXED[n.type];
  if (horiz && n.type === 'arrow' && n.w == null) return 34;
  return null;
}
function layout(ctx, n, b) {
  if (!n) return;
  if (n.row || n.col) {
    // 交付模式：先无副作用地标出要隐藏的空图位，再按原顺序遍历（保证 imageSlots 顺序与版面一致）
    const all = (n.row || n.col).filter(Boolean), hidden = all.map(k => !!(ctx.delivery && slotEmpty(ctx, k)));
    const horiz = !!n.row, kids = all.filter((k, i) => !hidden[i]), gap = num(n.gap == null ? (horiz ? 14 : 10) : n.gap, horiz ? 14 : 10);
    const pad = num(n.pad, 0); b = { x: b.x + pad, y: b.y + pad, w: Math.max(0, b.w - 2 * pad), h: Math.max(0, b.h - 2 * pad) };
    const total = (horiz ? b.w : b.h) - gap * Math.max(0, kids.length - 1);
    let fixed = 0, wsum = 0;
    // 交付模式下竖排时，子块里去掉的空图位按比例让出高度给兄弟块，避免整排留白
    const wOf = k => Math.max(0.01, num(k.w, 1)) * (ctx.delivery && !horiz ? Math.max(0.4, 1 - emptyShare(ctx, k)) : 1);
    kids.forEach(k => { const s = mainSize(k, horiz); if (s != null) fixed += s; else wsum += wOf(k); });
    let pos = horiz ? b.x : b.y;
    all.forEach((k, i) => {
      if (hidden[i]) { hideSlots(ctx, k); return; }
      const s = mainSize(k, horiz); const len = s != null ? s : Math.max(0, (total - fixed) * wOf(k) / (wsum || 1));
      layout(ctx, k, horiz ? { x: pos, y: b.y, w: len, h: b.h } : { x: b.x, y: pos, w: b.w, h: len });
      pos += len + gap;
    });
    return;
  }
  const fn = COMP[n.type];
  if (!fn) { ctx.warn.push(`未知组件 type=${n.type}`); return; }
  fn(ctx, n, b);
}

const COMP = {};

// 交付模式：没贴图的图位（含只装着空图位的行列）不画，空间让给同一模块里的其余内容；图位仍记进 imageSlots 供预览填图
function slotLabel(n) { return n.placeholder || n.desc || '贴图'; }
function slotEmpty(ctx, k) {
  if (!k || typeof k !== 'object') return false;
  if (k.type === 'image') return !(k.path && resolveAllowedImage(k.path, ctx));
  const kids = k.row || k.col;
  if (Array.isArray(kids)) { const ks = kids.filter(Boolean); return ks.length > 0 && ks.every(x => slotEmpty(ctx, x)); }
  // 只装空图位的面板（栏名只是图的标签）、没有任何文字的纯图卡片：交付时整块去掉，不留空壳框
  if (k.type === 'panel') return !!k.body && slotEmpty(ctx, k.body);
  if (k.type === 'card') return !k.items && !k.body && !k.title && !k.metric && !!k.image && slotEmpty(ctx, cardImage(k));
  return false;
}
function cardImage(k) { return Object.assign({ type: 'image', w: k.imageW || 0.8 }, k.image); }
// 横排里的纯装饰项（箭头、间隔、分隔线）不参与「各列最小空图比例」的计算
const DECOR = { arrow: 1, gap: 1, band: 1, rule: 1 };
// 估算一个块在竖直方向上有多大比例是空图位（交付时会被去掉）：竖排按权重加权，横排取各列最小值
function emptyShare(ctx, k) {
  if (!k || typeof k !== 'object') return 0;
  if (k.type === 'image') return slotEmpty(ctx, k) ? 1 : 0;
  if (k.col || k.row) {
    const ks = (k.col || k.row).filter(Boolean);
    if (!ks.length) return 0;
    if (k.row) { const real = ks.filter(x => !DECOR[x.type]); return real.length ? Math.min(...real.map(x => emptyShare(ctx, x))) : 0; }
    const ws = ks.map(x => (mainSize(x, false) != null ? 0 : Math.max(0.01, num(x.w, 1))));
    const tot = ws.reduce((a, b) => a + b, 0) || 1;
    return ks.reduce((a, x, i) => a + ws[i] * emptyShare(ctx, x), 0) / tot;
  }
  if (k.type === 'panel') return 0.85 * emptyShare(ctx, k.body);
  if (k.type === 'card' && k.image && k.stack === 'col' && slotEmpty(ctx, cardImage(k))) {
    const iw = Math.max(0.01, num(cardImage(k).w, 0.8)), tw = Math.max(0.01, num(k.textW, 1));
    return 0.8 * iw / (iw + tw);
  }
  return 0;
}
function hideSlots(ctx, k) {
  if (k.type === 'image') {
    if (k.path) ctx.warn.push('图片路径不在允许的附件目录内，交付文件里先不放这张图，请在 PowerPoint 中手动插入或通过附件上传');
    ctx.slots.push(slotLabel(k)); ctx.hiddenSlots.push(slotLabel(k));
  } else if (k.type === 'panel') { if (k.body) hideSlots(ctx, k.body); }
  else if (k.type === 'card') { if (k.image) hideSlots(ctx, cardImage(k)); }
  else (k.row || k.col || []).filter(Boolean).forEach(x => hideSlots(ctx, x));
  return true;
}

// 面板：栏头 + 边框 + 内容
COMP.panel = (ctx, n, b) => {
  const head = n.head ? (typeof n.head === 'string' ? { text: n.head } : n.head) : null;
  const hs = head ? (head.style || 'line') : null; const frame = n.frame || 'line';
  // 显式要浅色底（soft / fill）照画；体检会按「文字下有浅色底」提醒
  let top = b.y, bodyTop = b.y;
  const hh = head ? (head.h || 28) : 0;
  if (hs === 'line') { top = b.y + hh / 2; bodyTop = b.y + hh + 2; }
  else if (hs === 'roof') { top = b.y + hh; bodyTop = top + 6; }
  else if (hs) { top = b.y; bodyTop = b.y + hh + 6; }
  const P = ctx.pal || C;
  const fb = { x: b.x, y: top, w: b.w, h: b.y + b.h - top };
  if (frame === 'line') sp(ctx, Object.assign({ name: '面板框', fill: n.fill || 'none', line: { color: n.lineColor || P.line, w: 1 } }, fb));
  else if (frame === 'round') sp(ctx, Object.assign({ name: '圆角面板', fill: n.fill || (P.dark ? P.soft : C.white), line: { color: n.lineColor || (n.accent ? P.red : 'DDE2E8'), w: n.accent ? 1.5 : 1 }, geom: 'roundRect', adj: [2400] }, fb));
  else if (frame === 'dash') sp(ctx, Object.assign({ name: '虚线框', fill: n.fill || 'none', line: { color: n.lineColor || P.red, w: 1.25, dash: 'dash' }, geom: 'roundRect', adj: [4000] }, fb));
  else if (frame === 'soft') sp(ctx, Object.assign({ name: '面板底', fill: n.fill || (P.dark ? P.soft : GRAD.panel), line: 'none' }, fb));
  else if (frame === 'shadow') sp(ctx, Object.assign({ name: '面板底', fill: n.fill || (P.dark ? P.soft : C.white), line: { color: P.dark ? P.line : 'E7E6E6', w: 0.5 }, shadow: true }, fb));
  else if (frame === 'fill') sp(ctx, Object.assign({ name: '面板底', fill: n.fill || P.soft, line: 'none', geom: n.round ? 'roundRect' : 'rect', adj: n.round ? [2400] : [] }, fb));
  // 面板自己写了底色（fill 有值且不是 none）：这层和里面各层的两端渐隐栏头都不换团队素材款（只记账，不影响输出）
  const ownFill = Boolean(n.fill) && n.fill !== 'none';
  if (ownFill) ctx.fillDepth = (ctx.fillDepth || 0) + 1;
  try {
    if (head) drawHead(ctx, head, hs, b, hh, frame === 'round');
    const pad = n.pad == null ? (frame === 'round' ? 14 : 10) : n.pad;
    const inner = { x: b.x + pad, y: bodyTop + (hs === 'line' ? 2 : hs === 'bar' ? 4 : pad * 0.4), w: b.w - 2 * pad, h: b.y + b.h - bodyTop - pad * (hs === 'line' ? 0.8 : 1.2) };
    if (n.body) layout(ctx, n.body, inner);
  } finally {
    if (ownFill) ctx.fillDepth--;
  }
};
function drawHead(ctx, head, hs, b, hh, insideRound = false) {
  const P = ctx.pal || C;
  const t = head.text, sz = head.sz || 16, tw = textW(plain(t), sz, true) + (head.num != null ? 30 : 0);
  ctx.motifs.add(hs);
  if (hs === 'line') {
    const w = Math.min(b.w - 20, tw + 24), x = head.align === 'left' ? b.x + 16 : b.x + (b.w - w) / 2;
    sp(ctx, { name: '栏名', x, y: b.y, w, h: hh, fill: P.bg || C.white, line: 'none', paras: [{ runs: headRuns(head, P.red, P), align: 'ctr' }], sz, anchor: 'ctr', wrap: 'none' });
  } else if (hs === 'bar') {
    const padX = insideRound ? 14 : 2;
    const topY = insideRound ? b.y + 10 : b.y + 3;
    const barH = Math.max(14, hh - 8);
    sp(ctx, { name: '栏头竖条', x: b.x + padX, y: topY + (hh - barH) / 2 - 2, w: 4, h: barH, fill: normHex(head.barColor) || P.red, line: 'none' });
    sp(ctx, { name: '栏名', x: b.x + padX + 10, y: topY - 2, w: b.w - padX * 2 - 10, h: hh, paras: [{ runs: headRuns(head, head.color === 'accent' ? P.red : P.text, P), align: 'l' }], sz, anchor: 'ctr' });
  } else if (hs === 'roof') {
    const w = Math.min(b.w, Math.max(tw + 90, b.w * 0.62)), x = b.x + (b.w - w) / 2;
    // 团队素材款：调用方打开、栏头不带编号、这页是默认配色时，只换填充和描边；几何、宽度、位置、文字、字号都用原生的
    const team = ctx.teamRoof && head.num == null && !P.custom && !P.dark;
    sp(ctx, { name: '屋顶栏头', x, y: b.y, w, h: hh, geom: 'trapezoid', adj: [Math.round(hh / w * 100000 * 0.9)], fill: team ? TEAM_ROOF.fill : P.dark ? P.head : (P.custom ? GRAD.roof : 'none'), line: team ? TEAM_ROOF.line : P.dark || P.custom ? 'none' : { color: P.line, w: 1 }, ...(team ? { auditPass: 'teamRoof' } : {}), paras: [{ runs: headRuns(head, head.color === 'black' ? P.text : P.red, P), align: 'ctr' }], sz, anchor: 'ctr', wrap: 'none' });
  } else if (hs === 'fade-red' || hs === 'fade-blue' || hs === 'fade-gray') {
    const g = P.custom && hs === 'fade-red' ? P.red : hs === 'fade-red' ? GRAD.fadeRed : hs === 'fade-blue' ? GRAD.fadeBlue : GRAD.fadeGray;
    // 团队素材款：调用方打开、这页是默认配色时换成梯形标题带；框的位置、宽高、文字、字号、对齐不变（带编号的也换，编号和字同色可读）
    // 所在面板或外层面板自己写了底色时不换（梯形两个上角不盖底，灰款深灰字可能落在深色底上）
    const band = ctx.teamBand && !ctx.fillDepth && !P.custom && !P.dark ? TEAM_BAND[hs] : null;
    sp(ctx, { name: '两端渐隐色条', x: b.x, y: b.y, w: b.w, h: hh, ...(band ? { geom: TEAM_BAND.geom, adj: [bandAdj(b.w, hh)], shadow: true, ...(band.pass ? { auditPass: band.pass } : {}) } : {}), fill: band ? band.fill : g, line: 'none', paras: [{ runs: headRuns(head, band ? band.text : C.white, P, Boolean(band)), align: 'ctr' }], sz, anchor: 'ctr', wrap: 'none' });
  } else if (hs === 'solid-red' || hs === 'solid-blue' || hs === 'gray') {
    const grayDark = !P.custom; // 默认调色板下灰栏头改深灰白字，不在文字下垫浅灰
    const f = hs === 'solid-red' ? P.red : hs === 'solid-blue' ? P.dblue : (P.dark ? P.head : grayDark ? C.dgray : 'D9D9D9');
    sp(ctx, { name: '栏头条', x: b.x, y: b.y, w: b.w, h: hh, fill: f, line: 'none', paras: [{ runs: headRuns(head, hs === 'gray' && !grayDark ? P.text : C.white, P), align: head.align === 'left' ? 'l' : 'ctr' }], sz, anchor: 'ctr', ins: [8, 0, 8, 0] });
  } else if (hs === 'pill' || hs === 'pill-gold' || hs === 'pill-teal' || hs === 'pill-red') {
    const w = Math.min(b.w, Math.max(tw + 50, b.w * 0.7)), x = b.x + (b.w - w) / 2;
    const g = hs === 'pill' ? (P.custom ? P.dblue : GRAD.pillB) : hs === 'pill-gold' ? GRAD.pillG : hs === 'pill-teal' ? GRAD.pillT : (P.custom ? P.red : GRAD.pillR);
    sp(ctx, { name: '胶囊栏头', x, y: b.y, w, h: hh, geom: 'roundRect', adj: [50000], fill: g, line: 'none', shadow: true, paras: [{ runs: headRuns(head, C.white, P), align: 'ctr' }], sz, anchor: 'ctr', wrap: 'none' });
  } else if (hs === 'left') {
    sp(ctx, { name: '栏名', x: b.x, y: b.y, w: b.w, h: hh - 3, paras: [{ runs: headRuns(head, P.red, P), align: 'l' }], sz, anchor: 'ctr', ins: [2, 0, 0, 0] });
    lineSeg(ctx, b.x, b.y + hh - 1, b.x + b.w, b.y + hh - 1, { color: P.red, w: 1 });
  }
}
// flat：行内强调（红、蓝）一律压成 color（团队素材款梯形标题带用；白字时原本就压平）
function headRuns(head, color, pal, flat = false) {
  const P = pal || C;
  const pre = head.num != null ? [{ t: circled(head.num) + ' ', color, b: true }] : [];
  return pre.concat(parseRuns(head.text, { color, b: true }, P).map(r => (r.hl ? r : Object.assign(r, { color: r.color === P.red || r.color === C.red || r.color === C.dblue || r.color === P.dblue ? (color === C.white || flat ? color : r.color) : color }))));
}
// 编号可能被写成字符串（"3"）或小数：只认纯数字（idxOf），1–20 才换带圈数字，其余原样写文字（"1.0"、"+3" 不会被当成 1、3）。
// 以前直接拿 n 做加法，"3" 会变成字符串拼接、写出生僻字符，"020" 和 3.5 直接抛错、整页出不来（12-14 实测）。
const circled = n => { const v = idxOf(n); return v >= 1 && v <= 20 ? String.fromCodePoint(0x2460 + v - 1) : n !== null && typeof n === 'object' ? JSON.stringify(n) : String(n); };

// 文字块：items 为字符串数组；"- " 开头是二级；bullet: ■ ● ✓ ➢ ◆ • none num（兼容 dot/disc/square/check/dash 英文别名）
const BULLET_ALIAS = { dot: '●', disc: '●', circle: '●', square: '■', check: '✓', tick: '✓', dash: '–', arrow: '➢', diamond: '◆' };
COMP.text = (ctx, n, b) => {
  const items = (n.items || (n.t != null ? [n.t] : [])).filter(s => s != null).map(s => (typeof s === 'string' ? s : String(s.t ?? '')));
  const rawBullet = n.bullet || '■';
  const lowBul = String(rawBullet).trim().toLowerCase();
  const bullet = BULLET_ALIAS[lowBul] || (lowBul === 'num' || lowBul === 'none' ? lowBul : rawBullet);
  const paras = items.map(s => { const lvl = /^- /.test(s) ? 1 : 0; return { t: lvl ? s.slice(2) : s, lvl }; });
  const opt = { bullet, gapPt: n.gapPt == null ? 4 : num(n.gapPt, 4), min: num(n.min, 10) || 10 };
  const roomy = parasH(paras, b.w, 16, opt) <= b.h * 0.6;
  const explicitSz = num(n.sz, 0) || (isTextFontAlias(n) ? parseSizeNum(n.size) : 0);
  const want = explicitSz || Math.min(roomy ? 16 : 14, ctx.bodyCap || 16);
  const sz = fitSize(paras, b.w, b.h, want, opt);
  if (!explicitSz) ctx.bodyFits.push(sz);
  if (paras.length && parasH(paras, b.w, sz, opt) > b.h + 6) ctx.warn.push(`文字放不下（已缩到 ${sz}pt）：「${plain(paras[0].t).slice(0, 14)}…」`);
  ctx.sizes.push(sz); ctx.chars += paras.reduce((a, p) => a + plain(p.t).length, 0);
  paras.forEach(p => checkEnd(ctx, p.t));
  const used = parasH(paras, b.w, sz, opt);
  const extra = n.spread === false || paras.length < 2 || used > b.h * 0.85 ? 0 : Math.min(20, (b.h - used) / paras.length * 0.7);
  const P = ctx.pal || C;
  const ps = paras.map((p, i) => {
    const s = p.lvl ? Math.max(10, sz - 2) : sz;
    const o = { runs: parseRuns(p.t, { color: n.color, b: n.b }, P), align: n.align || 'l', before: i ? opt.gapPt + extra : 0, sz: s, lvl: p.lvl };
    if (bullet === 'num' && !p.lvl) o.auto = 'arabicPeriod'; else if (bullet !== 'none' || p.lvl) { o.bullet = p.lvl ? '–' : bullet; o.bulletColor = n.bulletColor || (bullet === '✓' ? P.red : P.text); }
    return o;
  });
  sp(ctx, { name: '要点', x: b.x, y: b.y, w: b.w, h: b.h, paras: ps, sz, anchor: n.anchor || 't' });
};
function checkEnd(ctx, s) { if (/[。；;]\s*$/.test(plain(s))) ctx.warn.push(`句末有句号或分号：「…${plain(s).slice(-10)}」`); }

// 小标题（可带编号圆标）
COMP.heading = (ctx, n, b) => {
  const P = ctx.pal || C;
  let x = b.x; const sz = n.sz || 16;
  if (n.num != null) { numCircle(ctx, x, b.y + (b.h - 22) / 2, 22, n.num, n.numColor); x += 28; }
  txt(ctx, x, b.y, b.w - (x - b.x), b.h, n.t, { sz, b: true, color: n.color === 'black' ? P.text : n.color === 'blue' ? P.dblue : P.red, align: n.align || 'l', anchor: 'ctr' });
};
function numCircle(ctx, x, y, d, num, color) {
  const P = ctx.pal || C;
  ctx.motifs.add('num');
  const f = color === 'blue' || color === 'teal' ? P.dblue : color === 'orange' || color === 'gray' ? C.dgray : P.red;
  sp(ctx, { name: '编号圆标', x, y, w: d, h: d, geom: 'ellipse', fill: f, line: 'none', paras: [{ runs: [{ t: String(num), color: C.white, b: true }], align: 'ctr' }], sz: d >= 26 ? 14 : 12, anchor: 'ctr', wrap: 'none' });
}

// 编号卡：编号 + 强调标题 + 要点 + 可选图位 + 可选指标条
COMP.card = (ctx, n, b) => {
  const P = ctx.pal || C;
  const frame = n.frame || 'line';
  if (frame === 'line') sp(ctx, { name: '卡片框', x: b.x, y: b.y, w: b.w, h: b.h, fill: 'none', line: { color: P.line, w: 1 } });
  else if (frame === 'soft') sp(ctx, { name: '卡片底', x: b.x, y: b.y, w: b.w, h: b.h, fill: P.dark ? P.soft : GRAD.panel, line: 'none' });
  else if (frame === 'shadow') sp(ctx, { name: '卡片底', x: b.x, y: b.y, w: b.w, h: b.h, fill: P.dark ? P.soft : C.white, line: { color: P.dark ? P.line : 'E7E6E6', w: 0.5 }, shadow: true });
  else if (frame === 'dash') sp(ctx, { name: '卡片虚线框', x: b.x, y: b.y, w: b.w, h: b.h, fill: 'none', line: { color: P.red, w: 1.25, dash: 'dash' }, geom: 'roundRect', adj: [4000] });
  else if (frame === 'fill') sp(ctx, { name: '卡片底', x: b.x, y: b.y, w: b.w, h: b.h, fill: P.dark ? P.soft : 'F5F5F5', line: 'none' });
  const pad = 10; let y = b.y + 8; const x = b.x + pad, w = b.w - 2 * pad;
  if (n.title) { COMP.heading(ctx, { t: n.title, num: n.num, numColor: n.numColor, color: n.titleColor, sz: n.titleSz || 16 }, { x, y, w, h: 26 }); y += 30; }
  let bottom = b.y + b.h - 8;
  if (n.metric) { COMP.metric(ctx, { t: n.metric }, { x, y: bottom - 24, w, h: 24 }); bottom -= 30; }
  const kids = [];
  if (n.items) kids.push({ type: 'text', items: n.items, bullet: n.bullet, sz: n.sz, w: n.textW || 1 });
  if (n.image) { const im = cardImage(n); if (!(ctx.delivery && slotEmpty(ctx, im) && hideSlots(ctx, im))) kids.push(im); }
  if (n.body) kids.push(n.body);
  const order = n.imageFirst ? kids.reverse() : kids;
  layout(ctx, n.stack === 'col' ? { col: order, gap: 8 } : { row: order, gap: 10 }, { x, y, w, h: bottom - y });
};

// 指标条：红字加粗，上方一条细灰线与要点分隔（不垫底色）
COMP.metric = (ctx, n, b) => {
  const P = ctx.pal || C;
  ctx.hl++;
  lineSeg(ctx, b.x, b.y, b.x + b.w, b.y, { color: P.line, w: 0.75 });
  sp(ctx, { name: '指标条', x: b.x, y: b.y, w: b.w, h: b.h, fill: 'none', line: 'none', paras: [{ runs: parseRuns(n.t, { color: P.red, b: true }, P), align: 'ctr' }], sz: fitSize([{ t: n.t, b: true }], b.w - 8, b.h, n.sz || 13, { bullet: 'none' }), anchor: 'ctr' });
};

// 结论条：强调色通栏白字
// 深色底的结论条上，{r:…} 这类标色会和底色撞（红字落在红底上看不见）：只留文字，统一白字
COMP.bar = (ctx, n, b) => {
  const P = ctx.pal || C;
  let barSz;
  checkEnd(ctx, n.t); ctx.motifs.add('bar');
  const st = n.style || 'red';
  // gray 样式在默认调色板下改成红色细线框、红字，不垫浅灰底
  const grayLine = st === 'gray' && !P.dark && !P.custom;
  const fill = st === 'red' ? P.red : st === 'fade' ? (P.custom ? P.red : GRAD.fadeRed) : st === 'gray' ? (P.dark ? P.head : grayLine ? 'none' : 'E7E6E6') : P.dblue;
  sp(ctx, { name: '结论条', x: b.x, y: b.y, w: b.w, h: b.h, fill, line: grayLine ? { color: P.red, w: 1 } : 'none', paras: [{ runs: parseRuns(st === 'gray' ? n.t : plain(n.t), { color: st === 'gray' ? P.red : C.white, b: true }, P), align: 'ctr' }], sz: (barSz = fitSize([{ t: n.t, b: true }], b.w - 20, b.h, n.sz || 16, { bullet: 'none' })), anchor: 'ctr' });
  // 结论条只有一行高：缩到最小字号仍超宽时文字会被截断，提醒缩短
  if (textW(plain(n.t), barSz, true) > b.w - 20) ctx.warn.push(`结论条一行放不下（${plain(n.t).length} 字），请缩短`);
};

// 扇形投影光带：上窄下宽（收敛到下方用 flip）
COMP.band = (ctx, n, b) => {
  ctx.motifs.add('band');
  const d = '<a:moveTo><a:pt x="380" y="0"/></a:moveTo><a:lnTo><a:pt x="620" y="0"/></a:lnTo><a:lnTo><a:pt x="1000" y="100"/></a:lnTo><a:lnTo><a:pt x="0" y="100"/></a:lnTo><a:close/>';
  sp(ctx, { name: '扇形投影光带', x: b.x, y: b.y, w: b.w, h: b.h, path: { w: 1000, h: 100, d }, fill: n.color === 'gray' ? GRAD.bandGray : GRAD.band, line: 'none', flipV: !!n.flip });
};

// 过渡箭头：down 粗下箭头 / right 双尖角
COMP.arrow = (ctx, n, b) => {
  const P = ctx.pal || C;
  const dir = n.dir || (b.w > b.h * 1.5 ? 'down' : 'right');
  // 纯色：红箭头跟页面强调色，默认中灰
  const fill = n.color === 'red' ? P.red : 'A6A6A6';
  if (dir === 'down') { const w = Math.min(b.w, n.wide ? b.w * 0.5 : 70), h = Math.min(b.h, 30); sp(ctx, { name: '下箭头', x: b.x + (b.w - w) / 2, y: b.y + (b.h - h) / 2, w, h, geom: 'downArrow', adj: [60000, 55000], fill, line: 'none' }); }
  else { const w = Math.min(b.w, 34), h = Math.min(b.h, 120); const y = b.y + (b.h - h) / 2, x = b.x + (b.w - w) / 2; sp(ctx, { name: '尖角', x, y, w: w * 0.62, h, geom: 'chevron', adj: [70000], fill, line: 'none' }); sp(ctx, { name: '尖角', x: x + w * 0.38, y, w: w * 0.62, h, geom: 'chevron', adj: [70000], fill, line: 'none' }); }
};

// 燕尾进程条
COMP.chevrons = (ctx, n, b) => {
  const P = ctx.pal || C;
  ctx.motifs.add('chevrons');
  const it = n.items || [], k = it.length, ov = 10, w = (b.w + ov * (k - 1)) / k;
  it.forEach((s, i) => {
    const o = typeof s === 'string' ? { t: s } : s; const now = idxOf(n.now) === i;
    // 当前步强调色底白字；其余步白底细线框，不垫浅色底（旧写法 color:yellow 按默认深蓝画）
    // 自带主题（尤其深色底）时其余步保留卡片底、字色跟调色板，避免深字落在深底上
    const fill = now ? P.red : P.custom ? P.head : 'none';
    const fg = now ? C.white : P.dark || n.color === 'gray' ? P.text : P.dblue;
    sp(ctx, { name: '燕尾进程条', x: b.x + i * (w - ov), y: b.y, w, h: b.h, geom: i === 0 ? 'homePlate' : 'chevron', adj: [Math.round(b.h / w * 100000 * 0.45)], fill, line: now || P.custom ? 'none' : { color: n.color === 'gray' ? 'A6A6A6' : P.dblue, w: 1 }, paras: [{ runs: parseRuns(o.t, { color: fg, b: true }, P), align: 'ctr' }], sz: fitSize([{ t: o.t, b: true }], w - 44, b.h, n.sz || 14, { bullet: 'none' }), anchor: 'ctr', ins: [i ? 14 : 4, 0, 10, 0] });
  });
};

// 阶梯柱图 / 横向条形图（形状画的，可编辑）：series (兼容 items/data) [{label, value, text, color, highlight, dashed, delta}]，dir:'v'|'h'
COMP.bars = (ctx, n, b) => {
  const P = ctx.pal || C;
  const rawS = Array.isArray(n.series) ? n.series : (Array.isArray(n.items) ? n.items : (Array.isArray(n.data) ? n.data : []));
  const S = rawS.filter(s => s && typeof s === 'object');
  const k = S.length;
  if (!k) { ctx.warn.push('柱图缺少数据项 series，未画出图形'); return; }
  const titleH = n.title ? 22 : 0;
  if (n.title) txt(ctx, b.x, b.y, b.w, 20, n.title, { sz: 12, b: true, align: n.dir === 'h' ? 'l' : 'ctr', color: P.text });
  const vals = S.map(s => num(s.value, 0));
  const base = num(n.base, 0);
  const vmax = Math.max(...vals, base);
  const span = vmax > base ? (vmax - base) : 1;

  // 横向对比条形图（如 OSCA / LTG / LTS 体验速率横条）
  if (n.dir === 'h') {
    const y0 = b.y + titleH + 6, availH = Math.max(24, b.h - titleH - 8);
    const rowH = availH / k, barH = Math.min(24, Math.max(10, rowH * 0.62));
    const maxLabLen = Math.max(...S.map(s => plain(s.label || '').length), 3);
    const labW = Math.min(b.w * 0.34, Math.max(58, maxLabLen * 11 + 12));
    const valW = 64, barAreaW = Math.max(30, b.w - labW - valW - 12);
    S.forEach((s, i) => {
      const val = num(s.value, 0);
      const ry = y0 + i * rowH, by = ry + (rowH - barH) / 2;
      const w = Math.max(6, Math.min(barAreaW, ((val - base) / span) * barAreaW));
      const isHl = Boolean(s.highlight || s.color === 'red');
      const fill = isHl ? P.red : (normHex(s.color) || (s.color === 'blue' ? P.dblue : 'B4B8BE'));
      txt(ctx, b.x, ry, labW - 6, rowH, s.label || '', { sz: 12, b: true, color: P.text, align: 'l', anchor: 'ctr' });
      sp(ctx, { name: '横条', x: b.x + labW, y: by, w, h: barH, fill: s.dashed ? 'none' : fill, line: s.dashed ? { color: P.red, w: 1.5, dash: 'dash' } : 'none' });
      txt(ctx, b.x + labW + w + 6, ry, valW, rowH, s.text != null ? s.text : String(val), { sz: 12, b: true, color: isHl ? P.red : P.text, align: 'l', anchor: 'ctr', fit: false });
    });
    return;
  }

  const labH = 34, topPad = 46, axL = n.ylabel ? 22 : 6;
  const x0 = b.x + axL, y0 = b.y + b.h - labH, cw = Math.max(10, (b.w - axL - 6) / k), ph = Math.max(10, b.h - labH - topPad - titleH);
  const hOf = v => Math.max(4, Math.min(ph, (num(v, 0) - base) / span * ph));
  const bw = Math.min(cw * 0.48, 84);
  if (n.ylabel) txt(ctx, b.x, b.y + titleH, 20, b.h - labH - titleH, n.ylabel, { sz: 10, color: P.gray, align: 'ctr', box: { vert: 'eaVert' }, fit: false });
  lineSeg(ctx, x0, y0, x0 + cw * k, y0, { color: 'BFBFBF', w: 0.75 });
  const tops = [];
  S.forEach((s, i) => {
    const val = num(s?.value, 0);
    const h = hOf(val), cx = x0 + cw * (i + 0.5);
    const isHl = Boolean(s.highlight || s.color === 'red' || (i === k - 1 && n.lastRed));
    const col = s.color || (isHl ? 'red' : i === 0 ? 'gray' : 'blue');
    const customHex = normHex(col);
    const fill = s.dashed || s.hollow ? 'none' : (customHex || (col === 'red' && P.custom ? P.red : (GRAD[col] || safeHex(col, P.dblue))));
    const line = s.dashed || s.hollow ? { color: P.red, w: 1.5, dash: 'dash' } : 'none';
    sp(ctx, { name: '柱', x: cx - bw / 2, y: y0 - h, w: bw, h, fill, line });
    txt(ctx, cx - cw / 2, y0 - h - 22, cw, 20, s.text != null ? s.text : String(val), { sz: 14, b: true, align: 'ctr', color: isHl ? P.red : P.text });
    if (s.delta) txt(ctx, cx - cw / 2, y0 - h - 38, cw, 16, String(s.delta), { sz: 11, b: true, align: 'ctr', color: P.red, fit: false });
    txt(ctx, cx - cw / 2 + 2, y0 + 3, cw - 4, labH - 4, s.label || '', { sz: 12, align: 'ctr', anchor: 't', color: P.text });
    tops.push({ cx, y: y0 - h });
  });
  const hasExplicitBarDelta = S.some(s => s.delta);
  const deltas = (n.deltas === false || hasExplicitBarDelta) ? [] : (n.deltas || S.slice(1).map((s, i) => {
    const prev = num(S[i]?.value, 0), cur = num(s?.value, 0);
    if (prev === 0) return '';
    const d = ((cur - prev) / Math.abs(prev)) * 100;
    return Number.isFinite(d) ? (d >= 0 ? '+' : '') + Math.round(d) + '%' : '';
  }));
  deltas.forEach((d, i) => {
    if (!d || !tops[i + 1]) return; ctx.motifs.add('curveArrow');
    const a = tops[i], c = tops[i + 1]; const x1 = a.cx + bw / 2 + 3, x2 = c.cx - 4, y1 = a.y - 26, y2 = c.y - 26;
    arc(ctx, x1, Math.min(y1, y0 - 30), x2, y2, { color: P.red, w: 1.75 });
    txt(ctx, (x1 + x2) / 2 - 36, (y1 + y2) / 2 + 8, 72, 20, d, { sz: 13, b: true, color: P.red, align: 'ctr' });
  });
  if (n.target) {
    const i = n.target.at == null ? k - 1 : n.target.at, t = tops[i];
    if (t) {
      ctx.motifs.add('target');
      sp(ctx, { name: '目标虚线框', x: t.cx - bw / 2 - 10, y: t.y - 28, w: bw + 20, h: y0 - t.y + 30, geom: 'roundRect', adj: [6000], fill: 'none', line: { color: P.red, w: 1.25, dash: 'dash' } });
      if (n.target.label) txt(ctx, t.cx - cw / 2, t.y - 50, cw, 20, n.target.label, { sz: 12, b: true, color: P.red, align: 'ctr' });
    }
  }
};
// 上扬弧线箭头（二次贝塞尔）
function arc(ctx, x1, y1, x2, y2, l) {
  const x = Math.min(x1, x2), y = Math.min(y1, y2) - 14, w = Math.abs(x2 - x1) || 1, h = Math.abs(y2 - y1) + 14;
  const P = (px, py) => `<a:pt x="${Math.round((px - x) / w * 1000)}" y="${Math.round((py - y) / h * 1000)}"/>`;
  const d = `<a:moveTo>${P(x1, y1)}</a:moveTo><a:quadBezTo>${P((x1 + x2) / 2 - (x2 - x1) * 0.1, y)}${P(x2, y2)}</a:quadBezTo>`;
  sp(ctx, { name: '弯箭头', x, y, w, h, path: { w: 1000, h: 1000, d, nofill: true }, fill: 'none', line: Object.assign({ tail: 'triangle' }, l) });
}

// 流程链：nodes [{t, hl:'red'|'yellow'|'blue', sub}]，dir h|v
COMP.flow = (ctx, n, b) => {
  const P = ctx.pal || C;
  const N = (n.nodes || []).map(s => (typeof s === 'string' ? { t: s } : s)), k = N.length; if (!k) return;
  // swap：在横排流程链上方画一条双向弯箭头，标出两个环节调换（只有写了 swap 才走这段，老页面不受影响）
  const sw = n.swap != null ? swapOf(ctx, n, k) : null;
  if (sw && !(b.h - sw.reserve >= 24)) bad(`流程链 flow 带调换弯箭头时高度不够：至少要 ${sw.reserve + 24}px（现在 ${Math.round(b.h)}px），请用 size 给它更多高度`);
  if (sw) b = { x: b.x, y: b.y + sw.reserve, w: b.w, h: b.h - sw.reserve };
  const v = n.dir === 'v', gap = v ? 18 : 26, len = ((v ? b.h : b.w) - gap * (k - 1)) / k;
  const thick = v ? b.w : Math.min(b.h, n.h || 64), off = v ? 0 : (b.h - thick) / 2;
  N.forEach((o, i) => {
    const x = v ? b.x : b.x + i * (len + gap), y = v ? b.y + i * (len + gap) : b.y + off, w = v ? thick : len, h = v ? len : thick;
    // 重点块用红色细线框 + 红字，旧写法 hl:'yellow' 同样按红框画；普通块白底灰框，不垫浅色底
    // 自带主题（尤其深色底）时普通块保留卡片底，字色跟调色板
    const st = o.hl === 'red' || o.hl === 'yellow' ? { fill: 'none', line: { color: P.red, w: 1.25 }, color: P.red } : o.hl === 'blue' ? { fill: P.custom ? P.dblue : GRAD.pillB, line: 'none', color: C.white } : o.hl === 'dash' ? { fill: 'none', line: { color: P.red, w: 1.25, dash: 'dash' }, color: P.red } : { fill: n.fill || (P.custom ? P.head : 'none'), line: P.custom ? (fillNearBg(n.fill, P) ? { color: P.line, w: 0.75 } : 'none') : { color: 'A6A6A6', w: 0.75 }, color: P.text };
    const strs = o.sub ? [o.t, o.sub] : [o.t];
    const sz = fitSize(strs.map(t => ({ t, b: true })), w - 8, h - 4, n.sz || 13, { bullet: 'none' });
    sp(ctx, { name: '流程块', x, y, w, h, geom: n.round ? 'roundRect' : 'rect', adj: n.round ? [12000] : [], fill: st.fill, line: st.line, paras: strs.map((t, j) => ({ runs: parseRuns(t, { color: j ? P.gray : st.color, b: !j }, P), align: 'ctr', sz: j ? Math.max(10, sz - 2) : sz })), sz, anchor: 'ctr', ins: [4, 2, 4, 2] });
    if (i < k - 1) { if (v) lineSeg(ctx, x + w / 2, y + h + 2, x + w / 2, y + h + gap - 2, { color: P.gray, w: 1.5, tail: 'triangle' }); else lineSeg(ctx, x + w + 3, y + h / 2, x + w + gap - 3, y + h / 2, { color: P.gray, w: 1.5, tail: 'triangle' }); }
  });
  if (sw) {
    // 预设「弧形」(arc)：取椭圆上半圈，两端带箭头，落在两个环节顶边中点；在 PowerPoint 里拖黄点可改弧度
    const cx = i => b.x + i * (len + gap) + len / 2, top = b.y + off, aH = 26, x1 = cx(sw.from), x2 = cx(sw.to), lw = Math.min(b.w, Math.max(140, x2 - x1)), lx = Math.max(b.x, Math.min(b.x + b.w - lw, (x1 + x2) / 2 - lw / 2));
    sp(ctx, { name: '调换弯箭头', x: x1, y: top - aH - 2, w: x2 - x1, h: aH * 2, geom: 'arc', adj: [10800000, 0], fill: 'none', line: { color: P.red, w: 1.75, head: 'triangle', tail: 'triangle' } });
    if (sw.label) fitText(ctx, lx, top - aH - 22, lw, 18, [sw.label], { sz: 12, b: true, color: P.red, align: 'ctr', what: '调换说明', name: '调换说明' });
  }
};
function swapOf(ctx, n, k) {
  const raw = n.swap, o = Array.isArray(raw) ? { from: raw[0], to: raw[1] } : (raw && typeof raw === 'object' ? raw : null);
  if (!o) bad('流程链 flow 的 swap 写成 [2,3]（第几个环节和第几个环节调换，从 0 数）或 {"from":2,"to":3,"label":"调换"}');
  const a = idxOf(o.from), c = idxOf(o.to);
  if (!(a >= 0 && c >= 0 && a < k && c < k) || a === c) bad(`流程链 flow 的 swap 要写两个不同的环节序号，从 0 数到 ${k - 1}（现在是 ${JSON.stringify(raw)}）`);
  if (n.dir === 'v') { ctx.warn.push('竖排流程链不画调换弯箭头：swap 只用于横排流程链'); return null; }
  return { from: Math.min(a, c), to: Math.max(a, c), label: o.label != null ? String(o.label) : '', reserve: o.label != null ? 50 : 32 };
}

// 带主题时普通流程块靠卡片底色区分；若显式写的 fill 与页面背景亮度相差不到 24（约一成，如白块落在白底、F2F2F2 落在白底），
// 块的边界就看不出来，这时保留一条细框
function fillNearBg(f, P) {
  if (typeof f !== 'string') return false;
  const h = normHex(f) || normHex(NAMED_COLORS[f.trim().toLowerCase()] || '');
  return !!h && Math.abs(hexLum(h) - hexLum(P.bg || C.white)) < 24;
}
// 表格（原生表格，可编辑）
COMP.table = (ctx, n, b) => {
  const rawHead = Array.isArray(n.head) && n.head.length ? n.head : null;
  const rawRows = Array.isArray(n.rows) ? n.rows.filter(r => Array.isArray(r)) : [];
  const cols = Math.max(rawHead ? rawHead.length : 0, ...rawRows.map(r => r.length));
  if (!cols) return;
  const padRow = r => Array.from({ length: cols }, (_, j) => (r[j] == null ? '' : String(r[j])));
  const head = rawHead ? padRow(rawHead) : null;
  const rows = rawRows.map(padRow);
  const all = (head ? [head] : []).concat(rows);
  const tw = Math.max(0, num(b.w, 0)), th = Math.max(0, num(b.h, 0));
  const cw = Array.isArray(n.colw) && n.colw.length === cols
    ? n.colw.map(v => Math.max(0.5, Number(v) || 1))
    : Array.from({ length: cols }, (_, j) => Math.min(12, Math.max(3, Math.max.apply(null, all.map(r => plain(r[j] || '').split('\n').reduce((a, t) => Math.max(a, textW(t, 12, true) / 16), 0)))) * (j === 0 ? 1.35 : 1)) + 1.5);
  const sum = cw.reduce((a, c) => a + c, 0) || 1, widths = cw.map(c => tw * c / sum);
  const nr = rows.length + (head ? 1 : 0), hh = head ? Math.max(12, Math.min(30, th / nr)) : 0, rh = Math.max(12, (th - hh) / (rows.length || 1));
  let sz = n.sz || 12;
  rows.forEach(r => r.forEach((c, j) => { sz = Math.min(sz, fitSize([{ t: c, b: j === 0 }], widths[j] * 0.78 - 12, rh - 7, sz, { bullet: 'none' })); }));
  if (head) head.forEach((c, j) => { sz = Math.min(sz, fitSize([{ t: c, b: true }], widths[j] - 14, hh - 7, sz, { bullet: 'none' })); });
  ctx.sizes.push(sz);
  if ((th - hh) / (rows.length || 1) < pt2px(sz) * LH + 5) ctx.warn.push(`表格放不下（${rows.length} 行挤在 ${Math.round(b.h)}px 高度里），请减行或给表格更多位置`);
  const P = ctx.pal || C;
  const hs = n.headStyle || 'gray';
  const modernDark = hs === 'dark';
  const bdColor = modernDark ? 'ECEFF3' : P.line;
  const bd = `<a:solidFill><a:srgbClr val="${bdColor}"/></a:solidFill>`;
  const ln = t => (modernDark && (t === 'lnL' || t === 'lnR') ? `<a:${t}><a:noFill/></a:${t}>` : `<a:${t} w="${modernDark ? 6350 : 9525}">${bd}</a:${t}>`);
  const cell = (s, o) => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${String(s).split('\n').map(t => paraXml({ runs: parseRuns(t, { b: o.b, color: o.color }, P), align: o.align }, sz, P)).join('')}</a:txBody><a:tcPr marL="${e(5)}" marR="${e(5)}" marT="${e(2)}" marB="${e(2)}" anchor="ctr">${ln('lnL')}${ln('lnR')}${ln('lnT')}${ln('lnB')}${fillXml(o.fill)}</a:tcPr></a:tc>`;
  let tr = '';
  // 表头：red / dark 深色白字；默认 gray 在默认调色板下改深灰白字（不用浅灰底）
  const headFill = hs === 'red' ? P.red : modernDark ? '444444' : P.custom ? 'E7E6E6' : C.dgray;
  if (head) tr += `<a:tr h="${ep(hh)}">${head.map(s => cell(s, { b: true, align: 'ctr', fill: headFill, color: isDarkHex(headFill) ? C.white : P.text })).join('')}</a:tr>`;
  rows.forEach((r, ri) => {
    const rowWarn = modernDark && r.some(c => /\{r:/.test(c));
    // 正文区不铺底色：斑马纹、警示行、首列都不填浅色（警示行靠单元格里的红字）
    const rowFill = P.custom ? (rowWarn ? 'FFF6F7' : (modernDark ? (ri % 2 === 0 ? 'F7F8FA' : C.white) : C.white)) : 'none';
    tr += `<a:tr h="${ep(rh)}">${r.map((s, j) => cell(s, !modernDark && j === 0 && n.first !== 'plain' ? { b: true, align: 'ctr', fill: P.custom ? 'F2F2F2' : 'none', color: n.first === 'red' ? P.red : P.text } : { b: modernDark && j === 1, align: n.align || (textW(plain(s), sz) < widths[j] * 0.6 ? 'ctr' : 'l'), fill: rowFill, color: P.text })).join('')}</a:tr>`;
    rows.length && r.forEach(c => checkEnd(ctx, c));
  });
  const id = ctx.id++;
  ctx.out.push(`<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="表格 ${id}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${e(b.x)}" y="${e(b.y)}"/><a:ext cx="${ep(tw)}" cy="${ep(th)}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${widths.map(w => `<a:gridCol w="${ep(w)}"/>`).join('')}</a:tblGrid>${tr}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`);
};

// 公式行：parts 为字符串或 {t, n, label}；带编号的项套红框、上方写含义
COMP.formula = (ctx, n, b) => {
  const P = ctx.pal || C;
  // 公式是普通文字 run（不是 PowerPoint 公式对象），按全局规则用微软雅黑
  const parts = (n.parts || []).map(p => (typeof p === 'string' ? { t: p } : p)); const sz = n.sz && (typeof n.sz === 'number' || typeof n.sz === 'string') ? num(n.sz, 22) : 22, f = FONT;
  const pw = (p, s) => textW(p.t, s) * 0.82 + (p.n != null ? 16 : 0);
  const tot = parts.reduce((a, p) => a + pw(p, sz), 0), s2 = Math.max(12, Math.floor(sz * Math.min(1, (b.w - 20) / tot)));
  const w2 = parts.map(p => pw(p, s2)), t2 = w2.reduce((a, c) => a + c, 0);
  const labs = parts.filter(p => p.label).length, top = labs ? 18 : 0, bot = labs > 1 ? 18 : 0, noteH = n.note ? 16 : 0;
  const rowH = Math.min(b.h - top - bot - noteH - 6, pt2px(s2) * 1.6);
  let x = b.x + (b.w - t2) / 2; const y = b.y + top + 3 + (b.h - top - bot - noteH - 6 - rowH) / 2;
  if (n.frame !== false) sp(ctx, { name: '公式框', x: b.x, y: b.y, w: b.w, h: b.h, fill: 'none', line: { color: P.line, w: 0.75 } });
  let q = 0;
  parts.forEach((p, i) => {
    if (p.n != null) {
      ctx.motifs.add('formulaBox');
      sp(ctx, { name: '公式红框', x: x + 3, y: y, w: w2[i] - 6, h: rowH, fill: 'none', line: { color: P.red, w: 1.25 } });
      if (p.label) { const up = q % 2 === 0; q++; txt(ctx, x + w2[i] / 2 - 100, up ? y - 19 : y + rowH + 1, 200, 18, `${circled(p.n)} ${p.label}`, { sz: 11, b: true, color: P.red, align: 'ctr', fit: false }); }
    }
    sp(ctx, { name: '公式', x, y, w: w2[i], h: rowH, paras: [{ runs: [{ t: p.t, font: f, i: true, color: P.text }], align: 'ctr' }], sz: s2, anchor: 'ctr', wrap: 'none' });
    x += w2[i];
  });
  if (n.note) txt(ctx, b.x + 6, b.y + b.h - 18, b.w - 12, 16, n.note, { sz: 10, color: P.gray, align: 'r', fit: false });
};

function resolveAllowedImage(rawPath, ctx) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  if (/^[/\\]{2}/.test(rawPath)) return null; // 严禁 UNC 路径
  if (typeof ctx.resolveImagePath === 'function') {
    const p = ctx.resolveImagePath(rawPath);
    if (typeof p !== 'string' || !path.isAbsolute(p) || /^[/\\]{2}/.test(p)) return null;
    try {
      const lst = fs.lstatSync(p);
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
      return fs.realpathSync(p);
    } catch { return null; }
  }
  const dirs = Array.isArray(ctx.allowedImageDirs) ? ctx.allowedImageDirs : [];
  if (!dirs.length) return null; // 默认禁止任意本地路径读取
  if (!path.isAbsolute(rawPath)) return null;
  const resolved = path.resolve(rawPath);
  let real;
  try {
    const lst = fs.lstatSync(resolved);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    real = fs.realpathSync(resolved);
  } catch { return null; }
  if (/^[/\\]{2}/.test(real)) return null;
  for (const dir of dirs) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) continue;
    try {
      const base = fs.realpathSync(path.resolve(dir));
      const rel = path.relative(base, real);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return real;
    } catch { /* 忽略不存在的白名单目录 */ }
  }
  return null;
}

// 图位：仅允许从显式授权白名单目录贴图（等比放进格子），否则画待贴图虚线框，不回传本机路径存在性。
COMP.image = (ctx, n, b) => {
  const capH = n.caption ? 18 : 0; const box = { x: b.x, y: b.y, w: b.w, h: b.h - capH };
  let ok = false;
  if (n.path) {
    const safePath = resolveAllowedImage(n.path, ctx);
    if (!safePath) {
      ctx.warn.push(`图片路径不在允许的附件目录内，${ctx.delivery ? '交付文件里先不放这张图' : '已保留待贴图占位框'}，请在 PowerPoint 中手动插入或通过附件上传`);
    } else {
      try {
        const buf = fs.readFileSync(safePath), dim = imgSize(buf);
        if (dim && dim.w > 0 && dim.h > 0) {
          const sc = Math.min(box.w / dim.w, box.h / dim.h), w = dim.w * sc, h = dim.h * sc, x = box.x + (box.w - w) / 2, y = box.y + (box.h - h) / 2;
          const rid = addMedia(ctx, buf, dim.ext), id = ctx.id++;
          ctx.out.push(`<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="图片 ${id}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${e(x)}" y="${e(y)}"/><a:ext cx="${e(w)}" cy="${e(h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${n.border ? lineXml({ color: C.line, w: 0.75 }) : ''}</p:spPr></p:pic>`);
          ok = true; ctx.images++;
        } else {
          ctx.warn.push(`图片格式不受支持或文件已损坏，${ctx.delivery ? '交付文件里先不放这张图' : '已保留待贴图占位框'}`);
        }
      } catch {
        ctx.warn.push(`图片未能嵌入，${ctx.delivery ? '交付文件里先不放这张图' : '已保留待贴图占位框'}`);
      }
    }
  }
  if (!ok && ctx.delivery) { ctx.slots.push(slotLabel(n)); ctx.hiddenSlots.push(slotLabel(n)); }
  else if (!ok) {
    ctx.slots.push(slotLabel(n));
    sp(ctx, { name: '图位（待贴图）', noAudit: true, x: box.x, y: box.y, w: box.w, h: box.h, fill: 'FAFAFA', line: { color: 'A6A6A6', w: 0.75, dash: 'dash' }, paras: [{ runs: [{ t: '贴图：' + (n.placeholder || n.desc || '示意图 / 仿真曲线 / 截图'), color: '8C8C8C' }], align: 'ctr' }], sz: 11, anchor: 'ctr', ins: [6, 4, 6, 4] });
  }
  if (n.caption && (ok || !ctx.delivery)) txt(ctx, b.x, b.y + b.h - capH, b.w, capH, n.caption, { sz: 11, color: C.gray, align: 'ctr', fit: false });
};
function imgSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // PNG: 8 字节签名 + IHDR 块，宽高在偏移 16..23
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
    if (buf.length < 24) return null;
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
    return w > 0 && h > 0 ? { w, h, ext: 'png' } : null;
  }
  // JPEG: 严格段长度与边界检查，防止畸形/截断文件越界崩溃
  if (buf[0] === 0xFF && buf[1] === 0xD8) {
    let i = 2;
    while (i + 1 < buf.length) {
      if (buf[i] !== 0xFF) { i++; continue; }
      while (i + 1 < buf.length && buf[i + 1] === 0xFF) i++;
      if (i + 1 >= buf.length) break;
      const m = buf[i + 1];
      if (m === 0xD9 || m === 0xDA) break;
      if (m === 0x01 || (m >= 0xD0 && m <= 0xD8)) { i += 2; continue; }
      if (i + 4 > buf.length) break;
      const segLen = buf.readUInt16BE(i + 2);
      if (segLen < 2 || i + 2 + segLen > buf.length) break;
      if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
        if (i + 9 > buf.length) break;
        const h = buf.readUInt16BE(i + 5), w = buf.readUInt16BE(i + 7);
        return w > 0 && h > 0 ? { h, w, ext: 'jpeg' } : null;
      }
      i += 2 + segLen;
    }
    return null;
  }
  // WebP (VP8 / VP8L / VP8X)
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP' && buf.length >= 30) {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X') {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return w > 0 && h > 0 ? { w, h, ext: 'webp' } : null;
    }
    if (chunk === 'VP8 ' && buf[23] === 0x9D && buf[24] === 0x01 && buf[25] === 0x2A) {
      const w = buf.readUInt16LE(26) & 0x3FFF, h = buf.readUInt16LE(28) & 0x3FFF;
      return w > 0 && h > 0 ? { w, h, ext: 'webp' } : null;
    }
    if (chunk === 'VP8L' && buf[20] === 0x2F) {
      const b0 = buf.readUInt32LE(21);
      const w = (b0 & 0x3FFF) + 1, h = ((b0 >> 14) & 0x3FFF) + 1;
      return w > 0 && h > 0 ? { w, h, ext: 'webp' } : null;
    }
  }
  return null;
}
function addMedia(ctx, buf, ext) { const k = ctx.media.length + 1; ctx.media.push({ name: `image${k}.${ext === 'jpeg' ? 'jpg' : ext}`, buf, ext }); return 'rIdM' + k; }

// 素材库形状：按名称取，等比放进格子；text 依次替换形状里的文字
COMP.material = (ctx, n, b) => {
  const m = ctx.materials && ctx.materials(n.name);
  if (!m) { ctx.warn.push(`素材库里没有「${n.name}」`); ctx.slots.push('素材：' + n.name); sp(ctx, { name: '素材位', noAudit: true, x: b.x, y: b.y, w: b.w, h: b.h, fill: 'FAFAFA', line: { color: 'A6A6A6', w: 0.75, dash: 'dash' }, paras: [{ runs: [{ t: '素材：' + n.name, color: '8C8C8C' }], align: 'ctr' }], sz: 11, anchor: 'ctr' }); return; }
  let w = b.w, h = b.h; const mw = +m.w, mh = +m.h;
  if (n.fit !== 'stretch' && mw > 0 && mh > 0) { const sc = Math.min(b.w * EMU / mw, b.h * EMU / mh); w = mw * sc / EMU; h = mh * sc / EMU; }
  const x = b.x + (b.w - w) / 2, y = b.y + (b.h - h) / 2;
  // 只去掉页面根节点已声明的 a/p/r；其余前缀（a14、ns2 等扩展）的声明必须留着，否则文件打不开
  let xml = m.xml.replace(/ xmlns:(?:a|p|r)="[^"]+"/g, '');
  let first = true;
  xml = xml.replace(/<a:xfrm([^>]*)>\s*<a:off[^>]*\/>\s*<a:ext[^>]*\/>/, (s, at) => { if (!first) return s; first = false; return `<a:xfrm${at}><a:off x="${e(x)}" y="${e(y)}"/><a:ext cx="${e(w)}" cy="${e(h)}"/>`; });
  xml = xml.replace(/(<p:cNvPr[^>]*\bid=")\d+(")/g, (s, a, c) => a + (ctx.id++) + c);
  if (n.text) { const rep = [].concat(n.text); let i = 0; xml = xml.replace(/<a:t>[^<]*<\/a:t>/g, s => (i < rep.length ? `<a:t>${esc(rep[i++])}</a:t>` : s)); }
  const media = m.media || {};
  for (const rid of Object.keys(media)) { const [fname, b64] = media[rid]; const ext = (fname.split('.').pop() || 'png').toLowerCase(); const nr = addMedia(ctx, Buffer.from(b64, 'base64'), ext === 'jpg' ? 'jpeg' : ext); xml = xml.split(`"${rid}"`).join(`"${nr}"`); }
  // 素材带出来的超链接、内嵌图表等指向原文稿里的部件，这里没有，留着文件会打不开：超链接去掉，图表框去掉，仍有悬空引用就不放这个素材
  xml = xml.replace(/<a:hlink(?:Click|Hover|MouseOver)\b[^>]*?(?:\/>|>[\s\S]*?<\/a:hlink(?:Click|Hover|MouseOver)>)/g, '');
  xml = xml.replace(/<p:graphicFrame\b[\s\S]*?<\/p:graphicFrame>/g, s => (/\br:\w+="(?!rIdM)/.test(s) ? '' : s));
  if (/\br:\w+="(?!rIdM)[^"]*"/.test(xml)) { ctx.warn.push(`素材「${n.name}」带有无法搬运的外部引用，已跳过，换一个素材`); return; }
  ctx.matIdx.add(ctx.out.length); ctx.out.push(xml); ctx.usedMaterials.push(n.name);
};

// 大数字
COMP.bignum = (ctx, n, b) => {
  const P = ctx.pal || C;
  const vh = b.h * (n.label ? 0.6 : 1);
  txt(ctx, b.x, b.y, b.w, vh, n.value, { sz: n.sz || 28, b: true, color: n.color === 'blue' ? P.dblue : n.color === 'green' ? C.green : n.color === 'gray' || n.color === 'black' ? P.text : P.red, align: 'ctr', anchor: 'b', min: 16 });
  if (n.label) txt(ctx, b.x, b.y + vh, b.w, b.h - vh, n.label, { sz: 12, align: 'ctr', anchor: 't' });
};

// 胶囊标签
COMP.tag = (ctx, n, b) => {
  ctx.motifs.add('pill'); const h = Math.min(b.h, 28), w = Math.min(b.w, textW(plain(n.t), 14, true) + 40);
  const P = ctx.pal || C;
  const g = n.color === 'gold' || n.color === 'gray' ? GRAD.pillG : n.color === 'red' ? (P.custom ? P.red : GRAD.pillR) : (P.custom ? P.dblue : GRAD.pillB);
  sp(ctx, { name: '胶囊标签', x: b.x + (n.align === 'left' ? 0 : (b.w - w) / 2), y: b.y + (b.h - h) / 2, w, h, geom: 'roundRect', adj: [50000], fill: g, line: 'none', shadow: true, paras: [{ runs: parseRuns(n.t, { color: C.white, b: true }), align: 'ctr' }], sz: 14, anchor: 'ctr', wrap: 'none' });
};

// 时间轴：nodes [{label, t}]
COMP.timeline = (ctx, n, b) => {
  const P = ctx.pal || C;
  const N = n.nodes || [], k = N.length; if (!k) return; ctx.motifs.add('timeline');
  const ay = b.y + Math.min(48, b.h * 0.42), cw = b.w / k;
  sp(ctx, { name: '时间轴', x: b.x, y: ay - 5, w: b.w, h: 10, geom: 'rightArrow', adj: [60000, 120000], fill: { stops: [[0, 'F2F2F2'], [100, 'A6A6A6']], ang: 0 }, line: 'none' });
  N.forEach((o, i) => {
    const cx = b.x + cw * (i + 0.5); const now = idxOf(n.now) === i;
    sp(ctx, { name: '节点标签', x: cx - 34, y: ay - 40, w: 68, h: 24, geom: 'roundRect', adj: [50000], fill: now ? (P.custom ? P.red : GRAD.pillR) : (P.custom ? P.dblue : GRAD.pillB), line: 'none', paras: [{ runs: [{ t: o.label, color: C.white, b: true }], align: 'ctr' }], sz: 13, anchor: 'ctr', wrap: 'none' });
    lineSeg(ctx, cx, ay - 16, cx, ay - 4, { color: now ? P.red : P.dblue, w: 1 });
    sp(ctx, { name: '节点', x: cx - 6, y: ay - 6, w: 12, h: 12, geom: 'ellipse', fill: P.red, line: { color: C.white, w: 1.5 } });
    if (o.t) txt(ctx, cx - cw / 2 + 6, ay + 12, cw - 12, b.y + b.h - ay - 12, o.t, { sz: 12, align: 'ctr', anchor: 't' });
  });
};

// 路线格：cols 阶段名；rows [{head, cells[]}]；now 高亮列；cells 可写 "**标题**\n说明"，以 ★ 开头标重点
COMP.grid = (ctx, n, b) => {
  const P = ctx.pal || C;
  const cols = Array.isArray(n.cols) ? n.cols : [], rows = Array.isArray(n.rows) ? n.rows : [], hw = num(n.headW, 86), gap = 6;
  if (!cols.length) return;
  const cx0 = b.x + hw + gap, cwAll = Math.max(10, b.w - hw - gap);
  COMP.chevrons(ctx, { items: cols, now: n.nowHead ? n.now : undefined, color: n.color }, { x: cx0, y: b.y, w: cwAll, h: 34 });
  let y = b.y + 34 + gap;
  if (n.sub) { const cw = cwAll / cols.length; n.sub.forEach((s, i) => txt(ctx, cx0 + i * cw, y, cw, 26, s, { sz: 16, b: true, color: P.red, align: 'ctr' })); y += 30; }
  const rh = (b.y + b.h - y - gap * (rows.length - 1)) / (rows.length || 1), cw = (cwAll - gap * (cols.length - 1)) / cols.length;
  rows.forEach((r, i) => {
    const ry = y + i * (rh + gap);
    sp(ctx, { name: '行标题', x: b.x, y: ry, w: hw, h: rh, fill: P.custom ? P.head : 'none', line: P.custom ? 'none' : { color: P.red, w: 1 }, paras: [{ runs: [{ t: r.head, color: P.red, b: true }], align: 'ctr' }], sz: 16, anchor: 'ctr' });
    (r.cells || []).forEach((c, j) => {
      const x = cx0 + j * (cw + gap), star = /^★/.test(c), s = star ? c.slice(1).trim() : c; checkEnd(ctx, s);
      // 格子不垫浅色底：普通格细灰框，当前阶段深蓝框；自带主题（尤其深色底）时保留卡片底，字色跟调色板
      sp(ctx, { name: '格', x, y: ry, w: cw, h: rh, fill: P.custom ? P.soft : 'none', line: j === idxOf(n.now) ? { color: P.dark ? P.red : P.dblue, w: 1.25 } : P.custom ? 'none' : { color: P.line, w: 0.75 } });
      const segs = s.split('\n'), paras = segs.map((t, q) => ({ t, b: q === 0 && segs.length > 1 }));
      const sz = fitSize(paras, cw - 24, rh - 8, 14, { bullet: 'none', gapPt: 3 }); ctx.sizes.push(sz); ctx.chars += plain(s).length;

      sp(ctx, { name: '格内文字', x: x + 12, y: ry + 4, w: cw - 24, h: rh - 8, paras: segs.map((t, q) => ({ runs: (q === 0 && star ? [{ t: '★ ', color: P.red, b: true }] : []).concat(parseRuns(t, q === 0 && segs.length > 1 ? { b: true, color: P.text } : { color: segs.length > 1 ? (P.dark ? P.gray : '595959') : P.text }, P)), sz: q === 0 ? sz : Math.max(10, sz - 2), before: q ? 4 : 0 })), sz, anchor: 'ctr' });
    });
  });
};

// 折线图（形状画的）：series [{name, color, points[]}]，xlabels[]
COMP.curve = (ctx, n, b) => {
  const S = (Array.isArray(n.series) ? n.series : []).filter(s => s && Array.isArray(s.points) && s.points.some(v => Number.isFinite(Number(v)))), xl = Array.isArray(n.xlabels) ? n.xlabels : [];
  if (!S.length) return;
  const titleH = n.title ? 20 : 0; if (n.title) txt(ctx, b.x, b.y, b.w, 18, n.title, { sz: 12, b: true, align: 'ctr' });
  const noTicks = n.ticks === false;
  const L = 38, B = 22, T = 8 + titleH, R = 10, px = b.x + L, py = b.y + T, pw = Math.max(10, b.w - L - R), ph = Math.max(10, b.h - T - B);
  const all = [].concat.apply([], S.map(s => s.points.map(v => num(v, 0)))); let lo = n.min != null ? num(n.min, 0) : Math.min.apply(null, all), hi = n.max != null ? num(n.max, 1) : Math.max.apply(null, all);
  if (hi <= lo) hi = lo + 1; const pad = (hi - lo) * 0.08; if (n.min == null) lo -= pad; if (n.max == null) hi += pad;
  const ticks = 4;
  const span = hi - lo, dec = span >= 20 ? 0 : span >= 2 ? 1 : 2;
  // ticks:false 只画横轴底线，不画网格和刻度数字（示意走势、不便写真实数字时用）
  for (let i = 0; i <= ticks; i++) { const yy = py + ph - ph * i / ticks; if (noTicks && i) continue; lineSeg(ctx, px, yy, px + pw, yy, { color: i ? 'E7E6E6' : '7F7F7F', w: i ? 0.5 : 1 }); const v = lo + span * i / ticks; if (!noTicks) txt(ctx, b.x - 6, yy - 8, L - 2, 16, v.toFixed(dec) + (n.unit || ''), { sz: 10, color: C.gray, align: 'r', fit: false, box: { wrap: 'none' } }); }
  lineSeg(ctx, px, py, px, py + ph, { color: '7F7F7F', w: 1 });
  const np = Math.max.apply(null, S.map(s => s.points.length)); const X = i => px + (np > 1 ? pw * i / (np - 1) : pw / 2), Y = v => py + ph - (num(v, lo) - lo) / (hi - lo) * ph;
  xl.forEach((s, i) => txt(ctx, X(i) - 40, py + ph + 3, 80, 16, s, { sz: 10, color: C.gray, align: 'ctr', fit: false }));
  const P = ctx.pal || C;
  const pal = { red: P.red, blue: '2E75B6', gray: '7F7F7F', orange: C.orange, green: C.green };
  S.forEach((s, si) => {
    const col = pal[s.color] || safeHex(s.color, ['2E75B6', P.red, '7F7F7F'][si % 3]);
    const pts = s.points.map(v => num(v, lo));
    const d = pts.map((v, i) => `<a:${i ? 'lnTo' : 'moveTo'}><a:pt x="${Math.round((X(i) - px) / pw * 10000)}" y="${Math.round((Y(v) - py) / ph * 10000)}"/></a:${i ? 'lnTo' : 'moveTo'}>`).join('');
    sp(ctx, { name: '曲线 ' + (s.name || ''), x: px, y: py, w: pw, h: ph, path: { w: 10000, h: 10000, d, nofill: true }, fill: 'none', line: { color: col, w: s.w || 2, join: 'round', dash: s.dash } });
    if (s.dots !== false && pts.length <= 12) pts.forEach((v, i) => sp(ctx, { name: '点', x: X(i) - 3.5, y: Y(v) - 3.5, w: 7, h: 7, geom: 'ellipse', fill: col, line: { color: C.white, w: 0.75 } }));
    if (s.name) txt(ctx, px + pw - 150, Y(pts[pts.length - 1]) - 22, 150, 18, s.name, { sz: 11, b: true, color: col, align: 'r', fit: false });
    if (s.labels) pts.forEach((v, i) => s.labels[i] && txt(ctx, X(i) - 40, Y(v) - 22, 80, 16, s.labels[i], { sz: 10, b: true, color: col, align: 'ctr', fit: false }));
  });
  if (n.callouts != null) curveCallouts(ctx, n, S, X, Y, b, { x: px, y: py, w: pw, h: ph, lo, titleH });
};

// ---------- 研发图形（2026-12-12）：漏斗、台阶、二维坐标区、竖向时间轴；曲线说明框；流程链调换弯箭头 ----------
// 页面说明写错时直接报人话错误（ppt_make 会把它回给 AI 改），不生成坏文件
function bad(msg) { const err = new Error(msg); err.human = true; throw err; }
// 条目统一成 {t, ...}：字符串、数字或带 t 的对象
// mode：'loose' 条目可以不写 t（气泡）；'label' 条目可以只写 label（竖向时间轴）；其余组件必须写 t
function itemsOf(raw, what, field, minN, mode) {
  if (!Array.isArray(raw)) bad(`${what} 的 ${field} 要写成数组，例如 ["第一项","第二项"]`);
  const txt = v => typeof v === 'string' || typeof v === 'number';
  const out = raw.map((s, i) => {
    if (txt(s)) return { t: String(s) };
    if (s && typeof s === 'object' && !Array.isArray(s) && (txt(s.t) || (mode === 'label' && txt(s.label)) || (mode === 'loose' && s.t == null))) return Object.assign({}, s, { t: s.t != null ? String(s.t) : '' });
    return bad(`${what} 的 ${field} 第 ${i + 1} 项要写成文字或 {"t":"文字"}${s && typeof s === 'object' && s.label != null ? '（文字放在 t 里，不用 label）' : ''}`);
  });
  if (out.length < minN) bad(`${what} 的 ${field} 至少要 ${minN} 项（现在 ${out.length} 项）`);
  return out;
}
// 序号只认非负整数（或纯数字字符串）；空串、布尔、数组、小数一律不认
function idxOf(v) {
  if (typeof v === 'number') return Number.isInteger(v) && v >= 0 ? v : NaN;
  if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) return Number(v);
  return NaN;
}
function nowOf(n, k, what) {
  if (n.now == null) return -1;
  const v = idxOf(n.now);
  if (!(v >= 0 && v < k)) bad(`${what} 的 now 是当前项的序号，从 0 数到 ${k - 1}（现在是 ${JSON.stringify(n.now)}）`);
  return v;
}
// 带自动缩字的文字框：首段按 o.b 加粗，其余段用 o.subColor；放不下时缩字，缩到最小仍放不下就提醒
function fitText(ctx, x, y, w, h, strs, o) {
  o = o || {}; const P = ctx.pal || C;
  strs = strs.filter(s => s != null && String(s) !== '').map(String);
  if (!strs.length || w <= 4 || h <= 4) return null;
  const paras = strs.map((t, i) => ({ t, b: i === 0 ? !!o.b : !!o.b2 }));
  const opt = { bullet: 'none', min: o.min || 10, gapPt: 2 };
  const sz = fitSize(paras, w, h, o.sz || 14, opt);
  ctx.sizes.push(sz); ctx.chars += strs.reduce((a, s) => a + plain(s).length, 0);
  if (parasH(paras, w, sz, opt) > h + 4) ctx.warn.push(`${o.what || '文字'}放不下（已缩到 ${sz}pt）：「${plain(strs[0]).slice(0, 14)}…」，请缩短`);
  strs.forEach(s => checkEnd(ctx, s));
  const ps = strs.map((t, i) => ({ runs: parseRuns(t, { color: i ? (o.subColor || o.color) : o.color, b: i ? !!o.b2 : !!o.b }, P), align: o.align || 'l', before: i ? 2 : 0 }));
  return sp(ctx, { name: o.name || '文字', x, y, w, h, paras: ps, sz, anchor: o.anchor || 'ctr', ins: [0, 0, 0, 0] });
}
const boxHit = (a, c, m = 0) => a.x < c.x + c.w + m && c.x < a.x + a.w + m && a.y < c.y + c.h + m && c.y < a.y + a.h + m;
const boxIn = (a, c) => a.x >= c.x - 0.5 && a.y >= c.y - 0.5 && a.x + a.w <= c.x + c.w + 0.5 && a.y + a.h <= c.y + c.h + 0.5;
function segHitsBox(x1, y1, x2, y2, r) {
  for (let t = 0; t <= 1.0001; t += 0.05) { const x = x1 + (x2 - x1) * t, y = y1 + (y2 - y1) * t; if (x > r.x && x < r.x + r.w && y > r.y && y < r.y + r.h) return true; }
  return false;
}
// 曲线说明框：callouts [{at, t, series, hl}]。贴在节点旁，带短引线；在 8 个方位、3 档距离里挑不出界、不压别的说明框和曲线点、少压曲线的位置
function curveCallouts(ctx, n, S, X, Y, b, plot) {
  const P = ctx.pal || C;
  const list = itemsOf(n.callouts, '曲线 curve', 'callouts', 1);
  // 可放说明框的区域：曲线组件内、标题以下、横轴以上
  const top = b.y + plot.titleH + 2, area = { x: b.x + 2, y: top, w: Math.max(0, b.w - 4), h: Math.max(0, plot.y + plot.h - 4 - top) };
  const lo = plot.lo, sz0 = Math.max(10, Math.min(20, num(n.calloutSz, 11))), maxW = Math.min(190, Math.max(80, b.w * 0.24));
  const placed = [], dots = [], segs = [];
  // 缺测点与曲线本身一样按纵轴下限 lo 画
  S.forEach(s => s.points.forEach((v, i) => dots.push({ x: X(i) - 4, y: Y(num(v, lo)) - 4, w: 8, h: 8 })));
  S.forEach(s => { for (let i = 1; i < s.points.length; i++) segs.push([X(i - 1), Y(num(s.points[i - 1], lo)), X(i), Y(num(s.points[i], lo))]); });
  list.forEach((c, ci) => {
    const si = c.series == null ? 0 : idxOf(c.series), s = S[si];
    if (!s) bad(`曲线 curve 的 callouts 第 ${ci + 1} 个：series 是第几条曲线，从 0 数到 ${S.length - 1}`);
    const at = idxOf(c.at);
    if (!(at >= 0 && at < s.points.length)) bad(`曲线 curve 的 callouts 第 ${ci + 1} 个：at 是贴在第几个点，从 0 数到 ${s.points.length - 1}（现在是 ${JSON.stringify(c.at)}）`);
    const strs = String(c.t).split('\n');
    const px = X(at), py = Y(num(s.points[at], lo));
    const widest = Math.max(...strs.map((t, i) => textW(plain(t), sz0, i === 0)));
    // 宽高都不超过可放区域；文字装不下时交给 fitText 缩字并提醒
    const w = Math.max(24, Math.min(maxW, area.w, widest + 14)), h = Math.max(20, Math.min(area.h, parasH(strs.map((t, i) => ({ t, b: i === 0 })), w - 12, sz0, { bullet: 'none', gapPt: 2 }) + 8));
    let best = null;
    for (const g of [14, 26, 40]) {
      const cand = [[0, -1], [1, -1], [-1, -1], [0, 1], [1, 1], [-1, 1], [1, 0], [-1, 0]].map(([dx, dy], k) => {
        const cx = px + dx * (g + (dx ? w / 2 : 0)) * (dy ? 0.6 : 1), cy = py + dy * (g + (dy ? h / 2 : 0));
        return { x: cx - w / 2, y: cy - h / 2, w, h, k };
      });
      for (const r of cand) {
        if (!boxIn(r, area)) continue;
        let cost = r.k * 0.1 + g * 0.01;
        if (placed.some(q => boxHit(r, q, 4))) cost += 100;
        if (dots.some(d => boxHit(r, d, 2))) cost += 50;
        cost += segs.filter(([a, b2, c2, d]) => segHitsBox(a, b2, c2, d, r)).length * 5;
        if (!best || cost < best.cost) best = Object.assign({ cost }, r);
      }
      if (best && best.cost < 5) break;
    }
    if (!best) best = { x: Math.max(area.x, Math.min(area.x + area.w - w, px - w / 2)), y: Math.max(area.y, Math.min(area.y + area.h - h, py - 14 - h)), w, h, cost: 999 };
    if (best.cost >= 50) ctx.warn.push(`曲线说明框「${plain(strs[0]).slice(0, 10)}」周围太挤，压到了别的说明框或曲线点，请缩短文字或减少说明框`);
    placed.push(best);
    // 引线：从节点连到说明框边上最近的点
    const ex = Math.max(best.x, Math.min(best.x + best.w, px)), ey = Math.max(best.y, Math.min(best.y + best.h, py));
    lineSeg(ctx, px, py, ex, ey, { color: P.gray, w: 0.75 });
    sp(ctx, { name: '说明框', x: best.x, y: best.y, w: best.w, h: best.h, fill: P.bg || C.white, line: { color: c.hl ? P.red : P.line, w: c.hl ? 1.25 : 0.75 } });
    fitText(ctx, best.x + 6, best.y + 3, best.w - 12, best.h - 6, strs, { sz: sz0, b: true, color: c.hl ? P.red : P.text, subColor: P.text, align: 'l', what: '说明框', name: '说明文字' });
  });
}

// 漏斗：items [{t, sub, note, hl}] 自上而下逐层收窄；每层用预设「梯形」上下翻转画出，文字单独一个文字框（避免翻转带出倒字）
COMP.funnel = (ctx, n, b) => {
  const P = ctx.pal || C;
  const it = itemsOf(n.items, '漏斗 funnel', 'items', 2), k = it.length;
  const hasNote = it.some(o => o.note);
  const fw = hasNote ? b.w * Math.max(0.3, Math.min(0.8, num(n.funnelW, 0.5))) : b.w;
  const neck = Math.max(0.12, Math.min(0.9, num(n.neck, 0.3))), gap = 4, lh = (b.h - gap * (k - 1)) / k;
  if (lh < 18) bad(`漏斗 funnel 有 ${k} 层，每层只剩 ${Math.round(lh)}px 高，请减少层数或给它更多高度`);
  if (hasNote && !(b.w - fw - 18 >= 40)) bad(`漏斗 funnel 带旁注时太窄：旁注只剩 ${Math.round(b.w - fw - 18)}px 宽，请给它更多宽度、调小 funnelW 或去掉 note`);
  const cx = b.x + fw / 2, wAt = y => fw - fw * (1 - neck) * (y - b.y) / b.h;
  it.forEach((o, i) => {
    const y = b.y + i * (lh + gap), wt = wAt(y), wb = wAt(y + lh), inset = (wt - wb) / 2;
    sp(ctx, { name: '漏斗层', x: cx - wt / 2, y, w: wt, h: lh, geom: 'trapezoid', adj: [Math.round(inset / Math.min(wt, lh) * 100000)], flipV: true, fill: o.hl ? P.red : P.dblue, line: 'none' });
    fitText(ctx, cx - wb / 2 + 4, y + 2, wb - 8, lh - 4, [o.t, o.sub], { sz: n.sz || 16, b: true, color: C.white, subColor: C.white, align: 'ctr', what: '漏斗层', name: '漏斗层文字' });
    if (o.note) {
      const nx = b.x + fw + 18;
      lineSeg(ctx, cx + (wt + wb) / 4 + 4, y + lh / 2, nx - 4, y + lh / 2, { color: P.gray, w: 0.75, dash: 'dash' });
      fitText(ctx, nx, y, b.x + b.w - nx, lh, String(o.note).split('\n'), { sz: n.noteSz || 14, b: !!o.hl, color: o.hl ? P.red : P.text, subColor: P.gray, align: 'l', what: '漏斗说明', name: '漏斗说明' });
    }
  });
};

// 台阶：items [{t, sub, hl}] 从左到右逐级升高；now 当前级（之前实心深蓝、当前强调色、之后虚线框）；上方一条带箭头的连线标出上升方向
COMP.steps = (ctx, n, b) => {
  const P = ctx.pal || C;
  const it = itemsOf(n.items, '台阶 steps', 'items', 2), k = it.length, now = nowOf(n, k, '台阶 steps');
  const gap = Math.max(0, num(n.gap, 6)), cw = (b.w - gap * (k - 1)) / k;
  if (!(cw >= 40)) bad(`台阶 steps 有 ${k} 级，每级只剩 ${Math.round(cw)}px 宽，请减少级数或给它更多宽度`);
  const conn = n.connect !== false, mr = Math.max(0.15, Math.min(0.9, num(n.minH, 0.35)));
  // 连线经过各级左上角上方 14px，终点在最高一级顶边中点上方：按坡度留出顶部空间，箭头不出界
  const q = (1 - mr) / (k - 1) * cw / (2 * (cw + gap)), top = conn ? (18 + b.h * q) / (1 + q) : 0;
  const maxH = b.h - top, minH = maxH * mr;
  if (!(minH >= 40)) bad(`台阶 steps 太矮（最低一级只有 ${Math.round(minH)}px），请给它更多高度`);
  const corner = [];
  it.forEach((o, i) => {
    const h = minH + (maxH - minH) * i / (k - 1), x = b.x + i * (cw + gap), y = b.y + b.h - h;
    const future = now >= 0 && i > now, cur = i === now || (now < 0 && o.hl);
    sp(ctx, { name: '台阶', x, y, w: cw, h, fill: future ? 'none' : cur ? P.red : P.dblue, line: future ? { color: P.dblue, w: 1.25, dash: 'dash' } : 'none' });
    const fg = future ? P.dblue : C.white;
    fitText(ctx, x + 8, y + 6, cw - 16, Math.max(30, Math.min(h - 12, minH - 12)), [o.t, o.sub], { sz: n.sz || 16, b: true, color: fg, subColor: fg, align: 'l', anchor: 't', what: '台阶', name: '台阶文字' });
    corner.push({ x, y });
  });
  if (conn) {
    const s = (corner[1].y - corner[0].y) / (cw + gap), yAt = x => corner[0].y - 14 + s * (x - corner[0].x);
    const x1 = corner[0].x + cw * 0.15, x2 = corner[k - 1].x + cw * 0.5;
    lineSeg(ctx, x1, yAt(x1), x2, yAt(x2), { color: P.red, w: 1.75, tail: 'triangle' });
  }
};

// 二维坐标区：两条带箭头的轴和轴名；可选四象限（quads 按 左上、右上、左下、右下）和气泡 bubbles [{x, y, t, size, hl}]，x、y 取 0–1
COMP.quadrant = (ctx, n, b) => {
  const P = ctx.pal || C;
  const quads = n.quads == null ? null : itemsOf(n.quads, '二维坐标区 quadrant', 'quads', 4);
  if (quads && quads.length !== 4) bad('二维坐标区 quadrant 的 quads 要正好 4 个，顺序是 左上、右上、左下、右下');
  const bubbles = n.bubbles == null ? [] : itemsOf(n.bubbles, '二维坐标区 quadrant', 'bubbles', 0, 'loose');
  bubbles.forEach((o, i) => ['x', 'y'].forEach(key => {
    const v = o[key];
    if (typeof v !== 'number' || !(v >= 0 && v <= 1)) bad(`二维坐标区 quadrant 的第 ${i + 1} 个气泡：${key} 要写 0–1 之间的数（0 在${key === 'x' ? '最左' : '最下'}，1 在${key === 'x' ? '最右' : '最上'}），现在是 ${JSON.stringify(v)}`);
  }));
  const pa = { x: b.x + 6, y: b.y + 24, w: b.w - 12, h: b.h - 24 - 22 };
  if (pa.w < 80 || pa.h < 60) bad('二维坐标区 quadrant 太小，请给它至少 100×110px 的位置');
  const ox = pa.x, oy = pa.y + pa.h;
  if (quads && n.split !== false) {
    const mx = pa.x + pa.w / 2, my = pa.y + pa.h / 2;
    lineSeg(ctx, mx, pa.y + 4, mx, oy, { color: P.gray, w: 1, dash: 'dash' });
    lineSeg(ctx, ox, my, pa.x + pa.w - 8, my, { color: P.gray, w: 1, dash: 'dash' });
  }
  lineSeg(ctx, ox, oy, pa.x + pa.w, oy, { color: P.text, w: 1.25, tail: 'triangle' });
  lineSeg(ctx, ox, oy, ox, pa.y, { color: P.text, w: 1.25, tail: 'triangle' });
  const axW = Math.min(pa.w * 0.6, 320);
  if (n.y) fitText(ctx, ox + 8, b.y, axW, 20, [n.y], { sz: 12, b: true, color: P.text, align: 'l', what: '纵轴名', name: '纵轴名' });
  if (n.x) fitText(ctx, pa.x + pa.w - axW, oy + 3, axW, 18, [n.x], { sz: 12, b: true, color: P.text, align: 'r', what: '横轴名', name: '横轴名' });
  const taken = [];
  if (quads) {
    const qw = pa.w / 2 - 24, qh = Math.min(pa.h / 2 - 14, Math.max(40, pa.h * 0.22));
    quads.forEach((o, i) => {
      const right = i % 2 === 1, low = i >= 2;
      const x = right ? pa.x + pa.w / 2 + 12 : pa.x + 12, y = low ? oy - 8 - qh : pa.y + 8;
      fitText(ctx, x, y, qw, qh, [o.t, o.sub], { sz: n.sz || 14, b: true, color: o.hl ? P.red : P.dblue, subColor: P.text, align: right ? 'r' : 'l', anchor: low ? 'b' : 't', what: '象限名', name: '象限名' });
      // 只把实际有字的那几行算作占位，气泡标签避开它们
      const sz = fitSize([o.t, o.sub].filter(Boolean).map(t => ({ t, b: true })), qw, qh, n.sz || 14, { bullet: 'none', gapPt: 2 });
      const th = Math.min(qh, parasH([o.t, o.sub].filter(Boolean).map(t => ({ t, b: true })), qw, sz, { bullet: 'none', gapPt: 2 }));
      taken.push({ x, y: low ? y + qh - th : y, w: qw, h: th });
    });
  }
  bubbles.forEach(o => {
    const d = 16 + 40 * Math.max(0, Math.min(1, num(o.size, 0.4)));
    const cx = Math.max(ox + d / 2 + 3, Math.min(pa.x + pa.w - d / 2 - 10, ox + pa.w * o.x)), cy = Math.max(pa.y + d / 2 + 6, Math.min(oy - d / 2 - 3, oy - pa.h * o.y));
    sp(ctx, { name: '气泡', x: cx - d / 2, y: cy - d / 2, w: d, h: d, geom: 'ellipse', fill: { color: o.hl ? P.red : P.dblue, alpha: 80 }, line: { color: P.bg || C.white, w: 1 } });
    taken.push({ x: cx - d / 2, y: cy - d / 2, w: d, h: d });
    if (o.t) {
      const sz = 11, w = Math.min(160, Math.max(24, pa.w - 8), textW(plain(o.t), sz, true) + 6), h = 18;
      const cand = [{ x: cx + d / 2 + 4, y: cy - h / 2 }, { x: cx - d / 2 - 4 - w, y: cy - h / 2 }, { x: cx - w / 2, y: cy - d / 2 - h - 2 }, { x: cx - w / 2, y: cy + d / 2 + 2 }].map(p => Object.assign(p, { w, h }));
      let lab = cand.find(r => boxIn(r, pa) && !taken.some(t => boxHit(r, t, 1)));
      if (!lab) {
        // 四个方向都放不下：取能放进区内的那个，都不行就把右侧那个夹紧到区内；这两种都提醒
        lab = cand.find(r => boxIn(r, pa)) || Object.assign({}, cand[0], { x: Math.max(pa.x, Math.min(pa.x + pa.w - w, cand[0].x)), y: Math.max(pa.y, Math.min(pa.y + pa.h - h, cand[0].y)) });
        ctx.warn.push(`气泡标签「${plain(o.t).slice(0, 10)}」周围放不下，和别的内容挤在一起，请挪开气泡或缩短标签`);
      }
      taken.push(lab);
      fitText(ctx, lab.x, lab.y, lab.w, lab.h, [o.t], { sz, b: true, color: o.hl ? P.red : P.text, align: lab.x + lab.w <= cx - d / 2 ? 'r' : lab.x >= cx + d / 2 ? 'l' : 'ctr', what: '气泡标签', name: '气泡标签' });
    }
  });
};

// 竖向时间轴：nodes [{label, t}]，side "right"（文字都在右侧，默认）或 "both"（节点名在左、说明在右）；now 当前节点
COMP.vtimeline = (ctx, n, b) => {
  const P = ctx.pal || C;
  if (n.side != null && n.side !== 'both' && n.side !== 'right') bad('竖向时间轴 vtimeline 的 side 只能写 "right"（文字都在右）或 "both"（节点名在左、说明在右）');
  const N = itemsOf(n.nodes, '竖向时间轴 vtimeline', 'nodes', 2, 'label').map(o => (o.label == null ? { label: o.t, t: '' } : Object.assign(o, { label: String(o.label) }))), k = N.length;
  const now = nowOf(n, k, '竖向时间轴 vtimeline'), both = n.side === 'both';
  const rowH = b.h / k;
  if (rowH < 22) bad(`竖向时间轴 vtimeline 有 ${k} 个节点，每个只剩 ${Math.round(rowH)}px 高，请减少节点或给它更多高度`);
  ctx.motifs.add('timeline');
  const anyT = N.some(o => o.t);
  const lab0 = Math.min(b.w * (both ? 0.36 : anyT ? 0.3 : 0.9), Math.max(...N.map(o => textW(plain(o.label), n.sz || 14, true))) + 12);
  // 单侧时节点名从竖线右边 26px 起，宽度不超过组件右界
  const labW = both ? lab0 : Math.min(lab0, b.w - 26 - (anyT ? 48 : 0));
  const lx = both ? b.x + labW + 16 : b.x + 10;
  const tLeft = both ? lx + 16 : lx + 16 + labW + 8;
  if (!(labW >= 20) || (anyT && !(b.x + b.w - tLeft >= 40))) bad(`竖向时间轴 vtimeline 太窄（只有 ${Math.round(b.w)}px），节点名或说明放不下，请给它更多宽度`);
  const cy = i => b.y + rowH * (i + 0.5);
  lineSeg(ctx, lx, cy(0) - rowH * 0.35, lx, cy(k - 1) + rowH * 0.35, { color: P.line, w: 2 });
  N.forEach((o, i) => {
    const cur = i === now, future = now >= 0 && i > now, d = cur ? 16 : 12;
    sp(ctx, { name: '时间轴节点', x: lx - d / 2, y: cy(i) - d / 2, w: d, h: d, geom: 'ellipse', fill: future ? (P.bg || C.white) : cur ? P.red : P.dblue, line: { color: future ? P.dblue : (P.bg || C.white), w: future ? 1.25 : 1.5 } });
    const lab = both ? { x: b.x, align: 'r' } : { x: lx + 16, align: 'l' };
    fitText(ctx, lab.x, cy(i) - rowH / 2 + 2, labW, rowH - 4, [o.label], { sz: n.sz || 14, b: true, color: cur ? P.red : P.text, align: lab.align, what: '时间轴节点名', name: '节点名' });
    if (o.t) {
      const tx = tLeft;
      fitText(ctx, tx, cy(i) - rowH / 2 + 2, b.x + b.w - tx, rowH - 4, String(o.t).split('\n'), { sz: n.sz || 14, color: P.text, subColor: P.gray, align: 'l', what: '时间轴说明', name: '节点说明' });
    }
  });
};

// 空白占位
COMP.gap = () => {};

// ---------- 审美体检：调色板外颜色、文字下浅色底、交付时没贴图的图位 ----------
function auditStyle(ctx) {
  // 空图位提醒给用户看（notices），不放进 warnings：warnings 会回给 AI 自动修改，AI 会为消提醒删掉图位，用户就没处填图了
  if (ctx.hiddenSlots.length) {
    const ls = [...new Set(ctx.hiddenSlots)];
    ctx.notices.push(`还有 ${ctx.hiddenSlots.length} 处图位没贴图（${ls.slice(0, 3).join('、')}${ls.length > 3 ? '等' : ''}），交付文件里已去掉空图框、按剩余内容排版；要放图请在「待贴图位」填入本机图片`);
  }
  if (!ctx.audit) return; // 页面说明自带配色主题时按用户的主题来，不做调色板检查
  const odd = new Set();
  ctx.out.forEach((x, i) => {
    if (ctx.matIdx.has(i)) return; // 团队素材自带的颜色不算
    for (const m of x.matchAll(/srgbClr val="([0-9A-Fa-f]{6})"/g)) { const h = m[1].toUpperCase(); if (colorFamily(h) === 'other') odd.add(h); }
  });
  if (odd.size) {
    const list = [...odd].slice(0, 4).map(h => `${COLOR_NAME(h)} #${h}`).join('、');
    ctx.warn.push(`用了调色板以外的颜色（${list}${odd.size > 4 ? '等' : ''}），汇报页只用红（结论、关键数字）、深蓝（对照、变化）、黑灰（结构）三类颜色`);
  }
  const inside = (t, f) => { const cx = t.x + t.w / 2, cy = t.y + t.h / 2; return cx > f.x && cx < f.x + f.w && cy > f.y && cy < f.y + f.h; };
  // 放行名单里的样式只跳过它自己的浅色底；它若落在别的浅色底上照报
  const hit = ctx.audit.texts.filter(t => (t.light && !(t.pass && AUDIT_PASS.has(t.pass))) || ctx.audit.fills.some(f => inside(t, f)));
  if (hit.length) {
    const sample = hit[0].words.replace(/\s+/g, '').slice(0, 10);
    ctx.warn.push(`有 ${hit.length} 处文字下面垫了浅色底（如「${sample}」），文字下不垫底色：面板和卡片改成细线框（frame 写 "line"）或去掉底色`);
  }
}

// ---------- 整页 ----------
// teamRoof、teamBand：build() 读好的两个布尔开关（屋顶栏头、两端渐隐栏头用团队素材款），不传就是原来的画法
function buildSlide(spec, opts, cap, teamRoof = false, teamBand = false) {
  const pal = resolveTheme(spec);
  const ctx = { pal, bodyCap: cap, bodyFits: [], id: 2, out: [], media: [], warn: [], sizes: [], motifs: new Set(), hl: 0, chars: 0, images: 0, slots: [], hiddenSlots: [], notices: [], usedMaterials: [], matIdx: new Set(), materials: opts.materials, allowedImageDirs: opts.allowedImageDirs, resolveImagePath: opts.resolveImagePath,
    delivery: !!opts.delivery, audit: pal.custom ? null : { texts: [], fills: [] }, teamRoof: teamRoof === true, teamBand: teamBand === true };
  const M = 30; let y = 14;
  const title = spec.title || '';
  if (!title) ctx.warn.push('缺标题');
  if (/[。；;，,、！!]\s*$/.test(title)) ctx.warn.push('标题末尾有标点');
  const isCover = spec.layout === 'cover';
  if (isCover) {
    // 封面/过渡页模式（仅在 spec.layout === 'cover' 时触发，不影响默认汇报页）：无顶部红线，大标题 + 副标题 + 落款 + 可选插图/体块
    const body = spec.body || (spec.col ? { col: spec.col } : spec.row ? { row: spec.row } : null);
    const hasBody = !!body;
    const align = spec.align === 'left' ? 'l' : 'ctr';
    const cx = hasBody ? 64 : 110;
    const cw = hasBody ? 620 : W - 220;
    const ty = hasBody ? 160 : 210;
    // 装饰主色竖条或短横条
    if (spec.accentBar !== false) {
      if (align === 'l' || hasBody) sp(ctx, { name: '主色装饰条', x: cx - 22, y: ty + 6, w: 8, h: 120, fill: pal.red, line: 'none' });
      else sp(ctx, { name: '主色装饰条', x: (W - 96) / 2, y: ty - 34, w: 96, h: 6, fill: pal.red, line: 'none' });
    }
    const titleSz = spec.titleSz || (title.length > 22 ? 32 : 40);
    txt(ctx, cx, ty, cw, 110, title, { sz: titleSz, b: true, color: spec.titleStyle === 'accent' ? pal.red : pal.text, align: hasBody ? 'l' : align, anchor: 'ctr', name: '封面标题' });
    ctx.chars += plain(title).length;
    let ny = ty + 124;
    if (spec.subtitle) {
      txt(ctx, cx, ny, cw, 64, spec.subtitle, { sz: 20, color: pal.gray, align: hasBody ? 'l' : align, anchor: 't', name: '封面副标题' });
      ctx.chars += plain(spec.subtitle).length;
      ny += 74;
    }
    if (spec.meta) {
      const metas = Array.isArray(spec.meta) ? spec.meta : [spec.meta];
      txt(ctx, cx, Math.max(ny + 24, H - 120), cw, 66, metas, { sz: 14, color: pal.gray, align: hasBody ? 'l' : align, anchor: 't', name: '落款信息' });
      ctx.chars += metas.reduce((a, s) => a + plain(s).length, 0);
    }
    if (hasBody) {
      layout(ctx, body, { x: cx + cw + 36, y: 110, w: W - (cx + cw + 36) - 56, h: H - 220 });
    }
  } else {
    const hasTabs = Array.isArray(spec.tabs?.items) && spec.tabs.items.length > 0;
    const tabsW = hasTabs ? Math.min(420, spec.tabs.items.length * 92) : 0;
    const tw = W - 2 * M - tabsW - (tabsW ? 12 : 0);
    let tsz = 28; while (tsz > 20 && textW(title, tsz, true) > tw) tsz -= 2;
    if (textW(title, tsz, true) > tw) ctx.warn.push(`标题一行放不下（${title.length} 字），请缩短`);
    // 标题：默认 split（黑色定位语：主题强调色结论）；支持 bar（左竖条+黑色大标题）、plain / dark（单色正文）、accent / red（单色强调）
    const ts = spec.titleStyle || 'split';
    const isBarTitle = ts === 'bar';
    const titleX = isBarTitle ? M + 14 : M;
    const titleW = isBarTitle ? tw - 14 : tw;
    if (isBarTitle) sp(ctx, { name: '标题竖条', x: M, y: y + 8, w: 6, h: 34, fill: pal.red, line: 'none' });
    const ci = title.search(/[:：]/);
    const runs = (ts === 'plain' || ts === 'dark' || isBarTitle)
      ? [{ t: title, color: pal.text, b: true }]
      : (ts === 'split' && ci > 0 && ci < title.length - 1)
        ? [{ t: title.slice(0, ci + 1), color: pal.text, b: true }, { t: title.slice(ci + 1), color: pal.red, b: true }]
        : [{ t: title, color: pal.red, b: true }];
    sp(ctx, { name: '标题', x: titleX, y, w: titleW, h: 50, paras: [{ runs, align: 'l' }], sz: tsz, anchor: 'ctr', wrap: 'none' });
    if (hasTabs) {
      const it = spec.tabs.items, w = tabsW / it.length;
      it.forEach((s, i) => { const cur = i === spec.tabs.cur; sp(ctx, { name: '章节页签', x: W - M - tabsW + i * w, y: y + 12, w: w - 4, h: 24, fill: cur ? pal.red : (pal.custom ? pal.head : 'none'), line: cur || pal.custom ? 'none' : { color: pal.line, w: 0.75 }, paras: [{ runs: [{ t: s, color: cur ? C.white : pal.gray, b: cur }], align: 'ctr' }], sz: 11, anchor: 'ctr', wrap: 'none' }); });
    }
    y += 54;
    if (spec.rule !== false) {
      const lightRule = spec.rule === 'light' || isBarTitle;
      lineSeg(ctx, M, y, W - M, y, { color: lightRule ? 'E2E6EC' : pal.red, w: lightRule ? 0.75 : 1.5 });
    }
    y += 10;
    let bottom = H - 14;
    if (spec.footer) {
      const f = spec.footer === true ? {} : spec.footer;
      txt(ctx, M, H - 24, 500, 16, `${f.page != null ? f.page + '    ' : ''}${f.text || ''}`, { sz: 10, color: pal.gray, fit: false, name: '页脚' });
      bottom = H - 30;
    }
    if (spec.note) { txt(ctx, M, bottom - 16, W - 2 * M, 16, spec.note, { sz: 10, color: pal.gray, fit: false, name: '脚注' }); bottom -= 20; }
    const body = spec.body || (spec.col ? { col: spec.col } : spec.row ? { row: spec.row } : null);
    if (body) layout(ctx, body, { x: M, y, w: W - 2 * M, h: bottom - y });
  }
  // 第一遍只为量字号：正文统一到「放得下的最小字号」（不低于 12），再正式画一遍
  if (cap == null && ctx.bodyFits.length > 1) { const m = Math.max(12, Math.min.apply(null, ctx.bodyFits)); if (m < 16) return buildSlide(spec, opts, m, teamRoof, teamBand); }
  // 自查
  const small = ctx.sizes.filter(s => s <= 10).length;
  if (small > 2) ctx.warn.push(`有 ${small} 处文字被缩到 10pt，内容偏多，建议删字或拆页`);
  if (ctx.hl > 4) ctx.warn.push(`强调指标条 ${ctx.hl} 处，建议不超过 3–4 处`);
  auditStyle(ctx);
  const mot = [...new Set([...ctx.motifs].filter(m => !['num', 'bar', 'line', 'left', 'gray', 'curveArrow', 'target', 'formulaBox'].includes(m)).map(m => m.replace(/-.*/, '')))];
  if (mot.length > 3) ctx.warn.push(`一页用了 ${mot.length} 种装饰母题（${mot.join('、')}），建议 1–2 种`);
  const bgXml = pal.custom && pal.bg && pal.bg !== C.white
    ? `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${pal.bg}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`
    : '';
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld>${bgXml}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${ctx.out.join('')}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
  return { xml, media: ctx.media, report: { warnings: ctx.warn, chars: ctx.chars, minFont: ctx.sizes.length ? Math.min.apply(null, ctx.sizes) : null, motifs: [...ctx.motifs], imageSlots: ctx.slots, notices: ctx.notices, images: ctx.images, materials: ctx.usedMaterials } };
}

// ---------- pptx 打包 ----------
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(buf) { let c = -1; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function zip(files) {
  const parts = [], cen = []; let off = 0;
  for (const f of files) {
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8'), name = Buffer.from(f.name, 'utf8');
    const store = /\.(png|jpg|jpeg|gif)$/i.test(f.name), comp = store ? data : zlib.deflateRawSync(data, { level: 9 }), crc = crc32(data);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(store ? 0 : 8, 8); h.writeUInt16LE(0, 10); h.writeUInt16LE(0x21, 12); h.writeUInt32LE(crc, 14); h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(store ? 0 : 8, 10); c.writeUInt16LE(0, 12); c.writeUInt16LE(0x21, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(off, 42);
    parts.push(h, name, comp); cen.push(c, name); off += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(cen), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat(parts.concat([cd, end]));
}
const XH = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const THEME = `${XH}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="汇报页"><a:themeElements><a:clrScheme name="汇报页"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="C7000B"/></a:accent1><a:accent2><a:srgbClr val="2E75B6"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="7F7F7F"/></a:accent4><a:accent5><a:srgbClr val="1F4E79"/></a:accent5><a:accent6><a:srgbClr val="595959"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="汇报页"><a:majorFont><a:latin typeface="${FONT}"/><a:ea typeface="${FONT}"/><a:cs typeface="${FONT}"/></a:majorFont><a:minorFont><a:latin typeface="${FONT}"/><a:ea typeface="${FONT}"/><a:cs typeface="${FONT}"/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
const EMPTY_TREE = '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree>';

// 标准 Office OpenXML 必需外围部件（补齐母版文字样式、演示/视图/表格属性与文档属性，满足 PowerPoint 严格校验）
const OFFICE_OOXML_PARTS = Object.freeze({
  txStyles: '<p:txStyles><p:titleStyle><a:lvl1pPr algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:defRPr sz="2800" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mj-lt"/><a:ea typeface="+mj-ea"/><a:cs typeface="+mj-cs"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr marL="0" algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:defRPr sz="1600" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:defPPr><a:defRPr lang="zh-CN"/></a:defPPr><a:lvl1pPr marL="0" algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:defRPr sz="1400" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl1pPr></p:otherStyle></p:txStyles>',
  presProps: `${XH}<p:presentationPr ${NS}/>`,
  viewProps: `${XH}<p:viewPr ${NS}><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:slideViewPr><p:cSldViewPr><p:cViewPr varScale="1"><p:scale><a:sx n="100" d="100"/><a:sy n="100" d="100"/></p:scale><p:origin x="0" y="0"/></p:cViewPr></p:cSldViewPr></p:slideViewPr><p:gridSpacing cx="72008" cy="72008"/></p:viewPr>`,
  tableStyles: `${XH}<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`,
  docCore: `${XH}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>AI Hub</dc:creator><cp:revision>1</cp:revision></cp:coreProperties>`,
  docApp: `${XH}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Microsoft Office PowerPoint</Application><PresentationFormat>Widescreen</PresentationFormat></Properties>`,
  contentTypeOverrides: '<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/><Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/><Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>',
  rootRelsExtra: `<Relationship Id="rIdCore" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rIdApp" Type="${REL}/extended-properties" Target="docProps/app.xml"/>`,
  presRelsExtra: `<Relationship Id="rIdPresProps" Type="${REL}/presProps" Target="presProps.xml"/><Relationship Id="rIdViewProps" Type="${REL}/viewProps" Target="viewProps.xml"/><Relationship Id="rIdTableStyles" Type="${REL}/tableStyles" Target="tableStyles.xml"/>`,
});

// specs: 一页或多页说明；opts.materials(name) -> {xml,w,h,media}
function build(specs, opts) {
  opts = opts || {}; specs = Array.isArray(specs) ? specs : (specs.pages || [specs]);
  // 屋顶栏头团队素材款的开关：只读一次，读取出错当作没开；原来的选项对象原样往下传（不展开、不改）
  let teamRoof = false, teamBand = false;
  try { teamRoof = opts.teamRoof === true; } catch { teamRoof = false; }
  // 两端渐隐栏头团队素材款的开关：读法同上，两个开关各管各的
  try { teamBand = opts.teamBand === true; } catch { teamBand = false; }
  const files = [], reports = []; let mediaN = 0; const exts = new Set();
  let ct = '', prs = '', prels = '';
  specs.forEach((spec, i) => {
    const r = buildSlide(spec, opts, undefined, teamRoof, teamBand); const k = i + 1; let rels = `<Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`;
    let xml = r.xml;
    r.media.forEach((m, j) => { mediaN++; const fn = `image${mediaN}.${m.name.split('.').pop()}`; exts.add(fn.split('.').pop()); files.push({ name: `ppt/media/${fn}`, data: m.buf }); rels += `<Relationship Id="rIdM${j + 1}" Type="${REL}/image" Target="../media/${fn}"/>`; });
    files.push({ name: `ppt/slides/slide${k}.xml`, data: xml }, { name: `ppt/slides/_rels/slide${k}.xml.rels`, data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>` });
    ct += `<Override PartName="/ppt/slides/slide${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`;
    prs += `<p:sldId id="${255 + k}" r:id="rId${k + 2}"/>`; prels += `<Relationship Id="rId${k + 2}" Type="${REL}/slide" Target="slides/slide${k}.xml"/>`;
    reports.push(r.report);
  });
  const mime = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', emf: 'image/x-emf', wmf: 'image/x-wmf', svg: 'image/svg+xml' };
  files.unshift(
    { name: '[Content_Types].xml', data: `${XH}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${[...exts].map(x => `<Default Extension="${x}" ContentType="${mime[x] || 'application/octet-stream'}"/>`).join('')}<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>${OFFICE_OOXML_PARTS.contentTypeOverrides}${ct}</Types>` },
    { name: '_rels/.rels', data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="ppt/presentation.xml"/>${OFFICE_OOXML_PARTS.rootRelsExtra}</Relationships>` },
    { name: 'docProps/core.xml', data: OFFICE_OOXML_PARTS.docCore },
    { name: 'docProps/app.xml', data: OFFICE_OOXML_PARTS.docApp },
    { name: 'ppt/presentation.xml', data: `${XH}<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${prs}</p:sldIdLst><p:sldSz cx="${W * EMU}" cy="${H * EMU}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>` },
    { name: 'ppt/_rels/presentation.xml.rels', data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="${REL}/theme" Target="theme/theme1.xml"/>${OFFICE_OOXML_PARTS.presRelsExtra}${prels}</Relationships>` },
    { name: 'ppt/presProps.xml', data: OFFICE_OOXML_PARTS.presProps },
    { name: 'ppt/viewProps.xml', data: OFFICE_OOXML_PARTS.viewProps },
    { name: 'ppt/tableStyles.xml', data: OFFICE_OOXML_PARTS.tableStyles },
    { name: 'ppt/slideMasters/slideMaster1.xml', data: `${XH}<p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>${EMPTY_TREE}</p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>${OFFICE_OOXML_PARTS.txStyles}</p:sldMaster>` },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="${REL}/theme" Target="../theme/theme1.xml"/></Relationships>` },
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: `${XH}<p:sldLayout ${NS} type="blank" preserve="1"><p:cSld name="空白">${EMPTY_TREE}</p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>` },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>` },
    { name: 'ppt/theme/theme1.xml', data: THEME }
  );
  return { buffer: zip(files), reports };
}

// 从素材清单(JSON: {name:{xml,w,h,media}}) 得到查找函数
function materialsFromJson(file) { let db = null; return name => { if (!db) { try { db = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { db = {}; } } return db[name] || null; }; }

module.exports = { VERSION, build, buildSlide, materialsFromJson, imgSize, resolveAllowedImage, COMPONENTS: Object.keys(COMP), zip, OFFICE_OOXML_PARTS };

if (require.main === module) {
  const [, , specFile, outFile] = process.argv;
  if (!specFile || !outFile) { console.error('用法: node pagegen.js <页面说明.json> <输出.pptx> [素材清单.json]'); process.exit(2); }
  const spec = JSON.parse(fs.readFileSync(specFile, 'utf8').replace(/^﻿/, ''));
  const matFile = process.argv[4] || path.join(__dirname, 'materials.json');
  const r = build(spec, { materials: materialsFromJson(matFile) });
  fs.writeFileSync(outFile, r.buffer);
  console.log(JSON.stringify({ out: path.resolve(outFile), pages: r.reports.length, reports: r.reports }, null, 1));
}
