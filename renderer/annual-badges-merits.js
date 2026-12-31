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

// 只复制复盘文字，保留核实提示，不带伙伴编号、引用标识和任务信息。
function markdown(draft, year, index) {
  const clean = text => String(text || '').replace(/\s+/g, ' ').trim().replace(/([\\`*_[\]<>])/g, '\\$1');
  const entry = item => [`### ${clean(item.title)}`, ...fields.map(([key, label]) => `- **${label}**：${clean(item[key])}`)].join('\n');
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
    model: `正在提炼关键贡献……（已写 ${num(job.chars)} 字）`, verify: '正在核对依据与防夸大',
  };
  return `<div class="ab-pair-status" role="status"><i class="ab-spin"></i><span>${steps[job.step] || steps.local}
    ${job.startedAt ? `<small data-ab-elapsed="${Number(job.startedAt)}">已用 ${took(Date.now() - job.startedAt)}</small>` : ''}</span>
    <button type="button" class="ab-btn" data-ab="cancel" data-id="${esc(job.id)}">取消</button></div>`;
}

function card(item, i, attrs, esc) {
  const months = (item.months || []).join('、'), refs = item.refs || [];
  return `<article class="ab-merit-card">
    <header><small>${esc(categories[item.category])}</small><h3>${esc(item.title)}</h3>
      <button type="button" class="ab-link" data-ab="merits-copy" ${attrs} data-i="${i}">复制这条</button></header>
    ${fields.map(([key, label]) => `<p class="ab-merit-${key}"><b>${label}</b>${esc(item[key])}</p>`).join('')}
    <details><summary>看看记忆依据（${months ? `涉及 ${esc(months)} 月 · ` : ''}${refs.length} 个片段）</summary>
      ${refs.map(ref => esc(String(ref).replace(/^(\d+):s(\d+)$/, '伙伴 $1 的第 $2 段'))).join('、')}</details>
  </article>`;
}

function view(st, job, filter, helpers) {
  const { esc, num, live } = helpers, year = esc(st.season.year), draft = st.merits;
  const attrs = draft ? `data-id="${esc(draft.id)}" data-at="${esc(draft.at)}"` : '';
  const start = live(job) ? '' : `<button type="button" class="ab-btn ${draft ? 'ghost' : 'gold'}" data-ab="merits-start" ${attrs}>${draft ? '重新整理' : `整理 ${year} 隐形战功`}</button>`;
  const tools = draft ? `<div class="ab-cta"><button type="button" class="ab-btn gold" data-ab="merits-copy" ${attrs}>复制整份述职草稿</button>
    ${start}<button type="button" class="ab-merits-remove" data-ab="merits-remove" ${attrs}>删除</button></div>` : '';
  const status = progress(job, draft, helpers);
  let body;
  if (!draft) {
    body = `<div class="ab-merits-intro"><h3>那些差点忘掉的战功</h3>
      <p>从高频工作私聊中梳理你啃下的难题、常被求助的专长和帮团队推进的贡献。</p>
      <p>每条标出依据的月份和片段数，尚需核实的结果会单独标出。仅本机私密保存，不出公开海报。</p>${status}${start}</div>`;
  } else {
    const filters = Object.entries({ all: '全部', ...categories }).map(([key, label]) =>
      `<button type="button" data-ab="merits-filter" data-category="${key}" aria-pressed="${key === filter}">${label}</button>`).join('');
    const cards = draft.items.map((item, i) => filter === 'all' || item.category === filter ? card(item, i, attrs, esc) : '').join('');
    const scope = [ [draft.scopeFrom, draft.scopeTo].filter(Boolean).join(' 至 '), draft.peerCount && `${num(draft.peerCount)} 位伙伴`,
      draft.msgCount && `从 ${num(draft.msgCount)} 条消息中抽样`, draft.usedImports && '含导入记录' ].filter(Boolean).join(' · ');
    body = `${status}<div class="ab-merits-scope"><strong>仅本机私密保存 · 不提供公开分享图</strong>${draft.hasNewer ? '<b>有新记录，可重整</b>' : ''}
      <p>${esc(scope)}</p>${esc(draft.caveat)}</div>
      <div class="ab-merits-summary"><h3>年度个人亮点</h3>${esc(draft.summary)}</div>
      <div class="ab-pair-pills ab-pair-styles" role="group" aria-label="按贡献分类">${filters}</div>
      ${cards || '<p class="ab-hint">这次没找到这类记录，试试其他分类。</p>'}`;
  }
  // 从长稿底部重整时回到进度和取消按钮，同一任务的流式更新保留阅读位置。
  const reader = esc(JSON.stringify(['merits', draft?.id, draft?.at, filter, job?.id]));
  return `<section class="ab-person ab-self ab-merits"><div class="ab-person-left">
    <span>${year} · 年终述职素材</span><h2>隐形战功</h2>${tools}</div>
    <div class="ab-person-right" data-reader="${reader}">${switcher(true)}${body}</div></section>`;
}

module.exports = { switcher, view, markdown };
