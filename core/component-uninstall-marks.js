'use strict';
// 组件一键卸载留下的记号（2026-12-21）：用户卸载时删掉的 Agent 配置目录（如 ~/.claude、~/.claude-profiles）。
// Hub 启动和 hook 看护据此不再把它凭空建回来；这台电脑又有了这个 Agent（Hub 重新装好，或用户自己装回）就照常部署。
// 存在 <数据目录>/component-uninstall.json：{ removedConfigDirs: { <小写绝对路径>: { agent, at } } }。
const fs = require('fs');
const path = require('path');

function file(dataDir) { return path.join(dataDir || require('./data-dir').getHubDataDir(), 'component-uninstall.json'); }
const key = dir => path.resolve(String(dir)).replace(/[\\/]+$/, '').toLowerCase();

let memo = null;
function read(dataDir) {
  const f = file(dataDir);
  let st;
  try { st = fs.statSync(f); } catch { return { removedConfigDirs: {} }; }
  if (memo && memo.file === f && memo.mtimeMs === st.mtimeMs && memo.size === st.size) return memo.value;
  let value = { removedConfigDirs: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (raw && raw.removedConfigDirs && typeof raw.removedConfigDirs === 'object') value = { removedConfigDirs: raw.removedConfigDirs };
  } catch { /* 坏了当没有：最坏只是 Hub 又建回一个只有 hook 配置的目录 */ }
  memo = { file: f, mtimeMs: st.mtimeMs, size: st.size, value };
  return value;
}
function write(dataDir, value) {
  const f = file(dataDir);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, f);
  memo = null;
}

// dir 本身或它的上级被卸载删掉过（~/.claude-profiles/<账号> 跟着 ~/.claude-profiles 算）。返回那条记号。
function removedEntry(dir, dataDir) {
  try {
    const marks = read(dataDir).removedConfigDirs, k = key(dir);
    for (const [m, e] of Object.entries(marks)) if (k === m || k.startsWith(m + path.sep) || k.startsWith(m + '/')) return e;
  } catch { /* 读不到当没有 */ }
  return null;
}
function isRemovedConfigDir(dir, dataDir) { return !!removedEntry(dir, dataDir); }

// 这台电脑现在有没有这个 Agent（Hub 装的或别处装的）：有就不再拦 hook 部署。看护 10 秒一轮，这里 30 秒最多查一次。
const availMemo = new Map();
let probeForTests = null;
function agentAvailable(agent, { now = Date.now(), probe = probeForTests } = {}) {
  const hit = availMemo.get(agent);
  if (hit && now - hit.at < 30000) return hit.value;
  let value = false;
  try {
    if (probe) value = !!probe(agent);
    else {
      value = !!require('./cli-tools/registry').managed(agent);
      if (!value && agent === 'claude') {
        value = require('./harness-locator').quickAll('claude').some(c =>
          c.form && !c.form.brokenTarget && c.form.kind !== 'placeholder' && c.form.kind !== 'missing');
      }
    }
  } catch { value = false; }
  availMemo.set(agent, { at: now, value });
  return value;
}
// hook 部署要不要跳过：目录不在、被卸载删掉过、这个 Agent 现在也不在本机。
function shouldSkipDeploy(dir, { exists = p => fs.existsSync(p), dataDir, probe } = {}) {
  if (exists(dir)) return false;
  const e = removedEntry(dir, dataDir);
  if (!e) return false;
  return !agentAvailable(e.agent, probe ? { probe } : {});
}

function markRemoved(dirs, agent, dataDir, now = Date.now()) {
  if (!dirs.length) return;
  const v = read(dataDir), next = { removedConfigDirs: { ...v.removedConfigDirs } };
  for (const d of dirs) next.removedConfigDirs[key(d)] = { agent, at: now };
  write(dataDir, next);
  availMemo.delete(agent);
}
function releaseAgent(agent, dataDir) {
  const v = read(dataDir), next = { removedConfigDirs: {} };
  let changed = false;
  for (const [k, e] of Object.entries(v.removedConfigDirs)) { if (e && e.agent === agent) changed = true; else next.removedConfigDirs[k] = e; }
  if (changed) write(dataDir, next);
  availMemo.delete(agent);
  return changed;
}
// 一键安装器的进度：某个组件「刚」装好（上一次不是 done、这次是 done）才撤它的记号；
// 一直挂着 done 的旧状态不算（审查：批量卸载时别的组件的旧 done 会把刚记下的记号撤掉）。
const lastPhase = new Map();
function noteInstallState(state, dataDir) {
  for (const [id, t] of Object.entries((state && state.tools) || {})) {
    const phase = t && t.phase;
    if (phase === 'done' && lastPhase.has(id) && lastPhase.get(id) !== 'done') { try { releaseAgent(id, dataDir); } catch (_) {} }
    lastPhase.set(id, phase);
  }
}

module.exports = { agentAvailable, isRemovedConfigDir, shouldSkipDeploy, markRemoved, releaseAgent, noteInstallState, _resetForTests: (probe = null) => { availMemo.clear(); lastPhase.clear(); memo = null; probeForTests = probe; } };
