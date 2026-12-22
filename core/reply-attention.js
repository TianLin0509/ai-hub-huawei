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
const POLITE_CLOSING_RE = /(?:需要我(?:继续|帮忙|再|进一步|做|调整|修改|补充|处理|解释|排查|展开|优化|核对)|要不要我(?:继续|帮你?|顺手|再|把)|是否需要(?:我|进一步)?(?:调整|修改|继续|补充|优化|处理|展开|说明|排查)|请确认(?:是否需要(?:调整|修改|继续|补充|优化)|有无遗漏|是否满意|以上内容|没问题|是否符合预期)|如有(?:需要|问题|其他|疑问|调整|修改)请|随时告诉我|还有(?:其他|别的|什么)(?:需要|问题|要求)吗|还想看哪|如果(?:还)?需要.{0,12}(?:请|随时))/;
const HARD_DECISION_OVERRIDE_RE = /(?:拍板|定夺|审批|批准|二选一|三选一|选哪[个一套种]|方案\s*[A-D一二12]\s*还是|[A-D]\s*还是\s*[A-D]|回\s*[「"'`]?[A-D1-4]\s*(?:或|还是)|回编号)/;

const NEGATED_BEFORE_RE = /(?:没有|无需|不需要|不用|暂无|没|并非|不是)[^，。；\n]{0,10}$/;
// 已完成的过去态陈述（「已按你选的方案发布」「已验证是否启用缓存，不需要调整」）：绝不是让用户现在拍板。
const COMPLETED_STATEMENT_BEFORE_RE = /(?:已|已经|此前已|刚刚|完成)(?:按|根据|照|验证|确认|检查|核实|排查|测试|修改|调整|处理|完成|决定|确定)[^，。；？?\n]{0,12}$/;
const DECLARATIVE_DONE_LINE_RE = /(?:已验证|已确认|已检查|已核实|已完成|已处理)[^\n？?]{0,24}(?:不需要|无需|不用|无需再|已满足|已通过|没问题|无异常)/;
const EMPTY_AFTER_RE = /^[^\n]{0,10}?[：:]\s*(?:无|没有|暂无|不需要|无需|不涉及)(?:[。；，,.\s]|$)/;
const EMPTY_VAL_RE = /^\s*(?:无|没有|暂无|不需要|无需|不涉及|无待办|没有新的)(?:[。；，,.\s]|$)/;

// 类别 ①：📌 首段或「待处理 / 待拍板 / 要你定」节里明确要用户选或批的。
const PIN_LINE_RE = /^[\s#*_\-]*📌/u;
const HEADING_OR_STOP_RE = /^\s*(?:#{1,6}\s+|\*\*(?:白话解读|检查顺序|下一步|结论|改了什么|怎么验证|验证|限制与风险|限制|风险|产物路径|分支与完整提交号)[：:*\s]|\d+\.\s*(?:结论|改了什么|怎么验证|限制|分支|产物)[：:])/;
// 兼容带 🔔 / ⚠️ / ❓ / 👉 图标前缀的标题（如 **🔔 待处理**）以及独立行「请拍板：…」「请决定：…」。
const SECTION_PREFIX_DECO = '(?:[🔔⚠️❓👉📌]\\s*)*';
const DECISION_SECTION_HEAD_RE = new RegExp(
  `^\\s*(?:#{1,6}\\s+|[-*•]\\s+|\\d+[.、．)]\\s+)?(?:\\*\\*)?${SECTION_PREFIX_DECO}(?:(?:待你|要你|请你|需要你|等你|要上级)(?:拍板|定夺|决定|定|确认|审批|选|处理)(?:的)?|请(?:你|您)?(?:拍板|定夺|决定)|待拍板|待定|待处理(?:事项|项)?|待确认(?:事项|项)?|待决策|拍板(?:项|事项|问题)|需(?:要)?(?:你|您|用户)(?:拍板|决定|审批|确认)(?:的)?(?:事项|项|问题)?)(?:\\*\\*)?\\s*(?:[：:](.*))?$`,
  'u',
);

const EXPLICIT_ASK_IN_SCOPE_RE = /(?:等你|要你|需要你|请你|只能你来?|由你来?|你来|请(?:您|用户))(?:拍板|定夺|决定|定夺|审批|批准|选|挑)|(?:请|需要)(?:你|您)?(?:审批|批准|拍板|定夺|决定|选择)|(?:选哪[个一套种]|挑哪[个一套种]|二选一|三选一|哪一套|哪一个|哪个方案|哪种方案|选一个|选其一|回一行|回一个字|回编号|各回一|你回\s*[「"'`]?[A-D1-4①②好是]|回\s*[「"'`]?[A-D1-4①②]\s*(?:或|还是)\s*[「"'`]?[A-D1-4①②]|方案\s*[A-D一二12]\s*还是\s*(?:方案\s*)?[A-D一二12]|[A-D]\s*还是\s*[A-D]|是否(?:合入|发布|发版|删除|覆盖|切换|启用|采用|保留|推送|外发|回退|取消|放大|继续执行|同意|通过|放行|改用|保留旧))/g;
const SECTION_ITEM_DECIDE_RE = /(?:[？?]|请(?:选择|选|定|拍板|确认|批准|审批)|是否(?:合入|发布|发版|删除|覆盖|切换|启用|采用|保留|推送|外发|回退|取消|放大|同意|通过|放行|改用|需要|保留)|批准|审批|拍板|定夺|选哪|选一个|方案|确认.{0,12}(?:方案|范围|发布|合并|覆盖|删除|切|开启|关闭|门限|交付|保留|改动|口径))/;

// 类别 ②：带 A/B/C 或编号选项让用户选的（严格排除「请回复」「看你」「按你选的」「按你定义的」等非选型表述）。
const CHOICE_CUE_RE = /(?:请(?:你|您)?(?:选择?|拍板|定夺|决定|挑|确认选|在.{0,16}(?:里|中)?选)|(?:由你|由您|请你|请您|你来|您来|等你|要你)(?:选|定夺|拍板|决定|定(?![义位址期价额])|挑|回\s*[「"'`]?[A-D1-4①②])|等你一句话|选哪[个一套种]|挑哪[个一套种]|二选一|三选一|选一个|选其一|回\s*[「"'`]?[A-D1-4①②③④](?:[」"'`]|\s*(?:或|还是|即可))|回一行|回一个字|回编号|各回一|哪个方案|哪一套|哪一个|哪种方案|倾向哪[个一种]|方案\s*[A-D一二12]\s*还是|选\s*[A-D1-4]\s*(?:还是|或)|[A-D]\s*还是\s*[A-D]|请回答|建议选\s*[「"'`]?[A-D1-4①②]|推荐\s*方案\s*[A-D一二12]|按推荐.{0,8}回|选方案)/;
const INLINE_AB_CHOICE_RE = /(?:(?:方案|选项)\s*[A一1]\s*[^。\n]{0,36}(?:还是|或|\/|／)\s*(?:(?:方案|选项)\s*)?[B二2]|(?:选|用|按|走|回)\s*[「"'`]?A[」"'`]?\s*(?:还是|或|\/|／)\s*[「"'`]?B[」"'`]?|(?:方案\s*)?A\s*还是\s*(?:方案\s*)?B)/;
const PASSIVE_LIST_HEAD_RE = /^\s*(?:#{1,6}\s+)?(?:\*\*)?(?:下一步|检查顺序|改了什么|改了\s*\d+|改动文件|验证|怎么验证|交付物|产物路径|理由|要点|总结|说明|步骤)[：:*\s]*/;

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

function hasExplicitAsk(segment) {
  const s = String(segment || '');
  EXPLICIT_ASK_IN_SCOPE_RE.lastIndex = 0;
  let m;
  while ((m = EXPLICIT_ASK_IN_SCOPE_RE.exec(s))) {
    const lineStart = s.lastIndexOf('\n', m.index) + 1;
    const lineEnd = s.indexOf('\n', m.index + m[0].length);
    const line = s.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
    if (isPoliteOnlyLine(line)) continue;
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
    for (let j = i + 1; j < lines.length && bodyLines.length < 10; j += 1) {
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

  // 同行斜杠/分号分隔的多选项（例如「1. 继续原方案（推荐）／2. 暂停观察／你回 1 或 2 即可」）
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (isPoliteOnlyLine(line)) continue;
    const inlineNums = line.match(/(?:^|[／/;；\s])(?:\*\*)?(?:[1-4][.、．)）]|[A-D][.、．:：)）]|[①②③④])\s*[^／/;；\n]{2,}/g);
    if (inlineNums && inlineNums.length >= 2) {
      const ctx = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 3)).filter(l => !isPoliteOnlyLine(l)).join('\n');
      if (CHOICE_CUE_RE.test(ctx)) return true;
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
      // 编号提问（至少 2 条非客套问句，且前 3 行有决策/拍板/确认标题）
      if (questionCount >= 2 && beforeLines.some(l => /(?:拍板|要你|请你|回答|选哪|由你定|决定|待确认|待处理|问题)/.test(l))) {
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
        if (/[？?]\s*(?:\*\*)?\s*(?:[（(【[]?\s*推荐[^\n]*)?$/.test(lines[i]) && !isPoliteOnlyLine(lines[i])) {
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

// 严格只认正文内的两类（第三类「进展卡写了待定」由 replyAttention 结合 externalDecision 判定）：
//   ① 📌 首段或待处理/拍板节里明确要用户选或批的；
//   ② 带 A/B/C 或编号选项让用户选的。
// 客套式收尾提问（「需要我继续吗？」「请确认是否需要调整」「如有问题请回复」等）与普通引用行不判「等你定」。
function needsDecision(text) {
  const body = stripNoise(text);
  if (!body.trim()) return false;
  const lines = body.split('\n');

  // ①a 📌 首段明确要用户选或批
  const pinLead = extractPinLead(lines);
  if (pinLead && hasExplicitAsk(pinLead)) return true;

  // ①b 待处理 / 待拍板 / 要你定节里明确要用户选或批
  for (const sec of extractDecisionSections(lines)) {
    const activeLines = sec.split('\n').filter(line => line.trim() && !EMPTY_VAL_RE.test(line) && !isPoliteOnlyLine(line));
    if (!activeLines.length) continue;
    const joined = activeLines.join('\n');
    if (hasExplicitAsk(joined)) return true;
    for (const line of activeLines) {
      if (NEGATED_BEFORE_RE.test(line) || DECLARATIVE_DONE_LINE_RE.test(line)) continue;
      if (SECTION_ITEM_DECIDE_RE.test(line)) return true;
    }
  }

  // ② 带 A/B/C 或编号选项让用户选的
  if (hasOptionChoice(lines)) return true;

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
