'use strict';
const assert = require('node:assert/strict');
const {test} = require('node:test');
const {createHash} = require('node:crypto');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {parseCards, readPackages, cpuWatts, components, workerArgs, start} = require('../component-metrics');
const uuid = 'GPU-AABBCCDD-1111-2222-3333-123456789ABC';
const row = '1, Example, 88.12, 0, 44, 8192, 16384, ' + uuid;
const sample = {t:Date.now(),...components(14.2,parseCards(row))};

test('v1 GPU identity and units survive index changes, duplicates and missing sensors', () => {
  const other = '0, Other, [N/A], 100, N/A, 8192, 4096, ' + uuid.replace('AA','00');
  const cards = parseCards([row,other,row,'malformed'].join('\n'));
  assert.deepEqual(cards.map(c => c.index), [0,1]);
  const id = createHash('sha256').update(uuid.toLowerCase()).digest('hex').slice(0,16);
  assert.deepEqual(cards[1], {id,index:1,name:'Example',watts:88.12,utilization:0,temperature:44,
    used:8*2**30,total:16*2**30});
  assert.equal(parseCards(row.replace(/^1,/, '3,'))[0].id, id);
  assert.equal(cards[0].watts, null);
  assert.equal(cards[0].used, null);
  assert.equal(cards[0].temperature, null);
  assert.equal(components(null,cards).gpuWatts,88.1);
  assert.equal(components(0,[cards[0]]).gpuWatts,null);
  assert.equal(JSON.stringify(cards).includes(uuid),false);
  assert.deepEqual(parseCards(row.replace(uuid,'not a uuid')),[]);
});

test('RAPL counts packages once, handles wrap, preserves zero and skips stale intervals', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'counters-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  function counter(zone,name,value) {
    const p=path.join(root,'intel-rapl:'+zone);
    fs.mkdirSync(p,{recursive:true});
    fs.writeFileSync(path.join(p,'name'),name);
    fs.writeFileSync(path.join(p,'energy_uj'),String(value));
    fs.writeFileSync(path.join(p,'max_energy_range_uj'),'100000000');
  }
  counter('0','package-0',90000000);
  counter('1','package-1',15000000);
  counter('1:0','core',23000000);
  counter('2','psys',35000000);
  const before=readPackages(root);
  assert.equal(before.size,2);
  counter('0','package-0',15000000);
  counter('1','package-1',40500000);
  const after=readPackages(root);
  assert.equal(cpuWatts(before,after,1000),50.5);
  assert.equal(cpuWatts(before,after,2000),25.3);
  assert.equal(cpuWatts(before,before,1000),0);
  assert.equal(cpuWatts(null,before,1000),null);
  assert.equal(cpuWatts(before,after,8000),null);
  assert.equal(cpuWatts(before,new Map(),1000),null);
});

test('worker uses the inspected image with no socket, network or logging', () => {
  const image='sha256:'+'a'.repeat(64);
  const args=workerArgs('/var/run/docker.sock',image,true);
  assert.ok(args.includes(image));
  assert.ok(args.includes('--gpus'));
  assert.ok(!workerArgs('/var/run/docker.sock',image,false).includes('--gpus'));
  for (const flag of ['--rm','--network=none','--log-driver=none','--cap-drop=ALL','--read-only']) {
    assert.ok(args.includes(flag));
  }
  assert.ok(!args.slice(args.indexOf('run')).join(' ').includes('docker.sock'));
});

test('only the fresh fields reach the API, independently of the base sample', async t => {
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
  const stream=start({socket:'local',selfName:'test',inspect:async name=>{
    assert.equal(name,'test');
    return {Image:'sha256:'+'b'.repeat(64)};
  },launch:()=>child});
  t.after(()=>{stream.stop();child.stdout.end();child.emit('close',0);});
  await new Promise(resolve=>setImmediate(resolve));
  const empty={cpuWatts:null,gpuWatts:null,gpus:[]};
  const send=sample=>child.stdout.write(JSON.stringify(sample)+'\n');
  assert.deepEqual(stream.current(),empty);
  send({...sample,t:Date.now()-10000});
  assert.deepEqual(stream.current(),empty);
  send({...sample,t:Date.now(),host:'ignore',total:1});
  assert.deepEqual(stream.current(),components(14.2,sample.gpus));
  child.emit('close',0);
  assert.deepEqual(stream.current(),empty);
});
