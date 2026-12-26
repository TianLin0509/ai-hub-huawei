'use strict';
// 公司绿区真机签名与回退热切验收（凭据留原处不复制，不动 CodeAgent 安装目录，WeLink 替身 + 助理定时关闭）：
//   a) 当前已装版本正常签名，真实上游请求 HTTP 200，日志与设置页均非回退态；
//   b) 仅在隔离 Hub 自己的缓存副本（native-runtime/<ver>）制造新版运行库加载失败，不动 CodeAgent 安装目录：
//      自动回退到已归档签名套件，真实上游请求 HTTP 200，设置页写明「当前正在使用旧版 CodeAgent … 签名运行」，
//      且一键反馈摘要（含提交 ③ 词表）识别为「已退回旧版签名，新版原因：签名运行库加载失败」；
//   c) 在回退态发起真实流式长回复请求（期间恢复运行库缓存），在途流式请求不断流完整收完，空闲后后台自动重探切回正常新版（同一反代 PID），后续真实请求 HTTP 200。
//
// 用法（仅限绿区测试机）：
//   node tests/accept-20261225-company-proxy-fallback-real.js --codeagent-config "%USERPROFILE%\.cac" --on-test-machine [--out <报告目录>]
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const companyModelProxy = require('../core/company-model-proxy');

const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const port = s.address().port;
    s.close(() => resolve(port));
  });
});

function pickLightweightModel(modelIds = []) {
  const list = modelIds.filter(id => typeof id === 'string' && id.trim() && !/embed|rerank|bge|whisper|tts|image/i.test(id));
  if (!list.length) return 'GLM-5';
  const tiers = [
    /flash|air|lite|mini|haiku|turbo/i,
    /glm-4|glm-5|deepseek-v3|qwen.*7b|qwen.*14b|qwen.*32b/i,
    /^(?!.*(?:reasoner|thinking|opus|pro-max))/i,
  ];
  for (const re of tiers) {
    const hit = list.find(id => re.test(id));
    if (hit) return hit;
  }
  return list[0];
}

function httpJson(url, { method = 'GET', headers = {}, body = null, timeoutMs = 90000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        ...headers,
      },
      timeout: timeoutMs,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, raw, json: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error('HTTP request timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseSseReplyText(raw) {
  const pieces = [];
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const obj = JSON.parse(data);
      const delta = obj?.choices?.[0]?.delta || {};
      if (delta.content) pieces.push(delta.content);
      else if (delta.reasoning_content) pieces.push(delta.reasoning_content);
    } catch {}
  }
  return pieces.join('').trim();
}

async function completeSseChat(url, { headers = {}, body, timeoutMs = 120000 }) {
  const sse = startSseChat(url, { headers, body: { ...body, stream: true }, timeoutMs });
  const res = await sse.finished;
  return { ...res, text: parseSseReplyText(res.raw) };
}

function startSseChat(url, { headers = {}, body, timeoutMs = 120000 }) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  const u = new URL(url);
  let firstChunkResolve, firstChunkReject;
  const firstChunk = new Promise((res, rej) => { firstChunkResolve = res; firstChunkReject = rej; });
  const finished = new Promise((resolve, reject) => {
    let settledFirst = false;
    let status = 0;
    let chunkCount = 0;
    let raw = '';
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': payload.length,
        ...headers,
      },
      timeout: timeoutMs,
    }, res => {
      status = res.statusCode;
      res.on('data', buf => {
        chunkCount += 1;
        raw += buf.toString('utf8');
        if (!settledFirst) {
          settledFirst = true;
          firstChunkResolve({ status, firstBytes: buf.length });
        }
      });
      res.on('end', () => {
        if (!settledFirst) {
          settledFirst = true;
          firstChunkResolve({ status, firstBytes: 0 });
        }
        resolve({ status, chunkCount, sawDone: raw.includes('[DONE]'), totalChars: raw.length, raw, preview: raw.slice(0, 240) });
      });
      res.on('error', err => {
        if (!settledFirst) { settledFirst = true; firstChunkReject(err); }
        reject(err);
      });
    });
    req.on('timeout', () => req.destroy(new Error('SSE timeout')));
    req.on('error', err => {
      if (!settledFirst) { settledFirst = true; firstChunkReject(err); }
      reject(err);
    });
    req.write(payload);
    req.end();
  });
  return { firstChunk, finished };
}

function writeAtomicSync(target, buf) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, target);
}

// Inline check matching Commit 3 (a61001d67baa) signer-failure-summary contract
function evalCommit3FallbackSummary(logText) {
  const lines = String(logText || '').trim().split(/\r?\n/);
  const codes = new Map([
    ['SIGNER_NATIVE_FILES_MISSING', '找不到签名运行库'],
    ['SIGNER_NATIVE_LOAD_FAILED', '签名运行库加载失败'],
    ['SIGNER_NATIVE_CREATE_FAILED', '签名运行库初始化失败'],
  ]);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\d{4}-\d\d-\d\dT[\d:.]+Z signer ready \(/.test(lines[i])) {
      const m = / signer ready \(CodeAgent [^;]*; fallback=true [^;]*?\breason=([A-Z0-9_]{1,60})(?=;)/.exec(lines[i]);
      if (!m) return '';
      return `已退回旧版签名，新版原因：${codes.get(m[1]) || '其他'}`;
    }
  }
  return '';
}

async function run() {
  const outIdx = process.argv.indexOf('--out');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ca-fallback-real-'));
  const out = path.resolve(outIdx > 0 ? process.argv[outIdx + 1] : path.join(root, 'report'));
  const data = path.join(root, 'data');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false, attendance: false }));

  const home = process.env.USERPROFILE || os.homedir();
  const redact = s => String(s || '').split(home).join('%USERPROFILE%').replace(/https?:\/\/(?!127\.0\.0\.1)[^\s'"]+/g, '<URL>');

  const report = {
    startedAt: new Date().toISOString(),
    steps: {},
    rendererErrors: [],
  };

  let hub = null;
  let c = null;
  let quitOk = false;

  try {
    hub = await launchIsolatedHub({
      entryPath: REPO,
      cwd: REPO,
      dataDir: data,
      port: await freePort(),
      windowMode: 'hidden',
      label: 'ca-proxy-fallback-real',
      extraEnv: {
        ...codeAgentLogin.hubEnv(data),
        CLAUDE_HUB_FORUM_TIMER: '0',
        HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        AI_HUB_FALLBACK_REPROBE_MS: '2500',
      },
    });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => {
      try {
        const m = JSON.parse(raw);
        if (m.method === 'Runtime.exceptionThrown') {
          report.rendererErrors.push(redact(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
        }
      } catch {}
    });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });

    const wait = async (expr, label, timeout = 150000) => {
      const end = Date.now() + timeout;
      let last = '';
      while (Date.now() < end) {
        try {
          const v = await c.eval(expr);
          if (v) return v;
        } catch (e) {
          last = e.message;
        }
        await sleep(300);
      }
      throw new Error(`Timeout: ${label}${last ? ' (' + redact(last) + ')' : ''}`);
    };

    // ================= STEP A: Normal current version signature & live HTTP 200 =================
    await wait('typeof window.__companyApiOpen === "function"', '__companyApiOpen ready');
    await c.eval(`void window.__companyApiOpen('claude', undefined, { mode: 'proxy' })`);
    await wait(`!!document.querySelector('form[data-proxy-form] [type="submit"]')`, 'proxy form rendered');
    await c.eval(`document.querySelector('form[data-proxy-form] [type="submit"]').click()`);
    await wait(
      `document.querySelector('.company-proxy-state')?.dataset?.proxyState === 'running'`,
      'real company proxy running (Step A)',
      150000
    );

    const logFile = path.join(data, 'diagnostics', 'company-model-proxy.log');
    const proxyDir = companyModelProxy.proxyDir(data);
    const epA = companyModelProxy.readEndpoint(data);
    assert.ok(epA && epA.port > 0 && epA.key, 'endpoint ready in Step A');
    const authTokenA = companyModelProxy.sessionKey(epA, 'accept_real', '');
    const adminA = await httpJson(`http://127.0.0.1:${epA.port}/admin/status`, {
      headers: { authorization: `Bearer ${epA.key}` },
    });
    assert.equal(adminA.status, 200, 'Step A GET /admin/status HTTP 200');
    assert.equal(adminA.json?.workerPid ?? null, null, 'Step A normal user spawns 0 extra worker processes');

    const logA = fs.readFileSync(logFile, 'utf8');
    const readyLinesA = logA.split(/\r?\n/).filter(l => l.includes('signer ready ('));
    assert.ok(readyLinesA.length >= 1, 'signer ready line present in Step A');
    const lastReadyA = readyLinesA[readyLinesA.length - 1];
    assert.doesNotMatch(lastReadyA, /fallback=true/, 'Step A must NOT be in fallback mode');
    const verMatch = /signer ready \(CodeAgent ([0-9A-Za-z.+-]+);/.exec(lastReadyA);
    assert.ok(verMatch, 'parsed installed CodeAgent version from signer ready log');
    const installedVer = verMatch[1];

    const uiTextA = await c.eval(`document.querySelector('[data-proxy-status]')?.innerText || ''`);
    assert.doesNotMatch(uiTextA, /当前正在使用旧版/, 'Step A UI must not show fallback banner');

    const modelsResp = await httpJson(`http://127.0.0.1:${epA.port}/v1/models`, {
      headers: { authorization: `Bearer ${authTokenA}` },
    });
    assert.equal(modelsResp.status, 200, 'GET /v1/models HTTP 200');
    const modelIds = (modelsResp.json?.data || []).map(m => m.id);
    const chosenModel = pickLightweightModel(modelIds);

    const chatA = await completeSseChat(`http://127.0.0.1:${epA.port}/v1/chat/completions`, {
      headers: { authorization: `Bearer ${authTokenA}` },
      body: {
        model: chosenModel,
        max_tokens: 24,
        messages: [{ role: 'user', content: '请只回复OK两个字母' }],
      },
    });
    assert.equal(chatA.status, 200, `Step A live chat HTTP 200 (got ${chatA.status}: ${redact(chatA.raw.slice(0, 200))})`);
    assert.equal(chatA.sawDone, true, 'Step A live chat SSE completed with [DONE]');
    const replyA = chatA.text;
    assert.ok(replyA.length > 0, 'Step A live chat returned non-empty model output');

    report.steps.stepA = {
      ok: true,
      installedVersion: installedVer,
      chosenModel,
      catalogCount: modelIds.length,
      chatStatus: chatA.status,
      replyPreview: redact(replyA.slice(0, 40)),
      readyLogRedacted: redact(lastReadyA),
      fallbackSummary: evalCommit3FallbackSummary(logA),
    };
    assert.equal(report.steps.stepA.fallbackSummary, '');

    // ================= STEP B: Fault injected ONLY in Hub's own cache copy -> Fallback + HTTP 200 + UI notice =================
    const suiteDir = path.join(proxyDir, 'signer-suites', installedVer);
    const suiteDll = path.join(suiteDir, 'libsnap_engine.dll');
    const suiteFfi = path.join(suiteDir, 'koffi.node');
    const suiteStamp = path.join(suiteDir, 'codeagent-version-stamp');
    assert.equal(fs.existsSync(suiteDll) && fs.existsSync(suiteFfi) && fs.existsSync(suiteStamp), true, 'archived signer suite present in Hub cache');
    const authenticDllBuf = fs.readFileSync(suiteDll);
    const authenticFfiBuf = fs.readFileSync(suiteFfi);
    const authenticStampBuf = fs.readFileSync(suiteStamp);

    const upstreamFile = path.join(proxyDir, 'upstream.json');
    const origUpstreamExists = fs.existsSync(upstreamFile);
    const origUpstreamBuf = origUpstreamExists ? fs.readFileSync(upstreamFile) : null;
    const origUpstreamObj = origUpstreamBuf ? JSON.parse(origUpstreamBuf.toString('utf8')) : {};

    // Simulate a broken newly-installed version (1.2699.01) ONLY inside Hub's own isolated cache/config directory
    // (zero touch to CodeAgent's installation directory!): its cached DLL fails to load -> falls back to archived installedVer!
    const simNewVer = '1.2699.01';
    const simRuntimeDir = path.join(proxyDir, 'native-runtime', simNewVer);
    fs.mkdirSync(simRuntimeDir, { recursive: true });
    writeAtomicSync(path.join(simRuntimeDir, 'koffi.node'), authenticFfiBuf);
    writeAtomicSync(path.join(simRuntimeDir, 'libsnap_engine.dll'), Buffer.from('MZ-hub-cache-only-corrupted-runtime-dll'));
    writeAtomicSync(path.join(proxyDir, 'signer-cache', 'codeagent-version-stamp'), Buffer.from(`${simNewVer}\n999999\n`, 'utf8'));
    writeAtomicSync(upstreamFile, Buffer.from(JSON.stringify({ ...origUpstreamObj, codeagentVersion: simNewVer }, null, 2), 'utf8'));

    await c.eval(`document.querySelector('[data-api-action="proxy-restart"]').click()`);
    await wait(
      `(() => {
        const s = document.querySelector('.company-proxy-state');
        return s?.dataset?.proxyState === 'running' && s.innerText.includes('当前正在使用旧版 CodeAgent');
      })()`,
      'proxy restarted into fallback state and Settings UI displays fallback banner (Step B)',
      120000
    );

    const epB = companyModelProxy.readEndpoint(data);
    const authTokenB = companyModelProxy.sessionKey(epB, 'accept_real_fb', '');
    const adminB = await httpJson(`http://127.0.0.1:${epB.port}/admin/status`, {
      headers: { authorization: `Bearer ${epB.key}` },
    });
    assert.equal(adminB.status, 200);
    assert.equal(adminB.json?.firstInit?.fallback?.active, true, 'admin status reports fallback.active === true');
    assert.equal(adminB.json?.firstInit?.fallback?.usedVersion, installedVer);
    assert.equal(adminB.json?.firstInit?.fallback?.installedVersion, simNewVer);
    assert.equal(adminB.json?.firstInit?.fallback?.reason, 'SIGNER_NATIVE_LOAD_FAILED');
    assert.equal(adminB.json?.workerPid ?? null, null, 'Step B initial fallback runs in-process (0 extra worker processes)');
    const proxyStateB = JSON.parse(fs.readFileSync(path.join(proxyDir, 'proxy-state.json'), 'utf8'));
    const fallbackPid = proxyStateB.pid;

    const uiFallbackNoteB = await c.eval(`document.querySelector('[data-proxy-fallback-note]')?.innerText || ''`);
    const uiFallbackDetailB = await c.eval(`document.querySelector('[data-fallback-detail]')?.textContent || ''`);
    assert.match(uiFallbackNoteB, new RegExp(`当前正在使用旧版 CodeAgent ${installedVer.replace(/\./g, '\\.')} 签名运行（已装新版 ${simNewVer.replace(/\./g, '\\.')}，新版的签名组件没加载成功）`));
    assert.doesNotMatch(uiFallbackNoteB, /SIGNER_NATIVE_LOAD_FAILED/, 'Layer 1 fallback notice must use plain human language without raw code');
    assert.match(uiFallbackDetailB, /SIGNER_NATIVE_LOAD_FAILED/, 'Folded detail contains diagnostic code');
    const uiTextB = uiFallbackNoteB;

    const logB = fs.readFileSync(logFile, 'utf8');
    const readyLinesB = logB.split(/\r?\n/).filter(l => l.includes('signer ready ('));
    const lastReadyB = readyLinesB[readyLinesB.length - 1];
    assert.match(lastReadyB, new RegExp(`fallback=true used=${installedVer.replace(/\./g, '\\.')} installed=${simNewVer.replace(/\./g, '\\.')} reason=SIGNER_NATIVE_LOAD_FAILED;`));
    const commit3SummaryB = evalCommit3FallbackSummary(logB);
    assert.equal(commit3SummaryB, '已退回旧版签名，新版原因：签名运行库加载失败');

    const chatB = await completeSseChat(`http://127.0.0.1:${epB.port}/v1/chat/completions`, {
      headers: { authorization: `Bearer ${authTokenB}` },
      body: {
        model: chosenModel,
        max_tokens: 24,
        messages: [{ role: 'user', content: '请只回复FALLBACK_OK' }],
      },
    });
    assert.equal(chatB.status, 200, `Step B fallback live chat HTTP 200 (got ${chatB.status}: ${redact(chatB.raw.slice(0, 200))})`);
    assert.equal(chatB.sawDone, true, 'Step B fallback live chat SSE completed with [DONE]');
    const replyB = chatB.text;
    assert.ok(replyB.length > 0, 'Step B fallback live chat returned non-empty output');

    report.steps.stepB = {
      ok: true,
      fallbackPid,
      usedVersion: installedVer,
      simulatedBrokenNewVersion: simNewVer,
      chatStatus: chatB.status,
      replyPreview: redact(replyB.slice(0, 40)),
      uiFallbackText: redact(uiTextB.replace(/\s+/g, ' ').trim()),
      readyLogRedacted: redact(lastReadyB),
      commit3FeedbackSummary: commit3SummaryB,
    };

    // ================= STEP C: Restore cache while live SSE request is in-flight -> Stream stays unbroken + Auto hot-swaps back =================
    const sse = startSseChat(`http://127.0.0.1:${epB.port}/v1/chat/completions`, {
      headers: { authorization: `Bearer ${authTokenB}` },
      body: {
        model: chosenModel,
        max_tokens: 260,
        stream: true,
        messages: [{ role: 'user', content: '请从1逐行数到60，每行格式为 item-数字，不要输出其他解释' }],
      },
    });

    const first = await sse.firstChunk;
    assert.equal(first.status, 200, 'Step C in-flight SSE started with HTTP 200');
    // Restore Hub's cache/config to healthy state while the SSE stream is actively in-flight!
    const realRuntimeDir = path.join(proxyDir, 'native-runtime', installedVer);
    fs.mkdirSync(realRuntimeDir, { recursive: true });
    writeAtomicSync(path.join(realRuntimeDir, 'libsnap_engine.dll'), authenticDllBuf);
    writeAtomicSync(path.join(realRuntimeDir, 'koffi.node'), authenticFfiBuf);
    writeAtomicSync(path.join(proxyDir, 'signer-cache', 'codeagent-version-stamp'), authenticStampBuf);
    if (origUpstreamExists) writeAtomicSync(upstreamFile, origUpstreamBuf);
    else { try { fs.unlinkSync(upstreamFile); } catch {} }
    try { fs.rmSync(simRuntimeDir, { recursive: true, force: true }); } catch {}

    const sseDone = await sse.finished;
    assert.equal(sseDone.status, 200, 'Step C in-flight SSE finished HTTP 200 without dropping');
    assert.equal(sseDone.sawDone, true, 'Step C in-flight SSE received [DONE] cleanly');
    assert.ok(sseDone.chunkCount >= 2, 'Step C received multiple streaming chunks');

    // Wait for automatic background timer (trigger=timer, AI_HUB_FALLBACK_REPROBE_MS=1200) to hot-swap back WITHOUT proxy restart!
    const deadline = Date.now() + 45000;
    let adminC = null;
    while (Date.now() < deadline) {
      const r = await httpJson(`http://127.0.0.1:${epB.port}/admin/status`, {
        headers: { authorization: `Bearer ${epB.key}` },
        timeoutMs: 5000,
      }).catch(() => ({ status: 0, json: null }));
      if (r.status === 200 && r.json?.ready && !r.json?.firstInit?.fallback?.active) {
        adminC = r.json;
        break;
      }
      await sleep(400);
    }
    assert.ok(adminC, 'Step C background timer automatically hot-swapped back to normal version');

    const proxyStateC = JSON.parse(fs.readFileSync(path.join(proxyDir, 'proxy-state.json'), 'utf8'));
    assert.equal(proxyStateC.pid, fallbackPid, 'Step C hot-swapped in-place without restarting proxy child process');

    // Wait for Hub's 5s status poll to clear the fallback notice in the real Settings window
    await wait(
      `(() => {
        const s = document.querySelector('[data-proxy-status]');
        return s && !s.innerText.includes('当前正在使用旧版 CodeAgent');
      })()`,
      'Settings UI cleared fallback banner after auto-recovery (Step C)',
      20000
    );

    const logC = fs.readFileSync(logFile, 'utf8');
    assert.match(logC, /signer recovered from fallback \([^)]*trigger=timer\)/, 'log records automatic timer recovery');
    assert.equal(evalCommit3FallbackSummary(logC), '', 'Commit 3 feedback summary clears after recovery');

    const chatC = await completeSseChat(`http://127.0.0.1:${epB.port}/v1/chat/completions`, {
      headers: { authorization: `Bearer ${authTokenB}` },
      body: {
        model: chosenModel,
        max_tokens: 24,
        messages: [{ role: 'user', content: '请只回复RECOVERED_OK' }],
      },
    });
    assert.equal(chatC.status, 200, `Step C post-recovery live chat HTTP 200 (got ${chatC.status}: ${redact(chatC.raw.slice(0, 200))})`);
    assert.equal(chatC.sawDone, true, 'Step C post-recovery live chat SSE completed with [DONE]');
    assert.ok(chatC.text.length > 0, 'Step C post-recovery live chat returned non-empty output');

    report.steps.stepC = {
      ok: true,
      sameProxyPid: proxyStateC.pid === fallbackPid,
      proxyPid: proxyStateC.pid,
      workerPid: adminC.workerPid || null,
      processComparison: {
        normalStepAProxyProcesses: 1,
        normalStepAWorkerProcesses: 0,
        fallbackStepBProxyProcesses: 1,
        fallbackStepBWorkerProcesses: 0,
        liveHotSwapStepCProxyProcesses: 1,
        liveHotSwapStepCWorkerProcesses: adminC.workerPid ? 1 : 0,
      },
      inFlightStream: {
        status: sseDone.status,
        chunkCount: sseDone.chunkCount,
        sawDone: sseDone.sawDone,
        totalChars: sseDone.totalChars,
      },
      postRecoveryChatStatus: chatC.status,
      commit3FeedbackSummaryAfterRecovery: evalCommit3FallbackSummary(logC),
    };

    assert.equal(report.rendererErrors.length, 0, 'zero renderer errors');

    c.close();
    c = null;
    await gracefulQuit(hub);
    quitOk = !hub.isAlive || !hub.isAlive();
    hub = null;
    assert.equal(quitOk, true, 'Hub quit cleanly');
  } finally {
    try { c?.close(); } catch {}
    if (hub) {
      try {
        await gracefulQuit(hub);
        quitOk = !hub.isAlive || !hub.isAlive();
      } catch {}
    }
    const loginCheck = codeAgentLogin.finish({ dataDir: data, quitOk });
    report.loginDirUnchanged = loginCheck.settingsUnchanged;
    report.loginFatal = loginCheck.fatal;
    try {
      const plog = fs.readFileSync(path.join(data, 'diagnostics', 'company-model-proxy.log'), 'utf8');
      report.proxyLogTail = plog.trim().split(/\r?\n/).slice(-18).map(redact);
    } catch {}
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
    if (process.env.GREEN_NODE_REPORT) {
      try {
        fs.writeFileSync(path.join(path.dirname(process.env.GREEN_NODE_REPORT), 'ca-proxy-real-report.json'), JSON.stringify(report, null, 2), 'utf8');
      } catch {}
    }
    console.log(JSON.stringify(report, null, 2));
    assert.equal(loginCheck.settingsUnchanged, true, 'real .cac login settings must remain untouched');
  }
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
