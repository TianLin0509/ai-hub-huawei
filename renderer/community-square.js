'use strict';
// 社区 › 广场（2026-12-08 重构为「共享工位 · 活人广场」）：
// 1) 顶部实时脉搏栏：在线/今日活跃、黄绿区分布、晚间亮灯、实时状态统计、今日收到问候与隐私开关；
// 2) 中央大画幅共享工位场景：展示最近活跃同行（不限于榜单前 20）+ 真实进化头饰 + 实时工作状态形象（敲代码/开会/专注/小憩/打盹）+ 真实轻问候送达；
// 3) 下方紧凑「活跃同行」名单条：按状态筛选，一眼扫清谁在活跃，点谁就能打招呼或递杯咖啡（零自由文本、零人工维护）。
const { createScene, petSrc, esc, loadSelfPlan } = require('./community-scene');
const { CATEGORIES } = require('../core/community-plaza/catalog');

const num = n => Number(n || 0).toLocaleString('en-US');
const CAT_LABEL = Object.fromEntries(CATEGORIES.map(c => [c.id, c.label]));
const ZONE_NAMES = { yellow: '黄区', green: '绿区', blue: '蓝区', other: '其他' };

const STATUS_META = Object.freeze({
  working: { id: 'working', label: '工作中', short: '工作中', icon: '⚡', tone: 'coding' },
  coding: { id: 'coding', label: '敲代码中', short: '敲代码', icon: '💻', tone: 'coding' },
  meeting: { id: 'meeting', label: '开会中', short: '开会中', icon: '🎧', tone: 'meeting' },
  ppt: { id: 'ppt', label: '做 PPT 中', short: '做 PPT', icon: '📊', tone: 'coding' },
  writing: { id: 'writing', label: '写材料中', short: '写材料', icon: '📝', tone: 'coding' },
  research: { id: 'research', label: '查资料中', short: '查资料', icon: '🔎', tone: 'coding' },
  discuss: { id: 'discuss', label: '讨论中', short: '讨论中', icon: '💬', tone: 'coding' },
  focus: { id: 'focus', label: '专注中', short: '专注', icon: '🎯', tone: 'focus' },
  idle: { id: 'idle', label: '小憩中', short: '小憩', icon: '☕', tone: 'idle' },
  sleep: { id: 'sleep', label: '打盹中', short: '打盹', icon: '💤', tone: 'sleep' },
});
const ACTIVE_WORK_STATES = new Set(['working', 'coding', 'ppt', 'writing', 'research', 'discuss']);
const MANUAL_STATUS_CHOICES = ['working', 'coding', 'meeting', 'ppt', 'writing', 'research', 'discuss', 'focus', 'idle'];
const STATUS_ORDER = ['working', 'coding', 'meeting', 'ppt', 'writing', 'research', 'discuss', 'focus', 'idle'];

const GREET_META = Object.freeze({
  wave: { kind: 'wave', glyph: '👋', label: '打个招呼', past: '向你打了个招呼', line: n => `嗨 ${n}，一起加油 👋` },
  coffee: { kind: 'coffee', glyph: '☕', label: '递杯咖啡', past: '给你递了杯咖啡', line: n => `${n}辛苦啦，递一杯咖啡 ☕` },
  night: { kind: 'night', glyph: '🌙', label: '加班辛苦啦', past: '说夜深辛苦啦', line: n => `${n}夜深辛苦啦，早点休息 🌙` },
});

// 进化段位标题读取（复用核心规则，供名片展示）
let profileRules = null;
function evolutionLabel(lv) {
  if (!profileRules) {
    try { profileRules = require('../core/profile/rules'); } catch { profileRules = { evolutionOf: () => ({ name: '' }) }; }
  }
  const n = Number(lv) || 0;
  if (n < 10 || typeof profileRules.evolutionOf !== 'function') return '';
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

// 活人广场主列表（2026-12-08）：优先使用收件机的 activePeers（含未上榜的新同事、实时状态与每日轮换令牌），老收件机平滑回退到 people()。
function livePeers(board, crew, { limit = 36, myStatus = '' } = {}) {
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
  const stRank = s => (ACTIVE_WORK_STATES.has(s) ? 4 : s === 'meeting' ? 3 : s === 'focus' ? 2 : s === 'idle' ? 1 : 0);
  rest.sort((a, b) => ((b.status === 'on') - (a.status === 'on')) || (stRank(b.liveStatus) - stRank(a.liveStatus)) || (b.wxp - a.wxp));
  return [meEntry, ...rest.slice(0, Math.max(0, limit - 1))];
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

// 兼容旧单测：顶部人数统计。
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

function milestoneBubbleFor(p) {
  if (!p) return '';
  if (p.liveStatus === 'meeting') return '🎧 正在开会中';
  if (p.liveStatus === 'ppt') return '📊 正在打磨 PPT';
  if (p.liveStatus === 'writing') return '📝 正在写材料';
  if (p.liveStatus === 'research') return '🔎 正在查资料';
  if (p.liveStatus === 'discuss') return '💬 正在讨论方案';
  if (p.liveStatus === 'focus') return '🎯 专注干活中';
  if (p.streak >= 5) return `🔥 工作日连胜 ${num(p.streak)} 天`;
  if (p.ach >= 6) return `🏆 已点亮 ${num(p.ach)} 枚成就`;
  if (p.lv >= 5) return `🚀 已升级到 Lv.${num(p.lv)}`;
  if (p.wxp >= 200) return `⚡ 本周活力 ${num(p.wxp)}`;
  return '';
}

// 兼容旧单测导出（工具箱已不再占用广场主区，但保持函数兼容不破坏历史单测）。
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
  root.className = 'cmy-sub';
  root.dataset.sub = 'square';
  root.innerHTML = `<div class="sq-pulse" data-slot="pulse"></div>
    <div class="sq-stage" data-slot="stage">
      <div class="cc-scene" data-slot="scene">
        <img class="bg" src="assets/community/plaza.svg" alt="">
        <div class="sq-night-veil" aria-hidden="true"></div>
        <div class="cc-hud" style="left:12px;top:10px"><span class="cc-chip" data-slot="count"></span></div>
        <div class="cc-hud sq-hud-r" style="right:12px;top:10px" data-slot="hudr"></div>
        <div class="sq-pet-pop" data-slot="petpop" hidden></div>
        <div class="sq-float-pop" data-slot="inboxpop" hidden></div>
        <div class="sq-float-pop" data-slot="statuspop" hidden></div>
        <div class="sq-float-pop sq-prefs-pop" data-slot="prefspop" hidden></div>
      </div>
    </div>
    <div class="sq-roster" data-slot="roster"></div>`;
  host.append(root);

  const $ = s => root.querySelector(`[data-slot="${s}"]`);
  const sceneEl = $('scene');
  let allPeers = [];
  let scenePeers = [];
  let selPet = null;
  let timer = null;
  let visible = false;
  let statusFilter = 'all';
  let inbox = [];
  let unseenCount = 0;
  let inboxOpen = false;
  let statusOpen = false;
  let prefsOpen = false;
  let prefs = { shareStatus: true, receiveGreets: true, manualStatus: '' };
  let myStatus = '';
  let autoStatus = '';
  const greetedTokens = new Set();
  let greetBusyToken = '';

  // 像我（蒸馏自己 › 应用到社区）
  let selfPlan = null;
  let selfAt = 0;
  const SELF_TTL_MS = 5 * 60000;
  let selfListening = false;
  let selfSeq = 0;
  const onSelfChanged = () => { void refreshSelf(true); };

  const scene = createScene(sceneEl, {
    depth: [44, 88],
    minS: 0.78,
    maxS: 1.06,
    onPick: o => {
      inboxOpen = false;
      statusOpen = false;
      prefsOpen = false;
      selPet = o.id;
      scene.select(o.id);
      paintPetPop();
      paintOverlays();
    },
  });
  sceneEl.addEventListener('click', () => {
    selPet = null;
    inboxOpen = false;
    statusOpen = false;
    prefsOpen = false;
    scene.select('');
    paintPetPop();
    paintOverlays();
  });

  // 18 个分散落点（围绕中央喷泉错落排布，避免站进水池里，前排近大、后排远小）
  const SPOTS = [
    [35, 78], [21, 58], [67, 78], [79, 58], [29, 52], [71, 52], [12, 74], [88, 74], [48, 86],
    [19, 82], [81, 82], [38, 48], [62, 48], [15, 50], [85, 50], [26, 68], [74, 68], [50, 46],
  ];

  function meTagFor(nick) {
    const t = selfPlan && selfPlan.tag ? selfPlan.tag : '';
    if (!nick || nick === '我') return t;
    return t ? `我 · ${t}` : '我';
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
      const tagEl = me.el.querySelector('small');
      if (tagEl) tagEl.textContent = me.data.tag;
      const stMeta = STATUS_META[myStatus];
      me.data.line = (stMeta ? `${stMeta.icon} ${stMeta.label}` : '') || (selfPlan && selfPlan.tag) || '';
      const stEl = me.el.querySelector('.st');
      if (stEl) stEl.textContent = me.data.line;
    }
  }

  async function loadLiveMeta(refreshInbox = false) {
    const r = await invoke('get-greets', { refresh: refreshInbox });
    if (r && r.ok !== false) {
      if (Array.isArray(r.inbox)) inbox = r.inbox;
      if (Number.isFinite(Number(r.unseenCount))) unseenCount = Number(r.unseenCount);
      if (r.prefs && typeof r.prefs === 'object') {
        prefs = {
          shareStatus: r.prefs.shareStatus !== false,
          receiveGreets: r.prefs.receiveGreets !== false,
          manualStatus: typeof r.prefs.manualStatus === 'string' ? r.prefs.manualStatus : '',
        };
      }
      if (typeof r.myStatus === 'string') myStatus = r.myStatus;
      if (typeof r.autoStatus === 'string') autoStatus = r.autoStatus;
    }
  }

  function paintPulseBar() {
    const bar = $('pulse');
    const board = getBoard?.() || {};
    const night = isNightHour();
    const totalOnline = Number(board.online) || 0;
    const today = Number(board.today) || 0;
    const zones = board.zones && typeof board.zones === 'object'
      ? ['yellow', 'green', 'blue'].map(z => ({ id: z, name: ZONE_NAMES[z], n: Number(board.zones[z]?.online) || 0 })).filter(z => z.id !== 'blue' || z.n > 0)
      : [];
    const stSum = statusSummaryOf(board, allPeers);
    const statusPills = STATUS_ORDER
      .map(id => [id, Number(stSum[id]) || 0])
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([id, n]) => {
        const m = STATUS_META[id];
        const on = statusFilter === id;
        return `<button type="button" class="sq-st-chip${on ? ' on' : ''}" data-sq-st="${id}">${m.icon} ${esc(m.short)} <b>${num(n)}</b></button>`;
      }).join('');
    const myMeta = prefs.shareStatus && STATUS_META[myStatus] ? STATUS_META[myStatus] : null;
    const myBadge = myMeta
      ? `<button type="button" class="sq-my-st" data-sq="togglestatus" title="点一下切换我的实时状态或切回自动识别">${myMeta.icon} 我：${esc(myMeta.label)} ▾</button>`
      : '<button type="button" class="sq-my-st muted" data-sq="togglestatus" title="点一下设置或开启我的状态">已隐藏我的状态 ▾</button>';

    bar.innerHTML = `<div class="sq-pulse-main">
        <span class="sq-live-num"><i class="cc-dot on"></i>在线 <b>${num(totalOnline || headcount(allPeers, board).online)}</b></span>
        ${today ? `<span class="sq-pulse-sep">·</span><span class="sq-pulse-meta">今日活跃 <b>${num(today)}</b></span>` : ''}
        ${zones.length ? `<span class="sq-pulse-sep">·</span><span class="sq-pulse-zones">${zones.map(z => `${esc(z.name)} <b>${num(z.n)}</b>`).join(' / ')}</span>` : ''}
        ${night && totalOnline ? `<span class="sq-pulse-night">🌙 晚间还有 ${num(totalOnline)} 位同行亮灯</span>` : ''}
        ${statusPills ? `<span class="sq-st-chips">${statusPills}</span>` : ''}
      </div>
      <div class="sq-pulse-ops">
        ${myBadge}
        <button type="button" class="cc-btn cc-xs sq-inbox-btn${inboxOpen ? ' pri' : ''}" data-sq="toggleinbox">
          ☕ 今日收到 <b>${num(inbox.length)}</b>${unseenCount ? `<span class="sq-red-dot">${unseenCount > 99 ? '99+' : unseenCount}</span>` : ''}
        </button>
        <button type="button" class="cc-btn ghost cc-xs${prefsOpen ? ' on' : ''}" data-sq="toggleprefs" title="状态与问候隐私设置">⚙ 设置</button>
      </div>`;
  }

  function paintStageChrome() {
    const stage = $('stage');
    const board = getBoard?.() || {};
    const night = isNightHour();
    stage.classList.toggle('is-night', night);
    const hc = headcount(allPeers, board);
    const totalOnline = Number(board.online) || hc.online;
    $('count').innerHTML = night
      ? `🌙 共享工位 · <b>${num(totalOnline)}</b> 位同行亮着灯`
      : `🌤 共享工位 · <b>${num(hc.online)}</b> 位在线活跃中`;
    const hudR = $('hudr');
    const modeNote = board.boardReadOnly
      ? '<span class="cc-chip">跨区同步 · 问候约 1 小时送达</span>'
      : '<span class="cc-chip">点桌宠可打招呼或递咖啡</span>';
    hudR.innerHTML = modeNote;
  }

  function paintPetPop() {
    const pop = $('petpop');
    const p = allPeers.find(x => x.id === selPet);
    if (!p) { pop.hidden = true; pop.innerHTML = ''; return; }
    pop.hidden = false;
    const stMeta = p.liveStatus && STATUS_META[p.liveStatus] ? STATUS_META[p.liveStatus] : null;
    const statusLabel = stMeta
      ? `${stMeta.icon} ${stMeta.label}`
      : (p.status === 'on' ? '在线活跃' : p.status === 'off' ? '暂离休息' : '近期来过');
    const f = facts(p);
    const kinds = greetKindsForHour();
    const canGreet = !p.me && !!p.toToken;
    const already = canGreet && greetedTokens.has(p.toToken);
    const busy = canGreet && greetBusyToken === p.toToken;
    const greetBtns = p.me
      ? '<span class="cc-note">这是你的桌宠</span>'
      : !canGreet
        ? '<span class="cc-note">收件机升级后即可真实问候</span>'
        : kinds.map(k => {
          const gm = GREET_META[k];
          return `<button type="button" class="cc-btn${k === 'coffee' ? ' pri' : ''} cc-xs" data-sq-greet="${k}" data-to="${esc(p.toToken)}"${already || busy ? ' disabled' : ''}>${gm.glyph} ${already ? '今日已问候' : gm.label}</button>`;
        }).join('');
    const meetingHint = !p.me && p.liveStatus === 'meeting'
      ? '<div class="sq-pop-hint">🎧 对方正在开会，问候会静音存进桌宠小圆点，散会后看到</div>'
      : '';
    const avatarSrc = petSrc(p.pet, stMeta && ACTIVE_WORK_STATES.has(stMeta.id) ? 'typing' : (p.status === 'off' ? 'sleep' : 'idle')).src;
    pop.innerHTML = `<div class="sq-pet-pop-row">
        <img src="${esc(avatarSrc)}" alt="">
        <div class="grow">
          <div class="sq-pet-pop-nm"><b data-i18n-skip>${esc(p.nick)}</b><span class="cc-pill ${p.status === 'off' ? 'done' : 'auto'}">${esc(statusLabel)}</span></div>
          <div class="cc-note">${esc(f.join(' · ') || '刚加入广场的新同行')}</div>
          ${meetingHint}
        </div>
        <div class="sq-pet-pop-acts">
          ${greetBtns}
          <button type="button" class="cc-btn ghost cc-xs" data-sq="closepop" aria-label="关闭">×</button>
        </div>
      </div>`;
  }

  function paintOverlays() {
    const inboxEl = $('inboxpop');
    if (!inboxOpen) {
      inboxEl.hidden = true;
      inboxEl.innerHTML = '';
    } else {
      inboxEl.hidden = false;
      const rows = inbox.length
        ? inbox.map(g => {
          const gm = GREET_META[g.kind] || GREET_META.wave;
          const replied = g.fromToken && greetedTokens.has(g.fromToken);
          const replyBtn = g.fromToken
            ? `<button type="button" class="cc-btn cc-xs" data-sq-greet="wave" data-to="${esc(g.fromToken)}" data-nick="${esc(g.fromNick)}"${replied ? ' disabled' : ''}>${replied ? '已回礼' : '👋 回挥个手'}</button>`
            : '';
          return `<div class="sq-inbox-row">
              <img src="${esc(petSrc(g.fromPet, 'happy').src)}" alt="">
              <div class="grow">
                <div class="sq-inbox-txt"><b data-i18n-skip>${esc(g.fromNick || '同事')}</b> ${esc(gm.past)} ${gm.glyph}</div>
                <div class="cc-note">${esc(clockHHMM(g.at))}${g.fromLv ? ` · Lv.${num(g.fromLv)}` : ''}</div>
              </div>
              ${replyBtn}
            </div>`;
        }).join('')
        : '<div class="cc-note sq-inbox-empty">今天还没有收到问候，先去给正在敲代码的同行递杯咖啡吧 ☕</div>';
      inboxEl.innerHTML = `<div class="sq-float-head"><b>今日收到的问候（${num(inbox.length)}）</b><button type="button" class="cc-btn ghost cc-xs" data-sq="closeoverlays">×</button></div>
        <div class="sq-inbox-list">${rows}</div>`;
    }

    const statusEl = $('statuspop');
    if (!statusOpen) {
      statusEl.hidden = true;
      statusEl.innerHTML = '';
    } else {
      statusEl.hidden = false;
      const autoMeta = STATUS_META[autoStatus];
      const isAuto = prefs.shareStatus && !prefs.manualStatus;
      const grid = MANUAL_STATUS_CHOICES.map(id => {
        const m = STATUS_META[id];
        const on = prefs.shareStatus && prefs.manualStatus === id;
        return `<button type="button" class="sq-status-opt${on ? ' on' : ''}" data-sq-setst="${id}">${m.icon} ${esc(m.short)}</button>`;
      }).join('');
      statusEl.innerHTML = `<div class="sq-float-head"><b>设置我的实时状态</b><button type="button" class="cc-btn ghost cc-xs" data-sq="closeoverlays">×</button></div>
        <div class="sq-status-body">
          <button type="button" class="cc-btn sq-status-auto${isAuto ? ' pri' : ''}" data-sq-setst="">✨ 自动识别${autoMeta ? `（当前：${autoMeta.icon} ${esc(autoMeta.label)}）` : ''}</button>
          <div class="sq-status-grid">${grid}</div>
          <div class="cc-note">手动切换后保持 2 小时自动切回自动识别；仅发固定状态词，不含任何工作内容。</div>
        </div>`;
    }

    const prefsEl = $('prefspop');
    if (!prefsOpen) {
      prefsEl.hidden = true;
      prefsEl.innerHTML = '';
    } else {
      prefsEl.hidden = false;
      prefsEl.innerHTML = `<div class="sq-float-head"><b>广场隐私设置</b><button type="button" class="cc-btn ghost cc-xs" data-sq="closeoverlays">×</button></div>
        <div class="sq-prefs-body">
          <label class="sq-chk"><input type="checkbox" data-sq-pref="shareStatus"${prefs.shareStatus ? ' checked' : ''}><span>对外展示我的实时状态（工作中 / 开会 / 做 PPT / 小憩等）</span></label>
          <div class="cc-note">只发匿名状态词，绝不含会议标题、文档与对话内容。</div>
          <label class="sq-chk"><input type="checkbox" data-sq-pref="receiveGreets"${prefs.receiveGreets ? ' checked' : ''}><span>接收同事的广场轻问候（桌宠轻柔气泡提醒）</span></label>
          <div class="cc-note">开会、全屏或专注时自动静音，散会后在桌宠小圆点里查看。</div>
        </div>`;
    }
  }

  function paintRoster() {
    const box = $('roster');
    const filtered = filterLivePeers(allPeers, statusFilter);
    const onlineCount = allPeers.filter(p => p.me || p.status === 'on').length;
    const presentCounts = new Map();
    for (const p of allPeers) {
      if (!p || p.status === 'off' || !p.liveStatus) continue;
      const k = p.liveStatus === 'sleep' ? 'idle' : p.liveStatus;
      presentCounts.set(k, (presentCounts.get(k) || 0) + 1);
    }
    const dynamicFilters = [{ id: 'all', label: '全部' }];
    for (const id of STATUS_ORDER) {
      if (!presentCounts.has(id) && statusFilter !== id) continue;
      const m = STATUS_META[id];
      dynamicFilters.push({ id, label: `${m.icon} ${m.short}` });
      if (dynamicFilters.length >= 7) break;
    }
    const filterHtml = dynamicFilters.map(f =>
      `<button type="button" class="sq-pill${statusFilter === f.id ? ' on' : ''}" data-sq-st="${f.id}">${esc(f.label)}</button>`,
    ).join('');
    const cards = filtered.length
      ? filtered.map(p => {
        const stMeta = p.liveStatus && STATUS_META[p.liveStatus] ? STATUS_META[p.liveStatus] : null;
        const pose = stMeta && ACTIVE_WORK_STATES.has(stMeta.id) ? 'typing' : (p.status === 'off' ? 'sleep' : 'idle');
        const dotCls = ACTIVE_WORK_STATES.has(p.liveStatus) ? 'coding' : p.liveStatus === 'meeting' ? 'meeting' : p.liveStatus === 'focus' ? 'focus' : (p.status || 'on');
        const stText = stMeta ? `${stMeta.icon} ${stMeta.short}` : (p.status === 'on' ? '在线' : p.status === 'off' ? '暂离' : '近期');
        const greeted = p.toToken && greetedTokens.has(p.toToken);
        const quickBtn = !p.me && p.toToken
          ? `<button type="button" class="sq-quick-greet" data-sq-greet="coffee" data-to="${esc(p.toToken)}" data-nick="${esc(p.nick)}" title="${greeted ? '今日已问候' : '递杯咖啡'}"${greeted ? ' disabled' : ''}>${greeted ? '✓' : '☕'}</button>`
          : '';
        return `<div class="sq-peer-chip${p.me ? ' me' : ''}${selPet === p.id ? ' sel' : ''}${p.status === 'off' ? ' off' : ''}" data-sq-pick="${esc(p.id)}">
            <img src="${esc(petSrc(p.pet, pose).src)}" alt="">
            <div class="sq-peer-info">
              <div class="sq-peer-nm"><i class="cc-dot ${dotCls}"></i><span data-i18n-skip>${esc(p.nick)}</span>${p.me ? '<em>我</em>' : ''}</div>
              <div class="sq-peer-sub">${p.lv ? `Lv.${num(p.lv)} · ` : ''}${esc(stText)}</div>
            </div>
            ${quickBtn}
          </div>`;
      }).join('')
      : '<div class="cc-note sq-roster-empty">当前筛选状态下暂时没有同行，切回「全部」看看大家吧</div>';

    box.innerHTML = `<div class="sq-roster-head">
        <b>活跃同行</b>
        <span class="cc-note">在线 ${num(onlineCount)} / 共 ${num(allPeers.length)} 位</span>
        <div class="sq-roster-filters">${filterHtml}</div>
      </div>
      <div class="sq-roster-strip">${cards}</div>`;
  }

  function syncScene() {
    const board = getBoard?.() || {};
    if (Array.isArray(board.inbox) && board.inbox.length && !inbox.length) inbox = board.inbox;
    allPeers = livePeers(board, getCrew?.(), { limit: 36, myStatus: prefs.shareStatus ? myStatus : '' });
    scenePeers = allPeers.slice(0, SPOTS.length);
    const items = scenePeers.map((p, i) => {
      const sp = SPOTS[i % SPOTS.length];
      const stMeta = p.liveStatus && STATUS_META[p.liveStatus] ? STATUS_META[p.liveStatus] : null;
      const line = stMeta
        ? `${stMeta.icon} ${stMeta.short}`
        : (p.me ? (selfPlan && selfPlan.tag) || '' : (p.wxp ? `活力 ${num(p.wxp)}` : ''));
      return {
        id: p.id,
        me: p.me,
        name: p.nick,
        tag: p.me ? meTagFor(p.nick) : (p.lv ? `Lv.${p.lv}` : ''),
        pet: p.pet,
        lv: p.lv,
        status: p.status,
        liveStatus: p.liveStatus || '',
        line,
        x: sp[0],
        y: sp[1],
      };
    });
    scene.sync(items);
    for (const o of scene.pets.values()) o.el.classList.toggle('bub-left', o.x > 64);
    paintPulseBar();
    paintStageChrome();
    paintPetPop();
    paintOverlays();
    paintRoster();
  }

  function roam() {
    if (!visible) return;
    const idle = [...scene.pets.values()].filter(o => !o.busy && o.data && o.data.status !== 'off');
    if (idle.length < 2) return;
    if (selfPlan && selfPlan.chance && Math.random() < selfPlan.chance) {
      const me = scene.get('me');
      const others = idle.filter(o => !o.data.me);
      if (me && !me.busy && others.length) {
        const b = others[Math.floor(Math.random() * others.length)];
        const line = selfPlan.bubbles.length ? selfPlan.bubbles[Math.floor(Math.random() * selfPlan.bubbles.length)] : '过来串个门～';
        if (scene.visit(me, b, { glyph: selfPlan.prop || '', lines: [line], gap: 2600 })) return;
      }
    }
    const o = idle.filter(x => !x.data.me)[Math.floor(Math.random() * Math.max(1, idle.filter(x => !x.data.me).length))];
    if (!o) return;
    // 忙碌中 / 开会中 / 专注中的桌宠原地专注工作，不乱跑；小憩中的才偶尔逛一逛
    if (ACTIVE_WORK_STATES.has(o.data.liveStatus) || o.data.liveStatus === 'meeting' || o.data.liveStatus === 'focus') {
      const p = scenePeers.find(x => x.id === o.id);
      const b = milestoneBubbleFor(p);
      if (b && Math.random() < 0.45) scene.say(o, b, 3400);
      return;
    }
    const nx = Math.max(10, Math.min(90, o.x + (Math.random() - 0.5) * 14));
    const ny = Math.max(46, Math.min(86, o.y + (Math.random() - 0.5) * 10));
    scene.walkTo(o, nx, ny, () => {
      o.el.classList.toggle('bub-left', o.x > 64);
      const p = scenePeers.find(x => x.id === o.id);
      const b = milestoneBubbleFor(p);
      if (b && Math.random() < 0.42) scene.say(o, b, 3400);
    });
  }

  async function doSendGreet(toToken, kind, fallbackNick = '') {
    if (!toToken || greetBusyToken) return;
    const gm = GREET_META[kind] || GREET_META.wave;
    const peer = allPeers.find(x => x.toToken === toToken) || null;
    const nick = (peer && peer.nick) || fallbackNick || '同事';
    greetBusyToken = toToken;
    paintPetPop();
    try {
      const res = await invoke('send-greet', { toToken, kind });
      if (res && res.ok) {
        greetedTokens.add(toToken);
        const me = scene.get('me');
        const target = peer ? scene.get(peer.id) : null;
        if (me && target) {
          const replyLine = peer && peer.liveStatus === 'meeting' ? '🎧 开会中，散会后收下～' : '收到啦，一起加油～';
          scene.visit(me, target, { glyph: gm.glyph, deliver: true, lines: [gm.line(nick), replyLine] });
        }
        toast?.(formatGreetReplyText(res, nick, kind));
        selPet = null;
        scene.select('');
      } else {
        if (res && res.code === 'already-greeted') greetedTokens.add(toToken);
        toast?.(formatGreetReplyText(res, nick, kind));
      }
    } finally {
      greetBusyToken = '';
      paintPetPop();
      paintOverlays();
      paintRoster();
    }
  }

  root.addEventListener('click', async e => {
    const stBtn = e.target.closest('[data-sq-st]');
    if (stBtn) {
      e.stopPropagation();
      const next = stBtn.dataset.sqSt;
      statusFilter = statusFilter === next && next !== 'all' ? 'all' : next;
      paintPulseBar();
      paintRoster();
      return;
    }
    const setStBtn = e.target.closest('[data-sq-setst]');
    if (setStBtn) {
      e.stopPropagation();
      const val = setStBtn.dataset.sqSetst || '';
      const r = await invoke('set-live-prefs', { shareStatus: true, manualStatus: val });
      if (r && r.ok) {
        prefs = { shareStatus: r.shareStatus !== false, receiveGreets: r.receiveGreets !== false, manualStatus: r.manualStatus || '' };
        if (typeof r.myStatus === 'string') myStatus = r.myStatus;
        if (typeof r.autoStatus === 'string') autoStatus = r.autoStatus;
        statusOpen = false;
        syncScene();
        const m = STATUS_META[val];
        toast?.(m ? `已切换为「${m.icon} ${m.label}」（2 小时后恢复自动识别）` : '已切回自动识别状态');
      }
      return;
    }
    const greetBtn = e.target.closest('[data-sq-greet]');
    if (greetBtn) {
      e.stopPropagation();
      await doSendGreet(greetBtn.dataset.to, greetBtn.dataset.sqGreet, greetBtn.dataset.nick || '');
      return;
    }
    const pickCard = e.target.closest('[data-sq-pick]');
    if (pickCard) {
      e.stopPropagation();
      const id = pickCard.dataset.sqPick;
      selPet = id;
      inboxOpen = false;
      statusOpen = false;
      prefsOpen = false;
      scene.select(id);
      const o = scene.get(id);
      if (o) {
        const p = allPeers.find(x => x.id === id);
        const b = milestoneBubbleFor(p);
        if (b) scene.say(o, b, 3000);
      }
      paintPetPop();
      paintOverlays();
      paintRoster();
      return;
    }
    const actBtn = e.target.closest('[data-sq]');
    if (!actBtn) return;
    e.stopPropagation();
    const act = actBtn.dataset.sq;
    if (act === 'closepop') { selPet = null; scene.select(''); paintPetPop(); paintRoster(); return; }
    if (act === 'closeoverlays') { inboxOpen = false; statusOpen = false; prefsOpen = false; paintPulseBar(); paintOverlays(); return; }
    if (act === 'togglestatus') {
      statusOpen = !statusOpen;
      inboxOpen = false;
      prefsOpen = false;
      paintPulseBar();
      paintOverlays();
      return;
    }
    if (act === 'toggleinbox') {
      inboxOpen = !inboxOpen;
      statusOpen = false;
      prefsOpen = false;
      if (inboxOpen) {
        await loadLiveMeta(true);
        if (unseenCount > 0) {
          const r = await invoke('mark-greets-seen', {});
          if (r && r.ok) unseenCount = 0;
        }
      }
      paintPulseBar();
      paintOverlays();
      return;
    }
    if (act === 'toggleprefs') {
      prefsOpen = !prefsOpen;
      inboxOpen = false;
      statusOpen = false;
      paintPulseBar();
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
      prefs = { shareStatus: r.shareStatus !== false, receiveGreets: r.receiveGreets !== false, manualStatus: r.manualStatus || '' };
      if (typeof r.myStatus === 'string') myStatus = r.myStatus;
      if (typeof r.autoStatus === 'string') autoStatus = r.autoStatus;
      syncScene();
      toast?.(key === 'shareStatus'
        ? (val ? '已开启对外展示你的实时状态' : '已隐藏你的实时状态')
        : (val ? '已开启接收广场轻问候' : '已关闭接收广场轻问候'));
    }
  });

  function show(opts = {}) {
    visible = true;
    if (!selfListening && ipcRenderer && typeof ipcRenderer.on === 'function') {
      selfListening = true;
      ipcRenderer.on('self-distill:changed', onSelfChanged);
    }
    syncScene();
    void refreshSelf(false);
    void loadLiveMeta(true).then(() => {
      if (!visible) return;
      if (opts && opts.openInbox) {
        inboxOpen = true;
        prefsOpen = false;
        if (unseenCount > 0) void invoke('mark-greets-seen', {}).then(() => { unseenCount = 0; paintPulseBar(); });
      }
      syncScene();
    });
    clearInterval(timer);
    timer = setInterval(roam, 2600);
  }

  function hide() {
    visible = false;
    selPet = null;
    inboxOpen = false;
    statusOpen = false;
    prefsOpen = false;
    scene.select('');
    paintPetPop();
    paintOverlays();
    clearInterval(timer);
    timer = null;
    if (selfListening && ipcRenderer && typeof ipcRenderer.removeListener === 'function') {
      ipcRenderer.removeListener('self-distill:changed', onSelfChanged);
      selfListening = false;
    }
  }

  function applyGreets(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (Array.isArray(payload.inbox)) inbox = payload.inbox;
    if (Number.isFinite(Number(payload.unseenCount))) unseenCount = Number(payload.unseenCount);
    if (visible) { paintPulseBar(); paintOverlays(); }
  }

  return {
    el: root,
    show,
    hide,
    refresh: syncScene,
    applyGreets,
    openInbox: () => show({ openInbox: true }),
  };
}

module.exports = {
  createSquare,
  people,
  livePeers,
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
