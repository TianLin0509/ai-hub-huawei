// Account routing for the company-model proxy.
//
// - Each Hub session (identified by the suffix of its local key) sticks to one account.
// - An account that answers 429 cools down (Retry-After, or 60 s) and the request is
//   retried at once on another account: a 429 means the upstream did not process it.
// - An account whose cached login cannot be read (expired, unreadable, decryption timed out) is set aside
//   for 5 minutes, or until its login file changes (a fresh login clears it at once), and the request moves
//   on; when no pool account is usable the personal account is used. When only such accounts are left the
//   request fails as "login needed" (COMPANY_LOGIN_NEEDED, 401), never as a rate limit.
// - A pool account whose permission list is authoritative (account.modelsAuthoritative, as Hub's account
//   page decides it) only serves models in that list: a GLM session never goes to a DeepSeek-only account.
//   A list that is not authoritative (never probed, empty, unreadable) is unknown and refuses nothing, as in
//   Hub; accounts that list the model explicitly are preferred over unknown ones. When no pool account may
//   serve the model the personal account answers and the event says why (reason 'model').
// - A session pinned to one account (the launch center's account choice; the key tag carries it, see
//   server.mjs parseTag) only ever uses that account: no spreading, no switching, no personal fallback.
//   A 429 still cools the account down (auto sessions then avoid it) but the pinned session gets the 429
//   back (COMPANY_PINNED_RATE_LIMITED) and every request during the cooldown fails at once the same way.
//   Missing, paused, login-unreadable or model-not-allowed pinned accounts fail with their own codes.
// - Only cached CodeAgent logins are read. Nothing here logs in, refreshes a token or
//   records request content; events carry account ids, codes and times only.

const RATE_LIMIT_FALLBACK_MS = 60_000;
const CREDENTIAL_COOLDOWN_MS = 5 * 60_000;
const MAX_RETRY_AFTER_MS = 60 * 60_000;
const MAX_EVENTS = 40;
export const PERSONAL = 'personal';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function retryAfterMs(header, now = Date.now()) {
  if (typeof header === 'string' && /^\s*\d+\s*$/.test(header)) {
    const seconds = Number(header.trim());
    if (Number.isSafeInteger(seconds) && seconds > 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  } else if (typeof header === 'string' && header.trim()) {
    const at = Date.parse(header);
    if (Number.isFinite(at) && at > now) return Math.min(at - now, MAX_RETRY_AFTER_MS);
  }
  return RATE_LIMIT_FALLBACK_MS;
}

// Same model id, ignoring case and CodeAgent's "-Auto" tier suffix.
const baseModel = value => String(value || '').trim().toLowerCase().replace(/-auto$/, '');
const listsModel = (account, model) => Array.isArray(account.models) && account.models.some(m => baseModel(m) === baseModel(model));
// true when the account may serve the model; only an authoritative list refuses.
export function accountHasModel(account, model) {
  // 个人号的 CodeAgent 菜单清单不可靠，一直不按模型过滤；拉到过公司模型目录（catalogAuthoritative）就按目录：
  // 个人号没有的模型不再派给它（以前会一路发到上游才回 404「模型未注册」）。
  if (!model || (account.kind === 'personal' && account.catalogAuthoritative !== true)) return true;
  if (account.modelsAuthoritative !== true || !Array.isArray(account.models) || !account.models.length) return true;
  return listsModel(account, model);
}
// 0: listed explicitly, 1: unknown list (allowed). Used to prefer known accounts.
const modelFit = (account, model) => (!model || listsModel(account, model) ? 0 : 1);

/**
 * listAccounts(): [{ id, kind: 'pool' | 'personal', paused?: boolean, models?: string[] }] in preference order.
 * makeProvider(account, { onCredentialFailure, sessionTag, kind }) -> { complete(body, { signal }) }
 */
// Changes whenever the login file is rewritten (size + modification time); '' when unknown.
export function fileStamp(file, statSync) {
  if (typeof file !== 'string' || !file) return '';
  try { const s = statSync(file); return `${s.size}:${s.mtimeMs}`; } catch { return 'missing'; }
}

/**
 * credentialStamp(account) -> string identifying the current login file (default: stat of account.credentialFile
 * through options.statSync). A login cooldown ends as soon as it changes.
 */
export function createAccountRouter({ listAccounts, makeProvider, now = Date.now, onEvent = () => {}, statSync = null,
  credentialStamp = account => (statSync ? fileStamp(account?.credentialFile, statSync) : ''), credentialFingerprint = null }) {
  if (typeof listAccounts !== 'function' || typeof makeProvider !== 'function') throw new Error('Account router needs listAccounts and makeProvider');
  const cooldowns = new Map(); // id -> { until, reason }（整号：登录失效）
  // 公司拒绝了这个号的登录（12-17）：冷却 5 分钟就过期，但「这个号要重新登录」要一直告诉启动中心，直到换了一份登录或这个号成功一次。
  // 只记公司明确拒绝（provider 报 reason 'rejected'）；读不出、解密超时只走上面的短冷却。
  // 登录文件变了（size/mtime）不直接算重新登录：CodeAgent 会原样重存同一令牌。有 credentialFingerprint 时读出当前令牌的指纹核对，
  // 指纹变了才清；核对期间和读不出时保留记号。没给 credentialFingerprint（单测、旧调用方）时文件一变就清。
  const loginFailed = new Map(); // id -> { stamp, fingerprint, checking }
  const recheckLogin = (account, entry, stamp) => {
    if (!credentialFingerprint || !entry.fingerprint) { loginFailed.delete(account.id); return; }
    if (entry.checking) return;
    entry.checking = true;
    Promise.resolve().then(() => credentialFingerprint(account)).then(fp => {
      if (loginFailed.get(account.id) !== entry) return;
      if (fp && fp !== entry.fingerprint) loginFailed.delete(account.id);
      else entry.stamp = stamp; // 同一份登录（或读不出）：记号保留，到下次文件变化再核对
    }, () => { if (loginFailed.get(account.id) === entry) entry.stamp = stamp; })
      .finally(() => { entry.checking = false; });
  };
  // 限流按「号 + 模型」冷却（2026-11-12 用户定）：CodeAgent 每个模型各有 Day/Hour/Min 配额，
  // DeepSeek 被 429 不该连带这个号的 GLM 也停用。没有模型名的请求按空串记，只挡同样没带模型的请求。
  const modelCooldowns = new Map(); // `${id}|${model}` -> { until, reason: 'rate_limit', model }
  const modelKey = model => String(model || '').trim().toLowerCase();
  const coolKey = (id, model) => id + '|' + modelKey(model);
  const sticky = new Map(); // sessionTag -> id
  const lastUsed = new Map(); // sessionTag -> time
  const inFlight = new Map(); // id -> active in-flight stream/request count
  const counters = new Map(); // id -> { requests, ok, rateLimited, credentialFailures }
  const events = [];
  const activeOf = id => inFlight.get(id) || 0;
  const incActive = id => inFlight.set(id, activeOf(id) + 1);
  const decActive = id => { const n = activeOf(id) - 1; if (n > 0) inFlight.set(id, n); else inFlight.delete(id); };
  const wrapInFlightStream = (response, onDone) => {
    const reader = response.body.getReader();
    let ended = false;
    const finish = () => { if (!ended) { ended = true; onDone(); } };
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) { controller.close(); finish(); return; }
          controller.enqueue(value);
        } catch (err) { finish(); controller.error(err); }
      },
      cancel(reason) { finish(); return reader.cancel(reason).catch(() => {}); },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  const count = (id, key) => {
    const entry = counters.get(id) || { requests: 0, ok: 0, rateLimited: 0, credentialFailures: 0 };
    entry[key]++; counters.set(id, entry);
  };
  const emit = event => {
    const record = Object.freeze({ at: now(), ...event });
    events.push(record); if (events.length > MAX_EVENTS) events.shift();
    try { onEvent(record); } catch { /* observers never break routing */ }
  };
  const stampOf = account => { try { return String(credentialStamp(account) ?? ''); } catch { return ''; } };
  const accountCooling = (id, time, account) => {
    const entry = cooldowns.get(id);
    if (!entry) return null;
    if (entry.until <= time) { cooldowns.delete(id); return null; }
    // A new login (the login file was rewritten) ends a login cooldown at once.
    if (entry.reason === 'credential' && account && entry.stamp && stampOf(account) !== entry.stamp) {
      cooldowns.delete(id); emit({ type: 'credential_renewed', account: id }); return null;
    }
    return entry;
  };
  const modelCooling = (id, model, time) => {
    const key = coolKey(id, model);
    const entry = modelCooldowns.get(key);
    if (!entry) return null;
    if (entry.until <= time) { modelCooldowns.delete(key); return null; }
    return entry;
  };
  // model 为 null：只看整号冷却（快照的号状态）；给了模型（含空串）再看这个模型的限流。
  const cooling = (id, time = now(), account = null, model = null) =>
    accountCooling(id, time, account) || (model == null ? null : modelCooling(id, model, time));
  const accounts = () => {
    let list = [];
    try { list = listAccounts(); } catch { list = []; }
    list = (Array.isArray(list) ? list : []).filter(a => object(a) && typeof a.id === 'string' && a.id);
    if (!list.some(a => a.id === PERSONAL)) list.push({ id: PERSONAL, kind: 'personal' });
    return list;
  };
  const usable = (account, model = '') => !account.paused && stampOf(account) !== 'missing' && !cooling(account.id, now(), account, model);
  const load = id => { let n = 0; for (const value of sticky.values()) if (value === id) n++; return n; };

  const pinError = (code, status, message, extra = {}) => Object.assign(new Error(message), { code, status, ...extra });
  // Pinned session: the pinned account or an error, never another account.
  function pickPinned(sessionTag, pin, exclude, model, unlisted = false) {
    const account = accounts().find(a => a.id === pin);
    if (!account) throw pinError('COMPANY_PINNED_MISSING', 503, 'Pinned account is not in the pool', { account: pin });
    if (account.paused) throw pinError('COMPANY_PINNED_PAUSED', 503, 'Pinned account is paused', { account: pin });
    if (!unlisted && !accountHasModel(account, model)) throw pinError('COMPANY_PINNED_NO_MODEL', 400, 'Pinned account may not use this model', { account: pin, model });
    const c = cooling(pin, now(), account, model);
    if (c?.reason === 'rate_limit') {
      throw pinError('COMPANY_PINNED_RATE_LIMITED', 429, 'Pinned account is rate limited', { account: pin,
        retryAfterSeconds: Math.max(1, Math.ceil((c.until - now()) / 1000)) });
    }
    if (c?.reason === 'credential') {
      throw pinError('COMPANY_LOGIN_NEEDED', 401, 'Company login needed', { account: pin, pinned: true,
        personal: pin === PERSONAL, poolAccounts: pin === PERSONAL ? 0 : 1 });
    }
    if (exclude.has(pin)) return null;
    // Still recorded per session: the account load (auto sessions spread around it) and the session card alias.
    if (sticky.get(sessionTag) !== pin) sticky.set(sessionTag, pin);
    lastUsed.set(sessionTag, now());
    return account;
  }

  function pick(sessionTag, exclude = new Set(), model = '', pin = '', unlisted = false) {
    if (pin) return pickPinned(sessionTag, pin, exclude, model, unlisted);
    const list = accounts();
    const current = sticky.get(sessionTag);
    const currentAccount = list.find(a => a.id === current);
    const allowed = a => accountHasModel(a, model);
    if (currentAccount && usable(currentAccount, model) && !exclude.has(current) && allowed(currentAccount)) return currentAccount;
    const pool = list.filter(a => a.kind !== 'personal' && usable(a, model) && !exclude.has(a.id) && allowed(a));
    // No pool account has this model at all (not merely cooling or failed): say so.
    const noModel = !!model && list.some(a => a.kind !== 'personal') && !list.some(a => a.kind !== 'personal' && allowed(a));
    let chosen = null;
    if (pool.length) {
      chosen = pool.map((a, index) => ({ a, index, active: activeOf(a.id), load: load(a.id), fit: modelFit(a, model) }))
        .sort((x, y) => x.fit - y.fit || x.active - y.active || x.load - y.load || x.index - y.index)[0].a;
    } else {
      const personal = list.find(a => a.id === PERSONAL);
      // 个人号的目录明确没有这个模型时，只在「号池里能用这个模型的号都没被放一边」时照旧交给它（上游自己会说模型未注册）；
      // 有这样的号刚登录失效或在限流，就不转给个人号，让下面报真正的原因（那个号要重新登录 / 在限流），
      // 不用个人号的「模型未注册」盖住（12-17 审查 P1：身份 401 换号路径会直接走到这里）。
      const blocked = list.some(a => a.kind !== 'personal' && allowed(a) && (exclude.has(a.id) || cooling(a.id, now(), a, model)));
      if (personal && usable(personal, model) && !exclude.has(PERSONAL) && (allowed(personal) || !blocked)) chosen = personal;
    }
    if (!chosen) return null;
    if (current !== chosen.id) {
      sticky.set(sessionTag, chosen.id);
      if (current) {
        const reason = chosen.id === PERSONAL && noModel ? 'model' : cooling(current, now(), null, model)?.reason
          || (currentAccount?.paused ? 'paused' : exclude.has(current) ? 'failed' : currentAccount && !allowed(currentAccount) ? 'model' : 'removed');
        emit({ type: chosen.id === PERSONAL && list.some(a => a.kind !== 'personal') ? 'fallback_personal' : 'switch',
          session: sessionTag, from: current, to: chosen.id, reason, ...(model ? { model } : {}) });
      } else if (chosen.id === PERSONAL && list.some(a => a.kind !== 'personal')) {
        emit({ type: 'fallback_personal', session: sessionTag, from: null, to: PERSONAL, reason: noModel ? 'model' : 'pool_unavailable', ...(model ? { model } : {}) });
      }
    }
    lastUsed.set(sessionTag, now());
    return chosen;
  }

  // unlisted：看图模型在账号目录里常常不列出，但同一个号能调用，由上游自己判断有没有权限（只和 pin 一起用）。
  async function complete(body, { signal, sessionTag = 'default', kind, pin = '', trackStream = false, unlisted = false } = {}) {
    const tried = new Set();
    let lastRateLimited = null;
    const dropStashed = async () => { if (lastRateLimited) { const r = lastRateLimited; lastRateLimited = null; try { await r.body?.cancel(); } catch { /* cleanup only */ } } };
    const model = typeof body?.model === 'string' ? body.model : '';
    for (;;) {
      if (signal?.aborted) { await dropStashed(); throw Object.assign(new Error('aborted'), { code: 'ROUTER_ABORTED', status: 499 }); }
      let account;
      try { account = pick(sessionTag, tried, model, pin, unlisted); }
      catch (error) { await dropStashed(); throw error; }
      if (!account) {
        if (lastRateLimited) return lastRateLimited;
        const active = accounts().map(a => ({ a, c: cooling(a.id, now(), a, model) || (!a.paused && stampOf(a) === 'missing' ? { reason: 'credential' } : null) })).filter(x => x.c);
        const limited = active.filter(x => x.c.reason === 'rate_limit');
        if (limited.length) {
          const soonest = limited.reduce((m, x) => Math.min(m, x.c.until), Infinity);
          throw Object.assign(new Error('No company account is available'), { code: 'COMPANY_NO_ACCOUNT_AVAILABLE', status: 429,
            retryAfterSeconds: Math.max(1, Math.ceil((soonest - now()) / 1000)) });
        }
        const login = active.filter(x => x.c.reason === 'credential');
        if (login.length) {
          throw Object.assign(new Error('Company login needed'), { code: 'COMPANY_LOGIN_NEEDED', status: 401,
            personal: login.some(x => x.a.id === PERSONAL), poolAccounts: login.filter(x => x.a.id !== PERSONAL).length });
        }
        throw Object.assign(new Error('No company account is available'), { code: 'COMPANY_ACCOUNTS_PAUSED', status: 503 });
      }
      tried.add(account.id);
      count(account.id, 'requests');
      incActive(account.id);
      let streamHanded = false, released = false;
      const releaseActive = () => { if (!released) { released = true; decActive(account.id); } };
      let credentialFailed = false, rejected = null;
      let response;
      try {
        const provider = makeProvider(account, { sessionTag, kind, onCredentialFailure: info => {
          credentialFailed = true; if (info?.reason === 'rejected') rejected = info;
        } });
        try {
          response = await provider.complete(body, { signal });
        } catch (error) {
          if (credentialFailed && !signal?.aborted) {
            count(account.id, 'credentialFailures');
            cooldowns.set(account.id, { until: now() + CREDENTIAL_COOLDOWN_MS, reason: 'credential', stamp: stampOf(account) });
            if (rejected) loginFailed.set(account.id, { stamp: stampOf(account), fingerprint: String(rejected.fingerprint || ''), checking: false });
            emit({ type: 'credential_failed', session: sessionTag, account: account.id });
            continue;
          }
          await dropStashed();
          throw error;
        }
        if (response?.status === 429) {
          count(account.id, 'rateLimited');
          const wait = retryAfterMs(response.headers?.get?.('retry-after'), now());
          modelCooldowns.set(coolKey(account.id, model), { until: now() + wait, reason: 'rate_limit', model });
          emit({ type: 'rate_limited', session: sessionTag, account: account.id, until: now() + wait, ...(model ? { model } : {}), ...(pin ? { pinned: true } : {}) });
          if (lastRateLimited) { try { await lastRateLimited.body?.cancel(); } catch { /* cleanup only */ } }
          lastRateLimited = response;
          continue;
        }
        if (lastRateLimited) { try { await lastRateLimited.body?.cancel(); } catch { /* cleanup only */ } }
        if (response?.ok) { count(account.id, 'ok'); loginFailed.delete(account.id); }
        if (trackStream && response?.ok && response?.body) {
          response = wrapInFlightStream(response, releaseActive);
          streamHanded = true;
        }
        return response;
      } finally {
        if (!streamHanded) releaseActive();
      }
    }
  }

  function forget(maxIdleMs = 6 * 60 * 60_000) {
    const limit = now() - maxIdleMs;
    for (const [tag, at] of lastUsed) if (at < limit) { lastUsed.delete(tag); sticky.delete(tag); }
  }

  // 本人身份和目录均验证成功后，只撤销查询前已有的拒绝和登录冷却。
  // 查询期间的新拒绝、其他账号和按模型的限流都不能被这次成功覆盖。
  function beginPersonalCatalogCheck() {
    const rejected = loginFailed.get(PERSONAL), cooldown = cooldowns.get(PERSONAL);
    return () => {
      if (rejected && loginFailed.get(PERSONAL) === rejected) loginFailed.delete(PERSONAL);
      if (cooldown?.reason === 'credential' && cooldowns.get(PERSONAL) === cooldown) cooldowns.delete(PERSONAL);
    };
  }

  function snapshot() {
    const time = now();
    return {
      accounts: accounts().map(a => {
        const c = cooling(a.id, time, a); // 带上号：重新登录后状态页立即不再显示「登录失效」
        const failedLogin = loginFailed.get(a.id), stampNow = failedLogin ? stampOf(a) : '';
        if (failedLogin && failedLogin.stamp !== stampNow) recheckLogin(a, failedLogin, stampNow);
        const limitedModels = [];
        for (const [key, entry] of modelCooldowns) {
          if (!key.startsWith(a.id + '|')) continue;
          if (entry.until <= time) { modelCooldowns.delete(key); continue; }
          limitedModels.push({ model: entry.model, until: entry.until });
        }
        return { id: a.id, kind: a.kind || 'pool', paused: !!a.paused, sessions: load(a.id),
          ...(activeOf(a.id) ? { inFlight: activeOf(a.id) } : {}),
          ...(Array.isArray(a.models) ? { models: a.models.slice(), modelsAuthoritative: a.modelsAuthoritative === true } : {}),
          coolingUntil: c ? c.until : null, coolingReason: c ? c.reason : null, ...(loginFailed.has(a.id) ? { loginFailed: true } : {}),
          ...(limitedModels.length ? { rateLimitedModels: limitedModels } : {}), ...(counters.get(a.id) || {}) };
      }),
      sessions: sticky.size,
      // session tag -> account id, newest 200 (the launch center and session cards show the account per session)
      assignments: Object.fromEntries([...sticky].slice(-200)),
      events: events.slice(),
    };
  }

  return Object.freeze({ complete, pick, snapshot, forget, beginPersonalCatalogCheck, accountFor: tag => sticky.get(tag) || null });
}
