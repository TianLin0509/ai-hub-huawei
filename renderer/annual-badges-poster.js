'use strict';
// 年度徽章分享图：1080 宽 PNG，三种——年度十佳榜、某一位的徽章、我的画像。画在本机 canvas 上，不联网。
// 底部固定带 AI HUB-H 标识、下载二维码和短链接。
const { PALETTE: C, medal, confetti, resolveColors } = require('./annual-badges-art');
const Scenes = require('./annual-badges-scenes');
const W = 1080, FONT = '"HarmonyOS Sans SC","Microsoft YaHei UI","Microsoft YaHei","Segoe UI",sans-serif', SERIF = '"STZhongsong","SimSun",serif';
const num = n => Number(n || 0).toLocaleString('en-US');
function image(document, svg) {
  return new Promise((resolve, reject) => {
    const img = document.createElement('img');
    img.onload = () => resolve(img); img.onerror = () => reject(new Error('图案没能画出来'));
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(resolveColors(svg));
  });
}
const box = (inner, w, h) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${inner}</svg>`;
const medalBox = (i, w) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${Math.round(w * 270 / 220)}" viewBox="0 -8 220 270">${medal(i)}</svg>`;
function pen(g) {
  const font = (size, { bold = false, serif = false } = {}) => { g.font = `${bold ? '700 ' : '400 '}${size}px ${serif ? SERIF : FONT}`; };
  const text = (s, x, y, size, color, o = {}) => { font(size, o); g.fillStyle = color; g.textAlign = o.align || 'left'; g.textBaseline = 'alphabetic'; g.fillText(String(s), x, y); };
  // 一行放不下就缩小字号，再放不下才截断。
  const fit = (s, x, y, size, color, max, o = {}) => {
    let n = size; font(n, o);
    while (n > size * .62 && g.measureText(s).width > max) font(--n, o);
    let t = String(s);
    while (t.length > 1 && g.measureText(t).width > max) t = t.slice(0, -2) + '…';
    text(t, x, y, n, color, o);
  };
  const lines = (s, max, size, o = {}, limit = 3) => {
    font(size, o);
    const out = []; let line = '';
    for (const ch of String(s)) {
      // 句末标点不放行首。
      if (g.measureText(line + ch).width > max && !/[，。！？；：、）」]/.test(ch)) { out.push(line); line = ch; } else line += ch;
    }
    if (line) out.push(line);
    if (out.length > limit) { out.length = limit; out[limit - 1] = out[limit - 1].slice(0, -1) + '…'; }
    return out;
  };
  const round = (x, y, w, h, r, color) => { g.beginPath(); g.roundRect(x, y, w, h, r); g.fillStyle = color; g.fill(); };
  return { text, fit, lines, round };
}
function qr(g, content, x, y, size) {
  const m = require('./hub-share').qrMatrix(content), n = m.length, cell = Math.floor(size / (n + 4)), pad = Math.floor((size - cell * n) / 2);
  g.fillStyle = C.paper; g.beginPath(); g.roundRect(x, y, size, size, 14); g.fill();
  g.fillStyle = C.ink;
  m.forEach((row, r) => row.forEach((dark, c) => { if (dark) g.fillRect(x + pad + c * cell, y + pad + r * cell, cell, cell); }));
}
const shortUrl = u => String(u || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
const TITLE = { top: '年度十佳伙伴', person: '年度徽章', self: '年度画像' };

// model：{ kind, year, from, to, people, person, self, stats, total, showName, showStory, anonymous(i) , downloadUrl }
async function drawPoster(canvas, model) {
  const document = canvas.ownerDocument, H = model.kind === 'top' ? 1720 : model.kind === 'person' ? 1460 : 1500, FOOT = 236;
  canvas.width = W; canvas.height = H;
  const g = canvas.getContext('2d'), p = pen(g);
  const bg = g.createLinearGradient(0, 0, W * .4, H); bg.addColorStop(0, C.pine2); bg.addColorStop(.45, C.pine); bg.addColorStop(1, C.pine);
  g.fillStyle = bg; g.fillRect(0, 0, W, H);
  // 横景留在标题和名册之间，长画布不会把左右两岸都切掉。
  const sceneImg = await Scenes.loadSceneImage(document, model.kind);
  if (sceneImg) {
    const top = model.kind === 'top', edge = top ? 810 : model.kind === 'person' ? 700 : 590;
    Scenes.drawCoverBackdrop(g, sceneImg, W, edge, { alpha: 0.82, anchorY: .66 });
    const veil = g.createLinearGradient(0, 0, 0, edge);
    veil.addColorStop(0, '#0a2b26');
    veil.addColorStop(top ? .34 : .25, '#0a2b26e8');
    veil.addColorStop(top ? .48 : .42, '#0a2b2600');
    veil.addColorStop(.74, '#0a2b2600');
    veil.addColorStop(.86, '#0a2b26e6');
    veil.addColorStop(1, C.pine);
    g.fillStyle = veil; g.fillRect(0, 0, W, edge);
    p.text(Scenes.sceneName(model.kind), W - 72, 158, 23, C.cream, { align: 'right' });
  }
  g.globalAlpha = .32; g.drawImage(await image(document, box(confetti(W, 640, 38), W, 640)), 0, 0); g.globalAlpha = 1;
  p.text(`${model.year}`, 72, 118, 44, C.gold, { bold: true });
  p.text(TITLE[model.kind], 72 + (String(model.year).length * 26) + 22, 118, 34, C.cream);
  p.text('AI HUB-H', W - 72, 116, 30, C.gold2, { bold: true, align: 'right' });
  // 榜单正文里已写起止日期；另外两种写在年份下面，不让人以为是完整一年。
  if (model.kind !== 'top' && model.from) p.text(`${model.from} — ${model.to}`, 72, 160, 24, C.gold2);
  if (model.kind === 'top') await top(g, p, model, document);
  else if (model.kind === 'person') await person(g, p, model, document, H - FOOT);
  else await self(g, p, model, document, H - FOOT);
  // 页脚：标识 + 引导 + 二维码
  const y = H - FOOT;
  g.fillStyle = C.gold; g.fillRect(0, y, W, 6);
  g.fillStyle = C.cream; g.fillRect(0, y + 6, W, FOOT - 6);
  p.text('AI HUB-H', 72, y + 92, 50, C.pine, { bold: true });
  p.fit('你的年度徽章是谁？装上就能生成', 72, y + 142, 30, C.ink, 700);
  p.fit(model.downloadUrl ? shortUrl(model.downloadUrl) : '公司内源搜索 AI HUB-H', 72, y + 188, 20, C.sub, 700);
  if (model.downloadUrl) qr(g, model.downloadUrl, W - 72 - 172, y + 34, 172);
  return canvas;
}
async function top(g, p, m, document) {
  const best = m.people.slice(0, 3), rest = m.people;
  p.text('这一年，和我并肩最多的人', 72, 222, 62, C.cream, { bold: true, serif: true });
  p.text(`和这 ${rest.length} 位共 ${num(m.total)} 条私聊 · ${m.from} — ${m.to}`, 72, 280, 28, C.gold2);
  const spot = [[W / 2, 404, 214], [214, 470, 166], [W - 214, 470, 166]];
  for (const [k, who] of best.entries()) {
    const [x, y, w] = spot[k];
    g.drawImage(await image(document, medalBox(who.i, w)), x - w / 2, y, w, w * 270 / 220);
    p.fit(who.tag, x, y + w * 1.19 + 44, 32, C.gold, 300, { bold: true, align: 'center' });
    p.fit(m.nameOf(who), x, y + w * 1.19 + 86, 28, C.cream, 300, { align: 'center' });
  }
  p.round(56, 822, W - 112, 634, 26, C.pine2);
  const gap = 594 / Math.max(5, Math.ceil(rest.length / 2)), max = rest[0]?.n || 1;
  rest.forEach((who, k) => {
    const col = k % 2, x = 92 + col * 460, y = 822 + 54 + Math.floor(k / 2) * gap;
    p.text(String(k + 1), x, y + 20, 34, C.gold, { bold: true });
    p.fit(m.nameOf(who), x + 54, y + 8, 29, C.cream, 230, { bold: true });
    p.fit(who.tag, x + 54, y + 44, 23, C.gold2, 230);
    p.text(num(who.n), x + 408, y + 8, 27, C.cream, { bold: true, align: 'right' });
    p.round(x + 54, y + 58, 354, 7, 3, C.pine); p.round(x + 54, y + 58, Math.max(8, 354 * who.n / max), 7, 3, C.gold);
  });
}
async function person(g, p, m, document, bottom) {
  const who = m.person;
  g.drawImage(await image(document, medalBox(who.i, 420)), W / 2 - 210, 160, 420, 515);
  p.fit(who.tag, W / 2, 744, 78, C.gold, 900, { bold: true, serif: true, align: 'center' });
  const org = m.org ? '　' + m.org : '';
  p.fit(m.showName ? `颁给 ${m.nameOf(who)}${org}` : '颁给一位不愿透露姓名的伙伴', W / 2, 804, 34, C.cream, 900, { align: 'center' });
  let y = 878;
  for (const l of p.lines(who.story, 860, 36, {}, 2)) { p.text(l, W / 2, y, 36, C.cream, { align: 'center' }); y += 50; }
  y += 12;
  const tiles = m.tiles.slice(0, 4), w = (W - 144 - 18 * (tiles.length - 1)) / tiles.length;
  tiles.forEach(([k, val], n) => {
    const x = 72 + n * (w + 18);
    p.round(x, y, w, 132, 20, C.pine2);
    p.fit(val, x + w / 2, y + 66, 42, C.gold, w - 24, { bold: true, align: 'center' });
    p.fit(k, x + w / 2, y + 106, 23, C.gold2, w - 20, { align: 'center' });
  });
  y += 184;
  if (m.showStory && who.moment && y + 60 < bottom) {
    for (const l of p.lines('“' + who.moment + '”', 880, 28, {}, 2)) { if (y > bottom - 24) break; p.text(l, W / 2, y, 28, C.gold2, { align: 'center' }); y += 40; }
  } else if (who.topics?.length) p.fit('常聊：' + who.topics.join(' · '), W / 2, y + 6, 28, C.gold2, 900, { align: 'center' });
}
async function self(g, p, m, document, bottom) {
  const s = m.self;
  g.drawImage(await image(document, medalBox(2, 330)), W / 2 - 165, 156, 330, 405);
  p.fit(s.heading, W / 2, 632, 72, C.gold, 920, { bold: true, serif: true, align: 'center' });
  let y = 700;
  for (const l of p.lines(s.portrait, 860, 33, {}, 3)) { p.text(l, W / 2, y, 33, C.cream, { align: 'center' }); y += 48; }
  y += 14;
  const w = (W - 144 - 18 * (m.tiles.length - 1)) / m.tiles.length;
  m.tiles.forEach(([k, val], n) => {
    const x = 72 + n * (w + 18);
    p.round(x, y, w, 126, 20, C.pine2); p.fit(val, x + w / 2, y + 64, 40, C.gold, w - 24, { bold: true, align: 'center' }); p.fit(k, x + w / 2, y + 102, 23, C.gold2, w - 20, { align: 'center' });
  });
  y += 214;
  for (const [k, x] of s.strengths.slice(0, 3).entries()) {
    if (y + 40 > bottom) break;
    p.round(72, y - 34, 46, 46, 23, C.gold); p.text(String(k + 1), 95, y, 28, C.pine, { bold: true, align: 'center' });
    p.fit(x.t, 140, y, 34, C.cream, 860, { bold: true });
    y += 74;
  }
}
module.exports = { drawPoster, shortUrl };
