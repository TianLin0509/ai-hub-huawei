'use strict';
// 员工助手技能导入后的「HUB-H 适配改写」（2026-12-22）。
// 员工助手的技能正文里会用它自带的命令行（weclaw-cli、clouddocs-cli、welink-cli）、本机服务接口（3008/3009）、
// 「```file」文件卡片和它自己的工具名（ask_user_question 等）。原样放进 Claude Code / Codex / CodeAgent 会找不到。
// 这里按规则把能可靠对应上的改成 HUB-H 里能跑的写法；拿不准的保留原文并照实列出（partial），不冒充「能用」。
//
// 约定：rewriteSkill 是纯函数、同步，不写盘、不联网、不起进程；rewriteDir 只读写给定目录里的文本文件。
// 盘点依据（黄区员工助手 60 个技能，只回次数）：welink-cli 513 次 / 18 个技能，weclaw-cli 343 / 9，clouddocs-cli 40 / 2，
// 本机 3008 接口 37 / 10，ask_user_question 26 / 2，内嵌浏览器 13 / 5，file 卡片 4 / 4，Onebox 上传 4 / 2。
// 审查第 1 轮（Codex）后重写：命令只在「命令位置」按所在语言改写；改不准的保留原文并列出；已改写过的再跑会重新判定。

const fs = require('node:fs');
const path = require('node:path');
const rules = require('./rules');

const RULES_VERSION = '2026-12-22.5';
const MARK_BEGIN = '<!-- hubh-compat:begin -->';
const MARK_END = '<!-- hubh-compat:end -->';
const BUNDLED_DIR = ['resources', 'bundled', 'opencode'];
const CLIS = {
  'weclaw-cli': { exe: 'weclaw-cli.exe', env: 'weclawCli', label: '员工助手命令行 weclaw-cli' },
  'clouddocs-cli': { exe: 'clouddocs-cli.exe', env: 'clouddocsCli', label: '员工助手云文档命令行 clouddocs-cli' },
  'welink-cli': { exe: 'welink-cli.exe', env: 'welinkCli', label: 'WeLink 命令行 welink-cli' },
};
const CLI_NAMES = Object.keys(CLIS);
// 各命令行的一级子命令（员工助手命令行帮助、welink-cli 帮助）。代码里「命令名 + 子命令」不论在行的哪个位置都按调用处理。
const SUBCMDS = {
  'weclaw-cli': 'agent|compose|faq|knowledge|meeting|search|todo|watch|welink|wenote|whoami',
  'clouddocs-cli': 'page|node|space|docbase|auth',
  'welink-cli': 'im|meeting|calendar|mail|search|contact|onebox|auth|version|chat|config',
};
const COMMENT_LINE = /^[ \t]*(?:#|\/\/|::|REM\b)/i;
const midRe = cli => new RegExp(`(?<![\\w./\\\\@"'-])${cli.replace(/-/g, '\\-')}(?:\\.exe)?(?=[ \\t]+(?:${SUBCMDS[cli]})\\b)`, 'g');
const TEXT_EXT = /\.(?:md|markdown|txt|py|js|mjs|cjs|ts|ps1|psm1|sh|bash|bat|cmd)$/i;
const LANG_OF_EXT = { py: 'python', js: 'js', mjs: 'js', cjs: 'js', ts: 'js', ps1: 'powershell', psm1: 'powershell', sh: 'shell', bash: 'shell', bat: 'cmd', cmd: 'cmd' };
const LANG_ALIAS = { bash: 'shell', sh: 'shell', shell: 'shell', zsh: 'shell', console: 'shell', '': 'shell', text: 'shell',
  powershell: 'powershell', ps1: 'powershell', pwsh: 'powershell', ps: 'powershell', cmd: 'cmd', bat: 'cmd', batch: 'cmd',
  python: 'python', py: 'python', javascript: 'js', js: 'js', node: 'js', typescript: 'js', ts: 'js' };

// 对应不上、只能照实列出的用法（rules.js DEPS 里这几类改写不了）。suggestion 写给用户看的下一步。
const UNMAPPED = [
  { key: 'todoAgent', re: /\btodoAgent\b/, label: '员工助手的待办代理 todoAgent', reason: 'HUB-H 没有这个工具',
    suggestion: '可以让 AI 用「weclaw-cli agent task "…"」把这一步交给员工助手代办' },
  { key: 'desktop_discover', re: /\bdesktop_discover\b/, label: '员工助手的桌面发现工具 desktop_discover', reason: 'HUB-H 没有这个工具',
    suggestion: '这一步请在员工助手里做' },
  { key: 'myAgentWebFetch', re: /\bmyAgentWebFetch\b/, label: '员工助手的内网网页读取 myAgentWebFetch', reason: 'HUB-H 里没有同名工具',
    suggestion: '读 W3 页面可改用 HUB-H 的 w3_read_page 工具（命令行 hub w3 read <链接>）' },
  { key: 'inner-browser', re: /inner[-_]browser|inner_scripts|\.tool\.js\b|recorder_panel/i, label: '员工助手内嵌浏览器脚本',
    reason: 'HUB-H 没有员工助手的内嵌浏览器和录制回放', suggestion: '这类网页办事技能请在员工助手里用，或让 AI 用「weclaw-cli agent task "…"」交给员工助手' },
];
// 员工助手本机服务：员工助手装着并开着就能用（不改写法）；没装就用不了。
const AGENT_SERVICE_RE = /(?:localhost|127\.0\.0\.1|\[::1\]):300[89]\b(?!\/v1\/onebox\/upload)|\{agentBase\}(?!\/v1\/onebox\/upload)|AGENT_HTTP_BASE_URL|WECLAW_AGENT_BASE_URL/g;
const ONEBOX_UPLOAD_RE = /onebox\/upload|onebox_file_id/g;

function bundledPath(install, exe) {
  if (!install) return '';
  return path.win32.join(path.win32.dirname(install), ...BUNDLED_DIR, exe);
}

/**
 * 探测本机：员工助手装在哪、自带命令行在不在、welink-cli 是否在 PATH 上。只查文件是否存在，不起进程。
 * 返回 { install, weclawCli, clouddocsCli, welinkCli, welinkOnPath }，缺的为 null / ''。
 * welinkCli 在 PATH 上时可能是 .exe、.cmd 或 .ps1（npm 全局装的），改写时 PATH 上的不写路径。
 */
function probeEnv({ env = process.env, exists = fs.existsSync, findInstall = null } = {}) {
  const ok = file => { try { return !!file && exists(file); } catch { return false; } };
  let install = '';
  try { install = (findInstall || require('../weclaw-link').findInstall)({ env, exists }) || ''; } catch { install = ''; }
  const bundled = name => { const p = bundledPath(install, CLIS[name].exe); return ok(p) ? p : null; };
  let onPath = null;
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).map(d => d.replace(/^"|"$/g, '')).filter(Boolean);
  outer: for (const d of dirs) {
    for (const n of ['welink-cli.exe', 'welink-cli.cmd', 'welink-cli.ps1', 'welink-cli']) {
      const p = path.join(d, n);
      if (ok(p)) { onPath = p; break outer; }
    }
  }
  return { install: install || '', weclawCli: bundled('weclaw-cli'), clouddocsCli: bundled('clouddocs-cli'), welinkCli: onPath || bundled('welink-cli'), welinkOnPath: !!onPath };
}

// 改写目标：PATH 上已有的 welink-cli 不写路径（null＝写法不变）；其余要本机绝对路径，没有就 undefined（改不了）。
function targetOf(cli, env) {
  if (cli === 'welink-cli' && env.welinkOnPath) return null;
  return env[CLIS[cli].env] || undefined;
}

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fwd = p => String(p).replace(/\\/g, '/');
// 命令位置：行首（可带 $ 提示符、@）、管道/串联之后、$( 或反引号之后。前面是 = / \ . 字母数字的都不算（URL 参数、路径、文件名、包名）。
const CMD_PREFIX = String.raw`(^[ \t]*(?:\$[ \t]+|>[ \t]*|@)?|(?:\|\||&&|[|;&]|\$\(|\(|\b(?:if|then|else|elif|do|while|until)[ \t]|![ \t]|\$\w+[ \t]*=)[ \t]*)`;
const cmdRe = cli => new RegExp(`${CMD_PREFIX}(["']?)${esc(cli)}(?:\\.exe)?\\2(?=[ \\t]|$)`, 'gm');
// 散文里的裸命令名（不在命令位置，例如「用 weclaw-cli 查」）：只统计，不改。
const proseRe = cli => new RegExp(`(?<![\\w./\\\\@=-])${esc(cli)}(?:\\.exe)?(?![\\w./\\\\-])`, 'g');
// 外层是单引号时参数里可以有双引号，反之亦然（execSync('weclaw-cli search --text "联调"')）。
const scriptLitRe = cli => new RegExp(`(?<!(?:require|import)\\(\\s*|from\\s+|import\\s+)(?:(')${esc(cli)}(?:\\.exe)?((?:[ \\t][^'\\n]*)?)'|(")${esc(cli)}(?:\\.exe)?((?:[ \\t][^"\\n]*)?)")`, 'g');

// 按语言把命令位置上的命令名换成本机绝对路径。返回 { text, count }。
function rewriteCommands(text, lang, cli, target) {
  let count = 0;
  const out = text.replace(cmdRe(cli), (m, pre, _quote, offset, whole) => {
    if (lang === 'powershell') {
      // PowerShell：带引号的路径作命令要加调用符 &；前面已有 & 的不重复加。
      const already = /&[ \t]*$/.test(whole.slice(0, offset) + pre);
      count++; return `${pre}${already ? '' : '& '}"${target}"`;
    }
    if (lang === 'cmd') { count++; return `${pre}"${target}"`; }
    if (lang === 'shell') { count++; return `${pre}"${fwd(target)}"`; }
    return m;
  });
  // 行中间的「命令名 + 子命令」（如「命令：weclaw-cli welink group-info …」）：Bash、cmd 里同样换成带引号的路径；注释行不动。
  // PowerShell 行中间多半在字符串里，加 & 会改坏，不动（残留检查会把它列出来）。
  if (lang !== 'shell' && lang !== 'cmd') return { text: out, count };
  const path2 = lang === 'shell' ? fwd(target) : target;
  const out2 = out.split('\n').map(line => COMMENT_LINE.test(line) ? line : line.replace(midRe(cli), () => { count++; return `"${path2}"`; })).join('\n');
  return { text: out2, count };
}

// Python / JS 里的调用：参数数组里的命令名字面量、整条命令字符串（shell=True / execSync）。require/import 的模块名不动。
function rewriteScriptCalls(text, cli, target) {
  let count = 0;
  const escaped = String(target).replace(/\\/g, '\\\\');
  const out = text.replace(scriptLitRe(cli), (_m, q1, r1, q2, r2) => {
    const q = q1 || q2, rest = q1 ? r1 : r2;
    count++;
    if (!rest) return `${q}${escaped}${q}`;
    // 整条命令字符串：路径带空格，要再包一层引号。
    return q === '"' ? `"\\"${escaped}\\"${rest}"` : `'"${escaped}"${rest}'`;
  });
  // 其他形式（变量拼接、模板字符串）里还剩的命令名：拿不准，只计数。
  const unsafe = (out.match(new RegExp(`(?<![\\w./\\\\@'"-])${esc(cli)}(?:\\.exe)?(?![\\w./\\\\'"-])`, 'g')) || []).length;
  return { text: out, count, unsafe };
}

// Markdown：按代码块分段（```lang … ```），每段按它的语言处理。
function splitFences(text) {
  const parts = [];
  const re = /^([ \t]*)(```+|~~~+)[ \t]*([\w+-]*)[^\n]*\n([\s\S]*?)^\1\2[ \t]*$/gm;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push({ kind: 'prose', text: text.slice(last, m.index) });
    const head = m[0].slice(0, m[0].indexOf('\n') + 1);
    parts.push({ kind: 'fence', lang: m[3].toLowerCase(), open: head, body: m[4], close: m[0].slice(head.length + m[4].length) });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ kind: 'prose', text: text.slice(last) });
  return parts;
}

// 代码块外：行首（可带列表符号）紧跟子命令的命令行，如「weclaw-cli welink group-info …」，按 shell 写法改。
const proseCmdRe = cli => new RegExp(`^([ \\t]*(?:[-*+][ \\t]+|\\d+[.)][ \\t]+)?)${esc(cli)}(?:\\.exe)?(?=[ \\t]+[a-z][\\w-]*)`, 'gm');
// 代码块外的行内代码 `weclaw-cli …`：按 shell 写法改。
function rewriteInline(prose, cli, target, add) {
  prose = prose.replace(proseCmdRe(cli), (_m, pre) => { add(1); return `${pre}"${fwd(target)}"`; });
  // 句子里的「命令名 + 子命令」（如「请先执行 weclaw-cli whoami 检查身份」）AI 会照着跑，也改；标题行只是提及，不动。
  return prose.split('\n').map(line => line.split(/(`[^`\n]+`)/).map((seg, i) => {
    if (i % 2) { const r = rewriteCommands(seg.slice(1, -1), 'shell', cli, target); add(r.count); return '`' + r.text + '`'; }
    return COMMENT_LINE.test(line) ? seg : seg.replace(midRe(cli), () => { add(1); return `"${fwd(target)}"`; });
  }).join('')).join('\n');
}

function rewriteMarkdownCli(text, cli, target) {
  let done = 0, unsafe = 0;
  const out = splitFences(text).map(p => {
    if (p.kind === 'prose') return rewriteInline(p.text, cli, target, n => { done += n; });
    const lang = LANG_ALIAS[p.lang];
    if (lang === 'python' || lang === 'js') { const r = rewriteScriptCalls(p.body, cli, target); done += r.count; unsafe += r.unsafe; return p.open + r.text + p.close; }
    if (lang) { const r = rewriteCommands(p.body, lang, cli, target); done += r.count; return p.open + r.text + p.close; }
    return p.open + p.body + p.close;
  }).join('');
  return { text: out, count: done, unsafe };
}

// 改写后仍在命令位置上的裸命令名个数（Markdown 只看代码块与行内代码；散文里的提及不算）。
function countLeftCommands(text, cli, fileLang) {
  // 不靠命令位置正则：代码里只要还剩裸命令名（不是路径的一部分、不是包名），就算没改成，免得漏改时两边一起漏。
  // 只算「像调用」的：后面跟子命令或参数；注释行里的提及、句子里单独出现的命令名不算。
  const re = new RegExp(`(?<![\\w./\\\\@-])${esc(cli)}(?:\\.exe)?(?=[ \\t]+(?:[a-z][\\w-]*|-)|['"\\]),])`, 'g');
  const strip = t => t.replace(/(?:require|import)\s*\(\s*(['"])[^'"\n]*\1\s*\)|from\s+(['"])[^'"\n]*\2/g, '')
    .split('\n').filter(line => !COMMENT_LINE.test(line)).join('\n');
  if (fileLang) return (strip(text).match(re) || []).length;
  let n = 0;
  for (const p of splitFences(text)) {
    if (p.kind === 'prose') { n += (p.text.match(proseCmdRe(cli)) || []).length; for (const m of p.text.matchAll(/`([^`\n]+)`/g)) n += (m[1].match(re) || []).length; continue; }
    const lang = LANG_ALIAS[p.lang];
    if (lang) n += (strip(p.body).match(re) || []).length;
  }
  return n;
}

function lineAt(text, index) { return text.slice(0, Math.max(0, index)).split('\n').length; }

function stripPreamble(text) {
  const s = String(text || '');
  const a = s.indexOf(MARK_BEGIN), b = s.indexOf(MARK_END);
  if (a !== 0 || b < 0) return s;
  return s.slice(b + MARK_END.length).replace(/^\r?\n/, '');
}

/**
 * 改写一个技能。texts：{ 相对路径: 文本 }，SKILL.md 只放正文（不含 --- 头）。env：probeEnv() 的结果。
 * lineOffsets：{ 相对路径: 正文前被去掉的行数 }，报告行号时补上，行号指原文件里的行。skipped：调用方没读到的文件 [{file, reason}]。
 * 返回 { rulesVersion, texts（只含要写回的文件）, applied, unmapped, verdict, detail }。
 */
function rewriteSkill({ name = '', texts = {}, lineOffsets = {}, skipped = [] } = {}, env = {}) {
  const out = {}, applied = [], unmapped = [], flags = new Set();
  let needsWeclaw = false;
  const note = (rule, label, file, count, keep = false) => {
    if (!count) return;
    const hit = applied.find(a => a.rule === rule && a.file === file);
    if (hit) hit.count += count; else applied.push({ rule, label, file, count, keep });
  };
  const miss = (usage, label, file, text, index, reason, suggestion, count = 1) => {
    const hit = unmapped.find(u => u.usage === usage && u.file === file);
    if (hit) { hit.count += count; return; }
    unmapped.push({ usage, label, file, line: index >= 0 ? lineAt(text, index) + (lineOffsets[file] || 0) : 0, count, reason, suggestion });
  };
  for (const s of skipped) miss('unchecked', '没检查到的文件', s.file, '', -1, s.reason, '确认这个文件不含员工助手专属用法，或转成 UTF-8 后重新导入');

  for (const [rel, raw] of Object.entries(texts)) {
    if (typeof raw !== 'string' || !(rel === 'SKILL.md' || TEXT_EXT.test(rel))) continue;
    // 已改写过：去掉旧前言后重新判定（补装命令行后可重试；依赖与对应不上的项照样重新统计）。
    const original = rel === 'SKILL.md' ? stripPreamble(raw) : raw;
    if (rel === 'SKILL.md' && original !== raw) {
      // 旧前言里记着的、改写后就看不出来的改动（file 卡片、ask_user_question）：重跑时照样保留这两条说明。
      const old = raw.slice(0, raw.length - original.length);
      if (old.includes('已生成：<文件绝对路径>')) flags.add('file-card');
      if (old.includes('ask_user_question')) flags.add('ask');
    }
    const ext = ((rel.match(/\.([a-z0-9]+)$/i) || [])[1] || 'md').toLowerCase();
    const fileLang = LANG_OF_EXT[ext];
    let text = original;

    if (env.welinkOnPath) {
      // 之前改成了员工助手自带的 welink-cli，现在 PATH 上有 HUB-H 装的：换回裸命令名（审查第 2 轮）。
      const before = text;
      text = text.replace(/(?:&[ \t]*)?"[^"\n]*[\\/]welink-cli\.exe"/g, 'welink-cli').replace(/(['"])[^'"\n]*\\\\welink-cli\.exe\1/g, '$1welink-cli$1');
      if (text !== before) note('welink-cli-unbundle', 'welink-cli 换回 HUB-H 安装的那份', rel, 1);
    }
    for (const cli of CLI_NAMES) {
      const target = targetOf(cli, env);
      const already = (text.match(new RegExp(`[\\\\/]${esc(CLIS[cli].exe)}`, 'gi')) || []).length;
      let done = 0, unsafe = 0;
      if (target) {
        const r = fileLang === 'python' || fileLang === 'js' ? rewriteScriptCalls(text, cli, target)
          : fileLang ? rewriteCommands(text, fileLang, cli, target) : rewriteMarkdownCli(text, cli, target);
        text = r.text; done = r.count; unsafe = r.unsafe || 0;
      } else if (fileLang === 'python' || fileLang === 'js') {
        unsafe = 0;
      }
      const left = countLeftCommands(text, cli, fileLang);
      const mentions = (original.match(proseRe(cli)) || []).length;
      if (!done && !already && !left && !mentions && !unsafe) continue;
      if (done) { note(`${cli}-path`, `${CLIS[cli].label} 改成本机绝对路径`, rel, done); flags.add('abs'); }
      if (already) flags.add('abs'); // 之前已改成本机绝对路径：重跑时前言照样写这一条
      if (target === null) { note('welink-cli-keep', 'welink-cli（用 HUB-H 安装的 WeLink 命令行）', rel, Math.max(1, (original.match(cmdRe(cli)) || []).length), true); flags.add('welink-path'); }
      else needsWeclaw = true; // 用员工助手自带的命令行（或已改成它的绝对路径）：要员工助手已登录
      // 本机没有这个命令行：凡是用到（含散文里的提及）都算对应不上；有命令行时只有没改成的调用才算。
      if ((left || (target === undefined && (mentions || already))) && target !== null) {
        const at = original.search(cmdRe(cli));
        miss(cli, CLIS[cli].label, rel, original, at >= 0 ? at : original.search(proseRe(cli)),
          target ? '这处调用的写法认不出，没法自动改' : '本机没找到这个命令行',
          target ? '运行时让 AI 用本机绝对路径调用，或手动改这一行'
            : cli === 'welink-cli' ? '在 HUB-H 的「组件」里安装 WeLink 命令行后重新导入' : '装好员工助手后重新导入', left || mentions || already);
      }
      if (unsafe) miss(`${cli}-dynamic`, `${CLIS[cli].label}（脚本里拼出来的调用）`, rel, original, original.search(proseRe(cli)),
        '脚本里用变量或模板拼命令，没法可靠改写', '需手动把命令换成本机绝对路径', unsafe);
    }

    if (!fileLang) {
      // file 卡片：有本地路径的改成代码块外一行「已生成：<路径>」（HUB-H 据此识别成果，见 core/completion-artifacts.js）。
      text = text.replace(/^([ \t]*)```file[ \t]*\r?\n([\s\S]*?)^\1```[ \t]*$/gm, (m, ind, body) => {
        let data = null;
        try { data = JSON.parse(body.trim()); } catch { data = null; }
        if (data && typeof data === 'object' && typeof data.path === 'string' && data.path.trim()) {
          note('file-card', '文件卡片改成「已生成：<路径>」一行', rel, 1); flags.add('file-card');
          return `${ind}已生成：${data.path.trim()}`;
        }
        miss('file-card', '没有本地路径的文件卡片（如只有 Onebox 文件编号）', rel, original, original.indexOf('```file'),
          'HUB-H 不显示这种文件卡片，也拿不到本地路径', '让技能把文件存到本地，回复里写「已生成：<绝对路径>」');
        return m;
      });
      // 「输出 file 卡片」的说法（前面不能紧挨字母，免得把 profile 之类当成 file）
      text = text.replace(/(?<![A-Za-z])file\s*(?:卡片|代码块)/gi, () => { note('file-card-wording', '「输出 file 卡片」的要求改成 HUB-H 的写法', rel, 1); flags.add('file-card'); return '「已生成：<绝对路径>」一行（写在代码块外）'; });
      // ask_user_question 工具名（文件名 ask_user_question.md 之类不动）
      text = text.replace(/(?:调用|使用|用)?[ \t]*(`?)(?<![\w/\\.-])ask_user_question\1(?![\w./\\-])(?:[ \t]*工具)?/g, () => { note('ask-user', 'ask_user_question 改成直接问用户', rel, 1); flags.add('ask'); return '直接问用户'; });
    }

    const hasWeclaw = !!(env.install || env.weclawCli);
    // Onebox 上传：HUB-H 交付的是本地文件路径，上传这一步不自动删（写法各异，删不准），照实列出（审查第 2 轮）。
    const up = (original.match(ONEBOX_UPLOAD_RE) || []).length;
    if (up) miss('onebox-upload', '经员工助手上传 Onebox', rel, original, original.search(ONEBOX_UPLOAD_RE),
      'HUB-H 交付的是本地文件路径，不经员工助手上传', '运行时让 AI 跳过上传、直接给出「已生成：<绝对路径>」；确实要 Onebox 链接时打开员工助手再用', up);
    for (const [key, re, label, alt] of [
      ['agent-service', AGENT_SERVICE_RE, '员工助手本机服务接口', '装好员工助手后重新导入']]) {
      const n = (original.match(re) || []).length;
      if (!n) continue;
      if (hasWeclaw) { needsWeclaw = true; flags.add('service'); note(key, `${label}（员工助手开着就能用）`, rel, n, true); }
      else miss(key, label, rel, original, original.search(re), '本机没装员工助手', alt, n);
    }
    for (const u of UNMAPPED) {
      const g = new RegExp(u.re.source, u.re.flags + 'g');
      const n = (original.match(g) || []).length + (u.re.test(rel) ? 1 : 0);
      if (n) miss(u.key, u.label, rel, original, original.search(u.re), u.reason, u.suggestion, n);
    }
    if (text !== original || original !== raw) out[rel] = text;
  }
  // 员工助手里要委托执行的技能（rules.js DELEGATE_NAMES）：照实列出。
  if (rules.useTier({ names: [name], deps: [] }) === 'delegate')
    miss('delegate', '离不开员工助手宿主能力的技能', 'SKILL.md', '', -1, '要员工助手的内嵌浏览器、登录态或 Onebox 办公套件', '请在员工助手里用这个技能');

  if (typeof texts['SKILL.md'] === 'string') {
    const body = out['SKILL.md'] ?? stripPreamble(texts['SKILL.md']);
    out['SKILL.md'] = flags.size ? preamble(flags) + body : body;
    if (out['SKILL.md'] === texts['SKILL.md']) delete out['SKILL.md'];
  }
  const verdict = unmapped.length ? 'partial' : needsWeclaw ? 'needs-weclaw' : 'ready';
  return { rulesVersion: RULES_VERSION, texts: out, applied, unmapped, verdict, detail: detailLines({ applied, unmapped, verdict }), name };
}

// 前言只写这次真做了的事。
function preamble(flags) {
  const lines = [MARK_BEGIN, '> **在 HUB-H 里运行（导入时自动生成，规则版本 ' + RULES_VERSION + '）**'];
  if (flags.has('abs')) lines.push('> - 本技能里的员工助手命令行已改成本机绝对路径（员工助手安装目录里自带的那份），需要员工助手已登录。');
  if (flags.has('welink-path')) lines.push('> - `welink-cli` 用 HUB-H 已安装的 WeLink 命令行；提示未登录时运行 `welink-cli auth login`，按提示在浏览器里登录。');
  if (flags.has('service')) lines.push('> - 用到员工助手的本机服务（3008/3009 端口）：运行前确认员工助手已打开并登录。');
  if (flags.has('file-card')) lines.push('> - 交付文件时在回复里单独写一行「已生成：<文件绝对路径>」，不要放进代码块；HUB-H 会把它显示成可点开的成果。');
  if (flags.has('ask')) lines.push('> - 需要用户确认或补充信息时，直接在回复里问用户，等用户回答后再继续（HUB-H 没有 ask_user_question 工具）。');
  lines.push(MARK_END, '');
  return lines.join('\n');
}

function detailLines({ applied, unmapped, verdict }) {
  const head = verdict === 'ready' ? '已自动适配 HUB-H，可以直接用'
    : verdict === 'needs-weclaw' ? '已自动适配 HUB-H；运行时需要员工助手已打开并登录'
      : `有 ${unmapped.length} 类用法在 HUB-H 里用不了或没检查，其余已自动适配`;
  const lines = [head];
  const merged = new Map();
  for (const a of applied) {
    const key = (a.keep ? '照原样能用：' : '已自动改写：') + a.label;
    merged.set(key, (merged.get(key) || 0) + a.count);
  }
  for (const [label, count] of merged) lines.push(`${label}（${count} 处）`);
  for (const u of unmapped) lines.push(`用不了：${u.label}（${u.file}${u.line ? ' 第 ' + u.line + ' 行' : ''}${u.count > 1 ? '，共 ' + u.count + ' 处' : ''}）——${u.reason}。${u.suggestion}`);
  return lines;
}

// SKILL.md 头：可带 UTF-8 BOM、分隔线后可有空格，与 rules.js 的头解析口径一致。
const HEAD_RE = /^(\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$))/;
// ignoreBOM：保留 BOM，原样写回（技能头解析认带 BOM 的头）。
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * 已落盘的技能目录（官方 agc 安装、社区安装）就地改写：原文件另存为 <文件>.weclaw-orig。
 * 只碰 UTF-8 文本文件；读不了、太大、非 UTF-8、超过文件数上限的记为「没检查」，结果降为 partial。
 */
function rewriteDir(dir, env = {}, { fsImpl = fs, maxFiles = 400, maxBytes = 2 * 1024 * 1024 } = {}) {
  const texts = {}, skipped = [];
  let seen = 0;
  const walk = (d, rel) => {
    let list = [];
    try { list = fsImpl.readdirSync(d, { withFileTypes: true }); } catch (error) { skipped.push({ file: rel || '.', reason: `目录读不了（${error.code || error.message}）` }); return; }
    for (const e of list) {
      const r = rel ? `${rel}/${e.name}` : e.name, abs = path.join(d, e.name);
      if (e.isSymbolicLink && e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (!/^(?:node_modules|\.git|__pycache__|\.venv|venv)$/i.test(e.name)) walk(abs, r); continue; }
      if (!(r === 'SKILL.md' || TEXT_EXT.test(r)) || /\.weclaw-orig$/.test(r)) continue;
      if (++seen > maxFiles) { skipped.push({ file: r, reason: `文件太多，超过 ${maxFiles} 个的没检查` }); continue; }
      try {
        const buf = fsImpl.readFileSync(abs);
        if (buf.length > maxBytes) { skipped.push({ file: r, reason: '文件太大，没检查' }); continue; }
        texts[r] = utf8.decode(buf);
      } catch (error) { skipped.push({ file: r, reason: error instanceof TypeError ? '不是 UTF-8 编码，没改' : `读不了（${error.code || error.message}）` }); }
    }
  };
  walk(dir, '');
  let head = '';
  const lineOffsets = {};
  if (typeof texts['SKILL.md'] === 'string') {
    const m = texts['SKILL.md'].match(HEAD_RE);
    if (m) { head = m[1]; texts['SKILL.md'] = texts['SKILL.md'].slice(head.length); lineOffsets['SKILL.md'] = head.split('\n').length - 1; }
  }
  const result = rewriteSkill({ name: path.basename(dir), texts, lineOffsets, skipped: skipped.slice(0, 20) }, env);
  const failed = new Set();
  for (const [rel, text] of Object.entries(result.texts)) {
    const abs = path.join(dir, ...rel.split('/'));
    try {
      if (!fsImpl.existsSync(abs + '.weclaw-orig')) fsImpl.copyFileSync(abs, abs + '.weclaw-orig');
      fsImpl.writeFileSync(abs, rel === 'SKILL.md' ? head + text : text, 'utf8');
    } catch (error) {
      failed.add(rel);
      result.unmapped.push({ usage: 'write', label: '改写结果没写进去', file: rel, line: 0, count: 1, reason: String(error && error.message || error), suggestion: '重新安装这个技能' });
    }
  }
  if (failed.size) {
    result.applied = result.applied.filter(a => !failed.has(a.file));
    result.verdict = 'partial'; result.detail = detailLines(result);
  }
  return result;
}

/** 改完还剩「裸命令名 + 子命令」没换成路径的（PATH 上有的 welink-cli 本来就不用换）。 */
function hasBareCommand(text, env = {}) {
  const lines = stripPreamble(text).split('\n').filter(l => !COMMENT_LINE.test(l));
  return CLI_NAMES.some(cli => targetOf(cli, env) !== null && lines.some(l => new RegExp(midRe(cli).source).test(l)));
}
/** 改写后在这台电脑上能不能直接用：全部对应上，或只差员工助手登录且本机装着它的命令行。 */
function usable(result, env = {}) {
  return result.verdict === 'ready' || (result.verdict === 'needs-weclaw' && !!env.weclawCli);
}
/** 给界面看的摘要；这个技能没用到员工助手专属用法时返回 null（不打扰）。 */
function summary(result) {
  return result && (result.applied.length || result.unmapped.length || result.verdict !== 'ready')
    ? { rulesVersion: result.rulesVersion, verdict: result.verdict, detail: result.detail } : null;
}

const BACKUP = '.weclaw-orig';
const SKIP_DIR = /^(?:node_modules|\.git|__pycache__|\.venv|venv)$/i;
/** 文件改写前的原件：有备份取备份；SKILL.md 当前不是改写过的（用户换过），以它自己为准。 */
function originalOf(file, fsImpl) {
  const now = fsImpl.readFileSync(file);
  return fsImpl.existsSync(file + BACKUP) && (path.basename(file) !== 'SKILL.md' || now.includes(MARK_BEGIN)) ? fsImpl.readFileSync(file + BACKUP) : now;
}
/** 两边文件一一对应、改写前的内容也一样，才算同一版（只看 SKILL.md 会漏掉附件的更新和删除）。备份、可重建目录不算。 */
function sameOriginal(from, to, fsImpl = fs) {
  const own = d => fsImpl.readdirSync(d, { withFileTypes: true }).filter(e => !e.name.endsWith(BACKUP) && !(e.isDirectory() && SKIP_DIR.test(e.name))).map(e => e.name);
  const source = new Set(own(from));
  if (own(to).some(name => !source.has(name))) return false;
  return fsImpl.readdirSync(from, { withFileTypes: true }).every(e => {
    const a = path.join(from, e.name), b = path.join(to, e.name);
    if (e.isSymbolicLink() || e.name.endsWith(BACKUP)) return true;
    if (e.isDirectory()) return SKIP_DIR.test(e.name) || (fsImpl.existsSync(b) && sameOriginal(a, b, fsImpl));
    return fsImpl.existsSync(b) && originalOf(a, fsImpl).equals(originalOf(b, fsImpl));
  });
}
/** 官方命令行刚重装过的目录：正文已是新版，上一版的改写备份作废，否则下次比对会拿旧版当原件。 */
function dropStaleBackups(dir, fsImpl = fs) {
  if (fsImpl.readFileSync(path.join(dir, 'SKILL.md')).includes(MARK_BEGIN)) return; // 没有真的重写，备份仍有效
  const walk = d => { for (const e of fsImpl.readdirSync(d, { withFileTypes: true })) {
    const abs = path.join(d, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) { if (!SKIP_DIR.test(e.name)) walk(abs); }
    else if (e.name.endsWith(BACKUP)) fsImpl.rmSync(abs, { force: true });
  } };
  walk(dir);
}
/**
 * 装完后对每个落盘目录各改写一次（官方、社区安装共用）。改写出错只记日志，不影响「已装上」的事实。
 * 返回最差那一处的摘要；都没用到员工助手专属用法时返回 null。
 */
function rewriteInstalled(dirs, env, { fsImpl = fs, log = () => {} } = {}) {
  let worst = null;
  const rank = { ready: 0, 'needs-weclaw': 1, partial: 2 };
  for (const dir of new Set(dirs)) {
    try {
      const s = summary(rewriteDir(dir, env, { fsImpl }));
      if (s && (!worst || rank[s.verdict] > rank[worst.verdict])) worst = s;
    } catch (error) {
      log('技能适配没做完：' + (error.code || error.message));
      worst = { rulesVersion: RULES_VERSION, verdict: 'partial', detail: ['适配 HUB-H 没做完，里面的员工助手专属用法可能用不了，可重新安装一次'] };
    }
  }
  return worst;
}

module.exports = { TEXT_EXT, stripPreamble, hasBareCommand, usable, summary, sameOriginal, dropStaleBackups, rewriteInstalled, RULES_VERSION, MARK_BEGIN, MARK_END, probeEnv, rewriteSkill, rewriteDir, bundledPath };
