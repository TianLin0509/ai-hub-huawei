'use strict';

// 布局、旧入口和搜索共用同一份目录。栏目 id 与取值、存储键无关。
const GROUPS = [
  ['look', '界面与侧栏', { general:'侧栏与主页', appearance:'字体与阅读', theme:'主题与动画' }],
  ['sessions', '会话与文件', { display:'输入与会话', files:'文件位置', advanced:'组队与隐私' }],
  ['alerts', '通知与桌宠', { notify:'消息提醒', pet:'桌宠' }],
  ['models', '模型与账号', { accounts:'接入与默认模型', agents:'日常功能', ppt:'PPT 功能', meeting:'会议功能' }],
  ['system', '性能与组件', { resources:'运行负载', components:'功能与组件', server:'服务器监控' }],
  ['support', '更新与帮助', { updates:'版本更新', help:'反馈与帮助' }],
].map(([id, label, pages]) => ({ id, label, pages }));
const TABS = GROUPS.flatMap(g => Object.entries(g.pages).map(([id, label]) => ({ id, label, group:g.id })));
function pathFor(tab) {
  const normalized = tab === 'background' ? 'resources' : tab;
  const g = GROUPS.find(g => g.pages[normalized]);
  return g ? ['设置', g.label, g.pages[normalized]].join(' → ') : '设置';
}

// 触发原控件，继续由各模块处理权限、加载状态、版本差异和业务操作。
const ACTIONS = [
  ['general','options-rail-wide','加宽导航栏','让图标和名称并排显示，关闭后恢复窄栏。','switch'],
  ['theme','btn-theme','主题与显示预设','选择主题，或调整电脑和手机的显示参数。','选择主题'],
  ['theme','options-appearance','AI 头像与图标','更换模型头像与导航图标。','选择图标'],
  ['theme','options-home-bg','主页背景','更换首页插图。','选择背景'],
  ['display','options-scheduled-prompts','定时发送任务','查看、暂停或管理会话和群聊的发送计划。','管理任务'],
  ['display','options-shortcuts','快捷键','查看当前可用的键盘操作。','查看快捷键'],
  ['resources','options-suspend-idle','自动休眠 · 5 小时','立即检查长时间没有输入输出的会话。','立即扫描'],
  ['components','options-optional-features','可选功能','选择要启用的功能。','管理功能'],
  ['components','options-env-check','功能体检与组件中心','检查运行环境，安装或修复缺少的组件。','检查与修复'],
  ['updates','options-check-update','检查更新','检查公司内源的新版本。','检查更新'],
  ['updates','options-versions','版本与回退','查看可用的历史版本。','查看版本'],
  ['updates','options-whats-new','更新日志','查看各版本的新增功能与修复。','查看日志'],
  ['help','options-feature-guide','功能大全','按任务查找使用方法。','打开指南'],
  ['help','options-feedback','一键反馈','描述使用中遇到的问题。','填写反馈'],
  ['help','options-join-group','一键入群','建议进用户群交流使用经验，点击即用本机 WeLink 账号加入。','一键入群'],
  ['help','options-feedback-mine','我的反馈','查看已提交的问题和回复。','查看记录'],
].map(([tab, id, title, note, cta]) => ({ tab, id, title, note, cta }));

const TARGETS = [
  ['general','cfg-rail-mode','左侧功能栏',['精简侧栏','完整侧栏','6 大类','左侧功能归成 6 类','侧边栏','精简导航'],'在精简侧栏（默认）、完整侧栏和 6 大类分组之间单选切换。'],
  ['general','cfg-module-visibility','左侧栏模块显示',['模块显隐','隐藏模块','自定义侧栏','精简界面','模块开关'],'默认全部开启；可按需隐藏自己不用的左侧栏入口，随时恢复。'],
  ['general','cfg-home-layout','首页样式',['首页布局','主页布局','主页样式']],
  ['general','cfg-ui-language','界面语言',['中文','英文','language']],
  ['general','cfg-codeagent-quota-placement','号池额度栏位置',['剩余额度']],
  ['appearance','cfg-ui-zoom','界面大小',['字太小','放大','缩放','字体大小']],
  ['appearance','cfg-session-title-font','会话栏标题字号',['标题字号']],
  ['appearance','cfg-ui-font-family','界面字体',['换字体']],
  ['appearance','cfg-card-font-size','正文字号',['字太小','卡片字号']],
  ['appearance','cfg-card-font-family','字体风格',['正文字体']],
  ['theme','cfg-boot-splash-frequency','启动动画',['开场动画','关闭动画']],
  ['display','cfg-composer-enter','回车键',['回车换行','回车发送','换行','误发','enter']],
  ['display','cfg-card-open-at-question','打开时定位到最新提问'],
  ['display','cfg-card-selection-ask','卡片选中文字后浮出问一下'],
  ['display','cfg-session-details-usage','会话目录显示 Token 用量'],
  ['display','cfg-skill-market','使用新版技能与 MCP 市场',['技能市场','MCP 市场','旧版市场'],'开启后可按工具筛选技能和 MCP，关闭后切回旧版市场。'],
  ['display','cfg-roundtable-gate','AI 圆桌自动放行公司网络确认页',['放行','接受风险','公司网络拦截','圆桌打不开'],'圆桌里的 AI 网页被公司网络拦下时自动点确认，最多 3 次。'],
  ['display','cfg-auto-archive','会话自动归档',['自动归档','一键归档','会话归档','关闭自动归档','归档设置'],'手动一键归档旧会话，或开启/关闭按时长自动归档（默认关闭）。'],
  ['files','cfg-workspace-root','新建会话默认工作目录',['工作目录','项目目录','会话目录']],
  ['files','cfg-work-file-root','Hub 工作文件根目录',['改到D盘','D盘','文件位置','C盘','换盘','存储','工作目录']],
  ['files','cfg-operations-restore-root','Checkpoint 恢复目录',['检查点']],
  ['advanced','cfg-team-auto-approve','负责人组队自动批准',['自动批准']],
  ['advanced','cfg-team-member-permission-mode','群聊与组队成员权限模式',['安全模式','开放权限','成员守卫','群聊权限']],
  ['notify','cfg-notify-mode','桌面回执',['完成提醒','通知太多','弹窗','右下角']],
  ['notify','cfg-codeagent-cli-notify','CodeAgent 自带的完成提醒',['重复提醒','重复通知']],
  ['notify','cfg-fail-notice','显示执行失败提示',['失败提醒']],
  ['notify','cfg-approval-chime','等你确认时响提示音',['提示音','响铃','静音','声音','审批提醒']],
  ['pet','cfg-hub-pet-enabled','在桌面角落显示桌宠',['桌宠','宠物']],
  ['pet','cfg-hub-pet-role','桌宠角色'],
  ['pet','cfg-hub-pet-mode','说话频率'],
  ['accounts','cfg-model-unavailable-policy','会话原模型不可用时',['模型下线','换模型']],
  ['accounts','cfg-context-windows','各 Agent 上下文窗口',['上下文大小','context window','1M','200K','400K']],
  ['agents','cfg-feature-agents','功能使用的 Agent',['功能模型','助理模型']],
  ['resources','cfg-background-section','低开销模式',['省内存','卡顿','风扇','性能档位']],
  ['meeting','cfg-meeting-section','会议功能',['会议','会议 AI','本地转写','理解间隔','截图区域']],
  ['help','cfg-tool-security-guide','工具选型与信息安全说明',['信息安全','安全说明','工具选型','三工具对比','CodeAgent DSH Claude'],'一屏对比 CodeAgent、DSH 与 Claude Code 强项，并说明本机直连的信息安全口径。'],
];
function settingsIndex(items) {
  const indexed = new Map(TARGETS.map(t => ['#' + t[1], t]));
  const actions = new Map(ACTIONS.map(a => ['#' + a.id, a]));
  const seen = new Set();
  const result = items.map(item => {
    const target = item.steps?.find(s => s.highlight)?.highlight;
    const first = item.steps?.[0]?.click;
    const action = actions.get(first);
    if (action) {
      seen.add(first);
      if (action.cta === 'switch') return { ...item, where:pathFor(action.tab), aliases:['导航显示文字','宽版侧栏','窄版侧栏'] };
      return { ...item, where:pathFor(action.tab) + (item.kind === 'optional' ? ' → ' + action.title : '') };
    }
    if (first !== '#options-settings') return item;
    const spec = indexed.get(target);
    let tab = spec?.[0];
    if (!tab && typeof target === 'object') tab = target.selector === '.company-api-settings-entry' ? 'accounts'
      : ({ '助理桌宠':'pet', '普通会话卡片':'appearance', '工作台服务器状态':'server', '实验：结构化主通道':'accounts', '负责人组队':'advanced', '隐私':'advanced' })[target.text];
    if (!tab && typeof target === 'string') {
      if (target.startsWith('#cfg-aliyun-')) tab = 'server';
      if (target.startsWith('#cfg-structured-primary-')) tab = 'accounts';
      if (target.startsWith('#cfg-community-')) tab = 'advanced';
    }
    if (target) seen.add(target);
    const entry = { ...item, where:pathFor(tab) };
    if (!entry.desc && spec?.[4]) entry.desc = spec[4];
    if (spec?.[3]) entry.aliases = [...new Set([...(item.aliases || []), ...spec[3]])];
    return entry;
  });
  for (const [target, [tab,id,name,aliases,desc = '']] of indexed) {
    if (!seen.has(target)) result.push({ id:'settings-' + id, kind:'config', name, aliases, where:pathFor(tab), desc,
      steps:[{ click:'#options-settings', unless:'#config-modal:not(.hidden) #config-main-view:not(.hidden)' }, { highlight:target }] });
  }
  return result;
}
module.exports = { GROUPS, TABS, ACTIONS, settingsIndex, pathFor };
