'use strict';
// 「我是不是真的欠对方一句回复」的规则判定（2026-11-16，从微信 Tab v0.5 搬来，WeLink 共用）。
// 2026-11-15 真实数据实测：微信「待回复」26 条里约 20 条是正常收尾（回表情、「好的/谢谢」、打招呼、群发通知、我问对方答）。
// 只看对方最后一段连续发言（burst）和我紧挨着的上一段，纯函数、与消息来源无关。
// 消息形状：{ mine: true|false|null, kind: 'text'|'sticker'|'system'|'other', text, at }，按时间从早到晚。
//
// 2026-12-11 少打扰改版（不依赖模型也要判得准；反馈「对方回了好的还提醒」）。依据：132 天真实 WeLink 记录回放 + 另一个模型盲标。
//   - 链接、图片块不参与判断（链接里的 ? 不是问号）；模板和系统生成的长消息、对方的自动回复不算在等我；
//   - 收尾话放宽：「好的，我知道了」「收到，辛苦领导」「谢谢X哥」这类以收尾词开头、后面没有问句和转折的短句都算收尾；
//   - 问句收紧：「好的呢」「没什么」「我知道怎么弄了」「得看开发能不能调出来」「我问问会不会封号」是陈述；
//   - 请求放宽：「你看下」「作业你要收下」「记得刷新下哈」「需要你们指导下」「弄好了说一下」这类没有问号的托付算该回
//     （陈述句不再单条提醒后，靠这里保住真请求）；
//   - 对方问完又自己收了尾（「找到了」「不用了」「好，我看看哈」）：多半已在别处解决，算已说完；光发一个表情不算（多半在催）；
//   - 我最近一句是「稍等 / 晚点回你 / 我查下」、对方回「好的」：我还欠着，算该回（reason: promised，提醒文案单独写）；
//     许诺之后我又说过别的话、许的是隔天才给（「明天给你」）、或只是说会看看（「好的我看看」）：只列为可能要回；
//   - 把握不大的「已说完」带 unsure 标记：不提醒，但 AI 复核开着时仍送去看一眼；
//   - 复审返工（同日）：道谢里夹着的请求仍算请求（「谢谢，帮忙拉会」）；「对了，…」「收到告警了，…」不算收尾；
//     请求不跨逗号匹配；自动回复只认开头的标记；人写的【求助】标题不当模板；
//   - 群里 @我 的消息也看内容（judgeMention）：只是「收到 / 好的 / 谢谢」的算已说完；一次 @ 了三个人以上又没有问句的算可能要回。
//   - 第四轮复审（同日）：「我那个请假单记得批下」里的「我」只是说东西是谁的，仍是托付；「辛苦帮我看下啦」「谢谢帮忙看下了」是请求，「帮我看了一下」才是办完；
//     「好的，那转你处理了」「那找你要一下数据」后面是要我做的事，不算收尾；「找到了，不过还是谢谢」仍算自己收了尾；
//     我说的「周末查」「星期一给你」只列为可能要回，我托对方的「帮我查下」「回头你看下」不是我的许诺。
//   - 第五轮复审（同日）：我托对方稍后办的事不是我的许诺（「晚点帮我查下」「回头麻烦你看下」「你一会儿看下」「请晚点反馈一下」）；
//     「辛苦帮我看了一下」「麻烦你帮我改了半天」谢的是办完的，不是请求。

const WEAK_EXPIRE_MS = 24 * 3600 * 1000;    // 没有问句的「可能要回」只在 24 小时内显示
const SELF_CLOSE_GAP_MS = 10 * 60 * 1000;   // 问完至少隔这么久再道谢才算自己收了尾（紧跟着的「谢谢」是提前道谢）
const MANY_MENTIONS = 3;                    // 一条消息 @ 了这么多人：是在群里布置或通知，不是单独等我
// 群里点名时带截止时间的布置：「周五前把材料提交」「明天上午前给我」。对方说自己的计划（「我周五前提交」）不算。
const DEADLINE_RE = /(?<!我[^，。,！!？?；;]{0,6})(今天|明天|后天|今晚|本周|这周|下周|月底|周[一二三四五六日天]|\d{1,2}[号日])[^，。,！!？?；;]{0,4}(之前|前|内)[^，。,！!？?；;]{0,10}(提交|反馈|完成|给到|发出|回复|确认|上传|更新|填好|填写|交|发我|给我)(?![^，。,！!？?；;]{0,6}[已了])/;

// 图片块（含被截断的）、链接：不算「说了什么」
const MEDIA_RE = /\/:um_begin\{[\s\S]*?(?:\}\/:um_end|$)|\[(?:图片|文件|视频|语音|位置|名片|链接)\]/g;
const URL_RE = /(?:https?:\/\/|www\.)[^\s一-龥，。；！？）】」]+/gi;
const HAS_MEDIA_RE = /\/:um_begin\{|\[(?:图片|文件|视频|语音|位置|名片|链接)\]|https?:\/\/|www\./i;
const clean = s => String(s || '').replace(MEDIA_RE, ' ').replace(URL_RE, ' ').replace(/\s+/g, ' ').trim();

// 明确问句、请求：直接算
const ASK_RE = /[?？]|吗|(?<![什怎这那多要])么[\s。.!！~～]*$|别忘了|不要忘了|你记得|记得帮|能不能|能否|可不可以|可以不|是否|在不在|在吗|在么|在不|要不要|行不行|好不好|方便吗|你帮我|(?<![他她])帮我[看查找弄问拿带]|帮个忙|帮下忙|麻烦你(?!们?[了啦])|请你(?![吃喝])|请您(?![吃喝])|请帮|辛苦你(?!们?[了啦])|^\s*请(?!问题)|[，,。；;]\s*请|麻烦[^，。,！!？?；;]{0,8}(看|确认|审|回|发|帮|处理|提供|安排|协调|支持|反馈|评估|更新|转|拉|加)(?![^，。,！!？?；;]{0,3}[了啦过])|请[^，。,！!？?；;]{0,6}(确认|审核|审批|评审|反馈|回复|看下|看一下|核对|处理)/;
// 转述里的「能不能 / 是否」不是在问我：「得看开发能不能调出来」「我问问会不会封号」
const INDIRECT_SEG_RE = /(?:得看|要看|就看|主要看|关键看|取决于|不确定|不知道|不清楚|(?<![你您])(?:看看|看下|看一下|问问|问下|问一下|确认下|确认一下|研究下|试试|想想))[^，。,！!？?；;]{0,12}(?:能不能|能否|是否|可不可以|要不要|行不行|好不好|会不会|有没有|是不是|(?<x>[一-丌与-龥])不\k<x>)/g;
// 没有问号的托付：冲着「你」来的动作、求助、要东西、等回话。「我给你看一下」「我帮你查下」是对方在做事，不算。
const REQ_RE = new RegExp([
  /(?<![给帮替跟和向])你[^，。,！!？?；;]{0,3}(看下|看一下|看看|瞅瞅|确认下|确认一下|审下|审一下|评审下|过一下|过下|回下|回一下|回复下|回复一下|处理下|处理一下|核对下|核对一下|试下|试一下|试试|查下|查一下|更新下|更新一下|改下|改一下|补下|补一下|弄下|弄一下|填下|填一下|批下|批一下)/,
  /(?<![给帮替跟和向])你[^，。,！!？?；;]{0,10}(一下|下)[哈吧啊呀哦呗嘛]?[\s。.!！~～]*$/,
  /(?<!(?<![帮给替跟找回发叫])我(?!的|[这那](?![边里儿]|个?(?:周|星期|礼拜|月|两天|几天|阵|会儿?)))[^，。,！!？?；;的]{0,6})(记得|抽空|有空|尽快|抓紧|务必)[^，。,！!？?；;]{0,12}(一下|下)[哈吧啊呀哦呗嘛]?[\s。.!！~～]*$/,
  /(需要|想请|想让|想找|希望|得找|要找)(你|您|你们)/,
  /(?<![我他她])帮忙|(?<![他她])帮我|帮下|求助|求教|请教|请问|想问|问你|问您|^\s*问(一下|下)|咨询下|咨询一下|打扰一下|打扰下|有个事|有件事|有个问题.{0,2}(想|要|请|问)/,
  /(跟|找|向|和)你[^，。,！!？?；;]{0,4}(问|确认|请教|打听|核实|对齐|聊|商量|沟通|汇报|讨论|约)/,
  /辛苦[^，。,！!？?；;]{0,6}(看|确认|审|回|发|帮|处理|支持|跟进|安排|协调|提供|更新|反馈|评估)(?![^，。,！!？?；;]{0,3}[了啦过])/,
  /回个?电话|回电|找我一下|找下我|(回我|回复我|回下我|给我回|联系我|告诉我|通知我|提醒我|打我电话)(?!.{0,4}[了过的说])/,
  /(发给我|传给我|转给我|共享给我|分享给我|同步给我)(?!.{0,6}[了过的])|(拉我|加我)(一下|下|进|入|到)/,
  /(给|跟|和|同|向)我们?说(一下|一声|下)|(?<!我[^，。,！!？?；;]{0,8})说(一下|一声)|等你|等您|等回复|盼复|望回复|请回复|收到请回|看到[^，。,！!？?；;]{0,2}回|你[^，。,！!？?；;]{0,6}(尽快|抓紧|务必)|你(把|再(?!见)|给我)/,
].map(r => r.source).join('|'));
// 道谢里的「帮忙」、客气话里的「有事找我」不是在求我
// 「谢谢你帮我看完了」「感谢支持」谢的是已经帮过的；后面带「一下 / 看看」的（「谢谢帮忙看下」）还是在请我
const THANKS_HELP_RE = /(谢谢|感谢|多谢)(你们?|您|大家|各位)?的?(?:昨天|昨晚|今天|刚才|刚刚|上次|这次|上午|下午|早上|之前|一直|最近|这几天|这段时间)?(帮我|帮忙|帮助|支持|配合|协助)[^，。,！!？?；;]*/g;
// 还没做的事带「一下 / 看看」，在句中也算（「谢谢帮我拉一下会」），后面跟着「了 / 啦」也还是请求（「辛苦帮我查下了」「帮我看下啦」）；
// 做完的事是「看了一下」「问了下」「顶了一下午」。「带下来」「记下了」里的「下」不是「一下」。
const DONE_BIT = '了(?:一下午?|下|一会儿?|半天|好久|很久|一上午|一晚上|一天|几天)';
const DONE_BIT_RE = new RegExp(DONE_BIT, 'g');
const TENTATIVE_RE = /一下(?!午)|[看查问拉改发回填批审试弄搞办约订找催转推提带拿加建开对核过合]下(?![来去午周次面个月班载单线架])|看看|试试|瞅瞅|问问|查查|下[哈吧啊呀哦呗嘛]?[\s~～]*$|(?<![记收拿定留存写买放剩落停])下[了啦][哈呀啊哦]?[\s~～]*$/;
const tentative = s => TENTATIVE_RE.test(s.replace(DONE_BIT_RE, ' '));
// 「辛苦帮我合了」「辛苦帮我看了一下」「麻烦你帮我改了半天」谢的是办完的；「辛苦帮我把这个 PR 合了」「辛苦帮我查下了」「这事要麻烦你帮忙了」「帮我看了下再回我」是在托我办事
const DONE_HELP_RE = new RegExp(`(辛苦|麻烦)(你们?|您|大家|各位)?[^，。,！!？?；;]{0,4}帮(我|忙)[^，。,！!？?；;]{0,10}(?:了[哈呀啊]?|${DONE_BIT}[^，。,！!？?；;再后]{0,8})(?=[\\s，。,！!~～]|$)|帮了我?(大忙|很多)|帮大忙|帮忙了`, 'g');
const stripThanks = t => t.replace(THANKS_HELP_RE, m => (tentative(m) ? m : ' ')).replace(DONE_HELP_RE, (m, ...a) => {
  const at = a[a.length - 2], whole = String(a[a.length - 1]);
  return /把/.test(m) || tentative(m) || /(?:要|得|只能|只好|需要)$/.test(whole.slice(0, at)) ? m : ' ';
});
const OFFER_RE = /(有事|有急事|有问题|有需要|需要的话|随时|不行就|必要时)[^，。,！!？?；;]{0,6}(打我电话|联系我|找我|叫我|喊我|说一声|说一下|告诉我|跟我说|问我)/g;
// 疑问词：前面有「不知道」这类转述时只是陈述
const WH_RE = /什么|啥|哪|何时|几时|几点|几号|几个|几天|多久|多少|谁|为啥|为什么|怎么|咋|干嘛|干啥|是不是|有没有|([一-丌与-龥])不\1|要不|来个|发我|给我发/;
const WH_NEG_ALL_RE = /不知道|不清楚|不晓得|不确定|没想到|谁知道|以为|怪不得|难怪/;
const WH_NEG_CLAUSE_RE = /没什么|没啥|什么都|啥都|哪都|谁都|怎么都|多少有点|多少也|都可以|也可以|也是可以|都行|就行|就好|就可以|都没问题|没问题|没关系|不要紧|随便|无所谓|哪个.{0,8}哪个|什么.{0,8}什么|谁.{0,8}谁|怎么.{0,8}怎么|哪怕|哪里哪里|不怎么|没怎么|怎么样都|要不然|要不是|差不多/;
const WH_SPLIT_RE = /[，。,！!；;\s]+/;
// 前一分句说了「不清楚 / 没想到」，这一分句以推测、结果开头（「好像是谁改了配置」「才几个人报名」）：是接着说明，不是在问
const HEDGE_HEAD_RE = /^(?:好像|可能|估计|大概|也许|或许|似乎|应该|原来|结果|才|就|只|看)/;
// 间接疑问：「我知道怎么弄了」「我来看看迭代出了什么结果」「找到在哪了」是陈述，不是在问我
const WH_INDIRECT_RE = /我们?.{0,6}(知道|晓得|明白|清楚|懂|看看|看下|看一下|想想|想下|想一下|研究|确认|查查|查下|查一下|问问|问下|问一下|了解|搞清|弄清|试试|找找)[^，。,！!？?；;]{0,24}(什么|啥|哪|谁|怎么|咋|为啥|为什么|多少|几|是不是|有没有)|(?<![你您])(知道|明白|清楚|搞懂|弄懂|搞清楚|弄清楚|想起来|找到|查到|看到|记得).{0,10}(什么|啥|哪|谁|怎么|咋|为啥|为什么|多少|几).{0,8}[了啦][\s。.!！~～]*$/;
// 我上一句是不是在问（宽松：我问了、对方答了没反问＝这轮聊完了）
const MY_ASK_RE = /怎么|什么|啥|哪|几|多少|谁|为啥|为什么|可以不|行不|[?？]|吗/;
// 我是不是许诺过稍后答复。只看短句（长文里的「回头想想」不是许诺）。
const MY_PROMISE_MAX = 60;
// 已经给了：发了东西，或者说了「查到了 / 上传好了 / 已经回复你了」
const MY_FULFIL_RE = /发你了|发了|发过去了|给你了|已发|已经?(回|答|发|处理|搞|弄|上传|同步|更新)|(回复|答复|回|发|给)[你您][^，。,！!？?；;]{0,6}了|上传好了|传好了|查到了|找到了|问到了|搞定了|弄好了|处理好了|可以了|好了[\s。.!！~～]*$|\[图片\]|\[文件\]|https?:\/\/|\/:um_begin/;
// 许诺分两种。很快就回的算还欠着：「稍等」「晚点回你」「我查下」「我问问」。
// 隔天或到某个时段才兑现的（「明天给你」「下周一发你」「下午回你」）、只是说会看看的（「好的我看看」）：几小时后就提醒不合适，只列为可能要回。
// 「回头请你吃饭」「等下我要出门」不算许诺。
const DAY_WORDS = '明天|明早|明晚|后天|今晚|下午|晚上|下班前|周末|本周内?|这周内?|下下?周|下下?礼拜|下下?星期|(?:周|星期|礼拜)[一二三四五六日天]|下个?月|月底|月初|年底|年后|节后|过两天|过几天|改天';
const PROMISE_ACT = '回你|回复你|答复你|给你|发你|找你(?!吃|喝|玩|聚)|跟你说|同步你|反馈|答复|看看|看下|看一下|查查|查下|查一下|问问|问下|问一下|确认|找找|找下|找一下';
// 「帮我查下」「跟我确认下」「回头你看下」「你让他等一下」是我在托对方或说别人，不是我的许诺。
// 许诺那半句里（到动作为止）有托办的说法、又没有「我」当主语的，也不算：「晚点帮我查下」「回头麻烦你看下」「你一会儿看下」「请晚点反馈一下」「回头让同事看下」；
// 「我晚点帮你查下」「明天我把你要的数据发你」「晚点看下你发的」仍算。单说「请稍等」「你等一下」是让对方等我，仍算。
const ASKED_OTHER_RE = /帮我|帮忙|帮下|麻烦|辛苦|拜托|(?<!申)请(?![假示])|(?:让|叫|喊)(?!我)|(?:给|跟|向|和|同)我|(?<![回给发找问跟和复步诉知系陪谢帮替向为对把等])[你您]/;
const MY_SUBJECT_RE = /(?<![帮给替跟叫找回发诉向和同])我(?!的|[这那])/;
const NOT_ASKED = '(?<![帮给替叫跟和向找])';
const MY_WAIT_RE = /(?<![他她]们?)(?:稍等|等下|等一下|等会|等一会|稍后|待会)儿?[哈啊呀吧]?(?=[\s，,。.!！~～]|$)/;
const MY_PROMISE_SOON_RE = new RegExp(`(?:稍等|等下|等一下|等会|等一会|晚点|晚些|稍后|回头|待会|过会|一会)儿?(?![你您])[^，。,！!？?；;]{0,8}(?:${PROMISE_ACT})|${NOT_ASKED}我先?(?:查查|查下|查一下|问问|问下|问一下|确认下|确认一下|找找|找下|找一下)|给你(?:回|答复|反馈)(?![^，。,！!？?；;]{0,6}了)|(?:回复你|答复你)(?![^，。,！!？?；;]{0,6}了)`);
const MY_PROMISE_LATER_RE = new RegExp(`(?:${DAY_WORDS})(?![你您])[^，。,！!？?；;]{0,8}(?:${PROMISE_ACT})|${NOT_ASKED}我先?(?:看看|看下|看一下|想想|想一下|研究下|研究一下|试试|试下|试一下)|(?:晚点|晚些|回头|稍后|待会|等会|过会|${DAY_WORDS})儿?再(?:说|聊|讲|议)`);
const PROMISE_DAY_RE = new RegExp(`${DAY_WORDS}|\\d{1,2}[号日]`);
const mine = (re, c) => { const m = re.exec(c); if (!m) return false; const head = c.slice(0, m.index + m[0].length); return !ASKED_OTHER_RE.test(head) || MY_SUBJECT_RE.test(head); };
const promiseKind = (t) => {
  const cs = String(t).split(/[，。,！!？?；;]+/).filter(Boolean);
  const soon = cs.some(c => MY_WAIT_RE.test(c) || mine(MY_PROMISE_SOON_RE, c));
  if (!soon && !cs.some(c => mine(MY_PROMISE_LATER_RE, c))) return '';
  return soon && !PROMISE_DAY_RE.test(t) ? 'soon' : 'later';
};
// 收尾话：整句只由这些词（加语气词、标点、表情）组成
const ACK_WORD = '好的|好滴|好嘞|好哒|好叻|好勒|好咧|好吧|好呀|好|嗯|恩|哦|噢|喔|ok|okk|okay|欧克|收到|了解|明白|知道了|晓得了|懂了|行|没问题|太感谢|非常感谢|十分感谢|万分感谢|太谢谢|谢谢|谢啦|谢了|多谢|感谢|thanks|thx|不客气|不用谢|没事|晚安|拜拜|再见|哈|嘿|嘻|呵|嗷|对|是的|是|可以|确实|同意|有道理|不错|挺好|很好|太好了|完美|给力|厉害|牛|赞|棒|666|你|呀|啊|啦|了|呢|哒|滴|的|吧|哇|耶|辛苦|辛苦了|麻烦了|麻烦你了|麻烦您了|麻烦大家了|打扰了';
const ACK_RE = new RegExp(`^(?:${ACK_WORD})+$`, 'i');
// 句首不靠标点也认得出的收尾词（后面可以直接跟称呼：「谢谢王哥」「好的李博」）
const ACK_HEAD_RE = /^(?:好的|好滴|好嘞|好哒|好吧|嗯嗯|收到|了解|明白|知道了|太感谢|非常感谢|谢谢|谢啦|多谢|感谢|辛苦了|辛苦|麻烦了|ok|okay)+/i;
const ADDRESS_RE = new RegExp(`^(?:.{0,3}(?:哥|姐|总|工|博|老师|领导|老板|同学|兄|大佬|大神|师兄|师姐|师傅|主任|经理|专家)[了啦哈呀]*|[你您]们?[了啦哈呀]*|[了啦哈呀]+|(?:你们?的?|您的?|大家的?|各位的?)?(?:帮忙|帮助|支持|配合|理解|指导|分享|提醒|反馈|解答|解惑|回复|告知|协调)[了啦]?|[你您]?帮(?:我|忙)[^，。,！!？?；;]{0,8}(?:[了啦]|${DONE_BIT}))$`);
const THANKS_RE = /谢|感恩|辛苦|麻烦了|拜托/;
// 「收尾词，后面再跟半句」要算收尾：开头得是答应、收到、道谢（「对了，…」「是的，…」后面跟的是正事）
const ACCEPT_HEAD_RE = /^(?:好|嗯|恩|哦|噢|喔|ok|欧克|收到|了解|明白|知道了|晓得了|懂了|行|没问题|没事|可以|同意|谢|感谢|多谢|太感谢|非常感谢|thanks|thx|辛苦|麻烦了)/i;
// 后半句得是对方自己的打算、收束或道谢：「我知道了」「那就这样」「已经装好了」「辛苦了」
const SELF_TAIL_RE = /^(?:我|咱|那|就|先|这就|马上|立刻|回头|稍后|稍等|晚点|待会|等会|等下|等一下|今天|今晚|明天|后天|上午|下午|晚上|周[一二三四五六日天]|下周|下次|改天|已|帮了|有问题再|有事再|有空再|有需要再|谢|感谢|多谢|辛苦|麻烦了|打扰了)/;
// 后半句里出现「你」：只有说话人自己冲着你做的事才算收尾（「有问题再找你」「回头请你吃饭」「我晚点发你」「我帮你查下」）；
// 要你做的、别人找你的、把事转给你的不算（「那你明天过来一趟」「那转你处理了」「那找你要一下数据」「先给你审」）
const TO_YOU_HEAD = '(?:那|我|咱|就|先|再|来|去|会|马上|立刻|这就|回头|稍后|晚点|待会|等会|到时候?|今天|今晚|明天|后天|上午|下午|晚上|周[一二三四五六日天]|下周|下次|改天|有问题|有事|有空|有需要)*';
const TO_YOU_END = '(?:了|啦|哈|吧|啊|呀|哦|的)*$';
const SELF_TO_YOU_RE = new RegExp('^' + TO_YOU_HEAD + '(?:' + [
  '(?:谢谢?|感谢|多谢)[你您]',
  '(?:帮|替)[你您]们?[^你您]{0,8}$',
  '给[你您]们?(?:再|也|先|去)?(?:看|查|问|弄|搞|排|改|发|带|送|拿|找|催|盯|申请|回|答复|反馈|同步|更新|留|订|约|开|拉|加|建|写|做|装|试|跑|测|修)[^你您]{0,6}$',
  '(?:跟|和)[你您]们?(?:说|讲|聊|同步|一起[^你您]{0,4})(?:一声|一下|下)?' + TO_YOU_END,
  '请[你您]们?(?:吃|喝)[^你您]{0,4}$',
  '(?:找|问|给|陪|叫|喊|联系|通知|告诉|回复?|发|同步|转)[你您]们?(?:结果|进展|一声|邮箱|邮件|微信)?' + TO_YOU_END,
].join('|') + ')');
// 问完之后说「不急」是客气，不是不用回了
const PATIENT_RE = /不急|不着急|慢慢来|有空|空了|方便的?时候|闲了|啥时候都行|晚点也行/;
// 问完之后算「自己收了尾」的开头词：「好，我看看」「知道了」「谢谢」。「对 / 是 / 嗯 / 可以」开头的多半是接着自己的话往下说，不算。
const CLOSE_HEAD_RE = /^(?:好|ok|收到|明白|了解|知道了|懂了|谢|感谢|多谢|太感谢|非常感谢|没事|没问题)/i;
// 收尾词后面接着转折、追加：话没说完
const CONTINUE_RE = /不过|但是|但|可是|只是|另外|还有|对了|顺便|问题是|而且/;
// 自己收尾：问完之后说找到了、不用了
const RETRACT_RE = /找到了|搞定了|解决了|弄好了|修好了|没事了|不用了|不需要了|不用管|先不用|算了|忽略|当我没[说问]|我自己(来|弄|搞|处理|解决|看)|已经?(处理|解决|搞定|弄好|找到|问到|拿到)|问到了|查到了|拿到了|知道了|明白了|懂了|会了|正常了|恢复了|没问题了/i;
// 收了尾又接着说事（「知道了，不过还有个问题」）不算；转折后面只是道谢、补一句说明的仍算（「找到了，不过还是谢谢」「没事了，只是确认下」）
const RETRACT_CONTINUE_RE = /(?:不过|但是|但(?!愿)|可是)(?![^，。,！!？?；;]{0,4}(?:谢|感谢|多谢|辛苦))|只是(?![^，。,！!？?；;再]{0,4}(?:谢|感谢|多谢|辛苦|确认下|确认一下|问问|问下|问一下|想确认|想问))|另外|还有|对了|顺便|问题是/;
const NOTICE_RE = /^\s*【|⏰|🛒|#\S+|双1[12]|优惠|福利|活动时间|温馨提示|报名|团购|秒杀|下单/g;
// 模板、系统生成的长消息（「（1/2）【XX 反馈】…」「# 标题…」「<p>…」）：不是一句冲着我说的话
const TEMPLATE_MACHINE_RE = /^[\s\u2060]*(?:[（(]\d+\/\d+[）)]|#{1,3}\s|<p>|<div|\[[\w.-]+\.(?:log|txt|json)\])/;
const TEMPLATE_TITLE_RE = /^[\s\u2060]*【[^】]{2,24}】/;
const FIELD_LABEL_RE = /(?:^|[\s，。；;】])[^\s，。；;：:【】]{2,8}[：:]/g;
const TEMPLATE_MIN = 80;
// 对方不在、系统代答：不是在等我
const AUTO_REPLY_RE = /^[\s\u2060]*(?:[[【(（]\s*自动回复\s*[\]】)）]|自动回复\s*[:：])/;
const GREET_RE = /打招呼的消息|已添加了|通过了你的朋友验证/;
const CLAUSE_SPLIT_RE = /[\s，,。.!！~～、…；;：:]+/;
const EMOJI_CODE_RE = /\u2060(?:\/[A-Za-z;:]{1,3}|\[[^\]\s]{1,12}\])/g;

/** 去掉标点、空白、[微笑] 这类表情码和 emoji，剩下的才是「说了什么」。 */
function bareText(s) {
  // WeLink 文本表情的真实编码带 U+2060 前缀，例如 /CY、/OK；普通斜杠正文保留。
  return String(s || '').replace(EMOJI_CODE_RE, '').replace(/\u2060/g, '')
    .replace(/\[[^\]\s]{1,8}\]/g, '').replace(/[\p{P}\p{S}\p{Extended_Pictographic}\s‍️]/gu, '').trim();
}
const stripCodes = s => String(s || '').replace(EMOJI_CODE_RE, ' ').replace(/\u2060/g, '').replace(/\p{Extended_Pictographic}/gu, ' ');
// 单独一句「对了」是要接着说事，不是收尾
const isPureAckText = t => { const b = bareText(t); return !b || (b.length <= 12 && b !== '对了' && ACK_RE.test(b)); };
/**
 * 我有没有还没兑现的许诺。myPrev[0] 是我最近的一句。
 *  'pending' 我最近一句就是许诺（「稍等我查下」）：还欠着；
 *  'maybe'   许诺之后我又说过别的话：可能已经答复了，把握不大；
 *  ''        没许诺，或已经给了（发了东西、说了「查到了」）。
 */
function promiseState(myPrev) {
  for (let i = 0; i < Math.min(3, myPrev.length); i += 1) {
    const raw = String(myPrev[i].text || '');
    if (MY_FULFIL_RE.test(raw)) return '';
    const t = clean(raw);
    const kind = bareText(t).length <= MY_PROMISE_MAX ? promiseKind(t) : '';
    if (kind) return i === 0 && kind === 'soon' ? 'pending' : 'maybe';
  }
  return '';
}
/** 只有图片、文件、链接，没有一个字。 */
function isMediaOnly(m) {
  if (m.kind === 'sticker' || m.kind === 'system') return false;
  if (m.kind !== 'text') return true;
  const raw = String(m.text || '');
  return HAS_MEDIA_RE.test(raw) && !bareText(clean(raw));
}
function asksText(raw) {
  const t = clean(raw);
  if (!t) return false;
  if (/[?？]/.test(t)) return true;
  const r = stripThanks(t).replace(OFFER_RE, ' ');
  if (REQ_RE.test(r)) return true;
  const d = r.replace(INDIRECT_SEG_RE, ' ');
  if (ASK_RE.test(d)) return true;
  // 句末「呢」：「你呢」「结果呢」是问；「好的呢」「是的呢」是应答
  if (/呢[\s。.!！~～]*$/.test(d)) { const head = d.replace(/呢[\s。.!！~～]*$/, ''); if (!isPureAckText(head) || !bareText(head.replace(/[你您]/g, ''))) return true; }
  // 「不知道 / 以为」只管它所在的分句：「我以为你知道，啥时候发版」后半句仍是在问
  const cs = d.split(WH_SPLIT_RE).filter(Boolean);
  return cs.some((c, i) => WH_RE.test(c) && !WH_NEG_ALL_RE.test(c) && !(i > 0 && WH_NEG_ALL_RE.test(cs[i - 1]) && HEDGE_HEAD_RE.test(c)) && !WH_NEG_CLAUSE_RE.test(c) && !WH_INDIRECT_RE.test(c));
}
function asks(m) {
  if (m.kind === 'sticker') return false;
  return asksText(m.text);
}
function isAck(m) {
  if (m.kind === 'sticker') return true;
  if (m.kind !== 'text' || isMediaOnly(m)) return false;
  return isPureAckText(m.text);
}
/** 一个分句是不是收尾：纯收尾词，或「收尾词 + 称呼」。 */
function ackClause(c) {
  if (isPureAckText(c)) return true;
  const b = bareText(c), head = b.match(ACK_HEAD_RE);
  return !!head && ADDRESS_RE.test(b.slice(head[0].length));
}
/**
 * 收尾的把握：'pure' 整句都是收尾词（「好的」「收到，谢谢」）；
 * 'tail' 以答应、收到、道谢开头，后半句是对方自己的打算或道谢（「好的，我知道了」「行，我先去开会」），把握小一些；'' 不是收尾。
 */
function ackKind(m) {
  if (isAck(m)) return 'pure';
  if (m.kind !== 'text' || isMediaOnly(m)) return '';
  const t = stripCodes(clean(m.text)).trim();
  if (!t || asksText(t)) return '';
  const clauses = t.split(CLAUSE_SPLIT_RE).filter(Boolean);
  if (!clauses.length || !ackClause(clauses[0]) || bareText(t).length > 30) return '';
  if (clauses.every(ackClause)) return 'pure';
  const rest = clauses.slice(1);
  // 把事转给你的那句后面还有话（「那转你了，今天要闭环」）：多半是要你做的事，不算收尾
  const handAt = rest.findIndex((c) => /(?:转|发|交|派)给?[你您]/.test(bareText(c)));
  const ok = ACCEPT_HEAD_RE.test(bareText(clauses[0])) && !CONTINUE_RE.test(rest.join('，')) && (handAt < 0 || rest.slice(handAt + 1).every(ackClause))
    && rest.every((c) => { const b = bareText(c); return ackClause(c) || (SELF_TAIL_RE.test(b) && (!/[你您]/.test(b) || SELF_TO_YOU_RE.test(b))); });
  return ok ? 'tail' : '';
}
const ackLike = m => !!ackKind(m);
function retracts(m) {
  if (m.kind !== 'text') return false;
  const t = clean(m.text);
  // 「知道了，不过还有个问题」是接着往下说，不算收了尾
  return !!t && bareText(t).length <= 30 && RETRACT_RE.test(t) && !RETRACT_CONTINUE_RE.test(t) && !asksText(t);
}
function isNotice(m) {
  const t = String(m.text || '');
  return m.kind === 'text' && t.length >= 30 && (t.match(NOTICE_RE) || []).length >= 2;
}
// 机器生成的长消息：分片编号、标题行、日志文件开头；或【标题】后面跟着两个以上「字段：」（一键反馈这类表单）。【求助】【紧急】这种人写的标题不算。
const isTemplate = (m) => {
  if (m.kind !== 'text') return false;
  const t = String(m.text || '');
  if (t.length < TEMPLATE_MIN) return false;
  return TEMPLATE_MACHINE_RE.test(t) || (TEMPLATE_TITLE_RE.test(t) && (t.match(FIELD_LABEL_RE) || []).length >= 2);
};
const isAutoReply = m => m.kind === 'text' && AUTO_REPLY_RE.test(String(m.text || ''));

// 群发通知里也会有「请提前报名」；但明确冲着我来的请求/问句不能被当成通知。模板消息里的问号多半是正文自带的，只认点名的请求。
const PERSONAL_STRICT_RE = /请你|请您|你帮我|麻烦你|你记得|回复我|回我|你确认|你看下|你看一下|等你/;
const PERSONAL_RE = new RegExp('[?？]|' + PERSONAL_STRICT_RE.source);
const isBroadcast = m => { const t = clean(m.text || m.content || ''); return (isNotice(m) && !PERSONAL_RE.test(t)) || (isTemplate(m) && !PERSONAL_STRICT_RE.test(t)); };

/**
 * 一对一会话：判断欠不欠回复。msgs 按时间从早到晚（可含系统提示）。
 * 返回 { level: 'strong'|'weak', reason, message } 或 { closed: 原因 }。
 *  - 对方在问/求我 → strong（该回）；message 是那句问话
 *  - 问完又自己说「找到了/不用了/好，我看看」→ closed:self-closed
 *  - 最后一句是表情、「好的/谢谢」、「好的，我知道了」之类 → closed:ack（带半句的另标 unsure，AI 复核开着时仍会看一眼）；
 *    但我最近一句是「稍等 / 晚点回你」这类许诺 → strong:promised；许诺之后我又说过别的 → weak:promised
 *  - 加好友的打招呼、群发通知和模板消息、对方的自动回复 → closed:greeting / closed:notice / closed:auto-reply
 *  - 我刚问了对方、对方答了且没反问 → closed:answered
 *  - 其他陈述、只发了图片或链接 → weak（可能要回）
 */
function judgeDirect(msgs) {
  const all = Array.isArray(msgs) ? msgs : [];
  const real = all.filter((m) => m && m.kind !== 'system');
  const burst = [];
  for (let i = real.length - 1; i >= 0; i -= 1) { if (real[i].mine !== false) break; burst.push(real[i]); }
  if (!burst.length) return { closed: 'mine' };
  const last = burst[0];
  if (burst.every(isBroadcast)) return { closed: 'notice' };        // 群发通知里的「请提前报名」不算请我
  if (isAutoReply(last)) return { closed: 'auto-reply' };
  // 末尾的图片、链接不算一句话：「好的」后面跟一张表情图，仍按「好的」收尾
  const said = burst.filter((m) => !isMediaOnly(m));
  const lastSaid = said[0] || null;
  const myPrev = [];
  for (let i = real.length - 1 - burst.length; i >= 0; i -= 1) { if (real[i].mine !== true) break; myPrev.push(real[i]); }
  const askMsg = burst.find((m) => !isBroadcast(m) && !isAutoReply(m) && asks(m));
  if (askMsg) {
    const later = lastSaid && lastSaid !== askMsg && burst.indexOf(lastSaid) < burst.indexOf(askMsg);
    if (later && !asks(lastSaid)) {
      const words = bareText(clean(lastSaid.text));               // 问完只补了一个表情：多半是在催，不算收尾
      const gap = Number.isFinite(lastSaid.at) && Number.isFinite(askMsg.at) ? lastSaid.at - askMsg.at : 0;
      const closedByAck = ackLike(lastSaid) && CLOSE_HEAD_RE.test(words) && !PATIENT_RE.test(words) && (!THANKS_RE.test(words) || gap >= SELF_CLOSE_GAP_MS);
      if (words && retracts(lastSaid)) return { closed: 'self-closed' };
      if (words && closedByAck) return { closed: 'self-closed', unsure: true };
    }
    return { level: 'strong', reason: 'ask', message: askMsg };
  }
  const kind = lastSaid ? ackKind(lastSaid) : '';
  if (kind) {
    const promise = promiseState(myPrev);
    if (promise) return { level: promise === 'pending' ? 'strong' : 'weak', reason: 'promised', message: last };
    return kind === 'pure' ? { closed: 'ack' } : { closed: 'ack', unsure: true };
  }
  const greet = all.some((m) => m && m.kind === 'system' && GREET_RE.test(String(m.text || '')));
  if (greet && !real.some((m) => m.mine === true)) return { closed: 'greeting' };
  if (isBroadcast(last)) return { closed: 'notice' };
  if (myPrev.some((m) => asks(m) || MY_ASK_RE.test(clean(m.text)))) return { closed: 'answered' };
  return { level: 'weak', reason: lastSaid ? 'statement' : 'media', message: last };
}

/**
 * 群里点名 @我 的一条消息：看内容。返回 { level: 'strong'|'weak', reason } 或 { closed: 'ack' }。
 *  - 去掉 @某人 之后只剩「收到 / 好的 / 谢谢」或表情 → closed:ack（对方是在应我，不是在等我）
 *  - 有问句或请求 → strong:ask
 *  - 一条消息 @ 了三个人以上、又没有问句或请求 → weak:mention-many（群里布置、通知，不是单独等我）
 *  - 其余（只有一个 @、什么都没说，或者有别的内容）→ strong:mention（沿用原口径：点名就算该回）
 */
function judgeMention(m) {
  const raw = clean(m && m.text);
  // 邮箱地址里的 @ 不是点名（a@example.com）
  const mentions = (raw.match(/(?<![A-Za-z0-9._-])@[^\s@，,：:]+/g) || []).length;
  const text = raw.replace(/(?<![A-Za-z0-9._-])@[^\s@，,：:]+[\s，,：:]*/g, ' ').trim();
  if (!text) return { level: 'strong', reason: 'mention' };
  // 点了名又带截止时间的布置（「周五前把材料提交」）：没有问号也算该回
  if (asksText(text) || DEADLINE_RE.test(text)) return { level: 'strong', reason: 'ask' };
  const kind = ackKind({ kind: 'text', text });
  if (kind) return kind === 'pure' ? { closed: 'ack' } : { closed: 'ack', unsure: true };
  if (mentions >= MANY_MENTIONS) return { level: 'weak', reason: 'mention-many' };
  return { level: 'strong', reason: 'mention' };
}

module.exports = { WEAK_EXPIRE_MS, judgeDirect, judgeMention, asks, isAck, ackLike, isNotice, bareText };
