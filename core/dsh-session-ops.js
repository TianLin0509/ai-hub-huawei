'use strict';
// 并且同一时刻只冷启一个真实终端（每个约 350 MB，几个一起起会把内存顶满）。
// 共享宿主会因空闲退出又被重建，所以登记表按 DSH 会话 id 放在模块级，不挂在某个宿主对象上。

const ops = new Map();

function busyError(sessionId, current, wanted) {
  const unknown = current.kind === 'close' && current.unknown;
  const code = unknown ? 'DSH_CLOSE_PENDING' : 'DSH_SESSION_BUSY';
  const text = unknown
    ? 'DSH 会话上一次释放还没得到确认，暂不重新接回或打开终端'
    : `DSH 会话正在${current.kind === 'close' ? '释放' : current.kind === 'load' ? '接回' : '打开终端'}，请稍候`;
  return Object.assign(new Error(text), { code, sessionId, busyWith: current.kind, wanted });
}

// 当前登记的操作（只读快照，测试和状态行用）。
function currentDshSessionOp(sessionId) {
  const op = ops.get(sessionId);
  return op ? { kind: op.kind, unknown: !!op.unknown, startedAt: op.startedAt } : null;
}

// 在会话级互斥下跑 fn。
// - 已有同类操作且 join 为真：返回已有那次的结果（close 合并成一次）；
// - 已有其他操作：立即以 DSH_SESSION_BUSY / DSH_CLOSE_PENDING 拒绝，不排队等（调用方自己决定重试或回滚）。
// fn(op) 可调用 op.holdUntil(promise) 把登记延长到某个迟到结果落定（close 超时但请求还在飞）。
function withDshSessionOp(sessionId, kind, fn, { join = false } = {}) {
  if (!sessionId) return Promise.resolve().then(() => fn({ holdUntil() {}, markUnknown() {}, setJoinable() {} }));
  const current = ops.get(sessionId);
  if (current) {
    if (join && current.kind === kind && current.joinable) return current.joinable();
    return Promise.reject(busyError(sessionId, current, kind));
  }
  const op = { kind, startedAt: Date.now(), unknown: false, holds: [] };
  ops.set(sessionId, op);
  const release = () => { if (ops.get(sessionId) === op) ops.delete(sessionId); };
  const handle = {
    holdUntil(promise) { op.holds.push(Promise.resolve(promise).catch(() => {})); },
    markUnknown() { op.unknown = true; },
    setJoinable(fn) { op.joinable = fn; },
  };
  let run;
  try { run = Promise.resolve(fn(handle)); } catch (error) { run = Promise.reject(error); }
  // 结果落定的同一拍就释放登记（调用方 await 之后立刻接回不会撞上自己的登记）；有迟到结果要等的，等它落定再放。
  const finish = () => { if (op.holds.length) Promise.all(op.holds).then(release, release); else release(); };
  const settled = run.then(value => { finish(); return value; }, error => { finish(); throw error; });
  op.promise = settled;
  op.joinable ||= () => settled;
  return settled;
}

// 冷启真实终端的全局闸门：同一时刻只起一个。拿不到就排队（启动只要约 6 秒）。
let launchTail = Promise.resolve();
let launchesQueued = 0;
function withDshTuiLaunchSlot(fn) {
  launchesQueued += 1;
  const previous = launchTail;
  let done;
  launchTail = new Promise(resolve => { done = resolve; });
  return previous.then(() => fn()).finally(() => { launchesQueued -= 1; done(); });
}
const dshTuiLaunchesQueued = () => launchesQueued;

// 测试用：清空登记。
function _resetDshSessionOps() { ops.clear(); launchTail = Promise.resolve(); launchesQueued = 0; }

module.exports = { withDshSessionOp, currentDshSessionOp, withDshTuiLaunchSlot, dshTuiLaunchesQueued, _resetDshSessionOps };
