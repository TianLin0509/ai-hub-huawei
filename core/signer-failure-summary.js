'use strict';
// 一键反馈里的「签名失败类别」（2026-12-25）：公司模型反代最近一次签名没做成时，带上是哪一类，维护人不用再追问用户要完整诊断包。
// 这一行会进公开 Issue：只输出下面写死的几个词，日志里的其他内容（路径、目录名、文件名、模型名、报错原文、耗时）一律不带。
// 不认得的词写「其他」，不原样带出。
const fs = require('node:fs');
const path = require('node:path');

const TAIL_BYTES = 1024 * 1024;
const MAX_AGE_MS = 3 * 86400000; // 和「近期关键错误」同一个范围
// 签名这一步的失败码（core/company-proxy/upstream-profile.mjs）。登录、区域、版本等别的「未就绪」不算签名失败。
const CODES = new Map([
  ['SIGNER_NATIVE_FILES_MISSING', '找不到签名运行库'],
  ['SIGNER_NATIVE_LOAD_FAILED', '签名运行库加载失败'],
  ['SIGNER_NATIVE_CREATE_FAILED', '签名运行库初始化失败'],
  ['SIGNER_INIT_TIMEOUT', '初始化超时'],
  ['SIGNER_INIT_NO_STAMP', '没取到签名信息'],
  ['SIGNER_INIT_CLI_FAILED', 'CodeAgent 命令行没起来'],
  ['SIGNER_INIT_SPAWN_BLOCKED', '签名模块要启动别的程序被拦下'],
  ['SIGNER_INIT_CACHE_WRITE', '签名信息写不进本机'],
  ['SIGNER_INIT_FAILED', '签名模块加载失败'],
  ['SIGNER_VERSION', '签名模块版本不符'],
  ['ADAPTER_CHANGED', '签名模块内容变了'],
]);
// 退回旧版签名时，除上面的码外还可能是这两种原因（server.mjs formatSignerReadyLine 的 reason=）。
const FALLBACK_REASONS = new Map([
  ['CODEAGENT_CLI_MISSING', '找不到新版命令行'],
  ['CODEAGENT_CLI_UNAVAILABLE', '新版命令行用不了'],
]);
// 探测命令行时的细分原因（core/company-proxy/native-stamp.mjs）。
const PROBE_ERRORS = new Map([
  ['CLI_START_FAILED', '命令行启动失败'],
  ['CLI_TIMEOUT', '命令行超时'],
  ['CLI_MODEL_REJECTED', '模型被拒'],
  ['CLI_INPUT_MISSING', '命令行没收到输入'],
  ['STAMP_VERSION_MISMATCH', '签名信息版本不符'],
]);
const VERDICTS = new Set(['no-signer-dir', 'renamed-files', 'unreadable', 'pair-present']);
const verdictOf = v => (v == null || v === '' ? '' : VERDICTS.has(v) ? v : '其他');

const NOT_READY = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) upstream not ready: ([A-Z0-9_]{1,60})(?= |$)/;
const READY = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) signer ready \(/;
const FALLBACK = / signer ready \(CodeAgent [^;]*; fallback=true [^;]*?\breason=([A-Z0-9_]{1,60})(?=;)/;

function readTail(file, fsModule) {
  const fd = fsModule.openSync(file, 'r');
  try {
    const { size } = fsModule.fstatSync(fd);
    const length = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(length);
    const read = fsModule.readSync(fd, buf, 0, length, size - length);
    return buf.toString('utf8', 0, read);
  } finally { fsModule.closeSync(fd); }
}

// 最近一次签名是失败的、或退回旧版才能用的，返回一句固定词；做成了、没试过、不是签名的问题、日志读不到都返回空串。
function signerFailureSummary({ dataDir = '', now = Date.now(), fsModule = fs } = {}) {
  if (!dataDir) return '';
  let lines;
  try { lines = readTail(path.join(dataDir, 'diagnostics', 'company-model-proxy.log'), fsModule).split(/\r?\n/); } catch { return ''; }
  for (let i = lines.length - 1; i >= 0; i--) {
    const ok = READY.exec(lines[i]);
    if (ok) {
      const reason = FALLBACK.exec(lines[i])?.[1];
      if (!reason || !(now - Date.parse(ok[1]) <= MAX_AGE_MS)) return '';
      return `已退回旧版签名，新版原因：${CODES.get(reason) || FALLBACK_REASONS.get(reason) || '其他'}`;
    }
    const m = NOT_READY.exec(lines[i]);
    if (!m) continue;
    const label = CODES.get(m[2]) || (m[2].startsWith('SIGNER_') ? '其他签名问题' : '');
    if (!label || !(now - Date.parse(m[1]) <= MAX_AGE_MS)) return '';
    let probe = null;
    const at = lines[i].indexOf(' first-init=');
    if (at >= 0) { try { probe = JSON.parse(lines[i].slice(at + ' first-init='.length))?.probe; } catch { /* 只有失败码 */ } }
    const parts = [label];
    const detail = PROBE_ERRORS.get(probe?.error);
    if (detail) parts.push(detail);
    const first = missVerdictOf(probe?.nativeMiss?.verdict), again = missVerdictOf(probe?.nativeRetry?.missVerdict);
    if (first) parts.push(`运行库 ${first}`);
    if (again) parts.push(`重试 ${again}`);
    const missDetail = formatNativeMissDetail(probe?.nativeMiss, probe?.nativeRetry?.nativeMiss, parts.join('，').length);
    for (const item of missDetail) {
      if ((parts.join('，').length + 1 + item.length) <= 118) parts.push(item);
    }
    return parts.join('，');
  }
  return '';
}

const EXTRA_VERDICTS = new Set(['stale-install-pair', 'multiple-pairs', 'junction-blocked']);
const missVerdictOf = v => (v == null || v === '' ? '' : (VERDICTS.has(v) || EXTRA_VERDICTS.has(v)) ? v : '其他');
const SAFE_WHERE = new Set([
  'version-temp', 'version-temp-root', 'probe-temp', 'install-temp', 'install-temp-root',
  'install', 'install-root', 'versions', 'signer-dir',
  'user-temp', 'local-appdata', 'roaming-appdata', 'user-home', 'program-data', 'other',
]);
const SAFE_LIB_FILE = /^[A-Za-z0-9._-]{1,36}\.(?:dll|node|wasm|exe)$/i;
const EMP_ID_RE = /(?<![A-Za-z0-9])(?:[a-uw-zA-UW-Z]\d{8}|[a-z]{1,3}wx\d{6,7})(?![A-Za-z0-9])/i;
const safeWhere = w => (typeof w === 'string' && SAFE_WHERE.has(w) ? w : 'other');
function safeLibName(name) {
  if (typeof name !== 'string' || !SAFE_LIB_FILE.test(name)) return '其他文件';
  if (EMP_ID_RE.test(name) || /\d{8,}/.test(name)) return '其他库';
  return name;
}
function pickMissSource(primary, retry) {
  if (primary && typeof primary === 'object' && (primary.junctionWhere || primary.unreadable?.length || primary.signerDirs?.length || primary.loaded?.length)) return primary;
  if (retry && typeof retry === 'object') return retry;
  return primary && typeof primary === 'object' ? primary : null;
}
function formatNativeMissDetail(primary, retry, baseLen = 0) {
  const miss = pickMissSource(primary, retry);
  if (!miss) return [];
  const out = [];
  let used = baseLen;
  const pushBounded = (prefix, tokens) => {
    let acc = '';
    for (const tok of tokens) {
      const candidate = acc ? `${acc}+${tok}` : `${prefix} ${tok}`;
      if (used + 1 + candidate.length > 118) break;
      acc = candidate;
    }
    if (acc) {
      out.push(acc);
      used += 1 + acc.length;
    }
  };
  if (miss.junctionWhere) pushBounded('联接', [safeWhere(miss.junctionWhere)]);
  if (Array.isArray(miss.unreadable) && miss.unreadable.length) {
    pushBounded('受限', [...new Set(miss.unreadable.slice(0, 3).map(safeWhere))]);
  }
  if (Array.isArray(miss.signerDirs) && miss.signerDirs.length) {
    const dirs = [];
    for (const d of miss.signerDirs.slice(0, 3)) {
      if (!d || typeof d !== 'object') continue;
      const files = Array.isArray(d.files) ? d.files.slice(0, 3).map(safeLibName) : [];
      dirs.push(`${safeWhere(d.where)}(${files.length ? files.join('+') : '空'})`);
    }
    if (dirs.length) pushBounded('位置', dirs);
  }
  if (Array.isArray(miss.loaded) && miss.loaded.length) {
    const loaded = [...new Set(miss.loaded.slice(0, 2).filter(x => x && typeof x === 'object' && x.name).map(x => `${safeWhere(x.where)}(${safeLibName(x.name)})`))];
    if (loaded.length) pushBounded('加载', loaded);
  }
  return out;
}

module.exports = { signerFailureSummary };
