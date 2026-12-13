'use strict';
// 工具循环（接口 + 工具）这一问没有 CodeAgent 会话：内部调用方编号不给页面，免得出现打不开的「查看会话」。
const visibleChat = c => (c && String(c.sessionId || '').startsWith('toolloop-') ? { ...c, sessionId: '' } : c);
const path = require('node:path');

function createPptHandlers(service) {
  return {
    'ppt-set-work-dir': request => {
      service.setSettings({ ppt: { workDir: request?.path } });
      return { ok: true, ppt: service.ppt.status() };
    },
    'ppt-pick-work-dir': async () => {
      const { dialog } = require('electron');
      const r = await dialog.showOpenDialog({ title: '选择 PPT 工作目录', properties: ['openDirectory', 'createDirectory'] });
      if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
      service.setSettings({ ppt: { workDir: r.filePaths[0] } });
      return { ok: true, ppt: service.ppt.status() };
    },
    'ppt-reset-work-dir': () => {
      // 跟随目录同样先验可写，不把错误推迟到做页时。
      const settings = service.settings();
      const a = { dir: service.dir, settings: () => ({ ...settings, ppt: { ...settings.ppt, workDir: '' } }) };
      require('./ppt-work-dir').ensureWritable(require('./ppt-work-dir').workDir(a));
      service.setSettings({ ppt: { workDir: '' } });
      return { ok: true, ppt: service.ppt.status() };
    },
    'ppt-status': async () => ({ ok: true, ppt: await service.ppt.refresh({ force: true }) }),
    'ppt-search': request => {
      const folder = String(request?.folder || '');
      if (folder && !path.isAbsolute(folder)) throw new Error('请选择有效的素材文件夹');
      return service.ppt.execute('search', { query: String(request?.query || ''), ...(folder ? { roots: [folder] } : {}), limit: 30 });
    },
    'ppt-ask': request => ({ ok: true, item: service.ask(String(request?.question || ''), { entry: 'ppt' }) }),
    'ppt-page-state': request => ({ ok: true, ppt: service.ppt.status(), chat: request?.chatId ? visibleChat(service.chat().find(c => c.id === request.chatId)) : null,
      trace: request?.chatId ? service.ppt.trace?.(request.chatId) || null : null }),
    'ppt-preview': async request => {
      try { return await service.ppt.preview(request?.id); }
      catch (error) { return { ok: false, code: error.code || 'PPT_PREVIEW_FAILED', error: error.message }; }
    },
    'ppt-page-detail': async request => ({ ok: true, page: await service.ppt.resolvePage(request?.id) }),
    'ppt-show-folder': request => service.ppt.showFolder(request?.id),
    'ppt-copy': request => service.ppt.copy(request?.id),
    'ppt-convert-page': request => service.ppt.convertPage(request?.id),
    'ppt-lookup-frame': async request => {
      try { return await service.ppt.lookupFrame(request); }
      catch (error) { return { ok: false, code: error.code || 'PPT_LOOKUP_FAILED', error: error.message }; }
    },
    'ppt-imgtext-start': request => service.ppt.imgtext.start(request?.imagePath),
    'ppt-imgtext-status': request => ({ ok: true, job: service.ppt.imgtext.snapshot(request?.jobId) }),
    'ppt-imgtext-retry': request => service.ppt.imgtext.retry(request?.jobId),
    'ppt-imgtext-fallback': request => service.ppt.imgtext.retry(request?.jobId, true),
    'ppt-imgtext-stop': request => service.ppt.imgtext.stopAgent(request?.jobId),
    // 识别组件过旧时的【一键更新】（r54）：立即返回，下载进度与续跑都写进任务状态，由页面轮询。
    'ppt-imgtext-update-component': request => service.ppt.imgtext.updateComponent(request?.jobId),
    'ppt-imgtext-workdir': request => service.ppt.imgtext.openWorkdir(request?.jobId),
    'ppt-imgtext-open': request => service.ppt.imgtext.open(request?.jobId),
    'ppt-imgtext-show-file': request => service.ppt.imgtext.showFile(request?.jobId),
    'ppt-stop-blocking-task': async request => {
      const targetId = String(request?.chatId || '').trim();
      if (!targetId) throw new Error('请指定要停止的前序任务');
      const item = service.chat().find(c => c.id === targetId && c.entry === 'ppt');
      if (!item) throw new Error('找不到该 PPT 队列任务');
      await service.stopChat(targetId);
      return { ok: true };
    },
    'ppt-pick-doctor': async () => {
      const { dialog } = require('electron');
      const r = await dialog.showOpenDialog({ title: '选择 PPT Doctor 程序', properties: ['openFile'], filters: [{ name: 'PPT Doctor', extensions: ['exe'] }] });
      if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
      service.setSettings({ ppt: { doctorExe: r.filePaths[0] } });
      return { ok: true, ppt: await service.ppt.refresh({ force: true }) };
    },
    'ppt-pick-image': async () => {
      const { dialog } = require('electron');
      const r = await dialog.showOpenDialog({ title: '选择要转为可编辑PPT的图片', properties: ['openFile'], filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }] });
      return r.canceled ? { ok: true, canceled: true } : { ok: true, imagePath: r.filePaths[0] };
    },
    'ppt-index': () => ({ ok: true, ppt: service.ppt.startIndex() }),
    // 素材 Tab（2026-11-10）：只读 PPT Doctor 素材库 + 用户打开的素材包；插入 / 复制只在用户点击时执行。
    'ppt-materials': request => service.ppt.materials.list({ query: String(request?.query || ''), category: String(request?.category || ''), offset: request?.offset, limit: request?.limit, force: request?.force === true }),
    'ppt-material-preview': async request => {
      try { return await service.ppt.materials.preview(request?.id); }
      catch (error) { return { ok: false, code: error.code || 'MATERIAL_PREVIEW_FAILED', error: error.message }; }
    },
    'ppt-material-insert': request => service.ppt.materials.transfer(request?.id, 'insert'),
    'ppt-material-copy': request => service.ppt.materials.transfer(request?.id, 'copy'),
    'ppt-material-pick-pack': async request => {
      // 拖进素材 Tab 的文件直接给路径；点按钮时弹选择框。保留 error.code 与 filePath，方便普通 .pptx 自动转入智能拆图扫描。
      let target = request?.file ? String(request.file) : '';
      if (!target) {
        const { dialog } = require('electron');
        const r = await dialog.showOpenDialog({ title: '选择团队素材包（.pptx）', properties: ['openFile'], filters: [{ name: '团队素材包', extensions: ['pptx'] }] });
        if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
        target = r.filePaths[0];
      }
      try { return service.ppt.materials.addPack(target); }
      catch (error) {
        return {
          ok: false,
          code: error.code || 'MATERIAL_PACK_FAILED',
          ...(error.filePath ? { filePath: error.filePath } : {}),
          error: error.message,
        };
      }
    },
    'ppt-material-packs': () => service.ppt.materials.packsInfo(),
    'ppt-material-remove-pack': request => service.ppt.materials.removePack(request?.files || request?.file),
    'ppt-material-favorite': request => service.ppt.materials.toggleFavorite(request?.id),
    'ppt-material-delete': request => service.ppt.materials.deleteItem(request?.id),
    'ppt-material-rename': request => service.ppt.materials.renameItem(request?.id, request?.name),
    'ppt-material-category-order': request => service.ppt.materials.setCategoryOrder(request?.order),
    'ppt-material-scan-pptx': async request => {
      let filePath = String(request?.filePath || '');
      if (!filePath) {
        const { dialog } = require('electron');
        const r = await dialog.showOpenDialog({ title: '选择任意 PPT 智能识别拆素材（.pptx）', properties: ['openFile'], filters: [{ name: 'PowerPoint 演示文稿', extensions: ['pptx'] }] });
        if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
        filePath = r.filePaths[0];
      }
      return service.ppt.materials.scanFromPptx(filePath);
    },
    'ppt-material-import-extracted': request => service.ppt.materials.importFromPptx({
      filePath: request?.filePath,
      selections: request?.selections,
      packName: request?.packName,
    }),
    'ppt-material-import-images': async request => {
      let files = Array.isArray(request?.files) ? request.files.filter(Boolean) : [];
      if (!files.length) {
        const { dialog } = require('electron');
        const r = await dialog.showOpenDialog({
          title: '选择本机图片加入素材库（可多选）',
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: '图片素材', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp'] }],
        });
        if (r.canceled || !r.filePaths.length) return { ok: true, canceled: true };
        files = r.filePaths;
      }
      return service.ppt.materials.importImages({ files, packName: request?.packName, category: request?.category });
    },
    'ppt-material-scan-folder': async request => {
      let dirPath = String(request?.dirPath || '');
      if (!dirPath) {
        const { dialog } = require('electron');
        const r = await dialog.showOpenDialog({ title: '选择包含图片或 PPT 的文件夹批量扫描素材', properties: ['openDirectory'] });
        if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
        dirPath = r.filePaths[0];
      }
      return service.ppt.materials.scanFromFolder(dirPath);
    },
    'ppt-material-import-folder': request => service.ppt.materials.importFromFolder({
      dirPath: request?.dirPath,
      selections: request?.selections,
      packName: request?.packName,
    }),
    'ppt-team-pack-install': () => service.ppt.materials.installTeamPack(),
    'ppt-team-pack-check': () => service.ppt.materials.checkTeamPack(),
    // 做页 Tab（2026-11-11）：选骨架 → 助理写页面说明 → 引擎生成；样例不经模型。打开、插入只在用户点击时执行。
    'ppt-make-skeletons': () => ({ ok: true, skeletons: service.ppt.make.listSkeletons() }),
    // 模板库（12-12）：状态 / 一键下载 / 取消 / 帮我挑模板（只发精简目录给公司模型）。
    'ppt-materials2-status': () => service.ppt.materials2.status(),
    'ppt-materials2-install': () => service.ppt.materials2.install(),
    'ppt-materials2-cancel': () => service.ppt.materials2.cancel(),
    'ppt-templates-status': () => service.ppt.templates.status(),
    'ppt-templates-install': () => service.ppt.templates.install(),
    'ppt-templates-cancel': () => service.ppt.templates.cancel(),
    'ppt-templates-pick': request => service.ppt.templates.pick({ brief: request?.brief, list: service.ppt.make.listSkeletons(), runtime: service.featureRuntime?.() }),
    'ppt-make-pick-pptx-pages': async request => {
      let filePath = String(request?.filePath || '');
      if (!filePath) {
        const { dialog } = require('electron');
        const r = await dialog.showOpenDialog({ title: '选择参考 PPT 提取框架（.pptx）', properties: ['openFile'], filters: [{ name: 'PowerPoint 演示文稿', extensions: ['pptx'] }] });
        if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
        filePath = r.filePaths[0];
      }
      return service.ppt.make.inspectPptxPages(filePath);
    },
    'ppt-make-fill-pick': async request => {
      let filePath = String(request?.filePath || '');
      if (!filePath) {
        const { dialog } = require('electron');
        const r = await dialog.showOpenDialog({ title: '选择要按模板填的 PPT（.pptx）', properties: ['openFile'], filters: [{ name: 'PowerPoint 演示文稿', extensions: ['pptx'] }] });
        if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
        filePath = r.filePaths[0];
      }
      return service.ppt.make.inspectFillTemplate(filePath);
    },
    'ppt-make-fill-page': request => service.ppt.make.fillPagePreview(request?.filePath, request?.page),
    'ppt-make-fill-start': request => service.ppt.make.startFill(request),
    'ppt-make-extract-skeleton': request => service.ppt.make.startExtractSkeleton({
      filePath: request?.filePath,
      page: request?.page,
      name: request?.name,
      category: request?.category,
    }),
    'ppt-make-delete-skeleton': request => service.ppt.make.deleteCustomSkeleton(request?.id),
    'ppt-make-pack': () => service.ppt.make.templatePack(),
    'ppt-make-example': request => service.ppt.make.example(request?.skeletonId),
    'ppt-make-render': request => service.ppt.make.renderSpec(request),
    'ppt-make-guide': request => ({ ok: true, text: service.ppt.make.guideText(request?.skeletonId) }),
    'ppt-make-start': request => service.ppt.make.start(request),
    'ppt-make-auto': request => service.ppt.make.startAuto(request),
    'ppt-make-status': request => ({ ok: true, job: service.ppt.make.status(request?.jobId) }),
    'ppt-make-stop': request => service.ppt.make.stop(request?.jobId),
    'ppt-make-rerender': request => service.ppt.make.rerender(request?.jobId, request?.spec, { keepExample: request?.keepExample === true }),
    'ppt-make-preview': request => service.ppt.make.preview(request?.jobId, request?.page),
    'ppt-make-open': request => service.ppt.make.open(request?.jobId),
    'ppt-make-insert': request => service.ppt.make.insert(request?.jobId, request?.page),
    'ppt-make-folder': request => service.ppt.make.showFolder(request?.jobId),
    'ppt-make-history': () => service.ppt.make.history(),
    'ppt-make-load': request => service.ppt.make.loadHistory(request?.jobId),
    'ppt-make-revise': request => service.ppt.make.revise(request),
    'ppt-make-dismiss-error': request => service.ppt.make.dismissFailure(request?.jobId),
    'ppt-make-cancel': request => service.ppt.make.stop(request?.jobId),
    'ppt-make-skills': () => service.ppt.make.listSkills(),
    'ppt-make-skills-list': () => service.ppt.make.listSkills(),
    'ppt-make-skills-save': request => service.ppt.make.saveSkill(request),
    'ppt-make-skills-activate': request => service.ppt.make.activateSkill(request?.id),
    'ppt-make-skills-pin': request => service.ppt.make.togglePinSkill(request?.id, request?.pinned !== false),
    'ppt-make-skills-delete': request => service.ppt.make.deleteSkill(request?.id),
    'ppt-make-skills-import': async request => {
      let sourcePath = String(request?.sourcePath || request?.filePath || '').trim();
      if (!sourcePath) {
        const { dialog } = require('electron');
        const r = await dialog.showOpenDialog({
          title: '选择要导入的 SKILL.md 文件',
          properties: ['openFile'],
          filters: [{ name: 'SKILL.md', extensions: ['md'] }],
        });
        if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
        sourcePath = r.filePaths[0];
      }
      return service.ppt.make.importSkill({ sourcePath, name: request?.name, activate: request?.activate !== false });
    },
    'ppt-make-attach-image': async request => {
      if (request?.dataUrl || request?.base64 || request?.filePath) return service.ppt.make.attachImage(request);
      const { dialog } = require('electron');
      const r = await dialog.showOpenDialog({ title: '选择要嵌入 PPT 的本机图片', properties: ['openFile'], filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }] });
      if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
      return service.ppt.make.attachImage({ filePath: r.filePaths[0] });
    },
    // 库地图 Tab（r28g，2026-11-17；v3.1 新增 mode='deck' 极速文稿级整理）：全部只读索引，结果只存本机。
    'ppt-map-state': () => service.ppt.map.state(),
    'ppt-map-start': request => service.ppt.map.start({ force: request?.force === true, mode: request?.mode === 'deck' ? 'deck' : 'page', restart: request?.restart === true, aiAll: request?.aiAll === true }),
    'ppt-map-cancel': () => service.ppt.map.cancel(),
    'ppt-map-tree': request => service.ppt.map.tree({ group: request?.group === 'pageType' ? 'pageType' : 'topic' }),
    'ppt-map-pages': request => service.ppt.map.pages({ node: String(request?.node || ''), offset: request?.offset, limit: request?.limit, deckType: String(request?.deckType || '') }),
    'ppt-map-preview': async request => {
      try { return await service.ppt.map.preview(request?.id); }
      catch (error) { return { ok: false, code: error.code || 'PPT_PREVIEW_FAILED', error: error.message }; }
    },
    'ppt-map-rename': request => service.ppt.map.rename({ dim: String(request?.dim || ''), key: String(request?.key ?? ''), to: request?.to }),
    'ppt-map-move': request => service.ppt.map.move({ path: String(request?.path || ''), ...(request?.topic !== undefined ? { topic: String(request.topic) } : {}), ...(request?.deckType !== undefined ? { deckType: String(request.deckType) } : {}) }),
    'ppt-map-review-start': request => service.ppt.map.startReview({ n: request?.n }),
    'ppt-map-review': () => service.ppt.map.reviewState(),
    'ppt-map-verdict': request => service.ppt.map.verdict({ id: String(request?.id || ''), pageType: request?.pageType, topics: request?.topics }),
    'ppt-map-taxonomy-get': () => service.ppt.map.taxonomyGet(),
    'ppt-map-taxonomy-save': request => service.ppt.map.taxonomySave(request),
    'ppt-open-doctor': async () => {
      const exe = await service.ppt.doctor.discover();
      require('node:child_process').spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
      return { ok: true };
    },
    'ppt-pick-folders': async () => {
      const { dialog } = require('electron');
      const selected = await dialog.showOpenDialog({ title: '选择 1–3 个 PPT 素材文件夹', properties: ['openDirectory', 'multiSelections'] });
      if (selected.canceled || !selected.filePaths.length) return { ok: true, canceled: true };
      const roots = [...new Set(selected.filePaths.map(p => path.resolve(p)))];
      if (roots.length > 3) throw new Error('最多选择 3 个素材文件夹，本次没有改动索引设置');
      service.setSettings({ ppt: { roots } });
      return { ok: true, ppt: service.ppt.startIndex() };
    },
  };
}

module.exports = { createPptHandlers };
