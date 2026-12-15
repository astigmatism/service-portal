'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {cpuCounters,cpuDetails,indexCoreSensors,network,diskIO,diskCapacity,memory,measured,latest,SCHEMA} = require('../system-metrics');

test('capacity uses only named host mounts and separates reserved blocks from used space',()=>{
  const mounts = ['/', '/run/portal-disks/root','/run/portal-disks/root','/run/portal-disks/offline',
    '/run/portal-disks/data-2','/run/portal-disks/dir/sub','/run/portal-disks/bad'].map(target =>
      '23 27 8:1 /file ' + target + ' ro - ext4 /dev/sda1 rw').join('\n');
  const calls = [];
  const disks = diskCapacity(mounts,target=>{
    calls.push(target);
    if (target.endsWith('offline')) throw Error('unmounted');
    if (target.endsWith('bad')) return {bsize:4096,blocks:0,bfree:0,bavail:0};
    const free = target.endsWith('root') ? 40 : 0;
    return {bsize:4096,blocks:100,bfree:free,bavail:Math.max(0,free-5)};
  });
  assert.deepEqual(calls.map(p=>path.basename(p)),['root','offline','data-2','bad']);
  assert.deepEqual(disks,[{id:'root',total:409600,used:245760,available:143360},
    {id:'data-2',total:409600,used:409600,available:0}]);
  assert.deepEqual(diskCapacity(''),[]);
});

test('matches sparse core IDs, hyperthreads and repeated IDs on different sockets',()=>{
  const sensors = new Map();
  for (const socket of [1,0]) indexCoreSensors(sensors,[
    {chip:'coretemp',name:'Core 8',c:42+socket},
    {chip:'coretemp',name:'Package id '+socket,c:60}
  ]);
  const info = [0,1,2,3,4].map(i => 'processor\t: '+i+'\nmodel name : Test  CPU\ncpu MHz : '+ (1200.4+i)+
    '\nphysical id : '+i%2+'\ncore id : '+(i === 3 ? 12 : 8)).join('\n\n');
  assert.deepEqual(cpuDetails(info,{0:10,1:0,2:30,3:null},sensors),{
    cpuModel:'Test CPU',physicalCores:3,coreMHz:{0:1200,1:1201,2:1202,3:1203},
    coreTemperatures:{0:42,1:43,2:42}
  });
});

test('missing topology or ambiguous sensors do not fabricate temperatures or speeds',()=>{
  const sensors = new Map();
  const core = {chip:'coretemp',name:'Core 0',c:35};
  indexCoreSensors(sensors,[core]);
  assert.equal(sensors.size,0);
  indexCoreSensors(sensors,[core,core,{chip:'coretemp',name:'Package id 0',c:41}]);
  const info = 'processor: 0\nphysical id: 0\ncore id: 0\ncpu MHz: invalid\n\nprocessor: 1';
  const result = cpuDetails(info,{0:1,1:1},sensors);
  assert.equal(result.physicalCores,null);
  assert.deepEqual(result.coreTemperatures,{});
  assert.deepEqual(result.coreMHz,{});
});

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
