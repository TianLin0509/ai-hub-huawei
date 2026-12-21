'use strict';
// 模型服务报错的人话说明：卡片里原来只有一行英文 JSON（API Error: 429 {...}），用户不知道发生了什么、接下来该点哪。
// 这里只负责显示：把报错归到几类，告诉用户这是什么、下一步能做什么，原文折叠保留。不触发任何自动动作
// （自动避让仍只认 core/codeagent-quota.js 里有真实样本的规则），所以归错类的代价只是提示文字不够准。
//
// 真实样本（公司 CodeAgent）：
//   「API Error token消耗过快， 已达到4亿上限」、「API Error: 模型 "deepseek-v4-flash-0731" 不存在或配置有误，请检查模型配置」、
//   一键反馈 20261102：「Error: 模型 "…" 不存在或配置有误，请检查模型配置」。
// 其余英文形式来自同内核 CLI 的公开错误文档（401 登录失效、429 限流、5xx 服务异常、prompt is too long），公司真机出现新样本时补进来。
// 网关名（成员版带品牌、公开版不带）与本机代理报错的中性前缀「API 网关：」，见 core/api-gateway-errors.js。
// Claude 订阅额度用完时 CLI 只写一句「You've hit your 5-hour limit · resets 3:10am」「You've reached your Fable limit…」，
// 不带 API Error 前缀（本机 2026-11-10～24 记录 227 次，是最常见的报错），也按报错认。
// 上下文超上限时 CLI 只写一句「Prompt is too long」，不带 API Error 前缀（公司反代 12-03 起把上游 413 也改成这一类，Issue #44）。
const ERROR_LINE = /^\s*(?:API\s*Error\b|Error:\s*模\s*型\s|You[’']ve\s+(?:hit|reached)\s+your\s+[^\n]{0,40}\blimit\b|Prompt\s+is\s+too\s+long\b)/i;

const KINDS = [
  // 请求太大（413，2026-11-23 WeLink 反馈 v5.6.91 Codex 走公司模型）：「unexpected status 413 Payload Too Large: 公司模型上游返回 HTTP 413（请求太大…）」。
  // 上下文超过了网关收的上限，原样重发还是 413，所以不给「重试」「换模型」，只给压缩和新开会话；一行标题加按钮，不加说明段。
  // 排最前：「公司模型上游」「网关」等字样不能先落到「服务连不上」。
  { kind: 'too-large', test: /(?:status|HTTP|Error:?)\s*413(?!\d)|payload\s*too\s*large|request[\s_]*(?:entity[\s_]*)?too[\s_]*large|请求太大/i,
    title: '上下文太长，公司模型拒收', detail: '', actions: ['compact', 'new-session'],
    labels: { compact: '压缩后继续', 'new-session': '新开会话接着聊' } },
  // 公司模型网关自己的三种失败（Issue #197 #535 #562，2026-12-09）：原来都落到「模型服务暂时连不上」，用户不知道是排队、不在内网还是网关超时。
  // 排队太久的原文来自 core/company-proxy/gateway-provider.mjs（「网关排队太久：「模型」每次等 N 秒还没开始回答」），换个首字快的模型最管用，所以「换个模型」在前。
  { kind: 'gateway-busy', test: /网关排队太久/,
    titleOf: value => { const m = /网关排队太久：「([^」\n]{1,60})」/.exec(value); return m ? `「${m[1]}」排队太久，一直没开始回答` : '模型排队太久，一直没开始回答'; },
    title: '模型排队太久，一直没开始回答', detail: '网关上这个模型现在很忙，等了很久还没开始回答。换一个模型通常马上能答；也可以稍后重试这一条。对话不会丢。', actions: ['model', 'retry'] },
  { kind: 'gateway-offline', test: /连不上网关：/,
    title: '连不上公司网关，电脑可能不在内网', detail: '在家或出差时要先连上公司 VPN；连上后点「重试这一条」。网关地址不对的话到「Token 页」改。', actions: ['retry', 'company-api'] },
  { kind: 'gateway-timeout', test: /(?:status|HTTP|Error:?)\s*504(?!\d)|gateway\s*time-?out/i,
    title: '模型网关超时（504），这一轮没有完成', detail: '公司模型网关这次没在规定时间内答复，通常是网关忙，重试一次一般就好；连续出现就换个模型。', actions: ['retry', 'model', 'feedback'] },
  // API 网关（2026-11-20）：本机代理已把网关报错翻成「API 网关：…」开头的人话（core/api-gateway-errors.js 的 ERROR_PREFIX），
  // 这几类要先认，否则「网关」二字会落到下面的「服务连不上 / 网络波动」，key 无效会落到「登录过期 → 账号页」。
  { kind: 'gateway-key', test: /API 网关：key 无效/,
    title: 'API key 无效', detail: '网关不认这把 key（复制不完整、过期或被禁用）。到设置里重新粘贴 key 就好，对话不会丢。', actions: ['gateway-settings'] },
  // 模型名长短不定（「deepseek-v4.1-flash」带书名号 21 字，原来限 20 字就落到「登录过期」），所以同一行内不限长度，只认这几句固定话。
  { kind: 'gateway-model', test: /API 网关：[^\n]*?(?:不对你的[^\n]*?分组开放|没有[^\n]*?使用权限|网关上已经没有)/,
    title: '这个模型现在用不了', detail: '这个模型不对你的分组开放、没有权限或已下线。换一个模型继续就行，对话不会丢；能用哪些模型见「Token 页」的模型检测。', actions: ['model', 'gateway-settings'] },
  { kind: 'gateway-quota', test: /API 网关：.{0,40}额度/,
    title: 'API key 的额度用完了', detail: 'free 分组可以在网关模型服务网页的个人资料里签到续上额度，也可以找管理员加额度。对话不会丢。', actions: ['model', 'gateway-settings'] },
  // 结构化会话的后端进程中途退出（core/backend-exit-text.js 写的那一行，2026-12-05）：重启会话再把这一条发一次。
  { kind: 'backend-exit', test: /后端已退出，这一轮没有完成/,
    title: '后端已退出，这一轮没有完成', detail: '这个会话的后端程序中途退出了。点「重启会话并重发」会重新拉起它并把刚才那条再发一次；反复出现请一键反馈。', actions: ['restart-resend', 'feedback'] },
  // 本地反代不认 Hub 给会话的钥匙（core/company-proxy 的 401 原文）：排在「登录过期」前，免得被引去账号页。
  { kind: 'local-proxy', test: /A valid local proxy key is required/i,
    title: '本地模型通道没拿到钥匙', detail: 'Hub 的本地反代没认这个会话带的钥匙，常见于反代刚重启或刚更新。到「Token 页」看反代状态；恢复后新开一个会话，或在这个会话上右键「重启」再发。', actions: ['company-api', 'feedback'] },
  { kind: 'auth', test: /\b401\b|\b403\b|authentication|unauthori[sz]ed|forbidden|token[^\n]{0,40}expired|expired[^\n]{0,40}token|\/login|重新登录|未登录|登录(?:已)?(?:过期|失效)/i,
    title: '登录过期了', detail: '这个账号的登录已经失效，重新登录一次就好，刚才的对话不会丢。', actions: ['accounts', 'retry'] },
  { kind: 'model', test: /模\s*型[^\n]{0,100}(?:不\s*存\s*在|配\s*置\s*有\s*误)|model[^\n]{0,80}(?:not\s*found|does\s*not\s*exist|not\s*available)|无权限使用/i,
    title: '这个号用不了这个模型', detail: '要么是这个号没有这个模型的权限，要么模型名已经换了。换一个模型继续就行，对话不会丢。', actions: ['model', 'accounts'] },
  { kind: 'quota', test: /You[’']ve\s+(?:hit|reached)\s+your\s+[^\n]{0,40}\blimit\b|usage[\s-]*credits|token\s*消耗\s*过快|已\s*达\s*到[^\n]{0,20}上\s*限|额度|配额|余额|quota|credit|balance|insufficient|billing/i,
    title: '这个账号的额度用完了', detail: '可以换一个模型或账号继续，也可以等额度恢复（一般是第二天 0 点）。对话不会丢。', actions: ['model', 'accounts', 'retry'] },
  { kind: 'context', test: /prompt\s+is\s+too\s+long|context[_\s-]*(?:length|window|limit)|maximum\s+context|too\s+many\s+tokens|上下文[^\n]{0,20}(?:过长|超|太长)/i,
    title: '上下文超过模型上限', detail: '这个会话的内容超过了模型一次能读的上限，原样重发还会失败。压缩一下上下文、在终端按两下 Esc 回退几轮，或者开一个新会话接着做。', actions: ['compact', 'new-session'] },
  { kind: 'rate', test: /\b429\b|rate[\s_-]*limit|too\s+many\s+requests|限\s*流|频\s*率|过\s*快/i,
    title: '请求太频繁，被限流了', detail: '一般等一分钟再试就好；着急可以先换个模型。', actions: ['retry', 'model'] },
  // 连接被拒（2026-12-09 P24 真机：自有接口被强制直连、这台电脑只能经代理上外网时 Claude Code 报这一句）：
  // 不是服务波动，原样重试还是失败；给「重新测试连接」，测试连接会说清是地址还是网络。
  { kind: 'refused', test: /ECONNREFUSED|connection\s*refused/i,
    title: '连接被拒绝，连不上模型接口', detail: '这台电脑连不上模型接口：常见于接口地址不对，或这台电脑要经代理才能访问这个接口。点「重新测试连接」看具体原因；公司模型稍后重试即可。',
    actions: ['company-api', 'retry', 'feedback'], labels: { 'company-api': '重新测试连接' } },
  { kind: 'service', test: /\b5\d\d\b|overloaded|upstream|connect(?:ion)?\s*(?:error|refused|reset)|ECONN|ETIMEDOUT|ENOTFOUND|timed?\s*out|socket|network|fetch\s+failed|网关|网络|超时/i,
    title: '模型服务暂时连不上', detail: '通常是服务或公司网络波动，稍等再试。连续出现的话，告诉维护人时带上下面的原始报错。', actions: ['retry', 'model', 'feedback'] },
];
// 账号没有 CodeAgent 权限 / 部门管控外部模型（2026-12-11，复审 P0-1）：卡片模式的报错已被改写成 Hub 的一句结论
// （core/codeagent-screen-error.js NO_ACCESS_LINE / POLICY_LINE）。这句以句号结尾、不带 API Error 前缀，先于下面的通用过滤单独认。
const NO_ACCESS_HEAD = /^(你的账号暂无 CodeAgent 权限|部门不让 CodeAgent 用外部模型（公司侧的模型管控）)，可先用免费模型。/;
const NO_ACCESS_RULE = { kind: 'codeagent-no-access', detail: '点「改用免费模型」：Hub 接上免费模型并打开选好免费模型的新会话。要用 CodeAgent 自己的模型，再找本部门负责人申请权限。',
  actions: ['free-model', 'company-api'], labels: { 'free-model': '改用免费模型' } };
const FALLBACK = { kind: 'other', title: '模型服务返回了错误', detail: '可以先重试；还不行就换个模型，或者把原始报错反馈给维护人。', actions: ['retry', 'model', 'feedback'] };

const ACTION_LABELS = { 'restart-resend': '重启会话并重发', 'company-api': '打开自有 API 设置', 'gateway-settings': '打开网关设置', retry: '重试这一条', model: '换个模型', accounts: require('../core/distribution').target === 'company' ? '打开 Token 页' : '打开账号页', compact: '压缩上下文', 'new-session': '开新会话', feedback: '一键反馈', 'ask-hub': '问问 Hub' };

function isErrorLine(text) { return ERROR_LINE.test(String(text || '')); }

function classifyError(text) {
  const whole = String(text || '').trim();
  // 真实报错是一行短文字；回答里拿「API Error」开头来解释的，通常很长或是带句号的整句。
  // Hub 自己接在 Codex 报错回合末尾的那段（core/codex-transcript-parser.js 的 CODEX_TURN_ERROR_PREFIX）一定是报错，
  // 公司反代的中文报错以句号结尾（「……这一轮没有完成，请重试。」），不能被下面的句号规则挡掉。
  const noAccess = NO_ACCESS_HEAD.exec(whole);
  if (noAccess) return { ...NO_ACCESS_RULE, title: noAccess[1] + '，可先用免费模型' };
  const hubMarked = /^API Error（(?:这一轮没有完成|pi 报错)）: /.test(whole);
  // Hub 标过的报错一定是报错：网关回整页 HTML（504 Gateway Timeout）时去掉标签再看，不因超长不出卡（Issue #197 #535）。
  const compact = hubMarked ? whole.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]{0,400}>/g, ' ').replace(/\s+/g, ' ').trim() : whole;
  if ((hubMarked ? whole.length > 50000 : compact.length > 800) || (!hubMarked && /[。！？]$/.test(whole))) return null;
  const value = compact.slice(0, 2000);
  if (!isErrorLine(value)) return null;
  const rule = KINDS.find(r => r.test.test(value)) || FALLBACK;
  return typeof rule.titleOf === 'function' ? { ...rule, title: rule.titleOf(value) } : rule;
}

// 「问问 Hub」（2026-11-19 J 席）：常显在对症按钮后面，带上这条报错打开底栏的问问 Hub 面板；面板没装上时不出现。
function askHubReady(win = typeof window !== 'undefined' ? window : null) {
  return !!(win && typeof win.__hubHelpAsk?.ask === 'function');
}

// 会话后端能不能压缩上下文：Claude 系、Codex、DSH、pi 有 /compact，公司 CodeAgent 是 Claude Code 内核也有；其余（Gemini、Kimi 等）没有。
// 认不出会话类型时返回 null，调用方保持原有按钮。
function supportsCompact(session) {
  const kind = String(session?.kind || '');
  if (!kind) return null;
  if (require('../core/ai-kinds').isCodeAgentKind(kind)) return true;
  return ['claude', 'codex', 'dsh', 'pi'].includes(require('../core/composer-slash-family').slashFamily(session));
}

// 按会话能力去掉做不到的按钮：不支持 /compact 的后端只留其余出口。
function actionsFor(info, session) {
  return supportsCompact(session) === false ? info.actions.filter(action => action !== 'compact') : info.actions.slice();
}

function renderHelp(info, escapeHtml, { askHub = askHubReady(), session = null } = {}) {
  const label = action => (info.labels && info.labels[action]) || ACTION_LABELS[action];
  // 「改用免费模型」交给 renderer/hub-error-card.js 统一处理（known:use-free-model，进度、失败原因与重试都在那里）。
  const buttons = actionsFor(info, session).map(action => action === 'free-model'
    ? `<button type="button" class="teh-btn primary" data-hub-err-act="known:use-free-model" data-free-prefer="dsh">${escapeHtml(label(action))}</button>`
    : `<button type="button" class="teh-btn" data-teh="${action}">${escapeHtml(label(action))}</button>`).join('')
    + (askHub ? `<button type="button" class="teh-btn" data-teh="ask-hub" title="照使用说明书马上告诉你这是什么问题、下一步怎么做（不开新会话，只读）">${escapeHtml(ACTION_LABELS['ask-hub'])}</button>` : '');
  // 一律一行：标题 + 按钮；说明不常驻，放进标题后的 ⓘ 悬停（2026-11-24 提示大清理）。隐藏的 .teh-detail 给「问问 Hub」「一键反馈」取文字。
  const info_ = info.detail
    ? `<span class="teh-info" title="${escapeHtml(info.detail)}" aria-label="${escapeHtml(info.detail)}">ⓘ<span class="teh-detail" hidden>${escapeHtml(info.detail)}</span></span>` : '';
  return `<div class="teh-row"><div class="teh-title">${escapeHtml(info.title)}${info_}</div><div class="teh-actions">${buttons}</div></div>`;
}

function sessionOf(card, win = typeof window !== 'undefined' ? window : null) {
  const id = card?.dataset?.sessionId || win?.activeSessionId || '';
  try { return (id && typeof win?.__hubSessionBasics === 'function' && win.__hubSessionBasics(id)) || null; } catch { return null; }
}

// 额度用完、但 Hub 已经在自动处理（2026-11-24 提示大清理）：原生 Claude 的额度等待会到点自动继续；
// 开了「额度耗尽自动换号」的 PTY 会话会自己换号续跑。这时不是真失败：同会话只在第一张报错卡上说一行，之后静默。
// 换号确认没有可用账号（waiting）或换号出错（attention、manual-failed）时返回空，按真失败显示。
function quotaAutoText(session) {
  if (!session) return '';
  const wait = session.nativeRuntime && session.nativeRuntime.quotaWait;
  if (wait && wait.status !== 'stale') {
    const at = Number(wait.resetsAt) || 0;
    const clock = at > 0 ? new Date(at).toTimeString().slice(0, 5) : '';
    return wait.status === 'resuming' ? '额度已恢复，正在自动继续' : `额度用完，${clock ? clock + ' ' : '恢复后'}自动继续`;
  }
  if (session.claudeAutoSwitch === true) {
    const status = session.claudeSwitchStatus && session.claudeSwitchStatus.status;
    if (['waiting', 'attention', 'manual-failed', 'cancelled'].includes(status)) return '';
    return ['switched', 'continued'].includes(status) ? '额度用完，已自动换号继续' : '额度用完，正在自动换号继续';
  }
  return '';
}

// 同会话同原因只说一次（2026-11-24 提示大清理）：账号状态类报错（额度、登录、key）同一会话里重复出现时，
// 只有第一张卡说一行，之后的卡只留折叠的「原始报错」。按原因原文区分：额度到点重置后再撞墙（resets 时间不同）照样再说。
// Hub 正在自动处理的额度用完不看原文，整个会话只说一次。记的是第一张卡的 turnId，同一张卡重绘照样显示。
const ONCE_KINDS = new Set(['quota', 'auth', 'gateway-key', 'gateway-quota']);
const onceShown = new Map();
function firstInSession(card, key) {
  const k = (card.dataset.sessionId || '') + '|' + key, turnId = card.dataset.turnId || '';
  if (!onceShown.has(k)) { onceShown.set(k, turnId); return true; }
  return onceShown.get(k) === turnId;
}
function collapseOnly(doc, last) {
  const raw = doc.createElement('details');
  raw.className = 'teh-raw';
  raw.innerHTML = '<summary>原始报错</summary>';
  last.parentNode.insertBefore(raw, last);
  raw.append(last);
  return true;
}

// 正文里最后一段是报错时才处理：回答中间引用报错原文的不算。
function enhanceCard(card) {
  if (!card || !card.classList?.contains('turn-card') || !card.classList.contains('assistant')) return false;
  if (card.querySelector('.turn-error-help, .teh-raw')) return true;
  const body = card.querySelector('.turn-body');
  const blocks = body ? [...body.querySelectorAll('p, pre')].filter(el => (el.textContent || '').trim()) : [];
  const last = blocks[blocks.length - 1];
  const info = last ? classifyError(last.textContent) : null;
  if (!info) return false;
  const doc = card.ownerDocument;
  const session = sessionOf(card, doc.defaultView);
  const auto = info.kind === 'quota' && session && session.quotaAuto;
  if (auto) {
    if (firstInSession(card, 'quota-auto')) {
      // 一行，没有按钮：Hub 正在自己处理，用户什么都不用做。
      const line = doc.createElement('div');
      line.className = 'turn-error-help teh-auto';
      line.dataset.errorKind = 'quota-auto';
      line.dataset.copyExclude = '';
      const row = doc.createElement('div'), title = doc.createElement('div');
      row.className = 'teh-row'; title.className = 'teh-title'; title.textContent = String(auto);
      row.append(title); line.append(row);
      last.parentNode.insertBefore(line, last);
    }
    return collapseOnly(doc, last);
  }
  if (ONCE_KINDS.has(info.kind) && !firstInSession(card, info.kind + '|' + last.textContent.replace(/\s+/g, ' ').trim().slice(0, 200))) return collapseOnly(doc, last);
  const help = doc.createElement('div');
  help.className = 'turn-error-help';
  help.dataset.errorKind = info.kind;
  help.setAttribute('role', 'status');
  help.dataset.copyExclude = '';
  help.innerHTML = renderHelp(info, s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])), { askHub: askHubReady(), session: sessionOf(card, doc.defaultView) })
    // 右上角求助区（5.5.24，renderer/hub-error-card.js）：「问问 Hub」已在常显按钮里，底行已带「一键反馈」时也不再重复画第二个（P2 小修 S3）。
    + require('./hub-error-card').assistHtml({ area: 'model-service', title: info.title, symptom: info.detail, details: last.textContent.trim() }, { askHub: false, hideFeedback: Array.isArray(info.actions) && info.actions.includes('feedback') });
  const raw = doc.createElement('details');
  raw.className = 'teh-raw';
  raw.innerHTML = '<summary>原始报错</summary>';
  last.parentNode.insertBefore(help, last);
  last.parentNode.insertBefore(raw, last);
  raw.append(last);
  paintResent(card);
  // 新用户引导①（renderer/newbie-hints.js）：鉴权或权限类报错时在说明下面加一行「先在命令行跑通 CodeAgent」；老用户这个钩子不存在。
  try { doc.defaultView?.__newbieHints?.onAuthError?.({ help, kind: info.kind, text: last.textContent, session, sessionId: card?.dataset?.sessionId || '' }); } catch { /* 引导失败不影响报错卡 */ }
  return true;
}

// 卡片上这一轮之前的那条用户消息原文：和「重新生成」同一找法（renderer/renderer.js regen）——同一会话的卡片里往前找最近的用户卡，
// 原文优先取卡片数据（window._sessionTurns），取不到再读卡片上的文字。
function userTextBefore(card, win) {
  const owner = card.dataset?.sessionId || '';
  const scope = card.closest?.('.msg-overlay');
  const cards = scope ? [...scope.querySelectorAll('.turn-card')].filter(el => !owner || !el.dataset?.sessionId || el.dataset.sessionId === owner) : [];
  let index = cards.indexOf(card);
  if (index < 0) { cards.length = 0; for (let el = card.previousElementSibling; el; el = el.previousElementSibling) cards.unshift(el); index = cards.length; cards.push(card); }
  for (let i = index - 1; i >= 0; i--) {
    const el = cards[i];
    if (!(el.classList?.contains('turn-card') && el.classList.contains('user'))) continue;
    const turn = el.dataset?.turnId && win?._sessionTurns?.get?.(el.dataset.turnId);
    const fromTurn = turn && (turn.assistantContext?.userText ?? turn.text);
    if (typeof fromTurn === 'string' && fromTurn.trim()) return fromTurn.trim();
    const body = el.querySelector('.turn-body');
    return String((body && (body.innerText || body.textContent)) || '').trim();
  }
  return '';
}

// 同一条消息只重发一次（2026-12-05）：后端退出那一轮，卡片上有「重启会话并重发」，输入框上方还有原有的
// 「确认没收到，重发」条（提交结果记成了不明）。两处都点会把同一条发两遍：哪一处先生效，另一处就收起或变为不可用。
// 按「会话 | 这一轮」记下已重发（或正在重发）的卡片，切会话回来卡片重绘后按钮照样是不可用。
const resentCards = new Map();
const RESENT_CAP = 200;
function setResent(key, mark) {
  resentCards.delete(key);
  resentCards.set(key, mark);
  // 只留最近的若干条，老的按写入先后丢掉（会话一直开着也不会越积越多）。
  while (resentCards.size > RESENT_CAP) resentCards.delete(resentCards.keys().next().value);
}
const cardKey = card => (card?.dataset?.sessionId || '') + '|' + (card?.dataset?.turnId || '');
// 卡片可能已重绘（切会话、局部刷新）：按「会话 | 这一轮」在页面上现找活着的那个按钮；找不到再用手里那个。
function liveButton(card, doc, fallback) {
  if (card?.isConnected !== false) { const own = card?.querySelector?.('[data-teh="restart-resend"]'); if (own) return own; }
  const key = cardKey(card);
  for (const button of doc?.querySelectorAll?.('[data-teh="restart-resend"]') || []) if (cardKey(button.closest?.('.turn-card')) === key) return button;
  return fallback || null;
}
function paintResent(card) {
  const mark = resentCards.get(cardKey(card));
  const button = mark && card.querySelector?.('[data-teh="restart-resend"]');
  if (!button) return false;
  button.disabled = true;
  button.textContent = mark.label;
  if (mark.title) button.title = mark.title;
  return true;
}
// 输入框上方的重发条把这段原文重发了：同会话里按同一找法认出是这段原文的「后端已退出」卡，按钮变为不可用并写「已重发」。
function markResentByText({ document: doc, window: win, sessionId, text } = {}) {
  const value = String(text || '').trim();
  if (!doc || !sessionId || !value) return 0;
  const t = (s, ...args) => require('../core/i18n').t(s, ...args);
  let n = 0;
  for (const button of doc.querySelectorAll('[data-teh="restart-resend"]')) {
    const card = button.closest?.('.turn-card');
    if (!card || card.dataset.sessionId !== sessionId || resentCards.has(cardKey(card))) continue;
    if (userTextBefore(card, win) !== value) continue;
    setResent(cardKey(card), { label: t('已重发'), title: t('这条已从输入框上方的重发条重发过，不再重复发送'), byStrip: value });
    paintResent(card); n++;
  }
  return n;
}
// 重发条那次没发出去（重发条又挂出同一段原文、发送报错，例如后端已断开）：撤回上面的标记，卡片按钮恢复可点，仍有一个能用的重发入口。
// 先按会话清标记（卡片此刻可能不在页面上：切走了、还没重绘），再把页面上还在的按钮恢复；切回来重绘时也就不再灰显。
function unmarkResentByText({ document: doc, sessionId, text } = {}) {
  const value = String(text || '').trim();
  if (!sessionId || !value) return 0;
  const gone = new Set();
  for (const [key, mark] of resentCards) if (key.startsWith(sessionId + '|') && mark.byStrip === value) { resentCards.delete(key); gone.add(key); }
  for (const button of doc?.querySelectorAll?.('[data-teh="restart-resend"]') || []) {
    if (!gone.has(cardKey(button.closest?.('.turn-card')))) continue;
    button.disabled = false;
    button.textContent = require('../core/i18n').t(ACTION_LABELS['restart-resend']);
    button.removeAttribute?.('title');
  }
  return gone.size;
}

// 重启会话并重发（和错误卡 known:session-restart-resend 同一条路：原地重启 → 等就绪 → 原文再发一次）。
// 先给看要重发的正文；按钮文字一路说明在做哪一步，取消就复原，失败落到「重发失败，点此再试」并说原因。
async function restartResend({ card, window: win, ipcRenderer, confirm }) {
  if (resentCards.has(cardKey(card))) { paintResent(card); return false; }
  const t = (text, ...args) => require('../core/i18n').t(text, ...args);
  const doc = card.ownerDocument || win?.document;
  const first = card.querySelector('[data-teh="restart-resend"]');
  const original = first ? first.textContent : '';
  // 每次写按钮都现找活着的那个：等重启、等就绪期间卡片可能已重绘，终态不能只写到旧按钮上。
  const btn = () => liveButton(card, doc, first);
  let key = null;
  const say = text => { const b = btn(); if (b) b.textContent = text; if (key && resentCards.get(key)?.busy) setResent(key, { label: text, busy: true }); };
  const enable = on => { const b = btn(); if (b) b.disabled = !on; };
  const toast = message => {
    if (typeof win?.HubErrorCard?.showErrorToast === 'function') win.HubErrorCard.showErrorToast(message, { area: 'model-service', sessionId: card.dataset.sessionId || '' });
    else if (typeof win?.showToast === 'function') win.showToast(message, 'error');
  };
  const fail = message => { if (key) resentCards.delete(key); say(t('重发失败，点此再试')); enable(true); toast(message); return false; };
  const sessionId = card.dataset.sessionId || win?.activeSessionId || '';
  const text = userTextBefore(card, win);
  if (!sessionId || !text || !ipcRenderer) return fail(t('认不出要重发哪条消息，请在输入框里重新发送'));
  enable(false);
  say(t('请确认要重发的正文…'));
  let ok = false;
  try { ok = await (confirm || win?.__hubConfirmCardResend)({ text, sessionLabel: sessionId }); }
  catch (error) { return fail(t('没能打开确认框：{0}', error?.message || String(error))); }
  if (!ok) { say(original); enable(true); return false; }
  // 确认框开着时用户点了输入框上方的重发条：那边已经发了，这里不再发。
  if (resentCards.has(cardKey(card))) { const b = btn(); paintResent(b?.closest?.('.turn-card') || card); return false; }
  key = cardKey(card);
  setResent(key, { label: t('正在重启会话…'), busy: true });
  // 从这里起只由这个按钮重发：收起输入框上方同一段原文的「确认没收到，重发」条，免得再点一次发两遍。
  try { win?.__hubForgetResendText?.(sessionId, text); } catch { /* 收不起只是多一条提示 */ }
  try {
    say(t('正在重启会话…'));
    const r = typeof win?.__hubRestartSessionInPlace === 'function' ? await win.__hubRestartSessionInPlace(sessionId) : await ipcRenderer.invoke('restart-session', sessionId);
    if (r && r.ok === false) throw new Error(t('重启没有成功：{0}', r.message || r.error || t('原因不明')));
    say(t('已重启，等就绪后重发…'));
    const sent = await ipcRenderer.invoke('session:send-prompt', { sessionId, text, clientSubmissionId: require('node:crypto').randomUUID(), waitForCliReady: true, resumeLease: 'user-resend' });
    if (!sent || (sent.ok === false && !sent.unconfirmed)) throw new Error(t('已重启，但重发没成功：{0}', sent?.message || sent?.error || t('原因不明')));
    // 输入框里放回的同一段原文已经发出，清掉，免得用户以为还没发（同错误卡 known:session-restart-resend）。
    try { win?.__hubClearFloatingDraftIf?.(sessionId, text); } catch { /* 清不掉只是输入框里多留一份原文 */ }
    const done = sent.unconfirmed ? t('已重发，送达待确认') : t('已重启并重发');
    setResent(key, { label: done });
    say(done); enable(false);
    return true;
  } catch (error) { return fail(error?.message || String(error)); }
}

function runAction(action, { card, document: doc, window: win, ipcRenderer, confirm }) {
  if (action === 'restart-resend') return restartResend({ card, window: win, ipcRenderer, confirm });
  if (action === 'company-api') {
    // 按报错会话的类型打开对应工具页（审查 P2-1）；认不出的按 Claude Code。
    const base = String(sessionOf(card, win)?.kind || '').replace(/-resume$/, '');
    if (typeof win?.__companyApiOpen === 'function') { win.__companyApiOpen(['claude', 'codex', 'deepseek-acp'].includes(base) ? base : 'claude'); return true; }
    const message = require('../core/i18n').t('请到「Token 页」查看本地反代状态');
    if (typeof win?.showToast === 'function') win.showToast(message, 'info');
    return false;
  }
  const panel = card.closest('.terminal-panel') || doc;
  if (action === 'retry') { card.querySelector('[data-action="regen"]')?.click(); return true; }
  if (action === 'model') {
    const anchor = panel.querySelector('.composer-model');
    if (anchor) { anchor.dataset.modelRecovery = 'true'; anchor.click(); }
    return true;
  }
  if (action === 'accounts') { void (doc.defaultView && doc.defaultView.__hubTokenOpen ? doc.defaultView.__hubTokenOpen('codeagent') : doc.getElementById('btn-rail-accounts')?.click()); return true; }
  if (action === 'gateway-settings') { win.__companyApiOpen?.('claude'); return true; }
  if (action === 'ask-hub') {
    const helpAsk = win.__hubHelpAsk;
    if (!helpAsk || typeof helpAsk.ask !== 'function') return false;
    const help = card.querySelector('.turn-error-help');
    const raw = (card.querySelector('.teh-raw')?.textContent || '').replace(/^原始报错/, '').trim();
    helpAsk.ask(require('./hub-error-card').askHubQuestion({ area: 'model-service', title: help?.querySelector('.teh-title')?.textContent || '', symptom: help?.querySelector('.teh-detail')?.textContent || '', details: raw }));
    return true;
  }
  if (action === 'feedback') {
    const help = card.querySelector('.turn-error-help');
    const raw = (card.querySelector('.teh-raw')?.textContent || '').replace(/^原始报错/, '').trim();
    if (win.HubAssist) win.HubAssist.feedback({ area: 'model-service', title: help?.querySelector('.teh-title')?.textContent || '', symptom: help?.querySelector('.teh-detail')?.textContent || '', details: raw });
    else win.__hubFeedback?.open?.();
    return true;
  }
  // 新开会话：沿用报错会话的类型和工作目录（同「在原目录新建会话」）；认不出会话时照旧开 CodeAgent。
  if (action === 'new-session') {
    const session = sessionOf(card, win);
    const kind = String(session?.kind || '').replace(/-resume$/, '') || 'codeagent';
    win.LaunchCenter?.open?.('session', { kind, ...(session?.cwd ? { workspace: { path: session.cwd, label: session.workspaceLabel || session.title || '' } } : {}) });
    return true;
  }
  if (action === 'compact') {
    // 等发送结果：CLI 还没就绪时等它（waitForCliReady，和「重启会话并重发」同一参数）；没发出去就用错误轻提示说一行，不静默。
    // 返回这次发送的 Promise（始终 resolve 成 true / false），点击处理不用等它。
    const sessionId = card.dataset.sessionId || win.activeSessionId;
    const fail = reason => {
      const message = `压缩没有发出去：${reason}。可以点「新开会话接着聊」`;
      if (typeof win.HubErrorCard?.showErrorToast === 'function') win.HubErrorCard.showErrorToast(message, { area: 'model-service', sessionId: sessionId || '' });
      else if (typeof win.showToast === 'function') win.showToast(message, 'error');
      return false;
    };
    if (!sessionId || !ipcRenderer) return Promise.resolve(fail('认不出是哪个会话'));
    return Promise.resolve()
      .then(() => ipcRenderer.invoke('session:send-prompt', { sessionId, text: '/compact', clientSubmissionId: require('node:crypto').randomUUID(), waitForCliReady: true }))
      .then(sent => (!sent || (sent.ok === false && !sent.unconfirmed) ? fail(sent?.message || sent?.error || '原因不明') : true))
      .catch(error => fail(error?.message || String(error)));
  }
  return false;
}

function install({ document: doc, window: win, ipcRenderer }) {
  doc.addEventListener('click', event => {
    const button = event.target.closest?.('[data-teh]');
    if (!button) return;
    const card = button.closest('.turn-card');
    if (card) runAction(button.dataset.teh, { card, document: doc, window: win, ipcRenderer });
  });
}

module.exports = { classifyError, isErrorLine, enhanceCard, quotaAutoText, renderHelp, runAction, install, supportsCompact, actionsFor, markResentByText, unmarkResentByText, ACTION_LABELS };
