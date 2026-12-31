'use strict';
// 只渲染固定文案和现有按钮。查询内容、服务错误仍由各页面转义后展示。
const Scenes = require('./annual-badges-scenes');

const location = key => `<span class="ab-location">${Scenes.sceneName(key)}</span>`;
const steps = lines => `<ol class="ab-guide-steps">${lines.map(t => `<li>${t}</li>`).join('')}</ol>`;

function cover() {
  return steps(['用本机记录，可从 WeLink 补齐', '本机几秒出报告，最多 12 页', '用古法或 Agent 写故事和来信']);
}

function self(st) {
  const r = st.top?.result;
  const [title, hint, action, button] = !st.ready
    ? ['看看你的沟通习惯', '请先登录 WeLink 电脑版，用本机私聊生成画像。', 'recheck-login', '重新检测']
    : !r && !st.cover?.privates && !st.imports?.rows
      ? st.imports?.autoAvailable
        ? ['你习惯怎样聊天？', '从 WeLink 电脑版获取聊天记录后，在本机生成画像。', 'import', '一键获取全年记录']
        : ['你习惯怎样聊天？', '导入 WeLink 电脑版的聊天记录后，在本机生成画像。', 'import-manual', '手动导入']
    : !r ? ['你习惯怎样聊天？', '本机生成年度报告时，会一起算出画像。', 'start-local', '生成年度报告']
    : !r.report ? ['重新统计，更新画像', '只需几秒，已写好的徽章会保留。', 'start-report', '重新统计']
    : ['还需要一些聊天记录', '生成画像至少需发过 100 条私聊、有 30 次有效回复和 20 次对话开场。', 'start-top', '读聊天写画像'];
  const dims = [['昼 · 夜', '活跃时段'], ['快 · 稳', '回复速度'], ['起 · 接', '谁先开口'], ['简 · 详', '消息长短']];
  return `<section class="ab-guide ab-self-guide"><div class="ab-guide-paper">
    <p class="ab-kicker">沟通人格预览</p><h2>${title}</h2><p>${hint}</p>
    <dl>${dims.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>
    <button type="button" class="ab-btn pine" data-ab="${action}">${button}</button></div>${location('self')}</section>`;
}

function search({ ready, imports }) {
  if (!ready) return '<div class="ab-search-note">请先登录 WeLink 电脑版。<br><button type="button" class="ab-link" data-ab="recheck-login">重新检测</button></div>';
  const ids = imports?.autoGroup === false ? '姓名或工号' : '姓名、工号或群号';
  const hint = imports?.autoAvailable ? '点姓名自动操作 WeLink 导出，约半分钟。不发消息，未读会变已读。' : '只在本机统计，不发消息。';
  return `<div class="ab-search-note"><b>支持搜${ids}</b>${hint}</div>`;
}

function person({ imports }) {
  const group = imports?.autoGroup !== false;
  const tips = [imports?.autoAvailable ? '单聊看全年故事与每月热力' : '单聊看往来故事与每月热力'];
  if (group) tips.push('群聊看年度发言排行');
  if (imports?.autoAvailable) tips.push('自动导出从 1 月 1 日至今的聊天记录');
  return `<section class="ab-empty ab-guide ab-person-guide"><div class="ab-guide-paper">
    <p class="ab-kicker">单独看</p><h2>想回顾和谁的这一年？</h2>
    <ul>${tips.map(t => `<li>${t}</li>`).join('')}</ul></div>${location('day')}</section>`;
}

function noLetter() {
  return `<p class="ab-cover-line warn">本机还没有会话记录</p>${steps(['导入 WeLink 私聊，在写信时选「古法撰写」', '也可以和公司 Agent 聊一聊，或先看年度报告、徽章墙'])}`;
}

module.exports = { cover, self, search, person, noLetter, location };
