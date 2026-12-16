'use strict';

// Dependency-free source guard for runtime child_process calls, including injected runners.
const fs = require('node:fs');
const path = require('node:path');

function mask(source) {
  // Keep offsets and newlines so diagnostics point to the original call. Quoted
  // command text is data, not another child_process call in this module.
  return source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/g,
    s => s.replace(/[^\n]/g, ' '));
}

function argumentsAt(code, start) {
  const args = [];
  let from = start + 1, depth = 0;
  for (let i = from; i < code.length; i++) {
    const c = code[i];
    if (c === ')' && depth === 0) { args.push([from, i]); return args; }
    if ('([{'.includes(c)) depth++;
    if (')]}'.includes(c)) depth--;
    if (c === ',' && depth === 0) { args.push([from, i]); from = i + 1; }
  }
  return [];
}

function objectAt(code, start) {
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    if (code[i] === '{') depth++;
    if (code[i] === '}' && --depth === 0) return code.slice(start, i + 1);
  }
  return '';
}

function scanSource(source, file = '') {
  if (!/require\s*\(\s*['"](?:node:)?child_process['"]\s*\)/.test(source)) return [];
  const code = mask(source);
  const aliases = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork',
    'spawnImpl', 'spawnFn', 'execFileImpl', 'execFileAsync']);
  // Destructured aliases and injected defaults (run = execFile, exec = cp.execFile).
  for (const m of code.matchAll(/\b(?:spawn(?:Sync)?|exec(?:File)?(?:Sync)?|fork)\s*:\s*(\w+)/g)) aliases.add(m[1]);
  for (const m of code.matchAll(/\b(\w+)\s*=\s*(?:(?:\w+\.)?\w+\s*\|\|\s*)?(?:\w+\.)?(spawn(?:Sync)?|exec(?:File)?(?:Sync)?)\b/g)) aliases.add(m[1]);
  // Local command wrappers are checked at their child_process invocation, not
  // once again at every domain call site.
  const wrappers = new Set();
  for (const m of code.matchAll(/\bfunction\s+(\w+)\s*\(|\b(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/g)) wrappers.add(m[1] || m[2]);
  for (const m of code.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*[^;\n]*?\|\|\s*\(\(/g)) wrappers.add(m[1]);
  for (const m of code.matchAll(/\b(\w+)\s*=\s*(\w+)\s*[,})]/g)) if (wrappers.has(m[2])) wrappers.add(m[1]);
  for (const name of wrappers) aliases.delete(name);
  const objects = new Map();
  for (const m of code.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*\{/g)) objects.set(m[1], objectAt(code, m.index + m[0].length - 1));
  function resolveOption(option, seen = new Set()) {
    if (/^\w+$/.test(option.trim())) {
      const id = option.trim();
      if (seen.has(id)) return '';
      seen.add(id);
      return resolveOption(objects.get(id) || '', seen);
    }
    return option.replace(/\.\.\.\s*(\w+)/g, (_, id) => resolveOption(id, new Set(seen)));
  }
  const issues = [];
  for (const m of code.matchAll(/\b(\w+)\s*\(/g)) {
    if (!aliases.has(m[1])) continue;
    const before = code.slice(Math.max(0, m.index - 40), m.index);
    if (['exec', 'run'].includes(m[1]) && /\.\s*$/.test(before) && !/(?:cp|childProcess|child_process)\.\s*$/.test(before)) continue;
    // Ignore declarations, and domain operations named fork (session branching).
    if (/\b(?:function|async)\s*$/.test(code.slice(Math.max(0, m.index - 20), m.index))) continue;
    if (m[1] === 'fork' && /\.\s*$/.test(before) && !/(?:childProcess|cp)\.$/.test(before)) continue;
    const args = argumentsAt(code, m.index + m[0].lastIndexOf('('));
    if (!args.length) continue;
    // spawnServe and other domain wrappers receive one specification object;
    // they are not Node's command/arguments/options API.
    if (args.length === 1 && m[1] === 'spawnImpl') continue;
    // A definition's argument list ends in {, whereas a call's does not.
    if (/^\s*\{/.test(code.slice(args.at(-1)[1] + 1))) continue;
    const option = args.slice(1, 4).map(([a, b]) => resolveOption(code.slice(a, b))).find(a => /\bwindowsHide\s*:/.test(a));
    const rawCall = source.slice(m.index, args.at(-1)[1] + 1);
    // These are user-requested GUI programs, never background console probes.
    // Keep the exact existing visible launch; widening this list requires review.
    const gui = (file === 'core/account-browser.js' && m[1] === 'spawn' && /windowsHide\s*:\s*false/.test(rawCall) && /--new-window/.test(rawCall))
      || (file === 'core/company-assistant/ppt-ipc.js' && m[1] === 'spawn' && /^spawn\(exe,\s*\[\]/.test(rawCall) && /windowsHide\s*:\s*false/.test(rawCall))
      || (file === 'core/personal-chrome.js' && m[1] === 'spawn' && /windowsHide\s*:\s*false/.test(rawCall) && /launchArgs\(identityId/.test(rawCall))
      || (file === 'core/hub-chrome.js' && m[1] === 'spawn' && /windowsHide\s*:\s*!options\?\.visible/.test(rawCall))
      || (file === 'core/aliyun-console.js' && m[1] === 'spawn' && /windowsHide\s*:\s*!visible\s*\|\|\s*this\.parkVisible\(\)/.test(rawCall))
      // w3 login center: Edge (a GUI program) is visible only for the user-clicked sign-in window; headless runs stay hidden.
      || (file === 'main/edge-headless.js' && m[1] === 'spawnFn' && /windowsHide\s*:\s*headless\s*,/.test(rawCall))
      || (file === 'main/w3-edge-pipe.js' && m[1] === 'spawnFn' && /windowsHide\s*:\s*!visible\s*,/.test(rawCall))
      // AI web dock & Google sign-in helper: user-requested browser GUI window is visible only for foreground dock/sign-in; background/headless runs pass windowsHide: true.
      || (file === 'main/web-dock.js' && m[1] === 'spawnImpl' && /windowsHide\s*:\s*!!background\b/.test(rawCall))
      || (file === 'main/web-google-login.js' && m[1] === 'spawnImpl' && /windowsHide\s*:\s*headless\(\)/.test(rawCall));
    if (!gui && (!option || !/\bwindowsHide\s*:\s*true\b/.test(option))) {
      issues.push({ file, line: source.slice(0, m.index).split('\n').length, call: m[1] });
    }
  }
  return issues;
}

// PowerShell Start-Process inside command text. A console program started this way gets a fresh,
// normally shown console; with Windows Terminal as the default terminal it pops up as a WT window
// titled with the program path. On the green test machine (Win11 25H2, WT 1.18) this was the only
// launch style that reproduced the 12-16 "C:\Windows\System32\OpenSSH\ssh.exe" window, while
// Electron child_process launches (hidden or not, detached or not) never did. Require -WindowStyle
// Hidden unless the visible window is the point (pinned below; widening needs review).
// Each entry allows at most `max` visible launches in that file; a new one fails the guard.
const VISIBLE_START_PROCESS = [
  { file: 'main/weclaw-link-service.js', re: /-Verb\s+RunAs\b/, max: 1 }, // user-clicked upgrade: UAC prompt
  { file: 'core/app-update/apply.js', re: /^\s*-FilePath\s+\$p\.exe\b/, max: 2 }, // relaunch Hub (GUI) after update
  { file: 'core/company-assistant/service.js', re: /\bauth login\b/, max: 1 }, // WeLink sign-in: user scans the QR code here
];
// One invocation = from "Start-Process" to the end of its PowerShell statement (; | } or a line end
// that is not continued with ` + , ( ), or the next Start-Process. Judged per invocation, so a
// hidden outer PowerShell does not cover an unhidden inner Start-Process.
function startProcessCalls(source) {
  const text = source.split('\n').map(l => (/^\s*(?:\/\/|\/\*|\*(?!\*)|#)/.test(l) ? l.replace(/[^\n]/g, ' ') : l)).join('\n');
  // A command token: not part of a longer word (private-desktop-start-process) or a regex list (|start-process|).
  const starts = [...text.matchAll(/(?<![\w-])Start-Process(?=[ \t`])/gi)].map(m => m.index);
  return starts.map((at, k) => {
    const limit = Math.min(k + 1 < starts.length ? starts[k + 1] : text.length, at + 600);
    let end = at + 'Start-Process'.length;
    let quote = ''; // inside a quoted argument (-ArgumentList '-Command a; b | c'), ; and | are data
    while (end < limit) {
      const c = text[end];
      if (c === '\n' && !/[`+,(]\s*$/.test(text.slice(at, end))) break;
      if (quote) { if (c === quote) quote = ''; end++; continue; }
      if (c === "'" || c === '"') { quote = c; end++; continue; }
      if (c === '$' && (text[end + 1] === '{' || text[end + 1] === '(')) { // skip JS ${...} / PowerShell $(...) whole
        let depth = 0;
        for (end += 1; end < limit; end++) {
          if ('{('.includes(text[end])) depth++;
          else if ('})'.includes(text[end]) && --depth === 0) { end++; break; }
        }
        continue;
      }
      if (c === ';' || c === '|' || c === '}') break;
      end++;
    }
    return { line: text.slice(0, at).split('\n').length, segment: text.slice(at, end) };
  });
}
function scanStartProcess(source, file = '') {
  const issues = [];
  const used = new Map();
  for (const { line, segment } of startProcessCalls(source)) {
    if (/-W(?:indowStyle)?\W{0,4}Hidden\b/i.test(segment)) continue;
    const args = segment.replace(/^Start-Process/i, '');
    const allow = VISIBLE_START_PROCESS.find(a => a.file === file && a.re.test(args) && (used.get(a) || 0) < a.max);
    if (allow) { used.set(allow, (used.get(allow) || 0) + 1); continue; }
    issues.push({ file, line, call: 'Start-Process' });
  }
  return issues;
}

function scanTree(root) {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'vendor', 'lite-vendor', '.git'].includes(entry.name) || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:c?js|mjs)$/.test(entry.name)) files.push(full);
    }
  }
  for (const dir of ['main', 'core', 'scripts', 'renderer']) walk(path.join(root, dir));
  for (const name of fs.readdirSync(root)) if (/\.(?:c?js|mjs)$/.test(name)) files.push(path.join(root, name));
  return files.flatMap(file => {
    const source = fs.readFileSync(file, 'utf8'), rel = path.relative(root, file).replace(/\\/g, '/');
    return [...scanSource(source, rel), ...(/^(?:main|core)\//.test(rel) ? scanStartProcess(source, rel) : [])];
  });
}

function scanUnitTestSource(source, file = '') {
  if (!/require\s*\(\s*['"](?:node:)?child_process['"]\s*\)/.test(source)) return [];
  const code = mask(source);
  const cpNames = new Set();
  for (const m of source.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*require\s*\(\s*['"](?:node:)?child_process['"]\s*\)/g)) cpNames.add(m[1]);
  const issues = [];
  const direct = /\b(?:spawn|spawnSync|execFile|execFileSync|fork)\s*\(/g;
  const cmdTarget = /^(?:process\.execPath|__filename|['"](?:cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?|node(?:\.exe)?|git(?:\.exe)?|python(?:\.exe)?|taskkill(?:\.exe)?)['"])/;
  for (const m of code.matchAll(direct)) {
    const before = code.slice(Math.max(0, m.index - 40), m.index);
    if (/\.\s*$/.test(before)) {
      const recv = /(\w+)\s*\.\s*$/.exec(before)?.[1];
      const isDirectReq = /require\s*\(\s*['"](?:node:)?child_process['"]\s*\)\s*\.\s*$/.test(before);
      if (!isDirectReq && (!recv || !cpNames.has(recv))) continue;
    }
    if (/\b(?:function|async)\s*$/.test(before)) continue;
    const args = argumentsAt(code, m.index + m[0].lastIndexOf('('));
    if (!args.length) continue;
    if (/^\s*\{/.test(code.slice(args.at(-1)[1] + 1))) continue;
    const rawFirst = source.slice(args[0][0], args[0][1]).trim();
    if (!cmdTarget.test(rawFirst)) continue;
    const optArgs = args.slice(1, 4).map(([a, b]) => code.slice(a, b).trim());
    // Skip pure pass-through wrappers like spawn(exe, args, opts); inspect literal option objects or omitted options.
    const hasNonLiteralOpt = optArgs.some(a => a && !a.startsWith('[') && !a.startsWith('{'));
    const literalOpt = optArgs.find(a => a.startsWith('{'));
    if (hasNonLiteralOpt && !literalOpt) continue;
    if (!literalOpt || !/\bwindowsHide\s*:\s*true\b/.test(literalOpt)) {
      issues.push({ file, line: source.slice(0, m.index).split('\n').length, call: m[0].slice(0, -1).trim() });
    }
  }
  return issues;
}

function scanUnitTests(root) {
  const dir = path.join(root, 'tests');
  if (!fs.existsSync(dir)) return [];
  const issues = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!/^unit-.*\.test\.js$/.test(name) || name === 'unit-windows-hide-guard.test.js') continue;
    const full = path.join(dir, name);
    issues.push(...scanUnitTestSource(fs.readFileSync(full, 'utf8'), 'tests/' + name));
  }
  return issues;
}

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const issues = [...scanTree(root), ...scanUnitTests(root)];
  console.log(JSON.stringify(issues, null, 2));
  process.exitCode = issues.length ? 1 : 0;
}
module.exports = { scanSource, scanStartProcess, scanTree, scanUnitTestSource, scanUnitTests };
