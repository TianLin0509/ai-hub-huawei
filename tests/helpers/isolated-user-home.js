'use strict';
// 隔离实例的用户目录（2026-12-22）：默认圈进测试根，启动前再核一遍账号目录有没有越界。
// 起因：默认 Codex 账号列表写着「用户目录/.codex-profiles/second」，启动器没隔离用户目录，
// 隔离实例拿真实登录查了额度，违反「隔离测试不借号」。
// 不留「用真实用户目录」的口子：Claude、Kimi 等都会顺着真实用户目录找到真登录，没有用例需要它（Antigravity 审查 P1-1）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const HOME_KEY = /^(?:USERPROFILE|HOME|HOMEDRIVE|HOMEPATH)$/i;

const inside = (root, target) => {
  const real = p => { try { return fs.realpathSync.native(p); } catch { const up = path.dirname(p); return up === p ? p : path.join(real(up), path.basename(p)); } };
  const rel = path.relative(real(path.resolve(root)), real(path.resolve(target)));
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
};
// 测试根 = 数据目录的上一级；上一级是盘根或装着用户目录时，边界会大到把真账号也算「在里面」，收窄成数据目录本身。
function accountRoot(dataDir) {
  const own = path.resolve(dataDir), parent = path.dirname(own);
  return path.dirname(parent) === parent || inside(parent, os.homedir()) ? own : parent;
}
// 唯一的例外：绿区真机用例用那台机器原来登录的公司 CodeAgent（~/.cac，凭据留原处、不复制）。
// 只有共用入口 codeagent-login-dir.js 过了三道检查才登记，按数据目录认；Claude、Codex、Gemini、Kimi 一律固定到测试根。
const logins = new Map();
const keyOf = dir => path.resolve(dir).toLowerCase();
function grantCodeAgentLogin(dataDir, home) { logins.set(keyOf(dataDir), path.resolve(home)); }
const grantedHome = dataDir => logins.get(keyOf(dataDir)) || '';
// 产品自己已不复制真实 WeLink 登录（welink-home.js offLimits），这里再兜一层：没指定替身时 Hub 会顺着 npm 全局目录、PATH 找到真 welink-cli。
// 所以不看调用方传了什么，一律：助理关、助理定时器关、welink-cli 只能是替身脚本。
const HUB_REPO = path.resolve(__dirname, '..', '..');
const WELINK_STANDIN = path.join(HUB_REPO, 'tests', 'fixtures', 'welink-cli-standin.js');
// 仓库里认可的 welink-cli 替身（白名单，按真实路径比）；仓库里别的 .js（main.js 等）一律不认。新增替身要登记到这里。
const WELINK_STANDINS = [WELINK_STANDIN];
const realOf = p => { try { return fs.realpathSync.native(p).toLowerCase(); } catch { return path.resolve(p).toLowerCase(); } };
// 认可的替身：仓库白名单里的，或测试根里（且不在仓库里）的 .js 脚本。
const isWelinkStandin = (cli, testRoot) => path.isAbsolute(cli) && fs.existsSync(cli) && /\.[cm]?js$/i.test(cli)
  && (WELINK_STANDINS.some(f => realOf(f) === realOf(cli)) || (inside(testRoot, cli) && !inside(HUB_REPO, cli)));
function pinWelinkForRealHome(env, testRoot) {
  const pick = name => Object.keys(env).filter(k => k.toUpperCase() === name);
  const value = name => { const keys = pick(name); return keys.length ? env[keys[keys.length - 1]] : undefined; };
  if (value('CLAUDE_HUB_COMPANY_ASSISTANT') === '1') throw new Error('isolated Hub: 用原登录目录时不能打开企业助理（CLAUDE_HUB_COMPANY_ASSISTANT=1）——助理会复制真实 WeLink 登录');
  const cli = value('CLAUDE_HUB_WELINK_CLI') || WELINK_STANDIN;
  if (!isWelinkStandin(cli, testRoot)) throw new Error(`isolated Hub: 用原登录目录时 CLAUDE_HUB_WELINK_CLI 必须是仓库登记的替身（tests/fixtures/welink-cli-standin.js）或测试根里的替身脚本（.js），现在是 ${cli}`);
  for (const name of ['CLAUDE_HUB_COMPANY_ASSISTANT', 'CLAUDE_HUB_ASSISTANT_TIMER', 'CLAUDE_HUB_WELINK_CLI', 'CLAUDE_HUB_WELINK_HOME', 'CLAUDE_HUB_ASSISTANT_DIR']) for (const k of pick(name)) delete env[k];
  Object.assign(env, { CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_WELINK_CLI: cli });
}
// 默认显式传空串，让 CodeAgent 跟随下面选定的用户目录（包括共用入口登记的原登录）。
// Windows 同名变量不分大小写；合并后只留一份，避免 spawn 选到父进程的另一种拼写。
function pinCodeAgentEnv(env, extraEnv, testRoot) {
  const selector = 'AI_HUB_CODEAGENT_CONFIG_ENV';
  const keys = (obj, name) => Object.keys(obj).filter(k => k.toUpperCase() === name.toUpperCase());
  const selected = keys(extraEnv, selector).at(-1) || keys(env, selector).at(-1);
  const custom = selected && String(env[selected] || '').trim();
  if (selected) {
    for (const k of keys(env, selector)) delete env[k];
    env[selector] = custom;
  }
  const names = ['CODEAGENT3_CONFIG_DIR', 'AI_HUB_CODEAGENT_CONFIG_DIR'];
  if (custom && !names.includes(custom.toUpperCase())) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(custom) || HOME_KEY.test(custom)
        || /^(?:AI_HUB_CODEAGENT_CONFIG_ENV|CLAUDE_HUB_(?:DATA_DIR|HOME_DIR|E2E|E2E_WINDOW_MODE)|PATH|SYSTEMROOT)$/i.test(custom)) {
      throw new Error('isolated Hub: AI_HUB_CODEAGENT_CONFIG_ENV 必须指向独立的 CodeAgent 目录变量');
    }
    names.push(custom);
  }
  for (const name of names) {
    let dir = '';
    for (const k of keys(extraEnv, name)) {
      dir = String(extraEnv[k] || '').trim();
      if (dir && (!path.isAbsolute(dir) || !inside(testRoot, dir))) {
        throw new Error(`isolated Hub refuses to start: account homes outside the test root — codeagent/${k} 必须为空或指向测试根内的绝对路径；用原登录请走 tests/helpers/codeagent-login-dir.js`);
      }
    }
    for (const k of keys(env, name)) delete env[k];
    env[name] = dir;
  }
}
// WeLink 桌面端的登录文件在 %APPDATA%\WeLink_Desktop：默认换成测试根里的空目录，不动整个 APPDATA。
// 用例自己给了测试根里的 APPDATA（在里面摆假登录）就跟着它走；直接指定目录也行，但必须在测试根内。
function pinWelinkDesktop(env, { dataDir, extraEnv, testRoot }) {
  const KEY = 'AI_HUB_TEST_WELINK_DESKTOP_DIR', pick = name => Object.entries(extraEnv).find(([k, v]) => k.toUpperCase() === name && v)?.[1];
  const own = pick(KEY), appData = pick('APPDATA');
  if (own && !inside(testRoot, own)) throw new Error(`isolated Hub requires ${KEY} inside the test root`);
  for (const k of Object.keys(env)) if (k.toUpperCase() === KEY) delete env[k];
  env[KEY] = own || (appData && inside(testRoot, appData) ? path.join(appData, 'WeLink_Desktop') : path.join(path.resolve(dataDir), 'no-welink-desktop'));
}
// 改 env 里的用户目录：一律圈进测试根；用例自己指定的目录也必须在测试根内。
function applyUserHome(env, { dataDir, extraEnv = {} } = {}) {
  const testRoot = accountRoot(dataDir);
  pinCodeAgentEnv(env, extraEnv, testRoot);
  pinWelinkDesktop(env, { dataDir, extraEnv, testRoot });
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'AI_HUB_TEST_FORBID_MODEL_MENU') delete env[key];
  const asked = Object.entries(extraEnv).filter(([k, v]) => /^(?:USERPROFILE|HOME)$/i.test(k) && v);
  for (const [k, v] of asked) if (!inside(testRoot, v)) throw new Error(`isolated Hub requires ${k} inside the test root`);
  const login = grantedHome(dataDir);
  if (login) {
    if (asked.length) throw new Error('isolated Hub: 用原登录目录时不能再改 USERPROFILE / HOME，否则找不到那台机器的 ~/.cac');
    for (const key of Object.keys(env)) if (HOME_KEY.test(key)) delete env[key];
    Object.assign(env, { USERPROFILE: login, HOME: login });
    for (const [key, name] of [['CLAUDE_CONFIG_DIR', 'claude'], ['CODEX_HOME', 'codex'], ['GEMINI_CLI_HOME', 'gemini'], ['KIMI_CODE_HOME', 'kimi']]) env[key] ||= path.join(path.resolve(dataDir), 'pinned-accounts', name);
    env.AI_HUB_TEST_FORBID_MODEL_MENU = '1'; // 菜单换模型会改真实账号的默认模型（12-24 实测）：一律不许开，调用方覆盖不了
    // WeLink 登录由产品自己隔开（core/company-assistant/welink-home.js offLimits：设了 CLAUDE_HUB_HOME_DIR 又用着真实用户目录，就不复制、不使用）。
    pinWelinkForRealHome(env, testRoot); // 助理关、助理定时器关、welink-cli 只认登记替身或测试根里的替身脚本；没指定就用仓库替身
    // 会话搜索默认按系统用户目录找历史：别家的记录也不读。
    for (const name of ['CLAUDE', 'CODEX', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${name}_ROOTS`] ||= path.join(path.resolve(dataDir), 'pinned-accounts', 'no-history');
    return env;
  }
  const pick = name => asked.find(([k]) => k.toUpperCase() === name)?.[1];
  const home = path.resolve(pick('USERPROFILE') || pick('HOME') || path.join(dataDir, 'user-home'));
  for (const key of Object.keys(env)) if (HOME_KEY.test(key)) delete env[key];
  env.USERPROFILE = home;
  env.HOME = path.resolve(pick('HOME') || home);
  return env;
}
// 启动测试的会话自己的账号环境，一律不带进隔离实例（要测就经 extraEnv 显式传，且照样核对）。
const ACCOUNT_ENV = /^(?:CODEX_HOME|CODEX_SQLITE_HOME|GEMINI_CLI_HOME|KIMI_CODE_HOME|BAILIAN_CONFIG_DIR|CODEAGENT3_CONFIG_DIR|AI_HUB_CODEAGENT_CONFIG_DIR|SSH_TTY|AI_HUB_ANTIGRAVITY_.*)$/i;
// 从配好密钥的终端起测试，密钥也不带进去。
const SECRET_ENV = /^(?:HUB_[A-Z]+_API_KEY|ANTHROPIC_(?:API_KEY|AUTH_TOKEN)|CLAUDE_CODE_OAUTH_TOKEN|(?:OPENAI|CODEX|GEMINI|GOOGLE|DEEPSEEK|DASHSCOPE|MOONSHOT|KIMI|ZHIPU)_API_KEY|AI_HUB_API_GATEWAY_KEY|AI_HUB_TOKEN_PLAN_KEY)$/i;
function dropAccountEnv(env) { for (const key of Object.keys(env)) if (ACCOUNT_ENV.test(key) || SECRET_ENV.test(key)) delete env[key]; return env; }
// Antigravity 主账号的登录在 Windows 凭据管理器里，换用户目录挡不住：没指定假 CLI 就不让真 CLI 起来；
// 指定的 CLI 必须是测试根或仓库里的替身。产品代码（core/antigravity-config.js）也拦一道，这里兼顾旧安装包。
function guardAntigravity(env, { testRoot, hubRoot }) {
  const command = env.AI_HUB_ANTIGRAVITY_COMMAND;
  if (!command) return;
  if (path.isAbsolute(command) && (inside(testRoot, command) || inside(hubRoot, command))) return;
  throw new Error(`isolated Hub refuses to start: real Antigravity CLI ${command}。隔离测试不借号：请用测试根或仓库里的假 CLI`);
}
// 在同一份环境里列出三家账号的目录（只读配置，不碰登录文件）。
// CodeAgent 目录显式指定时也要在测试根内；要用那台机器原来的登录只能走共用入口（直接传目录变量，隔离 Hub 启动时会往里写钩子和设置）。
// legacy：启动的不是本仓代码（旧安装包、别的目录），旧版直接按系统用户目录找 Codex 账号，也列进来。
function accountHomes(env, hubRoot, { legacy = false } = {}) {
  const code = `const os=require('os'),path=require('path'),H=${JSON.stringify(hubRoot)};
const c=require(path.join(H,'core/hub-config')).getConfig(),home=os.homedir(),hubHome=process.env.CLAUDE_HUB_HOME_DIR||home;
const out=[],A=require(path.join(H,'core/antigravity-subscription-profiles')),L=require(path.join(H,'core/claude-subscription-profiles'));
const add=(kind,id,dir)=>{const d=String(dir||'');if(!d)return;for(const base of new Set([hubHome,home]))out.push({kind,id,dir:/^~(?=[\\\\/]|$)/.test(d)?path.join(base,d.slice(1)):d})};
for(const p of c.codexSubscriptionProfiles||[])add('codex',p.id,p.home);
add('codex','default',process.env.CODEX_HOME||path.join(home,'.codex'));add('codex','default',path.join(hubHome,'.codex'));
if(${JSON.stringify(legacy)}){add('codex','default',path.join(home,'.codex'));add('codex','second',path.join(home,'.codex-profiles','second'));}
for(const p of L.normalizeProfiles(c.claudeSubscriptionProfiles))add('claude',p.id,p.home);
add('claude','default',process.env.CLAUDE_CONFIG_DIR||path.join(hubHome,'.claude'));
for(const p of (A.storedProfiles||A.normalizeProfiles)(c.antigravitySubscriptionProfiles))add('antigravity',p.id,p.home);
add('antigravity','default',path.join(hubHome,'.gemini'));
for(const [kind,key] of [['antigravity','AI_HUB_ANTIGRAVITY_HOME'],['antigravity','GEMINI_CLI_HOME'],['codex','CODEX_SQLITE_HOME'],['kimi','KIMI_CODE_HOME'],['codeagent','AI_HUB_CODEAGENT_CONFIG_DIR'],['codeagent','CODEAGENT3_CONFIG_DIR']])add(kind,key,process.env[key]);
const seen=new Set();process.stdout.write('\\n@@'+JSON.stringify(out.filter(x=>{const k=JSON.stringify(x);return !seen.has(k)&&seen.add(k)})))`;
  const text = execFileSync(process.execPath, ['-e', code], { env, cwd: hubRoot, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return JSON.parse(text.slice(text.lastIndexOf('@@') + 2));
}
// allowExternalState 也照查：它放开的是数据目录位置，不放开账号。
// 要启动的那份代码里有没有某一句。打好包的程序总是跑自己带的 app.asar，传什么入口目录都一样，所以先看它；没有才看入口。
function appHas({ entryPath = '', executablePath = '' } = {}, file, mark) {
  const isAsar = f => { try { return /\.asar$/i.test(f) && fs.statSync(f).isFile(); } catch { return false; } };
  const own = executablePath && path.join(path.dirname(executablePath), 'resources', 'app.asar');
  const asar = isAsar(own) ? own : entryPath && [entryPath, path.join(entryPath, 'app.asar'), path.join(entryPath, 'resources', 'app.asar')].find(isAsar);
  if (!asar && entryPath) { try { return fs.readFileSync(path.join(entryPath, file)).includes(mark); } catch { return false; } }
  if (!asar) return false;
  const fd = fs.openSync(asar, 'r'), buf = Buffer.alloc(4 << 20); let tail = Buffer.alloc(0);
  try { for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) { const chunk = Buffer.concat([tail, buf.subarray(0, n)]); if (chunk.includes(mark)) return true; tail = Buffer.from(chunk.subarray(-mark.length)); } } finally { fs.closeSync(fd); }
  return false;
}
// 旧版会直接用这台机器的哪些真实登录，以及修好那一版的标记（WeLink 394 起，Codex 395 起，模型菜单和 WeLink 桌面端 399 起）。
const OLD_APP_USES = [
  { files: [['.codex', 'auth.json'], ['.codex-profiles', 'second', 'auth.json']], source: 'core/codex-usage-scope.js', mark: 'opts.homeDir || process.env.CLAUDE_HUB_HOME_DIR || os.homedir()' },
  { files: [['.welink-cli', 'credentials.json']], source: 'core/company-assistant/welink-home.js', mark: 'function offLimits(' },
  { files: [['.cac']], source: 'core/codeagent-model-picker.js', mark: 'AI_HUB_TEST_FORBID_MODEL_MENU' }, // 开菜单换模型会改账号默认模型
  { files: [['AppData', 'Roaming', 'WeLink_Desktop']], source: 'core/welink-desktop-dir.js', mark: 'AI_HUB_TEST_WELINK_DESKTOP_DIR' },
];
function assertAccountHomesInside(env, { testRoot, hubRoot, legacy = false, app } = {}) {
  const login = grantedHome(env.CLAUDE_HUB_DATA_DIR || '.');
  if (login && legacy) {
    // 启动的不是本仓代码：旧版直接按系统用户目录找 Codex 登录，还会把 WeLink 登录复制一份，固定目录的变量它不认。
    // 确认那份代码认得这些变量就放行；不认得时，本机有这两样登录就不启动（只看文件在不在，不读）。
    for (const { files, source, mark } of OLD_APP_USES) {
      const real = files.map(p => path.join(login, ...p)).find(f => fs.existsSync(f));
      if (real && !appHas(app, source, mark)) throw new Error(`isolated Hub refuses to start: 安装包太旧，会用到这台机器的真实登录（${real}）。隔离测试不借号：换成带这项隔离的版本`);
    }
    legacy = false;
  }
  const out = accountHomes(env, hubRoot, { legacy }).filter(x => !inside(testRoot, x.dir));
  if (out.length) throw new Error(`isolated Hub refuses to start: account homes outside the test root — ${out.map(x => `${x.kind}/${x.id}: ${x.dir}`).join('; ')}。隔离测试不借号：把账号目录放进测试根`);
}
// 测试根里不许有任何一家的真实登录文件（含拷进来的 CodeAgent 登录）；测试现编的短假值不受影响。
const LOGIN_FILES = new Set(['.credentials.json', 'auth.json', 'oauth_creds.json', 'credentials.json', '.claude.json', '.cac.json', 'antigravity-oauth-token', 'kimi-code.json']);
const REAL_LOGIN = new RegExp([
  'sk-ant-[a-z]{2,5}\\d*-[A-Za-z0-9_-]{40,}', '\\bsk-[A-Za-z0-9_-]{32,}', '\\bAIza[0-9A-Za-z_-]{30,}',
  '"(?:access_token|refresh_token|id_token|accessToken|refreshToken|xAuthToken|api_key|apiKey|OPENAI_API_KEY)"\\s*:\\s*"(?:eyJ|ya29\\.|1\\/\\/)[^"\\s]{16,}"',
  '"(?:access_token|refresh_token|id_token|accessToken|refreshToken|xAuthToken)"\\s*:\\s*"[^"\\s]{40,}"'].join('|'));
const FAKE_JWT = /"[A-Za-z0-9_-]{1,3}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{1,3}"/g; // 现编的 "x.<内容>.y"
const ACCOUNT_DIR = /[\\/](?:\.(?:antigravity|gemini|codex|claude|kimi|cac)|codeagent-pool|pinned-accounts)/i; // 账号目录套得深，多看几层
// 测试现编的长密钥：同一小段重复三次以上，或一长串相同字符。
const FAKE_KEY = /sk-(?:([A-Za-z0-9]{2,20}?)\1{2,}|[A-Za-z0-9-]*?([A-Za-z0-9])\2{11,})(?![A-Za-z0-9_-])/g;
const SCAN_BUDGET = 20000;
function assertNoLoginInside(dataDir) {
  const own = path.resolve(dataDir), root = path.dirname(own) === path.resolve(os.tmpdir()) ? own : accountRoot(own);
  // 放行时，卡片成员的镜像用户目录是 Hub 自己拿链接拼的，指回真实用户目录；重启同一个数据目录不能因此被拦。
  const skip = new Set(['node_modules', '.git', 'projects', ...(grantedHome(own) ? ['member-card-settings'] : [])]);
  let budget = SCAN_BUDGET;
  const walk = (dir, depth) => {
    if (depth > (ACCOUNT_DIR.test(dir) ? 8 : 4)) return;
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (--budget <= 0) throw new Error(`isolated Hub refuses to start: ${root} 里超过 ${SCAN_BUDGET} 个条目，没法查完有没有登录文件；请用小一点的专用测试目录`);
      const file = path.join(dir, e.name);
      if (e.isDirectory()) { if (!skip.has(e.name)) walk(file, depth + 1); continue; }
      if (!e.isFile() || !(LOGIN_FILES.has(e.name) || (e.name === 'config.json' && dir === own))) continue; // Hub 自己的 config.json 里可能有按量 Key
      let text = ''; try { if (fs.statSync(file).size < 2_000_000) text = fs.readFileSync(file, 'utf8'); } catch {}
      if (REAL_LOGIN.test(text.replace(FAKE_JWT, '""').replace(FAKE_KEY, ''))) throw new Error(`isolated Hub refuses to start: 测试目录里有真实登录文件或密钥 ${file}。隔离测试不借号：用假 CLI 回放；绿区真机用例走 tests/helpers/codeagent-login-dir.js`);
    }
  };
  walk(root, 1);
}
module.exports = { WELINK_STANDIN, grantCodeAgentLogin, assertNoLoginInside, applyUserHome, assertAccountHomesInside, accountHomes, accountRoot, dropAccountEnv, guardAntigravity };
