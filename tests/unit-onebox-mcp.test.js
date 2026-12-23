'use strict';
// OneBox 在线表格与云文档内置 MCP 完整单测（tests/unit-onebox-mcp.test.js）：
// 覆盖：URL/域名/端口/编码对抗（w3_reader 级别 SSRF 防护）、TLV 二进制帧编解码往返与边界防护、
// SPES5 纯 HTTP 四步免密（含 Origin+Referer 双头与 sTimeStamp 大小写校验）与回退/自动续票、
// Mock OneBox HTTP + 原生 RFC 6455 WebSocket 端到端表格 read/write_range/append_rows/create_sheet、
// 非活动表懒加载、doc/ppt 读取、硬写护栏与超限拦截、onebox_space_list 只读列表与搜索、
// eligibleSession 隔离、每会话独立通行证与限流、真实磁盘 mcp.js 物化、DSH failOnStartupError:false 与 JSON-RPC stdio 闭环。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const policy = require('../core/onebox-mcp/policy');
const codec = require('../core/onebox-mcp/codec');
const { OneboxClient, MemoryCookieJar, parseRawFormPairs } = require('../core/onebox-mcp/client');
const { OneboxMcpService, eligibleSession } = require('../core/onebox-mcp/service');

const DOMAIN = 'example.com';
const quiet = { log() {}, warn() {} };

// ---------- 极简零依赖 RFC 6455 WebSocket 服务端辅助（用于真机级 WebSocket 二进制 TLV 往返测试） ----------
function buildWsFrame(payload, opcode) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  let header;
  if (buf.length < 126) {
    header = Buffer.from([0x80 | opcode, buf.length]);
  } else if (buf.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(buf.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(buf.length), 2);
  }
  return Buffer.concat([header, buf]);
}

function attachWsHandler(server, onConnection) {
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const proto = String(req.headers['sec-websocket-protocol'] || '').split(',')[0].trim();
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      ...(proto ? [`Sec-WebSocket-Protocol: ${proto}`] : []),
      '\r\n',
    ];
    socket.write(lines.join('\r\n'));

    let recvBuf = Buffer.alloc(0);
    const conn = {
      req,
      sendText: text => socket.write(buildWsFrame(Buffer.from(String(text), 'utf8'), 0x1)),
      sendBinary: ab => socket.write(buildWsFrame(Buffer.from(ab instanceof ArrayBuffer ? new Uint8Array(ab) : ab), 0x2)),
      close: () => { try { socket.write(buildWsFrame(Buffer.alloc(0), 0x8)); socket.end(); } catch { /* 已关 */ } },
      onMessage: null,
    };
    socket.on('data', chunk => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      while (recvBuf.length >= 2) {
        const opcode = recvBuf[0] & 0x0f;
        const masked = (recvBuf[1] & 0x80) !== 0;
        let len = recvBuf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (recvBuf.length < 4) return;
          len = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (recvBuf.length < 10) return;
          len = Number(recvBuf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (recvBuf.length < offset + maskLen + len) return;
        const mask = masked ? recvBuf.subarray(offset, offset + 4) : null;
        offset += maskLen;
        const data = Buffer.from(recvBuf.subarray(offset, offset + len));
        recvBuf = recvBuf.subarray(offset + len);
        if (mask) for (let i = 0; i < data.length; i += 1) data[i] ^= mask[i % 4];
        if (opcode === 0x8) { socket.end(); return; }
        if (opcode === 0x9) { socket.write(buildWsFrame(data, 0xA)); continue; }
        if (opcode === 0x1) conn.onMessage?.(data.toString('utf8'), false);
        else if (opcode === 0x2) conn.onMessage?.(data, true);
      }
    });
    onConnection(conn);
  });
}

// 构造 WPS 表格 TLV 初始化帧（支持活动表有 grid、非活动表无 grid）
function makeWorkbookInitBuffer(sheets, dataVer = 70) {
  const newObjs = [];
  const sheetOids = [];
  let nextId = 100;
  for (const s of sheets) {
    const sheetId = nextId++;
    const innerId = nextId++;
    sheetOids.push(sheetId);
    let gridId = null;
    if (s.active && s.gridBlocks) {
      gridId = nextId++;
      newObjs.push({ id: gridId, clsname: 'et.KObjGrid', data: { blocks: s.gridBlocks } });
    }
    newObjs.push({ id: innerId, clsname: 'et.KObjSheetInner', data: { name: s.name } });
    newObjs.push({
      id: sheetId,
      clsname: 'et.KObjSheet',
      data: { innerData: innerId, ...(gridId !== null ? { gridCells: gridId } : {}) },
    });
  }
  const sheetsArrId = nextId++;
  newObjs.push({ id: sheetsArrId, clsname: 'et.KObjSheets', data: sheetOids });
  newObjs.push({ id: 1, main: true, clsname: 'et.KObjWorkbook', data: { sheets: sheetsArrId } });
  return Buffer.from(codec.encodeFrame({
    versions: [{ dataVer, taskVer: dataVer, newObjs }],
    fmlaResVer: dataVer,
    recalcResVer: 0,
  }));
}

function makeGridBlock(cells2d, topRow = 0, leftCol = 0) {
  return {
    topRow,
    leftCol,
    blockRows: cells2d.map((row, idx) => ({
      blockRowIndex: idx,
      cells: row.map(v => (typeof v === 'number' ? { value: { data: { val: v } } } : { value: { data: { str: String(v ?? '') } } })),
    })),
  };
}

// 搭建完整的本机 Mock OneBox HTTP + WS 服务端（用于全链路集成测试）
async function startMockOneboxStack({ spesOnline = true, expireOnce = false } = {}) {
  const state = {
    spesCalls: [],
    authExchanges: 0,
    wsHandshakes: [],
    wsOpens: [],
    openCalls: [],
    wsExecs: [],
    wsQueries: [],
    spaceRequests: [],
    expiredOnceDone: false,
    sheets: [
      {
        name: '汇总表',
        active: true,
        rows: [
          ['项目', '负责人', '进度'],
          ['无线AI', '成员A', 80],
          ['云文档', '成员B', 95],
        ],
      },
      {
        name: '明细表',
        active: false,
        // 故意从 topRow=5, leftCol=0 放块，验证 block.topRow + blockRowIndex 绝对行号计算
        topRow: 5,
        rows: [
          ['指标', '基线', '目标'],
          ['时延ms', 1200, 300],
        ],
      },
    ],
    docText: '第一段：OneBox 在线文档正文内容。\n第二段：Hello World 2026。',
    pptSlides: [
      { title: '封面：年度规划', shapes: [{ text: '封面：年度规划' }, { text: '副标题：效率跃升' }] },
      { title: '核心架构', shapes: [{ text: '核心架构' }, { text: '纯 HTTP + WebSocket TLV' }] },
    ],
    spaceTree: {
      0: [
        { id: 10, name: '研发资料', type: 0, parentId: 0, modifiedAt: 1765200000000 },
        { id: 11, name: '汇总台账.xlsx', type: 1, size: 4096, parentId: 0, modifiedAt: 1765250000000, linkCode: 'aaa111222333' },
      ],
      10: [
        { id: 20, name: '周报', type: 0, parentId: 10, modifiedAt: 1765260000000 },
      ],
      20: Array.from({ length: 60 }, (_, i) => ({
        id: 100 + i,
        name: `第${i + 1}周汇报.docx`,
        type: 1,
        size: 1024 + i,
        parentId: 20,
        modifiedAt: 1765270000000 + i * 1000,
        linkCode: `doc${String(i).padStart(9, '0')}`,
      })),
    },
  };

  // Mock SPES5 server
  const spesServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      state.spesCalls.push({ url: req.url, headers: req.headers, body });
      // 复现绿区实测暗坑 #1：缺少 Origin 或 Referer 必返 403
      if (!req.headers.origin || !req.headers.referer) {
        res.writeHead(403);
        res.end();
        return;
      }
      // 复现绿区实测暗坑 #2：getDeviceAuthInfo 返回 501
      if (req.url.includes('getDeviceAuthInfo')) {
        res.writeHead(501);
        res.end();
        return;
      }
      if (!body.includes('sTimeStamp=')) {
        res.writeHead(400);
        res.end('missing sTimeStamp');
        return;
      }
      // 故意在 Base64 密文里塞 '+' 和 '/' 验证不走 URLSearchParams 破坏密文
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('version=v3&enablePwFree=w3login&key=AA+BB/CC==&content=DD+EE/FF==');
    });
  });

  // Mock OneBox + Login + WebOffice server
  const mainServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const u = new URL(req.url, 'http://127.0.0.1');
      const cookie = String(req.headers.cookie || '');

      // SPES5 Login endpoints
      if (u.pathname === '/login1/') {
        res.writeHead(200, { 'Set-Cookie': 'JSESSIONID=sid-test-1; Path=/' });
        res.end('<html>login</html>');
        return;
      }
      if (u.pathname === '/login1/rest/hwidcenter/spes-info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          result: { spesLoginSwitch: 'on', spesLogoutFlg: '0', spesMode: '3', certificate: 'CERT-TEST', stimeStamp: '1765200000', random: 'RND-9' },
        }));
        return;
      }
      if (u.pathname === '/login1/rest/hwidcenter/spes-verify') {
        const j = JSON.parse(bodyStr);
        state.spesVerifies = state.spesVerifies || [];
        state.spesVerifies.push({ appId: j.appId, queryAppId: u.searchParams.get('x_app_id'), fpKeys: Object.keys(j.fingerPrint || {}).sort() });
        // 断言 '+' 和 '/' 未被破坏
        if (j.key !== 'AA+BB/CC==' || j.content !== 'DD+EE/FF==') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ result: { code: '400', msg: 'bad base64' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: { code: '200', spesKey: 'SPES-KEY-OK', account: 'test-user' } }));
        return;
      }
      if (u.pathname === '/login1/rest/hwidcenter/spes-login') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': ['hwsso_login=SSO-OK-1; Path=/', 'hwssot3=T3-OK; Path=/'],
        });
        res.end(JSON.stringify({ statusCode: 0, result: { bifactor: false, redirect: '' } }));
        return;
      }

      // OneBox ticket exchange（未登录时 302 到 login1 并带 x_app_id；登录后 302 到 /home 下发 WAPCSRFTOKEN）
      if (u.pathname === '/login/authforword') {
        if (!cookie.includes('hwsso_login=')) {
          res.writeHead(302, { Location: '/login1/?x_app_id=com.example.onebox.app&redirect=%2F' });
          res.end();
          return;
        }
        state.authExchanges += 1;
        res.writeHead(302, { Location: '/home' });
        res.end();
        return;
      }
      if (u.pathname === '/home') {
        res.writeHead(200, {
          'Content-Type': 'text/html',
          'Set-Cookie': `WAPCSRFTOKEN=CSRF-TOK-${state.authExchanges}; Path=/`,
        });
        res.end('<html>onebox home</html>');
        return;
      }
      if (u.pathname === '/loginajax/successinfo') {
        if (!req.headers.csrftoken) { res.writeHead(403); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 200,
          data: { userPermission: { parameter: { realTimeToken: `RT-TOKEN-${state.authExchanges}` } } },
        }));
        return;
      }

      // 模拟一次过期（用于验证自动刷新重试 1 次）
      if (expireOnce && !state.expiredOnceDone && u.pathname.startsWith('/v/')) {
        state.expiredOnceDone = true;
        res.writeHead(302, { Location: '/login/authforword' });
        res.end();
        return;
      }

      // OneBox document HTML pages
      if (u.pathname === '/v/sheetdoc0001') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end("<html><head><title>团队周报台账.xlsx</title></head><body><iframe src='https://clouddrive-sia.example.com/weboffice/office/s/1001_2002?_w_md5=0123456789abcdef0123456789abcdef&_w_link_code=fedcba9876543210fedcba9876543210'></iframe></body></html>");
        return;
      }
      if (u.pathname === '/v/worddoc00002') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end("<html><head><title>架构设计说明.docx</title></head><body><iframe src='https://clouddrive-sia.example.com/weboffice/office/w/1001_3003?_w_md5=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'></iframe></body></html>");
        return;
      }
      if (u.pathname === '/v/pptdoc000003') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end("<html><head><title>季度汇报.pptx</title></head><body><iframe src='https://clouddrive-sia.example.com/weboffice/office/p/1001_4004?_w_md5=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'></iframe></body></html>");
        return;
      }

      // WebOffice open/<openType>
      if (u.pathname === '/weboffice/api/v3/office/file/1001_2002/open/et') {
        try { state.openCalls.push({ type: 'et', body: JSON.parse(bodyStr) }); } catch { /* 忽略 */ }
        const initBuf = makeWorkbookInitBuffer(state.sheets.map(s => ({
          name: s.name,
          active: s.active,
          gridBlocks: s.active ? [makeGridBlock(s.rows, s.topRow || 0, 0)] : null,
        })));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(initBuf);
        return;
      }
      if (u.pathname === '/weboffice/api/v3/office/file/1001_3003/open/word') {
        try { state.openCalls.push({ type: 'word', body: JSON.parse(bodyStr) }); } catch { /* 忽略 */ }
        const initBuf = Buffer.from(codec.encodeFrame({
          docInfo: { title: '架构设计说明' },
          typoInfo: { pageCount: 3 },
          textStream: [{ textRange: [{ text: state.docText }] }],
        }));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(initBuf);
        return;
      }
      if (u.pathname === '/weboffice/api/v3/office/file/1001_4004/open/wpp') {
        try { state.openCalls.push({ type: 'wpp', body: JSON.parse(bodyStr) }); } catch { /* 忽略 */ }
        const initBuf = Buffer.from(codec.encodeFrame({
          curDataVer: 12,
          fontTable: [{ name: '微软雅黑' }, { name: 'Calibri' }],
          slides: state.pptSlides,
        }));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(initBuf);
        return;
      }

      // WebOffice WS token
      if (u.pathname.startsWith('/weboffice/api/v3/office/session/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ token: 'ws-proto-token-999' }));
        return;
      }

      // OneBox Space read-only APIs
      if (u.pathname === '/perfect/user/accountinfo') {
        state.spaceRequests.push({ path: u.pathname, csrf: req.headers.csrftoken });
        if (!req.headers.csrftoken) { res.writeHead(403); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 200, data: { id: 88801 } }));
        return;
      }
      if (u.pathname === '/perfect/folders/list') {
        const p = new URLSearchParams(bodyStr);
        const parentId = Number(p.get('parentId') || 0);
        const pageSize = Number(p.get('pageSize') || 40);
        state.spaceRequests.push({ path: u.pathname, parentId, pageSize, csrf: req.headers.csrftoken });
        const content = (state.spaceTree[parentId] || []).slice(0, pageSize);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 200, data: { content, lastPage: content.length >= (state.spaceTree[parentId] || []).length } }));
        return;
      }
      if (u.pathname === '/perfect/nodes/search') {
        const p = new URLSearchParams(bodyStr);
        const name = p.get('name') || '';
        const pageSize = Number(p.get('pageSize') || 40);
        state.spaceRequests.push({ path: u.pathname, name, pageSize, csrf: req.headers.csrftoken });
        const all = Object.values(state.spaceTree).flat();
        const hits = all.filter(it => it.name.includes(name)).slice(0, pageSize);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 200, data: { content: hits, lastPage: true } }));
        return;
      }

      res.writeHead(404);
      res.end('not found: ' + u.pathname);
    });
  });

  // Real RFC 6455 WebSocket handler for workbook.exec & workbook.query
  const loadedLazySheets = new Set();
  attachWsHandler(mainServer, conn => {
    state.wsHandshakes.push({
      url: conn.req.url,
      proto: conn.req.headers['sec-websocket-protocol'],
      origin: conn.req.headers.origin,
    });
    conn.onMessage = (msg, isBinary) => {
      if (!isBinary) {
        if (msg.includes('session.open')) {
          try { state.wsOpens.push(JSON.parse(msg)); } catch { /* 忽略 */ }
          conn.sendText(JSON.stringify({ event: 'session.open', result: { ok: true } }));
        }
        return;
      }
      const top = codec.decodeFrame(msg);
      const args = top.args ? codec.decodeFrame(top.args) : {};
      if (top.cmd === 'workbook.query') {
        state.wsQueries.push(args);
        const targetOid = args.querySheets?.[0] || args.monitorRangesWhenInit?.objSheet;
        // Sheet 0 has oid 100, Sheet 1 has oid 103 in makeWorkbookInitBuffer
        const targetSheet = targetOid === 103 ? state.sheets[1] : state.sheets[0];
        const isLoadPhase = Array.isArray(args.newBlocks) && args.newBlocks.length === 0;
        if (isLoadPhase) {
          loadedLazySheets.add(targetOid);
          const ackRes = codec.encodeFrame({ curDataVer: 71, blockPointsFill: [] });
          conn.sendBinary(codec.encodeFrame({ event: 'ack', sequence: top.sequence, result: ackRes }));
          return;
        }
        const reqRow = args.newBlocks?.[0]?.row ?? 0;
        // 非活动表首次冷查询返回空 fill，强制触发两阶段懒加载！
        if (!targetSheet.active && !loadedLazySheets.has(targetOid)) {
          const ackRes = codec.encodeFrame({ curDataVer: 70, blockPointsFill: [] });
          conn.sendBinary(codec.encodeFrame({ event: 'ack', sequence: top.sequence, result: ackRes }));
          return;
        }
        const topRow = targetSheet.topRow || 0;
        const blocks = reqRow <= topRow + targetSheet.rows.length
          ? [makeGridBlock(targetSheet.rows, topRow, 0)]
          : [];
        const ackRes = codec.encodeFrame({
          curDataVer: 71,
          blockPointsFill: blocks.length ? [{ areas: [{ cells: { blocks } }] }] : [],
        });
        conn.sendBinary(codec.encodeFrame({ event: 'ack', sequence: top.sequence, result: ackRes }));
        return;
      }
      if (top.cmd === 'workbook.exec') {
        state.wsExecs.push(args);
        for (const c of args.commands || []) {
          if (c.name === 'sheets.add') {
            state.sheets.push({ name: c.param.name, active: false, rows: [] });
          } else if (c.name === 'range.setFormula') {
            const p = c.param;
            const sh = state.sheets.find(s => s.name === p.sheetName) || state.sheets[p.sheetIdx] || state.sheets[0];
            const relRow = p.rowFrom - (sh.topRow || 0);
            if (relRow >= 0) {
              while (sh.rows.length <= relRow) sh.rows.push([]);
              while (sh.rows[relRow].length <= p.colFrom) sh.rows[relRow].push('');
              sh.rows[relRow][p.colFrom] = p.formula;
            }
          }
        }
        const ackRes = codec.encodeFrame({ error: false, denyType: 'noDeny', versions: [{ dataVer: 72, taskVer: 72 }] });
        conn.sendBinary(codec.encodeFrame({ event: 'ack', sequence: top.sequence, result: ackRes }));
      }
    };
  });

  await new Promise(r => mainServer.listen(0, '127.0.0.1', r));
  if (spesOnline) await new Promise(r => spesServer.listen(0, '127.0.0.1', r));
  const mainPort = mainServer.address().port;
  const spesPort = spesOnline ? spesServer.address().port : 1;
  const origin = `http://127.0.0.1:${mainPort}`;
  return {
    state,
    origin,
    wsOrigin: `ws://127.0.0.1:${mainPort}`,
    spesPort,
    close: () => {
      try { mainServer.close(); } catch { /* 已关 */ }
      try { spesServer.close(); } catch { /* 已关 */ }
    },
  };
}

// ---------- 1. URL / SSRF / 编码对抗与策略校验 ----------
test('policy: strict OneBox URL host/scheme/port/path/encoding SSRF protection', () => {
  const ok = policy.checkOneboxUrl('https://onebox.example.com/v/abcdef123456?type=1&sheet=Sheet1#sec', DOMAIN);
  assert.equal(ok.ok, true);
  assert.equal(ok.docId, 'abcdef123456');
  assert.equal(ok.url, 'https://onebox.example.com/v/abcdef123456');
  assert.equal(ok.sheet, 'Sheet1');

  const okShare = policy.checkOneboxUrl('https://onebox.example.com/v/abcdef123456?link_code=0123456789abcdef0123456789abcdef', DOMAIN);
  assert.equal(okShare.ok, true);
  assert.equal(okShare.linkCode, '0123456789abcdef0123456789abcdef');

  const badUrls = [
    'http://onebox.example.com/v/abcdef123456',
    'https://onebox.example.com:8443/v/abcdef123456',
    'https://u:p' + String.fromCharCode(64) + 'onebox.example.com/v/abcdef123456',
    'https://evil.com/v/abcdef123456',
    'https://onebox.example.com.evil.com/v/abcdef123456',
    'https://w3.example.com/v/abcdef123456',
    'https://login.example.com/v/abcdef123456',
    'https://127.0.0.1/v/abcdef123456',
    'https://[::1]/v/abcdef123456',
    'https://localhost/v/abcdef123456',
    'https://onebox.example.com/v/abcdef123456/../../perfect/nodes/delete',
    'https://onebox.example.com/v/..%2f..%2fdelete',
    'https://onebox.example.com/v/%252e%252e%252fdelete',
    'https://onebox.example.com/v/abc\\..\\def',
    'https://onebox.example.com/v/abcdef123456?token=secret123',
    'https://onebox.example.com/v/abcdef123456?code=oauth1',
    'https://onebox.example.com/v/abcdef123456#access_token=abc',
    'https://onebox.example.com/v/abcdef123456;jsessionid=123',
    'https://onebox.example.com/login/authforword',
    'https://onebox.example.com/perfect/nodes/delete',
    'https://onebox.example.com/%ZZ/log%6Fut',
    'file:///C:/Windows/win.ini',
    'not-a-url',
  ];
  for (const u of badUrls) {
    assert.equal(policy.checkOneboxUrl(u, DOMAIN).ok, false, u);
  }
  assert.equal(policy.checkOneboxUrl('https://onebox.example.com/v/abcdef123456', '').reason, 'no-domain');

  // 外域重定向拦截
  assert.equal(policy.checkRedirectTarget('https://onebox.example.com/home', ['onebox.example.com']).ok, true);
  assert.equal(policy.checkRedirectTarget('https://evil.org/steal', ['onebox.example.com']).ok, false);
  assert.equal(policy.checkRedirectTarget('http://onebox.example.com/home', ['onebox.example.com']).ok, false);
  assert.equal(policy.checkRedirectTarget('https://onebox.example.com:8443/home', ['onebox.example.com']).ok, false);
});

test('policy: feature gate matches company target and isolated test override', () => {
  const dist = (target, off) => ({ target, featureEnabled: n => !(off && n === 'oneboxMcp') });
  assert.equal(policy.oneboxMcpEnabled({}, dist('company')), true);
  assert.equal(policy.oneboxMcpEnabled({}, dist('company', true)), false);
  assert.equal(policy.oneboxMcpEnabled({ CLAUDE_HUB_ONEBOX_MCP: '0' }, dist('company')), false);
  assert.equal(policy.oneboxMcpEnabled({}, dist(null)), false);
  assert.equal(policy.oneboxMcpEnabled({ CLAUDE_HUB_ONEBOX_MCP: '1' }, dist(null)), false);
  assert.equal(policy.oneboxMcpEnabled({ CLAUDE_HUB_ONEBOX_MCP: '1', CLAUDE_HUB_DATA_DIR: 'x' }, dist(null)), true);
});

test('policy: write guardrails, range bounds, space args and log redaction', () => {
  // 严禁破坏性写操作
  for (const badOp of ['delete', 'delete_sheet', 'clear_sheet', 'delete_file', 'share', '']) {
    assert.equal(policy.validateWriteArgs({ op: badOp, rows: [['x']] }).reason, 'disallowed-op', badOp);
  }
  // 单次超 2000 单元格拒绝
  const bigRows = Array.from({ length: 41 }, () => Array.from({ length: 50 }, () => 'v')); // 2050 cells
  assert.equal(policy.validateWriteArgs({ op: 'write_range', startCell: 'A1', rows: bigRows }).reason, 'write-limit');
  // 2000 单元格边界放行
  const exactRows = Array.from({ length: 40 }, () => Array.from({ length: 50 }, () => 'v'));
  assert.equal(policy.validateWriteArgs({ op: 'write_range', startCell: 'A1', rows: exactRows }).ok, true);
  // create_sheet 名称校验
  assert.equal(policy.validateWriteArgs({ op: 'create_sheet', sheet: 'Bad/Name' }).reason, 'bad-sheet');
  assert.equal(policy.validateWriteArgs({ op: 'create_sheet', sheet: '新统计表' }).ok, true);
  // read range 超限拦截
  assert.throws(() => policy.parseRange('A1:Z300'), /超过单次上限/);
  assert.equal(policy.parseRange('B2:D4').cells, 9);
  // space 路径穿越拦截与 50 条上限钳制
  assert.equal(policy.validateSpaceListArgs({ path: '/a/../b' }).reason, 'bad-path');
  assert.equal(policy.validateSpaceListArgs({ limit: 999 }).limit, 50);
  // 200 KB 上限截断
  const bigText = '汉'.repeat(100000); // 300 KB UTF-8
  const tr = policy.truncateTextByBytes(bigText, policy.MAX_READ_BYTES);
  assert.equal(tr.truncated, true);
  assert.ok(Buffer.byteLength(tr.text, 'utf8') <= policy.MAX_READ_BYTES);
  // 日志脱敏
  const safeMsg = policy.redactForLog('fail https://onebox.example.com/v/abc?x=1 WAPCSRFTOKEN=secret123 xUserToken=tok999');
  assert.ok(!safeMsg.includes('secret123') && !safeMsg.includes('tok999') && !safeMsg.includes('onebox.example.com'));
});

// ---------- 2. TLV 二进制帧编解码往返与安全防御 ----------
test('codec: TLV binary round-trip for primitives, nested objects, arrays, ObjRef, Float64, sliced Buffer and safety guards', () => {
  const slab = Buffer.from('XXXXhello-tlvYYYY', 'utf8');
  const sliced = slab.subarray(4, 13); // byteOffset > 0 (Node Buffer slab slice)
  const payload = {
    cmd: 'workbook.exec',
    sequence: 42,
    smallInt: -12,
    midInt: 30000,
    bigInt: 1000000,
    dbl: 3.1415926,
    forcedDbl: new codec.Float64(7),
    flagTrue: true,
    flagFalse: false,
    title: '无线算法排期 🚀',
    refSmall: new codec.ObjRef(12345),
    refBig: new codec.ObjRef(5000000000),
    nested: { a: [1, 300, 100000], b: ['甲', '乙'], empty: [] },
    items: [{ k: 'x', v: 1 }, { k: 'y', v: 2 }],
    matrix: [[1, 2], [3, 4]],
    raw: sliced,
  };
  const encoded = codec.encodeFrame(payload);
  const decoded = codec.decodeFrame(encoded);
  assert.equal(decoded.cmd, 'workbook.exec');
  assert.equal(decoded.sequence, 42);
  assert.equal(decoded.smallInt, -12);
  assert.equal(decoded.midInt, 30000);
  assert.equal(decoded.bigInt, 1000000);
  assert.ok(Math.abs(decoded.dbl - 3.1415926) < 1e-9);
  assert.equal(decoded.forcedDbl, 7);
  assert.equal(decoded.flagTrue, true);
  assert.equal(decoded.flagFalse, false);
  assert.equal(decoded.title, '无线算法排期 🚀');
  assert.equal(decoded.refSmall, 12345);
  assert.equal(decoded.refBig, 5000000000);
  assert.equal(decoded.__objRefers.length, 2);
  assert.deepEqual(decoded.nested.a, [1, 300, 100000]);
  assert.deepEqual(decoded.nested.b, ['甲', '乙']);
  assert.deepEqual(decoded.nested.empty, []);
  assert.deepEqual(decoded.items, [{ k: 'x', v: 1 }, { k: 'y', v: 2 }]);
  assert.deepEqual(decoded.matrix, [[1, 2], [3, 4]]);
  assert.equal(Buffer.from(decoded.raw).toString('utf8'), 'hello-tlv');

  // 畸形截断帧抛受控错不崩溃
  assert.throws(() => codec.decodeFrame(new Uint8Array(encoded).subarray(0, 6)), /越界/);

  // 混合类型数组不抛 const 赋值异常
  const mixed = codec.decodeFrame(codec.encodeFrame({ bad: ['str', 123] }));
  assert.deepEqual(mixed.bad, []);

  // SPES5 原生表单解析保留 Base64 '+' 与 '/'
  const form = parseRawFormPairs('version=v3&enablePwFree=w3login&key=A+B/C==&content=X+Y/Z=');
  assert.equal(form.key, 'A+B/C==');
  assert.equal(form.content, 'X+Y/Z=');

  // Cookie Jar 域隔离与不跨站注入
  const jar = new MemoryCookieJar();
  jar.ingestSetCookie(['a=1; Domain=.example.com', 'evil=2; Domain=.other.com'], 'login.example.com');
  assert.match(jar.forHost('onebox.example.com'), /a=1/);
  assert.doesNotMatch(jar.forHost('other.com'), /evil=2/);
});

// ---------- 3. SPES5 四步免密 + 真实 Mock HTTP/WS 端到端读写与安全护栏 ----------
test('end-to-end mock OneBox HTTP + WS: SPES5 auth, xls read/lazy-read/write_range/append_rows/create_sheet, doc/ppt read, guardrails and space list', async t => {
  const mock = await startMockOneboxStack({ spesOnline: true });
  t.after(() => mock.close());

  const client = new OneboxClient({
    domain: () => DOMAIN,
    allowTestOrigins: true,
    spesPorts: [mock.spesPort],
    spesHost: '127.0.0.1',
    spesScheme: 'http',
    endpoints: {
      oneboxOrigin: mock.origin,
      webofficeOrigin: mock.origin,
      webofficeWsOrigin: mock.wsOrigin,
      loginOrigin: mock.origin,
    },
  });
  t.after(() => client.close());

  // 1) 活动表格读取（触发 SPES5 四步免密 + authforword + successinfo）
  const r1 = await client.readDocument({ docId: 'sheetdoc0001', url: `${mock.origin}/v/sheetdoc0001`, range: 'A1:C3' });
  assert.equal(r1.ok, true);
  assert.equal(r1.via, 'spes5');
  assert.equal(r1.docType, 'xls');
  assert.equal(r1.sheet, '汇总表');
  assert.deepEqual(r1.sheets, ['汇总表', '明细表']);
  assert.equal(r1.lazy, false);
  assert.deepEqual(r1.rows, [
    ['项目', '负责人', '进度'],
    ['无线AI', '成员A', '80'],
    ['云文档', '成员B', '95'],
  ]);
  // 验证 SPES5 优先打 /getSpesInfo v3 且带齐 Origin + Referer 与大写 sTimeStamp，
  // 且 Step 0 经 /login/authforword 提取 x_app_id 并向 spes-verify 携带标准 idss_fp 指纹骨架
  assert.equal(mock.state.spesCalls.length, 1);
  assert.equal(mock.state.spesCalls[0].url, '/getSpesInfo');
  assert.ok(mock.state.spesCalls[0].headers.origin && mock.state.spesCalls[0].headers.referer);
  assert.match(mock.state.spesCalls[0].body, /sTimeStamp=/);
  assert.equal(mock.state.spesVerifies[0].appId, 'com.example.onebox.app');
  assert.equal(mock.state.spesVerifies[0].queryAppId, 'com.example.onebox.app');
  assert.deepEqual(mock.state.spesVerifies[0].fpKeys, ['cid', 'data', 'meta', 'version']);

  // 2) 非活动表懒加载（验证两阶段 workbook.query 与 topRow=5 绝对行号计算）
  const rLazy = await client.readDocument({ docId: 'sheetdoc0001', url: `${mock.origin}/v/sheetdoc0001`, sheet: '明细表', range: 'A6:C7' });
  assert.equal(rLazy.ok, true);
  assert.equal(rLazy.lazy, true);
  assert.equal(rLazy.sheet, '明细表');
  assert.deepEqual(rLazy.rows, [
    ['指标', '基线', '目标'],
    ['时延ms', '1200', '300'],
  ]);
  assert.ok(mock.state.wsHandshakes.length >= 1);
  assert.equal(mock.state.wsHandshakes[0].proto, 'ws-proto-token-999');
  assert.equal(mock.state.wsHandshakes[0].origin, mock.origin);

  // 3) 表格 write_range 写入 + 回读核验
  const w1 = await client.writeSpreadsheet({
    docId: 'sheetdoc0001', url: `${mock.origin}/v/sheetdoc0001`,
    op: 'write_range', sheet: '汇总表', startCell: 'B2', startRow: 1, startCol: 1,
    rows: [['成员A-更新', '100']], totalCells: 2,
  });
  assert.equal(w1.ok, true);
  assert.equal(w1.writtenCells, 2);
  const rAfterWrite = await client.readDocument({ docId: 'sheetdoc0001', url: `${mock.origin}/v/sheetdoc0001`, range: 'A2:C2' });
  assert.deepEqual(rAfterWrite.rows, [['无线AI', '成员A-更新', '100']]);

  // 4) 表格 append_rows（验证 startCell="B1" 按列 B=1 追加到表尾第 4 行，修复上游 {row:startCol} bug！）
  const wAppend = await client.writeSpreadsheet({
    docId: 'sheetdoc0001', url: `${mock.origin}/v/sheetdoc0001`,
    op: 'append_rows', sheet: '汇总表', startCell: 'B1', startRow: 0, startCol: 1,
    rows: [['成员C', '60']], totalCells: 2,
  });
  assert.equal(wAppend.ok, true);
  assert.equal(wAppend.startCell, 'B4');
  const rAfterAppend = await client.readDocument({ docId: 'sheetdoc0001', url: `${mock.origin}/v/sheetdoc0001`, range: 'A4:C4' });
  assert.deepEqual(rAfterAppend.rows, [['', '成员C', '60']]);

  // 5) 表格 create_sheet（验证新建工作表 + 重名拦截）
  const wCreate = await client.writeSpreadsheet({
    docId: 'sheetdoc0001', url: `${mock.origin}/v/sheetdoc0001`,
    op: 'create_sheet', sheet: 'Q4追踪',
  });
  assert.equal(wCreate.ok, true);
  const wDup = await client.writeSpreadsheet({
    docId: 'sheetdoc0001', url: `${mock.origin}/v/sheetdoc0001`,
    op: 'create_sheet', sheet: 'Q4追踪',
  });
  assert.equal(wDup.ok, false);
  assert.equal(wDup.code, 'sheet-exists');

  // 6) Word 文档只读读取（含字数/词数/段落统计）
  const rDoc = await client.readDocument({ docId: 'worddoc00002', url: `${mock.origin}/v/worddoc00002` });
  assert.equal(rDoc.ok, true);
  assert.equal(rDoc.docType, 'doc');
  assert.match(rDoc.text, /第一段：OneBox 在线文档正文内容/);
  assert.equal(rDoc.stats.paragraphCount, 2);
  assert.ok(rDoc.stats.wordCount > 10);

  // 7) PPT 幻灯片只读读取（各页文本大纲）
  const rPpt = await client.readDocument({ docId: 'pptdoc000003', url: `${mock.origin}/v/pptdoc000003` });
  assert.equal(rPpt.ok, true);
  assert.equal(rPpt.docType, 'ppt');
  assert.equal(rPpt.slideCount, 2);
  assert.match(rPpt.outline, /封面：年度规划[\s\S]*核心架构/);

  // 8) 硬安全护栏：拒绝向 Word / PPT 写入
  for (const docId of ['worddoc00002', 'pptdoc000003']) {
    const refused = await client.writeSpreadsheet({
      docId, url: `${mock.origin}/v/${docId}`,
      op: 'write_range', startCell: 'A1', startRow: 0, startCol: 0, rows: [['x']], totalCells: 1,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'unsupported-write-type');
  }

  // 9) 云空间只读列表、按路径下钻、50 条硬上限与关键词检索
  const spRoot = await client.listSpace({});
  assert.equal(spRoot.ok, true);
  assert.equal(spRoot.mode, 'list');
  assert.equal(spRoot.count, 2);
  assert.equal(spRoot.items[1].url, `${mock.origin}/v/aaa111222333`);

  const spSub = await client.listSpace({ segments: ['研发资料', '周报'], limit: 999 });
  assert.equal(spSub.ok, true);
  assert.equal(spSub.count, 50); // 60 条被严格截断到 50 条上限
  assert.equal(spSub.truncated, true);

  const spSearch = await client.listSpace({ query: '第1周' });
  assert.equal(spSearch.ok, true);
  assert.equal(spSearch.mode, 'search');
  assert.ok(spSearch.items.some(it => it.name === '第1周汇报.docx'));
});

test('auth fallback to cookieProvider / w3LoginCenter, auto-refresh once on expiry, and clear need-login message when unauthenticated', async t => {
  const mock = await startMockOneboxStack({ spesOnline: false, expireOnce: true });
  t.after(() => mock.close());

  let providerCalls = 0;
  const client = new OneboxClient({
    domain: () => DOMAIN,
    allowTestOrigins: true,
    spesPorts: [1],
    tcpProbe: async () => false,
    cookieProvider: async () => {
      providerCalls += 1;
      return [{ name: 'hwsso_login', value: 'SSO-FROM-CENTER', domain: '.127.0.0.1' }];
    },
    endpoints: { oneboxOrigin: mock.origin, webofficeOrigin: mock.origin, webofficeWsOrigin: mock.wsOrigin, loginOrigin: mock.origin },
  });
  t.after(() => client.close());

  // 首次读 /v/ 命中 302 过期 → 自动刷新重试 1 次后成功！
  const r = await client.readDocument({ docId: 'worddoc00002', url: `${mock.origin}/v/worddoc00002` });
  assert.equal(r.ok, true);
  assert.equal(r.via, 'cookie-provider');
  assert.equal(providerCalls, 2);

  // 未登录且无回退时返回清晰人话指引
  const unauthSvc = new OneboxMcpService({
    domain: () => DOMAIN,
    logger: quiet,
    allowInsecureTestOrigin: true,
    testHosts: ['127.0.0.1'],
    clientOpts: {
      tcpProbe: async () => false,
      endpoints: { oneboxOrigin: mock.origin, webofficeOrigin: mock.origin, webofficeWsOrigin: mock.wsOrigin, loginOrigin: mock.origin },
    },
  });
  t.after(() => unauthSvc.close());
  const fail = await unauthSvc.read({ url: `${mock.origin}/v/worddoc00002`, callerSessionId: 'u1' });
  assert.equal(fail.ok, false);
  assert.equal(fail.code, 'need-login');
  assert.equal(fail.needsLogin, true);
  assert.match(fail.message, /登录 W3/);
  assert.match(fail.message, /xGate/);
});

// ---------- 4. 会话资格隔离、通行证、限流、物化、注入链与 JSON-RPC stdio 闭环 ----------
test('service: eligibleSession isolation, per-session constant-time pass, revoke, bounded maps and rate limits', async () => {
  assert.equal(eligibleSession({ kind: 'claude', opts: {} }), true);
  assert.equal(eligibleSession({ kind: 'claude-resume', opts: {} }), true);
  assert.equal(eligibleSession({ kind: 'claude', opts: { hubTeamMember: true } }), true);
  assert.equal(eligibleSession({ kind: 'deepseek-legacy', opts: {} }), true);
  assert.equal(eligibleSession({ kind: 'deepseek-acp', opts: {} }), true);
  assert.equal(eligibleSession({ kind: 'claude', opts: { purpose: 'relay' } }), false);
  assert.equal(eligibleSession({ kind: 'claude', opts: { meetingId: 'm1' } }), false);
  assert.equal(eligibleSession({ kind: 'claude', opts: { autonomous: true } }), false);
  assert.equal(eligibleSession({ kind: 'claude', opts: { visitorAccess: 'readonly' } }), false);
  assert.equal(eligibleSession({ kind: 'codeagent', opts: { codeagentRemote: { host: 'x' } } }), false);
  assert.equal(eligibleSession({ kind: 'powershell', opts: {} }), false);

  const logs = [];
  const fakeClient = {
    readDocument: async () => ({ ok: true, via: 'spes5', docType: 'doc', text: '绝密正文不应出现在日志', totalChars: 11, stats: {} }),
    writeSpreadsheet: async () => ({ ok: true, via: 'spes5', op: 'write_range', writtenCells: 1 }),
    listSpace: async () => ({ ok: true, via: 'spes5', mode: 'list', count: 0, items: [] }),
    close() {},
  };
  // 默认 writeEnabled 为 false：拦截所有写操作并返回清晰设置引导，不触碰底层 client
  let writeTouched = 0;
  const guardedClient = { ...fakeClient, writeSpreadsheet: async () => { writeTouched += 1; return { ok: true }; } };
  const defaultReadOnlySvc = new OneboxMcpService({ domain: () => DOMAIN, client: guardedClient, logger: quiet });
  const blocked = await defaultReadOnlySvc.writeSheet({ url: 'https://onebox.example.com/v/abcdef123456', op: 'write_range', rows: [['v']], callerSessionId: 'ro' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'write-disabled');
  assert.match(blocked.message, /设置 → 性能与组件 → 功能与组件 → 可选功能/);
  assert.match(blocked.message, /OneBox 在线表格写入/);
  assert.equal(writeTouched, 0);

  const svc = new OneboxMcpService({ domain: () => DOMAIN, client: fakeClient, writeEnabled: true, logger: { log: l => logs.push(l) }, rateMax: 3, writeRateMax: 2 });
  svc.bridge = { url: 'http://127.0.0.1:1/tool' };
  svc.endpointFile = 'E';

  // 会话计划合并与 {} 否决
  const merged = svc.sessionPlan({ kind: 'claude', opts: { id: 's1' } }, { mcp: [{ name: 'w3_reader' }], env: { A: '1' } });
  assert.deepEqual(merged.mcp.map(e => e.name), ['w3_reader', 'onebox_doc']);
  assert.equal(merged.env.A, '1');
  const veto = {};
  assert.equal(svc.sessionPlan({ kind: 'claude', opts: { id: 's1' } }, veto), veto);

  // 通行证恒定时间匹配、回收与上限
  const pA = svc.passFor('a');
  assert.match(pA, /^[a-f0-9]{48}$/);
  assert.equal(svc.identityOf('Bearer ' + pA), 'a');
  assert.equal(svc.identityOf('Bearer ' + pA.toUpperCase()), null);
  assert.equal(svc.identityOf('Bearer ' + '0'.repeat(48)), null);
  svc.revokeSession('a');
  assert.equal(svc.identityOf('Bearer ' + pA), null);
  for (let i = 0; i < 520; i += 1) svc.passFor('s' + i);
  assert.ok(svc.passes.size <= 500);

  // 限流 + 日志不泄露正文与 URL
  const r1 = await svc.read({ url: 'https://onebox.example.com/v/abcdef123456', callerSessionId: 'rl' });
  const r2 = await svc.writeSheet({ url: 'https://onebox.example.com/v/abcdef123456', op: 'write_range', rows: [['v']], callerSessionId: 'rl' });
  const r3 = await svc.writeSheet({ url: 'https://onebox.example.com/v/abcdef123456', op: 'write_range', rows: [['v']], callerSessionId: 'rl' });
  const r4 = await svc.writeSheet({ url: 'https://onebox.example.com/v/abcdef123456', op: 'write_range', rows: [['v']], callerSessionId: 'rl' });
  assert.deepEqual([r1.ok, r2.ok, r3.ok, r4.ok], [true, true, true, false]);
  assert.equal(r4.code, 'rate-limited');
  assert.ok(logs.every(line => !line.includes('绝密正文') && !line.includes('abcdef123456')));
});

test('MCP stdio round trip with real-disk mcp.js materialization, JSON-RPC tools/list + tools/call, and half-start rollback', async t => {
  // 半启动失败不残留脏状态
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onebox-mcp-bad-'));
  t.after(() => fs.rmSync(badDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(badDir, 'onebox-mcp'), 'file-blocking-dir');
  const badSvc = new OneboxMcpService({ dataDir: badDir, logger: quiet });
  await assert.rejects(badSvc.start());
  assert.equal(badSvc.bridge, null);

  // 完整闭环：Mock OneBox HTTP+WS ↔ OneboxMcpService（默认只读、动态开关 writeEnabled） ↔ 真实磁盘物化 mcp.js ↔ stdio JSON-RPC
  const mock = await startMockOneboxStack({ spesOnline: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onebox-mcp-e2e-'));
  let writeFlag = false;
  const svc = new OneboxMcpService({
    dataDir: dir,
    domain: () => DOMAIN,
    logger: quiet,
    writeEnabled: () => writeFlag,
    allowInsecureTestOrigin: true,
    testHosts: ['127.0.0.1'],
    clientOpts: {
      spesPorts: [mock.spesPort],
      spesHost: '127.0.0.1',
      spesScheme: 'http',
      endpoints: { oneboxOrigin: mock.origin, webofficeOrigin: mock.origin, webofficeWsOrigin: mock.wsOrigin, loginOrigin: mock.origin },
    },
  });
  await svc.start();
  const entry = svc.mcpEntry('sess-mcp-1');
  assert.equal(entry.name, 'onebox_doc');
  assert.equal(entry.args[0], path.join(dir, 'onebox-mcp', 'mcp.js'));
  assert.ok(fs.existsSync(entry.args[0]));
  assert.equal(fs.readFileSync(entry.args[0], 'utf8'), fs.readFileSync(path.join(__dirname, '..', 'core', 'onebox-mcp', 'mcp.js'), 'utf8'));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'onebox-mcp')).filter(f => f.endsWith('.tmp')), []);
  const endpointJson = JSON.parse(fs.readFileSync(entry.env.HUB_ONEBOX_MCP_ENDPOINT, 'utf8'));
  assert.deepEqual(Object.keys(endpointJson), ['url']);

  const child = spawn(process.execPath, entry.args, {
    env: { ...process.env, ...entry.env },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const replies = new Map();
  let buf = '';
  child.stdout.on('data', d => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, idx));
      buf = buf.slice(idx + 1);
      replies.set(m.id, m);
    }
  });
  const ask = (id, method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((res, rej) => {
      const t0 = Date.now();
      const tick = () => (replies.has(id) ? res(replies.get(id)) : (Date.now() - t0 > 15000 ? rej(new Error('no reply')) : setTimeout(tick, 20)));
      tick();
    });
  };
  try {
    assert.equal((await ask(1, 'initialize', {})).result.serverInfo.name, 'onebox-mcp');
    // 默认 writeFlag=false：tools/list 仅暴露只读工具，强制调用写入返回 write-disabled
    const listedOff = (await ask(2, 'tools/list', {})).result.tools.map(x => x.name);
    assert.deepEqual(listedOff, ['onebox_read', 'onebox_space_list']);

    const refusedOff = (await ask(21, 'tools/call', {
      name: 'onebox_sheet_write',
      arguments: { url: `${mock.origin}/v/sheetdoc0001`, op: 'write_range', startCell: 'A2', rows: [['禁止写入']] },
    })).result;
    assert.equal(refusedOff.isError, true);
    assert.match(refusedOff.content[0].text, /write-disabled/);
    assert.match(refusedOff.content[0].text, /OneBox 在线表格写入/);

    // 运行期动态打开开关（不重启 mcp.js 子进程）：tools/list 立即暴露 onebox_sheet_write 且写入即时生效
    writeFlag = true;
    const toolsOn = (await ask(22, 'tools/list', {})).result.tools;
    assert.deepEqual(toolsOn.map(x => x.name), ['onebox_read', 'onebox_sheet_write', 'onebox_space_list']);
    const writeTool = toolsOn.find(x => x.name === 'onebox_sheet_write');
    assert.equal(writeTool.annotations.destructiveHint, true);
    assert.equal(writeTool.inputSchema.properties.allowFormula.type, 'boolean');

    // tools/call: onebox_read
    const readRes = (await ask(3, 'tools/call', {
      name: 'onebox_read',
      arguments: { url: `${mock.origin}/v/sheetdoc0001`, range: 'A1:C2' },
    })).result;
    assert.ok(!readRes.isError);
    assert.match(readRes.content[0].text, /无线AI/);
    assert.ok(!readRes.content[0].text.includes(entry.env.HUB_ONEBOX_MCP_PASS));

    // tools/call: onebox_sheet_write（开关已开）
    const writeRes = (await ask(4, 'tools/call', {
      name: 'onebox_sheet_write',
      arguments: { url: `${mock.origin}/v/sheetdoc0001`, op: 'write_range', startCell: 'A2', rows: [['无线AI-v2']] },
    })).result;
    assert.ok(!writeRes.isError);
    assert.match(writeRes.content[0].text, /"writtenCells": 1/);

    // tools/call: onebox_space_list
    const spaceRes = (await ask(5, 'tools/call', {
      name: 'onebox_space_list',
      arguments: { query: '汇报', limit: 5 },
    })).result;
    assert.ok(!spaceRes.isError);
    assert.match(spaceRes.content[0].text, /第1周汇报\.docx/);

    // tools/call: 拒绝对 Word 写入
    const badWrite = (await ask(6, 'tools/call', {
      name: 'onebox_sheet_write',
      arguments: { url: `${mock.origin}/v/worddoc00002`, op: 'write_range', startCell: 'A1', rows: [['x']] },
    })).result;
    assert.equal(badWrite.isError, true);
    assert.match(badWrite.content[0].text, /unsupported-write-type/);

    // 运行期再次关闭开关：tools/list 立即收起写工具，后续写入立刻被拦截
    writeFlag = false;
    const listedOffAgain = (await ask(7, 'tools/list', {})).result.tools.map(x => x.name);
    assert.deepEqual(listedOffAgain, ['onebox_read', 'onebox_space_list']);
    const refusedAgain = (await ask(8, 'tools/call', {
      name: 'onebox_sheet_write',
      arguments: { url: `${mock.origin}/v/sheetdoc0001`, op: 'write_range', startCell: 'A2', rows: [['再次禁止']] },
    })).result;
    assert.equal(refusedAgain.isError, true);
    assert.match(refusedAgain.content[0].text, /write-disabled/);

    // 通行证校验：空或伪造 Bearer 一律 403
    const post = auth => fetch(endpointJson.url, {
      method: 'POST',
      headers: { ...(auth ? { Authorization: auth } : {}), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'onebox_space_list', arguments: {} }),
    });
    assert.equal((await post('')).status, 403);
    assert.equal((await post('Bearer ' + 'ab'.repeat(24))).status, 403);
    assert.equal((await post('Bearer ' + entry.env.HUB_ONEBOX_MCP_PASS)).status, 200);
  } finally {
    child.kill();
    svc.close();
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('injection chain: Claude / Codex / DSH (failOnStartupError:false) mount onebox_doc and w3_reader as one hub_tools process', t => {
  const { SessionManager } = require('../core/session-manager');
  const acp = require('../core/acp-profiles');
  const proxy = require('../core/company-model-proxy');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onebox-mcp-chain-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = root;
  t.after(() => {
    if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const svc = new OneboxMcpService({ domain: () => DOMAIN, logger: quiet });
  svc.bridge = { url: 'http://127.0.0.1:1/tool' };
  svc.endpointFile = path.join(root, 'endpoint.json');
  const prior = { mcp: [{ name: 'w3_reader', acp: true, command: process.execPath, args: ['w3.js'], env: {} }] };
  const holder = { extraMcpProvider: req => svc.sessionPlan(req, prior) };

  const claude = SessionManager.prototype._withExtraMcp.call(holder, 'claude', { id: 'c1' });
  // w3_reader 与 onebox_doc 合成一个 hub_tools 进程（包2#1）：参数依次是合并脚本、w3 脚本、OneBox 脚本。
  const claudeServers = JSON.parse(fs.readFileSync(claude.mcpConfigFile, 'utf8')).mcpServers;
  assert.deepEqual(Object.keys(claudeServers), ['hub_tools']);
  assert.deepEqual(claudeServers.hub_tools.args.slice(1).map(a => path.basename(a)), ['w3.js', 'mcp.js']);
  assert.ok(claudeServers.hub_tools.env.HUB_ONEBOX_MCP_PASS);

  const codex = SessionManager.prototype._withExtraMcp.call(holder, 'codex', { id: 'x1' });
  assert.deepEqual(codex.codexPinnedMcpEntries.map(e => e.name), ['hub_tools']);

  const dsh = SessionManager.prototype._withExtraMcp.call(holder, 'deepseek-acp', { id: 'd1' });
  assert.deepEqual(dsh.extraAcpMcpServers.map(s => s.name), ['hub_tools']);

  // DSH TUI 启动补丁：hub_tools 标记 failOnStartupError: false 且外层继承的 HUB_ONEBOX_MCP_PASS 被清掉
  const data = path.join(root, 'data');
  fs.mkdirSync(proxy.proxyDir(data), { recursive: true });
  fs.writeFileSync(proxy.endpointFile(data), JSON.stringify({ port: 18080, key: 'a'.repeat(40) }));
  fs.mkdirSync(path.join(data, 'api-gateway'), { recursive: true });
  fs.writeFileSync(path.join(data, 'api-gateway', 'gateway.json'), JSON.stringify({ encryptedKey: 'x', models: ['m1'], model: 'm1' }));
  const entry = path.join(root, 'dsh.js'); fs.writeFileSync(entry, '');
  const node = path.join(root, 'node.exe'); fs.writeFileSync(node, '');
  const bridgeDir = path.join(root, 'bridge'); fs.mkdirSync(bridgeDir); fs.writeFileSync(path.join(bridgeDir, 'package.json'), '{}');
  const mods = path.join(root, 'mods'); fs.mkdirSync(mods);
  const config = { companyCli: true, dshBackend: 'proxy', dshUpstream: 'gateway', acp: { nodePath: node, providers: { 'deepseek-acp': { entryPath: entry, bridgePath: bridgeDir } } } };
  const built = acp.buildAcpOptions('deepseek-acp', {
    id: 's1', cwd: root, model: 'm1',
    dshCliRuntime: { modules: mods, tuiPackage: 'x' },
    extraAcpMcpServers: dsh.extraAcpMcpServers,
  }, config, data, { HUB_ONEBOX_MCP_PASS: 'leaked-from-parent' });
  assert.equal(built.launch.env.HUB_ONEBOX_MCP_PASS, undefined);
  const patchFile = built.launch.args[built.launch.args.indexOf('--patch') + 1];
  const yaml = fs.readFileSync(patchFile, 'utf8').replace(/\s+/g, ' ');
  assert.match(yaml, /"serverName": "hub_tools", "failOnStartupError": false/);
});

// ---------- 5. 主审 m18 返工回归：P1-1 超时/响应上限、P1-2 稀疏大 range 块级去重、4 项安全加固 ----------
test('P1-1: slow-drip HTTP abort, HTTP maxResponseBytes cap, WS handshake/command abort, and service queue recovery', async t => {
  const hungSockets = [];
  const slowServer = http.createServer((req, res) => {
    if (req.url === '/drip') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      const iv = setInterval(() => {
        if (!res.destroyed) res.write('a');
        else clearInterval(iv);
      }, 40);
      res.on('close', () => clearInterval(iv));
      return;
    }
    if (req.url === '/huge') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.alloc(4096, 65));
      return;
    }
    if (req.url.startsWith('/weboffice/api/v3/office/session/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'ws-slow-tok' }));
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });
  // Upgrade handler: /ws-hang-handshake 永远不回复 session.open；/ws-hang-cmd 回复 session.open 但永不 ack
  slowServer.on('upgrade', (req, socket) => {
    hungSockets.push(socket);
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const proto = String(req.headers['sec-websocket-protocol'] || '').split(',')[0].trim();
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      ...(proto ? [`Sec-WebSocket-Protocol: ${proto}`] : []),
      '\r\n',
    ].join('\r\n'));
    if (req.url.includes('office_type=et')) {
      // 模拟握手成功但后续命令永不回复
      socket.once('data', () => {
        socket.write(buildWsFrame(Buffer.from(JSON.stringify({ event: 'session.open', result: { ok: true } })), 0x1));
      });
    }
  });
  await new Promise(r => slowServer.listen(0, '127.0.0.1', r));
  const port = slowServer.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const wsOrigin = `ws://127.0.0.1:${port}`;
  t.after(() => {
    for (const s of hungSockets) { try { s.destroy(); } catch { /* 已关 */ } }
    slowServer.close();
  });

  const client = new OneboxClient({
    domain: () => DOMAIN,
    allowTestOrigins: true,
    httpTimeoutMs: 1200,
    wsTimeoutMs: 5000,
    maxResponseBytes: 1024,
    endpoints: { oneboxOrigin: origin, webofficeOrigin: origin, webofficeWsOrigin: wsOrigin, loginOrigin: origin },
  });
  t.after(() => client.close());

  // 1) 慢滴灌 HTTP 被 AbortSignal 立刻中断，不靠空闲超时拖死
  const t0 = Date.now();
  await assert.rejects(
    client._rawRequest(`${origin}/drip`, { signal: AbortSignal.timeout(180), timeoutMs: 5000 }),
    err => err && (err.name === 'AbortError' || err.name === 'TimeoutError')
  );
  assert.ok(Date.now() - t0 < 1000, '慢滴灌应在 AbortSignal 触发后立即中断');

  // 2) 超出 maxResponseBytes 立即拒绝
  await assert.rejects(
    client._rawRequest(`${origin}/huge`, { timeoutMs: 3000 }),
    /响应体超过上限/
  );

  // 3) 挂起的 WebSocket 握手被 AbortSignal 立即中断
  const fakeAuth = {
    env: client.resolveEnv(),
    jar: new MemoryCookieJar(),
    xUserToken: '{}',
  };
  const t1 = Date.now();
  await assert.rejects(
    client.openWsSession(fakeAuth, {
      fileId: '1_2', connid: 'c1', W: 'a=1', openType: 'word',
      info: { sheetOid: 1, sheetIdx: 0, sheetName: 'S1', dataVer: 1, taskVer: 1 },
      signal: AbortSignal.timeout(180),
    }),
    err => err && err.name === 'AbortError'
  );
  assert.ok(Date.now() - t1 < 1000, '挂起 WS 握手应在 AbortSignal 后立即失败');

  // 4) 已建立 WS 会话上的挂起命令被外部 AbortSignal 立刻中断（failAllPending + ws.close）
  const ac = new AbortController();
  const wsSess = await client.openWsSession(fakeAuth, {
    fileId: '1_2', connid: 'c2', W: 'a=1', openType: 'et',
    info: { sheetOid: 1, sheetIdx: 0, sheetName: 'S1', dataVer: 1, taskVer: 1 },
    signal: ac.signal,
  });
  setTimeout(() => ac.abort(new Error('cancel-cmd')), 120);
  const t2 = Date.now();
  await assert.rejects(wsSess.exec([codec.buildSheetAddCommand('X')]), err => err && err.name === 'AbortError');
  assert.ok(Date.now() - t2 < 1000, '挂起 WS 命令应在 AbortSignal 后立刻释放');
  wsSess.close();

  // 5) Service 级总超时能打断卡死调用且释放串行队列给后续请求
  let callCount = 0;
  const svc = new OneboxMcpService({
    domain: () => DOMAIN,
    logger: quiet,
    totalMs: 250,
    client: {
      readDocument: async ({ signal }) => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
          });
        }
        return { ok: true, via: 'spes5', docType: 'doc', text: '队列已恢复', totalChars: 5, stats: {} };
      },
      writeSpreadsheet: async () => ({ ok: true }),
      listSpace: async () => ({ ok: true, items: [] }),
      close() {},
    },
  });
  t.after(() => svc.close());
  const pFirst = svc.read({ url: 'https://onebox.example.com/v/abcdef123456', callerSessionId: 'q1' });
  const pSecond = svc.read({ url: 'https://onebox.example.com/v/abcdef123456', callerSessionId: 'q2' });
  const [res1, res2] = await Promise.all([pFirst, pSecond]);
  assert.equal(res1.ok, false);
  assert.equal(res1.code, 'timeout');
  assert.equal(res2.ok, true);
  assert.equal(res2.text, '队列已恢复');
});

test('P1-2: sparse large range deduplicates 64x32 block lazy queries (no per-cell WS storm)', async t => {
  const mock = await startMockOneboxStack({ spesOnline: true });
  t.after(() => mock.close());

  const client = new OneboxClient({
    domain: () => DOMAIN,
    allowTestOrigins: true,
    spesPorts: [mock.spesPort],
    spesHost: '127.0.0.1',
    spesScheme: 'http',
    endpoints: { oneboxOrigin: mock.origin, webofficeOrigin: mock.origin, webofficeWsOrigin: mock.wsOrigin, loginOrigin: mock.origin },
  });
  t.after(() => client.close());

  // 活动表只有 3×3 数据，但请求 190×26 = 4940 格大 range（覆盖 3 个 64×32 块：row 0/64/128，col 0）
  const res = await client.readDocument({ docId: 'sheetdoc0001', url: `${mock.origin}/v/sheetdoc0001`, sheet: '汇总表', range: 'A1:Z190' });
  assert.equal(res.ok, true);
  assert.equal(res.rowCount, 190);
  assert.equal(res.colCount, 26);
  assert.equal(res.rows[0][0], '项目');
  assert.equal(res.rows[2][2], '95');
  assert.equal(res.rows[189][25], '');
  // 每个 64×32 块最多查一次（最多 3 个块 × 每块至多 3 次两阶段查询 = <= 9 次，绝不是 4940 次！）
  assert.ok(mock.state.wsQueries.length <= 9, `预期 <= 9 次块查询，实际 ${mock.state.wsQueries.length} 次`);
});

test('security hardenings: formula injection escape + numeric literal exemption + allowFormula opt-in, readonly open on read vs write, optionalFeatures oneboxWrite, fail-closed mcp, and cookie public-suffix rejection', async t => {
  // 1) 公式注入默认前导单引号转义；纯有限数值字面量豁免（防破坏求和）；仅 allowFormula=true 时保留公式
  assert.equal(codec.escapeFormulaText('=HYPERLINK("http://evil")'), "'=HYPERLINK(\"http://evil\")");
  assert.equal(codec.escapeFormulaText('=1+1'), "'=1+1");
  assert.equal(codec.escapeFormulaText('=5'), "'=5");
  assert.equal(codec.escapeFormulaText('+1+1'), "'+1+1");
  assert.equal(codec.escapeFormulaText('+SUM(A1:A2)'), "'+SUM(A1:A2)");
  assert.equal(codec.escapeFormulaText('-SUM(A1)'), "'-SUM(A1)");
  assert.equal(codec.escapeFormulaText('-A1'), "'-A1");
  assert.equal(codec.escapeFormulaText('-cmd|a'), "'-cmd|a");
  assert.equal(codec.escapeFormulaText('@foo'), "'@foo");
  assert.equal(codec.escapeFormulaText('-@bar'), "'-@bar");
  assert.equal(codec.escapeFormulaText('-1e999'), "'-1e999");
  assert.equal(codec.escapeFormulaText('-'), "'-");
  assert.equal(codec.escapeFormulaText('普通内容'), '普通内容');
  assert.equal(codec.escapeFormulaText('=SUM(A1:A3)', { allowFormula: true }), '=SUM(A1:A3)');
  assert.equal(codec.escapeFormulaText("'=already"), "'=already");
  // 纯有限数值字面量（数字与字符串形态）不加前导单引号
  assert.equal(codec.escapeFormulaText(-5), '-5');
  assert.equal(codec.escapeFormulaText('-5'), '-5');
  assert.equal(codec.escapeFormulaText('-3.2e4'), '-3.2e4');
  assert.equal(codec.escapeFormulaText(-3.2e4), '-32000');
  assert.equal(codec.escapeFormulaText('+12.5'), '+12.5');
  assert.equal(codec.escapeFormulaText('-.25'), '-.25');
  assert.equal(codec.escapeFormulaText('+0.5'), '+0.5');
  assert.equal(codec.escapeFormulaText('-0'), '-0');

  // 2) optional-features 接入：oneboxWrite 默认 false、持久化切换、且不属于后台开销项
  const ofDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onebox-of-'));
  t.after(() => fs.rmSync(ofDir, { recursive: true, force: true }));
  const { createOptionalFeatures, CATALOG, BACKGROUND_IDS } = require('../core/optional-features');
  assert.ok(CATALOG.oneboxWrite && CATALOG.oneboxWrite.name === 'OneBox 在线表格写入');
  assert.ok(!BACKGROUND_IDS.includes('oneboxWrite'));
  const of1 = createOptionalFeatures({ dataDir: ofDir, logger: quiet });
  assert.equal(of1.get('oneboxWrite'), false);
  of1.set('oneboxWrite', true);
  assert.equal(of1.get('oneboxWrite'), true);
  const of2 = createOptionalFeatures({ dataDir: ofDir, logger: quiet });
  assert.equal(of2.get('oneboxWrite'), true);

  // 3) Cookie Jar 拒绝无点号顶级公共后缀与 IP Domain 跨站注入
  const jar = new MemoryCookieJar();
  jar.ingestSetCookie([
    'bad1=1; Domain=com',
    'bad2=2; Domain=.cn',
    'bad3=3; Domain=127.0.0.1',
    'good=ok; Domain=.example.com',
  ], 'login.example.com');
  assert.equal(jar.forHost('attacker.com'), '');
  assert.equal(jar.forHost('attacker.cn'), '');
  assert.equal(jar.forHost('127.0.0.1'), '');
  assert.match(jar.forHost('onebox.example.com'), /good=ok/);

  // 4) 端到端验证：只读路径传 readonly:true，写路径传 readonly:false，纯负数不转文本、危险公式仍转义、allowFormula:true 放行
  const mock = await startMockOneboxStack({ spesOnline: true });
  t.after(() => mock.close());
  const client = new OneboxClient({
    domain: () => DOMAIN,
    allowTestOrigins: true,
    spesPorts: [mock.spesPort],
    spesHost: '127.0.0.1',
    spesScheme: 'http',
    endpoints: { oneboxOrigin: mock.origin, webofficeOrigin: mock.origin, webofficeWsOrigin: mock.wsOrigin, loginOrigin: mock.origin },
  });
  t.after(() => client.close());

  // 懒加载只读打开明细表 -> open/et 与 session.open 均传 readonly: true
  const rLazy = await client.readDocument({ docId: 'sheetdoc0001', url: `${mock.origin}/v/sheetdoc0001`, sheet: '明细表', range: 'A6:C6' });
  assert.equal(rLazy.ok, true);
  assert.equal(mock.state.openCalls.at(-1).body.args.readonly, true);
  assert.equal(mock.state.wsOpens.at(-1).args.open_args.readonly, true);

  // 写入危险公式默认被加前导单引号，纯负数/科学计数法原样写入，且 open/et 与 session.open 均传 readonly: false
  const wSafe = await client.writeSpreadsheet({
    docId: 'sheetdoc0001', url: `${mock.origin}/v/sheetdoc0001`,
    op: 'write_range', sheet: '汇总表', startCell: 'A2', startRow: 1, startCol: 0,
    rows: [['=HYPERLINK("http://evil")', '+1+1', '-SUM(A1)', '@SUM(A1)', -5, '-3.2e4', '+12.5']], totalCells: 7,
  });
  assert.equal(wSafe.ok, true);
  assert.equal(mock.state.openCalls.at(-1).body.args.readonly, false);
  assert.equal(mock.state.wsOpens.at(-1).args.open_args.readonly, false);
  const rEscaped = await client.readDocument({ docId: 'sheetdoc0001', url: `${mock.origin}/v/sheetdoc0001`, sheet: '汇总表', range: 'A2:G2' });
  assert.deepEqual(rEscaped.rows, [["'=HYPERLINK(\"http://evil\")", "'+1+1", "'-SUM(A1)", "'@SUM(A1)", '-5', '-3.2e4', '+12.5']]);

  // 显式 allowFormula: true 时保留原公式
  const wFormula = await client.writeSpreadsheet({
    docId: 'sheetdoc0001', url: `${mock.origin}/v/sheetdoc0001`,
    op: 'write_range', sheet: '汇总表', startCell: 'A3', startRow: 2, startCol: 0,
    rows: [['=SUM(B2:B3)']], totalCells: 1, allowFormula: true,
  });
  assert.equal(wFormula.ok, true);
  const rFormula = await client.readDocument({ docId: 'sheetdoc0001', url: `${mock.origin}/v/sheetdoc0001`, sheet: '汇总表', range: 'A3:A3' });
  assert.deepEqual(rFormula.rows, [['=SUM(B2:B3)']]);

  // 5) 独立无桥接启动 mcp.js 默认 fail-closed：不暴露写工具
  const mcpPath = path.join(__dirname, '..', 'core', 'onebox-mcp', 'mcp.js');
  const child = spawn(process.execPath, [mcpPath], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { try { child.kill(); } catch { /* 已关 */ } });
  const reply = await new Promise((resolve, reject) => {
    let buf = '';
    const tm = setTimeout(() => reject(new Error('mcp timeout')), 5000);
    child.stdout.on('data', d => {
      buf += d;
      const idx = buf.indexOf('\n');
      if (idx >= 0) { clearTimeout(tm); resolve(JSON.parse(buf.slice(0, idx))); }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} }) + '\n');
  });
  assert.deepEqual(reply.result.tools.map(x => x.name), ['onebox_read', 'onebox_space_list']);
});
