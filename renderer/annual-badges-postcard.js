'use strict';
const Scenes = require('./annual-badges-scenes');
const { calls } = require('./annual-badges-report');
// loadSceneImage 接收报告页名。按页名循环，保持与 12 幅水彩的一一对应。
const scenes = Object.keys(Scenes.SLIDE_SCENE);
const sceneName = index => Scenes.SCENES[Scenes.SLIDE_SCENE[scenes[index]]].name;
function initial(story) {
  let index = 0;
  for (const c of story.account + story.style) index = (index * 31 + c.codePointAt(0)) % scenes.length;
  return index;
}

const rxEsc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const COMMON_WISH_WORDS = new Set(['平安', '如意', '吉祥', '健康', '安康', '幸福', '快乐', '顺遂', '顺利', '开心', '新年', '新春']);
function namePatterns(rawName, replacement) {
  const n = String(rawName || '').normalize('NFKC').trim();
  if (!n) return [];
  const out = [];
  const asciiOnly = /^[a-z0-9\s._-]+$/i.test(n);
  if (n.length >= 2) out.push([new RegExp(asciiOnly ? `(?<![a-z0-9])${rxEsc(n)}(?![a-z0-9])` : rxEsc(n), 'gi'), replacement]);
  const han = n.match(/[\u4e00-\u9fff]{2,}/)?.[0] || '';
  if (han) {
    if (han !== n) out.push([new RegExp(rxEsc(han), 'g'), replacement]);
    const x = han[0];
    out.push([new RegExp(`${rxEsc(x)}(?:总|工|哥|姐|老师|博|经理|主任|师傅)|[老小阿]${rxEsc(x)}`, 'g'), replacement]);
    if (han.length >= 3 && !COMMON_WISH_WORDS.has(han.slice(1))) out.push([new RegExp(rxEsc(han.slice(1)), 'g'), replacement]);
  }
  for (const w of n.match(/[a-z]{2,}/gi) || []) {
    if (/^[a-z]\d+$/i.test(w)) continue;
    out.push([new RegExp(`(?<![a-z0-9])${rxEsc(w)}(?![a-z0-9])`, 'gi'), replacement]);
  }
  return out;
}

function hasNameLeak(text, rawName) {
  if (!text || !rawName) return false;
  const n = String(rawName).normalize('NFKC').trim();
  const han = n.match(/[\u4e00-\u9fff]{2,}/)?.[0] || '';
  if (han) {
    const safeGiven = han.length === 3 && COMMON_WISH_WORDS.has(han.slice(1));
    if (safeGiven) {
      const x = han[0], kin = new RegExp(`${rxEsc(x)}(?:总|工|哥|姐|老师|博|经理|主任|师傅)|[老小阿]${rxEsc(x)}`);
      if (text.includes(han) || text.includes(han.slice(0, 2)) || kin.test(text)) return true;
    } else if (calls({ name: han })(text)) return true;
  }
  for (const w of n.match(/[a-z]{2,}/gi) || []) {
    if (/^[a-z]\d+$/i.test(w)) continue;
    if (new RegExp(`(?<![a-z0-9])${rxEsc(w)}(?![a-z0-9])`, 'i').test(text)) return true;
  }
  return false;
}

// 画布只接收卡面文字。模型写进寄语或奖名的姓名、简称与称呼也要处理，勾选仅增加称呼。
function content(story, type, named, name, known = []) {
  const list = Array.isArray(known) ? known : [];
  const people = Array.isArray(known?.people) ? known.people : list.filter(x => x && typeof x === 'string' && !/(?:部|组|中心|团队|室|\d+\s*级)$/.test(x));
  const orgs = Array.isArray(known?.orgs) ? known.orgs : list.filter(x => x && typeof x === 'string' && /(?:部|组|中心|团队|室|\d+\s*级)$/.test(x));
  const recipientNames = [...new Set([story.name, name].filter(Boolean))].sort((a, b) => b.length - a.length);
  const recipientKeys = new Set(recipientNames.map(x => String(x).normalize('NFKC').trim().toLowerCase()));
  const otherNames = [...new Set(people.filter(x => x && !recipientKeys.has(String(x).normalize('NFKC').trim().toLowerCase())))].sort((a, b) => b.length - a.length);
  const ids = [...new Set([story.account, ...(story.aliases || [])].filter(Boolean))].sort((a, b) => b.length - a.length);
  const rules = [
    ...recipientNames.flatMap(n => namePatterns(n, '你')),
    ...ids.map(id => [new RegExp(`(?<![a-z0-9])${rxEsc(id)}(?![a-z0-9])`, 'gi'), '你']),
    ...otherNames.flatMap(n => namePatterns(n, '同事')),
    ...[...new Set(orgs.filter(Boolean))].sort((a, b) => b.length - a.length).map(o => [new RegExp(rxEsc(o), 'gi'), '团队']),
  ];
  const clean = text => {
    let s = String(text || '').replace(/\s+/g, ' ').trim();
    for (const [rx, rep] of rules) s = s.replace(rx, rep);
    return s;
  };
  const award = type === 'award';
  const title = award ? clean(story.award?.title) : '';
  const text = clean(award ? story.award?.text : story.wish);
  if (!named) {
    const checkList = [...recipientNames, ...otherNames];
    const leaked = checkList.some(n => hasNameLeak(title, n) || hasNameLeak(text, n));
    if (leaked) throw new Error('卡面仍可能包含姓名，请先重写或勾选「发给 TA 本人」');
  }
  return { award, to: named ? '致 ' + name + '：' : '', title, text };
}

const heading = occasion => occasion === 'spring' ? '新春拜年' : '跨年祝福';
function dialog({ hasWish = true, hasAward = true, type = hasWish ? 'wish' : 'award', occasion } = {}) {
  return `<div class="ab-dialog ab-postcard" role="dialog" aria-modal="true" aria-label="练秋湖明信片">
    <div class="ab-preview"><canvas data-ab-canvas width="1080" height="1440"></canvas></div>
    <div class="ab-share-side"><h2>练秋湖明信片</h2>
      ${occasion ? `<p>${heading(occasion)}</p>` : `<div class="ab-pair-pills">${hasWish ? `<button type="button" data-ab="postcard-type" data-type="wish" aria-pressed="${type === 'wish'}">寄语卡</button>` : ''}
      ${hasAward ? `<button type="button" data-ab="postcard-type" data-type="award" aria-pressed="${type === 'award'}">颁奖卡</button>` : ''}</div>`}
      <div class="ab-postcard-scene"><span data-ab-scene></span><button type="button" class="ab-link" data-ab="postcard-scene">换个风景</button></div>
      <label><input type="checkbox" data-ab-opt="name">发给 TA 本人（带上称呼）</label>
      <p class="ab-hint">分享前请检查卡面文字是否适合公开。</p>
      <button type="button" class="ab-btn gold" data-ab="copy">复制图片</button><button type="button" class="ab-btn" data-ab="save">保存到本机</button>
      <p class="ab-hint" data-ab-note role="status"></p><button type="button" class="ab-link" data-ab="share-close">关闭</button>
    </div></div>`;
}

const serif = '"STZhongsong","Songti SC","SimSun",serif';
function layout(g, text, size, height, bold = false) {
  // 逐档调字号，中文行首避开标点，过长时明确拒绝生成截断的图片。
  for (; size >= 26; size -= 2) {
    const font = `${bold ? 700 : 500} ${size}px ${serif}`;
    g.font = font;
    const lines = [];
    let line = '';
    for (const c of text) {
      if (line && g.measureText(line + c).width > 796 && !/[，。！？、；：”）》…]/.test(c)) {
        // 优先在后半行的停顿处分行，避免把下一句的头一个字留在行尾。
        const pause = Math.max(...['，', '。', '！', '？', '；'].map(mark => line.lastIndexOf(mark))) + 1;
        const cut = pause >= line.length * .55 ? pause : line.length;
        lines.push(line.slice(0, cut)); line = line.slice(cut);
      }
      line += c;
    }
    if (line) lines.push(line);
    const gap = Math.round(size * 1.58);
    if (gap * lines.length <= height) return { font, gap, lines };
  }
  throw new Error('卡面文字太长，请换个写法');
}
function medal(g) {
  g.save(); g.translate(540, 602);
  g.fillStyle = '#185447';
  for (const sign of [-1, 1]) {
    g.save(); g.scale(sign, 1); g.beginPath(); g.moveTo(4, 30); g.lineTo(45, 26);
    g.lineTo(64, 94); g.lineTo(39, 81); g.lineTo(23, 103); g.fill(); g.restore();
  }
  const gold = g.createLinearGradient(-54, -58, 54, 70);
  gold.addColorStop(0, '#fff0b5'); gold.addColorStop(.55, '#eabe66'); gold.addColorStop(1, '#af7027');
  g.fillStyle = gold; g.strokeStyle = '#97642a'; g.lineWidth = 2;
  g.beginPath(); g.arc(0, 0, 68, 0, 2 * Math.PI); g.fill(); g.stroke();
  g.beginPath(); g.arc(0, 0, 54, 0, 2 * Math.PI); g.stroke();
  g.fillStyle = '#754818'; g.beginPath();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 ? 18 : 39, angle = i * Math.PI / 5;
    g.lineTo(Math.sin(angle) * r, -Math.cos(angle) * r);
  }
  g.fill(); g.restore();
}

async function draw(document, canvas, { index, card, year, occasion }) {
  const [bg] = await Promise.all([Scenes.loadSceneImage(document, scenes[index]), document.fonts?.ready]);
  canvas.width = 1080; canvas.height = 1440;
  const g = canvas.getContext('2d');
  g.fillStyle = '#d8e4da'; g.fillRect(0, 0, 1080, 1440);
  Scenes.drawCoverBackdrop(g, bg, 1080, 950, { alpha: 1, anchorY: .58 });
  const fade = g.createLinearGradient(0, 575, 0, 955);
  fade.addColorStop(0, '#12453700'); fade.addColorStop(1, '#103c33');
  g.fillStyle = fade; g.fillRect(0, 575, 1080, 865);
  g.fillStyle = 'rgba(255,251,237,.965)';
  g.beginPath(); g.roundRect(56, 606, 968, 774, 24); g.fill();
  g.lineWidth = 2; g.strokeStyle = '#ccab70'; g.strokeRect(77, 629, 926, 727);
  g.textAlign = 'center'; g.textBaseline = 'middle';
  const line = (s, y, font, color) => { g.fillStyle = color; g.font = font; g.fillText(s, 540, y, 856); };
  const ink = '#133e35', brown = '#91612a';
  if (card.award) medal(g);
  line(year + (occasion ? ' · ' + heading(occasion) : card.award ? '   ·   年 度 默 契 奖' : '   ·   有 句 话 想 送 给 你'), card.award ? 746 : 724, `600 30px ${serif}`, brown);
  let top = 789;
  if (card.title) {
    const title = layout(g, card.title, 58, 160, true);
    for (const t of title.lines) { line(t, top + title.gap / 2, title.font, ink); top += title.gap; }
  }
  if (card.to) { line(card.to, top + 42, `600 36px ${serif}`, brown); top += 73; }
  const body = layout(g, card.text, card.award ? 42 : 50, 1228 - top);
  const first = (top + 1228 - (body.lines.length - 1) * body.gap) / 2;
  body.lines.forEach((t, i) => line(t, first + i * body.gap, body.font, ink));
  g.fillStyle = '#c09a57'; g.fillRect(466, 1250, 148, 2);
  line(year + ' · 练秋湖畔', 1300, `30px ${serif}`, brown);
}
module.exports = { initial, scenes, sceneName, dialog, content, draw, heading };
