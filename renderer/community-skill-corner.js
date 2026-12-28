'use strict';
// 社区广场 · 公司内部「🧰 Skill 角」纯数据编排模块（2026-12-09）：
// 聚合真实公司内部来源（AgentCenter 公司市场 + 员工助手 WeClaw 官方技能 + 内源远端精选目录），
// 绝不混入占位假模板；按热度/点赞/推荐优先级排序，支持来源与场景筛选。

const SKILL_SOURCES = Object.freeze([
  { id: 'all', label: '全部推荐' },
  { id: 'agentcenter', label: 'AgentCenter' },
  { id: 'weclaw', label: '员工助手' },
  { id: 'remote', label: '内源精选' },
  { id: 'installed', label: '我已装的' },
]);

const SKILL_CATEGORIES = Object.freeze([
  { id: 'all', label: '全部' },
  { id: 'office', label: '办公文档' },
  { id: 'ppt', label: 'PPT' },
  { id: 'welink', label: '会议与 WeLink' },
  { id: 'intranet', label: '内网办事' },
  { id: 'dev', label: '研发' },
]);

const SOURCE_BADGE = Object.freeze({
  agentcenter: 'AgentCenter',
  weclaw: '员工助手',
  remote: '内源精选',
  local: '本机已装',
  community: '内源精选',
});

const CATEGORY_LABEL = Object.freeze(Object.fromEntries(SKILL_CATEGORIES.map(c => [c.id, c.label])));

function formatPopCount(n) {
  const v = Number(n) || 0;
  if (v <= 0) return '';
  if (v >= 10000) return `${(v / 10000).toFixed(1).replace(/\.0$/, '')}w`;
  if (v >= 1000) return `${(v / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(v));
}

function popularityScore(item) {
  if (!item) return 0;
  const likes = Number(item.likes) || 0;
  const downloads = Number(item.downloads) || 0;
  return likes * 4 + downloads;
}

// 公司真机核对（Q-1209-02）确认的高频职场/研发真实技能优先序：
// 只对本机实际扫到的真实技能做排序提权与「高频实用」标记，绝不凭空编造任何技能或假点赞数。
const COMPANY_HIGH_FREQ_RANK = Object.freeze([
  'ppt',
  'weclaw-meeting-wenote',
  'message-summary-analysis',
  'weclaw-search',
  'weclaw-wiki',
  'weclaw-knowledge',
  'docx',
  'xlsx',
  'pdf',
  'markitdown',
  'weclaw-todo',
  'welink-cli-tool',
  'personal-leave',
  'itimes-approve',
  'auto-sse',
  'itsmnext-ticket-analysis-pro',
  'codebase-win',
  'developer-test-agent',
  'gts-harness-workflow-cac',
]);
const HIGH_FREQ_INDEX = new Map(COMPANY_HIGH_FREQ_RANK.map((name, idx) => [name, idx]));

function dailyPriority(item) {
  const key = String(item && item.name || '').trim().toLowerCase();
  return HIGH_FREQ_INDEX.has(key) ? (COMPANY_HIGH_FREQ_RANK.length - HIGH_FREQ_INDEX.get(key)) : 0;
}

function sourceWeight(item) {
  if (!item) return 0;
  if (item.source === 'remote') return 40;
  // 公司真机上日常办公富矿在员工助手，AgentCenter 偏研发套件，两者可直装项均靠前展示
  if (item.source === 'weclaw') return item.use === 'ok' ? 32 : item.use === 'delegate' ? 22 : 16;
  if (item.source === 'agentcenter') return item.use === 'ok' ? 28 : 20;
  return 10;
}

/**
 * 合并来自 skill-plaza:list 与 community-plaza:catalog 的公司内部真实 Skill。
 * 显式过滤掉旧版 source === 'builtin' 的占位示例，确保广场只展示真实可用的公司技能。
 */
function mergeCompanySkills({ plazaList = null, communityCatalog = null } = {}) {
  const out = [];
  const seen = new Set();

  // 1) 公司内源远端精选（只认 source === 'remote'，彻底跳过 builtin 占位示例）
  const remoteItems = Array.isArray(communityCatalog?.items)
    ? communityCatalog.items.filter(it => it && it.source === 'remote' && it.kind === 'skill')
    : [];
  const installedMap = (communityCatalog && communityCatalog.installed) || {};
  for (const it of remoteItems) {
    const key = 'remote:' + it.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const isInstalled = !!installedMap[it.id];
    out.push({
      id: it.id,
      channel: 'community-plaza',
      source: 'remote',
      name: it.slug || it.id,
      displayName: it.title || it.slug || it.id,
      description: String(it.summary || ''),
      category: it.category === 'writing' ? 'office' : (it.category === 'review' || it.category === 'debug' ? 'dev' : 'other'),
      use: isInstalled ? 'installed' : 'ok',
      installedIn: Array.isArray(installedMap[it.id]?.targets) ? installedMap[it.id].targets : [],
      featured: true,
      author: it.authorNick || '',
      downloads: Number(it.downloads) || 0,
      likes: Number(it.likes) || 0,
      tags: Array.isArray(it.tags) ? it.tags : [],
    });
  }

  // 2) skill-plaza:list（AgentCenter + 员工助手 + 本机已装）
  const listItems = Array.isArray(plazaList?.items) ? plazaList.items : [];
  for (const it of listItems) {
    if (!it || !it.id) continue;
    // community 来源已在远端精选或本机已装台账里，跳过重复展示
    if (it.source === 'community' && seen.has('remote:' + it.id)) continue;
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    out.push({
      ...it,
      channel: 'skill-plaza',
      displayName: it.displayName || it.name || it.id,
      description: String(it.description || ''),
      downloads: Number(it.downloads) || 0,
      likes: Number(it.likes) || 0,
      featured: !!it.featured,
      dailyHot: dailyPriority(it) > 0,
      tags: Array.isArray(it.tags) ? it.tags : [],
    });
  }

  return rankCompanySkills(out);
}

/**
 * 排序规则：
 * 1) 内源人工精选 / 置顶优先；
 * 2) 若远端或市场带有真实点赞/下载热度数据，按真实热度降序；
 * 3) 本机扫到的公司日常高频办公/研发技能（员工助手 + AgentCenter 研发套件）按实用度靠前；
 * 4) 按来源可用性与名称稳定排序。
 */
function rankCompanySkills(items) {
  return [...(items || [])].sort((a, b) => {
    const featDiff = (b.featured ? 1 : 0) - (a.featured ? 1 : 0);
    if (featDiff !== 0) return featDiff;
    const popDiff = popularityScore(b) - popularityScore(a);
    if (popDiff !== 0) return popDiff;
    const dailyDiff = dailyPriority(b) - dailyPriority(a);
    if (dailyDiff !== 0) return dailyDiff;
    const srcDiff = sourceWeight(b) - sourceWeight(a);
    if (srcDiff !== 0) return srcDiff;
    return String(a.displayName || a.name || '').localeCompare(String(b.displayName || b.name || ''), 'zh-CN');
  });
}

function filterCompanySkills(items, { source = 'all', category = 'all', query = '' } = {}) {
  const q = String(query || '').trim().toLowerCase();
  return (items || []).filter(it => {
    if (source === 'installed') {
      if (it.use !== 'installed') return false;
    } else if (source === 'remote') {
      if (it.source !== 'remote' && it.source !== 'community') return false;
    } else if (source !== 'all') {
      if (it.source !== source) return false;
    }
    if (category !== 'all' && it.category !== category) return false;
    if (q) {
      const hay = [it.displayName, it.name, it.description, it.author, ...(it.tags || [])].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function summarizeSourceStatus(sources = {}, remoteCount = 0) {
  const notes = [];
  const ac = sources.agentcenter || {};
  const wc = sources.weclaw || {};
  if (ac.error) notes.push({ key: 'agentcenter', tone: 'warn', text: `AgentCenter 暂未连通：${ac.error}` });
  else if (ac.present === false && ac.reason) notes.push({ key: 'agentcenter', tone: 'info', text: ac.reason });
  if (wc.error) notes.push({ key: 'weclaw', tone: 'warn', text: `员工助手暂未读取：${wc.error}` });
  else if (wc.present === false) notes.push({ key: 'weclaw', tone: 'info', text: '本机未检测到员工助手，安装后将自动同步公司官方技能' });
  return {
    agentcenterCount: Number(ac.count) || 0,
    weclawCount: Number(wc.count) || 0,
    localCount: Number(sources.local?.count) || 0,
    remoteCount: Number(remoteCount) || 0,
    notes,
  };
}

// ---------------------------------------------------------------- 超级技能与办公插件广场（2026-12-09）
// 用户视角三层防淹没：6 大场景橱窗 → 同名多源合并成 1 张卡 → 按需搜全公司官方市场。归类、去重、截断都在 core/skill-plaza/scenes.js。
const scenes = require('../core/skill-plaza/scenes');

/** 汇总全部来源并按名字合并去重：本机已装 / 员工助手 / 社区精选 / CodeAgent 市场 / 官方市场（精选 + 云端目录）。 */
function buildSuperPlaza({ plazaList = null, communityCatalog = null, cloudItems = [] } = {}) {
  const base = mergeCompanySkills({ plazaList, communityCatalog });
  const cloud = (Array.isArray(cloudItems) ? cloudItems : []).map(it => ({ ...it, channel: 'skill-plaza' }));
  return scenes.mergeByName([...base, ...cloud]).map(it => ({ ...it, channel: it.source === 'remote' ? 'community-plaza' : (it.channel || 'skill-plaza') }));
}

/** 顶栏一句话：连通了多少官方资产（只用真实统计，没有就说本地精选）。 */
function plazaHeadline({ stats = null, cloudEnabled = false, stale = false, needsLogin = false } = {}) {
  const n = Number(stats && stats.assetCount) || 0;
  if (n > 0) {
    const big = n >= 10000 ? `${(Math.floor(n / 1000) / 10).toFixed(1).replace(/\.0$/, '')} 万+` : `${n}+`;
    return `已连通全公司 ${big} 官方技能与办公插件 · 为你精选 6 大场景${stale ? '（离线，显示上次结果）' : ''}`;
  }
  if (cloudEnabled && needsLogin) return '为你精选 6 大场景 · 登录 w3 后可搜全公司官方市场';
  if (cloudEnabled) return '为你精选 6 大场景 · 正在连通全公司官方市场…';
  return '为你精选 6 大场景 · 本机与社区精选';
}

/** 卡片上那颗主按钮（只有一颗）。 */
function superCardAction(it) {
  if (!it) return { op: 'detail', label: '查看详情' };
  if (it.use === 'installed') return { op: 'installed', label: '已安装', done: true, removable: it.source === 'weclaw' || it.source === 'remote' || it.source === 'community' };
  if (it.use === 'ok') return { op: 'install', label: '一键安装', primary: true };
  // 需转换格式的员工助手技能（12-21 起）：和普通技能一样一键安装，格式在导入时自动转换，不再先预览再确认。
  if (it.use === 'fix') return { op: 'install', label: '一键安装', primary: true };
  if (it.use === 'delegate') return { op: 'delegate', label: '交员工助手' };
  return { op: 'detail', label: '查看详情' };
}

/** 热度与认证小标签：只用真实数字，没有就不显示数字。 */
function superCardBadges(it) {
  const out = [];
  const dl = formatPopCount(it && it.downloads);
  if (dl) out.push({ cls: 'hot', text: `🔥 ${dl} 下载`, title: it.statDate ? `官方市场 ${it.statDate} 实测` : '官方市场真实下载量' });
  if (it && it.cert === 'company') out.push({ cls: 'cert', text: '公司认证' });
  if (it && it.newcomer) out.push({ cls: 'pick', text: '人人必备' });
  else if (it && it.dailyHot) out.push({ cls: 'pick', text: '高频实用' });
  return out;
}

/** 批量装好（新人包等）的技能里，有需转换格式、正文带员工助手专属用法的：一句话点名，提醒可能用不了（纯函数，单测用）。 */
function packCaveat(items) {
  const names = (items || []).filter(it => it && it.use === 'fix' && it.deps?.length).map(it => it.friendlyTitle || it.displayName || it.name);
  // 官方、社区来的技能装完才知道有没有用不了的用法（安装结果里带回）
  const others = (items || []).filter(it => it && it.use !== 'fix' && it.compat?.verdict === 'partial').map(it => it.friendlyTitle || it.displayName || it.name);
  const more = others.length ? `；「${others.slice(0, 3).join('、')}」${others.length > 3 ? `等 ${others.length} 款` : ''}有部分用法在 HUB-H 里用不了` : '';
  if (!names.length) return more;
  return `；其中「${names.slice(0, 3).join('、')}」${names.length > 3 ? `等 ${names.length} 款` : ''}用到员工助手专属用法，在 HUB-H 里可能用不了，详见各技能目录里的迁移说明` + more;
}

module.exports = { packCaveat,
  buildSuperPlaza,
  plazaHeadline,
  superCardAction,
  superCardBadges,
  SCENES: scenes.SCENES,
  sceneShowcase: scenes.sceneShowcase,
  sceneCounts: scenes.sceneCounts,
  planNewcomerPack: scenes.planNewcomerPack,
  SKILL_SOURCES,
  SKILL_CATEGORIES,
  SOURCE_BADGE,
  CATEGORY_LABEL,
  formatPopCount,
  popularityScore,
  mergeCompanySkills,
  rankCompanySkills,
  filterCompanySkills,
  summarizeSourceStatus,
};
