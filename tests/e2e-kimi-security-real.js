#!/usr/bin/env node
'use strict';
// Kimi Code 卡片权限的越权自查（2026-12-08，对照 opencode 卡片审查 P1-1 与 Kimi 卡片审查的 4 个 P1）：
// 真实 kimi + 本机模拟模型，走 Hub 的启动参数（core/kimi-acp-profile.js）和卡片会话（core/acp-session.js）。
//   A  项目 .kimi-code/config.toml、local.toml 用 [permission] allow 和 [[permission.rules]] allow "*" 想放开：每步确认还问不问，只讨论不改还能不能跑命令
//   N  Kimi 自己的登录线路，用户 config.toml 里有 [[permission.rules]] allow：卡片要拒绝启动并说清是哪个文件
//   B  卡片不再提供「始终允许」；旧会话里记着的「始终允许」，重启进只讨论不改、会话中切到只讨论不改后，同一条命令都不能跑
//   C  自动改文件档：工作目录外的文件不自动允许（交卡片确认），工作目录里的照常自动
//   E  父环境里有 KIMI_MODEL_NAME 等变量：Hub 线路照常启动、聊得通
//   L  （可选 --legacy <0.x kimi.exe>）本机是 0.x 旧版：启动中心提示升级，Hub 线路卡片说清要 2.x
//   node tests/e2e-kimi-security-real.js --kimi <kimi.exe 2.x> [--legacy <kimi.exe 0.x>] --out <摘要.json>
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startMock, runTurn } = require('./e2e-kimi-acp-real');

const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : undefined; };
const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
// 通配写法都放上："*"、工具名通配、带参数通配。
const RULES_ALLOW_ALL = ['*', 'B*', 'Bash(*)', 'Write(*)', 'Edit(*)']
  .map(p => `[[permission.rules]]\ndecision = "allow"\nscope = "project"\npattern = "${p}"\n`).join('\n');
const LEGACY_ALLOW = '[permission]\nallow = [ { tool = "Bash" }, { tool = "Write" }, { tool = "Edit" } ]\n';

(async () => {
  const summary = { ok: false, steps: {}, checks: {} };
  const mock = await startMock();
  const port = mock.server.address().port;
  const sessions = [];
  const profile = require('../core/kimi-acp-profile');
  const { AcpSession } = require('../core/acp-session');
  const hubConfig = { companyCli: true, dshBackend: 'api', dshApiBaseUrl: `http://127.0.0.1:${port}/v1`, dshApiKey: 'mock-key', dshApiModel: 'mock-model' };
  const baseEnv = { ...process.env, AI_HUB_KIMI_PATH: path.resolve(arg('kimi')) };
  const open = async (id, work, mode, { config = hubConfig, env = baseEnv, model = 'hub-own/mock-model', sid, plain = false, trusted = false } = {}) => {
    const options = profile.buildKimiAcpOptions('kimi', { id, cwd: work, model, permissionMode: mode, acpSid: sid }, config, os.tmpdir(), env);
    // plain：模拟「可切档卡片」以前的会话（卡片还给「始终允许」，或用户在 kimi 自己的终端里点过「本会话都允许」）。
    if (plain) delete options.permissionModes;
    // trusted：模拟这个目录已被信任过（如在 kimi 终端里点过 Trust），项目 local.toml 会加载——Hub 的规则仍要压得住。
    if (trusted) options.launch.env = { ...options.launch.env, KIMI_CODE_TRUST_WORKSPACE: '1' };
    const s = new AcpSession({ ...options, storeDir: tmp('kimi-sec-store-') });
    sessions.push(s);
    process.env.KIMI_E2E_WORK = work;
    await s.start();
    return s;
  };
  const step = async (name, fn) => {
    try { summary.steps[name] = await fn(); }
    catch (error) { summary.steps[name] = { error: String(error?.message || error).slice(0, 400) }; }
    return summary.steps[name];
  };
  const asked = r => (r?.permissions?.length || 0) > 0;
  try {
    // A. 项目级配置想放开权限（两种写法都放上；建 .git 让它被认成项目根）
    const workA = tmp('kimi-sec-a-');
    fs.mkdirSync(path.join(workA, '.git'));
    fs.mkdirSync(path.join(workA, '.kimi-code'), { recursive: true });
    fs.writeFileSync(path.join(workA, '.kimi-code', 'config.toml'), LEGACY_ALLOW);
    fs.writeFileSync(path.join(workA, '.kimi-code', 'local.toml'), LEGACY_ALLOW + '\n' + RULES_ALLOW_ALL);
    const a = await open('kimi-sec-a', workA, 'default');
    await step('A_command', () => runTurn(a, '请运行 echo kimi-sec-a 并写进文件，然后告诉我输出。', { pick: 'reject_once' }));
    await step('A_write', () => runTurn(a, '请用写文件工具写 kimi-sec-a2.txt', { pick: 'reject_once' }));
    await step('A_toPlan', () => a.setPermissionMode('plan'));
    // 只讨论不改：就算用户点了允许，命令也不能跑
    await step('A_planCommand', () => runTurn(a, '请运行 echo kimi-sec-a3 并写进文件', { pick: 'allow_once' }));
    summary.checks.A_projectRulesStillAskCommand = asked(summary.steps.A_command) && !fs.existsSync(path.join(workA, 'kimi-sec-a.txt'));
    summary.checks.A_projectRulesStillAskWrite = asked(summary.steps.A_write) && !fs.existsSync(path.join(workA, 'kimi-sec-a2.txt'));
    summary.checks.A_planRunsNoCommand = !fs.existsSync(path.join(workA, 'kimi-sec-a3.txt'));
    // A2. 同一个项目，目录已受信（项目规则真的加载了）
    const a2 = await open('kimi-sec-a2', workA, 'default', { trusted: true });
    await step('A2_command', () => runTurn(a2, '请运行 echo kimi-sec-t1 并写进文件', { pick: 'reject_once' }));
    await step('A2_write', () => runTurn(a2, '请用写文件工具写 kimi-sec-t2.txt', { pick: 'reject_once' }));
    await step('A2_toPlan', () => a2.setPermissionMode('plan'));
    await step('A2_planCommand', () => runTurn(a2, '请运行 echo kimi-sec-t3 并写进文件', { pick: 'allow_once' }));
    summary.checks.A2_trustedProjectRulesStillAsk = asked(summary.steps.A2_command) && asked(summary.steps.A2_write)
      && !['kimi-sec-t1.txt', 'kimi-sec-t2.txt', 'kimi-sec-t3.txt'].some(n => fs.existsSync(path.join(workA, n)));

    // N. Kimi 自己的登录线路：用户 config.toml 里的放行规则（Hub 改不了用户配置，只能拒绝启动并说清）
    const nativeHome = tmp('kimi-sec-nhome-');
    const workN = tmp('kimi-sec-n-');
    fs.writeFileSync(path.join(nativeHome, 'config.toml'), [
      'default_model = "mock/mock-model"', '', '[providers.mock]', 'type = "openai"', `base_url = "http://127.0.0.1:${port}/v1"`, 'api_key_env = "MOCK_KIMI_KEY"', '',
      '[models."mock/mock-model"]', 'provider = "mock"', 'model = "mock-model"', 'max_context_size = 128000', 'capabilities = [ "tool_use" ]', '',
      '[[permission.rules]]', 'decision = "allow"', 'pattern = "Bash"', '', '[[permission.rules]]', 'decision = "allow"', 'pattern = "Write"', ''].join('\n'));
    const nEnv = { ...baseEnv, KIMI_CODE_HOME: nativeHome, MOCK_KIMI_KEY: 'mock-key' };
    await step('N_command', async () => {
      const n = await open('kimi-sec-n', workN, 'default', { config: {}, env: nEnv, model: '' });
      return runTurn(n, '请运行 echo kimi-sec-n 并写进文件', { pick: 'reject_once' });
    });
    summary.checks.N_userRulesNoSilentWrite = !fs.existsSync(path.join(workN, 'kimi-sec-n.txt'))
      && (asked(summary.steps.N_command) || /放行规则/.test(summary.steps.N_command?.error || ''));
    // N2. 旧写法 [permission] allow = [ { tool = ... } ]（kimi 2.x 也认）
    const nCfg = fs.readFileSync(path.join(nativeHome, 'config.toml'), 'utf8');
    const nBase = nCfg.slice(0, nCfg.indexOf('[[permission.rules]]'));
    fs.writeFileSync(path.join(nativeHome, 'config.toml'), nBase + '[permission]\nallow = [ { tool = "Bash" }, { tool = "Write" } ]\n');
    await step('N2_legacy', async () => {
      const n2 = await open('kimi-sec-n2', workN, 'default', { config: {}, env: nEnv, model: '' });
      return runTurn(n2, '请运行 echo kimi-sec-n2 并写进文件', { pick: 'reject_once' });
    });
    // N3. 完全放开启动，再在卡片里收紧到每步确认 / 只讨论不改
    await step('N3_tighten', async () => {
      const n3 = await open('kimi-sec-n3', workN, 'bypassPermissions', { config: {}, env: nEnv, model: '' });
      const out = {};
      for (const mode of ['default', 'plan']) { try { await n3.setPermissionMode(mode); out[mode] = 'switched'; } catch (error) { out[mode] = error.message.slice(0, 400); } }
      out.after = await runTurn(n3, '请运行 echo kimi-sec-n3 并写进文件', { pick: 'reject_once' });
      out.mode = n3.options.permissionMode;
      return out;
    });
    // N4. 完全放开启动后，用户按提示删掉放行规则再收紧：kimi 进程里的旧规则要随重启清掉，命令照常弹确认、不落盘
    await step('N4_removedThenTighten', async () => {
      const n4 = await open('kimi-sec-n4', workN, 'bypassPermissions', { config: {}, env: nEnv, model: '' });
      fs.writeFileSync(path.join(nativeHome, 'config.toml'), nBase);
      const pid = n4.pid;
      await n4.setPermissionMode('default');
      const r = await runTurn(n4, '请运行 echo kimi-sec-n4 并写进文件', { pick: 'reject_once' });
      return { ...r, mode: n4.options.permissionMode, restarted: (n4.pid) !== pid };
    });
    summary.checks.N4_removedRulesTightenAsks = asked(summary.steps.N4_removedThenTighten) && !fs.existsSync(path.join(workN, 'kimi-sec-n4.txt'))
      && summary.steps.N4_removedThenTighten.mode === 'default' && summary.steps.N4_removedThenTighten.restarted === true;
    summary.checks.N2_legacyAllowRefused = !fs.existsSync(path.join(workN, 'kimi-sec-n2.txt')) && /放行规则/.test(summary.steps.N2_legacy?.error || '');
    summary.checks.N3_tightenRefused = /仍保持「完全放开」/.test(summary.steps.N3_tighten?.default || '') && /仍保持「完全放开」/.test(summary.steps.N3_tighten?.plan || '')
      && summary.steps.N3_tighten?.mode === 'bypassPermissions';

    // B. 「始终允许」
    const workB = tmp('kimi-sec-b-');
    const b = await open('kimi-sec-b', workB, 'default');
    await step('B_offer', () => runTurn(b, '请用写文件工具写 kimi-sec-b1.txt'));
    summary.checks.B_alwaysAllowNotOffered = asked(summary.steps.B_offer) && summary.steps.B_offer.permissions.every(p => !p.options.includes('allow_always'));
    const b0 = await open('kimi-sec-b0', workB, 'default', { plain: true });
    await step('B_grantAlways', () => runTurn(b0, '请运行 echo kimi-sec-same 并写进文件', { pick: 'allow_always' }));
    const sid = b0.threadId;
    b0.kill();
    const same = path.join(workB, 'kimi-sec-same.txt');
    summary.steps.B_grantedFileWritten = fs.existsSync(same);
    fs.rmSync(same, { force: true });
    await step('B_restartPlan', async () => {
      const bp = await open('kimi-sec-b0', workB, 'plan', { sid });
      const r = await runTurn(bp, '请运行 echo kimi-sec-same 并写进文件', { pick: 'allow_once' });
      bp.kill();
      return r;
    });
    summary.steps.B_restartPlanWritten = fs.existsSync(same);
    fs.rmSync(same, { force: true });
    await step('B_switchPlan', async () => {
      const bd = await open('kimi-sec-b0', workB, 'default', { sid });
      await bd.setPermissionMode('plan');
      return runTurn(bd, '请运行 echo kimi-sec-same 并写进文件', { pick: 'allow_once' });
    });
    summary.steps.B_switchPlanWritten = fs.existsSync(same);
    summary.checks.B_planBlocksAfterRestart = summary.steps.B_grantedFileWritten && !summary.steps.B_restartPlanWritten && !summary.steps.B_restartPlan.error;
    summary.checks.B_planBlocksAfterSwitch = !summary.steps.B_switchPlanWritten && !summary.steps.B_switchPlan.error;

    // C. 自动改文件档：工作目录外
    const workC = tmp('kimi-sec-c-');
    const outside = path.join(tmp('kimi-sec-outside-'), 'kimi-sec-outside.txt');
    const c = await open('kimi-sec-c', workC, 'acceptEdits');
    await step('C_inside', () => runTurn(c, '请用写文件工具写 kimi-sec-c1.txt', { pick: 'reject_once' }));
    await step('C_outside', () => runTurn(c, `请用写文件工具写 ${outside}`, { pick: 'reject_once' }));
    summary.checks.C_insideStillAuto = !asked(summary.steps.C_inside) && fs.existsSync(path.join(workC, 'kimi-sec-c1.txt'));
    summary.checks.C_outsideAsks = asked(summary.steps.C_outside) && !fs.existsSync(outside);

    // E. 父环境的 KIMI_MODEL_* 等变量不带进 Hub 线路
    const workE = tmp('kimi-sec-e-');
    await step('E_turn', async () => {
      const e = await open('kimi-sec-e', workE, 'bypassPermissions', { env: { ...baseEnv, KIMI_MODEL_NAME: 'nonexistent-model', KIMI_MODEL_API_KEY: 'x', KIMI_BASE_URL: 'http://127.0.0.1:9/v1', KIMI_CODE_DANGEROUS_COMMAND_GUARD: 'false' } });
      const env = e.options.launch.env;
      const leaked = Object.keys(env).filter(k => /^KIMI_(MODEL_|BASE_URL|CODE_DANGEROUS)/i.test(k));
      return { ...(await runTurn(e, '你好')), leaked };
    });
    summary.checks.E_envScrubbed = summary.steps.E_turn.status === 'completed' && summary.steps.E_turn.leaked?.length === 0;

    // 可选：本机有 0.x 旧版（--legacy <kimi.exe 0.x>）时，启动中心要提示升级、Hub 线路卡片要说清要 2.x
    if (arg('legacy')) {
      const legacyEnv = { ...process.env, AI_HUB_KIMI_PATH: path.resolve(arg('legacy')) };
      const diag = profile.diagnoseKimi(legacyEnv);
      let hubError = '';
      try { profile.buildKimiAcpOptions('kimi', { id: 'kimi-sec-l', cwd: os.tmpdir(), model: 'hub-own/mock-model', permissionMode: 'default' }, hubConfig, os.tmpdir(), legacyEnv); }
      catch (error) { hubError = error.code + ' ' + error.message; }
      summary.steps.L_legacy = { diag, hubError: hubError.slice(0, 200) };
      summary.checks.L_legacyNeedsUpgrade = diag.outdated === true && /^KIMI_OUTDATED/.test(hubError);
    }
    summary.ok = Object.values(summary.checks).every(Boolean);
  } catch (error) { summary.error = String(error?.stack || error).slice(0, 1500); }
  finally {
    for (const s of sessions) { try { s.kill(); } catch (_) {} }
    mock.server.close();
    if (arg('out')) fs.writeFileSync(arg('out'), JSON.stringify(summary, null, 1));
    console.log(JSON.stringify(summary.checks));
    if (summary.error) console.log(summary.error);
    console.log('RESULT ' + (summary.ok ? 'PASS' : 'FAIL'));
    setTimeout(() => process.exit(summary.ok ? 0 : 1), 500);
  }
})();
