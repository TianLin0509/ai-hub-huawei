'use strict';

// 开工前核启动结果，交卷时核本轮回执。不要把启动配置或另一个会话的模型当作作答证据。
const { compareReply } = require('../../core/company-proxy/reply-model.cjs');

function changedAtLaunch(requested, launched) {
  return !!requested && !!launched && compareReply(requested, launched) !== 'match' &&
    !require('../../core/model-name-match').findSame(requested, [launched]);
}

async function evidence(session, member, writerFor) {
  if (!session || !member?.requestedModel || member.kind !== 'codeagent' ||
      !/^codeagent(?:-resume)?$/.test(session.kind)) return null;
  // 在工具交卷时回合还没结束，内存缓存可能仍是上一次的型号。只核本次派活以后的原生记录。
  const ask = member.lastAsk;
  const floor = Math.max(member.joinedAt || 0, ask?.sentAt || ask?.at || 0, session.modelSwitchConfirmedAt || 0);
  const result = { sid: session.id, planId: member.planId, requested: member.requestedModel, askId: ask?.id, model: '' };
  if (session.codeagentRemote) return result;
  let file = session.transcriptPath;
  const writer = writerFor?.(session.id);
  const epoch = writer?.modelSubmissionEpoch;
  if (session.codeagentRunMode === 'serve' && writer?.cardDriver) {
    const client = writer.pty?.client;
    const bound = session.ccSessionId || session.acpSid;
    if (!client?.sessionId || (bound && client.sessionId !== bound)) return result;
    try { file = client.locateTranscript(); } catch { return result; }
  }
  if (!file) return result;
  const last = await require('../../core/session-actual-model').readActualModel(session, { file });
  if (writerFor?.(session.id) !== writer || epoch !== writer?.modelSubmissionEpoch) return result;
  if (last?.model && (!floor || last.ts >= floor)) result.model = last.model;
  // 刚在终端里 /model 换过、这一轮还没结束时，会话信息要等回合结束才更新：直接看原生记录里那一行。
  if (result.model && session.codeagentRunMode !== 'serve') {
    const since = Math.max(member.joinedAt || 0, session.modelSwitchConfirmedAt || 0, Number(writer?.startedAt) || 0, Number(session.spawnedAt) || 0);
    const pick = await require('../../core/codeagent-terminal-model-choice').lastChoice(file, since).catch(() => null);
    const id = pick && last.ts > pick.at ? pick.label.split(/\s+/)[0] : '';
    // 换成的就是现在所选：那是启动时 Hub 替它选的，不算用户换过。
    if (id && id.toLowerCase() !== String(session.fixedModel || session.currentModel?.id || '').toLowerCase()) result.terminalPick = id;
  }
  return result;
}

// 入队以后用户自己换成了哪个型号：Hub 界面里换的（user）或终端里 /model 换的（cli）。系统自动替换的不算。
function userPick(member, info, live) {
  if (info?.terminalPick) return info.terminalPick;
  return ['user', 'cli'].includes(live?.modelPinSource) && live.modelSwitchConfirmedAt > member.joinedAt ? live.fixedModel || '' : '';
}

function compare(member, info, live) {
  if (!member?.requestedModel || member.kind !== 'codeagent') return null;
  const requested = member.requestedModel;
  const model = info?.sid === member.sid && info.planId === member.planId && info.requested === requested &&
    info.askId === member.lastAsk?.id ? info.model : '';
  const picked = model ? userPick(member, info, live) : '';
  if (picked) {
    const pickedCheck = compareReply(picked, model);
    if (pickedCheck === 'match') return { model, note: '该成员已手动切换模型，本次由 ' + model + ' 作答。' };
    if (pickedCheck === 'mismatch' && require('../../core/codeagent-models').isAutoModel(picked)) {
      return { model, note: '该成员已手动切换为自动分流（' + picked + '），本轮实际由 ' + model + ' 作答。请以实际型号核对复核人。' };
    }
    if (pickedCheck === 'mismatch') {
      return { model, mismatch: true,
        note: '交卷模型不一致。已切换为 ' + picked + '，实际 ' + model + '。仅保留为进展，未计入交付。核对模型后再交卷，请勿重复发送。' };
    }
    return { model, unverified: true, note: '已切换为 ' + picked + '，尚未核实本轮实际作答模型。原文保留为进展，成员暂不收工。请先核对本轮记录。' };
  }
  const check = compareReply(requested, model);
  if (check === 'match') return { model };
  // Auto 约定的是自动分流。只在本轮拿到实际型号、且成员仍使用原 Auto 配置时正常交卷。
  // 保留实际回执，不能据此把另一家的回答当成指定型号的独立复核。
  const current = live?.currentModel?.id || live?.fixedModel;
  if (check === 'mismatch' && require('../../core/codeagent-models').isAutoModel(requested) &&
      current && current.toLowerCase() === requested.toLowerCase()) {
    return { model, note: '该成员选择自动分流（' + requested + '），本轮实际由 ' + model + ' 作答。请以实际型号核对复核人。' };
  }
  if (check === 'mismatch') return { model, mismatch: true,
    note: '交卷模型不一致。点名 ' + requested + '，实际 ' + model + '。仅保留为进展，未计入交付。核对模型后再交卷，请勿重复发送。' };
  return { model, unverified: true, note: '点名 ' + requested + '，尚未核实本轮实际作答模型。原文保留为进展，成员暂不收工。请先核对本轮记录。' };
}

// 用户重新选过型号时尊重新选择。恢复会话时系统自行切换的型号不能代替点名成员接任务。
function automaticSubstitute(member, live) {
  if (!member?.requestedModel || live?.modelPinSource !== 'auto-switch') return '';
  const picked = live.fixedModel || live.currentModel?.id;
  return changedAtLaunch(member.requestedModel, picked) ? picked : '';
}

// recall-match 已核对目录、工具、账号、固定型号、上下文余量及返工意图。
// 复用显式点名还要有上次交卷的正向证据，不能沿用旧授权去接不同的工作。
function canRecall(spec, member) {
  if (spec.source || spec.access || spec.runMode || spec.mcp || member.access === 'read') return false;
  if (!spec.model) return true;
  return spec.kind === 'codeagent' && member.requestedModel === spec.model &&
    !member.modelMismatch && !member.replyModelUnverified && compareReply(spec.model, member.replyModel) === 'match';
}

module.exports = { changedAtLaunch, evidence, compare, automaticSubstitute, canRecall };
