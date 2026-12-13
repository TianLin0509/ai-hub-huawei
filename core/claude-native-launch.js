'use strict';
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
// Claude Code 2.1.322 `--permission-mode` 的取值：acceptEdits / auto / bypassPermissions / manual / dontAsk / plan；
// default 不在 --help 列表里，但 CLI 仍接受（2026-11-30 实测 `claude -p --permission-mode default` 过参数校验，bogus 被拒），旧会话记录里有它。
// 引擎按账号 settings 的 defaultMode 起在 auto 时会回报 current_permission_mode=auto，Hub 记下后休眠唤醒、重启恢复
// 原样带回；白名单缺 auto 会让这些会话再也起不来（2026-11-30 真机：「Unsupported Claude permission mode」）。
const PERMISSIONS = new Set(['default', 'acceptEdits', 'plan', 'bypassPermissions', 'auto', 'dontAsk', 'manual']);
// 会话里的 /effort 还认 auto、ultracode（core/claude-native-session.js EFFORT_LEVELS），引擎确认后写进会话记录；
// 但 --effort 启动参数只认上面五档。休眠唤醒、重启恢复把记录原样带回时，原生卡片路径没过白名单，
// 直接抛「Unsupported Claude effort」，会话再也起不来（#2578，2026-12-13）。
//
// 不带 --effort 时引擎实际用哪档（2026-12-13 Claude Code 2.1.322，本地抓 /v1/messages 请求体实测）：
//   - 环境变量 CLAUDE_CODE_EFFORT_LEVEL 是五档之一 → 用它（连 --effort 都盖过）；为 auto → 请求不带 effort；
//     ultracode、乱写的值被忽略；
//   - 否则 settings 的 effortLevel（local > project > user）是五档之一 → 用它；
//   - 都没有 → 模型默认档，与会话里 /effort auto 发出的一致（opus 上都是 xhigh）。
//   --settings 叠加 effortLevel 为 "auto"、null、"" 都清不掉账号里的档，所以 auto 没法在启动时强制恢复。
// 因此启动前统一换算：
//   五档之一 → 原样（再按 CLI 能力降档，沿用 effortNotice 的提示）；
//   auto → 不带 --effort；上面能定出默认档时如实记那一档并提示，定不出才记 auto；
//   ultracode → 按 max（经 CLI 能力降档后的实际档）启动，记录改成实际档并提示到会话里重选；
//   缺省 → fallback（Hub 默认 max）；其他值 → fallback 并提示，不阻断启动。
// supported(level)：本机 CLI 对 --effort 的降档（cli-capabilities.claudeEffort），null 表示 CLI 不认 --effort。
// defaultEffort：claudeDefaultEffort() 的结果，只在 auto 时用。
function resolveClaudeLaunchEffort(recorded, { fallback = 'max', supported = level => level, defaultEffort = null } = {}) {
  const value = typeof recorded === 'string' ? recorded.trim().toLowerCase() : '';
  if (value === 'auto') {
    if (defaultEffort && EFFORTS.has(defaultEffort.level)) {
      return { effort: null, requested: null, record: defaultEffort.level,
        notice: `会话记录的思考档 auto 没法在启动时恢复，这次按 ${defaultEffort.level} 启动（默认档来自 ${defaultEffort.source}）；需要 auto 的话在思考档里重新选` };
    }
    return { effort: null, requested: null, record: 'auto', notice: '' };
  }
  const requested = !value || !EFFORTS.has(value) ? (value === 'ultracode' ? 'max' : fallback) : value;
  const effort = requested ? supported(requested) || null : null;
  if (!value) return { effort, requested, record: undefined, notice: '' };
  if (EFFORTS.has(value)) return { effort, requested, record: value, notice: '' };
  if (value === 'ultracode') {
    return { effort, requested, record: effort || undefined,
      notice: effort ? `思考档 ultracode 只能在会话里切换，这次按 ${effort} 启动；需要的话在思考档里重新选 ultracode`
        : '思考档 ultracode 只能在会话里切换，这次按 Claude CLI 的默认档启动；需要的话在思考档里重新选 ultracode' };
  }
  const shown = value.length > 24 ? value.slice(0, 24) + '…' : value;
  return { effort, requested, record: undefined,
    notice: effort ? `记录里的思考档「${shown}」不能用于启动 Claude，这次按 ${effort} 启动；需要的话在思考档里重新选`
      : `记录里的思考档「${shown}」不能用于启动 Claude，这次按 Claude CLI 的默认档启动；需要的话在思考档里重新选` };
}

// 不带 --effort 时引擎会落到的默认档（见上面实测）；定不出（等于模型默认，即 auto）返回 null。
// settingSources 与启动参数 --setting-sources 同义，没传按 CLI 缺省（三处都读）。
function claudeDefaultEffort({ env = process.env, cwd = '', settingSources } = {}) {
  const fromEnv = String(env.CLAUDE_CODE_EFFORT_LEVEL || '').trim().toLowerCase();
  if (EFFORTS.has(fromEnv)) return { level: fromEnv, source: 'CLAUDE_CODE_EFFORT_LEVEL' };
  if (fromEnv === 'auto') return null;
  const sources = Array.isArray(settingSources) ? settingSources : ['user', 'project', 'local'];
  const home = env.USERPROFILE || env.HOME || require('os').homedir();
  const userFile = path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json');
  const files = [
    ['local', cwd && path.join(cwd, '.claude', 'settings.local.json'), '.claude/settings.local.json'],
    ['project', cwd && path.join(cwd, '.claude', 'settings.json'), '.claude/settings.json'],
    ['user', userFile, userFile],
  ];
  for (const [scope, file, label] of files) {
    if (!file || !sources.includes(scope)) continue;
    let level = '';
    try { level = String(JSON.parse(fs.readFileSync(file, 'utf8').trimStart()).effortLevel || '').trim().toLowerCase(); }
    catch { continue; }
    if (EFFORTS.has(level)) return { level, source: label };
  }
  return null;
}
function literal(value, label) {
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('Invalid Claude ' + label);
  return value;
}

// Inputs are resolved by SessionManager using its existing backend/profile
// choices. No model, effort, permissions, or environment fallback occurs here.
function buildClaudeNativeArgs(options) {
  const args = options.omitModel === true ? [] : ['--model', literal(options.model, 'model')];
  // 不带 --effort：null / undefined。思考档由调用方先经 resolveClaudeLaunchEffort 换算；这里只把真正的非法值拦下。
  if (options.effort !== null && options.effort !== undefined) {
    if (!EFFORTS.has(options.effort)) throw new Error('Unsupported Claude effort');
    args.push('--effort', options.effort);
  }
  if (options.permissionMode) {
    if (!PERMISSIONS.has(options.permissionMode)) throw new Error('Unsupported Claude permission mode');
    args.push('--permission-mode', options.permissionMode);
  }
  // systemPromptFile 换掉 Claude Code 自带的编程助手系统提示（写作成员用，见 core/writing/member-opts.js）
  if (options.systemPromptFile) args.push('--system-prompt-file', literal(options.systemPromptFile, 'system prompt file'));
  else if (options.appendSystemPromptFile) args.push('--append-system-prompt-file', literal(options.appendSystemPromptFile, 'system prompt file'));
  if (options.disableSlashCommands === true) args.push('--disable-slash-commands');
  // 浏览器扩展会往系统提示里加一段浏览器操作说明（2026-10-12 写作成员实测约 4100 字）
  if (options.noChrome === true) args.push('--no-chrome');
  if (Array.isArray(options.tools) && options.tools.length) {
    if (options.tools.some(tool => !/^[A-Za-z][A-Za-z0-9_]*$/.test(String(tool)))) throw new Error('Invalid Claude tool name');
    args.push('--tools', options.tools.join(','));
  }
  if (options.settingsFile) args.push('--settings', literal(options.settingsFile, 'settings file'));
  if (options.mcpConfigPaths?.length) {
    args.push('--mcp-config', ...options.mcpConfigPaths.map(value => literal(value, 'MCP config path')));
  }
  if (options.strictMcpConfig === true) args.push('--strict-mcp-config');
  for (const dir of options.addDirs || []) args.push('--add-dir', literal(dir, 'additional directory'));
  if (options.settingSources !== undefined) {
    if (!Array.isArray(options.settingSources) || options.settingSources.some(v => !['user', 'project', 'local'].includes(v))) {
      throw new Error('Invalid Claude setting sources');
    }
    args.push('--setting-sources', options.settingSources.join(','));
  }
  return args;
}

function mergeSettings(base, overlay) {
  const result = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Invalid Claude settings key');
    result[key] = value && typeof value === 'object' && !Array.isArray(value)
      ? mergeSettings(result[key] && typeof result[key] === 'object' && !Array.isArray(result[key]) ? result[key] : {}, value)
      : value;
  }
  return result;
}

// CLI --settings is one overlay. Combine room policy and Fast settings instead
// of passing it twice and risking the later option shadowing the earlier one.
function prepareClaudeSettingsOverlay(files, { directory, sessionId, overrides = {} }) {
  if (!files.length && !Object.keys(overrides).length) return null;
  if (!path.isAbsolute(directory) || !/^[a-zA-Z0-9-]+$/.test(sessionId)) throw new Error('Invalid settings output scope');
  let settings = {};
  for (const file of files) {
    const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Claude settings overlay must be an object');
    settings = mergeSettings(settings, value);
  }
  settings = mergeSettings(settings, overrides);
  fs.mkdirSync(directory, { recursive: true });
  const destination = path.join(directory, sessionId + '.json');
  const temporary = path.join(directory, sessionId + '.' + randomUUID() + '.tmp');
  fs.writeFileSync(temporary, JSON.stringify(settings, null, 2), { encoding: 'utf8', flag: 'wx' });
  fs.renameSync(temporary, destination);
  return destination;
}

// Fast is a per-session flag, but a reconnect or resume relaunches the CLI with
// the same --settings overlay.  Rewriting that file keeps the tier the user
// last confirmed instead of silently falling back to the launch value.
function mergeClaudeSettingsFile(file, patch) {
  if (!path.isAbsolute(file)) throw new Error('Invalid Claude settings overlay path');
  const current = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!current || typeof current !== 'object' || Array.isArray(current)) throw new Error('Claude settings overlay must be an object');
  const merged = mergeSettings(current, patch);
  const temporary = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(merged, null, 2), { encoding: 'utf8', flag: 'wx' });
  fs.renameSync(temporary, file);
  return merged;
}

function claudeNativeResumeConfig(options) {
  const result = {};
  for (const key of ['permissionMode', 'mcpConfigFile', 'appendSystemPromptFile', 'systemPromptFile', 'disableSlashCommands', 'claudeNoChrome', 'claudeTools', 'addDirs', 'settingSources']) {
    if (options[key] !== undefined) result[key] = Array.isArray(options[key]) ? [...options[key]] : options[key];
  }
  return result;
}

module.exports = { buildClaudeNativeArgs, resolveClaudeLaunchEffort, claudeDefaultEffort, prepareClaudeSettingsOverlay, mergeClaudeSettingsFile, claudeNativeResumeConfig, CLAUDE_NATIVE_PERMISSION_MODES: PERMISSIONS };
