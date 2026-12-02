'use strict';
// Issue #45：Claude 会话在会话目录里上下文一直是「—」（状态栏没被接管时没有任何来源）→ 会话记录兜底 + 「未知」带原因。
// Issue #51：会话目录「详细信息」里的 token 累计用量可在设置里关掉，切换即时生效。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { ClaudeUsageLedger } = require('../core/session-token-usage');
const fallback = require('../core/claude-context-fallback');
const { detailsHtml } = require('../renderer/session-details');

const ROOT = path.join(__dirname, '..');
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const modelShort = m => m.displayName || m.id;
const reply = (id, usage) => ({ type: 'assistant', message: { id, usage } });

test('#45 会话记录：上下文取最近一次回复的输入量（新输入+缓存读+缓存写，不含输出），旧回复回放不回退', () => {
  const ledger = new ClaudeUsageLedger();
  ledger.accept(reply('m1', { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 90, output_tokens: 50 }));
  let usage = ledger.accept(reply('m2', { input_tokens: 20, cache_read_input_tokens: 40000, cache_creation_input_tokens: 980, output_tokens: 300 }));
  assert.equal(usage.context, 41000);
  // 同一条回复的后续块（用量更全）仍算最新
  usage = ledger.accept(reply('m2', { input_tokens: 20, cache_read_input_tokens: 40000, cache_creation_input_tokens: 980, output_tokens: 800 }));
  assert.equal(usage.context, 41000);
  // 旧回复被回放：不把占用拉回过去
  usage = ledger.accept(reply('m1', { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 90, output_tokens: 50 }));
  assert.equal(usage.context, 41000);
  // 子代理（sidechain）的回复不算主会话的上下文
  assert.equal(ledger.accept({ ...reply('s1', { input_tokens: 999999, output_tokens: 1 }), isSidechain: true }), null);
});

test('#45 兜底换算：Claude 会话按窗口折百分比；[1m] 模型用百万窗口；状态栏报过窗口就用它；用量为 0 或非 Claude 不推', () => {
  const claude = { kind: 'claude', currentModel: { id: 'claude-opus-4' } };
  assert.equal(fallback.transcriptContext(claude, { context: 50000 }).contextPct, 25);
  assert.equal(fallback.transcriptContext({ ...claude, currentModel: { id: 'claude-opus-4[1m]' } }, { context: 50000 }).contextPct, 5);
  assert.equal(fallback.transcriptContext({ ...claude, contextMax: 100000 }, { context: 50000 }).contextPct, 50);
  assert.equal(fallback.transcriptContext({ kind: 'claude-resume' }, { context: 400000 }).contextPct, 100);
  assert.equal(fallback.transcriptContext(claude, { context: 0 }), null);
  assert.equal(fallback.transcriptContext(claude, { total: 10 }), null);
  // CodeAgent 由屏幕 Stats 面板读，不被这里覆盖
  assert.equal(fallback.transcriptContext({ kind: 'codeagent' }, { context: 50000 }), null);
});

test('#45 优先级：本次运行收到过状态栏读数就不被会话记录覆盖；存档读回的旧值允许刷新', () => {
  assert.equal(fallback.shouldApplyTranscript({ kind: 'claude' }), true);
  assert.equal(fallback.shouldApplyTranscript({ kind: 'claude', contextPct: 30, contextSource: 'statusline' }), false);
  assert.equal(fallback.shouldApplyTranscript({ kind: 'claude', contextPct: 30, contextSource: 'transcript' }), true);
  assert.equal(fallback.shouldApplyTranscript({ kind: 'claude', contextPct: 30 }), true);
});

test('#45 会话目录：读不到时显示「上下文 未知」并在悬停里写原因；估算值注明来源', () => {
  const unknown = detailsHtml({ id: 's1', kind: 'claude', contextPct: null }, { escapeHtml: esc, modelShort });
  assert.match(unknown, /上下文 未知/);
  assert.doesNotMatch(unknown, /上下文 —/);
  assert.match(unknown, /class="sl-detail-context unknown" title="还没读到上下文占用：Claude 状态栏没有上报/);
  const zero = detailsHtml({ id: 's2', kind: 'claude', sessionUsage: { total: 0, output: 0 } }, { escapeHtml: esc, modelShort });
  assert.match(zero, /回报的 token 用量为 0/);
  const est = detailsHtml({ id: 's3', kind: 'claude', contextPct: 25.4, contextSource: 'transcript' }, { escapeHtml: esc, modelShort });
  assert.match(est, /上下文 25%/);
  assert.match(est, /title="上下文占用 25%（按会话记录里最近一次回复估算（窗口 200K））"/);
});

test('#51 关掉 token 统计：详细信息行不再画累计用量，模型与上下文保留；默认照旧显示', () => {
  const s = { id: 's1', kind: 'codeagent', contextPct: 16, sessionUsage: { total: 1234567, output: 3000 }, currentModel: { id: 'glm', displayName: 'GLM' } };
  const on = detailsHtml(s, { escapeHtml: esc, modelShort });
  assert.match(on, /class="sl-usage"/);
  assert.match(on, /累计 1\.23M\/3k/);
  const off = detailsHtml(s, { escapeHtml: esc, modelShort, showUsage: false });
  assert.doesNotMatch(off, /sl-usage|累计/);
  assert.match(off, /GLM/);
  assert.match(off, /上下文 16%/);
});

test('#51 接线：设置「外观与输入」里有勾选框，侧栏读本机偏好、改动即时重绘并进渲染签名', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
  assert.match(html, /id="cfg-session-details-usage-field"[\s\S]{0,400}<input type="checkbox" id="cfg-session-details-usage" checked>/);
  const tabs = fs.readFileSync(path.join(ROOT, 'renderer/config-settings-tabs.js'), 'utf8');
  assert.match(tabs, /\['display', '[^']*#cfg-session-details-usage-field/);
  const list = fs.readFileSync(path.join(ROOT, 'renderer/session-list-renderer.js'), 'utf8');
  assert.match(list, /storage\.getItem\('hubSessionDetailsUsage'\) !== 'false'/);
  assert.match(list, /box\.addEventListener\('change', \(\) => setDetailsUsage\(box\.checked\)\)/);
  assert.match(list, /detailsHtml\(s, \{ escapeHtml, modelShort, showUsage: detailsUsage \}\)/);
  assert.match(list, /JSON\.stringify\(\[getActiveSessionId\(\), getActiveMeetingId\(\), detailsEnabled, detailsUsage,/);
});

test('#45 接线：累计用量到达时给 Claude 会话补上下文；状态栏报空不抹掉补上的值', () => {
  const r = fs.readFileSync(path.join(ROOT, 'renderer/renderer.js'), 'utf8');
  assert.match(r, /fallback\.shouldApplyTranscript\(session\) \? fallback\.transcriptContext\(session, usage\) : null/);
  assert.match(r, /const keepTranscriptCtx = typeof payload\.contextPct !== 'number' && session\.contextSource === 'transcript';/);
});

function runStatusline(input) {
  return new Promise((resolve, reject) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-sl-'));
    let body = '';
    const server = http.createServer((req, res) => {
      req.on('data', c => { body += c; });
      req.on('end', () => { res.end('{}'); });
    });
    server.listen(0, '127.0.0.1', () => {
      const child = spawn(process.execPath, [path.join(ROOT, 'scripts/claude-hub-statusline.js')], {
        windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
        env: { ...process.env, CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_PORT: String(server.address().port),
          CLAUDE_HUB_TOKEN: 't', CLAUDE_HUB_DATA_DIR: dataDir, CLAUDE_HUB_ACCOUNT_STATE: '' },
      });
      child.on('error', reject);
      child.on('exit', () => setTimeout(() => {
        server.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      }, 200));
      child.stdin.end(JSON.stringify(input));
    });
  });
}

test('#45 状态栏脚本：没有 used_percentage 时按 current_usage / context_window_size 推算（只算输入侧）', async () => {
  const payload = await runStatusline({ model: { id: 'glm-4.6' }, context_window: { context_window_size: 200000,
    current_usage: { input_tokens: 1000, cache_read_input_tokens: 48000, cache_creation_input_tokens: 1000, output_tokens: 9000 } } });
  assert.equal(payload.contextPct, 25);
  assert.equal(payload.contextMax, 200000);
  const reported = await runStatusline({ model: { id: 'claude-x' }, context_window: { used_percentage: 41.6, context_window_size: 200000, current_usage: {} } });
  assert.equal(reported.contextPct, 42);
});
