'use strict';
// ZCode 运行环境（zcode-app-cli + zcode-acp-server，见 core/zcode-acp-profile.js）打包前的整理：删掉用不到的大件，并给上游包里
// 「另起一个独立进程却没藏窗口」的几处补上 windowsHide。Windows 上独立进程（detached）不藏窗口会弹出常驻的黑框；
// 卡片一启动后端，桥就会拉起看门狗（backend/jsonrpc-child.js startWatchdog），这一处必弹。
// 组件打包（scripts/build-cli-components.js）和绿区预装（AI_HUB_ZCODE_PATH 那条路）共用这里。
// 按特征串替换、版本是钉死的：找不到特征串（上游改了写法）就报错，打包直接失败，不悄悄跳过。

const fs = require('node:fs');
const path = require('node:path');

const ZCODE_PRUNE = Object.freeze(['zcode-acp-martty', 'zcode-acp-martty-win32-x64', '@deepseek-ai', '@openma', 'sherpa-onnx-win-x64']);

// 2026-12-12 按 zcode-acp-server 0.116.3 / zcode-app-cli 4.2.0-53 全文清点：detached 且没写 windowsHide 的共 8 处，全补。
// 不是 detached 的子进程跟着父进程的隐藏控制台走（Hub 起桥时已藏窗口），不会弹窗，不改。
const PATCHES = Object.freeze([
  // 卡片必经：桥拉起看门狗。
  { file: 'zcode-acp-server/dist/backend/jsonrpc-child.js', find: 'detached: true, // own process group, not part of the backend group',
    replace: 'detached: true, windowsHide: true, // own process group, not part of the backend group' },
  // 下面几处 Hub 的用法走不到（远程接入关着 ZCODE_ACP_REMOTE=0、不用 Antigravity 额度查询、不走托管中继、不开桌面端的屏幕操控、不在卡片里登录），一并补上防将来走到。
  { file: 'zcode-acp-server/dist/bin/hub.js', find: 'const child = spawn(...runtimeSpawnParts(hubJs), {\n            detached: true,',
    replace: 'const child = spawn(...runtimeSpawnParts(hubJs), {\n            detached: true, windowsHide: true,' },
  { file: 'zcode-acp-server/dist/remote/endpoint.js', find: 'const child = spawn(...runtimeSpawnParts(hubJs), {\n                detached: true,',
    replace: 'const child = spawn(...runtimeSpawnParts(hubJs), {\n                detached: true, windowsHide: true,' },
  { file: 'zcode-acp-server/dist/remote/hub-server.js', find: '        cwd: opts.cwd,\n        detached: true,',
    replace: '        cwd: opts.cwd,\n        detached: true, windowsHide: true,' },
  { file: 'zcode-acp-server/dist/quota/antigravity.js', find: '            stdio: ["ignore", "pipe", "pipe"],\n            detached: true,',
    replace: '            stdio: ["ignore", "pipe", "pipe"],\n            detached: true, windowsHide: true,' },
  { file: 'zcode-acp-server/dist/relay/hosted-relay.js', find: '        stdio: "pipe",\n        detached: true,',
    replace: '        stdio: "pipe",\n        detached: true, windowsHide: true,' },
  { file: 'zcode-acp-server/dist/v2/tools.js', find: 'spawn(cmd, args, { stdio: "ignore", detached: true })',
    replace: 'spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: true })' },
  { file: 'zcode-app-cli/vendor/packages/node-repl-host/dist/mcp/server.js', find: '        cwd: recipe.root,\n        detached: true,',
    replace: '        cwd: recipe.root,\n        detached: true, windowsHide: true,' },
]);

// 对一段源码打一处补丁：已打过的原样返回；特征串找不到或不止一处就报错。按文件原有的换行（CRLF / LF）匹配。
function patchSource(text, patch, label = patch.file) {
  const src = String(text);
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const find = patch.find.replace(/\n/g, eol), replace = patch.replace.replace(/\n/g, eol);
  if (src.includes(replace)) return src;
  const first = src.indexOf(find);
  if (first < 0) throw new Error(`ZCode 运行环境补丁对不上（上游写法变了，没有藏窗口的进程会弹黑框）：${label} 里找不到「${patch.find.split('\n').pop().trim()}」`);
  if (src.indexOf(find, first + find.length) >= 0) throw new Error(`ZCode 运行环境补丁不唯一：${label} 里「${patch.find.split('\n').pop().trim()}」出现了不止一处`);
  return src.slice(0, first) + replace + src.slice(first + find.length);
}

// 对装好的 node_modules 目录打全部补丁，返回改了的文件。
function patchZcodeRuntime(nodeModules, patches = PATCHES) {
  const changed = [];
  for (const patch of patches) {
    const file = path.join(nodeModules, ...patch.file.split('/'));
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) { throw new Error(`ZCode 运行环境补丁对不上：缺少 ${patch.file}（${error.code || error.message}）`); }
    const next = patchSource(text, patch);
    if (next !== text) { fs.writeFileSync(file, next, 'utf8'); changed.push(patch.file); }
  }
  return changed;
}

// 删大件 + 打补丁（运行环境根目录，下面是 node_modules）。
function prepareZcodeRuntime(root) {
  const nodeModules = path.join(root, 'node_modules');
  for (const name of ZCODE_PRUNE) fs.rmSync(path.join(nodeModules, ...name.split('/')), { recursive: true, force: true });
  return patchZcodeRuntime(nodeModules);
}

module.exports = { ZCODE_PRUNE, PATCHES, patchSource, patchZcodeRuntime, prepareZcodeRuntime };

// 绿区预装用：node scripts/zcode-runtime-patch.js <运行环境根目录>
if (require.main === module) {
  const root = process.argv[2];
  if (!root) { console.error('用法：node scripts/zcode-runtime-patch.js <运行环境根目录>'); process.exit(2); }
  try { const changed = prepareZcodeRuntime(path.resolve(root)); console.log(`ZCode 运行环境已整理：补了 ${changed.length} 处`); }
  catch (error) { console.error(error.message); process.exit(1); }
}
