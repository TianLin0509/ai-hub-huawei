'use strict';
// 「等你回复」少打扰改版（2026-12-11）：不依赖模型也要判得准。
// 反馈：对方回了「好的」这类明显收尾的话，助理仍提醒「等你回复」；提醒太多，真正要回的被淹没。
// 口径：只有「该回」（对方在问、在托我）单条提醒；「可能要回」只列在助理页与定时汇总；收尾话、自动回复、模板消息算已说完。
const test = require('node:test');
const assert = require('node:assert/strict');
const RJ = require('../core/reply-judge');
const D = require('../core/company-assistant/data');
const R = require('../core/company-assistant/reminders');
const G = require('../core/company-assistant/digest');

const NOW = Date.parse('2026-11-16T10:00:00+08:00');
const MIN = 60000;
// lines：[谁, 正文, 距今分钟]；不写分钟时按每句隔 1 分钟、最后一句在 2 小时前。
const talk = lines => lines.map(([who, text, ago], i) => ({ mine: who === '我', kind: text ? 'text' : 'other', text, at: NOW - (ago ?? 120 + (lines.length - 1 - i)) * MIN }));
const judge = lines => RJ.judgeDirect(talk(lines));
const verdict = lines => { const v = judge(lines); return v.closed ? 'closed:' + v.closed : v.level + ':' + v.reason; };
function snap(convs) {
  const conversations = [], messages = {};
  for (const [id, group, rows] of convs) {
    conversations.push({ id, name: id, group });
    messages[id] = rows.map(([who, text, agoMin, extra = {}], i) => ({ sourceId: `msg:${id}:k${i}`, conv: id, convName: id, group, key: `k${i}`, at: NOW - agoMin * MIN,
      sender: who === '我' ? '我' : who, account: who, mine: who === '我', atMe: false, atAll: false, text, preview: text, ...extra }));
  }
  return { day: D.dayKey(NOW), at: NOW, login: { ok: true, uid: 'me' }, meetings: [], calendar: [], mails: [], conversations, messages };
}
const SETTINGS = { waitHours: 4, workdays: [0, 1, 2, 3, 4, 5, 6], summaryTime: '09:00' };

test('收尾话放宽：以收尾词开头、后面没有问句和转折的短句都算已说完', () => {
  for (const text of ['好的', '收到，谢谢', '好的，我知道了', '好的，谢谢王哥', '收到，辛苦领导', '好的呢', '嗯嗯，那就这样', 'OK，我明天处理',
    '好的好的，没问题了', '行，我先去开会', '哈哈哈确实', '太感谢了', '谢谢帮忙', '感谢大佬', '好的李博', '可以，那就周五下午三点']) {
    assert.equal(verdict([['我', '材料发你了'], ['他', text]]), 'closed:ack', text);
  }
  // 收尾词后面接着转折、追加、问句：话没说完
  assert.equal(verdict([['我', '材料发你了'], ['他', '好的，不过第二点我有不同意见']]), 'weak:statement');
  assert.equal(verdict([['我', '材料发你了'], ['他', '对了，还有个事']]), 'strong:ask');
  assert.equal(verdict([['我', '材料发你了'], ['他', '好的，那你把原始数据也发我']]), 'strong:ask');
  assert.equal(verdict([['我', '材料发你了'], ['他', '好的？']]), 'strong:ask');
  // 单字收尾词要有停顿才算：「行程改了」「是我搞错了」不是收尾
  assert.equal(verdict([['我', '材料发你了'], ['他', '行程改到周五了']]), 'weak:statement');
  assert.equal(verdict([['我', '材料发你了'], ['他', '是我这边搞错了版本']]), 'weak:statement');
});

test('「好的」后面跟一张图或一个链接，仍按「好的」收尾；只发图片、链接算可能要回，链接里的 ? 不算问号', () => {
  assert.equal(verdict([['我', '材料发你了'], ['他', '好的，谢谢'], ['他', '/:um_begin{https://x.example.com/a.png?token=1}/:um_end']]), 'closed:ack');
  assert.equal(verdict([['我', '在忙'], ['他', 'https://doc.example.com/app?id=12&tab=3']]), 'weak:media');
  assert.equal(verdict([['我', '在忙'], ['他', '/:um_begin{https://x.example.com/a.png?token=1}/:um_end']]), 'weak:media');
  assert.equal(verdict([['我', '在忙'], ['他', '第 5 章的测量方法见 https://doc.example.com/app?id=12']]), 'weak:statement');
  assert.equal(verdict([['我', '在忙'], ['他', '这个链接你能打开吗 https://doc.example.com/app']]), 'strong:ask');
});

test('问句收紧：转述、应答里的疑问词不是在问我', () => {
  for (const text of ['我知道怎么弄了', '没什么', '没啥大问题', '还以为有什么不用安装的办法', '我问问会不会封号', '不过得看开发同学能不能调试出来，我多催催他们',
    '我来看看这两天方案迭代出了什么结果', '他说考哪个没问题，看哪个简单考哪个就行', '找到在哪了']) {
    assert.equal(RJ.asks({ kind: 'text', text }), false, text);
  }
  for (const text of ['你呢', '结果呢', '这个参数是多少', '在吗', '你知道是谁负责吗', '你看看能不能帮忙', '是否参加', '好么', '你在说什么']) {
    assert.equal(RJ.asks({ kind: 'text', text }), true, text);
  }
});

test('请求放宽：没有问号的托付算该回；对方自己要做的事、客气话不算', () => {
  for (const text of ['明天的作业你要收下', '小李，那个表里的信息记得刷新下哈', '太难调了，需要你们指导下', '集成到agent了说一下，我去试用', '方案写好了，你看下',
    '帮忙约下会议室', '想请教个问题', '最晚明天上午回我', '那我等你消息', '看到回个电话']) {
    assert.equal(verdict([['他', text]]), 'strong:ask', text);
  }
  for (const text of ['我给你看一下', '我帮你查下', '我跟他说一下', '转你了，有急事打我电话', '谢谢你帮忙协调', '他回我了', '文件发给我了']) {
    assert.equal(RJ.asks({ kind: 'text', text }), false, text);
  }
});

test('对方问完又自己收了尾：算已说完；紧跟着的道谢、只补一个表情、接着往下说的不算', () => {
  assert.equal(verdict([['他', '那个参数是多少？', 300], ['他', '哦我找到了，不用了', 280]]), 'closed:self-closed');
  assert.equal(verdict([['他', 'AI hub 怎么读取 welink 消息的？', 300], ['他', '好，我看看哈', 299]]), 'closed:self-closed');
  assert.equal(verdict([['他', '这种是怎么创建的', 300], ['他', '没事 ~', 250]]), 'closed:self-closed');
  assert.equal(verdict([['他', '帮我看下这个报错', 300], ['他', '谢谢', 299]]), 'strong:ask', '紧跟着的是提前道谢');
  assert.equal(verdict([['他', '帮我看下这个报错', 300], ['他', '太感谢了', 200]]), 'closed:self-closed', '隔了一阵再道谢：已在别处解决');
  assert.equal(verdict([['他', '为啥我这边助理里面没内容呢', 300], ['他', '⁠/BQ', 200]]), 'strong:ask', '只补一个表情多半在催');
  assert.equal(verdict([['他', '不能用别的模型问这个吗', 300], ['他', '对，改成跟默认模型一致也行', 280]]), 'strong:ask', '接着自己的话往下说');
  assert.equal(verdict([['他', '下周一可以吗', 300], ['他', '明天感觉全天占满', 299]]), 'strong:ask');
});

test('我说了稍后答复、对方回「好的」、之后我没再给东西：算该回，提醒文案说的是我自己的承诺', () => {
  assert.equal(verdict([['我', '稍等，我找下链接'], ['他', '嗯嗯好滴，谢谢哥']]), 'strong:promised');
  assert.equal(verdict([['我', '我晚点回你'], ['我', '先开个会'], ['他', '好的']]), 'weak:promised', '许诺之后我又说过别的：把握不大，只列不弹');
  assert.equal(verdict([['我', '我晚点回你'], ['他', '好的']]), 'strong:promised');
  assert.equal(verdict([['他', '材料整好后发我合一下？'], ['我', '明天早上前给你'], ['他', 'okk']]), 'weak:promised', '许的是隔天才给：几小时后就提醒不合适，只列不弹');
  assert.equal(verdict([['我', '等会我再找人问下，不行只能如实回复了'], ['他', '嗯嗯好']]), 'strong:promised');
  // 不算许诺：我已经给了、我是在让对方做事、长文里顺口的「回头想想」
  assert.equal(verdict([['我', '发你了'], ['他', '好的']]), 'closed:ack');
  assert.equal(verdict([['我', '稍等'], ['我', '发你了'], ['他', '好的']]), 'closed:ack');
  assert.equal(verdict([['我', '晚点我找下'], ['我', '[图片]'], ['他', '收到']]), 'closed:ack');
  assert.equal(verdict([['我', '等会你把报销记录转到群里'], ['他', '行']]), 'closed:ack');
  assert.equal(verdict([['我', '这几天回头想，我觉得我们可能也有做得不够的地方。' + '后面的安排我再仔细考虑一下，'.repeat(6) + '先这样'], ['他', '很好']]), 'closed:ack');
  // 提醒：标题说的是我的承诺
  const s = snap([['p', false, [['同事', '仓库链接可以发一下吗', 400], ['我', '晚点我找下哈', 399], ['同事', '嗯嗯好滴，谢谢', 300]]]]);
  const n = R.dueNotices({ snapshot: s, settings: SETTINGS, now: NOW }).find(x => x.kind === 'awaiting-reply');
  assert.match(n.title, /^你说过稍后回复 同事，已过 5 小时$/);
  assert.match(n.text, /你之前说过稍后给答复/);
});

test('自动回复、模板和系统生成的长消息不算在等我；点名的请求仍算', () => {
  assert.equal(verdict([['我', '在吗'], ['他', '[自动回复]上午专注处理工程问题，请先留言。']]), 'closed:auto-reply');
  const template = '（1/2）【一键反馈】 版本：v5.6.91 系统：win32 10.0 现象：点击按钮后没有反应？已重启仍然复现，日志见下一条，包含启动阶段与运行阶段的全部输出内容，供排查使用。';
  assert.ok(template.length >= 80);
  assert.equal(verdict([['他', template]]), 'closed:notice');
  assert.equal(verdict([['他', template], ['他', '（2/2）[app-input.log] {"at":"2026-11-26T09:52:00Z","text":"为什么没有反应？"} 以上是完整日志内容，共计一百二十行，已按时间顺序排列完毕，供维护人排查问题时使用。']]), 'closed:notice');
  assert.equal(verdict([['他', '【紧急】请你今天下班前确认一下合入范围，否则版本赶不上周五的发布窗口，后面几个依赖方都在等这一步的结论，辛苦尽快给个答复，多谢多谢。']]), 'strong:ask');
  assert.equal(verdict([['他', template], ['他', '这个问题能帮忙看下吗']]), 'strong:ask', '模板后面跟了一句人话的请求');
});

test('群里 @我：只是收到、好的、谢谢的算已说完；有问句的该回；一次 @ 三人以上且没有问句的算可能要回', () => {
  const m = text => RJ.judgeMention({ kind: 'text', text });
  for (const text of ['@张三 收到', '@张三 好的，谢谢', '@张三 👍', '@张三 好的，我知道了', '收到 @张三']) assert.equal(m(text).closed, 'ack', text);
  assert.deepEqual(m('@张三'), { level: 'strong', reason: 'mention' });
  assert.deepEqual(m('@张三 这个你看下'), { level: 'strong', reason: 'ask' });
  assert.deepEqual(m('@张三 明天评审改到3点'), { level: 'strong', reason: 'mention' });
  assert.deepEqual(m('@小王 @小李 @张三 @小赵 反馈的评价表格已汇总'), { level: 'weak', reason: 'mention-many' });
  assert.deepEqual(m('@小王 @张三 @小李 请各位明天前反馈'), { level: 'strong', reason: 'ask' });
  // 点了名又带截止时间的布置算该回；邮箱地址里的 @ 不算点名
  assert.deepEqual(m('@小王 @张三 @小李 周五前把材料提交'), { level: 'strong', reason: 'ask' });
  assert.deepEqual(m('@张三 材料发到 a@example.com 和 b@example.com 了'), { level: 'strong', reason: 'mention' });
  assert.deepEqual(m('@小王 @张三 @小李 我周五前提交初稿'), { level: 'weak', reason: 'mention-many' });
});

test('等你回复清单：群里 @我 说「收到」排到已说完，AI 复核判该回时仍听 AI 的；多人点名的通知列为可能要回', () => {
  const s = snap([
    ['ack', true, [['我', '材料发群里了', 400], ['甲', '@张三 收到，谢谢', 300, { atMe: true }]]],
    ['ask', true, [['乙', '@张三 这个方案你看下', 300, { atMe: true }]]],
    ['many', true, [['丙', '@小王 @小李 @张三 @小赵 评价表格已汇总', 300, { atMe: true }]]],
    ['plain', true, [['丁', '@张三 明天评审改到3点', 300, { atMe: true }]]],
  ]);
  const by = Object.fromEntries(D.awaiting(s, {}, { now: NOW }).map(x => [x.conv, x]));
  assert.equal(by.ack.level, 'settled'); assert.equal(by.ack.judge, 'ack');
  assert.equal(by.ask.level, 'strong');
  assert.equal(by.many.level, 'weak'); assert.equal(by.many.judge, 'mention-many');
  assert.equal(by.plain.level, 'strong');
  const reviewed = D.awaiting(s, { replyReview: { items: { ack: { lastKey: 'k1', verdict: 'reply', reason: '对方在等确认' }, many: { lastKey: 'k0', verdict: 'reply', reason: '要我补表' } } } }, { now: NOW });
  // 只是收到 + AI 判可能要回：听 AI 的，档位和条目上的 AI 标签一致
  const maybe = D.awaiting(s, { replyReview: { items: { ack: { lastKey: 'k1', verdict: 'maybe', reason: '回一句更好' } } } }, { now: NOW }).find(x => x.conv === 'ack');
  assert.equal(maybe.level, 'weak'); assert.equal(maybe.aiVerdict, 'maybe');
  assert.equal(reviewed.find(x => x.conv === 'ack').level, 'strong');
  assert.equal(reviewed.find(x => x.conv === 'many').level, 'strong');
  // AI 判不用回：点名且有内容的最多降为可能要回（原口径不变）
  const demoted = D.awaiting(s, { replyReview: { items: { plain: { lastKey: 'k0', verdict: 'no', reason: '只是通知' } } } }, { now: NOW });
  assert.equal(demoted.find(x => x.conv === 'plain').level, 'weak');
});

test('提醒：只有该回的单条提醒；可能要回、已说完都不弹；下班小结分开计数；定时汇总照常列可能要回', () => {
  const s = snap([
    ['ask', false, [['甲', '材料能帮我看一下吗', 300]]],
    ['info', false, [['丙', '下午会挪到 4 点了', 300]]],
    ['ack', false, [['我', '发你了', 400], ['乙', '好的，我知道了', 300]]],
    ['gack', true, [['我', '发群里了', 400], ['戊', '@张三 收到', 300, { atMe: true }]]],
    ['gask', true, [['己', '@张三 这个你看下', 300, { atMe: true }]]],
  ]);
  const notices = R.dueNotices({ snapshot: s, settings: SETTINGS, now: NOW });
  assert.deepEqual(notices.filter(n => n.kind === 'awaiting-reply').map(n => n.id).sort(), ['await:ask:k0', 'await:gask:k0']);
  assert.match(notices.find(n => n.kind === 'day-summary').text, /还有 2 条私聊待回或@你待核对，另有 1 条可能要回/);
  assert.deepEqual(G.digestItems(s, { settings: SETTINGS, now: NOW }).filter(i => i.kind === 'private').map(i => i.source).sort(), ['msg:ask:k0', 'msg:info:k0']);
  // 没有该回的、只有可能要回：小结不说「待回」
  const quiet = snap([['info', false, [['丙', '下午会挪到 4 点了', 300]]]]);
  const q = R.dueNotices({ snapshot: quiet, settings: SETTINGS, now: NOW });
  assert.equal(q.some(n => n.kind === 'awaiting-reply'), false);
  assert.match(q.find(n => n.kind === 'day-summary').text, /没有明确在等你回复的消息，不过有 1 条可能要回/);
});

test('不依赖模型：没有任何 AI 复核结论时，14 句常见收尾话一句都不提醒', () => {
  const closers = ['好的', '收到，谢谢', '好的，我知道了', '好的，谢谢王哥', '收到，辛苦领导', '好的呢', '嗯嗯，那就这样', 'OK，我明天处理',
    '好的好的，没问题了', '行，我先去开会', '哈哈哈确实', '我知道怎么弄了', '👍', '⁠/OK'];
  const s = snap(closers.map((text, i) => ['c' + i, false, [['我', '我发你了', 400], ['同事', text, 300]]]));
  assert.equal(R.dueNotices({ snapshot: s, settings: SETTINGS, now: NOW }).filter(n => n.kind === 'awaiting-reply').length, 0);
});

// ---- 复审返工（另一家模型给出的反例，2026-12-11）----
test('复审反例：道谢里夹着的请求仍算请求；谢已经帮过的忙、「麻烦你了」「辛苦协调了」是收尾', () => {
  for (const text of ['辛苦帮忙看下', '谢谢，帮忙拉会', '谢谢帮忙看下', '麻烦你看一下', '好的，看完了给我说一下', '弄好了跟我说一声']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'strong:ask', text);
  }
  for (const text of ['谢谢你帮我看完了', '谢谢帮忙', '辛苦帮忙了', '麻烦你了', '好的，辛苦你了', '谢谢你，我先看看', '收到，辛苦协调了', '感谢支持']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'closed:ack', text);
  }
  assert.equal(RJ.asks({ kind: 'text', text: '我跟他说一下' }), false);
  assert.equal(RJ.asks({ kind: 'text', text: '他帮我弄好了' }), false);
});

test('复审反例：「对了，…」「收到告警了，…」不是收尾；分句里的「都可以」不盖掉后面的问句', () => {
  assert.equal(verdict([['我', '我发你了'], ['他', '对了，明天评审提前']]), 'weak:statement');
  assert.equal(verdict([['我', '我发你了'], ['他', '对了']]), 'weak:statement');
  assert.equal(verdict([['我', '我发你了'], ['他', '收到告警了，线上挂了']]), 'weak:statement');
  assert.equal(verdict([['我', '我发你了'], ['他', '收到了，线上挂了']]), 'weak:statement');
  assert.equal(verdict([['我', '我发你了'], ['他', '是的，已经改完合入了']]), 'weak:statement');
  assert.equal(verdict([['我', '我发你了'], ['他', '好的，都可以，几点开始']]), 'strong:ask');
  assert.equal(verdict([['我', '我发你了'], ['他', '好的！谢谢李博哈哈哈，已经安装了，今天试试抢会议室功能~']]), 'closed:ack');
  assert.equal(verdict([['我', '我发你了'], ['他', '好的' + String.fromCharCode(0x2060)]]), 'closed:ack', '零宽字符单独出现也剥掉');
});

test('复审反例：自动回复只认开头的标记；人写的【求助】长消息带问号算该回，表单式的反馈模板不算', () => {
  assert.equal(verdict([['我', '在吗'], ['他', '你设了自动回复吗？']]), 'strong:ask');
  assert.equal(verdict([['我', '在吗'], ['他', '自动回复：我在休假，急事请打电话']]), 'closed:auto-reply');
  const body = '版本上线后出现了大量用户反馈登录不上去，我们排查了一圈没有找到原因，日志里只看到鉴权超时，重启之后短暂恢复又复现，回滚到上一个版本之后现象依旧存在，值班同学也确认过配置没有改动，';
  assert.ok(('【求助】' + body).length >= 80);
  assert.equal(verdict([['他', '【求助】' + body + '这个是什么原因？']]), 'strong:ask');
  assert.equal(verdict([['他', '【一键反馈】 版本：v5.6.91 系统：win32 10.0 现象：' + body + '为什么没有反应？']]), 'closed:notice');
  assert.equal(verdict([['他', '（1/2）【一键反馈】' + body + '为什么没有反应？']]), 'closed:notice');
});

test('复审反例：问完说「没事，你不急」是客气，仍在等；已经做完的「今天之前反馈已汇总」不算布置', () => {
  assert.equal(verdict([['他', '帮我看下这个报错', 300], ['他', '没事，你不急', 280]]), 'strong:ask');
  assert.equal(verdict([['他', '这个什么时候能给我', 300], ['他', '好的，有空再说', 200]]), 'strong:ask');
  assert.equal(verdict([['他', '这种是怎么创建的', 300], ['他', '没事 ~', 250]]), 'closed:self-closed');
  assert.deepEqual(RJ.judgeMention({ kind: 'text', text: '@张三 今天之前反馈已汇总' }), { level: 'strong', reason: 'mention' });
  assert.deepEqual(RJ.judgeMention({ kind: 'text', text: '@张三 周五前反馈一下' }), { level: 'strong', reason: 'ask' });
});

test('复审反例：同一个群里两条 @我，AI 对后一条判该回，不把前一条「收到」也抬成该回', () => {
  const s = snap([['g', true, [['我', '材料发群里了', 500], ['甲', '@张三 收到，谢谢', 400, { atMe: true }], ['乙', '@张三 评审结论你确认下', 300, { atMe: true }]]]]);
  const list = D.awaiting(s, { replyReview: { items: { g: { lastKey: 'k2', verdict: 'reply', reason: '要我确认结论' } } } }, { now: NOW });
  assert.equal(list.find(x => x.key === 'k1').level, 'settled');
  assert.equal(list.find(x => x.key === 'k2').level, 'strong');
});

// ---- 第二轮复审反例（2026-12-11）----
test('第二轮反例：收尾词后面那半句是冲着「你」说的，不算收尾；客气的后半句仍算', () => {
  for (const text of ['收到，那你明天给我个初稿', '好的，那你明天过来一趟', '好的，明天你过来一趟', '收到，就你来负责吧', '好的，今天你先别动']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'weak:statement', text);
  }
  for (const text of ['好嘞，有问题再找你', '谢谢，帮了大忙', '好的，有空再聊', '好的，回头请你吃饭', '好的，我明天给你']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'closed:ack', text);
  }
});

test('第二轮反例：把握不大的「已说完」带 unsure 标记，整句都是收尾词的不带', () => {
  assert.equal(judge([['我', '我发你了'], ['他', '好的']]).unsure, undefined);
  assert.equal(judge([['我', '我发你了'], ['他', '收到，谢谢']]).unsure, undefined);
  assert.equal(judge([['我', '我发你了'], ['他', '好的，我知道了']]).unsure, true);
  assert.equal(judge([['他', '这个怎么读取消息的？', 300], ['他', '好，我看看哈', 299]]).unsure, true);
  assert.equal(judge([['他', '那个参数是多少？', 300], ['他', '哦我找到了，不用了', 280]]).unsure, undefined);
  assert.equal(RJ.judgeMention({ kind: 'text', text: '@张三 收到' }).unsure, undefined);
  assert.equal(RJ.judgeMention({ kind: 'text', text: '@张三 好的，我知道了' }).unsure, true);
  const s = snap([['a', false, [['我', '发你了', 400], ['乙', '好的，我知道了', 300]]], ['b', false, [['我', '发你了', 400], ['丙', '好的', 300]]]]);
  const by = Object.fromEntries(D.awaiting(s, {}, { now: NOW }).map(x => [x.conv, x]));
  assert.equal(by.a.level, 'settled'); assert.equal(by.a.unsure, true);
  assert.equal(by.b.level, 'settled'); assert.equal(by.b.unsure, undefined);
});

test('第二轮反例：许诺只认明确要为对方做事的说法；已经答复过的不算欠着；许诺后又说过别的只列为可能要回', () => {
  assert.equal(verdict([['我', '稍等我查下'], ['他', '好的']]), 'strong:promised');
  assert.equal(verdict([['我', '稍等'], ['他', '好的']]), 'strong:promised');
  assert.equal(verdict([['我', '我先看看'], ['我', '没问题，可以合'], ['他', '好的']]), 'weak:promised');
  for (const mine of [['稍等我查下', '查到了，是配置问题'], ['稍等我查下', '上传好了'], ['回复你邮件了'], ['已经答复你了'], ['回头请你吃饭'], ['等下我要出门'], ['晚点有个会，结束后我就下班了']]) {
    assert.equal(verdict([...mine.map(t => ['我', t]), ['他', '好的']]), 'closed:ack', mine.join(' / '));
  }
});

test('第二轮反例：截止时间的排除只看「已… / …了」，不误伤「完整版」「过程文档」；同群别人那条的 AI 理由不带到「收到」上', () => {
  const m = text => RJ.judgeMention({ kind: 'text', text });
  assert.deepEqual(m('@小王 @张三 @小李 周五前提交完整版材料'), { level: 'strong', reason: 'ask' });
  assert.deepEqual(m('@小王 @张三 @小李 本周内完成过程文档'), { level: 'strong', reason: 'ask' });
  assert.deepEqual(m('@小王 @张三 @小李 周五前提交的材料已汇总'), { level: 'weak', reason: 'mention-many' });
  const s = snap([['g', true, [['我', '材料发群里了', 500], ['甲', '@张三 收到，谢谢', 400, { atMe: true }], ['乙', '@张三 评审结论你确认下', 300, { atMe: true }]]]]);
  const list = D.awaiting(s, { replyReview: { items: { g: { lastKey: 'k2', verdict: 'reply', reason: '要我确认结论' } } } }, { now: NOW });
  const ack = list.find(x => x.key === 'k1');
  assert.equal(ack.aiVerdict, undefined); assert.equal(ack.aiReason, undefined);
  assert.equal(list.find(x => x.key === 'k2').aiVerdict, 'reply');
});

// ---- 提醒之后回没回的本机统计 ----
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { NoticeBus } = require('../core/company-assistant/notice-bus');

function assistant(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-quiet-'));
  let time = NOW;
  const a = new CompanyAssistant({ dataDir: root, noTools: true, noTimer: true, now: () => time, bus: new NoticeBus({ now: () => time }), getSession: () => null, resolveCli: () => null });
  a.cli = () => null;
  t.after(() => { try { a.close?.(); } catch { /* 已关 */ } fs.rmSync(root, { recursive: true, force: true }); });
  const put = s => a.write(`raw-${D.dayKey(time)}.json`, s);
  return { a, put, tick: ms => { time += ms; } };
}

test('提醒后的统计：提醒记一条；之后我在那个会话里说了话记为回了，点了处理了记为已处理，24 小时没动静记为没回', t => {
  const f = assistant(t);
  f.a.setSettings({ waitHours: 4, workdays: [0, 1, 2, 3, 4, 5, 6], summaryTime: '23:59', maxPerHour: 10 });
  const base = [['a', false, [['甲', '材料能帮我看一下吗', 300]]], ['b', false, [['乙', '周会几点开', 300]]], ['c', false, [['丙', '方案你看下', 300]]], ['d', false, [['丁', '下午会挪到 4 点了', 300]]]];
  f.put(snap(base));
  const first = f.a.remind().filter(n => n.kind === 'awaiting-reply').map(n => n.id).sort();
  assert.deepEqual(first, ['await:a:k0', 'await:b:k0', 'await:c:k0'], '陈述句不提醒');
  assert.deepEqual(f.a.awaitStats(), { days: 7, pushed: 3, replied: 0, done: 0, none: 0, pending: 3 });
  // 之后：a 我回了；b 点了处理了；c 一直没动
  f.tick(30 * MIN);
  const later = snap(base);
  later.messages.a.push({ ...later.messages.a[0], key: 'k1', sourceId: 'msg:a:k1', mine: true, sender: '我', text: '看完了，没问题', at: NOW + 20 * MIN });
  later.at = NOW + 30 * MIN;
  f.put(later);
  f.a.markDone('msg:b:k0', true);
  f.a.remind();
  assert.deepEqual(f.a.awaitStats(), { days: 7, pushed: 3, replied: 1, done: 1, none: 0, pending: 1 });
  assert.equal(f.a.state().awaitLog.find(e => e.id === 'await:a:k0').afterMin, 20);
  f.tick(25 * 60 * MIN);
  f.put({ ...later, day: D.dayKey(NOW + 25.5 * 60 * MIN), at: NOW + 25.5 * 60 * MIN });
  f.a.remind();
  assert.deepEqual(f.a.awaitStats(), { days: 7, pushed: 3, replied: 1, done: 1, none: 1, pending: 0 });
  assert.equal(f.a.replyReviewStatus().stats.pushed, 3);
  assert.ok(f.a.state().awaitLog.every(e => !('text' in e)), '只记编号和时间，不存正文');
  // 先点了「处理了」、24 小时内又回了话：改记成回了
  f.a.saveState({ awaitLog: [{ id: 'await:x:k0', at: NOW - 60 * MIN, source: 'msg:x:k0', conv: 'x', group: false, outcome: 'done' }] });
  const again = snap([['x', false, [['辛', '材料能帮我看一下吗', 400], ['我', '看完了', 20]]]]);
  f.a.trackAwaitOutcomes({ ...again, at: NOW + 26 * 60 * MIN }, NOW);
  assert.equal(f.a.state().awaitLog[0].outcome, 'replied');
  // 状态文件里的记录被改坏（不是数组）：按空处理，提醒照常
  f.a.saveState({ awaitLog: { broken: true } });
  assert.deepEqual(f.a.awaitStats(), { days: 7, pushed: 0, replied: 0, done: 0, none: 0, pending: 0 });
  assert.doesNotThrow(() => f.a.remind());
});

test('下班小结：近 7 天提醒过才带一句「提醒 N 条、回了 M 条」', () => {
  const s = snap([['ask', false, [['甲', '材料能帮我看一下吗', 300]]]]);
  const withStats = R.dueNotices({ snapshot: s, settings: SETTINGS, now: NOW, replyStats: { days: 7, pushed: 6, replied: 4 } });
  assert.match(withStats.find(n => n.kind === 'day-summary').text, /近 7 天提醒你回复 6 条，其中 4 条你随后回了。/);
  const none = R.dueNotices({ snapshot: s, settings: SETTINGS, now: NOW, replyStats: { days: 7, pushed: 0, replied: 0 } });
  assert.doesNotMatch(none.find(n => n.kind === 'day-summary').text, /近 7 天提醒/);
});

// ---- 复审第二轮回执的反例（2026-12-11 晚）----
test('复审第二轮：「辛苦帮我把…了」「谢谢帮我拉一下会」是在托我办事；谢已经办完的仍算收尾', () => {
  for (const text of ['辛苦帮我把这个PR合了', '谢谢帮我拉一下会', '麻烦帮我把权限开一下']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'strong:ask', text);
  }
  for (const text of ['谢谢你帮我把报告改了', '辛苦你帮我处理了', '谢谢你帮我看完了', '谢谢帮忙']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'closed:ack', text);
  }
});

test('复审第二轮：许诺只在「很快就回」时才提醒；隔天才给、只是说会看看的只列为可能要回', () => {
  for (const mine of ['稍等，我查下', '稍等，我看看', '晚点回你', '我问问', '等会给你答复']) {
    assert.equal(verdict([['我', mine], ['他', '好的']]), 'strong:promised', mine);
  }
  for (const mine of ['好的我看看', '下周一发你', '下午回你', '明天给你', '晚点，明天上午回你', '我研究下']) {
    assert.equal(verdict([['我', mine], ['他', '好的']]), 'weak:promised', mine);
  }
  assert.equal(verdict([['我', '好的我看看'], ['他', '👍']]), 'weak:promised');
});

test('复审第二轮：说话人自己的打算不算请求；后半句是别人找你、要你做的不算收尾', () => {
  assert.equal(verdict([['我', '我发你了'], ['他', '好的，我明天尽快改下']]), 'closed:ack');
  assert.equal(judge([['我', '我发你了'], ['他', '好的，我明天尽快改下']]).unsure, true);
  assert.equal(verdict([['我', '我发你了'], ['他', '收到，明天老板叫你去办公室']]), 'weak:statement');
  for (const text of ['好的，有问题再找你', '谢谢，改天请你吃饭', '好的，我晚点发你']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'closed:ack', text);
  }
});

test('复审第二轮：「不知道 / 以为」只管所在的分句；问完说「知道了，不过…」不算自己收了尾', () => {
  assert.equal(verdict([['我', '我发你了'], ['他', '我以为你知道，啥时候发版']]), 'strong:ask');
  assert.equal(verdict([['我', '我发你了'], ['他', '不知道怎么弄']]), 'weak:statement');
  assert.equal(verdict([['他', '这个怎么配？', 300], ['他', '知道了，不过还有个问题', 280]]), 'strong:ask');
  assert.equal(verdict([['他', '那个参数是多少？', 300], ['他', '哦我找到了，不用了', 280]]), 'closed:self-closed');
});

test('第四轮反例：「我那个请假单记得批下」里的「我」只是说东西是谁的，仍是托付；对方自己的安排不算', () => {
  for (const text of ['好的，我那个请假单记得批下', '好的，我提的PR有空看下', '收到，我的权限抽空开下', '好的，我这边的也尽快处理下哈', '给我尽快处理下']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'strong:ask', text);
  }
  for (const text of ['好的，我今晚抽空改下', '好的，我这边尽快处理下']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'closed:ack', text);
  }
  assert.equal(RJ.judgeMention({ kind: 'text', text: '@张三 好的，我那个请假单记得批下' }).level, 'strong');
});

test('第四轮反例：「帮我看下啦」「帮忙处理下了」是请求；「帮我看了一下」「昨天帮我顶班」谢的是办完的', () => {
  for (const text of ['辛苦帮我看下啦', '谢谢帮我看一下啦', '谢谢帮忙看下了', '辛苦帮忙处理下了', '麻烦帮我看看啦', '这个事要麻烦你帮忙了']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'strong:ask', text);
  }
  for (const text of ['谢谢你帮我查了一下日志', '谢谢你昨天帮我顶班', '谢谢你帮我把快递带下来']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'weak:statement', text);
  }
  for (const text of ['辛苦帮我合了', '感谢大家的支持', '谢谢你帮我看了一下', '谢谢帮我顶了一下午']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'closed:ack', text);
  }
});

test('第四轮反例：把事转给我、找我要东西的后半句不算收尾；对方自己冲着我做的事仍算', () => {
  for (const text of ['好的，那转你处理了', '行，那发你审批', '好的，那找你要一下数据', '好的，先给你审', '好的，那转你了，今天要闭环', '好的，我发你了你处理吧']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'weak:statement', text);
  }
  for (const text of ['好的，我发你了', '好的，回头找你', '好的，明天叫你', '好的，我帮你查下', '好的，我给你看一下', '好的，我帮你查下，稍等', '好的，回头找你，先忙了']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'closed:ack', text);
  }
  assert.equal(RJ.judgeMention({ kind: 'text', text: '@张三 好的，那转你处理了' }).level, 'strong');
});

test('第四轮反例：问完说「找到了，不过还是谢谢」仍算自己收了尾；回答里的「好像是谁改了配置」不是在问', () => {
  for (const tail of ['找到了，不过还是谢谢', '不用了，但还是谢谢哈', '没事了，只是确认下', '解决了，而且比想的简单']) {
    assert.equal(verdict([['他', '帮我看下这个报错', 300], ['他', tail, 280]]), 'closed:self-closed', tail);
  }
  assert.equal(verdict([['他', '帮我看下这个报错', 300], ['他', '搞定了，还有点小问题', 280]]), 'strong:ask');
  for (const text of ['不清楚，好像是谁改了配置', '我也不清楚，可能是哪个配置没改', '不知道啊，可能要几天']) {
    assert.equal(verdict([['我', '啥时候能好'], ['他', text]]), 'closed:answered', text);
  }
  assert.equal(verdict([['我', '我发你了'], ['他', '不知道，啥时候开会来着']]), 'strong:ask');
  assert.equal(verdict([['我', '我发你了'], ['他', '没想到这么快，谁做的']]), 'strong:ask');
});

test('第四轮反例：我说「周末查」「星期一给你」只列为可能要回；我托对方的「帮我查下」「回头你看下」不是我的许诺', () => {
  for (const mine of ['周末我查一下', '明早我查下', '星期一给你答复', '下礼拜回复你', '过两天回复你', '改天我问下', '节后我确认下', '年后给你答复', '下班前给你', '晚点再说', '明天我把你要的数据发你']) {
    assert.equal(verdict([['我', mine], ['他', '好的']]), 'weak:promised', mine);
  }
  for (const mine of ['帮我查下这个单号', '你帮我问问同事', '到了跟我确认下', '回头你看下', '有空帮我看看', '你让他等一下', '回头找你吃饭']) {
    assert.equal(verdict([['我', mine], ['他', '好的']]), 'closed:ack', mine);
  }
  for (const mine of ['等一下哈', '我问问', '让我查下']) {
    assert.equal(verdict([['我', mine], ['他', '好的']]), 'strong:promised', mine);
  }
});

test('第五轮反例：我托对方稍后办的事不是我的许诺，对方回「好的」不提醒「你说过稍后回复」', () => {
  for (const mine of ['晚点帮我查下', '回头麻烦你看下', '稍后麻烦你确认下', '回头帮我问下', '回头让同事看下', '你等下确认一下', '你晚点帮我查一下', '你一会儿看下',
    '你晚点给我反馈', '请晚点反馈一下', '下午麻烦你确认下', '明天帮我看下这个PR', '回头跟我确认下', '辛苦晚点看下']) {
    assert.equal(verdict([['我', mine], ['他', '好的']]), 'closed:ack', mine);
  }
  // 我自己要做的仍算：句里有「我」当主语、「你」只是动作的对象、或只是让对方等一下
  for (const mine of ['晚点回你', '请稍等', '你稍等', '你等一下', '我晚点帮你查下', '晚点帮你看看', '回头看下你发的', '晚点我让同事回你', '稍后跟你确认', '等下我问下你们领导', '让我查下']) {
    assert.equal(verdict([['我', mine], ['他', '好的']]), 'strong:promised', mine);
  }
  for (const mine of ['明天我把你要的数据发你', '明天申请下来再回你', '稍等，明天答复你']) {
    assert.equal(verdict([['我', mine], ['他', '好的']]), 'weak:promised', mine);
  }
});

test('第五轮反例：「辛苦帮我看了一下」「麻烦你帮我改了半天」谢的是办完的，不是请求；后面还要我回话的仍是请求', () => {
  for (const text of ['辛苦帮我看了一下', '辛苦你帮我查了下', '辛苦你帮我顶了一下午']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'closed:ack', text);
  }
  for (const text of ['麻烦你帮我看了一下', '麻烦你帮我改了半天', '辛苦你帮我查了一下日志']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'weak:statement', text);
  }
  for (const text of ['辛苦帮我查下了', '辛苦帮我看下啦', '辛苦帮我把这个PR合了', '这个事要麻烦你帮忙了', '麻烦帮我看了下再回我', '麻烦帮我订下周的会议室']) {
    assert.equal(verdict([['我', '我发你了'], ['他', text]]), 'strong:ask', text);
  }
});

test('第五轮反例：「我这个周末抽空整理一下」是对方自己的安排；「但还是要谢谢你」仍算自己收了尾，「不过想再问一下」不算', () => {
  assert.equal(verdict([['我', '我发你了'], ['他', '好的，我这个周末抽空整理一下']]), 'closed:ack');
  assert.equal(verdict([['我', '我发你了'], ['他', '好的，我那个请假单记得批下']]), 'strong:ask');
  assert.equal(verdict([['他', '帮我看下这个报错', 300], ['他', '找到了，但还是要谢谢你', 280]]), 'closed:self-closed');
  assert.equal(verdict([['他', '帮我看下这个报错', 300], ['他', '没事了，只是确认下', 280]]), 'closed:self-closed');
  assert.equal(verdict([['他', '帮我看下这个报错', 300], ['他', '找到了，不过想再问一下', 280]]), 'strong:ask');
});
