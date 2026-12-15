'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {cpuCounters,network,diskIO,memory,measured,latest,SCHEMA} = require('../system-metrics');

test('host CPU excludes duplicate guest time, accounts for IO wait and hotplug', () => {
  const a = cpuCounters('cpu  100 0 0 100 0 0 0 0 20 0\ncpu0 100 0 0 100 0 0 0 0 20 0');
  const b = cpuCounters('cpu  125 0 0 150 25 0 0 0 22 0\ncpu0 125 0 0 150 25 0 0 0 22 0\ncpu1 1 1 1 1 0');
  const point = measured({at:1000,cpu:a,net:[10,50],disk:[3,5]},
    {at:3000,cpu:b,net:[110,60],disk:[43,1]});
  assert.equal(point.cpu,25);
  assert.deepEqual(point.cores,{'0':25,'1':null});
  assert.deepEqual([point.rx,point.tx,point.diskRead,point.diskWrite],[50,5,20,null]);
});
test('only the LAN interface and whole disk counters contribute',()=>{
  const net='lo: 123 0 0 0 0 0 0 0 987\n eno1: 456 0 0 0 0 0 0 0 654\nveth1: 20';
  assert.deepEqual(network(net,'eno1'),[456,654]);
  assert.deepEqual(network(net,'lost'),[null,null]);
  assert.deepEqual(diskIO('8 0 sda 0 0 4 0 0 0 3\n8 1 sda1 0 0 4 0 0 0 3'),[2048,1536]);
  assert.deepEqual(memory('MemTotal: 100 kB\nMemAvailable: 40 kB\nSwapTotal: 8 kB\nSwapFree: 4 kB'),
    {total:102400,used:61440,swapTotal:8192,swapUsed:4096});
});
test('stale snapshots fail closed and estimates never become measured watts',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'portal-metrics-'));
  const file=path.join(dir,'sample');
  t.after(()=>{fs.unlinkSync(file);fs.rmdirSync(dir);});
  const write=age=>fs.writeFileSync(file,JSON.stringify({schema:SCHEMA,t:Date.now()-age}));
  const power={sources:[{kind:'baseline',w:40},{kind:'gpu',w:25},{kind:'cpu',w:null}]};
  write(0);
  assert.equal(latest(power,file).gpuWatts,25);
  assert.equal(latest(power,file).cpuWatts,null);
  assert.deepEqual(latest(power,file).gpus,[]);
  power.gpus=[{id:'1111111111111111',watts:10},{id:'2222222222222222',watts:15}];
  assert.deepEqual(latest(power,file).gpus,power.gpus);
  write(10000);
  assert.equal(latest(power,file),null);
});
