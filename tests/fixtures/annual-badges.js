'use strict';
const { WelinkArchive } = require('../../core/company-assistant/archive');
function fixture(dir, now = Date.now()) {
  const settings = { ignoreKeywords: ['忽略'], ignoreConversations: [{ id: 'excluded' }] };
  const auth = { state: 'online', login: { ok: true, uid: 'user001' } };
  const service = { dir, settings: () => settings, auth: { status: () => auth }, now: () => now };
  const archive = service.archive = new WelinkArchive(service);
  const owner = archive.owner(), index = archive.loadIndex(owner);
  const names = ['云朵卷','薄荷熊','松果球','杏仁露','桃汽水','小纸船','泡芙猫','小麦穗','蓝莓塔','南瓜灯','星辰花'];
  let seq = 100;
  const append = (id, name, group, n, make) => {
    const conv = { id, name, group };
    const rows = Array.from({length:n}, (_,i) => {
      const mine = i % 2 !== 0;
      const yearStart = Date.UTC(new Date(now + 28800000).getUTCFullYear(), 0, 1) - 28800000;
      const span = Math.min(1800000, Math.floor((now - yearStart) / 1000));
      const at = now - Math.floor((n-i-1)/4)*span - ((n-i-1)%4)*Math.floor(span/10) - 1;
      return { id:String(++seq), at, a:mine ? owner : id, t: make(i), ct:'TEXT_MSG', ...(mine?{m:1}:{}) };
    });
    archive.append(owner,conv,rows);
    index.convs[id]={name,group,count:n,backfill:'done'};
  };
  names.forEach((name,i)=>append('peer'+i,name,false,[2486,2110,1784,1590,1342,1156,1008,930,876,728,560][i],j=>
    ['麻烦核对这份方案','目标是什么？','先看进度', (Math.floor(j/4)+i)%3 ? '我来整理，明天下午发给你' : '我来核对数据'][j%4]));
  append('group','项目群',true,3000,()=> '群聊');
  append('excluded','单独排除',false,3000,()=> '不应展示');
  append('ignored','忽略伙伴',false,3000,()=> '不应展示');
  append('private','其他伙伴',false,3000,()=> '绩效考评');
  archive.saveIndex(owner,index);
  return { service, archive, auth, settings, index, owner };
}
module.exports = { fixture };
