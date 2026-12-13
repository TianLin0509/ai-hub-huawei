'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { downloadWithFallback } = require('../../core/app-update/downloader');
const { t } = require('../../core/i18n');

async function prepareStickers(request, {
  root, cache, pictures, openFolder, download = downloadWithFallback,
  signal, progress = () => {}
}) {
  const ids = request?.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 1000 || ids.some(x => typeof x !== 'string' || !/^\d{2}-\d{2}$/.test(x))) {
    return { ok: false, count: 0, error: '请先选中要带到 WeLink 的表情。' };
  }
  const keys = [...new Set(ids)];
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'catalog.json'), 'utf8'));
  const { version, packs } = JSON.parse(await fs.readFile(path.join(root, 'packs.json'), 'utf8'));
  const byId = new Map(manifest.map(x => [x.id, x]));
  if (keys.some(key => !byId.has(key))) return {ok: false, count: 0, error: '图库刚刚更新，请重新选图。'};
  const groups = new Map();
  for (const id of keys) {
    const pack = id.substring(0,2);
    if (!groups.has(pack)) groups.set(pack, []);
    groups.get(pack).push(byId.get(id));
  }
  // Every pack is an uncompressed ZIP. Only read the selected PNG ranges in our
  // bundled index, after the unified downloader has verified size and SHA-256.
  const files = [];
  let index = 0;
  const stop = () => ({ok:false, count:0, cancelled:true, error:'已取消，选中的表情还在。'});
  for (const [pack, items] of groups) {
    if (signal?.aborted) return stop();
    const expect = packs[pack];
    const packVersion = expect.version || version;
    const dest = path.join(cache, expect.file);
    const group = { index: ++index, groups: groups.size, pack: items[0].pack, total: expect.bytes };
    progress(group);
    let result;
    try {
      result = await download({
        sources: [], version:packVersion, openx: { release: 'welink-stickers-' + packVersion },
        expect, dest, signal, fetchImpl: (...args) => require('electron').net.fetch(...args),
        onProgress: ({received,total,etaSec}) => progress({...group,received,total,etaSec})
      });
    } catch (err) {
      if (signal?.aborted) return stop();
      if (['ENOSPC','EPERM','EACCES'].includes(err.code)) return {ok:false,count:0,error:'无法写入本机缓存，请检查可用空间和目录权限后重试。'};
      return {ok:false,count:0,error:'内源下载中断，请检查公司网络后重试。'};
    }
    if (signal?.aborted || result?.cancelled) return stop();
    if (!result?.ok) {
      const why = result?.attempts?.at(-1)?.reason || '请检查公司网络后重试。';
      return {ok:false,count:0,error:t('{0} 下载失败。{1}', items[0].pack, why)};
    }
    files.push({dest,items});
  }
  if (signal?.aborted) return stop();
  progress({saving:true});
  // Finish all downloads before creating the user-visible folder, so a cancelled
  // download or failed network request does not leave a partial selection.
  const parent = path.join(pictures, 'AI HUB-H');
  let dir, count = 0;
  try {
    await fs.mkdir(parent, { recursive: true });
    dir = await fs.mkdtemp(path.join(parent, 'WeLink-'));
    for (const {dest,items} of files) {
      const archive = await fs.readFile(dest);
      for (const {id,text,offset,bytes} of items) {
        const png = archive.subarray(offset,offset+bytes);
        if (png.length !== bytes || png.readUInt32BE(0) !== 0x89504e47) {
          return {ok:false,count,dir,error:'图包和目录不匹配，请检查更新后重试。'};
        }
        const caption = text.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').slice(0, 40);
        await fs.writeFile(path.join(dir,id+'-'+caption+'.png'),png,{flag:'wx'});
        count++;
      }
    }
  } catch {
    return {ok:false,count,dir,error:'已保存 '+count+' 张。请检查图片目录权限和可用空间，再点重试。'};
  }
  let opened = false;
  try { opened = (await openFolder(dir)) === ''; }
  catch { return { ok: true, count, dir, opened: false }; }
  return {ok:true,count,dir,opened};
}

function registerStickers(ipcMain) {
  const jobs = new Map();
  ipcMain.handle('welink-blackboard:cancel-stickers', event => {
    const job = jobs.get(event.sender);
    if (!job || job.saving) return false;
    job.controller.abort();
    return true;
  });
  ipcMain.handle('welink-blackboard:open-sticker-client', async () => {
    const { app, shell } = require('electron');
    if (!app.isPackaged && process.env.WELINK_BLACKBOARD_STUB_FILE) {
      return { ok:false, error:'当前处于离线预览，可在 WeLink 中手动选择图片。' };
    }
    try {
      const hit = await require('../../core/hub-feedback-welink').findWelinkDesktop();
      if (!hit.path || await shell.openPath(hit.path)) return { ok:false, error:'未找到可启动的 WeLink，请从开始菜单打开。' };
      return { ok:true };
    } catch {
      return { ok:false, error:'暂时无法打开 WeLink，请从开始菜单打开。' };
    }
  });
  ipcMain.handle('welink-blackboard:prepare-stickers', async (event, request) => {
    const {app, shell} = require('electron');
    const sender = event.sender;
    if (jobs.has(sender)) return {ok:false,error:'上次操作还在进行，请稍后重试。'};
    const job = {controller:new AbortController(),saving:false};
    jobs.set(sender,job);
    const cancel = () => job.controller.abort();
    sender.once('destroyed',cancel);
    let expired = false;
    const timer = setTimeout(()=>{expired=true;cancel()}, 300000);
    try {
      const sandbox = process.env.HUBH_STICKER_E2E_DIR;
      const isolated = !app.isPackaged && sandbox && process.env.HUB_E2E_ROOT &&
        path.dirname(path.resolve(sandbox)) === path.resolve(process.env.HUB_E2E_ROOT) &&
        process.env.WELINK_BLACKBOARD_STUB_FILE === path.join(sandbox, 'stub.json');
      const result = await prepareStickers(request, {
        root: path.join(__dirname, '..', '..', 'renderer', 'assets', 'welink-stickers'),
        cache:path.join(isolated ? sandbox : app.getPath('userData'),'welink-stickers'),
        pictures: isolated ? sandbox : app.getPath('pictures'),
        openFolder: isolated ? async () => 'test' : folder => shell.openPath(folder),
        signal:job.controller.signal,
        progress:value=>{
          job.saving=!!value.saving;
          if (!sender.isDestroyed()) sender.send('welink-blackboard:sticker-progress',value);
        }
      });
      if (expired && result.cancelled) return {ok:false,error:'内源下载超时，请检查公司网络后重试。'};
      return result;
    } catch {
      return {ok:false,count:0,error:'暂时读不到本机表情包，请检查安装目录后重试。'};
    } finally {
      clearTimeout(timer);
      sender.removeListener('destroyed',cancel);
      jobs.delete(sender);
    }
  });
}
module.exports={ prepareStickers, registerStickers };
