'use strict';
// 社区场景引擎（2026-11-28；2026-12-09 广场 v2 升级全形象动作 + 状态动态挂件 + 序列帧动画）：
// 广场与团队小屋共用——桌宠摆放、近大远小、走动、气泡、搬东西、送达火花，以及：
// 1) 接入本机已安装的全部桌宠形象包（含 Claude 娘、鲸鱼娘、GPT 娘、兔子、柴犬、仓鼠、玄凤、小猫、企鹅）的全身姿态与 5×5 序列帧动图；
// 2) 为全部 15 种实时状态叠加矢量动态道具（开会戴耳机、敲代码发光键盘与 </> 火花、喝咖啡冒热气、干饭小碗、充电电池、Zzz 等），全形象通用。
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 静态内置兜底：随安装包自带完整姿态与序列帧的形象；其余已下载形象由 registerRolePacks() 运行时注册。
const BUNDLED_ROLES = new Set(['01-cat', '03-penguin', '19-whale-maid']);
let bundledManifest = null;
function getBundledManifest() {
  if (bundledManifest) return bundledManifest;
  try { bundledManifest = require('./assets/hub-pet/manifest.json'); } catch { bundledManifest = {}; }
  return bundledManifest;
}

const installedPacks = new Map();
function registerRolePacks(roles) {
  if (!Array.isArray(roles)) return;
  for (const r of roles) {
    if (!r || !r.id || !r.installed || !r.assetBaseMain) continue;
    const base = String(r.assetBaseMain).endsWith('/') ? String(r.assetBaseMain) : String(r.assetBaseMain) + '/';
    const meta = r.meta && typeof r.meta === 'object' ? r.meta : {};
    installedPacks.set(r.id, {
      base,
      version: r.version || '',
      poses: Array.isArray(meta.poses) && meta.poses.length ? meta.poses : ['idle'],
      sequences: Array.isArray(meta.sequences) ? meta.sequences : [],
      clipped: meta.clipped && typeof meta.clipped === 'object' ? meta.clipped : {},
    });
  }
}

function packOf(id) {
  if (installedPacks.has(id)) return installedPacks.get(id);
  if (BUNDLED_ROLES.has(id)) {
    const m = getBundledManifest()[id] || {};
    return {
      base: `assets/hub-pet/${id}/`,
      version: '',
      poses: Array.isArray(m.poses) && m.poses.length ? m.poses : ['idle', 'typing', 'happy', 'sleep'],
      sequences: Array.isArray(m.sequences) ? m.sequences : ['typing', 'idle-life', 'stretch'],
      clipped: m.clipped && typeof m.clipped === 'object' ? m.clipped : {},
    };
  }
  return null;
}

let roleIds = null;
function roleId(pet) {
  if (!roleIds) { try { roleIds = require('../core/hub-pet/state').ROLES.map(r => r.id); } catch { roleIds = ['01-cat', '03-penguin', '19-whale-maid']; } }
  const p = String(pet || '');
  return roleIds.find(r => r === p || r.replace(/^\d+-/, '') === p) || '01-cat';
}

function petSrc(pet, pose = 'idle') {
  const id = roleId(pet);
  const pack = packOf(id);
  if (pack) {
    const chosen = pack.poses.includes(pose) ? pose : (pack.poses.includes('idle') ? 'idle' : pack.poses[0]);
    const ver = pack.version && pack.version !== 'bundled' ? `?v=${encodeURIComponent(pack.version)}` : '';
    return { src: `${pack.base}${chosen}.webp${ver}`, thumb: false, pack };
  }
  return { src: `assets/hub-pet/thumbs/${id}.webp`, thumb: true, pack: null };
}

const ACTIVE_WORK_STATES = new Set(['working', 'coding', 'ppt', 'writing', 'research', 'discuss']);
const poseOf = (status, liveStatus = '') => {
  if (status === 'away' || status === 'off') return 'sleep';
  if (liveStatus === 'sleep') return 'sleep';
  if (liveStatus === 'offwork' || liveStatus === 'lunch' || liveStatus === 'coffee') return 'happy';
  if (ACTIVE_WORK_STATES.has(liveStatus) || status === 'busy') return 'typing';
  return 'idle';
};

// 按实时状态选择要播放的 5×5 序列帧类型（有则播放，无则优雅退回姿态图 + CSS 动作 + 矢量道具）。
function sequenceForStatus(status, liveStatus, pack) {
  if (!pack || !Array.isArray(pack.sequences) || !pack.sequences.length) return null;
  if (status === 'away' || status === 'off' || liveStatus === 'sleep') return null;
  if (liveStatus === 'stretch' && pack.sequences.includes('stretch')) return 'stretch';
  if ((ACTIVE_WORK_STATES.has(liveStatus) || status === 'busy') && pack.sequences.includes('typing')) return 'typing';
  if (pack.sequences.includes('idle-life')) return 'idle-life';
  return null;
}

function buildSeqFrames(seqName, clippedMap = {}) {
  const clipped = Array.isArray(clippedMap && clippedMap[seqName]) ? clippedMap[seqName] : [];
  const ok = f => !clipped.includes(f);
  if (seqName === 'typing') {
    const base = [0, 1, 2, 3, 4].filter(ok);
    const seq = base.length ? base : [0];
    const loop = seq.slice();
    for (let i = seq.length - 2; i >= 1; i -= 1) loop.push(seq[i]);
    return { frames: loop, stepMs: 135 };
  }
  if (seqName === 'stretch') {
    const fwd = [];
    for (let f = 0; f <= 14; f += 1) if (ok(f)) fwd.push(f);
    if (!fwd.length) return { frames: [0], stepMs: 240 };
    const peak = fwd[fwd.length - 1];
    const loop = [...fwd, peak, peak, peak, ...fwd.slice(0, -1).reverse(), fwd[0], fwd[0], fwd[0]];
    return { frames: loop, stepMs: 150 };
  }
  // idle-life：轻眨眼/歪头小动作，停顿一下再播，自然不鬼畜
  const fwd = [0, 1, 2, 3, 4].filter(ok);
  const seg = fwd.length >= 2 ? fwd : [0];
  const pause = Array(10).fill(seg[0]);
  return { frames: [...pause, ...seg, seg[seg.length - 1], ...seg.slice(0, -1).reverse()], stepMs: 180 };
}

function sheetPos(n) {
  const col = n % 5;
  const row = Math.floor(n / 5);
  return `${col * 25}% ${row * 25}%`;
}

// 2026-12-09 广场 v3（路线 A：去贴纸化）——彻底移除硬贴在角色身上/脚边的实体道具，
// 改用《动物森友会》式「头顶漫画思考泡泡」承载精绘微缩状态图标 + 轻柔氛围微效，角色本身只演原生一体姿态与序列帧，零穿模、全形象和谐统一。
const PROP_ASSET_MAP = Object.freeze({
  coding: 'coding',
  working: 'coding',
  meeting: 'meeting',
  ppt: 'ppt',
  writing: 'writing',
  discuss: 'writing',
  research: 'research',
  focus: 'focus',
  coffee: 'coffee',
  lunch: 'lunch',
  recharge: 'recharge',
  stretch: 'recharge',
  offwork: 'coffee',
  idle: 'coffee',
  sleep: 'sleep',
});

const PROP_CLASS_MAP = Object.freeze({
  coding: 'prop-coding',
  meeting: 'prop-headset',
  ppt: 'prop-ppt',
  writing: 'prop-writing',
  research: 'prop-research',
  focus: 'prop-focus',
  coffee: 'prop-coffee',
  lunch: 'prop-lunch',
  recharge: 'prop-recharge',
  sleep: 'prop-sleep',
});

function propHtml(kind) {
  const cls = PROP_CLASS_MAP[kind];
  if (!cls) return '';
  let accent = '';
  if (kind === 'meeting') accent = '<span class="th-live" aria-hidden="true"></span>';
  else if (kind === 'coffee' || kind === 'lunch') accent = '<span class="th-steam s1"></span><span class="th-steam s2"></span>';
  else if (kind === 'sleep') accent = '<span class="th-z z1">Z</span><span class="th-z z2">z</span>';
  return `<div class="cc-thought ${cls}" aria-hidden="true">
    <div class="th-cloud">
      <img class="th-img" src="assets/community/props/${kind}.webp" alt="" draggable="false">
      ${accent}
    </div>
    <i class="th-dot d1"></i><i class="th-dot d2"></i>
  </div>`;
}

function statusPropSvg(liveStatus, status) {
  if (status === 'off' || status === 'away') return propHtml('sleep');
  const assetKey = PROP_ASSET_MAP[liveStatus];
  return assetKey ? propHtml(assetKey) : '';
}

const CUE = { typing: '⌨', sleep: '💤' };
let profileRules = null;
function evolutionForLevel(lv) {
  if (!profileRules) {
    try { profileRules = require('../core/profile/rules'); } catch { profileRules = { evolutionOf: () => ({ n: 1, head: '', wings: '', aura: '', spirit: '', wheel: '' }) }; }
  }
  const n = Number(lv) || 0;
  return n >= 1 && typeof profileRules.evolutionOf === 'function' ? profileRules.evolutionOf(n) : { n: 1, head: '', wings: '', aura: '', spirit: '', wheel: '' };
}

function createScene(el, { depth = [36, 92], minS = 0.78, maxS = 1.08, onPick = () => {} } = {}) {
  const pets = new Map();
  let seqTimer = null;
  let paused = false;

  function stepSequences() {
    if (paused) return;
    const now = Date.now();
    for (const o of pets.values()) {
      if (!o.seq || !o.seqEl || o.seqEl.hidden) continue;
      const elapsed = now + o.phaseOffset;
      const idx = Math.floor(elapsed / o.seq.stepMs) % o.seq.frames.length;
      if (idx !== o.seqIdx) {
        o.seqIdx = idx;
        o.seqEl.style.backgroundPosition = sheetPos(o.seq.frames[idx]);
      }
    }
  }

  function ensureSeqTimer() {
    if (seqTimer || paused) return;
    const anySeq = [...pets.values()].some(o => o.seq && o.seqEl && !o.seqEl.hidden);
    if (!anySeq) return;
    seqTimer = setInterval(stepSequences, 90);
  }

  function setPaused(next) {
    paused = !!next;
    if (paused && seqTimer) { clearInterval(seqTimer); seqTimer = null; }
    else if (!paused) ensureSeqTimer();
  }

  function updateProp(o) {
    const box = o.el.querySelector('.pet-props');
    if (!box) return;
    const live = (o.data && o.data.liveStatus) || '';
    const st = (o.data && o.data.status) || 'on';
    const key = (st === 'off' || st === 'away') ? 'sleep' : live;
    if (o.propKey === key) return;
    o.propKey = key;
    box.innerHTML = statusPropSvg(live, st);
  }

  function setPose(o, pose) {
    o.pose = pose;
    const s = petSrc(o.pet, pose);
    const img = o.el.querySelector('.fig img.pet-body');
    if (img && img.getAttribute('src') !== s.src) img.src = s.src;
    o.el.classList.toggle('thumb', s.thumb);

    const live = (o.data && o.data.liveStatus) || '';
    const st = (o.data && o.data.status) || 'on';
    const seqName = o.busy ? null : sequenceForStatus(st, live, s.pack);
    const seqEl = o.seqEl;
    if (seqEl && seqName && s.pack && !o.seqFailed) {
      const ver = s.pack.version && s.pack.version !== 'bundled' ? `?v=${encodeURIComponent(s.pack.version)}` : '';
      const url = `${s.pack.base}seq-${seqName}.webp${ver}`;
      if (o.seqUrl !== url) {
        o.seqUrl = url;
        o.seq = buildSeqFrames(seqName, s.pack.clipped);
        o.seqIdx = -1;
        seqEl.style.backgroundImage = `url("${url}")`;
        seqEl.style.backgroundPosition = sheetPos(o.seq.frames[0]);
      }
      seqEl.hidden = false;
      if (img) img.classList.add('seq-hidden');
      ensureSeqTimer();
    } else {
      o.seq = null;
      if (seqEl) seqEl.hidden = true;
      if (img) img.classList.remove('seq-hidden');
    }

    const cue = o.el.querySelector('.cue');
    if (cue) cue.textContent = (!live && s.thumb) ? (CUE[pose] || '') : '';
    o.el.dataset.live = (st === 'off' || st === 'away') ? 'sleep' : live;
    o.el.dataset.role = roleId(o.pet);
    updateProp(o);
  }

  function setEvolution(o, lv) {
    const ev = evolutionForLevel(lv);
    const stage = Number(ev && ev.n) || 1;
    o.el.dataset.evolve = String(stage);
    const auraEl = o.el.querySelector('.fig .ev-aura');
    const wheelEl = o.el.querySelector('.fig img.ea-wheel');
    const spiritEl = o.el.querySelector('.fig img.ev-spirit');
    if (auraEl) {
      if (stage >= 2) {
        auraEl.dataset.evolve = String(stage);
        auraEl.hidden = false;
      } else {
        delete auraEl.dataset.evolve;
        auraEl.hidden = true;
      }
    }
    if (wheelEl) {
      const wh = (ev && ev.wheel) || (stage === 4 || stage === 5 ? 'wheel-gold' : stage >= 6 ? 'wheel-legend' : '');
      if (wh) {
        const src = `assets/hub-pet/evolve/${wh}.webp`;
        if (wheelEl.getAttribute('src') !== src) wheelEl.src = src;
        wheelEl.classList.toggle('legend', stage >= 6);
        wheelEl.hidden = false;
      } else {
        wheelEl.hidden = true;
      }
    }
    if (spiritEl) {
      const sp = (ev && ev.spirit) || (stage >= 2 && stage <= 6 ? `spirit-${stage}` : '');
      if (sp) {
        const src = `assets/hub-pet/evolve/${sp}.webp`;
        if (spiritEl.getAttribute('src') !== src) spiritEl.src = src;
        spiritEl.dataset.stage = String(stage);
        spiritEl.classList.toggle('royal', stage >= 5);
        spiritEl.hidden = false;
      } else {
        delete spiritEl.dataset.stage;
        spiritEl.hidden = true;
      }
    }
  }

  function place(o, x, y, instant) {
    if (instant) o.el.style.transition = 'none';
    if (!instant && Math.abs(x - o.x) > 0.3) o.el.classList.toggle('flip', x < o.x);
    o.x = x; o.y = y;
    o.el.style.left = x + '%'; o.el.style.top = y + '%';
    const t = Math.max(0, Math.min(1, (y - depth[0]) / (depth[1] - depth[0])));
    o.el.querySelector('.wrap').style.setProperty('--s', (minS + (maxS - minS) * t).toFixed(3));
    o.el.style.zIndex = String(Math.round(y * 10));
    if (instant) { void o.el.offsetHeight; o.el.style.transition = ''; }
  }

  function add(p) {
    const pe = document.createElement('div');
    pe.className = 'cc-pet';
    const phaseMs = Math.floor(Math.random() * 2400);
    pe.style.setProperty('--pet-delay', `-${phaseMs}ms`);
    pe.innerHTML = `<div class="wrap"><div class="cc-bub"></div><div class="ring"></div><div class="shadow"></div>
      <div class="fig"><div class="cc-carry"></div><div class="ev-aura" hidden aria-hidden="true"><i class="ea-base"></i><img class="ea-wheel" alt="" draggable="false" hidden><i class="ea-ring r1"></i><i class="ea-ring r2"></i><i class="ea-orb o1"></i><i class="ea-orb o2"></i><i class="ea-orb o3"></i></div><div class="pet-seq" hidden></div><img class="pet-body" alt="" draggable="false"><img class="ev-spirit" alt="" draggable="false" hidden><div class="pet-props"></div><span class="cue"></span></div>
      <div class="nm"><i class="cc-dot"></i><span class="pn" data-i18n-skip></span><small data-i18n-skip></small></div><div class="st" data-i18n-skip></div></div>`;
    const o = {
      id: p.id, el: pe, x: p.x, y: p.y, pet: p.pet, busy: false,
      seqEl: pe.querySelector('.pet-seq'), seq: null, seqUrl: '', seqIdx: -1, seqFailed: false,
      phaseOffset: phaseMs, propKey: null,
    };
    pe.addEventListener('click', e => { e.stopPropagation(); onPick(o); });
    pe.querySelector('.fig img.pet-body').addEventListener('error', function onErr() {
      this.removeEventListener('error', onErr);
      this.src = 'assets/hub-pet/thumbs/01-cat.webp';
      pe.classList.add('thumb');
    });
    pe.querySelector('.fig img.ev-spirit').addEventListener('error', function onErr() { this.hidden = true; });
    pe.querySelector('.fig img.ea-wheel').addEventListener('error', function onErr() { this.hidden = true; });
    pe.dataset.id = p.id;
    pets.set(p.id, o);
    el.append(pe);
    update(o, p);
    place(o, p.x, p.y, true);
    return o;
  }

  function update(o, p) {
    const petChanged = p.pet && p.pet !== o.pet;
    Object.assign(o, { data: p, pet: p.pet || o.pet });
    if (petChanged) { o.seqUrl = ''; o.seqFailed = false; }
    o.el.classList.toggle('me', !!p.me);
    o.el.classList.toggle('mate', !!p.isMate);
    o.el.classList.toggle('off', p.status === 'off');
    const dotCls = ACTIVE_WORK_STATES.has(p.liveStatus) ? 'coding'
      : p.liveStatus === 'meeting' ? 'meeting'
        : p.liveStatus === 'focus' ? 'focus'
          : (p.liveStatus === 'coffee' || p.liveStatus === 'lunch' || p.liveStatus === 'offwork') ? 'life'
            : (p.liveStatus === 'stretch' || p.liveStatus === 'recharge') ? 'rest'
              : (p.status || 'on');
    o.el.querySelector('.cc-dot').className = 'cc-dot ' + dotCls;
    o.el.querySelector('.pn').textContent = p.name || '';
    o.el.querySelector('small').textContent = p.tag || '';
    o.el.querySelector('.st').textContent = p.line || '';
    setEvolution(o, p.lv);
    if (!o.busy) setPose(o, poseOf(p.status, p.liveStatus));
  }

  function sync(list) {
    const keep = new Set();
    for (const p of list) { keep.add(p.id); const o = pets.get(p.id); if (o) update(o, p); else add(p); }
    for (const [id, o] of pets) if (!keep.has(id)) { o.el.remove(); pets.delete(id); }
    if (!pets.size && seqTimer) { clearInterval(seqTimer); seqTimer = null; }
  }

  function refreshRoles() {
    for (const o of pets.values()) {
      o.seqUrl = '';
      o.seqFailed = false;
      if (!o.busy) setPose(o, poseOf(o.data && o.data.status, o.data && o.data.liveStatus));
    }
  }

  function walkTo(o, x, y, cb) {
    const d = Math.hypot((x - o.x) * 1.4, y - o.y);
    const ms = Math.max(700, d * 95);
    o.el.style.transition = `left ${ms}ms linear, top ${ms}ms linear`;
    o.el.classList.add('walk');
    place(o, x, y);
    clearTimeout(o.walkTimer);
    o.walkTimer = setTimeout(() => { o.el.classList.remove('walk'); if (cb) cb(); }, ms);
  }

  function say(o, text, ms = 3000, cls = '') {
    if (!o) return;
    const b = o.el.querySelector('.cc-bub');
    b.className = 'cc-bub show' + (cls ? ' ' + cls : '');
    b.textContent = String(text || '').slice(0, 140);
    clearTimeout(b.hideTimer);
    b.hideTimer = setTimeout(() => b.classList.remove('show'), ms);
  }
  function carry(o, glyph) { o.el.querySelector('.cc-carry').textContent = glyph || ''; o.el.classList.toggle('carrying', !!glyph); }
  function face(a, b) { a.el.classList.toggle('flip', b.x < a.x); b.el.classList.toggle('flip', a.x < b.x); }
  function sparks(x, y) {
    const r = el.getBoundingClientRect();
    for (let i = 0; i < 14; i++) {
      const s = document.createElement('div');
      s.className = 'cc-spark c' + (i % 4);
      s.style.left = (x / 100 * r.width) + 'px'; s.style.top = (y / 100 * r.height - 60) + 'px';
      const a = Math.random() * Math.PI * 2, d = 30 + Math.random() * 40;
      s.style.setProperty('--dx', Math.cos(a) * d + 'px'); s.style.setProperty('--dy', Math.sin(a) * d + 'px');
      el.append(s); setTimeout(() => s.remove(), 900);
    }
  }
  function fly(from, to, glyph) {
    const r = el.getBoundingClientRect();
    const f = document.createElement('div');
    f.className = 'cc-fly'; f.textContent = glyph;
    f.style.left = (from.x / 100 * r.width - 14) + 'px'; f.style.top = (from.y / 100 * r.height - 120) + 'px';
    el.append(f);
    requestAnimationFrame(() => { f.style.left = (to.x / 100 * r.width - 14) + 'px'; f.style.top = (to.y / 100 * r.height - 130) + 'px'; f.style.transform = 'scale(.6)'; f.style.opacity = '.2'; });
    setTimeout(() => f.remove(), 950);
  }
  // 走到对方身边，做一件事，再走回原位。
  function visit(a, b, { glyph = '', lines = [], gap = 2800, deliver = false, onArrive, onDone } = {}) {
    if (!a || !b || a.busy) return false;
    a.busy = true; const home = [a.x, a.y];
    if (glyph) carry(a, glyph);
    const tx = b.x + (b.x > a.x ? -8 : 8);
    walkTo(a, tx, b.y + 0.5, () => {
      face(a, b);
      setPose(a, 'happy'); if (b.data && b.data.status !== 'away' && b.data.status !== 'off') setPose(b, 'happy');
      if (onArrive) onArrive();
      lines.forEach((t, i) => setTimeout(() => say(i % 2 ? b : a, t.text || t, i === lines.length - 1 ? 4200 : gap + 100, t.cls || ''), i * gap));
      if (deliver) setTimeout(() => { carry(a, ''); fly(a, b, glyph); setTimeout(() => sparks(b.x, b.y), 850); }, 900);
      setTimeout(() => {
        setPose(b, poseOf(b.data && b.data.status, b.data && b.data.liveStatus));
        carry(a, '');
        walkTo(a, home[0], home[1], () => { a.el.classList.remove('flip'); a.busy = false; setPose(a, poseOf(a.data && a.data.status, a.data && a.data.liveStatus)); if (onDone) onDone(); });
      }, Math.max(lines.length * gap + 1200, deliver ? 2600 : 0));
    });
    return true;
  }
  function select(id) { for (const [k, o] of pets) o.el.classList.toggle('sel', k === id); }
  return { pets, get: id => pets.get(id), sync, walkTo, say, setPose, carry, visit, sparks, select, place, setPaused, refreshRoles };
}

// ---- 像我（2026-11-28 蒸馏自己 › 应用到社区）----
const PROPS = [[/仿真|simulat/i, '🖥'], [/PPT|汇报|胶片/i, '📊'], [/3GPP|协议|标准/i, '📘'], [/波束|beam/i, '📡'], [/调度|RRM|资源/i, '🗓'], [/\bAI\b|模型|Agent/i, '🤖']];
function propFor(topics) {
  for (const t of Array.isArray(topics) ? topics : []) {
    const text = typeof t === 'string' ? t : '';
    const hit = PROPS.find(([re]) => re.test(text));
    if (hit) return hit[1];
  }
  return '';
}
function visitChance(dailyMsgs) {
  const n = Math.max(0, Number(dailyMsgs) || 0);
  return Math.min(0.12, 0.015 + n / 1000);
}
function selfPlan(view) {
  if (!view || typeof view !== 'object') return null;
  const habits = view.habits || {};
  const bubbles = (Array.isArray(view.examples) ? view.examples : []).filter(t => typeof t === 'string' && t);
  const tags = (Array.isArray(view.tags) ? view.tags : []).filter(t => typeof t === 'string' && t);
  return { chance: visitChance(habits.dailyMsgs), prop: propFor(habits.topics), bubbles, tag: tags[0] || '' };
}
async function loadSelfPlan(ipcRenderer) {
  try {
    const r = await ipcRenderer?.invoke?.('self-distill:for-target', { target: 'community' });
    if (!r || r.ok === false) return null;
    return selfPlan(r.view !== undefined ? r.view : r.result !== undefined ? r.result : r);
  } catch { return null; }
}

module.exports = {
  createScene,
  petSrc,
  roleId,
  poseOf,
  esc,
  propFor,
  visitChance,
  selfPlan,
  loadSelfPlan,
  registerRolePacks,
  statusPropSvg,
  sequenceForStatus,
  buildSeqFrames,
};
