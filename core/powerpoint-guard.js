'use strict';
// PowerPoint 底线，覆盖全部会话（2026-12-11）。
// 起因：同事反馈在普通 CodeAgent 会话里让 AI 做 PPT，自己开着的 PPT 被关、之后 PowerPoint 打不开（内源 Issue #93 等）。
// 此前的防护只盖住了 PPT 页、做页、公司桥和组队成员：普通会话默认走卡片（共享 serve），系统提示里没有这条底线，
// 终端方式那条 PreToolUse hook 在 serve 下又不执行（core/member-card-serve.js 文件头）。这里补两层：
//   ① 系统提示：由 session-manager hubRulesSystemPrompt 作为附加段带上（规则页全关也带，终端与卡片同一份文件）。
//   ② 卡片的硬拦截：共享 serve 的启动叠加设置（--settings）里写 permissions.deny（卡片成员 serve 不加，由成员守卫精判），
//      按字面拦「按进程名结束 PowerPoint」和「命令里直接退出 PowerPoint」。
// 残余盲区（须明示）：deny 只看命令字面，先写成脚本文件再执行、变量拼接都看不见，这部分只能靠 ① 的提示；
//   「不覆盖原稿」同样只靠提示（模型用 python-pptx 保存时命令里看不到目标文件）。
// AI_HUB_PPT_HOOK=0 与终端 hook 同一开关：一并关掉 ② 的 deny（① 的提示照常带）。
const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { POWERPOINT_RULE } = require('./company-assistant/ppt-instructions');

const LABEL = 'PowerPoint 底线';
// 卡片里命令行直接写的「退出 PowerPoint」一律被 deny 拦下（连判空后的退出也拦，字面规则分不出）：提前告诉模型怎么改。
const CARD_NOTE = '在命令里直接写退出 PowerPoint（.Quit）、按进程名结束 POWERPNT 会被 Hub 直接拦下：被拦后去掉退出那一步，只关闭自己打开的那一份即可，不要改写成脚本文件或拼接字符串绕过。';
const PROMPT_TEXT = ['## PowerPoint 底线 / PowerPoint safety', POWERPOINT_RULE, CARD_NOTE].join('\n');
const PROMPT_VERSION = createHash('sha256').update(PROMPT_TEXT, 'utf8').digest('hex').slice(0, 12);

// 附加段（team-guide joinExtras 的格式）。每个会话都带：用户随时可能开着别的 PPT。
function promptSection() { return { label: LABEL, text: PROMPT_TEXT, version: PROMPT_VERSION }; }

// deny 按字面匹配、可能区分大小写：关键词各写常见的几种大小写。
const cases = word => [...new Set([word, word.toLowerCase(), word.toUpperCase(), word[0].toUpperCase() + word.slice(1).toLowerCase()])];
const PROC = [...cases('powerpnt'), 'PowerPnt'];
// 结束进程的写法：taskkill、Stop-Process / spps、kill -Name（PowerShell 别名）、.Kill()、pskill。
// 不写裸的 kill：skills、Skill 这类词里也有，grep 技能文件里的 POWERPNT 会被误拦。
// 12-11 急修：规则中间不能带括号（CodeAgent 报 Mismatched parentheses 并跳过整条），.Kill 等不写左括号。
// 复审 12-11 补：TaskKill、管道里的 | kill、.CloseMainWindow()、.Terminate()、Invoke-CimMethod；spps 带空格，免得误拦 sppsvc。
const KILLERS = [...cases('taskkill'), 'TaskKill', ...cases('stop-process'), 'Stop-Process', 'spps ', 'SPPS ', '| spps', '|spps', 'kill -', 'Kill -', 'KILL -', '| kill', '|kill', '| Kill', '| KILL',
  '.Kill', '.kill', '.CloseMainWindow', '.closemainwindow', '.Terminate', '.terminate', ...cases('invoke-cimmethod'), 'Invoke-CimMethod', ...cases('pskill')];
// wmic 只拦结束动作（terminate / delete，delete 前带空格，免得误拦 git branch --delete），列进程照常放行。
const WMIC_ENDS = [...cases('terminate'), ...cases('delete').map(w => ' ' + w)];
// 命令里直接退出 PowerPoint：New-Object / Dispatch 连上的就是用户那个实例（单实例）。
const APP = ['PowerPoint.Application', 'powerpoint.application', 'Powerpoint.Application', 'POWERPOINT.APPLICATION', 'powerPoint.Application'];
const QUIT = ['.Quit', '.quit', '.QUIT'];

function denyRules() {
  const out = new Set();
  for (const tool of ['Bash', 'PowerShell']) {
    for (const p of PROC) for (const k of KILLERS) { out.add(`${tool}(*${k}*${p}*)`); out.add(`${tool}(*${p}*${k}*)`); }
    for (const w of cases('wmic')) for (const p of PROC) for (const e of WMIC_ENDS) out.add(`${tool}(*${w}*${p}*${e}*)`);
    for (const a of APP) for (const q of QUIT) out.add(`${tool}(*${a}*${q}*)`);
    // 关掉用户当前看着的那份稿（AI 自己用不显示窗口方式打开的稿不会是活动文稿）。
    for (const c of ['ActivePresentation.Close', 'activepresentation.close', 'ActivePresentation.close']) out.add(`${tool}(*${c}*)`);
  }
  return [...out];
}
const DENY = Object.freeze(require('./permission-rule-lint').keepValid(denyRules(), 'powerpoint-guard'));

function enabled(env = process.env) { return String((env && env.AI_HUB_PPT_HOOK) ?? process.env.AI_HUB_PPT_HOOK ?? '') !== '0'; }

// 共享 serve 的叠加设置文件：内容固定，写一次复用；关掉开关或写不进去时返回 ''（不挡会话启动，只少一层拦截）。
const SETTINGS_NAME = 'codeagent-serve-ppt-guard.json';
function serveSettingsFile(dataDir, { env = process.env, fsModule = fs } = {}) {
  if (!dataDir || !enabled(env)) return '';
  const file = path.join(dataDir, 'member-card-settings', SETTINGS_NAME);
  const body = JSON.stringify({ permissions: { deny: DENY } }, null, 2);
  try {
    let same = false;
    try { same = fsModule.readFileSync(file, 'utf8') === body; } catch { /* 还没有 */ }
    // 原子写（先写临时文件再改名）：多个窗口同时起 serve 时不让它读到半截 JSON（复审 12-11）。
    if (!same) {
      fsModule.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fsModule.writeFileSync(tmp, body, 'utf8');
      try { fsModule.renameSync(tmp, file); } catch (error) { try { fsModule.unlinkSync(tmp); } catch { /* 已不在 */ } throw error; }
    }
    return file;
  } catch (error) {
    console.warn('[powerpoint-guard] 写共享 serve 的 PowerPoint 拦截设置失败：' + (error && error.message));
    return '';
  }
}

module.exports = { LABEL, PROMPT_TEXT, PROMPT_VERSION, promptSection, DENY, denyRules, enabled, serveSettingsFile, SETTINGS_NAME };
