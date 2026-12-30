'use strict';
const { t } = require('../core/i18n');

// 复用启动中心的初始指令；示例只填入可编辑草稿。无额外自动发送入口。
const examples = [
  { key: 'team', title: '小队协作', note: '两名成员分工，左栏可看各自进度',
    text: '请组一个两人小队，只读梳理当前项目。一个成员查启动入口、工作目录和启动命令，另一个查测试入口、前置条件和最小用例。你对照仓库文件核实，给我一份标明文件位置的上手指南。分清实际验证过和还没运行的步骤。' },
  { key: 'peer', title: '独立复核', note: '请另一模型看一段改动，结果回到当前会话',
    text: '请只读检查当前项目最近一次提交。先独立判断，再把这次改动的目的和必要的脱敏片段交给当前来源的另一款模型做一次书面复核，不新开侧栏会话。核对实际作答型号，没有不同模型就说明。汇总双方发现的风险、位置和复现步骤，分清证据和推测，不修改文件。' },
];
function available(snap) {
  const company = ['claude', 'codex', 'deepseek-acp'].includes(snap?.kind) &&
    ['company', 'gateway'].includes(snap.companyPick?.source);
  return !!snap && (snap.kind === 'codeagent' || company) &&
    !snap.companySourceUnsupported && !snap.remote && snap.taskMode !== 'native' && snap.permission !== 'plan' && !snap.leadSid && !snap.guard;
}

function mount({ el, trigger, pop, field, snapshot, open, close, expand }) {
  const note = el('div', 'lc-f1-pop-note', { 'aria-live': 'polite' });
  pop.append(note);
  const refresh = (snap = snapshot()) => {
    trigger.hidden = !available(snap);
    trigger.disabled = !!snap?.submitting;
    if (trigger.hidden && !pop.hidden) close();
    if (!pop.hidden) {
      const text = field.value ? '已保留你的草稿。请先清空初始指令，或继续编辑。' : '选一条填入初始指令，启动后才会发送。';
      if (note.textContent !== t(text)) note.textContent = t(text);
      for (const button of pop.querySelectorAll('button')) button.disabled = !!field.value || trigger.disabled;
    }
  };
  trigger.setAttribute('aria-controls', pop.id);
  trigger.addEventListener('click', () => {
    if (!available(snapshot())) return;
    open();
    refresh();
    if (!pop.hidden) pop.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
  });
  for (const example of examples) {
    const b = el('button', 'lc-f1-pop-link', { type: 'button' });
    b.dataset.example = example.key;
    const caption = el('strong'), detail = el('small');
    caption.textContent = t(example.title);
    detail.textContent = t(example.note);
    b.append(caption, detail);
    b.addEventListener('click', () => {
      const snap = snapshot();
      if (!available(snap) || snap.submitting || pop.hidden || field.value) return refresh();
      close();
      expand();
      field.value = t(example.text);
      field.dispatchEvent(new field.ownerDocument.defaultView.Event('input', { bubbles: true }));
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
      field.scrollIntoView({ block: 'nearest' });
    });
    pop.append(b);
  }
  return refresh;
}
module.exports = { examples, available, mount };
