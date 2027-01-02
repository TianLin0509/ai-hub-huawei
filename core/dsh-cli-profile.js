'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The runtime is installed separately; Hub's shared node_modules stays intact.
const RUNTIME_FILES = ['@deepseek-ai/dsh/lib/bin.js', '@deepseek-harness-tui/dsh-tui/package.json'];
const TUI_PACKAGES = ['@deepseek-ai/dsh-tui', '@deepseek-harness-tui/dsh-tui'];
const DSH_REPAIR_HINT = '请点击「一键修复 DSH」：默认由 Hub 装一份自管的运行环境，按界面包要求配套 @deepseek-ai/dsh 和 @deepseek-harness-tui/dsh-tui 及同代插件，不改你的全局 npm。';
function tuiPackageAt(modules) { return TUI_PACKAGES.find(name => fs.existsSync(path.join(modules, name, 'package.json'))); }
function isRuntimeRoot(root) {
  return fs.existsSync(path.join(root, 'node_modules', RUNTIME_FILES[0])) && !!tuiPackageAt(path.join(root, 'node_modules'));
}

// 用户自己全局安装 DSH 可能落在的根目录（根目录下有 node_modules）。只读文件，不运行 npm。
function npmrcPrefix(file) {
  try {
    const m = /^\s*prefix\s*=\s*(.+?)\s*$/m.exec(fs.readFileSync(file, 'utf8'));
    return m ? m[1].replace(/^["']|["']$/g, '').replace(/\$\{([^}]+)\}/g, (_, k) => process.env[k] || '') : '';
  } catch { return ''; }
}
function userInstalledRoots(env = process.env) {
  const get = name => { const k = Object.keys(env).find(x => x.toLowerCase() === name.toLowerCase()); return k ? String(env[k] || '') : ''; };
  const roots = [];
  const home = get('USERPROFILE');
  roots.push(get('NPM_CONFIG_PREFIX'));
  if (home) roots.push(npmrcPrefix(path.join(home, '.npmrc')));
  // npm 在 Windows 上把 dsh.cmd 放在全局目录本身，模块在它下面的 node_modules。
  for (const dir of get('PATH').split(path.delimiter).map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    if (['dsh.cmd', 'dsh.ps1', 'dsh'].some(name => fs.existsSync(path.join(dir, name)))) roots.push(dir, path.dirname(dir));
  }
  // Node 安装目录（含 nvm 各版本、CodeAgent 自带）：默认全局目录有时就是它；它自带的 npmrc 也可能写了 prefix。
  try {
    for (const dir of require('./local-node').candidateDirs(env)) {
      if (!fs.existsSync(path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node'))) continue;
      roots.push(dir, npmrcPrefix(path.join(dir, 'node_modules', 'npm', 'npmrc')));
    }
  } catch (_) {}
  const local = get('LOCALAPPDATA');
  if (local) roots.push(path.join(local, 'pnpm', 'global', '5'));
  const seen = new Set();
  return roots.filter(r => r && path.isAbsolute(r)).filter(r => { const k = path.resolve(r).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}

// ---------- 分情况识别（2026-11-17）----------
// 同事反馈「装了 DSH 却显示没装」：以前只认「同一个目录里同时有核心和界面包」，只装了核心、只装了桌面版、
// 核心和界面包装在两个目录的都被判成没装，提示也不说缺什么。这里把能找到的都列出来，再给出结论：
//   ready        同一目录核心 + 界面包，同代插件齐（或 Hub 一键安装的那份）
//   split        核心在 A、界面包在 B，界面包那边同代插件齐、和核心版本配套 → Hub 在自己目录里把两边接起来
//   incomplete   核心和界面包都有，但界面包要的同代插件缺几个（启动时会报 Cannot find package）
//   mismatch     核心和界面包版本不配套（界面包声明的版本范围不含这个核心）
//   core-no-tui  只装了核心（npm i -g @deepseek-ai/dsh），缺终端界面包
//   tui-no-core  只装了界面包，缺核心
//   desktop-only 只装了 DSH 桌面版：桌面版把核心封在自己的 app.asar 里、由桌面程序自带的 Electron 运行，
//                也不带终端界面包（官方仓库 apps/desktop 的打包清单只有 dsh 与 desktop-host），Hub 借用不了
//   none         什么都没找到
// 只读文件、不起进程；体检和新建会话随时可以调。
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } }
function sameDir(a, b) { return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase(); }
function coreAt(root) {
  const modules = path.join(root, 'node_modules');
  let entryPath = path.join(modules, RUNTIME_FILES[0]);
  const pkg = readJson(path.join(modules, '@deepseek-ai/dsh/package.json'));
  // 入口以包的 bin 为准（公司内部镜像的包布局可能不同，2026-11-20）；读不到 bin 时仍认原来的 lib/bin.js。
  if (!fs.existsSync(entryPath) && pkg) {
    const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin && (pkg.bin.dsh || Object.values(pkg.bin)[0]);
    const alt = bin ? path.join(modules, '@deepseek-ai', 'dsh', bin) : '';
    if (alt && fs.existsSync(alt)) entryPath = alt;
  }
  if (!fs.existsSync(entryPath)) return null;
  return { root, modules, entryPath, version: pkg?.version || '' };
}
function tuiAt(root) {
  const modules = path.join(root, 'node_modules');
  const name = tuiPackageAt(modules);
  if (!name) return null;
  const dir = path.join(modules, name);
  const pkg = readJson(path.join(dir, 'package.json')) || {};
  return { root, modules, name, dir, version: pkg.version || '', peers: pkg.peerDependencies || {} };
}
// Node 解析包的规矩：从包自己的真实目录往上，每层的 node_modules 里找。界面包要的同代插件必须这样能找到。
function resolveFrom(cur, name) {
  for (;;) {
    const file = path.join(cur, 'node_modules', name, 'package.json');
    if (fs.existsSync(file)) return { version: readJson(file)?.version || '' };
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}
// 从某个目录往上（Node 解析包的规矩）找终端界面包：npm link 的源码自建版，界面包常在工作区的 node_modules 里（定位中心用）。
function tuiNear(dir) {
  let cur = dir;
  try { cur = fs.realpathSync(dir); } catch (_) {}
  for (;;) {
    const hit = tuiAt(cur);
    if (hit) return hit;
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}
// r23 配套规则：界面包 peerDependencies 里的 @deepseek-ai/dsh 与 @deepseek-ai/dsh-* 要和核心同代。
function peerCheck(tui, core) {
  let semver = null;
  try { semver = require('semver'); } catch (_) {}
  const fits = (v, range) => !semver || !v || !semver.valid(v) || semver.satisfies(v, String(range), { includePrerelease: true });
  const missing = [], wrong = [];
  let coreFits = true, pluginDir;
  for (const [name, range] of Object.entries(tui.peers || {})) {
    if (!(name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))) continue;
    if (core && core.version && !fits(core.version, range)) coreFits = false;
    if (name === '@deepseek-ai/dsh') continue;
    // 所有插件从同一个界面包目录向上找。只在这次检查中复用，重装或换链接后下次重新解析。
    if (!pluginDir) {
      try { pluginDir = fs.realpathSync(tui.dir); } catch (_) { pluginDir = tui.dir; }
    }
    const hit = resolveFrom(pluginDir, name);
    if (!hit) missing.push(name);
    else if (!fits(hit.version, range)) wrong.push(`${name}@${hit.version}`);
  }
  return { missing, wrong, coreFits, ok: coreFits && !missing.length && !wrong.length };
}

// DSH 桌面版（官方 apps/desktop：productName「DeepSeek Harness」，NSIS 按用户安装、不能改目录 → %LOCALAPPDATA%\Programs\DeepSeek Harness）。
// 另两条线索：桌面版「管理 dsh 命令」注册到 PATH 的 resources\runtime\cli 下的 dsh.cmd；桌面版独占的 ~/.dsh/profiles/desktop。
function findDshDesktop(env = process.env) {
  const get = name => { const k = Object.keys(env).find(x => x.toLowerCase() === name.toLowerCase()); return k ? String(env[k] || '') : ''; };
  // 只列 resources 目录，不碰 app.asar 本身：Hub 跑在 Electron 里，它会把 .asar 当压缩包去解析。
  const isApp = dir => { try { return fs.readdirSync(path.join(dir, 'resources')).some(n => /^app\.asar$/i.test(n)); } catch { return false; } };
  const local = get('LOCALAPPDATA');
  if (local) {
    const programs = path.join(local, 'Programs');
    let names = [];
    try { names = fs.readdirSync(programs); } catch (_) {}
    const hit = names.filter(n => /deepseek|^dsh/i.test(n)).map(n => path.join(programs, n)).find(isApp);
    if (hit) return { dir: hit, via: 'programs' };
  }
  // 桌面版在 %APPDATA%\DSH Desktop\host-commands\<profile>\generations\<id>\bin（或 cli\<id>\bin）生成的命令（以 multica 源码为准，2026-11-20）。
  try {
    const { dshDesktopDirs } = require('./harness-locator/sources');
    const hit = dshDesktopDirs({ env, fs, platform: process.platform }).find(d => !d.empty && ['dsh.exe', 'dsh.cmd', 'dsh.bat'].some(n => fs.existsSync(path.join(d.path, n))));
    if (hit) return { dir: hit.path, via: 'host-commands' };
  } catch (_) { /* 只影响这一条线索 */ }
  for (const dir of get('PATH').split(path.delimiter).map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    const m = /^(.*?)[\\/]resources[\\/]runtime[\\/]cli(?:[\\/]bin)?[\\/]?$/i.exec(dir);
    if (m && ['dsh.cmd', 'dsh'].some(n => fs.existsSync(path.join(dir, n)))) return { dir: m[1], via: 'path' };
  }
  const home = get('USERPROFILE') || get('HOME');
  const dshHome = get('DSH_HOME') || (home ? path.join(home, '.dsh') : '');
  if (dshHome && fs.existsSync(path.join(dshHome, 'profiles', 'desktop', 'package.json'))) return { dir: null, via: 'profile' };
  return null;
}

// %LOCALAPPDATA%\Programs 下带 node_modules 的目录（有人把 Node 或便携 npm 装在这里）也当候选。
function programsRoots(env) {
  const k = Object.keys(env).find(x => x.toLowerCase() === 'localappdata');
  if (!k || !env[k]) return [];
  const programs = path.join(String(env[k]), 'Programs');
  let names = [];
  try { names = fs.readdirSync(programs); } catch (_) {}
  return names.map(n => path.join(programs, n)).filter(d => fs.existsSync(path.join(d, 'node_modules')));
}

// 先看记录和全局 npm。只在前面的目录不配套时才扫描定位中心、PATH 等后续来源。
function* candidateRoots(env) {
  try {
    const file = path.join(os.homedir(), '.dsh', 'hub-cli-runtime.json');
    if (fs.existsSync(file)) yield { root: readJson(file)?.root, source: 'recorded' };
  } catch (_) {}
  if (env.APPDATA) yield { root: path.join(env.APPDATA, 'npm'), source: 'npm-global' };
  // 2026-11-20：定位中心以命令为准找到的 dsh（解析 dsh.cmd / dsh.ps1 命令壳、npm link 的源码自建版、注册表最新 PATH、fnm / volta 等），
  // 它们的核心所在的全局目录也当候选；核心包不在 node_modules 里（内源版、源码自建）时按包自己的目录。
  try {
    for (const c of require('./harness-locator').quickAll('dsh', { env })) {
      const f = c.form;
      if (!f || f.kind !== 'node' || !f.pkg || c.source === 'hub-managed') continue;
      const m = /^(.*?)[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh[\\/]/i.exec(f.script);
      if (m) yield { root: m[1], source: 'user' };
    }
  } catch (_) { /* 定位中心不可用时只看下面原来的目录 */ }
  for (const root of userInstalledRoots(env)) yield { root, source: 'user' };
  for (const root of programsRoots(env)) yield { root, source: 'programs' };
}

// 用户自己装的内源 DSH（客户端、压缩包、源码），核心自带 ACP：只能给卡片会话用（core/harness-locator/inner-dsh.js）。
function innerRuntime(env) {
  try { return require('./harness-locator').dshCardRuntime({ env }); } catch { return null; }
}

// 一句话讲清「在哪找到了什么、缺什么」，体检、报错卡、会话错误都用它。
function describeRuntimeIssue(d) {
  const at = x => (x && x.root) || '';
  const ver = x => (x && x.version ? ' v' + x.version : '');
  const list = names => names.slice(0, 4).join('、') + (names.length > 4 ? ` 等 ${names.length} 个` : '');
  if (d.inner) return `找到了${d.inner.name}，卡片会话直接用它；终端方式还缺配套的终端界面包（TUI）`;
  switch (d.state) {
    case 'ready': return `DSH 核心${ver(d.core)} + 终端界面包${ver(d.tui)}（${at(d.core)}）`;
    case 'split': return `DSH 核心${ver(d.core)} 在 ${at(d.core)}，终端界面包${ver(d.tui)} 在 ${at(d.tui)}，版本配套，Hub 会把两边接起来用`;
    case 'core-no-tui': return `找到了 DSH 核心${ver(d.core)}（${at(d.core)}），但缺终端界面包（TUI，@deepseek-harness-tui/dsh-tui）`;
    case 'tui-no-core': return `找到了终端界面包（TUI）${ver(d.tui)}（${at(d.tui)}），但缺 DSH 核心（@deepseek-ai/dsh）`;
    case 'desktop-only': return `找到了 DSH 桌面版${d.desktop && d.desktop.dir ? `（${d.desktop.dir}）` : ''}，但桌面版不是终端版：它的核心封在桌面程序里、也不带终端界面包（TUI），Hub 借用不了`;
    case 'mismatch': return `DSH 核心${ver(d.core)}（${at(d.core)}）和终端界面包${ver(d.tui)}（${at(d.tui)}）版本不配套${d.wrong && d.wrong.length ? `（${list(d.wrong)}）` : ''}`;
    case 'incomplete': return `DSH 核心${ver(d.core)} 和终端界面包${ver(d.tui)} 都在（${at(d.tui)}），但界面包要的同代插件缺 ${d.missing.length} 个：${list(d.missing)}`;
    case 'configured-incomplete': return d.message;
    default: return '这台电脑上没找到 DSH（npm 全局目录、PATH 上的 dsh、nvm/pnpm、%LOCALAPPDATA%\\Programs 和 Hub 一键安装的位置都看过）';
  }
}

function managedPair(env) {
  try {
    const dir = require('./cli-tools/registry').managedDshRoot(env);
    const core = dir && coreAt(dir), tui = dir && tuiAt(dir);
    if (core && tui) return { core: { ...core, source: 'hub' }, tui: { ...tui, source: 'hub' } };
  } catch (_) {}
  return null;
}

// 定位中心里手动指定的那份 DSH，核心和终端界面包都在才算；只能开卡片的（桌面客户端、源码版）照原来的规则走。
// 用户选的多半是 npm 的命令壳（...\npm\dsh.cmd），先解析到真正的脚本再认目录。
function manualScript(locator) {
  const file = locator.savedManual('dsh');
  if (!file) return '';
  const form = require('./harness-locator/shim').resolveFile(file, { fs: locator.fs, platform: locator.platform });
  return form.kind === 'missing' ? '' : form.script || file;
}
function pinnedPair(env) {
  try {
    const locator = require('./harness-locator').get();
    if (!locator.sameUser(env)) return null;
    const m = /^(.*?)[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh[\\/]/i.exec(manualScript(locator));
    const core = m && coreAt(m[1]), tui = core && tuiAt(m[1]);
    if (!core || !tui) return null;
    const source = require('./cli-tools/registry').copyAt('dsh', core.entryPath, env) ? 'hub' : 'manual';
    return { core: { ...core, source }, tui: { ...tui, source } };
  } catch (_) { return null; }
}

function diagnoseDshRuntime(entry = {}, env = process.env, { forLaunch = false } = {}) {
  const explicit = entry.cliRoot || env.AI_HUB_DSH_CLI_ROOT;
  let userOwn = null;
  const result = (state, core, tui, extra = {}) => {
    // 桌面版只能用于诊断。正常启动不扫它，完整体检、启动失败仍给出原来的提示。
    const desktop = forLaunch && extra.runtime ? null : findDshDesktop(env);
    return { state: state === 'none' && desktop ? 'desktop-only' : state, core: core || null, tui: tui || null,
      desktop, inner: extra.runtime ? null : innerRuntime(env), missing: [], wrong: [], userRoot: userOwn ? userOwn.root : null, ...extra };
  };
  const runtimeOf = (core, tui) => ({ version:core.version, root: core.root, modules: core.modules, entryPath: core.entryPath, tuiPackage: tui.name });
  // 界面上手动选定了一份成套的（含切回 Hub 保留的上一版）：启动就用它，和组件中心显示的一致。
  const pinned = pinnedPair(env);
  if (pinned) return result('ready', pinned.core, pinned.tui, { source: pinned.core.source, runtime: runtimeOf(pinned.core, pinned.tui) });
  if (explicit) {
    const core = path.isAbsolute(explicit) ? coreAt(explicit) : null, tui = path.isAbsolute(explicit) ? tuiAt(explicit) : null;
    if (core && tui) return result('ready', core, tui, { source: 'configured', runtime: runtimeOf(core, tui) });
    const message = `DSH CLI 终端运行环境不完整（设置里指定的目录 ${explicit} ${core ? '缺终端界面包（TUI）' : tui ? '缺 DSH 核心' : '里没有 DSH'}）`;
    // 指定目录不完整、Hub 自管的已装好：改用自管的。默认「一键补齐」只装 Hub 自管目录，装好要能立即生效（r26a 审查）。
    const managed = managedPair(env);
    if (managed) return result('ready', managed.core, managed.tui, { source: 'hub', runtime: runtimeOf(managed.core, managed.tui),
      configured: explicit, configuredIssue: message });
    return result('configured-incomplete', core, tui, { source: 'configured', configured: explicit, message });
  }
  // 用户在 Hub 里更新过、自己装的那份更旧（registry.setPrefer）：先用 Hub 这份。
  let preferred = null;
  try { preferred = require('./cli-tools/registry').preferredManaged('dsh', env) && managedPair(env); } catch (_) {}
  if (preferred) return result('ready', preferred.core, preferred.tui, { source: 'hub', runtime: runtimeOf(preferred.core, preferred.tui) });
  const cores = [], tuis = [], seen = new Set();
  let incomplete = null;
  for (const { root, source } of candidateRoots(env)) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) continue;
    const key = path.resolve(root).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const core = coreAt(root), tui = tuiAt(root);
    if (core) { core.source = source; cores.push(core); }
    if (tui) { tui.source = source; tuis.push(tui); }
    if (!core || !tui) continue;
    // 一键补齐的目标仍是首个同时有核心和界面包的用户目录，即使缺插件。
    userOwn ||= core;
    const check = peerCheck(tui, core);
    if (check.ok) return result('ready', core, tui, { source, runtime: runtimeOf(core, tui) });
    incomplete ||= { core, tui, check };
  }
  userOwn ||= cores[0] || tuis[0] || null;
  // 2. Hub 一键安装的（签名整合包）排在用户「半成品」前面：点「一键补齐」后马上能用，不被缺插件的那份挡住。
  const managed = managedPair(env);
  if (managed) return result('ready', managed.core, managed.tui, { source: 'hub', runtime: runtimeOf(managed.core, managed.tui) });
  // 3. 核心在 A、界面包在 B：界面包那边同代插件齐、和 A 的核心配套，就由 Hub 接起来（见 pairedModules）。
  for (const core of cores) for (const tui of tuis) {
    if (sameDir(core.root, tui.root) || !peerCheck(tui, core).ok) continue;
    return result('split', core, tui, { source: core.source,
      runtime: { root: tui.root, modules: tui.modules, entryPath: core.entryPath, tuiPackage: tui.name, split: { coreRoot: core.root, tuiRoot: tui.root } } });
  }
  // 4. 同一目录但缺插件或不配套：照旧交给它启动（以前就是这样，有的缺了也能跑），体检和报错卡讲清缺什么、给一键补齐。
  if (incomplete) {
    const { core, tui, check } = incomplete;
    return result(check.coreFits && !check.wrong.length ? 'incomplete' : 'mismatch', core, tui,
      { source: core.source, missing: check.missing, wrong: check.wrong, runtime: runtimeOf(core, tui) });
  }
  if (cores.length && tuis.length) {
    const chk = peerCheck(tuis[0], cores[0]);
    return result(chk.coreFits && !chk.wrong.length ? 'incomplete' : 'mismatch', cores[0], tuis[0], { missing: chk.missing, wrong: chk.wrong });
  }
  if (cores.length) return result('core-no-tui', cores[0], null);
  if (tuis.length) return result('tui-no-core', null, tuis[0]);
  return result('none', null, null);
}

// card：卡片会话（DSH 原生 ACP）。没有配套的核心 + 界面包时，直接用用户自己装的那份内源 DSH；终端方式仍要界面包。
function resolveDshCliRuntime(entry = {}, env = process.env, { card = false, autoNewer = true } = {}) {
  const d = diagnoseDshRuntime(entry, env, { forLaunch: true });
  const own = inner => ({ root: null, modules: null, tuiPackage: null, entryPath: inner.entryPath, inner });
  // 终端仍需整套。卡片先尊重明确选择，再比较已试跑成功的版本。
  if (card && d.runtime) {
    let chosen = '';
    try { chosen = require('./harness-locator').dshCardChosen({ env }); } catch { /* 按整套走 */ }
    const inner = (chosen === 'manual' || (chosen && ['incomplete', 'mismatch'].includes(d.state))) && innerRuntime(env);
    if (inner) return own(inner);
    if (autoNewer && d.state === 'ready' && d.core?.version && !entry.cliRoot && !env.AI_HUB_DSH_CLI_ROOT &&
        !env.AI_HUB_DSH_PATH && !require('./cli-tools/registry').preferredManaged('dsh',env)) {
      const newer = require('./harness-locator').dshCardRuntime({env,newerThan:d.core.version});
      if (newer) return { ...own(newer), fallback:d.runtime, fallbackVersion:d.core.version };
    }
  }
  if (d.runtime) return d.runtime;
  if (card && d.inner) return own(d.inner);
  let gone = '';
  try { gone = card && d.state !== 'configured-incomplete' ? require('./harness-locator').dshCardGone({ env }) : ''; } catch { /* 按原来的说法报 */ }
  if (gone) throw Object.assign(new Error(`请先安装 DSH CLI 终端运行环境：上次用的那份 DSH 不在了（${gone}），可能已卸载或搬走。Hub 正在重新查找，搬到新位置的稍等几秒再新建会话就行。${DSH_REPAIR_HINT}`), { dshState: 'gone' });
  const text = d.state === 'configured-incomplete' ? `${d.message}。${DSH_REPAIR_HINT}`
    : `请先安装 DSH CLI 终端运行环境：${describeRuntimeIssue(d)}。${DSH_REPAIR_HINT}`;
  throw Object.assign(new Error(text), { dshState: d.state });
}

// 核心在 A、界面包在 B 时，DSH 的 profile 只能链接一个 node_modules：在 Hub 自己的目录里建一个，
// 逐个包链接到 A、B 的真实位置（核心本身固定取 A；其余界面包那边优先，其次 A 顶层、A 里核心自带的依赖），不动用户的两个目录。
// 拼接目录只按「核心、界面包各自的路径和版本」取名（r26a3 复审：按整份链接清单取名时，A 或 B 里多装一个无关包就换新目录，
// 原会话 profile 还指着旧目录）。两边其余的包有增删（含 B 删包、A 补位）时，在同名目录上整体原子重建：
// 新目录先在临时名下建好、逐条核对链接，再一次改名就位。会话 profile 链接的是这个固定路径，重建后自动跟上。
// 不按时间自动清旧目录：目录很小（只有链接），而 mtime 证明不了没有会话在用（r26a3 复审：清掉后旧会话报 MODULE_NOT_FOUND）。
function pairedPlan(coreRoot, tuiRoot) {
  const plan = new Map();
  const add = (name, target) => { if (!plan.has(name) && fs.existsSync(target)) plan.set(name, target); };
  add('@deepseek-ai/dsh', path.join(coreRoot, 'node_modules', '@deepseek-ai', 'dsh'));
  for (const src of [path.join(tuiRoot, 'node_modules'), path.join(coreRoot, 'node_modules'), path.join(coreRoot, 'node_modules', '@deepseek-ai', 'dsh', 'node_modules')]) {
    let names = [];
    try { names = fs.readdirSync(src).sort(); } catch (_) { continue; }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      if (!name.startsWith('@')) { add(name, path.join(src, name)); continue; }
      let subs = [];
      try { subs = fs.readdirSync(path.join(src, name)).sort(); } catch (_) {}
      for (const sub of subs) add(`${name}/${sub}`, path.join(src, name, sub));
    }
  }
  return plan;
}
const lexists = p => { try { fs.lstatSync(p); return true; } catch (_) { return false; } };
// 只摘链接本身，绝不递归进链接指向的用户目录。
function removeLinkTree(dir) {
  let st;
  try { st = fs.lstatSync(dir); } catch (_) { return; }
  if (st.isSymbolicLink()) { try { fs.unlinkSync(dir); } catch (_) { try { fs.rmdirSync(dir); } catch (_) {} } return; }
  if (!st.isDirectory()) { try { fs.unlinkSync(dir); } catch (_) {} return; }
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) {}
  for (const name of names) removeLinkTree(path.join(dir, name));
  try { fs.rmdirSync(dir); } catch (_) {}
}
const linkKey = p => path.resolve(String(p).replace(/^\\\\\?\\/, '')).toLowerCase();
function pairedValid(modules, plan) {
  for (const [name, target] of plan) {
    const at = path.join(modules, ...name.split('/'));
    try {
      if (!fs.lstatSync(at).isSymbolicLink() || linkKey(fs.readlinkSync(at)) !== linkKey(target) || !fs.existsSync(at)) return false;
    } catch (_) { return false; }
  }
  return true;
}
function pairedModules(runtime, env = process.env) {
  if (!runtime || !runtime.split) return runtime;
  const { coreRoot, tuiRoot } = runtime.split;
  const crypto = require('node:crypto');
  const hash = (text, n) => crypto.createHash('sha256').update(text).digest('hex').slice(0, n);
  const version = file => { try { return String(JSON.parse(fs.readFileSync(file, 'utf8')).version || ''); } catch (_) { return ''; } };
  const tuiPackage = runtime.tuiPackage || '@deepseek-harness-tui/dsh-tui';
  const pairKey = hash(JSON.stringify([linkKey(coreRoot), version(path.join(coreRoot, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')),
    linkKey(tuiRoot), tuiPackage, version(path.join(tuiRoot, 'node_modules', ...tuiPackage.split('/'), 'package.json'))]), 12);
  const plan = pairedPlan(coreRoot, tuiRoot);
  // 只放目录链接、几乎不占空间：固定留在数据目录，不跟工作文件根目录走（移动盘 exFAT、网络盘建不了 junction，审查 P2）。
  const parent = path.join(require('./cli-tools/registry').defaultToolsRoot(env), 'dsh');
  const base = path.join(parent, `paired-${pairKey}`);
  const modules = path.join(base, 'node_modules');
  if (!pairedValid(modules, plan)) {
    const tmp = `${base}.tmp-${crypto.randomUUID().slice(0, 8)}`;
    try {
      for (const [name, target] of plan) {
        const at = path.join(tmp, 'node_modules', ...name.split('/'));
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
      }
      if (!pairedValid(path.join(tmp, 'node_modules'), plan)) throw new Error(`DSH 分装拼接目录没有建好（${tmp}）`);
      let aside = null;
      if (lexists(base)) { aside = `${base}.old-${crypto.randomUUID().slice(0, 8)}`; fs.renameSync(base, aside); }
      try { fs.renameSync(tmp, base); }
      catch (error) {
        // 另一个会话同时建好了同一份：直接用它的。
        if (!pairedValid(modules, plan)) { if (aside && !lexists(base)) { try { fs.renameSync(aside, base); aside = null; } catch (_) {} } throw error; }
      }
      if (aside) removeLinkTree(aside);
    } finally { removeLinkTree(tmp); }
  }
  return { ...runtime, root: base, modules, entryPath: path.join(coreRoot, 'node_modules', RUNTIME_FILES[0]) };
}

// 先定运行环境再取宿主。历史目录仍共用，不能用另一版本已启动的进程。
function cardSelection(config,env) {
  const runtime=resolveDshCliRuntime(config.acp?.providers?.['deepseek-acp'],env,{card:true});
  const key=JSON.stringify([runtime.entryPath,runtime.inner?.command,runtime.inner?.version || runtime.version,
    runtime.fallback?.entryPath, runtime.fallbackVersion]);
  return {runtime,key};
}
function buildDshCliOptions(kind, opts, config, dataDir, env, selection) {
  const runtime = pairedModules(selection?.runtime || resolveDshCliRuntime(config.acp?.providers?.['deepseek-acp'], env, { card: opts.dshCardAcp === true, autoNewer: !opts.dshOneShot }), env);
  const acp = config.acp || {};
  const build = runtime => require('./acp-profiles').buildAcpOptions(kind, { ...opts, dshCliRuntime: runtime }, {
    ...config, acp: { ...acp, providers: { ...acp.providers,
      'deepseek-acp': { ...acp.providers?.['deepseek-acp'], entryPath: runtime.entryPath } } },
  }, dataDir, env);
  if (!runtime.fallback) {
    const built = build(runtime);
    if (selection && (runtime.inner?.version || runtime.version))
      built.launch.dshVersionLabel = {version:runtime.inner?.version || runtime.version, complete:!runtime.inner};
    return built;
  }
  const fallback = () => {
    const complete = build(runtime.fallback);
    complete.launch.dshVersionLabel = { version:runtime.fallbackVersion, fallback:true };
    return complete;
  };
  let built;
  try { built = build(runtime); } catch { return fallback(); }
  built.launch.dshVersionLabel = { version:runtime.inner.version, fallback:false };
  built.launch.dshFallback = () => {
    const complete = fallback();
    return { ...complete.launch, cwd:complete.home };
  };
  return built;
}
module.exports = { cardSelection, innerRuntime, resolveDshCliRuntime, diagnoseDshRuntime, describeRuntimeIssue, findDshDesktop, pairedModules, buildDshCliOptions, userInstalledRoots, tuiPackageAt, DSH_REPAIR_HINT,
  TUI_PACKAGES, RUNTIME_FILES, coreAt, tuiAt, tuiNear, peerCheck };
