'use strict';
// 用户自己装的 DSH（内源版客户端、压缩包、源码）的识别（2026-12-24）。
//
// 卡片会话只要 DSH 核心自带的标准 ACP（dsh --profile acp），不要终端界面包。两种装法都带它：
//   客户端  安装目录可自选。核心封在 app.asar 里，用客户端自己的程序当 Node 跑（resources\runtime\cli\bin\dsh.cmd 就是这么写的）。
//   工作区  压缩包或源码，解压 / 克隆到任意目录后 pnpm install；入口是 apps\cli\lib\bin.js，用本机 Node 24.9 以上跑。
//
// 线索（不扫盘）：
//   客户端  卸载注册表的 InstallLocation、开始菜单和桌面快捷方式，正在运行的客户端只作补充；
//   工作区  pnpm 在自己的仓库里登记每个装过的项目：<store>\v11\projects\<哈希> 是指回项目目录的链接。
// 找到后记进 state.json，下次直接用。全程只读，不碰 ~/.dsh、安装目录和 pnpm 仓库。
const path = require('node:path');
const { envGet } = require('./specs');

const CLI_BIN = path.join('resources', 'runtime', 'cli', 'bin');
const CHECKOUT_ENTRY = path.join('apps', 'cli', 'lib', 'bin.js');
const ACP_APP = '@deepseek-ai/dsh-acp-app';
// 工作区包声明的 engines（^24.22.3）偏严，安装说明写 24.9 以上，实测 24.14、22.20 都能建会话、收回复。
// 所以 24.9 只用来排先后：有够新的就用（含 CodeAgent 自带的）；没有就拿手头最新的一份试跑，跑得通就用（locator.js pickFor）。
const CHECKOUT_NODE = '>=24.9.0';
const MAX_CHECKOUTS = 3;
const NAME_RE = /dsh|deepseek/i;

const winKey = p => path.resolve(p).toLowerCase();
const uniq = list => { const seen = new Set(); return list.filter(p => { const k = winKey(p); if (seen.has(k)) return false; seen.add(k); return true; }); };
function isFile(fsImpl, file) { try { return fsImpl.statSync(file).isFile(); } catch { return false; } }

// 0.3.0 > 0.3.0-rc.5 > 0.3.0-rc.4。a 较新返回正数。
function compareDshVersions(a, b) {
  const parse = v => { const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(v || '')); return m ? { n: m.slice(1, 4).map(Number), pre: m[4] ? m[4].split('.') : [] } : null; };
  const x = parse(a), y = parse(b);
  if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0);
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] - y.n[i];
  if (!x.pre.length || !y.pre.length) return (y.pre.length ? 1 : 0) - (x.pre.length ? 1 : 0);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    if (p === q) continue;
    if (/^\d+$/.test(p) && /^\d+$/.test(q)) return Number(p) - Number(q);
    return p < q ? -1 : 1;
  }
  return 0;
}

// 客户端的命令壳：set ELECTRON_RUN_AS_NODE=1 后用客户端程序跑 app.asar 里的入口。拆成「程序 + 参数」直接起，不经 cmd
// （少一层进程，路径带中文、空格、& 也不出错）。认不出这种写法、或程序不在时返回 null，照旧原样运行命令壳。
function electronApp(fsImpl, file, text) {
  if (!/\bELECTRON_RUN_AS_NODE=1/i.test(text)) return null;
  const line = String(text).split(/\r?\n/).find(l => /^\s*(?:call\s+)?"[^"]+\.exe"\s.*\.js"/i.test(l));
  const m = line && /^\s*(?:call\s+)?"([^"]+\.exe)"\s+((?:--[\w-]+\s+)*)"([^"]+\.js)"/i.exec(line);
  if (!m) return null;
  const base = path.dirname(file) + path.sep;
  const at = raw => { const p = raw.replace(/%~dp0/gi, () => base); return /[%]/.test(p) || !path.isAbsolute(p) ? '' : path.normalize(p); };
  const exe = at(m[1]), script = at(m[3]);
  if (!exe || !script || !isFile(fsImpl, exe)) return null;
  // 装到一半或卸载残留：核心所在的 app.asar 不在就不算。只列它所在的目录，绝不打开它：Hub 跑在 Electron 里，
  // 一读就会一直占着这个文件，用户升级、卸载自己的 DSH 会失败。
  const asar = /^(.*?)[\\/]app\.asar[\\/]/i.exec(script);
  if (asar) { try { if (!fsImpl.readdirSync(asar[1]).some(n => /^app\.asar$/i.test(n))) return null; } catch { return null; } }
  else if (!isFile(fsImpl, script)) return null;
  return { exe, script, nodeArgs: m[2].trim() ? m[2].trim().split(/\s+/) : [] };
}

// 这份 DSH 核心自带 ACP 应用（能直接给卡片会话用）。
function hasAcp(form) {
  if (!form) return false;
  if (form.electronApp) return true;
  return form.kind === 'node' && !!form.pkg && form.pkg.name === '@deepseek-ai/dsh' && !!(form.pkg.dependencies && form.pkg.dependencies[ACP_APP]);
}

// 工作区根目录（<根>\apps\cli\lib\bin.js → <根>）；不是工作区返回 ''。
function checkoutRoot(script) {
  const m = /^(.*)[\\/]apps[\\/]cli[\\/]lib[\\/]bin\.js$/i.exec(String(script || ''));
  return m ? m[1] : '';
}

// 源码只装了依赖、或构建到一半：入口在，--version 和 --dump-config 也都通过，真开会话 DSH 才报「还没构建」并退出。
// 用 DSH 启动时同一条规则先查（apps/cli/src/source-preflight.ts）：plugins/* 里声明了 main 的，文件都要在。返回缺的个数。
function missingPluginBuilds(fsImpl, root) {
  if (!root || !isFile(fsImpl, path.join(root, 'pnpm-workspace.yaml'))) return 0;
  let names = [], missing = 0;
  try { names = fsImpl.readdirSync(path.join(root, 'plugins')); } catch { return 0; }
  for (const name of names) {
    try {
      const { main } = JSON.parse(fsImpl.readFileSync(path.join(root, 'plugins', name, 'package.json'), 'utf8'));
      if (typeof main === 'string' && main && !fsImpl.existsSync(path.join(root, 'plugins', name, main))) missing++;
    } catch { /* 不是插件目录 */ }
  }
  return missing;
}

// 界面上怎么叫这一份。
function innerName(form, version) {
  const v = version ? ' v' + version : '';
  if (form && form.electronApp) return `你装的 DSH 客户端${v}`;
  return `你装的 DSH${v}${form && checkoutRoot(form.script) ? '（压缩包或源码版）' : ''}`;
}

// ---------- 找安装位置 ----------

// 注册表、快捷方式、运行中的客户端和本机固定盘，一次读完（隐藏的 PowerShell）。
async function readInstallRecords({ env = process.env, platform = process.platform, execFileImpl = require('node:child_process').execFile } = {}) {
  const none = { dirs: [], drives: [], ok: false };
  if (platform !== 'win32') return none;
  const script = "$ErrorActionPreference='SilentlyContinue';$d=@();"
    + "foreach($r in @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')){"
    + "Get-ItemProperty -Path $r|Where-Object {$_.DisplayName -match 'dsh|deepseek'}|ForEach-Object {$d+=[string]$_.InstallLocation;$d+=(([string]$_.DisplayIcon) -replace ',\\s*-?\\d+$','')}};"
    + "$w=New-Object -ComObject WScript.Shell;foreach($p in @([Environment]::GetFolderPath('Programs'),[Environment]::GetFolderPath('CommonPrograms'),[Environment]::GetFolderPath('Desktop'))){"
    + "if($p){Get-ChildItem -LiteralPath $p -Filter *.lnk -Recurse -Depth 1|Where-Object {$_.Name -match 'dsh|deepseek'}|ForEach-Object {$d+=[string]$w.CreateShortcut($_.FullName).TargetPath}}};"
    + "Get-Process|Where-Object {$_.ProcessName -match '^dsh|deepseek'}|ForEach-Object {$d+=[string]$_.Path};"
    + "$v=@([IO.DriveInfo]::GetDrives()|Where-Object {$_.DriveType -eq 'Fixed'}|ForEach-Object {$_.Name});"
    + "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject @{d=@($d|Where-Object {$_}|Select-Object -Unique);v=$v} -Compress)))";
  return new Promise(resolve => {
    try {
      execFileImpl(require('../windows-powershell').windowsPowerShellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout: 8000, encoding: 'utf8', env, maxBuffer: 256 * 1024 }, (error, stdout) => {
          if (error) return resolve(none);
          try {
            const raw = JSON.parse(Buffer.from(String(stdout || '').trim(), 'base64').toString('utf8'));
            const dirs = [].concat(raw.d || []).map(v => String(v).trim().replace(/^"|"$/g, '')).filter(p => path.isAbsolute(p)).map(p => (/\.exe$/i.test(p) ? path.dirname(p) : p));
            resolve({ dirs: uniq(dirs), drives: [].concat(raw.v || []).map(String).filter(v => /^[a-z]:\\$/i.test(v)), ok: true });
          } catch { resolve(none); }
        });
    } catch { resolve(none); }
  });
}

// pnpm 仓库可能在的位置：配置里写明的、默认的，以及各固定盘根目录（项目和用户目录不在同一个盘时 pnpm 把仓库放在项目那个盘）。
async function pnpmStores(env, fsp, drives) {
  const local = envGet(env, 'LOCALAPPDATA'), home = envGet(env, 'USERPROFILE'), out = [envGet(env, 'npm_config_store_dir'), envGet(env, 'pnpm_config_store_dir')];
  for (const file of [home && path.join(home, '.npmrc'), local && path.join(local, 'pnpm', 'config', 'rc'), local && path.join(local, 'pnpm', 'config', 'config.yaml')]) {
    if (!file) continue;
    try { const m = /^\s*(?:store-dir|storeDir)\s*[=:]\s*(.+?)\s*$/m.exec(await fsp.readFile(file, 'utf8')); if (m) out.push(m[1].replace(/^["']|["']$/g, '')); } catch { /* 没有这个文件 */ }
  }
  const pnpmHome = envGet(env, 'PNPM_HOME');
  if (pnpmHome) out.push(path.join(pnpmHome, 'store'));
  if (local) out.push(path.join(local, 'pnpm', 'store'));
  for (const d of drives) out.push(path.join(d, '.pnpm-store'));
  return uniq(out.filter(p => p && path.isAbsolute(p)));
}

async function readCheckout(dir, fsp) {
  try {
    const pkg = JSON.parse((await fsp.readFile(path.join(dir, 'apps', 'cli', 'package.json'), 'utf8')).replace(/^\uFEFF/, ''));
    if (pkg.name !== '@deepseek-ai/dsh' || !(pkg.dependencies && pkg.dependencies[ACP_APP])) return null;
    if (!(await fsp.stat(path.join(dir, CHECKOUT_ENTRY))).isFile()) return null; // 源码还没构建
    return { dir, version: String(pkg.version || '') };
  } catch { return null; }
}

async function findCheckouts({ env, fsp, drives = [] }) {
  const targets = [];
  for (const store of await pnpmStores(env, fsp, drives)) {
    let versions = [];
    try { versions = (await fsp.readdir(store)).filter(n => /^v\d+$/.test(n)); } catch { continue; }
    for (const v of versions) {
      const base = path.join(store, v, 'projects');
      let names = [];
      try { names = await fsp.readdir(base); } catch { continue; }
      for (const name of names) { try { targets.push(path.resolve(base, (await fsp.readlink(path.join(base, name))).replace(/^\\\\\?\\/, ''))); } catch { /* 不是链接 */ } }
    }
  }
  const found = (await Promise.all(uniq(targets).map(dir => readCheckout(dir, fsp)))).filter(Boolean);
  return found.sort((a, b) => compareDshVersions(b.version, a.version)).slice(0, MAX_CHECKOUTS);
}

const hasDesktopCli = async (dir, fsp) => { try { return (await fsp.stat(path.join(dir, CLI_BIN, 'dsh.cmd'))).isFile(); } catch { return false; } };

// 开始菜单里像 DSH 的快捷方式（名字和修改时间）：只看目录，不起进程。没有返回 ''。
async function shortcutMark(env, fsp) {
  const marks = [];
  const bases = [envGet(env, 'APPDATA'), envGet(env, 'ProgramData')].filter(Boolean).map(d => path.join(d, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  for (const base of bases) {
    let names = [];
    try { names = (await fsp.readdir(base)).filter(n => NAME_RE.test(n)); } catch { continue; }
    for (const n of names) { try { marks.push(`${n}|${(await fsp.stat(path.join(base, n))).mtimeMs}`); } catch { /* 刚删掉 */ } }
  }
  return marks.sort().join(';');
}

// 一轮查找。prev 是上次记下的 { desktops, checkouts, drives, scanned, shortcuts }。
// 起 PowerShell 读注册表只在四种情况：从没读过、用户主动检测（full）、记下的位置都不在了、开始菜单里像 DSH 的快捷方式有变化。
// 有别的 DeepSeek 快捷方式（网页、旧版）但没装这个客户端的，读过一次就不再读。平时启动只读几个小目录。
async function findInstalls({ env, fsp, prev = {}, full = false, readRecords }) {
  const desktops = [];
  for (const dir of prev.desktops || []) if (await hasDesktopCli(dir, fsp)) desktops.push(dir);
  let drives = prev.drives || [], scanned = !!prev.scanned, shortcuts = prev.shortcuts || '';
  const mark = await shortcutMark(env, fsp), lost = !desktops.length && !!(prev.desktops || []).length;
  if (full || !scanned || (!desktops.length && mark && (lost || mark !== shortcuts))) {
    const records = await readRecords();
    if (records.ok) { drives = records.drives; scanned = true; shortcuts = mark; }
    for (const dir of records.dirs) if (await hasDesktopCli(dir, fsp)) desktops.push(dir);
  }
  const checkouts = await findCheckouts({ env, fsp, drives });
  return { desktops: uniq(desktops), checkouts: checkouts.map(c => c.dir), drives, scanned, shortcuts };
}

module.exports = { CLI_BIN, CHECKOUT_ENTRY, CHECKOUT_NODE, compareDshVersions, electronApp, hasAcp, checkoutRoot, missingPluginBuilds, innerName, readInstallRecords, findCheckouts, findInstalls };
