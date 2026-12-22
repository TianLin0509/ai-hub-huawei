'use strict';
// AI 网页会话（2026-10-25 起，2026-12-07 升级共享登录态 + 按需真浏览器停靠开关 + 双栏槽位）：
// - 默认采用内嵌持久分区（主号 persist:aiweb-shared，副号 persist:aiweb-shared-alt），保留完整「回答中 / 未读 / 完成通知」与原对话地址；
//   首次唤醒先等待旧版单站分区 Cookie 迁移落盘（持久化迁移账本 web-cookie-migrated.json，只迁一次，重启不覆盖新登录），再加载网页。
// - ChatGPT / Gemini 提供界面开关切换「系统浏览器停靠」（main/web-dock.js）：
//   1) 不在启动时自动编译 csc.exe，仅在用户首次打开停靠时按需编译；
//   2) 停靠默认打开并记住 item.url（重开/唤醒回到原对话），首次停靠自动将内嵌分区已有 Cookie 导入浏览器资料目录，且平时不开调试端口；
// - 支持 primary / secondary 双显示槽位，原生配合主界面左右二分屏（左 CodeAgent + 右 AI 网页）。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { destinationError, loadError, isProxyWarning } = require('./web-session-load-error');
const googleLoginLib = require('./web-google-login');

const SITES = Object.freeze({
  chatgpt: { name: 'ChatGPT', url: 'https://chatgpt.com/', logo: 'codex', account: 'Codex 账号', honest: true, dockCapable: true },
  gemini: { name: 'Gemini', url: 'https://gemini.google.com/app', logo: 'gemini', account: 'Antigravity 账号', honest: true, google: true, dockCapable: true },
  deepseek: { name: 'DeepSeek', url: 'https://chat.deepseek.com/', logo: 'deepseek' },
  kimi: { name: 'Kimi', url: 'https://www.kimi.com/', logo: 'kimi' },
  qwen: { name: '千问', url: 'https://www.qianwen.com/', logo: 'qwen' },
  doubao: { name: '豆包', url: 'https://www.doubao.com/chat/', logo: '' },
  glm: { name: '智谱清言', url: 'https://chatglm.cn/', logo: 'glm' },
  minimax: { name: 'MiniMax', url: 'https://agent.minimaxi.com/', logo: 'minimax' },
});
const EXTRA_DIRECT = Object.freeze(['chatglm.cn', 'zhipuai.cn', 'bigmodel.cn', 'minimaxi.com', 'minimax.chat', 'minimax.cn', 'hailuoai.com', 'hailuoai.video']);
const IDENTITIES = Object.freeze({ main: '默认', alt: '副' });
const SHARED_PARTITION = 'persist:aiweb-shared';
const SHARED_ALT_PARTITION = 'persist:aiweb-shared-alt';

function dockSites(env = process.env, { dockEnabled = false } = {}) {
  const v = String(env.HUB_WEB_DOCK_SITES || '').trim().toLowerCase();
  if (!v) return dockEnabled ? new Set(Object.keys(SITES).filter(k => SITES[k].dockCapable)) : new Set();
  if (v === 'all') return new Set(Object.keys(SITES));
  if (['none', 'off', '0'].includes(v)) return new Set();
  return new Set(v.split(/[\s,;]+/).filter(k => SITES[k]));
}

const IDLE_MS = 5 * 60 * 60 * 1000;
const POLL_MS = 2000;
const VERIFICATION_WAIT_MS = 30000;
const AUTH_HOST = /(^|\.)(accounts\.google\.com|auth\.openai\.com|auth0\.openai\.com|appleid\.apple\.com|login\.microsoftonline\.com|login\.live\.com|github\.com|open\.weixin\.qq\.com|graph\.qq\.com|passport\.[\w.-]+|login\.[\w.-]+|auth\.[\w.-]+)$/i;
const VERIFICATION_HOST = /^(challenges\.cloudflare\.com|(?:[\w-]+\.)?hcaptcha\.com|(?:[\w-]+\.)?recaptcha\.net)$/i;
const SITE_HOSTS = new Set(Object.values(SITES).map(s => new URL(s.url).hostname));
function storageOriginAllowed(value) {
  try { const u = new URL(value); return u.protocol === 'https:' && (SITE_HOSTS.has(u.hostname) || AUTH_HOST.test(u.hostname) || VERIFICATION_HOST.test(u.hostname)); }
  catch { return false; }
}
function pagePreferences(ses) {
  return { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, disableBlinkFeatures: 'AutomationControlled' };
}

const PROBE = `(()=>{const vis=e=>!!e&&e.getClientRects().length>0;
 const stop=[...document.querySelectorAll('button,[role="button"]')].some(b=>{if(!vis(b))return false;
  const t=[b.getAttribute('aria-label'),b.getAttribute('data-testid'),b.getAttribute('title'),(b.innerText||'').slice(0,40)].join(' ');
  return /(^|\\b|[\\s-])(stop|停止|中止|终止)/i.test(t)&&!/stop sharing|停止共享|语音|voice|录音|朗读|read aloud/i.test(t);});
 const challenge=/^(just a moment|attention required|security verification|verify (?:you are|that you are) human|请稍候|安全验证|人机验证)(?:[.!…\\s-]|$)/i.test(document.title||'')
  ||[...document.querySelectorAll('h1,h2,[role="heading"]')].some(e=>vis(e)&&/^(verify (?:you are|that you are) human|verifying (?:you are|that you are) human|checking your browser|请完成.{0,8}验证|请验证您是人类|人机验证|安全验证)[.!…\\s]*$/i.test((e.innerText||'').trim()))
  ||[...document.querySelectorAll('iframe[src*="challenges.cloudflare.com"],iframe[src*="hcaptcha.com"],iframe[src*="recaptcha"]')].some(e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>=100&&r.height>=30&&s.visibility!=='hidden'&&s.display!=='none'&&Number(s.opacity)!==0;});
 return {generating:stop,challenge,title:document.title||'',url:location.href};})()`;

function siteUrl(key, env = process.env) {
  return env.CLAUDE_HUB_DATA_DIR && /^http:\/\/127\.0\.0\.1:\d+\//.test(env.HUB_WEB_SESSIONS_FIXTURE_URL || '') ? env.HUB_WEB_SESSIONS_FIXTURE_URL + '?site=' + key : SITES[key].url;
}

const SLOGAN = /^(Chat, Work, Create|阿里\s*AI\s*助手|字节跳动旗下|探索未至之境|Meet Gemini|Google Gemini|Kimi\s*-\s*会推理|智谱清言\s*-|MiniMax Agent)|AI\s*(智能)?助手$/i;
const LOGIN_PATH = /(^|\/)(sign_?in|log_?in|oauth\d*|auth(?:orize|[-_]callback)?|sso)(?:\/|$|\?)/i;
const NOT_TITLE = /^[^-–—|]{1,16}\s[-–—]\s*Google\s*(账号|帐号|帳戶|帐户|Accounts?|アカウント)$|^(请稍候|請稍候|Just a moment)\s*(…|\.\.\.)?$/i;
const PLACEHOLDER_TITLE = /^[\w.-]+(:\d+)?_\/\S*$|^(https?:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/\S*)?$/i;

function isLoginPage(url) {
  try { const u = new URL(url); return AUTH_HOST.test(u.hostname) || LOGIN_PATH.test(u.pathname); } catch { return false; }
}

function cleanTitle(raw, site) {
  let t = String(raw || '').replace(/\s+/g, ' ').trim();
  const names = [site.name, 'ChatGPT', 'Google Gemini', 'Gemini', 'DeepSeek', 'Kimi', '千问', '通义千问', '豆包', '智谱清言', 'MiniMax', 'MiniMax Agent'];
  for (const n of names) {
    const e = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    t = t.replace(new RegExp(`\\s*[-|·—–:]\\s*${e}.*$`, 'i'), '').replace(new RegExp(`^${e}\\s*[-|·—–:]\\s*`, 'i'), '');
  }
  if (!t || names.some(n => n.toLowerCase() === t.toLowerCase()) || /^(new chat|新对话|新聊天|新建对话)$/i.test(t)) return '';
  if (SLOGAN.test(t) || NOT_TITLE.test(t) || PLACEHOLDER_TITLE.test(t)) return '';
  return t.slice(0, 80);
}

const CHROME_SHIM = `(()=>{try{const c=window.chrome||(window.chrome={});const t=performance.timing;
 if(!c.app)c.app={isInstalled:false,InstallState:{DISABLED:'disabled',INSTALLED:'installed',NOT_INSTALLED:'not_installed'},RunningState:{CANNOT_RUN:'cannot_run',READY_TO_RUN:'ready_to_run',RUNNING:'running'},getDetails(){return null},getIsInstalled(){return false},runningState(){return 'cannot_run'}};
 if(!c.csi)c.csi=function(){return{onloadT:t.domContentLoadedEventEnd,startE:t.navigationStart,pageT:Date.now()-t.navigationStart,tran:15}};
 if(!c.loadTimes)c.loadTimes=function(){const n=t.navigationStart/1000;return{requestTime:n,startLoadTime:n,commitLoadTime:t.responseStart/1000,finishDocumentLoadTime:t.domContentLoadedEventEnd/1000,finishLoadTime:t.loadEventEnd/1000,firstPaintTime:t.responseEnd/1000,firstPaintAfterLoadTime:0,navigationType:'Other',wasFetchedViaSpdy:true,wasNpnNegotiated:true,npnNegotiatedProtocol:'h2',wasAlternateProtocolAvailable:false,connectionInfo:'h2'}};
}catch(e){}})()`;
function userAgentOverride(userAgent, chromeVersion) {
  const full = String(chromeVersion || '').trim() || (/Chrome\/([\d.]+)/.exec(userAgent) || [])[1] || '0.0.0.0';
  const major = full.split('.')[0];
  const brands = [{ brand: 'Chromium', version: major }, { brand: 'Google Chrome', version: major }, { brand: 'Not-A.Brand', version: '24' }];
  return {
    userAgent, acceptLanguage: 'zh-CN,zh,en', platform: 'Win32',
    userAgentMetadata: { brands, fullVersionList: brands.map(b => ({ brand: b.brand, version: b.brand === 'Not-A.Brand' ? '24.0.0.0' : full })), fullVersion: full,
      platform: 'Windows', platformVersion: '19.0.0', architecture: 'x86', model: '', mobile: false, bitness: '64', wow64: false },
  };
}
function browserUserAgent(fallback) {
  return String(fallback || '').replace(/\s(Electron|[\w-]+)\/[\w.]+(?=\s|$)/g, m => /Chrome|Safari|AppleWebKit|Mozilla/.test(m) ? m : '');
}
function handoffPage(siteName, text) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><meta charset="utf-8"><title>${esc(siteName)}</title>
<body style="margin:0;display:grid;place-items:center;min-height:100vh;font:15px 'Microsoft YaHei',system-ui,sans-serif;color:#1f2937;background:#f5f7fa">
<div style="max-width:560px;padding:32px;line-height:1.75"><h2 style="margin:0 0 12px;font-size:20px">谷歌登录已交给真 Chrome</h2>
<p style="margin:0">${esc(text)}</p></div></body>`);
}

function createWebSessions({ dataDir, getWindow, WebContentsView, BrowserWindow, session, shell, Menu, clipboard, app, getProxy = () => '', onChanged = () => {}, now = Date.now, logger = console,
  googleLogin = null, env = process.env, createDock = null, getIdleMs = () => IDLE_MS, getBackgroundProbeMs = () => 0 }) {
  const login = googleLogin || googleLoginLib.createGoogleLogin({
    dataDir, getProxy,
    chromeExecutable: e => require('../core/hub-chrome').chromeExecutable(e),
    env, logger,
  });
  const dockAvailable = typeof createDock === 'function';

  const file = path.join(dataDir, 'web-sessions.json');
  const migrationFile = path.join(dataDir, 'web-cookie-migrated.json');
  let items = [];
  let settings = { dockEnabled: false };
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved?.settings && typeof saved.settings === 'object') {
      settings = { dockEnabled: !!saved.settings.dockEnabled };
    }
    if (Array.isArray(saved?.items)) items = saved.items.filter(i => i && typeof i.id === 'string' && SITES[i.site] && IDENTITIES[i.identity || 'main']);
    for (const i of items) {
      if (!i.identity) i.identity = 'main';
      if (i.title && !cleanTitle(i.title, SITES[i.site])) i.title = '';
      try {
        if (!/^https?:\/\//i.test(String(i.url || '')) || isLoginPage(i.url) || destinationError(i.site, siteUrl(i.site, env), i.url)) {
          i.url = siteUrl(i.site, env); i.title = '';
        }
      } catch { i.url = siteUrl(i.site, env); }
    }
  } catch (e) { if (e.code !== 'ENOENT') logger.warn('[web-sessions] 记录无法读取，按空列表启动：', e.message); }

  let migrationState = { version: 1, embed: {}, dock: {} };
  try {
    const savedMig = JSON.parse(fs.readFileSync(migrationFile, 'utf8'));
    if (savedMig && typeof savedMig === 'object') {
      migrationState = {
        version: 1,
        embed: (savedMig.embed && typeof savedMig.embed === 'object') ? { ...savedMig.embed } : {},
        dock: (savedMig.dock && typeof savedMig.dock === 'object') ? { ...savedMig.dock } : {},
      };
    }
  } catch {}
  function saveMigrationState() {
    const tmp = migrationFile + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(migrationState, null, 2), 'utf8');
      fs.renameSync(tmp, migrationFile);
    } catch { try { fs.unlinkSync(tmp); } catch {} }
  }

  const activeDockSites = () => (dockAvailable ? dockSites(env, { dockEnabled: settings.dockEnabled }) : new Set());
  const engineOf = item => {
    if (!dockAvailable) return 'embed';
    if (item.engine === 'embed') return 'embed';
    if (item.engine === 'dock') return 'dock';
    return activeDockSites().has(item.site) ? 'dock' : 'embed';
  };

  let dock = null;
  function dockApi() {
    if (!dock && dockAvailable) {
      dock = createDock({ dataDir, getWindow, logger, env, now, getLaunchArgs: dockLaunchArgs, onClosed: dockClosed, onTitle: dockTitle, onUrl: dockUrl });
    }
    return dock;
  }
  function dockLaunchArgs() {
    let plan = null;
    try { plan = getProxy(); } catch (e) { logger.warn('[web-sessions] Hub 代理无效，浏览器改跟随系统网络：', e.message); }
    if (plan?.pacUrl) return ['--proxy-pac-url=' + plan.pacUrl];
    if (!plan?.proxy) return [];
    return ['--proxy-server=' + plan.proxy, '--proxy-bypass-list=' + [plan.bypass, ...EXTRA_DIRECT.flatMap(d => [d, '*.' + d])].filter(Boolean).join(';')];
  }

  // 不在启动时自动调 csc.exe 编译未签名 exe；仅在用户第一次真正启用并打开停靠浏览器时由 startHelper 按需编译。
  const live = new Map();

  const ownerFile = path.join(dataDir, 'web-sessions-owner.json');
  let owned = false;
  const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  function currentOwner() {
    try {
      const o = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
      if (Number.isInteger(o?.pid) && o.pid !== process.pid && alive(o.pid) && fs.existsSync(path.join(dataDir, 'control', o.pid + '.json'))) return o;
    } catch {}
    return null;
  }
  function acquireOwner() {
    if (owned) return true;
    if (currentOwner()) return false;
    const tmp = ownerFile + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, startedAt: now() }), 'utf8');
      fs.renameSync(tmp, ownerFile);
    } catch (e) { try { fs.unlinkSync(tmp); } catch {} logger.warn('[web-sessions] 持有者记录写入失败：', e.message); }
    owned = true;
    return true;
  }
  function assertOwner() {
    if (acquireOwner()) return;
    const o = currentOwner();
    throw Object.assign(new Error(`网页会话正在另一个 Hub 窗口（PID ${o?.pid || '未知'}）里使用。浏览器的登录信息同一时间只能由一个窗口读写，请到那个窗口打开，或关掉那个窗口后再在这里用。`), { code: 'WEB_OWNER' });
  }
  function reloadItems() {
    if (owned) return;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved?.settings && typeof saved.settings === 'object') settings = { dockEnabled: !!saved.settings.dockEnabled };
      if (Array.isArray(saved?.items)) items = saved.items.filter(i => i && typeof i.id === 'string' && SITES[i.site] && IDENTITIES[i.identity || 'main']);
    } catch {}
  }

  const configured = new Set();
  const migratingPromises = new Map();
  const automated = new Set();
  const slots = new Map([
    ['primary', { id: null, bounds: null, visible: true }],
    ['secondary', { id: null, bounds: null, visible: true }],
  ]);
  const normalizeSlot = s => (s === 'secondary' ? 'secondary' : 'primary');
  const primaryShownId = () => slots.get('primary').id || slots.get('secondary').id || null;
  const isShownAnywhere = id => [...slots.values()].some(s => s.id === id && s.visible);
  const slotOfId = id => {
    for (const [name, s] of slots) if (s.id === id) return { name, ...s };
    return null;
  };

  let attachedTo = null, timer = null, emitTimer = null, disposed = false, lastBackgroundProbeAt = 0;

  function persist() {
    if (!owned) return;
    const tmp = file + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, settings, items }, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } catch (e) { try { fs.unlinkSync(tmp); } catch {} logger.warn('[web-sessions] 保存失败：', e.message); }
  }
  const find = id => items.find(i => i.id === id);
  function publicItem(item) {
    const l = live.get(item.id), site = SITES[item.site], engine = engineOf(item);
    const status = !l ? 'dormant'
      : l.dock ? ({ failed: 'error', launching: 'loading', closed: 'dormant' }[l.dockState] || 'ready')
        : l.phase === 'error' ? 'error' : l.generating ? 'running' : l.phase === 'loading' ? 'loading' : 'ready';
    return {
      ...item,
      siteName: site.name,
      logo: site.logo,
      dockCapable: !!(dockAvailable && site.dockCapable),
      identityLabel: IDENTITIES[item.identity || 'main'] || '默认',
      displayTitle: item.customTitle || item.title || site.name,
      roundtableId: item.roundtableId || '',
      status,
      error: l?.error || '',
      verificationRequired: !!l?.verificationRequired,
      notice: l?.notice || '',
      noticeBad: !!l?.noticeBad,
      noticeReason: l?.noticeReason || '',
      googleLogin: !!l?.handoff,
      engine,
      engineName: engine === 'dock' ? (l?.browserName || item.browserName || '系统浏览器') : '内嵌页',
      dockState: engine === 'dock' ? (l?.dockState || 'dormant') : '',
      popped: !!l?.popped,
      closedReason: l?.closedReason || '',
    };
  }
  function state(extra = {}) {
    const other = owned ? null : currentOwner();
    const dockedSet = activeDockSites();
    return {
      ok: true,
      owner: { self: owned, otherPid: other?.pid || null },
      dockAvailable,
      dockEnabled: !!settings.dockEnabled || dockedSet.size > 0,
      items: items.map(publicItem),
      shownId: primaryShownId(),
      shownSlots: { primary: slots.get('primary').id, secondary: slots.get('secondary').id },
      sites: Object.entries(SITES).map(([key, s]) => ({ key, ...s, engine: dockedSet.has(key) ? 'dock' : 'embed' })),
      identities: { main: '默认' },
      ...extra,
    };
  }
  function emit(extra) {
    if (extra) { onChanged(state(extra)); return; }
    clearTimeout(emitTimer);
    emitTimer = setTimeout(() => onChanged(state()), 50);
  }

  function partitionFor(item) {
    return item.identity === 'alt' ? SHARED_ALT_PARTITION : SHARED_PARTITION;
  }

  // 旧单站分区 Cookie 迁移：同时支持主号与副号、首次加载前等待迁完、迁移标记落盘（重启不再重迁覆盖新登录）
  function migrateLegacySiteCookies(targetSes, siteKey, identityKey = 'main') {
    const idKey = IDENTITIES[identityKey] ? identityKey : 'main';
    const migKey = `${siteKey}:${idKey}`;
    if (!session?.fromPartition || !targetSes?.cookies?.set || migrationState.embed[migKey]) return null;
    if (migratingPromises.has(migKey)) return migratingPromises.get(migKey);
    const task = (async () => {
      try {
        const legacy = session.fromPartition(`persist:aiweb-${siteKey}-${idKey}`);
        if (legacy?.cookies?.get) {
          const existing = await legacy.cookies.get({});
          if (Array.isArray(existing) && existing.length) {
            for (const c of existing) {
              const details = googleLoginLib.electronCookie(c);
              if (details) await targetSes.cookies.set(details).catch(() => {});
            }
            await targetSes.cookies.flushStore?.().catch(() => {});
          }
        }
        migrationState.embed[migKey] = true;
        saveMigrationState();
      } catch (e) {
        logger.warn?.('[web-sessions] 旧登录迁移跳过：', migKey, e.message);
      } finally {
        migratingPromises.delete(migKey);
      }
    })();
    migratingPromises.set(migKey, task);
    return task;
  }

  async function ensureDockProfileCookies(item) {
    const idKey = IDENTITIES[item.identity] ? item.identity : 'main';
    if (migrationState.dock[idKey] || !session?.fromPartition || !dockApi()?.importCookiesToProfile) return;
    const lockKey = `dock:${idKey}`;
    if (migratingPromises.has(lockKey)) return migratingPromises.get(lockKey);
    const task = (async () => {
      try {
        const partitionsToRead = [
          idKey === 'alt' ? SHARED_ALT_PARTITION : SHARED_PARTITION,
          `persist:aiweb-chatgpt-${idKey}`,
          `persist:aiweb-gemini-${idKey}`,
        ];
        const allCookies = [];
        for (const p of partitionsToRead) {
          const ses = session.fromPartition(p);
          if (!ses?.cookies?.get) continue;
          const list = await ses.cookies.get({}).catch(() => []);
          if (Array.isArray(list)) allCookies.push(...list);
        }
        const res = await dockApi().importCookiesToProfile({
          identity: idKey,
          cookies: allCookies,
          browserKey: item.browser || '',
          browserExe: item.browserExe || '',
        });
        if (!res?.busy) {
          migrationState.dock[idKey] = true;
          saveMigrationState();
        }
      } catch (e) {
        logger.warn?.('[web-sessions] 首次停靠导入旧分区 Cookie 跳过：', e.message);
      } finally {
        migratingPromises.delete(lockKey);
      }
    })();
    migratingPromises.set(lockKey, task);
    return task;
  }

  const sessionProxyApplied = new Map();
  const sessionProxyDesired = new Map();
  const sessionProxyChain = new Map();
  const sessionProxyPending = new Map();

  function applySessionProxy(partition, ses) {
    if (typeof ses?.setProxy !== 'function') return null;
    let plan = null;
    try { plan = getProxy(); } catch (e) { logger.warn('[web-sessions] Hub 代理无效，改跟随系统网络：', e.message); }
    let proxyConfig = null;
    let nextKey = '';
    if (plan?.pacUrl) {
      proxyConfig = { pacScript: plan.pacUrl };
      nextKey = `pac:${plan.fingerprint || plan.pacUrl}`;
    } else if (plan?.proxy) {
      const bypass = [plan.bypass, ...EXTRA_DIRECT.flatMap(d => [d, '*.' + d])].join(';');
      proxyConfig = { proxyRules: plan.proxy, proxyBypassRules: bypass };
      nextKey = `proxy:${plan.proxy}|${bypass}`;
    } else if (sessionProxyApplied.has(partition) || sessionProxyDesired.get(partition)) {
      proxyConfig = { mode: 'system' };
      nextKey = '';
    }
    sessionProxyDesired.set(partition, nextKey);
    if (!proxyConfig) return sessionProxyPending.get(partition) || null;
    if (nextKey && sessionProxyApplied.get(partition) === nextKey && !sessionProxyPending.has(partition)) {
      return null;
    }

    const prev = sessionProxyChain.get(partition) || Promise.resolve();
    const task = prev
      .catch(() => {})
      .then(async () => {
        if (sessionProxyDesired.get(partition) !== nextKey) return;
        if (nextKey && sessionProxyApplied.get(partition) === nextKey) return;
        if (!nextKey && !sessionProxyApplied.has(partition)) return;
        await ses.setProxy(proxyConfig);
        if (nextKey) sessionProxyApplied.set(partition, nextKey);
        else sessionProxyApplied.delete(partition);
      })
      .catch(e => {
        logger.warn('[web-sessions] 代理设置失败：', e.message);
      })
      .finally(() => {
        if (sessionProxyPending.get(partition) === task) {
          sessionProxyPending.delete(partition);
        }
      });
    sessionProxyChain.set(partition, task);
    sessionProxyPending.set(partition, task);
    return task;
  }

  async function waitForSessionProxy(partition) {
    while (sessionProxyPending.has(partition)) {
      const cur = sessionProxyPending.get(partition);
      await cur;
      if (sessionProxyPending.get(partition) === cur) break;
    }
    const want = sessionProxyDesired.get(partition) || '';
    if (want && sessionProxyApplied.get(partition) !== want) {
      const retryTask = applySessionProxy(partition, session.fromPartition(partition));
      if (retryTask) await retryTask;
    }
  }

  function currentDockArgsKey() {
    return JSON.stringify(dockLaunchArgs());
  }

  function refreshProxy() {
    for (const partition of configured) {
      try {
        applySessionProxy(partition, session.fromPartition(partition));
      } catch (e) {
        logger.warn('[web-sessions] 刷新会话代理失败：', e.message);
      }
    }
    const nextDockKey = currentDockArgsKey();
    for (const l of live.values()) {
      if (!l?.dock || l.launchProxyKey === undefined || l.launchProxyKey === nextDockKey) continue;
      setNotice(l, '网络分流设置已更新，重开此浏览器停靠页后按新代理参数生效');
    }
  }

  function configure(partition) {
    const ses = session.fromPartition(partition);
    applySessionProxy(partition, ses);
    if (configured.has(partition)) return ses;
    const allowed = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'media', 'pointerLock']);
    const storage = new Set(['storage-access', 'top-level-storage-access']);
    ses.setPermissionRequestHandler((_wc, permission, callback, details) => callback(allowed.has(permission)
      || (storage.has(permission) && storageOriginAllowed(details?.requestingUrl))));
    ses.setPermissionCheckHandler((_wc, permission, origin) => allowed.has(permission)
      || (storage.has(permission) && storageOriginAllowed(origin)));
    configured.add(partition);
    return ses;
  }

  function contextMenu(wc, params) {
    if (!Menu) return;
    const t = [];
    if (params.linkURL) t.push({ label: '在浏览器中打开链接', click: () => void shell.openExternal(params.linkURL) }, { label: '复制链接', click: () => clipboard?.writeText(params.linkURL) }, { type: 'separator' });
    if (params.isEditable) t.push({ label: '剪切', role: 'cut' }, { label: '复制', role: 'copy' }, { label: '粘贴', role: 'paste' }, { label: '全选', role: 'selectAll' });
    else if (params.selectionText) t.push({ label: '复制', role: 'copy' });
    if (params.mediaType === 'image' && params.srcURL) t.push({ label: '复制图片', click: () => wc.copyImageAt(params.x, params.y) }, { label: '图片另存为…', click: () => wc.downloadURL(params.srcURL) });
    if (t.length && t[t.length - 1].type !== 'separator') t.push({ type: 'separator' });
    t.push({ label: '后退', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() }, { label: '刷新', click: () => wc.reload() });
    Menu.buildFromTemplate(t).popup({ window: getWindow() || undefined });
  }

  // reason：出错提示的结构化原因（谷歌登录没成时取自 main/web-google-login.js 的 loginFailure），界面据此决定附不附 AI圆桌lite。
  function setNotice(l, text, bad = false, reason = '') {
    clearTimeout(l.noticeTimer);
    l.notice = text || ''; l.noticeBad = !!(text && bad); l.noticeReason = l.noticeBad ? String(reason || '') : '';
    if (l.notice && bad) { l.noticeTimer = setTimeout(() => { l.notice = ''; l.noticeBad = false; l.noticeReason = ''; emit(); }, 30000); l.noticeTimer.unref?.(); }
    emit();
  }
  async function importCookies(ses, cookies) {
    let written = 0;
    for (const c of cookies || []) {
      const details = googleLoginLib.electronCookie(c);
      if (!details) continue;
      try { await ses.cookies.set(details); written++; } catch (e) { logger.warn('[web-sessions] 登录信息写入失败：', c.name, e.message); }
    }
    if (ses?.cookies?.flushStore) await ses.cookies.flushStore().catch(() => {});
    return written;
  }
  async function googleHandoff(item, l, url) {
    const site = SITES[item.site], wc = l.view.webContents;
    const mode = site.google ? 'cookies' : 'oauth';
    if (l.handedAt && now() - l.handedAt < 90000) {
      setNotice(l, (mode === 'cookies' ? '谷歌没有接受同步过来的登录' : '网站没有接受这次谷歌登录') + '，网页仍要求登录。过一分半钟再点登录可重试。', true, 'rejected');
      return;
    }
    const back = wc.getURL();
    l.handoff = true;
    const tip = '请在弹出的 Chrome 窗口里选择谷歌账号、完成登录，完成后会自动回到这里。关掉那个窗口即为取消。';
    setNotice(l, '谷歌登录已交给真 Chrome：' + tip);
    void wc.loadURL(handoffPage(site.name, tip)).catch(() => {});
    try {
      const result = await login.run({ identity: item.identity || 'main', mode, url, siteUrl: siteUrl(item.site, env) });
      if (wc.isDestroyed()) return;
      if (mode === 'oauth') {
        if (Array.isArray(result.googleCookies) && result.googleCookies.length) {
          await importCookies(wc.session, result.googleCookies).catch(() => {});
        }
        const options = { httpReferrer: googleLoginLib.signInOrigin(env) + '/' };
        if (result.method === 'POST') Object.assign(options, { postData: [{ type: 'rawData', bytes: Buffer.from(result.postData || '', 'utf8') }], extraHeaders: `Content-Type: ${result.contentType || 'application/x-www-form-urlencoded'}\n` });
        l.handedAt = now();
        setNotice(l, '');
        await wc.loadURL(result.callbackUrl, options).catch(e => { if (e.code !== 'ERR_ABORTED') throw e; });
      } else {
        const written = await importCookies(wc.session, result.cookies);
        if (!written) throw googleLoginLib.loginError('rejected', '没有可写入的登录信息');
        l.handedAt = now();
        setNotice(l, '');
        await wc.loadURL(result.continueUrl || siteUrl(item.site, env)).catch(e => { if (e.code !== 'ERR_ABORTED') throw e; });
      }
    } catch (e) {
      if (wc.isDestroyed()) return;
      // 带上结构化原因：用户关窗、取消、助手 Chrome 没起来时界面不推荐 AI圆桌lite（审查第 3 项）。
      setNotice(l, '谷歌登录没有完成：' + e.message, true, googleLoginLib.failureReason(e));
      const home = /^https?:/i.test(back) ? back : item.url || siteUrl(item.site, env);
      void wc.loadURL(home).catch(() => {});
    } finally {
      l.handoff = false;
      emit();
    }
  }

  function wake(item, { background = false } = {}) {
    if (engineOf(item) === 'dock') return wakeDock(item, { background });
    let l = live.get(item.id);
    if (l && !l.view.webContents.isDestroyed()) return l;
    assertOwner();
    if (destinationError(item.site, siteUrl(item.site, env), item.url)) {
      item.url = siteUrl(item.site, env); item.title = ''; persist();
    }
    const partition = partitionFor(item);
    const site = SITES[item.site];
    const ses = configure(partition);
    const prepMigration = migrateLegacySiteCookies(ses, item.site, item.identity || 'main');
    const view = new WebContentsView({ webPreferences: { ...pagePreferences(ses), spellcheck: false, backgroundThrottling: false } });
    view.setBackgroundColor('#ffffff');
    l = { view, phase: 'loading', error: '', generating: false, stopStreak: 0, runStreak: 0, challengeSince: null, verificationRequired: false };
    live.set(item.id, l);
    const wc = view.webContents;
    if (!site.honest && typeof wc.setUserAgent === 'function') {
      wc.setUserAgent(browserUserAgent(app?.userAgentFallback || ses.getUserAgent?.() || ''));
    }
    wc.setWindowOpenHandler(({ url, features }) => {
      let host = '';
      try { const u = new URL(url); if (!['https:', 'http:'].includes(u.protocol)) return { action: 'deny' }; host = u.hostname; } catch { return { action: 'deny' }; }
      if (dockAvailable && login.isSignInUrl(url) && (site.google || googleLoginLib.redirectTarget(url))) {
        if (!l.handoff) void googleHandoff(item, l, url);
        return { action: 'deny' };
      }
      if (AUTH_HOST.test(host) || VERIFICATION_HOST.test(host) || host === new URL(site.url).hostname || /width=|height=|popup/i.test(features || '')) {
        return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 720, autoHideMenuBar: true, title: '登录', webPreferences: pagePreferences(ses) } };
      }
      void shell.openExternal(url);
      return { action: 'deny' };
    });
    wc.on('context-menu', (_e, params) => contextMenu(wc, params));
    wc.on('did-create-window', win => { if (!site.honest) void applyBrowserProfile(win.webContents, { blank: false }); });
    const fail = (code, description) => {
      const message = loadError(siteUrl(item.site, env), code, description);
      if (!message) return;
      l.phase = 'error'; l.error = message; l.generating = false;
      l.challengeSince = null; l.verificationRequired = false; emit();
    };
    const checkDestination = url => {
      const message = destinationError(item.site, siteUrl(item.site, env), url);
      if (message) {
        l.phase = 'error'; l.error = message; l.generating = false;
        l.challengeSince = null; l.verificationRequired = false; emit();
      }
      return !message;
    };
    wc.on('did-start-loading', () => { l.phase = 'loading'; l.error = ''; emit(); });
    wc.on('did-stop-loading', () => { if (l.phase !== 'error' && checkDestination(wc.getURL())) l.phase = 'ready'; emit(); });
    wc.on('did-fail-load', (_e, code, description, _url, isMainFrame) => {
      if (isMainFrame) fail(code, description);
    });
    wc.on('render-process-gone', () => { l.phase = 'error'; l.error = '网页进程已停止，点刷新即可恢复'; l.generating = false; emit(); });
    wc.on('page-title-updated', (_e, title) => {
      if (isLoginPage(wc.getURL()) || !checkDestination(wc.getURL())) return;
      const t = cleanTitle(title, SITES[item.site]);
      if (t && t !== item.title) { item.title = t; persist(); emit(); }
    });
    const navigated = url => {
      if (!checkDestination(url)) return;
      l.error = ''; l.phase = 'loading'; remember(item, url); emit();
    };
    wc.on('did-navigate', (_e, url) => navigated(url));
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => { if (isMainFrame && checkDestination(url)) remember(item, url); });
    if (dockAvailable) {
      const viaChrome = (e, url, isMainFrame) => {
        if (isMainFrame === false || l.handoff || !isShownAnywhere(item.id) || !login.isSignInUrl(url)) return;
        e.preventDefault();
        void googleHandoff(item, l, url);
      };
      wc.on('will-navigate', (e, legacyUrl) => viaChrome(e, e?.url || legacyUrl, e?.isMainFrame));
      wc.on('will-redirect', (e, legacyUrl, _inPlace, legacyMain) => viaChrome(e, e?.url || legacyUrl, e?.isMainFrame ?? legacyMain));
    }
    l.load = url => wc.loadURL(url).catch(e => fail(e.code ?? e.errno, e.message));
    const load = () => l.load(item.url || siteUrl(item.site, env));
    const runInitialLoad = () => {
      if (wc.isDestroyed()) return;
      if (site.honest || !wc.debugger) void load();
      else void applyBrowserProfile(wc).finally(() => { if (!wc.isDestroyed()) void load(); });
    };
    if (prepMigration || sessionProxyPending.has(partition)) {
      void (async () => {
        if (prepMigration) await prepMigration.catch(() => {});
        await waitForSessionProxy(partition);
      })().finally(runInitialLoad);
    } else {
      runInitialLoad();
    }
    return l;
  }

  async function applyBrowserProfile(wc, { blank = true } = {}) {
    if (!wc?.debugger) return;
    const within = (promise, label) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' 超时')), 4000))]);
    try {
      if (blank && !wc.getURL()) await within(wc.loadURL('about:blank'), '空白页');
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
      const cleanUa = browserUserAgent(wc.getUserAgent?.() || app?.userAgentFallback || '');
      await within(wc.debugger.sendCommand('Emulation.setUserAgentOverride', userAgentOverride(cleanUa, process.versions.chrome)), '浏览器描述');
      await within(wc.debugger.sendCommand('Page.enable'), '页面事件');
      await within(wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: CHROME_SHIM }), '页面补齐');
    } catch (e) { logger.warn('[web-sessions] 浏览器描述未能完整设置，按默认打开：', e.message); }
  }
  function remember(item, url) {
    try {
      const u = new URL(url);
      if (!['https:', 'http:'].includes(u.protocol)) return;
      if (LOGIN_PATH.test(u.pathname) || AUTH_HOST.test(u.hostname) || destinationError(item.site, siteUrl(item.site, env), url)) return;
    } catch { return; }
    if (item.url !== url) { item.url = url; persist(); }
  }

  // ── 真浏览器停靠 ──
  const hubFocused = () => { const win = getWindow(); return !!win && !win.isDestroyed() && win.isFocused(); };
  function refocusDock(id) {
    const t = setTimeout(() => {
      const l = live.get(id);
      if (isShownAnywhere(id) && l?.dock && l.dockState === 'docked' && !l.popped && hubFocused()) dockApi()?.activate(id);
    }, 350);
    t.unref?.();
  }
  const zoomOf = () => { const win = getWindow(); try { return win && !win.isDestroyed() ? win.webContents.getZoomFactor() : 1; } catch { return 1; } };

  function resolveDockTargetUrl(item, forceHome = false) {
    const base = siteUrl(item.site, env);
    if (forceHome || !item.url || isLoginPage(item.url) || destinationError(item.site, base, item.url)) return base;
    return item.url;
  }

  function wakeDock(item, { background = false } = {}) {
    const l0 = live.get(item.id);
    if (l0?.dock && (l0.dockState === 'launching' || l0.dockState === 'docked')) return l0;
    assertOwner();
    const l = l0?.dock ? l0 : { dock: true, dockState: 'closed', phase: 'ready', error: '', generating: false, popped: false, browserName: item.browserName || '', closedReason: '', shownAt: 0, dockedAt: 0, opening: 0, readyPromise: null };
    live.set(item.id, l);
    launchDock(item, l, { background });
    return l;
  }
  function launchDock(item, l, { background = false, forceHome = false } = {}) {
    if (l.dockState !== 'docked') Object.assign(l, { dockState: 'launching', phase: 'loading', error: '', popped: false, closedReason: '' });
    l.launchProxyKey = currentDockArgsKey();
    l.opening = (l.opening || 0) + 1;
    const base = siteUrl(item.site, env);
    const targetUrl = resolveDockTargetUrl(item, forceHome);
    if (forceHome && item.url !== base) { item.url = base; persist(); }
    emit();
    const slotInfo = slotOfId(item.id);
    const p = (async () => {
      await ensureDockProfileCookies(item);
      let siteOrigin = '';
      try { siteOrigin = new URL(base).origin; } catch {}
      return dockApi().open(item.id, {
        identity: item.identity || 'main',
        url: targetUrl,
        siteOrigin,
        browserKey: item.browser || '',
        browserExe: item.browserExe || '',
        css: slotInfo?.bounds || null,
        zoom: zoomOf(),
        background: background && !isShownAnywhere(item.id),
      });
    })().then(r => {
      l.opening--;
      if (live.get(item.id) !== l) { if (!live.has(item.id)) dockApi().close(item.id); return; }
      Object.assign(l, { dockState: 'docked', phase: 'ready', error: '', popped: false, closedReason: '', browserName: r.browserName, dockedAt: now() });
      if (item.browser !== r.browserKey || item.browserExe !== r.browserExe || item.browserName !== r.browserName) {
        Object.assign(item, { browser: r.browserKey, browserExe: r.browserExe, browserName: r.browserName });
        persist();
      }
      if (r.title) dockTitle(item.id, r.title, { initial: true });
      if (isShownAnywhere(item.id)) {
        const take = hubFocused() || !!r.foreground;
        applyAllBounds({ activateId: take ? item.id : null });
        if (take) refocusDock(item.id);
      } else if (automated.has(item.id)) {
        dockApi().placeOffscreen?.(item.id);
      }
      emit();
    }, e => {
      l.opening--;
      if (live.get(item.id) !== l || l.opening > 0) return;
      logger.warn('[web-sessions] 浏览器没能打开网页：', item.id, e.message);
      if (l.dockState === 'docked') { setNotice(l, '没能打开新的浏览器窗口：' + e.message, true); return; }
      Object.assign(l, { dockState: 'failed', phase: 'error', error: '没能用浏览器打开网页：' + e.message });
      emit();
      throw e;
    });
    l.readyPromise = p.catch(() => {});
    return p;
  }
  function dockClosed(id, { reason = 'window' } = {}) {
    const l = live.get(id);
    if (!l?.dock || l.dockState !== 'docked') return;
    Object.assign(l, { dockState: 'closed', phase: 'ready', popped: false, closedReason: reason });
    emit();
  }
  function dockUrl(id, url) {
    const item = find(id);
    if (!item || !url) return;
    remember(item, url);
  }
  function dockTitle(id, raw, { initial = false } = {}) {
    const item = find(id);
    if (!item) return;
    const t = cleanTitle(raw, SITES[item.site]);
    if (t && t !== item.title) {
      const prevTitle = item.title;
      item.title = t;
      const l = live.get(id);
      const watching = isShownAnywhere(id) && hubFocused();
      const auto = automated.has(id);
      const settled = l?.dockedAt && (now() - l.dockedAt > 2500);
      if (!initial && settled && !watching && !auto && prevTitle !== t) {
        item.unread = true;
        item.lastCompletedAt = now();
        persist();
        emit({ completed: { id, title: publicItem(item).displayTitle, siteName: SITES[item.site].name, notify: true } });
        return;
      }
      persist();
      emit();
    }
  }

  function syncAttachments(opts = {}) {
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    if (attachedTo && attachedTo !== win && !attachedTo.isDestroyed()) {
      for (const l of live.values()) if (!l.dock) attachedTo.contentView.removeChildView(l.view);
    }
    attachedTo = win;
    for (const [otherId, l] of live) {
      const shown = isShownAnywhere(otherId);
      if (l.dock) {
        if (!shown) dockApi()?.hide(otherId, { keepOffscreen: automated.has(otherId) });
        continue;
      }
      if (!win.contentView.children.includes(l.view)) win.contentView.addChildView(l.view);
      l.view.setVisible(shown);
    }
    applyAllBounds(opts);
  }
  function detachSlot(slotName = '') {
    if (!slotName || slotName === 'all') {
      for (const s of slots.values()) s.id = null;
    } else {
      const s = slots.get(normalizeSlot(slotName));
      if (s) s.id = null;
    }
    syncAttachments();
  }
  function applyAllBounds({ activateId = null, nudgeId = null } = {}) {
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    const zoom = win.webContents?.getZoomFactor ? win.webContents.getZoomFactor() : 1;
    const [width, height] = win.getContentSize ? win.getContentSize() : [1400, 900];
    for (const s of slots.values()) {
      if (!s.id || !s.bounds || !s.visible) continue;
      const l = live.get(s.id);
      if (!l) continue;
      if (l.dock) {
        if (l.dockState === 'docked' && !l.popped) {
          dockApi()?.place(s.id, s.bounds, { show: true, activate: activateId === s.id, nudge: nudgeId === s.id, zoom });
        }
        continue;
      }
      const v = s.bounds;
      const x = Math.min(width, Math.max(0, Math.round(v.x * zoom)));
      const y = Math.min(height, Math.max(0, Math.round(v.y * zoom)));
      l.view.setBounds({
        x, y,
        width: Math.max(0, Math.min(width - x, Math.round(v.width * zoom))),
        height: Math.max(0, Math.min(height - y, Math.round(v.height * zoom))),
      });
    }
  }
  const validRect = r => r && ['x', 'y', 'width', 'height'].every(k => Number.isFinite(r[k])) && r.width >= 1 && r.height >= 1;

  function create({ site, identity = 'main', engine = '', roundtableId = '' } = {}) {
    if (!SITES[site]) throw new Error('不支持这个网站');
    assertOwner();
    const idKey = IDENTITIES[identity] ? identity : 'main';
    const t = now();
    const explicitEngine = engine === 'embed' ? 'embed' : (engine === 'dock' && dockAvailable ? 'dock' : '');
    const item = {
      id: 'web-' + crypto.randomUUID().slice(0, 12),
      site,
      identity: idKey,
      roundtableId: String(roundtableId || ''),
      title: '',
      customTitle: '',
      url: siteUrl(site, env),
      createdAt: t,
      lastActiveAt: t,
      lastCompletedAt: 0,
      unread: false,
      ...(explicitEngine ? { engine: explicitEngine } : {}),
    };
    items.unshift(item);
    persist();
    emit();
    return publicItem(item);
  }
  function setDockPreference({ enabled, id = '' } = {}) {
    if (!dockAvailable) throw new Error('当前环境未启用系统浏览器停靠');
    assertOwner();
    const on = !!enabled;
    if (id) {
      const item = find(id);
      if (!item) throw new Error('这个网页会话已不存在');
      const prevSlot = slotOfId(id);
      if (live.has(id)) suspend(id, 'switch-engine');
      item.engine = on ? 'dock' : 'embed';
      persist();
      if (prevSlot?.bounds) {
        return show({ id, slot: prevSlot.name, bounds: prevSlot.bounds });
      }
      emit();
      return state();
    }
    settings.dockEnabled = on;
    persist();
    emit();
    return state();
  }
  function setRoundtable(id, roundtableId = '') {
    const item = find(id);
    if (!item) return state();
    item.roundtableId = String(roundtableId || '');
    persist();
    emit();
    return state();
  }
  function show({ id, bounds, slot = 'primary' } = {}) {
    const item = find(id);
    if (!item) throw new Error('这个网页会话已不存在');
    if (bounds !== undefined && !validRect(bounds)) throw new Error('网页区域尚未准备好，请重新打开');
    const slotKey = normalizeSlot(slot);
    const otherKey = slotKey === 'primary' ? 'secondary' : 'primary';
    if (slots.get(otherKey).id === id) slots.get(otherKey).id = null;
    const targetSlot = slots.get(slotKey);
    targetSlot.id = id;
    targetSlot.visible = true;
    if (bounds) targetSlot.bounds = bounds;
    const l = wake(item);
    item.lastActiveAt = now();
    if (item.unread) { item.unread = false; persist(); }
    if (l.dock) {
      l.shownAt = now();
      syncAttachments({ activateId: id });
      if (l.dockState === 'docked' && !l.popped) refocusDock(id);
      if (l.popped) dockApi()?.activate(id);
    } else {
      syncAttachments();
      l.view.webContents.focus();
    }
    ensureTimer();
    emit();
    return state();
  }
  function setBounds(bounds, slot = 'primary') {
    if (validRect(bounds)) {
      slots.get(normalizeSlot(slot)).bounds = bounds;
      applyAllBounds();
    }
    return { ok: true };
  }
  function setVisible(value, slot = 'primary') {
    const s = slots.get(normalizeSlot(slot));
    s.visible = !!value;
    syncAttachments();
    return { ok: true, visible: s.visible };
  }
  function hide(slot = '') {
    detachSlot(slot);
    emit();
    return state();
  }
  function suspend(id, reason = 'manual') {
    const l = live.get(id);
    if (!l) return state();
    for (const s of slots.values()) if (s.id === id) s.id = null;
    if (l.dock) {
      clearTimeout(l.noticeTimer);
      dockApi()?.close(id);
      live.delete(id);
      emit();
      return state();
    }
    if (l.handoff) { const item = find(id); if (item) login.cancel(item.identity || 'main', '这个网页已休眠或关闭'); }
    clearTimeout(l.noticeTimer);
    if (attachedTo && !attachedTo.isDestroyed()) attachedTo.contentView.removeChildView(l.view);
    if (!l.view.webContents.isDestroyed()) l.view.webContents.close({ waitForBeforeUnload: false });
    live.delete(id);
    emit();
    return state();
  }
  function close(id) {
    assertOwner();
    suspend(id, 'close');
    items = items.filter(i => i.id !== id);
    persist();
    emit();
    return state();
  }
  function rename(id, title) {
    assertOwner();
    const item = find(id);
    if (!item) throw new Error('这个网页会话已不存在');
    item.customTitle = String(title || '').trim().slice(0, 80);
    persist(); emit();
    return state();
  }
  function navigate(id, action) {
    const item = find(id), l = live.get(id);
    if (!item) throw new Error('这个网页会话已不存在');
    if (engineOf(item) === 'dock') return navigateDock(item, l, action);
    const targetUrl = siteUrl(item.site, env);
    const current = !item.url || destinationError(item.site, targetUrl, item.url) ? targetUrl : item.url;
    if (action === 'external') { void shell.openExternal(current); return state(); }
    if (!l) return state();
    const wc = l.view.webContents;
    if (action === 'back' && wc.navigationHistory?.canGoBack()) wc.navigationHistory.goBack();
    else if (action === 'forward' && wc.navigationHistory?.canGoForward()) wc.navigationHistory.goForward();
    else if (action === 'reload') {
      const liveUrl = wc.getURL();
      l.phase = 'loading'; l.error = '';
      if (!liveUrl || destinationError(item.site, targetUrl, liveUrl)) void (l.load ? l.load(current) : wc.loadURL(current).catch(() => {}));
      else wc.reload();
    } else if (action === 'home') {
      l.phase = 'loading'; l.error = '';
      void (l.load ? l.load(targetUrl) : wc.loadURL(targetUrl).catch(() => {}));
    }
    emit();
    return state();
  }
  async function navigateDock(item, l, action) {
    const id = item.id, alive = !!l?.dock && l.dockState === 'docked';
    const base = siteUrl(item.site, env);
    const current = resolveDockTargetUrl(item, false);
    if (action === 'external') { void shell.openExternal(current || base); return state(); }
    if (action === 'home') {
      assertOwner();
      const cur = l?.dock ? l : { dock: true, dockState: 'closed', phase: 'ready', error: '', generating: false, popped: false, browserName: item.browserName || '', closedReason: '', shownAt: now(), dockedAt: 0, opening: 0, readyPromise: null };
      live.set(item.id, cur);
      if (cur.dockState !== 'launching') void launchDock(item, cur, { forceHome: true });
      cur.shownAt = now();
      return state();
    }
    if (action === 'reopen' || (action === 'reload' && !alive)) {
      const cur = l?.dock ? l : wakeDock(item);
      if (cur === l && l.dockState !== 'launching') { assertOwner(); void launchDock(item, l, { forceHome: false }); }
      cur.shownAt = now();
      return state();
    }
    if (!alive) return state();
    if (action === 'back' || action === 'forward' || action === 'reload') dockApi().appCommand(id, action === 'reload' ? 'refresh' : action);
    else if (action === 'popout') { if (!l.popped && await dockApi().popOut(id)) l.popped = true; }
    else if (action === 'popin') {
      const s = slotOfId(id);
      if (l.popped && await dockApi().popIn(id, s?.bounds || null, zoomOf())) {
        l.popped = false;
        if (isShownAnywhere(id)) applyAllBounds({ activateId: id });
      }
    } else if (action === 'focus') dockApi().activate(id);
    else if (action === 'realign') applyAllBounds({ activateId: id, nudgeId: id });
    emit();
    return state();
  }

  async function pageFor(id, { fresh = false, url = '' } = {}, beforeSend) {
    const item = find(id);
    if (!item) throw new Error('这个网页会话已不存在');
    if (engineOf(item) === 'dock') {
      if (!dockApi()?.cdpPageFor) throw new Error(`这个 ${SITES[item.site].name} 网页在真浏览器里打开，暂未启用圆桌通道。`);
      const l = wakeDock(item, { background: !isShownAnywhere(id) });
      ensureTimer();
      item.lastActiveAt = now();
      emit();
      const t0 = Date.now();
      while (l.dockState === 'launching' && Date.now() - t0 < 45000) {
        await new Promise(r => setTimeout(r, 250));
      }
      if (l.dockState === 'failed') throw new Error(l.error || '真浏览器未能打开网页');
      if (!isShownAnywhere(id)) dockApi().placeOffscreen?.(id);
      const wc = await dockApi().cdpPageFor(id, { siteUrl: siteUrl(item.site, env) });
      try {
        const target = fresh ? siteUrl(item.site, env) : url && sameOrigin(url, item.site) && url !== wc.getURL() ? url : '';
        if (target) {
          await wc.loadURL(target);
          await new Promise(r => setTimeout(r, 1200));
        }
        return { wc, item };
      } catch (e) {
        wc.release?.();
        throw e;
      }
    }
    const home = siteUrl(item.site, env);
    const expected = fresh ? home : url || item.url || home;
    const l = wake(item);
    mount(id, l);
    ensureTimer();
    item.lastActiveAt = now();
    emit();
    const wc = l.view.webContents;
    // Once the original page returns, never navigate it again. A draft may now be present.
    const restored = () => {
      const actual = new URL(wc.getURL()), wanted = new URL(expected);
      if (!sameOrigin(actual.href,item.site) || actual.origin !== wanted.origin ||
          actual.pathname !== wanted.pathname || actual.search !== wanted.search || actual.hash !== wanted.hash)
        throw new Error('放行后网页对话已变化，未发送。请打开原网页核对。');
      return {wc, item, restoredUrl:actual.origin + actual.pathname};
    };
    if (await settle(l, wc, beforeSend)) return restored();
    if (beforeSend?.cancelled()) throw new Error('已停止');
    const target = fresh ? siteUrl(item.site, env) : url && sameOrigin(url, item.site) && url !== wc.getURL() ? url : '';
    if (target) {
      await wc.loadURL(target).catch(e => {
        if (e.code === 'ERR_ABORTED' || e.errno === -3) return;
        throw new Error(loadError(siteUrl(item.site, env), e.code ?? e.errno, e.message) || `网页未能打开：${e.message}`);
      });
      if (await settle(l, wc, beforeSend)) return restored();
    }
    return { wc, item };
  }
  async function settle(l, wc, beforeSend) {
    const t0 = Date.now();
    let deadline = 0;
    for (;;) {
      if (beforeSend?.cancelled()) throw new Error('已停止');
      if (wc.isDestroyed()) throw new Error('网页已关闭');
      const url = wc.getURL();
      const blocked = beforeSend && isProxyWarning(url);
      if (blocked && !deadline) {
        deadline = Date.now() + 180000;
        beforeSend.onWait();
        continue;
      }
      if (deadline && Date.now() >= deadline)
        throw new Error('公司网络拦截后等了 3 分钟，原网页仍未恢复，本轮未发送。请打开原网页核对。');
      if (!blocked) {
        if (l.phase === 'error') throw new Error(l.error || '网页未能打开');
        if (url && url !== 'about:blank' && !wc.isLoading() && (!deadline || l.phase === 'ready')) return !!deadline;
      }
      if (!deadline && Date.now() - t0 > 60000) throw new Error('网页 60 秒内没有打开完成，请点开原网页查看网络或登录');
      // Observe the existing top-level navigation only. Never reload, click or change routes.
      await new Promise(r => setTimeout(r, deadline ? 1500 : 300));
    }
  }
  function mount(id, l) {
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    if (attachedTo && attachedTo !== win && !attachedTo.isDestroyed()) {
      for (const other of live.values()) if (!other.dock) attachedTo.contentView.removeChildView(other.view);
    }
    attachedTo = win;
    if (!win.contentView.children.includes(l.view)) win.contentView.addChildView(l.view);
    if (isShownAnywhere(id)) return;
    const [width, height] = win.getContentSize ? win.getContentSize() : [1200, 800];
    l.view.setVisible(false);
    l.view.setBounds({ x: 0, y: 0, width: Math.max(1024, width), height: Math.max(700, height) });
  }
  function sameOrigin(url, site) { try { return new URL(url).origin === new URL(siteUrl(site, env)).origin; } catch { return false; } }
  function setAutomation(id, on) {
    if (on) automated.add(id);
    else {
      automated.delete(id);
      const l = live.get(id);
      if (l?.dock && !isShownAnywhere(id)) dockApi()?.hide(id);
    }
  }
  function markRead(id) { const item = find(id); if (item?.unread) { item.unread = false; persist(); emit(); } return state(); }

  async function poll() {
    const t = now();
    const idleMs = Number(getIdleMs()) || IDLE_MS;
    const bgProbeMs = Number(getBackgroundProbeMs()) || 0;
    const probeBg = !bgProbeMs || t - lastBackgroundProbeAt >= bgProbeMs;
    if (probeBg) lastBackgroundProbeAt = t;
    const win = getWindow();
    const focused = !!win && !win.isDestroyed() && win.isFocused();
    for (const [id, l] of [...live]) {
      const item = find(id);
      if (!item) { suspend(id, 'close'); continue; }
      const foreground = isShownAnywhere(id);
      const inSlot = slots.get('primary').id === id || slots.get('secondary').id === id;
      const shownId = inSlot ? id : primaryShownId();
      if (l.dock) {
        if ((foreground && focused) || l.popped || automated.has(id)) item.lastActiveAt = t;
        else if (id !== shownId && !automated.has(id) && l.dockState !== 'launching' && t - (item.lastActiveAt || 0) > idleMs) suspend(id, 'idle');
        continue;
      }
      const wc = l.view.webContents;
      if (wc.isDestroyed()) { live.delete(id); emit(); continue; }
      const slow = bgProbeMs > 0 && !foreground && !l.generating && !automated.has(id) && t - (l.probedAt || 0) < bgProbeMs;
      const probe = l.phase !== 'error' && !slow ? (l.probedAt = t, await wc.executeJavaScript(PROBE, false).catch(() => null)) : null;
      if (probe) {
        const wasRequired = l.verificationRequired;
        if (probe.challenge) {
          if (l.challengeSince === null) l.challengeSince = t;
        } else if (l.phase === 'ready' && probe.url && probe.url !== 'about:blank') {
          l.challengeSince = null;
        }
        l.verificationRequired = l.challengeSince !== null && t - l.challengeSince >= VERIFICATION_WAIT_MS;
        if (wasRequired !== l.verificationRequired) emit();
        if (probe.generating) { l.runStreak++; l.stopStreak = 0; } else { l.stopStreak++; l.runStreak = 0; }
        if (probe.generating && !l.generating) l.probedAt = 0;
        if (!l.generating && l.runStreak >= 2) { l.generating = true; item.lastActiveAt = t; emit(); }
        else if (l.generating && l.stopStreak >= 2) {
          l.generating = false;
          item.lastCompletedAt = t; item.lastActiveAt = t;
          const watching = foreground && focused, auto = automated.has(id);
          if (!watching && !auto) item.unread = true;
          persist();
          emit({ completed: { id, title: publicItem(item).displayTitle, siteName: SITES[item.site].name, notify: !watching && !auto } });
        }
        if (l.generating || (foreground && focused)) item.lastActiveAt = t;
      }
      if (automated.has(id)) item.lastActiveAt = t;
      if (id !== shownId && !l.generating && !automated.has(id) && t - (item.lastActiveAt || 0) > idleMs) suspend(id, 'idle');
    }
    if (!live.size) { clearInterval(timer); timer = null; }
  }
  function ensureTimer() {
    if (timer || disposed) return;
    timer = setInterval(() => { void poll().catch(e => logger.warn('[web-sessions] 状态巡检失败：', e.message)); }, POLL_MS);
    timer.unref?.();
  }
  function dispose() {
    disposed = true;
    login.dispose();
    if (owned) { try { const o = JSON.parse(fs.readFileSync(ownerFile, 'utf8')); if (o?.pid === process.pid) fs.unlinkSync(ownerFile); } catch {} }
    clearInterval(timer); timer = null;
    for (const id of [...live.keys()]) suspend(id, 'close');
    dock?.dispose();
  }
  function list() {
    const sid = primaryShownId();
    const l = sid && live.get(sid);
    const win = getWindow();
    reloadItems();
    const s = sid && slotOfId(sid);
    if (l?.dock) return state({ view: { dock: true, dockState: l.dockState, popped: l.popped, bounds: s?.bounds || null } });
    const attached = !!(l && win && !win.isDestroyed() && win.contentView.children.includes(l.view) && l.view.getVisible());
    return state({ view: l ? { bounds: l.view.getBounds(), attached } : null });
  }
  async function dockInfo(id) {
    const item = find(id || primaryShownId());
    if (!item || engineOf(item) !== 'dock' || !dock) return { ok: true, info: null };
    return { ok: true, info: await dock.info(item.id), logFile: dock.logFile(), profileRoot: dock.profileRoot() };
  }
  return { list, create, setDockPreference, setRoundtable, show, setBounds, setVisible, hide, suspend: id => suspend(id), close, rename, navigate, markRead, dispose, state, pageFor, setAutomation, dockInfo, refreshProxy };
}

function registerWebSessionsIpc(ipcMain, { web, getWindow }) {
  const trusted = event => { const win = getWindow(); return !!win && !win.isDestroyed() && event.sender === win.webContents; };
  const handlers = {
    'web-sessions:list': () => web.list(),
    'web-sessions:create': r => web.create(r),
    'web-sessions:set-dock': r => web.setDockPreference(r),
    'web-sessions:show': r => web.show(r),
    'web-sessions:bounds': r => web.setBounds(r?.bounds, r?.slot),
    'web-sessions:visible': r => web.setVisible(r?.visible, r?.slot),
    'web-sessions:hide': r => web.hide(r?.slot),
    'web-sessions:suspend': r => web.suspend(r?.id),
    'web-sessions:close': r => web.close(r?.id),
    'web-sessions:rename': r => web.rename(r?.id, r?.title),
    'web-sessions:navigate': r => web.navigate(r?.id, r?.action),
    'web-sessions:mark-read': r => web.markRead(r?.id),
    'web-sessions:dock-info': r => web.dockInfo(r?.id),
  };
  for (const [channel, fn] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (event, request) => {
      if (!trusted(event)) return { ok: false, error: '无权操作网页会话' };
      try { return await fn(request || {}); } catch (e) { return { ok: false, error: e.message }; }
    });
  }
}

module.exports = { createWebSessions, registerWebSessionsIpc, SITES, IDENTITIES, SHARED_PARTITION, SHARED_ALT_PARTITION, cleanTitle, browserUserAgent, userAgentOverride, CHROME_SHIM, PROBE, dockSites };
