'use strict';
// 年度报告的本机统计（2026-12-23）：不需要 Agent、不联网，读档案时顺手数出来。
// 只留下次数、时刻、短语和关键词；聊天原文不进结果。每个数字都能从本机记录里重新数出来，不做「超过百分之几的人」这类没有依据的比较。
const DAY = 86400000, ZONE = 8 * 3600000, MIN = 60000;
const dayNo = at => Math.floor((at + ZONE) / DAY), hourOf = at => (at + ZONE) % DAY / 3600000;
const dateOf = n => new Date(n * DAY).toISOString().slice(0, 10);
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), k = s.length >> 1; return s.length % 2 ? s[k] : Math.round((s[k - 1] + s[k]) / 2); };
const PLACEHOLDER_MSG = /^\[(?:卡片消息|卡片|语音|表情|链接|视频|合并转发|聊天记录|位置|名片|动画表情|语音通话|视频通话|小程序|红包|转账|群公告|系统消息|待办|日程|任务|投票|邮件|文件消息|图片消息|语音消息|视频消息|链接消息|位置消息|voice|video|sticker|card|link)(?:[:：][^\]]{0,32})?\]$/i;
const PLACEHOLDER_INLINE = /\[(?:卡片消息|卡片|图片|文件|语音|表情|链接|视频|合并转发|聊天记录|位置|名片|动画表情|语音通话|视频通话|小程序|红包|转账|群公告|系统消息|引用|转发|待办|日程|任务|投票|邮件|文件消息|图片消息|语音消息|视频消息|链接消息|位置消息|image|file|voice|video|sticker|card|link)(?:[:：][^\]]{0,32})?\]/gi;
const kindOf = (ct, t) => (!ct || /^(?:TEXT|TEXT_MSG|TEXT_MESSAGE)$/i.test(ct) ? (/^\[图片\]?/.test(t) ? 'image' : /^\[文件\]?/.test(t) ? 'file' : PLACEHOLDER_MSG.test(t) ? 'other' : 'text') : /IMAGE|PIC/i.test(ct) ? 'image' : /FILE/i.test(ct) ? 'file' : 'other');

// 口头禅：固定词表，按「有这句话的消息条数」数。
const PHRASES = [['收到', /收到/], ['好的', /好的|好滴|好哒/], ['OK', /(?<![a-z])ok(?![a-z])/i], ['嗯嗯', /嗯嗯/], ['哈哈', /哈哈/], ['谢谢', /谢谢|多谢|感谢/], ['辛苦了', /辛苦/], ['没问题', /没问题/], ['可以的', /可以的/], ['稍等', /稍等|等一下/], ['马上', /马上/], ['我看看', /我看看|我看下|我看一下/],
  ['在吗', /在吗|在不在/], ['麻烦了', /麻烦/], ['不好意思', /不好意思|抱歉/], ['加油', /加油/], ['明白', /明白/], ['是的', /是的|对的/], ['没事', /没事/], ['厉害', /厉害|牛啊|太强了|太牛了/], ['搞定', /搞定/], ['来了', /^来了/], ['晚安', /晚安/], ['早上好', /早上好|早啊|^早$/]];

// 关键词：系统自带的中文分词，按「提到它的消息条数」数。常用虚词、口头禅、人名、网址、凭据都不算。
const STOP = new Set(('这个 那个 什么 怎么 就是 然后 可以 没有 我们 你们 他们 现在 一下 还是 如果 因为 所以 但是 不过 已经 应该 可能 需要 知道 觉得 时候 今天 明天 昨天 后天 上午 下午 晚上 早上 中午 刚才 刚刚 一个 两个 几个 这样 那样 这边 那边 这里 那里 出来 起来 下来 上去 过来 进去 回来 看看 看下 看到 一起 有点 不是 不要 不用 不能 不会 是不是 有没有 能不能 要不要 可不可以 哪个 哪里 为什么 多少 ' +
  '自己 大家 别人 所有 其他 或者 而且 只是 只有 只要 还有 以及 关于 对于 比较 非常 特别 真的 感觉 直接 先生 好的 收到 谢谢 感谢 辛苦 麻烦 哈哈 哈哈哈 嗯嗯 没事 没问题 不好意思 稍等 马上 在吗 明白 是的 对的 搞定 来了 晚安 加油 厉害 目前 之前 之后 以后 以前 后面 前面 上面 下面 里面 外面 最后 最近 开始 结束 继续 完成 一直 主要 告诉 建议 时间 问题 改完 一块 一遍 发给 发你 发我 看过 处理 情况 东西 内容 部分 地方 方面 事情 一次 第一 第二 一些 一样 一点 有些 那么 这么 多么 怎样 如何 请问 图片 文件 链接 语音 表情 引用 转发 回复 卡片消息 卡片 合并转发 聊天记录 视频 动画表情 小程序 系统消息 群公告 位置 名片 红包 转账 语音通话 视频通话 文件消息 图片消息 语音消息 视频消息 链接消息 ok yes no the and for you is to of in it com www http https').split(/\s+/));
const SINGLE_STOP = /[的了是我你他她它在把和就都也还有不要会能可以这那哪什么吗呢吧啊哦呀嗯哈好行对没去来到说看给让被跟与及或但而且很太更最再又才刚只一二三四五六七八九十几个次条份天年月日号点分时上下里外前后左右中大小多少请等先后把用做为于以从向得地着过人事想问发写做比改帮块条位只该]/;
// 以人称、副词开头的多半是半句话，不是词
const HALF = /^[我你他她它这那先再还也都就很太把被又才刚每各]|[了的吗呢吧着过]$/;
let segmenter; const seg = () => (segmenter ||= new Intl.Segmenter('zh', { granularity: 'word' }));
const MAX_WORD_CHARS = 3000000;
function wordsIn(text) {
  const out = new Set(); let run = '';
  const flush = () => { if (run.length >= 2 && run.length <= 4) out.add(run); run = ''; };
  for (const { segment: w, isWordLike } of seg().segment(text)) {
    // 分词偶尔把两个字的词拆成单字（文、档）：相邻的实义单字拼回去
    if (/^[\u4e00-\u9fff]$/.test(w) && !SINGLE_STOP.test(w)) { run += w; continue; }
    flush();
    if (isWordLike && (/^[\u4e00-\u9fff]{2,6}$/.test(w) || /^[a-z][a-z0-9+#-]{1,14}$/i.test(w) && !/^[a-z]{1,3}\d{5,}$/i.test(w))) out.add(/^[a-z]/i.test(w) ? w.toUpperCase() : w);
  }
  flush();
  return out;
}

// 数关键词前先把不该露面的去掉：凭据（先打码再截断，免得截在半个密钥上）、存档时已隐去的占位、系统消息占位符（如 [卡片消息]）、网址、域名、文件名、邮箱
const plain = s => require('./annual-badges').maskSecrets(s.slice(0, 800)).replace(PLACEHOLDER_INLINE, ' ').replace(/\[已(?:打码|隐去)[^\]]*\]/g, ' ').replace(/[\w.+-]+@[\w.-]+/g, ' ').replace(/(?:[\w-]+\.)+[a-z][a-z0-9]{1,9}(?:[/:?#]\S*)?/gi, ' ').replace(/[\w.-]*[/\\][\w./\\-]+/g, ' ').slice(0, 300);
// keywords：只看一个人时不出关键词，不用分词
function createReport({ keywords: wantWords = true } = {}) {
  const people = [], words = new Map(), phrase = PHRASES.map(() => 0);
  const T = { sent: 0, chars: 0, haha: 0, laugh: 0, ask: 0, wow: 0, image: 0, file: 0, longest: 0 };
  let wordChars = 0;
  // 一位伙伴：take 逐条喂（可乱序），done 在消息按时间排好后算节奏。
  function person(id) {
    const P = { id, thanks: 0, haha: 0, chars: [0, 0], texts: [0, 0], image: 0, file: 0, ask: 0, days: new Map() };
    return {
      take(row, mine) {
        const t = typeof row.t === 'string' ? row.t : '', k = kindOf(row.ct, t.trim());
        if (mine) T.sent++;
        if (k === 'image' || k === 'file') { P[k]++; if (mine) T[k]++; return; }
        if (k !== 'text') return;
        // 引用、转发的行是别人的话，网址不算打的字
        const own = t.split('\n').filter(l => !/^\s*(?:>|引用|转发|「.{0,40}」\s*$)/.test(l)).join('\n').replace(/https?:\/\/\S+/gi, ' ').trim();
        if (!own) return;
        const len = Array.from(own.replace(/\s+/g, '')).length, side = mine ? 0 : 1;
        P.chars[side] += len; P.texts[side]++;
        if (/哈{2,}/.test(own)) P.haha++;
        if (/谢谢|多谢|感谢|辛苦/.test(own)) P.thanks++;
        if (!mine) { if (/[?？]/.test(own)) P.ask++; return; }
        T.chars += len; if (len > T.longest && len <= 2000) T.longest = len;
        const laughs = own.match(/哈{2,}/g); if (laughs) { T.haha++; for (const x of laughs) T.laugh = Math.max(T.laugh, x.length); }
        if (/[?？]/.test(own)) T.ask++; if (/[!！]/.test(own)) T.wow++;
        PHRASES.forEach(([, re], i) => { if (re.test(own)) phrase[i]++; });
        if (wantWords && wordChars < MAX_WORD_CHARS) { const s = plain(own); wordChars += s.length; for (const w of wordsIn(s)) words.set(w, (words.get(w) || 0) + 1); }
      },
      done(items, p, { complete = true } = {}) {
        const reply = [[], []], hours = Array(24).fill(0), week = Array(7).fill(0), months = Array(12).fill(0);
        let late = null, early = null, prev = null, wait = null, gap = null;
        for (const x of items) {
          const d = dayNo(x.at), h = hourOf(x.at);
          P.days.set(d, (P.days.get(d) || 0) + 1);
          const date = new Date(x.at + ZONE); months[date.getUTCMonth()]++; week[date.getUTCDay()]++;
          if (x.mine) {
            hours[Math.floor(h)]++;
            // 凌晨 5 点前算前一晚；5 点起算新的一天
            const n = h < 5 ? h + 24 : h;
            if ((!late || n > late.n) && n >= 20) late = { n, at: x.at };
            if (h >= 5 && h < 12 && (!early || h < early.n)) early = { n: h, at: x.at };
          }
          if (prev) {
            if (complete && x.at - prev.at >= 45 * DAY && (!gap || x.at - prev.at > gap.ms)) gap = { ms: x.at - prev.at, at: x.at };
            // 对方说完第一句到这边开口，4 小时内才算在回话
            if (x.mine !== prev.mine) { const ms = x.at - wait; if (ms >= 0 && ms <= 4 * 3600000) reply[x.mine ? 0 : 1].push(ms); wait = x.at; }
            // 同一个人隔了半小时又说话，是另起的话头：从新话头开始算
            else if (x.at - prev.at > 30 * MIN) wait = x.at;
          } else wait = x.at;
          prev = x;
        }
        Object.assign(P, { n: p.n, m: p.m, r: p.r, d: p.d, first: p.first, last: p.last, openMe: p.openMe, openThem: p.openThem, lateN: p.late, weekend: p.weekend, lunch: p.lunch, hours, week, months, late, early, reply, gap, complete });
        let top = null; for (const [d, n] of P.days) if (!top || n > top.n) top = { d, n };
        P.topDay = top; people.push(P);
        return P;
      },
    };
  }
  function finish(topIds, { names = [], hide = [] } = {}) {
    if (!people.length) return null;
    const ref = id => { const i = topIds.indexOf(id); return i < 0 ? null : i; };
    const days = new Map(), hours = Array(24).fill(0), months = Array(12).fill(0), week = Array(7).fill(0);
    let late = null, early = null, openMe = 0, openThem = 0, received = 0, weekend = 0; const mine = [];
    // 一部分人补了全年、其余只有近几个月时，月份走势只看有全年的那些人（满 5 位或占大头），报告里写明按几位算，不然没补的人会把后几个月抬高
    const sure = people.filter(P => P.complete), rows = a => a.reduce((t, P) => t + P.n, 0), base = sure.length && sure.length < people.length && (sure.length >= 5 || rows(sure) >= rows(people) * .6) ? sure : people;
    for (const P of base) P.months.forEach((n, k) => { months[k] += n; });
    for (const P of people) {
      for (const [d, n] of P.days) days.set(d, (days.get(d) || 0) + n);
      P.hours.forEach((n, h) => { hours[h] += n; }); P.week.forEach((n, k) => { week[k] += n; });
      if (P.late && (!late || P.late.n > late.n)) late = { ...P.late, who: P.id };
      if (P.early && (!early || P.early.n < early.n)) early = { ...P.early, who: P.id };
      openMe += P.openMe; openThem += P.openThem; received += P.r; weekend += P.weekend; for (const x of P.reply[0]) mine.push(x);
    }
    const list = [...days].sort((a, b) => a[0] - b[0]);
    let streak = { n: 0 }, cur = 0, last = -9;
    for (const [d] of list) { cur = d === last + 1 ? cur + 1 : 1; last = d; if (cur > streak.n) streak = { n: cur, to: dateOf(d), from: dateOf(d - cur + 1) }; }
    const [bd, bn] = list.reduce((a, b) => (b[1] > a[1] ? b : a));
    const with_ = people.map(P => [P.id, P.days.get(bd) || 0]).sort((a, b) => b[1] - a[1])[0];
    const total = T.sent + received, clock = x => (x ? { date: new Date(x.at + ZONE).toISOString().slice(0, 10), time: new Date(x.at + ZONE).toISOString().slice(11, 16), who: ref(x.who) } : null);
    // 回话快慢：样本够了才说
    const speed = (side, least = 20) => people.filter(P => P.reply[side].length >= least && ref(P.id) !== null).map(P => ({ who: ref(P.id), ms: median(P.reply[side]), n: P.reply[side].length })).sort((a, b) => a.ms - b.ms)[0] || null;
    const mid = mine.length >= 30 ? median(mine) : null;
    // 人名：全名、去姓的名、前两个字都不算关键词；忽略名单里的人和忽略词也一样
    const nameWords = new Set(names.filter(Boolean).flatMap(n => { const s = String(n).normalize('NFKC').trim(); return [s, s.toUpperCase(), ...s.toUpperCase().split(/[^A-Z0-9]+/), ...(s.match(/[\u4e00-\u9fff]{2,4}/g) || []).flatMap(c => [c, c.slice(1), c.slice(-2), c.slice(0, 2)])]; }));
    const off = hide.map(x => String(x || '').trim().toUpperCase()).filter(Boolean), hiddenWord = w => off.some(x => x.includes(w.toUpperCase()) || w.toUpperCase().includes(x));
    const keywords = [...words].filter(([w, n]) => n >= 3 && !STOP.has(w) && !STOP.has(w.toLowerCase()) && !HALF.test(w) && !nameWords.has(w) && !hiddenWord(w)).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 28).map(([w, n]) => ({ w, n }));
    const phrases = PHRASES.map(([w], i) => ({ w, n: phrase[i] })).filter(x => x.n >= 3).sort((a, b) => b.n - a.n).slice(0, 6);
    const stats = { total, sent: T.sent, received, people: people.length, days: days.size, chars: T.chars, avg: T.sent ? T.chars / Math.max(1, people.reduce((t, P) => t + P.texts[0], 0)) : 0, haha: T.haha, laugh: T.laugh, ask: T.ask, wow: T.wow, image: T.image, file: T.file, longest: T.longest, weekend, openMe, openThem };
    return { v: 1, ...stats, avg: Math.round(stats.avg * 100) / 100, daily: list.map(([d, n]) => [dateOf(d), n]), hours, months, ...(base === people ? {} : { monthsOf: base.length }), week, streak, busiest: { date: dateOf(bd), n: bn, who: ref(with_[0]), whoN: with_[1] },
      late: clock(late), early: clock(early), reply: mid === null ? null : { ms: mid, quick: mine.filter(x => x <= MIN).length, n: mine.length }, fastMe: speed(0), fastThem: speed(1),
      phrases, keywords, persona: persona({ hours, mid, openMe, openThem, avg: stats.avg, sent: T.sent }) };
  }
  return { person, finish, people };
}

// ---------- 沟通人格：四个维度各二选一，每一边都来自一个数 ----------
const TYPES = { 昼快起简: ['发令枪', '话不多，一开口事情就动起来了'], 昼快起详: ['开场白大师', '开口就把来龙去脉讲清楚，很少需要再问一遍'], 昼快接简: ['秒回小太阳', '谁来找你，都能很快等到一句回应'], 昼快接详: ['及时雨', '有人开口，你马上接住，还把能想到的都补上'],
  昼稳起简: ['掌舵人', '一句话定好方向，然后稳稳推进'], 昼稳起详: ['总策划', '想明白了才开口，一开口就是完整的一段'], 昼稳接简: ['定海神针', '不急着回，但回了就算数'], 昼稳接详: ['慢炖思想家', '等你一会儿是值得的，回来的总是一整段想法'],
  夜快起简: ['夜航灯', '别人收工的时候，你点亮下一步'], 夜快起详: ['深夜编剧', '灵感在晚上到，消息一段接一段'], 夜快接简: ['午夜闪电', '晚上找你，也很快就有回应'], 夜快接详: ['深夜电台', '晚上有人想聊，你接得快，还聊得细'],
  夜稳起简: ['月下棋手', '夜里想清楚一步，再轻轻落子'], 夜稳起详: ['星夜写信人', '白天太吵，你把话留到晚上，写得认真'], 夜稳接简: ['守夜人', '话很少，可大家知道你在'], 夜稳接详: ['深海潜水员', '沉下去想，再带着完整的答案浮上来'] };
const NIGHT = 15; // 20 点后的消息占到 15% 才算「夜」：正常上班的人晚上也会回几条，不能都算夜猫子
function persona({ hours, mid, openMe, openThem, avg, sent }) {
  if (sent < 100 || mid === null || openMe + openThem < 20) return null;
  const sum = (a, b) => hours.slice(a, b).reduce((x, y) => x + y, 0), all = sum(0, 24) || 1, late = (sum(20, 24) + sum(0, 5)) * 100 / all;
  const night = late >= NIGHT, quick = mid <= 3 * MIN, open = openMe >= openThem, long = avg >= 18;
  const code = (night ? '夜' : '昼') + (quick ? '快' : '稳') + (open ? '起' : '接') + (long ? '详' : '简'), [name, line] = TYPES[code];
  const dur = mid < MIN ? `${Math.max(1, Math.round(mid / 1000))} 秒` : `${Math.round(mid / MIN)} 分钟`;
  return { code, name, line, dims: [
    { k: night ? '夜' : '昼', other: night ? '昼' : '夜', at: Math.round(night ? Math.min(100, 50 + (late - NIGHT) * 2) : 100 - 50 * late / NIGHT), text: `${late < 1 ? '不到 1' : night ? Math.round(late) : Math.min(Math.round(late), NIGHT - 1)}% 的消息在 20 点后发出` },
    { k: quick ? '快' : '稳', other: quick ? '稳' : '快', at: Math.round(quick ? 100 - 50 * mid / (3 * MIN) : Math.min(95, 50 + 45 * (mid - 3 * MIN) / (27 * MIN))), text: `一半的回话在 ${dur}内发出` },
    { k: open ? '起' : '接', other: open ? '接' : '起', at: Math.round(100 * Math.max(openMe, openThem) / (openMe + openThem)), text: `你先开口 ${openMe.toLocaleString('en-US')} 次，对方 ${openThem.toLocaleString('en-US')} 次` },
    { k: long ? '详' : '简', other: long ? '简' : '详', at: Math.round(long ? Math.min(95, 50 + (avg - 18) * 2) : Math.max(50, 100 - avg * 50 / 18)), text: `平均一条 ${Math.round(avg)} 个字` }] };
}

// ---------- 本机徽章：每位先算出各种「最像的地方」，再一人一枚、互不重复 ----------
const num = n => Number(n || 0).toLocaleString('en-US');
const md = s => `${Number(s.slice(5, 7))} 月 ${Number(s.slice(8, 10))} 日`;
const dur = ms => (ms < MIN ? `${Math.max(1, Math.round(ms / 1000))} 秒` : `${Math.round(ms / MIN)} 分钟`);
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'], MONTH = ['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月'];
// 每条：[徽章名, 强度（≥1 才够格，越大越像）, 一句话]
function traits(P, start = 0) {
  const n = P.n || 1, me = P.reply[0], them = P.reply[1], mm = median(me), mt = median(them), avg = P.texts[1] ? P.chars[1] / P.texts[1] : 0, months = P.months.filter(Boolean).length, top = P.topDay, gap = Math.abs(P.m - P.r);
  const out = [], add = (tag, power, story) => { if (Number.isFinite(power) && power > 0) out.push({ tag, power, story }); }; // 不到 1 的只在和别人比出来时用（badges 第二轮）
  add('深夜电台', P.lateN >= 20 ? P.lateN / n / .12 : 0, `晚上 10 点到早上 6 点之间，你们有过 ${num(P.lateN)} 条消息。`);
  add('周末也在', P.weekend >= 20 ? P.weekend / n / .12 : 0, `周末也没断联，你们聊了 ${num(P.weekend)} 条。`);
  add('午间饭搭', P.lunch >= 10 ? P.lunch / P.d / .55 : 0, `有 ${P.lunch} 天，你们在中午前后说过话。`);
  add('秒回搭档', them.length >= 20 ? 90000 / Math.max(15000, mt) : 0, `你发出消息，TA 一半的回话在 ${dur(mt)}内就到。`);
  add('你的优先', me.length >= 20 ? 75000 / Math.max(15000, mm) : 0, `TA 来找你，你一半的回话在 ${dur(mm)}内就发出。`);
  add('快乐源泉', P.haha >= 15 ? P.haha / n / .05 : 0, `你们有 ${num(P.haha)} 条消息在「哈哈」。`);
  add('暖心伙伴', P.thanks >= 10 ? P.thanks / n / .06 : 0, `你们有 ${num(P.thanks)} 条消息在说谢谢和辛苦。`);
  add('斗图选手', P.image >= 20 ? P.image / n / .08 : 0, `你们来来回回发了 ${num(P.image)} 张图。`);
  add('文件快递', P.file >= 8 ? P.file / n / .03 : 0, `你们之间传过 ${num(P.file)} 个文件。`);
  add('长文作者', P.texts[1] >= 30 ? avg / 28 : 0, `TA 每条平均 ${Math.round(avg)} 个字，写得很细。`);
  add('追问达人', P.ask >= 20 ? P.ask / Math.max(1, P.r) / .3 : 0, `TA 向你提过 ${num(P.ask)} 个问题。`);
  add('话题发起', P.openThem >= 15 ? P.openThem / Math.max(1, P.openMe) / 1.8 : 0, `多数时候是 TA 先开口，一共 ${num(P.openThem)} 次。`);
  add('最想找的', P.openMe >= 15 ? P.openMe / Math.max(1, P.openThem) / 1.8 : 0, `多数时候是你先找 TA，一共 ${num(P.openMe)} 次。`);
  add('专属听众', P.m >= 50 ? P.m / Math.max(1, P.r) / 1.6 : 0, `你说了 ${num(P.m)} 条，TA 都听着。`);
  add('分享达人', P.r >= 50 ? P.r / Math.max(1, P.m) / 1.6 : 0, `TA 说了 ${num(P.r)} 条，总有新鲜事告诉你。`);
  add('全勤搭档', months >= 6 ? months / 8 : 0, `${months} 个月里，你们每个月都有联系。`);
  add('一天聊爆', top && top.n >= 80 ? top.n / n / .06 : 0, top ? `${md(dateOf(top.d))}这一天，你们聊了 ${num(top.n)} 条。` : '');
  add('久别重逢', P.gap ? P.gap.ms / (60 * DAY) : 0, P.gap ? `隔了 ${Math.round(P.gap.ms / DAY)} 天，你们在 ${md(dateOf(dayNo(P.gap.at)))}又聊了起来。` : '');
  add('今年新朋', P.complete && start && P.first - start > 60 * DAY && P.n >= 100 ? 1.2 : 0, `从 ${md(dateOf(dayNo(P.first)))}第一次说话，到现在已经 ${num(n)} 条。`);
  add('默契搭档', n >= 100 && gap <= n * .06 ? 1.15 - gap / n : 0, gap ? `一来一回，双方发的消息只差 ${num(gap)} 条。` : '一来一回，双方发的消息一样多。');
  return out;
}
// 这些徽章的那句话只报次数，数量不突出也说得通；「多数时候是 TA 先开口」一类要真的占多数，不在内
const RELATIVE = new Set(['深夜电台', '周末也在', '午间饭搭', '秒回搭档', '你的优先', '快乐源泉', '暖心伙伴', '斗图选手', '文件快递', '追问达人', '一天聊爆']);
const PLAIN = ['常聊伙伴', '并肩伙伴', '同行伙伴', '桌边伙伴', '同路伙伴', '身边伙伴', '老朋友', '好同事', '好搭档', '自己人'];
function badges(list, start) {
  const every = list.flatMap((P, i) => traits(P, start).map(t => ({ ...t, i }))), pairs = every.filter(t => t.power >= 1).sort((a, b) => Math.min(b.power, 4) - Math.min(a.power, 4) || b.power - a.power || a.i - b.i);
  const out = Array(list.length).fill(null), used = new Set(), months = new Set(list.flatMap(P => P.months.flatMap((n, k) => (n ? [k] : [])))).size;
  const give = (i, tag, story) => { if (out[i] || used.has(tag)) return false; out[i] = { tag, story }; used.add(tag); return true; };
  for (const p of pairs) give(p.i, p.tag, p.story);
  // 第二轮：本身不算突出，但在这十位里最明显的（这句话只说次数，不做比较）；先给最突出的那位
  const mid = new Map([...RELATIVE].map(tag => { const a = every.filter(t => t.tag === tag).map(t => t.power).concat(Array(list.length).fill(0)).slice(0, list.length); return [tag, Math.max(.12, a.reduce((x, y) => x + y, 0) / a.length)]; }));
  const near = every.filter(t => t.power < 1 && t.power >= .2 && RELATIVE.has(t.tag)).map(t => ({ ...t, lead: t.power / mid.get(t.tag) })).filter(t => t.lead >= 1.1).sort((a, b) => b.lead - a.lead || a.i - b.i);
  for (const p of near) give(p.i, p.tag, p.story);
  // 有记录的每个月都有来往（至少四个月）
  if (months >= 4) list.forEach((P, i) => { if (P.months.filter(Boolean).length === months) give(i, '月月有你', `有记录的 ${months} 个月，你们每个月都说过话。`); });
  // 没有突出特点、或特点都被别人占了：用聊得最多的月份、星期，还是互不重复
  list.forEach((P, i) => {
    if (out[i]) return;
    const rank = (a, names) => a.map((n, k) => ({ n, k })).filter(x => x.n).sort((x, y) => y.n - x.n).some((x, r) => give(i, names[x.k] + '搭子', r ? `${names[x.k]}里，你们有 ${num(x.n)} 条消息。` : `你们在${names[x.k]}聊得最多，有 ${num(x.n)} 条消息。`));
    if (!rank(P.months, MONTH) && !rank(P.week, WEEK)) PLAIN.some(tag => give(i, tag, `有过 ${P.d} 天的消息往来。`)) || (out[i] = { tag: '常聊伙伴', story: `有过 ${P.d} 天的消息往来。` });
  });
  return out;
}
// 单人卡上的几个趣味数：样本不够的不给
function fun(P) {
  const a = P.reply[0], b = P.reply[1];
  return { replyMe: a.length >= 20 ? median(a) : null, replyThem: b.length >= 20 ? median(b) : null, topDay: P.topDay ? { date: dateOf(P.topDay.d), n: P.topDay.n } : null, haha: P.haha, thanks: P.thanks, image: P.image, file: P.file, months: P.months };
}
module.exports = { createReport, fun, badges, traits, persona, wordsIn, median, TYPES, PHRASES, parts: { dayNo, hourOf, dateOf, kindOf, plain, STOP, HALF, wordsIn } };
