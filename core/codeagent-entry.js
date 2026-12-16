'use strict';
// CodeAgent 入口识别（2026-12-16）：认出「安装目录里不是 CodeAgent 入口」的程序，并换成同一份安装里正确的入口。
//
// 官方安装目录顶层除了入口壳（codeagentcli.bat、codeagent.bat …）和 bin\codeagentcli.exe，还有：
//   - codeagent-node.exe：随包 Node 运行时（codeagent.bat 首次运行时建的、指向 node\node.exe 的符号链接）；
//   - node\node.exe、7za.exe、Uninstall.exe、cacu.bat（卸载）、bin\codeagent-updater.exe（更新器）。
// 它们都不是 CodeAgent：拿 codeagent-node.exe 启动会进 Node 的交互界面（REPL），serve 起不来；
// 试跑 --version 时 Node 回的「v24.18.1」又会被当成 CodeAgent 的版本号放行（同事反馈：装在 D 盘自定义目录、手动选程序时选中了它）。
// 卸载程序、更新器连试跑都不能起（会弹卸载界面或去联网更新）。
// 判断只看文件名，不运行任何程序。纠正顺序与自动发现一致（tools.codeagentIn）：官方入口壳 → 新版本目录里的命令行 → 旧版 bin 里的命令行。
const fs = require('node:fs');
const path = require('node:path');

// Node 运行时：node.exe，或「某某-node.exe / 某某_node.exe」（codeagent-node.exe）。
const RUNTIME_RE = /^(?:node|[\w.-]*[-_]node)\.exe$/i;
// 安装目录里的辅助程序：解压、卸载、更新器。
const HELPER_RE = /^(?:7za?|uninstall|uninst|unins\d*|cacu|codeagent-updater)\.(?:exe|bat|cmd)$/i;

function nonEntryKind(file) {
  const name = path.win32.basename(String(file || '').trim().replace(/^"|"$/g, ''));
  // 只写命令名不带扩展名（codeagent-node、cacu）：按 Windows 会补的扩展名逐个看（审查 P1，2026-12-16）。
  for (const n of /\.[A-Za-z0-9]{1,4}$/.test(name) ? [name] : [name + '.exe', name + '.bat', name + '.cmd']) {
    if (RUNTIME_RE.test(n)) return 'runtime';
    if (HELPER_RE.test(n)) return 'helper';
  }
  return '';
}
const isNonEntry = file => !!nonEntryKind(file);

// 从这个文件往上找同一份安装的正确入口：它所在目录；在 node、bin 里时再看上一层；在 versions\<版本>\bin 里时看安装根目录。
function entryNear(file, { fsImpl = fs } = {}) {
  const { codeagentIn } = require('./tool-discovery/tools');
  const own = path.dirname(String(file || '').trim().replace(/^"|"$/g, ''));
  const dirs = [];
  // 在 versions\<版本>\… 里（2616 新布局）：先看安装根目录，用顶层官方入口壳、跟着 current.json 走，不锁在这个版本（审查 P1-2）。
  for (let d = own, i = 0; i < 3; i++) {
    const up = path.dirname(d);
    if (up === d) break;
    if (path.basename(up).toLowerCase() === 'versions') { dirs.push(path.dirname(up)); break; }
    d = up;
  }
  // 再看它所在目录和上一层（node\、bin\、seven-za\ 这类子目录里的文件）。
  dirs.push(own, path.dirname(own));
  for (const d of [...new Set(dirs)]) {
    const hit = codeagentIn(d, { fsImpl });
    if (hit && !isNonEntry(hit)) return hit;
  }
  return '';
}

const KIND_TEXT = { runtime: 'Node 运行时，不是 CodeAgent 本身（用它启动只会进 Node 的交互界面）',
  helper: 'CodeAgent 安装目录里的辅助程序（解压、卸载或更新用），不是 CodeAgent 本身' };
// -> null（不是这类文件）| { kind, original, file（纠正后的入口，找不到为 ''）, text（给用户看的一句人话） }
function correctEntry(file, options) {
  const kind = nonEntryKind(file);
  if (!kind) return null;
  const original = String(file || '').trim().replace(/^"|"$/g, '');
  const fixed = entryNear(original, options);
  const name = path.win32.basename(original);
  const text = fixed
    ? `${name} 是 ${KIND_TEXT[kind]}；已自动改用同一安装目录里的 ${path.win32.basename(fixed)}`
    : `${name} 是 ${KIND_TEXT[kind]}；请改选 CodeAgent 安装目录里的 codeagentcli.bat 或 codeagent.bat`;
  return { kind, original, file: fixed, text };
}
// 存着的路径要不要换：不是这类文件原样返回；是的话返回纠正后的入口，找不到返回 ''（调用方当没设、回到自动查找）。
// 只写命令名时（环境变量、Hub 设置里填 codeagent-node.exe / cacu）：resolve 把它按 PATH 找成完整路径再纠正；找不到也当没设，绝不原样交给命令行。
function entryOrSelf(file, options = {}) {
  const raw = String(file || '').trim().replace(/^"|"$/g, '');
  if (!raw || !nonEntryKind(raw)) return file;
  const full = path.isAbsolute(raw) ? raw : (options.resolve ? options.resolve(raw) : '');
  if (!full) return '';
  const fix = correctEntry(full, options);
  return fix ? fix.file : full;
}

module.exports = { nonEntryKind, isNonEntry, entryNear, correctEntry, entryOrSelf };
