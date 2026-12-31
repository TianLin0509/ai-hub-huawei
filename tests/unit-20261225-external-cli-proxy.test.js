'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

test('external-cli-proxy restores custom user configs 100% byte-for-byte (Buffer.compare === 0) on enable -> disable, never touching Codex auth.json', t => {
  const extCli = require('../core/external-cli-proxy');
  const hubProxy = require('../core/company-model-proxy');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ext-byteexact-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'hub-data');
  const homeDir = path.join(root, 'user-home');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.dsh'), { recursive: true });

  // Deliberately non-standard formatting: UTF-8 BOM, 4-space indentation, CRLF line endings, custom comments, no trailing newline
  const claudeFile = path.join(homeDir, '.claude', 'settings.json');
  const codexFile = path.join(homeDir, '.codex', 'config.toml');
  const codexAuthFile = path.join(homeDir, '.codex', 'auth.json');
  const dshFile = path.join(homeDir, '.dsh', 'settings.yaml');

  const origClaudeBytes = Buffer.from(
    '\uFEFF{\r\n    "permissions": { "allow": ["Read", "Grep"] },\r\n    "env": {\r\n        "ANTHROPIC_API_KEY": "sk-custom-4space",\r\n        "NO_PROXY": "corp.internal",\r\n        "MY_FLAG": "1"\r\n    }\r\n}',
    'utf8'
  );
  const origCodexBytes = Buffer.from(
    '# User custom comment at top\r\nmodel = "gpt-5"\r\ncustom_root = "preserve"\r\n\r\n[tui]\r\ntheme = "solarized"  # inline comment\r\n\r\n[projects."D:\\\\MyRepo"]\r\ntrust_level = "trusted"',
    'utf8'
  );
  const origAuthBytes = Buffer.from(
    '{"auth_mode":"chatgpt","OPENAI_API_KEY":null,"tokens":{"id_token":"jwt-1","access_token":"jwt-2"}}',
    'utf8'
  );
  const origDshBytes = Buffer.from(
    '{\r\n    "agent-default-model": { "provider": "own", "model": "deepseek-v4" },\r\n    "theme": "compact"\r\n}',
    'utf8'
  );

  fs.writeFileSync(claudeFile, origClaudeBytes);
  fs.writeFileSync(codexFile, origCodexBytes);
  fs.writeFileSync(codexAuthFile, origAuthBytes);
  fs.writeFileSync(dshFile, origDshBytes);

  const ep = hubProxy.ensureEndpoint(dataDir, { preferredPort: 18765 });
  const r1 = extCli.enableExternalCli(dataDir, {
    homeDir,
    env: { NO_PROXY: 'intra.company.local', USERPROFILE: homeDir },
    endpoint: ep,
    model: 'GLM-5.2-WX',
  });
  assert.equal(r1.ok, true);
  assert.equal(Buffer.compare(fs.readFileSync(codexAuthFile), origAuthBytes), 0, 'auth.json never touched during enable');

  // Rotate endpoint key (1-click revocation) and re-sync
  const oldKey = ep.key;
  const rotated = hubProxy.rotateEndpointKey(dataDir, { preferredPort: 18765 });
  assert.notEqual(rotated.key, oldKey);
  extCli.syncExternalCli(dataDir, { homeDir, endpoint: rotated, model: 'GLM-5.2-WX' });
  assert.match(fs.readFileSync(claudeFile, 'utf8'), new RegExp(rotated.key));
  assert.doesNotMatch(fs.readFileSync(claudeFile, 'utf8'), new RegExp(oldKey));

  // Disable -> must restore every single byte identically (SHA-256 and Buffer.compare === 0)!
  extCli.disableExternalCli(dataDir, { homeDir });
  const afterClaudeBytes = fs.readFileSync(claudeFile);
  const afterCodexBytes = fs.readFileSync(codexFile);
  const afterAuthBytes = fs.readFileSync(codexAuthFile);
  const afterDshBytes = fs.readFileSync(dshFile);

  assert.equal(sha256(afterClaudeBytes), sha256(origClaudeBytes));
  assert.equal(Buffer.compare(afterClaudeBytes, origClaudeBytes), 0, 'Claude settings.json restored byte-for-byte');
  assert.equal(sha256(afterCodexBytes), sha256(origCodexBytes));
  assert.equal(Buffer.compare(afterCodexBytes, origCodexBytes), 0, 'Codex config.toml restored byte-for-byte');
  assert.equal(Buffer.compare(afterAuthBytes, origAuthBytes), 0, 'Codex auth.json untouched byte-for-byte');
  assert.equal(sha256(afterDshBytes), sha256(origDshBytes));
  assert.equal(Buffer.compare(afterDshBytes, origDshBytes), 0, 'DSH settings.yaml restored byte-for-byte');
});

test('external-cli-proxy preserves mid-session user additions via field-level fallback and protects backup on syntax corruption (H1/M2/M4/M5)', t => {
  const extCli = require('../core/external-cli-proxy');
  const hubProxy = require('../core/company-model-proxy');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ext-mid-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'hub-data');
  const homeDir = path.join(root, 'user-home');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.dsh'), { recursive: true });

  // M4: Malformed settings.json on initial enable fails cleanly without setting enabled=true
  fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), '{ invalid');
  assert.throws(
    () => extCli.enableExternalCli(dataDir, { homeDir, endpoint: { port: 18765, key: 'a'.repeat(48) }, model: 'GLM-5.2-WX' }),
    /Claude Code settings\.json 格式有误/
  );
  assert.equal(extCli.isEnabled(dataDir), false);

  const origClaude = {
    permissions: { allow: ['Read'] },
    mcpServers: { demo: { command: 'node', args: ['a.js'] } },
    env: { ANTHROPIC_API_KEY: 'sk-user-orig', NO_PROXY: 'corp.internal', CUSTOM_VAR: 'keep-me' },
  };
  fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify(origClaude, null, 2));
  fs.writeFileSync(path.join(homeDir, '.codex', 'config.toml'), 'model = "gpt-5"\n\n[tui]\ntheme = "dark"\n');
  fs.writeFileSync(path.join(homeDir, '.dsh', 'settings.yaml'), '# hand-written yaml\nmodel: deepseek-chat\n');

  const key = '0123456789abcdef0123456789abcdef0123456789abcdef';
  const r1 = extCli.enableExternalCli(dataDir, {
    homeDir,
    env: { no_proxy: 'git.company.local', USERPROFILE: homeDir },
    endpoint: { port: 18765, key },
    model: 'GLM-5.2-WX',
  });
  assert.equal(r1.dshSynced, false, 'hand-written DSH YAML left untouched');

  // M5: NO_PROXY === no_proxy containing both user and host entries
  const claudeOn = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeOn.env.NO_PROXY, claudeOn.env.no_proxy);
  assert.match(claudeOn.env.NO_PROXY, /corp\.internal/);
  assert.match(claudeOn.env.NO_PROXY, /git\.company\.local/);

  // User adds new MCP server in Claude & Codex while sync is active (M2)
  claudeOn.mcpServers.addedMidSession = { command: 'python', args: ['srv.py'] };
  fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify(claudeOn, null, 2));
  const codexOn = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
  fs.writeFileSync(path.join(homeDir, '.codex', 'config.toml'), codexOn + '\n[mcp_servers.added_while_on]\ncommand = "uvx"\n');

  // H1: Syntax error during disable preserves backup and keeps enabled=true
  const validClaudeMid = fs.readFileSync(path.join(homeDir, '.claude', 'settings.json'), 'utf8');
  fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), '{ broken,,,');
  assert.throws(() => extCli.disableExternalCli(dataDir, { homeDir }), /Claude Code settings\.json 格式有误/);
  assert.equal(extCli.isEnabled(dataDir), true);
  assert.equal(fs.existsSync(path.join(hubProxy.proxyDir(dataDir), extCli.BACKUP_FILE)), true);

  // Fix syntax and disable -> original managed keys restored AND mid-session additions preserved!
  fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), validClaudeMid);
  extCli.disableExternalCli(dataDir, { homeDir });
  assert.equal(extCli.isEnabled(dataDir), false);

  const claudeRestored = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeRestored.env.ANTHROPIC_API_KEY, 'sk-user-orig');
  assert.equal(claudeRestored.env.ANTHROPIC_BASE_URL, undefined);
  assert.deepEqual(claudeRestored.mcpServers.addedMidSession, { command: 'python', args: ['srv.py'] });

  const codexRestored = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
  assert.match(codexRestored, /model = "gpt-5"/);
  assert.match(codexRestored, /\[mcp_servers\.added_while_on\]/);
  assert.doesNotMatch(codexRestored, /experimental_bearer_token/);
});

test('external-cli-proxy preserves user additions across intermediate re-syncs, rejects corrupted/missing backups, ignores stale pre-enable backups, handles DSH YAML conversion, and isolates CLAUDE_CODE_MAX_CONTEXT_TOKENS in Hub sessions', t => {
  const extCli = require('../core/external-cli-proxy');
  const hubProxy = require('../core/company-model-proxy');
  const connection = require('../core/claude-connection-settings');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ext-r2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'hub-data');
  const homeDir = path.join(root, 'user-home');
  const ep = hubProxy.ensureEndpoint(dataDir, { preferredPort: 18765 });

  // 1. Med #3: Stale leftover backup on disk when enabled === false MUST NOT overwrite user edits made before a fresh enable!
  fs.mkdirSync(hubProxy.proxyDir(dataDir), { recursive: true });
  fs.writeFileSync(path.join(hubProxy.proxyDir(dataDir), extCli.BACKUP_FILE), JSON.stringify({
    active: true,
    version: 2,
    homeDir,
    claude: { existed: true, origRawBase64: Buffer.from('{"stale":true}', 'utf8').toString('base64'), hadEnvObject: false, env: {} },
    codex: { existed: false, rootLines: {}, providerBlock: null, origRawBase64: null },
    dsh: { existed: false, isJson: true, origRawBase64: null },
  }));

  // Start with NO files in homeDir at all (even worse subcase of High #1: originally absent files!)
  extCli.enableExternalCli(dataDir, { homeDir, endpoint: ep, model: 'deepseek-v4.1-flash-1017' });

  const claudeFile = path.join(homeDir, '.claude', 'settings.json');
  const codexFile = path.join(homeDir, '.codex', 'config.toml');
  const dshFile = path.join(homeDir, '.dsh', 'settings.yaml');

  // Med #5: External settings.json has DeepSeek CLAUDE_CODE_MAX_CONTEXT_TOKENS (e.g. 326860 or unset),
  // Hub's own Claude session overlay MUST explicitly include CLAUDE_CODE_MAX_CONTEXT_TOKENS so it never leaks!
  assert.equal(connection.CONNECTION_KEYS.includes('CLAUDE_CODE_MAX_CONTEXT_TOKENS'), true);
  const glmSessionOverlay = connection.connectionEnv(
    { COMPANY_CLI: true, CLAUDE_BACKEND: 'proxy' },
    {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:18765',
      ANTHROPIC_AUTH_TOKEN: 'sess-tok',
      ANTHROPIC_MODEL: 'GLM-5.2-WX',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '161484',
    },
    'GLM-5.2-WX'
  );
  assert.equal(glmSessionOverlay.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '161484');
  const ownApiOverlay = connection.connectionEnv(
    { COMPANY_CLI: true, CLAUDE_BACKEND: 'local', CLAUDE_API_BASE_URL: 'https://own.example.test', CLAUDE_API_KEY: 'k', CLAUDE_API_MODEL: 'own-sonnet' },
    {},
    'own-sonnet'
  );
  assert.equal(ownApiOverlay.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '', 'own-API session clears external settings.json CLAUDE_CODE_MAX_CONTEXT_TOKENS');

  // 2. High #1: User adds MCP / project trust / DSH custom provider to ALL 3 files, THEN Hub restarts and runs syncExternalCli!
  const cMid = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
  cMid.mcpServers = { surviveResync: { command: 'node', args: ['mcp.js'] } };
  fs.writeFileSync(claudeFile, JSON.stringify(cMid, null, 2));

  const xMid = fs.readFileSync(codexFile, 'utf8');
  fs.writeFileSync(codexFile, xMid + '\n[projects."D:\\\\Work"]\ntrust_level = "trusted"\n');

  const dMid = JSON.parse(fs.readFileSync(dshFile, 'utf8'));
  const syncedModels = dMid['llm-pi-ai'].providers['company-proxy'].models;
  assert.ok(syncedModels.length);
  for (const model of syncedModels) assert.deepEqual(model.input, ['text', 'image']);
  dMid['llm-pi-ai'].providers.myOwn = { api: 'openai-completions', baseURL: 'https://own.example.test/v1' };
  fs.writeFileSync(dshFile, JSON.stringify(dMid, null, 2));

  // Simulate Hub restart / port or model re-sync!
  extCli.syncExternalCli(dataDir, { homeDir, endpoint: ep, model: 'GLM-5.2-WX' });

  // 3. Med #2: Corrupted backup file or missing backup while enabled MUST throw instead of silently claiming restored!
  const bPath = path.join(hubProxy.proxyDir(dataDir), extCli.BACKUP_FILE);
  const goodBackupBytes = fs.readFileSync(bPath);
  fs.writeFileSync(bPath, '{corrupted-backup');
  assert.throws(() => extCli.disableExternalCli(dataDir, { homeDir }), /备份文件损坏/);
  assert.equal(extCli.isEnabled(dataDir), true);

  fs.unlinkSync(bPath);
  assert.throws(() => extCli.disableExternalCli(dataDir, { homeDir }), /未找到备份文件/);
  assert.equal(extCli.isEnabled(dataDir), true);
  fs.writeFileSync(bPath, goodBackupBytes);

  // Now disable -> High #1: NONE of the 3 files may be deleted or reverted to stale backup; all user additions must survive!
  extCli.disableExternalCli(dataDir, { homeDir });
  assert.equal(extCli.isEnabled(dataDir), false);

  const cAfter = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
  assert.equal(cAfter.stale, undefined, 'stale pre-enable backup ignored');
  assert.equal(cAfter.env, undefined, 'managed proxy env removed');
  assert.deepEqual(cAfter.mcpServers.surviveResync, { command: 'node', args: ['mcp.js'] });

  const xAfter = fs.readFileSync(codexFile, 'utf8');
  assert.match(xAfter, /\[projects\."D:\\\\Work"\]/);
  assert.doesNotMatch(xAfter, /company-proxy/);

  const dAfter = JSON.parse(fs.readFileSync(dshFile, 'utf8'));
  assert.deepEqual(dAfter['llm-pi-ai'].providers.myOwn, { api: 'openai-completions', baseURL: 'https://own.example.test/v1' });
  assert.equal(dAfter['llm-pi-ai'].providers['company-proxy'], undefined);

  // 4. Med #4: Enable again, then convert ~/.dsh/settings.yaml to native non-JSON YAML -> disable restores Claude & Codex cleanly without failing!
  extCli.enableExternalCli(dataDir, { homeDir, endpoint: ep, model: 'GLM-5.2-WX' });
  const nativeYaml = '# DSH rewrote as YAML\ntheme: dark\n';
  fs.writeFileSync(dshFile, nativeYaml, 'utf8');
  const disYaml = extCli.disableExternalCli(dataDir, { homeDir });
  assert.equal(disYaml.ok, true);
  assert.equal(disYaml.dshSkippedYaml, true);
  assert.equal(fs.readFileSync(dshFile, 'utf8'), nativeYaml, 'user YAML preserved untouched');
  assert.equal(JSON.parse(fs.readFileSync(claudeFile, 'utf8')).env, undefined, 'Claude restored despite DSH YAML');
  assert.doesNotMatch(fs.readFileSync(codexFile, 'utf8'), /company-proxy/, 'Codex restored despite DSH YAML');
});

test('external-cli-proxy keeps untouched byte-exact contract and active proxy state when mid-session syncExternalCli hits TOML syntax error or wrapper write lock, and generates hubh-dsh-patch.yaml', t => {
  const extCli = require('../core/external-cli-proxy');
  const hubProxy = require('../core/company-model-proxy');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ext-p12-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'hub-data');
  const homeDir = path.join(root, 'user-home');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.dsh'), { recursive: true });

  const claudeFile = path.join(homeDir, '.claude', 'settings.json');
  const codexFile = path.join(homeDir, '.codex', 'config.toml');
  const dshFile = path.join(homeDir, '.dsh', 'settings.yaml');

  const origClaudeBytes = Buffer.from('\uFEFF{\r\n    "theme": "custom-4space"\r\n}', 'utf8');
  const origCodexBytes = Buffer.from('# header\r\nmodel = "gpt-5"\r\n', 'utf8');
  fs.writeFileSync(claudeFile, origClaudeBytes);
  fs.writeFileSync(codexFile, origCodexBytes);
  fs.writeFileSync(dshFile, '# native yaml\ntheme: dark\n', 'utf8');

  const ep = hubProxy.ensureEndpoint(dataDir, { preferredPort: 18765 });
  const en = extCli.enableExternalCli(dataDir, { homeDir, endpoint: ep, model: 'GLM-5.2-WX' });
  assert.equal(en.dshSynced, false);

  // Low 1: hubh-dsh.cmd carries --patch and hubh-dsh-patch.yaml defines company-proxy provider!
  const wrapDir = en.wrapperDir;
  assert.ok(wrapDir && fs.existsSync(wrapDir));
  assert.match(fs.readFileSync(path.join(wrapDir, 'hubh-dsh.cmd'), 'utf8'), /--patch "%~dp0hubh-dsh-patch\.yaml"/);
  const dshPatch = JSON.parse(fs.readFileSync(path.join(wrapDir, 'hubh-dsh-patch.yaml'), 'utf8'));
  assert.equal(dshPatch[0].id, 'llm-pi-ai');
  const wrappedModels = dshPatch[0].config.providers['company-proxy'].models;
  assert.ok(wrappedModels.length);
  for (const model of wrappedModels) assert.deepEqual(model.input, ['text', 'image']);
  assert.equal(dshPatch[0].config.providers['company-proxy'].baseURL, 'http://127.0.0.1:18765/v1');

  // Case A (P1-2): Broken TOML in config.toml during syncExternalCli throws BEFORE touching untouched settings.json,
  // so after fixing config.toml and disabling, untouched settings.json still restores 100% byte-for-byte!
  const validSyncedCodex = fs.readFileSync(codexFile);
  const validSyncedClaude = fs.readFileSync(claudeFile);
  fs.writeFileSync(codexFile, 'broken = [unclosed\n', 'utf8');
  assert.throws(() => extCli.syncExternalCli(dataDir, { homeDir, endpoint: ep, model: 'GLM-5.2-WX' }), /Codex config\.toml 格式有误/);
  assert.equal(Buffer.compare(fs.readFileSync(claudeFile), validSyncedClaude), 0, 'untouched settings.json not rewritten on preflight failure');
  fs.writeFileSync(codexFile, validSyncedCodex); // restore valid synced codex (same hash as appliedHashes.codex!)

  // Case B (P1-2): Simulate write lock on wrapper directory during syncExternalCli (e.g. directory blocking hubh-dsh.cmd rename)
  const blockedCmd = path.join(wrapDir, 'hubh-dsh.cmd');
  fs.unlinkSync(blockedCmd);
  fs.mkdirSync(blockedCmd); // causes renameSync(..., 'hubh-dsh.cmd') to fail with EISDIR/EPERM mid-sync!
  assert.throws(() => extCli.syncExternalCli(dataDir, { homeDir, endpoint: { port: 19999, key: ep.key }, model: 'GLM-5.2-WX' }));
  fs.rmdirSync(blockedCmd);

  // Proxy config in settings.json & config.toml MUST still be active (port 18765, NOT wiped to pre-enable backup!),
  // wrapper dir MUST still exist, and subsequent disable MUST restore BOTH untouched files 100% byte-for-byte!
  assert.equal(extCli.isEnabled(dataDir), true);
  assert.match(fs.readFileSync(claudeFile, 'utf8'), /127\.0\.0\.1:18765/);
  assert.equal(fs.existsSync(path.join(wrapDir, 'hubh-claude.cmd')), true);

  // Low 2: If disableExternalCli fails mid-way after restoring settings.json (e.g. unlink lock on catalog file),
  // retrying disableExternalCli remains 100% byte-for-byte idempotent (does NOT fall back to JSON.stringify)!
  const catalogPath = path.join(homeDir, '.codex', extCli.CODEX_CATALOG_FILE);
  fs.unlinkSync(catalogPath);
  fs.mkdirSync(catalogPath);
  fs.writeFileSync(path.join(catalogPath, 'lock'), 'x');
  assert.throws(() => extCli.disableExternalCli(dataDir, { homeDir }));
  fs.rmSync(catalogPath, { recursive: true, force: true });

  extCli.disableExternalCli(dataDir, { homeDir });
  assert.equal(Buffer.compare(fs.readFileSync(claudeFile), origClaudeBytes), 0, 'Case A+B+Low2: settings.json restored 100% byte-for-byte');
  assert.equal(Buffer.compare(fs.readFileSync(codexFile), origCodexBytes), 0, 'Case A+B+Low2: config.toml restored 100% byte-for-byte');
});

test('external-cli-proxy P0-1: writeState ENOSPC on enable/resync rolls back external files byte-for-byte & cleans fresh backup so retry+disable loses nothing', t => {
  const extCli = require('../core/external-cli-proxy');
  const hubProxy = require('../core/company-model-proxy');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ext-p0-enable-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'hub-data');
  const homeDir = path.join(root, 'user-home');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.dsh'), { recursive: true });

  const claudeFile = path.join(homeDir, '.claude', 'settings.json');
  const codexFile = path.join(homeDir, '.codex', 'config.toml');
  const codexAuthFile = path.join(homeDir, '.codex', 'auth.json');
  const codexCatalogFile = path.join(homeDir, '.codex', extCli.CODEX_CATALOG_FILE);
  const dshFile = path.join(homeDir, '.dsh', 'settings.yaml');

  const origClaudeBytes = Buffer.from('\uFEFF{\r\n    "env": { "ANTHROPIC_API_KEY": "sk-orig-p0" }\r\n}', 'utf8');
  const origCodexBytes = Buffer.from('# orig codex\r\nmodel = "gpt-5"\r\n', 'utf8');
  const origAuthBytes = Buffer.from('{"auth_mode":"chatgpt"}\r\n', 'utf8');
  const origDshBytes = Buffer.from('{\r\n    "theme": "compact"\r\n}', 'utf8');

  fs.writeFileSync(claudeFile, origClaudeBytes);
  fs.writeFileSync(codexFile, origCodexBytes);
  fs.writeFileSync(codexAuthFile, origAuthBytes);
  fs.writeFileSync(dshFile, origDshBytes);

  const ep = hubProxy.ensureEndpoint(dataDir, { preferredPort: 18765 });
  const pDir = hubProxy.proxyDir(dataDir);
  const sPath = path.join(pDir, extCli.STATE_FILE);
  const bPath = path.join(pDir, extCli.BACKUP_FILE);
  const wDir = path.join(pDir, 'external-cli');

  const failNextStateWrite = () => {
    const origWriteFileSync = fs.writeFileSync;
    let tripped = false;
    fs.writeFileSync = function patchedWriteFileSync(target, ...rest) {
      if (!tripped && typeof target === 'string' && path.resolve(target).startsWith(path.resolve(sPath) + '.')) {
        tripped = true;
        fs.writeFileSync = origWriteFileSync;
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }
      return origWriteFileSync.call(this, target, ...rest);
    };
    return () => { fs.writeFileSync = origWriteFileSync; return tripped; };
  };

  // Fresh enable writeState throws ENOSPC -> MUST roll back all external files byte-for-byte & clean fresh backup/wrappers.
  const restoreEnablePatch = failNextStateWrite();
  try {
    assert.throws(
      () => extCli.enableExternalCli(dataDir, { homeDir, endpoint: ep, model: 'GLM-5.2-WX' }),
      err => err && err.code === 'ENOSPC'
    );
  } finally {
    assert.equal(restoreEnablePatch(), true, 'state write ENOSPC must have triggered on enable');
  }
  assert.equal(extCli.isEnabled(dataDir), false, 'state stays disabled after enable writeState failure');
  assert.equal(Buffer.compare(fs.readFileSync(claudeFile), origClaudeBytes), 0, 'Claude settings.json rolled back byte-for-byte');
  assert.equal(Buffer.compare(fs.readFileSync(codexFile), origCodexBytes), 0, 'Codex config.toml rolled back byte-for-byte');
  assert.equal(Buffer.compare(fs.readFileSync(codexAuthFile), origAuthBytes), 0, 'Codex auth.json untouched');
  assert.equal(Buffer.compare(fs.readFileSync(dshFile), origDshBytes), 0, 'DSH settings.yaml rolled back byte-for-byte');
  assert.equal(fs.existsSync(codexCatalogFile), false, 'generated codex catalog removed on rollback');
  assert.equal(fs.existsSync(bPath), false, 'fresh backup removed on enable rollback');
  assert.equal(fs.existsSync(wDir), false, 'wrapper dir removed on enable rollback');

  // Retry enable cleanly, then test re-sync writeState ENOSPC keeps active synced files, wrappers & backup intact!
  const en = extCli.enableExternalCli(dataDir, { homeDir, endpoint: ep, model: 'GLM-5.2-WX' });
  assert.equal(en.ok, true);
  assert.equal(extCli.isEnabled(dataDir), true);
  const syncedClaudeBytes = fs.readFileSync(claudeFile);
  const syncedCodexBytes = fs.readFileSync(codexFile);
  const syncedDshBytes = fs.readFileSync(dshFile);
  const syncedClaudeCmd = fs.readFileSync(path.join(wDir, 'hubh-claude.cmd'));
  const syncedEnvPs1 = fs.readFileSync(path.join(wDir, 'hubh-env.ps1'));
  const syncedDshPatch = fs.readFileSync(path.join(wDir, 'hubh-dsh-patch.yaml'));

  const restoreResyncPatch = failNextStateWrite();
  try {
    assert.throws(
      () => extCli.syncExternalCli(dataDir, { homeDir, endpoint: { port: 19999, key: ep.key }, model: 'GLM-5.2-WX' }),
      err => err && err.code === 'ENOSPC'
    );
  } finally {
    assert.equal(restoreResyncPatch(), true, 'state write ENOSPC must have triggered on re-sync');
  }
  assert.equal(extCli.isEnabled(dataDir), true, 're-sync failure keeps enabled=true');
  assert.equal(Buffer.compare(fs.readFileSync(claudeFile), syncedClaudeBytes), 0, 're-sync rollback restores previous synced Claude bytes');
  assert.equal(Buffer.compare(fs.readFileSync(codexFile), syncedCodexBytes), 0, 're-sync rollback restores previous synced Codex bytes');
  assert.equal(Buffer.compare(fs.readFileSync(dshFile), syncedDshBytes), 0, 're-sync rollback restores previous synced DSH bytes');
  assert.equal(Buffer.compare(fs.readFileSync(path.join(wDir, 'hubh-claude.cmd')), syncedClaudeCmd), 0, 're-sync rollback restores previous hubh-claude.cmd bytes (port 18765)');
  assert.equal(Buffer.compare(fs.readFileSync(path.join(wDir, 'hubh-env.ps1')), syncedEnvPs1), 0, 're-sync rollback restores previous hubh-env.ps1 bytes (port 18765)');
  assert.equal(Buffer.compare(fs.readFileSync(path.join(wDir, 'hubh-dsh-patch.yaml')), syncedDshPatch), 0, 're-sync rollback restores previous hubh-dsh-patch.yaml bytes (port 18765)');
  assert.equal(fs.existsSync(bPath), true, 're-sync failure preserves original backup');
  assert.equal(fs.existsSync(wDir), true, 're-sync failure preserves wrapper dir');

  // Final disable -> original user configs restored 100% byte-for-byte (never clobbered by proxy config)
  extCli.disableExternalCli(dataDir, { homeDir });
  assert.equal(extCli.isEnabled(dataDir), false);
  assert.equal(Buffer.compare(fs.readFileSync(claudeFile), origClaudeBytes), 0, 'final Claude settings.json restored 100% byte-for-byte');
  assert.equal(Buffer.compare(fs.readFileSync(codexFile), origCodexBytes), 0, 'final Codex config.toml restored 100% byte-for-byte');
  assert.equal(Buffer.compare(fs.readFileSync(codexAuthFile), origAuthBytes), 0, 'final Codex auth.json untouched');
  assert.equal(Buffer.compare(fs.readFileSync(dshFile), origDshBytes), 0, 'final DSH settings.yaml restored 100% byte-for-byte');

  // Sustained ENOSPC: if both writeState AND rollback writeAtomic fail, keep backup intact instead of deleting the only copy!
  const origWriteFileSync = fs.writeFileSync;
  let sustainedActive = false;
  fs.writeFileSync = function patchedSustained(target, ...rest) {
    if (typeof target === 'string' && path.resolve(target).startsWith(path.resolve(sPath) + '.')) {
      sustainedActive = true;
    }
    if (sustainedActive) {
      throw Object.assign(new Error('ENOSPC: sustained disk full'), { code: 'ENOSPC' });
    }
    return origWriteFileSync.call(this, target, ...rest);
  };
  try {
    assert.throws(
      () => extCli.enableExternalCli(dataDir, { homeDir, endpoint: ep, model: 'GLM-5.2-WX' }),
      err => err && err.code === 'ENOSPC'
    );
  } finally {
    fs.writeFileSync = origWriteFileSync;
  }
  assert.equal(sustainedActive, true);
  assert.equal(fs.existsSync(bPath), true, 'backup MUST be preserved when rollback fails under sustained ENOSPC');
});

test('external-cli-proxy P0-2: writeState failure on disable preserves backup (no enabled:true && !backup deadlock) and retry finishes cleanly', t => {
  const extCli = require('../core/external-cli-proxy');
  const hubProxy = require('../core/company-model-proxy');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ext-p0-disable-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'hub-data');
  const homeDir = path.join(root, 'user-home');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.dsh'), { recursive: true });

  const claudeFile = path.join(homeDir, '.claude', 'settings.json');
  const codexFile = path.join(homeDir, '.codex', 'config.toml');
  const codexAuthFile = path.join(homeDir, '.codex', 'auth.json');
  const dshFile = path.join(homeDir, '.dsh', 'settings.yaml');

  const origClaudeBytes = Buffer.from('\uFEFF{\r\n    "env": { "ANTHROPIC_API_KEY": "sk-orig-p0-dis" }\r\n}', 'utf8');
  const origCodexBytes = Buffer.from('# orig codex dis\r\nmodel = "gpt-5"\r\n', 'utf8');
  const origAuthBytes = Buffer.from('{"auth_mode":"chatgpt"}\r\n', 'utf8');
  const origDshBytes = Buffer.from('{\r\n    "theme": "compact"\r\n}', 'utf8');

  fs.writeFileSync(claudeFile, origClaudeBytes);
  fs.writeFileSync(codexFile, origCodexBytes);
  fs.writeFileSync(codexAuthFile, origAuthBytes);
  fs.writeFileSync(dshFile, origDshBytes);

  const ep = hubProxy.ensureEndpoint(dataDir, { preferredPort: 18765 });
  const pDir = hubProxy.proxyDir(dataDir);
  const sPath = path.join(pDir, extCli.STATE_FILE);
  const bPath = path.join(pDir, extCli.BACKUP_FILE);
  const wDir = path.join(pDir, 'external-cli');

  extCli.enableExternalCli(dataDir, { homeDir, endpoint: ep, model: 'GLM-5.2-WX' });
  assert.equal(extCli.isEnabled(dataDir), true);

  const origWriteFileSync = fs.writeFileSync;
  let tripped = false;
  fs.writeFileSync = function patchedWriteFileSync(target, ...rest) {
    if (!tripped && typeof target === 'string' && path.resolve(target).startsWith(path.resolve(sPath) + '.')) {
      tripped = true;
      fs.writeFileSync = origWriteFileSync;
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    }
    return origWriteFileSync.call(this, target, ...rest);
  };

  try {
    assert.throws(
      () => extCli.disableExternalCli(dataDir, { homeDir }),
      err => err && err.code === 'ENOSPC'
    );
  } finally {
    fs.writeFileSync = origWriteFileSync;
  }
  assert.equal(tripped, true, 'state write ENOSPC must have triggered on disable');
  assert.equal(extCli.isEnabled(dataDir), true, 'state remains enabled=true when disable writeState fails');
  assert.equal(fs.existsSync(bPath), true, 'backup MUST NOT be deleted before writeState(enabled=false) succeeds');
  assert.equal(fs.existsSync(wDir), true, 'wrappers MUST NOT be deleted before writeState(enabled=false) succeeds');

  const dis = extCli.disableExternalCli(dataDir, { homeDir });
  assert.equal(dis.ok, true);
  assert.equal(extCli.isEnabled(dataDir), false);
  assert.equal(fs.existsSync(bPath), false, 'backup removed after writeState(enabled=false) succeeds');
  assert.equal(fs.existsSync(wDir), false, 'wrappers removed after writeState(enabled=false) succeeds');
  assert.equal(Buffer.compare(fs.readFileSync(claudeFile), origClaudeBytes), 0, 'Claude settings.json restored 100% byte-for-byte');
  assert.equal(Buffer.compare(fs.readFileSync(codexFile), origCodexBytes), 0, 'Codex config.toml restored 100% byte-for-byte');
  assert.equal(Buffer.compare(fs.readFileSync(codexAuthFile), origAuthBytes), 0, 'Codex auth.json untouched');
  assert.equal(Buffer.compare(fs.readFileSync(dshFile), origDshBytes), 0, 'DSH settings.yaml restored 100% byte-for-byte');
});
