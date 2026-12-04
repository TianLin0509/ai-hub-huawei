'use strict';
// 社区 › 广场（2026-12-04 升级：顶部可折叠桌宠集市条 + 下方精选工具箱 Skill/规则/场景/套装）：
// 1) 顶部 160px 可折叠集市条：保留活人氛围、昼夜灯效、真实里程碑气泡、递咖啡互动、装技能扛箱子动画与「我的团队」快捷入口；
// 2) 下方 80% 主区：精选工具箱（Skill 与技能广场共用台账、规则按锚点无损合并、场景一键安装、套装批量装 + 本地脱敏投稿体检）；
// 3) 广场依然零私密数据外泄：WeLink、会话与项目内容绝不进入广场。
const { createScene, petSrc, esc, loadSelfPlan } = require('./community-scene');
const { hasPendingEdits } = require('./community-editing');
const { CATEGORIES } = require('../core/community-plaza/catalog');

const num = n => Number(n || 0).toLocaleString('en-US');
const KIND_META = {
  all: { label: '全部', pill: '' },
  skill: { label: 'Skill', pill: 'Skill' },
  rule: { label: '规则', pill: '规则' },
  scene: { label: '场景', pill: '场景' },
  bundle: { label: '套装', pill: '套装' },
  installed: { label: '已装', pill: '已装' },
};
const CAT_LABEL = Object.fromEntries(CATEGORIES.map(c => [c.id, c.label]));
const TARGET_LABEL = { codeagent: 'CodeAgent', claude: 'Claude', agents: 'Codex · DSH · pi' };

// 把排行榜各榜的条目按昵称合成一张公开名片（纯函数，单测用，保持向后兼容）。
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

// 顶部人数：画出来的桌宠数、其中在线数（含自己），以及榜上一共多少人。known＝收件机给了在线标记。
function headcount(list, board) {
  const boards = (board && board.boards) || {};
  const nicks = new Set();
  for (const k of Object.keys(boards)) for (const e of boards[k] || []) if (e && e.nick && !e.me) nicks.add(e.nick);
  const known = list.some(p => !p.me && typeof p.on === 'boolean');
  return { shown: list.length, online: list.filter(p => p.me || p.on === true).length, listed: nicks.size + 1, known };
}

function facts(p) {
  const f = [];
  if (p.lv) f.push(`Lv.${num(p.lv)} 啦`);
  if (p.wxp) f.push(`本周活力 ${num(p.wxp)}`);
  if (p.streak) f.push(`工作日连胜 ${num(p.streak)} 天！`);
  if (p.ach) f.push(`点亮了 ${num(p.ach)} 枚成就`);
  return f;
}

function isNightHour(date = new Date()) {
  const h = date.getHours();
  return h >= 20 || h < 6;
}

function milestoneBubbleFor(p) {
  if (!p) return '';
  if (p.streak >= 5) return `🔥 工作日连胜 ${num(p.streak)} 天`;
  if (p.ach >= 6) return `🏆 已点亮 ${num(p.ach)} 枚成就`;
  if (p.lv >= 5) return `🚀 已升级到 Lv.${num(p.lv)}`;
  if (p.wxp >= 200) return `⚡ 本周活力 ${num(p.wxp)}`;
  return '';
}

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

function createSquare({
  host,
  ipcRenderer,
  getBoard,
  getCrew,
  getCrewSnapshot = () => null,
  toast,
  goCrew,
  goAppPage = () => {},
}) {
  const invokePlaza = (name, req) => ipcRenderer.invoke('community-plaza:' + name, req || {}).catch(e => ({ ok: false, error: e.message }));
  const root = document.createElement('div');
  root.className = 'cmy-sub';
  root.dataset.sub = 'square';
  root.innerHTML = `<div class="sq-bazaar" data-slot="bazaar">
      <div class="cc-scene" data-slot="scene"><img class="bg" src="assets/community/plaza.svg" alt="">
        <div class="sq-night-veil" aria-hidden="true"></div>
        <div class="cc-hud" style="left:12px;top:8px"><span class="cc-chip" data-slot="count"></span></div>
        <div class="cc-hud sq-hud-r" style="right:12px;top:8px">
          <button type="button" class="cc-chip sq-crew-chip" data-sq="gocrew" data-slot="crewchip"></button>
          <button type="button" class="cc-btn ghost cc-room-toggle" data-sq="togglebazaar">收起集市</button>
        </div>
        <div class="sq-pet-pop" data-slot="petpop" hidden></div>
      </div>
      <div class="sq-bazaar-mini" data-slot="bazaarmini" hidden></div>
    </div>
    <div class="sq-toolbox">
      <div class="sq-bar" data-slot="bar"></div>
      <div class="sq-body" data-slot="body"></div>
    </div>
    <div class="sq-modal" data-slot="detailmodal" hidden></div>
    <div class="sq-modal" data-slot="submitmodal" hidden></div>`;
  host.append(root);

  const $ = s => root.querySelector(`[data-slot="${s}"]`);
  const sceneEl = $('scene');
  let list = [];
  let selPet = null;
  let timer = null;
  let visible = false;
  let bazaarCollapsed = (() => { try { return localStorage.getItem('community.plaza.bazaarCollapsed') === '1'; } catch { return false; } })();
  let coffeeSentToday = 0;

  // 像我（蒸馏自己 › 应用到社区）
  let selfPlan = null;
  let selfAt = 0;
  const SELF_TTL_MS = 5 * 60000;
  let selfListening = false;
  let selfSeq = 0;
  const onSelfChanged = () => { void refreshSelf(true); };

  // 精选工具箱状态
  let catalog = { loaded: false, loading: false, items: [], installed: {}, targets: [], remoteStatus: 'builtin-only', remoteCount: 0, updatedAt: 0, submitUrl: '' };
  let kindFilter = 'all';
  let catFilter = 'all';
  let query = '';
  let busyId = '';
  let lastSerendipityId = '';
  let catalogSeq = 0;
  let auditSeq = 0;
  let detailState = null; // { id, targets: Set, fileRel: string, ackScripts: boolean }
  let submitState = null; // { source, kind, dir, sceneId, title, summary, category, text, candidates, report, error, busy }

  const scene = createScene(sceneEl, { depth: [72, 96], minS: 0.54, maxS: 0.66, onPick: o => pickPet(o.id) });
  sceneEl.addEventListener('click', e => {
    if (e.target.closest('.sq-pet-pop') || e.target.closest('.cc-hud')) return;
    if (selPet) { selPet = null; scene.select(''); paintPetPop(); }
  });

  async function refreshSelf(force = false) {
    if (!force && Date.now() - selfAt < SELF_TTL_MS) return;
    selfAt = Date.now();
    const seq = ++selfSeq;
    const prev = selfPlan;
    if (force) selfPlan = null;
    const next = await loadSelfPlan(ipcRenderer);
    if (seq !== selfSeq) return;
    const changed = (next && next.tag) !== (prev && prev.tag);
    selfPlan = next;
    if (changed) refresh();
  }

  const BAZAAR_SPOTS = [
    [12, 92], [22, 84], [32, 93], [42, 85], [52, 92], [62, 84], [72, 93], [82, 85], [90, 91],
    [17, 79], [28, 80], [47, 79], [67, 80], [78, 79], [87, 80],
  ];

  const selfTag = p => (p.nick === '我' ? (selfPlan && selfPlan.tag ? selfPlan.tag : '') : (selfPlan && selfPlan.tag ? '我 · ' + selfPlan.tag : '我'));
  const petLabel = p => ({
    id: p.id,
    me: p.me,
    pet: p.pet,
    name: p.nick,
    tag: p.me ? selfTag(p) : (p.lv ? 'Lv.' + num(p.lv) : ''),
    line: p.me ? '' : (p.streak >= 5 ? `🔥连胜${p.streak}天` : ''),
    status: p.status || 'on',
  });

  function crewChipText() {
    const cs = getCrewSnapshot();
    const crews = cs && Array.isArray(cs.crews) ? cs.crews : [];
    if (!crews.length) return '🏠 <span>组建或加入我的团队</span> ›';
    const first = crews[0];
    const online = (first.members || []).filter(m => m.online).length;
    return `🏠 <b data-i18n-skip>${esc(first.name)}</b> · <span>${online}/${(first.members || []).length} 在线</span> ›`;
  }

  function paintBazaarChrome() {
    const night = isNightHour();
    const bz = $('bazaar');
    const mini = $('bazaarmini');
    bz.classList.toggle('collapsed', !!bazaarCollapsed);
    bz.classList.toggle('is-night', night);
    mini.hidden = !bazaarCollapsed;

    const hc = headcount(list, getBoard());
    const b = getBoard() || {};
    const statusWarn = b.state === 'loading' ? ' · 正在加载…' : b.state && b.state !== 'ok' ? ' · 暂未连上社区' : '';
    const countEl = $('count');
    if (night) {
      const onlineTotal = b.state === 'ok' && Number(b.online) > 0 ? Number(b.online) : hc.online;
      countEl.innerHTML = `🌙 <span>夜深了，近几小时还有</span> <b data-i18n-skip>${num(onlineTotal)}</b> <span>位同行亮过灯</span>${coffeeSentToday ? ` · ☕ <span>已递 ${coffeeSentToday} 杯</span>` : ''}${statusWarn ? `<span>${statusWarn}</span>` : ''}`;
    } else if (hc.known) {
      countEl.innerHTML = `☀️ <span>集市里</span> <b data-i18n-skip>${hc.shown}</b> <span>只桌宠</span> · <i class="cc-dot on"></i><b data-i18n-skip>${hc.online}</b> <span>只在线</span>${coffeeSentToday ? ` · ☕ <span>已递 ${coffeeSentToday} 杯</span>` : ''}${statusWarn ? `<span>${statusWarn}</span>` : ''}`;
    } else {
      countEl.innerHTML = `☀️ <span>集市里</span> <b data-i18n-skip>${hc.shown}</b> <span>只桌宠</span>${coffeeSentToday ? ` · ☕ <span>已递 ${coffeeSentToday} 杯</span>` : ''}${statusWarn ? `<span>${statusWarn}</span>` : ''}`;
    }
    countEl.title = `榜上共 ${hc.listed} 人，集市最多画 15 只，在线优先`;
    $('crewchip').innerHTML = crewChipText();

    if (bazaarCollapsed) {
      const onlineTotal = b.state === 'ok' && Number(b.online) > 0 ? Number(b.online) : hc.online;
      mini.innerHTML = `<b>${night ? '🌙' : '☀️'} <span>桌宠集市</span></b>
        <div class="avs">${list.slice(0, 8).map(p => `<img class="${p.status === 'off' ? 'off' : ''}" src="${esc(petSrc(p.pet).src)}" title="${esc(p.nick)}" alt="">`).join('')}</div>
        <span class="cc-note">${night ? `近几小时 ${num(onlineTotal)} 位同行亮过灯` : `${hc.online} 只在线`}</span>
        <span class="sp"></span>
        <button type="button" class="cc-btn ghost cc-xs" data-sq="gocrew">${crewChipText()}</button>
        <button type="button" class="cc-btn ghost cc-room-toggle" data-sq="togglebazaar">展开集市</button>`;
    }
  }

  function paintPetPop() {
    const pop = $('petpop');
    const p = selPet ? list.find(x => x.id === selPet) : null;
    pop.hidden = !p;
    if (!p) { pop.innerHTML = ''; return; }
    const f = facts(p);
    pop.innerHTML = `<div class="sq-pet-pop-row">
      <img src="${esc(petSrc(p.pet, 'happy').src)}" alt="">
      <div class="grow">
        <div class="sq-pet-pop-nm"><b data-i18n-skip>${esc(p.nick)}</b>${p.me ? ' <span class="cc-pill done">我</span>' : (p.lv ? ` <span class="cc-pill in">Lv.${num(p.lv)}</span>` : '')}</div>
        <div class="cc-note" data-i18n-skip>${f.length ? esc(f.join(' · ')) : (p.me ? '在线状态与团队签名已迁至「我的团队」左栏' : '公开名片 · 广场不暴露工作与私密信息')}</div>
      </div>
      <div class="sq-pet-pop-acts">
        ${p.me
          ? '<button type="button" class="cc-btn cc-xs" data-sq="gocrew">去团队改签名</button>'
          : '<button type="button" class="cc-btn pri cc-xs" data-sq="coffee">☕ 递杯咖啡</button><button type="button" class="cc-btn cc-xs" data-sq="gocrew">🏠 去团队聊聊</button>'}
        <button type="button" class="cc-btn ghost cc-xs" data-sq="closepop" aria-label="关闭">×</button>
      </div>
    </div>`;
  }

  function pickPet(id) {
    selPet = id;
    scene.select(id);
    paintPetPop();
  }

  function refresh() {
    list = people(getBoard(), getCrew());
    const prev = new Set(scene.pets.keys());
    scene.sync(list.map((p, i) => {
      const o = scene.get(p.id);
      const [dx, dy] = BAZAAR_SPOTS[i % BAZAAR_SPOTS.length];
      return { ...petLabel(p), x: o ? o.x : dx, y: o ? o.y : dy };
    }));
    for (const p of list) {
      const o = scene.get(p.id);
      if (o) {
        if (!prev.has(p.id)) o.el.style.transition = '';
        o.el.classList.toggle('bub-left', o.x > 55);
      }
    }
    paintBazaarChrome();
    if (selPet && !list.find(p => p.id === selPet)) { selPet = null; paintPetPop(); }
  }

  function selfTick() {
    const me = scene.get('me');
    if (!me || me.busy || selPet === 'me' || !selfPlan || !selfPlan.bubbles.length || Math.random() >= selfPlan.chance) return false;
    const others = [...scene.pets.values()].filter(o => o !== me && !o.busy && o.data && o.data.status !== 'off');
    if (!others.length) return false;
    const b = others[Math.floor(Math.random() * others.length)];
    const text = selfPlan.bubbles[Math.floor(Math.random() * selfPlan.bubbles.length)];
    return scene.visit(me, b, { glyph: selfPlan.prop, deliver: false, lines: [text, '👍 一起加油～'], gap: 2600 });
  }

  function tick() {
    if (bazaarCollapsed) return;
    if (selfPlan && selfTick()) return;
    // 只飘真实里程碑气泡（连胜/成就/等级），绝不编造尴尬的假聊天台词。
    const candidates = list.filter(p => !p.me && p.status !== 'off' && milestoneBubbleFor(p));
    if (!candidates.length) return;
    const picked = candidates[Math.floor(Math.random() * candidates.length)];
    const o = scene.get(picked.id);
    if (!o || o.busy) return;
    scene.say(o, milestoneBubbleFor(picked), 3400);
  }

  function celebrateInstall(item, customLine = '') {
    if (bazaarCollapsed) return;
    const me = scene.get('me');
    if (!me || me.busy) return;
    const glyph = item && (item.kind === 'rule' || item.kind === 'scene') ? '📜' : '📦';
    const home = [me.x, me.y];
    const targetX = Math.min(84, Math.max(18, home[0] < 50 ? home[0] + 22 : home[0] - 22));
    me.busy = true;
    scene.carry(me, glyph);
    scene.walkTo(me, targetX, Math.max(76, home[1] - 4), () => {
      scene.setPose(me, 'happy');
      scene.sparks(me.x, me.y);
      scene.say(me, customLine || `收好啦！「${item.title}」已装好～`, 3600);
      setTimeout(() => {
        scene.carry(me, '');
        scene.walkTo(me, home[0], home[1], () => {
          me.el.classList.remove('flip');
          me.busy = false;
          scene.setPose(me, 'idle');
        });
      }, 1500);
    });
  }

  // ---------- 精选工具箱：加载、绘制与交互 ----------
  async function loadCatalog(refreshRemote = false) {
    const seq = ++catalogSeq;
    catalog.loading = true;
    paintToolbox();
    const r = await invokePlaza('catalog', { refresh: refreshRemote === true });
    if (seq !== catalogSeq) return;
    catalog.loading = false;
    if (r && r.ok !== false && Array.isArray(r.items)) {
      catalog = {
        loaded: true,
        loading: false,
        items: r.items,
        installed: r.installed || {},
        targets: Array.isArray(r.targets) ? r.targets : [],
        remoteStatus: r.remoteStatus || 'builtin-only',
        remoteCount: Number(r.remoteCount) || 0,
        updatedAt: Number(r.updatedAt) || 0,
        submitUrl: r.submitUrl || '',
      };
    }
    paintToolbox();
    if (detailState) paintDetailModal();
  }

  function paintBar() {
    const bar = $('bar');
    const items = catalog.items || [];
    const inst = catalog.installed || {};
    const countOf = k => (k === 'all' ? items.length : k === 'installed' ? items.filter(i => inst[i.id]?.installed).length : items.filter(i => i.kind === k).length);
    const kindBtns = ['all', 'skill', 'rule', 'scene', 'bundle', 'installed'].map(k => (
      `<button type="button" class="sq-tab${kindFilter === k ? ' on' : ''}" data-sq-kind="${k}">${KIND_META[k].label}<span class="sq-cnt">${countOf(k)}</span></button>`
    )).join('');
    const catBtns = CATEGORIES.map(c => (
      `<button type="button" class="sq-pill${catFilter === c.id ? ' on' : ''}" data-sq-cat="${c.id}">${esc(c.label)}</button>`
    )).join('');
    const focusSearch = document.activeElement && document.activeElement.dataset && document.activeElement.dataset.sqSearch !== undefined;
    if (focusSearch) {
      bar.querySelectorAll('[data-sq-kind]').forEach(b => {
        b.classList.toggle('on', b.dataset.sqKind === kindFilter);
        const cnt = b.querySelector('.sq-cnt');
        if (cnt) cnt.textContent = String(countOf(b.dataset.sqKind));
      });
      bar.querySelectorAll('[data-sq-cat]').forEach(b => b.classList.toggle('on', b.dataset.sqCat === catFilter));
      return;
    }
    bar.innerHTML = `<div class="sq-bar-top">
        <div class="sq-tabs" role="tablist">${kindBtns}</div>
        <div class="sq-bar-ops">
          <input type="search" class="cc-in sq-search" data-sq-search value="${esc(query)}" placeholder="搜 Skill、规则、场景…">
          <button type="button" class="cc-btn" data-sq="serendipity" title="让桌宠随机挑一个还没装过的精选工具">🎲 逛逛</button>
          <button type="button" class="cc-btn pri" data-sq="opensubmit">＋ 投稿我的配置</button>
        </div>
      </div>
      <div class="sq-cats">${catBtns}</div>`;
  }

  function safetyBadge(item) {
    if (item.safety === 'audited-script') return '<span class="cc-pill wait" title="含脚本文件，已审计；安装前请先查看源码并勾选确认">含脚本·已审计</span>';
    return '<span class="cc-pill auto">纯文档</span>';
  }

  function installedBadge(item, st) {
    if (!st) return '';
    if (st.installed) return '<span class="cc-pill in">✓ 已装</span>';
    if (st.partial) return `<span class="cc-pill wait">已装 ${st.doneCount}/${st.totalCount}</span>`;
    return '';
  }

  function cardHtml(item) {
    const st = catalog.installed[item.id] || null;
    const isInstalled = !!(st && st.installed);
    const isBusy = busyId === item.id;
    const needReviewFirst = item.kind === 'skill' && item.safety === 'audited-script';
    const actBtn = isInstalled
      ? `<button type="button" class="cc-btn ghost cc-xs" data-sq="remove" data-id="${esc(item.id)}"${busyId ? ' disabled' : ''}>${isBusy ? '移除中…' : '移除'}</button>`
      : (needReviewFirst
        ? `<button type="button" class="cc-btn pri cc-xs" data-sq="preview" data-id="${esc(item.id)}"${busyId ? ' disabled' : ''}>查看源码并安装</button>`
        : `<button type="button" class="cc-btn pri cc-xs" data-sq="quickinstall" data-id="${esc(item.id)}"${busyId ? ' disabled' : ''}>${isBusy ? '安装中…' : (item.kind === 'bundle' ? '一键装全套' : item.kind === 'rule' ? '一键导入' : '一键装上')}</button>`);

    return `<article class="sq-card${isInstalled ? ' is-installed' : ''}" data-item-id="${esc(item.id)}">
      <div class="sq-card-head">
        <div class="sq-av"><img src="${esc(petSrc(item.authorPet, 'happy').src)}" alt=""></div>
        <div class="grow">
          <div class="sq-card-title"><b data-i18n-skip>${esc(item.title)}</b></div>
          <div class="sq-card-tags">
            <span class="cc-pill done">${esc(KIND_META[item.kind]?.pill || item.kind)}</span>
            ${item.kind === 'skill' ? safetyBadge(item) : ''}
            ${installedBadge(item, st)}
          </div>
        </div>
      </div>
      <p class="sq-card-sum" data-i18n-skip>${esc(item.summary)}</p>
      ${item.authorQuote ? `<div class="sq-card-quote"><span data-i18n-skip>${esc(item.authorNick || '同事')}：「${esc(item.authorQuote)}」</span></div>` : ''}
      <div class="sq-card-foot">
        <span class="cc-note">${esc(CAT_LABEL[item.category] || '精选')}</span>
        <span class="sp"></span>
        <button type="button" class="cc-btn ghost cc-xs" data-sq="preview" data-id="${esc(item.id)}">看全文</button>
        ${actBtn}
      </div>
    </article>`;
  }

  function paintToolbox() {
    paintBar();
    const body = $('body');
    if (!catalog.loaded && catalog.loading) {
      body.innerHTML = '<div class="sq-empty"><p class="cc-note">正在加载精选工具箱…</p></div>';
      return;
    }
    const filtered = filterCatalogItems(catalog.items, {
      kind: kindFilter,
      category: catFilter,
      query,
      installed: catalog.installed,
    });
    const gridHtml = filtered.length
      ? `<div class="sq-grid">${filtered.map(cardHtml).join('')}</div>`
      : `<div class="sq-empty"><p class="cc-note">${query ? `没有找到和「${esc(query)}」匹配的精选条目` : (kindFilter === 'installed' ? '还没有从广场安装过工具，点「全部」挑一个试试，或点右上角「🎲 逛逛」' : '当前筛选下暂无条目')}</p></div>`;

    const srcNote = catalog.remoteStatus === 'offline'
      ? '纯离线模式：当前使用随包内置精选（零网络请求）'
      : catalog.remoteStatus === 'remote' || catalog.remoteStatus === 'cached'
        ? `已同步内源精选目录（含 ${catalog.remoteCount} 条远端更新 + 随包内置兜底）`
        : '随包精选已就绪（接入内源 Pages 清单后自动拉新；更多公司内部技能也可在「技能广场」的员工助手与 AgentCenter 查找）';

    body.innerHTML = `${gridHtml}
      <div class="sq-foot">
        <span class="cc-note">${esc(srcNote)}</span>
        <span class="sp"></span>
        <button type="button" class="cc-btn ghost cc-xs" data-sq="goskillplaza">去技能广场管理</button>
        <button type="button" class="cc-btn ghost cc-xs" data-sq="gorules">去规则与场景页</button>
      </div>`;
  }

  function openDetail(id) {
    const item = catalog.items.find(i => i.id === id);
    if (!item) return;
    const present = (catalog.targets || []).filter(t => t.present).map(t => t.id);
    const defaultTargets = present.length ? present : ((catalog.targets || [])[0] ? [catalog.targets[0].id] : ['codeagent']);
    detailState = {
      id,
      targets: new Set(defaultTargets),
      fileRel: item.kind === 'skill' && Array.isArray(item.files) && item.files[0] ? item.files[0].rel : '',
      ackScripts: false,
    };
    paintDetailModal();
  }

  function paintDetailModal() {
    const el = $('detailmodal');
    const item = detailState ? catalog.items.find(i => i.id === detailState.id) : null;
    el.hidden = !item;
    if (!item) { el.innerHTML = ''; return; }
    const st = catalog.installed[item.id] || null;
    const isInstalled = !!(st && st.installed);
    const isBusy = busyId === item.id;
    const byId = new Map(catalog.items.map(i => [i.id, i]));

    let contentHtml = '';
    if (item.kind === 'skill') {
      const files = Array.isArray(item.files) ? item.files : [];
      const curFile = files.find(f => f.rel === detailState.fileRel) || files[0] || { rel: 'SKILL.md', content: '' };
      const fileTabs = files.length > 1
        ? `<div class="sq-file-tabs">${files.map(f => `<button type="button" class="cc-btn ghost cc-xs${f.rel === curFile.rel ? ' on' : ''}" data-sq-file="${esc(f.rel)}" data-i18n-skip>${esc(f.rel)}</button>`).join('')}</div>`
        : '';
      const targetChips = (catalog.targets || []).map(t => (
        `<label class="sq-chk"><input type="checkbox" data-sq-target="${esc(t.id)}"${detailState.targets.has(t.id) ? ' checked' : ''}><span>${esc(t.label)}${t.present ? '' : '（将新建目录）'}</span></label>`
      )).join('');
      const scriptAck = item.safety === 'audited-script'
        ? `<label class="sq-ack-warn"><input type="checkbox" data-sq-ackscript${detailState.ackScripts ? ' checked' : ''}><span>我已阅读上述脚本源码，确认在本地安装</span></label>`
        : '';
      contentHtml = `<div class="sq-detail-sec"><b>安装目标</b><div class="sq-targets">${targetChips}</div><div class="cc-note">将安装到 <code>hub-plaza-${esc(item.slug)}</code>，与左栏「技能广场」共用安装台账，可随时一键卸载。</div></div>
        ${scriptAck}
        <div class="sq-detail-sec"><b>全文预览（${esc(curFile.rel)}）</b>${fileTabs}<pre class="sq-code" data-i18n-skip>${esc(curFile.content)}</pre></div>`;
    } else if (item.kind === 'rule') {
      contentHtml = `<div class="sq-detail-sec"><div class="cc-note">导入时会以独立标记块追加到「规则 › 我的规则」，绝不覆盖你已有内容，随时可一键无损移除。</div><b>规则正文预览</b><pre class="sq-code" data-i18n-skip>${esc(item.markdown || '')}</pre></div>`;
    } else if (item.kind === 'scene') {
      contentHtml = `<div class="sq-detail-sec"><div class="cc-note">安装后会写入本机场景目录（<code>plaza-${esc(item.slug)}.md</code>），新建会话时可在「场景」下拉直接选用。</div><b>场景提示词预览</b><pre class="sq-code" data-i18n-skip>${esc(item.markdown || '')}</pre></div>`;
    } else if (item.kind === 'bundle') {
      const members = (item.items || []).map(id => byId.get(id)).filter(Boolean);
      contentHtml = `<div class="sq-detail-sec"><b>本套装包含以下 ${members.length} 项精选</b>
        <div class="sq-bundle-list">${members.map(m => {
          const mst = catalog.installed[m.id];
          return `<div class="sq-bundle-row"><span class="cc-pill done">${esc(KIND_META[m.kind]?.pill || m.kind)}</span><b data-i18n-skip>${esc(m.title)}</b><span class="cc-note grow" data-i18n-skip>${esc(m.summary)}</span>${mst?.installed ? '<span class="cc-pill in">✓ 已装</span>' : '<span class="cc-pill done">未装</span>'}</div>`;
        }).join('')}</div></div>`;
    }

    const needAck = item.kind === 'skill' && item.safety === 'audited-script' && !detailState.ackScripts;
    const noTarget = item.kind === 'skill' && detailState.targets.size === 0;
    const installedWhere = st && Array.isArray(st.targets) && st.targets.length
      ? `已装到：${st.targets.map(t => TARGET_LABEL[t] || t).join('、')}`
      : (isInstalled ? '当前已安装在本机' : '');

    el.innerHTML = `<div class="sq-modal-box">
      <div class="sq-modal-head">
        <div class="sq-av"><img src="${esc(petSrc(item.authorPet, 'happy').src)}" alt=""></div>
        <div class="grow">
          <h3 data-i18n-skip>${esc(item.title)}</h3>
          <div class="sq-card-tags">
            <span class="cc-pill done">${esc(KIND_META[item.kind]?.pill || item.kind)}</span>
            ${item.kind === 'skill' ? safetyBadge(item) : ''}
            <span class="cc-note">v${esc(item.version || '1.0')} · ${esc(CAT_LABEL[item.category] || '精选')}</span>
            ${installedWhere ? `<span class="cc-pill in">${esc(installedWhere)}</span>` : ''}
          </div>
        </div>
        <button type="button" class="cc-btn ghost" data-sq="closedetail" aria-label="关闭">×</button>
      </div>
      <div class="sq-modal-body">
        <p class="sq-detail-sum" data-i18n-skip>${esc(item.summary)}</p>
        ${item.authorQuote ? `<div class="sq-card-quote"><span data-i18n-skip>${esc(item.authorNick || '同事')}：「${esc(item.authorQuote)}」</span></div>` : ''}
        ${contentHtml}
      </div>
      <div class="sq-modal-foot">
        ${isInstalled && item.kind === 'skill' ? '<button type="button" class="cc-btn ghost" data-sq="goskillplaza">去技能广场查看</button>' : ''}
        ${isInstalled && (item.kind === 'rule' || item.kind === 'scene') ? '<button type="button" class="cc-btn ghost" data-sq="gorules">去规则页查看</button>' : ''}
        <span class="sp"></span>
        <button type="button" class="cc-btn" data-sq="closedetail">关闭</button>
        ${isInstalled
          ? `<button type="button" class="cc-btn" data-sq="remove" data-id="${esc(item.id)}"${busyId ? ' disabled' : ''}>${isBusy ? '移除中…' : '卸载移除'}</button>`
          : `<button type="button" class="cc-btn pri" data-sq="confirm-install" data-id="${esc(item.id)}"${busyId || needAck || noTarget ? ' disabled' : ''}>${isBusy ? '安装中…' : (item.kind === 'bundle' ? '一键装全套' : item.kind === 'rule' ? '一键导入' : '确认安装')}</button>`}
      </div>
    </div>`;
  }

  async function doInstall(id, { targets = null, acknowledgeScripts = false } = {}) {
    const item = catalog.items.find(i => i.id === id);
    if (!item || busyId) return;
    busyId = id;
    paintToolbox();
    if (detailState) paintDetailModal();
    const r = await invokePlaza('install', { id, targets, acknowledgeScripts });
    busyId = '';
    if (!r || r.ok === false) {
      toast((r && r.error) || '安装失败');
      paintToolbox();
      if (detailState) paintDetailModal();
      return;
    }
    if (r.installed) {
      ++catalogSeq;
      catalog.loading = false;
      catalog.installed = r.installed;
    }
    const failed = r.result && Array.isArray(r.result.failed) ? r.result.failed : [];
    const msg = item.kind === 'bundle' && failed.length > 0
      ? `套装「${item.title}」部分未完成：${failed.map(f => f.error || f.id).join('；')}`
      : item.kind === 'skill'
        ? `已安装「${item.title}」（新开会话生效；可在技能广场统一管理）`
        : item.kind === 'rule'
          ? `已将「${item.title}」导入到「规则 › 我的规则」`
          : item.kind === 'scene'
            ? `已安装场景「${item.title}」，新开会话即可在场景下拉选用`
            : `已安装套装「${item.title}」`;
    toast(msg);
    if (!failed.length) celebrateInstall(item);
    paintToolbox();
    if (detailState) paintDetailModal();
  }

  async function doRemove(id) {
    const item = catalog.items.find(i => i.id === id);
    if (!item || busyId) return;
    busyId = id;
    paintToolbox();
    if (detailState) paintDetailModal();
    const r = await invokePlaza('remove', { id });
    busyId = '';
    if (!r || r.ok === false) {
      toast((r && r.error) || '移除失败');
      paintToolbox();
      if (detailState) paintDetailModal();
      return;
    }
    if (r.installed) {
      ++catalogSeq;
      catalog.loading = false;
      catalog.installed = r.installed;
    }
    const failed = r.result && Array.isArray(r.result.failed) ? r.result.failed : [];
    toast(item.kind === 'bundle' && failed.length > 0
      ? `套装「${item.title}」部分未移除：${failed.map(f => f.error || f.id).join('；')}`
      : `已移除「${item.title}」`);
    paintToolbox();
    if (detailState) paintDetailModal();
  }

  // ---------- 本地脱敏体检与投稿弹窗 ----------
  function buildSubmitPickerHtml(st) {
    const cand = st.candidates || { mineRule: { available: false }, scenes: [], skills: [] };
    if (st.source === 'dir') {
      const opts = (cand.skills || []).map(s => `<option value="${esc(s.dir)}"${s.dir === st.dir ? ' selected' : ''} data-i18n-skip>${esc(s.name)} (${esc(s.dir)})</option>`).join('');
      const customOpt = st.dir && !(cand.skills || []).some(s => s.dir === st.dir) ? `<option value="${esc(st.dir)}" selected data-i18n-skip>${esc(st.dir)}</option>` : '';
      return `<div class="sq-sub-row"><span>选择 Skill</span><select class="cc-in grow" data-sq-sub="dir"><option value="">请选择本机 Skill 目录…</option>${customOpt}${opts}</select><button type="button" class="cc-btn cc-xs" data-sq="picksubmitdir">选文件夹</button></div>`;
    }
    if (st.source === 'mine-rule') {
      return `<div class="cc-note">${cand.mineRule && cand.mineRule.available ? `将读取当前「规则 › 我的规则」（约 ${cand.mineRule.chars} 字）并在本地脱敏体检。` : '当前「我的规则」暂无内容，可切到「手动粘贴内容」。'}</div>`;
    }
    if (st.source === 'scene') {
      const opts = (cand.scenes || []).map(s => `<option value="${esc(s.id)}"${s.id === st.sceneId ? ' selected' : ''} data-i18n-skip>${esc(s.label)} (${esc(s.id)})</option>`).join('');
      return `<div class="sq-sub-row"><span>选择场景</span><select class="cc-in grow" data-sq-sub="sceneId">${opts || '<option value="">本机暂无自定义场景</option>'}</select></div>`;
    }
    return `<div class="sq-sub-row"><span>条目类型</span><select class="cc-in" data-sq-sub="kind"><option value="skill"${st.kind === 'skill' ? ' selected' : ''}>Skill 技能</option><option value="rule"${st.kind === 'rule' ? ' selected' : ''}>规则片段</option><option value="scene"${st.kind === 'scene' ? ' selected' : ''}>会话场景</option></select></div>
        <textarea class="cc-in" data-sq-sub="text" style="min-height:96px" placeholder="粘贴 SKILL.md、规则或场景 Markdown 正文…">${esc(st.text)}</textarea>`;
  }

  function invalidateSubmitReportInPlace() {
    if (!submitState) return;
    ++auditSeq;
    submitState.report = null;
    submitState.error = '';
    submitState.busy = false;
    const modal = $('submitmodal');
    if (!modal || modal.hidden) return;
    const repEl = $('auditreport');
    if (repEl) repEl.innerHTML = '';
    modal.querySelectorAll('[data-sq="copysubmit"], [data-sq="opensubmiturl"]').forEach(btn => { btn.disabled = true; });
    const runBtn = modal.querySelector('[data-sq="runaudit"]');
    if (runBtn) {
      runBtn.disabled = false;
      runBtn.textContent = '🔍 本地脱敏体检';
    }
  }

  async function openSubmitModal() {
    ++auditSeq;
    const sess = {
      source: 'dir',
      kind: 'skill',
      dir: '',
      sceneId: '',
      title: '',
      summary: '',
      category: 'review',
      text: '',
      candidates: null,
      report: null,
      error: '',
      busy: false,
    };
    submitState = sess;
    paintSubmitModal();
    const r = await invokePlaza('candidates');
    if (submitState !== sess || !r || r.ok === false) return;
    sess.candidates = r;
    if (r.skills && r.skills[0] && !sess.dir) sess.dir = r.skills[0].dir;
    if (r.scenes && r.scenes[0] && !sess.sceneId) sess.sceneId = r.scenes[0].id;
    const modal = $('submitmodal');
    const active = document.activeElement;
    if (modal && !modal.hidden && active && modal.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) {
      const picker = $('subpicker');
      if (picker && !picker.contains(active)) picker.innerHTML = buildSubmitPickerHtml(sess);
      return;
    }
    paintSubmitModal();
  }

  function paintSubmitModal() {
    const el = $('submitmodal');
    el.hidden = !submitState;
    if (!submitState) { el.innerHTML = ''; return; }
    const st = submitState;
    const srcBtns = [
      ['dir', '本机 Skill 文件夹'],
      ['mine-rule', '当前「我的规则」'],
      ['scene', '本机「会话场景」'],
      ['text', '手动粘贴内容'],
    ].map(([k, label]) => `<button type="button" class="cc-btn${st.source === k ? ' pri' : ' ghost'} cc-xs" data-sq-subsrc="${k}">${label}</button>`).join('');

    const pickerHtml = buildSubmitPickerHtml(st);

    let reportHtml = '';
    if (st.error) reportHtml = `<div class="cc-err">${esc(st.error)}</div>`;
    else if (st.report) {
      const rep = st.report;
      const bHtml = rep.blockers.length
        ? `<div class="sq-audit-box bad"><b>🛑 发现 ${rep.blockers.length} 项阻断（必须清除后才可投稿）：</b><ul>${rep.blockers.map(x => `<li data-i18n-skip>${esc(x.message)}</li>`).join('')}</ul></div>`
        : '<div class="sq-audit-box ok"><b>✓ 本地脱敏体检通过（0 密钥/凭据阻断）</b></div>';
      const wHtml = rep.warnings.length
        ? `<div class="sq-audit-box warn"><b>⚠ 提醒与自动脱敏（${rep.warnings.length} 项）：</b><ul>${rep.warnings.map(x => `<li data-i18n-skip>${esc(x.message)}</li>`).join('')}</ul></div>`
        : '';
      reportHtml = `${bHtml}${wHtml}<div class="sq-detail-sec"><b>脱敏后的投稿草稿预览</b><pre class="sq-code" data-i18n-skip>${esc(rep.submissionMarkdown)}</pre></div>`;
    }

    const canCopy = !!(st.report && st.report.ok);
    el.innerHTML = `<div class="sq-modal-box">
      <div class="sq-modal-head">
        <div class="grow"><h3>投稿我的 Skill / 规则 / 场景</h3><div class="cc-note">先在本地完成密钥、工号、本机路径与内网 IP 脱敏体检，再经内源审核上架全员可见。</div></div>
        <button type="button" class="cc-btn ghost" data-sq="closesubmit" aria-label="关闭">×</button>
      </div>
      <div class="sq-modal-body">
        <div class="sq-sub-srcs">${srcBtns}</div>
        <div data-slot="subpicker">${pickerHtml}</div>
        <div class="sq-sub-row">
          <input class="cc-in grow" data-sq-sub="title" maxlength="48" placeholder="标题（如：无线日志一键定位）" value="${esc(st.title)}">
          <select class="cc-in" data-sq-sub="category">${CATEGORIES.filter(c => c.id !== 'all').map(c => `<option value="${c.id}"${st.category === c.id ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}</select>
        </div>
        <div class="sq-sub-row">
          <input class="cc-in grow" data-sq-sub="summary" maxlength="120" placeholder="一句话说明适用场景与解决什么痛点" value="${esc(st.summary)}">
          <button type="button" class="cc-btn pri" data-sq="runaudit"${st.busy ? ' disabled' : ''}>${st.busy ? '体检中…' : '🔍 本地脱敏体检'}</button>
        </div>
        <div data-slot="auditreport">${reportHtml}</div>
      </div>
      <div class="sq-modal-foot">
        <span class="cc-note">绝不自动上传：只有你复制并提交到内源仓库审核合入后才会上架。</span>
        <span class="sp"></span>
        <button type="button" class="cc-btn" data-sq="closesubmit">关闭</button>
        <button type="button" class="cc-btn" data-sq="copysubmit"${canCopy ? '' : ' disabled'}>复制脱敏投稿稿</button>
        ${catalog.submitUrl ? `<button type="button" class="cc-btn pri" data-sq="opensubmiturl"${canCopy ? '' : ' disabled'}>打开内源投稿页</button>` : ''}
      </div>
    </div>`;
  }

  // ---------- 统一事件代理 ----------
  root.addEventListener('click', async e => {
    if (e.target === $('detailmodal') && detailState) { detailState = null; paintDetailModal(); return; }
    if (e.target === $('submitmodal') && submitState) { ++auditSeq; submitState = null; paintSubmitModal(); return; }
    const kBtn = e.target.closest('[data-sq-kind]');
    if (kBtn) { kindFilter = kBtn.dataset.sqKind; paintToolbox(); return; }
    const cBtn = e.target.closest('[data-sq-cat]');
    if (cBtn) { catFilter = cBtn.dataset.sqCat; paintToolbox(); return; }
    const fBtn = e.target.closest('[data-sq-file]');
    if (fBtn && detailState) { detailState.fileRel = fBtn.dataset.sqFile; paintDetailModal(); return; }
    const sBtn = e.target.closest('[data-sq-subsrc]');
    if (sBtn && submitState) { ++auditSeq; submitState.source = sBtn.dataset.sqSubsrc; submitState.report = null; submitState.error = ''; submitState.busy = false; paintSubmitModal(); return; }

    const b = e.target.closest('[data-sq]');
    if (!b || b.tagName === 'INPUT' || b.tagName === 'SELECT') return;
    const act = b.dataset.sq;
    if (act === 'togglebazaar') {
      bazaarCollapsed = !bazaarCollapsed;
      try { localStorage.setItem('community.plaza.bazaarCollapsed', bazaarCollapsed ? '1' : '0'); } catch {}
      paintBazaarChrome();
      return;
    }
    if (act === 'gocrew') { detailState = null; paintDetailModal(); goCrew?.(); return; }
    if (act === 'goskillplaza') { detailState = null; paintDetailModal(); goAppPage?.('skill-plaza'); return; }
    if (act === 'gorules') { detailState = null; paintDetailModal(); goAppPage?.('rules'); return; }
    if (act === 'closepop') { selPet = null; scene.select(''); paintPetPop(); return; }
    if (act === 'coffee') {
      const me = scene.get('me');
      const o = scene.get(selPet);
      if (!o || !me) return;
      const p = list.find(x => x.id === selPet) || {};
      if (!scene.visit(me, o, { glyph: '☕', deliver: true, lines: [`${p.nick || '同事'}辛苦啦，递一杯咖啡 ☕`, '收到！一起加油～'] })) {
        toast('桌宠正忙着呢，稍等两秒');
        return;
      }
      coffeeSentToday += 1;
      selPet = null;
      scene.select('');
      paintPetPop();
      paintBazaarChrome();
      toast(`已给「${p.nick || '同事'}」递出一杯咖啡 ☕`); // 提示盘点 T91：去掉开发者口吻
      return;
    }
    if (act === 'serendipity') {
      const picked = pickSerendipityItem(catalog.items, catalog.installed, lastSerendipityId);
      if (!picked) { toast('精选目录正在加载中'); return; }
      lastSerendipityId = picked.id;
      const me = scene.get('me');
      if (me && !bazaarCollapsed) scene.say(me, `带你逛逛「${picked.title}」～`, 3200);
      openDetail(picked.id);
      return;
    }
    if (act === 'preview') { openDetail(b.dataset.id); return; }
    if (act === 'closedetail') { detailState = null; paintDetailModal(); return; }
    if (act === 'quickinstall') { await doInstall(b.dataset.id); return; }
    if (act === 'confirm-install' && detailState) {
      await doInstall(b.dataset.id, { targets: [...detailState.targets], acknowledgeScripts: detailState.ackScripts });
      return;
    }
    if (act === 'remove') { await doRemove(b.dataset.id); return; }
    if (act === 'opensubmit') { await openSubmitModal(); return; }
    if (act === 'closesubmit') { ++auditSeq; submitState = null; paintSubmitModal(); return; }
    if (act === 'picksubmitdir' && submitState) {
      const sess = submitState;
      const r = await invokePlaza('pick-dir');
      if (submitState !== sess) return;
      if (r && r.ok && r.path) { ++auditSeq; sess.dir = r.path; sess.report = null; sess.error = ''; sess.busy = false; paintSubmitModal(); }
      return;
    }
    if (act === 'runaudit' && submitState) {
      const sess = submitState;
      const seq = ++auditSeq;
      sess.busy = true;
      sess.error = '';
      paintSubmitModal();
      const r = await invokePlaza('audit-submission', {
        source: sess.source,
        kind: sess.kind,
        dir: sess.dir,
        sceneId: sess.sceneId,
        title: sess.title,
        summary: sess.summary,
        category: sess.category,
        text: sess.text,
      });
      if (submitState !== sess || seq !== auditSeq) return;
      sess.busy = false;
      if (!r || r.ok === false) { sess.error = (r && r.error) || '脱敏体检失败'; sess.report = null; }
      else sess.report = r.report;
      paintSubmitModal();
      return;
    }
    if (act === 'copysubmit' && submitState && submitState.report && submitState.report.ok) {
      try { require('electron').clipboard.writeText(submitState.report.submissionMarkdown); toast('已复制脱敏后的投稿草稿'); }
      catch { toast('复制失败，请手动选中预览正文复制'); }
      return;
    }
    if (act === 'opensubmiturl' && submitState && submitState.report && submitState.report.ok) {
      try { require('electron').clipboard.writeText(submitState.report.submissionMarkdown); } catch {}
      const r = await invokePlaza('open-submit');
      if (r && r.ok) toast('已复制投稿草稿并打开内源投稿页，直接粘贴提交即可');
      else toast((r && r.error) || '没能打开内源投稿页');
    }
  });

  root.addEventListener('input', e => {
    const t = e.target;
    if (!t || !t.dataset) return;
    if ('sqSearch' in t.dataset) { query = t.value; paintToolbox(); return; }
    if (t.dataset.sqSub && submitState) {
      submitState[t.dataset.sqSub] = t.value;
      invalidateSubmitReportInPlace();
    }
  });

  root.addEventListener('change', e => {
    const t = e.target;
    if (!t || !t.dataset) return;
    if (t.dataset.sqTarget && detailState) {
      if (t.checked) detailState.targets.add(t.dataset.sqTarget);
      else detailState.targets.delete(t.dataset.sqTarget);
      paintDetailModal();
      return;
    }
    if ('sqAckscript' in t.dataset && detailState) {
      detailState.ackScripts = !!t.checked;
      paintDetailModal();
      return;
    }
    if (t.dataset.sqSub && submitState) {
      submitState[t.dataset.sqSub] = t.value;
      if (t.dataset.sqSub === 'dir' || t.dataset.sqSub === 'sceneId' || t.dataset.sqSub === 'kind') {
        ++auditSeq;
        submitState.report = null;
        submitState.error = '';
        submitState.busy = false;
        paintSubmitModal();
      } else {
        invalidateSubmitReportInPlace();
      }
    }
  });

  const onSkillPlazaChanged = () => { if (visible) void loadCatalog(false); };
  let skillListening = false;
  let keyListening = false;
  const onKeyDown = e => {
    if (!visible || e.key !== 'Escape') return;
    if (submitState) { ++auditSeq; submitState = null; paintSubmitModal(); e.preventDefault(); return; }
    if (detailState) { detailState = null; paintDetailModal(); e.preventDefault(); return; }
    if (selPet) { selPet = null; scene.select(''); paintPetPop(); e.preventDefault(); }
  };

  return {
    el: root,
    show() {
      visible = true;
      refresh();
      void refreshSelf(true);
      void loadCatalog(false);
      if (!selfListening) { selfListening = true; ipcRenderer?.on?.('self-distill:changed', onSelfChanged); }
      if (!skillListening) { skillListening = true; ipcRenderer?.on?.('skill-plaza:changed', onSkillPlazaChanged); }
      if (!keyListening && document?.addEventListener) { keyListening = true; document.addEventListener('keydown', onKeyDown); }
      if (!timer) timer = setInterval(() => { void refreshSelf(); tick(); }, 4500);
    },
    hide() {
      visible = false;
      clearInterval(timer);
      timer = null;
      if (selfListening) { selfListening = false; ipcRenderer?.removeListener?.('self-distill:changed', onSelfChanged); }
      if (skillListening) { skillListening = false; ipcRenderer?.removeListener?.('skill-plaza:changed', onSkillPlazaChanged); }
      if (keyListening && document?.removeEventListener) { keyListening = false; document.removeEventListener('keydown', onKeyDown); }
    },
    refresh,
    refreshCatalog: force => loadCatalog(!!force),
    _hasPendingEdits: () => hasPendingEdits(root),
  };
}

module.exports = {
  createSquare,
  people,
  facts,
  headcount,
  isNightHour,
  milestoneBubbleFor,
  filterCatalogItems,
  pickSerendipityItem,
};
