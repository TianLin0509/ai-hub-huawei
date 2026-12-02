# AI Hub Community — Agent 安装与开发手册

这里是给用户安装公开版、或给团队借鉴代码的入口。先读 README.md、docs/AGENT-QUICKSTART.md；开发时读 INSTALL.md、docs/ARCHITECTURE.md 和 docs/CUSTOMIZE.md。

## 安装任务

1. 确认 Windows x64、独立目标目录；保留已有 Hub 与用户数据。直接运行选择便携发布版，不要求 Node、Git 或 Python。源码开发才需 Node.js 22+。Claude Code 自身在 Windows 上需要 Git for Windows。
2. 按 docs/AGENT-QUICKSTART.md 运行固定版本 `install-release.ps1`；无人值守用 `-NoLaunch -NoShortcut -ResultPath <结果路径>`。同时检查退出码和 JSON，禁止绕过校验。源码路线用 `install.ps1 -NoShortcut`。
3. 启动后检查首页安装检测；源码路线额外执行 `node scripts/doctor.js`。不要把 `ready` 或安装 JSON `ok` 解释成模型可用。
4. 复用本机已经安装的 CLI；缺失时运行 `scripts/install-provider.ps1 -Provider codex|claude|gemini`。这是官方工具安装，会联网。
5. 启动 Hub，打开账号中心的官方登录入口；用户自己完成身份确认。密码、验证码、token 不进 prompt、日志、仓库或截图。
6. 核实窗口和 hook listener，然后在用户允许的项目中发一条测试消息。最后报告已验证、未验证、失败原因；不要自动改模型、换账号、反复重发未知提交。装不上时按 docs/AGENT-QUICKSTART.md 的「装不上时的诊断报告」整理证据交给用户。

无 Node 时可使用组织认可方式安装 Node.js LTS（例如已可用的 winget），保留操作结果。下载受网络策略限制时如实报告，不用作者账号或私人网关兜底。

## 开发任务

- 正常修改在独立 branch/worktree；不要改用户正在运行的目录。主干合并按当前用户授权执行。
- 文件/运行数据/账号目录互相分离；不提交 `.env`、config.json、auth.json、Cookie、session、日志或截图中的私人内容。
- 代码运行边界：Main 管理会话/归属/IPC；renderer 管界面。Claude/Codex 在 PTY 里运行真实 CLI，状态以 CLI hook 为准（`core/claude-hook-integration.js`、`core/codex-hook-integration.js`），发 prompt 一律走 `session:send-prompt` 的提交闭环（`core/pty-prompt-submit.js`），不要把文本和回车拼成一次写入。
- GUI 验证：`node tests/e2e-community-cdp.js`。它创建临时 home/data、独立 CDP 和模拟 Claude CLI（`tests/fixtures/fake-claude.ps1`），用鼠标键盘操作；只关闭自己启动的进程。
- 开箱即用（设计铁律）：用户第一次点开就能用。必需的输入先自动找（已有设置、其他功能存过的值、账号信息、本机环境），逐级兜底并记下共用；实在找不到，才在出错位置就地给输入框和一键「保存并继续」；提示写清下一步。验收用全新数据目录、什么都没配的状态走一遍首次使用路径，测试脚本不预填本该自动得到的值。
- 不连累其他用户（核心主旨，2026-11-16）：为个别用户的环境问题（显卡、网络、权限等）做的修改，只在出问题的人身上生效（开关、兼容模式、仅在失败时触发的兜底），默认路径不动；交付时写明「默认用户行为是否变化」，并用默认配置回归一次。
- 维护者铁律：合入、发版、动下载与更新代码前，先读 `docs/MAINTAINERS.md` 开头的「铁律」段（公开副本没有这份文件时忽略本条）。新版本只发布在公司内源，不再在 GitHub、阿里云上对用户发布。
- 只走内源（R29，2026-11-24 用户定）：AI HUB-H 的程序更新和所有组件下载只走公司内源 openx（`core/app-update/openx-config.js` 的 `onlyChannel`），内源没有或连不上就报原因并提示检查公司网络，不落回阿里云、GitHub 或官方源；界面不出现「阿里云」「GitHub」等通道字样（`tests/unit-r29-openx-only.test.js` 静态扫描）。没有回落开关。
- 下载入口（2026-11-16 定，渠道以上一条为准）：Hub 升级和所有组件（外观包、角色包、运行时、语音包、PPT Doctor、命令行工具、素材包等）都按此。新增任何下载都走 `core/app-update/downloader.js` 的 `downloadWithFallback`（内源优先、排序、大小与 sha256 校验都在里面），不要自己写 fetch 直连下载，并在 `tests/download-points.json` 登记一行（下载什么、改前改后顺序）；`tests/unit-download-points-guard.test.js` 扫到未登记的下载地址或下载原语就失败。
- 基础验证：`npm test`、`node scripts/audit-public.js`、改动文件 `node --check`。实际运行命令和失败也要记入报告。
- 安装/构建只能用本副本独立的 node_modules；遇到 junction 不得 npm ci/install/dist。不得批量杀 electron.exe。
- 发布使用干净文件集与新历史；由 `.github/workflows/ci.yml` 验证和打包。不得假称未完成的云构建已通过。
- 更新日志随改动同步维护：合入用户可见的新功能或修复时，优先按模块逐条写清「做了什么变化、解决什么痛点」（一件事一条，40～80 字，不写审查轮次、代码变量名、个人信息或内部专用词）；若仓库包含 `docs/release-notes/pending/` 目录，可顺手放入一条待发片段，随下一次发版自动汇总并清理。

## 给公司平台的接入顺序

内网只有公司自研编码 CLI 时，按 docs/COMPANY-CODE-AGENT.md 先探测再新增会话种类。其他平台化改造：先移植 provider 驱动和生命周期契约，再移植 IPC 与 UI，最后接入你们自己的认证/网关。禁止把本机单用户桌面 Hub 直接当成多租户服务。看 docs/ARCHITECTURE.md 的路径表和 docs/DISTRIBUTION.md 的差异说明。
