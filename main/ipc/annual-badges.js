'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const unavailable = '请先在助理页确认 WeLink 已登录，且长期档案已开启。';
const expired = '登录账号或统计范围已变化，请重新生成。';

// 仅保存本窗口这次查看所用的权限快照和取消句柄。结果只在页面内存中。
async function chooseImage(event) {
  const { app, dialog, BrowserWindow } = require('electron');
  return dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), {
    title: '保存伙伴分享长图', defaultPath: path.join(app.getPath('pictures'), 'WeLink 年度徽章.png'),
    filters: [{ name: 'PNG 图片', extensions: ['png'] }],
  });
}
function createBadgesHandler(service, fromMainWindowFrame, choose = chooseImage, chat) {
  let current;
  function snapshot() {
    const owner = service.archive.owner();
    if (!owner || service.closed || !service.archive.enabled()) return null;
    const { ignoreKeywords, ignoreConversations, archive, phone } = service.settings();
    // 只复用该登录账号已绑定的额外账号，不自动认领旧设置。
    const extraIds = phone?.extraIdsOwner && require('../../core/self-distill/self-ids').sameStrict(phone.extraIdsOwner, owner)
      ? require('../../core/company-assistant/data').ownExtraIds({ phone }, owner) : [];
    const settings = { ignoreKeywords, ignoreConversations, archive, extraIds };
    // settings() 遇损坏文件会返回默认设置，读取私聊时不允许因此放开范围。
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(service.defaultDir || service.dir, 'settings.json'), 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.archive === false) return null;
      for (const key of ['ignoreKeywords', 'ignoreConversations']) {
        if (key in raw && (!Array.isArray(raw[key]) || JSON.stringify(raw[key]) !== JSON.stringify(settings[key]))) return null;
      }
    } catch (e) { if (e.code !== 'ENOENT') return null; }
    return { owner, settings, fingerprint: JSON.stringify([service.dir, owner, settings]) };
  }
  function stop() { current?.controller.abort(); current = null; }
  function valid(job) { return job && current === job && snapshot()?.fingerprint === job.fingerprint; }
  return async function handle(request, event) {
    if (!fromMainWindowFrame?.(event)) return { ok: false, error: '请在助理主窗口打开年度徽章。' };
    const { action, ticket } = request || {};
    let detach;
    try {
      if (action === 'open') {
        stop();
        const snap = snapshot();
        if (!snap) return { ok: false, error: unavailable };
        current = { fingerprint: snap.fingerprint, ticket: randomUUID(), controller: new AbortController() };
        return { ok: true, ticket: current.ticket };
      }
      const job = current;
      if (!job || job.ticket !== ticket) return { ok: false, error: expired };
      if (action === 'clear') { stop(); return { ok: true }; }
      if (!valid(job)) { stop(); return { ok: false, error: expired }; }
      if (action === 'check') return { ok: true, step: job.step, count: job.count };
      if (action === 'save' && job.ready) {
        const data = request.png;
        if (typeof data !== 'string' || data.length > 8e6 || !data.startsWith('data:image/png;base64,iVBORw0KGgo')) return { ok: false, error: '请重新生成图片。' };
        const pick = await choose(event);
        if (pick.canceled || !pick.filePath) return { ok: true, canceled: true };
        if (!valid(job)) return { ok: false, error: expired };
        const target = /\.png$/i.test(pick.filePath) ? pick.filePath : pick.filePath + '.png';
        // 只允许系统保存框里明确选中过的 PNG 路径替换原图。补后缀不能覆盖别的文件。
        const bytes = Buffer.from(data.slice(22), 'base64');
        if (target === pick.filePath) require('../../core/atomic-write').writeFileAtomic(fs, target, bytes);
        else await fs.promises.writeFile(target, bytes, { flag: 'wx' });
        return { ok: true };
      }
      if (action !== 'generate' || job.started) return { ok: false, error: expired };
      job.started = true;
      if (event?.sender?.once) {
        const leave = () => { if (current === job) stop(); };
        const navigate = (_event, _url, inPlace, main) => { if (main && !inPlace) leave(); };
        event.sender.once('destroyed', leave);
        event.sender.on('did-start-navigation', navigate);
        detach = () => {
          event.sender.removeListener('destroyed', leave);
          event.sender.removeListener('did-start-navigation', navigate);
        };
      }
      const snap = snapshot();
      if (!snap || snap.fingerprint !== job.fingerprint) return { ok: false, error: expired };
      const { analyze } = require('../../core/company-assistant/annual-badges');
      job.step = 'local';
      const signal = job.controller.signal;
      let samples;
      const onSamples = request.codeAgent === true ? rows => { samples = rows; } : undefined;
      let accounts = [];
      const result = await analyze(service.archive, snap.owner, snap.settings, { signal, onSamples, onAccounts: ids => { accounts = ids; } });
      if (!valid(job)) return { ok: false, error: expired };
      // 部门与级别开关（页面传 showDept）：只查一次通讯录、最多 8 秒，和模型分析同时进行，查不到就不显示；部门和级别都不交给模型（模型调用在合并之前）。
      const deptJob = !result.empty && request.showDept === true && typeof service.welink === 'function'
        ? require('../../core/company-assistant/annual-badges-dept').departments((args, opts) => service.welink(args, opts), accounts) : null;
      if (!result.empty && samples) {
        const check = () => {
          if (!valid(job) || event?.sender?.isDestroyed?.()) job.controller.abort();
          signal.throwIfAborted();
        };
        // 退回本机统计的原因码（如 people.relation.length、person.call）：只有固定代码，不含姓名和文字，供反馈与真机核对。
        const issues = new Set();
        Object.assign(result, await require('../../core/company-assistant/annual-badges-model').enrich(result, samples, {
          signal, check, chat, issues, progress: (step, done, total) => { job.step = step; job.count = total ? [done, total] : undefined; },
        }));
        if (issues.size) result.issueCodes = [...issues].slice(0, 40);
        samples = null;
      }
      if (deptJob) {
        const depts = await deptJob;
        result.people.forEach((p, i) => { const d = depts.get(accounts[i]); if (d?.dept) p.dept = d.dept; if (d?.level) p.level = d.level; });
        result.deptAsked = true;
      }
      if (!valid(job)) return { ok: false, error: expired };
      job.step = 'done';
      job.ready = !result.empty;
      return { ok: true, result };
    } catch (e) {
      if (e.name === 'AbortError') return { ok: false, error: expired };
      if (action === 'save') return { ok: false, error: e.code === 'EEXIST' ? '已有同名图片，请换个文件名。' : '保存失败，请换一个目录。' };
      return { ok: false, error: e.code === 'ENOENT' ? '还没有本机长期档案，请在助理设置中检查归档。' : '本机档案不可用，请确认登录账号与档案状态后重试。' };
    } finally { detach?.(); }
  };
}
module.exports = { createBadgesHandler };
