'use strict';
// 分辨发言人（2026-11-07 用户确认要做）。转写组件给每句话（≥1 秒）算一个声纹向量（3D-Speaker CAM++，192 维单位向量），
// 这里按会议在线聚类：和已有发言人的平均声纹余弦相似度 ≥ THRESHOLD 就归给最像的那位，否则记为新发言人。
// 麦克风和系统声音分开聚类：同一个人很少同时出现在两路里，两路的音色也被各自的设备改变了。
// 阈值：合成三人会议上 0.4–0.6 都分得开；换成 6 个合成声音（4 男 2 女）时 0.5 会把相近的男声并成一人（6 人聚成 4 人），
// 0.6 聚成 5 人、0.75 才全分开但真人声音起伏大、会被拆碎。并错了用户没法改，拆开了可以把两位改成同一个名字，所以宁拆勿并，取 0.6。
const THRESHOLD = 0.6;
const MAX_SPEAKERS = 12;
const INHERIT_MS = 4000;
// 男女标注（2026-11-30 用户要求）：转写组件每句回一个基频（声音高低，Hz），这里按发言人累计成时长加权中位数。
// 成年男声多在 85–155 Hz、女声多在 165–255 Hz；攒够 8 秒有基频的语音才定，155–175 Hz 之间不定，免得把偏高的男声、偏低的女声标反。
// 定了以后只有中位数越过对面门限 20 Hz 以上才改，同一人在纪要里不来回换名字。
// 合成多口音会议上，偏高的男声（约 150–180 Hz）会留在不定区，照旧叫「发言人N」。
const PITCH = Object.freeze({ minSeconds: 8, male: 155, female: 175, flip: 20, bin: 5 });
const GENDER_WORD = { m: '男', f: '女' };

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const unit = v => { const n = Math.sqrt(dot(v, v)) || 1; return v.map(x => x / n); };
const escapeRe = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function book(m) { return (m.speakers ||= { next: 1, list: [] }); }

// 自动名：定了男女是「发言人男1 / 发言人女1」（男女各自按定性先后编号，定了不变），没定是「发言人N」；用户起的名字一律优先。
const autoLabel = s => s.gender && s.genderNo ? `发言人${GENDER_WORD[s.gender]}${s.genderNo}` : `发言人${s.id}`;
const display = s => s.name || autoLabel(s);

// 纪要里已经写成旧名字的负责人、提议人一并换成新名字（模拟评测里较强的模型也会把行动项记在「发言人N」名下）。
function replaceInSummary(m, before, after) {
  if (m.summary && before !== after) m.summary = m.summary.replace(new RegExp(escapeRe(before) + '(?!\\d)', 'g'), after);
}

// AI 写回的纪要、回答里把每位发言人的「发言人<编号>」和旧自动名统一换成当前显示名：
// 定性或改名那一刻若有一轮理解在途，它是按旧名字写的，回来时要对齐界面（一次替换，不会连环替换）。
function canonical(m, text) {
  if (!text) return text;
  const map = new Map();
  for (const s of m.speakers?.list || []) { const name = display(s); for (const old of [`发言人${s.id}`, autoLabel(s)]) if (old !== name) map.set(old, name); }
  if (!map.size) return text;
  const re = new RegExp('(' + [...map.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join('|') + ')(?!\\d)', 'g');
  return text.replace(re, k => map.get(k));
}

function weightedMedian(hist) {
  const bins = Object.keys(hist).map(Number).sort((a, b) => a - b), total = bins.reduce((n, k) => n + hist[k], 0);
  let run = 0;
  for (const k of bins) { run += hist[k]; if (run >= total / 2) return k; }
  return null;
}

// 一句话的基频记到发言人名下（5 Hz 一格的时长直方图，存储小、能算中位数），攒够了就定男女。
function addPitch(m, s, f0, seconds) {
  if (!Number.isFinite(f0) || f0 < 50 || f0 > 500 || !(seconds > 0)) return;
  const p = (s.pitch ||= { seconds: 0, hist: {} }), key = Math.round(f0 / PITCH.bin) * PITCH.bin;
  p.hist[key] = Math.round(((p.hist[key] || 0) + seconds) * 100) / 100;
  p.seconds = Math.round((p.seconds + seconds) * 100) / 100;
  if (p.seconds < PITCH.minSeconds) return;
  const median = p.median = weightedMedian(p.hist);
  let next = s.gender || '';
  if (!next) next = median < PITCH.male ? 'm' : median > PITCH.female ? 'f' : '';
  else if (next === 'm' && median > PITCH.female + PITCH.flip) next = 'f';
  else if (next === 'f' && median < PITCH.male - PITCH.flip) next = 'm';
  if (next === (s.gender || '')) return;
  const b = book(m), before = display(s);
  b.genderNext ||= { m: 1, f: 1 };
  s.gender = next; s.genderNo = b.genderNext[next]++;
  replaceInSummary(m, before, display(s));
}

// 返回发言人编号；短句没有声纹时，紧跟同一路上一句（4 秒内）的算同一个人，否则不标。
// pitch：这句的 { f0, seconds }；只有按声纹认定的句子计入男女判断，继承来的短句可能认错人。
function assign(m, track, voice, at, pitch) {
  const b = book(m);
  if (!Array.isArray(voice) || voice.length < 16) {
    const prev = [...m.events].reverse().find(e => e.kind === 'transcript' && e.track === track);
    return prev?.speaker && at - (prev.end ?? prev.at) <= INHERIT_MS ? prev.speaker : null;
  }
  const v = unit(voice);
  let best = null, score = -1;
  for (const s of b.list) if (s.track === track && s.centroid.length === v.length) { const c = dot(unit(s.centroid), v); if (c > score) { score = c; best = s; } }
  const full = b.list.length >= MAX_SPEAKERS;
  if (!best || (score < THRESHOLD && !full)) {
    best = { id: b.next++, track, name: '', n: 1, centroid: v.map(x => Math.round(x * 1e4) / 1e4) };
    b.list.push(best);
  } else {
    // 平均声纹按句数加权，越聊越稳；四位小数够用，省存储。
    best.centroid = best.centroid.map((x, i) => Math.round(((x * best.n + v[i]) / (best.n + 1)) * 1e4) / 1e4); best.n++;
  }
  addPitch(m, best, pitch?.f0, pitch?.seconds);
  return best.id;
}

function names(m) {
  const out = {};
  for (const s of m.speakers?.list || []) out[s.id] = display(s);
  return out;
}

function rename(m, id, name) {
  const s = (m.speakers?.list || []).find(x => x.id === Number(id));
  if (!s) throw new Error('没有这位发言人');
  const before = display(s);
  s.name = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  replaceInSummary(m, before, display(s));
}

// 界面和导出只要名字与句数，不带声纹。auto：不改名时的自动名；guessed：显示名里的男女是按声音推测的。
function publicList(m) { return (m.speakers?.list || []).map(s => ({ id: s.id, track: s.track, name: s.name, label: display(s), auto: autoLabel(s), guessed: !s.name && !!s.gender, lines: s.n })); }

module.exports = { assign, names, rename, publicList, autoLabel, display, canonical, THRESHOLD, PITCH };
