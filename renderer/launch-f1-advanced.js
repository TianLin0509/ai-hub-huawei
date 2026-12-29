'use strict';
// 启动中心「高级设置」折叠（2026-12-16 产品负责人：CodeAgent 配置太多，初始只留关键配置，其余点「高级设置」展开）。
// 第一眼只给关键项：模型、工作目录（选了服务器时把「运行在」也放出来，远端目录在这一行）。
// 其余行（任务模式、思考深度、外接工具、侧栏目录、运行在、运行方式、权限模式与 MCP、最近配置、初始指令）收进「高级设置」：
//   - 默认收起；展开 / 收起记在本地，下次打开沿用；
//   - 收起时，和默认配置不同的高级项在「高级设置」后面用一行小字列出（防止忘了自己改过）；
//   - 行本身、控件、取值、事件一律不动，只是挪进一个可折叠的容器，所有入口都还在。
// 对所有 Agent 生效（Claude Code、Codex、DSH 等同一套行，杂乱程度一样）；PowerShell 本来就只有工作目录和启动命令。

const { defaultEffortFor } = require('../core/session-creation-defaults.js');

const OPEN_KEY = 'hub.launch.f1.advOpen';
const CLASSIC_KEY = 'hub.launch.r2Classic';
// R2-1 方案 A（2026-12-25）：第一眼只给高频三项（模型、思考深度、工作目录），合并双折叠为单一「更多设置」；
// localStorage['hub.launch.r2Classic']='1' 可一键回退旧双折叠布局。
const KEY_ROWS = Object.freeze(['model', 'effort', 'dir']);
const ADV_ROWS = Object.freeze(['task', 'tools', 'folder', 'where', 'run', 'perm', 'recent', 'prompt', 'native', 'account']);
const CLASSIC_KEY_ROWS = Object.freeze(['model', 'dir']);
const CLASSIC_ADV_ROWS = Object.freeze(['task', 'effort', 'tools', 'folder', 'where', 'run', 'perm', 'recent', 'prompt', 'native', 'account']);

function isClassic(storage) { try { return storage?.getItem(CLASSIC_KEY) === '1'; } catch { return false; } }

const TASK_TEXT = { lean: '精简', standard: '标准', native: '原生 CLI' };
const EFFORT_TEXT = { off: '关', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高', ultra: '极高' };
const PERM_TEXT = { default: '编辑前确认', acceptEdits: '自动编辑', plan: '只读', auto: '自动判断', bypassPermissions: '完全放行' };
const RUN_TEXT = { serve: '卡片视图', pty: '终端视图' };
const TOOLS_TEXT = { none: '不加载', all: '用到才加载' };
const MCP_TEXT = { none: '不加载', lean: '精简', browser: '浏览器', wireless: '无线', full: '全部' };
// 外接工具、思考深度跟着任务模式走的出厂值（与 workspace-controller.js 的 codeagentToolsValue、EFFORT 注释同口径）。
const TOOLS_BY_MODE = { lean: 'none' };

// 读 / 写展开状态：读不到按收起。
function readOpen(storage) { try { return storage?.getItem(OPEN_KEY) === '1'; } catch { return false; } }
// 写入成功返回 true；写不进去（配额满、存储被禁）返回 false，调用方本次改用内存里的状态。
function writeOpen(storage, open) { try { storage?.setItem(OPEN_KEY, open ? '1' : '0'); return true; } catch { return false; } }

// 和默认配置不同的高级项：[{ key, text }]。def 是该 Agent 的默认记录（设过默认用设的，没设过用出厂值）。
// extra：{ prompt: 初始指令草稿, hubTools: 勾了几个 Hub 小工具, folder: 侧栏目录名, runDefault: 运行方式的比较基准（默认记录没写时用），
//          savedDefault: 这个 Agent 用户自己设过默认, effortShown, toolsShown, runShown, permShown, mcpShown }
function changedItems(snap, def, extra = {}) {
  if (!snap || snap.kind === 'powershell') return [];
  const d = def || {};
  const out = [];
  const modeSame = (d.taskMode || '') === (snap.taskMode || '');
  if (!modeSame && snap.taskMode && TASK_TEXT[snap.taskMode]) out.push({ key: 'task', text: `任务模式 ${TASK_TEXT[snap.taskMode]}` });
  // 原生 CLI 用本机 CLI 自己的模型、权限和运行方式，其余高级项此时不起作用，不列。
  if (snap.taskMode === 'native') return out;
  // 思考深度：用户设过默认 → 任务模式没变时和设的默认比（审查 P1-5）；
  // 没设过默认的 CodeAgent 档位跟着任务模式自动变（精简低、标准高），手动点过且和该模式的出厂档不同才算改过；
  // 其他 Agent 在任务模式没变时和默认记录比。
  if (extra.effortShown && snap.effort) {
    const changed = extra.savedDefault && d.effort && modeSame
      ? snap.effort !== d.effort
      : snap.kind === 'codeagent'
        ? !!snap.effortTouched && snap.effort !== defaultEffortFor('codeagent', { taskMode: snap.taskMode || '' })
        : modeSame && !!d.effort && snap.effort !== d.effort;
    if (changed) out.push({ key: 'effort', text: `思考 ${EFFORT_TEXT[snap.effort] || snap.effort}` });
  }
  if (extra.toolsShown && snap.codeagentTools) {
    const natural = TOOLS_BY_MODE[snap.taskMode] || 'all';
    if (snap.codeagentTools !== natural) out.push({ key: 'tools', text: `外接工具 ${TOOLS_TEXT[snap.codeagentTools] || snap.codeagentTools}` });
  }
  if (extra.folder) out.push({ key: 'folder', text: `侧栏目录 ${extra.folder}` });
  const runDefault = d.runMode || extra.runDefault || '';
  if (extra.runShown && snap.runMode && runDefault && snap.runMode !== runDefault && RUN_TEXT[snap.runMode]) out.push({ key: 'run', text: RUN_TEXT[snap.runMode] });
  if (extra.permShown && snap.permission && (d.permission || '') !== snap.permission) out.push({ key: 'perm', text: `权限 ${PERM_TEXT[snap.permission] || snap.permission}` });
  if (extra.mcpShown && snap.mcpProfile && (d.mcpProfile || '') !== snap.mcpProfile) out.push({ key: 'mcp', text: `MCP ${MCP_TEXT[snap.mcpProfile] || snap.mcpProfile}` });
  if (extra.hubTools > 0) out.push({ key: 'hubtools', text: `Hub 小工具 ${extra.hubTools} 个` });
  if (extra.prompt && String(extra.prompt).trim()) out.push({ key: 'prompt', text: '初始指令已填' });
  return out;
}

// 「运行在」放哪：选了服务器且高级设置收着 → 放到关键区（远端目录在这一行，工作目录行此时不显示）。
function wherePlacement({ open, remote }) { return remote && !open ? 'main' : 'adv'; }
// 哪些高级行此刻要提到关键区（审查 P1-1 / P1-2）：
//   - PowerShell：「启动命令」（初始指令那一行）和侧栏目录就是它仅有的设置，一直放关键区；
//   - 原生 CLI 有待处理草稿且收着：草稿和「请清空后启动」说明放关键区，否则点启动被拦却看不到原因；
//   - 选了服务器且收着：「运行在」。
function promotedRows({ open, snap, prompt }) {
  const out = new Set();
  if (!snap) return out;
  if (snap.kind === 'powershell') { out.add('prompt'); out.add('folder'); return out; }
  if (!open && snap.taskMode === 'native' && String(prompt || '').trim()) { out.add('prompt'); out.add('native'); }
  if (wherePlacement({ open, remote: !!snap.remote }) === 'main') out.add('where');
  return out;
}

// 挂载：把高级行挪进可折叠容器，插一行「更多设置」开关。返回 { paint(snap, def, extra), open, setOpen }。
function mountAdvanced({ document, storage, rows, rowsByKey, onToggle = () => {} }) {
  const classic = isClassic(storage);
  const keyRows = classic ? CLASSIC_KEY_ROWS : KEY_ROWS;
  const advRows = classic ? CLASSIC_ADV_ROWS : ADV_ROWS;
  const keySet = new Set(keyRows);
  const labelText = classic ? '高级设置' : '更多设置';
  const wrap = document.createElement('div');
  wrap.className = 'lc-f1-adv';
  wrap.id = 'lc-f1-adv';
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'lc-f1-adv-toggle';
  toggle.id = 'lc-f1-adv-toggle';
  toggle.setAttribute('aria-controls', 'lc-f1-adv');
  toggle.innerHTML = `<span class="lc-f1-adv-label">${labelText}</span><span class="lc-f1-adv-chev" aria-hidden="true"></span><span class="lc-f1-adv-sum" id="lc-f1-adv-sum"></span>`;
  const sum = toggle.querySelector('.lc-f1-adv-sum');
  // 顺序：关键行在前，然后开关，然后高级容器（高级行保持原来的相对顺序）。
  for (const key of keyRows) if (rowsByKey[key]) rows.append(rowsByKey[key]);
  rows.append(toggle, wrap);
  for (const key of advRows) if (rowsByKey[key]) wrap.append(rowsByKey[key]);
  let open = readOpen(storage);
  // 本地存储写不进去时，本次运行一直用内存里的展开状态（不再被重画时读到的旧值盖掉，审查 P1-3）。
  let memoryOnly = false;
  let last = { snap: null, def: null, extra: {} };

  // 把每个高级行放到该在的位置：要提到关键区的放在开关前，其余按原顺序留在折叠区。只在位置不对时挪节点。
  function place(promoted) {
    for (const key of advRows) {
      const r = rowsByKey[key];
      if (r && promoted.has(key) && r.parentElement !== rows) toggle.before(r);
    }
    const want = advRows.filter(key => rowsByKey[key] && !promoted.has(key)).map(key => rowsByKey[key]);
    const have = [...wrap.children];
    if (want.length !== have.length || want.some((r, i) => have[i] !== r)) for (const r of want) wrap.append(r);
  }
  function paint(snap, def, extra = {}) {
    last = { snap, def, extra };
    // 每次重画都按本地记录走（同一台机器上次展开就展开；读不到按收起）。
    if (!memoryOnly) open = readOpen(storage);
    const promoted = promotedRows({ open, snap, prompt: extra.prompt });
    if (extra.exampleDraft) promoted.add('prompt');
    place(promoted);
    // 折叠区里一行都不显示（如 PowerShell）就不出开关。
    const anyAdv = !!snap && advRows.some(key => rowsByKey[key] && !promoted.has(key) && !rowsByKey[key].hidden);
    toggle.hidden = !anyAdv;
    wrap.hidden = !anyAdv || !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.classList.toggle('open', open);
    const items = open ? [] : changedItems(snap, def, extra).filter(i => !promoted.has(i.key) && !keySet.has(i.key));
    const text = items.length ? '已改：' + items.map(i => i.text).join(' · ') : '';
    if (sum.textContent !== text) sum.textContent = text;
    toggle.title = open ? `收起${labelText}` : (text || (classic ? '展开：任务模式、思考深度、运行方式、权限、MCP、初始指令等' : '展开：任务模式、运行方式、权限、MCP、账号与初始指令等'));
    toggle.dataset.changed = String(items.length);
  }
  function setOpen(next) {
    open = !!next;
    if (!writeOpen(storage, open)) memoryOnly = true;
    paint(last.snap, last.def, last.extra);
    onToggle(open);
  }
  toggle.addEventListener('click', () => setOpen(!open));
  return { paint, setOpen, toggle, wrap, get open() { return open; } };
}

module.exports = { OPEN_KEY, CLASSIC_KEY, KEY_ROWS, ADV_ROWS, CLASSIC_KEY_ROWS, CLASSIC_ADV_ROWS, isClassic, changedItems, wherePlacement, promotedRows, readOpen, writeOpen, mountAdvanced };
