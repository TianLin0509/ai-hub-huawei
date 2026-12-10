'use strict';
// 只有用户点了才执行；没检测到经典版 Outlook 时一律返回人话原因，不加载检索服务。
const os = require('node:os');
const path = require('node:path');

function createOutlookHandlers(assistant) {
  const gate = () => assistant?.deps?.outlookMailGate?.() || null;
  const svc = () => {
    const g = gate();
    if (!g?.available?.()) throw new Error('本机没有检测到经典版 Outlook（新版 Outlook 不支持本机检索）');
    return g.service();
  };
  const ref = r => ({ entryId: String(r?.entryId || ''), storeId: String(r?.storeId || ''), subject: String(r?.subject || ''), at: String(r?.at || '') });
  const needRef = r => { const x = ref(r); if (!x.entryId || !x.storeId) throw new Error('缺少邮件出处，请重新搜索'); return x; };
  // 只有用户亲手选过的工作目录才往里写；否则开箱即用存到用户「下载」目录\Hub-Outlook附件\<时间-主题>。
  const extractTarget = () => {
    const wd = assistant?.userWorkDir?.();
    if (wd?.from === 'manual' && wd.path && path.isAbsolute(String(wd.path))) {
      return { baseDir: String(wd.path), subDir: 'outlook-attachments', target: 'workDir' };
    }
    const dl = typeof assistant?.deps?.downloadsDir === 'function'
      ? assistant.deps.downloadsDir()
      : path.join(os.homedir(), 'Downloads');
    return { baseDir: String(dl || path.join(os.homedir(), 'Downloads')), subDir: 'Hub-Outlook附件', target: 'downloads' };
  };
  return {
    'outlook-status': async request => {
      const g = gate();
      if (!g?.available?.()) return { ok: true, available: false, reason: '本机没有检测到经典版 Outlook（新版 Outlook 不支持本机检索）' };
      const settings = g.settings();
      if (settings.disabled === true || settings.consent !== true) return { ok: true, available: true, consent: settings.consent === true, disabled: settings.disabled === true, stores: [], badges: [], unmounted: [] };
      return { available: true, ...(await svc().status({ discover: request?.discover !== false })), ok: true };
    },
    'outlook-consent': async request => {
      const s = svc();
      if (request?.allow === false) { s.disable(); assistant?.changed?.(); return { ok: true, consent: false, disabled: true }; }
      s.setConsent(true);
      assistant?.changed?.();
      return { ok: true, consent: true, disabled: false };
    },
    // 抽屉快搜：不调模型。
    'outlook-search': async request => {
      const s = svc();
      await s.ensureConsent({ interactive: false });
      const r = await s.search({ keyword: request?.keyword, sender: request?.sender, from: request?.from, to: request?.to, limit: 50, budgetMs: 25000 }, { sessionKey: '', preview: false, limit: 50 });
      return { ok: true, ...r };
    },
    'outlook-open': async request => { const s = svc(); await s.ensureConsent({ interactive: false }); await s.open(needRef(request)); return { ok: true }; },
    'outlook-extract': async request => {
      const s = svc(); await s.ensureConsent({ interactive: false });
      const dst = extractTarget();
      return { ok: true, target: dst.target, ...(await s.extract(needRef(request), dst.baseDir, { subDir: dst.subDir })) };
    },
    'outlook-mount': async request => { const s = svc(); await s.ensureConsent({ interactive: false }); return { ok: true, ...(await s.mount(request?.paths)) }; },
    // 生成 Outlook 草稿：只弹草稿窗，用户自己核对收件人后亲手发送。不需要授权（不读邮件）。
    'outlook-draft': async request => {
      const id = String(request?.chatId || '');
      const chat = id && typeof assistant.chat === 'function' ? assistant.chat().find(c => c.id === id) : null;
      const text = chat ? String(chat.a || '') : String(request?.markdown || '');
      await svc().draft({ markdown: text });
      return { ok: true };
    },
    // 关闭抽屉：清空内存里的结果。
    'outlook-close': async () => { const g = gate(); if (g?.loaded?.()) g.service().disposeDrawer(); return { ok: true }; },
    'outlook-pin': async request => { svc().pin(String(request?.id || '')); return { ok: true }; },
  };
}
module.exports = { createOutlookHandlers };
