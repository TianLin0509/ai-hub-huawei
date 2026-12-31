'use strict';

// 只消费各功能已经筛过的统计和样本。固定词表选材，输出只插入日期、数值和预设短语。
// 不解析模型名，不接收目录，不回传命中原文，也不在模型错误时自动切换写法。
const local = Object.freeze({ local: true, label: '古法撰写' });
const fail = message => Object.assign(new Error(message), { user: true });
function isLocal(choice) {
  if (choice?.mode !== 'local') return false;
  if (!Object.hasOwn(choice, 'mode') || Object.keys(choice).length !== 1) throw fail('写作方式已变化，请重新选择。');
  return true;
}
const day = at => new Date(at + 28800000).toISOString().slice(0, 10);
const md = d => Number(d.slice(5, 7)) + ' 月 ' + Number(d.slice(8)) + ' 日';
const unique = a => [...new Set(a)];
const fmt = n => n.toLocaleString('zh-CN');
const themes = [
  [/验证|复现|核实|排查|对照|核对|实测|测试结果/, '核对和验证', '这件事到底怎么才能确认', '下一次核对结果时，给自己留一句话，说说你为什么相信它。'],
  [/我来|我负责|交给我|我去看|我这边处理/, '主动接手', '下一步自己能接下哪一段', '把接下来的事交出去时，也记得说说自己还需要什么帮助。'],
  [/一起|咱们|我们俩|共同|碰一下|商量/, '一起商量', '哪些事值得凑在一起想', '下次再找人商量，也问问对方最想弄清的是什么。'],
  [/谢谢|辛苦|多谢|感谢|帮大忙/, '致谢与鼓励', '别人的那份付出', '下一次道谢时，不妨再多说半句，告诉对方，哪一步因为有了他而容易了。'],
  [/另一种|换个|换一种|试试看|试一下|不妨|要不|可不可以/, '尝试新办法', '眼前的事有没有另一种做法', '下次有了新念头，给它留一次小试的机会，也给结果留一行字。'],
  [/为什么|能否|是什么|如何|怎么|请问|是不是|[?？]/, '提问', '那些还没弄清楚的地方', '不妨把当初的疑问和后来的答案放在一起，看看哪个问题真正改变了你的想法。'],
  [/时间点|明天|下周|周[一二三四五六日]|截止|排期|计划/, '约定时间', '接下来该在哪一天再看一看', '下次约定时间，也给自己留一点不被排满的空白。'],
];
function observations(rows) {
  return themes.map(([re, name, focus, tip]) => {
    const matches = rows.filter(x => re.test(x.t));
    const dates = unique(matches.map(x => x.date)).sort();
    return { name, focus, tip, matches, dates };
  }).filter(o => o.dates.length).sort((a,b) => b.dates.length - a.dates.length || b.matches.length - a.matches.length);
}
// 预设短语也可能撞上联系人或昵称。只对发生冲突的本机文案先脱敏，交回各入口按原有规则复查。
function prose(text, voice) {
  return voice?.leaked?.(text) ? voice.clean(text) : text;
}
function letter(year, n, voice) {
  const dated = notes => notes.filter(x => Number.isFinite(x.at) && x.t).map(x => ({ t:x.t, date:day(x.at) }));
  const notes = dated(n.notes), work = dated(voice?.notes || []);
  const rows = [...notes, ...work].sort((a,b) => a.date.localeCompare(b.date));
  if (!rows.length) throw fail('这批记录缺少可用的日期和发言，请先导入 WeLink 私聊。');
  const days = unique(rows.map(x => x.date)), first = days[0], last = days.at(-1);
  const part = voice ? '你发给同事的话' : '你和 Agent 说过的话';
  const main = observations(voice ? work : notes), lead = main[0];
  const letter = ['写给 ' + year + ' 年的你：'];
  const span = days.length > 1 ? `从 ${md(first)} 到 ${md(last)}，翻过这 ${days.length} 天的片段` : `翻到 ${md(first)} 的这几段话`;
  letter.push(`${span}，我想把年终总结里的大事先放一放。单看${part}，有些很小的事，也值得你回头看一眼。`);
  if (lead) {
    const { dates, matches, focus } = lead;
    const anchor = dates.length === 1 ? md(dates[0]) : md(dates[0]) + ' 和 ' + md(dates.at(-1));
    letter.push(`比如 ${anchor}，你${dates.length > 1 ? '都' : ''}在意${focus}。选出的发言里，有 ${matches.length} 句带着这样的意思。${dates.length > 1 ? '散在 ' + dates.length + ' 个日子里的同一种表达，连起来读，就能看出你平日里的习惯。' : '这只是当天的一个小片段。'}`);
  }
  if (voice && notes.length) {
    const other = observations(notes), shared = main.find(o => other.some(x => x.name === o.name));
    if (shared) {
      const pair = other.find(x => x.name === shared.name);
      letter.push(`有意思的是，${md(pair.dates[0])} 你和 Agent 对话时，和 ${md(shared.dates.at(-1))} 你给同事发消息时，都提到了${shared.name}。屏幕那边换了对象，你仍惦记着相似的事。`);
    } else letter.push(`在 ${md(notes[0].date)}，你也曾向 Agent 写下自己的想法。把这些片段和 WeLink 里的话放在一起，哪一个先在自己手上琢磨的问题，后来有了同伴？`);
  } else if (main[1]) {
    const alt = main[1];
    letter.push(`再往旁边看一页。${md(alt.dates.at(-1))}，你还留意过${alt.focus}。要是年底只能挑一件小事讲给明年的自己听，那天发生了什么，你还记得吗？`);
  }
  if (!lead) letter.push(`从这 ${rows.length} 句发言里，还分不出你最常挂念哪一件事。如果能回到 ${md(days[Math.floor(days.length / 2)])}，你会想给那天的自己捎一句什么话？`);
  letter.push((lead?.tip || '明年，试着在忙完一件事以后，给自己留一句当时的感受。') + ' 等到再读这封信的时候，愿你能想起来，那一天除了把事做完，还有什么让你高兴。');
  return prose(letter.join('\n\n'), voice);
}

// 正反两侧分日期计票。混合表达不计票，只显示日期，不能由礼貌、消息量或作息推断人格。
const axes = [
  ['EI', [/一起讨论|一起想|边聊边|当面聊|碰一下|听听大家/, '约人一起讨论'], [/我先想|我先整理|让我想想|自己琢磨|我自己先|理清楚再/, '独自整理后再讨论'], '下次讨论前，先写一个想法，再听听别人会怎样开头。'],
  ['SN', [/举个例|具体数据|实测|实际案例|原始记录|具体例子/, '用实例和数据说话'], [/有没有可能|换个角度|背后.*规律|另一种可能|共同点|假设一下/, '从现象联想到别的可能'], '试着把一个猜想和一条支持它的事实放在一起。'],
  ['TF', [/判断标准|依据是什么|按数据|权衡|利弊|对比结果|成本收益/, '比较标准和利弊'], [/你的感受|对方感受|担心你|大家的感受|换位思考|顾及|能接受吗/, '考虑别人如何感受和接受'], '做选择时，在判断标准旁边添一句它会给谁带来什么变化。'],
  ['JP', [/先定下来|先定好|定个时间|按计划|定下时间|排期|列个计划/, '事先定下节奏'], [/试试看再|先试再|再看情况|随时调整|边做边|先不定|留个备选/, '给调整留出余地'], '约好下一次讨论的时间，也提前说清什么情况可以改主意。'],
];
function mbti(voice) {
  const dimensions = axes.map(([axis, a, b]) => {
    const votes = [new Map(), new Map()];
    voice.notes.forEach((row,i) => {
      const left = a[0].test(row.t), right = b[0].test(row.t);
      if (left !== right) votes[+right].set(day(row.at), i + 1);
    });
    const win = Number(votes[1].size > votes[0].size), sides = [a, b];
    const best = votes[win], rest = votes[1-win], leaning = best.size > rest.size;
    const refs = Array.from(best.values()).slice(0,4);
    const why = leaning ? `你有 ${best.size} 天提到${sides[win][1]}。`
      : best.size ? `你既会${a[1]}，也会${b[1]}，两种做法各出现了 ${best.size} 天。` : '';
    return { axis, pick:leaning ? axis[win] : '?', why:prose(why,voice), refs, against:leaning && rest.size ? prose('也有 ' + rest.size + ' 天会' + sides[1-win][1] + '。',voice) : '', counter:Array.from(rest.values()).slice(0,4) };
  });
  const visible = dimensions.flatMap((d,i) => d.pick === '?' ? [] : [axes[i][1+d.axis.indexOf(d.pick)][1]]);
  const tip = axes[Math.max(0,dimensions.findIndex(d => d.pick !== '?'))][3];
  const portrait = visible.length ? '讨论工作时，你倾向于' + visible.join('、') + '。'
    : '这次没有哪一边更突出。回想最近一次讨论，你更习惯怎么做？';
  return { dimensions, portrait:prose(portrait, voice), tip:prose(tip, voice) };
}

function segments(sample) {
  return (sample?.segs || []).flatMap(seg => seg.lines.flatMap(line => {
    const m = /^(\d\d)(\d\d) \d\d:\d\d (我|对方)｜(.+)$/.exec(line);
    return m ? [{ id:seg.id, date:+m[1] + ' 月 ' + +m[2] + ' 日', mine:m[3] === '我', t:m[4] }] : [];
  }));
}
function peak(p) {
  const top = p.fun?.topDay;
  return top?.date && top.n ? `${md(top.date)} 是你们消息最多的一天，留下了 ${fmt(top.n)} 条消息。` : '';
}
function cards(result, samples, self) {
  const own = [];
  result.people.forEach((p, i) => {
    const rows = segments(samples[i]);
    const signals = observations(rows);
    own.push(...rows.filter(x => x.mine).map(x => ({ ...x, ref:(i+1) + ':' + x.id })));
    p.relation = `有 ${p.d} 天的联系，${p.openMe} 次你先开口，${p.openThem} 次对方先开口。`;
    p.pattern = p.relation + (signals.length ? `片段里常见的话题有${signals.slice(0,2).map(x => x.name).join('、')}。` : '');
    const moment = peak(p);
    if (moment) p.moment = { retell:moment };
  });
  if (!self) return;
  const cues = observations(own).slice(0,2);
  if (!cues.length) return; // 没有文字线索时继续展示统计画像
  result.self = {
    heading:'你常用的沟通方式',
    portrait:`你与这 ${result.people.length} 位伙伴的私聊片段里，${cues.map(x => x.name).join('和')}尤其显眼。`,
    strengths:cues.map(o => ({ t:o.name, basis:`你有 ${o.matches.length} 句提及${o.focus}，分布在 ${o.dates.length} 天。`,
      ref:unique(o.matches.map(x => x.ref)).slice(0,3) })),
    blindspots:cues.map(o => ({ t:'下次' + o.name + '时', basis:o.tip, ref:[] })),
  };
}
function story(job, mat, p) {
  const groups = new Map();
  let id;
  for (const line of mat.text.split('\n')) {
    if (mat.segMonths.has(line)) { id = line; groups.set(id, []); }
    else if (id) groups.get(id).push(line);
  }
  const passages = Array.from(groups, ([id,lines]) => {
    const rows = segments({segs:[{id,lines}]});
    const turns = rows.filter((row,i) => i && row.mine !== rows[i-1].mine).length;
    const focus = observations(rows)[0]?.name;
    return { id, rows, turns, focus };
  }).filter(x => x.rows.length).sort((a,b) => b.turns-a.turns || b.rows.length-a.rows.length);
  const a = passages[0], b = passages.find(x => x.rows[0].date !== a.rows[0].date) || passages[1];
  if (!a || !b) throw fail('对话太少，先补齐私聊再写故事。');
  const intro = job.style === 'witty' ? '要给聊天记录剪一段预告片，我投这一段。' : job.style === 'sincere' ? '想从一次具体的联系说起。' : '有个日子，很想和你一起翻回去看看。';
  const start = x => `${x.rows[0].date}，${x.rows[0].mine ? '我' : '你'}在这段记录里先开口，`;
  const voice = x => x.turns ? `我们轮流接话 ${x.turns} 次。` : `留下了 ${x.rows.length} 条来自同一方的消息。`;
  const title = job.style === 'witty' ? '聊天记录里的加映场' : job.style === 'sincere' ? '这一年的两次联系' : '翻到我们说话的那一页';
  const draft = { title, paragraphs:[
    { refs:[a.id], text:intro + start(a) + voice(a) + (a.focus ? '这几句里，还能读到' + a.focus + '的痕迹。' : '') },
    { refs:[b.id], text:'还有一段也值得留住。' + start(b) + voice(b) + (b.focus ? '这一次，话里有' + b.focus + '。' : '') },
  ], award:{ title:p.tag, text:p.story }, wish:job.style === 'witty' ? '明年再见，愿待办少几条，笑声多几轮。' : '愿下次再联系的时候，我们都有一件值得分享的好事。' };
  const valid = require('./annual-badges-story').validateStory(JSON.stringify(draft),mat);
  if (!valid.story) throw fail('这次片段没能通过内容核对，旧故事已保留。');
  return valid.story;
}
function greeting({ tone, occasion }, mat, index = 0) {
  const rows = segments({segs:[{ id:'s', lines:mat.text.split('\n') }]});
  const clue = observations(rows)[0]?.name;
  const date = rows.length ? rows[index % rows.length].date : '';
  const opening = ['翻到', '回头看', '又读了一遍', '想起'][index % 4];
  const hook = date ? date + '的聊天' : '这一年的联系';
  const first = opening + (date ? date + '的聊天' : '咱们这一年的聊天') + '，';
  const holiday = occasion === 'spring' ? '给你拜年啦！' : '新年快乐！';
  const memory = clue ? '看到咱们' + clue + '的那几句，读来还挺亲切。' : '想专程给你捎一句祝福。';
  const endings = {
    warm:['愿你忙的时候有人搭把手，闲的时候能和喜欢的人慢慢吃顿饭。', '愿你惦记的事都有好消息，忙完了也有时间照顾自己。', '祝你新的一年，想做的事都能开个好头，每个月都有小惊喜。'],
    witty:['新的一年，愿好消息比未读消息多，假期比会议长！', '祝你今年的计划按时完成，周末的闹钟长期休假！'],
    brief:['祝你平安顺遂，万事如意。', '愿新的一年，常有好消息。'],
  }[tone];
  const text = first + memory + holiday + endings[index % endings.length];
  const { greeting } = require('./annual-badges-greetings').validateGreeting(JSON.stringify({hook,text}),mat);
  if (!greeting) throw fail('这条祝福未通过内容核对，请换种语气。');
  return greeting;
}

const actions = [
  ['breakthrough','排查问题',/复现|排查|定位|故障|排错|问题原因|修复/,'当时解决的具体问题和复测结果是什么？'],
  ['expertise','设计与验证',/验证|测试|对比|实测|核对|评审|方案|实验|数据|核实/,'采用了什么判断标准，留有对比记录吗？'],
  ['enablement','分享和协作',/分享|培训|讲解|教程|帮忙|我来|一起|协调|同步|整理|发给/,'谁使用了这些材料，留下了什么反馈？'],
  ['expertise','提出建议',/建议|不妨|要不|可以试|我认为|我觉得/,'哪条建议被采纳，后来做了哪些调整？'],
  ['enablement','跟进进度',/跟进|安排|推进|完成|交付|确认|截止|时间点|排期/,'具体承担了哪一步，最终交付了什么？'],
];
function merits(mat) {
  const items = [];
  for (const [category,title,re,verifyNote] of actions) {
    const hits = Array.from(mat.sources).filter(([,rows]) => rows.some(x => x.mine && re.test(x.body)));
    if (!hits.length) continue;
    const refs = hits.map(([id]) => id);
    const months = unique(refs.map(id => mat.refMonths.get(id))).sort((a,b) => a-b);
    const count = hits.reduce((n,[,rows]) => n+rows.filter(x => x.mine && re.test(x.body)).length,0);
    items.push({ category,title,context:`在 ${months.join('、')} 月的工作私聊里找到 ${refs.length} 段相关讨论。`,
      action:`我有 ${count} 条发言提到${title}。`,evidence:'记录能证明讨论过这些事，实际分工和效果还要核实。',verifyNote,refs,months });
  }
  if (!items.length) throw fail('暂时没从你自己的发言里找到明确的工作线索。可以补充私聊后再整理。');
  return { summary:`在你自己的发言中找到 ${items.length} 类可以回看的工作线索。按月份回看原记录，核实你实际做的事和结果后再用于述职。`,items };
}
function qa(mat) {
  const parts = Array.from(mat.refMonths, ([ref,month]) => {
    const rows = mat.sources.get(ref);
    const mine = rows.filter(x => x.mine).length;
    const labels = unique([...actions.map(([,title,re]) => rows.some(x=>re.test(x.body)) && title),
      ...themes.map(([re,title]) => rows.some(x=>re.test(x.body)) && title)].filter(Boolean));
    return { ref, month, mine, other:rows.length-mine, labels };
  });
  const points = parts.slice(0,5).map(({ref,month,mine,other,labels}) => ({
    text:`${month} 月这段对话里，你发了 ${mine} 条，伙伴发了 ${other} 条。` + (labels.length ? '能找到' + labels.slice(0,3).join('、') + '的表达。' : '没有明显的工作动作可供判断。'),
    refs:[ref],months:[month],peers:[mat.peerNames.get(ref)],
  }));
  const months = unique(parts.map(x=>x.month)).sort((a,b)=>a-b);
  const topics = unique(parts.flatMap(x=>x.labels)).map(t=>[t,parts.filter(p=>p.labels.includes(t)).length]).sort((a,b)=>b[1]-a[1]);
  const lead = topics.length ? `其中有 ${topics[0][1]} 段提到${topics[0][0]}。` : '';
  return { answer:`按问题检索到 ${mat.hitPeers} 位伙伴的 ${mat.hitSegs} 段对话，分布在 ${months.join('、')} 月。${lead}以下列出最相关的 ${points.length} 段线索，不能据此推断全年排名或完成情况。`, points };
}

module.exports = { local, isLocal, letter, cards, story, greeting, merits, qa, mbti };
