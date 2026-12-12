'use strict';
// 团队来访作答过程（2026-12-08）：接待方从来访会话的记录里取出「这一问」的作答过程，按分身设定的可见档位裁剪后推给提问方；
// 提问方收到后同样按档位清洗一遍再显示、答完压缩存档。CodeAgent 是一段一段写记录的，所以过程按步、按段出现，不是逐字。
//   result   仅结果：不推过程
//   progress 进度：只有步骤名（思考中、读文件、执行命令…）和已写字数，不带路径、命令、正文
//   process  过程（缺省或非法旧值按这一档；新建分身默认完整后台，见 service.js 的 DEFAULT_VISITOR_VISIBILITY）：步骤带对象（文件只给文件名、命令截短、其中的完整路径换成末段）、思考摘要、边写边出的正文
//   full     完整后台：每一步工具调用的输入与结果、完整思考、正文（各自截上限）
const LEVELS = ['result', 'progress', 'process', 'full'];
const DEFAULT_LEVEL = 'process';
const LEVEL_LABEL = { result: '仅结果', progress: '进度', process: '过程', full: '完整后台' };
const normLevel = v => (LEVELS.includes(v) ? v : DEFAULT_LEVEL);
const MAX_STEPS = 60;
const MAX_BYTES = 60000;
const ARCHIVE_BYTES = 20000; // 答完存档上限（进 state.json）
// 各档上限：思考、对象、输入、结果、正文
const CAP = { process: { think: 300, target: 120 }, full: { think: 4000, target: 400, input: 2000, result: 3000 } };

const str = v => (v == null ? '' : typeof v === 'string' ? v : (() => { try { return JSON.stringify(v); } catch { return String(v); } })());
const clip = (v, n) => { const s = str(v); return s.length > n ? s.slice(0, n) + '…' : s; };
const bytes = o => Buffer.byteLength(JSON.stringify(o));
const baseName = p => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';
// 字符串里的完整路径（盘符路径、UNC 路径）只留末段，用于「过程」档。
const redactPaths = s => String(s || '').replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s'"`<>|]*/g, m => baseName(m.replace(/[\\/]+$/, '')) || '…');
const oneLine = s => String(s || '').replace(/\s+/g, ' ').trim();

// 工具名 → 人话动作（CodeAgent / Claude 与 Codex 的名字，大小写不敏感）
const ACT = {
  read: '读文件', grep: '搜索内容', glob: '查找文件', ls: '列目录', bash: '执行命令', powershell: '执行命令',
  write: '写文件', edit: '改文件', multiedit: '改文件', notebookedit: '改笔记本', notebookread: '读笔记本',
  webfetch: '打开网页', websearch: '联网搜索', task: '派子任务', agent: '派子任务', todowrite: '更新待办',
  commandexecution: '执行命令', filechange: '改文件', mcptoolcall: '调用插件工具', websearchcall: '联网搜索',
};
const actOf = name => ACT[String(name || '').toLowerCase()] || (/^mcp__/.test(String(name)) ? '调用插件工具' : '调用工具');
const PATH_KEYS = ['file_path', 'filePath', 'filepath', 'notebook_path', 'target_path', 'new_path', 'destination', 'path'];
// 这一步操作的对象：搜索优先给关键词，文件给路径，命令给命令行。
function targetOf(input) {
  if (!input || typeof input !== 'object') return { text: '', isPath: false };
  if (typeof input.pattern === 'string' && input.pattern) return { text: input.pattern, isPath: false };
  for (const k of PATH_KEYS) if (typeof input[k] === 'string' && input[k]) return { text: input[k], isPath: true };
  for (const list of [input.changes, input.locations]) {
    const first = Array.isArray(list) && list[0];
    if (first && typeof first.path === 'string') return { text: first.path, isPath: true };
  }
  for (const k of ['query', 'url', 'command', 'description', 'prompt']) if (typeof input[k] === 'string' && input[k]) return { text: input[k], isPath: false };
  return { text: '', isPath: false };
}
// 工具结果可能是字符串、内容块数组或对象（卡片解析放在 output，旧解析放在 result）。
function resultText(r) {
  if (r == null) return '';
  if (typeof r === 'string') return r;
  if (Array.isArray(r)) return r.map(b => (b && typeof b === 'object' ? (typeof b.text === 'string' ? b.text : b.type === 'image' ? '[图片]' : str(b)) : str(b))).join('\n');
  if (typeof r === 'object' && typeof r.text === 'string') return r.text;
  return str(r);
}
const END_STATUS = new Set(['completed', 'failed', 'error', 'unknown', 'done', 'cancelled', 'canceled']);
function toolState(c) {
  const out = c.result !== undefined ? c.result : c.output;
  const status = typeof c.status === 'string' ? c.status.toLowerCase() : '';
  const done = status ? END_STATUS.has(status) : (c.result !== undefined || (c.output !== undefined && c.output !== ''));
  return { out, done, err: !!c.isError || status === 'failed' || status === 'error' };
}

// 从解析好的会话回合里取出「这一问」的作答：找到带本问编号标记的那条用户提问，收集其后、到下一条用户消息之前的助手回合。
// 找不到本问（还没落盘、被挤出读取窗口）就什么都不给——宁可这一刻不显示，也不把别的提问或本机用户的对话带出去。
function extract(turns, needle) {
  const list = Array.isArray(turns) ? turns : [];
  const isUser = t => t && t.role === 'user';
  let i = -1;
  if (needle) { for (let k = list.length - 1; k >= 0; k--) if (isUser(list[k]) && String(list[k].text || '').includes(needle)) { i = k; break; } }
  if (i < 0) return { steps: [], text: '' };
  const steps = [];
  let text = '';
  for (const t of list.slice(i + 1)) {
    if (isUser(t)) break;
    if (!t || t.role !== 'assistant') continue;
    const thinks = Array.isArray(t.thinking) ? t.thinking : t.thinking ? [t.thinking] : [];
    for (const th of thinks) if (th) steps.push({ k: 'think', text: String(th) });
    for (const c of Array.isArray(t.toolCalls) ? t.toolCalls : []) {
      if (!c) continue;
      const st = toolState(c);
      steps.push({ k: 'tool', name: String(c.name || ''), input: c.input, result: st.out, err: st.err, done: st.done });
    }
    if (t.text) text = text ? `${text}\n\n${t.text}` : String(t.text);
  }
  return { steps, text };
}

// 按档位裁剪一步（接待方发出前、提问方收到后都走这里，两边口径一致）。
function shapeStep(s, level) {
  if (!s || typeof s !== 'object') return null;
  if (s.k === 'think') return level === 'progress' ? { k: 'think' } : { k: 'think', ...(s.text ? { text: clip(level === 'full' ? s.text : oneLine(redactPaths(s.text)), CAP[level].think) } : {}) };
  if (s.k !== 'tool') return null;
  const o = { k: 'tool', act: clip(s.act || actOf(s.name), 20), done: !!s.done, err: !!s.err };
  if (level === 'progress') return o;
  if (s.name) o.name = clip(s.name, 60);
  const raw = s.target !== undefined ? { text: String(s.target || ''), isPath: false } : targetOf(s.input);
  if (raw.text) o.target = level === 'full' ? clip(raw.text, CAP.full.target) : clip(raw.isPath ? baseName(raw.text) : oneLine(redactPaths(raw.text)), raw.isPath ? CAP.process.target : 80);
  if (level === 'full') {
    const input = typeof s.input === 'string' ? s.input : s.input !== undefined ? str(s.input) : '';
    const result = typeof s.result === 'string' ? s.result : resultText(s.result);
    if (input) o.input = clip(input, CAP.full.input);
    if (result) o.result = clip(result, CAP.full.result);
  }
  return o;
}
// 超上限：先丢最早的步骤，再逐步缩短每步的输入、结果和正文，直到守住上限。
function fit(out, limit) {
  // 正文自己就占了一半以上：先缩正文，别为它把步骤删光。
  if (out.text && Buffer.byteLength(out.text) > limit / 2) out.text = clip(out.text, Math.floor(limit / 6));
  while (bytes(out) > limit && out.steps.length > 1) out.steps.splice(0, Math.ceil(out.steps.length / 4));
  for (const n of [800, 300, 100]) {
    if (bytes(out) <= limit) break;
    out.steps = out.steps.map(s => ({ ...s, ...(s.input ? { input: clip(s.input, n) } : {}), ...(s.result ? { result: clip(s.result, n) } : {}), ...(s.text ? { text: clip(s.text, n) } : {}) }));
  }
  for (const n of [8000, 2000, 500]) { if (bytes(out) <= limit || !out.text) break; out.text = clip(out.text, n); }
  return out;
}

// 接待方发出前：按档位裁剪。返回 null 表示这一档不推过程。
function shape(raw, level) {
  level = normLevel(level);
  if (level === 'result' || !raw) return null;
  const steps = (raw.steps || []).slice(-MAX_STEPS).map(s => shapeStep(s, level)).filter(Boolean);
  const text = String(raw.text || '');
  return fit({ level, steps, textLen: text.length, text: level === 'progress' ? '' : clip(text, 20000) }, MAX_BYTES);
}

// 提问方收到后：只认已知字段，按对方声明的档位再裁一遍（越档字段丢掉、上限照本档），「仅结果」档不收。
function sanitize(p) {
  if (!p || typeof p !== 'object' || !LEVELS.includes(p.level) || p.level === 'result') return null;
  const level = p.level;
  const steps = (Array.isArray(p.steps) ? p.steps : []).slice(-MAX_STEPS).map(s => {
    if (!s || typeof s !== 'object') return null;
    const clean = { k: s.k, act: typeof s.act === 'string' ? s.act : '', done: !!s.done, err: !!s.err };
    if (typeof s.text === 'string') clean.text = s.text;
    if (typeof s.name === 'string') clean.name = s.name;
    if (typeof s.target === 'string') clean.target = s.target;
    if (typeof s.input === 'string') clean.input = s.input;
    if (typeof s.result === 'string') clean.result = s.result;
    return shapeStep(clean, level);
  }).filter(Boolean);
  const seq = Number(p.seq);
  return fit({ level, seq: Number.isFinite(seq) ? seq : 0, steps, textLen: Math.max(0, Number(p.textLen) || 0),
    text: level === 'progress' ? '' : clip(typeof p.text === 'string' ? p.text : '', 20000) }, MAX_BYTES);
}

// 答完存档：留步骤，正文已在回复里不重复存；守住约 20 KB。
function compact(p) {
  if (!p || !Array.isArray(p.steps) || !p.steps.length) return null;
  const out = { level: p.level, steps: p.steps.map(s => ({ ...s, ...(s.text ? { text: clip(s.text, 800) } : {}), ...(s.result ? { result: clip(s.result, 800) } : {}), ...(s.input ? { input: clip(s.input, 600) } : {}) })) };
  return fit(out, ARCHIVE_BYTES);
}

module.exports = { LEVELS, DEFAULT_LEVEL, LEVEL_LABEL, normLevel, extract, shape, sanitize, compact, actOf, resultText, redactPaths, MAX_BYTES, ARCHIVE_BYTES };
