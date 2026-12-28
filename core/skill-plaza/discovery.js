'use strict';

// 技能页和会话共用。只在本机解析问题，交给市场的始终是精简过的检索词。
const GROUPS = [
  ['工时填报', '填报工时', '填写工时', '填工时', '报工时', 'itimes-timesheet', 'timesheet'],
  ['工时审批', '审批工时', '批工时', 'itimes-approve'],
  ['会议纪要', '会议记录', '会议总结', '总结会议', '整理会议', '纪要', 'wenote', 'meeting-minutes'],
  ['消息汇总', '汇总群消息', '群消息摘要', '群聊摘要', '群消息总结', '消息摘要', '群聊总结', '总结群聊', '汇总聊天记录', '群消息汇总', '消息总结', '总结群消息', 'message-summary'],
  ['周报', '工作周报', '周报生成', 'weekly-report', 'weekly report'], ['日报', '工作日报', '日报生成', 'daily-report'],
  ['出差报销', '差旅报销', '报销单', '报销', 'auto-sse'], ['查人', '查同事', '找同事', '公司通讯录', '通讯录', '查工号'],
  ['邮件', '写邮件', '收邮件', '邮件起草', 'email'], ['待办事项', '待办', '任务清单', 'todo'],
  ['单元测试', '单测', '写单测', '生成测试用例', 'unit test', 'developer-test-agent'],
  ['请假', '休假', '年假', 'personal-leave'], ['差旅', '出差', '订机票', 'etravel'],
  ['代码检视', '代码评审', '代码审查', '审代码', '检视代码', 'mr检视', 'code review', 'mr-review'],
  ['幻灯片', '幻灯', '胶片', 'ppt', '演示文稿', 'slides'],
  ['内网网页', '读内网网页', '访问内网网页', '打开内网链接', '访问内部网站', '内网访问', '内网网页访问', '内网阅读',
    'w3免密', 'w3 免密', 'w3登录态', 'w3 登录态', '3ms文档', '3ms 文档', 'read-intranet'],
  ['内网搜索', '内网检索', '查资料', '内网查资料', '查内网资料', '在内网查资料', 'weclaw-search'],
  ['电子表格', 'excel', 'xlsx'], ['故障单', '问题单', 'dts', '提单', '提问题单', '提dts', '创建问题单'],
  ['员工助手', 'weclaw'], ['welink 消息', 'welink消息', 'welink'],
];
const groupIndex = new Map(GROUPS.flatMap(g => g.map(word => [word, g])));
const kindFor = it => it.cloudKind || it.kind || (it.marketKind === 'plugin' ? 'extension' : 'skill');
const clean = input => String(input ?? '').normalize('NFKC').toLowerCase().replace(/[\x00-\x1f\x7f]/g, ' ').trim();
const trim = s => s.replace(/^[\s，。？！：、“”"'「」《》【】,.!?:]+|[\s，。？！：、“”"'「」《》【】,.!?:]+$/g, '');
const labels = { local: '本机已装', weclaw: '员工助手', 'weclaw-tools': '员工助手插件与 MCP',
  agentcenter: 'CodeAgent 市场', cloud: '官方市场', inner: '内源仓库', curated: '员工助手',
  remote: '内源精选', community: '社区精选', 'codeagent-expert': 'CodeAgent 专家' };
const kinds = { skill: '技能 skill', mcp: '连接器 mcp', extension: '插件 扩展 plugin', cli: '命令行 cli' };
function textOf(it) {
  return [it.friendlyTitle, it.displayName, it.name, it.directoryAlias, it.plainLine, it.description, it.author, it.repoName,
    labels[it.source], ...(it.mergedSources || []), ...(it.searchAliases || []), ...(Array.isArray(it.tags) ? it.tags : []),
    kinds[kindFor(it)]].filter(Boolean).join('\n').toLowerCase();
}
// 仅整理用于检索的文字。保留原始名称供精确匹配，搜索本身不执行安装。
function lookupPhrase(text) {
  return text
    // 只去掉独立的动作和展示要求，保留逗号后的工具、来源等查找条件。
    .replace(/,\s*(?:(?:先|暂时)?(?:不要|不用|别|不)(?:再)?(?:安装|下载|装)(?:一份|一个)?|帮我装一下|(?:可以|能)装(?:的话)?就装上?|(?:先|(?:搜|查)出来)?给我看看)$/, '')
    .replace(/,\s*(?:别|不要)把(?:文档|文件|表格)(?:内容)?(?:发到外面|发出去|外发)$/, '')
    .replace(/^给(?:你自己|当前工具)\s*(?=查|找|搜|装|安装)/, '')
    .replace(/(技能|插件|扩展)\s*(?:能不能用|能用吗|是否可用)$/, '$1')
    .replace(/^(?:这一步)?只比较\s*(?=员工助手|官方市场|内源仓库)/, '')
    .replace(/^想看\s*(?=有没有)/, '')
    .replace(/^(?:帮我)?看看\s*dsh\s*的\s*(?=.+(?:插件|扩展)$)/, '给 dsh 找 ')
    .replace(/^(?:我要|我想)?(?:安装|装)\s*(claude(?:\s*code)?|codex|codeagent|dsh)\s*用的\s*/, '给 $1 装 ');
}
function parseQuery(input) {
  const original = clean(input).slice(0, 180);
  // 保留带横线、作用域和版本号的标识。中文短语即使没有“帮我装”，也能带“技能”后缀。
  let q = lookupPhrase(trim(original));
  const only = /,\s*(?:只|仅)(?:看|搜|查)\s*(员工助手|官方市场|内源仓库)$/.exec(q);
  if (only) q = trim(q.slice(0, only.index));
  // 只有“给/在/装到”明确指出目标才取出工具，保留 claude-code-review 等完整原名。
  const prefix = /^(?:(?:请|帮我|请问|能不能|麻烦|我想|可以)\s*)*(?:给|为|在)\s*(claude(?:\s*code)?|codex|codeagent|dsh)(?![a-z0-9_.-])\s*(?:里面|里|上)?\s*/i.exec(q);
  const suffix = /(?:安装|装|添加|下载)(?:到|进|至|给)\s*(claude(?:\s*code)?|codex|codeagent|dsh)\s*(?:里面|里|上)?(?:吧|吗)?$/i.exec(q)
    || /,\s*(?:给|供)\s*(claude(?:\s*code)?|codex|codeagent|dsh)\s*(?:用|使用)$/.exec(q);
  const toolName = name => name?.startsWith('claude') ? 'claude' : name;
  if (prefix) q = trim(q.slice(prefix[0].length));
  if (suffix) q = trim(q.slice(0, -suffix[0].length).replace(/^(?:请|帮我|麻烦|把|将)\s*/g, ''));
  // “提单的 DSH 插件”中的 DSH 是目标。专用插件名、普通技能名中的 dsh 保持原样。
  const plugin = /的\s*dsh\s*(?:专用)?\s*(?=插件$|扩展$)/.exec(q);
  if (plugin) q = q.slice(0, plugin.index) + q.slice(plugin.index + plugin[0].length);
  const tools = new Set([prefix?.[1], suffix?.[1], plugin && 'dsh'].filter(Boolean).map(toolName));
  const [target] = tools;
  const conflict = tools.size > 1;
  // 仅查已装项时，去掉问句中的范围提示后仍强制限定本机。
  const personalList = /^(?:(?:请|帮我|查看|列出|查一下|看看)\s*)*我(?:都)?(?:已(?:经)?)?(?:安装|装)(?:了哪些|了什么|过的|的)\s*(?:技能|skills?)?$/.test(q);
  const local = personalList ? [q] : /^(?:(?:帮我|给我|请|只|仅|查|找|看|搜|一下|现在|我|在)\s*)*本机(?:上)?\s*(?:已经?(?:安装|装)了?(?:哪些|什么|的)?|(?:安装|装)了哪些|有哪些|有没有)\s*/.exec(q);
  if (local) {
    q = trim(q.slice(local[0].length));
    if (/^(?:技能|skills?)?$/.test(q)) q = '本机已装';
  }
  // 限定检索来源的口述和目录列表问法。后续仍按原始名称做精确匹配。
  q = q.replace(/^用\s*(?=员工助手|官方市场|内源仓库)/, '');
  q = q.replace(/(?:(?:只|仅)?从|只在|仅在|^去|^到)\s*(员工助手|官方市场|内源仓库|dsh)\s*(?:里面|里|上)?\s*(?:安装|下载|导入|查找|搜索|找找?|搜搜?)\s*/, '$1 ');
  q = q.replace(/(?:查看|看看|看|列一下|列出)\s*(?=(?:员工助手|官方市场|内源仓库|dsh)\s*(?:的|里|上|有|技能|skills?|插件|扩展))/, '');
  if (/(?:技能|(?<![\w.@/-])skills?|插件|扩展)\s*(?:清单|列表|都?有哪些|都?有什么|有啥)?\s*呢?$/.test(q)) {
    q = trim(q.replace(/(?:都?有哪些|都?有什么|有啥)呢?/g, ' ').replace(/(?:清单|列表)呢?$/, ''));
  }
  if (/^dsh\s*插件市场$/.test(q)) q = 'dsh 插件';
  q = q.replace(/\bdsh\s*(?:的\s*)?专用\s*(?=插件|扩展)/g, 'dsh ');
  const purpose = q;
  const typed = /(?:插件|扩展|连接器|命令行|(?:^|\s)(?:mcp|plugin|cli))\s*(?:吗|吧|呢)?$/.exec(q)?.[0]?.trim();
  const kind = !typed ? '' : /连接器|mcp/.test(typed) ? 'mcp' : /命令行|cli/.test(typed) ? 'cli' : 'extension';
  const skillSuffix = /(?:(?:用的|的)\s*(?:通用)?)?\s*(?:技能|(?<![\w.@/-])skills?)(?:\s*(?:怎么|如何)?(?:安装|装|下载))?\s*(?:吗|吧|呢)?$/iu;
  const spoken = !!target || skillSuffix.test(q) || /^(?:请|能不能|帮|给我|我想|我要|有没有|我需要|麻烦|查找|查一下|查下|怎么装|怎么安装|如何安装|找|搜|装|安装|下载|需要|想要|可以)|(?:的|用的)\s*(?:插件|工具)/i.test(q);
  if (spoken) {
    q = trim(q.replace(/^(?:(?:请问|请|我需要|麻烦|帮我把|把|将|帮我去|能不能|可以|帮忙|帮我|给我|我想要|我想|我要|需要|想要|有没有|找一下|查一下|查下|怎么安装|怎么装|如何安装|查找|找个|找|搜一下|搜索|搜|安装一下|安装一个|安装|装一下|装上|装个|装|下载|一个|一款|一种|一下|个|能帮我|能|用来|用于|做|的)\s*)+/u, '')
      .replace(skillSuffix, '').replace(/(?:用的|的)?\s*(?:插件|扩展|工具)\s*(?:吗|吧|呢)?$/i, '')) || (target === 'dsh' && kind === 'extension' ? 'dsh' : purpose);
  }
  if (kind && typed && q.endsWith(typed) && q.length > typed.length) q = trim(q.slice(0, -typed.length).replace(/的$/, ''));
  q = q.replace(/(\S)\s*(?:上的|里面的|里的|的)\s*(?=\S)/g, '$1 ');
  for (const word of ['员工助手', '官方市场', '内源仓库']) {
    if (q.startsWith(word) && q.length > word.length) q = word + ' ' + q.slice(word.length).replace(/^(?:的|里面|里|上)\s*/, '');
  }
  if (only) q = only[1] + ' ' + q;
  q = q.trim().replace(/\s+/g, ' ');
  const whole = groupIndex.get(q);
  const simplify = word => {
    if (groupIndex.has(word)) return word;
    // 仅在去掉口头修饰后确实得到已知用途时才改词，避免截断软件名。
    const task = word.replace(/^(?:有没有|那个|这个)?(?:能|可以)?/, '').replace(/的$/, '');
    if (groupIndex.has(task)) return task;
    const shorter = task.replace(/^(?:自动生成|配一个|配个|查询|查一下|查看|查|写一份|写|生成|制作|做一份|整理|处理|做|管|算|看|读|发|创建|提交|自动|一键)/, '');
    return groupIndex.has(shorter) ? shorter : word;
  };
  const terms = (whole ? [q] : q.replace(/(?:^|\s)(?:算|管|查询|查一下|查看|查|写一份|写|制作|整理|生成)\s+(?=\S)/g, ' ').split(' ')).filter(Boolean).map(simplify);
  const groups = terms.map(t => groupIndex.get(t) || [t]);
  const preferred = local ? '本机已装' : terms.find(t => /^(员工助手|官方市场|内源仓库)$/.test(t));
  const words = terms.filter(t => t !== preferred);
  const remote = words.map(word => /^[a-z0-9][\w.@/-]*$/i.test(word) ? word : (groupIndex.get(word)?.[0] || word)).join(' ');
  const dsh = kind === 'extension' && (target === 'dsh' || terms.includes('dsh'));
  const source = local ? 'local' : (dsh || preferred === '内源仓库') ? 'inner'
    : preferred === '员工助手' ? 'weclaw' : preferred === '官方市场' ? 'cloud' : '';
  return { original, q, target, conflict, kind, source, dsh, terms, preferred, groups, remote: (remote || q).slice(0, 80) };
}
function score(it, query) {
  if (!query.original) return 1;
  if (query.conflict) return 0;
  if (query.dsh && !isDshPlugin(it)) return 0;
  if (query.source && !matchesSource(it, query.source)) return 0;
  if (query.source === 'local' && query.q === '本机已装') return 1;
  const name = String(it.name || '').toLowerCase();
  const kind = kindFor(it);
  // 英文类型词本身也可能是技能原名。组合查询仍严格按指定类型查找。
  const exactSkill = kind === 'skill' && name === query.original;
  if (query.kind && query.kind !== kind && !(exactSkill && /^(?:plugin|mcp|cli)$/.test(name))) return 0;
  if (exactSkill && !query.kind) return 1010;
  const title = String(it.friendlyTitle || it.displayName || name).toLowerCase();
  if (name === query.original || title === query.original) return 1000;
  if (name === query.q || title === query.q) return 960;
  if (it.directoryAlias === query.q) return 950;
  const hay = it.searchText || textOf(it);
  const literal = hay.includes(query.original);
  if (!literal && !query.groups.length) return 0;
  let sum = 0;
  for (let i = 0; i < query.groups.length; i++) {
    const words = query.groups[i];
    let best = 0;
    for (const word of words) {
      if (!hay.includes(word)) continue;
      const applies = name.includes(word) || title.includes(word);
      const points = name === word || title === word ? 160 : name.startsWith(word) || title.startsWith(word) ? 110 : applies ? 80 : 30;
      const rank = points + (applies && (word === query.terms[i] || word === words[0]) ? 48 : 0)
        + (words.length > 1 && word === words[0] && title.startsWith(word) ? 34 : 0);
      if (rank > best) best = rank;
      if (best >= 242) break;
    }
    if (!best) return literal ? 80 : 0;
    sum += best;
  }
  const preferred = query.preferred === '员工助手' ? ['weclaw', 'weclaw-tools', 'curated'].includes(it.source)
    : query.preferred && labels[it.source] === query.preferred;
  const nativePlugin = query.dsh && it.repoName === 'DSH';
  return (nativePlugin || preferred ? 120 : 0) + (literal ? 20 : 0) + Math.round(sum / Math.max(1, query.groups.length));
}
function search(items, input, visible) {
  const query = parseQuery(input);
  if (!query.original) return visible ? items.filter(visible) : items;
  const hits = [];
  for (const item of items) {
    if (visible && !visible(item)) continue;
    const weight = score(item, query);
    if (weight) hits.push({ item, weight });
  }
  return hits.sort((a, b) => b.weight - a.weight).map(x => x.item);
}
function matchesSource(it, source) {
  // 导入的技能仍保留原市场来源。只有实际安装位置能证明已装，不能只看来源或旧登记。
  if (source === 'local') return Array.isArray(it.installedIn) && it.installedIn.length > 0;
  return !source || it.source === source || (source === 'weclaw' && ['curated', 'weclaw-tools'].includes(it.source));
}
function isDshPlugin(it) {
  return it.source === 'inner' && kindFor(it) === 'extension' && (it.dshPlugin || ['DSH', 'ADO'].includes(it.repoName));
}
module.exports = { labels, parseQuery, textOf, score, search, matchesSource, isDshPlugin };
