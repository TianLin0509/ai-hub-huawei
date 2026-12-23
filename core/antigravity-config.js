'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const ENGINE = 'antigravity';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_MODEL = 'gemini-3.1-pro-high';
const quote = value => "'" + String(value).replace(/'/g, "''") + "'";
function home(env = process.env) { return env.AI_HUB_ANTIGRAVITY_HOME || env.CLAUDE_HUB_HOME_DIR || env.USERPROFILE || env.HOME || os.homedir(); }
function configRoot(env = process.env) { return path.join(home(env), '.gemini', 'antigravity-cli'); }
function resolveCommand(env = process.env) {
  if (env.AI_HUB_ANTIGRAVITY_COMMAND) return env.AI_HUB_ANTIGRAVITY_COMMAND;
  // 隔离实例没指定假 CLI：不起真 CLI（主账号登录在系统凭据管理器里，换用户目录也读得到）。生产不设这个变量。
  if (env.CLAUDE_HUB_HOME_DIR) return path.join(env.CLAUDE_HUB_HOME_DIR, 'no-real-antigravity', 'agy.exe');
  // 2026-11-20 起先问定位中心（同一份结论）；它没有找到 agy 程序时仍按下面原来的位置找一遍。
  try {
    const hit = require('./harness-locator').quickAll('antigravity', { env }).find(c => c.form && c.form.kind === 'native');
    if (hit) return hit.path;
  } catch (_) { /* 定位中心不可用 */ }
  const key = Object.keys(env).find(k => k.toLowerCase() === 'path');
  const dirs = String(env[key] || '').split(path.delimiter).filter(Boolean);
  dirs.push(path.join(env.LOCALAPPDATA || path.join(home(env), 'AppData', 'Local'), 'agy', 'bin'));
  if (process.platform === 'win32') dirs.push('D:/DevTools/AntigravityCLI/bin');
  for (const dir of dirs) {
    const file = path.join(dir.replace(/^"|"$/g, ''), process.platform === 'win32' ? 'agy.exe' : 'agy');
    if (fs.existsSync(file)) return file;
  }
  return process.platform === 'win32' ? 'agy.exe' : 'agy';
}
// Google OAuth refresh and model calls cross the same proxy as the session PTY.
// A Hub started from the desktop shortcut has no proxy env; without this agy
// waits 10 s on the expired-token refresh and then reports "not logged in".
function cliEnv(env = process.env, proxy = require('./hub-config').getConfig().proxy) {
  require('./antigravity-subscription-profiles').assertProfileEnv(env);
  const out = {...env};
  const value = String(proxy || '').trim();
  if (!value) return out;
  for (const key of Object.keys(out)) if (/^(https?|all|no)_proxy$/i.test(key)) delete out[key];
  Object.assign(out, {HTTP_PROXY:value, HTTPS_PROXY:value, http_proxy:value, https_proxy:value,
    NO_PROXY:'localhost,127.0.0.1', no_proxy:'localhost,127.0.0.1'});
  return out;
}
function isAntigravity(session = {}) {
  return session.geminiProjectHash === ENGINE || /[\\/]antigravity-cli[\\/]brain[\\/]/i.test(session.transcriptPath || session.resumeTranscriptPath || '');
}
function launchArgs(opts = {}) {
  // Never send a legacy Gemini UUID to an unrelated Antigravity conversation.
  if (opts.useResume && opts.geminiChatId && !isAntigravity(opts))
    throw new Error('这是旧 Gemini CLI 历史，可继续查看；请新建 Antigravity 会话，旧会话 ID 不能直接迁移。');
  // Hub runs every agent unattended (Codex/Claude also bypass approvals); a tool
  // review prompt would stall group-chat members that must write answer files.
  const args = ['--dangerously-skip-permissions'];
  const model = opts.model || DEFAULT_MODEL;
  if (!/^[\w.-]+$/.test(model)) throw new Error('Antigravity 模型 ID 无效');
  args.push('--model', model);
  if (opts.effort) {
    if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(opts.effort)) throw new Error('Antigravity 思考档无效');
    args.push('--effort', opts.effort);
  }
  if (opts.useResume && opts.geminiChatId) {
    if (!UUID.test(opts.geminiChatId)) throw new Error('Antigravity conversation ID 无效');
    args.push('--conversation', opts.geminiChatId);
  } else if (opts.useResume) throw Error('请从历史记录选择具体的 Antigravity 会话；缺少会话 ID，无法安全恢复。');
  return args;
}
// agy asks "Do you trust the contents of this project?" for every new folder,
// and Hub creates a fresh folder per default session, so the TUI would sit on
// that prompt. Same pre-trust as Claude's hasTrustDialogAccepted.
function ensureWorkspaceTrusted(cwd, env = process.env) {
  if (!cwd) return false;
  const file = path.join(configRoot(env), 'settings.json'), target = path.resolve(cwd);
  let settings = {};
  if (fs.existsSync(file)) settings = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim() || '{}');
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Antigravity settings.json 格式无效');
  if (settings.trustedWorkspaces !== undefined && !Array.isArray(settings.trustedWorkspaces)) throw new Error('Antigravity trustedWorkspaces 不是数组，未改写');
  const list = settings.trustedWorkspaces || [];
  const same = value => process.platform === 'win32' ? String(value).toLowerCase() === target.toLowerCase() : value === target;
  if (list.some(same)) return false;
  settings.trustedWorkspaces = [...list, target];
  fs.mkdirSync(path.dirname(file), {recursive:true});
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return true;
}
// Newest conversation that has at least one user message, by transcript mtime.
function latestConversation(env = process.env) {
  const brain = path.join(configRoot(env), 'brain');
  let best = null;
  let entries = [];
  try { entries = fs.readdirSync(brain, {withFileTypes: true}); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !UUID.test(entry.name)) continue;
    const transcriptPath = path.join(brain, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    let stat;
    try { stat = fs.statSync(transcriptPath); } catch { continue; }
    if (best && stat.mtimeMs <= best.mtimeMs) continue;
    if (!/"type"\s*:\s*"USER_INPUT"/.test(fs.readFileSync(transcriptPath, 'utf8'))) continue;
    best = {conversationId: entry.name, transcriptPath, mtimeMs: stat.mtimeMs};
  }
  return best;
}
function launchCommand(opts, env = process.env) {
  require('./antigravity-subscription-profiles').assertProfileEnv(env);
  return ' & ' + [resolveCommand(env), ...launchArgs(opts)].map(quote).join(' ') + '\r\n';
}
function eventsFile(dataDir, id) {
  if (!/^[\w-]+$/.test(id)) throw new Error('Hub session ID 无效');
  return path.join(dataDir, 'antigravity-events', id + '.jsonl');
}
function receiptsFile(id, dataDir = require('./data-dir').getHubDataDir()) {
  if(!UUID.test(id))throw Error('Antigravity conversation ID 无效');
  return path.join(dataDir,'antigravity-events','native-'+id+'.json');
}
function migrateConfiguration(env=process.env) {
  const receipt=path.join(configRoot(env),'ai-hub-migration.json');
  if(fs.existsSync(receipt)&&JSON.parse(fs.readFileSync(receipt,'utf8')).version===1)return;
  const root=path.join(home(env),'.gemini'),legacy=path.join(root,'settings.json');
  const target=path.join(root,'config','mcp_config.json');
  if(fs.existsSync(legacy)){
    const old=JSON.parse(fs.readFileSync(legacy,'utf8').replace(/^\uFEFF/,''));
    const current=fs.existsSync(target)?JSON.parse(fs.readFileSync(target,'utf8').replace(/^\uFEFF/,'').trim()||'{}'):{};
    let changed=false;
    for(const [name,server] of Object.entries(old.mcpServers||{})){
      current.mcpServers ||= {};
      if(Object.hasOwn(current.mcpServers,name))continue;
      const {url,httpUrl,trust,...entry}=server;
      current.mcpServers[name]={...entry,...(httpUrl||url?{serverUrl:httpUrl||url}:{})};changed=true;
    }
    if(changed){
      fs.mkdirSync(path.dirname(target),{recursive:true});
      if(fs.existsSync(target))fs.copyFileSync(target,target+'.before-hub-'+Date.now());
      fs.writeFileSync(target,JSON.stringify(current,null,2)+'\n','utf8');
    }
  }
  const skills=path.join(root,'skills'),newSkills=path.join(configRoot(env),'skills');
  if(fs.existsSync(skills))for(const entry of fs.readdirSync(skills,{withFileTypes:true})){
    const destination=path.join(newSkills,entry.name);
    if(!entry.isDirectory()||entry.isSymbolicLink()||fs.existsSync(destination))continue;
    fs.cpSync(path.join(skills,entry.name),destination,{recursive:true,errorOnExist:true,force:false});
  }
  fs.mkdirSync(path.dirname(receipt),{recursive:true});
  fs.writeFileSync(receipt,JSON.stringify({version:1,completedAt:new Date().toISOString()}),'utf8');
}
function installHooks(env, dataDir, id) {
  migrateConfiguration(env);
  const root = configRoot(env), configFile = path.join(home(env), '.gemini', 'config', 'hooks.json');
  let config = {};
  if (fs.existsSync(configFile)) config = JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, '').trim()||'{}');
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Antigravity hooks.json 格式无效');
  const script = path.join(root, 'ai-hub-hook.cjs');
  fs.mkdirSync(root, {recursive: true});
  fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'antigravity-hub-hook.cjs'), script);
  const node = process.execPath;
  const prefix = process.versions.electron ? process.platform==='win32' ? 'set "ELECTRON_RUN_AS_NODE=1" && ' : 'ELECTRON_RUN_AS_NODE=1 ' : '';
  // agy's Go cmd /c launcher escapes embedded quotes on Windows. Encoding the
  // PowerShell command preserves paths with spaces and inherited JSON stdin.
  const cmd = event => {
    if (process.platform !== 'win32') return prefix + '"' + node + '" "' + script + '" ' + event;
    const ps = (process.versions.electron ? "$env:ELECTRON_RUN_AS_NODE='1'; " : '') +
      '& ' + [node, script, event].map(quote).join(' ') + '; exit $LASTEXITCODE';
    return 'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(ps, 'utf16le').toString('base64');
  };
  config['ai-hub-lifecycle'] = {enabled:true,
    PreInvocation:[{type:'command',command:cmd('PreInvocation'),timeout:5}],
    PostInvocation:[{type:'command',command:cmd('PostInvocation'),timeout:5}],
    Stop:[{type:'command',command:cmd('Stop'),timeout:5}]};
  fs.mkdirSync(path.dirname(configFile), {recursive:true});
  const raw = JSON.stringify(config, null, 2) + '\n';
  if (!fs.existsSync(configFile) || fs.readFileSync(configFile, 'utf8') !== raw) {
    if (fs.existsSync(configFile)) fs.copyFileSync(configFile, configFile + '.before-hub-' + Date.now());
    fs.writeFileSync(configFile, raw, 'utf8');
  }
  const file = eventsFile(dataDir, id);
  fs.mkdirSync(path.dirname(file), {recursive:true});
  env.AI_HUB_ANTIGRAVITY_EVENTS_FILE = file;
  env.AI_HUB_ANTIGRAVITY_SESSION_ID = id;
  return {eventsFile:file, configFile};
}
// Background agy queries (usage every 5 min, model list) must not flash a window.
// 2026-10-29 reproduced on Windows 11 with Windows Terminal as the default console:
// a console-less Node parent (Electron) running agy.exe directly with windowsHide
// still opens a "Terminal" window, while git the same way, or agy through a hidden
// cmd.exe, opens none. So on Windows agy goes through cmd /d /s /c. The argv is a
// fixed set of plain tokens; anything cmd could interpret is refused, not escaped.
function windowsCmdLine(command, args) {
  if (/["%^&|<>\r\n]/.test(String(command))) throw Error('Antigravity 命令路径含有不支持的字符');
  for (const arg of args) if (!/^[\w./:=@-]+$/.test(String(arg))) throw Error('Antigravity 后台查询参数含有不支持的字符');
  return '"' + ['"' + command + '"', ...args].join(' ') + '"';
}
// Same contract as account-adapters.run: resolves {code, stdout, stderr} for any exit
// code, rejects on spawn failure / timeout. Through cmd a missing agy is cmd's exit 1
// "not recognized", so that is turned back into ENOENT; on timeout the whole tree
// (cmd and agy, which boots a language server) is killed, not just cmd.
const NOT_FOUND = /is not recognized as an internal or external command|不是内部或外部命令/i;
// Background agy runs never open a browser (home Hub ed36568e, ported 2026-11-28 after the
// HUB-H trial window opened a pair of Google sign-in tabs every 5 minutes). When the account
// token has expired, `agy -p /usage`, `/credits` and `agy models` fall back to interactive
// OAuth and open the sign-in page through `rundll32`. Hidden children get a no-op rundll32
// first on PATH, so agy only prints its sign-in prompt and the query fails as "not signed in".
// Interactive sessions and the explicit login keep the real PATH and still open the browser.
const NO_BROWSER_STUB = '@exit /b 0\r\n';
function noBrowserDir({dir = path.join(os.tmpdir(), 'ai-hub-agy-no-browser'), fsImpl = fs} = {}) {
  const file = path.join(dir, 'rundll32.cmd');
  try { if (fsImpl.readFileSync(file, 'utf8') === NO_BROWSER_STUB) return dir; } catch {}
  fsImpl.mkdirSync(dir, {recursive: true});
  fsImpl.writeFileSync(file, NO_BROWSER_STUB);
  return dir;
}
function backgroundEnv(env, {platform = process.platform, stubDir = noBrowserDir} = {}) {
  // agy only honours "true" (home Hub, verified 2026-11-04): background runs never start the
  // self-updater, whose console window would pop up over whatever the person is doing.
  const out = {...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true'};
  if (platform !== 'win32') return out;
  const key = Object.keys(out).find(k => k.toLowerCase() === 'path') || 'Path';
  for (const k of Object.keys(out)) if (k !== key && k.toLowerCase() === 'path') delete out[k];
  out[key] = stubDir() + path.win32.delimiter + (out[key] || '');
  return out;
}
// agy's own sign-in prompt when it cannot (or, with the stub, did not) open the browser.
// Not the bare accounts.google.com host: an eligibility check or a proxy error can carry it too.
const LOGIN_REQUIRED = /please sign in|not signed in|sign in to view|not logged in|interactive oauth/i;
function runCli(command, args, env, timeout = 15000, {platform = process.platform, execFileImpl = require('child_process').execFile,
  killTree = pid => require('child_process').execFile('taskkill', ['/T', '/F', '/PID', String(pid)], {windowsHide: true}, () => {}), stubDir} = {}) {
  return new Promise((resolve, reject) => {
    const viaCmd = platform === 'win32';
    const file = viaCmd ? (env.ComSpec || env.COMSPEC || 'cmd.exe') : command;
    const argv = viaCmd ? ['/d', '/s', '/c', windowsCmdLine(command, args)] : args;
    let timedOut = false, timer = null, settled = false;
    try { env = backgroundEnv(env, {platform, ...(stubDir ? {stubDir} : {})}); }
    catch (error) { return reject(Object.assign(Error('Antigravity 后台查询无法准备免弹窗环境：' + error.message), {code: error.code})); }
    const child = execFileImpl(file, argv,
      {env, windowsHide: true, windowsVerbatimArguments: viaCmd, timeout: viaCmd ? 0 : timeout, maxBuffer: 1024 * 1024, encoding: 'utf8'},
      (error, stdout, stderr) => {
        settled = true; clearTimeout(timer);
        // With the no-op rundll32 agy waits for an OAuth callback until killed: keep its output so
        // callers can still tell "not signed in" from a plain timeout.
        if (timedOut) return reject(Object.assign(Error('Antigravity 查询超时'), {code: 'ETIMEDOUT', killed: true, stdout, stderr}));
        if (error && (!Number.isInteger(error.code) || error.killed)) return reject(error);
        if (viaCmd && error?.code === 1 && NOT_FOUND.test(String(stderr)))
          return reject(Object.assign(Error('找不到 Antigravity 命令：' + command), {code: 'ENOENT'}));
        resolve({code: error?.code || 0, stdout, stderr});
      });
    if (viaCmd && timeout > 0 && !settled) timer = setTimeout(() => {
      timedOut = true;
      if (child?.pid) killTree(child.pid);
      setTimeout(() => { try { child?.kill(); } catch {} }, 3000).unref?.();  // taskkill 失败时至少停掉 cmd，回调一定会到
    }, timeout);
  });
}
module.exports = {ENGINE, UUID, DEFAULT_MODEL, home, configRoot, resolveCommand, cliEnv, runCli, backgroundEnv, noBrowserDir, LOGIN_REQUIRED, windowsCmdLine, ensureWorkspaceTrusted, latestConversation, isAntigravity, launchArgs, launchCommand, eventsFile, receiptsFile, migrateConfiguration, installHooks};
