'use strict';
// 小队成员这一棒说完了，自己开的后台任务却还没回来（#3144）：先不算交回，等后台回来、它接着答完再交。
// 只看引擎报上来的后台任务记录，不看回答里的字眼。Claude 结构化成员和 CodeAgent 卡片成员共用。
//
// - 记住在等的名单，收到「结束」通知才算回来。断线、换进程时列表会被清空，那不算回来，按部分结果交并写明是哪几件。
// - 子 Agent、工作流：一直等，由每棒时限（最长 3 倍）兜底。
// - 后台命令：等到每棒时限为止，不再顺延；它可能是没认出来的常驻服务。
// - 常驻服务（开发服务器、监听、tail -f）：不等，交回时告诉负责人它还开着。
const { isResidentShell, taskLabel, liveTasks } = require('./session-activity');

const RESUME_GRACE_MS = 90_000;
const CHECK_MS = 15_000;
const LATE_WATCH_MS = 2 * 3600_000;
const FULL_ANSWER = 200;
const COMMANDS = new Set(['shell', 'local_bash']);
const plain = text => String(text || '').replace(/\[\[hub:[^\]]*\]\]/g, '').trim();
const isCommand = task => COMMANDS.has(String(task.type || '').toLowerCase());
const keyOf = task => String(task.callId || task.id);

// 有命令行时只看命令本身：一段一段认「程序名 + 子命令」，路径和参数里碰巧有 server、watch 不算。没有命令行才看说明。
const RESIDENT_COMMAND = new RegExp('^(?:\\w+=\\S*\\s+)*(?:npx\\s+(?:-y\\s+|--yes\\s+)?|pnpm\\s+exec\\s+|bunx\\s+)?(?:'
  + '(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:dev|start|serve|watch|preview)(?::[\\w-]+)?(?=\\s|$)'
  + '|vite(?:\\s+(?:dev|serve|preview))?(?=\\s+-|\\s*$)|(?:next|nuxt|astro)\\s+dev\\b|webpack-dev-server\\b|webpack\\s+(?:serve|watch)\\b'
  + '|(?:nodemon|live-server|http-server|uvicorn|gunicorn|hypercorn)(?=\\s|$)|flask\\s+run\\b|storybook\\s+dev\\b|tsx\\s+watch\\b'
  + '|(?:python[\\d.]*|py)\\s+(?:-\\S+\\s+)*(?:-m\\s+http\\.server|\\S*manage\\.py\\s+runserver)\\b'
  + '|tail\\s(?:.*\\s)?(?:-\\w*[fF]\\w*|--follow\\S*)(?=\\s|$)|docker(?:-|\\s+)compose\\s+(?:-\\S+\\s+\\S+\\s+)*up(?!.*\\s(?:-d|--detach|--abort-on-container-exit)(?:\\s|$))|docker\\s+logs\\s.*-f\\b'
  + '|(?:tsc|jest|vitest|rollup|sass|webpack)\\s(?:.*\\s)?(?:-w|--watch(?:All)?)(?=\\s|$))');
function isResident(task) {
  if (!isCommand(task)) return false;
  const command = String(task.command || '').trim();
  if (!command) return isResidentShell(task);
  return command.split(/&&|\|\||[;|\n]/).some(part => RESIDENT_COMMAND.test(part.trim()));
}

// 最后只补一句短话、前面有明显更长的完整答复时，两条一起交（门槛与卡片显示一致，#3169）。
function withFullerAnswer(earlier, last) {
  const tail = plain(last);
  if (!tail || tail.length >= FULL_ANSWER) return last || '';
  const fuller = (earlier || []).findLast(text => plain(text).length >= Math.max(FULL_ANSWER, tail.length * 3));
  if (!fuller) return last;
  return plain(fuller).includes(tail) ? fuller : `${fuller}\n\n${last}`;
}
// 等到后台以后要交的正文：最后一次回答，加上前面每一条够完整的；「已派出，等结果」这类短话不带。
function joinAnswers(texts) {
  const said = texts.filter(text => plain(text));
  return said.filter((text, i) => i === said.length - 1 || plain(text).length >= FULL_ANSWER)
    .filter((text, i, all) => all.indexOf(text) === i).join('\n\n');
}

// 这段通知说的是不是这几件：通知里写了编号就按编号认，没写编号的不排除。
function mentions(text, tasks) {
  const ids = [...String(text || '').matchAll(/<(?:task-id|tool-use-id)>\s*([^<\s]+)/gi)].map(m => m[1]);
  return !ids.length || tasks.some(task => [task.id, task.callId, task.toolUseId].some(id => id && ids.includes(String(id))));
}

// 到时限交回时还没回来的后台任务，按成员记着：同一次小队里负责人让它「接着等」时，下一棒继续认。
const leftovers = new WeakMap(); // native → { run, keys, stopLate }

// readTasks()：现在还开着的后台任务。readEnded()：收到过结束通知的 [{ ...task, endedAt }]。两个都只含这一棒自己开的，和上一棒留下的。
// readFollowups()：后台回来后成员接着答的几轮 [{ status: 'running'|'completed'|'failed', text, startedAt, completedAt }]。
// missedAt()：后台跑完后引擎又忙过一轮、Hub 却没收到内容的时刻（0 = 没有）。
// onSettle({ text, pending, failed, late, residents })：pending 非空 = 没等到；late = 都回来了、到时限它还没答完；都按部分结果交。
// onLate(labels)：按部分结果交了以后，它们才回来、成员也接着答完了。
function createBackgroundWait({ firstText = '', readTasks, readEnded, readFollowups, lastToolAt = () => Infinity, missedAt = () => 0, isAlive = () => true, native = null, runKey = '',
  onUpdate = null, onSettle, onLate = null, commandLimitAt = Infinity, graceMs = RESUME_GRACE_MS, checkMs = CHECK_MS, lateWatchMs = LATE_WATCH_MS, now = Date.now }) {
  const since = now();
  const waitingFor = new Map(); // key → { task, endedAt }
  let done = false, timer = null, shown = '';
  const residentsNow = () => liveTasks(readTasks()).filter(isResident);
  // 名单只增不减；收到结束通知才划掉。返回：还开着的、列表里没了又没收到通知的。
  function refresh() {
    const live = liveTasks(readTasks()).filter(task => !isResident(task));
    for (const task of live) if (!waitingFor.has(keyOf(task))) waitingFor.set(keyOf(task), { task, endedAt: 0 });
    for (const task of readEnded()) {
      const entry = waitingFor.get(keyOf(task));
      if (entry && !entry.endedAt) entry.endedAt = task.endedAt;
    }
    const open = new Set(live.map(keyOf)), out = [...waitingFor].filter(([, entry]) => !entry.endedAt);
    return { live: out.filter(([key]) => open.has(key)).map(([, e]) => e.task), lost: out.filter(([key]) => !open.has(key)).map(([, e]) => e.task) };
  }
  const text = () => joinAnswers([firstText, ...readFollowups().filter(f => f.status !== 'failed').map(f => f.text)]);
  const hide = () => { if (shown) onUpdate?.(null); shown = ''; };
  const show = info => {
    const key = JSON.stringify(info);
    if (key === shown) return;
    shown = key;
    onUpdate?.(info);
  };
  function finish({ pending = [], failed = false, late = false } = {}) {
    if (done) return;
    done = true;
    clearInterval(timer);
    hide();
    if (pending.length && native) watchLate(pending);
    onSettle({ text: text(), pending: pending.map(taskLabel), failed: failed || late, late, residents: residentsNow().map(taskLabel) });
  }
  // 交了部分结果以后再留意一阵：它们都回来、成员也接着答完了，说一声。下一棒接着等时由下一棒管。
  function watchLate(pending) {
    const keys = new Set(pending.map(keyOf)), from = now();
    const late = onLate ? setInterval(() => {
      if (!isAlive() || now() - from > lateWatchMs) return clearInterval(late);
      const ended = readEnded().filter(task => keys.has(keyOf(task)));
      const last = readFollowups().at(-1);
      if (ended.length < keys.size || !last || last.status === 'running' || last.completedAt < Math.max(...ended.map(t => t.endedAt))) return undefined;
      clearInterval(late);
      return onLate(pending.map(taskLabel));
    }, checkMs) : null;
    late?.unref?.();
    leftovers.set(native, { run: runKey, keys, stopLate: () => clearInterval(late) });
  }
  function check() {
    if (done) return;
    const { live, lost } = refresh(), follow = readFollowups(), last = follow.at(-1), t = now();
    const running = follow.some(f => f.status === 'running');
    const clearedAt = Math.max(since, ...[...waitingFor.values()].map(entry => entry.endedAt));
    if (live.length) {
      if (t >= commandLimitAt && live.every(isCommand) && !running) return finish({ pending: [...live, ...lost] });
    } else if (!running) {
      if (lost.length) return finish({ pending: lost });
      // 最后一件回来之后才开始的那次续答答完了：就是最后的结果。
      const failed = last?.status === 'failed';
      if (last && last.startedAt >= clearedAt) return finish({ failed });
      // 最后一件是在续答中途回来的：可能已经并进去了，也可能还要另起一轮，再等一个空档。
      if (t - Math.max(clearedAt, last?.completedAt || 0) >= graceMs) return finish({ failed: failed || missedAt() >= clearedAt });
    }
    show({ since, minutes: Math.floor((t - since) / 60_000), tasks: [...live, ...lost].map(taskLabel) });
  }
  return {
    // 没有要等的后台任务：返回 false，按原来的办法马上交。
    start() {
      const { live } = refresh();
      // 正写最后这段话时回来的：成员还没看到，引擎会为它另起一轮。
      const unread = readEnded().filter(task => !isResident(task) && task.endedAt >= lastToolAt());
      for (const task of unread) waitingFor.set(keyOf(task), { task, endedAt: task.endedAt });
      // 后台回来得快：看到它说完时，接着答的那一轮已经在跑或答完了。
      if (!live.length && !unread.length && !readFollowups().length) return false;
      timer = setInterval(check, checkMs);
      timer.unref?.();
      check();
      return !done;
    },
    check, text,
    waitingOnAgents: () => { if (done) return false; const { live } = refresh(); return !live.length || live.some(task => !isCommand(task)) || readFollowups().some(f => f.status === 'running'); },
    // 每棒时限到了，或会话关了，仍没等到。
    expire() { const { live, lost } = refresh(); finish({ pending: [...live, ...lost], late: !live.length && !lost.length }); },
    cancel() { if (done) return; done = true; clearInterval(timer); hide(); },
    get active() { return !done; },
  };
}
// 不需要等、但开着常驻服务：也告诉负责人。
const residentLabels = tasks => liveTasks(tasks).filter(isResident).map(taskLabel);

// 终端方式的成员：Hub 没有可靠办法等它的后台任务，不等，只在交回时按会话记录看还有哪几件没回来（这次小队开始之后启动的）。
const TERMINAL_READ_BYTES = 8 * 1024 * 1024; // 启动后还可能干很久：比自动休眠那次读得多
function terminalBackground(session, since = 0) {
  try {
    const file = require('./unfinished-turn').locateTranscript(session);
    const mine = file ? (require('./background-tasks-pending').readPendingBackground(file, { bytes: TERMINAL_READ_BYTES }).tasks || []).filter(task => !since || task.startedAt >= since) : [];
    return { open: mine.filter(task => !isResident(task)).map(taskLabel), residents: mine.filter(isResident).map(taskLabel) };
  } catch { return { open: [], residents: [] }; } // 记录读不到：按没有处理，照旧交回
}

function takeLeftovers(native, runKey) {
  const left = leftovers.get(native);
  leftovers.delete(native);
  left?.stopLate();
  return left && runKey && left.run === runKey ? left.keys : new Set();
}

// ── 两类成员各自怎么读 ──
function claudeSource(native, record, { runKey = '' } = {}) {
  const startedAt = record.completedAt || Date.now(), carried = takeLeftovers(native, runKey);
  const display = r => (require('./claude-native-transcript').claudeDisplayMessages(r) || []).filter(m => !m.fromThinking && m.text).map(m => m.text);
  // 后台通知引出的那一轮常常先出正文、快结束才报来源（见 claude-native-activities），在那之前记成 pending，也算正在接着答。
  const follow = () => [...(native.activities?.records?.values() || [])].filter(r => r.createdAt >= startedAt
    && ((r.origin?.kind === 'task-notification' && mentions(contentText(r), ownTasks())) || (r.origin?.kind === 'pending' && r.status === 'running')));
  const contentText = r => (typeof r.content === 'string' ? r.content : (Array.isArray(r.content) ? r.content : []).map(b => b?.text || '').join(''));
  // 这一棒自己开的：原话那一轮、上一棒留下的、以及续答里又开的（续答的编号认下来就一直算）。
  const ids = new Set([record.userMessageId]);
  const isOwn = task => carried.has(keyOf(task)) || !!(record.submissionId && task.submissionId === record.submissionId) || ids.has(task.userMessageId);
  const ownTasks = () => [...(native.tasks?.values() || []), ...(native.endedTasks?.values() || [])].filter(isOwn);
  const own = tasks => {
    for (const r of follow()) ids.add(r.userMessageId);
    return [...(tasks?.values() || [])].filter(isOwn)
      .map(task => (isCommand(task) ? { ...task, command: commandOf(task) } : task));
  };
  const commands = new Map();
  const commandOf = task => {
    if (!task.toolUseId) return '';
    if (!commands.has(task.toolUseId)) commands.set(task.toolUseId, findCommand(task));
    return commands.get(task.toolUseId);
  };
  const findCommand = task => {
    for (const r of new Set([record, ...follow(), ...(native.records?.values() || []), ...(native.activities?.records?.values() || [])])) for (const frame of r.messages?.values() || []) {
      const content = frame.message?.content;
      const block = Array.isArray(content) && content.find(b => b.type === 'tool_use' && b.id === task.toolUseId);
      if (block) return String(block.input?.command || '');
    }
    return '';
  };
  return {
    native, runKey, isAlive: () => !native.closed,
    // 连接断了，后台任务跟着进程没了：不算还开着。
    readTasks: () => (native.closed || native.runtime?.connection === 'disconnected' ? [] : own(native.tasks)), readEnded: () => own(native.endedTasks),
    lastToolAt: () => Math.max(0, ...[...(record.messages?.values() || [])].filter(f => Array.isArray(f.message?.content) && !f.parent_tool_use_id
      && f.message.content.some(b => b.type === 'tool_result')).map(f => f.hubObservedAt || 0)),
    followRecords: follow,
    readFollowups: () => follow().map(r => ({ status: r.status === 'completed' ? 'completed' : r.status === 'running' ? 'running' : 'failed',
      text: withFullerAnswer(display(r).filter(text => text !== r.finalText), r.finalText || ''), startedAt: r.createdAt, completedAt: r.completedAt || 0 })),
  };
}
function serveSource(native, { turnId, legStartedAt, runKey = '' }) {
  const carried = takeLeftovers(native, runKey);
  const follow = () => {
    const turns = [...(native.history?.values() || [])], at = turns.findIndex(turn => turn.id === turnId);
    const mine = [...own(native.client?.backgroundTasks), ...own(native.client?.endedBackgroundTasks)];
    return (at >= 0 ? turns.slice(at + 1) : turns.filter(turn => turn.hubStartedAt > legStartedAt)).filter(turn => {
      const user = turn.items?.find(item => item.type === 'userMessage');
      const said = user?.text || (user?.content || []).map(part => part?.text || '').join('');
      return user?.externalPrompt === true && String(said).includes('<task-notification') && mentions(said, mine);
    });
  };
  const own = tasks => [...(tasks?.values() || [])].filter(task => carried.has(keyOf(task)) || Number(task.startedAt) >= legStartedAt);
  return {
    native, runKey, isAlive: () => !native.closed,
    readTasks: () => own(native.client?.backgroundTasks), readEnded: () => own(native.client?.endedBackgroundTasks),
    missedAt: () => native.client?.unownedIdleAt || 0,
    lastToolAt: () => Math.max(0, ...(native.recordedTurn?.(turnId)?.items || []).filter(item => item.type === 'acpTool').map(item => item.hubCompletedAt || item.hubStartedAt || 0)),
    readFollowups: () => follow().map(turn => {
      const running = native.active?.turnId === turn.id || ['inProgress', 'running'].includes(turn.status);
      const answer = running ? '' : turn.answerText ?? require('./acp-session').answerFromItems(turn.items || []);
      const text = withFullerAnswer((turn.items || []).filter(item => item.type === 'agentMessage' && item.text && !answer.includes(item.text.trim())).map(item => item.text), answer);
      return { status: running ? 'running' : turn.status === 'completed' ? 'completed' : 'failed', text, startedAt: turn.hubStartedAt || 0, completedAt: turn.hubCompletedAt || 0 };
    }),
  };
}

module.exports = { createBackgroundWait, claudeSource, serveSource, withFullerAnswer, joinAnswers, residentLabels, isResident, terminalBackground, RESUME_GRACE_MS };
