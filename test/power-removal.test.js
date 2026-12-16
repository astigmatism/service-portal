#!/usr/bin/env node
'use strict';
/*
 * Guard for the power-monitoring and cost-estimation deprecation.
 *
 *   node test/power-removal.test.js
 *
 * Power and cost are measured by a separate application and a TP-Link smart
 * meter, so the portal no longer samples the host for them. These checks fail
 * if any of it is reintroduced: the /api/power route, the power monitor
 * module, the panel and rate form in the page, or the power-derived fields
 * on GET /api/system.
 */
const assert = require('assert');
const test = require('node:test');
const child = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function call(port, method, p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('the power monitor module is gone and nothing requires it', () => {
  assert.ok(!fs.existsSync(path.join(ROOT, 'power-monitor.js')), 'power-monitor.js is removed');
  for (const name of ['server.js', 'system-metrics.js', 'wallpaper-images.js']) {
    assert.ok(!read(name).includes('power-monitor'), name + ' does not require the power monitor');
  }
  const dockerfile = read('Dockerfile');
  assert.ok(!dockerfile.includes('power-monitor.js'), 'the image no longer copies power-monitor.js');
});

test('no power route, sampler or rate config survives in the server', () => {
  const server = read('server.js');
  for (const gone of [
    "'/api/power'", 'createPowerMonitor', 'powerMonitor', 'POWER_SAMPLER',
    'POWER_FILE', 'POWER_STATE_FILE', 'POWER_RATE_DEFAULT', 'POWER_BASELINE_DEFAULT',
    'readPowerConfig', 'savePowerConfig', 'sanitizePowerConfig',
  ]) {
    assert.ok(!server.includes(gone), 'server.js no longer references ' + gone);
  }
});

test('the page carries no power panel, rate form or power fetch', () => {
  const html = read('index.html');
  for (const gone of [
    'id="powerPanel"', 'powerViewModel', "fetch('/api/power'", 'powerHist',
    'powerRateForm', 'compactWatts', 'compactMonthCost', 'compactPowerStatus',
    'Live power', 'Estimated cost', '--power-gpu', '--power-cpu', '--power-base',
    '.power-summary', '.compact-metrics',
  ]) {
    assert.ok(!html.includes(gone), 'index.html no longer contains ' + gone);
  }
  // The non-power compact status line and its rule must survive.
  assert.ok(html.includes('id="compactServiceStatus"'), 'the service status line stays');
  assert.ok(html.includes('#compactServiceStatus{'), 'its CSS rule stays');
});

test('/api/power is gone and /api/system reports no power-derived fields', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-power-removal-'));
  const port = await freePort();
  const proc = child.spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, DOCKER_SOCKET: path.join(dataDir, 'docker.sock') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });

  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try { if ((await call(port, 'GET', '/healthz')).status === 200) break; } catch { /* not up yet */ }
      await sleep(100);
    }
    assert.strictEqual((await call(port, 'GET', '/healthz')).status, 200, 'server is up');

    for (const method of ['GET', 'PUT', 'POST']) {
      const r = await call(port, method, '/api/power');
      assert.strictEqual(r.status, 404, method + ' /api/power → 404, got ' + r.status);
    }
    assert.strictEqual((await call(port, 'GET', '/api/power-rate')).status, 404, 'no rate sub-route');

    // Without the sampler volume the endpoint fails closed; either way it must
    // not expose a watts or per-card block.
    const system = await call(port, 'GET', '/api/system');
    assert.ok(system.status === 503 || system.status === 200, 'system endpoint answers, got ' + system.status);
    if (system.status === 200) {
      const sample = JSON.parse(system.body);
      for (const key of ['cpuWatts', 'gpuWatts', 'gpus']) {
        assert.ok(!(key in sample), '/api/system no longer reports ' + key);
      }
    }
    assert.ok(!/power monitor/.test(out), 'the server logs no power monitor activity');
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});