'use strict';
// 启动中心「负责人」下拉（来源 22dff5bd、deda1cae）：新建会话时可以挂到某位负责人名下，作为该负责人团队的成员（team:attach-member）。
// 默认「无（独立会话）」；从侧栏右键负责人「创建子会话…」进来时自动选中该负责人。选项是现有负责人，按最近活动排序（team:lead-options）。
// 选了负责人时多一个可选的「任务」输入：写了就随组队说明一起发给新会话，也写进给负责人的通知。
// 成员后端跟随 R58b 放开（2026-11-29）：能挂的后端由主进程按招人计划同一份判定给出（team:member-kinds），这里不另写白名单；
// 选了负责人时，当前选项不能当成员就自动切到 CodeAgent，不能当成员的 AI 选项置灰，下拉旁写一行说明；取消负责人后恢复，不让建好了才报错。
// 负责人本身仍只能是 CodeAgent（team:lead-options 只列 CodeAgent 负责人）。

const NONE = '';
// 成员后端 → 启动中心选项：CodeAgent-Lite 建出来的也是 CodeAgent 会话；DSH 的启动选项写作 deepseek。
const BUTTON_KINDS = Object.freeze({ codeagent: ['codeagent', 'codeagent-lite'], 'deepseek-acp': ['deepseek'] });
const FALLBACK = [{ kind: 'codeagent', label: 'CodeAgent' }];
// 页脚说明要短（不挤负责人下拉）：只一种时点名，多种时报个数，悬停看全名单；置灰的选项本身就说明了哪些不行。
const lockNote = labels => (labels.length > 1 ? `组队成员可用 ${labels.length} 种 AI` : '组队只支持 CodeAgent');
const lockTip = labels => `选了负责人时只能建 ${labels.join('、')} 会话（其他后端还不能当组队成员）；负责人选「无」即可恢复`;

function createLaunchLeadPicker({ document, ipcRenderer, notify = () => {} }) {
  if (!document) throw new Error('lead picker requires document');
  let options = [];
  let memberKinds = FALLBACK;
  const teamKinds = () => new Set(memberKinds.flatMap(k => BUTTON_KINDS[k.kind] || [k.kind]));
  const labels = () => memberKinds.map(k => k.label);
  let wanted = NONE;      // 打开时要预选的负责人（右键进来的那位）
  let loadSeq = 0;
  let section = null, select = null, taskInput = null;
  const HINT_OFF = '选了负责人，新会话作为成员挂到它的团队下，并收到怎么汇报、交付的说明';

  // 放在页脚「取消 / 创建会话」左边，不增加启动中心的高度。
  function mount() {
    if (section && section.isConnected) return true;
    const footer = document.querySelector('#launch-center-session-panel .session-create-footer');
    if (!footer || !footer.lastElementChild) return false;
    section = document.createElement('div');
    section.className = 'session-lead-inline';
    section.id = 'new-session-lead-section';
    section.innerHTML = '<label for="new-session-lead">负责人</label><select id="new-session-lead" aria-describedby="new-session-lead-section"></select>'
      + '<input type="text" id="new-session-lead-task" maxlength="4000" aria-label="子会话任务（可选）" placeholder="任务（可选，随组队说明发给它）" hidden>'
      + '<span class="session-lead-note" id="new-session-lead-note" role="status" hidden></span>';
    footer.insertBefore(section, footer.lastElementChild);
    select = section.querySelector('#new-session-lead');
    taskInput = section.querySelector('#new-session-lead-task');
    select.addEventListener('change', () => { wanted = select.value; paint(); });
    return true;
  }

  // 「名字（N 名成员）」整句一个词条，英文界面能整句翻译。
  const label = o => (o.members ? `${o.title}（${o.members} 名成员）` : o.title);

  function paint() {
    if (!mount()) return;
    const known = options.some(o => o.sid === wanted);
    // 右键进来的负责人还没出现在清单里（刚成为负责人、清单还没刷新）：先放一个占位，选中它。
    const rows = known || wanted === NONE ? options : [{ sid: wanted, title: '所选负责人', members: 0 }].concat(options);
    select.replaceChildren(...[{ sid: NONE }].concat(rows).map(o => {
      const opt = document.createElement('option');
      opt.value = o.sid;
      opt.textContent = o.sid === NONE ? '无（独立会话）' : label(o);
      return opt;
    }));
    select.value = wanted;
    const on = select.value !== NONE;
    taskInput.hidden = !on;
    section.classList.toggle('active', on);
    // 没有任何负责人时整块不显示，普通用户看不到多余的控件。
    section.hidden = !rows.length;
    lockKinds(on);
    const chosen = rows.find(o => o.sid === select.value);
    section.title = on
      ? `新会话会作为「${chosen?.title || '负责人'}」的成员；Hub 通知负责人，并给它发组队说明（怎么汇报、交付）。不占同时干活的名额。`
      : HINT_OFF;
  }

  // 选了负责人：当前不是 CodeAgent 就切过去（点 CodeAgent 选项，走启动中心自己的切换流程），其他 AI 选项置灰；取消后恢复。
  // 只恢复自己置灰的那些（data-lead-locked），不动别的逻辑设的状态。
  function lockKinds(on) {
    const menu = document.getElementById('new-session-menu') || document;
    const buttons = [...menu.querySelectorAll('.new-session-option[data-kind]')];
    const note = section && section.querySelector('#new-session-lead-note');
    const TEAM_KINDS = teamKinds(), tip = lockTip(labels());
    const unlock = b => { b.disabled = false; b.removeAttribute('aria-disabled'); delete b.dataset.leadLocked; if (b.dataset.leadTitle !== undefined) { b.title = b.dataset.leadTitle; delete b.dataset.leadTitle; } };
    if (!on) {
      for (const b of buttons) if (b.dataset.leadLocked) unlock(b);
      if (note) note.hidden = true;
      return;
    }
    const selected = buttons.find(b => b.classList.contains('selected'));
    const target = buttons.find(b => b.dataset.kind === 'codeagent') || buttons.find(b => TEAM_KINDS.has(b.dataset.kind));
    const switched = !!(target && !(selected && TEAM_KINDS.has(selected.dataset.kind)));
    if (switched) target.click();
    // 每次都按当前名单重算：右键「创建子会话…」进来时先按兜底名单（只 CodeAgent）同步锁上，
    // 异步拿到 team:member-kinds 后再画一次——名单里新放开的要解锁，仍不能用的要换成新提示（审查 m11 阻断 1）。
    for (const b of buttons) {
      if (TEAM_KINDS.has(b.dataset.kind)) { if (b.dataset.leadLocked) unlock(b); continue; }
      if (!b.dataset.leadLocked) { b.dataset.leadLocked = '1'; b.dataset.leadTitle = b.title || ''; }
      b.title = tip;
      b.disabled = true; b.setAttribute('aria-disabled', 'true');
    }
    if (note) { note.textContent = lockNote(labels()); note.title = tip; note.hidden = false; }
  }

  async function refresh() {
    const seq = ++loadSeq;
    try {
      const [result, kinds] = await Promise.all([ipcRenderer.invoke('team:lead-options'),
        Promise.resolve(ipcRenderer.invoke('team:member-kinds')).catch(() => null)]);
      if (seq !== loadSeq) return;
      options = result?.ok && Array.isArray(result.result) ? result.result.filter(o => o && o.sid) : [];
      const listed = kinds?.ok && Array.isArray(kinds.result) ? kinds.result.filter(k => k && typeof k.kind === 'string') : [];
      memberKinds = listed.length ? listed : FALLBACK;
    } catch { if (seq === loadSeq) options = []; }
    paint();
  }

  // 每次打开启动中心调用：leadSid 来自右键「创建子会话…」，普通打开为空 → 默认独立会话。
  function reset(leadSid = NONE) {
    wanted = typeof leadSid === 'string' ? leadSid : NONE;
    if (mount()) { taskInput.value = ''; paint(); }
    return refresh();
  }

  // 点「创建会话」那一刻的选择（之后创建要等几秒，期间改下拉不影响这一次）。
  function selection() {
    if (!mount() || select.value === NONE) return null;
    return { leadSid: select.value, task: taskInput.value.trim() };
  }

  // 选了负责人时建会话要带的参数：和招人计划建成员同一套（main/team/service.js 建成员处的 hubTeamMember、memberGuard），
  // 这样首轮就是成员：系统提示不带组队指路、CodeAgent/Claude Code 挂上成员守卫、DSH 拿到组队身份并不进共享卡片进程（审查 m11 阻断 2）。
  const memberCreateOpts = chosen => (chosen ? { hubTeamMember: true, memberGuard: true } : {});

  // 会话建好后调用：挂到所选负责人名下。失败不影响已建好的会话，只提示原因。
  // stillCurrent：建这个会话的那一次窗口还在不在（启动中心传窗口代次核对）。挂接要等，期间用户可能关窗又打开了新的一次、
  // 预选了别的负责人：挂完再核对，换过就不清预选，留给新窗口（2026-12-14 复审第 1 项补充）。
  async function attach(session, chosen = selection(), { stillCurrent = () => true } = {}) {
    if (!chosen || !session?.id) return null;
    // 起个看得懂的名字：有任务用任务，没任务用「负责人 · 子会话」。否则自动标题会拿第一条消息（组队说明）起名。
    const leadRow = options.find(o => o.sid === chosen.leadSid);
    const title = chosen.task ? chosen.task.replace(/\s+/g, ' ').slice(0, 24) : `${String(leadRow?.title || '负责人').slice(0, 14)} · 子会话`;
    try {
      const result = await ipcRenderer.invoke('team:attach-member', { leadSid: chosen.leadSid, sessionId: session.id, task: chosen.task, title });
      if (!result?.ok) throw new Error(result?.error || '挂到负责人失败');
      if (stillCurrent()) wanted = NONE;
      await ipcRenderer.invoke('rename-session', { sessionId: session.id, title, userRenamed: false }).catch(() => {});
      return result.result;
    } catch (error) {
      notify(`会话已建好，但没能挂到负责人下面：${error && error.message ? error.message : String(error)}`, 'error');
      return null;
    }
  }

  // 启动中心关掉时放开置灰（群聊等别的入口也用这些选项）；保留草稿重开时按当前选择再锁回去。
  const win = document.defaultView;
  win?.addEventListener?.('launch-center:closed', () => lockKinds(false));
  win?.addEventListener?.('launch-center:session-opened', () => { if (section && select && select.value !== NONE) lockKinds(true); });

  return { reset, refresh, selection, attach, mount, memberCreateOpts, unlock: () => lockKinds(false) };
}

module.exports = { createLaunchLeadPicker };
