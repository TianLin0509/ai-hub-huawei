'use strict';
// 群聊 CLI ready 判定（2026-05-03 maintainer精测重构）
//
// 抽离动机：原 cli-ready 判定逻辑内联在 main.js 中，但本质是群聊专属功能
//   （非群聊会话不需要"启动期检测"），混在 main.js 里跟其他 IPC/启动逻辑纠缠。
//   独立模块后 main.js 只管 IPC 转发 + sessionManager 桥接。
//
// 判定模型（双门 + monotonic guard）：
//   - 必要条件 1：PTY buffer 末尾含 kind 对应的 marker 字符串
//     （Claude Code 输入框就绪后才出现的状态栏字串如 'shift+tab'）
//   - 必要条件 2：PTY buffer 总长 ≥ MIN_BUF_LEN，且连续 STABLE_MS 无新增
//     （TUI 屏幕真稳定，OAuth/初始化已完成）
//   - 一旦判 true → 加入 onceTrue Set 永久锁，防 PTY 心跳/光标重绘触发回退
//
// Historical 3-Claude debug design notes were removed during slimdown.

// kind → marker 字符串数组。空数组表示 "无 marker，仅靠 buffer 静默兜底"。
const MARKERS = {
  // Claude Code TUI 输入框就绪后状态栏稳定含 'shift+tab to cycle' 字符串
  // Newer Claude-family TUI can render
  // "? for shortcuts" without the old shift+tab footer in the ring buffer.
  // 2.1.28x 的底栏是 "manual mode on · ← for agents" / "bypass permissions on"，
  // 空输入框占位是 `Try "how does <filepath> work?"`（2026-09-25 真机截图）。
  claude: ['shift+tab', '? for shortcuts', 'bypass permissions', 'Try "', 'mode on', 'for agents'],
  // Native agy 1.3.3 redraw after dismissing onboarding: full empty input frame.
  // The footer alone also exists behind a modal and cannot prove readiness.
  gemini: [/(?:^|\n)[─━]{5,}\n>\s*\n[─━]{5,}\n\? for shortcuts/],
  // Do not use model ids such as "gpt-5.6-sol" here: the PowerShell launch
  // command itself contains "--model gpt-5.6-sol", which can falsely mark Codex
  // ready before the TUI input box exists.
  // 0.153 新会话的底栏不再有 "Context N% left"（首轮之后才出现），输入行是
  // `› <占位建议>`。选项菜单也用 `› 1. …`，所以提示符后面跟「数字.」的不算。
  // 0.159.3 may position the first input row with cursor moves and no LF.
  // This native placeholder survives ConPTY stripping; launch args never contain it.
  codex: ['Context ', 'Ask Codex to do anything', /(?:^|\n)\s*›\s+(?!\d+\.\s)\S/],
  deepseek: ['shift+tab', '? for shortcuts', 'bypass permissions', 'Try "edit'],
  // Kimi Code 官方 TUI 状态栏稳定显示小写 `context:`。不能设为强 marker：
  // 未登录启动也会短暂渲染状态栏，随后才显示 OAuth login expired。
  kimi: ['context:'],
  // Qwen Code 0.29.6（2026-12-08 真机读屏）：底栏「➜ <目录> · <模型>」各档都有，输入框占位「输入您的消息 / Type your message」。
  qwen: [/➜\s+[^\n·]+·\s*\S/, '输入您的消息', 'Type your message'],
  // ZCode 0.18.4（2026-12-12 真机读屏）：底栏「◈ <线路>/<模型> ─ ◉ <模式>」，输入框就绪后才出现。
  glm: [/◈\s*\S+\/\S+\s*─\s*◉\s*[a-z]+/],
  // 公司 Code Agent（opentui 界面，2026-10-08 公司实测录屏）：空闲输入框占位 "Anything I can assist you with?"，
  // 底栏 "Bypass (Cycle shift+tab) | <模型>"。保留 Claude 的标记，测试替身跑的是真 Claude 界面。
  codeagent: ['Anything I can assist you with', 'Cycle shift+tab', 'shift+tab', '? for shortcuts', 'bypass permissions', 'Try "', 'mode on', 'for agents'],
};

// 启动时的选择框（模型迁移提示、更新提示……）会把第一条粘贴吞掉，随后的回车还会
// 替用户选中默认项（2026-09-25 真机：GPT-5.5 退役提示被回车选成「换新模型」）。
// Claude 的 Chrome 扩展提示结尾是 "Enter to confirm · Esc to keep browser tools off"，
// 不是 "Esc to cancel"（2026-09-25 真机），所以只认前半句的固定结构。
const CHOICE_DIALOG_BLOCKERS = [/press enter to confirm/i, /Use ↑\/↓ to move/i, /Enter to confirm\s*[·|]\s*Esc to\b/i];

// Code Agent 的选择框底栏是 "Select ↑ ↓ | Confirm Enter | 退出 Esc"；未带 --disable-update 时启动即弹「版本更新提醒」。
// agy 1.3.3 first-run onboarding (color scheme, then Terms & data use). Answering it
// is the user's choice; Hub must report it instead of waiting for an input frame.
const AGY_DIALOG_BLOCKERS = [/Choose your color scheme/i, /Terms of Service & Data Use/i];

const CODEAGENT_DIALOG_BLOCKERS = [/版本更新提醒/, /Quick safety check/i, /Confirm Enter\s*\|/i];

// CodeAgent 顶部公告横幅（2026-11-28 黄区实录：「★ 公告 ｜ 📢📢 预告同步：CodeAgent 桌面版正在最后打磨中， Close(Alt+X)」）。
// 横幅文字在一行里滚动、不停重画，终端尾部和整屏文字一直在变，「画面稳定」永远等不到，输入框早已就绪也判成未就绪。
// 它不挡输入：稳定判断时把它当成可忽略的一行，不去按 Alt+X 关它（那是用户界面上的操作）。
const CODEAGENT_ANNOUNCEMENT = /★\s*公告|Close\(Alt\+X\)/;
// 整屏文字（逐行）里去掉公告横幅那一行，供「画面是否稳定」比较。
function withoutAnnouncement(lines) {
  return (Array.isArray(lines) ? lines : String(lines || '').split(/\r?\n/)).filter(line => !CODEAGENT_ANNOUNCEMENT.test(line));
}
// 原始 PTY 字节流里去掉「公告横幅那一行」的重画（只剔这一行，其余输出照常参与稳定判断）。
// 横幅行号：找公告字样（含滚动残片里常见的 📢 / 预告同步）前面最近一次光标定位 ESC[行;列H（同一行内、400 字以内），取最后一次命中的行。
// 认不出行号就原样返回——宁可照旧判未就绪，也不放过横幅之外的真实输出（Codex 审查 P1：只比输入框附近会漏掉之后的 MCP 连接输出）。
const ANNOUNCEMENT_PIECE = /★\s*公告|Close\(Alt\+X\)|📢|预告同步/g;
const ANNOUNCEMENT_PIECE_ONE = new RegExp(ANNOUNCEMENT_PIECE.source); // 非全局版：只判有无，不带 lastIndex 状态
const hasAnnouncementPiece = text => ANNOUNCEMENT_PIECE_ONE.test(text);
function bannerRow(raw) {
  let row = null;
  // 新建正则：全局正则的 lastIndex 会被 matchAll 继承，曾让首个命中被跳过（Antigravity 审查阻断 1）。
  for (const hit of raw.matchAll(new RegExp(ANNOUNCEMENT_PIECE.source, 'g'))) {
    const before = raw.slice(Math.max(0, hit.index - 400), hit.index);
    const moves = [...before.matchAll(/\x1b\[(\d*)(?:;\d*)?[Hf]/g)];
    const last = moves.at(-1);
    if (!last || /\n/.test(before.slice(last.index))) continue;
    row = last[1] || '1';
  }
  return row;
}
// 一段写入去掉颜色 / 清行后的可见文字，空白压成一个空格。
const visibleText = segment => segment.replace(/\x1b\[\d*C/g, ' ').replace(/\x1b\[[0-9;:]*[A-Za-z]/g, '').replace(/\s+/g, ' ').trim();
// 终端里占两格的字（中日韩、全角标点、emoji），按列还原横幅那一行时用。
const WIDE_CHAR = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/;
const charWidth = ch => (WIDE_CHAR.test(ch) || ch.codePointAt(0) >= 0x1F300 ? 2 : 1);
// 整屏清掉或切换屏幕：之后横幅那一行从空白重新算。
const SCREEN_RESET = /\x1b\[[23]J|\x1b\[\?(?:1049|1047|47)[hl]|\x1bc/;
// 两帧横幅是否是同一段文字滚动了几格：后一帧里取几段 8 个字，有一段在前一帧里出现过就算。
function scrolledFrom(next, prev) {
  if (!next || !prev || next.length < 12) return false;
  const chars = [...next];
  for (const at of [2, Math.floor(chars.length / 2) - 4, chars.length - 10]) {
    const chunk = chars.slice(Math.max(0, at), Math.max(0, at) + 8).join('');
    if (chunk.trim().length >= 6 && prev.includes(chunk)) return true;
  }
  return false;
}
// 2026-11-30 黄区、绿区实录（两区同时，黄区 10:53 首例，之后 60 秒就绪检查全部超时）：公告换成长文
// 「📢📢 预告同步：CodeAgent 桌面版以任务为中心构建……敬请期待~」后改成逐字重画——每个字前面各有一次
// 光标定位（ESC[1;62H面 ESC[1;64H持 …），每秒约 6 帧、1 万多字符；「★ 公告」「Close(Alt+X)」只在启动时画一次，
// 几秒后就出了最近 5 万字符。原来只在最近 5 万字符里找公告标记、只认能整段对上公告原文的写入，两头都落空，
// 画面永远「不稳定」，60 秒判 cli-not-ready，新开的 CodeAgent 会话一条都发不出去。
// 现在：在整段缓冲里找公告和横幅行号；按列把横幅那一行逐帧还原成整行文字，带公告标记的帧、以及由它滚动
// 出来的后续帧算横幅帧。只在横幅帧里剔除：单独定位写的一个字、对得上此前横幅帧文字的写入、从滚动区右边缘新露出来的半截词。
// 同一行被真实输出复用（清行、清屏后写 Connecting MCP、逐字状态）时，那一帧既无公告标记、也接不上前一帧，照常保留。
function stripAnnouncementWrites(raw) {
  raw = String(raw || '');
  if (!hasAnnouncementPiece(raw)) return raw;
  const row = bannerRow(raw);
  if (!row) return raw;
  // 横幅那一行上的每一段写入（定位到该行之后、直到下一个非颜色 / 非清行 / 非右移的控制序列为止）；第 1 行也认省略行号的 ESC[H、ESC[;列H。
  const rowPart = row === '1' ? '1?' : row;
  const write = new RegExp(`\\x1b\\[${rowPart}(?:;(\\d*))?[Hf]((?:[^\\x1b\\n]|\\x1b\\[[0-9;:]*[mKC])*)`, 'g');
  const writes = [...raw.matchAll(write)];
  // 首尾紧挨着的一串写入算一帧（逐字重画的一帧就是几十段紧挨着的单字写入）。
  const frames = [];
  for (const m of writes) {
    const last = frames.at(-1);
    if (last && last.end === m.index) { last.items.push(m); last.end = m.index + m[0].length; }
    else frames.push({ start: m.index, items: [m], end: m.index + m[0].length });
  }
  const cells = [];
  const rowText = () => visibleText(Array.from({ length: cells.length }, (_, i) => cells[i] ?? ' ').join(''));
  // 把一段写入落到格子里，返回写到的最右一列（之后一格）。
  const apply = m => {
    let col = Number(m[1]) || 1;
    for (const token of m[2].match(/\x1b\[[0-9;:]*[mKC]|[^\x1b]/gu) || []) {
      if (token[0] === '\x1b') {
        const mode = token.slice(2, -1);
        if (token.endsWith('C')) { col += Number(mode) || 1; continue; }
        if (!token.endsWith('K')) continue;
        if (mode === '2') cells.length = 0;
        else if (mode === '1') for (let i = 1; i <= col; i++) cells[i] = ' ';
        else cells.length = Math.min(cells.length, col);
        continue;
      }
      if (token === '\r') continue;
      cells[col] = token;
      if (charWidth(token) === 2) { cells[col + 1] = ''; col += 2; } else col += 1;
    }
    return col;
  };
  const drop = new Set();
  let corpus = '';            // 此前横幅帧的整行文字（各拼两遍，滚动会把首尾接起来）
  let prevBanner = '';
  let prevEnd = 0;
  for (const frame of frames) {
    if (SCREEN_RESET.test(raw.slice(prevEnd, frame.start))) { cells.length = 0; prevBanner = ''; }
    prevEnd = frame.end;
    const ends = frame.items.map(apply);
    const edge = Math.max(...ends); // 这一帧写到的最右列：滚动正文从这里一格一格露出来
    const text = rowText();
    const isBannerFrame = hasAnnouncementPiece(text) || scrolledFrom(text, prevBanner);
    frame.items.forEach((m, i) => {
      const seen = visibleText(m[2]);
      if (!seen) { drop.add(m.index); return; }
      if (!isBannerFrame) return;
      const glyphs = [...seen];
      // 右边缘新露出一格：去掉最后一个字后，前面那截在此前横幅里见过（逐格露出的「C」「Co」「Cod」…）。
      const revealed = ends[i] >= edge - 1 && glyphs.length > 1 && (corpus.includes(glyphs.slice(0, -1).join('')) || (glyphs.length > 3 && corpus.includes(glyphs.slice(0, -2).join(''))));
      if (glyphs.length === 1 || hasAnnouncementPiece(seen) || corpus.includes(seen) || revealed) drop.add(m.index);
    });
    if (isBannerFrame) {
      prevBanner = text;
      if (!corpus.includes(text)) corpus += '\n' + text + ' ' + text;
      if (corpus.length > 200000) corpus = corpus.slice(-100000);
    }
  }
  if (!drop.size) return raw;
  // 只剔除判成公告的写入；同一行后来被真实输出复用（例如公告关掉后写 Connecting MCP）的照常保留（审查第二轮）。
  let out = '', at = 0;
  for (const m of writes) {
    if (!drop.has(m.index)) continue;
    out += raw.slice(at, m.index);
    at = m.index + m[0].length;
  }
  return out + raw.slice(at);
}

const BLOCKERS = {
  gemini: [/not signed in/i, /Select login method/i, /sign in to continue/i, /Do you trust the contents of this project/i, /esc to dismiss/i, ...AGY_DIALOG_BLOCKERS, ...CHOICE_DIALOG_BLOCKERS],
  claude: [...CHOICE_DIALOG_BLOCKERS],
  // Qwen：目录信任对话框、选认证方式都挡输入（Hub 写 DO_NOT_TRUST 后正常不会出现，出现就别当成就绪）。
  qwen: [/Do you trust this folder\?/i, /How would you like to authenticate|Select Auth Method/i, ...CHOICE_DIALOG_BLOCKERS],
  // ZCode：登录选择（智谱账号）挡输入。Hub 只走公司线路，正常不会出现。
  glm: [/Choose (?:Z\.AI|BigModel)|Sign in through browser/i, ...CHOICE_DIALOG_BLOCKERS],
  codeagent: [require('./codeagent-model-probe').NEEDS_LOGIN, ...CODEAGENT_DIALOG_BLOCKERS, ...CHOICE_DIALOG_BLOCKERS],
  codex: [/Do you trust the contents of this directory/i, /Booting MCP server/i, /esc to interrupt/i, ...CHOICE_DIALOG_BLOCKERS],
  kimi: [
    /OAuth login expired/i,
    /No active session\. Send \/login to login/i,
    /requires login/i,
    /Run \/login or \/provider to get started/i,
    /Model:\s+not set/i,
    ...CHOICE_DIALOG_BLOCKERS,
  ],
};

// 可以「过期」的阻断词：它们描述的是**瞬态**——启动中、正在跑，会自己结束。
// PTY 是追加流、清屏只是控制序列，所以这两句会永远留在 buffer 里；
// 一旦输入框标记出现在它们之后，就说明那一段已经被新画面盖掉了，不该再算数。
//
// 其余阻断词（Kimi 未登录、Codex 的信任弹窗）是**终态**：它们不会自己好，
// 而且登录页上本来就同时渲染着状态栏 marker —— 用「谁更新」判会直接放行，所以不许过期。
const STALEABLE_BLOCKERS = {
  // agy 1.3.3 prints "You are currently not signed in. ⣷ Signing in..." on every
  // launch while it refreshes the hourly token, then draws the input frame. A real
  // logout ends on "Select login method" / "sign in to continue", which stay absolute.
  gemini: [/not signed in/i, /Do you trust the contents of this project/i, /esc to dismiss/i, ...AGY_DIALOG_BLOCKERS, ...CHOICE_DIALOG_BLOCKERS],
  // 选择框答完就消失：之后出现的输入行标记说明它已被新画面盖掉。
  claude: [...CHOICE_DIALOG_BLOCKERS],
  codeagent: [require('./codeagent-model-probe').NEEDS_LOGIN, ...CODEAGENT_DIALOG_BLOCKERS, ...CHOICE_DIALOG_BLOCKERS],
  codex: [/Booting MCP server/i, /esc to interrupt/i, ...CHOICE_DIALOG_BLOCKERS],
  // Kimi：信任框单独按「最后一次清屏之后的当前画面」判（见 isReady），不进这两张表；
  // 只有通用选择框按过期处理。
  kimi: [...CHOICE_DIALOG_BLOCKERS],
};

// ConPTY 用光标右移（ESC[nC）代替单词间的空格，并夹着大量颜色 / 光标序列；
// 直接在原始字节上找 "manual mode on" 这类多词标记永远找不到。先还原成可读文字。
function terminalText(buf) {
  return String(buf || '')
    // Codex 0.159.3 paints its input at ESC[33;1H without a line feed.
    // Preserve that row boundary before stripping ANSI, so the input marker
    // cannot become attached to the preceding splash-screen artwork.
    .replace(/\x1b\[(?:\d+;)?1[Hf]/g, '\n')
    .replace(/\x1b\[(\d*)C/g, (_m, n) => ' '.repeat(Math.min(Number(n) || 1, 200)))
    // Claude Code 2.1.32x 的底栏改用「跳到第 N 列」（ESC[nG）隔开单词：⏸ ESC[5G manual ESC[12G mode ESC[17G on。
    //   直接剥掉会拼成「manualmodeon」，手动审批档永远认不出就绪，新会话 60 秒内每条消息白等 20 秒（2026-12-03 负责人 #176）。
    //   跳到第 1 列（ESC[G / ESC[1G）是重画一行的行首定位，不是单词间隔：丢掉，免得行首多出空格（agy 的输入框正则要求行首紧贴）。
    .replace(/\x1b\[(\d*)G/g, (_m, n) => (Number(n) > 1 ? ' ' : ''))
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/\r/g, '');
}

const KIMI_TRUST = /Trust this project\?/i;
// 整屏清除：ESC[2J / ESC[3J、切换备用屏、ESC c，以及「光标回左上角 + 清到屏尾」（ESC[H ESC[J）。
const SCREEN_CLEAR_ALL = /\x1b\[[23]J|\x1b\[\?(?:1049|1047|47)[hl]|\x1bc|\x1b\[(?:1;1)?[Hf](?:\x1b\[\??[0-9;]*[a-zA-Z])*?\x1b\[0?J/g;
function afterLastScreenClear(raw) {
  let end = 0;
  for (const m of String(raw || '').matchAll(SCREEN_CLEAR_ALL)) end = m.index + m[0].length;
  return String(raw || '').slice(end);
}

const MIN_BUF_LEN = 500;
// Claude Code 终端改成 PowerShell -EncodedCommand 直接启动（2026-12-16 提速 ②）后，缓冲里没有提示符和逐字回显的启动命令，
// 真实首屏（tests/fixtures/claude-pty-startup 去掉回显）只有约 460–500 字，卡在 500 门槛上：首句白等 20 秒、群聊 60 秒后报没就绪（12-16 审查 P1）。
// 500 门槛防的是「加载阶段假命中」，而 Claude 的就绪标记（底栏、输入框占位）只在 TUI 画好后出现，启动命令也不再回显，
// 所以 Claude 只要求 120 字（Logo + 一条输入框边线就超过）；静默期、阻断词、选择框检查照旧。其他工具不变。
const MIN_BUF_LEN_BY_KIND = { claude: 120 };
const STABLE_MS = 1500;

// 2026-05-04 gemini-equiv Bug 1 修复：强 marker kind 跳过静默期。
//   gemini 0.40.1 Ink TUI 在 PTY 下持续重渲染（spinner / cursor blink / token 计数刷新），
//   buffer 长度持续变化 → 永远不进入 STABLE_MS 静默 → 卡片永久卡"创建中"。
//   gemini 的 marker（'Type your message' / 'YOLO' / 'gemini-'）只在主输入框就绪后
//   才出现，是已 ready 的强信号；命中即应判 ready，不强制静默期。
//   claude/codex 的 marker 较 generic（'shift+tab' / 'send'）容易在加载阶段假命中，
//   仍保留静默期保护。
const _STRONG_MARKER_KINDS = new Set(['gemini']);
// Kimi 状态栏 `context:` 第一次出现的时刻（见 isReady 里 Kimi 那段）
const _markerSince = new Map();
// 光标回到上方重画（回左上角 ESC[H / ESC[1;1H，或往上移若干行 ESC[nA）。
const KIMI_REDRAW_UP = /\x1b\[(?:1;1)?[Hf]|\x1b\[\d*A/g;
// 当前画面（最后一次整屏清除之后）里 Kimi 的「Trust this project?」还在不在（无状态，只看缓冲里的先后顺序）：
//   信任框文字之后，Kimi 又把光标移回上方重画、并画出了输入底栏（context:）——信任框已被盖掉（用户确认后原地重画不清屏，复审三 P0-2）。
//   信任框和底栏同一帧一起画（光标没回上方）不算过去：信任框画在底栏上方时底栏也在它后面（复审 P1-2）。
function kimiTrustVisible(raw) {
  const cur = afterLastScreenClear(String(raw || ''));
  if (!KIMI_TRUST.test(terminalText(cur))) return false;
  const lastTrust = cur.toLowerCase().lastIndexOf('project?');
  if (lastTrust < 0) return true;
  const after = cur.slice(lastTrust);
  KIMI_REDRAW_UP.lastIndex = 0;
  const up = KIMI_REDRAW_UP.exec(after);
  if (!up) return true;
  return !terminalText(after.slice(up.index + up[0].length)).includes('context:');
}
const KIMI_MARKER_HOLD_MS = 4000;

const _stableState = new Map(); // sid → { lastBufLen, lastChangeTs }
const _onceTrue = new Set();    // sid → 一旦 true 永久锁
// CodeAgent 有公告时签名要按列还原横幅行，1 MB 缓冲一次约 30–70ms；等就绪时每 100ms 问一次，签名最多每 300ms 重算一次，
// 其间沿用上次结果。沿用的结果只用来判「还在变」；要判「已稳定」之前一定用当下的缓冲重算一次确认（见 isReady）。
const SIGNATURE_MIN_GAP_MS = 300;
const _signatureCache = new Map(); // sid → { at, signature }
function codeAgentSignature(sessionId, raw, { fresh = false } = {}) {
  const cached = _signatureCache.get(sessionId);
  const age = cached ? Date.now() - cached.at : -1;
  if (!fresh && cached && age >= 0 && age < SIGNATURE_MIN_GAP_MS) return { signature: cached.signature, cached: true };
  const signature = terminalText(stripAnnouncementWrites(raw)).slice(-240).replace(/\s+/g, ' ');
  _signatureCache.set(sessionId, { at: Date.now(), signature });
  return { signature, cached: false };
}

// isReady(sessionId, kind, buf) → boolean
//   非群聊可参与 kind（powershell 等）：默认 ready
//   _STRONG_MARKER_KINDS 含 marker → marker 命中 + buf ≥ MIN 即 ready（无静默期）
//   其他 kind 含 marker → marker 命中 + 静默期双门
//   不含 marker（空数组）→ 仅静默期
function isReady(sessionId, kind, buf, options = {}) {
  if (!sessionId) return false;
  if (_onceTrue.has(sessionId)) return true;
  const need = MARKERS[kind];
  if (!need) return true; // 未注册 kind（如 powershell）默认 ready
  const raw = String(buf || '');
  buf = terminalText(raw);
  const blockers = BLOCKERS[kind] || [];
  // 2026-09-08：PTY 是**追加**的字节流，清屏只是一个控制序列 —— 早先那句
  // `Booting MCP server` / `esc to interrupt` 会一直留在 buffer 里。原来按
  // 「末尾 2000 字里出现过就拦」判，于是缓冲短一点时 Codex 被永久判成未就绪，
  // 真实开题连着两次 cli_not_ready（合并位在真实链路上复现）。
  //
  // 现在分两类：瞬态阻断词（见 STALEABLE_BLOCKERS）在输入框标记出现之后就算过期；
  // 终态阻断词（见各工具未列入过期名单的登录或信任弹窗）一律拦到底。
  const staleable = STALEABLE_BLOCKERS[kind] || [];
  const absolute = blockers.filter(re => !staleable.some(x => x.source === re.source));
  const markerAt = need.length > 0 ? _lastIncludesIndex(buf, need) : -1;
  const absoluteAt = _lastMatchIndex(buf, absolute);
  const staleableAt = _lastMatchIndex(buf, staleable);
  const staleableIsLive = staleableAt >= 0 && !(markerAt > staleableAt);
  if (absoluteAt >= 0 || staleableIsLive) {
    _stableState.delete(sessionId);
    _signatureCache.delete(sessionId);
    // 阻断词出现过，Kimi 状态栏的计时从头算：登录提示消失后要重新连续看满几秒才放行。
    _markerSince.delete(sessionId);
    return false;
  }
  // Kimi 新目录首开的「Trust this project?」确认框（core/kimi-acp-profile.js）挡输入：信任框画在状态栏上方，状态栏一直在它后面重画，
  // 不能按「标记在后面就算过期」放行（审查 P1-2）；但确认后 Kimi 清屏重画，旧信任框文字仍留在追加缓冲里，
  // 整段缓冲里找会永久判未就绪（复审 P0）。所以只看最后一次清屏之后的当前画面。
  if (kind === 'kimi' && kimiTrustVisible(raw)) {
    _stableState.delete(sessionId);
    _markerSince.delete(sessionId);
    return false;
  }
  const markerHit = markerAt >= 0;
  const noMarker = need.length === 0;
  if (!(markerHit || noMarker)) return false;
  if (buf.length < (MIN_BUF_LEN_BY_KIND[kind] ?? MIN_BUF_LEN)) return false;
  // gemini 强信号 marker fast-path：marker 命中 + buf ≥ MIN 立即 ready
  if (markerHit && _STRONG_MARKER_KINDS.has(kind)) {
    _onceTrue.add(sessionId);
    return true;
  }
  // Kimi：状态栏 `context:` 连续出现满 KIMI_MARKER_HOLD_MS 且没有登录类阻断词，就算就绪。
  // 用户 mcp.json 里有连不上的 MCP 服务器时，输入框下面一直转「MCP server … connecting…」，画面永远不「稳定」，
  // 原来 60 秒后判没就绪、群聊里这条消息没发出（#1437 真机）。未登录时状态栏之后几百毫秒内就会出现登录提示，等满几秒足够分辨。
  if (markerHit && kind === 'kimi') {
    if (!_markerSince.has(sessionId)) _markerSince.set(sessionId, Date.now());
    if (Date.now() - _markerSince.get(sessionId) >= KIMI_MARKER_HOLD_MS) { _onceTrue.add(sessionId); return true; }
    // 没看满之前不走下面的「画面稳定」判定：去掉转圈字符后画面 1.5 秒就「稳定」，会抢在登录提示出现前放行。
    return false;
  }
  // 稳定 = 画面末尾的文字不再变化。TUI 空闲时也会重画同一屏（光标闪烁、同步刷新），
  // 字节长度一直在涨，用长度判稳定对 Claude / Codex 永远不成立。
  // CodeAgent 显示着公告横幅时，尾部是横幅那一行的滚动重画：签名前只剔掉这一行的重画，其余输出（MCP 连接等）照常算变化。
  // 没有公告的缓冲（包括 CodeAgent 关了公告）照旧直接取末尾文字，不走缓存。
  const viaCache = kind === 'codeagent' && hasAnnouncementPiece(raw);
  // Kimi 在 MCP 服务器连不上时，输入框下面一直转「⠋ MCP server … connecting…」：只是转圈字符在变，画面其实已经能输入了。
  // 签名去掉盲文转圈字符，否则永远不算稳定，60 秒后判「会话还没就绪」、这条消息没发出（#1437 真机：用户 mcp.json 里有连不上的服务器）。
  const tailText = kind === 'kimi' ? buf.replace(/[⠀-⣿]/g, '').slice(-240) : buf.slice(-240);
  const sig = viaCache ? codeAgentSignature(sessionId, raw) : { signature: tailText.replace(/\s+/g, ' '), cached: false };
  let signature = sig.signature;
  // 2026-10-09：稳定窗口原来从「第一次来问」才开始计时，CLI 早已安静几秒也要再干等
  //   1.5s（新会话第一条消息实测点发送后 1541ms 才开始写）。调用方给出 PTY 最后一次
  //   输出的时刻：那之后没有任何字节进来，画面必然没变，这段时间同样算稳定。
  const quietFor = Number(options.lastOutputAt) > 0 ? Date.now() - Number(options.lastOutputAt) : 0;
  let st = _stableState.get(sessionId);
  if (!st) {
    _stableState.set(sessionId, { signature, lastChangeTs: Date.now() });
    if (quietFor >= STABLE_MS) { _onceTrue.add(sessionId); return true; }
    return false;
  }
  // 要判「已稳定」时，沿用的签名可能晚了最多 300ms：用当下的缓冲重算一次，仍一致才放行（Antigravity 复审阻断）。
  if (signature === st.signature && sig.cached && Math.max(Date.now() - st.lastChangeTs, quietFor) >= STABLE_MS) {
    signature = codeAgentSignature(sessionId, raw, { fresh: true }).signature;
  }
  if (signature === st.signature) {
    const ready = Math.max(Date.now() - st.lastChangeTs, quietFor) >= STABLE_MS;
    if (ready) _onceTrue.add(sessionId);
    return ready;
  } else {
    st.signature = signature;
    st.lastChangeTs = Date.now();
    return false;
  }
}

/** 选择框是否正挂在屏幕上（出现在最后一个输入行标记之后）。 */
function isChoiceDialogVisible(kind, buf) {
  const text = terminalText(buf);
  const dialogAt = _lastMatchIndex(text, kind === 'codeagent'
    ? [...CODEAGENT_DIALOG_BLOCKERS, ...CHOICE_DIALOG_BLOCKERS]
    : kind === 'gemini' ? [/Do you trust the contents of this project/i, ...AGY_DIALOG_BLOCKERS, ...CHOICE_DIALOG_BLOCKERS]
    // 千问自己的目录信任 / 登录方式框（#3085 审查 P1-8）：首条等就绪超时后照发前要认得出，免得回车替用户选了默认项。
    : kind === 'qwen' ? BLOCKERS.qwen : CHOICE_DIALOG_BLOCKERS);
  if (dialogAt < 0) return false;
  const need = MARKERS[kind] || [];
  return !(_lastIncludesIndex(text, need) > dialogAt);
}

/** 这些正则里，最后一次匹配落在哪个位置；一个都不匹配返回 -1。 */
function _lastMatchIndex(buf, regexes) {
  let last = -1;
  for (const re of regexes) {
    const scan = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    let hit = null;
    // eslint-disable-next-line no-cond-assign
    while ((hit = scan.exec(buf)) !== null) {
      last = Math.max(last, hit.index);
      if (hit.index === scan.lastIndex) scan.lastIndex += 1;   // 防零宽匹配死循环
    }
  }
  return last;
}

/** 这些固定字串里，最后一次出现落在哪个位置；一个都没有返回 -1。 */
function _lastIncludesIndex(buf, needles) {
  let last = -1;
  for (const needle of needles) {
    last = Math.max(last, needle instanceof RegExp ? _lastMatchIndex(buf, [needle]) : buf.lastIndexOf(needle));
  }
  return last;
}

// markReady(sessionId) — 外部强制锁（如 sessionManager.getGroupChatReady 已 true 时）
function markReady(sessionId) {
  if (sessionId) {
    _stableState.delete(sessionId);
    _signatureCache.delete(sessionId);
    _onceTrue.add(sessionId);
  }
}

// cleanup(sessionId) — sub session 关闭/relaunch 时调，下次新建同 sid 从零判定
function cleanup(sessionId) {
  _stableState.delete(sessionId);
  _onceTrue.delete(sessionId);
  _markerSince.delete(sessionId);
  _signatureCache.delete(sessionId);
}

module.exports = {
  isReady,
  afterLastScreenClear,
  kimiTrustVisible,
  isChoiceDialogVisible,
  terminalText,
  markReady,
  cleanup,
  MARKERS,
  BLOCKERS,
  STALEABLE_BLOCKERS,
  MIN_BUF_LEN,
  STABLE_MS,
  CODEAGENT_ANNOUNCEMENT,
  withoutAnnouncement,
  stripAnnouncementWrites,
};
