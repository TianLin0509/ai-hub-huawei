'use strict';
// 三个外部工具各自「去哪找、怎样算能用、选好的写到哪」（2026-11-07，5.5.24）。
// 只查常见安装位置和环境变量 / 注册表里的 PATH，不做全盘深搜；welink-cli 的全盘找仍是它原来那套（用户点「再找一次」时才跑）。
const fs = require('node:fs');
const path = require('node:path');
const { npmPrefixes, pathDirs, registryPathDirs } = require('./npm-global-dirs');
const { probeVersion } = require('./candidates');
const { isIdeShell } = require('./ide-shell');

const exists = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };

// ---- welink-cli ----
// npm 全局目录里真正的 exe 在 node_modules\@welink\welink-cli 下，welink-cli.cmd 只是包装；两处都看。
function welinkUnder(dir) {
  if (!dir) return [];
  return [path.join(dir, 'node_modules', '@welink', 'welink-cli', 'welink-cli.exe'), path.join(dir, 'welink-cli.exe')].filter(exists);
}
function welinkAdapter(service, { env = process.env, findDeep = null, registryDirs = registryPathDirs } = {}) {
  const welink = require('../company-assistant/welink');
  return {
    label: 'welink-cli',
    async list({ deep = false } = {}) {
      const out = [];
      const add = (files, via) => { for (const f of [].concat(files || [])) if (f && welink.isCliFile(f)) out.push({ path: f, via }); };
      add(env.CLAUDE_HUB_WELINK_CLI, 'env');
      add(this.getConfigured(), 'manual');
      for (const dir of npmPrefixes(env)) add(welinkUnder(dir), 'npm');
      for (const dir of pathDirs(env)) add(welinkUnder(dir), 'path');
      for (const dir of await registryDirs({ env })) add(welinkUnder(dir), 'path');
      if (deep) {
        const found = await (findDeep || service.deps?.findCliDeep || welink.findCliDeep)({ env, onStage: stage => service.onCliStage?.(stage) });
        for (const hit of found?.paths || (found?.path ? [found] : [])) add(hit.path, hit.via || 'disk');
      }
      return out;
    },
    // 不是 welink-cli 的程序（如 WeLink 桌面客户端）不运行：启动它会把客户端主窗口弹出来。
    probe: file => welink.isCliFile(file) ? probeVersion(file, { timeoutMs: 8000, env: require('../company-assistant/welink-home').guardEnv(env) }) : Promise.resolve({ ok: false, reason: '这不是 welink-cli（请选 welink-cli.exe）' }),
    getConfigured: () => service.settings().cliPath || '',
    configuredByUser: () => service.settings().cliPathManual === true,
    setConfigured: (file, { manual = false } = {}) => service.setSettings({ cliPath: file || '', cliPathManual: manual }),
  };
}

// ---- PPT Doctor ----
// 版本：安装目录的联动能力标记（hub-api.json）里有 version 就用它；没有就读 exe 的文件版本信息（PowerShell，隐藏窗口、5 秒超时）。
function exeFileVersion(file, { execFileImpl } = {}) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const run = execFileImpl || require('node:child_process').execFile;
  const data = Buffer.from(JSON.stringify(file), 'utf8').toString('base64');
  const script = `$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}'))|ConvertFrom-Json; $v=(Get-Item -LiteralPath $p).VersionInfo; if ($v.ProductVersion) { $v.ProductVersion } else { $v.FileVersion }`;
  return new Promise(resolve => {
    try {
      run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { windowsHide: true, timeout: 5000, encoding: 'utf8' }, (error, stdout) => {
          const m = /(\d+(?:\.\d+)+)/.exec(String(stdout || ''));
          resolve(m ? m[1] : null);
        });
    } catch { resolve(null); }
  });
}
function pptDoctorAdapter(service, { env = process.env } = {}) {
  const discovery = require('../company-assistant/ppt-doctor-discovery');
  const deps = service.deps || {};
  const names = dir => ['PPT-Doctor.exe', 'PPT Doctor.exe'].map(n => path.join(dir, n));
  return {
    label: 'PPT Doctor',
    async list() {
      const out = [];
      const add = (files, via) => { for (const f of [].concat(files || [])) if (f) out.push({ path: f, via }); };
      add(this.getConfigured(), 'manual');
      add(env.PPT_DOCTOR_EXE, 'env');
      add(await discovery.candidates(env, deps), 'install');
      for (const base of [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)) add(names(path.join(base, 'PPT-Doctor')), 'install');
      return out;
    },
    async probe(file) {
      // 测试用：直接信任指定的程序（与 PptDoctor 的 pptDoctorTrustedExecutable 一致）。
      const marker = deps.pptDoctorTrustedExecutable ? (deps.pptDoctorCapability || {}) : await discovery.capability(file);
      if (!marker) return { ok: false, reason: '缺少兼容的联动能力标记' };
      // 标记和主程序对得上时直接用标记里的版本；对不上（R31：装了一半）时以主程序自身版本为准，且必须 ≥2.0.7（首个带 --hub）。
      const version = (!marker.exeHashMismatch && (marker.doctorVersion || marker.version || marker.appVersion))
        || (deps.pptDoctorTrustedExecutable ? null : await exeFileVersion(file));
      if (marker.exeHashMismatch && (!version || require('./candidates').compareVersions(version, '2.0.7') < 0))
        return { ok: false, reason: '主程序版本过旧或和联动能力标记对不上' };
      return { ok: true, version: version ? String(version) : null };
    },
    getConfigured: () => (service.settings().ppt || {}).doctorExe || '',
    // Hub 一键装的那份不算用户指定：有更新的安装就自动换过去（R31）。
    configuredByUser: () => !discovery.isHubInstall((service.settings().ppt || {}).doctorExe),
    setConfigured: file => service.setSettings({ ppt: { doctorExe: file || '' } }),
  };
}

// ---- CodeAgent ----
// 同一个目录里的 codeagent.exe / .cmd / .bat、旧名 cac 是同一份安装，只取一个（顺序与 codeagent-config.commandFile 一致）。
const entryOf = file => (file && path.isAbsolute(file) ? require('../codeagent-entry').entryOrSelf(file) : file);
// 命令名或完整路径：是 Node 运行时 / 辅助程序时按 PATH 找到文件再换成入口，找不到返回 ''（审查 P1）。
const entryOfCommand = (command, env) => (command ? require('../codeagent-entry').entryOrSelf(command, { resolve: name => require('../codeagent-config').commandFile(name, env, { skipIde: false }) }) : command);
const CA_NAMES = ['codeagent', 'cac'], CA_EXTS = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
// fsImpl：定位中心单测注入的文件系统（默认真文件系统）。
function codeagentIn(dir, { fsImpl = fs } = {}) {
  if (!dir) return null;
  const cliPath = require('../company-proxy/codeagent-cli-path.cjs');
  const has = file => { try { return fsImpl.statSync(file).isFile(); } catch { return false; } };
  const ide = file => isIdeShell(file, fsImpl);
  const isBin = path.basename(dir).toLowerCase() === 'bin';
  const root = isBin ? path.dirname(dir) : dir;
  const shellIn = d => { for (const name of CA_NAMES) for (const ext of CA_EXTS) { const f = path.join(d, name + ext); if (has(f) && !ide(f)) return f; } return null; };
  // 2616 起的新结构（current.json / versions）：不管传安装目录还是 bin，都用新的官方入口壳 codeagentcli.bat（调启动器、设 custom\cert.pem）。
  // 升级残留的旧 codeagent.cmd 调的是顶层失效的旧 codeagentcli.exe，不用；没有新壳时直接用 versions 下的命令行（复审 P1-3）。
  if (cliPath.isNewLayout(root, { fsImpl })) {
    const wrapper = cliPath.officialWrapper(root, { fsImpl });
    if (wrapper && /^codeagentcli\./i.test(path.basename(wrapper)) && !ide(wrapper)) return wrapper;
    const hit = cliPath.resolveCodeAgentCli(root, { fsImpl });
    return hit.file && !ide(hit.file) ? hit.file : null;
  }
  // 旧版平铺：目录里的 codeagent / cac 入口壳优先；安装记录指向 bin 时，用上一层的入口壳，让证书和代理初始化照常运行。
  const own = shellIn(dir);
  if (own) return own;
  if (isBin) {
    const wrapper = shellIn(root) || cliPath.officialWrapper(root, { fsImpl });
    if (wrapper && !ide(wrapper)) return wrapper;
  }
  for (const ext of CA_EXTS) {
    const main = path.join(dir, 'codeagentcli' + ext);
    if (isBin || !has(main) || ide(main)) continue;
    return main;
  }
  // 安装目录里的命令行（旧版平铺 bin\codeagentcli.exe）。它是命令行主程序本身，和以前一样直接用；IDE 壳的判断只针对入口文件。
  const hit = cliPath.resolveCodeAgentCli(root, { fsImpl });
  return hit.file && (hit.layout === 'flat' || !ide(hit.file)) ? hit.file : null;
}
// 常见安装目录：%LOCALAPPDATA%\Programs、%ProgramFiles%、%ProgramFiles(x86)% 下名字里带 codeagent 的文件夹（本身和 bin 子目录）。
function installDirs(env = process.env, allowed = () => true) {
  const out = [];
  for (const base of [env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'), env.LOCALAPPDATA, env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)) {
    if (!allowed(base)) continue;
    let entries = [];
    try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) if (e.isDirectory() && /code\s*-?agent/i.test(e.name)) out.push(path.join(base, e.name), path.join(base, e.name, 'bin'));
  }
  return out;
}
function codeagentAdapter(store, { env = process.env, registryDirs = registryPathDirs, registryInstalls = require('./codeagent-install-dirs').registryInstallDirs, providerConfig = () => require('../hub-config').getConfig()?.providers?.codeagent || {} } = {}) {
  const configuredCommand = () => {
    let provider = {};
    try { provider = providerConfig(); } catch { /* 没有 Hub 配置 */ }
    // 两处各自纠正后取第一个有效的（环境变量指向找不到入口的 Node 时回到设置，和 codeagent-config 一致）。
    const command = [env.AI_HUB_CODEAGENT_COMMAND, provider.command].map(c => entryOfCommand(String(c || '').trim(), env)).find(Boolean) || '';
    return command ? require('../codeagent-config').commandFile(command, env) || (path.isAbsolute(command) ? command : '') : '';
  };
  // 记住的选择是 Node 运行时（codeagent-node.exe）、卸载程序这类「不是入口」的文件（旧版本手动选中的）：换成同一份安装的正确入口并写回，找不到就清掉（2026-12-16）。
  const storedChoice = () => {
    const file = store.choice('codeagent');
    const fixed = entryOf(file);
    if (fixed !== file) store.setChoice('codeagent', fixed);
    return fixed;
  };
  return {
    label: 'CodeAgent',
    async list() {
      const out = [];
      // IDE 版的主程序或壳（含旧版本记住的选择）不进候选、不试跑 --version（Issue #119 #54）。
      const add = (file, via) => { file = entryOf(file); if (file && !isIdeShell(file)) out.push({ path: file, via }); };
      add(this.getConfigured(), 'manual');
      add(configuredCommand(), 'manual');
      // 安装说明会触发强制扫描。模拟空用户时和定位中心保持一致，不能把宿主机的安装带进测试。
      const fakeHome = env.CLAUDE_HUB_E2E_FAKE_HOME === '1';
      const allowed = dir => !fakeHome || require('../harness-locator/sources').testInstanceAllows(env, 'install', dir);
      if (!fakeHome) {
        for (const dir of await registryInstalls({ env })) {
          add(codeagentIn(dir) || codeagentIn(path.join(dir, 'bin')), 'registry');
        }
      }
      for (const dir of installDirs(env, allowed)) add(codeagentIn(dir), 'install');
      for (const dir of npmPrefixes(env)) if (allowed(dir)) add(codeagentIn(dir), 'npm');
      if (!fakeHome) {
        for (const dir of await registryDirs({ env })) add(codeagentIn(dir), 'path');
      }
      for (const dir of pathDirs(env)) add(codeagentIn(dir), 'path');
      return out;
    },
    probe(file) {
      // IDE 版主程序或壳：不起 --version（会把编辑器拉起来），直接判不能用。
      if (isIdeShell(file)) return Promise.resolve({ ok: false, version: null, reason: '这是编辑器（IDE 版）的主程序，不是 CodeAgent 命令行' });
      // Node 运行时会把自己的 v24.x 当版本号回过来、卸载程序会弹界面：都不试跑。
      const wrong = require('../codeagent-entry').correctEntry(file);
      if (wrong) return Promise.resolve({ ok: false, version: null, reason: wrong.text });
      const probeEnv = { ...env };
      try {
        const config = require('../codeagent-config');
        require('../codeagent-launch-env').applyAccountEnv(probeEnv, config.resolveCodeAgentConfig(probeEnv));
      } catch { /* 读不到账号环境也照样读版本 */ }
      return probeVersion(file, { timeoutMs: 10000, env: probeEnv, parse: require('../codeagent-version-probe').parseCodeAgentVersion });
    },
    getConfigured: () => storedChoice() || configuredCommand(),
    // 手动选的文件不是入口时换成正确入口（ToolDiscovery.use / register 用）：null 表示不用换。
    correct: file => require('../codeagent-entry').correctEntry(file),
    setConfigured: file => store.setChoice('codeagent', file),
    // 选定的路径交给 codeagent-config：之后建会话、查版本、开登录窗口都用它。
    onPick: file => {
      try {
        const config = require('../codeagent-config');
        if ((config.getDiscoveredCommand() || '') === (file || '')) return;
        config.setDiscoveredCommand(file || '');
        require('../codeagent-version-probe').forgetCodeAgentVersion();
      } catch { /* 配置模块不可用时保持原样 */ }
    },
  };
}

module.exports = { welinkAdapter, pptDoctorAdapter, codeagentAdapter, codeagentIn, installDirs, welinkUnder, exeFileVersion };
