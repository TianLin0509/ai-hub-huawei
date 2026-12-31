'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '../renderer/annual-badges-page.js'), 'utf8');
const part = (a, b) => src.slice(src.indexOf(a), src.indexOf(b, src.indexOf(a)));

test('单独看保留完整统计说明，分享与写故事按钮换行后仍居中', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/styles/annual-badges-page.css'), 'utf8');
  assert.match(css, /\.ab-body \.ab-tiles span\s*\{[^}]*white-space:\s*normal\b/);
  assert.match(css, /\.ab-body \.ab-person-left \.ab-cta\s*\{[^}]*justify-content:\s*center\b/);
});

test('少于十位时，末页按钮按实际徽章数显示', () => {
  const view = new Function('n', 'const st={top:{result:{report:{},people:Array(n)}}},Report={toneCss:()=>"",TONE:{},slideHtml:()=>""},esc=String,deck=()=>[{title:"总结"}],slideDir="next";let slide=0;' +
    part('  function reportView()', '  function turn(') + '\nreturn reportView();');
  assert.match(view(1), /看 1 枚徽章/);
  assert.match(view(3), /看 3 枚徽章/);
  assert.match(view(10), /看十枚徽章/);
});

test('切换账号时立即清空补档名单和分享预览，即使两个账号的结果时间相同', async () => {
  const old = { visible: true, share: true };
  const load = new Function('old',
    'let history={who:"one"},rank={who:"one"},pairInfo={who:"one"},outline={who:"one"};'+
    'let who="one",st,loading,again,lastDay,lastRaw,expiry,wantDraft=0,found,finding,query,error,personId,focus,picked,filling,pick,importOpen=true,importNote,im,shown,done,seen,scanAt,slide,drawn,auto;'+
    'let share={id:"top",at:12};const call=async()=>({ok:true,who:"two",ready:true,top:{at:12}}), fresh=()=>({}),page={querySelector:()=>null},modal={close(){}},render=()=>{},autoReport=()=>{},entryOf=()=>st.top;'+
    'function closeShare(){share=null;old.share=false}function renderImport(){old.visible=importOpen}function closeImport(){importOpen=false;renderImport()}'+
    part('  async function load(', '  async function autoReport(') + '\nreturn async()=>{await load(); return [history,rank,pairInfo,outline]};')(old);
  assert.deepEqual(await load(), [null,null,null,null]);
  assert.deepEqual(old, { visible: false, share: false });
});

test('搜索中改了输入或只剩一个字，不显示上一位，迟来的旧结果也不能重新点开', async () => {
  let complete;
  const pending = new Promise(resolve => { complete = resolve; });
  const api = new Function('need',
    'let query="月亮",found={q:"星星"},finding=false,wantDraft=0,error;const render=()=>{};'+
    part('  async function search()', '  const entryOf') +
    '\nreturn {search,set:v=>query=v,state:()=>({found,finding})}')(async () => pending);
  const first = api.search();
  api.set('月'); await api.search();
  complete({ people: [{ name: '月亮' }] }); await first;
  assert.deepEqual(api.state(), { found: null, finding: false });
});

test('打开单人徽章失败后，同一条结果能直接再点', async () => {
  const b = { dataset: { account: 'p1' }, disabled: false };
  const act = new Function('page','startPerson','showMessage',
    'let st={jobs:[]},personId,wantDraft=0;'+part('  async function act(', '  async function openShare(')+'\nreturn act;')(
    {querySelector: () => null}, async () => { throw Error('正在导出'); }, () => {});
  await assert.rejects(act('analyze', b), /正在导出/);
  assert.equal(b.disabled, false);
});

test('复制检查尚未返回就关掉预览或换图，不能复制另一张图', async () => {
  let copies = 0;
  const make = new Function('ipcRenderer', 'window',
    'let share={id:"top",at:10,kind:"slide"};const note=()=>{},page={querySelectorAll:()=>[],querySelector:()=>({toDataURL:()=>"data:image/png;base64,AA=="})};' +
    'const need=async()=>{share={id:"other",at:20}};' +
    part('  async function deliver(', '  function resultText(') + '\nreturn deliver;');
  const deliver = make({ invoke: async () => { copies++; return { ok: true }; } }, { atob: () => '' });
  await deliver('copy');
  assert.equal(copies, 0);
});

test('复制写入后换图，复制成功提示不显示在新图', async () => {
  const notes = [];
  const deliver = new Function('note', 'window',
    'let share={kind:"slide"}; const need=async()=>{},page={querySelectorAll:()=>[],querySelector:()=>({toDataURL:()=>"data:image/png;base64,AA=="})};' +
    'const ipcRenderer={invoke:async()=>{share={};return {ok:true}}};' +
    part('  async function deliver(', '  function resultText(') + '\nreturn deliver;')(s => notes.push(s), { atob: () => '' });
  await deliver('copy');
  assert.deepEqual(notes, ['正在生成…']);
});

test('保存期间切图，年度来信和报告的成功或失败提示都不落到新图', async () => {
  for (const kind of ['letter', 'slide']) for (const fail of [false, true]) {
    const notes = [], calls = [];
    const deliver = new Function('kind', 'fail', 'note', 'calls',
      'let share={kind,letter:{year:2026},page:{title:"年报"}};const st={season:{year:2026}},entryOf=()=>true,' +
      'page={querySelectorAll:()=>[],querySelector:()=>({toDataURL:()=>"png"})};' +
      'const call=async k=>{calls.push(k);share={};if(fail)throw Error("写入失败");return {ok:true}};' +
      part('  async function deliver(', '  function resultText(') + '\nreturn deliver;')(kind, fail, s => notes.push(s), calls);
    await deliver('save');
    assert.deepEqual(calls, [kind === 'letter' ? 'letter-save' : 'save']);
    assert.deepEqual(notes, ['正在生成…']);
  }
});

test('选模型时在单选框按回车只移到确认按钮，输入法组字和取消不发送', () => {
  const modal = fs.readFileSync(path.join(__dirname, '../renderer/annual-badges-modal.js'), 'utf8');
  const start = modal.indexOf("dialog.addEventListener('keydown'");
  const handler = modal.slice(start, modal.indexOf("dialog.addEventListener('close'", start));
  let keydown, focused = 0, cancelled = 0;
  new Function('dialog', 'primary', 'finish', 'selected', 'cancelValue', handler)(
    { addEventListener: (_, f) => { keydown = f; } }, { focus: () => focused++ }, () => cancelled++, true, null);
  const e = { key: 'Enter', preventDefault() {}, stopPropagation() {}, target: { matches: () => true } };
  keydown({ ...e, isComposing: true }); assert.equal(focused, 0);
  keydown(e); assert.equal(focused, 1); assert.equal(cancelled, 0);
  let blocked = 0;
  const repeat = { ...e, repeat: true, target: { matches: () => false }, preventDefault() { blocked++; }, stopPropagation() { blocked++; } };
  keydown({ ...repeat, isComposing: true }); assert.equal(blocked, 0);
  keydown(repeat); assert.equal(blocked, 2);
  keydown({ ...e, key: 'Escape' }); assert.equal(cancelled, 1);
});
