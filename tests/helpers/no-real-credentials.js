'use strict';
// 隔离测试不借号（12-21 定）：会把本机真实账号凭据（.credentials.json、.cac.json、auth.json 或整个 ~/.cac、~/.claude、~/.codex）
// 复制进测试 Hub / 临时配置目录的脚本，在改成假 CLI 回放之前一律停用：启动即报错退出，不碰任何凭据。
// tests/unit-20261222-no-real-credential-copy.test.js 认这一行调用为「已停用」。
// 只在脚本被直接运行时退出；被别的测试当模块 require（取里面的工具函数）时不拦；require.main 不存在（node -e、ESM 入口）按直接运行处理。
function refuseRealCredentialRun(mod, detail = '') {
  if (mod && require.main && mod !== require.main) return;
  const name = require('node:path').basename(String(mod?.filename || 'this script'));
  console.error(`[已停用] ${name}：它会把本机真实账号凭据复制进测试目录，违反「隔离测试不借号」。`
    + (detail ? `\n  ${detail}` : '')
    + '\n  要恢复：改成假 CLI 回放（tests/fixtures 下的替身，如 codeagent-serve-fake、claude-stream.js、claude-print-replay），再删掉这一行。');
  process.exit(2);
}
// 要用企业助理（助理页、会议、PPT、年度徽章都挂在助理服务下，main/ipc/company-assistant-handlers.js）的真机脚本（12-22 定）：
// 保留真实用户目录时助理会碰真实 WeLink 登录，所以助理一律关（CLAUDE_HUB_COMPANY_ASSISTANT=0，core/company-assistant/gate.js）；
// 关了助理这些脚本等于没测，直接报「跳过」并以退出码 2 结束，不显示通过。396 换成圈住用户目录后恢复。
function skipNeedsCompanyAssistant(mod, detail = '') {
  if (mod && require.main && mod !== require.main) return;
  const name = require('node:path').basename(String(mod?.filename || 'this script'));
  console.error(`[跳过] ${name}：要用企业助理，保留真实用户目录时助理必须关（会碰真实 WeLink 登录），关了就测不了；本次未运行，不计通过。`
    + (detail ? `\n  ${detail}` : '') + '\n  396 起测试启动器圈住用户目录后恢复。');
  process.exit(2);
}
module.exports = { refuseRealCredentialRun, skipNeedsCompanyAssistant };
