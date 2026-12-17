'use strict';
// 「技能广场」页（v1，2026-11-27）：员工助手、本机五家已装、AgentCenter 三路技能一处找、一处装。
// 2026-12-11（B15）：恢复为左栏一级 Tab「技能」；取数、合并与安装改用 renderer/skill-catalog.js，与社区「公司 Skill 角」共用一份。
//   补齐 Skill 角有、广场没有的：内源精选来源、全公司官方市场统计与搜全公司、一键装齐新人必装、公司认证/人人必备标签、
//   进行中「已用 X 秒」、失败就地一行原因加「重试」；预留「CodeAgent 专家」来源（读取模块由 CodeAgent 桌面版对比线提供）。
// 版式按商店卡片墙：左边分类与来源，右边卡片按屏分页；点卡片从右侧滑出详情。
// 页面只经 skill-plaza:* 接口读数据、发操作；扫描、转换、写盘都在主进程（core/skill-plaza）。

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 2026-12-09 超级广场：分类改成用户视角 6 大场景（core/skill-plaza/scenes.js），技术来源只作右侧小灰标与高级筛选。
const scenes = require('../core/skill-plaza/scenes');
const skillCatalog = require('./skill-catalog');
const { plazaHeadline, superCardBadges, planNewcomerPack } = require('./community-skill-corner');
const CATEGORIES = [['all', '全部'], ...scenes.SCENES.map(s => [s.id === 'installed' ? 'mine' : s.id, `${s.icon} ${s.label}`])];
const SOURCES = { weclaw: '员工助手', local: '本机已装', agentcenter: 'CodeAgent 市场', 'codeagent-expert': 'CodeAgent 专家', remote: '内源精选', community: '社区精选', cloud: '官方市场', curated: '待装员工助手' };
const SOURCE_TAG = { weclaw: '员工助手', local: '本机', agentcenter: 'CodeAgent 市场', 'codeagent-expert': 'CodeAgent 专家', remote: '内源精选', community: '社区精选', cloud: '官方市场', curated: '员工助手' };
// 可以从本页移除的来源（装进本机台账的）：员工助手导入、社区精选、内源精选
const REMOVABLE = new Set(['weclaw', 'community', 'remote']);
const USE = { ok: ['g', '直接用'], fix: ['w', '需改写'], delegate: ['b', '交员工助手执行'], installed: ['n', '已装'], unavailable: ['n', '需员工助手'] };
// 别的整页面板：body 上的类名，以及只改自己显隐的面板节点。
const OTHER_OPEN = /-page-open$|^(rules|hub-workspace|accounts|capabilities|web-session|web-roundtable)-open$/;
const PANEL_IDS = ['writing-panel', 'xresearch-panel', 'study-panel', 'progress-panel', 'cloud-page', 'team-page', 'avatar-page', 'weclaw-page', 'qingzhou-page', 'account-page', 'codeagent-accounts-page', 'rules-panel', 'wireless-panel', 'meeting-room-panel'];
// 对照表第一列：头字段名换成中文，界面不出现字段代号。
const FIELD = { name: '名字', description: '描述与触发词', license: '许可', version: '版本', metadata: '其他头字段', files: '文件' };
const CARD_MIN_W = 320, CARD_H = 138, GAP = 12;

/**
 * 页首的来源状态行（纯函数，单测用）：哪一路没读到、为什么，每行都带「重试」。
 * 一路失败只在这里报，其余来源的卡片照常显示（2026-11-28 反馈「加载不出来」）。
 */
function sourceNotices(sources = {}) {
  const out = [];
  const w = sources.weclaw || {};
  if (!w.present) out.push({ key: 'weclaw', bad: false, retry: '重新查找', text: '没找到员工助手，仅部分技能需要它。可在公司软件中心安装。' });
  else if (w.error) out.push({ key: 'weclaw', bad: true, retry: '重试', text: '员工助手的技能这次没读到：' + w.error });
  else if (w.reason && !w.count) out.push({ key: 'weclaw', bad: false, retry: '重试', text: w.reason });
  if (sources.local?.error) out.push({ key: 'local', bad: true, retry: '重试', text: '本机各家 AI 已装的技能这次没读到：' + sources.local.error });
  if (sources.agentcenter?.error) out.push({ key: 'agentcenter', bad: true, retry: '重试', text: 'AgentCenter 的技能这次没读到：' + sources.agentcenter.error });
  if (sources['codeagent-expert']?.error) out.push({ key: 'codeagent-expert', bad: true, retry: '重试', text: 'CodeAgent 专家这次没读到：' + sources['codeagent-expert'].error });
  return out;
}

/** 来源为空时在来源名下就地给的灰色说明（纯函数，单测用）：目前只有「还没同步 AI 市场」。 */
function sourceHint(key, sources = {}) {
  const s = key === 'agentcenter' ? sources.agentcenter : null;
  return s && s.present && !s.count && !s.error && s.reason ? s.reason : '';
}

/** 卡片上那颗按钮：随档位与来源变（纯函数，单测用）。 */
function cardAction(item) {
  if (item.use === 'installed') return REMOVABLE.has(item.source) ? { op: 'remove', label: '移除' } : item.source === 'codeagent-expert' ? { op: 'detail', label: '详情' } : { op: 'manage', label: '管理' };
  if (item.use === 'ok') return { op: 'import', label: item.source === 'cloud' ? '一键安装' : '导入', primary: true };
  if (item.use === 'fix') return { op: 'detail', label: '预览改写' };
  if (item.use === 'delegate') return { op: 'delegate', label: '委托' };
  return { op: 'detail', label: '详情' };
}
const popText = n => { const v = Number(n) || 0; return v >= 10000 ? `${(v / 10000).toFixed(1).replace(/\.0$/, '')}w` : v >= 1000 ? `${(v / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(v); };
const useLabel = item => (item.use === 'installed' && REMOVABLE.has(item.source) ? '已导入' : item.source === 'codeagent-expert' ? (item.use === 'installed' ? '各家已装' : 'CodeAgent 自带') : USE[item.use]?.[1] || '');
/** 卡片和详情共用同一个标记，认证优先于推荐。 */
function cardBadge(item) {
  const b = superCardBadges(item).filter(x => x.cls !== 'hot');
  return b.find(x => x.cls === 'cert') || b[0] || null;
}
/** 搜全公司的结果并到本地结果后面：同 id、同名不重复（纯函数，单测用）。 */
function withCloudResults(list, cloudItems, all = []) {
  const keyOf = it => String(it.name || '').trim().toLowerCase();
  const have = new Set((list || []).map(it => it.id));
  const names = new Set((list || []).map(keyOf));
  // 刚装好的：全量清单里同名已装，就按已装显示（官方市场搜索结果不会自己刷新）
  const installed = new Set((all || []).filter(it => it && it.use === 'installed').map(keyOf));
  return [...(list || []), ...(cloudItems || []).filter(it => it && !have.has(it.id) && !names.has(keyOf(it)))
    .map(it => (installed.has(keyOf(it)) && it.use !== 'installed' ? { ...it, use: 'installed' } : it))];
}

/** 按分类、来源勾选、搜索词筛（纯函数，单测用）。 */
function filterItems(items, { category = 'all', sources = null, query = '' } = {}) {
  const q = String(query || '').trim().toLowerCase();
  return (items || []).filter(it => (!sources || sources.has(it.source))
    && (category === 'all' || (category === 'mine' ? it.use === 'installed' : category === 'newcomer' ? !!it.newcomer : (it.scene === category || it.category === category)))
    && (!q || [it.friendlyTitle, it.displayName, it.name, it.plainLine, it.description].some(s => String(s || '').toLowerCase().includes(q))));
}

function createSkillPlazaPage({ document, window, ipcRenderer, closeOtherPanels = () => {}, showMessage = () => {} }) {
  let page = null, data = null, loading = false, loadError = '', busy = '';
  let category = 'newcomer', query = '', pageNo = 0, enabled = null, pickedCategory = false;
  let stale = false, panelWatch = null, visibleAtOpen = new Set();
  let pendingRefresh = false; // 扫描或操作进行中收到后台完成通知：记下，结束后补刷一次
  let raw = { plazaList: null, commCat: null }; // 两路原始目录，官方市场精品后到时重新合并
  let cloud = { enabled: false, loaded: false, loading: false, stats: null, items: [], needsLogin: false, stale: false, error: '' };
  let w3ManualRun = null; // 点过「手动登录」：等这次登录落到终态（w3-manual-login），登好了重读官方市场
  let cloudSearch = null; // { query, loading, at, items, total, error, needsLogin }
  let busyAt = 0, busyTimer = null, pack = null; // pack: 一键装齐新人必装的进度 { total, done, current, at }
  const oneLine = t => String(t).split(/\r?\n/).map(x => x.trim()).filter(Boolean).join('；');
  const earlyDone = new Map(); // 操作进行中先到的完成通知（op:id → info），防它比「仍在后台进行」的回复先到
  const pendingOps = new Map(); // 回过「仍在后台进行」的操作（op:id → 是否从抽屉发起），完成通知只对它们改提示
  const shown = el => !!el && !el.hidden && window.getComputedStyle(el).display !== 'none';
  let detail = null; // { id, preview, error, targets:Set, ack, note:{ok,text} }
  let note = null; // 页首一行提示 { ok, text }
  const isOpen = () => !!page && !page.hidden;
  const $ = sel => page.querySelector(sel);
  const call = async (op, payload) => {
    const r = await ipcRenderer.invoke('skill-plaza:' + op, payload);
    if (!r || r.ok === false) throw new Error(r?.error || '没有成功');
    return r.data;
  };
  const nameKey = it => String(it?.name || '').trim().toLowerCase();
  // 搜全公司的结果卡：刚装好时全量清单里已有同名已装，详情里也按已装显示
  const itemById = id => {
    const hit = data?.items?.find(it => it.id === id);
    if (hit) return hit;
    const cs = cloudSearch?.items?.find(it => it.id === id);
    if (!cs) return null;
    return cs.use !== 'installed' && data?.items?.some(it => it.use === 'installed' && nameKey(it) === nameKey(cs)) ? { ...cs, use: 'installed' } : cs;
  };
  const rebuild = () => { if (data) data = { ...data, items: skillCatalog.buildItems({ ...raw, cloudItems: cloud.items }) }; };

  async function load(refresh = false) {
    if (refresh) pendingRefresh = false; // 这次强制重扫已覆盖之前记下的补刷
    loading = true; renderHead(); renderAll();
    try {
      // 与社区 Skill 角同一份取数：本机各路 + 内源精选并行读，一路失败不挡另一路
      const cat = await skillCatalog.fetchCatalog(ipcRenderer, { force: refresh });
      if (!cat.plazaList) throw new Error(cat.error || '没有成功');
      raw = { plazaList: cat.plazaList, commCat: cat.commCat };
      cloud.enabled = cat.cloudEnabled;
      // 同名多源合并成 1 张卡（本机已装 / 员工助手 / 内源精选 / CodeAgent 市场 / 官方市场），按精选与热度排序
      data = { ...cat.plazaList, items: [] }; rebuild();
      // 开箱即用：默认「新人必装」这一类是空的（公开版没有官方市场、也没装员工助手），首屏改看「全部」，不给一屏空白
      if (!pickedCategory && category === 'newcomer' && !filterItems(data.items, { category: 'newcomer' }).length) category = 'all';
      if (!enabled) enabled = new Set(Object.keys(SOURCES));
      loadError = '';
      if (detail && !itemById(detail.id)) detail = null;
    } catch (e) { loadError = e.message; }
    loading = false; renderAll();
    if (data && cloud.enabled && (!cloud.loaded || refresh)) void loadCloud(refresh);
    if (detail) void loadPreview(detail.id, true);
    if (pendingRefresh && !busy) { pendingRefresh = false; void load(true); }
  }

  // 全公司官方市场的统计与首页精品：后台拉、不挡首屏；断网或没登录时保留上次结果
  async function loadCloud(force = false) {
    if (!cloud.enabled || cloud.loading) return;
    cloud.loading = true; renderHead();
    const d = await skillCatalog.fetchCloudOverview(ipcRenderer, { force });
    cloud = { ...cloud, loading: false, loaded: true, stats: d.stats || cloud.stats, items: d.items.length || !d.error ? d.items : cloud.items, needsLogin: d.needsLogin, stale: d.stale, error: d.error };
    rebuild(); renderAll();
  }
  async function runCloudSearch(retry = false) {
    const q = query.trim();
    if (!q || !cloud.enabled) return;
    if (!retry && cloudSearch && cloudSearch.query === q && (cloudSearch.loading || cloudSearch.items)) return;
    cloudSearch = { query: q, loading: true, at: Date.now(), items: null, total: 0, error: '' };
    armTicker(); renderGrid();
    try {
      const d = await skillCatalog.searchCloud(ipcRenderer, q);
      if (cloudSearch?.query === q) cloudSearch = { query: q, loading: false, ...d };
    } catch (e) { if (cloudSearch?.query === q) cloudSearch = { query: q, loading: false, items: [], total: 0, error: e.message }; }
    renderGrid();
  }
  // 进行中每秒刷新「已用 X 秒」，只改那几个小字，不重画（搜索框不丢焦点）
  const secs = at => Math.max(0, Math.round((Date.now() - at) / 1000));
  function armTicker() {
    if (busyTimer) return;
    busyTimer = window.setInterval(() => {
      if (!busy && !cloudSearch?.loading && !pack) { window.clearInterval(busyTimer); busyTimer = null; return; }
      page?.querySelectorAll('[data-spz-secs]').forEach(el => { el.textContent = `${secs(Number(el.dataset.spzSecs))} 秒`; });
    }, 1000);
  }
  async function installPack() {
    if (busy || pack || !data) return;
    const plan = planNewcomerPack(data.items);
    if (!plan.toInstall.length) { setNote({ ok: true, text: plan.already.length ? '新人必装已经装齐了' : '这台电脑暂时没有能一键装的新人必装技能' }, false); return; }
    pack = { total: plan.toInstall.length, done: 0, current: '', at: Date.now() };
    busy = 'pack'; busyAt = Date.now(); armTicker(); note = null; renderAll();
    let ok = 0; const failed = [];
    const installNext = skillCatalog.createPackInstaller((item, options) =>
      skillCatalog.installSkill(ipcRenderer, item, { ...options, targets: skillCatalog.defaultTargets(data.targets, item) }));
    try {
      for (const id of plan.toInstall) {
        const it = itemById(id);
        pack.current = it ? (it.friendlyTitle || it.displayName || it.name) : id; renderGrid();
        if (it && it.use !== 'installed') {
          try {
            const r = await installNext(it);
            if (r.ok) ok += 1; else failed.push(`${pack.current}：${r.text || '没装上'}`);
          } catch (e) { failed.push(`${pack.current}：${e.message || '没装上'}`); }
        }
        pack.done += 1;
      }
    } finally { pack = null; busy = ''; }
    if (failed.length) setNote({ ok: false, text: `新人必装装好 ${ok} 款，${failed.length} 款没装上：${failed[0]}`, retry: { op: 'pack' } }, false);
    else { note = null; showMessage(`新人必装 ${ok} 款已装齐，新开会话即可使用`); }
    await load(true);
  }

  async function loadPreview(id, keep = false) {
    const item = itemById(id); if (!item) return;
    if (!keep || !detail || detail.id !== id) {
      const chosen = skillCatalog.defaultTargets(data.targets, item);
      detail = { id, preview: null, error: '', targets: new Set(chosen), ack: false, note: null };
    }
    renderDrawer();
    if (item.source !== 'weclaw' || item.use === 'delegate') return; // 委托档搬不过来，不做转换预览
    try { const p = await call('preview', { id }); if (detail?.id === id) detail.preview = p; }
    catch (e) { if (detail?.id === id) detail.error = e.message; }
    renderDrawer();
  }

  const lineFor = (op, item, r) => {
    // 主进程等不及就先回「仍在后台进行」，真正完成时发 skill-plaza:changed，页面自己刷新。
    if (r?.pending) return { ok: true, text: r.text || r.message || '仍在后台进行，完成后页面会自动刷新' };
    if (op === 'import') {
      if (item.source === 'cloud') return { ok: !!r?.ok, text: r?.text || '没装上' };
      const done = (r?.installed || []).map(x => targetLabel(x.target));
      const skipped = (r?.skipped || []).map(x => `${targetLabel(x.target)}（${x.reason}）`);
      // 跳过了 node_modules 这类依赖目录（#133）：导入完成时说一句，免得以为直接能跑。
      const depsNote = done.length ? importDepsNote(r?.skippedDirs) : '';
      return { ok: done.length > 0, text: done.length ? `已导入「${item.displayName || item.name}」到 ${done.join('、')}${skipped.length ? `；跳过 ${skipped.join('、')}` : ''}${depsNote}` : `没有导入：${skipped.join('、') || '没有可装的位置'}` };
    }
    if (op === 'remove') return { ok: r?.ok !== false, text: r?.text || `已移除「${item.displayName || item.name}」` };
    if (op === 'delegate') return { ok: true, text: r?.opened ? '已复制建议提示词，员工助手里新对话已打开，粘贴即可' : '已复制建议提示词；员工助手没打开，打开后新建对话粘贴即可' };
    return { ok: true, text: '已完成' };
  };
  const targetLabel = id => (data?.targets || []).find(t => t.id === id)?.label || id;

  async function act(op, id, fromDrawer = false) {
    const item = itemById(id); if (!item || busy) return;
    if (op === 'detail') { void loadPreview(id); return; }
    if (op === 'manage') { try { await call('open-manage'); } catch (e) { setNote({ ok: false, text: e.message }, fromDrawer); } return; }
    // 安装与移除和社区 Skill 角走同一套（renderer/skill-catalog.js）：官方市场 → 官方命令行（连官方组件一起装，首次约 1 分钟，后台不弹窗）；
    // 内源精选 → 社区安装器；其余 → 技能广场导入。
    let targets = null, acknowledgeRewrite = false;
    if (op === 'import' && item.source !== 'cloud') {
      targets = fromDrawer && detail?.id === id ? [...detail.targets] : skillCatalog.defaultTargets(data.targets, item);
      if (!targets.length) {
        const text = item.source === 'agentcenter' ? '没有可装的位置：AgentCenter 的技能只能装进 CodeAgent，这台电脑上没找到 CodeAgent' : '没有可装的位置：Claude、CodeAgent、Codex 这几家这台电脑上都没找到';
        setNote({ ok: false, text }, fromDrawer); return;
      }
      if (item.use === 'fix') {
        if (!(fromDrawer && detail?.ack)) { void loadPreview(id); return; }
        acknowledgeRewrite = true;
      }
    }
    const opKey = op + ':' + id;
    earlyDone.delete(opKey); // 清掉上一次同名操作残留的提前通知
    busy = opKey; busyAt = Date.now(); armTicker(); renderAll();
    try {
      const r = op === 'import' ? await skillCatalog.installSkill(ipcRenderer, item, { targets, setupAgc: true, acknowledgeRewrite })
        : op === 'remove' ? await skillCatalog.removeSkill(ipcRenderer, item)
          : op === 'delegate' ? await skillCatalog.delegateSkill(ipcRenderer, item)
            : await call(op, { id });
      const early = earlyDone.get(opKey); earlyDone.delete(opKey);
      if (r?.pending && !early) pendingOps.set(opKey, fromDrawer);
      const settledEarly = !!(r?.pending && early);
      if (settledEarly && early.ok === false) throw new Error(oneLine(early.error || '没有成功'));
      const line = settledEarly ? { ok: true, text: `「${item.displayName || item.name}」已完成` } : lineFor(op, item, r);
      if (!line.ok) line.retry = { op, id };
      // 成功：抽屉里留一行结果；卡片上的操作只弹提示，不在页首重复。失败：就地留一行真原因。
      if (fromDrawer) setNote(line, true); else if (line.ok) note = null; else setNote(line, false);
      if (line.ok && !fromDrawer) showMessage(line.text);
      // 按钮保持「…中」直到重扫完，免得重扫期间又点出第二个操作
      // 「仍在后台进行」时不急着重扫：等主进程完成通知（skill-plaza:changed）再刷新
      if (!r?.pending || settledEarly) await load(true); // 强制重扫：导入/移除后本机已装跟着变，不留旧卡
    } catch (e) { setNote({ ok: false, text: (op === 'import' ? '没装上：' : op === 'remove' ? '没移除：' : '') + e.message, retry: { op, id } }, fromDrawer); }
    finally {
      earlyDone.delete(opKey);
      if (busy === opKey) busy = '';
      renderAll();
      if (pendingRefresh && !loading) { pendingRefresh = false; void load(true); }
    }
  }
  function setNote(line, fromDrawer) {
    if (fromDrawer && detail) detail.note = line; else note = line;
    renderAll();
  }

  function build() {
    if (page) return;
    page = document.createElement('section'); page.id = 'skill-plaza-page'; page.className = 'skill-plaza-page'; page.hidden = true; page.setAttribute('aria-label', '技能广场');
    page.innerHTML = `<div class="spz-root">
      <header class="spz-head"><h1>技能</h1>
        <p>按你今天要干的活分 6 大场景：员工助手、官方市场、本机各家 AI 的技能一处找、一处装</p>
        <input type="search" class="spz-search" placeholder="搜技能名、用途…" aria-label="搜索技能">
        <button type="button" class="spz-btn" data-spz="share" hidden title="把自己的技能脱敏体检后分享到内源精选（在社区 Skill 角完成）">分享技能</button>
        <button type="button" class="spz-btn" data-spz="rescan">重新扫描</button></header>
      <div class="spz-tip" hidden></div>
      <div class="spz-body"><nav class="spz-side" aria-label="分类与来源"></nav>
        <div class="spz-main"><div class="spz-note" hidden></div><div class="spz-bar" hidden></div><div class="spz-grid" role="list"></div><div class="spz-pager"></div></div></div>
      <aside class="spz-drawer" hidden aria-label="技能详情"></aside></div>`;
    document.body.append(page);
    $('.spz-search').addEventListener('input', event => { query = event.target.value; pageNo = 0; note = null; if (cloudSearch && cloudSearch.query !== query.trim()) cloudSearch = null; renderAll(); });
    // 回车：本地没有就搜全公司官方市场
    $('.spz-search').addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void runCloudSearch(); } });
    page.addEventListener('click', event => {
      const b = event.target.closest('[data-spz]');
      if (b) {
        if (b.disabled) return;
        const op = b.dataset.spz, id = b.dataset.id;
        event.stopPropagation();
        if (op === 'rescan') { note = null; void load(true); }
        else if (op === 'cloud-search') void runCloudSearch(b.dataset.retry === '1');
        else if (op === 'w3-login') {
          b.disabled = true; b.textContent = '正在打开 w3 登录…';
          void ipcRenderer.invoke('w3-login:login').catch(() => {}).then(() => { cloudSearch = null; return loadCloud(true); }).then(() => { if (query.trim()) void runCloudSearch(); else renderGrid(); });
        }
        // 「手动登录」：默认浏览器打开 w3 登录页（主进程 w3-login:manual，正在登录就先停掉重开），不置灰、可反复点；登好后自动重读官方市场。
        // 真正打开前只说「正在打开登录页…」，浏览器 / Edge 窗口起来后再说去哪里登；起不来就地给原因（复审 Codex P1-4）。
        else if (op === 'w3-manual') {
          w3ManualRun?.dispose();
          const run = w3ManualRun = require('./w3-manual-login').manualLogin({ ipcRenderer, onStage: text => showMessage(text), onDone: (_s, info) => {
            if (w3ManualRun === run) w3ManualRun = null;
            if (info.ok) { cloudSearch = null; void loadCloud(true).then(() => { if (query.trim()) void runCloudSearch(); else renderGrid(); }); }
            else showMessage(`w3 没有登录上：${info.text}`);
          } });
        }
        else if (op === 'pack') void installPack();
        else if (op === 'share') { b.textContent = '正在打开…'; window.__communityOpenSkillShare?.(); }
        else if (op === 'retry') {
          const inDrawer = !!b.closest('.spz-drawer');
          const r = inDrawer ? detail?.note?.retry : note?.retry;
          if (inDrawer && detail) detail.note = null; else note = null;
          if (r?.op === 'pack') void installPack();
          else if (r && itemById(r.id)) void act(r.op, r.id, inDrawer);
          else { setNote({ ok: false, text: '这个技能刚才的状态变了，点「重新扫描」后再试' }, inDrawer); }
        }
        else if (op === 'cat') { category = b.dataset.cat; pickedCategory = true; pageNo = 0; note = null; renderAll(); }
        else if (op === 'page') { pageNo += Number(b.dataset.step); renderGrid(); }
        else if (op === 'close-detail') { detail = null; renderDrawer(); }
        else if (op === 'target') { if (detail) { detail.targets.has(b.dataset.target) ? detail.targets.delete(b.dataset.target) : detail.targets.add(b.dataset.target); renderDrawer(); } }
        else void act(op, id, !!b.closest('.spz-drawer'));
        return;
      }
      const card = event.target.closest('.spz-card[data-id]');
      if (card) void loadPreview(card.dataset.id);
    });
    page.addEventListener('change', event => {
      const src = event.target.closest('[data-spz-source]');
      if (src) { src.checked ? enabled.add(src.dataset.spzSource) : enabled.delete(src.dataset.spzSource); pageNo = 0; note = null; renderAll(); return; }
      if (event.target.closest('[data-spz-ack]') && detail) { detail.ack = event.target.checked; renderDrawer(); }
    });
    page.addEventListener('keydown', event => {
      if (event.key === 'Escape' && detail) { detail = null; renderDrawer(); event.stopPropagation(); }
      const card = event.target.closest?.('.spz-card[data-id]');
      if (card && (event.key === 'Enter' || event.key === ' ') && event.target === card) { event.preventDefault(); void loadPreview(card.dataset.id); }
    });
    window.addEventListener('resize', () => { if (isOpen()) { place(); renderGrid(); } });
    // 别的整页面板打开时自己收起：一类在 body 上挂类名，一类只改自己节点的显隐（写作、投研、学习、进展、云端、账号等）。
    if (window.MutationObserver) {
      new window.MutationObserver(() => {
        if (isOpen() && [...document.body.classList].some(c => c !== 'skill-plaza-page-open' && OTHER_OPEN.test(c))) close();
      }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
      panelWatch = new window.MutationObserver(records => {
        if (!isOpen()) return;
        for (const r of records) if (shown(r.target) && !visibleAtOpen.has(r.target.id)) { close(); return; }
      });
    }
    // 点左侧栏（含 Ctrl+K 代点的入口）别的按钮也收起；组展开按钮、固定按钮除外。
    document.addEventListener('click', event => {
      const b = event.target.closest?.('#scene-rail button, .btn-shell-nav');
      if (!b || !isOpen() || b.id === 'btn-skill-plaza' || b.dataset.railGroupTrigger || ['rail-pin', 'rail-edge-trigger', 'nav-edit-done'].includes(b.id)) return;
      close();
    }, true);
  }
  function place() {
    if (!isOpen()) return;
    const rail = document.getElementById('scene-rail'), toolbar = document.getElementById('app-toolbar');
    const left = rail && rail.getBoundingClientRect().width > 0 ? rail.getBoundingClientRect().right : 0;
    const top = toolbar ? toolbar.getBoundingClientRect().bottom : 0;
    const bodyRect = document.getElementById('app-body')?.getBoundingClientRect();
    const bottom = bodyRect?.height > 0 ? Math.max(0, window.innerHeight - bodyRect.bottom) : 0;
    Object.assign(page.style, { left: `${Math.max(0, left)}px`, top: `${Math.max(0, top)}px`, bottom: `${bottom}px` });
  }

  function renderHead() {
    if (!page) return;
    const share = $('[data-spz="share"]');
    if (share) { share.hidden = typeof window.__communityOpenSkillShare !== 'function'; share.textContent = '分享技能'; }
    const b = $('[data-spz="rescan"]');
    const n = data?.items?.length;
    b.disabled = loading || !!busy;
    b.textContent = loading ? '正在扫描…' : `重新扫描${n != null ? `（${n}）` : ''}`;
    b.title = data?.sources?.weclaw?.present ? '重新读一遍员工助手和本机各家 AI 的技能目录' : '重新读一遍本机各家 AI 的技能目录';
    // 副标题：连通了全公司官方市场就报真实统计（与 Skill 角同一句），否则保留原来的说明
    const sub = $('.spz-head p');
    const head = cloud.enabled ? plazaHeadline({ stats: cloud.stats, cloudEnabled: cloud.loading || !cloud.loaded || cloud.needsLogin, stale: cloud.stale, needsLogin: cloud.needsLogin }) : '';
    if (head && sub.textContent !== head) sub.textContent = head;
    const tip = $('.spz-tip');
    const lines = data ? sourceNotices(data.sources) : [];
    tip.hidden = !lines.length;
    tip.innerHTML = lines.map(l => `<div class="spz-tl${l.bad ? ' bad' : ''}" data-source="${esc(l.key)}"><span title="${esc(l.text)}">${esc(l.text)}</span>`
      + `<button type="button" class="spz-btn s" data-spz="rescan"${loading || busy ? ' disabled' : ''}>${esc(loading ? '正在读…' : l.retry)}</button></div>`).join('');
  }
  function visibleSources() {
    if (!data) return [];
    return Object.keys(SOURCES)
      .filter(k => k !== 'weclaw' || data.sources?.weclaw?.present)
      .filter(k => k !== 'agentcenter' || data.sources?.agentcenter?.present || (data.items || []).some(i => i.source === 'agentcenter'))
      .filter(k => k !== 'community' || (data.items || []).some(i => i.source === 'community'))
      .filter(k => k !== 'remote' || (data.items || []).some(i => i.source === 'remote'))
      .filter(k => k !== 'codeagent-expert' || data.sources?.['codeagent-expert']?.present || (data.items || []).some(i => i.source === 'codeagent-expert'))
      .filter(k => k !== 'cloud' || (data.items || []).some(i => i.source === 'cloud'))
      .filter(k => k !== 'curated' || (data.items || []).some(i => i.source === 'curated'));
  }
  function renderSide() {
    const side = $('.spz-side');
    if (!data) { side.innerHTML = ''; return; }
    const shown = new Set(visibleSources().filter(k => enabled.has(k)));
    const base = filterItems(data.items, { sources: shown, query });
    const cats = CATEGORIES.map(([key, name]) => {
      const n = filterItems(base, { category: key }).length;
      return `<button type="button" class="spz-cat${category === key ? ' on' : ''}" data-spz="cat" data-cat="${key}" aria-pressed="${category === key}"><span>${esc(name)}</span><em>${n}</em></button>`;
    }).join('');
    const srcs = visibleSources().map(k => {
      const n = (data.items || []).filter(i => i.source === k).length;
      const hint = n ? '' : sourceHint(k, data.sources);
      return `<label class="spz-src"><input type="checkbox" data-spz-source="${k}"${enabled.has(k) ? ' checked' : ''}><span>${esc(SOURCES[k])}</span><em>${n}</em></label>`
        + (hint ? `<div class="spz-sn">${esc(hint)}</div>` : '');
    }).join('');
    side.innerHTML = `<div class="spz-cats">${cats}</div><div class="spz-sh">来源</div><div class="spz-srcs">${srcs}</div>`;
  }
  function pageSize() {
    const grid = $('.spz-grid');
    const w = grid.clientWidth || 900, h = grid.clientHeight || 500;
    const cols = Math.max(1, Math.floor((w + GAP) / (CARD_MIN_W + GAP)));
    const rows = Math.max(1, Math.floor((h + GAP) / (CARD_H + GAP)));
    return { cols, rows, size: cols * rows };
  }
  function cardHtml(it) {
    const [tone] = USE[it.use] || ['n'];
    const a = cardAction(it);
    const mine = busy === `${a.op}:${it.id}`;
    const btn = `<button type="button" class="spz-btn${a.primary ? ' p' : ''}" data-spz="${a.op}" data-id="${esc(it.id)}"${busy ? ' disabled' : ''}>${mine ? busyText(a.op) : esc(a.label)}</button>`;
    const badge = cardBadge(it);
    const title = it.friendlyTitle || it.displayName || it.name;
    // 卡片只留操作所需的来源和限制。展开后再看技术名称、下载量和推荐理由。
    const needsHelper = it.use === 'unavailable' && it.source === 'curated';
    const showBadge = badge && (badge.cls === 'cert' || category !== 'newcomer');
    const alsoShowUse = it.use !== 'ok' && !(it.use === 'installed' && it.source === 'local');
    const merged = (it.mergedSources || []).length > 1 ? it.mergedSources.join(' · ') : (SOURCE_TAG[it.source] || it.source);
    return `<div class="spz-card${detail?.id === it.id ? ' on' : ''}" role="listitem" tabindex="0" data-id="${esc(it.id)}" data-use="${esc(it.use)}" data-source="${esc(it.source)}">`
      + `<div class="spz-ct"><div class="spz-cn"><b title="${esc(title !== it.name ? title + ' · ' + it.name : title)}">${esc(title)}</b></div>${showBadge ? `<span class="spz-bd ${esc(badge.cls)}">${esc(badge.text)}</span>` : ''}</div>`
      + `<p class="spz-cd" title="${esc(it.plainLine || it.description)}">${esc(it.plainLine || it.description || '没有描述')}</p>`
      + `<div class="spz-cf"><span class="spz-tag s-${esc(it.source)}" title="${esc(merged)}">${esc(needsHelper ? useLabel(it) : it.source === 'local' ? '本机已装' : merged)}</span>${alsoShowUse && !needsHelper ? `<span class="spz-use ${tone}">${esc(useLabel(it))}</span>` : ''}${it.companyOnly ? '<span class="spz-co" title="技能里用到公司内网地址、工号或公司邮箱，离开公司网络可能用不了">仅公司</span>' : ''}<i></i>${btn}</div></div>`;
  }
  function renderGrid() {
    const grid = $('.spz-grid'), pager = $('.spz-pager'), noteEl = $('.spz-note');
    noteEl.hidden = !note; noteEl.className = `spz-note${note && !note.ok ? ' bad' : ''}`; noteEl.title = note?.text || '';
    noteEl.innerHTML = note ? `<span>${esc(note.text)}</span>${note.retry ? `<button type="button" class="spz-btn s" data-spz="retry"${busy ? ' disabled' : ''}>重试</button>` : ''}` : '';
    renderBar();
    if (!data) {
      grid.innerHTML = `<div class="spz-empty">${loadError ? `${esc('读不到技能清单：' + loadError)}<br><button type="button" class="spz-btn" data-spz="rescan">重试</button>` : '正在扫描本机技能…'}</div>`;
      pager.innerHTML = ''; return;
    }
    const shown = new Set(visibleSources().filter(k => enabled.has(k)));
    const local = filterItems(data.items, { category, sources: shown, query });
    const list = cloudSearch && cloudSearch.query === query.trim() && cloudSearch.items ? withCloudResults(local, cloudSearch.items, data.items) : local;
    const { cols, size } = pageSize();
    grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    const pages = Math.max(1, Math.ceil(list.length / size));
    pageNo = Math.min(Math.max(0, pageNo), pages - 1);
    const slice = list.slice(pageNo * size, pageNo * size + size);
    grid.innerHTML = slice.length ? slice.map(cardHtml).join('')
      : `<div class="spz-empty">${query ? `本机和精选里没有找到和「${esc(query)}」有关的技能${cloud.enabled ? '，可以点上方「搜全公司官方市场」' : ''}` : '这一类还没有技能'}</div>`;
    pager.innerHTML = pages > 1 ? `<button type="button" class="spz-btn s" data-spz="page" data-step="-1"${pageNo === 0 ? ' disabled' : ''} aria-label="上一页">‹</button><span>第 ${pageNo + 1} / ${pages} 页 · 共 ${list.length} 个</span><button type="button" class="spz-btn s" data-spz="page" data-step="1"${pageNo >= pages - 1 ? ' disabled' : ''} aria-label="下一页">›</button>`
      : `<span>共 ${list.length} 个</span>`;
  }
  function drawerAction(item) {
    const mine = op => busy === `${op}:${item.id}`;
    const btn = (op, label, cls = '', disabled = false) => `<button type="button" class="spz-btn ${cls}" data-spz="${op}" data-id="${esc(item.id)}"${busy || disabled ? ' disabled' : ''}>${mine(op) ? busyText(op) : esc(label)}</button>`;
    if (item.use === 'installed') return REMOVABLE.has(item.source) ? btn('remove', '移除', 'd') : item.source === 'codeagent-expert' ? '<span class="spz-dd">CodeAgent 自带，打开 CodeAgent 就能用</span>' : btn('manage', '在「资源 → 工具」里管理');
    if (item.use === 'delegate') return btn('delegate', '委托给员工助手', 'p');
    if (item.use === 'unavailable') return `<span class="spz-dd">${esc(item.unavailableReason || '这台电脑暂时装不了')}</span>`;
    if (item.source === 'cloud') return btn('import', '一键安装（首次会先在后台装官方市场组件）', 'p');
    const none = !detail.targets.size;
    if (item.use === 'fix') return `<label class="spz-ack"><input type="checkbox" data-spz-ack${detail.ack ? ' checked' : ''}> 我知道导入后需要改写</label>${btn('import', '导入', 'p', !detail.ack || none)}`;
    return btn('import', '导入', 'p', none);
  }
  function renderDrawer() {
    const dr = $('.spz-drawer');
    const item = detail && itemById(detail.id);
    dr.hidden = !item;
    // 抽屉从标题行下面开始，搜索框和「重新扫描」始终可用。
    const headH = $('.spz-head').offsetHeight + ($('.spz-tip').hidden ? 0 : $('.spz-tip').offsetHeight);
    dr.style.top = `${headH}px`;
    if (page.classList.contains('spz-has-detail') !== !!item) { page.classList.toggle('spz-has-detail', !!item); renderGrid(); }
    page.querySelectorAll('.spz-card').forEach(c => c.classList.toggle('on', c.dataset.id === detail?.id));
    if (!item) { dr.innerHTML = ''; return; }
    const [tone] = USE[item.use] || ['n'];
    const p = detail.preview;
    const badge = cardBadge(item);
    const sources = (item.mergedSources || []).length > 1 ? item.mergedSources.join(' · ') : SOURCE_TAG[item.source] || item.source;
    const altName = item.friendlyTitle && item.displayName !== item.friendlyTitle && item.displayName !== item.name ? item.displayName : '';
    const meta = [altName, sources === '本机' ? '本机已装' : `来自${sources}`, item.version ? `v${item.version}` : '',
      badge?.text, Number(item.downloads) > 0 ? `${popText(item.downloads)} 下载${item.statDate ? ' · ' + item.statDate : ''}` : ''].filter(Boolean).join(' · ');
    let body = `<p class="spz-dd">${esc(item.description || '没有描述')}</p>`;
    if (item.use === 'delegate') {
      const why = (item.deps || []).filter(d => d.key === 'inner-browser').map(() => '它要用员工助手内嵌的浏览器脚本办事，HUB-H 里没有同样的浏览器');
      body += `<h3>为什么交给员工助手</h3><ul class="spz-notes">${(why.length ? why : ['它是员工助手内置的办事技能，要用员工助手的登录状态和专属能力，离开员工助手跑不起来']).map(w => `<li>${esc(w)}</li>`).join('')}</ul>`
        + '<h3>点「委托给员工助手」会怎样</h3><ul class="spz-notes"><li>复制一段建议提示词到剪贴板，写明要用这个技能；</li><li>在员工助手里新建一个对话（员工助手没打开会先打开）；</li><li>你把提示词粘贴进去，补上要办的事再发送。</li></ul>';
    } else if (item.source === 'weclaw') {
      if (detail.error) body += `<div class="spz-line bad" title="${esc(detail.error)}">${esc('读不到转换预览：' + detail.error)}</div>`;
      else if (!p) body += '<p class="spz-muted">正在生成转换预览…</p>';
      else {
        body += `<h3>导入前后对照</h3><table class="spz-map"><thead><tr><th>项</th><th>员工助手里</th><th>导入后</th></tr></thead><tbody>${(p.mapping || []).map(m => `<tr><td>${esc(FIELD[m.field] || m.field)}</td><td>${esc(m.before)}</td><td>${esc(m.after)}${m.note ? `<small>${esc(m.note)}</small>` : ''}</td></tr>`).join('')}</tbody></table>`
          + `<p class="spz-muted">导入后的目录名 <b>${esc(p.targetName)}</b> · ${p.fileCount} 个文件 · ${fmtBytes(p.totalBytes)}</p>`
          + (p.overLimitMessage ? `<div class="spz-line bad">${esc(p.overLimitMessage)}</div>` : '');
        // 迁移说明里和对照表同一项的那条（如目录名规范化）不再重复列出。
        const fields = (p.mapping || []).flatMap(m => [m.field, FIELD[m.field]]).filter(Boolean);
        const notes = (p.migrationNotes || []).filter(n => !fields.some(f => n.startsWith(f + '：') || n.startsWith(f + ':')));
        if (notes.length || item.deps?.length) body += `<h3>迁移说明</h3><ul class="spz-notes">${notes.map(n => `<li>${esc(n)}</li>`).join('')}${(item.deps || []).filter(d => !notes.some(n => n.includes(d.label))).map(d => `<li><b>${esc(d.label)}</b>：${esc(d.why)}</li>`).join('')}</ul>`;
      }
    } else if (item.source === 'local') {
      const where = (item.installedIn || []).map(targetLabel);
      body += `<p class="spz-muted">已装在 ${esc(where.join('、') || '本机')}，这里只读展示；启用、停用、删除在「资源 → 工具」里管理。</p>`;
    } else if (item.source === 'community' || item.source === 'remote') {
      body += '<p class="spz-muted">来自内源精选（「社区 › 广场」的公司 Skill 角同一份），与 Skill 角共用安装台账，可在此或 Skill 角一键移除。</p>';
    } else if (item.source === 'codeagent-expert') {
      body += '<p class="spz-muted">CodeAgent 自带的「专家」（预设角色），打开 CodeAgent 就能用。装到 Claude 会写成同名子 Agent，装到 Codex 等会转成一个技能；同名已有的不覆盖。</p>';
      if ((item.skills || []).length) body += `<h3>会一起带上的内置技能</h3><p class="spz-dd">${esc(item.skills.join('、'))}</p>`;
      if ((item.installedIn || []).length > 1) body += `<h3>已装到</h3><p class="spz-dd">${esc(item.installedIn.map(targetLabel).join('、'))}</p>`;
    } else if (item.source === 'cloud') {
      body += `<p class="spz-muted">点「一键安装」会用官方命令行装进本机各家 AI，首次会先在后台装官方组件（约 1 分钟）。</p>`;
    } else {
      body += '<p class="spz-muted">来自 AgentCenter 插件市场，装给 CodeAgent 用。</p>';
    }
    if (item.use === 'installed' && item.source !== 'local' && item.source !== 'codeagent-expert') {
      const where = (item.installedIn || []).map(targetLabel);
      body += `<h3>已装到</h3><p class="spz-dd">${esc(where.join('、') || '已导入（装在哪几家没读到，点「重新扫描」再看）')}</p>`;
    }
    if (item.companyOnly) body += `<p class="spz-muted">标了「仅公司」：技能里用到公司内网地址、工号或公司邮箱，离开公司网络可能用不了${item.use === 'ok' || item.use === 'fix' ? '，不影响导入' : ''}。</p>`;
    if (item.use === 'ok' || item.use === 'fix') {
      const chips = item.source === 'cloud' ? '' : (data.targets || []).filter(t => (item.source !== 'agentcenter' || t.id === 'codeagent') && (item.source !== 'codeagent-expert' || t.id !== 'codeagent')).map(t => `<button type="button" class="spz-chip${detail.targets.has(t.id) ? ' on' : ''}" data-spz="target" data-target="${esc(t.id)}" aria-pressed="${detail.targets.has(t.id)}"${t.present ? '' : ` disabled title="这台电脑上没找到 ${esc(t.label)}"`}>${esc(t.label)}</button>`).join('');
      if (chips) body += `<h3>装到</h3><div class="spz-chips">${chips}</div>`;
    }
    const line = detail.note ? `<div class="spz-line${detail.note.ok ? ' ok' : ' bad'}" title="${esc(detail.note.text)}"><span>${esc(detail.note.text)}</span>${detail.note.retry ? `<button type="button" class="spz-btn s" data-spz="retry"${busy ? ' disabled' : ''}>重试</button>` : ''}</div>` : '';
    dr.innerHTML = `<div class="spz-dh"><div><h2>${esc(item.friendlyTitle || item.displayName || item.name)}<span class="spz-use ${tone}">${esc(useLabel(item))}</span>${item.companyOnly ? '<span class="spz-co">仅公司</span>' : ''}</h2><p>${esc(meta)}${(item.friendlyTitle || item.displayName || item.name) !== item.name ? ` · <code>${esc(item.name)}</code>` : ''}</p></div>`
      + `<button type="button" class="spz-x" data-spz="close-detail" aria-label="关闭详情">×</button></div><div class="spz-db">${body}</div><div class="spz-da">${line}<div class="spz-dbtn">${drawerAction(item)}</div></div>`;
  }
  // 按钮上的进行中文字：动作 + 已用秒数（每秒由 armTicker 刷新）
  function busyText(op) {
    const verb = op === 'remove' ? '移除中' : op === 'delegate' ? '打开中' : op === 'import' ? '安装中' : '请稍候';
    return `${verb}… <span data-spz-secs="${busyAt}">${secs(busyAt)} 秒</span>`;
  }
  // 卡片区上方的一行动作条：新人必装一键装齐 / 搜全公司官方市场（进度、结果、失败重试、要登录）
  function renderBar() {
    const bar = $('.spz-bar');
    let html = '';
    const q = query.trim();
    if (pack) html = `<span class="spz-spin" aria-hidden="true"></span><span>正在装新人必装 ${Math.min(pack.done + 1, pack.total)}/${pack.total}：${esc(pack.current)}… 已用 <b data-spz-secs="${pack.at}">${secs(pack.at)} 秒</b></span>`;
    else if (q && cloud.enabled) {
      const cs = cloudSearch && cloudSearch.query === q ? cloudSearch : null;
      if (!cs) html = `<span>本机和精选里没有想要的？</span><button type="button" class="spz-btn s p" data-spz="cloud-search">搜全公司官方市场「${esc(q)}」</button><em>回车也能搜</em>`;
      else if (cs.loading) html = `<span class="spz-spin" aria-hidden="true"></span><span>正在搜全公司官方市场「${esc(q)}」… 已用 <b data-spz-secs="${cs.at}">${secs(cs.at)} 秒</b>，通常 2–10 秒</span>`;
      else if (cs.needsLogin) html = `<span>搜全公司官方市场要先登录 w3</span><button type="button" class="spz-btn s p" data-spz="w3-login">登录 w3</button><button type="button" class="spz-btn s" data-spz="w3-manual">手动登录</button>`;
      else if (cs.error && !(cs.items || []).length) html = `<span class="bad">全公司官方市场这次没搜到：${esc(cs.error)}</span><button type="button" class="spz-btn s" data-spz="cloud-search" data-retry="1">重试</button>`;
      else html = `<span>全公司官方市场搜到 ${cs.total || (cs.items || []).length} 个，已并到下面${cs.total > (cs.items || []).length ? `（显示最相关的 ${(cs.items || []).length} 个）` : ''}</span><button type="button" class="spz-btn s" data-spz="cloud-search" data-retry="1">重新搜</button>`;
    } else if (category === 'newcomer' && !q && data) {
      const plan = planNewcomerPack(data.items);
      if (plan.toInstall.length) html = `<button type="button" class="spz-btn s p" data-spz="pack"${busy ? ' disabled' : ''}>一键装齐新人必装（${plan.toInstall.length} 款）</button><span>装进本机已有的全部 AI，已装的自动跳过</span>`;
    }
    bar.hidden = !html;
    if (bar.innerHTML !== html) bar.innerHTML = html;
  }
  const fmtBytes = n => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n || 0} B`);
  function renderAll() {
    if (!page) return;
    page.classList.toggle('spz-has-detail', !!(detail && itemById(detail.id))); // 先定卡片区宽度，再按宽度分页
    renderHead(); renderSide(); renderGrid(); renderDrawer();
  }

  function open() {
    build(); closeOtherPanels(); page.hidden = false; document.body.classList.add('skill-plaza-page-open');
    if (panelWatch) {
      panelWatch.disconnect();
      const panels = PANEL_IDS.map(id => document.getElementById(id)).filter(Boolean);
      visibleAtOpen = new Set(panels.filter(shown).map(el => el.id));
      for (const el of panels) panelWatch.observe(el, { attributes: true, attributeFilter: ['style', 'hidden', 'class'] });
    }
    window.setShellNavActive?.('skill-plaza'); place(); renderAll();
    if (!loading) void load(stale); // 关着时后台导入/移除完成过，就强制重扫
    stale = false;
    $('.spz-search').focus({ preventScroll: true });
  }
  function close() { if (!page || page.hidden) return; panelWatch?.disconnect(); page.hidden = true; detail = null; document.body.classList.remove('skill-plaza-page-open'); }
  // 主进程在后台真正完成导入/移除时发 skill-plaza:changed：开着就强制重扫；正在操作时操作结束会自己重扫；关着就记下，下次打开强制重扫。
  ipcRenderer.on?.('skill-plaza:changed', (_event, info = {}) => {
    const key = info.op + ':' + info.id;
    if (pendingOps.has(key)) {
      // 之前回过「仍在后台进行」的操作真正结束了：按结果更新那一行提示（失败只留一行原因）
      const fromDrawer = pendingOps.get(key); pendingOps.delete(key);
      const reason = String(info.error || '原因未知').replace(/\s*\n\s*/g, '；');
      const line = info.ok ? null : { ok: false, text: '后台没有完成：' + reason };
      if (fromDrawer && detail && detail.id === info.id) detail.note = line;
      else if (line) note = line;
    } else if (busy === key) {
      earlyDone.set(key, info);
      return; // 本页正在做的同步操作自己的通知：操作收尾时会重扫，这里不重复
    }
    if (!isOpen()) { stale = true; return; }
    if (busy || loading) { pendingRefresh = true; renderAll(); return; }
    void load(true);
  });
  return { open, close, isOpen };
}

/** 导入时跳过了依赖目录（#133）：完成提示里补一句，免得以为直接能跑。 */
function importDepsNote(skippedDirs) {
  const names = [...new Set((Array.isArray(skippedDirs) ? skippedDirs : []).map(d => String(d).split('/').pop()).filter(Boolean))];
  return names.length ? `；没有带上 ${names.join('、')} 这类依赖目录，用之前在技能目录里按说明安装一次依赖` : '';
}

module.exports = { createSkillPlazaPage, cardAction, filterItems, sourceNotices, sourceHint, importDepsNote, cardBadge, withCloudResults };
