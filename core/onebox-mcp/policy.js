'use strict';
// OneBox 在线表格与云文档 MCP 安全策略与开关（core/onebox-mcp/policy.js）：
//   - 与 core/w3-reader/policy.js 同构的 SSRF / URL 对抗防护：仅接受 company 域下的 OneBox 精确主机、https、443 端口、无账号密码、非 IP/本机；
//   - 多轮容错百分号解码（防双重编码 / %ZZ 混编绕过），拦截路径穿越、鉴权/登录路径、敏感凭据参数、破坏性操作路径；
//   - 所有读写与云空间检索入参做硬上限校验，绝不放行未验证的 doc/ppt 写入或任何删除/清空/改分享权限操作；
//   - 零硬编码内部域名：目标主机全部由运行期 company-domain 动态拼出。
const net = require('node:net');

const MAX_READ_CELLS = 5000;
const MAX_READ_BYTES = 180 * 1024; // 严格 <= 200 KB（含包装与结构化 JSON 开销）
const DEFAULT_READ_ROWS = 100;
const DEFAULT_READ_COLS = 26;
const MAX_WRITE_CELLS = 2000;
const MAX_CELL_TEXT_LEN = 16000;
const MAX_SHEET_NAME_LEN = 64;
const MAX_SPACE_ITEMS = 50;
const MAX_SPACE_DEPTH = 10;
const MAX_ROW_INDEX = 1048575; // Excel / WPS 行上限
const MAX_COL_INDEX = 16383;   // Excel / WPS 列上限（XFD）

const ALLOWED_WRITE_OPS = new Set(['write_range', 'append_rows', 'create_sheet']);
const FORBIDDEN_SHEET_CHARS = /[:\\/?*\[\]\r\n\0]/;

const SENSITIVE_PARAM_RE = /(?:^|[?&#;])(?:code|auth_code|token|access_token|id_token|refresh_token|ticket|samlresponse|samlart|session_id|jsessionid|password|passwd|pwd|csrftoken|wapcsrftoken|xusertoken|realtimetoken)=/i;
const FORBIDDEN_SEG_RE = /^(?:log[-_]?(?:out|off)|sign[-_]?(?:out|off)|oauth2?|token|authori[sz]e|sso|saml|cas|authforword|loginajax|delete|remove|purge|trash|clear|revoke|share|admin|perfect)$/i;
const FORBIDDEN_CAMEL_RE = /^(?:[a-z][a-z0-9]*(?:Log[Oo](?:ut|ff)|Sign[Oo](?:ut|ff)|Token|Authori[sz]e|O[Aa]uth2?|Delete|Remove|Purge|Revoke|Clear)(?:[A-Z][A-Za-z0-9]*)?|(?:logout|logoff|signout|signoff|oauth2?|token|authori[sz]e|delete|remove|purge|revoke|clear)[A-Z][A-Za-z0-9]*)$/;
const DOC_PATH_RE = /^\/v\/([A-Za-z0-9_-]{6,80})\/?$/;
const LINK_CODE_RE = /^[a-f0-9]{16,64}$/i;
const CELL_RE = /^([A-Za-z]{1,3})(\d{1,7})$/;

function oneboxMcpEnabled(env = process.env, distribution = require('../distribution')) {
  if (env.CLAUDE_HUB_ONEBOX_MCP === '0') return false;
  if (env.CLAUDE_HUB_ONEBOX_MCP === '1' && env.CLAUDE_HUB_DATA_DIR) return true;
  return distribution.target === 'company' && distribution.featureEnabled('oneboxMcp');
}

const lowerHost = host => String(host || '').toLowerCase().replace(/\.$/, '');
const normalizeDomain = domain => {
  const s = lowerHost(domain);
  return s && s.includes('.') && !net.isIP(s.replace(/^\[|\]$/g, '')) ? s : '';
};

function hostsForDomain(domain) {
  const site = normalizeDomain(domain);
  if (!site) return null;
  return {
    domain: site,
    onebox: 'onebox.' + site,
    weboffice: 'clouddrive-sia.' + site,
    login: 'login.' + site,
    w3: 'w3.' + site,
  };
}

// 合法连续 %XX 段按 UTF-8 解码；非法片段（%ZZ、残缺字节）原样保留。
function decodeOnce(s) {
  return String(s).replace(/(?:%[0-9A-Fa-f]{2})+/g, run => {
    try { return decodeURIComponent(run); } catch { return run; }
  });
}

// 原文 + 最多 3 轮解码，防双重/混合编码绕过。
function variants(s) {
  const out = [String(s || '')];
  for (let i = 0; i < 3; i += 1) {
    const next = decodeOnce(out[out.length - 1]);
    if (next === out[out.length - 1]) break;
    out.push(next);
  }
  return out;
}

const stripExt = seg => seg.replace(/\.(?:do|action|jsp|jspx|php|aspx?|html?|json)$/i, '');
const segBody = seg => seg.split('=')[0];

function hasPathTraversal(raw) {
  return variants(raw).some(v => {
    if (v.includes('\\') || v.includes('\0')) return true;
    return v.split(/[\/;]/).some(seg => seg === '..' || seg === '.');
  });
}

function hasForbiddenSegment(pathname) {
  return variants(pathname).some(v => v.split(/[\/;]/).map(s => stripExt(s.trim())).filter(Boolean).some(seg => {
    const b = segBody(seg);
    return FORBIDDEN_SEG_RE.test(b) || FORBIDDEN_CAMEL_RE.test(b);
  }));
}

function hasSensitiveParam(...parts) {
  return parts.some(p => variants(p).some(v => SENSITIVE_PARAM_RE.test(v)));
}

function checkOrigin(url, allowedHosts, { insecureTest = false } = {}) {
  if (!insecureTest && url.protocol !== 'https:') {
    return { ok: false, reason: 'bad-scheme', message: '只支持 https:// 开头的 OneBox 文档地址' };
  }
  if (insecureTest && !['https:', 'http:'].includes(url.protocol)) {
    return { ok: false, reason: 'bad-scheme', message: '只支持 http(s):// 地址' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'credentials', message: '地址里不能带账号或密码' };
  }
  const host = lowerHost(url.hostname);
  const bare = host.replace(/^\[|\]$/g, '');
  if (!host || (!insecureTest && (net.isIP(bare) || host === 'localhost'))) {
    return { ok: false, reason: 'not-onebox', message: '只接受公司 OneBox 域名地址，不接受 IP 或本机地址' };
  }
  if (!allowedHosts.has(host)) {
    return { ok: false, reason: 'not-onebox', message: '地址主机不属于允许的公司 OneBox 站点，已拒绝' };
  }
  if (!insecureTest && url.port && url.port !== '443') {
    return { ok: false, reason: 'port', message: '只接受常规 443 端口的 OneBox 地址' };
  }
  return { ok: true, host };
}

// 严格校验 OneBox 文档/分享链接 URL：仅接受 onebox.<domain>/v/<docId>（可选 ?type=1&sheet=...&link_code=...）。
function checkOneboxUrl(raw, domain, { insecureTest = false, testHosts = null } = {}) {
  const hosts = hostsForDomain(domain);
  if (!hosts && !insecureTest) {
    return { ok: false, reason: 'no-domain', message: '尚未识别到公司域名：请先在 HUB-H 中完成一次 W3 登录或域名识别' };
  }
  const rawStr = String(raw || '').trim();
  if (!rawStr || rawStr.length > 2048 || /[\r\n\0]/.test(rawStr)) {
    return { ok: false, reason: 'bad-url', message: '地址格式无效：请提供完整的 https:// OneBox 文档链接' };
  }
  // 原始字符串层面先拦反斜杠与编码路径穿越（WHATWG URL 解析会归一化 /../，必须在解析前检查原文）
  const rawNoScheme = rawStr.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, '');
  const rawPathPart = rawNoScheme.split(/[?#]/)[0] || '';
  if (hasPathTraversal(rawPathPart)) {
    return { ok: false, reason: 'path-traversal', message: '地址包含非法路径穿越或反斜杠，已拒绝' };
  }
  let url;
  try { url = new URL(rawStr); } catch {
    return { ok: false, reason: 'bad-url', message: '地址格式不对：请提供完整的 https:// OneBox 文档链接' };
  }
  const allowed = new Set();
  if (hosts) allowed.add(hosts.onebox);
  if (insecureTest && Array.isArray(testHosts)) for (const h of testHosts) allowed.add(lowerHost(h));
  const origin = checkOrigin(url, allowed, { insecureTest });
  if (!origin.ok) return origin;

  if (hasPathTraversal(url.pathname)) {
    return { ok: false, reason: 'path-traversal', message: '地址包含非法路径穿越，已拒绝' };
  }
  if (hasSensitiveParam(url.pathname, url.search, url.hash)) {
    return { ok: false, reason: 'auth-path', message: '地址包含凭据或令牌参数，按规则拒绝访问' };
  }
  if (hasForbiddenSegment(url.pathname)) {
    return { ok: false, reason: 'action-link', message: '地址属于登录、鉴权或破坏性操作路径，按规则拒绝' };
  }

  // 所有解码形态都必须严格落在 /v/<docId>
  const pathVars = variants(url.pathname);
  let docId = '';
  for (const pv of pathVars) {
    const m = DOC_PATH_RE.exec(pv);
    if (!m) {
      return { ok: false, reason: 'bad-doc-path', message: '仅支持 OneBox 文档链接（/v/<文档编号> 形式）' };
    }
    docId = m[1];
  }

  const sheetRaw = url.searchParams.get('sheet');
  const sheet = sheetRaw ? sheetRaw.trim().slice(0, MAX_SHEET_NAME_LEN) : '';
  const linkCodeRaw = url.searchParams.get('link_code') || '';
  if (linkCodeRaw && !LINK_CODE_RE.test(linkCodeRaw)) {
    return { ok: false, reason: 'bad-link-code', message: '链接中的 link_code 参数格式无效' };
  }
  const canonicalUrl = `${url.protocol}//${origin.host}${url.port ? ':' + url.port : ''}/v/${docId}`;
  return { ok: true, docId, host: origin.host, url: canonicalUrl, sheet, linkCode: linkCodeRaw || null };
}

// 重定向跳转校验：严禁跳转到外域、非 https、非 443 或 IP/本机地址。
function checkRedirectTarget(raw, allowedHosts, { insecureTest = false } = {}) {
  let url;
  try { url = new URL(String(raw || '').trim()); } catch {
    return { ok: false, reason: 'bad-redirect', message: '重定向目标地址无效' };
  }
  const set = allowedHosts instanceof Set ? allowedHosts : new Set((allowedHosts || []).map(lowerHost));
  const origin = checkOrigin(url, set, { insecureTest });
  if (!origin.ok) return { ok: false, reason: 'off-domain-redirect', message: '服务端跳转至非允许域名，已中止' };
  return { ok: true, url: url.toString(), host: origin.host };
}

function cellToRC(cell) {
  const s = String(cell || '').trim();
  const m = CELL_RE.exec(s);
  if (!m) throw new Error('非法单元格地址：' + s);
  let col = 0;
  for (const ch of m[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  const row = parseInt(m[2], 10) - 1;
  col -= 1;
  if (row < 0 || row > MAX_ROW_INDEX || col < 0 || col > MAX_COL_INDEX) {
    throw new Error('单元格坐标超出表格范围：' + s);
  }
  return { row, col };
}

function rcToCell(row, col) {
  let c = '';
  let n = col + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    c = String.fromCharCode(65 + rem) + c;
    n = Math.floor((n - 1) / 26);
  }
  return c + (row + 1);
}

function parseRange(range, maxCells = MAX_READ_CELLS) {
  const raw = String(range || '').trim();
  if (!raw) return null;
  let rowFrom, rowTo, colFrom, colTo;
  if (raw.includes(':')) {
    const parts = raw.split(':');
    if (parts.length !== 2) throw new Error('非法单元格范围：' + raw);
    const a = cellToRC(parts[0]);
    const b = cellToRC(parts[1]);
    rowFrom = Math.min(a.row, b.row);
    rowTo = Math.max(a.row, b.row);
    colFrom = Math.min(a.col, b.col);
    colTo = Math.max(a.col, b.col);
  } else {
    const r = cellToRC(raw);
    rowFrom = r.row; rowTo = r.row; colFrom = r.col; colTo = r.col;
  }
  const cells = (rowTo - rowFrom + 1) * (colTo - colFrom + 1);
  if (cells > maxCells) {
    throw new Error(`读取范围包含 ${cells} 个单元格，超过单次上限 ${maxCells}；请缩小 range 分段读取`);
  }
  return { rowFrom, rowTo, colFrom, colTo, cells, normalized: `${rcToCell(rowFrom, colFrom)}:${rcToCell(rowTo, colTo)}` };
}

function validateSheetName(name, { required = false } = {}) {
  if (name === undefined || name === null || String(name).trim() === '') {
    if (required) return { ok: false, reason: 'bad-sheet', message: '缺少工作表名称 sheet' };
    return { ok: true, sheet: '' };
  }
  const s = String(name).trim();
  if (s.length > MAX_SHEET_NAME_LEN) {
    return { ok: false, reason: 'bad-sheet', message: `工作表名称过长（上限 ${MAX_SHEET_NAME_LEN} 字）` };
  }
  if (FORBIDDEN_SHEET_CHARS.test(s)) {
    return { ok: false, reason: 'bad-sheet', message: '工作表名称包含非法字符（不允许 : \\ / ? * [ ] 或控制符）' };
  }
  return { ok: true, sheet: s };
}

function validateWriteArgs({ op, sheet, startCell, rows, allowFormula = false } = {}) {
  const opStr = String(op || '').trim();
  if (!ALLOWED_WRITE_OPS.has(opStr)) {
    return {
      ok: false,
      reason: 'disallowed-op',
      message: `不支持的写入操作 "${opStr}"：仅允许 write_range、append_rows、create_sheet（严禁删除/清空类操作）`,
    };
  }
  if (opStr === 'create_sheet') {
    const sh = validateSheetName(sheet, { required: true });
    if (!sh.ok) return sh;
    return { ok: true, op: opStr, sheet: sh.sheet, allowFormula: false };
  }
  const sh = validateSheetName(sheet, { required: false });
  if (!sh.ok) return sh;
  let start = { row: 0, col: 0 };
  const cellStr = String(startCell || 'A1').trim();
  try { start = cellToRC(cellStr); } catch (e) {
    return { ok: false, reason: 'bad-cell', message: e.message };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { ok: false, reason: 'bad-rows', message: 'rows 必须为非空二维数组（例如 [["列1","列2"]]）' };
  }
  const cleanRows = [];
  let totalCells = 0;
  for (let r = 0; r < rows.length; r += 1) {
    if (!Array.isArray(rows[r])) {
      return { ok: false, reason: 'bad-rows', message: `rows 第 ${r + 1} 项不是数组` };
    }
    const rowOut = [];
    for (let c = 0; c < rows[r].length; c += 1) {
      totalCells += 1;
      if (totalCells > MAX_WRITE_CELLS) {
        return { ok: false, reason: 'write-limit', message: `单次写入单元格数超过上限 ${MAX_WRITE_CELLS}，请分批写入` };
      }
      const val = rows[r][c];
      if (val !== null && val !== undefined && !['string', 'number', 'boolean'].includes(typeof val)) {
        return { ok: false, reason: 'bad-cell-value', message: `第 ${r + 1} 行第 ${c + 1} 列的值类型不支持（仅支持文本/数字/布尔/空）` };
      }
      const str = val === null || val === undefined ? '' : String(val);
      if (str.length > MAX_CELL_TEXT_LEN) {
        return { ok: false, reason: 'cell-too-long', message: `单个单元格内容超过 ${MAX_CELL_TEXT_LEN} 字上限` };
      }
      rowOut.push(str);
    }
    cleanRows.push(rowOut);
  }
  if (totalCells === 0) {
    return { ok: false, reason: 'bad-rows', message: 'rows 不包含任何可写入单元格' };
  }
  return {
    ok: true,
    op: opStr,
    sheet: sh.sheet,
    startCell: rcToCell(start.row, start.col),
    startRow: start.row,
    startCol: start.col,
    rows: cleanRows,
    totalCells,
    allowFormula: allowFormula === true,
  };
}

function validateSpaceListArgs({ query, path: folderPath, limit } = {}) {
  const q = query === undefined || query === null ? '' : String(query).trim();
  if (q.length > 200 || /[\r\n\0]/.test(q)) {
    return { ok: false, reason: 'bad-query', message: '检索关键词无效或过长（上限 200 字）' };
  }
  const p = folderPath === undefined || folderPath === null ? '' : String(folderPath).trim();
  if (p.length > 500 || /[\r\n\0\\]/.test(p)) {
    return { ok: false, reason: 'bad-path', message: '目录路径包含非法字符或过长' };
  }
  const segments = p ? p.split('/').map(s => s.trim()).filter(Boolean) : [];
  if (segments.some(s => s === '..' || s === '.') || segments.length > MAX_SPACE_DEPTH) {
    return { ok: false, reason: 'bad-path', message: `目录路径非法或层级超过 ${MAX_SPACE_DEPTH} 层` };
  }
  const n = Math.round(Number(limit));
  const clampedLimit = Number.isFinite(n) && n > 0 ? Math.min(MAX_SPACE_ITEMS, n) : MAX_SPACE_ITEMS;
  return { ok: true, query: q, segments, limit: clampedLimit };
}

function truncateTextByBytes(text, maxBytes = MAX_READ_BYTES) {
  const s = String(text || '');
  const totalBytes = Buffer.byteLength(s, 'utf8');
  if (totalBytes <= maxBytes) {
    return { text: s, truncated: false, totalChars: s.length, totalBytes };
  }
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return { text: s.slice(0, lo), truncated: true, totalChars: s.length, totalBytes };
}

function truncateRowsByBytes(rows, maxBytes = MAX_READ_BYTES) {
  const out = [];
  let used = 2;
  let truncated = false;
  for (const row of rows || []) {
    const bytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
    if (used + bytes > maxBytes && out.length > 0) {
      truncated = true;
      break;
    }
    out.push(row);
    used += bytes;
  }
  return { rows: out, truncated };
}

// 清理错误与日志：剔除可能夹带的 token、Cookie 与 URL query。
function redactForLog(input) {
  return String(input || '')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/(?:Bearer|WAPCSRFTOKEN|AKPsaKMpUqluwOUX_token|xUserToken|realTimeToken|hwsso_login|hwssot3|login_sid|x_sso_token|Cookie|Set-Cookie)[=:\s]+[^\s;,}"']+/gi, '[redacted]')
    .slice(0, 200);
}

module.exports = {
  oneboxMcpEnabled,
  hostsForDomain,
  lowerHost,
  normalizeDomain,
  decodeOnce,
  variants,
  checkOneboxUrl,
  checkRedirectTarget,
  cellToRC,
  rcToCell,
  parseRange,
  validateSheetName,
  validateWriteArgs,
  validateSpaceListArgs,
  truncateTextByBytes,
  truncateRowsByBytes,
  redactForLog,
  MAX_READ_CELLS,
  MAX_READ_BYTES,
  DEFAULT_READ_ROWS,
  DEFAULT_READ_COLS,
  MAX_WRITE_CELLS,
  MAX_CELL_TEXT_LEN,
  MAX_SHEET_NAME_LEN,
  MAX_SPACE_ITEMS,
  ALLOWED_WRITE_OPS,
};
