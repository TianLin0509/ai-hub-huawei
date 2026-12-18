'use strict';
// 只在用户主动生成时读本人长期档案。原文抽样只交给主进程回调，不进统计结果。
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setImmediate: yieldLoop } = require('node:timers/promises');
const { sameAccount, sameStrict, valid } = require('../self-distill/self-ids');
const { ignoreMatcher } = require('./data');
const { cleanSeedName } = require('./identity');
const { sensitiveHit, isAutoReply, TITLE } = require('../avatar/rules');
const DAY = 86400000, ZONE = 8 * 3600000;
const day = t => new Date(t + ZONE).toISOString().slice(0, 10);
const privateName = s => /人事|人力资源|薪酬|绩效|薪资|保密|机密|职级|密码|机器人|助手|服务号|系统通知|HRBP|\bHR\b/i.test(s);
function hasTitle(value) {
  const s = String(value).normalize('NFKC').replace(/[\s\u200b-\u200f\ufeff]/g, '');
  return TITLE.test(s) || /职级|职务|级别|工程师|专家|专员|技师|事务员|研究员|上级|下级|领导|下属|老板|员工|组长|处长|负责人|[\d一二三四五六七八九十两壹贰叁肆伍陆柒捌玖拾]+[级职]|职等|职称|职衔|级干部/i.test(s) ||
    /(?:^|[^a-z0-9])(?:[PMLT](?:[4-9]|[12]\d)|[12]\d[AB])(?:$|[^a-z0-9])/i.test(s);
}
function displayName(seed, id) {
  const name = cleanSeedName(String(seed || ''), id);
  return /^[\p{Script=Han}·]{2,8}$/u.test(name) && !privateName(name) &&
    !hasTitle(name) ? name : '';
}

// 文本不进入结果。每段由对方明确提出的工作需求开始，超过半小时或新请求即结束。
function indicators(r, mine) {
  const s = String(r.t || '').trim();
  const item = { at: r.at, mine };
  if ((r.ct && !/^(?:TEXT|TEXT_MSG|TEXT_MESSAGE)$/i.test(r.ct)) ||
      !s || /^(?:>|引用|转发|回复|\[|https?:)|[「」“”]|(?:无需|不必|不要|不用|不能|不打算|没法|无法)/.test(s)) return item;
  if (!mine) {
    item.ask = /请|麻烦|帮忙|能否|需要|帮我|能不能/.test(s) &&
      /需求|方案|报告|数据|计划|进度|评审|问题|文档|项目|版本|材料|接口|交付|测试/.test(s);
    return item;
  }
  item.goal = /目标是|想解决|希望达到|验收标准|想要什么|预期是什么|要解决什么/.test(s) && /[?？吗呢]/.test(s);
  item.action = /(?:我来|我会|我负责|我先|由我|我今天|我明天).{0,18}(?:发|整理|确认|核对|检查|跟进|提交|回复|同步|汇总|交付|处理|修改|更新|测试|验证|排查|准备|分析)/.test(s) && !/[?？]/.test(s);
  item.time = /今晚|今天|明天|后天|今早|明早|上午|下午|晚上|周[一二三四五六日天]|下周|\d{1,2}[:：点时日号]/.test(s);
  item.thank = /谢谢|辛苦|感谢/.test(s);
  return item;
}

function summarize(items) {
  items.sort((a, b) => a.at - b.at);
  const days = new Set(), lunch = new Set(), requests = [];
  let m = 0, thanks = 0, prev = 0, segment;
  for (const x of items) {
    const d = Math.floor((x.at + ZONE) / DAY);
    days.add(d);
    const h = (x.at + ZONE) % DAY / 3600000;
    if (h >= 11 && h < 14) lunch.add(d);
    if (x.at - prev > 1800000) segment = null;
    prev = x.at;
    if (x.ask) segment = { goal: false, action: false, time: false };
    if (!x.mine) continue;
    m++;
    if (x.thank) thanks++;
    if (!segment || x.goal === undefined) continue;
    if (!segment.replied) { segment.replied = true; requests.push(segment); }
    if (!segment.action && x.goal) segment.goal = true;
    if (x.action) segment.action = true;
    if (x.time) segment.time = true;
  }
  // 均匀覆盖时间轴，同一个人最多占四段。
  const samples = requests.length <= 4 ? requests : [0, 1, 2, 3].map(i => requests[Math.round(i * (requests.length - 1) / 3)]);
  const n = items.length, r = n - m, d = days.size, gap = Math.abs(m - r);
  let tag = '对话伙伴', story = '有过 ' + d + ' 天的消息往来。';
  if (m && r && gap <= n * .1) { tag = '默契搭档'; story = gap ? '双方发的消息只差 ' + gap + ' 条。' : '双方发的消息一样多。'; }
  else if (lunch.size >= 3 && lunch.size * 2 >= d) { tag = '午间伙伴'; story = '有 ' + lunch.size + ' 天在午间有消息。'; }
  else if (thanks >= 3) { tag = '暖心伙伴'; story = '你有 ' + thanks + ' 条消息表达了谢意。'; }
  else if (d >= 10) tag = '常聊伙伴';
  return { n, m, r, d, tag, story, thanks, lunch: lunch.size, samples, first: items[0].at, last: items[n - 1].at };
}

function profile(top) {
  const rows = top.flatMap(p => p.samples);
  const count = rows.length, peers = top.filter(p => p.samples.length).length;
  const goal = rows.filter(x => x.goal).length, action = rows.filter(x => x.action).length;
  const timed = rows.filter(x => x.action && x.time).length;
  return { count, peers, goal, action, timed, missing: action - timed };
}

// 在实际时间跨度上划六个窗口，各挑最接近中点的一条，尽量保留相邻的另一方回复。
function excerpts(items) {
  const rows = items.filter(x => x.text);
  if (!rows.length) return [];
  const start = rows[0].at, width = (rows.at(-1).at - start + 1) / 6;
  const windows = new Map();
  rows.forEach((x, i) => {
    const k = Math.floor((x.at - start) / width), distance = Math.abs(x.at - start - (k + .5) * width);
    if (!windows.has(k) || distance < windows.get(k).distance) windows.set(k, { i, distance });
  });
  const picked = new Set();
  for (const { i } of windows.values()) {
    picked.add(i);
    const j = [i+1,i-1].find(j => rows[j] && rows[j].mine !== rows[i].mine && Math.abs(rows[j].at - rows[i].at) <= 1800000);
    if (j !== undefined) picked.add(j);
  }
  return [...picked].sort((a,b) => a-b).map(i => [day(rows[i].at), rows[i].mine ? '我' : '对方', rows[i].text]);
}

async function analyze(archive, owner, settings, { now = Date.now(), signal, onSamples } = {}) {
  if (!owner || archive.owner() !== owner || settings.archive === false) throw Error('unavailable');
  const ignore = ignoreMatcher(settings);
  const isMine = account => sameAccount(account, owner) || settings.extraIds?.some(x => sameStrict(account, x)) === true;
  const start = Date.UTC(new Date(now + ZONE).getUTCFullYear(), 0, 1) - ZONE;
  const index = JSON.parse(await fs.promises.readFile(path.join(archive.root(owner), 'index.json'), 'utf8'));
  if (index.owner !== owner || !index.convs || Array.isArray(index.convs) || typeof index.convs !== 'object') throw Error('account');
  const top = [];
  let first = Infinity, last = 0, skipped = 0, partial = false, eligible = 0;
  for (const [id, meta] of Object.entries(index.convs)) {
    signal?.throwIfAborted();
    const alias = index.names?.[id];
    if (!valid(id) || meta?.group !== false || isMine(id) || privateName(meta.name) || privateName(alias) || privateName(id) ||
        ignore?.({ id, name: meta.name }) || ignore?.({ id, name: alias }) ||
        settings.ignoreConversations?.some(c => c?.id && (sameAccount(id, c.id) || sameAccount(c.id, id)))) continue;
    const seen = new Set(), items = [];
    const name = displayName(alias || meta.name, id);
    let lines = 0, sensitive = false, mentions = 0;
    try {
      const input = fs.createReadStream(archive.file(owner, id), { encoding: 'utf8', signal });
      const reader = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of reader) {
          if (++lines % 512 === 0) { await yieldLoop(); signal?.throwIfAborted(); }
          let row;
          try { row = JSON.parse(line); } catch { skipped++; continue; }
          // 人事会话整段排除，不能因为消息跨年而放开同一会话。
          if (sensitiveHit(row?.t) === '人事' || /职级|薪资|绝密|HRBP|人事|人力资源/i.test(row?.t)) { sensitive = true; break; }
          if (!Number.isSafeInteger(row?.at) || row.at <= 0) { skipped++; continue; }
          if (row.at < start || row.at > now) continue;
          const key = String(row.id ?? '');
          // 与分身使用相同的账号写法规则。私聊另一端和本人都匹配时宁可丢弃。
          const mine = isMine(row.a), other = sameAccount(row.a, id);
          if (!key || /^\d+-\d+$/.test(key) || !valid(row.a) || mine === other ||
              (row.m && !mine) || /RECALL|REVOKE|SYSTEM|NOTIFY|NOTICE|ROBOT/i.test(row.ct) ||
              /撤回了一条消息|消息已撤回/.test(row.t) || isAutoReply(row.t) || sensitiveHit(row.t)) { skipped++; continue; }
          if (seen.has(key)) continue;
          seen.add(key);
          const item = indicators(row, mine);
          if ((!row.ct || /^(?:TEXT|TEXT_MSG|TEXT_MESSAGE)$/i.test(row.ct)) && typeof row.t === 'string') {
            if (mine && name && row.t.includes(name)) mentions++;
            if (onSamples && !/https?:|密码|机密|保密|api[_ -]?key|bearer\s|sk-[\w-]{12,}|^\s*(?:>|引用|转发|\[)/i.test(row.t))
              item.text = Array.from(row.t.trim().slice(0, 144)).slice(0, 72).join('');
          }
          items.push(item);
        }
      } finally { reader.close(); input.destroy(); }
    } catch (e) {
      signal?.throwIfAborted();
      if (!['ENOENT', 'EBUSY', 'EACCES', 'EPERM', 'EIO'].includes(e.code)) throw e;
      partial = true;
      continue;
    }
    if (sensitive) continue;
    if (meta.backfill !== 'done' || meta.lastError || meta.resume || meta.count > lines) partial = true;
    if (!items.length) continue;
    const p = summarize(items);
    first = Math.min(first, p.first); last = Math.max(last, p.last); eligible++;
    p.name = name;
    p.mentions = mentions;
    if (onSamples) p.excerpts = excerpts(items);
    top.push(p);
    top.sort((a, b) => b.n - a.n || b.d - a.d);
    if (top.length > 10) top.pop();
  }
  signal?.throwIfAborted();
  if (archive.owner() !== owner) throw Error('account');
  if (!top.length) return { empty: true, skipped, partial };
  const work = profile(top);
  const people = top.map(({ samples, excerpts, first, last, ...p }, i) => ({ ...p, i }));
  onSamples?.(top.map(p => p.excerpts));
  return { people, work, first: day(first), last: day(last), eligible, skipped, partial };
}
module.exports = { analyze, hasTitle };
