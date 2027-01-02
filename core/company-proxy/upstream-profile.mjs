// Where the company upstream lives and how to sign for it.
//
// Upstream values are taken from explicit configuration, an optional legacy adapter,
// or the product's reviewed native-protocol.json defaults. CodeAgent itself is still required.
//   1. <Hub data>/company-model-proxy/upstream.json (written by the user or an admin);
//   2. the CodeAgent model-adapter package already on this computer (read-only: a few
//      text files are listed out of the archive with tar; package code is not executed
//      except when upstream.json explicitly selects the legacy adapter signer);
//   3. CodeAgent's install registration (version) and the default personal login path.
// By default the Hub-owned native binding signs through the installed CodeAgent runtime;
// the adapter archive is optional. Any missing upstream fact is reported by name.
// Legacy adapters do not always spell their URLs out: the model endpoint host carries the zone
// letter and is assembled from a template or constants. The scan resolves such expressions from same-file string
// literals and the zone, and never guesses between two candidate hosts. The identity endpoint is the URL whose
// path ends with the adapter's identity function name (IDENTITY_FUNCTION); the identity response fields are the
// ones that function reads (scanIdentityFields).
// Zone (blue / green / yellow; each employee belongs to exactly one): the adapter itself never detects it
// (Q-1106-09: index.js zone is a volatile DSH config option, default green). Hub takes, in order:
//   1. upstream.json "zone" (the Settings dropdown writes it, with zoneChosenBy "settings");
//   2. CodeAgent's own cache of it (Q-1106-09 r2: the CLI takes the region letter from the user-detail answer
//      and caches it in <CodeAgent data dir>\.cac.json, copy in <home>\.cac.json): the zone word
//      (ZONE_CACHE_FIELDS.word), then the region letter (ZONE_CACHE_FIELDS.letter, y/g/b). Only these two
//      fields are read from that file; nothing else in it is used or recorded;
//   3. the region letter in the identity answer the proxy itself receives (server.mjs, zoneOverride);
//   4. nothing -> ZONE_UNKNOWN and Settings asks the user to choose. Hub never falls back to a default zone.
// profile.sources names a category and file per value (config:upstream.json, adapter:index.js,
// welink:<file>, registry:Uninstall, codeagent:<file>:<key>...); errors carry .diagnostics { sources, tried,
// personalCredentialFile, codeagentVersion } with no URL or path text.
//
// Signer cache: the file codeagent-version-stamp ("<CodeAgent version>\n<digits>\n"). Existing caches are
// reused read-only; lookup order, the first cache matching the installed CodeAgent version wins:
//   1. <Hub data>/company-model-proxy/signer-cache
//   2. the adapter's own data dir: $<cache variable named in the adapter> if set, else <home>/.dsh/hw-llm-adapter/data
//   3. CodeAgent's own data dir ($CODEAGENT3_CONFIG_DIR, else <home>/.cac), if it holds the same stamp file
//   4. signerCacheDir in upstream.json
//   5. the prototype's cache (%TEMP%/20261106-native-stamp-codex-v1/native-run/signer-cache), last resort
// upstream.json "reuseSignerCaches": false limits the lookup to (1) (an admin or acceptance run that wants Hub's own cache).
// When none matches (first use, or CodeAgent was upgraded), Hub probes the CodeAgent CLI (with one no-log retry; native-stamp.mjs:
// hidden console, fresh TEMP, signer log on), reads the build stamp from the signer log and writes the cache into (1);
// the signer then only reads that cache (signer-init.mjs blocks any CLI start). Not a login; no token is refreshed by Hub.
import { readFile, readdir, stat, mkdir, writeFile, lstat, rm, rename, unlink, rmdir } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { join, isAbsolute, basename, dirname, delimiter, resolve } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { initializeCacheOnlySigner } from './signer-init.mjs';
import { probeNativeStamp, writeStampCache, configDirOf } from './native-stamp.mjs';
import { createNativeSigner, findNativeRuntime, snapshotInstallTemp } from './native-signer.mjs';
import { isSignerVersion } from './version-format.mjs';
import { archiveSignerSuite, salvageExistingSignerSuite, listArchivedSuites, findReusableKoffi } from './signer-suites.mjs';
// 命令行在安装目录里的位置（新旧两种安装布局），各处共用（Issue #850）。
const cliPath = createRequire(import.meta.url)('./codeagent-cli-path.cjs');

const exec = promisify(execFile);
// The adapter's identity function name: only a clue to find the identity endpoint and its fields in the source.
export const IDENTITY_FUNCTION = 'getUserDetail';
export const CHAT_PATH = '/api/v2/chat/completions';
const FIELD = /^[A-Za-z_$][\w$]{0,63}$/;
const DEFAULT_CODEAGENT_DIR = 'C:\\Program Files\\CodeAgentCLI';
const STAMP_FILE = 'codeagent-version-stamp';
// The adapter's default data dir under the user's home (its own convention; no user name in it).
const ADAPTER_DATA_SEGMENTS = ['.dsh', 'hw-llm-adapter', 'data'];
// The prototype's cache from the first company run, reused read-only as the last candidate.
const PROTOTYPE_CACHE_SEGMENTS = ['20261106-native-stamp-codex-v1', 'native-run', 'signer-cache'];
const ADAPTER_FILE = /llm-adapter[^\\/]*\.tgz$/i;
const SYSTEM_TAR = 'C:\\Windows\\System32\\tar.exe';
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

export class ProfileError extends Error {
  constructor(code, message, missing = []) { super(message); this.code = code; this.missing = missing; }
}

const text = value => typeof value === 'string' && value.trim() ? value.trim() : '';
// path: exact path required; null: any path below the root.
function httpsUrl(value, path) {
  try {
    const url = new URL(value);
    const pathOk = path === null ? url.pathname.length > 1 : url.pathname === path;
    return url.protocol === 'https:' && pathOk && !url.username && !url.password && !url.search && !url.hash ? url.href : '';
  } catch { return ''; }
}

export async function readUserProfile(profileFile) {
  try {
    const parsed = JSON.parse((await readFile(profileFile, 'utf8')).replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw new ProfileError('PROFILE_INVALID', `上游配置文件格式不对：${profileFile}`);
  }
}

const HOST = /^[A-Za-z0-9.-]+(?::\d+)?$/;
const baseName = member => member.split('/').pop();
export const ZONE_NAMES = Object.freeze({ blue: '蓝区', green: '绿区', yellow: '黄区' });
const ZONES = new Set(Object.keys(ZONE_NAMES));
// CodeAgent's own cache of the zone (Q-1106-09 r2): file and the only two fields read from it.
export const ZONE_CACHE_FILE = '.cac.json';
export const ZONE_CACHE_FIELDS = Object.freeze({ word: 'enterpriseNetworkZoneCache', letter: ['enterpriseUserDetailCache', 'region'] });
export const ZONE_LETTERS = Object.freeze({ y: 'yellow', g: 'green', b: 'blue' });
export const zoneFromLetter = value => { const v = text(value).toLowerCase(); return Object.hasOwn(ZONE_LETTERS, v) ? ZONE_LETTERS[v] : ''; };

// String constants of one file: NAME = 'text' (const/let/var, object fields, exports). Used to
// resolve identifiers inside URL templates. Only plain literals, never evaluated code.
function stringConstants(body) {
  const map = new Map();
  for (const m of body.matchAll(/(?:\b(?:const|let|var)\s+|\b|['"])([A-Za-z_$][\w$]*)['"]?\s*[:=]\s*(['"`])([^'"`\n\$]{0,300})\2/g)) {
    if (!map.has(m[1])) map.set(m[1], m[3]);
  }
  return map;
}
const FIRST_LETTER = /\[\s*0\s*\]|charAt\(\s*0?\s*\)|s(?:lice|ubstring|ubstr)\(\s*0\s*,\s*1\s*\)/;
// Variables computed from the zone, e.g. `const z = (zone || "green")[0].toLowerCase();` -> 'letter'.
function zoneVariables(body) {
  const map = new Map();
  for (const m of body.matchAll(/(?:\b(?:const|let|var)\s+|^|[;{(\s])([A-Za-z_$][\w$]*)\s*=(?![=>])\s*([^;\n]{0,160})/gm)) {
    if (/\bzone\b/i.test(m[2])) map.set(m[1], FIRST_LETTER.test(m[2]) ? 'letter' : 'word');
  }
  return map;
}
const zoneWord = value => { const v = text(value).toLowerCase(); return ZONES.has(v) ? v : ''; };
const codeagentDataDir = (env, home) => text(env.CODEAGENT3_CONFIG_DIR) || (home ? join(home, '.cac') : '');

/**
 * Zone from CodeAgent's own cache (<data dir>\.cac.json, then <home>\.cac.json): the zone word first, then the
 * region letter. Only those two fields are taken from the parsed file. -> { zone, source } or { zone: '', tried }.
 * source: 'codeagent:.cac.json:word' | 'codeagent:.cac.json:letter' (home copy: 'codeagent:home/.cac.json:...').
 */
export async function detectCodeAgentZone({ env = process.env, home = text(env.USERPROFILE) || homedir() } = {}) {
  const dir = codeagentDataDir(env, home), tried = [], caches = [];
  const files = [];
  if (dir && isAbsolute(dir)) files.push({ file: join(dir, ZONE_CACHE_FILE), label: ZONE_CACHE_FILE });
  if (home && isAbsolute(home)) files.push({ file: join(home, ZONE_CACHE_FILE), label: 'home/' + ZONE_CACHE_FILE });
  if (!files.length) return { zone: '', tried: ['codeagent:(no data dir)'] };
  for (const { file, label } of files) {
    tried.push('codeagent:' + label);
    try {
      const s = await lstat(file);
      if (!s.isFile() || s.size > 4 * 1024 * 1024) continue;
      const parsed = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
      if (!parsed || typeof parsed !== 'object') continue;
      const [outer, inner] = ZONE_CACHE_FIELDS.letter;
      caches.push({ label, word: parsed[ZONE_CACHE_FIELDS.word], letter: parsed[outer]?.[inner] });
    } catch { /* unreadable: next */ }
  }
  for (const c of caches) { const zone = zoneWord(c.word); if (zone) return { zone, source: `codeagent:${c.label}:word`, tried }; }
  for (const c of caches) { const zone = zoneFromLetter(c.letter); if (zone) return { zone, source: `codeagent:${c.label}:letter`, tried }; }
  for (const c of caches) if (c.word !== undefined || c.letter !== undefined) tried.push(`codeagent:${c.label}:invalid`);
  return { zone: '', tried };
}

/** Plain words for Settings: which zone is used and where that came from. */
export function zoneText(info) {
  const name = ZONE_NAMES[info?.zone];
  if (!name) return '还没识别出你所在的区域（蓝区 / 绿区 / 黄区），请在下面选择。选错了，公司模型的请求会全部失败。';
  const source = String(info.source || '');
  if (source === 'settings') return `用的是${name}（你在这里选的）。`;
  if (source === 'config:upstream.json') return `用的是${name}（来自 Hub 数据目录里的上游配置 upstream.json）。`;
  if (/^codeagent:/.test(source)) return `已从 CodeAgent 识别为${name}（CodeAgent 登录时记下的区域）。`;
  if (source === 'identity:region') return `已从 CodeAgent 识别为${name}（公司身份接口返回的区域）。`;
  return `用的是${name}。`;
}
// Resolves a URL expression piece by piece: string literals stay, ${expr} / + expr + pieces are
// looked up as same-file string constants, and anything computed from the zone becomes its letter or word.
function resolvePieces(pieces, { constants, zoneVars }, zone) {
  let out = '';
  for (const piece of pieces) {
    if (piece.literal !== undefined) { out += piece.literal; continue; }
    const expr = piece.expr.trim();
    if (constants.has(expr)) { out += constants.get(expr); continue; }
    const kind = zoneVars.get(expr) || (/\bzone\b/i.test(expr) ? (FIRST_LETTER.test(expr) ? 'letter' : 'word') : '');
    if (kind) { if (!zone) return ''; out += kind === 'letter' ? zone[0] : zone; continue; }
    return '';
  }
  return out;
}
// Every https URL expression in a file: plain literals, template literals with ${...}, and
// 'a' + b + 'c' chains. Returns resolved text (possibly a bare origin) per expression.
function urlExpressions(body, zone) {
  const scope = { constants: stringConstants(body), zoneVars: zoneVariables(body) };
  const found = [];
  const keep = url => { if (url.startsWith('https://')) found.push(url); };
  for (const m of body.matchAll(/`([^`\n]{1,400})`/g)) {
    const pieces = [];
    let rest = m[1];
    while (rest) {
      const at = rest.indexOf('${');
      if (at < 0) { pieces.push({ literal: rest }); break; }
      pieces.push({ literal: rest.slice(0, at) });
      const end = rest.indexOf('}', at);
      if (end < 0) { pieces.length = 0; break; }
      pieces.push({ expr: rest.slice(at + 2, end) });
      rest = rest.slice(end + 1);
    }
    if (pieces.length) keep(resolvePieces(pieces, scope, zone));
  }
  const token = String.raw`(?:(['"])([^'"\n]{0,300})\1|([A-Za-z_$][\w$]*(?:\.[\w$]+)*(?:\[\s*0\s*\]|\.charAt\(\s*0?\s*\)|\.s(?:lice|ubstring|ubstr)\(\s*0\s*,\s*1\s*\))?))`;
  const piece = t => t[2] !== undefined ? { literal: t[2] } : { expr: t[3] };
  for (const m of body.matchAll(new RegExp(String.raw`${token}(?:\s*\+\s*${token})+`, 'g'))) {
    const pieces = [...m[0].matchAll(new RegExp(token, 'g'))].map(piece);
    keep(resolvePieces(pieces, scope, zone));
  }
  for (const m of body.matchAll(/(['"])(https:\/\/[^'"\s]{1,300})\1/g)) keep(m[2]);
  for (const value of scope.constants.values()) keep(value);
  return found;
}
// Every DNS label must start and end with a letter or digit: a fragment such as "https://chat.prod-z-" (the part
// before the zone letter) is not a host and never becomes a base origin.
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const parseHttps = value => { try { const u = new URL(value); return u.protocol === 'https:' && HOST.test(u.host) && u.hostname.split('.').every(l => LABEL.test(l)) ? u : null; } catch { return null; } };

/**
 * Text-only scan of the adapter sources (nothing is executed). Exported for tests with synthetic sources.
 * -> { found: { field: value }, from: { field: 'adapter:<file>' }, tried: { field: [where looked] } }
 * For each URL: a full https URL with the exact path first; otherwise a base origin in the file that
 * names the path, when that file mentions exactly one candidate origin besides the other endpoint.
 */
export function scanAdapterSources(sources, { zone: configuredZone } = {}) {
  const found = {}, from = {}, tried = {};
  const members = Object.keys(sources);
  // Without a zone, URL pieces computed from it stay unresolved (no host is guessed).
  const zone = zoneWord(configuredZone);
  const perFile = members.map(member => {
    const body = sources[member];
    return { member, body, urls: urlExpressions(body, zone).map(parseHttps).filter(Boolean) };
  });
  // Pass 1: a full https URL with the exact path. Pass 2: a bare origin in a file that names the path,
  // when it is the only candidate there after removing the other endpoint's origin (never guesses between two).
  // identity: a path ending in /<identity function>; chat: the exact chat path.
  const identityPathOk = pathname => pathname.length > IDENTITY_FUNCTION.length + 1 && pathname.endsWith('/' + IDENTITY_FUNCTION);
  const endpoints = [['identityUrl', identityPathOk, IDENTITY_FUNCTION], ['chatUrl', pathname => pathname === CHAT_PATH, 'chat/completions']];
  for (const [field, pathOk] of endpoints) {
    tried[field] = [];
    for (const { member, urls } of perFile) {
      tried[field].push(`adapter:${baseName(member)}:full-url`);
      const hit = urls.find(u => pathOk(u.pathname) && !u.search && !u.hash);
      if (hit) { found[field] = hit.origin + hit.pathname; from[field] = `adapter:${baseName(member)}`; break; }
    }
  }
  for (const [field, pathOk, marker] of endpoints) {
    if (found[field]) continue;
    const other = endpoints.find(e => e[0] !== field)[0];
    const exclude = found[other] ? new URL(found[other]).origin : '';
    for (const { member, body, urls } of perFile) {
      if (!body.includes(marker)) continue;
      // The path as a literal in the same file ('/.../<function>' or the chat path).
      const paths = new Set([...body.matchAll(/(['"`])(\/[A-Za-z0-9_./-]{1,200})\1/g)].map(m => m[2]).filter(pathOk));
      if (field === 'chatUrl') paths.add(CHAT_PATH);
      tried[field].push(`adapter:${baseName(member)}:base-origin`);
      const origins = new Set(urls.filter(u => u.pathname === '/').map(u => u.origin));
      origins.delete(exclude);
      if (origins.size === 1 && paths.size === 1) { found[field] = [...origins][0] + [...paths][0]; from[field] = `adapter:${baseName(member)}:base+path`; break; }
    }
  }
  tried.identityFields = [];
  for (const { member, body } of perFile) {
    if (!body.includes(IDENTITY_FUNCTION)) continue;
    tried.identityFields.push(`adapter:${baseName(member)}`);
    const fields = scanIdentityFields(body);
    if (fields) { found.identityAccountField = fields.account; found.identityDeptField = fields.dept; from.identityFields = `adapter:${baseName(member)}`; break; }
  }
  tried.appId = [];
  for (const { member, body } of perFile) {
    tried.appId.push(`adapter:${baseName(member)}`);
    const app = body.match(/['"]app-id['"]\s*:\s*['"]([A-Za-z0-9._-]{3,200})['"]/);
    if (app) { found.appId = app[1]; from.appId = `adapter:${baseName(member)}`; break; }
  }
  tried.signerCacheEnv = ['adapter:signer.js'];
  const envName = (sources['package/lib/signer.js'] || '').match(/process\.env\.([A-Z][A-Z0-9_]*AUTH_DIR)\b/);
  if (envName) { found.signerCacheEnv = envName[1]; from.signerCacheEnv = 'adapter:signer.js'; }
  return { found, from, tried };
}
/**
 * The identity answer's field names, as the adapter's identity function reads them (text only, near each mention
 * of IDENTITY_FUNCTION): the account field (assigned to `account`, or a data.<x> ending in "account") and the
 * department field (assigned to `deptPath`, or a data.<x> naming the department). -> { account, dept } | null.
 */
export function scanIdentityFields(body) {
  const member = String.raw`\bdata\??\.([A-Za-z_$][\w$]*)`;
  for (let at = body.indexOf(IDENTITY_FUNCTION); at >= 0; at = body.indexOf(IDENTITY_FUNCTION, at + 1)) {
    const near = body.slice(at, at + 4000);
    const assigned = name => near.match(new RegExp(String.raw`\b${name}\s*[:=]\s*[^;,\n}]*?` + member))?.[1];
    const reads = [...near.matchAll(new RegExp(member, 'g'))].map(m => m[1]);
    const destructured = [...near.matchAll(/\{\s*([^{}=]{1,200})\}\s*=\s*[^;\n]*?\.data\b/g)]
      .flatMap(m => m[1].split(',').map(x => x.trim().split(/\s*:\s*/)[0]));
    const all = [...reads, ...destructured];
    const account = assigned('account') || all.find(n => /account$/i.test(n) && n.toLowerCase() !== 'account');
    const dept = assigned('deptPath') || all.find(n => /depart|dept/i.test(n) && n !== 'deptPath');
    if (account && FIELD.test(account) && (!dept || FIELD.test(dept))) return { account, dept: dept || '' };
  }
  return null;
}
/** Compatibility wrapper: discovered values only. */
export function discoverFromSources(sources, options) {
  return scanAdapterSources(sources, options).found;
}

export async function findAdapterPackage(env = process.env) {
  const roots = [];
  // 隔离测试换目录：判断同 core/welink-desktop-dir.js（hubModule 加载不到时只给空，这里不能因此找不到文件，所以写两份）
  const testDesk = env.CLAUDE_HUB_HOME_DIR && env.CLAUDE_HUB_DATA_DIR && env.AI_HUB_TEST_WELINK_DESKTOP_DIR;
  if (testDesk || env.APPDATA) roots.push(join(testDesk || join(env.APPDATA, 'WeLink_Desktop'), 'appdata', 'IM'));
  let best = null;
  for (const root of roots) {
    let users = [];
    try { users = await readdir(root, { withFileTypes: true }); } catch { continue; }
    for (const user of users) {
      if (!user.isDirectory()) continue;
      const dir = join(root, user.name, 'ReceiveFiles');
      let files = [];
      try { files = await readdir(dir); } catch { continue; }
      for (const name of files) {
        if (!ADAPTER_FILE.test(name)) continue;
        const file = join(dir, name);
        try { const s = await stat(file); if (s.isFile() && (!best || s.mtimeMs > best.mtimeMs)) best = { file, mtimeMs: s.mtimeMs }; } catch { /* skip */ }
      }
    }
  }
  return best?.file || '';
}

async function listArchiveText(archive, member) {
  try {
    const { stdout } = await exec(SYSTEM_TAR, ['-xOf', archive, member], { windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' });
    return stdout;
  } catch { return ''; }
}

async function registryVersion(codeagentDir) {
  const target = codeagentDir.replaceAll("'", "''");
  const script = `$ErrorActionPreference='Stop';$t='${target}'.TrimEnd('\\');$v=@();foreach($r in @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall')){if(Test-Path -LiteralPath $r){foreach($k in Get-ChildItem -LiteralPath $r){$p=Get-ItemProperty -LiteralPath $k.PSPath;if($p.InstallLocation -is [string] -and $p.InstallLocation.Trim().TrimEnd('\\') -eq $t){$v+=@([string]$p.DisplayVersion)}}}};ConvertTo-Json -InputObject @($v) -Compress`;
  try {
    const { stdout } = await exec(POWERSHELL, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
      { windowsHide: true, timeout: 15000, maxBuffer: 32768, encoding: 'utf8' });
    return parseRegistryVersions(stdout);
  } catch { return ''; }
}
// Output of "codeagentcli --version" (first line that is only a version, optional product name; update notices are skipped).
export function parseCliVersion(text) {
  for (const line of String(text || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/)) {
    if (/new version|update|新版本|升级/i.test(line)) continue;
    const match = /^\s*(?:(?:codeagent(?:cli)?|cac)\s+(?:version\s*:?\s*|v)?|version\s*:?\s*|v)?(\d+(?:\.\d+){1,5}[0-9A-Za-z.+-]*)(?:\s*\([^)]*\))?\s*$/i.exec(line);
    if (match) return match[1];
  }
  return '';
}
// 刚装好的电脑第一次启动可能很慢（杀毒扫描），等 40 秒；退出码非 0 但版本已经打印出来的，照样算读到。
async function cliVersion(codeagentDir, run = exec) {
  try {
    const { stdout, stderr } = await run(cliPath.codeagentCliFile(codeagentDir), ['--version'], { windowsHide: true, timeout: 40000, maxBuffer: 32768, encoding: 'utf8' });
    return parseCliVersion(String(stdout || '') + '\n' + String(stderr || ''));
  } catch (error) { return parseCliVersion(String(error?.stdout || '') + '\n' + String(error?.stderr || '')); }
}

// CodeAgent 不一定装在默认目录（2026-11-09 同事新装 5.5.50 报「信息不全」）。Hub 建会话早就会到处找，这里按同样的范围找：
// 默认目录 → 当前 PATH → Program Files 与 LocalAppData\Programs 下名字带 codeagent 的文件夹 → 卸载注册表 → 注册表里最新的 PATH。
const hasCodeAgentCli = dir => cliPath.hasCodeAgentCli(dir);
// <安装目录>\bin、新布局的 <安装目录>\versions\<版本>[\bin] 都归到 <安装目录>（注册表登记的、Hub 传来的都是这一层）。
const installRootOf = dir => cliPath.installRootOf(dir);
function namedInstallDirs(env) {
  const out = [];
  for (const base of [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs')].filter(Boolean)) {
    try { for (const e of readdirSync(base, { withFileTypes: true })) if (e.isDirectory() && /code\s*-?agent/i.test(e.name)) out.push(join(base, e.name)); } catch { /* 目录不存在就跳过 */ }
  }
  return out;
}
async function registryInstallDirs() {
  const script = `$ErrorActionPreference='SilentlyContinue';$v=@();foreach($r in @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall')){foreach($k in Get-ChildItem -LiteralPath $r){$p=Get-ItemProperty -LiteralPath $k.PSPath;if(([string]$p.DisplayName -match 'code\\s*-?agent' -or [string]$p.InstallLocation -match 'code\\s*-?agent') -and $p.InstallLocation){$v+=[string]$p.InstallLocation}}};foreach($s in @('Machine','User')){$v+=([string][Environment]::GetEnvironmentVariable('Path',$s)).Split(';')};ConvertTo-Json -InputObject @($v) -Compress`;
  try {
    const { stdout } = await exec(POWERSHELL, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
      { windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024, encoding: 'utf8' });
    const rows = JSON.parse(String(stdout || '').trim() || '[]');
    return (Array.isArray(rows) ? rows : [rows]).filter(v => typeof v === 'string' && v.trim());
  } catch { return []; }
}
/** 新版安装布局里找不到命令行时给用户看的说明（Issue #850）。 */
export function codeagentMissingText(codeagentDir) {
  // 人话说明找到了哪些、为什么不能用（2026-12-10：识别失败要说清原因，不能「没有响应」）。
  const seen = cliPath.describeSkipped(cliPath.resolveCodeAgentCli(codeagentDir).skipped).slice(0, 4);
  return cliPath.VERSIONED_MISSING_TEXT + `：${codeagentDir} 里没有能直接运行的 codeagentcli.exe。` +
    (seen.length ? `看过的：${seen.join('；')}。` : '') +
    '请先在命令行运行一次 codeagentcli（或 codeagent），让它把新版本装完整；仍不行就重装 CodeAgent，然后到 Token 页「部门 API」点任一工具的「设置」，选「公司模型」后点「重新启动模型通道」。';
}
/** 返回含 codeagentcli.exe 的安装目录（旧布局在 bin 下，新布局在 versions\\<版本>\\bin 下）；都没有返回 ''。 */
// main 经 AI_HUB_CODEAGENT_VERSION 传来的版本，只在它说的是同一份安装（AI_HUB_CODEAGENT_INSTALL_DIR）时才算数。
export function hubKnownVersion(env, codeagentDir) {
  const version = text(env.AI_HUB_CODEAGENT_VERSION), dir = installRootOf(env.AI_HUB_CODEAGENT_INSTALL_DIR);
  if (!/^\d[0-9A-Za-z.+-]{0,40}$/.test(version) || !dir || !codeagentDir) return '';
  return dir.toLowerCase() === installRootOf(codeagentDir).toLowerCase() ? version : '';
}
export async function findCodeAgentDir({ env = process.env, exists = hasCodeAgentCli, registry = registryInstallDirs, fallback = DEFAULT_CODEAGENT_DIR } = {}) {
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path');
  // Hub 认定的那份排第一（main 经 AI_HUB_CODEAGENT_INSTALL_DIR 传来：会话实际用的 CodeAgent，含 npm 转发入口、手选路径），
  // 版本号和签名都跟会话用同一份。
  const quick = [env.AI_HUB_CODEAGENT_INSTALL_DIR, fallback, ...String(pathKey ? env[pathKey] : '').split(delimiter), ...namedInstallDirs(env)];
  const pick = dirs => dirs.map(installRootOf).find(d => d && isAbsolute(d) && exists(d)) || '';
  return pick(quick) || pick(await registry());
}
// Registry first (no process start). No entry, two entries or a portable install: ask the installed program itself.
export async function installedVersion(codeagentDir, { registry = registryVersion, run = exec } = {}) {
  return await registry(codeagentDir) || await cliVersion(codeagentDir, run);
}

/**
 * stdout of the registry query: a JSON array with the DisplayVersion of every Uninstall entry whose
 * InstallLocation is the CodeAgent CLI dir. Exactly one distinct version counts (the same install listed
 * under two roots is one); none or two different versions -> ''. PowerShell prints a one-element array
 * as a bare string on some versions, which is accepted too. Exported for tests.
 */
export function parseRegistryVersions(stdout) {
  let rows;
  try { rows = JSON.parse(String(stdout || '').trim() || '[]'); } catch { return ''; }
  if (typeof rows === 'string') rows = [rows];
  if (!Array.isArray(rows)) return '';
  const versions = [...new Set(rows.filter(v => typeof v === 'string').map(v => v.trim()).filter(Boolean))];
  return versions.length === 1 && /^\d[0-9A-Za-z.+-]{0,40}$/.test(versions[0]) ? versions[0] : '';
}

// -> { state: 'ok' | 'missing' | 'version' | 'invalid', version? }. The stamp value itself is never returned.
export async function inspectStamp(cacheDir, version) {
  try {
    const file = join(cacheDir, STAMP_FILE);
    const s = await lstat(file);
    if (!s.isFile() || s.isSymbolicLink() || s.size > 512) return { state: 'invalid' };
    const lines = (await readFile(file, 'utf8')).trimEnd().split(/\r?\n/);
    if (lines.length !== 2 || !/^\d{1,64}$/.test(lines[1]) || !/^\d[0-9A-Za-z.+-]{0,40}$/.test(lines[0])) return { state: 'invalid' };
    return lines[0] === version ? { state: 'ok' } : { state: 'version', version: lines[0] };
  } catch (error) { return { state: error?.code === 'ENOENT' ? 'missing' : 'invalid' }; }
}

/** Signer-cache directories in lookup order (see the header). Exported for tests. */
export const hubSignerCacheDir = dataDir => join(dataDir, 'company-model-proxy', 'signer-cache');
export function signerCacheCandidates({ dataDir, env = process.env, signerCacheEnv = '', configured = '', reuse = true } = {}) {
  const list = [{ source: 'hub', label: 'Hub 数据目录', dir: hubSignerCacheDir(dataDir) }];
  if (!reuse) return list;
  const fromEnv = signerCacheEnv ? text(env[signerCacheEnv]) : '';
  if (fromEnv) list.push({ source: 'adapter-env', label: `CodeAgent 适配器数据目录（环境变量 ${signerCacheEnv}）`, dir: fromEnv });
  const home = text(env.USERPROFILE) || homedir();
  if (home) list.push({ source: 'adapter', label: 'CodeAgent 适配器数据目录', dir: join(home, ...ADAPTER_DATA_SEGMENTS) });
  const codeagent = codeagentDataDir(env, home);
  if (codeagent) list.push({ source: 'codeagent', label: 'CodeAgent 数据目录', dir: codeagent });
  if (configured) list.push({ source: 'config', label: '上游配置 signerCacheDir', dir: configured });
  const temp = text(env.TEMP) || text(env.TMP);
  if (temp) list.push({ source: 'prototype', label: '原型留下的缓存（TEMP）', dir: join(temp, ...PROTOTYPE_CACHE_SEGMENTS) });
  const seen = new Set();
  return list.filter(c => { const k = c.dir.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}

async function findSignerCache({ dataDir, env, signerCacheEnv, configured, version, reuse }) {
  const tried = [];
  for (const candidate of signerCacheCandidates({ dataDir, env, signerCacheEnv, configured, reuse })) {
    const result = isAbsolute(candidate.dir) ? await inspectStamp(candidate.dir, version) : { state: 'invalid' };
    if (result.state === 'ok') return { found: candidate, tried };
    tried.push({ ...candidate, ...result });
  }
  return { found: null, tried };
}

/** Plain words for the first-time initialization that runs when no cache matches. */
export function signerInitReason(tried, version) {
  const stale = tried.find(t => t.state === 'version');
  return stale ? `CodeAgent 升级过（缓存是 ${stale.version} 版的，现装的是 ${version} 版），签名信息要重新取一次`
    : '这台电脑上还没有签名信息，第一次使用要取一次';
}
/** Plain-words reason and fix when the first-time initialization did not produce a cache. */
export function signerInitFailureMessage(code, { version, timeoutMs, detail, report } = {}) {
  // 签名运行库找不到、且不是「时机不对」（#3061，2026-12-23；#3180，2026-12-25）：可能是新版 CodeAgent 换了运行库的位置或文件名，
  // 可能是安全软件隔离、没有读取权限，也可能是安装路径含目录联接、版本目录存在多套冲突运行库或安装根残留旧运行库。
  // 只在重试过一次、两次都认不出（或确定性文件系统拒绝如目录联接、多套冲突运行库）时才按具体原因给操作指引。
  const unknownLayout = v => v === 'no-signer-dir' || v === 'renamed-files' || v === 'unreadable'
    || v === 'stale-install-pair' || v === 'multiple-pairs' || v === 'junction-blocked';
  const deterministicBlock = v => v === 'junction-blocked' || v === 'multiple-pairs' || v === 'stale-install-pair' || v === 'unreadable';
  const firstVerdict = report?.nativeMiss?.verdict;
  const retryConfirmed = report?.nativeRetry
    ? (!report.nativeRetry.ok && unknownLayout(report.nativeRetry.missVerdict))
    : deterministicBlock(firstVerdict);
  const miss = code === 'SIGNER_NATIVE_FILES_MISSING' && unknownLayout(firstVerdict) && retryConfirmed
    // 「哪里都没有目录」还要排除等到超时的情形（运行库可能还没解出来，快审 P1）；有目录但文件名不对的，两次一致就够了。
    && !(firstVerdict === 'no-signer-dir' && (report.stoppedBy === 'timeout' || report.nativeRetry?.stoppedBy === 'timeout')) ? report.nativeMiss : null;
  if (miss) {
    const head = `公司模型暂时用不了：HUB-H 没能使用 CodeAgent ${version || ''} 的签名运行库。\n`;
    const effectiveVerdict = report?.nativeRetry?.missVerdict === 'unreadable' ? 'unreadable' : miss.verdict;
    if (effectiveVerdict === 'unreadable') {
      return head + 'CodeAgent 的签名运行库所在目录读不了（没有读取权限，或被安全软件拦截、隔离）。\n' +
        '处理办法：检查安全软件有没有隔离或拦截 CodeAgent 安装目录里的文件，放行后点「重新启动模型通道」；还不行请点「一键反馈」附带诊断。';
    }
    if (effectiveVerdict === 'junction-blocked' || report?.nativeRetry?.missVerdict === 'junction-blocked') {
      return head + 'CodeAgent 安装目录或临时运行库目录经过了目录联接（Junction）或符号链接，HUB-H 按安全边界不会跨链接读取签名组件。\n' +
        '处理办法：请把 CodeAgent 直接安装在普通本地目录（不要对安装目录或 temp 目录做软链接、目录联接映射），迁回真实目录或重装后点「重新启动模型通道」；还不行请点「一键反馈」附带诊断。';
    }
    if (effectiveVerdict === 'multiple-pairs' || report?.nativeRetry?.missVerdict === 'multiple-pairs') {
      return head + `当前版本的临时目录（versions\\${version || '当前版本'}\\temp\\codeagent）里同时存在多套内容不一致的签名运行库，HUB-H 无法确认哪一套有效，已拒绝混用。\n` +
        '处理办法：先关闭所有 CodeAgent 窗口和命令行进程，删空该版本目录下的 temp\\codeagent 文件夹，再点「重新启动模型通道」让 CodeAgent 重新释放一套干净的组件；还不行请点「一键反馈」附带诊断。';
    }
    if (effectiveVerdict === 'stale-install-pair') {
      return head + '在 CodeAgent 安装根目录的 temp\\codeagent 里看到了旧版残留或多套签名运行库，而当前版本目录里没有单独的一套，HUB-H 为避免混用旧版组件未直接采用。\n' +
        '处理办法：先关闭所有 CodeAgent 窗口和命令行进程，删空 CodeAgent 安装目录下的 temp\\codeagent 文件夹，再点「重新启动模型通道」重新初始化；如果刚升级过仍不行，可先回退到升级前的版本或点「一键反馈」附带诊断。';
    }
    const seen = (miss.signerDirs || []).slice(0, 3).map(d => `${text(d.name)}（${(d.files || []).slice(0, 4).map(text).join('、') || '空'}）`).join('；');
    const found = miss.verdict === 'renamed-files'
      ? `找到了签名运行库目录，但里面没有 HUB-H 认得的 libsnap_engine.dll 和 koffi.node：${seen}。`
      : '在 CodeAgent 安装目录和临时目录里都没找到签名运行库目录（signer-x64-win32-…）。';
    return head + found + '\n' +
      '可能是新版 CodeAgent 换了签名运行库的位置或文件名，HUB-H 还没适配这一版；只重启模型通道多半解决不了。\n' +
      '处理办法：如果刚升级过 CodeAgent，可以先回退到升级前的版本；没升级过，请点「一键反馈」附带诊断。';
  }

  if (detail === 'CLI_MODEL_REJECTED') {
    // 反馈 2026-11-24/25（3 人 + 1 条日志）：Hub 指定的模型都被拒、同一台电脑 serve 的模型清单也是空的，
    // 多半是这个 CodeAgent 账号没开通任何内置模型权限；只说「用 /model 选一个」时，用户打开 /model 看到的也是空的。
    // 只有重试真的换了模型才说「换了一个模型」（候选只有一个时重试用的是同一个）。
    const tried = [...new Set([...(Array.isArray(report?.attempts) ? report.attempts.map(a => a?.model) : []), report?.model]
      .map(m => text(m)).filter(Boolean))];
    const triedText = tried.length > 1 ? `Hub 探测时先后指定了模型 ${tried.join('、')}，都被拒绝。\n`
      : `Hub 探测时已指定模型${tried[0] ? ' ' + tried[0] : ''}${report?.retried ? '，又重试了一次' : ''}，仍被拒绝。\n`;
    return '公司模型暂时用不了：首次签名初始化没完成（CodeAgent 认为没有可用的模型，提示用 --model 指定后就退出了，签名日志没有生成）。\n' +
      triedText +
      '最常见的原因是这个 CodeAgent 账号还没开通内置模型权限（在 CodeAgent 里输 /model，列表也是空的）。\n' +
      '处理办法：在命令行打开 CodeAgent 输 /model：能看到模型，就选一个正常对话一次，再到 Token 页「部门 API」点任一工具的「设置」，选「公司模型」后点「重新启动模型通道」；' +
      '列表是空的，就是账号没有模型权限：可以先改用免费模型，或到 Token 页「部门 API」接部门 API 网关、自己的接口，让 Claude Code、Codex、DSH 先用起来。';
  }
  if (detail === 'CLI_INPUT_MISSING') {
    const next = report?.retrySuppressed === 'cleanup-unconfirmed'
      ? '后台进程还没确认结束，Hub 已停止重试；请点「一键反馈」附带诊断。'
      : report?.retried ? 'Hub 已尝试通过命令行参数补发输入，仍然没有送达；请直接点「一键反馈」附带诊断。'
        : '请点「重新启动模型通道」重试，仍未恢复时点「一键反馈」附带诊断。';
    return '公司模型暂时用不了：CodeAgent 未收到签名初始化所需的测试输入，在生成签名日志前退出了。\n' +
      next;
  }
  const why = {
    SIGNER_INIT_TIMEOUT: `CodeAgent 命令行在 ${Math.round((timeoutMs || 0) / 1000)} 秒内没有结束`,
    SIGNER_INIT_NO_STAMP: 'CodeAgent 命令行跑完了，但没有留下签名信息',
    SIGNER_INIT_CLI_FAILED: 'CodeAgent 命令行没能启动',
    SIGNER_INIT_SPAWN_BLOCKED: '签名模块想启动 Hub 不认识的程序，Hub 已拦下',
    SIGNER_INIT_CACHE_WRITE: '签名信息取到了，但写不进 Hub 数据目录',
    SIGNER_NATIVE_FILES_MISSING: '签名信息已取得，但未能保留 CodeAgent 的签名运行库',
    SIGNER_NATIVE_LOAD_FAILED: 'CodeAgent 的签名运行库加载失败（可能被安全软件占用或文件损坏）',
    SIGNER_NATIVE_CREATE_FAILED: 'CodeAgent 的签名运行库初始化失败',
  }[code] || '签名模块初始化失败';
  const step = { LOG_MISSING: '签名日志没有生成', MARKER_MISSING: '签名日志里没有签名记录', LOG_INCOMPLETE: '签名记录没写完整',
    STAMP_NOT_PARSED: '签名记录格式认不出', STAMP_VERSION_MISMATCH: '签名记录的版本和安装的 CodeAgent 不一致' }[detail];
  const earlyExit = report?.cliStarted && report.stoppedBy === 'exit' && Number.isFinite(report.elapsedMs)
    ? `本次探测约 ${(report.elapsedMs / 1000).toFixed(1)} 秒后 CodeAgent 就退出了（退出码 ${Number.isInteger(report.cliExitCode) ? report.cliExitCode : '未知'}）${report.logExists === false ? '，未生成签名日志' : ''}。\n` : '';
  // 探测里 CodeAgent 正常起来、几秒后自己以非 0 退出码结束、没写签名日志（反馈 11e4dff3 等 3 人 5 条，2026-11-19 m4 定界）：
  // 同一台电脑上 serve 的模型清单也是空的，多半是 CodeAgent 账号本身用不了，重启反代解决不了，要先把话说到账号上。
  // 退出码是 Windows 崩溃码（如 -1073741819 = 0xC0000005 内存访问违例，Issue #28）：CodeAgent 程序自己崩了，不是账号问题，
  // 单独说清楚，下一步换成升级/重装 CodeAgent（known-issues codeagent-crashed）。
  const crash = report?.cliStarted && report.stoppedBy === 'exit' ? windowsCrashName(report.cliExitCode) : '';
  if (code === 'SIGNER_INIT_NO_STAMP' && detail === 'STAMP_VERSION_MISMATCH') {
    return `公司模型暂时用不了：签名日志里记录的 CodeAgent 版本与当前安装的 ${version || ''} 不一致，未采用旧版本签名。\n` + earlyExit +
      '常见原因：CodeAgent 刚完成或正在升级，后台仍有旧版本进程在运行，或系统 PATH 指向了另一份旧安装。\n' +
      '处理办法：先关闭所有 CodeAgent 窗口和命令行进程，在终端运行 codeagent --version 核对版本一致后，点「重新启动模型通道」重试。';
  }
  const finalStderrLines = Array.isArray(report?.stderrPreview) ? report.stderrPreview : [];
  const rejectedFlags = Array.isArray(report?.omittedFlags) ? report.omittedFlags.filter(Boolean) : [];
  const finalUnknownOpt = finalStderrLines.some(line => /unknown (?:option|argument|flag)|unrecognized (?:option|argument|flag)|unexpected argument|invalid option/i.test(String(line || '')));
  const unknownOptionHit = !crash && code === 'SIGNER_INIT_NO_STAMP' && report?.logExists === false
    && (finalUnknownOpt || (report?.minimalArgsFallback === true && rejectedFlags.length > 0 && !finalStderrLines.length));
  if (unknownOptionHit) {
    const flagNote = rejectedFlags.length ? `（被拒绝的参数：${rejectedFlags.join('、')}）` : '';
    return `公司模型暂时用不了：CodeAgent ${version || ''} 不接受签名初始化使用的命令行参数${flagNote}，未生成签名日志。\n` + earlyExit +
      '处理办法：先点「重新启动模型通道」重试一次；若刚升级过 CodeAgent 仍失败，请先升级到最新 HUB-H 版本，或在命令行执行一次 codeagent 确认可正常对话后点「一键反馈」附带诊断。';
  }
  const accountSuspect = !crash && !!(report?.cliStarted && report.stoppedBy === 'exit' && Number.isInteger(report.cliExitCode)
    && report.cliExitCode !== 0 && report.logExists === false);
  const accountHint = crash ? `CodeAgent 程序自己崩溃了（${crash}），这不是账号问题。常见原因：CodeAgent 程序文件损坏或版本与本机不兼容、安全软件拦截了它、内存不足。\n`
    : accountSuspect ? 'CodeAgent 一启动就报错退出，最常见的原因是 CodeAgent 账号本身现在用不了：没登录、登录过期，或这个号没有模型权限。\n' : '';
  const launchHint = report?.launchFailure === 'private-desktop'
    ? 'Windows 没能建立安全的后台运行环境，已停止启动；请用一键反馈附带诊断。\n'
    : report?.retrySuppressed === 'cleanup-unconfirmed' ? '上一次后台进程还没确认结束，已停止重试；请用一键反馈附带诊断。\n' : '';
  return `公司模型暂时用不了：首次签名初始化没完成（${why}${step ? '：' + step : ''}）。\n` + earlyExit + accountHint + launchHint +
    `这一步会在后台启动 CodeAgent 命令行（不弹窗、不登录、不刷新登录），读取 CodeAgent ${version || ''} 的签名信息；首次启动没有留下日志时会换一种安全的后台方式重试一次。\n` +
    (crash
      ? '处理办法：先点「一键升级」重装最新版 CodeAgent，再点「重新启动模型通道」；仍然崩溃就在命令行里运行一次 codeagent 看能否正常打开，打不开请卸载后重装，还不行点「一键反馈」附带诊断。'
      : accountSuspect
      ? '处理办法：先点「个人账号重新登录」用自己的 W3 账号登录，登录成功后点「重新启动模型通道」，再新建会话；还不行点「问问 Agent」看日志。'
      : '处理办法：确认 CodeAgent 已安装、已登录，在命令行里能正常对话且 /model 有可用模型，安全软件未拦截安装目录下的 temp\\codeagent；然后到 Token 页「部门 API」点任一工具的「设置」，选「公司模型」后点「重新启动模型通道」再试一次。');
}

// Windows 进程崩溃码（NTSTATUS，有符号 32 位或无符号写法都认）→「退出码 X = 0x… 名称」；不是崩溃码返回空串。
const WINDOWS_CRASH = { 0xC0000005: '内存访问违例', 0xC0000409: '栈缓冲区溢出', 0xC00000FD: '栈溢出', 0xC000001D: '非法指令',
  0xC0000374: '堆损坏', 0xC0000135: '缺少运行库 DLL', 0xC0000142: '运行库初始化失败' };
export function windowsCrashName(code) {
  if (!Number.isInteger(code)) return '';
  const u = code < 0 ? code + 0x100000000 : code;
  if (u < 0xC0000000 || u > 0xCFFFFFFF) return '';
  return `退出码 ${code} = 0x${u.toString(16).toUpperCase()}${WINDOWS_CRASH[u] ? ' ' + WINDOWS_CRASH[u] : ''}`;
}

const sleep = ms => (ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve());

// Only confirmed structural binary / extraction / ABI failures trigger archived version fallback
// when `allowVersionFallback !== false` (default is `true`; set `"allowVersionFallback": false` in upstream.json to disable).
// Local disk/permission failures (`SIGNER_INIT_CACHE_WRITE`), transient timeouts, login failures,
// or model permission errors NEVER fall back to an older version.
export const STRUCTURAL_FALLBACK_CODES = new Set([
  'CODEAGENT_CLI_MISSING',
  'CODEAGENT_CLI_UNAVAILABLE',
  'SIGNER_NATIVE_FILES_MISSING',
  'SIGNER_NATIVE_LOAD_FAILED',
  'SIGNER_NATIVE_CREATE_FAILED',
]);

/**
 * Resolves every value the real upstream needs. Throws ProfileError naming what is missing.
 * options.env / options.versionReader / options.archiveReader exist for tests.
 */
export async function resolveUpstreamProfile({ dataDir, env = process.env, versionReader = installedVersion,
  archiveReader = listArchiveText, packageFinder = findAdapterPackage, zoneDetector = detectCodeAgentZone, zoneOverride = null, dirFinder = findCodeAgentDir, retryDelayMs = 1500 } = {}) {
  const profileDir = join(dataDir, 'company-model-proxy');
  const user = await readUserProfile(join(profileDir, 'upstream.json'));
  if (user.reuseSignerCaches !== false) {
    await salvageExistingSignerSuite({ workDir: profileDir });
  }
  const home = text(env.USERPROFILE) || homedir();
  const profile = {
    reuseSignerCaches: user.reuseSignerCaches !== false,
    allowVersionFallback: user.allowVersionFallback !== false,
    codeagentDir: text(user.codeagentDir) || DEFAULT_CODEAGENT_DIR,
    signerMode: text(user.adapterPackage) ? 'adapter' : 'native',
    adapterPackage: text(user.adapterPackage),
    adapterPackageSha256: text(user.adapterPackageSha256).toLowerCase(),
    signerCacheDir: text(user.signerCacheDir),
    signerCacheEnv: text(user.signerCacheEnv),
    codeagentVersion: text(user.codeagentVersion),
    identityUrl: httpsUrl(text(user.identityUrl), null),
    identityAccountField: FIELD.test(text(user.identityAccountField)) ? text(user.identityAccountField) : '',
    identityDeptField: FIELD.test(text(user.identityDeptField)) ? text(user.identityDeptField) : '',
    chatUrl: httpsUrl(text(user.chatUrl), CHAT_PATH),
    appId: text(user.appId),
    telemetryUrl: httpsUrl(text(user.telemetryUrl), null),
    zone: zoneWord(user.zone),
    // Optional model for the one first-time CLI run (default: CodeAgent's own default model).
    stampProbeModel: /^[A-Za-z0-9._-]{1,80}$/.test(text(user.stampProbeModel)) ? text(user.stampProbeModel) : '',
    // Use the same config directory as CodeAgent's settings and login.
    personalCredential: text(user.personalCredential) || join(codeagentDataDir(env, home), '.credentials.json'),
    // Where each value came from: a category and at most a file name, never the value itself.
    sources: {},
  };
  // Diagnostics only: every place looked at per field, in order (categories and file names, no values).
  const tried = {};
  const note = (key, where) => { (tried[key] ||= []).push(where); };
  let zoneNeeded = false; // the adapter builds the chat host from the zone (checked by resolvability only)
  if (profile.identityAccountField) { profile.sources.identityFields = 'config:upstream.json'; note('identityFields', 'config:upstream.json'); }
  for (const key of ['codeagentDir', 'adapterPackage', 'signerCacheDir', 'signerCacheEnv', 'codeagentVersion', 'identityUrl', 'chatUrl', 'appId', 'zone', 'personalCredential']) {
    note(key, 'config:upstream.json');
    if (profile[key] && text(user[key])) profile.sources[key] = 'config:upstream.json';
    else if (text(user[key])) note(key, 'config:upstream.json(invalid)');
  }
  if (!profile.sources.codeagentDir) {
    profile.sources.codeagentDir = 'default';
    const found = await dirFinder({ env });
    note('codeagentDir', found ? 'search:found' : 'search:not-found');
    if (found) { if (found !== profile.codeagentDir) profile.sources.codeagentDir = 'discovered'; profile.codeagentDir = found; }
    else {
      profile.codeagentMissing = true;
      // 没有完整的安装时，找一份「新版布局只剩启动器」的，提示里说的就是它（装在非默认目录也一样，审查 P2-1）。
      const partial = await dirFinder({ env, exists: cliPath.versionedCliMissing });
      if (partial) profile.codeagentDir = partial;
    }
  }
  if (profile.sources.zone && user.zoneChosenBy === 'settings') profile.sources.zone = 'settings';
  if (!profile.zone) {
    const detected = await zoneDetector({ env, home });
    for (const where of detected.tried || []) note('zone', where);
    if (detected.zone && ZONES.has(detected.zone)) { profile.zone = detected.zone; profile.sources.zone = detected.source; note('zone', detected.source); }
  }
  // 3. The region letter in the identity answer the proxy received (server.mjs), only when nothing above named it.
  if (!profile.zone && zoneOverride && ZONES.has(zoneOverride.zone)) {
    note('zone', 'identity:region'); profile.zone = zoneOverride.zone; profile.sources.zone = 'identity:region';
  }
  profile.zoneInfo = { zone: profile.zone, source: profile.sources.zone || '', text: !profile.zone && profile.chatUrl
    ? '模型接口地址已写在上游配置 upstream.json 里，不按区域拼接。' : zoneText({ zone: profile.zone, source: profile.sources.zone }) };
  if (!profile.sources.personalCredential && profile.personalCredential) { profile.sources.personalCredential = text(env.CODEAGENT3_CONFIG_DIR) ? 'env:CODEAGENT3_CONFIG_DIR' : 'default:.cac/.credentials.json'; note('personalCredential', profile.sources.personalCredential); }
  if (!profile.adapterPackage) {
    note('adapterPackage', 'welink:ReceiveFiles');
    profile.adapterPackage = await packageFinder(env);
    if (profile.adapterPackage) profile.sources.adapterPackage = 'welink:' + basename(profile.adapterPackage);
  }
  if (profile.adapterPackage) {
    const sources = {};
    for (const member of ['package/package.json', 'package/lib/index.js', 'package/lib/codeagent.js', 'package/lib/client.js', 'package/lib/signer.js']) {
      const body = await archiveReader(profile.adapterPackage, member);
      if (body) sources[member] = body;
    }
    const scan = scanAdapterSources(sources, { zone: profile.zone });
    if (!profile.zone && !profile.chatUrl && !scan.found.chatUrl) zoneNeeded = !!scanAdapterSources(sources, { zone: 'yellow' }).found.chatUrl;
    for (const key of ['identityUrl', 'chatUrl', 'appId', 'signerCacheEnv']) {
      if (profile[key]) continue;
      for (const where of scan.tried[key] || []) note(key, where);
      if (scan.found[key]) { profile[key] = scan.found[key]; profile.sources[key] = scan.from[key]; }
    }
    if (!profile.identityAccountField) {
      for (const where of scan.tried.identityFields || []) note('identityFields', where);
      if (scan.found.identityAccountField) {
        profile.identityAccountField = scan.found.identityAccountField; profile.identityDeptField = scan.found.identityDeptField || '';
        profile.sources.identityFields = scan.from.identityFields;
      }
    }
    if (!Object.keys(sources).length) for (const key of ['identityUrl', 'chatUrl', 'appId', 'signerCacheEnv']) if (!profile[key]) note(key, 'adapter:(archive unreadable)');
  }
  if (profile.signerMode === 'native') {
    const defaults = JSON.parse(await readFile(new URL('./native-protocol.json', import.meta.url), 'utf8'));
    for (const key of ['identityUrl', 'appId', 'telemetryUrl']) {
      if (!profile[key]) { profile[key] = defaults[key]; profile.sources[key] = 'hub:native-protocol'; note(key, 'hub:native-protocol'); }
    }
    if (!profile.identityAccountField) {
      profile.identityAccountField = defaults.identityAccountField; profile.identityDeptField = defaults.identityDeptField;
      profile.sources.identityFields = 'hub:native-protocol'; note('identityFields', 'hub:native-protocol');
    }
    if (!profile.chatUrl) {
      if (profile.zone) { profile.chatUrl = defaults.chatUrls[profile.zone]; profile.sources.chatUrl = 'hub:native-protocol'; note('chatUrl', 'hub:native-protocol'); }
      else { zoneNeeded = true; note('chatUrl', 'hub:native-protocol:zone-needed'); }
    }
  }
  if (!profile.codeagentVersion) {
    note('codeagentVersion', 'registry:Uninstall, codeagentcli --version');
    profile.codeagentVersion = await versionReader(profile.codeagentDir);
    if (profile.codeagentVersion) profile.sources.codeagentVersion = 'installed';
  }
  // Registry and "codeagentcli --version" both came back empty, but Hub itself already read the version of this very
  // install (the "codeagent --version" it runs for sessions, with the user's CodeAgent environment): use that one.
  if (!profile.codeagentVersion && !profile.codeagentMissing) {
    note('codeagentVersion', 'hub:codeagent --version');
    const hubVersion = hubKnownVersion(env, profile.codeagentDir);
    if (hubVersion) { profile.codeagentVersion = hubVersion; profile.sources.codeagentVersion = 'hub'; }
  }
  if (profile.signerMode === 'native' && !profile.signerCacheEnv) {
    profile.signerCacheEnv = 'HWTRAN_AUTH_DIR'; profile.sources.signerCacheEnv = 'hub:native-signer';
  }
  const diagnostics = () => ({ sources: { ...profile.sources }, tried: JSON.parse(JSON.stringify(tried)),
    personalCredentialFile: !!profile.personalCredential && isAbsolute(profile.personalCredential) && existsSync(profile.personalCredential),
    codeagentVersion: /^\d[0-9A-Za-z.+-]{0,40}$/.test(profile.codeagentVersion) ? profile.codeagentVersion : null,
    zone: profile.zone || null });
  const missing = [];
  const labels = { identityUrl: '身份接口地址', identityFields: '身份字段名', chatUrl: '模型接口地址', appId: '客户端标识',
    codeagentVersion: 'CodeAgent 版本', signerCacheEnv: '签名缓存变量名' };
  for (const key of Object.keys(labels)) if (key === 'identityFields' ? !profile.identityAccountField : !profile[key]) missing.push(key);
  // CodeAgent itself not found or its version unreadable: that is the one thing to fix first. The model host is only
  // missing because the zone is not known yet, and the zone is detected (CodeAgent config, identity answer) or asked
  // for in Settings once CodeAgent is readable. Listing it here as well ("公司上游信息不全：模型接口地址、CodeAgent 版本、
  // 所在区域", feedback 2026-11-14..20) named three problems where there is one, and Settings showed no zone choice.
  const zoneOnlyChat = !profile.zone && zoneNeeded && missing.includes('chatUrl');
  if (zoneOnlyChat && missing.includes('codeagentVersion')) missing.splice(missing.indexOf('chatUrl'), 1);
  // The model host needs the zone; without it the chat URL cannot be built, and Settings asks for it.
  else if (zoneOnlyChat) {
    if (missing.length === 1) {
      const error = new ProfileError('ZONE_UNKNOWN', '公司模型暂时用不了：还没识别出你所在的区域（蓝区 / 绿区 / 黄区）。Hub 在 CodeAgent 的配置里没找到区域；' +
        '模型接口地址按区域不同，不能替你猜。请到 Token 页「部门 API」点任一工具的「设置」，在「公司模型」的「所在区域」里选择，选好后会自动重新启动模型通道。', ['zone']);
      error.zone = profile.zoneInfo;
      error.diagnostics = diagnostics();
      // In-process only (never serialized): lets the proxy ask the identity service for the region letter.
      if (profile.identityUrl && profile.personalCredential) error.identityProbe = { identityUrl: profile.identityUrl, credential: profile.personalCredential };
      throw error;
    }
    missing.push('zone'); labels.zone = '所在区域';
  }
  const buildMissingProfileError = () => {
    const versionHint = !missing.includes('codeagentVersion') ? ''
      : cliPath.versionedCliMissing(profile.codeagentDir) ? '\n' + codeagentMissingText(profile.codeagentDir)
      : profile.codeagentMissing ? '\n这台电脑上没找到 CodeAgent 程序（codeagentcli.exe）：查过默认目录、PATH、常见安装目录和系统安装记录。请先安装 CodeAgent，并在命令行里登录、对话一次，然后到 Token 页「部门 API」点任一工具的「设置」，选「公司模型」后点「重新启动模型通道」。'
        : '\n找到了 CodeAgent，但它没有报出版本号。请在命令行运行 codeagent --version 确认能正常启动，然后到 Token 页「部门 API」点任一工具的「设置」，选「公司模型」后点「重新启动模型通道」。';
    const onlyCodeAgent = missing.length === 1 && missing[0] === 'codeagentVersion';
    const head = !onlyCodeAgent ? '公司上游信息不全：' + missing.map(k => labels[k]).join('、')
      : cliPath.versionedCliMissing(profile.codeagentDir) ? '公司模型暂时用不了：' + cliPath.VERSIONED_MISSING_TEXT
      : profile.codeagentMissing ? '公司模型暂时用不了：这台电脑上没找到 CodeAgent' : '公司模型暂时用不了：读不到 CodeAgent 版本';
    const error = new ProfileError('PROFILE_INCOMPLETE', head +
      '\n找过：' + missing.map(k => `${labels[k]}（${(tried[k] || []).join('、') || '无'}）`).join('；') + versionHint, [...missing]);
    error.diagnostics = diagnostics();
    return error;
  };
  if (
    missing.length === 1
    && missing[0] === 'codeagentVersion'
    && profile.signerMode === 'native'
    && profile.reuseSignerCaches
    && profile.allowVersionFallback !== false
  ) {
    const preArchived = await listArchivedSuites(profileDir);
    if (preArchived.length) {
      if (retryDelayMs > 0) await sleep(retryDelayMs);
      if (!profile.sources.codeagentDir || profile.sources.codeagentDir === 'default' || profile.codeagentMissing) {
        const foundAgain = await dirFinder({ env });
        if (foundAgain) {
          profile.codeagentMissing = false;
          if (foundAgain !== profile.codeagentDir) profile.sources.codeagentDir = 'discovered';
          profile.codeagentDir = foundAgain;
          note('codeagentDir', 'retry:found');
        } else {
          const partialAgain = await dirFinder({ env, exists: cliPath.versionedCliMissing });
          if (partialAgain) profile.codeagentDir = partialAgain;
        }
      }
      note('codeagentVersion', 'retry:version');
      profile.codeagentVersion = await versionReader(profile.codeagentDir);
      if (profile.codeagentVersion) {
        profile.sources.codeagentVersion = 'installed';
        missing.length = 0;
      } else if (!profile.codeagentMissing) {
        const hubVersion = hubKnownVersion(env, profile.codeagentDir);
        if (hubVersion) {
          profile.codeagentVersion = hubVersion;
          profile.sources.codeagentVersion = 'hub';
          missing.length = 0;
        }
      }
      if (missing.length === 1 && missing[0] === 'codeagentVersion' && profile.allowVersionFallback !== false) {
        const fallbackReason = cliPath.versionedCliMissing(profile.codeagentDir) ? 'CODEAGENT_CLI_MISSING'
          : (!profile.codeagentMissing ? 'CODEAGENT_CLI_UNAVAILABLE' : '');
        if (fallbackReason && STRUCTURAL_FALLBACK_CODES.has(fallbackReason)) {
          const archived = await listArchivedSuites(profileDir);
          if (archived.length) {
            const originalError = buildMissingProfileError();
            const suite = archived[0];
            profile.codeagentVersion = suite.version;
            profile.sources.codeagentVersion = 'hub:fallback-suite';
            profile.fallbackSuite = suite;
            profile.fallbackReason = fallbackReason;
            profile.fallbackOriginalError = originalError;
            note('codeagentVersion', `hub:fallback-suite(${fallbackReason})`);
            missing.length = 0;
          }
        }
      }
    }
  }
  if (missing.length) throw buildMissingProfileError();
  for (const key of ['adapterPackage', 'personalCredential', 'codeagentDir']) {
    if (key === 'adapterPackage' && !profile[key]) continue;
    if (!isAbsolute(profile[key])) throw new ProfileError('PROFILE_INVALID', `上游配置里的路径必须是绝对路径：${key}`);
  }
  if (profile.fallbackSuite) {
    profile.signerCacheDir = profile.fallbackSuite.cacheDir;
    profile.sources.signerCacheDir = 'hub:fallback-suite';
    profile.signerInit = { needed: false, fallbackSuite: true };
    profile.diagnostics = diagnostics();
    return profile;
  }
  const { found, tried: cacheTried } = await findSignerCache({ dataDir, env, signerCacheEnv: profile.signerCacheEnv,
    configured: profile.signerCacheDir, version: profile.codeagentVersion, reuse: user.reuseSignerCaches !== false });
  for (const t of cacheTried) note('signerCacheDir', `signer-cache:${t.source}:${t.state}`);
  if (found) note('signerCacheDir', `signer-cache:${found.source}:ok`);
  if (found) {
    profile.signerCacheDir = found.dir; // reused read-only: on a hit the signer reads it and writes nothing
    profile.sources.signerCacheDir = found.source; // hub | adapter-env | adapter | codeagent | config | prototype
    profile.signerInit = { needed: false };
  } else {
    // First use or CodeAgent upgraded: the adapter's own first-time initialization fills Hub's cache (loadSigner).
    profile.signerCacheDir = hubSignerCacheDir(dataDir);
    profile.sources.signerCacheDir = 'hub:first-init';
    profile.signerInit = { needed: true, reason: cacheTried.some(t => t.state === 'version') ? 'version' : 'missing',
      text: signerInitReason(cacheTried, profile.codeagentVersion), tried: cacheTried.map(t => ({ source: t.source, state: t.state })) };
  }
  if (profile.signerMode === 'native' && isSignerVersion(profile.codeagentVersion)
      && !await findNativeRuntime({ codeagentDir: profile.codeagentDir,
        runtimeDir: join(profileDir, 'native-runtime', profile.codeagentVersion) })) {
    // Existing adapter/CodeAgent caches are read-only. A native-runtime probe writes only Hub's cache.
    profile.signerCacheDir = hubSignerCacheDir(dataDir);
    profile.sources.signerCacheDir = 'hub:native-runtime-init';
    profile.signerInit = { needed: true, reason: 'native-files', text: 'CodeAgent 签名运行库尚未释放',
      tried: cacheTried.map(t => ({ source: t.source, state: t.state })) };
  }
  profile.diagnostics = diagnostics();
  return profile;
}

// First-time initialization: the signer may start the CodeAgent CLI once (hidden, no shell); the whole
// init is bounded by this timeout. The adapter's own CLI run is limited to 15 s by the signer itself.
export const SIGNER_INIT_TIMEOUT_MS = 60_000;

// The probe runs CodeAgent with empty settings (--settings {} --setting-sources ''), so the user's default model is not
// loaded. CodeAgent 1.2615.02.05 then sees an empty model, prints a hint to pick one with --model and exits 1 before
// writing the signer log (company report 2026-11-20: 6 of 7 starts failed). Older releases had a built-in default.
// The probe therefore always names a model, in this order: upstream.json stampProbeModel, the default model in the
// user's CodeAgent settings (unless the account's own model list excludes it), the account's model list, the cached
// company model catalog, and Hub's long-standing default. The first two different ones are used (the second on retry).
export const STAMP_PROBE_DEFAULT_MODEL = 'GLM-5.2-WX-Auto';
const PROBE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:()-]{0,79}$/;
const OTHER_CLI_MODEL = /^(?:claude-|fable|opus|sonnet|haiku|gpt-|o\d|gemini|chatgpt-web)/i;
function hubModule(name) {
  const here = fileURLToPath(import.meta.url);
  for (const file of [here, here.replace(/app\.asar\.unpacked([\\/])/, 'app.asar$1')]) {
    try { return createRequire(file)(name); } catch { /* try the next location */ }
  }
  return null;
}
const readConfiguredModels = configDir => (configDir ? hubModule('../codeagent-models.js')?.configuredModels?.(configDir) : null) || null;
const readCatalogCache = dataDir => hubModule('./model-catalog.cjs')?.readCache?.(dataDir) || null;
/** -> { models: [up to limit model ids], source: category of the first }. Never throws. */
function collectStampProbeModels(profile, { dataDir = '', readConfigured = readConfiguredModels, readCatalog = readCatalogCache, limit = 2 } = {}) {
  const out = [];
  let source = '';
  const add = (id, from) => {
    const value = text(id);
    if (!PROBE_MODEL.test(value) || OTHER_CLI_MODEL.test(value)) return;
    if (out.some(m => m.toLowerCase() === value.toLowerCase())) return;
    if (!out.length) source = from;
    out.push(value);
  };
  add(profile?.stampProbeModel, 'config:upstream.json');
  let configured = null;
  try { configured = readConfigured(configDirOf(profile?.personalCredential || '')); } catch { configured = null; }
  const list = Array.isArray(configured?.models) ? configured.models.filter(m => typeof m === 'string') : [];
  const def = text(configured?.defaultModel);
  if (def && (!configured?.authoritative || list.some(m => m.toLowerCase() === def.toLowerCase()))) add(def, 'codeagent:settings');
  for (const id of list) add(id, configured?.authoritative ? 'codeagent:account-models' : 'codeagent:config');
  let cache = null;
  try { cache = dataDir ? readCatalog(dataDir) : null; } catch { cache = null; }
  for (const m of cache?.accounts?.personal?.models || []) add(m?.menuId || m?.id, 'hub:model-catalog');
  add(STAMP_PROBE_DEFAULT_MODEL, 'hub:default');
  return { models: out.slice(0, limit), source };
}
export function stampProbeModels(profile, options = {}) {
  return collectStampProbeModels(profile, { ...options, limit: 2 });
}

// 下次探测开始前尽力清理上次因 Windows 原生库映射未能在退出前删掉的 <版本>.rejected-<时间戳>-<8位hex> 目录：
// 只认该固定前缀格式、只在 native-runtime 这一层操作、逐项 lstat 拒绝任何符号链接或目录联接、删不掉静默跳过不报错。
const REJECTED_RUNTIME_SUFFIX_RE = /^\d{13,14}-[0-9a-f]{8}$/;
async function pruneRejectedRuntimeDirs(nativeRuntimeRoot) {
  if (!nativeRuntimeRoot || !isAbsolute(nativeRuntimeRoot)) return;
  try {
    const rootStat = await lstat(nativeRuntimeRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return;
    const entries = await readdir(nativeRuntimeRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const idx = entry.name.indexOf('.rejected-');
      if (idx <= 0) continue;
      const verPart = entry.name.slice(0, idx);
      const tailPart = entry.name.slice(idx + '.rejected-'.length);
      if (!isSignerVersion(verPart) || !REJECTED_RUNTIME_SUFFIX_RE.test(tailPart)) continue;
      const target = join(nativeRuntimeRoot, entry.name);
      try {
        const st = await lstat(target);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        const children = await readdir(target, { withFileTypes: true });
        let onlyPlainFiles = true;
        const files = [];
        for (const child of children) {
          const childPath = join(target, child.name);
          const cst = await lstat(childPath);
          if (cst.isSymbolicLink() || !cst.isFile()) {
            onlyPlainFiles = false;
            break;
          }
          files.push(childPath);
        }
        if (!onlyPlainFiles) continue;
        let allUnlinked = true;
        for (const file of files) {
          try { await unlink(file); } catch { allUnlinked = false; }
        }
        if (allUnlinked) await rmdir(target).catch(() => {});
      } catch { /* 仍被占用或无权限时跳过，不阻塞探测 */ }
    }
  } catch { /* 目录尚未创建或不可读时跳过 */ }
}

/**
 * Loads the built-in signer, or an explicitly configured legacy adapter.
 * First use runs a hidden CodeAgent probe with one safe no-log retry; the stamp must match the installed version.
 * -> { signer, adapterSha256, firstInit: { ran, ms, reason, cliRuns } }
 */
export async function loadSigner(profile, { workDir, timeoutMs = SIGNER_INIT_TIMEOUT_MS, retryDelayMs = 1500, testOnlySpawnDelegate, stampProbe = probeNativeStamp, modelReaders } = {}) {
  const native = profile.signerMode === 'native' || !profile.adapterPackage;
  if (native && profile.reuseSignerCaches !== false) {
    await salvageExistingSignerSuite({ workDir, candidateCacheDirs: [profile.signerCacheDir] });
  }
  const tryArchivedFallback = async (reasonCode, infoFn) => {
    if (!native || profile.reuseSignerCaches === false || profile.allowVersionFallback === false) return null;
    if (!reasonCode || !STRUCTURAL_FALLBACK_CODES.has(String(reasonCode))) return null;
    const suites = profile.fallbackSuite
      ? [profile.fallbackSuite, ...(await listArchivedSuites(workDir, { excludeVersion: profile.fallbackSuite.version }))]
      : await listArchivedSuites(workDir);
    for (const suite of suites) {
      const prevEnv = process.env[profile.signerCacheEnv];
      process.env[profile.signerCacheEnv] = suite.cacheDir;
      let fallbackSigner = null;
      try {
        fallbackSigner = await initializeCacheOnlySigner({
          codeagentDir: profile.codeagentDir,
          loadSigner: () => createNativeSigner({
            version: suite.version,
            cacheDir: suite.cacheDir,
            codeagentDir: profile.codeagentDir,
            runtimeDir: suite.runtimeDir,
            tempDir: '',
            appId: profile.appId,
            telemetryUrl: profile.telemetryUrl || '',
            allowMissingCli: true,
          }),
          allowStampProbe: false,
          timeoutMs,
          ...(testOnlySpawnDelegate ? { testOnly: true, testOnlySpawnDelegate } : {}),
        });
        if (fallbackSigner.codeagentVersion() === suite.version) {
          const installedVersion = profile.fallbackSuite ? null : (profile.codeagentVersion || null);
          if (installedVersion && installedVersion !== suite.version) profile.installedCodeAgentVersion = installedVersion;
          profile.codeagentVersion = suite.version;
          const fallbackMeta = { active: true, usedVersion: suite.version, installedVersion, reason: String(reasonCode) };
          return {
            signer: fallbackSigner,
            adapterSha256: 'hub-native',
            firstInit: infoFn ? infoFn({ fallback: fallbackMeta }) : { ran: false, ms: 0, reason: null, cliRuns: 0, fallback: fallbackMeta },
          };
        }
        try { fallbackSigner?.cleanup?.(); } catch { /* ignore */ }
      } catch {
        try { fallbackSigner?.cleanup?.(); } catch { /* ignore */ }
      } finally {
        if (prevEnv === undefined) delete process.env[profile.signerCacheEnv];
        else process.env[profile.signerCacheEnv] = prevEnv;
      }
    }
    return null;
  };
  if (profile.fallbackSuite) {
    const recovered = await tryArchivedFallback(profile.fallbackReason || 'CODEAGENT_CLI_UNAVAILABLE', null);
    if (recovered) return recovered;
    const origError = profile.fallbackOriginalError;
    profile.codeagentVersion = '';
    delete profile.sources.codeagentVersion;
    delete profile.fallbackSuite;
    delete profile.fallbackReason;
    delete profile.fallbackOriginalError;
    if (origError) throw origError;
    throw new ProfileError('PROFILE_INCOMPLETE', '公司模型暂时用不了：读不到 CodeAgent 版本', ['codeagentVersion']);
  }
  // 新版安装布局（顶层只有启动器）里找不到命令行：若有历史归档套件先短延时复核一次防升级中瞬态缺文件，仍缺再按策略试归档套件或报错（Issue #850）。
  if (cliPath.versionedCliMissing(profile.codeagentDir)) {
    if (profile.allowVersionFallback !== false && retryDelayMs > 0 && (await listArchivedSuites(workDir)).length > 0) await sleep(retryDelayMs);
    if (cliPath.versionedCliMissing(profile.codeagentDir)) {
      const recovered = await tryArchivedFallback('CODEAGENT_CLI_MISSING', null);
      if (recovered) return recovered;
      throw new ProfileError('CODEAGENT_CLI_MISSING', '公司模型暂时用不了：' + codeagentMissingText(profile.codeagentDir));
    }
  }
  if (native && !isSignerVersion(profile.codeagentVersion)) throw new ProfileError('SIGNER_VERSION', '无法核实 CodeAgent 版本，请检查安装是否完整');
  let sha = 'hub-native', signerFile = '';
  const runtimeDir = join(workDir, 'native-runtime', String(profile.codeagentVersion));
  if (!native) {
    const archive = await readFile(profile.adapterPackage);
    sha = createHash('sha256').update(archive).digest('hex');
    if (profile.adapterPackageSha256 && sha !== profile.adapterPackageSha256) {
      throw new ProfileError('ADAPTER_CHANGED', '模型适配包和登记的不一致（文件被替换过），请核对后更新上游配置');
    }
    const dir = join(workDir, 'adapter-' + sha.slice(0, 16));
    signerFile = join(dir, 'package', 'lib', 'signer.js');
    if (!existsSync(signerFile)) {
      await mkdir(dir, { recursive: true });
      const copy = join(dir, 'adapter.tgz');
      await writeFile(copy, archive);
      await exec(SYSTEM_TAR, ['-xf', copy, '-C', dir, 'package/package.json', 'package/lib/signer.js'],
        { windowsHide: true, timeout: 15000, maxBuffer: 32768, encoding: 'utf8' });
    }
  }
  // Ambient TEMP may hold a DLL from a different CodeAgent release. The default
  // path reuses only our versioned cache or the installation's own runtime pair.
  const nativeMissing = native && !await findNativeRuntime({ codeagentDir: profile.codeagentDir, runtimeDir });
  const firstInit = !!profile.signerInit?.needed || nativeMissing;
  const signerCacheDir = nativeMissing ? join(workDir, 'signer-cache') : profile.signerCacheDir;
  const started = Date.now();
  const probeTimeoutMs = Math.max(1000, timeoutMs - 15_000);
  // Diagnostics of the first-time run (counts, booleans, categories; never the stamp, log or CLI output).
  let probe = null, cacheWrite = null, initStamp = '', initVerifyModel = '';
  const info = extra => ({ ran: firstInit, ms: Date.now() - started, reason: profile.signerInit?.reason || null,
    cliRuns: probe?.cliRuns ?? (probe?.cliStarted ? 1 : 0), method: firstInit ? 'native-cli' : null, probe, cacheWrite, ...extra });
  const discardUnverifiedInstallTempCache = async () => {
    if (!(firstInit && native && probe?.retainedFrom === 'install-temp')) return;
    if (resolve(signerCacheDir).toLowerCase() === resolve(join(workDir, 'signer-cache')).toLowerCase()) {
      await rm(join(signerCacheDir, STAMP_FILE), { force: true }).catch(() => {});
    }
    // Windows 上已映射的 DLL 可能无法直接 unlink，但目录可重命名移出 runtimeDir，确保下次启动重新探测而不留脏目录。
    const rejectedDir = `${runtimeDir}.rejected-${Date.now()}-${randomBytes(4).toString('hex')}`;
    let targetToRemove = runtimeDir;
    try {
      await rename(runtimeDir, rejectedDir);
      targetToRemove = rejectedDir;
    } catch { /* runtimeDir 已不存在或无法改名时直接尝试删除原路径 */ }
    await rm(targetToRemove, { recursive: true, force: true }).catch(() => {});
  };
  if (firstInit) {
    if (native) await pruneRejectedRuntimeDirs(join(workDir, 'native-runtime'));
    const workRoot = join(workDir, 'first-init');
    await mkdir(workRoot, { recursive: true });
    let result;
    const probeModels = collectStampProbeModels(profile, { dataDir: dirname(workDir), ...(modelReaders || {}), limit: 4 });
    const extraModels = probeModels.models.slice(2);
    const fallbackFfi = native ? await findReusableKoffi(workDir, { requirePe: false }) : '';
    const installTempBefore = native ? await snapshotInstallTemp(profile.codeagentDir) : null;
    const runProbe = async left => {
      try {
        return await stampProbe({ cliExe: cliPath.codeagentCliFile(profile.codeagentDir), configDir: configDirOf(profile.personalCredential),
          expectedVersion: profile.codeagentVersion, workRoot, timeoutMs: left, model: probeModels.models[0] || '',
          fallbackModel: probeModels.models[1] || '', ...(extraModels.length ? { extraModels } : {}),
          ...(native ? { nativeRuntimeDir: runtimeDir } : {}),
          ...(fallbackFfi ? { fallbackFfi } : {}), ...(installTempBefore ? { installTempBefore } : {}) });
      } catch (error) {
        const code = /^[A-Z0-9_]{1,40}$/.test(error?.code || '') ? error.code : 'unknown';
        return { ok: false, report: { ran: true, cliStarted: false, cliExitCode: null, stoppedBy: 'start-failed',
          consoleMode: 'unknown', logExists: false, logBytes: 0, elapsedMs: Date.now() - started, stderrPreview: [], error: 'PROBE_FAILED:' + code } };
      }
    };
    result = await runProbe(probeTimeoutMs);
    // 签名信息拿到了、但 CodeAgent 退出得太快，解出的签名运行库在保留前就被它清掉了（机器忙时更容易发生；
    // 2026-12-06 全新用户验收：第一个用到模型的功能因此失败、整个反代停在「未就绪」）。时间还够就再跑一次探测。
    const left = probeTimeoutMs - (Date.now() - started);
    let nativeRetry = null;
    if (!result.ok && result.report?.error === 'SIGNER_NATIVE_FILES_MISSING' && left > 20_000) {
      const again = await runProbe(left);
      nativeRetry = { ok: !!again.ok, error: again.report?.error || null,
        // 重试也失败时才记它看到了什么、怎么结束的（失败提示据此判断要不要叫用户回退 CodeAgent，#3061 / #3180）
        ...(!again.ok && again.report?.nativeMiss ? { missVerdict: again.report.nativeMiss.verdict, nativeMiss: again.report.nativeMiss } : {}), ...(!again.ok && again.report?.stoppedBy ? { stoppedBy: again.report.stoppedBy } : {}) };
      if (again.ok) result = again;
    }
    probe = { ...result.report, modelSource: probeModels.source || null, ...(nativeRetry ? { nativeRetry } : {}) };
    if (!result.ok) {
      const code = probe.error === 'SIGNER_INIT_CACHE_WRITE' ? 'SIGNER_INIT_CACHE_WRITE'
        : probe.error === 'SIGNER_NATIVE_FILES_MISSING' ? 'SIGNER_NATIVE_FILES_MISSING'
        : probe.error === 'CLI_TIMEOUT' ? 'SIGNER_INIT_TIMEOUT' : probe.cliStarted ? 'SIGNER_INIT_NO_STAMP' : 'SIGNER_INIT_CLI_FAILED';
      const timedOutWaitingForFiles = code === 'SIGNER_NATIVE_FILES_MISSING'
        && (probe.stoppedBy === 'timeout' || probe.nativeRetry?.stoppedBy === 'timeout');
      const recovered = timedOutWaitingForFiles ? null : await tryArchivedFallback(code, info);
      if (recovered) return recovered;
      const error = new ProfileError(code, signerInitFailureMessage(code, { version: profile.codeagentVersion, timeoutMs: probeTimeoutMs, detail: probe.error, report: probe }));
      error.firstInit = info(); throw error;
    }
    initStamp = String(result.stamp || '');
    initVerifyModel = probeModels.models[0] || '';
    try { cacheWrite = { ok: true, category: await writeStampCache(signerCacheDir, profile.codeagentVersion, result.stamp) }; }
    catch (error) {
      await discardUnverifiedInstallTempCache();
      cacheWrite = { ok: false, category: 'hub-signer-cache', error: String(error?.code || 'unknown').slice(0, 40) };
      const failed = new ProfileError('SIGNER_INIT_CACHE_WRITE', signerInitFailureMessage('SIGNER_INIT_CACHE_WRITE', { version: profile.codeagentVersion }));
      failed.firstInit = info(); throw failed;
    }
  }
  const previous = process.env[profile.signerCacheEnv];
  process.env[profile.signerCacheEnv] = signerCacheDir; // this dedicated proxy process only
  let summary = null, signer = null;
  const initCurrentOnce = () => initializeCacheOnlySigner({ codeagentDir: profile.codeagentDir,
    loadSigner: () => native ? createNativeSigner({ version: profile.codeagentVersion, cacheDir: signerCacheDir,
      codeagentDir: profile.codeagentDir, runtimeDir, tempDir: '', appId: profile.appId, telemetryUrl: profile.telemetryUrl || '' })
      : import(pathToFileURL(signerFile).href),
    allowStampProbe: false, timeoutMs,
    onSummary: s => { summary = s; },
    ...(testOnlySpawnDelegate ? { testOnly: true, testOnlySpawnDelegate } : {}) });
  try {
    // The stamp cache is in place now, so the signer itself never needs to start the CLI (a CLI spawn is blocked).
    try {
      signer = await initCurrentOnce();
    } catch (firstLoadErr) {
      if (native && firstLoadErr?.code === 'SIGNER_NATIVE_LOAD_FAILED' && retryDelayMs > 0) {
        await sleep(retryDelayMs);
        signer = await initCurrentOnce();
      } else {
        throw firstLoadErr;
      }
    }
    if (signer.codeagentVersion() !== profile.codeagentVersion) throw new ProfileError('SIGNER_VERSION', 'CodeAgent 版本和签名模块不一致');
    if (firstInit && (await inspectStamp(signerCacheDir, profile.codeagentVersion)).state !== 'ok') {
      throw new ProfileError('SIGNER_INIT_NO_STAMP', signerInitFailureMessage('SIGNER_INIT_NO_STAMP', { version: profile.codeagentVersion }));
    }
    // #3180 Case 1A：从共享安装根 temp\codeagent 保留的运行库，在唯一一对 + 本次写入/加载校验基础上，
    // 再核对传入 snapengine_signer_create 的 kernelVersion 与本地 signHash3 自检通过；
    // 注意不调 signer.cleanup()（Windows 上 FreeLibrary 可能死锁），改为移出并清理未通过校验的缓存目录且不归档。
    if (firstInit && native && probe?.retainedFrom === 'install-temp') {
      const expectedKernel = `${profile.codeagentVersion}-win32-x64-${initStamp}`;
      if (!initStamp || (typeof signer.kernelVersion === 'function' && signer.kernelVersion() !== expectedKernel)) {
        throw new ProfileError('SIGNER_VERSION', 'CodeAgent 版本和签名模块不一致');
      }
      try {
        const verified = await signer.signHash3('hub-install-temp-verify', initVerifyModel);
        if (!verified || typeof verified.hash3 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(verified.hash3)) {
          throw Object.assign(new Error('SIGNER_NATIVE_CREATE_FAILED'), { code: 'SIGNER_NATIVE_CREATE_FAILED' });
        }
      } catch {
        throw Object.assign(new Error('SIGNER_NATIVE_CREATE_FAILED'), { code: 'SIGNER_NATIVE_CREATE_FAILED' });
      }
    }
    if (native) {
      const rt = await findNativeRuntime({ codeagentDir: profile.codeagentDir, runtimeDir });
      if (rt) {
        await archiveSignerSuite({ workDir, version: profile.codeagentVersion, stampCacheDir: signerCacheDir, dll: rt.dll, ffi: rt.ffi });
      }
    }
    return { signer, adapterSha256: sha, firstInit: firstInit ? info({ signerCliBlocked: summary?.cliBlocked ?? 0 }) : { ran: false, ms: 0, reason: null, cliRuns: 0 } };
  } catch (error) {
    signer = null;
    await discardUnverifiedInstallTempCache();
    if (previous === undefined) delete process.env[profile.signerCacheEnv]; else process.env[profile.signerCacheEnv] = previous;
    const recovered = await tryArchivedFallback(error?.code || 'SIGNER_INIT_FAILED', info);
    if (recovered) return recovered;
    if (error instanceof ProfileError) { error.firstInit = info(); throw error; }
    const code = String(error?.code || '');
    const preserved = new Set(['SIGNER_INIT_SPAWN_BLOCKED', 'SIGNER_INIT_TIMEOUT', 'SIGNER_NATIVE_LOAD_FAILED', 'SIGNER_NATIVE_CREATE_FAILED', 'SIGNER_NATIVE_FILES_MISSING']);
    const wrapped = preserved.has(code)
      ? new ProfileError(code, signerInitFailureMessage(code, { version: profile.codeagentVersion, timeoutMs }))
      : new ProfileError('SIGNER_INIT_FAILED', firstInit ? signerInitFailureMessage(code, { version: profile.codeagentVersion })
        : '签名模块初始化失败（请确认 CodeAgent 已安装并登录过）：' + (code || 'unknown'));
    wrapped.firstInit = info({ signerCliBlocked: error?.spawnSummary?.cliBlocked ?? summary?.cliBlocked ?? 0 });
    throw wrapped;
  }
}
