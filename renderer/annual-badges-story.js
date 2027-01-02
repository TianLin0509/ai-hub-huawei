'use strict';

const styles = { warm: '自然走心', witty: '有梗一点', sincere: '克制真诚' };
const key = account => String(account ?? '').trim().toLowerCase();
function matchStoryAccount(itemAccount, aliases, targetAccount) {
  const target = key(targetAccount);
  return !!target && (key(itemAccount) === target || (Array.isArray(aliases) && aliases.some(a => key(a) === target)));
}

// 只沿当前卡片给出的账号找稿件和任务。旧版 state 没有 stories。
function resolve(st, account, selection = {}) {
  const matches = x => Object.hasOwn(styles, x.style) && matchStoryAccount(x.account, x.aliases, account);
  const stories = (st.stories || []).filter(matches);
  const jobs = (st.jobs || []).filter(j => j.kind === 'story' && matches(j) && ['queued', 'running', 'failed'].includes(j.state));
  const own = matchStoryAccount(selection.account, [], account);
  const active = jobs.find(j => j.state !== 'failed');
  const available = style => stories.some(s => s.style === style) || jobs.some(j => j.style === style);
  const style = (own && available(selection.style) && selection.style) || active?.style || jobs.at(-1)?.style
    || (available('warm') ? 'warm' : stories[0]?.style) || 'warm';
  const story = stories.find(s => s.style === style);
  const job = jobs.find(j => j.style === style && j.state !== 'failed') || jobs.find(j => j.style === style);
  return { account, style, story, job, active, reading: !!(story || job) && !(own && selection.data) };
}

function detail(info, esc, num) {
  const button = '<button class="ab-link" type="button" data-ab="story-outline">看看哪天聊得最投机</button>';
  if (!info) return button;
  if (info.busy) return '正在本机统计… <button type="button" class="ab-link" data-ab="outline-stop">停止</button>';
  if (info.error) return esc(info.error) + ' ' + button;
  const b = info.best;
  return `可取材的私聊覆盖 ${info.months} 个月，${info.mutual} 天互相发过消息。` +
    (b ? `${b.month} 月 ${b.day} 日有一段 ${num(b.n)} 条的对话，你们轮流接话 ${num(b.turns)} 次。` : '') +
    (info.long ? '写故事时，AI 可以先挑想细读的日期。' : '记录较短，可以直接按月取材。');
}
function card(view, { esc, num, took, name, year, count, info, editing = false }) {
  const { account, style, story, job, active, reading } = view;
  const attrs = `data-account="${esc(account)}" data-name="${esc(name)}"`;
  const open = (label, cls) => `<button type="button" class="${cls}" data-ab="story-open" ${attrs} data-style="${style}">${label}</button>`;
  if (!account) return { main: '', head: '', body: '' };
  const main = story || active ? '' : open('写我们这一年', 'ab-btn gold');
  if (!story && !job) {
    const head = `<div class="ab-pair-intro"><span>这一年你们聊了 ${num(count)} 条。用古法或 Agent 写一篇《你与 ${esc(name)} 的 ${year}》，颁一个默契奖，再送一句年末寄语。</span>${open('开始写', 'ab-btn pine')}</div>`;
    return { main, head: head + '<p class="ab-hint" role="status">' + detail(info, esc, num) + '</p>', body: '' };
  }
  const toggle = (data, label) => `<button type="button" data-ab="story-view" data-view="${data}" aria-pressed="${reading === (data === 'read')}">${label}</button>`;
  const head = `<div class="ab-pair-bar"><div class="ab-pair-pills" aria-label="查看内容">${toggle('read', '这一年的故事')}${toggle('data', '往来数据')}</div></div>`;
  if (!reading) return { main, head, body: '' };
  const pills = Object.entries(styles).map(([k, label]) =>
    `<button type="button" data-ab="story-style" ${attrs} data-style="${k}" aria-pressed="${k === style}">${label}</button>`).join('');
  let progress = '';
  if (job?.state === 'failed') {
    progress = `<div class="ab-pair-status" role="alert">${esc(job.error || '这次没有写完')}${story ? '，上次的故事还在。' : ''}${open('重试', 'ab-btn')}</div>`;
  } else if (job) {
    const step = { queued: '正在排队，稍后开始', select: 'AI 正在逐月挑选想细读的日子', model: `找到值得记住的片段，正在写……（已写 ${num(job.chars)} 字）`, verify: '正在核对故事里的细节' };
    progress = `<div class="ab-pair-status" role="status"><i class="ab-spin"></i><span>${step[job.step] || '正在翻看你们这一年的对话'}
      ${job.startedAt ? `<small data-ab-elapsed="${Number(job.startedAt)}">已用 ${took(Date.now() - job.startedAt)}</small>` : ''}</span>
      <button type="button" class="ab-btn" data-ab="cancel" data-id="${esc(job.id)}">取消</button></div>`;
  }
  const body = `<article class="ab-pair"><div class="ab-pair-pills ab-pair-styles" aria-label="换个写法">${pills}</div>
    <div class="ab-pair-byline">你与 ${esc(name)} 的 ${year}${story?.selected ? ' · AI 从 ' + num(story.monthsRead) + ' 个月的目录中选了 ' + num(story.selected) + ' 处，合计读了 ' + num(story.passages) + ' 段' : ''}${story?.hasNewer ? ' · 有新记录，可重写' : ''}${story?.partialNote ? ' · ' + esc(story.partialNote) : ''}</div>
    ${progress}${story ? (editing ? editForm(story, esc) : draft(story, esc, active)) : ''}</article>`;
  return { main, head, body };
}

function editForm(story, esc) {
  return `<div class="ab-edit-form" data-story-edit="${esc(story.id)}">
    <label>标题<input type="text" data-edit-field="title" maxlength="50" value="${esc(story.title)}"></label>
    ${story.paragraphs.map((p, i) => `<label>第 ${i + 1} 段<textarea rows="3" data-edit-para="${i}">${esc(p.text)}</textarea></label>`).join('')}
    ${story.award ? `<div class="ab-edit-row"><label>默契奖称号<input type="text" data-edit-field="awardTitle" maxlength="30" value="${esc(story.award.title)}"></label>
      <label>颁奖词<input type="text" data-edit-field="awardText" maxlength="140" value="${esc(story.award.text)}"></label></div>` : ''}
    <label>年末寄语<textarea rows="2" data-edit-field="wish">${esc(story.wish || '')}</textarea></label>
    <div class="ab-edit-actions"><button type="button" class="ab-btn pine" data-ab="story-save-edit">保存修改</button>
      <button type="button" class="ab-btn" data-ab="story-cancel-edit">取消</button></div>
  </div>`;
}

function draft(story, esc, active) {
  const paragraphs = story.paragraphs.map(p => {
    const months = [...new Set((p.months || []).filter(m => Number.isInteger(m) && m >= 1 && m <= 12))];
    return `<p>${esc(p.text)}</p>${months.length ? `<details><summary>看看记忆依据</summary>${months.join('、')} 月 · ${p.refs?.length || 0} 个片段</details>` : ''}`;
  }).join('');
  const hasAward = !!(story.award?.title && story.award?.text), hasWish = !!story.wish;
  return `<h2>${esc(story.title)}</h2>${paragraphs}
    ${hasAward ? `<section class="ab-pair-award"><small>年度默契奖</small><h3>${esc(story.award.title)}</h3>${esc(story.award.text)}</section>` : ''}
    ${hasWish ? `<div class="ab-pair-wish"><small>有句话想送给你</small>${esc(story.wish)}</div>` : ''}
    <footer>${hasWish ? '<button type="button" class="ab-btn" data-ab="story-copy">复制寄语</button>' : ''}
      ${hasWish || hasAward ? '<button type="button" class="ab-btn pine" data-ab="story-card">做成明信片</button>' : ''}
      ${active ? '' : '<button type="button" class="ab-link" data-ab="story-edit">编辑</button><button type="button" class="ab-link" data-ab="story-rewrite">重写</button><button type="button" class="ab-link" data-ab="story-remove">删除这篇</button>'}
    </footer>`;
}

module.exports = { styles, matchStoryAccount, resolve, card };
