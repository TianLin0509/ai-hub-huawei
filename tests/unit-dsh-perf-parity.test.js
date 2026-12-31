'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {descendants, fakeModel, nativeModel, hubModel} = require('../scripts/dsh-perf-parity.cjs');

test('内存采样剔除早于当前父进程的旧子树', () => {
  const table = [
    {pid:5,ppid:3,born:35n}, {pid:4,ppid:2,born:21n},
    {pid:3,ppid:1,born:30n}, {pid:2,ppid:1,born:12n}, {pid:1,ppid:0,born:20n}
  ];
  assert.deepEqual(descendants(table,1).map(p=>p.pid),[5,3,1]);
  assert.throws(()=>descendants(table,99),/启动时间/);
});

test('回环服务独立记录接口和请求中的模型名', async t => {
  assert.notEqual(nativeModel,hubModel);
  const mock=await fakeModel();
  t.after(()=>mock.close());
  const response=await fetch(mock.url('hub')+'/chat/completions',{
    method:'POST',body:JSON.stringify({model:nativeModel})
  });
  await response.text();
  assert.deepEqual(mock.requests.map(({route,model})=>[route,model]),[['hub',nativeModel]]);
});
