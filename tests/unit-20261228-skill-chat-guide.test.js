'use strict';
// 企业版：面向用户的普通会话可直接发起查装，目标工具与当前会话分开验证。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { HubMemoryService } = require('../core/hub-memory-service');
const { createHubCliService } = require('../core/hub-cli/service');
const { SkillPlazaService } = require('../core/skill-plaza/service');
const { buildRequest } = require('../scripts/hub');
const { skillGuideFor } = require('../core/skill-plaza/guide');

function fixture(t, kind, extra = {}, rules = null) {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'hub-skill-in-chat-'));
  t.after(() => {
    assert.equal(path.dirname(root), tmp);
    assert(path.basename(root).startsWith('hub-skill-in-chat-'));
    fs.rmSync(root, { recursive: true, maxRetries: 4 });
  });
  const dataDir = path.join(root, 'data'), homeDir = path.join(root, 'home');
  for (const p of [dataDir, homeDir]) fs.mkdirSync(p);
  const session = { id: 'local', kind, status: 'idle', ccSessionId: 'local-a', contextUsed: 3500, ...extra };
  const getSession = id => id === session.id ? session : null;
  const memory = new HubMemoryService({ dataDir, homeDir, sessionManager: { getSession }, hubRules: { injection: () => rules } });
  const send = (clientSubmissionId, text) => memory.withHubRules(session.id, text, kind, { clientSubmissionId }, async wire => {
    memory.confirmSend({ sessionId: session.id, text: wire });
    return wire;
  });
  return { send, getSession, session, dataDir, homeDir };
}

const sentence = '帮我装员工助手的会议纪要技能';
const expected = /hub skill find[\s\S]*hub skill install --ticket/;
test('从未访问技能页的 Codex 终端在首句收到指引，重复投递、切档与用户规则独立', async t => {
  const rules = { label: '我的规则', version: 'a', content: '保留用户写的规则' };
  const { send, session } = fixture(t, 'codex', { taskMode: 'standard' }, rules);
  assert.equal(await send('slash', '/help'), '/help');
  const original = await send('a', sentence);
  assert.match(original, expected);
  assert.match(original, /保留用户写的规则/);
  assert.match(original, /标准模式/);
  assert(original.endsWith(sentence));
  assert.equal(await send('b', '只查一下'), '只查一下');
  assert.equal(await send('a', sentence), original);
  session.taskMode = 'lean';
  const lean = await send('c', '继续');
  assert.match(lean, /精简模式/);
  assert.doesNotMatch(lean, /hub skill|保留用户写的规则/);
  rules.version = 'b';
  rules.content = '新的偏好';
  const changed = await send('d', '检查一下');
  assert.match(changed, /新的偏好/);
  assert.match(changed, expected);
  assert.equal((changed.match(/hub skill find/g) || []).length, 1);
  assert.equal(rules.content, '新的偏好');
});

test('普通命令行会话在没有自填规则时也能找到入口，续聊同样生效', async t => {
  for (const kind of ['codex', 'codex-resume', 'deepseek']) {
    const { send } = fixture(t, kind);
    assert.match(await send('a', sentence), expected, kind);
    assert.equal(await send('b', sentence), sentence);
  }
});

test('只读、受限、专用、无身份和已有启动指引的会话不会误收安装提示', async t => {
  for (const v of [{ readOnly: true }, { permissionMode: 'plan' }, { workspaceGuard: true }, { hubTeamMember: true },
    { meetingId: 'team' }, { purpose: 'hub-assistant' }, { purpose: 'company-ai' }, { visitorAccess: true },
    { codexSandbox: 'workspace-write' }, { codexSandbox: 'read-only' }, { autonomous: true },
    { runtimeBackend: 'codex-app-server' }, { nativeCodex: true }, { hiddenFromSidebar: true },
    { hubRulesSystem: { version: 'v1' } }]) {
    const { send } = fixture(t, 'codex', v);
    assert.doesNotMatch(await send('a', sentence), /hub skill|find-skill/, JSON.stringify(v));
  }
  for (const kind of ['codeagent', 'claude', 'deepseek-claude', 'deepseek-acp', 'powershell']) {
    assert.equal(await fixture(t, kind).send('a', sentence), sentence, kind);
  }
  for (const kind of ['pi', 'pi-resume']) {
    assert.equal(await fixture(t, kind).send('a', sentence), sentence, kind);
    assert.equal(skillGuideFor({ kind }, { target: 'company' }), null);
  }
  assert.equal(skillGuideFor({ kind: 'codex' }, { target: 'public' }), null);
});

test('Codex 与 Claude Code 终端分别作为发起方时，未指定目标就只写该工具，再查不发新编号', async t => {
  for (const [kind, target] of [['codex', '.agents'], ['claude', '.claude']]) {
    const { session, homeDir, dataDir, getSession, send } = fixture(t, kind);
    const source = path.join(homeDir, '.config/weclaw/opencode/skills/weclaw-meeting-wenote');
    const dirs = ['.cac', '.claude', '.codex', '.agents'];
    for (const dir of [...dirs.map(d => path.join(homeDir, d)), source]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: weclaw-meeting-wenote\ndescription: 会议纪要整理\n---\n隔离示例，不执行业务。\n');
    const market = new SkillPlazaService({ dataDir, homeDir, cloud: null, findInstall: () => false,
      locateInstall: async () => ({}), inline: true, compatEnv: {}, expertsReader: { listCodeAgentExperts: () => ({ items: [] }) }, log() {} });
    const cli = createHubCliService({ dataDir, deps: { getSession, skillPlaza: () => market } });
    t.after(() => cli.stop());
    const run = (...argv) => {
      const request = buildRequest(['skill', ...argv]);
      return cli.invoke(session.id, request.action, request.args);
    };
    const guide = kind === 'claude' ? skillGuideFor(session)?.text : await send('a', sentence);
    assert.match(guide, expected);
    const find = () => run('find', '--query', '会议纪要', '--source', 'weclaw');
    const hit = await find();
    assert.equal(hit.target, kind);
    const ticket = hit.results[0]?.ticket;
    assert(ticket);
    const receipt = await run('install', '--ticket', ticket);
    assert.equal(receipt.status, 'written');
    assert.equal(receipt.target, kind);
    assert.equal(receipt.entry, 'weclaw-meeting-wenote');
    for (const dest of dirs) assert.equal(fs.existsSync(path.join(homeDir, dest, 'skills', receipt.entry, 'SKILL.md')), dest === target);
    const current = (await find()).results[0];
    assert(current.installed && !current.ticket);
  }
});
