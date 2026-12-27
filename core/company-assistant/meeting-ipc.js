'use strict';
let desktopSourcesReader = null;
const desktopSources = () => desktopSourcesReader || (desktopSourcesReader = require('./desktop-sources').createDesktopSourcesReader());
function createMeetingHandlers(service) {
  const m = service.meetings;
  const companion = () => { if (!service.companion) throw new Error('全天伴侣还没准备好，请重启 HUB-H 后再试'); return service.companion; };
  // 实时字幕服务（core/company-assistant/meeting-caption.js）：第一次用到才加载。
  const caption = () => (m.caption ||= new (require('./meeting-caption').MeetingCaption)(m));
  return {
    'meeting-status': r => { m.start(); return m.status(r.id, r.since || null); }, // since：页面手里那一版，对得上只回增量
    'meeting-open-session': r => m.openSession(r?.id),
    'meeting-health': r => m.health.snapshot(r?.id),
    // 采集类请求记下发起页面：页面崩溃、关闭或整页重新载入时，这场会议收成「已中断」，重开会议页能接着录或查看（R51）。
    'meeting-start': async (r, event) => { const meeting = m.create(r); m.bindOwner(meeting.id, event?.sender); return { ok: true, meeting, diskWarning: await m.recording.diskWarning() }; },
    'meeting-rename': r => ({ ok: true, meeting: m.rename(r.id, r.title) }),
    'meeting-autoname': () => ({ ok: true, ...m.autoNameAll() }),
    'meeting-capture': async (r, event) => { const result = await m.captureAsync(r.id, r); if (event?.sender && m.owners?.get(r.id) !== event.sender.id) m.bindOwner(r.id, event.sender); return result; },
    'meeting-control': (r, event) => {
      const finish = () => {
        const result = m.control(r.id, r.op, r.value);
        if (r.op === 'continue') m.bindOwner(r.id, event?.sender);
        if (r.op === 'stop' || r.op === 'pause') m.caption?.off(String(r.id || '')); /* 暂停、结束都收字幕 */
        return result;
      };
      const hasInflight = ['pause', 'stop', 'continue'].includes(r.op)
        && (m.captureQueues?.has(r.id) || m.recording?.writeQueues?.has(r.id));
      return hasInflight ? m.drainCapture(r.id).then(finish) : finish();
    },
    // 实时字幕：开关（{ meetingId, enabled } → { ok, reason? }）与会议页切好的短句（{ meetingId, track, at, end, data }）。
    // 结果经 meeting-caption:line / meeting-caption:status 推给所有窗口。
    'meeting-caption:set': r => caption().set(r),
    'meeting-caption:audio': r => caption().audio(r),
    'meeting-question-log': r => require('./meeting-questions').log(m, r),
    'meeting-search': r => require('./meeting-search').searchMeetings(m, r),
    // 会议按天统计（Issue #2223）：打开「统计」页签时现算，只读本机会议记录和助理已取到的日程。
    'meeting-stats': r => require('./meeting-stats').meetingStats(m, r || {}),
    'meeting-asset': r => ({ ok: true, ...m.asset(r.id, r.seq) }),
    'meeting-recording': r => ({ ok: true, ...m.recording.index(r.id) }),
    'meeting-playback': r => ({ ok: true, ...m.recording.locate(r.id, r.at) }),
    'meeting-open-full': async r => { const full = await m.recording.prepareFull(r.id); const error = await require('electron').shell.openPath(full.file); if (error) throw new Error(error); return { ok: true, file: full.file }; },
    'meeting-save-video': async r => {
      const full = await m.recording.prepareFull(r.id), { dialog, shell } = require('electron');
      const { canceled, filePath } = await dialog.showSaveDialog({ title: '保存会议视频', defaultPath: m.recording.exportName(r.id), filters: [{ name: '视频', extensions: [full.file.split('.').pop()] }] });
      if (canceled || !filePath) return { ok: true, canceled: true };
      await require('node:fs/promises').copyFile(full.file, filePath); shell.showItemInFolder(filePath); return { ok: true, file: filePath };
    },
    'meeting-delete-video': async (r, event) => {
      // 绑定发起页，确认期间不能误点后面的主窗。页面已关闭时不再询问。
      const sender = event?.sender;
      const parent = sender && !sender.isDestroyed() && require('electron').BrowserWindow.fromWebContents(sender);
      if (!parent) return { ok: true, canceled: true };
      const { title, recording } = m.load(r.id);
      const size = ((recording?.bytes || 0) / 1024 ** 2).toFixed(0);
      const { response } = await require('../../main/hub-decision').askHubDecision({ type: 'warning', dangerId: 0, buttons: ['删除录像', '取消'], defaultId: 1, cancelId: 1, title: '删除录像', message: `删除「${title}」的录像（${size} MB）？`, detail: '只删视频，纪要、转写和截图都保留。删除后不能恢复。' }, parent);
      if (response !== 0 || sender.isDestroyed() || parent.isDestroyed()) return { ok: true, canceled: true };
      return { ok: true, ...m.recording.deleteVideo(r.id) };
    },
    // 删除整场会议：二次确认在页面里做（Hub 自己的确认框，不弹系统窗口），这里只执行。
    'meeting-delete': async r => ({ ok: true, ...(await m.remove(r.id, { alsoCopies: r.alsoCopies === true })) }),
    'meeting-frames': async r => ({ ok: true, frames: await m.frames.extract(r.id, r) }),
    'meeting-asr-install': () => ({ ok: true, asr: m.asr.install() }),
    'meeting-glossary': () => ({ ok: true, text: m.glossary.text() }),
    'meeting-glossary-save': r => ({ ok: true, ...m.glossary.save(r.text), text: m.glossary.text() }),
    // 打开材料文件夹：选了会议就打开这一场的文件夹（不在了就报错，不建空文件夹冒充），没选就打开会议总目录（不存在时先建好）。
    'meeting-open-folder': async r => {
      const fs = require('node:fs'), dir = r?.id ? m.dir(r.id) : m.root;
      if (r?.id) { if (!fs.existsSync(dir)) throw new Error(`这场会议的文件夹不在了：${dir}，可能被移走或删除了`); }
      else fs.mkdirSync(dir, { recursive: true });
      const error = await require('electron').shell.openPath(dir); if (error) throw new Error(error); return { ok: true, dir };
    },
    // 全天伴侣（2026-12-21）：开关、状态、最近录音列表、打开文件夹。录音器由 main.js 建好挂在 service.companion 上。
    'meeting-companion:status': () => companion().status(),
    'meeting-companion:set': r => companion().setEnabled(r?.enabled === true),
    'meeting-companion:list': r => ({ ok: true, ...companion().list({ limit: Math.min(20, Math.max(1, Number(r?.limit) || 5)) }) }),
    'meeting-companion:open': async r => {
      const fs = require('node:fs'), { shell } = require('electron'), list = companion().list({ limit: 1000 });
      const item = r?.name ? list.items.find(x => x.name === r.name) : null;
      if (r?.name && !item) throw new Error('这场伴侣录音不在了，可能被移走或删除了');
      if (item && fs.existsSync(item.file)) { shell.showItemInFolder(item.file); return { ok: true, file: item.file }; }
      const dir = item ? item.dir : list.root; fs.mkdirSync(dir, { recursive: true });
      const error = await shell.openPath(dir); if (error) throw new Error(error); return { ok: true, dir };
    },
    'meeting-export': async r => { const file = m.export(r.id); require('electron').shell.showItemInFolder(file); return { ok: true, file }; },
    // 画面被占用时的提示：只读进程名，认出常见录屏、投屏、远程控制软件；从不结束任何进程。
    'meeting-device-holders': async () => ({ ok: true, holders: await require('./meeting-device-holders').listHolders() }),
    // 在独立小进程里取，不让 desktopCapturer 把整个 Hub 卡住 1–6 秒（core/company-assistant/desktop-sources.js）。
    // 同时并行查哪些窗口被会议软件设了防录屏（capture-protection.js），打上 protected 标记；查不到就不打标，和原来一样。
    'meeting-sources': async () => {
      const protection = require('./capture-protection').readProtectedWindows();
      const { sources, via, helperError } = await desktopSources().read({ types: ['window', 'screen'], thumbnailSize: { width: 320, height: 180 } });
      if (helperError) console.warn('[meeting] 独立进程取窗口列表失败，改在主进程取：' + helperError);
      // 列表取好后最多再等 0.5 秒：识别还没好就先按没保护返回，不拖慢刷新（开始前和打不开时还会再核）。
      let grace; const { map, error } = await Promise.race([protection, new Promise(r => { grace = setTimeout(() => r({ map: new Map(), error: '列表取好 0.5 秒后识别还没结果，本次不标' }), 500); })]).finally(() => clearTimeout(grace));
      if (error) console.warn('[meeting] 防录屏识别没做成（不影响选窗口）：' + error);
      // protectionKnown=false：这次没识别成，页面对同一窗口沿用上次的标记，不当成「没保护」。
      // unknownIds：这次没读出保护值的窗口，同样沿用上次的标记。
      return { ok: true, sources: require('./capture-protection').markProtected(sources, map), via, protectionKnown: !error, unknownIds: [...(map.failed || [])].map(h => `window:${h}:0`) };
    },
    // 开始前按现状核：①逐个核所选窗口和列表里的云会议窗口（{ ids: ['window:<句柄>:0', …] }）；②同时枚举全部窗口，
    // 看有没有开了防录屏的会议窗口（覆盖打开会议页后才进的加密会议，列表里还没有它）。
    // 返回 { results: { <编号>: true | false | null }, encrypted: true | false | null }：null 都是「核不出来」，由页面按原标记处理。
    'meeting-protection-check': async r => {
      const cp = require('./capture-protection'), ids = (Array.isArray(r?.ids) ? r.ids : []).map(String).filter(id => cp.hwndOf(id));
      const [map, all] = await Promise.all([cp.readWindowsAffinity(ids.map(cp.hwndOf)), cp.readProtectedWindows()]);
      return { ok: true, encrypted: all.error ? null : cp.hasProtectedMeeting(all.map),
        results: Object.fromEntries(ids.map(id => { const x = map.get(cp.hwndOf(id)); return [id, x && !x.error ? x.affinity !== 0 : null]; })) };
    },
  };
}
module.exports = { createMeetingHandlers };
