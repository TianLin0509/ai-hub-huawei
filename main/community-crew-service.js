'use strict';
// 社区·我的团队的主进程接线（2026-11-28）：把 core/community-crew/service.js 接到 IPC、界面推送、桌宠提醒和模型。
// 只在公司版、社区开着（没开纯离线模式）时工作；关掉社区时停止读写信箱，页面显示锁定。
const fs = require('node:fs');
const path = require('node:path');
const { createCrewService, crewOutboundGuard } = require('../core/community-crew/service');
const { createLocalKnowledge } = require('../core/community-crew/local-knowledge');
const { createCrewTaskRunner } = require('./community-crew-task-runner');

// 来信作答的接口优先包装（单独导出便于单测）：返回 prompt → 回答正文。
function interfaceRunModel({ interfaceRuntime = null, legacy, logger = console } = {}) {
  return prompt => require('../core/interface-first').interfaceFirst({
    feature: 'crewAnswer', prompt, timeoutMs: 90000, runtime: interfaceRuntime,
    legacyLabel: '一问一答', legacy: () => legacy(prompt),
    onFallback: note => logger.warn?.('[crew] 作答' + note.text),
  });
}
function createCommunityCrewMain({ dataDir, isEnabled, communityService, sendToRenderer = () => {}, publishNotice = () => {}, logger = console, selfDistill = () => null, transport, shareTools, httpHost, httpPort, ipCandidates, taskRunner = null, taskSessionDeps = null, localKnowledge = null, localKnowledgeDeps = null, interfaceRuntime = null, mateHandler = null, mateWantsListen = () => false, legacyPassive = false } = {}) {
  const profile = () => {
    let pet = '01-cat', petName = '';
    try { const p = JSON.parse(fs.readFileSync(path.join(dataDir, 'hub-pet.json'), 'utf8')); pet = String(p.role || pet); petName = String(p.petName || ''); } catch { /* 没设过桌宠 */ }
    // 2026-11-30 RSI：团队是熟人之间用的，名字先用「个人」页的称呼或自动认出的真名（WeLink 中文名 → Git → 系统用户名），
    // 排行榜的匿名昵称（如「团子·A3F9」）同事认不出、也没法「问问张三」，只在前两者都没有时才用。排行榜本身仍匿名。
    let nick = '';
    try {
      const p = JSON.parse(fs.readFileSync(path.join(dataDir, 'profile', 'profile.json'), 'utf8'));
      nick = String((p && (p.nickname || (p.identity && p.identity.name))) || '').trim().slice(0, 24);
    } catch { /* 个人页还没建档 */ }
    if (!nick) try { const c = typeof communityService === 'function' ? communityService() : communityService; nick = (c && c.settings().nick) || ''; } catch { /* 社区未就绪 */ }
    return { nick, pet, petName };
  };
  // 回信与草稿：用「设置 › 功能模型」里为本功能选的后端；没选过时用 CodeAgent（有就用），都没有就不调模型（来信只等本人回）。
  // 公司版按后端放行 CodeAgent（2026-12-01 修复：原 assertExternalAiAllowed 在公司版无条件抛错，把 CodeAgent 也一并拦死）。
  // 接口优先（2026-12-05，core/interface-first.js）：来信、资料和同线程历史已在提问里拼好，先经本机公司模型接口单轮作答
  // （零工具，天然满足「能关闭全部工具」）；没注入运行时、「方式」不是接口或接口不可用时走下面原来的一问一答。
  const runModel = interfaceRunModel({ interfaceRuntime, legacy: prompt => runModelLegacy(prompt), logger });
  const runModelLegacy = async prompt => {
    const choice = require('../core/feature-agent-choice');
    let selected = null;
    try { selected = choice.resolve(dataDir, 'crew').selected; } catch { selected = null; }
    if (selected && !['codeagent', 'claude'].includes(selected.kind)) selected = null;
    if (!selected && require('../core/community-setup').findCommand('codeagent')) selected = { kind: 'codeagent', model: '' };
    if (!selected) return '';
    try { require('../core/company-ai-policy').assertFeatureKindAllowed(selected.kind); }
    catch (e) { if (e && typeof e === 'object' && !e.code) e.code = 'CREW_POLICY'; throw e; }
    return require('../core/feature-agent-run').run(selected, prompt, { dataDir, timeoutMs: 90000, crew: true });
  };
  // 隔离测试实例：可用本地文件夹假装局域网（见 core/community-crew/fake-net.js），也可指定 HTTP 测试端口或关掉模型调用。
  const extra = {};
  if (transport !== undefined) extra.transport = transport;
  if (shareTools !== undefined) extra.shareTools = shareTools;
  if (httpHost !== undefined) extra.httpHost = httpHost;
  if (httpPort !== undefined) extra.httpPort = httpPort;
  if (ipCandidates !== undefined) extra.ipCandidates = ipCandidates;
  if (taskRunner) {
    extra.taskRunner = taskRunner;
  } else if (taskSessionDeps && typeof taskSessionDeps.createSession === 'function') {
    extra.taskRunner = createCrewTaskRunner({
      dataDir,
      privateMailbox: path.join(dataDir, 'community', 'crew', 'mailbox'),
      ...taskSessionDeps,
      logger,
    });
  }
  if (localKnowledge) {
    extra.localKnowledge = localKnowledge;
  } else if (localKnowledgeDeps && (typeof localKnowledgeDeps.searchSessions === 'function' || typeof localKnowledgeDeps.listMemoryFiles === 'function')) {
    extra.localKnowledge = createLocalKnowledge({
      dataDir,
      privateMailbox: path.join(dataDir, 'community', 'crew', 'mailbox'),
      searchSessions: localKnowledgeDeps.searchSessions || null,
      listMemoryFiles: localKnowledgeDeps.listMemoryFiles || null,
      resolveSessionMeta: localKnowledgeDeps.resolveSessionMeta || null,
      guardText: crewOutboundGuard,
      hitBlocked: (text, terms) => Array.isArray(terms) && terms.some(t => t && t.length >= 2 && String(text || '').toLowerCase().includes(t.toLowerCase())),
      logger,
    });
  }
  if (require('../core/data-dir').isIsolatedHub()) {
    if (process.env.AI_HUB_CREW_FAKE_NET) { const f = require('../core/community-crew/fake-net').fakeNet(process.env.AI_HUB_CREW_FAKE_NET); extra.shareTools = f.shareTools; extra.ipCandidates = () => [f.ip]; }
    if (process.env.AI_HUB_CREW_PORT != null && process.env.AI_HUB_CREW_PORT !== '') {
      const p = Number(process.env.AI_HUB_CREW_PORT);
      if (Number.isInteger(p) && p >= 0 && p <= 65535) extra.httpPort = p;
    }
    if (process.env.AI_HUB_CREW_HTTP_HOST) extra.httpHost = String(process.env.AI_HUB_CREW_HTTP_HOST).trim();
    // 同机双实例体验（团队 tab v2）：只监听回环时本机对外地址也报回环，免得报网卡地址却连不上、也不触发防火墙弹窗。
    if (extra.httpHost === '127.0.0.1' && !extra.ipCandidates) extra.ipCandidates = () => ['127.0.0.1'];
    if (process.env.AI_HUB_CREW_NO_MODEL === '1') extra.runModel = null;
  }
  const svc = createCrewService({
    dataDir, isEnabled, profile, runModel, logger, ...extra, mateHandler, mateWantsListen, legacyPassive,
    // 蒸馏自己：本人打开「应用到社区」时团队代答用本人口吻，发出前过出口拦截（拦下就退回通用回答，审计记在画像目录）。
    selfStyle: () => selfDistill()?.forTarget?.('community') || null,
    selfGuard: async text => { const s = selfDistill(); return s ? s.guard(text, { where: 'crew-answer' }) : { ok: false, hit: 'unavailable' }; },
    emit: (type, data) => { try { sendToRenderer('community-crew:' + type, data); } catch { /* 窗口没开 */ } },
    notify: n => {
      try {
        const sid = n && (n.crewId || n.tab) ? `community-crew:${n.crewId || ''}:${n.tab || 'mail'}:${n.itemId || ''}` : 'community-crew';
        publishNotice({ id: n.id, kind: 'crew', notify: true, cta: '查看', title: n.title, text: n.text || '', sessionId: sid });
      } catch { /* 桌宠没开 */ }
    },
  });
  function registerIpc(ipcMain) {
    for (const [name, fn] of Object.entries(svc.handlers)) {
      ipcMain.handle('community-crew:' + name, async (_e, req = {}) => {
        if (!isEnabled()) return { ok: false, state: 'disabled', error: '已开启纯离线模式' };
        try { return await fn(req || {}); } catch (e) { return { ok: false, error: e.message }; }
      });
    }
    // 打开收到的文件夹、选文件/选文件夹：界面按钮直接用。
    ipcMain.handle('community-crew:open-path', async (_e, req = {}) => {
      const p = String(req.path || '');
      if (!p || !fs.existsSync(p)) return { ok: false, error: '文件或文件夹不存在' };
      const err = await require('electron').shell.openPath(p);
      return err ? { ok: false, error: err } : { ok: true };
    });
    ipcMain.handle('community-crew:pick-dir', async () => {
      const { dialog, BrowserWindow } = require('electron');
      const r = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || undefined, { properties: ['openDirectory'] });
      return r.canceled || !r.filePaths[0] ? { ok: false } : { ok: true, path: r.filePaths[0] };
    });
    ipcMain.handle('community-crew:pick-file', async () => {
      const { dialog, BrowserWindow } = require('electron');
      const r = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || undefined, { properties: ['openFile'] });
      return r.canceled || !r.filePaths[0] ? { ok: false } : { ok: true, path: r.filePaths[0] };
    });
  }
  return { ...svc, registerIpc, profile };
}

module.exports = { createCommunityCrewMain, interfaceRunModel };
