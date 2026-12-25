'use strict';
// 一键反馈的主进程部分（2026-10-29）：界面点「一键反馈」→ 预览要发哪些内容 → 发送。
// r42（2026-11-18）起发到哪儿：
//   成员版：只经公司内网发到维护人黄区电脑上的「反馈收件机」（main/feedback-receiver.js），彻底不再发阿里云。
//   公开版：与成员版相同，走公司内网收件机；只有调用方显式给了 endpoint（旧单测）才直接提交到该地址。
// 收件地址从内源的固定小发布读（core/feedback-receiver-address.js）。内网发不到就进本地「待发队列」（hub-feedback-outbox/），
// 后台每 10 分钟补发、最多 30 天；同时照旧存一份到「下载」，界面给「复制内容」，用户可以贴到 WeLink 发给维护人。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { feedbackScenes } = require('../core/hub-feedback');
// 2026-11-26 精简：发出去、存下来的都是同一份精简 Markdown（core/hub-feedback-slim.js），不再附日志原文。
const { slimFeedback } = require('../core/hub-feedback-slim');
// 2026-12-01：直通内源 CodeHub Issue 的简洁自然语言排版与公开级脱敏模块。
const { buildPublicIssue, publicLeakCheck } = require('../core/hub-feedback-issue');
// 出问题时的会话类型（kind）和页面（view）由界面随请求带来，据此优先带相关日志。
const scenesOf = ({ kind = '', view = '', description = '' } = {}) => feedbackScenes({ kind, view, description });
const { looksLikeWebPage } = require('../core/app-update/downloader');
const { writeFileAtomic } = require('../core/atomic-write');
// 一键反馈附图（2026-12-10，#927）：最多 3 张压缩后的截图，校验与打包见 core/hub-feedback-images.js。
const IMG = require('../core/hub-feedback-images');

const SEND_TIMEOUT_MS = 30000;
const INTRANET_TIMEOUT_MS = 8000;
const SUBMIT_PATH = '/feedback/v1/submit';
const PING_PATH = '/feedback/v1/ping';
const PING_TIMEOUT_MS = 5000;
// 收件机单条上限 96 KB（按请求体字节算，见 core/feedback-receiver-store.js）；JSON 转义会让正文变长，留 2 KB 余量。
const INTRANET_MAX_BODY = 94 * 1024;
const OUTBOX_RETRY_MS = 10 * 60 * 1000;
// 30 天（2026-11-19 由 7 天放宽）：收件机一旦像 11-18 那样整体收不到，7 天内修不好就会把同事的反馈静默丢掉；队列本身最多 50 条，占不了多少地方。
const OUTBOX_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const OUTBOX_MAX_ITEMS = 50;
const OUTBOX_NAME = /^\d{8}T\d{9}Z-[a-f0-9]{6}\.json$/;
let outboxSeq = 0;
// 发送端生成的提交编号：32 位十六进制随机数（收件机按同一格式校验，见 core/feedback-receiver-store.js）。
const SUBMIT_ID_RE = /^[a-f0-9]{32}$/;
const newSubmitId = () => require('node:crypto').randomBytes(16).toString('hex');

function createHubFeedbackService({ endpoint, info, logsDir, fetchImpl, downloadsDir, now = () => Date.now(), logger = console,
  onProgress = () => {},
  edition = null, receiverAddress = null, intranetFetch = null, outboxDir = null, welink = null, openxIssue = null, collectMcpDiagnostics = null }) {
  // welink（2026-11-21）：{ to, hasCli(), run(args, opts), parseJson, openDesktop(), writeClipboard(text) }。
  // 给了就在公司内（成员版恒是；公开版连得上内源时）改走 WeLink：一键发送 / 复制并打开 WeLink，内网收件机入口隐藏。
  // edition：'member' 只走内网；'public' 按内源是否连得上分流；不给（主仓库与旧单测）= 只走阿里云，与以前一样。
  let selfUid; // 本机 WeLink 账号，查到一次就记住（判断维护人自己点反馈）
  // receiverAddress：{ resolve() → { urls, openxReachable } }；intranetFetch：直连内网用的 fetch（不走系统代理）。
  const fetchFn = fetchImpl || ((...args) => require('electron').net.fetch(...args));
  const dataDir = path.dirname(logsDir);
  const outDir = outboxDir || path.join(dataDir, 'hub-feedback-outbox');
  const directFetch = intranetFetch || ((...args) => globalThis.fetch(...args));
  const contactFile = path.join(dataDir, 'hub-feedback-contact.json');
  const contactText = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 160) : '';

  // Reuse the existing local WeLink/profile identity; opening feedback neither
  // starts WeLink nor asks for a login. This preference stays outside logs.
  function defaultContact() {
    try {
      const saved = JSON.parse(fs.readFileSync(contactFile, 'utf8'));
      if (typeof saved.contact === 'string') return contactText(saved.contact);
    } catch { /* No saved preference yet. */ }
    return contactText(require('../core/welink-account').localWelinkAccount(dataDir));
  }

  function saveContact({ contact } = {}) {
    const value = contactText(contact);
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      writeFileAtomic(fs, contactFile, JSON.stringify({ contact: value }) + '\n');
      return { ok: true };
    } catch { return { ok: false }; }
  }

  // 发送过程记在 logs/hub-feedback.log，被拦时的页面存成 hub-feedback-<途径>-sample.html（只留前 200 KB），下次一键反馈会随诊断包带上。
  function logEvent(entry) {
    try { require('../core/log-rotate.js').appendRotating(path.join(logsDir, 'hub-feedback.log'), JSON.stringify({ at: new Date(now()).toISOString(), ...entry }) + '\n'); } catch {}
  }
  function saveSample(via, html) {
    try { fs.mkdirSync(logsDir, { recursive: true }); fs.writeFileSync(path.join(logsDir, `hub-feedback-${via}-sample.html`), Buffer.from(String(html), 'utf8').subarray(0, 200 * 1024)); } catch {}
  }

  let mcpDiagnostics = '';
  let mcpRead = Promise.resolve();
  // 最近一次签名没做成时带上类别（只有固定的几个词，core/signer-failure-summary.js）。
  const signerFailure = () => { try { return require('../core/signer-failure-summary').signerFailureSummary({ dataDir, now: now() }); } catch { return ''; } };
  const bundleInfo = () => ({ ...info(), signerFailure: signerFailure(), ...(mcpDiagnostics ? { mcpDiagnostics } : {}) });
  // devMetrics：会话体检算出的本会话开发者指标（renderer/session-health-view.js），只进给维护人的精简反馈，不进公开 Issue。
  function preview({ description = '', contact = '', sessionId = null, kind = '', view = '', wantGroup = false, devMetrics = '', versionNote = '' } = {}) {
    const ctx = { kind, view, wantGroup, devMetrics, versionNote };
    if (collectMcpDiagnostics) {
      const read = Promise.resolve().then(() => collectMcpDiagnostics(sessionId))
        .catch(() => '本会话加载的 MCP 插件名单：未确认（读取失败）');
      mcpRead = read;
      return read.then(text => {
        if (mcpRead === read) mcpDiagnostics = text;
        return previewBundle(description, contact, text, ctx);
      });
    }
    return previewBundle(description, contact, mcpDiagnostics, ctx);
  }
  function previewBundle(description, contact, diagnostic = mcpDiagnostics, ctx = {}) {
    const b = slim(description, contact, ctx, { ...bundleInfo(), mcpDiagnostics: diagnostic });
    return { ok: true, available: edition === 'member' || !!endpoint || !!receiverAddress, pending: outboxItems().length, items: b.items, chars: b.chars, contact: defaultContact() };
  }
  // 精简反馈：版本系统、描述、当时状态、近期关键错误、CLI 结论；脱敏后自查。ctx：{ kind, view, wantGroup }。
  function slim(description, contact, ctx = {}, i = bundleInfo()) {
    return slimFeedback({ info: i, description, contact, logsDir, dataDir: path.dirname(logsDir), now: now(), scenes: scenesOf({ ...ctx, description }),
      ctx: { kind: ctx.kind || '', view: ctx.view || '', versionNote: typeof ctx.versionNote === 'string' ? ctx.versionNote : '' }, wantGroup: !!ctx.wantGroup, devMetrics: typeof ctx.devMetrics === 'string' ? ctx.devMetrics : '' });
  }

  // 这次发到哪儿：'intranet'（公司内网收件机）或 'aliyun'。
  // 成员版：最先判断，永远是内网——缺地址服务、缺地址等任何缺参都只会进待发队列，绝不走阿里云（r42 返工）。
  // 公开版：内源连得上，或以前拿到过有效的收件地址（缓存），都按公司内走内网；发不出就进队列。
  //   没有直连地址（endpoint 为空，发行版默认）时也一律走内网，发不出就进队列。
  async function route() {
    if (edition === 'member') return 'intranet';
    if (!receiverAddress || edition !== 'public') return 'aliyun';
    if (!endpoint) return 'intranet';
    try {
      const addr = await receiverAddress.resolve();
      if (addr && (addr.openxReachable || (Array.isArray(addr.urls) && addr.urls.length))) return 'intranet';
    } catch { /* 查不到地址：看下面的缓存 */ }
    try { if (receiverAddress.readCache && receiverAddress.readCache().urls.length) return 'intranet'; } catch { /* 没缓存 */ }
    return 'aliyun';
  }

  // ---- 内网收件机 ----
  // 2026-11-19 反馈黑洞复盘：成员版 5.6.48 起的反馈约 36 小时一条都没送到，发送端只说「维护人电脑暂时不在线」，
  // 卡在取地址、被拒收还是网络不通谁也看不出。下面把每一步的结果记下来，反馈窗口和底栏都能看到原因、一键重试。
  let lastAddress = null, lastDelivery = null, lastDiag = null, lastFlush = null;
  async function resolveAddress(opts) {
    if (!receiverAddress) return { urls: [] };
    try {
      const a = await receiverAddress.resolve(opts);
      lastAddress = { at: now(), from: (a && a.from) || '', reason: (a && a.reason) || '', urls: (a && a.urls ? a.urls.length : 0), openxReachable: !!(a && a.openxReachable) };
      return a || { urls: [] };
    } catch (error) {
      lastAddress = { at: now(), from: 'none', reason: error.message, urls: 0, openxReachable: false };
      return { urls: [] };
    }
  }
  // 网络错误码 → 人话（Node fetch 的 error.cause.code）。
  function netReason(error) {
    const code = String((error && error.cause && error.cause.code) || (error && error.code) || '');
    if (code === 'ECONNREFUSED') return '连不上维护人电脑：电脑在线，但收件机没有在监听（可能被暂停或程序没在运行）';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '连不上维护人电脑：找不到这台电脑（域名解析失败）';
    if (/^(ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/.test(code)) return `连不上维护人电脑（网络不通或端口被隔离，${code}）`;
    if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return `连不上维护人电脑：连接被中途断开（${code}）`;
    return `连不上维护人电脑（${code || (error && error.message) || '未知错误'}）`;
  }
  // 收件机回 403 = 这台电脑的网段不在放行名单里（新版收件机已记下网段，维护人在收件列表里点一下就能放行）。
  function rejectReason(json) {
    const source = json && typeof json.source === 'string' && /^[\d.]+\/\d+$/.test(json.source) ? json.source : '';
    return `维护人电脑拒收了这台电脑${source ? `（来源网段 ${source}）` : ''}：网段不在收件机的放行名单里，需要维护人在收件列表里点「放行」`;
  }

  async function postIntranet(url, body) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), INTRANET_TIMEOUT_MS);
    try {
      const res = await directFetch(url + SUBMIT_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal, redirect: 'error' });
      let json = null; try { json = JSON.parse(await res.text()); } catch { /* 不是 JSON */ }
      if (res.ok && json && json.ok && typeof json.id === 'string') return { ok: true, id: json.id };
      // 拒收：同一轮里其余的也会被拒，和「不在线」一样停下，等维护人放行后的下一轮。
      if (res.status === 403) return { ok: false, offline: true, rejected: true, reason: rejectReason(json) };
      return { ok: false, offline: false, reason: (json && json.error) || `收件机返回 ${res.status}` };
    } catch (error) {
      return { ok: false, offline: true, reason: ctl.signal.aborted ? `${INTRANET_TIMEOUT_MS / 1000} 秒内没连上维护人电脑（网络不通或端口被隔离）` : netReason(error) };
    } finally { clearTimeout(timer); }
  }

  // 几个地址都失败时，原因要每个都说：只报最后一个会把前面 IP 的真实原因（超时、拒收）盖成「计算机名域名解析失败」
  // （2026-11-20 同事截图：IP 在前、计算机名在后，界面只剩「域名解析失败」，误导排查）。
  const DNS_RE = /域名解析失败/;
  function combineFailures(fails) {
    if (fails.length <= 1) return fails[0];
    const label = url => { try { const h = new URL(url).hostname; return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) ? `IP 地址 ${h}` : '计算机名'; } catch { return url; } };
    const main = fails.find(f => f.r.rejected) || fails.find(f => !DNS_RE.test(f.r.reason || '')) || fails[fails.length - 1];
    const parts = fails.map(f => `${label(f.url)}：${String(f.r.reason || '').replace(/^连不上维护人电脑[：:]?/, '') || '失败'}`);
    return { url: main.url, r: { ...main.r, offline: fails.every(f => f.r.offline), reason: `连不上维护人电脑（${fails.length} 个地址都试过）——${parts.join('；')}` } };
  }

  // 依次试内源上发布的每个收件地址，有一个收下就算送到。
  // background（2026-12-15）：后台定时补发只用本机缓存的地址，不连内源；用户点发送 / 重试时照常取地址。
  async function sendIntranet(body, { background = false } = {}) {
    const addr = await resolveAddress(background ? { background: true } : undefined);
    if (!addr || !addr.urls || !addr.urls.length) {
      const why = lastAddress && lastAddress.reason ? `：${lastAddress.reason}` : '';
      lastDelivery = { at: now(), ok: false, step: 'address', reason: `还没拿到维护人电脑的地址${why}` };
      return { ok: false, offline: true, reason: lastDelivery.reason };
    }
    let last = null;
    const fails = [];
    for (const url of addr.urls) {
      last = await postIntranet(url, body);
      if (last.ok) break;
      fails.push({ url, r: last });
    }
    if (!last.ok) last = combineFailures(fails).r;
    lastDelivery = { at: now(), ok: !!last.ok, step: last.ok ? 'sent' : last.rejected ? 'rejected' : 'deliver', reason: last.ok ? '' : last.reason };
    return last;
  }

  // 正文经 JSON 转义后可能超过收件机的单条上限：从末尾裁掉超出的部分并注明。
  function fitIntranet(body) {
    const size = b => Buffer.byteLength(JSON.stringify(b), 'utf8');
    if (size(body) <= INTRANET_MAX_BODY) return body;
    const note = '\n\n## 已裁剪\n超出内网单条上限，末尾已裁掉。\n';
    let text = body.text;
    for (let i = 0; i < 40 && size({ ...body, text: text + note }) > INTRANET_MAX_BODY; i++) {
      const over = size({ ...body, text: text + note }) - INTRANET_MAX_BODY;
      text = text.slice(0, Math.max(0, text.length - Math.max(256, Math.ceil(over / 2))));
    }
    return { ...body, text: text + note };
  }

  // ---- 待发队列：hub-feedback-outbox/<时间>-<随机>.json ----
  function outboxItems() {
    let names = [];
    try { names = fs.readdirSync(outDir).filter(n => OUTBOX_NAME.test(n)).sort(); } catch { return []; }
    return names.map(n => path.join(outDir, n));
  }
  function enqueue(body, reason) {
    try {
      fs.mkdirSync(outDir, { recursive: true });
      const items = outboxItems();
      for (const old of items.slice(0, Math.max(0, items.length - OUTBOX_MAX_ITEMS + 1))) { try { fs.rmSync(old, { force: true }); } catch { /* 下次再删 */ } }
      // 文件名按字典序即先后：<UTC 时间到毫秒>Z-<2 位序号><4 位随机>，补发时先发早的。
      const stamp = new Date(now()).toISOString().replace(/[-:.]/g, '');
      outboxSeq = (outboxSeq + 1) % 256;
      const file = path.join(outDir, `${stamp}-${outboxSeq.toString(16).padStart(2, '0')}${require('node:crypto').randomBytes(2).toString('hex')}.json`);
      writeFileAtomic(fs, file, JSON.stringify({ queuedAt: now(), attempts: 1, lastError: reason || '', body }) + '\n');
      logEvent({ via: 'outbox', queued: path.basename(file), reason });
      return file;
    } catch (error) { logger.warn?.('[hub-feedback] 存进待发队列失败：', error.message); return null; }
  }

  // ---- 我的反馈（2026-11-19 用户体验第 9 项）：本机记下自己提交过的每一条，设置里能看到已送达 / 排队中（原因）/ 已修于哪个版本 ----
  // 只存摘要（问题描述第一行，≤80 字）、时间、状态和收件编号，不存诊断包正文；最多 200 条，旧的先删。
  const historyFile = path.join(dataDir, 'hub-feedback-history.json');
  const HISTORY_MAX = 200;
  function readHistory() {
    try { const raw = JSON.parse(fs.readFileSync(historyFile, 'utf8')); return Array.isArray(raw.items) ? raw.items.filter(x => x && x.key) : []; }
    catch { return []; }
  }
  function recordHistory(key, patch) {
    if (!key) return;
    try {
      const items = readHistory();
      const at = items.findIndex(x => x.key === key);
      const next = { ...(at >= 0 ? items[at] : { key, createdAt: now() }), ...patch, updatedAt: now() };
      if (at >= 0) items[at] = next; else items.push(next);
      items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      fs.mkdirSync(dataDir, { recursive: true });
      writeFileAtomic(fs, historyFile, JSON.stringify({ items: items.slice(-HISTORY_MAX) }) + '\n');
    } catch (error) { logger.warn?.('[hub-feedback] 记录「我的反馈」失败：', error.message); }
  }
  const firstLine = text => String(text || '').trim().split(/\r?\n/)[0].slice(0, 80);
  // 「已修于」：更新日志里引用了这条反馈的收件编号（完整编号或末尾 8 位）就算，取最早的那个版本；没引用就不显示。
  function fixedInFor(receiptId, history) {
    const id = String(receiptId || '');
    // 只认收件机发的编号（末尾 8 位十六进制）。WeLink 送达记的是占位「WeLink」、复制送达记的是一句说明：
    // 拿它们去更新日志里找，凡提到 WeLink 的版本都会命中，刚发的反馈就被标成「已修于 v5.6.104」（2026-11-28 黄区真机）。
    if (!/-[a-f0-9]{8}$/.test(id)) return '';
    const tail = /-([a-f0-9]{8})$/.exec(id)?.[1] || '';
    let hit = '';
    for (const e of history) {
      const text = (e.notes || []).join('\n');
      if (text.includes(id) || (tail && new RegExp(`(^|[^a-f0-9])${tail}([^a-f0-9]|$)`).test(text))) hit = e.version;
    }
    return hit;
  }
  function releaseHistory() {
    // loadHistory 返回按版本从新到旧排好的数组；fixedInFor 取最后一个命中 = 最早修好的版本。
    try { const h = require('../core/app-update/release-history').loadHistory(); return Array.isArray(h) ? h : []; } catch { return []; }
  }
  function mine({ page = 1, pageSize = 8 } = {}) {
    const items = readHistory();
    // 早于这个功能、还在待发队列里的：按排队中补进来（只有摘要和时间）。
    const known = new Set(items.map(x => x.submitId).filter(Boolean));
    for (const file of outboxItems()) {
      try {
        const it = JSON.parse(fs.readFileSync(file, 'utf8'));
        const sid = it.body && it.body.submitId;
        if (sid && known.has(sid)) continue;
        items.push({ key: 'outbox:' + path.basename(file), createdAt: Number(it.queuedAt) || 0, summary: firstLine(it.body && it.body.summary), status: 'queued', reason: String(it.lastError || '') });
      } catch { /* 坏文件补发时会删 */ }
    }
    // 排队中的原因跟着待发队列最新一次失败走。
    const queueReason = {};
    for (const file of outboxItems()) {
      try { const it = JSON.parse(fs.readFileSync(file, 'utf8')); if (it.body && it.body.submitId) queueReason[it.body.submitId] = String(it.lastError || ''); } catch { /* 略 */ }
    }
    const history = releaseHistory();
    const list = items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(x => ({
      key: x.key, createdAt: x.createdAt || null, summary: x.summary || '', via: x.via || '', status: x.status || 'queued',
      receiptId: x.receiptId || '', deliveredAt: x.deliveredAt || null,
      issueIid: Number(x.issueIid) || null,
      issueUrl: /^https:\/\//i.test(String(x.issueUrl || '')) ? String(x.issueUrl) : '',
      reason: x.status === 'queued' ? (queueReason[x.submitId] || x.reason || '') : (x.reason || ''),
      fixedIn: x.receiptId ? fixedInFor(x.receiptId, history) : '' }));
    const size = Math.max(1, Math.min(30, Math.floor(Number(pageSize)) || 8));
    const pages = Math.max(1, Math.ceil(list.length / size));
    const p = Math.max(1, Math.min(pages, Math.floor(Number(page)) || 1));
    return { ok: true, total: list.length, page: p, pageSize: size, items: list.slice((p - 1) * size, p * size),
      counts: { delivered: list.filter(x => x.status === 'delivered').length, queued: list.filter(x => x.status === 'queued').length, fixed: list.filter(x => x.fixedIn).length } };
  }

  // 补发一轮：送到的删掉，超过 30 天的放弃（「下载」里那份还在），其余记下次数和原因等下一轮。
  let flushing = null;
  function flushOutbox({ background = false } = {}) {
    if (flushing) return flushing;
    flushing = (async () => {
      const result = { sent: 0, expired: 0, left: 0 };
      const items = outboxItems();
      if (!items.length || !receiverAddress) { result.left = items.length; return result; }
      // 2026-12-15（公司要求）：后台补发不为取地址去读内源（版本索引、发布附件），只用缓存；用户点重试时才强制重取。
      await resolveAddress(background ? { background: true } : { force: true });
      for (let k = 0; k < items.length; k++) {
        const file = items[k];
        let item = null;
        try { item = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 坏文件按过期删 */ }
        if (!item || !item.body || now() - Number(item.queuedAt || 0) > OUTBOX_MAX_AGE_MS) {
          try { fs.rmSync(file, { force: true }); } catch { /* 下次再删 */ }
          result.expired++; logEvent({ via: 'outbox', expired: path.basename(file) });
          if (item && item.body && item.body.submitId) recordHistory('s:' + item.body.submitId, { status: 'expired', reason: `排队超过 ${Math.round(OUTBOX_MAX_AGE_MS / 86400000)} 天没送到，已放弃（「下载」里的副本还在）` });
          continue;
        }
        // 早于幂等改动入队的条目没有提交编号：先补一个并写回，之后每次补发都用它。
        if (!SUBMIT_ID_RE.test(String(item.body.submitId || ''))) {
          item.body = { ...item.body, submitId: newSubmitId() };
          try { writeFileAtomic(fs, file, JSON.stringify(item) + '\n'); } catch { /* 写不回也照发，下轮再补 */ }
        }
        const r = await sendIntranet(item.body, { background });
        if (r.ok) {
          try { fs.rmSync(file, { force: true }); } catch { /* 下次再删 */ }
          result.sent++; logEvent({ via: 'outbox', sent: path.basename(file), id: r.id });
          recordHistory('s:' + item.body.submitId, { submitId: item.body.submitId, summary: firstLine(item.body.summary), via: 'intranet', status: 'delivered', receiptId: r.id, deliveredAt: now(), reason: '' });
          continue;
        }
        result.left++;
        try { writeFileAtomic(fs, file, JSON.stringify({ ...item, attempts: Number(item.attempts || 0) + 1, lastError: r.reason, lastTryAt: now() }) + '\n'); } catch { /* 计数丢了不影响补发 */ }
        // 收件机不在线：这一轮其余的也不用试了，等下一轮。
        if (r.offline) { result.left += items.length - k - 1; break; }
      }
      lastFlush = { at: now(), ...result };
      return result;
    })().finally(() => { flushing = null; });
    return flushing;
  }

  // 一步步查发不出去卡在哪：① 读收件地址 ② 逐个地址 ping（GET /feedback/v1/ping，不提交任何内容）。只读、不排队、不落盘。
  async function diagnose() {
    const addr = await resolveAddress({ force: true });
    if (!addr.urls || !addr.urls.length) {
      lastDiag = { at: now(), ok: false, step: 'address', reason: `还没拿到维护人电脑的地址：${(lastAddress && lastAddress.reason) || '内源上没有可用的收件地址'}` };
      return lastDiag;
    }
    let last = null;
    const fails = [];
    for (const url of addr.urls) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), PING_TIMEOUT_MS);
      try {
        const res = await directFetch(url + PING_PATH, { method: 'GET', signal: ctl.signal, redirect: 'error' });
        let json = null; try { json = JSON.parse(await res.text()); } catch { /* 不是 JSON */ }
        if (res.ok && json && json.ok) { lastDiag = { at: now(), ok: true, step: 'ping', reason: '' }; return lastDiag; }
        last = res.status === 403 ? { step: 'rejected', reason: rejectReason(json) } : { step: 'ping', reason: `收件机返回 ${res.status}` };
      } catch (error) {
        last = { step: 'network', reason: ctl.signal.aborted ? `${PING_TIMEOUT_MS / 1000} 秒内没连上维护人电脑（网络不通或端口被隔离）` : netReason(error) };
      } finally { clearTimeout(timer); }
      fails.push({ url, r: { ...last, rejected: last.step === 'rejected', offline: true } });
    }
    const merged = combineFailures(fails).r;
    lastDiag = { at: now(), ok: false, step: merged.step, reason: merged.reason };
    return lastDiag;
  }

  // 待发队列的状态：几条、最早一条什么时候存的、最近一次失败原因。
  function status() {
    const items = outboxItems();
    let oldest = 0, lastError = '', lastTryAt = 0;
    for (const file of items) {
      try {
        const item = JSON.parse(fs.readFileSync(file, 'utf8'));
        const q = Number(item.queuedAt) || 0;
        if (q && (!oldest || q < oldest)) oldest = q;
        const t = Number(item.lastTryAt || item.queuedAt) || 0;
        if (t >= lastTryAt) { lastTryAt = t; lastError = String(item.lastError || ''); }
      } catch { /* 坏文件补发时会删 */ }
    }
    const reason = (lastDiag && !lastDiag.ok && lastDiag.reason) || (lastDelivery && !lastDelivery.ok && lastDelivery.reason) || lastError;
    return { ok: true, pending: items.length, oldestQueuedAt: oldest || null, lastTryAt: lastTryAt || null, reason: items.length ? reason : '',
      address: lastAddress, delivery: lastDelivery, diag: lastDiag, flush: lastFlush, issueStats: issueStats(),
      retryEveryMin: Math.round(OUTBOX_RETRY_MS / 60000), maxAgeDays: Math.round(OUTBOX_MAX_AGE_MS / 86400000) };
  }

  // 「立即重试」：先查一遍卡在哪，通了就马上补发整个队列（每条带固定提交编号，收件机按编号去重，重复点不会存两份）。
  async function retryNow() {
    const diag = await diagnose();
    const flushResult = diag.ok ? await flushOutbox() : { sent: 0, expired: 0, left: outboxItems().length };
    return { ...status(), diag, flushResult };
  }

  let retryTimer = null, firstTimer = null;
  function startRetry({ intervalMs = OUTBOX_RETRY_MS, firstDelayMs = 60 * 1000 } = {}) {
    if (retryTimer || !receiverAddress) return;
    const tick = () => { flushOutbox({ background: true }).catch(error => logger.warn?.('[hub-feedback] 补发出错：', error.message)); };
    firstTimer = setTimeout(tick, firstDelayMs); firstTimer.unref?.();
    retryTimer = setInterval(tick, intervalMs); retryTimer.unref?.();
  }
  function stopRetry() { clearTimeout(firstTimer); clearInterval(retryTimer); firstTimer = retryTimer = null; }

  async function post(body) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), SEND_TIMEOUT_MS);
    try {
      // 经网络用量与上传限制（core/net-guard.js）发送。
      const res = await require('../core/net-guard').getGate().send(fetchFn, endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal });
      const type = res.headers && res.headers.get ? res.headers.get('content-type') : '';
      const raw = await res.text();
      if (looksLikeWebPage(type, Buffer.from(raw.slice(0, 256)))) {
        // 被拦时返回的是什么页，存一份样本、记一行日志（之前只知道「是网页」，查不出是放行页还是别的拦截）。
        const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw) || [])[1];
        logEvent({ via: 'fetch', status: res.status, type: String(type || ''), bytes: raw.length, title: title ? title.trim().slice(0, 120) : null, sent: JSON.stringify(body).length });
        saveSample('fetch', raw);
        return { ok: false, blocked: true, reason: '收到的是网页而不是回执，可能被公司网络拦截' };
      }
      let json = null; try { json = JSON.parse(raw); } catch {}
      if (res.ok && json && json.ok) return { ok: true, id: json.id };
      return { ok: false, reason: (json && json.error && json.error.message) || `服务器返回 ${res.status}` };
    } catch (error) {
      return { ok: false, reason: ctl.signal.aborted ? `${SEND_TIMEOUT_MS / 1000} 秒内没发出去` : error.message };
    } finally { clearTimeout(timer); }
  }

  function saveLocal(text) {
    try {
      const dir = downloadsDir();
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date(now()).toISOString().replace(/[-:]/g, '').slice(0, 15);
      const file = path.join(dir, `AIHub-反馈-${stamp}.md`);
      fs.writeFileSync(file, text, 'utf8');
      return file;
    } catch (error) { logger.warn?.('[hub-feedback] 本地保存失败：', error.message); return null; }
  }

  async function send({ description = '', contact = '', kind = '', view = '', wantGroup = false, devMetrics = '', versionNote = '', images = [], imagesConfirmed = false, onProgress: progress = onProgress } = {}) {
    if (!String(description).trim()) return { ok: false, reason: '请先写一句遇到了什么问题' };
    await mcpRead;
    saveContact({ contact });
    const i = bundleInfo();
    const imgs = IMG.normalizeImages(images);
    if (imgs.length && imagesConfirmed !== true) return unconfirmed();
    const b = slim(description, contact, { kind, view, wantGroup, devMetrics, versionNote }, i);
    const body = { text: b.text, summary: b.summary, version: String(i.version || ''), edition: String(i.edition || ''), platform: String(i.platform || ''), contact: String(contact || ''), ...(i.target ? { target: String(i.target) } : {}) };
    if (await route() === 'intranet') {
      progress({ phase: 'intranet' });
      // 提交编号在第一次发送前生成，随待发队列一起落盘：回执丢了、重启后补发都用同一个编号，收件机据此认出是同一条，
      // 原样返回第一次的收据，不会存两份。用户再点一次「发送」是新的一条，编号不同。
      // 附图随正文进同一条（正文先按单条上限裁好，图片另算）；维护人电脑上的旧版收件机拒收大请求时，去掉图片再发一次，正文不丢。
      let inBody = fitIntranet({ ...body, submitId: newSubmitId() });
      if (imgs.length) inBody = { ...inBody, images: IMG.wireImages(imgs) };
      let r = await sendIntranet(inBody);
      let imagesDropped = false;
      if (!r.ok && !r.offline && imgs.length && /413|超过/.test(String(r.reason || ''))) {
        const { images: _drop, ...rest } = inBody;
        inBody = fitIntranet({ ...rest, text: rest.text + `\n\n（另附的 ${imgs.length} 张截图被维护人电脑上的旧版收件机拒收，未送达）` });
        imagesDropped = true;
        r = await sendIntranet(inBody);
      }
      const hkey = 's:' + inBody.submitId, hbase = { submitId: inBody.submitId, summary: firstLine(description), via: 'intranet' };
      if (r.ok) {
        logEvent({ via: 'intranet', id: r.id });
        recordHistory(hkey, { ...hbase, status: 'delivered', receiptId: r.id, deliveredAt: now(), reason: '' });
        return { ok: true, id: r.id, chars: b.chars, via: 'intranet', images: imagesDropped ? 0 : imgs.length, ...(imagesDropped ? { imagesDropped: true } : {}) };
      }
      logEvent({ via: 'intranet', error: r.reason });
      const queued = enqueue(inBody, r.reason);
      recordHistory(hkey, { ...hbase, status: queued ? 'queued' : 'failed', reason: r.reason });
      return { ok: false, via: 'intranet', queued: !!queued, images: imgs.length, reason: r.reason, savedTo: saveLocal(b.text), text: b.text };
    }
    if (!endpoint) return { ok: false, reason: '这个版本没有配置反馈地址', savedTo: saveLocal(b.text), text: b.text };
    const r = await post(body);
    const akey = 'a:' + now().toString(36) + Math.random().toString(36).slice(2, 6);
    if (r.ok) {
      recordHistory(akey, { summary: firstLine(description), via: 'aliyun', status: 'delivered', receiptId: r.id, deliveredAt: now(), reason: '' });
      return { ok: true, id: r.id, chars: b.chars };
    }
    recordHistory(akey, { summary: firstLine(description), via: 'aliyun', status: 'failed', reason: r.reason || '没发出去' });
    return { ok: false, reason: r.reason, savedTo: saveLocal(b.text), ...(r.blocked ? { blocked: true } : {}) };
  }

  // 审查 P1-1 纵深防御：带图的发送必须由界面明确告知「用户已勾选确认不含敏感信息」，否则不发（界面没勾时本来就发不出来）。
  const unconfirmed = () => ({ ok: false, code: 'images-unconfirmed', reason: '附了截图但还没确认不含敏感信息，没有发送；请勾选「我已检查截图」后再发' });

  // ---- 附图另送（2026-12-10）----
  // WeLink、复制兜底只能带文字，内源也可能传不上图：这些截图经内网收件机私下送到维护人电脑（与正文分开的一条），
  // 送不到就进待发队列自动补发。只带用户描述的前 500 字作对照，不附诊断包。
  async function deliverImagesSide(images, { label = '', description = '', contact = '' } = {}) {
    if (!images || !images.length) return null;
    if (!receiverAddress) return { ok: false, queued: false, reason: '这个版本没有维护人收件机，截图没法另外送达' };
    const i = bundleInfo();
    const desc = String(description || '').trim();
    const body = {
      text: `【一键反馈附图 ${images.length} 张】${label}\n\n${desc.slice(0, 500) || '（没有描述）'}`,
      summary: `附图 ${images.length} 张 · ${firstLine(desc) || label}`.slice(0, 200),
      version: String(i.version || ''), edition: String(i.edition || ''), platform: String(i.platform || ''), contact: String(contact || ''),
      ...(i.target ? { target: String(i.target) } : {}),
      images: IMG.wireImages(images), submitId: newSubmitId(),
    };
    const r = await sendIntranet(body);
    if (r.ok) { logEvent({ via: 'images-side', id: r.id, count: images.length }); return { ok: true, id: r.id }; }
    logEvent({ via: 'images-side', error: r.reason, count: images.length });
    const queued = enqueue(body, r.reason);
    return { ok: false, queued: !!queued, reason: r.reason };
  }

  // ---- WeLink（2026-11-21）----
  // 这次是否走 WeLink：配了 welink，且属于公司内用户（与 route() 判断内网一致）。
  async function welinkState() {
    if (!welink) return { ok: true, enabled: false };
    if (await route() !== 'intranet') return { ok: true, enabled: false };
    let cli = false;
    try { cli = !!welink.hasCli(); } catch { /* 当没装 */ }
    let mismatch = null;
    try { const m = cli && welink.accounts ? welink.accounts().mismatch : null; mismatch = m ? { client: m.client, cli: m.cli } : null; } catch { /* 读不到不提示 */ }
    return { ok: true, enabled: true, to: welink.to, cli, ...(mismatch ? { accountMismatch: mismatch } : {}) };
  }
  // WeLink 消息与本地兜底文件是同一份精简 Markdown；只有没发出去时才存到「下载」，发成功不再留文件。
  const compactFor = (description, contact, ctx = {}) => slim(description, contact, ctx).text;
  // 一键发送：用本机 welink-cli 以用户自己的身份私聊维护人；长的切成两段。发不出去时界面引导改用「复制并打开 WeLink」。
  async function sendWelink({ description = '', contact = '', kind = '', view = '', wantGroup = false, devMetrics = '', versionNote = '', images = [], imagesConfirmed = false, _receiptLabel = '', _skipHistoryOnFail = false } = {}) {
    if (!String(description).trim()) return { ok: false, reason: '请先写一句遇到了什么问题' };
    await mcpRead;
    if (!welink) return { ok: false, reason: '这个版本没有开 WeLink 反馈' };
    saveContact({ contact });
    const W = require('../core/hub-feedback-welink');
    const imgs = IMG.normalizeImages(images);
    if (imgs.length && imagesConfirmed !== true) return unconfirmed();
    const text = compactFor(description, contact, { kind, view, wantGroup, devMetrics, versionNote }) + IMG.sideNote(imgs.length);
    // 没发出去才存一份到「下载」，方便用户自己发；同一次只存一份。
    let saved;
    const saveOnce = () => (saved === undefined ? (saved = saveLocal(text)) : saved);
    const hkey = 'w:' + now().toString(36) + Math.random().toString(36).slice(2, 6);
    const hbase = { summary: firstLine(description), via: 'welink' };
    const recordFail = reason => { if (!_skipHistoryOnFail) recordHistory(hkey, { ...hbase, status: 'failed', reason }); };
    let hasCli = false;
    try { hasCli = !!welink.hasCli(); } catch { /* 当没装 */ }
    if (!hasCli) {
      recordFail('本机没装 welink-cli');
      return { ok: false, noCli: true, reason: '本机没装 welink-cli，没法自动发送', text, savedTo: _skipHistoryOnFail ? null : saveOnce() };
    }
    const selfSend = () => {
      recordFail(W.SELF_SEND_REASON);
      return { ok: false, selfSend: true, reason: W.SELF_SEND_REASON, text, savedTo: _skipHistoryOnFail ? null : saveOnce() };
    };
    // R32 换过工号：WeLink 桌面端是新账号、welink-cli 还登着旧账号时，发出去会被网关拒成「proxy failed」。
    // 先比一次两边的账号（只读两个本机小文件），对不上就直说原因，并给「重新登录」和复制兜底，不去白发。
    let accounts = null;
    try { accounts = welink.accounts ? welink.accounts() : null; } catch { accounts = null; }
    if (accounts && accounts.mismatch) {
      const m = accounts.mismatch;
      recordFail(m.text);
      logEvent({ via: 'welink', error: 'account-mismatch' });
      return { ok: false, accountMismatch: { client: m.client, cli: m.cli }, reason: `${m.text}，这条反馈发不出去（WeLink 会拒收）`, text, savedTo: _skipHistoryOnFail ? null : saveOnce() };
    }
    // 是不是维护人自己：以 WeLink 桌面端当前账号为准，每次现读（换号后不沿用旧结论）；读不到才问 CLI 的登录状态。
    // 问 CLI 时总预算 3 秒且查到一次就记住：CLI 排队或限流时不能把普通用户的发送拖慢（Codex 审：最坏可多等 90 秒）。
    const me = String((accounts && accounts.client && accounts.client.account) || '').trim().toLowerCase();
    if (me) { if (require('../core/company-assistant/welink-account').same(me, welink.to)) return selfSend(); }
    else try {
      if (selfUid === undefined) {
        const status = await Promise.race([
          welink.run(['auth', 'status'], { timeoutMs: 3000 }),
          new Promise(resolve => setTimeout(() => resolve(null), 3000).unref?.()),
        ]);
        const { uid } = status && status.code === 0 ? require('../core/company-assistant/welink').loginState(status.stdout) : {};
        if (uid) selfUid = uid.trim().toLowerCase();
      }
      if (selfUid && selfUid === String(welink.to).trim().toLowerCase()) return selfSend();
    } catch { /* 状态探测失败不影响普通用户发送 */ }
    const parts = W.chunks(text);
    for (let i = 0; i < parts.length; i++) {
      const body = (parts.length > 1 ? `（${i + 1}/${parts.length}）` : '') + parts[i];
      let reason = '';
      try {
        const r = await welink.run(['im', 'send-to-user', '--receiver', welink.to, '--text', body], { sendUser: welink.to, timeoutMs: 30000 });
        reason = W.sendReceiptError(r, welink.parseJson);
      } catch (error) { reason = (error && error.message) || '发送出错'; }
      if (reason) {
        logEvent({ via: 'welink', error: reason, part: i + 1, parts: parts.length });
        const nice = W.friendlySendError(reason);
        if (nice.selfSend) return selfSend();
        if (nice.clientDown) {
          recordFail('WeLink 客户端没打开或没登录');
          return { ok: false, clientDown: true, reason: (i ? `前 ${i} 段已发出；` : '') + nice.reason, text, savedTo: _skipHistoryOnFail ? null : saveOnce() };
        }
        if (nice.gateway) {
          recordFail('WeLink 拒收（proxy failed）');
          return { ok: false, gateway: true, reason: (i ? `前 ${i} 段已发出；` : '') + nice.reason, text, savedTo: _skipHistoryOnFail ? null : saveOnce() };
        }
        recordFail(reason);
        return { ok: false, reason: (i ? `前 ${i} 段已发出，第 ${i + 1} 段没发出去：` : '') + reason, text, savedTo: _skipHistoryOnFail ? null : saveOnce() };
      }
    }
    logEvent({ via: 'welink', sent: parts.length, ...( _receiptLabel ? { fallback: true } : {}) });
    recordHistory(hkey, { ...hbase, status: 'delivered', receiptId: _receiptLabel || 'WeLink', deliveredAt: now(), reason: '' });
    // 文字发出去了才另送截图（文字没发出去时用户会重试，截图跟着重试，不先送一份孤立的图）。
    const imagesSide = await deliverImagesSide(imgs, { label: 'WeLink 反馈', description, contact });
    return { ok: true, via: 'welink', parts: parts.length, to: welink.to, ...(imagesSide ? { images: imgs.length, imagesSide } : {}) };
  }
  // 复制并打开 WeLink：精简版写进剪贴板，再把 WeLink 桌面客户端打开（已开着就是切到前台）。用户自己搜维护人账号、粘贴发送。
  async function copyOpenWelink({ description = '', contact = '', kind = '', view = '', wantGroup = false, devMetrics = '', versionNote = '', images = [], imagesConfirmed = false } = {}) {
    if (!String(description).trim()) return { ok: false, reason: '请先写一句遇到了什么问题' };
    await mcpRead;
    if (!welink) return { ok: false, reason: '这个版本没有开 WeLink 反馈' };
    saveContact({ contact });
    const imgs = IMG.normalizeImages(images);
    if (imgs.length && imagesConfirmed !== true) return unconfirmed();
    const text = compactFor(description, contact, { kind, view, wantGroup, devMetrics, versionNote }) + IMG.sideNote(imgs.length);
    let copied = false;
    try { const c = await welink.writeClipboard(text); copied = !!(c && c.ok); } catch { /* 下面提示 */ }
    let opened = { ok: false, reason: '' };
    try { opened = (await welink.openDesktop()) || opened; } catch (error) { opened = { ok: false, reason: error.message }; }
    logEvent({ via: 'welink-copy', copied, opened: !!opened.ok, openVia: opened.via || null, openError: opened.ok ? null : (opened.reason || null) });
    recordHistory('c:' + now().toString(36) + Math.random().toString(36).slice(2, 6), { summary: firstLine(description), via: 'welink', status: copied ? 'delivered' : 'failed',
      receiptId: copied ? '已复制，待本人在 WeLink 发送' : '', reason: copied ? '' : '复制失败' });
    const imagesSide = copied ? await deliverImagesSide(imgs, { label: '复制到 WeLink 的反馈', description, contact }) : null;
    return { ok: copied, copied, opened: !!opened.ok, openReason: opened.reason || '', to: welink.to, text, ...(imagesSide ? { images: imgs.length, imagesSide } : {}), ...(copied ? {} : { savedTo: saveLocal(text) }) };
  }

  // ---- 内源 CodeHub Issue（2026-12-01；经审查加固：整次投递去重区分私聊详情 + uncertain 10 分钟保护 + 公开风险硬拦截 + 快照主机校验） ----
  const ISSUE_DEDUPE_MS = 30 * 1000;
  const ISSUE_UNCERTAIN_HOLD_MS = 10 * 60 * 1000;
  const issueDeliveries = new Map(); // deliveryKey -> { at, promise, result }
  const uncertainIssues = new Map(); // publicFingerprint -> { at, result }
  function pruneIssueDeliveries() {
    const t = now();
    for (const [k, v] of issueDeliveries.entries()) {
      if (!v.promise && t - v.at > ISSUE_DEDUPE_MS) issueDeliveries.delete(k);
    }
    for (const [k, v] of uncertainIssues.entries()) {
      if (t - v.at > ISSUE_UNCERTAIN_HOLD_MS) uncertainIssues.delete(k);
    }
  }
  function issueDeliveryKey(issue, opts = {}) {
    return crypto.createHash('sha256').update([
      issue.fingerprint || '',
      String(opts.description || ''),
      String(opts.welinkDescription || ''),
      String(opts.contact || ''),
      String(opts.clientSubmissionId || ''),
      String(opts.imageKey || ''),
    ].join('\0')).digest('hex').slice(0, 20);
  }
  function isAllowedSnapshotUrl(rawUrl) {
    if (!rawUrl) return false;
    try {
      const target = new URL(rawUrl);
      if (target.protocol !== 'https:') return false;
      const cfg = openxIssue && typeof openxIssue.getConfig === 'function' ? openxIssue.getConfig() : null;
      const base = (cfg && cfg.origin) || (openxIssue && typeof openxIssue.buildNewIssueUrl === 'function' ? openxIssue.buildNewIssueUrl() : '');
      if (!base) return false;
      return target.origin === new URL(base).origin;
    } catch { return false; }
  }

  function buildIssue({ title = '', description = '', category = '', includeErrors = false, kind = '', view = '', versionNote = '' } = {}) {
    return buildPublicIssue({
      info: bundleInfo(),
      title,
      description,
      category,
      includeErrors: !!includeErrors,
      logsDir,
      dataDir: path.dirname(logsDir),
      scenes: scenesOf({ kind, view, description }),
      ctx: { kind, view, versionNote },
      now: now(),
    });
  }

  async function issueState({ force = false } = {}) {
    if (!openxIssue) {
      return { ok: true, enabled: false, reachable: false, hasEdge: false, canDirectSubmit: false, reason: '当前版本未启用内源 Issue 反馈' };
    }
    try {
      const st = await openxIssue.state({ force: !!force });
      return { ok: true, ...st };
    } catch (error) {
      return { ok: true, enabled: true, reachable: false, hasEdge: false, canDirectSubmit: false, reason: (error && error.message) || '内源状态检测失败' };
    }
  }

  function previewIssue({ title = '', description = '', category = '', includeErrors = false, kind = '', view = '', versionNote = '' } = {}) {
    const built = buildIssue({ title, description, category, includeErrors, kind, view, versionNote });
    return { ok: true, ...built };
  }

  async function writeIssueClipboard(text) {
    const writer = (openxIssue && openxIssue.writeClipboard) || (welink && welink.writeClipboard);
    if (!writer) return false;
    try { const r = await writer(text); return !!(r && r.ok); } catch { return false; }
  }

  // 本机隐私安全统计（2026-12-01）：只记纯计数、中位耗时与严格白名单枚举结果，绝不存标题/正文/路径/账号/URL。
  const statsFile = path.join(dataDir, 'feedback-stats.json');
  const STATS_RECENT_MAX = 20;
  const ALLOWED_STAT_VIAS = new Set(['openx-issue', 'welink-fallback', 'openx-issue-copy']);
  const ALLOWED_STAT_CODES = new Set([
    'ok', 'edge-copy', 'edge-blank', 'mock', 'forbidden', 'needs-login', 'uncertain',
    'timeout', 'network', 'no-edge', 'bad-config', 'bad-input', 'api-error', 'edge-error',
    'submit-error', 'disabled', 'public-risk', 'copied-opened', 'copied-only', 'other',
  ]);
  const sanitizeStatVia = v => (ALLOWED_STAT_VIAS.has(String(v || '')) ? String(v) : 'openx-issue');
  const sanitizeStatCode = c => (ALLOWED_STAT_CODES.has(String(c || '')) ? String(c) : 'other');
  const EMPTY_STAT_COUNTS = {
    issueOk: 0,
    issueOkCopy: 0,
    issueOkBlank: 0,
    issueForbidden: 0,
    issueNeedsLogin: 0,
    issueUncertain: 0,
    issueWritePhaseInterrupted: 0,
    issueReadPhaseRecovered: 0,
    issueOtherFail: 0,
    scrubBlocked: 0,
    welinkFallbackOk: 0,
    welinkFallbackFail: 0,
    copyOpenIssue: 0,
  };
  function readIssueStatsRaw() {
    try {
      const raw = JSON.parse(fs.readFileSync(statsFile, 'utf8'));
      const counts = { ...EMPTY_STAT_COUNTS };
      if (raw && raw.counts && typeof raw.counts === 'object') {
        for (const k of Object.keys(EMPTY_STAT_COUNTS)) {
          const n = Number(raw.counts[k]);
          if (Number.isFinite(n) && n >= 0) counts[k] = Math.floor(n);
        }
      }
      const recentTookMs = Array.isArray(raw && raw.recentTookMs)
        ? raw.recentTookMs.map(Number).filter(n => Number.isFinite(n) && n >= 0 && n <= 600000).slice(-STATS_RECENT_MAX)
        : [];
      const last = raw && raw.lastOutcome && typeof raw.lastOutcome === 'object'
        ? {
          at: Number(raw.lastOutcome.at) || null,
          via: sanitizeStatVia(raw.lastOutcome.via),
          code: sanitizeStatCode(raw.lastOutcome.code),
          tookMs: raw.lastOutcome.tookMs != null && Number.isFinite(Number(raw.lastOutcome.tookMs))
            ? Math.max(0, Math.round(Number(raw.lastOutcome.tookMs)))
            : null,
        }
        : null;
      return { version: 1, updatedAt: Number(raw && raw.updatedAt) || null, counts, recentTookMs, lastOutcome: last };
    } catch {
      return { version: 1, updatedAt: null, counts: { ...EMPTY_STAT_COUNTS }, recentTookMs: [], lastOutcome: null };
    }
  }
  function medianOf(nums) {
    if (!Array.isArray(nums) || !nums.length) return null;
    const sorted = [...nums].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  }
  function issueStats() {
    const raw = readIssueStatsRaw();
    return { ok: true, ...raw, medianTookMs: medianOf(raw.recentTookMs) };
  }
  function recordIssueStat({ increments = {}, tookMs = null, outcome = null } = {}) {
    try {
      const st = readIssueStatsRaw();
      for (const [k, delta] of Object.entries(increments || {})) {
        if (Object.prototype.hasOwnProperty.call(st.counts, k)) {
          const n = Number(delta);
          if (Number.isFinite(n) && n > 0) st.counts[k] += Math.floor(n);
        }
      }
      if (tookMs != null && Number.isFinite(Number(tookMs)) && Number(tookMs) >= 0) {
        st.recentTookMs.push(Math.round(Number(tookMs)));
        if (st.recentTookMs.length > STATS_RECENT_MAX) st.recentTookMs = st.recentTookMs.slice(-STATS_RECENT_MAX);
      }
      if (outcome && typeof outcome === 'object') {
        st.lastOutcome = {
          at: now(),
          via: sanitizeStatVia(outcome.via),
          code: sanitizeStatCode(outcome.code),
          tookMs: outcome.tookMs != null && Number.isFinite(Number(outcome.tookMs))
            ? Math.max(0, Math.round(Number(outcome.tookMs)))
            : null,
        };
      }
      st.updatedAt = now();
      fs.mkdirSync(dataDir, { recursive: true });
      writeFileAtomic(fs, statsFile, JSON.stringify(st, null, 2) + '\n');
    } catch (error) {
      logger.warn?.('[hub-feedback] 记录本机反馈统计失败：', error.message);
    }
  }

  async function submitIssueOnce(issue, { description = '', kind = '', view = '', wantGroup = false, devMetrics = '', versionNote = '', autoFallbackWelink = true, contact = '', welinkDescription = '', forceRetryAfterUncertain = false, imgs = [], imageKey = '', onProgress: onIssueProgress = null }) {
    const issueClipboardText = `${issue.title}\n\n${issue.body}`;
    const emitIssueProgress = payload => {
      if (typeof onIssueProgress === 'function') {
        try { onIssueProgress(payload); } catch { /* 进度回传不影响提交 */ }
      }
    };
    let r;
    try {
      r = await openxIssue.submit({ title: issue.title, description: issue.body, labels: issue.labels, images: IMG.wireImages(imgs),
        fingerprint: issue.fingerprint + (imageKey ? ':' + imageKey : ''), forceRetryAfterUncertain: !!forceRetryAfterUncertain, onProgress: emitIssueProgress });
    } catch (error) {
      r = { ok: false, code: 'submit-error', reason: (error && error.message) || '内源提交出错' };
    }
    if (r && r.ok && r.iid) {
      logEvent({ via: 'openx-issue', iid: r.iid, category: issue.category, includeErrors: issue.includeErrors, deduplicated: !!r.deduplicated, tookMs: r.tookMs ?? null, readPhaseRetries: r.readPhaseRetries || 0 });
      if (!r.deduplicated) {
        recordIssueStat({
          increments: {
            issueOk: 1,
            ...(r.via === 'edge-copy' ? { issueOkCopy: 1 } : {}),
            ...(r.via === 'edge-blank' ? { issueOkBlank: 1 } : {}),
            ...(Number(r.readPhaseRetries) > 0 ? { issueReadPhaseRecovered: 1 } : {}),
          },
          tookMs: r.tookMs,
          outcome: { via: 'openx-issue', code: r.via || 'ok', tookMs: r.tookMs },
        });
      }
      recordHistory('i:' + r.iid, {
        summary: issue.title,
        via: 'openx-issue',
        status: 'delivered',
        receiptId: '#' + r.iid,
        issueIid: r.iid,
        issueUrl: r.webUrl || '',
        deliveredAt: now(),
        reason: '',
      });
      // 没能公开上传的截图（上传接口不可用、超时等）：私下送维护人，Issue 正文里已注明「私下送给维护人」。
      let imagesSide = null;
      let imagesUploaded = 0;
      if (imgs.length && !r.deduplicated) {
        const failedIdx = Array.isArray(r.imagesFailed) ? r.imagesFailed.filter(n => Number.isInteger(n) && n >= 0 && n < imgs.length) : imgs.map((_, k) => k);
        imagesUploaded = Math.max(0, Number(r.imagesUploaded) || 0);
        const rest = failedIdx.map(k => imgs[k]);
        if (rest.length) imagesSide = await deliverImagesSide(rest, { label: `内源 Issue #${r.iid}`, description, contact });
        logEvent({ via: 'openx-issue-images', iid: r.iid, uploaded: imagesUploaded, side: rest.length });
      }
      return {
        ok: true,
        via: 'openx-issue',
        ...(imgs.length ? { images: imgs.length, imagesUploaded, ...(imagesSide ? { imagesSide } : {}) } : {}),
        iid: r.iid,
        webUrl: r.webUrl || '',
        title: issue.title,
        category: issue.category,
        chars: issue.chars,
        deduplicated: !!r.deduplicated,
      };
    }

    const failReason = (r && r.reason) || '没能提交到公司内源 Issue';
    const failCode = (r && r.code) || 'api-error';
    const uncertain = !!(r && r.uncertain);
    const fallbackNewIssueUrl = (r && r.fallbackNewIssueUrl) || (openxIssue.buildNewIssueUrl ? openxIssue.buildNewIssueUrl({ title: issue.title }) : '');
    const issuesUrl = (openxIssue.issuesUrl || (openxIssue.config && openxIssue.config.issuesUrl)) || '';
    logEvent({ via: 'openx-issue', error: failReason, code: failCode, uncertain, writePhaseTracked: !!(r && r.writePhaseTracked), writePhaseEntered: !!(r && r.writePhaseEntered), tookMs: r?.tookMs ?? null });

    const failIncrements = {};
    if (!(r && (r.deduplicated || r.heldAfterUncertain))) {
      if (failCode === 'forbidden') failIncrements.issueForbidden = 1;
      else if (failCode === 'needs-login') failIncrements.issueNeedsLogin = 1;
      else if (uncertain) {
        failIncrements.issueUncertain = 1;
        if (r && r.writePhaseEntered) failIncrements.issueWritePhaseInterrupted = 1;
      } else {
        failIncrements.issueOtherFail = 1;
      }
    }

    // 自动兜底（回退 WeLink）：仅在内源确定未提交（非 uncertain）且本机 welink-cli 可用时尝试自动私聊维护人，避免反馈丢失。
    let welinkFallback = null;
    if (autoFallbackWelink !== false && !uncertain && welink) {
      let hasCli = false;
      try { hasCli = !!welink.hasCli(); } catch { hasCli = false; }
      if (hasCli) {
        emitIssueProgress({ stage: 'fallback-welink' });
        const wDesc = String(welinkDescription || '').trim() || description;
        const wContact = String(contact || '').trim() || defaultContact();
        try {
          welinkFallback = await sendWelink({
            description: wDesc,
            contact: wContact,
            kind,
            view,
            wantGroup,
            devMetrics,
            versionNote,
            images: IMG.wireImages(imgs),
            imagesConfirmed: true, // submitIssue 入口已校验过
            _receiptLabel: 'WeLink（内源回退）',
            _skipHistoryOnFail: true,
          });
        } catch (error) {
          welinkFallback = { ok: false, reason: (error && error.message) || 'WeLink 回退发送出错' };
        }
        if (welinkFallback && welinkFallback.ok) {
          failIncrements.welinkFallbackOk = 1;
          recordIssueStat({ increments: failIncrements, outcome: { via: 'welink-fallback', code: failCode, tookMs: r?.tookMs } });
          logEvent({ via: 'welink-fallback', from: 'openx-issue', issueCode: failCode, parts: welinkFallback.parts });
          return {
            ok: true,
            via: 'welink-fallback',
            fallbackFrom: 'openx-issue',
            issueCode: failCode,
            issueReason: failReason,
            fallbackNewIssueUrl,
            issuesUrl,
            to: welinkFallback.to,
            parts: welinkFallback.parts,
            ...(welinkFallback.imagesSide ? { images: imgs.length, imagesSide: welinkFallback.imagesSide } : {}),
            title: issue.title,
            text: issueClipboardText,
          };
        }
        failIncrements.welinkFallbackFail = 1;
      }
    }

    if (Object.keys(failIncrements).length) {
      recordIssueStat({ increments: failIncrements, outcome: { via: 'openx-issue', code: failCode, tookMs: r?.tookMs } });
    }
    const savedTo = saveLocal(issueClipboardText);
    const hkey = 'if:' + now().toString(36) + Math.random().toString(36).slice(2, 6);
    recordHistory(hkey, { summary: issue.title, via: 'openx-issue', status: 'failed', reason: failReason });
    return {
      ok: false,
      via: 'openx-issue',
      code: failCode,
      uncertain,
      needsLogin: !!(r && r.needsLogin),
      reason: failReason,
      fallbackNewIssueUrl,
      issuesUrl,
      title: issue.title,
      text: issueClipboardText,
      savedTo,
      ...(welinkFallback ? { welinkFallback } : {}),
    };
  }

  async function submitIssue(opts = {}) {
    const { title = '', description = '', category = '', includeErrors = false, kind = '', view = '', versionNote = '' } = opts;
    if (!String(description).trim()) return { ok: false, reason: '请先写一句遇到了什么问题' };
    if (!openxIssue) return { ok: false, code: 'disabled', reason: '这个版本没有开启内源 Issue 提交' };
    const issue = buildIssue({ title, description, category, includeErrors, kind, view, versionNote });
    const imgs = IMG.normalizeImages(opts.images);
    if (imgs.length && opts.imagesConfirmed !== true) return unconfirmed();
    const imageKey = imgs.map(x => x.sha).join(',');

    // 审查 P1-3 加固：公开级自查发现仍有敏感词/风险片段时硬拦截，绝不公开发布，引导用户修改或改发维护人 WeLink（不公开）。
    if (Array.isArray(issue.risks) && issue.risks.length) {
      const riskText = issue.risks.join('、');
      recordIssueStat({ increments: { scrubBlocked: 1 }, outcome: { via: 'openx-issue', code: 'public-risk', tookMs: 0 } });
      logEvent({ via: 'openx-issue', blocked: 'public-risk', risks: issue.risks });
      return {
        ok: false,
        via: 'openx-issue',
        code: 'public-risk',
        risks: issue.risks,
        reason: `内容包含不适合公开发布的信息（${riskText}），已阻止公开发布。请修改后再试，或直接改发维护人 WeLink（不公开）`,
      };
    }

    // 审查 Codex/Claude P1 加固：
    //   1) uncertain 保护按公开正文指纹保留 10 分钟，避免用户误重点击产生重复 Issue（只有显式 forceRetryAfterUncertain=true 才放行）；
    //   2) 普通并发合并与 30 秒成功去重按完整投递键（含私聊原文/联系方式），不吞掉公开正文相同但私聊详情不同的反馈。
    pruneIssueDeliveries();
    const forceRetry = !!opts.forceRetryAfterUncertain;
    if (issue.fingerprint && !forceRetry) {
      const held = uncertainIssues.get(issue.fingerprint);
      if (held && now() - held.at <= ISSUE_UNCERTAIN_HOLD_MS) {
        return { ...held.result, deduplicated: true, heldAfterUncertain: true };
      }
    }
    const key = issueDeliveryKey(issue, { ...opts, imageKey });
    const hit = key ? issueDeliveries.get(key) : null;
    if (hit) {
      if (hit.promise) {
        if (typeof opts.onProgress === 'function' && hit.listeners) hit.listeners.add(opts.onProgress);
        return hit.promise.then(res => ({ ...res, deduplicated: true }));
      }
      if (hit.result && hit.result.ok && now() - hit.at <= ISSUE_DEDUPE_MS) {
        return { ...hit.result, deduplicated: true };
      }
    }
    const listeners = new Set();
    if (typeof opts.onProgress === 'function') listeners.add(opts.onProgress);
    const fanoutProgress = p => {
      for (const fn of listeners) {
        try { fn(p); } catch { /* 进度回传不影响提交 */ }
      }
    };
    const entry = { at: now(), promise: null, result: null, listeners };
    const p = submitIssueOnce(issue, { ...opts, imgs, imageKey, onProgress: fanoutProgress }).then(res => {
      entry.promise = null;
      entry.listeners.clear();
      entry.result = res;
      entry.at = now();
      if (res && res.uncertain && issue.fingerprint) {
        uncertainIssues.set(issue.fingerprint, { at: now(), result: res });
      } else if (res && res.ok && issue.fingerprint) {
        uncertainIssues.delete(issue.fingerprint);
      }
      if (!res.ok && key) issueDeliveries.delete(key);
      return res;
    }, err => {
      entry.promise = null;
      entry.listeners.clear();
      if (key) issueDeliveries.delete(key);
      throw err;
    });
    entry.promise = p;
    if (key) issueDeliveries.set(key, entry);
    return p;
  }

  // 方案 B 兜底：复制简洁公开 Issue 文本并打开内源新建 Issue 网页；也支持直接用已清空表单的快照文本（回退 WeLink 后补提用）。
  async function copyOpenIssue({ title = '', description = '', category = '', includeErrors = false, kind = '', view = '', versionNote = '',
    snapshotText = '', snapshotTitle = '', snapshotUrl = '', images = [], imagesConfirmed = false, contact = '' } = {}) {
    const imgs = String(snapshotText || '').trim() ? [] : IMG.normalizeImages(images);
    if (imgs.length && imagesConfirmed !== true) return unconfirmed();
    if (!openxIssue) return { ok: false, reason: '这个版本没有开启内源 Issue 反馈' };
    let text = String(snapshotText || '');
    let issueTitle = String(snapshotTitle || '').trim();
    let url = isAllowedSnapshotUrl(String(snapshotUrl || '').trim()) ? String(snapshotUrl || '').trim() : '';
    if (!text.trim()) {
      if (!String(description).trim()) return { ok: false, reason: '请先写一句遇到了什么问题' };
      const issue = buildIssue({ title, description, category, includeErrors, kind, view, versionNote });
      if (Array.isArray(issue.risks) && issue.risks.length) {
        recordIssueStat({ increments: { scrubBlocked: 1 }, outcome: { via: 'openx-issue-copy', code: 'public-risk', tookMs: 0 } });
        return { ok: false, code: 'public-risk', risks: issue.risks, reason: `内容包含不适合公开发布的信息（${issue.risks.join('、')}），请修改后再试，或改发维护人 WeLink` };
      }
      issueTitle = issue.title;
      text = `${issue.title}\n\n${issue.body}` + (imgs.length ? `\n\n（另附 ${imgs.length} 张截图，已私下送给维护人；需要公开时可在网页里另外粘贴）` : '');
    } else {
      const snapRisks = publicLeakCheck(`${issueTitle}\n${text}`);
      if (snapRisks.length) {
        recordIssueStat({ increments: { scrubBlocked: 1 }, outcome: { via: 'openx-issue-copy', code: 'public-risk', tookMs: 0 } });
        return { ok: false, code: 'public-risk', risks: snapRisks, reason: `快照内容包含不适合公开发布的信息（${snapRisks.join('、')}），请修改后再试` };
      }
    }
    if (!url) url = openxIssue.buildNewIssueUrl ? openxIssue.buildNewIssueUrl({ title: issueTitle }) : '';
    const copied = await writeIssueClipboard(text);
    let opened = { ok: false, reason: '' };
    if (url && typeof openxIssue.openExternal === 'function') {
      try {
        const res = await openxIssue.openExternal(url);
        opened = typeof res === 'object' && res ? { ok: !!res.ok, reason: res.reason || '' } : { ok: res !== false, reason: '' };
      } catch (error) {
        opened = { ok: false, reason: (error && error.message) || '打不开浏览器' };
      }
    } else if (!url) {
      opened = { ok: false, reason: '缺少内源新建 Issue 页面地址' };
    }
    if (copied) {
      recordIssueStat({ increments: { copyOpenIssue: 1 }, outcome: { via: 'openx-issue-copy', code: opened.ok ? 'copied-opened' : 'copied-only', tookMs: 0 } });
    }
    logEvent({ via: 'openx-issue-copy', copied, opened: !!opened.ok, openError: opened.ok ? null : (opened.reason || null) });
    recordHistory('ic:' + now().toString(36) + Math.random().toString(36).slice(2, 6), {
      summary: issueTitle || firstLine(text),
      via: 'openx-issue',
      status: copied ? 'delivered' : 'failed',
      receiptId: copied ? '已复制，待本人在内源网页提交' : '',
      issueUrl: url,
      reason: copied ? '' : '复制失败',
    });
    const imagesSide = copied ? await deliverImagesSide(imgs, { label: '复制到内源网页的反馈', description, contact }) : null;
    return {
      ok: copied,
      copied,
      opened: !!opened.ok,
      openReason: opened.reason || '',
      ...(imagesSide ? { images: imgs.length, imagesSide } : {}),
      url,
      title: issueTitle || firstLine(text),
      text,
      ...(copied ? {} : { savedTo: saveLocal(text) }),
    };
  }

  return {
    preview, send, saveContact, route, flushOutbox, startRetry, stopRetry, outboxItems, diagnose, status, retryNow, mine, fixedInFor,
    welinkState, sendWelink, copyOpenWelink,
    issueState, previewIssue, submitIssue, copyOpenIssue, issueStats,
  };
}

function registerHubFeedbackIpc(ipcMain, service, { versionCheck = null } = {}) {
  // 一键反馈前先查版本（2026-12-16）：只读匿名版本索引；版本落后或检查失败时，界面带 versionGate，这里统一接到正文末尾。
  const { applyVersionNote: withNote } = require('../core/hub-feedback-version-check');
  ipcMain.handle('hub-feedback:version-check', async (_e, payload) => {
    if (!versionCheck) return { status: 'off' };
    try { return await versionCheck.check({ force: !!(payload && payload.force) }); }
    catch (e) { return { status: 'failed', current: '', latest: '', reason: (e && e.message) || '版本检查失败' }; }
  });
  ipcMain.handle('hub-feedback:preview', (_e, payload) => service.preview(withNote(payload)));
  ipcMain.handle('hub-feedback:route', async () => ({ ok: true, via: await service.route() }));
  ipcMain.handle('hub-feedback:status', () => service.status());
  ipcMain.handle('hub-feedback:mine', (_e, payload) => service.mine(payload || {}));
  ipcMain.handle('hub-feedback:retry', async () => { try { return await service.retryNow(); } catch (e) { return { ok: false, error: e.message }; } });
  ipcMain.handle('hub-feedback:welink-state', async () => { try { return await service.welinkState(); } catch (e) { return { ok: false, enabled: false, error: e.message }; } });
  ipcMain.handle('hub-feedback:welink-send', async (_e, payload) => { try { return await service.sendWelink(withNote(payload)); } catch (e) { return { ok: false, reason: e.message }; } });
  ipcMain.handle('hub-feedback:welink-copy-open', async (_e, payload) => { try { return await service.copyOpenWelink(withNote(payload)); } catch (e) { return { ok: false, reason: e.message }; } });
  ipcMain.handle('hub-feedback:issue-state', async (_e, payload) => { try { return await service.issueState(payload || {}); } catch (e) { return { ok: false, enabled: false, reachable: false, error: e.message }; } });
  ipcMain.handle('hub-feedback:issue-preview', (_e, payload) => { try { return service.previewIssue(withNote(payload)); } catch (e) { return { ok: false, reason: e.message }; } });
  ipcMain.handle('hub-feedback:issue-submit', async (e, payload) => { try { return await service.submitIssue({ ...withNote(payload), onProgress: p => { try { e.sender.send('hub-feedback:issue-progress', p); } catch {} } }); } catch (err) { return { ok: false, reason: err.message }; } });
  ipcMain.handle('hub-feedback:issue-copy-open', async (_e, payload) => { try { return await service.copyOpenIssue(withNote(payload)); } catch (e) { return { ok: false, reason: e.message }; } });
  ipcMain.handle('hub-feedback:issue-stats', () => { try { return service.issueStats(); } catch (e) { return { ok: false, error: e.message }; } });
  ipcMain.handle('hub-feedback:save-contact', (_e, payload) => service.saveContact(payload || {}));
  // 「截当前窗口」（2026-12-10）：截发起请求的那个窗口（界面先把反馈弹窗藏起来），长边缩到 1600 以内转 JPEG，界面再压一次。
  ipcMain.handle('hub-feedback:capture-window', async e => {
    try {
      const image = await e.sender.capturePage();
      if (!image || image.isEmpty()) return { ok: false, reason: '窗口还没画出来，稍后再试' };
      const { width, height } = image.getSize();
      const scaled = Math.max(width, height) > 1600 ? image.resize(width >= height ? { width: 1600, quality: 'good' } : { height: 1600, quality: 'good' }) : image;
      return { ok: true, data: scaled.toJPEG(85).toString('base64') };
    } catch (err) { return { ok: false, reason: (err && err.message) || '截图失败' }; }
  });
  ipcMain.handle('hub-feedback:send', (e, payload) => service.send({ ...withNote(payload), onProgress: p => { try { e.sender.send('hub-feedback:progress', p); } catch {} } }));
}

module.exports = { createHubFeedbackService, registerHubFeedbackIpc };
