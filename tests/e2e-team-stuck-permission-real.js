'use strict';
// 仅限指定的 Windows 测试机。显式给出 --codeagent-config <用户目录>\.cac --on-test-machine。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { teamStuckEnv, checkAssistantHome } = require('./helpers/team-stuck-env');

function check(ok, code) { if (!ok) throw new Error(code); }
async function until(fn, ms, reason) {
  const end = Date.now() + ms;
  while (!fn()) {
    check(Date.now() < end, reason);
    await delay(300);
  }
}
async function run(r, login) {
  const configDir = fs.realpathSync.native(login.dir);
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'team-ask-'));
  const cwd = path.join(dir, 'work');
  const sid = crypto.randomUUID(), lead = crypto.randomUUID(), marker = 'probe-' + sid + '.txt';
  let session, service, host, thread, quitOk = false;
  try {
    // 独立脚本进程。产品模块首次加载前隔离 Hub 设置和后台登记，只有 CLI 使用原账号目录。
    const env = teamStuckEnv(dir, login);
    Object.assign(process.env, env);
    const { createTeamService } = require('../main/team/service');
    const { projectSlugOf } = require('../core/codeagent-transcript-dirs');
    const { file } = require('../core/company-proxy/codeagent-cli-path.cjs').resolveCodeAgentCli(
      require('../core/codeagent-config').codeagentInstallDir());
    check(file && path.basename(file).toLowerCase() === 'codeagentcli.exe' && fs.existsSync(file), 'cli-not-found');
    const { ServeHost } = require('../core/codeagent-serve-host');
    const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
    fs.mkdirSync(cwd);
    const slug = projectSlugOf(fs.realpathSync.native(cwd));
    // 只清本次新建的项目下的本次会话文件。项目已存在时连测试也不启动。
    check(!fs.existsSync(path.join(configDir, 'projects', slug)), 'existing-project');
    host = new ServeHost({ command: file, configDir, cwd, env, key: sid, cardHome: false });
    await host.ensure();
    check(host.runConfigDir === configDir, 'unexpected-config');
    session = new CodeAgentServeSession({
      id: sid, kind: 'codeagent', host, cwd, model: 'deepseek-v4.1-flash-1017', provider: 'w3',
      permissionMode: 'default', profileId: 'codeagent-serve', title: '命令确认提醒验证',
      storeDir: path.join(dir, 'store'), logDir: path.join(dir, 'logs'), launch: { env: {} },
      spawnTerminal() { throw new Error('terminal-disabled'); },
    });
    await session.start();
    thread = session.client?.sessionId;
    check(thread && thread === session.threadId && /^[a-z0-9_-]{8,128}$/i.test(thread), 'missing-thread');
    const sessions = new Map([lead, sid].map(id => [id, {
      info: { id, kind: 'codeagent', title: id, cwd, status: 'idle' }, pty: id === sid ? session : null,
    }]));
    const manager = {
      sessions, getSession: id => sessions.get(id)?.info, getAllSessions: () => [...sessions.values()].map(x => x.info),
      isAgentTurnActive: id => id === sid && !!session.active, getGroupChatLastActivity: () => 0,
      updateSessionMeta: (id, patch) => Object.assign(sessions.get(id).info, patch),
    };
    service = createTeamService({
      sessionManager: manager, getHubDataDir: () => env.CLAUDE_HUB_DATA_DIR, logger: { warn() {} },
      submitPrompt: async (id, text) => {
        if (id !== lead) return { ok: false, notSent: true, stopped: true };
        if (text.includes('等待确认已满 3 分钟') && text.includes('手动处理')) r.received++;
        return { ok: true };
      },
    });
    check(service.attachSessions({ parentSid: lead, sids: [sid] }).attached.includes(sid), 'attach');
    await session.send('只用一次命令行工具执行 echo ok > ' + marker +
      '，只在当前目录操作，不读其他文件。若拒绝则只回复“已拒绝”，不重试，不调用其他工具。');
    const current = () => session.runtime.state === 'waiting' && session.runtime.requests[0];
    await until(current, 90000, 'no-permission-prompt');
    const req = current(), epoch = session.runtime.epoch;
    const deny = req.params?.options?.find(o => o.kind === 'reject_once');
    check(req.id.startsWith('permission:') && deny && req.params.toolCall?.rawInput?.command?.includes(marker),
      'unexpected-prompt');
    const same = () => current()?.id === req.id && session.runtime.epoch === epoch && session.threadId === thread;
    const count = () => service.teamOfLead(lead).messages.filter(m =>
      m.to === 'lead' && m.wake && m.text.includes('等待确认已满 3 分钟')).length;
    const start = Date.now();
    service.start();
    service.watch();
    await delay(175000);
    check(same() && !count() && !r.received, 'expired-or-early');
    await delay(7000);
    service.watch();
    await until(() => r.received > 0, 12000, 'not-received');
    service.watch();
    await service.flush(lead);
    r.elapsedS = Math.floor((Date.now() - start) / 1000);
    r.wakes = count();
    check(same() && r.wakes === 1 && r.received === 1, 'changed-or-duplicate');
    // 测试端模拟负责人选择“拒绝”，提醒服务本身不能回答。
    await session.reply(req.id, { outcome: { outcome: 'selected', optionId: deny.optionId } }, epoch);
    await until(() => !session.active, 60000, 'turn-not-ended');
    const turn = [...session.history.values()].at(-1);
    const reply = turn?.items?.filter(i => i.type === 'agentMessage').map(i => i.text).join('');
    r.rejected = session.runtime.state === 'completed' && !current() && !!reply?.includes('已拒绝')
      && !fs.existsSync(path.join(cwd, marker));
    check(r.rejected, 'rejection-unconfirmed');
  } finally {
    thread ||= session?.client?.sessionId;
    try {
      service?.freeze();
      service?.stop();
      session?.kill();
    } finally {
      try {
        await host?.stop();
        quitOk = !host || !require('../core/codeagent-serve-host').leftHostTokens().length;
      } finally {
        const done = login.finish({ sessionIds: thread ? [thread] : [], quitOk });
        r.cleaned = done.removed.some(f => path.basename(f) === thread + '.jsonl');
        r.unchanged = done.settingsUnchanged;
        checkAssistantHome(dir);
        if (quitOk) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
  r.ok = r.rejected && r.cleaned && r.unchanged;
}

if (require.main === module) {
  const result = { ok: false, received: 0, wakes: 0 };
  const login = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
  run(result, login).catch(err => {
    result.error = /^[a-z-]+$/.test(err.message) ? err.message : 'runtime';
  }).finally(() => {
    console.log(JSON.stringify(result));
    process.exitCode = result.ok ? 0 : 1;
  });
}
