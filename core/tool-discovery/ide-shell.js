'use strict';
// 认出「编辑器的主程序或它的命令行壳」：CodeAgent 的 IDE 版是 VSCode 改版，主程序也叫 codeagent.exe，
// bin 里还有 codeagent.cmd。它们不是 CodeAgent 命令行：对主程序跑 --version 会把整个 IDE 拉起来（空窗口闪现），
// 拿 bin 里的壳建会话也会打开编辑器。找 CodeAgent 命令行时一律跳过它们。
// 判据：程序所在目录或上一级目录里有 VSCode 系编辑器都带的 resources/app/product.json。
const fs = require('node:fs');
const path = require('node:path');

function isFile(fsImpl, file) { try { return fsImpl.statSync(file).isFile(); } catch { return false; } }

function isIdeShell(file, fsImpl = fs) {
  if (!file || typeof file !== 'string') return false;
  const dir = path.dirname(file);
  return [dir, path.dirname(dir)].some(d => isFile(fsImpl, path.join(d, 'resources', 'app', 'product.json')));
}

const IDE_SHELL_NOTE = '这是编辑器（IDE 版）的主程序，不是 CodeAgent 命令行，已跳过';

module.exports = { isIdeShell, IDE_SHELL_NOTE };
