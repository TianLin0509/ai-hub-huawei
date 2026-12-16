'use strict';
// 公司内源（openx 社区上本产品的项目）。enabledInEdition 表示「这是公开版」：
// 公开版：程序更新和组件都先走内源，之后 GitHub → 阿里云（2026-11-16 定）。
// 成员版（2026-11-18 用户改定）：组件（转写、DSH 等 CLI、PPT Doctor、桌宠、外观、会议室组件）也先走内源，之后按原顺序走阿里云高速等外网源；
// 2026-11-19 起只发统一包（专用扩展代码加密在包内，core/sealed-modules.js）：成员版与公开版都只认内源上的统一包版本，不再有 member-v<版本>。
// R29/R35（2026-11-24 用户定）：程序更新与所有组件下载只走内源，没有开关、不再落回外网源（openx-source.js active）。
const FILE_SITE = 'https://openx.huawei.com/';
const PROJECT_PAGE = 'https://openx.huawei.com/AI-Hub-Huawei';

function deriveCodehubIssue(fileSite = FILE_SITE, projectPage = PROJECT_PAGE, projectId = 2052251) {
  let origin = '';
  let slug = '';
  try {
    const domain = new URL(fileSite).hostname.toLowerCase().split('.').slice(-2).join('.');
    if (/^[a-z0-9-]{2,30}\.[a-z]{2,10}$/.test(domain)) origin = `https://open.codehub.${domain}`;
  } catch { origin = ''; }
  try {
    slug = new URL(projectPage).pathname.replace(/^\/+|\/+$/g, '');
  } catch { slug = ''; }
  const repoPath = slug ? `/innersource/${slug}_G/${slug}` : '';
  const repoUrl = origin && repoPath ? `${origin}${repoPath}` : '';
  return {
    projectId: Number(projectId) || 0,
    origin,
    repoPath,
    repoUrl,
    issuesUrl: repoUrl ? `${repoUrl}/issues` : '',
    newIssueUrl: repoUrl ? `${repoUrl}/issues/new` : '',
    apiPath: projectId ? `/api/v4/projects/${Number(projectId)}/issues` : '',
  };
}

module.exports = {
  // 2026-11-19 统一包：成员版（迁移版）也只认内源上的统一包，两版取同一份。
  enabledInEdition: true,
  api: 'https://openx.huawei.com/openxApi/project/version/release/query/',
  projectId: 7938,
  // R55（2026-11-27）：版本索引发布的 id。内源的版本列表接口改为要求登录后，客户端用 by_id（匿名可读）读这个发布的描述来代替列表，
  // 格式见 openx-source.js parseIndex，由发版流水线每次发布后更新。0 = 还没建，列表要求登录时如实提示、不兜底。
  indexReleaseId: 12787,   // 2026-11-28 在内源建好的 hub-index 发布
  // 2026-11-29（任务书 A · L1）：内源 Pages 静态站上的全量版本索引 hub-index.json（匿名可读、no-cache，发版流水线每次发布后生成），
  // 形如 https://openx.huawei.com/gitbook/project/7938/<仓库名>/_book/hub-index.json。检查更新、组件、回退、找完整包、收件机地址都先读它，
  // 读不到再走 indexReleaseId 等老路。2026-11-29 01:07 开通并实测匿名 200（application/json、no-cache）。环境变量 AI_HUB_OPENX_PAGES_URL 可覆盖（写 0 关掉），测试用。
  pagesIndexUrl: 'https://openx.huawei.com/gitbook/project/7938/AI-Hub-Huawei_hub-pages/_book/hub-index.json',
  // 2026-12-01：命令行工具组件目录（与镜像上同一份带签名的 components.json 原文）也随发版流水线放到 Pages，
  // 组件目录更新不必等 Hub 整包发版。客户端匿名读它、用同一把公钥验签，比程序自带快照新才采用；读不到或验签不过就用自带快照。
  // 环境变量 AI_HUB_OPENX_CLI_CATALOG_URL 可覆盖（写 0 关掉），正式配置只认内源域名的 https 地址（core/cli-tools/installer.js cliCatalogUrl）。
  cliCatalogPagesUrl: 'https://openx.huawei.com/gitbook/project/7938/AI-Hub-Huawei_hub-pages/_book/cli-components.json',
  // 其他内源项目各自的 Pages 索引：{ <项目号>: "<地址>" }（openx-source.js pagesUrlFor 按项目号取）。
  pagesIndexUrlByProject: {
    // 2026-11-29 开通，匿名 200（13 个版本）。
    8214: 'https://openx.huawei.com/gitbook/project/8214/PPT-Doctor_hub-pages/_book/hub-index.json',
  },
  // 2026-11-29：社区黑板（在线人数、分区人数、排行榜）同时写到 Pages 的 community-board.json（匿名可读，黄区、绿区都通），
  // 客户端先读它，读不到或太旧再走下面的 boardReleaseId（要登录）。写入由收件机经 codehub-cli 提交到 hub-pages 分支。
  boardPagesUrl: 'https://openx.huawei.com/gitbook/project/7938/AI-Hub-Huawei_hub-pages/_book/community-board.json',
  // 2026-12-04：社区广场精选工具箱目录（Skill / 规则 / 场景 / 套装，匿名可读，黄绿区都通；读不到时自动回退随包内置精选）。
  plazaCatalogPagesUrl: 'https://openx.huawei.com/gitbook/project/7938/AI-Hub-Huawei_hub-pages/_book/community-plaza.json',
  pagesRepo: { id: 2052251, branch: 'hub-pages', file: 'community-board.json' },
  // 2026-12-01：一键反馈直通内源 CodeHub 仓库 Issue（主机与路径由已有内源地址动态推导，避免硬编码额外域名）。
  codehubIssue: deriveCodehubIssue(FILE_SITE, PROJECT_PAGE, 2052251),
  deriveCodehubIssue,
  // 社区只读黑板发布 id（community-board），建好后填此或由 feedback-receiver.json 下发。
  boardReleaseId: 12887,
  // 附件只接受这个站点同域名及其子域名的 https 地址。
  fileSite: FILE_SITE,
  // 内源上本产品的项目页（项目名、下载量记录用）。
  projectPage: PROJECT_PAGE,
  // 2026-11-29：给用户的手动下载入口改为 Pages 上的免登录下载页（发版流水线每次重写，只列附件直链）。
  // 内源下载页的按钮打开的是 /openxApi/.../download1 接口地址，浏览器不带登录令牌，任何人点都回「登陆状态过期或未登陆」。
  downloadPage: 'https://openx.huawei.com/gitbook/project/7938/AI-Hub-Huawei_hub-pages/_book/',
  downloadPageByProject: {
    8214: 'https://openx.huawei.com/gitbook/project/8214/PPT-Doctor_hub-pages/_book/',
    // 2026-12-13：AI圆桌lite（Chrome 扩展）的免登录下载页。AI 网页、网页圆桌遇到登录、人机验证、额度、网页打不开时，
    // 出错提示旁的「获取 AI圆桌lite」用系统浏览器打开它（core/web-roundtable/lite-hint.js）。Pages 另一条线在开通，开通前可能 404。
    8279: 'https://openx.huawei.com/gitbook/project/8279/AI-Roundtable-Lite_hub-pages/_book/',
  },
};
