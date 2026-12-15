'use strict';

// 启动中心选中公司 Claude 卡片时，只把实际启动会等的 --help 提前。
// 不建会话、不拼账号或模型配置。碰到未安装、只有终端壳或正在升级时，由正式启动按原流程处理。
async function prepareClaudeCapabilities({ config = require('../core/hub-config').getConfig(),
  baseEnv = process.env, locator, applySessionPath, runner } = {}) {
  if (baseEnv.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE) return;
  const channels = require('../core/channel/registry');
  if (!channels.structuredEnabledFor('claude', config.structuredPrimaryByKind)
    || !channels.structuredRouteAllowed('claude', config)) return;

  const env = { ...baseEnv, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
  delete env.CLAUDECODE;
  for (const key of Object.keys(env)) if (/^HUB_(?:BRIDGE|W3_READER|ONEBOX_MCP|LOCAL_DOCS)_/i.test(key)) delete env[key];
  (applySessionPath || require('../core/cli-tools/registry').applySessionPath)(env);
  // 和定位中心 launchSpec 取同一候选与 Node 前缀，跳过指纹变化触发的自动刷新和试跑。
  const source = locator || require('../core/harness-locator').get();
  const { executable, commandArgs } = require('../core/card-run-mode').claudeCardLaunch(env, {
    launchSpec(id, options) { return source.launchFor(id, source.quick(id, options), options); },
  });
  return require('./claude-stream-client').supportedOptionalFlags(executable, env, runner, Date.now(), commandArgs, { preflight: true });
}

module.exports = { prepareClaudeCapabilities };
