'use strict';
// 群聊成员卡片操作的即时反馈（2026-12-08 负责人 #576；真机 G10：点「重新发送」2.2 秒后卡片才变，红线 2 秒）。
// 点下的同一拍：卡片状态改成「正在…」、这张卡的操作按钮禁用；后台推来的重绘保留这个状态；结束后清掉、重绘回正常状态。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Card = require('../renderer/groupchat-answer-card-state');

const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8').replace(/\r\n/g, '\n');
const fnSource = name => {
  const start = src.indexOf(`  function ${name}(`) >= 0 ? src.indexOf(`  function ${name}(`) : src.indexOf(`  async function ${name}(`);
  assert.ok(start >= 0, name);
  const end = src.indexOf('\n  }\n', start);
  return src.slice(start, end + 4);
};

test('卡片状态：有进行中的操作时状态写「正在…」，标记 busy 供渲染禁用按钮', () => {
  const p = Card.plan({ message: { sid: 's1', turnNum: 1, attemptId: 'a1', status: 'interrupted', content: '' }, opts: { busyText: '正在重新发送…' },
    state: { turns: [{ n: 1, byStatus: { s1: 'interrupted' } }] } });
  assert.equal(p.statusText, '正在重新发送…');
  assert.equal(p.busy, true);
  const idle = Card.plan({ message: { sid: 's1', turnNum: 1, attemptId: 'a1', status: 'interrupted', content: '' },
    state: { turns: [{ n: 1, byStatus: { s1: 'interrupted' } }] } });
  assert.equal(idle.busy, false);
});

// 极简 DOM：几张卡（成员 s1 的第 1、2、3 轮）加卡片外的逃生栏按钮，只够 _gcBeginCardBusy 用。
function fakePanel() {
  const card = turn => {
    const buttons = [{ disabled: false }, { disabled: false }];
    const article = { turn, status: null, buttons,
      querySelector(sel) { return sel === '.mr-gc-answer-status' ? this.status : sel === '.mr-gc-meta' ? { appendChild: child => { article.status = child; } } : null; },
      querySelectorAll() { return buttons; } };
    return article;
  };
  const cards = [card(1), card(2), card(3)];
  const escapeButtons = [{ disabled: false }, { disabled: false }];
  const document = {
    createElement: () => ({ className: '', textContent: '' }),
    querySelectorAll(sel) {
      if (sel.startsWith('[data-gc-escape]')) return escapeButtons;
      const turn = /data-read-turn="(\d+)"/.exec(sel);
      return turn ? cards.filter(c => String(c.turn) === turn[1]) : cards;
    },
  };
  return { cards, escapeButtons, document, cardBtn: turn => ({ closest: () => cards.find(c => c.turn === turn) }), barBtn: { closest: () => null } };
}

function busyApi(document, panelState = {}) {
  const notices = [], repaints = [];
  const factory = new Function('document', 'CSS', '_gcPanelState', '_showGcEscapeNotice', '_renderActivePanelFromCache', 'refreshGroupChatPanel',
    `${fnSource('_gcCardBusyMap')}\n${fnSource('_gcCardBusyKey')}\n${fnSource('_gcBeginCardBusy')}\n${fnSource('_gcEndCardBusy')}\n`
    + 'return { _gcBeginCardBusy, _gcEndCardBusy, _gcCardBusyMap, _gcCardBusyKey };');
  const api = factory(document, { escape: String }, panelState, text => notices.push(text),
    meeting => { repaints.push('cache:' + meeting.id); }, meeting => { repaints.push('server:' + meeting.id); return Promise.resolve(); });
  return { api, notices, repaints };
}

test('点下的同一拍（不等后台）卡片就显示「正在重新发送…」并禁用操作按钮；结束后先按缓存重绘、再同步', () => {
  const { cards, document, cardBtn } = fakePanel();
  const { api, repaints } = busyApi(document);
  const startedAt = performance.now();
  const token = api._gcBeginCardBusy(cardBtn(3), { id: 'room' }, 's1', 3, '正在重新发送…');
  assert.ok(performance.now() - startedAt < 200, '同步完成，远低于 200 毫秒');
  assert.equal(cards[2].status.textContent, '正在重新发送…');
  assert.ok(cards[2].buttons.every(b => b.disabled), '操作按钮禁用，防连点');
  assert.equal(api._gcCardBusyMap().get(api._gcCardBusyKey('room', 's1', 3)).text, '正在重新发送…', '重绘时按它保留状态');
  api._gcEndCardBusy({ id: 'room' }, token);
  assert.equal(api._gcCardBusyMap().size, 0);
  assert.deepEqual(repaints, ['cache:room', 'server:room'], '结束后重绘回正常状态（主进程同步失败也不冻住）');
});

test('复核 79051-P1-1 逃生栏按钮不带轮次：按当前轮只标这一轮的卡，历史轮次不动；拿不到轮次就只动按钮所在的卡、不写表', () => {
  const { cards, document, barBtn, cardBtn } = fakePanel();
  const { api } = busyApi(document, { room: { currentTurn: 3 } });
  api._gcBeginCardBusy(barBtn, { id: 'room' }, 's1', NaN, '正在提取…');
  assert.equal(cards[2].status?.textContent, '正在提取…', '当前轮的卡标上');
  assert.equal(cards[0].status, null, '第 1 轮不动');
  assert.equal(cards[1].status, null, '第 2 轮不动');
  assert.ok(api._gcCardBusyMap().has(api._gcCardBusyKey('room', 's1', 3)), '表里记在当前轮，重绘对得上');
  const bare = fakePanel();
  const other = busyApi(bare.document, {});
  other.api._gcBeginCardBusy(bare.cardBtn(2), { id: 'room' }, 's1', NaN, '正在提取…');
  assert.equal(bare.cards[1].status?.textContent, '正在提取…', '只动按钮所在的卡');
  assert.equal(bare.cards[0].status, null);
  assert.equal(bare.cards[2].status, null);
  assert.equal(other.api._gcCardBusyMap().size, 0, '不写空轮次键');
});

test('复核 79051-P1-2 同一成员同一轮已有操作在途：卡片外的逃生栏也被拦下、逃生栏按钮同步禁用；先结束的不清别人的忙态', () => {
  const { document, cardBtn, barBtn, escapeButtons } = fakePanel();
  const { api, notices } = busyApi(document, { room: { currentTurn: 3 } });
  const first = api._gcBeginCardBusy(cardBtn(3), { id: 'room' }, 's1', 3, '正在重新发送…');
  assert.ok(escapeButtons.every(b => b.disabled), '同一成员的逃生栏按钮同步禁用');
  assert.equal(api._gcBeginCardBusy(barBtn, { id: 'room' }, 's1', NaN, '正在提取…'), null, '逃生栏的提取被拦下');
  assert.match(notices[0], /上一项操作还在进行（正在重新发送…）/);
  api._gcEndCardBusy({ id: 'room' }, null);
  assert.ok(api._gcCardBusyMap().has(api._gcCardBusyKey('room', 's1', 3)), '被拦下的那次结束不清在途的忙态');
  api._gcEndCardBusy({ id: 'room' }, first);
  const next = api._gcBeginCardBusy(cardBtn(3), { id: 'room' }, 's1', 3, '正在重试…');
  api._gcEndCardBusy({ id: 'room' }, first);
  assert.equal(api._gcCardBusyMap().get(api._gcCardBusyKey('room', 's1', 3)), next, '旧标记重复结束不清新的那次');
});

test('各卡片操作在第一次等后台之前就开始（在途就直接返回），结束时（含失败）只清自己这次', () => {
  const cases = [
    ['_handleGcResendMember', '正在重新发送…'],
    ['_handleGcRetryParticipant', '正在重试…'],
    ['_handleGcManualSync', '正在提取…'],
    ['_handleGcEscapeAction', 'busyText'],
  ];
  for (const [name, marker] of cases) {
    const body = fnSource(name);
    const begin = body.indexOf('_gcBeginCardBusy(btn, meeting, sid,');
    assert.ok(begin > 0 && begin < body.indexOf('await '), `${name}：先开始再等后台`);
    assert.ok(body.slice(begin - 120, begin + 140).includes(marker), `${name}：状态文字`);
    assert.match(body, /if \((?:busyText && )?!busy\) return;/, `${name}：在途就不再发`);
    assert.match(body, /finally \{[^]*_gcEndCardBusy\(meeting, busy\)/, `${name}：finally 里结束自己这次`);
  }
  assert.ok(fnSource('_handleGcEscapeAction').includes("resend: '正在重新发送…'"), '逃生栏的重新发送也有进行中状态');
  assert.ok(src.includes("const busyText = _gcCardBusyMap().get(_gcCardBusyKey(meeting?.id, message.sid, message.turnNum))?.text || '';"), '卡片重绘读进行中状态');
  assert.ok(src.includes(`p.busy ? '<button type="button" disabled'`), '进行中时卡片操作按钮渲染成禁用');
});
