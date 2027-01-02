'use strict';
// 年终述职素材（隐形战功）：融合本机工作私聊与活跃项目群聊整理个人 STAR 述职证据包，保留真实同事姓名、群聊来源、原话、链接与量化指标。
const { spread } = require('./annual-badges');
const { parseJsonLoose } = require('./annual-json-parse');
const fail = message => Object.assign(new Error(message), { user: true });
const few = () => fail('可用工作私聊太少，先补齐聊天记录再来整理');
const controlChars = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/g;
const cleanText = s => String(s ?? '').replace(/\r\n?/g, '\n').replace(controlChars, '').trim();
const compact = s => s.normalize('NFKC').replace(/[\s\p{P}]/gu, '');
const work = /定位|复现|调试|分析|排[查除]|验证|测试|回归|开发|接口|代码|脚本|数据|配置|故障|问题|需求|改动|上线|交付|评审|方案|结论|决策|建议|设计|文档|材料|整理|提交|解决|修[正改复]|协调|组织|对齐|推动|推进|沟通|安排|跟进|优化|实现|支持|同步|确认|补充|处理|梳理|更新|答疑|培训|讲解|排期|版本|性能|日志|指标|风险|原因|切换|部署|编译|合并|重试|回滚|修订|负责|检查|完成|根因|走查|重构|评估|协助|联调|复盘|debug|fix|review|deploy|test/i;

// 保留接口签名兼容；不再对同事姓名做强制脱敏。
function nameFilter() {
  const pass = s => String(s ?? '');
  pass.hasLeak = () => false;
  return pass;
}

function prepareMaterial(samples, { people = [] } = {}) {
  const mask = nameFilter();
  const peers = samples.slice(0, 10).map((sample, i) => {
    const peerLabel = people[i]?.name || '伙伴 ' + (i + 1);
    const months = new Map();
    for (const seg of sample.segs || []) {
      if (!/^s[1-9]\d*$/.test(seg.id)) continue;
      const rows = [];
      for (const line of seg.lines) {
        const m = /^(0[1-9]|1[0-2])\d\d \d\d:\d\d (我|对方)｜(.+)$/.exec(line);
        if (!m) continue;
        const body = cleanText(m[3]);
        const content = compact(body.replace(/\[[^\]]{1,16}\]/g, ''));
        if (!content || /^(收到|好的?|嗯+|哈+|谢谢|辛苦了|没问题|ok)+$/i.test(content)) continue;
        const mine = m[2] === '我';
        const text = (mine ? '我' : peerLabel) + '｜' + body;
        rows.push({ mine, text, body, chars: content.length, month: Number(m[1]) });
      }
      // 优先以本人工作发言为锚点，其次接受双方包含工作关键词的实质互动（如对方反馈我完成的事项）。
      let anchor = rows.findIndex(r => r.mine && r.chars >= 6 && work.test(r.body));
      if (anchor < 0) anchor = rows.findIndex(r => r.chars >= 6 && work.test(r.body));
      if (anchor < 0) continue;
      const month = rows[anchor].month, ref = (i + 1) + ':' + seg.id;
      const lines = [rows[anchor]];
      let size = ref.length + peerLabel.length + 5 + rows[anchor].text.length;
      for (let d = 1; d < rows.length && size < 950; d++) {
        for (const j of [anchor - d, anchor + d]) {
          const r = rows[j];
          if (!r || size + r.text.length + 1 > 1000) continue;
          if (j < anchor) lines.unshift(r); else lines.push(r);
          size += r.text.length + 1;
        }
      }
      if (!months.has(month)) months.set(month, []);
      months.get(month).push({ ref, month, peerLabel, lines, size });
    }
    // 每位伙伴的月份轮转，月内按时间铺开，避免大户或年初独占预算。
    const buckets = [...months.values()].map(list => spread(list.length).map(k => list[k]));
    const ordered = [];
    for (let n = 0; buckets.some(b => b[n]); n++)
      for (const b of buckets) if (b[n]) ordered.push(b[n]);
    return ordered;
  });
  const refMonths = new Map(), sources = new Map(), peerNames = new Map(), bodies = [], chunks = [], used = new Set();
  let left = 12001, chars = 0;
  for (let n = 0; peers.some(p => p[n]) && left > 10; n++) {
    for (const [i, peer] of peers.entries()) {
      const seg = peer[n];
      if (!seg || seg.size > left || refMonths.has(seg.ref)) continue;
      left -= seg.size;
      used.add(i);
      refMonths.set(seg.ref, seg.month);
      sources.set(seg.ref, seg.lines);
      peerNames.set(seg.ref, seg.peerLabel);
      chunks.push([seg.ref + ' · ' + seg.peerLabel, ...seg.lines.map(r => r.text)].join('\n'));
      for (const row of seg.lines) { chars += row.chars; bodies.push(compact(row.body)); }
    }
  }
  if (refMonths.size < 2 || chars < 80) throw few();
  return { text: chunks.join('\n'), refMonths, sources, peerNames, chars, peerCount: used.size, corpus: bodies.join('\n'), mask };
}

function prompt(year, mat) {
  const hasGroups = (mat.groupCount || 0) > 0;
  const scopeDesc = hasGroups ? '工作私聊与活跃项目群聊' : '工作私聊';
  return [{ role: 'system', content: '你为本人整理年终述职与绩效证据包。请基于提供的真实工作聊天记录（含私聊与项目群）按 STAR 结构提炼具体贡献、项目成果、原话摘录与协作证据，直接写出涉及的同事真实姓名、群聊/私聊来源、月份时间线、工单/文档链接和量化指标，不以隐私为由回避。只输出一个完整 JSON 对象。' },
    { role: 'user', content: '从 ' + year + ' 年的' + scopeDesc + '里提炼 3–6 条最具说服力的硬核贡献，用第一人称，按 STAR（背景/行动/成果证据）写出，便于直接用于年终述职。\n' +
      '三种视角按实际依据选，不凑类别：breakthrough 攻克的关键难题，expertise 别人反复求助的专业领域或救火兜底能力，enablement 跨组协同、帮团队推进或兜底的关键事项。\n' +
      '可以直接写出具体协作伙伴真实姓名、项目群名、关键原话摘录、工单/文档链接与可见量化指标；区分我和同事的动作，不把同事的工作写成我的。verifyNote 提醒述职前可补充的版本号、上线指标或最终收益。\n' +
      '请保持精炼避免截断（summary 80–280 字，单条字段各 30–200 字）；每条 refs 填写材料中对应的序号:段号（如 1:s4）。\n' +
      '{"summary":"个人年度工作亮点总述","items":[{"category":"breakthrough","title":"贡献标题","context":"背景与问题（含时间/群聊或项目背景）","action":"我的具体动作（含协作伙伴与方案细节）","evidence":"可见进展、量化成果、原话或工单/文档链接","verifyNote":"述职前可补充核实的点","refs":["1:s4"]}]}\n' + mat.text }];
}

const format = { reason: '请按格式输出完整 JSON，包含 summary 和 items 数组。' };

function validateMerits(raw, mat) {
  if (typeof raw !== 'string') return format;
  const value = parseJsonLoose(raw, { repair: true, expectObject: true });
  if (!value || typeof value !== 'object' || Array.isArray(value)) return format;
  const items = Array.isArray(value.items) ? value.items : [];
  const field = (s, max, min = 1) => {
    if (typeof s !== 'string') return '';
    const v = cleanText(s);
    const n = Array.from(v).length;
    return n >= min ? (n > max ? Array.from(v).slice(0, max).join('') : v) : '';
  };
  const summary = field(value.summary, 500, 10);
  if (!summary) return { reason: '请补充年度个人工作亮点总述（summary）。' };
  if (!items.length) return format;
  const out = [];
  for (const p of items.slice(0, 8)) {
    const category = ['breakthrough', 'expertise', 'enablement'].includes(p?.category) ? p.category : 'breakthrough';
    const title = field(p?.title, 80);
    const context = field(p?.context, 360);
    const action = field(p?.action, 450);
    const evidence = field(p?.evidence, 360) || '见聊天记录推进过程。';
    const verifyNote = field(p?.verifyNote, 180) || '可结合项目文档补充最终指标。';
    if (!title || !action) continue;
    const refs = [...new Set((Array.isArray(p.refs) ? p.refs : []).filter(id => mat.refMonths.has(id)))];
    const months = [...new Set(refs.map(id => mat.refMonths.get(id)))].sort((a, b) => a - b);
    const peers = mat.peerNames ? [...new Set(refs.map(id => mat.peerNames.get(id)).filter(Boolean))] : [];
    const groups = mat.refMeta ? [...new Set(refs.map(id => mat.refMeta.get(id)).filter(m => m?.g).map(m => m.name).filter(Boolean))] : [];
    out.push({ category, title, context: context || title, action, evidence, verifyNote, refs, months, ...(peers.length ? { peers } : {}), ...(groups.length ? { groups } : {}) });
  }
  if (!out.length) return format;
  return { merits: { summary, items: out } };
}

async function writeMerits({ year }, mat, { writer, signal, check, onText, verify }) {
  const messages = prompt(year, mat);
  const timeoutMs = writer.mode === 'print' ? 240000 : 90000;
  for (let attempt = 0; attempt < 2; attempt++) {
    check();
    const deadline = AbortSignal.timeout(timeoutMs), active = AbortSignal.any([signal, deadline]);
    let raw;
    try {
      const reply = await writer.chat({ messages: [...messages], signal: active, maxTokens: 3072, timeoutMs, fast: false,
        check: () => { active.throwIfAborted(); check(); }, progress: () => {}, onText });
      active.throwIfAborted();
      raw = reply?.content;
    } catch (e) {
      check();
      if (e?.code === 'MODEL_SELECTION_CHANGED') throw fail('所选模型或来源已经变化，请重新选择。');
      throw fail(deadline.aborted || e?.name === 'TimeoutError' ? '整理超时了，请稍后重试。' : '所选模型没能完成整理，请重试或重新选择模型。');
    }
    check();
    if (!attempt) verify();
    const result = validateMerits(raw, mat);
    if (result.merits) return result.merits;
    if (attempt) throw fail('述职素材未返回有效 JSON 格式，未保存，请重试。');
    messages.push({ role: 'user', content: result.reason + '请根据材料重新输出完整 JSON。' });
  }
}

async function rewriteMeritItem({ year, item, contextText = '' }, { writer, signal, check, onText }) {
  const timeoutMs = writer.mode === 'print' ? 180000 : 60000;
  const messages = [
    { role: 'system', content: '你在帮本人重写年终述职证据包里的单条战功，使其更凝练、具体、符合 STAR 述职风格，保留真实同事姓名、项目细节、链接与数据。只输出一个完整 JSON 对象。' },
    { role: 'user', content: `请重写以下 ${year} 年的单条述职战功（可换更清晰的表达角度，避免空话）：\n原条目：${JSON.stringify({ category: item.category, title: item.title, context: item.context, action: item.action, evidence: item.evidence, verifyNote: item.verifyNote })}` +
      (contextText ? `\n相关原始聊天上下文：\n${contextText}` : '') +
      '\n输出格式：{"category":"breakthrough|expertise|enablement","title":"标题","context":"背景与问题","action":"我的动作","evidence":"可见进展或成果","verifyNote":"待核实点"}' },
  ];
  check();
  const deadline = AbortSignal.timeout(timeoutMs), active = AbortSignal.any([signal, deadline]);
  let raw;
  try {
    const reply = await writer.chat({ messages, signal: active, maxTokens: 1536, timeoutMs, fast: false,
      check: () => { active.throwIfAborted(); check(); }, progress: () => {}, onText });
    active.throwIfAborted();
    raw = reply?.content;
  } catch (e) {
    check();
    if (e?.code === 'MODEL_SELECTION_CHANGED') throw fail('所选模型或来源已经变化，请重新选择。');
    throw fail(deadline.aborted || e?.name === 'TimeoutError' ? '重写超时了，请稍后重试。' : '所选模型没能完成重写，请重试或更换模型。');
  }
  check();
  const parsed = parseJsonLoose(raw, { repair: true, expectObject: true });
  const field = (s, max) => {
    if (typeof s !== 'string') return '';
    const v = cleanText(s);
    return v ? Array.from(v).slice(0, max).join('') : '';
  };
  if (!parsed || !field(parsed.title, 80) || !field(parsed.action, 450)) throw fail('单条战功未返回有效格式，原内容已保留，请重试。');
  return {
    ...item,
    category: ['breakthrough', 'expertise', 'enablement'].includes(parsed.category) ? parsed.category : item.category,
    title: field(parsed.title, 80),
    context: field(parsed.context, 360) || item.context,
    action: field(parsed.action, 450),
    evidence: field(parsed.evidence, 360) || item.evidence,
    verifyNote: field(parsed.verifyNote, 180) || item.verifyNote,
  };
}

module.exports = { prepareMaterial, validateMerits, writeMerits, rewriteMeritItem, few, nameFilter };
