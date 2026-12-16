# AI 圆桌 lite 网页脚本（原样拷贝，勿手改）

- 来源：AI 圆桌 lite 项目的 `src/adapters.js`、`src/content.js`
- 版本：lite `eaedcd6`（v0.10.0），2026-12-14 同步
- 用途：Hub「AI 网页」自动提问、读回答（`main/web-page-agent.js`）。在隔离世界里运行，
  `chrome.runtime` 由 Hub 的垫片提供，行为与 lite 在 Chrome 插件里一致。
- 更新：lite 修了网站适配并提交后，运行 `node scripts/sync-lite-vendor.js`（默认取 lite 仓库 main 的提交，自动改上面的版本行；
  `--ref` 指定别的提交，`--check` 只比较），再跑 `node scripts/run-unit-tests.js`。成员版发版时会自动比较一次，落后只告警不拦截。
  Hub 自己需要的改动不写进这两个文件，放到 `main/web-page-agent.js`。
- 提示词：`core/web-roundtable/hub-prompts.js` 照搬 lite 的 `src/core.js`；同步脚本会比对并提醒，但不自动改（Hub 有主、副号称呼差异）。
- 边界：lite 继续独立维护（面向不用 Hub 的用户），Hub 相关新功能只做在 Hub。
