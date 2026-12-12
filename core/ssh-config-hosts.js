'use strict';
// 读 ~/.ssh/config 里的主机（远程 CodeAgent「运行在」下拉的自动发现，2026-12-11）：
// 开箱即用——用户在 VSCode Remote-SSH、终端里配过的主机，打开下拉就能直接选，不用再手填一遍。
// 只读不写；只认具体的 Host 别名（带 * ? ! 的通配段跳过），顺带记下 HostName / User / Port / ProxyJump 供界面显示。
// Include 最多跟两层（相对 ~/.ssh 或绝对路径，支持文件名里的 *），同一文件只读一次，防止循环引用。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_HOSTS = 50;
const MAX_FILE_BYTES = 256 * 1024;

function readText(file, fsModule) {
  try {
    const stat = fsModule.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return '';
    return String(fsModule.readFileSync(file, 'utf8')).replace(/^\s+/, '');
  } catch { return ''; }
}

// 「Key value」「Key=value」「Key "带空格的值"」三种写法都认；键名大小写不敏感。
function splitLine(line) {
  const text = line.replace(/^\s+/, '');
  if (!text || text.startsWith('#')) return null;
  const m = text.match(/^([A-Za-z]+)\s*(?:=\s*|\s+)(.*)$/);
  if (!m) return null;
  return { key: m[1].toLowerCase(), value: m[2].trim() };
}
const words = value => (String(value).match(/"[^"]*"|\S+/g) || []).map(w => w.replace(/^"|"$/g, ''));

function expandInclude(pattern, sshDir, fsModule) {
  const raw = pattern.replace(/^~(?=[\\/])/, path.dirname(sshDir));
  const full = path.isAbsolute(raw) ? raw : path.join(sshDir, raw);
  const dir = path.dirname(full), base = path.basename(full);
  if (!/[*?]/.test(base)) return [full];
  const re = new RegExp('^' + base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
  try { return fsModule.readdirSync(dir).filter(name => re.test(name)).sort().map(name => path.join(dir, name)); }
  catch { return []; }
}

function parseConfig(text, { sshDir, fsModule = fs, depth = 0, out = [], seen = new Set() } = {}) {
  let current = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const kv = splitLine(line);
    if (!kv) continue;
    if (kv.key === 'host') {
      current = words(kv.value).filter(alias => !/[*?!]/.test(alias) && /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(alias))
        .map(alias => { const item = { alias }; out.push(item); return item; });
      continue;
    }
    if (kv.key === 'match') { current = []; continue; }
    if (kv.key === 'include' && depth < 2 && sshDir) {
      for (const pattern of words(kv.value)) {
        for (const file of expandInclude(pattern, sshDir, fsModule)) {
          const key = path.resolve(file).toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          parseConfig(readText(file, fsModule), { sshDir, fsModule, depth: depth + 1, out, seen });
        }
      }
      continue;
    }
    const field = { hostname: 'hostName', user: 'user', port: 'port', proxyjump: 'proxyJump' }[kv.key];
    if (!field) continue;
    // 同一个 Host 段里同名键以第一次出现的为准（和 ssh 一致）。
    for (const item of current) if (item[field] == null) item[field] = words(kv.value)[0] || '';
  }
  return out;
}

// → [{ alias, hostName, user, port, proxyJump }]，按出现顺序去重，最多 50 个。
function listSshConfigHosts({ home = os.homedir(), fsModule = fs, env = process.env } = {}) {
  const sshDir = path.join(env.AI_HUB_SSH_HOME || home, '.ssh');
  const hosts = parseConfig(readText(path.join(sshDir, 'config'), fsModule), { sshDir, fsModule });
  const seen = new Set();
  return hosts.filter(h => !seen.has(h.alias) && seen.add(h.alias)).slice(0, MAX_HOSTS).map(h => ({
    alias: h.alias,
    hostName: h.hostName || '',
    user: h.user || '',
    port: /^\d{1,5}$/.test(String(h.port || '')) ? Number(h.port) : 0,
    proxyJump: h.proxyJump && h.proxyJump.toLowerCase() !== 'none' ? h.proxyJump : '',
  }));
}

module.exports = { listSshConfigHosts, parseConfig };
