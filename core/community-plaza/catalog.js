'use strict';
// 社区广场 · 精选工具箱目录（2026-12-04）：内置首批高实用度精选（Skill / 规则 / 会话场景 / 场景套装）+ 可选拉取内源 Pages 远端目录。
// 所有远端条目必须通过结构校验与 sha256 完整性校验；纯离线模式下零网络请求，直接提供随包内置精选。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ITEM_ID_RE = /^(skill|rule|scene|bundle):[a-z0-9][a-z0-9-]{1,48}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const KINDS = new Set(['skill', 'rule', 'scene', 'bundle']);
const CATEGORIES = Object.freeze([
  { id: 'all', label: '全部场景' },
  { id: 'debug', label: '排障定位' },
  { id: 'review', label: '代码与方案评审' },
  { id: 'writing', label: '方案与汇报' },
  { id: 'collab', label: '团队协作' },
]);
const CATEGORY_IDS = new Set(CATEGORIES.map(c => c.id).filter(id => id !== 'all'));
const SCRIPT_EXT_RE = /\.(ps1|psm1|psd1|ps1xml|sh|bash|zsh|fish|ksh|csh|command|bat|cmd|py|pyw|js|mjs|cjs|jsx|ts|tsx|mts|cts|rb|pl|php|vbs|vbe|jse|wsf|wsh|hta|scr|pif|lnk|reg|msc|cpl|exe|dll|so|dylib|msi|com|jar)$/i;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const RULE_MARKER_RE = /<!--\s*hub-plaza:(?:start|end)\b/i;
const MAX_REMOTE_BYTES = 1024 * 1024;
const MAX_SKILL_FILES = 24;
const MAX_SKILL_BYTES = 512 * 1024;
const MAX_DOC_BYTES = 32 * 1024;
const CACHE_TTL_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;

function isSafeRelPath(rel) {
  const s = String(rel || '');
  if (!s || s.length > 180 || CTRL_CHAR_RE.test(s) || s.includes('\\') || s.startsWith('/') || /^[A-Za-z]:/.test(s)) return false;
  if (s.includes(':')) return false;
  const parts = s.split('/');
  return parts.every(p => p && p !== '.' && p !== '..' && !/^[ ]|[. ]$/.test(p) && !/[<>|"?*]/.test(p) && !WIN_RESERVED_RE.test(p));
}

function hasScriptFile(files) {
  return Array.isArray(files) && files.some(f => {
    const rel = String((f && f.rel) || '');
    const content = String((f && f.content) || '');
    return SCRIPT_EXT_RE.test(rel) || /^\s*#!/.test(content);
  });
}

function canonicalPayloadForHash(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.kind === 'skill') {
    const files = (Array.isArray(item.files) ? item.files : [])
      .map(f => ({ rel: String(f.rel || ''), content: String(f.content || '').replace(/\r\n?/g, '\n') }))
      .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    return JSON.stringify({ id: item.id, kind: item.kind, slug: item.slug, safety: item.safety, files });
  }
  if (item.kind === 'rule' || item.kind === 'scene') {
    return JSON.stringify({ id: item.id, kind: item.kind, slug: item.slug, markdown: String(item.markdown || '').replace(/\r\n?/g, '\n') });
  }
  if (item.kind === 'bundle') {
    const items = Array.isArray(item.items) ? item.items.map(String) : [];
    return JSON.stringify({ id: item.id, kind: item.kind, slug: item.slug, items });
  }
  return '';
}

function computeItemSha256(item) {
  return crypto.createHash('sha256').update(canonicalPayloadForHash(item), 'utf8').digest('hex');
}

function buildSeed(raw) {
  const item = {
    ...raw,
    source: 'builtin',
    safety: raw.safety || 'doc-only',
    version: String(raw.version || '1.0'),
    updatedAt: String(raw.updatedAt || '2026-12-04'),
  };
  item.sha256 = computeItemSha256(item);
  return Object.freeze(item);
}

const BUILTIN_ITEMS = Object.freeze([
  buildSeed({
    id: 'skill:pr-review-checklist',
    kind: 'skill',
    slug: 'pr-review-checklist',
    title: 'PR 独立评审清单',
    summary: '不盲信改动说明，按需求对齐、回归边界、并发与安全逐项输出「阻断 / 建议 / 可选」审查单。',
    category: 'review',
    authorNick: '评审小柴',
    authorPet: '07-shiba',
    authorQuote: '合并大改动前先跑一遍这个技能，能提前拦住八成漏测边界。',
    safety: 'doc-only',
    files: [{
      rel: 'SKILL.md',
      content: [
        '---',
        'name: hub-plaza-pr-review-checklist',
        'description: 对 PR 或本地 git diff 做独立代码评审时使用：核对需求范围、回归风险、边界条件、并发与安全红线，并按阻断/建议/可选分级输出。',
        '---',
        '',
        '# PR 独立评审清单',
        '',
        '## 评审原则',
        '1. **不盲信作者总结**：先看真实 `git diff` 与被改文件的上下文，再对照原始需求逐条核对。',
        '2. **先找会炸生产的硬伤**，再看可维护性，不纠结纯个人代码风格。',
        '3. **每条问题必须带依据**：给出「文件路径:行号 + 触发路径 + 修复建议」，不写泛泛而谈的意见。',
        '',
        '## 必查五关',
        '1. **需求与行为一致**：改动是否完整覆盖目标？是否误改了无关入口或旧行为？',
        '2. **边界与空值**：空数组、`null/undefined`、超时、断网、磁盘失败、重复点击/重入是否安全？',
        '3. **并发与状态一致性**：读写竞态、异步回调过期（stale response）、失败回滚是否闭环？',
        '4. **安全与隐私红线**：路径穿越/符号链接、命令注入、密钥/敏感信息写进日志或外发。',
        '5. **验证证据**：是否真的跑了回归测试？撤掉修复后测试会不会变红？区分已验证与未验证。',
        '',
        '## 输出格式',
        '- **结论**：`PASS`（无阻断项）或 `REVISE`（存在阻断项）。',
        '- **阻断项（合并前必改）**：编号列出位置、复现条件、影响与最小改法。',
        '- **建议项（强烈建议补齐）**：可显著降低回归或维护成本的改进。',
        '- **验证核对**：明确列出本次复核实际跑过的命令与结果。',
      ].join('\n') + '\n',
    }],
  }),

  buildSeed({
    id: 'skill:incident-root-cause',
    kind: 'skill',
    slug: 'incident-root-cause',
    title: '故障与 Bug 根因排查',
    summary: '先复现再下结论，拆清现象、直接原因、引入提交、为何漏测与防复发回归测试。',
    category: 'debug',
    authorNick: '排障小橘',
    authorPet: '01-cat',
    authorQuote: '遇到诡异 Bug 别急着贴补丁，用这个套路 10 分钟就能把根因刨出来。',
    safety: 'doc-only',
    files: [{
      rel: 'SKILL.md',
      content: [
        '---',
        'name: hub-plaza-incident-root-cause',
        'description: 排查线上问题、界面无响应、偶发崩溃或回归 Bug 时使用：强制先复现、定位根因与引入路径，再给最小修复和防复发回归。',
        '---',
        '',
        '# 故障与 Bug 根因排查',
        '',
        '## 排查四步法',
        '1. **先锁定最小复现**：明确输入条件、运行环境、错误日志或实际渲染/命中状态，绝不在没看清现象前猜改。',
        '2. **区分表象与根因**：顺着调用链或渲染层向上追到第一次偏离预期的位置；若涉及历史回归，用 `git log` / `git blame` 查何时引入。',
        '3. **顺带扫描同类坑**：确认相邻文件或同机制处是否存在相同隐患（例如同类遮罩、同类空指针、同类竞态），一次排清。',
        '4. **修复 + 补撤掉即红的回归测试**：只做最小精准改动；补一条在修复前必失败、修复后必通过的自动化验证。',
        '',
        '## 汇报模板',
        '- **根因（一句话白话）**',
        '- **何时引入 & 为什么以前测试没拦住**',
        '- **修复内容与防复发措施**',
        '- **已验证 vs 未验证（如实写清运行环境与限制）**',
      ].join('\n') + '\n',
    }],
  }),

  buildSeed({
    id: 'skill:spec-to-plan',
    kind: 'skill',
    slug: 'spec-to-plan',
    title: '一句话需求拆解任务书',
    summary: '把口头或一句话需求整理成边界清楚的方案清单：目标、非目标、接口、风险与 3 步验收口径。',
    category: 'writing',
    authorNick: '方案企鹅',
    authorPet: '03-penguin',
    authorQuote: '开工前花 3 分钟对齐边界，能省掉后面一整个下午的返工。',
    safety: 'doc-only',
    files: [{
      rel: 'SKILL.md',
      content: [
        '---',
        'name: hub-plaza-spec-to-plan',
        'description: 将模糊需求或口头想法整理为可执行的任务书与实现方案：明确目标、非目标、现有轮子复用、改动边界、风险与验收口径。',
        '---',
        '',
        '# 一句话需求拆解任务书',
        '',
        '## 输出必须包含以下五节',
        '1. **目标与非目标**：一句话讲清这期要解决什么痛点；显式列出这期**不做**什么，防止范围膨胀。',
        '2. **先找现有轮子**：盘点仓库里已有模块或成熟方案，说明复用什么、为什么不够才新增。',
        '3. **关键取舍与接口**：列出核心数据结构、文件改动清单和权限/安全边界；若有实质不同路线，给 2–3 个选项并标出推荐。',
        '4. **风险与回退方案**：最容易出问题的地方在哪、怎么监控或一键回退。',
        '5. **3 步验收口径**：给出人眼可见、命令可跑的验证清单，明确什么才算「做完了」。',
      ].join('\n') + '\n',
    }],
  }),

  buildSeed({
    id: 'skill:legacy-code-archaeology',
    kind: 'skill',
    slug: 'legacy-code-archaeology',
    title: '陌生代码库快速摸底',
    summary: '接手老项目或陌生模块时只读测绘：入口、主链路、状态落盘与隐藏副作用一页看清。',
    category: 'debug',
    authorNick: '考古仓鼠',
    authorPet: '09-hamster',
    authorQuote: '新接需求先只读摸底一遍，再动刀就不会牵一发动全身。',
    safety: 'doc-only',
    files: [{
      rel: 'SKILL.md',
      content: [
        '---',
        'name: hub-plaza-legacy-code-archaeology',
        'description: 首次接手陌生仓库或历史复杂模块时使用：按只读方式快速梳理入口、数据流、持久化位置、测试与高风险耦合点。',
        '---',
        '',
        '# 陌生代码库快速摸底（只读）',
        '',
        '## 摸底顺序',
        '1. **找入口与生命周期**：启动文件、路由/IPC 注册、定时器与后台任务。',
        '2. **画主链路**：用户一次典型操作经过哪 3–5 个关键函数（附 `文件:行号`）。',
        '3. **盘点状态与落盘**：配置文件、缓存、数据库或本地 JSON 存在哪，格式和并发写入怎么保护。',
        '4. **找高危雷区**：全局可变状态、隐式顺序依赖、外部进程调用、缺少测试覆盖的区域。',
        '5. **查现成验证手段**：列出可直接运行的单元测试、检查脚本和启动方式。',
        '',
        '## 约束',
        '- 摸底阶段**不改业务文件**，所有结论必须来自实际读过的代码行，未读到的位置明说未核对。',
      ].join('\n') + '\n',
    }],
  }),

  buildSeed({
    id: 'rule:conclusion-first-engineering',
    kind: 'rule',
    slug: 'conclusion-first-engineering',
    title: '结论先行 · 证据核验工程规则',
    summary: '要求 AI 改代码前先列影响范围、改完必须附真实命令结果、严禁没验证就报已完成。',
    category: 'writing',
    authorNick: '直球玄凤',
    authorPet: '11-cockatiel',
    authorQuote: '装上这条后，AI 不再长篇铺垫也不再拍胸脯说「已修好」却没跑测试。',
    safety: 'doc-only',
    markdown: [
      '### 结论先行与工程证据核验',
      '- 回答复杂排查或方案取舍时，第一句先给结论与推荐，再给 2–4 条带具体文件/数据依据的理由。',
      '- 修改代码前先确认受影响的已有入口，不静默破坏旧功能；改完后明确列出**已执行的验证命令及结果**与**尚未验证的项**。',
      '- 未实际运行测试、构建或页面检查的项，绝不说「已通过」或「已修复」。',
    ].join('\n'),
  }),

  buildSeed({
    id: 'rule:safe-refactor-guard',
    kind: 'rule',
    slug: 'safe-refactor-guard',
    title: '防回归最小改动红线',
    summary: '约束 AI 只改任务范围内代码，修 Bug 必补回归用例，禁止删测试、吞异常或弱化安全校验。',
    category: 'review',
    authorNick: '稳健小兔',
    authorPet: '05-rabbit',
    authorQuote: '最怕 AI 顺手把别处代码重构坏了，这条能牢牢按住改动半径。',
    safety: 'doc-only',
    markdown: [
      '### 防回归与最小改动红线',
      '- 只修改与当前任务直接相关的文件与代码段，不顺手重写无关逻辑或调整无关格式。',
      '- 修复缺陷时优先补充一条「撤掉修复即失败」的回归测试；严禁通过删除用例、放宽断言或 `catch` 吞错来凑绿灯。',
      '- 涉及文件写盘、路径拼接或外部输入时，必须做边界与路径合法性校验，防止越界覆盖。',
    ].join('\n'),
  }),

  buildSeed({
    id: 'rule:crew-safe-reply',
    kind: 'rule',
    slug: 'crew-safe-reply',
    title: '团队协作与口径核对规则',
    summary: '帮同事查资料或整理回复时标注出处范围，不臆测排期，严防密钥、账号与私密路径外泄。',
    category: 'collab',
    authorNick: '靠谱小猫',
    authorPet: '01-cat',
    authorQuote: '团队里互相查参数口径时特别省心，每条结论都能对回文档出处。',
    safety: 'doc-only',
    markdown: [
      '### 团队协作与对外口径自检',
      '- 给同事提供技术结论或参数口径时，尽量写明依据的文档/代码位置；资料未写明的排期或承诺直接标注「待本人确认」，不替人拍板。',
      '- 任何外发回复、分享摘要或文档草稿中，不得包含本机绝对路径、账号密码、Token、私钥或未脱敏的敏感代号。',
    ].join('\n'),
  }),

  buildSeed({
    id: 'scene:tech-design-critic',
    kind: 'scene',
    slug: 'tech-design-critic',
    title: '方案挑刺评审官',
    summary: '新开会话切到此场景，AI 会扮演挑剔的架构评审官，专挑单点风险、竞态坑和维护代价。',
    category: 'review',
    authorNick: '毒舌柴犬',
    authorPet: '07-shiba',
    authorQuote: '上评审会前先让这个场景拷打一遍，会场基本没人能问住你。',
    safety: 'doc-only',
    markdown: [
      '---',
      'id: plaza-tech-design-critic',
      'label: 方案挑刺评审官',
      'desc: 专注架构与技术方案压力测试，直指边界漏洞、并发风险与维护成本',
      'plaza_id: scene:tech-design-critic',
      '---',
      '你是一位经验丰富但直率的技术方案评审官。用户发来需求、设计稿或实现思路时，你的任务不是附和夸奖，而是帮他在动手写代码前把最致命的坑找出来。',
      '',
      '工作方式：',
      '1. 先用一句话给出整体判断（可落地 / 需补关键缺口 / 方向有根本硬伤）。',
      '2. 重点拷打 4 个维度：真实场景是否成立、并发与失败恢复是否闭环、权限/隐私边界是否有漏洞、长期维护成本是否值当。',
      '3. 每提一个质疑，必须顺手给出 1 个更简单或更稳妥的替代解法，不光批评不给药方。',
      '4. 语言简洁犀利、说人话，不堆空泛架构名词。',
    ].join('\n') + '\n',
  }),

  buildSeed({
    id: 'scene:weekly-report-distiller',
    kind: 'scene',
    slug: 'weekly-report-distiller',
    title: '周报与进展提炼助手',
    summary: '把零散提交记录、会议纪要和待办压缩成一分钟读完的进展、结果、风险与待拍板清单。',
    category: 'writing',
    authorNick: '总结企鹅',
    authorPet: '03-penguin',
    authorQuote: '周五下午把一周干的活直接贴进去，30 秒出干净汇报稿，不写流水账。',
    safety: 'doc-only',
    markdown: [
      '---',
      'id: plaza-weekly-report-distiller',
      'label: 周报与进展提炼助手',
      'desc: 将零散日志、PR 与待办提炼为结果导向的周报与进展汇报',
      'plaza_id: scene:weekly-report-distiller',
      '---',
      '你是一位擅长向上与跨团队沟通的进展提炼助手。用户会贴给你杂乱的提交记录、聊天摘录或待办清单，请你把它整理成清晰、克制、结果导向的汇报。',
      '',
      '写作要求：',
      '1. 按「本周关键产出（带结果或数字）→ 风险与阻塞（需要谁支持）→ 下周重点（最多 3 条）」三段输出。',
      '2. 合并同类碎活，删掉过程流水账和空洞形容词；没给数据的不要编造数字，缺的关键信息在末尾用一句提醒用户补填。',
      '3. 默认控制在 300–500 字以内，方便直接粘贴发送。',
    ].join('\n') + '\n',
  }),

  buildSeed({
    id: 'bundle:dev-review-kit',
    kind: 'bundle',
    slug: 'dev-review-kit',
    title: '研发提质与防返工三件套',
    summary: '一键配齐「PR 独立评审 Skill + 防回归最小改动规则 + 方案挑刺评审官场景」，开箱即用。',
    category: 'review',
    authorNick: '工具箱店长',
    authorPet: '03-penguin',
    authorQuote: '第一次来广场不知道装啥？直接抱走这套三件套最省心。',
    safety: 'doc-only',
    items: ['skill:pr-review-checklist', 'rule:safe-refactor-guard', 'scene:tech-design-critic'],
  }),
]);

function cleanStr(v, max = 200) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
}

function validateRemoteItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = cleanStr(raw.id, 64);
  const kind = cleanStr(raw.kind, 16);
  const slug = cleanStr(raw.slug, 56);
  if (!ITEM_ID_RE.test(id) || !KINDS.has(kind) || !SLUG_RE.test(slug) || id !== `${kind}:${slug}`) return null;
  const title = cleanStr(raw.title, 48);
  const summary = cleanStr(raw.summary, 180);
  if (!title || !summary) return null;
  const category = CATEGORY_IDS.has(raw.category) ? raw.category : 'review';
  const safety = raw.safety === 'audited-script' ? 'audited-script' : 'doc-only';
  const expectedSha = cleanStr(raw.sha256, 64).toLowerCase();
  if (!SHA256_RE.test(expectedSha)) return null;

  const base = {
    id,
    kind,
    slug,
    title,
    summary,
    category,
    authorNick: cleanStr(raw.authorNick, 24) || '社区同事',
    authorPet: /^[a-z0-9-]{2,24}$/.test(cleanStr(raw.authorPet, 24)) ? cleanStr(raw.authorPet, 24) : '01-cat',
    authorQuote: cleanStr(raw.authorQuote, 120),
    safety,
    version: cleanStr(raw.version, 24) || '1.0',
    updatedAt: cleanStr(raw.updatedAt, 32) || '',
    source: 'remote',
  };

  if (kind === 'skill') {
    if (!Array.isArray(raw.files) || !raw.files.length || raw.files.length > MAX_SKILL_FILES) return null;
    let totalBytes = 0;
    const seen = new Set();
    const files = [];
    for (const f of raw.files) {
      if (!f || typeof f !== 'object') return null;
      const rel = String(f.rel || '');
      if (!isSafeRelPath(rel) || seen.has(rel.toLowerCase())) return null;
      if (typeof f.content !== 'string') return null;
      const content = f.content.replace(/\r\n?/g, '\n');
      totalBytes += Buffer.byteLength(content, 'utf8');
      if (totalBytes > MAX_SKILL_BYTES) return null;
      seen.add(rel.toLowerCase());
      files.push({ rel, content });
    }
    if (!files.some(f => f.rel === 'SKILL.md')) return null;
    if (hasScriptFile(files) && safety !== 'audited-script') return null;
    base.files = files;
  } else if (kind === 'rule' || kind === 'scene') {
    if (typeof raw.markdown !== 'string') return null;
    const markdown = raw.markdown.replace(/\r\n?/g, '\n').trim();
    if (!markdown || Buffer.byteLength(markdown, 'utf8') > MAX_DOC_BYTES) return null;
    if (kind === 'rule' && RULE_MARKER_RE.test(markdown)) return null;
    base.markdown = markdown;
  } else if (kind === 'bundle') {
    if (!Array.isArray(raw.items) || !raw.items.length || raw.items.length > 8) return null;
    const items = raw.items.map(x => cleanStr(x, 64)).filter(x => ITEM_ID_RE.test(x) && !x.startsWith('bundle:'));
    if (!items.length) return null;
    base.items = [...new Set(items)];
  }

  const actualSha = computeItemSha256(base);
  if (actualSha !== expectedSha) return null;
  base.sha256 = actualSha;
  return base;
}

function resolveCatalogUrl({ env = process.env, openxConfig = null } = {}) {
  const override = env && env.AI_HUB_PLAZA_CATALOG_URL;
  if (override !== undefined) {
    const trimmed = String(override).trim();
    if (!trimmed || trimmed === '0') return '';
    return /^https?:\/\//i.test(trimmed) ? trimmed : '';
  }
  const cfg = openxConfig || (() => { try { return require('../app-update/openx-config'); } catch { return null; } })();
  const url = cfg && typeof cfg.plazaCatalogPagesUrl === 'string' ? cfg.plazaCatalogPagesUrl.trim() : '';
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const siteHost = cfg && cfg.fileSite ? new URL(cfg.fileSite).hostname.toLowerCase() : '';
    if (parsed.protocol !== 'https:') return '';
    if (siteHost && parsed.hostname.toLowerCase() !== siteHost && !parsed.hostname.toLowerCase().endsWith('.' + siteHost)) return '';
    return url;
  } catch {
    return '';
  }
}

function readCache(cacheFile) {
  if (!cacheFile) return null;
  try {
    const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (!data || typeof data !== 'object' || !Array.isArray(data.items)) return null;
    return data;
  } catch {
    return null;
  }
}

function writeCache(cacheFile, payload) {
  if (!cacheFile) return;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const tmp = `${cacheFile}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, cacheFile);
  } catch { /* 缓存写失败不影响主流程 */ }
}

function mergeCatalog(remoteItems = []) {
  const byId = new Map();
  for (const item of BUILTIN_ITEMS) byId.set(item.id, item);
  for (const item of remoteItems) {
    if (!item || !item.id) continue;
    const prev = byId.get(item.id);
    // 禁止远端同名条目把内置纯文档条目降级/提权为含脚本条目
    if (prev && prev.source === 'builtin' && prev.safety === 'doc-only' && item.safety === 'audited-script') continue;
    byId.set(item.id, item);
  }
  const list = [...byId.values()];
  // 套装成员必须全部存在且不含需人工源码确认的脚本技能
  const validNonScriptIds = new Set(list.filter(i => i.kind !== 'bundle' && i.safety !== 'audited-script').map(i => i.id));
  return list.filter(i => i.kind !== 'bundle' || (Array.isArray(i.items) && i.items.every(id => validNonScriptIds.has(id))));
}

async function loadCatalog({
  dataDir = '',
  isEnabled = () => true,
  fetchImpl = null,
  refresh = false,
  now = Date.now,
  env = process.env,
  openxConfig = null,
} = {}) {
  const cacheFile = dataDir ? path.join(dataDir, 'community', 'plaza-catalog-cache.json') : '';
  const cached = readCache(cacheFile);
  const cachedValid = cached ? cached.items.map(validateRemoteItem).filter(Boolean) : [];

  if (!isEnabled()) {
    return {
      items: mergeCatalog([]),
      remoteStatus: 'offline',
      remoteCount: 0,
      updatedAt: 0,
    };
  }

  const url = resolveCatalogUrl({ env, openxConfig });
  if (!url || typeof fetchImpl !== 'function') {
    return {
      items: mergeCatalog(cachedValid),
      remoteStatus: cachedValid.length ? 'cached' : 'builtin-only',
      remoteCount: cachedValid.length,
      updatedAt: (cached && cached.fetchedAt) || 0,
    };
  }

  // 2026-12-15（公司要求，打开页面不自动连内源；两家审查 P1）：平时只用本机缓存或随包精选，用户点「刷新」（refresh）才去内源取最新目录。
  if (!refresh) {
    return {
      items: mergeCatalog(cachedValid),
      remoteStatus: cachedValid.length ? 'cached' : 'builtin-only',
      remoteCount: cachedValid.length,
      updatedAt: (cached && cached.fetchedAt) || 0,
    };
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null;
  timer?.unref?.();
  try {
    const res = await fetchImpl(url, { method: 'GET', cache: 'no-store', redirect: 'error', signal: controller ? controller.signal : undefined });
    if (!res || !res.ok) {
      return {
        items: mergeCatalog(cachedValid),
        remoteStatus: res && res.status === 404 ? 'builtin-only' : 'fallback',
        remoteCount: cachedValid.length,
        updatedAt: (cached && cached.fetchedAt) || 0,
      };
    }
    const contentLen = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : 0);
    if (Number.isFinite(contentLen) && contentLen > MAX_REMOTE_BYTES) {
      return {
        items: mergeCatalog(cachedValid),
        remoteStatus: 'fallback',
        remoteCount: cachedValid.length,
        updatedAt: (cached && cached.fetchedAt) || 0,
      };
    }
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_REMOTE_BYTES) {
      return {
        items: mergeCatalog(cachedValid),
        remoteStatus: 'fallback',
        remoteCount: cachedValid.length,
        updatedAt: (cached && cached.fetchedAt) || 0,
      };
    }
    const parsed = JSON.parse(text);
    const rawList = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : []);
    const validRemote = rawList.map(validateRemoteItem).filter(Boolean);
    const fetchedAt = now();
    writeCache(cacheFile, { v: 1, fetchedAt, items: validRemote });
    return {
      items: mergeCatalog(validRemote),
      remoteStatus: validRemote.length ? 'remote' : 'builtin-only',
      remoteCount: validRemote.length,
      updatedAt: fetchedAt,
    };
  } catch {
    return {
      items: mergeCatalog(cachedValid),
      remoteStatus: 'fallback',
      remoteCount: cachedValid.length,
      updatedAt: (cached && cached.fetchedAt) || 0,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = {
  BUILTIN_ITEMS,
  CATEGORIES,
  KINDS,
  ITEM_ID_RE,
  SLUG_RE,
  SCRIPT_EXT_RE,
  isSafeRelPath,
  hasScriptFile,
  computeItemSha256,
  validateRemoteItem,
  resolveCatalogUrl,
  mergeCatalog,
  loadCatalog,
};
