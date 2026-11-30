'use strict';
// 发言人男女标注：基频累计、8 秒门槛、155/175 Hz 判定与 20 Hz 迟滞、男女分别编号且定后不变、用户改名优先、旧会议数据照旧。
// 基频估计本身（合成 110/220 Hz、噪声、耗时）见 tests/meeting-speech-pitch-test.py。
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const test = require('node:test');
const speakers = require('../core/company-assistant/meeting-speakers');
const { MeetingCompanion } = require('../core/company-assistant/meeting');
const { compactEvents } = require('../core/company-assistant/meeting-context');

const voiceOf = k => Array.from({ length: 192 }, (_, i) => Math.sin(i * (k + 1) * 0.7 + k));
const say = (m, k, f0, seconds = 3, track = 'system') => speakers.assign(m, track, voiceOf(k), 0, { f0, seconds });

test('攒够 8 秒有基频的语音才定男女；低于 155 记男、高于 175 记女、中间不定', () => {
  const m = { events: [] };
  assert.equal(say(m, 0, 110), 1); say(m, 0, 115);
  assert.equal(speakers.names(m)[1], '发言人1', '6 秒还不定');
  say(m, 0, 112);
  assert.equal(speakers.names(m)[1], '发言人男1');
  say(m, 1, 220, 9);
  assert.equal(speakers.names(m)[2], '发言人女1');
  say(m, 2, 165, 20);
  assert.equal(speakers.names(m)[3], '发言人3', '155–175 Hz 之间不定，保持原写法');
  say(m, 3, null, 10); say(m, 3, undefined, 10);
  assert.equal(speakers.names(m)[4], '发言人4', '算不出基频的句子不计时长');
  assert.equal(m.speakers.list[3].pitch, undefined);
});

test('编号按首次定性顺序、男女各自编号，定了以后不因别人而变', () => {
  const m = { events: [] };
  say(m, 0, 130, 2);                 // 发言人1：只说了 2 秒
  say(m, 1, 230, 8);                 // 发言人2：先够 8 秒 → 女1
  say(m, 2, 120, 8);                 // 发言人3：→ 男1
  say(m, 0, 130, 6);                 // 发言人1 攒够 → 男2（按定性先后，不按出场先后）
  assert.deepEqual(speakers.names(m), { 1: '发言人男2', 2: '发言人女1', 3: '发言人男1' });
  for (let i = 0; i < 5; i++) { say(m, 2, 125); say(m, 0, 128); say(m, 1, 225); }
  assert.deepEqual(speakers.names(m), { 1: '发言人男2', 2: '发言人女1', 3: '发言人男1' }, '继续说话名字不变');
});

test('迟滞：定了男以后，中位数要越过 175+20 Hz 才改成女，反之亦然', () => {
  const m = { events: [] };
  say(m, 0, 140, 8);
  assert.equal(speakers.names(m)[1], '发言人男1');
  say(m, 0, 185, 20);                // 中位到 185：越界但不足 20 Hz
  assert.equal(speakers.names(m)[1], '发言人男1');
  assert.equal(m.speakers.list[0].pitch.median, 185);
  say(m, 0, 240, 60);                // 明显反转
  assert.equal(speakers.names(m)[1], '发言人女1');
  const w = { events: [] };
  say(w, 0, 200, 8); say(w, 0, 145, 20);
  assert.equal(speakers.names(w)[1], '发言人女1', '女声偶尔偏低不改');
  say(w, 0, 120, 60);
  assert.equal(speakers.names(w)[1], '发言人男1');
});

test('用户改过名的一律用用户名；清空名字回到自动名；纪要里的旧称一并换', () => {
  const m = { events: [] };
  say(m, 0, 120, 4); say(m, 1, 220, 4);
  m.summary = '- [A1] 发言人1｜补测 [事件 3]\n- [A2] 发言人2｜复核 [事件 4]\n- [A3] 发言人12｜跟进';
  say(m, 0, 120, 4); say(m, 1, 220, 4);
  assert.equal(m.summary, '- [A1] 发言人男1｜补测 [事件 3]\n- [A2] 发言人女1｜复核 [事件 4]\n- [A3] 发言人12｜跟进', '定性后纪要里的「发言人N」跟着换');
  speakers.rename(m, 1, '张工');
  say(m, 0, 250, 80);                // 声音反转也不覆盖用户名
  assert.equal(speakers.names(m)[1], '张工');
  assert.match(m.summary, /张工｜补测/);
  const row = speakers.publicList(m).find(s => s.id === 1);
  assert.equal(row.label, '张工'); assert.equal(row.guessed, false);
  assert.equal(speakers.publicList(m).find(s => s.id === 2).guessed, true);
  speakers.rename(m, 1, '');
  assert.equal(speakers.names(m)[1], '发言人女2', '清空后回到当前自动名（反转后在女声里另编号）');
  assert.equal(compactEvents([{ seq: 9, kind: 'transcript', at: 1000, track: 'system', speaker: 2, text: '好' }], speakers.names(m)), '[9] 00:01 发言人女1 好');
});

test('只有按声纹认定的句子计入男女；旧会议数据（没有基频）照旧显示', () => {
  const m = { events: [] };
  say(m, 0, 120, 6);
  m.events.push({ kind: 'transcript', track: 'system', at: 0, end: 1000, speaker: 1 });
  assert.equal(speakers.assign(m, 'system', null, 2000, { f0: 120, seconds: 5 }), 1, '短句继承上一句的人');
  assert.equal(m.speakers.list[0].pitch.seconds, 6, '继承来的短句不计入');
  const old = { events: [], speakers: { next: 3, list: [{ id: 1, track: 'system', name: '', n: 4, centroid: voiceOf(0) }, { id: 2, track: 'mic', name: '李工', n: 2, centroid: voiceOf(1) }] } };
  assert.deepEqual(speakers.names(old), { 1: '发言人1', 2: '李工' });
  assert.equal(speakers.assign(old, 'system', voiceOf(0), 0), 1, '旧调用方式（不带基频）照常');
  assert.deepEqual(speakers.names(old), { 1: '发言人1', 2: '李工' });
});

test('转写落盘到导出：识别结果带 f0 时显示名按男女，导出用同一显示名', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-gender-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const voice = voiceOf(4);
  const companion = new MeetingCompanion({ dir: root, workspace: root, changed() {}, sessionBusy: () => false, lastFinal: () => null }, {
    meetingAsr: { status: () => ({ ready: true }), close() {}, transcribe: async () => [
      { start: 0, end: 5, text: '先看上行吞吐', voice, f0: 118 },
      { start: 5.5, end: 10, text: '周三给结论', voice, f0: 122 }] } });
  companion.tools = { start: async () => {}, bind() {}, close() {} };
  t.after(() => companion.close());
  const m = companion.create({ title: '男女标注', audio: ['system'] }); clearInterval(companion.timer); companion.timer = null;
  const saved = companion.load(m.id); companion.event(saved, 'audio', { at: 0, end: 10000, track: 'system', file: 'system-1.wav', asr: 'pending' }); companion.save(saved);
  await companion.transcribeOne();
  const latest = companion.load(m.id);
  assert.equal(latest.speakers.list[0].gender, 'm');
  assert.match(fs.readFileSync(companion.export(m.id), 'utf8'), /00:05 发言人男1：周三给结论/);
});

test('理解在途时定了性别或改了名：写回的纪要、回答按当前显示名统一，不连环替换', () => {
  const m = { events: [] };
  say(m, 0, 120, 4); say(m, 1, 230, 4); say(m, 2, 125, 8); say(m, 3, 165, 9);
  const sent = speakers.names(m);                     // 发出理解请求时：发言人1、发言人2、发言人男1、发言人4
  assert.deepEqual(sent, { 1: '发言人1', 2: '发言人2', 3: '发言人男1', 4: '发言人4' });
  say(m, 0, 120, 4); say(m, 1, 230, 4);              // 理解在途期间 1 号定为男2、2 号定为女1
  speakers.rename(m, 3, '张工');                       // 3 号被用户改名
  const back = '- [A1] 发言人1｜补测 [事件 3]\n- [A2] 发言人2｜复核\n- [A3] 发言人男1｜汇总\n- [A4] 发言人4｜跟进\n- [A5] 发言人12｜不相关';
  assert.equal(speakers.canonical(m, back), '- [A1] 发言人男2｜补测 [事件 3]\n- [A2] 发言人女1｜复核\n- [A3] 张工｜汇总\n- [A4] 发言人4｜跟进\n- [A5] 发言人12｜不相关',
    '1 号→男2 不会再被「发言人男1→张工」连环换；没定的 4 号和不存在的 12 号不动');
  assert.equal(speakers.canonical({ events: [] }, '发言人1 说'), '发言人1 说', '没有发言人时原样');
  assert.equal(speakers.canonical(m, ''), '');
  const src = fs.readFileSync(path.join(__dirname, '../core/company-assistant/meeting.js'), 'utf8');
  assert.equal((src.match(/m\.summary = speakers\.canonical\(m, /g) || []).length, 2, '纪要两条写回路径都经过统一');
  assert.match(src, /q\.answer = speakers\.canonical\(m, text\)/, '问答回答同样统一');
  assert.match(src, /question\.answer = speakers\.canonical\(latest, result\.a\)/, '会中问答失败保留的部分回答同样统一');
  assert.match(src, /answer: speakers\.canonical\(latest, result\.a\)/, '会中问答完成的回答同样统一');
});
