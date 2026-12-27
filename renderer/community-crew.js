'use strict';
// 社区 › 我的团队（2026-11-28，2026-12-03 升级为工作区优先 + 多轮线程 + 规则与安全四卡）：
// 黄区局域网内成员按 IP:端口 互连，顶部可折叠小屋条承载桌宠状态与公告，主区聚焦「待我处理 / 来信 / 分享 / 成员 / 规则」。
// 所有交流双方完全可见；通信与加密都在主进程（community-crew:*）。
const { createScene, petSrc, esc } = require('./community-scene');
const { hasPendingEdits } = require('./community-editing');

const SPOTS = [[14, 92], [26, 86], [74, 86], [86, 92], [38, 94], [62, 94], [20, 82], [80, 82], [32, 90], [68, 90], [10, 86], [90, 86]];
const INTENT = { ask: '查口径', progress: '问进度', review: '请评审', task: '委托跑活', person: '人员评价' };
const INTENT_EXAMPLE = {
  ask: '例：这个参数现网用多少？接口怎么调用？',
  progress: '例：本周需求做到哪了？什么时候能联调？',
  review: '例：帮我看看这个方案 / PR 有没有边界坑？',
  task: '例：帮我跑一组仿真 / 帮我改下脚本（默认先提醒确认）',
  person: '例：评价某同事表现、考评或绩效（永不自动外发）',
};
const RULE = { auto: '自动直接答', draft: '起草等我确认', reject: '拒绝' };
const GUARD_REASON = { secret: '疑似凭据/密钥', hr: '人事敏感词', money: '资金转账词', inject: '提示词注入', custom: '自定义敏感词' };
const ST = { on: '在线', busy: '专注中', away: '离开' };
const size = n => { n = Number(n) || 0; return n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(1) + ' GB' : n >= 1024 ** 2 ? (n / 1024 ** 2).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; };
const clock = at => { const d = new Date(at); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const daysLeft = (exp, now = Date.now()) => Math.max(0, Math.ceil((exp - now) / 86400000));

const MODEL_ERR = {
  policy: '当前所选后端被公司版策略拦下，请在「设置 → 模型与账号 → 日常功能」中改用 CodeAgent：',
  timeout: '模型回答超时，暂时没有草稿，请直接回复：',
  missing: '未找到可用的模型命令行，暂时没有草稿，请直接回复：',
  failed: '模型调用未成功，暂时没有草稿，请直接回复：',
};
const draftNote = it => (it.guardHit === 'custom'
  ? '来信或拟答命中自定义敏感词安全检查，已转为人工确认，请检查后再寄出：'
  : it.guardHit && it.draft
    ? '自动回复命中安全检查（疑似凭据或敏感内容），已转为人工确认，请检查修改后再寄出：'
    : it.guardHit
      ? '来信命中安全检查，已转为人工确认，请直接手写回复：'
      : it.autoCapHit
        ? '该对话已连续自动代答 3 轮，为防跑偏已转为人工确认，请本人接手回复：'
        : it.status === 'answering'
          ? '接待 agent 正在生成回复，请稍候（也可以直接手写抢先回复）：'
          : it.draft
            ? '接待 agent 起草了一份，改好再寄出：'
            : (it.modelErr && Object.hasOwn(MODEL_ERR, it.modelErr) ? MODEL_ERR[it.modelErr] : '还没有草稿（没有可用模型时只能你来写）：'));

// 我发出的提问：对方那边处理到哪一步（来自对方名片里的回执）。
const STEP = {
  drafting: ['wait', '对方的 agent 正在起草'], queued: ['wait', '对方排队处理中'], answering: ['wait', '对方的 agent 正在作答'],
  wait: ['wait', '对方已收到，等对方确认回信'], recv: ['in', '对方已收到'], rejected: ['no', '对方按规则不回答'],
  ignored: ['done', '对方选择不回'], expired: ['done', '已过期'], auto: ['auto', '对方已自动答，回信在路上'], sent: ['auto', '对方已回，回信在路上'],
};
function deliveryPill(i) {
  const d = i.delivery;
  if (!d || !d.total) return '';
  if (i.type === 'ask' && !i.answer) {
    const st = Object.hasOwn(STEP, d.step) ? STEP[d.step] : null;
    return st ? `<span class="cc-pill ${st[0]}">${st[1]}</span>` : '<span class="cc-pill in" title="消息放在你自己电脑的信箱里，由对方来取：他读到之前请保持开机">已发出，尚无回执</span>';
  }
  if (i.type === 'ask') return '';
  return d.read >= d.total ? `<span class="cc-pill done">${d.total > 1 ? '全部已收到' : '对方已收到'}</span>` : d.read ? `<span class="cc-pill in">已收到 ${d.read}/${d.total}</span>` : '<span class="cc-pill in" title="消息放在你自己电脑的信箱里，由对方来取：他读到之前请保持开机">已发出，尚无回执</span>';
}
// 版本号：对比两段数字；对方比我旧时提示（回执、起草状态、多轮线程等新功能要对方也更新才看得到）。
const verCmp = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let k = 0; k < Math.max(x.length, y.length); k++) { const d = (x[k] || 0) - (y[k] || 0); if (d) return d; } return 0; };
const nudgeBtn = m => ` <button class="cc-btn ghost" data-cc="nudge" data-id="${esc(m.id)}">提醒他更新</button>`;
function verTag(m, mine) {
  if (m.me) return m.ver ? ` · <span data-i18n-skip>AI HUB v${esc(m.ver)}</span>` : '';
  if (m.ver) {
    const d = mine ? verCmp(m.ver, mine) : 0;
    return ` · <span data-i18n-skip>AI HUB v${esc(m.ver)}</span>${d < 0 ? ' <span class="cc-pill in">比你旧</span>' + nudgeBtn(m)
      : d > 0 ? ' <span class="cc-pill wait">比你新</span> <button class="cc-btn ghost" data-cc="selfupdate">我去更新</button>' : ''}`;
  }
  return m.seenAt ? ' · <span class="cc-pill in">旧版，看不到版本号</span>' + nudgeBtn(m) : '';
}
function capTag(m) {
  if (!m || m.me) return '';
  if (Array.isArray(m.caps)) {
    if (m.caps.includes('task1')) return ' <span class="cc-pill auto">支持多轮·委托</span>';
    return m.caps.includes('thread1')
      ? ' <span class="cc-pill auto">支持多轮</span>'
      : ' <span class="cc-pill done">旧版单轮</span>';
  }
  return '';
}
function reachTip(m, http = false) {
  if (m.me || !m.reach) return '';
  if (m.reach === 'unknown-me') {
    if (http) {
      return '<div class="cc-err">对方名单里还没有你，最常见原因是本机防火墙挡住了团队端口导致对方连不上你。请先放行本机端口再点立即刷新；仍不行再请对方重发邀请。'
        + ' <button class="cc-btn" data-cc="firewall">一键放行端口（需管理员确认）</button> <button class="cc-btn ghost" data-cc="pollnow">立即刷新</button></div>';
    }
    return '<div class="cc-err">他那边的名单里还没有你，你发的消息他看不到。请他打开社区页等半分钟；还不行就请他在「成员」里重新生成邀请发给你，你再加入一次。</div>';
  }
  if (http) {
    return '<div class="cc-err">你几分钟前发的消息他一直没收到：多半是你这台电脑的防火墙挡住了团队端口，他连不上你的信箱。'
      + ' <button class="cc-btn" data-cc="firewall">一键放行端口（需管理员确认）</button></div>';
  }
  return '<div class="cc-err">你几分钟前发的消息他一直没收到：多半是你这台电脑的防火墙挡住了文件共享（445），他读不到你的信箱。'
    + ' <button class="cc-btn" data-cc="firewall">一键放行（需管理员确认）</button></div>';
}
function nudgeText(m, mine) {
  let page = '';
  try { page = require('../core/app-update/openx-config').downloadPage || ''; } catch { /* 公开版没有内源配置 */ }
  return `@${m.nick} 你的 AI HUB 版本较旧（${m.ver ? 'v' + m.ver : '5.6.148 之前'}），团队里的回执、版本号等新功能你那边看不到。请点 AI HUB 的「检查更新」${page ? '；更新不了就打开 ' + page + ' 下载最新完整安装包' : ''}。${mine ? '（我这边是 v' + mine + '）' : ''}`;
}
const ago = (at, now = Date.now()) => { const s = Math.max(0, Math.round((now - at) / 1000)); if (s < 60) return `${s} 秒前`; if (s < 3600) return `${Math.round(s / 60)} 分钟前`; return `${Math.round(s / 3600)} 小时前`; };

function statusPill(i) {
  const s = i.status;
  if (i.mine && i.type === 'ask' && !i.answer && i.delivery && s === 'sent') return deliveryPill(i);
  if (s === 'queued') return '<span class="cc-pill wait">排队处理中</span>';
  if (s === 'answering') return '<span class="cc-pill wait">正在作答…</span>';
  if (s === 'auto') return i.needOwner ? '<span class="cc-pill wait">建议本人补充</span>' : '<span class="cc-pill auto">已自动答</span>';
  if (s === 'sent') {
    if (!i.mine) return '<span class="cc-pill done">你已回复</span>';
    if (i.answer && i.answer.status === 'rejected') return '<span class="cc-pill no">对方按规则不答</span>';
    return i.answer ? '<span class="cc-pill auto">已回信</span>' : '<span class="cc-pill in">等对方回</span>';
  }
  if (s === 'wait') return '<span class="cc-pill wait">等你确认</span>';
  if (s === 'rejected') return '<span class="cc-pill no">已拒绝</span>';
  if (s === 'ignored') return '<span class="cc-pill done">已忽略</span>';
  if (s === 'expired') return '<span class="cc-pill done">已过期</span>';
  return '';
}

function taskStatusPill(t) {
  const st = t && t.mine && !['done', 'declined', 'failed', 'cancelled'].includes(t.status) && t.peerStatus ? t.peerStatus : (t && t.status);
  if (st === 'pending') return t && t.mine ? '<span class="cc-pill in">等对方审批</span>' : '<span class="cc-pill wait">待你审批</span>';
  if (st === 'accepted') return '<span class="cc-pill wait">已同意，启动中</span>';
  if (st === 'running') return t && t.mine ? '<span class="cc-pill wait">对方执行中</span>' : '<span class="cc-pill wait">本地会话执行中</span>';
  if (st === 'review') return t && t.mine ? '<span class="cc-pill wait">等对方审阅回传</span>' : '<span class="cc-pill wait">待你审阅回传</span>';
  if (st === 'interrupted') return '<span class="cc-pill no">执行已中断</span>';
  if (st === 'done') return '<span class="cc-pill auto">已完成</span>';
  if (st === 'declined') return '<span class="cc-pill no">已婉拒</span>';
  if (st === 'failed') return '<span class="cc-pill no">未完成</span>';
  if (st === 'cancelled') return '<span class="cc-pill done">已撤回</span>';
  return '';
}

function crewUnread(c) {
  if (!c) return 0;
  const mail = (c.items || []).filter(i => i.type === 'ask' && !i.mine && (i.status === 'wait' || i.needOwner)).length;
  const pending = (c.pendingPeers || []).length;
  const tasks = (c.tasks || []).filter(t => !t.mine && ['pending', 'review', 'interrupted'].includes(t.status)).length;
  return mail + pending + tasks;
}

// 按 thread || id 把来信聚合成多轮对话线程，兼容无根（更早记录已归档）与多条回复（桌宠代答 + 本人补充）。
function buildThreads(items, meId) {
  const list = Array.isArray(items) ? items : [];
  const asks = list.filter(i => i && i.type === 'ask');
  const answersByAsk = new Map();
  for (const i of list) {
    if (i && i.type === 'answer' && i.ref) {
      let arr = answersByAsk.get(i.ref);
      if (!arr) { arr = []; answersByAsk.set(i.ref, arr); }
      arr.push(i);
    }
  }
  for (const arr of answersByAsk.values()) arr.sort((a, b) => (a.at || 0) - (b.at || 0));
  const groups = new Map();
  for (const a of asks) {
    const tid = a.thread || a.id;
    let g = groups.get(tid);
    if (!g) { g = { id: tid, asks: [], orphan: false }; groups.set(tid, g); }
    g.asks.push(a);
  }
  const threads = [];
  for (const g of groups.values()) {
    g.asks.sort((a, b) => (a.at || 0) - (b.at || 0));
    g.orphan = !g.asks.some(a => a.id === g.id);
    const entries = g.asks.map(a => {
      const explicit = answersByAsk.get(a.id) || [];
      let answers = explicit.map(x => ({
        id: x.id, text: x.text, status: x.status || 'auto', at: x.at, from: x.from,
        ...(Array.isArray(x.sources) && x.sources.length ? { sources: x.sources } : {}),
      }));
      if (!answers.length) {
        const legacy = a.mine ? a.answer : a.reply;
        if (legacy && legacy.text) {
          const st = a.mine ? (legacy.status || 'auto') : (a.status === 'sent' ? 'sent' : a.status === 'rejected' ? 'rejected' : 'auto');
          answers = [{ id: a.id + ':legacy', text: legacy.text, status: st, at: legacy.at || a.at, from: a.mine ? a.to : meId }];
        }
      }
      return { ask: a, answers };
    });
    const lastEntry = entries[entries.length - 1];
    const lastAsk = lastEntry.ask;
    const lastAns = lastEntry.answers[lastEntry.answers.length - 1] || null;
    const latestAt = Math.max(lastAsk.at || 0, lastAns ? (lastAns.at || 0) : 0);
    const partnerId = lastAsk.mine ? lastAsk.to : lastAsk.from;
    const hasPending = g.asks.some(a => !a.mine && (a.status === 'wait' || a.status === 'answering' || a.needOwner));
    threads.push({
      id: g.id,
      orphan: g.orphan,
      asks: g.asks,
      entries,
      head: g.asks[0],
      lastAsk,
      lastAns,
      latestAt,
      partnerId,
      hasPending,
    });
  }
  threads.sort((a, b) => b.latestAt - a.latestAt);
  return threads;
}

function activePresetOf(snap) {
  if (!snap) return '';
  const r = snap.rules || {};
  const auto = snap.autoReply !== false;
  if (auto && r.ask === 'auto' && r.progress === 'auto' && r.review === 'auto' && r.task === 'draft' && r.person === 'reject') return 'standard';
  if (!auto && r.ask === 'draft' && r.progress === 'draft' && r.review === 'draft' && r.task === 'draft' && r.person === 'reject') {
    return snap.me && snap.me.status === 'away' ? 'dnd' : 'confirm';
  }
  return '';
}

const LIVE_PATCH_SLOTS = ['task-head', 'task-alerts', 'task-ops'];

function renderTaskTodoCardHtml(t, {
  petUrl = '',
  fromNick = '同事',
  wsList = [],
  pickedCwd = '',
  pickedMode = 'readonly',
  guardOn = true,
  guardNote = '',
  directOpen = false,
  draftVal = '',
  touched = '0',
} = {}) {
  const isLocal = !!t.localResearch;
  const title = (t.task && t.task.title) || String(t.text || '').slice(0, 40);
  const proj = t.task && t.task.project ? `<span class="cc-pill done" data-i18n-skip>${esc(t.task.project)}</span>` : '';
  const cancelTip = t.cancelRequested ? '<div class="cc-err" style="margin-bottom:4px">对方已发起撤回委托，你可以选择停止执行或忽略。</div>' : '';
  const errTip = t.error ? `<div class="cc-err" style="margin-bottom:4px" data-i18n-skip>${esc(t.error)}</div>` : '';
  const unconfTip = t.unconfirmedNote ? `<div class="cc-note" style="margin-bottom:4px" data-i18n-skip>${esc(t.unconfirmedNote)}</div>` : '';

  if (t.status === 'pending' || t.status === 'interrupted') {
    const wsOpts = wsList.map(w => `<option value="${esc(w.path)}"${w.path === pickedCwd ? ' selected' : ''} data-i18n-skip>${esc(w.name)} (${esc(w.path)})</option>`).join('');
    const customOpt = pickedCwd && !wsList.some(w => w.path === pickedCwd) ? `<option value="${esc(pickedCwd)}" selected data-i18n-skip>${esc(pickedCwd)}</option>` : '';
    return `<div class="cc-todo-card ${t.status === 'interrupted' ? 'danger' : 'warn'}" data-edit-scope="task:${esc(t.id)}">
      <div class="cc-todo-head" data-slot="task-head"><img src="${petUrl}" alt=""><b data-i18n-skip>${esc(fromNick)}</b><span>${isLocal ? '本地只读调研' : '委托任务'}</span> ${taskStatusPill(t)} ${proj}<span class="cc-note" style="margin-left:auto">${clock(t.at)}</span></div>
      <div style="font-weight:600;margin-bottom:4px" data-i18n-skip>${esc(title)}</div>
      <div class="cc-todo-q" data-i18n-skip>${esc(t.text)}</div>
      <div data-slot="task-alerts">${cancelTip}${errTip}</div>
      <div class="cc-task-cfg">
        <div class="cc-task-row"><span>工作目录</span><select class="cc-in" data-task-cwd="${esc(t.id)}" style="flex:1"><option value="">请选择项目工作目录…</option>${customOpt}${wsOpts}</select><button class="cc-btn" data-cc="picktaskcwd" data-id="${esc(t.id)}">选目录</button></div>
        <div class="cc-task-row"><span>执行权限</span><select class="cc-in" data-task-mode="${esc(t.id)}"><option value="readonly"${pickedMode !== 'edit' ? ' selected' : ''}>只读调研（推荐，不改文件）</option><option value="edit"${pickedMode === 'edit' ? ' selected' : ''}>允许修改工作区文件</option></select>
          <label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer"><input type="checkbox" data-task-guard="${esc(t.id)}"${guardOn ? ' checked' : ''}><span>工作区写入守卫</span></label></div>
        <div class="cc-note" data-i18n-skip>${esc(guardNote)}</div>
      </div>
      <div class="cc-ops" data-slot="task-ops">
        <button class="cc-btn pri" data-cc="approvetask" data-id="${esc(t.id)}">${t.status === 'interrupted' ? '重新启动本地会话' : '同意并启动本地会话'}</button>
        ${t.sessionId && !t.sessionClosed ? `<button class="cc-btn" data-cc="opentasksession" data-id="${esc(t.id)}">打开原会话</button>` : ''}
        <button class="cc-btn" data-cc="toggledirecttask" data-id="${esc(t.id)}">直接手写回传</button>
        ${isLocal
          ? `<button class="cc-btn ghost" data-cc="declinetask" data-id="${esc(t.id)}">取消调研</button>`
          : (t.status === 'interrupted'
            ? `<button class="cc-btn ghost" data-cc="failtask" data-id="${esc(t.id)}">通知对方未完成</button>`
            : `<button class="cc-btn ghost" data-cc="declinetask" data-id="${esc(t.id)}">婉拒</button>`)}
      </div>
      ${directOpen ? `<div class="cc-draft" style="margin-top:6px"><textarea class="cc-in" data-slot="taskdraft" data-task-id="${esc(t.id)}" data-touched="${touched}" placeholder="不拉会话，直接写结论回传给同事…">${esc(draftVal)}</textarea>
        <div class="cc-ops"><button class="cc-btn pri" data-cc="directtasksend" data-id="${esc(t.id)}">直接回传</button></div></div>` : ''}
    </div>`;
  }

  if (t.status === 'accepted' || t.status === 'running') {
    return `<div class="cc-todo-card" data-edit-scope="task:${esc(t.id)}">
      <div class="cc-todo-head" data-slot="task-head"><img src="${petUrl}" alt=""><b data-i18n-skip>${esc(fromNick)}</b><span>${isLocal ? '本地只读调研' : '委托任务'}</span> ${taskStatusPill(t)} ${proj}<span class="cc-note" style="margin-left:auto">${clock(t.at)}</span></div>
      <div style="font-weight:600;margin-bottom:4px" data-i18n-skip>${esc(title)}</div>
      ${t.cwd ? `<div class="cc-note" data-i18n-skip>工作区：${esc(t.cwd)}</div>` : ''}
      <div data-slot="task-alerts">${cancelTip}${unconfTip}</div>
      <div class="cc-ops" data-slot="task-ops">
        ${t.sessionId && !t.sessionClosed ? `<button class="cc-btn pri" data-cc="opentasksession" data-id="${esc(t.id)}">打开会话查看</button>` : ''}
        <button class="cc-btn" data-cc="stoptask" data-id="${esc(t.id)}">停止执行</button>
      </div></div>`;
  }

  // review 态：待本人审阅回传
  const freshBanner = t.freshDraft
    ? `<div class="cc-task-fresh"><span style="flex:1">检测到本地会话产出了新结论（已保留你手改的内容）</span><button class="cc-btn" data-cc="adoptfresh" data-id="${esc(t.id)}">替换为最新</button></div>`
    : '';
  return `<div class="cc-todo-card warn" data-edit-scope="task:${esc(t.id)}">
    <div class="cc-todo-head" data-slot="task-head"><img src="${petUrl}" alt=""><b data-i18n-skip>${esc(fromNick)}</b><span>${isLocal ? '本地调研待审阅' : '委托结果待审阅'}</span> ${taskStatusPill(t)} ${proj}<span class="cc-note" style="margin-left:auto">${clock(t.finishedAt || t.at)}</span></div>
    <div style="font-weight:600;margin-bottom:4px" data-i18n-skip>${esc(title)}</div>
    <div data-slot="task-alerts">${cancelTip}${errTip}${freshBanner}</div>
    <div class="cc-draft" style="margin:0;padding:4px 0 0;background:none">
      <div class="cc-note">请检查结论（回传前自动过凭据与敏感词检查，不会自动外发）：</div>
      <textarea class="cc-in" data-slot="taskdraft" data-task-id="${esc(t.id)}" data-touched="${touched}" style="min-height:90px" data-i18n-skip>${esc(draftVal)}</textarea>
      <div class="cc-ops" data-slot="task-ops">
        <button class="cc-btn pri" data-cc="sendtaskresult" data-id="${esc(t.id)}">${isLocal ? '确认回复原线程' : '确认回传给同事'}</button>
        <button class="cc-btn" data-cc="sharetaskfile" data-to="${esc(t.from)}">顺带加密分享产物</button>
        ${t.sessionId && !t.sessionClosed ? `<button class="cc-btn ghost" data-cc="opentasksession" data-id="${esc(t.id)}">打开会话继续</button>` : ''}
        <button class="cc-btn ghost" data-cc="declinetask" data-id="${esc(t.id)}">${isLocal ? '取消调研' : '改为婉拒'}</button>
      </div></div></div>`;
}

function patchCardList(container, cardHtmlList, hasPending = hasPendingEdits) {
  if (!container) return;
  const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc) return;
  const tmp = doc.createElement('div');
  tmp.innerHTML = cardHtmlList.join('');
  const nextMap = new Map();
  for (const el of [...tmp.children]) {
    const k = el.dataset && el.dataset.editScope;
    if (k) nextMap.set(k, el);
  }
  const existing = new Map();
  for (const el of [...container.querySelectorAll(':scope > [data-edit-scope]')]) {
    const k = el.dataset.editScope;
    if (!nextMap.has(k) && !hasPending(el)) { el.remove(); continue; }
    existing.set(k, el);
  }
  for (const [k, nextEl] of nextMap) {
    const curEl = existing.get(k);
    if (curEl) {
      if (!hasPending(curEl)) {
        curEl.innerHTML = nextEl.innerHTML;
        curEl.className = nextEl.className;
      } else {
        // 正在编辑或留有未提交修改的卡片不重建输入框，仅同步头部、撤回/freshDraft 提醒条与按钮槽位。
        for (const slot of LIVE_PATCH_SLOTS) {
          const curSlot = curEl.querySelector(`[data-slot="${slot}"]`);
          const nextSlot = nextEl.querySelector(`[data-slot="${slot}"]`);
          if (curSlot && nextSlot && curSlot.innerHTML !== nextSlot.innerHTML) {
            curSlot.innerHTML = nextSlot.innerHTML;
          }
        }
      }
    } else {
      container.append(nextEl);
    }
  }
}

function createCrew({ host, ipcRenderer, toast, onSnapshot = () => {}, onUnread = () => {} }) {
  const invoke = (name, req) => ipcRenderer.invoke('community-crew:' + name, req || {}).catch(e => ({ ok: false, error: e.message }));
  const root = document.createElement('div');
  root.className = 'cmy-sub'; root.dataset.sub = 'crew';
  root.innerHTML = `<div class="cc-crews" data-slot="crews"><div class="cc-note">我的团队</div><div data-slot="mebox"></div><div class="cc-crewlist" data-slot="crewlist"></div></div>
    <div class="cc-workspace">
      <div class="cc-legacy-bar" data-slot="legacybar" hidden></div>
      <div class="cc-roombar" data-slot="roombar">
        <div class="cc-scene" data-slot="scene"><img class="bg" src="assets/community/room.svg" alt="">
          <div class="cc-board" data-slot="board"></div>
          <div class="cc-hud" style="left:12px;top:8px"><span class="cc-chip" data-slot="title"></span></div>
          <div class="cc-hud" style="right:12px;top:8px"><span class="cc-chip"><span>团队内可聊进展和卡点</span> <span class="cc-vis">双方完全可见</span></span><button type="button" class="cc-btn ghost cc-room-toggle" data-cc="toggleroom">收起小屋</button></div>
        </div>
        <div class="cc-room-mini" data-slot="roommini" hidden></div>
      </div>
      <div class="cc-main">
        <div class="cc-tabs" data-slot="tabs"></div>
        <div class="cc-pb" data-slot="body"></div>
      </div>
      <div class="cc-cmdbar">
        <div class="cc-cmd"><div class="av"><img data-slot="cmdav" alt=""></div><select class="cc-in" data-slot="sendto" title="发给谁" style="width:auto;max-width:150px;flex:none"></select><input data-slot="cmd" maxlength="600"><button class="cc-btn ghost" data-cc="opentask" title="发起委托派活卡片">🛠 委托</button><button class="cc-btn ghost" data-cc="pickshare" title="选择文件夹分享">📁</button><button class="cc-btn pri" data-cc="run">交给它</button></div>
        <div class="cc-sugg" data-slot="sugg"></div>
      </div>
    </div>
    <div class="cc-confirm" data-slot="confirm"></div>
    <div class="cc-setup" data-slot="setup" hidden></div>`;
  host.append(root);
  const $ = s => root.querySelector(`[data-slot="${s}"]`);
  const sceneEl = $('scene');
  const scene = createScene(sceneEl, { depth: [78, 96], minS: 0.56, maxS: 0.66, onPick: o => pickPet(o) });
  let snap = null, cur = '', tab = 'todo', userPickedTab = false, openMail = '', setupMode = '', inviteOut = null, flowBusy = false, visible = false, busyConfirm = false, shareErr = '', triedDetect = false;
  let roomCollapsed = (() => { try { return localStorage.getItem('community.crew.roomCollapsed') === '1'; } catch { return false; } })();
  const draftCache = new Map();
  const followupCache = new Map();
  const taskDraftCache = new Map();
  const taskCwdMap = new Map();
  const taskModeMap = new Map();
  const taskGuardMap = new Map();
  const taskDirectOpen = new Set();
  const ownerAddonOpen = new Set();
  let workspaceMeta = { loaded: false, workspaces: [], guardNoteOn: '', guardNoteOff: '' };
  // 工作区候选：主进程 3 秒截止，没确认完（慢目录、名额紧张）时过几秒自动再取，最多补取 6 次（约 30 秒，盖过断开共享约 21 秒的底层超时）。
  // 同时多处要用（画卡片、点「拉只读会话深查」）时复用同一次请求，不会有人拿到空列表（2026-12-04）。
  let workspaceRetries = 0, workspaceRetryTimer = null, workspacePromise = null;
  function ensureWorkspaces() {
    if (workspaceMeta.loaded) return Promise.resolve();
    if (workspacePromise) return workspacePromise;
    workspacePromise = (async () => {
      const r = await invoke('task-workspaces');
      if (r && r.ok !== false) {
        workspaceMeta = {
          loaded: true,
          workspaces: Array.isArray(r.workspaces) ? r.workspaces : [],
          guardNoteOn: r.guardNoteOn || '',
          guardNoteOff: r.guardNoteOff || '',
        };
      } else {
        workspaceMeta = { ...workspaceMeta, loaded: true };
      }
      const incomplete = !r || r.ok === false || Number(r.slowSkipped) > 0 || Number(r.unchecked) > 0;
      if (incomplete && workspaceRetries < 6 && !workspaceRetryTimer) {
        workspaceRetries++;
        workspaceRetryTimer = setTimeout(() => { workspaceRetryTimer = null; workspaceMeta.loaded = false; if (visible) void ensureWorkspaces().then(() => paintBody(false)); }, 5000);
      }
    })().finally(() => { workspacePromise = null; });
    void workspacePromise.then(() => paintBody(false));
    return workspacePromise;
  }
  const sigs = { crews: '', mebox: '', tabs: '', body: '', bodyPatch: '', setup: '', cmd: '', legacy: '', mini: '' };
  const isHttp = () => !!(snap && snap.transport === 'http');
  const crew = () => (snap && snap.crews.find(c => c.id === cur)) || (snap && snap.crews[0]) || null;
  const meM = () => { const c = crew(); return c ? c.members.find(m => m.me) : null; };
  const member = id => { const c = crew(); return c ? c.members.find(m => m.id === id) : null; };
  const nickOf = id => { const m = member(id); return m ? m.nick : '同事'; };
  const totalUnread = () => (snap && Array.isArray(snap.crews) ? snap.crews.reduce((n, c) => n + crewUnread(c), 0) : 0);

  // 读团队数据有终态（2026-12-04）：主进程忙时不让页面一直停在「正在准备…」。
  // 首次加载显示已用秒数；超时从第一次发起算（期间的推送、切页、重复点开都不重置），到 SNAP_TIMEOUT_MS 给出原因和「重试」；
  // 主进程报错也落到同样的终态。已有数据时读失败就继续显示旧数据。同一时刻只发一个读取请求，后来的复用它。页面隐藏时停表。
  const SNAP_TIMEOUT_MS = 15000;
  let loadSeq = 0, loadStartedAt = 0, loadTicker = null, loadErr = '', snapInflight = null;
  function stopLoadTicker() { if (loadTicker) { clearInterval(loadTicker); loadTicker = null; } }
  function syncLoadTicker() {
    const want = visible && !snap && !!loadStartedAt;
    if (want && !loadTicker) loadTicker = setInterval(tickLoading, 1000);
    else if (!want) stopLoadTicker();
  }
  function tickLoading() {
    const el = root.querySelector('[data-slot="loadsec"]');
    if (!el || !loadStartedAt) { stopLoadTicker(); return; }
    el.textContent = `已用 ${Math.round((Date.now() - loadStartedAt) / 1000)} 秒`;
  }
  // 同一时刻只发一个读取请求；但一个请求挂了超过时限（主进程可能永远不回），就不再复用它，重新发。
  let snapInflightAt = 0;
  function fetchSnapshot() {
    if (!snapInflight || Date.now() - snapInflightAt >= SNAP_TIMEOUT_MS) {
      const p = invoke('snapshot').finally(() => { if (snapInflight === p) snapInflight = null; });
      snapInflight = p; snapInflightAt = Date.now();
    }
    return snapInflight;
  }
  function failFirstLoad(text) {
    loadStartedAt = 0; loadErr = text; syncLoadTicker();
    paint(true);
  }
  async function load(force = false) {
    const seq = ++loadSeq;
    // 已落到出错终态时，后台推送触发的读取只静默重试：成功就恢复，失败不把出错页又改回「正在读取」。点「重试」会先清掉 loadErr。
    const silent = !snap && !!loadErr;
    if (!snap && !loadStartedAt && !silent) { loadStartedAt = Date.now(); loadErr = ''; }
    syncLoadTicker();
    if (!snap && !silent) paintSetup(true); // 点开立刻出加载态（不等主进程返回）
    const left = snap || silent ? SNAP_TIMEOUT_MS : Math.max(0, SNAP_TIMEOUT_MS - (Date.now() - loadStartedAt));
    let timer = null;
    const r = await Promise.race([
      fetchSnapshot(),
      new Promise(resolve => { timer = setTimeout(() => resolve({ ok: false, timeout: true }), left); }),
    ]);
    clearTimeout(timer);
    if (r && r.timeout) {
      if (silent) return;
      // 首次加载的超时按同一个起点算，谁先到点谁落终态；已有数据就保留旧画面。
      if (!snap && loadStartedAt) failFirstLoad(`已等 ${SNAP_TIMEOUT_MS / 1000} 秒还没有结果，后台可能正忙（例如在连一个不可达的网络目录）。广场、排行榜和 Hub 其它地方照常可用，稍后点「重试」即可。`);
      return;
    }
    if (seq !== loadSeq) return; // 期间又发起了新的读取，以新的为准（它复用同一个请求，结果一样）
    if (!r || r.ok === false) {
      if (r && r.state === 'disabled') { snap = null; loadStartedAt = 0; loadErr = ''; syncLoadTicker(); setupMode = 'disabled'; onUnread(0); paint(true); return; }
      if (snap || silent) { loadStartedAt = 0; syncLoadTicker(); return; } // 已有数据或已在出错页：保持现状
      onUnread(0);
      failFirstLoad(`团队数据没读出来：${(r && r.error) || '未知原因'}。广场、排行榜和 Hub 其它地方照常可用，稍后点「重试」即可。`);
      return;
    }
    loadStartedAt = 0; loadErr = ''; syncLoadTicker();
    snap = r;
    if (!crew() || !snap.crews.some(c => c.id === cur)) cur = snap.crews[0] ? snap.crews[0].id : '';
    const c = crew();
    if (!userPickedTab && c) {
      const hasTodo = crewUnread(c) > 0 || !!(snap.legacyShare && snap.legacyShare.exists);
      tab = hasTodo ? 'todo' : 'mail';
    }
    onSnapshot(snap);
    onUnread(totalUnread());
    paint(force);
  }
  let reloadTimer = null;
  const reload = () => { clearTimeout(reloadTimer); reloadTimer = setTimeout(() => { void load(); }, 250); };

  // ---------- 绘制（按槽位签名差分 + 卡片级局部编辑保护 + 保持滚动位置） ----------
  function paint(force = false) {
    paintLegacyBar(force); paintCrews(force); paintScene(); paintSetup(force); paintTabs(force); paintBody(force);
    const me = meM();
    $('cmdav').src = petSrc(me ? me.pet : '01-cat', 'happy').src;
    const pn = (me && me.petName) || '桌宠';
    $('cmd').placeholder = `对${pn}说：问问某某…、告诉大家…，或点右侧 📁 选文件分享`;
    const c = crew(), other = c ? c.members.find(m => !m.me) : null, who = other ? other.nick : '同事';
    const peers = c ? c.members.filter(m => !m.me) : [];
    const cmdSig = JSON.stringify([cur, who, peers.map(m => [m.id, m.nick])]);
    if (force || cmdSig !== sigs.cmd) {
      sigs.cmd = cmdSig;
      const sel = $('sendto'), keep = sel.value;
      if (document.activeElement !== sel) {
        sel.innerHTML = '<option value="">发给：全体（公告）</option>' + peers.map(m => `<option value="${esc(m.id)}">问 ${esc(m.nick)}</option>`).join('');
        sel.value = peers.some(m => m.id === keep) ? keep : '';
      }
      $('sugg').innerHTML = [`把 D:\\我的脚本 分享给${who}，用法是 python run.py`, `问问${who} 这个参数现网用多少`, '告诉大家我今晚挂仿真，明早出结果']
        .map(s => `<button type="button" data-sugg="${esc(s)}" data-i18n-skip>${esc(s)}</button>`).join('');
    }
  }
  function paintLegacyBar(force = false) {
    const leg = snap && snap.transport === 'http' && snap.legacyShare && snap.legacyShare.exists ? snap.legacyShare : null;
    const sig = JSON.stringify(leg);
    if (!force && sig === sigs.legacy) return;
    sigs.legacy = sig;
    const bar = $('legacybar');
    bar.hidden = !leg;
    bar.innerHTML = leg
      ? `<span class="grow"><b>安全清理提醒：</b><span>检测到旧版共享 AIHubCommunity，新版已改用加密直连端口；建议一键移除并收紧目录权限（不删硬盘文件）。</span></span><button class="cc-btn pri" data-cc="rmlegacy">一键移除旧共享（需管理员确认）</button>`
      : '';
  }
  function paintCrews(force = false) {
    const meBoxEl = $('mebox');
    const listEl = $('crewlist');
    const crews = (snap && snap.crews) || [];
    const me = snap && snap.me ? snap.me : null;
    const meMem = meM();
    const meSig = JSON.stringify([me ? [me.status, me.sig] : null, meMem ? [meMem.nick, meMem.pet] : null]);
    if (meBoxEl && (force || (meSig !== sigs.mebox && !hasPendingEdits(meBoxEl)))) {
      sigs.mebox = meSig;
      meBoxEl.innerHTML = me ? `<div class="cc-me-box">
        <div class="cc-me-top">
          <img src="${esc(petSrc((meMem && meMem.pet) || '01-cat', 'happy').src)}" alt="">
          <b class="grow" data-i18n-skip>${esc((meMem && meMem.nick) || '我')}</b>
          <select class="cc-in cc-me-st" data-cc-status title="我的在线状态">
            <option value="on"${me.status === 'on' || !me.status ? ' selected' : ''}>在线</option>
            <option value="busy"${me.status === 'busy' ? ' selected' : ''}>专注中</option>
            <option value="away"${me.status === 'away' ? ' selected' : ''}>离开</option>
          </select>
        </div>
        <input class="cc-in cc-me-sig" data-cc-sig maxlength="80" placeholder="团队签名（对队友可见）" value="${esc(me.sig || '')}">
      </div>` : '';
    }
    const sig = JSON.stringify([cur, crews.map(c => [c.id, c.name, c.members.length, c.members.filter(m => m.online).length, crewUnread(c), c.members.slice(0, 8).map(m => m.pet)])]);
    if (!force && sig === sigs.crews) return;
    sigs.crews = sig;
    if (!listEl) return;
    listEl.innerHTML = crews.map(c => {
      const n = crewUnread(c);
      return `<div class="cc-crew${c.id === cur ? ' on' : ''}" data-crew="${esc(c.id)}"><div class="tn" style="display:flex;align-items:center;gap:6px"><span data-i18n-skip>${esc(c.name)}</span>${n ? `<span class="cc-badge">${n}</span>` : ''}</div>
        <div class="tm">${c.members.slice(0, 8).map(m => `<img src="${esc(petSrc(m.pet).src)}" alt="">`).join('')}</div>
        <div class="ts"><span>${c.members.length} 人</span> · <span>${c.members.filter(m => m.online).length} 人在线</span></div></div>`;
    }).join('') +
      `<button class="cc-btn" data-cc="new" style="border-style:dashed">＋ 建一个团队</button><button class="cc-btn" data-cc="join">加入团队</button>
      <p class="cc-note" style="margin-top:auto">成员靠 IP 互连，信只在公司内网的电脑之间传，团队内容全程加密。</p>`;
  }
  function paintScene() {
    const c = crew();
    const rb = $('roombar'), mini = $('roommini');
    rb.classList.toggle('collapsed', !!roomCollapsed);
    mini.hidden = !roomCollapsed;
    $('title').innerHTML = c ? `🏠 <b data-i18n-skip>${esc(c.name)}</b> <span>的小屋</span> · <span>${c.members.length} 人</span>` : '🏠 <span>团队小屋</span>';
    const board = $('board');
    const says = c ? c.items.filter(i => i.type === 'say').slice(-2).reverse() : [];
    board.innerHTML = c ? `<h4>团队公告</h4>${says.length ? says.map(i => `<p data-i18n-skip>${esc(nickOf(i.from))}：${esc(i.text)}</p>`).join('') : '<p>对桌宠说「告诉大家…」，就会写在这里</p>'}` : '';
    const list = c ? c.members.map((m, i) => {
      const [x, y] = SPOTS[i % SPOTS.length];
      const status = m.me ? m.status : (m.online ? m.status : 'off');
      return { id: m.id, me: !!m.me, pet: m.pet, name: m.petName || m.nick, tag: m.me ? '我' : m.nick, line: m.doing || (m.me ? '' : m.online ? '' : '不在线'), status, x, y };
    }) : [];
    scene.sync(list);
    for (const o of scene.pets.values()) o.el.classList.toggle('bub-left', o.x > 55);
    if (roomCollapsed) {
      const latestSay = says[0] ? `${nickOf(says[0].from)}：${says[0].text}` : '暂无公告';
      const miniSig = JSON.stringify([c ? c.id : '', c ? c.name : '', c ? c.members.map(m => [m.id, m.pet, m.online, m.me]) : [], latestSay]);
      if (miniSig !== sigs.mini) {
        sigs.mini = miniSig;
        const onlineN = c ? c.members.filter(m => m.online).length : 0;
        mini.innerHTML = `<b>🏠 <span data-i18n-skip>${esc(c ? c.name : '团队小屋')}</span></b>
          <div class="avs">${(c ? c.members.slice(0, 8) : []).map(m => `<img class="${m.me || m.online ? '' : 'off'}" src="${esc(petSrc(m.pet).src)}" title="${esc(m.nick)}" alt="">`).join('')}</div>
          <span class="cc-note">${onlineN}/${c ? c.members.length : 0} 在线</span>
          <span class="notice" data-i18n-skip>${esc(latestSay)}</span>
          <button type="button" class="cc-btn ghost cc-room-toggle" data-cc="toggleroom">展开小屋</button>`;
      }
    }
  }
  function paintSetup(force = false) {
    const el = $('setup');
    if (!force && !el.hidden && hasPendingEdits(el)) return;
    let mode = setupMode;
    if (!mode && snap && !isHttp() && !snap.share) mode = 'share';
    if (!mode && snap && !snap.crews.length) mode = 'start';
    if (!mode && !snap) mode = loadErr ? 'loaderr' : 'loading';
    const sig = JSON.stringify([mode, loadErr, isHttp(), !!(snap && snap.crews.length), shareErr, !!(snap && snap.legacyShare && snap.legacyShare.exists)]);
    if (!force && sig === sigs.setup) return;
    sigs.setup = sig;
    el.hidden = !mode;
    el.dataset.passthrough = '0';
    if (!mode) { el.innerHTML = ''; return; }
    if (mode === 'disabled') { el.innerHTML = `<div class="box"><h3>团队不可用</h3><p>已开启纯离线模式。可在「设置 → 会话与文件 → 组队与隐私 → 隐私」中关闭。</p></div>`; return; }
    if (mode === 'loading') {
      const sec = loadStartedAt ? Math.round((Date.now() - loadStartedAt) / 1000) : 0;
      el.innerHTML = `<div class="box"><h3>正在读取团队数据…</h3><p><span class="cc-spin" aria-hidden="true"></span> <span data-slot="loadsec">已用 ${sec} 秒</span>，一般 1 秒内完成；可以先去「广场」或「排行榜」。</p></div>`;
      return;
    }
    if (mode === 'loaderr') {
      el.innerHTML = `<div class="box"><h3>团队数据暂时没读出来</h3><p>${esc(loadErr)}</p><div class="cc-ops"><button class="cc-btn pri" data-cc="retryload">重试</button></div></div>`;
      return;
    }
    if (mode === 'share') {
      el.innerHTML = `<div class="box"><h3>开启团队信箱</h3>
        <p>团队之间的信和文件放在你共享给同事的文件夹里（下面建一个 ai-hub-community 子目录，内容全程加密）。正在自动找本机已经共享的文件夹…</p>
        <div data-slot="sharemsg" class="cc-note">${shareErr ? `<span class="cc-err">${esc(shareErr)}</span>` : ''}</div>
        <div class="cc-ops"><button class="cc-btn pri" data-cc="detect">重新检测</button><button class="cc-btn" data-cc="mkshare"${shareErr ? '' : ' hidden'}>一键新建共享（需要管理员确认一次）</button></div></div>`;
      if (!triedDetect) { triedDetect = true; void detect(false); }
      return;
    }
    const canClose = snap && snap.crews.length;
    // 还没有团队时这张卡只是引导，不挡住页面：底部「对桌宠说 / 交给它」、左侧「建一个团队 / 加入团队」照样能点，
    // 点了会就地提示「先建一个团队」（以前整块透明遮罩把它们全挡住，点了毫无反应）。
    el.dataset.passthrough = canClose ? '0' : '1';
    const joinPlaceholder = isHttp() ? '把同事发来的整段邀请（含地址 http://IP:端口 和邀请码）粘贴到这里' : '把同事发来的整段邀请（含 \\\\IP\\共享名 和邀请码）粘贴到这里';
    el.innerHTML = `<div class="box" style="width:560px"><h3>${mode === 'join' ? '加入团队' : mode === 'new' ? '建一个团队' : '组建你的第一个团队'}</h3>
      <p>团队里的桌宠可以聊进展、互相分享文件，同事的 agent 也能来问你的 agent。所有交流双方完全可见。</p>
      <div class="two">
        ${mode !== 'join' ? `<div><b>建一个团队</b><input class="cc-in" data-slot="newname" maxlength="30" placeholder="团队名，例如 调度算法小组" style="width:100%"><div class="cc-ops"><button class="cc-btn pri" data-cc="create">建立</button></div></div>` : ''}
        ${mode !== 'new' ? `<div${mode === 'join' ? ' style="grid-column:1/-1"' : ''}><b>加入同事的团队</b><textarea class="cc-in" data-slot="joinText" placeholder="${joinPlaceholder}"></textarea><div class="cc-ops"><button class="cc-btn pri" data-cc="dojoin">加入</button></div></div>` : ''}
      </div>
      ${legacyShareBox(snap)}
      <div class="cc-ops" style="justify-content:space-between"><span class="cc-err" data-slot="setuperr"></span>${canClose ? '<button class="cc-btn ghost" data-cc="closesetup">取消</button>' : ''}</div></div>`;
  }
  async function detect(force) {
    const msg = root.querySelector('[data-slot="sharemsg"]');
    if (!msg) return;
    if (detect.running && !force) return;
    detect.running = true;
    const r = await invoke('detect-share');
    detect.running = false;
    if (r && r.ok) { shareErr = ''; toast(`已用共享文件夹「${r.share.name}」作团队信箱`); await load(); return; }
    shareErr = (r && r.error) || '没找到可用的共享文件夹';
    if (!root.querySelector('[data-slot="sharemsg"]')) return;
    root.querySelector('[data-slot="sharemsg"]').innerHTML = `<span class="cc-err">${esc((r && r.error) || '没找到可用的共享文件夹')}</span>`;
    const mk = root.querySelector('[data-cc="mkshare"]'); if (mk) mk.hidden = false;
  }
  function paintTabs(force = false) {
    const c = crew();
    const wait = c ? c.items.filter(i => i.type === 'ask' && !i.mine && (i.status === 'wait' || i.needOwner)).length : 0;
    const taskWait = c ? (c.tasks || []).filter(t => !t.mine && ['pending', 'review', 'interrupted'].includes(t.status)).length : 0;
    const pend = c && Array.isArray(c.pendingPeers) ? c.pendingPeers.length : 0;
    const legN = snap && snap.legacyShare && snap.legacyShare.exists ? 1 : 0;
    const todoN = wait + taskWait + pend + legN;
    const sig = JSON.stringify([tab, todoN, wait, taskWait, pend]);
    if (!force && sig === sigs.tabs) return;
    sigs.tabs = sig;
    const T = [['todo', '待我处理'], ['mail', '来信'], ['share', '分享'], ['mem', '成员'], ['set', '规则']];
    $('tabs').innerHTML = T.map(([k, n]) => {
      const badge = k === 'todo' ? todoN : k === 'mail' ? wait : k === 'mem' ? pend : 0;
      return `<button type="button" data-tab="${k}" class="${k === tab ? 'on' : ''}">${n}${badge ? `<span class="n">${badge}</span>` : ''}</button>`;
    }).join('');
  }
  function bodySig(c) {
    if (!c) return JSON.stringify([tab, null]);
    const mNames = c.members.map(m => [m.id, m.nick, m.pet, m.caps]);
    if (tab === 'todo') return JSON.stringify([tab, c.id, mNames, c.items, c.tasks, c.pendingPeers, snap && snap.legacyShare, snap && snap.answerDirs, snap && snap.answerIncludeHistory, snap && snap.faqInfo, snap && snap.memberRules, workspaceMeta.workspaces.map(w => w.path).join('|'), [...taskCwdMap.entries()], [...taskModeMap.entries()], [...taskGuardMap.entries()], [...taskDirectOpen]]);
    if (tab === 'mail') return JSON.stringify([tab, c.id, openMail, ownerAddonOpen.has(openMail), mNames, c.tasks, snap && snap.memberRules, snap && snap.answerIncludeHistory, c.items.filter(i => i.type === 'ask' || i.type === 'answer')]);
    if (tab === 'share') return JSON.stringify([tab, c.id, mNames, c.items.filter(i => i.type === 'share'), snap && snap.transfers, snap && snap.receivedRoot, snap && snap.answerDirs]);
    if (tab === 'mem') {
      const mView = c.members.map(m => [m.id, m.me, m.nick, m.pet, m.ip, m.port, m.share, m.manualIp, m.status, m.online, m.ver, m.caps, m.error, m.reach, m.agent, m.seenAt ? ago(m.seenAt) : '']);
      return JSON.stringify([tab, c.id, inviteOut ? inviteOut.message : '', mView, c.pendingPeers, c.invites, snap && snap.me, snap && snap.legacyShare]);
    }
    return JSON.stringify([
      tab, c.id, mNames, c.guards, snap && snap.autoReply, snap && snap.rules, snap && snap.limits,
      snap && snap.answerDirs, snap && snap.answerIncludeCode, snap && snap.answerIncludeHistory,
      snap && snap.memberHistory, snap && snap.faqInfo, workspaceMeta.workspaces.map(w => w.path).join('|'),
      snap && snap.customGuide, snap && snap.blockedTerms,
      snap && snap.memberRules, snap && snap.listenPaused, snap && snap.materialInfo, snap && snap.compliance,
      snap && snap.endpoint, snap && snap.share, snap && snap.shareScope, snap && snap.legacyShare, snap && snap.me && snap.me.status,
    ]);
  }
  function paintBody(force = false) {
    const B = $('body'), c = crew();
    const sig = bodySig(c);
    if (!force && sig === sigs.body) return;
    // 卡片级/槽位级局部编辑保护（绝不覆写 sigs.body，确保失焦后立刻自然补齐完整渲染）：
    // 1) 在来信详情里正在打字时，实时更新上方对话流 [data-slot="threadstream"]，绝不打断下方输入框；
    // 2) 在待我处理页某个卡片里正在打字时，保持该卡片原 DOM 不动，实时刷新其余卡片、待接入成员与近期动态。
    if (!force && hasPendingEdits(B)) {
      if (sig === sigs.bodyPatch) return;
      if (tab === 'mail' && openMail && c) {
        const stream = B.querySelector('[data-slot="threadstream"]');
        const meId = (meM() || {}).id;
        const threads = buildThreads(c.items, meId);
        const th = threads.find(t => t.id === openMail || t.asks.some(a => a.id === openMail));
        if (stream && th && B.dataset.renderedThread === th.id) {
          stream.innerHTML = renderThreadStream(th, meId);
          sigs.bodyPatch = sig;
          return;
        }
      }
      if (tab === 'todo' && B.dataset.renderedTab === 'todo' && c) {
        patchTodoWhileEditing(B, c);
        sigs.bodyPatch = sig;
        return;
      }
      return;
    }
    sigs.body = sig;
    sigs.bodyPatch = sig;
    const prevScroll = B.scrollTop;
    paintBodyInner(B, c);
    B.scrollTop = prevScroll;
  }

  function draftValueFor(it) {
    if (draftCache.has(it.id)) return draftCache.get(it.id);
    return it.draft || '';
  }
  function answerAuthorLabel(ans, ask, meId) {
    const who = ans.from === meId ? nickOf(meId) : nickOf(ans.from || (ask.mine ? ask.to : meId));
    if (ans.status === 'rejected') return `<span data-i18n-skip>${esc(who)}</span> · <span class="cc-pill no">按规则未答</span>`;
    if (ans.status === 'sent') return `<span data-i18n-skip>${esc(who)}</span> · <span class="cc-pill in">本人回复</span>`;
    return `<span data-i18n-skip>${esc(who)}</span> · <span class="cc-pill auto">桌宠代答</span>`;
  }
  const SOURCE_KIND_TAG = { dir: '目录', faq: '口径', history: '历史会话', memory: '记忆', research: '只读调研' };
  function renderSourcesStrip(sources, { askFrom = '', allowActions = true } = {}) {
    if (!Array.isArray(sources) || !sources.length) return '';
    const chips = sources.slice(0, 6).map(src => {
      const tag = SOURCE_KIND_TAG[src.kind] || '参考';
      const detail = src.detail ? `（${src.detail}）` : '';
      return `<span class="cc-src-chip" data-i18n-skip>${esc(tag)}：${esc(src.label || '')}${esc(detail)}</span>`;
    }).join('');
    if (!allowActions) return `<div class="cc-src-strip"><span>📎 本次参考（仅你可见）：</span>${chips}</div>`;
    const acts = [];
    const firstDir = sources.find(s => s && s.kind === 'dir' && s.dir);
    if (firstDir && (snap && Array.isArray(snap.answerDirs) ? snap.answerDirs : []).some(d => d.toLowerCase() === firstDir.dir.toLowerCase())) {
      acts.push(`<button type="button" class="cc-btn ghost cc-xs" data-cc="rmanswerdir" data-path="${esc(firstDir.dir)}">撤销此目录</button>`);
    }
    const hasHistSource = sources.some(s => s && (s.kind === 'history' || s.kind === 'memory'));
    if (hasHistSource) {
      if (snap && snap.answerIncludeHistory) {
        acts.push('<button type="button" class="cc-btn ghost cc-xs" data-cc="disablehistory">关闭历史代答</button>');
      } else if (askFrom && snap && snap.memberHistory && snap.memberHistory[askFrom] === 'allow') {
        acts.push(`<button type="button" class="cc-btn ghost cc-xs" data-cc="revokememberhistory" data-id="${esc(askFrom)}">收回该成员历史放开</button>`);
      }
    }
    const mr = (snap && snap.memberRules) || {};
    if (askFrom && mr[askFrom] !== 'draft' && mr[askFrom] !== 'reject') {
      acts.push(`<button type="button" class="cc-btn ghost cc-xs" data-cc="demotemember" data-id="${esc(askFrom)}">将对方调为需确认</button>`);
    }
    return `<div class="cc-src-strip"><span>📎 本次参考（仅你可见）：</span>${chips}${acts.length ? `<span class="cc-src-acts">${acts.join('')}</span>` : ''}</div>`;
  }
  function renderThreadStream(th, meId) {
    const parts = [];
    if (th.orphan) {
      parts.push('<div class="cc-note" style="margin-bottom:6px">📌 更早记录已归档（以下为保留期内的连续对话）</div>');
    }
    for (const { ask, answers } of th.entries) {
      parts.push(`<div class="ln${ask.mine ? ' mine' : ''}"><span class="s"><span data-i18n-skip>${esc(nickOf(ask.from))}</span> <span>的 agent</span> · ${clock(ask.at)} · ${INTENT[ask.intent] || '查口径'} ${statusPill(ask)}</span><span class="tx" data-i18n-skip>${esc(ask.text)}</span></div>`);
      for (const ans of answers) {
        const isMe = ans.from === meId || (!ask.mine && ans.from !== ask.from);
        const cls = `ln${isMe ? ' mine' : ''}${ans.status === 'sent' ? ' owner' : ''}`;
        const ansSources = ans.sources || (answers.length === 1 && !ask.mine ? ask.sources : null);
        const localSrc = isMe && ans.status !== 'rejected'
          ? renderSourcesStrip(ansSources, { askFrom: !ask.mine ? ask.from : '' })
          : '';
        const faqBtn = isMe && !ask.mine && ans.status !== 'rejected'
          ? (ask.savedFaq
            ? '<div class="cc-src-strip"><span class="cc-pill auto">✓ 已存入常用口径</span></div>'
            : `<div class="cc-src-strip"><button type="button" class="cc-btn ghost cc-xs" data-cc="savefaq" data-id="${esc(ask.id)}" data-q="${esc(ask.text)}" data-a="${esc(ans.text)}">顺手存入常用口径</button></div>`)
          : '';
        parts.push(`<div class="${cls}"><span class="s">${answerAuthorLabel(ans, ask, meId)} · ${clock(ans.at || ask.at)}</span><span class="tx" data-i18n-skip>${esc(ans.text)}</span>${localSrc}${faqBtn}</div>`);
      }
    }
    return parts.join('');
  }

  function renderTaskTodoCards(c) {
    const pet = id => esc(petSrc((member(id) || {}).pet).src);
    const active = (c.tasks || []).filter(t => !t.mine && !['done', 'declined', 'failed', 'cancelled'].includes(t.status)).slice().reverse();
    if (!active.length) return [];
    void ensureWorkspaces();
    const wsList = workspaceMeta.workspaces || [];
    return active.map(t => {
      const pickedCwd = taskCwdMap.get(t.id) || t.cwd || (wsList[0] ? wsList[0].path : '');
      const pickedMode = taskModeMap.get(t.id) || t.mode || (t.task && t.task.mode === 'edit' ? 'edit' : 'readonly');
      const guardOn = taskGuardMap.has(t.id) ? taskGuardMap.get(t.id) : (t.workspaceGuard !== false);
      const guardNote = guardOn ? (workspaceMeta.guardNoteOn || '已限制只能改工作区内的文件；命令行或脚本仍可能改到别处，重要代码请先提交或备份。')
        : (workspaceMeta.guardNoteOff || '不勾时只是提示 AI，拦不住它改别处的文件；重要代码请先提交或备份。');
      const isReview = t.status !== 'pending' && t.status !== 'interrupted' && t.status !== 'accepted' && t.status !== 'running';
      const draftVal = isReview
        ? (taskDraftCache.has(t.id) ? taskDraftCache.get(t.id) : (t.draft || ''))
        : (taskDraftCache.get(t.id) || '');
      const touched = taskDraftCache.has(t.id) || (isReview && t.draftTouched) ? '1' : '0';
      return renderTaskTodoCardHtml(t, {
        petUrl: pet(t.from),
        fromNick: nickOf(t.from),
        wsList,
        pickedCwd,
        pickedMode,
        guardOn,
        guardNote,
        directOpen: taskDirectOpen.has(t.id),
        draftVal,
        touched,
      });
    });
  }

  function todoSections(c) {
    const pet = id => esc(petSrc((member(id) || {}).pet).src);
    const taskCards = renderTaskTodoCards(c);
    const waits = c.items.filter(i => i.type === 'ask' && !i.mine && (i.status === 'wait' || i.status === 'answering')).slice().reverse();
    const handoffs = c.items.filter(i => i.type === 'ask' && !i.mine && i.status === 'auto' && i.needOwner).slice().reverse();
    const pends = c.pendingPeers || [];
    const leg = snap && snap.transport === 'http' && snap.legacyShare && snap.legacyShare.exists ? snap.legacyShare : null;

    const legacyHtml = leg
      ? `<div class="cc-todo-card danger"><div class="cc-todo-head"><b>🛡 旧版共享 AIHubCommunity 待清理</b></div>
          <div class="cc-note">新版已全面改用加密直连端口，不再使用 Windows 共享；建议移除旧共享并回收通用读权限（不删硬盘文件）。</div>
          <div class="cc-ops"><button class="cc-btn pri" data-cc="rmlegacy">一键移除旧共享（需管理员确认）</button></div></div>`
      : '';

    const dirCount = (snap && Array.isArray(snap.answerDirs) ? snap.answerDirs : []).length;
    const faqCount = (snap && snap.faqInfo && snap.faqInfo.count) || 0;
    const histOn = !!(snap && snap.answerIncludeHistory);
    const kbBarHtml = `<div class="cc-kb-bar">
      <div class="cc-kb-meta"><span>📚 本机资料代答：已授权 <b>${dirCount}</b> 个项目目录 · <b>${faqCount}</b> 条常用口径</span></div>
      <label class="cc-kb-toggle"><input type="checkbox" data-cc-includehistory${histOn ? ' checked' : ''}><span>允许自动代答查历史会话（昨日之我，已自动挡密钥与私聊）</span></label>
      <button type="button" class="cc-btn ghost cc-xs" data-tab="set">管理资料源</button>
    </div>`;

    const waitCards = waits.map(it => {
      const val = draftValueFor(it);
      const touched = draftCache.has(it.id) ? '1' : '0';
      const reasonBadge = it.guardHit
        ? `<span class="cc-pill no">🛡 ${GUARD_REASON[it.guardHit] || '安全拦截'}</span>`
        : it.autoCapHit
          ? '<span class="cc-pill wait">连续代答已达 3 轮</span>'
          : '';
      return `<div class="cc-todo-card warn" data-edit-scope="ask:${esc(it.id)}">
        <div class="cc-todo-head"><img src="${pet(it.from)}" alt=""><b data-i18n-skip>${esc(nickOf(it.from))}</b><span>· ${INTENT[it.intent] || '查口径'}</span> ${statusPill(it)} ${reasonBadge}<span class="cc-note" style="margin-left:auto">${clock(it.at)}</span></div>
        <div class="cc-todo-q" data-i18n-skip>${esc(it.text)}</div>
        <div class="cc-draft" style="margin:0;padding:6px 0 0;background:none">
          <div class="cc-note">${draftNote(it)}</div>
          ${renderSourcesStrip(it.draftSources || it.sources, { askFrom: it.from })}
          <textarea class="cc-in" data-slot="draft" data-item-id="${esc(it.id)}" data-touched="${touched}" data-i18n-skip>${esc(val)}</textarea>
          <div class="cc-ops">
            <button class="cc-btn pri" data-cc="sendreply" data-id="${esc(it.id)}">寄出</button>
            <button class="cc-btn" data-cc="lookupdraft" data-id="${esc(it.id)}">🔍 一键查本机起草</button>
            ${snap && snap.taskRunnerReady ? `<button class="cc-btn" data-cc="asktotask" data-id="${esc(it.id)}">拉只读会话深查</button>` : ''}
            <button class="cc-btn" data-cc="ignore" data-id="${esc(it.id)}">忽略</button>
            <button class="cc-btn ghost" data-cc="openthread" data-id="${esc(it.thread || it.id)}">查看线程</button>
          </div>
        </div></div>`;
    });

    const handoffCards = handoffs.map(it => {
      const val = draftCache.has(it.id) ? draftCache.get(it.id) : (it.draft || '');
      const touched = draftCache.has(it.id) ? '1' : '0';
      return `<div class="cc-todo-card" data-edit-scope="handoff:${esc(it.id)}">
        <div class="cc-todo-head"><img src="${pet(it.from)}" alt=""><b data-i18n-skip>${esc(nickOf(it.from))}</b><span>· ${INTENT[it.intent] || '查口径'}</span> <span class="cc-pill wait">桌宠已代答，建议本人确认</span><span class="cc-note" style="margin-left:auto">${clock(it.at)}</span></div>
        <div class="cc-todo-q" data-i18n-skip>${esc(it.text)}</div>
        ${it.reply && it.reply.text ? `<div class="cc-note" style="margin-bottom:6px"><span>桌宠已答：</span><span data-i18n-skip>${esc(it.reply.text.slice(0, 180))}</span></div>` : ''}
        ${renderSourcesStrip(it.sources, { askFrom: it.from })}
        <div class="cc-draft" style="margin:0;padding:4px 0 0;background:none">
          ${it.draftSources ? renderSourcesStrip(it.draftSources, { askFrom: it.from }) : ''}
          <textarea class="cc-in" data-slot="draft" data-item-id="${esc(it.id)}" data-touched="${touched}" placeholder="补充你的正式回复…">${esc(val)}</textarea>
          <div class="cc-ops">
            <button class="cc-btn pri" data-cc="sendreply" data-id="${esc(it.id)}">补充寄出</button>
            <button class="cc-btn" data-cc="lookupdraft" data-id="${esc(it.id)}">🔍 一键查本机起草</button>
            ${snap && snap.taskRunnerReady ? `<button class="cc-btn" data-cc="asktotask" data-id="${esc(it.id)}">拉只读会话深查</button>` : ''}
            <button class="cc-btn ghost" data-cc="ackmail" data-id="${esc(it.id)}">我知道了</button>
            <button class="cc-btn ghost" data-cc="openthread" data-id="${esc(it.thread || it.id)}">查看线程</button>
          </div>
        </div></div>`;
    });

    const pendingHtml = pends.length
      ? `<div class="cc-sec">待接入成员（${pends.length}）</div>` + pends.map(p => `<div class="cc-todo-card">
          <div class="cc-todo-head"><img src="${esc(petSrc(p.pet).src)}" alt=""><b data-i18n-skip>${esc(p.nick)}</b> <span class="cc-pill no">单向未通</span><span class="cc-note" style="margin-left:auto" data-i18n-skip>http://${esc(p.ip)}:${esc(p.port)}</span></div>
          <div class="cc-note cc-err">对方发来了入队请求，但我连不上对方（<span data-i18n-skip>${esc(p.error)}</span>）。对方放行后点重试可立即接入。</div>
          <div class="cc-ops"><button class="cc-btn pri" data-cc="pollnow">重试接入</button></div></div>`).join('')
      : '';

    const hasAnyAction = Boolean(leg || taskCards.length || waits.length || handoffs.length || pends.length);
    const emptyHtml = hasAnyAction
      ? ''
      : '<div class="cc-todo-card"><div class="cc-todo-head"><b>✨ 当前没有待处理事项</b></div><div class="cc-note">常规团队提问已按规则自动代答；需要你拍板或补充的来信与委托任务会集中出现在这里。</div></div>';

    const recent = c.items.slice(-10).reverse().map(i => {
      let h = '';
      if (i.type === 'say') h = `<b data-i18n-skip>${esc(nickOf(i.from))}</b>：<span data-i18n-skip>${esc(i.text)}</span> ${i.mine ? deliveryPill(i) : ''}`;
      else if (i.type === 'ask') h = `<b data-i18n-skip>${esc(nickOf(i.from))}</b> <span>的 agent 问</span> <b data-i18n-skip>${esc(nickOf(i.to))}</b> <span>（${INTENT[i.intent] || '查口径'}）</span> ${statusPill(i)}`;
      else if (i.type === 'answer') h = `<b data-i18n-skip>${esc(nickOf(i.from))}</b> <span>${i.status === 'sent' ? '本人回了信' : '桌宠代答了'}</span>`;
      else if (i.type === 'task') h = `<b data-i18n-skip>${esc(nickOf(i.from))}</b> <span>发起了委托任务给</span> <b data-i18n-skip>${esc(nickOf(i.to))}</b>`;
      else if (i.type === 'task-result') h = `<b data-i18n-skip>${esc(nickOf(i.from))}</b> <span>回传了委托结论</span>`;
      else if (i.type === 'task-cancel') h = `<b data-i18n-skip>${esc(nickOf(i.from))}</b> <span>撤回了一项委托</span>`;
      else if (i.type === 'share') h = `<b data-i18n-skip>${esc(nickOf(i.from))}</b> <span>分享了</span>「<span data-i18n-skip>${esc(i.share.name)}</span>」<span>给</span> <b data-i18n-skip>${i.to === '*' ? '大家' : esc(nickOf(i.to))}</b> 📁 ${i.mine ? deliveryPill(i) : ''}`;
      else if (i.type === 'unshare') h = `<b data-i18n-skip>${esc(nickOf(i.from))}</b> <span>撤回了一个分享</span>`;
      return `<div class="ev"><span class="t">${clock(i.at)}</span><img src="${pet(i.from)}" alt=""><div>${h}</div></div>`;
    }).join('');
    const recentHtml = `<div class="cc-sec"><span>近期团队动态</span> <span class="cc-vis">双方完全可见</span></div><div class="cc-feed">${recent || '<p class="cc-note">还没有动态。试试对桌宠说「告诉大家…」。</p>'}</div>`;

    return { legacyHtml, kbBarHtml, tasksCount: taskCards.length, taskCards, waitsCount: waits.length, waitCards, handoffsCount: handoffs.length, handoffCards, pendingHtml, emptyHtml, recentHtml };
  }

  function patchTodoWhileEditing(B, c) {
    const sec = todoSections(c);
    const legEl = B.querySelector('[data-slot="todo-legacy"]'); if (legEl) legEl.innerHTML = sec.legacyHtml;
    const kbEl = B.querySelector('[data-slot="todo-kb-bar"]'); if (kbEl && !hasPendingEdits(kbEl)) kbEl.innerHTML = sec.kbBarHtml;
    const tHead = B.querySelector('[data-slot="todo-tasks-head"]'); if (tHead) tHead.innerHTML = sec.tasksCount ? `<div class="cc-sec" style="margin-top:0">委托任务（${sec.tasksCount}）</div>` : '';
    patchCardList(B.querySelector('[data-slot="todo-tasks"]'), sec.taskCards);
    const wHead = B.querySelector('[data-slot="todo-waits-head"]'); if (wHead) wHead.innerHTML = sec.waitsCount ? `<div class="cc-sec">待确认来信（${sec.waitsCount}）</div>` : '';
    patchCardList(B.querySelector('[data-slot="todo-waits"]'), sec.waitCards);
    const hHead = B.querySelector('[data-slot="todo-handoffs-head"]'); if (hHead) hHead.innerHTML = sec.handoffsCount ? `<div class="cc-sec">建议本人补充（${sec.handoffsCount}）</div>` : '';
    patchCardList(B.querySelector('[data-slot="todo-handoffs"]'), sec.handoffCards);
    const pendEl = B.querySelector('[data-slot="todo-pending"]'); if (pendEl) pendEl.innerHTML = sec.pendingHtml;
    const emptyEl = B.querySelector('[data-slot="todo-empty"]'); if (emptyEl) emptyEl.innerHTML = sec.emptyHtml;
    const recEl = B.querySelector('[data-slot="todo-recent"]'); if (recEl) recEl.innerHTML = sec.recentHtml;
  }

  function paintBodyInner(B, c) {
    B.dataset.renderedTab = tab;
    B.dataset.renderedThread = '';
    if (!c) { B.innerHTML = '<p class="cc-note">建好或加入一个团队后，这里显示待处理事项、来信与分享。</p>'; return; }
    const meId = (meM() || {}).id;
    const pet = id => esc(petSrc((member(id) || {}).pet).src);

    // ---------- 1. 待我处理 ----------
    if (tab === 'todo') {
      const sec = todoSections(c);
      B.innerHTML = `<div data-slot="todo-legacy">${sec.legacyHtml}</div>
        <div data-slot="todo-kb-bar">${sec.kbBarHtml}</div>
        <div data-slot="todo-tasks-head">${sec.tasksCount ? `<div class="cc-sec" style="margin-top:0">委托任务（${sec.tasksCount}）</div>` : ''}</div>
        <div data-slot="todo-tasks">${sec.taskCards.join('')}</div>
        <div data-slot="todo-waits-head">${sec.waitsCount ? `<div class="cc-sec">待确认来信（${sec.waitsCount}）</div>` : ''}</div>
        <div data-slot="todo-waits">${sec.waitCards.join('')}</div>
        <div data-slot="todo-handoffs-head">${sec.handoffsCount ? `<div class="cc-sec">建议本人补充（${sec.handoffsCount}）</div>` : ''}</div>
        <div data-slot="todo-handoffs">${sec.handoffCards.join('')}</div>
        <div data-slot="todo-pending">${sec.pendingHtml}</div>
        <div data-slot="todo-empty">${sec.emptyHtml}</div>
        <div data-slot="todo-recent">${sec.recentHtml}</div>`;
      return;
    }

    // ---------- 2. 来信（多轮线程流 + 追问 + 本人补答） ----------
    if (tab === 'mail') {
      const threads = buildThreads(c.items, meId);
      const th = openMail ? threads.find(t => t.id === openMail || t.asks.some(a => a.id === openMail)) : null;
      if (th) {
        openMail = th.id;
        B.dataset.renderedThread = th.id;
        const partner = member(th.partnerId);
        const partnerCaps = partner && Array.isArray(partner.caps) ? partner.caps : null;
        const capHint = !partner ? ''
          : partnerCaps === null ? '<span class="cc-pill done">待确认对方版本</span>'
            : partnerCaps.includes('thread1') ? '<span class="cc-pill auto">支持多轮对话</span>'
              : '<span class="cc-pill wait">对方为旧版，追问将附简短前情</span>';
        const latestIncoming = th.asks.slice().reverse().find(a => !a.mine);
        const latestAnsText = th.lastAns ? th.lastAns.text : '';
        let actionHtml = '';
        if (latestIncoming && (latestIncoming.status === 'wait' || latestIncoming.status === 'answering')) {
          const val = draftValueFor(latestIncoming);
          const touched = draftCache.has(latestIncoming.id) ? '1' : '0';
          actionHtml += `<div class="cc-draft" data-edit-scope="ask:${esc(latestIncoming.id)}"><div class="cc-note">${draftNote(latestIncoming)}</div>
            ${renderSourcesStrip(latestIncoming.draftSources || latestIncoming.sources, { askFrom: latestIncoming.from })}
            <textarea class="cc-in" data-slot="draft" data-item-id="${esc(latestIncoming.id)}" data-touched="${touched}" data-i18n-skip>${esc(val)}</textarea>
            <div class="cc-ops">
              <button class="cc-btn pri" data-cc="sendreply" data-id="${esc(latestIncoming.id)}">寄出</button>
              <button class="cc-btn" data-cc="lookupdraft" data-id="${esc(latestIncoming.id)}">🔍 一键查本机起草</button>
              ${snap && snap.taskRunnerReady ? `<button class="cc-btn" data-cc="asktotask" data-id="${esc(latestIncoming.id)}">拉只读会话深查</button>` : ''}
              <button class="cc-btn" data-cc="ignore" data-id="${esc(latestIncoming.id)}">忽略</button>
            </div></div>`;
        } else if (latestIncoming && latestIncoming.status === 'auto' && latestIncoming.needOwner) {
          const val = draftCache.has(latestIncoming.id) ? draftCache.get(latestIncoming.id) : (latestIncoming.draft || '');
          const touched = draftCache.has(latestIncoming.id) ? '1' : '0';
          actionHtml += `<div class="cc-draft" data-edit-scope="handoff:${esc(latestIncoming.id)}"><div class="cc-note">桌宠代答时提示资料不足或需要本人确认，你可以直接补充回复（或点「我知道了」消掉提醒）：</div>
            ${latestIncoming.draftSources ? renderSourcesStrip(latestIncoming.draftSources, { askFrom: latestIncoming.from }) : ''}
            <textarea class="cc-in" data-slot="draft" data-item-id="${esc(latestIncoming.id)}" data-touched="${touched}" placeholder="补充你的正式回复…">${esc(val)}</textarea>
            <div class="cc-ops">
              <button class="cc-btn pri" data-cc="sendreply" data-id="${esc(latestIncoming.id)}">补充寄出</button>
              <button class="cc-btn" data-cc="lookupdraft" data-id="${esc(latestIncoming.id)}">🔍 一键查本机起草</button>
              ${snap && snap.taskRunnerReady ? `<button class="cc-btn" data-cc="asktotask" data-id="${esc(latestIncoming.id)}">拉只读会话深查</button>` : ''}
              <button class="cc-btn ghost" data-cc="ackmail" data-id="${esc(latestIncoming.id)}">我知道了</button>
            </div></div>`;
        } else if (latestIncoming && (latestIncoming.status === 'auto' || latestIncoming.status === 'sent')) {
          if (ownerAddonOpen.has(th.id)) {
            const val = draftCache.has(latestIncoming.id) ? draftCache.get(latestIncoming.id) : (latestIncoming.draft || '');
            const touched = draftCache.has(latestIncoming.id) ? '1' : '0';
            actionHtml += `<div class="cc-draft" data-edit-scope="addon:${esc(latestIncoming.id)}"><div class="cc-note">以本人身份补充一条回复（会清晰标为「本人回复」，双方均可见）：</div>
              ${latestIncoming.draftSources ? renderSourcesStrip(latestIncoming.draftSources, { askFrom: latestIncoming.from }) : ''}
              <textarea class="cc-in" data-slot="draft" data-item-id="${esc(latestIncoming.id)}" data-touched="${touched}" placeholder="补充你的正式回复…">${esc(val)}</textarea>
              <div class="cc-ops">
                <button class="cc-btn pri" data-cc="sendreply" data-id="${esc(latestIncoming.id)}">补充寄出</button>
                <button class="cc-btn" data-cc="lookupdraft" data-id="${esc(latestIncoming.id)}">🔍 一键查本机起草</button>
                <button class="cc-btn ghost" data-cc="closeaddon" data-id="${esc(th.id)}">收起</button>
              </div></div>`;
          } else {
            actionHtml += `<div class="cc-ops"><button class="cc-btn" data-cc="openaddon" data-id="${esc(th.id)}">本人补充一条回复</button></div>`;
          }
        }
        if (partner && !partner.me) {
          const fv = followupCache.get(th.id) || '';
          actionHtml += `<div class="cc-followup" data-edit-scope="followup:${esc(th.id)}">
            <div class="cc-note" style="margin-bottom:4px"><span>继续向</span> <b data-i18n-skip>${esc(partner.nick)}</b> <span>追问（延续本对话上下文）</span></div>
            <div class="cc-followup-row">
              <textarea class="cc-in" data-slot="followup" data-thread-id="${esc(th.id)}" placeholder="输入追问内容…">${esc(fv)}</textarea>
              <button class="cc-btn pri" data-cc="sendfollowup" data-thread="${esc(th.id)}" data-to="${esc(partner.id)}" data-ref="${esc(th.lastAsk.id)}">继续追问</button>
            </div></div>`;
        }
        if (latestAnsText) {
          actionHtml += `<div class="cc-ops"><button class="cc-btn" data-cc="copy" data-text="${esc(latestAnsText)}">复制最新回信</button></div>`;
        }

        B.innerHTML = `<div class="cc-thread-head"><button class="cc-btn ghost" data-cc="mailback">‹ 来信列表</button><b data-i18n-skip>${esc(nickOf(th.partnerId))}</b>${statusPill(th.lastAsk)}${th.asks.length > 1 ? `<span class="cc-pill in">${th.asks.length} 轮对话</span>` : ''}${capHint}</div>
          <div class="cc-thread" data-slot="threadstream">${renderThreadStream(th, meId)}</div>
          <div data-slot="threadactions">${actionHtml}</div>
          <p class="cc-note" style="margin-top:8px"><span data-i18n-skip>${esc(nickOf(th.partnerId))}</span> <span>那边看到的是同一份记录。</span></p>`;
        return;
      }
      const taskList = (c.tasks || []).filter(t => !t.localResearch).slice().reverse();
      const tasksHtml = taskList.length
        ? `<div class="cc-sec" style="margin-top:0"><span>委托任务记录</span> <span class="cc-vis">需对方同意后执行</span></div>` + taskList.map(t => {
          const title = (t.task && t.task.title) || t.text.slice(0, 48);
          const canCancel = t.mine && !['done', 'declined', 'failed', 'cancelled'].includes(t.status);
          const resText = t.result && t.result.text ? t.result.text : '';
          return `<div class="cc-todo-card"><div class="cc-todo-head"><img src="${pet(t.mine ? t.to : t.from)}" alt=""><b data-i18n-skip>${esc(t.mine ? '我 → ' + nickOf(t.to) : nickOf(t.from) + ' → 我')}</b> ${taskStatusPill(t)}<span class="cc-note" style="margin-left:auto">${clock(t.at)}</span></div>
            <div style="font-weight:600" data-i18n-skip>${esc(title)}</div>
            <div class="sm" data-i18n-skip>${esc(t.text.slice(0, 140))}</div>
            ${resText ? `<div class="cc-task-res" data-i18n-skip>${esc(resText)}</div>` : ''}
            <div class="cc-ops">
              ${canCancel ? `<button class="cc-btn ghost" data-cc="canceltask" data-id="${esc(t.id)}">撤回委托</button>` : ''}
              ${resText ? `<button class="cc-btn" data-cc="copy" data-text="${esc(resText)}">复制结论</button>` : ''}
              ${!t.mine && !['done', 'declined', 'failed', 'cancelled'].includes(t.status) ? '<button class="cc-btn pri" data-tab="todo">去待我处理操作</button>' : ''}
            </div></div>`;
        }).join('')
        : '';
      B.innerHTML = tasksHtml + `<div class="cc-sec"${tasksHtml ? '' : ' style="margin-top:0"'}><span>agent 来信</span> <span class="cc-vis">双方完全可见</span></div>` + (threads.map(th => {
        const last = th.lastAsk;
        const preview = th.lastAns ? th.lastAns.text : last.text;
        return `<div class="cc-row click" data-mail="${esc(th.id)}"><div class="ic in"><img src="${pet(th.partnerId)}" alt=""></div>
          <div class="grow"><div><b data-i18n-skip>${esc(last.mine ? '我 → ' + nickOf(th.partnerId) : nickOf(th.partnerId))}</b> · <span>${INTENT[last.intent] || '查口径'}</span> ${statusPill(last)}${th.asks.length > 1 ? ` <span class="cc-pill in">${th.asks.length} 轮</span>` : ''}</div>
          <div class="sm" data-i18n-skip>${clock(th.latestAt)} · ${esc(String(preview || '').slice(0, 72))}</div></div></div>`;
      }).join('') ||
        '<p class="cc-note">还没有来信。对桌宠说「问问某某 …」就能让你的 agent 去问同事的 agent。</p>') +
        `<p class="cc-note" style="margin-top:10px">默认开启日常问答免确认自动回复，委托跑活默认先提醒你确认，人员评价直接拒绝；命中安全拦截或连续自动代答满 3 轮会自动转本人确认。</p>`;
      return;
    }

    // ---------- 3. 分享 ----------
    if (tab === 'share') {
      const sh = c.items.filter(i => i.type === 'share').slice().reverse();
      const row = i => {
        const s = i.share, out = i.mine;
        let act = '';
        if (out) act = i.revoked ? `<span class="cc-pill done">${i.expired ? '已过期' : '已撤回'}</span>` : `<button class="cc-btn ghost" data-cc="revoke" data-id="${esc(i.id)}">撤回</button>`;
        else if (i.local && i.local.state === 'done') act = `<div style="display:flex;flex-direction:column;gap:4px;flex:none"><button class="cc-btn" data-cc="openpath" data-path="${esc(i.local.path)}">打开</button><button class="cc-btn ghost" data-cc="setanswerdir" data-path="${esc(i.local.path)}" title="设为我的可外答资料目录">设为资料</button></div>`;
        else if (i.local && i.local.state === 'fetching') act = '<span class="cc-pill in">取回中</span>';
        else if (i.revoked) act = '<span class="cc-pill done">已撤回</span>';
        else act = `<button class="cc-btn" data-cc="fetch" data-id="${esc(i.id)}">取回</button>`;
        return `<div class="cc-row"><div class="ic${out ? '' : ' in'}">${out ? '📤' : '📥'}</div><div class="grow">
          <div><b data-i18n-skip>${esc(s.name)}</b> <span class="cc-pill ${out ? 'auto' : 'in'}" data-i18n-skip>${out ? '给 ' + (i.to === '*' ? '大家' : esc(nickOf(i.to))) : esc(nickOf(i.from)) + ' 给我'}</span></div>
          <div class="sm"><span>${size(s.size)} · ${s.count} 个文件 · 只读</span>${s.exp ? ` · <span>还有 ${daysLeft(s.exp)} 天</span>` : ''}</div>
          ${s.use ? `<div class="sm"><span>用法：</span><span data-i18n-skip>${esc(s.use)}</span></div>` : ''}
          ${i.local && i.local.state === 'done' ? `<div class="sm" data-i18n-skip>${esc(i.local.path)}</div>` : ''}
          ${i.local && i.local.state === 'error' ? `<div class="cc-err">${esc(i.local.error)}</div>` : ''}</div>${act}</div>`;
      };
      const tr = (snap.transfers || []).map(t => `<div class="cc-row"><div class="ic">⏳</div><div class="grow"><b data-i18n-skip>${esc(t.name)}</b><div class="cc-prog"><i style="width:${Math.round(t.done / Math.max(1, t.total) * 100)}%"></i></div></div></div>`).join('');
      const shareNote = isHttp()
        ? '分享是复制一份快照、加密存在你本机团队信箱，只有团队成员凭口令能取回并解开；到期自动删除。收到的文件放在本机：'
        : '分享是复制一份快照、加密放进你的共享文件夹，只有团队成员能解开；到期自动删除。收到的文件放在本机：';
      B.innerHTML = `${tr}<div class="cc-ops" style="margin-top:0;margin-bottom:6px"><button class="cc-btn pri" data-cc="pickshare">＋ 分享文件夹</button><button class="cc-btn" data-cc="picksharefile">＋ 分享文件</button></div>
        <div class="cc-dropzone">也可直接把文件或文件夹拖到这里加密分享</div>
        <div class="cc-sec">分享记录</div>${sh.map(row).join('') || '<p class="cc-note">还没有分享。点上方按钮、拖入文件，或对桌宠说「把 D:\\某个文件夹 分享给某某」。</p>'}
        <p class="cc-note" style="margin-top:10px">${shareNote}<span data-i18n-skip>${esc(snap.receivedRoot || '')}</span></p>`;
      return;
    }

    // ---------- 4. 成员 ----------
    if (tab === 'mem') {
      const httpMode = isHttp();
      const addrOf = m => httpMode ? `http://${esc(m.ip)}${m.port ? ':' + esc(m.port) : ''}` : `\\\\${esc(m.ip)}\\${esc(m.share)}`;
      const peerVal = m => httpMode && m.port && Number(m.port) !== 18768 ? `${m.ip}:${m.port}` : m.ip;
      const invTip = httpMode
        ? '同事加入后会立刻出现在这里；如果对方连不上你的端口，直接点上方「一键放行端口」。'
        : '同事加入后约半分钟出现在这里；久等不到时填上对方 IP 再生成一次邀请。';
      const pendingHtml = (c.pendingPeers || []).length
        ? `<div class="cc-sec">待接入成员（连不上对方）</div>` + c.pendingPeers.map(p => `<div class="cc-row"><div class="ic in"><img src="${esc(petSrc(p.pet).src)}" alt=""></div>
            <div class="grow"><div><b data-i18n-skip>${esc(p.nick)}</b> <span class="cc-pill no">单向未通</span></div>
            <div class="sm cc-err">对方发来了入队请求，但我连不上对方（<span data-i18n-skip>${esc(p.error)}</span>）。对方放行后点重试可立即接入。</div>
            <div class="sm" data-i18n-skip>http://${esc(p.ip)}:${esc(p.port)}</div></div><button class="cc-btn" data-cc="pollnow">重试</button></div>`).join('')
        : '';
      const myCandidates = [...new Set([snap.me.ip, ...(snap.me.ipCandidates || [])].filter(Boolean))];
      B.innerHTML = `<div class="cc-ops" style="margin-top:0;margin-bottom:6px"><button class="cc-btn" data-cc="pollnow">立即刷新</button>${httpMode ? '<button class="cc-btn" data-cc="firewall">一键放行端口（需管理员确认）</button>' : ''}</div>
        ${pendingHtml}
        <div class="cc-sec" style="margin-top:4px">成员与 IP</div>` + c.members.map(m => `<div class="cc-row"><div class="ic in"><img src="${esc(petSrc(m.pet).src)}" alt=""></div>
          <div class="grow"><div><b data-i18n-skip>${esc(m.nick)}</b>${m.me ? ' <span class="cc-pill done">我</span>' : ''}${capTag(m)}</div>
          <div class="sm"><i class="cc-dot ${m.me ? m.status : m.online ? m.status : 'off'}"></i>${m.me ? ST[m.status] || '在线' : m.online ? ST[m.status] || '在线' : '不在线'}${!m.me && m.seenAt ? ` · <span>最近联系</span> <span>${ago(m.seenAt)}</span>` : ''}${verTag(m, (meM() || {}).ver)}${m.agent && m.agent.state === 'drafting' ? ' · <span class="cc-pill wait">agent 正在给你起草回信</span>' : m.agent && m.agent.state === 'busy' ? ' · <span class="cc-pill wait">agent 正在处理来信</span>' : ''}${m.error ? ` · <span class="cc-err">${esc(m.error)}</span>` : ''}${reachTip(m, httpMode)}</div>
          <div class="sm" data-i18n-skip>${addrOf(m)}</div></div>
          ${m.me ? `<select class="cc-in" data-cc-ip="me" style="width:128px"><option value=""${!snap.me.ipOverride ? ' selected' : ''}>自动选择</option>${myCandidates.map(ip => `<option value="${esc(ip)}"${snap.me.ipOverride === ip ? ' selected' : ''}>${esc(ip)}</option>`).join('')}</select>`
            : `<input class="cc-in" data-cc-ip="${esc(m.id)}" value="${esc(peerVal(m))}" style="width:116px;font-family:Consolas,monospace"><button class="cc-btn" data-cc="test" data-id="${esc(m.id)}">测</button>${m.manualIp ? `<button class="cc-btn ghost" data-cc="resetip" data-id="${esc(m.id)}" title="恢复自动跟随对方新 IP">自动</button>` : ''}`}</div>`).join('') +
        `<div class="cc-sec">邀请同事</div>
        <div style="display:flex;gap:6px"><input class="cc-in" data-slot="invname" placeholder="名字" maxlength="24" style="${httpMode ? 'flex:1' : 'width:90px'}">${httpMode ? '' : '<input class="cc-in" data-slot="invip" placeholder="对方 IP（建议填）" style="flex:1;font-family:Consolas,monospace">'}<button class="cc-btn pri" data-cc="invite">生成邀请</button></div>
        ${inviteOut ? `<div class="cc-recv"><div class="cc-note">把这段话用 WeLink 发给对方（7 天内有效）：</div><div data-i18n-skip style="white-space:pre-wrap">${esc(inviteOut.message)}</div><div class="cc-ops"><button class="cc-btn" data-cc="copy" data-text="${esc(inviteOut.message)}">复制</button></div></div>` : ''}
        ${c.invites.length ? `<div class="cc-note" style="margin-top:6px"><span>有效邀请（7 天内可多人用）：</span>${c.invites.map(v => `<span data-i18n-skip>${esc(v.forName || v.ip || '同事')}</span>${v.joined ? `<span>（已加入 ${v.joined} 人）</span>` : ''}`).join('、')}</div><div class="cc-note">${invTip}</div>` : ''}
        ${legacyShareBox(snap)}
        <div class="cc-ops" style="margin-top:16px"><button class="cc-btn ghost" data-cc="leave">离开这个团队</button></div>
        <p class="cc-note">IP 直接改就生效，改完会自动去敲一下门确认连通。</p>`;
      return;
    }

    // ---------- 5. 规则与安全（四卡重做 + 多目录资料与历史会话放开） ----------
    if (tab === 'set') {
      void ensureWorkspaces();
      const r = snap.rules || {};
      const ep = snap.endpoint || {};
      const comp = snap.compliance || {};
      const autoOn = snap.autoReply !== false;
      const preset = activePresetOf(snap);
      const peers = c.members.filter(m => !m.me);
      const memberRules = snap.memberRules || {};
      const memberHistory = snap.memberHistory || {};
      const matInfo = snap.materialInfo || null;
      const answerDirs = Array.isArray(snap.answerDirs) ? snap.answerDirs : (snap.answerDir ? [snap.answerDir] : []);
      const answerDirKeys = new Set(answerDirs.map(d => d.toLowerCase()));
      const wsList = workspaceMeta.workspaces || [];
      const faqInfo = snap.faqInfo || { count: 0, bytes: 0 };
      const guards = (c.guards || []).slice(-6).reverse();
      const epAddr = ep.listening ? `http://${ep.ip || snap.me.ip || '?'}:${ep.port}` : '';
      const epWarn = ep.listening && ep.ephemeral ? '<div class="sm cc-err">当前使用临时随机端口（默认端口段均被占用），重启后端口可能变化；若防火墙拦截需重新放行。</div>' : '';

      const dirStatsMap = new Map(((matInfo && matInfo.dirs) || []).map(d => [String(d.path || '').toLowerCase(), d]));
      const dirListHtml = answerDirs.length
        ? answerDirs.map(dir => {
          const st = dirStatsMap.get(dir.toLowerCase());
          const statText = st ? `${st.count} 个文件 · ${size(st.bytes)}${st.skippedSensitive ? ` · 已屏蔽 ${st.skippedSensitive} 敏感` : ''}` : '';
          return `<div class="cc-row"><div class="grow"><div class="sm" data-i18n-skip><b>${esc(dir.split(/[\\/]/).filter(Boolean).pop() || dir)}</b></div><div class="sm" data-i18n-skip>${esc(dir)}${statText ? ' · ' + esc(statText) : ''}</div></div><button type="button" class="cc-btn ghost cc-xs" data-cc="rmanswerdir" data-path="${esc(dir)}">移除</button></div>`;
        }).join('')
        : '<div class="sm">（未授权项目目录：勾选下方最近项目或添加目录，自动代答即可直接检索文档与代码）</div>';

      const matPreviewHtml = answerDirs.length
        ? (matInfo && !matInfo.loading
          ? `<div class="cc-mat-info"><span>合计已加载 <b>${matInfo.count}</b> 个文件（${size(matInfo.bytes)}）${matInfo.skippedSensitive ? ` · 已自动屏蔽 <b>${matInfo.skippedSensitive}</b> 个敏感文件` : ''}</span>${matInfo.sampleFiles && matInfo.sampleFiles.length ? `<div class="sm" data-i18n-skip>样例：${esc(matInfo.sampleFiles.slice(0, 5).join('、'))}${matInfo.count > 5 ? '…' : ''}</div>` : ''}</div>`
          : '<div class="cc-mat-info">正在体检已授权资料目录…</div>')
        : '';

      const quickWsHtml = wsList.length
        ? `<div class="cc-sec">从最近项目一键勾选（点击即授权/撤销）</div><div class="cc-ws-pills">${wsList.slice(0, 8).map(w => {
          const on = answerDirKeys.has(w.path.toLowerCase());
          return `<button type="button" class="cc-btn${on ? ' pri' : ' ghost'} cc-xs" data-cc="togglewsdir" data-path="${esc(w.path)}" title="${esc(w.path)}" data-i18n-skip>${on ? '✓ ' : '＋ '}${esc(w.name)}</button>`;
        }).join('')}</div>`
        : '';

      const memberRuleHtml = peers.length
        ? `<div class="cc-sec">按成员例外规则与历史会话放开</div>` + peers.map(m => {
          const mr = memberRules[m.id] || '';
          const mh = memberHistory[m.id] || '';
          return `<div class="cc-row"><span class="grow" data-i18n-skip>${esc(m.nick)}</span>
            <select class="cc-in" data-member-rule="${esc(m.id)}"><option value=""${!mr ? ' selected' : ''}>跟随默认规则</option><option value="draft"${mr === 'draft' ? ' selected' : ''}>一律先经我确认</option><option value="reject"${mr === 'reject' ? ' selected' : ''}>暂不自动回复</option></select>
            <select class="cc-in" data-member-history="${esc(m.id)}" title="是否允许向该成员自动代答时检索我的历史会话"><option value=""${!mh ? ' selected' : ''}>历史：跟随全局</option><option value="allow"${mh === 'allow' ? ' selected' : ''}>历史：单独放开</option><option value="deny"${mh === 'deny' ? ' selected' : ''}>历史：禁止</option></select></div>`;
        }).join('')
        : '';

      const guardLogHtml = guards.length
        ? `<div class="cc-guard-log"><div class="cc-note">最近安全拦截（仅本机可见，不含正文与密钥）：</div>${guards.map(g => `<div class="item"><span>${clock(g.at)}</span><b data-i18n-skip>${esc(nickOf(g.from))}</b><span>${INTENT[g.intent] || '来信'}</span><span class="cc-pill no">${GUARD_REASON[g.reason] || '安全拦截'}</span></div>`).join('')}</div>`
        : '';

      const listenStateLight = snap.listenPaused
        ? '<div class="cc-light warn">⏸ 已手动暂停团队接收（0 端口监听）</div>'
        : comp.listening
          ? '<div class="cc-light">✓ 端口按需监听中（直连就绪）</div>'
          : comp.onDemandIdle
            ? '<div class="cc-light">✓ 无团队 0 端口待机（零暴露）</div>'
            : '<div class="cc-light bad">⚠ 团队端口未启动（请检查端口或点刷新）</div>';

      const netCardBody = isHttp()
        ? `<div class="cc-lights">
            <div class="cc-light${comp.noSmb ? '' : ' bad'}">${comp.noSmb ? '✓ 零 Windows 共享（不开 445）' : '⚠ 检测到旧版共享 AIHubCommunity'}</div>
            <div class="cc-light">✓ 团队密钥端到端加密（AES-256-GCM）</div>
            <div class="cc-light">✓ 仅限公司内网 + 口令鉴权</div>
            ${listenStateLight}
          </div>
          <div class="cc-row"><div class="grow"><div><span>本机直连地址</span> ${epAddr ? `<b data-i18n-skip>${esc(epAddr)}</b>` : `<span class="cc-note" data-i18n-skip>${esc(snap.listenPaused ? '已暂停监听' : (ep.error || '按需待机中'))}</span>`}</div><div class="sm">不开 Windows 共享文件夹，只允许公司内网凭团队口令访问，内容全程加密。</div>${epWarn}</div></div>
          <div class="cc-ops">
            <button class="cc-btn" data-cc="togglelisten">${snap.listenPaused ? '恢复团队接收' : '暂停团队接收（停监听）'}</button>
            <button class="cc-btn" data-cc="firewall"${snap.listenPaused ? ' disabled' : ''}>一键放行端口（需管理员确认）</button>
          </div>
          ${legacyShareBox(snap)}`
        : `<div class="cc-row"><div class="grow"><div><span>共享文件夹</span> <b data-i18n-skip>${esc(snap.share ? snap.share.name : '未设置')}</b></div><div class="sm" data-i18n-skip>${esc(snap.share ? snap.share.path : '')}</div>${shareScopeLine(snap)}</div><button class="cc-btn" data-cc="redetect">重新检测</button></div>`;

      B.innerHTML = `<div class="cc-rules-grid">
        <section class="cc-rule-card">
          <h4><span>1. 来信处理策略</span><span class="cc-vis">程序硬判</span></h4>
          <div class="cc-presets">
            <button type="button" class="cc-btn${preset === 'standard' ? ' on' : ''}" data-cc="preset" data-preset="standard">标准协作（推荐）</button>
            <button type="button" class="cc-btn${preset === 'confirm' ? ' on' : ''}" data-cc="preset" data-preset="confirm">全部人工确认</button>
            <button type="button" class="cc-btn${preset === 'dnd' ? ' on' : ''}" data-cc="preset" data-preset="dnd">勿扰暂停代答</button>
          </div>
          <div class="cc-row"><label class="grow" style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" data-cc-autoreply${autoOn ? ' checked' : ''}><span>来信免确认自动回复（默认开启，关掉后全部先起草等你确认）</span></label></div>
          ${autoOn ? '' : '<p class="cc-note">当前已关闭免确认：除设为「拒绝」外，所有来信都会先起草等你确认。</p>'}
          ${['ask', 'progress', 'review', 'task', 'person'].map(k => `<div class="cc-row"><div class="grow"><div><b>${INTENT[k]}</b></div><div class="sm">${INTENT_EXAMPLE[k]}</div></div><select class="cc-in" data-rule="${k}">${(k === 'person' ? ['draft', 'reject'] : ['auto', 'draft', 'reject']).map(v => `<option value="${v}"${r[k] === v ? ' selected' : ''}>${RULE[v]}</option>`).join('')}</select></div>`).join('')}
          <div class="cc-row"><span class="grow">每个成员每天最多自动作答（同一对话连续 3 轮后自动转本人）</span><input class="cc-in" type="number" min="0" max="200" data-cc-limit value="${esc(snap.limits.perMemberDay)}" style="width:64px"> <span>次</span></div>
          ${memberRuleHtml}
        </section>

        <section class="cc-rule-card">
          <h4><span>2. 可外答资料与本机检索防线</span></h4>
          ${dirListHtml}
          <div class="cc-ops" style="margin-top:4px">
            <button type="button" class="cc-btn" data-cc="pickdir">＋ 添加资料目录</button>
            ${answerDirs.length ? '<button type="button" class="cc-btn ghost" data-cc="refreshmat">刷新</button><button type="button" class="cc-btn ghost" data-cc="cleardir">全部清除</button>' : ''}
          </div>
          ${quickWsHtml}
          ${matPreviewHtml}
          <div class="cc-row"><label class="grow" style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" data-cc-includecode${snap.answerIncludeCode ? ' checked' : ''}><span>同时检索子目录代码与配置文件（只读，自动屏蔽 .env / 密钥 / 凭据 / 二进制）</span></label></div>
          <div class="cc-row"><label class="grow" style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" data-cc-includehistory${snap.answerIncludeHistory ? ' checked' : ''}><span>允许自动代答检索我的历史会话（昨日之我）与本机记忆（自动跳过私人助手/WeLink/密钥，回放可见来源）</span></label></div>
          <div class="cc-row"><span class="grow">常用口径笔记：已存 <b>${faqInfo.count || 0}</b> 条（自动代答优先匹配）</span>${faqInfo.count ? '<button type="button" class="cc-btn ghost cc-xs" data-cc="clearfaq">清空口径</button>' : ''}</div>
          <p class="cc-note">按问题关键词检索最相关片段；命中凭据、人事考评、资金或自定义黑名单词的分块在送给模型前直接跳过，且每次自动代答都在本机回放里标注来源。</p>
          <div class="cc-sec">自定义接待交代（最多 200 字）</div>
          <textarea class="cc-in" data-slot="customguide" maxlength="200" placeholder="例如：尽量附文件名出处；涉及具体发版排期一律转我本人确认">${esc(snap.customGuide || '')}</textarea>
          <div class="cc-sec">自定义敏感词 / 保密代号黑名单（逗号或换行分隔，至少 2 字）</div>
          <textarea class="cc-in" data-slot="blockedterms" placeholder="例如：代号甲, 内部客户名（命中来信或拟答一律转本人确认，绝不自动外发）">${esc((snap.blockedTerms || []).join('\n'))}</textarea>
          <div class="cc-ops"><button class="cc-btn pri" data-cc="saveguard">保存交代与敏感词</button></div>
          ${guardLogHtml}
        </section>

        <section class="cc-rule-card">
          <h4><span>3. 委托派活安全边界</span><span class="cc-pill auto">已启用</span></h4>
          <p class="cc-note">「委托跑活」默认先通过桌宠或桌面卡片提醒你审批确认，绝不在后台静默执行；审批通过后只拉起前台可见的本地 CodeAgent 会话，完成后仍须你审阅脱敏才回传。</p>
          <div class="cc-mat-info"><span>当前本机执行中的委托会话：<b>${Number(snap.activeTaskCount) || 0} / ${Number(snap.taskMaxConcurrent) || 3}</b> · 默认启用工作区写入守卫，硬禁系统盘根、用户主目录与软件数据目录。</span></div>
        </section>

        <section class="cc-rule-card">
          <h4><span>4. 网络安全与合规状态</span></h4>
          ${netCardBody}
        </section>
      </div>`;
    }
  }

  // 旧版遗留共享提醒（2026-12-01）：检测到旧版创建的 AIHubCommunity 共享时给出一步移除，避免安全基线告警。
  function legacyShareBox(snap) {
    const leg = snap && snap.transport === 'http' && snap.legacyShare && snap.legacyShare.exists ? snap.legacyShare : null;
    if (!leg) return '';
    return `<div class="cc-row" style="margin-top:8px"><div class="grow"><div class="cc-err">检测到旧版创建的共享文件夹 AIHubCommunity</div><div class="sm">新版已改用加密直连端口，不再使用 Windows 共享；建议移除旧共享并收紧目录权限以消除安全提醒（只取消共享，不删硬盘文件）。</div></div><button class="cc-btn" data-cc="rmlegacy">一键移除旧共享（需管理员确认）</button></div>`;
  }

  function shareScopeLine(snap) {
    const sc = snap && snap.share && snap.shareScope;
    if (!sc) return snap && snap.share ? '<div class="sm">谁能打开：查询中…</div>' : '';
    if (sc.level === 'everyone') return `<div class="sm"><span class="cc-err">谁能打开：${esc(sc.label)}</span>。信件和文件都加密，别人只看得到文件名和大小；想收窄可在资源管理器里右键该文件夹 → 属性 → 共享 → 高级共享 → 权限，把 Everyone 换成 Authenticated Users，或改用一个只给同事的共享后点「重新检测」</div>`;
    return `<div class="sm">谁能打开：${esc(sc.label)}（信件和文件都加密）</div>`;
  }

  // ---------- 小屋里的桌宠 ----------
  function pickPet(o) {
    scene.select(o.id);
    const m = member(o.id); if (!m) return;
    if (m.me) { scene.say(o, '今天也一起加油！', 2200); return; }
    if (!m.online) { scene.say(o, `${m.nick}现在不在线 zZ`, 2600); return; }
    scene.say(o, m.doing ? `${m.nick}在忙：${m.doing}` : (m.sig || `${m.nick}${ST[m.status] || '在线'}`), 3200);
  }
  function onEvent(ev) {
    if (!visible || !ev || ev.crewId !== (crew() || {}).id) { reload(); return; }
    const from = scene.get(ev.from), me = scene.get((meM() || {}).id);
    if (ev.kind === 'say') scene.say(from, ev.text, 4000);
    else if (ev.kind === 'answer') scene.say(from, '回信：' + String(ev.text || '').slice(0, 60), 5000);
    else if (ev.kind === 'ask' && from && me) scene.visit(from, me, { glyph: '✉', lines: [String(ev.text || '').slice(0, 50), ev.status === 'auto' ? '我已自动答复' : ev.status === 'rejected' ? '这类问题按规则不回答哦' : '收到，等主人确认'] });
    else if (ev.kind === 'share' && from && me) scene.visit(from, me, { glyph: '📁', deliver: true, lines: [`给你带来了「${ev.text}」`, '收到！'] });
    else if (ev.kind === 'task' && from && me) scene.visit(from, me, { glyph: '📋', lines: [`新委托：${String(ev.title || ev.text || '').slice(0, 40)}`, '收到，等主人审批后执行'] });
    else if (ev.kind === 'task-result' && from && me) scene.visit(from, me, { glyph: ev.status === 'done' ? '✅' : '📋', lines: [ev.status === 'done' ? '委托已完成，结论发来啦' : ev.status === 'declined' ? '这项委托暂时婉拒了' : '委托执行未完成', '收到！'] });
    reload();
  }

  // ---------- 对桌宠说 ----------
  async function runCmd() {
    const input = $('cmd'), text = input.value.trim();
    // 先说没团队，再说没写字：两种情况点「交给它」都要有一句提示，不能静默（审查 P1）。
    const c = crew(); if (!c) { toast('先建一个团队'); return; }
    if (!text) { toast('先在框里写一句要桌宠办的事'); input.focus?.(); return; }
    if (flowBusy) { toast('桌宠还在办上一件事'); return; }
    const me = scene.get((meM() || {}).id);
    const r = await invoke('parse', { crewId: c.id, text });
    if (!r || r.ok === false) { toast((r && r.error) || '没听懂'); return; }
    const picked = ($('sendto') || {}).value || '';
    if (picked && c.members.some(m => m.id === picked && !m.me)) {
      if (r.kind === 'share') { if (!r.to) r.to = picked; }
      else if (!/^(告诉大家|跟大家说|广播一下|通知大家)/.test(text)) {
        const q = r.kind === 'ask' && (!r.to || r.to === picked) && r.text ? r.text : text;
        Object.assign(r, { kind: 'ask', to: picked, text: q });
      }
    }
    if (r.kind === 'share') {
      if (await openShareConfirm(r.dir, r.to, r.use, !!r.quoted)) input.value = '';
      return;
    }
    if (r.kind === 'ask') {
      if (!r.text) { toast('要问什么？把问题也写上'); return; }
      if (!r.to) {
        const choices = c.members.filter(m => !m.me);
        $('confirm').innerHTML = `<div class="cc-ph"><b>问谁？</b></div><div class="cc-pb"><select class="cc-in" data-slot="askto">${choices.map(m => `<option value="${esc(m.id)}" data-i18n-skip>${esc(m.nick)}</option>`).join('')}</select><div class="cc-ops"><button class="cc-btn pri" data-cc="pickask">寄出提问</button><button class="cc-btn" data-cc="cfclose">取消</button></div></div>`;
        $('confirm').dataset.question = r.text; $('confirm').classList.add('show');
        return;
      }
      const a = await invoke('ask', { crewId: c.id, to: r.to, text: r.text });
      if (!a || a.ok === false) { toast((a && a.error) || '没寄出去'); return; }
      input.value = '';
      flowBusy = true;
      const target = scene.get(r.to);
      if (!target || !scene.visit(me, target, { glyph: '✉', lines: [`帮主人问一下：${r.text.slice(0, 40)}`, '收到，我让主人的接待 agent 看看'], onDone: () => { flowBusy = false; } })) flowBusy = false;
      toast(`已寄给${nickOf(r.to)}的 agent，回信到了会告诉你`);
      tab = 'mail'; userPickedTab = true; reload();
      return;
    }
    if (r.kind === 'say') {
      if (!r.text) return;
      const a = await invoke('say', { crewId: c.id, text: r.text });
      if (!a || a.ok === false) { toast((a && a.error) || '没发出去'); return; }
      input.value = '';
      scene.setPose(me, 'happy'); scene.say(me, r.text, 3000);
      setTimeout(() => scene.setPose(me, 'idle'), 3000);
      toast('已作为公告发给全体，对方收到后这里会显示「已收到」；想单独问某人，在输入框左边选他');
      reload();
    }
  }
  async function openShareConfirm(dir, to = '', use = '', quoted = true) {
    const pv = await invoke('share-preview', { dir, quoted });
    const me = scene.get((meM() || {}).id);
    if (!pv || pv.ok === false) {
      const msg = (pv && pv.error) || '找不到这个文件夹';
      if (me) scene.say(me, msg, 3200); else toast(msg);
      return false;
    }
    if (me) scene.say(me, '收到！我先跟你确认一下～', 2200);
    showConfirm(pv, to, use);
    return true;
  }
  function showConfirm(pv, to, use) {
    const c = crew(), el = $('confirm');
    const others = c.members.filter(m => !m.me);
    el.innerHTML = `<h4><img src="${esc(petSrc((meM() || {}).pet, 'happy').src)}" alt=""><span>要帮你分享这个文件夹，对吗？</span></h4>
      <div class="cc-kv"><span class="k">文件/文件夹</span><span><code data-i18n-skip>${esc(pv.dir)}</code> · <span>${pv.count} 个文件 · ${size(pv.size)}</span>${pv.skipped ? ` · <span>跳过 ${pv.skipped} 项（.git、node_modules 等）</span>` : ''}</span>
        <span class="k">给谁</span><span><select class="cc-in" data-slot="cfto">${others.map(m => `<option value="${esc(m.id)}"${m.id === to ? ' selected' : ''} data-i18n-skip>${esc(m.nick)}</option>`).join('')}<option value="*"${!to ? ' selected' : ''}>团队所有人</option></select> <span class="cc-note">只有团队成员能解开</span></span>
        <span class="k">方式</span><span>${isHttp() ? '复制一份快照到本机团队信箱，加密、只读' : '复制一份快照到你的共享文件夹，加密、只读'}</span>
        <span class="k">有效期</span><span><select class="cc-in" data-slot="cfdays"><option value="7">7 天</option><option value="1">1 天</option><option value="30">30 天</option></select> <span>到期自动删除</span></span>
        <span class="k">用法</span><span><input class="cc-in" data-slot="cfuse" value="${esc(use || '')}" placeholder="例如 python run.py --cfg 六小区" style="width:100%"></span></div>
      <div class="cc-prog" data-slot="cfprog" hidden><i></i></div>
      <div class="row"><span class="msg cc-err" data-slot="cfmsg"></span><button class="cc-btn" data-cc="cfno">算了</button><button class="cc-btn pri" data-cc="cfok">确认分享</button></div>`;
    el.dataset.dir = pv.dir;
    el.classList.add('show');
  }
  async function confirmShare() {
    if (busyConfirm) return;
    const el = $('confirm'), c = crew();
    const to = el.querySelector('[data-slot="cfto"]').value, days = Number(el.querySelector('[data-slot="cfdays"]').value), use = el.querySelector('[data-slot="cfuse"]').value;
    busyConfirm = true;
    el.querySelector('[data-slot="cfprog"]').hidden = false;
    el.querySelectorAll('button').forEach(b => { b.disabled = true; });
    el.querySelector('[data-cc="cfok"]').textContent = '加密打包中…';
    const r = await invoke('share-send', { crewId: c.id, dir: el.dataset.dir, to, use, days });
    busyConfirm = false;
    if (!r || r.ok === false) {
      el.querySelector('[data-slot="cfmsg"]').textContent = (r && r.error) || '没分享成功';
      el.querySelectorAll('button').forEach(b => { b.disabled = false; });
      el.querySelector('[data-cc="cfok"]').textContent = '再试一次';
      return;
    }
    closeConfirm();
    const me = scene.get((meM() || {}).id);
    const target = to === '*' ? null : scene.get(to);
    const name = r.share ? r.share.name : '';
    if (target) { flowBusy = true; scene.visit(me, target, { glyph: '📁', deliver: true, lines: [`${nickOf(to)}，主人给你的「${name}」，用法也写好了！`, '收到！已加密保存到本机团队目录'], onDone: () => { flowBusy = false; } }); }
    else { scene.setPose(me, 'happy'); scene.say(me, `「${name}」已经放进团队共享箱啦`, 3000); scene.sparks(me.x, me.y); }
    toast(`已分享「${name}」：只读，${days} 天后自动删除`);
    tab = 'share'; userPickedTab = true; reload();
  }

  // ---------- 交互 ----------
  function closeConfirm() { $('confirm').classList.remove('show'); $('confirm').replaceChildren(); }
  root.addEventListener('click', async e => {
    const sg = e.target.closest('[data-sugg]'); if (sg) { $('cmd').value = sg.dataset.sugg; $('cmd').focus(); return; }
    const cr = e.target.closest('[data-crew]'); if (cr) { cur = cr.dataset.crew; openMail = ''; inviteOut = null; paint(true); return; }
    const tb = e.target.closest('[data-tab]'); if (tb) { tab = tb.dataset.tab; userPickedTab = true; openMail = ''; paintTabs(true); paintBody(true); return; }
    const ml = e.target.closest('[data-mail]'); if (ml) { openMail = ml.dataset.mail; paintBody(true); return; }
    const b = e.target.closest('[data-cc]'); if (!b || b.tagName === 'SELECT' || b.tagName === 'INPUT') return;
    const act = b.dataset.cc, c = crew();
    const err = m => { const s = root.querySelector('[data-slot="setuperr"]'); if (s) s.textContent = m; else toast(m); };
    if (act === 'toggleroom') {
      roomCollapsed = !roomCollapsed;
      try { localStorage.setItem('community.crew.roomCollapsed', roomCollapsed ? '1' : '0'); } catch { /* 忽略 */ }
      paintScene();
      return;
    }
    if (act === 'run') return runCmd();
    if (act === 'cfclose') { closeConfirm(); return; }
    if (act === 'pickask') {
      const to = root.querySelector('[data-slot="askto"]')?.value;
      if (!to) return toast('先选一位团队成员');
      const r = await invoke('ask', { crewId: c.id, to, text: $('confirm').dataset.question });
      if (!r || r.ok === false) return toast((r && r.error) || '没寄出去');
      $('cmd').value = ''; closeConfirm(); tab = 'mail'; userPickedTab = true; reload(); return;
    }
    if (act === 'new') { setupMode = 'new'; paintSetup(true); return; }
    if (act === 'join') { setupMode = 'join'; paintSetup(true); return; }
    if (act === 'closesetup') { setupMode = ''; paintSetup(true); return; }
    if (act === 'detect') { const m = root.querySelector('[data-slot="sharemsg"]'); if (m) m.textContent = '正在检测…'; return detect(true); }
    if (act === 'retryload') { b.disabled = true; b.textContent = '正在重试…'; loadErr = ''; snapInflight = null; await load(true); return; } // 用户点重试：重新发请求，不复用可能挂住的旧请求
    if (act === 'mkshare') { b.disabled = true; b.textContent = '请在 Windows 弹窗里确认…'; const r = await invoke('create-share'); b.disabled = false; b.textContent = '一键新建共享（需要管理员确认一次）'; if (r && r.ok) { setupMode = ''; await load(true); } else { const m = root.querySelector('[data-slot="sharemsg"]'); if (m) m.innerHTML = `<span class="cc-err">${esc((r && r.error) || '没建成')}</span>`; } return; }
    if (act === 'create') { const n = root.querySelector('[data-slot="newname"]').value; const r = await invoke('new-crew', { name: n }); if (!r || r.ok === false) return err((r && r.error) || '没建成'); cur = r.crew.id; setupMode = ''; tab = 'mem'; userPickedTab = true; toast('团队建好了，去「成员」里邀请同事吧'); await load(true); return; }
    if (act === 'dojoin') { b.disabled = true; b.textContent = '正在连接对方…'; const r = await invoke('join', { text: root.querySelector('[data-slot="joinText"]').value }); b.disabled = false; b.textContent = '加入'; if (!r || r.ok === false) return err((r && r.error) || '没加入成功'); cur = r.crewId; setupMode = ''; toast(`已加入「${r.name}」`); await load(true); return; }
    if (act === 'cfno') { closeConfirm(); scene.say(scene.get((meM() || {}).id), '好的，不分享啦', 1800); return; }
    if (act === 'cfok') return confirmShare();
    if (act === 'rmlegacy') {
      b.disabled = true; b.textContent = '请在 Windows 弹窗里确认…';
      const r = await invoke('remove-legacy-share');
      b.disabled = false; b.textContent = '一键移除旧共享（需管理员确认）';
      toast(r && r.ok !== false
        ? (r.aclTightened === false ? '旧共享 AIHubCommunity 已移除（文件夹内容未删；目录权限未自动改动）' : '旧共享 AIHubCommunity 已移除并收紧目录权限（文件夹内容未删）')
        : (r && r.error) || '没能移除旧共享');
      await load(true); return;
    }
    // 没团队时底部的「委托」「📁 分享」走到这里会被早退吞掉：先给提示（审查 P1）。
    if (!c) { if (['opentask', 'pickshare', 'picksharefile'].includes(act)) toast('先建一个团队'); return; }
    if (act === 'mailback') { openMail = ''; paintBody(true); return; }
    if (act === 'openthread') { tab = 'mail'; userPickedTab = true; openMail = b.dataset.id || ''; paintTabs(true); paintBody(true); return; }
    if (act === 'openaddon') { ownerAddonOpen.add(b.dataset.id); paintBody(true); return; }
    if (act === 'closeaddon') { ownerAddonOpen.delete(b.dataset.id); paintBody(true); return; }
    if (act === 'ackmail') { await invoke('ack-item', { crewId: c.id, id: b.dataset.id }); draftCache.delete(b.dataset.id); await load(true); return; }
    if (act === 'opentask') {
      if (!c) return toast('先建一个团队');
      const peers = c.members.filter(m => !m.me);
      if (!peers.length) return toast('团队里还没有其他成员，先去「成员」页邀请同事吧');
      const presetTo = ($('sendto') || {}).value || '';
      const prefill = ($('cmd') || {}).value.trim() || '';
      const el = $('confirm');
      el.innerHTML = `<h4><img src="${esc(petSrc((meM() || {}).pet, 'happy').src)}" alt=""><span>发起委托派活卡片</span></h4>
        <div class="cc-kv">
          <span class="k">委托给</span><span><select class="cc-in" data-slot="tkto">${peers.map(m => {
            const old = Array.isArray(m.caps) && !m.caps.includes('task1');
            const unprobed = !Array.isArray(m.caps);
            const capTag = old ? '（旧版暂不支持）' : (unprobed ? '（版本待确认）' : '');
            return `<option value="${esc(m.id)}"${m.id === presetTo ? ' selected' : ''} data-i18n-skip>${esc(m.nick)}${capTag}</option>`;
          }).join('')}</select></span>
          <span class="k">标题</span><span><input class="cc-in" data-slot="tktitle" maxlength="80" placeholder="一句话概括任务，例如：排查调度队列丢包" style="width:100%"></span>
          <span class="k">项目简称</span><span><input class="cc-in" data-slot="tkproj" maxlength="60" placeholder="可选，如 scheduler-core（不填本机路径）" style="width:100%"></span>
          <span class="k">建议权限</span><span><select class="cc-in" data-slot="tkmode"><option value="readonly">只读调研（推荐）</option><option value="edit">允许修改工作区</option></select></span>
          <span class="k">具体要求</span><span><textarea class="cc-in" data-slot="tktext" maxlength="2000" style="min-height:86px" placeholder="写明问题背景、验证口径和希望产出的结论…">${esc(prefill)}</textarea></span>
        </div>
        <div class="cc-note" style="margin-top:6px">对方会收到桌宠/桌面确认卡片，只有对方本人同意并选定本地工作区后才会启动会话，绝不自动执行。</div>
        <div class="row"><span class="msg cc-err" data-slot="tkmsg"></span><button class="cc-btn" data-cc="cfclose">取消</button><button class="cc-btn pri" data-cc="sendtask">发出委托</button></div>`;
      el.classList.add('show');
      return;
    }
    if (act === 'sendtask') {
      const el = $('confirm');
      const to = el.querySelector('[data-slot="tkto"]')?.value || '';
      const title = el.querySelector('[data-slot="tktitle"]')?.value.trim() || '';
      const project = el.querySelector('[data-slot="tkproj"]')?.value.trim() || '';
      const mode = el.querySelector('[data-slot="tkmode"]')?.value || 'readonly';
      const text = el.querySelector('[data-slot="tktext"]')?.value.trim() || '';
      const msgEl = el.querySelector('[data-slot="tkmsg"]');
      if (!text) { if (msgEl) msgEl.textContent = '请写明委托内容'; return; }
      b.disabled = true;
      const r = await invoke('task-send', { crewId: c.id, to, title, project, mode, text });
      b.disabled = false;
      if (!r || r.ok === false) { if (msgEl) msgEl.textContent = (r && r.error) || '没发出去'; return; }
      closeConfirm();
      $('cmd').value = '';
      toast(`已发出委托给 ${nickOf(to)}，对方审批后才会执行`);
      tab = 'mail'; userPickedTab = true; openMail = '';
      await load(true); return;
    }
    if (act === 'canceltask') {
      const r = await invoke('task-cancel', { crewId: c.id, id: b.dataset.id });
      if (!(r && r.ok !== false)) toast((r && r.error) || '撤回失败');
      await load(true); return;
    }
    if (act === 'picktaskcwd') {
      const r = await invoke('pick-dir');
      if (r && r.ok && r.path) {
        taskCwdMap.set(b.dataset.id, r.path);
        paintBody(true);
      }
      return;
    }
    if (act === 'approvetask') {
      const tid = b.dataset.id;
      const card = b.closest('[data-edit-scope]') || root;
      const cwdEl = card.querySelector(`[data-task-cwd="${tid}"]`);
      const modeEl = card.querySelector(`[data-task-mode="${tid}"]`);
      const guardEl = card.querySelector(`[data-task-guard="${tid}"]`);
      const cwd = (cwdEl && cwdEl.value) || taskCwdMap.get(tid) || '';
      const mode = (modeEl && modeEl.value) || taskModeMap.get(tid) || 'readonly';
      const workspaceGuard = guardEl ? !!guardEl.checked : (taskGuardMap.has(tid) ? taskGuardMap.get(tid) : true);
      if (!cwd) return toast('请先选择一个项目工作目录');
      b.disabled = true;
      const r = await invoke('task-approve', { crewId: c.id, id: tid, cwd, mode, workspaceGuard });
      b.disabled = false;
      if (!r || r.ok === false) return toast((r && r.error) || '启动委托会话失败');
      toast(r.unconfirmed ? '会话已创建，首条投递待确认，请打开会话核对' : '已启动本地 CodeAgent 会话执行，完成后会提醒你审阅回传');
      await load(true); return;
    }
    if (act === 'toggledirecttask') {
      const tid = b.dataset.id;
      if (taskDirectOpen.has(tid)) taskDirectOpen.delete(tid); else taskDirectOpen.add(tid);
      paintBody(true); return;
    }
    if (act === 'directtasksend') {
      const tid = b.dataset.id;
      const card = b.closest('[data-edit-scope]') || root;
      const box = card.querySelector('[data-slot="taskdraft"]');
      const text = box ? box.value : '';
      b.disabled = true;
      const r = await invoke('task-direct-reply', { crewId: c.id, id: tid, text });
      b.disabled = false;
      if (!r || r.ok === false) return toast((r && r.error) || '回传失败');
      taskDraftCache.delete(tid); taskDirectOpen.delete(tid);
      await load(true); return;
    }
    if (act === 'declinetask') {
      const taskRec = (c.tasks || []).find(x => x.id === b.dataset.id);
      const r = await invoke('task-decline', { crewId: c.id, id: b.dataset.id });
      if (r && r.ok === false) return toast(r.error || '操作失败');
      taskDraftCache.delete(b.dataset.id); taskDirectOpen.delete(b.dataset.id);
      await load(true); return;
    }
    if (act === 'opentasksession') {
      const r = await invoke('task-open-session', { crewId: c.id, id: b.dataset.id });
      if (r && r.ok === false) toast(r.error || '无法打开该会话');
      return;
    }
    if (act === 'stoptask' || act === 'failtask') {
      const r = await invoke('task-stop', { crewId: c.id, id: b.dataset.id, markFailed: act === 'failtask' });
      if (r && r.ok === false) return toast(r.error || '操作失败');
      await load(true); return;
    }
    if (act === 'adoptfresh') {
      const tid = b.dataset.id;
      const card = b.closest('[data-edit-scope]') || root;
      const box = card.querySelector('[data-slot="taskdraft"]');
      const r = await invoke('task-update-draft', { crewId: c.id, id: tid, adoptFresh: true });
      if (r && r.ok === false) return toast(r.error || '替换失败');
      if (box) { box.value = box.defaultValue = ''; box.dataset.touched = '0'; }
      taskDraftCache.delete(tid);
      await load(true); return;
    }
    if (act === 'sendtaskresult') {
      const tid = b.dataset.id;
      const taskRec = (c.tasks || []).find(x => x.id === tid);
      const card = b.closest('[data-edit-scope]') || root;
      const box = card.querySelector('[data-slot="taskdraft"]');
      const text = box ? box.value : '';
      b.disabled = true;
      const r = await invoke('task-send-result', { crewId: c.id, id: tid, text });
      b.disabled = false;
      if (!r || r.ok === false) return toast((r && r.error) || '回传失败');
      if (box) { box.value = box.defaultValue = ''; box.dataset.touched = '0'; }
      taskDraftCache.delete(tid);
      await load(true); return;
    }
    if (act === 'sharetaskfile') {
      const to = b.dataset.to || '';
      const r = await invoke('pick-file');
      if (r && r.ok && r.path) await openShareConfirm(r.path, to, '');
      return;
    }
    if (act === 'pickshare' || act === 'picksharefile') {
      const r = await invoke(act === 'picksharefile' ? 'pick-file' : 'pick-dir');
      if (r && r.ok && r.path) await openShareConfirm(r.path, $('sendto').value || '', '');
      return;
    }
    if (act === 'setanswerdir') {
      const nextDir = b.dataset.path || '';
      const tip = `把「${nextDir}」加入我的可外答资料目录？自动代答会按已授权目录里的内容回答同事，请确认内容不含敏感信息。`;
      if (!await require('./ui-feedback').confirmHubAction(tip, { title: '授权资料目录？', acceptLabel: '加入目录', danger: true })) return;
      const r = await invoke('set-settings', { addAnswerDir: nextDir });
      if (!(r && r.ok !== false)) toast((r && r.error) || '没设成功');
      await load(true); return;
    }
    if (act === 'rmanswerdir') {
      const target = b.dataset.path || '';
      const r = await invoke('set-settings', { removeAnswerDir: target });
      if (!(r && r.ok !== false)) toast((r && r.error) || '操作失败');
      await load(true); return;
    }
    if (act === 'togglewsdir') {
      const target = b.dataset.path || '';
      const dirs = snap && Array.isArray(snap.answerDirs) ? snap.answerDirs : [];
      const exists = dirs.some(d => d.toLowerCase() === target.toLowerCase());
      const r = await invoke('set-settings', exists ? { removeAnswerDir: target } : { addAnswerDir: target });
      if (!(r && r.ok !== false)) toast((r && r.error) || '操作失败');
      await load(true); return;
    }
    if (act === 'disablehistory') {
      const r = await invoke('set-settings', { answerIncludeHistory: false });
      if (!(r && r.ok !== false)) toast((r && r.error) || '操作失败');
      await load(true); return;
    }
    if (act === 'revokememberhistory') {
      const r = await invoke('set-settings', { memberHistory: { [b.dataset.id]: '' } });
      if (!(r && r.ok !== false)) toast((r && r.error) || '操作失败');
      await load(true); return;
    }
    if (act === 'demotemember') {
      const r = await invoke('set-settings', { memberRules: { [b.dataset.id]: 'draft' } });
      if (!(r && r.ok !== false)) toast((r && r.error) || '操作失败');
      await load(true); return;
    }
    if (act === 'savefaq') {
      const r = await invoke('save-faq', { crewId: c.id, itemId: b.dataset.id || '', question: b.dataset.q || '', answer: b.dataset.a || '' });
      toast(r && r.ok !== false ? '已存入常用口径，后续同类提问将优先按此回答' : (r && r.error) || '存入失败');
      await load(true); return;
    }
    if (act === 'clearfaq') {
      if (!await require('./ui-feedback').confirmHubAction('清空全部已保存的常用口径笔记？', { title: '清空口径笔记？', acceptLabel: '全部清空', danger: true })) return;
      const r = await invoke('clear-faq');
      if (!(r && r.ok !== false)) toast((r && r.error) || '操作失败');
      await load(true); return;
    }
    if (act === 'lookupdraft') {
      const id = b.dataset.id;
      const scope = b.closest('.cc-draft') || root;
      const box = scope.querySelector('[data-slot="draft"]');
      b.disabled = true;
      const prevTxt = b.textContent;
      b.textContent = '检索本机中…';
      const r = await invoke('lookup-draft', { crewId: c.id, id, includeHistory: true });
      b.disabled = false;
      b.textContent = prevTxt;
      if (!r || r.ok === false) return toast((r && r.error) || '本机检索失败');
      if (r.draft) {
        draftCache.set(id, r.draft);
        if (box) { box.value = r.draft; box.defaultValue = r.draft; box.dataset.touched = '0'; }
      }
      const nSrc = Array.isArray(r.sources) ? r.sources.length : 0;
      toast(nSrc ? `已结合 ${nSrc} 处本机资料生成草稿，请核对后再寄出` : '本机未命中更多资料，已按上下文起草');
      await load(true); return;
    }
    if (act === 'asktotask') {
      const id = b.dataset.id;
      await ensureWorkspaces();
      const wsList = workspaceMeta.workspaces || [];
      const firstCwd = (snap && Array.isArray(snap.answerDirs) && snap.answerDirs[0]) || (wsList[0] ? wsList[0].path : '');
      const wsOpts = wsList.map(w => `<option value="${esc(w.path)}"${w.path === firstCwd ? ' selected' : ''} data-i18n-skip>${esc(w.name)} (${esc(w.path)})</option>`).join('');
      const customOpt = firstCwd && !wsList.some(w => w.path === firstCwd) ? `<option value="${esc(firstCwd)}" selected data-i18n-skip>${esc(firstCwd)}</option>` : '';
      const el = $('confirm');
      el.innerHTML = `<h4><span>拉起本地只读 CodeAgent 深查此问题</span></h4>
        <div class="cc-kv">
          <span class="k">调研目录</span><span style="display:flex;gap:6px"><select class="cc-in" data-slot="rtcwd" style="flex:1"><option value="">请选择项目工作目录…</option>${customOpt}${wsOpts}</select><button type="button" class="cc-btn" data-cc="pickrtcwd">选目录</button></span>
          <span class="k">执行权限</span><span>只读调研（计划模式，不改文件；完成后先给你审阅再回原线程）</span>
        </div>
        <div class="row"><span class="msg cc-err" data-slot="rtmsg"></span><button type="button" class="cc-btn" data-cc="cfclose">取消</button><button type="button" class="cc-btn pri" data-cc="startasktask" data-id="${esc(id)}">启动本地只读调研</button></div>`;
      el.classList.add('show');
      return;
    }
    if (act === 'pickrtcwd') {
      const r = await invoke('pick-dir');
      if (r && r.ok && r.path) {
        const sel = $('confirm').querySelector('[data-slot="rtcwd"]');
        if (sel) {
          let opt = [...sel.options].find(o => o.value === r.path);
          if (!opt) { opt = document.createElement('option'); opt.value = r.path; opt.textContent = r.path; sel.append(opt); }
          sel.value = r.path;
        }
      }
      return;
    }
    if (act === 'startasktask') {
      const el = $('confirm');
      const cwd = el.querySelector('[data-slot="rtcwd"]')?.value || '';
      const msgEl = el.querySelector('[data-slot="rtmsg"]');
      if (!cwd) { if (msgEl) msgEl.textContent = '请先选择一个项目工作目录'; return; }
      b.disabled = true;
      const r = await invoke('ask-to-task', { crewId: c.id, id: b.dataset.id, cwd, mode: 'readonly', workspaceGuard: true });
      b.disabled = false;
      if (!r || r.ok === false) { if (msgEl) msgEl.textContent = (r && r.error) || '启动失败'; return; }
      closeConfirm();
      toast('已启动本地只读调研会话，完成后会在「待我处理」等你审阅并回原线程');
      tab = 'todo'; userPickedTab = true;
      await load(true); return;
    }
    if (act === 'pollnow') {
      b.disabled = true;
      await invoke('poll-now');
      b.disabled = false;
      await load(true); return;
    }
    if (act === 'resetip') {
      const r = await invoke('set-member', { crewId: c.id, memberId: b.dataset.id, manualIp: false });
      if (!(r && r.ok !== false)) toast((r && r.error) || '没改成');
      await load(true); return;
    }
    if (act === 'sendreply') {
      const scope = b.closest('.cc-draft') || root;
      const draft = scope.querySelector('[data-slot="draft"]') || root.querySelector('[data-slot="draft"]');
      const t = draft ? draft.value : '';
      const r = await invoke('answer-draft', { crewId: c.id, id: b.dataset.id, text: t });
      if (!r || r.ok === false) return toast((r && r.error) || '没寄出');
      if (draft) { draft.value = draft.defaultValue = ''; draft.dataset.touched = '0'; }
      draftCache.delete(b.dataset.id);
      if (openMail) ownerAddonOpen.delete(openMail);
      await load(true); return;
    }
    if (act === 'ignore') {
      const r = await invoke('answer-draft', { crewId: c.id, id: b.dataset.id, action: 'ignore' });
      if (r && r.ok === false) return toast(r.error);
      const scope = b.closest('.cc-draft') || root;
      const draft = scope.querySelector('[data-slot="draft"]');
      if (draft) { draft.value = draft.defaultValue = ''; draft.dataset.touched = '0'; }
      draftCache.delete(b.dataset.id);
      await load(true); return;
    }
    if (act === 'sendfollowup') {
      const tid = b.dataset.thread, to = b.dataset.to, ref = b.dataset.ref;
      const box = b.closest('.cc-followup')?.querySelector('[data-slot="followup"]');
      const text = box ? box.value.trim() : '';
      if (!text) return toast('请先输入追问内容');
      b.disabled = true;
      const r = await invoke('ask', { crewId: c.id, to, text, thread: tid, ref });
      b.disabled = false;
      if (!r || r.ok === false) return toast((r && r.error) || '没寄出去');
      if (box) box.value = box.defaultValue = '';
      followupCache.delete(tid);
      // 寄出成功不再弹确认（框已清空、来信列表随即重绘）；只有降级成单轮提问这种需要知道的情况才说（提示盘点 T87）。
      if (r.downgraded) toast('对方为旧版，已附简短前情作为单轮提问寄出');
      await load(true); return;
    }
    if (act === 'preset') {
      const r = await invoke('set-settings', { preset: b.dataset.preset });
      if (r && r.ok === false) toast(r.error || '没改成');
      // 成功：随后 load(true) 重绘即可见
      await load(true); return;
    }
    if (act === 'saveguard') {
      const guideEl = root.querySelector('[data-slot="customguide"]');
      const termsEl = root.querySelector('[data-slot="blockedterms"]');
      const r = await invoke('set-settings', {
        customGuide: guideEl ? guideEl.value : '',
        blockedTerms: termsEl ? termsEl.value : '',
      });
      if (r && r.ok === false) return toast(r.error || '没保存');
      if (guideEl) guideEl.defaultValue = guideEl.value;
      if (termsEl) termsEl.defaultValue = termsEl.value;
      toast('接待交代与敏感词黑名单已保存');
      await load(true); return;
    }
    if (act === 'refreshmat') {
      b.disabled = true;
      await invoke('material-info');
      b.disabled = false;
      await load(true); return;
    }
    if (act === 'togglelisten') {
      const nextPaused = !(snap && snap.listenPaused);
      b.disabled = true;
      const r = await invoke('set-settings', { listenPaused: nextPaused });
      b.disabled = false;
      if (r && r.ok === false) toast(r.error || '切换失败');
      // 成功：随后 load(true) 重绘，开关状态即可见
      await load(true); return;
    }
    if (act === 'copy') { try { require('electron').clipboard.writeText(b.dataset.text || ''); toast('已复制'); } catch { toast('复制失败'); } return; }
    if (act === 'revoke') { const r = await invoke('share-revoke', { crewId: c.id, id: b.dataset.id }); toast(r && r.ok ? '已撤回，对方那边立刻取不到了' : (r && r.error) || '没撤回'); reload(); return; }
    if (act === 'fetch') { b.disabled = true; b.textContent = '取回中…'; const r = await invoke('share-fetch', { crewId: c.id, id: b.dataset.id }); toast(r && r.ok ? '已取回' : (r && r.error) || '没取回'); reload(); return; }
    if (act === 'firewall') {
      const label = isHttp() ? '一键放行端口（需管理员确认）' : '一键放行（需管理员确认）';
      b.disabled = true; b.textContent = '请在 Windows 弹窗里确认…';
      const r = await invoke('open-firewall');
      b.disabled = false; b.textContent = label;
      toast(r && r.ok !== false ? '已放行，对方下一轮（约半分钟）就能读到你' : (r && r.error) || '没放行成功'); reload(); return;
    }
    if (act === 'nudge') {
      const m = member(b.dataset.id); if (!m) return;
      const key = 'cc-nudge:' + c.id + ':' + m.id, last = Number(localStorage.getItem(key)) || 0;
      if (Date.now() - last < 12 * 3600000) return toast('12 小时内已经提醒过他了');
      b.disabled = true;
      const r = await invoke('say', { crewId: c.id, text: nudgeText(m, (meM() || {}).ver) });
      b.disabled = false;
      if (!r || r.ok === false) return toast((r && r.error) || '没发出去');
      localStorage.setItem(key, String(Date.now()));
      toast('已在团队公告里提醒他更新，他打开社区就能看到'); reload(); return;
    }
    if (act === 'selfupdate') { try { window.__appUpdate?.open?.(); await ipcRenderer.invoke('app-update:check'); } catch { toast('没能打开检查更新'); } return; }
    if (act === 'openpath') { const r = await invoke('open-path', { path: b.dataset.path }); if (r && r.ok === false) toast(r.error); return; }
    if (act === 'test') { b.disabled = true; const r = await invoke('test-member', { crewId: c.id, memberId: b.dataset.id }); b.disabled = false; toast(r && r.ok ? `✓ 连通 · ${r.ms} ms` : `✗ ${(r && r.error) || '连不上'}`); reload(); return; }
    if (act === 'invite') {
      const name = root.querySelector('[data-slot="invname"]')?.value.trim() || '', ip = root.querySelector('[data-slot="invip"]')?.value.trim() || '';
      const r = await invoke('invite', { crewId: c.id, forName: name, ip });
      if (!r || r.ok === false) return toast((r && r.error) || '没生成邀请');
      inviteOut = r; paintBody(true); return;
    }
    if (act === 'leave') { if (!await require('./ui-feedback').confirmHubAction(`离开「${c.name}」？你的信箱里这个团队的内容会删掉，其他成员那边也会把你移出名单。`, { title: '离开团队？', acceptLabel: '离开团队', danger: true })) return; await invoke('leave', { crewId: c.id }); cur = ''; await load(true); return; }
    if (act === 'pickdir') { const r = await invoke('pick-dir'); if (r && r.ok) { const s = await invoke('set-settings', { addAnswerDir: r.path }); if (s && s.ok === false) toast(s.error); await load(true); } return; }
    if (act === 'cleardir') { await invoke('set-settings', { answerDirs: [] }); await load(true); return; }
    if (act === 'redetect') { const r = await invoke('detect-share'); toast(r && r.ok ? `信箱：${r.share.name}` : (r && r.error) || '没找到'); reload(); }
  });
  root.addEventListener('change', async e => {
    const t = e.target;
    if ('ccStatus' in t.dataset) {
      const r = await invoke('set-me', { status: t.value });
      if (r && r.ok === false) { toast(r.error || '没改成'); t.value = (snap && snap.me && snap.me.status) || 'on'; }
      // 成功：随后 reload() 重绘即可见
      reload();
      return;
    }
    if ('ccSig' in t.dataset) {
      const value = t.value;
      const r = await invoke('set-me', { sig: value });
      if (r && r.ok === false) { toast(r.error || '没改成'); t.value = t.defaultValue; }
      else {
        t.defaultValue = value;
        const me = scene.get((meM() || {}).id);
        if (me && value.trim()) scene.say(me, value.trim(), 3000);
      }
      reload();
      return;
    }
    const c = crew(); if (!c) return;
    if (t.dataset.ccIp === 'me') { const value = t.value, r = await invoke('set-me', { ipOverride: value }); if (r && r.ok === false) toast(r.error); else t.defaultValue = value; reload(); return; }
    if (t.dataset.ccIp) { const value = t.value, r = await invoke('set-member', { crewId: c.id, memberId: t.dataset.ccIp, ip: value.trim() }); if (r && r.ok) t.defaultValue = value; toast(r && r.ok ? '已改，正在去敲门确认连通' : (r && r.error) || '没改成'); reload(); return; }
    if ('ccAutoreply' in t.dataset) {
      const r = await invoke('set-settings', { autoReply: !!t.checked });
      if (r && r.ok === false) toast(r.error || '没改成');
      await load(true);
      return;
    }
    if ('ccIncludecode' in t.dataset) {
      const r = await invoke('set-settings', { answerIncludeCode: !!t.checked });
      if (r && r.ok === false) toast(r.error || '没改成');
      await load(true);
      return;
    }
    if ('ccIncludehistory' in t.dataset) {
      const r = await invoke('set-settings', { answerIncludeHistory: !!t.checked });
      if (r && r.ok === false) toast(r.error || '没改成');
      else if (t.checked) toast('已允许自动代答检索历史会话与本机记忆（已自动挡密钥与私聊）');
      await load(true);
      return;
    }
    if (t.dataset.rule) { await invoke('set-settings', { rules: { [t.dataset.rule]: t.value } }); await load(true); return; }
    if (t.dataset.taskCwd) { taskCwdMap.set(t.dataset.taskCwd, t.value); return; }
    if (t.dataset.taskMode) { taskModeMap.set(t.dataset.taskMode, t.value); return; }
    if (t.dataset.taskGuard) { taskGuardMap.set(t.dataset.taskGuard, !!t.checked); paintBody(true); return; }
    if (t.dataset.memberRule) {
      const r = await invoke('set-settings', { memberRules: { [t.dataset.memberRule]: t.value } });
      if (r && r.ok === false) toast(r.error || '没改成');
      await load(true);
      return;
    }
    if (t.dataset.memberHistory) {
      const r = await invoke('set-settings', { memberHistory: { [t.dataset.memberHistory]: t.value } });
      if (r && r.ok === false) toast(r.error || '没改成');
      await load(true);
      return;
    }
    if ('ccLimit' in t.dataset) {
      const r = await invoke('set-settings', { perMemberDay: t.value });
      if (!r || r.ok !== false) t.defaultValue = t.value;
      reload();
    }
  });
  root.addEventListener('input', e => {
    const t = e.target;
    if (!t || !t.dataset) return;
    if (t.dataset.slot === 'draft') {
      t.dataset.touched = '1';
      if (t.dataset.itemId) draftCache.set(t.dataset.itemId, t.value);
    } else if (t.dataset.slot === 'followup' && t.dataset.threadId) {
      followupCache.set(t.dataset.threadId, t.value);
    } else if (t.dataset.slot === 'taskdraft' && t.dataset.taskId) {
      const firstTouch = t.dataset.touched !== '1';
      t.dataset.touched = '1';
      taskDraftCache.set(t.dataset.taskId, t.value);
      const c = crew();
      if (firstTouch && c) void invoke('task-update-draft', { crewId: c.id, id: t.dataset.taskId, touched: true });
    }
  });
  let blurFlushTimer = null;
  root.addEventListener('focusout', () => {
    clearTimeout(blurFlushTimer);
    blurFlushTimer = setTimeout(() => {
      if (visible && sigs.bodyPatch && sigs.bodyPatch !== sigs.body) paintBody(false);
    }, 80);
  });
  root.addEventListener('dragover', e => {
    if (!crew() || !e.dataTransfer || !e.dataTransfer.types || !e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    root.classList.add('cc-drop-active');
  });
  root.addEventListener('dragleave', e => {
    if (e.target === root || !root.contains(e.relatedTarget)) root.classList.remove('cc-drop-active');
  });
  root.addEventListener('drop', async e => {
    root.classList.remove('cc-drop-active');
    const c = crew(); if (!c) return;
    const files = e.dataTransfer && e.dataTransfer.files;
    if (!files || !files.length) return;
    e.preventDefault();
    if (files.length > 1) return toast('一次只能分享一个文件或文件夹，多个文件请先放进同一个文件夹再拖入');
    let p = files[0].path || '';
    if (!p) {
      try { const { webUtils } = require('electron'); if (webUtils && typeof webUtils.getPathForFile === 'function') p = webUtils.getPathForFile(files[0]) || ''; } catch { /* 非 Electron 渲染器 */ }
    }
    if (!p) return toast('读取拖入文件路径失败，请使用「分享文件/文件夹」按钮');
    await openShareConfirm(p, $('sendto').value || '', '', true);
  });
  $('cmd').addEventListener('keydown', e => { if (e.key === 'Enter') void runCmd(); });
  root.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target && 'ccSig' in (e.target.dataset || {})) e.target.blur(); });
  ipcRenderer.on?.('community-crew:event', (_e, ev) => onEvent(ev));
  ipcRenderer.on?.('community-crew:update', () => reload());
  ipcRenderer.on?.('community-crew:progress', (_e, p) => {
    const bar = root.querySelector('[data-slot="cfprog"] i');
    if (bar && p && p.total) bar.style.width = Math.round(p.done / p.total * 100) + '%';
  });
  window.addEventListener('resize', () => { if (visible) paintScene(); });

  return {
    el: root,
    async show(mode) { visible = true; syncLoadTicker(); if (mode === 'invite') { tab = 'mem'; userPickedTab = true; } await load(true); if (mode === 'invite' && crew()) setTimeout(() => root.querySelector('[data-slot="invname"]')?.focus(), 50); },
    async focusTarget({ crewId, tab: nextTab, itemId } = {}) {
      visible = true;
      if (crewId) cur = crewId;
      const mappedTab = nextTab === 'feed' ? 'todo' : nextTab;
      if (['todo', 'mail', 'share', 'mem', 'set'].includes(mappedTab)) { tab = mappedTab; userPickedTab = true; }
      openMail = mappedTab === 'mail' && itemId ? itemId : '';
      await load(true);
    },
    async pollNow() { await invoke('poll-now'); await load(true); },
    hide() { visible = false; stopLoadTicker(); },
    load,
    snapshot: () => snap,
  };
}

module.exports = { createCrew, statusPill, taskStatusPill, draftNote, size, crewUnread, buildThreads, renderTaskTodoCardHtml, patchCardList };
