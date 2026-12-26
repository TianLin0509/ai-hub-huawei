'use strict';
// 统一错误卡与一键求助（5.5.24「不再莫名报错」）。
// 出错时告诉用户：出了什么问题、为什么、怎么办；卡片右上角有两个平时看不见、悬停/聚焦才淡入的次级按钮：
//   「问问 Agent」—— 开一个 Agent 会话，把现象、出错的功能区、原始报错和本机日志所在位置发过去，请它先只读排查；
//   「一键反馈」—— 打开一键反馈并预填好现象（只在带反馈入口的发行版出现）。
// 对外接口（渲染进程全局）：
//   window.HubErrorCard.html({ area, title, cause, steps, actions, details, severity }) → HTML 字符串
//   window.HubErrorCard.assistHtml({ area, title, symptom, details }) → 只有两个求助按钮，嵌进现有提示里用
//   window.HubAssist.askAgent({ area, title, symptom, details }) / window.HubAssist.feedback({ area, title, details })
// 5.5.31「问问 Agent」闭环：首句是一份排查任务书（先读排查手册、2 分钟先给判断、结尾输出【排查结论】块）；
// 排查会话顶栏有「把排查结果反馈给维护人」，把结论块预填进一键反馈（renderer/troubleshoot-feedback.js）。
// 主按钮 data-hub-err-act 由调用方自己处理；求助按钮、复制在这里统一委托处理。

const path = require('node:path');
const { humanizeError } = require('../core/error-humanize');
const { matchKnownIssue } = require('../core/known-issues');

const AREA_LABELS = {
  welink: 'WeLink 助理',
  'ppt-doctor': 'PPT 助手（PPT Doctor）',
  codeagent: 'CodeAgent 会话',
  'session-create': '新建会话',
  'app-update': '一键更新',
  'company-proxy': '公司模型反代',
  'model-service': '对话里的模型服务',
  'hub-alert': 'AI HUB 操作提示',
  notice: '会话提示',
  toast: '操作提示',
};
const DEDUPE_MS = 30000;
const SETUP_TTL_MS = 60000;
const MAX_DETAILS = 4000;

const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clip = (value, max) => { const s = String(value == null ? '' : value).trim(); return s.length > max ? s.slice(0, max) + '…（已截断）' : s; };
const areaLabel = area => AREA_LABELS[area] || String(area || '未注明');

// ---- 渲染 ----
function feedbackAvailable(env) {
  if (env && typeof env.feedback === 'boolean') return env.feedback;
  return typeof window !== 'undefined' && !!window.__hubFeedback?.open;
}
function askState(env) {
  if (env && env.ask) return env.ask;
  return (typeof window !== 'undefined' && window.HubAssist?.cachedAvailability?.()) || { ok: true };
}

function ctxAttrs({ area, title, symptom, details } = {}) {
  return `data-hub-err-area="${esc(area || '')}" data-hub-err-title="${esc(clip(title, 200))}"`
    + (symptom ? ` data-hub-err-symptom="${esc(clip(symptom, 600))}"` : '')
    + (details ? ` data-hub-err-details="${esc(clip(details, MAX_DETAILS))}"` : '');
}

// 「问问 Hub」（2026-11-19 J 席）：带上报错文字打开底栏的问问 Hub 面板（renderer/help-ask-ui.js），照使用说明书马上答，
// 不开新会话、不读文件；和「问问 Agent」（开会话深查）并存。面板没装上（window.__hubHelpAsk 不在）时不出现。
const ASK_HUB_TITLE = '照使用说明书马上告诉你这是什么问题、下一步怎么做（不开新会话，只读）';
function askHubAvailable(env) {
  if (env && typeof env.askHub === 'boolean') return env.askHub;
  return typeof window !== 'undefined' && typeof window.__hubHelpAsk?.ask === 'function';
}
function askHubButton(className, env) {
  return askHubAvailable(env) ? `<button type="button" class="${className}" data-hub-err-assist="ask-hub" title="${ASK_HUB_TITLE}">问问 Hub</button>` : '';
}

function assistButtons(env, { askHub = false, feedback = true } = {}) {
  const ask = askState(env);
  const askBtn = `<button type="button" class="hub-err-assist-btn" data-hub-err-assist="ask"${ask.ok ? ' title="开一个 Agent 会话，把这个报错发给它帮你排查"' : ` disabled title="${esc(ask.reason || '没有可用的 Agent')}"`}>问问 Agent</button>`;
  const fbBtn = feedback && feedbackAvailable(env) ? '<button type="button" class="hub-err-assist-btn" data-hub-err-assist="feedback" title="把这个报错连同日志发给维护人">一键反馈</button>' : '';
  const hubBtn = askHub ? askHubButton('hub-err-assist-btn', env) : '';
  return `<span class="hub-err-assist" role="group" aria-label="求助">${hubBtn}${askBtn}${fbBtn}</span>`;
}

// 嵌进现有提示（弹窗、常驻提示条、更新弹窗）：外层带上下文属性；已自带反馈按钮的卡片通过 hideFeedback 去重。
function assistHtml(ctx = {}, env) {
  return `<span class="hub-err-assist-host" ${ctxAttrs(ctx)}>${assistButtons(env, { askHub: env?.askHub !== false, feedback: env?.hideFeedback !== true })}</span>`;
}

// 已知问题（core/known-issues.js）：标题下直接给「已知解法」；能一键做的配主按钮（known: 开头，由本模块处理）。
function knownHtml(ctx = {}, { withAction = true } = {}) {
  const known = matchKnownIssue(ctx);
  if (!known) return '';
  const button = withAction && known.action ? `<button type="button" class="hub-err-btn primary" data-hub-err-act="${esc(known.action.act)}">${esc(known.action.label)}</button>`
    + (known.more || []).map(a => `<button type="button" class="hub-err-btn" data-hub-err-act="${esc(a.act)}">${esc(a.label)}</button>`).join('') : '';
  return `<div class="hub-err-known" data-known-issue="${esc(known.id)}"><span class="hub-err-known-tag">已知解法</span><span class="hub-err-known-text">${esc(known.fix)}</span>${button ? `<span class="hub-err-known-actions">${button}</span>` : ''}</div>`;
}

// 右下角小提示用（ui-feedback.showHubAlert）：同一套已知问题、人话原因与求助按钮，只给数据，由提示卡自己画成一行小按钮。
// known.actions 的 act 以 known: 开头，点击由 install() 的全局委托处理；assists 的 assist 同 data-hub-err-assist。
function noticeAssist(ctx = {}, env) {
  const known = matchKnownIssue(ctx);
  const actions = known && known.action ? [{ act: known.action.act, label: known.action.label, primary: true },
    ...(known.more || []).map(a => ({ act: a.act, label: a.label }))] : [];
  // hints：[{ label, text }]，标签和正文分开放，英文界面可以各自翻译（原始报错另放，不翻）。
  const hints = [];
  if (known) hints.push({ label: '已知解法', text: known.fix });
  else {
    const human = ctx.details ? humanizeError(ctx.details) : null;
    if (human) {
      hints.push({ label: '可能的原因', text: human.cause });
      if (human.steps[0]) hints.push({ label: '可以先试试', text: human.steps[0] });
    }
  }
  const ask = askState(env);
  const assists = [];
  if (askHubAvailable(env)) assists.push({ assist: 'ask-hub', label: '问问 Hub', title: ASK_HUB_TITLE });
  assists.push({ assist: 'ask', label: '问问 Agent', title: ask.ok ? '开一个 Agent 会话，把这个报错发给它帮你排查' : (ask.reason || '没有可用的 Agent'), disabled: !ask.ok });
  if (feedbackAvailable(env)) assists.push({ assist: 'feedback', label: '一键反馈', title: '把这个报错连同日志发给维护人' });
  return { knownId: known ? known.id : '', actions, hints, assists,
    attrs: { hubErrArea: ctx.area || '', hubErrTitle: clip(ctx.title, 200), hubErrSymptom: clip(ctx.symptom, 600), hubErrDetails: clip(ctx.details, MAX_DETAILS) } };
}

// showDetails=false：原始报错只交给求助按钮带走，卡片上不再重复显示（例如原因一句就是原文时）。
function html({ area = '', title = '', cause = '', steps, actions, details = '', severity = 'error', symptom = '', showDetails = true } = {}, env) {
  const known = matchKnownIssue({ area, title, cause, details });
  const matched = details ? humanizeError(details) : null;
  const human = (!cause || !(steps && steps.length)) ? matched : null;
  // 命中已知问题时它的解法就是那句原因，不再叠一段笼统的翻译（「原因一句话 + 一个对症按钮」，2026-11-19）。
  const why = cause || (known ? '' : human?.cause) || '';
  const list = (Array.isArray(steps) && steps.length ? steps : human?.steps || []).filter(Boolean);
  const head = title || known?.title || human?.title || '出了点问题';
  const level = ['error', 'warning', 'info'].includes(severity) ? severity : 'error';
  // 对症按钮：已知问题的 > 报错翻译表的（重启会话 / 换模型 / 重新登录 / 重启反代）> 都认不出时「一键反馈（带日志）」。
  const caller = (Array.isArray(actions) ? actions : []).filter(a => a && a.label && a.act);
  const fix = known?.action || matched?.action
    || (!caller.length && level === 'error' && feedbackAvailable(env) ? { label: '一键反馈（带日志）', act: 'known:feedback' } : null);
  const all = [fix, ...(known?.more || []), ...caller].filter(a => a && a.label && a.act);
  // 认不出的报错也给一句原因，告诉用户下一步只要做什么。
  const reason = why || (fix && fix.act === 'known:feedback' ? 'Hub 认不出这个报错的具体原因。点「一键反馈（带日志）」，报错和本机日志会一起发给维护人。' : '');
  const buttons = all.map((a, i) => `<button type="button" class="hub-err-btn${i === 0 ? ' primary' : ''}" data-hub-err-act="${esc(a.act)}">${esc(a.label)}</button>`).join('');
  // 底行已含一键反馈按钮（如 known:feedback）时，右上求助区不再重复画第二个「一键反馈」（P2 小修 S3）。
  const hasFeedbackAction = all.some(a => a.act === 'known:feedback' || a.act === 'feedback');
  return `<div class="hub-err-card" data-severity="${level}" role="${level === 'error' ? 'alert' : 'status'}"${known ? ` data-known-issue="${esc(known.id)}"` : ''} ${ctxAttrs({ area, title: head, symptom: symptom || why, details })}>`
    + assistButtons(env, { feedback: !hasFeedbackAction })
    + `<div class="hub-err-title">${esc(head)}</div>`
    + (known ? knownHtml({ area, title, cause, details }, { withAction: false }) : '')
    + (reason ? `<div class="hub-err-cause">${esc(reason)}</div>` : '')
    + (list.length ? `<ol class="hub-err-steps">${list.map(s => `<li>${esc(s)}</li>`).join('')}</ol>` : '')
    // data-hub-err-slot="ask-hub"：报错卡旁常显的「问问 Hub」（2026-11-19 J 席），排在对症按钮后面。
    + `<div class="hub-err-actions">${buttons}<span class="hub-err-slot" data-hub-err-slot="ask-hub">${askHubButton('hub-err-btn hub-err-ask-hub', env)}</span></div>`
    + (details && showDetails ? `<details class="hub-err-details"><summary>技术详情</summary><div class="hub-err-details-body"><button type="button" class="hub-err-copy" data-hub-err-copy>复制</button><pre>${esc(clip(details, MAX_DETAILS))}</pre></div></details>` : '')
    + '</div>';
}

// ---- 求助 ----
// 排查手册（docs/TROUBLESHOOT-AGENT.md）给排查 Agent 读的普通文件路径。打包后优先 app.asar.unpacked/docs
// （package.json asarUnpack；一键更新的增量包会带上它），再找完整安装包放的 resources/guides/docs（extraResources）。
// app.asar 里的那份外部程序读不到，不给。都没有时返回 null，首句里就不提手册。
const MANUAL_NAME = 'TROUBLESHOOT-AGENT.md';
function troubleshootManualPath({ appDir = path.resolve(__dirname, '..'), resourcesPath = process.resourcesPath, exists = require('node:fs').existsSync } = {}) {
  const packed = /\.asar$/i.test(appDir);
  const res = resourcesPath || path.dirname(appDir);
  const candidates = packed
    ? [path.join(res, 'app.asar.unpacked', 'docs', MANUAL_NAME), path.join(res, 'guides', 'docs', MANUAL_NAME)]
    : [path.join(appDir, 'docs', MANUAL_NAME)];
  for (const file of candidates) { try { if (exists(file)) return file; } catch {} }
  return null;
}

function hubInfo() {
  const os = require('node:os');
  let version = '';
  try { const d = require('../core/distribution'); version = d.editionVersion || ''; } catch {}
  if (!version) { try { version = require('../package.json').version; } catch {} }
  let productName = 'AI HUB';
  try { productName = require('../core/distribution').productName || productName; } catch {}
  const dataDir = require('../core/data-dir').getHubDataDir();
  return {
    productName, version, platform: `${process.platform} ${os.release()}`,
    appDir: path.resolve(__dirname, '..'), dataDir, manual: troubleshootManualPath(),
    files: [
      ['日志目录（按修改时间看最近的几份）', path.join(dataDir, 'logs')],
      ['诊断记录（闪退、启动耗时等）', path.join(dataDir, 'diagnostics')],
      ['上次一键更新的结果', path.join(dataDir, 'app-update', 'last-result.json')],
    ],
  };
}

const CONCLUSION_FORMAT = [
  '【排查结论】',
  '状态：已解决 / 未解决 / 需要用户操作（三选一）',
  '原因：（一两句话）',
  '证据：（日志文件 + 时间 + 关键行摘要）',
  '已做的修改：（没有就写「无」）',
  '建议用户做的：',
  '给维护人的说明：（未解决时写复现步骤、怀疑的模块或文件、需要的修复；已解决写「无」）',
  '【排查结论完】',
];

// 首句 = 排查任务书：角色与目标、问题现场、先读什么、节奏、结尾固定的结论块。
// 11-08 Q-1108-16（DeepSeek flash）：只写「2 分钟内初判」时它直接开查、全程英文思考、15 分钟没收尾；改成「第一条回复先写中文判断再调工具」「先确认能否复现」「到 10 分钟先出结论」这类能照做的动作。
// 11-08 公司真机实测：只说「请帮我排查」时，Agent 闷头深挖 8 分钟才开口、思考英文外露、不问能否复现、最后也没有能转给维护人的结论。
function buildPrompt({ area, title, symptom, details } = {}, info = {}) {
  const product = info.productName || 'AI HUB';
  const lines = [
    `我在用 ${product} 时遇到了报错，请你作为这台电脑上的排查助手帮我处理。`,
    '',
    '## 你的目标',
    '- 能安全修好就修：动手前先说要改什么、为什么，等我同意后再改。',
    `- 修不好，就写一份给 ${product} 维护人的排查报告（格式见最后），我会一键转给维护人。`,
    '',
    '## 问题',
    `- 现象：${clip(symptom || title || '（未描述）', 600)}`,
    title && symptom && symptom !== title ? `- 界面上的提示：${clip(title, 200)}` : null,
    `- 出错的功能区：${areaLabel(area)}`,
    `- 版本：${info.version ? 'v' + info.version : '未知'} · 系统：${info.platform || '未知'}`,
    '- 原始报错：',
    details ? '```\n' + clip(details, MAX_DETAILS) + '\n```' : '（界面上没有附带原始报错）',
    '',
    '## 先读这些（请你自己去读，这里没有贴内容）',
    info.manual ? `- 排查手册（目录结构、各日志的含义、模块地图、常见问题和已知解法），先读它：${info.manual}` : null,
    ...(info.files || []).map(([name, file]) => `- ${name}：${file}`),
    info.appDir ? `- 程序所在目录：${info.appDir}` : null,
    '',
    '## 节奏',
    '1. 你的第一条回复先用 2–4 句中文写初步判断：最可能的 1–3 个原因，以及我马上能试的办法；写完这几句再开始调用工具深入查。',
    '2. 接着先确认这个问题在本机现在能不能复现（比如直接运行报错里的那个命令、看对应程序在不在）。复现不了，就在 5 分钟内按结尾格式收尾，状态写「未复现」，并问我是怎么出现的（当时在做什么、能不能重现）。',
    '3. 总时长控制在 10 分钟左右：到 10 分钟时，不管查到哪一步，都先按结尾格式输出结论，没查完的写进「给维护人的说明」。',
    '4. 全程用中文回复我，包括查的过程中写给我的说明；每查完一步用一句中文告诉我发现了什么。',
    '5. 先只读排查：找出和这个报错时间相近的日志记录，讲清楚是什么原因、我可以怎么解决。',
    '6. 需要修改我电脑上的文件、设置，或安装、卸载软件之前，先告诉我要改什么、为什么，等我同意后再动手。不删除我的数据，不读取、不外发账号口令和密钥。',
    '',
    '## 结尾固定输出',
    '查完后，在最后一条回答的末尾按下面的格式输出结论（首尾两行标记原样保留，界面靠它把结论一键反馈给维护人）：',
    '',
    ...CONCLUSION_FORMAT,
  ];
  return lines.filter(line => line != null).join('\n');
}

// 每次「问问 Agent」用一个专属的空工作目录（<数据目录>/troubleshoot/<时间>）。
// 11-08 实测：排查会话开在默认工作区时，它自己的记录还没生成，卡片视图会显示同目录里别的会话正在写的记录。
function troubleshootDir(now = Date.now()) {
  const stamp = new Date(now + 8 * 3600000).toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const dir = path.join(require('../core/data-dir').getHubDataDir(), 'troubleshoot', `${stamp}-${Math.random().toString(36).slice(2, 6)}`);
  require('node:fs').mkdirSync(dir, { recursive: true });
  return dir;
}

// 开排查会话时把原始报错存进它的专属目录，之后「把排查结果反馈给维护人」从这里取（重启 Hub 后也在）。
function saveTroubleshootContext(cwd, data) { require('./troubleshoot-feedback').writeContext(cwd, data); }

function createHubAssist({ invoke, createSession, selectSession = () => {}, closeOverlays = () => {}, openFeedback = null,
  info = hubInfo, now = () => Date.now(), notify = () => {}, workDir = troubleshootDir, saveContext = saveTroubleshootContext } = {}) {
  const recent = new Map();
  let setup = null, setupAt = 0, setupPromise = null;

  function availabilityFrom(result) {
    const installed = new Set((result?.providers || []).filter(p => p && p.installed).map(p => p.id));
    return { installed, ok: ['codeagent', 'claude', 'codex'].some(k => installed.has(k)),
      reason: '这台电脑上没有找到 CodeAgent、Claude Code 或 Codex，装好其中一个就能用' };
  }
  function refreshAvailability({ force = false } = {}) {
    if (!force && setup && now() - setupAt < SETUP_TTL_MS) return Promise.resolve(setup);
    if (setupPromise) return setupPromise;
    setupPromise = Promise.resolve().then(() => invoke('community:setup')).then(result => {
      setup = availabilityFrom(result); setupAt = now(); return setup;
    }).catch(() => (setup = { installed: new Set(['codeagent', 'claude', 'codex']), ok: true, unknown: true }))
      .finally(() => { setupPromise = null; });
    return setupPromise;
  }
  // 报错本身就是 CodeAgent 起不来（或出错的就是某个 CodeAgent / Claude 会话）时，先不往同一种 Agent 里送，
  // 按 CodeAgent → Claude Code → Codex 的顺序换一个，出错的那种排最后。
  function candidateKinds({ area, sessionKind } = {}, installed) {
    const avoid = area === 'codeagent' ? 'codeagent' : String(sessionKind || '').replace(/-resume$/, '');
    const order = ['codeagent', 'claude', 'codex'];
    return [...order.filter(kind => kind !== avoid), ...order.filter(kind => kind === avoid)].filter(kind => installed.has(kind));
  }
  const keyOf = ctx => [ctx.area || '', ctx.title || '', String(ctx.details || '').slice(0, 300)].join('\u0001');

  async function askAgent(ctx = {}) {
    const key = keyOf(ctx);
    const hit = recent.get(key);
    if (hit && now() - hit.at < DEDUPE_MS) {
      if (hit.sessionId) { closeOverlays(); selectSession(hit.sessionId); return { ok: true, reused: true, sessionId: hit.sessionId, kind: hit.kind }; }
      if (hit.promise) return hit.promise;
    }
    const entry = { at: now(), sessionId: null, kind: null, promise: null };
    recent.set(key, entry);
    entry.promise = (async () => {
      const avail = await refreshAvailability();
      const kinds = candidateKinds(ctx, avail.installed);
      if (!kinds.length) { recent.delete(key); notify(avail.reason, 'error'); return { ok: false, reason: avail.reason }; }
      closeOverlays();
      const title = clip('排查：' + (ctx.title || areaLabel(ctx.area)), 60).replace('…（已截断）', '…');
      const errors = [];
      let cwd = null;
      try { cwd = workDir(now()); } catch { /* 建不了专属目录就退回默认工作区 */ }
      for (const kind of kinds) {
        let session;
        try { session = await createSession(kind, { workspaceLabel: title, ...(cwd ? { cwd } : {}), opts: { title, userRenamed: true } }); }
        catch (error) { errors.push(`${kind}：${error && error.message ? error.message : error}`); continue; }
        if (!session || !session.id) { errors.push(`${kind}：没有返回会话`); continue; }
        entry.sessionId = session.id; entry.kind = kind; entry.at = now();
        if (cwd) {
          const saved = { area: ctx.area || '', areaLabel: areaLabel(ctx.area), title: clip(ctx.title, 200), symptom: clip(ctx.symptom, 600), details: clip(ctx.details, MAX_DETAILS) };
          try { saveContext(cwd, { sessionId: session.id, kind, createdAt: new Date(now()).toISOString(), ctx: saved }); } catch { /* 只影响事后反馈时带不带原始报错 */ }
        }
        selectSession(session.id);
        const text = buildPrompt(ctx, typeof info === 'function' ? info() : info);
        let sent;
        try {
          sent = await invoke('session:send-prompt', { sessionId: session.id, text, clientSubmissionId: require('node:crypto').randomUUID(), waitForCliReady: true });
        } catch (error) { sent = { ok: false, message: error.message }; }
        if (sent && sent.ok === false) notify(`排查会话已打开，但第一句没发出去：${sent.message || sent.error || '未知原因'}。可以在输入框里直接描述问题。`, 'error');
        return { ok: true, sessionId: session.id, kind, sent: !(sent && sent.ok === false) };
      }
      recent.delete(key);
      const reason = '没能打开排查会话：' + errors.join('；');
      notify(reason, 'error');
      return { ok: false, reason };
    })();
    return entry.promise;
  }

  function feedbackText({ area, title, symptom, details } = {}) {
    return [
      `【出错的功能区】${areaLabel(area)}`,
      `【现象】${clip(symptom || title || '', 600)}`,
      title && symptom && symptom !== title ? `【界面提示】${clip(title, 200)}` : '',
      details ? `【原始报错】\n${clip(details, MAX_DETAILS)}` : '',
      '【补充】（可以在这里补一句你当时在做什么）',
    ].filter(Boolean).join('\n');
  }
  function feedback(ctx = {}) {
    const open = typeof openFeedback === 'function' ? openFeedback() : null;
    if (!open) return { ok: false, reason: '这个版本没有一键反馈入口' };
    void open({ description: feedbackText(ctx) });
    return { ok: true };
  }

  return {
    askAgent, feedback, refreshAvailability, buildPrompt, feedbackText,
    cachedAvailability: () => (setup ? { ok: setup.ok, reason: setup.ok ? '' : setup.reason } : null),
  };
}

// ---- 错误轻提示：停留更久，带「详情」可展开成错误卡 ----
// resendText / terminalTail（2026-11-20）：「CLI 已退出、消息未发送」时，提示旁多一个「重启会话并重发」，下面列终端最后几行（退出原因，已脱敏）。
// resendUncertain：等确认时 CLI 才退出，这条可能已被 CLI 收下——主按钮改回「重启会话」，重发降为次按钮并写明先核对，免得发两遍（Codex 复审）。
function showErrorToast(doc, message, { area = 'toast', ms = 8000, sessionId = '', resendText = '', terminalTail = [], resendUncertain = false, forceSend: forceSendWanted = false } = {}) {
  const text = String(message || '').trim();
  if (!text) return null;
  let el = doc.getElementById('hub-err-toast');
  if (el) el.remove();
  el = doc.createElement('div');
  el.id = 'hub-err-toast';
  el.className = 'hub-err-toast';
  el.setAttribute('role', 'alert');
  // 报错所属会话：一键动作（重启会话、换模型）经 closest('[data-session-id]') 只作用在它上面。
  if (sessionId) el.dataset.sessionId = String(sessionId);
  const known = humanizeError(text);
  // 命中已知问题且能一键做的（例如找不到 Claude Code → 一键安装）：按钮直接放在提示旁边，不用先点「详情」。
  let issue = null;
  try { issue = matchKnownIssue({ area, details: text }); } catch { issue = null; }
  // 说到连接管理的，按钮直接放旁边，不用照着路径找（2026-12-22）。
  const fix = issue?.action || known?.action || (/部门 API」|连接管理/.test(text) ? { label: '打开连接管理', act: 'known:open-company-api' } : null);
  const tail = (Array.isArray(terminalTail) ? terminalTail : []).map(line => String(line || '').slice(0, 160)).filter(Boolean).slice(-5);
  const resend = !!(resendText && fix && fix.act === 'known:session-restart');
  if (resend) el._hubResendText = String(resendText);
  // 「终端输入框未能清空」（2026-11-30 热修）：除了「去后台」，再给一个「仍然发送」——用户看过终端、确认框里没东西或不在乎残留时一步照发。
  const forceSend = !!(forceSendWanted && sessionId && issue?.id === 'terminal-input-residual');
  const quick = resend && resendUncertain
    ? `<button type="button" class="hub-err-toast-btn primary" data-hub-err-act="${esc(fix.act)}">重启会话</button>`
      + '<button type="button" class="hub-err-toast-btn" data-hub-err-act="known:session-restart-resend">确认没收到，重启并重发</button>'
    : resend
    ? '<button type="button" class="hub-err-toast-btn primary" data-hub-err-act="known:session-restart-resend">重启会话并重发</button>'
      + `<button type="button" class="hub-err-toast-btn" data-hub-err-act="${esc(fix.act)}">只重启</button>`
    : fix ? `<button type="button" class="hub-err-toast-btn primary" data-hub-err-act="${esc(fix.act)}">${esc(fix.label)}</button>`
      + (forceSend ? '<button type="button" class="hub-err-toast-btn" data-hub-err-act="known:codeagent-force-send" title="终端框里若真有残留，会和这条一起发出">仍然发送</button>' : '')
      // 自动清了几批都没清干净（Issue #928，负责人 #1341）：给一个「清空并重启」——重启这位成员，终端换成新的、输入框必定是空的，对话记录保留。
      + (sessionId && issue?.id === 'terminal-input-residual' ? '<button type="button" class="hub-err-toast-btn" data-hub-err-act="known:session-restart" title="重启这个会话：终端换成新的，输入框里的残留一并清掉，对话记录保留">清空并重启</button>' : '') : '';
  const caution = resend && resendUncertain ? '<div class="hub-err-toast-note">这条可能已被 CLI 收下：先看对话里有没有它，没有再点「确认没收到，重启并重发」，否则会发两遍。</div>' : '';
  // 详情和一键反馈带上终端尾部，事后定位退出原因不用再找日志。
  const detailsText = tail.length ? `${text}\n终端最后几行：\n${tail.join('\n')}` : text;
  // 「问问 Hub」从这条提示取报错文字（contextOf 找最近的 data-hub-err-area）。
  el.dataset.hubErrArea = area || 'toast';
  el.dataset.hubErrTitle = clip(text.split(/\r?\n/)[0], 200);
  el.dataset.hubErrDetails = clip(detailsText, MAX_DETAILS);
  el.innerHTML = `<div class="hub-err-toast-row"><span class="hub-err-toast-text">${esc(text)}</span>`
    + quick
    + askHubButton('hub-err-toast-btn', undefined)
    + '<button type="button" class="hub-err-toast-btn" data-hub-err-toast="detail">详情</button>'
    + '<button type="button" class="hub-err-toast-btn" data-hub-err-toast="close" aria-label="关闭">×</button></div>'
    + caution
    // 终端尾部默认折叠（2026-11-24 提示大清理：提示本身只留一行），点开才看。
    + (tail.length ? `<details class="hub-err-toast-tail"><summary>终端最后几行（退出原因）</summary><pre>${esc(tail.join('\n'))}</pre></details>` : '');
  if (tail.length || resend) ms = Math.max(ms, 20000);
  let timer = null;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => { if (!el.classList.contains('expanded') && !el.classList.contains('pinned')) el.remove(); }, forceSend ? Math.max(ms, 20000) : ms); };
  el.addEventListener('mouseenter', () => clearTimeout(timer));
  el.addEventListener('mouseleave', arm);
  // 一键动作要跑一会儿（安装约 1 分钟），进度写在按钮上：按下就不再自动消失。
  // 用 pointerdown：点击本身由 install() 在 document 捕获阶段处理并停止冒泡，到不了这里的 click。
  el.addEventListener('pointerdown', event => {
    if (event.target.closest?.('[data-hub-err-act]')) { clearTimeout(timer); el.classList.add('pinned'); }
  });
  el.addEventListener('click', event => {
    const act = event.target.closest?.('[data-hub-err-toast]')?.dataset.hubErrToast;
    if (act === 'close') { clearTimeout(timer); el.remove(); }
    else if (act === 'detail') {
      clearTimeout(timer);
      el.classList.add('expanded');
      event.target.closest('[data-hub-err-toast]').remove();
      el.insertAdjacentHTML('beforeend', html({ area, title: issue?.title || known?.title || text.split(/\r?\n/)[0].slice(0, 80), cause: known ? known.cause : text, steps: known?.steps, details: detailsText }));
    }
  });
  doc.body.appendChild(el);
  arm();
  return el;
}

// ---- 已知问题的一键动作 ----
// 会话 id 只有字母数字和连字符；别的字符一律当作找不到，不拼进选择器。
function cssEscape(value) { return /^[\w-]+$/.test(String(value)) ? String(value) : '__invalid__'; }
// 只用报错自己的归属（会话里的卡片、带 sessionId 的轻提示）；没有归属时不猜当前会话，免得重启了别的正在干活的会话（Codex 复审 P2）。
function errorSessionId(button) {
  return button.closest?.('[data-session-id]')?.dataset.sessionId || '';
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(fn, ms, step = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(step); }
  return null;
}
// 「改用免费模型继续」正在跑的那一趟（同一时间只跑一趟）。
let freeModelRun = null;
// 「手动登录」（主进程 w3-login:manual，正在登录就先停掉重开）：不参与统一禁用、不 8 秒置灰，可反复点，再点换成新的一次等待（复审 Codex 已知限制）。
// 进度走共用的 w3-manual-login：真正打开前只说「正在打开登录页…」，浏览器 / Edge 窗口起来后再说去哪里登（复审 Codex P1-4）。
const w3ManualRuns = new WeakMap();
function runW3Manual(button, ipcRenderer) {
  if (!button.dataset.w3Label) button.dataset.w3Label = button.textContent;
  const label = button.dataset.w3Label;
  const say = text => { if (button.isConnected) button.textContent = text; };
  w3ManualRuns.get(button)?.dispose();
  const run = require('./w3-manual-login').manualLogin({ ipcRenderer, onStage: say, onDone: (_s, info) => {
    say(info.ok ? 'w3 已登录：点「重试」继续' : `w3 没有登录上：${info.text}`);
    const t = setTimeout(() => { if (w3ManualRuns.get(button) === run) { w3ManualRuns.delete(button); say(label); } }, 8000);
    t?.unref?.(); // 只为单测进程不被这 8 秒拖住；界面里无影响
  } });
  w3ManualRuns.set(button, run);
  button.disabled = false;
}
async function runKnownAction(act, button, { doc, win, ipcRenderer, closeOverlays }) {
  if (act === 'known:w3-manual') return runW3Manual(button, ipcRenderer);
  const label = button.textContent;
  const say = text => { if (button.isConnected) button.textContent = text; };
  const done = (text, ms = 2600) => {
    say(text);
    setTimeout(() => { if (button.isConnected) { button.textContent = label; button.disabled = false; } }, ms);
  };
  // 装好了就停在结果上（2026-12-02「绝不没有响应」）：不再过几秒变回「一键安装 / 一键升级」，免得用户再点一次又重跑几分钟。
  const settled = text => { say(text); button.disabled = true; };
  // 按钮下方挂进度条；进行中每秒刷新「已用 X 秒」。
  const progressHost = () => { const host = doc.createElement('div'); host.className = 'hub-error-dlp'; button.insertAdjacentElement('afterend', host); return host; };
  // 重试前先清掉上一次的失败原因和还没收起的进度条（复审 P1-2：进度条插在按钮后面，旧原因找不到、一次次叠起来）。
  const clearInstallLeftovers = () => {
    installNote(button, '');
    for (const old of Array.from(button.parentElement?.querySelectorAll?.('.hub-error-dlp') || [])) old.remove();
  };
  button.disabled = true;
  try {
    // 默认装 Hub 自管的运行环境（不改全局 npm）；「装到我的全局 npm」才按界面包要求配套装进用户自己的目录（2026-11-17）。
    if (act === 'known:dsh-repair' || act === 'known:dsh-repair-global') {
      const toGlobal = act === 'known:dsh-repair-global';
      clearInstallLeftovers();
      say(toGlobal ? '正在装进全局 npm…' : '正在安装（约 1 分钟）…');
      // r59：按钮下方挂统一进度条（Hub 自管安装走组件下载，有进度/速度/来源）。
      // 装进全局 npm 拿不到字节数，进度条显示 npm 当前在做哪一步和「已用 X 秒」（2026-12-02）。
      const host = progressHost();
      const unmount = require('./download-progress-view').mount(host, 'cli:dsh', { title: toGlobal ? '用 npm 装 DSH 到全局' : '安装 DSH 运行环境', ipcRenderer });
      let result;
      try { result = await ipcRenderer.invoke('cli-tools:install', toGlobal ? { id: 'dsh', repair: true, target: 'user-global' } : { id: 'dsh' }); }
      catch (error) { result = { ok: false, error: error && error.message ? error.message : String(error) }; }
      finally { setTimeout(() => { unmount(); host.remove(); }, 6500); }
      if (!result?.ok) return installFailed(button, result);
      installNote(button, '');
      return settled(await reopenAfterInstall(button, { doc, win, ipcRenderer }) || '已装好，请重新新建会话');
    }
    // 找不到 Claude Code / Codex（core/known-issues.js cli-missing）、千问 / Kimi 缺依赖（harness-missing）：装一份 Hub 自管的，不动用户已有的安装。
    if (/^known:cli-install:(claude|codex|qwen|kimi|zcode)$/.test(act)) {
      const id = act.split(':')[2];
      const name = { claude: 'Claude Code', codex: 'Codex', qwen: 'Qwen Code', kimi: 'Kimi Code', zcode: 'ZCode' }[id];
      clearInstallLeftovers();
      say('正在安装（约 1 分钟）…');
      const host = progressHost();
      const unmount = require('./download-progress-view').mount(host, 'cli:' + id, { title: '安装 ' + name, ipcRenderer });
      let result;
      try { result = await ipcRenderer.invoke('cli-tools:install', { id }); }
      catch (error) { result = { ok: false, error: error && error.message ? error.message : String(error) }; }
      finally { setTimeout(() => { unmount(); host.remove(); }, 6500); }
      if (!result?.ok) return installFailed(button, result);
      installNote(button, '');
      // 启动中心、建群面板里的安装状态跟着刷新（装好后「未安装」那一栏自动挪走）。
      if (id === 'qwen' || id === 'kimi' || id === 'zcode') { try { await win?.WorkspaceController?.loadModelCatalog?.(id === 'zcode' ? 'glm' : id); } catch { /* 刷新不了只是那边晚点更新 */ } }
      return settled(await reopenAfterInstall(button, { doc, win, ipcRenderer }) || '已装好，请重新创建会话或在会话上点「重启」');
    }
    if (act === 'known:open-acp-settings') {
      closeOverlays();
      require('./acp-settings').openAcpSettings({ document: doc, invoke: (...args) => ipcRenderer.invoke(...args) });
      return done(label, 0);
    }
    // 重启会话 / 换模型（core/error-humanize.js cli-exited、model-missing）：作用在报错所在的会话——
    // 卡片在会话里就用那个会话，轻提示没有归属时用正在看的那个会话的输入框。
    if (act === 'known:session-restart' || act === 'known:switch-model') {
      const sessionId = errorSessionId(button);
      if (!sessionId) return done('认不出是哪个会话出的错，请在那个会话上右键「重启」', 5000);
      if (act === 'known:switch-model') {
        const chip = doc.querySelector(`.floating-input-bar[data-session-id="${cssEscape(sessionId)}"] .composer-model`);
        if (!chip) return done('这个会话没有模型菜单', 4000);
        chip.click();
        return done(label, 0);
      }
      say('正在重启…');
      // 和右键「重启」同一条路（renderer/renderer.js restartSessionInPlace）：重启期间保持打开，聊天框照常挂回。
      const r = typeof win?.__hubRestartSessionInPlace === 'function' ? await win.__hubRestartSessionInPlace(sessionId) : await ipcRenderer.invoke('restart-session', sessionId);
      if (r && r.ok === false) throw new Error(r.message || r.error || '重启没有成功');
      // 修好了：轻提示里的这条报错已经过时，稍后收起（卡片里的保留，方便对照）。
      setTimeout(() => button.closest?.('#hub-err-toast')?.remove(), 1500);
      return done('已重启，可以重新发送', 5000);
    }
    // 重启会话并重发（2026-11-20）：重启 → 等 CLI 就绪（发送时 waitForCliReady，最多约 60 秒）→ 把这条原文再发一次。
    if (act === 'known:session-restart-resend') {
      const sessionId = errorSessionId(button);
      const text = button.closest?.('#hub-err-toast')?._hubResendText || '';
      if (!sessionId || !text) return done('认不出要重发哪条消息，请重启后手动发送（原文在输入框里）', 5000);
      say('正在重启…');
      const r = typeof win?.__hubRestartSessionInPlace === 'function' ? await win.__hubRestartSessionInPlace(sessionId) : await ipcRenderer.invoke('restart-session', sessionId);
      // CLI 启动就退出、还没拿到原生会话 ID 时，Hub 现有的重启策略不允许原地重启（没有可恢复的记录）：照实说下一步。
      if (r && r.ok === false && r.error === 'native-session-id-missing') throw new Error('这个会话的 CLI 一启动就退出了，还没有对话记录，不能原地重启；请新建会话再发（原文在输入框）');
      if (r && r.ok === false) throw new Error(r.message || r.error || '重启没有成功');
      say('已重启，等就绪后重发…');
      const sent = await ipcRenderer.invoke('session:send-prompt', { sessionId, text, clientSubmissionId: require('node:crypto').randomUUID(), waitForCliReady: true, resumeLease: 'user-resend' });
      if (!sent || (sent.ok === false && !sent.unconfirmed)) throw new Error(`已重启，但重发没成功：${sent?.message || sent?.error || '原因不明'}。原文还在输入框，可以直接再发`);
      try { win?.__hubClearFloatingDraftIf?.(sessionId, text); } catch { /* 清不掉只是输入框里多留一份原文 */ }
      setTimeout(() => button.closest?.('#hub-err-toast')?.remove(), 1500);
      return done(sent.unconfirmed ? '已重发，送达待确认' : '已重启并重发', 5000);
    }
    // 仍然发送（2026-11-30 热修）：这个会话 15 秒内的发送不再因「输入框未能清空」拦下，再把原文发一次。
    if (act === 'known:codeagent-force-send') {
      const sessionId = errorSessionId(button);
      if (!sessionId || typeof win?.__hubForceSendFloating !== 'function') return done('原文在输入框里，请手动再发', 5000);
      say('正在发送…');
      const allowed = await ipcRenderer.invoke('codeagent:input-force-once', { sessionId });
      if (!allowed || allowed.ok === false) throw new Error(allowed?.message || '没能放行这次发送');
      if (!win.__hubForceSendFloating(sessionId)) return done('原文在输入框里，请手动再发', 5000);
      setTimeout(() => button.closest?.('#hub-err-toast')?.remove(), 600);
      return done('已发送', 3000);
    }
    // 去后台（2026-11-21）：终端输入框里留着字、消息发不出去时，切到报错所属会话的后台终端（renderer.js __hubOpenBackstage）。
    if (act === 'known:open-backstage') {
      const sessionId = errorSessionId(button);
      if (!sessionId) return done('认不出是哪个会话，请点顶栏右侧的「后台」', 5000);
      closeOverlays();
      const r = typeof win?.__hubOpenBackstage === 'function' ? await win.__hubOpenBackstage(sessionId) : null;
      if (!r || r.ok === false) return done('没切过去，请点顶栏右侧的「后台」', 5000);
      setTimeout(() => button.closest?.('#hub-err-toast')?.remove(), 600);
      return done(label, 0);
    }
    if (act === 'known:open-proxy-settings') { await require('electron').shell.openExternal('ms-settings:network-proxy'); return done(label, 0); }
    // CodeAgent 账号没有模型权限（core/known-issues.js codeagent-no-model 等，m34 第 3 项）：就地落到免费模型并接着做——
    // 启动中心里自动用 Claude Code（免费模型）重新创建；助理问答里切线路后自动重问；别处打开启动中心并选好 Claude Code。
    if (act === 'known:use-free-model') {
      const free = require('./use-free-model');
      const toast = text => { if (typeof win?.showToast === 'function') win.showToast(text, 'info'); };
      // 同一时间只跑一趟：领取加安装要一两分钟，期间页面重画出的新按钮再点，只跟着显示进度，不再发起第二趟，也不会把问题重问两遍。
      if (freeModelRun) {
        say('正在接免费模型（上一次点击还在进行）…');
        const prev = await freeModelRun;
        return prev && prev.ok ? settled('已改用免费模型') : done(label, 0);
      }
      const inLaunch = !!button.closest('#new-session-error');
      const turn = button.closest('.ca-turn') || null; // 助理问答里这一问的回答（报错条和已知解法都在里面）
      const where = turn || button.closest('#company-assistant-page, #company-ppt-page') ? 'assistant' : 'session';
      const chatId = free.chatIdOf(turn); // 记问题 id，不记节点：页面重画后照样能找到这一问的「重问」
      const claimUi = require('./api-gateway-claim');
      button.parentElement?.querySelector?.('.hub-free-model-fail')?.remove();
      let r;
      // data-free-prefer="dsh"（CodeAgent 会话无权限的入口）：外壳按免费线推荐外壳（launch-free-shell-hint.js FREE_LINE_PREFERRED）选，不写死。
      freeModelRun = free.useFreeModel({ ipcRenderer, where, claimAvailable: claimUi.claimAvailable(), onStep: say, preferDsh: button.dataset.freePrefer === 'dsh' });
      try { r = await freeModelRun; } finally { freeModelRun = null; }
      if (!r.ok) {
        if (r.code === 'no-claim' && typeof win?.__companyApiOpen === 'function') { closeOverlays(); await win.__companyApiOpen('claude'); return done(label, 0); }
        // 失败：按钮立刻恢复可点（就是「重试」），旁边留一行原因和下一步按钮，不把长句塞进按钮、也不过几秒就抹掉。
        if (!button.isConnected) { toast(r.error); return; }
        const line = doc.createElement('div');
        line.className = 'hub-free-model-fail';
        line.setAttribute('role', 'status');
        line.innerHTML = free.failureHtml(r, esc);
        button.insertAdjacentElement('afterend', line);
        say('重试'); button.disabled = false; return;
      }
      if (where === 'assistant') {
        if (free.retryAssistant({ doc, chatId })) return settled('已改用免费模型，正在重问…');
        return settled('已改用免费模型，可以提问了');
      }
      if (!inLaunch) {
        const next = await free.continueInLaunch({ doc, controller: win?.WorkspaceController, wait: waitFor, submitToo: false, ...(r.kind ? { kind: r.kind } : {}) });
        toast(next.reason);
        return settled(next.reason);
      }
      // 启动中心里接着创建（用户本来就是点了「创建会话」才看到这张卡）；重开启动中心会清掉这张卡，结论用小提示给出。
      const next = await free.continueInLaunch({ doc, controller: win?.WorkspaceController, wait: waitFor, ...(r.kind ? { kind: r.kind } : {}) });
      toast(next.reason);
      return settled(next.reason);
    }
    if (act === 'known:open-free-site') { require('./api-gateway-claim').openSite(); return done('已打开网站', 3000); }
    if (act === 'known:switch-claude-proxy') {
      installNote(button, '');
      say('正在检查公司模型是否可用…');
      const current = await ipcRenderer.invoke('company-api:get').catch(() => null);
      const claudeCfg = current?.providers?.claude;
      const keepExistingGateway = claudeCfg?.backend === 'proxy' && claudeCfg?.upstream === 'gateway';
      let pState = current?.proxy || null;
      if (!keepExistingGateway) {
        const saved = await ipcRenderer.invoke('company-api:save', { kind: 'claude', backend: 'proxy' }).catch(error => ({ ok: false, error: error.message }));
        if (!saved || saved.ok === false) return done('切换失败：' + ((saved && saved.error) || '未知原因'), 6000);
        pState = saved.proxy;
      }
      // Wait briefly if proxy is starting; if this PC has neither CodeAgent nor an archived signer suite, revert cleanly.
      const deadline = Date.now() + 12000;
      const isPendingState = s => !s || s.state === 'starting' || s.state === 'stopped' || (s.state === 'not-ready' && (!s.code || s.code === 'INITIALIZING'));
      while (isPendingState(pState) && Date.now() < deadline) {
        await sleep(1000);
        const polled = await ipcRenderer.invoke('company-proxy:status').catch(() => null);
        if (polled?.proxy) pState = polled.proxy;
      }
      if (pState && (pState.state === 'failed' || (pState.state === 'not-ready' && pState.code && pState.code !== 'INITIALIZING'))) {
        if (!keepExistingGateway && (claudeCfg?.backend === 'api' || claudeCfg?.backend === 'local')) {
          await ipcRenderer.invoke('company-api:save', { kind: 'claude', backend: 'own' }).catch(() => {});
        }
        return done('公司模型当前也未就绪：可点「改用免费模型继续」或先登录一次 CodeAgent', 8000);
      }
      if (!pState || pState.state !== 'running') {
        installNote(button, '配置已保存，公司模型仍在启动');
        say('重新检查');
        button.disabled = false;
        return;
      }
      const tools = await ipcRenderer.invoke('cli-tools:state').catch(() => null);
      if (tools && tools.available && !(tools.installed && tools.installed.claude)) {
        say('正在安装 Claude Code…');
        const inst = await ipcRenderer.invoke('cli-tools:install', { id: 'claude' }).catch(error => ({ ok: false, error: error.message }));
        if (!inst || inst.ok === false) return done('Claude Code 仍未装上：' + String(inst?.error || '请检查公司网络后重试').slice(0, 100), 10000);
      }
      installNote(button, '');
      closeOverlays();
      if (win?.WorkspaceController && typeof win.WorkspaceController.openNewSessionModal === 'function') {
        win.WorkspaceController.openNewSessionModal({ kind: 'claude' });
      }
      return settled('已切到 Claude Code（公司模型）');
    }
    if (act === 'known:w3-login') {
      say('正在打开…');
      const r = await ipcRenderer.invoke('w3-login:login').catch(error => ({ state: 'error', reason: error.message }));
      const failed = r && (r.ok === false || r.state === 'error');
      return done(failed ? 'w3 登录窗口没打开：' + (r.reason || r.error || '未知原因') : '已打开：登录后点「重试」', 8000);
    }
    // 「手动登录」见 runW3Manual（不走这里的统一禁用）。
    // CodeAgent 账号没有可用模型（core/known-issues.js codeagent-no-model）：打开「自有 API」，接部门网关或自己的接口。
    if (act === 'known:open-company-api') {
      if (typeof win?.__companyApiOpen !== 'function') return done('请到 Token 页「部门 API」接部门 API 网关或自己的接口', 6000);
      closeOverlays(); await win.__companyApiOpen('claude'); return done(label, 0);
    }
    if (act === 'known:open-accounts') {
      const toDept = !!(button?.closest?.('.hub-free-model-fail') || /组件|安装/.test(label));
      closeOverlays();
      void (doc.defaultView && doc.defaultView.__hubTokenOpen ? doc.defaultView.__hubTokenOpen(toDept ? 'dept' : 'codeagent') : doc.getElementById('btn-rail-accounts')?.click());
      return done(label, 0);
    }
    if (act === 'known:welink-login') {
      closeOverlays();
      if (!doc.body.classList.contains('company-assistant-page-open')) doc.getElementById('btn-company-assistant')?.click();
      const login = await waitFor(() => doc.querySelector('[data-ca="login"]'), 6000);
      if (login) login.click();
      return done(login ? '已打开扫码' : '请在助理页点「扫码登录」', 3000);
    }
    if (act === 'known:codeagent-install') {
      closeOverlays();
      require('./codeagent-setup').createCodeAgentSetup({ document: doc, ipcRenderer }).showGuide();
      return done(label, 0);
    }
    // 决策 6-A：免费模型安装 Claude Code 失败时在报错行就地重试安装 Claude Code，不再误踢去 CodeAgent 账号页。
    if (act === 'known:install-claude') {
      say('正在安装 Claude Code…');
      const onState = (_ev, s) => {
        let line = '';
        try { line = require('./onboarding').toolLine(s && s.tools && s.tools.claude); } catch { line = ''; }
        if (line) say(line);
      };
      ipcRenderer.on?.('cli-tools:state', onState);
      const r = await ipcRenderer.invoke('cli-tools:install', { id: 'claude' })
        .catch(error => ({ ok: false, error: error.message }))
        .finally(() => { ipcRenderer.removeListener?.('cli-tools:state', onState); });
      if (r && r.ok !== false) return settled('Claude Code 已装好，请点「重试」继续');
      return done('Claude Code 仍未装上：' + String(r?.error || '请检查公司网络后重试').slice(0, 100), 10000);
    }
    // 一键安装 / 升级（2026-11-16，core/codeagent-install.js；Codex P1-4：复用 runOneClick 等到真正终态再退订，
    // 装好后强制刷新 codeagentPref 缓存，避免助理/启动中心继续沿用「未安装」旧缓存）。
    if (act === 'known:codeagent-upgrade' || act === 'known:codeagent-oneclick') {
      const caMod = require('./codeagent-install-client');
      const client = caMod.sharedClient(ipcRenderer);
      // 进度写在按钮下方的进度条里（完整一句话 + 已用时间；官方页下载时有百分比），按钮只写「进行中…」。
      const view = require('./download-progress-view');
      const host = progressHost(), t0 = Date.now();
      let last = { phase: 'installing', message: '正在启动…' };
      const draw = () => {
        if (!host.isConnected) return;
        const phase = last.phase === 'downloading' ? 'downloading' : last.phase === 'verifying' ? 'verifying' : 'installing';
        host.innerHTML = view.html({ ...last, phase, startedAt: t0 }, { title: 'CodeAgent 一键安装 / 升级' });
      };
      const tick = setInterval(draw, 1000);
      say('进行中…'); draw();
      const r = await new Promise(resolve => {
        caMod.runOneClick(client, {
          onMessage: (msg, st) => { last = { ...(st || last), message: msg }; draw(); },
          onWaiting: msg => { last = { phase: 'downloading', message: msg }; draw(); },
          onSettled: res => resolve(res),
        });
      }).finally(() => { clearInterval(tick); host.remove(); });
      if (r && r.phase === 'error' && r.downloadPage && r.code !== 'CA_INSTALL_UAC') {
        const opened = await client.openOfficial();
        return done((opened && opened.ok ? '没成功，已打开官方下载页手动下载：' : '没成功：') + (r.error || r.message || ''), 12000);
      }
      if (r && r.phase === 'done') {
        try { await require('./codeagent-preference').refresh(ipcRenderer, { force: true }); } catch {}
        return settled(r.message || '已完成');
      }
      return done((r && r.message) || '已结束', 10000);
    }
    // CodeAgent 账号用不了（core/known-issues.js codeagent-account-unusable）：打开个人账号的 W3 登录窗口。
    if (act === 'known:codeagent-personal-login') {
      const r = await ipcRenderer.invoke('codeagent-pool:personal-login');
      if (r && r.ok === false) throw new Error(r.error || '登录窗口没能打开');
      return done('已打开登录窗口：登录成功后点「重新启动模型通道」', 10000);
    }
    if (act === 'known:proxy-restart') {
      say('正在重新启动…');
      const r = await ipcRenderer.invoke('company-proxy:restart').catch(error => ({ ok: false, error: error.message }));
      return done(r && r.ok ? '已重新启动' : '重启失败：' + ((r && r.error) || '未知原因'), 5000);
    }
    if (act === 'known:proxy-wait') {
      const end = Date.now() + 90000;
      while (Date.now() < end) {
        // 卡片已不在页面上（关了启动中心、换了错误）：不再轮询，更不能在后台替用户点「创建会话」（审查 1080e509 P2-2）。
        if (!button.isConnected) return;
        const r = await ipcRenderer.invoke('company-proxy:status').catch(() => null);
        const state = r && r.proxy && r.proxy.state;
        if (state === 'running') {
          const submit = button.closest('#new-session-error') ? doc.getElementById('new-session-submit') : null;
          if (submit && !submit.disabled) { submit.click(); return done('已就绪，正在重试', 2000); }
          return done('已就绪，可以重试了', 5000);
        }
        if (state === 'failed') return done('反代没能启动，点「问问 Agent」看原因', 6000);
        if (state === 'stopped' || state === 'draining') return done('模型通道已停下：到「Token 页」点「重新启动模型通道」', 10000);
        // 初始化已经以真失败落定（账号没模型、崩溃等，code 不是 INITIALIZING）：再等也不会好，当场说原因，不空等 90 秒。
        const code = r && r.proxy && r.proxy.code;
        if (state === 'not-ready' && code && code !== 'INITIALIZING') return done('没准备好：' + String((r.proxy.message || code)).slice(0, 80), 10000);
        say(`等待反代就绪…（还剩 ${Math.max(0, Math.round((end - Date.now()) / 1000))} 秒）`);
        await sleep(2000);
      }
      return done('等了 90 秒还没就绪：可以点「问问 Agent」看原因，或到「Token 页」重新启动模型通道', 10000);
    }
    if (act === 'known:update-check' || act === 'known:update-redownload') {
      say('正在检查…');
      await ipcRenderer.invoke('app-update:check');
      if (act === 'known:update-redownload') {
        const state = await ipcRenderer.invoke('app-update:get-state').catch(() => null);
        if (state && state.phase === 'available') { say('正在重新下载…'); await ipcRenderer.invoke('app-update:download'); }
      }
      return done(label, 0);
    }
    return done(label, 0);
  } catch (error) {
    return done('没做成：' + (error && error.message ? error.message : error), 5000);
  }
}

// 一键安装的结论写在按钮旁边一行常驻文字里（按钮本身变「重试」），不会过几秒被盖掉（审查 P1-1）。
// 按钮旁可能先插着进度条，旧原因不一定紧挨按钮：在同一父容器里找，只留一条（复审 P1-2）。
function installNote(button, text) {
  const notes = Array.from(button.parentElement?.querySelectorAll?.('.hub-known-status') || []);
  let note = notes.shift() || null;
  for (const extra of notes) extra.remove();
  if (!text) { note?.remove(); return null; }
  if (!note) {
    note = button.ownerDocument.createElement('span');
    note.className = 'hub-known-status';
    note.setAttribute('role', 'status');
    button.insertAdjacentElement('afterend', note);
  }
  note.textContent = text;
  return note;
}
function installFailed(button, result) {
  installNote(button, result?.cancelled ? '已取消安装，可点「重试」继续' : '没装成：' + installFailureText(result?.error));
  if (button.isConnected) { button.textContent = '重试'; button.disabled = false; }
}
// 装好后接着把刚才失败的那一步做完（审查 P1-1「装好自动重开」）：建群弹窗点「重试开群」、新建会话页点「创建会话」、
// 会话里的报错就地重启这个会话。认不出在哪儿时返回 null，按钮上写下一步该点什么。
async function reopenAfterInstall(button, { doc, win, ipcRenderer }) {
  if (!button.isConnected) return null;
  if (button.closest?.('.mcm-error')) {
    const create = doc.querySelector('.mcm-create');
    if (create && !create.disabled) { create.click(); return '已装好，正在重试开群'; }
  }
  if (button.closest?.('#new-session-error')) {
    const submit = doc.getElementById('new-session-submit');
    if (submit && !submit.disabled) { submit.click(); return '已装好，正在重新创建会话'; }
  }
  // 群里「+ 成员」加 Kimi / 千问失败的横幅：装好后请用户重新点一次（加成员要重新选种类，不替用户点）。
  if (button.closest?.('.mr-gc-soft-alert-msg')) return '已装好，请重新点「+ 成员」';
  const sessionId = errorSessionId(button);
  if (sessionId) {
    const r = typeof win?.__hubRestartSessionInPlace === 'function' ? await win.__hubRestartSessionInPlace(sessionId) : await ipcRenderer.invoke('restart-session', sessionId);
    if (!r || r.ok !== false) return '已装好，已重启这个会话';
  }
  return null;
}

// 一键安装失败的原因：网络类报错说成「连不上公司内源」，其余截短原话（不把整段 npm 日志甩给用户）。
function installFailureText(error) {
  const text = String(error || '').replace(/\s+/g, ' ').trim();
  if (!text) return '原因不明，请点「重试」';
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|getaddrinfo|network|socket hang up|timed? ?out|超时|连不上|无法连接/i.test(text)) return '连不上公司内源，请检查网络或代理后点「重试」';
  if (/ENOSPC|空间不足|disk full/i.test(text)) return '磁盘空间不够，清出一些空间后点「重试」';
  return text.length > 120 ? text.slice(0, 120) + '…' : text;
}

// ---- 安装：全局接口 + 点击委托 ----
function askHubQuestion(ctx = {}) {
  return require('./help-ask-ui').errorQuestion({ ...ctx, areaLabel: ctx.area ? areaLabel(ctx.area) : '' });
}
function contextOf(button, sessionKind) {
  const host = button.closest('[data-hub-err-area]');
  if (!host) return {};
  const d = host.dataset;
  const sessionId = button.closest('.turn-card')?.dataset.sessionId || '';
  let kind = '';
  try { kind = sessionId && typeof sessionKind === 'function' ? sessionKind(sessionId) || '' : ''; } catch {}
  return { area: d.hubErrArea || '', title: d.hubErrTitle || '', symptom: d.hubErrSymptom || '', details: d.hubErrDetails || '', sessionKind: kind };
}

function paintAvailability(root, state) {
  for (const btn of root.querySelectorAll('[data-hub-err-assist="ask"]')) {
    btn.disabled = !state.ok;
    btn.title = state.ok ? '开一个 Agent 会话，把这个报错发给它帮你排查' : state.reason;
  }
}

function install({ document: doc, window: win, ipcRenderer, sessionKind = null }) {
  if (win.HubErrorCard && win.HubAssist) return win.HubAssist;
  const closeOverlays = () => {
    for (const dialog of doc.querySelectorAll('dialog[open].hub-dialog, dialog[open].app-update-dialog:not(.hub-feedback-dialog)')) { try { dialog.close(); } catch {} }
    // 新建会话面板里的报错：先收起面板，再切到排查会话（launch-center 自己的关闭会同步遮罩等状态）。
    const menu = doc.getElementById('new-session-menu');
    if (menu && menu.style.display !== 'none') { try { (win.LaunchCenter?.close || win.WorkspaceController?.closeNewSessionModal)?.(); } catch {} }
  };
  const assist = createHubAssist({
    invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
    createSession: (kind, options) => win.WorkspaceController.createSession(kind, options),
    selectSession: id => { if (typeof win.selectSession === 'function') void win.selectSession(id); },
    closeOverlays,
    openFeedback: () => (win.__hubFeedback?.open ? prefill => win.__hubFeedback.open(prefill) : null),
    notify: (message, level) => (typeof win.showToast === 'function' ? win.showToast(message, level) : showErrorToast(doc, message)),
  });
  // 问问 Hub 面板是右侧抽屉：先收起挡在上面的模态弹窗，再带着报错提问。
  const askHub = ctx => {
    const helpAsk = win.__hubHelpAsk;
    if (!helpAsk || typeof helpAsk.ask !== 'function') return { ok: false, reason: '这个版本没有问问 Hub' };
    closeOverlays();
    return helpAsk.ask(askHubQuestion(ctx));
  };
  win.HubErrorCard = { html, assistHtml, knownHtml, showErrorToast: (message, options) => showErrorToast(doc, message, options) };
  win.HubAssist = assist;

  doc.addEventListener('click', event => {
    const copy = event.target.closest?.('[data-hub-err-copy]');
    if (copy) {
      const pre = copy.closest('.hub-err-details')?.querySelector('pre');
      try { require('electron').clipboard.writeText(pre ? pre.textContent : ''); copy.textContent = '已复制'; } catch { copy.textContent = '复制失败'; }
      setTimeout(() => { copy.textContent = '复制'; }, 1600);
      return;
    }
    const knownBtn = event.target.closest?.('[data-hub-err-act^="known:"]');
    if (knownBtn) {
      event.preventDefault(); event.stopPropagation();
      // 「一键反馈（带日志）」：认不出对症动作的报错的主按钮，和求助区的「一键反馈」同一条路。
      if (knownBtn.dataset.hubErrAct === 'known:feedback') { if (!knownBtn.disabled) assist.feedback(contextOf(knownBtn, sessionKind)); return; }
      if (!knownBtn.disabled) void runKnownAction(knownBtn.dataset.hubErrAct, knownBtn, { doc, win, ipcRenderer, closeOverlays });
      return;
    }
    const button = event.target.closest?.('[data-hub-err-assist]');
    if (!button || button.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    const ctx = contextOf(button, sessionKind);
    if (button.dataset.hubErrAssist === 'feedback') { assist.feedback(ctx); return; }
    if (button.dataset.hubErrAssist === 'ask-hub') { askHub(ctx); return; }
    button.disabled = true;
    const label = button.textContent;
    button.textContent = '正在打开…';
    Promise.resolve(assist.askAgent(ctx)).finally(() => { if (button.isConnected) { button.disabled = false; button.textContent = label; } });
  }, true);
  // 悬停或聚焦到报错时才确认一次哪些 Agent 可用（缓存 1 分钟），没有可用的就把「问问 Agent」置灰并说明原因。
  const onEnter = event => {
    const host = event.target.closest?.('.hub-err-card, .hub-err-assist-host, [data-hub-err-area]');
    if (!host) return;
    void assist.refreshAvailability().then(state => paintAvailability(host, { ok: state.ok, reason: state.reason }));
  };
  doc.addEventListener('pointerover', onEnter, true);
  doc.addEventListener('focusin', onEnter, true);
  // 排查会话顶栏的「把排查结果反馈给维护人」。
  const mountFeedback = () => { try { require('./troubleshoot-feedback').mountTroubleshootFeedback(win); } catch (error) { console.warn('[troubleshoot-feedback] 未加载：', error && error.message); } };
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', mountFeedback, { once: true }); else mountFeedback();
  return assist;
}

module.exports = { html, assistHtml, knownHtml, noticeAssist, createHubAssist, askHubQuestion, buildPrompt, troubleshootManualPath, CONCLUSION_FORMAT, showErrorToast, install, areaLabel, AREA_LABELS, runKnownAction, installFailureText, reopenAfterInstall };
