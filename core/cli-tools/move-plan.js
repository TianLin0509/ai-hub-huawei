'use strict';

// 主进程独占计划。只记已选工具、清点摘要和目录身份，重启不能把日志里的路径当作授权。
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const registry = require('./registry');
const { inventory } = require('./move-inventory');
const { checkDestination } = require('./move-volumes');
const { inspectToolUse } = require('./move-usage');
const { publishTool } = require('./move-publish');
const { renameSync } = require('../fs-rename-retry');

const phases = ['pending', 'deferred', 'skipped', 'registered', 'moved', 'retained', 'manual', 'failed'];
const states = ['pending', 'running', 'cancelled', 'finished', 'failed'];
function fingerprint(item) {
  return createHash('sha256').update(JSON.stringify(item)).digest('hex');
}
function validRoot(value) {
  return typeof value === 'string' && path.isAbsolute(value) && path.resolve(value) === value;
}
function validate(plan) {
  const tools = plan?.tools;
  if (plan?.schema !== 1 || !validRoot(plan.target) || !states.includes(plan.state) ||
      typeof plan.retryBusy !== 'boolean' || !Array.isArray(tools) || !tools.length ||
      new Set(tools.map(t => t?.id)).size !== tools.length || tools.some(t =>
        !registry.IDS.includes(t?.id) || !validRoot(t.source) || t.source === plan.target ||
        !/^[a-f0-9]{64}$/.test(t.hash) || !Number.isSafeInteger(t.bytes) || t.bytes < 0 ||
        !phases.includes(t.phase) || (t.phase === 'manual' &&
          (typeof t.residue !== 'string' || !/^\.hub-move-[A-Za-z0-9]{6}$/.test(t.residue))) || (t.identity != null &&
          !['device', 'file', 'created'].every(k => typeof t.identity[k] === 'string' && /^\d+$/.test(t.identity[k]))))) {
    throw Error('搬迁计划不完整，请重新核对文件位置');
  }
  return plan;
}

function planStore(dataDir) {
  const file = path.join(dataDir, 'tool-move.json');
  function read() {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) return null;
    if (!st.isFile() || st.nlink !== 1 || st.size > 64 * 1024) throw Error('无法确认搬迁计划文件，已暂停');
    return validate(JSON.parse(fs.readFileSync(file, 'utf8')));
  }
  function save(plan) {
    const tmp = file + '.' + randomUUID() + '.tmp';
    const text = JSON.stringify(validate(plan));
    if (Buffer.byteLength(text) > 64 * 1024) throw Error('搬迁计划过大，未保存');
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      renameSync(tmp, file);
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  return { read, save };
}

// items 必须来自主进程最近一次预览。允许在用户保存新根目录时先排计划，路径生效后才运行。
function createMovePlan({ dataDir, installer, uninstaller, manager, node, env = process.env,
  roots = () => registry.toolsRoots(env), checkVolume = checkDestination,
  usage = items => inspectToolUse(items, manager), probe, retire, assertAlone }) {
  const store = planStore(dataDir);
  let active = null;
  let progress = null;
  const errors = new Map();
  function status() {
    const plan = active?.plan || store.read();
    if (!plan) return null;
    return { state: plan.state, target: plan.target, retryBusy: plan.retryBusy,
      progress: progress && { ...progress }, tools: plan.tools.map(t => ({
        id: t.id, bytes: t.bytes, phase: t.phase, reason: t.phase === 'manual'
          ? '请手动检查旧文件是否已清理，位置为 ' + path.join(t.source, t.residue) : errors.get(t.id) || ''
      })) };
  }
  function schedule(items, target, retryBusy = false) {
    if (active) throw Error('正在搬迁，请先取消或等它完成');
    const previous = store.read();
    if (previous && ['pending','running'].includes(previous.state)) throw Error('已有待搬迁计划，请先取消');
    const allowed = roots();
    const tools = items.map(item => {
      if (!allowed.includes(item.root)) throw Error('原工具目录不在当前登记中');
      const hash = fingerprint(item);
      const prior = previous?.target === target && previous.tools.find(t => t.id === item.id && t.hash === hash);
      return { id: item.id, source: item.root, bytes: item.bytes, hash, phase: 'pending', identity: prior?.identity || null,
        stage: prior?.stage || null };
    });
    store.save({ schema: 1, target, retryBusy, state: 'pending', tools });
    errors.clear();
    return status();
  }
  function cancel() {
    const plan = active?.plan || store.read();
    if (!plan || !['pending','running'].includes(plan.state)) return status();
    // 持久化取消意图，避免下一次启动又自动搬。即使磁盘写失败也停止本次复制。
    plan.state = 'cancelled';
    try { store.save(plan); } finally { active?.controller.abort(); }
    return status();
  }
  async function run({ retryCleanup = false } = {}) {
    if (active) throw Error('正在搬迁，请稍候');
    const plan = store.read();
    if (!plan || plan.state === 'cancelled') return status();
    if (!['pending','running'].includes(plan.state) &&
        !(retryCleanup && plan.tools.some(t => t.phase === 'retained'))) return status();
    if (plan.target !== registry.toolsRoot(env)) {
      if (retryCleanup) throw Error('当前工具位置与计划不符，请先确认文件位置');
      return status();
    }
    const controller = new AbortController();
    const signal = controller.signal;
    const interrupted = plan.state === 'running';
    active = { plan, controller };
    errors.clear();
    try {
      await installer.withToolMove(uninstaller, async () => {
        await checkVolume(plan.target);
        signal.throwIfAborted();
        plan.state = 'running';
        store.save(plan);
        for (const t of plan.tools) {
          signal.throwIfAborted();
          const cleanupOnly = !!retire && ((interrupted && t.phase === 'registered') ||
            (retryCleanup && t.phase === 'retained'));
          if (!cleanupOnly && !['pending','deferred'].includes(t.phase)) continue;
          const recoverRegistration = cleanupOnly || (interrupted && t.phase === 'pending');
          if (t.phase === 'deferred') {
            t.phase = 'pending';
            store.save(plan);
          }
          progress = { id: t.id, phase: 'checking' };
          try {
            if (!roots().includes(t.source) || registry.toolsRoot(env) !== plan.target) {
              throw Error('工作文件位置已更改，请重新核对');
            }
            const item = await inventory(t.source, t.id, { signal });
            if (fingerprint(item) !== t.hash) throw Error('工具版本或文件已发生变化，请重新核对');
            let busy = false;
            const ensureIdle = async () => {
              try {
                const [info] = await usage([item]);
                assertAlone?.();
                if (info?.id !== t.id || typeof info.busy !== 'boolean') throw Error('无法确认工具占用');
                busy = info.busy;
                return !busy;
              } catch (error) {
                if (plan.retryBusy && !signal.aborted) {
                  busy = true;
                  errors.set(t.id,'暂时无法确认占用');
                }
                throw error;
              }
            };
            const resume = t.identity && { source: t.source, target: plan.target, id: t.id,
              record: item.record, identity: t.identity };
            try {
              const options = {
                signal, env, node: typeof node === 'function' && ['dsh','pi','qwen','zcode'].includes(t.id)
                  ? node(t.id) : node, probe, resume, checkVolume, ensureIdle, recoverRegistration, cleanupOnly, assertAlone,
                previousStage: t.stage,
                rememberStage: stage => {
                  signal.throwIfAborted();
                  t.stage = stage;
                  store.save(plan);
                },
                remember: checkpoint => {
                  signal.throwIfAborted();
                  t.identity = checkpoint.identity;
                  store.save(plan);
                },
                onProgress: p => { progress = { id: t.id, ...p }; }
              };
              await publishTool(item, plan.target, options);
              installer.notifyToolMove?.();
              t.stage = null;
              t.phase = 'registered';
              if (retire) {
                // 先持久化切换点。异常关机后不根据旧计划重复删除任何目录。
                store.save(plan);
                try {
                  await retire(item, plan.target, { ...options, roots, identity: t.identity,
                    // 一旦脱离旧登记，仅保留定位信息，重启时绝不拿计划里的路径继续删。
                    detached(held) {
                      t.residue = path.basename(held);
                      t.phase = 'manual';
                      store.save(plan);
                    }
                  });
                  delete t.residue;
                  t.phase = 'moved';
                } catch (error) {
                  if (t.phase !== 'manual') t.phase = error.reverted ? 'failed' : 'retained';
                  if (error.reverted) installer.notifyToolMove?.();
                  errors.set(t.id, error.message);
                  if (signal.aborted) {
                    store.save(plan);
                    throw signal.reason;
                  }
                }
              }
            } catch (e) {
              if (!busy || signal.aborted) throw e;
              t.phase = plan.retryBusy ? 'deferred' : 'skipped';
            }
          } catch (e) {
            if (signal.aborted) throw e;
            t.phase = cleanupOnly ? 'retained' : 'failed';
            errors.set(t.id, e.message);
          }
          store.save(plan);
        }
        signal.throwIfAborted();
        plan.state = plan.tools.some(t => t.phase === 'deferred') ? 'pending' :
          plan.tools.some(t => t.phase === 'failed') ? 'failed' : 'finished';
        store.save(plan);
      });
    } catch (error) {
      if (!signal.aborted || (error !== signal.reason && error.code !== 'ABORT_ERR' && !error.cancelled)) throw error;
    } finally {
      active = null;
      progress = null;
    }
    return status();
  }
  function canResume(item, target) {
    const plan = store.read();
    return plan?.target === target && plan.tools.some(t => t.id === item.id &&
      t.identity && t.source === item.root && t.hash === fingerprint(item));
  }
  return { schedule, status, cancel, run, canResume };
}
module.exports = { createMovePlan };
