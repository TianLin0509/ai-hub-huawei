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
const discovery = require('../core/skill-plaza/discovery');
const skillCatalog = require('./skill-catalog');
const { plazaHeadline, superCardBadges, planNewcomerPack, packCaveat } = require('./community-skill-corner');
const CATEGORIES = [['all', '全部'], ...scenes.SCENES.map(s => [s.id === 'installed' ? 'mine' : s.id, `${s.icon} ${s.label}`])];
const SOURCES = { weclaw: '员工助手', local: '本机已装', agentcenter: 'CodeAgent 市场', 'codeagent-expert': 'CodeAgent 专家', remote: '内源精选', community: '社区精选', cloud: '官方市场', curated: '待装员工助手', inner: '内源仓库', 'weclaw-tools': '员工助手插件与 MCP' };
const SOURCE_TAG = { weclaw: '员工助手', local: '本机', agentcenter: 'CodeAgent 市场', 'codeagent-expert': 'CodeAgent 专家', remote: '内源精选', community: '社区精选', cloud: '官方市场', curated: '员工助手', inner: '内源仓库', 'weclaw-tools': '员工助手' };
// 可以从本页移除的来源（装进本机台账的）：员工助手导入、社区精选、内源精选
const REMOVABLE = new Set(['weclaw', 'community', 'remote']);
// 官方市场技能：只有 Hub 记录装过的才给「移除」（列表里带 cloudRemovableId，#3053）。
const canRemove = item => !item.sameNameInstalled && (REMOVABLE.has(item.source) || (['local', 'cloud'].includes(item.source) && !!item.cloudRemovableId));
function removalTargets(item, chosen) {
  if (!canRemove(item)) return [];
  // 同名来源可能装在不同位置，移除只看按钮对应的那份，不能用合并卡的并集。
  const row = item.variants?.find(x => x.id === item.id && x.source === item.source) || item;
  const installed = row.installedIn || [];
  const owned = row.removableIn || (REMOVABLE.has(row.source) ? installed : []);
  return [...new Set(owned.filter(id => (!chosen || chosen === id) && (!installed.length || installed.includes(id))))];
}
const USE = { ok: ['g', '直接用'], fix: ['g', '自动转换'], delegate: ['b', '交员工助手执行'], installed: ['n', '已装'], unavailable: ['n', '需员工助手'] };
// 别的整页面板：body 上的类名，以及只改自己显隐的面板节点。
const OTHER_OPEN = /-page-open$|^(rules|hub-workspace|accounts|capabilities|web-session|web-roundtable)-open$/;
const PANEL_IDS = ['writing-panel', 'xresearch-panel', 'study-panel', 'progress-panel', 'cloud-page', 'team-page', 'avatar-page', 'weclaw-page', 'qingzhou-page', 'account-page', 'codeagent-accounts-page', 'rules-panel', 'wireless-panel', 'meeting-room-panel'];
// 对照表第一列：头字段名换成中文，界面不出现字段代号。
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

const needsEmployeeSync = it => it.source === 'curated' && it.use === 'unavailable';
/** 卡片上那颗按钮：随档位与来源变（纯函数，单测用）。 */
function cardAction(item) {
  if (needsEmployeeSync(item)) return { op: 'detail', label: '如何获取' };
  if (item.use === 'installed') return canRemove(item) ? { op: 'remove', label: '移除' } : item.source === 'codeagent-expert' ? { op: 'detail', label: '详情' } : { op: 'manage', label: '管理' };
  if (item.source === 'inner') {
    if (item.use !== 'ok') return { op: 'detail', label: '查看要求' };
    return { op: 'import', label: item.packageCheck === 'pending' ? '检查并安装' : '一键安装', primary: true };
  }
  if (item.use === 'ok') return { op: 'import', label: item.source === 'cloud' ? '一键安装' : '导入', primary: true };
  // 需要转换格式的员工助手技能（12-21 起）：和普通技能一样直接导入，格式转换在导入时自动做完，不再预览、不要确认。
  if (item.use === 'fix') return { op: 'import', label: '导入', primary: true };
  if (item.use === 'delegate') return { op: 'delegate', label: '委托' };
  return { op: 'detail', label: '详情' };
}
const popText = n => { const v = Number(n) || 0; return v >= 10000 ? `${(v / 10000).toFixed(1).replace(/\.0$/, '')}w` : v >= 1000 ? `${(v / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(v); };
function useLabel(item) {
  if (item.use === 'unavailable' && ['inner', 'cloud', 'weclaw-tools'].includes(item.source)) return '仅供查阅';
  if (item.use === 'installed' && canRemove(item)) return '已导入';
  if (item.source === 'codeagent-expert') return item.use === 'installed' ? '各家已装' : 'CodeAgent 自带';
  return USE[item.use]?.[1] || '';
}
/** 卡片和详情共用同一个标记，认证优先于推荐。 */
function cardBadge(item) {
  const b = superCardBadges(item).filter(x => x.cls !== 'hot');
  return b.find(x => x.cls === 'cert') || b[0] || null;
}
/** 搜全公司的结果并到本地结果后面：同 id、同名不重复（纯函数，单测用）。 */
function withCloudResults(list, cloudItems, all = []) {
  const keyOf = it => itemKind(it) + ':' + scenes.itemNameKey(it);
  const have = new Set((list || []).map(it => it.id));
  const names = new Set((list || []).map(keyOf));
  // 刚装好的：全量清单里同名已装，就按已装显示（官方市场搜索结果不会自己刷新）
  const installedList = (all || []).filter(it => it && it.use === 'installed');
  const installed = new Map(installedList.map(it => [keyOf(it), it]));
  // 本机卡的技能名和目录名可能不同：按官方移除标记（= 官方编号）也认成同一个（#3053 复核）
  for (const it of installedList) if (it.cloudRemovableId) installed.set('id:' + it.cloudRemovableId, it);
  // 同名已装那张卡带着官方技能的移除标记（#3053）：搜索结果卡也带上，才会出现「移除」
  const mark = (it, local) => (local?.cloudRemovableId && !it.cloudRemovableId ? { cloudRemovableId: local.cloudRemovableId, removableIn: local.removableIn, installedIn: local.installedIn } : {});
  return [...(list || []), ...(cloudItems || []).filter(it => it && !have.has(it.id) && !names.has(keyOf(it)))
    .map(it => { const local = installed.get(keyOf(it)) || installed.get('id:' + it.id); return local && it.use !== 'installed' ? { ...it, use: 'installed', ...mark(it, local) } : local ? { ...it, ...mark(it, local) } : it; })];
}

/** 按分类、来源勾选、搜索词筛（纯函数，单测用）。 */
function filterItems(items, { category = 'all', sources = null, query = '' } = {}) {
  return discovery.search(items || [], query, it => (!sources || sources.has(it.source))
    && (category === 'all' || (category === 'mine' ? it.use === 'installed' : category === 'newcomer' ? !!it.newcomer : (it.scene === category || it.category === category))));
}

const searchText = discovery.textOf;

const types = { all: '全部', skill: '技能', mcp: 'MCP 连接器', extension: '扩展', cli: '命令行', 'dsh-plugin': 'DSH 插件' };
// [短名, 全名, 图标]：卡片上画各家 Agent 的真实图标（12-21 起，替代 CA / CC / D / CX 字母），悬停显示「可用于 全名」。
// DSH 是 DeepSeek 命令行 Agent，和启动中心一样用 DeepSeek 图标；Codex / pi 这一档用 Codex 图标。
const tools = { codeagent: ['CA', 'CodeAgent', 'codeagent'], claude: ['CC', 'Claude Code', 'claude'], dsh: ['D', 'DSH', 'deepseek'], agents: ['CX', 'Codex / pi', 'codex'] };
/** 卡片上的一枚 Agent 图标（纯函数，单测用）。ready=false：本机还没装好（DSH），图标变淡、提示怎么装。 */
function toolBadge(k, ready = true) {
  const tip = ready ? '可用于 ' + tools[k][1] : '可用于 ' + tools[k][1] + '（本机还没装好：请先在启动中心安装或修复 DSH，再重新扫描）';
  return '<span class="spz-tool ai-logo logo-' + tools[k][2] + (ready ? '' : ' off') + '" role="img" title="' + tip + '" aria-label="' + tip + '"></span>';
}
const itemKind = scenes.assetKind;
function compatible(it, targets) {
  if (discovery.isDshPlugin(it)) return ['dsh'];
  if (it.use === 'unavailable' || it.use === 'delegate') return [];
  if (it.use === 'installed' && it.installedIn?.length) return Object.keys(tools).filter(k => it.installedIn.includes(k));
  if (it.source === 'agentcenter') return ['codeagent'];
  if (it.source === 'cloud' && itemKind(it) !== 'skill') return ['codeagent', 'claude'];
  if (itemKind(it) !== 'skill') return [];
  return Object.keys(tools);
}

// 同名合并保留原来的各条来源。切换工具时，已装在别处的技能仍可补到当前工具。
// 只对支持定向安装的来源开放补装；本机条目不作为可复制的安装包。
function projectCard(item, enabled, target, installedOnly = false) {
  if (!installedOnly && !item.variants && !target) return !enabled || enabled.has(item.source) ? item : null;
  const rows = item.variants || [item];
  const choices = [];
  for (const row of rows) {
    if (enabled && !enabled.has(row.source)) continue;
    if (installedOnly) {
      if (!discovery.matchesSource(row, 'local') || (target && !row.installedIn.includes(target))) continue;
      choices.push(row.use === 'installed' ? row : { ...row, use: 'installed' });
      continue;
    }
    if (!target) { choices.push(row); continue; }
    if (row.installedIn?.includes(target)) {
      choices.push(row.use === 'installed' ? row : { ...row, use: 'installed' });
      continue;
    }
    if (row.source === 'local' && row.installedIn?.length) continue;
    if (row.source === 'agentcenter' && target !== 'codeagent') continue;
    if (row.source === 'cloud' && itemKind(row) !== 'skill' && !['codeagent', 'claude'].includes(target)) continue;
    if (row.use === 'installed' && ['weclaw', 'cloud', 'remote'].includes(row.source))
      choices.push({ ...row, use: row.resumeUse || 'ok' });
    else choices.push(row);
  }
  if (!choices.length) return null;
  if (rows.length === 1 && choices[0] === item) return item;
  const result = rows.length === 1 ? choices[0] : scenes.mergeByName(choices)[0];
  if (item.use === 'installed' && (!target || item.installedIn?.includes(target)) && result.use !== 'installed')
    return { ...result, use: 'installed', installedIn: item.installedIn, sameNameInstalled: true };
  return result;
}
function choicesFor(item, targets, target) {
  const compatibleIds = compatible(item);
  return skillCatalog.defaultTargets(targets, item)
    .filter(id => (!target || id === target) && (item.source !== 'cloud' || compatibleIds.includes(id)));
}
function canInstall(item, targets, target) {
  return (item.use === 'ok' || item.use === 'fix') && item.packageCheck !== 'pending'
    && choicesFor(item, targets, target).some(id => !item.installedIn?.includes(id));
}
function installScope(item, installed) {
  const written = new Set(installed.map(x => x.target));
  const allowed = compatible(item);
  const clients = ['codeagent', 'claude', 'dsh'];
  if (written.has('agents') || item.installedIn?.includes('agents')) clients.push('agents');
  return clients.map(k => tools[k][1] + ' ' + (written.has(k) ? '未验证' : item.installedIn?.includes(k) ? '已装' : allowed.includes(k) ? '本次未装' : '不支持')).join('　');
}
function installedSummary(item, installed) {
  const written = new Set(installed.map(x => x.target));
  const name = k => tools[k]?.[1] || k;
  const earlier = [...new Set(item.installedIn || [])].filter(k => !written.has(k));
  const other = earlier.length ? earlier.map(name).join('、') + ' 已有同名技能。' : '';
  const alias = installed.find(x => x.target === 'dsh')?.dshName;
  return '已装到 ' + [...written].map(name).join('、') + '。' + other + (alias ? 'DSH 名称已适配为 ' + alias + '。' : '') + '请在新会话验证。';
}
function marketCount(cloud, shown) {
  const list = '当前列表 ' + shown.toLocaleString('zh-CN') + ' 项';
  // 目录读取成功也可能只有空缓存。列表还含本机、内置和其他来源，不能当成官方总量。
  if (cloud.complete) {
    if (cloud.loaded && !cloud.loading && cloud.items?.length === 0) return '未读到官方条目 · ' + list;
    return (cloud.stale ? '上次同步 · ' : '') + list;
  }
  const total = Number(cloud.stats?.assetCount);
  const where = cloud.stale || cloud.error || cloud.needsLogin ? '上次官方统计' : '官方市场';
  return (Number.isSafeInteger(total) && total > 0 ? where + ' ' + total.toLocaleString('zh-CN') + ' 项　·　' : '') + list;
}
function createSkillPlazaPage({ document, window, ipcRenderer, companyMarket = false, closeOtherPanels = () => {}, showMessage = () => {} }) {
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
  let detail = null; // { id, error, targets:Set, note:{ok,text} }
  let note = null; // 页首一行提示 { ok, text }
  let active = null;
  let scanFinished = Promise.resolve();
  let openSeq = 0; // 第几次打开：登录等结果时关过再开，就不接着旧的搜索
  let modern = companyMarket, type = 'all', tool = '', sourcesOpen = false, readyOnly = false;
  let querySource = '';
  const outcomes = new Map();
  // 同一页在同步目录、调整窗口时会反复重画。按钮没变就留在原处，避免鼠标按下后丢失点击和键盘焦点。
  const rendered = new WeakMap();
  function updateContent(node, html) {
    if (rendered.get(node) === html) return;
    node.innerHTML = html;
    rendered.set(node, html);
  }
  if (companyMarket) {
    try { modern = window.localStorage.getItem('hubSkillMarket') !== 'legacy'; } catch {}
    if (modern) category = 'all';
    // renderer.js 在设置弹窗的 HTML 之前执行，等开关所在的节点解析完再绑定。
    const bindPreference = () => {
      const preference = document.getElementById?.('cfg-skill-market');
      if (!preference) return;
      document.getElementById('cfg-skill-market-field').hidden = false;
      preference.checked = modern;
      preference.addEventListener('change', () => {
        modern = preference.checked;
        try { window.localStorage.setItem('hubSkillMarket', modern ? 'new' : 'legacy'); }
        catch { showMessage('已切换，本次无法保留设置'); }
        tool = ''; querySource = modern ? discovery.parseQuery(query).source : ''; type = 'all'; readyOnly = false; pageNo = 0; cloudSearch = null;
        if (page) { $('.spz-tools').value = ''; project(); renderAll(); }
      });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindPreference, { once: true });
    else bindPreference();
  }
  const isOpen = () => !!page && !page.hidden;
  const $ = sel => page.querySelector(sel);
  const call = async (op, payload) => {
    const r = await ipcRenderer.invoke('skill-plaza:' + op, payload);
    if (!r || r.ok === false) throw new Error(r?.error || '没有成功');
    return r.data;
  };
  const nameKey = it => itemKind(it) + ':' + scenes.itemNameKey(it);
  function outcomeFor(item) {
    const direct = outcomes.get(item.id) || item.mergedIds?.map(k => outcomes.get(k)).find(Boolean);
    if (direct && tool && direct.targets?.length && !direct.targets.includes(tool)) return null;
    if (direct || item.source !== 'local') return direct;
    // 搜索结果不在首页清单里，重扫后本机条目没有 mergedIds 可循。
    return Array.from(outcomes.values()).reverse().find(r => ['cloud', 'inner'].includes(r.item.source)
      && (!tool || !r.targets?.length || r.targets.includes(tool)) && nameKey(r.item) === nameKey(item));
  }
  // 搜全公司的结果卡：刚装好时全量清单里已有同名已装，详情里也按已装显示
  const itemById = id => {
    const hit = data?.items?.find(it => it.id === id);
    if (hit) return hit;
    const origin = outcomes.get(id)?.item;
    if (origin?.source === 'cloud') {
      const local = data?.items?.find(it => it.mergedIds?.includes(id) || (it.source === 'local' && nameKey(it) === nameKey(origin)));
      if (local) return { ...origin, use: local.use, installedIn: local.installedIn, ...(local.cloudRemovableId ? { cloudRemovableId: local.cloudRemovableId, removableIn: local.removableIn } : {}) };
    }
    const cs = cloudSearch?.items?.find(it => it.id === id);
    if (!cs) return null;
    const same = data?.items?.find(it => it.use === 'installed' && (nameKey(it) === nameKey(cs) || it.cloudRemovableId === cs.id));
    if (!same) return cs;
    return { ...cs, use: 'installed', installedIn: same.installedIn, removableIn: same.removableIn, ...(same.cloudRemovableId ? { cloudRemovableId: same.cloudRemovableId } : {}) };
  };
  // inner：内源仓库索引；weclawTools：员工助手本机插件与 MCP（12-21 m111 第三源，只展示名称）
  let inner = [], weclawTools = [], generation = 0, scanId = 0;
  function project() {
    if (!data?.allItems) return;
    const items = [];
    const installedOnly = querySource === 'local';
    const allowed = querySource && !installedOnly && enabled ? new Set([...enabled].filter(source => discovery.matchesSource({ source }, querySource))) : enabled;
    for (const original of data.allItems) {
      const item = projectCard(original, allowed, modern ? tool : '', installedOnly);
      if (!item) continue;
      if (item !== original) item.searchText = searchText(item);
      items.push(item);
    }
    data.items = items;
  }
  const rebuild = () => {
    if (!data) return;
    const allItems = skillCatalog.buildItems({ ...raw, cloudItems: cloud.items.concat(inner, weclawTools) });
    const counts = {};
    for (const it of allItems) {
      const sources = it.variants ? new Set(it.variants.map(v => v.source)) : [it.source];
      for (const source of sources) counts[source] = (counts[source] || 0) + 1;
      it.searchText = searchText(it);
    }
    data = { ...data, items: allItems, allItems, counts };
    if (tool || querySource || (enabled && enabled.size < Object.keys(SOURCES).length)) project(); else data.items = allItems;
  };

  async function load(refresh = false, reloadMarket = false) {
    if (loading) { if (refresh) pendingRefresh = true; return scanFinished; }
    let signalScanDone;
    scanFinished = new Promise(resolve => { signalScanDone = resolve; });
    if (refresh) pendingRefresh = false; // 这次强制重扫已覆盖之前记下的补刷
    loading = true;
    // 公司版：本机扫描慢时也先出市场目录（含旧缓存），不等扫描完（首屏 2 秒，审查 P1）
    if (companyMarket && !data) {
      enabled ||= new Set(Object.keys(SOURCES)); // 侧栏、列表马上要画，来源勾选得先有（重审 P0：为空会让首次打开直接报错）
      data = { items: [], targets: [], provisional: true }; cloud.enabled = true; rebuild();
    }
    renderHead(); renderAll();
    if (companyMarket && data?.provisional && !cloud.loaded && !cloud.loading) void loadCloud();
    try {
      // 与社区 Skill 角同一份取数：本机各路 + 内源精选并行读，一路失败不挡另一路
      const seq = ++scanId;
      let community = raw.commCat;
      const cat = await skillCatalog.fetchCatalog(ipcRenderer, { force: refresh, onCommunity: result => {
        if (seq !== scanId || !result) return;
        community = result;
        if (!loading && isOpen()) { raw.commCat = result; rebuild(); renderAll(); }
      } });
      if (!cat.plazaList) throw new Error(cat.error || '没有成功');
      raw = { plazaList: cat.plazaList, commCat: community };
      cloud.enabled = cat.cloudEnabled;
      // 同名多源合并成 1 张卡（本机已装 / 员工助手 / 内源精选 / CodeAgent 市场 / 官方市场），按精选与热度排序
      data = { ...cat.plazaList, items: [] }; rebuild();
      // 开箱即用：默认「新人必装」这一类是空的（公开版没有官方市场、也没装员工助手），首屏改看「全部」，不给一屏空白
      if (!pickedCategory && category === 'newcomer' && !filterItems(data.items, { category: 'newcomer' }).length) category = 'all';
      if (!enabled) enabled = new Set(Object.keys(SOURCES));
      loadError = '';
      if (detail && !itemById(detail.id)) detail = null;
    } catch (e) { loadError = e.message; if (data?.provisional) note = { ok: false, text: '读不到本机技能清单：' + e.message }; }
    loading = false; signalScanDone();
    if (note?.waiting) note = null;
    if (detail?.note?.waiting) detail.note = null;
    renderAll();
    if (isOpen() && data && cloud.enabled && (!cloud.loaded || reloadMarket)) void loadCloud(reloadMarket);
    if (detail) void loadPreview(detail.id, true);
    if (pendingRefresh && !busy) { pendingRefresh = false; void load(true); }
  }

  const sum = fields => Object.values(fields || {}).reduce((a, b) => a + b, 0);
  ipcRenderer.on?.('skill-plaza:catalog-progress', (_, { request, source, data: part }) => {
    if (!isOpen() || request !== generation) return;
    if (source === 'official') {
      cloud.stats = part.stats || cloud.stats;
      cloud.progress = sum(part.counts) + ' / ' + sum(part.totals);
      if (part.cached) { cloud.stale = true; cloud.complete = true; }
    }
    if (part.items) {
      if (source === 'inner') inner = part.items;
      else cloud.items = part.items;
      rebuild(); renderAll();
    } else renderBar();
  });

  // 「登录 w3」：等登录真正有结果（成功、失败或超时）再重读目录；立即重读会撞上「正在登录 w3」（审查 P1）
  function waitW3Login() {
    return new Promise(resolve => {
      const pending = st => !st || ['logging-in', 'checking', 'unknown'].includes(st.state);
      let timer = null;
      const finish = () => { clearTimeout(timer); ipcRenderer.removeListener?.('w3-login:state', onState); resolve(); };
      const onState = (_e, st) => { if (!pending(st)) finish(); };
      timer = setTimeout(finish, 320000); // 主进程登录上限 5 分钟，略长一点
      ipcRenderer.on?.('w3-login:state', onState);
      ipcRenderer.invoke('w3-login:login').then(r => { if (!r || r.enabled === false || r.ok === false || !pending(r)) finish(); }, finish);
    });
  }

  // 登录有结果后重读目录；关了页面就不再读，搜索词没改过才接着搜（没提交的新词不代用户提交）
  const loginStart = () => ({ asked: query.trim(), search: cloudSearch, opened: openSeq });
  async function reloadAfterLogin(from) {
    if (!isOpen()) return;
    // 登录期间用户自己又搜了别的：那份结果留着
    await loadCloud(true, !!cloudSearch && cloudSearch !== from.search);
    if (!isOpen()) return;
    if (from.opened === openSeq && !cloudSearch && from.asked && query.trim() === from.asked) void runCloudSearch(); else renderGrid();
  }

  async function loadCloud(force = false, keepSearch = false) {
    if (!isOpen() || !cloud.enabled || (cloud.loading && !force)) return;
    if (companyMarket) {
      const request = ++generation;
      if (force && !keepSearch) cloudSearch = null;
      cloud = { ...cloud, loading: true, progress: '', error: '', needsLogin: false, stale: false };
      renderBar();
      const scanned = scanFinished;
      const read = source => ipcRenderer.invoke('skill-plaza:catalog', { source, request, refresh: force })
        .catch(() => ({ error: '目录未能更新' }));
      const SOURCE_LIST = ['official', 'inner', 'weclaw'];
      let remaining = SOURCE_LIST.length;
      const results = {};
      await Promise.all(SOURCE_LIST.map(async source => {
        // 员工助手目录要用本机扫描探测到的安装位置，等扫描完再读，否则首次打开漏掉安装包自带的插件和 MCP；另两路立即读缓存
        if (source === 'weclaw') {
          await scanned;
          if (request !== generation || !isOpen()) return;
        }
        const result = await read(source);
        if (request !== generation || !isOpen()) return;
        results[source] = result;
        if (source === 'inner') {
          if (result.items) inner = result.items;
        } else if (source === 'weclaw') {
          if (result.items) weclawTools = result.items;
        } else {
          cloud.items = result.items || cloud.items;
          cloud.stats = result.stats || cloud.stats;
          cloud.complete = !!result.ok || cloud.complete;
          cloud.progress = '正在读取内源仓库';
        }
        cloud.loading = --remaining > 0;
        cloud.loaded = !cloud.loading;
        cloud.stale = Object.values(results).some(d => d.error || d.stale);
        cloud.needsLogin = Object.values(results).some(d => d.needsLogin);
        cloud.error = Object.entries(results).filter(([, d]) => d.error)
          .map(([k, d]) => ({ official: '官方市场', inner: '内源仓库', weclaw: '员工助手插件' }[k] || k) + d.error).join('，');
        if (result.items) rebuild();
        renderAll();
      }));
      return;
    }
    cloud.loading = true; renderHead();
    const d = await skillCatalog.fetchCloudOverview(ipcRenderer, { force });
    cloud = { ...cloud, loading: false, loaded: true, stats: d.stats || cloud.stats, items: d.items.length || !d.error ? d.items : cloud.items, needsLogin: d.needsLogin, stale: d.stale, error: d.error };
    rebuild(); renderAll();
  }
  function canSearchCloud() {
    const parsed = discovery.parseQuery(query);
    return !modern || (enabled?.has('cloud') && type !== 'dsh-plugin' && !(tool === 'dsh' && parsed.kind === 'extension') && (!parsed.source || parsed.source === 'cloud'));
  }
  async function runCloudSearch(retry = false, append = false) {
    const q = query.trim();
    if ((!q && !modern) || !canSearchCloud() || !cloud.enabled || cloudSearch?.loading) return;
    if (modern && ['newcomer', 'mine'].includes(category)) { category = 'all'; pageNo = 0; renderAll(); }
    if (!retry && !append && cloudSearch?.query === q && cloudSearch.items) return;
    const before = append && cloudSearch?.query === q ? cloudSearch : null;
    const request = { ...before, query: q, loading: true, at: Date.now(), error: '', last: before?.last || 0 };
    cloudSearch = request;
    armTicker(); renderGrid();
    try {
      // 连接器只支持本地过滤。一次明确搜索至多读三页，已有匹配、切换页面或出错就停。
      for (let attempt = 0; attempt < 3; attempt++) {
        const num = request.last + 1, scope = request.nextScope || 'all';
        const parsed = modern ? discovery.parseQuery(q) : null;
        const d = await skillCatalog.searchCloud(ipcRenderer, parsed ? parsed.remote : q, { page: num, scope, browse: !q });
        if (cloudSearch !== request) return;
        const candidates = parsed?.kind ? d.items.filter(it => itemKind(it) === parsed.kind) : d.items;
        const items = [...new Map([...(request.items || []), ...candidates].map(it => [it.id, it])).values()];
        const added = items.length - (request.items?.length || 0);
        Object.assign(request, d, { items, last: d.error ? num - 1 : num, pages: Math.max(request.pages || 0, d.pages || 0),
          nextScope: d.error ? scope : d.nextScope });
        if (!modern || !isOpen() || !q || d.error || d.needsLogin || !d.nextScope || added > 0) break;
        renderGrid();
      }
    } catch (e) { if (cloudSearch === request) { request.error = e.message; request.nextScope ||= 'all'; } }
    if (cloudSearch === request) { request.loading = false; renderAll(); }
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
  // 每次安装只关联发起它的请求，关页、搜索和翻页均不打断操作。
  ipcRenderer.on?.('skill-plaza:progress', (_event, info) => {
    if (!active || info?.requestId !== active.requestId || active.stopping) return;
    active.step = info.step;
    active.estimate = info.estimate;
    renderNote();
    if (modern) renderGrid();
  });
  async function trackedInstall(item, options) {
    const requestId = Array.from(window.crypto.getRandomValues(new Uint32Array(4))).join('-');
    active = { id: item.id, cloudKey: item.source === 'cloud' ? nameKey(item) : '', requestId, title: skillCatalog.skillTitle(item), step: '正在准备安装', estimate: 10, at: Date.now() };
    note = null;
    renderAll();
    let timer;
    try {
      return await Promise.race([
        skillCatalog.installSkill(ipcRenderer, item, { ...options, requestId }),
        new Promise((_, reject) => {
          timer = window.setTimeout(() => {
            void ipcRenderer.invoke('skill-plaza:cancel', { requestId }).catch(() => {});
            reject(new Error('安装超时，未确认最终状态，请重新扫描后再试'));
          }, 19 * 60 * 1000);
        }),
      ]);
    } finally {
      window.clearTimeout(timer);
      active = null;
    }
  }
  function renderNote() {
    const el = $('.spz-note');
    el.hidden = !active && !note;
    el.className = 'spz-note' + (active ? ' running' : note && !note.ok ? ' bad' : '');
    el.setAttribute('role', 'status');
    const btn = (op, label, disabled = false) => `<button type="button" class="spz-btn s" data-spz="${op}"${disabled ? ' disabled' : ''}>${label}</button>`;
    if (active) {
      const step = active.stopping ? '正在取消，等待当前写入安全结束' : active.step;
      el.title = active.title + ' · ' + step;
      el.innerHTML = `<span>${esc(el.title)} · 已用 <b data-spz-secs="${active.at}">${secs(active.at)} 秒</b> · 本步预计约 ${esc(active.estimate)} 秒</span>`
        + btn('background', '放后台') + btn('cancel', '取消', active.stopping);
      return;
    }
    el.title = note?.text || '';
    el.innerHTML = note ? '<span>' + esc(note.text) + '</span>'
      + (note.launch ? btn('try-session', '打开启动中心', !!busy) : '')
      + (note.login ? btn('market-login', '去登录', !!busy) : '')
      + (note.innerLogin ? btn('w3-login', '登录公司内源', !!busy) : '')
      + (note.retry ? btn('retry', '重试', !!busy) : '')
      + (note.guide ? btn('reason', '查看原文') + btn('guide', '手动安装指引') : '')
      + btn('dismiss', '关闭') : '';
  }
  function showInstallInfo(text) {
    const dialog = document.createElement('dialog');
    dialog.className = 'spz-info';
    const body = document.createElement('p'); body.textContent = text;
    const end = document.createElement('button'); end.className = 'spz-btn'; end.textContent = '关闭';
    end.onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    dialog.append(body, end); page.append(dialog); dialog.showModal();
  }
  function guideFor(item) {
    if (item.source === 'cloud') return '在官方市场搜索「' + (item.cloudId || item.name) + '」，打开详情并按安装说明选择目标工具。需要登录时先完成官方登录。已有配置请先备份，再确认更新。安装后新开会话验证。';
    if (item.source === 'agentcenter') return '在 CodeAgent 的技能管理中搜索「' + item.name + '」，按提示添加后新建会话。';
    if (item.source === 'inner') return '在详情里点「查看内源仓库」，核对登录权限、附件和安装要求。若目录有变化，重新扫描再试。';
    return '打开「' + skillCatalog.skillTitle(item) + '」详情，检查来源、使用限制和目标工具。到原始来源核对安装说明，保留同名文件并检查写入权限，然后重新扫描。';
  }
  // 本机扫描没完成时，市场卡先给看不给装：不知道哪些已装、能装到哪，会重复装或漏装（重审 P1）
  // 只有本机已装这一路没读到时：批量装先拦下；用户点名单装的照旧放行，免得本机读取一直出错就再也装不了
  // 扫描进行中点了安装：先说在等什么，扫完自动接着装（不让用户再点一次）；等的期间按钮置灰，防重复点
  async function afterScan(fromDrawer = false) {
    if (!loading) return true;
    const mark = busy = 'scan-wait'; renderAll();
    setNote({ ok: true, waiting: true, text: '正在核对本机已装的技能，核对完自动开始安装' }, fromDrawer);
    while (loading) await scanFinished;
    if (busy === mark) busy = '';
    if (note?.waiting) note = null;
    if (detail?.note?.waiting) detail.note = null;
    renderAll();
    return true;
  }
  function scanPending(fromDrawer = false, batch = false) {
    if (data?.provisional || (batch && (loadError || data?.sources?.local?.error))) setNote({ ok: false, text: '没读到本机技能清单，点「重新扫描」成功后再安装' }, fromDrawer);
    else return false;
    return true;
  }
  function packPlan() {
    if (!modern) return planNewcomerPack(data.items);
    return planNewcomerPack(data.items.filter(it => enabled.has(it.source) && matchesMarket(it)
      && (!tool || it.use === 'installed' || choicesFor(it, data.targets, tool).length)));
  }
  async function installPack() {
    if (busy || pack || !data) return;
    await afterScan();
    if (busy || pack || scanPending(false, true)) return;
    const plan = packPlan();
    const selected = modern ? tool : '';
    const packItems = new Map(plan.toInstall.map(id => [id, itemById(id)]));
    if (!plan.toInstall.length) { setNote({ ok: true, text: plan.already.length ? '新人必装已经装齐了' : '这台电脑暂时没有能一键装的新人必装技能' }, false); return; }
    pack = { total: plan.toInstall.length, done: 0, current: '', at: Date.now() };
    busy = 'pack'; busyAt = Date.now(); armTicker(); note = null; renderAll();
    let ok = 0; const failed = [], done = [];
    const installNext = skillCatalog.createPackInstaller((item, options) => {
      const targets = choicesFor(item, data.targets, selected);
      if (selected && !targets.length) throw Error('安装位置变化，请重新扫描');
      return trackedInstall(item, { ...options, targets });
    });
    try {
      for (const id of plan.toInstall) {
        const it = packItems.get(id);
        pack.current = it ? (it.friendlyTitle || it.displayName || it.name) : id; renderGrid();
        if (it && it.use !== 'installed') {
          try {
            const r = await installNext(it);
            if (r.ok && !r.pending && !r.skipped?.length) { ok += 1; done.push({ ...it, compat: r.compat }); } else failed.push(`${pack.current}：${r.text || '没装上'}`);
          } catch (e) { failed.push(`${pack.current}：${e.message || '没装上'}`); }
        }
        pack.done += 1;
        if (pack.stopping) break;
      }
      const rest = pack.total - pack.done;
      note = { ok: !failed.length && !rest, text: `新人必装已装好 ${ok} 款` + packCaveat(done) + (rest ? `，已停止，剩余 ${rest} 款未安装` : '')
        + (failed.length ? `，${failed.length} 款未完整安装：${failed.join('；')}` : ''),
        ...(failed.length ? { retry: { op: 'pack' }, guide: '请逐个打开未完成的条目，按来源和目标工具检查安装条件。' } : {}) };
    } finally {
      pack = null;
      if (!isOpen() && note) showMessage(note.text);
      try { await refreshAfterInstall(); } finally { busy = ''; renderAll(); }
    }
  }

  async function refreshAfterInstall() {
    // 先亮出终态，重扫期间保持禁用，防止用旧状态再次发起安装。
    if (loading) await scanFinished;
    await load(true);
  }

  async function loadPreview(id, keep = false) {
    const item = itemById(id); if (!item) return;
    if (!keep || !detail || detail.id !== id) {
      const chosen = choicesFor(item, data.targets, modern ? tool : '');
      detail = { id, error: '', targets: new Set(chosen), note: null };
    }
    const source = attachmentSource(item);
    detail.attachments = source ? { id: source.id, files: [] } : null;
    if (source) void fileAction('list');
    else renderDrawer();
  }

  // 只使用扫描结果里的已安装项。合并卡和官方搜索结果都可能保留来源自己的编号。
  function attachmentSource(item) {
    if (itemKind(item) !== 'skill' || item.use !== 'installed') return null;
    const ids = new Set([item.id, ...(item.mergedIds || [])]);
    const rows = (raw.plazaList?.items || []).filter(x => x.use === 'installed' &&
      (x.source === 'local' || x.source === 'community' || x.source === 'weclaw'));
    return rows.find(x => ids.has(x.id)) || (item.source === 'cloud' && rows.find(x => nameKey(x) === nameKey(item)));
  }

  async function fileAction(action, index) {
    const a = detail?.attachments;
    if (!a || a.pending) return;
    const name = a.files[index];
    a.pending = action; a.error = ''; a.notice = '';
    renderDrawer();
    let timer;
    try {
      const result = await Promise.race([call('attachments', { id: a.id, action, name }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error('读取超时，请重试。')), 10000); })]);
      if (result.error) throw Error(result.error);
      if (action === 'list') {
        a.files = result.files; a.partial = result.partial; a.preview = null;
      } else if (action === 'read') a.preview = { name, ...result };
      else a.notice = '已打开文件夹';
    } catch {
      a.error = action === 'folder' ? '打开失败，请检查文件夹权限后重试。' : '无法读取，文件可能已移动或没有访问权限。';
    } finally {
      clearTimeout(timer);
      a.pending = '';
      if (detail?.attachments === a) renderDrawer();
    }
  }

  function fileSection(a) {
    if (!a) return '';
    const button = (op, label) => `<button type="button" class="spz-btn s" data-spz="file-${op}"${a.pending ? ' disabled' : ''}>${label}</button>`;
    const p = a.preview;
    const title = a.pending === 'list' ? '正在读取附带文件…' : a.files.length ? '附带文件 · ' + a.files.length : '技能目录';
    const folder = button('folder', a.pending === 'folder' ? '正在打开…' : '打开文件夹');
    let html = `<div class="spz-file-head"><h3>${title}</h3>${folder}</div>`;
    if (a.error) html += `<div class="spz-line bad" role="alert">${esc(a.error)}${button('reload', '刷新列表')}</div>`;
    if (a.notice || a.pending === 'read') html += `<p class="spz-muted" role="status">${a.notice || '正在读取文件…'}</p>`;
    if (p) {
      const content = p.image ? `<img src="${esc(p.image)}" alt="${esc(p.name)}">` :
        p.hint ? `<p>${esc(p.hint)}</p>` : `<pre>${esc(p.text || '空文件')}</pre>`;
      return html + `<div class="spz-file-preview">${button('back', '返回列表')} <bdi>${esc(p.name)}</bdi>${content}</div>`;
    }
    html += a.files.slice(0, a.expanded ? undefined : 3).map((name, i) =>
      `<button type="button" class="spz-file-row" data-spz="file-read" data-index="${i}" title="${esc(name)}"${a.pending ? ' disabled' : ''}><bdi>${esc(name)}</bdi><span>查看</span></button>`
    ).join('');
    if (a.files.length > 3) html += button('more', a.expanded ? '收起' : '还有 ' + (a.files.length - 3) + ' 个文件');
    if (a.partial) html += '<p class="spz-muted">仅显示部分文件，可打开文件夹查看。</p>';
    return html;
  }

  const lineFor = (op, item, r) => {
    // 主进程等不及就先回「仍在后台进行」，真正完成时发 skill-plaza:changed，页面自己刷新。
    if (r?.pending) return { ok: true, text: r.text || r.message || '仍在后台进行，完成后页面会自动刷新' };
    if (op === 'import') {
      if (item.source === 'cloud' || r?.kind) return { ok: !!r?.ok && !r.skipped?.length, text: r?.text || '没装上' };
      const done = (r?.installed || []).map(x => targetLabel(x.target) + (x.dshName ? '（适配为 ' + x.dshName + '）' : ''));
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

  function confirmRemoval(item, targets) {
    return new Promise(resolve => {
      const dialog = document.createElement('dialog');
      dialog.className = 'spz-info spz-remove';
      dialog.setAttribute('aria-label', '确认移除技能');
      const body = document.createElement('p');
      body.textContent = '从 ' + targets.map(targetLabel).join('、') + ' 移除「' + skillCatalog.skillTitle(item)
        + '」？\n将删除这些位置的技能目录及其中的修改。';
      if (targets.includes('codeagent')) body.textContent += '\n号池中完全相同的副本将移到备份区，改过的副本保留。';
      const actions = document.createElement('div');
      actions.className = 'spz-remove-actions';
      const cancel = document.createElement('button'), remove = document.createElement('button');
      cancel.className = remove.className = 'spz-btn';
      cancel.type = remove.type = 'button';
      cancel.textContent = '取消'; remove.textContent = '确认移除';
      cancel.autofocus = true; remove.dataset.confirmRemove = '1';
      cancel.onclick = () => dialog.close();
      remove.onclick = () => dialog.close('remove');
      dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue === 'remove'); };
      actions.append(cancel, remove); dialog.append(body, actions); page.append(dialog); dialog.showModal();
    });
  }

  async function act(op, id, fromDrawer = false, retry = false) {
    const previous = retry && op === 'import' ? outcomes.get(id) : null;
    const item = previous?.item || itemById(id); if (!item || busy) return;
    if (op === 'detail') { void loadPreview(id); return; }
    if (op === 'manage') { try { await call('open-manage'); } catch (e) { setNote({ ok: false, text: e.message }, fromDrawer); } return; }
    // 用户点的那一刻抽屉里勾的工具：等扫描期间关了详情或关页再开，也只装这几家（快核 P1）
    const chosenTool = modern ? tool : '';
    const picked = op === 'import' && fromDrawer && detail?.id === id ? [...detail.targets] : null;
    const waited = op === 'import' && loading;
    if (op === 'import' && !(await afterScan(fromDrawer) && !busy && !scanPending(fromDrawer))) return;
    // 扫完同名已装的会成为主卡、编号变了：按原编号、合并编号和同类同名都核一次（快核 P1）
    if (waited && !previous && data?.items?.some(it => it.use === 'installed' && (it.id === id || it.mergedIds?.includes(id) || nameKey(it) === nameKey(item)))) { setNote({ ok: true, text: skillCatalog.skillTitle(item) + ' 已经装好了' }, fromDrawer); return; }
    // 安装与移除和社区 Skill 角走同一套（renderer/skill-catalog.js）：官方市场 → 官方命令行（连官方组件一起装，首次约 1 分钟，后台不弹窗）；
    // 内源精选 → 社区安装器；其余 → 技能广场导入。
    let targets = previous?.targets || picked || (op === 'import' && chosenTool ? [chosenTool] : null), acknowledgeRewrite = false;
    if (op === 'remove') {
      targets = removalTargets(item, chosenTool);
      if (!targets.length) {
        setNote({ ok: false, text: '没有找到该位置的安装记录，请重新扫描后再移除' }, fromDrawer);
        return;
      }
      if (!(await confirmRemoval(item, targets)) || busy || !isOpen()) return;
    }
    if (previous?.installed.length && previous.skipped.length) {
      targets = [...new Set(previous.skipped.map(x => x.target).filter(t => t && (!targets || targets.includes(t))))];
      if (!targets.length) { setNote({ ok: false, text: '没有可重试的安装位置，请重新扫描' }, false); return; }
    }
    if (op === 'import' && (item.source !== 'cloud' || targets)) {
      targets ||= choicesFor(item, data.targets, chosenTool);
      if (!previous && chosenTool && !picked && !choicesFor(item, data.targets, chosenTool).length) {
        setNote({ ok: false, text: '请先在启动中心打开 ' + tools[chosenTool][1] + '，再重新扫描' }, fromDrawer); return;
      }
      if (waited) targets = targets.filter(t => (data.targets || []).some(x => x.id === t && x.present));
      if (!targets.length) {
        const text = item.source === 'agentcenter' ? '没有可装的位置：AgentCenter 的技能只能装进 CodeAgent，这台电脑上没找到 CodeAgent' : '没有可装的位置：Claude、CodeAgent、Codex 这几家这台电脑上都没找到';
        setNote({ ok: false, text: skillCatalog.skillTitle(item) + ' · ' + text }, fromDrawer); return;
      }
      // 员工助手专属写法（welink-cli、file 交付块等）在导入时自动转换，不弹预览、不要勾选确认；转换失败走下面的人话原因 +「重试」。
      if (item.use === 'fix') acknowledgeRewrite = true;
    }
    const opKey = op + ':' + id;
    earlyDone.delete(opKey); // 清掉上一次同名操作残留的提前通知
    busy = opKey; busyAt = Date.now(); armTicker(); renderAll();
    try {
      const r = op === 'import' ? await trackedInstall(item, { targets, setupAgc: true, acknowledgeRewrite })
        : op === 'remove' ? await skillCatalog.removeSkill(ipcRenderer, item, targets)
          : op === 'delegate' ? await skillCatalog.delegateSkill(ipcRenderer, item)
            : await call(op, { id });
      if (previous?.installed.length && r && !r.pending) {
        r.installed = [...new Map([...previous.installed, ...(r.installed || [])].map(x => [x.target, x])).values()];
      }
      const early = earlyDone.get(opKey); earlyDone.delete(opKey);
      if (r?.pending && !early) pendingOps.set(opKey, fromDrawer);
      const settledEarly = !!(r?.pending && early);
      if (settledEarly && early.ok === false) throw new Error(oneLine(early.error || '没有成功'));
      const line = settledEarly ? { ok: true, text: `「${item.displayName || item.name}」已完成` } : lineFor(op, item, r);
      if (op === 'import' && r?.skipped?.length) line.ok = false;
      if (op === 'import' && line.ok && item.use !== 'fix' && item.source !== 'cloud' && r?.compat?.verdict === 'partial') line.text += '；' + r.compat.detail[0];
      // 自动转换的技能：装好后一句话点明正文里哪些员工助手专属用法在 HUB-H 里可能用不了（详见技能目录里的迁移说明）。
      if (op === 'import' && line.ok && item.use === 'fix' && item.deps?.length) line.text += `；里面用到 ${item.deps.slice(0, 3).map(d => d.label).join('、')}${item.deps.length > 3 ? ' 等' : ''}员工助手专属用法，在 HUB-H 里可能用不了，详见技能目录里的迁移说明`;
      if (!line.ok && !r?.installed?.length) line.retry = { op, id, fromDrawer };
      if (op === 'import') {
        if (!line.ok) {
          const title = skillCatalog.skillTitle(item);
          if (!line.text.includes(title)) line.text = title + ' · ' + line.text;
          line.guide = guideFor(item);
          line.login = item.source === 'cloud' && r?.skipped?.some(x => x.reason?.includes('官方市场要先登录'));
        }
        if (!line.ok && r?.installed?.length && !r.pending) line.retry = { op, id, fromDrawer };
        if (!r.pending) {
          // “全部工具”交由官方组件决定实际目标，后续切换时只展示涉及该工具的结果。
          const recorded = targets?.length ? targets : [...new Set([...(r.installed || []), ...(r.skipped || [])].map(x => x.target).filter(Boolean))];
          outcomes.set(id, { item, line, targets: recorded, acknowledgeRewrite, installed: r.installed || [], skipped: r.skipped || [] });
        }
        note = line;
        if (!isOpen()) showMessage(line.text);
        renderAll();
      } else if (fromDrawer && detail?.id === id) setNote(line, true);
      else if (line.ok) { note = null; showMessage(line.text); }
      else setNote(line, false);
      if (op === 'remove' && line.ok) {
        // 合并卡（本机）和官方卡是同一个技能：把它们各自的安装结果一起清掉，免得移除后还显示「部分安装」、重试又跳过已删的目标（#3053 审查）。
        const keys = new Set([id, item?.cloudRemovableId, ...(item?.mergedIds || [])].filter(Boolean));
        for (const [k, r] of [...outcomes]) if (keys.has(k) || (r?.item?.source === 'cloud' && item && nameKey(r.item) === nameKey(item))) outcomes.delete(k);
      }
      if (!r?.pending || settledEarly) {
        await refreshAfterInstall();
      }
    } catch (e) {
      const cancelled = e.message === '已取消安装';
      setNote({ ok: cancelled, text: (op === 'import' ? skillCatalog.skillTitle(item) + ' · ' : '') + (cancelled ? '' : op === 'import' ? '没装上：' : op === 'remove' ? '没移除：' : '') + e.message,
        launch: op === 'import' && e.message.includes('请在启动中心先打开一次'),
        innerLogin: op === 'import' && item.source === 'inner' && e.message.includes('登录'),
        ...(!cancelled ? { retry: { op, id, fromDrawer }, guide: op === 'import' ? guideFor(item) : '' } : {}) }, op !== 'import' && fromDrawer);
      if (op === 'import' && !isOpen()) showMessage(note.text);
      if (op === 'import' && !cancelled) outcomes.set(id, { item, line: note, targets, acknowledgeRewrite, installed: previous?.installed || [], skipped: previous?.skipped || [] });
    }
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
      <header class="spz-head"><button type="button" class="spz-btn spz-back" data-spz="back" aria-label="返回对话" title="关闭技能页，返回之前的对话">← 返回对话</button><h1>技能</h1>
        <p>按你今天要干的活分 6 大场景：员工助手、官方市场、本机各家 AI 的技能一处找、一处装</p>
        <input type="search" class="spz-search" placeholder="搜技能名、用途…" aria-label="搜索技能">
        <button type="button" class="spz-btn" data-spz="share" hidden title="把自己的技能脱敏体检后分享到内源精选（在社区 Skill 角完成）">分享技能</button>
        <select class="spz-tools spz-modern" aria-label="适用工具" title="只安装到所选工具，点卡片可多选"><option value="">全部工具</option>${Object.entries(tools).map(([k,v]) => '<option value="' + k + '">' + v[1] + '</option>').join('')}</select>
        <button type="button" class="spz-btn spz-modern" data-spz="help">安装说明</button>
        <button type="button" class="spz-btn" data-spz="rescan">重新扫描</button></header>
      <div class="spz-tip" hidden></div>
      <div class="spz-body"><nav class="spz-side" aria-label="分类与来源"></nav>
        <div class="spz-main"><div class="spz-note" hidden></div><div class="spz-types spz-modern"></div><div class="spz-bar" hidden></div><div class="spz-grid" role="list"></div><div class="spz-pager"></div></div></div>
      <aside class="spz-drawer" hidden aria-label="技能详情"></aside></div>`;
    document.body.append(page);
    $('.spz-search').addEventListener('input', event => {
      query = event.target.value; pageNo = 0; note = null;
      const parsed = discovery.parseQuery(query);
      const source = modern ? parsed.source : '';
      const requested = parsed.target === 'codex' ? 'agents' : parsed.target;
      if (modern && !parsed.conflict && requested && requested !== tool) {
        tool = requested; $('.spz-tools').value = tool;
        if (tool !== 'dsh' && type === 'dsh-plugin') type = 'all';
        querySource = source; detail = null; project();
      } else if (source !== querySource) {
        querySource = source; detail = null; project();
      }
      if (parsed.conflict) note = { ok: false, text: '两个安装目标不同，请指定一个工具再搜索' };
      if (cloudSearch && cloudSearch.query !== query.trim()) cloudSearch = null;
      renderAll();
    });
    // 回车：本地没有就搜全公司官方市场
    $('.spz-search').addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void runCloudSearch(); } });
    page.addEventListener('click', event => {
      const b = event.target.closest('[data-spz]');
      if (b) {
        if (b.disabled) return;
        const op = b.dataset.spz, id = b.dataset.id;
        event.stopPropagation();
        if (op === 'select-plugin-name') { b.select(); return; }
        if (op === 'repository' || op === 'entry-page') {
          const it = itemById(id);
          if (it?.source !== 'inner' || !it.repoUrl) return;
          try {
            const repo = new URL(it.repoUrl);
            const dest = op === 'repository' ? repo : new URL(it.entryUrl);
            if (dest.protocol !== 'https:' || dest.origin !== repo.origin || dest.username || dest.password
                || !dest.pathname.startsWith('/innersource/')) throw Error('位置无效');
            void ipcRenderer.invoke('open-external-url', dest.href)
              .then(r => { if (r === false || r?.ok === false) showMessage('未能打开内源仓库，请检查公司网络'); })
              .catch(() => showMessage('未能打开内源仓库，请检查公司网络'));
          } catch { showMessage('内源地址不可用，请重新扫描'); }
        }
        else if (op.startsWith('file-') && detail?.attachments) {
          const a = detail.attachments;
          if (op === 'file-more') { a.expanded = !a.expanded; renderDrawer(); }
          else if (op === 'file-back') { a.preview = null; renderDrawer(); }
          else if (op === 'file-read') void fileAction('read', Number(b.dataset.index));
          else if (op === 'file-folder') void fileAction('folder');
          else if (op === 'file-reload') void fileAction('list');
        }
        else if (op === 'market-login' && !busy) {
          const failed = id ? outcomes.get(id)?.line : note;
          if (!failed?.login) return;
          const outcome = outcomes.get(failed.retry?.id);
          const prefix = outcome ? skillCatalog.skillTitle(outcome.item) + ' · ' : '';
          busy = 'login'; busyAt = Date.now(); armTicker();
          note = { ok: true, text: prefix + '请在浏览器里完成官方市场授权，预计 1 分钟' }; renderAll();
          void call('cloud-login').then(() => {
            if (outcome) outcome.line = { ...outcome.line, login: false, loginCompleted: true, text: prefix + '登录命令已完成，请重试安装' };
            note = { ...failed, login: false, ok: true, text: prefix + '登录命令已完成，请重试安装', guide: '' };
          }, e => {
            note = { ...failed, text: prefix + e.message };
          }).finally(() => {
            busy = ''; renderAll();
            if (!isOpen()) showMessage(note.text);
          });
        }
        else if (op === 'back') {
          close();
          if (typeof window.__hubReturnToConversation === 'function') window.__hubReturnToConversation();
        }
        else if (op === 'background') close();
        else if (op === 'type') {
          type = b.dataset.kind;
          if (type === 'dsh-plugin') { readyOnly = false; category = 'all'; }
          pageNo = 0; renderAll();
        }
        else if (op === 'ready') { readyOnly = !readyOnly; if (readyOnly && type === 'dsh-plugin') type = 'all'; pageNo = 0; renderAll(); }
        else if (op === 'help') showInstallInfo('在 CodeAgent、Claude Code 或支持技能工具的 Codex 新对话里试试“帮我装员工助手的会议纪要技能”。需要确认时在对话里核对来源和目标。只想比较时说“查一下工时填报，先不安装”。\n\n如果显示“委托”，需在员工助手内使用。\n\n在本页选定工具后只装到该工具，点卡片可以多选。选择全部工具会装进本机支持的工具。已有同名文件请先核对。已装表示已写入，使用前请新建会话验证。\n\nDSH 支持通用技能，需启动中心提供的配套版本或 0.3.0 及以上版本。DSH 专用插件请在原市场安装。Gemini、OpenCode 和 ZCode 未验证。');
        else if (op === 'try-session') {
          const launcher = document.getElementById('btn-new');
          if (!launcher || launcher.disabled) showInstallInfo('启动中心暂时不可用。请稍后新建会话，再输入 / 查看技能或打开连接器列表。');
          else { close(); launcher.click(); }
        }
        else if (op === 'card-retry') {
          const retry = outcomes.get(id)?.line?.retry;
          if (retry) void act(retry.op, id, !!retry.fromDrawer, true);
        }
        else if (op === 'cancel' && active) {
          const current = active;
          if (pack) pack.stopping = true;
          current.stopping = true; renderNote(); if (modern) renderGrid();
          void ipcRenderer.invoke('skill-plaza:cancel', { requestId: current.requestId }).catch(() => {
            if (active !== current) return;
            current.stopping = false; current.step = '取消请求未送达，请重试'; renderNote(); if (modern) renderGrid();
          });
        }
        else if (op === 'reason' || op === 'guide') showInstallInfo(op === 'guide' ? note?.guide : note?.text);
        else if (op === 'dismiss') { note = null; renderNote(); }
        else if (op === 'rescan') { note = null; outcomes.clear(); void load(true, true); }
        else if (op === 'cloud-search') void runCloudSearch(b.dataset.retry === '1', b.dataset.more === '1');
        else if (op === 'w3-login') {
          b.disabled = true; b.textContent = '正在打开 w3 登录…';
          const from = loginStart();
          void waitW3Login().then(() => reloadAfterLogin(from));
        }
        // 「手动登录」：默认浏览器打开 w3 登录页（主进程 w3-login:manual，正在登录就先停掉重开），不置灰、可反复点；登好后自动重读官方市场。
        // 真正打开前只说「正在打开登录页…」，浏览器 / Edge 窗口起来后再说去哪里登；起不来就地给原因（复审 Codex P1-4）。
        else if (op === 'w3-manual') {
          w3ManualRun?.dispose();
          const from = loginStart();
          const run = w3ManualRun = require('./w3-manual-login').manualLogin({ ipcRenderer, onStage: text => showMessage(text), onDone: (_s, info) => {
            if (w3ManualRun === run) w3ManualRun = null;
            if (info.ok) void reloadAfterLogin(from);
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
          else if (r?.op === 'import' && outcomes.has(r.id)) void act(r.op, r.id, !!r.fromDrawer, true);
          else if (r?.fromDrawer && detail?.id !== r.id && itemById(r.id)) { renderNote(); void loadPreview(r.id); }
          else if (r && itemById(r.id)) void act(r.op, r.id, inDrawer || !!r.fromDrawer);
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
      if (event.target.matches('.spz-tools')) { tool = event.target.value; if (tool && tool !== 'dsh' && type === 'dsh-plugin') type = 'all'; detail = null; pageNo = 0; note = null; project(); renderAll(); return; }
      const src = event.target.closest('[data-spz-source]');
      if (src) { src.checked ? enabled.add(src.dataset.spzSource) : enabled.delete(src.dataset.spzSource); pageNo = 0; note = null; project(); renderAll(); return; }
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
    // 点左侧栏（含 Ctrl+K 代点的入口）别的按钮也收起；组展开按钮、固定按钮，以及只开浮层的「设置」「主题」除外（#2987）。
    // 6 大类和头像按钮（.rail-cat）自己不换页，换页时会再点对应的原按钮，这里不能提前收起。
    document.addEventListener('click', event => {
      const b = event.target.closest?.('#scene-rail button:not(.rail-cat), .btn-shell-nav');
      if (!b || !isOpen() || b.id === 'btn-skill-plaza' || b.dataset.railGroupTrigger || b.closest('#options-menu, #theme-menu')
        || ['rail-pin', 'rail-edge-trigger', 'nav-edit-done', 'btn-options', 'btn-theme'].includes(b.id)) return;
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
    page.classList.toggle('spz-market', modern);
    $('.spz-head h1').textContent = modern ? '技能与 MCP 市场' : '技能';
    $('.spz-search').placeholder = modern ? '按名称、用途或来源搜索' : '搜技能名、用途…';
    const share = $('[data-spz="share"]');
    if (share) { share.hidden = typeof window.__communityOpenSkillShare !== 'function'; share.textContent = '分享技能'; }
    const b = $('[data-spz="rescan"]');
    const n = data?.items?.length;
    b.disabled = loading || !!busy;
    b.textContent = loading ? '正在扫描…' : `重新扫描${!modern && n != null ? `（${n}）` : ''}`;
    b.title = data?.sources?.weclaw?.present ? '重新读一遍员工助手和本机各家 AI 的技能目录' : '重新读一遍本机各家 AI 的技能目录';
    // 副标题：连通了全公司官方市场就报真实统计（与 Skill 角同一句），否则保留原来的说明
    const sub = $('.spz-head p');
    const head = cloud.enabled ? plazaHeadline({ stats: cloud.stats, cloudEnabled: cloud.loading || !cloud.loaded || cloud.needsLogin, stale: cloud.stale, needsLogin: cloud.needsLogin }) : '';
    if (head && sub.textContent !== head) sub.textContent = head;
    const tip = $('.spz-tip');
    const lines = data && !data.provisional ? sourceNotices(data.sources).filter(l => !modern || l.bad) : [];
    tip.hidden = !lines.length;
    tip.innerHTML = lines.map(l => `<div class="spz-tl${l.bad ? ' bad' : ''}" data-source="${esc(l.key)}"><span title="${esc(l.text)}">${esc(l.text)}</span>`
      + `<button type="button" class="spz-btn s" data-spz="rescan"${loading || busy ? ' disabled' : ''}>${esc(loading ? '正在读…' : l.retry)}</button></div>`).join('');
  }
  function visibleSources() {
    if (!data) return [];
    return Object.keys(SOURCES)
      .filter(k => k !== 'weclaw' || data.sources?.weclaw?.present)
      .filter(k => k !== 'agentcenter' || data.sources?.agentcenter?.present || data.counts['agentcenter'])
      .filter(k => k !== 'community' || data.counts['community'])
      .filter(k => k !== 'remote' || data.counts['remote'])
      .filter(k => k !== 'codeagent-expert' || data.sources?.['codeagent-expert']?.present || data.counts['codeagent-expert'])
      .filter(k => k !== 'cloud' || data.counts['cloud'])
      .filter(k => k !== 'curated' || data.counts.curated)
      .filter(k => k !== 'inner' || data.counts.inner)
      .filter(k => k !== 'weclaw-tools' || data.counts['weclaw-tools']);
  }
  function renderSide() {
    const side = $('.spz-side');
    if (!data) { side.innerHTML = ''; return; }
    const shown = new Set(visibleSources().filter(k => enabled.has(k)));
    const hits = filterItems(data.items, { sources: shown, query });
    let base = hits;
    if (modern) {
      const remote = (cloudSearch?.query === query.trim() && cloudSearch.items) || [];
      if (remote.length && canSearchCloud()) base = withCloudResults(base, filterItems(remote, { sources: enabled }), data.items);
      base = base.filter(matchesMarket);
    }
    const cats = CATEGORIES.map(([key, name]) => {
      const n = filterItems(base, { category: key }).length;
      return `<button type="button" class="spz-cat${category === key ? ' on' : ''}" data-spz="cat" data-cat="${key}" aria-pressed="${category === key}"><span>${esc(name)}</span><em>${n}</em></button>`;
    }).join('');
    const srcs = visibleSources().map(k => {
      const n = data.counts[k] || 0;
      const hint = n ? '' : sourceHint(k, data.sources);
      return `<label class="spz-src"><input type="checkbox" data-spz-source="${k}"${enabled.has(k) ? ' checked' : ''}><span>${esc(SOURCES[k])}</span><em>${n}</em></label>`
        + (hint ? `<div class="spz-sn">${esc(hint)}</div>` : '');
    }).join('');
    side.innerHTML = modern ? '<div class="spz-sh">浏览市场</div><div class="spz-cats">' + cats + '</div><details' + (sourcesOpen ? ' open' : '') + '><summary>筛选来源</summary><div class="spz-srcs">' + srcs + '</div></details>'
      : `<div class="spz-cats">${cats}</div><div class="spz-sh">来源</div><div class="spz-srcs">${srcs}</div>`;
    if (modern) side.querySelector('details').ontoggle = e => { if (e.target.isConnected) sourcesOpen = e.target.open; };
    return hits;
  }
  function pageSize() {
    const grid = $('.spz-grid');
    const w = grid.clientWidth || 900, h = grid.clientHeight || 500;
    if (modern) {
      const cols = w >= 950 ? 3 : w >= 630 ? 2 : 1;
      const rows = Math.max(1, Math.min(3, Math.floor((h + 14) / 155)));
      grid.style.gridAutoRows = Math.floor((h - (rows - 1) * 14) / rows) + 'px';
      return { cols, rows, size: cols * rows };
    }
    grid.style.gridAutoRows = '';
    const cols = Math.max(1, Math.floor((w + GAP) / (CARD_MIN_W + GAP)));
    const rows = Math.max(1, Math.floor((h + GAP) / (CARD_H + GAP)));
    return { cols, rows, size: cols * rows };
  }
  function marketCard(it) {
    const id = esc(it.id), kind = itemKind(it), action = cardAction(it);
    const title = skillCatalog.skillTitle(it);
    const running = active && (active.id === it.id || it.mergedIds?.includes(active.id) || (it.source === 'local' && active.cloudKey === nameKey(it)));
    const result = outcomeFor(it);
    const done = result?.installed || [];
    const partial = result && !result.line.ok && done.length > 0;
    const state = running ? 'running' : result ? result.line.ok ? 'ok' : 'bad' : '';
    const button = (op, label, primary = false, disabled = !!busy, key = it.id) => '<button type="button" class="spz-btn' + (primary ? ' p' : '') + '" data-spz="' + op + '" data-id="' + esc(key) + '"' + (disabled ? ' disabled' : '') + '>' + esc(label) + '</button>';
    const labels = compatible(it, data.targets).map(k => {
      const ready = k !== 'dsh' || data.targets?.some(t => t.id === k && t.present);
      return toolBadge(k, ready);
    }).join('');
    const summary = it.source === 'inner' && it.use === 'unavailable' && !discovery.isDshPlugin(it) ? it.unavailableReason : it.plainLine || it.description || it.name;
    const viewOnly = useLabel(it) === '仅供查阅' ? '<span class="spz-use n">仅供查阅</span>' : '';
    const origin = discovery.isDshPlugin(it) ? ['DSH', ...(it.zones || [])].join(' · ') : it.repoName || SOURCE_TAG[it.source] || it.source;
    const where = tool && action.op === 'import' ? '装到 ' + tools[tool][1] : '';
    const titleHint = origin + (where ? ' · ' + where : '');
    let desc = esc(summary), footer = labels + viewOnly + '<small title="' + esc(titleHint) + '">' + esc(origin) + ' · ' + esc(types[kind] || '其他') + '</small><i></i>' + button(action.op, action.label, action.primary);
    if (running) {
      desc = esc(active.stopping ? '取消中，正在等待本步结束' : active.step + ' · 预计约 ' + active.estimate + ' 秒') + '<progress aria-label="安装中"></progress>';
      footer = '安装中<i></i>' + button('background', '放后台', false, false) + button('cancel', '取消', false, !!active.stopping); // 不能传 undefined：会落到默认值「忙时禁用」，安装中永远点不动
    } else if (result) {
      const label = partial ? '部分安装' : result.line.ok ? '已装' : '安装失败';
      const first = result.skipped[0];
      const failure = first?.reason ? (tools[first.target]?.[1] || first.target || '安装') + ' 未完成 · ' + first.reason : result.line.text;
      const retryHint = result.line.loginCompleted ? '登录命令已完成，请重试未装的工具' : failure;
      desc = esc(result.line.ok && done.length ? installedSummary(it, done) : retryHint);
      const canRetry = !result.line.ok && result.line.retry && outcomes.has(result.line.retry.id);
      // 装到一半的也能当场移除，不用点进详情找（#3053）。
      const removable = (partial || result.line.ok) && it.use === 'installed' && canRemove(it) ? button('remove', '移除') : '';
      footer = label + '<i></i>' + removable + (canRetry && result.line.login ? button('market-login', '去登录', true, !!busy, result.line.retry.id)
        : canRetry && result.line.innerLogin ? button('w3-login', '登录内源', true, !!busy, result.line.retry.id) + button('card-retry', '重试', false, !!busy, result.line.retry.id)
        : canRetry ? button('card-retry', '重试', true, !!busy, result.line.retry.id)
        : result.line.ok ? button('try-session', '在会话里试用', true) : button('detail', '查看详情'));
    }
    const symbol = ({ skill: '✦', mcp: '⇄', extension: '◇', cli: '>_' })[kind] || '▤';
    return '<div class="spz-card ' + state + '" role="listitem" tabindex="0" data-id="' + id + '" data-use="' + esc(it.use) + '" data-source="' + esc(it.source) + '">'
      + '<div class="spz-ct"><span class="spz-logo">' + symbol + '</span><div class="spz-cn"><b title="' + esc(title) + '">' + esc(title) + '</b></div></div>'
      + '<p class="spz-cd" title="' + esc(result?.line?.ok && done.length ? result.line.text + ' · ' + installScope({ ...result.item, installedIn: it.installedIn }, done) : result?.line?.text || summary) + '">' + desc + '</p><div class="spz-cf">' + footer + '</div></div>';
  }
  function cardHtml(it) {
    if (modern) return marketCard(it);
    const [tone] = USE[it.use] || ['n'];
    const a = cardAction(it);
    const mine = busy === `${a.op}:${it.id}` && (a.op !== 'import' || !!active);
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
  function matchesMarket(it) {
    if (type === 'dsh-plugin' ? !discovery.isDshPlugin(it) : type !== 'all' && itemKind(it) !== type) return false;
    if (readyOnly && !canInstall(it, data.targets, tool)) return false;
    // 搜索时保留员工助手的获取提示，不为尚未同步的条目声明工具兼容性。
    return !tool || compatible(it, data.targets).includes(tool) || (needsEmployeeSync(it) && !!query.trim());
  }
  function renderGrid(hits) {
    const grid = $('.spz-grid'), pager = $('.spz-pager');
    renderNote();
    if (!data || (data.provisional && loadError && !data.items.length)) {
      renderBar();
      updateContent(grid, `<div class="spz-empty">${loadError ? `${esc('读不到技能清单：' + loadError)}<br><button type="button" class="spz-btn" data-spz="rescan">重试</button>` : '正在扫描本机技能…'}</div>`);
      pager.innerHTML = ''; return;
    }
    const shown = new Set(visibleSources().filter(k => enabled.has(k)));
    const local = hits ? (category === 'all' ? hits : filterItems(hits, { category })) : filterItems(data.items, { category, sources: shown, query });
    const remote = canSearchCloud() && (modern || query.trim()) && cloudSearch?.query === query.trim() && cloudSearch.items;
    const more = modern && remote ? filterItems(remote, { category, sources: enabled }) : remote;
    let list = more ? withCloudResults(local, more, data.items) : local;
    if (modern) {
      list = list.filter(matchesMarket);
      if (category === 'mine') list = list.filter(it => it.use === 'installed');
      updateContent($('.spz-types'), Object.entries(types).filter(([k]) => k !== 'dsh-plugin' || !tool || tool === 'dsh').map(([k, v]) => '<button type="button" data-spz="type" data-kind="' + k + '" aria-pressed="' + (type === k) + '">' + v + '</button>').join('')
        + '<button type="button" data-spz="ready" class="spz-ready" aria-pressed="' + readyOnly + '" title="只看当前工具支持、可从这里安装的项目">可直接装</button>'
        + '<small>' + esc(marketCount(cloud, list.length)) + '</small>');
    }
    renderBar(list.length - (modern ? local.filter(matchesMarket).length : local.length));
    const { cols, size } = pageSize();
    grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    const pages = Math.max(1, Math.ceil(list.length / size));
    pageNo = Math.min(Math.max(0, pageNo), pages - 1);
    const slice = list.slice(pageNo * size, pageNo * size + size);
    updateContent(grid, slice.length ? slice.map(cardHtml).join('')
      : `<div class="spz-empty">${type === 'dsh-plugin' ? (cloud.loading ? '正在读取内源插件目录…' : '没有匹配的 DSH 插件，请检查筛选条件或重新扫描') : query ? `本机和精选里没有找到和「${esc(query)}」有关的技能${canSearchCloud() && cloud.enabled ? '，可以点上方「搜全公司官方市场」' : ''}` : '这一类还没有技能'}</div>`);
    pager.innerHTML = pages > 1 ? `<button type="button" class="spz-btn s" data-spz="page" data-step="-1"${pageNo === 0 ? ' disabled' : ''} aria-label="上一页">‹</button><span>第 ${pageNo + 1} / ${pages} 页 · 共 ${list.length} 个</span><button type="button" class="spz-btn s" data-spz="page" data-step="1"${pageNo >= pages - 1 ? ' disabled' : ''} aria-label="下一页">›</button>`
      : `<span>共 ${list.length} 个</span>`;
    if (modern) {
      const moreBtn = cloud.enabled && enabled.has('cloud') && !query.trim() && !cloudSearch && category === 'all' && ['all','skill','mcp'].includes(type) ? '<button class="spz-btn s" data-spz="cloud-search">浏览官方目录</button>' : '';
      pager.insertAdjacentHTML('afterbegin', '<small class="spz-legend">' + Object.keys(tools).map(k => toolBadge(k) + tools[k][1]).join('　') + '</small>' + moreBtn);
    }
  }
  function drawerAction(item) {
    const mine = op => busy === `${op}:${item.id}` && (op !== 'import' || !!active);
    const btn = (op, label, cls = '', disabled = false) => `<button type="button" class="spz-btn ${cls}" data-spz="${op}" data-id="${esc(item.id)}"${busy || disabled ? ' disabled' : ''}>${mine(op) ? busyText(op) : esc(label)}</button>`;
    const result = outcomeFor(item);
    if (result?.line.retry && (result.line.login || (result.installed.length && result.skipped.length))) {
      const login = result.line.login;
      const retry = '<button type="button" class="spz-btn p" data-spz="' + (login ? 'market-login' : 'card-retry') + '" data-id="' + esc(result.line.retry.id) + '"' + (busy ? ' disabled' : '') + '>' + (login ? '去登录' : '仅重试未装工具') + '</button>';
      return (item.use === 'installed' && canRemove(item) ? btn('remove', '移除', 'd') : '') + retry;
    }
    if (item.use === 'installed') return canRemove(item) ? btn('remove', '移除', 'd') : item.source === 'codeagent-expert' ? '<span class="spz-dd">CodeAgent 自带，打开 CodeAgent 就能用</span>' : btn('manage', '在「资源 → 工具」里管理');
    if (result?.line.ok && result.installed.length && item.source === 'cloud') return btn('try-session', '在会话里试用', 'p');
    if (item.use === 'delegate') return btn('delegate', '委托给员工助手', 'p');
    if (item.source === 'inner') {
      const primary = item.use === 'ok';
      return (result?.line.innerLogin ? btn('w3-login', '登录内源') : '')
        + (primary ? btn('import', cardAction(item).label, 'p', !detail.targets.size) : '')
        + (item.entryUrl ? btn('entry-page', item.dshPlugin ? '查看插件项目' : '查看技能目录', primary ? '' : 'p') : '')
        + btn('repository', '查看内源仓库', primary || item.entryUrl ? '' : 'p');
    }
    if (item.use === 'unavailable') return `<span class="spz-dd">${esc(item.unavailableReason || '这台电脑暂时装不了')}</span>`;
    if (item.source === 'cloud') return btn('import', '一键安装（首次会先在后台装官方市场组件）', 'p', !detail.targets.size);
    const none = !detail.targets.size;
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
    const badge = cardBadge(item);
    const sources = (item.mergedSources || []).length > 1 ? item.mergedSources.join(' · ') : item.repoName || SOURCE_TAG[item.source] || item.source;
    const altName = item.friendlyTitle && item.displayName !== item.friendlyTitle && item.displayName !== item.name ? item.displayName : '';
    const meta = [altName, sources === '本机' ? '本机已装' : `来自${sources}`, item.version ? `v${item.version}` : '',
      badge?.text, Number(item.downloads) > 0 ? `${popText(item.downloads)} 下载${item.statDate ? ' · ' + item.statDate : ''}` : ''].filter(Boolean).join(' · ');
    let body = `<p class="spz-dd">${esc(item.description || item.plainLine || '没有描述')}</p>`;
    body += fileSection(detail.attachments);
    if (modern && !needsEmployeeSync(item)) {
      const match = compatible(item, data.targets).map(k => tools[k][1]);
      const result = outcomeFor(item);
      body += '<p class="spz-dd">' + esc(match.length ? '适用工具　' + match.join('、') : '按来源说明使用') + '</p>';
      if (result) body += '<p class="spz-dd">' + esc(result.line.text) + '</p>';
      if (discovery.isDshPlugin(item)) {
        const fields = [...(item.zones || []), item.requiresDsh ? '要求 DSH ' + item.requiresDsh : ''].filter(Boolean);
        if (fields.length) body += '<p class="spz-dd">' + esc(fields.join(' · ')) + '</p>';
        body += '<h3>插件全名</h3><input aria-label="插件全名" data-spz="select-plugin-name" class="spz-plugin-name" readonly value="' + esc(item.name) + '">'
          + '<p class="spz-muted">单击全选，按 Ctrl+C 复制。DSH 网页和 HUB-H 使用不同配置，网页装好的插件不会自动出现在本会话。</p>';
      }
      else if (!match.includes('DSH')) body += '<p class="spz-dd">DSH　' + (itemKind(item) === 'skill' ? '未检测到兼容版本或当前来源不支持' : '暂未接入此类型') + '</p>';
      else if (!data.targets?.some(t => t.id === 'dsh' && t.present)) body += '<p class="spz-dd">DSH 可装此技能。本机未检测到兼容版本，本次不会写入 DSH。请先在启动中心安装或修复 DSH，再重新扫描。</p>';
    }
    if (item.use === 'delegate') {
      const why = (item.deps || []).filter(d => d.key === 'inner-browser').map(() => '它要用员工助手内嵌的浏览器脚本办事，HUB-H 里没有同样的浏览器');
      body += `<h3>为什么交给员工助手</h3><ul class="spz-notes">${(why.length ? why : ['它是员工助手内置的办事技能，要用员工助手的登录状态和专属能力，离开员工助手跑不起来']).map(w => `<li>${esc(w)}</li>`).join('')}</ul>`
        + '<h3>点「委托给员工助手」会怎样</h3><ul class="spz-notes"><li>复制一段建议提示词到剪贴板，写明要用这个技能；</li><li>在员工助手里新建一个对话（员工助手没打开会先打开）；</li><li>你把提示词粘贴进去，补上要办的事再发送。</li></ul>';
    } else if (item.source === 'weclaw') {
      if (item.compat?.detail?.length) {
        // 改写结果：第一层一句话，逐条收进折叠
        const [head, ...rest] = item.compat.detail;
        body += (item.use === 'fix' ? '<h3>导入后要留意</h3>' : '') + '<p class="spz-muted">来自员工助手。' + esc(head) + '</p>';
        if (rest.length) body += '<details class="spz-compat"><summary>逐条查看</summary><ul class="spz-notes">' + rest.map(l => '<li>' + esc(l) + '</li>').join('') + '</ul></details>';
      } else body += '<p class="spz-muted">来自员工助手，点「导入」直接装进本机各家 AI。</p>';
    } else if (item.source === 'local') {
      const where = (item.installedIn || []).map(targetLabel);
      body += `<p class="spz-muted">已装在 ${esc(where.join('、') || '本机')}，这里只读展示；启用、停用、删除在「资源 → 工具」里管理。</p>`;
    } else if (item.source === 'community' || item.source === 'remote') {
      body += '<p class="spz-muted">来自内源精选（「社区 › 广场」的公司 Skill 角同一份），与 Skill 角共用安装台账，可在此或 Skill 角一键移除。</p>';
    } else if (item.source === 'codeagent-expert') {
      body += '<p class="spz-muted">CodeAgent 自带的「专家」（预设角色），打开 CodeAgent 就能用。装到 Claude 会写成同名子 Agent，装到 Codex 等会转成一个技能；同名已有的不覆盖。</p>';
      if ((item.skills || []).length) body += `<h3>会一起带上的内置技能</h3><p class="spz-dd">${esc(item.skills.join('、'))}</p>`;
      if ((item.installedIn || []).length > 1) body += `<h3>已装到</h3><p class="spz-dd">${esc(item.installedIn.map(targetLabel).join('、'))}</p>`;
    } else if (item.source === 'inner') {
      body += '<p class="spz-muted">' + esc(item.repoName) + ' · ' + esc(item.use === 'ok'
        ? '安装前核对完整目录和文件内容。需要运行脚本、附件不全或已有同名文件时会保留原状。'
        : item.unavailableReason || '请按仓库说明安装') + '</p>';
    } else if (item.source === 'weclaw-tools') {
      body += '<p class="spz-muted">员工助手里装着的' + (item.kind === 'mcp' ? ' MCP 连接器' : '插件') + '，这里只展示名称，请在员工助手中使用。</p>';
    } else if (item.source === 'cloud' && item.use === 'unavailable') {
      body += '<p class="spz-muted">仅展示官方目录信息。</p>';
    } else if (item.source === 'cloud') {
      body += '<p class="spz-muted">按下方所选位置安装。首次会先在后台安装官方组件（约 1 分钟）。</p>';
    } else if (!needsEmployeeSync(item)) {
      body += '<p class="spz-muted">来自 AgentCenter 插件市场，装给 CodeAgent 用。</p>';
    }
    if (item.use === 'installed' && item.source !== 'local' && item.source !== 'codeagent-expert') {
      const where = (item.installedIn || []).map(targetLabel);
      body += `<h3>已装到</h3><p class="spz-dd">${esc(where.join('、') || '已导入（装在哪几家没读到，点「重新扫描」再看）')}</p>`;
    }
    if (item.companyOnly) body += `<p class="spz-muted">标了「仅公司」：技能里用到公司内网地址、工号或公司邮箱，离开公司网络可能用不了${item.use === 'ok' || item.use === 'fix' ? '，不影响导入' : ''}。</p>`;
    const lastInstall = outcomeFor(item);
    if ((item.use === 'ok' || item.use === 'fix') && !(lastInstall?.installed.length && lastInstall.skipped.length)) {
      const chips = (data.targets || []).filter(t => (item.source !== 'cloud' || compatible(item).includes(t.id)) && (item.source !== 'agentcenter' || t.id === 'codeagent') && (item.source !== 'codeagent-expert' || t.id !== 'codeagent')).map(t => `<button type="button" class="spz-chip${detail.targets.has(t.id) ? ' on' : ''}" data-spz="target" data-target="${esc(t.id)}" aria-pressed="${detail.targets.has(t.id)}"${t.present ? '' : ` disabled title="这台电脑上没找到 ${esc(t.label)}"`}>${esc(t.label)}</button>`).join('');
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
  function renderBar(added = 0) {
    const bar = $('.spz-bar');
    let html = '';
    const q = query.trim();
    const retryCatalog = () => '<span class="bad" title="' + esc(cloud.error) + '">' + esc(cloud.error) + '</span>' + (cloud.needsLogin ? '<button class="spz-btn s" data-spz="w3-login">登录 w3</button>' : '<button class="spz-btn s" data-spz="rescan">重试</button>');
    if (pack) html = `<span class="spz-spin" aria-hidden="true"></span><span>正在装新人必装 ${Math.min(pack.done + 1, pack.total)}/${pack.total}：${esc(pack.current)}… 已用 <b data-spz-secs="${pack.at}">${secs(pack.at)} 秒</b></span>`;
    else if (category === 'newcomer' && !q && data && packPlan().toInstall.length && !data.provisional) {
      // 目录同步中、某一路出错、浏览过官方目录时都不遮住新人包入口（审查 P1）：状态条让位给「一键装齐」
      const plan = packPlan();
      html = `<button type="button" class="spz-btn s p" data-spz="pack"${busy ? ' disabled' : ''}>一键装齐新人必装（${plan.toInstall.length} 款）</button><span>${modern && tool ? '只装到 ' + tools[tool][1] : '装进本机已有的全部 AI'}，已装的自动跳过</span>`;
      // 新人包和市场故障可能同时出现。保留安装按钮，也让用户当场重试或登录。
      if (companyMarket && !cloud.loading && cloud.error) html += retryCatalog();
    } else if (modern && canSearchCloud() && cloud.enabled && cloudSearch?.query === q) {
      const cs = cloudSearch;
      const progress = '官方目录已查 ' + cs.last + (cs.pages ? ' / ' + cs.pages : '') + ' 页';
      if (cs.loading) html = '<span>' + (cs.last ? progress : '正在加载官方目录') + ' · 每页通常 2–10 秒，已用 <b data-spz-secs="' + cs.at + '">' + secs(cs.at) + ' 秒</b></span>';
      else if (cs.needsLogin) html = '<span>浏览官方目录需要登录</span><button class="spz-btn s" data-spz="w3-login">登录 w3</button>';
      else html = '<span>' + esc(cs.error || (progress + (added ? '，当前筛选新增 ' + added + ' 项' : '，当前筛选没有新增项'))) + '</span>'
        + (cs.nextScope ? '<button class="spz-btn s" data-spz="cloud-search" data-more="1">' + (cs.error ? '重试' : '加载更多') + '</button>' : '');
    } else if (cloud.loading && companyMarket) {
      html = '<span>' + (cloud.progress === '正在读取内源仓库' ? cloud.progress : '正在同步市场目录' + (cloud.progress ? ' · ' + cloud.progress : '')) + '</span>';
    } else if (cloud.error && companyMarket && (!q || !canSearchCloud())) {
      html = retryCatalog();
    } else if (q && canSearchCloud() && cloud.enabled) {
      const cs = cloudSearch && cloudSearch.query === q ? cloudSearch : null;
      if (!cs) html = `<button type="button" class="spz-btn s p" data-spz="cloud-search">搜全公司官方市场「${esc(modern ? discovery.parseQuery(q).remote || q : q)}」</button><em>回车也能搜</em>`;
      else if (cs.loading) html = `<span class="spz-spin" aria-hidden="true"></span><span>正在搜全公司官方市场「${esc(q)}」… 已用 <b data-spz-secs="${cs.at}">${secs(cs.at)} 秒</b>，通常 2–10 秒</span>`;
      else if (cs.needsLogin) html = `<span>搜全公司官方市场要先登录 w3</span><button type="button" class="spz-btn s p" data-spz="w3-login">登录 w3</button><button type="button" class="spz-btn s" data-spz="w3-manual">手动登录</button>`;
      else if (cs.error && !(cs.items || []).length) html = `<span class="bad">全公司官方市场这次没搜到：${esc(cs.error)}</span><button type="button" class="spz-btn s" data-spz="cloud-search" data-retry="1">重试</button>`;
      else html = `<span>全公司官方市场搜到 ${cs.total || (cs.items || []).length} 个，已并到下面${cs.total > (cs.items || []).length ? `（显示最相关的 ${(cs.items || []).length} 个）` : ''}</span><button type="button" class="spz-btn s" data-spz="cloud-search" data-retry="1">重新搜</button>`;
    }
    bar.hidden = !html;
    if (bar.innerHTML !== html) bar.innerHTML = html;
  }
  function renderAll() {
    if (!page) return;
    page.classList.toggle('spz-has-detail', !!(detail && itemById(detail.id))); // 先定卡片区宽度，再按宽度分页
    renderHead(); const hits = renderSide(); renderGrid(hits); renderDrawer();
  }

  function open() {
    build(); closeOtherPanels(); page.hidden = false; openSeq++; document.body.classList.add('skill-plaza-page-open');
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
  function close() {
    if (!page || page.hidden) return;
    const removal = page.querySelector('dialog.spz-remove[open]');
    if (removal?.open) removal.close('cancel');
    panelWatch?.disconnect(); page.hidden = true; detail = null; document.body.classList.remove('skill-plaza-page-open');
    if (companyMarket) {
      generation++;
      if (cloud.loading) for (const source of ['official', 'inner', 'weclaw']) void ipcRenderer.invoke('skill-plaza:catalog', { source, stop: true }).catch(() => {});
      cloud = { ...cloud, loaded: false, loading: false, complete: false, items: [] };
      inner = []; weclawTools = []; cloudSearch = null; rebuild();
    }
  }
  // 主进程在后台真正完成导入/移除时发 skill-plaza:changed：开着就强制重扫；正在操作时操作结束会自己重扫；关着就记下，下次打开强制重扫。
  ipcRenderer.on?.('skill-plaza:changed', (_event, info = {}) => {
    const key = info.op + ':' + info.id;
    if (pendingOps.has(key)) {
      // 之前回过「仍在后台进行」的操作真正结束了：按结果更新那一行提示（失败只留一行原因）
      const fromDrawer = pendingOps.get(key); pendingOps.delete(key);
      const reason = String(info.error || '原因未知').replace(/\s*\n\s*/g, '；');
      const line = info.ok ? { ok: true, text: (itemById(info.id)?.displayName || '后台操作') + '已完成，请核对安装状态' } : { ok: false, text: '后台没有完成：' + reason };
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

module.exports = { createSkillPlazaPage, cardAction, projectCard, removalTargets, choicesFor, canInstall, toolBadge, filterItems, sourceNotices, sourceHint, importDepsNote, cardBadge, withCloudResults, compatible, marketCount, installedSummary, installScope };
