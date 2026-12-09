'use strict';
// w3_search 双轨检索核心（2026-12-09）：
//   轨道 A：探测到本机装有员工助手 weclaw CLI 时，严格以参数数组 execFile(..., { windowsHide: true, shell: false })
//           调用 weclaw search internal-search / hw-terminology / faq search-wiki（超时 12s，失败自动回退轨道 B）；
//   轨道 B：未装 weclaw 或轨道 A 未命中时的通用保底主路，复用 w3 登录中心临时上下文（withPage + runInEdge），
//           在公司内网搜索站点同源直调官方只读检索接口（W3 unisearch / 术语代理 / 3MS searchAi / Wiki search），
//           返回统一清洗后的 { title, url, snippet, source, date } 列表供 Agent 紧接着调用 w3_read_page 深读正文。
// 底线：全部域名由 domain 参数动态拼装（零硬编码公司域名）；绝不返回人员隐私桶；全部输出经 policy 清洗过滤与脱敏。
const { execFile: defaultExecFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const policy = require('./policy');

const WECLAW_CLI_TIMEOUT_MS = 12 * 1000;
const WECLAW_MAX_BUFFER = 2 * 1024 * 1024;
const W3_UNISEARCH_APP_ID = 'S007019';
const W3_UNISEARCH_TENANT_ID = '686900d6-cc3e-11f0-bfad-02550c0b308d';
const MS3_SEARCH_TENANT_ID = '9df2d9f8-e02f-11ea-adac-fa163e2947cd';

const DOC_SOURCE_3MS = [
  'hw3ms_doclib', 'hw3ms_connect_group_forum', 'hw3ms_connect_group_ask',
  'hw3ms_connect_group_blog_mktg', 'hw3ms_connect_group_file_mktg',
  'hw3ms_connect_blog_mktg', 'hw3ms_connect_bbs_mktg', 'hw3ms_connect_ask_mktg',
  'hw3ms_connect_group_wiki_mktg', 'hw3ms_connect_wiki_mktg',
  'hw3ms_case_mktg', 'hw3ms_case_new_mktg', 'hw3ms_retrospect_services',
].join(',');

const DOC_SOURCE_ALL = [
  'w3_doc_w3', 'pdmc_doc', 'ilearning_isearch', 'internal_technical_standards',
  'threecloud', 'inner_source', 'his_documentation',
  'shanhai_w3_search', 'starry_sky_community', 'pbi_new_doc',
  DOC_SOURCE_3MS,
].join(',');

function buildTargets(domain) {
  const site = String(domain || '').trim().toLowerCase().replace(/\.$/, '');
  const reversed = site.split('.').reverse().join('.');
  return {
    domain: site,
    w3SearchPage: `https://w3.${site}/unisearch/index.html`,
    ms3SearchPage: `https://3ms.${site}/doc3ms/index.html#/`,
    wikiSearchPage: `https://wiki.${site}/space/my-domain?activeMenu=0`,
    aiUnisearchUrl: `https://ai.${site}/isp/unisearch/`,
    termFallbackUrl: `https://3ms.${site}/terminology/`,
    ms3AppId: `${reversed}.app_000000000340`,
  };
}

// ---- 轨道 A：weclaw CLI 探测与安全执行 ----

// Windows 上禁止无 shell 直接执行 .cmd/.bat（Node 安全加固会报 EINVAL，且经 cmd.exe 有注入风险）；
// 只接受原生可执行文件（.exe），非 Windows 接受无后缀可执行名。
function isSafeExecutable(binPath, platform = process.platform) {
  if (!binPath || typeof binPath !== 'string') return false;
  if (platform === 'win32') return /\.exe$/i.test(binPath.trim());
  return !/\.(?:cmd|bat|ps1|vbs)$/i.test(binPath.trim());
}

function findWeclawCli({ cliPath = '', env = process.env, exists = fs.existsSync, platform = process.platform, weclawInstall = null } = {}) {
  const ok = file => {
    try { return !!file && isSafeExecutable(file, platform) && exists(file); } catch { return false; }
  };
  if (cliPath) return ok(cliPath) ? cliPath : '';
  const names = platform === 'win32' ? ['weclaw.exe'] : ['weclaw'];
  const dirs = [];
  if (typeof weclawInstall === 'function') {
    const exe = safeStr(() => weclawInstall());
    if (exe) {
      const base = path.dirname(exe);
      dirs.push(base, path.join(base, 'bin'), path.join(base, 'cli'), path.join(base, 'resources'), path.join(base, 'resources', 'bin'));
    }
  }
  if (env.USERPROFILE) dirs.push(path.join(env.USERPROFILE, '.weclaw', 'bin'));
  if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, 'UniAssistant'), path.join(env.LOCALAPPDATA, 'UniAssistant', 'bin'), path.join(env.LOCALAPPDATA, 'Programs', 'UniAssistant'));
  if (env.ProgramFiles) dirs.push(path.join(env.ProgramFiles, 'UniAssistant'));
  if (env['ProgramFiles(x86)']) dirs.push(path.join(env['ProgramFiles(x86)'], 'UniAssistant'));
  const pathEnv = env.PATH || env.Path || '';
  for (const part of String(pathEnv).split(path.delimiter)) {
    const d = part.trim().replace(/^"|"$/g, '');
    if (d) dirs.push(d);
  }
  const seen = new Set();
  for (const dir of dirs) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (!dir || seen.has(key)) continue;
    seen.add(key);
    for (const name of names) {
      const full = path.join(dir, name);
      if (ok(full)) return full;
    }
  }
  return '';
}

// 构造严格参数数组：凡以 "-" 开头的检索词跳过 CLI（避免被下游解析成选项标志），自然回退轨道 B 的 JSON 请求。
function weclawCommandsForScope(scope, query) {
  const q = String(query || '').trim();
  if (!q || q.startsWith('-')) return [];
  if (scope === 'w3') return [{ source: 'w3', args: ['search', 'internal-search', '--search-text', q] }];
  if (scope === 'term') return [{ source: 'term', args: ['search', 'hw-terminology', '--search-text', q] }];
  if (scope === 'wiki') return [{ source: 'wiki', args: ['faq', 'search-wiki', '--search-text', q] }];
  if (scope === '3ms') return [{ source: '3ms', args: ['search', 'internal-search', '--search-text', q], hostPrefix: '3ms.' }];
  return [
    { source: 'w3', args: ['search', 'internal-search', '--search-text', q] },
    { source: 'term', args: ['search', 'hw-terminology', '--search-text', q] },
    { source: 'wiki', args: ['faq', 'search-wiki', '--search-text', q] },
  ];
}

function runWeclawCommand(bin, args, { timeoutMs = WECLAW_CLI_TIMEOUT_MS, execFile = defaultExecFile } = {}) {
  return new Promise(resolve => {
    try {
      execFile(bin, args, {
        windowsHide: true,
        shell: false,
        timeout: Math.max(1000, timeoutMs),
        maxBuffer: WECLAW_MAX_BUFFER,
        encoding: 'utf8',
      }, (error, stdout) => {
        if (error) return resolve({ ok: false, error: String(error.code || error.message || 'cli-failed').slice(0, 80) });
        resolve({ ok: true, stdout: String(stdout || '') });
      });
    } catch (error) {
      resolve({ ok: false, error: String(error?.message || error).slice(0, 80) });
    }
  });
}

function tryJson(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* 尝试提取首尾 JSON 块 */ }
  const firstObj = s.indexOf('{'), firstArr = s.indexOf('[');
  const start = firstObj >= 0 && firstArr >= 0 ? Math.min(firstObj, firstArr) : Math.max(firstObj, firstArr);
  if (start < 0) return null;
  const end = s[start] === '[' ? s.lastIndexOf(']') : s.lastIndexOf('}');
  if (end <= start) return null;
  try { return JSON.parse(s.slice(start, end + 1)); } catch { return null; }
}

function extractRecordsFromJson(payload, depth = 0) {
  if (!payload || depth > 4) return [];
  if (typeof payload === 'string') {
    const inner = tryJson(payload);
    return inner ? extractRecordsFromJson(inner, depth + 1) : [];
  }
  if (Array.isArray(payload)) return payload.filter(x => x && typeof x === 'object');
  if (typeof payload !== 'object') return [];
  for (const key of ['items', 'list', 'results', 'result', 'records', 'docs', 'search', 'data', 'answer', 'content']) {
    if (!(key in payload)) continue;
    const found = extractRecordsFromJson(payload[key], depth + 1);
    if (found.length) return found;
  }
  if (payload.title || payload.DOC_TITLE || payload.TITLE_CN || payload.TITLE_EN || payload.url || payload.DOC_URL) {
    return [payload];
  }
  return [];
}

function recordToItem(rec, defaultSource, domain) {
  if (!rec || typeof rec !== 'object') return null;
  const title = rec.title || rec.DOC_TITLE || rec.subject || rec.name || rec.RESERVE_FIELD10 || rec.DRETITLE
    || [rec.TITLE_CN, rec.TITLE_EN].filter(Boolean).join(' / ') || rec.term || '';
  let url = rec.url || rec.href || rec.link || rec.DOC_URL || rec.TERM_URL || rec.docUrl || rec.articleUrl || '';
  if (!url && (rec.sn || rec.wiki_sn || rec.wikiSn) && domain) {
    const sn = rec.sn || rec.wiki_sn || rec.wikiSn;
    const domId = rec.assigned_domain?.id ?? rec.domainId ?? rec.domain_id ?? 0;
    const kanban = rec.kanbanId ?? rec.kanban_id ?? 0;
    url = `https://wiki.${domain}/domains/${encodeURIComponent(String(domId))}/wiki/${encodeURIComponent(String(kanban))}/${encodeURIComponent(String(sn))}`;
  }
  const snippet = rec.snippet || rec.summary || rec.description || rec.DOC_DESCRIPTION || rec.DEFINITION_CN || rec.DEFINITION_EN
    || rec.definition || rec.content || rec.HIGHLIGHT || rec.abstract || '';
  const date = rec.date || rec.last_update_time || rec.updateTime || rec.LAST_MODIFY_DATE || rec.DOC_MODIFY_DATE
    || rec.PUBLISH_TIME || rec.publishTime || rec.create_time || rec.CREATE_DATE_TIME || '';
  const source = rec.source || rec.DOC_SOURCE || defaultSource;
  return { title, url, snippet, source, date };
}

function parseWeclawOutput(stdout, defaultSource, domain) {
  const text = String(stdout || '').trim();
  if (!text) return [];
  const parsed = tryJson(text);
  if (parsed) {
    const records = extractRecordsFromJson(parsed);
    if (records.length) return records.map(r => recordToItem(r, defaultSource, domain)).filter(Boolean);
  }
  const out = [];
  // Markdown 链接格式：[标题](https://...) 摘要
  const mdRe = /\[([^\]]{2,160})\]\((https?:\/\/[^\s)]+)\)(?:[ \t:：—-]+([^\n]{0,240}))?/g;
  let m;
  while ((m = mdRe.exec(text))) {
    out.push({ title: m[1], url: m[2], snippet: m[3] || '', source: defaultSource, date: '' });
  }
  if (out.length) return out;
  // 裸 URL 按行提取
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i += 1) {
    const urlMatch = /(https?:\/\/[^\s<>'"()]+)/i.exec(lines[i]);
    if (!urlMatch) continue;
    const url = urlMatch[1].replace(/[.,;，。；]+$/, '');
    const sameLine = lines[i].replace(urlMatch[0], '').replace(/^[\d.\-*#>\s]+/, '').trim();
    const prevLine = i > 0 && !/https?:\/\//i.test(lines[i - 1]) ? lines[i - 1].replace(/^[\d.\-*#>\s]+/, '').trim() : '';
    const nextLine = i + 1 < lines.length && !/https?:\/\//i.test(lines[i + 1]) ? lines[i + 1].trim() : '';
    out.push({ title: sameLine || prevLine || url, url, snippet: nextLine, source: defaultSource, date: '' });
  }
  if (out.length) return out;
  // 术语纯文本无链接兜底：仅当 source 为 term 且非报错文本时保留一条纯释义
  if (defaultSource === 'term' && text.length >= 4 && !/^(?:error|failed|not found|未找到|无结果)/i.test(text)) {
    const firstLine = lines[0] || '';
    const rest = lines.slice(1).join(' ');
    out.push({ title: firstLine.slice(0, 80), url: '', snippet: rest || firstLine, source: 'term', date: '' });
  }
  return out;
}

async function searchViaWeclawCli({ query, scope, limit, domain, timeoutMs = WECLAW_CLI_TIMEOUT_MS, cliPath = '', env = process.env, exists = fs.existsSync, platform = process.platform, execFile = defaultExecFile, weclawInstall = null, insecureTest = false } = {}) {
  const bin = findWeclawCli({ cliPath, env, exists, platform, weclawInstall });
  if (!bin) return null;
  const specs = weclawCommandsForScope(scope, query);
  if (!specs.length) return null;
  const perTimeout = Math.min(WECLAW_CLI_TIMEOUT_MS, Math.max(2000, timeoutMs));
  const settled = await Promise.all(specs.map(async spec => {
    const res = await runWeclawCommand(bin, spec.args, { timeoutMs: perTimeout, execFile });
    if (!res.ok) return { spec, items: [], ok: false };
    let items = parseWeclawOutput(res.stdout, spec.source, domain);
    if (spec.hostPrefix) {
      const prefix = spec.hostPrefix.toLowerCase();
      items = items.filter(it => {
        try { return new URL(String(it.url || '')).hostname.toLowerCase().startsWith(prefix); } catch { return false; }
      });
    }
    return { spec, items, ok: true };
  }));
  const buckets = { term: [], primary: [], wiki: [] };
  for (const s of settled) {
    if (s.spec.source === 'term') buckets.term.push(...s.items);
    else if (s.spec.source === 'wiki') buckets.wiki.push(...s.items);
    else buckets.primary.push(...s.items);
  }
  const items = mergeSearchResults(buckets, domain, limit, { insecureTest, termMax: scope === 'term' ? limit : 2 });
  if (!items.length) return null;
  return { ok: true, via: 'weclaw-cli', scope, query, items };
}

// ---- 轨道 B：w3 登录中心同源只读官方检索接口 ----

// 在 https://w3.<domain>/unisearch/index.html 页面内执行的固定只读脚本：
// 同源调用 /unisearch/user + /unisearch/isp_unisearch__all（及 /unisearch/queryTermResult__proxy），
// 仅提取知识文档 / 社区 / 应用 / 术语条目，严禁读取或返回 employee 人员桶。
function buildW3SearchScript({ query, scope, limit, domain }) {
  const cfg = JSON.stringify({
    query: String(query || ''),
    scope: String(scope || 'all'),
    limit: Math.min(20, Math.max(1, Number(limit) || 8)),
    domain: String(domain || ''),
    appId: W3_UNISEARCH_APP_ID,
    tenantId: W3_UNISEARCH_TENANT_ID,
    docSource: scope === '3ms' ? DOC_SOURCE_3MS : DOC_SOURCE_ALL,
  });
  return `(async () => {
    const C = ${cfg};
    const out = { ok: false, items: [], termItems: [], total: 0, error: '' };
    const strip = s => String(s || '').replace(/<[^>]*>/g, ' ').replace(/\\s+/g, ' ').trim();
    try {
      let uid = '';
      for (let i = 0; i < 6 && !uid; i += 1) {
        const uRes = await fetch('/unisearch/user', { method: 'POST', credentials: 'include' }).catch(() => null);
        const uJson = uRes && uRes.ok ? await uRes.json().catch(() => ({})) : {};
        uid = String(uJson?.data?.uid || '').trim();
        if (!uid && i < 5) await new Promise(r => setTimeout(r, 400));
      }
      const fetchKnowledge = async (size) => {
        const r = await fetch('/unisearch/isp_unisearch__all', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            app_id: C.appId,
            user_id: uid,
            tenant_id: C.tenantId,
            search_txt: C.query,
            page_index: 1,
            page_size: size,
            language: '',
            custom_params: [{
              custom_param_name: 'knowledge_search',
              custom_param_value: {
                doc_source: C.docSource,
                sort_order: 'desc',
                query_aggregations: 'N',
                language_code: 'cn',
              },
            }],
          }),
        });
        if (!r.ok) return { ok: false, status: r.status, items: [], total: 0 };
        const j = await r.json().catch(() => ({}));
        const list = [];
        const kn = j?.data?.knowledge || {};
        const docs = Array.isArray(kn?.data?.search) ? kn.data.search : [];
        for (const d of docs) {
          const src = String(d.DOC_SOURCE || '');
          const tag = d.GROUP_NAME || d.DOC_CNODE_NAME || '';
          const desc = strip(d.DOC_DESCRIPTION || d.HIGHLIGHT || d.SYS_TEXT_FIELD || '');
          list.push({
            title: strip(d.DOC_TITLE || d.DRETITLE || ''),
            url: String(d.DOC_URL || ''),
            snippet: (tag ? '[' + strip(tag) + '] ' : '') + desc,
            source: /hw3ms|3ms/i.test(src) ? '3ms' : 'w3',
            date: d.DOC_MODIFY_DATE || d.PUBLISH_TIME || '',
          });
        }
        const comms = Array.isArray(j?.data?.community?.data) ? j.data.community.data : [];
        for (const c of comms.slice(0, 3)) {
          list.push({
            title: strip(c.DOC_TITLE || c.GROUP_NAME || ''),
            url: String(c.DOC_URL || ''),
            snippet: strip(c.DOC_DESCRIPTION || ''),
            source: '3ms',
            date: c.PUBLISH_TIME || '',
          });
        }
        if (C.scope !== '3ms') {
          const apps = Array.isArray(j?.data?.application?.data) ? j.data.application.data : [];
          for (const a of apps.slice(0, 2)) {
            list.push({
              title: strip(a.RESERVE_FIELD10 || a.DRETITLE || ''),
              url: String(a.DOC_URL || ''),
              snippet: strip(a.DOC_DESCRIPTION || a.RESERVE_INDEX_FIELD1 || ''),
              source: 'w3',
              date: a.DREDATE || '',
            });
          }
        }
        return { ok: true, items: list, total: Number(kn.total) || list.length };
      };
      const fetchTerms = async () => {
        const r = await fetch('/unisearch/queryTermResult__proxy', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: uid, input_text: C.query }),
        });
        if (!r.ok) return { ok: false, items: [] };
        const j = await r.json().catch(() => ({}));
        const fallbackUrl = String(j?.doc?.SEARCH_URL || (C.domain ? 'https://3ms.' + C.domain + '/terminology/' : ''));
        const list = (Array.isArray(j?.list) ? j.list : []).map(it => {
          const name = [strip(it.TITLE_CN), strip(it.TITLE_EN)].filter(Boolean).join(' / ');
          const domainTag = strip(it.NODE_NAME_CN || it.NODE_NAME || '');
          const def = strip(it.DEFINITION_CN || it.DEFINITION_EN || '');
          return {
            title: name || C.query,
            url: String(it.TERM_URL || fallbackUrl),
            snippet: (domainTag ? '[' + domainTag + '] ' : '') + def,
            source: 'term',
            date: it.LAST_MODIFY_DATE || it.CREATE_DATE_TIME || '',
          };
        });
        return { ok: true, items: list };
      };
      const wantKn = C.scope === 'w3' || C.scope === '3ms' || C.scope === 'all';
      const wantTerm = C.scope === 'term' || C.scope === 'all';
      const [knRes, termRes] = await Promise.all([
        wantKn ? fetchKnowledge(Math.min(20, C.limit + 4)) : Promise.resolve({ ok: true, items: [], total: 0 }),
        wantTerm ? fetchTerms() : Promise.resolve({ ok: true, items: [] }),
      ]);
      out.items = knRes.items || [];
      out.termItems = termRes.items || [];
      out.total = (knRes.total || 0) + (out.termItems.length || 0);
      // 术语库未精确命中时，自动用全站检索补充参考条目
      if (C.scope === 'term' && out.termItems.length === 0) {
        const fb = await fetchKnowledge(Math.min(5, C.limit));
        out.items = fb.items || [];
        out.total = fb.total || 0;
      }
      out.ok = !!(knRes.ok || termRes.ok);
    } catch (e) {
      out.error = String(e && e.message || e).slice(0, 120);
    }
    return out;
  })()`;
}

// 在 https://3ms.<domain>/doc3ms/index.html#/ 页面内执行的固定只读脚本（3MS 独立兜底接口）。
function build3msSearchScript({ query, limit, domain }) {
  const targets = buildTargets(domain);
  const cfg = JSON.stringify({
    query: String(query || ''),
    limit: Math.min(20, Math.max(1, Number(limit) || 8)),
    appId: targets.ms3AppId,
    tenantId: MS3_SEARCH_TENANT_ID,
    aiUrl: targets.aiUnisearchUrl,
    docSource: DOC_SOURCE_3MS,
  });
  return `(async () => {
    const C = ${cfg};
    const out = { ok: false, items: [], total: 0, error: '' };
    const strip = s => String(s || '').replace(/<[^>]*>/g, ' ').replace(/\\s+/g, ' ').trim();
    try {
      const u = await fetch('/api/login/login', { credentials: 'include' }).then(r => r.json()).catch(() => ({}));
      const uid = String(u?.userInfo?.uid || '');
      const url = '/api/projectspace/ai/searchAi?url=' + encodeURIComponent(C.aiUrl) + '&text=' + encodeURIComponent(C.query);
      const r = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          app_id: C.appId,
          tenant_id: C.tenantId,
          user_id: uid,
          search_txt: C.query,
          page_index: 1,
          page_size: Math.min(20, C.limit + 4),
          custom_params: [
            { custom_param_name: 'knowledge_search', custom_param_value: { doc_source: C.docSource, output_json: 'Y', sort_order: 'desc', language_code: 'cn', query_aggregations: 'N' } },
            { custom_param_name: 'community_search', custom_param_value: { doc_source: 'hw3ms_connect_gn_mktg', output_json: 'Y', sort_order: 'desc', query_aggregations: 'N' } },
          ],
        }),
      });
      if (!r.ok) { out.error = 'HTTP ' + r.status; return out; }
      const j = await r.json().catch(() => ({}));
      const kn = j?.data?.knowledge || {};
      const docs = Array.isArray(kn?.data?.search) ? kn.data.search : [];
      for (const d of docs) {
        const tag = d.GROUP_NAME || d.DOC_CNODE_NAME || '';
        const desc = strip(d.DOC_DESCRIPTION || d.HIGHLIGHT || '');
        out.items.push({
          title: strip(d.DOC_TITLE || ''),
          url: String(d.DOC_URL || ''),
          snippet: (tag ? '[' + strip(tag) + '] ' : '') + desc,
          source: '3ms',
          date: d.DOC_MODIFY_DATE || d.PUBLISH_TIME || '',
        });
      }
      const comms = Array.isArray(j?.data?.community?.data) ? j.data.community.data : [];
      for (const c of comms.slice(0, 3)) {
        out.items.push({
          title: strip(c.DOC_TITLE || c.GROUP_NAME || ''),
          url: String(c.DOC_URL || ''),
          snippet: strip(c.DOC_DESCRIPTION || ''),
          source: '3ms',
          date: c.PUBLISH_TIME || '',
        });
      }
      out.total = Number(kn.total) || out.items.length;
      out.ok = true;
    } catch (e) {
      out.error = String(e && e.message || e).slice(0, 120);
    }
    return out;
  })()`;
}

// 在 https://wiki.<domain>/space/my-domain?activeMenu=0 页面内执行的固定只读脚本。
function buildWikiSearchScript({ query, limit, domain }) {
  const cfg = JSON.stringify({
    query: String(query || ''),
    limit: Math.min(20, Math.max(1, Number(limit) || 8)),
    domain: String(domain || ''),
  });
  return `(async () => {
    const C = ${cfg};
    const out = { ok: false, items: [], total: 0, error: '' };
    const strip = s => String(s || '').replace(/<[^>]*>/g, ' ').replace(/\\s+/g, ' ').trim();
    try {
      const doWikiFetch = () => fetch('/devops-knowledge-management/api/search/wiki', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pagination: { current_page: 1, page_size: Math.min(20, C.limit + 2) },
          searchKey: C.query,
          status: ['published'],
          searchType: '5',
          searchScope: 'ALL',
          domainId: null,
          isAccurate: false,
        }),
      });
      await fetch('/vision-auth/api/login', { credentials: 'include' }).catch(() => {});
      await fetch('/vision-auth/api/csrf', { credentials: 'include' }).catch(() => {});
      let r = await doWikiFetch();
      if (!r.ok) {
        await new Promise(res => setTimeout(res, 800));
        await fetch('/vision-auth/api/login', { credentials: 'include' }).catch(() => {});
        await fetch('/vision-auth/api/csrf', { credentials: 'include' }).catch(() => {});
        r = await doWikiFetch();
      }
      if (!r.ok) { out.error = 'HTTP ' + r.status; return out; }
      const j = await r.json().catch(() => ({}));
      const rows = Array.isArray(j?.data?.result) ? j.data.result : [];
      for (const item of rows) {
        const sn = String(item.sn || '').trim();
        if (!sn) continue;
        const domId = item.assigned_domain?.id ?? 0;
        const kanban = item.kanbanId ?? 0;
        const url = 'https://wiki.' + C.domain + '/domains/' + encodeURIComponent(String(domId)) + '/wiki/' + encodeURIComponent(String(kanban)) + '/' + encodeURIComponent(sn);
        const space = [strip(item.assigned_domain?.title), strip(item.kanbanTitle)].filter(Boolean).join(' / ');
        const hl = Array.isArray(item.contentHighlight) ? strip(item.contentHighlight.join(' ')) : '';
        out.items.push({
          title: strip(item.title || (Array.isArray(item.titleHighlight) ? item.titleHighlight.join(' ') : '')),
          url,
          snippet: [space ? '[' + space + ']' : '', hl].filter(Boolean).join(' '),
          source: 'wiki',
          date: item.last_update_time || item.create_time || '',
        });
      }
      out.total = Number(j?.data?.total_records) || out.items.length;
      out.ok = true;
    } catch (e) {
      out.error = String(e && e.message || e).slice(0, 120);
    }
    return out;
  })()`;
}

// 合并多来源结果：all 场景下 term 最多前置 2 条，term 场景下按 limit 放开，其余在 primary (w3/3ms) 与 wiki 间均衡配额后统一清洗去重。
function mergeSearchResults({ term = [], primary = [], wiki = [] }, domain, limit, { insecureTest = false, termMax = 2 } = {}) {
  const max = policy.clampSearchLimit(limit);
  const cleanTerm = policy.sanitizeSearchItems(term, domain, Math.min(max, Math.max(1, termMax)), { insecureTest });
  const cleanPrimary = policy.sanitizeSearchItems(primary, domain, max, { insecureTest });
  const cleanWiki = policy.sanitizeSearchItems(wiki, domain, max, { insecureTest });
  const combined = [...cleanTerm];
  const remain = Math.max(0, max - combined.length);
  if (cleanPrimary.length && cleanWiki.length) {
    const wikiQuota = Math.min(cleanWiki.length, Math.max(1, Math.min(3, Math.floor(remain / 3))));
    const primaryQuota = Math.max(0, remain - wikiQuota);
    combined.push(...cleanPrimary.slice(0, primaryQuota), ...cleanWiki.slice(0, wikiQuota), ...cleanPrimary.slice(primaryQuota), ...cleanWiki.slice(wikiQuota));
  } else {
    combined.push(...cleanPrimary, ...cleanWiki);
  }
  return policy.sanitizeSearchItems(combined, domain, max, { insecureTest });
}

function safeStr(fn) { try { return String(fn() || ''); } catch { return ''; } }

module.exports = {
  WECLAW_CLI_TIMEOUT_MS,
  DOC_SOURCE_3MS,
  DOC_SOURCE_ALL,
  buildTargets,
  isSafeExecutable,
  findWeclawCli,
  weclawCommandsForScope,
  runWeclawCommand,
  parseWeclawOutput,
  searchViaWeclawCli,
  buildW3SearchScript,
  build3msSearchScript,
  buildWikiSearchScript,
  mergeSearchResults,
};
