'use strict';
// 技能目录与安装的公共层（B15，2026-12-11）：左栏「技能」页（skill-plaza-page.js）和社区「公司 Skill 角」（community-square.js）
// 共用同一份取数、合并与安装逻辑，不各写一套。只经 skill-plaza:* / community-plaza:* 接口说话，扫描、转换、写盘都在主进程。
//   取数：本机已装 + 员工助手 + CodeAgent 市场 + CodeAgent 专家（skill-plaza:list）、内源精选（community-plaza:catalog）、
//         全公司官方市场首页精品与统计（skill-plaza:cloud-overview，后台拉、不挡首屏）。
//   合并：同名多源合成 1 张卡、按精选 / 热度 / 高频排序（community-skill-corner.buildSuperPlaza）。
//   安装：按卡片主渠道走对应安装器，统一回 { ok, pending, needAgc, text, installed, skipped, skippedDirs }。
const corner = require('./community-skill-corner');

const errOf = (r, fallback) => String((r && r.error) || fallback).replace(/\s*\n\s*/g, '；');
const title = it => (it && (it.friendlyTitle || it.displayName || it.name)) || '技能';

/** 取本机与内源两路目录（并行）；一路失败不挡另一路。 */
async function fetchCatalog(ipc, { force = false, onCommunity } = {}) {
  const opt = force ? { refresh: true } : {};
  const community = ipc.invoke('community-plaza:catalog', opt).catch(() => ({ ok: false }));
  if (onCommunity) void community.then(r => onCommunity(r?.ok ? r : null));
  const [plazaRes, commRes] = await Promise.all([
    ipc.invoke('skill-plaza:list', opt).catch(err => ({ ok: false, error: err && err.message })),
    onCommunity ? null : community,
  ]);
  const plazaList = plazaRes && plazaRes.ok ? (plazaRes.data || null) : null;
  const commCat = commRes && commRes.ok ? commRes : null;
  return {
    plazaList,
    commCat,
    error: plazaRes && plazaRes.ok === false ? errOf(plazaRes, '技能清单这次没读到') : '',
    cloudEnabled: !!(plazaList && plazaList.sources && plazaList.sources.cloud && plazaList.sources.cloud.enabled),
    targets: Array.isArray(plazaList && plazaList.targets) ? plazaList.targets : [],
    submitUrl: String((commCat && commCat.submitUrl) || ''),
  };
}

// 装好了但有用法在 HUB-H 里用不了：在完成提示里补一句（全部适配好的不打扰）
const compatNote = c => (c?.verdict === 'partial' ? '；' + c.detail[0] : '');

/** 合并成卡片清单：内源精选 + 本机各路 + 官方市场（同名合并、排序）。 */
function buildItems({ plazaList = null, commCat = null, cloudItems = [] } = {}) {
  return corner.buildSuperPlaza({ plazaList, communityCatalog: commCat, cloudItems });
}

/** 全公司官方市场的真实统计与首页精品；断网或没登录时回退缓存与本地精选，不抛错。 */
async function fetchCloudOverview(ipc, { force = false } = {}) {
  try {
    const r = await ipc.invoke('skill-plaza:cloud-overview', force ? { refresh: true } : {});
    const d = r && r.ok ? (r.data || {}) : { error: errOf(r, '官方市场这次没连上') };
    return { stats: d.stats || null, items: Array.isArray(d.items) ? d.items : [], needsLogin: !!d.needsLogin, stale: !!d.stale, error: d.error || '' };
  } catch (err) {
    return { stats: null, items: [], needsLogin: false, stale: false, error: (err && err.message) || '官方市场这次没连上' };
  }
}

/** 搜全公司官方市场：失败抛一句人话。 */
async function searchCloud(ipc, query, opts = {}) {
  const r = await ipc.invoke('skill-plaza:cloud-search', { ...opts, query: String(query || '').trim() });
  if (!r || r.ok === false) throw new Error(errOf(r, '官方市场这次没搜到'));
  const d = r.data || {};
  return { items: Array.isArray(d.items) ? d.items : [], nextScope: d.nextScope || '', pages: Number(d.pages) || 0, total: Number(d.total) || 0, error: d.error || '', needsLogin: !!d.needsLogin, stale: !!d.stale };
}

/** 默认装到哪几家：本机找得到的全部；CodeAgent 市场只能装进 CodeAgent；一家都没有时交给主进程说原因。 */
function defaultTargets(targets, item) {
  const present = (targets || []).filter(t => t && t.present).map(t => t.id);
  if (item && item.source === 'agentcenter') return present.filter(t => t === 'codeagent');
  if (item && item.source === 'codeagent-expert') return present.filter(t => t !== 'codeagent'); // CodeAgent 自带，装到别家
  return present;
}

// 一次「装齐」只有首个官方技能可以触发组件安装。其余仍逐个检查组件是否可用，
// 失败不再重复等下载，其他来源照常装。用户再次点击时开新的一批。
function createPackInstaller(install) {
  let attempted = false;
  return async item => {
    const setupAgc = item.source === 'cloud' && !attempted;
    if (setupAgc) attempted = true;
    const result = await install(item, { setupAgc });
    if (result?.needAgc) return { ...result, ok: false, text: '官方市场组件还没装好，请稍后重试' };
    return result;
  };
}

/** 装一个：官方市场 → 官方命令行；内源精选 → 社区安装器；其余 → 技能广场导入（员工助手需转换格式的，12-21 起导入时自动转换，不再先确认）。 */
async function installSkill(ipc, item, { targets = null, setupAgc = false, acknowledgeRewrite = false, requestId } = {}) {
  const tracking = requestId ? { requestId } : {};
  if (!item) throw new Error('找不到这个技能，点「重新扫描」再试');
  if (item.source === 'cloud') {
    const r = await ipc.invoke('skill-plaza:cloud-install', { kind: item.cloudKind || item.kind || 'skill', id: item.cloudId || item.name, setupAgc,
      ...(Array.isArray(targets) && targets.length ? { targets } : {}), ...tracking });
    if (!r || r.ok === false) throw new Error(errOf(r, '安装失败'));
    const d = r.data || {};
    if (d.needAgc) return { ok: false, needAgc: true, text: d.message || '要先装官方市场组件' };
    if (d.pending) return { ok: true, pending: true, text: d.message || `正在后台安装「${title(item)}」，完成后自动刷新` };
    const installed = Array.isArray(d.installed) ? d.installed : [];
    const skipped = Array.isArray(d.skipped) ? d.skipped : [];
    const label = t => ({ codeagent: 'CodeAgent', claude: 'Claude Code', dsh: 'DSH', agents: '共享技能目录' })[t] || t;
    const where = installed.map(x => label(x.target)).join('、');
    const why = skipped.map(x => label(x.target) + '（' + x.reason + '）').join('、');
    // 装前把用户自己的同名技能挪进了备份（#3053）：装没装上都要告诉他备份在哪、有没有挪回原处
    const backup = Array.isArray(d.backups) && d.backups.length ? '。' + d.backups.map(b => b.restored ? `${b.label} 里你原有的同名技能已放回原处` : b.note ? `${b.label}：${b.note}` : `${b.label} 里你原有的同名技能已备份到 ${b.to}`).join('；') : '';
    const unrecorded = d.owned && d.owned.error ? `。这次安装没能记下来（${d.owned.error}），以后不能在这里一键移除，需要时请到「资源 → 工具」里手动删` : '';
    const text = (where ? `「${title(item)}」已安装到${where}${why ? '，未完成：' + why : '，请在新会话验证'}${compatNote(d.compat)}` : (why || d.message || '没装上')) + backup + (where ? unrecorded : '');
    return { ok: installed.length > 0, installed, skipped, text, ...(d.compat ? { compat: d.compat } : {}) };
  }
  // 调用方按「本机找得到的几家」或抽屉里勾的几家传 targets；CodeAgent 市场不传时由主进程装进 CodeAgent。
  const chosen = Array.isArray(targets) ? targets : [];
  if (item.channel === 'community-plaza') {
    const r = await ipc.invoke('community-plaza:install', { id: item.id, targets: chosen.length ? chosen : null, ...tracking });
    if (!r || r.ok === false) throw new Error(errOf(r, '安装失败'));
    // 按主进程回的真实结果报：哪几家装上了、哪几家跳过了
    const res = r.result || {};
    if (res.kind && res.kind !== 'skill' && !Array.isArray(res.installed)) {
      const failed = (res.results || []).filter(x => !x.ok || x.skipped?.length);
      return { ok: !failed.length, kind: res.kind, text: failed.length
        ? `「${title(item)}」有 ${failed.length} 项未完成：${failed[0].error || failed[0].skipped?.[0]?.reason || '请重新扫描'}`
        : `已安装「${title(item)}」` };
    }
    const installed = Array.isArray(res.installed) ? res.installed : [];
    const skipped = Array.isArray(res.skipped) ? res.skipped : [];
    const why = skipped[0] && skipped[0].reason;
    return { ok: installed.length > 0, installed, skipped, ...(res.compat ? { compat: res.compat } : {}), text: installed.length ? `已安装「${title(item)}」，新开会话即可使用${why ? `（部分跳过：${why}）` : ''}${compatNote(res.compat)}` : (why || '没装上') };
  }
  const payload = Array.isArray(targets) ? { id: item.id, targets: chosen } : { id: item.id };
  // 12-21 起所有入口（技能市场、社区 Skill 角、新人包、批量装）点了就装：需转换格式的员工助手技能自动带上转换许可，服务端门禁仍在。
  if (acknowledgeRewrite || item.use === 'fix') payload.acknowledgeRewrite = true;
  const r = await ipc.invoke('skill-plaza:import', { ...payload, ...tracking });
  if (!r || r.ok === false) throw new Error(errOf(r, '安装失败'));
  const d = r.data || {};
  if (d.pending) return { ok: true, pending: true, text: d.message || `正在后台安装「${title(item)}」，完成后自动刷新` };
  const installed = Array.isArray(d.installed) ? d.installed : [];
  const skipped = Array.isArray(d.skipped) ? d.skipped : [];
  return { ok: installed.length > 0, installed, skipped, skippedDirs: d.skippedDirs, text: installed.length ? `已安装「${title(item)}」，新开会话即可使用` : (d.message || (skipped[0] && skipped[0].reason) || '未能完成安装，请检查本机 AI 配置') };
}

/** 技能页定向移除经过统一校验。社区其他入口仍沿用原来的社区命令。 */
async function removeSkill(ipc, item, targets) {
  const ch = targets === undefined && item && item.channel === 'community-plaza' ? 'community-plaza:remove' : 'skill-plaza:remove';
  // 只有本机 / 官方卡才按官方技能记录移除；员工助手、社区、内源卡照旧用自己的编号（#3053 审查：同名时不劫持）
  const id = item && ['local', 'cloud'].includes(item.source) && item.cloudRemovableId ? item.cloudRemovableId : item.id;
  const archivePool = Array.isArray(targets) && targets.includes('codeagent');
  const r = await ipc.invoke(ch, targets === undefined ? { id } : { id, targets, ...(archivePool ? { archivePool: true } : {}) });
  if (!r || r.ok === false) throw new Error(errOf(r, '移除失败'));
  const d = r.data || r;
  const copies = d?.poolCopies;
  let details = '';
  if (copies?.archived) details += '。已将号池中 ' + copies.archived + ' 份相同副本移到应用数据目录 skill-plaza/backups';
  if (copies?.kept) details += '。有 ' + copies.kept + ' 份号池副本内容不同，已保留';
  if (copies?.incomplete) details += '。部分号池副本无法核实或移动，可能仍可用，请检查号池';
  if (d && Array.isArray(d.kept) && d.kept.length) return { ok: false, text: `没删干净：${(d.reasons || []).join('；') || '有目录没能删除'}` + details };
  const left = d && d.result && Array.isArray(d.result.skipped) ? d.result.skipped : [];
  if (left.length) return { ok: false, text: `没删干净：${left.map(x => x.reason).filter(Boolean).join('；') || '有目录没能删除'}` };
  if (d && d.pending) return { ok: true, pending: true, text: d.message || '仍在后台进行，完成后页面会自动刷新' };
  return { ok: true, text: `已移除「${title(item)}」` + details };
}

/** 委托员工助手：复制建议提示词并打开员工助手。 */
async function delegateSkill(ipc, item) {
  const r = await ipc.invoke('skill-plaza:delegate', { id: item.id });
  if (!r || r.ok === false) throw new Error(errOf(r, '委托失败'));
  const opened = !!(r.data && r.data.opened);
  return { ok: true, opened, text: opened ? `已复制提示词并打开员工助手执行「${title(item)}」` : `已复制「${title(item)}」建议提示词，打开员工助手粘贴即可` };
}

/** 员工助手技能导入前的改写预览。 */
async function previewSkill(ipc, item) {
  const r = await ipc.invoke('skill-plaza:preview', { id: item.id });
  if (!r || r.ok === false) throw new Error(errOf(r, '读取改写预览失败'));
  return r.data || {};
}

function sharedRefresh(scanCompanySkills) {
  // 安装的 changed 通知可能早于 invoke 返回。并发刷新合并成一次尾扫，
  // 调用方共用同一完成信号，直到最后一次写入后的目录已读回才解锁。
  let skillScan = null, scanAgain = false;
  function loadCompanySkills(force = false) {
    if (skillScan) {
      if (force) scanAgain = true;
      return skillScan;
    }
    skillScan = Promise.resolve().then(async () => {
      try {
        do {
          const refresh = force || scanAgain;
          scanAgain = false;
          await scanCompanySkills(refresh);
        } while (scanAgain);
      } finally { skillScan = null; }
    });
    return skillScan;
  }
  return loadCompanySkills;
}

module.exports = { sharedRefresh, fetchCatalog, buildItems, fetchCloudOverview, searchCloud, defaultTargets, createPackInstaller, installSkill, removeSkill, delegateSkill, previewSkill, skillTitle: title };
