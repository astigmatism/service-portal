'use strict';

// The sampler runs as a separate, unprivileged process in the Linux host's
// network namespace. Only its latest aggregate sample crosses into the portal.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dgram = require('node:dgram');
const { performance } = require('node:perf_hooks');
const SCHEMA = 'service-portal.system.v1';
const GROUP = '239.255.74.72';
const PORT = 42836;
const file = '/run/portal-metrics/latest.json';
const read = p => fs.readFileSync(p, 'utf8').trim();
const number = x => Number.isFinite(x) ? x : null;

function cpuCounters(text) {
  const out = {};
  for (const row of text.split('\n')) {
    if (!/^cpu\d*\s/.test(row)) continue;
    const [name, ...fields] = row.trim().split(/\s+/);
    // guest and guest_nice are already counted in user and nice.
    const counters = fields.slice(0,8).map(Number);
    out[name] = [counters.reduce((a,b) => a+b, 0), counters[3]+counters[4]];
  }
  return out;
}

function cpuPercent(before, now) {
  if (!before || !now) return null;
  const ticks = now[0] - before[0], idle = now[1] - before[1];
  if (ticks <= 0 || idle < 0) return null;
  return number(Math.round(1000 * Math.max(0, Math.min(1, 1 - idle/ticks))) / 10);
}

function network(text, iface) {
  const line = text.split('\n').find(l => l.split(':')[0].trim() === iface);
  if (!line) return [null, null];
  const values = line.split(':')[1].trim().split(/\s+/);
  return [number(Number(values[0])), number(Number(values[8]))];
}

function diskIO(text) {
  let count = 0, rd = 0, wr = 0;
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (!/^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(f[2])) continue;
    count++;
    rd += Number(f[5]) * 512;
    wr += Number(f[9]) * 512;
  }
  return count ? [number(rd),number(wr)] : [null,null];
}

// Each configured filesystem is represented by one read-only bind mount.
// Only stat the mounted file. Never use the container's own filesystem.
function diskCapacity(mounts, stat = fs.statfsSync) {
  const disks = [];
  const prefix = '/run/portal-disks/';
  for (const line of mounts.split('\n')) {
    const target = line.split(' ',6)[4];
    if (!target?.startsWith(prefix)) continue;
    const id = target.slice(prefix.length);
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id) || disks.some(d => d.id === id)) continue;
    try {
      const {bsize,blocks,bfree,bavail} = stat(target);
      const total = bsize * blocks, used = bsize * (blocks - bfree), available = bsize * bavail;
      if (![total,used,available].every(Number.isSafeInteger) || total <= 0 ||
          used < 0 || available < 0 || used + available > total) continue;
      disks.push({id,total,used,available});
      if (disks.length === 32) break;
    } catch { /* Missing capacity must not interrupt other telemetry. */ }
  }
  return disks;
}

function memory(text) {
  const fields = Object.fromEntries(text.split('\n').map(row => {
    const [k,v] = row.split(/:\s+/);
    return [k, parseInt(v,10) * 1024];
  }));
  return {total:fields.MemTotal,used:fields.MemTotal - fields.MemAvailable,
    swapTotal:fields.SwapTotal,swapUsed:fields.SwapTotal-fields.SwapFree};
}

// A core number is only unique inside its socket. Keep the hwmon device
// together until its package label has been read, regardless of file order.
function indexCoreSensors(index, group) {
  const packages = group.filter(s => s.chip === 'coretemp' && /^Package id \d+$/.test(s.name));
  if (packages.length !== 1) return;
  const socket = packages[0].name.split(' ').pop();
  for (const sensor of group) {
    const core = /^Core (\d+)$/.exec(sensor.name);
    if (!core || sensor.chip !== 'coretemp') continue;
    const key = socket + '/' + core[1];
    index.set(key,index.has(key) ? null : sensor.c);
  }
}

function cpuDetails(text,cores,sensors) {
  const coreMHz = {}, coreTemperatures = {}, physical = new Set();
  let cpuModel, identified = 0;
  for (const block of text.split(/\n\s*\n/)) {
    const fields = {};
    for (const [,key,value] of block.matchAll(/^(processor|model name|cpu MHz|physical id|core id)[ \t]*:[ \t]*(.+)$/gm))
      fields[key] = value.trim();
    const id = fields.processor;
    if (!Object.hasOwn(cores,id)) continue;
    const model = fields['model name'];
    if (model && /^[ -~]+$/.test(model)) cpuModel ||= model.replace(/\s+/g,' ').slice(0,96);
    const mhz = Number(fields['cpu MHz']);
    if (mhz > 0 && mhz <= 100000) coreMHz[id] = Math.round(mhz);
    const socket = fields['physical id'], core = fields['core id'];
    if (!/^\d+$/.test(socket) || !/^\d+$/.test(core)) continue;
    const key = socket + '/' + core;
    physical.add(key);
    identified++;
    const temp = sensors.get(key);
    if (Number.isFinite(temp)) coreTemperatures[id] = temp;
  }
  const physicalCores = identified && identified === Object.keys(cores).length ? physical.size : null;
  return {cpuModel,physicalCores,coreMHz,coreTemperatures};
}

function temperatures(sensors) {
  const root = '/sys/class/hwmon';
  const values = [];
  if (!fs.existsSync(root)) return values;
  for (const dir of fs.readdirSync(root)) {
    try {
      const base = path.join(root,dir);
      const chip = read(path.join(base,'name'));
      if (!['coretemp','k10temp','zenpower','cpu_thermal','nvme','amdgpu'].includes(chip)) continue;
      const start = values.length;
      for (const f of fs.readdirSync(base).filter(s => /^temp\d+_input$/.test(s))) {
        if (values.length >= 128) break;
        const label = path.join(base, f.replace('_input','_label'));
        const name = fs.existsSync(label) ? read(label) : f.split('_')[0];
        const c = Number(read(path.join(base, f)))/1000;
        if (Number.isFinite(c) && c > -50 && c < 200) values.push({chip, name:name.slice(0,42), c});
      }
      if (chip === 'coretemp') indexCoreSensors(sensors,values.slice(start));
      if (values.length >= 128) return values;
    } catch { /* sensors are optional and may disappear */ }
  }
  return values;
}

function capture(iface) {
  return {at:performance.now(),cpu:cpuCounters(read('/proc/stat')),
    net:network(read('/proc/net/dev'),iface),disk:diskIO(read('/proc/diskstats'))};
}

function pairRate(a,b,dt) {
  return b.map((v,i) => v == null || a[i] == null || v < a[i] || dt <= 0 ?
    null : number(Math.round((v-a[i])/dt)));
}

function measured(previous,current) {
  const seconds = (current.at - previous.at)/1000;
  const [rx,tx] = pairRate(previous.net,current.net,seconds);
  const [diskRead,diskWrite] = pairRate(previous.disk,current.disk,seconds);
  const cores = {};
  for (const key of Object.keys(current.cpu)) {
    if (key !== 'cpu') cores[key.slice(3)] = cpuPercent(previous.cpu[key],current.cpu[key]);
  }
  return {cpu:cpuPercent(previous.cpu.cpu,current.cpu.cpu),cores,rx,tx,diskRead,diskWrite};
}

function selectInterface(ip) {
  for (const [name,addrs] of Object.entries(os.networkInterfaces())) {
    if (addrs.some(a => !a.internal && a.family === 'IPv4' && a.address === ip)) return name;
  }
  throw new Error('PORTAL_LAN_IP must be a local LAN address');
}

function run() {
  const host = process.env.PORTAL_MACHINE;
  const ip = process.env.PORTAL_LAN_IP;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,62}$/.test(host || '')) throw new Error('configure PORTAL_MACHINE');
  const iface = selectInterface(ip);
  const socket = dgram.createSocket('udp4');
  socket.on('error', () => console.warn('LAN announcement unavailable'));
  socket.bind(0,ip,()=>{
    socket.setMulticastInterface(ip);
    socket.setMulticastTTL(1);
    socket.setMulticastLoopback(true);
    const announce = () => socket.send(SCHEMA,PORT,GROUP);
    announce();
    setInterval(announce,5000);
  });
  let prev = capture(iface);
  setInterval(()=>{
    try {
      const now = capture(iface);
      if (now.at - prev.at > 5000) { prev = now; return; }
      const sensors = new Map();
      const sample = {schema:SCHEMA,host,ip,t:Date.now(),interfaces:[iface],
        ...measured(prev,now),...memory(read('/proc/meminfo')),
        load:read('/proc/loadavg').split(/\s+/).slice(0,3).map(Number),
        uptime:Math.floor(parseFloat(read('/proc/uptime'))),temperatures:temperatures(sensors)};
      try {
        Object.assign(sample,cpuDetails(read('/proc/cpuinfo'),sample.cores,sensors));
      } catch { /* CPU topology and clocks are optional. */ }
      try {
        sample.disks = diskCapacity(read('/proc/self/mountinfo'));
      } catch { /* No container filesystem fallback. */ }
      prev = now;
      fs.writeFileSync(file+'.new', JSON.stringify(sample), {mode:0o644});
      fs.renameSync(file+'.new',file);
    } catch { console.warn('system sample unavailable'); }
  },1000);
}

function latest(power, source=file) {
  const s = JSON.parse(read(source));
  if (s.schema !== SCHEMA || !Number.isFinite(s.t) || Math.abs(Date.now()-s.t)>5000) return null;
  const watts = kind => {
    const values = power.sources.filter(d=>d.kind===kind && Number.isFinite(d.w)).map(d=>d.w);
    return values.length ? Math.round(values.reduce((a,b)=>a+b,0)*10)/10 : null;
  };
  // Keep measured component watts distinct from the configured baseline.
  return {...s,cpuWatts:watts('rapl'),gpuWatts:watts('gpu'),gpus:power.gpus || []};
}

if (require.main === module) run();
module.exports = {cpuCounters,cpuDetails,indexCoreSensors,network,memory,diskIO,diskCapacity,measured,latest,SCHEMA};
