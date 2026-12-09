'use strict';
// CodeAgent 命令行（codeagentcli.exe）在安装目录里的位置，各处共用这一个函数（Issue #850，2026-12-09）。
// 1.2615 及以前：<安装目录>\bin\codeagentcli.exe。
// 1.2616.01 起按版本分目录：<安装目录>\versions\<版本>\bin\codeagentcli.exe，顶层 bin 只剩 codeagent-launcher.exe 和 codeagent-updater.exe。
// 查找顺序：顶层 bin → versions 下版本号最高、且确有 codeagentcli.exe 的那份 → 只剩启动器时报「新版安装布局里找不到命令行」。
// 只看文件是否存在，不运行任何程序（启动器会自己检查更新，不能拿来探路）。
const fs = require('node:fs');
const path = require('node:path');

const CLI_EXE = 'codeagentcli.exe';
const LAUNCHER_EXE = 'codeagent-launcher.exe';
const VERSIONED_MISSING_TEXT = '找不到 CodeAgent 命令行（新版安装布局）';

// 符号链接不认（和 native-signer 的 plainFile 同一口径）；测试替身没有 lstatSync 时用 statSync。
const isFile = (file, fsImpl) => {
  try { const s = (fsImpl.lstatSync || fsImpl.statSync).call(fsImpl, file); return s.isFile() && !(s.isSymbolicLink && s.isSymbolicLink()); } catch { return false; }
};
// 版本目录名：数字开头，只含字母数字和 . _ + -（与反代的版本号格式一致）。
const VERSION_DIR = /^\d[0-9A-Za-z._+-]{0,60}$/;
const versionParts = name => String(name).split(/[.\-_]/).map(p => (/^\d+$/.test(p) ? Number(p) : -1));
function compareVersionsDesc(a, b) {
  const x = versionParts(a), y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (y[i] ?? -1) - (x[i] ?? -1);
    if (d) return d;
  }
  return 0;
}

/**
 * dir：CodeAgent 安装目录（含 bin 的那层）。
 * -> { file, home, layout, version }
 *   layout 'flat'：旧布局，file = dir\bin\codeagentcli.exe；
 *   layout 'versioned'：新布局，file = dir\versions\<version>\bin\codeagentcli.exe，home 是该版本目录；
 *   layout 'launcher-only'：顶层只有启动器、versions 下没有可用命令行，file 为 ''；
 *   layout 'none'：什么都没有，file 为 ''。
 */
function resolveCodeAgentCli(dir, { fsImpl = fs } = {}) {
  const root = String(dir || '').trim();
  if (!root) return { file: '', home: '', layout: 'none', version: '' };
  const flat = path.join(root, 'bin', CLI_EXE);
  if (isFile(flat, fsImpl)) return { file: flat, home: root, layout: 'flat', version: '' };
  let names = [];
  try { names = fsImpl.readdirSync(path.join(root, 'versions'), { withFileTypes: true }).filter(e => e.isDirectory() && !(e.isSymbolicLink && e.isSymbolicLink())).map(e => e.name); } catch { names = []; }
  for (const name of names.filter(n => VERSION_DIR.test(n)).sort(compareVersionsDesc)) {
    const home = path.join(root, 'versions', name);
    const file = path.join(home, 'bin', CLI_EXE);
    if (isFile(file, fsImpl)) return { file, home, layout: 'versioned', version: name };
  }
  if (isFile(path.join(root, 'bin', LAUNCHER_EXE), fsImpl) || names.length) return { file: '', home: '', layout: 'launcher-only', version: '' };
  return { file: '', home: '', layout: 'none', version: '' };
}

// 命令行的完整路径；找不到时退回旧布局的路径（调用方照旧按「文件不存在」处理）。
const codeagentCliFile = (dir, options) => resolveCodeAgentCli(dir, options).file || path.join(String(dir || ''), 'bin', CLI_EXE);
// 命令行所在的 bin 目录（签名运行库和它放在一起）。
const codeagentCliBin = (dir, options) => path.dirname(codeagentCliFile(dir, options));
const hasCodeAgentCli = (dir, options) => !!resolveCodeAgentCli(dir, options).file;
// 是新版安装布局、但里面找不到命令行。
const versionedCliMissing = (dir, options) => resolveCodeAgentCli(dir, options).layout === 'launcher-only';

// 命令行文件或它所在的目录 → 安装目录：去掉 codeagentcli.exe、bin，新布局再去掉 versions\<版本>。
// 注册表登记的、Hub 传来的、签名运行库解压的 temp\codeagent 都以这一层为准。
function installRootOf(fileOrDir) {
  let clean = String(fileOrDir || '').trim().replace(/^"|"$/g, '').replace(/[\\/]+$/, '');
  if (path.basename(clean).toLowerCase() === CLI_EXE) clean = path.dirname(clean);
  if (path.basename(clean).toLowerCase() === 'bin') clean = path.dirname(clean);
  return path.basename(path.dirname(clean)).toLowerCase() === 'versions' ? path.dirname(path.dirname(clean)) : clean;
}

module.exports = { CLI_EXE, LAUNCHER_EXE, VERSIONED_MISSING_TEXT, installRootOf, resolveCodeAgentCli, codeagentCliFile, codeagentCliBin, hasCodeAgentCli, versionedCliMissing, compareVersionsDesc };
