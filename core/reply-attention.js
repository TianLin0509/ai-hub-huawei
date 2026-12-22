'use strict';
// 侧栏「待你看 / 新回复」按回复内容分三档（复用 core/answer-marker.js 的 📌 约定，对齐默认规则）：
//   decide   等你定：严格只认三类（无论该会话是否用过 📌，显式三类拍板均生效）——
//              ① 📌 首段或「待处理 / 待拍板 / 要你定」节里明确要用户选或批的；
//              ② 带 A/B/C 或编号选项让用户选的（至少 2 个选项 + 明确让用户选/回的提示）；
//              ③ 进展卡写了待定的（window.__progressBadgeFor / window.__decisionFor）。
//            公司模型常见的客套式收尾提问（「需要我继续吗？」「请确认是否需要调整」「如有问题请回复」等）归「有结论」，不判「等你定」。
//   result   有结论：开头有 📌 且无需拍板（或正文截断兜底）；
//   progress 过程中：开头不是 📌、只有 [[hub:no-update]] 这类暗号、或挂着后台等待——静音，不计入侧栏未处理数。
// 提醒出口约束：用户开了静音（notifyMode === 'off'）时一律静音，不因「等你定」破例（调用方必须按普通提醒级别走静音开关）。
// 防漏兜底：
//   - 会话从未出现过 📌：非「等你定」的普通回复（result/progress）返回 null 沿用原提醒口径，不把从未启用 📌 规则的普通用户回复压成静音；
//   - 拿不到完整正文（终端 Stop hook 截断到 1200 字）：至少按「有结论」，待完整正文到达后在同一未读回合内可升级补判；
//   - 未读期间档位只升不降：过程汇报或暗号回合不能冲掉还没看的「等你定 / 有结论」，看过或回复后清掉；
//   - 「过程中」停了 30 分钟以上且没有后台任务在跑：自动升成「有结论」。
const { hasPinnedLead } = require('./answer-marker');
const sessionActivity = require('./session-activity');

const CODEWORD_ONLY_RE = /^\s*(?:\[\[hub:[a-z0-9-]+\]\]\s*)+$/i;
const QUIET_UPGRADE_MS = 30 * 60_000;
const BACKGROUND_STALE_MS = sessionActivity.STALE_TASK_MS;
// 终端 Stop hook 的正文上限（core/hook-payload.js head(lastAssistantMessage, 1200)）。
const HOOK_TEXT_CAP = 1200;
const PIN_SCAN_LINES = 5;
const RANK = Object.freeze({ progress: 1, result: 2, decide: 3 });

// 客套式收尾提问：公司模型常在完成答复后附带一句礼貌询问，应归「有结论」而非「等你定」。
const POLITE_CLOSING_RE = /(?:需要我(?:继续|帮忙|再|进一步|做|调整|修改|补充|处理|解释|排查|展开|优化|核对)|要不要我(?:继续|帮你?|顺手|再|把)|是否需要(?:我|进一步)?(?:调整|修改|继续|补充|优化|处理|展开|说明|排查)|请确认(?:是否需要(?:调整|修改|继续|补充|优化)|有无遗漏|是否满意|以上内容|没问题|是否符合预期)|如有(?:需要|问题|其他|疑问|调整|修改)请|如需(?:进一步|调整|修改|补充|继续|优化)[^\n]{0,12}(?:请|随时|告诉我|告知)|随时告诉我|还有(?:其他|别的|什么)(?:需要|问题|要求)吗|还想看哪|如果(?:你|您)?(?:还)?需要.{0,12}(?:请|随时))/;
const HARD_DECISION_OVERRIDE_RE = /(?:拍板|定夺|审批|批准|二选一|三选一|选哪[个一套种]|方案\s*[A-D一二12]\s*还是|[A-D]\s*还是\s*[A-D]|回\s*[「"'`]?[A-D1-4]\s*(?:或|还是)|回编号)/;

const NEGATED_BEFORE_RE = /(?:没有|无需|不需要|不用|暂无|没|并非|不是)[^，。；\n]{0,10}$/;
// 已完成的过去态陈述（「已按你选的方案发布」「已验证是否启用缓存，不需要调整」）：绝不是让用户现在拍板。
const COMPLETED_STATEMENT_BEFORE_RE = /(?:已|已经|此前已|刚刚|完成)(?:按|根据|照|验证|确认|检查|核实|排查|测试|修改|调整|处理|完成|决定|确定)[^，。；？?\n]{0,12}$/;
const DECLARATIVE_DONE_LINE_RE = /(?:已验证|已确认|已检查|已核实|已完成|已处理)[^\n？?]{0,24}(?:不需要|无需|不用|无需再|已满足|已通过|没问题|无异常)/;
const EMPTY_AFTER_RE = /^[^\n]{0,10}?[：:]\s*(?:无|没有|暂无|不需要|无需|不涉及)(?:[。；，,.\s]|$)/;
const EMPTY_VAL_RE = /^\s*(?:无|没有|暂无|不需要|无需|不涉及|无待办|没有新的)(?:[。；，,.\s]|$)/;

// 类别 ①：📌 首段或「待处理 / 待拍板 / 要你定」节里明确要用户选或批的。
const PIN_LINE_RE = /^[\s#*_\-]*📌/u;
const HEADING_OR_STOP_RE = /^\s*(?:#{1,6}\s+|\*\*(?:白话解读|检查顺序|下一步|结论|改了什么|怎么验证|验证|限制与风险|限制|风险|产物路径|分支与完整提交号|分支与提交)[：:*\s]|\d+\.\s*(?:\*\*(?:结论|改了什么|怎么验证|限制(?:与风险)?|分支(?:与提交|与完整提交号)?|产物(?:路径)?)[：:]?\*\*(?:\s*[：:]|\s*$)|(?:结论|改了什么|怎么验证|限制(?:与风险)?|分支(?:与提交|与完整提交号)?|产物(?:路径)?)\s*[：:]))/;
// 兼容带 🔔 / ⚠️ / ❓ / 👉 图标前缀的标题（如 **🔔 待处理**）以及独立行「请拍板：…」「请决定：…」。
const SECTION_PREFIX_DECO = '(?:[🔔⚠️❓👉📌]\\s*)*';
const DECISION_SECTION_HEAD_RE = new RegExp(
  `^\\s*(?:#{1,6}\\s+|[-*•]\\s+|\\d+[.、．)]\\s+)?(?:\\*\\*)?${SECTION_PREFIX_DECO}(?:(?:待你|要你|请你|需要你|等你|要上级)(?:拍板|定夺|决定|定|确认|审批|选|处理)(?:的)?|请(?:你|您)?(?:拍板|定夺|决定)|待拍板|待定|待处理(?:事项|项)?|待确认(?:事项|项)?|待决策|拍板(?:项|事项|问题)|需(?:要)?(?:你|您|用户)(?:拍板|决定|审批|确认)(?:的)?(?:事项|项|问题)?)(?:\\*\\*)?\\s*(?:[：:](.*))?$`,
  'u',
);

const EXPLICIT_ASK_IN_SCOPE_RE = /(?:等你|要你|需要你|请你|只能你来?|由你来?|你来|请(?:您|用户))(?:拍板|定夺|决定|定(?![义位址期价额过着了的])|审批|批准|选|挑)|(?:请|需要)(?:你|您)?(?:审批|批准|拍板|定夺|决定|选择)|(?:选哪[个一套种]|挑哪[个一套种]|二选一|三选一|哪一套|哪一个|哪个方案|哪种方案|选一个|选其一|回一行|回一个字|回编号|各回一|你回\s*[「"'`]?[A-D1-4①②好是]|回\s*[「"'`]?[A-D1-4①②]\s*(?:或|还是)\s*[「"'`]?[A-D1-4①②]|方案\s*[A-D一二12]\s*还是\s*(?:方案\s*)?[A-D一二12]|[A-D]\s*还是\s*[A-D]|是否(?:合入|发布|发版|删除|覆盖|切换|启用|采用|保留|推送|外发|回退|取消|放大|继续执行|同意|通过|放行|改用|保留旧))/g;
const SECTION_ITEM_DECIDE_RE = /(?:[？?]|请(?:选择|选|定|拍板|确认|批准|审批)|是否(?:合入|发布|发版|删除|覆盖|切换|启用|采用|保留|推送|外发|回退|取消|放大|同意|通过|放行|改用|需要|保留)|批准|审批|拍板|定夺|选哪|选一个|方案|确认.{0,12}(?:方案|范围|发布|合并|覆盖|删除|切|开启|关闭|门限|交付|保留|改动|口径))/;
// 待处理/拍板节内放宽的两级字母选项（字母后只需空格，至少 A、B 两项；仅在待处理/拍板节内使用）。
const SECTION_OPTION_LETTER_RE = /^\s*[-*•]\s+(?:\*\*)?([A-D])(?:\*\*)?(?:\s+\S|[.、．:：)）]\s*\S)/;
// 显式「需要你定 / 请你定 / 你定（句末、逗号前或左括号前）」：排除「你定的 / 按你定 / 你定过 / 不需要你定 / 已由你定 / 你定义」、标签提及（「等你定」/**等你定**分档/顿号列举）与未来承诺。
const EXPLICIT_YOU_DECIDE_RE = /(?:(?:需要|需|请|烦请|麻烦|等|要|待|由|交由|留给|只能)(?:你|您)来?定|(?<![按随照依如由看跟听已刚曾帮替为找给和同向])(?:你|您)来?定)(?=$|[\s，,。！？!?；;：:（(）)」』*]|一下|夺)/g;
const YOU_DECIDE_EXCLUDE_BEFORE_RE = /(?:(?:不需要|无需|无须|不用|不必|没有|不再)(?:再|单独|专门)?|(?:没有|暂无|没|无)(?:什么|任何|新的|其他|别的|额外|待处理|待拍板|事项|问题|内容|条目|地方|项目|事情|事|的){1,4}|不|无|没|未|并非|不是|按|照|依|随|已|已经|此前已|刚刚|曾|已经由|已由)$/;
const YOU_DECIDE_FUTURE_BEFORE_RE = /(?:(?:我|我们|后面|后续|以后|明天|明早|明晚|届时|到时(?:候)?)再|再|(?:我|我们|后面|后续|以后|明天|明早|明晚|届时|到时(?:候)?|之后)会|会作为[^，。；\n]{0,8}|(?:后续|后面|以后|明天|明早|明晚|届时|到时(?:候)?|完后|出数后|跑完后|定稿后|汇总后)(?:(?:我|我们)[^，。；\n]{0,8}|(?:再|会)?))$/;
const YOU_DECIDE_EXCLUDE_AFTER_RE = /^(?:的|过|了|着|好|完|义|位|址|期|价|额|制|律|理|性|型|向|格|量|标)/;
const QUOTE_OPEN_TO_CLOSE = Object.freeze({ '「': '」', '『': '』', '"': '"', "'": "'", '`': '`', '《': '》', '【': '】' });
const FEATURE_LABEL_AFTER_RE = /^(?:\*\*)?\s*(?:分档|档位|档|标签|提醒|识别|状态|规则|判定|逻辑|功能|卡片|口径|计数|橙字|红点|字样|文案|分类|类别|级别|提示)/;

// 类别 ②：带 A/B/C 或编号选项让用户选的（严格排除「请回复」「看你」「按你选的」「按你定义的」等非选型表述）。
const CHOICE_CUE_RE = /(?:请(?:你|您)?(?:选择?|拍板|定夺|决定|挑|确认选|在.{0,16}(?:里|中)?选)|(?:由你|由您|请你|请您|你来|您来|等你|要你)(?:选|定夺|拍板|决定|定(?![义位址期价额])|挑|回\s*[「"'`]?[A-D1-4①②])|等你一句话|选哪[个一套种]|挑哪[个一套种]|二选一|三选一|选一个|选其一|回\s*[「"'`]?[A-D1-4①②③④](?:[」"'`]|\s*(?:或|还是|即可))|回一行|回一个字|回编号|各回一|哪个方案|哪一套|哪一个|哪种方案|倾向哪[个一种]|方案\s*[A-D一二12]\s*还是|选\s*[A-D1-4]\s*(?:还是|或)|[A-D]\s*还是\s*[A-D]|请回答|建议选\s*[「"'`]?[A-D1-4①②]|推荐\s*(?:(?:方案|选项|方式|做法|路径)\s*)?[「"'`]?[①②③④]|推荐\s*(?:方案|选项|方式|做法|路径)\s*[A-D一二三四1-4]|按推荐.{0,8}回|选方案)/;
const INLINE_AB_CHOICE_RE = /(?:(?:方案|选项)\s*[A一1]\s*[^。\n]{0,36}(?:还是|或|\/|／)\s*(?:(?:方案|选项)\s*)?[B二2]|(?:选|用|按|走|回)\s*[「"'`]?A[」"'`]?\s*(?:还是|或|\/|／)\s*[「"'`]?B[」"'`]?|(?:方案\s*)?A\s*还是\s*(?:方案\s*)?B)/;
const PASSIVE_LIST_HEAD_RE = /^\s*(?:#{1,6}\s+|\d+[.、．)]\s+)?(?:\*\*)?(?:下一步(?:建议|计划|安排)?|建议步骤|建议顺序|后续(?:步骤|建议|改进|优化)|可以做的(?:改进|优化)|(?:改进|优化)(?:建议|项|点|方向)|排查步骤|操作步骤|检查顺序|改了什么|改了\s*\d+|改动文件|验证|怎么验证|交付物|产物路径|分支与完整提交号|分支与提交|分支(?=(?:\*\*)?\s*(?:[：:]|$))|理由|要点|总结|说明|步骤)[：:*\s（(]*/;
// F2-a：编号追问的前置提示与后置动作提示拆分（后置不认裸「问题/决定/提供」，且排除「均已/都已」已关闭陈述）。
const BEFORE_QUESTION_CUE_RE = /(?:拍板|要你|请你|请您|需要你|需要您|回答|回复(?:我|一下)?|告诉我|告知我?|发我|发给我|说一下|补充一下|回一下|回我|选哪|由你定|决定|待确认|待处理|问题|先确认|确认一下|核对以下|确认以下)/;
const AFTER_QUESTION_CUE_RE = /(?:拍板|要你|请你|请您|需要你|需要您|回复(?:我|一下|上面|以上)?|告诉我|告知我?|选哪|由你定|定一下|先确认|确认一下|确认上面|确认以上|说一下|发我|发给我|补充一下|回一下|回我)/;
const CLOSED_ALL_RE = /(?:均已|都已|全部已|已全部)/;
// F2-b：非被动清单的多选备选方案标「推荐」（排除顺序步骤、已拍板陈述及「启动/安装/使用方式」类说明清单；标题/选项须真含备选语义，不把单条「**推荐**：下一版加上…」误当多选）。
const ALTERNATIVE_HEAD_CUE_RE = /(?:方案|选项|方式|路径|做法|策略|路线|取舍|对比|可选|备选|二选一|三选一|两条|两种|两个|三种|几种)/;
const ALTERNATIVE_ITEM_CUE_RE = /(?:方案|选项|备选|可选|或者|或由|还是|二选一|三选一)/;
const OPTION_RECOMMEND_TAG_RE = /(?:[（(]\s*推荐(?:[）)，,、]|$)|(?:^|[\s\-*•①②③④1-4A-D.、．)）])(?:\*\*)?推荐(?:\*\*)?\s*[：:])/;
const SEQUENTIAL_STEP_LINE_RE = /^\s*(?:[-*•]\s+)?(?:\*\*)?(?:[2-9][.、．)）]|[②③④])\s*(?:\*\*)?(?:再|然后|接着|随后|最后|之后|其次)/;
const ALREADY_DECIDED_HEAD_RE = /(?:已采用|已选定|已决定|已按推荐|已选择|已敲定|最终采用|最终选定|本次采用|采用了|选用了|选择了|使用了|定了第|决定用|最终选|目前采用|当前采用)/;
const INFO_HOWTO_HEAD_RE = /(?:启动|安装|使用|调用|登录|打开|配置|部署|接入|查看|运行|连接|访问|导入|导出|常用|常见)(?:方式|方法|途径|路径|入口|模式)/;
// F2-c：正文明确卡住等待用户提供缺失信息/授权才能继续（双信号须在原文本同段相邻行，且按句过滤「如果之后仍出现…」类条件客套）。
const BLOCKING_INPUT_ASK_RE = /(?:(?<![不无未没])(?:(?:请|烦请|麻烦)(?:你|您)?|(?:需要|需)(?:你|您))(?:先)?(?:提供|补充|上传|告知|告诉我|发我|发给我|发过来|授权|批准|审批|放行)|(?:把|将)[^，。；\n]{1,18}(?:告诉我|发我|发给我|发过来|告知我))/g;
const BLOCKING_WAIT_STATE_RE = /(?:(?:现在|目前|当前|暂时|眼下)[^，。；\n]{0,8}(?:做不了|无法|还不能|没法|缺|缺少|卡在|用不了|执行不了)|(?:无法|没法|不能)(?:继续|执行|推进|判断|完成)|先卡在|等(?:你|您)(?:提供|告知|授权|确认|回复|发我|给)|(?:提供|补充|上传|告知|授权|批准|审批|放行|确认|发我|发过来|告诉我|配好|补齐)(?:后|之后|完后|完|了)?[，,\s]{0,3}我(?:再|才能|就能|就可以|来|接着|继续|马上|才))/;
const CONDITIONAL_FALLBACK_OFFER_RE = /(?:如果|若|倘若|万一|一旦)(?:之后|后续|后面|以后)?(?:仍然|仍旧|依然|依旧|还是|仍|还|再|再次|又)?(?:出现|复现|遇到|发生|报错|失败|异常|超时|不行|不通|无效|没好|未恢复|有(?:异常|报错|问题|需要))/;

// F3：识别未加围栏的 JSON / 日志键值 / 表格行，避免被同行多选项规则误匹配（保留「[待定] A: …」这类中文标签前缀行）。
function isStructuredDataLine(line) {
  const s = String(line || '').trim();
  if (!s) return true;
  if (/^(?:\{|\[(?=["'{\[\d\s-])|\|)/.test(s)) return true;
  if ((s.match(/"[^"\n]{1,40}"\s*:/g) || []).length >= 2) return true;
  const kvPairs = s.match(/(?:^|[,;\s])[A-Za-z0-9_.-]{1,24}\s*[=:]\s*[^,;\s]+/g);
  if (kvPairs && kvPairs.length >= 4) return true;
  return false;
}

function featureOn() {
  try { return require('./distribution').featureEnabled('replyTiers'); } catch { return true; }
}

// 去除代码块与 Markdown 引用行（`> 原问题：选 A 还是 B？`、`> 工具 · …`），避免引文触发拍板误报。
function stripNoise(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/```[\s\S]*?```/g, '')
    .split('\n')
    .filter(line => !/^\s*>/.test(line))
    .join('\n');
}

// 复用 core/answer-marker.js 的 📌 判定（前 5 个非空行，容忍引用、标题、加粗、列表前缀）。
function hasPin(text) {
  return hasPinnedLead(text, { scanLines: PIN_SCAN_LINES });
}

function isPoliteOnlyLine(line) {
  const s = String(line || '');
  return POLITE_CLOSING_RE.test(s) && !HARD_DECISION_OVERRIDE_RE.test(s);
}

function isFeatureLabelMention(line, start, len) {
  if (start > 0) {
    const open = line[start - 1];
    const close = QUOTE_OPEN_TO_CLOSE[open];
    if (close && line[start + len] === close) return true;
  }
  const beforeStr = line.slice(0, start);
  const afterStr = line.slice(start + len);
  if (/、\s*(?:\*\*)?$/.test(beforeStr) || /^(?:\*\*)?\s*、/.test(afterStr)) return true;
  if (FEATURE_LABEL_AFTER_RE.test(afterStr)) return true;
  return false;
}

function hasExplicitAsk(segment) {
  const s = String(segment || '');
  EXPLICIT_ASK_IN_SCOPE_RE.lastIndex = 0;
  let m;
  while ((m = EXPLICIT_ASK_IN_SCOPE_RE.exec(s))) {
    const lineStart = s.lastIndexOf('\n', m.index) + 1;
    const lineEnd = s.indexOf('\n', m.index + m[0].length);
    const line = s.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
    if (isPoliteOnlyLine(line)) continue;
    if (isFeatureLabelMention(line, m.index - lineStart, m[0].length)) continue;
    const before = s.slice(Math.max(lineStart, m.index - 14), m.index);
    const after = s.slice(m.index + m[0].length, m.index + m[0].length + 24);
    if (NEGATED_BEFORE_RE.test(before)) continue;
    if (COMPLETED_STATEMENT_BEFORE_RE.test(before)) continue;
    if (EMPTY_AFTER_RE.test(after)) continue;
    if (m[0].startsWith('是否')) {
      // 「已验证是否启用缓存，不需要调整」属于已完成陈述，不判拍板。
      if (DECLARATIVE_DONE_LINE_RE.test(line)) continue;
      if (!/[？?]/.test(line) && !/(?:请|需要|确认|审批|批准|拍板|决定|定夺|告诉|回复)/.test(before + line.slice(0, m.index - lineStart))) {
        continue;
      }
    }
    return true;
  }
  return false;
}

// 提取 📌 首段（前 5 个非空行内的 📌 行起，至空行或下一标题，最多 6 行）。
function extractPinLead(lines) {
  let seenNonEmpty = 0;
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    seenNonEmpty += 1;
    if (PIN_LINE_RE.test(lines[i])) { start = i; break; }
    if (seenNonEmpty >= PIN_SCAN_LINES) break;
  }
  if (start < 0) return '';
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length && out.length < 6; i += 1) {
    const line = lines[i];
    if (!line.trim() || HEADING_OR_STOP_RE.test(line)) break;
    out.push(line);
  }
  return out.join('\n');
}

// 提取「待处理 / 待拍板 / 要你定」小节正文列表（含独立「请拍板：…」「**🔔 待处理**」）。
function extractDecisionSections(lines) {
  const sections = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = DECISION_SECTION_HEAD_RE.exec(lines[i]);
    if (!m) continue;
    const inline = String(m[1] || '').trim();
    if (inline && EMPTY_VAL_RE.test(inline)) continue;
    const bodyLines = inline ? [inline] : [];
    for (let j = i + 1; j < lines.length && bodyLines.length < 16; j += 1) {
      const next = lines[j];
      if (!next.trim()) {
        if (bodyLines.length) break;
        continue;
      }
      if (HEADING_OR_STOP_RE.test(next) || DECISION_SECTION_HEAD_RE.test(next)) break;
      bodyLines.push(next);
    }
    if (!bodyLines.length) continue;
    if (bodyLines.length === 1 && EMPTY_VAL_RE.test(bodyLines[0])) continue;
    sections.push(bodyLines.join('\n'));
  }
  return sections;
}

// 类别 ② 检测：文本是否带 A/B/C 或编号选项让用户选。
function hasOptionChoice(lines) {
  // 2a. 行内 A/B 或方案一/方案二二选一 + 明确让用户选或问号
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!INLINE_AB_CHOICE_RE.test(line) || isPoliteOnlyLine(line)) continue;
    const ctxLines = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 3)).filter(l => !isPoliteOnlyLine(l));
    const ctx = ctxLines.join('\n');
    if ((CHOICE_CUE_RE.test(ctx) || /[？?]/.test(line)) && !NEGATED_BEFORE_RE.test(line)) return true;
  }

  // 2b. 同行或跨行列出 ≥2 个字母/编号/圆圈/方案选项
  const optKinds = [
    // A. / B. / 方案 A： / 选项 B) / 列表形式 - A 保留旧版 /   - B 切换新版
    { kind: 'alpha', lineRe: /^\s*(?:(?:[-*•]\s+(?:\*\*)?(?:(?:方案|选项)\s*)?([A-D])(?:\*\*)?(?:[.、．:：)）]|\s+)\S)|(?:(?:\*\*)?(?:(?:方案|选项)\s*)?([A-D])(?:\*\*)?\s*[.、．:：)）]))/ },
    // 方案一 / 方案二 / 方案 1 / 方案 2
    { kind: 'plan', lineRe: /^\s*(?:[-*•]\s+)?(?:\*\*)?(?:方案|选项)\s*([一二三四1-4])(?:\*\*)?\s*[.、．:：)）\s]/ },
    // ① / ② / ③
    { kind: 'circle', lineRe: /^\s*(?:[-*•]\s+)?([①②③④])\s*/ },
    // 1. / 2. / 1) / 2、
    { kind: 'num', lineRe: /^\s*(?:\*\*)?([1-9])[.、．)）]\s+\S/ },
  ];

  // 同行斜杠/分号分隔的多选项（例如「1. 继续原方案（推荐）／2. 暂停观察／你回 1 或 2 即可」「建议路径（推荐①）：① …；② …」）
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (isPoliteOnlyLine(line) || isStructuredDataLine(line)) continue;
    const inlineMatches = [...line.matchAll(/(?:^|[／/;；\s：:])(?:\*\*)?(?:([1-4])(?:[.、．](?!\d)|[)）])|([A-D])(?:[.、．)）]|[:：](?=\s|[^\s:;,]{0,8}[\u4e00-\u9fff]))|([①②③④]))\s*[^／/;；\n]{2,}/g)];
    const inlineLabels = new Set(inlineMatches.map(m => m[1] || m[2] || m[3]).filter(Boolean));
    if (inlineLabels.size >= 2) {
      const ctxLines = lines
        .slice(Math.max(0, i - 2), Math.min(lines.length, i + 3))
        .filter(l => !isPoliteOnlyLine(l) && !isStructuredDataLine(l));
      const ctx = ctxLines.join('\n');
      const passiveInline = PASSIVE_LIST_HEAD_RE.test(line) || ctxLines.slice(0, 2).some(l => PASSIVE_LIST_HEAD_RE.test(l));
      if (CHOICE_CUE_RE.test(ctx) && !NEGATED_BEFORE_RE.test(line)) {
        if (!passiveInline || /(?:选哪|选一个|你回|回\s*[「"'`]?[A-D1-4①②]|回一行|回编号|拍板|由你定|方案\s*[A-D一二12]\s*还是|[A-D]\s*还是\s*[A-D])/.test(ctx)) {
          return true;
        }
      }
    }
  }

  for (const spec of optKinds) {
    let runStart = -1;
    let runEnd = -1;
    let labels = new Set();
    let questionCount = 0;
    const flush = () => {
      if (labels.size < 2 || runStart < 0) return false;
      const beforeLines = lines.slice(Math.max(0, runStart - 3), runStart).filter(l => !isPoliteOnlyLine(l));
      const blockLines = lines.slice(runStart, runEnd + 1);
      const afterLines = lines.slice(runEnd + 1, Math.min(lines.length, runEnd + 4)).filter(l => !isPoliteOnlyLine(l));
      const cleanBlock = blockLines.filter(l => !isPoliteOnlyLine(l));
      if (cleanBlock.length < 2) return false;
      const context = [...beforeLines, ...cleanBlock, ...afterLines].join('\n');
      // 排除「下一步 / 检查顺序 / 改了 3 个文件」等被动清单，除非明确有让用户选/回的提示。
      const passiveHead = beforeLines.some(l => PASSIVE_LIST_HEAD_RE.test(l));
      const explicitChoice = CHOICE_CUE_RE.test(context);
      if (explicitChoice) {
        if (passiveHead && !/(?:选哪|选一个|你回|回\s*[「"'`]?[A-D1-4①②]|回一行|回编号|拍板|由你定|方案\s*[A-D一二12]\s*还是|[A-D]\s*还是\s*[A-D])/.test(context)) {
          return false;
        }
        return true;
      }
      // F2-b：非被动清单、非说明类用法、非顺序步骤、非已拍板陈述的备选多选项里明确标了「推荐」
      if (!passiveHead
          && !beforeLines.some(l => ALREADY_DECIDED_HEAD_RE.test(l) || INFO_HOWTO_HEAD_RE.test(l))
          && cleanBlock.some(l => OPTION_RECOMMEND_TAG_RE.test(l))
          && !cleanBlock.some(l => SEQUENTIAL_STEP_LINE_RE.test(l))
          && (beforeLines.some(l => ALTERNATIVE_HEAD_CUE_RE.test(l)) || cleanBlock.some(l => ALTERNATIVE_ITEM_CUE_RE.test(l)))) {
        return true;
      }
      // F2-a：编号提问（至少 2 条非客套问句，且列表前 3 行有提问/确认引导，或后 3 行有明确回复动作提示；排除已关闭核对）
      const isOpenLine = l => !NEGATED_BEFORE_RE.test(l) && !COMPLETED_STATEMENT_BEFORE_RE.test(l) && !DECLARATIVE_DONE_LINE_RE.test(l) && !CLOSED_ALL_RE.test(l);
      if (questionCount >= 2 && (
        beforeLines.some(l => BEFORE_QUESTION_CUE_RE.test(l) && isOpenLine(l))
        || afterLines.some(l => AFTER_QUESTION_CUE_RE.test(l) && isOpenLine(l))
      )) {
        return true;
      }
      return false;
    };

    for (let i = 0; i < lines.length; i += 1) {
      const m = spec.lineRe.exec(lines[i]);
      if (m) {
        const label = m[1] || m[2];
        if (runStart < 0) runStart = i;
        runEnd = i;
        labels.add(label);
        const trimmedLine = lines[i].trimEnd();
        if (/[？?](?:\*\*)?(?:[ \t]{0,4}[（(【[]?(?:推荐[^\n]{0,12}|[^）)\]\n]{1,32}[）)\]]))?$/.test(trimmedLine) && !isPoliteOnlyLine(lines[i])) {
          questionCount += 1;
        }
      } else if (runStart >= 0 && (!lines[i].trim() || i - runEnd > 2)) {
        if (flush()) return true;
        runStart = -1;
        runEnd = -1;
        labels = new Set();
        questionCount = 0;
      }
    }
    if (flush()) return true;
  }
  return false;
}

// F2-c：正文明确卡住等待用户提供缺失信息/授权后才能继续（按原行号保留空行隔段，按句号/分号只丢弃客套句）。
function cleanBlockingLine(line) {
  if (!line || !line.trim() || isStructuredDataLine(line)) return '';
  const sentences = line.split(/(?<=[。；;!！])/);
  const kept = sentences.filter(s => s.trim() && !isPoliteOnlyLine(s) && !CONDITIONAL_FALLBACK_OFFER_RE.test(s));
  return kept.join('');
}

function hasBlockingUserInputRequest(lines) {
  const cleaned = lines.map(cleanBlockingLine);
  for (let i = 0; i < cleaned.length; i += 1) {
    const line = cleaned[i];
    if (!line) continue;
    BLOCKING_INPUT_ASK_RE.lastIndex = 0;
    let m;
    let hasAskOnLine = false;
    while ((m = BLOCKING_INPUT_ASK_RE.exec(line))) {
      const before = line.slice(Math.max(0, m.index - 14), m.index);
      if (NEGATED_BEFORE_RE.test(before) || /(?:不|无|未|没)$/.test(before) || COMPLETED_STATEMENT_BEFORE_RE.test(before) || DECLARATIVE_DONE_LINE_RE.test(line)) continue;
      hasAskOnLine = true;
      break;
    }
    if (!hasAskOnLine) continue;
    // 严格按原行号取前一行/本行/后一行：中间隔着空行（cleaned[i±1] === ''）则视为不同段落，不跨段拼接。
    const neighbor = [cleaned[i - 1] || '', line, cleaned[i + 1] || ''].filter(Boolean).join('\n');
    if (BLOCKING_WAIT_STATE_RE.test(neighbor)) return true;
  }
  return false;
}

// 显式「需要你定 / 请你定 / 你定（句末或逗号前）」：覆盖正文与白话解读，排除「你定的 / 按你定 / 你定过 / 不需要你定 / 已由你定 / 你定义」、引号标签与未来承诺。
function hasExplicitYouDecide(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    if (!rawLine || !rawLine.trim() || isPoliteOnlyLine(rawLine) || isStructuredDataLine(rawLine)) continue;
    EXPLICIT_YOU_DECIDE_RE.lastIndex = 0;
    let m;
    while ((m = EXPLICIT_YOU_DECIDE_RE.exec(rawLine))) {
      if (isFeatureLabelMention(rawLine, m.index, m[0].length)) continue;
      const before = rawLine.slice(Math.max(0, m.index - 14), m.index);
      const after = rawLine.slice(m.index + m[0].length, m.index + m[0].length + 18);
      if (YOU_DECIDE_EXCLUDE_BEFORE_RE.test(before)) continue;
      if (YOU_DECIDE_FUTURE_BEFORE_RE.test(before)) continue;
      if (YOU_DECIDE_EXCLUDE_AFTER_RE.test(after)) continue;
      if (EMPTY_AFTER_RE.test(after)) continue;
      if (COMPLETED_STATEMENT_BEFORE_RE.test(before) || DECLARATIVE_DONE_LINE_RE.test(rawLine)) continue;
      // 独立小节头「5. **请你定**：」后面若空或下一非空行写「无/没有」，不算待拍板。
      if (/^(?:\*\*)?\s*(?:（[^）\n]{1,20}）|\([^)\n]{1,20}\))?\s*[：:]\s*(?:\*\*)?\s*$/.test(rawLine.slice(m.index + m[0].length))) {
        let nextNonEmpty = '';
        for (let j = i + 1; j < lines.length; j += 1) {
          if (lines[j].trim()) { nextNonEmpty = lines[j]; break; }
        }
        if (!nextNonEmpty || EMPTY_VAL_RE.test(nextNonEmpty)) continue;
      }
      return true;
    }
  }
  return false;
}

// 严格只认正文内的两类（第三类「进展卡写了待定」由 replyAttention 结合 externalDecision 判定）：
//   ① 📌 首段或待处理/拍板节里明确要用户选或批的（含待处理/拍板节内两级 A/B 字母加空格选项）；
//   ② 带 A/B/C 或编号选项让用户选的（含编号多问句后置回复提示、带推荐标记的备选方案），显式「需要你定 / 请你定 / 你定」，或正文明确卡在等用户提供信息/授权后才能继续。
// 客套式收尾提问（「需要我继续吗？」「请确认是否需要调整」「如有问题请回复」等）与普通引用行不判「等你定」。
function needsDecision(text) {
  const body = stripNoise(text);
  if (!body.trim()) return false;
  const lines = body.split('\n');

  // ①a 📌 首段明确要用户选或批
  const pinLead = extractPinLead(lines);
  if (pinLead && hasExplicitAsk(pinLead)) return true;

  // ①b 待处理 / 待拍板 / 要你定节里明确要用户选或批，或含至少 A、B 两项两级字母选项
  for (const sec of extractDecisionSections(lines)) {
    const activeLines = sec.split('\n').filter(line => line.trim() && !EMPTY_VAL_RE.test(line) && !isPoliteOnlyLine(line));
    if (!activeLines.length) continue;
    const joined = activeLines.join('\n');
    if (hasExplicitAsk(joined)) return true;
    const secLetters = new Set();
    for (const line of activeLines) {
      const lm = SECTION_OPTION_LETTER_RE.exec(line);
      if (lm) secLetters.add(lm[1]);
      if (NEGATED_BEFORE_RE.test(line) || DECLARATIVE_DONE_LINE_RE.test(line)) continue;
      if (SECTION_ITEM_DECIDE_RE.test(line)) return true;
    }
    if (secLetters.has('A') && secLetters.has('B')) return true;
  }

  // ①c 正文或白话解读里明确写出「需要你定 / 请你定 / 你定（句末或逗号前）」
  if (hasExplicitYouDecide(lines)) return true;

  // ② 带 A/B/C 或编号选项让用户选的
  if (hasOptionChoice(lines)) return true;

  // ②+ 正文明确卡在等用户提供信息/授权才能继续
  if (hasBlockingUserInputRequest(lines)) return true;

  return false;
}

// 一条回复（整段正文）分档：{ tier: 'decide' | 'result' | 'progress', pinned }
// truncated：正文不全（只拿到前 1200 字或拿不到）→ 至少「有结论」。
function replyTier(text, { truncated = false } = {}) {
  const raw = String(text || '');
  if (!truncated && (!raw.trim() || CODEWORD_ONLY_RE.test(raw))) return { tier: 'progress', pinned: false };
  const pinned = hasPin(raw);
  if (needsDecision(raw)) return { tier: 'decide', pinned };
  if (pinned || truncated) return { tier: 'result', pinned };
  return { tier: 'progress', pinned: false };
}

// Stop hook 带来的正文是不是被截断了（或干脆没有）。
function hookTextTruncated(text) {
  const raw = String(text || '');
  return !raw.trim() || Array.from(raw).length >= HOOK_TEXT_CAP - 1;
}

// 记到会话上（回复完成时调用）：本轮档位、时间，以及「这个会话出现过 📌」。
// opts.silent：[[hub:no-update]] 这类不算新回复的回合，不动未读档位。
// opts.seen：用户正看着这个会话（回复当场已读）：只记「出现过 📌」，档位清空。
// 其余情况未读期间只升不降：看过或回过话后由 clearReplyTier 清掉，留着的档位都是还没处理的。
function noteReplyTier(session, text, at = Date.now(), { silent = false, seen = false, truncated = false } = {}) {
  if (!session || typeof session !== 'object') return null;
  if (silent) return null;
  const r = replyTier(text, { truncated });
  if (r.pinned) session.replyEverPinned = true;
  if (seen) { clearReplyTier(session); return r; }
  const when = Number(at) || Date.now();
  const prev = session.replyTier;
  if (RANK[prev] && RANK[prev] >= RANK[r.tier]) {
    if (!(Number(session.replyTierAt) > 0)) session.replyTierAt = when;
    return { ...r, tier: prev, kept: true };
  }
  session.replyTier = r.tier;
  session.replyTierAt = when;
  return r;
}

// 已读或已处理：清掉本轮档位（保留「这个会话出现过 📌」）。
function clearReplyTier(session) {
  if (!session || typeof session !== 'object') return false;
  const had = session.replyTier != null || session.replyTierAt != null;
  session.replyTier = null;
  session.replyTierAt = null;
  return had;
}

// 类别 ③：进展卡写了待定（兼容 HUB-H 的 window.__progressBadgeFor 与 window.__decisionFor）。
function externalDecision(session) {
  try {
    const w = typeof window !== 'undefined' ? window : null;
    if (!w || !session || !session.id) return false;
    if (typeof w.__decisionFor === 'function' && w.__decisionFor(session.id)) return true;
    if (typeof w.__progressBadgeFor === 'function' && w.__progressBadgeFor(session.id)?.cls === 'decide') return true;
    return false;
  } catch { return false; }
}

// 后台任务还在跑（6 小时上限，与 core/session-activity.js 一致）：挂着后台的过程汇报维持静音。
function backgroundHolds(session, truth, now) {
  let bg = null;
  try { bg = sessionActivity.backgroundOf(session, truth, now); } catch { return false; }
  if (!bg) return false;
  const since = Number(bg.since) || 0;
  if (since > 0 && now - since >= BACKGROUND_STALE_MS) return false;
  if (Array.isArray(bg.tasks) && bg.tasks.length) return true;
  return since > 0 && now - since < BACKGROUND_STALE_MS;
}

function truthOf(session, now) {
  try { return require('./session-runtime-truth').getSessionRuntimeTruth(session, { now }); } catch { return null; }
}

// 侧栏与通知用：这个会话的未读回复该怎么提醒。
//   'decide' 醒目（等你定，三类严格判定不受 replyEverPinned 限制；出口仍严格遵守用户静音设置，不破例）；
//   'result' 普通新回复（有结论）；
//   'quiet' 静音（过程中，仅对用过 📌 的会话生效，避免静默未用 📌 的普通会话）；
//   null 不套三档（沿用原口径，保护从未用过 📌 的普通会话）。
function replyAttention(session, { now = Date.now(), decision, truth } = {}) {
  if (!session || !featureOn()) return null;
  const known = decision !== undefined ? !!decision : externalDecision(session);
  if (known) return 'decide';
  const tier = session.replyTier;
  if (tier === 'decide') return 'decide';
  if (!session.replyEverPinned) return null;
  if (tier !== 'result' && tier !== 'progress') return null;
  if (tier === 'result') return 'result';
  if (backgroundHolds(session, truth !== undefined && truth !== null ? truth : truthOf(session, now), now)) return 'quiet';
  const at = Number(session.replyTierAt) || 0;
  return at > 0 && now - at >= QUIET_UPGRADE_MS ? 'result' : 'quiet';
}

// 「过程中」还要再等多久升档（给分类缓存当时间键用）；不是过程中返回 0。
function quietUntil(session) {
  if (!session || !session.replyEverPinned || session.replyTier !== 'progress') return 0;
  return (Number(session.replyTierAt) || 0) + QUIET_UPGRADE_MS;
}

module.exports = {
  replyTier,
  needsDecision,
  hasPin,
  noteReplyTier,
  clearReplyTier,
  replyAttention,
  quietUntil,
  hookTextTruncated,
  externalDecision,
  POLITE_CLOSING_RE,
  QUIET_UPGRADE_MS,
  HOOK_TEXT_CAP,
  BACKGROUND_STALE_MS,
};
