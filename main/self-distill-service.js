'use strict';
// 蒸馏自己 · 主进程服务（2026-11-28）：取材 → 去敏 → 统计 → 模型提炼 → 存本机画像，并提供 IPC。
//   取材只读本机已有的 WeLink 长期档案（没建好时退回助理快照里最近 36 小时），不新增任何 WeLink 请求；只取本人消息，别人的只用时间戳。
//   后端按「设置 › 功能模型 › 蒸馏自己」：CodeAgent / Claude Code（含部门 key 等来源）/ 只统计；没选过有 CodeAgent 就用 CodeAgent（沿用助理的模型偏好）。
//   画像与审计只在本机 <dataDir>/self-distill/ 下；本人原话只在内存里做出口拦截，不落盘。
// 三方审查修复（2026-11-28 下午）：
//   并发——每次蒸馏有代次，删除让在途任务作废；写回前重读最新画像再合并（锁定条目、tags、apply 不被冲掉）。
//   出口——社区出口失败即关：原话索引不可用、检查出错一律 ok:false；检查的是最终显示 / 发送的文本。
//   取材——分批读档案、每个会话之间让出主线程；原话索引只在蒸馏后、画像变更后或过期时重建。
//   变更——保存、开关、删除、蒸馏完成都发 self-distill:changed，主进程订阅方（桌宠）用 onChanged 立即失效缓存。
const fs = require('node:fs');
const path = require('node:path');
const SD = require('../core/self-distill');
const D = require('../core/company-assistant/data');
const IDS = require('../core/self-distill/self-ids');
const WA = require('../core/company-assistant/welink-account');

const DAY = 86400000, ARCHIVE_DAYS = 100, SNAPSHOT_MS = 36 * 3600000, SNAPSHOT_KEEP_DAYS = 14, CORPUS_TTL = 6 * 3600000;
const BUBBLE_MAX = 40; // 社区气泡最长字数（与 renderer/community-scene.js 一致）
const yieldNow = () => new Promise(r => setImmediate(r));

// 主进程里订阅画像变更的回调（桌宠控制器等）。
const listeners = new Set();
function onChanged(fn) { if (typeof fn === 'function') listeners.add(fn); return () => listeners.delete(fn); }

function createSelfDistillService({ dataDir, getAssistant = () => null, sendToRenderer = () => {}, runModel = null, resolveBackend = null,
  findCommand = null, runFeature = null, companyOnly, now = Date.now, logger = console, home = null, interfaceRuntime = null, findTrustedCwd = null } = {}) {
  const store = SD.createStore({ dataDir, now });
  let running = false, epoch = 0, lastEmpty = null, backfill = null;
  const rejected = new Set(); // 本人点过「不是我」的候选（owner|账号），本进程内不再问
  // 0 条原因按账号记：换了账号不显示上一个账号的原因；发给界面时去掉账号字段。
  const emptyView = e => { const { owner: _o, base: _b, ...rest } = e || {}; return rest; };
  let corpus = null, building = null; // corpus：{ owner, at, index, names }，只在内存
  const assistant = () => { try { return getAssistant() || null; } catch { return null; } };
  const emit = ev => { try { sendToRenderer('self-distill:progress', ev); } catch { /* 窗口没开 */ } };
  const changed = why => {
    try { sendToRenderer('self-distill:changed', { why }); } catch { /* 窗口没开 */ }
    for (const fn of listeners) { try { fn({ why }); } catch { /* 订阅方自己的错不影响这里 */ } }
  };

  // 账号与分身一致：快照里确认过的登录优先，其次长期档案记下的账号。
  function owner() {
    const a = assistant(); if (!a) return null;
    try { const snap = a.snapshot?.(); if (snap?.login?.ok && snap.login.uid) return String(snap.login.uid); } catch { /* 没有快照 */ }
    try { return a.archive?.owner?.() || null; } catch { return null; }
  }
  function archiveReady(o) {
    const a = assistant();
    try { const st = a?.archive?.status?.(o); return !!(st && st.available && st.messages > 0); } catch { return false; }
  }

  // ---- 后端 ----
  function backend() {
    const choice = require('../core/feature-agent-choice');
    let sel = null;
    if (resolveBackend) sel = resolveBackend();
    else try { sel = choice.resolve(dataDir, 'distill').selected; } catch { sel = null; }
    if (sel?.kind === choice.STATS_ONLY) return { kind: 'stats-only', model: '', label: '只统计（不调模型）', statsOnly: true };
    let run = null;
    if (sel?.kind === 'codeagent') run = sel;
    else if (sel?.kind === 'codeagent-lite') run = { ...sel, kind: 'codeagent' }; // 单次调用没有常驻会话，Lite 与 CodeAgent 同一条线
    else if (sel?.kind === choice.GATEWAY) run = { kind: 'claude', source: 'gateway', model: sel.model || '' };
    else if (sel?.kind === 'claude' && sel.source) run = sel;
    if (!run && !sel) {
      let has = false;
      try { has = !!(findCommand || require('../core/community-setup').findCommand)('codeagent'); } catch { has = false; }
      if (has) run = { kind: 'codeagent', model: '' };
    }
    // 本机没有 CodeAgent，但接口方式可用（如只配了部门 API 网关密钥）：直接走接口，不判成「没找到可用的模型后端」。
    if (!run && !sel && interfacePlan()) return { kind: 'interface', model: '', label: '公司模型接口', run: { kind: 'interface', model: '' } };
    if (!run) return { kind: 'stats-only', model: '', label: '只统计（没找到可用的模型后端）', none: true };
    // 默认 CodeAgent、没单独指定模型：沿用助理设置的模型与供应商（和设置页「CodeAgent · 助理模型与供应商」一致）。
    if (run.kind === 'codeagent' && !run.model) {
      try {
        const pref = require('../core/codeagent-assistant-route').preference(dataDir);
        if (pref?.model) run = { ...run, model: pref.model, ...require('../core/codeagent-model-choice').routeFields(pref) };
      } catch { /* 没有助理偏好就用 CLI 默认模型 */ }
    }
    const label = run.source === 'gateway' ? '部门 API key' : run.kind === 'codeagent' ? 'CodeAgent' : 'Claude Code';
    // pinned：本人在「设置 › 功能模型 › 蒸馏自己」里亲手选了模型。亲手选的不擅自换（Issue #48 复审 P1），只在界面给「改用默认模型重试」。
    return { kind: sel?.kind || run.kind, model: run.model || '', label: run.model ? `${label} · ${run.model}` : label, run, pinned: !!sel?.model };
  }
  // 接口优先（2026-12-05，core/interface-first.js）：规则与样本已在提问里拼好，先经本机公司模型接口单轮作答，
  // 不起命令行进程；没注入运行时、「方式」不是接口或接口不可用时走原来的一问一答（含沿用模型失败后的默认模型重试）。
  // Issue #923（v5.6.300）：v5.6.234 接口优先后，「改用默认模型重试」只改了命令行那条路的参数，接口路照旧用原模型、
  // 接口报登录失效 / 不可降级时直接抛错，默认模型一次都没被调用。现在：
  //   b.skipInterface（本人点「改用默认模型重试」）→ 这一次不走接口，直接 CodeAgent 默认模型；
  //   接口不可降级的失败（模型没开通等）、没手动锁定「接口」、后端是 CodeAgent → 同一次自动改用 CodeAgent 默认模型再试；
  //   登录失效不换路（两条路是同一个登录，换了也失败），由界面给「重新登录 CodeAgent」。
  //   b.route 记下最后走的是哪条路、哪个模型，失败横幅原样显示。
  async function callModel(b, prompt) {
    if (runModel) return runModel(prompt, b);
    // 复审 r1 P2-1：记下这次是不是已经在用 CodeAgent 默认模型（没选模型），失败后不再给「改用默认模型重试」。
    const viaCli = () => { b.route = `CodeAgent · ${b.run?.model || '默认模型'}`; b.usedDefault = !b.run?.model; return callModelLegacy(b, prompt); };
    if (b.skipInterface) return viaCli();
    const plan = interfacePlan();
    let viaLegacy = false;
    // 复审 r1 P1-2：部门密钥走的「API 网关」和公司模型接口分开写，网关鉴权失败不引导去登录 CodeAgent。
    const gateway = plan?.source === 'gateway', way = gateway ? 'API 网关' : '公司模型接口';
    if (plan) { b.route = `${way}${plan.model ? ` · ${plan.model}` : ''}`; b.routeSource = gateway ? 'gateway' : 'company'; }
    try {
      return await require('../core/interface-first').interfaceFirst({
        feature: 'distill', prompt, timeoutMs: 180000, runtime: interfaceRuntime,
        legacyLabel: b.label || 'CodeAgent', legacy: () => { viaLegacy = true; return viaCli(); },
        onFallback: note => emit({ step: 'model', text: note.text }),
        wrap: (text, info) => { Object.assign(b, { label: info.model ? `${way} · ${info.model}` : way, model: info.model || b.model }); return text; },
      });
    } catch (e) {
      if (!viaLegacy && gateway && e && typeof e === 'object') e.gateway = true;
      const stop = viaLegacy || !e?.noFallback || e.kind === 'auth' || e.kind === 'aborted' || e.aborted || plan?.manual || b.run?.kind !== 'codeagent';
      if (stop) throw e;
      emit({ step: 'model', text: `${way}没调通（${SD.failDetail(e)}），改用 CodeAgent 默认模型再试一次` });
      const from = plan?.model || b.model || '';
      Object.assign(b, { run: { kind: 'codeagent', model: '' }, pinned: true, skipInterface: true });
      try {
        const text = await viaCli();
        Object.assign(b, { fellBackFrom: from, fellBackReason: SD.failDetail(e), model: '', label: 'CodeAgent · 默认模型' });
        return text;
      } catch (e2) { throw Object.assign(e2 instanceof Error ? e2 : new Error(String(e2)), { firstError: e }); }
    }
  }
  function interfacePlan() {
    let rt = null;
    try { rt = typeof interfaceRuntime === 'function' ? interfaceRuntime() : interfaceRuntime; } catch { rt = null; }
    if (!rt || typeof rt.resolveRuntime !== 'function') return null;
    try { const plan = rt.resolveRuntime('distill', { dataDir }); return plan?.mode === 'interface' ? plan : null; } catch { return null; }
  }
  async function callModelLegacy(b, prompt) {
    if (b.run?.kind === 'interface') throw new Error('公司模型接口这次没调通，本机也没有 CodeAgent 可以兜底；请稍后重试，或到启动中心左下「连接管理」检查密钥');
    // 公司版只放行 CodeAgent（原来不分后端一律拦，黄区点「蒸馏自己」秒回 model-failed）。companyOnly 只给测试注入。
    require('../core/company-ai-policy').assertFeatureKindAllowed(b.run?.kind, companyOnly);
    const invoke = (run, cwd) => (runFeature || require('../core/feature-agent-run').run)(run, prompt, { dataDir, timeoutMs: 300000, crew: true, ...(cwd ? { cwd } : {}) });
    // Issue #923：被公司外部模型管控拦下（按启动目录判定）时，和分身一样换到本人在主页开过 CodeAgent 的公司代码仓库再试一次
    // （core/avatar/trusted-cwd.js；crew 已关闭全部工具，只读不改仓）。换过就沿用，后面的默认模型重试也在那里跑。
    let trustedCwd = '';
    const call = async run => {
      try { return await invoke(run, trustedCwd); } catch (e) {
        if (trustedCwd || !findTrustedCwd || require('../core/avatar/trusted-cwd').dirPolicyKind(e) !== 'external') throw e;
        try { trustedCwd = (await findTrustedCwd()) || ''; } catch { trustedCwd = ''; }
        if (!trustedCwd) throw e;
        emit({ step: 'model', text: '部门管控了外部模型，改在公司代码仓库目录里再试一次' });
        return invoke(run, trustedCwd);
      }
    };
    try { return await call(b.run); }
    catch (e) {
      // Issue #48：没亲手选模型时沿用助理的模型（如 GLM-5.3-CodeAgent-Auto · w3），这条线路没开通或调不通时整次蒸馏直接失败。
      // 沿用来的线路失败（不是超时、取消）就用 CLI 当前默认模型再试一次，两次都不通才算失败；本人亲手选的模型不自动换。
      // An inherited CodeAgent route that fails (not timeout/abort) is retried once with the CLI default; a user-pinned model is never swapped.
      if (b.pinned || b.run?.kind !== 'codeagent' || !(b.run.model || b.run.codeagentModelProvider) || e?.timedOut || e?.aborted || /已取消/.test(String(e?.message || ''))) throw e;
      emit({ step: 'model', text: `${b.label || 'CodeAgent'} 没调通，改用 CodeAgent 默认模型再试一次` });
      try {
        const text = await call({ kind: 'codeagent', model: '' });
        Object.assign(b, { fellBackFrom: b.model || b.run.model || '', fellBackReason: SD.failDetail(e), model: '', label: 'CodeAgent · 默认模型' });
        return text;
      } catch (e2) { throw Object.assign(e2 instanceof Error ? e2 : new Error(String(e2)), { firstError: e }); }
    }
  }

  // ---- 取材 ----
  // 人名名单：长期档案的通讯录缓存、会话名、快照里的发送人、助理的姓名缓存（names-*.json）。只在内存里用。
  // 只排除账号标识（等于某个账号、带数字或 @）；已解析的英文姓名照样保留（审查 P1）。
  function namesFrom(a, idx, snap) {
    const out = new Set(), accounts = new Set();
    for (const [acc, n] of Object.entries(idx?.names || {})) { accounts.add(acc); out.add(n); }
    for (const [acc, meta] of Object.entries(idx?.convs || {})) { accounts.add(acc); if (meta && !meta.group && meta.name) out.add(meta.name); }
    for (const c of snap?.conversations || []) { if (c.id) accounts.add(String(c.id)); if (!c.group && c.name) out.add(c.name); }
    for (const list of Object.values(snap?.messages || {})) for (const m of list || []) { if (m.account) accounts.add(String(m.account)); if (!m.mine && m.sender) out.add(m.sender); }
    try {
      for (const f of fs.readdirSync(a.dir).filter(f => /^names-[0-9a-f]{64}\.json$/.test(f))) {
        const c = JSON.parse(fs.readFileSync(path.join(a.dir, f), 'utf8'));
        for (const [acc, e] of Object.entries(c.entries || {})) { accounts.add(acc); if (e && e.name) out.add(e.name); }
      }
    } catch { /* 没有姓名缓存 */ }
    return [...out].map(s => String(s).trim()).filter(s => s.length >= 2 && !accounts.has(s) && !/[\d@]/.test(s));
  }
  // 分会话读档案，每个会话之间让出主线程（100 天档案几百万字，一次同步读完会卡界面）。
  async function collect(o) {
    const a = assistant();
    // Issue #135：档案里的「是不是本人」是存档那一刻判的（r.m）；当时身份没认出、或工号换了写法（00200002 / x00200002），标记就一直是错的。
    // 读的时候按当前账号再认一遍（和快照的 markSelf 同一口径：登录 UID、桌面端同一工号的另一种写法、手机里加过的号）。只会补认，不把已认的改掉；
    // 档案本身按账号分目录（loadIndex 校验 owner），别的账号的档案读不到，「只认同一账号」的底线不变。
    // Issue #171（第 2 轮按审查收紧）：分两档认。第一档就是上面的旧口径；只有第一档一条都没认出时，才用第二档（当前账号的更多写法 +
    // 本机记下的同一个人的另一个账号，见 core/self-distill/self-ids.js）。已经认得出本人的用户，结果与改动前逐条一致。
    // 内存：首遍只留本人（任一档命中）的正文，别人的消息只记时间、会话和账号形状统计。
    const ids = selfIdsOf(a, o), wide2 = localIdsOf(a, o), isMe = account => !!account && D.isSelfAccount(account, ids);
    // 按发送人缓存判定结果（几万行档案里发送人只有几百个，免得逐行重算拖住主进程）。
    const memo = new Map(), judge = account => {
      const k = String(account ?? '');
      let v = memo.get(k);
      if (!v) { const one = isMe(account); v = { one, two: one || IDS.isSelf(account, wide2) }; if (memo.size < 50000) memo.set(k, v); }
      return v;
    };
    let snap = null; try { snap = a?.snapshot?.() || null; } catch { snap = null; }
    const tally = () => {
      // Issue #529：私聊非对方发言只做脱敏统计、写进诊断行，不参与认本人。
      const list = [], shapes = IDS.shapeCounter(), priv = IDS.privateSenders();
      let hit1 = false;
      return {
        list, shapes, priv, get hit1() { return hit1; },
        add(at, c, g, acc, m, t, ct) {
          const j = judge(acc), h1 = !!(m || j.one), h2 = h1 || j.two;
          if (h1) hit1 = true;
          shapes.add({ a: acc, c, g });
          if (!h2) priv.add({ c, g, a: acc, t, ct });
          list.push(h2 ? { at, c, g, h1, h2, t, ct } : { at, c, g });
        },
      };
    };
    // 第一档有命中就只用第一档；否则用第二档。仍是 0 条：留一行脱敏统计（发送人账号形状），给诊断提示用；不含原值。
    const finish = (tl, extra) => {
      const key = tl.hit1 ? 'h1' : 'h2';
      const rows = tl.list.map(r => (r[key] ? { at: r.at, c: r.c, g: r.g, m: 1, t: r.t, ct: r.ct } : { at: r.at, c: r.c, g: r.g }));
      const none = !rows.some(r => r.m);
      const diag = none ? `${tl.shapes.line(wide2)}；${tl.priv.line(wide2)}` : '';
      // Issue #529：0 条时把私聊里最像本人的账号列成候选（只在内存、只给本机界面），由本人一键确认。
      return { ...extra, rows, diag, ...(none ? { cands: tl.priv.candidates(wide2).filter(c => !rejected.has(`${o}|${c.account.toLowerCase()}`)), privTotal: tl.priv.total() } : {}) };
    };
    if (archiveReady(o)) {
      const idx = a.archive.loadIndex(o), since = now() - ARCHIVE_DAYS * DAY, tl = tally();
      let failed = 0;
      for (const [convId, meta] of Object.entries(idx.convs || {})) {
        let list = [];
        try { list = a.archive.read(o, convId, { since }); } catch { list = []; failed += 1; }
        for (const r of list) tl.add(r.at, convId, meta?.group ? 1 : 0, r.a, r.m, r.t, r.ct);
        list = null;
        await yieldNow();
      }
      return finish(tl, { kind: 'archive', failed, names: namesFrom(a, idx, snap) });
    }
    // 档案没建好：读助理留在本机的快照。原来只读当天那一份，早上还没取数、或今天登录过期没写出快照，就一条也拿不到（同事反馈「0 条」）。
    // 改为把本机保留的各天快照（≤14 天，只认同一账号）合起来、按消息去重：先取最近 36 小时；旧口径一条本人消息都没有时自动放宽到全部保留天数
    // （放宽与否只看旧口径，和改动前一致；第二档在选定的范围里再认）。
    const snaps = snapshotsOf(a, o, snap);
    const gather = since => {
      const tl = tally(), seen = new Set();
      for (const sp of snaps) for (const conv of sp.conversations || []) for (const m of (sp.messages || {})[conv.id] || []) {
        if (!m || (m.at || 0) < since) continue;
        const key = `${conv.id}|${m.key || m.sourceId || `${m.at}|${m.text || ''}`}`;
        if (seen.has(key)) continue;
        seen.add(key);
        tl.add(m.at || 0, conv.id, conv.group ? 1 : 0, m.account, m.mine, m.text || '', m.contentType || '');
      }
      return tl;
    };
    let wide = false, tl = gather(now() - SNAPSHOT_MS);
    if (!tl.hit1 && snaps.length) { const all = gather(now() - SNAPSHOT_KEEP_DAYS * DAY); if (all.list.length > tl.list.length) { tl = all; wide = true; } }
    return { ...finish(tl, {}), kind: 'snapshot', wide, snapshots: snaps.length, names: namesFrom(a, null, snaps[0] || snap) };
  }
  // 本人的几个账号：助理有 selfAccounts（登录 UID + 同一工号的其他写法 + 手机设置里加的号）就用它，没有就只用当前账号。（旧口径，原样保留）
  function selfIdsOf(a, o) {
    try { if (typeof a?.selfAccounts === 'function') { const ids = a.selfAccounts(o); if (Array.isArray(ids) && ids.length) return ids; } } catch { /* 读不到就只用当前账号 */ }
    return D.selfIdList([o]);
  }
  // 第二档：当前账号的更多写法 + 本机记下的同一个人的另一个账号（命令行登录、本人那份通讯录缓存）。
  function localIdsOf(a, o) {
    try { return IDS.localSelfIds({ owner: o, assistantDir: a?.dir || '', ...(home != null ? { home } : {}) }); } catch { return { owner: IDS.valid(o) ? String(o).trim() : '', extra: [] }; }
  }
  // 本机保留的快照（新到旧），只要同一账号的；助理没有按天列快照的接口时只用当天那一份。
  function snapshotsOf(a, o, today) {
    const out = [];
    let days = [];
    try { days = typeof a?.snapshotDays === 'function' ? a.snapshotDays() || [] : []; } catch { days = []; }
    // 只有「助理没有按天列快照的接口、只拿得到当天一份」时按旧逻辑放行；多天合读必须是同一账号，没写账号的快照一律跳过（不把别的账号的消息读进来）。
    if (!days.length) return today && (!today.login?.uid || String(today.login.uid) === String(o)) ? [today] : [];
    for (const d of days) { let sp = null; try { sp = a.snapshot(d); } catch { sp = null; } if (sp?.login?.uid && String(sp.login.uid) === String(o)) out.push(sp); }
    return out;
  }
  // 一条本人消息都没取到时，查清是哪一环断了，给一句人话和下一步按钮（不再只显示「0 条」）。
  //   login：WeLink 登录失效（令牌过期、被挤下线）；no-data：这台电脑还没取过消息；identity：取到了消息但认不出哪些是本人发的；
  //   quiet：取到的时间范围里本人没发过言，建长期档案可扩大到近 100 天。
  function diagnoseEmpty(o, got) {
    const a = assistant();
    let auth = null; try { auth = a?.auth?.status?.() || null; } catch { auth = null; }
    let snap = null; try { snap = a?.snapshot?.() || null; } catch { snap = null; }
    let arch = null; try { arch = a?.archive?.status?.(o) || null; } catch { arch = null; }
    const archiveJob = arch?.job || backfill;
    const archiveOn = !!a?.archive?.start && !(arch && arch.enabled === false);
    const total = got.rows.length;
    // 只认明确的失效：已登出 / 要扫码 / 账号不一致 / 令牌过期。「unknown」多是令牌 30 分钟到期、下一条命令会自动续，不算失效（旧版曾误判）。
    const loginLost = !!(auth && (['signed-out', 'needs-scan', 'account-mismatch'].includes(auth.state) || (auth.login?.ok === false && auth.login.reason === 'expired')))
      || (!!snap?.login && snap.login.ok === false && auth?.state !== 'online' && auth?.state !== 'unknown');
    const fetch = label => ({ op: 'sd-fetch', label });
    const widen = !archiveJob && archiveOn ? { op: 'sd-archive', label: '扩大到近 100 天（补建长期档案，约 1 小时）' } : null;
    if (loginLost) return { code: 'login', text: 'WeLink 登录已失效（令牌过期或在别处登录被挤下线），所以一条消息也没取到。重新登录后点「已登录，重新取数」。', actions: [{ op: 'scan', label: '重新登录 WeLink' }, fetch('已登录，重新取数')] };
    // 一条消息都没有、Hub 又确认不了登录（自动续期没成功、状态查不出来）：同事反馈的「0 条」多是这种，手动重新登录后就恢复。
    if (!total && auth && auth.state !== 'online') return { code: 'login', text: `Hub 暂时确认不了你的 WeLink 登录${auth.error ? `（${String(auth.error).slice(0, 60)}）` : ''}，所以一条消息也没取到。先重新登录 WeLink，再点「已登录，重新取数」。`, actions: [{ op: 'scan', label: '重新登录 WeLink' }, fetch('已登录，重新取数')] };
    // 当天快照没写账号（WeLink 这次没返回本人账号）：为防读到别的账号，这份不读，只数一下有多少条，提示重新取数。
    const unowned = snap && !snap.login?.uid ? Object.values(snap.messages || {}).reduce((n, l) => n + (Array.isArray(l) ? l.length : 0), 0) : 0;
    if (!total && unowned) return { code: 'identity', text: `取到 ${unowned} 条消息，但 WeLink 这次没返回你的账号，认不出哪些是你发的。`, actions: [fetch('重新取数并重试')] };
    if (!total && got.kind === 'snapshot' && !got.snapshots) return { code: 'no-data', text: '这台电脑还没从 WeLink 取过你的消息（助理还没取数，长期档案也还没建），所以是 0 条。', actions: [fetch('立即取数并重试'), ...(widen ? [widen] : [])] };
    // 当天快照不存在（早上还没取数）不等于认不出本人：只有真拿到了当天快照、且它没带账号或标了缺身份，才这样提示。
    const identityMissing = !!snap && (!snap.login?.uid || !!snap.scope?.identityMissing);
    if (total && identityMissing) return { code: 'identity', text: `取到 ${total} 条消息，但 WeLink 这次没返回你的账号，认不出哪些是你发的。`, actions: [fetch('重新取数并重试')] };
    const span = got.kind === 'archive' ? '长期档案近 100 天' : got.wide ? `本机保留的近 ${SNAPSHOT_KEEP_DAYS} 天快照` : '最近 36 小时';
    const tail = archiveJob ? '长期档案正在补建，建好后会自动重新蒸馏。' : got.kind === 'archive' ? '' : '助理快照只覆盖最近几天的活跃会话；建好长期档案能读到近 100 天。';
    return { code: 'quiet', text: `${span}里取到 ${total} 条消息，其中没有你自己发的。${tail}`, actions: [...(widen && got.kind !== 'archive' ? [widen] : []), fetch('重新取数并重试')] };
  }

  // Issue #529：本人发言挂在号码完全不同的账号上时，写法规则永远认不出。取到了消息、登录也正常（原因是 quiet / identity），
  // 且私聊里有「非对方、发文字」的候选账号：改成就地问「这个账号是你吗」，附本机样本，本人点「是我」才算数（不自动认，守住宁可认不出）。
  const identityText = (c, total) => `在你 ${total} 个私聊里，有 ${c.convs} 个出现了账号 ${c.account} 在说话（不是对方）。这是你本人吗？确认后按这个账号认你的消息，并自动重新蒸馏。`;
  function withCandidates(e, got) {
    const cands = Array.isArray(got?.cands) ? got.cands : [];
    if (!cands.length || !got.rows.length || !['quiet', 'identity'].includes(e.code)) return e;
    const base = { code: e.code, text: e.text, actions: e.actions };
    return { ...e, base, code: 'identity-confirm', text: identityText(cands[0], got.privTotal || 0), candidates: cands, privTotal: got.privTotal || 0, actions: [] };
  }
  function pendingCandidate(o, account) {
    const e = lastEmpty && lastEmpty.owner === o ? lastEmpty : null;
    return e && Array.isArray(e.candidates) ? e.candidates.find(c => c.account === String(account ?? '')) || null : null;
  }
  // 「是我」：写进已有的「本人额外账号」（助理设置 phone.extraIds，绑定当前登录账号；助理、分身、蒸馏同时生效），然后自动重蒸。
  async function confirmSelf({ account, expectedOwner } = {}) {
    const o = need();
    assertExpectedOwner(o, expectedOwner);
    const c = pendingCandidate(o, account);
    if (!c) throw new Error('只能确认这次列出的候选账号，请重新蒸馏一次');
    const digits = /^[A-Za-z]?(\d{8})$/.exec(c.account)?.[1];
    const a = assistant();
    if (!digits || typeof a?.setSettings !== 'function') throw new Error('这个版本的助理不能保存额外账号，请到「助理 › 手机」里手动添加');
    // 复审 r1 P1-1：额外账号同时是手机遥控命令和助理/分身的本人授权清单，只记在「已确认在线的当前账号」名下。
    // 写之前先核对当前在线账号就是这次取数的属主：没在线、对不上一律不写（否则会改写别人名下的额外账号，或存成全机共用的无主账号）。
    const uid = signedInUid(a);
    if (!uid || !WA.same(uid, o)) {
      store.audit(o, { op: 'confirm-self-blocked', reason: uid ? 'account-mismatch' : 'not-online' });
      throw new Error(uid ? 'WeLink 当前登录的账号和这次取数的账号对不上，没有保存：请用本人账号重新登录 WeLink 后再点「蒸馏自己」'
        : 'WeLink 现在没确认登录，没有保存（额外账号只能记在已登录的本人名下）：请先在「助理」页登录 WeLink，再点「是我」');
    }
    let cur = [];
    try { cur = D.ownExtraIds(a.settings?.() || {}, o); } catch { cur = []; }
    a.setSettings({ phone: { extraIds: [...new Set([...cur, digits])] } });
    // 存完当场核对是否生效（额外账号只算给当前已确认登录的 WeLink 账号）：不生效就给一句原因，不让本人被反复问「是你吗」。
    if (typeof a.selfAccounts === 'function') {
      let ids = [];
      try { ids = a.selfAccounts(o) || []; } catch { ids = []; }
      if (!D.isSelfAccount(c.account, D.selfIdList(ids))) {
        store.audit(o, { op: 'confirm-self-not-applied' });
        throw new Error('已记下这个账号，但 WeLink 当前登录的账号和取数的账号对不上，暂时没生效：请重新登录 WeLink 后再点「蒸馏自己」');
      }
    }
    store.audit(o, { op: 'confirm-self', convs: c.convs });
    lastEmpty = null;
    changed('confirm-self');
    return run({});
  }
  // 当前已确认在线的 WeLink 账号：有 currentUid 用它（只认在线且登录成功），否则看登录状态；都拿不到就当没在线（返回空串），一律不写。
  function signedInUid(a) {
    try { if (typeof a.currentUid === 'function') return String(a.currentUid() || ''); } catch { return ''; }
    let st = null;
    try { st = a.auth?.status?.() || null; } catch { return ''; }
    if (!st) return '';
    return st.state === 'online' && st.login?.ok === true && st.login.uid ? String(st.login.uid) : '';
  }
  // 「不是我」：换下一个候选；都不是就回到原来的说明，不写任何设置。
  function rejectSelf({ account, expectedOwner } = {}) {
    const o = need();
    assertExpectedOwner(o, expectedOwner);
    const c = pendingCandidate(o, account);
    if (!c) return { ok: true, empty: lastEmpty ? emptyView(lastEmpty) : null };
    rejected.add(`${o}|${c.account.toLowerCase()}`);
    store.audit(o, { op: 'reject-self', convs: c.convs });
    const rest = lastEmpty.candidates.filter(x => x !== c);
    lastEmpty = rest.length ? { ...lastEmpty, candidates: rest, text: identityText(rest[0], lastEmpty.privTotal) }
      : (({ candidates: _c, privTotal: _p, base, ...e }) => ({ ...e, ...base }))(lastEmpty);
    return { ok: true, empty: emptyView(lastEmpty) };
  }

  // ---- 对外 ----
  function status() {
    const o = owner(), p = o ? store.read(o) : null, b = backend();
    let job = null;
    if (o) try { job = assistant()?.archive?.status?.(o)?.job || null; } catch { job = null; }
    return { ok: true, owner: o || '', enabled: !!p, portrait: p, archiveReady: o ? archiveReady(o) : false, backendLabel: b.label, backendOk: !b.none, running,
      empty: lastEmpty && o && lastEmpty.owner === o ? emptyView(lastEmpty) : null, backfill: job ? { phase: job.phase || '', done: job.done || 0, total: job.total || 0, startedAt: job.startedAt || 0 } : backfill && backfill.owner === o ? { phase: '准备', done: 0, total: 0, startedAt: backfill.at } : null,
      ...(o ? {} : { reason: '还没确认 WeLink 登录：先在「助理」页完成登录和取数' }) };
  }
  async function runNow({ statsOnly = false, useDefault = false } = {}, myEpoch) {
    const o = owner();
    if (!o) { emit({ step: 'error', text: '还没确认 WeLink 登录：先在「助理」页完成登录和取数，再点「蒸馏自己」' }); return; }
    const stale = () => myEpoch !== epoch || owner() !== o;
    try {
      emit({ step: 'collect', text: archiveReady(o) ? '从本机长期档案取你自己发的消息' : '长期档案还没建好，先用最近 36 小时的消息出初版' });
      const got = await collect(o), mine = got.rows.filter(r => r.m).length;
      if (stale()) { emit({ step: 'error', text: '画像在蒸馏过程中被删除或换了账号，这次结果已作废' }); return; }
      if (!mine) {
        // 0 条不再往下走（模型没东西可提炼，也不该用空结果覆盖已有画像）：就地说清原因，给下一步按钮。
        lastEmpty = withCandidates({ ...diagnoseEmpty(o, got), ...(got.diag && got.rows.length ? { diag: got.diag } : {}), owner: o, at: now(), total: got.rows.length }, got);
        store.audit(o, { op: 'distill-empty', code: lastEmpty.code, source: got.kind, total: got.rows.length, ...(lastEmpty.diag ? { diag: lastEmpty.diag } : {}) });
        if (lastEmpty.diag) logger.warn?.(`[self-distill] 0 条本人消息：${lastEmpty.diag}`);
        emit({ step: 'empty', ...emptyView(lastEmpty) });
        return;
      }
      lastEmpty = null;
      emit({ step: 'collect', text: `取到你自己发的消息 ${mine} 条（${got.kind === 'archive' ? '长期档案' : got.wide ? `最近 36 小时没有，已放宽到近 ${SNAPSHOT_KEEP_DAYS} 天` : '最近 36 小时'}）`, n: mine });
      let b = statsOnly ? { kind: 'stats-only', model: '', label: '只统计（不调模型）', statsOnly: true } : backend();
      // 本人点「改用默认模型重试」：这一次用 CodeAgent 当前默认模型，不改设置里选的模型。
      // Issue #923：这一次同时跳过接口（接口用的是设置里的模型，不跳过就等于原样再失败一次）。
      if (useDefault && b.run?.kind === 'codeagent') b = { kind: 'codeagent', model: '', label: 'CodeAgent · 默认模型', run: { kind: 'codeagent', model: '' }, skipInterface: true };
      const r = await SD.distill({ rows: got.rows, names: got.names, source: { kind: got.kind }, previous: store.read(o), statsOnly: !!b.statsOnly, noBackend: !!b.none,
        backend: b, runModel: (b.run || runModel) ? prompt => callModel(b, prompt) : null, onStep: emit });
      if (stale()) { emit({ step: 'error', text: '画像在蒸馏过程中被删除或换了账号，这次结果已作废' }); return; }
      emit({ step: 'save', text: '保存到本机画像' });
      // 写回前重读最新画像再合并：蒸馏期间本人做的锁定、勾选和开关都保留。
      const saved = store.write(o, SD.mergePrevious(r.fresh, store.read(o)));
      corpus = { owner: o, at: now(), index: r.corpus, names: got.names };
      // 模型失败时把脱敏后的一行原因（≤120 字）写进诊断日志和审计，界面仍只显示 note 那句人话。
      if (r.detail) logger.warn?.(`[self-distill] ${r.noteCode}（${b.label || b.kind}）：${r.detail}`);
      store.audit(o, { op: 'distill', source: got.kind, msgs: r.counts.msgs, kept: r.counts.kept, dropped: r.counts.dropped, backend: saved.backend.kind, note: r.noteCode || '', ...(r.detail ? { reason: r.detail, tried: b.kind } : {}), tone: saved.speak.tone.length, examples: saved.speak.examples.length });
      changed('distill');
      emit({ step: 'done', text: saved.note ? `画像已更新。${saved.note}` : `画像已更新：${saved.speak.tone.length} 条口吻、${saved.speak.examples.length} 句仿写例句`, n: r.counts.kept, total: r.counts.msgs });
    } catch (e) {
      logger.warn?.('[self-distill] 蒸馏失败：', e.message);
      emit({ step: 'error', text: '蒸馏没完成，可稍后重试' });
    }
  }
  function run(req = {}) {
    const exp = typeof req?.expectedOwner === 'string' ? req.expectedOwner.trim() : '';
    if (exp) {
      const o = need();
      assertExpectedOwner(o, exp);
    }
    if (running) return { ok: true, started: false, running: true };
    running = true;
    const job = (req.refresh ? refreshThenRun(req, epoch) : runNow(req, epoch)).finally(() => { running = false; });
    service.lastJob = job;
    return { ok: true, started: true };
  }
  // 「立即取数并重试」：先让助理从 WeLink 取一轮（用户优先级插队，通常 1 分钟内），再蒸馏。
  async function refreshThenRun(req, myEpoch) {
    const a = assistant(), t0 = now();
    emit({ step: 'collect', text: '正在从 WeLink 取最近的消息（通常 1 分钟内）…' });
    try {
      if (typeof a?.manualRefresh === 'function') await a.manualRefresh();
      else if (typeof a?.refresh === 'function') await a.refresh({ force: true, priority: 'user', trigger: 'manual' });
    } catch (e) {
      logger.warn?.('[self-distill] 取数失败：', e.message);
      lastEmpty = { code: 'fetch-failed', text: `从 WeLink 取数没成功：${String(e?.message || '').slice(0, 80)}。先确认 WeLink 已登录再重试。`, actions: [{ op: 'scan', label: '重新登录 WeLink' }, { op: 'sd-fetch', label: '重试取数' }], owner: owner(), at: now(), total: 0 };
      emit({ step: 'empty', ...emptyView(lastEmpty) });
      return;
    }
    emit({ step: 'collect', text: `取数完成（用时 ${Math.max(1, Math.round((now() - t0) / 1000))} 秒），开始取材` });
    await runNow({ ...req, refresh: false }, myEpoch);
  }
  // 「扩大到近 100 天」：后台补建长期档案（约 1 小时），建好后自动重新蒸馏一次。
  function startBackfill(req = {}) {
    const o = need(), a = assistant();
    assertExpectedOwner(o, req?.expectedOwner);
    if (!a?.archive?.start) throw new Error('这个版本的助理不支持补建长期档案');
    if (backfill) return { ok: true, started: false, running: true };
    let p;
    try { p = a.archive.start({ trigger: 'manual' }); } catch (e) { p = Promise.reject(e); }
    backfill = { at: now(), owner: o };
    store.audit(o, { op: 'backfill-start' });
    lastEmpty = null;
    changed('backfill');
    // 补档结束但没成功（档案返回 ok:false，比如中途换号、WeLink 限流）按失败处理，给原因和「再试一次」，不当成功去重蒸。
    service.lastBackfill = Promise.resolve(p).then(r => {
      if (r && r.ok === false) throw new Error(r.error || '补档没完成，可能是 WeLink 限流或登录变化');
      return r;
    }).then(() => {
      backfill = null;
      changed('backfill');
      if (owner() === o) run({});
    }, e => {
      backfill = null;
      lastEmpty = { code: 'backfill-failed', text: `补建长期档案没完成：${String(e?.message || '').slice(0, 80)}`, actions: [{ op: 'sd-archive', label: '再试一次' }], owner: o, at: now(), total: 0 };
      emit({ step: 'empty', ...emptyView(lastEmpty) });
      changed('backfill');
    });
    return { ok: true, started: true };
  }
  function need() { const o = owner(); if (!o) throw new Error('还没确认 WeLink 登录：先在「助理」页完成登录和取数'); return o; }
  function assertExpectedOwner(o, expectedOwner) {
    const exp = typeof expectedOwner === 'string' ? expectedOwner.trim() : '';
    if (exp && !WA.same(exp, o)) {
      throw new Error('WeLink 登录账号已切换，已取消本次操作，请刷新画像后重试');
    }
  }
  function save({ patch, expectedOwner } = {}) {
    const o = need();
    assertExpectedOwner(o, expectedOwner);
    const p = store.read(o);
    if (!p) throw new Error('还没有画像，先点「蒸馏自己」');
    const next = store.write(o, SD.applyPatch(p, patch || {}));
    store.audit(o, { op: 'save', catchphrases: next.speak.catchphrases.length, tone: next.speak.tone.length, examples: next.speak.examples.length, topics: next.habits.topics.length, tags: (next.tags || []).filter(t => t.on).length });
    changed('save');
    return { ok: true, portrait: next };
  }
  function apply({ target, on, expectedOwner } = {}) {
    const o = need();
    assertExpectedOwner(o, expectedOwner);
    const p = store.read(o);
    if (!p) throw new Error('还没有画像，先点「蒸馏自己」');
    if (!SD.TARGETS.includes(target)) throw new Error('未知的应用对象');
    const next = store.write(o, { ...p, apply: { ...SD.emptyApply(), ...p.apply, [target]: !!on } });
    store.audit(o, { op: 'apply', target, on: !!on });
    changed('apply');
    return { ok: true, apply: next.apply };
  }
  function remove(req = {}) {
    const o = need();
    assertExpectedOwner(o, req?.expectedOwner);
    epoch += 1; // 在途的蒸馏作废，不会把画像写回来
    store.remove(o); corpus = null;
    changed('delete');
    return { ok: true };
  }
  function forTarget(target) { const o = owner(); return o ? SD.forTarget({ dataDir, owner: o, target, store }) : null; }
  // 桌宠等主进程调用方用（同步）：当前账号 + 本服务的 dataDir；没登录、没画像、没打开或出错一律 null。
  function forTargetCurrent(target) { try { return forTarget(target) || null; } catch { return null; } }

  // 出口拦截用的原话索引：只在内存；蒸馏完成时直接换成新的，过期（6 小时）或换账号才在后台重建。
  async function guardContext() {
    const o = owner(); if (!o) return null;
    if (corpus && corpus.owner === o && now() - corpus.at < CORPUS_TTL) return corpus;
    if (!building) {
      building = (async () => {
        const got = await collect(o);
        // 有会话读失败时原话索引不完整，出口检查按不可用处理（失败即关），也不缓存。
        if (got.failed) throw new Error(`档案有 ${got.failed} 个会话没读出来`);
        const originals = got.rows.filter(r => r.m && r.t).map(r => r.t);
        corpus = { owner: o, at: now(), index: SD.buildCorpusIndex(originals), names: got.names };
        return corpus;
      })().finally(() => { building = null; });
    }
    try { const c = await building; return c && c.owner === o ? c : null; } catch (e) { logger.warn?.('[self-distill] 原话索引没建好：', e.message); return null; }
  }
  // 说出去之前过闸（社区代答、社区气泡）：和原话重合 ≥12 字、带人名 / 代号 / 联系方式、敏感内容、替本人应承 → 拦，记审计（不含原话）。
  // 失败即关：没登录、原话索引不可用、检查本身出错，一律 ok:false。
  async function guard(text, { where = '' } = {}) {
    let ctx = null;
    try { ctx = await guardContext(); } catch { ctx = null; }
    if (!ctx) return { ok: false, text: '', hit: 'unavailable' };
    let out;
    try {
      const r = SD.verbatimGuard(text, { corpus: ctx.index, names: ctx.names });
      out = r.ok && SD.commitRisk(text) ? { ok: false, text: '', hit: 'commit' } : r;
    } catch { out = { ok: false, text: '', hit: 'error' }; }
    if (!out.ok) store.audit(ctx.owner, { op: 'guard-block', where, hit: out.hit, len: String(text || '').length });
    return out;
  }
  // 气泡最终显示的文字：去标签、并空白、截到气泡长度。检查的就是这段，渲染进程原样显示。
  const bubbleText = t => String(t || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, BUBBLE_MAX);
  // 渲染进程要的社区 / 桌宠内容：社区的例句先生成最终显示文本再过闸，拦下的剔除。
  async function forTargetIpc({ target } = {}) {
    if (!['community', 'pet'].includes(target)) return null;
    const v = forTarget(target);
    if (v && target === 'community') {
      const out = [];
      for (const t of v.examples.map(bubbleText).filter(Boolean)) if ((await guard(t, { where: 'community-scene' })).ok) out.push(t);
      v.examples = out;
      // 检查期间画像被关掉或删除：不再返回旧内容。
      if (!forTarget(target)) return null;
    }
    return v;
  }

  function registerIpc(ipcMain) {
    const wrap = fn => async (_e, req = {}) => { try { return await fn(req || {}); } catch (e) { return { ok: false, error: e.message }; } };
    ipcMain.handle('self-distill:status', wrap(() => status()));
    ipcMain.handle('self-distill:run', wrap(req => run({ statsOnly: !!req.statsOnly, useDefault: !!req.useDefault, refresh: !!req.refresh, ...(req.expectedOwner ? { expectedOwner: req.expectedOwner } : {}) })));
    ipcMain.handle('self-distill:backfill', wrap(req => startBackfill(req)));
    ipcMain.handle('self-distill:confirm-self', wrap(req => confirmSelf(req)));
    ipcMain.handle('self-distill:reject-self', wrap(req => rejectSelf(req)));
    ipcMain.handle('self-distill:save', wrap(req => save(req)));
    ipcMain.handle('self-distill:apply', wrap(req => apply(req)));
    ipcMain.handle('self-distill:delete', wrap(req => remove(req)));
    // 约定：直接返回 forTarget 结果；关着或出错都给 null（渲染侧按关闭处理）。
    ipcMain.handle('self-distill:for-target', async (_e, req = {}) => { try { return await forTargetIpc(req || {}); } catch { return null; } });
  }
  const service = { status, run, startBackfill, confirmSelf, rejectSelf, save, apply, remove, delete: remove, forTarget, forTargetCurrent, forTargetIpc, guard, bubbleText, owner, registerIpc, store, lastJob: null };
  current = service;
  return service;
}
// 模块级入口：用最近创建的服务实例（main.js 启动时建一个）；还没建或出错返回 null。
let current = null;
function forTargetCurrent(target) { try { return current ? current.forTargetCurrent(target) : null; } catch { return null; } }

module.exports = { createSelfDistillService, forTargetCurrent, onChanged, BUBBLE_MAX };
