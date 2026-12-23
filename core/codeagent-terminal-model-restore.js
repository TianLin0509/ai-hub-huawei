'use strict';
// 卡片「后台」终端关掉后把账号默认模型恢复成原值（2026-12-23 总负责人定，进 396）。
// 定因（绿区实测）：后台终端带 --model <卡片模型> 启动，CodeAgent 启动 0.8 秒就把它写进账号 settings.json 的 model，
// 之后终端里每发一条消息再写一次；关掉也不改回。--settings 文件终端不认（会用全局默认，#2993 会退步），所以保留 --model，
// 改成「终端进程真正退出时」恢复：
//   - 每个账号设置文件一份「真正的原值」，落盘在 Hub 数据目录（只存模型名和渠道名，不存凭据）；已有后台开着时不重记；
//   - 记下本轮所有后台终端写过的模型（和渠道），最后一个后台退出时：当前值属于其中之一、且不等于原值，才原子写回原值；
//   - 只改 model（和成对的 provider，且只在它也被本轮改成了记下的值时），其余字段原样；写前重读一次，刚被别人改过就放弃；
//   - 用户在终端里 /model 换成别的、或别处改成第三个值：不在记下的模型里，不动；
//   - Hub 中途退出：下次启动按记录补写回（同样先比对）；同一数据目录的多个 Hub 窗口共用这份记录，按进程号区分各自开着的终端；
//   - 用户在 Hub 里主动设默认模型（adopt）：原值改成用户新选的；写回因文件被改或占用放弃时重读重判 3 次，仍不成留到下次启动补；
//   - 写回登记成 Hub 来源（默认模型看护记成 Hub 写，不当外部改动回滚）；
//   - 回退开关：AI_HUB_CODEAGENT_TERMINAL_MODEL_RESTORE=0 关掉即恢复现状。
// 已知限制：终端开着（含「返回卡片」后的保温期）默认值仍是卡片模型；两个不同数据目录的 Hub 同时用同一账号时各记各的，可能把对方的临时值当原值；
// 用户在后台终端里自己 /model 选回卡片同一个模型，和终端自己写的分不清，关后台时会被改回原值。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STATE_FILE = 'codeagent-terminal-model-restore.json';
const enabled = (env = process.env) => env.AI_HUB_CODEAGENT_TERMINAL_MODEL_RESTORE !== '0';
const keyOf = file => path.resolve(file).toLowerCase();

function readJson(file, fsModule = fs) {
  try { const v = JSON.parse(fsModule.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; }
  catch { return null; }
}
function writeAtomic(file, text, fsModule = fs) {
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try { fsModule.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' }); fsModule.renameSync(tmp, file); }
  catch (error) { try { fsModule.unlinkSync(tmp); } catch { /* 没建成 */ } throw error; }
}
const stateFile = dataDir => path.join(dataDir, STATE_FILE);
// 记录文件不存在 → 空记录；存在但读不出（损坏、被占用）→ null，调用方不改也不删它（审查 P1：不能把别的账号的恢复依据一起删掉）。
function loadState(dataDir, fsModule) {
  const file = stateFile(dataDir);
  if (!fsModule.existsSync(file)) return { entries: {} };
  const s = readJson(file, fsModule);
  return s && s.entries && typeof s.entries === 'object' ? s : null;
}
// 同一数据目录的多个 Hub 窗口共用记录：整个读改写放进一把文件锁（独占创建；超过 10 秒的旧锁视为残留）。
function withLock(dataDir, fsModule, fn) {
  fsModule.mkdirSync(dataDir, { recursive: true });
  const lock = stateFile(dataDir) + '.lock';
  let fd = null;
  for (let i = 0; i < 100 && fd === null; i++) {
    try { fd = fsModule.openSync(lock, 'wx'); }
    catch (error) {
      if (error && error.code !== 'EEXIST') return null; // 别的错误（没权限等）不忙等
      try { if (Date.now() - fsModule.statSync(lock).mtimeMs > 10000) fsModule.unlinkSync(lock); } catch { /* 已被释放 */ }
      const until = Date.now() + 20; while (Date.now() < until) { /* 短等 */ }
    }
  }
  if (fd === null) return null; // 拿不到锁：这次不记、不写回（宁可少恢复，不乱写）
  try { return fn(); } finally { try { fsModule.closeSync(fd); } catch { /* 已关 */ } try { fsModule.unlinkSync(lock); } catch { /* 已删 */ } }
}
function saveState(dataDir, state, fsModule) {
  fsModule.mkdirSync(dataDir, { recursive: true });
  if (!Object.keys(state.entries).length) { try { fsModule.unlinkSync(stateFile(dataDir)); } catch { /* 没有 */ } return; }
  writeAtomic(stateFile(dataDir), JSON.stringify(state, null, 2), fsModule);
}
const str = v => (typeof v === 'string' ? v : undefined);
const mtimeOf = (file, fsModule) => { try { return fsModule.statSync(file).mtimeMs; } catch { return undefined; } };
const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; } };
const MAX_TAG_AGE_MS = 7 * 24 * 3600 * 1000;
// 终端登记 "<Hub 进程号>:<登记时刻>:<编号>"：进程已退出、或登记超过 7 天（重启后进程号被复用）都算已结束。
function tagLive(tag, { alive = pidAlive, selfPid = process.pid, now = Date.now() } = {}) {
  const [p, started] = String(tag).split(':');
  const pid = Number(p), at = Number(started);
  if (!(pid > 0)) return false;
  if (Number.isFinite(at) && at > 0 && now - at > MAX_TAG_AGE_MS) return false;
  return pid === selfPid || alive(pid);
}

// 打开后台终端时调：记原值（已有记录不重记）、登记这个终端和它的模型。返回终端标识，退出时交给 end。
function begin({ dataDir, configDir, model, provider = '', id = crypto.randomUUID(), env = process.env, fsModule = fs, pid = process.pid } = {}) {
  if (!enabled(env) || !dataDir || !configDir || !model) return '';
  const file = path.join(configDir, 'settings.json');
  return withLock(dataDir, fsModule, () => {
  const state = loadState(dataDir, fsModule);
  if (!state) return '';
  const key = keyOf(file);
  let entry = state.entries[key];
  if (!entry) {
    const now = readJson(file, fsModule);
    if (!now) return '';
    entry = { file, hadModel: Object.prototype.hasOwnProperty.call(now, 'model'), prior: str(now.model),
      hadProvider: Object.prototype.hasOwnProperty.call(now, 'provider'), priorProvider: str(now.provider), priorMtime: mtimeOf(file, fsModule), models: [], providers: [], open: [] };
    state.entries[key] = entry;
  }
  if (!entry.models.includes(model)) entry.models.push(model);
  if (provider && !entry.providers.includes(provider)) entry.providers.push(provider);
  const tag = `${pid}:${Date.now()}:${id}`; // 登记时刻按这个终端自己的（不是 Hub 启动时刻：Hub 连跑 7 天后新开的终端不能被判过期）
  entry.open = entry.open.filter(t => tagLive(t)); // 顺手去掉已崩窗口留下的登记
  if (!entry.open.includes(tag)) entry.open.push(tag);
  saveState(dataDir, state, fsModule);
  return tag;
  }) || '';
}

// 账号设置文件写回原值（只在条件满足时）。返回 'restored' | 'unchanged' | 'skipped'。
function restoreEntry(entry, { fsModule = fs, onWrite = null } = {}) {
  const now = readJson(entry.file, fsModule);
  if (!now) return 'skipped';
  // 模型和渠道成对判断（审查 P1）：两样都还是原值 → 不用写；模型或渠道被改成本轮终端没写过的值（用户自己改的）→ 整对不动；
  // 其余（模型和/或渠道是终端写的）→ 两样都恢复成原值（只同模型换线路时也恢复渠道）。
  const cur = str(now.model), curProvider = str(now.provider);
  const modelChanged = cur !== entry.prior, providerChanged = curProvider !== entry.priorProvider;
  if (!modelChanged && !providerChanged) return 'unchanged';
  if (modelChanged && !entry.models.includes(cur)) return 'unchanged';
  if (providerChanged && !entry.providers.includes(curProvider)) return 'unchanged';
  const next = { ...now };
  if (modelChanged) { if (entry.hadModel && entry.prior !== undefined) next.model = entry.prior; else delete next.model; }
  if (providerChanged) { if (entry.hadProvider && entry.priorProvider !== undefined) next.provider = entry.priorProvider; else delete next.provider; }
  // 先写好临时文件，再读一次核对没被别人改过，立刻替换；改过就放弃，不覆盖。
  const tmp = `${entry.file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fsModule.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    const again = readJson(entry.file, fsModule);
    if (!again || JSON.stringify(again) !== JSON.stringify(now)) { try { fsModule.unlinkSync(tmp); } catch { /* 已删 */ } return 'skipped'; }
    fsModule.renameSync(tmp, entry.file);
  } catch { try { fsModule.unlinkSync(tmp); } catch { /* 已删 */ } return 'skipped'; }
  // 修改时间也放回记原值那一刻（或用户在 Hub 里设默认那一刻）：新建会话按「配置文件比 Hub 记的上次选择新不新」决定用哪个模型
  // （core/codeagent-launch-model.js 等），写回若留下新的修改时间，用户在卡片菜单里选过的模型会被写回的原值盖掉。
  if (Number.isFinite(entry.priorMtime)) { try { const t = new Date(entry.priorMtime); fsModule.utimesSync(entry.file, t, t); } catch { /* 只影响新建会话的先后比较 */ } }
  try { onWrite?.(path.dirname(entry.file), next.model); } catch { /* 留痕失败不影响 */ }
  return 'restored';
}

const hubNote = (dir, model) => require('./codeagent-default-model-guard').noteHubWrite(dir, model || '', 'hub:terminal-model-restore');
// 写回因设置文件刚被别人改过或被占用而放弃时：重读重判，最多 3 次（每次都按最新内容重新比对，用户改成别的值就是 unchanged）；
// 仍不成就保留记录、清空登记，下次 Hub 启动时 recover 再补（12-23 总负责人抽查）。返回 [结果, 是否删记录]。
function restoreWithRetry(entry, opts) {
  let r = 'skipped';
  for (let i = 0; i < 3; i++) {
    r = restoreEntry(entry, opts);
    if (r !== 'skipped') return [r, true];
    const until = Date.now() + 50; while (Date.now() < until) { /* 短等再试 */ }
  }
  entry.open = [];
  return [r, false];
}

// 终端进程真正退出时调：注销这个终端；这个账号已没有开着的后台就按条件写回原值并删记录。
function end({ dataDir, tag, env = process.env, fsModule = fs, onWrite = hubNote } = {}) {
  if (!dataDir || !tag) return 'skipped';
  return withLock(dataDir, fsModule, () => {
  const state = loadState(dataDir, fsModule);
  if (!state) return 'skipped';
  let result = 'skipped';
  for (const [key, entry] of Object.entries(state.entries)) {
    if (!entry.open.includes(tag)) continue;
    entry.open = entry.open.filter(t => t !== tag && tagLive(t));
    if (entry.open.length) { result = 'deferred'; continue; }
    if (!enabled(env)) { result = 'skipped'; delete state.entries[key]; continue; }
    const [r, done] = restoreWithRetry(entry, { fsModule, onWrite });
    result = r;
    if (done) delete state.entries[key];
  }
  saveState(dataDir, state, fsModule);
  return result;
  }) || 'skipped';
}

// Hub 启动时调：去掉已退出的 Hub 进程登记的终端（终端随 Hub 一起结束），没有开着的就补写回。
function recover({ dataDir, env = process.env, fsModule = fs, alive = pidAlive, onWrite = hubNote, selfPid = process.pid } = {}) {
  if (!dataDir) return [];
  return withLock(dataDir, fsModule, () => {
  const state = loadState(dataDir, fsModule);
  if (!state) return [];
  const out = [];
  for (const [key, entry] of Object.entries(state.entries)) {
    entry.open = entry.open.filter(t => Number(String(t).split(':')[0]) !== selfPid && tagLive(t, { alive, selfPid: -1 }));
    if (entry.open.length) continue;
    if (!enabled(env)) { out.push('skipped'); delete state.entries[key]; continue; }
    const [r, done] = restoreWithRetry(entry, { fsModule, onWrite });
    out.push(r);
    if (done) delete state.entries[key];
  }
  saveState(dataDir, state, fsModule);
  return out;
  }) || [];
}

// 用户在 Hub 里主动把这个账号的默认模型设成某个值（手动会话的模型菜单选择、远程维护 set-personal-model）：
// 后台开着时把记录里的原值改成用户新选的（渠道取写入后的当前值），关后台时不再把它当成终端写的改回旧值。
// 没有记录（没开后台）就什么都不做。model 传 undefined 表示用户把 model 去掉了。返回 'adopted' | 'none'。
function adopt({ dataDir, configDir, model, fsModule = fs } = {}) {
  if (!dataDir || !configDir) return 'none';
  const file = path.join(configDir, 'settings.json');
  return withLock(dataDir, fsModule, () => {
    const state = loadState(dataDir, fsModule);
    const entry = state && state.entries[keyOf(file)];
    if (!entry) return 'none';
    const now = readJson(file, fsModule) || {};
    entry.hadModel = model !== undefined; entry.prior = str(model);
    entry.hadProvider = Object.prototype.hasOwnProperty.call(now, 'provider'); entry.priorProvider = str(now.provider);
    entry.priorMtime = mtimeOf(file, fsModule);
    saveState(dataDir, state, fsModule);
    return 'adopted';
  }) || 'none';
}

module.exports = { begin, end, recover, adopt, restoreEntry, STATE_FILE };
