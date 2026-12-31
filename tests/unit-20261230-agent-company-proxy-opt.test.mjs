// Regression suite for AI HUB-H agent-proxy deep optimization (2026-12-30, post heavy-tier review hardening).
// Covers:
//   1. Claude Code unrecognized-model effort passthrough (__eff_<low|medium|high> token tag + live /admin/session-effort override)
//   2. Real wire verification via mockUpstream stats: background tool-less sub-calls (streaming & non-streaming) strip thinking,
//      main turns honor __eff_* & live /admin/session-effort, and short foreground Q&A with explicit valid budget_tokens keeps thinking
//   3. Account router real-time in-flight stream load awareness + zero-leak guarantee on makeProvider sync throw, 429, and stream cancel()
//   4. External CLI proxy Codex model_reasoning_effort="low" + legacy pre-upgrade v2 backup migration (backfill from origRawBase64) + preserve user effort on re-sync
//   5. Strict route isolation: API Gateway, Own API, and read-only/plan sessions remain 100% untouched across Claude, Codex, OpenCode, Qwen, ZCode
//   6. IPC effort sync truthfulness across Card (claude-native:set-effort), PTY (claude-pty:set-effort), and proxy restart replay (replayActiveSessionEfforts)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { main, parseTag, isClaudeBackgroundRequest } from '../core/company-proxy/server.mjs';
import { createClaudeAdapter, createCodexAdapter, createDshAdapter, resolveClientEffort, upstreamEffort } from '../core/company-proxy/adapters.mjs';
import { createAccountRouter } from '../core/company-proxy/account-router.mjs';

const require = createRequire(import.meta.url);
const companyModelProxy = require('../core/company-model-proxy');
const externalCliProxy = require('../core/external-cli-proxy');
const opencodeProfile = require('../core/opencode-cli-profile');
const qwenProfile = require('../core/qwen-acp-profile');
const zcodeProfile = require('../core/zcode-acp-profile');
const { registerPromptSubmitIpc } = require('../main/ipc/prompt-submit-handlers');
const { CompanyProxyService } = require('../main/company-proxy-service');

test('parseTag & sessionKey: preserves legacy tag shapes while decoding __eff_<low|medium|high> alongside __pin_*', () => {
  assert.deepEqual(parseTag('sess-1'), { sessionTag: 'sess-1', pin: '' });
  assert.deepEqual(parseTag('sess-1__pin_personal'), { sessionTag: 'sess-1', pin: 'personal' });
  assert.deepEqual(parseTag('sess-1__gw'), { sessionTag: 'sess-1', pin: '', gateway: true, gatewayId: 'default' });
  assert.deepEqual(parseTag('sess-1__eff_low'), { sessionTag: 'sess-1', pin: '', effort: 'low' });
  assert.deepEqual(parseTag('sess-1__eff_medium__pin_personal'), { sessionTag: 'sess-1', pin: 'personal', effort: 'medium' });
  assert.deepEqual(parseTag('sess-1__eff_high__pin_aaaaaa1'), { sessionTag: 'sess-1', pin: 'aaaaaa1', effort: 'high' });
  assert.deepEqual(parseTag('x'.repeat(64) + '__eff_low__pin_personal'), { sessionTag: 'x'.repeat(64), pin: 'personal', effort: 'low' });
  assert.deepEqual(parseTag('__eff_low'), { sessionTag: '__eff_low', pin: '' }, 'bare marker without prefix remains plain tag');

  const ep = { port: 18765, key: 'k'.repeat(48) };
  assert.equal(companyModelProxy.sessionKey(ep, 's1', ''), `${ep.key}.s1`, 'omitting effort preserves legacy key byte-for-byte');
  assert.equal(companyModelProxy.sessionKey(ep, 's1', 'personal', { effort: 'low' }), `${ep.key}.s1__eff_low__pin_personal`);
  assert.equal(companyModelProxy.sessionKey(ep, 's1', 'aaaaaa1', { effort: 'max' }), `${ep.key}.s1__eff_high__pin_aaaaaa1`);
  assert.equal(companyModelProxy.sessionKey({ origin: 'http://10.0.0.2:18765', key: ep.key }, 's1', 'personal', { effort: 'low' }), `${ep.key}.s1`, 'shared LAN host keeps plain tag');
});

test('resolveClientEffort & adapters: explicit effort wins, fallbackEffort supplies session effort when CLI drops output_config.effort, standalone default stays high', () => {
  assert.equal(upstreamEffort(''), 'high');
  assert.equal(resolveClientEffort('', ''), 'high');
  assert.equal(resolveClientEffort('', 'low'), 'low');
  assert.equal(resolveClientEffort('', 'medium'), 'medium');
  assert.equal(resolveClientEffort('high', 'low'), 'high');
  assert.equal(resolveClientEffort('low', 'high'), 'low');

  let currentFallback = 'low';
  const claude = createClaudeAdapter({ defaultModel: 'Glm-5.3', resolve: x => x, fallbackEffort: () => currentFallback });
  const unrecognizedTurn = claude.convertRequest({
    model: 'Glm-5.3',
    max_tokens: 32000,
    thinking: { type: 'enabled', budget_tokens: 31999 },
    tools: [{ name: 'Write', description: 'Write file', input_schema: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', content: 'Implement solution.py' }],
  });
  assert.equal(unrecognizedTurn.reasoning_effort, 'low');

  currentFallback = 'medium';
  assert.equal(claude.convertRequest({
    model: 'Glm-5.3', max_tokens: 32000, thinking: { type: 'enabled', budget_tokens: 31999 },
    messages: [{ role: 'user', content: 'Implement solution.py' }],
  }).reasoning_effort, 'medium');

  assert.equal(claude.convertRequest({
    model: 'Glm-5.3', max_tokens: 32000, thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
    messages: [{ role: 'user', content: 'Deep review' }],
  }).reasoning_effort, 'high');

  const codex = createCodexAdapter({ defaultModel: 'deepseek-v4.1-flash-1214', resolve: x => x, fallbackEffort: () => 'low' });
  assert.equal(codex.convertRequest({ model: 'deepseek-v4.1-flash-1214', input: 'hi' }).reasoning_effort, 'low');
  assert.equal(codex.convertRequest({ model: 'deepseek-v4.1-flash-1214', input: 'hi', reasoning: { effort: 'high' } }).reasoning_effort, 'high');

  const dsh = createDshAdapter({ defaultModel: 'deepseek-v4.1-flash-1214', resolve: x => x, fallbackEffort: () => 'low' });
  assert.equal(dsh.convertRequest({ model: 'deepseek-v4.1-flash-1214', thinking: { type: 'enabled' }, messages: [{ role: 'user', content: 'hi' }] }).reasoning_effort, 'low');
});

test('isClaudeBackgroundRequest & live server.mjs wire verification: verifies upstream thinkingRequests and lastReasoningEffort across main, background, and explicit short Q&A turns', async t => {
  // 1. Classifier boundary checks (including Codex P1-5 counterexample)
  assert.equal(isClaudeBackgroundRequest({
    model: 'Glm-5.3', max_tokens: 512, thinking: { type: 'enabled', budget_tokens: 31999 },
    messages: [{ role: 'user', content: 'Extract bash command prefix: python eval_srs.py' }],
  }), true, 'tool-less small background sub-request with global 31999 budget is detected');

  assert.equal(isClaudeBackgroundRequest({
    model: 'Glm-5.3', max_tokens: 4096, thinking: { type: 'enabled', budget_tokens: 2048 },
    messages: [{ role: 'user', content: '请推导这个算法的时间复杂度，并说明最坏情况。' }],
  }), false, 'Codex P1-5: short foreground Q&A with explicit valid budget_tokens < max_tokens preserves thinking');

  assert.equal(isClaudeBackgroundRequest({
    model: 'Glm-5.3', max_tokens: 2048, thinking: { type: 'enabled', budget_tokens: 1024 },
    messages: [{ role: 'user', content: '简短回答但显式开启了思考预算' }],
  }), false, 'max_tokens=2048 with explicit budget_tokens=1024 preserves thinking');

  assert.equal(isClaudeBackgroundRequest({
    model: 'Glm-5.3', max_tokens: 1500, thinking: { type: 'enabled', budget_tokens: 1024 },
    system: 'Generate a concise title for this coding session.',
    messages: [{ role: 'user', content: 'Fix bug' }],
  }), true, 'unmistakable Claude Code internal title helper system prompt up to 2048 tokens strips thinking');

  assert.equal(isClaudeBackgroundRequest({
    model: 'Glm-5.3', max_tokens: 32000, thinking: { type: 'enabled', budget_tokens: 31999 },
    messages: [{ role: 'user', content: 'Pure Q&A session with --tools ""' }],
  }), false, 'normal main turn with max_tokens=32000 is never misclassified');

  // 2. Live server.mjs wire verification via /admin/status mockUpstream counters
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-proxy-opt-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const proxyDir = path.join(root, 'company-model-proxy');
  fs.mkdirSync(proxyDir, { recursive: true });
  const proxyKey = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6';

  const running = main(['--data-dir', root, '--port', '0', '--mock-upstream'], {
    env: { ...process.env, AI_HUB_COMPANY_PROXY_KEY: proxyKey },
  });
  let port = 0;
  for (let i = 0; i < 60; i++) {
    try {
      const st = JSON.parse(fs.readFileSync(path.join(proxyDir, 'proxy-state.json'), 'utf8'));
      if (st.port > 0 && st.ready) { port = st.port; break; }
    } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(port > 0, 'proxy server bound and ready');
  companyModelProxy.setEndpointPort(root, port);
  companyModelProxy.noteLiveEndpoint(root, { port, key: proxyKey });

  t.after(async () => {
    companyModelProxy.noteLiveEndpoint(root, null);
    await fetch(`http://127.0.0.1:${port}/admin/shutdown`, {
      method: 'POST', headers: { Authorization: `Bearer ${proxyKey}` },
    }).catch(() => {});
    await running.catch(() => {});
  });

  const readMockStats = async () => {
    const r = await fetch(`http://127.0.0.1:${port}/admin/status`, { headers: { Authorization: `Bearer ${proxyKey}` } });
    return (await r.json()).mockUpstream;
  };

  // (a) Main turn with __eff_low token -> upstream receives thinking=enabled, reasoning_effort='low'
  const mainLow = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': `${proxyKey}.sess-live__eff_low` },
    body: JSON.stringify({
      model: 'GLM-5.2-WX', max_tokens: 32000, stream: true,
      thinking: { type: 'enabled', budget_tokens: 31999 },
      tools: [{ name: 'Bash', input_schema: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: 'Run evaluation' }],
    }),
  });
  assert.equal(mainLow.status, 200);
  await mainLow.text();
  let st = await readMockStats();
  assert.equal(st.chat, 1);
  assert.equal(st.thinkingRequests, 1);
  assert.equal(st.lastReasoningEffort, 'low');

  // (b) Live mid-session effort switch to 'medium' overrides token's __eff_low on the very next turn
  const syncRes = await companyModelProxy.syncSessionEffort(root, 'sess-live', 'medium');
  assert.equal(syncRes.ok, true);
  const mainMed = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': `${proxyKey}.sess-live__eff_low` },
    body: JSON.stringify({
      model: 'GLM-5.2-WX', max_tokens: 32000, stream: true,
      thinking: { type: 'enabled', budget_tokens: 31999 },
      tools: [{ name: 'Bash', input_schema: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: 'Next step' }],
    }),
  });
  assert.equal(mainMed.status, 200);
  await mainMed.text();
  st = await readMockStats();
  assert.equal(st.chat, 2);
  assert.equal(st.thinkingRequests, 2);
  assert.equal(st.lastReasoningEffort, 'medium');

  // (c) Non-streaming AND streaming background sub-requests -> thinking stripped on wire (thinkingRequests stays 2, lastReasoningEffort === null)
  for (const stream of [false, true]) {
    const bgRes = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': `${proxyKey}.sess-live__eff_low` },
      body: JSON.stringify({
        model: 'GLM-5.2-WX', max_tokens: 256, stream,
        thinking: { type: 'enabled', budget_tokens: 31999 },
        messages: [{ role: 'user', content: 'Generate a 4-word title for this coding session' }],
      }),
    });
    assert.equal(bgRes.status, 200);
    await bgRes.text();
  }
  st = await readMockStats();
  assert.equal(st.chat, 4);
  assert.equal(st.thinkingRequests, 2, 'background sub-requests did NOT enable thinking upstream');
  assert.equal(st.lastReasoningEffort, null, 'background sub-requests omitted reasoning_effort upstream');

  // (d) Short foreground Q&A with explicit valid budget_tokens (2048 < 4096) -> thinking IS preserved on wire!
  const shortFg = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': `${proxyKey}.sess-live__eff_low` },
    body: JSON.stringify({
      model: 'GLM-5.2-WX', max_tokens: 4096, stream: true,
      thinking: { type: 'enabled', budget_tokens: 2048 },
      messages: [{ role: 'user', content: '请推导这个算法的时间复杂度。' }],
    }),
  });
  assert.equal(shortFg.status, 200);
  await shortFg.text();
  st = await readMockStats();
  assert.equal(st.chat, 5);
  assert.equal(st.thinkingRequests, 3, 'explicit budget_tokens foreground short Q&A preserved thinking');
  assert.equal(st.lastReasoningEffort, 'medium');

  // (e) Replay saved session efforts from real state.json ({ sessions: [{ hubId }] }) + live listSessions after proxy restart
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify({
    version: 1,
    sessions: [
      { hubId: 'sess-replayed', kind: 'claude', companyRoute: 'proxy', effort: 'high' },
      { hubId: 'sess-live-override', kind: 'claude', companyRoute: 'proxy', effort: 'low' },
      { hubId: 'sess-gw-skip', kind: 'claude', companyRoute: 'proxy', companyUpstream: 'gateway', effort: 'high' },
    ],
  }));
  const svc = new CompanyProxyService({
    dataDir: root,
    isEnabled: () => true,
    mock: true,
    listSessions: () => [{ id: 'sess-live-override', kind: 'claude', companyRoute: 'proxy', effort: 'medium' }],
  });
  await svc.replayActiveSessionEfforts();
  const replayedTurn = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': `${proxyKey}.sess-replayed__eff_low` },
    body: JSON.stringify({
      model: 'GLM-5.2-WX', max_tokens: 32000, stream: true,
      thinking: { type: 'enabled', budget_tokens: 31999 },
      tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: 'Check replayed high effort' }],
    }),
  });
  assert.equal(replayedTurn.status, 200);
  await replayedTurn.text();
  st = await readMockStats();
  assert.equal(st.lastReasoningEffort, 'high', 'replayActiveSessionEfforts restored high effort from state.json hubId');

  const liveOverrideTurn = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': `${proxyKey}.sess-live-override__eff_low` },
    body: JSON.stringify({
      model: 'GLM-5.2-WX', max_tokens: 32000, stream: true,
      thinking: { type: 'enabled', budget_tokens: 31999 },
      tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: 'Check live in-memory override medium effort' }],
    }),
  });
  assert.equal(liveOverrideTurn.status, 200);
  await liveOverrideTurn.text();
  st = await readMockStats();
  assert.equal(st.lastReasoningEffort, 'medium', 'replayActiveSessionEfforts preferred live listSessions effort over stale state.json');
});

test('account-router: inFlight avoids busy accounts and guarantees zero leak on makeProvider sync throw, 429, and stream cancel()', async () => {
  let releaseFirstStream;
  const firstStreamGate = new Promise(r => { releaseFirstStream = r; });
  let throwOnMakeProviderC = true;

  const router = createAccountRouter({
    listAccounts: () => [
      { id: 'aaaaaa1', kind: 'pool' },
      { id: 'bbbbbb2', kind: 'pool' },
      { id: 'cccccc3', kind: 'pool' },
      { id: 'personal', kind: 'personal' },
    ],
    makeProvider: account => {
      if (account.id === 'cccccc3' && throwOnMakeProviderC) {
        throw new Error('COMPANY_SIGNER_UNAVAILABLE');
      }
      return {
        complete: async () => {
          if (account.id === 'aaaaaa1') {
            const encoder = new TextEncoder();
            const stream = new ReadableStream({
              async start(controller) {
                controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\n'));
                await firstStreamGate;
                controller.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
                controller.close();
              },
            });
            return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          }
          return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      };
    },
  });

  // 1. Pinned call to cccccc3 where makeProvider throws synchronously MUST NOT leak inFlight!
  // Note pickPinned assigns sticky('s-err' -> 'cccccc3'), so cccccc3 now has sessions=1, inFlight=0.
  await assert.rejects(
    router.complete({ model: 'GLM-5.2-WX' }, { sessionTag: 's-err', pin: 'cccccc3', trackStream: true }),
    /COMPANY_SIGNER_UNAVAILABLE/
  );
  assert.equal(router.snapshot().accounts.find(a => a.id === 'cccccc3').inFlight, undefined, 'no inFlight leak on makeProvider throw');
  throwOnMakeProviderC = false;

  // 2. s1 holds an active stream on aaaaaa1 (sessions=1, inFlight=1); s2 finishes on bbbbbb2 (sessions=1, inFlight=0).
  // Now all three pool accounts have equal sticky load (sessions=1), while ONLY aaaaaa1 has inFlight=1!
  const res1 = await router.complete({ model: 'GLM-5.2-WX' }, { sessionTag: 's1', trackStream: true });
  await (await router.complete({ model: 'GLM-5.2-WX' }, { sessionTag: 's2', trackStream: true })).text();
  assert.equal(router.snapshot().accounts.find(a => a.id === 'aaaaaa1').inFlight, 1);

  // s4 arrives while aaaaaa1 has sessions=1, inFlight=1 and bbbbbb2 has sessions=1, inFlight=0 -> skips busy aaaaaa1 and picks idle bbbbbb2!
  await (await router.complete({ model: 'GLM-5.2-WX' }, { sessionTag: 's4', trackStream: true })).text();
  assert.equal(router.accountFor('s4'), 'bbbbbb2');

  // 3. Client cancels active stream res1 mid-flight -> inFlight decrements to 0 cleanly!
  await res1.body.cancel('client-aborted');
  releaseFirstStream();
  assert.equal(router.snapshot().accounts.find(a => a.id === 'aaaaaa1').inFlight, undefined, 'inFlight clears on stream cancel');
});

test('external-cli-proxy: handles pre-upgrade legacy v2 backup missing model_reasoning_effort without losing user config, and preserves user effort on re-sync', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ext-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });

  const origCodex = Buffer.from('# user comment\r\nmodel = "gpt-5"\r\nmodel_reasoning_effort = "high"\r\n\r\n[tui]\r\ntheme = "dark"\r\n', 'utf8');
  fs.writeFileSync(path.join(homeDir, '.codex', 'config.toml'), origCodex);

  const ep = companyModelProxy.ensureEndpoint(dataDir, { preferredPort: 18765 });
  externalCliProxy.enableExternalCli(dataDir, { homeDir, endpoint: ep, model: 'GLM-5.2-WX' });

  // Simulate a pre-upgrade v2 backup on disk whose codex.rootLines did NOT contain the `model_reasoning_effort` key!
  const backupFile = path.join(companyModelProxy.proxyDir(dataDir), externalCliProxy.BACKUP_FILE);
  const legacyBackup = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
  delete legacyBackup.codex.rootLines.model_reasoning_effort;
  assert.equal(Object.prototype.hasOwnProperty.call(legacyBackup.codex.rootLines, 'model_reasoning_effort'), false);
  fs.writeFileSync(backupFile, JSON.stringify(legacyBackup, null, 2) + '\n', 'utf8');

  // User adds an MCP server AND tweaks model_reasoning_effort to "medium" mid-session, then Hub re-syncs port
  const modifiedToml = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8')
    .replace('model_reasoning_effort = "low"', 'model_reasoning_effort = "medium"')
    + '\n[mcp_servers.added_mid_session]\ncommand = "node"\n';
  fs.writeFileSync(path.join(homeDir, '.codex', 'config.toml'), modifiedToml, 'utf8');

  externalCliProxy.syncExternalCli(dataDir, { homeDir, endpoint: { port: 18766, key: ep.key }, model: 'GLM-5.2-WX' });
  const afterResync = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
  assert.match(afterResync, /^model_reasoning_effort = "medium"$/m, 'non-forced re-sync preserves user-edited effort');

  // Now user disables external CLI sync -> field-level restore MUST recover original `model_reasoning_effort = "high"` from origRawBase64!
  externalCliProxy.disableExternalCli(dataDir, { homeDir });
  const restoredToml = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
  assert.match(restoredToml, /^model_reasoning_effort = "high"$/m, 'pre-upgrade original model_reasoning_effort restored via origRawBase64 backfill');
  assert.match(restoredToml, /\[mcp_servers\.added_mid_session\]/, 'mid-session MCP addition preserved');
});

test('strict route isolation: Gateway, Own API, and read-only sessions stay untouched across Claude, Codex, OpenCode, Qwen, and ZCode', t => {
  // 1. Codex catalog: companyDirect=true gets 40KB & company instructions; default (Own API / Gateway) stays 10KB & baseline instructions
  const models = [{ id: 'deepseek-v4.1-flash-1214', input: 344064 }];
  const directCat = companyModelProxy.codexCatalog(['deepseek-v4.1-flash-1214'], 'd', models, { cap: Infinity, companyDirect: true });
  const ownOrGwCat = companyModelProxy.codexCatalog(['deepseek-v4.1-flash-1214'], 'd', models, { cap: Infinity });
  assert.equal(directCat.models[0].truncation_policy.limit, 40000);
  assert.equal(ownOrGwCat.models[0].truncation_policy.limit, 10000, 'Own API and Gateway keep baseline 10KB truncation');
  assert.notEqual(directCat.models[0].base_instructions, ownOrGwCat.models[0].base_instructions);

  // 2. Claude company prompt section: ONLY active on writable Company Direct (CodeAgent account) sessions
  assert.equal(companyModelProxy.claudeCompanyPromptSection({ kind: 'claude', companyRoute: 'proxy' })?.label, '公司模型执行适配');
  assert.equal(companyModelProxy.claudeCompanyPromptSection({ kind: 'claude', companyRoute: 'proxy', companyUpstream: 'gateway' }), null, 'gateway excluded');
  assert.equal(companyModelProxy.claudeCompanyPromptSection({ kind: 'claude', companyRoute: 'proxy', companyGatewayId: 'src_1' }), null, 'named gateway excluded');
  assert.equal(companyModelProxy.claudeCompanyPromptSection({ kind: 'claude', companyRoute: 'proxy', memberReadOnly: true }), null, 'read-only member excluded');
  assert.equal(companyModelProxy.claudeCompanyPromptSection({ kind: 'claude', companyRoute: 'proxy', permissionMode: 'plan' }), null, 'plan mode excluded');

  // 3. OpenCode thinkingFields: company direct defaults to low, Own API and Gateway keep baseline high
  assert.deepEqual(opencodeProfile.thinkingFields({ id: 'company', gateway: false, thinking: true }), { reasoning: true, options: { reasoningEffort: 'low' } });
  assert.deepEqual(opencodeProfile.thinkingFields({ id: 'own', thinking: true }), { reasoning: true, options: { reasoningEffort: 'high' } });
  assert.deepEqual(opencodeProfile.thinkingFields({ id: 'company', gateway: true, thinking: true }), { reasoning: true, options: { reasoningEffort: 'high' } });

  // 4. Qwen Code & ZCode: maxTokens=32768 ONLY on company direct, omitted on Own API / Gateway
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-acp-iso-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const qwenPkg = path.join(root, 'qwen-pkg');
  fs.mkdirSync(qwenPkg, { recursive: true });
  fs.writeFileSync(path.join(qwenPkg, 'cli.js'), '');
  fs.writeFileSync(path.join(qwenPkg, 'package.json'), JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.29.6' }));

  const piProfile = require('../core/pi-cli-profile');
  const savedNodeFor = piProfile.nodeFor;
  const savedOcRoutes = opencodeProfile.availableRoutes;
  piProfile.nodeFor = () => process.execPath;
  try {
    // Qwen on Own API -> no maxTokens injected
    const ownCfg = { companyCli: true, dshBackend: 'api', dshApiBaseUrl: 'http://127.0.0.1:18080/v1', dshApiKey: 'sk-own', dshApiModel: 'qwen3-coder' };
    const qOwn = qwenProfile.buildQwenAcpOptions('qwen', { id: 'q-own', cwd: root }, ownCfg, path.join(root, 'qown'), {
      PATH: '', AI_HUB_QWEN_PATH: path.join(qwenPkg, 'cli.js'),
    });
    const qOwnGen = JSON.parse(fs.readFileSync(path.join(qOwn.launch.env.QWEN_HOME, 'settings.json'), 'utf8')).modelProviders.openai[0].generationConfig;
    assert.equal(qOwnGen.maxTokens, undefined, 'Own API Qwen omits maxTokens');

    // ZCode on Gateway -> keeps minimal { name: id }
    const gwRoute = {
      id: 'company', provider: 'hub-company', keyEnv: 'AI_HUB_COMPANY_MODEL_KEY', key: 'tok.s1__gw',
      baseURL: 'http://127.0.0.1:18765/v1', models: ['Glm-5.3'], defaultModel: 'Glm-5.3', gateway: true, contextOf: () => 202752,
    };
    opencodeProfile.availableRoutes = () => [gwRoute];
    const zRt = path.join(root, 'zrt', 'node_modules');
    for (const rel of [zcodeProfile.ZCODE_ENTRY, zcodeProfile.ZCODE_RUNTIME, zcodeProfile.ZCODE_ACP_ENTRY]) {
      fs.mkdirSync(path.dirname(path.join(zRt, rel)), { recursive: true });
      fs.writeFileSync(path.join(zRt, rel), '');
    }
    fs.writeFileSync(path.join(zRt, zcodeProfile.ZCODE_PACKAGE, 'package.json'), JSON.stringify({ name: zcodeProfile.ZCODE_PACKAGE, version: zcodeProfile.ZCODE_VERSION }));
    const zGw = zcodeProfile.buildZcodeAcpOptions('glm', { id: 'z-gw', cwd: root }, {}, path.join(root, 'zgw'), {
      PATH: '', AI_HUB_ZCODE_PATH: path.join(root, 'zrt'),
    });
    const zGwModel = JSON.parse(fs.readFileSync(path.join(zGw.home, '.zcode', 'v2', 'config.json'), 'utf8')).provider[zcodeProfile.PROVIDER_ID].models['Glm-5.3'];
    assert.deepEqual(zGwModel, { name: 'Glm-5.3' }, 'Gateway ZCode preserves baseline model schema');
  } finally {
    piProfile.nodeFor = savedNodeFor;
    opencodeProfile.availableRoutes = savedOcRoutes;
  }
});

test('IPC effort handlers: defers cleanly when proxy not yet started, rejects metadata update when active proxy sync fails, and never swallows transport errors', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ipc-effort-'));
  const prevDataDir = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = root;
  t.after(() => {
    companyModelProxy.noteLiveEndpoint(root, null);
    if (prevDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prevDataDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const handlers = new Map();
  const fakeIpc = { handle: (name, fn) => handlers.set(name, fn) };
  const metas = [];
  const session = { id: 's-company', kind: 'claude', companyRoute: 'proxy', effort: 'low' };
  let engineError = null;
  const native = {
    setEffort: async level => {
      if (engineError) throw new Error(engineError);
      return { effort: level, output: `Set effort level to ${level}` };
    },
    noteEffort: () => {},
  };
  const sm = {
    getSession: id => (id === 's-company' ? session : null),
    getNativeClaude: id => (id === 's-company' ? native : null),
    updateSessionMeta: (id, patch) => { metas.push(patch); return { ...session, ...patch }; },
  };
  registerPromptSubmitIpc(fakeIpc, { sessionManager: sm, sendToRenderer: () => {} });
  const setNative = handlers.get('claude-native:set-effort');

  // 1. Lazy-start before proxy boots -> deferred:true allows saving metadata for replayActiveSessionEfforts
  const deferredRes = await setNative({}, { sessionId: 's-company', effort: 'medium' });
  assert.equal(deferredRes.ok, true);
  assert.equal(metas.length, 1);
  metas.length = 0;

  // 2. When proxy IS registered as running (unreachable dead port) -> sync fails, returns ok:false, metadata NOT updated!
  companyModelProxy.noteLiveEndpoint(root, { port: 9, key: 'b'.repeat(48) });
  const failRes = await setNative({}, { sessionId: 's-company', effort: 'high' });
  assert.equal(failRes.ok, false);
  assert.match(failRes.error, /反代尚未就绪/);
  assert.equal(metas.length, 0, 'Hub metadata not falsely updated when live proxy sync failed');

  // 3. Transport timeout error from engine is NOT swallowed as proxyManaged!
  engineError = '等待引擎响应超时 (timeout)';
  const timeoutRes = await setNative({}, { sessionId: 's-company', effort: 'high' });
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error, /超时/);
  assert.equal(metas.length, 0);
});
