'use strict';
// 社区 › 广场 v2（2026-12-09 精致 2.5D 共享工位庭院）：
// 1) 统一在线口径：全页只保留唯一全站在线数，庭院诚实标注「本厅同场 N 位 · 来自全站 M 位在线同行」并支持「换一批」；
// 2) 全形象动态动作：加载本机已装桌宠包（含 Claude 娘、鲸鱼娘、GPT 娘等），叠加 5×5 序列帧与开会戴耳机/敲键盘/咖啡等 15 种状态动态道具；
// 3) 四大功能区自动落座：共享长桌区、静音会议角、咖啡吧台、庭院草坪，切状态会走到对应区域并换装；
// 4) 沉浸大画幅 + 悬浮毛玻璃轻胶囊 + 可收起同行抽屉，去掉堆叠栏与原生粗滚动条。
const { createScene, petSrc, esc, loadSelfPlan, registerRolePacks } = require('./community-scene');
const {
  summarizeSourceStatus,
  buildSuperPlaza,
  plazaHeadline,
  superCardAction,
  superCardBadges,
  SCENES: SKILL_SCENES,
  sceneShowcase,
  sceneCounts,
  planNewcomerPack,
} = require('./community-skill-corner');

const num = n => Number(n || 0).toLocaleString('en-US');
const ZONE_NAMES = { yellow: '黄区', green: '绿区', blue: '蓝区', other: '其他' };

const STATUS_META = Object.freeze({
  working: { id: 'working', label: '搬砖 ing', short: '搬砖', icon: '⚡', tone: 'coding', group: 'work', zone: 'desk' },
  coding: { id: 'coding', label: '码代码 ing', short: '码代码', icon: '💻', tone: 'coding', group: 'work', zone: 'desk' },
  meeting: { id: 'meeting', label: '开会 ing', short: '开会', icon: '🎧', tone: 'meeting', group: 'work', zone: 'meeting' },
  ppt: { id: 'ppt', label: '肝 PPT ing', short: '肝 PPT', icon: '📊', tone: 'coding', group: 'work', zone: 'desk' },
  writing: { id: 'writing', label: '写材料 ing', short: '写材料', icon: '📝', tone: 'coding', group: 'work', zone: 'desk' },
  research: { id: 'research', label: '查资料 ing', short: '查资料', icon: '🔎', tone: 'coding', group: 'work', zone: 'desk' },
  discuss: { id: 'discuss', label: '讨论碰撞', short: '讨论', icon: '💬', tone: 'coding', group: 'work', zone: 'meeting' },
  focus: { id: 'focus', label: '闭关专注', short: '专注', icon: '🎯', tone: 'focus', group: 'work', zone: 'meeting' },
  coffee: { id: 'coffee', label: '喝咖啡续命', short: '喝咖啡', icon: '☕', tone: 'life', group: 'life', zone: 'coffee' },
  lunch: { id: 'lunch', label: '干饭中', short: '干饭', icon: '🍜', tone: 'life', group: 'life', zone: 'coffee' },
  stretch: { id: 'stretch', label: '伸个懒腰', short: '伸懒腰', icon: '🙆', tone: 'rest', group: 'life', zone: 'lawn' },
  recharge: { id: 'recharge', label: '短暂休整', short: '休整中', icon: '🔋', tone: 'rest', group: 'life', zone: 'lawn' },
  offwork: { id: 'offwork', label: '准备下班', short: '准下班', icon: '🎒', tone: 'life', group: 'life', zone: 'coffee' },
  idle: { id: 'idle', label: '小憩中', short: '小憩', icon: '🌿', tone: 'idle', group: 'life', zone: 'lawn' },
  sleep: { id: 'sleep', label: '打盹中', short: '打盹', icon: '💤', tone: 'sleep', group: 'life', zone: 'lawn' },
});

const ACTIVE_WORK_STATES = new Set(['working', 'coding', 'ppt', 'writing', 'research', 'discuss']);
const LIFE_STATES = new Set(['coffee', 'lunch', 'stretch', 'recharge', 'offwork']);
// 2026-12-09 广场 v2.2（按用户确认 2A）：收拢到 10 个高频招牌状态，每一个都配精绘手绘微缩道具 + 氛围特效 + 专属互动。
const WORK_STATUS_CHOICES = ['coding', 'meeting', 'ppt', 'writing', 'research', 'focus'];
const LIFE_STATUS_CHOICES = ['coffee', 'lunch', 'recharge', 'sleep'];
const STATUS_ORDER = ['coding', 'meeting', 'ppt', 'writing', 'research', 'focus', 'coffee', 'lunch', 'recharge', 'working', 'discuss', 'idle'];
const PROP_THUMB_BY_STATUS = Object.freeze({
  coding: 'assets/community/props/coding.webp',
  working: 'assets/community/props/coding.webp',
  meeting: 'assets/community/props/meeting.webp',
  ppt: 'assets/community/props/ppt.webp',
  writing: 'assets/community/props/writing.webp',
  discuss: 'assets/community/props/writing.webp',
  research: 'assets/community/props/research.webp',
  focus: 'assets/community/props/focus.webp',
  coffee: 'assets/community/props/coffee.webp',
  lunch: 'assets/community/props/lunch.webp',
  recharge: 'assets/community/props/recharge.webp',
  stretch: 'assets/community/props/recharge.webp',
  offwork: 'assets/community/props/coffee.webp',
  idle: 'assets/community/props/coffee.webp',
  sleep: 'assets/community/props/sleep.webp',
});

const STAGE_CAPACITY = 18;

const GREET_META = Object.freeze({
  wave: { kind: 'wave', glyph: '👋', label: '打个招呼', past: '向你打了个招呼', line: n => `嗨 ${n}，一起加油 👋` },
  coffee: { kind: 'coffee', glyph: '☕', label: '递杯咖啡', past: '给你递了杯咖啡', line: n => `${n}辛苦啦，递一杯咖啡 ☕` },
  night: { kind: 'night', glyph: '🌙', label: '加班辛苦啦', past: '说夜深辛苦啦', line: n => `${n}夜深辛苦啦，早点休息 🌙` },
});

// 对应 2.5D 庭院插画的 4 个功能区落座点（日景/夜景构图完全一致，彼此留足间距避免名牌与挂件相碰）：
// desk = 中左共享木质长桌露台；meeting = 右上弧形木玻静音会议亭；coffee = 右下木质咖啡吧前石砖坪；lawn = 左下阳光草坪懒人沙发区。
const ZONE_SPOTS = Object.freeze({
  desk: [
    [25, 55], [39, 52], [49, 61], [14, 62], [30, 69], [46, 49], [20, 48], [43, 70],
  ],
  meeting: [
    [61, 48], [71, 55], [55, 55], [64, 59], [67, 45],
  ],
  coffee: [
    [67, 73], [77, 81], [57, 81], [72, 67], [65, 86],
  ],
  lawn: [
    [22, 79], [36, 83], [12, 75], [46, 85], [29, 86], [51, 75],
  ],
});
const OVERFLOW_SPOTS = Object.freeze([
  [51, 65], [38, 72], [53, 72], [20, 71], [77, 67], [48, 56],
]);

function zoneForStatus(liveStatus, status) {
  if (status === 'off' || status === 'away') return 'lawn';
  const meta = STATUS_META[liveStatus];
  return meta ? meta.zone : 'desk';
}

function assignZoneSpots(list) {
  const used = { desk: 0, meeting: 0, coffee: 0, lawn: 0 };
  let overflowIdx = 0;
  return list.map(p => {
    const z = zoneForStatus(p.liveStatus, p.status);
    const pool = ZONE_SPOTS[z] || ZONE_SPOTS.desk;
    let pt;
    if (used[z] < pool.length) {
      pt = pool[used[z]];
      used[z] += 1;
    } else {
      // 优先去相邻空区，再走露台公共空位
      const alt = ['desk', 'lawn', 'coffee', 'meeting'].find(k => used[k] < ZONE_SPOTS[k].length);
      if (alt) {
        pt = ZONE_SPOTS[alt][used[alt]];
        used[alt] += 1;
      } else {
        pt = OVERFLOW_SPOTS[overflowIdx % OVERFLOW_SPOTS.length];
        overflowIdx += 1;
      }
    }
    return { ...p, x: pt[0], y: pt[1], zone: z };
  });
}

let profileRules = null;
function evolutionLabel(lv) {
  if (!profileRules) {
    try { profileRules = require('../core/profile/rules'); } catch { profileRules = { evolutionOf: () => ({ name: '' }) }; }
  }
  const n = Number(lv) || 0;
  if (n < 5 || typeof profileRules.evolutionOf !== 'function') return '';
  const ev = profileRules.evolutionOf(n);
  return ev && ev.name ? ev.name : '';
}

function isNightHour(date = new Date()) {
  const h = date.getHours();
  return h >= 20 || h < 6;
}

function greetKindsForHour(date = new Date()) {
  return isNightHour(date) ? ['wave', 'coffee', 'night'] : ['wave', 'coffee'];
}

// 兼容旧单测：把排行榜各榜条目按昵称合成公开名片。
function people(board, crew, { limit = 15 } = {}) {
  const boards = (board && board.boards) || {};
  const fresh = !(board && board.stale);
  const byNick = new Map();
  const put = (e, k, v) => {
    if (!e || !e.nick) return;
    const p = byNick.get(e.nick) || { id: 'b:' + e.nick, nick: e.nick, pet: e.pet || '', me: !!e.me };
    if (e.pet && !p.pet) p.pet = e.pet;
    if (e.me) p.me = true;
    if (k) p[k] = v;
    if (e.lv != null && p.lv == null) p.lv = Number(e.lv) || 0;
    if (fresh && typeof e.on === 'boolean') p.on = p.on || e.on;
    byNick.set(e.nick, p);
  };
  for (const e of boards.level || []) put(e, 'wxp', e.wxp);
  for (const e of boards.wxp || []) put(e, 'wxp', e.value);
  for (const e of boards.streak || []) put(e, 'streak', e.value);
  for (const e of boards.ach || []) put(e, 'ach', e.value);
  for (const e of boards.wtok || []) put(e, 'wtok', e.value);
  const me = crew && crew.me ? crew.me : null;
  const out = [];
  const selfCard = (board && (board.me || board.mePending)) || null;
  const meNick = (selfCard && selfCard.nick) || (crew && crew.nick) || '我';
  const meLv = (board && board.me && board.me.values && board.me.values.lv) || (selfCard && selfCard.lv) || null;
  out.push({
    id: 'me',
    me: true,
    nick: meNick,
    pet: (crew && crew.pet) || (selfCard && selfCard.pet) || '01-cat',
    status: me ? me.status : 'on',
    sig: me ? me.sig : '',
    lv: meLv,
  });
  const rest = [...byNick.values()].filter(p => !p.me && (!meNick || meNick === '我' || p.nick !== meNick));
  rest.sort((a, b) => (b.on === true) - (a.on === true));
  for (const p of rest.slice(0, Math.max(0, limit - 1))) {
    out.push({ ...p, status: p.on === true ? 'on' : p.on === false ? 'off' : 'unknown' });
  }
  return out;
}

// 活人广场同行池：优先读取收件机下发的 activePeers（支持最多 64 位供「换一批」轮换），老收件机平滑回退到 people()。
function livePeers(board, crew, { limit = 64, myStatus = '' } = {}) {
  const fresh = !(board && board.stale);
  const selfCard = (board && (board.me || board.mePending)) || null;
  const meNick = (selfCard && selfCard.nick) || (crew && crew.nick) || '我';
  const meLv = (board && board.me && board.me.values && board.me.values.lv) || (selfCard && selfCard.lv) || null;
  const meLive = myStatus || (board && board.me && board.me.st) || '';
  const meEntry = {
    id: 'me',
    me: true,
    nick: meNick,
    pet: (crew && crew.pet) || (selfCard && selfCard.pet) || '01-cat',
    status: 'on',
    liveStatus: STATUS_META[meLive] ? meLive : '',
    lv: meLv,
    wxp: (board && board.me && board.me.values && board.me.values.wxp) || 0,
    streak: (board && board.me && board.me.values && board.me.values.streak) || 0,
    ach: (board && board.me && board.me.values && board.me.values.ach) || 0,
  };
  const rawPeers = Array.isArray(board && board.activePeers) ? board.activePeers : [];
  if (!rawPeers.length) {
    const legacy = people(board, crew, { limit });
    legacy[0] = meEntry;
    return legacy;
  }
  const rest = [];
  const seen = new Set();
  for (const p of rawPeers) {
    if (!p || !p.nick || p.me) continue;
    if (meNick && meNick !== '我' && p.nick === meNick && !p.toToken) continue;
    const key = p.toToken || ('n:' + p.nick);
    if (seen.has(key)) continue;
    seen.add(key);
    const on = fresh ? p.on === true : null;
    const st = fresh && on && STATUS_META[p.st] ? p.st : '';
    rest.push({
      id: p.toToken ? 'p:' + p.toToken : 'b:' + p.nick,
      me: false,
      nick: p.nick,
      pet: p.pet || '01-cat',
      lv: Number(p.lv) || 1,
      wxp: Number(p.wxp) || 0,
      streak: Number(p.streak) || 0,
      ach: Number(p.ach) || 0,
      on: on === true,
      status: on === true ? 'on' : on === false ? 'off' : 'unknown',
      liveStatus: st,
      toToken: p.toToken || '',
    });
  }
  // 2026-12-10：不再把 coding 强行堆到前排，改为在线优先 + 按状态轮询交错排布，本厅自然呈现真实多样状态。
  const onBuckets = new Map();
  const onNoSt = [];
  const offPeers = [];
  for (const p of rest) {
    if (p.status !== 'on') { offPeers.push(p); continue; }
    if (!p.liveStatus) { onNoSt.push(p); continue; }
    if (!onBuckets.has(p.liveStatus)) onBuckets.set(p.liveStatus, []);
    onBuckets.get(p.liveStatus).push(p);
  }
  const byWxp = (a, b) => (b.wxp - a.wxp);
  for (const arr of onBuckets.values()) arr.sort(byWxp);
  onNoSt.sort(byWxp);
  offPeers.sort(byWxp);
  const ordered = [];
  const bucketTier = k => (k === 'idle' || k === 'sleep' ? 0 : 1);
  const bucketArrs = [...onBuckets.entries()]
    .sort((a, b) => (bucketTier(b[0]) - bucketTier(a[0])) || (b[1][0].wxp - a[1][0].wxp))
    .map(e => e[1]);
  let r = 0;
  while (ordered.length < Math.max(0, limit - 1) && bucketArrs.length) {
    let hit = false;
    for (const arr of bucketArrs) {
      if (r < arr.length) {
        ordered.push(arr[r]);
        hit = true;
        if (ordered.length >= Math.max(0, limit - 1)) break;
      }
    }
    if (!hit) break;
    r += 1;
  }
  for (const p of onNoSt) { if (ordered.length >= Math.max(0, limit - 1)) break; ordered.push(p); }
  for (const p of offPeers) { if (ordered.length >= Math.max(0, limit - 1)) break; ordered.push(p); }
  return [meEntry, ...ordered];
}

// 从同行池里抽取当前厅里的同场同行（始终保留「我」，其余按 batchIndex 轮换，供「换一批」使用）。
function pickBatch(peers, batchIndex = 0, capacity = STAGE_CAPACITY) {
  const list = Array.isArray(peers) ? peers : [];
  if (list.length <= capacity) return { items: list, batchCount: 1, batchIndex: 0 };
  const me = list.find(p => p && p.me) || null;
  const others = list.filter(p => p && !p.me);
  const perBatch = Math.max(1, capacity - (me ? 1 : 0));
  const batchCount = Math.max(1, Math.ceil(others.length / perBatch));
  const idx = ((Number(batchIndex) || 0) % batchCount + batchCount) % batchCount;
  const start = idx * perBatch;
  let slice = others.slice(start, start + perBatch);
  if (slice.length < perBatch && others.length >= perBatch) {
    slice = [...slice, ...others.slice(0, perBatch - slice.length)];
  }
  return { items: me ? [me, ...slice] : slice, batchCount, batchIndex: idx };
}

function statusSummaryOf(board, peers = []) {
  const raw = board && board.statusCounts && typeof board.statusCounts === 'object' ? board.statusCounts : null;
  const out = Object.fromEntries(STATUS_ORDER.map(k => [k, 0]));
  if (raw && Object.values(raw).some(v => Number(v) > 0)) {
    for (const k of STATUS_ORDER) {
      out[k] = k === 'idle' ? (Number(raw.idle) || 0) + (Number(raw.sleep) || 0) : (Number(raw[k]) || 0);
    }
    return out;
  }
  for (const p of peers) {
    if (!p || p.status === 'off') continue;
    const key = p.liveStatus === 'sleep' ? 'idle' : p.liveStatus;
    if (key && key in out) out[key] += 1;
  }
  return out;
}

function filterLivePeers(peers, filter = 'all') {
  const list = Array.isArray(peers) ? peers : [];
  if (filter === 'all') return list;
  return list.filter(p => {
    if (!p) return false;
    if (filter === 'idle') return p.liveStatus === 'idle' || p.liveStatus === 'sleep';
    return p.liveStatus === filter;
  });
}

// 兼容旧单测：人数统计。
function headcount(list, board) {
  const boards = (board && board.boards) || {};
  const nicks = new Set();
  for (const k of Object.keys(boards)) for (const e of boards[k] || []) if (e && e.nick && !e.me) nicks.add(e.nick);
  if (Array.isArray(board && board.activePeers)) {
    for (const p of board.activePeers) if (p && p.nick && !p.me) nicks.add(p.nick);
  }
  const known = list.some(p => !p.me && (typeof p.on === 'boolean' || p.status === 'on' || p.status === 'off'));
  return { shown: list.length, online: list.filter(p => p.me || p.status === 'on' || p.on === true).length, listed: nicks.size + 1, known };
}

function facts(p) {
  const f = [];
  if (p.lv) f.push(`Lv.${num(p.lv)}`);
  const ev = evolutionLabel(p.lv);
  if (ev) f.push(ev);
  if (p.wxp) f.push(`本周活力 ${num(p.wxp)}`);
  if (p.streak) f.push(`连胜 ${num(p.streak)} 天`);
  if (p.ach) f.push(`成就 ${num(p.ach)} 枚`);
  return f;
}

const STATUS_BUBBLES = Object.freeze({
  coding: ['差最后一行就跑通了…', '这波重构丝滑 ✨', '逻辑理顺，起飞！'],
  working: ['手头任务稳步推进中 ⚡', '把这一块收个尾~'],
  meeting: ['🎧 正在开会中，散会聊', '🎧 认真记笔记中…'],
  ppt: ['这一页再对齐 1 像素…', '结论先放第一页 📊'],
  writing: ['提纲拉通了，开写！', '字字斟酌打磨中 📝'],
  research: ['挖到一篇宝藏文档 🔎', '交叉核对一下数据…'],
  discuss: ['这个思路太妙了 💬', '一起碰撞一下方案~'],
  focus: ['🎯 闭关专注中，冲刺这一波', '🎯 25 分钟深度沉浸中'],
  coffee: ['续一杯拿铁，满血复活 ☕', '咖啡香气救我狗命 ☕'],
  lunch: ['干饭不积极，思想有问题 🍜', '加个溏心蛋犒劳自己 🍜'],
  recharge: ['大脑散热 5 分钟 🔋', '电量回升到 80% 啦 🔋'],
  stretch: ['起来活动活动肩颈 🙆'],
  offwork: ['收尾整理，准备下班 🎒'],
  sleep: ['呼噜… 暂时休眠中 💤'],
});

function milestoneBubbleFor(p) {
  if (!p) return '';
  const pool = STATUS_BUBBLES[p.liveStatus];
  if (pool && pool.length) {
    const seed = String(p.nick || p.id || '').split('').reduce((n, ch) => n + ch.charCodeAt(0), 0);
    return pool[seed % pool.length];
  }
  if (p.streak >= 5) return `🔥 工作日连胜 ${num(p.streak)} 天`;
  if (p.ach >= 6) return `🏆 已点亮 ${num(p.ach)} 枚成就`;
  if (p.lv >= 5) return `🚀 已升级到 Lv.${num(p.lv)}`;
  if (p.wxp >= 200) return `⚡ 本周活力 ${num(p.wxp)}`;
  return '';
}

function tailoredGreetLabel(kind, liveStatus) {
  if (kind === 'coffee') {
    if (liveStatus === 'meeting') return '悄悄放杯咖啡';
    if (liveStatus === 'focus') return '放杯咖啡打气';
    if (liveStatus === 'coffee' || liveStatus === 'recharge') return '碰一杯咖啡';
    if (liveStatus === 'lunch') return '饭后递杯咖啡';
    return '递杯续命咖啡';
  }
  if (kind === 'wave') {
    if (liveStatus === 'meeting') return '散会加油';
    if (liveStatus === 'focus') return '默默点赞';
    if (liveStatus === 'recharge') return '一起充会儿电';
    return '打个招呼';
  }
  return (GREET_META[kind] && GREET_META[kind].label) || '打个招呼';
}

function tailoredStatusNote(liveStatus) {
  if (liveStatus === 'meeting') return '🎧 对方正在开会，问候会静音留在桌宠小圆点里，散会后看到';
  if (liveStatus === 'focus') return '🎯 对方闭关专注中，送出的心意会静音等到结束后再提醒';
  if (liveStatus === 'sleep') return '💤 对方暂时打盹中，回来打开电脑就能收到你的心意';
  if (liveStatus === 'coffee' || liveStatus === 'lunch' || liveStatus === 'recharge') return '✨ 对方正在放松充电，正好顺手打个招呼碰个杯';
  return '';
}

// 兼容旧单测导出
function filterCatalogItems(items, { kind = 'all', category = 'all', query = '', installed = {} } = {}) {
  const q = String(query || '').trim().toLowerCase();
  return (Array.isArray(items) ? items : []).filter(it => {
    if (!it) return false;
    if (kind === 'installed') {
      if (!installed[it.id]?.installed) return false;
    } else if (kind !== 'all' && it.kind !== kind) {
      return false;
    }
    if (category !== 'all' && it.category !== category) return false;
    if (q) {
      const hay = `${it.title || ''} ${it.summary || ''} ${it.authorQuote || ''} ${it.slug || ''} ${CAT_LABEL[it.category] || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function pickSerendipityItem(items, installed = {}, lastId = '', rand = Math.random) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return null;
  const uninstalled = list.filter(it => !installed[it.id]?.installed);
  let pool = uninstalled.length ? uninstalled : list;
  if (pool.length > 1 && lastId) pool = pool.filter(it => it.id !== lastId);
  const idx = Math.floor(Math.max(0, Math.min(0.999999, Number(rand()) || 0)) * pool.length);
  return pool[idx] || pool[0] || null;
}

function clockHHMM(at) {
  if (!at) return '';
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatGreetReplyText(res, nick, kind) {
  const g = GREET_META[kind] || GREET_META.wave;
  const who = nick || '这位同事';
  if (!res || !res.ok) return (res && res.error) || '问候暂未送达，请稍后再试';
  if (res.mode === 'uplink' || res.queued) return `已排入跨区同步，约 1 小时内把「${g.label}」送到「${who}」桌宠 ${g.glyph}`;
  return `已向「${who}」送出${g.label}，几分钟内对方桌宠会收到 ${g.glyph}`;
}

function createSquare({
  host,
  ipcRenderer,
  getBoard,
  getCrew,
  toast,
}) {
  const invoke = (name, req) => ipcRenderer.invoke('community:' + name, req || {}).catch(e => ({ ok: false, error: e.message }));
  const root = document.createElement('div');
  root.className = 'cmy-sub sq-v2';
  root.dataset.sub = 'square';
  root.innerHTML = `<div class="sq-stage sq-v2-stage" data-slot="stage">
      <div class="cc-scene sq-v2-scene" data-slot="scene">
        <img class="bg" src="assets/community/plaza-day.webp" alt="">
        <div class="sq-ambient" aria-hidden="true">
          <i class="sq-mote m1"></i><i class="sq-mote m2"></i><i class="sq-mote m3"></i>
          <i class="sq-mote m4"></i><i class="sq-mote m5"></i><i class="sq-mote m6"></i>
        </div>
        <div class="sq-zone-tags" data-slot="zonetags">
          <button type="button" class="sq-ztag z-desk" data-sq-zone="desk" title="点击筛选共享工位同行">共享工位</button>
          <button type="button" class="sq-ztag z-meeting" data-sq-zone="meeting" title="点击筛选静音会议角同行">静音会议角</button>
          <button type="button" class="sq-ztag z-coffee" data-sq-zone="coffee" title="点击筛选咖啡茶水吧同行">咖啡茶水吧</button>
          <button type="button" class="sq-ztag z-lawn" data-sq-zone="lawn" title="点击筛选庭院休息区同行">庭院休息区</button>
        </div>
        <div class="sq-top-hud" data-slot="tophud">
          <div class="sq-hud-pill sq-hud-pulse" data-slot="pulse"></div>
          <div class="sq-hud-actions" data-slot="actions"></div>
        </div>
        <div class="sq-bottom-hud" data-slot="bottomhud">
          <span class="sq-room-cap" data-slot="count"></span>
          <div class="sq-filter-dock" data-slot="filters"></div>
        </div>
        <div class="sq-pet-pop" data-slot="petpop" hidden></div>
        <div class="sq-float-pop" data-slot="inboxpop" hidden></div>
        <div class="sq-float-pop sq-status-pop" data-slot="statuspop" hidden></div>
        <div class="sq-float-pop sq-tips-pop" data-slot="tipspop" hidden></div>
        <div class="sq-float-pop sq-prefs-pop" data-slot="prefspop" hidden></div>
        <div class="sq-drawer" data-slot="drawer" hidden></div>
      </div>
    </div>`;
  host.append(root);

  const $ = s => root.querySelector(`[data-slot="${s}"]`);
  const sceneEl = $('scene');
  let allPeers = [];
  let scenePeers = [];
  let batchIndex = 0;
  let batchCount = 1;
  let selPet = null;
  let timer = null;
  let visible = false;
  let statusFilter = 'all';
  let zoneFilter = '';
  let inbox = [];
  let unseenCount = 0;
  let inboxOpen = false;
  let statusOpen = false;
  let tipsOpen = false;
  let prefsOpen = false;
  let drawerOpen = false;
  // 2026-12-09 公司内部「🧰 Skill 角」（实时对接 AgentCenter + 员工助手 + 内源精选与脱敏分享，不塞占位假模板）
  // 2026-12-09 超级技能与办公插件广场：按「我今天要干的活」分 6 大场景，首屏每类 12 张，按需搜全公司官方市场
  let skillScene = 'newcomer';
  let skillExpanded = false;
  let skillQuery = '';
  let skillCloud = { enabled: false, loaded: false, loading: false, stats: null, items: [], needsLogin: false, stale: false, error: '' };
  let skillCloudSearch = null; // { query, loading, items, total, error, needsLogin, stale, at }
  let skillAgcAsk = ''; // 等用户确认「先装官方市场组件」的卡片 id
  let skillDetailId = '';
  let skillBusyAt = 0;
  let skillBusyVerb = '';
  let skillBusyTimer = null;
  let skillPack = null; // { total, done, current }
  let skillRaw = { plazaList: null, commCat: null };
  let skillLoading = false;
  let skillLoaded = false;
  let skillBusyId = '';
  let skillItems = [];
  let skillTargets = [];
  let skillSourceInfo = summarizeSourceStatus({}, 0);
  let skillSubmitUrl = '';
  let skillPreview = null; // { id, title, summary } 需安全改写导入的确认态
  let skillShareOpen = false;
  let skillCandidates = null;
  let skillAudit = null; // { loading, error, report, sourceLabel }
  let skillListening = false;
  const onSkillChanged = () => { if (!tipsOpen) { skillLoaded = false; return; } void loadCompanySkills(true); };
  // 2026-12-09 广场同频静音专注（与桌宠 25 分钟番茄钟打通）与本机队友映射（纯本机比对，绝不上报关系链）
  const FOCUS_MS = 25 * 60 * 1000;
  let focusUntil = 0;
  let focusTickTimer = null;
  let localMates = [];
  let localMatesAt = 0;
  const MATES_TTL_MS = 60 * 1000;
  function matchLocalMate(nick) {
    const k = String(nick || '').trim().toLowerCase();
    if (!k || !localMates.length) return null;
    return localMates.find(m => (m.nick && m.nick.trim().toLowerCase() === k) || (m.name && m.name.trim().toLowerCase() === k)) || null;
  }
  async function refreshLocalMates(force = false) {
    if (!force && localMatesAt && Date.now() - localMatesAt < MATES_TTL_MS) return;
    if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;
    localMatesAt = Date.now();
    try {
      const r = await ipcRenderer.invoke('teammates:snapshot');
      if (r && r.ok !== false && Array.isArray(r.mates)) {
        localMates = r.mates.filter(m => m && m.id && !m.rejectedMe).map(m => ({ id: m.id, nick: m.nick || '', name: m.name || m.nick || '', online: !!m.online, avatars: Array.isArray(m.avatars) ? m.avatars.length : 0 }));
        if (visible) syncScene();
      }
    } catch { /* 非公司版或离线跳过 */ }
  }
  async function syncPetFocusState() {
    if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;
    try {
      const r = await ipcRenderer.invoke('hub-pet:get-settings');
      const u = Number(r && r.settings && r.settings.focusUntil) || 0;
      if (u > Date.now()) { focusUntil = u; armFocusTick(); }
      else if (focusUntil && focusUntil <= Date.now()) { focusUntil = 0; }
      if (visible) paintHud();
    } catch { /* 桌宠未就绪忽略 */ }
  }
  function focusMinsLeft() {
    const left = focusUntil - Date.now();
    return left > 0 ? Math.max(1, Math.ceil(left / 60000)) : 0;
  }
  function armFocusTick() {
    if (focusTickTimer) clearInterval(focusTickTimer);
    focusTickTimer = null;
    if (!(focusUntil > Date.now())) return;
    focusTickTimer = setInterval(() => {
      if (focusUntil <= Date.now()) {
        clearInterval(focusTickTimer);
        focusTickTimer = null;
        focusUntil = 0;
        void invoke('set-live-prefs', { manualStatus: '' }).then(() => { if (visible) syncScene(true); });
        toast?.('🎯 25 分钟静音专注完成，起身活动一下吧！');
        const meObj = scene.get('me');
        if (meObj) scene.say(meObj, '🎯 25 分钟专注达成！', 3600);
        if (visible) paintHud();
      } else if (visible) {
        paintHud();
      }
    }, 15000);
  }
  async function toggleFocusSession() {
    const active = focusUntil > Date.now();
    if (active) {
      focusUntil = 0;
      if (focusTickTimer) { clearInterval(focusTickTimer); focusTickTimer = null; }
      try { await ipcRenderer.invoke('hub-pet:set-settings', { focus: false }); } catch { /* 静默 */ }
      const r = await invoke('set-live-prefs', { manualStatus: '' });
      if (r && r.ok) {
        prefs = { shareStatus: r.shareStatus === true, receiveGreets: r.receiveGreets === true, manualStatus: r.manualStatus || '' };
        if (typeof r.myStatus === 'string') myStatus = r.myStatus;
      }
      syncScene(true);
      toast?.('已结束静音专注，恢复自动状态');
      return;
    }
    focusUntil = Date.now() + FOCUS_MS;
    armFocusTick();
    try { await ipcRenderer.invoke('hub-pet:set-settings', { focus: true }); } catch { /* 静默 */ }
    const r = await invoke('set-live-prefs', { shareStatus: true, manualStatus: 'focus' });
    if (r && r.ok) {
      prefs = { shareStatus: r.shareStatus === true, receiveGreets: r.receiveGreets === true, manualStatus: r.manualStatus || '' };
      if (typeof r.myStatus === 'string') myStatus = r.myStatus;
    }
    syncScene(true);
    const focusCount = Math.max(1, allPeers.filter(p => p && p.liveStatus === 'focus').length);
    toast?.(`🎯 已开启 25 分钟静音专注（桌宠同步防打扰，目前 ${focusCount} 位同行同频专注）`);
    const meObj = scene.get('me');
    if (meObj) scene.say(meObj, '🎯 静音专注 25 分钟', 3200);
  }
  function rebuildSkillItems() {
    skillItems = buildSuperPlaza({ plazaList: skillRaw.plazaList, communityCatalog: skillRaw.commCat, cloudItems: skillCloud.items });
  }
  async function loadCompanySkills(force = false) {
    if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;
    if (skillLoading) return;
    if (skillLoaded && !force) return;
    skillLoading = true;
    if (visible && tipsOpen) paintOverlays();
    try {
      const [plazaRes, commRes] = await Promise.all([
        ipcRenderer.invoke('skill-plaza:list', force ? { refresh: true } : {}).catch(err => ({ ok: false, error: err && err.message })),
        ipcRenderer.invoke('community-plaza:catalog', force ? { refresh: true } : {}).catch(() => ({ ok: false })),
      ]);
      const plazaList = plazaRes && plazaRes.ok ? plazaRes.data : null;
      const commCat = commRes && commRes.ok ? commRes : null;
      skillRaw = { plazaList, commCat };
      skillCloud.enabled = !!(plazaList && plazaList.sources && plazaList.sources.cloud && plazaList.sources.cloud.enabled);
      rebuildSkillItems();
      skillTargets = Array.isArray(plazaList?.targets) ? plazaList.targets : [];
      skillSubmitUrl = String(commCat?.submitUrl || '');
      const remoteCount = skillItems.filter(x => x.source === 'remote').length;
      skillSourceInfo = summarizeSourceStatus(plazaList?.sources || {}, remoteCount);
      // 没装 CodeAgent 不再算「问题」：官方市场精选照样能装，这条提示只在没开放官方市场时保留
      if (skillCloud.enabled) skillSourceInfo.notes = skillSourceInfo.notes.filter(n => n.key !== 'agentcenter' || n.tone === 'warn');
      if (plazaRes && plazaRes.ok === false && plazaRes.error) {
        skillSourceInfo.notes.unshift({ key: 'plaza', tone: 'warn', text: plazaRes.error });
      }
      skillLoaded = true;
    } finally {
      skillLoading = false;
      if (visible) {
        paintHud();
        if (tipsOpen) paintOverlays();
      }
    }
    if (tipsOpen && skillCloud.enabled && !skillCloud.loaded) void loadCloudOverview(false);
  }
  // 第三层：全公司官方市场的真实统计与首页精品，后台拉、不挡首屏；断网或没登录时回退缓存与本地精选
  async function loadCloudOverview(force = false) {
    if (!skillCloud.enabled || skillCloud.loading || !ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;
    skillCloud.loading = true;
    if (visible && tipsOpen && !skillShareOpen) paintOverlays();
    try {
      const r = await ipcRenderer.invoke('skill-plaza:cloud-overview', force ? { refresh: true } : {});
      const d = r && r.ok ? (r.data || {}) : { error: (r && r.error) || '官方市场这次没连上' };
      skillCloud = { ...skillCloud, loaded: true, stats: d.stats || skillCloud.stats, items: Array.isArray(d.items) ? d.items : skillCloud.items,
        needsLogin: !!d.needsLogin, stale: !!d.stale, error: d.error || '' };
      rebuildSkillItems();
    } catch (err) {
      skillCloud = { ...skillCloud, loaded: true, error: (err && err.message) || '官方市场这次没连上' };
    } finally {
      skillCloud.loading = false;
      if (visible) { paintHud(); if (tipsOpen && !skillShareOpen) paintOverlays(); }
    }
  }
  async function runCloudSearch() {
    const q = skillQuery.trim();
    if (!q || !skillCloud.enabled || !ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;
    if (skillCloudSearch && skillCloudSearch.query === q && (skillCloudSearch.loading || skillCloudSearch.items)) return;
    skillCloudSearch = { query: q, loading: true, at: Date.now(), items: null, total: 0, error: '' };
    armBusyTicker();
    if (visible && tipsOpen) paintSkillPane();
    try {
      const r = await ipcRenderer.invoke('skill-plaza:cloud-search', { query: q });
      if (!r || r.ok === false) throw new Error((r && r.error) || '官方市场这次没搜到');
      const d = r.data || {};
      if (skillCloudSearch && skillCloudSearch.query === q) {
        skillCloudSearch = { query: q, loading: false, items: Array.isArray(d.items) ? d.items : [], total: Number(d.total) || 0,
          error: d.error || '', needsLogin: !!d.needsLogin, stale: !!d.stale };
      }
    } catch (err) {
      if (skillCloudSearch && skillCloudSearch.query === q) skillCloudSearch = { query: q, loading: false, items: [], total: 0, error: (err && err.message) || '官方市场这次没搜到' };
    }
    if (visible && tipsOpen) paintSkillPane();
  }
  // 操作进行中每秒刷新按钮上的「已用 X 秒」，不重画整个面板（搜索框不丢焦点）
  function busyLabel() {
    if (skillCloudSearch && skillCloudSearch.loading && !skillBusyId) return `正在搜全公司官方市场… 已用 ${Math.max(0, Math.round((Date.now() - skillCloudSearch.at) / 1000))} 秒`;
    return `${skillBusyVerb || '处理中'}… ${Math.max(0, Math.round((Date.now() - skillBusyAt) / 1000))}s`;
  }
  function armBusyTicker() {
    if (skillBusyTimer) return;
    skillBusyTimer = setInterval(() => {
      const searching = skillCloudSearch && skillCloudSearch.loading;
      if (!skillBusyId && !searching) { clearInterval(skillBusyTimer); skillBusyTimer = null; return; }
      for (const el of root.querySelectorAll('[data-sq-busytxt]')) el.textContent = busyLabel();
    }, 1000);
  }
  function setBusy(id, verb) {
    skillBusyId = id;
    skillBusyVerb = verb || '';
    skillBusyAt = Date.now();
    if (id) armBusyTicker();
  }
  function releaseSkillPane() {
    skillCloudSearch = null;
    skillExpanded = false;
    skillDetailId = '';
    skillAgcAsk = '';
  }
  function paintSkillPane() {
    const listEl = root.querySelector('[data-sq="skilllist"]');
    if (listEl) listEl.innerHTML = renderSkillListHtml();
    else paintOverlays();
  }
  const skillTitle = it => (it && (it.friendlyTitle || it.displayName || it.name)) || '技能';
  /** 装一个：按卡片主渠道走对应安装器。返回 { ok, needAgc, text }。 */
  async function installOne(item, { setupAgc = false } = {}) {
    const presentTargets = skillTargets.filter(t => t.present).map(t => t.id);
    const defaultTargets = presentTargets.length ? presentTargets : ['codeagent'];
    if (item.source === 'cloud') {
      const r = await ipcRenderer.invoke('skill-plaza:cloud-install', { kind: item.cloudKind || item.kind || 'skill', id: item.cloudId || item.name, setupAgc });
      if (!r || r.ok === false) throw new Error((r && r.error) || '安装失败');
      const d = r.data || {};
      if (d.needAgc) return { ok: false, needAgc: true, text: d.message || '' };
      const done = Array.isArray(d.installed) ? d.installed.length : 0;
      const why = d.skipped && d.skipped[0] && d.skipped[0].reason;
      return { ok: done > 0, text: done ? `已安装「${skillTitle(item)}」，新开会话即可使用${why ? `（部分跳过：${why}）` : ''}` : (d.message || why || '没装上') };
    }
    if (item.channel === 'community-plaza') {
      const r = await ipcRenderer.invoke('community-plaza:install', { id: item.id, targets: defaultTargets });
      if (!r || r.ok === false) throw new Error((r && r.error) || '安装失败');
      return { ok: true, text: `已安装「${skillTitle(item)}」，新开会话即可使用` };
    }
    const payload = item.source === 'agentcenter'
      ? { id: item.id }
      : { id: item.id, targets: defaultTargets, acknowledgeRewrite: !!(skillPreview && skillPreview.id === item.id) };
    const r = await ipcRenderer.invoke('skill-plaza:import', payload);
    if (!r || r.ok === false) throw new Error((r && r.error) || '安装失败');
    skillPreview = null;
    const d = r.data || {};
    if (d.pending) return { ok: true, text: d.message || `正在后台安装「${skillTitle(item)}」，完成后自动刷新` };
    if (Array.isArray(d.installed) && d.installed.length) return { ok: true, text: `已安装「${skillTitle(item)}」，新开会话即可使用` };
    return { ok: false, text: d.message || (d.skipped && d.skipped[0] && d.skipped[0].reason) || '未能完成安装，请检查本机 AI 配置' };
  }
  // 一键装齐新人必装：已装的自动跳过；官方市场组件缺了就顺手装上（用户点的就是「一键装齐」）
  async function installNewcomerPack() {
    if (skillBusyId || skillPack) return;
    const plan = planNewcomerPack(skillItems);
    if (!plan.toInstall.length) { toast?.(plan.already.length ? '新人必装已经装齐了' : '这台电脑暂时没有能一键装的新人必装技能'); return; }
    skillPack = { total: plan.toInstall.length, done: 0, current: '' };
    let ok = 0;
    const failed = [];
    setBusy('pack', '正在装新人必装');
    paintSkillPane();
    for (const id of plan.toInstall) {
      const it = skillItems.find(x => x.id === id);
      skillPack.current = skillTitle(it);
      paintSkillPane();
      if (it && it.use !== 'installed') {
        try {
          const r = await installOne(it, { setupAgc: true });
          if (r.ok) ok += 1; else failed.push(`${skillTitle(it)}：${r.text || '没装上'}`);
        } catch (err) { failed.push(`${skillTitle(it)}：${(err && err.message) || '没装上'}`); }
      }
      skillPack.done += 1;
    }
    skillPack = null;
    setBusy('', '');
    toast?.(failed.length ? `新人必装装好 ${ok} 款，${failed.length} 款没装上：${failed[0]}` : `新人必装 ${ok} 款已装齐，新开会话即可使用`);
    await loadCompanySkills(true);
  }
  async function handleSkillAction(op, id) {
    if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function' || skillBusyId) return;
    if (op === 'pack') { await installNewcomerPack(); return; }
    const item = skillItems.find(x => x.id === id) || (skillCloudSearch && Array.isArray(skillCloudSearch.items) ? skillCloudSearch.items.find(x => x.id === id) : null);
    if (!item) return;
    if (op === 'detail') { skillDetailId = skillDetailId === id ? '' : id; paintSkillPane(); return; }
    if (op === 'cancelagc') { skillAgcAsk = ''; paintSkillPane(); return; }
    setBusy(id, op === 'preview' ? '检查中' : op === 'remove' ? '移除中' : op === 'setupagc' ? '安装官方组件与技能' : '安装中');
    paintSkillPane();
    try {
      if (op === 'preview') {
        const r = await ipcRenderer.invoke('skill-plaza:preview', { id });
        if (!r || r.ok === false) throw new Error((r && r.error) || '读取改写预览失败');
        const changes = Array.isArray(r.data?.changes) ? r.data.changes.length : (Array.isArray(r.data?.files) ? r.data.files.length : 0);
        skillPreview = { id, title: skillTitle(item), summary: changes ? `已检查 ${changes} 处路径与配置改写，确认后自动导入到本机 AI。` : '已完成安全检查，确认后自动导入到本机 AI。' };
        return;
      }
      if (op === 'install' || op === 'setupagc') {
        const r = await installOne(item, { setupAgc: op === 'setupagc' });
        if (r.needAgc) { skillAgcAsk = id; return; }
        skillAgcAsk = '';
        toast?.(r.text);
        if (r.ok) await loadCompanySkills(true);
        return;
      }
      if (op === 'remove') {
        const ch = item.channel === 'community-plaza' ? 'community-plaza:remove' : 'skill-plaza:remove';
        const r = await ipcRenderer.invoke(ch, { id });
        if (!r || r.ok === false) throw new Error((r && r.error) || '移除失败');
        toast?.(`已移除「${skillTitle(item)}」`);
        await loadCompanySkills(true);
        return;
      }
      if (op === 'delegate') {
        const r = await ipcRenderer.invoke('skill-plaza:delegate', { id });
        if (!r || r.ok === false) throw new Error((r && r.error) || '委托失败');
        toast?.(r.data?.opened ? `已复制提示词并打开员工助手执行「${skillTitle(item)}」` : `已复制「${skillTitle(item)}」建议提示词，打开员工助手粘贴即可`);
      }
    } catch (err) {
      toast?.((err && err.message) || '操作失败，请稍后重试');
    } finally {
      setBusy('', '');
      if (visible && tipsOpen) paintOverlays();
    }
  }
  async function loadShareCandidates() {
    if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;
    try {
      const r = await ipcRenderer.invoke('community-plaza:candidates');
      skillCandidates = r && r.ok ? (Array.isArray(r.skills) ? r.skills : []) : [];
    } catch { skillCandidates = []; }
    if (visible && tipsOpen && skillShareOpen) paintOverlays();
  }
  async function auditLocalSkillDir(dir, label) {
    if (!dir || !ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;
    skillAudit = { loading: true, error: '', report: null, sourceLabel: label || dir };
    paintOverlays();
    try {
      const r = await ipcRenderer.invoke('community-plaza:audit-submission', { source: 'dir', kind: 'skill', dir, title: label || '' });
      if (!r || r.ok === false) throw new Error((r && r.error) || '脱敏体检失败');
      skillAudit = { loading: false, error: '', report: r.report || null, sourceLabel: label || dir };
    } catch (err) {
      skillAudit = { loading: false, error: (err && err.message) || '脱敏体检失败', report: null, sourceLabel: label || dir };
    }
    if (visible && tipsOpen && skillShareOpen) paintOverlays();
  }
  function skillCardHtml(it) {
    const busy = skillBusyId === it.id;
    const act = superCardAction(it);
    const title = it.friendlyTitle || it.displayName || it.name;
    const sub = it.name && it.name !== title ? it.name : '';
    const line = it.plainLine || it.description || '（暂无简介）';
    const badges = superCardBadges(it).map(b => `<span class="sq-sk-badge ${esc(b.cls)}"${b.title ? ` title="${esc(b.title)}"` : ''}>${esc(b.text)}</span>`).join('');
    const srcs = (Array.isArray(it.mergedSources) && it.mergedSources.length ? it.mergedSources : []).join(' · ');
    const kindTag = it.cloudKind === 'mcp' ? '连接器' : it.cloudKind === 'cli' ? '命令行' : it.cloudKind === 'extension' ? '插件' : '';
    let btn;
    if (act.done) {
      btn = `<span class="sq-mini-done">✓ 已安装</span>${act.removable ? `<button class="sq-mini-btn ghost" data-sq-skillact="remove" data-sq-skillid="${esc(it.id)}"${skillBusyId ? ' disabled' : ''}>${busy ? `<span data-sq-busytxt>${esc(busyLabel())}</span>` : '移除'}</button>` : ''}`;
    } else {
      btn = `<button class="sq-mini-btn${act.primary ? '' : ' ghost'}" data-sq-skillact="${esc(act.op)}" data-sq-skillid="${esc(it.id)}"${skillBusyId ? ' disabled' : ''}>${busy ? `<span data-sq-busytxt>${esc(busyLabel())}</span>` : esc(act.label)}</button>`;
    }
    let bar = '';
    if (skillAgcAsk === it.id) {
      bar = `<div class="sq-sk-preview"><span>第一次装官方市场的技能，要先在后台装好官方市场组件（约 1 分钟，不弹窗）</span><span class="sq-sk-ops"><button class="sq-mini-btn" data-sq-skillact="setupagc" data-sq-skillid="${esc(it.id)}"${skillBusyId ? ' disabled' : ''}>一键安装官方市场组件并装入技能</button><button class="sq-mini-btn ghost" data-sq-skillact="cancelagc" data-sq-skillid="${esc(it.id)}">取消</button></span></div>`;
    } else if (skillPreview && skillPreview.id === it.id) {
      bar = `<div class="sq-sk-preview"><span>${esc(skillPreview.summary)}</span><button class="sq-mini-btn" data-sq-skillact="install" data-sq-skillid="${esc(it.id)}"${skillBusyId ? ' disabled' : ''}>确认导入</button></div>`;
    } else if (skillDetailId === it.id) {
      const detail = it.unavailableReason || it.description || line;
      bar = `<div class="sq-sk-detail">${esc(detail)}${srcs ? `<br><small>来源：${esc(srcs)}</small>` : ''}</div>`;
    }
    return `<div class="sq-sk-card" data-sq-skcard="${esc(it.id)}">
        <div class="sq-sk-card-main">
          <div class="sq-sk-card-hd"><b data-i18n-skip>${esc(title)}</b>${sub ? `<small data-i18n-skip>${esc(sub)}</small>` : ''}</div>
          <p data-i18n-skip>${esc(line)}</p>
          <div class="sq-sk-card-ft"><span class="sq-sk-badges">${badges}</span><span class="sq-sk-src" data-i18n-skip>${esc([kindTag, srcs].filter(Boolean).join(' · '))}</span></div>
        </div>
        <div class="sq-sk-card-act">${btn}</div>
        ${bar}
      </div>`;
  }
  function renderSkillRailHtml() {
    const counts = sceneCounts(skillItems);
    const searching = !!skillQuery.trim();
    return SKILL_SCENES.map(sc => `<button class="sq-sk-scene${!searching && skillScene === sc.id ? ' on' : ''}" data-sq-skscene="${esc(sc.id)}" title="${esc(sc.hint)}"><span class="sq-sk-scene-ic">${sc.icon}</span><span class="sq-sk-scene-lb">${esc(sc.label)}</span>${counts[sc.id] ? `<em>${num(counts[sc.id])}</em>` : ''}</button>`).join('');
  }
  function renderCloudSearchHtml(q, localItems) {
    if (!skillCloud.enabled) return '';
    const cs = skillCloudSearch && skillCloudSearch.query === q ? skillCloudSearch : null;
    if (!cs) return `<div class="sq-sk-more"><button class="sq-mini-btn" data-sq-act="skcloudsearch">🔎 搜全公司官方市场「${esc(q)}」</button><small>回车也能搜</small></div>`;
    if (cs.loading) return `<div class="sq-sk-cloudhd"><span data-sq-busytxt>${esc(busyLabel())}</span></div>`;
    const have = new Set(localItems.map(it => String(it.name || '').toLowerCase()));
    const fresh = (cs.items || []).filter(it => !have.has(String(it.name || '').toLowerCase()));
    const head = cs.needsLogin
      ? `<div class="sq-sk-note warn">需要先登录 w3，才能搜全公司官方市场 <button class="sq-mini-btn" data-sq-act="skw3login">登录 w3</button></div>`
      : cs.error && !fresh.length ? `<div class="sq-sk-note warn">${esc(cs.error)} <button class="sq-mini-btn ghost" data-sq-act="skcloudretry">重试</button></div>` : '';
    const title = fresh.length
      ? `<div class="sq-sk-cloudhd">全公司官方市场${cs.stale ? '（离线，来自上次缓存）' : ''}：找到约 ${num(cs.total || fresh.length)} 个，按相关度列前 ${fresh.length} 个</div>`
      : (!head ? '<div class="sq-sk-cloudhd">全公司官方市场里没有更多匹配的了，换个说法试试</div>' : '');
    return head + title + fresh.map(skillCardHtml).join('');
  }
  function renderSkillListHtml() {
    if (skillLoading && !skillLoaded) return '<div class="sq-empty">正在读取本机、员工助手与官方市场的技能…</div>';
    const q = skillQuery.trim();
    if (q) {
      const local = sceneShowcase(skillItems, { query: q, expanded: true });
      const localHtml = local.items.length
        ? `<div class="sq-sk-cloudhd">本机与精选里匹配的 ${num(local.total)} 个</div>${local.items.slice(0, skillExpanded ? 200 : 12).map(skillCardHtml).join('')}${!skillExpanded && local.total > 12 ? `<div class="sq-sk-more"><button class="sq-mini-btn ghost" data-sq-act="skmore">展开更多（还有 ${num(local.total - 12)} 个）</button></div>` : ''}`
        : '<div class="sq-empty">本机和精选里没有匹配的技能</div>';
      return localHtml + renderCloudSearchHtml(q, local.items);
    }
    const sc = SKILL_SCENES.find(x => x.id === skillScene) || SKILL_SCENES[0];
    const view = sceneShowcase(skillItems, { scene: sc.id, expanded: skillExpanded });
    let packHtml = '';
    if (sc.id === 'newcomer') {
      const plan = planNewcomerPack(skillItems);
      if (skillPack) packHtml = `<div class="sq-sk-pack on"><span data-sq-busytxt>${esc(busyLabel())}</span><small>正在装第 ${Math.min(skillPack.done + 1, skillPack.total)}/${skillPack.total} 款：${esc(skillPack.current)}</small></div>`;
      else if (plan.toInstall.length) packHtml = `<div class="sq-sk-pack"><button class="sq-mini-btn" data-sq-skillact="pack" data-sq-skillid="pack"${skillBusyId ? ' disabled' : ''}>⚡ 一键装齐新人必装（${plan.toInstall.length} 款）</button><small>${plan.already.length ? `已装 ${plan.already.length} 款会自动跳过` : '装进本机已有的全部 AI，已装的自动跳过'}</small></div>`;
      else if (plan.already.length) packHtml = `<div class="sq-sk-pack"><span class="sq-mini-done">✓ 新人必装已装齐（${plan.already.length} 款）</span></div>`;
    }
    const head = `<div class="sq-sk-scene-hd"><b>${sc.icon} ${esc(sc.label)}</b><span>${esc(sc.hint)}</span></div>`;
    if (!view.items.length) {
      const empty = sc.id === 'installed' ? '本机还没有已安装的技能，去「🌟 新人必装」挑几款一键装上吧' : '这一类暂时没有可装的技能，试试上面的搜索';
      return head + packHtml + `<div class="sq-empty">${empty}</div>`;
    }
    const more = view.more > 0 ? `<button class="sq-mini-btn ghost" data-sq-act="skmore">展开更多（还有 ${num(view.more)} 个）</button>` : '';
    const searchAll = skillCloud.enabled ? '<button class="sq-mini-btn ghost" data-sq-act="skgosearch">搜索全库</button>' : '';
    return head + packHtml + view.items.map(skillCardHtml).join('') + (more || searchAll ? `<div class="sq-sk-more">${more}${searchAll}</div>` : '');
  }
  let prefs = { shareStatus: false, receiveGreets: false, manualStatus: '' };
  let myStatus = '';
  let autoStatus = '';
  let autoReason = '';
  const greetedTokens = new Set();
  let greetBusyToken = '';
  let rolesLoaded = false;

  // 像我（蒸馏自己 › 应用到社区）
  let selfPlan = null;
  let selfAt = 0;
  const SELF_TTL_MS = 5 * 60000;
  let selfListening = false;
  let rolesListening = false;
  let selfSeq = 0;
  const onSelfChanged = () => { void refreshSelf(true); };
  const onRolesChanged = (_e, snap) => {
    if (snap && Array.isArray(snap.roles)) {
      registerRolePacks(snap.roles);
      scene.refreshRoles();
      if (drawerOpen) paintDrawer();
    }
  };

  const scene = createScene(sceneEl, {
    depth: [42, 90],
    minS: 0.78,
    maxS: 1.06,
    onPick: o => {
      inboxOpen = false;
      statusOpen = false;
      tipsOpen = false;
      prefsOpen = false;
      selPet = o.id;
      scene.select(o.id);
      paintPetPop();
      paintOverlays();
    },
  });
  sceneEl.addEventListener('click', e => {
    if (e.target.closest('.sq-top-hud, .sq-bottom-hud, .sq-pet-pop, .sq-float-pop, .sq-drawer')) return;
    selPet = null;
    inboxOpen = false;
    statusOpen = false;
    tipsOpen = false;
    prefsOpen = false;
    drawerOpen = false;
    scene.select('');
    paintPetPop();
    paintOverlays();
  });

  function meTagFor(nick) {
    const t = selfPlan && selfPlan.tag ? selfPlan.tag : '';
    if (!nick || nick === '我') return t;
    return t ? `我 · ${t}` : '我';
  }

  async function refreshRolePacks(force = false) {
    if (rolesLoaded && !force) return;
    if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;
    try {
      const snap = await ipcRenderer.invoke('hub-pet:roles');
      if (snap && Array.isArray(snap.roles)) {
        rolesLoaded = true;
        registerRolePacks(snap.roles);
        scene.refreshRoles();
      }
    } catch { /* 非桌面环境或单测忽略 */ }
  }

  async function refreshSelf(force = false) {
    if (!force && selfAt && Date.now() - selfAt < SELF_TTL_MS) return;
    const seq = ++selfSeq;
    selfAt = Date.now();
    const next = await loadSelfPlan(ipcRenderer);
    if (seq !== selfSeq) return;
    selfPlan = next;
    const me = scene.get('me');
    if (me && me.data) {
      me.data.tag = meTagFor(me.data.name);
      me.el.querySelector('small').textContent = me.data.tag;
    }
  }

  async function loadLiveMeta(refreshInbox = false) {
    const res = await invoke('get-greets', { refresh: refreshInbox });
    if (res && res.ok) {
      if (Array.isArray(res.inbox)) inbox = res.inbox;
      if (Number.isFinite(Number(res.unseenCount))) unseenCount = Number(res.unseenCount);
      if (res.prefs && typeof res.prefs === 'object') {
        prefs = {
          shareStatus: res.prefs.shareStatus === true,
          receiveGreets: res.prefs.receiveGreets === true,
          manualStatus: res.prefs.manualStatus || '',
        };
      }
      if (typeof res.myStatus === 'string') myStatus = res.myStatus;
      if (typeof res.autoStatus === 'string') autoStatus = res.autoStatus;
      if (typeof res.autoReason === 'string') autoReason = res.autoReason;
    }
    paintHud();
    paintOverlays();
  }

  function effectiveMyStatus() {
    if (!prefs.shareStatus) return '';
    return prefs.manualStatus || myStatus || autoStatus || '';
  }

  function paintHud() {
    const b = getBoard() || {};
    const night = isNightHour();
    const totalOnline = Number(b.online) || 0;
    const today = Number(b.today) || 0;

    const zones = b.zones && typeof b.zones === 'object' ? b.zones : null;
    const zoneParts = [];
    if (zones) {
      for (const zk of ['yellow', 'green', 'blue']) {
        const zOn = Number(zones[zk] && zones[zk].online) || 0;
        if (zOn > 0) zoneParts.push(`${ZONE_NAMES[zk]} ${num(zOn)}`);
      }
    }

    // 顶左毛玻璃胶囊：精简为全站唯一在线数，今日活跃与分区收进悬停提示，不堆一整行
    const pulseEl = $('pulse');
    if (pulseEl) {
      const tipBits = [];
      if (today > 0) tipBits.push(`今日活跃 ${num(today)} 位`);
      if (zoneParts.length) tipBits.push(zoneParts.join(' / '));
      pulseEl.title = tipBits.join(' · ');
      pulseEl.innerHTML = `<span class="sq-live-dot"></span>
        <span class="sq-online-main"><strong>${num(totalOnline || scenePeers.length)}</strong> 位同行在线</span>
        ${night ? `<span class="sq-night-tag">🌙 夜班亮灯</span>` : ''}`;
    }

    // 顶右精简 3 颗按钮：我的状态（内含桌宠静音专注 25 分钟与隐私开关）+ 公司 Skill 角 + 收到问候
    const mySt = effectiveMyStatus();
    const myMeta = STATUS_META[mySt] || null;
    const isAutoFollow = prefs.shareStatus && !prefs.manualStatus;
    const fMins = focusMinsLeft();
    const myLabel = !prefs.shareStatus
      ? '🔒 隐身中'
      : fMins
        ? `🎯 静音专注 ${fMins}m`
        : myMeta
          ? `${myMeta.icon} ${myMeta.label}`
          : '⚡ 状态自动中';
    const statusTip = fMins
      ? '桌宠已静音专注（不弹普通气泡、不走动），点一下可管理或提前结束'
      : isAutoFollow
        ? `自动跟随前台软件${autoReason ? `（${autoReason}）` : ''}，点一下切换状态或隐私`
        : '点一下切换状态、开启桌宠静音专注或管理隐私';

    const actionsEl = $('actions');
    if (actionsEl) {
      actionsEl.innerHTML = `<button class="sq-hud-btn sq-status-btn${statusOpen ? ' on' : ''}${prefs.manualStatus || fMins ? ' manual' : ''}${isAutoFollow && !fMins ? ' auto-on' : ''}" data-sq-act="togglestatus" title="${esc(statusTip)}">
          ${isAutoFollow && !fMins ? '<i class="sq-auto-dot" aria-hidden="true"></i>' : ''}<span>${esc(myLabel)}</span><span class="sq-caret">▾</span>
        </button>
        <button class="sq-hud-btn${tipsOpen ? ' on' : ''}" data-sq-act="toggletips" title="公司内部 Skill 角：自动发现员工助手高频办公技能与 AgentCenter 研发套件">
          <span>🧰 Skill 角</span>${skillLoaded && skillItems.length > 0 ? `<span class="sq-sub-num">${num(skillItems.length)}</span>` : ''}
        </button>
        <button class="sq-hud-btn${inboxOpen ? ' on' : ''}" data-sq-act="toggleinbox" title="查看今天收到的轻问候">
          <span>💌 收到问候</span>${unseenCount > 0 ? `<span class="sq-badge">${num(unseenCount)}</span>` : ''}
        </button>`;
    }

    const ztEl = $('zonetags');
    if (ztEl && typeof ztEl.querySelectorAll === 'function') {
      for (const btn of ztEl.querySelectorAll('[data-sq-zone]')) {
        btn.classList.toggle('on', zoneFilter === btn.dataset.sqZone);
      }
    }

    // 底左：仅展示「本厅 X 位」+ 紧贴的「↻ 换一批」，绝不泄漏后台 64 人抽样上限
    const countEl = $('count');
    if (countEl) {
      const shown = scenePeers.length;
      countEl.innerHTML = `<span>本厅 ${num(shown)} 位</span><button class="sq-inline-shuffle" data-sq-act="shuffle" title="${batchCount > 1 ? `切换到下一批同场同行（共 ${batchCount} 批）` : '重新整理同场站位'}">↻ 换一批</button>`;
    }

    // 底中：单行悬浮状态快筛胶囊（按在线人数取前 6 项 + 当前已选项，保持底部清爽不遮挡草坪）
    const filtersEl = $('filters');
    if (filtersEl) {
      const counts = statusSummaryOf(b, allPeers);
      const ranked = STATUS_ORDER
        .map(st => ({ st, n: Number(counts[st]) || 0 }))
        .filter(x => x.n > 0)
        .sort((a, b2) => b2.n - a.n);
      const top = ranked.slice(0, 6);
      if (statusFilter !== 'all' && !top.some(x => x.st === statusFilter)) {
        const hit = ranked.find(x => x.st === statusFilter);
        if (hit) top.push(hit);
      }
      const chips = [`<button class="sq-fchip${statusFilter === 'all' ? ' on' : ''}" data-sq-filter="all">全部</button>`];
      for (const { st, n } of top) {
        const m = STATUS_META[st];
        if (!m) continue;
        chips.push(`<button class="sq-fchip${statusFilter === st ? ' on' : ''}" data-sq-filter="${st}">${m.icon} ${esc(m.short)} <b>${num(n)}</b></button>`);
      }
      filtersEl.innerHTML = chips.join('');
    }
  }

  function renderPetRow(p) {
    const s = petSrc(p.pet, 'idle');
    const stMeta = p.liveStatus && STATUS_META[p.liveStatus] ? STATUS_META[p.liveStatus] : null;
    const tagTxt = p.me ? '我' : (stMeta ? `${stMeta.icon} ${stMeta.short}` : p.status === 'on' ? '在线' : '离线');
    const greeted = p.toToken && greetedTokens.has(p.toToken);
    const onStage = scenePeers.some(x => x.id === p.id);
    const mate = !p.me ? matchLocalMate(p.nick) : null;
    return `<button class="sq-drow${selPet === p.id ? ' on' : ''}${p.status === 'off' ? ' off' : ''}" data-sq-peer="${esc(p.id)}">
      <img class="${s.thumb ? 'thumb' : ''}" src="${esc(s.src)}" alt="">
      <div class="sq-drow-body">
        <div class="sq-drow-top">
          <span class="sq-drow-nm" data-i18n-skip>${esc(p.nick)}</span>
          ${mate ? '<span class="sq-drow-mate">队友</span>' : ''}
          ${onStage ? '<span class="sq-drow-in">本厅</span>' : ''}
        </div>
        <span class="sq-drow-st">${esc(tagTxt)}${greeted ? ' · 已问候' : ''}</span>
      </div>
      ${p.lv ? `<span class="sq-drow-lv">Lv.${num(p.lv)}</span>` : ''}
    </button>`;
  }

  function paintDrawer() {
    const el = $('drawer');
    if (!el) return;
    el.hidden = !drawerOpen;
    if (!drawerOpen) return;
    const filtered = filterLivePeers(allPeers, statusFilter);
    const b = getBoard() || {};
    const totalOnline = Number(b.online) || 0;
    const note = totalOnline > allPeers.length
      ? `已拉取最近活跃的 ${num(allPeers.length)} 位样本（全站 ${num(totalOnline)} 位在线）`
      : `当前共 ${num(allPeers.length)} 位同行`;
    el.innerHTML = `<div class="sq-drawer-hd">
        <div>
          <div class="sq-drawer-t">活跃同行</div>
          <div class="sq-drawer-sub">${esc(note)}</div>
        </div>
        <button class="sq-pop-x" data-sq-act="closedrawer" aria-label="关闭">×</button>
      </div>
      <div class="sq-drawer-list">
        ${filtered.length ? filtered.map(renderPetRow).join('') : '<div class="sq-empty">这个状态下暂时没有同行</div>'}
      </div>`;
  }

  function paintPetPop() {
    const pop = $('petpop');
    const p = allPeers.find(x => x.id === selPet) || scenePeers.find(x => x.id === selPet);
    if (!p) { pop.hidden = true; return; }
    const s = petSrc(p.pet, 'idle');
    const fs = facts(p);
    const stMeta = p.liveStatus && STATUS_META[p.liveStatus] ? STATUS_META[p.liveStatus] : null;
    const statusLine = p.status === 'off'
      ? '💤 暂离中'
      : stMeta ? `${stMeta.icon} ${stMeta.label}` : (p.status === 'on' ? '✨ 在线活跃' : '');
    const canGreet = !p.me && !!p.toToken;
    const mate = !p.me ? matchLocalMate(p.nick) : null;
    const alreadyGreeted = canGreet && greetedTokens.has(p.toToken);
    const busy = canGreet && greetBusyToken === p.toToken;
    const kinds = greetKindsForHour();

    let actionHtml = '';
    const ctxNote = !p.me ? tailoredStatusNote(p.liveStatus) : '';
    const mateBtn = mate ? `<button class="sq-act-btn mate" data-sq-askmate="${esc(mate.id)}">🤝 去团队问 TA 的分身</button>` : '';
    if (p.me) {
      actionHtml = `<div class="sq-pop-acts">
        <button class="sq-act-btn pri" data-sq-act="togglestatus">✨ 切换我的状态与动作</button>
        <button class="sq-act-btn" data-sq-act="togglefocus">${focusMinsLeft() ? '⏹ 结束静音专注' : '🎯 开启 25 分钟专注'}</button>
      </div>`;
    } else if (!canGreet) {
      actionHtml = `${mateBtn ? `<div class="sq-pop-acts">${mateBtn}</div>` : '<div class="sq-pop-hint">对方还在旧版本，待更新后即可互发轻问候。</div>'}`;
    } else if (alreadyGreeted) {
      actionHtml = `<div class="sq-pop-hint done">✓ 今天已经给 TA 送过问候啦，明天再来~</div>${mateBtn ? `<div class="sq-pop-acts">${mateBtn}</div>` : ''}`;
    } else {
      actionHtml = `${ctxNote ? `<div class="sq-pop-ctx">${esc(ctxNote)}</div>` : ''}
      <div class="sq-pop-acts">${kinds.map(k => {
        const g = GREET_META[k];
        const lbl = tailoredGreetLabel(k, p.liveStatus);
        return `<button class="sq-act-btn${k === 'coffee' ? ' pri' : ''}" data-sq-greet="${k}" data-sq-token="${esc(p.toToken)}" data-sq-nick="${esc(p.nick)}"${busy ? ' disabled' : ''}>${g.glyph} ${esc(lbl)}</button>`;
      }).join('')}${mateBtn}</div>`;
    }

    pop.innerHTML = `<button class="sq-pop-x" data-sq-act="closepop" aria-label="关闭">×</button>
      <div class="sq-pop-hd">
        <img class="${s.thumb ? 'thumb' : ''}" src="${esc(s.src)}" alt="">
        <div>
          <div class="sq-pop-nm" data-i18n-skip>${esc(p.nick)}${p.me ? ' <em>我</em>' : ''}${mate ? ' <em class="mate">队友</em>' : ''}</div>
          ${statusLine ? `<div class="sq-pop-st">${esc(statusLine)}</div>` : ''}
        </div>
      </div>
      ${fs.length ? `<div class="sq-pop-facts">${fs.map(t => `<span>${esc(t)}</span>`).join('')}</div>` : ''}
      ${s.thumb ? '<div class="sq-pop-tip">在「设置 › 桌宠」下载该形象包后，可解锁它的专属全身序列动画</div>' : ''}
      ${actionHtml}`;
    pop.hidden = false;
  }

  function paintOverlays() {
    const inboxEl = $('inboxpop');
    const statusEl = $('statuspop');
    const tipsEl = $('tipspop');
    const prefsEl = $('prefspop');

    if (inboxEl) {
      inboxEl.hidden = !inboxOpen;
      if (inboxOpen) {
        const rows = inbox.slice(0, 12).map(g => {
          const meta = GREET_META[g.kind] || GREET_META.wave;
          const replied = g.fromToken && greetedTokens.has(g.fromToken);
          const replyBtn = g.fromToken && !replied
            ? `<button class="sq-mini-btn" data-sq-greet="${g.kind === 'coffee' ? 'coffee' : 'wave'}" data-sq-token="${esc(g.fromToken)}" data-sq-nick="${esc(g.fromNick)}">${g.kind === 'coffee' ? '☕ 回一杯' : '👋 回招呼'}</button>`
            : (replied ? '<span class="sq-mini-done">已回礼</span>' : '');
          return `<div class="sq-inbox-row">
            <span class="sq-inbox-g">${meta.glyph}</span>
            <div class="sq-inbox-txt">
              <div><strong data-i18n-skip>${esc(g.fromNick || '一位同事')}</strong> ${esc(meta.past)}</div>
              <small>${esc(clockHHMM(g.at))}${g.fromLv ? ` · Lv.${num(g.fromLv)}` : ''}</small>
            </div>
            ${replyBtn}
          </div>`;
        }).join('');
        inboxEl.innerHTML = `<div class="sq-fpop-hd"><span>今日收到的轻问候</span><button class="sq-pop-x" data-sq-act="closeoverlay" aria-label="关闭">×</button></div>
          <div class="sq-inbox-list">${rows || '<div class="sq-empty">今天还没收到问候，去给身边的同行递杯咖啡吧 ☕</div>'}</div>`;
      }
    }

    if (statusEl) {
      statusEl.hidden = !statusOpen;
      if (statusOpen) {
        const autoMeta = STATUS_META[autoStatus] || null;
        const curManual = prefs.manualStatus || '';
        const autoBanner = autoMeta
          ? `🤖 自动识别：<strong>${autoMeta.icon} ${esc(autoMeta.label)}</strong>${autoReason ? `（${esc(autoReason)}）` : ''}`
          : '🤖 自动识别：根据你的 AI Hub 会话与当前前台应用类型自动匹配';
        const makeGrid = list => list.map(k => {
          const m = STATUS_META[k];
          const active = curManual ? curManual === k : (prefs.shareStatus && autoStatus === k);
          const pImg = PROP_THUMB_BY_STATUS[k] || '';
          return `<button class="sq-st-opt${active ? ' on' : ''}" data-sq-setstatus="${k}">
            ${pImg ? `<img class="sq-st-thumb" src="${esc(pImg)}" alt="">` : `<span class="sq-st-ic">${m.icon}</span>`}
            <span>${esc(m.label)}</span>
          </button>`;
        }).join('');

        const fMinsNow = focusMinsLeft();
        statusEl.innerHTML = `<div class="sq-fpop-hd"><span>我的状态与隐私</span><button class="sq-pop-x" data-sq-act="closeoverlay" aria-label="关闭">×</button></div>
          <div class="sq-st-auto-bar">
            <div class="sq-st-auto-txt">${autoBanner}</div>
            <div class="sq-st-privacy">仅按软件名映射固定状态词，绝不读窗口标题/内容，不记个人工时，随时可关</div>
          </div>
          <div class="sq-st-focus-bar">
            <button class="sq-st-focus-btn${fMinsNow ? ' on' : ''}" data-sq-act="togglefocus">
              <span>${fMinsNow ? `⏹ 结束桌宠静音专注（剩 ${fMinsNow}m）` : '🎯 桌宠静音专注 25 分钟'}</span>
              <small>${fMinsNow ? '不弹普通气泡、不走动，到点提醒活动（不影响系统与 WeLink 消息）' : '仅让桌宠静音 25 分钟并落座静音区，到点提醒活动（不拦系统与 WeLink）'}</small>
            </button>
          </div>
          <div class="sq-st-sec-title">正在干活 · 6 个招牌工作态（自动识别 + 随时切换）</div>
          <div class="sq-st-grid">${makeGrid(WORK_STATUS_CHOICES)}</div>
          <div class="sq-st-sec-title">短暂休整 · 4 个放松态（桌宠自动走去对应区域）</div>
          <div class="sq-st-grid">${makeGrid(LIFE_STATUS_CHOICES)}</div>
          <div class="sq-st-foot">
            <button class="sq-st-reset${!curManual && prefs.shareStatus ? ' on' : ''}" data-sq-setstatus="">✨ 恢复自动识别${autoMeta ? `（当前：${esc(autoMeta.short)}）` : ''}</button>
            <small>手动选择后保持 2 小时，随时可恢复</small>
            <div class="sq-st-prefs">
              <label class="sq-pref-inline"><input type="checkbox" data-sq-pref="shareStatus"${prefs.shareStatus ? ' checked' : ''}><span>对外展示我的实时状态</span></label>
              <label class="sq-pref-inline"><input type="checkbox" data-sq-pref="receiveGreets"${prefs.receiveGreets ? ' checked' : ''}><span>收到轻问候时弹卡片提醒</span></label>
            </div>
          </div>`;
      }
    }

    if (tipsEl) {
      tipsEl.hidden = !tipsOpen;
      if (!tipsOpen) {
        if (tipsEl.innerHTML) { tipsEl.innerHTML = ''; releaseSkillPane(); }
      } else {
        if (skillShareOpen) {
          const cands = Array.isArray(skillCandidates) ? skillCandidates : [];
          const candHtml = skillCandidates === null
            ? '<div class="sq-empty">正在扫描本机已安装的 Skill 目录…</div>'
            : cands.length
              ? cands.slice(0, 12).map(c => `<button class="sq-sk-cand" data-sq-auditdir="${esc(c.dir)}" data-sq-auditname="${esc(c.name)}"><b data-i18n-skip>${esc(c.name)}</b><small data-i18n-skip>${esc(c.dir)}</small></button>`).join('')
              : '<div class="sq-empty">暂未在本机扫描到现成 Skill 目录，可点下方「选择目录…」手动指定</div>';
          let auditHtml = '';
          if (skillAudit) {
            if (skillAudit.loading) {
              auditHtml = '<div class="sq-sk-audit">正在执行本地脱敏与敏感信息体检…</div>';
            } else if (skillAudit.error) {
              auditHtml = `<div class="sq-sk-audit warn">${esc(skillAudit.error)}</div>`;
            } else if (skillAudit.report) {
              const rep = skillAudit.report;
              const blocked = Number(rep.blockedCount || (rep.blocked && rep.blocked.length) || 0);
              const redacts = Number(rep.redactionCount || (rep.redactions && rep.redactions.length) || 0);
              const badgeTxt = blocked ? `发现 ${blocked} 处敏感拦截项，请清理后再分享` : (redacts ? `体检通过 · 已自动脱敏 ${redacts} 处路径/标识` : '体检通过 · 未发现敏感信息');
              auditHtml = `<div class="sq-sk-audit${blocked ? ' warn' : ' ok'}">
                <div><strong>${esc(skillAudit.sourceLabel)}</strong> · ${esc(badgeTxt)}</div>
                ${!blocked ? `<div class="sq-sk-audit-acts"><button class="sq-mini-btn" data-sq-act="copysubmit">📋 复制脱敏投稿稿</button>${skillSubmitUrl ? '<button class="sq-mini-btn ghost" data-sq-act="opensubmit">去内源提交</button>' : ''}</div>` : ''}
              </div>`;
            }
          }
          tipsEl.innerHTML = `<div class="sq-fpop-hd"><span>📤 分享我常用的 Skill（本地脱敏体检）</span><span class="sq-hd-acts"><button class="sq-mini-btn ghost" data-sq-act="closeshare">返回列表</button><button class="sq-pop-x" data-sq-act="closeoverlay" aria-label="关闭">×</button></span></div>
            <div class="sq-sk-share-body">
              <p class="sq-sk-share-tip">挑一个你本机实战顺手的 Skill 目录，自动先做本地脱敏与敏感词体检，确认干净再分享给同事。</p>
              ${auditHtml}
              <div class="sq-sk-cands">${candHtml}</div>
            </div>
            <div class="sq-tip-foot sq-sk-foot-row"><button class="sq-mini-btn ghost" data-sq-act="pickskilldir">选择其他目录…</button><span>纯本地检查，绝不自动上传任何文件</span></div>`;
        } else {
          const noticeHtml = skillSourceInfo.notes.length
            ? `<div class="sq-sk-notes">${skillSourceInfo.notes.slice(0, 2).map(n => `<div class="sq-sk-note ${esc(n.tone)}">${esc(n.text)}</div>`).join('')}</div>`
            : '';
          const headline = plazaHeadline({ stats: skillCloud.stats, cloudEnabled: skillCloud.enabled && (skillCloud.loading || !skillCloud.loaded || skillCloud.needsLogin), stale: skillCloud.stale, needsLogin: skillCloud.needsLogin });
          const loginBtn = skillCloud.enabled && skillCloud.needsLogin && !skillCloud.stats ? ' <button class="sq-mini-btn ghost" data-sq-act="skw3login">登录 w3</button>' : '';
          tipsEl.innerHTML = `<div class="sq-fpop-hd"><span>🧰 超级技能与办公插件广场</span><span class="sq-hd-acts"><button class="sq-mini-btn ghost" data-sq-act="openshare">＋ 分享</button><button class="sq-mini-btn ghost" data-sq-act="refreshskills" title="重新扫描本机、员工助手与官方市场"${skillLoading ? ' disabled' : ''}>${skillLoading ? '…' : '↻'}</button><button class="sq-pop-x" data-sq-act="closeoverlay" aria-label="关闭">×</button></span></div>
            <div class="sq-sk-headline">${esc(headline)}${loginBtn}</div>
            <div class="sq-sk-tools">
              <input class="sq-sk-search" type="search" data-sq-skillq value="${esc(skillQuery)}" placeholder="想干什么？搜「会议纪要」「MR 检视」「差旅」…回车搜全公司">
            </div>
            ${noticeHtml}
            <div class="sq-sk-body">
              <nav class="sq-sk-rail" data-sq="skillrail">${renderSkillRailHtml()}</nav>
              <div class="sq-tip-list sq-sk-pane" data-sq="skilllist">${renderSkillListHtml()}</div>
            </div>`;

        }
      }
    }

    if (prefsEl) {
      prefsEl.hidden = !prefsOpen;
      if (prefsOpen) {
        prefsEl.innerHTML = `<div class="sq-fpop-hd"><span>广场隐私与互动设置</span><button class="sq-pop-x" data-sq-act="closeoverlay" aria-label="关闭">×</button></div>
          <label class="sq-pref-row">
            <input type="checkbox" data-sq-pref="shareStatus"${prefs.shareStatus ? ' checked' : ''}>
            <span><strong>展示我的实时状态</strong><small>仅按软件进程名映射固定状态枚举，不读取窗口标题、项目名或对话内容，不统计任何个人工时</small></span>
          </label>
          <label class="sq-pref-row">
            <input type="checkbox" data-sq-pref="receiveGreets"${prefs.receiveGreets ? ' checked' : ''}>
            <span><strong>接收同事的轻问候</strong><small>开会、全屏或专注期间桌宠会自动静音，只留小红点绝不打扰</small></span>
          </label>`;
      }
    }

    paintDrawer();
  }

  function syncScene(animateMeWalk = false) {
    const b = getBoard();
    const c = getCrew();
    const night = isNightHour();
    root.classList.toggle('night', night);
    const bgImg = sceneEl.querySelector('img.bg');
    const wantBg = night ? 'assets/community/plaza-night.webp' : 'assets/community/plaza-day.webp';
    if (bgImg && bgImg.getAttribute('src') !== wantBg) bgImg.src = wantBg;

    const mySt = effectiveMyStatus();
    allPeers = livePeers(b, c, { limit: 64, myStatus: mySt });

    let filteredPool = statusFilter === 'all' ? allPeers : filterLivePeers(allPeers, statusFilter);
    if (zoneFilter) {
      filteredPool = filteredPool.filter(p => p && (p.me || zoneForStatus(p.liveStatus, p.status) === zoneFilter));
    }
    const chosenPool = filteredPool.length ? filteredPool : allPeers;
    const batch = pickBatch(chosenPool, batchIndex, STAGE_CAPACITY);
    batchCount = batch.batchCount;
    batchIndex = batch.batchIndex;
    const placed = assignZoneSpots(batch.items);

    const prevMe = scene.get('me');
    const prevMeCoords = prevMe ? { x: prevMe.x, y: prevMe.y } : null;

    scenePeers = placed.map(p => {
      const stMeta = p.liveStatus && STATUS_META[p.liveStatus] ? STATUS_META[p.liveStatus] : null;
      const mate = !p.me ? matchLocalMate(p.nick) : null;
      const peerTag = mate
        ? (stMeta ? `队友 · ${stMeta.short}` : '队友')
        : (stMeta ? `· ${stMeta.short}` : (p.status === 'off' ? '· 暂离' : (p.lv ? `Lv.${num(p.lv)}` : '')));
      const hoverLine = p.me
        ? (stMeta ? `${stMeta.icon} ${stMeta.label}` : '')
        : [mate ? '🤝 队友' : '', p.lv ? `Lv.${num(p.lv)}` : '', stMeta ? stMeta.label : (p.status === 'off' ? '暂离' : '')].filter(Boolean).join(' · ');
      return {
        ...p,
        isMate: !!mate,
        name: p.nick,
        tag: p.me ? meTagFor(p.nick) : peerTag,
        line: hoverLine,
      };
    });

    scene.sync(scenePeers);

    // 当用户手动切换状态时，让「我」的桌宠从原位自然走到对应新区域！
    if (animateMeWalk && prevMeCoords) {
      const meObj = scene.get('me');
      const targetMe = scenePeers.find(x => x.me);
      if (meObj && targetMe && Math.hypot(targetMe.x - prevMeCoords.x, targetMe.y - prevMeCoords.y) > 4) {
        scene.place(meObj, prevMeCoords.x, prevMeCoords.y, true);
        scene.walkTo(meObj, targetMe.x, targetMe.y);
      }
    }

    paintHud();
    if (selPet) paintPetPop();
    paintOverlays();
  }

  function roam() {
    if (!visible) return;
    if (selfPlan && Math.random() < selfPlan.chance) {
      const me = scene.get('me');
      const others = [...scene.pets.values()].filter(o => o.id !== 'me' && !o.busy);
      if (me && !me.busy && others.length) {
        const to = others[Math.floor(Math.random() * others.length)];
        const line = selfPlan.bubbles.length ? selfPlan.bubbles[Math.floor(Math.random() * selfPlan.bubbles.length)] : '';
        if (line) {
          scene.visit(me, to, { glyph: selfPlan.prop, lines: [line], gap: 2600 });
          return;
        }
      }
    }
    const list = [...scene.pets.values()].filter(o => !o.busy && o.id !== 'me' && o.data && o.data.status !== 'off');
    if (!list.length) return;
    const a = list[Math.floor(Math.random() * list.length)];
    if (Math.random() < 0.42) {
      const msg = milestoneBubbleFor(a.data);
      if (msg) scene.say(a, msg, 3400);
      return;
    }
    // 在所属功能区内轻微漫步，不跨区乱跑破坏分区逻辑
    const z = (a.data && a.data.zone) || 'desk';
    const homeSpots = ZONE_SPOTS[z] || ZONE_SPOTS.desk;
    const anchor = homeSpots[Math.floor(Math.random() * homeSpots.length)];
    const nx = Math.max(11, Math.min(86, anchor[0] + (Math.random() - 0.5) * 6));
    const ny = Math.max(42, Math.min(90, anchor[1] + (Math.random() - 0.5) * 5));
    scene.walkTo(a, nx, ny);
  }

  async function doGreet(kind, toToken, nick) {
    if (!toToken || greetBusyToken) return;
    greetBusyToken = toToken;
    paintPetPop();
    const res = await invoke('send-greet', { toToken, kind });
    greetBusyToken = '';
    const g = GREET_META[kind] || GREET_META.wave;
    if (res && res.ok) {
      greetedTokens.add(toToken);
      const me = scene.get('me');
      const target = [...scene.pets.values()].find(o => o.data && o.data.toToken === toToken);
      if (me && target && !me.busy) {
        scene.visit(me, target, { glyph: g.glyph, lines: [g.line(nick || '同事')], deliver: true, gap: 2200 });
      }
      toast?.(formatGreetReplyText(res, nick, kind));
    } else {
      toast?.(formatGreetReplyText(res, nick, kind));
    }
    paintPetPop();
    paintOverlays();
  }

  root.addEventListener('click', async e => {
    const zBtn = e.target.closest('[data-sq-zone]');
    if (zBtn) {
      e.stopPropagation();
      const z = zBtn.dataset.sqZone || '';
      zoneFilter = zoneFilter === z ? '' : z;
      statusFilter = 'all';
      batchIndex = 0;
      syncScene();
      return;
    }

    const fBtn = e.target.closest('[data-sq-filter]');
    if (fBtn) {
      e.stopPropagation();
      statusFilter = fBtn.dataset.sqFilter || 'all';
      zoneFilter = '';
      batchIndex = 0;
      syncScene();
      return;
    }

    const peerBtn = e.target.closest('[data-sq-peer]');
    if (peerBtn) {
      e.stopPropagation();
      selPet = peerBtn.dataset.sqPeer;
      inboxOpen = false;
      statusOpen = false;
      tipsOpen = false;
      prefsOpen = false;
      scene.select(selPet);
      paintPetPop();
      paintOverlays();
      return;
    }

    const askMateBtn = e.target.closest('[data-sq-askmate]');
    if (askMateBtn) {
      e.stopPropagation();
      const mid = askMateBtn.dataset.sqAskmate || '';
      if (mid && typeof window !== 'undefined' && typeof window.__teammatesShow === 'function') {
        window.__teammatesShow(mid);
      } else {
        toast?.('请从左侧导航打开「团队」页向队友提问');
      }
      return;
    }

    const skSceneBtn = e.target.closest('[data-sq-skscene]');
    if (skSceneBtn) {
      e.stopPropagation();
      skillScene = skSceneBtn.dataset.sqSkscene || 'newcomer';
      skillExpanded = false;
      skillQuery = '';
      skillDetailId = '';
      paintOverlays();
      return;
    }

    const skActBtn = e.target.closest('[data-sq-skillact]');
    if (skActBtn) {
      e.stopPropagation();
      await handleSkillAction(skActBtn.dataset.sqSkillact, skActBtn.dataset.sqSkillid);
      return;
    }

    const auditDirBtn = e.target.closest('[data-sq-auditdir]');
    if (auditDirBtn) {
      e.stopPropagation();
      await auditLocalSkillDir(auditDirBtn.dataset.sqAuditdir, auditDirBtn.dataset.sqAuditname);
      return;
    }

    const greetBtn = e.target.closest('[data-sq-greet]');
    if (greetBtn) {
      e.stopPropagation();
      await doGreet(greetBtn.dataset.sqGreet, greetBtn.dataset.sqToken, greetBtn.dataset.sqNick);
      return;
    }

    const setStBtn = e.target.closest('[data-sq-setstatus]');
    if (setStBtn) {
      e.stopPropagation();
      const val = setStBtn.dataset.sqSetstatus || '';
      const patch = val ? { shareStatus: true, manualStatus: val } : { shareStatus: true, manualStatus: '' };
      const r = await invoke('set-live-prefs', patch);
      if (r && r.ok) {
        prefs = { shareStatus: r.shareStatus === true, receiveGreets: r.receiveGreets === true, manualStatus: r.manualStatus || '' };
        if (typeof r.myStatus === 'string') myStatus = r.myStatus;
        if (typeof r.autoStatus === 'string') autoStatus = r.autoStatus;
        if (typeof r.autoReason === 'string') autoReason = r.autoReason;
        statusOpen = false;
        syncScene(true);
        const m = STATUS_META[val];
        toast?.(m ? `已切换状态为「${m.icon} ${m.label}」，保持 2 小时` : '已恢复自动识别状态');
        const meObj = scene.get('me');
        if (meObj && m) scene.say(meObj, `${m.icon} ${m.label}`, 2800);
      }
      return;
    }

    const actEl = e.target.closest('[data-sq-act]');
    if (!actEl) return;
    e.stopPropagation();
    const act = actEl.dataset.sqAct;
    if (act === 'closepop') {
      selPet = null;
      scene.select('');
      paintPetPop();
      return;
    }
    if (act === 'closeoverlay') {
      inboxOpen = false;
      statusOpen = false;
      tipsOpen = false;
      releaseSkillPane();
      prefsOpen = false;
      paintHud();
      paintOverlays();
      return;
    }
    if (act === 'togglefocus') {
      inboxOpen = false;
      statusOpen = false;
      tipsOpen = false;
      prefsOpen = false;
      await toggleFocusSession();
      paintHud();
      paintOverlays();
      return;
    }
    if (act === 'toggletips') {
      tipsOpen = !tipsOpen;
      skillShareOpen = false;
      skillPreview = null;
      inboxOpen = false;
      statusOpen = false;
      prefsOpen = false;
      drawerOpen = false;
      if (tipsOpen && !skillLoaded) void loadCompanySkills(false);
      else if (tipsOpen && skillCloud.enabled && !skillCloud.loaded) void loadCloudOverview(false);
      // 收起时放掉搜索结果与展开的长列表，不在渲染层留大数组
      if (!tipsOpen) releaseSkillPane();
      paintHud();
      paintOverlays();
      return;
    }
    if (act === 'refreshskills') {
      await loadCompanySkills(true);
      void loadCloudOverview(true);
      toast?.('已刷新技能广场');
      return;
    }
    if (act === 'skmore') { skillExpanded = true; paintSkillPane(); return; }
    if (act === 'skgosearch') {
      const qEl = root.querySelector('[data-sq-skillq]');
      if (qEl) { qEl.focus(); qEl.placeholder = '输入想干的活，回车搜全公司官方市场'; }
      return;
    }
    if (act === 'skcloudsearch') { await runCloudSearch(); return; }
    if (act === 'skcloudretry') { skillCloudSearch = null; await runCloudSearch(); return; }
    if (act === 'skw3login') {
      try { await ipcRenderer.invoke('w3-login:login'); } catch { /* 登录窗由登录中心负责 */ }
      skillCloudSearch = null;
      await loadCloudOverview(true);
      if (skillQuery.trim()) void runCloudSearch();
      return;
    }
    if (act === 'openshare') {
      skillShareOpen = true;
      skillAudit = null;
      paintOverlays();
      void loadShareCandidates();
      return;
    }
    if (act === 'closeshare') {
      skillShareOpen = false;
      paintOverlays();
      return;
    }
    if (act === 'pickskilldir') {
      try {
        const r = await ipcRenderer.invoke('community-plaza:pick-dir');
        if (r && r.ok && r.path) await auditLocalSkillDir(r.path, '');
      } catch { toast?.('未能打开目录选择框'); }
      return;
    }
    if (act === 'copysubmit') {
      const txt = skillAudit?.report?.draftMarkdown || skillAudit?.report?.markdown || '';
      if (!txt) { toast?.('没有可复制的投稿草稿'); return; }
      try {
        if (typeof require === 'function') require('electron').clipboard.writeText(txt);
        else if (navigator.clipboard) void navigator.clipboard.writeText(txt);
        toast?.('已复制脱敏投稿稿，可直接贴到内源精选提交流程');
      } catch { toast?.('复制失败，请稍后重试'); }
      return;
    }
    if (act === 'opensubmit') {
      try {
        const r = await ipcRenderer.invoke('community-plaza:open-submit');
        if (!r || r.ok === false) toast?.((r && r.error) || '当前版本未配置内源投稿地址');
      } catch { toast?.('打开内源投稿页失败'); }
      return;
    }
    if (act === 'closedrawer') {
      drawerOpen = false;
      paintHud();
      paintDrawer();
      return;
    }
    if (act === 'shuffle') {
      batchIndex = (batchIndex + 1) % Math.max(1, batchCount);
      syncScene();
      toast?.(batchCount > 1 ? `已换一批同场同行（第 ${batchIndex + 1}/${batchCount} 批）` : '已刷新同场站位');
      return;
    }
    if (act === 'togglestatus') {
      statusOpen = !statusOpen;
      inboxOpen = false;
      tipsOpen = false;
      prefsOpen = false;
      drawerOpen = false;
      if (statusOpen) void loadLiveMeta(false);
      paintHud();
      paintOverlays();
      return;
    }
    if (act === 'toggleinbox') {
      inboxOpen = !inboxOpen;
      statusOpen = false;
      tipsOpen = false;
      prefsOpen = false;
      drawerOpen = false;
      if (inboxOpen) {
        await loadLiveMeta(true);
        if (unseenCount > 0) {
          const r = await invoke('mark-greets-seen', {});
          if (r && r.ok) unseenCount = 0;
        }
      }
      paintHud();
      paintOverlays();
      return;
    }
    if (act === 'toggledrawer') {
      drawerOpen = !drawerOpen;
      inboxOpen = false;
      statusOpen = false;
      tipsOpen = false;
      prefsOpen = false;
      paintHud();
      paintOverlays();
      return;
    }
    if (act === 'toggleprefs') {
      prefsOpen = !prefsOpen;
      inboxOpen = false;
      statusOpen = false;
      tipsOpen = false;
      drawerOpen = false;
      paintHud();
      paintOverlays();
    }
  });

  root.addEventListener('change', async e => {
    const chk = e.target.closest('[data-sq-pref]');
    if (!chk) return;
    const key = chk.dataset.sqPref;
    const val = !!chk.checked;
    const r = await invoke('set-live-prefs', { [key]: val });
    if (r && r.ok) {
      prefs = { shareStatus: r.shareStatus === true, receiveGreets: r.receiveGreets === true, manualStatus: r.manualStatus || '' };
      if (typeof r.myStatus === 'string') myStatus = r.myStatus;
      if (typeof r.autoStatus === 'string') autoStatus = r.autoStatus;
      if (typeof r.autoReason === 'string') autoReason = r.autoReason;
      syncScene();
      toast?.(key === 'shareStatus'
        ? (val ? '已开启对外展示你的实时状态' : '已隐藏你的实时状态')
        : (val ? '已开启轻问候卡片提醒' : '已改为仅侧栏红点提醒轻问候'));
    }
  });

  root.addEventListener('input', e => {
    const qEl = e.target.closest('[data-sq-skillq]');
    if (!qEl) return;
    skillQuery = qEl.value || '';
    skillExpanded = false;
    const listEl = root.querySelector('[data-sq="skilllist"]');
    if (listEl) listEl.innerHTML = renderSkillListHtml();
    const railEl = root.querySelector('[data-sq="skillrail"]');
    if (railEl) railEl.innerHTML = renderSkillRailHtml();
  });
  root.addEventListener('keydown', e => {
    const qEl = e.target && e.target.closest && e.target.closest('[data-sq-skillq]');
    if (!qEl || e.key !== 'Enter') return;
    e.preventDefault();
    skillQuery = qEl.value || '';
    if (skillQuery.trim()) void runCloudSearch();
  });

  function show(opts = {}) {
    visible = true;
    scene.setPaused(false);
    if (!selfListening && ipcRenderer && typeof ipcRenderer.on === 'function') {
      selfListening = true;
      ipcRenderer.on('self-distill:changed', onSelfChanged);
    }
    if (!rolesListening && ipcRenderer && typeof ipcRenderer.on === 'function') {
      rolesListening = true;
      ipcRenderer.on('hub-pet:roles-state', onRolesChanged);
    }
    if (!skillListening && ipcRenderer && typeof ipcRenderer.on === 'function') {
      skillListening = true;
      ipcRenderer.on('skill-plaza:changed', onSkillChanged);
    }
    syncScene();
    void refreshRolePacks(false);
    void refreshSelf(false);
    void refreshLocalMates(false);
    void syncPetFocusState();
    // 怠速零开销（2026-12-09）：进广场不扫技能、不连官方市场，用户点开「🧰 Skill 角」才读
    void loadLiveMeta(true).then(() => {
      if (!visible) return;
      if (opts && opts.openInbox) {
        inboxOpen = true;
        prefsOpen = false;
        statusOpen = false;
        drawerOpen = false;
        if (unseenCount > 0) void invoke('mark-greets-seen', {}).then(() => { unseenCount = 0; paintHud(); });
      }
      syncScene();
    });
    clearInterval(timer);
    timer = setInterval(roam, 2800);
  }

  function hide() {
    releaseSkillPane();
    visible = false;
    scene.setPaused(true);
    selPet = null;
    inboxOpen = false;
    statusOpen = false;
    tipsOpen = false;
    prefsOpen = false;
    drawerOpen = false;
    if (focusTickTimer) { clearInterval(focusTickTimer); focusTickTimer = null; }
    scene.select('');
    paintPetPop();
    paintOverlays();
    clearInterval(timer);
    timer = null;
    if (selfListening && ipcRenderer && typeof ipcRenderer.removeListener === 'function') {
      ipcRenderer.removeListener('self-distill:changed', onSelfChanged);
      selfListening = false;
    }
    if (rolesListening && ipcRenderer && typeof ipcRenderer.removeListener === 'function') {
      ipcRenderer.removeListener('hub-pet:roles-state', onRolesChanged);
      rolesListening = false;
    }
    if (skillListening && ipcRenderer && typeof ipcRenderer.removeListener === 'function') {
      ipcRenderer.removeListener('skill-plaza:changed', onSkillChanged);
      skillListening = false;
    }
  }

  function applyGreets(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (Array.isArray(payload.inbox)) inbox = payload.inbox;
    if (Number.isFinite(Number(payload.unseenCount))) unseenCount = Number(payload.unseenCount);
    if (visible) { paintHud(); paintOverlays(); }
  }

  function applyLiveStatus(payload) {
    if (!payload || typeof payload !== 'object') return;
    const prevSt = effectiveMyStatus();
    if (payload.prefs && typeof payload.prefs === 'object') {
      prefs = {
        shareStatus: payload.prefs.shareStatus === true,
        receiveGreets: payload.prefs.receiveGreets === true,
        manualStatus: payload.prefs.manualStatus || '',
      };
    }
    if (typeof payload.myStatus === 'string') myStatus = payload.myStatus;
    if (typeof payload.autoStatus === 'string') autoStatus = payload.autoStatus;
    if (typeof payload.autoReason === 'string') autoReason = payload.autoReason;
    const nextSt = effectiveMyStatus();
    if (!visible) return;
    syncScene(nextSt !== prevSt);
    if (nextSt && nextSt !== prevSt) {
      const m = STATUS_META[nextSt];
      const meObj = scene.get('me');
      if (meObj && m) scene.say(meObj, `${m.icon} ${m.label}`, 2600);
    }
  }

  return {
    el: root,
    show,
    hide,
    refresh: () => syncScene(false),
    applyGreets,
    applyLiveStatus,
    openInbox: () => show({ openInbox: true }),
  };
}

module.exports = {
  createSquare,
  people,
  livePeers,
  pickBatch,
  zoneForStatus,
  assignZoneSpots,
  statusSummaryOf,
  filterLivePeers,
  headcount,
  isNightHour,
  greetKindsForHour,
  milestoneBubbleFor,
  filterCatalogItems,
  pickSerendipityItem,
  formatGreetReplyText,
  STATUS_META,
  GREET_META,
};
