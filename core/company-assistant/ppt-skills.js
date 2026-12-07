'use strict';
// PPT Skill 自动发现与本地导入引擎（v3.7）：
// 1) 复用 AI Hub 现有技能目录规范（~/.cac/skills、~/.claude/skills、~/.agents/skills、~/.codex/skills 等）自动识别本机已装 SKILL.md；
// 2) 只支持导入标准 SKILL.md 文件到受控目录 imported-skills/（拒绝普通 README.md、文件夹或压缩包）；
// 3) 区分「写作/规范型」与「含脚本/模板型」（均按规范正文注入做页/出 3 版/追改，界面如实标注能力类型）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_SKILL_MD_BYTES = 2 * 1024 * 1024;
const MAX_PROMPT_CHARS = 6000;
const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.DS_Store']);

const DEFAULT_PPT_SKILL = Object.freeze({
  id: 'default',
  name: '默认（不使用 Skill）',
  badge: '默认',
  desc: '直接按所选框架和你的内容描述生成，不附加额外 Skill 规范',
  source: 'default',
  sourceLabel: '默认',
  mode: 'guide',
  builtin: true,
  removable: false,
  content: '',
});

const PPT_MATCH_RE = /\b(pptx?|slides?|slide[-_\s]?deck|keynote|beamer|powerpoint|presentation)\b|幻灯片|演示文稿|做页|汇报页|述职|答辩|ppt/i;

function cleanLine(s, max = 140) {
  return String(s ?? '').replace(/[\r\n\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function stripMarkup(s) {
  return String(s ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^[-*>•·\s]+/, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseTags(raw) {
  if (!raw) return [];
  const inner = String(raw).trim().replace(/^\[/, '').replace(/\]$/, '');
  return inner
    .split(/[,，、\s]+/)
    .map(x => x.trim().replace(/^['"]|['"]$/g, '').toLowerCase())
    .filter(Boolean);
}

// 解析标准 SKILL.md（兼容无 YAML frontmatter 的普通 Markdown 规范文档）
function parseSkillMarkdown(raw, fallbackName = 'PPT 技能') {
  const text = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  let name = '';
  let desc = '';
  let tags = [];
  let body = text.trim();

  const fm = text.match(/^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/);
  if (fm) {
    const head = fm[1];
    const field = key => {
      const m = head.match(new RegExp('^' + key + ':\\s*([^\\n]*)(?:\\n((?:[ \\t]+[^\\n]*\\n?)*))?', 'm'));
      if (!m) return '';
      return (/^[>|][+-]?$/.test(m[1].trim()) ? m[2] || '' : m[1]).trim().replace(/^(['"])([\s\S]*)\1$/, '$2').replace(/\s+/g, ' ');
    };
    name = cleanLine(stripMarkup(field('name')), 48);
    desc = cleanLine(stripMarkup(field('description')), 160);
    tags = parseTags(field('tags') || field('keywords') || field('category'));
    body = text.slice(fm[0].length).trim();
  }

  if (!name) {
    const h1 = body.match(/^#\s+(.+)$/m);
    name = cleanLine(h1 ? stripMarkup(h1[1]) : fallbackName, 48) || cleanLine(fallbackName, 48) || 'PPT 技能';
  }
  if (!desc) {
    let inCode = false;
    let picked = '';
    for (const rawLine of body.split('\n')) {
      const trimmed = rawLine.trim();
      if (trimmed.startsWith('```')) { inCode = !inCode; continue; }
      if (inCode || !trimmed || trimmed.startsWith('#') || /^[-*_]{3,}$/.test(trimmed)) continue;
      const plainText = stripMarkup(trimmed);
      if (plainText && !/^https?:\/\//i.test(plainText)) { picked = plainText; break; }
    }
    desc = cleanLine(picked || '已加载的 PPT 规范技能', 140);
  }
  const content = body.slice(0, MAX_PROMPT_CHARS);
  return { name, desc, tags, content };
}

// 检查技能目录是否自带脚本或母版模板文件（用于准确标识「写作规范」vs「含脚本/模板」）
function inspectSkillDir(dirPath) {
  const assets = [];
  let hasScripts = false;
  let hasTemplates = false;
  try {
    const walk = (cur, depth) => {
      if (depth > 2 || assets.length >= 20) return;
      let list = [];
      try { list = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
      for (const ent of list) {
        if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name) || ent.isSymbolicLink()) continue;
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) {
          if (/^scripts?$/i.test(ent.name)) hasScripts = true;
          if (/^templates?|assets?$/i.test(ent.name)) hasTemplates = true;
          walk(full, depth + 1);
        } else if (ent.isFile()) {
          if (/\.(py|js|mjs|cjs|ts|ps1|sh)$/i.test(ent.name)) {
            hasScripts = true;
            assets.push(path.relative(dirPath, full).replace(/\\/g, '/'));
          } else if (/\.(pptx|potx|html)$/i.test(ent.name)) {
            hasTemplates = true;
            assets.push(path.relative(dirPath, full).replace(/\\/g, '/'));
          }
        }
      }
    };
    walk(dirPath, 0);
  } catch { /* 忽略只读扫描错误 */ }
  const mode = (hasScripts || hasTemplates) ? 'generator' : 'guide';
  return { mode, hasScripts, hasTemplates, assets };
}

function isPptRelatedSkill({ name, desc, tags, dirName }) {
  const hay = [name, desc, dirName, ...(tags || [])].join(' ');
  return PPT_MATCH_RE.test(hay);
}

function safeSlug(raw, fallback = 'ppt-skill') {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/[^\p{L}\p{N}_.-]/gu, '')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 36)
    .replace(/^[-.]+|[-.]+$/g, '');
  return cleaned || fallback;
}

function skillRoots({ homeDir = os.homedir(), codeagentDir = '', importedDir = '', extraDirs = [] } = {}) {
  const out = [];
  if (importedDir) out.push({ source: 'imported', sourceLabel: '已导入', dir: importedDir, removable: true });
  const ca = codeagentDir || (homeDir ? path.join(homeDir, '.cac') : '');
  if (ca) out.push({ source: 'codeagent', sourceLabel: 'CodeAgent', dir: path.join(ca, 'skills'), removable: false });
  if (homeDir) {
    out.push({ source: 'claude', sourceLabel: 'Claude', dir: path.join(homeDir, '.claude', 'skills'), removable: false });
    out.push({ source: 'agents', sourceLabel: 'Codex · Agents', dir: path.join(homeDir, '.agents', 'skills'), removable: false });
    out.push({ source: 'codex', sourceLabel: 'Codex', dir: path.join(homeDir, '.codex', 'skills'), removable: false });
  }
  for (const ex of (Array.isArray(extraDirs) ? extraDirs : [])) {
    if (!ex) continue;
    if (typeof ex === 'string') out.push({ source: 'local', sourceLabel: '本机技能', dir: ex, removable: false });
    else if (ex.dir) out.push({ source: ex.source || 'local', sourceLabel: ex.sourceLabel || '本机技能', dir: ex.dir, removable: !!ex.removable });
  }
  return out;
}

function scanRootEntries(rootDir, { maxDepth = 1 } = {}) {
  const found = [];
  if (!rootDir || !fs.existsSync(rootDir)) return found;
  const walk = (cur, relPrefix, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const dir = path.join(cur, ent.name);
      const skillFile = path.join(dir, 'SKILL.md');
      if (fs.existsSync(skillFile)) {
        found.push({ dir, file: skillFile, dirName: ent.name, relSlug: relPrefix ? `${relPrefix}/${ent.name}` : ent.name });
      } else if (depth < maxDepth) {
        walk(dir, relPrefix ? `${relPrefix}/${ent.name}` : ent.name, depth + 1);
      }
    }
  };
  walk(rootDir, '', 0);
  return found;
}

// 扫描所有本机与已导入的技能，自动区分 PPT Skill 与其他本机技能
function discoverLocalSkills(opts = {}) {
  const roots = skillRoots(opts);
  const seenReal = new Set();
  const seenIds = new Set();
  const pptSkills = [];
  const otherSkills = [];
  const scannedDirs = [];

  for (const r of roots) {
    if (!r.dir) continue;
    if (r.source !== 'imported') scannedDirs.push({ source: r.source, label: r.sourceLabel, dir: r.dir, exists: fs.existsSync(r.dir) });
    for (const item of scanRootEntries(r.dir, { maxDepth: r.source === 'imported' ? 0 : 1 })) {
      let realFile = item.file;
      try {
        const st = fs.statSync(item.file);
        if (!st.isFile() || st.size <= 0 || st.size > MAX_SKILL_MD_BYTES) continue;
        realFile = fs.realpathSync(item.file);
      } catch { continue; }
      const realKey = realFile.toLowerCase();
      if (seenReal.has(realKey)) continue;
      seenReal.add(realKey);

      let raw;
      try { raw = fs.readFileSync(realFile, 'utf8'); } catch { continue; }
      const parsed = parseSkillMarkdown(raw, item.dirName);
      if (!parsed.content) continue;

      const meta = inspectSkillDir(item.dir);
      const slugHash = crypto.createHash('sha1').update(`${r.source}:${item.relSlug}`).digest('hex').slice(0, 8);
      const baseId = r.source === 'imported'
        ? `imp:${item.dirName}`
        : `local:${r.source}:${safeSlug(item.dirName, 'skill')}-${slugHash}`;
      if (seenIds.has(baseId)) continue;
      seenIds.add(baseId);

      const skill = {
        id: baseId,
        name: parsed.name,
        desc: parsed.desc,
        tags: parsed.tags,
        content: parsed.content,
        source: r.source,
        sourceLabel: r.sourceLabel,
        mode: meta.mode,
        modeLabel: meta.mode === 'generator' ? '含脚本/模板 · 一期按规范注入' : '写作规范',
        assets: meta.assets,
        dir: item.dir,
        file: item.file,
        builtin: false,
        removable: !!r.removable,
      };

      if (r.source === 'imported' || isPptRelatedSkill({ ...parsed, dirName: item.dirName })) {
        pptSkills.push(skill);
      } else {
        otherSkills.push(skill);
      }
    }
  }

  pptSkills.sort((a, b) => {
    if ((a.source === 'imported') !== (b.source === 'imported')) return a.source === 'imported' ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  otherSkills.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  return { pptSkills, otherSkills, scannedDirs };
}

function validateLocalPath(p, label = '路径') {
  if (typeof p !== 'string' || !p.trim()) throw new Error(`请选择有效的${label}`);
  if (!path.isAbsolute(p) || /^[/\\]{2}/.test(p)) throw new Error(`仅支持本机绝对路径的${label}，不支持网络共享路径`);
  const resolved = path.resolve(p);
  if (!fs.existsSync(resolved)) throw new Error(`找不到该${label}，可能已被移动或删除`);
  const lst = fs.lstatSync(resolved);
  if (lst.isSymbolicLink()) throw new Error(`不支持符号链接${label}`);
  const real = fs.realpathSync(resolved);
  if (/^[/\\]{2}/.test(real)) throw new Error(`不支持网络共享${label}`);
  return { real, stat: lst };
}

function uniqueDir(importedDir, baseSlug) {
  fs.mkdirSync(importedDir, { recursive: true });
  let cand = path.join(importedDir, baseSlug);
  for (let i = 2; fs.existsSync(cand); i++) {
    cand = path.join(importedDir, `${baseSlug}-${i}`);
  }
  return cand;
}

// 导入外部 PPT Skill：仅支持标准 SKILL.md 文件（拒绝 README.md、文件夹或压缩包）
function importSkillFromPath({ sourcePath, importedDir, name = '' } = {}) {
  if (!importedDir) throw new Error('缺少 PPT 技能存储目录');
  const { real, stat } = validateLocalPath(sourcePath, 'SKILL.md 文件');
  if (!stat.isFile() || path.basename(real).toLowerCase() !== 'skill.md') {
    throw new Error('仅支持导入 SKILL.md 文件（文件名须为 SKILL.md），不支持普通 README.md、文件夹或压缩包');
  }
  if (stat.size <= 0 || stat.size > MAX_SKILL_MD_BYTES) throw new Error('SKILL.md 为空或超过 2 MB 上限');
  const raw = fs.readFileSync(real, 'utf8');
  const parentName = path.basename(path.dirname(real));
  const parsed = parseSkillMarkdown(raw, name || parentName || 'PPT 技能');
  if (!parsed.content) throw new Error('SKILL.md 里没有可读的规范正文');
  const finalName = cleanLine(name, 48) || parsed.name;
  const slug = safeSlug(finalName, 'ppt-skill');
  const destDir = uniqueDir(importedDir, slug);
  fs.mkdirSync(destDir, { recursive: true });
  const hasFm = /^\uFEFF?---\s*\r?\n[\s\S]*?\r?\n---/.test(raw);
  const mdOut = hasFm
    ? raw
    : `---\nname: ${finalName}\ndescription: ${parsed.desc}\ntags: [ppt]\n---\n\n${raw.replace(/^\uFEFF/, '')}`;
  fs.writeFileSync(path.join(destDir, 'SKILL.md'), mdOut, 'utf8');
  const id = `imp:${path.basename(destDir)}`;
  return { ok: true, id, name: finalName, desc: parsed.desc, dir: destDir, mode: 'guide' };
}

function removeImportedSkill({ id, importedDir } = {}) {
  const m = /^imp:([^\\/]+)$/.exec(String(id || '').trim());
  if (!m) throw new Error('仅支持移除通过 PPT 做页导入的技能；本机已有技能请在原工具或技能广场管理');
  if (!importedDir || !fs.existsSync(importedDir)) throw new Error('找不到已导入的技能目录');
  const rootReal = fs.realpathSync(importedDir);
  const target = path.resolve(rootReal, m[1]);
  const rel = path.relative(rootReal, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new Error('技能编号无效');
  }
  if (!fs.existsSync(target)) throw new Error('找不到这条已导入的 PPT 技能');
  fs.rmSync(target, { recursive: true, force: true });
  return { ok: true, deleted: true, id };
}

module.exports = {
  DEFAULT_PPT_SKILL,
  parseSkillMarkdown,
  inspectSkillDir,
  isPptRelatedSkill,
  discoverLocalSkills,
  importSkillFromPath,
  removeImportedSkill,
};
