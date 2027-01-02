'use strict';
// 负责人组队（2026-11-01 用户）：任何会话都能当负责人。负责人提交招人计划（几个会话、各用哪个账号、各做什么），
// 用户在侧栏批准后 Hub 才建子会话，子会话挂在负责人下面。负责人与成员直接互发消息；成员之间默认不直连，
// 由负责人开放。招人默认按规则自动批准（2026-11-18）：账号与模型按批准时同一套号池校验，每位负责人成员上限照旧；
// 设置里关掉「负责人组队自动批准」（config team.autoApproveLeads=false）后，回到只认界面上的批准（decide 只从 IPC 进来）。
// 调用入口：hookServer 的 POST /api/team（共享 token + 与 sessionId 绑定的 CLAUDE_HUB_TEAM_TOKEN），
// 命令行 scripts/hub-team.js 包了一层。投递复用普通会话的提交闭环（submitPrompt），插话复用群聊的 injector。
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { codingMemberRules, delegationGuidance, guardGuidance, RECEIPT_FORMAT } = require('./member-guidance');
const { NO_UPDATE_MARK } = require('../../core/team-silent-reply');
const { formatAbsoluteTime } = require('../../core/beijing-time');

// 每位负责人名下成员数：2026-11-22 起去掉组队人数上限，由 8 提到 100，只当防失控的安全阀。
const MAX_MEMBERS = 100;
const NOTICE_LIMIT = 1800;
const TICK_MS = 3000;
const WATCH_MS = 60 * 1000;
const STALL_MS = 10 * 60 * 1000;
const MISSING_ALERT_MS = 3 * 60 * 1000;
const RETRY_BACKOFF_MS = [60 * 1000, 3 * 60 * 1000, 10 * 60 * 1000];
const { PERSONAL_ACCOUNT_ID, PERSONAL_SHARED_NOTE } = require('./codeagent-accounts');
const TeamBackends = require('./backends');
const codingSources = require('../../core/coding-team-sources');
const MemberWorktree = require('./member-worktree');
const TeamRace = require('./race');
const TeamTree = require('./tree');
const TreeState = require('../../core/team-tree-state');
// 接管简报：2 小时内有进展的子会话只留言不叫醒；需要叫醒自述的，新负责人等自述到齐或最多 10 分钟再合并叫醒一次。
const CARD_FRESH_MS = 2 * 60 * 60 * 1000;
const BRIEF_WAIT_MS = 10 * 60 * 1000;
const RESTART_COOLDOWN_MS = 30 * 60 * 1000;
const NOWAKE_MAX_AGE_MS = 20 * 60 * 1000;
const NOWAKE_MAX_COUNT = 8;
const LEAD_INBOX_CHARS = 6000;
const CONSENSUS_MAX = 20; // 事项黑板：每个团队最多保留的已定事项条数
const BOARD_RECENT_MS = 24 * 60 * 60 * 1000; // 事项黑板只看近 24 小时的消息（与 core/team-board.js 一致）
const FOOTER_FULL_EVERY_MS = 4 * 60 * 60 * 1000;
const URGENT_RE = /卡住|阻塞|受阻|失败|报错|崩溃|拍板|请示|求助|紧急|blocked|\berror\b|\bfailed\b|\bstuck\b/i;
const RESOURCE_ALERT_COOLDOWN_MS = 15 * 60 * 1000;
const RECEIPT_WAIT_MS = 3 * 60 * 1000;
const LEAD = 'lead';
const PERSONAL_MEMBER_LIMIT = 3; // 个人账号上同时干活的成员数；超出的成员消息留在队列里。
const PERSONAL_CLAIM_MS = 30 * 1000; // 刚提交、回合状态还没变成运行中时先占住名额。
const PLAN_DEDUPE_MS = 10 * 60 * 1000;
// 交付即收工：成员用 --deliver 交付后，交付消息送进负责人会话、负责人这一轮处理完（不在运行）且至少过了这么久，
// 又没再给它派活，就让它离队并休眠，腾出内存。
// 本段与下面的拉起退避、全队空转提醒共用一个总开关 config team.antiStall（默认开；=false 完全回到旧行为）。
const RELEASE_AFTER_ACK_MS = 60 * 1000;
// 自动拉起：离线/休眠的收件人有消息排队时由 Hub 拉起，前两次间隔 1 分钟，之后最多每 10 分钟一次；
// 拉起失败够 2 次才合并提醒负责人。
const WAKE_RETRY_MS = 60 * 1000;
const REVIVE_COOLDOWN_MS = 10 * 60 * 1000;
const REVIVE_ALERT_AFTER = 2;
// 全队空转：负责人与在队成员都空闲这么久、没有排队消息，提醒负责人一次。
const IDLE_TEAM_MS = 20 * 60 * 1000;
// 离队休眠暂时不成（还在忙、刚有活动、正被看着）时，心跳每分钟再试；其余原因（置顶等）是用户的意思，不再尝试。
const SUSPEND_RETRY_ERRORS = ['pty-turn-unfinished', 'native-turn-unfinished', 'native-session-id-missing', 'suspend-pending',
  'focused', 'codeagent-not-settled', 'recently-active'];

const newId = prefix => `${prefix}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;

// 交付自检（2026-12-06 从上游版本移植）：写权限 worktree 成员 --deliver 时，Hub 只读查一次 git 现状附在交付消息末尾，
// 负责人不用再自己进 worktree 看 git status / log（起因：忘 commit、漏新文件、口述 HEAD 与磁盘不符）。
// 最多 2 条 git（status 一次拿 HEAD、分支与脏文件；有基线再数提交），隐藏窗口、--no-optional-locks 不抢 index.lock；
// 异步执行、每条 10 秒超时，不卡主进程。目录下没有 .git（不是 worktree 根，免得认成上层父仓）或出错返回 null，绝不阻断交卷。
const WORKTREE_GIT_TIMEOUT_MS = 10_000;
async function inspectWorktreeGit(worktree, { timeoutMs = WORKTREE_GIT_TIMEOUT_MS, logger = console } = {}) {
  const { execFile } = require('node:child_process');
  const git = args => new Promise((resolve, reject) => execFile('git', ['--no-optional-locks', ...args],
    { cwd: worktree.path, windowsHide: true, timeout: timeoutMs, encoding: 'utf8' }, (error, stdout) => {
      if (!error) return resolve(stdout);
      if (error.killed || error.signal) logger.warn?.('[team] 交付自检 git 超时，这次不附自检', worktree.path, args[0], `${timeoutMs} ms`);
      reject(error);
    }));
  try {
    if (!worktree?.path || !fs.existsSync(path.join(worktree.path, '.git'))) return null;
    const lines = (await git(['status', '--porcelain=v2', '--branch'])).split(/\r?\n/).filter(Boolean);
    const header = key => (lines.find(l => l.startsWith(`# branch.${key} `)) || '').slice(`# branch.${key} `.length).trim();
    const oid = header('oid');
    if (!/^[0-9a-f]{7,}$/i.test(oid)) return null;
    const dirtyCount = lines.filter(l => !l.startsWith('#')).length;
    let ahead = null;
    if (worktree.base) { try { const n = Number((await git(['rev-list', '--count', `${worktree.base}..HEAD`])).trim()); if (Number.isFinite(n)) ahead = n; } catch {} }
    return { head: oid.slice(0, 8), branch: header('head'), dirtyCount, ahead };
  } catch { return null; }
}
// 返回 { line, warnings }：line 附在交付消息末尾给负责人，warnings 回给成员本人。
function deliveryCheck(info) {
  if (!info || !info.head) return null;
  const dirty = Number(info.dirtyCount) || 0, ahead = Number.isFinite(info.ahead) ? info.ahead : null;
  const parts = [info.branch || '?'];
  if (ahead !== null) parts.push(`相对基线 +${ahead} 提交`);
  const warnings = [];
  if (dirty > 0) warnings.push(`交付自检：worktree 还有 ${dirty} 项未提交改动（负责人看到的是 HEAD=${info.head}），请立即 git add / git commit，再补发一条说明新 SHA。`);
  if (ahead === 0) warnings.push('交付自检：相对基线 0 个新提交，确认是否忘了 git commit。');
  const line = warnings.length
    ? `【交付自检⚠】worktree HEAD=${info.head}（${parts.join('，')}，未提交改动 ${dirty} 项 — 请确认是否漏提交）`
    : `【交付自检】worktree HEAD=${info.head}（${parts.join('，')}，树净）`;
  return { line, warnings };
}

function createTeamService(deps) {
  // 成员后端（R58b）：CodeAgent 走号池；其他后端按启动中心配好的线路启动，不点名账号。负责人仍只能是 CodeAgent。
  // Member kinds: CodeAgent uses the pool; other backends start on the launch-center route. The lead stays CodeAgent.
  const allowedKinds = ['codeagent', ...TeamBackends.TEAM_MEMBER_KINDS];
  // 成员后端判定（R58b）：招人计划和用户手动加成员共用这一份。CodeAgent 总可用；其他后端要在 backends 清单里（过了公司策略）且已就绪。
  // One backend check shared by propose and manual attach. Returns null when the kind may be a member.
  function memberBackendIssue(kind, backendOf) {
    if (!allowedKinds.includes(kind)) return { code: 'kind' };
    if (kind === 'codeagent') return null;
    const backend = backendOf(kind);
    if (!backend) return { code: 'missing' };
    if (!backend.ready) return { code: 'not-ready', reason: backend.unavailableReason || '没有就绪' };
    return null;
  }
  const freshBackendOf = () => { let list = null; return kind => (list || (list = safeBackends())).find(b => b.kind === kind); };
  function safeBackends() { try { return listBackends() || []; } catch (error) { logger.warn?.('[team] 读取其他后端失败', error.message); return []; } }
  const approver = '用户';
  const {
    getHubDataDir, sessionManager, sendToRenderer = () => {}, logger = console, now = () => Date.now(),
    createSession, submitPrompt, injectPrompt = null, restartSession = null, reconcileTurn = null,
    listAccounts = () => ({ rows: [] }), listBackends = () => [], commandPath = () => '', wakeSession = null,
    getConfig = () => ({}),
    // 运行表里没有的会话，侧栏是否登记为可恢复（休眠）；用户主动关闭的返回 false。未接入时一律按不在运行处理。
    isResumable = () => false,
    getSessionMetadata = () => null,
    // 和左下角「内存 X%」同一个函数算（core/physical-memory.js）；读不到时 free 为 null，提醒跳过。
    memInfo = () => { const m = require('../../core/physical-memory').readPhysicalMemory(); return { free: m.freeBytes, total: m.totalBytes }; },
  } = deps;
  // 主进程传 autoApproveLeadsDefault=true（默认开）；单测等未传时保持人工批准。
  const prepareWorktree = deps.prepareWorktree || MemberWorktree.prepareMemberWorktree;
  const inspectWorktree = deps.inspectWorktree || (worktree => inspectWorktreeGit(worktree, { timeoutMs: deps.worktreeGitTimeoutMs, logger }));
  const autoApproveLeads = () => (getConfig()?.team?.autoApproveLeads ?? deps.autoApproveLeadsDefault) === true;
  const antiStall = () => getConfig()?.team?.antiStall !== false;
  const stuck = require('./stuck-watch').createStuckWatch(deps, (team, text) => enqueue(team, 'hub', LEAD, text, { wake: true }));
  const teams = new Map();
  const sending = new Set();
  const decisions = new Map(); // 同一负责人审批串行，不阻塞其他团队。
  const alerted = new Map();
  const modelWaits = new Map();
  const personalClaims = new Map(); // sid → 最近一次向个人账号成员提交消息的时间
  const resourceAlerted = new Map(); // 每位负责人独立去重，避免其他团队漏掉提醒。
  const onModelWait = event => {
    const previousWait = modelWaits.get(event.sessionId);
    if (event.active) modelWaits.set(event.sessionId, event);
    else if (modelWaits.get(event.sessionId)?.key === event.key) modelWaits.delete(event.sessionId);
    else return;
    for (const team of teams.values()) {
      const target = memberBySid(team, event.sessionId);
      if (!target || (event.active && target.memberId !== LEAD && target.status === 'dismissed')) continue;
      for (const item of team.messages || []) {
        if (item.to !== target.memberId) continue;
        const matches = event.clientSubmissionIds?.includes(item.submissionId)
          || (event.operation === 'resume' && (item.state === 'queued' || item.modelWait?.previousState === 'queued'));
        if (event.active && matches && ['sending', 'queued', 'waiting-model'].includes(item.state)) {
          item.modelWait = { ...event, previousState: item.modelWait?.previousState || (item.state === 'waiting-model' ? 'sending' : item.state) };
          item.state = 'waiting-model'; item.notSent = true;
        } else if (item.modelWait?.key === event.key) {
          if (!event.active && !event.selectedModel && event.cancelReason !== 'user' && frozen && item.state === 'waiting-model') {
            item.modelWait.recovered = true;
          } else if (!event.active && event.selectedModel && event.operation !== 'resume' && item.state === 'waiting-model') {
            item.modelWait = { ...item.modelWait, confirmed: true, reason: `正在切换模型（原模型 ${event.originalModel}，所选 ${event.selectedModel}），原任务尚未发送。` };
          } else {
            if (item.state === 'waiting-model') {
              item.state = !event.active && !event.selectedModel ? 'failed' : item.modelWait.previousState || 'sending';
              if (!event.active && !event.selectedModel) item.error = '已取消模型确认，原任务未发送';
            }
            delete item.modelWait;
          }
        }
      }
      save(team);
      if (event.active && previousWait?.key !== event.key && target.memberId !== LEAD) enqueue(team, 'hub', LEAD, `${target.memberId}（${target.title || target.role}）：${event.reason}`, { wake: true });
    }
  };
  const onSubmissionHandoff = event => {
    for (const team of teams.values()) {
      const target = memberBySid(team, event.sessionId);
      if (!target) continue;
      const changed = [];
      for (const item of team.messages || []) {
        if (item.to !== target.memberId || item.submissionId !== event.clientSubmissionId || item.notSent !== true) continue;
        changed.push({ item, state: item.state, notSent: item.notSent, modelWait: item.modelWait });
        item.state = 'sending'; item.notSent = false; delete item.modelWait;
      }
      if (changed.length) {
        // 先写盘再交出：这里必须确认落盘，失败照旧抛错交给上层退避重试（不走 save 的「留内存稍后补写」）。
        try { saveStrict(team); }
        catch (error) {
          for (const before of changed) {
            before.item.state = before.state; before.item.notSent = before.notSent;
            if (before.modelWait === undefined) delete before.item.modelWait; else before.item.modelWait = before.modelWait;
          }
          // This listener is synchronous and the watcher has not written a
          // byte yet. Only this proved boundary grants a fresh retry attempt.
          throw Object.assign(error, { retryableBeforeHandoff: true });
        }
      }
    }
  };
  function modelWaitFor(sid) {
    if (modelWaits.has(sid)) return modelWaits.get(sid);
    for (const team of teams.values()) for (const item of team.messages || []) {
      if (item.state !== 'waiting-model' || !item.modelWait) continue;
      const targetSid = item.to === LEAD ? team.leadSid : team.members?.find(member => member.memberId === item.to)?.sid;
      if (targetSid === sid) return item.modelWait;
    }
    return null;
  }
  sessionManager.on?.('session-model-wait', onModelWait);
  sessionManager.on?.('session-submission-handoff', onSubmissionHandoff);
  let lastWatch = 0;
  let timer = null, loaded = false, frozen = false, started = false;

  const dir = () => path.join(getHubDataDir(), 'teams');
  const fileOf = leadSid => path.join(dir(), leadSid + '.json');
  const safeSid = sid => typeof sid === 'string' && /^[\w-]{4,80}$/.test(sid);
  // 多级负责人树：关系只读 team 文件，见 main/team/tree.js。
  const tree = TeamTree.createTree(() => { load(); return teams.values(); });
  function briefWaitMs() {
    if (Number.isFinite(Number(deps.briefWaitMs)) && Number(deps.briefWaitMs) >= 0) return Number(deps.briefWaitMs);
    const configured = Number(getConfig()?.team?.briefWaitSeconds);
    return Number.isFinite(configured) && configured >= 0 ? configured * 1000 : BRIEF_WAIT_MS;
  }

  function load() {
    if (loaded) return;
    loaded = true;
    // 先按原始 updatedAt 在正式文件与 rescue（#596：上次关闭时团队文件被占用存下的快照）之间挑较新的一份，
    // 再统一做重启归一。归一会 save、把 updatedAt 刷成现在，必须在比较之后做，否则较新的 rescue 会被误判成旧的删掉。
    const raw = new Map(); // leadSid → { team, rescue }
    const readDir = (folder, rescue) => {
      let names = [];
      try { names = fs.readdirSync(folder).filter(n => n.endsWith('.json')); } catch { return; }
      for (const name of names) {
        try {
          const team = JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'));
          if (!team || !safeSid(team.leadSid) || (rescue && name !== team.leadSid + '.json')) continue;
          const cur = raw.get(team.leadSid);
          if (rescue && cur && (Number(cur.team.updatedAt) || 0) >= (Number(team.updatedAt) || 0)) { fs.rmSync(path.join(folder, name), { force: true }); continue; }
          raw.set(team.leadSid, { team, rescue });
        } catch (error) { logger.warn?.(rescue ? '[team] 读取 rescue 失败' : '[team] 读取失败', name, error.message); }
      }
    };
    readDir(dir(), false);
    readDir(rescueDir(), true);
    for (const { team, rescue } of raw.values()) {
      try {
        // Hub 重启时正在送的消息结果不明：保留内容，交给负责人决定是否重发，不自动重发。
        let changed = false;
        if (rescue) logger.warn?.('[team] 从 rescue 读回团队登记', team.leadSid);
        for (const m of team.messages || []) if (m.state === 'waiting-model' && m.modelWait) {
          m.modelWait.recovered = true; m.notSent = true;
          const targetSid = m.to === LEAD ? team.leadSid : team.members?.find(member => member.memberId === m.to)?.sid;
          if (targetSid && !modelWaits.has(targetSid)) modelWaits.set(targetSid, m.modelWait);
          changed = true;
        }
        for (const m of team.messages || []) if (m.state === 'sending') {
          m.state = m.notSent === true ? 'queued' : 'unconfirmed';
          m.error = m.notSent === true ? 'Hub 重启前尚未写入，保留原任务等待投递' : 'Hub 重启前可能已送达，请先核对对方会话再决定是否重发'; changed = true;
        }
        teams.set(team.leadSid, team);
        for (const plan of team.plans || []) {
          const interrupted = (plan.members || []).filter(m => m.status === 'creating');
          if (!interrupted.length) continue;
          for (const spec of interrupted) {
            spec.status = 'interrupted';
            const member = team.members?.find(m => m.memberId === spec.memberId);
            if (member?.status === 'creating') member.status = 'interrupted';
          }
          enqueue(team, 'hub', LEAD, `计划 ${plan.id} 有 ${interrupted.length} 人没建完（Hub 中途重启），请重新提交这几人的计划：${interrupted.map(m => m.title).join('、')}`, { wake: true });
          changed = true;
        }
        // 有归一改动才刷新时间；只是从 rescue 读回则保留原 updatedAt 写回（不伪造新时间，免得盖过别的实例更新的写入）。
        // 写进正式文件成功后会删掉不比它新的 rescue；写不进就留着，下次再比。
        if (changed) save(team); else if (rescue) persist(team);
      } catch (error) { logger.warn?.('[team] 读取失败', team.leadSid, error.message); }
    }
    for (const t of teams.values()) for (const m of t.members || []) moveSeqMax = Math.max(moveSeqMax, Number(m.moveSeq) || 0);
    resolveDoubleParents();
  }
  // #596：Windows 上团队文件被杀毒/索引短暂占住时改名会报 EPERM/EBUSY。旧代码直接抛错——新团队的登记可能根本没落盘，
  // Hub 一重启团队就「被清空」；投递途中抛错还让消息卡在半路。现在的三条规矩：
  // ① 不卡主线程：主线程上只试一次原始改名（绕开进程级的同步重试），失败不抛错，内存照常，记为待补写；
  //    补写由心跳异步做（单次异步改名），按 3s→10s→30s→60s 退避（SAVE_BACKOFF_MS）。
  // ② 同一团队同一时刻只有一个写在途：异步补写在途时，普通保存只记脏，严格写盘（换号交接）直接报「稍后重试」；
  //    补写落地后发现期间有改动，立刻同步再试一次写最新的。
  // ③ 只许新覆盖旧：补写与关闭时比磁盘上的 updatedAt（另一实例写过更新的就不覆盖）；
  //    rescue 只在刚写下的快照不比它旧时才删。关闭时先标记停止，在途补写落地后什么都不再动。
  //    关闭时还写不进就把快照原子写到 teams/rescue/，下次启动按原始 updatedAt 选较新的读回。
  const LOCK_CODES = ['EPERM', 'EBUSY', 'EACCES'];
  const SAVE_BACKOFF_MS = [3000, 10000, 30000, 60000];
  const RENAME_RETRY_KEY = Symbol.for('hub.fsRenameRetry');
  // 单次改名：进程装了全局改名重试（main.js 启动时装）就取它保存的原始函数；fs 上的函数若已被别处替换（如单测替身），就用当前的。
  const rawRenameSync = () => { const o = fs[RENAME_RETRY_KEY]; return o && fs.renameSync === o.wrappedRenameSync ? o.renameSync : fs.renameSync; };
  const rawRenameAsync = () => { const o = fs[RENAME_RETRY_KEY]; return o && fs.promises.rename === o.wrappedPromisesRename ? o.promisesRename : fs.promises.rename; };
  const teamFs = deps.teamFs || {
    renameSync: (a, b) => rawRenameSync().call(fs, a, b),
    rename: (a, b) => rawRenameAsync().call(fs.promises, a, b),
  };
  const unsaved = new Map(); // leadSid → { attempts, nextAt, writing, dirty, code }
  let tmpSeq = 0, stopped = false;
  const rescueDir = () => path.join(dir(), 'rescue');
  const rescueOf = sid => path.join(rescueDir(), sid + '.json');
  const stamp = team => Number(team?.updatedAt) || 0;
  function readStamp(file) {
    try { return stamp(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { return 0; }
  }
  const diskUpdatedAt = sid => readStamp(fileOf(sid));
  // 刚把 updatedAt=written 的快照写进正式文件：rescue 不比它新才删（关闭时存的更新快照不能被旧快照的落地删掉）。
  function dropRescueIfNotNewer(sid, written) {
    const file = rescueOf(sid);
    if (!fs.existsSync(file)) return;
    if (readStamp(file) <= written) { try { fs.rmSync(file, { force: true }); } catch {} }
  }
  function writeTmp(team, target) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${++tmpSeq}.tmp`;
    try { fs.writeFileSync(tmp, JSON.stringify(team, null, 2), 'utf8'); }
    catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; }
    return tmp;
  }
  function writeTeamFile(team) {
    const tmp = writeTmp(team, fileOf(team.leadSid)), written = stamp(team);
    try { teamFs.renameSync(tmp, fileOf(team.leadSid)); }
    catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; }
    dropRescueIfNotNewer(team.leadSid, written);
  }
  function markUnsaved(team, error) {
    let u = unsaved.get(team.leadSid);
    if (!u) {
      u = { attempts: 0, writing: false, dirty: false };
      unsaved.set(team.leadSid, u);
      logger.warn?.('[team] 团队登记写盘失败，先留在内存、稍后补写', team.leadSid, error.code || '', error.message);
    }
    u.code = error.code || error.message;
    u.nextAt = now() + SAVE_BACKOFF_MS[Math.min(u.attempts, SAVE_BACKOFF_MS.length - 1)];
    syncTimer();
    return u;
  }
  function persist(team) {
    const u = unsaved.get(team.leadSid);
    // 已在待补写：主线程不再同步尝试（文件多半仍被占着），只记脏，交给心跳异步补写最新内存态。
    if (u) { u.dirty = true; return false; }
    try { writeTeamFile(team); return true; }
    catch (error) {
      if (!LOCK_CODES.includes(error.code)) logger.warn?.('[team] 团队登记写盘异常', team.leadSid, error.code || '', error.message);
      markUnsaved(team, error);
      return false;
    }
  }
  async function retryOne(sid) {
    const u = unsaved.get(sid), team = teams.get(sid);
    if (!u || u.writing || stopped) return;
    if (!team) { unsaved.delete(sid); return; }
    // 同一数据目录另有 Hub 实例写入了更新的团队文件：不拿自己的旧快照盲目覆盖。
    if (diskUpdatedAt(sid) > stamp(team)) {
      unsaved.delete(sid);
      logger.warn?.('[team] 磁盘上的团队登记比内存新（另一实例写过），放弃补写', sid);
      return;
    }
    u.writing = true; u.dirty = false; u.attempts++;
    const snap = stamp(team);
    let tmp = null;
    try {
      tmp = writeTmp(team, fileOf(sid));
      await teamFs.rename(tmp, fileOf(sid));
      tmp = null;
    } catch (error) {
      if (tmp) { try { fs.unlinkSync(tmp); } catch {} }
      u.writing = false;
      if (!stopped && unsaved.get(sid) === u) markUnsaved(team, error);
      return;
    }
    u.writing = false;
    dropRescueIfNotNewer(sid, snap);
    // 关闭流程已经接手（存了 rescue、清了待补写）：这次落地的是旧快照也无妨，rescue 更新、下次启动会选它；别的不再动。
    if (stopped || unsaved.get(sid) !== u) return;
    if (u.dirty || stamp(team) > snap) {
      // 补写期间又改过：盘上刚落地的是旧快照，立刻同步试一次写最新的（单次、不等待），不行再交给下一拍。
      u.attempts = 0;
      try { writeTeamFile(team); unsaved.delete(sid); } catch (error) { markUnsaved(team, error).nextAt = now(); }
      return;
    }
    unsaved.delete(sid);
    logger.info?.('[team] 团队登记补写成功', sid, `第 ${u.attempts} 次`);
  }
  function retryUnsaved() {
    const at = now(), jobs = [];
    for (const [sid, u] of unsaved) if (!u.writing && at >= u.nextAt) jobs.push(retryOne(sid).catch(error => logger.warn?.('[team] 补写失败', sid, error.message)));
    return Promise.all(jobs);
  }
  // 原子写 rescue：已有的 rescue 更新就不覆盖。
  function writeRescue(team) {
    const file = rescueOf(team.leadSid);
    if (readStamp(file) > stamp(team)) return;
    const tmp = writeTmp(team, file);
    try { rawRenameSync().call(fs, tmp, file); } catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; }
  }
  // 关闭前最后一次：先标记停止（在途补写落地后不再动任何东西），每队只同步试一次改名；
  // 在途或仍写不进就把快照原子写进 rescue，下次启动读回。rescue 也写不进才抛错，让关闭流程如实报告「最终保存失败」。
  function finalSave() {
    stopped = true;
    const lost = [];
    for (const [sid, u] of [...unsaved]) {
      const team = teams.get(sid);
      unsaved.delete(sid);
      if (!team) continue;
      if (diskUpdatedAt(sid) > stamp(team)) { logger.warn?.('[team] 关闭时磁盘上的团队登记比内存新（另一实例写过），不覆盖', sid); continue; }
      if (!u.writing) { try { writeTeamFile(team); continue; } catch {} }
      try {
        writeRescue(team);
        logger.warn?.('[team] 关闭时团队登记仍写不进，已存到 rescue，下次启动读回', sid);
      } catch (error) { lost.push(`${sid}（${error.code || error.message}）`); }
    }
    if (lost.length) {
      logger.error?.('[team] 关闭时团队登记未能落盘', lost.join('、'));
      throw Error(`团队登记未能落盘：${lost.join('、')}`);
    }
  }
  // 严格写盘：一次写不进就抛错（调用方自带回滚与退避重试，如换号交接的「先写盘再交出」）。
  // 异步补写在途时不并发写：直接报「稍后重试」，免得在途的旧快照晚落地、把刚交出的状态盖回去。
  function saveStrict(team) {
    if (unsaved.get(team.leadSid)?.writing) throw Object.assign(Error('团队登记正在补写，稍后重试'), { code: 'EBUSY' });
    const prev = team.updatedAt;
    team.updatedAt = now();
    try { writeTeamFile(team); }
    catch (error) { team.updatedAt = prev; throw error; }
    unsaved.delete(team.leadSid);
    sendToRenderer('team:changed', { leadSid: team.leadSid, team: publicView(team) });
    syncTimer();
  }
  function save(team) {
    team.updatedAt = now();
    persist(team);
    sendToRenderer('team:changed', { leadSid: team.leadSid, team: publicView(team) });
    syncTimer();
  }

  function teamOfLead(sid) { load(); return teams.get(sid) || null; }
  // 同一会话在两队都在队（旧数据、或移动落盘一半时 Hub 崩溃）：以挂接序号 moveSeq 大的为现任上级，与 main/team/tree.js 同口径。
  const joinedOf = m => Number(m.joinedAt) || Number(m.recalledAt) || Number(m.queuedAt) || 0;
  const newer = (a, b) => (Number(a.moveSeq) || 0) - (Number(b.moveSeq) || 0) || joinedOf(a) - joinedOf(b);
  let moveSeqMax = 0;
  const nextMoveSeq = () => { load(); return ++moveSeqMax; };
  function teamOfMember(sid) {
    load();
    let best = null;
    for (const team of teams.values()) {
      const member = (team.members || []).find(m => m.sid === sid && m.status !== 'dismissed');
      if (member && (!best || newer(member, best.member) > 0)) best = { team, member };
    }
    return best;
  }
  // 重新加载时消解「一个会话同时在两队在队」：保留最近挂接的那队，其余记为已移走（落盘），树里不出现双亲。
  function resolveDoubleParents() {
    const seen = new Map();
    for (const team of teams.values()) for (const m of team.members || [])
      if (m.sid && TeamTree.isLive(m)) { if (!seen.has(m.sid)) seen.set(m.sid, []); seen.get(m.sid).push({ team, m }); }
    for (const [sid, list] of seen) {
      if (list.length < 2) continue;
      list.sort((x, y) => newer(y.m, x.m));
      const keep = list[0];
      for (const { team, m } of list.slice(1)) {
        detachRecord(team, m, { reason: 'moved', toSid: keep.team.leadSid });
        logger.warn?.('[team] 会话同时在两队，按最近挂接保留', sid, '→', keep.team.leadSid);
        save(team);
      }
    }
  }
  // #596：离队（交付后 Hub 自动收工、或负责人让它离队）的成员会话常常还在用，不能把它当成「不在任何团队」——
  // 那样它交卷只能报错卡住。按最近一次离队找回它原来的团队。
  function teamOfFormerMember(sid) {
    const best = latestDismissed(sid);
    // 最近一次是被移走或移到顶层：它已不归原队，不当原队成员（不回原上级、不报「负责人让你离队了」）。
    return best && !TeamTree.LEFT_REASONS.includes(best.member.dismissReason) ? best : null;
  }
  // 离队会话的防繁殖层数：被移走或移到顶层的按树上现位置；交卷或被负责人请离的按原位置（原上级层数 + 1）；
  // 从没进过树返回 null（调用方按谱系算）。
  function leftDepthOf(sid) {
    const last = latestDismissed(sid);
    if (!last) return null;
    if (TeamTree.LEFT_REASONS.includes(last.member.dismissReason)) return tree.depthOf(sid);
    return Math.max(tree.depthOf(sid), tree.depthOf(last.team.leadSid) + 1);
  }
  function latestDismissed(sid) {
    load();
    let best = null;
    for (const team of teams.values()) for (const m of team.members || []) {
      if (m.sid === sid && m.status === 'dismissed' && (!best || (Number(m.dismissedAt) || 0) > (Number(best.member.dismissedAt) || 0))) best = { team, member: m };
    }
    return best;
  }
  // 连原团队也找不到（负责人会话已关、团队记录丢失）时，交卷正文落盘到 teams/orphans，负责人 status 能看到并收回。
  const orphanDir = () => path.join(dir(), 'orphans');
  const ORPHAN_KEEP_MS = 7 * 24 * 3600 * 1000, ORPHAN_MAX_PER_SENDER = 20, ORPHAN_MAX_TOTAL = 200, ORPHAN_SCAN_MS = 30 * 1000;
  let orphanCache = null; // { at, rows }：status 频繁调用，目录 30 秒内只扫一次；落盘新信时作废
  function saveOrphan(callerSid, args, deliver, leadSid) {
    const id = newId('msg'), at = now(), text = String(args.message || ''), to = String(args.to || '');
    if (scanOrphans().filter(x => x.fromSid === callerSid).length >= ORPHAN_MAX_PER_SENDER) {
      throw Error(`你已有 ${ORPHAN_MAX_PER_SENDER} 封找不到团队的来信在 ${orphanDir()} 里等负责人处理；先把已有的路径告诉负责人或${approver}，不要再重复发送`);
    }
    fs.mkdirSync(orphanDir(), { recursive: true });
    const file = path.join(orphanDir(), `${id}.md`);
    const title = sessionManager.getSession(callerSid)?.title || callerSid;
    fs.writeFileSync(file, `# ${deliver ? '交付' : '留言'}（发信会话：${title}，会话号 ${callerSid}，发给 ${to}）\n\n${text}\n`, { encoding: 'utf8', flag: 'wx' });
    try { fs.writeFileSync(path.join(orphanDir(), `${id}.json`), JSON.stringify({ id, at, fromSid: callerSid, title, to, deliver, path: file, ...(leadSid ? { leadSid } : {}) }), { encoding: 'utf8', flag: 'wx' }); }
    catch (error) { try { fs.rmSync(file, { force: true }); } catch {} throw error; }
    orphanCache = null;
    return { messageId: id, status: 'saved', savedPath: file,
      note: `Hub 找不到你所在的团队（负责人会话可能已关闭，或团队记录已不在）。这条${deliver ? '交付' : '留言'}已完整保存到 ${file}；负责人运行 status 时会在 orphanLetters 里看到它，你也可以把这个路径直接告诉负责人或${approver}。` };
  }
  // 扫一遍来信目录：超过 7 天的连同正文一起删（谁放谁淘汰），总数超上限删最旧的。
  function scanOrphans() {
    if (orphanCache && now() - orphanCache.at < ORPHAN_SCAN_MS) return orphanCache.rows;
    const rows = [];
    let names = [];
    try { names = fs.readdirSync(orphanDir()); } catch { orphanCache = { at: now(), rows }; return rows; }
    const drop = name => { for (const f of [name, name.replace(/\.json$/, '.md')]) { try { fs.rmSync(path.join(orphanDir(), f), { force: true }); } catch {} } };
    for (const name of names) {
      if (!/^msg-[\w-]+\.json$/.test(name)) continue;
      let x = null;
      try { x = JSON.parse(fs.readFileSync(path.join(orphanDir(), name), 'utf8')); }
      catch { try { if (now() - fs.statSync(path.join(orphanDir(), name)).mtimeMs > ORPHAN_KEEP_MS) drop(name); } catch {} continue; }
      if (now() - (Number(x.at) || 0) > ORPHAN_KEEP_MS) { drop(name); continue; }
      rows.push({ name, path: x.path, from: x.title, fromSid: x.fromSid, at: x.at, deliver: !!x.deliver, ...(x.leadSid ? { leadSid: x.leadSid } : {}) });
    }
    rows.sort((a, b) => b.at - a.at);
    for (const r of rows.splice(ORPHAN_MAX_TOTAL)) drop(r.name);
    const out = rows.map(({ name, ...r }) => r);
    orphanCache = { at: now(), rows: out };
    return out;
  }
  // 无团队会话只看自己发的；负责人只看本队的：信上记着这个负责人，或发信会话曾是本队成员。
  function orphanLetters(fromSid, team = null) {
    const mine = x => team ? (x.leadSid === team.leadSid || (team.members || []).some(m => m.sid && m.sid === x.fromSid)) : x.fromSid === fromSid;
    return scanOrphans().filter(mine).slice(0, 20);
  }
  function memberBySid(team, sid) {
    if (sid === team.leadSid) return { memberId: LEAD, sid, role: '负责人' };
    return (team.members || []).find(m => m.sid === sid) || null;
  }
  function memberById(team, id) {
    if (id === LEAD) return { memberId: LEAD, sid: team.leadSid, role: '负责人' };
    return (team.members || []).find(m => m.memberId === id && m.sid && m.status === 'active') || null;
  }
  // 投递锁按收件会话加：中层同时是两队的收件人（本队 lead、上级队 mN），两队不能同时往它里面送。
  const lockOf = (team, to) => { const sid = memberById(team, to)?.sid; return sid ? 'sid:' + sid : team.leadSid + ':' + to; };
  // 发件方身份（多级树）：中层既是自己队的负责人、又是上级队的成员。
  // --to lead 指「我的上级」（走上级队，我是成员）；--to mN 指「我的成员」（走本队，我是负责人）。不是中层时与旧口径相同。
  // 名下尚无任何成员（如招人计划待批或被驳回）时仍按上级队成员处理，不遮蔽同队兄弟通信与审批边界。
  // viaUp：中层发给上级队兄弟（hub session send 按会话路由时传入），--to mN 走上级队而不是本队。
  function callerCtx(callerSid, toId = null, viaUp = false) {
    const own = teamOfLead(callerSid), up = teamOfMember(callerSid);
    if (own && up && (toId === LEAD || viaUp || !(own.members || []).length)) return up;
    return own ? { team: own, member: { memberId: LEAD, sid: callerSid } } : up;
  }
  // 查消息类动作（read / cancel）：本队、上级队都可能有，按「本队 → 上级队」顺序找。
  function callerCtxs(callerSid) {
    const own = teamOfLead(callerSid), up = teamOfMember(callerSid);
    return [own ? { team: own, member: { memberId: LEAD, sid: callerSid } } : null, up].filter(Boolean);
  }
  // 真休眠的会话会从运行表删除：靠侧栏持久记录区分「休眠可叫醒」和「用户已关闭」。
  function offlineState(sid) {
    if (!antiStall()) return 'missing';
    try { return isResumable(sid) ? 'dormant' : 'missing'; } catch { return 'missing'; }
  }
  // 自动拉起的冷却、失败次数与提醒标记落盘在 team.revive[成员编号]，Hub 重启后照样按退避走；老数据没有就是零。
  const reviveOf = (team, id) => team.revive?.[id] || { at: 0, failures: 0, error: '' };
  function setRevive(team, id, rec) { team.revive ||= {}; team.revive[id] = rec; }
  function clearRevive(team, id) { if (!team.revive?.[id]) return false; delete team.revive[id]; return true; }
  function runtimeIssue(sid) {
    const s = sid && sessionManager.getSession(sid);
    if (!s) return null;
    try { return require('../../core/session-runtime-issue').sessionRuntimeIssue(s, undefined, { includeSelfHeal: true }); } catch { return null; }
  }
  function sessionState(sid) {
    const s = sessionManager.getSession(sid);
    if (modelWaitFor(sid)) return 'waiting-model';
    if (!s) return offlineState(sid);
    if (s.status === 'dormant') return 'dormant';
    return sessionManager.isAgentTurnActive(sid) ? 'running' : 'idle';
  }

  // 个人账号的并发名额按全 Hub 算：多个负责人共用同一个号。
  function personalSlotsFull(target) {
    // 用户在启动中心手动挂进来的成员是用户自己开的会话，不受个人账号同时干活名额约束，也不占名额。
    if (target?.manual || target?.account !== PERSONAL_ACCOUNT_ID) return false;
    let busy = 0;
    for (const team of teams.values()) for (const m of team.members || []) {
      if (m.manual || m.account !== PERSONAL_ACCOUNT_ID || m.status !== 'active' || !m.sid || m.sid === target.sid) continue;
      if (sessionState(m.sid) === 'running' || sending.has(lockOf(team, m.memberId)) || now() - (personalClaims.get(m.sid) || 0) < PERSONAL_CLAIM_MS) busy++;
    }
    return busy >= PERSONAL_MEMBER_LIMIT;
  }
  // ---- 球在谁手里（2026-12-06 从上游版本移植，供【待验收】提醒用）----
  // 派活（ask）：负责人发给该成员的正式消息（非 --note/passive、非抄送），以及 Hub 送的开工任务书；
  // 回报（reply）：该成员发给负责人的交卷，或带结果/问题的消息。两者都按「最近一条」记在成员记录上
  //（lastAsk / lastReply），消息列表会被裁剪，不能只靠它；记录指向的消息被撤回、失败时按现存消息重算。
  const DEAD_STATES = new Set(['cancelled', 'failed', 'returned', 'forwarded']);
  const isAsk = (x, id) => x.to === id && !x.copy && !x.passive && !x.nudgeKey && (x.from === LEAD || (x.from === 'hub' && x.kickoff && !x.noAsk));
  // 有效回报：交卷，或带结果/问题的消息；只回一句「收到 / 待命」不算，免得 20 分钟后叫醒负责人「待验收」。
  const RESULT_HINT_RE = /结论|结果|完成|做完|做好|改好|修好|搞定|通过|失败|报错|已修|已改|提交|SHA|\b[0-9a-f]{7,40}\b|证据|路径|[A-Za-z]:[\\/]|\.(?:md|log|txt|json|html|png|js|py)\b|卡住|阻塞|[?？]/i;
  const substantive = text => { const t = String(text || '').trim(); return t.length >= 30 || RESULT_HINT_RE.test(t); };
  const isReply = (x, id) => x.from === id && x.to === LEAD && !x.copy && (x.deliver || substantive(x.text));
  function trackConvo(team, item) {
    const ask = item.to !== LEAD && isAsk(item, item.to);
    const reply = item.to === LEAD && item.from !== 'hub' && item.from !== LEAD && isReply(item, item.from);
    if (!ask && !reply) return;
    const rec = (team.members || []).find(m => m.memberId === (ask ? item.to : item.from));
    if (!rec) return;
    if (ask) rec.lastAsk = { id: item.id, seq: item.seq, at: item.at };
    else rec.lastReply = { id: item.id, seq: item.seq, at: item.at, ...(item.deliver ? { deliver: true } : {}) };
  }
  function convoPart(team, m, key) {
    const pred = key === 'lastAsk' ? isAsk : isReply;
    const rec = m[key];
    const msgs = team.messages || [];
    const msg = rec && msgs.find(x => x.id === rec.id);
    const view = x => ({ id: x.id, seq: x.seq, at: Number(x.at) || 0, sentAt: Number(x.sentAt) || 0, state: x.state, deliver: !!x.deliver });
    if (rec && !msg) return { ...rec, state: 'sent', sentAt: Number(rec.sentAt) || 0 }; // 已裁剪的只会是送达过的
    if (msg && !DEAD_STATES.has(msg.state)) return view(msg);
    let last = null;
    for (const x of msgs) if (pred(x, m.memberId) && !DEAD_STATES.has(x.state) && (!last || (Number(x.at) || 0) >= (Number(last.at) || 0))) last = x;
    return last ? view(last) : null;
  }
  // 返回 { ask, reply, askAt, replyAt }：askAt 取送达时刻（还没送到取入队时刻），replyAt 取成员发出时刻。
  const askDelivered = ask => !!ask && ask.state === 'sent';
  function convo(team, m) {
    const ask = convoPart(team, m, 'lastAsk'), reply = convoPart(team, m, 'lastReply');
    return { ask, reply, askAt: ask ? (ask.sentAt || ask.at) : 0, replyAt: reply ? reply.at : 0 };
  }

  function publicView(team) {
    return {
      leadSid: team.leadSid, createdAt: team.createdAt, updatedAt: team.updatedAt,
      members: (team.members || []).map(m => ({ memberId: m.memberId, sid: m.sid, role: m.role, kind: m.kind, account: m.account || '', ...(m.account === PERSONAL_ACCOUNT_ID ? { sharedNote: PERSONAL_SHARED_NOTE } : {}), title: m.title, status: m.status, state: m.status === 'dismissed' ? 'dismissed' : sessionState(m.sid), reason: modelWaitFor(m.sid)?.reason || '', ...(m.model ? {model:m.model} : {}), ...(m.manual ? { manual: true } : {}),
        ...(m.dismissReason ? { dismissReason: m.dismissReason } : {}), ...(m.replyModel ? { replyModel: m.replyModel } : {}), ...(m.modelMismatch ? { modelMismatch: true } : {}),
        ...(m.replyModelUnverified ? { replyModelUnverified: true } : {}),
          ...(m.deliveredAt ? { delivered: true } : {}), ...(m.access === 'read' ? { access: 'read' } : {}) })),
      plans: (team.plans || []).map(p => ({ id: p.id, status: p.status, goal: p.goal, members: p.members, submittedAt: p.submittedAt, decidedAt: p.decidedAt || 0, note: p.note || '',
        ...(p.race ? { race: true, task: p.task || '', raceState: p.raceState || '', ...(p.raceCard ? { raceCard: p.raceCard } : {}) } : {}) })),
      grants: (team.grants || []).slice(),
      // 事项黑板要的结构化字段只给界面（不进 hub-team status 给模型看），且只带近 24 小时的消息。
      messages: (team.messages || []).map(m => ({ ...deliveryView(team, m), ...(now() - (Number(m.at) || 0) < BOARD_RECENT_MS ? boardFields(m) : {}) })),
      ...(Array.isArray(team.consensus) && team.consensus.length ? { consensus: team.consensus.slice(-CONSENSUS_MAX) } : {}),
      ...(team.boardClosedAt ? { boardClosedAt: team.boardClosedAt } : {}),
    };
  }
  // ---- 事项黑板（2026-12-22 轻量版）：用户在负责人进展条上拍板后记成共识；「收尾本轮」收起已交付项 ----
  // 只认界面传来的结构化选择（标题 + 选项原文），不从自由文本里猜。同一标题以最新一次为准，最多留 CONSENSUS_MAX 条。
  function boardRecord({ leadSid, items, by = 'user' } = {}) {
    const team = teamOfLead(String(leadSid || ''));
    if (!team) throw Error('不是负责人会话，或团队已不存在');
    const list = (Array.isArray(items) ? items : []).slice(0, 16)
      .map(x => ({ title: clip(String(x?.title || '').replace(/\s+/g, ' ').trim(), 2000), choice: clip(String(x?.choice || '').replace(/\s+/g, ' ').trim(), 2000) }))
      .filter(x => x.title && x.choice);
    if (!list.length) throw Error('没有可记录的决定');
    const at = now();
    const kept = (team.consensus || []).filter(c => !list.some(x => x.title === c.title));
    team.consensus = kept.concat(list.map(x => ({ ...x, at, by: by === 'manual' ? 'manual' : 'user' }))).slice(-CONSENSUS_MAX);
    save(team);
    return { recorded: list.length, total: team.consensus.length };
  }
  function boardClose({ leadSid } = {}) {
    const team = teamOfLead(String(leadSid || ''));
    if (!team) throw Error('不是负责人会话，或团队已不存在');
    team.boardClosedAt = now();
    save(team);
    return { closedAt: team.boardClosedAt };
  }
  // 成员开工时附上团队已定事项（新成员不必再问一遍）。
  function consensusLines(team) {
    const list = (team.consensus || []).slice(-8);
    return list.length ? ['团队已定（用户拍板，照此执行）：', ...list.map(c => `- ${c.title}：${c.choice}`), ''] : [];
  }
  function listTeams() { load(); return [...teams.values()].map(publicView); }

  // ---- 计划 ----
  function rejectTuning(raw) {
    const fields = ['model', 'effort', 'codexSpeedTier', 'fastMode', 'speed']
      .filter(key => key !== 'model' && Object.hasOwn(raw || {}, key));
    if (fields.length) throw Error(`公司组队计划只支持选择账号和模型，不能指定 ${fields.join(' / ')}；去掉这些字段。如需指定 DeepSeek 模型，请先跑 accounts，从该账号的 models 中选择并填写 model 字段；不要用 effort、fastMode 选模型`);
  }
  function normalizePlan(args, team, checkCapacity = true, lead = null) {
    rejectTuning(args);
    const goal = String(args.goal || '').trim();
    const list = Array.isArray(args.members) ? args.members : [];
    if (!goal) throw Error('计划要写 goal：这批人一起要完成什么');
    if (!list.length) throw Error('计划至少招 1 人：members 是数组，每项写 role、task，可选 title、cwd、kind、account、model');
    const race = args.race === true, raceTask = String(args.task || '').trim();
    if (race && !raceTask) throw Error('赛马计划要写 task：所有参赛者做的同一道题（长的写任务书路径）');
    if (race && list.length < 2) throw Error('赛马至少 2 位参赛者');
    const active = occupiedSlots(team);
    if (checkCapacity && active + list.length > MAX_MEMBERS) throw Error(`每位负责人最多 ${MAX_MEMBERS} 名成员（现有 ${active} 名）`);
    const accountList=listAccounts();
    const coding = driver.enabled();
    const inherited = coding ? codingSources.inherited(lead) : '';
    let sources;
    let backendList=null;
    const backendOf=kind=>(backendList||(backendList=listBackends()||[])).find(b=>b.kind===kind);
    return { goal, ...(race ? { race: true, task: raceTask } : {}), members: list.map((raw, i) => {
      rejectTuning(raw);
      const role = String(raw?.role || (race ? `赛马参赛（${String(raw?.model || raw?.account || '默认模型').trim()}）` : '')).trim();
      const task = String(raw?.task || (race ? raceTask : '')).trim();
      const kind = TeamBackends.resolveKind(raw?.kind || 'codeagent');
      if (!role || !task) throw Error(`第 ${i + 1} 人要写 role（分工）和 task（开工任务，可写任务书路径）`);
      if (!allowedKinds.includes(kind)) throw Error(`第 ${i + 1} 人的 kind「${String(raw?.kind)}」不可用；可选 ${allowedKinds.join(' / ')}，不写就是 codeagent。DeepSeek、GLM 等模型写在 CodeAgent 成员的 model 里，先跑 accounts 从账号 models 中选`);
      let account = kind === 'codeagent' ? String(raw?.account || accountList.recommendedId || '').trim() : '';
      let model='', source='', sourceDefault='';
      if (coding && kind === 'codeagent' && raw?.source) throw Error('CodeAgent 按账号选择模型。要用部门或免费 API，请选择 DSH、Claude Code 或 Codex。');
      if (kind !== 'codeagent') {
        const label = TeamBackends.LABELS[kind] || kind;
        if (coding) source = String(raw?.source || inherited).trim();
        const backend = source ? codingSources.forBackend(backendOf(kind), sources ||= codingSources.list(getHubDataDir()), source) : backendOf(kind);
        if (source) sourceDefault = backend?.defaultModel || '';
        if (String(raw?.account || '').trim()) throw Error(`第 ${i + 1} 人的 ${label} 不点名账号：它按启动中心配好的线路启动；把 account 删掉再提交`);
        const issue = memberBackendIssue(kind, () => backend);
        if (issue?.code === 'missing') throw Error(`第 ${i + 1} 人的 ${label} 在这台电脑上不可用；先跑 accounts 看 backends，或改用 CodeAgent`);
        if (issue) throw Error(`第 ${i + 1} 人的 ${label} 还不能用：${issue.reason}；先跑 accounts 看 backends，或改用 CodeAgent`);
        model = String(raw?.model || '').trim();
        if (model && !require('../../core/codeagent-models').isSafeModelId(model)) throw Error(`第 ${i+1} 人的模型名称无效`);
        if (model) {
          const same = require('../../core/model-name-match').findSame(model, backend.models || []);
          if (!same) throw Error((backend.models || []).length
            ? `第 ${i + 1} 人的模型 ${model} 不在 ${label} 这条线路（${backend.routeLabel}）的可选模型里；从 accounts 的 backends.models 选：${backend.models.slice(0, 12).join(' / ')}`
            : `第 ${i + 1} 人的 ${label} 沿用${backend.routeLabel}，计划里不能指定模型；把 model 删掉再提交`);
          model = same;
        }
      } else {
        const rows=accountList.rows || [];
        let row=rows.find(a=>a.id===account);
        if (coding && raw?.model && !raw?.account) {
          const match = a => a?.usable && require('../../core/model-name-match').findSame(String(raw.model).trim(), a.models || []);
          if (!match(row)) {
            const available = rows.find(match);
            if (available) { row = available; account = available.id; }
          }
        }
        // 点名的号和个人账号（或号池里另一个号）是同一个人：换成那个本尊，单号也能组队，不再报「重复」。
        // 只有号池这份本身已登录、没暂停时才换；暂停或登录过期的按原因拒绝，不借本尊绕过暂停。
        if(row&&!row.usable&&row.sameAs){
          const hint=accountList.recommendedId?`，请省略 account 用推荐的 ${accountList.recommendedId}`:'';
          if(row.paused)throw Error(`第 ${i+1} 人的号池账号不可用（暂停中：这个号在号池里被暂停或避让，暂停期间不分配给成员）${hint}`);
          if(row.state!=='ready')throw Error(`第 ${i+1} 人的号池账号不可用（未登录：${row.state==='expired'?'这个号在号池里的登录已过期':'这个号在号池里没有可用登录'}，请先在「Token」页重新登录）${hint}`);
          const same=rows.find(a=>a.id===row.sameAs&&a.usable);
          if(same){row=same;account=same.id;}
        }
        if(row?.personal&&!row.usable)throw Error(`第 ${i+1} 人没有可用账号：${row.unavailableReason || '个人账号暂不可用'}`);
        if(!row || !row.usable)throw Error(`第 ${i+1} 人的号池账号不可用${row?.unavailableReason ? '（' + row.unavailableReason + '）' : ''}，请用 accounts 查看并选择可用账号${accountList.recommendedId ? '，或省略 account 用推荐的 ' + accountList.recommendedId : ''}`);
        model=String(raw?.model || '').trim();
        if(model&&!require('../../core/codeagent-models').isSafeModelId(model))throw Error(`第 ${i+1} 人的模型名称无效`);
        // Valid model intent is resolved by the shared creation policy after approval.
        // Account availability and model syntax are still checked before approval.
        // 同一模型的不同写法（线路前缀、内部 id、菜单显示名）换成账号清单里的写法（core/model-name-match.js）。
        if (model) {
          const same = require('../../core/model-name-match').findSame(model, row.models || []);
          if (coding && !same && row.modelsAuthoritative && row.models?.length)
            throw Error(`第 ${i+1} 人的账号没有指定型号 ${model}。请用 hub team accounts 查看可选型号，尚未创建。`);
          model = same || model;
        }
      }
      const cwd = String(raw?.cwd || '').trim();
      if (cwd && !fs.existsSync(cwd)) throw Error(`第 ${i + 1} 人的工作目录不存在：${cwd}`);
      const access = raw?.access == null || raw.access === '' ? 'write' : String(raw.access).trim().toLowerCase();
      if (access !== 'read' && access !== 'write') throw Error(`第 ${i + 1} 人的 access 只能写 read 或 write`);
      // 单个成员显式指定运行方式（card 卡片 / pty 终端），覆盖设置里的 runtime.memberRunMode（core/codeagent-run-mode.js memberCardOpts）。
      const runMode = raw?.runMode == null || raw.runMode === '' ? '' : String(raw.runMode).trim().toLowerCase();
      if (runMode && runMode !== 'card' && runMode !== 'pty') throw Error(`第 ${i + 1} 人的 runMode 只能写 card 或 pty`);
      // 卡片成员默认只带与工作目录相关的 MCP 加 read-KIA；要完整用户 MCP 时写 "mcp": "full"（core/member-card-serve.js）。
      const mcp = raw?.mcp == null || raw.mcp === '' ? '' : String(raw.mcp).trim().toLowerCase();
      if (mcp && mcp !== 'full') throw Error(`第 ${i + 1} 人的 mcp 只能写 full`);
      return { role, task, kind, account, cwd, title: String(raw?.title || role).trim().slice(0, 40), model,
        ...(source ? { source, sourceDefault } : {}),
        ...(raw?.fresh === true ? { fresh: true } : {}), ...(raw?.worktree === false ? { worktree: false } : {}), ...(access === 'read' ? { access } : {}),
        ...(runMode ? { runMode } : {}), ...(mcp ? { mcp } : {}) };
    }) };
  }
  function memberPlanKey(spec, callerSid) {
    const cwd = path.resolve(spec.cwd || sessionManager.getSession(callerSid)?.cwd || '.');
    return JSON.stringify([spec.role, spec.task, spec.kind, spec.account, spec.model, spec.title,
      process.platform === 'win32' ? cwd.toLowerCase() : cwd, spec.fresh === true, spec.worktree !== false,
      ...(driver.enabled() && (spec.source || spec.access || spec.runMode || spec.mcp) ? [spec.source || '', spec.access || 'write', spec.runMode || '', spec.mcp || ''] : [])]);
  }
  function removeDuplicates(plan, team, callerSid, requestedKeys) {
    const candidates = new Map(), duplicates = [];
    const keys = plan.members.map(m => requestedKeys.get(m));
    for (const p of team?.plans || []) {
      const age = now() - p.submittedAt;
      if (age < 0 || age >= PLAN_DEDUPE_MS || !['pending', 'approved'].includes(p.status)) continue;
      // 新版计划会撤回旧待批单；待批项只能整单复用，部分过滤会把旧任务一起撤掉。
      const storedKeys = p.memberKeys || p.members.map(m => memberPlanKey(m, callerSid));
      if (p.status === 'pending' && (storedKeys.length !== keys.length || !storedKeys.every((key, i) => key === keys[i]))) continue;
      for (let i = 0; i < p.members.length; i++) {
        const spec = p.members[i], member = team.members.find(m => m.memberId === spec.memberId);
        if (p.status === 'approved' && !['active', 'creating'].includes(member?.status)) continue;
        const key = p.memberKeys?.[i] || memberPlanKey(spec, callerSid);
        if (!candidates.has(key)) candidates.set(key, []);
        candidates.get(key).push({ planId: p.id, ...(spec.memberId ? { memberId: spec.memberId } : {}), title: spec.title });
      }
    }
    // 叫回的老成员不进 plan.members、不写 memberKeys：在成员上记下叫回时的指纹，10 分钟内重交同一计划按重复处理。
    for (const m of team?.members || []) {
      const age = now() - (m.recalledAt || 0);
      if (!m.recalledKey || m.status !== 'active' || age < 0 || age >= PLAN_DEDUPE_MS) continue;
      if (!candidates.has(m.recalledKey)) candidates.set(m.recalledKey, []);
      candidates.get(m.recalledKey).push({ memberId: m.memberId, title: m.title, recalled: true });
    }
    plan.members = plan.members.filter(spec => {
      const matches = candidates.get(requestedKeys.get(spec));
      if (!matches?.length) return true;
      duplicates.push(matches.shift());
      return false;
    });
    return duplicates;
  }
  async function propose(callerSid, args) {
    // 只读和权限校验在计划去重、审批或创建成员之前完成。
    const midRecruit = teamOfMember(callerSid);
    const source = sessionManager.getSession(callerSid);
    if (midRecruit?.member?.access === 'read' || source?.memberAccess === 'read') throw Error('只读成员不能招人；需要人手请用 send --to lead 向上级提');
    if (driver.readOnly(source)) throw Error('当前负责人会话处于只读或计划模式，不能招人；请切回可写模式后再提交计划');
    const registeredLead = !!teamOfLead(callerSid)?.registered;
    if ((!canLead(source) && !registeredLead) || (midRecruit && baseKindOf(source) !== 'codeagent' && !registeredLead)) {
      if (driver.enabled() && !midRecruit) throw Error('请从本机普通 CodeAgent、DSH、Claude Code 或 Codex 会话发起组队，检查公司模型和会话权限。');
      throw Error(midRecruit ? `只有 CodeAgent 会话能当负责人招人；你是 ${TeamBackends.LABELS[baseKindOf(sessionManager.getSession(callerSid))] || '非 CodeAgent'} 成员，需要人手请用 send --to lead 向上级提` : '组队请从 CodeAgent 会话提交计划');
    }
    // 只读成员（审查）不能招人：招来的成员默认可写，等于绕过只读守卫（与 hub session new 同口径）。
    depthGuard(callerSid, '招人'); // 层数按树实时算：已在最底层就不能再招，不建计划
    let team = teamOfLead(callerSid);
    require('../../core/secret-guard').assertPlanFree(args);
    const plan = normalizePlan(args, team, false, source);
    const manual = driver.needsPlanApproval(source);
    // 默认选号是用户的 auto 意图；推荐号会随新成员活跃数轮换，不能参与重试指纹。
    const requestedKeys = new Map(plan.members.map((m, i) => [m, memberPlanKey({ ...m,
      account: String(args.members[i]?.account || '').trim() ? m.account : '' }, callerSid)]));
    const duplicates = removeDuplicates(plan, team, callerSid, requestedKeys);
    if (!plan.members.length) return { ok: true, status: 'duplicate', duplicates,
      note: '10 分钟内相同计划已提交，没有重复招人；先用 status 核对原计划和成员，失败项可单独重交。' };
    if (occupiedSlots(team) + plan.members.length > MAX_MEMBERS) throw Error(`每位负责人最多 ${MAX_MEMBERS} 名成员（现有 ${occupiedSlots(team)} 名）`);
    const recalled = [], hints = [];
    // 待人工批准的组队请求不能在弹出审批前直接叫回老成员。
    if (team && !manual && antiStall() && !plan.race) {
      const { planRecalls, recallText } = require('./recall-match');
      const sessionInfo = sid => {
        const live = sessionManager.getSession(sid);
        if (!live && !isResumable(sid)) return null;
        const saved = getSessionMetadata(sid);
        // CodeAgent 的占用值也可能只在侧栏记录里；运行表缺值时补齐，未知仍按新人处理。
        const s = live ? { ...saved, ...live, contextPct: live.contextPct ?? saved?.contextPct } : saved;
        return s ? { ...s, exists: true, inOtherTeam: !!(teamOfLead(sid) || teamOfMember(sid)) } : null;
      };
      const keep = [];
      for (const d of planRecalls(plan.members, team, { now: now(), leadCwd: sessionManager.getSession(callerSid)?.cwd, sessionInfo })) {
        const spec = plan.members[d.index];
        const rec = d.action === 'recall' && team.members.find(m => m.memberId === d.memberId);
        if (rec && (!driver.enabled() || require('./reply-identity').canRecall(spec, rec))) {
          try {
            send(callerSid, { to: d.memberId, message: recallText(spec, rec) });
            if (rec) { rec.recalledKey = requestedKeys.get(spec); rec.recalledAt = now(); }
            recalled.push({ memberId: d.memberId, insteadOf: spec.title, reason: d.reason });
            continue;
          } catch (error) { hints.push({ memberId: d.memberId, for: spec.title, reason: `叫回未成功（${error.message}），按计划新招` }); }
        } else if (d.action === 'hint') hints.push({ memberId: d.memberId, for: spec.title, reason: d.reason });
        keep.push(spec);
      }
      plan.members = keep;
    }
    const raceQueueNote = plan.race ? TeamRace.personalQueueNote(plan, PERSONAL_ACCOUNT_ID, PERSONAL_MEMBER_LIMIT, raceStragglerCtx()()) : '';
    const reuse = r => ({ ...r, ...(duplicates.length ? { duplicates } : {}), ...(recalled.length ? { recalled } : {}), ...(hints.length ? { hints,
      hintNote: '岗位相近的老成员可用 send --to 编号 叫回；明确要新人时在计划项中加 fresh: true。' } : {}),
      ...(raceQueueNote ? { raceQueueNote, note: `${r.note || ''}${raceQueueNote}` } : {}) });
    if (!plan.members.length) {
      for (const p of team.plans) if (p.status === 'pending') { p.status = 'withdrawn'; p.decidedAt = now(); p.note = '负责人改为叫回原成员'; }
      save(team);
      return reuse({ ok: true, status: 'recalled', note: '已叫回原会话，新任务已排队；没有新建成员。' });
    }
    if (!team) {
      team = { leadSid: callerSid, createdAt: now(), updatedAt: now(), plans: [], members: [], grants: [], messages: [] };
      teams.set(callerSid, team);
    }
    for (const p of team.plans) if (p.status === 'pending') { p.status = 'withdrawn'; p.decidedAt = now(); p.note = '负责人提交了新版计划'; }
    // 保留请求时的指纹；批准会填写实际模型和 worktree，不能拿变更后的值比对重试。
    const item = { id: newId('plan'), status: 'pending', ...plan, memberKeys: plan.members.map(m => requestedKeys.get(m)), submittedAt: now() };
    if (manual) item.requiresApproval = true;
    team.plans.push(item);
    save(team);
    if (!manual && autoApproveLeads()) {
      // 与界面批准走同一条 decide：账号、模型、成员上限的校验和报错完全一致；校验不过时计划留在待批准。
      let result;
      try { result = await decide({ leadSid: callerSid, planId: item.id, approve: true, note: '', byRule: true }); }
      catch (error) { throw Error(`${error.message || error}（未自动批准：计划留在侧栏「待批准」，可修改后重新提交，或由${approver}在界面处理）`); }
      // 界面批准由 team:decide 的 IPC 记入个人足迹；自动批准不经过 IPC，在这里补记（#3145）。记不上不影响组队。
      try { deps.onAutoApproved?.(); } catch (error) { logger.warn?.('[team] 足迹没记上：', error.message); }
      if (midRecruit) recruitCopy(midRecruit, team, item, result);
      return reuse({ ...result, planId: item.id, note: `已按规则自动批准；账号与模型已按号池校验。设置里可关掉「负责人组队自动批准」改回人工批准。${result.sharedAccountNote || ''}` });
    }
    if (midRecruit) recruitCopy(midRecruit, team, item, null);
    return reuse({ planId: item.id, status: 'pending', note: `计划已提交，等${approver}在 Hub 侧栏（你这个会话那一行的「待批准」）批准。批准前不会建任何会话；批准或驳回的结果会作为一条消息发给你。` });
  }

  // 成员招人（成为中层）时给它的上级留一行抄送（不叫醒，随上级下一批消息送达）：「X 招了 Y：做什么」。
  function recruitCopy(membership, team, plan, result) {
    try {
      const names = (result?.created || []).concat(result?.queued || []).map(id => { const m = team.members.find(x => x.memberId === id); return m ? `${id} ${m.title}` : id; });
      const who = names.length ? names.join('、') : `${plan.members.length} 人（计划待批准）`;
      enqueue(membership.team, 'hub', LEAD, `${membership.member.memberId}（${membership.member.title || ''}）招了 ${who}：${String(plan.goal || '').replace(/\s+/g, ' ').slice(0, 120)}。它现在是中层，这些人挂在它名下。`, { wake: false, passive: true });
    } catch (error) { logger.warn?.('[team] 招人抄送失败', error.message); }
  }
  // 只由界面调用（main/ipc/team-handlers.js）：用户点批准或驳回。
  function occupiedSlots(team) { return (team?.members || []).filter(m => !m.manual && !['dismissed', 'failed', 'interrupted'].includes(m.status)).length; }
  function decide(request) {
    if (frozen) return Promise.reject(Error('Hub 正在关闭'));
    const previous = decisions.get(request.leadSid);
    const result = previous ? previous.catch(() => {}).then(() => decideNow(request)) : decideNow(request);
    decisions.set(request.leadSid, result);
    const clear = () => { if (decisions.get(request.leadSid) === result) decisions.delete(request.leadSid); };
    result.then(clear, clear);
    return result;
  }
  async function decideNow({ leadSid, planId, approve, note = '', edits = null, byRule = false }) {
    if (frozen) throw Error('Hub 正在关闭');
    const team = teamOfLead(leadSid);
    const plan = team?.plans.find(p => p.id === planId);
    if (!plan || plan.status !== 'pending') throw Error('这份计划已经处理过或不存在');
    note = String(note || '').trim();
    if (approve) depthGuard(leadSid, '批准招人'); // 等批准期间它可能被挂到了更深的位置：按树复核一次
    if (!approve) {
      plan.status = 'rejected'; plan.decidedAt = now(); plan.note = note;
      save(team);
      enqueue(team, 'hub', LEAD, `${approver}驳回了招人计划 ${plan.id}${note ? '：' + note : ''}。按意见修改后可重新提交。`, { wake: true });
      return { ok: true, status: 'rejected' };
    }
    // 人工批准前用当前会话复核，计划落盘后即使重开也不能走自动批准。
    const lead = sessionManager.getSession(leadSid);
    const manual = driver.needsPlanApproval(lead);
    if ((plan.requiresApproval || manual) && (byRule || !manual || teamOfMember(leadSid))) {
      throw Error('此计划需要原 Codex 会话保持「编辑前确认」，并在侧栏人工批准。');
    }
    // 提交与人工批准之间，用户可能改成计划模式；未启动的成员不能沿用旧写权限。
    // 会话刚休眠时也要检查落盘的只读权限，不能用保存的配置代替在线的 Codex 人工确认。
    if (driver.enabled() && (driver.readOnly(lead || recallableSession(leadSid)) || teamOfMember(leadSid)?.member?.access === 'read' ||
        (lead && baseKindOf(lead) !== 'codeagent' && !canLead(lead) && !team?.registered))) {
      throw Error('负责人的会话或权限已变化。请回到可组队的原会话确认，或驳回这份计划。');
    }
    const occupied = occupiedSlots(team);
    if (occupied + plan.members.length > MAX_MEMBERS) throw Error(`每位负责人最多 ${MAX_MEMBERS} 名成员（已有及创建中 ${occupied} 名，本计划 ${plan.members.length} 名），无法批准`);
    // 批准时核对当前账号状态；公司版还允许修改模型，分工和任务保持计划内容。
    {
      // Revalidate the edited account/model and current pool state before any
      // member is created. A stale approval must not fall back to another kind.
      const members=plan.members.map((m,i)=>({...m,...(typeof edits?.[i]?.account==='string'?{account:edits[i].account}:{}),
        ...(typeof edits?.[i]?.model==='string'?{model:edits[i].model}:{})}));
      plan.members=normalizePlan({...plan,members},team).members;
    }
    plan.status = 'approved'; plan.decidedAt = now(); plan.note = note;
    if (byRule) plan.approvedByRule = true;
    // 首个 await 前预留本计划全部编号和名额，落盘后才启动会话。
    let nextId = Math.max(0, ...team.members.map(m => Number(m.memberId.slice(1)) || 0));
    for (const spec of plan.members) {
      spec.memberId = 'm' + (++nextId); spec.status = 'creating';
      team.members.push({ memberId: spec.memberId, sid: null, role: spec.role, kind: spec.kind,
        account: spec.account, title: spec.title, planId: plan.id, status: 'creating', model: spec.model,
        ...(driver.enabled() && spec.model ? { requestedModel: spec.model } : {}), ...(spec.access === 'read' ? { access: 'read' } : {}) });
    }
    save(team);
    const created = [], failed = [], modelFallbacks = [];
    for (const spec of plan.members) {
      if (frozen) break; // 未启动的名额留 creating，重启时转 interrupted 并通知负责人。
      const memberId = spec.memberId;
      const member = team.members.find(m => m.memberId === memberId);
      try {
        // 未选模型时沿用所选账号的默认模型；个人账号和普通个人会话走同一条启动路径。
        const baseCwd = spec.cwd || lead?.cwd || undefined;
        // 工作目录是 git 仓库主目录时替成员建独立 worktree；同步预检不命中的成员不进异步流程，开工时序不变。
        const worktree = (!deps.prepareWorktree && !MemberWorktree.mayNeedWorktree({ cwd: baseCwd, enabled: spec.worktree })) ? null
          : await prepareWorktree({ cwd: baseCwd, memberId, leadSid, enabled: spec.worktree, now: now() }).catch(error => ({ error: error.message, repo: baseCwd }));
        // 建好就落盘：进程这时退出，重启后也知道这份 worktree 属于谁（Codex 审查 P2）。
        if (worktree) { member.worktree = worktree; spec.worktreeInfo = worktree; save(team); }
        // 等 git 期间 Hub 开始关闭：不再建会话，名额留 creating，重启时按 interrupted 通知负责人（Codex 审查 P1）。
        if (frozen) break;
        // 等 git 期间负责人可能被挂到更深处：建会话前按树再复核一次 3 级。
        depthGuard(leadSid, '建成员');
        // hubTeamMember：成员的系统提示不带组队指路（core/team-guide.js），成员不能再招人。Members skip the team guide.
        // memberGuard：启动叠加文件里挂上成员危险动作硬拦（core/workspace-guard.js、main/team/member-guard.js；hook 只对支持的后端生效）。
        const codeagent = spec.kind === 'codeagent';
        const opts = { cwd: worktree?.path || baseCwd, title: spec.title, workspaceLabel: spec.title, openInBackground: true, hubTeamMember: true, memberGuard: true,
          ...codingSources.launch(spec.source),
          // 按次确认的负责人批准后，成员仍需确认。只读成员还保留原有的写入限制。
          ...(manual || (driver.enabled() && spec.access === 'read' && ['codex','deepseek-acp'].includes(spec.kind))
            ? { permissionMode: 'default' } : {}),
          ...(!codeagent ? {} : spec.account === PERSONAL_ACCOUNT_ID ? { codeagentAccount: 'personal' } : { codeagentAccount: 'pool', codeagentPoolPick: spec.account }),
          // CodeAgent 成员走卡片还是终端：runtime.memberRunMode 与计划里的 runMode（core/codeagent-run-mode.js memberCardOpts）。
          ...require('../../core/codeagent-run-mode').memberCardOpts(spec.kind, getConfig() || {}, { explicit: spec.runMode }),
          // 计划显式写 "mcp": "full"：卡片成员用完整用户 MCP（memberMcpScope），同时按 full 档位启动——
          // Claude 等没传档位时按 none 起（包2#3），不透传档位的话这一句对它们会静默失效（包2返工#4）。
          // 同时把 Hub 小工具（w3、OneBox、邮件等）照改前的条件全挂（包2 第二版：没写的成员默认都不挂）。
          ...(spec.mcp === 'full' ? { memberMcpScope: 'full', mcpProfile: 'full', hubTools: require('../../core/hub-tools-mcp/selection').KEYS.slice() } : {}),
          // 成员开在 worktree 里时，原仓库按目录登记的 MCP 一并算「相关」（卡片成员只带相关 MCP，core/member-card-serve.js）。
          ...(worktree?.path && baseCwd && worktree.path !== baseCwd ? { memberMcpRoots: [baseCwd] } : {}),
          modelCreationContext: `负责人 ${lead?.title || leadSid} / 新成员 ${spec.title || spec.role}` };
        // 点名的型号：没有就报错并说明可选型号，由下面的 catch 回给负责人，不换别的。
        if (spec.model) { opts.model = spec.model; if (codeagent) opts.codeagentModelPick = true; else opts.strictModel = true; }
        else if (spec.source && spec.sourceDefault) opts.model = spec.sourceDefault;
        let session;
        try { session = await createSession({ kind: spec.kind, opts }); }
        catch (error) {
          // 指定的模型没选上不让成员缺席：退回账号默认模型再建一次，并给负责人一行说明；默认模型也建不成才算失败。
          // 只有明确的「模型不可用」才退回默认模型；登录、CLI 启动、目录与权限等错误原样报出。
          // 用户在模型确认里点了取消（或确认界面中途丢失）是明确的「不建」，照旧不建。
          // 退回默认模型只对 CodeAgent：其他后端的模型表来自它这条线路，选不中原样报出。
          if (driver.enabled() || !codeagent || !spec.model || frozen || error?.notCreated || error?.stopped || !modelUnavailable(error)) throw error;
          const { model: _model, codeagentModelPick: _pick, ...plain } = opts;
          session = await createSession({ kind: spec.kind, opts: plain });
          modelFallbacks.push(`${spec.title}：模型 ${spec.model} 没选上（${String(error?.message || error).slice(0, 120)}），已用账号默认模型建会话`);
          spec.model = ''; member.model = '';
          if (session?.id) sendToRenderer('session-notice', { sessionId: session.id, level: 'warning', message: modelFallbacks[modelFallbacks.length - 1] });
        }
        if (!session?.id) throw Error('Hub 没返回新会话');
        const launched = session.fixedModel || session.currentModel?.id;
        if (member.requestedModel && require('./reply-identity').changedAtLaunch(member.requestedModel, launched)) {
          // 会话及新建目录都保留，但不把任务交给其他模型，也不改点名记录。
          sessionManager.updateSessionMeta?.(session.id, { hubTeamMember: false });
          throw Error('启动模型与点名的 ' + member.requestedModel + ' 不一致，未发送任务。请核对侧栏会话 ' + shortId(session.id) + '。');
        }
        // 建会话期间负责人被挂到更深处：落盘前再复核，超过 3 级就不挂（会话留在侧栏顶层，由负责人处理）。
        try { depthGuard(leadSid, '新成员挂入'); }
        catch (error) {
          // 会话已建出却挂不进队：撤成员标记（同 attachMember），把会话号告诉负责人，不留无主的「成员」会话。
          try { sessionManager.updateSessionMeta?.(session.id, { hubTeamMember: false }); } catch (e) { logger.warn?.('[team] 撤成员标记失败', session.id, e.message); }
          error.message += `；已建出的会话 ${shortId(session.id)}（${session.id}）留在侧栏顶层，可直接用或关掉`;
          throw error;
        }
        const account = spec.account || session.codeagentPoolAccount;
        const actualModel = member.requestedModel || launched || spec.model;
        if (actualModel) { spec.model = actualModel; member.model = actualModel; }
        Object.assign(member, { sid: session.id, account: account || '', joinedAt: now(), status: 'active' });
        spec.status = 'created'; spec.sid = session.id;
        save(team);
        created.push(member);
        enqueue(team, LEAD, memberId, kickoff(team, member, spec, plan), { kickoff: true });
        resourceNotice(team);
      } catch (error) {
        spec.status = 'failed'; spec.error = String(error.message || error);
        member.status = 'failed'; member.error = spec.error;
        failed.push(`${spec.title}：${spec.error}`); save(team);
      }
    }
    save(team);
    const roster = created.map(m => `${m.memberId} ${m.title}`).join('、');
    const sharedAccountNote = created.some(m => m.account === PERSONAL_ACCOUNT_ID) ? `用个人账号的成员：${PERSONAL_SHARED_NOTE}。同时最多 ${PERSONAL_MEMBER_LIMIT} 位在干活，其余自动排队。` : '';
    enqueue(team, 'hub', LEAD, `${byRule ? '已按规则自动批准' : approver + '批准了'}招人计划 ${plan.id}${note ? '（备注：' + note + '）' : ''}。已建成员：${roster || '无'}。` +
      (failed.length ? `未建成：${failed.join('；')}。` : '') + (modelFallbacks.length ? `模型退回默认：${modelFallbacks.join('；')}。` : '') + '已创建成员的开工任务已排队；用 status 查看全队状态。' + sharedAccountNote, { wake: true });
    return { ok: true, status: 'approved', created: created.map(m => m.memberId), failed, ...(modelFallbacks.length ? { modelFallbacks } : {}), ...(sharedAccountNote ? { sharedAccountNote } : {}) };
  }

  // 建会话时明确因模型本身不可用而失败：固定模型判定不可用（session-model-pin），或号上没有这个模型的权限。
  // 选模型熔断（CODEAGENT_MODEL_PICK_BREAKER_OPEN）是账号连续选模型失败后的暂停，不是模型不可用，原样报出。
  function modelUnavailable(error) {
    if (error?.code === 'SESSION_MODEL_UNAVAILABLE') return true;
    return /没有所选模型的权限|没有 \S+ 的权限/.test(String(error?.message || ''));
  }

  function kickoff(team, member, spec, plan) {
    return [
      `【组队开工 · 来自负责人】你是成员 ${member.memberId}（${TeamBackends.LABELS[spec.kind] || spec.kind}），分工：${spec.role}。`,
      `团队目标：${plan.goal}`,
      `你的任务：${spec.task}`,
      '',
      ...consensusLines(team),
      ...MemberWorktree.kickoffLines(member.worktree),
      ...(plan.race ? TeamRace.kickoffLines({ worktreeReady: !!member.worktree?.path }) : []),
      ...guardGuidance(spec.access, spec.kind),
      ...teamRules({ kind: spec.kind, access: spec.access, depth: tree.depthOf(team.leadSid) + 1 }),
    ].join('\n');
  }
  // kind / depth：成员的后端和它在树上的级数。CodeAgent 成员没到最底层时可以自己招人（成为中层）。
  function teamRules({ kind = '', access = '', depth = TeamTree.MAX_LEVELS } = {}) {
    const cmd = commandPath();
    if (driver.enabled()) return codingMemberRules({ cmd, read: access === 'read', deliver: antiStall(), limit: NOTICE_LIMIT,
      canHire: access !== 'read' && kind === 'codeagent' && depth < TeamTree.MAX_LEVELS });
    return [
      '通信规矩：',
      `- 向负责人汇报：\`"${cmd}" send --to lead --message "结论 + 文件路径"\`。默认留言，攒满 8 条或最老一条超过 20 分钟时负责人空闲就会收到；卡住、失败、要拍板或影响别人判断的发现，加 \`--wake\`。`,
      ...(antiStall() ? [`- 任务做完、交可验收的结果时加 \`--deliver\`（\`"${cmd}" send --to lead --deliver --message "…"\`）：负责人收到并处理完后，Hub 让你离队休眠、腾出内存；要返工负责人直接发消息，Hub 会叫醒你接着干。汇报进度、提问、卡住时不加。`] : []),
      `- 消息写结论和证据路径；超过约 ${NOTICE_LIMIT} 字自动保存完整正文，通知提供原文路径。用 read --id <消息编号> 可取原文。`,
      '- 要和其他成员直接交流，先向负责人说明原因，由负责人开放。',
      `- 看全队：\`"${cmd}" status\`。`,
      '- 在 PowerShell 里运行时，命令前加 `&`（例：`& "…hub-team.cmd" status`）。',
      kind === 'codeagent' && depth < TeamTree.MAX_LEVELS
        ? `- ${delegationGuidance()}确需并行人手时你也可以自己 propose 招人：招到的人归你管（你成为中层，上级会收到一行抄送），用 send --to m编号 派活；负责人树最多 ${TeamTree.MAX_LEVELS} 级。`
        : `- ${delegationGuidance()}你不能再招 Hub 成员。`,
      '- 普通告知无需回执；任务、合同变更、阻塞解除确认一次即可。同一提交已审过时引用原结论。',
      '- 普通收到、开工确认、纯进度和排期更新无需发消息。',
      ...RECEIPT_FORMAT,
    ];
  }

  // ---- 用户手动加成员（来源 22dff5bd、deda1cae）----
  // 启动中心选了负责人（或侧栏右键负责人「创建子会话…」）建的会话，直接挂到该负责人名下：不走招人计划，
  // 不占个人账号同时干活的名额、不计入每队人数（是用户自己开的会话）。通知负责人；给成员发组队说明，有任务就一并带上。
  // 负责人只能是 CodeAgent；成员后端跟随 R58b 放开，用招人计划同一份判定（memberBackendIssue）。
  const baseKindOf = s => TeamBackends.resolveKind(String(s?.kind || '').replace(/-resume$/, ''));
  const driver = require('../../core/coding-driver');
  // CodeAgent 休眠着也能当上级（重启后都是休眠），发消息时再唤醒；其他工具要先打开。
  const canLead = s => driver.canLead(s) && (!driver.enabled() || baseKindOf(s) === 'codeagent' || driver.active(s));
  const leadError = driver.enabled() ? '请选本机已打开的普通 CodeAgent、DSH、Claude Code 或 Codex 会话作为负责人' : '负责人只能是 CodeAgent 会话';
  // 启动中心「负责人」下拉旁用：哪些后端建的会话能挂到负责人名下。Kinds the launch center may attach.
  function memberKinds() {
    const backendOf = freshBackendOf();
    return allowedKinds.filter(kind => !memberBackendIssue(kind, backendOf)).map(kind => ({ kind, label: TeamBackends.LABELS[kind] || kind }));
  }
  // 新建负责人统筹时可选的本机已配置工具（#3616 / #3471）：默认仍将 CodeAgent 排第一，不增加操作步骤。
  function leadKinds() {
    const backendOf = freshBackendOf();
    return allowedKinds
      .filter(kind => !memberBackendIssue(kind, backendOf))
      .map(kind => {
        const backend = kind === 'codeagent' ? null : backendOf(kind);
        return {
          kind,
          label: TeamBackends.LABELS[kind] || kind,
          default: kind === 'codeagent',
          ...(backend?.routeLabel ? { routeLabel: backend.routeLabel } : {}),
        };
      });
  }
  // 启动中心选了负责人时，会话按成员参数建（hubTeamMember、memberGuard，见 renderer/launch-center-lead-picker.js）；
  // 挂不上就把成员标记撤掉，免得它以后恢复时仍当自己是成员（不带组队指路）。已是别队成员的不动。
  function attachMember(args = {}) {
    try { return attachMemberNow(args); }
    catch (error) {
      const sid = String(args.sessionId || '');
      if (safeSid(sid) && !teamOfMember(sid) && sessionManager.getSession(sid)?.hubTeamMember) {
        try { sessionManager.updateSessionMeta?.(sid, { hubTeamMember: false }); } catch (e) { logger.warn?.('[team] 撤成员标记失败', sid, e.message); }
      }
      throw error;
    }
  }
  function attachMemberNow(args = {}) {
    if (frozen) throw Error('Hub 正在关闭');
    const leadSid = String(args.leadSid || ''), sid = String(args.sessionId || '');
    const lead = safeSid(leadSid) && sessionManager.getSession(leadSid);
    const session = safeSid(sid) && sessionManager.getSession(sid);
    if (!lead) throw Error('负责人会话已不在 Hub 里');
    if (!session) throw Error('子会话不存在');
    if (leadSid === sid) throw Error('不能把负责人加成自己的成员');
    if (!canLead(lead) && !teamOfLead(leadSid)?.registered) throw Error(leadError);
    const kind = baseKindOf(session);
    const issue = memberBackendIssue(kind, freshBackendOf());
    const label = TeamBackends.LABELS[kind] || kind;
    if (issue?.code === 'kind') throw Error(`组队成员只支持 ${memberKinds().map(k => k.label).join('、')} 会话，${label} 不能加入`);
    if (issue) throw Error(`${label} 在这台电脑上${issue.reason ? '还不能用：' + issue.reason : '不可用'}；改用 CodeAgent，或先在启动中心配好`);
    if (teamOfMember(sid)) throw Error('这个会话已经是某个团队的成员；要换上级请在侧栏右键「挂到…」');
    // 多级树：负责人可以是别人队里的成员（它成为中层），子会话可以自己带着下级；只要不成环、不超过 3 级。
    const bad = tree.checkAttach(leadSid, sid);
    if (bad) throw Error(bad.reason);
    const task = String(args.task || '').trim();
    const title = String(args.title || session.title || '').trim().slice(0, 40) || '子会话';
    let team = teamOfLead(leadSid);
    if (!team) {
      team = { leadSid, createdAt: now(), updatedAt: now(), plans: [], members: [], grants: [], messages: [] };
      teams.set(leadSid, team);
    }
    const nextId = Math.max(0, ...(team.members || []).map(m => Number(String(m.memberId).slice(1)) || 0)) + 1;
    const member = { memberId: 'm' + nextId, sid, role: `${approver}手动加入`, kind, title, status: 'active', joinedAt: now(), manual: true,
      account: kind === 'codeagent' ? session.codeagentPoolAccount || '' : '', moveSeq: nextMoveSeq(), ...(teamOfLead(sid) ? { subLead: true } : {}) };
    team.members.push(member);
    save(team);
    // 和招来的成员一样标成团队成员：休眠后恢复时系统提示不再带「组队指路」（core/team-guide.js），它不会再去招人。
    try { sessionManager.updateSessionMeta?.(sid, { hubTeamMember: true }); } catch (error) { logger.warn?.('[team] 标记成员失败', sid, error.message); }
    enqueue(team, 'hub', member.memberId, manualKickoff(team, member, task), { kickoff: true, ...(task ? {} : { noAsk: true }) });
    enqueue(team, 'hub', LEAD, `${approver}手动加了成员 ${member.memberId}（${title}），任务是：${task || `${approver}会在它的会话里直接布置`}。`
      + `它是${approver}自己开的会话，不占同时干活名额；用 send --to ${member.memberId} 和它沟通，它交付后同样会离队休眠。它已收到组队说明（怎么向你汇报、交付）。`, { wake: true });
    return { ok: true, leadSid, memberId: member.memberId, sessionId: sid, team: publicView(team) };
  }
  // ---- hub 命令建的会话自动归属 ----
  // 经 hub session new 建出的会话静默挂成员席位（via:'hub'）：不发组队说明、不叫醒负责人（负责人自己建的，自己知道），
  // 不占同时干活名额（manual，hub 命令有自己的小时名额和层数护栏）。
  // 多级树：调用方是谁就挂在谁名下（成员建的会话挂在它自己名下，它成为中层，上级收到一行抄送）；
  // 调用方已在最底层（第 3 级）放不下时，退回挂到它的上级名下，并给上级留一行抄送。
  // 返回 final=true 表示结论已定；会话暂时查不到返回 final=false。
  function adoptHubChild(args = {}) {
    if (frozen) return { ok: false, reason: 'frozen' };
    load();
    const parent = String(args.parentSid || ''), sid = String(args.sessionId || '');
    if (!safeSid(parent) || !safeSid(sid) || parent === sid) return { ok: false, reason: 'bad-id', final: true };
    for (const t of teams.values()) if ((t.members || []).some(m => m.sid === sid)) return { ok: true, already: true, leadSid: t.leadSid, final: true };
    const session = sessionManager.getSession(sid);
    if (!session) return { ok: false, reason: 'child-missing' };
    if (!sessionManager.getSession(parent) && !isResumable(parent)) return { ok: false, reason: 'parent-missing' };
    let target = parent, bad = tree.checkAttach(parent, sid);
    // 负责人只能是 CodeAgent：非 CodeAgent 成员用 hub 命令建的会话挂到它的上级名下，它自己不变成中层。
    // 离队休眠的调用方不在运行表里，从侧栏持久记录取 kind；退挂不成时不能让非 CodeAgent 当负责人。
    const parentSess = recallableSession(parent);
    const notLead = !teamOfLead(parent) && !!parentSess?.kind && !canLead(parentSess);
    if (bad?.code === 'depth' || notLead) {
      const up = tree.parentOf(parent);
      if (up && !tree.checkAttach(up, sid)) { target = up; bad = null; }
      else if (notLead) return { ok: false, reason: 'kind', final: true };
    }
    if (bad) return { ok: false, reason: bad.code, final: true };
    const via = teamOfMember(parent)?.member?.memberId || null;
    const title = String(args.title || session.title || '').trim().slice(0, 40) || 'hub 新建会话';
    let r;
    try {
      r = linkChild(target, sid, { role: via ? `${via} 用 hub 命令建` : '负责人用 hub 命令建', title, kind: args.kind, via: 'hub', by: 'hub',
        // 成员建的会话继承它的权限：只读成员建不了会话，这里只会是 write；守卫按名册的 access 判。
        // 显式写上 access：移动时 inferAccess 不再把它误判成只读。
        access: args.access === 'read' ? 'read' : 'write' });
    } catch (error) { return { ok: false, reason: error.code || 'failed', final: true }; }
    if (target === parent && via) {
      // 成员自己建了下级（成为中层）：给它的上级留一行抄送。
      const up = teamOfMember(parent);
      if (up) enqueue(up.team, 'hub', LEAD, `${via}（${up.member.title || ''}）用 hub 命令建了 ${r.member.memberId}「${title}」，挂在它名下；它现在是中层。`, { wake: false, passive: true });
    } else if (target !== parent) {
      // 调用方在最底层或不是 CodeAgent：会话挂到它的上级名下，告诉上级是谁建的。
      const why = notLead ? '不是 CodeAgent，不能带下级' : `已在第 ${TeamTree.MAX_LEVELS} 级，不能再带下级`;
      enqueue(r.team, 'hub', LEAD, `${via || '你的下级'}（${titleOf(parent)}）${why}；它用 hub 命令建的 ${r.member.memberId}「${title}」已挂到你名下。`, { wake: false, passive: true });
    }
    return { ok: true, leadSid: target, memberId: r.member.memberId, final: true, ...(target !== parent ? { fallback: true } : {}) };
  }
  // 旧版的 hub 席位（via:'hub'）：多级树起不再摘席位（成员招人就成为中层），保留查询给调用方用。
  function isHubSeat(sid) { return teamOfMember(sid)?.member?.via === 'hub'; }
  function releaseHubSeat() { return false; }

  // ---- 多级负责人树 ----
  // 挂接 / 移动 / 移到顶层 / 新建负责人统筹所选 / 整棵树一览。界面（team:* IPC）、hub tree 命令共用这一份实现；
  // 谁有权动谁由调用方判断（用户在侧栏不限；hub 命令只许动自己子树里的会话，见 core/hub-cli/service.js）。
  const newTeam = leadSid => { const t = { leadSid, createdAt: now(), updatedAt: now(), plans: [], members: [], grants: [], messages: [] }; teams.set(leadSid, t); return t; };
  const nextMemberId = team => 'm' + (Math.max(0, ...(team.members || []).map(m => Number(String(m.memberId).slice(1)) || 0)) + 1);
  const shortId = sid => String(sid || '').slice(0, 8);
  const deliverCmd = () => `"${commandPath()}" send --to lead --deliver --message "…"`;
  // 离队休眠的会话不在运行表里：从侧栏持久记录取。
  function recallableSession(sid) {
    const live = sessionManager.getSession(sid);
    if (live) return live;
    try { return isResumable(sid) ? (getSessionMetadata(sid) || { id: sid }) : null; } catch { return null; }
  }
  function titleOf(sid) {
    const t = teams.get(sid), s = recallableSession(sid);
    return String(t?.project || s?.title || s?.name || shortId(sid)).replace(/\s+/g, ' ').trim().slice(0, 40);
  }
  // 能不能把 sid 挂到 parentSid 下面：null 表示可以，否则 { code, reason }。
  function attachCheck(parentSid, sid) {
    if (!safeSid(parentSid) || !safeSid(sid)) return { code: 'bad-id', reason: '会话编号无效' };
    const parentSess = recallableSession(parentSid);
    if (!parentSess) return { code: 'parent-missing', reason: '目标会话已不在 Hub 里' };
    const parentSpecial = TreeState.specialSessionReason(parentSess);
    if (parentSpecial) return parentSpecial;
    // 负责人只能是 CodeAgent：没带下级的非 CodeAgent 会话不能当上级。
    if (!teamOfLead(parentSid) && parentSess.kind && !canLead(parentSess)) return { code: 'kind', reason: leadError };
    const childSess = recallableSession(sid);
    if (!childSess) return { code: 'missing', reason: '会话不存在或已关闭' };
    const childSpecial = TreeState.specialSessionReason(childSess);
    if (childSpecial) return childSpecial;
    // 与侧栏 treeable 同口径：只读查看的会话、终端会话不进树（隔离测试实例放行 PowerShell）。
    if (childSess.readOnly || parentSess.readOnly) return { code: 'special', reason: '只读查看的会话不进负责人树' };
    if (/powershell|terminal|cmd/i.test(String(childSess.kind || '')) && process.env.CLAUDE_HUB_E2E !== '1') return { code: 'kind', reason: '终端会话不进负责人树' };
    return tree.checkAttach(parentSid, sid);
  }
  // 3 级复核：leadSid 名下再挂一级会不会超过 3 级。招人、批准招人写入前都调它。
  function depthGuard(leadSid, what) {
    const d = tree.depthOf(leadSid);
    if (d >= TeamTree.MAX_LEVELS) throw Object.assign(Error(`${what}被拒：你在负责人树第 ${d} 级，最多 ${TeamTree.MAX_LEVELS} 级，下面不能再挂人；需要人手请用 send --to lead 向上级提`), { code: 'depth' });
  }
  // 自己还有在队成员、建会话中的成员或待批的招人计划：中层交付后不离队休眠。
  function hasLiveChildren(sid) {
    const t = sid ? teamOfLead(sid) : null;
    if (!t) return false;
    // 建会话中的成员还没有会话编号，也算在队下级。
    return (t.members || []).some(m => m.status === 'creating' || (m.sid && m.status === 'active')) || (t.plans || []).some(p => p.status === 'pending');
  }
  // 移动时不带过去的字段：只换编号与状态，其余（kind、access、worktree、model、manual…）原样保留。
  const MOVE_DROP = ['memberId', 'status', 'joinedAt', 'dismissedAt', 'dismissReason', 'movedTo', 'suspendPending', 'suspendError', 'suspendDetail', 'suspendedAt', 'deliveredAt', 'deliverMsgId', 'deliverSentAt',
    'deliverSeq', 'lastAsk', 'lastReply', 'recalledAt', 'recalledKey', 'raceDeliveryPath', 'raceDeliveredAt', 'planId', 'queuedAt', 'releasedSid', 'error'];
  function inferAccess(prev, oldTeam, session) {
    if (prev.access === 'read' || prev.access === 'write') return prev.access;
    if (session?.memberAccess === 'read') return 'read';
    const spec = (oldTeam?.plans || []).find(p => p.id === prev.planId)?.members?.find(x => x.memberId === prev.memberId);
    if (spec) return spec.access === 'read' ? 'read' : 'write';
    if (prev.manual && prev.via !== 'hub') return 'write'; // 用户自己的会话手动加入：一直按可写
    return 'read';
  }
  // 把 sid 挂到 parentSid 名下。已在别的上级名下就移动过来。返回 { team, member, moved, already }。
  // expectParent：调用方开始时看到的上级（null = 顶层）；落盘时上级已变（等待期间被别人移走）就拒绝。
  // 移动先写新队、再撤旧队：新队写失败就当没发生；写完新队后崩溃，重启时按 moveSeq 自愈（新的为准），不会没有上级。
  function linkChild(parentSid, sid, { role, title, kind, via = null, by = 'ui', expectParent, access } = {}) {
    const prev = teamOfMember(sid);
    const live = prev && TeamTree.isLive(prev.member) ? prev : null;
    if (live && live.team.leadSid === parentSid) return { team: live.team, member: live.member, already: true, moved: null };
    if (expectParent !== undefined && (live?.team.leadSid || null) !== expectParent) throw Object.assign(Error(`等待期间它已被移到别处（现在的上级：${live ? titleOf(live.team.leadSid) : '无，已在顶层'}），这次不挂`), { code: 'changed' });
    const bad = tree.checkAttach(parentSid, sid);
    if (bad) throw Object.assign(Error(bad.reason), { code: bad.code });
    const team = teamOfLead(parentSid) || newTeam(parentSid);
    const session = recallableSession(sid);
    const member = live
      ? { ...Object.fromEntries(Object.entries(live.member).filter(([k]) => !MOVE_DROP.includes(k))), memberId: nextMemberId(team), status: 'active', joinedAt: now(),
        access: inferAccess(live.member, live.team, session), movedFrom: live.team.leadSid, attachedBy: by, ...(role ? { role } : {}), ...(teamOfLead(sid) ? { subLead: true } : {}) }
      : { memberId: nextMemberId(team), sid, role: role || `${approver}挂接`, kind: String(kind || session?.kind || '').replace(/-resume$/, '') || 'codeagent',
        title: String(title || session?.title || '').trim().slice(0, 40) || '子会话', status: 'active', joinedAt: now(), manual: true,
        account: session?.codeagentPoolAccount || '', attachedBy: by, ...(via ? { via } : {}),
        ...(access === 'read' || access === 'write' ? { access } : session?.memberAccess === 'read' ? { access: 'read' } : {}), ...(teamOfLead(sid) ? { subLead: true } : {}) };
    member.moveSeq = nextMoveSeq();
    if (!live) { team.members.push(member); save(team); return { team, member, moved: null, already: false }; }
    const old = live.team, m = live.member;
    team.members.push(member);
    try { save(team); } catch (error) { team.members.splice(team.members.indexOf(member), 1); throw error; }
    detachRecord(old, m, { reason: 'moved', toSid: parentSid });
    try { save(old); } catch (error) { logger.warn?.('[team] 移动后旧队落盘失败，重启时按 moveSeq 自愈', error.message); }
    afterUnlink(old, m, { toSid: parentSid, toTeam: team, toMemberId: member.memberId });
    return { team, member, moved: old.leadSid, already: false };
  }
  // 只改旧队里的成员记录（不落盘）：离队、记下去向、收回互通授权。
  function detachRecord(team, m, { reason, toSid = null }) {
    Object.assign(m, { status: 'dismissed', dismissedAt: now(), dismissReason: reason, ...(toSid ? { movedTo: toSid } : {}) });
    for (const key of ['suspendPending', 'suspendError', 'deliveredAt', 'deliverMsgId', 'deliverSentAt']) delete m[key];
    team.grants = (team.grants || []).filter(g => !g.split(':').includes(m.memberId));
  }
  function unlinkFrom(team, m, { reason, toSid = null, toTeam = null, toMemberId = null }) {
    detachRecord(team, m, { reason, toSid });
    save(team);
    afterUnlink(team, m, { toSid, toTeam, toMemberId, deleted: reason === 'deleted' });
  }
  // 从原上级队摘下后处理排队消息（移动或移到顶层）：不休眠它（它可能还在干活、还带着下级）。
  // 上行（它发给原上级、还在排队）：照常送达，前面加一行注明。
  // 下行（原上级发给它、还在排队）：移动时转到新上级队照常送达（幂等，见 forwardMoved）；移到顶层时作废并在原上级队里说明。
  function afterUnlink(team, m, { toSid = null, toTeam = null, toMemberId = null, deleted = false }) {
    const label = toSid ? `上级已变更为「${titleOf(toSid)}」` : deleted ? '它已被删除' : '已移到顶层、不再有上级';
    for (const x of team.messages || []) {
      if (x.from !== m.memberId || x.to !== LEAD || !['queued', 'sending'].includes(x.state) || x.treeNote) continue;
      x.text = `（${label}，本条是它发往原上级的）\n${x.text}`; x.treeNote = true;
    }
    const returned = [];
    if (toTeam && toMemberId) forwardMoved(team, m.memberId, toTeam, toMemberId);
    else for (const x of team.messages || []) {
      if (x.to !== m.memberId || !['queued', 'waiting-model'].includes(x.state)) continue;
      // 旁听通知、自述请求直接作废；正式下行任务退回原上级，并叫醒它重新安排。
      if ((x.passive && !x.leadNote) || x.copy || x.selfReport) { Object.assign(x, { state: 'cancelled', cancelledAt: now(), cancelledBy: 'hub', error: `${m.memberId} 已移到顶层，通知作废` }); continue; }
      Object.assign(x, { state: 'returned', returnedAt: now(), error: `${m.memberId} 已移到顶层，未送达，退回原上级` });
      returned.push(x);
    }
    const back = returned.length ? `；你发给它、还没送达的 ${returned.length} 条任务已退回（${returned.map(x => clip(String(x.text || '').replace(/\s+/g, ' '), 60)).join('；')}），需要的话改派给别人或自己处理` : '';
    enqueue(team, 'hub', LEAD, toSid ? `${m.memberId}（${m.title}）已移到「${titleOf(toSid)}」下面，不再归你管；它还没送出的消息照常送达。`
      : deleted ? `${m.memberId}（${m.title}）已被用户删除（在「最近删除」里），不再归你管${back}。`
      : `${m.memberId}（${m.title}）已移到顶层独立，不再归你管${back}。`, returned.length ? { wake: true } : { wake: false, passive: true });
    settleBriefHolds(team);
  }
  // 移走的成员还在原队排着的下行消息，转到它现在的上级队：每条按源头编号（fwdOf）去重，重试或多次移动都不重复；
  // 留言（leadNote）、不叫醒等标记原样带过去。
  function forwardMoved(team, memberId, toTeam, toMemberId) {
    // 等模型确认中的也一并转走（与移到顶层同口径），免得卡在旧队里永远不送。
    const items = (team.messages || []).filter(y => y.to === memberId && ['queued', 'waiting-model'].includes(y.state));
    if (!items.length) return;
    const oldTitle = titleOf(team.leadSid), label = `上级已变更为「${titleOf(toTeam.leadSid)}」`;
    for (const x of items) {
      // 旧上级的自述请求也作废：新上级挂接时会另发一条，转过去只会多叫醒一次。
      if ((x.passive && !x.leadNote) || x.copy || x.selfReport) { Object.assign(x, { state: 'cancelled', cancelledAt: now(), cancelledBy: 'hub', error: `${memberId} 已移走，${x.selfReport ? '旧自述请求' : '旁听通知'}作废` }); continue; }
      const root = x.fwdOf || x.id;
      let copy = findLiveCopy(root, x);
      if (!copy) {
        const flags = Object.fromEntries(['wake', 'passive', 'leadNote', 'interrupt', 'noAsk', 'bodyPath'].filter(k => x[k] !== undefined).map(k => [k, x[k]]));
        copy = enqueue(toTeam, 'hub', toMemberId, x.treeNote ? x.text : `（${label}，本条来自原上级「${oldTitle}」）\n${x.text}`, { ...flags, fwdOf: root, movedFrom: team.leadSid, treeNote: true });
      }
      Object.assign(x, { state: 'forwarded', forwardedAt: now(), forwardedId: copy.id, forwardedTeam: toTeam.leadSid });
    }
    save(team);
  }
  function findLiveCopy(root, self) {
    for (const t of teams.values()) for (const y of t.messages || [])
      if (y !== self && y.fwdOf === root && !DEAD_STATES.has(y.state)) return y;
    return null;
  }

  // 给子会话的一次性说明（留言，不叫醒，随它下一次被叫醒时送达）。
  function childNote(team, member) {
    if (member.kind === 'powershell') return;
    const cmd = commandPath();
    enqueue(team, 'hub', member.memberId, `【组队说明 · 来自 Hub】你的上级现在是「${titleOf(team.leadSid)}」（你在它队里是 ${member.memberId}）。交付、卡住、请示发给它：` +
      `\`"${cmd}" send --to lead --message "结论 + 文件路径"\`（卡住或要拍板加 --wake）；做完交卷用 \`${deliverCmd()}\`。你自己的成员照旧归你管（send --to m1…）。`, { wake: false, passive: true, noAsk: true });
  }
  // 挂接后请子会话向新上级自述：
  //   - passive=false：没有新鲜进展卡/最近回复，或状态卡住 → 发正式消息叫醒自述；
  //   - passive=true：已有 2 小时内的进展卡或最近回复 → 改成留言随下次被叫醒送达，不单独叫醒。
  function selfReportAsk(team, member, { passive = false } = {}) {
    if (member.kind === 'powershell') return null;
    if (passive) {
      return enqueue(team, 'hub', member.memberId, [
        `【请补充自述 · 来自 Hub】你刚挂到「${titleOf(team.leadSid)}」下面。Hub 已按你的进展卡或最近回复给新上级发了简报，本次未单独叫醒你。`,
        `等你下次被叫醒干活时，如有补充（卡了多久、受哪些约束及是谁定的、现在能先做什么、要上级定什么），请用不超过 8 行回复它（\`"${commandPath()}" send --to lead --message-file <文件>\`）。`,
      ].join('\n'), { wake: false, passive: true, selfReport: true });
    }
    return enqueue(team, 'hub', member.memberId, [
      `【请向新上级自述 · 来自 Hub】你刚挂到「${titleOf(team.leadSid)}」下面。请用不超过 8 行回复它（\`"${commandPath()}" send --to lead --message-file <文件>\`），写：`,
      '1. 当前任务和做到哪了；',
      '2. 卡了多久、卡在哪（没卡就写没卡）；',
      '3. 现在受哪些闸门或约束限制，是谁定的，是技术前提还是临时管理要求；',
      '4. 不等别人，现在能先做什么；',
      '5. 需要上级定什么。',
      '发完这一条接着做手头的事。',
    ].join('\n'), { selfReport: true });
  }
  // 最近一条成员记录是否已交付（未再被重新挂接成新的未交付成员）：用于判「已完结的不要求自述」。
  function wasDelivered(sid) {
    load();
    let best = null;
    for (const t of teams.values()) for (const m of t.members || []) if (m.sid === sid && (!best || newer(m, best) > 0)) best = m;
    return !!best && !!(best.deliveredAt || (best.status === 'dismissed' && best.dismissReason === 'delivered'));
  }
  // 收录子会话的自述与叫醒策略：
  //   - powershell：skip
  //   - 状态卡住（出错/额度耗尽/运行中超 10 分钟无输出，或进展卡标卡住）：wake
  //   - 已完结（已交付，或进展卡标已完成）：done（不要求自述，只留上级变更留言）
  //   - 有 2 小时内更新的进展卡，或 2 小时内有实质回复：note（不叫醒，请补充自述改留言）；拿不到时间按不新鲜处理
  //   - 否则：wake
  function planChildSelfReport(sid, member, { prevDelivered = false, extra = null } = {}) {
    if (member.kind === 'powershell') return { mode: 'skip', reason: 'powershell' };
    const detail = classify(sid);
    const cStatus = extra?.cardStatus || null;
    const isStuck = ['quota', 'error'].includes(detail) || !!stuckReason(sid, detail) || cStatus === '卡住';
    if (!isStuck && (prevDelivered || extra?.done === true || cStatus === '已完成')) return { mode: 'done', reason: '已完结，不要求自述' };
    if (isStuck) return { mode: 'wake', reason: '状态卡住，叫醒自述' };
    const tNow = now();
    const fresh = at => Number.isFinite(Number(at)) && Number(at) > 0 && tNow - Number(at) <= CARD_FRESH_MS;
    const hasCard = !!(String(extra?.forYou || '').trim() || String(extra?.status || '').trim());
    const hasReply = (Array.isArray(extra?.replies) ? extra.replies : []).some(r => String(typeof r === 'string' ? r : r?.text || '').trim());
    if (hasCard && fresh(extra?.cardUpdatedAt)) return { mode: 'note', reason: '有 2 小时内的进展卡，不叫醒' };
    if (hasReply && fresh(extra?.lastReplyAt)) return { mode: 'note', reason: '有 2 小时内的最近回复，不叫醒' };
    return { mode: 'wake', reason: '没有 2 小时内的进展卡或回复，叫醒自述' };
  }
  // 接管简报合批释放：等需要叫醒的子会话自述到齐，或最多等 briefWaitMs，再连同简报合成一包叫醒新负责人一次。
  // 挂在 flush 与已有的心跳 tick 上，不另起定时器。
  function settleBriefHolds(team) {
    const holds = team?.pendingBriefings;
    if (!Array.isArray(holds) || !holds.length) return false;
    let changed = false;
    const t = now();
    const keep = [];
    for (const hold of holds) {
      const received = new Set(hold.received || []);
      const stillAwaiting = (hold.awaiting || []).filter(mid => {
        if (received.has(mid)) return false;
        const m = memberById(team, mid);
        if (!m || !TeamTree.isLive(m) || !recallableSession(m.sid)) return false;
        // 问它自述的那条已经明确失败或取消：不等一个不会回来的自述。
        if (hold.askIds?.[mid]) {
          const ask = (team.messages || []).find(x => x.id === hold.askIds[mid]);
          if (ask && DEAD_STATES.has(ask.state)) return false;
        }
        return true;
      });
      const expired = t >= Number(hold.deadlineAt || 0);
      if (stillAwaiting.length > 0 && !expired) { keep.push(hold); continue; }
      changed = true;
      for (const m of team.messages || []) {
        if (m.holdBriefId !== hold.id) continue;
        delete m.holdBriefId;
        if (m.to === LEAD && m.from === 'hub' && m.state === 'queued' && expired && stillAwaiting.length > 0) {
          const mins = Math.max(1, Math.round(briefWaitMs() / 60000));
          m.text += `\n\n（注：等待自述已满 ${mins} 分钟，${stillAwaiting.join('、')} 暂未回复，先送出简报；后续回复到达后会正常送达。）`;
        }
      }
    }
    if (!changed) return false;
    if (keep.length) team.pendingBriefings = keep; else delete team.pendingBriefings;
    save(team);
    setImmediate(() => flush(team).catch(error => logger.warn?.('[team] 简报合批投递失败', error.message)));
    return true;
  }
  // 成员还没回过最近一次自述请求：它这次发给上级的就是自述。
  function isSelfReportReply(team, memberId) {
    const msgs = team?.messages || [];
    let ask = null;
    // 只认已送达的自述请求：没送到它手上，它这条就不是在回自述，照常按紧急词判。
    for (const x of msgs) if (x.to === memberId && x.selfReport && x.state === 'sent' && (!ask || (Number(x.at) || 0) >= (Number(ask.at) || 0))) ask = x;
    if (!ask) return false;
    return !msgs.some(x => x.from === memberId && x.to === LEAD && (Number(x.at) || 0) >= (Number(ask.at) || 0));
  }
  function activeBriefHoldFor(team, memberId) {
    // 只合批每个被叫醒成员的第一条自述：已回过自述的成员，后续消息（如紧急 --wake 求助）照常即时送达。
    return (team?.pendingBriefings || []).find(h => Array.isArray(h.awaiting) && h.awaiting.includes(memberId) && !(h.received || []).includes(memberId)) || null;
  }
  function holdBriefing(team, text, members, askIds, extra = {}) {
    if (!members.length) return enqueue(team, 'hub', LEAD, text, { wake: true, ...extra });
    const holdId = newId('brief');
    team.pendingBriefings ||= [];
    team.pendingBriefings.push({ id: holdId, createdAt: now(), deadlineAt: now() + briefWaitMs(), awaiting: members.map(x => x.memberId), received: [], askIds });
    return enqueue(team, 'hub', LEAD, text, { wake: true, holdBriefId: holdId, ...extra });
  }

  // ---- 接管简报 ----
  // 每个子会话一段 ≤4000 字：标题、最初任务、进展卡「给用户看」+「当前位置」（没有就用最近回复并注明）、最近 3 条回复、目录与分支、五态、最后动静。
  // 进展卡与最近回复由 hub 服务注入（setBriefer，与 hub session read 同源）；没注入时只给 Hub 自己知道的部分。
  let briefer = null;
  function originalTask(sid) {
    for (const t of teams.values()) {
      const m = (t.members || []).find(x => x.sid === sid || x.releasedSid === sid);
      if (!m) continue;
      const spec = (t.plans || []).find(p => p.id === m.planId)?.members?.find(x => x.memberId === m.memberId);
      if (spec?.task) return spec.task;
      const kick = (t.messages || []).find(x => x.to === m.memberId && x.kickoff && !x.noAsk);
      if (kick) return String(kick.text).replace(/^【[^】]*】[^\n]*\n?/, '');
    }
    return teams.get(sid)?.goal || '';
  }
  function gitBranchOf(cwd) {
    try {
      let gitDir = path.join(cwd, '.git');
      const st = fs.statSync(gitDir);
      if (st.isFile()) { const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitDir, 'utf8')); if (!m) return ''; gitDir = path.resolve(cwd, m[1].trim()); }
      const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
      return head.startsWith('ref: ') ? head.slice(5).replace(/^refs\/heads\//, '') : head.slice(0, 8);
    } catch { return ''; }
  }
  const clip = (text, n) => { const t = String(text || '').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
  function lastActivityOf(sid) {
    const s = recallableSession(sid);
    return Math.max(lastOutputAt(sid) || 0, Number(s?.lastMessageTime) || 0, Number(s?.lastCompletedAt) || 0, Number(s?.updatedAt) || 0);
  }
  // 只截取、不改写：原文片段照抄，超长截断并给出读原文的命令。
  const cut = (text, n, sid) => { const t = String(text || '').trim(); return t.length > n ? `${t.slice(0, n)}…（已截断，原文 hub session read --id ${shortId(sid)}）` : t; };
  function readBrief(sid) {
    try { return typeof briefer === 'function' ? briefer(sid) : null; } catch (error) { logger.warn?.('[team] 接管简报读进展失败', error.message); return null; }
  }
  function briefOne(sid, node, extraCache = null) {
    const s = recallableSession(sid) || {};
    const extra = extraCache && extraCache.has(sid) ? extraCache.get(sid) : readBrief(sid);
    const cwd = s.cwd || '';
    const branch = cwd ? gitBranchOf(cwd) : '';
    const last = lastActivityOf(sid);
    const lines = [`■ ${titleOf(sid)}（${shortId(sid)}）· ${TreeState.LABELS[node?.state5] || '未知'}${node?.memberId ? ` · 你队里的 ${node.memberId}` : ''}`];
    const task = originalTask(sid) || extra?.task || '';
    lines.push(`最初任务：${task ? cut(task, 800, sid) : '（Hub 没记下，见它的会话卡片）'}`);
    if (extra?.forYou || extra?.status) {
      if (extra.forYou) lines.push(`进展卡·给用户看：\n${cut(extra.forYou, 1000, sid)}`);
      if (extra.status) lines.push(`进展卡·当前位置：\n${cut(extra.status, 800, sid)}`);
    } else lines.push('无进展卡，下面用最近回复代替。');
    const replies = (extra?.replies || []).map(r => (typeof r === 'string' ? r : String(r?.text || ''))).filter(Boolean).slice(-3);
    if (replies.length) replies.forEach((r, i) => lines.push(`最近回复 ${i + 1}：\n${cut(r, 400, sid)}`));
    else lines.push(extra ? '最近回复：没有实质回复。' : '最近回复：读不到（hub 服务未接入）。');
    lines.push(`目录：${cwd || '未知'}${branch ? `（分支 ${branch}）` : ''}；最后动静：${last ? formatAbsoluteTime(last, now()) : '未知'}`);
    const r = node?.rollup;
    if (r && (r.stuck || r.decision || r.working || r.waiting || r.done)) lines.push(`它的下级：卡住 ${r.stuck}、决策 ${r.decision}、工作 ${r.working}、等待 ${r.waiting}、完结 ${r.done}`);
    return cut(lines.join('\n'), 4000, sid);
  }
  // 刚从别的负责人那里移过来：返回原负责人编号（最近一次移到 parentSid 下的记录）。
  function movedFromOf(sid, parentSid) {
    let best = null;
    for (const t of teams.values()) for (const m of t.members || [])
      if (m.sid === sid && m.dismissReason === 'moved' && m.movedTo === parentSid && (!best || (m.dismissedAt || 0) > best.at)) best = { leadSid: t.leadSid, at: m.dismissedAt || 0 };
    return best?.leadSid || null;
  }
  // 团队级附录：原负责人进展卡两段 + 原队待用户拍板项。没有就不写。
  function teamAppendix(oldLead) {
    const extra = readBrief(oldLead);
    const t = teams.get(oldLead);
    const pending = (t?.plans || []).filter(p => p.status === 'pending');
    const lines = [];
    if (extra?.forYou) lines.push(`原负责人进展卡·给用户看：\n${cut(extra.forYou, 1200, oldLead)}`);
    if (extra?.status) lines.push(`原负责人进展卡·当前位置：\n${cut(extra.status, 1000, oldLead)}`);
    if (pending.length) lines.push(`原队待${approver}拍板：\n` + pending.map(p => `- 招人计划 ${p.id}（${(p.members || []).length} 人）：${cut(p.goal, 300, oldLead)}`).join('\n'));
    return lines.length ? `【附录 · 原负责人「${titleOf(oldLead)}」（${shortId(oldLead)}）】\n${lines.join('\n')}` : '';
  }
  function briefingText(parentSid, sids, { header = true, extras = null, wokenSids = [], notedSids = [] } = {}) {
    const rows = new Map(teamTree({ rootSid: tree.rootOf(parentSid) }).map(n => [n.sid, n]));
    const parts = sids.map(sid => briefOne(sid, rows.get(sid), extras));
    const olds = [...new Set(sids.map(sid => movedFromOf(sid, parentSid)).filter(Boolean))];
    const appendix = olds.map(teamAppendix).filter(Boolean);
    const wokenN = wokenSids.length, notedN = notedSids.length;
    const selfReportLine = wokenN > 0
      ? `本次叫醒了 ${wokenN} 个子会话补充自述（做到哪、卡了多久、受哪些约束及是谁定的、现在能先做什么、要你定什么），自述与本简报合并送达${notedN ? `；其余 ${notedN} 个已有新鲜进展卡/最近回复或已完结，仅留言未叫醒` : ''}。`
      : notedN > 0 ? `以上 ${notedN} 个子会话已有新鲜进展卡/最近回复或已完结，本次均未单独叫醒（已留言通知上级变更）。` : '';
    return [header ? `【接管简报 · 来自 Hub】以下 ${sids.length} 个会话现在挂在你下面，归你统筹。用 \`"${commandPath()}" send --to m编号 --message …\` 给它们派活；它们交付、卡住、请示会发给你。status 看全队编号。` : '',
      selfReportLine, ...parts, ...appendix].filter(Boolean).join('\n\n');
  }
  const sidList = raw => [...new Set((Array.isArray(raw) ? raw : String(raw || '').split(/[,，\s]+/)).map(x => String(x || '').trim()).filter(Boolean))].slice(0, 20);
  // 批量挂接：逐个按当前状态校验，不合法的只拒那几个。
  // args.allow(sid)：hub 命令传入，执行那一刻再按调用方子树复核；silentParent：新建负责人时简报并入就任消息。
  function attachSessions(args = {}) {
    if (frozen) throw Error('Hub 正在关闭');
    const parentSid = String(args.parentSid || '');
    const sids = sidList(args.sids);
    if (!sids.length) throw Error('sids 至少写一个会话编号');
    const attached = [], moved = [], rejected = [], warnings = [], fresh = [];
    const woken = [], noted = [], wokenMembers = [];
    const extras = new Map(), askIds = {};
    for (const sid of sids) {
      const bad = attachCheck(parentSid, sid);
      if (bad) { rejected.push({ sid, reason: bad.reason, code: bad.code }); continue; }
      if (typeof args.allow === 'function') {
        const verdict = args.allow(sid);
        if (verdict === false || (verdict && typeof verdict === 'object' && verdict.ok === false)) {
          rejected.push({ sid, reason: verdict?.reason || '不在你的子树里（执行时复核）', code: verdict?.code || 'scope' });
          continue;
        }
      }
      const prevDelivered = wasDelivered(sid);
      const extra = readBrief(sid);
      let r;
      try { r = linkChild(parentSid, sid, { role: args.role || `${args.by === 'cli' ? '负责人' : approver}挂接`, by: args.by || 'ui',
        ...(args.expect && Object.hasOwn(args.expect, sid) ? { expectParent: args.expect[sid] } : {}) }); }
      catch (error) { rejected.push({ sid, reason: error.message, code: error.code || 'failed' }); continue; }
      attached.push(sid);
      if (r.already) { warnings.push(`${titleOf(sid)} 本来就在它下面`); continue; }
      if (r.moved) moved.push(sid);
      extras.set(sid, extra);
      const plan = planChildSelfReport(sid, r.member, { prevDelivered, extra });
      if (plan.mode !== 'skip') childNote(r.team, r.member);
      if (plan.mode === 'wake') {
        const ask = selfReportAsk(r.team, r.member, { passive: false });
        if (ask?.id) askIds[r.member.memberId] = ask.id;
        woken.push(sid);
        wokenMembers.push({ memberId: r.member.memberId, sid });
      } else if (plan.mode === 'note') {
        selfReportAsk(r.team, r.member, { passive: true });
        noted.push(sid);
      } else if (plan.mode === 'done') noted.push(sid);
      fresh.push(sid);
    }
    const team = teamOfLead(parentSid);
    const width = team ? (team.members || []).filter(TeamTree.isLive).length : 0;
    if (width > TeamTree.WIDE_WARN) warnings.push(`「${titleOf(parentSid)}」直属下级已有 ${width} 个（建议不超过 ${TeamTree.WIDE_WARN} 个，可再建一层中层统筹）`);
    if (fresh.length && team && !args.silentParent) holdBriefing(team, briefingText(parentSid, fresh, { extras, wokenSids: woken, notedSids: noted }), wokenMembers, askIds);
    const waitMin = Math.max(1, Math.round(briefWaitMs() / 60000));
    const wakeSummary = !(woken.length || noted.length) ? '本次叫醒 0 个、留言 0 个'
      : woken.length ? `本次叫醒 ${woken.length} 个、留言 ${noted.length} 个；新负责人将在自述到齐或最多 ${waitMin} 分钟后合并叫醒一次`
        : `本次叫醒 0 个、留言 ${noted.length} 个；已立即发送接管简报`;
    return {
      ok: attached.length > 0, parentSid, attached, moved, rejected, warnings,
      woken, noted, wokenCount: woken.length, notedCount: noted.length, wakeSummary,
      ...(args._returnInternal ? { _wokenMembers: wokenMembers, _extras: extras, _askIds: askIds } : {}),
    };
  }
  // 会话被删除（复核 r2 P0-2，delete-session 成功后由主进程调用；批量删除和右键单删共用）：
  // 它是成员——从上级队摘下，告诉负责人「已删除」，没送达的下行任务退回负责人；
  // 它是负责人——下面在队的成员全部回到顶层，这一队还在排的消息全部作废（不再去叫醒已删的负责人），接管简报的合批一并撤掉。
  // 回到顶层的成员问自己归谁时的说法（hub team status / send --to lead）。
  const topNote = reason => (reason === 'lead-deleted' ? '原负责人已被删除，你已回到顶层，没有上级了'
    : reason === 'deleted' ? '你曾被删除后又恢复，已回到顶层，没有上级了' : '你已被移到顶层，没有上级了');
  function onSessionDeleted(rawSid) {
    if (frozen) return { ok: false, reason: 'frozen' };
    const sid = String(rawSid || '');
    if (!safeSid(sid)) return { ok: false, reason: 'invalid' };
    const out = { ok: true, sid, leftTeam: null, freed: [] };
    const up = teamOfMember(sid);
    if (up && TeamTree.isLive(up.member)) { unlinkFrom(up.team, up.member, { reason: 'deleted' }); out.leftTeam = up.team.leadSid; }
    const own = teamOfLead(sid);
    if (own) {
      // 在队的成员回顶层；还在排队 / 建会话的占位也一并收掉（它们没有会话编号，不在树上）；已离队的不再补休眠。
      for (const m of own.members || []) {
        if (m.status !== 'dismissed') { const live = TeamTree.isLive(m); detachRecord(own, m, { reason: 'lead-deleted' }); if (live) out.freed.push(m.sid); }
        else for (const key of ['suspendPending', 'suspendError', 'suspendDetail']) delete m[key];
      }
      // 待批准的计划撤回（关掉批准弹窗、恢复后不再冒出旧「待批准」）；没评完的赛马收尾，不再评分、不再叫醒它。
      for (const p of own.plans || []) {
        if (p.status === 'pending') Object.assign(p, { status: 'withdrawn', decidedAt: now(), note: '负责人已被删除' });
        if (p.race && p.status === 'approved' && p.raceState !== 'done') Object.assign(p, { raceState: 'done', raceNote: '负责人已被删除，赛马不再评分' });
      }
      for (const x of own.messages || []) {
        if (!['queued', 'sending', 'waiting-model'].includes(x.state)) continue;
        Object.assign(x, { state: 'cancelled', cancelledAt: now(), cancelledBy: 'hub', error: '负责人已被删除，消息作废' });
      }
      own.pendingBriefings = [];
      own.leadDeletedAt = now();   // flush / watch / checkRaces / teamNeedsTick 见到它就跳过这一队；从「最近删除」恢复负责人时清掉
      save(own);
    }
    return out;
  }
  // 从「最近删除」恢复会话后（main/ipc/meeting-handlers.js）：它若是负责人，这一队重新可用（成员已回顶层，不会被吸回）。
  function onSessionRestored(rawSid) {
    if (frozen) return { ok: false, reason: 'frozen' };
    const own = teamOfLead(String(rawSid || ''));
    if (!own || !own.leadDeletedAt) return { ok: true, changed: false };
    delete own.leadDeletedAt; save(own);
    return { ok: true, changed: true };
  }
  // 用户改了会话名（main/session-title-service.js 回调）：它在某队在队时，把团队记录里的成员名一起改掉并落盘，
  // 负责人提示、hub-team 状态、赛马、召回都读这份；给负责人留一条不唤醒的说明，免得还按旧名派活（#1684）。
  function onSessionRenamed(rawSid, rawTitle) {
    if (frozen) return { ok: false, reason: 'frozen' };
    const sid = String(rawSid || ''), title = String(rawTitle || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const up = sid && title ? teamOfMember(sid) : null;
    if (!up || up.member.title === title) return { ok: true, changed: false };
    const old = up.member.title;
    up.member.title = title;
    save(up.team);
    if (up.member.memberId !== LEAD) enqueue(up.team, 'hub', LEAD, `${up.member.memberId} 已由用户改名：「${old || up.member.role || ''}」→「${title}」，之后按新名称呼它。`, { wake: false, passive: true });
    return { ok: true, changed: true, leadSid: up.team.leadSid, memberId: up.member.memberId };
  }
  function detachSession(args = {}) {
    if (frozen) throw Error('Hub 正在关闭');
    const sid = String(args.sid || args.sessionId || '');
    if (!safeSid(sid)) throw Error('会话编号无效');
    const up = teamOfMember(sid);
    if (!up || !TeamTree.isLive(up.member)) return { ok: true, sid, already: true, note: '它本来就在顶层' };
    unlinkFrom(up.team, up.member, { reason: 'detached' });
    const own = teamOfLead(sid);
    if (own) enqueue(own, 'hub', LEAD, '【组队说明 · 来自 Hub】你已被移到顶层，不再有上级；你自己的成员照旧归你管。', { wake: false, passive: true });
    return { ok: true, sid, from: up.team.leadSid };
  }
  // 新建一个 CodeAgent 会话当负责人（号池推荐账号，与招人同一条建会话路径），首条任务 = 目标 + 角色说明 + 接管简报，再把所选会话挂到它下面。
  // parentSid（可选）：新负责人自己挂到谁下面（hub 命令由负责人调用时默认挂在调用方下面，成为中层）。
  async function createParent(args = {}) {
    if (frozen) throw Error('Hub 正在关闭');
    const title = String(args.title || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const goal = String(args.goal || '').trim();
    const sids = sidList(args.sids);
    if (!title) throw Error('title 写新负责人的标题');
    if (!goal) throw Error('goal 写一句它要统筹完成什么');
    if (!sids.length) throw Error('sids 至少写一个要统筹的会话');
    const rawKind = String(args.kind || 'codeagent').replace(/-resume$/, '');
    const kind = TeamBackends.resolveKind(rawKind) || 'codeagent';
    // 隔离测试实例允许 PowerShell 负责人（不登录 AI 也能走通）；
    // 正式环境默认 CodeAgent，也允许用户自选本机已配置好的 Claude Code / Codex / DSH（#3616 / #3471）。
    const isE2eShell = kind === 'powershell' && process.env.CLAUDE_HUB_E2E === '1';
    if (!isE2eShell) {
      const issue = memberBackendIssue(kind, freshBackendOf());
      if (issue) {
        const label = TeamBackends.LABELS[kind] || rawKind || kind;
        if (issue.code === 'kind') throw Error(`新建负责人不支持工具「${label}」，可选 ${allowedKinds.map(k => TeamBackends.LABELS[k] || k).join('、')}`);
        throw Error(`${label} 在这台电脑上${issue.reason ? '还不能用：' + issue.reason : '未就绪'}；可改用 CodeAgent，或先在启动中心配好`);
      }
    }
    const parentSid = args.parentSid ? String(args.parentSid) : null;
    const depth = parentSid ? tree.depthOf(parentSid) + 1 : 1;
    if (parentSid) {
      const pSess = recallableSession(parentSid);
      if (!pSess) throw Error('上级会话已不在 Hub 里');
      const pSpecial = TreeState.specialSessionReason(pSess);
      if (pSpecial) throw Error(pSpecial.reason);
      // 上级只能是 CodeAgent（已带队的除外，与 attachCheck 同口径）：先拒，免得建出会话再挂不上、留下孤立顶层。
      if (!teamOfLead(parentSid) && pSess.kind && !canLead(pSess)) throw Error(driver.enabled() ? leadError : '上级只能是 CodeAgent 会话');
      if (depth >= TeamTree.MAX_LEVELS) throw Error(`新负责人会在第 ${depth} 级，下面再挂就超过 ${TeamTree.MAX_LEVELS} 级`);
    }
    // 先按「新负责人在第 depth 级」预检，全都挂不上就不建会话。
    const pre = [];
    for (const sid of sids) {
      const s = safeSid(sid) ? recallableSession(sid) : null;
      const special = s ? TreeState.specialSessionReason(s) : null;
      const why = !safeSid(sid) ? '会话编号无效' : !s ? '会话不存在或已关闭' : special ? special.reason
        : parentSid && (sid === parentSid || tree.subtree(sid).has(parentSid)) ? '会成环：上级在它自己的下级里'
          : depth + tree.heightOf(sid) > TeamTree.MAX_LEVELS ? `超过 ${TeamTree.MAX_LEVELS} 级：新负责人在第 ${depth} 级，它连同下级共 ${tree.heightOf(sid)} 级` : '';
      if (why) pre.push({ sid, reason: why, code: 'precheck' });
    }
    if (pre.length === sids.length) return { ok: false, attached: [], moved: [], rejected: pre, warnings: [], woken: [], noted: [], wokenCount: 0, notedCount: 0, wakeSummary: '本次叫醒 0 个、留言 0 个', note: '所选会话都挂不上，没有新建负责人' };
    const okSids = sids.filter(sid => !pre.some(p => p.sid === sid));
    // 建会话要等：记下此刻各会话的上级，回来挂接时上级变了（被别人移走）就不接。
    const expect = Object.fromEntries(okSids.map(sid => [sid, tree.parentOf(sid)]));
    const first = recallableSession(okSids[0]);
    const opts = { title, workspaceLabel: title, openInBackground: true, hubTeamLead: true, ...(kind === 'codeagent' ? { codeagentAccount: 'pool' } : {}) };
    const cwd = String(args.cwd || first?.cwd || '');
    if (cwd) opts.cwd = cwd;
    if (args.id) opts.id = String(args.id);
    const session = await createSession({ kind, opts });
    if (!session?.id) throw Error('Hub 没返回新会话');
    // 建会话期间 Hub 开始关闭：不再落盘半截的树（新会话留在侧栏顶层）。
    if (frozen) throw Error('Hub 正在关闭，新负责人会话已建但没挂接任何会话');
    const leadSid = session.id;
    const team = teamOfLead(leadSid) || newTeam(leadSid);
    Object.assign(team, { registered: true, registeredAt: team.registeredAt || now(), project: title, goal });
    save(team);
    const warnings = [];
    let up = null;
    if (parentSid) {
      const pv = typeof args.allow === 'function' ? args.allow(parentSid, { forParent: true }) : true;
      // 建会话期间上级可能被挂深了：新负责人此刻还没有下级（高度 1），attachCheck 会放行，这里按「它要带下级」复核。
      const pDepth = tree.depthOf(parentSid);
      const bad = pv === false || (pv && typeof pv === 'object' && pv.ok === false) ? { reason: pv?.reason || '上级已不在你的子树里（执行时复核）' }
        : pDepth + 1 >= TeamTree.MAX_LEVELS ? { reason: `上级现在在第 ${pDepth} 级，新负责人挂上去后下面再挂就超过 ${TeamTree.MAX_LEVELS} 级；它留在顶层` }
          : attachCheck(parentSid, leadSid);
      if (bad) warnings.push(`新负责人没能挂到上级下面：${bad.reason}`);
      else {
        try { up = linkChild(parentSid, leadSid, { role: '中层负责人', title, kind, by: args.by || 'cli' }); }
        catch (error) { warnings.push(`新负责人没能挂到上级下面：${error.message}`); }
      }
    }
    const r = attachSessions({ parentSid: leadSid, sids: Object.keys(expect), by: args.by || 'ui', silentParent: true, expect, _returnInternal: true, ...(typeof args.allow === 'function' ? { allow: args.allow } : {}) });
    const kick = [
      `【负责人就任 · 来自 Hub】${approver}新建你来统筹「${title}」。`,
      `目标：${goal}`,
      `你是负责人：下面 ${r.attached.length} 个会话已挂到你名下（编号见 \`"${commandPath()}" status\`），用 send --to m编号 给它们派活、验收它们的交付；不要自己埋头做它们的活。` +
        (parentSid && !warnings.length ? `你自己也有上级「${titleOf(parentSid)}」：进展、请示用 send --to lead，全部完成后用 \`${deliverCmd()}\` 交卷。` : `全部完成后向${approver}汇报。`),
      r.attached.length ? briefingText(leadSid, r.attached, { header: false, extras: r._extras, wokenSids: r.woken, notedSids: r.noted }) : '',
      '先读接管简报，再给每个下级发下一步安排。',
    ].filter(Boolean).join('\n\n');
    // 一个也没挂上（等待期间都被移走或并发重复挂接）：不发「先读接管简报」的就任消息，明确返回失败。
    if (!r.attached.length) {
      const why = '所选会话在建负责人期间都没能挂上，没有给新负责人派活；可以关掉它或重新挂接';
      if (up) enqueue(up.team, 'hub', LEAD, `新建中层负责人 ${up.member.memberId}「${title}」时所选会话都没挂上，它目前没有下级也没有任务。`, { wake: false, passive: true });
      return { ok: false, sessionId: leadSid, title, attached: [], moved: [], rejected: pre.concat(r.rejected), warnings: warnings.concat(r.warnings, [why]),
        woken: [], noted: [], wokenCount: 0, notedCount: 0, wakeSummary: '本次叫醒 0 个、留言 0 个', note: why };
    }
    if (up) enqueue(up.team, 'hub', LEAD, `已新建中层负责人 ${up.member.memberId}「${title}」挂在你下面，统筹：${clip(goal.replace(/\s+/g, ' '), 200)}。它交付、请示会发给你。`, { wake: false, passive: true });
    // 新负责人只叫醒一次：需要叫醒自述的下级到齐，或最多等 briefWaitMs。
    holdBriefing(team, kick, r._wokenMembers || [], r._askIds || {}, { kickoff: true });
    return {
      ok: true, sessionId: leadSid, title, attached: r.attached, moved: r.moved, rejected: pre.concat(r.rejected), warnings: warnings.concat(r.warnings),
      woken: r.woken, noted: r.noted, wokenCount: r.wokenCount, notedCount: r.notedCount, wakeSummary: r.wakeSummary,
    };
  }
  // ---- 整棵树一览（侧栏 team:tree 与 hub tree show 共用）----
  function classify(sid, rateWaiting = false) {
    const s = sessionManager.getSession(sid);
    let cls = '';
    if (s) { try {
      const row = rateWaiting ? { ...s, resumeCandidate: { source: 'rate', auto: true } } : s;
      const view = require('../../core/session-sidebar-state').sidebarItemClassification(row, { now: now() });
      cls = view.activity?.kind === 'rate' ? 'rate' : view.state;
    } catch {} }
    // 组队判忙说它在跑、侧栏分类却还是空闲时，以在跑为准（宁可算工作）。
    const st = sessionState(sid);
    if (cls && !(['idle', 'unread', 'dorm'].includes(cls) && st === 'running')) return cls;
    return st === 'running' ? 'run' : st === 'idle' ? 'idle' : 'dorm';
  }
  // 卡住只认「回合在跑、不在等用户、却 10 分钟没有输出」；后台任务、定时续跑、等确认都不算。
  function stuckReason(sid, detail = null) {
    try {
      if (['bg', 'timer', 'wait', 'rate'].includes(detail)) return '';
      if (!sessionManager.isAgentTurnActive?.(sid)) return '';
      const last = lastOutputAt(sid);
      return last && now() - last > STALL_MS ? `运行中却 ${Math.floor((now() - last) / 60000)} 分钟没有输出` : '';
    } catch { return ''; }
  }
  // 只列在树上的会话：有在队下级、或登记过且会话开着的负责人，以及他们的全部在队下级。
  function teamTree(args = {}) {
    load();
    const rateWaiting = deps.rateWaitingIds?.();
    const ix = tree.index();
    const exists = sid => !!recallableSession(sid);
    let start = [];
    if (args.rootSid) { const r = String(args.rootSid); if (exists(r)) start = [r]; }
    else for (const [sid, t] of teams) {
      // 上级会话已关（不在 Hub 里）：这棵活子树从它这里起头列出，与侧栏一致。
      if (ix.leadOf.has(sid) && exists(ix.leadOf.get(sid).leadSid)) continue;
      if (!((ix.kids.get(sid) || []).length || (t.registered && sessionManager.getSession(sid)))) continue;
      if (exists(sid)) start.push(sid);
    }
    const memberRec = sid => { const up = ix.leadOf.get(sid); return up ? (teams.get(up.leadSid)?.members || []).find(m => m.memberId === up.memberId) : null; };
    // 发给某会话、还在排队的正式消息（任何一队）：算它的待办。
    const pendingFor = new Set();
    for (const tt of teams.values()) for (const x of tt.messages || []) if (x.state === 'queued' && !x.passive) { const sid = memberById(tt, x.to)?.sid; if (sid) pendingFor.add(sid); }
    const out = [];
    const visit = (sid, parentSid, depth, seen) => {
      if (seen.has(sid) || depth > 8) return null;
      seen.add(sid);
      const t = teams.get(sid), rec = memberRec(sid), kidIds = ix.kids.get(sid) || [];
      const node = { sid, parentSid, depth, isLead: kidIds.length > 0 || !!t?.registered, memberId: ix.leadOf.get(sid)?.memberId || null,
        title: titleOf(sid), state5: 'work', rollup: null, oneLine: '', lastActivityAt: lastActivityOf(sid), detail: classify(sid, rateWaiting?.has(sid)) };
      out.push(node);
      const kids = kidIds.map(k => visit(k, sid, depth + 1, seen)).filter(Boolean);
      const desc = [];
      for (const k of kids) desc.push(k.state5, ...k._desc);
      const stuck = stuckReason(sid, node.detail);
      const decision = (t?.plans || []).some(p => p.status === 'pending');
      const childBusy = kids.some(k => k.state5 !== 'done');
      const inflight = (t?.members || []).some(m => m.status === 'creating') || pendingFor.has(sid);
      node.state5 = TreeState.state5(node.detail, { stuck, decision, childBusy, inflight, delivered: !!rec?.deliveredAt });
      node.rollup = TreeState.rollup(desc);
      node.oneLine = clip(String(stuck || (node.isLead && t?.goal ? t.goal : '') || originalTask(sid) || rec?.role || node.title).replace(/\s+/g, ' '), 80);
      node._desc = desc;
      return node;
    };
    const order = start.map(sid => ({ sid, at: lastActivityOf(sid) })).sort((a, b) => b.at - a.at).map(x => x.sid);
    for (const sid of order) visit(sid, args.rootSid ? (ix.leadOf.get(sid)?.leadSid || null) : null, args.rootSid ? tree.depthOf(sid, ix) : 1, new Set());
    return out.map(({ _desc, ...n }) => n);
  }
  function setBriefer(fn) { briefer = typeof fn === 'function' ? fn : null; }
  function manualKickoff(team, member, task) {
    const leadTitle = String(sessionManager.getSession(team.leadSid)?.title || '负责人').slice(0, 40);
    return [
      `【组队说明 · 来自 Hub】${approver}把你手动加入了负责人「${leadTitle}」的团队，你是成员 ${member.memberId}。`,
      task ? `你的任务：${task}` : `${approver}会在本会话里直接给你布置任务；在那之前只回复一句「已入队，等待任务」，不做别的。`,
      '',
      ...(driver.enabled() && member.access === 'read' ? guardGuidance('read', member.kind) : []),
      ...teamRules({ kind: member.kind, access: member.access, depth: tree.depthOf(member.sid) }),
    ].join('\n');
  }
  // 启动中心「负责人」下拉的选项：现有负责人按最近活动排序；会话已不在 Hub 的、本身是别人成员的不列。
  function leadOptions() {
    load();
    const activity = sid => { const s = sessionManager.getSession(sid); return Math.max(lastOutputAt(sid) || 0, Number(s?.lastMessageTime) || 0, Number(s?.createdAt) || 0); };
    const activeMembers = sid => (teams.get(sid)?.members || []).filter(m => m.status === 'active').length;
    // 休眠的负责人不列（挂上去也要先叫醒它）；右键菜单同样不给休眠负责人「创建子会话…」。
    const ix = tree.index(); // 多级树：中层也能当负责人选项，最底层（第 3 级）不列
    return [...teams.keys()].filter(sid => {
      const s = sessionManager.getSession(sid);
      return s && s.status !== 'dormant' && tree.depthOf(sid, ix) < TeamTree.MAX_LEVELS && (canLead(s) || !!teams.get(sid)?.registered);
    })
      .map(sid => ({ sid, title: String(sessionManager.getSession(sid)?.title || sid.slice(0, 8)), lastActive: activity(sid), members: activeMembers(sid) }))
      .sort((a, b) => b.lastActive - a.lastActive);
  }

  // ---- 消息 ----
  function resourceNotice(team) {
    try {
      const { free, total } = memInfo() || {};
      if (!Number.isFinite(free) || free < 0 || !(total > 0)) return;
      if (free >= 6 * 1024 ** 3 && free / total >= 0.1) return;
      const last = resourceAlerted.get(team.leadSid), t = now();
      if (last != null && t - last < RESOURCE_ALERT_COOLDOWN_MS) return;
      resourceAlerted.set(team.leadSid, t);
      enqueue(team, 'hub', LEAD, `【内存提醒，不拦人】本机可用内存只剩 ${(free / 1024 ** 3).toFixed(1)} GB（共 ${(total / 1024 ** 3).toFixed(0)} GB），新成员已创建。建议让已交付或闲置成员离队休眠，腾出内存。`, { wake: false });
    } catch (error) { logger.warn?.('[team] 内存提醒失败', error.message); }
  }
  // 短号只在本队内递增；旧消息继续保留长编号。
  function nextSeq(team) { team.msgSeq = Math.max(Number(team.msgSeq) || 0, ...(team.messages || []).map(m => Number(m.seq) || 0)) + 1; return team.msgSeq; }
  const ref = m => m.seq ? `#${m.seq}` : m.id;
  const srcRef = m => m.sourceSeq ? `#${m.sourceSeq}` : m.sourceId;
  const cmdLine = (cmd, parts) => `下文 hub-team 指 \`"${cmd}"\`（调用写完整路径，PowerShell 前加 &）：${parts.join('；')}。`;
  function enqueue(team, from, to, text, extra = {}) {
    team.messages ||= [];
    const item = { id: newId('msg'), from, to, text, state: 'queued', at: now(), ...extra };
    if (!item.seq) item.seq = nextSeq(team);
    team.messages.push(item);
    trackConvo(team, item);
    if (team.messages.length > 500) team.messages = team.messages.filter(m => m.state !== 'sent').concat(team.messages.slice(-300)).filter((m, i, a) => a.indexOf(m) === i);
    save(team);
    setImmediate(() => flush(team).catch(error => logger.warn?.('[team] 投递失败', error.message)));
    return item;
  }
  // 已收工的成员带 --deliver 再交卷会先被改回 active（自动归队）；后面的校验或落盘一旦抛错，要把它恢复成离队，免得半路归队。
  function send(callerSid, args, precheck = null) {
    const former = !teamOfMember(callerSid) ? teamOfFormerMember(callerSid) : null;
    const before = former ? { ...former.member } : null;
    try { return sendCore(callerSid, args, precheck); }
    catch (error) {
      if (before && former.member.status !== 'dismissed') {
        for (const key of Object.keys(former.member)) delete former.member[key];
        Object.assign(former.member, before);
      }
      throw error;
    }
  }
  function sendCore(callerSid, args, precheck = null) {
    const toId = String(args.to || '');
    // 多级树：中层 --to lead 走上级队（它是成员），--to mN 走本队（它是负责人）。
    let found = callerCtx(callerSid, toId, args.scope === 'up');
    // 已离队的中层（自己还带队）发 --to lead：本队里 lead 就是它自己，按「已离队成员来信」走原上级队。
    if (found && found.member.memberId === LEAD && toId === LEAD) found = null;
    const text = String(args.message || '');
    if (!text.trim()) throw Error('message 不能为空');
    let rejoined = false;
    if (!found) {
      const former = teamOfFormerMember(callerSid);
      if (toId !== LEAD) throw Error(former ? '你已离队，只能 send --to lead 把结果或留言交给负责人' : '你还不在任何团队里；负责人先用 propose 提交招人计划');
      if (!former && TeamTree.TOP_REASONS.includes(latestDismissed(callerSid)?.member.dismissReason)) throw Error(`${topNote(latestDismissed(callerSid).member.dismissReason)}；结果直接向${approver}汇报`);
      if (!former && teamOfLead(callerSid)) throw Error(`你在顶层，没有上级；结果直接向${approver}汇报`);
      // 负责人会话已被关掉：送进团队队列也没人收，按「找不到团队」落盘。
      if (!former || sessionState(former.team.leadSid) === 'missing') return saveOrphan(callerSid, args, args.deliver === true, former?.team.leadSid);
      const { team: fTeam, member: fm } = former;
      // 交付后被 Hub 自动收工的成员又交付：直接归队（与负责人叫回同一套），交付照常走、照常收工。
      // 走到这里说明它既不是负责人、也不在别的队里干活（否则上面已找到），归队不会一人两队。
      // 普通留言不归队（否则它没有交付标记，不会再被收工，负责人也不知道它回来了），作为来信转给负责人。
      if (fm.dismissReason !== 'delivered' || args.deliver !== true || occupiedSlots(fTeam) >= MAX_MEMBERS) {
        const why = fm.dismissReason !== 'delivered' ? 'lead' : args.deliver !== true ? 'note' : 'full';
        return leftLetter(fTeam, fm, text, args.deliver === true, why, args.wake);
      }
      // 自动归队 = 重新挂回原上级：它离队后若自己带了下级，按树规则复核（成环或超过 3 级就只转来信）。
      const treeBad = tree.checkAttach(fTeam.leadSid, callerSid);
      if (treeBad) return leftLetter(fTeam, fm, text, true, 'tree', args.wake, treeBad.reason);
      fm.status = 'active'; fm.recalledAt = now(); fm.moveSeq = nextMoveSeq(); rejoined = true;
      for (const key of ['dismissedAt', 'dismissReason', 'suspendPending', 'suspendError', 'suspendedAt']) delete fm[key];
      found = former;
    }
    const { team, member: caller } = found;
    const requested = antiStall() && args.deliver === true;
    if (requested && (caller.memberId === LEAD || toId !== LEAD)) throw Error('--deliver 只用于成员向负责人交付结果（send --to lead --deliver）');
    const proof = requested && driver.enabled()
      ? require('./reply-identity').compare(caller, precheck?.evidence, sessionManager.getSession(callerSid)) : null;
    // 指定型号的交卷必须有本轮正向证据，核不到也给负责人送原文，但不能自动收工。
    const deliver = requested && !proof?.mismatch && !proof?.unverified;
    const rec = caller.memberId === LEAD ? (team.members || []).find(m => m.memberId === toId) : null;
    if (args.note === true && !rec) throw Error(caller.memberId === LEAD ? 'to 写本队成员编号（m1、m2…）' : '--note 只用于负责人给成员留言');
    // 负责人给成员留言（--note，或 wake:false）：只是知会，不算派活/返工——不叫醒、不清交卷标记、
    // 不叫回已离队的成员，随下一条正式消息一起送。只有显式 --note 对已离队成员报错；wake:false 发给已离队成员保持旧行为（叫回送达）。
    const leadNote = !!rec && (args.note === true || (args.wake === false && rec.status !== 'dismissed'));
    if (leadNote && rec.status === 'dismissed') throw Error(`${toId} 已离队，留言（--note）不会叫回它；要返工就去掉 --note 正式发送`);
    if (leadNote && args.interrupt === true) throw Error('--note 是留言，不能和 --interrupt 同用');
    // 交付后被 Hub 收工的成员：负责人再派活就叫回它（同一会话、上下文还在），不用重新招人。
    if (rec?.status === 'dismissed' && rec.dismissReason !== 'delivered') throw Error(`${toId} 已被你让它离队，不再收团队消息；需要人手请重新提交计划（另一位成员编号见 status）`);
    if (rec?.status === 'dismissed' && rec.dismissReason === 'delivered' && rec.sid) {
      if (sessionState(rec.sid) === 'missing') throw Error(`${toId} 的会话已被关闭，需要人手请重新提交计划`);
      if (teamOfMember(rec.sid)) throw Error(`${toId} 的会话离队后已挂到别的负责人下面，不能叫回；需要人手请重新提交计划`);
      // 叫回 = 重新挂回本队：它离队后可能自己带了下级，按树规则复核。
      const bad = tree.checkAttach(team.leadSid, rec.sid);
      if (bad) throw Error(`叫回 ${toId} 会${bad.reason}；需要人手请重新提交计划`);
      if (occupiedSlots(team) >= MAX_MEMBERS) throw Error(`每位负责人最多 ${MAX_MEMBERS} 名成员，先让用不上的成员离队再叫回 ${toId}`);
      rec.status = 'active'; rec.recalledAt = now(); rec.moveSeq = nextMoveSeq();
      for (const key of ['dismissedAt', 'dismissReason', 'suspendPending', 'suspendError', 'suspendDetail', 'suspendedAt']) delete rec[key];
    }
    const target = memberById(team, toId);
    if (!target || target.memberId === caller.memberId) throw Error('to 写本队另一位成员编号（负责人是 lead，成员是 m1、m2…）');
    const peer = caller.memberId !== LEAD && target.memberId !== LEAD;
    if (peer && !(team.grants || []).includes(pair(caller.memberId, target.memberId))) throw Error('成员之间直接交流要负责人先开放；请先发给 lead 说明原因');
    // 回 Hub 自述请求的那一条：模板本身就让写「卡了多久、卡在哪」，不按关键词判紧急，只有显式 --wake 才叫醒。
    const selfReply = target.memberId === LEAD && !requested && args.wake !== true && isSelfReportReply(team, caller.memberId);
    const wake = target.memberId === LEAD ? (requested || args.wake === true || (args.wake !== false && !selfReply && URGENT_RE.test(text))) : !leadNote;
    const interrupt = caller.memberId === LEAD && args.interrupt === true;
    // 负责人给已交付的成员正式派新活：交付作废，它重新算在干活，不会被收工；留言（--note）不算。
    if (rec && !leadNote && rec.deliveredAt) for (const key of ['deliveredAt', 'deliverMsgId', 'deliverSentAt']) delete rec[key];
    if (rec && !leadNote) for (const key of ['replyModel', 'modelMismatch', 'replyModelUnverified']) delete rec[key];
    if (rec && !leadNote && rec.raceDeliveryPath && (team.plans || []).some(p => p.race && p.id === rec.planId && p.raceState !== 'done')) for (const key of ['raceDeliveryPath', 'raceDeliveredAt']) delete rec[key];
    const archived = archiveMessage(team, caller.memberId, target.memberId, text);
    const { id, at, seq, bodyPath } = archived;
    let notice = archived.notice;
    if (proof) {
      caller.replyModel = proof.model;
      caller.modelMismatch = !!proof.mismatch;
      caller.replyModelUnverified = !!proof.unverified;
      if (proof.mismatch || proof.unverified) {
        for (const key of ['deliveredAt', 'deliverMsgId', 'deliverSentAt', 'raceDeliveryPath', 'raceDeliveredAt']) delete caller[key];
      }
      if (proof.note) notice = '【模型核对】' + proof.note + '\n' + notice;
    }
    // 交付自检：只附在送给负责人的那条消息末尾，原文存档不动；自检失败当没查过。
    const check = deliver && precheck?.line ? precheck : null;
    if (check) notice += `\n${check.line}`;
    const hints = r => ({ ...r, ...(check?.warnings?.length ? { warnings: check.warnings } : {}),
      ...(proof?.mismatch ? { modelMismatch: true, note: proof.note } : {}),
      ...(proof?.unverified ? { replyModelUnverified: true, note: proof.note + (r.note || '') } : {}) });
    const racePlan = deliver ? (team.plans || []).find(p => p.race && !p.raceState && p.id === (team.members || []).find(m => m.memberId === caller.memberId)?.planId) : null;
    if (racePlan) {
      const self = team.members.find(m => m.memberId === caller.memberId);
      self.raceDeliveryPath = TeamRace.recordDelivery(raceDir(team, racePlan), self, check ? `${text}\n\n${check.line}` : text, id); self.raceDeliveredAt = at;
      self.deliveredAt = at; self.deliverMsgId = id; self.deliverSeq = seq; delete self.deliverSentAt;
      self.lastReply = { id, seq, at, deliver: true }; // 赛马交付不进消息队列，回报时刻直接记
      save(team); setImmediate(() => { try { checkRaces(team); } catch (error) { logger.warn?.('[team] 赛马巡检失败', error.message); } });
      const left = TeamRace.stragglers(team, racePlan).length;
      return hints({ messageId: id, seq, status: 'held', note: left ? `赛马交付已登记，还有 ${left} 位参赛者没交；全员交齐后 Hub 出成绩单统一交给负责人。` : '赛马交付已登记，你是最后一位；Hub 正在出成绩单交给负责人。' });
    }
    if (deliver) {
      // 交付消息送进负责人会话、负责人处理完后再离队休眠，见 releaseDelivered。
      const self = (team.members || []).find(m => m.memberId === caller.memberId);
      if (self) { self.deliveredAt = at; self.deliverMsgId = id; delete self.deliverSentAt; }
    }
    // 新负责人在等挂接来的子会话自述：普通自述并进接管简报一起送，负责人只叫醒一次；正式交卷（--deliver）不被拖住。
    const briefHold = target.memberId === LEAD ? activeBriefHoldFor(team, caller.memberId) : null;
    const holdSelfReport = !!briefHold && !requested;
    const item = enqueue(team, caller.memberId, target.memberId, notice, { id, seq, at, wake, interrupt, bodyPath, ...(leadNote ? { passive: true, leadNote: true } : {}), ...(deliver ? { deliver: true } : {}), ...(target.memberId === LEAD && !deliver && args.wake === true ? { ask: true } : {}), ...(holdSelfReport ? { holdBriefId: briefHold.id } : {}) });
    if (briefHold) {
      briefHold.received ||= [];
      if (!briefHold.received.includes(caller.memberId)) briefHold.received.push(caller.memberId);
      if (!settleBriefHolds(team)) save(team);
    }
    const briefStillHeld = holdSelfReport && (team.pendingBriefings || []).some(h => h.id === briefHold.id);
    if (peer) enqueue(team, caller.memberId, LEAD, `（抄送）${caller.memberId} → ${target.memberId}：${text.slice(0, 160)}${text.length > 160 ? '…（摘要，原文见消息编号）' : ''}`, { wake: false, copy: true, sourceId: id, sourceSeq: seq, copyTo: target.memberId });
    const back = rejoined ? '你交付后曾被 Hub 收工，这次已自动重新归队。' : '';
    const front = leadNote ? null : blockedBy(team, target.memberId, item);
    return hints({ messageId: item.id, seq: item.seq, bodyPath, status: 'queued', note: back + (front ? `${waitText(front)}；对方提前恢复且有新消息时会早些送达。不用重发，可用 status 查看。` : '') + (target.memberId === LEAD
      ? (briefStillHeld ? `已收到你的自述；新负责人还在等其他子会话自述到齐（最多 ${Math.max(1, Math.round(briefWaitMs() / 60000))} 分钟），到齐后合并一次送达。`
        : deliver ? (antiStall() ? '已作为交付发给负责人（会叫醒它）。负责人收到并处理完后，Hub 让你离队休眠；要返工它会直接叫醒你。' : '已作为交付发给负责人（会叫醒它）。')
        : wake ? '已排队，负责人空闲时送达（会叫醒它）。' : '已留言，负责人下次被叫醒时一起送达。')
      : leadNote ? `已留言给 ${target.memberId}：不叫醒它、不改它的交卷状态，随你下一条正式消息一起送达。`
      : (interrupt ? '对方忙时直接插进它当前的工作，空闲时作为新任务送达。' : '已排队，对方空闲时送达。')) });
  }
  // 撤回排队中的消息（hub-team cancel，2026-12-06 从上游版本移植）：原发件人或负责人可撤。判断与改状态之间没有 await——
  // flush 在 await 发送之前就把要发的条目同步改成 sending，所以这里看到 queued 就一定还没交出去，撤回与投递只会有一个赢家。
  // 中层的消息可能在本队，也可能在上级队：按「本队 → 上级队」逐个找，只有「这队没有这条」才换下一队（notHere）。
  const notHere = text => Object.assign(Error(text), { notHere: true });
  function acrossTeams(ctxs, fn) {
    if (!ctxs.length) throw Error('你还不在任何团队里');
    let first = null;
    for (const c of ctxs) { try { return fn(c); } catch (error) { if (!error.notHere) throw error; first ||= error; } }
    throw first;
  }
  // 中层收到的上级队消息编号写成「上#12」（formatBatch），read / cancel 写 上12 或 up12 就只在上级队里找。
  const UP_REF_RE = /^(?:上|up)#?(\d{1,7})$/i;
  function refCtxs(callerSid, raw, extra = []) {
    const hit = UP_REF_RE.exec(String(raw || '').trim());
    if (!hit) return { ref: raw, ctxs: [...callerCtxs(callerSid), ...extra] };
    const up = teamOfMember(callerSid) || extra[0];
    if (!up) throw Error('你没有上级队；编号写 #12 这样的短号');
    return { ref: hit[1], ctxs: [up] };
  }
  function cancel(callerSid, args) {
    const { ref, ctxs } = refCtxs(callerSid, args.messageId ?? args.id);
    return acrossTeams(ctxs, found => cancelIn(found, { ...args, messageId: ref, id: ref }));
  }
  function cancelIn(found, args) {
    const { team, member: caller } = found;
    const raw = String(args.messageId ?? args.id ?? '').trim();
    if (!raw) throw Error('用法：cancel --id <短号数字或 msg- 长编号>');
    const seqHit = /^#?(\d{1,7})$/.exec(raw);
    const item = (team.messages || []).find(m => seqHit ? m.seq === Number(seqHit[1]) : m.id === raw);
    if (!item) {
      // 赛马交付由 Hub 收着、不进消息队列：按交付编号认出来，明确说不支持。
      const raced = (team.members || []).find(m => m.raceDeliveryPath && (seqHit ? m.deliverSeq === Number(seqHit[1]) : m.deliverMsgId === raw));
      if (raced) throw Error('赛马暂存交付不支持撤回');
      throw notHere(seqHit ? `本团队没有排队中的 #${seqHit[1]}（只能撤回近期还在队列里的消息）` : '本团队没有这条消息（写 12 这样的短号或 msg- 开头的长编号）');
    }
    if (caller.memberId !== LEAD && item.from !== caller.memberId) throw Error('只有原发件人或负责人能撤回这条消息');
    const base = { id: item.id, ...(item.seq ? { seq: item.seq } : {}) };
    if (item.state === 'cancelled') return { ok: true, ...base, state: 'cancelled', alreadyCancelled: true };
    if (item.state === 'sending' || item.state === 'waiting-model') throw Error('消息正在送出，无法撤回');
    if (item.state === 'sent') throw Error('消息已送达，无法撤回');
    if (item.state !== 'queued') throw Error(`消息当前状态为 ${item.state}，只能撤回还在排队的消息`);
    const at = now();
    Object.assign(item, { state: 'cancelled', cancelledAt: at, cancelledBy: caller.memberId });
    delete item.retryAt;
    let cancelledCopies = 0;
    for (const m of team.messages || []) if (m.sourceId === item.id && m.state === 'queued') { Object.assign(m, { state: 'cancelled', cancelledAt: at, cancelledBy: caller.memberId }); cancelledCopies++; }
    // 撤的是交付：成员身上「已交付」的标记一并清掉，否则它没交付成功，还会被当成交付后离队休眠。
    if (item.deliver) {
      const rec = (team.members || []).find(m => m.memberId === item.from);
      if (rec && rec.deliverMsgId === item.id) for (const key of ['deliveredAt', 'deliverMsgId', 'deliverSentAt']) delete rec[key];
    }
    save(team);
    return { ok: true, ...base, state: 'cancelled', cancelledCopies, note: `已撤回${cancelledCopies ? `（连同 ${cancelledCopies} 条抄送）` : ''}，对方不会再收到这条消息${item.deliver ? '；交付已撤回，需要时重新 --deliver' : ''}` };
  }
  // 先完整落盘再排队；不能把只剩前半段的合同当成功投递。
  function archiveMessage(team, from, to, text) {
    const id = newId('msg'), at = now(), seq = nextSeq(team);
    const archiveDir = path.join(dir(), 'messages', team.leadSid);
    fs.mkdirSync(archiveDir, { recursive: true });
    const bodyPath = text.length > NOTICE_LIMIT ? path.join(archiveDir, id + '.md') : undefined;
    if (bodyPath) fs.writeFileSync(bodyPath, text, { encoding: 'utf8', flag: 'wx' });
    fs.writeFileSync(path.join(archiveDir, id + '.json'), JSON.stringify({ id, seq, from, to, at, text, bodyPath }), { encoding: 'utf8', flag: 'wx' });
    const notice = bodyPath ? `正文已完整保存（${text.length} 字符），执行前先读：${bodyPath}\n以下仅为预览：${text.slice(0, 240)}…` : text;
    return { id, at, seq, bodyPath, notice };
  }
  // 负责人让它离队的成员还有结果要交：不自动归队，原文落盘后作为来信送给负责人（交付会叫醒负责人），由负责人决定是否叫回。
  // why：lead＝负责人让它离队；note＝交付后被收工、这次只是留言；full＝交付后被收工、想归队但队伍已满员。
  function leftLetter(team, m, text, deliver, why = 'lead', wakeArg, treeWhy = '') {
    const { id, at, seq, bodyPath, notice } = archiveMessage(team, m.memberId, LEAD, text);
    const recall = why === 'lead' ? '要它继续干活请重新提交计划' : `要它继续干活直接 send --to ${m.memberId} 叫回`;
    const head = `（已离队的 ${m.memberId} 来信${deliver ? '·交付' : ''}；它已不在队里，${recall}）`;
    const wake = deliver || wakeArg === true || (wakeArg !== false && URGENT_RE.test(text));
    const item = enqueue(team, m.memberId, LEAD, `${head}\n${notice}`, { id, seq, at, bodyPath, wake, fromFormer: true });
    const reason = why === 'lead' ? '负责人让你离队的' : why === 'full' ? `你交付后已被收工，队伍现在满员（${MAX_MEMBERS} 人），没能自动归队`
      : why === 'tree' ? `你交付后已被收工，按负责人树规则不能挂回原上级（${treeWhy || '会成环或超过层数'}），没能自动归队` : '你交付后已被收工，普通留言不会让你自动归队';
    return { messageId: item.id, seq: item.seq, bodyPath, status: 'queued',
      note: `你已离队（${reason}），这条${deliver ? '交付' : '留言'}已完整保存并作为来信转给负责人${wake ? '（会叫醒它）' : ''}；要不要你继续由负责人决定。` };
  }
  function read(callerSid, args) {
    const former = teamOfMember(callerSid) ? null : teamOfFormerMember(callerSid);
    const { ref, ctxs } = refCtxs(callerSid, String(args.messageId || '').trim(), former ? [former] : []);
    return acrossTeams(ctxs, found => readIn(found, ref));
  }
  function readIn(found, ref) {
    let id = String(ref || '').trim();
    const { team, member } = found;
    const short = /^#?(\d{1,7})$/.exec(id);
    if (short) id = findBySeq(team, Number(short[1])) || '';
    if (!/^msg-[a-zA-Z0-9-]{1,90}$/.test(id)) throw (short ? notHere(`本团队没有 #${short[1]} 这条消息`) : Error('消息编号无效'));
    let item;
    try { item = JSON.parse(fs.readFileSync(path.join(dir(), 'messages', team.leadSid, id + '.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; item = (team.messages || []).find(m => m.id === id); }
    if (!item) throw notHere('本团队没有这条消息；旧版已清理的记录无法恢复');
    if (member.memberId !== LEAD && item.from !== member.memberId && item.to !== member.memberId) throw Error('只有负责人或该消息参与者能读取原文');
    const current = (team.messages || []).find(m => m.id === id);
    return { id: item.id, ...(item.seq ? { seq: item.seq } : {}), from: item.from, to: item.to, at: item.at, text: item.text, bodyPath: item.bodyPath, sourceId: item.sourceId,
      delivery: current ? deliveryView(team, current) : null };
  }
  function findBySeq(team, seq) {
    const hit = (team.messages || []).find(m => m.seq === seq);
    if (hit) return hit.id;
    const archive = path.join(dir(), 'messages', team.leadSid);
    try {
      for (const name of fs.readdirSync(archive)) {
        if (!/^msg-[\w-]+\.json$/.test(name)) continue;
        try { const item = JSON.parse(fs.readFileSync(path.join(archive, name), 'utf8')); if (item.seq === seq) return item.id; } catch {}
      }
    } catch {}
    return null;
  }
  const pair = (a, b) => [a, b].sort().join(':');
  function allow(callerSid, args) {
    const team = teamOfLead(callerSid);
    if (!team) throw Error('只有负责人能开放或收回成员间交流');
    const a = memberById(team, String(args.memberA || '')), b = memberById(team, String(args.memberB || ''));
    if (!a || !b || a.memberId === b.memberId || a.memberId === LEAD || b.memberId === LEAD) throw Error('memberA、memberB 写两位不同的成员编号');
    if (typeof args.allow !== 'boolean') throw Error('allow 写 true 或 false');
    const key = pair(a.memberId, b.memberId), had = team.grants.includes(key);
    if (args.allow && !had) team.grants.push(key);
    if (!args.allow && had) team.grants = team.grants.filter(g => g !== key);
    save(team);
    if (args.allow !== had) {
      const reason = String(args.reason || '').trim();
      const text = args.allow ? `负责人开放了 ${a.memberId} 与 ${b.memberId} 的直接交流${reason ? '：' + reason : ''}。用 send --to <对方编号> 互发，消息会抄送负责人。`
        : `负责人收回了 ${a.memberId} 与 ${b.memberId} 的直接交流。之后经负责人沟通。`;
      // 开放/收回只是记录（status 的 grants 才是权威）：默认旁听留言，随下一批正式消息送达；要两人立刻对话加 --wake。
      const quiet = args.wake === true ? {} : { wake: false, passive: true };
      enqueue(team, LEAD, a.memberId, text, quiet); enqueue(team, LEAD, b.memberId, text, quiet);
    }
    return { ok: true, grants: team.grants.slice(), ...(args.allow !== had ? { notified: args.wake === true ? 'wake' : 'note' } : {}) };
  }

  // 收件人空闲才送；发给负责人的消息只有「要叫醒」的那条到了，才连同攒着的留言一起送。
  async function flush(team) {
    if (frozen || team?.leadDeletedAt) return;
    settleBriefHolds(team);
    // 接管简报合批期间（自述还没到齐、没到最长等待），简报和已到的自述先不送。
    const activeHolds = new Set((team.pendingBriefings || []).map(h => h.id));
    const sendable = m => (m.state === 'queued' || (m.state === 'waiting-model' && (m.modelWait?.recovered || m.modelWait?.confirmed)))
      && !(m.holdBriefId && activeHolds.has(m.holdBriefId));
    const ready = m => sendable(m) && !(m.retryAt > now());
    const queued = (team.messages || []).filter(ready);
    const targets = [...new Set(queued.map(m => m.to))];
    for (const to of targets) {
      if (frozen) return;
      const target = memberById(team, to);
      if (!target) {
        // 交付后离队的成员可被叫回：负责人的留言（--note）留着，叫回后随第一条正式消息一起送；其余照旧作废。
        const rec = (team.members || []).find(m => m.memberId === to);
        // 移到别的上级下面的成员：排队消息转到它现在的上级队，不作废。
        if (rec?.dismissReason === 'moved' && rec.sid) {
          const cur = teamOfMember(rec.sid);
          if (cur && cur.team !== team && TeamTree.isLive(cur.member)) { forwardMoved(team, to, cur.team, cur.member.memberId); continue; }
        }
        const keepNotes = rec?.status === 'dismissed' && rec.dismissReason === 'delivered';
        let changed = false;
        for (const m of queued.filter(x => x.to === to)) {
          if (keepNotes && m.leadNote) continue;
          m.state = 'failed'; m.error = '收件人已离队'; changed = true;
        }
        if (changed) save(team);
        continue;
      }
      const lock = lockOf(team, to);
      if (sending.has(lock)) continue;
      // 重新取一遍：同时进行的另一轮投递可能已经送走了其中几条。
      const items = (team.messages || []).filter(m => ready(m) && m.to === to);
      if (!items.length || (to === LEAD ? !leadDue(items) : !memberDue(items))) continue;
      if (target.kind === 'powershell' || sessionManager.getSession(target.sid)?.kind === 'powershell') {
        // 只在隔离测试里出现的非 AI 成员：消息记为已处理，不往终端里敲字。
        for (const m of items) { m.state = 'sent'; m.via = 'not-ai'; m.sentAt = now(); }
        if (to === LEAD) noteDeliverySent(team, items);
        save(team); continue;
      }
      let state = sessionState(target.sid);
      if (modelWaits.get(target.sid)?.recovered) {
        const live = sessionManager.getSession(target.sid);
        state = !live ? offlineState(target.sid) : live.status === 'dormant' ? 'dormant' : sessionManager.isAgentTurnActive(target.sid) ? 'running' : 'idle';
      }
      if (state === 'dormant' && personalSlotsFull(target)) continue; // 轮到它再叫醒
      if (state === 'missing' || state === 'dormant') {
        // Hub 会让空闲会话自动休眠：有消息要送时把它拉起（只拉侧栏里登记为休眠的会话，关掉的不复活）。
        // 冷却：前两次间隔 1 分钟，之后每 10 分钟最多一次；失败次数供心跳合并提醒负责人。
        const rec = { ...reviveOf(team, to) };
        const gap = antiStall() && rec.failures >= REVIVE_ALERT_AFTER ? REVIVE_COOLDOWN_MS : WAKE_RETRY_MS;
        if (typeof wakeSession === 'function' && !(rec.at && now() - rec.at < gap)) {
          rec.at = now(); setRevive(team, to, rec); save(team); // 先落盘再拉起：重启不重置冷却
          sending.add(lock);
          const stopWake = failure => {
            clearRevive(team, to);
            for (const item of items) { item.state = 'failed'; item.error = String(failure.message || '已取消恢复，待发消息保持停止').slice(0, 300); }
            save(team);
            if (to !== LEAD) enqueue(team, 'hub', LEAD, `${to} 的恢复已停止，原待发任务未发送；${failure.message || '需要时请重新发起'}。`, { wake: true });
          };
          let error = '';
          try {
            const result = await wakeSession(target.sid);
            if (result?.stopped && result.notSent !== false) { stopWake(result); continue; }
            if (result === false) error = '侧栏里没有可恢复的记录（可能已被关闭）';
            else if (['missing', 'dormant'].includes(sessionState(target.sid))) error = '拉起后会话仍未运行';
          } catch (e) {
            if (e.stopped && e.notSent !== false) { stopWake(e); continue; }
            error = String(e?.message || e).slice(0, 160) || '拉起失败';
            logger.warn?.('[team] 唤醒失败', target.sid, error);
          } finally { sending.delete(lock); }
          if (error) { rec.failures += 1; rec.error = error; setRevive(team, to, rec); } else clearRevive(team, to);
          save(team);
        }
        continue;
      }
      const substitute = target.requestedModel && driver.enabled() &&
        require('./reply-identity').automaticSubstitute(target, sessionManager.getSession(target.sid));
      if (substitute) {
        const reason = `点名 ${target.requestedModel}，恢复时自动换为其他模型 ${substitute}，任务未发送。请核对成员模型后再派。`;
        for (const item of items) {
          item.state = 'failed'; item.notSent = true; item.error = reason;
        }
        clearRevive(team, to);
        save(team);
        enqueue(team, 'hub', LEAD, `${to} · ${reason}`, { wake: true });
        continue;
      }
      if (state === 'running') {
        const urgent = items.find(m => m.interrupt && !m.passive); // 留言不借正式消息插话
        if (urgent && typeof injectPrompt === 'function') { await interruptNow(team, urgent, target); continue; }
        if (typeof reconcileTurn !== 'function') continue;
        sending.add(lock);
        const targetSid = target.sid;
        try {
          const evidence = await reconcileTurn(targetSid);
          const currentTarget = memberById(team, to);
          if (!currentTarget || currentTarget.sid !== targetSid) {
            for (const item of items) if (item.state === 'queued') { item.state = 'failed'; item.error = '收件人已离队或会话已变化，未发送'; }
            save(team); continue;
          }
          if (items.some(item => item.state !== 'queued' || !team.messages.includes(item))) continue;
          const reason = evidence?.reason || '尚无同回合完成证据，等待核对';
          const changed = items.some(m => m.waitReason !== reason);
          for (const item of items) item.waitReason = reason;
          if (changed) save(team);
          if (frozen || !evidence?.reconciled || sessionState(target.sid) !== 'idle') continue;
        } catch (error) {
          for (const item of items) item.waitReason = `回合状态待核对：${String(error.message || error).slice(0, 160)}`;
          save(team); continue;
        } finally { sending.delete(lock); }
      }
      if (personalSlotsFull(target)) continue;
      sending.add(lock);
      if (target.account === PERSONAL_ACCOUNT_ID) personalClaims.set(target.sid, now());
      // 成员侧：开工任务书单独送；其余每次送到第一条正式消息为止，前面攒着的旁听留言随它搭车。
      // 前面有消息在等重发时，新消息不越过它：借这次机会按原顺序从最早的那条送起（2026-12-25，以前会先送新的）。
      const inOrder = (team.messages || []).filter(m => m.to === to && (items.includes(m) || (m.retryAt > now() && sendable(m))));
      const kick = to === LEAD ? null : inOrder.find(m => m.kickoff);
      const batch = to === LEAD ? inOrder : kick ? [kick] : inOrder.slice(0, inOrder.findIndex(m => !m.passive) + 1);
      const submissionId = batch.map(item => item.id).join(':').slice(0, 160);
      let confirmedNotSent = false;
      try {
        batch.forEach(m => {
          if (m.state === 'waiting-model' && m.modelWait?.recovered) {
            const live = sessionManager.getSession(target.sid);
            // A fresh process has no old invocation or confirmation UI. Keep
            // the durable not-sent state until a fresh choice is made. A model
            // explicitly selected since that wait is already user consent.
            const alreadyChosen = live?.modelPinSource === 'user' && live.fixedModel
              && live.fixedModel !== m.modelWait.originalModel && !live.modelConfirmationRequired;
            if (alreadyChosen) {
              if (modelWaits.get(target.sid)?.key === m.modelWait.key) modelWaits.delete(target.sid);
              delete m.modelWait; m.state = 'sending';
            } else {
              sessionManager.updateSessionMeta?.(target.sid, { modelConfirmationRequired: true, modelUnavailableReason: m.modelWait.reason });
              m.modelWait.recovered = false;
            }
          } else m.state = 'sending';
          m.sendingAt = now(); m.submissionId = submissionId;
        });
        save(team);
        const text = batch.length === 1 && batch[0].kickoff ? batch[0].text : to === LEAD ? leadBatchText(team, batch) : formatBatch(team, batch, to);
        const targetSid = target.sid;
        const shouldSubmit = () => !frozen && memberById(team, to)?.sid === targetSid
          && batch.every(item => team.messages.includes(item) && ['sending', 'waiting-model'].includes(item.state));
        if (to !== LEAD && antiStall()) stuck.track(target, batch.find(x => isAsk(x, to)));
        const result = await submitPrompt(targetSid, text, { clientSubmissionId: submissionId, shouldSubmit });
        if (frozen && batch.every(item => item.notSent === true && item.modelWait)) return;
        // These IPC preflight errors precede any write. Also recognize legacy
        // receipts without notSent, but never override explicit uncertainty.
        const preflightRejected = result?.ok === false && !result.unconfirmed && result.notSent !== false
          && (!result.stopped || result.notSent === true) && !['stuck', 'content-mismatch'].includes(result.sendStatus)
          && ['no-session', 'bad-request'].includes(result.error);
        confirmedNotSent = result?.notSent === true || preflightRejected;
        // 回车后才按停止（stopped 但 notSent 不为 true）：成员可能已收到，按「待核对」处理，避免重发出两遍。
        if (result?.unconfirmed || (!confirmedNotSent && (result?.stopped || result?.ok === false
            || ['stuck', 'content-mismatch'].includes(result?.sendStatus))))
          markUnconfirmed(team, batch, to, result.message || result.error || '提交未获得明确确认，可能已送达');
        // A user stop is final even when nothing was sent. Only retry confirmed not-sent receipts.
        else if (result?.ok === false && result.notSent === true && !preflightRejected && !result.stopped && await retryLater(team, batch, to, target, result)) { /* queued with backoff */ }
        else {
          // 粘贴时按停止，CodeAgent 回 {ok:true, stopped:true, notSent:true}：算没送达。
          if (result && (result.ok === false || result.notSent)) {
            const reason = result.message || result.error || '未发送（发送时被停止）';
            batch.forEach(m => { m.state = 'failed'; m.error = String(reason).slice(0, 300); });
            if (to !== LEAD) enqueue(team, 'hub', LEAD, `发给 ${to} 的消息没送达：${String(reason).slice(0, 200)}。内容保留，可用 status 查看后核对。`);
          } else if (result?.ok === true) {
            batch.forEach(m => { m.state = 'sent'; m.notSent = false; m.sentAt = now(); });
            if (to === LEAD) {
              if (team.leadFooterAt == null || now() - team.leadFooterAt >= FOOTER_FULL_EVERY_MS) team.leadFooterAt = now();
              noteDeliverySent(team, batch);
            }
          }
          else markUnconfirmed(team, batch, to, '提交未返回明确回执');
        }
      } catch (error) {
        if (frozen && batch.every(item => item.notSent === true && item.modelWait)) return;
        if (confirmedNotSent || batch.every(item => item.notSent === true)) {
          batch.forEach(m => { m.state = 'failed'; m.error = String(error.message || error).slice(0, 300); });
          if (to !== LEAD) enqueue(team, 'hub', LEAD, `发给 ${to} 的消息没送达：${String(error.message || error).slice(0, 200)}。内容保留，可用 status 查看。`);
        } else markUnconfirmed(team, batch, to, error.message || error);
      } finally {
        sending.delete(lock);
        if (batch.every(item => ['queued', 'failed'].includes(item.state))) personalClaims.delete(target.sid);
        for (const item of batch) if (!['sending', 'waiting-model'].includes(item.state)) delete item.modelWait;
        save(team);
        if ((team.messages || []).some(m => ready(m) && m.to === to)) setImmediate(() => flush(team).catch(() => {}));
      }
    }
  }
  // 交付消息进了负责人会话：从这一刻起等负责人处理完，再让该成员离队休眠（见 releaseDelivered）。
  function noteDeliverySent(team, batch) {
    // 赛马结果送达负责人：参赛者的交付算送达，负责人处理完后按常规离队休眠。
    for (const m of batch.filter(x => x.raceMembers)) for (const id of m.raceMembers) {
      const rec = (team.members || []).find(x => x.memberId === id);
      if (rec && rec.deliveredAt) rec.deliverSentAt = m.sentAt;
    }
    for (const m of batch.filter(x => x.deliver)) {
      const rec = (team.members || []).find(x => x.memberId === m.from);
      if (rec && rec.deliverMsgId === m.id) rec.deliverSentAt = m.sentAt;
    }
  }
  // 成员侧：只剩 passive（负责人留言、开放/收回通知）时不单独叫醒、也不拉起成员，随下一批正式消息送达。
  const memberDue = items => items.some(m => !m.passive);
  // Hub 的旁听通知（passive，如「m3 已交付、已离队休眠」）只是记录，自己不触发投递，跟着下一批正式消息一起送。
  function leadDue(all) {
    const items = all.filter(m => !m.passive);
    if (!items.length) return false;
    if (items.some(m => m.wake !== false) || items.length >= NOWAKE_MAX_COUNT) return true;
    return now() - Math.min(...items.map(m => Number(m.at) || now())) >= NOWAKE_MAX_AGE_MS;
  }
  // 明确没写进对方输入框的消息：按 1/3/10 分钟退避重发；输入待处理时交给用户，其余故障可自动重启一次。
  async function retryLater(team, items, to, target, result) {
    const reason = String(result.message || result.error || '未发送').slice(0, 160);
    const tries = Math.max(...items.map(m => m.retries || 0));
    // 排在后面的一起等到同一时刻，保持先后；它们自己的重试次数不变。
    const holdRest = at => { for (const m of team.messages || []) if (m.to === to && ['queued', 'waiting-model'].includes(m.state) && !items.includes(m) && !(m.retryAt >= at)) m.retryAt = at; };
    // 新消息带着提前试的这一次没成：不算进重试次数，仍按原定时间重发。
    const due = Math.max(...items.map(m => m.retryAt || 0));
    if (due > now()) {
      for (const m of items) { m.state = 'queued'; m.retryAt = due; m.error ||= reason; }
      holdRest(due);
      return true;
    }
    // 停在 WeLink 连接页：第一次就告诉负责人，不让他等到重发次数用完才知道；也绝不自动重启（重启会断开正在扫的码或已有连接）。
    const welinkPage = [result.code, result.error].includes('welink-page');
    if (welinkPage && tries === 0 && to !== LEAD) enqueue(team, 'hub', LEAD, `${to} 的终端停在 WeLink 连接页，发给它的消息还没送出。Hub 会在 1、3、10 分钟后各重试一次；要马上送达，请到该成员终端按 Esc 回到输入框。`);
    if (tries < RETRY_BACKOFF_MS.length) {
      for (const m of items) {
        m.retries = (to === LEAD ? m.retries || 0 : tries) + 1; m.state = 'queued'; m.retryAt = now() + RETRY_BACKOFF_MS[tries];
        m.error = `${reason}；第 ${tries + 1} 次自动重发排在 ${Math.round(RETRY_BACKOFF_MS[tries] / 60000)} 分钟后`;
      }
      holdRest(now() + RETRY_BACKOFF_MS[tries]);
      return true;
    }
    // 负责人一次收一整批，各条次数不同：只有用完的判失败，后来的继续按自己的次数重发。
    const rest = to === LEAD ? items.filter(m => (m.retries || 0) < RETRY_BACKOFF_MS.length) : [];
    if (rest.length) {
      for (const m of items) if (!rest.includes(m)) { m.state = 'failed'; m.error = reason; }
      return retryLater(team, rest, to, target, result);
    }
    if (welinkPage) throw Error('终端停在 WeLink 连接页，未自动重启（重启会断开 WeLink 连接）；请到该成员终端按 Esc 回到输入框后重发');
    // 重启会清空终端草稿；输入保护回执只通知负责人，也兼容旧入口仅返回文字的回执。
    if ([result.code, result.error].includes('codeagent-input-residual')
        || /终端输入框有未发送内容|尚未确认终端输入已清空|终端输入已变化或无法确认/.test(String(result.message || result.error || ''))) {
      throw Error('终端输入框有未发送内容或尚未确认已清空，未自动重启；请先到该成员终端处理');
    }
    if (to === LEAD || items.some(m => m.restarted)) return false;
    // 30 分钟内同一成员只自动重启一次；刚重启过的，排在后面的消息也等重启后再试一轮。
    if (!target.autoRestartAt || now() - target.autoRestartAt >= RESTART_COOLDOWN_MS) {
      if (typeof restartSession !== 'function') return false;
      // Persist before invoking: a Hub restart must not reset the attempt limit.
      target.autoRestartAt = now(); target.autoRestartConfirmed = false; save(team);
      let ok = false;
      try { const r = await restartSession(target.sid); ok = r?.ok === true || (r?.id === target.sid && !!sessionManager.getSession(target.sid)); }
      catch (error) { logger.warn?.('[team] 自动重启失败', target.sid, error.message); }
      target.autoRestartConfirmed = ok;
      if (!ok) return false;
      enqueue(team, 'hub', LEAD, `${to} 连续 ${RETRY_BACKOFF_MS.length + 1} 次没能接收消息（${reason}），Hub 已自动重启它一次（接着原会话历史），消息会在它就绪后重发。`);
    }
    if (!target.autoRestartConfirmed) return false;
    for (const m of items) { m.restarted = true; m.retries = 0; m.state = 'queued'; m.retryAt = now() + RETRY_BACKOFF_MS[0]; m.error = `${reason}；已自动重启 ${to}，1 分钟后重发`; }
    holdRest(now() + RETRY_BACKOFF_MS[0]);
    return true;
  }
  function lastOutputAt(sid) {
    return typeof sessionManager.getGroupChatLastActivity === 'function' ? Number(sessionManager.getGroupChatLastActivity(sid)) || 0 : 0;
  }
  // 心跳巡检：只读、零 token。成员运行中却长时间无输出、离线且自动拉起失败够次数、全队空转，就叫醒负责人说明；
  // 交付后负责人已处理完的成员在这里离队休眠。
  function watch() {
    const t = now();
    if (t - lastWatch < WATCH_MS) return;
    lastWatch = t;
    stuck.prune(!antiStall());
    for (const team of teams.values()) {
      if (team.leadDeletedAt) continue;
      let changed = false;
      const offline = [];
      for (const m of team.members || []) {
        if (m.status === 'dismissed' && m.suspendPending) { if (antiStall()) suspendDismissed(team, m); continue; }
        if (m.status !== 'active' || !m.sid) continue;
        const state = sessionState(m.sid);
        if ((state === 'running' || state === 'idle') && clearRevive(team, m.memberId)) changed = true;
        if (antiStall() && stuck.check(team, m, state, t)) continue;
        if (state === 'running') {
          const last = lastOutputAt(m.sid);
          if (!last || t - last < STALL_MS) { if (alerted.get(m.sid)?.kind === 'stall') alerted.delete(m.sid); continue; }
          const key = 'stall:' + last;
          if (alerted.get(m.sid)?.key === key) continue;
          alerted.set(m.sid, { kind: 'stall', key });
          enqueue(team, 'hub', LEAD, `${m.memberId}（${m.title}）显示在运行中，但已 ${Math.round((t - last) / 60000)} 分钟没有任何终端输出，可能卡住；发给它的消息会一直排队。先看一眼它的会话，确认卡住再用 restart --member ${m.memberId}。`);
        } else if (state === 'missing' || state === 'dormant') {
          const waiting = (team.messages || []).filter(x => x.to === m.memberId && x.state === 'queued' && !x.passive);
          if (!waiting.length || (state === 'dormant' && personalSlotsFull(m))) continue;
          const oldest = Math.min(...waiting.map(x => Number(x.at) || t));
          if (t - oldest < MISSING_ALERT_MS) continue;
          const key = 'missing:' + oldest;
          if (alerted.get(m.sid)?.key === key) continue;
          if (antiStall() && typeof wakeSession === 'function') {
            // 先由投递循环自动拉起；拉起失败够次数才提醒负责人，同一次巡检合并成一条；提醒标记落盘，重启后不重复提醒。
            const rec = team.revive?.[m.memberId];
            if (!rec || rec.failures < REVIVE_ALERT_AFTER || rec.alertKey === key) continue;
            offline.push({ m, key, waiting: waiting.length, failures: rec.failures, error: rec.error });
            continue;
          }
          alerted.set(m.sid, { kind: 'missing', key });
          enqueue(team, 'hub', LEAD, `${m.memberId}（${m.title}）的会话${state === 'dormant' ? '已休眠且没能叫醒' : '已不在运行（进程退出或被关闭）'}，有 ${waiting.length} 条消息送不到，最早一条已等 ${Math.round((t - oldest) / 60000)} 分钟。用 restart --member ${m.memberId} 重启后会自动补送。`);
        } else if (alerted.has(m.sid)) alerted.delete(m.sid);
      }
      if (offline.length) {
        for (const x of offline) { team.revive[x.m.memberId].alertKey = x.key; changed = true; }
        const tries = Math.max(...offline.map(x => x.failures));
        const reason = offline.find(x => x.error)?.error;
        enqueue(team, 'hub', LEAD, `${offline.map(x => x.m.memberId).join('、')} 未能启动，Hub 已尝试自动拉起 ${tries} 次失败${reason ? '（' + reason.slice(0, 60) + '）' : ''}，${offline.reduce((n, x) => n + x.waiting, 0)} 条消息待送；之后每 10 分钟再试一次。可看侧栏或 restart --member <编号> 重试。`);
      }
      if (antiStall() && releaseDelivered(team, t)) changed = true;
      if (antiStall() && watchPendingAccept(team, t)) changed = true;
      if (antiStall() && watchIdle(team, t)) changed = true;
      if (changed) save(team);
    }
  }
  // 交付即收工：成员 --deliver 的交付消息已送进负责人会话、负责人这一轮处理完（不在运行）且过了
  // RELEASE_AFTER_ACK_MS，又没再给它派活、它自己也停下了 → 离队并休眠。负责人之后再 send 给它，Hub 叫回原会话。
  function releaseDelivered(team, t) {
    const released = [];
    for (const m of team.members || []) {
      if (m.status !== 'active' || !m.deliveredAt || !m.deliverSentAt || t - m.deliverSentAt < RELEASE_AFTER_ACK_MS) continue;
      if (sessionState(team.leadSid) === 'running') continue;
      // 只看正式消息：旁听留言（负责人 --note、开放/收回通知）不挡离队。
      if ((team.messages || []).some(x => x.to === m.memberId && !x.passive && ['queued', 'sending', 'waiting-model'].includes(x.state))) continue;
      if (sessionState(m.sid) === 'running') continue;
      // 中层交付后还带着在队下级：不离队休眠（下级还要找它），交付标记留着。
      if (hasLiveChildren(m.sid)) continue;
      m.status = 'dismissed'; m.dismissedAt = t; m.dismissReason = 'delivered'; m.suspendPending = true;
      for (const key of ['deliveredAt', 'deliverMsgId', 'deliverSentAt']) delete m[key];
      team.grants = (team.grants || []).filter(g => !g.split(':').includes(m.memberId));
      suspendDismissed(team, m);
      released.push(m.memberId);
    }
    if (!released.length) return false;
    enqueue(team, 'hub', LEAD, `${released.join('、')} 已交付、你已收到，Hub 已让它离队休眠（会话保留在侧栏）。要它返工直接 send --to <编号>，Hub 会叫醒原会话接着干。`, { wake: false, passive: true });
    return true;
  }
  // 离队休眠：进程退出、内存释放，会话保留在侧栏，点开即恢复。还在忙、刚有活动或正被看着的，由心跳每分钟再试。
  function suspendDismissed(team, m) {
    const live = m.sid && sessionManager.getSession(m.sid);
    if (!live || live.status === 'dormant' || typeof sessionManager.suspendSession !== 'function') { delete m.suspendPending; return false; }
    // 自己还带着在队下级的中层不休眠：下级的交付、请示都要送进它的会话；心跳每分钟再看一次。
    if (hasLiveChildren(m.sid)) { if (m.suspendError !== 'has-live-children') { m.suspendError = 'has-live-children'; save(team); } return false; }
    let result;
    try {
      result = sessionManager.suspendSession(m.sid, { reason: m.dismissReason === 'delivered' ? 'team-delivered' : 'team-dismissed',
        excludeFocused: true, excludePinned: true, requireSettledCodeAgent: true, minIdleMs: RELEASE_AFTER_ACK_MS });
    } catch (error) { logger.warn?.('[team] 离队休眠失败', m.sid, error.message); return false; }
    if (result?.ok) { delete m.suspendPending; delete m.suspendError; delete m.suspendDetail; m.suspendedAt = now(); save(team); return true; }
    const error = result?.error || 'unknown';
    m.suspendError = error;
    m.suspendDetail = String(result?.message || '').slice(0, 160);
    if (!SUSPEND_RETRY_ERRORS.includes(error)) delete m.suspendPending;
    save(team);
    return false;
  }
  // 【待验收】（2026-12-06 从上游版本移植）：成员已有效回报、负责人没再派活也没让它离队，成员停着、负责人空闲，
  // 球停在负责人手里超过 20 分钟 → 叫醒负责人验收或返工。前提：负责人醒着空闲、24 小时内有过回合（负责人休眠、已关、
  // 旧队一律不催，免得重启后叫醒一片）。按（派活编号|回报编号）落盘去重：同一份回报只提醒一次、Hub 重启不重报；
  // 一个队第一次跑（升级后的首轮）只把已有证据登记进去重表、不发提醒（否则首轮会把历史欠账全催一遍）。
  // 已 --deliver 的成员不在这里：负责人处理完 Hub 会让它离队休眠。提醒发出后同一段不再报「全队空转」。
  const NUDGE_KEEP = 300;
  const STALE_LEAD_MS = 24 * 60 * 60 * 1000;
  function watchPendingAccept(team, t) {
    // hub session new 建出的会话（via:'hub'）不参加：它的回复由 hub --watch 送回负责人，不走交卷验收。
    const active = (team.members || []).filter(m => m.status === 'active' && m.sid && m.kind !== 'powershell' && m.via !== 'hub' && !m.deliveredAt);
    const msgs = team.messages || [];
    const nudged = new Set(team.acceptNudged || []);
    const init = !team.acceptNudgeInit;
    if (init) {
      for (const m of active) { const c = convo(team, m); if (c.ask && c.reply) nudged.add(`${c.ask.id}|${c.reply.id}`); }
      team.acceptNudgeInit = t; team.acceptNudged = [...nudged].slice(-NUDGE_KEEP);
      return true;
    }
    if (!active.length || (team.plans || []).some(p => p.status === 'pending')) return false;
    if (sessionState(team.leadSid) !== 'idle') return false;
    const leadTurnAt = Math.max(lastOutputAt(team.leadSid), Number(team.createdAt) || 0, ...msgs.filter(x => x.from === LEAD).map(x => Number(x.at) || 0));
    if (!leadTurnAt || t - leadTurnAt > STALE_LEAD_MS) return false;
    const inFlight = x => !x.copy && !x.passive && ['queued', 'sending', 'waiting-model'].includes(x.state);
    if (msgs.some(x => x.to === LEAD && inFlight(x) && x.wake !== false)) return false;
    const rows = [];
    for (const m of active) {
      if (!['idle', 'dormant'].includes(sessionState(m.sid))) continue;
      if (msgs.some(x => (x.to === m.memberId || (x.from === m.memberId && x.to === LEAD)) && inFlight(x))) continue;
      const c = convo(team, m);
      if (!askDelivered(c.ask) || !c.reply || c.replyAt < c.askAt) continue;
      const since = Math.max(c.replyAt, lastOutputAt(team.leadSid));
      const key = `${c.ask.id}|${c.reply.id}`;
      if (t - since < IDLE_TEAM_MS || nudged.has(key)) continue;
      rows.push({ m, c, key, minutes: Math.round((t - since) / 60000) });
    }
    if (!rows.length) return false;
    for (const x of rows) nudged.add(x.key);
    team.acceptNudged = [...nudged].slice(-NUDGE_KEEP);
    team.idleAlertAt = t; // 同一段不再报「全队空转」
    const text = rows.map(({ m, c, minutes }) => `${m.memberId}（${m.title || m.role}）的回报${c.reply.seq ? ' #' + c.reply.seq : ''} 已等你 ${minutes} 分钟`).join('；');
    enqueue(team, 'hub', LEAD, `【待验收】${text}，成员都停着。验收通过就 dismiss --member <编号>；要返工就 send 具体要求；只知会不返工用 send --note。`, { wake: true, nudgeKey: rows.map(x => x.key).join(',') });
    return true;
  }
  // 全队空转：负责人与所有在队成员都空闲（含已休眠）超过 20 分钟、没有排队消息、没有待批计划，提醒负责人一次。
  // 「同一段」以成员活动和非 Hub 消息为界：提醒后负责人自己的输出不算新的一段，避免每 20 分钟催一次。
  function watchIdle(team, t) {
    const active = (team.members || []).filter(m => m.status === 'active' && m.sid && m.kind !== 'powershell');
    if (!active.length || (team.plans || []).some(p => p.status === 'pending')) return false;
    if ((team.members || []).some(m => m.status === 'creating')) return false;
    if ((team.messages || []).some(m => !m.copy && !m.passive && ['queued', 'sending', 'waiting-model'].includes(m.state))) return false;
    const idle = sid => ['idle', 'dormant'].includes(sessionState(sid));
    if (!idle(team.leadSid) || !active.every(m => idle(m.sid))) return false;
    const real = (team.messages || []).filter(m => m.from !== 'hub');
    const memberMark = Math.max(0, ...active.map(m => Math.max(lastOutputAt(m.sid), Number(m.joinedAt) || 0, Number(m.recalledAt) || 0)),
      ...real.map(m => Math.max(Number(m.at) || 0, Number(m.sentAt) || 0)));
    const lastActive = Math.max(memberMark, lastOutputAt(team.leadSid));
    if (!lastActive || t - lastActive < IDLE_TEAM_MS || (team.idleAlertAt || 0) >= memberMark) return false;
    team.idleAlertAt = t;
    enqueue(team, 'hub', LEAD, `全队已空闲 ${Math.round((t - lastActive) / 60000)} 分钟，没有排队消息。请决定：继续派活（send），还是收尾（dismiss 成员）。`);
    return true;
  }
  function markUnconfirmed(team, items, to, error) {
    const warning = '可能已送达，请先核对对方会话再决定是否重发';
    for (const item of items) { item.state = 'unconfirmed'; item.notSent = false; item.error = error ? `${String(error).slice(0, 200)}；${warning}` : warning; }
    if (to !== LEAD) enqueue(team, 'hub', LEAD, `发给 ${to} 的消息${warning}。用 status 查看保留的正文。`);
  }
  const leadQuietRule = () => `对${approver}：成员消息不逐条转述，只在里程碑、坏消息或要拍板时汇报，先答最近的问题或离总目标还差多少。其余处理完只回一行 ${NO_UPDATE_MARK}（界面不显示）。`;
  function leadFooter(team, full) {
    return team.leadFooterAt == null || now() - team.leadFooterAt >= FOOTER_FULL_EVERY_MS
      ? full : `（规则同前；无里程碑、坏消息或待拍板只回 ${NO_UPDATE_MARK}）`;
  }
  function leadBatchText(team, batch) {
    const full = formatBatch(team, batch, LEAD);
    const total = batch.reduce((n, m) => n + String(m.text || '').length, 0);
    const configured = Number(getConfig()?.team?.leadInboxChars);
    if (total <= (configured > 0 ? configured : LEAD_INBOX_CHARS)) return full;
    const folder = path.join(dir(), 'inbox', team.leadSid), file = path.join(folder, newId('batch') + '.md');
    try { fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(file, full, { encoding: 'utf8', flag: 'wx' }); }
    catch (error) { logger.warn?.('[team] 长批次落盘失败，改为整批直送', error.message); return full; }
    for (const m of batch) m.inboxFile = file;
    const bySender = new Map();
    for (const m of batch) { if (!bySender.has(m.from)) bySender.set(m.from, []); bySender.get(m.from).push(m); }
    const lines = [...bySender].map(([from, ms]) => {
      const who = from === 'hub' ? 'Hub' : from === LEAD ? '负责人' : `${from} ${team.members.find(m => m.memberId === from)?.title || ''}`.trim();
      return `- [${who}] ${ms.length} 条 · ${ms.reduce((n, m) => n + String(m.text || '').length, 0)} 字 · ${ms.map(ref).join('、')}`;
    });
    return [`【团队消息 · ${batch.length} 条 · 原文已存文件】`, ...lines, `原文：${file}`,
      `共 ${total} 字，按成员分段读完，只关注结论和要你处理的事。`,
      leadFooter(team, cmdLine(commandPath(), ['原文 hub-team read --id <短号数字>', '回复 hub-team send --to <成员编号> --message "…"']) + leadQuietRule())].join('\n');
  }
  function formatBatch(team, batch, to) {
    const name = id => (id === 'hub' ? 'Hub' : id === LEAD ? '负责人' : `${id} ${memberById(team, id)?.title || ''}`.trim());
    // 抄送按交流双方合并，原消息编号全部保留；旧版抄送不猜关联，原样展示。
    const groups = new Map(), notices = [];
    for (const m of batch) {
      if (to === LEAD && m.copy && m.sourceId && m.copyTo) {
        const key = `${m.from}:${m.copyTo}`;
        if (!groups.has(key)) { const group = { items: [] }; groups.set(key, group); notices.push(group); }
        groups.get(key).items.push(m);
      } else notices.push({ items: [m] });
    }
    const named = new Set();
    const tag = id => { if (id === 'hub' || id === LEAD || named.has(id)) return id === 'hub' || id === LEAD ? name(id) : id; named.add(id); return name(id); };
    // 收件人是中层（自己也带队）：上级队的编号写成「上#12」，免得和它本队的 #12 混淆（read --id 上12）。
    const upTag = to !== LEAD && !!teamOfLead(memberById(team, to)?.sid) ? '上' : '';
    const lines = notices.map(({ items }) => {
      const m = items[items.length - 1];
      const stamp = `${upTag}${ref(m)} ${formatAbsoluteTime(m.at, now())}`;
      const text = items.length > 1
        ? `（抄送汇总）${m.from}→${m.copyTo} ${items.length} 条，最新：${m.text.replace(/^（抄送）[^：]*：/, '')}\n（只是最新一条的摘要，判断前读原文 ${items.map(srcRef).join('、')}）`
        : `${m.text}${m.sourceId ? '（原文 ' + srcRef(m) + '）' : ''}`;
      return `- [${tag(m.from)}${m.wake === false ? ' · 留言' : ''}] ${stamp}\n${text}`;
    });
    const cmd = commandPath();
    if (to === LEAD) return [`【团队消息 · ${notices.length} 条】`, ...lines, '',
      leadFooter(team, '普通告知无需回执。' + cmdLine(cmd, ['原文 hub-team read --id <短号数字>', '回复 hub-team send --to <成员编号> --message "…"', '全队 hub-team status']) + leadQuietRule())].join('\n');
    return [`【团队消息 · ${notices.length} 条】`, ...lines, '',
      `普通告知无需回执；处理旧消息先核对编号和当前任务。读完整原文：\`"${cmd}" read --id ${upTag ? '上<短号数字>' : '<短号数字>'}\`。`,
      to === LEAD ? `回复成员：\`"${cmd}" send --to <成员编号> --message "…"\`；看全队：\`"${cmd}" status\`。`
        : `回复：\`"${cmd}" send --to ${batch[0].from === 'hub' ? LEAD : batch[0].from} --message "…"\`。`].join('\n');
  }
  async function interruptNow(team, item, target) {
    const lock = lockOf(team, item.to);
    sending.add(lock); item.state = 'sending'; item.sendingAt = now(); item.submissionId = item.id; save(team);
    try {
      const targetSid = target.sid;
      const shouldSubmit = () => !frozen && memberById(team, item.to)?.sid === targetSid
        && team.messages.includes(item) && ['sending', 'waiting-model'].includes(item.state);
      const result = await injectPrompt(targetSid, `## 负责人追加指示（${item.id}）\n${item.text}\n\n按这条指示调整当前工作，不重做已完成的部分。`, { clientSubmissionId: item.id, shouldSubmit });
      if (frozen && item.notSent === true && item.modelWait) return;
      if (result?.uncertain) markUnconfirmed(team, [item], item.to);
      else if (result?.accepted) { item.state = 'sent'; item.sentAt = now(); item.via = 'interrupt'; }
      else {
        item.state = 'failed'; item.error = result?.message || result?.error || '插话未发送';
        enqueue(team, 'hub', LEAD, `发给 ${item.to} 的消息没送达：${item.error}。用 status 查看保留的正文。`);
      }
    } catch (error) { if (!(frozen && item.notSent === true && item.modelWait)) markUnconfirmed(team, [item], item.to, error.message); }
    finally { sending.delete(lock); save(team); }
  }

  // ---- 其他动作 ----
  // 这条前面有没有同一收件人、还在等重发的消息（新消息不越过它）。
  const blockedBy = (team, to, m = null) => {
    const all = team.messages || [], end = m ? all.indexOf(m) : all.length;
    return all.slice(0, end < 0 ? all.length : end).find(x => x.to === to && x.state === 'queued' && x.retryAt > now()) || null;
  };
  const waitText = front => { const d = new Date(front.retryAt); const at = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    return `前一条${front.seq ? ` #${front.seq}` : ''} 还没送进去，这条排在它后面，约 ${at} 一起重试`; };
  function deliveryView(team, m) {
    const target = memberById(team, m.to);
    const waitedMs = Math.max(0, (m.sentAt || now()) - m.at);
    const receiptOverdue = m.state === 'sending' && m.notSent !== true && now() - (m.sendingAt ?? m.at) >= RECEIPT_WAIT_MS;
    const sessionWait = modelWaits.get(target?.sid);
    const wait = ['queued', 'sending', 'waiting-model'].includes(m.state) && (m.modelWait
      || (sessionWait && ((m.state === 'queued' && sessionWait.operation === 'resume')
        || sessionWait.clientSubmissionIds?.includes(m.submissionId)) && sessionWait));
    const stage = wait ? 'waiting-model' : receiptOverdue ? 'unconfirmed' : m.state;
    let reason = m.error || '';
    if (m.state === 'sending') reason = receiptOverdue ? '暂未收到确认，送达结果待核对；不会自动重发' : '正在提交，等待送达回执';
    else if (m.state === 'sent') reason = '提交已确认；不代表对方已阅读或完成任务';
    else if (m.state === 'queued' && !(m.retryAt > now())) {
      const state = target ? sessionState(target.sid) : 'missing';
      reason = ['idle', 'dormant'].includes(state) && personalSlotsFull(target) ? `个人账号上已有 ${PERSONAL_MEMBER_LIMIT} 位成员在干活，排队等空位`
        : state === 'running' ? (m.waitReason || '等待对方回合结束') : state === 'dormant' ? '等待唤醒会话' : state === 'missing' ? '目标会话不可用' :
        m.to === LEAD && m.wake === false ? '留言等待负责人唤醒或批量送达' : m.passive && m.to !== LEAD ? '留言，随下一条正式消息一起送达' : '等待投递';
    }
    const front = m.state === 'queued' ? blockedBy(team, m.to, m) : null;
    if (front) reason = waitText(front);
    if (wait) reason = wait.reason;
    return { id: m.id, ...(m.seq ? { seq: m.seq } : {}), from: m.from, to: m.to, targetSessionId: target?.sid || null, state: m.state, stage,
      label: ({ 'waiting-model': '等待模型确认', queued: '排队', sending: '发送中', sent: '已送', failed: '提交失败', unconfirmed: '送达结果待核对', cancelled: '已撤回', returned: '已退回' })[stage] || stage,
      reason, ...(wait || m.notSent === true ? { notSent: true } : {}), at: m.at, sendingAt: m.sendingAt || null, sentAt: m.sentAt || null, waitedMs,
      retryAt: m.state === 'queued' && m.retryAt > now() ? m.retryAt : null };
  }
  // 事项黑板（core/team-board.js）要的结构化字段：交卷、请示标记，成员发给负责人的消息附一句摘要和正文路径。
  function boardFields(m, sanitizeBrief = null) {
    const out = {};
    if (m.deliver) out.deliver = true;
    if (m.wake) out.wake = true;
    if (m.ask) out.ask = true; // 成员显式 --wake 的请示（区别于按关键词自动判紧急）
    if (m.passive) out.passive = true;
    if (m.copy) out.copy = true;
    if (m.to === LEAD && m.from !== LEAD && m.from !== 'hub') {
      // 长消息的通知是「正文已完整保存…以下仅为预览：<原文开头>」；离队来信多一行「（已离队的 mN 来信…）」。摘要取原文第一行。
      const body = String(m.text || '').replace(/^（已离队的[^\n]*\n/, '').replace(/^正文已完整保存[^\n]*\n以下仅为预览：/, '');
      const first = body.split(/\r?\n/).map(x => x.trim()).find(Boolean) || '';
      const brief = first.replace(/^【[^】]{0,40}】\s*/, '');
      out.brief = clip(sanitizeBrief ? sanitizeBrief(brief) : brief, 80);
      if (sanitizeBrief) return out; // 命令行不需要附件地址。
      const found = String(m.text || '').match(/[A-Za-z]:[\\/][^\s"'`<>|*?，。；、,;）)\]}]+/);
      const cleanPath = p => String(p).replace(/[.:：]+$/, '');
      if (m.bodyPath || found) out.path = cleanPath(m.bodyPath || found[0]);
    }
    return out;
  }
  // 中层看 status：本队照常，另附它在上级队里的位置（--to lead 发给谁、编号写「上#N」）。
  function status(callerSid) {
    const r = statusCore(callerSid);
    const up = teamOfLead(callerSid) ? teamOfMember(callerSid) : null;
    if (up && r && typeof r === 'object') r.upstream = { leadSid: up.team.leadSid, leadTitle: titleOf(up.team.leadSid), you: up.member.memberId, depth: tree.depthOf(callerSid),
      note: `你是中层：send --to lead 发给上级「${titleOf(up.team.leadSid)}」，send --to m编号 发给你自己的成员；上级队的消息编号写成「上#N」。` };
    return r;
  }
  function statusCore(callerSid) {
    const found = teamOfLead(callerSid) ? { team: teamOfLead(callerSid), member: { memberId: LEAD } } : teamOfMember(callerSid);
    if (!found) {
      const former = teamOfFormerMember(callerSid);
      if (former && sessionState(former.team.leadSid) === 'missing') {
        const orphans = orphanLetters(callerSid);
        return { team: null, left: true, you: former.member.memberId, leadSid: former.team.leadSid, leadGone: true, ...(orphans.length ? { orphanLetters: orphans } : {}),
          note: `原负责人会话已关闭。还有结果要交，照常 send --to lead：内容会完整保存到磁盘并告诉你路径，请把路径转告${approver}。${orphans.length ? `你已有 ${orphans.length} 封这样保存的来信，见 orphanLetters。` : ''}` };
      }
      if (former) {
        const { team: fTeam, member: fm } = former;
        const why = fm.dismissReason === 'delivered' ? '你交付后负责人已收到，Hub 让你离队休眠' : '负责人让你离队了';
        return { team: null, left: true, you: fm.memberId, leadSid: fTeam.leadSid, dismissReason: fm.dismissReason || 'lead', dismissedAt: fm.dismissedAt || null,
          note: `${why}。还有结果要交，照常 send --to lead：${fm.dismissReason === 'delivered' ? '加 --deliver 会自动重新归队并送达负责人；不加则作为来信转给负责人' : '原文落盘后作为来信转给负责人'}。` };
      }
      if (TeamTree.TOP_REASONS.includes(latestDismissed(callerSid)?.member.dismissReason)) return { team: null, detached: true, note: `${topNote(latestDismissed(callerSid).member.dismissReason)}；结果直接向${approver}汇报。` };
      // 不在队里的会话只看得到自己落盘的来信，不把别人的来信路径广播出去。
      const orphans = orphanLetters(callerSid);
      return { team: null, ...(orphans.length ? { orphanLetters: orphans } : {}), note: `你还不在任何团队里。当负责人：先用 accounts 看可用账号，再用 propose 提交招人计划，等${approver}批准。${orphans.length ? `你有 ${orphans.length} 封找不到团队的来信已落盘，见 orphanLetters 里的路径。` : ''}` };
    }
    const { team, member } = found;
    const mine = (team.messages || []).filter(m => m.to === member.memberId || m.from === member.memberId);
    return {
      you: member.memberId, leadSid: team.leadSid,
      members: [{ memberId: LEAD, title: sessionManager.getSession(team.leadSid)?.title || '负责人', state: sessionState(team.leadSid), reason: modelWaitFor(team.leadSid)?.reason || '', runtime: runtimeOf(team.leadSid) }]
        .concat((team.members || []).map(m => ({ memberId: m.memberId, title: m.title, role: m.role, kind: m.kind, account: m.account, ...(m.model ? { model: m.model } : {}), runtime: runtimeOf(m.sid), status: m.status, state: m.status === 'dismissed' ? 'dismissed' : sessionState(m.sid), reason: modelWaitFor(m.sid)?.reason || '',
          ...(m.replyModel ? { replyModel: m.replyModel } : {}), ...(m.modelMismatch ? { modelMismatch: true } : {}),
          ...(m.replyModelUnverified ? { replyModelUnverified: true } : {}),
          ...(m.deliveredAt ? { delivered: true } : {}), ...(m.dismissReason ? { dismissReason: m.dismissReason } : {}),
          ...memberExtras(m) }))),
      plans: member.memberId === LEAD ? (team.plans || []).map(p => ({ id: p.id, status: p.status, size: p.members.length, note: p.note || '' })) : undefined,
      grants: team.grants,
      ...(member.memberId === LEAD ? { orphanLetters: orphanLetters(null, team) } : {}),
      messages: mine.map(m => deliveryView(team, m)),
      pendingForYou: mine.filter(m => m.to === member.memberId && ['queued', 'sending', 'waiting-model', 'unconfirmed'].includes(m.state)).map(m => ({ ...deliveryView(team, m), text: m.text, sourceId: m.sourceId, bodyPath: m.bodyPath, wake: m.wake !== false })),
      undelivered: mine.filter(m => m.from === member.memberId && ['queued', 'sending', 'waiting-model', 'failed', 'unconfirmed'].includes(m.state)).map(m => ({ ...deliveryView(team, m), text: m.text.slice(0, 200), error: m.error || '' })),
    };
  }
  function memberExtras(m) {
    const out = {};
    const issue = m.status !== 'dismissed' && runtimeIssue(m.sid);
    if (issue) out.error = `${issue.label}：${issue.message}`;
    if (m.worktree?.path) out.worktree = { path: m.worktree.path, branch: m.worktree.branch, base: m.worktree.base };
    else if (m.worktree?.error) out.worktreeError = m.worktree.error;
    return out;
  }
  function runtimeOf(sid) {
    const s = sessionManager.getSession(sid);
    if (!s) return null;
    const last = lastOutputAt(sid);
    return { source: 'Hub 会话登记值，未独立核验 CLI 实际生效配置',
      account: s.codeagentPoolAccount || null, model: s.currentModel?.id || s.model || null,
      // 运行方式：card = 卡片（每成员一个 serve），pty = 终端。负责人据此判断能不能叫它去终端里看。
      mode: s.codeagentRunMode === 'serve' ? 'card' : 'pty',
      cwd: s.cwd || null, lastOutputMinAgo: last ? Math.max(0, Math.floor((now() - last) / 60000)) : null };
  }
  async function restart(callerSid, args) {
    if (frozen) throw Error('Hub 正在关闭');
    const team = teamOfLead(callerSid);
    if (!team) throw Error('只有负责人能重启成员');
    const m = memberById(team, String(args.memberId || ''));
    if (!m || m.memberId === LEAD) throw Error('memberId 写成员编号');
    if (typeof restartSession !== 'function') throw Error('当前 Hub 不支持重启成员');
    const result = await restartSession(m.sid);
    if (result?.ok === false || result?.error) throw Object.assign(Error(result.message || result.error || '重启失败'), { code: result.error });
    if (result?.ok !== true && !(result?.id === m.sid && sessionManager.getSession(m.sid))) throw Error('Hub 未确认会话已重启');
    return { ok: true, note: '已重启（接着原会话历史）；需要的话再 send 一条让它继续。' };
  }
  function dismiss(callerSid, args) {
    const team = teamOfLead(callerSid);
    if (!team) throw Error('只有负责人能让成员离队');
    const id = String(args.memberId || '');
    // 交付后已被 Hub 收工的成员也能再「让它离队」：升级成负责人移出，之后它不能再凭 --deliver 自己归队、也不会被叫回。
    const m = memberById(team, id) || (team.members || []).find(x => x.memberId === id && x.status === 'dismissed' && x.dismissReason === 'delivered');
    if (!m || m.memberId === LEAD) throw Error('memberId 写成员编号');
    // 负责人显式移出一律记 'lead'（不管是否已交付、是否在线）：之后不能凭 --deliver 自己归队、不能被叫回。
    // 只有 Hub 在交付后自动收工才记 'delivered'——按调用来源区分，不按成员当前状态区分。
    // 已交付且仍在线的成员顺带休眠（还在忙的由心跳重试），免得一直开着占内存（真机 12-05 一句话组队 5 次里 2 次）。
    const sleepAfter = antiStall() && m.status === 'active' && !!m.deliveredAt;
    m.status = 'dismissed'; m.dismissedAt = now(); m.dismissReason = 'lead';
    if (sleepAfter) m.suspendPending = true;
    team.grants = team.grants.filter(g => !g.split(':').includes(m.memberId));
    save(team);
    if (sleepAfter) {
      suspendDismissed(team, m);
      return { ok: true, note: `已离队：它已交付，Hub 让它休眠（会话保留在侧栏）；不再收发团队消息，需要返工请重新提交计划，${approver}也可以自己关闭会话。` };
    }
    return { ok: true, note: `已离队：不再收发团队消息，会话本身保留在侧栏，${approver}可以自己关闭。` };
  }

  // 交付自检在发送事务之前异步做完：git 慢也只是这次交卷晚一点回，不卡主进程、不占着团队存档。
  async function deliveryPrecheck(callerSid) {
    if (!antiStall()) return null;
    const current = teamOfMember(callerSid)?.member;
    const caller = current || teamOfFormerMember(callerSid)?.member;
    let check = null;
    if (current?.worktree?.path && current.access !== 'read') {
      try { check = deliveryCheck(await inspectWorktree(current.worktree)); } catch { /* 原自检不阻断交卷 */ }
    }
    if (driver.enabled() && caller?.requestedModel && caller.kind === 'codeagent') {
      const evidence = await require('./reply-identity').evidence(sessionManager.getSession(callerSid), caller,
        id => sessionManager.sessions?.get(id));
      return { ...check, evidence };
    }
    return check;
  }
  async function invoke(callerSid, action, args = {}) {
    if (!safeSid(callerSid) || !sessionManager.getSession(callerSid)) throw Error('调用者不是本 Hub 的会话（缺 CLAUDE_HUB_SESSION_ID）');
    // 队友来访会话（团队 tab v2）：来信是队友的资料，不能借它组队、发话或建会话（与 hub 命令同一条规则）。
    if (sessionManager.getSession(callerSid)?.purpose === 'teammate-visitor') throw Error('队友来访会话不能使用组队命令');
    // 防成环（审核第三轮②）：由队友回复触发、还没结束的那一回合，组队入口与 hub 命令共用同一限制——不能建会话、派任务、发话。
    // 审查 AG P1-2：会传话、改成员权限或驱逐成员的动作都锁上（allow --wake 会叫醒两人、pass 放行守卫、dismiss 请离成员）。
    if (['propose', 'send', 'restart', 'allow', 'pass', 'dismiss'].includes(action)) {
      let locked = false;
      try { locked = !!(deps.teammates ? deps.teammates() : global.__teammates)?.isLocked?.(callerSid); } catch { locked = false; }
      if (locked) throw Error('这一回合是由队友的回复或状态通知触发的，不能组队、派任务或给别的会话发话；需要用户本人发话后再操作');
    }
    switch (action) {
      case 'status': return status(callerSid);
      case 'accounts': return accounts(callerSid);
      case 'propose': return propose(callerSid, args);
      case 'send': {
        // 回执带 Hub 实际收到的字数，发送端（scripts/hub-team.js）拿它和原文核对有没有被截断。
        const r = await send(callerSid, args, args.deliver === true ? await deliveryPrecheck(callerSid) : null);
        return r && typeof r === 'object' ? { ...r, receivedChars: String(args.message || '').length } : r;
      }
      case 'read': return read(callerSid, args);
      case 'cancel': return cancel(callerSid, args);
      case 'allow': return allow(callerSid, args);
      case 'restart': return restart(callerSid, args);
      case 'dismiss': return dismiss(callerSid, args);
      case 'pass': if (!memberGuard) throw Error('成员权限守卫没有启动'); return memberGuard.pass(callerSid, args);
      default: throw Error('未知动作；可用：status / accounts / propose / send / cancel / read / allow / pass / restart / dismiss');
    }
  }

  // ---- 赛马 ----
  const scoring = new Set();
  // Hub 关闭（stop）时中止还在跑的成绩单测试，子进程树随之结束；重启后 checkRaces 重做（审查建议 2）。
  let raceAbort = new AbortController();
  function raceDir(team, plan) { return path.join(dir(), 'race', team.leadSid, plan.id); }
  // 只有仍要判断的赛马才读一次掉队时限（config team.raceStragglerMinutes）；一轮心跳所有团队共用。
  function raceStragglerCtx() {
    let ms = null;
    return () => ms ?? (ms = Math.max(1, Number(getConfig()?.team?.raceStragglerMinutes) || TeamRace.STRAGGLER_MS / 60000) * 60000);
  }
  // 赛马交齐了（或掉队超时）就出成绩单；重启后 scoring 状态会重做一次。
  function checkRaces(team, stragglerOf = raceStragglerCtx()) {
    if (frozen || team?.leadDeletedAt) return;
    for (const plan of team.plans || []) {
      if (!plan.race || plan.status !== 'approved' || plan.raceState === 'done' || scoring.has(plan.id)) continue;
      const stragglerMs = stragglerOf();
      if (!TeamRace.ready(team, plan, { now: now(), stragglerMs })) continue;
      const late = TeamRace.stragglers(team, plan).map(m => m.memberId);
      scoring.add(plan.id); plan.raceState = 'scoring'; save(team);
      TeamRace.score({ team, plan, dir: raceDir(team, plan), signal: raceAbort.signal }).then(({ file, rows }) => {
        plan.raceState = 'done'; plan.raceCard = file;
        const racers = TeamRace.planMembers(team, plan).filter(m => m.raceDeliveryPath).map(m => m.memberId);
        enqueue(team, 'hub', LEAD, TeamRace.leadMessage({ plan, file, rows, cmd: commandPath(), late, stragglerMin: stragglerMs / 60000 }), { wake: true, raceMembers: racers });
      }).catch(error => logger.warn?.('[team] 赛马成绩单失败', error.message)).finally(() => scoring.delete(plan.id));
    }
  }

  function teamNeedsTick(team) {
    if (!team || team.leadDeletedAt) return false;
    if ((team.members || []).some(m => m.status !== 'dismissed' || m.suspendPending)) return true;
    if ((team.plans || []).some(p => p.status === 'pending' || (p.race && p.status === 'approved' && p.raceState !== 'done'))) return true;
    if ((team.pendingBriefings || []).length > 0) return true;
    const keptNoteToDelivered = m => {
      if (!m.leadNote || m.to === LEAD) return false;
      const rec = (team.members || []).find(x => x.memberId === m.to);
      return rec?.status === 'dismissed' && rec.dismissReason === 'delivered';
    };
    if ((team.messages || []).some(m => (m.state === 'queued' || m.state === 'sending' || m.state === 'waiting-model') && !keptNoteToDelivered(m))) return true;
    return false;
  }
  function needsTimer() {
    if (unsaved.size > 0 || sending.size > 0 || scoring.size > 0) return true;
    for (const team of teams.values()) if (teamNeedsTick(team)) return true;
    return false;
  }
  function syncTimer() {
    if (!started || stopped) {
      if (timer) { clearInterval(timer); timer = null; }
      return;
    }
    if (needsTimer()) {
      if (!timer) { timer = setInterval(tick, TICK_MS); timer.unref?.(); }
    } else if (timer) {
      stuck.prune(true);
      clearInterval(timer); timer = null;
    }
  }
  function tick() {
    retryUnsaved().catch(() => {});
    if (frozen) { syncTimer(); return; }
    try { watch(); } catch (error) { logger.warn?.('[team] 心跳巡检失败', error.message); }
    { const stragglerOf = raceStragglerCtx();
      for (const team of teams.values()) { try { checkRaces(team, stragglerOf); } catch (error) { logger.warn?.('[team] 赛马巡检失败', error.message); } } }
    for (const team of teams.values()) flush(team).catch(error => logger.warn?.('[team] 投递失败', error.message));
    syncTimer();
  }
  function start() {
    stopped = false; started = true;
    sessionManager.off?.('session-model-wait', onModelWait); sessionManager.on?.('session-model-wait', onModelWait);
    sessionManager.off?.('session-submission-handoff', onSubmissionHandoff); sessionManager.on?.('session-submission-handoff', onSubmissionHandoff);
    load();
    syncTimer();
  }
  function stop() {
    started = false;
    stuck.prune(true);
    raceAbort.abort(); raceAbort = new AbortController();
    clearInterval(timer); timer = null;
    sessionManager.off?.('session-model-wait', onModelWait); sessionManager.off?.('session-submission-handoff', onSubmissionHandoff);
    finalSave();
  }

  function accounts(callerSid) {
    const list = listAccounts();
    let backends = [];
    try { backends = listBackends() || []; } catch (error) { logger.warn?.('[team] 读取其他后端失败', error.message); }
    const coding = driver.enabled();
    const sources = coding ? codingSources.list(getHubDataDir()) : [];
    const inherited = coding && callerSid ? codingSources.inherited(sessionManager.getSession(callerSid)) : '';
    if (inherited) backends = backends.map(b => codingSources.forBackend(b, sources, inherited));
    return { ...list, backends, ...(coding ? { sources, memberSource: inherited || null } : {}), recommendedMix: TeamBackends.recommendedMix(backends),
      note: 'rows 是 CodeAgent 号池：id 填进计划 account，model 从该账号 models 清单选择；省略 model 沿用账号设置。'
      + 'backends 是其他后端：计划里写 kind（如 claude），不写 account，model 从该后端 models 选或省略；只招 ready=true 的。'
      + '按 recommendedMix 配队（建议，不强制）。用户在批准时可改账号和模型。'
      + (coding ? 'DSH、Claude Code、Codex 可按 sources 的 id 填 source，model 从该来源选。省略 source 时优先沿用 memberSource，否则按启动中心配置。点名不符不换型号。' : '')
      + (list.recommendedId === PERSONAL_ACCOUNT_ID ? `号池没有可用号，成员会用个人账号：${PERSONAL_SHARED_NOTE}。` : '') };
  }
  let memberGuard = null;
  function setMemberGuard(guard) { memberGuard = guard || null; }
  function notifyLead(leadSid, text, { wake = true } = {}) {
    const team = teamOfLead(leadSid);
    return team ? enqueue(team, 'hub', LEAD, String(text || ''), { wake }) : null;
  }
  function notifyMember(leadSid, memberId, text) {
    const team = teamOfLead(leadSid);
    const target = team && memberById(team, String(memberId || ''));
    return target && target.memberId !== LEAD ? enqueue(team, 'hub', target.memberId, String(text || ''), { wake: true }) : null;
  }
  return { start, stop, invoke, boardRecord, boardClose, attachSessions, detachSession, onSessionDeleted, onSessionRestored, onSessionRenamed, createParent, teamTree, setBriefer, treeDepthOf: sid => tree.depthOf(sid), movedOut: sid => TeamTree.LEFT_REASONS.includes(latestDismissed(sid)?.member.dismissReason), everInTree: sid => !!(teamOfMember(sid) || latestDismissed(sid)), leftDepthOf, treeOf: () => tree, decide, accounts, listTeams, attachMember, adoptHubChild, isHubSeat, releaseHubSeat, leadOptions, leadKinds, memberKinds, teamOfLead, teamOfMember, setMemberGuard, notifyLead, notifyMember, flush: lead => { const t = teamOfLead(lead); return t ? flush(t) : null; },
    // 只给本进程已鉴权的 hub 命令。按会话归属读取一队，不开放指定团队或全量视图。
    ...(driver.enabled() ? {
      readBoard: (sid, args, getCards) => require('../../core/coding-board').read({
        sid, args, getCards, teamOfLead, teamOfMember, boardFields, sessionState, now: now(),
      }),
    } : {}),
    get memberTurnHooks() { return stuck.hooks; }, tick, freeze: () => { frozen = true; }, unfreeze: () => { frozen = false; }, watch: () => { lastWatch = 0; watch(); } };
}

module.exports = { createTeamService, MAX_MEMBERS, NOTICE_LIMIT, inspectWorktreeGit, deliveryCheck };
