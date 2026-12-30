'use strict';
// 「分身」页的主进程入口。页面只能做这里列出的事；发送的收信方由服务从事项记录里取，页面传不进来。
const path = require('node:path');

// 后端选项：自动、个人账号、号池账号，和启动中心、组队用同一份账号与模型清单。
function listAvatarBackends({ dataDir, sessionManager, env = process.env }) {
  const team = require('../team/codeagent-accounts').listTeamAccounts({ dataDir, sessionManager, env });
  const choice = require('../../core/feature-agent-choice'), routes = require('../../core/codeagent-assistant-route');
  const personalDir = require('../../core/codeagent-config').resolveCodeAgentConfig(env).configDir;
  // 模型卡和会话下拉、设置页同一份清单（带供应商，R53 第 4 件）：以前个人账号只列默认模型一个，号池只列模型名。
  // models 仍是模型名列表（预检、自动挑号按名字比）；options 是带供应商的选项，页面按它画。
  // The model card lists the same provider-aware options as the session dropdown; `models` stays a plain id list.
  const optionsOf = account => {
    try {
      return routes.modelOptions(dataDir, account, account === 'personal' ? personalDir : null).filter(o => !o.unavailable)
        .map(o => ({ id: o.id, label: o.label || o.id, ...(o.provider ? { provider: o.provider, providerLabel: o.providerLabel || o.provider, menuLabel: o.menuLabel || o.id } : {}) }));
    } catch { return []; }
  };
  const idsOf = (options, fallback = []) => options.length ? [...new Set(options.map(o => o.id))] : fallback;
  const rows = [{ id: 'auto', label: '自动选择', usable: true, models: [], pool: false }];
  const models = optionsOf('personal');
  try {
    const me = require('../../core/codeagent-model-route').personalAccount({ dataDir, personalDir });
    // 个人账号列全且都可选：分身会话开起来后在 /model 菜单里按会话选中，不改这个号的默认模型（R53b，撤掉方案 B 的置灰）。
    // 没探测过模型目录时按号自己读出的模型清单兜底，不只剩默认模型一个（老用户存过的非默认模型不被预检误判）。
    // Every personal model stays selectable; avatar sessions pick it per session via /model without changing the account default.
    // 最新一次读到的模型清单是空的（多半没开通模型权限，#2765）：置不可用并写原因，试答不开会话空等。
    const noModels = require('../../core/assistant-gateway-route').personalCatalogEmpty(dataDir, env);
    if (me) rows.push({ id: 'personal', label: '个人账号', usable: !noModels, ...(noModels ? { reason: require('../../core/codeagent-model-probe').EMPTY_MODELS_HINT } : {}), models: idsOf(models, me.models?.length ? me.models : (me.defaultModel ? [me.defaultModel] : [])), options: models, defaultModel: me.defaultModel || '', pool: false });
  } catch { /* 个人账号没登录时不列 */ }
  for (const r of team.rows.filter(row => !row.personal)) {
    const options = optionsOf(r.id);
    rows.push({ id: r.id, label: r.label, usable: r.usable, reason: r.unavailableReason, models: idsOf(options, r.models || []), options, defaultModel: r.defaultModel || '', activeSessions: r.activeSessions || 0, pool: true });
  }
  const gateway = gatewayRow(dataDir);
  if (gateway) rows.push(gateway);
  const codeagentAvailable = !!require('../../core/community-setup').findCommand('codeagent', env);
  // 和后台会话同一份完整目录判定（11-27：没有可用 CodeAgent 时的自动默认可能是 Claude Code · 自有接口 / 公司模型，不只部门 key）。
  const featureChoice = choice.resolve(dataDir, 'avatar', { env });
  // 设置页给分身单独选过接口的来源和模型：分身页点回 CodeAgent 账号时要一起撤掉。
  const ifacePick = require('../../core/codeagent-assistant-route').featureInterface(dataDir, 'avatar');
  return { rows, codeagentAvailable, featureChoice: ifacePick ? { ...featureChoice, ifacePick } : featureChoice };
}

// 部门 API key（网关）这一行（R45，11-24 反馈「分身不能配自定义 API / 平台模型，只能用 CodeAgent」）：
// 和「设置 → 功能使用的 Agent → 分身」是同一个设置（所有分身共用），这里只是把它放到分身页能直接点到的地方。
// 模型 = key 的对话模型表 + 手填测通的；没存 key 时照样列出、置灰并写原因，同事知道有这条路。
function gatewayRow(dataDir, deps = {}) {
  try {
    const route = deps.route || require('../../core/assistant-gateway-route');
    const gw = deps.gateway || require('../../core/api-gateway');
    const pref = (deps.routes || require('../../core/codeagent-assistant-route')).featurePreference(dataDir, 'avatar');
    const view = gw.read(dataDir);
    const a = route.availability(dataDir, deps.availability || {});
    const models = [...new Set([...gw.modelChoices(dataDir).map(m => m.id), ...(view.customModels || [])])];
    // configured：存了「分身用部门 key」；selected：它此刻真的生效（key 能用、所选模型还在表里）。
    // 和会话实际走的线路同一口径（core/feature-agent-choice.js resolve）：失效时页面亮实际生效的 CodeAgent 账号，残留由点回 CodeAgent 时一并清掉（审查 P1）。
    const configured = pref?.kind === route.KIND;
    // 没选过、走自动默认（没有可用 CodeAgent + 部门 key 可用，R49-2）也算选中：自检、试答、后台会话三处同一口径（审查 P1-2）。
    let auto = false;
    // 11-27：自动默认按 feature-agent-choice 的完整判定，只有它真的落在部门 key 上才亮这一行（落在自有接口 / 公司模型时不亮）。
    if (!pref && a.available) {
      try {
        if (deps.autoDefault) auto = !!deps.autoDefault();
        else { const r = require('../../core/feature-agent-choice').resolve(dataDir, 'avatar', deps.availability || {}); auto = !!r.auto && r.selected?.kind === route.KIND; }
      } catch { auto = false; }
    }
    const selected = (configured && a.available && (!pref.model || models.includes(pref.model))) || !!auto;
    return { id: route.KIND, label: route.LABEL, usable: a.available, reason: a.available ? '' : `${a.reason}（到 Token 页「部门 API」处理）`,
      models, defaultModel: view.model || '', pool: false, gateway: true, configured, selected, ...(auto ? { auto: true } : {}), model: selected && pref ? pref.model || '' : '' };
  } catch { return null; }
}

// 外发消息、附件选取/修改/打开、撤回、自动回复开关与批量操作仅允许主窗口主页面调用（与助理待审卡同口径）。
const MAIN_FRAME_ONLY = new Set([
  'send', 'pick-attachment', 'remove-attachment', 'toggle-attachment-kind', 'open-attachment',
  'recall', 'finish-many', 'clear-reminds', 'auto-send', 'create', 'one-click-setup', 'rebuild-memory', 'set-leader', 'update', 'remove', 'pause-all',
  'persona', 'tryout-run', 'tryout-rate', 'tryout-cancel',
  'drop', 'done', 'remind-only', 'redraft', 'correct-item', 'correction-toggle', 'reassign-target',
  'work-cwd', 'pick-source',
]);

function registerAvatarIpc(ipcMain, getService, { dialog = null, getWindow = () => null, fromMainWindowFrame = null } = {}) {
  const id = r => String(r?.avatarId || ''), item = r => String(r?.itemId || '');
  const handlers = {
    status: (s, r) => s.status({ autoCheck: r?.autoCheck === true }),
    // force：用户在选群处点「重新读取」，已有当天快照也现查一次 WeLink 最近会话（5 秒内只查一次）。
    targets: (s, r) => s.targets({ refresh: true, force: r?.force === true }),
    create: (s, r) => s.create(r || {}),
    'one-click-setup': (s, r) => s.oneClickSetup(r || {}),
    'rebuild-memory': (s, r) => s.rebuildMemory(id(r)),
    'set-leader': (s, r) => s.setLeader(r || {}),
    update: (s, r) => s.update(id(r), { ...(r?.patch || {}), ...(r?.expectedOwner ? { expectedOwner: r.expectedOwner } : {}) }),
    // 免确认自动回复：打开必须带 ack（页面上勾了风险确认），关闭随时生效。
    'auto-send': (s, r) => s.setAutoSend(id(r), { on: typeof r?.on === 'boolean' ? r.on : undefined, ack: r?.ack === true, scope: r?.scope, ...(r?.expectedBindingKey !== undefined ? { expectedBindingKey: r.expectedBindingKey } : {}), convs: r?.convs, ...(r?.expectedOwner ? { expectedOwner: r.expectedOwner } : {}) }),
    remove: (s, r) => s.remove(id(r)),
    'pause-all': (s, r) => s.pauseAll(r?.paused !== false),
    persona: (s, r) => s.regeneratePersona(id(r)),
    'tryout-samples': (s, r) => s.tryoutSamples(id(r)),
    'tryout-run': (s, r) => s.runTryout(id(r), r || {}),
    'tryout-rate': (s, r) => s.rateTryout(id(r), r || {}),
    'tryout-cancel': (s, r) => s.cancelTryout(id(r)),
    'correct-item': (s, r) => s.correctItem(id(r), item(r), r || {}),
    'corrections-list': (s, r) => s.correctionsList(id(r)),
    'correction-toggle': (s, r) => s.correctionToggle(id(r), r || {}),
    'reassign-target': (s, r) => s.reassignTarget(id(r), item(r), r || {}),
    'feedback-context': (s, r) => s.feedbackContext(id(r), item(r)),
    send: (s, r) => s.send(id(r), item(r), String(r?.text || ''), { ackRisk: r?.ackRisk === true }),
    'pick-attachment': async (s, r) => {
      let paths = [];
      if (process.env.CLAUDE_HUB_E2E_FAKE_HOME === '1' && process.env.CLAUDE_HUB_E2E_PICK_FILES) {
        paths = String(process.env.CLAUDE_HUB_E2E_PICK_FILES).split('|').map(x => x.trim()).filter(Boolean);
      } else {
        if (!dialog?.showOpenDialog) throw new Error('当前环境无法打开文件选择框');
        const got = await dialog.showOpenDialog(getWindow(), { title: '添加要发送的图片或文件（支持图片 jpg/png/gif/bmp 及 ≤200 MB 文件）', properties: ['openFile', 'multiSelections'] });
        if (got.canceled || !got.filePaths?.length) return { ...s.status(), canceled: true };
        paths = got.filePaths;
      }
      return s.addAttachments(id(r), item(r), paths, { origin: 'user-picked' });
    },
    'remove-attachment': (s, r) => s.removeAttachment(id(r), item(r), String(r?.attachmentId || '')),
    'toggle-attachment-kind': (s, r) => s.toggleAttachmentKind(id(r), item(r), String(r?.attachmentId || ''), String(r?.kind || '')),
    'open-attachment': (s, r) => {
      const filePath = s.attachmentFilePath(id(r), item(r), String(r?.attachmentId || ''));
      if (process.env.CLAUDE_HUB_E2E_FAKE_HOME === '1') return { ok: true, revealed: true };
      require('electron').shell.showItemInFolder(filePath);
      return { ok: true, revealed: true };
    },
    recall: (s, r) => s.recall(id(r), item(r)),
    drop: (s, r) => s.drop(id(r), item(r)),
    done: (s, r) => r?.action === 'confirm-answered' ? s.confirmAnswered(id(r), item(r)) : s.done(id(r), item(r)),
    'remind-only': (s, r) => s.remindOnly(id(r), item(r)),
    redraft: (s, r) => s.redraft(id(r), item(r)),
    // 待确认批量处理（#2256）：action = send | drop | done，items = [{ avatarId, itemId, text? }]，逐条返回结果。
    'finish-many': (s, r) => s.finishMany(String(r?.action || ''), Array.isArray(r?.items) ? r.items : []),
    // 批量清理旧提醒（仅把 state === 'remind' 标为 done，绝不动 ready 待审草稿；支持 itemIds 快照锁定）。
    'clear-reminds': (s, r) => s.clearReminds(id(r), { conv: String(r?.conv || ''), ...(Array.isArray(r?.itemIds) ? { itemIds: r.itemIds } : {}) }),
    relogin: (s, r) => s.recheckLogin({ retryTick: r?.retryTick === true, avatarId: id(r), itemId: item(r) }),
    recheck: (s, r) => s.recheckLogin({ retryTick: r?.retryTick === true, avatarId: id(r), itemId: item(r) }),
    session: (s, r) => s.sessionOf(id(r)),
    'open-session': (s, r) => s.openSession(id(r)),
    // 分身会话的启动目录（R64；Issue #33 起任何存在的文件夹都能选）：选目录，或恢复默认（r.reset）。
    'work-cwd': async (s, r) => {
      if (r?.reset) return s.setWorkCwd('');
      const got = await dialog.showOpenDialog(getWindow(), { title: '选分身的启动目录（用外部模型时选公司代码仓库，你在主页用 CodeAgent 打开过的就行）', properties: ['openDirectory'] });
      if (got.canceled || !got.filePaths?.[0]) return { ...s.status(), canceled: true };
      return s.setWorkCwd(got.filePaths[0]);
    },
    'pick-source': async (s, r) => {
      if (r?.identity === 'bot') {
        const owner = s.need();
        s.assertExpectedOwner(r, owner);
        const got = await dialog.showOpenDialog(getWindow(), {
          title: '选择可在群内共享的文本资料', properties: ['openFile', 'multiSelections'],
          filters: [{ name: '文本资料', extensions: ['md', 'txt', 'csv', 'json'] }],
        });
        if (got.canceled || !got.filePaths?.length) return { ok: true, sources: [] };
        const files = got.filePaths.map(file => ({ path: file, type: 'file' }));
        const sources = await require('../../core/avatar/robot-context').checkSources(files);
        if (owner !== s.need()) throw new Error('账号已切换，请重新选择资料');
        return { ok: true, sources };
      }
      const dir = r?.type === 'dir', got = await dialog.showOpenDialog(getWindow(), { title: dir ? '选择资料文件夹' : '选择资料文件', properties: [dir ? 'openDirectory' : 'openFile'] });
      if (got.canceled || !got.filePaths?.[0]) return { ok: true, source: null };
      return { ok: true, source: { path: got.filePaths[0], name: path.basename(got.filePaths[0]), type: dir ? 'dir' : 'file' } };
    },
  };
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle('avatar:' + name, async (event, request = {}) => {
      if (MAIN_FRAME_ONLY.has(name) && fromMainWindowFrame && !fromMainWindowFrame(event)) {
        return { ok: false, error: '只有主窗口能执行此操作' };
      }
      try {
        const service = getService();
        if (!service) return { ok: true, available: false, missing: true, reason: '分身只在公司电脑上可用' };
        return await handler(service, request);
      } catch (error) { return { ok: false, error: error.message }; }
    });
  }
}

module.exports = { registerAvatarIpc, listAvatarBackends, gatewayRow };
