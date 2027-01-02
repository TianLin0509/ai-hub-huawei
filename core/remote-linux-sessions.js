'use strict';
// 远程 Linux SSH / CodeAgent 会话发现与一键恢复核心模块（方向 10 合理裁剪版）。
// 设计边界：
// - 仅基于本机标准 OpenSSH（~/.ssh/config + 用户主动保存的主机配置），严禁保存明文密码/私钥；
// - 探测命令严格只读、带 BatchMode=yes 与 ConnectTimeout=8、子进程显式 windowsHide: true；
// - 所有主机名、端口、路径、会话 ID、CLI 与启动模板均经过严格白名单校验与 POSIX 单引号安全转义；
// - 对纯本地用户 100% 零侵入：未配置 SSH 主机时不创建文件、不发任何探测或网络请求。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const CONNECT_TIMEOUT_S = 8;
const DISCOVER_TIMEOUT_MS = 15_000;
const DEFAULT_DISCOVER_LIMIT = 30;
const MAX_DISCOVER_LIMIT = 100;
const MAX_SSH_CONFIG_HOSTS = 50;
const MAX_SAVED_HOSTS = 50;
const MAX_CONFIG_FILE_BYTES = 256 * 1024;
const MAX_STDOUT_BYTES = 512 * 1024;
const MAX_STDERR_BYTES = 32 * 1024;

const DEFAULT_CLI = 'codeagent';
const DEFAULT_LAUNCH_TEMPLATE = 'cd -- {cwd} && {cli} --resume {sessionId}';
const DEFAULT_NO_CWD_TEMPLATE = '{cli} --resume {sessionId}';

const MARKER_CLI = '__HUB_RL_CLI__';
const MARKER_ROW = '__HUB_RL_ROW__';
const MARKER_RAW = '__HUB_RL_RAW__';
const MARKER_DONE = '__HUB_RL_DONE__';

const SAVED_HOSTS_FILE = 'remote-linux-hosts.json';

const FORBIDDEN_SECRET_FIELDS = new Set([
  'password', 'passwd', 'pass', 'passphrase', 'secret', 'token',
  'privatekey', 'private_key', 'apikey', 'api_key', 'credential',
  'credentials', 'authtoken', 'auth_token', 'sshpassword', 'ssh_password',
]);

// 严格白名单正则：拒绝前导 -（防 ssh 选项注入）、通配符与任何 shell 元字符。
const ALIAS_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const HOSTNAME_RE = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]{0,252}|\[[0-9A-Fa-f:.]{2,45}\])$/;
const TARGET_RE = /^(?:([A-Za-z0-9_][A-Za-z0-9._-]{0,63})@)?([A-Za-z0-9_][A-Za-z0-9._-]{0,252}|\[[0-9A-Fa-f:.]{2,45}\])(?::(\d{1,5}))?$/;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/;
const BARE_CLI_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PATH_CLI_RE = /^(?:~\/|\/)[A-Za-z0-9._/-]{1,200}$/;
// 允许 Linux 常见路径字符（含空格与中文目录名），严格排除一切 shell 元字符、引号与控制字符。
const SAFE_REMOTE_PATH_RE = /^(?:~(?:\/[A-Za-z0-9._/@+:\- \u4e00-\u9fff]*)?|\/[A-Za-z0-9._/@+:\- \u4e00-\u9fff]*)$/;
// 启动模板在 {cli} 后仅允许 {sessionId} 与严格的 --flag[=value] 参数白名单，禁止任意裸命令、环境变量赋值与自由 &&。
const TEMPLATE_FLAG_RE = /^--[A-Za-z0-9][A-Za-z0-9-]{0,31}(?:=[A-Za-z0-9._/-]{1,64})?$/;
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

const MAX_DISCOVER_TIMEOUT_MS = 60_000;
const REMOTE_CLI_CANDIDATES = ['codeagent', 'codeagentcli', 'claude'];

function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '');
}

// POSIX 单引号安全转义：单引号内部不展开任何变量、命令替换或通配符。
function shellQuotePosix(value) {
  const str = String(value == null ? '' : value);
  if (str.includes('\0')) throw new Error('参数包含非法空字节');
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

// PowerShell 单引号安全转义。
function quotePowerShell(value) {
  const str = String(value == null ? '' : value);
  if (str.includes('\0')) throw new Error('参数包含非法空字节');
  return `'${str.replace(/'/g, "''")}'`;
}

function validatePort(value) {
  if (value === undefined || value === null || value === '') {
    return { ok: true, port: 0 };
  }
  const raw = String(value).trim();
  if (!/^\d{1,5}$/.test(raw)) {
    return { ok: false, error: 'SSH 端口必须是 1 到 65535 之间的整数' };
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: 'SSH 端口必须在 1 到 65535 之间' };
  }
  return { ok: true, port };
}

function validateSshHost(input, { user: explicitUser = '', port: explicitPort = '' } = {}) {
  const raw = String(input || '').trim();
  if (!raw) return { ok: false, error: '请填写 SSH 主机别名或地址（例如 dev-linux 或 user@10.0.0.10）' };
  if (raw.length > 255) return { ok: false, error: 'SSH 主机地址过长' };
  if (raw.startsWith('-')) return { ok: false, error: 'SSH 主机名不能以 - 开头' };
  if (/[*?!\s'"`$&|;<>()\\{}\r\n\0/]/.test(raw)) {
    return { ok: false, error: 'SSH 主机名包含不允许的字符（不能含通配符、空白或命令行符号）' };
  }
  const match = raw.match(TARGET_RE);
  if (!match) {
    return { ok: false, error: 'SSH 主机格式不对，请填别名、主机名或 用户名@主机[:端口]' };
  }
  const parsedUser = match[1] || '';
  const hostPart = match[2];
  const parsedPortStr = match[3] || '';
  if (!hostPart.startsWith('[') && hostPart.includes('..')) {
    return { ok: false, error: 'SSH 主机名不能包含连续点号（..）' };
  }
  const userStr = String(explicitUser || parsedUser || '').trim();
  if (userStr && !USER_RE.test(userStr)) {
    return { ok: false, error: 'SSH 用户名格式不对（仅允许字母、数字、点、下划线和短横线）' };
  }
  const portInput = (explicitPort !== undefined && explicitPort !== null && explicitPort !== '')
    ? explicitPort
    : parsedPortStr;
  const portCheck = validatePort(portInput);
  if (!portCheck.ok) return portCheck;
  const hostLiteral = hostPart;
  const hostBare = hostPart.replace(/^\[|\]$/g, '');
  const destination = userStr ? `${userStr}@${hostBare}` : hostBare;
  const targetLiteral = userStr ? `${userStr}@${hostLiteral}` : hostLiteral;
  const port = portCheck.port;
  const label = `${targetLiteral}${port ? `:${port}` : ''}`;
  return { ok: true, user: userStr, host: hostLiteral, hostBare, port, destination, targetLiteral, label };
}

function validateRemotePath(input, { allowEmpty = true } = {}) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw) {
    return allowEmpty
      ? { ok: true, path: '' }
      : { ok: false, error: '请填写远端 Linux 工作目录（如 ~/project 或 /data/work）' };
  }
  if (raw.length > 1024) return { ok: false, error: '远端目录路径过长（最多 1024 字符）' };
  if (/[\x00-\x1f\x7f]/.test(raw)) return { ok: false, error: '远端目录不能包含换行或控制字符' };
  if (/[\\'"`$&|;<>(){}*?]/.test(raw)) {
    return { ok: false, error: '远端目录包含不允许的字符（不能含引号、反斜杠或 shell 元字符）' };
  }
  if (/(?:^|\/)\.\.(?:\/|$)/.test(raw)) {
    return { ok: false, error: '远端目录不能包含上级目录跳转（..）' };
  }
  if (!SAFE_REMOTE_PATH_RE.test(raw)) {
    return { ok: false, error: '远端目录必须是以 / 或 ~ 开头的 Linux 路径' };
  }
  const normalized = raw.length > 1 && raw !== '~/' ? raw.replace(/\/+$/, '') : (raw === '~/' ? '~' : raw);
  return { ok: true, path: normalized };
}

// POSIX §2.6.1 保证未加引号的前导 ~ 展开为 $HOME 且不发生词分割或通配展开；
// 避免生成双引号 "$HOME"，防止 Windows PowerShell 5.1 传参给原生 ssh.exe 时剥离双引号。
function formatRemotePathExpr(remotePath) {
  const check = validateRemotePath(remotePath, { allowEmpty: false });
  if (!check.ok) throw new Error(check.error);
  const p = check.path;
  if (p === '~') return '~';
  if (p.startsWith('~/')) return `~/${shellQuotePosix(p.slice(2))}`;
  return shellQuotePosix(p);
}

function validateSessionId(input) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw) return { ok: false, error: '缺少远端会话 ID' };
  if (raw.includes('..') || !SESSION_ID_RE.test(raw)) {
    return { ok: false, error: '会话 ID 格式无效（仅允许字母、数字、点、下划线和短横线，且不能以符号开头）' };
  }
  return { ok: true, sessionId: raw };
}

function validateRemoteCli(input, provider = '') {
  const fallback = provider === 'claude' ? 'claude' : DEFAULT_CLI;
  const raw = String(input == null ? '' : input).trim() || fallback;
  if (raw.length > 200) return { ok: false, error: '远端 CLI 命令过长' };
  if (raw.startsWith('-')) return { ok: false, error: '远端 CLI 命令不能以 - 开头' };
  if (/[\x00-\x1f\x7f\s'"`$&|;<>(){}*?\\]/.test(raw) || raw.includes('..') || raw.endsWith('/')) {
    return { ok: false, error: '远端 CLI 命令包含不允许的字符，请填命令名（如 codeagent / claude）或完整 POSIX 路径' };
  }
  if (!BARE_CLI_RE.test(raw) && !PATH_CLI_RE.test(raw)) {
    return { ok: false, error: '远端 CLI 命令格式无效' };
  }
  const baseName = path.posix.basename(raw);
  if (!REMOTE_CLI_CANDIDATES.includes(baseName)) {
    return { ok: false, error: `远端 CLI 仅允许 ${REMOTE_CLI_CANDIDATES.join(' / ')}（可填完整 POSIX 路径）` };
  }
  return { ok: true, cli: raw };
}

function formatRemoteCliExpr(cli) {
  const check = validateRemoteCli(cli);
  if (!check.ok) throw new Error(check.error);
  const val = check.cli;
  if (val.startsWith('~/')) return `~/${shellQuotePosix(val.slice(2))}`;
  if (BARE_CLI_RE.test(val)) return val;
  return shellQuotePosix(val);
}

function validateLaunchTemplate(input) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw) return { ok: true, template: '', hasCd: false, cliArgs: [] };
  if (raw.length > 256) return { ok: false, error: '远端启动模板过长（最多 256 字符）' };
  if (/[\x00-\x1f\x7f'"`$|<>;()\\*?]/.test(raw)) {
    return { ok: false, error: '远端启动模板包含不允许的字符（不能含引号、管道、分号或命令替换）' };
  }
  const tokens = raw.split(/\s+/).filter(Boolean);
  if (!tokens.length || tokens.length > 12) {
    return { ok: false, error: '远端启动模板格式无效' };
  }
  let hasCd = false;
  let rest = tokens;
  if (tokens[0] === 'cd') {
    if (tokens[1] === '{cwd}' && tokens[2] === '&&') {
      hasCd = true;
      rest = tokens.slice(3);
    } else if (tokens[1] === '--' && tokens[2] === '{cwd}' && tokens[3] === '&&') {
      hasCd = true;
      rest = tokens.slice(4);
    } else {
      return { ok: false, error: '远端启动模板的 cd 前缀仅允许固定写法 "cd {cwd} &&" 或 "cd -- {cwd} &&"' };
    }
  }
  if (!rest.length || rest[0] !== '{cli}') {
    return { ok: false, error: '远端启动模板必须以 {cli}（或固定前缀 cd {cwd} && {cli}）开头，禁止前置命令或环境变量赋值' };
  }
  const cliArgs = rest.slice(1);
  if (!cliArgs.length) {
    return { ok: false, error: '远端启动模板必须在 {cli} 后包含 {sessionId}' };
  }
  let sessionIdCount = 0;
  for (const tok of cliArgs) {
    if (tok === '{sessionId}') {
      sessionIdCount += 1;
      continue;
    }
    if (!TEMPLATE_FLAG_RE.test(tok) || tok.includes('..')) {
      return { ok: false, error: `远端启动模板包含不允许的片段：${tok}` };
    }
  }
  if (sessionIdCount !== 1) {
    return { ok: false, error: '远端启动模板必须且仅能包含 1 个 {sessionId} 占位符' };
  }
  const normalized = `${hasCd ? 'cd -- {cwd} && ' : ''}{cli} ${cliArgs.join(' ')}`;
  return { ok: true, template: normalized, hasCd, cliArgs };
}

function assertNoSecretFields(obj) {
  if (!obj || typeof obj !== 'object') return;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_SECRET_FIELDS.has(String(key).toLowerCase())) {
      const val = obj[key];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        throw new Error('为了账号安全，Hub 不保存 SSH 密码、口令或私钥，请改用本机 SSH 密钥或 ssh-agent 免密登录。');
      }
    }
  }
}

// ---------- ~/.ssh/config 解析（过滤通配符与非法段） ----------

function stripInlineComment(line) {
  let inQuotes = false;
  let out = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') { inQuotes = !inQuotes; out += ch; continue; }
    if (ch === '#' && !inQuotes) break;
    out += ch;
  }
  return out;
}

function splitConfigLine(line) {
  const cleaned = stripInlineComment(String(line || '')).trim();
  if (!cleaned) return null;
  const match = cleaned.match(/^([A-Za-z][A-Za-z0-9]*)\s*(?:=\s*|\s+)(.*)$/);
  if (!match) return null;
  return { key: match[1].toLowerCase(), value: match[2].trim() };
}

function splitConfigWords(value) {
  return (String(value || '').match(/"[^"]*"|\S+/g) || []).map(w => w.replace(/^"|"$/g, ''));
}

function readConfigFileSafe(file, fsModule) {
  try {
    const stat = fsModule.statSync(file);
    if (!stat.isFile() || stat.size > MAX_CONFIG_FILE_BYTES) return '';
    return String(fsModule.readFileSync(file, 'utf8'));
  } catch {
    return '';
  }
}

function expandIncludePattern(pattern, sshDir, fsModule) {
  if (!pattern || !sshDir) return [];
  const raw = pattern.replace(/^~(?=[\\/])/, path.dirname(sshDir));
  const full = path.isAbsolute(raw) ? raw : path.join(sshDir, raw);
  const dir = path.dirname(full);
  const base = path.basename(full);
  if (!/[*?]/.test(base)) return [full];
  const re = new RegExp(
    '^' + base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$',
    'i',
  );
  try {
    return fsModule.readdirSync(dir).filter(name => re.test(name)).sort().map(name => path.join(dir, name));
  } catch {
    return [];
  }
}

function parseSshConfig(text, { sshDir = '', fsModule = fs, depth = 0, out = [], seen = new Set() } = {}) {
  let current = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const kv = splitConfigLine(line);
    if (!kv) continue;
    if (kv.key === 'host') {
      current = splitConfigWords(kv.value)
        .filter(alias => alias && !/[*?!]/.test(alias) && !alias.startsWith('-') && ALIAS_RE.test(alias))
        .map(alias => {
          const entry = { alias };
          out.push(entry);
          return entry;
        });
      continue;
    }
    if (kv.key === 'match') {
      current = [];
      continue;
    }
    if (kv.key === 'include' && depth < 2 && sshDir) {
      for (const pattern of splitConfigWords(kv.value)) {
        for (const file of expandIncludePattern(pattern, sshDir, fsModule)) {
          const key = path.resolve(file).toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          parseSshConfig(readConfigFileSafe(file, fsModule), {
            sshDir, fsModule, depth: depth + 1, out, seen,
          });
        }
      }
      continue;
    }
    const field = { hostname: 'hostName', user: 'user', port: 'port', proxyjump: 'proxyJump' }[kv.key];
    if (!field) continue;
    const firstWord = splitConfigWords(kv.value)[0] || '';
    for (const item of current) {
      if (item[field] == null) item[field] = firstWord;
    }
  }
  const deduped = [];
  const seenAliases = new Set();
  for (const item of out) {
    if (seenAliases.has(item.alias)) continue;
    seenAliases.add(item.alias);
    const portCheck = validatePort(item.port);
    const hostName = item.hostName && HOSTNAME_RE.test(item.hostName) && !item.hostName.startsWith('-') ? item.hostName : '';
    const user = item.user && USER_RE.test(item.user) ? item.user : '';
    const proxyJump = item.proxyJump && item.proxyJump.toLowerCase() !== 'none' && !/[\r\n\0]/.test(item.proxyJump)
      ? item.proxyJump : '';
    deduped.push({
      alias: item.alias,
      host: hostName || item.alias,
      hostName,
      user,
      port: portCheck.ok ? portCheck.port : 0,
      proxyJump,
      workDir: '',
      cli: DEFAULT_CLI,
      launchTemplate: '',
      source: 'ssh-config',
    });
    if (deduped.length >= MAX_SSH_CONFIG_HOSTS) break;
  }
  return deduped;
}

function resolveSshConfigPath({ home, sshConfigPath, env = process.env } = {}) {
  if (sshConfigPath) return sshConfigPath;
  const baseHome = env.AI_HUB_SSH_HOME || home || os.homedir();
  return path.join(baseHome, '.ssh', 'config');
}

function listSshConfigHosts({ home, sshConfigPath, env = process.env, fsModule = fs } = {}) {
  const cfgPath = resolveSshConfigPath({ home, sshConfigPath, env });
  const text = readConfigFileSafe(cfgPath, fsModule);
  if (!text) return [];
  const sshDir = path.dirname(cfgPath);
  const seen = new Set([path.resolve(cfgPath).toLowerCase()]);
  return parseSshConfig(text, { sshDir, fsModule, seen });
}

// ---------- 用户手动保存的主机配置（仅白名单安全字段，严禁密码） ----------

function savedHostsFilePath({ dataDir, storePath } = {}) {
  if (storePath) return storePath;
  const base = dataDir || require('./data-dir').getHubDataDir();
  return path.join(base, SAVED_HOSTS_FILE);
}

function normalizeSavedHost(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: '主机配置格式无效' };
  try {
    assertNoSecretFields(raw);
  } catch (error) {
    return { ok: false, error: error.message };
  }
  const aliasRaw = String(raw.alias || raw.host || raw.target || '').trim();
  const hostInput = String(raw.host || raw.target || aliasRaw).trim();
  const hostCheck = validateSshHost(hostInput, { user: raw.user, port: raw.port });
  if (!hostCheck.ok) return hostCheck;
  const alias = aliasRaw && ALIAS_RE.test(aliasRaw) && !aliasRaw.startsWith('-')
    ? aliasRaw
    : hostCheck.label;
  const dirCheck = validateRemotePath(raw.workDir ?? raw.dir ?? '', { allowEmpty: true });
  if (!dirCheck.ok) return dirCheck;
  const cliCheck = validateRemoteCli(raw.cli || DEFAULT_CLI);
  if (!cliCheck.ok) return cliCheck;
  const tplCheck = validateLaunchTemplate(raw.launchTemplate || '');
  if (!tplCheck.ok) return tplCheck;
  return {
    ok: true,
    entry: {
      alias,
      host: hostCheck.host,
      user: hostCheck.user,
      port: hostCheck.port,
      destination: hostCheck.destination,
      targetLiteral: hostCheck.targetLiteral,
      workDir: dirCheck.path,
      cli: cliCheck.cli,
      launchTemplate: tplCheck.template,
      source: 'saved',
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : Date.now(),
    },
  };
}

function loadSavedHosts({ dataDir, storePath, fsModule = fs } = {}) {
  const file = savedHostsFilePath({ dataDir, storePath });
  let text = '';
  try {
    if (!fsModule.existsSync(file)) return [];
    text = String(fsModule.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.hosts) ? parsed.hosts : []);
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const norm = normalizeSavedHost(row);
    if (!norm.ok) continue;
    const key = norm.entry.alias.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm.entry);
    if (out.length >= MAX_SAVED_HOSTS) break;
  }
  return out;
}

function writeSavedHosts(hosts, { dataDir, storePath, fsModule = fs } = {}) {
  const file = savedHostsFilePath({ dataDir, storePath });
  const dir = path.dirname(file);
  fsModule.mkdirSync(dir, { recursive: true });
  const sanitized = hosts.slice(0, MAX_SAVED_HOSTS).map(h => ({
    alias: h.alias,
    host: h.host,
    user: h.user || '',
    port: h.port || 0,
    workDir: h.workDir || '',
    cli: h.cli || DEFAULT_CLI,
    launchTemplate: h.launchTemplate || '',
    updatedAt: h.updatedAt || Date.now(),
  }));
  const payload = JSON.stringify({ version: 1, hosts: sanitized }, null, 2) + '\n';
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fsModule.writeFileSync(tmp, payload, 'utf8');
  fsModule.renameSync(tmp, file);
}

function saveRemoteHost(input, options = {}) {
  const norm = normalizeSavedHost({ ...(input && typeof input === 'object' ? input : {}), updatedAt: Date.now() });
  if (!norm.ok) return norm;
  const existing = loadSavedHosts(options);
  const key = norm.entry.alias.toLowerCase();
  const next = [norm.entry, ...existing.filter(h => h.alias.toLowerCase() !== key)].slice(0, MAX_SAVED_HOSTS);
  writeSavedHosts(next, options);
  return { ok: true, host: norm.entry, hosts: listRemoteHosts(options).hosts };
}

function removeRemoteHost(alias, options = {}) {
  const target = String(alias || '').trim().toLowerCase();
  if (!target) return { ok: false, error: '请指定要删除的主机别名' };
  const existing = loadSavedHosts(options);
  const next = existing.filter(h => h.alias.toLowerCase() !== target);
  if (next.length !== existing.length) {
    writeSavedHosts(next, options);
  }
  return { ok: true, removed: next.length !== existing.length, hosts: listRemoteHosts(options).hosts };
}

function listRemoteHosts(options = {}) {
  const saved = loadSavedHosts(options);
  const fromConfig = listSshConfigHosts(options);
  const configMap = new Map(fromConfig.map(h => [h.alias.toLowerCase(), h]));
  const merged = [];
  const seen = new Set();
  for (const s of saved) {
    const key = s.alias.toLowerCase();
    seen.add(key);
    const cfg = configMap.get(key);
    merged.push({
      ...s,
      hostName: cfg?.hostName || s.host,
      proxyJump: cfg?.proxyJump || '',
      inSshConfig: !!cfg,
      source: 'saved',
    });
  }
  for (const c of fromConfig) {
    const key = c.alias.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      alias: c.alias,
      host: c.alias,
      hostName: c.hostName || '',
      user: c.user || '',
      port: c.port || 0,
      destination: c.alias,
      proxyJump: c.proxyJump || '',
      workDir: '',
      cli: DEFAULT_CLI,
      launchTemplate: '',
      inSshConfig: true,
      source: 'ssh-config',
    });
  }
  return { hosts: merged, hasConfiguredHosts: merged.length > 0 };
}

function resolveHostConnection(input = {}, options = {}) {
  const rawHost = String(input.host || input.alias || input.target || '').trim();
  const listed = listRemoteHosts(options);
  const found = listed.hosts.find(h => h.alias.toLowerCase() === rawHost.toLowerCase()) || null;
  if (!found) {
    return {
      host: rawHost,
      user: input.user || '',
      port: input.port || '',
      workDir: input.workDir ?? input.dir ?? '',
      cli: input.cli || '',
      launchTemplate: input.launchTemplate || '',
      displayHost: rawHost,
    };
  }
  // 若该别名存在于 ~/.ssh/config，直接连接 alias 以复用 ProxyJump / IdentityFile / ControlMaster；
  // 否则用保留 IPv6 方括号的 targetLiteral（user@host 或 host），交由下游 validateSshHost 统一拆解。
  const connectHost = found.inSshConfig ? found.alias : (found.targetLiteral || found.host);
  const explicitUser = String(input.user || '').trim();
  const explicitPort = input.port !== undefined && input.port !== null && input.port !== '' ? input.port : '';
  return {
    host: connectHost,
    user: explicitUser || (found.inSshConfig ? '' : (found.user || '')),
    port: explicitPort || (found.source === 'saved' && found.port ? found.port : ''),
    workDir: input.workDir !== undefined ? input.workDir : (input.dir !== undefined ? input.dir : (found.workDir || '')),
    cli: input.cli || found.cli || '',
    launchTemplate: input.launchTemplate !== undefined ? input.launchTemplate : (found.launchTemplate || ''),
    displayHost: found.alias,
  };
}

// ---------- OpenSSH 路径与公共参数 ----------

function defaultSshPath(env = process.env, fsModule = fs) {
  if (env.AI_HUB_SSH_PATH) return env.AI_HUB_SSH_PATH;
  if (process.platform === 'win32') {
    const bundled = path.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
    if (fsModule.existsSync(bundled)) return bundled;
  }
  return 'ssh';
}

function isolatedSshHomeArgs(env = process.env, fsModule = fs) {
  if (!env.AI_HUB_SSH_HOME) return [];
  const dir = path.join(env.AI_HUB_SSH_HOME, '.ssh').replace(/\\/g, '/');
  const cfg = path.join(env.AI_HUB_SSH_HOME, '.ssh', 'config');
  return [
    '-F', fsModule.existsSync(cfg) ? cfg.replace(/\\/g, '/') : 'none',
    '-o', `UserKnownHostsFile=${dir}/known_hosts`,
    '-o', `IdentityFile=${dir}/id_ed25519`,
    '-o', 'IdentitiesOnly=yes',
  ];
}

// ---------- 只读远端会话探测脚本与参数拼装 ----------

// 远端只读 Python 探针：通过 argv 传 workDir 和 limit，绝不拼接原始用户输入到脚本里。
const REMOTE_PYTHON_DISCOVER = [
  'import json, os, sys',
  'work_dir = (sys.argv[1] if len(sys.argv) > 1 else "").strip()',
  'try:',
  '    limit = max(1, min(100, int(sys.argv[2]) if len(sys.argv) > 2 else 30))',
  'except Exception:',
  '    limit = 30',
  'home = os.path.expanduser("~")',
  'norm_work = ""',
  'if work_dir:',
  '    p = os.path.expanduser(work_dir) if work_dir == "~" or work_dir.startswith("~/") else work_dir',
  '    norm_work = p.rstrip("/") or "/"',
  'roots = []',
  'ca_env = os.environ.get("CODEAGENT3_CONFIG_DIR", "").strip()',
  'if ca_env:',
  '    roots.append(("codeagent", os.path.join(ca_env, "projects")))',
  'roots.extend([',
  '    ("codeagent", os.path.join(home, ".codeagent", "projects")),',
  '    ("codeagent", os.path.join(home, ".codeagent", "sessions")),',
  '    ("codeagent", os.path.join(home, ".cac", "projects")),',
  '    ("claude", os.path.join(home, ".claude", "projects")),',
  '])',
  'if norm_work:',
  '    roots.append(("codeagent", os.path.join(norm_work, ".codeagent")))',
  '    roots.append(("claude", os.path.join(norm_work, ".claude")))',
  'files = []',
  'seen_files = set()',
  'for provider, root in roots:',
  '    if not os.path.isdir(root):',
  '        continue',
  '    for dirpath, _dirs, names in os.walk(root):',
  '        for name in names:',
  '            if not name.endswith(".jsonl"):',
  '                continue',
  '            full = os.path.join(dirpath, name)',
  '            real = os.path.realpath(full)',
  '            if real in seen_files:',
  '                continue',
  '            seen_files.add(real)',
  '            try:',
  '                st = os.stat(full)',
  '                if st.st_size > 0:',
  '                    files.append((st.st_mtime, provider, full, name[:-6]))',
  '            except Exception:',
  '                pass',
  'files.sort(key=lambda x: x[0], reverse=True)',
  'def extract_text(content):',
  '    if isinstance(content, str):',
  '        return content.strip()',
  '    if isinstance(content, list):',
  '        parts = []',
  '        for item in content:',
  '            if isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str):',
  '                t = item["text"].strip()',
  '                if t:',
  '                    parts.append(t)',
  '        return " ".join(parts).strip()',
  '    return ""',
  'emitted = 0',
  'for mtime, provider, full, stem in files[:limit * 4]:',
  '    if emitted >= limit:',
  '        break',
  '    sid = stem',
  '    cwd = ""',
  '    first_msg = ""',
  '    custom_title = ""',
  '    try:',
  '        with open(full, "r", encoding="utf-8", errors="ignore") as f:',
  '            data = f.read(65536)',
  '        for line in data.splitlines():',
  '            line = line.strip()',
  '            if not line or not line.startswith("{"):',
  '                continue',
  '            try:',
  '                obj = json.loads(line)',
  '            except Exception:',
  '                continue',
  '            if not isinstance(obj, dict):',
  '                continue',
  '            if not cwd and isinstance(obj.get("cwd"), str) and obj["cwd"].strip():',
  '                cwd = obj["cwd"].strip()',
  '            if isinstance(obj.get("sessionId"), str) and obj["sessionId"].strip():',
  '                sid = obj["sessionId"].strip()',
  '            if obj.get("type") == "custom-title" and isinstance(obj.get("customTitle"), str) and obj["customTitle"].strip():',
  '                custom_title = obj["customTitle"].strip()',
  '            if not first_msg and obj.get("type") == "user":',
  '                msg = obj.get("message")',
  '                txt = extract_text(msg.get("content") if isinstance(msg, dict) else obj.get("content"))',
  '                if txt:',
  '                    first_msg = txt',
  '    except Exception:',
  '        continue',
  '    if norm_work:',
  '        norm_cwd = cwd.rstrip("/") if cwd else ""',
  '        if not norm_cwd or (norm_cwd != norm_work and not norm_cwd.startswith(norm_work + "/")):',
  '            continue',
  '    summary = " ".join((custom_title or first_msg).split())[:160]',
  '    print("__HUB_RL_ROW__" + json.dumps({"sessionId": sid, "provider": provider, "cwd": cwd, "updatedAt": int(mtime * 1000), "summary": summary}, ensure_ascii=False))',
  '    emitted += 1',
].join('\n');

function buildRemoteDiscoverScript({ workDir = '', limit = DEFAULT_DISCOVER_LIMIT } = {}) {
  const dirCheck = validateRemotePath(workDir, { allowEmpty: true });
  if (!dirCheck.ok) throw new Error(dirCheck.error);
  const safeLimit = Math.max(1, Math.min(MAX_DISCOVER_LIMIT, Number.parseInt(limit, 10) || DEFAULT_DISCOVER_LIMIT));
  const cliDirs = '"$HOME/.local/bin" "$HOME/bin" "/usr/local/bin" "/usr/bin" "$HOME/.codeagent/bin" "$HOME/.cac/bin"';
  const cliDetect = [
    'clis=""',
    `for n in ${REMOTE_CLI_CANDIDATES.join(' ')}; do`,
    '  found=""',
    '  if command -v "$n" >/dev/null 2>&1; then found="$n"; else',
    `    for d in ${cliDirs}; do if [ -x "$d/$n" ]; then found="$n"; break; fi; done`,
    '  fi',
    '  if [ -n "$found" ]; then clis="${clis:+$clis,}$found"; fi',
    'done',
    `printf '${MARKER_CLI}%s\\n' "$clis"`,
  ].join('\n');

  const fallbackScan = [
    'for spec in "codeagent:${CODEAGENT3_CONFIG_DIR:-$HOME/.cac}/projects" "codeagent:$HOME/.codeagent/projects" "codeagent:$HOME/.codeagent/sessions" "claude:$HOME/.claude/projects"; do',
    '  prov="${spec%%:*}"; dir="${spec#*:}"',
    '  [ -d "$dir" ] || continue',
    `  find "$dir" -maxdepth 3 -type f -name '*.jsonl' 2>/dev/null | head -n ${safeLimit * 2} | while IFS= read -r f; do`,
    '    mt=$(stat -c %Y "$f" 2>/dev/null || echo 0)',
    '    bn=$(basename "$f" .jsonl)',
    `    printf '${MARKER_RAW}%s\\t%s\\t%s\\n' "$prov" "$mt" "$bn"`,
    '  done',
    'done',
  ].join('\n');

  const pyArgDir = shellQuotePosix(dirCheck.path);
  const pyArgLimit = shellQuotePosix(String(safeLimit));
  const pyCode = shellQuotePosix(REMOTE_PYTHON_DISCOVER);

  return [
    cliDetect,
    `if command -v python3 >/dev/null 2>&1; then python3 -c ${pyCode} ${pyArgDir} ${pyArgLimit}; else`,
    fallbackScan,
    'fi',
    `printf '${MARKER_DONE}\\n'`,
  ].join('\n');
}

function buildDiscoverSshArgs({ host, user = '', port = '', workDir = '', limit = DEFAULT_DISCOVER_LIMIT, env = process.env, fsModule = fs } = {}) {
  const hostCheck = validateSshHost(host, { user, port });
  if (!hostCheck.ok) throw new Error(hostCheck.error);
  const script = buildRemoteDiscoverScript({ workDir, limit });
  const args = [
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${CONNECT_TIMEOUT_S}`,
    '-o', 'StrictHostKeyChecking=accept-new',
    '-T', '-n',
    ...isolatedSshHomeArgs(env, fsModule),
    ...(hostCheck.port ? ['-p', String(hostCheck.port)] : []),
    '--',
    hostCheck.destination,
    `sh -c ${shellQuotePosix(script)}`,
  ];
  return { args, target: hostCheck };
}

// ---------- 远端探测输出解析与安全二次校验 ----------

function sanitizeSummary(value) {
  return String(value == null ? '' : value)
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

function matchWorkDirFilter(cwd, workDir) {
  const filter = String(workDir || '').trim().replace(/\/+$/, '');
  if (!filter || filter === '~') return true;
  const candidate = String(cwd || '').trim().replace(/\/+$/, '');
  if (!candidate) return false;
  if (filter.startsWith('~/')) {
    const suffix = filter.slice(1); // '/project'
    return candidate === filter || candidate.endsWith(suffix) || candidate.includes(`${suffix}/`);
  }
  return candidate === filter || candidate.startsWith(`${filter}/`);
}

function parseDiscoverOutput(stdout, { host = '', workDir = '', limit = DEFAULT_DISCOVER_LIMIT } = {}) {
  const safeLimit = Math.max(1, Math.min(MAX_DISCOVER_LIMIT, Number.parseInt(limit, 10) || DEFAULT_DISCOVER_LIMIT));
  const lines = stripAnsi(stdout).split(/\r?\n/);
  const availableClis = [];
  const best = new Map();
  let completed = false;

  const acceptRow = row => {
    if (!row || typeof row !== 'object') return;
    const sidCheck = validateSessionId(row.sessionId);
    if (!sidCheck.ok) return;
    const provider = row.provider === 'claude' ? 'claude' : 'codeagent';
    const cwdRaw = String(row.cwd || '').trim();
    const cwdCheck = validateRemotePath(cwdRaw, { allowEmpty: true });
    // 远端记录里若 cwd 含非法字符，安全置空，绝不透传进后续恢复命令。
    const cwd = cwdCheck.ok ? cwdCheck.path : '';
    if (workDir && !matchWorkDirFilter(cwd, workDir)) return;
    const updatedAtNum = Number(row.updatedAt);
    const updatedAt = Number.isFinite(updatedAtNum) && updatedAtNum > 0
      ? (updatedAtNum < 1e12 ? Math.round(updatedAtNum * 1000) : Math.round(updatedAtNum))
      : 0;
    const entry = {
      sessionId: sidCheck.sessionId,
      provider,
      cli: provider === 'claude' ? 'claude' : DEFAULT_CLI,
      host: String(host || '').trim(),
      cwd,
      updatedAt,
      summary: sanitizeSummary(row.summary),
    };
    const key = `${entry.provider}:${entry.sessionId}`;
    const prev = best.get(key);
    if (!prev || entry.updatedAt > prev.updatedAt || (entry.updatedAt === prev.updatedAt && entry.summary.length > prev.summary.length)) {
      best.set(key, entry);
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === MARKER_DONE) {
      completed = true;
      continue;
    }
    if (line.startsWith(MARKER_CLI)) {
      const names = line.slice(MARKER_CLI.length).split(',').map(s => s.trim()).filter(s => REMOTE_CLI_CANDIDATES.includes(s));
      for (const n of names) if (!availableClis.includes(n)) availableClis.push(n);
      continue;
    }
    if (line.startsWith(MARKER_ROW)) {
      try {
        acceptRow(JSON.parse(line.slice(MARKER_ROW.length)));
      } catch { /* 跳过格式损坏的行 */ }
      continue;
    }
    if (line.startsWith(MARKER_RAW)) {
      const parts = line.slice(MARKER_RAW.length).split('\t');
      acceptRow({
        provider: parts[0],
        updatedAt: Number(parts[1]) || 0,
        sessionId: parts[2],
        cwd: parts[3] || '',
        summary: parts[4] || '',
      });
    }
  }

  const sessions = [...best.values()]
    .sort((a, b) => (b.updatedAt - a.updatedAt) || a.sessionId.localeCompare(b.sessionId))
    .slice(0, safeLimit);

  return { sessions, availableClis, completed };
}

// ---------- 故障分类与大白话中文指引 ----------

function classifyRemoteSshError({ code, stdout = '', stderr = '', timedOut = false, spawnError = '', host = '' } = {}) {
  const combined = stripAnsi(`${stderr || ''}\n${stdout || ''}`).trim();
  const hostLabel = host ? ` ${host}` : '';
  if (spawnError && /ENOENT|not found|cannot find/i.test(String(spawnError))) {
    return {
      code: 'no-ssh',
      error: '本机未找到 OpenSSH 客户端（ssh）',
      hint: '请在 Windows「设置 → 系统 → 可选功能」中安装「OpenSSH 客户端」后重试。',
    };
  }
  if (spawnError) {
    return {
      code: 'spawn-failed',
      error: `本机启动 ssh 失败：${String(spawnError).slice(0, 160)}`,
      hint: '请检查本机 OpenSSH 客户端是否正常可用后重试。',
    };
  }
  if (timedOut || /Connection timed out|Operation timed out|timed out/i.test(combined)) {
    return {
      code: 'timeout',
      error: `连接远端主机${hostLabel}超时（超过 ${CONNECT_TIMEOUT_S} 秒无响应）`,
      hint: '请检查本机与服务器的网络连通性、VPN 状态，或确认 ~/.ssh/config 中的 ProxyJump 跳板机配置是否正确。',
    };
  }
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(combined)) {
    return {
      code: 'hostkey',
      error: `远端主机${hostLabel}指纹与本机记录不一致，已安全拦截`,
      hint: `请确认服务器确实重装或更换后，在本机终端运行 ssh-keygen -R ${host || '<主机>'} 清理旧指纹再重试。`,
    };
  }
  if (/Permission denied|Authentication failed|Too many authentication failures|no supported authentication methods/i.test(combined)) {
    return {
      code: 'auth',
      error: `SSH 免密登录未通过（服务器拒绝了当前密钥）`,
      hint: `请先在本机终端完成密钥免密登录（执行 ssh-keygen 生成密钥并将公钥追加到远端 ~/.ssh/authorized_keys，或用 ssh-agent 加载密钥），验证 ssh${hostLabel || ' <主机>'} 可直接登录后重试。`,
    };
  }
  if (/Could not resolve hostname|Name or service not known|No such host is known|nodename nor servname/i.test(combined)) {
    return {
      code: 'dns',
      error: `无法解析远端主机地址${hostLabel}`,
      hint: '请检查主机别名拼写、IP 地址，或核对 ~/.ssh/config 中的 HostName 配置。',
    };
  }
  if (/Connection refused/i.test(combined)) {
    return {
      code: 'refused',
      error: `远端主机${hostLabel}拒绝了 SSH 连接`,
      hint: '请确认远端 Linux 服务器已启动 sshd 服务，且 SSH 端口号（默认 22）填写正确。',
    };
  }
  if (/No route to host|Network is unreachable|Connection reset|Connection closed by/i.test(combined)) {
    return {
      code: 'unreachable',
      error: `无法到达远端主机${hostLabel}（网络不可达或连接中断）`,
      hint: '请检查服务器开机状态、防火墙及内网/VPN 连接后重试。',
    };
  }
  if (/command not found|No such file or directory/i.test(combined) && /codeagent|claude/i.test(combined)) {
    return {
      code: 'no-cli',
      error: '远端 Linux 主机未找到目标 CLI（codeagent / claude）',
      hint: '请先在远端服务器上安装 CodeAgent 或 Claude Code，并确认命令在登录 PATH 中。',
    };
  }
  const lastLine = combined.split(/\r?\n/).map(s => s.trim()).filter(Boolean).pop() || '';
  return {
    code: 'ssh-failed',
    error: `连接远端主机${hostLabel}失败${code != null ? `（退出码 ${code}）` : ''}${lastLine ? `：${lastLine.slice(0, 140)}` : ''}`,
    hint: `请先在本机终端运行 ssh${hostLabel || ' <主机>'} 确认能免密登录后再试。`,
  };
}

// ---------- 子进程安全执行（显式 windowsHide: true + 明确超时） ----------

function defaultExecSsh({ sshPath, args, timeoutMs = DISCOVER_TIMEOUT_MS, env = process.env, spawnImpl = spawn } = {}) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let child = null;
    const done = payload => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child?.kill(); } catch { /* 已退出 */ }
      done({ code: null, stdout, stderr, timedOut: true, spawnError: '' });
    }, Math.min(MAX_DISCOVER_TIMEOUT_MS, Math.max(1000, Number(timeoutMs) || DISCOVER_TIMEOUT_MS)));

    try {
      child = spawnImpl(sshPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env,
      });
    } catch (error) {
      done({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: error?.code || error?.message || String(error) });
      return;
    }

    child.stdout?.on('data', chunk => {
      if (stdout.length < MAX_STDOUT_BYTES) {
        stdout = (stdout + chunk.toString('utf8')).slice(0, MAX_STDOUT_BYTES);
      }
    });
    child.stderr?.on('data', chunk => {
      if (stderr.length < MAX_STDERR_BYTES) {
        stderr = (stderr + chunk.toString('utf8')).slice(0, MAX_STDERR_BYTES);
      }
    });
    child.once('error', error => {
      done({ code: null, stdout, stderr, timedOut, spawnError: error?.code || error?.message || String(error) });
    });
    child.once('close', code => {
      done({ code, stdout, stderr, timedOut, spawnError: '' });
    });
  });
}

async function discoverRemoteSessions(options = {}, deps = {}) {
  const {
    host = '',
    user = '',
    port = '',
    workDir = '',
    limit = DEFAULT_DISCOVER_LIMIT,
    timeoutMs = DISCOVER_TIMEOUT_MS,
  } = options || {};
  const {
    execSsh = defaultExecSsh,
    sshPath,
    env = process.env,
    fsModule = fs,
  } = deps || {};

  let built;
  try {
    built = buildDiscoverSshArgs({ host, user, port, workDir, limit, env, fsModule });
  } catch (error) {
    return { ok: false, code: 'invalid-input', error: error.message, hint: '请检查主机名、端口和工作目录后重试。', sessions: [] };
  }

  const bin = sshPath || defaultSshPath(env, fsModule);
  const res = await execSsh({ sshPath: bin, args: built.args, timeoutMs, env });
  const parsed = parseDiscoverOutput(res?.stdout || '', { host: built.target.label, workDir, limit });

  if (res?.spawnError || res?.timedOut || (res?.code !== 0 && !parsed.completed)) {
    const info = classifyRemoteSshError({
      code: res?.code,
      stdout: res?.stdout,
      stderr: res?.stderr,
      timedOut: !!res?.timedOut,
      spawnError: res?.spawnError,
      host: built.target.label,
    });
    return { ok: false, ...info, host: built.target.label, sessions: [], availableClis: [] };
  }

  const warning = parsed.availableClis.length === 0
    ? '已连上远端主机，但未检测到 codeagent 或 claude 命令。如需一键恢复，请先在远端安装对应 CLI 并确保在 PATH 中。'
    : '';

  return {
    ok: true,
    host: built.target.label,
    sessions: parsed.sessions,
    availableClis: parsed.availableClis,
    ...(warning ? { warning } : {}),
  };
}

// ---------- 一键恢复命令构建（严格防注入） ----------

function buildResumeCommand(options = {}, { env = process.env, fsModule = fs, sshPath } = {}) {
  const {
    host = '',
    user = '',
    port = '',
    cwd = '',
    sessionId = '',
    provider = '',
    cli = '',
    launchTemplate = '',
  } = options || {};

  const hostCheck = validateSshHost(host, { user, port });
  if (!hostCheck.ok) return { ok: false, code: 'invalid-host', error: hostCheck.error };

  const sidCheck = validateSessionId(sessionId);
  if (!sidCheck.ok) return { ok: false, code: 'invalid-session-id', error: sidCheck.error };

  const pathCheck = validateRemotePath(cwd, { allowEmpty: true });
  if (!pathCheck.ok) return { ok: false, code: 'invalid-path', error: pathCheck.error };

  const cliCheck = validateRemoteCli(cli, provider);
  if (!cliCheck.ok) return { ok: false, code: 'invalid-cli', error: cliCheck.error };

  const tplCheck = validateLaunchTemplate(launchTemplate);
  if (!tplCheck.ok) return { ok: false, code: 'invalid-template', error: tplCheck.error };

  const cliExpr = formatRemoteCliExpr(cliCheck.cli);
  const sidExpr = shellQuotePosix(sidCheck.sessionId);
  const cwdExpr = pathCheck.path ? formatRemotePathExpr(pathCheck.path) : '';

  let remoteCommand;
  if (tplCheck.template) {
    if (tplCheck.hasCd && !cwdExpr) {
      return { ok: false, code: 'invalid-path', error: '当前启动模板需要远端工作目录，请填写有效路径' };
    }
    const argsExpr = tplCheck.cliArgs
      .map(tok => (tok === '{sessionId}' ? sidExpr : tok))
      .join(' ');
    remoteCommand = tplCheck.hasCd
      ? `cd -- ${cwdExpr} && ${cliExpr} ${argsExpr}`
      : `${cliExpr} ${argsExpr}`;
  } else {
    remoteCommand = cwdExpr
      ? `cd -- ${cwdExpr} && ${cliExpr} --resume ${sidExpr}`
      : `${cliExpr} --resume ${sidExpr}`;
  }

  const bin = sshPath || defaultSshPath(env, fsModule);
  const sshArgs = [
    '-t',
    '-o', `ConnectTimeout=${CONNECT_TIMEOUT_S}`,
    '-o', 'StrictHostKeyChecking=accept-new',
    ...isolatedSshHomeArgs(env, fsModule),
    ...(hostCheck.port ? ['-p', String(hostCheck.port)] : []),
    '--',
    hostCheck.destination,
    remoteCommand,
  ];

  const portPreview = hostCheck.port ? ` -p ${hostCheck.port}` : '';
  const displayCommand = `ssh -t${portPreview} -- ${hostCheck.destination} "${remoteCommand}"`;

  return {
    ok: true,
    sshPath: bin,
    sshArgs,
    remoteCommand,
    displayCommand,
    target: hostCheck,
    cwd: pathCheck.path,
    sessionId: sidCheck.sessionId,
    cli: cliCheck.cli,
  };
}

function buildPowerShellLaunchArgs(sshPath, sshArgs, { banner = '' } = {}) {
  const lines = [
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()',
  ];
  if (banner) {
    lines.push(`Write-Host ${quotePowerShell(banner)}`);
  }
  const invoke = '& ' + [sshPath, ...sshArgs].map(quotePowerShell).join(' ');
  lines.push(invoke);
  lines.push(`if ($LASTEXITCODE -ne 0) { Write-Host ${quotePowerShell('远程会话已结束或连接未成功，可查看上方提示后重试。')} }`);
  const script = lines.join('; ');
  return ['-NoLogo', '-NoProfile', '-NoExit', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

function cleanSshEnv(env = process.env) {
  const clean = { ...env };
  for (const key of Object.keys(clean)) {
    if (/^(?:AI_HUB_|CLAUDE_HUB_|HUB_|ELECTRON_RUN_AS_NODE$)/i.test(key)) {
      delete clean[key];
    }
  }
  return clean;
}

module.exports = {
  CONNECT_TIMEOUT_S,
  DISCOVER_TIMEOUT_MS,
  DEFAULT_DISCOVER_LIMIT,
  DEFAULT_CLI,
  DEFAULT_LAUNCH_TEMPLATE,
  DEFAULT_NO_CWD_TEMPLATE,
  MARKER_CLI,
  MARKER_ROW,
  MARKER_RAW,
  MARKER_DONE,
  SAVED_HOSTS_FILE,
  FORBIDDEN_SECRET_FIELDS,
  shellQuotePosix,
  quotePowerShell,
  validatePort,
  validateSshHost,
  validateRemotePath,
  formatRemotePathExpr,
  validateSessionId,
  validateRemoteCli,
  formatRemoteCliExpr,
  validateLaunchTemplate,
  assertNoSecretFields,
  parseSshConfig,
  listSshConfigHosts,
  loadSavedHosts,
  saveRemoteHost,
  removeRemoteHost,
  listRemoteHosts,
  resolveHostConnection,
  defaultSshPath,
  buildRemoteDiscoverScript,
  buildDiscoverSshArgs,
  parseDiscoverOutput,
  classifyRemoteSshError,
  defaultExecSsh,
  discoverRemoteSessions,
  buildResumeCommand,
  buildPowerShellLaunchArgs,
  cleanSshEnv,
};
