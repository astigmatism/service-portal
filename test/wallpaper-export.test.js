#!/usr/bin/env node
'use strict';
/*
 * The wallpaper export queue: the hand-off that lets the Service Portal "send"
 * a wallpaper to the DeepSeek Harness, whose appearance plugin polls for queued
 * items, imports them, and acks them.
 *
 *   node --test test/wallpaper-export.test.js
 *
 * Part one drives a real server.js over a throwaway DATA_DIR: queueing one
 * wallpaper or a whole slot, re-queue, ack, expiry (deleted wallpaper, age cap,
 * count cap), corrupt state, and request validation. Part two is a seam check:
 * the routes the page calls are the routes the server serves, and the queue's
 * retention caps stay bounded and documented.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const EXPORT_FILE = 'appearance-export.json';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-export-'));
// A 4×1 PNG: the queue stores ids only, but uploads go through the real
// wallpaper endpoint, so the bytes have to look like an image.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAABAQMAAADD8p2OAAAAA1BMVEX/' +
  'Pz8mqqqqAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==',
  'base64');

let serverProcess = null;
let serverReady = null;
let PORT = 0;

/* A port the OS just handed us: a fixed one makes a leftover server from an
   interrupted run answer the tests against somebody else's DATA_DIR. */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

function raw(method, pathname, body, payload) {
  return new Promise((resolve, reject) => {
    const buffer = payload !== undefined ? payload
      : (body === undefined ? null : Buffer.from(JSON.stringify(body)));
    const headers = buffer
      ? { 'Content-Type': payload !== undefined ? 'image/png' : 'application/json', 'Content-Length': buffer.length }
      : {};
    const req = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (err) { /* non-JSON answer */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (buffer) req.write(buffer);
    req.end();
  });
}

const get = (p) => raw('GET', p);
const post = (p, body) => raw('POST', p, body);

function startServer() {
  return freePort().then((port) => {
    PORT = port;
    return startServerOn(port);
  });
}

function startServerOn(port) {
  serverProcess = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...process.env, PORT: String(port), DATA_DIR, SELF_NAME: 'test', POWER_SAMPLER: 'off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  serverProcess.stdout.on('data', (d) => { out += d; });
  serverProcess.stderr.on('data', (d) => { out += d; });
  /* The server owns its own lifetime; its pipes must not be what keeps this
     test process alive after the last assertion. */
  serverProcess.unref();
  serverProcess.stdout.unref();
  serverProcess.stderr.unref();
  const deadline = Date.now() + 8000;
  const tick = () => raw('GET', '/healthz').then((res) => {
    if (res.status === 200) return undefined;
    if (Date.now() > deadline) throw new Error('server did not start: ' + out);
    return new Promise((r) => setTimeout(r, 100)).then(tick);
  }, () => {
    if (Date.now() > deadline) throw new Error('server did not start: ' + out);
    return new Promise((r) => setTimeout(r, 100)).then(tick);
  });
  return tick();
}

function server() {
  if (!serverReady) serverReady = startServer();
  return serverReady;
}

process.on('exit', () => {
  if (serverProcess) serverProcess.kill('SIGKILL');
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

async function makeSlot(name) {
  await server();
  const created = await post('/api/appearance/slots');
  assert.equal(created.status, 200);
  if (name) await raw('PUT', '/api/appearance/slots/' + created.json.slot.id, { name });
  return created.json.slot.id;
}

async function upload(slotId) {
  const res = await raw('POST', '/api/appearance/slots/' + slotId + '/wallpapers', undefined, PNG);
  assert.equal(res.status, 200, 'upload accepted: ' + res.text);
  return res.json.wallpaper.id;
}

const queueFile = () => path.join(DATA_DIR, EXPORT_FILE);
/* A queue that has never been written is empty, not an error. */
const readFile = () => (fs.existsSync(queueFile())
  ? JSON.parse(fs.readFileSync(queueFile(), 'utf8'))
  : []);
const resetQueue = async () => {
  await server();
  const cleared = await raw('DELETE', '/api/appearance/export');
  assert.equal(cleared.status, 200);
};

test('a queued wallpaper comes back enriched with its live slot and metadata', async () => {
  const slotId = await makeSlot('Ultrawide');
  const id = await upload(slotId);
  await resetQueue();

  const queued = await post('/api/appearance/export', { id });
  assert.equal(queued.status, 200);
  assert.equal(queued.json.ok, true);
  assert.equal(queued.json.accepted, 1);
  assert.equal(queued.json.queued.length, 1, 'a mutation answers with the resulting queue');
  const entry = queued.json.queued[0];
  assert.equal(entry.id, id);
  assert.equal(entry.slotId, slotId);
  assert.equal(entry.slotName, 'Ultrawide', 'the slot name rides along for the picker');
  assert.equal(entry.position, 0);
  assert.equal(entry.type, 'image/png');
  assert.equal(typeof entry.imageDark, 'boolean', 'darkness is carried for text contrast');
  assert.ok(Number.isFinite(entry.queuedAt));

  const again = await get('/api/appearance/export');
  assert.deepEqual(again.json.queued.map((e) => e.id), [id]);
  assert.deepEqual(readFile(), [{ id, queuedAt: entry.queuedAt }], 'only the id and its time are stored');
});

test('a re-send moves the wallpaper to the back instead of duplicating it', async () => {
  const slotA = await makeSlot();
  const slotB = await makeSlot();
  const a1 = await upload(slotA);
  const a2 = await upload(slotA);
  const b1 = await upload(slotB);
  await resetQueue();

  await post('/api/appearance/export', { id: a1 });
  await post('/api/appearance/export', { id: a2 });
  await post('/api/appearance/export', { id: b1 });
  const third = await post('/api/appearance/export', { id: a1 });
  assert.equal(third.json.queued.length, 3, 'a1 is queued exactly once');
  assert.deepEqual(third.json.queued.map((e) => e.id), [a2, b1, a1],
    'oldest first: the re-send starts waiting again at the back');

  const whole = await post('/api/appearance/export', { slotId: slotA });
  assert.equal(whole.json.accepted, 2, 'a slot send counts both wallpapers');
  assert.deepEqual(whole.json.queued.map((e) => e.id), [b1, a1, a2],
    'a slot send keeps slot order, so the Harness imports top to bottom');
});

test('an empty slot and a whole-slot send report what happened', async () => {
  const empty = await makeSlot();
  await resetQueue();
  const send = await post('/api/appearance/export', { slotId: empty });
  assert.equal(send.status, 400);
  assert.equal(send.json.error, 'this slot has no wallpapers');
});

test('a queued wallpaper that is deleted disappears from the queue', async () => {
  const slotId = await makeSlot();
  const doomed = await upload(slotId);
  const keeper = await upload(slotId);
  await resetQueue();
  await post('/api/appearance/export', { id: doomed });
  await post('/api/appearance/export', { id: keeper });

  assert.equal((await raw('DELETE', '/api/appearance/wallpapers/' + doomed)).status, 200);

  const after = await get('/api/appearance/export');
  assert.deepEqual(after.json.queued.map((e) => e.id), [keeper], 'the orphan entry is gone');
  assert.deepEqual(readFile().map((e) => e.id), [keeper], 'and it was pruned from disk, not just the read');
});

test('ack drops delivered entries and is idempotent', async () => {
  const slotId = await makeSlot();
  const id = await upload(slotId);
  await resetQueue();
  await post('/api/appearance/export', { id });

  const ack = await post('/api/appearance/export/ack', { ids: [id] });
  assert.equal(ack.status, 200);
  assert.equal(ack.json.removed, 1);
  assert.deepEqual(ack.json.queued, []);
  assert.deepEqual(readFile(), []);

  const again = await post('/api/appearance/export/ack', { ids: [id] });
  assert.equal(again.json.ok, true, 'a double ack (two Harness browsers) is not an error');
  assert.equal(again.json.removed, 0);
  assert.equal((await post('/api/appearance/export/ack', { ids: [] })).status, 200);
});

test('entries expire by age, keeping the newest', async () => {
  const slotId = await makeSlot();
  const ids = [];
  for (let i = 0; i < 4; i += 1) ids.push(await upload(slotId));
  await resetQueue();

  const now = Date.now();
  const aged = (id, minutes) => ({ id, queuedAt: now - minutes * 60000 });
  fs.writeFileSync(queueFile(), JSON.stringify([
    aged(ids[0], 8 * 24 * 60), // past the 7-day cap
    aged(ids[1], 7 * 24 * 60 - 60),
    aged(ids[2], 5),
    aged(ids[3], 1),
  ]));

  const after = await get('/api/appearance/export');
  assert.deepEqual(after.json.queued.map((e) => e.id), [ids[1], ids[2], ids[3]],
    'the 8-day entry expired; the rest are oldest first');
  assert.deepEqual(readFile().map((e) => e.id).sort(), [ids[1], ids[2], ids[3]].sort());
});

test('the queue is capped, and the oldest sends give way', async () => {
  const slotId = await makeSlot();
  const ids = [];
  for (let i = 0; i < 30; i += 1) ids.push(await upload(slotId));
  await resetQueue();

  const sent = await post('/api/appearance/export', { slotId });
  assert.equal(sent.json.accepted, 30);
  const kept = readFile();
  assert.ok(kept.length <= 25, 'the stored queue respects the cap, got ' + kept.length);
  const listed = (await get('/api/appearance/export')).json.queued.map((e) => e.id);
  assert.deepEqual(listed, ids.slice(ids.length - kept.length),
    'what survives is the newest tail of the slot, in slot order');
});

test('a corrupt queue file reads empty and heals on the next write', async () => {
  const slotId = await makeSlot();
  const id = await upload(slotId);
  await server();
  fs.writeFileSync(queueFile(), '{ this is not the queue');
  const empty = await get('/api/appearance/export');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.queued, []);
  await post('/api/appearance/export', { id });
  assert.deepEqual(readFile().map((e) => e.id), [id], 'the rewrite is valid JSON again');
});

test('requests are validated before anything is queued', async () => {
  await resetQueue();
  const missing = await post('/api/appearance/export', { id: '00000000-0000-4000-8000-000000000000' });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error, 'no such wallpaper');

  assert.equal((await post('/api/appearance/export', { id: '../../etc/passwd' })).status, 400);

  const badSlot = await post('/api/appearance/export', { slotId: 'nope' });
  assert.equal(badSlot.status, 400);
  assert.equal(badSlot.json.error, 'no such slot');

  const nothing = await post('/api/appearance/export', {});
  assert.equal(nothing.status, 400);
  assert.equal(nothing.json.error, 'id or slotId required');

  assert.equal((await raw('POST', '/api/appearance/export')).status, 400, 'an empty body is not a request');
  assert.equal((await raw('PUT', '/api/appearance/export', { id: 'x' })).status, 405);
  assert.equal((await get('/api/appearance/export/ack')).status, 405);
  assert.deepEqual((await get('/api/appearance/export')).json.queued, [], 'nothing was queued');
});

test('the page calls exactly the routes the server serves', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const serverSource = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(html, /const EXPORT_URL = '\/api\/appearance\/export';/);
  assert.match(html, /postExport\(\{ id \}\)/);
  assert.match(html, /postExport\(\{ slotId: slot\.id \}\)/);
  for (const served of ['/api/appearance/export', '/api/appearance/export/ack']) {
    assert.ok(serverSource.includes("pathname === '" + served + "'"),
      'server.js must serve the route the page calls: ' + served);
  }
  /* The queue is bounded by construction; if a cap moves, the README moves. */
  const [, entries] = /const EXPORT_MAX_ENTRIES = (\d+);/.exec(serverSource);
  const [, days] = /const EXPORT_MAX_AGE_MS = (\d+) \* 24 \* 60 \* 60 \* 1000;/.exec(serverSource);
  assert.ok(Number(entries) > 0 && Number(entries) <= 100, 'a bounded queue, not an inbox');
  assert.ok(Number(days) > 0 && Number(days) <= 30, 'queue entries expire by age');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('appearance-export.json'), 'README documents the queue file');
});
