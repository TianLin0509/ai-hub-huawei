'use strict';
// CodeAgent / Claude 会话记录所在目录（2026-10-30 从公司联动的回执读取里抽出，子任务进度等公共功能共用）：
// 绑定的记录所在目录，加上「号的配置目录\projects\<工作目录 slug>」（工作目录的真实路径不同就两种都查）。
const fs = require('node:fs');
function projectSlugOf(cwd) { return require('node:path').resolve(String(cwd || '')).replace(/[^\p{L}\p{N}]/gu, '-'); }
function accountProjectsRoot(meta, dataDir) {
  if (!require('./ai-kinds').isCodeAgentKind(meta?.kind)) return null;
  const configDir = meta.codeagentConfigDir || meta.codeagentPrefixFork?.configDir
    || (meta.codeagentPoolAccount && dataDir ? require('./codeagent-pool').accountDir(dataDir, meta.codeagentPoolAccount) : null);
  return configDir ? require('node:path').join(configDir, 'projects') : null;
}
function transcriptDirs(meta, fsModule = fs) {
  const path = require('node:path');
  const dirs = [];
  if (meta?.transcriptPath) dirs.push(path.dirname(meta.transcriptPath));
  const configDir = meta?.codeagentConfigDir;
  if (configDir && meta?.cwd) {
    const forms = [path.resolve(String(meta.cwd))];
    try { const real = fsModule.realpathSync.native ? fsModule.realpathSync.native(forms[0]) : fsModule.realpathSync(forms[0]); if (real && real.toLowerCase() !== forms[0].toLowerCase()) forms.push(real); } catch { /* 目录不在了：只按原写法 */ }
    for (const form of forms) {
      dirs.push(path.join(configDir, 'projects', projectSlugOf(form)));
      // Older Claude-based releases used an ASCII-only bucket.
      dirs.push(path.join(configDir, 'projects', form.replace(/[^A-Za-z0-9]/g, '-')));
    }
  }
  const seen = new Set();
  return dirs.filter(d => { const k = d.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}
const MAX_SCAN_FILES = 12;
const MAX_SCAN_BYTES = 64 * 1024 * 1024;
function candidateTranscripts(meta, since, fsModule = fs) {
  const path = require('node:path');
  const out = [];
  for (const dir of transcriptDirs(meta, fsModule)) {
    let names; try { names = fsModule.readdirSync(dir).filter(n => n.endsWith('.jsonl')); } catch { continue; }
    for (const name of names) {
      const file = path.join(dir, name);
      let st; try { st = fsModule.statSync(file); } catch { continue; }
      if (st.mtimeMs < since || st.size > MAX_SCAN_BYTES) continue;
      if (!out.some(x => x.file.toLowerCase() === file.toLowerCase())) out.push({ file, mtime: st.mtimeMs, size: st.size });
    }
  }
  const bound = String(meta?.transcriptPath || '').toLowerCase();
  return out.sort((a, b) => Number(b.file.toLowerCase() === bound) - Number(a.file.toLowerCase() === bound) || b.mtime - a.mtime).slice(0, MAX_SCAN_FILES);
}
// 本机有没有这个对话号的记录（后台终端 --resume 只认本机的）。roots 是各个 projects 目录；目录不存在算没有，读不了（没权限等）算说不准，返回 null。
async function hasLocalTranscript(sessionId, roots, fsp = fs.promises) {
  const path = require('node:path'), seen = new Set();
  let unsure = false;
  for (const root of roots || []) {
    const key = root && path.resolve(root).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    let names;
    try { names = await fsp.readdir(root); } catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) unsure = true; continue; }
    for (const name of names) {
      try { await fsp.access(path.join(root, name, sessionId + '.jsonl')); return true; }
      catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) unsure = true; }
    }
  }
  return unsure ? null : false;
}
module.exports = { hasLocalTranscript, projectSlugOf, accountProjectsRoot, transcriptDirs, candidateTranscripts, MAX_SCAN_FILES, MAX_SCAN_BYTES };
