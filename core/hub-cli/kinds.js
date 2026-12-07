'use strict';
// hub session new 的后端、模型、推理档校验（2026-12-06，--kind / --model / --effort）。
// 后端集合与组队成员一致：CodeAgent + main/team/backends.js 的 TEAM_MEMBER_KINDS（已按公司策略过滤、ready 的才收）。
// 推理档只在真正生效的线路上接受：判定复用 core/session-status-summary.js 的 effortIgnoredReason（与输入框推理档选择框同一口径），
// 等级集与 session-manager 建会话时认的一致。
const { effortIgnoredReason } = require('../session-status-summary');

const KIND_ALIASES = Object.freeze({ dsh: 'deepseek-acp', deepseek: 'deepseek-acp', 'claude-code': 'claude', cc: 'claude' });
const EFFORTS = Object.freeze({
  codeagent: ['low', 'medium', 'high', 'max'], // core/codeagent-config.js EFFORTS
  claude: ['low', 'medium', 'high', 'xhigh', 'max'], // session-manager CLAUDE_EFFORT_LEVELS
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], // session-manager CODEX_EFFORT_LEVELS
});
// Claude Code、Codex 走公司模型（本机代理）：代理只认 low / medium，其余一律按 high（与 composerThinkingChip 同口径）。
const PROXY_CLAUDE_EFFORTS = Object.freeze(['low', 'medium', 'high']);
const LABELS = Object.freeze({ codeagent: 'CodeAgent', claude: 'Claude Code', codex: 'Codex', 'deepseek-acp': 'DSH' });

function normalizeKind(raw) {
  const k = String(raw || '').trim().toLowerCase();
  if (!k) return 'codeagent';
  return KIND_ALIASES[k] || k;
}

// backends：listTeamBackends 的结果（kind、ready、models、route、upstream、companyRoute、unavailableReason）。
// 返回 { kind, backend, model, effort }；不合法直接抛人话错误。CodeAgent 的账号与模型由调用方按号池校验。
function validateNew({ kind: rawKind, model: rawModel, effort: rawEffort, backends = [], allowedKinds } = {}) {
  const kind = normalizeKind(rawKind);
  const others = (backends || []).filter(b => b && b.kind !== 'codeagent');
  const choices = allowedKinds || ['codeagent', ...others.map(b => b.kind)];
  const list = () => choices.map(k => `${k}（${LABELS[k] || k}）`).join(' / ');
  if (!choices.includes(kind)) throw Error(`没有后端「${rawKind}」，或公司策略没有开放它；可选：${list()}`);
  const model = String(rawModel || '').trim();
  const effort = String(rawEffort || '').trim().toLowerCase();
  let backend = null;
  if (kind !== 'codeagent') {
    backend = others.find(b => b.kind === kind);
    if (!backend) throw Error(`${LABELS[kind] || kind} 在这台电脑上没有配置；可选：${list()}`);
    if (!backend.ready) throw Error(`${LABELS[kind] || kind} 在这台电脑上还不能用：${backend.unavailableReason || '没有就绪'}；改用 CodeAgent，或先在启动中心配好`);
    const models = backend.models || [];
    if (model && models.length && !models.includes(model)) throw Error(`${LABELS[kind]}（${backend.routeLabel || backend.route || ''}）没有模型「${model}」；可选：${models.join('、')}`);
  }
  if (effort) {
    if (kind === 'deepseek-acp') throw Error('DSH 的思考档随模型在会话里选，hub session new 不接受 --effort；去掉 --effort 重试');
    const pseudo = { kind, companyRoute: backend?.route || '', companyUpstream: backend?.upstream || '',
      currentModel: { id: model || backend?.defaultModel || '' } };
    const ignored = kind === 'codeagent' ? '' : effortIgnoredReason(pseudo);
    if (ignored) throw Error(`--effort 在这条线路上不生效：${ignored}。去掉 --effort 重试`);
    // Claude Code、Codex 走公司模型（本机代理转 chat）：代理只认 low / medium / high（与 composerThinkingChip 同口径）。
    const proxied = (kind === 'claude' || kind === 'codex') && backend?.route === 'proxy' && backend?.upstream !== 'gateway';
    const levels = proxied ? PROXY_CLAUDE_EFFORTS : EFFORTS[kind] || [];
    if (!levels.includes(effort)) throw Error(`${LABELS[kind] || kind}${proxied ? ' 走公司模型时' : ''}的 --effort 只能是 ${levels.join(' / ')}`);
  }
  return { kind, backend, model, effort };
}

module.exports = { validateNew, normalizeKind, EFFORTS, PROXY_CLAUDE_EFFORTS, LABELS };
