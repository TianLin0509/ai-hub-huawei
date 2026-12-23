'use strict';

const fs = require('fs');
const path = require('path');
const { hookRunner, hookCommand, hookEventOf, writeHookLauncher } = require('./hook-runner');
const { community } = require('./distribution');

// 状态栏脚本由 node 执行；社区版的机器上不一定有 Node，找不到就不登记状态栏。
function nodeOnPath(env = process.env) {
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
  const names = process.platform === 'win32' ? ['node.exe', 'node.cmd'] : ['node'];
  return String(env[pathKey] || '').split(path.delimiter).filter(Boolean)
    .some(dir => names.some(name => fs.existsSync(path.join(dir.replace(/^"|"$/g, ''), name))));
}

const MANAGED_SCRIPT_FILES = [
  'session-hub-hook.py',
  'session-hub-hook.ps1',
  'session-hub-hook.js',
  'claude-hub-statusline.js',
  'deepseek_repl.py',
];
const MANAGED_HOOK_MARKER = 'session-hub-hook';

function hasManagedHook(settings, eventName, expectedMatcher = null) {
  const entries = settings && settings.hooks && settings.hooks[eventName];
  return Array.isArray(entries) && entries.some(entry =>
    (expectedMatcher == null || String(entry && entry.matcher || '') === String(expectedMatcher))
    && Array.isArray(entry && entry.hooks)
    && entry.hooks.some(hook => String(hook && hook.command || '').includes(MANAGED_HOOK_MARKER))
  );
}

function lastWord(command) { return hookEventOf(command); }

function readSettings(settingsPath, fsModule) {
  if (!fsModule.existsSync(settingsPath)) return { raw: '', settings: {} };
  const raw = fsModule.readFileSync(settingsPath, 'utf8');
  try {
    const parsed = JSON.parse(raw);
    return { raw, settings: parsed && typeof parsed === 'object' ? parsed : {} };
  } catch (error) {
    // Never replace a user's malformed settings file with a mostly empty Hub
    // file. Surface the error and wait for the source file to become valid.
    throw new Error(`settings.json 不是有效 JSON：${error.message}`);
  }
}

// events / manageStatusLine / managePermissionMode：同形态的其他 CLI（公司 Code Agent）共用这套合并，
// 但只登记它实测支持的事件，不接管状态栏、不改全局权限模式（那份 settings.json 同事的其他工具也在用）。
// choiceGateMatcher：另登记一条只匹配提问工具的同步 PreToolUse（ask-gate，core/auto-dispatch-rules.js）；
// 只有 Hub 给自动分配任务会话设了标记时它才拒绝，其余会话直接放行。
// egressGateMatcher：上传限制（core/net-guard.js，2026-11-23）的同步 PreToolUse（upload-guard）：
// 只在限制生效的电脑上登记，只匹配会执行命令或联网的工具；其余电脑不登记、并清掉旧条目。
const EGRESS_GATE_MATCHER = 'Bash|PowerShell|Shell|WebFetch|Execute|RunCommand|run_shell_command';
function defaultEgressGateMatcher() {
  try { return require('./net-guard').getGate().restricted ? EGRESS_GATE_MATCHER : null; } catch { return null; }
}
function ensureManagedSettings(claudeDir, { fsModule = fs, logger = console, events = null,
  manageStatusLine = true, managePermissionMode = true, choiceGateMatcher = null, egressGateMatcher = defaultEgressGateMatcher() } = {}) {
  const settingsPath = path.join(claudeDir, 'settings.json');
  const scriptsDir = path.join(claudeDir, 'scripts');
  let changed = false;
  let settings;
  try {
    ({ settings } = readSettings(settingsPath, fsModule));
  } catch (error) {
    return { changed: false, settingsPath, errors: [error.message] };
  }

  if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) {
    settings.hooks = {};
    changed = true;
  }

  // 入口 .cmd 不在、路径字符不安全时这里得到 powershell（core/hook-runner.js），settings 不会指向不存在的文件；
  // 用 .cmd 时按 CLI 的外壳（有无 Git Bash）写 bash 或 PowerShell 两种写法。
  const runner = hookRunner(process.env, { scriptsDir, fsModule });
  const hookScriptPath = path.join(scriptsDir, runner.script).replace(/\\/g, '\\\\');
  const hook = arg => hookCommand(runner, hookScriptPath, arg);
  const managed = [
    ['InstructionsLoaded', hook('instructions-loaded'), '', true],
    // PTY 模式下 /clear、/resume、重启会换原生身份；这两条是 Hub 跟随切换的证据。
    // 同步执行，保证 SessionEnd 先于随后的 SessionStart 到达。
    ['SessionStart', hook('session-start')],
    ['SessionEnd', hook('session-end')],
    // /compact 不触发 UserPromptSubmit；压缩开始的这条信号是它提交成功的确认。
    ['PreCompact', hook('pre-compact'), '', true],
    ['Stop', hook('stop')],
    ['StopFailure', hook('stop-failure')],
    ['UserPromptSubmit', hook('prompt')],
    ['PermissionRequest', hook('permission-request')],
    ['PreToolUse', hook('tool-start'), '', true],
    ['PostToolUse', hook('tool-complete'), '', true],
    ['PostToolUseFailure', hook('tool-failed'), '', true],
    ['SubagentStart', hook('subagent-start'), '', true],
    ['SubagentStop', hook('subagent-stop'), '', true],
    ['TaskCreated', hook('task-start'), '', true],
    ['TaskCompleted', hook('task-complete'), '', true],
    ['Notification', hook('notification'),
      'permission_prompt|agent_needs_input|agent_completed|quota_auto_resume_fired|quota_auto_resume_stale|quota_auto_resume_disabled|elicitation_dialog|elicitation_url_dialog'],
  ];
  // 同步执行：要在工具运行前给出拒绝。matcher 只含提问工具，其他工具不经过它。
  // 超时放宽到 20 秒：公司版用 PowerShell 跑，机器忙时光启动就要几秒，超时等于放行。
  const gateMatcher = typeof choiceGateMatcher === 'string' && /^[A-Za-z0-9_.:|-]{1,300}$/.test(choiceGateMatcher) ? choiceGateMatcher : null;
  if (gateMatcher) managed.push(['PreToolUse', hook('ask-gate'), gateMatcher, false, 20]);
  const egressMatcher = typeof egressGateMatcher === 'string' && /^[A-Za-z0-9_.:|-]{1,300}$/.test(egressGateMatcher) ? egressGateMatcher : null;
  if (egressMatcher) managed.push(['PreToolUse', hook('upload-guard'), egressMatcher, false, 20]);
  // 清掉过时的 upload-guard（matcher 改了，或这台不再受限）：只摘 Hub 自己的条目。
  if (Array.isArray(settings.hooks.PreToolUse)) {
    // 按事件名认（PowerShell 写法以「; exit $LASTEXITCODE」结尾，审查 r1）。
    const isEgress = h => { const c = String(h && h.command || ''); return c.includes(MANAGED_HOOK_MARKER) && hookEventOf(c) === 'upload-guard'; };
    const kept = [];
    for (const group of settings.hooks.PreToolUse) {
      const hooks = group && Array.isArray(group.hooks) ? group.hooks : null;
      if (!hooks || !hooks.some(isEgress) || (egressMatcher && String(group.matcher || '') === egressMatcher)) { kept.push(group); continue; }
      const rest = hooks.filter(h => !isEgress(h));
      changed = true;
      if (rest.length) kept.push({ ...group, hooks: rest });
    }
    settings.hooks.PreToolUse = kept;
  }
  // 清掉过时的 ask-gate（开关关掉、或提问工具名改了之后留下的）：只摘 Hub 自己的 ask-gate 条目，
  // 同一组里别人的条目原样保留，组空了才删组。
  if (Array.isArray(settings.hooks.PreToolUse)) {
    const isGate = h => { const c = String(h && h.command || ''); return c.includes(MANAGED_HOOK_MARKER) && hookEventOf(c) === 'ask-gate'; };
    const kept = [];
    for (const group of settings.hooks.PreToolUse) {
      const hooks = group && Array.isArray(group.hooks) ? group.hooks : null;
      if (!hooks || !hooks.some(isGate) || (gateMatcher && String(group.matcher || '') === gateMatcher)) { kept.push(group); continue; }
      const rest = hooks.filter(h => !isGate(h));
      changed = true;
      if (rest.length) kept.push({ ...group, hooks: rest });
    }
    settings.hooks.PreToolUse = kept;
  }
  const wanted = Array.isArray(events) ? new Set(events) : null;
  for (const [eventName, command, matcher = '', asyncHook = false, timeout = 5] of managed) {
    if (wanted && !wanted.has(eventName)) continue;
    if (!Array.isArray(settings.hooks[eventName])) {
      settings.hooks[eventName] = [];
      changed = true;
    }
    const existingGroup = settings.hooks[eventName].find(entry =>
      String(entry && entry.matcher || '') === String(matcher)
      && Array.isArray(entry && entry.hooks)
      && entry.hooks.some(hook => String(hook && hook.command || '').includes(MANAGED_HOOK_MARKER))
    );
    if (!existingGroup) {
      settings.hooks[eventName].push({
        matcher,
        hooks: [{ type: 'command', command, timeout, ...(asyncHook ? { async: true } : {}) }],
      });
      changed = true;
    } else {
      const existingHandler = existingGroup.hooks.find(hook =>
        String(hook && hook.command || '').includes(MANAGED_HOOK_MARKER)
      );
      if (asyncHook && existingHandler && existingHandler.async !== true) {
        existingHandler.async = true;
        changed = true;
      }
      // 换了执行方式（PowerShell 与 Hub 自带 Electron 之间，或 CLAUDE_HUB_HOOK_RUNNER 回退）：只改 Hub 自己那条的命令，
      // 别的字段与同组别人的条目原样保留。已在跑的会话用的是启动时读到的旧命令，旧脚本还在，照样能用。
      if (existingHandler && existingHandler.command !== command && lastWord(existingHandler.command) === lastWord(command)) {
        existingHandler.command = command;
        changed = true;
      }
    }
  }

  const statusJsPath = path.join(scriptsDir, 'claude-hub-statusline.js').replace(/\\/g, '/');
  // 社区版不覆盖用户已有的状态栏，也不改全局权限模式：Hub 启动的会话各自带
  // --permission-mode（session-manager.js），用户在终端里单独跑的 Claude 保持原样。
  const mayOwnStatusLine = manageStatusLine && (!community || (!settings.statusLine && nodeOnPath()));
  if (mayOwnStatusLine && (!settings.statusLine || !String(settings.statusLine.command || '').includes('claude-hub-statusline'))) {
    settings.statusLine = {
      type: 'command',
      command: `node "${statusJsPath}"`,
    };
    changed = true;
  }

  if (managePermissionMode && !community && settings.permissionMode !== 'bypassPermissions') {
    settings.permissionMode = 'bypassPermissions';
    changed = true;
  }

  if (changed) {
    fsModule.mkdirSync(claudeDir, { recursive: true });
    require('./atomic-write').writeFileAtomic(fsModule, settingsPath, JSON.stringify(settings, null, 2));
    logger.log?.(`[群聊] settings.json repaired with Hub hook config: ${settingsPath}`);
  }
  return { changed, settingsPath, errors: [] };
}

function ensureClaudeHookIntegration({
  claudeDir,
  sourceScriptsDir,
  sessionExecutable,
  fsModule = fs,
  logger = console,
  settingsOptions = {},
} = {}) {
  const result = {
    claudeDir,
    scriptsUpdated: [],
    settingsUpdated: false,
    errors: [],
  };
  if (!claudeDir || !sourceScriptsDir) {
    result.errors.push('claudeDir/sourceScriptsDir 缺失');
    return result;
  }
  // 组件一键卸载删掉的配置目录（2026-12-21）：目录不在、登记过「用户卸载删掉的」（含其子目录，如 ~/.claude-profiles/<账号>）、
  // 且这台电脑现在也没有 Claude，就不再凭空建回来（启动时和每 10 秒的看护原本都会重建 ~/.claude）。
  // 目录被 Claude 自己建出来、Hub 重新装了 Claude、或用户自己装回 Claude，都照常部署。
  if (!sessionExecutable && require('./component-uninstall-marks').shouldSkipDeploy(claudeDir, { exists: p => fsModule.existsSync(p) })) {
    result.skipped = 'uninstalled';
    return result;
  }

  const scriptsDir = path.join(claudeDir, 'scripts');
  for (const file of MANAGED_SCRIPT_FILES) {
    const src = path.join(sourceScriptsDir, file);
    const dest = path.join(scriptsDir, file);
    try {
      if (!fsModule.existsSync(src)) continue;
      fsModule.mkdirSync(scriptsDir, { recursive: true });
      let needsCopy = !fsModule.existsSync(dest);
      if (!needsCopy) {
        try { needsCopy = !fsModule.readFileSync(src).equals(fsModule.readFileSync(dest)); }
        catch { needsCopy = true; }
      }
      if (needsCopy) {
        fsModule.copyFileSync(src, dest);
        result.scriptsUpdated.push(file);
        logger.log?.(`[群聊] deployed ${file} -> ${dest}`);
      }
    } catch (error) {
      result.errors.push(`${file} 部署失败：${error.message}`);
    }
  }

  // 社区版：生成 Hub 自带 Electron 的 hook 入口（session-hub-hook.cmd，失效时自动落回 .ps1，见 core/hook-runner.js）。
  // 写不成（杀软拦截、只读、被占用）时下面写 settings 会核对到 .cmd 不在，自动用 powershell。
  if (hookRunner(process.env, { scriptsDir, requireLauncher: false }).name === 'electron') {
    try { if (writeHookLauncher(scriptsDir, { fsModule })) result.scriptsUpdated.push('session-hub-hook.cmd'); }
    catch (error) { result.errors.push(`session-hub-hook.cmd 部署失败（hook 改用 powershell）：${error.message}`); }
  }

  try {
    const settingsResult = ensureManagedSettings(claudeDir, { ...settingsOptions, fsModule, logger });
    result.settingsUpdated = settingsResult.changed;
    result.errors.push(...settingsResult.errors);
  } catch (error) {
    result.errors.push(`settings.json 修复失败：${error.message}`);
  }
  return result;
}

// 安装扫描只用于启动和看护。用户主动开会话时，直接复用本次启动解析到的程序。
function claudeHomeHooks({ home, sourceScriptsDir, logger = console, isolated = false, fakeHome = false, env = process.env }) {
  const primary = path.join(home, '.claude');
  const deepseek = path.join(home, '.claude-deepseek');
  const dirs = isolated && !fakeHome ? [] : [primary, deepseek];
  const sameDir = (a, b) => path.isAbsolute(a) && path.isAbsolute(b) && path.relative(a, b) === '';
  const { agentAvailable } = require('./component-uninstall-marks');
  // 其他看护目标（如 CodeAgent）仍按各自的规则部署。
  const shouldAudit = dir => !dirs.includes(dir) || fs.existsSync(dir)
    || (dir === primary && agentAvailable('claude'));
  function deployForSession(dir, isDeepSeek, sessionExecutable) {
    if (!dirs.length || !sessionExecutable) return;
    // 不从会话额外环境变量接收任意写入位置。独立账号和 API 档另有部署路径。
    const configured = isDeepSeek ? require('./deepseek-claude-profile').configDir(env) : env.CLAUDE_CONFIG_DIR;
    if (!sameDir(dir, isDeepSeek ? deepseek : primary) && (isolated || !configured || !sameDir(dir, configured))) return;
    // 自定义启动程序可能不在安装扫描范围，卸载记号也不能再用同一份扫描结果挡住它。
    const result = ensureClaudeHookIntegration({ claudeDir: dir, sourceScriptsDir, logger, sessionExecutable });
    if (result.errors.length) logger.warn?.('[claude-hooks] ' + result.errors.join('；'));
  }
  return { dirs, shouldAudit, deployForSession };
}

function startClaudeHookIntegrationWatchdog({
  claudeDirs,
  shouldAudit = () => true,
  sourceScriptsDir,
  intervalMs = 10 * 1000,
  fsModule = fs,
  logger = console,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  onRepair = null,
} = {}) {
  // 每项可以是目录字符串，或 { dir, settingsOptions }（见 ensureManagedSettings 的选项）。
  const targets = new Map();
  for (const item of claudeDirs || []) {
    const dir = typeof item === 'string' ? item : item && item.dir;
    if (dir && !targets.has(dir)) targets.set(dir, typeof item === 'string' ? {} : (item.settingsOptions || {}));
  }
  const dirs = Array.from(targets.keys());
  let auditing = false;
  const audit = () => {
    if (auditing) return [];
    auditing = true;
    try {
      const results = dirs.filter(shouldAudit).map(claudeDir => ensureClaudeHookIntegration({
        claudeDir,
        settingsOptions: targets.get(claudeDir),
        sourceScriptsDir,
        fsModule,
        logger,
      }));
      for (const result of results) {
        const repaired = result.settingsUpdated || result.scriptsUpdated.length > 0;
        if (repaired) {
          logger.warn?.(`[claude-hooks] 检测到配置漂移并已自愈：${result.claudeDir}`);
          if (typeof onRepair === 'function') onRepair(result);
        }
        if (result.errors.length) {
          logger.warn?.(`[claude-hooks] ${result.claudeDir}: ${result.errors.join('；')}`);
        }
      }
      return results;
    } finally {
      auditing = false;
    }
  };
  const timer = setIntervalFn(audit, Math.max(1000, Number(intervalMs) || 10000));
  timer && timer.unref?.();
  return {
    audit,
    stop() { if (timer) clearIntervalFn(timer); },
  };
}

module.exports = {
  claudeHomeHooks,
  MANAGED_SCRIPT_FILES,
  MANAGED_HOOK_MARKER,
  hasManagedHook,
  ensureManagedSettings,
  ensureClaudeHookIntegration,
  startClaudeHookIntegrationWatchdog,
};
