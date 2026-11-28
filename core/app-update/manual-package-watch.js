'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { hasMagic, inspect, eligibility } = require('./manual-package');
const { compareVersions } = require('./manifest');
const AGE_MS = 72 * 3600 * 1000;
const PARTIAL = /\.(crdownload|part|tmp)$/i;

async function children(dir) { try { return await fs.promises.readdir(dir, { withFileTypes: true }); } catch (_) { return []; } }
async function discoverDirectories({ app, env = process.env, home = os.homedir() } = {}) {
  const dirs = [];
  for (const name of ['downloads', 'desktop']) { try { dirs.push(app.getPath(name)); } catch (_) {} }
  const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  for (const root of [path.join(local, 'Microsoft', 'Edge', 'User Data'), path.join(local, 'Google', 'Chrome', 'User Data')]) {
    for (const entry of await children(root)) {
      if (!entry.isDirectory()) continue;
      try {
        const prefs = JSON.parse(await fs.promises.readFile(path.join(root, entry.name, 'Preferences'), 'utf8'));
        dirs.push(prefs.download?.default_directory);
      } catch (_) {}
    }
  }
  const firefox = path.join(roaming, 'Mozilla', 'Firefox');
  const profiles = (await children(path.join(firefox, 'Profiles'))).filter(e => e.isDirectory()).map(e => path.join(firefox, 'Profiles', e.name));
  try {
    const ini = await fs.promises.readFile(path.join(firefox, 'profiles.ini'), 'utf8');
    for (const block of ini.split(/\r?\n\[/)) {
      const match = /^Path=(.+)$/m.exec(block);
      if (match) profiles.push(/^IsRelative=0\r?$/m.test(block) ? match[1].trim() : path.join(firefox, match[1].trim()));
    }
  } catch (_) {}
  for (const profile of new Set(profiles)) {
    try {
      const prefs = await fs.promises.readFile(path.join(profile, 'prefs.js'), 'utf8');
      const match = /user_pref\("browser\.download\.dir",\s*("(?:\\.|[^"\\])*")\s*\)/.exec(prefs);
      if (match) dirs.push(JSON.parse(match[1]));
    } catch (_) {}
  }
  const unique = new Map();
  for (const dir of dirs) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) continue;
    const absolute = path.resolve(dir);
    unique.set(process.platform === 'win32' ? absolute.toLowerCase() : absolute, absolute);
  }
  return [...unique.values()];
}

function createManualPackageWatcher({ app, env, home, context, publicKey, onCandidate = () => {}, logger = console,
  directories, stableMs = 2000, intervalMs = 3000, durationMs = 30 * 60 * 1000, now = Date.now } = {}) {
  const seen = new Map();
  let best = null, running = null, rescan = false, stopped = false, active = false, interval = null, deadline = null, followup = null;
  let watches = [];
  let dirsPromise = null;
  const getDirs = () => (dirsPromise ||= Promise.resolve(directories || discoverDirectories({ app, env, home })));
  const scheduleStableScan = () => {
    if (followup || stopped) return;
    followup = setTimeout(() => { followup = null; void scan(); }, stableMs + 10);
    followup.unref?.();
  };
  async function scan() {
    if (stopped) return null;
    if (running) { rescan = true; return running; }
    running = (async () => {
      const present = new Set();
      for (const dir of await getDirs()) {
        for (const entry of await children(dir)) {
          if (stopped) return null;
          if (!entry.isFile() || PARTIAL.test(entry.name)) continue;
          const file = path.join(dir, entry.name);
          let stat; try { stat = await fs.promises.stat(file); } catch (_) { continue; }
          if (!stat.isFile() || stat.size < 16 || stat.mtimeMs < now() - AGE_MS) continue;
          present.add(file);
          const key = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
          let prior = seen.get(file);
          if (!prior || prior.key !== key) {
            prior = { key, at: now(), inspected: false }; seen.set(file, prior);
          }
          if (prior.inspected) continue;
          if (now() - prior.at < stableMs) { scheduleStableScan(); continue; }
          prior.inspected = true;
          if (!await hasMagic(file)) continue;
          try {
            const info = await inspect(file, { publicKey });
            const latest = await fs.promises.stat(file);
            if (`${latest.size}:${latest.mtimeMs}:${latest.ctimeMs}` !== key) { seen.delete(file); scheduleStableScan(); continue; }
            const match = eligibility(info, context());
            if (!match.ok) { logger.info?.('[app-update] 忽略手动更新包：' + match.reason); continue; }
            prior.candidate = { ...info, path: file, kind: match.kind };
          } catch (error) { logger.warn?.('[app-update] 忽略手动更新包：' + error.message); }
        }
      }
      for (const file of seen.keys()) if (!present.has(file)) seen.delete(file);
      const candidates = [...seen.values()].map(s => s.candidate).filter(Boolean).sort((a, b) => compareVersions(b.version, a.version));
      const next = candidates[0] || null;
      if (!stopped && (next?.path !== best?.path || next?.payloadSha256 !== best?.payloadSha256 || next?.version !== best?.version)) {
        best = next; onCandidate(best);
      }
      return best;
    })().catch(error => { logger.warn?.('[app-update] 扫描手动更新包失败：' + error.message); return best; }).finally(() => {
      running = null;
      if (rescan) { rescan = false; scheduleStableScan(); }
    });
    return running;
  }
  function stopWatching() {
    active = false; clearInterval(interval); clearTimeout(deadline);
    for (const watch of watches) watch.close();
    watches = []; interval = null; deadline = null;
  }
  async function start() {
    if (stopped) return;
    if (active) return scan();
    active = true;
    // 一次监视期间复用目录；下次用户开启监视时再读取浏览器的新设置。
    dirsPromise = null;
    for (const dir of await getDirs()) {
      if (stopped || !active) return;
      try { const watch = fs.watch(dir, { persistent: false }, () => { void scan(); }); watch.on('error', () => {}); watches.push(watch); } catch (_) {}
    }
    interval = setInterval(() => { void scan(); }, intervalMs); interval.unref?.();
    deadline = setTimeout(stopWatching, durationMs); deadline.unref?.();
    return scan();
  }
  function dispose() { stopped = true; stopWatching(); clearTimeout(followup); seen.clear(); dirsPromise = null; }
  return { scan, start, dispose, getCandidate: () => best, isWatching: () => active };
}
module.exports = { discoverDirectories, createManualPackageWatcher, AGE_MS };
