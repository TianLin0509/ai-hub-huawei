'use strict';
// 社区广场 · 安全安装与卸载引擎（2026-12-04）：
// - Skill：落位到 <目标>/hub-plaza-<slug>，走与技能广场同一本台账（skill-plaza/imports.json）与同类原子安装/符号链接守卫。
// - 规则：通过 hubRulesStore.saveMine 以起止注释锚点合并到「我的规则」，绝不覆盖用户手写内容，可一键无损移除。
// - 场景：落位到 ~/.agents/scenes/plaza-<slug>.md，带 plaza_id 校验，卸载时只删广场装入的副本。
// - 套装：依次安装/移除成员条目，汇总每项状态。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const skillInstaller = require('../skill-plaza/installer');
const sessionScenes = require('../session-scenes');
const { isSafeRelPath, hasScriptFile, computeItemSha256 } = require('./catalog');

const PLAZA_MARK = 'community-plaza';
const PLAZA_SKILL_PREFIX = 'hub-plaza-';
const PLAZA_SKILL_NAME_RE = /^hub-plaza-[a-z0-9-]{1,52}$/;
const PLAZA_SCENE_NAME_RE = /^plaza-[a-z0-9-]{1,48}\.md$/;

function skillDirName(slug) {
  const s = String(slug || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
  const full = (s.startsWith(PLAZA_SKILL_PREFIX) ? s : PLAZA_SKILL_PREFIX + s).slice(0, 62).replace(/-+$/, '');
  if (!PLAZA_SKILL_NAME_RE.test(full)) throw new Error('技能目录名不合法');
  return full;
}

function sceneFileName(slug) {
  const s = String(slug || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
  const name = `plaza-${s.slice(0, 48).replace(/-+$/, '')}.md`;
  if (!PLAZA_SCENE_NAME_RE.test(name)) throw new Error('场景文件名不合法');
  return name;
}

function samePath(a, b) {
  return path.resolve(String(a || '')).toLowerCase() === path.resolve(String(b || '')).toLowerCase();
}

function lstatSafe(io, p) {
  try { return io.lstatSync(p); } catch { return null; }
}

function readPlazaOrigin(dir, io = fs) {
  try {
    const dirSt = lstatSafe(io, dir);
    if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return null;
    const file = path.join(dir, skillInstaller.ORIGIN_FILE);
    const st = lstatSafe(io, file);
    if (!st || st.isSymbolicLink() || !st.isFile()) return null;
    const data = JSON.parse(io.readFileSync(file, 'utf8'));
    if (!data || data.from !== PLAZA_MARK || typeof data.id !== 'string') return null;
    return data;
  } catch {
    return null;
  }
}

function readSceneParsed(io, file) {
  try {
    const st = lstatSafe(io, file);
    if (!st || st.isSymbolicLink() || !st.isFile()) return null;
    const raw = io.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    return sessionScenes.parseScene(raw, file);
  } catch {
    return null;
  }
}

function resolveSkillTargets({ homeDir = os.homedir(), codeagentDir = null, dataDir, fs: io = fs } = {}) {
  const exists = p => { try { return io.existsSync(p); } catch { return false; } };
  const ca = typeof codeagentDir === 'function' ? codeagentDir() : (codeagentDir || path.join(homeDir, '.cac'));
  return [
    { id: 'codeagent', label: 'CodeAgent', dir: path.join(ca, 'skills'), present: exists(ca) },
    { id: 'claude', label: 'Claude', dir: path.join(homeDir, '.claude', 'skills'), present: exists(path.join(homeDir, '.claude')) },
    { id: 'agents', label: 'Codex · pi', dir: path.join(homeDir, '.agents', 'skills'), present: exists(path.join(homeDir, '.agents')) || exists(path.join(homeDir, '.codex')) || exists(path.join(homeDir, '.pi')) },
    ...require('../skill-plaza/dsh-target').dshTarget(dataDir, homeDir, io),
  ];
}

function serializeWrite(dataDir, fn) {
  return skillInstaller.serializeLedgerWrite(dataDir, fn);
}

// ---------- 1. Skill 原子安装 / 卸载（共用 skill-plaza/imports.json 台账） ----------
function writeSkillStage(io, item, stageDir, sha256) {
  for (const f of item.files) {
    if (!isSafeRelPath(f.rel)) throw new Error('技能文件路径不安全：' + f.rel);
    const dest = path.resolve(stageDir, f.rel);
    const relCheck = path.relative(path.resolve(stageDir), dest);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw new Error('技能文件路径越界');
    io.mkdirSync(path.dirname(dest), { recursive: true });
    io.writeFileSync(dest, String(f.content || '').replace(/\r\n?/g, '\n'), 'utf8');
  }
  const origin = {
    from: PLAZA_MARK,
    source: PLAZA_MARK,
    id: item.id,
    title: item.title,
    summary: item.summary,
    category: item.category,
    version: item.version || '1.0',
    safety: item.safety || 'doc-only',
    sha256,
    installedAt: new Date().toISOString(),
  };
  io.writeFileSync(path.join(stageDir, skillInstaller.ORIGIN_FILE), JSON.stringify(origin, null, 2) + '\n', 'utf8');
}

function rollbackOps(io, done) {
  for (const rec of [...done].reverse()) {
    if (rec.stage) { try { io.rmSync(rec.stage, { recursive: true, force: true }); } catch {} }
    if (rec.placed) { try { io.rmSync(rec.dest, { recursive: true, force: true }); rec.placed = false; } catch {} }
    if (rec.backup && !rec.placed) { try { io.renameSync(rec.backup, rec.dest); } catch {} }
  }
}

function installSkill(item, { dataDir, homeDir = os.homedir(), codeagentDir = null, targets: pickedIds = null, acknowledgeScripts = false, compatEnv = null, fs: io = fs } = {}) {
  if (!item || item.kind !== 'skill' || !Array.isArray(item.files) || !item.files.length) throw new Error('技能条目无效');
  const scripts = hasScriptFile(item.files);
  if (scripts && (item.safety !== 'audited-script' || acknowledgeScripts !== true)) {
    throw new Error('该技能包含可执行脚本，请先阅读源码并勾选确认后再安装');
  }
  const sha256 = item.sha256 || computeItemSha256(item);
  const allTargets = resolveSkillTargets({ homeDir, codeagentDir, dataDir, fs: io });
  let selected;
  if (Array.isArray(pickedIds)) {
    selected = allTargets.filter(t => pickedIds.includes(t.id));
    if (!selected.length) throw new Error('请至少选择一个有效的安装目标');
  } else {
    selected = allTargets.filter(t => t.present);
    if (!selected.length) selected = [allTargets[0]];
  }

  const dirName = skillDirName(item.slug);
  const ledger = skillInstaller.readLedger(dataDir, { strict: true, fs: io });
  const existingEntry = ledger[item.id] && ledger[item.id].source === PLAZA_MARK ? ledger[item.id] : null;
  const registered = (t, dest) => (existingEntry?.targets || []).some(e => e.target === t.id && samePath(e.dir, dest));

  const installed = [], skipped = [], done = [];
  try {
    for (const t of selected) {
      const dest = path.join(t.dir, dirName);
      if (!samePath(path.dirname(dest), t.dir) || !PLAZA_SKILL_NAME_RE.test(dirName)) throw new Error('目标技能路径不安全');
      const chainErr = skillInstaller.targetChainProblem(io, t.dir, '');
      if (chainErr) { skipped.push({ target: t.id, reason: `${t.label} 技能目录路径包含链接（${chainErr}），未写入` }); continue; }
      const exists = !!lstatSafe(io, dest);
      if (exists) {
        const destErr = skillInstaller.targetChainProblem(io, t.dir, dest);
        const origin = destErr ? null : readPlazaOrigin(dest, io);
        if (destErr) { skipped.push({ target: t.id, reason: `${t.label} 目标位置异常（${destErr}），未覆盖` }); continue; }
        if (!origin) { skipped.push({ target: t.id, reason: `${t.label} 已有同名非广场技能 ${dirName}，未覆盖` }); continue; }
        if (origin.id !== item.id) { skipped.push({ target: t.id, reason: `${t.label} 已有另一条广场技能占用目录 ${dirName}，未覆盖` }); continue; }
        if (!registered(t, dest)) { skipped.push({ target: t.id, reason: `${t.label} 已有未登记的 ${dirName}，未覆盖` }); continue; }
      }
      io.mkdirSync(t.dir, { recursive: true });
      const tag = crypto.randomBytes(4).toString('hex');
      const stage = path.join(t.dir, `.hub-plaza-tmp-${tag}`);
      io.mkdirSync(stage);
      const rec = { target: t.id, dest, stage, backup: '', placed: false };
      done.push(rec);
      writeSkillStage(io, item, stage, sha256);
      const dshName = t.id === 'dsh' && item.files.some(f => f.rel === 'SKILL.md')
        ? require('../skill-plaza/dsh-target').adaptStagedName(stage, dirName, io) : '';
      if (exists) {
        const backup = path.join(t.dir, `.hub-plaza-old-${tag}`);
        if (lstatSafe(io, backup)) throw new Error('旧版备份位置被占用，已中止');
        io.renameSync(dest, backup);
        rec.backup = backup;
      }
      io.renameSync(stage, dest);
      rec.stage = '';
      rec.placed = true;
      installed.push({ target: t.id, dir: dest, ...(dshName ? { dshName } : {}) });
    }
  } catch (err) {
    rollbackOps(io, done);
    throw err;
  }

  if (!installed.length) {
    const why = skipped.map(s => s.reason).join('；') || '没有可写入的目标目录';
    throw new Error(why);
  }

  // 合并旧台账中保留的其他目标（用户此次只重装了其中一个目标时）
  const keptPrev = (existingEntry?.targets || []).filter(e => {
    if (installed.some(x => x.target === e.target)) return false;
    const origin = readPlazaOrigin(e.dir, io);
    return !!(origin && origin.id === item.id);
  });
  const mergedTargets = [...keptPrev, ...installed];
  ledger[item.id] = {
    at: new Date().toISOString(),
    source: PLAZA_MARK,
    title: item.title,
    summary: item.summary,
    category: item.category,
    version: item.version || '1.0',
    safety: item.safety || 'doc-only',
    dirName,
    targets: mergedTargets,
  };
  try {
    skillInstaller.writeLedger(dataDir, ledger, { fs: io });
  } catch (err) {
    rollbackOps(io, done);
    throw err;
  }
  for (const rec of done) {
    if (rec.backup) { try { io.rmSync(rec.backup, { recursive: true, force: true }); } catch {} }
  }
  // 装好后就地适配 HUB-H：员工助手专属用法能改的改掉，改不了的照实带回去
  const rewrite = require('../skill-plaza/compat-rewrite');
  const compat = rewrite.rewriteInstalled(installed.map(x => x.dir), compatEnv || rewrite.probeEnv(), { fsImpl: io });
  return { ok: true, id: item.id, kind: 'skill', installed, skipped, ...(compat ? { compat } : {}) };
}

function removeSkill(itemId, { dataDir, homeDir = os.homedir(), codeagentDir = null, fs: io = fs, onlyTargets, poolCopies } = {}) {
  const ledger = skillInstaller.readLedger(dataDir, { strict: true, fs: io });
  const entry = ledger[itemId];
  if (!entry || entry.source !== PLAZA_MARK) {
    if (onlyTargets !== undefined) throw new Error('没有找到所选工具的安装记录，请重新扫描');
    return { ok: true, removed: [], skipped: [] };
  }
  const targetDirs = Object.fromEntries(resolveSkillTargets({ homeDir, codeagentDir, dataDir, fs: io }).map(t => [t.id, t.dir]));
  const removed = [], skipped = [];
  const { chosen, remaining } = skillInstaller.removalScope(entry, onlyTargets);
  for (const t of chosen) {
    const dir = path.resolve(String(t.dir || ''));
    const base = targetDirs[t.target];
    if (!base || !samePath(path.dirname(dir), base) || !PLAZA_SKILL_NAME_RE.test(path.basename(dir))) {
      skipped.push({ target: t.target, reason: '登记目录不在技能目录下，未删除' });
      remaining.push(t);
      continue;
    }
    const baseErr = skillInstaller.targetChainProblem(io, base, '');
    if (baseErr) {
      skipped.push({ target: t.target, reason: `技能目录路径包含链接（${baseErr}），未删除` });
      remaining.push(t);
      continue;
    }
    if (!lstatSafe(io, dir)) {
      removed.push({ target: t.target, dir, gone: true });
      continue;
    }
    const dirErr = skillInstaller.targetChainProblem(io, base, dir);
    const origin = dirErr ? null : readPlazaOrigin(dir, io);
    if (dirErr || !origin || origin.id !== itemId) {
      skipped.push({ target: t.target, reason: dirErr || '目录缺少社区广场标记或已被改动，未删除' });
      remaining.push(t);
      continue;
    }
    require('../skill-plaza/pool-copies').removeOwned(io, dir, t.target, dataDir, poolCopies);
    removed.push({ target: t.target, dir });
  }
  if (remaining.length) ledger[itemId] = { ...entry, targets: remaining };
  else delete ledger[itemId];
  skillInstaller.writeLedger(dataDir, ledger, { fs: io });
  if (skipped.length && !removed.length) throw new Error(skipped.map(s => s.reason).join('；'));
  return { ok: true, id: itemId, kind: 'skill', removed, skipped, ...require('../skill-plaza/pool-copies').summary(poolCopies) };
}

// ---------- 2. 规则片段合并 / 移除（锚点管理，绝不覆盖用户自有规则） ----------
const RULE_MARKER_RE = /<!--\s*hub-plaza:(?:start|end)\b/i;

function ruleBlockRegex(id) {
  const esc = String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:\\r?\\n)*<!--\\s*hub-plaza:start\\s+id="${esc}"[^>]*-->[\\s\\S]*?<!--\\s*hub-plaza:end\\s+id="${esc}"\\s*-->(?:\\r?\\n)*`, 'g');
}

function buildRuleBlock(item) {
  const safeTitle = String(item.title || '').replace(/--|[<>"]/g, '').trim();
  const safeVer = String(item.version || '1.0').replace(/--|[<>"]/g, '').trim() || '1.0';
  const body = String(item.markdown || '').replace(/\r\n?/g, '\n').trim();
  if (RULE_MARKER_RE.test(body)) throw new Error('规则正文包含保留的广场标记，已拒绝写入');
  return `<!-- hub-plaza:start id="${item.id}" title="${safeTitle}" v="${safeVer}" -->\n${body}\n<!-- hub-plaza:end id="${item.id}" -->`;
}

function hasRuleBlock(text, id) {
  return ruleBlockRegex(id).test(String(text || '').replace(/\r\n?/g, '\n'));
}

function installRule(item, { hubRulesStore } = {}) {
  if (!hubRulesStore) throw new Error('规则服务暂未就绪');
  if (!item || item.kind !== 'rule' || !String(item.markdown || '').trim()) throw new Error('规则内容无效');
  const snap = hubRulesStore.snapshot();
  const current = String((snap && snap.mine && snap.mine.text) || '').replace(/\r\n?/g, '\n');
  const baseSha = snap && snap.mine ? (snap.mine.sha || snap.mine.sha256 || '') : '';
  const block = buildRuleBlock(item);
  const re = ruleBlockRegex(item.id);
  const cleaned = current.replace(re, '\n\n').trim();
  const next = cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`;
  hubRulesStore.saveMine({ text: next, baseSha });
  return { ok: true, id: item.id, kind: 'rule' };
}

function removeRule(itemId, { hubRulesStore } = {}) {
  if (!hubRulesStore) throw new Error('规则服务暂未就绪');
  const snap = hubRulesStore.snapshot();
  const current = String((snap && snap.mine && snap.mine.text) || '').replace(/\r\n?/g, '\n');
  const baseSha = snap && snap.mine ? (snap.mine.sha || snap.mine.sha256 || '') : '';
  if (!hasRuleBlock(current, itemId)) return { ok: true, id: itemId, kind: 'rule', removed: false };
  const next = current.replace(ruleBlockRegex(itemId), '\n\n').replace(/\n{3,}/g, '\n\n').trim();
  // 如果当前是个人基础规则（USER_CONTEXT.md），hubRulesStore 不允许存为空，提前提示
  if (!next && snap && snap.mine && snap.mine.mode === 'personal') {
    throw new Error('个人基础规则不能清空为空文件，请到「规则 › 我的规则」手动编辑');
  }
  hubRulesStore.saveMine({ text: next ? next + '\n' : '', baseSha });
  return { ok: true, id: itemId, kind: 'rule', removed: true };
}

// ---------- 3. 会话场景安装 / 卸载（~/.agents/scenes/plaza-<slug>.md） ----------
function plazaLedgerFile(dataDir) {
  return path.join(dataDir, 'community', 'plaza-ledger.json');
}

function readPlazaLedger(dataDir, io = fs) {
  try {
    const data = JSON.parse(io.readFileSync(plazaLedgerFile(dataDir), 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {}
  return { scenes: {} };
}

function writePlazaLedger(dataDir, ledger, io = fs) {
  const file = plazaLedgerFile(dataDir);
  io.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    io.writeFileSync(tmp, JSON.stringify(ledger, null, 2), 'utf8');
    io.renameSync(tmp, file);
  } catch (err) {
    try { io.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function installScene(item, { dataDir, env = process.env, fs: io = fs } = {}) {
  if (!item || item.kind !== 'scene' || !String(item.markdown || '').trim()) throw new Error('场景内容无效');
  const dir = sessionScenes.scenesDir(env, dataDir);
  if (!dir) throw new Error('找不到本机场景目录');
  const chainErr = skillInstaller.targetChainProblem(io, dir, '');
  if (chainErr) throw new Error(`场景目录路径包含链接（${chainErr}），未写入`);
  const name = sceneFileName(item.slug);
  const expectedSceneId = path.basename(name, '.md');
  const dest = path.join(dir, name);
  const existing = lstatSafe(io, dest);
  let prevContent = null;
  if (existing) {
    const destErr = skillInstaller.targetChainProblem(io, dir, dest);
    if (destErr) throw new Error(`目标场景文件异常（${destErr}），未覆盖`);
    const parsedExisting = readSceneParsed(io, dest);
    if (!parsedExisting || parsedExisting.plaza_id !== item.id) {
      throw new Error(`场景目录已存在同名自定义文件 ${name}，未覆盖`);
    }
    prevContent = io.readFileSync(dest, 'utf8');
  }
  const content = String(item.markdown || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim() + '\n';
  const parsed = sessionScenes.parseScene(content, dest);
  if (!parsed || parsed.id !== expectedSceneId || !parsed.label || parsed.plaza_id !== item.id) {
    throw new Error(`场景元数据必须匹配 id=${expectedSceneId} 与 plaza_id=${item.id}，未写入`);
  }
  if (parsed.knowledge) {
    throw new Error('广场场景不允许绑定本机知识库目录，未写入');
  }
  // 防止与其他已有场景文件 id 冲突
  try {
    const clash = sessionScenes.listScenes({ env, dataDir }).find(s => s && s.id === parsed.id && s.file && !samePath(s.file, dest));
    if (clash) throw new Error(`本机已有同名场景 id「${parsed.id}」，未写入`);
  } catch (err) {
    if (err && /同名场景/.test(err.message)) throw err;
  }
  io.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${name}.${crypto.randomBytes(3).toString('hex')}.tmp`);
  try {
    io.writeFileSync(tmp, content, 'utf8');
    io.renameSync(tmp, dest);
  } catch (err) {
    try { io.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
  try {
    const ledger = readPlazaLedger(dataDir, io);
    ledger.scenes = ledger.scenes || {};
    ledger.scenes[item.id] = { file: dest, sceneId: parsed.id, title: item.title, version: item.version || '1.0', at: new Date().toISOString() };
    writePlazaLedger(dataDir, ledger, io);
  } catch (err) {
    try {
      if (prevContent !== null) io.writeFileSync(dest, prevContent, 'utf8');
      else io.rmSync(dest, { force: true });
    } catch {}
    throw err;
  }
  return { ok: true, id: item.id, kind: 'scene', file: dest, sceneId: parsed.id };
}

function removeScene(itemId, { dataDir, env = process.env, fs: io = fs } = {}) {
  const dir = sessionScenes.scenesDir(env, dataDir);
  const ledger = readPlazaLedger(dataDir, io);
  const rec = ledger.scenes && ledger.scenes[itemId];
  if (!rec || !dir) return { ok: true, id: itemId, kind: 'scene', removed: false };
  const dest = path.resolve(String(rec.file || ''));
  if (!samePath(path.dirname(dest), dir) || !PLAZA_SCENE_NAME_RE.test(path.basename(dest))) {
    throw new Error('场景台账路径异常，未删除');
  }
  const chainErr = skillInstaller.targetChainProblem(io, dir, '');
  if (chainErr) throw new Error(`场景目录路径包含链接（${chainErr}），未删除`);
  if (lstatSafe(io, dest)) {
    const destErr = skillInstaller.targetChainProblem(io, dir, dest);
    if (destErr) throw new Error(`目标场景文件异常（${destErr}），未删除`);
    const parsed = readSceneParsed(io, dest);
    if (!parsed || parsed.plaza_id !== itemId) {
      throw new Error('场景文件已被手动修改为非广场来源，未删除');
    }
    io.rmSync(dest, { force: true });
  }
  if (rec.sceneId && sessionScenes.getDefaultScene(dataDir) === rec.sceneId) {
    try { sessionScenes.setDefaultScene(dataDir, sessionScenes.DEFAULT_SCENE, { env }); } catch {}
  }
  delete ledger.scenes[itemId];
  writePlazaLedger(dataDir, ledger, io);
  return { ok: true, id: itemId, kind: 'scene', removed: true };
}

// ---------- 4. 统一安装状态检测 + 套装编排 ----------
function getInstalledState({ catalog = [], dataDir, homeDir = os.homedir(), codeagentDir = null, hubRulesStore = null, env = process.env, fs: io = fs } = {}) {
  const skillLedger = skillInstaller.readLedger(dataDir, { strict: false, fs: io });
  const plazaLedger = readPlazaLedger(dataDir, io);
  let mineText = '';
  try { mineText = hubRulesStore ? String(hubRulesStore.snapshot()?.mine?.text || '') : ''; } catch { mineText = ''; }
  const scenesBase = sessionScenes.scenesDir(env, dataDir);
  const installed = {};

  for (const item of catalog) {
    if (item.kind === 'skill') {
      const rec = skillLedger[item.id];
      const liveTargets = rec && rec.source === PLAZA_MARK
        ? (rec.targets || []).filter(t => {
            const origin = readPlazaOrigin(t.dir, io);
            return origin && origin.id === item.id;
          })
        : [];
      if (liveTargets.length) {
        installed[item.id] = {
          installed: true,
          targets: liveTargets.map(t => t.target),
          version: rec.version || '',
        };
      }
    } else if (item.kind === 'rule') {
      if (hasRuleBlock(mineText, item.id)) {
        installed[item.id] = { installed: true };
      }
    } else if (item.kind === 'scene') {
      const rec = plazaLedger.scenes && plazaLedger.scenes[item.id];
      if (rec && rec.file && scenesBase && samePath(path.dirname(rec.file), scenesBase)) {
        const parsed = readSceneParsed(io, rec.file);
        if (parsed && parsed.plaza_id === item.id) {
          installed[item.id] = { installed: true, sceneId: parsed.id };
        }
      }
    }
  }

  for (const item of catalog) {
    if (item.kind === 'bundle' && Array.isArray(item.items) && item.items.length) {
      const doneCount = item.items.filter(id => installed[id]?.installed).length;
      if (doneCount > 0) {
        installed[item.id] = {
          installed: doneCount === item.items.length,
          partial: doneCount > 0 && doneCount < item.items.length,
          doneCount,
          totalCount: item.items.length,
        };
      }
    }
  }
  return installed;
}

async function installItem(item, catalog, opts = {}) {
  opts.task?.progress('等待写入精选内容', 30);
  return serializeWrite(opts.dataDir, () => {
    opts.task?.begin('正在写入精选内容和安装记录', 15);
    if (item.kind === 'skill') return installSkill(item, opts);
    if (item.kind === 'rule') return installRule(item, opts);
    if (item.kind === 'scene') return installScene(item, opts);
    if (item.kind === 'bundle') {
      const byId = new Map(catalog.map(i => [i.id, i]));
      const results = [];
      let anySkill = false;
      for (const memberId of item.items || []) {
        const sub = byId.get(memberId);
        if (!sub) continue;
        try {
          if (sub.kind === 'skill') { results.push(installSkill(sub, opts)); anySkill = true; }
          else if (sub.kind === 'rule') results.push(installRule(sub, opts));
          else if (sub.kind === 'scene') results.push(installScene(sub, opts));
        } catch (err) {
          results.push({ ok: false, id: sub.id, kind: sub.kind, error: err.message });
        }
      }
      const failed = results.filter(r => !r.ok);
      if (failed.length === results.length && failed.length > 0) {
        throw new Error(failed.map(f => f.error).join('；'));
      }
      return { ok: true, id: item.id, kind: 'bundle', anySkill, results, failed };
    }
    throw new Error('不支持的条目类型');
  });
}

async function removeItem(item, catalog, opts = {}) {
  return serializeWrite(opts.dataDir, () => {
    if (item.kind === 'skill') return removeSkill(item.id, opts);
    if (item.kind === 'rule') return removeRule(item.id, opts);
    if (item.kind === 'scene') return removeScene(item.id, opts);
    if (item.kind === 'bundle') {
      const byId = new Map(catalog.map(i => [i.id, i]));
      const results = [];
      let anySkill = false;
      for (const memberId of item.items || []) {
        const sub = byId.get(memberId);
        if (!sub) continue;
        try {
          if (sub.kind === 'skill') { results.push(removeSkill(sub.id, opts)); anySkill = true; }
          else if (sub.kind === 'rule') results.push(removeRule(sub.id, opts));
          else if (sub.kind === 'scene') results.push(removeScene(sub.id, opts));
        } catch (err) {
          results.push({ ok: false, id: sub.id, kind: sub.kind, error: err.message });
        }
      }
      const failed = results.filter(r => !r.ok);
      if (failed.length === results.length && failed.length > 0) {
        throw new Error(failed.map(f => f.error).join('；'));
      }
      return { ok: true, id: item.id, kind: 'bundle', anySkill, results, failed };
    }
    throw new Error('不支持的条目类型');
  });
}

/** 供技能广场调用：读取共享台账中由社区广场安装的 Skill 清单，并校验磁盘标记仍存在。 */
function listInstalledPlazaSkills({ dataDir, fs: io = fs } = {}) {
  const ledger = skillInstaller.readLedger(dataDir, { strict: false, fs: io });
  const items = [];
  const ledgerDirs = [];
  for (const [id, entry] of Object.entries(ledger)) {
    if (!entry || entry.source !== PLAZA_MARK) continue;
    const live = (entry.targets || []).filter(t => {
      const origin = readPlazaOrigin(t.dir, io);
      return origin && origin.id === id;
    });
    if (!live.length) continue;
    const dirName = entry.dirName || path.basename(live[0].dir);
    ledgerDirs.push(dirName);
    items.push({
      id,
      source: 'community',
      name: dirName,
      displayName: entry.title || dirName,
      description: entry.summary || '',
      category: entry.category === 'debug' || entry.category === 'review' ? 'dev' : 'other',
      use: 'installed',
      companyOnly: false,
      deps: [],
      installedIn: [...new Set(live.map(t => t.target))],
      version: entry.version || undefined,
      path: live[0].dir,
    });
  }
  return { items, ledgerDirs };
}

module.exports = {
  PLAZA_MARK,
  PLAZA_SKILL_PREFIX,
  PLAZA_SKILL_NAME_RE,
  PLAZA_SCENE_NAME_RE,
  skillDirName,
  sceneFileName,
  readPlazaOrigin,
  resolveSkillTargets,
  installSkill,
  removeSkill,
  installRule,
  removeRule,
  hasRuleBlock,
  installScene,
  removeScene,
  getInstalledState,
  installItem,
  removeItem,
  listInstalledPlazaSkills,
};
