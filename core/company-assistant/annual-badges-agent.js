'use strict';
// 年度徽章单次选型复用启动中心的目录。没传单次选择的调用继续跟随「功能使用的 Agent → 助理」。
//   公司模型接口 → 只钉本人的 CodeAgent 账号（personalChat，不走轮换号和局域网共享）；
//   部门 API key → 走网关接口；
//   Claude Code 外壳 + 自有接口 / 自有 API，或手选「一问一答」→ 起一次只读命令行，工具全关（crew）。
// 私聊原文只进本人自己的后端：接口起不来时改用本人的命令行，不改走别人的账号。
// 助理指定了自有接口 / 自有 API / 部门 API key 而它暂时用不了时，不改发公司模型，只给本机统计并说明原因。
const PRINT_LIMITS = Object.freeze({ deadline: 20 * 60000, person: 240000, self: 300000 });
const { isSafeModelId } = require('../model-id');
const { fastModel } = require('./annual-badges-model');
const lazy = {
  choice: () => require('../feature-agent-choice'),
  runtime: () => require('../feature-runtime'),
  prefs: dataDir => { const r = require('../codeagent-assistant-route'); return { pick: r.featureInterface(dataDir, 'assistant'), mode: r.featureMode(dataDir, 'assistant') }; },
  sourceName: (dataDir, id) => `自有 API「${require('../api-sources').labelOf(dataDir, id)}」`,
  personalModels: dataDir => require('./annual-badges-model').personalModels(dataDir),
  shared: dataDir => !!require('../lan-pool').read(dataDir).client?.enabled,
  personalEmpty: dataDir => require('../assistant-gateway-route').personalCatalogEmpty(dataDir),
  personalLogin: () => {
    const pool = require('../codeagent-pool');
    const { configDir } = require('../codeagent-config').resolveCodeAgentConfig();
    const login = pool.readCredentials(configDir);
    return !!login.authMaterialPresent && pool.accountState(login) === 'ready';
  },
  printTarget: (dataDir, model) => {
    if (!lazy.personalLogin() || require('../company-proxy-account').personalLoginFailed(lazy.choice().proxyStatus())) return null;
    if (!model) return lazy.personalEmpty(dataDir) ? null : { kind: 'codeagent', model: '' };
    return cliTarget(require('../codeagent-assistant-route').modelOptions(dataDir, 'personal'), model);
  },
  sources: dataDir => require('../api-sources').list(dataDir),
  gatewayReady: (dataDir, pick) => {
    if (!require('../feature-runtime/resolve').pickReady(dataDir, pick)) return false;
    const gw = require('../api-gateway'), view = gw.read(gw.scope(dataDir, pick.gatewayId));
    return !!view.baseURL && (view.enabledModels.includes(pick.model) || (!view.models.length && view.model === pick.model));
  },
  personal: opts => require('./annual-badges-model').personalChat(opts),
  print: (selected, prompt, opts) => require('../feature-agent-run').run(selected, prompt, opts),
};
// 助理的选择 → 一问一答能跑的后端（只有 CodeAgent 和 Claude Code 能关掉全部工具）。
function printable(selected) {
  if (!selected) return { kind: 'codeagent', model: '' };
  if (selected.kind === 'api-gateway') return { kind: 'claude', source: 'gateway', model: selected.model || '' };
  if (selected.kind === 'claude') return selected;
  // 其他外壳关不掉工具，改用 CodeAgent 时不带它们的模型名。
  return /^codeagent/.test(selected.kind) ? { ...selected, kind: 'codeagent' } : { kind: 'codeagent', model: '' };
}
const BLOCK = why => ({ mode: 'none', source: '', model: '', label: '助理的 Agent', run: null, blocked: why });
const companyChoice = c => /^codeagent/.test(c?.kind || '') || c?.source === 'company';
// 设置页第三格「接口的来源和模型」（398）：只在没选后端、或选了部门 API / 外壳配部门 API 或公司模型时露出来。
// 露着就以它为准，它用不了就停；没露出来的旧值不算数。
const pickShown = (choice, prefs) => !!prefs.pick && ['', 'interface'].includes(prefs.mode || '') && (!choice || choice.kind === 'api-gateway' || ['gateway', 'company'].includes(choice.source));
function resolve(dataDir, deps = lazy, backends) {
  let selected = null, choice = null, unreadable = false, plan = null, prefs = {};
  try { ({ selected = null, choice = null } = deps.choice().resolve(dataDir, 'assistant', backends ? { backends } : undefined)); } catch { unreadable = true; }
  try { prefs = deps.prefs?.(dataDir) || {}; } catch { unreadable = true; }
  if (!unreadable && pickShown(choice, prefs)) {
    const { pick } = prefs; try { plan = deps.runtime().resolveRuntime('annualBadges', { dataDir }); } catch { plan = null; }
    const label = pick.source === 'company' ? 'CodeAgent' : pick.gatewayId ? deps.sourceName(dataDir, pick.gatewayId) : '部门 API key';
    if (plan?.source !== pick.source || plan.model !== pick.model || (plan.gatewayId || '') !== (pick.gatewayId || '')) return BLOCK(`助理选的${pick.source === 'company' ? '公司模型' : label}（${pick.model}）现在用不了，没有改用别的模型`);
    // 公司模型的接口起不来时改用命令行，也只用公司模型
    return { mode: pick.source === 'company' ? 'company' : 'gateway', source: pick.source, model: pick.model, gatewayId: pick.gatewayId || '', label, run: companyChoice(selected) ? printable(selected) : { kind: 'codeagent', model: pick.model } };
  }
  const want = selected || choice, gateway = want?.kind === 'api-gateway' || want?.source === 'gateway';
  const external = gateway || ['own', 'api'].includes(want?.source);
  const blocked = unreadable ? '没读到助理用的 Agent 设置' : external && !['claude', 'api-gateway'].includes(selected?.kind) ? (gateway ? '助理选的部门 API key' : '助理选的自有接口') + '现在用不了，没有改用别的模型' : '';
  if (blocked) return BLOCK(blocked);
  try { plan = deps.runtime().resolveRuntime('annualBadges', { dataDir, pick: false }); } catch { plan = null; }
  // 明确选了 CodeAgent 或公司模型、它此刻用不了：不改发部门 API（没选过的才自动挑）
  if (companyChoice(choice) && plan?.source === 'gateway') return BLOCK('助理选的 CodeAgent 现在用不了，没有改用别的模型');
  const own = selected?.kind === 'claude' && ['own', 'api'].includes(selected.source);
  const run = printable(selected);
  if (!own && !(gateway && plan?.source !== 'gateway') && plan?.mode === 'interface' && plan.source) {
    return plan.source === 'gateway' ? { mode: 'gateway', source: 'gateway', model: plan.model || '', gatewayId: '', label: '部门 API key', run }
      : { mode: 'company', source: 'company', model: plan.model || '', label: 'CodeAgent', run };
  }
  let label = 'CodeAgent';
  if (run.kind === 'claude') { label = 'Claude Code'; try { label += ' · ' + (require('../harness-route').LABELS[run.source] || run.source); } catch { /* 只写外壳名 */ } }
  return { mode: 'print', source: run.source || 'company', model: run.model || '', label, run };
}
const gatewayIdOf = c => c?.gatewayId === 'default' ? '' : c?.gatewayId || '';
const sameChoice = (a, b) => a?.mode === b?.mode && a?.source === b?.source && a?.model === b?.model && gatewayIdOf(a) === gatewayIdOf(b);
const modelChanged = () => Object.assign(Error('所选模型或来源已经变化，请重新选择'), { code: 'MODEL_SELECTION_CHANGED', user: true });
function validChoice(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
  if (c.model !== '' && (!isSafeModelId(c.model) || c.model !== c.model.trim())) return false;
  if (c.gatewayId !== undefined && (typeof c.gatewayId !== 'string' || (c.gatewayId !== '' && !require('../api-sources').validId(c.gatewayId)))) return false;
  if (c.mode === 'gateway') return c.source === 'gateway' && !!c.model;
  return c.source === 'company' && !c.gatewayId && (c.mode === 'print' || (c.mode === 'company' && !!c.model));
}

// 一个模型名对应多个命令行供应商时，单凭模型名不能决定把资料发给谁。
function cliTarget(models, model) {
  const matches = models.filter(m => m.id === model && !m.unavailable);
  if (!matches.length || new Set(matches.map(m => m.provider || '')).size !== 1) return null;
  return { kind: 'codeagent', model, ...require('../codeagent-model-choice').routeFields(matches[0]) };
}

// 只从启动中心已经识别的接口中选。它的公司目录合并了多个账号，私聊只允许本人目录里的模型。
function listModelChoices(dataDir, deps = lazy) {
  const choices = deps.choice(), backends = choices.catalog(dataDir);
  const groups = new Map();
  function group(id, label) {
    if (!groups.has(id)) groups.set(id, { id, label, choices: [] });
    return groups.get(id);
  }
  const company = group('company', '公司模型 · 接口直连');
  const department = group('gateway', '部门 API key · 接口直连');
  const personal = deps.personalModels?.(dataDir);
  const shared = deps.shared?.(dataDir);
  const login = deps.personalLogin ? deps.personalLogin() : true;
  const refused = require('../company-proxy-account').personalLoginFailed(choices.proxyStatus?.());
  const companyReason = shared ? '当前启用了共享号池，年度徽章只用本人账号' : !login || refused ? '请先登录本人的 CodeAgent 账号' : '';
  const sources = deps.sources?.(dataDir) || [];
  const { LABELS } = require('../harness-route');
  let pendingCompany = false;
  for (const row of choices.interfaceGroups(dataDir, backends)) {
    for (const opt of row.options) {
      const pick = choices.parseIfaceValue(opt.value);
      if (!pick) {
        const dest = row.label === LABELS.company ? company : row.label === LABELS.gateway ? department : null;
        if (dest) dest.choices.push({ mode: dest.id, source: dest.id, model: '', label: opt.label, available: false, reason: dest === company && companyReason || opt.reason || opt.label });
        continue;
      }
      const card = { mode: pick.source, source: pick.source, model: pick.model, ...(pick.gatewayId ? { gatewayId: pick.gatewayId } : {}), label: opt.label || pick.model };
      if (!validChoice(card)) continue;
      const registered = pick.source === 'gateway' && sources.find(s => s.id === (pick.gatewayId || 'default'));
      const dest = pick.source === 'company' ? company : pick.gatewayId ? group('gateway@' + pick.gatewayId, row.label + ' · 接口直连') : department;
      let reason = opt.unavailable ? opt.reason || '这个模型暂时用不了' : '';
      if (dest === company) {
        if (!reason && !companyReason && !personal) pendingCompany = true;
        reason = companyReason || reason || (personal?.some(m => m.id === pick.model) ? '' : personal ? '本人的账号没有这个模型' : '本人的模型目录尚未就绪');
      }
      dest.choices.push({ ...card, available: !reason, ...(reason ? { reason } : {}), fast: registered?.fastModel === pick.model || fastModel(pick.model) });
    }
  }
  // 启动中心会收起停用或只支持原生 Messages 的命名来源。在这里保留原因，让用户能找到自己的来源。
  for (const s of sources) {
    const key = 'gateway@' + s.id;
    if (s.id === 'default' || groups.has(key)) continue;
    const reason = !s.enabled ? '这个来源已停用' : !s.keySet ? '这个来源还没配置密钥' : s.anthropicOnly ? '这个来源只支持原生 Messages' : '这个来源暂时没有可选的对话模型';
    group(key, `自有 API · ${s.label} · 接口直连`).choices.push({ mode: 'gateway', source: 'gateway', gatewayId: s.id, model: '', label: s.label, available: false, reason });
  }
  const print = group('print', '命令行兜底'), cli = backends.find(row => row.kind === 'codeagent');
  const ids = [...new Set((cli?.models || []).filter(m => !m.unavailable && isSafeModelId(m.id)).map(m => m.id))];
  const cliReason = !cli?.available ? '本机没有可用的 CodeAgent 命令行' : !login || refused || deps.personalEmpty?.(dataDir) ? '请先登录本人的 CodeAgent，确认账号能使用模型' : '';
  for (const id of ids.length ? ids : ['']) {
    const reason = cliReason || (id && !cliTarget(cli.models, id) ? '这个模型有多个命令行供应商，请选择接口中对应的来源' : '');
    print.choices.push({ mode: 'print', source: 'company', model: id, label: id || 'CodeAgent 当前模型', available: !reason, ...(reason ? { reason } : {}) });
  }
  const ready = [...groups.values()].flatMap(g => g.choices).filter(c => c.available);
  const assistant = resolve(dataDir, deps, backends);
  const preferred = ready.find(c => c.mode !== 'print' && sameChoice(c, assistant)) || ready.find(c => c.mode === 'company' && c.fast) || ready[0] || null;
  return { groups: [...groups.values()].filter(g => g.choices.length), preferred, pendingCompany };
}

async function loadModelChoices(dataDir) {
  const initial = listModelChoices(dataDir);
  if (!initial.pendingCompany) return initial;
  // 只在用户打开弹窗后按需准备账号目录。这一步没有提问和聊天内容。
  try {
    await require('../feature-runtime/client').routeFor({ dataDir, source: 'company', feature: 'annual-badges', signal: AbortSignal.timeout(10000) });
  } catch { /* 已配置的其他接口和命令行仍可选 */ }
  return listModelChoices(dataDir);
}

function chosenPlan(dataDir, choice, deps) {
  const refused = () => BLOCK('所选模型或来源现在用不了，请重新选择或配置模型');
  if (!validChoice(choice)) return refused();
  let catalog;
  try { catalog = deps.listModelChoices ? deps.listModelChoices(dataDir) : listModelChoices(dataDir, deps); }
  catch { return BLOCK('没能读取本机的模型目录，请重新打开模型选择'); }
  const hit = catalog.groups.flatMap(g => g.choices).find(c => c.available && sameChoice(c, choice));
  if (!hit) return refused();
  const { mode, source, model, gatewayId } = hit;
  const name = mode === 'print' ? 'CodeAgent 命令行' : mode === 'company' ? 'CodeAgent' : gatewayId ? deps.sourceName?.(dataDir, gatewayId) || `自有 API「${gatewayId}」` : '部门 API';
  const run = mode === 'print' ? (deps.printTarget ? deps.printTarget(dataDir, model) : { kind: 'codeagent', model }) : null;
  if (mode === 'print' && !run) return refused();
  return { mode, source, model, ...(gatewayId ? { gatewayId } : {}), label: `${name} · ${model || '当前模型'}`, run };
}

function createAgent({ dataDir, choice, deps = lazy, onNotice = () => {} }) {
  const explicit = choice !== undefined;
  const plan = explicit ? chosenPlan(dataDir, choice, deps) : resolve(dataDir, deps);
  if (plan.blocked) return { ...plan, chat: async () => { throw new Error('blocked'); }, limits: {} };
  let mode = plan.mode;
  const print = async ({ messages, signal, timeoutMs, onText, check }) => {
    if (explicit && deps.printTarget) {
      const current = deps.printTarget(dataDir, plan.model);
      if (!current || current.codeagentModelProvider !== plan.run.codeagentModelProvider) throw modelChanged();
    }
    if (explicit) check?.();
    const text = await deps.print(plan.run, messages.map(m => m.content).join('\n\n---\n\n'), { dataDir, signal, timeoutMs: Math.max(timeoutMs || 0, PRINT_LIMITS.person), crew: true, personal: true });
    onText?.(text);
    return { content: text };
  };
  const chat = async o => {
    if (mode === 'print') return print(o);
    if (mode === 'gateway') {
      const check = () => { o.check?.(); if (deps.gatewayReady && !deps.gatewayReady(dataDir, plan)) throw modelChanged(); };
      if (explicit) check();
      const r = await deps.runtime().runInterface({ dataDir, ...(explicit ? { strictModel: true, beforeSend: check } : {}), feature: 'annualBadges', source: 'gateway', gatewayId: plan.gatewayId || '', model: plan.model, messages: o.messages, maxTokens: o.maxTokens, timeoutMs: o.timeoutMs, thinking: false, signal: o.signal, onText: o.onText });
      if (r.ok) return { content: r.text, usage: r.usage };
      if (r.failure.code === 'MODEL_SELECTION_CHANGED') throw modelChanged();
      throw Object.assign(new Error(r.failure.message), r.failure);
    }
    try {
      const check = explicit && deps.personalLogin ? () => {
        o.check?.();
        if (!deps.personalLogin() || require('../company-proxy-account').personalLoginFailed(deps.choice().proxyStatus?.())) throw modelChanged();
      } : o.check;
      return await deps.personal({ ...o, dataDir, model: plan.model, check });
    }
    catch (e) {
      const kind = require('../feature-runtime/failure').classify(e, { source: 'company' }).kind;
      if (explicit || kind !== 'proxy' || o.signal?.aborted) throw e;
      if (mode !== 'print') { mode = 'print'; onNotice('本机模型代理没起来，已改用命令行方式，会慢一些'); }
      return print(o);
    }
  };
  // 代理中途掉线改命令行时，总时限也要够，所以两种方式都给足上限；单次仍按各自的时限。
  return { ...plan, chat, limits: plan.mode === 'print' ? PRINT_LIMITS : { deadline: PRINT_LIMITS.deadline } };
}
module.exports = { createAgent, resolve, listModelChoices, loadModelChoices, printable, PRINT_LIMITS, validChoice };
