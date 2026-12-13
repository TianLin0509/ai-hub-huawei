'use strict';
// 团队周报只读写当前设备上的草稿。回复正文和导出的文本均按纯文本处理。
const sourceLabels = new Map([
  ['self', '本人填写'],
  ['agent', '分身草稿，未经本人确认'],
  ['edited', '我整理的草稿，未经本人确认'],
  ['empty', '未回复'],
]);

// 日期键是本机的日历日。按日历加减以避开 UTC 日期偏移和夏令时切换。
function localDate(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value + 'T12:00:00');
    if (dateKey(date) !== value) throw new RangeError('日期无效');
    return date;
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new RangeError('日期无效');
  return date;
}

function dateKey(date) {
  return [String(date.getFullYear()).padStart(4, '0'), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')].join('-');
}

function weekKey(date = new Date()) {
  const monday = localDate(date);
  monday.setDate(monday.getDate() - (monday.getDay() + 6) % 7);
  return dateKey(monday);
}

function mondayOf(key) {
  if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(key) || weekKey(key) !== key) {
    throw new RangeError('请使用该周周一的日期');
  }
  return localDate(key);
}

function shiftWeek(key, n) {
  if (!Number.isInteger(n)) throw new RangeError('周数应为整数');
  const date = mondayOf(key);
  date.setDate(date.getDate() + 7 * n);
  if (!Number.isFinite(date.getTime())) throw new RangeError('日期超出范围');
  return dateKey(date);
}

const headings = [
  ['progress', /^(?:本周(?:工作)?(?:进展|完成情况|成果|小结|总结|完成)|工作进展|当前进展|主要进展|进展|已完成|本周)/],
  ['plan', /^(?:下周(?:工作)?(?:计划|安排|目标|重点)|下一步(?:计划|安排|工作)?|后续计划|计划|下周)/],
  ['blocker', /^(?:(?:需要|需)(?:协助|协调|支持|帮助)(?:事项)?|待协助|问题与风险|困难与诉求|阻塞项?|卡点|困难|风险|协助|求助)/],
];

function headingOf(line) {
  // 只认行首的整段标题，普通句子里的“计划”或“风险”仍归当前段。
  const title = line.trim().replace(/^#{1,6}\s*/, '')
    .replace(/^(?:[-+*•]\s+|[（(]?[一二三四五六七八九十\d]+[.)）、]\s*)/, '')
    .replace(/^(?:\*\*|__)\s*/, '');
  const bracketed = title.startsWith('【') || title.startsWith('[');
  const body = bracketed ? title.slice(1) : title;
  for (const [field, pattern] of headings) {
    const matched = pattern.exec(body);
    if (!matched) continue;
    let rest = body.slice(matched[0].length).trimStart();
    if (bracketed) {
      if (!/^[】\]]/.test(rest)) continue;
      rest = rest.slice(1).trimStart();
    }
    rest = rest.replace(/^(?:\*\*|__)\s*/, '');
    if (rest && !bracketed && !/^[：:]/.test(rest)) continue;
    return [field, rest.replace(/^[：:](?:\*\*|__)?\s*/, '')];
  }
  return null;
}

function parseBrief(text) {
  const parts = { progress: [], plan: [], blocker: [] };
  let field = 'progress';
  for (const line of String(text ?? '').split(/\r\n?|\n/)) {
    const heading = headingOf(line);
    if (!heading) parts[field].push(line);
    else {
      field = heading[0];
      if (heading[1]) parts[field].push(heading[1]);
    }
  }
  return Object.fromEntries(Object.entries(parts).map(([key, lines]) => [key, lines.join('\n').trim()]));
}

function clean(value) {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
}

function composeWeekly(week, rows) {
  const sunday = mondayOf(week);
  sunday.setDate(sunday.getDate() + 6);
  const sections = ['团队周报  ' + week + ' 至 ' + dateKey(sunday)];
  for (const row of rows) {
    const name = clean(row.name).replace(/\n/g, ' ') || '未命名成员';
    const label = sourceLabels.get(row.source) || '来源未核实，未经本人确认';
    const lines = [name + '（' + label + '）'];
    if (clean(row.lastPlan)) lines.push('上周计划\n' + clean(row.lastPlan));
    if (row.source !== 'empty') {
      lines.push('本周进展\n' + (clean(row.progress) || '未填写'), '下周计划\n' + (clean(row.plan) || '未填写'));
      if (clean(row.blocker)) lines.push('需要协助\n' + clean(row.blocker));
    }
    sections.push(lines.join('\n'));
  }
  return sections.join('\n\n');
}

function identity(id) {
  if (!((typeof id === 'string' && id.trim()) || Number.isFinite(id))) throw new Error('缺少周报所属的成员信息');
  return String(id);
}

function draft(data) {
  if (!data || !sourceLabels.has(data.source)) throw new Error('周报草稿来源无效');
  const result = { source: data.source, replyId: String(data.replyId ?? ''), updatedAt: data.updatedAt ?? Date.now() };
  if (!Number.isFinite(result.updatedAt)) throw new Error('周报草稿时间无效');
  for (const field of ['progress', 'plan', 'blocker']) {
    if (data[field] != null && typeof data[field] !== 'string') throw new Error('周报草稿内容无效');
    result[field] = data[field] ?? '';
  }
  return result;
}

function createNotebook(storage, ownerId) {
  const owner = identity(ownerId);
  function key(week, id) {
    mondayOf(week);
    return 'teammates.weekly.v1:' + JSON.stringify([owner, week, identity(id)]);
  }
  return {
    read(week, id) {
      const raw = storage.getItem(key(week, id));
      if (raw == null) return null;
      return draft(JSON.parse(raw));
    },
    save(week, id, data) {
      const saved = draft(data);
      storage.setItem(key(week, id), JSON.stringify(saved));
      return saved;
    },
    remove(week, id) {
      storage.removeItem(key(week, id));
    },
  };
}

module.exports = { weekKey, shiftWeek, parseBrief, composeWeekly, createNotebook };
