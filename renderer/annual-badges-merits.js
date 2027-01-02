'use strict';

const categories = { breakthrough: '啃下的难题', expertise: '被求助专长', enablement: '隐形推进' };
const fields = [
  ['context', '背景与问题'], ['action', '我的动作'], ['evidence', '记录中可见进展/结果'], ['verifyNote', '待本人核实'],
];

function switcher(reading) {
  return `<div class="ab-pair-pills ab-self-pills" role="group" aria-label="我的画像">
    <button type="button" data-ab="merits-view" data-view="profile" aria-pressed="${!reading}">沟通画像</button>
    <button type="button" data-ab="merits-view" data-view="mbti" aria-pressed="${reading === 'mbti'}">职场 MBTI</button>
    <button type="button" data-ab="merits-view" data-view="merits" aria-pressed="${reading === true}">隐形战功（述职素材）</button></div>`;
}

// 导出/复制复盘文字，保留 STAR 结构与核实提示，不带原始段号、内部占位称呼和任务信息。
function markdown(draft, year, index) {
  const clean = text => String(text || '').replace(/\s+/g, ' ').trim().replace(/([\\`*_[\]<>])/g, '\\$1');
  const entry = item => {
    const metaParts = [];
    if (Array.isArray(item.months) && item.months.length) metaParts.push(`时间：${item.months.join('、')} 月`);
    const realPeers = (item.peers || []).filter(p => p && !/^伙伴\s*\d+$/.test(p));
    if (realPeers.length) metaParts.push(`协作/来源：${clean(realPeers.join('、'))}`);
    return [
      `### ${clean(item.title)}`,
      ...(metaParts.length ? [`> ${metaParts.join(' · ')}`] : []),
      ...fields.map(([key, label]) => `- **${label}**：${clean(item[key])}`),
    ].join('\n');
  };
  if (index !== undefined) return entry(draft.items[Number(index)]);
  const blocks = [`# ${year} 年度述职草稿`, '## 年度个人亮点', clean(draft.summary)];
  for (const [key, label] of Object.entries(categories)) {
    const group = draft.items.filter(item => item.category === key);
    if (group.length) blocks.push(`## ${label}`, ...group.map(entry));
  }
  return blocks.join('\n\n');
}

function progress(job, draft, { esc, num, took, live }) {
  if (job?.state === 'failed') return `<div class="ab-pair-status" role="alert">${esc(job.error || '这次没有整理完')}${draft ? ' 上一份草稿已保留。' : ''}</div>`;
  if (!live(job)) return '';
  const steps = {
    queued: '正在排队，稍后开始', local: '正在筛选工作对话片段',
    model: `正在提炼关键贡献……（已写 ${num(job.chars)} 字）`, verify: '正在核对依据',
  };
  return `<div class="ab-pair-status" role="status"><i class="ab-spin"></i><span>${steps[job.step] || steps.local}
    ${job.startedAt ? `<small data-ab-elapsed="${Number(job.startedAt)}">已用 ${took(Date.now() - job.startedAt)}</small>` : ''}</span>
    <button type="button" class="ab-btn" data-ab="cancel" data-id="${esc(job.id)}">取消</button></div>`;
}

function refChip(ref, refMap, attrs, esc) {
  const meta = refMap?.[ref];
  const fallbackLabel = String(ref).replace(/^(\d+):s(\d+)$/, '伙伴 $1 的第 $2 段');
  const label = meta
    ? [meta.m ? `${meta.m} 月` : '', meta.g ? `[群] ${meta.name}` : meta.name].filter(Boolean).join(' · ') || fallbackLabel
    : fallbackLabel;
  if (meta?.ck) {
    return `<button type="button" class="ab-ref-chip" data-ab="merits-context" ${attrs} data-ref="${esc(ref)}" title="点击查看前后原始聊天上下文">${esc(label)}</button>`;
  }
  return esc(fallbackLabel);
}

function groupPickerHtml(groupState, esc, num) {
  if (!groupState) return '';
  if (groupState.loading) return '<p class="ab-hint ab-merits-groups-tip">正在读取本机活跃项目群…</p>';
  const list = groupState.list || [];
  if (!list.length) return '';
  const selected = groupState.selected || new Set();
  const chips = list.map(g => {
    const on = selected.has(g.id);
    return `<button type="button" class="ab-chip${on ? ' mine' : ''}" data-ab="merits-group-toggle" data-id="${esc(g.id)}" aria-pressed="${on}" title="${esc(g.name)} · 我发言 ${num(g.mine)} 条 / 共 ${num(g.total)} 条">${esc(g.name)}<i>${num(g.mine)}条</i></button>`;
  }).join('');
  return `<details class="ab-merits-groups"${groupState.open ? ' open' : ''}><summary>分析范围：工作私聊 + 已选 ${selected.size} 个项目群（点此勾选或取消项目群）</summary>
    <div class="ab-chips">${chips}</div></details>`;
}

function card(item, i, attrs, esc, { editing = false, busy = false, refMap = null, regenBusy = false } = {}) {
  const months = (item.months || []).join('、'), refs = item.refs || [];
  const peers = (item.peers || []).join('、');
  const basis = [months && `涉及 ${esc(months)} 月`, peers && esc(peers), `${refs.length} 个片段`].filter(Boolean).join(' · ');
  if (editing) {
    const catOpts = Object.entries(categories).map(([k, label]) => `<option value="${k}"${item.category === k ? ' selected' : ''}>${label}</option>`).join('');
    return `<article class="ab-merit-card editing" data-merit-edit="${i}">
      <div class="ab-edit-form">
        <div class="ab-edit-row"><label>分类 <select data-edit-field="category">${catOpts}</select></label>
          <label>标题 <input type="text" data-edit-field="title" maxlength="80" value="${esc(item.title)}"></label></div>
        ${fields.map(([key, label]) => `<label>${label}<textarea rows="2" data-edit-field="${key}">${esc(item[key])}</textarea></label>`).join('')}
        <div class="ab-edit-actions">
          <button type="button" class="ab-btn pine" data-ab="merits-save-edit" ${attrs} data-i="${i}">保存修改</button>
          <button type="button" class="ab-btn" data-ab="merits-cancel-edit">取消</button>
        </div>
      </div></article>`;
  }
  const refHtml = refs.map(ref => refChip(ref, refMap, attrs, esc)).join(refMap ? ' ' : '、');
  return `<article class="ab-merit-card">
    <header><small>${esc(categories[item.category])}</small><h3>${esc(item.title)}</h3>
      <button type="button" class="ab-link" data-ab="merits-edit" ${attrs} data-i="${i}"${busy ? ' disabled' : ''}>编辑</button>
      <button type="button" class="ab-link" data-ab="merits-regen" ${attrs} data-i="${i}"${busy || regenBusy ? ' disabled' : ''}>${regenBusy ? '重写中…' : '重写'}</button>
      <button type="button" class="ab-link" data-ab="merits-copy" ${attrs} data-i="${i}">复制这条</button></header>
    ${fields.map(([key, label]) => `<p class="ab-merit-${key}"><b>${label}</b>${esc(item[key])}</p>`).join('')}
    <details><summary>看看记忆依据（${basis}）</summary>
      <div class="ab-ref-list">${refHtml}</div></details>
  </article>`;
}

function view(st, job, filter, helpers, extra = {}) {
  const { esc, num, live } = helpers, year = esc(st.season.year), draft = st.merits;
  const { editing = null, groupState = null, regenJob = null } = extra;
  const attrs = draft ? `data-id="${esc(draft.id)}" data-at="${esc(draft.at)}"` : '';
  const busy = live(job) || live(regenJob);
  const start = live(job) ? '' : `<button type="button" class="ab-btn ${draft ? 'ghost' : 'gold'}" data-ab="merits-start" ${attrs}>${draft ? '重新整理' : `整理 ${year} 隐形战功`}</button>`;
  const tools = draft ? `<div class="ab-cta"><button type="button" class="ab-btn gold" data-ab="merits-copy" ${attrs}>复制整份述职草稿</button>
    <button type="button" class="ab-btn ghost" data-ab="merits-export-md" ${attrs}>导出 Markdown (.md)</button>
    ${start}<button type="button" class="ab-merits-remove" data-ab="merits-remove" ${attrs}>删除</button></div>` : '';
  const status = `<div class="ab-merits-status-host">${progress(job, draft, helpers)}${live(regenJob) ? `<div class="ab-pair-status" role="status"><i class="ab-spin"></i><span>正在重写单条战功……</span><button type="button" class="ab-btn" data-ab="cancel" data-id="${esc(regenJob.id)}">取消</button></div>` : ''}</div>`;
  const groupPicker = groupPickerHtml(groupState, esc, num);
  let body;
  if (!draft) {
    body = `<div class="ab-merits-intro"><h3>那些差点忘掉的战功</h3>
      <p>从高频工作私聊与活跃项目群中梳理你啃下的难题、常被求助的专长和帮团队推进的贡献。</p>
      <p>每条标出依据的月份、协作伙伴和片段，支持点开原话上下文、行内编辑与导出 Markdown。</p>${groupPicker}${status}${start}</div>`;
  } else {
    const filters = Object.entries({ all: '全部', ...categories }).map(([key, label]) =>
      `<button type="button" data-ab="merits-filter" data-category="${key}" aria-pressed="${key === filter}">${label}</button>`).join('');
    const cards = draft.items.map((item, i) => filter === 'all' || item.category === filter
      ? card(item, i, attrs, esc, { editing: editing?.kind === 'item' && editing.index === i, busy, refMap: draft.refMap || null, regenBusy: live(regenJob) && regenJob.index === i }) : '').join('');
    const privCount = draft.groupCount && draft.peerCount >= draft.groupCount ? draft.peerCount - draft.groupCount : draft.peerCount;
    const scope = [
      [draft.scopeFrom, draft.scopeTo].filter(Boolean).join(' 至 '),
      privCount && `${num(privCount)} 位伙伴`,
      draft.groupCount && `含 ${num(draft.groupCount)} 个项目群`,
      draft.msgCount && `从 ${num(draft.msgCount)} 条消息中抽样`,
      draft.usedImports && '含导入记录',
    ].filter(Boolean).join(' · ');
    const summaryBlock = editing?.kind === 'summary'
      ? `<div class="ab-merits-summary editing" data-merit-edit="summary"><h3>年度个人亮点</h3>
          <textarea rows="3" data-edit-field="summary">${esc(draft.summary)}</textarea>
          <div class="ab-edit-actions"><button type="button" class="ab-btn pine" data-ab="merits-save-summary" ${attrs}>保存总述</button>
          <button type="button" class="ab-btn" data-ab="merits-cancel-edit">取消</button></div></div>`
      : `<div class="ab-merits-summary"><header><h3>年度个人亮点</h3><button type="button" class="ab-link" data-ab="merits-edit-summary" ${attrs}${busy ? ' disabled' : ''}>编辑</button></header>${esc(draft.summary)}</div>`;
    body = `${status}${groupPicker}<div class="ab-merits-scope">${draft.hasNewer ? '<b>有新记录，可重整</b>' : ''}
      <p>${esc(scope)}</p>${esc(draft.caveat)}</div>
      ${summaryBlock}
      <div class="ab-pair-pills ab-pair-styles" role="group" aria-label="按贡献分类">${filters}</div>
      ${cards || '<p class="ab-hint">这次没找到这类记录，试试其他分类。</p>'}`;
  }
  const reader = esc(JSON.stringify(['merits', draft?.id, draft?.at, filter, job?.id, editing?.kind, editing?.index]));
  return `<section class="ab-person ab-self ab-merits"><div class="ab-person-left">
    <span>${year} · 年终述职素材</span><h2>隐形战功</h2>${tools}</div>
    <div class="ab-person-right" data-reader="${reader}">${switcher(true)}${body}</div></section>`;
}

module.exports = { switcher, view, markdown, progress };
