'use strict';
// 公司版「助理」页的主进程入口（2026-10-16）：页面只经这些 IPC 读状态、提问、改设置；
// 扫码登录、日历初始化只在用户点按钮时调用（core/company-assistant/service.js）。
// 公司会议域名：本机已知的公司域名，其次助理设置里的邮箱域名；都没有时 https 入会链接不放行（joinwelink:// 不受影响）。
function meetingDomain(service) {
  const domain = require('../../core/company-domain');
  try { const known = service.deps?.dataDir ? domain.knownDomain(service.deps.dataDir).domain : ''; if (known) return known; } catch { /* 再看邮箱 */ }
  try { return domain.companyDomainOf(service.settings?.()?.email || '') || ''; } catch { return ''; }
}

// 用户授权类的入口（确认动作、确认后交给会话、会议全天伴侣开关、WeLink 待审发送与选文件）只认主窗口主页面（C32 复审 P2-1，同 quit-guard 的口径）。
const MAIN_FRAME_ONLY = new Set([
  'confirm-action', 'handoff-chat',
  'meeting-companion:set', 'meeting-companion:open',
  'welink-draft-send', 'welink-draft-pick-attachment', 'welink-draft-remove-attachment',
  'welink-draft-toggle-kind', 'welink-draft-update-text', 'welink-draft-cancel', 'welink-draft-recall',
  'welink-draft-open-attachment', 'phone-confirm-assistant',
]);
function registerCompanyAssistantIpc(ipcMain, service, { fromMainWindowFrame = null, sendToRenderer = null } = {}) {
  if (sendToRenderer && service?.deps?.dataDir) service.badgeStudio = require('./annual-badges-studio').registerBadgeStudioIpc(ipcMain, service, { fromMainWindowFrame, sendToRenderer });
  // 后台 welink-cli 用助理目录下的凭据副本，和用户终端里的 welink-cli 互不顶号（welink-home.js）。
  try { if (service?.dir) require('../../core/company-assistant/welink-home').configure({ dir: service.dir }); } catch (error) { console.warn('[welink-home] 未启用：', error && error.message); }
  // 提醒卡、今天栏挑入会链接用的公司域名，和 open-meeting 校验用同一个取法。
  require('../../core/company-assistant/meeting-link').configureDomain(() => meetingDomain(service));
  const handlers = {
    'annual-badges': require('./annual-badges').createBadgesHandler(service, fromMainWindowFrame),
    // page：助理页自己读状态时带上，记「最后打开助理页」；侧栏、头像页等其他地方读状态不算（7 天未打开时后台 WeLink 取数降到 30 分钟）。
    status: request => { if (request?.page === true) service.notePageOpen?.(); return service.status(); },
    // 助理页打开/关闭（包1）：只在页面开着时预开会话、核对登录、刷新 PPT 状态。
    'page-view': request => service.notePageView(request?.open !== false),
    refresh: async () => { const r = service.manualRefresh ? await service.manualRefresh() : (await service.refresh({ force: true, priority: 'user', trigger: 'manual' }), {});
      return { ...service.status(), refreshJoined: !!r.joined, refreshSince: r.since || null }; },
    // auto：打开页面时自动补的（不是本人点的），按后台处理：跟随「每日 AI 简报」开关、不退回助理会话。
    'brief-now': async request => { await service.generateBrief(request?.auto === true ? { background: true } : { force: true }); return service.status(); },
    ask: request => ({ ok: true, item: service.ask(String(request?.text || ''), { entry: request?.entry === 'ppt' ? 'ppt' : '' }) }),
    'retry-chat': request => ({ ok: true, item: service.retryChat(String(request?.id || '')) }),
    // 读过外部内容、动作被拒后没自动降级的一问：用户确认后交给会话（C32）。
    'handoff-chat': request => ({ ok: true, item: service.handoffChat(String(request?.id || '')) }),
    // 「停止这一问」（审计 A3-17）：只结束这一问，其他队列照常。
    'stop-chat': async request => ({ ok: true, item: await service.stopChat(String(request?.id || '')) }),
    // 工具循环里要用户确认的动作（读过外部材料后的会话控制、提醒、记忆写入）：「执行 / 不执行」。
    'confirm-action': request => service.confirmAction({ chatId: String(request?.chatId || ''), actionId: String(request?.actionId || ''), ok: request?.ok === true }),
    // 没听清提醒时间的卡片：填时间后设提醒，或不设了。
    'remind-with-time': request => service.remindWithTime({ chatId: String(request?.chatId || ''), at: String(request?.at || ''), cancel: request?.cancel === true }),
    'revert-runtime': request => service.revertRuntime(String(request?.feature || '')),
    'mark-done': request => service.markDone(String(request?.source || ''), request?.done !== false),
    // 2026-11-16：「等你回复」全部处理了 / 撤销放回 / 立即 AI 复核
    'mark-awaiting-done': () => service.markAwaitingDone(),
    'restore-awaiting': request => service.restoreAwaiting(request?.items),
    'reply-review-now': () => ({ ok: true, ...service.startReplyReview('manual'), status: service.status() }),
    'digest-notice': request => service.digestNotice(String(request?.id || '')),
    // 每日固定提醒（2026-12-04）：助理页「每日提醒」和桌宠右键都打开同一个小面板；数据在桌宠提醒里，助理没开也能用。
    'daily-reminders': () => ({ ok: true, ...service.petReminders.dailyList() }),
    'daily-reminder-save': request => ({ ok: true, rule: service.petReminders.dailySave(request || {}), ...service.petReminders.dailyList() }),
    'daily-reminder-toggle': request => ({ ok: true, rule: service.petReminders.dailyToggle(String(request?.id || ''), request?.enabled !== false), ...service.petReminders.dailyList() }),
    'daily-reminder-remove': request => ({ ok: service.petReminders.dailyRemove(String(request?.id || '')) || false, error: '这条每日提醒已经不在了', ...service.petReminders.dailyList() }),
    // 今天栏「我的待办」（D5，2026-12-10）：读写的就是桌宠待办，不另起一套；一行输入的时间识别和桌宠卡片同一个解析器。
    // 每次改动都会经 petReminders.changed() 发一次 company-assistant:changed，开着的助理页和桌宠卡片各自重新读。
    todos: () => ({ ok: true, ...service.petReminders.todos() }),
    'todo-add': request => {
      const text = String(request?.text || '').trim();
      if (!text) return { ok: false, error: '先写一句要做的事' };
      const r = require('../../core/hub-pet/todo-parse').parseTodo(text, service.now ? service.now() : Date.now());
      service.petReminders.addTodo({ title: r.title, at: r.at, later: r.later });
      return { ok: true, warn: r.warn || '', state: service.petReminders.todos() };
    },
    'todo-act': request => {
      const type = String(request?.type || '');
      if (!['done', 'reopen', 'remove'].includes(type)) return { ok: false, error: '不支持的操作', state: service.petReminders.todos() };
      const ok = !!service.petReminders.todoAction({ op: type, id: String(request?.id || '') });
      return { ok, ...(ok ? {} : { error: '这条待办已经变了，刷新后再试' }), state: service.petReminders.todos() };
    },
    'reminder-snooze': request => {
      const minutes = Number(request?.minutes) || 10;
      const ok = !!service.petReminders.snooze(String(request?.id || ''), minutes * 60000);
      return { ok, ...(ok ? {} : { error: '这条提醒已经处理过了' }) };
    },
    'reminder-done': request => {
      const ok = service.petReminders.acknowledge([String(request?.id || '')]).length > 0;
      return { ok, ...(ok ? {} : { error: '这条提醒已经处理过了' }) };
    },
    source: request => service.sourceContext(String(request?.source || ''), request?.day),
    'set-settings': request => ({ ok: true, settings: service.setSettings(request || {}) }),
    'model-settings': request => service.modelSettings(request?.account || 'personal'),
    'set-model-choice': request => service.setModelChoice(request || {}),
    memory: request => service.memory.execute(request || { op: 'list' }, { fromSettings: true }),
    login: async request => ({ ok: true, flow: await service.login({ restart: !!request?.restart, clean: !!request?.clean }) }),
    'login-cli': async () => ({ ok: true, flow: await service.openCliLogin() }),
    // 2026-12-17：把当前登录码存成 PNG 放进系统「下载」文件夹，本人发到自己手机、在 WeLink 扫一扫里从相册识别。
    // 隔离测试用 AI_HUB_TEST_DOWNLOADS_DIR 指到临时目录，不往真「下载」里写。
    'save-login-qr': () => ({ ok: true, ...service.saveLoginQr({ dir: process.env.AI_HUB_TEST_DOWNLOADS_DIR || require('electron').app.getPath('downloads') }) }),
    // 2026-11-19：设置里「退出 WeLink 登录」——清掉本机 welink-cli 凭据并停掉自动续期。
    'welink-logout': async () => ({ ok: true, ...(await service.logout()) }),
    'setup-calendar': request => service.setupCalendar(String(request?.email || '')),
    // 「手机」设置页（2026-10-18）：选群、开关、推送范围；测试消息只发到选定的群。
    // 找 welink-cli（2026-10-19）：「再找一次」立刻全盘找；「手动选择…」弹系统选择框。
    'find-cli': async () => ({ ok: true, search: await service.findCli({ force: true }) }),
    'install-cli': () => service.installCli(),
    'pick-cli': async () => {
      const { dialog, BrowserWindow } = require('electron');
      const r = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || undefined, { title: '选择 welink-cli', properties: ['openFile'], filters: [{ name: 'welink-cli', extensions: ['exe', 'cmd'] }] });
      if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
      return service.useCliPath(r.filePaths[0]);
    },
    'pick-data-root': async () => {
      const { dialog, BrowserWindow } = require('electron');
      const r = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || undefined, { title: '选择助理数据目录', defaultPath: service.dir, properties: ['openDirectory', 'createDirectory'] });
      if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
      return { ok: true, settings: service.setSettings({ dataRoot: r.filePaths[0] }) };
    },
    'pick-work-dir': async () => {
      const { dialog, BrowserWindow } = require('electron');
      const r = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || undefined, { title: '选择我的工作目录', defaultPath: service.userWorkDir().path || undefined, properties: ['openDirectory', 'createDirectory'] });
      if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
      return { ok: true, settings: service.setSettings({ workDir: r.filePaths[0] }) };
    },
    'phone-status': () => {
      const phone = service.phone.status(), reg = phone.bot?.register;
      // 二维码图画不出来时只少一张图，「在电脑 WeLink 里打开」照样能用，不让整页打不开。
      if (reg?.weUrl && ['waiting', 'scanned'].includes(reg.status)) { try { reg.qr = require('../../core/company-assistant/welink-bot').qrImage(reg.weUrl); } catch (e) { reg.qr = ''; reg.qrError = e.message; } }
      return { ok: true, phone, conversations: service.status().conversations };
    },
    // WeLink 私聊助理（beta）：用户点了才扫码绑定；在电脑 WeLink 里直接打开确认页；解除绑定。
    'bot-register': async request => {
      const info = await service.bot.register({ bindOnly: request?.bindOnly === true });
      return { ok: true, regId: info?.id || 0 };
    },
    'bot-cancel-register': request => {
      const id = Number(request?.id) || 0;
      const bindOnlyOnly = request?.bindOnlyOnly === true;
      const pendingOnly = request?.pendingOnly === true;
      return { ok: true, cancelled: service.bot.cancelRegistration({ id, bindOnlyOnly, pendingOnly }) };
    },
    'bot-open': async () => {
      const url = service.bot.status().register?.pcUrl;
      if (!url || !/^welink:\/\//i.test(url)) throw new Error('二维码还没生成，先点「绑定到 WeLink」');
      await require('electron').shell.openExternal(url);
      return { ok: true };
    },
    // 私聊助理断开时一键重连（#537）：助理没开时说清楚要先开哪个开关。
    'bot-reconnect': () => {
      const p = service.phone.settings();
      if (!service.bot?.hasCred()) throw new Error('还没绑定 WeLink 私聊助理，先点「绑定到 WeLink」');
      if (!service.bot.hasAvatarGroups?.()) {
        if (!service.phone.viaBot(p) || !p.enabled) throw new Error('私聊助理没开启，先点「改用私聊助理」');
        if (!service.started || service.paused) throw new Error('助理还没开启，先打开助理再重连');
      }
      service.bot.reconnectByUser();
      return { ok: true };
    },
    // 会前提醒、今天栏的「立即入会」（2026-12-09）：页面给的链接在这里再按白名单校验一次，只放行 joinwelink:// 和公司官方会议域名的 https。
    'open-meeting': async request => {
      const ML = require('../../core/company-assistant/meeting-link');
      const v = ML.validateMeetingJoinUrl(request?.url, meetingDomain(service));
      if (!v.ok) throw new Error('没有打开：' + v.reason);
      // 隔离界面验收（假 HOME 下）只记录要打开的链接，不真的弹系统「选择应用」窗口。
      if (process.env.CLAUDE_HUB_E2E_FAKE_HOME === '1' && process.env.CLAUDE_HUB_E2E_OPEN_LOG) { require('node:fs').appendFileSync(process.env.CLAUDE_HUB_E2E_OPEN_LOG, v.url + '\n'); return { ok: true, kind: v.kind }; }
      await require('electron').shell.openExternal(v.url);
      return { ok: true, kind: v.kind };
    },
    'bot-forget': async () => {
      service.bot.forget();
      if (service.phone.viaBot()) await service.setPhone({ enabled: false, transport: 'group' });
      return { ok: true };
    },
    'phone-settings': request => service.setPhone(request || {}),
    'phone-test': async () => ({ ok: await service.phone.send('测试消息：Hub 能往这个群发消息。在这里直接跟我说话就行。', 'test') }),
    'phone-confirm-assistant': async request => ({ ok: true, check: await service.phone.confirmAssistant({ groupId: request?.groupId, account: request?.account }) }), // 核对结果自带 ok，包一层，免得「待确认」被页面当成调用失败
    'phone-check-group': async request => ({ ok: true, check: await service.phone.checkGroup(String(request?.groupId || '')) }),
    'ppt-status': async () => ({ ok: true, ppt: await service.ppt.refresh({ force: true }) }),
    'ppt-query': request => service.ppt.execute(request?.op || 'status', request || {}),
    'ppt-open': request => service.ppt.open(String(request?.id || '')),
    'room-status': async () => { await service.rooms.tick(); return { ok: true, rooms: service.rooms.status() }; },
    'room-details': () => ({ ok: true, rooms: service.rooms.details() }),
    'room-open-folder': async request => {
      const names = { data: '', logs: 'logs', screenshots: 'screenshots' };
      if (!Object.hasOwn(names, request?.kind)) throw new Error('不支持的会议室目录');
      const fs = require('node:fs'), path = require('node:path');
      const dir = path.join(service.rooms.home(), names[request.kind]);
      fs.mkdirSync(dir, { recursive: true });
      const error = await require('electron').shell.openPath(dir);
      if (error) throw new Error(error);
      return { ok: true };
    },
    'room-command': request => service.rooms.command(request?.op, request?.rules || {}, { user: true }),
    // w3 登录中心（2026-12-06）：「登录 w3 并重试」——打开 HUB-H 的 w3 登录小窗，登上后（能确认是同一件事时）自动重试一次预订。
    'room-w3-login': request => ({ ok: true, rooms: request?.cancel === true ? service.rooms.cancelW3Retry() : service.rooms.loginW3({ retry: request?.retry !== false }) }),
    'room-schedule': request => ({ ok: true, rooms: service.rooms.saveSchedule(request || {}) }),
    'room-connect': async () => ({ ok: true, rooms: await service.rooms.ensure({ user: true }) }),
    'room-reconnect': async () => ({ ok: true, rooms: await service.rooms.reconnect() }),
    // 2026-11-27 R51：被别的秘书终结者进程拦下时，「我已退出，重新检测」与「帮我结束它」（页面先二次确认）。
    'room-recheck': async () => ({ ok: true, rooms: await service.rooms.recheck() }),
    'room-stop-external': async () => ({ ok: true, rooms: await service.rooms.stopExternal() }),
    'room-discover': async () => ({ ok: true, rooms: await service.rooms.discover() }),
    'room-install': async () => ({ ok: true, rooms: await service.rooms.install() }),
    'room-pick': async () => {
      const { dialog } = require('electron');
      const r = await dialog.showOpenDialog({ title: '选择秘书终结者', properties: ['openFile'], filters: [{ name: '秘书终结者', extensions: ['exe'] }] });
      if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
      return { ok: true, rooms: service.rooms.useExecutable(r.filePaths[0]) };
    },
    // 2026-12-08：会议室数据目录被搬走后，「选择新位置」指到它现在所在的文件夹。
    'room-pick-home': async () => {
      const { dialog } = require('electron');
      const r = await dialog.showOpenDialog({ title: '选择会议室数据所在的文件夹（里面有 config.json、booking_history.json）', properties: ['openDirectory'] });
      if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
      return { ok: true, rooms: await service.rooms.useHome(r.filePaths[0]) };
    },
    'ppt-pick-index': async () => {
      const { dialog } = require('electron');
      const r = await dialog.showOpenDialog({ title: '选择 PPT Doctor 文字索引', properties: ['openFile'], filters: [{ name: 'SQLite 索引', extensions: ['db', 'sqlite', 'sqlite3'] }] });
      if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
      service.setSettings({ ppt: { db: r.filePaths[0] } });
      return { ok: true, ppt: await service.ppt.refresh({ force: true }) };
    },
    // 「打开会话」：助理会话关着就先按原生身份恢复，再交给界面选中。
    'open-session': async request => {
      const id = await service.ensureSession(request || {});
      return { ok: true, sessionId: id };
    },
    // 「重开助理会话」（v3.1.1，助理页「会话工具：未接上」旁的按钮）：按原会话重新启动，重新挂上会话工具。
    'reopen-session': () => service.reopenSession(),
    // WeLink 待审发送卡（2026-12-22）：仅允许主窗口主页面操作，发送前由主进程复核账号、群风险勾选与文件 sha256。
    'welink-draft-send': request => service.welinkDrafts.sendDraft({
      draftId: String(request?.draftId || ''),
      text: request?.text,
      ackGroupRisk: request?.ackGroupRisk === true,
    }),
    'welink-draft-update-text': request => service.welinkDrafts.updateText(String(request?.draftId || ''), String(request?.text ?? '')),
    'welink-draft-pick-attachment': async request => {
      const draftId = String(request?.draftId || '');
      let paths = [];
      if (process.env.CLAUDE_HUB_E2E_FAKE_HOME === '1' && process.env.CLAUDE_HUB_E2E_PICK_FILES) {
        paths = String(process.env.CLAUDE_HUB_E2E_PICK_FILES).split('|').map(x => x.trim()).filter(Boolean);
      } else {
        const { dialog, BrowserWindow } = require('electron');
        const r = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || undefined, {
          title: '添加要发送的图片或文件（支持图片 jpg/png/gif/bmp 及 ≤200 MB 文件）',
          properties: ['openFile', 'multiSelections'],
        });
        if (r.canceled || !r.filePaths?.length) return { ok: true, canceled: true };
        paths = r.filePaths;
      }
      return service.welinkDrafts.addPickedAttachments(draftId, paths);
    },
    'welink-draft-remove-attachment': request => service.welinkDrafts.removeAttachment(String(request?.draftId || ''), String(request?.attachmentId || '')),
    'welink-draft-toggle-kind': request => service.welinkDrafts.toggleAttachmentKind(String(request?.draftId || ''), String(request?.attachmentId || ''), String(request?.kind || '')),
    'welink-draft-cancel': request => service.welinkDrafts.cancelDraft(String(request?.draftId || '')),
    'welink-draft-recall': request => service.welinkDrafts.recallDraft(String(request?.draftId || '')),
    'welink-draft-open-attachment': request => {
      const filePath = service.welinkDrafts.attachmentFilePath(String(request?.draftId || ''), String(request?.attachmentId || ''));
      if (process.env.CLAUDE_HUB_E2E_FAKE_HOME === '1') return { ok: true, revealed: true };
      require('electron').shell.showItemInFolder(filePath);
      return { ok: true, revealed: true };
    },
  };
  Object.assign(handlers, require('../../core/company-assistant/ppt-ipc').createPptHandlers(service));
  Object.assign(handlers, require('../../core/company-assistant/meeting-ipc').createMeetingHandlers(service));
  // 本机 Outlook 邮件（2026-12-10）：抽屉快搜、出处卡按钮、生成草稿。处理函数只在点击时加载检索服务。
  Object.assign(handlers, require('../../core/outlook-mail/ipc').createOutlookHandlers(service));
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle('company-assistant:' + name, async (event, request = {}) => {
      // 第二个参数是发起的页面（会议采集要记下是哪个页面在录，页面崩溃时把会议收成「已中断」）。
      if (MAIN_FRAME_ONLY.has(name) && fromMainWindowFrame && !fromMainWindowFrame(event)) return { ok: false, error: '只有主窗口能确认' };
      try { return await handler(request, event); } catch (error) { return { ok: false, error: error.message }; }
    });
  }
  return service;
}

module.exports = { registerCompanyAssistantIpc };
