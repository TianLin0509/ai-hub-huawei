'use strict';

const models = require('./codeagent-models');

function transcriptKind(session) {
  const kind = String(session?.kind || '').replace(/-resume$/, '');
  if (['claude', 'codeagent', 'deepseek-claude', 'deepseek-legacy'].includes(kind)) return 'claude';
  if (['codex', 'deepseek'].includes(kind)) return 'codex';
  return null;
}

// Only read the session's own bound file. Never use terminal text, another
// session's settings, or an event's cached model as evidence of a new choice.
async function readActualModel(session, { file = session?.transcriptPath, parserService } = {}) {
  const kind = transcriptKind(session);
  if (!file || !kind) return null;
  if (kind === 'claude') {
    const last = await require('./read-last-assistant').readLastAssistantMessage(file);
    return last && models.isSafeModelId(last.model) ? last : null;
  }
  const parser = require('./codex-transcript-parser');
  if (!session.codexSid || !parser.isUsableCodexRolloutPath(file, session.codexSid)) return null;
  const opts = { limit: 2, fromTail: true };
  const turns = parserService ? (await parserService.parse('codex', file, opts)).turns
    : parser.parseCodexRolloutToTurns(file, opts);
  const last = turns.filter(turn => turn.role === 'assistant').at(-1);
  return last && models.isSafeModelId(last.model) ? last : null;
}

// 没给对回结果时（main.js 对 Claude 等非 CodeAgent 会话）按本线路模型表核对回答里的模型名。
// 公司版线路（自有接口 / 公司模型 / 网关 / 本机配置）的回答可能报上游内部名（2026-12-16 绿区 G1：自有接口
// deepseek-v4.1-flash 回报 dsv41），对不回模型表就只记实际在用，不改固定模型——拿它启动会被网关拒绝。
// 订阅线路（routeModelIds 返回 null）照旧跟随，终端里 /model 换的模型由 CLI 自己的名字报回。
function routeIdsFor(session) {
  try { return require('./claude-route-models').routeModelIds(session?.kind, session || {}, { allGateway: true }); } catch { return []; }
}

// 回答里的模型名对回本线路模型表（决定下次启动模型，比界面提示用的 sameModelId 严）：
// 完整相等 → 忽略大小写唯一 → 再去掉上下文后缀（如 [1m]）唯一 → 再去掉线路前缀（deepseek/…）唯一；对不回或有歧义返回 ''（G1 复审 P1-3：
// 表里同时有 opus 与 opus[1m]、或大小写不同的两项时，不能把用户选的那项换成另一项）。
function matchRouteModel(ids, id) {
  const wanted = String(id || '').trim();
  if (!wanted || !Array.isArray(ids)) return '';
  const list = ids.map(item => String(item || '').trim()).filter(Boolean);
  if (list.includes(wanted)) return wanted;
  const unique = key => {
    const hits = [...new Set(list.filter(item => key(item) === key(wanted)))];
    return hits.length === 1 ? hits[0] : hits.length > 1 ? null : '';
  };
  for (const key of [item => item.toLowerCase(), modelKey, item => modelKey(item).split('/').pop()]) {
    const hit = unique(key);
    if (hit !== '') return hit || '';
  }
  return '';
}

function followTargetFor(session, id) {
  const ids = routeIdsFor(session);
  if (!Array.isArray(ids)) return id;
  return matchRouteModel(ids, id);
}

function actualModelFields(session, id, target = followTargetFor(session, id)) {
  const fields = {};
  const previous = session.actualModel;
  const launchModel = previous?.launchModel || session.fixedModel || session.currentModel?.id || id;
  const terminalSwitch = !!target && target !== launchModel;
  if (previous?.id !== id || previous?.launchModel !== launchModel || !!previous?.terminalSwitch !== terminalSwitch) {
    fields.actualModel = { id, launchModel, ...(terminalSwitch ? { terminalSwitch: true } : {}) };
  }
  if (target && target !== session.fixedModel) {
    fields.fixedModel = target;
    fields.modelPinSource = 'cli';
    fields.modelChange = null;
  }
  if (target && target !== session.currentModel?.id) fields.currentModel = { id: target, displayName: models.modelLabel(target) };
  return fields;
}

// 卡片会话这一轮实际由谁作答：读它自己的原生记录。记录偶尔比回合结束晚落盘，读到的还是上一轮就等一下再读一次，仍旧就不改。
async function cardAnswerFields(session, client, { startedAt = 0, wait = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let last = null;
  for (let i = 0; i < 2; i++) {
    if (i) await wait(1500);
    let file = ''; try { file = client?.locateTranscript?.() || ''; } catch { file = ''; }
    last = file ? await require('./read-last-assistant').readLastAssistantMessage(file) : null;
    if (last && (!(startedAt > 0) || last.ts >= startedAt)) break;
    last = null;
  }
  if (!last || !models.isSafeModelId(last.model)) return null;
  const chosen = session.currentModel?.id || session.fixedModel || last.model;
  if (session.actualModel?.id === last.model && session.actualModel?.launchModel === chosen && session.actualModel.card === true) return null;
  return { actualModel: { id: last.model, launchModel: chosen, card: true } };
}

// 大小写、Claude 的上下文后缀（如 [1m]）不算不一致。
const modelKey = id => String(id || '').trim().toLowerCase().replace(/\[[^\]]*\]$/, '');
function sameModelId(a, b) { return !!modelKey(a) && modelKey(a) === modelKey(b); }

function actualModelStatus(session) {
  // CodeAgent 换模型的核对状态（2026-11-29）：没生效时照实写；只改了设置文件时提示下一条回答时核对。都在状态行，不弹条、不用手动关。
  const mismatch = session?.modelSwitchMismatch;
  if (mismatch && models.isSafeModelId(mismatch.actual)) return `模型切换没有生效，实际仍是 ${mismatch.actual}`;
  if (session?.modelSwitchUnverified) return '已改设置，下一条回答时核对实际模型';
  const actual = session?.actualModel;
  if (!models.isSafeModelId(actual?.id)) return '';
  // 卡片里刚换了模型、还没有新回答：上一轮是旧模型那时答的，不写。
  if (actual.card && session?.codeagentRunMode === 'serve' && session?.currentModel?.id && !sameModelId(actual.launchModel, session.currentModel.id)) return '';
  // 和模型选择框里的所选模型一致时不写（选择框已经说明了，2026-12-06 用户要求只在不一致时显示）。
  if (sameModelId(actual.id, session?.currentModel?.id)) return '';
  if (actual.offList && actual.restarted && session?.currentModel?.id) return `本次用的是 ${session.currentModel.id}，上次终端里切到的 ${actual.id} 没有沿用`;
  // Claude、Codex 的这项读数来自上一条回答。用户已换模型时，下一条回答还没有可核对的记录。
  if (/^(?:claude|codex)(?:-resume)?$/.test(session.kind)) {
    if (actual.terminalSwitch && session.modelPinSource === 'cli' && session.currentModel?.id) {
      return `上次回答：${actual.id} · 终端所选 ${session.currentModel.id}`;
    }
    return `上次回答：${actual.id}`;
  }
  // 终端里换成的是所选那个，作答的可能是它分流到的别家：写所选的名字。
  const switched = session?.modelPinSource === 'cli' && session?.currentModel?.id || actual.id;
  return actual.terminalSwitch ? `实际在用：${actual.id} · 终端里已切到 ${switched}` : `实际在用：${actual.id}`;
}

// 状态行的悬停说明（ⓘ）：换模型没在菜单里确认的原因。
function actualModelHint(session) {
  const reason = session?.modelSwitchUnverified?.reason;
  return typeof reason === 'string' ? reason.slice(0, 300) : '';
}

module.exports = { transcriptKind, readActualModel, actualModelFields, cardAnswerFields, actualModelStatus, actualModelHint, matchRouteModel, routeIdsFor };
