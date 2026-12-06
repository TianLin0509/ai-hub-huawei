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

function actualModelFields(session, id, target = id) {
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
  // 和模型选择框里的所选模型一致时不写（选择框已经说明了，2026-12-06 用户要求只在不一致时显示）。
  if (sameModelId(actual.id, session?.currentModel?.id)) return '';
  return actual.terminalSwitch ? `实际在用：${actual.id} · 终端里已切到 ${actual.id}` : `实际在用：${actual.id}`;
}

// 状态行的悬停说明（ⓘ）：换模型没在菜单里确认的原因。
function actualModelHint(session) {
  const reason = session?.modelSwitchUnverified?.reason;
  return typeof reason === 'string' ? reason.slice(0, 300) : '';
}

module.exports = { transcriptKind, readActualModel, actualModelFields, actualModelStatus, actualModelHint };
