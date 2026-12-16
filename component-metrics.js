'use strict';

// Optional device telemetry for GET /api/system. The portal keeps only the
// most recent sample. The isolated worker has no network or Docker socket.
const { execFile, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { hostname } = require('node:os');
const { createInterface } = require('node:readline');
const { promisify } = require('node:util');
const run = promisify(execFile);
const FRESH_MS = 5000;
const GPU_FIELDS = 'index,name,power.draw,utilization.gpu,temperature.gpu,memory.used,memory.total,uuid';

function parseCards(csv) {
  const cards = [], seen = new Set();
  for (const line of csv.split('\n')) {
    const fields = line.split(',').map(s => s.trim());
    if (fields.length !== 8) continue;
    const [slot, name, , , , , , uuid] = fields;
    if (!/^\d{1,4}$/.test(slot) || +slot > 1023 || !/^[ -~]{1,96}$/.test(name) ||
        !/^GPU-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(uuid)) continue;
    // Preserve the v1 identity across driver enumeration changes. Never
    // forward the raw UUID, even to the parent process.
    const id = createHash('sha256').update(uuid.toLowerCase()).digest('hex').slice(0,16);
    if (seen.has(id)) continue;
    seen.add(id);
    function reading(i, low, high) {
      const n = Number(fields[i]);
      return fields[i] && Number.isFinite(n) && n >= low && n <= high ? n : null;
    }
    const total = reading(6,1,2**24), used = reading(5,0,total ?? 2**24);
    cards.push({id, index:+slot, name, watts:reading(2,0,100000), utilization:reading(3,0,100),
      temperature:reading(4,-50,200), used:used == null ? null : used * 1048576,
      total:total == null ? null : total * 1048576});
    if (cards.length === 64) break;
  }
  return cards.sort((a,b) => a.index - b.index);
}

function readPackages(root = '/host/sys/class/powercap') {
  const packages = new Map();
  let dirs;
  try { dirs = fs.readdirSync(root); } catch { return packages; }
  for (const dir of dirs) {
    // Only top-level package counters. Subdomains would double count.
    if (!/^intel-rapl:\d+$/.test(dir)) continue;
    const read = file => fs.readFileSync(root + '/' + dir + '/' + file,'utf8').trim();
    try {
      if (!/^package-\d+$/.test(read('name'))) continue;
      const energy = Number(read('energy_uj')), range = Number(read('max_energy_range_uj'));
      if (Number.isSafeInteger(energy) && Number.isSafeInteger(range) && range > 0 &&
          energy >= 0 && energy <= range) packages.set(dir, {energy,range});
    } catch { /* This host may not expose readable package counters. */ }
  }
  return packages;
}

function cpuWatts(previous, current, elapsedMs) {
  if (!previous || !current.size || current.size !== previous.size ||
      !(elapsedMs > 0 && elapsedMs < FRESH_MS)) return null;
  let microJoules = 0;
  for (const [id, {energy,range}] of current) {
    const before = previous.get(id);
    if (!before || before.range !== range) return null;
    const delta = energy - before.energy;
    microJoules += delta < 0 ? delta + range : delta;
  }
  return Math.round(microJoules / (elapsedMs * 100)) / 10;
}

function components(cpu, cards) {
  const watts = cards.map(c => c.watts).filter(Number.isFinite);
  return {cpuWatts:cpu, gpuWatts:watts.length ? Math.round(watts.reduce((a,b) => a+b, 0)*10)/10 : null, gpus:cards};
}

async function readCards() {
  const {stdout} = await run('nvidia-smi', ['--query-gpu=' + GPU_FIELDS, '--format=csv,noheader,nounits'],
    {timeout:1800, killSignal:'SIGKILL', maxBuffer:65536});
  return parseCards(stdout);
}

function sample(withGpu) {
  let last, at, busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const now = performance.now();
      const packages = readPackages();
      const cpu = cpuWatts(last, packages, now-at);
      last = packages;
      at = now;
      const cards = withGpu ? await readCards().catch(() => []) : [];
      process.stdout.write(JSON.stringify({t:Date.now(), ...components(cpu,cards)}) + '\n');
    } finally { busy = false; }
  }
  // The owning portal renews this lease. Even an abrupt portal/CLI exit
  // leaves no long-running device reader on the host.
  const watchdog = setTimeout(() => process.exit(0), 20000);
  process.stdin.on('data', () => watchdog.refresh());
  process.stdin.on('end', () => process.exit(0));
  tick();
  setInterval(tick, 1000);
}

function workerArgs(socket, image, withGpu) {
  return ['--host', 'unix://' + socket, 'run', '--rm', '--pull=never', '-i',
    '--label', 'io.service-portal.maintenance=true', '--label', 'io.service-portal.component-sampler=true',
    '--no-healthcheck', '--network=none', '--read-only', '--log-driver=none',
    '--user=0:0', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--mount', 'type=bind,source=/sys,target=/host/sys,readonly,bind-recursive=disabled',
    ...(withGpu ? ['--gpus', 'all', '--env', 'NVIDIA_DRIVER_CAPABILITIES=utility'] : []),
    '--entrypoint', 'node', image, '/app/component-metrics.js', ...(withGpu ? ['gpu'] : [])];
}

function start({socket, selfName, inspect, launch = spawn}) {
  let latest = null, child, timer, stopped = false;
  const retry = (gpu, ms) => {
    if (!stopped) timer = setTimeout(() => connect(gpu), ms);
  };
  async function connect(withGpu) {
    try {
      // Use the immutable running image, including on hosts with pinned tags.
      const {Image} = await inspect(selfName || hostname());
      if (!/^sha256:[a-f0-9]{64}$/.test(Image)) throw Error('missing image id');
      if (stopped) return;
      child = launch('docker', workerArgs(socket,Image,withGpu), {stdio:['pipe','pipe','ignore']});
    } catch {
      retry(withGpu, 5000);
      return;
    }
    const worker = child;
    let received = false, last = Date.now();
    worker.on('error', () => {}); // close follows startup failure
    worker.stdin.on('error', () => {}); // child may have exited during a heartbeat
    const rows = createInterface({input:worker.stdout});
    rows.on('line', line => {
      let data;
      try { data = JSON.parse(line); } catch { return; }
      if (!Number.isFinite(data?.t) || !Array.isArray(data.gpus) || Math.abs(Date.now()-data.t) > FRESH_MS) return;
      received = true;
      last = Date.now();
      latest = data;
    });
    const heartbeat = setInterval(() => {
      if (Date.now()-last > 15000) worker.kill('SIGKILL');
      else if (worker.stdin.writable) worker.stdin.write('\n');
    }, 3000);
    worker.once('close', () => {
      clearInterval(heartbeat);
      latest = null;
      // Hosts without a usable NVIDIA runtime still report CPU package watts.
      if (withGpu && !received) retry(false, 250);
      else retry(true, 5000);
    });
  }
  connect(true);
  return {
    current() {
      if (!latest || Math.abs(Date.now()-latest.t) > FRESH_MS) return components(null,[]);
      const {cpuWatts,gpuWatts,gpus} = latest;
      return {cpuWatts,gpuWatts,gpus};
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      child?.stdin.end();
    }
  };
}

if (require.main === module) sample(process.argv[2] === 'gpu');
module.exports = {parseCards, readPackages, cpuWatts, components, workerArgs, start};
