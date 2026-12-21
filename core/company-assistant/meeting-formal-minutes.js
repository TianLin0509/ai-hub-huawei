'use strict';
// 「会议纪要」按钮（2026-12-21）：按模板把这场会整理成一份可直接发出的正式纪要。
// 模板取自真实好纪要的共同骨架：头部信息表 → 会议结论 → 分议题纪要（要点 + ——负责人）→ 遗留问题表（事项/责任人/计划完成时间）。
// 用户的要求是「不用过于美观，井井有条、关键信息都记录体现出来」，所以只规定结构和底线，不规定排版细节。
const fs = require('node:fs');
const path = require('node:path');
const { compactEvents } = require('./meeting-context');

const KIND = 'minutes';
const LABEL = '整理会议纪要';
const FILE = '会议纪要-正式版.md';
// 问答后台的会议材料上限是 6 万字（main/ask-aside/service.js MAX_MEETING_CONTEXT），超了会从中间裁掉；这里先按 5.6 万字自己裁，
// 保住开头的会议信息和整份纪要条目，原话只裁中段并写明。
const MAX_CONTEXT = 56000;

const TEMPLATE = [
  '请把这场会议整理成一份正式会议纪要，会后直接发给与会人。要求井井有条、关键信息不遗漏、简洁（读者两分钟能看完），不追求排版美观。',
  '只依据会议材料（纪要条目 + 原话 + 重点标记）；材料里没有的不编造，负责人或时间不明确写「待定」。',
  '只输出纪要正文，不要开场白和结尾客套，严格按下面的 Markdown 结构：',
  '',
  '# 会议纪要：<会议主题>',
  '',
  '| 项目 | 内容 |',
  '| --- | --- |',
  '| 会议主题 | <主题> |',
  '| 会议时间 | <日期 起止时间> |',
  '| 与会人 | <原话中能认出的与会人；认不出写「见会议通知」> |',
  '| 记录人 | 会议助手整理 |',
  '',
  '## 一、会议结论',
  '3–5 条编号短句，每条一句话写一个已定的结论；有量化目标、增益或路径就写出数字和对比对象（例如「90T → 45T → 10T」「相比基线下降约 8%」）。',
  '',
  '## 二、议题纪要',
  '按议题分小节「### 议题 N：<议题名>」，每个议题下编号列 2–6 条要点：',
  '- 关键事实和数据写全数字；',
  '- 结论只写最终说法，会上改过的写「最终定为 X（原定 Y）」，不复述讨论过程；',
  '- 需要谁做的事，在该条末尾写「——负责人」。',
  '不重复「会议结论」里已写的句子；闲聊和与工作无关的话不写；很小的事项合并到最后的「### 其他」小节，一句话一条。',
  '',
  '## 三、遗留问题及后续动作',
  '| 序号 | 事项 | 责任人 | 计划完成时间 |',
  '| --- | --- | --- | --- |',
  '| 1 | <要做什么，写到能验收> | <姓名或「待定」> | <时间或「待定」> |',
  '只列会上明确要有人去做的事；同一人的同一件事合并成一行；一般不超过 10 行。',
  '',
  '## 四、待确认事项',
  '会上没有定论、且会影响后续工作的问题，最多 5 条，编号列出；没有就省略本节。',
  '',
  '其他规则：全文一般 800–2000 字，长会不超过 3000 字；不写 [事件 N]、[D2] 这类编号；发言人名字与材料一致；中文书写。',
].join('\n');

const HINT = '按问题里的模板输出完整会议纪要正文；只依据会议材料，缺的信息写「待定」；不写事件编号和纪要条目编号。';

function pad(n) { return String(n).padStart(2, '0'); }
function stamp(ms) { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; }
function clock(ms) { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }

// 会议基本信息：标题、起止时间、时长、发言人名单（给模型填头部表）。
function header(m, names = {}) {
  const start = Number(m.startedAt) || 0, dur = Math.max(Number(m.capturedMs) || 0, Number(m.recording?.savedThrough) || 0);
  const who = [...new Set(Object.values(names || {}).map(s => String(s || '').trim()).filter(Boolean))];
  return [
    `会议标题：${m.title || '未命名会议'}`,
    start ? `会议时间：${stamp(start)}${dur ? ` – ${clock(start + dur)}（约 ${Math.max(1, Math.round(dur / 60000))} 分钟）` : ''}` : '',
    who.length ? `已识别的发言人：${who.join('、')}（「发言人N」表示没改名的声音）` : '',
  ].filter(Boolean).join('\n');
}

// 会议材料：基本信息 + 整份纪要条目 + 全部原话与重点（过长时裁中段，并提示完整原话文件）。
function material(m, { names = {}, summary = '', glossaryLine = '', allFile = '' } = {}) {
  const said = (m.events || []).filter(e => ['transcript', 'mark'].includes(e.kind));
  const head = [glossaryLine, header(m, names), '会议理解（会中整理的纪要条目）：', summary || '尚未整理出纪要条目', `全部原话与重点（共 ${said.length} 条；[序号] mm:ss 发言人或音轨 文本）：`].filter(Boolean).join('\n');
  let body = compactEvents(said, names);
  const room = MAX_CONTEXT - head.length - 200;
  if (body.length > room) {
    const keep = Math.max(2000, room), front = Math.floor(keep * 0.4);
    body = body.slice(0, front) + `\n【原话过长，中间部分已省略${allFile ? `；完整原话在当前目录的 ${allFile}` : ''}】\n` + body.slice(-(keep - front));
  }
  return `${head}\n${body || '（还没有转写出的原话）'}`;
}

// 生成完成后存进会议材料文件夹（同名覆盖，重答的旧版本保留在回答历史里）。先写临时文件再替换，写一半不会弄坏上一版。
// 返回 { file } 或 { error }（白话原因）；失败不影响回答本身。
function save(dir, m, answer) {
  const text = String(answer || '').replace(/\[(?:事件\s*\d+(?:\s*[,，]\s*\d+)*|画面\s*\d+:\d{2})\]/g, '').trim();
  if (!text) return { error: '纪要是空的，没有保存' };
  const target = path.join(dir, FILE), tmp = target + '.tmp-' + process.pid;
  try { fs.writeFileSync(tmp, text + '\n', 'utf8'); fs.renameSync(tmp, target); return { file: FILE }; }
  catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件删不掉不影响 */ }
    const busy = ['EBUSY', 'EPERM', 'EACCES'].includes(error.code);
    return { error: busy ? `${FILE} 正被其他程序打开，没能覆盖` : error.code === 'ENOSPC' ? '磁盘空间不足，没能保存' : `保存失败：${error.message}` };
  }
}

// 只有一个默认文字「重点」的标记不算内容（没写字直接点了「记重点」）。
function hasMaterial(m) { return (m.events || []).some(e => (e.kind === 'transcript' || (e.kind === 'mark' && String(e.text || '').trim() !== '重点')) && String(e.text || '').trim()) || !!String(m.summary || '').trim(); }
// 同一场会同一时刻只整理一份（新建、重新整理、重试三个入口共用）。
function busyOther(m, exceptId = '') { return (m.answers || []).some(q => q.kind === KIND && q.id !== exceptId && ['queued', 'running'].includes(q.state)); }

module.exports = { KIND, LABEL, FILE, TEMPLATE, HINT, MAX_CONTEXT, header, material, save, hasMaterial, busyOther };
