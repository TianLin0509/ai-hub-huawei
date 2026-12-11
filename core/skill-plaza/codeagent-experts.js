'use strict';
// CodeAgent 专家（B15，2026-12-11）：CodeAgent CLI 自带的「专家」（预设角色）是本机文件 ~/.cac/agents/*.md，
// 收进左栏「技能」页：在 CodeAgent 里本来就能用；也能一键装到 Claude（写成子 Agent）和 Codex 等（转成一个技能）。
// 接口与 CodeAgent 桌面版对比线（2c758833）对齐，事实来源：12-11 黄区 CodeAgent 只读实测——
//   - 专家本体：~/.cac/agents/*.md，共 11 个；专家正文会引用 ~/.cac/skills/ 下的内置技能目录；
//   - ~/.cac/.builtin-experts-manifest.json：{ pluginVersion, entries: { "agents/x.md": "…", "skills/…": "…" } }，
//     只用来判断某个专家是不是 CLI 自带（builtin），不当专家清单的唯一来源；
//   - 文件内部格式还没取到样例，按 Claude Code 子 Agent 格式宽容解析：frontmatter 可缺；name 缺用文件名；
//     description 缺取正文第一段；解析失败的单条跳过并记原因，不影响其他条。
// 底线：运行时只读本机 ~/.cac，不把专家内容打包进 HUB-H；装到别家只写同一台电脑上的目录，同名不覆盖。
const fsDefault = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const MAX_FILES = 200;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_SKILL_COPY_BYTES = 20 * 1024 * 1024;
// 已知 11 个专家的中文名（界面上给人看的标题；英文原名留作小字）
const TITLES = Object.freeze({
  'architecture-diagram': '架构图专家',
  'code-refactor': '代码重构专家',
  codecheck: '代码检查专家',
  'coding-engineer': '编码工程师',
  'data-analyst': '数据分析师',
  'presentation-expert': '演示文稿专家',
  'security-audit': '安全审计专家',
  'skill-engineer': '技能工程师',
  'tech-design': '技术方案设计专家',
  'web-developer': '网页开发专家',
  'workbench-builder': '工作台搭建专家',
});

const cacDirOf = ({ homeDir = os.homedir(), codeagentDir = '' } = {}) => codeagentDir || path.join(homeDir, '.cac');
const exists = (fs, p) => { try { return fs.existsSync(p); } catch { return false; } };
const unquote = v => { const t = String(v || '').trim(); return /^(['"]).*\1$/.test(t) ? t.slice(1, -1) : t; };

/** 宽容解析：有 frontmatter 就取 name/description（只认单行 key: value 与 | > 多行块），没有就整篇当正文。 */
function parseExpertFile(text, fileBase) {
  const src = String(text || '').replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const fm = {};
  let body = src;
  const m = src.match(/^---\n([\s\S]*?)\n---\n?/);
  if (m) {
    body = src.slice(m[0].length);
    const lines = m[1].split('\n');
    for (let i = 0; i < lines.length; i++) {
      const kv = lines[i].match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
      if (!kv) continue;
      let value = kv[2];
      if (/^[|>][+-]?\s*$/.test(value)) { // 多行块
        const block = [];
        while (i + 1 < lines.length && /^(\s+|$)/.test(lines[i + 1]) && !/^[A-Za-z_][\w-]*\s*:/.test(lines[i + 1])) block.push(lines[++i].trim());
        value = block.join(value.startsWith('>') ? ' ' : '\n').trim();
      }
      fm[kv[1].toLowerCase()] = unquote(value);
    }
  }
  const firstPara = body.split(/\n\s*\n/).map(p => p.replace(/^#+\s*/gm, '').trim()).find(p => p && !/^[-=*_`]{3,}$/.test(p)) || '';
  const id = String(fileBase || fm.name || '').trim();
  if (!id) throw new Error('没有名字');
  return {
    id,
    name: String(fm.name || id).trim(),
    description: String(fm.description || firstPara).replace(/\s+/g, ' ').trim().slice(0, 300),
    body: body.trim(),
    frontmatter: fm,
  };
}

function manifestEntries(fs, cac) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(cac, '.builtin-experts-manifest.json'), 'utf8'));
    return new Set(Object.keys((j && j.entries) || {}).map(k => k.replace(/\\/g, '/')));
  } catch { return null; }
}

function skillDirs(fs, cac) {
  try { return fs.readdirSync(path.join(cac, 'skills'), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); }
  catch { return []; }
}

/** 正文里按名字字面引用到的内置技能目录（长名优先，避免 data 命中 data-analysis 之外的误配）。 */
function referencedSkills(body, names) {
  const text = String(body || '');
  return names.filter(n => n.length >= 3 && new RegExp(`(^|[^\\w-])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\w-]|$)`).test(text)).sort();
}

// 专家名（= 文件名）：字母数字开头，只许字母数字 . _ -，不以点结尾，不是 Windows 保留名；扫描与读取同一规则。
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
function badId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][\w.-]{0,99}$/.test(id)) return '名字只能用字母、数字、点、下划线和短横线';
  if (id.endsWith('.')) return '名字不能以点结尾';
  if (RESERVED.test(id)) return '名字是 Windows 保留名';
  return '';
}
const lexists = (fs, p) => { try { fs.lstatSync(p); return true; } catch { return false; } }; // 悬空链接也算「已有」
/** 读一个专家文件：不能是链接，不超过 256 KB。 */
function readExpertFile(fs, full) {
  const st = fs.lstatSync(full);
  if (st.isSymbolicLink()) throw new Error('是链接文件，不跟随');
  if (!st.isFile()) throw new Error('不是普通文件');
  if (st.size > MAX_FILE_BYTES) throw new Error('文件超过 256 KB');
  return fs.readFileSync(full, 'utf8');
}

/**
 * 列出本机 CodeAgent 的专家。
 * @returns {Promise<{ items:Array<{id,name,displayName,description,path,builtin,skills,installedIn}>, skipped:Array<{file,reason}>, reason?:string, error?:string }>}
 */
async function listCodeAgentExperts({ homeDir = os.homedir(), codeagentDir = '', targets = null, fs = fsDefault } = {}) {
  const cac = cacDirOf({ homeDir, codeagentDir });
  if (!exists(fs, cac)) return { items: [], skipped: [], reason: '这台电脑没装 CodeAgent（没找到 ~/.cac）' };
  const agentsDir = path.join(cac, 'agents');
  if (!exists(fs, agentsDir)) return { items: [], skipped: [], reason: '这台电脑的 CodeAgent 里没有专家（没找到 ~/.cac/agents）' };
  const entries = manifestEntries(fs, cac);
  const names = skillDirs(fs, cac);
  let files = [];
  try { files = fs.readdirSync(agentsDir, { withFileTypes: true }).filter(d => d.isFile() && /\.md$/i.test(d.name)).map(d => d.name).sort().slice(0, MAX_FILES); }
  catch (error) { return { items: [], skipped: [], reason: '', error: '读不了 ~/.cac/agents：' + error.message }; }
  const items = [], skipped = [];
  for (const file of files) {
    const full = path.join(agentsDir, file);
    try {
      const id = file.replace(/\.md$/i, '');
      const bad = badId(id);
      if (bad) throw new Error(bad);
      const e = parseExpertFile(readExpertFile(fs, full), id);
      items.push({
        id: e.id, name: e.name, displayName: TITLES[e.id] || e.name, description: e.description, path: full,
        builtin: entries ? entries.has(`agents/${file}`) : null,
        skills: referencedSkills(e.body, names),
        installedIn: installedIn(e.id, { homeDir, targets }, fs),
      });
    } catch (error) { skipped.push({ file, reason: error.message }); }
  }
  return { items, skipped, reason: items.length ? '' : '这台电脑的 CodeAgent 里没有可用的专家' };
}

/** 读一个专家全文（装到别家时用）。 */
async function readCodeAgentExpert(id, { homeDir = os.homedir(), codeagentDir = '', fs = fsDefault } = {}) {
  if (badId(id)) throw new Error('专家名字不对：' + badId(id));
  const cac = cacDirOf({ homeDir, codeagentDir });
  const full = path.join(cac, 'agents', id + '.md');
  if (!lexists(fs, full)) throw new Error('这台电脑的 CodeAgent 里没有这个专家，点「重新扫描」再看');
  const raw = readExpertFile(fs, full);
  const e = parseExpertFile(raw, id);
  return { ...e, displayName: TITLES[id] || e.name, raw, path: full, skills: referencedSkills(e.body, skillDirs(fs, cac)) };
}

// 装到各家后的位置：Claude 写成子 Agent；Codex · DSH · pi 等没有子 Agent 概念的，转成一个技能。
const claudeAgentFile = (id, homeDir) => path.join(homeDir, '.claude', 'agents', id + '.md');
const agentsSkillFile = (id, homeDir) => path.join(homeDir, '.agents', 'skills', id, 'SKILL.md');
function installedIn(id, { homeDir = os.homedir(), targets = null } = {}, fs = fsDefault) {
  const out = ['codeagent'];
  if (lexists(fs, claudeAgentFile(id, homeDir))) out.push('claude');
  // 别家按技能广场 targets 里的实际目录查（与安装时写入的位置一致）；没给 targets 时查 ~/.agents/skills
  const others = Array.isArray(targets) ? targets.filter(t => t && t.id !== 'codeagent' && t.id !== 'claude' && t.dir) : null;
  if (others) { for (const t of others) if (lexists(fs, path.join(t.dir, id, 'SKILL.md'))) out.push(t.id); }
  else if (lexists(fs, agentsSkillFile(id, homeDir))) out.push('agents');
  return out;
}

// 拷内置技能的上限：总量 20 MB、2000 个文件、8 层；不拷依赖目录与版本库，不跟随链接
const COPY_LIMIT = { bytes: MAX_SKILL_COPY_BYTES, files: 2000, depth: 8 };
const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', '__pycache__']);
/** 先列出要拷的文件并核上限（不写盘）；超限抛错。 */
function listCopy(fs, root) {
  const out = []; let bytes = 0;
  const walk = (dir, rel, depth) => {
    if (depth > COPY_LIMIT.depth) throw new Error(`目录超过 ${COPY_LIMIT.depth} 层`);
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.isSymbolicLink() || SKIP_DIRS.has(d.name)) continue;
      const p = path.join(dir, d.name), r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) { walk(p, r, depth + 1); continue; }
      if (!d.isFile()) continue;
      bytes += fs.lstatSync(p).size;
      out.push(r);
      if (out.length > COPY_LIMIT.files) throw new Error(`超过 ${COPY_LIMIT.files} 个文件`);
      if (bytes > COPY_LIMIT.bytes) throw new Error('超过 20 MB');
    }
  };
  walk(root, '', 0);
  return out;
}
const tmpName = dst => `${dst}.tmp-${process.pid}-${require('node:crypto').randomBytes(4).toString('hex')}`;
/** 写到同级临时目录，整体改名落位；失败删掉临时目录，不留半截。 */
function placeDir(fs, dst, fill) {
  const tmp = tmpName(dst);
  try {
    fs.mkdirSync(tmp); // 不加 recursive：同名临时目录已存在就失败，不复用别人的
    fill(tmp);
    fs.renameSync(tmp, dst);
  } catch (error) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 清不掉留着，下次不影响判重 */ }
    throw error;
  }
}
const yamlLine = v => JSON.stringify(String(v || '')); // 双引号转义，YAML 认
// Claude Code 子 Agent 认得的工具名；CodeAgent 专家的 tools 只在全是这些名字时保留，否则去掉（继承全部工具）
const CLAUDE_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'LS', 'Bash', 'BashOutput', 'KillShell', 'WebFetch', 'WebSearch',
  'NotebookEdit', 'NotebookRead', 'TodoWrite', 'Task', 'Agent', 'Skill']);
/**
 * 装到 Claude 的子 Agent 文件：保留 name、description；去掉 model（CodeAgent 的公司模型名 Claude 不认）；
 * tools 全是 Claude 标准工具名才保留；正文原样。（2c758833 审查必修）
 */
function claudeAgentText(e) {
  const lines = ['---', `name: ${yamlLine(e.id)}`, `description: ${yamlLine(e.description || e.displayName || e.id)}`];
  const tools = String(e.frontmatter && e.frontmatter.tools || '').replace(/^\[|\]$/g, '').split(/[,\s]+/).map(t => t.replace(/^['"]|['"]$/g, '')).filter(Boolean);
  if (tools.length && tools.every(t => CLAUDE_TOOLS.has(t))) lines.push(`tools: ${tools.join(', ')}`);
  lines.push('---', '', e.body, '');
  return lines.join('\n');
}
// 目标目录链上不能有链接/联接，真实路径要与字面一致（与技能广场导入同一把尺子）
const chainProblem = (fs, base, dest) => require('./installer').targetChainProblem(fs, base, dest);

/**
 * 把一个专家装到别家（同一台电脑上）。同名已存在就跳过、不覆盖；专家引用的内置技能一起拷过去（已有同名的跳过）。
 * @param {string} id 专家名（文件名，不带 .md）
 * @param {Array<{id:string,label:string,dir:string,present:boolean}>} targets 要装的几家（技能广场的 targets() 里挑）
 * @returns {Promise<{ installed:Array<{target,dir,note?}>, skipped:Array<{target,reason}> }>}
 */
async function installCodeAgentExpert(id, targets, { homeDir = os.homedir(), codeagentDir = '', fs = fsDefault } = {}) {
  const e = await readCodeAgentExpert(id, { homeDir, codeagentDir, fs });
  const cac = cacDirOf({ homeDir, codeagentDir });
  const installed = [], skipped = [];
  const copySkills = (skillsRoot, label) => {
    const notes = [];
    for (const n of e.skills) {
      const src = path.join(cac, 'skills', n), dst = path.join(skillsRoot, n);
      if (lexists(fs, dst)) continue;
      try {
        if (fs.lstatSync(src).isSymbolicLink()) { notes.push(`${n} 是链接，没拷`); continue; }
        const problem = chainProblem(fs, skillsRoot, dst);
        if (problem) { notes.push(`${n} 目标路径异常（${problem}），没拷`); continue; }
        const files = listCopy(fs, src);
        fs.mkdirSync(skillsRoot, { recursive: true });
        placeDir(fs, dst, tmp => {
          for (const r of files) {
            const to = path.join(tmp, ...r.split('/'));
            fs.mkdirSync(path.dirname(to), { recursive: true });
            fs.copyFileSync(path.join(src, ...r.split('/')), to, (fs.constants || fsDefault.constants).COPYFILE_EXCL);
          }
        });
      } catch (error) { notes.push(`${n} 没拷：${error.message}`); }
    }
    return notes.length ? `${label}：${notes.join('；')}` : '';
  };
  for (const t of targets || []) {
    if (!t || !t.present) { skipped.push({ target: t && t.id, reason: `本机没有检测到 ${(t && t.label) || '这一家'}` }); continue; }
    if (t.id === 'codeagent') { skipped.push({ target: 'codeagent', reason: 'CodeAgent 自带，不用装' }); continue; }
    try {
      if (t.id === 'claude') {
        const file = claudeAgentFile(id, homeDir);
        if (lexists(fs, file)) { skipped.push({ target: 'claude', reason: `Claude 里已有同名子 Agent「${id}」，没覆盖` }); continue; }
        const problem = chainProblem(fs, path.dirname(file), file);
        if (problem) { skipped.push({ target: 'claude', reason: `Claude 子 Agent 目录路径异常（${problem}），没写` }); continue; }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, claudeAgentText(e), { flag: 'wx' }); // 头部按 Claude 子 Agent 重写；wx：已存在就失败，不覆盖
        const note = copySkills(path.join(homeDir, '.claude', 'skills'), 'Claude');
        installed.push({ target: 'claude', dir: file, ...(note ? { note } : {}) });
      } else {
        const dir = path.join(t.dir, id);
        if (lexists(fs, dir)) { skipped.push({ target: t.id, reason: `${t.label} 里已有同名技能「${id}」，没覆盖` }); continue; }
        const problem = chainProblem(fs, t.dir, dir);
        if (problem) { skipped.push({ target: t.id, reason: `${t.label} 技能目录路径异常（${problem}），没写` }); continue; }
        fs.mkdirSync(t.dir, { recursive: true });
        placeDir(fs, dir, tmp => fs.writeFileSync(path.join(tmp, 'SKILL.md'), `---\nname: ${yamlLine(id)}\ndescription: ${yamlLine(e.description || e.displayName)}\n---\n\n${e.body}\n`, { flag: 'wx' }));
        const note = copySkills(t.dir, t.label);
        installed.push({ target: t.id, dir, ...(note ? { note } : {}) });
      }
    } catch (error) { skipped.push({ target: t.id, reason: error.message }); }
  }
  return { installed, skipped };
}

module.exports = { listCodeAgentExperts, readCodeAgentExpert, installCodeAgentExpert, parseExpertFile, referencedSkills, installedIn, badId, claudeAgentText, TITLES };
