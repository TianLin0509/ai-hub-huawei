'use strict';

const models = require('./codeagent-models');

// 在线显示和恢复启动共用账号清单，不能把别的会话见过的模型当成当前账号权限。
function resolveAccountModel(actual, { dataDir, configDir, pool = null, accountKey = 'personal' } = {}) {
  const accounts = require('./codeagent-pool');
  const known = pool?.account
    ? { models: pool.account.models || [], authoritative: !!pool.account.modelsAuthoritative }
    : accounts.accountModels(configDir, undefined, accountKey === 'personal' ? accounts.personalModelsFile(dataDir) : null);
  if (!known.authoritative) return '';
  return models.resolveObservedSwitch(actual, {
    options: known.models, defaultModel: accounts.readSettingsModel(configDir),
  });
}

// 账号清单里的模型名（没有权威清单返回空）。
function listedModels({ dataDir, configDir, pool = null, accountKey = 'personal' } = {}) {
  const accounts = require('./codeagent-pool');
  const known = pool?.account ? { models: pool.account.models || [], authoritative: !!pool.account.modelsAuthoritative }
    : accounts.accountModels(configDir, undefined, accountKey === 'personal' ? accounts.personalModelsFile(dataDir) : null);
  return known.authoritative ? known.models || [] : [];
}

function resumeModelFields(session, file, options) {
  const last = require('./read-last-assistant').readLastAssistantMessageSync(file);
  if (!last || !models.isSafeModelId(last.model)) return {};
  // Hub 中刚选的新模型优先，旧回答不能撤销这次明确选择。
  if (Number.isFinite(session.modelSwitchConfirmedAt)
    && (!Number.isFinite(last.ts) || last.ts <= session.modelSwitchConfirmedAt)) return {};
  const { actualModelFields } = require('./session-actual-model'), actual = last.model.trim();
  let target = resolveAccountModel(actual, options), reason = target ? 'account-model' : 'not-in-account-list';
  const current = session.fixedModel || session.codeagentUserModel || session.model || '';
  // 会话记着所选模型就用它：回答由别的模型作答，不代表用户换了（Auto 分流 2026-12-24；界面换了模型、旧回答还在 #3118）。
  // 用户真在终端里换过的，在线核对时已经把固定模型改成新的，这里的 current 就是它。
  if (current) {
    // 只统一写法（大小写、线路前缀）；清单里没有它时不悄悄换成相近的，交给下一步按「模型不可用」的规则处理。
    target = require('./codeagent-terminal-model-choice').matchList(current, listedModels(options));
    if (reason === 'account-model') reason = 'kept-user-choice';
  }
  models.appendModelLog(options.dataDir, { event: 'resume-transcript-model',
    session: String(session.id || '').slice(0, 8), actual, model: target || current,
    reason });
  if (!target) return { codeagentBackendSwitch: null };
  // 所选没变，只是写法统一：不能说成「终端里已切」。
  const kept = current ? { ...actualModelFields(session, actual, ''), ...(target !== session.fixedModel ? { fixedModel: target } : {}),
    ...(target !== session.currentModel?.id ? { currentModel: { id: target, displayName: models.modelLabel(target) } } : {}) } : actualModelFields(session, actual, target);
  return { ...kept, codeagentActualModel: actual, codeagentUserModel: target, codeagentBackendSwitch: null };
}

module.exports = { resolveAccountModel, listedModels, resumeModelFields };
