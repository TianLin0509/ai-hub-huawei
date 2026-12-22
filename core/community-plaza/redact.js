'use strict';
// 社区广场 · 本地脱敏体检与投稿草稿生成（2026-12-04）：
// 在用户复制或跳转内源投稿前，强制在本地扫描密钥/凭据、内网地址/工号/邮箱、绝对路径、内网 IP 与可执行脚本。
// 命中密钥/凭据一律阻断；路径与 IP 自动给出脱敏后预览；绝不主动联网上传。
const fs = require('node:fs');
const path = require('node:path');
const { crewOutboundGuard } = require('../community-crew/service');
const { SENSITIVE } = require('../skill-plaza/rules');
const { SCRIPT_EXT_RE, isSafeRelPath } = require('./catalog');

const MAX_DIR_FILES = 30;
const MAX_DIR_BYTES = 512 * 1024;
const MAX_DIR_DEPTH = 8;
const MAX_WALK_ENTRIES = 200;
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', 'dist', 'build']);
const SENSITIVE_FILE_RE = /^(?:\.env(?:\..+)?|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|auth\.json|credentials\.json|\.npmrc|\.netrc|.*\.(?:pem|key|p12|pfx|jks|kdbx))$/i;
const WIN_PATH_RE = /\b[A-Za-z]:[\\/](?:[^\s"'`<>|*?\\/]+[\\/])*[^\s"'`<>|*?\\/]*/g;
const UNIX_USER_PATH_RE = /(?:\/Users\/|\/home\/)[^\s"'`<>|*?]+/g;
const LAN_IP_RE = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|7\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g;
const SECRET_RE_LIST = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-(?:ant|proj|live|test)?-?[A-Za-z0-9_-]{16,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9._\-/+]{16,}\b/i,
  /\b(?:api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|token|password|passwd|private[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9._\-/+]{8,}["']?/i,
];
const hasHardSecret = text => SECRET_RE_LIST.some(re => re.test(String(text || '')));
const guardHitOf = text => {
  const g = crewOutboundGuard(String(text || ''));
  return typeof g === 'string' ? g : (g && g.hit) || '';
};

function readSkillDirSafe(dir, io = fs) {
  const root = path.resolve(String(dir || ''));
  let rootSt;
  try { rootSt = root ? io.lstatSync(root) : null; } catch { rootSt = null; }
  if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new Error('找不到所选的技能文件夹（不支持符号链接目录）');
  }
  const files = [];
  let totalBytes = 0;
  let skippedBinary = 0;
  let skippedLinks = 0;
  const skippedSensitive = [];
  let visited = 0;

  function walk(cur, prefix, depth) {
    if (depth > MAX_DIR_DEPTH) return;
    for (const name of io.readdirSync(cur)) {
      if (++visited > MAX_WALK_ENTRIES) throw new Error(`目录条目过多（超过 ${MAX_WALK_ENTRIES} 项），请先精简后再投稿`);
      if (SKIP_DIRS.has(name) || name === '_origin.json' || name.endsWith('.weclaw-orig')) continue;
      const full = path.join(cur, name);
      const st = io.lstatSync(full);
      if (st.isSymbolicLink()) { skippedLinks++; continue; }
      const rel = prefix ? `${prefix}/${name}` : name;
      if (st.isDirectory()) { walk(full, rel, depth + 1); continue; }
      if (!st.isFile() || !isSafeRelPath(rel)) continue;
      if (SENSITIVE_FILE_RE.test(name)) { skippedSensitive.push(rel); continue; }
      if (files.length >= MAX_DIR_FILES) throw new Error(`文件夹内文件超过 ${MAX_DIR_FILES} 个，请精简后再投稿`);
      if (st.size > MAX_DIR_BYTES) throw new Error(`文件 ${rel} 超过 512 KB，请精简后再投稿`);
      const buf = io.readFileSync(full);
      if (buf.includes(0)) { skippedBinary++; continue; }
      totalBytes += buf.length;
      if (totalBytes > MAX_DIR_BYTES) throw new Error('技能文本总大小超过 512 KB，请精简后再投稿');
      files.push({ rel, content: buf.toString('utf8').replace(/\r\n?/g, '\n') });
    }
  }
  walk(root, '', 0);
  if (!files.length) throw new Error('所选文件夹内没有可读文本文件');
  if (!files.some(f => f.rel === 'SKILL.md')) throw new Error('技能文件夹根目录缺少 SKILL.md');
  return { files, skippedBinary, skippedLinks, skippedSensitive, rootName: path.basename(root) };
}

function sanitizeText(text) {
  let out = String(text || '');
  out = out.replace(WIN_PATH_RE, '<本机路径>');
  out = out.replace(UNIX_USER_PATH_RE, '<本机路径>');
  out = out.replace(LAN_IP_RE, '<内网IP>');
  for (const s of SENSITIVE) {
    const flags = s.re.flags.includes('g') ? s.re.flags : s.re.flags + 'g';
    const globalRe = new RegExp(s.re.source, flags);
    if (s.key === 'staff-id') out = out.replace(globalRe, '<工号已脱敏>');
    else if (s.key === 'email') out = out.replace(globalRe, '<邮箱已脱敏>');
    else if (s.key === 'intranet') out = out.replace(globalRe, '<内网地址已脱敏>');
  }
  return out;
}

function auditFiles(files, { kind = 'skill', title = '', summary = '', category = 'review', skippedSensitive = [] } = {}) {
  const blockers = [];
  const warnings = [];
  const scriptFiles = [];
  const sanitizedFiles = [];

  if (Array.isArray(skippedSensitive) && skippedSensitive.length) {
    warnings.push({
      file: skippedSensitive.join(', '),
      key: 'skipped-sensitive',
      message: `已自动跳过目录内的敏感文件（${skippedSensitive.join('、')}），不会包含在投稿稿中`,
    });
  }

  function scanTextBlock(label, text) {
    const hit = guardHitOf(text);
    if (hit === 'secret' || hasHardSecret(text)) {
      blockers.push({ file: label, key: 'secret', message: `${label} 命中疑似凭据/密钥/私钥，请先手动删除后再投稿` });
    } else if (hit === 'hr' || hit === 'money') {
      warnings.push({ file: label, key: hit, message: `${label} 包含敏感词（${hit === 'hr' ? '人事' : '资金'}），请核对是否适合公开分享` });
    }
    WIN_PATH_RE.lastIndex = 0;
    UNIX_USER_PATH_RE.lastIndex = 0;
    if (WIN_PATH_RE.test(text) || UNIX_USER_PATH_RE.test(text)) {
      WIN_PATH_RE.lastIndex = 0;
      UNIX_USER_PATH_RE.lastIndex = 0;
      warnings.push({ file: label, key: 'local-path', message: `${label} 含本机绝对路径，脱敏稿中已自动替换为 <本机路径>` });
    }
    LAN_IP_RE.lastIndex = 0;
    if (LAN_IP_RE.test(text)) {
      LAN_IP_RE.lastIndex = 0;
      warnings.push({ file: label, key: 'lan-ip', message: `${label} 含内网 IP，脱敏稿中已自动替换为 <内网IP>` });
    }
    for (const s of SENSITIVE) {
      if (s.re.test(text)) {
        warnings.push({ file: label, key: s.key, message: `${label} 含${s.label}，脱敏稿中已自动掩码处理` });
      }
    }
  }

  const rawTitle = String(title || '').trim();
  const rawSummary = String(summary || '').trim();
  if (rawTitle) scanTextBlock('标题', rawTitle);
  if (rawSummary) scanTextBlock('一句话说明', rawSummary);
  const safeTitle = sanitizeText(rawTitle) || '未命名配置';
  const safeSummary = sanitizeText(rawSummary) || '（请补充适用场景与解决的痛点）';

  for (const f of files) {
    const rel = String(f.rel || 'content.md');
    const text = String(f.content || '');
    if (SCRIPT_EXT_RE.test(rel) || /^\s*#!/.test(text)) scriptFiles.push(rel);
    scanTextBlock(rel, text);
    sanitizedFiles.push({ rel, content: sanitizeText(text) });
  }

  if (scriptFiles.length) {
    warnings.push({
      file: scriptFiles.join(', '),
      key: 'scripts',
      message: `包含可执行脚本（${scriptFiles.join('、')}），合入广场前需经维护者逐行源码审计`,
    });
  }

  const kindLabel = kind === 'skill' ? 'Skill 技能' : kind === 'scene' ? '会话场景' : '规则片段';
  const safetyTag = scriptFiles.length ? '含脚本（需源码审计）' : '纯文档（无脚本）';
  const fenceFor = text => {
    const matches = String(text || '').match(/`{3,}/g) || [];
    const maxLen = matches.reduce((m, s) => Math.max(m, s.length), 2);
    return '`'.repeat(maxLen + 1);
  };
  const sections = sanitizedFiles.map(f => {
    const trimmed = f.content.trim();
    const fence = fenceFor(trimmed);
    return `### 文件：\`${f.rel}\`\n${fence}markdown\n${trimmed}\n${fence}`;
  }).join('\n\n');
  const submissionMarkdown = [
    `## 社区广场精选投稿：${safeTitle}`,
    '',
    `- **类型**：${kindLabel}`,
    `- **分类**：${category}`,
    `- **安全级别**：${safetyTag}`,
    `- **一句话说明**：${safeSummary}`,
    `- **本地脱敏体检**：${blockers.length ? '未通过（含阻断项）' : '通过（0 密钥阻断）'}`,
    '',
    sections,
  ].join('\n');

  return {
    ok: blockers.length === 0,
    blockers,
    warnings,
    hasScripts: scriptFiles.length > 0,
    scriptFiles,
    sanitizedFiles,
    submissionMarkdown,
  };
}

module.exports = {
  MAX_DIR_BYTES,
  readSkillDirSafe,
  sanitizeText,
  auditFiles,
};
