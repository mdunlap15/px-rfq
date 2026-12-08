// Railway egress cut (2026-12-08): gzip on res.json + capped /market-intel unknownSports.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const zlib = require('zlib');
const express = require('express');
const { jsonGzip, acceptsGzip } = require('../services/json-gzip');

function serve(app) {
  return new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
}
function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers }, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

const BIG = { rows: Array.from({ length: 2000 }, (_, i) => ({ i, team: 'Edmonton Oilers', line: 3.5 })) };

test('large JSON is gzipped when the client accepts it, and decodes to the same body', async () => {
  const mw = jsonGzip();
  const app = express(); app.use(mw); app.get('/big', (q, r) => r.json(BIG));
  const s = await serve(app);
  try {
    const res = await get(s.address().port, '/big', { 'accept-encoding': 'gzip, deflate, br' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers['content-encoding'], 'gzip');
    assert.match(res.headers['content-type'], /application\/json/);
    assert.match(res.headers.vary || '', /Accept-Encoding/i);
    const raw = JSON.stringify(BIG);
    assert.ok(res.body.length * 5 < raw.length, `gzip ${res.body.length} vs raw ${raw.length}`);
    assert.deepStrictEqual(JSON.parse(zlib.gunzipSync(res.body).toString()), BIG);
    assert.strictEqual(mw.stats.responses, 1);
  } finally { s.close(); }
});

test('no Accept-Encoding, small bodies and q=0 go out raw', async () => {
  const app = express(); app.use(jsonGzip());
  app.get('/big', (q, r) => r.json(BIG));
  app.get('/small', (q, r) => r.json({ ok: true }));
  const s = await serve(app);
  try {
    const port = s.address().port;
    const a = await get(port, '/big');
    assert.strictEqual(a.headers['content-encoding'], undefined);
    assert.deepStrictEqual(JSON.parse(a.body.toString()), BIG);
    const b = await get(port, '/small', { 'accept-encoding': 'gzip' });
    assert.strictEqual(b.headers['content-encoding'], undefined);
    assert.deepStrictEqual(JSON.parse(b.body.toString()), { ok: true });
    const c = await get(port, '/big', { 'accept-encoding': 'gzip;q=0' });
    assert.strictEqual(c.headers['content-encoding'], undefined);
  } finally { s.close(); }
});

test('ETag / 304 still works on gzipped JSON', async () => {
  const app = express(); app.use(jsonGzip()); app.get('/big', (q, r) => r.json(BIG));
  const s = await serve(app);
  try {
    const port = s.address().port;
    const a = await get(port, '/big', { 'accept-encoding': 'gzip' });
    assert.ok(a.headers.etag);
    const b = await get(port, '/big', { 'accept-encoding': 'gzip', 'if-none-match': a.headers.etag });
    assert.strictEqual(b.status, 304);
  } finally { s.close(); }
});

test('status codes survive, a second res.json is dropped, JSON_GZIP=0 disables', async () => {
  const app = express(); app.use(jsonGzip());
  app.get('/err', (q, r) => { r.status(503).json(BIG); r.json({ second: true }); });
  const s = await serve(app);
  try {
    const port = s.address().port;
    const a = await get(port, '/err', { 'accept-encoding': 'gzip' });
    assert.strictEqual(a.status, 503);
    assert.deepStrictEqual(JSON.parse(zlib.gunzipSync(a.body).toString()), BIG);
    process.env.JSON_GZIP = '0';
    const b = await get(port, '/err', { 'accept-encoding': 'gzip' });
    assert.strictEqual(b.headers['content-encoding'], undefined);
  } finally { delete process.env.JSON_GZIP; s.close(); }
});

test('acceptsGzip', () => {
  assert.ok(acceptsGzip({ headers: { 'accept-encoding': 'gzip, deflate' } }));
  assert.ok(!acceptsGzip({ headers: { 'accept-encoding': 'br' } }));
  assert.ok(!acceptsGzip({ headers: {} }));
});

test('/market-intel unknownSports: capped, highest count first, 2 snapshots each, stale pruned', () => {
  const ot = require('../services/order-tracker');
  const intel0 = ot.getMarketIntel(50);
  // Seed the live map through the public decline path is heavy; reach it via the wire view's source.
  const map = (() => {
    // recordDecline with unknownSports detail populates declineStats.unknownSports
    for (let i = 0; i < 700; i++) {
      for (let k = 0; k <= (i % 7); k++) {
        ot.recordDecline('unknown legs', { parlayId: 'p' + i + '_' + k, unknownSports: ['ev' + i + ' [unregistered market] line 1.5'] });
      }
    }
    return ot.getMarketIntel(50).declines.unknownSports;
  })();
  assert.ok(intel0);
  const keys = Object.keys(map);
  assert.ok(keys.length <= 500, `wire has ${keys.length} keys`);
  const counts = keys.map(k => map[k].count);
  for (let i = 1; i < counts.length; i++) assert.ok(counts[i - 1] >= counts[i], 'sorted by count desc');
  assert.ok(counts[0] >= 7);
  for (const k of keys) assert.ok((map[k].recentDeclines || []).length <= 2);
  // prune: everything is "now", so a 48h-ahead clock drops all of it
  const dropped = ot.pruneUnknownSports(Date.now() + 48 * 3600 * 1000);
  assert.ok(dropped >= 700, `dropped ${dropped}`);
  assert.strictEqual(Object.keys(ot.getMarketIntel(50).declines.unknownSports).length, 0);
});

test('sendJsonString (the /orders path): gzips a cached string once and reuses it', async () => {
  const { sendJsonString } = require('../services/json-gzip');
  const body = JSON.stringify(BIG);
  const entry = { at: Date.now(), body };
  const app = express();
  app.get('/orders', (q, r) => sendJsonString(q, r, entry.body, entry));
  const s = await serve(app);
  try {
    const port = s.address().port;
    const a = await get(port, '/orders', { 'accept-encoding': 'gzip' });
    assert.strictEqual(a.headers['content-encoding'], 'gzip');
    assert.match(a.headers['content-type'], /application\/json/);
    assert.deepStrictEqual(JSON.parse(zlib.gunzipSync(a.body).toString()), BIG);
    assert.ok(Buffer.isBuffer(entry.gz), 'compressed copy cached on the entry');
    const cached = entry.gz;
    const b = await get(port, '/orders', { 'accept-encoding': 'gzip' });
    assert.strictEqual(entry.gz, cached, 'not recompressed');
    assert.ok(b.body.equals(cached));
    const c = await get(port, '/orders');
    assert.strictEqual(c.headers['content-encoding'], undefined);
    assert.strictEqual(c.body.toString(), body);
  } finally { s.close(); }
});
