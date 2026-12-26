'use strict';
// 定位中心的模块 API（接口合同 v1 第 1 节，只在 main 进程用）。主进程启动时 configure({ dataDir }) 建共享实例并 start()；
// 没 configure 时（脚本、测试、旧函数被单独调用）按需建一个不落盘的实例，行为一样，只是不记手动路径和上次结论。
const { HarnessLocator, locatorIdsForSessionKind } = require('./locator');
const { IDS, SPECS } = require('./specs');
const { sanitizeText } = require('./sanitize');

let instance = null, configured = false;
function configure(options = {}) {
  if (instance) instance.stop();
  instance = new HarnessLocator(options);
  configured = true;
  return instance;
}
function get() { return instance || (instance = new HarnessLocator({})); }
function reset() { if (instance) instance.stop(); instance = null; configured = false; }
// 一键安装器（core/cli-tools/installer.js）比定位中心晚建好，建好后登记进来，「一键补齐」经它装。
let installer = null;
function setInstaller(fn) { installer = fn; }
async function installTool(request) {
  if (!installer) return { ok: false, error: '这个版本暂不支持一键安装' };
  return installer(request);
}
// 一键安装器的进度：某个 CLI 装完（phase 变成 done）就立即重查它。
const INSTALL_IDS = new Set(['claude', 'codex', 'dsh', 'pi', 'node']);
const lastPhase = new Map();
const lastDir = new Map();
function noteInstallState(state) {
  const refreshed = new Set();
  for (const [id, t] of Object.entries((state && state.tools) || {})) {
    const phase = t && t.phase;
    if (phase === 'done' && lastPhase.get(id) !== 'done' && INSTALL_IDS.has(id) && instance) { refreshed.add(id); void instance.refresh(id, 'install').catch(() => {}); }
    lastPhase.set(id, phase);
  }
  // 顺带补装的组件（如装 DSH 时补的 node）phase 不变，只看装好的目录变没变（审查 P1-3）。
  // 第一次收到进度时先给每个组件记基线（没装记空），之后「没有 → 有」和「换目录」都会触发重查。
  const installed = (state && state.installed) || {};
  const first = !lastDir.size;
  for (const id of INSTALL_IDS) {
    const dir = (installed[id] && installed[id].dir) || '';
    if (!first && lastDir.get(id) !== dir && dir && instance && !refreshed.has(id)) void instance.refresh(id, 'install').catch(() => {});
    lastDir.set(id, dir);
  }
}

module.exports = {
  IDS, SPECS, HarnessLocator, configure, get, reset, sanitizeText, setInstaller, installTool, noteInstallState,
  peek: id => get().peek(id),
  peekAll: () => get().peekAll(),
  locate: (id, opts = {}) => get().locate(id, opts),
  locateAll: (opts = {}) => get().locateAll(opts),
  launchSpec: (id, opts) => get().launchSpec(id, opts),
  setManualPath: (id, file) => get().setManualPath(id, file),
  clearManualPath: id => get().clearManualPath(id),
  adoptHubManaged: id => get().adoptHubManaged(id),
  setNodePin: (id, node) => get().setNodePin(id, node),
  diagnosisText: (ids, opts) => get().diagnosisText(ids, opts),
  onChange: listener => get().onChange(listener),
  quick: (id, opts) => get().quick(id, opts),
  quickAll: (id, opts) => get().quickAll(id, opts),
  dshCardRuntime: opts => get().dshCardRuntime(opts),
  dshCardChosen: opts => get().dshCardChosen(opts),
  dshCardGone: opts => get().dshCardGone(opts),
  hasFingerprintChanged: id => get().hasFingerprintChanged(id),
  recheckOnSettingsOpen: opts => (!configured || !instance ? Promise.resolve({}) : instance.recheckOnSettingsOpen(opts)),
  onSessionCreateFailed: (kind, opts) => (!configured || !instance ? Promise.resolve([]) : instance.onSessionCreateFailed(kind, opts)),
  locatorIdsForSessionKind,
  // 这个 CLI 有没有过结论（本次启动试跑完，或上次存盘的）：没有 = 全新实例刚启动、注册表还没读，「没找到」还不能算数。
  // 只认主进程 configure 过的共享实例；脚本和单测里没有实例时按「有结论」处理，不改变原行为。
  settled: id => !configured || !instance || instance.platform !== 'win32' || instance.cache.has(id),
};
