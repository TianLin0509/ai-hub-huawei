'use strict';
// E7（2026-12-11）起群聊不再有只读的讨论群，主进程不再发 groupchat-member-readonly-blocked，这个横幅已不会出现；
// 留着只为兼容旧单测与界面接线，后续整理群面板时一并删除。

// 讨论群只读成员被拦时的群面板提示（负责人 #1036，同事反馈：成员显示「完全放开」却被拦，用户不知道为什么、怎么办）。
// 讨论群（非开发群）的 CodeAgent 卡片成员默认只读，这是有意的安全设计、默认不改；这里只负责把原因说清、给出一键出路。
// 状态记在群面板横幅的 entry 里（重绘、切走切回都不丢）：
//   idle（刚被拦）→ working（放开并重启中）→ done（已生效）/ pending（已放开，但这一轮没说完、暂时重启不了：按钮「重启生效」再试）/ failed（没放开：按钮「重试」）。
// 固定入口另有成员「详细配置 · 运行与权限」里的「在讨论群里允许改文件与运行命令」开关（同一个 meeting-member:set-writable）。

const ACTION = name => `让 ${name} 可写`;

function message(name) {
  return `${name} 想改文件被拦下了：这是讨论群，成员只读（安全默认，和它显示的权限档无关）。要让它改文件、跑命令，点「${ACTION(name)}」——会重启这位成员，对话记录保留；也可以在它的「详细配置」里勾选，或改用开发群。`;
}

const TITLES = { idle: '成员只读', working: '成员只读', done: '已放开', pending: '已放开，待重启', failed: '没放开' };

function bannerHtml(entry, escapeHtml) {
  const name = entry.name || '这位成员';
  const phase = entry.phase || 'idle';
  const text = phase === 'idle' || phase === 'working' ? message(name) : entry.note || '';
  const label = phase === 'working' ? `正在放开并重启 ${name}…` : phase === 'pending' ? '重启生效' : phase === 'failed' ? '重试' : ACTION(name);
  const button = phase === 'done' ? ''
    : `<button class="mr-gc-soft-alert-action" data-gc-banner-readonly-writable="${escapeHtml(entry.sid || '')}"${phase === 'working' ? ' disabled' : ''}>${escapeHtml(label)}</button>`;
  return `
      <div class="mr-gc-soft-alert-msg">
        <strong>${escapeHtml(TITLES[phase] || TITLES.idle)}</strong>
        <span class="mr-gc-soft-alert-hint">${escapeHtml(text)}</span>
      </div>${button}
      <button class="mr-gc-soft-alert-close" data-gc-banner-close="1" title="关闭提示">×</button>`;
}

// 横幅样式：失败标红，待重启、刚被拦标黄，已生效不加警示。
function bannerClass(phase) { return phase === 'failed' ? 'urgent' : phase === 'done' ? '' : 'warn'; }

// 主进程 meeting-member:set-writable 的结果 → 横幅下一状态。设好了但没重启成（needsRestart）不算完成：保留按钮再试（复核 d6be230b3 P1-1）。
function resultPatch(result, name, now = Date.now()) {
  if (!result || result.ok === false) return { phase: 'failed', note: `没能让 ${name} 可写：${result?.message || '主进程没有回应'}。可以点「重试」。` };
  if (result.needsRestart) return { phase: 'pending', note: result.note || `已让 ${name} 可写，但还没重启。等它这一轮说完，点「重启生效」。` };
  return { phase: 'done', doneAt: now, note: result.note || `已让 ${name} 可写。` };
}

// 「已放开」只护住刚生效的这几秒（重启前旧进程迟到的拦截不该把它顶掉）。
// 过了这几秒这一位又被拦，说明它已经改回只读了（例如用户在详细配置里取消了「可写」），新的拦截提示要顶掉旧的「已放开」，
// 不然横幅一直写着「已放开」，用户以为还能写（负责人 #1171，真机 ROKR 第 ⑤ 步）。
const DONE_HOLD_MS = 5000;

// 别的成员的横幅正在放开并重启时，新的拦截提示不顶掉它（否则那一位的结果回来时没地方显示，复核 d6be230b3 P2-4）。
// 同一位「已放开，待重启」不顶掉（重启前还会被拦，是预期的）；同一位「已放开」超过 DONE_HOLD_MS 再被拦就换回「成员只读」。
function canReplace(current, sid, now = Date.now()) {
  if (!current || current.kind !== 'readonly') return true;
  if (current.phase === 'working') return false;
  if (current.sid === sid && current.phase === 'pending') return false;
  if (current.sid === sid && current.phase === 'done') return now - (Number(current.doneAt) || 0) >= DONE_HOLD_MS;
  return true;
}

module.exports = { ACTION, message, bannerHtml, bannerClass, resultPatch, canReplace, DONE_HOLD_MS };
