'use strict';
// 网页圆桌「交给 CodeAgent」（2026-12-13）：把某一轮的原问题与各成员的完整回答拼成材料，打开现成的新建会话窗口
// （预选 CodeAgent；模型、工作目录、账号都按窗口原有规则），建好后材料放进新会话的输入框，由用户确认后自己发送。
// 只进不出：只把网页讨论交给本地会话，不开「命令行代问」，会话不会反向给网页发内容。
// 材料超过 INLINE_LIMIT 字（放进输入框不便编辑）时，写成 Hub 数据目录 web-roundtable-handoff/ 下的 Markdown 文件，
// 输入框只放「请先阅读 <文件>，……」。这个目录只留最近 KEEP_FILES 份，写新文件时清掉更早的（只认本功能起的文件名）。
const path = require('path');

const INLINE_LIMIT = 20000;
const KEEP_FILES = 50;
const DIR_NAME = 'web-roundtable-handoff';
// 文件名：日期时间-圆桌标识-r轮次-随机短标识.md（2026-12-13 审查第 5 项）。同一秒重复交接同一轮也各写各的：独占创建，
// 撞名就换一个短标识重来，先前草稿指向的文件不会被改写。清理时旧版不带短标识的文件名照样认。
const FILE_RE = /^\d{8}-\d{6}-[\w-]+-r\d+(?:-[0-9a-f]{6})?\.md$/;
const NAME_TRIES = 5;
const shortId = () => require('crypto').randomBytes(3).toString('hex');
const LABELS = Object.freeze({ idle: '交给 CodeAgent', busy: '正在打开…', error: '重试' });
// 材料写成了本机文件时，这次交接只能交给本机运行的 CodeAgent（2026-12-13 审查第 2 项）：远程（SSH）会话跑在服务器上，读不到本机路径；
// Hub 现在也没有往远程工作目录传文件的能力。新建会话窗口据此不出「运行在」的服务器选项，并在窗口里显示这句说明。
const LOCAL_ONLY_NOTE = '本轮材料超过 2 万字，已存为本机文件；远程运行的 CodeAgent 读不到本机文件，这次只能在本机运行。要交给远程会话，请在网页圆桌复制回答后粘贴过去。';

const pad = n => String(n).padStart(2, '0');
const stamp = d => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const safeId = id => String(id || '').replace(/[^\w-]+/g, '').slice(0, 32) || 'roundtable';

// 第一行固定说明来源；然后是本轮方式、圆桌原问题（第一次提问）、本轮自己的提问或补充要求、各成员完整回答（成员名作小标题、Markdown 原文不截断）；
// 跳过、出错、还在回答的成员不放正文，最后一行列出来。
function buildMaterial({ table, round, memberName = id => id }) {
  const rounds = Array.isArray(table?.rounds) ? table.rounds : [];
  const index = round ? rounds.findIndex(r => r.id === round.id) : -1;
  if (index < 0) throw new Error('找不到这一轮的记录，请刷新圆桌后重试');
  const roundNo = index + 1;
  const title = String(table.title || '').trim() || '未命名圆桌';
  const jobs = Array.isArray(round.jobs) ? round.jobs : [];
  const answers = jobs.filter(j => j.status === 'done' && String(j.text || '').trim());
  if (!answers.length) throw new Error('本轮还没有完整回答，等成员答完再交给 CodeAgent');
  const original = String(rounds.find(r => r.kind === 'ask')?.prompt || '').trim();
  const own = String(round.prompt || '').trim();
  const parts = [`以下是网页圆桌「${title}」第 ${roundNo} 轮的讨论材料，供参考：`];
  if (round.kindName) parts.push(`本轮方式：${round.kindName}`);
  if (original) parts.push(`## 原问题\n\n${original}`);
  if (own && own !== original) parts.push(`## ${round.kind === 'ask' ? '本轮提问' : '本轮补充要求'}\n\n${own}`);
  for (const job of answers) parts.push(`## ${memberName(job.member)}\n\n${String(job.text).replace(/\s+$/, '')}`);
  const missing = jobs.filter(j => !answers.includes(j)).map(j => `${memberName(j.member)}（${j.statusText || j.status || '没有回答'}）`);
  if (missing.length) parts.push(`本轮没有完整回答：${missing.join('、')}`);
  return { text: parts.join('\n\n') + '\n', roundNo, title, answers: answers.length };
}

function fsReason(error) {
  if (error?.code === 'ENOSPC') return '磁盘空间不足';
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return '没有写入权限';
  return error?.code || error?.message || '未知原因';
}
async function prune(dir, fsp, keep) {
  const names = (await fsp.readdir(dir)).filter(name => FILE_RE.test(name)).sort();
  for (const name of names.slice(0, Math.max(0, names.length - KEEP_FILES))) {
    if (name !== keep) await fsp.unlink(path.join(dir, name)).catch(() => {});
  }
}

// 返回 { draft, file, localOnly, chars, roundNo }：draft 放进输入框；file 非空表示材料写成了本机文件，
// 这时 localOnly 是「只能交给本机会话」的说明（新建会话窗口据此不给远程选项），否则为空串。
async function prepareHandoff({ table, round, memberName, dataDir, now = new Date(), limit = INLINE_LIMIT, fsp = require('fs').promises, randomId = shortId }) {
  const material = buildMaterial({ table, round, memberName });
  const chars = material.text.length;
  if (chars <= limit) return { draft: material.text, file: '', localOnly: '', chars, roundNo: material.roundNo };
  if (!dataDir) throw new Error('材料较长，需要存成文件，但没找到 Hub 数据目录');
  const dir = path.join(dataDir, DIR_NAME);
  let name = '', file = '';
  try {
    await fsp.mkdir(dir, { recursive: true });
    for (let attempt = 1; ; attempt += 1) {
      name = `${stamp(now)}-${safeId(table.id)}-r${material.roundNo}-${randomId()}.md`;
      file = path.join(dir, name);
      // wx：文件已存在就报 EEXIST，不覆盖。
      try { await fsp.writeFile(file, material.text, { encoding: 'utf8', flag: 'wx' }); break; }
      catch (error) { if (error?.code !== 'EEXIST' || attempt >= NAME_TRIES) throw error; }
    }
  } catch (error) { throw new Error(`材料较长，需要存成文件，但没能写入（${fsReason(error)}）`); }
  await prune(dir, fsp, name).catch(() => { /* 清旧文件失败不影响这次交接，下次写入再清 */ });
  const draft = `请先阅读 ${file}，其中是网页圆桌「${material.title}」第 ${material.roundNo} 轮的讨论材料（原问题与各成员的完整回答，共 ${chars} 字），供参考。`;
  return { draft, file, localOnly: LOCAL_ONLY_NOTE, chars, roundNo: material.roundNo };
}

// 打开新建会话窗口的参数：预选 CodeAgent、材料作为 handoffDraft；材料是本机文件时带 handoffLocalOnly（只建本机会话）。
function newSessionOptions(prepared) {
  return { kind: 'codeagent', handoffDraft: prepared.draft, ...(prepared.localOnly ? { handoffLocalOnly: prepared.localOnly } : {}) };
}

function reasonText(error) {
  const text = String(error?.message || error || '').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '').trim();
  return text || '没能打开新建会话窗口，原因未知';
}

// 按钮状态：idle（交给 CodeAgent）→ busy（正在打开…，禁用）→ 成功回到 idle；失败停在 error（一句原因 + 「重试」）。
// key 是轮次 id：哪一轮点的，状态只显示在哪一轮；进行中再点（任何一轮）都不重复执行。
function createHandoffRunner({ prepare, open, onChange = () => {}, afterPaint = async () => {} }) {
  let state = { phase: 'idle', key: '', error: '' };
  const set = next => { state = next; try { onChange(state); } catch { /* 界面刷新出错不影响流程 */ } };
  async function run(key, input) {
    if (state.phase === 'busy') return { ok: false, busy: true };
    set({ phase: 'busy', key, error: '' });
    try {
      await afterPaint();
      const prepared = await prepare(input);
      await open(prepared);
      set({ phase: 'idle', key: '', error: '' });
      return { ok: true, ...prepared };
    } catch (error) {
      set({ phase: 'error', key, error: reasonText(error) });
      return { ok: false, error: state.error };
    }
  }
  return { run, state: () => state };
}

function buttonView(state, key) {
  const mine = !!state && !!key && state.key === key;
  if (mine && state.phase === 'busy') return { label: LABELS.busy, disabled: true, error: '' };
  if (mine && state.phase === 'error') return { label: LABELS.error, disabled: false, error: state.error };
  return { label: LABELS.idle, disabled: false, error: '' };
}

module.exports = { buildMaterial, prepareHandoff, newSessionOptions, createHandoffRunner, buttonView, reasonText, INLINE_LIMIT, KEEP_FILES, DIR_NAME, LABELS, LOCAL_ONLY_NOTE };
