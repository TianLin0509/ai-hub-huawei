'use strict';
// 超级技能与办公插件广场 · 用户视角三层防淹没（2026-12-09）：纯函数，主进程与界面共用，不碰文件、不联网。
//   第一层：按「我今天要干的活」分 6 大场景 + 我已装的，首屏每类只给前 12 张最热门精品；
//   第二层：同一个技能多个来源（本机已装 / 员工助手 / 社区精选 / CodeAgent 市场 / 官方市场）合并成 1 张卡，优先最稳可直装的渠道；
//   第三层：按需搜全公司官方市场（agentcenter-cloud.js），装官方技能走官方 agentcenter 命令行（buildAgcArgs 只拼白名单参数）。
// 精选清单里的下载量是官方市场 2026-12-09 实测值（调研报告 m13 §2.3–2.5、m16 §2.1），没有实测数的条目不写数字。

const SCENES = Object.freeze([
  { id: 'newcomer', icon: '🌟', label: '新人必装', hint: '人人每天都能立刻用上的王牌技能，先装这几款' },
  { id: 'office', icon: '🏢', label: '行政与日常办公', hint: '差旅、请假、工时、报销、会议纪要和 Office 套件，不写代码也能省半小时' },
  { id: 'dev', icon: '💻', label: '写代码与审代码', hint: 'MR 检视、调用链图谱、C/C++ 安全审查、CI 失败自愈、单测生成' },
  { id: 'knowledge', icon: '🔎', label: '查内网知识与排障', hint: '3MS / Wiki 检索、DTS 缺陷单、工单分析、现网故障排查' },
  { id: 'pro', icon: '📡', label: '无线与专业领域', hint: '无线、网元、鸿蒙等按岗位取用的专业套件' },
  { id: 'connectors', icon: '🔌', label: '官方连接器与工具', hint: 'MCP 连接器与官方命令行：装上后 AI 能直接连公司系统' },
  { id: 'installed', icon: '✅', label: '我已装的', hint: '本机 Claude / CodeAgent / DSH / Codex · pi 已装的技能' },
]);
const SCENE_IDS = new Set(SCENES.map(s => s.id));
const SCENE_LABEL = Object.freeze(Object.fromEntries(SCENES.map(s => [s.id, `${s.icon} ${s.label}`])));
const SHOWCASE_LIMIT = 12;

// kind：skill / mcp / cli / extension（官方市场的资产类型）；channels：这个技能平时从哪儿来（weclaw＝员工助手自带，cloud＝官方市场）。
// cert：company＝公司认证；dl：官方市场下载量（12-09 实测）。title 是给普通用户看的中文名，line 是一句人话说明。
const CURATED = Object.freeze([
  // 🌟 新人必装
  { name: 'agentcenter-skill-finder', kind: 'skill', scene: 'newcomer', newcomer: true, channels: ['cloud'], dl: 93739, title: '对话里搜装全库技能', line: '在 AI 对话里说一句「帮我找个查 DTS 的技能」，它就从全公司官方市场搜出来帮你装好' },
  { name: 'weclaw-meeting-wenote', kind: 'skill', scene: 'newcomer', newcomer: true, channels: ['weclaw'], tags: ['office'], title: '会议纪要与待办提取', line: '会议录音或记录一键整理成纪要，自动列出谁负责什么、什么时候交' },
  { name: 'message-summary-analysis', kind: 'skill', scene: 'newcomer', newcomer: true, channels: ['weclaw'], tags: ['office'], title: 'WeLink 消息汇总', line: '群里刷屏没空看？一键汇总要点、待办和 @我的消息' },
  { name: 'ppt', kind: 'skill', scene: 'newcomer', newcomer: true, channels: ['weclaw'], tags: ['office'], title: 'PPT 速读与生成', line: '读懂一份胶片，或按提纲直接生成一份 PPT' },
  { name: 'docx', kind: 'skill', scene: 'newcomer', newcomer: true, channels: ['weclaw'], tags: ['office'], title: 'Word 文档速读与生成', line: '长文档几秒读完给要点，也能按要求写出 Word 文档' },
  { name: 'weclaw-search', kind: 'skill', scene: 'newcomer', newcomer: true, channels: ['weclaw'], tags: ['knowledge'], title: '内网 3MS / Wiki 查资料', line: '用大白话问，帮你在公司内网的 3MS、Wiki 里找到答案和原文链接' },
  { name: 'codehub-mr-review', kind: 'skill', scene: 'newcomer', newcomer: true, channels: ['cloud'], dl: 36297, tags: ['dev'], title: 'CodeHub MR 自动检视', line: '贴一个 MR 链接或本地改动，自动检视风险并出一份中文报告' },
  // 🏢 行政与日常办公
  { name: 'etravel', kind: 'skill', scene: 'office', channels: ['weclaw'], title: '差旅预订', line: '出差订票订酒店，按差旅标准一步步帮你填' },
  { name: 'personal-leave', kind: 'skill', scene: 'office', channels: ['weclaw'], title: '请假申请', line: '说清哪天请什么假，帮你走完请假流程' },
  { name: 'ihr-flow', kind: 'skill', scene: 'office', channels: ['weclaw'], title: '人事流程与考勤', line: 'iHR 里的考勤异常、证明开具等人事流程一处办' },
  { name: 'itimes-timesheet', kind: 'skill', scene: 'office', channels: ['weclaw'], title: '工时填报', line: '按本周日程自动整理工时，帮你填好再确认提交' },
  { name: 'itimes-approve', kind: 'skill', scene: 'office', channels: ['weclaw'], title: '工时审批', line: '主管批量查看、核对、审批团队工时' },
  { name: 'auto-sse', kind: 'skill', scene: 'office', channels: ['weclaw'], title: '报销自检', line: '提交报销前先自检票据和规则，少被退单' },
  { name: 'weclaw-onebox-word', kind: 'skill', scene: 'office', channels: ['weclaw'], title: 'OneBox Word 在线文档', line: '直接读写 OneBox 云盘里的 Word 文档' },
  { name: 'weclaw-onebox-excel', kind: 'skill', scene: 'office', channels: ['weclaw'], title: 'OneBox 在线表格', line: '直接读写 OneBox 云盘里的表格，汇总统计不用手抄' },
  { name: 'weclaw-onebox-ppt', kind: 'skill', scene: 'office', channels: ['weclaw'], title: 'OneBox 在线 PPT', line: '在 OneBox 云盘里直接生成和修改胶片' },
  { name: 'xlsx', kind: 'skill', scene: 'office', channels: ['weclaw'], title: 'Excel 表格处理', line: '读表、清洗、透视、出图，一句话完成表格活' },
  { name: 'pdf', kind: 'skill', scene: 'office', channels: ['weclaw'], title: 'PDF 速读与处理', line: '读 PDF、提取表格、合并拆分一步到位' },
  { name: 'weclaw-todo', kind: 'skill', scene: 'office', channels: ['weclaw'], title: '待办管理', line: '把聊天和会议里冒出来的事记成待办，到点提醒' },
  { name: 'myagent-email-send', kind: 'skill', scene: 'office', channels: ['weclaw'], title: '邮件起草与发送', line: '按要点起草正式邮件，确认后再发出' },
  { name: 'PPT-Generator-Extension', kind: 'extension', scene: 'office', channels: ['cloud'], title: 'PPT 一键生成套件', line: '按主题和提纲直接生成整套胶片（官方市场热门插件）' },
  { name: 'weq-aidk', kind: 'extension', scene: 'office', channels: ['cloud'], title: 'WeQ 官方办公套件', line: 'WeQ 官方出品的办公提效插件合集' },
  { name: 'welink-cli', kind: 'skill', scene: 'office', channels: ['cloud'], dl: 31500, title: 'WeLink 全能助手', line: '消息、会议、云空间、邮件、日历、通讯录都能让 AI 帮你操作' },
  // 💻 写代码与审代码
  { name: 'sophiex-mr-reviewer', kind: 'skill', scene: 'dev', channels: ['cloud'], dl: 178077, title: 'MR 端到端检视（SophieX）', line: '取 MR 详情、同步分支、分析风险、回写检视意见一条龙' },
  { name: 'sophiex-cr-reviewer', kind: 'skill', scene: 'dev', channels: ['cloud'], dl: 192927, title: 'CR 端到端检视（SophieX）', line: 'CodeHub CR 从取详情到回写意见全自动' },
  { name: 'sophiex-code-reviewer', kind: 'skill', scene: 'dev', channels: ['cloud'], dl: 166142, title: '系统化代码风险检视', line: '按内存安全、注入、并发、资源、信息泄露等 9 类风险逐项检视' },
  { name: 'mr-reviewer', kind: 'skill', scene: 'dev', channels: ['cloud'], dl: 147341, cert: 'company', title: 'MR 风险分析与验证建议', line: '贴 MR 链接，自动分析风险、给验证建议并推送 WeLink 通知' },
  { name: 'code-tree-graph', kind: 'skill', scene: 'dev', channels: ['cloud'], dl: 60109, title: '代码调用链图谱', line: '基于语法树画出符号关系和调用链，改一处先看影响面' },
  { name: 'resource-leak-for-aduit', kind: 'skill', scene: 'dev', channels: ['cloud'], dl: 57887, title: 'C/C++ 资源泄漏审查', line: '追踪异常路径上没释放的内存、句柄和锁' },
  { name: 'function-return-value-unchecked-for-aduit', kind: 'skill', scene: 'dev', channels: ['cloud'], dl: 57847, title: 'C/C++ 返回值与空指针审查', line: '找出内存分配、系统调用返回值没校验的地方' },
  { name: 'interface-missing-authentication-for-aduit', kind: 'skill', scene: 'dev', channels: ['cloud'], dl: 57815, title: '接口缺失鉴权审查', line: '找出网络、RPC、IPC 和动态库导出入口里漏掉的鉴权' },
  { name: 'ci-self-healing', kind: 'skill', scene: 'dev', channels: ['cloud'], dl: 43037, cert: 'company', title: 'CI 失败自愈', line: '诊断编译、测试失败的原因，改代码并重新验证到通过' },
  { name: 'developer-test-agent', kind: 'extension', scene: 'dev', channels: ['cloud'], dl: 5868983, cert: 'company', title: '单元测试自动生成', line: '多语言单测生成、编译修复、覆盖率门禁一次搞定' },
  { name: 'codebase-win', kind: 'extension', scene: 'dev', channels: ['cloud'], dl: 431845, title: '代码库探索图谱（Windows）', line: '让 AI 先读懂整个代码库的结构再动手' },
  { name: 'git-ai', kind: 'skill', scene: 'dev', channels: ['cloud'], dl: 3439477, cert: 'company', title: 'AI 代码占比追踪', line: '统计仓库里 AI 生成代码的占比，团队度量用' },
  // 🔎 查内网知识与排障
  { name: 'weclaw-wiki', kind: 'skill', scene: 'knowledge', channels: ['weclaw'], title: 'Wiki 查阅与整理', line: '读公司 Wiki 页面，帮你提炼要点或整理成文档' },
  { name: 'weclaw-knowledge', kind: 'skill', scene: 'knowledge', channels: ['weclaw'], title: '个人知识库问答', line: '把常看的资料收进知识库，随时提问' },
  { name: 'itsmnext-ticket-analysis-pro', kind: 'skill', scene: 'knowledge', channels: ['weclaw'], title: 'ITSM 工单分析', line: '批量看工单，归类根因、找出高频问题' },
  { name: 'sre-issue-workflow', kind: 'skill', scene: 'knowledge', channels: ['cloud'], dl: 5306, title: '运维问题单全流程', line: '建单、跟踪、回填，问题单全流程一句话驱动' },
  { name: 'playwright-mcp-browser', kind: 'skill', scene: 'knowledge', channels: ['cloud'], dl: 6245, title: '内网网页代查', line: '让 AI 打开 3MS、Wiki、DTS 等内网网页帮你查' },
  { name: '3ms-blog-ops', kind: 'skill', scene: 'knowledge', channels: ['cloud'], dl: 571, title: '3MS 博客与文档库', line: '纯接口读写 3MS 博客和文档库，不用开浏览器' },
  // 📡 无线与专业领域
  { name: 'wxlaas-Mcp-Server', kind: 'mcp', scene: 'pro', channels: ['cloud'], title: '无线 LaaS 测试环境', line: '让 AI 直接申请、查看无线测试环境' },
  { name: 'harmonyos-code-reviewer', kind: 'skill', scene: 'pro', channels: ['cloud'], dl: 70902, title: '鸿蒙 ArkTS 代码检视', line: 'HarmonyOS / ArkTS 专项 MR 与 CR 检视' },
  { name: 'arkts-security-reviewer-for-aduit', kind: 'skill', scene: 'pro', channels: ['cloud'], dl: 57953, title: 'ArkTS 安全漏洞审计', line: '鸿蒙应用 ArkTS 代码的安全漏洞审计' },
  { name: 'execute-ne-cmd', kind: 'skill', scene: 'pro', channels: ['cloud'], dl: 52925, title: '网元 MML 命令执行', line: '让 AI 在网元上执行底层 MML 命令并解读结果' },
  { name: 'file-to-ne', kind: 'skill', scene: 'pro', channels: ['cloud'], dl: 44583, title: '网元自动换包', line: '网元与设备软件包自动上传和替换' },
  { name: 'snmp-mcp', kind: 'mcp', scene: 'pro', channels: ['cloud'], title: 'SNMP 设备直连', line: '让 AI 通过 SNMP 直接读设备状态' },
  { name: 'netconf-mcp', kind: 'mcp', scene: 'pro', channels: ['cloud'], title: 'NETCONF 设备直连', line: '让 AI 通过 NETCONF 下发和核对设备配置' },
  { name: 'weda_desktop_mcp', kind: 'mcp', scene: 'pro', channels: ['cloud'], title: '无线硬件协同桌面', line: '无线硬件角色工作台，按需取用' },
  { name: 'mae-uc-analysis-skill', kind: 'skill', scene: 'pro', channels: ['cloud'], title: 'MAE-M 用例分析', line: '无线网管 MAE-M 系列：需求到用例的分析' },
  // 🔌 官方连接器与工具（MCP / CLI）
  { name: 'Codehub-Mcp-Server', kind: 'mcp', scene: 'connectors', channels: ['cloud'], dl: 17311, title: 'CodeHub 连接器', line: '装上后 AI 能直接查仓库、看 MR、管项目' },
  { name: 'w3_search_tool', kind: 'mcp', scene: 'connectors', channels: ['cloud'], dl: 10770, title: 'w3 搜索连接器', line: '装上后 AI 能直接搜 w3 信息' },
  { name: 'DTS-MCP-Server', kind: 'mcp', scene: 'connectors', channels: ['cloud'], dl: 5430, tags: ['knowledge'], title: 'DTS 缺陷单连接器', line: '装上后 AI 能直接查问题单、看进展' },
  { name: 'wiki-mcp', kind: 'mcp', scene: 'connectors', channels: ['cloud'], dl: 5067, tags: ['knowledge'], title: 'Wiki 连接器', line: '装上后 AI 能直接读写公司 Wiki' },
  { name: 'excel-mcp-server', kind: 'mcp', scene: 'connectors', channels: ['cloud'], dl: 7102, title: 'Excel 连接器', line: '装上后 AI 能直接打开和修改本机 Excel 文件' },
  { name: 'welink-msg', kind: 'mcp', scene: 'connectors', channels: ['cloud'], dl: 4465, title: 'WeLink 消息连接器', line: '装上后 AI 能直接给 WeLink 发消息' },
  { name: 'cloudtmss-mcp-server', kind: 'mcp', scene: 'connectors', channels: ['cloud'], dl: 1364, title: '云 TMSS 测试连接器', line: '装上后 AI 能直接查测试用例、迭代和结果' },
  { name: 'tmss-mcp-server', kind: 'mcp', scene: 'connectors', channels: ['cloud'], title: 'TMSS 测试连接器', line: '装上后 AI 能直接操作测试资源与用例' },
  { name: 'LmtAgent_MCP_Server', kind: 'mcp', scene: 'connectors', channels: ['cloud'], tags: ['knowledge'], title: '现网故障树连接器', line: '装上后 AI 能直接查 FMS 故障树和排障案例' },
  { name: 'drawio', kind: 'mcp', scene: 'connectors', channels: ['cloud'], title: '架构图绘制连接器', line: '装上后 AI 能直接画架构图、时序图并实时预览' },
  { name: 'wiki-cli', kind: 'cli', scene: 'connectors', channels: ['cloud'], dl: 8766, title: 'Wiki 官方命令行', line: '装上后 AI 能读写 5 大内部 Wiki 域的文档和评论' },
  { name: 'dts-cli', kind: 'cli', scene: 'connectors', channels: ['cloud'], dl: 2635, title: 'DTS 官方命令行', line: '装上后 AI 能直接查改公司 DTS 缺陷单' },
  { name: 'codehub-cli', kind: 'cli', scene: 'connectors', channels: ['cloud'], dl: 1289, title: 'CodeHub 官方命令行', line: '装上后 AI 能用结构化命令操作 CodeHub' },
]);
const CURATED_BY_KEY = new Map(CURATED.map(c => [nameKey(c.name), c]));
const CURATED_STAT_DATE = '2026-12-09';

/** 同名判断用的键：小写、去掉末尾 @版本 与市场后缀（开头的 @作用域/ 保留，如 @tools/pkg）；员工助手导入后的目录名 weclaw-<名> 与原名视为同一个。 */
function nameKey(name) {
  return String(name || '').trim().toLowerCase().replace(/(.)@[^@/]*$/, '$1').replace(/[\s_]+/g, '-');
}
// 官方全量目录另收录命令行不支持的编号。版本和普通同名包分开展示，不能借用另一项的安装或移除操作。
function itemNameKey(item) {
  if (item?.source === 'cloud' && String(item.id).startsWith('readonly:')) return '#' + item.id;
  return nameKey(item?.name);
}
function keysOf(item) {
  // 名字为空（或只剩作用域）时按 id 各自成卡，不把不同条目并成一张
  const k = itemNameKey(item) || '#' + String(item && item.id || '');
  const keys = [k];
  if (item.source === 'weclaw' && item.directoryAlias) keys.push(nameKey(item.directoryAlias));
  // 员工助手技能导入后装成 weclaw-<名>：本机已装里的这一份与员工助手原件、官方市场同名件合并
  if (k.startsWith('weclaw-') && k.length > 7 && !CURATED_BY_KEY.has(k)) keys.push(k.slice(7));
  return keys;
}

// 关键词归场景：先命中先得。专业领域排在写代码前面，免得无线、鸿蒙检视被归到通用研发里。
const SCENE_RULES = [
  ['connectors', /\bmcp\b|mcp[-_]?server|连接器/i],
  ['pro', /无线|wireless|wxlaas|基站|网元|\bne\b|mml|snmp|netconf|5g|lte|nr\b|射频|鸿蒙|harmony|arkts|ohos|mae-m|maem|单板|芯片|数通|光网络|光传送/i],
  ['office', /工时|timesheet|itimes|考勤|请假|休假|leave|差旅|etravel|travel|报销|sse\b|ihr|\bhr\b|审批|人事|薪酬|会议|meeting|纪要|wenote|日程|待办|\btodo|邮件|mail|ppt|幻灯|胶片|slides?|word|excel|docx?\b|xlsx?\b|pdf|onebox|文档|表格|办公|welink|消息|群聊|通讯录/i],
  ['knowledge', /3ms|wiki|知识|检索|搜索|search|查资料|dts|缺陷|问题单|工单|itsm|故障|排障|fms|lmt|告警|alarm|运维|sre|w3\b/i],
  ['dev', /代码|编程|开发|研发|检视|review|\bmr\b|\bcr\b|codehub|git|code|debug|测试|单测|\btest|ut\b|ci\b|编译|build|重构|refactor|安全审|audit|aduit|leak|泄漏|cli\b|脚本|script|api\b|仿真/i],
];
function assetKind(item) {
  return item.cloudKind || item.kind || (item.marketKind === 'plugin' ? 'extension' : 'skill');
}
function classifyScene(item = {}) {
  const candidate = curatedFor(item);
  const curated = !item.kind && !item.cloudKind && !item.marketKind && !item.source || candidate?.kind === assetKind(item) ? candidate : null;
  if (curated) return curated.scene === 'newcomer' ? (curated.tags?.[0] || 'office') : curated.scene;
  if (item.kind === 'mcp' || item.kind === 'cli' || item.marketKind === 'mcp') return 'connectors';
  const text = `${item.name || ''} ${item.displayName || ''} ${item.description || ''} ${(item.tags || []).join(' ')}`;
  for (const [scene, re] of SCENE_RULES) if (re.test(text)) return scene;
  // 旧分类兜底：办公文档 / PPT / WeLink / 内网办事都算日常办公，研发算写代码
  if (['office', 'ppt', 'welink', 'intranet'].includes(item.category)) return 'office';
  if (item.category === 'dev') return 'dev';
  return 'office';
}

// 来源可靠度：数字越大越优先当这张卡的主渠道（本机最稳、可直装的在前）。
function channelRank(item) {
  if (!item) return 0;
  if (item.use === 'installed') return 100;
  // 只展示的条目（内源索引、官方目录、员工助手插件与 MCP）：同名时可用的排前面
  if (item.use === 'unavailable' && ['inner', 'cloud', 'weclaw-tools'].includes(item.source)) return 1;
  if (item.source === 'weclaw' && item.use === 'ok') return 90;
  if (item.source === 'remote' || item.source === 'community') return 80;
  if (item.source === 'agentcenter' && item.use === 'ok') return 70;
  if (item.source === 'cloud') return 60;
  if (item.source === 'weclaw') return item.use === 'fix' ? 50 : 45;
  if (item.source === 'inner' && item.use === 'ok') return item.packageCheck === 'ready' ? 48 : 44;
  if (item.source === 'local') return 40;
  return 10;
}
const SOURCE_NAME = Object.freeze({ weclaw: '员工助手', local: '本机已装', agentcenter: 'CodeAgent 市场', community: '社区精选', remote: '社区精选', cloud: '官方市场', curated: '员工助手（待同步）', 'codeagent-expert': 'CodeAgent 专家' });

function curatedFor(item) {
  return CURATED_BY_KEY.get(nameKey(item.name)) ||
    (item.source === 'weclaw' ? CURATED_BY_KEY.get(nameKey(item.directoryAlias)) : undefined);
}

/**
 * 同名多源合并去重：同一个技能只留 1 张卡，主渠道取 channelRank 最高的那份，
 * 角标列出合并了哪些来源（mergedSources），已装状态与真实下载量取各来源里最好的。
 */
function mergeByName(items = []) {
  const groups = new Map(); // key -> { list:[] }
  const order = [];
  for (const it of items) {
    if (!it || !it.id) continue;
    // 专用插件与普通扩展走不同安装器，不按名字互相替代。
    const group = it.dshPlugin ? 'dsh-plugin' : assetKind(it);
    const keys = keysOf(it).map(key => group + ':' + key);
    let hit = null;
    for (const k of keys) if (groups.has(k)) { hit = groups.get(k); break; }
    if (hit && it.source === 'inner' && it.folder && hit.list.some(x =>
      x.source === 'inner' && x.folder && (x.repoName !== it.repoName || x.folder !== it.folder))) {
      hit = groups.get('folder:' + it.id) || { list: [] };
      if (!hit.list.length) { order.push(hit); groups.set('folder:' + it.id, hit); }
    }
    if (!hit) { hit = { list: [] }; order.push(hit); }
    hit.list.push(it);
    for (const k of keys) if (!groups.has(k)) groups.set(k, hit);
  }
  return order.map(({ list }) => {
    const sorted = [...list].sort((a, b) => channelRank(b) - channelRank(a));
    const main = sorted[0];
    const sources = [...new Set(sorted.map(x => x.repoName || SOURCE_NAME[x.source] || x.source).filter(Boolean))];
    const installedIn = [...new Set(sorted.flatMap(x => (Array.isArray(x.installedIn) ? x.installedIn : [])))];
    const downloads = Math.max(0, ...sorted.map(x => Number(x.downloads) || 0));
    const likes = Math.max(0, ...sorted.map(x => Number(x.likes) || 0));
    const anyInstalled = sorted.some(x => x.use === 'installed');
    const out = { ...main, mergedSources: sources, mergedIds: sorted.map(x => x.id), installedIn };
    if (sorted.length > 1) {
      out.variants = sorted;
      out.searchAliases = [...new Set(sorted.flatMap(x => [x.name, x.displayName, x.friendlyTitle, x.repoName, x.directoryAlias, SOURCE_NAME[x.source]]).filter(Boolean))];
    }
    if (anyInstalled && main.use !== 'installed') out.use = 'installed';
    if (downloads) out.downloads = downloads;
    if (likes) out.likes = likes;
    if (!out.description) out.description = (sorted.find(x => x.description) || {}).description || '';
    // 人话标题与说明：精选清单里有就优先用（英文原名留作小字）
    const curated = curatedFor(main) || sorted.map(curatedFor).find(Boolean);
    if (curated && curated.kind === assetKind(main)) {
      out.friendlyTitle = curated.title;
      out.plainLine = curated.line;
      if (curated.cert) out.cert = curated.cert;
      if (curated.newcomer) out.newcomer = true;
    }
    out.scene = SCENE_IDS.has(main.scene) && main.scene !== 'newcomer' && main.scene !== 'installed' ? main.scene : classifyScene(out);
    return out;
  });
}

/** 精选清单 → 官方市场来源的卡片（只在公司版、官方市场可用时由主进程加入清单）。 */
function curatedCloudItems({ installedNames = new Set() } = {}) {
  return CURATED.filter(c => c.channels.includes('cloud')).map(c => ({
    id: `cloud:${c.kind}:${c.name}`, source: 'cloud', kind: c.kind, name: c.name, displayName: c.name,
    description: c.line, scene: c.scene === 'newcomer' ? (c.tags?.[0] || 'office') : c.scene,
    use: installedNames.has(c.kind + ':' + nameKey(c.name)) || (c.kind === 'skill' && installedNames.has(nameKey(c.name))) ? 'installed' : 'ok', companyOnly: false, deps: [], installedIn: [],
    ...(c.dl ? { downloads: c.dl, statDate: CURATED_STAT_DATE } : {}), ...(c.cert ? { cert: c.cert } : {}),
    cloudKind: c.kind, cloudId: c.name, curated: true,
  }));
}

function popularity(item) { return (Number(item && item.likes) || 0) * 4 + (Number(item && item.downloads) || 0); }
function curatedIndex(item) {
  const i = CURATED.findIndex(c => nameKey(c.name) === nameKey(item && item.name));
  return i < 0 ? Number.MAX_SAFE_INTEGER : i;
}
/** 场景内排序：已装可用的不挤占推荐位；精选清单里排在前面的、真实热度高的靠前。 */
function rankInScene(items, scene) {
  return [...items].sort((a, b) => {
    if (scene !== 'installed') {
      const inst = (a.use === 'installed' ? 1 : 0) - (b.use === 'installed' ? 1 : 0);
      if (inst) return inst;
    }
    const cur = (curatedIndex(a) === Number.MAX_SAFE_INTEGER ? 1 : 0) - (curatedIndex(b) === Number.MAX_SAFE_INTEGER ? 1 : 0);
    if (cur) return cur;
    const pop = popularity(b) - popularity(a);
    if (pop) return pop;
    const ci = curatedIndex(a) - curatedIndex(b);
    if (ci) return ci;
    return String(a.friendlyTitle || a.displayName || a.name || '').localeCompare(String(b.friendlyTitle || b.displayName || b.name || ''), 'zh-CN');
  });
}

function inScene(item, scene) {
  if (scene === 'installed') return item.use === 'installed';
  if (scene === 'newcomer') return !!item.newcomer;
  return item.scene === scene;
}

/**
 * 首屏防淹没：某个场景只给前 limit 张（默认 12），返回 { items, total, more }。
 * query 有值时跨全部场景搜（名字、中文名、说明、标签都算）。
 */
function sceneShowcase(items, { scene = 'newcomer', query = '', limit = SHOWCASE_LIMIT, expanded = false } = {}) {
  const q = String(query || '').trim().toLowerCase();
  let list = (items || []).filter(it => (q ? matches(it, q) : inScene(it, scene)));
  list = rankInScene(list, q ? 'search' : scene);
  const total = list.length;
  const shown = expanded ? list : list.slice(0, Math.max(1, limit));
  return { items: shown, total, more: Math.max(0, total - shown.length) };
}
function matches(it, q) {
  const hay = [it.friendlyTitle, it.displayName, it.name, it.plainLine, it.description, it.author, ...(it.tags || []), ...(it.mergedSources || [])]
    .map(s => String(s || '').toLowerCase()).join(' ');
  return q.split(/\s+/).filter(Boolean).every(w => hay.includes(w));
}
function sceneCounts(items) {
  const out = {};
  for (const s of SCENES) out[s.id] = (items || []).filter(it => inScene(it, s.id)).length;
  return out;
}

/** 卡片能不能一键装（新人包、批量装用）：已装的、要交回员工助手执行的不算；需转换格式的员工助手技能 12-21 起导入时自动转换，算能装。 */
function installable(item) {
  if (!item || !(item.use === 'ok' || (item.use === 'fix' && item.source === 'weclaw'))) return false;
  return ['weclaw', 'remote', 'community', 'agentcenter', 'cloud'].includes(item.source);
}
/** 一键装齐新人必装：已装的自动跳过（幂等），返回 { toInstall:[id], already:[id], unavailable:[{id,reason}] }。 */
function planNewcomerPack(items) {
  const toInstall = [], already = [], unavailable = [];
  for (const it of (items || []).filter(x => x && x.newcomer)) {
    if (it.use === 'installed') already.push(it.id);
    else if (installable(it)) toInstall.push(it.id);
    else unavailable.push({ id: it.id, reason: it.use === 'unavailable' ? (it.unavailableReason || '这台电脑暂时装不了') : it.use === 'delegate' ? '要交员工助手执行' : '这台电脑暂时装不了' });
  }
  return { toInstall, already, unavailable };
}

/**
 * 精选清单里只能从员工助手拿、但本机还没有的：给一张「装员工助手后可用」或「同步后可用」的卡，不让新人包一片空白。
 */
function curatedPlaceholders(existingItems = [], { weclawPresent = false } = {}) {
  const have = new Set();
  for (const it of existingItems) for (const k of keysOf(it)) have.add(k);
  return CURATED.filter(c => c.channels.length === 1 && c.channels[0] === 'weclaw' && !have.has(nameKey(c.name))).map(c => ({
    id: `curated:${c.name}`, source: 'curated', name: c.name, displayName: c.name, description: c.line,
    scene: c.scene === 'newcomer' ? (c.tags?.[0] || 'office') : c.scene, use: 'unavailable', deps: [], installedIn: [],
    unavailableReason: weclawPresent
      ? '你的员工助手里还没有这个公司官方技能：打开员工助手登录一次（它会同步公司技能到本机），再点右上角刷新，这里就能一键导入'
      : '这是员工助手自带的公司官方技能：装上员工助手（公司软件中心可装）并登录一次后，这里就能一键导入',
  }));
}

// ---- 官方命令行（agentcenter，别名 agc）安装参数：只拼白名单，杜绝命令注入 ----
// CodeAgent 要传 cac（#3076/#3057，12-24 读 agentcenter 1.3.8 代码核实）：它把「CodeAgent 3.x」叫 cac，写 ~/.cac.json 的 mcpServers 和 ~/.cac/skills；
// codeAgent 指的是老版 CodeAgent 2，会写进 ~/.config/opencode，命令照样返回成功，但现在的 CodeAgent 看不到。
const AGC_CLIENTS = Object.freeze({ claude: 'claudecode', codeagent: 'cac' });
const AGC_KINDS = new Set(['skill', 'mcp', 'cli', 'extension']);
const AGC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
function validAgcId(id) { return typeof id === 'string' && AGC_ID_RE.test(id); }
function buildAgcArgs({ kind, id, client }) {
  if (!AGC_KINDS.has(kind)) throw new Error('不支持的资产类型');
  if (!validAgcId(id)) throw new Error('技能编号包含不允许的字符');
  if (!Object.values(AGC_CLIENTS).includes(client)) throw new Error('不支持的安装目标');
  if (kind === 'skill') return ['skill', 'add', id, '--client', client, '-g', '-f'];
  if (kind === 'mcp') return ['mcp', 'add', id, '--client', client, '-g', '--force'];
  // #2677：`install <包>` 是按项目清单 agcpm.json 装依赖，空目录必报「agcpm.json文件不存在」；市场单装走各自的 add 子命令。
  if (kind === 'extension') return ['extension', 'add', id, '--client', client, '-g', '-f'];
  return ['cli', 'add', id];
}

module.exports = {
  SCENES, SCENE_IDS, SCENE_LABEL, SHOWCASE_LIMIT, CURATED, CURATED_STAT_DATE, SOURCE_NAME,
  nameKey, itemNameKey, assetKind, curatedFor, classifyScene, mergeByName, curatedCloudItems, curatedPlaceholders, rankInScene, sceneShowcase, sceneCounts,
  installable, planNewcomerPack, AGC_CLIENTS, AGC_KINDS, validAgcId, buildAgcArgs,
};
