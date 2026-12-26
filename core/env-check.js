'use strict';
// 环境体检（5.5.24，产品负责人拍板）：一屏列出 Hub 依赖的外部工具和本机条件是绿/黄/红，红黄项给出原因和修复入口。
// 这里只放「查什么、怎么判、怎么写成人话」，具体的检测都复用现有模块（community-setup、welink、PPT Doctor、
// CodeAgent 版本检查、公司模型反代、一键更新）；主进程（main/ipc/env-check-handlers.js）把这些模块的实例注进来。
//
// 规矩：各项并行、各自限时（单项最长约 8 秒），一项卡住只把那一项标成「没查完」，不拖整页；
// 只读——不登录、不安装、不改设置；起的子进程一律隐藏窗口（windowsHide），超时只结束自己起的那一个进程树。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LOCATED, updateFor } = require('./cli-tools/updates');

const ITEM_TIMEOUT_MS = 8000;
const STATUS = Object.freeze({ ok: 'ok', warn: 'warn', bad: 'bad', off: 'off' });
const STATUS_LABEL = Object.freeze({ ok: '正常', warn: '注意', bad: '有问题', off: '不适用' });
const GB = 1024 * 1024 * 1024;

// ---------- 通用小工具 ----------

function withTimeout(promise, ms, onTimeout) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    // 不 unref：单项卡住时这个计时器是唯一能让整页按时返回的东西，unref 后进程可能先于它退出（CI 实测出现过）。最长 8 秒，结束即清。
    new Promise(resolve => { timer = setTimeout(() => resolve(onTimeout()), ms); }),
  ]);
}

const VERSION_RE = /(\d+\.\d+(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.-]+)?)/;
function parseVersion(text) {
  const clean = String(text || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const m = VERSION_RE.exec(clean);
  return m ? m[1] : '';
}

// 跑「程序 --version」：隐藏窗口；.cmd/.bat 经 cmd.exe 原样传命令行；超时只按 PID 结束自己刚起的这一棵进程树。
function runVersion(file, { args = ['--version'], timeoutMs = 6000, env = process.env, execFileImpl } = {}) {
  const { execFile } = require('node:child_process');
  const run = execFileImpl || execFile;
  return new Promise(resolve => {
    let child = null, done = false, timer = null;
    const finish = value => { if (done) return; done = true; clearTimeout(timer); resolve(value); };
    const callback = (error, stdout, stderr) => {
      const version = parseVersion(String(stdout || '') + '\n' + String(stderr || ''));
      finish(version ? { ok: true, version } : { ok: false, error: error ? (error.code === 'ENOENT' ? '程序打不开' : `命令没跑成（退出码 ${error.code ?? '未知'}）`) : '版本号没读出来' });
    };
    try {
      if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(file)) {
        const line = `"call "${String(file).replace(/\x22/g, '')}" ${args.join(' ')}"`;
        child = run('cmd.exe', ['/d', '/s', '/c', line], { windowsHide: true, windowsVerbatimArguments: true, encoding: 'utf8', env, maxBuffer: 256 * 1024 }, callback);
      } else {
        child = run(file, args, { windowsHide: true, encoding: 'utf8', env, maxBuffer: 256 * 1024 }, callback);
      }
    } catch (error) { finish({ ok: false, error: '程序打不开：' + error.message }); return; }
    timer = setTimeout(() => {
      finish({ ok: false, error: `${Math.round(timeoutMs / 1000)} 秒没返回版本号` });
      const pid = child && child.pid;
      if (pid && process.platform === 'win32') {
        try { require('node:child_process').execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {}); } catch { /* 已退出 */ }
      } else { try { child?.kill(); } catch { /* 已退出 */ } }
    }, timeoutMs);
    // 不 unref：这个计时器负责让卡住的读版本按时返回，unref 后进程可能先于它退出（11-07 CI 实测）。
  });
}

function fmtGb(bytes) { return (bytes / GB).toFixed(bytes >= 100 * GB ? 0 : 1) + ' GB'; }

// ---------- 结果条目 ----------
// { id, name, status, detail, cause?, steps?, fixes?: [{ label, act, url? }], raw?, area }
// area 对应统一错误卡（renderer HubErrorCard）的功能区，便于「问问 Agent」「一键反馈」带上下文。
function entry(id, name, area, status, detail, extra = {}) {
  return { id, name, area, status, detail: String(detail || ''), ...extra };
}
const RECHECK = { label: '重新检测', act: 'recheck' };

// ---------- 定位中心（2026-11-20）----------
// 有 ctx.locator（主进程注入 core/harness-locator）时，各 CLI 那一行用定位中心的结论：extra.locate 放完整结论，cause 放 reason，fixes 放 fixes。
// 打开体检就重查一次（试跑最多约 7 秒）；没查完先给缓存里上次的结论，查完经 harness:changed 推给界面。都拿不到时回到原来的检测。
const LOCATE_WAIT_MS = 7000;
// 一次体检只跑一轮（2026-11-21）：第一行要结论时调一次 locateAll（各 CLI 并发试跑），其余行都用这一轮的结果，不再各自重查。
// 轮次挂在 ctx.locateRound 上，runEnvCheck 每次新开一轮；不在这一轮里的 CLI（没启用的）才单独查一次。
function locateRound(ctx) {
  if (!ctx.locateRound) ctx.locateRound = {};
  const round = ctx.locateRound;
  // fresh（2026-11-21）：「重新体检」传 true，真重测；打开体检传 false，2 分钟内的结论直接复用。没传（老调用方）按 true。
  if (!round.all) round.all = Promise.resolve().then(() => ctx.locator.locateAll({ fresh: ctx.locateFresh !== false, reason: 'open' })).catch(() => ({}));
  return round;
}
async function locateFor(ctx, id) {
  const locator = ctx.locator;
  if (!locator) return null;
  const round = locateRound(ctx);
  let r = null;
  try {
    r = await withTimeout(round.all.then(all => {
      if (all && all[id]) return all[id];
      if (!round.single) round.single = new Map();
      if (!round.single.has(id)) round.single.set(id, locator.locate(id, { fresh: ctx.locateFresh !== false, reason: 'open' }));
      return round.single.get(id);
    }), LOCATE_WAIT_MS, () => null);
  } catch { r = null; }
  return r || locator.peek(id) || null;
}
function locateRow(id, name, area, r, { notFoundStatus = STATUS.warn, notFoundDetail, extraFixes = [] } = {}) {
  const c = r.chosen;
  const rt = (c && c.runtime) || {};
  const nodeNote = rt.node && rt.nodeSource ? `（Node ${rt.nodeVersion || '?'}，${rt.nodeSource}）` : '';
  const fixes = [...(r.fixes || []), ...extraFixes.filter(f => !(r.fixes || []).some(x => x.act === f.act && x.url === f.url))];
  const base = { installed: r.verdict !== 'not-found', locate: r, extra: { locate: r } };
  if (r.verdict === 'ok') return entry(id, name, area, STATUS.ok, `${c.version ? 'v' + c.version + ' · ' : ''}${c.path}${c.source === 'hub-managed' ? '（Hub 一键安装的）' : ''}${nodeNote}`, base);
  const steps = {
    unavailable: ['稍后点「重新检测」；Hub 也会在后台每 10 分钟再试一次'],
    'too-old': ['按旁边的按钮升级或安装新版', '装好后点「重新检测」'],
    broken: ['按旁边的按钮修复，或点「手动选择程序…」指定一个能用的', '修好后点「重新检测」'],
    'not-found': ['没装过就按旁边的按钮安装', '装在别处就点「手动选择程序…」指定程序位置', '装好后点「重新检测」，不用重启 Hub'],
  }[r.verdict] || ['稍后点「重新检测」'];
  const status = r.verdict === 'not-found' ? notFoundStatus : STATUS.warn;
  const detail = r.verdict === 'not-found' ? (notFoundDetail || r.reason) : r.reason;
  return entry(id, name, area, status, detail, { ...base, cause: r.reason, steps, fixes, raw: c && c.reason && c.reason !== r.reason ? c.reason : '' });
}

// ---------- 各项检测 ----------
// ctx：主进程注入的依赖，见 main/ipc/env-check-handlers.js。都可以缺省，缺了就跳过对应项。

function probeList(ctx) {
  const setup = ctx.setup || require('./community-setup');
  const env = ctx.env || process.env;
  const platform = ctx.platform || process.platform;
  const kindAllowed = ctx.kindAllowed || (() => true);
  const isCompany = !!ctx.isCompany;
  const assistant = ctx.assistant ? ctx.assistant() : null;
  const versionOf = ctx.runVersion || runVersion;
  const installAct = isCompany ? { label: '去一键安装', act: 'open-cli-install' } : null;
  const probes = [];
  const add = (id, name, area, run) => probes.push({ id, name, area, run });

  // WeLink、PPT Doctor 只在公司版助理存在时检测（没有助理的版本不出这两项）。
  if (assistant) {
    add('welink', 'welink-cli', 'welink', async () => {
      const cli = assistant.cli();
      if (!cli) {
        return entry('welink', 'welink-cli', 'welink', STATUS.bad, '没找到 welink-cli', {
          installed: false,
          cause: 'Hub 在常见的 npm 全局目录和 PATH 里都没找到它；刚装完没重启 Hub 时也会这样。',
          steps: ['没装过就点「一键安装」（需要连接公司网络，不需要 Node 和管理员权限）', '装过的话点「再找一次」，Hub 会在后台把各个盘找一遍', '还找不到就到助理页手动选择程序位置'],
          fixes: [...(assistant.cliInstaller?.available?.() ? [{ label: '一键安装', act: 'welink-install' }] : []), { label: '再找一次', act: 'welink-find' }, { label: '去助理页', act: 'open-assistant' }],
        });
      }
      const [ver, login] = await Promise.all([
        assistant.rawWelink(['--version'], { timeoutMs: 6000 }).then(r => parseVersion(r.stdout)).catch(() => ''),
        readWelinkLogin(assistant),
      ]);
      const where = `${ver ? 'v' + ver + ' · ' : ''}${cli}`;
      if (login.ok) return entry('welink', 'welink-cli', 'welink', STATUS.ok, `${login.refreshable ? '已登录（令牌到期，下一条命令自动续期）' : '已登录'} · ${where}`);
      if (login.reason === 'expired') {
        return entry('welink', 'welink-cli', 'welink', STATUS.warn, `找到了，但 WeLink 登录已过期 · ${where}`, {
          cause: 'WeLink 的登录令牌过期或作废了，助理取不到消息、会议和邮件。',
          steps: ['到助理页左栏点 WeLink 一行「扫码登录」', '用手机 WeLink 扫码确认'],
          fixes: [{ label: '扫码登录', act: 'open-assistant' }],
        });
      }
      return entry('welink', 'welink-cli', 'welink', STATUS.warn, `找到了，但暂时确认不了登录状态 · ${where}`, {
        cause: login.error || 'welink-cli 的登录状态输出一时没认出来，通常过一会儿就好。',
        steps: ['稍后点「重新检测」', '一直这样就到助理页看 WeLink 一行'],
        fixes: [RECHECK, { label: '去助理页', act: 'open-assistant' }], raw: login.raw || '',
      });
    });

    add('ppt-doctor', 'PPT Doctor', 'ppt-doctor', async () => {
      const doctor = assistant.ppt?.doctor;
      if (!doctor) return entry('ppt-doctor', 'PPT Doctor', 'ppt-doctor', STATUS.off, '这个版本没有 PPT 素材库');
      const st = await doctor.status({ force: true });
      // status 里的 version 是 PPT Doctor 内置检索引擎的版本（如 0.4.0），程序版本在 doctorVersion；先认程序版本，和工具自动发现一致。
      const ver = st.doctorVersion || st.appVersion || st.version || '';
      const oneClick = label => ({ label, act: 'doctor-install' });
      if (st.state === 'ready' || st.state === 'empty') {
        // 识别组件（r54）：图片转可编辑的增强转字要求新版识别组件。没装或太旧都在这一项给一键安装/更新（PPT 页开工前也会原地拦下）；
        // 老 Doctor 不报 ocr 字段时不判断。
        const ocr = st.ocr && typeof st.ocr === 'object' ? st.ocr : null;
        if (ocr && ocr.assistAvailable === false) {
          const verb = ocr.installed ? '更新' : '安装';
          return entry('ppt-doctor', 'PPT Doctor', 'ppt-doctor', STATUS.warn, `${ver ? 'v' + ver + ' · ' : ''}已安装，识别组件需${verb}（图片转可编辑要用）`, {
            cause: ocr.installed ? `识别组件${ocr.version ? ' v' + ocr.version : ''}版本较旧，不支持增强转字；素材检索不受影响。` : '还没装识别组件，图片转可编辑要用它；素材检索不受影响。',
            steps: [`点「一键${verb}识别组件」，Hub 自动下载并校验后换上，不动 PPT Doctor 本体`, `${verb}后会自动重新检测`],
            fixes: [{ label: `一键${verb}识别组件`, act: 'ocr-install' }, RECHECK],
          });
        }
        return entry('ppt-doctor', 'PPT Doctor', 'ppt-doctor', STATUS.ok, `${ver ? 'v' + ver + ' · ' : ''}${st.state === 'empty' ? '已安装，还没有建素材库' : '已安装，能联动'}`);
      }
      if (st.state === 'missing') {
        return entry('ppt-doctor', 'PPT Doctor', 'ppt-doctor', STATUS.warn, '没装 PPT Doctor（用 PPT 素材库和图片转可编辑时才需要）', {
          installed: false,
          cause: '在开始菜单、注册表和默认安装位置都没找到它。', steps: ['点「一键安装」，装好后会自动重新检测'], fixes: [oneClick('一键安装'), RECHECK],
        });
      }
      if (st.state === 'upgrade') {
        return entry('ppt-doctor', 'PPT Doctor', 'ppt-doctor', STATUS.warn, st.incomplete ? `已检测到${(st.installedVersion || ver) ? ' v' + (st.installedVersion || ver) : ''}，安装不完整，和 Hub 联动不上`
          : `已检测到${(st.installedVersion || ver) ? ' v' + (st.installedVersion || ver) : ''}，版本太旧，和 Hub 联动不上`, {
          cause: st.error || '装的 PPT Doctor 缺少和 Hub 联动所需的能力标记。', steps: ['点「一键升级」，不会动你原来的安装', '升级后会自动重新检测'], fixes: [oneClick('一键升级'), RECHECK], raw: st.error || '',
        });
      }
      return entry('ppt-doctor', 'PPT Doctor', 'ppt-doctor', STATUS.warn, '找到了，但这次没能读出它的状态', {
        cause: st.error || 'PPT Doctor 没有正常回应。', steps: ['稍后点「重新检测」', '一直这样就重新安装 PPT Doctor'], fixes: [RECHECK, oneClick('一键安装')], raw: st.error || '',
      });
    });
  }

  if (kindAllowed('codeagent')) {
    add('codeagent', 'CodeAgent', 'codeagent', async () => {
      const located = await locateFor(ctx, 'codeagent');
      if (located) {
        const check = ctx.codeagentVersionCheck || require('./codeagent-version-check');
        const downloadFix = check.DOWNLOAD_PAGE ? [{ label: '打开下载页', act: 'open-url', url: check.DOWNLOAD_PAGE }] : [];
        if (located.verdict === 'not-found' && !isCompany) return entry('codeagent', 'CodeAgent', 'codeagent', STATUS.off, '没装（只有公司电脑需要）', { installed: false, locate: located, extra: { locate: located } });
        return locateRow('codeagent', 'CodeAgent', 'codeagent', located, { notFoundStatus: STATUS.bad, notFoundDetail: '没找到 CodeAgent', extraFixes: located.verdict === 'ok' ? [] : downloadFix });
      }
      const configured = ctx.codeagentCommand ? ctx.codeagentCommand() : '';
      const found = (configured && require('./codeagent-config').commandFile(configured, env)) || setup.findCommand('codeagent', env, platform);
      const check = ctx.codeagentVersionCheck || require('./codeagent-version-check');
      const downloadFix = check.DOWNLOAD_PAGE ? [{ label: '打开下载页', act: 'open-url', url: check.DOWNLOAD_PAGE }] : [];
      if (!found) {
        if (!isCompany) return entry('codeagent', 'CodeAgent', 'codeagent', STATUS.off, '没装（只有公司电脑需要）');
        return entry('codeagent', 'CodeAgent', 'codeagent', STATUS.bad, '没找到 CodeAgent', {
          cause: 'PATH 里没有 codeagent 命令，或设置里写的程序位置不存在。CodeAgent 会话、助理、公司模型都要用到它。',
          steps: ['到公司软件中心安装 CodeAgent 3.0', '装好后重启 Hub，或点「重新检测」', '装在非默认位置时，到 CodeAgent 设置里填程序位置'],
          fixes: [...downloadFix, { label: '打开 CodeAgent 设置', act: 'open-codeagent' }, RECHECK],
        });
      }
      const command = ctx.codeagentCommand ? ctx.codeagentCommand() : 'codeagent';
      let version = '', error = '';
      try { version = await (ctx.codeagentVersion || require('./codeagent-version-probe').codeagentVersion)(command); } catch (e) { error = e.message; }
      if (!version) {
        return entry('codeagent', 'CodeAgent', 'codeagent', STATUS.warn, `找到了，但版本号没读出来 · ${found}`, {
          cause: error || '运行「codeagent --version」没有得到版本号。', steps: ['稍后点「重新检测」', '在命令行里运行 codeagent --version 看是否正常'], fixes: [RECHECK], raw: error,
        });
      }
      if (check.isOutdated(version)) {
        return entry('codeagent', 'CodeAgent', 'codeagent', STATUS.warn, `v${version} 太旧，最低要 v${check.MIN_VERSION}`, {
          cause: '旧版 CodeAgent 下卡片视图不显示回答（新版才有 Hub 读取的会话记录）。',
          steps: ['在命令行运行 codeagent update，或到软件中心下载最新安装包', '升级后点「重新检测」'], fixes: [...downloadFix, RECHECK],
        });
      }
      return entry('codeagent', 'CodeAgent', 'codeagent', STATUS.ok, `v${version} · ${found}`);
    });
  }

  for (const [id, name, docs] of [['claude', 'Claude Code', 'https://code.claude.com/docs/en/setup'], ['codex', 'Codex', 'https://developers.openai.com/codex/cli/']]) {
    if (!kindAllowed(id)) continue;
    add(id, name, 'env-check', async () => {
      const located = await locateFor(ctx, id);
      if (located) return locateRow(id, name, 'env-check', located, { notFoundDetail: `没装（要用 ${name} 会话时再装）` });
      const found = setup.findCommand(id, env, platform);
      if (!found) {
        return entry(id, name, 'env-check', STATUS.warn, `没装（要用 ${name} 会话时再装）`, {
          installed: false,
          cause: `PATH、npm 全局目录和 Hub 一键安装的位置里都没有 ${name}。`,
          steps: installAct ? [`点「去一键安装」装 ${name}`, '装好后点「重新检测」'] : [`按官方说明安装 ${name}`, '装好后点「重新检测」'],
          fixes: [installAct || { label: '打开安装说明', act: 'open-url', url: docs }, RECHECK],
        });
      }
      const v = await versionOf(found, { env });
      return entry(id, name, 'env-check', v.ok ? STATUS.ok : STATUS.warn, `${v.ok ? 'v' + v.version : '找到了，但版本号没读出来'} · ${found}`,
        v.ok ? {} : { cause: v.error, steps: ['稍后点「重新检测」'], fixes: [RECHECK], raw: v.error });
    });
  }

  if (kindAllowed('deepseek-acp')) {
    add('dsh', 'DSH（DeepSeek 终端）', 'env-check', async () => {
      const NAME = 'DSH（DeepSeek 终端）';
      const located = await locateFor(ctx, 'dsh');
      if (located) {
        const row = locateRow('dsh', NAME, 'env-check', located, { notFoundDetail: '没装（要用 DeepSeek · DSH 会话时再装）',
          // 公司网络里 npm 默认源被代理挡（407）、内部源没有界面包：不引导装到全局 npm，只给 Hub 自管的一键补齐。
          extraFixes: located.verdict === 'ok' || isCompany ? [] : [{ label: '装到我的全局 npm', act: 'dsh-install-global' }] });
        return { ...row, dsh: { state: located.verdict === 'ok' ? 'ready' : located.reasonCode || located.verdict } };
      }
      const config = ctx.getConfig ? ctx.getConfig() : {};
      const entryCfg = config?.acp?.providers?.['deepseek-acp'];
      const profile = require('./dsh-cli-profile');
      // 分情况识别（2026-11-17）：讲清在哪找到了什么、缺什么，旁边给一键补齐（默认 Hub 自管，不动全局 npm）。
      let d;
      if (ctx.diagnoseDsh) d = ctx.diagnoseDsh(entryCfg, env);
      else if (ctx.resolveDsh) {
        try { const runtime = ctx.resolveDsh(entryCfg, env); d = runtime ? { state: 'ready', runtime } : { state: 'none' }; }
        catch (e) { d = { state: 'none', error: e.message }; }
      } else d = profile.diagnoseDshRuntime(entryCfg, env);
      const fill = { label: d.state === 'none' ? '一键安装 DSH 终端版' : d.state === 'desktop-only' ? '一键安装终端版' : '一键补齐（Hub 自管）', act: 'dsh-install' };
      // 设置里指定了 DSH 目录时，「装到我的全局 npm」补的就是那个目录：按钮上写明目标，默认按钮只装 Hub 自管的（r26a 审查）。
      const globalFix = { label: d.configured ? `补到我指定的目录（${d.configured}）` : '装到我的全局 npm', act: 'dsh-install-global' };
      const fixes = [fill, globalFix, RECHECK];
      const steps = [`点「${fill.label}」：Hub 把配套的核心、终端界面包（TUI）和同代插件装进自己的目录，约 1 分钟，不改你的全局 npm 和已装的东西`,
        '想装进自己的 npm 全局目录（终端里也能直接用 dsh）就点「装到我的全局 npm」', '装好后点「重新检测」'];
      if (d.state === 'ready' || d.state === 'split') {
        const runtime = d.runtime || {};
        let ver = d.core?.version || '';
        if (!ver && runtime.modules) { try { ver = JSON.parse(fs.readFileSync(path.join(runtime.modules, '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).version || ''; } catch { /* 读不到版本不影响结论 */ } }
        if (d.state === 'split') return entry('dsh', NAME, 'env-check', STATUS.ok, profile.describeRuntimeIssue(d), { dsh: { state: d.state } });
        const from = d.source === 'hub' ? (d.configuredIssue ? `（Hub 一键安装的；${d.configuredIssue}，已改用 Hub 这份）` : '（Hub 一键安装的）') : '';
        return entry('dsh', NAME, 'env-check', STATUS.ok, `${ver ? 'v' + ver + ' · ' : ''}${runtime.root}${from}`, { dsh: { state: d.state } });
      }
      if (d.state === 'none') {
        return entry('dsh', NAME, 'env-check', STATUS.warn, '没装（要用 DeepSeek · DSH 会话时再装）', {
          installed: false, dsh: { state: d.state },
          cause: d.error || profile.describeRuntimeIssue(d) + '。', steps, fixes, raw: d.error || '',
        });
      }
      const why = profile.describeRuntimeIssue(d);
      const cause = {
        'core-no-tui': 'Hub 的 DSH 会话要用终端界面包（TUI）来显示和交互；只装了核心（npm i -g @deepseek-ai/dsh）还开不起来。',
        'tui-no-core': '终端界面包（TUI）只是外壳，要配同代的 DSH 核心才能跑。',
        'desktop-only': '桌面版和终端版是两套安装：桌面版的核心封在桌面程序里、由它自带的运行时启动，也不带终端界面包（TUI）。你的桌面版照常可用，Hub 需要另装一份终端版。',
        incomplete: '界面包按「同代插件」配套工作，缺了的那几个会在启动时报 Cannot find package，会话开不起来或功能不全。',
        mismatch: '界面包只认它声明的那几代核心和插件，版本对不上时启动会报错或功能异常。',
        'configured-incomplete': '设置里指定的 DSH 目录不完整。点「一键补齐（Hub 自管）」由 Hub 另装一份并改用它，不动你指定的目录；想补齐你指定的目录，点旁边写明目录的那个按钮。',
      }[d.state] || '';
      return entry('dsh', NAME, 'env-check', STATUS.warn, why, { installed: d.state === 'incomplete' || d.state === 'mismatch', dsh: { state: d.state },
        cause, steps, fixes, raw: why });
    });
  }

  // pi（r39）：开源终端编码 Agent。没装时旁边给一键安装（Hub 自管目录，不改全局 npm）。
  if (kindAllowed('pi')) {
    add('pi', 'pi（终端编码 Agent）', 'env-check', async () => {
      const NAME = 'pi（终端编码 Agent）';
      const located = await locateFor(ctx, 'pi');
      if (located) return locateRow('pi', NAME, 'env-check', located, { notFoundDetail: '没装（要用 pi 会话时再装）' });
      const profile = require('./pi-cli-profile');
      const d = ctx.diagnosePi ? ctx.diagnosePi(env) : profile.diagnosePi(env);
      if (d.state === 'ready') return entry('pi', NAME, 'env-check', STATUS.ok, `v${d.version} · ${d.entryPath}${d.source === 'hub' ? '（Hub 一键安装的）' : ''}`);
      const fixes = [{ label: '一键安装 pi', act: 'pi-install' }, RECHECK];
      return entry('pi', NAME, 'env-check', STATUS.warn, d.state === 'none' ? '没装（要用 pi 会话时再装）' : d.message, {
        installed: false, cause: d.message, fixes, raw: d.message,
        steps: ['点「一键安装 pi」：Hub 把 pi 装进自己的目录，不改你的全局 npm；没有 Node.js 22 时顺带装好', '装好后点「重新检测」'] });
    });
  }

  if (platform === 'win32') {
    add('git-bash', 'Git Bash', 'env-check', async () => {
      // 先全局找（注册表、各硬盘、VS / GitHub Desktop 自带的），找到就不提示安装，免得重复装。
      const hit = setup.searchGitBash ? await setup.searchGitBash(env, { force: true, timeoutMs: 6000 }) : null;
      const bash = hit ? hit.bash : setup.findGitBash(env);
      if (bash) return entry('git-bash', 'Git Bash', 'env-check', STATUS.ok, hit && hit.source === 'hub' ? `${bash}（Hub 装的）` : bash);
      const claude = kindAllowed('claude') && setup.findCommand('claude', env, platform);
      const install = isCompany ? [{ label: '一键安装 Git for Windows', act: 'git-install' }] : [];
      return entry('git-bash', 'Git Bash', 'env-check', STATUS.warn, claude ? '没找到 Git Bash，Claude 会改用 PowerShell 执行命令（建议安装）' : '没找到 Git Bash（只有 Claude Code 用得上）', {
        cause: 'Claude Code 在 Windows 上优先用 Git for Windows 自带的 bash 执行命令；没有时改用 PowerShell（官方预览功能，复杂命令偶尔不如 bash 顺手）。',
        steps: [isCompany ? '点「一键安装 Git for Windows」，或自己安装 Git for Windows（默认选项即可）' : '安装 Git for Windows（默认选项即可）', '装好后点「重新检测」'],
        fixes: [...install, { label: '打开下载页', act: 'open-url', url: 'https://git-scm.com/download/win' }, RECHECK],
      });
    });
  }

  add('node', 'Node.js', 'env-check', async () => {
    // PATH 上没有时，按启动 DSH 的同一套查找再找一遍（core/local-node.js），体检和真正启动结论一致。
    const node = setup.findCommand('node', env, platform)
      || (platform === 'win32' ? require('./local-node').findNode({ env, minMajor: 0 }) || null : null);
    if (!node) {
      // Codex 的 npm 包由 Hub 直接启动其中的原生 exe；WeLink 脚本用 Hub 自带运行时。
      const needsNode = ['claude', 'gemini', 'dsh'].filter(id => {
        if (!kindAllowed(id === 'dsh' ? 'deepseek-acp' : id)) return false;
        if (id === 'dsh') {
          const profile = ctx.getConfig?.()?.acp || {};
          if (profile.nodePath && fs.existsSync(profile.nodePath)) return false;
          try { if ((ctx.resolveDsh || require('./dsh-cli-profile').resolveDshCliRuntime)(profile.providers?.['deepseek-acp'], env)) return true; } catch { /* 没装运行环境 */ }
        }
        const file = setup.findCommand(id, env, platform);
        if (!file || /\.exe$/i.test(file) || fs.existsSync(path.join(path.dirname(file), 'node.exe'))) return false;
        try { return /\bnode(?:\.exe)?\b/i.test(fs.readFileSync(file, 'utf8')); } catch { return false; }
      });
      const nodeUse = 'Hub、原生 Claude/Codex、WeLink、PPT Doctor 和会议室不需要系统 Node；Gemini、npm 版 Claude 和手动安装的 DSH 需要。一键安装 DSH 会自动准备 Node 运行环境。';
      if (!needsNode.length) return entry('node', 'Node.js', 'env-check', STATUS.off, '没装，用到时再装', { installed: false, cause: nodeUse });
      return entry('node', 'Node.js', 'env-check', STATUS.warn, `没找到 Node.js（已安装的 ${needsNode.join('、')} 需要它）`, {
        cause: nodeUse,
        steps: ['安装 Node.js 22 或更新的长期支持版', '装好后重启 Hub'], fixes: [{ label: '打开下载页', act: 'open-url', url: 'https://nodejs.org/zh-cn/download' }, RECHECK],
      });
    }
    const v = await versionOf(node, { env });
    const major = Number(String(v.version || '').split('.')[0]);
    if (v.ok && major && major < 18) {
      return entry('node', 'Node.js', 'env-check', STATUS.warn, `v${v.version} 太旧 · ${node}`, {
        cause: '一些命令行工具要求 Node.js 18 以上。', steps: ['安装 Node.js 22 或更新的长期支持版'], fixes: [{ label: '打开下载页', act: 'open-url', url: 'https://nodejs.org/zh-cn/download' }, RECHECK],
      });
    }
    return entry('node', 'Node.js', 'env-check', v.ok ? STATUS.ok : STATUS.warn, `${v.ok ? 'v' + v.version : '版本号没读出来'} · ${node}`, v.ok ? {} : { fixes: [RECHECK], raw: v.error });
  });

  if (ctx.proxy) {
    add('company-proxy', '公司模型反代', 'company-proxy', async () => {
      const p = ctx.proxy();
      if (!p) return entry('company-proxy', '公司模型反代', 'company-proxy', STATUS.off, '这个版本没有公司模型');
      const fix = [{ label: '重新启动模型通道', act: 'proxy-restart' }, { label: '打开设置', act: 'open-company-api' }];
      const s = p.status || {};
      if (!p.enabled && (s.state === 'stopped' || !s.state)) return entry('company-proxy', '公司模型反代', 'company-proxy', STATUS.off, '没有工具选「公司模型」，不需要启动');
      if (s.state === 'running') return entry('company-proxy', '公司模型反代', 'company-proxy', STATUS.ok, `已就绪${s.port ? ' · 本机端口 ' + s.port : ''}${s.mock ? '（模拟上游）' : ''}`);
      if (s.state === 'starting' || s.state === 'draining') return entry('company-proxy', '公司模型反代', 'company-proxy', STATUS.warn, s.message || '正在启动', { fixes: [RECHECK] });
      if (s.state === 'not-ready' && s.code === 'PROFILE_INCOMPLETE' && (s.missing || []).includes('codeagentVersion')) {
        // 缺的是 CodeAgent 本身（没装或读不到版本）：处理入口就放在这一行，装好或修好后一键重启反代。
        return entry('company-proxy', '公司模型反代', 'company-proxy', STATUS.warn, s.message, {
          cause: '公司模型要借用本机 CodeAgent 的登录和签名，反代没找到 CodeAgent，或读不到它的版本号。',
          steps: ['看上面「CodeAgent」一行是否正常；没装就先装', '装在非默认位置时，到 CodeAgent 设置里填程序位置', '然后点「重新启动模型通道」'],
          fixes: [{ label: '打开 CodeAgent 设置', act: 'open-codeagent' }, { label: '重新启动模型通道', act: 'proxy-restart' }, RECHECK], raw: s.code,
        });
      }
      if (s.state === 'not-ready') {
        return entry('company-proxy', '公司模型反代', 'company-proxy', STATUS.warn, s.message || '已启动，但公司上游还没准备好', {
          cause: '反代在跑，但连公司模型服务还没成功（首次签名初始化约 10–20 秒；区域选错或登录过期也会这样）。',
          steps: ['等半分钟后点「重新检测」', '一直不好就打开设置看区域和登录', '再不行点「重新启动模型通道」'], fixes: [RECHECK, ...fix], raw: s.code || '',
        });
      }
      return entry('company-proxy', '公司模型反代', 'company-proxy', STATUS.bad, s.message || '没能启动', {
        cause: '反代进程起不来或反复退出，选了「公司模型」的会话会发不出消息。',
        steps: ['点「重新启动模型通道」', '还不行就点「一键反馈」，诊断包里带日志'], fixes: fix, raw: s.message || '',
      });
    });
  }

  if (ctx.appUpdate) {
    // 一键更新只走公司内源（R29/R35）：这一项只看内源上的版本清单读不读得到，读不到就说原因、下一步查公司网络。
    const TITLE = '一键更新 · 公司内源';
    add('app-update', TITLE, 'app-update', async () => {
      const controller = ctx.appUpdate();
      if (!controller || typeof controller.probeSources !== 'function') return entry('app-update', TITLE, 'app-update', STATUS.off, '这个版本没有一键更新');
      // 2026-12-15（公司要求）：体检不再自己连内源查版本清单，只看用户上次点「检查更新」的结果；没查过就请用户点一次。
      const last = typeof controller.getState === 'function' ? controller.getState() : null;
      if (!ctx.probeAppUpdate) {
        const checked = last && last.checkedAt;
        if (!checked) return entry('app-update', TITLE, 'app-update', STATUS.off, '只在你点「检查更新」时连公司内源，这次还没查过', { fixes: [{ label: '打开检查更新', act: 'open-update' }] });
        if (last.phase === 'error') return entry('app-update', TITLE, 'app-update', STATUS.bad, '上次检查更新没查成', { cause: String(last.error || ''), steps: ['确认电脑连着公司网络（公司内网或 VPN）', '点「打开检查更新」再查一次'], fixes: [{ label: '打开检查更新', act: 'open-update' }] });
        const v = last.latest && last.latest.version;
        return entry('app-update', TITLE, 'app-update', STATUS.ok, `上次检查更新：公司内源连得上${v ? ' · 最新 v' + v : ''}`);
      }
      const r = await controller.probeSources({ timeoutMs: 7000 });
      const internal = r.sources.filter(s => s.informational);
      const rows = r.sources.filter(s => !s.informational);
      const internalText = internal.map(s => `${s.name}：${require('./app-update/source-view').sourceText(s)}`).join('\n');
      const detail = text => [text, internalText].filter(Boolean).join('\n');
      const ok = rows.filter(s => s.ok), bad = rows.filter(s => !s.ok);
      const latest = ok.map(s => s.version).filter(Boolean).sort((a, b) => require('./app-update/manifest').compareVersions(b, a))[0];
      const failText = bad.map(s => `${s.name}：${s.reason || '连不上'}`).join('；');
      if (!rows.length) return entry('app-update', TITLE, 'app-update', STATUS.off, detail('没有可查的版本清单'));
      if (!ok.length) {
        const why = require('./app-update/openx-source').userReason(bad[0] && bad[0].reason, { file: '版本清单' });
        return entry('app-update', TITLE, 'app-update', STATUS.bad, detail('读不到公司内源上的版本清单'), {
          // 审查 P2-6：内源要求登录时不是网络问题，步骤改为手动下载 + 反馈，不再让用户查网络、重测。
          cause: why, steps: /要求登录|未认证/.test(String(bad[0] && bad[0].reason)) ? ['在浏览器里打开内源项目页，手动下载安装包', '点「一键反馈」告诉维护人']
            : ['确认电脑连着公司网络（公司内网或 VPN）', '稍后点「重新检测」'], fixes: [{ label: '打开检查更新', act: 'open-update' }, RECHECK], raw: failText,
        });
      }
      const head = `公司内源连得上${latest ? ' · 最新 v' + latest : ''}`;
      return entry('app-update', TITLE, 'app-update', STATUS.ok, detail(head));
    });
  }

  if (ctx.dataDir) {
    add('disk', '磁盘剩余空间', 'env-check', async () => {
      const st = await fs.promises.statfs(ctx.dataDir);
      const free = Number(st.bavail) * Number(st.bsize);
      const where = `数据目录所在盘还剩 ${fmtGb(free)}`;
      if (free < 1 * GB) return entry('disk', '磁盘剩余空间', 'env-check', STATUS.bad, where, { cause: '空间不到 1 GB，会话记录、更新包和截图可能写不进去。', steps: ['清理这块盘上的大文件或回收站', '清理后点「重新检测」'], fixes: [{ label: '打开数据目录', act: 'open-data-dir' }, RECHECK] });
      if (free < 5 * GB) return entry('disk', '磁盘剩余空间', 'env-check', STATUS.warn, where, { cause: '空间不到 5 GB，一键更新和长会话可能不够用。', steps: ['有空时清理一下这块盘'], fixes: [{ label: '打开数据目录', act: 'open-data-dir' }, RECHECK] });
      return entry('disk', '磁盘剩余空间', 'env-check', STATUS.ok, where);
    });

    add('data-dir', '数据目录可写', 'env-check', async () => {
      const probe = path.join(ctx.dataDir, `.env-check-${process.pid}-${Date.now()}.tmp`);
      try {
        await fs.promises.mkdir(ctx.dataDir, { recursive: true });
        await fs.promises.writeFile(probe, 'ok');
        await fs.promises.unlink(probe);
        return entry('data-dir', '数据目录可写', 'env-check', STATUS.ok, ctx.dataDir);
      } catch (error) {
        try { await fs.promises.unlink(probe); } catch { /* 没写成就没有文件 */ }
        return entry('data-dir', '数据目录可写', 'env-check', STATUS.bad, `写不进去 · ${ctx.dataDir}`, {
          cause: error.code === 'EACCES' || error.code === 'EPERM' ? '没有写入权限，可能被安全软件或公司策略拦了。' : error.code === 'ENOSPC' ? '盘满了。' : '写测试文件失败。',
          steps: ['确认这个目录没有被设成只读', '检查安全软件是否拦截了 AI Hub', '处理后点「重新检测」'], fixes: [{ label: '打开数据目录', act: 'open-data-dir' }, RECHECK], raw: `${error.code || ''} ${error.message}`.trim(),
        });
      }
    });
  }
  // Node.js 这一行的判断逻辑照旧（要看哪些 CLI 需要 Node），另带上定位中心的结论，界面据 extra.locate 出结论卡。
  // 能更新的（2026-12-25）：旧版能用不算故障，状态仍是「正常」，只附上当前版本、最新版本和大小，由组件中心给「更新到 vX」。
  if (ctx.cliLatest) for (const probe of probes) {
    if (!LOCATED.includes(probe.id)) continue;
    const inner = probe.run;
    probe.run = async () => {
      const row = await inner();
      let up = null;
      try {
        up = row.status === STATUS.ok && updateFor(probe.id, { locate: row.locate, managed: require('./cli-tools/registry').managed(probe.id, env), component: ctx.cliLatest()[probe.id] });
      } catch (error) { console.warn('[env-check] 没判出有没有新版：' + error.message); }
      return up ? { ...row, updateAvailable: up } : row;
    };
  }
  const nodeProbe = probes.find(p => p.id === 'node');
  if (nodeProbe && ctx.locator) {
    const legacy = nodeProbe.run;
    nodeProbe.run = async () => {
      const [row, located] = await Promise.all([legacy(), locateFor(ctx, 'node')]);
      return located ? { ...row, locate: located, extra: { ...(row.extra || {}), locate: located } } : row;
    };
  }
  return probes;
}

// WeLink 登录状态：助理刚查过（10 分钟内）就用它的结论，否则只读地查一次 auth status（不触发登录）。
async function readWelinkLogin(assistant) {
  try {
    const auth = assistant.auth?.status?.() || {};
    if (auth.state === 'online' && auth.login?.ok) return { ok: true };
    const r = await assistant.rawWelink(['auth', 'status'], { timeoutMs: 6000 });
    const text = String(r.stdout || '') + '\n' + String(r.stderr || '');
    const login = require('./company-assistant/welink').loginState(text);
    if (login.ok) return { ok: true };
    // Issue #21：令牌到期、CLI 说下一条命令自动续——登录还在，不报「已过期」。
    // 返工 r2：体检只读、单项 8 秒，不在这里替它续期（续期要排 3 条命令、可能走到登录），只照实写「待自动续期」；真续不上由助理自己发现并提示扫码。
    if (login.refreshable) return { ok: true, refreshable: true };
    return { ok: false, reason: login.reason, error: r.code ? `登录状态查询失败（退出码 ${r.code}）` : '', raw: text.trim().slice(0, 400) };
  } catch (error) { return { ok: false, reason: 'unknown', error: error.message, raw: error.message }; }
}

// 各项并行跑、各自限时；一项抛错或超时只影响它自己。
async function runEnvCheck(ctx = {}, { timeoutMs = ITEM_TIMEOUT_MS, now = Date.now } = {}) {
  const startedAt = now();
  if (ctx.locator) ctx = { ...ctx, locateRound: {} };
  const probes = probeList(ctx);
  const items = await Promise.all(probes.map(async probe => {
    const t0 = now();
    const fallback = () => entry(probe.id, probe.name, probe.area, STATUS.warn, `${Math.round(timeoutMs / 1000)} 秒内没查完`, {
      cause: '这一项的检测卡住了（程序没回应或网络慢），其他项不受影响。', steps: ['稍后点「重新检测」'], fixes: [RECHECK], timedOut: true });
    let result;
    try { result = await withTimeout(Promise.resolve().then(probe.run), timeoutMs, fallback); }
    catch (error) {
      result = entry(probe.id, probe.name, probe.area, STATUS.warn, '这一项没查成', { cause: error.message, steps: ['稍后点「重新检测」'], fixes: [RECHECK], raw: String(error.stack || error.message || error).slice(0, 600) });
    }
    return { ...result, ms: now() - t0 };
  }));
  const counts = { ok: 0, warn: 0, bad: 0, off: 0 };
  for (const item of items) counts[item.status] = (counts[item.status] || 0) + 1;
  return { at: startedAt, ms: now() - startedAt, version: ctx.version || '', items, counts };
}

// ---------- 复制给别人看的纯文本（脱敏） ----------

function sanitize(text, { home = os.homedir(), user = safeUser() } = {}) {
  let s = String(text == null ? '' : text);
  // CLI caches can use an 8.3 profile alias; also match JSON-escaped separators.
  s = s.replace(/\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"']+~\d+(?=[\\/])/gi, '~');
  if (home) {
    const variants = new Set([home, home.replace(/\\/g, '/'), home.replace(/\//g, '\\')]);
    for (const v of variants) if (v && v.length > 3) s = s.split(v).join('~').replace(new RegExp(escapeRe(v), 'gi'), '~');
  }
  if (user && user.length >= 3) s = s.replace(new RegExp(`(^|[\\\\/\\s:：(（])${escapeRe(user)}(?=$|[\\\\/\\s.,，)）])`, 'gi'), '$1<用户>');
  return s
    .replace(/\b(?:sk|pk|ghp|gho|github_pat)[-_][A-Za-z0-9_-]{8,}\b/g, '<密钥>')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <密钥>')
    .replace(/([?&](?:token|key|sig|signature|code|auth)=)[^&\s]+/gi, '$1<略>')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<邮箱>')
    .replace(/\bUID\s*[:：]\s*[A-Za-z0-9_-]+/gi, 'UID: <略>');
}
function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function safeUser() { try { return os.userInfo().username || ''; } catch { return ''; } }

const MARK = { ok: '[正常]', warn: '[注意]', bad: '[有问题]', off: '[不适用]' };
function formatReport(result, options = {}) {
  const pad = n => String(n).padStart(2, '0');
  const d = new Date(result.at || Date.now());
  const when = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const c = result.counts || {};
  const lines = [`AI Hub 环境体检${result.version ? ' · v' + result.version : ''} · ${when}`,
    `结果：正常 ${c.ok || 0} · 注意 ${c.warn || 0} · 有问题 ${c.bad || 0}${c.off ? ' · 不适用 ' + c.off : ''}`, ''];
  const order = { bad: 0, warn: 1, ok: 2, off: 3 };
  for (const item of [...(result.items || [])].sort((a, b) => order[a.status] - order[b.status])) {
    lines.push(`${MARK[item.status] || '[?]'} ${item.name}：${item.detail}`);
    if (item.status !== 'ok' && item.status !== 'off' && item.cause) lines.push(`    原因：${item.cause}`);
    if (item.status !== 'ok' && item.status !== 'off' && item.raw) lines.push(`    原始信息：${String(item.raw).replace(/\s+/g, ' ').slice(0, 240)}`);
  }
  lines.push('', `系统：Windows ${os.release()} · ${os.arch()}`);
  return sanitize(lines.join('\n'), options);
}

module.exports = { ITEM_TIMEOUT_MS, STATUS, STATUS_LABEL, runEnvCheck, probeList, formatReport, sanitize, parseVersion, runVersion, withTimeout };
