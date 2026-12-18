'use strict';
// 精简 / 标准卡片后台的独立配置目录（2026-12-14 产品负责人拍板方案 A）。
//
// 定因（黄区 1.2616.01 实测）：CodeAgent 每条 Bash 命令前都把「配置目录/projects」（会话记录）整棵扫一遍，
// 约每 1,000 个条目 0.09 秒；黄区 2.16 万条目 ≈ 每条命令 2 秒，原生 CodeAgent 一样慢。CodeAgent 本体加密，没有开关可关。
// 会话记录目录跟的是 serve 的 --config-dir（只改 CODEAGENT3_CONFIG_DIR 不行，已实测）。
//
// 做法：卡片共享后台的 --config-dir 与 CODEAGENT3_CONFIG_DIR 都指向 Hub 数据目录里的独立目录 D（每个账号一个）：
//   - D/projects 是 D 自己的真实目录，只放卡片会话的记录（原生 CodeAgent 的记录不受影响）；
//   - 其余子目录用目录联接指回真实配置目录，文件用硬链接（同一个文件两个入口，不复制内容）：插件、技能、设置、登录都与原来同一份。
// 真 serve 实测：每条命令 2.2～3.2 秒 → 0.12～0.59 秒；登录正常；用户自己的 hook 照常跑。
//
// 338 首发默认关闭（2026-12-15 合车审查 P1-2：卡片会话记录只在 D 里，回退到不认识 D 的旧版续聊会断）。
// 2026-12-17 产品负责人拍板改成默认自动：338 起各版本即使开关关着，续聊、改回终端、分支前也会把 D 里最全的一份复制回账号目录
// （ensureResumable，runDir = 账号目录），所以只有退回 337 及更早才会断（已知限制）。
// 不设 AI_HUB_CODEAGENT_CARD_HISTORY（或设成空）= 自动；=1 强制启用；=auto 自动；其他值（如 0、off）关闭——用户自己设过的值照旧。
// 登录文件的安全：硬链接只有在「原地改写」时两边才同步，整个替换文件就会分叉。所以自动模式：
//   以这台电脑上最近一次观察到的写法为准——登录文件号没变、到期时间往后推（原地续期）才启用 D；
//   文件号变了（整个替换：续期、重新登录、换号都算）就不启用，卡片照旧直接用真实配置目录，和改动前一样。
//   真实配置目录里没有登录文件（没登录、刚在原生里退出）也不启用，免得用上 D 里残留的旧登录。
//   AI_HUB_CODEAGENT_CARD_HISTORY 不设或 =auto 自动，=1 强制启用，其他值关闭。
// 每次后台启动前、运行中每分钟各核对一次链接：真实目录新增的项补链，被整个替换过的文件（Hub 写设置是先写临时文件再改名）重新链回，
// 真实目录删掉的项 D 里也删（删不掉的留在清单里下次再删）；登录、设置文件链不上就不用 D。
// 同一个会话可能在几处有记录（真实目录、D，以及 D 的归档）：恢复前取最全的一份放到后台实际用的位置（只在「较短的是较长的开头」时覆盖，
// 两份各自续写过的就都留着、只记一行）；读记录的各处也取最全的一份。挪动、复制都不覆盖另一份各自续写过的记录。
// 不自动归档（2026-12-15 产品负责人选「关掉自动归档、带已知问题先用」）：pruneCardHistory 留着备用，没有地方自动调用；归档里已有的照样能恢复。
//
// 已知限制（都只在少见情况下出现，按 2026-12-15「复审分轻重」记下、不再追修）：
//   1. 同一个对话在终端和卡片之间来回切、期间 D 又开开关关，两处可能各自续写：两份都留着，按后台所在处那份接着用；历史分支遇到这种会话直接说明原因、不分支。
//   2. 卡片后台在跑时退出登录或换号：这台后台继续用已加载的登录，直到闲置退出（与原生一样）；下一代后台按启动前的核对决定。
//   3. 复制会话记录失败（文件被占用、磁盘满）时，这次可能接上较旧的上下文，只记一行日志。
//   4. 有人手工把数据目录里的链接、文件夹换成别的类型：只核对了主要路径（D 本身、会话记录目录、归档目录），没有逐项防到底。
//   5. D/projects 只增不减：每个卡片会话约 7 个文件，每 1,000 个文件每条命令多约 0.09 秒（攒到上万个才明显）。
//   6. 卡片后台续期时若整个替换了登录文件（自动模式只在观察到原地续期后才启用 D，很少见），两边登录会分叉：
//      发现后记下、这个账号之后自动模式都不用 D；不改用户自己的登录文件，最坏原生 CodeAgent 要重登一次。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT_NAME = 'codeagent-card-config';
const HISTORY = 'projects';
const CREDS = '.credentials.json';
const SOURCE_MARK = '.hub-card-source.json';
const KEEP_DAYS = 14;
const PRUNE_EVERY_MS = 24 * 3600_000;
const CRITICAL = /^(?:\.credentials\.json|settings(?:\.local)?\.json)$/i;
const SID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const sha = (text, n = 12) => crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, n);
const strip = p => String(p || '').replace(/^\\\\\?\\/, '');
const lower = p => path.resolve(strip(p)).toLowerCase();
const samePath = (a, b) => !!a && !!b && lower(a) === lower(b);
const inside = (child, parent) => { const rel = path.relative(lower(parent), lower(child)); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel); };
const realOf = (p, fsModule = fs) => { try { return fsModule.realpathSync.native ? fsModule.realpathSync.native(p) : fsModule.realpathSync(p); } catch { return ''; } };
const hubDataDir = () => { try { return require('./data-dir').getHubDataDir(); } catch { return ''; } };

function mode(env = process.env) {
  const v = String(env.AI_HUB_CODEAGENT_CARD_HISTORY || '').trim();
  if (!v) return 'auto'; // 2026-12-17 起不设 = 自动（见文件头）
  return v === '1' ? 'on' : v.toLowerCase() === 'auto' ? 'auto' : 'off';
}
function rootOf(dataDir) { return path.join(String(dataDir || ''), 'runtime', ROOT_NAME); }
function tagOf(configDir) { return sha(lower(configDir)); }
function cardDirFor(configDir, dataDir) { return path.join(rootOf(dataDir), tagOf(configDir)); }
function archiveDirFor(configDir, dataDir) { return cardDirFor(configDir, dataDir) + '-archive'; }
function watchFileFor(configDir, dataDir) { return path.join(rootOf(dataDir), `renewal-${tagOf(configDir)}.json`); }

// 文件身份（卷号 + 文件号）：硬链接还连着 = 同一个身份。
function fileId(file, fsModule = fs) {
  try { const st = fsModule.statSync(file, { bigint: true }); return `${st.dev}:${st.ino}`; } catch { return ''; }
}
// 登录文件的元信息：同一个文件句柄上取身份和到期时间（两步之间被替换也不会拼错）；不读、不回令牌内容。
function credMeta(file, fsModule = fs) {
  let fd;
  try { fd = fsModule.openSync(file, 'r'); } catch { return null; }
  try {
    const st = fsModule.fstatSync(fd, { bigint: true });
    const raw = JSON.parse(String(fsModule.readFileSync(fd, 'utf8')).replace(/^\uFEFF/, ''));
    if (!raw || typeof raw !== 'object') return null;
    const keys = Object.keys(raw).filter(k => raw[k] && typeof raw[k] === 'object');
    const key = keys.find(k => /OAuth$/.test(k)) || keys.find(k => /oauth$/i.test(k) && k !== 'claudeAiOauth');
    const exp = key ? Number(raw[key].xAuthExpires || raw[key].expiresAt) || 0 : 0;
    return { id: `${st.dev}:${st.ino}`, exp };
  } catch { return null; } finally { try { fsModule.closeSync(fd); } catch { /* 已关 */ } }
}

function readJson(file, fsModule) { try { return JSON.parse(fsModule.readFileSync(file, 'utf8')); } catch { return null; } }
function writeJsonAtomic(file, value, fsModule) {
  fsModule.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fsModule.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  try { fsModule.renameSync(tmp, file); }
  catch (error) { try { fsModule.unlinkSync(tmp); } catch { /* 已不在 */ } throw error; }
}

// 观察真实登录文件的写法，返回最近一次的结论：'in-place'（原地续期）/ 'replaced'（整个替换）/ ''（还没观察到）。每个账号一个记录文件。
function observeRenewal({ configDir, dataDir, fsModule = fs, now = Date.now() } = {}) {
  if (!configDir || !dataDir) return '';
  const file = watchFileFor(configDir, dataDir);
  const prev = readJson(file, fsModule) || {};
  const cur = credMeta(path.join(configDir, CREDS), fsModule);
  if (!cur || !cur.id) return prev.verdict || '';
  let verdict = prev.verdict || '';
  if (prev.id && cur.id !== prev.id) verdict = 'replaced';
  else if (prev.id && prev.exp && cur.exp > prev.exp) verdict = 'in-place';
  // 卡片后台自己整个替换过登录文件（forked）：这是 D 本身会让登录分叉的直接证据，之后真实目录再原地续期也不翻回来。
  if (prev.forked) verdict = 'replaced';
  const next = { id: cur.id, exp: cur.exp, verdict, at: verdict !== (prev.verdict || '') ? now : (prev.at || now) };
  if (prev.forked) next.forked = prev.forked;
  if (JSON.stringify(next) !== JSON.stringify(prev)) { try { writeJsonAtomic(file, next, fsModule); } catch { /* 下次再记 */ } }
  return verdict;
}
// 发现卡片这边的登录文件比真实的新（卡片后台整个替换过它）：记下，这个账号之后自动模式都不用 D（强制启用 =1 不受影响）。
function markReplaced({ configDir, dataDir, fsModule = fs, now = Date.now() }) {
  const file = watchFileFor(configDir, dataDir);
  try { writeJsonAtomic(file, { ...(readJson(file, fsModule) || {}), verdict: 'replaced', at: now, forked: now }, fsModule); } catch { /* 下次再记 */ }
}

// D 必须是 Hub 自己建的真实目录：本身不是联接，实际位置就在 <数据目录>/runtime/codeagent-card-config 下。
function isOwnCardDir(dir, dataDir, fsModule = fs) {
  try {
    const st = fsModule.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const root = rootOf(dataDir);
    const rootSt = fsModule.lstatSync(root);
    if (!rootSt.isDirectory() || rootSt.isSymbolicLink()) return false;
    const real = realOf(dir, fsModule), rootReal = realOf(root, fsModule), dataReal = realOf(dataDir, fsModule);
    return !!real && !!rootReal && !!dataReal && samePath(path.dirname(real), rootReal) && inside(rootReal, dataReal);
  } catch { return false; }
}
// 某个会话记录目录必须是真实目录（不是联接），实际位置就是 <parent>/projects，不能被引到别处（复核 P1-6）。
function ownHistoryDir(parent, fsModule = fs) {
  const hist = path.join(parent, HISTORY);
  try {
    const st = fsModule.lstatSync(hist);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    return samePath(realOf(hist, fsModule), path.join(realOf(parent, fsModule), HISTORY));
  } catch { return false; }
}
// 只摘链接本身（联接、符号链接）；不是链接的一概不动。
function dropLink(p, fsModule) {
  const st = fsModule.lstatSync(p);
  if (!st.isSymbolicLink()) return false;
  try { fsModule.rmdirSync(p); } catch { fsModule.unlinkSync(p); }
  return true;
}

// 建 / 补 D 的链接。返回 { ok, issue, credNewerInCard }。
// 清单（D/.hub-card-source.json 的 linked）记下链过的名字：真实目录里删掉的项，D 里对应的链接或硬链接名也删；删不掉的留在清单里下次再删。
// CodeAgent 只在 D 里自己建的文件不在清单里，原样留着。登录、设置文件链不上就返回失败（不用 D）。
function syncCardDir({ configDir, dir, fsModule = fs }) {
  const real = path.resolve(configDir);
  let entries;
  try { entries = fsModule.readdirSync(real, { withFileTypes: true }); } catch (error) { return { ok: false, issue: '读不了配置目录：' + (error?.code || error?.message) }; }
  fsModule.mkdirSync(path.join(dir, HISTORY), { recursive: true });
  if (!ownHistoryDir(dir, fsModule)) return { ok: false, issue: '独立目录里的会话记录目录不是它自己的真实目录' };
  const markFile = path.join(dir, SOURCE_MARK);
  const mark = readJson(markFile, fsModule) || {};
  const before = new Set((Array.isArray(mark.linked) ? mark.linked : []).map(n => String(n).toLowerCase()));
  const present = new Set();
  const linked = [];
  const missed = [];
  let credNewerInCard = false;
  for (const e of entries) {
    const name = e.name;
    const key = name.toLowerCase();
    if (key === HISTORY || key === SOURCE_MARK.toLowerCase()) continue;
    present.add(key);
    const target = path.join(real, name), link = path.join(dir, name);
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) { try { isDir = fsModule.statSync(target).isDirectory(); } catch { continue; } }
    let st = null;
    try { st = fsModule.lstatSync(link); } catch { st = null; }
    try {
      if (isDir) {
        if (st && st.isSymbolicLink()) {
          let to = '';
          try { to = fsModule.readlinkSync(link); } catch { to = ''; }
          if (samePath(to, target)) { linked.push(name); continue; }
          dropLink(link, fsModule);
        } else if (st) {
          // D 里有同名真实目录（CodeAgent 早先自己建的）：空的就删掉改链回真实目录（账号目录后来装的技能、插件卡片也看得到，
          // 2026-12-17 审查已知限制 1）；不空的原样留着（rmdir 只删得掉空目录）。
          try { fsModule.rmdirSync(link); } catch { continue; }
        }
        fsModule.symlinkSync(target, link, 'junction');
        linked.push(name);
      } else {
        if (st && st.isSymbolicLink()) dropLink(link, fsModule);
        else if (st && st.isFile()) {
          if (fileId(link, fsModule) && fileId(link, fsModule) === fileId(target, fsModule)) { linked.push(name); continue; } // 硬链接还连着
          if (key === CREDS) {
            const mine = credMeta(link, fsModule), theirs = credMeta(target, fsModule);
            // 卡片这边续期过、比真实的新：不覆盖它（不丢新令牌），本次不用 D。
            if (mine && mine.exp && (!theirs || !theirs.exp || mine.exp > theirs.exp)) { credNewerInCard = true; linked.push(name); continue; }
          }
          fsModule.unlinkSync(link); // 分叉的副本只是 D 里的一个名字，真实那份不动
        } else if (st) { if (CRITICAL.test(name)) missed.push(name); continue; } // D 里同名的是目录：不动；登录、设置这样就算没链上（Codex 第二轮 P1-4）
        fsModule.linkSync(target, link);
        linked.push(name);
      }
    } catch { missed.push(name); if (before.has(key)) linked.push(name); }
  }
  // 清单里有、真实目录里已经没有的：删 D 里对应的链接 / 硬链接名（只删 D 里的名字）；删不掉的留在清单里。
  let own = [];
  try { own = fsModule.readdirSync(dir); } catch { own = []; }
  for (const key of before) {
    if (present.has(key)) continue;
    const name = own.find(n => n.toLowerCase() === key);
    if (!name) continue;
    const p = path.join(dir, name);
    try {
      const st = fsModule.lstatSync(p);
      if (st.isSymbolicLink()) dropLink(p, fsModule);
      else if (st.isFile()) fsModule.unlinkSync(p);
    } catch { linked.push(name); if (CRITICAL.test(name)) missed.push(name); }
  }
  try { writeJsonAtomic(markFile, { configDir: real, linked }, fsModule); } catch { /* 下次再记 */ }
  if (credNewerInCard) return { ok: false, issue: '卡片后台续期后登录文件与原来的分叉了', credNewerInCard };
  const critical = missed.filter(n => CRITICAL.test(n));
  if (critical.length) return { ok: false, issue: '关键文件链不上：' + critical.join('、') };
  return { ok: true, issue: missed.length ? `有 ${missed.length} 项没链上` : '' };
}

// 卡片后台启动前调用：返回 { dir, issue }。dir 为空 = 照旧用真实配置目录。
function prepareCardConfigDir({ configDir, dataDir, env = process.env, platform = process.platform, fsModule = fs, now = Date.now() } = {}) {
  const m = mode(env);
  if (m === 'off' || platform !== 'win32' || !configDir || !dataDir) return { dir: '', issue: '' };
  const verdict = observeRenewal({ configDir, dataDir, fsModule, now });
  if (m === 'auto' && verdict !== 'in-place') return { dir: '', issue: verdict === 'replaced' ? '登录文件被整个替换过，不用独立目录' : '' };
  // 没有登录文件（没登录、刚在原生里退出）：不用 D，免得用上 D 里残留的旧登录（复核 P1-2）；D 已经建过就顺手核对一遍，把它的登录名字也删掉。
  let loggedIn = false;
  try { loggedIn = fsModule.statSync(path.join(configDir, CREDS)).isFile(); } catch { loggedIn = false; }
  // 硬链接不能跨盘。
  if (path.parse(path.resolve(dataDir)).root.toLowerCase() !== path.parse(path.resolve(configDir)).root.toLowerCase()) {
    return { dir: '', issue: 'Hub 数据目录和 CodeAgent 配置目录不在同一个盘' };
  }
  const dir = cardDirFor(configDir, dataDir);
  if (!loggedIn && !fsModule.existsSync(dir)) return { dir: '', issue: '配置目录里没有登录文件' };
  try {
    fsModule.mkdirSync(dir, { recursive: true });
    if (!isOwnCardDir(dir, dataDir, fsModule)) return { dir: '', issue: '独立配置目录的实际位置不在 Hub 数据目录里' };
    const rd = realOf(dir, fsModule), rc = realOf(configDir, fsModule);
    if (!rd || !rc || samePath(rd, rc) || inside(rd, rc) || inside(rc, rd)) return { dir: '', issue: '独立配置目录和配置目录位置重叠' };
    const synced = syncCardDir({ configDir, dir, fsModule });
    if (!loggedIn) return { dir: '', issue: '配置目录里没有登录文件' };
    if (synced.credNewerInCard) markReplaced({ configDir, dataDir, fsModule, now });
    if (!synced.ok) return { dir: '', issue: synced.issue };
    // 不在这里归档旧会话（2026-12-15 关掉自动归档，见文件头）。
    return { dir, issue: synced.issue };
  } catch (error) {
    return { dir: '', issue: '独立配置目录准备失败：' + String(error?.code || error?.message || error).slice(0, 80) };
  }
}

// 这个配置目录对应的「另一处」：真实目录 → 它的独立目录（若有）；独立目录 → 它的真实目录。
function peerDirOf(configDir, { dataDir = '', fsModule = fs } = {}) {
  if (!configDir) return '';
  const marked = readJson(path.join(configDir, SOURCE_MARK), fsModule);
  if (marked && marked.configDir) return String(marked.configDir);
  const root = dataDir || hubDataDir();
  if (!root) return '';
  const dir = cardDirFor(configDir, root);
  try { return fsModule.statSync(path.join(dir, HISTORY)).isDirectory() ? dir : ''; } catch { return ''; }
}

// 这个账号配置目录在 Hub 数据目录里的另外两处会话记录目录（独立目录、归档的 projects，存在才列）。
// 读记录的各处（恢复列表、全文搜索、Token 统计、休眠卡片的历史）都要连同这两处一起看：卡片会话的记录可能只在这里
// （2026-12-17 默认自动后的审查 P1）。开关关着也照样列，回退、关掉开关后已有的卡片会话照样找得到。
// all：不管建没建过都列（启动时定下、之后不再重算的根目录清单用，如全文搜索）。
function cardHistoryRoots(configDir, { dataDir = '', fsModule = fs, all = false } = {}) {
  const root = dataDir || hubDataDir();
  if (!configDir || !root) return [];
  const out = [];
  for (const dir of [cardDirFor(configDir, root), archiveDirFor(configDir, root)]) {
    const p = path.join(dir, HISTORY);
    if (all) { out.push(p); continue; }
    try { if (fsModule.statSync(p).isDirectory()) out.push(p); } catch { /* 没建过 */ }
  }
  return out;
}
// 会话 <sid> 最全的一份记录（账号目录、独立目录、归档三处取最长的，见 authoritative）；哪里都没有返回 null。
function bestSessionCopy({ configDir, dataDir = '', cwd = '', sessionId, fsModule = fs } = {}) {
  if (!configDir || !SID_RE.test(String(sessionId || ''))) return null;
  const copies = sessionCopies({ configDir, dataDir: dataDir || hubDataDir(), cwd, sessionId, fsModule });
  return authoritative(copies, fsModule).best;
}

// 账号目录里这个会话的记录比独立目录 / 归档里的短（或没有）：续接前同步失败时据此拦住，不按新会话或旧副本启动（审查 P0-1）。
function accountCopyBehind({ configDir, dataDir = '', cwd = '', sessionId, fsModule = fs } = {}) {
  const best = bestSessionCopy({ configDir, dataDir, cwd, sessionId, fsModule });
  if (!best || best.where === 'real') return false;
  let have = -1;
  try { have = fsModule.statSync(path.join(configDir, HISTORY, best.proj, sessionId + '.jsonl')).size; } catch { have = -1; }
  return have < best.size;
}

// 会话 <sid> 的记录在某个 projects 下的哪个子目录（按工作目录推算的名字优先，找不到再逐个看）。
function findProjectDir(base, cwd, sessionId, fsModule = fs) {
  const forms = [String(cwd || '').replace(/[^A-Za-z0-9]/g, '-'), path.resolve(String(cwd || '.')).replace(/[^\p{L}\p{N}]/gu, '-')];
  for (const slug of forms) { if (cwd && slug && fsModule.existsSync(path.join(base, slug, sessionId + '.jsonl'))) return slug; }
  let dirs = [];
  try { dirs = fsModule.readdirSync(base); } catch { return ''; }
  return dirs.find(d => fsModule.existsSync(path.join(base, d, sessionId + '.jsonl'))) || '';
}
// 较短的那份是不是较长那份的开头（会话记录只往后追加：是开头 = 同一条线，只是没跟上）。
function isPrefixFile(shortFile, longFile, fsModule = fs) {
  try {
    const a = fsModule.readFileSync(shortFile), b = fsModule.readFileSync(longFile);
    return a.length <= b.length && b.subarray(0, a.length).equals(a);
  } catch { return false; }
}
// 一个会话在真实目录、独立目录、归档三处的记录。
function sessionCopies({ configDir, dataDir, cwd, sessionId, fsModule = fs }) {
  const places = [['real', path.join(configDir, HISTORY)]];
  if (dataDir) places.push(['card', path.join(cardDirFor(configDir, dataDir), HISTORY)], ['archive', path.join(archiveDirFor(configDir, dataDir), HISTORY)]);
  const out = [];
  for (const [where, base] of places) {
    const proj = findProjectDir(base, cwd, sessionId, fsModule);
    if (!proj) continue;
    const file = path.join(base, proj, sessionId + '.jsonl');
    let st;
    try { st = fsModule.statSync(file); } catch { continue; }
    out.push({ where, base, proj, file, size: st.size, mtime: st.mtimeMs });
  }
  return out;
}
// 最全的一份：最长的；其余都得是它的开头，否则算分叉（各自续写过）。
function authoritative(copies, fsModule = fs) {
  if (!copies.length) return { best: null, diverged: false };
  // 一样全时优先独立目录、其次归档（归档本来就是从独立目录挪出去的，挪回去不留重复的旧副本），最后看修改时间。
  const rank = { card: 2, archive: 1, real: 0 };
  const sorted = [...copies].sort((a, b) => b.size - a.size || rank[b.where] - rank[a.where] || b.mtime - a.mtime);
  const best = sorted[0];
  return { best, diverged: sorted.slice(1).some(c => !isPrefixFile(c.file, best.file, fsModule)) };
}
// 挪一个会话（同名子目录先挪、主记录后挪；主记录挪不动就把子目录挪回去，不留半截）。返回是否挪了。
// 目标处已有一份、且不是这份的开头（各自续写过）：不覆盖，两份都留着（Gemini 第二轮 P1-1）。
function moveSession(fromBase, toBase, proj, sessionId, fsModule = fs) {
  const fromDir = path.join(fromBase, proj), toDir = path.join(toBase, proj);
  const fromSub = path.join(fromDir, sessionId), toSub = path.join(toDir, sessionId);
  const fromMain = path.join(fromDir, sessionId + '.jsonl'), toMain = path.join(toDir, sessionId + '.jsonl');
  if (fsModule.existsSync(toMain) && !isPrefixFile(toMain, fromMain, fsModule)) return false;
  fsModule.mkdirSync(toDir, { recursive: true });
  let subMoved = false;
  if (fsModule.existsSync(fromSub) && !fsModule.existsSync(toSub)) { fsModule.renameSync(fromSub, toSub); subMoved = true; }
  try { if (fsModule.existsSync(fromMain)) fsModule.renameSync(fromMain, toMain); }
  catch (error) { if (subMoved) { try { fsModule.renameSync(toSub, fromSub); } catch { /* 留在新位置，恢复时会认领 */ } } throw error; }
  return true;
}
// 复制一个会话到目标位置：主记录先写临时文件再改名（覆盖较短的旧副本），同名子目录整体覆盖复制。
// 主记录先复制（2026-12-17 审查 P0-1）：子目录（子任务、附件）里某个文件复制失败，不能连累主记录没复制过去、续接成空会话；
// 子目录复制失败只记一行，下次恢复时 adoptSessionDir 再认领。
function copySession(fromBase, toBase, proj, sessionId, fsModule = fs) {
  const toDir = path.join(toBase, proj);
  fsModule.mkdirSync(toDir, { recursive: true });
  const toMain = path.join(toDir, sessionId + '.jsonl');
  const tmp = `${toMain}.${process.pid}.tmp`;
  fsModule.copyFileSync(path.join(fromBase, proj, sessionId + '.jsonl'), tmp);
  fsModule.renameSync(tmp, toMain);
  const fromSub = path.join(fromBase, proj, sessionId), toSub = path.join(toDir, sessionId);
  try { if (fsModule.existsSync(fromSub)) fsModule.cpSync(fromSub, toSub, { recursive: true, force: true }); }
  catch (error) { console.warn('[codeagent-card-home] 会话子目录复制不全，主记录已复制：', sessionId, error?.code || error?.message); }
}
// 别处还留着、目标位置缺的同名子目录（上次挪到一半）：认领过来（归档里的挪，别处的复制）。
function adoptSessionDir(copiesBases, runBase, proj, sessionId, fsModule = fs) {
  const want = path.join(runBase, proj, sessionId);
  if (fsModule.existsSync(want)) return;
  for (const [where, base] of copiesBases) {
    if (samePath(base, runBase)) continue;
    const sub = path.join(base, proj, sessionId);
    if (!fsModule.existsSync(sub)) continue;
    fsModule.mkdirSync(path.join(runBase, proj), { recursive: true });
    if (where === 'archive') fsModule.renameSync(sub, want); else fsModule.cpSync(sub, want, { recursive: true, force: false });
    return;
  }
}

// 恢复卡片会话前：保证 serve 实际用的配置目录里是这个会话最全的记录（CodeAgent 只在自己的 projects 里找）。
// 返回 'present'（本来就是最全的）、'copied'（从另一处复制过来）、'restored'（从归档挪回）、'diverged'（两份各自续写过，都留着）或 ''（哪里都没有）。
function ensureResumable({ configDir, runDir, cwd, sessionId, dataDir = '', fsModule = fs } = {}) {
  if (!runDir || !configDir || !SID_RE.test(String(sessionId || ''))) return '';
  const root = dataDir || hubDataDir();
  const copies = sessionCopies({ configDir, dataDir: root, cwd, sessionId, fsModule });
  if (!copies.length) return '';
  const runBase = path.join(runDir, HISTORY);
  const bases = [['real', path.join(configDir, HISTORY)], ...(root ? [['card', path.join(cardDirFor(configDir, root), HISTORY)], ['archive', path.join(archiveDirFor(configDir, root), HISTORY)]] : [])];
  let { best, diverged } = authoritative(copies, fsModule);
  const mine = copies.find(c => samePath(c.base, runBase));
  if (diverged) {
    console.warn('[codeagent-card-home] 会话记录在两处各自续写过，两份都留着，这次用后台所在处的那份：', sessionId);
    if (mine) return 'diverged';
  }
  let result = 'present';
  if (best.where === 'archive' && root) {
    // 归档的先挪回独立目录（它原来的位置）；独立目录里有一份各自续写过的就不挪（两份都留着），直接从归档复制到后台所在处。
    const cardBase = path.join(cardDirFor(configDir, root), HISTORY);
    if (moveSession(best.base, cardBase, best.proj, sessionId, fsModule)) {
      best = { ...best, where: 'card', base: cardBase, file: path.join(cardBase, best.proj, sessionId + '.jsonl') };
      try { const t = new Date(); fsModule.utimesSync(best.file, t, t); } catch { /* 只是防再归档 */ }
      result = 'restored';
    }
  }
  if (!samePath(best.base, runBase) && !(mine && mine.size >= best.size)) {
    copySession(best.base, runBase, best.proj, sessionId, fsModule);
    result = result === 'restored' ? 'restored' : 'copied';
  }
  // 分叉时别处的同名子目录属于另一条线，不认领。
  // 子目录（子任务、附件）认领失败不影响主记录已就位，只记一行（审查 P0-1：不能因此让调用方当成整体失败）。
  if (!diverged) {
    try { adoptSessionDir(bases, runBase, (mine && mine.size >= best.size ? mine : best).proj, sessionId, fsModule); }
    catch (error) { console.warn('[codeagent-card-home] 会话子目录认领失败，主记录已就位：', sessionId, error?.code || error?.message); }
  }
  return diverged ? 'diverged' : result;
}

// Hub 会话记录（所有窗口共用的 <数据目录>/sessions）里引用到的会话号；读不全返回 null（这次不归档）。
function referencedSessionIds(dataDir, fsModule = fs) {
  const dir = path.join(dataDir, 'sessions');
  let names;
  try { names = fsModule.readdirSync(dir); } catch (error) { return error?.code === 'ENOENT' ? new Set() : null; }
  const ids = new Set();
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    let text;
    try { text = fsModule.readFileSync(path.join(dir, n), 'utf8'); } catch { return null; }
    for (const m of text.matchAll(UUID_RE)) ids.add(m[0].toLowerCase());
  }
  return ids;
}

// D/projects 里 14 天没动、且 Hub 任何会话都不再引用的会话，挪到归档目录；最多一天做一次。项目目录本身留着。
// 2026-12-15 起没有地方自动调用（见文件头），留着备用；归档里已有一份各自续写过的就不覆盖（moveSession 把关）。
function pruneCardHistory({ configDir, dataDir, fsModule = fs, now = Date.now(), keepDays = KEEP_DAYS } = {}) {
  const dir = cardDirFor(configDir, dataDir);
  const archive = archiveDirFor(configDir, dataDir);
  const stamp = path.join(rootOf(dataDir), tagOf(configDir) + '.pruned');
  try { if (now - fsModule.statSync(stamp).mtimeMs < PRUNE_EVERY_MS) return 0; } catch { /* 没做过 */ }
  if (!isOwnCardDir(dir, dataDir, fsModule) || !ownHistoryDir(dir, fsModule)) return 0;
  fsModule.mkdirSync(path.join(archive, HISTORY), { recursive: true });
  // 归档目录也必须是 Hub 自己的真实目录（不是联接），否则不归档（复核 P1-6）。
  try {
    const st = fsModule.lstatSync(archive);
    if (!st.isDirectory() || st.isSymbolicLink() || !samePath(path.dirname(realOf(archive, fsModule)), realOf(rootOf(dataDir), fsModule))) return 0;
  } catch { return 0; }
  if (!ownHistoryDir(archive, fsModule)) return 0;
  const referenced = referencedSessionIds(dataDir, fsModule);
  if (!referenced) return 0;
  const base = path.join(dir, HISTORY), archBase = path.join(archive, HISTORY);
  const cutoff = now - keepDays * 86400_000;
  let moved = 0;
  let projects = [];
  try { projects = fsModule.readdirSync(base, { withFileTypes: true }).filter(e => e.isDirectory() && !e.isSymbolicLink()).map(e => e.name); } catch { projects = []; }
  for (const proj of projects) {
    let names = [];
    try { names = fsModule.readdirSync(path.join(base, proj)); } catch { continue; }
    for (const name of names.filter(n => n.endsWith('.jsonl'))) {
      const sid = name.slice(0, -6);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid) || referenced.has(sid.toLowerCase())) continue;
      let newest = 0;
      try { newest = fsModule.statSync(path.join(base, proj, name)).mtimeMs; } catch { continue; }
      try { newest = Math.max(newest, fsModule.statSync(path.join(base, proj, sid)).mtimeMs); } catch { /* 没有同名子目录 */ }
      if (newest >= cutoff) continue;
      try { moveSession(base, archBase, proj, sid, fsModule); if (!fsModule.existsSync(path.join(base, proj, name))) moved += 1; } catch { /* 正在用或挪不动：下次再说 */ }
    }
  }
  try { fsModule.writeFileSync(stamp, String(now)); } catch { /* 下次再做 */ }
  return moved;
}

module.exports = { ROOT_NAME, HISTORY, KEEP_DAYS, mode, rootOf, tagOf, cardDirFor, archiveDirFor, watchFileFor, fileId, credMeta, observeRenewal, markReplaced,
  syncCardDir, prepareCardConfigDir, peerDirOf, cardHistoryRoots, bestSessionCopy, accountCopyBehind, ensureResumable, pruneCardHistory, isOwnCardDir, sessionCopies, authoritative, isPrefixFile, referencedSessionIds };
