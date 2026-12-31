'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { WelinkArchive } = require('../core/company-assistant/archive');
const { BadgeStudio } = require('../core/company-assistant/annual-badges-studio');
const History = require('../core/company-assistant/welink-history');
const { yearRange } = require('../core/company-assistant/annual-badges-season');
const now = Date.UTC(2026, 11, 31, 12);
const me = 'a00112233', peer = 'b00112244', fixed = '1443332221110000111', team = '188999888222211000';
const line = (id, name, day, text, at = '12:30:18') => name + '(' + id + ')\t' + day + ' ' + at + '\r\n' + text + '\r\n\r\n';
const body = line(me, '本人', '2026-01-01', '仅留在本机的内容') + line(peer, '小松', '2026-01-01', '哈哈') +
  line(me, '本人', '2026-01-02', '见面') + line(peer, '小松', '2026-01-02', '好');
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'annual-history-'));
  const root = path.join(dir, 'message', 'HistoryRecord');
  const settings = { ignoreKeywords: [], ignoreConversations: [], collectGroups: true };
  const auth = { state: 'online', login: { ok: true, uid: me } };
  const service = { dir, settings: () => settings, auth: { status: () => auth }, now: () => now };
  const archive = service.archive = new WelinkArchive(service);
  const studio = new BadgeStudio({ service, dataDir: dir, env: {}, now: () => now, resolveAgent: () => ({ label: 'CodeAgent' }) });
  const who = studio.state().who;
  const put = (rel, contents = body) => {
    const file = path.join(root, rel); fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents); return file;
  };
  t.after(() => { studio.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, root, auth, settings, studio, archive, who, put };
}
const putSet = put => {
  put('联系人/小松(' + peer + ').txt');
  put('固定群/跑步团(' + fixed + ').txt', body + line('c00888888', '小雨', '2026-05-01', '哈哈哈'));
  put('讨论组/跨年(' + team + ').TXT', body + line(me, '本人', '2026-05-03', '谢谢'));
};
test('仅桌面端登录，打开页面和一键获取都不调用命令行，手动目录也能导入', async t => {
  const { studio, root, put, dir, archive, auth, who } = setup(t);
  auth.state = 'unknown'; delete auth.login;
  const service = studio.real;
  let cli = 0, drives = 0;
  service.auth.check = service.welink = archive.start = async () => { cli++; };
  const s = new BadgeStudio({ service, dataDir: dir, env: {}, now: () => now, deskAccount: () => me, resolveAgent: () => ({ label: '本机' }),
    drive: async (conv, opts) => {
      drives++; assert.ok(conv.allChats && opts.visible && opts.raise);
      return { ok: false, reason: 'not-running' };
    } });
  t.after(() => s.close());
  s.autoExportOn = () => true;
  s.opened(); await s.checking;
  assert.equal(s.state().who, who);
  await assert.rejects(s.importFolder(who, '', true), /没在运行/);
  putSet(put);
  const r = await s.importFolder(who, root);
  assert.equal(r.convs, 3);
  assert.equal((await s.browseHistory(who)).entries.length, 3);
  assert.equal(drives, 1);
  assert.equal(cli, 0);
});

const classic = { mode:'local' };
const Local = require('../core/company-assistant/annual-badges-local');
test('古法预设措辞与联系人昵称相同，先脱敏再核验，保留实际日期和维度',()=>{
  const mask=require('../core/company-assistant/annual-badges-merits').nameFilter(
    [{name:'小纸船'},{name:'习惯'},{name:'交流'}],[peer,'x00998877','b00881122'],[],[{name:'讨论'}]);
  assert.ok(mask.hasLeak('一个小小的习惯'));
  const voice={clean:mask,leaked:mask.hasLeak,notes:[
    {at:now-864e5,t:'一起讨论这个想法，咱们先找同事聊聊'},
    {at:now,t:'一起讨论，看看怎么做'}]};
  const text=Local.letter(2026,{notes:[]},voice);
  assert.equal(voice.leaked(text),false);assert.match(text,/12 月 30 日/);
  assert.doesNotMatch(text,/小纸船|习惯|讨论/);
  const parsed=Mbti.parse(JSON.stringify(Local.mbti(voice)),voice);
  assert.equal(parsed.type[0],'E');assert.doesNotMatch(JSON.stringify(parsed),/小纸船|习惯|讨论/);
});
test('古法写信不需要 Agent 和索引，不外发，按当前账号、撤销和旧稿时间保护',async t=>{
  const {studio,src,dir,include,auth,who}=await mailFixture(t);
  let calls=0;
  const mail=studio.letter=new AnnualLetter({dir,welink:src,now:()=>now,env:{},createAgent(){calls++;throw Error('意外启动模型');}});
  assert.throws(()=>mail.start('',{...classic,model:'test'},null,include),/写作方式/);
  assert.throws(()=>mail.start('',classic,null,{...include,token:'expired'}),/重新确认/);
  assert.throws(()=>mail.start('',classic,null),/导入/);
  mail.start('',classic,null,include);await mail.done;
  assert.equal(mail.job?.error,undefined);
  const l=mail.state().letter;
  assert.equal(l.agent,'古法撰写');assert.equal(l.sources.agent,0);assert.ok(l.sources.welink>=12);
  assert.match(l.text,/1 月 1 日/);assert.doesNotMatch(l.text,/画纸|对方的发言|群里说的|不要外发|别人原话|PrivateSample|小松/);
  assert.throws(()=>mail.start('',classic,null,include),/已经变/);
  auth.login.uid='e00889911';assert.ok(!mail.state().letter);auth.login.uid=me;
  assert.ok(mail.valid(l.at));studio.importUndo(who);assert.ok(!mail.state().letter);assert.equal(calls,0);
});
test('古法按真实日期、表达和来源选材，不等待未建成的索引，支持有本地历史但已退出的账号',async t=>{
  const {studio,src,dir,include}=await mailFixture(t);
  const notes={ready:false,refresh(){throw Error('不应启动索引')},read(){throw Error('不应读未就绪的索引')}};
  const mail=studio.letter=new AnnualLetter({dir,notes,welink:src,now:()=>now,env:{},createAgent(){throw Error('意外启动模型');}});
  mail.start('',classic,null,include);await mail.done;
  const l=mail.state().letter;assert.equal(l.sources.agent,0);
  const n={count:15,first:now,notes:Array.from({length:15},(_,i)=>({at:now-i*864e5,t:'我来排查验证第'+i+'种情况'}))};
  const pure=studio.letter=new AnnualLetter({dir,notes:{ready:true,refresh(){},read:()=>n},now:()=>now,env:{},createAgent(){throw Error();}});
  pure.start('',classic,null);await pure.done;
  assert.match(pure.state().letter.text,/12 月 17 日/);assert.ok(!pure.state().letter.sources);
  const combined=Local.letter(2026,n,{notes:[{at:now-25*864e5,t:'我来验证测试结果'}]});
  assert.match(combined,/12 月 6 日/);assert.match(combined,/你和 Agent 对话/);assert.notEqual(combined,pure.state().letter.text);
  mail.close();
});
test('古法 MBTI 一天也可表现倾向，同日重复只算一天，两边相同时不捏造偏好',async t=>{
  const voice={notes:['一起讨论实测数据','一起讨论具体例子','先定好排期','我先整理再讨论'].map((v,i)=>({at:now-i*864e5,t:v})),leaked:()=>false,clean:v=>v};
  const parse=()=>Mbti.parse(JSON.stringify(Local.mbti(voice)),voice);
  let r=parse();assert.equal(r.type,'ES?J');assert.equal(r.dimensions[0].counter.length,1);
  voice.notes[1].at=now;r=parse();assert.equal(r.type,'?S?J');assert.equal(r.dimensions[1].refs.length,1);
  const {studio,scope,src,who}=await mailFixture(t);
  studio.createAgent=()=>{throw Error('不得调用模型')};
  await Mbti.analyze(studio,{who,token:scope.token,choice:classic,at:null});
  assert.equal(Mbti.view(studio,src.current()).agent,'古法撰写');
  await assert.rejects(Mbti.analyze(studio,{who,token:scope.token,choice:classic,at:null}),/变化/);
});
test('没有模型与命令行时，古法完整生成十佳、画像、个人、双人故事、祝福、隐形战功和问答',async t=>{
  const {studio,who,root,put}=setup(t);
  let sent=0;
  const stop=()=>{sent++;throw Error('禁止调用外部能力')};
  studio.createAgent=studio.enrich=studio.service.welink=studio.exportPerson=stop;
  const content=Array.from({length:25},(_,i)=>{
    const dt='2026-05-'+String(1+i).padStart(2,'0');
    return line(peer,'小松',dt,'你能帮忙确认一下第'+i+'份记录吗？','11:20:18')+
      line(me,'本人',dt,'我来整理第'+i+'份测试结果，排查问题原因，建议一起核对方案再确认。','11:21:18')+
      line(peer,'小松',dt,'收到第'+i+'份，请周末好好休息。','11:22:18');
  }).join('');
  put('联系人/小松('+peer+').txt',content);
  await studio.importFolder(who,root);
  const done=async job=>{
    for(let i=0;i<400 && studio.jobs.some(j=>['running','queued'].includes(j.state));i++) await new Promise(r=>setTimeout(r,8));
    const bad=studio.jobs.find(j=>j.id===job.id);assert.equal(bad?.error,undefined,bad?.error);assert.ok(!studio.running);
    return studio.state();
  };
  const base={who,choice:classic};
  assert.throws(()=>studio.start({...base,choice:{mode:'local',source:'company'}}),/写作方式/);
  const top=(await done(studio.start({...base,kind:'top'}))).top;
  assert.equal(top.agent,'古法撰写');assert.ok(top.result.self.strengths.length);
  const person=(await done(studio.start({...base,account:peer,kind:'person',full:true}))).people[0];
  assert.ok(person.result.people[0].relation);assert.equal(person.agent,'古法撰写');
  const story=(await done(studio.startStory({...base,account:peer,readYear:true}))).stories[0];
  assert.equal(story.paragraphs.length,2);assert.equal(story.agent,'古法撰写');assert.ok(story.paragraphs[0].months.includes(5));
  const g=(await done(studio.startGreetings({...base,accounts:[peer]}))).greetings[0];
  assert.match(g.text,/5 月/);assert.equal(g.agent,'古法撰写');
  const m=(await done(studio.startMerits(base))).merits;
  assert.ok(m.items.length>=2);assert.match(m.summary,/核实/);
  const question='我们五月怎么排查问题？';
  assert.ok((await studio.previewQa({who,question})).hitSegs);
  const q=(await done(studio.startQa({...base,question}))).qa[0];
  assert.ok(q.points.length);assert.match(q.answer,/5 月/);
  assert.doesNotMatch(JSON.stringify([q.points,g.text,m.items,story.paragraphs]),/份测试结果|份记录吗|请周末好好/);
  assert.equal(sent,0);
});
test('三种目录、上级和单个分类都能选，501 份不截断，不读无关目录或链接', async t => {
  const { put, root, dir } = setup(t);
  for (let i = 0; i < 501; ++i) put('联系人/' + i + '.txt', '');
  put('私人/不读.txt'); put('不读.csv');
  fs.symlinkSync(path.join(root, '私人'), path.join(root, '固定群'), 'junction');
  fs.writeFileSync(path.join(dir, 'message', '不读.txt'), body);
  for (const folder of [dir, path.dirname(root), root, path.join(root, '联系人')]) {
    const r = await History.discover(folder);
    assert.equal(r.files.length, 501); assert.ok(r.files.every(x => x.category === 'person'));
  }
  assert.equal((await History.discover(root)).unreadable, 1);
});
test('允许文档的上级已重定向，扫描后目录改成联接就拒读', async t => {
  const { put, dir, root, studio, who, archive } = setup(t);
  put('联系人/小松(' + peer + ').txt');
  const link = path.join(dir, '文档');
  fs.symlinkSync(path.dirname(root), link, 'junction');
  const pick = path.join(link, 'HistoryRecord');
  assert.equal((await studio.importFolder(who, pick)).added, 4);
  studio.importUndo(who);
  const { files } = await History.discover(pick);
  const old = path.join(root, '联系人');
  fs.renameSync(old, old + '2');
  fs.symlinkSync(old + '2', old, 'junction');
  assert.equal((await studio.importFiles(files, { expect:me })).added, 0);
  assert.deepEqual(archive.imports().loadIndex(me).convs, {});
});
test('只认有本人发言、文件名含群号的未知群，双人群不算私聊，导入重放与撤销', async t => {
  const { put, root, studio, who, archive } = setup(t);
  putSet(put);
  const r = await studio.importFolder(who, root);
  assert.deepEqual(r.failed, []); assert.equal(r.convs, 3); assert.equal(r.added, 14);
  const report = await studio.browseHistory(who);
  assert.equal(report.entries.length, 3); assert.ok(!JSON.stringify(report).includes('仅留在本机'));
  const p = report.entries.find(e => e.account === peer);
  assert.equal(p.type, 'person'); assert.equal(p.streak, 2); assert.equal(p.mutual, 2); assert.equal(p.mine, 2);
  const g = report.entries.find(e => e.account === fixed);
  assert.equal(g.type, 'fixed'); assert.equal(g.name, '跑步团'); assert.equal(g.speakers, 3); assert.equal(g.laughs, 2);
  assert.equal(report.entries.find(e => e.account === team).type, 'discussion');
  assert.equal((await studio.importFolder(who, path.dirname(root))).added, 0);
  assert.equal(studio.state().imports.privates, 1); assert.equal(studio.state().imports.groups, 2);
  assert.deepEqual(archive.loadIndex(me).convs, {});
  studio.importUndo(who); assert.equal((await studio.browseHistory(who)).entries.length, 0);
  assert.equal((await History.discover(root)).files.length, 3);
});
test('分类错误、他人记录、损坏文件和不明群都不写，关群后不再列出', async t => {
  const { put, root, studio, who, settings } = setup(t);
  put('固定群/小松.txt'); put('联系人/跑步团(' + fixed + ').txt');
  put('讨论组/同名(' + team + ').txt', line(peer, '小松', '2026-01-01', '别人'));
  put('联系人/坏.txt', 'not wx');
  const r = await studio.importFolder(who, root);
  assert.equal(r.failed.reduce((a,x) => a + x.n, 0), 4); assert.equal(r.added, 0);
  putSet(put); settings.collectGroups = false;
  await studio.importFolder(who, root);
  assert.equal(studio.state().imports.groups, 0);
  settings.collectGroups = true; await studio.importFolder(who, root);
  assert.equal((await studio.browseHistory(who)).entries.length, 3);
  settings.ignoreKeywords = ['跑步']; assert.equal((await studio.browseHistory(who)).entries.length, 2);
  settings.collectGroups = false; assert.deepEqual((await studio.browseHistory(who)).entries.map(e => e.type), ['person']);
});
test('选择后切换账号、中途取消均不写，记录变化后不能沿用旧范围', async t => {
  const { put, root, studio, who, auth, settings } = setup(t); putSet(put);
  const run = studio.importFolder(who, root); studio.stopHistory(who); await assert.rejects(run, /停止/);
  assert.equal(studio.state().imports.files, 0);
  const pending = studio.importFolder(who, root); settings.ignoreKeywords = ['小']; await assert.rejects(pending, /设置/);
  assert.equal(studio.state().imports.files, 0);
  auth.login.uid = 'a00991111'; await assert.rejects(studio.importFolder(who, root), /换了账号/);
});
test('整批只调用一次客户端，日期核对、临时目录清理，点开详情不联网', async t => {
  const { put, studio, who, root } = setup(t); putSet(put);
  let calls = 0, cleanup = 0, external = 0;
  studio.autoExportOn = () => true;
  studio.driveExport = async (conv, o) => {
    calls++; assert.equal(conv.allChats, true);
    assert.equal(o.since, yearRange(now).start);
    return { ok: true, dir: path.dirname(root), since: o.since, cleanup: () => cleanup++ };
  };
  const r = await studio.importFolder(who, '', true);
  assert.equal(r.convs, 3); assert.equal(calls, 1); assert.equal(cleanup, 1);
  studio.service.archive.syncOne = () => external++;
  for (const [id, group] of [[fixed,true],[peer,false]]) {
    studio.start({ kind:'person', account:id, group, who, localOnly:true });
    for(let i=0;i<200 && studio.jobs.some(j=>['queued','running'].includes(j.state));i++)await new Promise(res=>setTimeout(res,5));
    const j=studio.jobs.find(j=>j.account===id);
    assert.equal(j, undefined, j?.error);
    const report = studio.load(me).people.find(p => p.account === id);
    assert.ok(report?.local); assert.equal(!!report.group, group); assert.ok(report.result.people.length);
  }
  assert.equal(external, 0); assert.equal(calls, 1);
});
test('没有本人发言的群只认同一桌面账号刚导出的群号，换号和手选都不认', async t => {
  const { studio, root, put, who } = setup(t);
  put('固定群/读书(123456).txt', line(peer, '小松', '2026-01-01', '收到'));
  put('联系人/小松(' + peer + ').txt', line(peer, '小松', '2026-01-01', '早'));
  put('联系人/小松(c00113344).txt');
  put('联系人/小雨(d00115566).txt', line(me, '本人', '2026-01-01', '早'));
  studio.autoExportOn = () => true;
  let desktop = me;
  studio.deskAccount = () => desktop;
  const output = o => ({ ok:true, by:'history', dir:root, since:o.since, cleanup(){} });
  studio.driveExport = async (_, o) => output(o);
  assert.equal((await studio.importFolder(who, root)).added, 0);
  desktop = '';
  assert.equal((await studio.importFolder(who, '', true)).added, 0);
  desktop = me;
  studio.driveExport = async (_, o) => { desktop = peer; return output(o); };
  await assert.rejects(studio.importFolder(who, '', true), /账号/);
  desktop = me;
  studio.driveExport = async (_, o) => output(o);
  const got = await studio.importFolder(who, '', true);
  assert.equal(got.added, 2);
  const list = await studio.browseHistory(who);
  assert.equal(list.entries.length, 2);
  assert.equal(list.entries.find(x => x.type === 'fixed').mine, 0);
  assert.equal(list.entries.find(x => x.type === 'person').account, 'd00115566');
  assert.equal(studio.state().imports.reached, 1);
});
test('联系人目录只给已确认的外协账号补七位短号，前缀冲突及八位员工号拒绝', async t => {
  const { put, root, studio, who } = setup(t);
  const pair = line(me, '本人', '2026-04-01', '你好') + line('wx0123456', '小松', '2026-04-01', '收到');
  put('联系人/小松(0123456).txt', pair);
  put('联系人/小松(00123456).txt', pair);
  put('联系人/小松(0123457).txt', pair);
  put('联系人/小松(a00123456).txt', pair);
  const r=await studio.importFolder(who,root);
  assert.equal(r.added,2); assert.equal(r.failed.reduce((n,f)=>n+f.n,0),3);
  assert.equal((await studio.browseHistory(who)).entries[0].account, 'wx0123456');
});
test('按北京时间统计，跨年、重复、撤回不计，单向日中断连续互聊', () => {
  const range = yearRange(Date.UTC(2027,0,5)), a = (id, day, mine) => ({id,at:range.start+day*86400000,a:mine?me:peer});
  const r=History.summarize([a(1,0,true),a(2,0),a(2,0),a(3,1,true),a(4,2,true),a(5,2),a(6,-1),a(7,365),{...a(8,1),ct:'RECALL'}],range,id=>id===me);
  assert.equal(r.n,5);assert.equal(r.mutual,2);assert.equal(r.streak,1);assert.equal(r.peak,2);assert.equal(r.date,'2026-01-01');
});

const Reading = require('../core/company-assistant/annual-badges-reading');
const Voice = require('../core/company-assistant/annual-letter-welink');
const { AnnualLetter } = require('../core/company-assistant/annual-letter');
const Ranks = require('../renderer/annual-badges-ranks');
test('只看群时不混入私聊。按本人发言天数、笑声、连续互动和月柱都能复核', async t => {
  const { studio, put, root, who, settings } = setup(t);
  putSet(put); await studio.importFolder(who, root);
  const { entries } = await studio.browseHistory(who, true);
  assert.equal(entries.length, 2);
  const frequently = Ranks.sorted(entries, 'mineDays')[0];
  assert.equal(frequently.type,'discussion'); assert.equal(frequently.mineDays,3);
  assert.equal(frequently.months[0],4); assert.equal(frequently.months[4],1);
  assert.equal(Ranks.sorted(entries,'laughs')[0].type, 'fixed');
  assert.equal(Ranks.sorted(entries,'speakers')[0].speakers, 3);
  assert.equal(Ranks.sorted(entries,'streak')[0].streak, 2);
  assert.equal(Ranks.sorted([...entries, {...frequently, type:'person', n:900}], 'n').length, 2);
  assert.equal(Ranks.sorted(Array(12).fill(frequently),'n').length,10);
  settings.collectGroups = false;
  await assert.rejects(studio.browseHistory(who,true), /已关闭群聊/);
});
test('模型选全年片段时只能用月份、日期和短语。目录与正文分别限长，非法路径不读取', async () => {
  const lines = ['0101 10:01 我｜密码:NotAllowed1234'];
  for (let m=1; m<=12; m++) for (let d=1; d<=9; d++) {
    const key = String(m).padStart(2,'0')+'0'+d;
    lines.push(key+' 10:01 我｜想了想'+ '可以换一种办法'.repeat(24), key+' 10:05 对方｜这次从另一面入手试试');
  }
  const book = Reading.index(lines);
  assert.ok(book.directory.length<=3600);assert.equal(book.files.size,12);
  assert.doesNotMatch(book.directory,/NotAllowed/);
  assert.deepEqual(Reading.pick(book,'{"read":[{"file":"../12.txt","day":1},{"file":"01.txt","day":88}]}'),[]);
  const opts = { style:'warm',year:2026,signal:new AbortController().signal, progress(){},check(){},
    writer:{ async chat({messages,check}){check();assert.match(messages[1].content,/12\.txt/);
      return {content:'{"read":[{"file":"12.txt","day":8},{"file":"03.txt","day":1,"find":"这次"}]}'};
    }} };
  const mat=await Reading.read(book,null,opts);
  assert.equal(mat.chosen.length,2); assert.equal(mat.files,12);
  assert.ok(mat.text.length>10000 && mat.text.length<=20000);
  assert.match(mat.text,/1208 10:01/);assert.doesNotMatch(mat.text,/NotAllowed/);
  await assert.rejects(Reading.read(book,null,{...opts,writer:{chat:async()=>({content:'{}'})}}),/有效的日期/);
  await assert.rejects(Reading.read(book,null,{...opts,check(){throw Error('已切换');}}),/切换/);
  const segs=[...book.files.get('01.txt').values()].flat();
  assert.ok((await Reading.read(Reading.index([]),{segs},{...opts,writer:null})).text.length<=10000);
});
async function mailFixture(t) {
  const f = setup(t);
  const personal = Array.from('青黄赤白蓝绿紫春夏秋冬东南西北').map((v,i)=>line(me,'本人','2026-01-'+String(i+1).padStart(2,'0'),v+'色画纸我会留到下次用')).join('');
  f.settings.ignoreKeywords.push('不要外发');
  f.put('联系人/小松('+peer+').txt',personal+line(peer,'小松','2026-02-01','对方的发言永远不该写信')+
    line(me,'本人','2026-02-02','不要外发这一句')+line(me,'本人','2026-02-03','小松发来了三张画的样稿')+
    line(me,'本人','2026-02-04','引用消息：别人原话')+line(me,'本人','2026-02-05','密码:PrivateSample1234')+
    line(me,'本人','2026-02-06','「别人原话不该进模型」\r\n那我下次再说')+line(me,'本人','2026-02-07','我的答复如下\r\n------------\r\n别人原话也要去掉'));
  f.put('固定群/跑步团('+fixed+').txt',body+line(me,'本人','2026-04-01','群里说的永远不该写信'));
  await f.studio.importFolder(f.who,f.root);
  const src = Voice.source(f.studio), scope = src.current();
  const include = {who:f.who,token:scope.token};
  return {...f,src,scope,include};
}
const reply = '我发现你常常把还没想完的事留给明天。也许有些问题不必急着找到答案。'.repeat(4);
for (const switched of [false, true]) test('写信时重开并核对登录：' + (switched ? '换号后不落盘' : '同号不丢信'),async t=>{
  const {studio,auth,include,dir,scope,src}=await mailFixture(t);
  let finish, enter, verified;
  const active = new Promise(resolve=>{enter=resolve});
  const mail=studio.letter=new AnnualLetter({dir,welink:src,now:()=>now,env:{},createAgent:()=>({label:'离线',
    chat:()=>new Promise(resolve=>{finish=resolve;enter();})})});
  mail.start('',{model:'fixture'},null,include);await Promise.race([active,mail.done]);
  assert.ok(finish);studio.checking=new Promise(resolve=>{verified=resolve});
  assert.equal(mail.state().job,null);assert.ok(mail.job);
  finish({content:reply});await new Promise(resolve=>setImmediate(resolve));
  assert.ok(mail.job);assert.equal(fs.existsSync(scope.file),false);
  if(switched)auth.login.uid='e00889911';
  studio.checking=null;verified();await mail.done;
  assert.equal(!!mail.state().letter,!switched);assert.equal(fs.existsSync(scope.file),!switched);
});
test('取材概览只给数字，合写只用本人的私聊和提问，忽略、换号、撤销后不能再读',async t=>{
  const {studio,who,src,scope,include,auth,settings,dir}=await mailFixture(t);
  const preview=await Voice.outline(studio,who);
  assert.ok(preview.used>=12); assert.equal(preview.months.length,12);
  assert.doesNotMatch(JSON.stringify(preview),/画纸|小松|\.json|\.txt/);
  let request;
  const notes={ready:true,refresh(){},read({maxChars}){
    assert.equal(maxChars,14000);return {count:19,days:2,first:now,notes:[{at:now,t:'我想让机器帮我做选择'}]};}};
  const mail=studio.letter=new AnnualLetter({dir,notes,welink:src,now:()=>now,env:{},
    createAgent:()=>({label:'离线',chat:async ({messages,check})=>{check();request=messages[1].content;return {content:reply};}})});
  assert.throws(()=>mail.start('',{model:'demo'},null,{...include,token:'stale'}),/重新确认/);
  mail.start('',{model:'demo'},null,include);await mail.done;
  assert.equal(mail.job,null); assert.match(request,/色画纸/); assert.match(request,/机器帮我做选择/);
  assert.doesNotMatch(request,/对方的发言|群里说的|不要外发|别人原话|PrivateSample|小松/);
  const l=mail.state().letter;
  assert.equal(l.sources.welink,preview.used); assert.equal(l.sources.agent,1);
  assert.ok(fs.existsSync(scope.file));assert.doesNotMatch(fs.readFileSync(scope.file,'utf8'),/画纸/);
  settings.ignoreKeywords.push('画纸'); assert.ok(!mail.valid(l.at));settings.ignoreKeywords.pop();
  auth.login.uid='f00889977';assert.ok(!mail.state().letter);auth.login.uid=me;
  assert.ok(mail.valid(l.at));
  studio.importUndo(who);assert.ok(!mail.state().letter);assert.ok(!fs.existsSync(scope.file));
});
test('只用 WeLink 也可发起，撤销时中止，迟到的回复不会让原始材料和结果重新出现',async t=>{
  const {studio,who,src,scope,include,dir}=await mailFixture(t);
  let release, notify;
  const started=new Promise(r=>{notify=r;});
  const mail=studio.letter=new AnnualLetter({dir,welink:src,now:()=>now,env:{},createAgent:()=>({label:'离线',
    async chat({messages}){ assert.doesNotMatch(messages[1].content,/我对Agent说/);notify();return new Promise(r=>{release=r;}); }})});
  mail.start('',{model:'demo'},null,include);await Promise.race([started,mail.done]);
  assert.ok(release);studio.importUndo(who);release({content:reply});await mail.done;
  assert.ok(!mail.state().letter);assert.ok(!fs.existsSync(scope.file));
});

test('本机取材预览不返回原话，半小时内按说话人切换计数，拒绝群聊',async t=>{
  const {studio,root,put,who}=setup(t);
  putSet(put);await studio.importFolder(who,root);
  const v=await Reading.outline(studio,who,peer);
  assert.equal(v.months,1);assert.equal(v.mutual,2);assert.equal(v.best.turns,1);
  assert.doesNotMatch(JSON.stringify(v),/本人|哈哈|小松|\.txt|见面/);
  await assert.rejects(Reading.outline(studio,who,fixed), /群聊/);
  const book=Reading.index(['0101 10:00 我｜我们先吃饭','0101 10:10 我｜然后去看电影','0101 10:12 对方｜我在车站','0101 10:50 我｜我到了']);
  assert.equal(Reading.overview(book).best.n,3);
  assert.equal(Reading.pick(book,'{"read":[{"file":"01.txt","day":"01"}]}').length,1);
  assert.equal(Reading.pick(book,'<think>{}</think>建议 {"read":[{"file":"1.txt","day":"01"}]} 结束').length,1);
});
test('只依赖旧档案的信首次导入后仍在，撤销不误删，下一报告年仍能回看和删除',async t=>{
  const {studio,root,put,who,archive,dir}=setup(t);
  const rows=Array.from('风云江河日月星辰湖海红青白黄').map((v,i)=>({at:now-86400000*(i+1),id:String(i+200),a:me,m:1,ct:'TEXT_MSG',t:v+'色的纸我先留着'}));
  archive.append(me,{id:peer,name:'小松',group:false},rows);
  const idx=archive.loadIndex(me);idx.convs[peer]={name:'小松',group:false,count:rows.length,backfill:'done'};archive.saveIndex(me,idx);
  const src=Voice.source(studio), scope=src.current();
  const mail=studio.letter=new AnnualLetter({dir,welink:src,now:()=>studio.now(),env:{},createAgent:()=>({label:'离线',chat:async()=>({content:reply})})});
  mail.start('',{model:'demo'},null,{who,token:scope.token});await mail.done;
  assert.equal(mail.job,null);const at=mail.state().letter.at;
  putSet(put);await studio.importFolder(who,root);assert.ok(mail.valid(at));
  studio.importUndo(who);assert.ok(mail.valid(at));
  studio.now=()=>Date.UTC(2027,1,1,12);assert.ok(mail.valid(at));
  mail.remove(at);assert.ok(!fs.existsSync(scope.file));assert.ok(!mail.state().letter);
});

const Mbti=require('../core/company-assistant/annual-badges-mbti');
const modelChoice={source:'company',mode:'company',model:'demo'};
const example=()=>({dimensions:['EI','SN','TF','JP'].map((axis,i)=>({axis,pick:'ENTJ'[i],why:'你会把问题提出来，请大家一起推演。',refs:[1,2],against:'有时你更想自己先试一遍。',counter:[3]})),
  portrait:'你喜欢和同事一起把模糊的问题讨论清楚。',tip:'下一次讨论前，先留一点时间给自己的想法。'});
test('职场 MBTI 只取本人的私聊，反例日期由本机填写，报告没有原话。换号隐藏，撤销清除', async t=>{
  const {studio,scope,src,who,auth,dir}=await mailFixture(t);
  const request={who,token:scope.token,at:null,choice:modelChoice};
  const card=await Voice.outline(studio,who);
  assert.equal(card.cues.length,4);
  let sent,calls=0;
  studio.createAgent=()=>({label:'离线',chat:async({messages,check})=>{
    check();sent=messages[1].content;calls++;return {content:JSON.stringify(example())};
  }});
  await assert.rejects(Mbti.analyze(studio,{...request,token:'stale'}),/变化/);
  await assert.rejects(Mbti.analyze(studio,{...request,choice:{}}),/选择/);
  assert.equal(calls,0);
  await Mbti.analyze(studio,request);
  assert.equal(calls,1);assert.match(sent,/色画纸/);assert.doesNotMatch(sent,/群里说的|对方的发言|小松|PrivateSample|不要外发|别人原话/);
  const saved=Mbti.view(studio,src.current());
  assert.equal(saved.type,'ENTJ');assert.equal(saved.dimensions[0].counter.length,1);
  assert.doesNotMatch(JSON.stringify(saved),/画纸|token|\.json|姓名/);
  auth.login.uid='f00889977';assert.equal(Mbti.view(studio,src.current()),null);auth.login.uid=me;
  assert.equal(Mbti.view(studio,src.current()).type,'ENTJ');
  assert.throws(()=>Mbti.remove(studio,request),/变化/);
  Mbti.remove(studio,{...request,at:saved.at});assert.equal(Mbti.view(studio,scope),null);
  await Mbti.analyze(studio,request);studio.importUndo(who);assert.equal(Mbti.view(studio,src.current()),null);
});
test('职场 MBTI 不因同日、缺项、长解释或编号异常丢掉整份回复，日期只取能核对的编号',()=>{
  const voice={notes:[1,1,3].map(n=>({at:now-n*86400000,t:'今天的花已经开了记得带上相机去拍一张'})),clean:x=>x,leaked:x=>x.includes('小松')};
  const parse=x=>Mbti.parse(JSON.stringify(x),voice);
  assert.equal(parse(example()).type,'ENTJ');
  const v=example();
  delete v.tip;
  v.dimensions[0].why='先约大家一起讨论，听听各自想法。'.repeat(12);
  v.dimensions[0].counter=[2,0,9];
  v.dimensions[1].refs=[-1,0,'1','3',3,9,{}];
  delete v.dimensions[2].refs;
  v.dimensions.pop();
  const result=Mbti.parse('分析如下：\n\x60\x60\x60json\n'+JSON.stringify(v)+'\n\x60\x60\x60',voice);
  assert.equal(result.type,'ENT?');assert.equal(result.dimensions.length,4);
  assert.equal(result.dimensions[0].why.length,v.dimensions[0].why.length);
  assert.deepEqual(result.dimensions[0].counter,[]);
  assert.deepEqual(result.dimensions[1].refs,['12-28','12-30']);
  assert.deepEqual(result.dimensions[2].refs,[]);
  assert.equal(result.tip,'');
  assert.equal(parse({type:'infp',portrait:'偏好自己先想一想。'}).type,'INFP');
  assert.equal(parse({...v,dimensions:[]}).portrait,v.portrait);
  for(const bad of [{axis:'XX'},{pick:'Z'}]) {
    const partial=example(); Object.assign(partial.dimensions[0],bad);
    assert.equal(parse(partial).type,'?NTJ');
  }
  const safe=parse({...example(),portrait:'小松的发言',tip:'保留前文。今天的花已经开了，记得带上相机去拍一张。查看 https://example.invalid 密码：Example1234 保留后文。'});
  assert.doesNotMatch(JSON.stringify(safe),/今天的花|一张|小松|example\.invalid|Example1234/);
  assert.match(safe.tip,/保留前文.*保留后文/);
  assert.equal(safe.type,'ENTJ');
});
test('职场 MBTI 只有一天的一句短话也能分析，模型直接写文章照常保存，空回复不覆盖旧稿',async t=>{
  const {studio,root,put,who}=setup(t);
  put('联系人/小松('+peer+').txt',line(me,'本人','2026-01-01','一起讨论')+line(peer,'小松','2026-01-01','不发送这句'));
  await studio.importFolder(who,root);
  const src=Voice.source(studio),scope=src.current(),request={who,token:scope.token,at:null,choice:modelChoice};
  await assert.rejects(Voice.outline(studio,who),/发言太少/);
  const stats=await Voice.outline(studio,who,true);
  assert.equal(stats.used,1);
  await assert.rejects(src.read(scope,{signal:new AbortController().signal,check(){},maxChars:12000}),/发言太少/);
  let calls=0;
  studio.createAgent=()=>({label:'离线回放',chat:async({messages})=>{
    assert.match(messages[1].content,/一起讨论/);assert.doesNotMatch(messages[1].content,/不发送这句/);
    return {content:++calls===1?'更像 ENTP。你爱把想法摆出来讨论。\n小松说的密码:DemoPass123，建议先听听另一种思路。':''};
  }});
  await Mbti.analyze(studio,request);
  const result=Mbti.view(studio,scope);
  assert.equal(result.type,'ENTP');assert.equal(result.used,1);assert.equal(result.days,1);
  assert.match(result.prose,/先听听另一种思路/);
  const saved=()=>JSON.parse(fs.readFileSync(studio.file(me,scope.year),'utf8')).mbti.result;
  assert.deepEqual(saved(),result);
  assert.doesNotMatch(JSON.stringify(saved()),/小松|DemoPass123|不发送这句/);
  await assert.rejects(Mbti.analyze(studio,{...request,at:result.at}),/没有返回/);
  assert.deepEqual(saved(),result);assert.equal(calls,2);
  await Mbti.analyze(studio,{...request,at:result.at,choice:classic});
  assert.equal(saved().type[0],'E');assert.equal(calls,2);
});
test('职场 MBTI 保留 JSON 前后正文、不同写法和未写完的分析，不从多个类型中武断取首个',()=>{
  const parse=raw=>Mbti.parse(raw,{notes:[],clean:x=>x,leaked:()=>false});
  const r=parse('先说结论，你常主动约人讨论。\n{"type":"ENTJ","analysis":"你会拉大家一起找办法。","dimensions":[{"axis":"E/I","reason":"你边聊边想。"}]}\n也会留出独处的时间。');
  assert.equal(r.type,'ENTJ');assert.equal(r.dimensions[0].why,'你边聊边想。');
  for (const t of ['主动约人','一起找办法','独处']) assert.ok(r.prose.includes(t));
  assert.match(parse('{"analysis":"你更倾向于边说边想。"}').prose,/边说边想/);
  const nested=parse('{"type":"INTJ","overview":"你爱先想清楚","analysis":{"细节":["你先梳理思路。","再拿去讨论。"]},"password":"ShouldStayHidden","refs":["ShouldStayHidden"]}');
  assert.equal(nested.type,'INTJ');assert.equal(nested.prose,'你爱先想清楚\n\n你先梳理思路。\n\n再拿去讨论。');
  assert.equal(parse('{"type":"INTJ","overview":"你爱先想清楚"}').prose,'你爱先想清楚');
  assert.equal(parse('你不像 ENFP，更像 INTJ。').type,'????');
  const cut=parse('{"type":"ISFP","dimensions":[{"why":"你愿意听不同的声音。"},{"why":"每次讨论时');
  assert.match(cut.prose,/听不同的声音/);assert.doesNotMatch(cut.prose,/dimensions|why/);
  assert.equal(cut.type,'ISFP');
});
test('职场 MBTI 文章以纯文本展示，空白页不再重复提示古法或问号规则',()=>{
  const view=require('../renderer/annual-badges-mbti').view;
  const show=mbti=>view({mbti,season:{year:2026},letter:{welink:'test'},imports:{}},null,false,'',
    {num:String,esc:t=>String(t).replaceAll('<','&lt;')});
  assert.doesNotMatch(show(null),/古法撰写|证据不足|待定/);
  const v={notes:[],clean:x=>x,leaked:()=>false};
  const essay=Mbti.parse('你擅长收集意见。<img onerror="x">',v);
  const html=show({...essay,used:10,days:1,agent:'本地回放'});
  assert.match(html,/你擅长收集意见/);
  assert.doesNotMatch(html,/<img|\?\?\?\?|待定|可以试试/);
  const partial=show({...Mbti.parse(JSON.stringify({dimensions:[{axis:'EI',pick:'E',against:'有时自己先想。'}]}),v),used:1,days:1,agent:'本地回放'});
  assert.match(partial,/偏向 E/);assert.doesNotMatch(partial,/（\s*）/);
});
test('停止或中途换账号时，已经返回的倾向不能保存',async t=>{
  const {studio,src,scope,who,auth}=await mailFixture(t);
  for(const stop of [()=>studio.stopHistory(who),()=>{auth.login.uid='f00889977';}]){
    studio.createAgent=()=>({label:'离线',chat:async()=>{stop();return {content:JSON.stringify(example())};}});
    await assert.rejects(Mbti.analyze(studio,{who,token:scope.token,at:null,choice:modelChoice}));
    auth.login.uid=me;assert.ok(!Mbti.view(studio,src.current()));
  }
});
test('全角问号仍表示待定，多于四条的有效编号只显示前四个日期',()=>{
  const raw=example(),voice={notes:[1,2,3,4,5,6].map(n=>({at:now-n*86400000,t:'短句'})),clean:s=>s,leaked:()=>false};
  raw.dimensions[0].pick='？';raw.dimensions[1].refs=[1,2,4,5,6];
  const answer=Mbti.parse(JSON.stringify(raw),voice);
  assert.equal(answer.type,'?NTJ');assert.equal(answer.dimensions[1].refs.length,4);
});
test('撤销遇到一次落盘故障可以重试。跨年重试仅清本账号使用过导入的职场分析',async t=>{
  const {studio,who,scope,src,archive}=await mailFixture(t);
  studio.createAgent=()=>({label:'离线',chat:async()=>({content:JSON.stringify(example())})});
  await Mbti.analyze(studio,{who,token:scope.token,choice:modelChoice,at:null});
  const save=studio.save;studio.save=()=>{throw Error('disk');};
  assert.throws(()=>studio.importUndo(who),/磁盘/);
  assert.ok(Mbti.view(studio,src.current()));assert.ok(fs.existsSync(archive.imports().root(me)));
  studio.save=save;studio.now=()=>Date.UTC(2027,1,1,12);
  const old=studio.file(me,2026);
  assert.ok(JSON.parse(fs.readFileSync(old,'utf8')).mbti.usedImports);
  studio.importUndo(who);
  assert.equal(JSON.parse(fs.readFileSync(old,'utf8')).mbti,null);
  assert.ok(!fs.existsSync(archive.imports().root(me)));
});
test('索引没准备好或本人对 Agent 提问过少时，只使用 WeLink。换号后不显示前一账号进度并发出取消信号',async t=>{
  for(const ready of [true,false]){
    const {studio,src,auth,include,dir}=await mailFixture(t);
    let enter,release,received;
    const started=new Promise(r=>{enter=r;});
    const notes={ready,refresh(){},read(){return {count:2,days:1,first:now,notes:[{at:now,t:'稀疏的提问'}]};}};
    const mail=studio.letter=new AnnualLetter({dir,welink:src,notes,now:()=>now,env:{},createAgent:()=>({label:'离线',
      async chat({messages,signal}){received=signal;assert.doesNotMatch(messages[1].content,/稀疏|我对Agent说|别人原话/);enter();return new Promise(r=>{release=r;});}})});
    mail.start('',modelChoice,null,include);await Promise.race([started,mail.done]);
    assert.ok(release);auth.login.uid='b00445566';assert.equal(mail.state().job,null);
    assert.ok(received.aborted);release({content:reply});await mail.done;
    auth.login.uid=me;assert.ok(!mail.state().letter);
  }
});
