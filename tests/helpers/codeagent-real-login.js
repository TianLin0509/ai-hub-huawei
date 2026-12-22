'use strict';
// 绿区真机用「绿区电脑上原本就登录着的公司 CodeAgent 账号」（2026-12-22 用户定）：配置目录直接指向原目录，不复制、不新登录。
// 这里只做这些事，供真机驱动共用：
//   1) 设置文件前后核对哈希：只报告，不写回（这个目录可能同时有别的测试在写，整份写回会冲掉别人的改动）。凭据文件不读、不碰。
//   2) 收尾只按本次新建会话的编号删它们的原生记录（<编号>.jsonl 和同名目录），不删整个目录；本次新建的项目目录删空了才去掉。
//   3) 目录清单（相对路径、大小、修改时间，不读内容）跑前跑后对比，分两类：Hub 部署类（设置、钩子脚本、技能、插件……）
//      有变化或别的会话记录被删判失败；CLI 正常运行会产生的（目录信任和计数、sessions、debug、日志、缓存、别的会话新记录）只列出。
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const SETTINGS = ['settings.json', 'settings.local.json', '.claude.json'];
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function settingsFiles(configDir) {
  return [...SETTINGS.map(n => path.join(configDir, n)), path.join(path.dirname(configDir), '.cac.json')];
}
function snapshotSettings(configDir) {
  const snap = {};
  for (const f of settingsFiles(configDir)) { try { snap[f] = { buf: fs.readFileSync(f) }; } catch { snap[f] = null; } }
  return snap;
}
// 返回 { changed: [文件名], appeared: [文件名], keys: { 文件名: [变化的顶层键名] } }：只报告，不写回；键名不带值。
function topKeysChanged(a, b) {
  let x, y; try { x = JSON.parse(a.toString('utf8').replace(/^\uFEFF/, '')); y = JSON.parse(b.toString('utf8').replace(/^\uFEFF/, '')); } catch { return ['(不是 JSON)']; }
  if (!x || !y || typeof x !== 'object' || typeof y !== 'object') return ['(顶层不是对象)'];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter(k => JSON.stringify(x[k]) !== JSON.stringify(y[k]));
}
function verifySettings(snap) {
  const out = { changed: [], appeared: [], keys: {} };
  for (const [f, before] of Object.entries(snap)) {
    let after = null; try { after = fs.readFileSync(f); } catch { after = null; }
    if (before === null) { if (after !== null) out.appeared.push(path.basename(f)); continue; }
    if (after === null || sha(after) !== sha(before.buf)) {
      out.changed.push(path.basename(f));
      out.keys[path.basename(f)] = after === null ? ['(文件没了)'] : topKeysChanged(before.buf, after);
    }
  }
  return out;
}
// 只删 projects 下以本次会话编号命名的记录；编号不是 UUID 的一律跳过。
// before：跑前的目录清单；跑前就有的项目目录即使删空也留着（只去掉本次新建、删空了的）。
function removeOwnTranscripts(configDir, ccSessionIds, before = null) {
  const removed = [], projects = path.join(configDir, 'projects');
  const ids = [...new Set((ccSessionIds || []).filter(id => UUID.test(String(id || ''))))];
  if (!ids.length) return removed;
  let dirs = [];
  try { dirs = fs.readdirSync(projects, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(projects, d.name)); } catch { return removed; }
  for (const dir of dirs) {
    let touched = false;
    for (const id of ids) {
      const file = path.join(dir, id + '.jsonl'), sub = path.join(dir, id);
      if (fs.existsSync(file)) { try { fs.unlinkSync(file); removed.push(path.relative(configDir, file)); touched = true; } catch {} }
      if (fs.existsSync(sub)) { try { fs.rmSync(sub, { recursive: true, force: true }); removed.push(path.relative(configDir, sub)); touched = true; } catch {} }
    }
    const rel = 'projects/' + path.basename(dir) + '/';
    if (touched && !(before && before[rel])) { try { fs.rmdirSync(dir); } catch { /* 还有别的记录：留着 */ } }
  }
  return removed;
}
function pickLightModel(models) {
  const list = (models || []).map(m => (typeof m === 'string' ? m : m && (m.value || m.id || m.name))).filter(Boolean);
  return list.find(m => /flash|lite|mini|air|haiku|small/i.test(m)) || null;
}
function requireLogin(configDir) {
  if (!configDir || !fs.existsSync(path.join(configDir, '.credentials.json'))) {
    throw Error('缺 CodeAgent 登录环境：用 --codeagent-config=<目录> 指向本机原本已登录的配置目录（驱动不复制、不查找凭据）');
  }
}

// 目录清单（只记相对路径、大小、修改时间；不读内容；凭据文件不列）：跑前跑后对比，找出 Hub 往原登录目录里多写、改动、删掉的东西。
const CRED = /^\.credentials\.json$/i;
function manifest(configDir) {
  const out = {};
  const walk = (dir, rel) => {
    let es = []; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      if (CRED.test(e.name)) continue;
      const p = path.join(dir, e.name), r = rel ? rel + '/' + e.name : e.name;
      let st; try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) { out[r] = { link: true }; continue; }
      if (st.isDirectory()) { out[r + '/'] = { dir: true }; walk(p, r); }
      else out[r] = { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
    }
  };
  walk(configDir, '');
  const parent = path.join(path.dirname(configDir), '.cac.json');
  try { const st = fs.statSync(parent); out['../.cac.json'] = { size: st.size, mtimeMs: Math.round(st.mtimeMs) }; } catch {}
  return out;
}
// 本次会话编号的记录（projects/<项目>/<编号>.jsonl 或 <编号>/…）和删空后去掉的项目目录不算。
function diffManifest(before, after, ownIds = []) {
  const own = r => (ownIds || []).some(id => id && (r.includes('/' + id + '.jsonl') || r.includes('/' + id + '/')));
  const res = { added: [], changed: [], removed: [] };
  for (const [r, a] of Object.entries(after)) {
    if (own(r)) continue;
    const b = before[r];
    if (!b) res.added.push(r);
    else if (!a.dir && !b.dir && (a.size !== b.size || a.mtimeMs !== b.mtimeMs)) res.changed.push(r);
  }
  for (const r of Object.keys(before)) if (!after[r] && !own(r)) res.removed.push(r);
  // Hub 部署类路径有任何变化、或别的会话记录被删：判失败；其余只列出
  // settings*.json 不在这里判（按内容哈希另判，见 verifySettings）；CLI 运行日志（hooks/otel 的 state 与 logs、plugins/install.log.txt）只列出
  const runtimeLog = r => /^hooks\/otel\/(state|logs)\//i.test(r) || /^plugins\/install\.log\.txt$/i.test(r);
  const deploy = r => !runtimeLog(r) && /^(scripts\/|skills\/|plugins\/|hooks\/|extensions\/|agents\/|commands\/)/i.test(r);
  const otherRecordGone = r => /^projects\//.test(r);
  res.fail = [...res.added.filter(deploy), ...res.changed.filter(deploy), ...res.removed.filter(r => deploy(r) || otherRecordGone(r))];
  res.info = [...res.added, ...res.changed, ...res.removed].filter(r => !res.fail.includes(r));
  return res;
}

// 本次运行的收尾（removeOwnTranscripts 的扩展）：
//   - 会话编号 = 驱动记下的 + 本次专属项目目录（名字带本次临时根目录名，跑前不存在）里出现的编号（Hub 自己起的探测会话也算本次的）；
//   - 删这些编号的原生记录，以及 CLI 按编号落的运行文件（debug/、logs/event-handler/、tool-guard/data/state/、hooks/*/state/ 下名字带编号、跑前不存在的）；
//   - 本次专属项目目录跑前不存在，整个去掉。共用的日志（hook.log、server/*、diagnostics 等）不动，只在清单里列出。
function cleanupRun(configDir, { ids = [], token = '', before = {} } = {}) {
  const removed = [], all = new Set((ids || []).filter(id => UUID.test(String(id || ''))));
  const projects = path.join(configDir, 'projects');
  const runDirs = [];
  if (token) {
    let ds = []; try { ds = fs.readdirSync(projects, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch {}
    for (const name of ds) {
      if (!name.includes(token) || before['projects/' + name + '/']) continue;
      runDirs.push(name);
      const walk = d => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const m = /^([0-9a-f-]{36})(\.jsonl)?$/i.exec(e.name); if (m && UUID.test(m[1])) all.add(m[1]); if (e.isDirectory()) walk(path.join(d, e.name)); } };
      walk(path.join(projects, name));
    }
  }
  removed.push(...removeOwnTranscripts(configDir, [...all], before));
  for (const name of runDirs) { const d = path.join(projects, name); if (fs.existsSync(d)) { try { fs.rmSync(d, { recursive: true, force: true }); removed.push('projects/' + name + '/'); } catch {} } }
  const perId = ['debug', 'logs/event-handler', 'tool-guard/data/state', 'hooks/otel/state'];
  for (const sub of perId) {
    const d = path.join(configDir, ...sub.split('/'));
    let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of es) {
      const rel = sub + '/' + e.name + (e.isDirectory() ? '/' : '');
      if (before[rel] || ![...all].some(id => e.name.includes(id))) continue;
      try { fs.rmSync(path.join(d, e.name), { recursive: true, force: true }); removed.push(rel); } catch {}
    }
  }
  // 本次新建、删完已空的目录（跑前不存在）由深到浅去掉；非空或跑前就有的不动
  for (const sub of perId) {
    const parts = sub.split('/');
    for (let k = parts.length; k > 0; k--) {
      const rel = parts.slice(0, k).join('/') + '/';
      if (before[rel]) break;
      try { fs.rmdirSync(path.join(configDir, ...parts.slice(0, k))); removed.push(rel); } catch { break; }
    }
  }
  return { removed, ids: [...all] };
}
module.exports = { cleanupRun, manifest, diffManifest, snapshotSettings, verifySettings, removeOwnTranscripts, pickLightModel, requireLogin, settingsFiles };
