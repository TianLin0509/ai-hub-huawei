'use strict';

const { createMovePlan } = require('../../core/cli-tools/move-plan');
const { createMovePreview } = require('../../core/cli-tools/move-preview');
const { listVolumes } = require('../../core/cli-tools/move-volumes');
const registry = require('../../core/cli-tools/registry');
const { NAMES } = require('../../core/cli-tools/installer');
const { acquireDiskReleaseLock } = require('../../core/disk-release-lock');
const { listOtherInstances } = require('../../core/hub-instance-prompt');

function nodeForTool(id,env=process.env) {
  if (id === 'pi') return require('../../core/pi-cli-profile').nodeFor(env);
  if (id === 'qwen') return require('../../core/qwen-acp-profile').nodeFor(env);
  if (id === 'zcode') return require('../../core/zcode-acp-profile').nodeFor(env);
  return registry.managedBin('node',env) || require('../../core/local-node').findNode({env});
}

// 与磁盘清理共用系统进程退出即释放的管道锁，使用独立的键。多开时不接管另一个实例的计划。
function moveGuard(dataDir, otherInstances = listOtherInstances) {
  const key = 'tool-move:' + require('node:path').resolve(dataDir).toLowerCase();
  function assertAlone() {
    if (otherInstances({dataDir,ignoreStartOrder:true}).length) throw Error('请先退出其他 Hub 窗口，再继续搬迁');
  }
  async function exclusive(fn, { cancelOnly = false } = {}) {
    let release;
    try { release = await acquireDiskReleaseLock(key); }
    catch (e) {
      if (e.code === 'EEXIST') throw Error('另一个窗口正在操作搬迁计划，请稍后重试');
      throw e;
    }
    try {
      if (!cancelOnly) assertAlone();
      return await fn();
    }
    finally { await release(); }
  }
  return {assertAlone,exclusive};
}

// 普通保存不增加异步间隔。显式搬迁先复核位置和容量，复核之后才重新读配置、合并并保存。
function saveWithMove(service, request, save) {
  if (!request || !Object.hasOwn(request, 'moveInstalledTools')) return save(request);
  const { moveInstalledTools, ...patch } = request;
  return Promise.resolve().then(async () => {
    if (!service) throw Error('工具搬迁暂不可用');
    const schedule = await service.confirm(moveInstalledTools, patch.workFileRoot);
    const commit = () => {
      const saved = save(patch);
      if (!saved?.success) return saved;
      try {
        schedule();
        return { ...saved, moveScheduled: true };
      } catch (error) {
        return { ...saved, moveError: '设置已保存，但搬迁未开始。' + error.message };
      }
    };
    const result = service.exclusive ? await service.exclusive(commit) : commit();
    if (result?.moveScheduled) service.start();
    return result;
  }).catch(error => ({ success: false, error: 'work_file_root_invalid', message: error.message }));
}

function registerToolMoveIpc(ipc, deps) {
  const { installer, log = console, makePlan = createMovePlan, makePreview = createMovePreview,
    drives = listVolumes } = deps;
  const {assertAlone,exclusive} = deps.guard || moveGuard(deps.dataDir,deps.otherInstances);
  const plan = installer ? makePlan({ ...deps, assertAlone, retire: require('../../core/cli-tools/move-retire').retireOriginal,
    node: id => nodeForTool(id,deps.env) }) : null;
  const preview = plan && makePreview({ ...deps, plan });
  let active = false, problem = '', ownsLock = false;
  function start(retryCleanup = false) {
    if (!plan || active) return;
    active = true;
    problem = '';
    // 启动不等磁盘清点，也不把异步失败伪装成已完成。
    return Promise.resolve().then(() => {
      if (!retryCleanup && !['pending','running'].includes(plan.status()?.state)) return;
      return exclusive(async () => {
        ownsLock = true;
        try { await plan.run({retryCleanup}); }
        finally { ownsLock = false; }
      });
    }).catch(error => {
      problem = error.message;
      log.warn('[tool-move] 搬迁暂停', problem);
    }).finally(() => { active = false; });
  }
  const commands = {
    status() {
      const state = plan?.status() || null;
      if (state) state.tools = state.tools.map(t => ({ ...t, name: NAMES[t.id] || t.id }));
      return { available: !!plan, state, active, problem };
    },
    drives,
    preview: root => preview.preview(root),
    dismiss: () => preview.cancel(),
    async cancel() {
      preview.cancel();
      const state = ownsLock ? plan.cancel() : await exclusive(() => plan.cancel(), { cancelOnly:true });
      problem = '';
      return state;
    },
    resume() { start(true); }
  };
  ipc.handle('tools:move', async (_event, action, value) => {
    try {
      if (!Object.hasOwn(commands,action) || (!plan && action !== 'status')) throw Error('工具搬迁暂不可用');
      return { ok: true, value: await commands[action](value) };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  });
  if (plan) deps.afterStartupProceed(() => start());
  return preview && { start, exclusive, confirm: preview.confirm };
}

module.exports = { registerToolMoveIpc, saveWithMove, moveGuard, nodeForTool };
