#!/usr/bin/env node
'use strict';
/*
 * Power monitor host sampler, against a fake docker API (no GPU host or RAPL
 * counter needed). Covers:
 *   - a GPU + RAPL host: CPU watts from two counter readings, GPU watts, and
 *     the hardened sampler container spec (root, no network, read-only,
 *     capabilities dropped, host /sys read-only, all GPUs requested);
 *   - a host with neither (a VM): the GPU request is refused, the sampler
 *     reports nothing, so it is removed and CPU/GPU rows carry their notes;
 *   - every host always reports CPU, GPU and baseline rows;
 *   - the month-to-date accumulator: it is seeded from the monitored average
 *     when a state file predates it, keeps counting within a month, is
 *     dropped when the month rolls over, and is persisted with the state.
 *
 *   node test/power-monitor.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPowerMonitor, parseSamplerBlocks, SAMPLER_SCRIPT } = require('../power-monitor');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeDocker({ gpuRefused, blocks }) {
  const calls = [];
  const specs = [];
  let clock = 1000; // host uptime the fake sampler stamps
  let served = 0;
  const live = new Set();
  const dockerJson = async (method, pathname, body) => {
    calls.push({ method, pathname });
    if (method === 'GET' && pathname === '/containers/portal/json') return { Config: { Image: 'portal:test' } };
    if (method === 'GET' && pathname.startsWith('/containers/json?all=1&filters=')) return [];
    if (method === 'POST' && pathname.startsWith('/containers/create?name=')) {
      body = { ...body, name: decodeURIComponent(pathname.split('=')[1]) };
      specs.push(body);
      if (gpuRefused && body.HostConfig.DeviceRequests.length) {
        const err = new Error('could not select device driver "nvidia" with capabilities: [[gpu]]');
        err.statusCode = 400;
        throw err;
      }
      const id = 'sampler' + specs.length;
      live.add(id);
      return { Id: id };
    }
    if (method === 'POST' && /^\/containers\/sampler\d+\/start$/.test(pathname)) return {};
    if (method === 'DELETE') { live.delete(pathname.split('/')[2].split('?')[0]); return {}; }
    throw new Error('unexpected docker call ' + method + ' ' + pathname);
  };
  const dockerLogs = async (pathname) => {
    const id = pathname.split('/')[2];
    if (!live.has(id)) { const err = new Error('no such container'); err.statusCode = 404; throw err; }
    // Each read reveals one more block, stamped 5 s after the previous one.
    const shown = blocks.slice(0, Math.min(blocks.length, ++served));
    clock = 1000 + Math.max(0, shown.length - 1) * 5;
    return shown.map((b, i) => 'S ' + (1000 + i * 5).toFixed(2) + '\n' + b + 'E\n').join('');
  };
  return { calls, specs, live, dockerJson, dockerLogs, uptime: () => clock + 0.5 };
}

function monitorFor(fake, dir, extra) {
  return createPowerMonitor({
    stateFile: path.join(dir, 'power-state.json'),
    baselineW: 50,
    selfName: 'portal',
    tickMs: 60,
    dockerJson: fake.dockerJson,
    dockerLogs: fake.dockerLogs,
    uptime: fake.uptime,
    ...extra,
  });
}

async function waitFor(fn, what) {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await sleep(30);
  }
  throw new Error('timed out waiting for ' + what);
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'power-monitor-test-'));
  try {
    /* ---- block parsing (multiplex residue, partial trailing block) ---- */
    const parsed = parseSamplerBlocks(
      '\u0001\u0000S 10.00\nR intel-rapl:0 5000000 262143328850 package-0\nG 0, NVIDIA GeForce RTX 5080, 247.68\nE\n' +
      'S 15.00\nR intel-rapl:0 6000000 262143328850 package-0\n'); // still being written
    assert.strictEqual(parsed.length, 1, 'only complete blocks count');
    assert.deepStrictEqual(parsed[0].rapl, [{ id: 'intel-rapl:0', uj: 5000000, range: 262143328850, name: 'package-0' }]);
    assert.deepStrictEqual(parsed[0].gpus, [{ index: 0, name: 'NVIDIA GeForce RTX 5080', watts: 247.68 }]);
    assert.ok(/intel-rapl:\*:\*\) continue/.test(SAMPLER_SCRIPT), 'sampler reads package zones only');

    /* ---- GPU + RAPL host ---- */
    const gpuHost = fakeDocker({
      blocks: [
        'R intel-rapl:0 100000000 262143328850 package-0\nG 0, NVIDIA GeForce RTX 5080, 247.68\n',
        'R intel-rapl:0 400000000 262143328850 package-0\nG 0, NVIDIA GeForce RTX 5080, 250.00\n', // +300 J in 5 s
        'R intel-rapl:0 700000000 262143328850 package-0\nG 0, NVIDIA GeForce RTX 5080, 250.00\n',
      ],
    });
    const m1 = monitorFor(gpuHost, dir);
    m1.start();
    await waitFor(() => m1.snapshot().cpuAvailable && m1.snapshot().gpuAvailable, 'CPU and GPU readings');
    const s1 = m1.snapshot();
    await m1.stop();

    const spec = gpuHost.specs[0];
    assert.strictEqual(spec.Image, 'portal:test', 'the sampler runs in the portal\'s own image');
    assert.strictEqual(spec.User, '0:0', 'root inside the sampler (the RAPL counter is root-only)');
    assert.deepStrictEqual(spec.Entrypoint.slice(0, 2), ['sh', '-c']);
    assert.ok(spec.Env.includes('GPU=1'));
    assert.strictEqual(spec.Labels['io.service-portal.maintenance'], 'true', 'hidden from the service list');
    assert.strictEqual(spec.Labels['io.service-portal.power-sampler'], 'portal');
    assert.strictEqual(spec.NetworkDisabled, true);
    assert.deepStrictEqual(spec.Healthcheck, { Test: ['NONE'] }, 'the portal healthcheck is not inherited');
    assert.match(spec.name, /^portal-power-sampler-[a-z0-9]+$/, 'recognisable container name');
    const hc = spec.HostConfig;
    assert.deepStrictEqual(hc.Binds, ['/sys:/host/sys:ro'], 'only the host /sys, read-only');
    assert.strictEqual(hc.NetworkMode, 'none');
    assert.strictEqual(hc.ReadonlyRootfs, true);
    assert.deepStrictEqual(hc.CapDrop, ['ALL']);
    assert.deepStrictEqual(hc.SecurityOpt, ['no-new-privileges:true']);
    assert.strictEqual(hc.AutoRemove, true);
    assert.deepStrictEqual(hc.DeviceRequests, [{ Driver: 'nvidia', Count: -1, Capabilities: [['gpu']] }],
      'all GPUs (Count -1, as `--gpus all`)');
    assert.strictEqual(gpuHost.specs.length, 1, 'one long-lived sampler, not a container per tick');

    assert.deepStrictEqual(s1.sources.map((s) => s.kind), ['rapl', 'gpu', 'baseline']);
    assert.strictEqual(s1.sources[0].name, 'CPU (package-0)');
    assert.strictEqual(s1.sources[0].w, 60, '300 J over 5 s = 60 W');
    assert.strictEqual(s1.sources[1].name, 'NVIDIA GeForce RTX 5080');
    assert.strictEqual(s1.sources[1].w, 250);
    assert.strictEqual(s1.sources[2].w, 50);
    assert.ok(gpuHost.calls.some((c) => c.method === 'DELETE' && c.pathname.startsWith('/containers/sampler1')),
      'the sampler is removed when the monitor stops');

    const firstUuid = 'GPU-11111111-2222-3333-4444-555555555555';
    const secondUuid = 'GPU-66666666-7777-8888-9999-aaaaaaaaaaaa';
    const block = 'G 1, NVIDIA B, N/A, 0, 39, 5, 8192, ' + secondUuid + '\n' +
      'G 0, NVIDIA A, 218.51, 93, 67.50, 13512, 16303, ' + firstUuid + '\n';
    const detail = fakeDocker({blocks:[block]});
    let age = 0;
    const live = monitorFor(detail, path.join(dir,'gpu'), {liveGpu:true, uptime:()=>detail.uptime()+age});
    live.start();
    await waitFor(()=>live.snapshot().gpus.length === 2,'two live GPUs');
    const cards = live.snapshot().gpus;
    assert.ok(detail.specs[0].Env.includes('PERIOD=1'));
    assert.ok(detail.specs[0].Env.includes('DETAIL=1'));
    assert.strictEqual(cards[0].used,13512 * 1048576);
    assert.strictEqual(cards[0].total,16303 * 1048576);
    assert.strictEqual(cards[0].temperature,67.5);
    assert.strictEqual(cards[0].utilization,93);
    assert.strictEqual(cards[0].watts,218.51);
    assert.strictEqual(cards[1].watts,null);
    assert.strictEqual(cards[1].utilization,0);
    assert.notStrictEqual(cards[0].id,cards[1].id);
    assert.ok(!JSON.stringify(cards).includes(firstUuid));
    const reordered = parseSamplerBlocks('S 10\n'+block.replace('G 0,','G 2,')+'E\n');
    assert.strictEqual(reordered[0].gpus[1].id,cards[0].id);
    age = 6;
    assert.deepStrictEqual(live.snapshot().gpus,[]);
    await live.stop();

    // At boot the Docker API may not yet be able to inspect the portal.
    // A deployment with a pinned image need not have a :latest tag at all.
    const boot = fakeDocker({ blocks: [block] });
    const image = 'sha256:' + 'a'.repeat(64);
    let lookups = 0;
    const restarted = monitorFor(boot, path.join(dir,'recovery'), {
      liveGpu: true,
      inspectRetryMs: 50,
      dockerJson: async (method, pathname, ...rest) => {
        if (method === 'GET' && pathname === '/containers/portal/json') {
          lookups++;
          if (lookups === 1) throw new Error('docker API timed out');
          if (lookups === 2) return {};
          return { Image: image, Config: { Image: 'portal:previous-tag' } };
        }
        return boot.dockerJson(method, pathname, ...rest);
      },
    });
    restarted.start();
    try {
      await waitFor(() => restarted.snapshot().gpus.length === 2, 'automatic recovery after a failed self-inspect');
      assert.deepStrictEqual(boot.specs.map(spec => spec.Image), [image],
        'only launch the sampler from the running release, never a guessed image');
      assert.strictEqual(lookups, 3);
      assert.strictEqual(restarted.snapshot().gpus[0].id, cards[0].id);
    } finally {
      await restarted.stop();
    }

    /* ---- host with no RAPL and no NVIDIA toolkit (a VM) ---- */
    fs.rmSync(path.join(dir, 'power-state.json'), { force: true });
    const vm = fakeDocker({ gpuRefused: true, blocks: [''] });
    const m2 = monitorFor(vm, dir);
    m2.start();
    await waitFor(() => vm.calls.some((c) => c.method === 'DELETE'), 'the idle sampler to be removed');
    const s2 = m2.snapshot();
    await m2.stop();
    assert.strictEqual(vm.specs.length, 2, 'GPU request refused, then a CPU-only sampler');
    assert.ok(vm.specs[1].Env.includes('GPU=0'));
    assert.deepStrictEqual(vm.specs[1].HostConfig.DeviceRequests, []);
    assert.deepStrictEqual(s2.sources.map((s) => [s.kind, s.name, s.w, s.note]), [
      ['cpu', 'CPU', null, 'not measurable on this host'],
      ['gpu', 'GPU', null, 'none detected on this host'],
      ['baseline', 'Baseline (board, RAM, fans — estimate)', 50, null],
    ], 'all three rows, with notes for what the host cannot measure');
    assert.strictEqual(s2.cpuAvailable, false);
    assert.strictEqual(s2.gpuAvailable, false);
    assert.strictEqual(vm.live.size, 0, 'no sampler left running on a host with nothing to measure');

    /* ---- sampler off: still three rows ---- */
    const m3 = monitorFor(fakeDocker({ blocks: [] }), dir, { sampler: false });
    m3.start();
    await sleep(100);
    const s3 = m3.snapshot();
    await m3.stop();
    assert.deepStrictEqual(s3.sources.map((s) => s.kind), ['cpu', 'gpu', 'baseline']);

    /* ---- month-to-date accumulator ----
       The second accumulator tracks the energy of the current month and
       resets on the 1st, so the portal can report spend month to month. */
    const monthDir = fs.mkdtempSync(path.join(dir, 'month-'));
    const now = Date.now();
    const monthStart = new Date(new Date(now).getFullYear(), new Date(now).getMonth(), 1).getTime();
    const installedAtMs = now - 40 * 86400000;
    const lifetimeJ = 232096126; // ~64 kWh, as recorded on the real deployment
    const runMonth = async (fields) => {
      fs.writeFileSync(path.join(monthDir, 'power-state.json'), JSON.stringify({
        version: 1, installed_at_ms: installedAtMs, last_tick_ms: null,
        lifetime_j: lifetimeJ, rapl: {}, ...fields,
      }));
      const m = monitorFor(fakeDocker({ blocks: [] }), monthDir, { sampler: false });
      m.start();
      await sleep(80);
      const snap = m.snapshot();
      await m.stop();
      return snap;
    };

    // A state file written before month tracking: the elapsed part of the
    // current month is backfilled from the monitored average, never zero.
    const backfilled = await runMonth({});
    assert.strictEqual(backfilled.month.sinceMs, monthStart, 'the month starts on the 1st');
    const elapsed = now - monthStart, total = now - installedAtMs;
    assert.ok(backfilled.month.j > 0, 'a mid-month upgrade does not open the figure at zero');
    assert.ok(backfilled.month.j <= backfilled.lifetime.j, 'the month never exceeds the lifetime total');
    assert.ok(Math.abs(backfilled.month.j - lifetimeJ * elapsed / total) < lifetimeJ * 0.02,
      'the backfill is the lifetime average over the elapsed part of the month');
    const saved = JSON.parse(fs.readFileSync(path.join(monthDir, 'power-state.json'), 'utf8'));
    assert.strictEqual(saved.month_start_ms, monthStart);
    assert.ok(saved.month_j > 0, 'the month accumulator is persisted like the lifetime one');

    // An accumulator already tracking this month keeps counting.
    const counting = await runMonth({ month_start_ms: monthStart, month_j: 3.6e6 });
    assert.ok(counting.month.j >= 3.6e6 && counting.month.j < 3.6e6 + 1e5, 'a live month keeps accumulating');

    // A month that has rolled over never carries its old total forward: the
    // new month is seeded from the average, exactly like one never tracked.
    const rolled = await runMonth({ month_start_ms: monthStart - 40 * 86400000, month_j: 5e7 });
    assert.strictEqual(rolled.month.sinceMs, monthStart);
    assert.ok(Math.abs(rolled.month.j - backfilled.month.j) < backfilled.month.j * 0.02 + 1e3,
      'the stale month total is dropped, not stacked onto the new month');

    // Monitoring that began inside the current month: the month *is* the lifetime.
    const freshDir = fs.mkdtempSync(path.join(dir, 'fresh-'));
    fs.writeFileSync(path.join(freshDir, 'power-state.json'), JSON.stringify({
      version: 1, installed_at_ms: Math.max(monthStart, now - 3600000), last_tick_ms: null,
      lifetime_j: lifetimeJ, rapl: {},
    }));
    const fresh = monitorFor(fakeDocker({ blocks: [] }), freshDir, { sampler: false });
    fresh.start();
    await sleep(80);
    const sFresh = fresh.snapshot();
    await fresh.stop();
    assert.ok(Math.abs(sFresh.month.j - sFresh.lifetime.j) < 1, 'a month that began with monitoring equals the lifetime total');

    console.log('power-monitor host sampler: ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((err) => { console.error(err); process.exit(1); });
