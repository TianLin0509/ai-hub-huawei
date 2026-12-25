'use strict';
// 一键反馈直通内源 Issue 的正文排版、分类标签与公开级脱敏模块（2026-12-01）。
// 设计原则：
//   1. 自然语言优先：主楼只保留用户描述 + 单行环境摘要（产品版本、操作系统、所在功能区），不附端口/内存/运行时长/CLI 扫描清单。
//   2. 排查信息按需折叠：普通建议/咨询默认不带机器日志；从错误卡/排查会话预填进入时，自动分离【原始报错】区块——
//      未勾选「附带简要脱敏报错」时彻底剥离原始报错；勾选后将脱敏后的原始报错与最多 3 条近期日志报错统一收纳进 <details> 折叠块。
//   3. 公开级严脱敏：先抹除任意盘符/UNC/POSIX 绝对路径（含带空格用户目录），再做密钥/邮箱/用户名脱敏，再抹除残余 ~/ 相对路径、
//      工号、私网 IP（不误伤 v10.x 版本号）、手机号，并清洗内部版本后缀；最终做 publicLeakCheck 自查，命中高危词时返回 risks 供上层拦截。
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { keyErrors, updateSummary, splitDescription, scrub, leakCheck, LEAK_RULES } = require('./hub-feedback-slim');

const MAX_TITLE_CHARS = 60;
const AUTO_TITLE_CHARS = 45;
const MAX_DESC_CHARS = 3000;
const MAX_PREFILL_ERR_CHARS = 600;
const MAX_PUBLIC_ERRORS = 3;
const ERROR_LINE_MAX = 140;

// 分类胶囊与仓库真实已有标签对齐（2026-12-01 真机只读核实：Bug / Feature 等已存在，咨询类不强行新建标签）。
const ISSUE_CATEGORIES = Object.freeze([
  { id: 'bug', label: '遇到问题', labels: ['Bug'] },
  { id: 'feature', label: '功能建议', labels: ['Feature'] },
  { id: 'question', label: '使用咨询', labels: [] },
]);

const CATEGORY_MAP = new Map(ISSUE_CATEGORIES.map(c => [c.id, c]));

const VIEW_NAMES = {
  dsh: 'DSH 会话',
  codex: 'Codex 会话',
  codeagent: 'CodeAgent 会话',
  claude: 'Claude 会话',
  meeting: '群聊会话',
};

// 公开级脱敏正则（盘符/UNC/环境变量/POSIX 必须在 scrub 之前执行，防止 C:\Users\x 被先替换成 ~ 后漏掉后续项目目录名）：
// 1) UNC 共享路径（\\host\share\... 或 JSON 双反斜杠）
const UNC_PATH = /(?:\\\\\\\\|\\\\)[A-Za-z0-9._-]+(?:\\\\|\\)[^\s"'<>|:*?\r\n]+/g;
// 2) Windows 环境变量路径（%USERPROFILE%\...、%APPDATA%\...，先匹配多词带扩展名文件名，再匹配无扩展名路径）
const ENV_VAR_EXT_PATH = /%(?:USERPROFILE|APPDATA|LOCALAPPDATA|HOMEPATH|TEMP|TMP|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?)%(?:\\\\|\\|\/)(?:[^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}\/\\]+(?: [^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}\/\\]+){0,3}(?:\\\\|\\|\/))*[^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}\/\\]+(?: [^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}\/\\]+){0,3}\.(?:docx?|xlsx?|pptx?|pdf|txt|md|log|json|ya?ml|ini|cfg|exe|dll|zip|tar|gz|png|jpe?g|js|ts|py|cpp|h|csv|xml|html|bat|cmd|ps1|sh)(?![A-Za-z0-9_])/gi;
const ENV_VAR_PATH = /%(?:USERPROFILE|APPDATA|LOCALAPPDATA|HOMEPATH|TEMP|TMP|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?)%(?:\\\\|\\|\/)(?:[^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}\/\\]+(?: [^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}\/\\]+){0,3}(?:\\\\|\\|\/))*[^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}]+/gi;
// 3) 任意盘符（含根目录与 C:\Users\...）带空格目录/文件名且带常见扩展名的路径（优先执行，防止中文文件名被提前截断）
const WIN_SPACED_EXT_PATH = /(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\|\\|\/)(?:[^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}\/\\]+(?: [^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}\/\\]+){0,3}(?:\\\\|\\|\/))*[^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}\/\\]+(?: [^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}\/\\]+){0,3}\.(?:docx?|xlsx?|pptx?|pdf|txt|md|log|json|ya?ml|ini|cfg|exe|dll|zip|tar|gz|png|jpe?g|js|ts|py|cpp|h|csv|xml|html|bat|cmd|ps1|sh)(?![A-Za-z0-9_])/gi;
// 4) Windows 带空格系统常见根目录路径（允许 Program Files (x86) 含括号，末级允许带空格无扩展名文件名）
const WIN_SPACED_SYS_PATH = /(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\|\\|\/)(?:Users|Program Files(?:\s*\(x86\))?|Documents and Settings)(?:\\\\|\\|\/)[^"'<>|:*?\r\n，。！？；：、（）()[\]{}]+?(?=(?:\s+(?:[A-Za-z0-9_-]+=|报错|失败|异常|打不开|无法|正常|里|中|上|下|时|到|在)|["'<>|:*?\r\n，。！？；：、（）()[\]{}]|$))/gi;
// 5) 任意盘符带空格多级目录路径（如 D:\Work Space\客户B\x.log 或无扩展名目标）
const WIN_SPACED_DIR_PATH = /(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\|\\|\/)(?:[^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}\/\\]+(?: [^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}\/\\]+){0,3}(?:\\\\|\\|\/))+[^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}]+/g;
// 6) 通用 Windows 任意盘符绝对路径（C:\...、D:/...、D:\\...）
const WIN_DRIVE_PATH = /(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\|\\|\/)[^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}]+/g;
// 7) POSIX 用户主目录路径（/Users/xxx/... 或 /home/xxx/...）
const POSIX_HOME_PATH = /(?:^|[\s([{"':=])\/(?:Users|home)\/[A-Za-z0-9._-]+(?:\/[^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}]*)?/g;
// 8) 任何残留的 ~/ 或 ~\ 相对用户路径（防止泄露 Documents\客户项目 等子目录名）
const TILDE_REL_PATH = /(?:^|[\s([{"':=])~(?:\\\\|\\|\/)[^\s"'<>|:*?\r\n，。！？；：、（）()[\]{}]+/g;
// 9) 员工工号形态：拼音首字母 + 8 位数字（拼音没有 v 开头，v20261207 这类版本号不算），或外包工号 1–3 个小写字母 + wx + 6–7 位数字；
//    前后都不能紧挨字母数字（a12345678b、WX202612 不算）。脱敏（这里）与公开级自查（PUBLIC_EXTRA_LEAKS）共用同一份，命中就先脱敏成 <工号>。
const EMPLOYEE_ID_SOURCE = '(?<![A-Za-z0-9])(?:[a-uw-zA-UW-Z]\\d{8}|[a-z]{1,3}wx\\d{6,7})(?![A-Za-z0-9])';
const EMPLOYEE_ID = new RegExp(EMPLOYEE_ID_SOURCE, 'g');
// 10) 私网 / CGNAT IPv4 地址（排除 v10.2.3.4 这类带 v 前缀的版本号）
const PRIVATE_IP = /(?<![\d.vV])(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}(?::\d{1,5})?(?![\d.])/g;
// 11) 中国大陆手机号形态
const PHONE_CN = /(?<!\d)1[3-9]\d{9}(?!\d)/g;

// 公开 Issue 严禁带出的内部标识词（折叠区命中整行丢弃，正文命中则进入 risks 阻止公开发布）。
const INTERNAL_LOG_NOISE = new RegExp(
  [
    'member[-_ ]?guard',
    'member[-_ ]?upgrade',
    'sealed[-_ ]?modules',
    'feedback[-_ ]?receiver',
    '\\u6210\\u5458\\u7248',
    '\\u516c\\u5f00\\u7248',
    '\\u5185\\u6d4b\\u5148\\u950b\\u7248',
    '\\u7279\\u6218',
    '\\u963f\\u91cc\\u4e91',
    '\\u516c\\u53f8[-\\u2014\\u00b7]\\u5bb6\\u91cc',
    '\\u5bb6\\u91cc(?:\\u7535\\u8111|\\u4e3b\\u673a|\\u673a\\u5668)',
    '\\u6536\\u4ef6\\u673a',
  ].join('|'),
  'i'
);

// 环境/版本行清洗：只留中性的产品名与版本号，去掉任何内部版本后缀词。
const EDITION_SUFFIX_RE = /[（(][^）)]*(?:\u6210\u5458\u7248|\u516c\u5f00\u7248|\u5185\u6d4b|\u7279\u6218)[^）)]*[）)]|\u00b7?(?:\u6210\u5458\u7248|\u516c\u5f00\u7248|\u5185\u6d4b\u5148\u950b\u7248|\u5185\u6d4b\u7248)/gi;

function sanitizeForPublicIssue(text, opts = {}) {
  let out = String(text || '');
  // 第一步：先在 scrub 之前抹除绝对路径与环境变量路径，避免 C:\Users\xxx 被先替换成 ~ 导致后续子目录名逃逸。
  out = out.replace(UNC_PATH, '<路径>');
  out = out.replace(ENV_VAR_EXT_PATH, '<路径>');
  out = out.replace(ENV_VAR_PATH, '<路径>');
  out = out.replace(WIN_SPACED_EXT_PATH, '<路径>');
  out = out.replace(WIN_SPACED_SYS_PATH, '<路径>');
  out = out.replace(WIN_SPACED_DIR_PATH, '<路径>');
  out = out.replace(WIN_DRIVE_PATH, '<路径>');
  out = out.replace(POSIX_HOME_PATH, m => {
    const lead = /^[\s([{"':=]/.test(m) ? m[0] : '';
    return lead + '<路径>';
  });
  out = scrub(out, opts);
  // 第三步：兜底抹除任何剩余的 ~/... 或 ~\... 相对用户路径、工号、私网 IP、手机号。
  out = out.replace(TILDE_REL_PATH, m => {
    const lead = /^[\s([{"':=]/.test(m) ? m[0] : '';
    return lead + '<路径>';
  });
  out = out.replace(EMPLOYEE_ID, '<工号>');
  out = out.replace(PRIVATE_IP, '<内网地址>');
  out = out.replace(PHONE_CN, '<手机号>');
  return out;
}

const PUBLIC_EXTRA_LEAKS = [
  ['本地盘符路径', /(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\|\\|\/)[^\s"'<>|:*?\r\n]+/],
  ['环境变量路径', /%(?:USERPROFILE|APPDATA|LOCALAPPDATA|HOMEPATH|TEMP|TMP|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?)%(?:\\\\|\\|\/)/i],
  ['用户相对路径', /(?:^|[\s([{"':=])~(?:\\\\|\\|\/)[^\s"'<>|:*?\r\n]+/],
  ['残留路径尾段', /<路径>\s+[^\s"'<>|:*?\r\n，。！？；：、]+(?:\\\\|\\)/],
  ['残留文件名尾段', /<路径>\s+[^\s"'<>|:*?\r\n，。！？；：、]+\.(?:docx?|xlsx?|pptx?|pdf|txt|md|log|json|ya?ml|ini|cfg|exe|dll|zip|tar|gz|png|jpe?g|js|ts|py|cpp|h|csv|xml|html|bat|cmd|ps1|sh)(?![A-Za-z0-9_])/i],
  ['共享路径', /(?:\\\\\\\\|\\\\)[A-Za-z0-9._-]+(?:\\\\|\\)[^\s"'<>|:*?\r\n]+/],
  // 工号是拼音首字母 + 8 位数字；拼音没有 v 开头，v20261207 这类版本写法不算（2026-12-07 审查）
  ['员工工号', new RegExp(EMPLOYEE_ID_SOURCE)],
  ['内网地址', /(?<![\d.vV])(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}(?![\d.])/],
  ['内部标识词', INTERNAL_LOG_NOISE],
];

// 与 publicLeakCheck 同一套规则，额外给出命中的原文片段（界面就地告诉用户是哪个词，不静默）。
function publicLeakHits(text, opts = {}) {
  const s = String(text || '');
  const names = publicLeakCheck(s, opts);
  const rules = new Map([...LEAK_RULES, ...PUBLIC_EXTRA_LEAKS]);
  return names.map(name => {
    const re = rules.get(name);
    const m = re ? s.match(re) : null;
    const sample = m ? String(m[0]).trim().slice(0, 40) : '';
    return { name, sample };
  });
}

function publicLeakCheck(text, opts = {}) {
  const s = String(text || '');
  const base = leakCheck(s, opts);
  const extra = PUBLIC_EXTRA_LEAKS.filter(([, re]) => re.test(s)).map(([name]) => name);
  return [...new Set([...base, ...extra])];
}

// 操作系统字符串转人类易读名（例如 win32 10.0.22631 → Windows 11）。
function friendlyPlatform(raw) {
  const s = String(raw || `${process.platform} ${os.release()}`).trim();
  const win = /^win32\s+10\.0\.(\d+)/i.exec(s);
  if (win) return Number(win[1]) >= 22000 ? 'Windows 11' : 'Windows 10';
  if (/^win32\b/i.test(s)) return 'Windows';
  if (/^darwin\b/i.test(s)) return 'macOS';
  if (/^linux\b/i.test(s)) return 'Linux';
  return s.slice(0, 40);
}

// 公开版产品名与版本行（只保留「产品名 vX.Y.Z」，彻底去除成员版/公开版等内部标识）。
function publicProductVersion(info = {}) {
  const rawName = String(info.productName || 'AI HUB-Huawei').replace(EDITION_SUFFIX_RE, '').replace(/\s+/g, ' ').trim() || 'AI HUB-Huawei';
  const ver = String(info.version || '').replace(/^v/i, '').trim();
  return ver ? `${rawName} v${ver}` : rawName;
}

// 识别打开反馈时的上游来源类型：排查会话 / 错误卡故障入口 / 普通菜单进入。
function detectPrefillKind(description) {
  const d = String(description || '');
  if (!d.trim()) return 'normal';
  if (/【Agent 排查结果】|【排查结论】|来自排查会话/.test(d)) return 'troubleshoot';
  if (/【出错的功能区】|【原始报错】|【现象】|门户读取不到：|WeLink 公共黑板：/.test(d)) return 'error';
  return 'normal';
}

// 把错误卡 / 排查会话 / 分身自动预填的「原始报错 / 会话原答 / 自动现场」与用户自然语言彻底拆开：
//   - 原始报错（【原始报错】/【原始报错上下文】）：未勾选「附带简要脱敏报错」时彻底剥离；勾选后经公开级脱敏收纳进 <details>。
//   - 会话原答（排查会话未按格式输出【排查结论】时的 Agent 最后回答）与分身自动现场（含当前问答聊天）：
//     无论是否勾选报错，永远不进入公开 Issue 正文或 <details>，只保留给私聊 WeLink。
function splitPublicDescription(description) {
  const rawText = String(description || '').replace(/\r\n/g, '\n');
  const lines = rawText.split('\n');
  const hasUnclosedConclusion = rawText.includes('【排查结论】') && !rawText.includes('【排查结论完】');
  const mainLines = [];
  const errLines = [];
  const privateLines = [];
  // mode: 'main' | 'error' | 'private-troubleshoot' | 'private-avatar'
  let mode = 'main';
  let hasRawTroubleshootReply = false;
  let hasAvatarContext = false;
  for (const line of lines) {
    const trimmed = line.trim();
    // 遇到【补充】回到主楼自然语言区（去掉空占位提示）
    if (/^【补充】/.test(trimmed)) {
      mode = 'main';
      const rest = trimmed.replace(/^【补充】\s*/, '').replace(/^（可以在这里补一句[^）]*）\s*$/, '').trim();
      if (rest) mainLines.push(rest);
      continue;
    }
    // 排查会话未按格式输出【排查结论】或结论块缺少【排查结论完】结束标记：后面到【原始报错上下文】之前都是 Agent 原始回答（可能含聊天记录），永不公开
    if (
      (/^【Agent 排查结果】/.test(trimmed) && (/没有按格式输出|最后一条回答的末尾|结论块没有结束标记|可能没写完/.test(trimmed) || hasUnclosedConclusion))
      || (hasUnclosedConclusion && /^【排查结论】/.test(trimmed))
    ) {
      hasRawTroubleshootReply = true;
      mode = 'private-troubleshoot';
      privateLines.push(line);
      continue;
    }
    // 分身自动附上的现场块（含问答/聊天摘要）：无论是否勾选报错，永不进入公开 Issue
    if (/^——\s*以下是自动附上的现场/.test(trimmed)) {
      hasAvatarContext = true;
      mode = 'private-avatar';
      privateLines.push(line);
      continue;
    }
    // 遇到【原始报错】、【原始报错上下文】或「- 原始报错：」，进入机器报错块
    if (/^【原始报错(?:上下文)?】|^-\s*原始报错[：:]/.test(trimmed)) {
      mode = 'error';
      const inline = trimmed.replace(/^【原始报错(?:上下文)?】\s*/, '').replace(/^-\s*原始报错[：:]\s*/, '').trim();
      if (inline) errLines.push(inline);
      continue;
    }
    if (mode === 'private-troubleshoot' || mode === 'private-avatar') {
      if (trimmed) privateLines.push(line);
      continue;
    }
    if (mode === 'error') {
      // 若排查会话的【原始报错上下文】下还有「- 现象：」行，留给主楼可读摘要；其余归入报错块
      if (/^-\s*(?:出错的功能区|现象)[：:]/.test(trimmed)) {
        mainLines.push(trimmed);
      } else if (trimmed) {
        errLines.push(line);
      }
      continue;
    }
    mainLines.push(line);
  }
  const cleanMain = mainLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const cleanErr = errLines.join('\n').trim();
  const cleanPrivate = privateLines.join('\n').trim();
  return {
    mainText: cleanMain,
    prefillErrorText: cleanErr,
    privateChatText: cleanPrivate,
    hasRawTroubleshootReply,
    hasAvatarContext,
  };
}

// 按用户输入或预填内容自动推断最合适的分类胶囊。
function inferCategory(description, fallback = 'bug') {
  const kind = detectPrefillKind(description);
  if (kind === 'error' || kind === 'troubleshoot') return 'bug';
  const d = String(description || '').trim();
  if (!d) return CATEGORY_MAP.has(fallback) ? fallback : 'bug';
  const hasBugCue = /报错|失败|异常|闪退|崩溃|卡死|卡顿|白屏|无响应|打不开|连不上|不显示|发不出|出错|bug|error|timeout/i.test(d);
  const hasFeatureCue = /建议|希望|能不能|能否|支持|增加|新增|优化|改进|想要|期待|功能/i.test(d);
  const hasQuestionCue = /怎么|如何|请问|咨询|在哪里|在哪儿|为什么|为何|用法|教程|使用说明/i.test(d);
  if (hasBugCue) return 'bug';
  if (hasFeatureCue) return 'feature';
  if (hasQuestionCue) return 'question';
  return CATEGORY_MAP.has(fallback) ? fallback : 'bug';
}

function normalizeCategory(id, description = '') {
  if (id && CATEGORY_MAP.has(id)) return id;
  return inferCategory(description, 'bug');
}

function labelsForCategory(id) {
  const cat = CATEGORY_MAP.get(id) || CATEGORY_MAP.get('bug');
  return [...cat.labels];
}

// 从用户输入中剥掉常见的错误卡模板标签，提取干净自然的标题首句。
function cleanForTitle(text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const picked = [];
  for (const line of lines) {
    if (/^【(?:补充|原始报错上下文|原始报错)】/.test(line)) continue;
    if (/^——.*——$/.test(line)) continue;
    const stripped = line
      .replace(/^【(?:现象|出错的功能区|Agent 排查结果|排查结论|界面提示|分身(?:\s*Beta)?\s*反馈)】\s*/g, '')
      .replace(/（(?:来自排查会话|可以在这里补一句)[^）]*）/g, '')
      .replace(/^[-*]\s*(?:现象|出错的功能区)[：:]\s*/, '')
      .trim();
    if (!stripped || /^（未填写）$/.test(stripped)) continue;
    picked.push(stripped);
    if (picked.length >= 2) break;
  }
  const base = picked.length >= 2 && picked[0].length <= 14 ? `${picked[0]}：${picked[1]}` : (picked[0] || '');
  const firstSentence = base.split(/[。！？!?；;\n]/)[0].trim();
  return firstSentence || base;
}

function buildIssueTitle({ title = '', description = '', category = 'bug', redactOpts } = {}) {
  const custom = String(title || '').replace(/\s+/g, ' ').trim();
  const raw = custom || cleanForTitle(description);
  let clean = sanitizeForPublicIssue(raw, redactOpts).replace(EDITION_SUFFIX_RE, '').replace(/\s+/g, ' ').replace(/[，,、：:]+$/, '').trim();
  if (INTERNAL_LOG_NOISE.test(clean)) clean = clean.replace(INTERNAL_LOG_NOISE, '').replace(/\s+/g, ' ').trim();
  const limit = custom ? MAX_TITLE_CHARS : AUTO_TITLE_CHARS;
  if (clean.length > limit) clean = clean.slice(0, limit - 1).trimEnd() + '…';
  if (!clean) {
    const label = (CATEGORY_MAP.get(category) || CATEGORY_MAP.get('bug')).label;
    return `AI HUB-Huawei ${label}`;
  }
  return clean;
}

function formatWhere(ctx = {}) {
  const parts = [];
  if (ctx.view) parts.push(String(ctx.view).trim());
  else if (ctx.kind) {
    const base = String(ctx.kind).replace(/-resume$/, '');
    parts.push(VIEW_NAMES[base] || `${base} 会话`);
  }
  return parts.filter(Boolean).join(' / ');
}

function collectPublicErrors({ logsDir, dataDir, scenes = [], mention = '', now = Date.now(), fsModule = fs, redactOpts } = {}) {
  const raw = keyErrors({ logsDir, dataDir, scenes, mention, now, fsModule, redactOpts });
  const out = [];
  for (const item of raw) {
    const label = String(item.label || '').trim();
    if (!label || INTERNAL_LOG_NOISE.test(label)) continue;
    const text = sanitizeForPublicIssue(item.text || '', redactOpts).replace(/\s+/g, ' ').trim();
    if (!text || INTERNAL_LOG_NOISE.test(text)) continue;
    if (publicLeakCheck(text, redactOpts).length) continue;
    const short = text.length > ERROR_LINE_MAX ? text.slice(0, ERROR_LINE_MAX - 1) + '…' : text;
    out.push({ label, text: short, count: Number(item.count) || 1 });
    if (out.length >= MAX_PUBLIC_ERRORS) break;
  }
  return out;
}

function safeUpdateLine({ dataDir, fsModule = fs, redactOpts } = {}) {
  const raw = updateSummary({ dataDir, fsModule });
  if (!raw) return '';
  const clean = sanitizeForPublicIssue(raw, redactOpts).replace(EDITION_SUFFIX_RE, '').trim();
  if (!clean || INTERNAL_LOG_NOISE.test(clean) || publicLeakCheck(clean, redactOpts).length) return '';
  return clean;
}

function safePrefillErrorLines(prefillErrorText, redactOpts) {
  if (!prefillErrorText) return [];
  const clipped = prefillErrorText.length > MAX_PREFILL_ERR_CHARS
    ? prefillErrorText.slice(0, MAX_PREFILL_ERR_CHARS) + '…（已截断）'
    : prefillErrorText;
  const out = [];
  for (const rawLine of clipped.split(/\r?\n/)) {
    const clean = sanitizeForPublicIssue(rawLine, redactOpts).replace(EDITION_SUFFIX_RE, '').replace(/\s+/g, ' ').trim();
    if (!clean || INTERNAL_LOG_NOISE.test(clean) || publicLeakCheck(clean, redactOpts).length) continue;
    out.push(clean.slice(0, ERROR_LINE_MAX));
    if (out.length >= 6) break;
  }
  return out;
}

// 构造面向内源 CodeHub 公开 Issue 的完整负载。
// 返回：{ title, body, category, labels, includeErrors, errorCount, envLine, prefillKind, strippedPrefillErrors, risks, chars, fingerprint }
function buildPublicIssue({
  info = {},
  title = '',
  description = '',
  category = '',
  includeErrors = false,
  logsDir,
  dataDir = logsDir ? path.dirname(logsDir) : '',
  scenes = [],
  ctx = {},
  now = Date.now(),
  fsModule = fs,
  redactOpts,
} = {}) {
  const { user } = splitDescription(description);
  const prefillKind = detectPrefillKind(user);
  const cat = normalizeCategory(category, user);
  const { mainText, prefillErrorText, privateChatText, hasRawTroubleshootReply, hasAvatarContext } = splitPublicDescription(user);
  const hasOnlyStrippedBlocks = !mainText && (!!prefillErrorText || !!privateChatText);
  let desc = '';
  if (mainText) {
    desc = mainText;
  } else if (hasOnlyStrippedBlocks) {
    desc = includeErrors && prefillErrorText ? '遇到问题，详见下方折叠排查信息。' : '';
  } else {
    desc = '（未填写）';
  }
  if (desc.length > MAX_DESC_CHARS) desc = desc.slice(0, MAX_DESC_CHARS) + '…（后面较长，已截断）';
  const cleanDesc = sanitizeForPublicIssue(desc, redactOpts);
  // 公开标题绝不从原始报错或未整理聊天原答里取材：只用手动标题或安全拆分后的公开自然语言摘要。
  const issueTitle = buildIssueTitle({ title, description: mainText, category: cat, redactOpts });

  const where = formatWhere(ctx);
  const catLabel = (CATEGORY_MAP.get(cat) || CATEGORY_MAP.get('bug')).label;
  const envParts = [publicProductVersion(info), friendlyPlatform(info.platform)];
  if (where) envParts.push(`页面：${sanitizeForPublicIssue(where, redactOpts)}`);
  if (cat === 'question') envParts.push(`类型：${catLabel}`);
  // 一键反馈前查版本（2026-12-16）：版本落后仍反馈 / 版本检查失败，写进环境行给维护人分诊；不进标题和指纹，不影响去重。
  if (ctx.versionNote) envParts.push(`版本检查：${sanitizeForPublicIssue(String(ctx.versionNote).replace(/[\r\n]+/g, ' ').slice(0, 200), redactOpts)}`);
  if (info.codeagentVersion) envParts.push(`CodeAgent：${sanitizeForPublicIssue(String(info.codeagentVersion).slice(0, 80), redactOpts)}`);
  if (info.signerFailure) envParts.push(`签名失败：${sanitizeForPublicIssue(String(info.signerFailure).slice(0, 120), redactOpts)}`);
  const envLine = `> 环境：${envParts.join(' · ')}`;

  const blocks = cleanDesc ? [cleanDesc, '', '---', envLine] : ['---', envLine];
  let errorCount = 0;

  if (includeErrors) {
    const upd = safeUpdateLine({ dataDir, fsModule, redactOpts });
    const prefillRows = safePrefillErrorLines(prefillErrorText, redactOpts);
    const errs = logsDir || dataDir
      ? collectPublicErrors({ logsDir, dataDir, scenes, mention: mainText || user, now, fsModule, redactOpts })
      : [];
    errorCount = errs.length + prefillRows.length;
    const detailRows = [];
    if (upd) detailRows.push(`- 上次更新：${upd}`);
    if (prefillRows.length) {
      detailRows.push('- 触发时的报错摘要（已脱敏）：');
      for (const row of prefillRows) detailRows.push(`  - ${row}`);
    }
    if (errs.length) {
      detailRows.push(`- 近期相关报错（最多 ${MAX_PUBLIC_ERRORS} 条）：`);
      for (const e of errs) {
        detailRows.push(`  - \`[${e.label}]\` ${e.text}${e.count > 1 ? ` ×${e.count}` : ''}`);
      }
    }
    if (detailRows.length) {
      blocks.push(
        '',
        '<details>',
        '<summary>展开简要排查信息（已自动脱敏，不含聊天记录与本地路径）</summary>',
        '',
        ...detailRows,
        '',
        '</details>'
      );
    }
  }

  const body = blocks.join('\n').trim() + '\n';
  const risks = publicLeakCheck(`${issueTitle}\n${body}`, redactOpts);
  if (hasRawTroubleshootReply) {
    risks.push('排查会话未整理原始回答（含聊天内容，请改写为简要现象或切到 WeLink 私聊）');
  }
  if (hasOnlyStrippedBlocks && (!includeErrors || !prefillErrorText)) {
    risks.push('当前仅含原始报错或私聊现场，请补充一句公开现象描述，或切到 WeLink 私聊');
  }
  const uniqueRisks = [...new Set(risks)];
  // 指纹只基于公开标题 + 公开自然语言正文，不受动态日志报错条数变化影响（防止 uncertain 写入日志后绕过 10 分钟保护锁）。
  const fingerprint = crypto.createHash('sha256').update(`${issueTitle}\n${cleanDesc}`).digest('hex').slice(0, 16);

  return {
    title: issueTitle,
    body,
    category: cat,
    labels: labelsForCategory(cat),
    includeErrors: !!includeErrors,
    errorCount,
    strippedPrefillErrors: !includeErrors && !!prefillErrorText,
    strippedPrivateContext: hasRawTroubleshootReply || hasAvatarContext,
    envLine,
    prefillKind,
    risks: uniqueRisks,
    chars: body.length,
    fingerprint,
  };
}

module.exports = {
  publicLeakHits,
  ISSUE_CATEGORIES,
  MAX_TITLE_CHARS,
  AUTO_TITLE_CHARS,
  MAX_DESC_CHARS,
  MAX_PUBLIC_ERRORS,
  sanitizeForPublicIssue,
  publicLeakCheck,
  friendlyPlatform,
  publicProductVersion,
  detectPrefillKind,
  splitPublicDescription,
  inferCategory,
  normalizeCategory,
  labelsForCategory,
  buildIssueTitle,
  collectPublicErrors,
  buildPublicIssue,
};
