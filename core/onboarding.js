'use strict';
// 新人一道题（2026-12-09 用户定）：第一次打开先问「你最想先用它做什么」——写代码干活 / 办公 / 老用户想看全部功能，
// 按答案决定首页样式（精简干活、精简办公、完整界面）。答案存在数据目录 onboarding.json，只问一次：
// 之后每个版本启动都先读这份记录，有就直接用，升级不再问；在设置里改过首页样式也算答过。
// 这里只管读写和判断，不碰界面；心跳里的几个字段也从这里算（只到「用没用过」「哪天」，不计次、不带内容）。
const fs = require('node:fs');
const path = require('node:path');

const FILE = 'onboarding.json';
const CHOICES = Object.freeze(['agent', 'office', 'full']);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// 「第一个成功动作」：问答、做 PPT、会议纪要、助理、考勤里任何一个第一次用上（core/profile/rules.js FEATURES 的编号）。
const SUCCESS_FEATURES = Object.freeze(['chat', 'aside', 'roundtable', 'assistant', 'meeting', 'ppt', 'attendance']);
// 三大类：干活、办公；尝鲜类没有本机用量记录，点 Beta 入口时由界面记一笔 betaUsedAt。
const AGENT_FEATURES = Object.freeze(['chat', 'team', 'roundtable', 'aside', 'skill', 'rules']);
const OFFICE_FEATURES = Object.freeze(['assistant', 'rooms', 'meeting', 'ppt', 'forum', 'attendance']);
const FIRST_SUCCESS = Object.freeze(['d0', 'w1', 'late', 'no']);

const pad = n => String(n).padStart(2, '0');
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const keyToTime = k => { const [y, m, d] = String(k).split('-').map(Number); return new Date(y, m - 1, d).getTime(); };

function readState(dataDir) {
  try { const s = JSON.parse(fs.readFileSync(path.join(dataDir, FILE), 'utf8')); return s && typeof s === 'object' && !Array.isArray(s) ? s : null; }
  catch { return null; }
}
function writeState(dataDir, state) {
  try { require('./atomic-write').writeFileAtomic(fs, path.join(dataDir, FILE), JSON.stringify(state, null, 2)); return true; }
  catch { return false; }
}

// 当前首页样式：没答过、或记录坏了，一律按完整界面（和改版前一样）。
function layoutOf(state) { return state && state.answered && CHOICES.includes(state.layout) ? state.layout : 'full'; }

// 要不要出这道题：只在公司版；测试用的隔离实例默认不出（设 AI_HUB_ONBOARDING=1 才出，免得盖住别的界面测试）。
function decide({ state = null, isCompany = true, isolated = false, forced = false } = {}) {
  if (!isCompany) return { show: false, reason: 'edition' };
  if (isolated && !forced) return { show: false, reason: 'isolated' };
  if (state && state.answered) return { show: false, reason: 'answered' };
  return { show: true, reason: 'first' };
}

// 安装日：取本机最早的痕迹（首次准备、首次引导、数据目录和会话目录的创建时间），只到天。
function installDayOf(times = [], now = Date.now()) {
  const list = times.map(Number).filter(n => Number.isFinite(n) && n > 0 && n <= now);
  return dayKey(new Date(list.length ? Math.min(...list) : now));
}

function answer(state, { choice, version = '', now = Date.now(), installDay = '' } = {}) {
  if (!CHOICES.includes(choice)) throw new Error('不认识的选项');
  const prev = state && typeof state === 'object' ? state : {};
  return { ...prev, answered: true, choice, layout: choice, answeredAt: now, answeredInVersion: String(version || ''),
    installDay: DAY_RE.test(prev.installDay) ? prev.installDay : (DAY_RE.test(installDay) ? installDay : dayKey(new Date(now))) };
}

// 切换首页样式（精简页右上角「切换到完整界面」、完整界面的样式菜单）：没答过题就当作答了这一项，以后不再问。
function setLayout(state, layout, { version = '', now = Date.now(), installDay = '' } = {}) {
  if (!CHOICES.includes(layout)) throw new Error('不认识的首页样式');
  const base = state && state.answered ? state : answer(state, { choice: layout, version, now, installDay });
  return { ...base, layout, layoutChangedAt: now };
}

// 选了干活 / 办公、精简准备还没跑完就关了窗（没有首启准备结果）：下次打开不再出题，直接接着做这条路线的精简准备，
// 不退回原来的全量准备（审查 P2-2）。prepMode 是首启准备的判断（core/first-run-prep.js decide），'full' 表示从没做完过。
function resumeRoute({ state = null, prepMode = '' } = {}) {
  return state && state.answered && ['agent', 'office'].includes(state.choice) && prepMode === 'full' ? state.choice : '';
}

// 用户自己已经有的模型来源（默认网关 key 之外）：命名 API 源、工具自有 API（含 API 配置档）、号池里能用的非个人号。
// 有任何一项就不是「三无用户」：主页不出「w3 一键免费领取」，精简准备也不去领 key、不改各工具的线路（审查 P1-1）。
// gw 是 api-gateway:get 的返回（sources、providers），pool 是 codeagent-pool:list 的返回（usable）。
function ownSources({ gw = null, pool = null } = {}) {
  const sources = (Array.isArray(gw && gw.sources) ? gw.sources : []).filter(s => s && s.id && s.id !== 'default' && s.enabled !== false && s.keySet).length;
  const providers = gw && gw.providers && typeof gw.providers === 'object' ? gw.providers : {};
  const toolApi = Object.keys(providers).filter(kind => {
    const p = providers[kind] || {};
    return (p.backend === 'api' && !!(p.apiKeySet || p.baseURL || p.apiKeyNeedsInput)) || (Array.isArray(p.apiProfiles) && p.apiProfiles.length > 0);
  });
  const poolUsable = pool && pool.ok !== false ? Math.max(0, Number(pool.usable) || 0) : 0;
  return { sources, toolApi, pool: poolUsable, any: sources > 0 || toolApi.length > 0 || poolUsable > 0 };
}

// 第一次点开尝鲜（Beta）入口：只记第一次的时间。
function markBeta(state, now = Date.now()) {
  if (!state || state.betaUsedAt) return state;
  return { ...state, betaUsedAt: now };
}

// 心跳字段（2026-12-09 用户批准）：in 选了哪一项；iday 安装日；fs 第一个成功动作在安装后多久（当天 / 7 天内 / 更晚 / 还没有）；
// fam 三大类用没用过（1 干活、2 办公、4 尝鲜，按位或）。没答过题就一个都不带。features 取 Profile.state.features。
function pulseFields({ state = null, features = {} } = {}) {
  if (!state || !state.answered || !CHOICES.includes(state.choice)) return {};
  const used = id => !!(features && features[id] && Number(features[id].count) > 0);
  const out = { in: state.choice };
  if (DAY_RE.test(state.installDay)) out.iday = state.installDay;
  const firsts = SUCCESS_FEATURES.filter(used).map(id => String(features[id].first || '')).filter(d => DAY_RE.test(d)).sort();
  if (!firsts.length) out.fs = 'no';
  else if (out.iday) {
    const days = Math.round((keyToTime(firsts[0]) - keyToTime(out.iday)) / 86400000);
    out.fs = days <= 0 ? 'd0' : days <= 6 ? 'w1' : 'late';
  }
  let fam = 0;
  if (AGENT_FEATURES.some(used)) fam |= 1;
  if (OFFICE_FEATURES.some(used)) fam |= 2;
  if (state.betaUsedAt) fam |= 4;
  out.fam = fam;
  return out;
}

module.exports = { FILE, CHOICES, DAY_RE, FIRST_SUCCESS, SUCCESS_FEATURES, AGENT_FEATURES, OFFICE_FEATURES,
  dayKey, readState, writeState, layoutOf, decide, resumeRoute, ownSources, installDayOf, answer, setLayout, markBeta, pulseFields };
