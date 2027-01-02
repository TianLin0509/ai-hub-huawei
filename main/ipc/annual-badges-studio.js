'use strict';
// 「年度徽章」页签的 IPC。只认主窗口主页面；保存只写系统保存框里选中的 PNG。
const { BadgeStudio } = require('../../core/company-assistant/annual-badges-studio');
const PNG = 'data:image/png;base64,iVBORw0KGgo';
async function chooseImage(event, name) {
  const { app, dialog, BrowserWindow } = require('electron');
  return dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), { title: '保存分享图', defaultPath: require('node:path').join(app.getPath('pictures'), name), filters: [{ name: 'PNG 图片', extensions: ['png'] }] });
}
async function chooseMarkdown(event, name) {
  const { app, dialog, BrowserWindow } = require('electron');
  return dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), { title: '导出述职 Markdown', defaultPath: require('node:path').join(app.getPath('documents'), name), filters: [{ name: 'Markdown 文档', extensions: ['md'] }] });
}
const STALE = '登录账号或忽略名单变了，请重新生成。';
async function saveMarkdown(event, request, choose = chooseMarkdown, valid = () => true, stale = STALE) {
  const content = request?.markdown;
  if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) {
    return { ok: false, error: '述职文档内容为空或过大，无法导出。' };
  }
  if (!valid()) return { ok: false, error: stale };
  const name = String(request.name || '年度述职证据包').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').slice(0, 48) || '年度述职证据包';
  const pick = await choose(event, name + '.md');
  if (pick.canceled || !pick.filePath) return { ok: true, canceled: true };
  if (!valid()) return { ok: false, error: stale };
  const fs = require('node:fs'), target = /\.md$/i.test(pick.filePath) ? pick.filePath : pick.filePath + '.md';
  try {
    if (target === pick.filePath) require('../../core/atomic-write').writeFileAtomic(fs, target, content);
    else await fs.promises.writeFile(target, content, { encoding: 'utf8', flag: 'wx' });
    return { ok: true, file: target };
  } catch (e) {
    return { ok: false, error: e.code === 'EEXIST' ? '已有同名文件，请换个文件名。' : '导出失败，请换一个目录。' };
  }
}
async function savePng(event, request, choose = chooseImage, valid = () => true, stale = STALE) {
  const png = request?.png;
  if (typeof png !== 'string' || png.length > 12e6 || !png.startsWith(PNG)) return { ok: false, error: '图片没有生成好，请重试。' };
  if (!valid()) return { ok: false, error: stale };
  const name = String(request.name || '年度徽章').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').slice(0, 40) || '年度徽章';
  const pick = await choose(event, name + '.png');
  if (pick.canceled || !pick.filePath) return { ok: true, canceled: true };
  if (!valid()) return { ok: false, error: stale };
  const fs = require('node:fs'), target = /\.png$/i.test(pick.filePath) ? pick.filePath : pick.filePath + '.png';
  const bytes = Buffer.from(png.slice(22), 'base64');
  try {
    // 用户在系统框里确认过的路径可以覆盖；自动补了后缀的不覆盖别的文件。
    if (target === pick.filePath) require('../../core/atomic-write').writeFileAtomic(fs, target, bytes);
    else await fs.promises.writeFile(target, bytes, { flag: 'wx' });
    return { ok: true, file: target };
  } catch (e) { return { ok: false, error: e.code === 'EEXIST' ? '已有同名图片，请换个文件名。' : '保存失败，请换一个目录。' }; }
}
function registerBadgeStudioIpc(ipcMain, service, { fromMainWindowFrame, sendToRenderer, studio, letter } = {}) {
  // 年度来信不依赖 WeLink：没登录也能写
  // 导出时的右下角小条：第一次点开始才建；隔离测试里照常渲染，不在桌面上露出来
  let strip = null;
  const stripFor = event => {
    if (!event?.sender) return;
    const { BrowserWindow, screen } = require('electron');
    strip ||= require('../annual-export-strip').createExportStrip({ BrowserWindow, screen, ipcMain, keepHidden: process.env.CLAUDE_HUB_E2E === '1' && process.env.CLAUDE_HUB_E2E_WINDOW_MODE === 'hidden',
      act: (name, main, meta) => {
        if (name === 'pause') return s.exportPause(); if (name === 'resume') return s.exportResume(); if (name === 'stop') return s.exportStop(meta?.all ? 'all' : 'shown');
        if (main && !main.isDestroyed()) { if (main.isMinimized()) main.restore(); main.show(); main.focus(); }
        sendToRenderer('annual-badges:changed', { show: name === 'report' ? 'report' : 'import' });
      } });
    strip.attach(BrowserWindow.fromWebContents(event.sender));
  };
  const s = studio || new BadgeStudio({ service, deskAccount: () => { const c = service.welinkAccounts?.()?.client; return c?.via === 'logininfo' ? c.account : ''; /* 只认此刻登着的；桌面端退出后留下的旧目录不算 */ }, dataDir: service.deps.dataDir, emit: info => { strip?.update(s.exportShown?.() ?? null); sendToRenderer('annual-badges:changed', info || {}); }, documents: () => process.env.CLAUDE_HUB_DOCUMENTS_DIR || require('electron').app.getPath('documents'),
    idle: () => { const { powerMonitor } = require('electron'); let seconds = 0, locked = false; try { seconds = powerMonitor.getSystemIdleTime(); locked = powerMonitor.getSystemIdleState(1) === 'locked'; } catch { seconds = 0; locked = null; /* 拿不到就当用户在用、不动 */ } return { seconds, locked }; } });
  const voice = service.deps && !letter ? require('../../core/company-assistant/annual-letter-welink').source(s) : null;
  const mail = letter || service.deps && new (require('../../core/company-assistant/annual-letter').AnnualLetter)({ dir: service.dir, dataDir: service.deps.dataDir, welink: voice, notes: service.deps.yearNotes || null, hide: () => { const c = service.settings?.() || {}; return [...(c.ignoreKeywords || []), ...(c.ignoreConversations || []).map(x => x?.name)].filter(Boolean); }, emit: info => sendToRenderer('annual-badges:changed', info) });
  s.letter = mail; // 随页签一起关：退出 Hub 时停下正在写的信
  async function pickFiles(r, parent) {
    // 打开选择框前记下是谁在选：选的过程中换了号，选完不往新账号里写
    const expect = s.importNeed(r.who).owner;
    const { dialog, app } = require('electron'), path = require('node:path');
    const pick = await dialog.showOpenDialog(parent, { title: '选择 WeLink 导出的聊天记录', defaultPath: path.join(process.env.CLAUDE_HUB_DOCUMENTS_DIR || app.getPath('documents'), 'HistoryRecord'), filters: [{ name: '聊天记录 TXT', extensions: ['txt'] }], properties: ['openFile', 'multiSelections'] });
    if (pick.canceled || !pick.filePaths?.length) return { ok: true, canceled: true };
    const fsx = require('node:fs');
    const files = pick.filePaths.slice(0, 500).map(p => {
      const file = { path: p, name: path.basename(p), category: require('../../core/company-assistant/welink-history').category(p) };
      try { const st = fsx.statSync(p); return { ...file, size: st.size, mtimeMs: st.mtimeMs }; }
      catch { return file; } // 文件暂时占用也交给读取端退避重试
    });
    // 一次最多 500 份，超出的单独说明
    const out = await s.importFiles(files, { expect });
    return { ...out, left: pick.filePaths.length - files.length };
  }
  const actions = {
    'history-folder': async (r, event) => {
      s.importNeed(r.who);
      const { dialog, BrowserWindow, app } = require('electron');
      const docs = process.env.CLAUDE_HUB_DOCUMENTS_DIR || app.getPath('documents');
      const root = require('node:path').join(docs, 'HistoryRecord');
      const pick = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
        title: '选择 WeLink 导出的 HistoryRecord 文件夹', properties: ['openDirectory'],
        defaultPath: require('node:fs').existsSync(root) ? root : docs,
      });
      if (pick.canceled || !pick.filePaths?.length) return { ok: true, canceled: true };
      return s.importFolder(r.who, pick.filePaths[0]);
    },
    'history-list': r => s.browseHistory(r.who, r.groupsOnly === true),
    'history-export': r => s.importFolder(r.who, '', true),
    'history-stop': r => { s.stopHistory(r.who); return { ok: true }; },
    'history-open': r => ({ ok: true, job: s.start({ kind: 'person', account: String(r.account || ''), name: String(r.name || ''), group: r.group === true, who: r.who, localOnly: true }) }),
    state: () => {
      const view = s.state(), info = mail?.state() || null;
      if (info && voice && view.ready && (view.imports?.rows || view.cover?.privates)) {
        const link = voice.current();
        if (link && link.who === view.who) {
          info.welink = link.token;
          view.mbti = require('../../core/company-assistant/annual-badges-mbti').view(s, link);
        }
      }
      return { ...view, letter: info };
    },
    'mbti-start': r => require('../../core/company-assistant/annual-badges-mbti').analyze(s, r),
    'mbti-remove': r => require('../../core/company-assistant/annual-badges-mbti').remove(s, r),
    'letter-outline': r => require('../../core/company-assistant/annual-letter-welink').outline(s, r.who, r.forMbti === true),
    'letter-valid': r => mail?.valid(r.at) ? { ok:true } : { ok:false, error: STALE },
    'model-choices': async () => ({ ok: true, ...await require('../../core/company-assistant/annual-badges-agent').loadModelChoices(s.dataDir) }),
    'letter-start': r => {
      if (r.choice === undefined) s.agent = null; // 老入口核对的是助理此刻的选择
      const include = r.welink ? { who: r.who, token: r.welink } : null;
      return { ok: true, letter: mail.start(String(r.agent || ''), r.choice, r.at, include) };
    },
    'letter-cancel': () => { mail.cancel(); return { ok: true }; },
    'letter-remove': r => { mail.remove(r.at); return { ok: true }; },
    'letter-save': (r, event) => savePng(event, { png: r.png, name: r.name }, undefined, () => mail.valid(r.at), '这封信已经换了一封，请重新存图'),
    'story-outline': r => require('../../core/company-assistant/annual-badges-reading').outline(s, r.who, String(r.account || '')),
    'story-start': r => ({ ok: true, job: s.startStory(r) }),
    'story-remove': r => { s.removeStory(r); return { ok: true }; },
    'greetings-start': r => ({ ok: true, job: s.startGreetings(r) }),
    'greetings-remove': r => { s.removeGreetings(r); return { ok: true }; },
    'merits-groups': r => s.meritGroups(r.who),
    'merits-start': r => ({ ok: true, job: s.startMerits(r) }),
    'merits-remove': r => { s.removeMerits(r); return { ok: true }; },
    'merits-export-md': (r, event) => saveMarkdown(event, r, undefined, () => s.valid(String(r.id || ''), r.at)),
    'merits-regen-item': r => ({ ok: true, job: s.regenerateMeritItem(r) }),
    'qa-preview': r => s.previewQa(r),
    'qa-ask': r => ({ ok: true, job: s.startQa(r) }),
    'qa-remove': r => { s.removeQa(r); return { ok: true }; },
    'context-around': r => s.contextAround(r),
    'edit-item': r => s.editItem(r),
    'regenerate-card': r => ({ ok: true, job: s.regenerateTopCard(r) }),
    'cache-stats': r => s.cacheStats(r.who),
    'cache-clean': r => s.cleanImportCache(r.who),
    'dismiss-recovery': r => s.dismissRecovery(r.who),
    start: (r, event) => r.kind === 'story' ? { ok: true, job: s.startStory(r) } : (r.kind === 'person' && r.full === true && r.choice?.mode !== 'local' && stripFor(event), { ok: true, job: s.start({ kind: ['person', 'merits', 'qa'].includes(r.kind) ? r.kind : 'top', account: String(r.account || ''), name: String(r.name || ''), group: r.group === true, model: r.model !== false, choice: r.choice, showDept: r.showDept !== false, full: r.full === true, resume: r.resume === true, aiGroup: r.aiGroup === true, who: r.who }) }),
    'refresh-report': r => ({ ok: true, job: s.refreshReport({ showDept: r.showDept !== false }) }),
    cancel: r => { s.cancel(String(r.id || '')); return { ok: true }; },
    remove: r => { s.remove(String(r.id || ''), String(r.who || '')); return { ok: true }; },
    search: r => s.search(String(r.text || ''), r.who),
    opened: () => ({ ok: true, started: s.opened() }),
    backfill: r => ({ ok: true, waiting: s.backfill(r?.who) }),
    // 客户端导出补档：允许 / 收回自动认领、手动选文件、回到窗口时认领新导出、撤销全部导入。
    'import-allow': r => { s.importAllow(r.on !== false, r.who); return { ok: true }; },
    'import-undo': r => { s.importUndo(r.who); return { ok: true }; },
    scan: () => ({ ok: true, started: s.scanExports() }),
    'export-start': (r, event) => (stripFor(event), { ok: true, auto: s.exportStart(r.who, { visible: true, byList: r.byList === true, force: r.force === true, limit: Math.max(-1, Math.min(5000, Number(r.limit) || 0)), only: Array.isArray(r.only) ? r.only.slice(0, 1000).map(String) : null, skip: (Array.isArray(r.skip) ? r.skip : []).slice(0, 200).map(String), pass: (Array.isArray(r.pass) ? r.pass : []).slice(0, 1000).map(String), add: (Array.isArray(r.add) ? r.add : []).slice(0, 200).map(a => ({ account: String(a?.account || '').slice(0, 40), name: String(a?.name || '').slice(0, 40) })) }) }),
    'export-stop': () => { s.exportStop('batch'); return { ok: true }; },
    'export-pause': () => { s.exportPause(); return { ok: true }; },
    'export-resume': (r, event) => { stripFor(event); s.exportResume(); return { ok: true }; },
    'import-pick': (r, event) => pickFiles(r, require('electron').BrowserWindow.fromWebContents(event.sender)),
    // 复制前核对用；保存在写盘前后各核对一次。
    check: r => (s.valid(String(r.id || ''), r.at) ? { ok: true } : { ok: false, error: STALE }),
    save: (r, event) => savePng(event, r, undefined, () => s.valid(String(r.id || ''), r.at)),
  };
  ipcMain.handle('annual-badges', async (event, request = {}) => {
    if (!fromMainWindowFrame?.(event)) return { ok: false, error: '请在主窗口打开年度徽章。' };
    const run = Object.hasOwn(actions, request.action) ? actions[request.action] : null;
    if (!run) return { ok: false, error: '不认识的操作' };
    try { return await run(request, event); }
    catch (e) {
      if (['mbti-start', 'mbti-remove', 'merits-start', 'merits-remove', 'merits-groups', 'merits-regen-item', 'qa-ask', 'qa-preview', 'qa-remove', 'context-around', 'edit-item', 'regenerate-card', 'cache-stats', 'cache-clean'].includes(request.action))
        return { ok: false, error: e.user ? e.message : '没有成功，请稍后重试。' };
      if (!e.user) console.warn('[annual-badges]', e.message);
      return { ok: false, error: e.user || /请|档案/.test(e.message) ? e.message : '没有成功，请稍后重试。' };
    }
  });
  return s;
}
module.exports = { registerBadgeStudioIpc, savePng, saveMarkdown };
