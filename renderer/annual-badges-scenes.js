'use strict';
// 年度徽章 · 练秋湖水彩插画背景目录（2026-12-26）：每页年度报告、封面、徽章墙、人物卡、画像与来信各有专属园区风景。
// 图片为手绘建筑水彩 WebP（随包放在 renderer/assets/annual-badges-bg/），不含任何文字与标识；
// 页面 DOM 用相对路径，1080×1440 竖版分享图（SVG foreignObject）自动内联 base64 data URI，Canvas 海报直接画底图。
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, 'assets', 'annual-badges-bg');

const SCENES = Object.freeze({
  'bay-dusk':       { name: '湖湾暮色',       pos: '54% 62%' },
  'train-brick':    { name: '红砖楼与小火车', pos: '50% 67%' },
  'moon-bridge':    { name: '月亮桥',         pos: '50% 74%' },
  'night-lights':   { name: '湖湾夜灯',       pos: '58% 60%' },
  'hill-cluster':   { name: '山顶聚落',       pos: '48% 64%' },
  'lake-capsule':   { name: '湖畔胶囊中心',   pos: '50% 66%' },
  'train-bend':     { name: '小火车转弯',     pos: '42% 76%' },
  'rainbow-bridge': { name: '彩虹桥',         pos: '50% 70%' },
  'train-water':    { name: '隔水看小火车',   pos: '62% 72%' },
  'twin-bridges':   { name: '双桥鸟瞰',       pos: '50% 62%' },
  'water-town':     { name: '水镇',           pos: '50% 62%' },
  'golden-finale':  { name: '湖湾全景',       pos: '64% 76%' },
});

// 12 页年度报告一一对应 12 幅不同风景，明暗氛围与构图互补
const SLIDE_SCENE = Object.freeze({
  open:    'bay-dusk',
  total:   'train-brick',
  chars:   'moon-bridge',
  late:    'night-lights',
  persona: 'hill-cluster',
  phrase:  'lake-capsule',
  people:  'train-bend',
  day:     'rainbow-bridge',
  facts:   'train-water',
  reply:   'twin-bridges',
  words:   'water-town',
  sum:     'golden-finale',
});

const POSTER_SCENE = Object.freeze({
  top:    'golden-finale',
  person: 'water-town',
  self:   'hill-cluster',
  letter: 'moon-bridge',
});

const sceneIdOf = key => SLIDE_SCENE[key] || POSTER_SCENE[key] || 'bay-dusk';
const scenePosOf = id => SCENES[id]?.pos || 'center 72%';
const sceneName = key => '练秋湖 · ' + SCENES[sceneIdOf(key)].name;
const sceneUrl = id => (SCENES[id] ? `assets/annual-badges-bg/${id}.webp` : '');
const sceneFile = id => (SCENES[id] ? path.join(DIR, `${id}.webp`) : '');

const cache = new Map();
function sceneDataUri(id) {
  if (!SCENES[id]) return '';
  if (cache.has(id)) return cache.get(id);
  try {
    const uri = 'data:image/webp;base64,' + fs.readFileSync(sceneFile(id)).toString('base64');
    cache.set(id, uri);
    return uri;
  } catch { return ''; }
}

function sceneStyle(key, { inline = false } = {}) {
  const id = sceneIdOf(key);
  const src = inline ? sceneDataUri(id) : sceneUrl(id);
  if (!src) return '';
  // 相对 URL 以使用变量的声明为准。让 background-image 与 URL 同在页面内，避免外链 CSS 多出 styles/。
  return `--scene:url('${src}');--scene-pos:${scenePosOf(id)};background-image:var(--scene)`;
}

// 供 Canvas 2D 海报绘制（top / person / self / letter）：读取失败时安全返回 null，不阻断分享图生成
function loadSceneImage(document, key) {
  const id = sceneIdOf(key);
  const src = sceneDataUri(id);
  if (!src || !document) return Promise.resolve(null);
  return new Promise(resolve => {
    const img = document.createElement('img');
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

// 按 cover 模式把风景图柔和绘入 Canvas（偏重下方建筑与湖景）
function drawCoverBackdrop(g, img, w, h, { alpha = 0.8, anchorY = 0.72 } = {}) {
  if (!img || !img.naturalWidth || !img.naturalHeight) return;
  const sw = img.naturalWidth, sh = img.naturalHeight;
  const scale = Math.max(w / sw, h / sh);
  const dw = sw * scale, dh = sh * scale;
  const dx = (w - dw) / 2, dy = (h - dh) * anchorY;
  g.save();
  g.beginPath(); g.rect(0, 0, w, h); g.clip();
  g.globalAlpha = alpha;
  g.drawImage(img, dx, dy, dw, dh);
  g.restore();
}

module.exports = { SCENES, SLIDE_SCENE, POSTER_SCENE, DIR, sceneIdOf, scenePosOf, sceneName, sceneUrl, sceneFile, sceneDataUri, sceneStyle, loadSceneImage, drawCoverBackdrop };
