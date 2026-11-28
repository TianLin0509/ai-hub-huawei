'use strict';
// Pre-publish audit for this public repository: no runtime data, credentials,
// local account directories or machine-specific user paths may be committed.
// Works from a Git checkout (tracked + untracked, respecting .gitignore) and from
// a source ZIP without Git.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'artifacts', 'output']);

function listFiles() {
  try {
    return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\0').filter(Boolean);
  } catch {
    const out = [];
    const walk = dir => {
      for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(rel); }
        else out.push(rel);
      }
    };
    walk('');
    return out;
  }
}

const FORBIDDEN_PATH = /(^|\/)(?:auth\.json|config\.json|state\.json|\.env(?:\..*)?|\.credentials\.json|Cookies|Login Data|\.claude|\.codex|\.qwen|\.gemini|\.kimi-code|transcripts|electron-userdata|node_modules)(?:\/|$)/i;
const CHECKS = [
  // A real user profile path. Placeholders such as C:\Users\you are allowed.
  ['machine user path', /[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}(?!you\b|xxx\b|example-user\b|alice\b|<|%|\$|\{|Public\b|Default\b|ABCDEF~1\b|USERNA~1\b)[A-Za-z0-9._~-]{2,}[\\/]/i],
  // Windows 8.3 short name of an account-id style folder: at most 6 characters before "~", letters then
  // digits (1+4/5, 2+3/4, 3+3, e.g. AB1234~1), suffix ~1..~99. Same personal id as the long path, only
  // truncated. Capped at 6 so a 7-char git short SHA with a parent suffix (ab12345~1) is not flagged.
  ['account short name', /\b(?:[A-Za-z]\d{4,5}|[A-Za-z]{2}\d{3,4}|[A-Za-z]{3}\d{3})~[1-9]\d?\b/],
  ['provider key', /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ['AWS key', /\bAKIA[0-9A-Z]{16}\b/],
  ['private key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ['email address', /\b[A-Za-z0-9._%+-]+@(?!example\.|users\.noreply\.github\.com|anthropic\.com)[A-Za-z0-9.-]+\.(?:com|cn|edu|org|net)\b/],
];
const TEXT = /\.(?:js|cjs|mjs|json|md|html|css|ps1|bat|cmd|py|yml|yaml|txt)$/i;
// Check paths and raw bytes too: shell caches can contain profile paths without
// a text extension, or encode them as UTF-16 inside a binary file.
const USER_PATH = /(?:^|[\\/])Users[\\/]{1,2}(?!you\b|xxx\b|example-user\b|alice\b|<|%|\$|\{|Public\b|Default\b|ABCDEF~1\b|USERNA~1\b)[A-Za-z0-9._~-]{2,}[\\/]/i;
function hasUserPath(bytes) {
  if (USER_PATH.test(bytes.toString('utf8'))) return true;
  for (const offset of [0, 1]) {
    const even = bytes.subarray(offset, offset + Math.floor((bytes.length - offset) / 2) * 2);
    if (USER_PATH.test(even.toString('utf16le')) || USER_PATH.test(Buffer.from(even).swap16().toString('utf16le'))) return true;
  }
  return false;
}

// Rules a single text line breaks (unit tests feed sample lines through this).
function lineRules(line) { return CHECKS.filter(([, pattern]) => pattern.test(line)).map(([rule]) => rule); }

function main() {
  const failures = [];
  const files = listFiles();
  for (const file of files) {
    if (FORBIDDEN_PATH.test(file)) failures.push({ file, rule: 'runtime or account file' });
    if (USER_PATH.test(file)) failures.push({ file, rule: 'machine user path in filename' });
    const absolute = path.join(root, file);
    let stat;
    try { stat = fs.lstatSync(absolute); } catch { continue; }
    if (stat.isSymbolicLink()) { failures.push({ file, rule: 'symlink' }); continue; }
    if (stat.isFile() && !TEXT.test(file) && hasUserPath(fs.readFileSync(absolute))) failures.push({ file, rule: 'machine user path in binary' });
    if (!TEXT.test(file) || file === 'scripts/audit-public.js' || file === 'package-lock.json') continue;
    const text = fs.readFileSync(absolute, 'utf8');
    if (text.includes('\uFFFD')) failures.push({ file, rule: 'invalid UTF-8' });
    text.split(/\r?\n/).forEach((line, index) => {
      for (const rule of lineRules(line)) failures.push({ file, line: index + 1, rule });
    });
  }
  console.log(JSON.stringify({ ok: failures.length === 0, files: files.length, failures }, null, 2));
  process.exitCode = failures.length ? 1 : 0;
}

module.exports = { CHECKS, USER_PATH, hasUserPath, lineRules };
if (require.main === module) main();
