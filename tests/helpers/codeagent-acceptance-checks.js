'use strict';
// tests/acceptance-codeagent-real.js 03/04 的判定逻辑（纯函数，离线可测：tests/unit-c26-acceptance-checks.test.js）。
// 2026-12-13 C26 审查（D:\AIWork\20261209-hubh-stability\reviews\20261213-c26-330badfd-agy.md）P1-1/P1-2/P1-3/P2-1/P2-2 逐条修。
const fs = require('fs');
const path = require('path');

// 运行方式只认 Hub 会话的 codeagentRunMode（core/session-manager.js 建会话时写 'serve'；回落终端或终端方式没有这个字段）。
// 不能按「终端里没命令 + 有启动记录」反猜：两种方式都会写 event=launch，终端方式漏传参数时会被误当成 serve 而跳过参数检查（P1-1）。
function decideServeMode({ runMode = '' } = {}) {
  return runMode === 'serve';
}

// 启动记录（logs/codeagent-model.log）：精确匹配 event=launch 与 8 位会话号，不吃 launch-model / launch-settings-released（P2-2）。
function pickLaunchLine(logText, sid) {
  const short = String(sid).slice(0, 8);
  const lines = String(logText || '').split('\n').filter(l => / event=launch(?: |$)/.test(l) && new RegExp(` session=${short}(?: |$)`).test(l));
  return lines[lines.length - 1] || '';
}

const VERSION_RE = /\b1\.26\d\d(?:\.\d+)*/;
const MODEL_TOKEN = /^[A-Za-z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)*$/;
const looksLikeModel = token => MODEL_TOKEN.test(token) && /\d/.test(token) && /[A-Za-z]{2}/.test(token) && !/^(?:Anything|Tips|Ctrl|Shift|Bypass)/i.test(token);

// 启动画面上 CLI 实际显示的模型（P2-1）：在保留空白与换行的原始行上取，不先抹空白。
// 依次认：版本号同行紧跟的 token → 版本号下一行首个 token → 底栏状态行「| 模型  @ 目录」（core/codeagent-model-picker.js statusModel）。
// 不做整屏首匹配，免得被顶部公告里提到的模型名截胡。
// 更新提示「New version available: 1.2616.01.」里的版本号不是运行版本（绿区 2026-12-13 实测：运行 1.2615.02.05，画面顶部提示 1.2616.01）。
const UPDATE_BANNER = /new\s+version|available|新版本|可更新|更新到/i;
// 运行版本：优先 CLI --version 的输出，拿不到才看画面上非更新提示的版本行。
function runningVersion(cliVersionOutput, rawScreen) {
  const fromCli = (VERSION_RE.exec(String(cliVersionOutput || '')) || [''])[0];
  if (fromCli) return fromCli;
  const line = String(rawScreen || '').split(/\r?\n/).find(l => VERSION_RE.test(l) && !UPDATE_BANNER.test(l));
  return line ? VERSION_RE.exec(line)[0] : '';
}

function screenModel(rawScreen) {
  const lines = String(rawScreen || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (UPDATE_BANNER.test(lines[i])) continue;
    const m = VERSION_RE.exec(lines[i]);
    if (!m) continue;
    const after = lines[i].slice(m.index + m[0].length).trim().split(/\s+/)[0] || '';
    if (looksLikeModel(after)) return after;
    const next = lines.slice(i + 1).find(l => l.trim());
    const first = next ? next.trim().split(/\s+/)[0] : '';
    if (looksLikeModel(first)) return first;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /\|\s*([^|@│]+?)\s{2,}@\s/.exec(lines[i]);
    if (m && looksLikeModel(m[1].trim())) return m[1].trim();
  }
  return '';
}

// 1.2615 起的启动画面会显示模型名；认不出就判红，不空过（P1-2）。
const SCREEN_SHOWS_MODEL = version => /^1\.26(?:1[5-9]|[2-9]\d)/.test(String(version || ''));
const HUB_SOURCES = /^(?:启动记录|--model|--settings)/;

// 模型核对（P1-2）：Hub 侧来源（启动记录 / 会话显示，二者同源，只算一份预期）必须和 CLI 侧来源（启动画面）对上。
// serve 方式或画面版本应显示模型时，画面必须认出模型；只有配置目录 settings.json 的沿用值不算 Hub 侧来源。
function checkModels({ serveMode, version = '', launched = { model: '', source: '无' }, shown = '', onScreen = '' }) {
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const hubLaunched = launched.model && HUB_SOURCES.test(launched.source || '') ? launched.model : '';
  if (hubLaunched && shown && !same(hubLaunched, shown)) throw new Error(`启动记录的模型 ${hubLaunched}（${launched.source}）与会话显示的 ${shown} 不一致`);
  const expected = hubLaunched || shown;
  if (!expected) throw new Error('Hub 侧没有这次启动的模型（启动记录、会话显示都没有）；只有配置目录沿用值不能作为核对依据');
  if (!onScreen) {
    if (serveMode || SCREEN_SHOWS_MODEL(version)) throw new Error(`启动画面认不出模型名（CodeAgent ${version || '版本未显示'}），无法核对 CLI 实际运行的模型`);
    return expected;
  }
  if (!same(onScreen, expected)) throw new Error(`启动画面显示的模型 ${onScreen} 与 Hub 预期的 ${expected} 不一致`);
  return expected;
}

// 04 找记录文件（P1-3）：只在本轮工作目录对应的项目桶里找（原写法与长路径两种形式、新旧两种 slug，
// 复用 core/codeagent-transcript-dirs.js），不跨 projects 下的其他桶，免得捞到旧轮验收留下的同 ID 文件。
function findTurnTranscript({ cc, cwd, configDir, transcriptPath = '', fsImpl = fs }) {
  const { transcriptDirs } = require('../../core/codeagent-transcript-dirs');
  const dirs = transcriptDirs({ codeagentConfigDir: configDir, cwd }, fsImpl);
  if (transcriptPath) {
    const dir = path.dirname(transcriptPath).toLowerCase();
    return dirs.some(d => d.toLowerCase() === dir) && fsImpl.existsSync(transcriptPath) ? transcriptPath : null;
  }
  for (const dir of dirs) {
    const file = path.join(dir, cc + '.jsonl');
    if (fsImpl.existsSync(file)) return file;
  }
  return null;
}

// 记录内容必须带本轮唯一标识（P1-3）：固定文案 ACCEPT-1 每轮都一样，旧文件也带。
function transcriptHasTurn(userTexts, { marker, runTag } = {}) {
  if (!runTag) throw new Error('缺本轮唯一标识');
  return userTexts.some(t => t.includes(marker) && t.includes(runTag));
}

module.exports = { decideServeMode, pickLaunchLine, runningVersion, screenModel, checkModels, findTurnTranscript, transcriptHasTurn, SCREEN_SHOWS_MODEL };
