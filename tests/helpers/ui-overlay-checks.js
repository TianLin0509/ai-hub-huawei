'use strict';
// 界面浮层与文字重叠检查器（2026-12-16）：在渲染端执行，只读 DOM，不改页面（标注框除外，带 data-uiscan-mark，检查时排除）。
// 四类问题：
//   overlap        两块文字的包围盒互相重叠，且中间没有不透明的底色把下面那块完整盖住（看得见两层字叠在一起）
//   see-through    浮层（绝对 / 固定定位、菜单、提示、弹层）自身没有实色背景，下面的文字透上来
//   offscreen      浮层或文字超出窗口边缘（只算露出一部分的：整个移到屏外的是有意藏起）；页面本身出现横向 / 纵向滚动
//   clipped        文字被不可滚动的容器截断，却没有省略号
// 用法：await c.eval(`(${UI_CHECKS_SOURCE})(${JSON.stringify(opts)})`) → { issues: [...], stats }
// 每条 issue：{ type, severity, where, text, rect:{x,y,w,h}, detail }

function uiOverlayChecks(opts) {
  opts = opts || {};
  const VW = window.innerWidth, VH = window.innerHeight;
  const MAX_RUNS = opts.maxRuns || 6000;
  const issues = [];
  const csCache = new Map();
  const cs = el => { let s = csCache.get(el); if (!s) { s = getComputedStyle(el); csCache.set(el, s); } return s; };
  const isMark = el => !!(el && el.closest && el.closest('[data-uiscan-mark]'));
  const parseColor = c => {
    const m = /rgba?\(([^)]+)\)/.exec(c || '');
    if (!m) return { a: c === 'transparent' ? 0 : 1 };
    const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const bgAlpha = el => {
    const s = cs(el);
    if (s.backgroundImage && s.backgroundImage !== 'none' && !/gradient\([^)]*transparent/.test(s.backgroundImage)) return 1;
    return parseColor(s.backgroundColor).a * Number(s.opacity || 1);
  };
  const visCache = new Map();
  const visible = el => {
    if (!el || el.nodeType !== 1) return false;
    if (visCache.has(el)) return visCache.get(el);
    let ok = true;
    const s = cs(el);
    if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse' || Number(s.opacity) < 0.05 || s.contentVisibility === 'hidden') ok = false;
    else if (el.parentElement && el.parentElement.tagName === 'DETAILS' && !el.parentElement.open && !(el.tagName === 'SUMMARY' && el.parentElement.querySelector(':scope > summary') === el)) ok = false; // 收起的 details 内容不渲染
    else if (el.parentElement && el.parentElement !== document.documentElement) ok = visible(el.parentElement);
    visCache.set(el, ok);
    return ok;
  };
  const where = el => {
    const parts = [];
    for (let e = el, i = 0; e && e.nodeType === 1 && e !== document.body && i < 5; e = e.parentElement, i++) {
      let p = e.tagName.toLowerCase();
      if (e.id) { p += '#' + e.id; parts.unshift(p); break; }
      const cls = [...e.classList].filter(c => !/^(open|active|visible|show|on|hover|is-|has-)/.test(c)).slice(0, 2);
      if (cls.length) p += '.' + cls.join('.');
      parts.unshift(p);
    }
    return parts.join(' > ');
  };
  const R = r => ({ x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
  const inter = (a, b) => {
    const l = Math.max(a.left, b.left), t = Math.max(a.top, b.top), r = Math.min(a.right, b.right), btm = Math.min(a.bottom, b.bottom);
    return r > l && btm > t ? { left: l, top: t, right: r, bottom: btm, width: r - l, height: btm - t } : null;
  };
  // 祖先里 overflow 非 visible 的裁剪框；返回 { rect, by, scrollable }
  const clipCache = new Map();
  const clipOf = el => {
    if (clipCache.has(el)) return clipCache.get(el);
    let res = null;
    const p = el.parentElement;
    const s = cs(el);
    if (s.position === 'fixed') res = null; // 固定定位只被窗口裁剪
    else if (p && p !== document.documentElement) res = clipOf(p);
    if (el !== document.body && el !== document.documentElement) {
      const ox = s.overflowX, oy = s.overflowY;
      if (ox !== 'visible' || oy !== 'visible') {
        const r = el.getBoundingClientRect();
        const box = { left: ox === 'visible' ? -1e6 : r.left, right: ox === 'visible' ? 1e6 : r.right, top: oy === 'visible' ? -1e6 : r.top, bottom: oy === 'visible' ? 1e6 : r.bottom };
        const scrollable = /auto|scroll/.test(ox + oy);
        if (!res) res = { rect: box, by: el, scrollable };
        else {
          const i = inter(res.rect, box);
          res = { rect: i || { left: 0, top: 0, right: 0, bottom: 0 }, by: el, scrollable: scrollable || res.scrollable };
        }
      }
    }
    clipCache.set(el, res);
    return res;
  };

  // 从 start 往上找第一个真正裁掉 rect 的祖先：返回 { by, rect, scrollable（只看这一层这个方向能不能滚） }
  const cutterOf = (rect, start) => {
    for (let e = start; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
      const s = cs(e);
      const ox = s.overflowX, oy = s.overflowY;
      if (ox !== 'visible' || oy !== 'visible') {
        const b = e.getBoundingClientRect();
        if (!inter(rect, b)) { if (s.position === 'fixed') break; continue; } // 完全在外：是整体移走 / 收起，不算截断
        const cx = ox !== 'visible' && (rect.left < b.left - 1 || rect.right > b.right + 1);
        const cy = oy !== 'visible' && (rect.top < b.top - 1 || rect.bottom > b.bottom + 1);
        if (cx || cy) return { by: e, rect: b, scrollable: (cx ? /auto|scroll/.test(ox) : true) && (cy ? /auto|scroll/.test(oy) : true) };
      }
      if (s.position === 'fixed') break;
    }
    return null;
  };

  // ---------- 收集文字行 ----------
  const runs = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode: n => (n.nodeValue && n.nodeValue.trim().length ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  const range = document.createRange();
  for (let n = walker.nextNode(); n && runs.length < MAX_RUNS; n = walker.nextNode()) {
    const owner = n.parentElement;
    if (!owner || isMark(owner) || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TEXTAREA|OPTION)$/.test(owner.tagName)) continue;
    if (owner.closest('.xterm, svg, canvas, [data-uiscan-ignore]')) continue;
    if (!visible(owner)) continue;
    const s = cs(owner);
    if (parseColor(s.color).a < 0.1 && !(s.webkitTextFillColor && parseColor(s.webkitTextFillColor).a > 0.1)) continue;
    if (Number(s.fontSize.replace('px', '')) < 6) continue;
    range.selectNodeContents(n);
    const clip = clipOf(owner);
    for (const r of range.getClientRects()) {
      if (r.width < 2 || r.height < 4) continue;
      const vis = clip ? inter(r, clip.rect) : r;
      runs.push({ node: n, owner, r, vis, clip, text: n.nodeValue.trim().slice(0, 40) });
    }
  }

  // ---------- 1. 文字互相重叠 ----------
  const seenPair = new Set();
  const raised = (e, lowerOwner) => {
    for (let x = e; x && x !== document.body && !x.contains(lowerOwner); x = x.parentElement) {
      const s = cs(x);
      const flexKid = x.parentElement && /flex|grid/.test(cs(x.parentElement).display);
      // z-index 只对定位元素和 flex / grid 子项生效（审查 P2：普通静态块写了 z-index 不算抬层，免得再漏掉原始透字）
      if (s.position !== 'static' || s.transform !== 'none' || Number(s.opacity) < 1 || s.filter !== 'none' || (s.zIndex !== 'auto' && flexKid) || s.isolation === 'isolate') return true;
    }
    return false;
  };
  const stackCover = (cx, cy, lowerOwner, upperOwner) => {
    const stack = document.elementsFromPoint(cx, cy).filter(e => !isMark(e));
    const idxOf = owner => { let i = stack.indexOf(owner); if (i < 0) i = stack.findIndex(e => e.contains(owner)); return i; };
    const iL = idxOf(lowerOwner);
    if (iL < 0) return true; // 下面那块已经点不到（被完全移出或 pointer-events:none）：保守按已盖住
    for (let i = 0; i < iL; i++) {
      const e = stack[i];
      if (e.contains(lowerOwner)) continue;
      // 普通流里的块，底色在「背景阶段」先画，盖不住同一层叠上下文里的文字；只有自己或到分叉点之间的祖先抬了层（定位、变换、透明度等）才算真盖住
      if (bgAlpha(e) >= 0.9 && raised(e, lowerOwner)) return true;
    }
    return false;
  };
  const vr = runs.filter(x => x.vis && x.vis.width >= 2 && x.vis.height >= 4 && inter(x.vis, { left: 0, top: 0, right: VW, bottom: VH }));
  vr.sort((a, b) => a.vis.top - b.vis.top);
  for (let i = 0; i < vr.length; i++) {
    const a = vr[i];
    for (let j = i + 1; j < vr.length; j++) {
      const b = vr[j];
      if (b.vis.top >= a.vis.bottom) break;
      if (a.node === b.node || a.owner === b.owner) continue;
      if (a.owner.contains(b.owner) && a.node.parentElement === b.owner) continue;
      const it = inter(a.vis, b.vis);
      if (!it || it.width < 4 || it.height < Math.min(a.vis.height, b.vis.height) * 0.35) continue;
      const cx = (it.left + it.right) / 2, cy = (it.top + it.bottom) / 2;
      const top = document.elementsFromPoint(cx, cy).filter(e => !isMark(e));
      const ia = top.findIndex(e => e === a.owner || e.contains(a.owner)), ib = top.findIndex(e => e === b.owner || e.contains(b.owner));
      const [upper, lower] = ia <= ib ? [a, b] : [b, a];
      if (stackCover(cx, cy, lower.owner, upper.owner)) continue;
      const key = where(a.owner) + '|' + where(b.owner);
      if (seenPair.has(key)) continue;
      seenPair.add(key);
      issues.push({ type: 'overlap', severity: 'P1', where: where(upper.owner), text: `「${upper.text}」压在「${lower.text}」上`,
        rect: R(it), detail: { upper: where(upper.owner), lower: where(lower.owner), lowerText: lower.text } });
      if (issues.length > 200) break;
    }
  }

  // ---------- 2. 浮层背景透明 ----------
  const overlayRe = /(^|[-_ ])(pop|popover|popup|menu|dropdown|tooltip|tip|bubble|flyout|overlay-panel|palette|pal|toast|hovercard|sheet)([-_ ]|$)/i;
  const overlays = [];
  for (const el of document.body.querySelectorAll('*')) {
    if (isMark(el) || !visible(el)) continue;
    const s = cs(el);
    const role = el.getAttribute('role') || '';
    const positioned = s.position === 'absolute' || s.position === 'fixed';
    const looks = /^(menu|listbox|tooltip|dialog)$/.test(role) || overlayRe.test(el.className && el.className.baseVal === undefined ? el.className : '');
    if (!positioned || !(looks || (Number(s.zIndex) >= 10))) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 24 || r.height < 14 || r.width * r.height > VW * VH * 0.85) continue;
    if (!(el.innerText || '').trim()) continue;
    overlays.push(el);
  }
  const topOverlays = overlays.filter(el => !overlays.some(o => o !== el && o.contains(el)));
  for (const el of topOverlays) {
    const r = el.getBoundingClientRect();
    // 自己或撑满它 80% 面积的子元素有实色底就算不透明
    let opaque = bgAlpha(el) >= 0.85 || cs(el).backdropFilter !== 'none' && bgAlpha(el) >= 0.6;
    if (!opaque) {
      for (const k of el.querySelectorAll('*')) {
        const kr = k.getBoundingClientRect();
        if (kr.width * kr.height >= r.width * r.height * 0.8 && bgAlpha(k) >= 0.85) { opaque = true; break; }
      }
    }
    if (opaque) continue;
    // 下面有没有外面的文字被透上来
    const under = runs.filter(x => x.vis && !el.contains(x.owner) && inter(x.vis, r));
    if (!under.length) continue;
    const hit = under.find(x => {
      const c = inter(x.vis, r);
      const stack = document.elementsFromPoint((c.left + c.right) / 2, (c.top + c.bottom) / 2).filter(e => !isMark(e));
      const iEl = stack.findIndex(e => e === el || el.contains(e));
      const iX = stack.findIndex(e => e === x.owner || e.contains(x.owner));
      return iEl >= 0 && (iX < 0 || iEl < iX) && !stack.slice(0, iX < 0 ? stack.length : iX).some(e => !e.contains(x.owner) && bgAlpha(e) >= 0.9 && raised(e, x.owner));
    });
    if (!hit) continue;
    issues.push({ type: 'see-through', severity: 'P1', where: where(el), text: (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 40),
      rect: R(r), detail: { bg: cs(el).backgroundColor, underText: hit.text, under: where(hit.owner) } });
  }

  // ---------- 3. 超出窗口 ----------
  const de = document.documentElement;
  if (de.scrollWidth > VW + 2 || document.body.scrollWidth > VW + 2) {
    issues.push({ type: 'offscreen', severity: 'P1', where: 'html', text: `页面横向溢出 ${Math.max(de.scrollWidth, document.body.scrollWidth) - VW}px`, rect: { x: 0, y: 0, w: VW, h: VH }, detail: { scrollWidth: de.scrollWidth } });
  }
  if (de.scrollHeight > VH + 2 && cs(de).overflowY !== 'hidden' && cs(document.body).overflowY !== 'hidden') {
    issues.push({ type: 'offscreen', severity: 'P2', where: 'html', text: `页面纵向溢出 ${de.scrollHeight - VH}px`, rect: { x: 0, y: 0, w: VW, h: VH }, detail: { scrollHeight: de.scrollHeight } });
  }
  const seenOff = new Set();
  const partOut = r => {
    const insideAny = r.right > 0 && r.left < VW && r.bottom > 0 && r.top < VH;
    const fully = r.left >= -1 && r.top >= -1 && r.right <= VW + 1 && r.bottom <= VH + 1;
    return insideAny && !fully;
  };
  // 浮层被所在容器（会话区、面板）裁掉一部分（审查 P1-5：先和容器求交再比窗口会把被裁掉的部分丢掉）
  // 固定定位只被窗口裁剪（祖先带 transform / filter / contain 时除外），不参与容器裁切判断（审查 r2：启动中心等固定弹窗误报）
  const fixedFree = el => {
    if (cs(el).position !== 'fixed') return false;
    for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) {
      const s = cs(e);
      if (s.transform !== 'none' || s.filter !== 'none' || /paint|strict|content/.test(s.contain || '')) return false;
    }
    return true;
  };
  for (const el of overlays) {
    if (fixedFree(el)) continue;
    const r = el.getBoundingClientRect();
    const cut = cutterOf(r, el.parentElement);
    if (cut) {
      const k = where(el); if (!seenOff.has(k)) { seenOff.add(k);
        issues.push({ type: 'offscreen', severity: cut.scrollable ? 'P2' : 'P1', where: k, text: (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 40), rect: R(r), detail: { kind: 'overlay-cut-by-container', by: where(cut.by), scrollable: cut.scrollable } }); }
    }
  }
  for (const el of topOverlays) {
    const r = el.getBoundingClientRect();
    const v = r;
    if (v && partOut(v)) {
      const k = where(el); if (seenOff.has(k)) continue; seenOff.add(k);
      issues.push({ type: 'offscreen', severity: 'P1', where: k, text: (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 40), rect: R(r), detail: { kind: 'overlay', vw: VW, vh: VH } });
    }
  }
  for (const x of runs) {
    if (!x.vis || !partOut(x.vis)) continue;
    const k = where(x.owner); if (seenOff.has(k)) continue; seenOff.add(k);
    issues.push({ type: 'offscreen', severity: 'P2', where: k, text: x.text, rect: R(x.vis), detail: { kind: 'text', vw: VW, vh: VH } });
  }

  // ---------- 4. 截断没有省略号 ----------
  const seenClip = new Set();
  const hasEllipsis = (owner, by) => {
    for (let e = owner; e; e = e.parentElement) {
      const s = cs(e);
      if (s.textOverflow === 'ellipsis' || (s.webkitLineClamp && s.webkitLineClamp !== 'none')) return true;
      if (e === by) break;
    }
    return false;
  };
  const faded = (owner, by) => {
    for (let e = owner; e; e = e.parentElement) {
      const s = cs(e);
      if ((s.maskImage && s.maskImage !== 'none') || (s.webkitMaskImage && s.webkitMaskImage !== 'none')) return true;
      if (e === by) break;
    }
    return false;
  };
  for (const x of runs) {
    if (!x.clip) continue;
    const r = x.r, v = x.vis;
    if (!v) continue; // 整行被裁掉：折叠收起，属于有意隐藏
    // 逐层找真正截断这行字的容器，看它自己能不能滚（审查 P1-5：外层能滚不代表内层 overflow:hidden 的截断没事）
    const cut = cutterOf(r, x.owner);
    if (!cut || cut.scrollable) continue;
    const cv = inter(r, cut.rect) || { width: 0, height: 0 };
    const cutW = r.width - cv.width, cutH = r.height - cv.height;
    if (cutW < 3 && cutH < 3) continue;
    if (cutH >= 3 && cutW < 3 && cutH > r.height * 0.6) continue; // 只露出一条边：多行折叠的下一行，交给「展开」
    const by = cut.by;
    if (hasEllipsis(x.owner, by) || faded(x.owner, by)) continue;
    // 整个可视区都在窗口外的不算（屏外截断由 offscreen 报）
    if (!inter(v, { left: 0, top: 0, right: VW, bottom: VH })) continue;
    const k = where(x.owner); if (seenClip.has(k)) continue; seenClip.add(k);
    issues.push({ type: 'clipped', severity: 'P2', where: k, text: x.text, rect: R(r), detail: { clippedBy: where(by), cutW: Math.round(cutW), cutH: Math.round(cutH) } });
  }

  return { issues, stats: { runs: runs.length, overlays: topOverlays.length, vw: VW, vh: VH } };
}

// 在页面上画编号红框（截图用），返回画了几个；清除用 clearMarks
function uiOverlayMark(list) {
  document.querySelectorAll('[data-uiscan-mark]').forEach(n => n.remove());
  const host = document.createElement('div');
  host.setAttribute('data-uiscan-mark', '1');
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
  list.forEach((it, i) => {
    const b = document.createElement('div');
    b.style.cssText = `position:fixed;left:${it.rect.x - 2}px;top:${it.rect.y - 2}px;width:${it.rect.w + 4}px;height:${it.rect.h + 4}px;outline:2px solid #e5132f;`;
    const t = document.createElement('span');
    t.textContent = String(i + 1);
    t.style.cssText = 'position:absolute;left:-2px;top:-16px;background:#e5132f;color:#fff;font:bold 11px/14px sans-serif;padding:0 4px;border-radius:3px';
    b.appendChild(t); host.appendChild(b);
  });
  document.body.appendChild(host);
  return list.length;
}

module.exports = { uiOverlayChecks, uiOverlayMark, CHECKS_SOURCE: uiOverlayChecks.toString(), MARK_SOURCE: uiOverlayMark.toString() };
