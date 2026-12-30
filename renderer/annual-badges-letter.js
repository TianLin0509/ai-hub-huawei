'use strict';
// 年度徽章里的「年度来信」：请用户自己的 Agent 写一封信。这里只管怎么显示、怎么画成图片；写信在 core/company-assistant/annual-letter.js。
const Art = require('./annual-badges-art');
const Scenes = require('./annual-badges-scenes');
const Guide = require('./annual-badges-guide');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = n => Number(n || 0).toLocaleString('en-US');
const took = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`; };
const day = t => { const d = new Date(t); return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`; };
const paras = text => String(text).split(/\n+/).map(x => x.trim()).filter(Boolean);
const seal = year => `<i class="ab-letter-seal" aria-hidden="true">${year}<br>年末<br>来信</i>`;
const footnote = l => `这封信由 ${l.agent} 写成。它不记得这一年，是从你说过的 ${num(l.count)} 句话里抽了 ${num(l.used)} 句，读过之后写的，判断不一定对。`;

function tools(st) {
  const m = st.letter; if (!m?.letter || m.job?.state === 'running') return '';
  return `<button type="button" class="ab-btn pine" data-ab="letter-share">分享图片</button><button type="button" class="ab-btn" data-ab="menu" aria-haspopup="true">更多</button><div class="ab-menu" data-ab-menu hidden><button type="button" data-ab="letter-copy">复制全文</button>${m.available ? '<button type="button" data-ab="letter-start">请 AI 重写一封</button>' : ''}<button type="button" data-ab="letter-remove">删除这封信</button></div>`;
}
function view(st) {
  const m = st.letter || {}, year = st.season.year, j = m.job;
  if (j?.state === 'running') return writing(j, st);
  const again = j?.state === 'failed' ? `<div class="ab-bar">${esc(j.error)}<button type="button" class="ab-link" data-ab="letter-start">再试一次</button></div>` : '';
  if (m.letter) return `${again}<section class="ab-letter"><div class="ab-letter-scroll" tabindex="0" aria-label="年度来信"><article class="ab-letter-sheet">${seal(m.letter.year || year)}${paras(m.letter.text).map((p, i) => `<p${i ? '' : ' class="hi"'}>${esc(p)}</p>`).join('')}<p class="sign">${esc(m.letter.agent)}<br>${day(m.letter.at)}</p></article><p class="ab-letter-note">${esc(footnote(m.letter))}</p></div></section>`;
  if (again) return `<section class="ab-failed"><h2>这封信没写成</h2><p>${esc(j.error)}</p><div class="ab-cta">${m.available ? '<button type="button" class="ab-btn pine" data-ab="letter-start">重新选模型写信</button>' : ''}<button type="button" class="ab-btn" data-ab="letter-cancel">关闭</button></div></section>`;
  return `<section class="ab-cover ab-letter-cover">${Art.confettiSvg(1200, 640, 30)}<div class="ab-cover-text"><p class="ab-kicker">来自 Agent 的信</p><h2>这一年，<br>它想对你说什么？</h2>
    <p class="ab-lead">让 AI 从你对 Agent 说过的话里，写一封年末来信。<br>不读取 WeLink 聊天。</p>
    ${m.available ? '<div class="ab-cta"><button type="button" class="ab-btn gold" data-ab="letter-start">请 AI 写年度来信</button></div><p class="ab-note">先选模型，确认后再发送约 2 万字你说过的话。</p>'
    : Guide.noLetter()}
    <details class="ab-privacy"><summary>会用到哪些内容</summary><p>只读这台电脑上你对 Agent 说过的话，按月抽样。团队消息和自动任务先去掉。密码、口令打码后才交给所选模型。抽出来的内容不保存，信存在本机，随时可以重写或删除。</p></details></div>
    ${Guide.location('letter')}<div class="ab-letter-art" aria-hidden="true"><div class="back"></div><div class="front">${seal(year)}<b>你好：</b>${'<u></u>'.repeat(7)}</div></div></section>`;
}
function writing(j, st) {
  const text = { read: j.first ? '正在整理本机的会话记录，记录多时要等几分钟' : '正在翻你这一年说过的话', write: j.chars ? `正在写，已写 ${num(j.chars)} 字` : '正在读，读完就动笔', check: '正在核对信里引用的原话' }[j.step] || '';
  return `<section class="ab-cover ab-letter-run">${Art.confettiSvg(1200, 640, 30)}<div class="ab-letter-art writing" aria-hidden="true"><div class="front">${seal(st.season.year)}<b>你好：</b>${'<u></u>'.repeat(7)}</div></div>
    <h2>${esc(j.agent || st.agent)} 正在给你写信</h2><p class="ab-run-now" role="status">${text}</p><p class="ab-run-time"><span data-ab-elapsed="${j.startedAt}">已用 ${took(j.now - j.startedAt)}</span></p>
    <div class="ab-cta"><button type="button" class="ab-btn ghost" data-ab="letter-cancel">取消</button></div></section>`;
}
const plain = st => { const l = st.letter.letter; return `${paras(l.text).join('\n\n')}\n\n${l.agent}\n${day(l.at)}\n\n${footnote(l)}`; };

// 画成长图：信有多长画多长
const SERIF = '"Source Han Serif SC","Noto Serif SC","STZhongsong","SimSun",serif', SANS = '"HarmonyOS Sans SC","Microsoft YaHei UI","Microsoft YaHei",sans-serif';
function wrap(g, text, max) {
  const out = []; let line = '';
  for (const ch of text) { if (line && g.measureText(line + ch).width > max && !/[，。！？；：、）」』”…]/.test(ch)) { out.push(line); line = ch; } else line += ch; }
  if (line) out.push(line); return out;
}
function draw(canvas, l, year, bgImg = null) {
  const W = 1080, PAD = 56, IN = 104, SIZE = 31, LH = 60, GAP = 26, g = canvas.getContext('2d'), C = Art.PALETTE;
  const body = `${SIZE}px ${SERIF}`, small = `22px ${SANS}`, w = W - 2 * (PAD + IN); g.font = body;
  const blocks = paras(l.text).map((p, i) => wrap(g, p, i ? w : w - 130)); g.font = small; const foot = wrap(g, footnote(l), W - 2 * PAD - 20);
  // 信再长也保持同一幅月亮桥横景，避免把桥放大到只剩几笔。
  const top = bgImg ? 326 : PAD;
  const inner = 150 + blocks.reduce((t, b) => t + b.length * LH + GAP, 0) + 190, H = top + inner + 40 + foot.length * 36 + 92;
  canvas.width = W; canvas.height = H;
  g.fillStyle = C.pine; g.fillRect(0, 0, W, H);
  if (bgImg) {
    Scenes.drawCoverBackdrop(g, bgImg, W, top + 84, { alpha: 0.82, anchorY: 0.55 });
    const veil = g.createLinearGradient(0, top - 30, 0, top + 84);
    veil.addColorStop(0, 'rgba(15,59,51,0)');
    veil.addColorStop(1, C.pine);
    g.fillStyle = veil; g.fillRect(0, top - 30, W, 114);
    g.font = `600 23px ${SANS}`; g.fillStyle = C.pine;
    g.beginPath(); g.roundRect(PAD, 36, 232, 52, 26); g.fill();
    g.fillStyle = C.cream; g.fillText(Scenes.sceneName('letter'), PAD + 24, 70);
  }
  g.save(); g.translate(0, top - PAD);
  g.fillStyle = '#fbf6ea'; g.beginPath(); g.roundRect(PAD, PAD, W - 2 * PAD, inner, 10); g.fill();
  g.strokeStyle = '#e2d3ae'; g.lineWidth = 2; g.strokeRect(PAD + 20, PAD + 20, W - 2 * PAD - 40, inner - 40);
  g.save(); g.translate(W - PAD - 110, PAD + 112); g.rotate(.07); g.strokeStyle = g.fillStyle = '#c0392b'; g.lineWidth = 3; g.strokeRect(-44, -54, 88, 108); g.font = `700 21px ${SERIF}`; g.textAlign = 'center'; [String(year), '年末', '来信'].forEach((t, i) => g.fillText(t, 0, -18 + i * 31)); g.restore();
  g.textAlign = 'left'; g.textBaseline = 'alphabetic'; let y = PAD + 128;
  blocks.forEach((lines, i) => { g.font = i ? body : `700 38px ${SERIF}`; if (!i && lines.length > 1) g.font = body; g.fillStyle = '#2b2a26'; for (const t of lines) { g.fillText(t, PAD + IN, y); y += LH; } y += GAP; });
  g.font = body; g.textAlign = 'right'; y += 14; g.fillText(l.agent, W - PAD - IN, y); g.fillText(day(l.at), W - PAD - IN, y + 54);
  g.textAlign = 'left'; g.font = small; g.fillStyle = '#c9d6cc'; foot.forEach((t, i) => g.fillText(t, PAD + 10, PAD + inner + 56 + i * 36));
  g.restore();
  g.font = `700 26px ${SANS}`; g.fillStyle = C.gold; g.fillText('AI HUB-H 年度来信', PAD + 10, H - 40);
  return canvas;
}
module.exports = { view, tools, plain, draw, paras };
