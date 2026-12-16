'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { downloadWithFallback } = require('../../core/app-update/downloader');
const { t } = require('../../core/i18n');
const { writeScript, runFill } = require('./welink-sticker-fill');
const FILL_WAIT_SEC = 60;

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
  const lastDir = new WeakMap();
  ipcMain.handle('welink-blackboard:open-sticker-folder', async event => {
    const dir = lastDir.get(event.sender);
    if (!dir) return { ok:false };
    try { return { ok: (await require('electron').shell.openPath(dir)) === '' }; } catch { return { ok:false }; }
  });
  ipcMain.handle('welink-blackboard:cancel-stickers', event => {
    const job = jobs.get(event.sender);
    if (!job || job.saving) return false;
    job.controller.abort();
    return true;
  });
  async function openWelink() {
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
  }
  ipcMain.handle('welink-blackboard:open-sticker-client', () => openWelink());
  // Shared by "save to folder" and "add to WeLink": one job per window, cancellable,
  // with an overall deadline so the renderer always reaches a final state.
  async function runJob(event, deadlineMs, work) {
    const {app} = require('electron');
    const sender = event.sender;
    if (jobs.has(sender)) return {ok:false,error:'上次操作还在进行，请稍后重试。'};
    const job = {controller:new AbortController(),saving:false};
    jobs.set(sender,job);
    const cancel = () => job.controller.abort();
    sender.once('destroyed',cancel);
    let expired = false;
    const timer = setTimeout(()=>{expired=true;cancel()}, deadlineMs);
    const send = value => { if (!sender.isDestroyed()) sender.send('welink-blackboard:sticker-progress',value); };
    try {
      const sandbox = process.env.HUBH_STICKER_E2E_DIR;
      const isolated = !app.isPackaged && sandbox && process.env.HUB_E2E_ROOT &&
        path.dirname(path.resolve(sandbox)) === path.resolve(process.env.HUB_E2E_ROOT) &&
        process.env.WELINK_BLACKBOARD_STUB_FILE === path.join(sandbox, 'stub.json');
      const base = isolated ? sandbox : app.getPath('userData');
      const result = await work({job, send, isolated, sandbox, base,
        prepare: (request, openFolder) => prepareStickers(request, {
          root: path.join(__dirname, '..', '..', 'renderer', 'assets', 'welink-stickers'),
          cache:path.join(base,'welink-stickers'),
          pictures: isolated ? sandbox : app.getPath('pictures'),
          openFolder,
          signal:job.controller.signal,
          progress:value=>{ job.saving=!!value.saving; send(value); }
        })});
      if (expired && result.cancelled) return {ok:false,error:'内源下载超时，请检查公司网络后重试。'};
      if (expired && result.fill?.e === 'cancelled') return {...result, fill:{e:'timeout'}};
      return result;
    } catch (err) {
      console.error("[welink-stickers] job failed:", err && (err.stack || err.message));
      return {ok:false,count:0,error:'暂时读不到本机表情包，请检查安装目录后重试。'};
    } finally {
      clearTimeout(timer);
      sender.removeListener('destroyed',cancel);
      jobs.delete(sender);
    }
  }
  ipcMain.handle('welink-blackboard:prepare-stickers', (event, request) => runJob(event, 300000, async ({isolated, prepare}) => {
    const {shell} = require('electron');
    return prepare(request, isolated ? async () => 'test' : folder => shell.openPath(folder));
  }));
  ipcMain.handle('welink-blackboard:add-stickers', (event, request) => runJob(event, 300000 + (FILL_WAIT_SEC + 45) * 1000, async ({job, send, isolated, base, prepare}) => {
    const saved = await prepare(request, async () => 'skip');
    if (!saved.ok) return saved;
    lastDir.set(event.sender, saved.dir);
    const out = {...saved, opened:false};
    if (process.platform !== 'win32') return {...out, fill:{e:'error', why:'platform'}};
    job.saving = false;
    // Opening WeLink must not hold the flow: give it 12 s like the old button.
    const launched = await Promise.race([openWelink(), new Promise(r => setTimeout(() => r({ok:false}), 12000))]);
    if (job.controller.signal.aborted) return {...out, fill:{e:'cancelled'}};
    let script;
    try { script = await writeScript(path.join(base, 'welink-stickers')); }
    catch { return {...out, fill:{e:'error', why:'script'}}; }
    const waiting = deadline => send({waiting:true, deadline, count:saved.count, launched:!!launched.ok});
    if (isolated && !process.env.HUBH_STICKER_E2E_FILL_PROC) {
      waiting(Date.now() + FILL_WAIT_SEC * 1000);
      return {...out, fill:{e:'filled', count:saved.count, sent:true, closed:true, ms:0}};
    }
    // The hint and countdown appear only once the helper is really watching.
    const fill = await runFill({
      dir:saved.dir, script, waitSec:FILL_WAIT_SEC, signal:job.controller.signal,
      proc: isolated ? process.env.HUBH_STICKER_E2E_FILL_PROC : 'WeLinkPC',
      onEvent: value => {
        if (value.e === 'ready') waiting(Number(value.deadline) || Date.now() + FILL_WAIT_SEC * 1000);
        else if (value.e === 'found') send({filling:true});
      }
    });
    return {...out, fill};
  }));
}
module.exports={ prepareStickers, registerStickers };
