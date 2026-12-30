'use strict';
// 单次纯文字任务复用答疑的只读参数和隐藏进程，不把功能任务变成编码权限。
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');

// 功能问答只需要 CLI 支持的开关。每种后端只保留最近一次成功探测的开关名，
// 不保存帮助正文、环境或登录状态。脚本和裸命令不能确认最终程序，每次照常查。
const lastHelp = new Map();
function probeKey(command, cwd, env) {
  if (!path.isAbsolute(command) || !/\.exe$/i.test(command)) return '';
  try {
    const s = fs.statSync(command, { bigint: true });
    if (!s.isFile()) return '';
    return crypto.createHash('sha256').update(JSON.stringify([command, cwd, env,
      String(s.dev), String(s.ino), String(s.size), String(s.mtimeNs), String(s.ctimeNs)])).digest('hex');
  } catch { return ''; } // 不确定是否升级时，走正常探测并由调用方报告启动错误。
}

async function featureHelp(kind, runOnce, spec) {
  // Codex 固定使用只读沙箱和临时会话，组参不依赖帮助输出。
  if (kind === 'codex') return '';
  const { command, cwd, env, signal } = spec;
  const key = probeKey(command, cwd, env);
  const hit = lastHelp.get(kind);
  if (key && hit?.key === key && hit.runOnce === runOnce) return hit.flags;
  const r = await runOnce({ ...spec, args: ['--help'] });
  if (r.aborted || signal?.aborted) throw new Error('已取消');
  const text = String(r.stdout || '') + String(r.stderr || '');
  if (key && r.code === 0 && !r.timedOut && /(?:^|\s)--tools\b/.test(text) && probeKey(command, cwd, env) === key) {
    const flags = [...new Set(text.match(/--[a-z][a-z0-9-]*/g))].join(' ');
    lastHelp.set(kind, { key, runOnce, flags });
  }
  return text;
}

// 送私聊原文的任务（personal）：公司模型只许经本机反代、钉本人的号，局域网共享账号和自动分配都不行。
function assertPersonal(env, overlay) {
  for (const x of [env, overlay || {}]) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(x.ANTHROPIC_BASE_URL || '') || !String(x.ANTHROPIC_AUTH_TOKEN || '').endsWith('__pin_personal')) throw new Error('shared');
  }
}

// cwd：可选的启动目录（被外部模型管控拦下后换到的公司代码仓库，见 core/avatar/trusted-cwd.js）；临时文件仍放 Hub 数据目录。
async function run(selected, prompt, { dataDir, cwd: launchCwd = '', signal, timeoutMs = 60000, env = process.env, crew = false, personal = false,
  runOnce = require('./company-assistant/ppt-map-model').runOnce,
  findCommand = require('./community-setup').findCommand, onActivity = () => {} } = {}) {
  const engine = require('./help-ask/engine'), kind = selected.kind;
  if (crew && !['codeagent', 'claude'].includes(kind)) throw new Error('团队来信只支持能关闭全部工具的后端');
  const launchEnv = engine.childEnv(env), cwd = path.join(dataDir, 'feature-agent-cwd');
  fs.mkdirSync(cwd, { recursive: true });
  // DSH 走 ACP（不是命令行一问一答）：core/dsh-oneshot.js 起一个只读的 DSH，问一句收一段回答。
  if (kind === 'deepseek-acp') return require('./dsh-oneshot').run(selected, prompt, { dataDir, cwd, signal, timeoutMs, env: launchEnv, onActivity });
  let command = findCommand(kind, env), providerFile = '', settingsFile = '', overlay = null, account = {};
  if (!command) throw new Error('所选后端当前不可用，请恢复默认');
  if (kind === 'codeagent') {
    const config = require('./codeagent-config').resolveCodeAgentConfig(env);
    account = { configDir: config.configDir, configDirEnv: config.configDirEnv };
    command = config.command || command;
    require('./codeagent-launch-env').applyAccountEnv(launchEnv, { configDirEnv: config.configDirEnv, configDir: config.configDir });
  }
  if (kind === 'claude' || (crew && kind === 'codeagent')) launchEnv.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1';
  // 公司版外壳（core/feature-agent-choice.js）：Claude Code / Codex 只当外壳，模型来源和启动中心同一套
  // （部门 API key、公司模型经本机反代；自有接口、自有 API 账号直连；本机 CLI 配置原样不动，见 core/harness-route.js）。
  const source = (kind === 'claude' || kind === 'codex') ? selected.source || '' : '';
  if (source) {
    const route = require('./harness-route');
    if (!route.SOURCES.includes(source)) throw new Error('所选模型来源不可用，请恢复默认');
    const mine = personal && source === 'company';
    if (mine && require('./lan-pool').read(dataDir).client?.enabled) throw new Error('shared');
    if (route.viaProxy(source)) await require('./feature-agent-choice').ensureProxy(source);
    const tag = `feature-${crypto.randomUUID().slice(0, 8)}`;
    if (kind === 'claude') overlay = route.applyClaudeOnce(launchEnv, selected, { dataDir, tag, ...(mine ? { account: 'personal' } : {}) });
    else {
      if (!route.viaProxy(source) && route.connectionFor({ ...selected, kind })?.wireApi === 'chat') await require('./codex-chat-bridge').prepare();
      route.applyCodexOnce(launchEnv, selected, { dataDir, tag, cwd });
    }
    if (mine) assertPersonal(launchEnv, overlay);
  }
  if (kind === 'codex' && !launchEnv.CODEX_HOME) launchEnv.CODEX_HOME = require('./codex-usage-scope')
    .resolveCodexUsageScope(require('./hub-config').getConfig(), { hubDataDir: dataDir }).home;
  if (signal?.aborted) throw new Error('已取消');
  const help = await featureHelp(kind, runOnce, { command, cwd, env: launchEnv, signal, timeoutMs, onActivity });
  if (signal?.aborted) throw new Error('已取消');
  const out = path.join(cwd, `${crypto.randomUUID()}.txt`);
  try {
    let args;
    if (kind === 'codex') {
      const os = require('node:os');
      const names = require('./ask-aside-codex').configuredMcpNames([path.join(launchEnv.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml')]);
      args = engine.codexArgs(out, names);
      if (selected.model) args.splice(1, 0, '--model', selected.model);
    } else {
      if (!engine.readOnlyCapable(help)) throw new Error('所选后端不能关闭工具，请恢复默认');
      // 连接写进 --settings 的 env，盖住用户 settings.json 里的连接（同启动中心会话）；文件含 Key，用完即删。
      if (overlay) {
        settingsFile = path.join(cwd, `${crypto.randomUUID()}.settings.json`);
        fs.writeFileSync(settingsFile, JSON.stringify({ env: overlay }), { mode: 0o600 });
      }
      // CodeAgent 指定了模型、没指定供应商时走精简参数（--bare + 空 MCP 配置，core/codeagent-print-args.js）；指定供应商要读 --settings，不加 --bare。
      args = kind === 'codeagent' ? engine.codeAgentArgs(selected.model, help, { lean: !selected.codeagentModelProvider, mcpConfigFile: require('./codeagent-print-args').emptyMcpConfigFile(cwd) })
        : engine.claudeArgs(help, { model: selected.model, settingsFile });
      // 空模型表示沿用 CLI 当前默认，不能传一个空 --model。
      if (kind === 'codeagent' && !selected.model) args.splice(args.indexOf('--model'), 2);
      // 团队来信的默认模型也关闭插件和 hook；显式供应商沿用原有 settings 路线。
      if (crew && kind === 'codeagent' && !selected.model) {
        if (!help.includes('--bare')) throw new Error('当前 CodeAgent 不支持团队来信的精简隔离模式');
        if (!args.includes('--bare')) args.push('--bare');
      }
      if (kind === 'codeagent' && selected.codeagentModelProvider) {
        if (!help.includes('--settings')) throw new Error('当前 CodeAgent 不支持单次指定供应商，请恢复默认');
        providerFile = path.join(cwd, `${crypto.randomUUID()}.json`);
        fs.writeFileSync(providerFile, JSON.stringify({ provider: selected.codeagentModelProvider, enterprise: { activeProvider: selected.codeagentModelProvider } }), { mode: 0o600 });
        args.push('--settings', providerFile);
      }
    }
    const once = a => runOnce({ command, args: a, input: prompt, cwd: launchCwd || cwd, env: launchEnv, signal, timeoutMs, onActivity, ...(kind === 'codeagent' ? { lifecycle: 'feature-agent' } : {}) });
    // CodeAgent 的模型经 --settings 文件指定（有供应商文件就合并进去），不带 --model：--model 会改写用户账号的默认模型（12-23 绿区实测）。
    const r = kind === 'codeagent'
      ? await require('./company-proxy/codeagent-model-pin.cjs').withPinnedModel(args, once, { help, dir: cwd, env: launchEnv, ...account })
      : await once(args);
    if (r.aborted || signal?.aborted) throw new Error('已取消');
    if (r.timedOut) throw Object.assign(new Error('所选模型回答超时'), { timedOut: true });
    const raw = kind === 'codex' && fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : r.stdout;
    const text = kind === 'codeagent' ? require('./company-assistant/ppt-map-model').replyText(raw) : engine.cleanAnswer(raw);
    if (r.code !== 0 || !text.trim()) throw new Error('所选模型未能回答：' + require('./hub-feedback').redact(engine.cleanAnswer(r.stderr || raw)).slice(0, 200));
    return text;
  } finally {
    for (const file of [out, providerFile, settingsFile].filter(Boolean)) try { fs.unlinkSync(file); } catch { /* 尚未生成 */ }
  }
}
module.exports = { run };
