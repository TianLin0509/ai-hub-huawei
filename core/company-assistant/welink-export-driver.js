'use strict';
// WeLink 客户端单个会话导出的界面驱动（2026-12-24 公司真机走通）：调起同目录的 welink-export-driver.ps1（无窗口），
// 在左侧会话列表里按工号找到这个人 → 聊天记录 → 高级搜索 → 导出 → TXT、日期从年初到今天 → 选文件夹（Hub 自己的临时目录）。
// 全程后台：截 WeLink 自己的窗口认字，向它投递点击消息；不抢焦点、不动鼠标、不写剪贴板、不往 WeLink 里打字，锁屏时也能用。
// 用户优先：没锁屏时键鼠闲置满 3 分钟才开始；每一步前复核，有人动键鼠或解锁就立刻停（stop）。
// 有未读消息的会话跳过，不替用户标已读。细则见 welink-export-driver.ps1 开头。
// 只在本机运行；脚本输出只有步骤名和结果，不含会话内容。
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

// PowerShell 读不了 app.asar 里的文件：打包时解压到 app.asar.unpacked（package.json 的 asarUnpack）。
const SCRIPT = path.join(__dirname, 'welink-export-driver.ps1').replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
// 按工号直接打开聊天的链接，后面接工号；只交给本机的 WeLink，不发网络请求。换掉域名 WeLink 就不认，公开版带它已由产品负责人批准（2026-12-24）。
const CHAT_LINK = 'welink://works.huawei.com?uri=ui://welink.im/ChatActivity?account=';
// 按群号打开群，后面接群号；只交给本机的 WeLink，不发网络请求。换掉域名 WeLink 就不认，公开版带它已由产品负责人批准（2026-12-25）。
const GROUP_LINK = 'welink://works.huawei.com?uri=ui://welink.im/ChatActivity?groupId=';
const SCAN_MS = 960000; // 上千个会话翻一遍要五六分钟
const TIMEOUT_MS = 420000; // 会话很多时翻完整个列表要三四分钟
const ymd = at => new Date(at + 8 * 3600000).toISOString().slice(0, 10);

// 接力只打开聊天。注册表命令只提取带引号的可执行文件路径，绝不执行其余参数。
function registryValue(key, ...args) {
  try {
    const out = execFileSync('reg.exe', ['query', key, ...args], { windowsHide: true, timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] });
    let line;
    try { line = new TextDecoder('utf-8', { fatal: true }).decode(out); }
    catch { line = new TextDecoder('gbk', { fatal: true }).decode(out); } // 中文 Windows 的 reg.exe 常用本地代码页
    return line.match(/\sREG_(?:EXPAND_)?SZ\s+([^\r\n]+)/i)?.[1].trim() || '';
  } catch { return ''; }
}
let cachedExe = '';
function resolveExe() {
  if (cachedExe && fs.existsSync(cachedExe)) return cachedExe;
  for (const root of ['HKCU', 'HKLM']) {
    const cmd = registryValue(root + '\\Software\\Classes\\welink\\shell\\open\\command', '/ve');
    const exe = /^"([a-z]:\\[^"]*\\WeLinkPC\.exe)"/i.exec(cmd)?.[1];
    if (exe && fs.existsSync(exe)) return (cachedExe = exe);
  }
  return '';
}
const profilePath = p => {
  try { return path.win32.normalize(fs.realpathSync.native(p)).replace(/\\+$/, '').toLowerCase(); }
  catch { return path.win32.normalize(p).replace(/\\+$/, '').toLowerCase(); }
};
async function openChat(conv, opts = {}) {
  const group = conv?.group === true, id = conv?.id;
  if (typeof id !== 'string' || !(group ? /^\d{5,20}$/ : /^[A-Za-z]{0,4}\d{4,12}$/).test(id))
    return { ok: false, reason: 'bad-id', why: group ? '群号格式不对' : '工号格式不对' };
  const failed = { ok: false, reason: 'start-failed', why: '未能唤起 WeLink 窗口' };
  try {
    const app = opts.appData ?? process.env.APPDATA;
    const real = opts.realAppData ?? (opts.checkProfile ? '' :
      registryValue('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders', '/v', 'AppData'));
    const same = opts.checkProfile ? opts.checkProfile(app, real) : app && real && profilePath(app) === profilePath(real);
    if (!same) return { ok: false, reason: 'other-profile', why: '隔离环境下不拉起真实 WeLink' };
    const exe = (opts.resolveExe || resolveExe)();
    if (!exe) return { ok: false, reason: 'no-exe', why: '未找到本机 WeLink 桌面端，请先安装并打开 WeLink' };
    const child = (opts.spawnImpl || spawn)(exe, [(group ? GROUP_LINK : CHAT_LINK) + id],
      { windowsHide: true, detached: true, stdio: 'ignore' });
    // Windows 上路径刚失效时 spawn 也可能异步报错。
    const ok = { ok: true, pid: child.pid || 0 };
    if (!child.once) { child.unref(); return ok; }
    return await new Promise(resolve => {
      child.once('error', () => resolve(failed));
      child.once('spawn', () => resolve(ok));
      child.unref();
      if (child.pid) resolve(ok);
    });
  } catch { return failed; }
}

// 停下的原因 → 人话。没列出的走通用说法
const WHY = { covered: 'WeLink 被完全挡住或最小化了，请让它露出一点', popped: 'WeLink 自己弹到了最前面，已先停下免得误打字，请点一下别的窗口再继续', 'no-ocr': '这台电脑没有中文文字识别组件（Windows 设置 → 时间和语言 → 语言 → 中文 → 可选功能里装「光学字符识别」）', 'no-window': 'WeLink 主窗口没开着（可能收进了托盘），请打开它', 'not-running': 'WeLink 没在运行，请先打开并登录', 'other-window': 'WeLink 还开着「聊天记录」或别的弹窗，请关掉它', blank: 'WeLink 窗口里没有画面，请打开主窗口', 'no-nav': '没认出 WeLink 的界面，请打开主窗口', user: '你回来了，先停下，等你再离开一会儿继续', busy: '等你离开电脑一会儿再继续' };
// 只信任驱动约定的枚举和几何量。错误文本、标题、路径及 stderr 一律不透传。
const STEPS = new Set('begin window nav link front quiet find open history export date confirm folder writing file done scan list'.split(' '));
const REASONS = new Set(('aborted args blank busy calendar calendar-end covered cut date-mismatch en-ui error failed folder-controls folder-open folder-text folder-title locked moved no-advanced no-calendar no-confirm no-date no-export-dialog no-export-icon no-file no-folder-dialog no-history-window no-icon no-link no-list no-nav no-ocr no-result no-scrollbar no-window not-in-list not-ready not-running ocr other-window popped post-failed scale spawn timeout typing unread user window window-changed worker wrong-chat').split(' '));
const STRUCTURE = new Set(['no-icon', 'no-advanced', 'no-export-icon', 'no-export-dialog']);
const WARM_KEY = /^-?\d{1,20}:\d{1,5}:\d{1,5}:\d{1,4}$/;
const STOPPING = '正在停止上一轮，请稍候…';

function environment(e) {
  const env = {};
  if (!e) return env;
  for (const k of ['wlVer', 'winVer']) if (typeof e[k] === 'string' && /^\d{1,5}(?:\.\d{1,5}){1,3}$/.test(e[k])) env[k] = e[k];
  for (const k of ['dpiMain', 'dpiHist', 'u', 'rxU', 'panelX', 'toolbarN', 'covered']) {
    if (Number.isFinite(e[k]) && e[k] >= 0 && e[k] <= 10000) env[k] = e[k];
  }
  if (typeof e.winWH === 'string' && /^\d{1,5}[x×]\d{1,5}$/.test(e.winWH)) env.winWH = e.winWH;
  if (typeof e.ocrLang === 'string' && /^zh(?:-Han[st])?(?:-(?:CN|HK|TW|MO|SG))?$/i.test(e.ocrLang)) env.ocrLang = e.ocrLang;
  return env;
}
function failureText(r) {
  const env = environment(r.env), code = REASONS.has(r.reason) ? r.reason : 'failed';
  const step = STEPS.has(r.step) ? r.step : 'driver';
  const tag = [step + '/' + code, env.wlVer, env.u ? 'u' + env.u : ''].filter(Boolean).join(' · ');
  let why;
  if (code === 'en-ui') why = '请将 WeLink 界面语言切换成简体中文后重试';
  else if (code === 'no-ocr') why = WHY[code];
  else if (code === 'no-scrollbar') why = '没能读完整份会话列表，请调整 WeLink 窗口大小后重试';
  else if (code === 'spawn') why = '未能启动 PowerShell，请检查系统权限';
  else if (r.category === 'policy') why = '系统策略阻止了 PowerShell 脚本，请联系管理员';
  else if (r.category === 'permission') why = 'PowerShell 没有执行权限，请联系管理员';
  else if (code === 'no-result') why = 'PowerShell 已退出，无法确认导出结果';
  else if (r.noReplay || r.ambiguous || code === 'worker' || code === 'timeout') why = '导出中断，无法确认结果，已停止自动重试';
  else if (env.covered === 1 && code !== 'covered') return WHY.covered + '（' + tag + '）';
  else if (code === 'post-failed') why = 'WeLink 没收到操作，请检查窗口是否可用';
  else if (code === 'window-changed') why = '窗口大小或缩放已变化，请等窗口稳定后重试';
  else if (STRUCTURE.has(code)) why = '没能识别 WeLink 的导出界面，请检查窗口和版本';
  else return WHY[code] || '';
  return why + '。也可以手动导出 TXT 再导入（' + tag + '）';
}
function ownPids() {
  const pids = new Set([process.pid]);
  if (process.type === 'browser') try {
    for (const m of require('electron').app.getAppMetrics()) if (Number.isInteger(m.pid) && m.pid > 0) pids.add(m.pid);
  } catch { /* 启动阶段只认主进程 */ }
  return [...pids].join(',');
}

// 删临时目录：导出的文件可能正被占用，删不掉隔几秒再试；仍删不掉的由 sweep 在下次开始导出、下次打开 Hub 时收走
const drop = (dir, waits = [2000, 15000, 60000]) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { if (waits.length) setTimeout(drop, waits[0], dir, waits.slice(1)).unref?.(); } };
// 正在用的目录不扫：里面有请驱动收尾的停止标记，由那一次自己删
const active = new Set();
const sweep = root => { let list = []; try { list = fs.readdirSync(root); } catch { return; } for (const n of list) if (n.startsWith('x-') && !active.has(path.join(root, n))) drop(path.join(root, n), []); };
const PS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', SCRIPT];

// kill 返回或管道关闭都不代表进程已退出。收尾期间同一个应用的其他入口也不能起新驱动。
const draining = new Map();
function waitExit(p) {
  if (p.exitCode != null || p.signalCode != null) return Promise.resolve();
  if (draining.has(p)) return draining.get(p);
  const done = new Promise(resolve => {
    const release = () => { p.off('exit', release); p.off('close', release); draining.delete(p); resolve(); };
    p.once('exit', release); p.once('close', release);
  });
  draining.set(p, done); return done;
}
function terminate(p) {
  if (p.exitCode == null && p.signalCode == null) try { p.kill(); } catch { /* 保持占用直到 exit/close */ }
}

// 每一批独享一个子进程。只在未下发本单时回退；一旦写过管道，断链也不能重放点击。
function createWorker() {
  let child = null, busy = false, disabled = false, idle = null, cancel = null, disconnect = null;
  function close(onStopping) {
    clearTimeout(idle);
    if (cancel) { cancel(); return; }
    const p = child; child = null;
    if (p) {
      const done = waitExit(p);
      const guard = setTimeout(() => {
        terminate(p);
        if (draining.has(p)) onStopping?.();
      }, 1000);
      guard.unref?.();
      try { p.stdin.end('quit\n'); } catch { terminate(p); }
      return done.then(() => clearTimeout(guard));
    }
  }
  function start(spawnImpl, signal, onStopping) {
    return new Promise(resolve => {
      let p;
      try { p = spawnImpl('powershell.exe', [...PS_ARGS, '-Worker'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch { disabled = true; return resolve(null); }
      child = p;
      let ready = false, text = '';
      const retire = () => {
        if (p !== child) return;
        child = null; disabled = true;
        if (!ready) { ready = true; detach(); resolve(null); }
      };
      const broken = () => {
        if (p !== child) return;
        if (disconnect) return disconnect();
        disabled = true;
        if (!ready) {
          ready = true; detach(); child = null;
          const done = waitExit(p);
          terminate(p);
          if (draining.has(p) && signal?.aborted) onStopping?.();
          done.then(() => resolve(null));
        } else close();
      };
      const hello = d => {
        text = (text + d).slice(-1024);
        if (!ready && /^WLREADY\r?\n/m.test(text)) { ready = true; detach(); resolve(p); }
      };
      const timer = setTimeout(broken, 15000); timer.unref?.();
      function detach() { clearTimeout(timer); cancel = null; p.stdout.off('data', hello); signal?.removeEventListener('abort', broken); }
      cancel = broken; signal?.addEventListener('abort', broken, { once: true });
      p.on('error', () => p.pid ? broken() : retire()); p.once('exit', retire); p.once('close', retire);
      p.stdin.on('error', broken); p.stdout.on('error', broken); p.stdout.on('end', broken); p.stderr.on('data', () => {});
      p.stdout.on('data', hello);
      if (signal?.aborted) broken();
    });
  }
  return {
    close,
    async run(conv, opts) {
      if (busy || opts.signal?.aborted) return { ok: false, stop: true, reason: 'busy' };
      busy = true; clearTimeout(idle);
      try {
        const p = disabled ? null : child || await start(opts.spawnImpl || spawn, opts.signal, opts.onStopping);
        if (opts.signal?.aborted) { await close(); return { ok: false, stop: true, reason: 'aborted' }; }
        if (!p || p !== child || !p.stdin.writable || p.exitCode != null) {
          disabled = true; await close();
          if (draining.size) await Promise.all(draining.values());
          return await driveOnce(conv, opts);
        }
        const result = await driveOnce(conv, opts, p, (fn, lost) => { cancel = fn; disconnect = lost; });
        cancel = disconnect = null;
        if (!result.ok || opts.signal?.aborted) {
          if (opts.signal?.aborted) disabled = false;
          else if (['no-result', 'spawn', 'worker'].includes(result.reason)) disabled = true;
          await close(opts.signal?.aborted ? opts.onStopping : null);
        } else { idle = setTimeout(close, 15000); idle.unref?.(); }
        return result;
      } catch (e) { cancel = disconnect = null; await close(); throw e; }
      finally { busy = false; }
    }
  };
}

// conv.link：调用方确认过这个人没有未读，按工号直接打开（公开版没有这条链接）；否则在列表里找，看得到有未读就跳过。
// who：不导出，只翻一遍列表看这些人（[{ id, name, uniqueName }]）里谁有未读，返回 { ok, seen: [看到的序号], red: [有未读的序号] }。
// list：不要名单，把列表里带工号的私聊都读出来，返回 { ok, people: [{ digits, name, at, red }], cut: [名字太长、工号看不全的] }（welink-cli 取不到时用）；conv.at 是上次看到的位置；max：读够这么多位就停，不翻到底。
// attended：本人刚点了「看全年」、人就在电脑前：不看键鼠，只在他正用着 WeLink 时停。
// visible：本人看着它做，窗口都留在原位露着；raise：刚开始或刚点继续，先把 WeLink 露出来。onStep(步骤名)：做到哪一步了。onAt({x,y,width,height})：WeLink 主窗口在哪（物理像素）。
// log：每次把步骤名、耗时和失败原因名记一行到这个文件，排查用；不含人名、账号和内容。
async function drive(conv, opts = {}) {
  if (draining.size) await Promise.all(draining.values());
  return opts.worker && !opts.who && !opts.list && !conv.group ? opts.worker.run(conv, opts) : driveOnce(conv, opts);
}
function driveOnce(conv, { who = null, list = false, max = 0, attended = false, visible = false, raise = false, selfFront = false, prevInput = 0, warmScale = 0, warmKey = '', diagnostics = {}, onStopping, onStep = null, onAt = null, signal, since, workDir = '', log = '', spawnImpl = spawn, killMs = 10000, settleMs = 500 } = {}, proc = null, onCancel = null) {
  return new Promise(resolve => {
    const t0 = Date.now(); let raw = null;
    // 导出到 Hub 自己的临时目录：不和用户自己导出的混在一起，也不会覆盖；补进档案后由调用方 cleanup
    let dir = ''; const cleanup = () => { if (dir) { active.delete(dir); drop(dir); } };
    if (signal?.aborted) return resolve({ ok: false, stop: true, why: '已停止' });
    if (conv.group && !GROUP_LINK) return resolve({ ok: false, reason: 'no-group' });
    try { const root = workDir || path.join(require('node:os').tmpdir(), 'hub-welink-export'); sweep(root); fs.mkdirSync(root, { recursive: true }); dir = fs.mkdtempSync(path.join(root, 'x-')); active.add(dir); } catch { return resolve({ ok: false, reason: 'work-dir' }); }
    const args = [...PS_ARGS, '-Since', ymd(since), '-Out', dir];
    if (conv.allChats) args.push('-AllChats');
    if (who) { args.push('-Scan'); try { fs.writeFileSync(path.join(dir, 'who.tsv'), who.map((w, i) => [i, w.id, w.name, w.uniqueName ? 1 : 0].map(v => String(v ?? '').replace(/[\t\r\n]/g, ' ')).join('\t')).join('\n')); } catch { cleanup(); return resolve({ ok: false, reason: 'work-dir' }); } }
    if (list) { args.push('-Scan', '-Roster'); if (max > 0) args.push('-Max', String(max)); }
    if (conv.at > 0) args.push('-FromAt', String(Math.round(conv.at)));
    if (attended || visible) args.push('-Attended');
    if (visible) args.push('-Visible', '-OwnPids', ownPids()); if (visible && raise) args.push('-Raise');
    if (visible && selfFront && prevInput > 0) args.push('-SelfFront', '-PrevInput', String(prevInput >>> 0));
    if (visible && !raise && !who && !list && warmScale >= 0.9 && warmScale <= 4) {
      args.push('-Warm', '-Scale', String(warmScale));
      if (WARM_KEY.test(warmKey)) args.push('-WarmKey', warmKey);
    }
    const link = conv.group ? GROUP_LINK : CHAT_LINK; if (conv.link && link) args.push('-Link', link);
    if (conv.group) args.push('-Group'); // 群按群号打开；标题上没有群号，是不是这个群由导入时按文件名里的群号核对
    if (conv.uniqueName) args.push('-ByName'); // 全名在档案里只有一位时，工号对不上也可以按全名认
    let out = '', done = false, ending = null, killTimer, exitedCode, gone = false, category = '', writing = false;
    let child; // 姓名和工号走环境变量，不出现在进程命令行里
    try { child = proc || spawnImpl('powershell.exe', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WLDRV_NAME: conv.name || '', WLDRV_ID: String(conv.id || ''), WLDRV_ALT: conv.group ? '' : String(conv.alts?.join(',') || conv.alt || '') } }); }
    catch {
      cleanup(); note(log, { at: t0, ok: false, reason: 'spawn', category: 'spawn' });
      return resolve({ ok: false, reason: 'spawn', why: failureText({ reason: 'spawn' }) });
    }
    const finish = r => { if (done) return; done = true; clearTimeout(timer); clearTimeout(killTimer); clearTimeout(settling);
      child.stderr.off('data', stderr);
      if (proc) {
        child.stdout.off('data', data); child.off('error', failed); child.off('exit', exited); child.off('close', closed);
      }
      const env = environment(raw?.env);
      if (raw?.covered === 1) env.covered = 1;
      const fields = Object.entries(env).filter(([k, v]) => !diagnostics.env || (!r.ok && diagnostics.env[k] !== v));
      const changed = fields.length ? Object.fromEntries(fields) : undefined;
      if (changed) diagnostics.env = { ...diagnostics.env, ...changed };
      const step = STEPS.has(raw?.step) ? raw.step : undefined;
      if (r.ok && r.scale && typeof raw?.warmKey === 'string' && WARM_KEY.test(raw.warmKey)) r.warmKey = raw.warmKey;
      if (!r.ok && r.reason) {
        if (['worker', 'no-result', 'timeout'].includes(r.reason)) r.noReplay = true;
        if (r.reason === 'no-result' || r.reason === 'spawn' || (r.reason === 'worker' && !raw)) {
          r.category = category || (r.reason === 'spawn' ? 'spawn' : 'exit');
          if (Number.isInteger(exitedCode)) r.exitCode = exitedCode;
        }
        Object.assign(r, { env, step });
        r.why = failureText(r) || r.why || '';
      }
      const trace = typeof raw?.trace === 'string' ? raw.trace.split(' ').filter(part => {
        if (/^(?:link=(?:no-exe|other-profile|same-name|start-failed|not-open)|group=(?:name|new|same)|opener=(?:alive|exited)|head=(?:same|changed))$/.test(part)) return true;
        if (/^(?:okN|lockMs|ocrN|txtStopMs)=\d{1,8}$/.test(part)) return true;
        const pair = /^([a-z]+)=\d{1,8}$/.exec(part);
        return pair && (STEPS.has(pair[1]) || ['end', 'locked', 'warm', 'alt', 'toolbar', 'popped'].includes(pair[1]));
      }).join(' ') : undefined;
      const timing = {};
      for (const key of ['dlgOpenMs', 'dlgCloseMs', 'txtFirstMs', 'txtReadyMs', 'expCloseMs', 'shellCalls', 'okN', 'lockMs', 'ocrN', 'txtStopMs']) {
        if (Number.isSafeInteger(raw?.[key]) && raw[key] >= 0) timing[key] = raw[key];
      }
      Object.assign(r, timing);
      note(log, { ...timing, at: t0, ms: Date.now() - t0, kind: conv.allChats ? 'history' : who || list ? 'scan' : 'one', ok: !!r.ok, stop: !!r.stop,
        reason: r.reason, step, category: r.category, exitCode: r.exitCode, env: changed,
        line: Number.isSafeInteger(raw?.line) ? raw.line : undefined, by: r.by,
        pages: Number.isSafeInteger(raw?.pages) ? raw.pages : undefined, folder: r.folder, trace });
      signal?.removeEventListener?.('abort', abort); if (r.ok) r.cleanup = cleanup; else cleanup(); resolve(r);
    };
    // 只给自己启动的进程发停止请求。超时只升级提示和尝试终止，绝不提前清 stop 或交回结果。
    const end = r => {
      if (ending || done) return;
      ending = r;
      if (gone) return finish(r);
      waitExit(child);
      const kill = () => {
        if (done || gone) return;
        terminate(child);
        if (!gone) onStopping?.();
      };
      try {
        fs.writeFileSync(path.join(dir, 'stop'), '');
        killTimer = setTimeout(kill, killMs); killTimer.unref?.();
      } catch { kill(); }
    };
    const abort = () => end({ ok: false, stop: true, why: '已停止' });
    const timedOut = () => end({ ok: false, reason: 'timeout' });
    let timer = setTimeout(timedOut, who || list ? SCAN_MS : TIMEOUT_MS);
    timer.unref?.();
    signal?.addEventListener?.('abort', abort, { once: true });
    let rest = ''; const steps = d => { const l = (rest + d).split(/\r?\n/); rest = l.pop().slice(-200); for (const x of l) try {
      const at = /^WLAT=(-?\d+),(-?\d+),(\d+),(\d+)$/.exec(x); if (at) onAt?.({ x: +at[1], y: +at[2], width: +at[3], height: +at[4] });
      if (x.startsWith('WLSTEP=') && STEPS.has(x.slice(7))) {
        const step = x.slice(7);
        if (!writing && (step === 'file' || step === 'writing')) {
          writing = true; clearTimeout(timer);
          timer = setTimeout(timedOut, conv.allChats ? 1820000 : 320000); timer.unref?.(); // 整批最多 30 分钟，单份 5 分钟，另留收尾时间
        }
        onStep?.(step);
      }
    } catch { /* 只影响进度显示 */ } };
    const data = d => {
      if (done || ending) return;
      out = (out + d).slice(-65536); steps(d);
      if (proc && /^WLDRV=[^\n]*\n/m.test(out)) settle();
    };
    const stderr = d => {
      if (/PSSecurityException|ExecutionPolicy|UnauthorizedAccess.*SecurityError|running scripts is disabled|禁止运行脚本/i.test(d)) category = 'policy';
      else if (!category && /AccessDenied|UnauthorizedAccess|access is denied|拒绝访问/i.test(d)) category = 'permission';
    };
    child.stderr.on('data', stderr);
    const lost = () => end({ ok: false, reason: 'worker' });
    const failed = () => {
      if (ending || done) return;
      if (proc || child.pid) return lost();
      finish({ ok: false, reason: 'spawn' });
    };
    // 脚本退出就算结束，不等管道关：它起的别的程序可能还拿着管道。稍等一下让最后一段输出读完
    let settling = null;
    const exited = code => {
      gone = true; exitedCode = code;
      const release = () => { child.stdout.destroy?.(); child.stderr.destroy?.(); };
      if (ending) finish(ending);
      if (done) return release();
      settling = setTimeout(() => { settle(); release(); }, settleMs);
    };
    const closed = code => { gone = true; exitedCode ??= code; settle(); };
    const settle = () => {
      if (done) return; if (ending) return gone && finish(ending);
      const line = out.split(/\r?\n/).reverse().find(l => l.startsWith('WLDRV='));
      let r = null; try { r = line ? JSON.parse(line.slice(6)) : null; } catch { r = null; }
      if (!r || typeof r.ok !== 'boolean') {
        if (proc && !gone) return end({ ok: false, reason: 'no-result' });
        return finish({ ok: false, reason: 'no-result' });
      }
      raw = r;
      if (!REASONS.has(r.reason)) r.reason = 'failed';
      if (!['left', 'error', 'mixed', 'closed', 'none'].includes(r.folder)) r.folder = '';
      if (!['id', 'name', 'link'].includes(r.by) && !(conv.allChats && r.by === 'history')) r.by = '';
      if (!STEPS.has(r.step)) r.step = undefined;
      if (r.incomplete === true || r.reason === 'no-scrollbar') return finish({ ok: false, incomplete: true, stop: !!r.stop, reason: 'no-scrollbar' });
      if (r.ok && list) {
        let people = null, cut = [];
        try {
          const rows = fs.readFileSync(path.join(dir, 'list.tsv'), 'utf8').split(/\r?\n/).map(l => l.split('\t')).filter(f => f.length === 4 || f.length === 5);
          cut = rows.filter(f => f[0] === 'cut').map(f => f[1]);
          people = rows.filter(f => /^(wx)?\d{5,}$/.test(f[0])).map(([digits, name, at, red, rawId = '']) =>
            ({ digits, name, at: Number(at) || 0, red: red === '1', rawId }));
        } catch { /* 没写出来 */ }
        cleanup(); return finish(people ? { ok: true, people, cut } : { ok: false, reason: 'no-list' });
      }
      if (r.ok && who) { cleanup(); return finish({ ok: true, red: [].concat(r.red ?? []), seen: [].concat(r.seen ?? []) }); }
      if (r.ok && conv.allChats) {
        if (r.dateOk !== true || r.by !== 'history' || r.step !== 'done') return finish({ ok: false, reason: 'date-mismatch' });
        return finish({ ok: true, dir, since, by: 'history', step: 'done', folder: r.folder || '' });
      }
      if (r.ok) {
        // 文件名带姓名，驱动不输出；自己到临时目录里拿，得正好一个
        try { const found = fs.readdirSync(dir, { recursive: true }).filter(n => /\.txt$/i.test(n)); if (found.length !== 1) throw new Error('count'); const file = path.join(dir, found[0]);
          // 目录里已经找到唯一的 TXT。属性暂时读不到时仍交给导入端退避重试。
          let st = {};
          try { st = fs.statSync(file); } catch (e) { if (!['EBUSY', 'EACCES', 'EPERM'].includes(e.code)) throw e; }
          return finish({ ok: true, by: r.by || '', verified: r.verified === true, file: { path: file, name: path.basename(file), size: st.size, mtimeMs: st.mtimeMs }, step: r.step, folder: r.folder || '', since: r.dateOk === true ? since : 0, ...(Number(r.scale) >= 0.9 && Number(r.scale) <= 4 ? { scale: Number(r.scale) } : {}), ...(r.selfFront && Number(r.endInput) > 0 ? { selfFront: true, endInput: Number(r.endInput) >>> 0 } : {}) }); } // dateOk：界面上读到的开始日期就是要的那天
        catch { return finish({ ok: false, reason: 'no-file', folder: r.folder || '' }); }
      }
      finish({ ok: false, stop: !!r.stop, user: !!r.user, reason: r.reason, folder: r.folder, ...(r.covered === 1 ? { covered: 1 } : {}) });
    };
    child.on('error', failed); child.on('exit', exited); child.on('close', closed);
    child.stdout.on('data', data);
    if (proc) {
      onCancel(abort, lost);
      if (signal?.aborted) return abort();
      const job = { Name: conv.name || '', Id: String(conv.id || ''), Alt: String(conv.alts?.join(',') || conv.alt || '') };
      for (let i = PS_ARGS.length; i < args.length; i++) {
        const key = args[i].slice(1);
        job[key] = ['Since', 'Out', 'FromAt', 'PrevInput', 'Scale', 'Link', 'OwnPids', 'WarmKey'].includes(key) ? args[++i] : true;
      }
      try { proc.stdin.write(JSON.stringify(job) + '\n'); } catch { lost(); }
    }
  });
}
const LOG_MAX = 256 * 1024;
function note(file, row) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, JSON.stringify(row) + '\n');
    if (fs.statSync(file).size > LOG_MAX) { const l = fs.readFileSync(file, 'utf8').split('\n'); fs.writeFileSync(file, l.slice(l.length >> 1).join('\n')); } // 只留后一半
  } catch { /* 记不下不影响导出 */ }
}
module.exports = { openChat, drive, createWorker, sweep, note, SCRIPT, DIRECT: !!CHAT_LINK, GROUP: !!GROUP_LINK, failureText, STRUCTURE, STOPPING };
