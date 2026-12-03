'use strict';

// Unfilled-quote retention (2026-12-03).
//
// Every submitted quote sat in order-tracker's `orders` map forever: 132K after
// 56h of uptime, and the per-RFQ exposure scans (buildOpenLegRiskMap,
// _rebuildStackIndex, getStats) walk the whole map, so the trader's CPU grew
// with uptime until it saturated (loop lag p50 2-7s, /status timing out —
// dashboard "Disconnected"). evictStaleQuotes drops unfilled quotes older than
// QUOTE_MEMORY_MAX_AGE_MIN (default 60) and must never touch anything that
// carries risk, P&L or the boot display history.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');

const ot = require('../services/order-tracker');

const MIN = 60 * 1000;
const NOW = Date.parse('2026-12-03T18:00:00Z');

function quote(id, ageMin, opts = {}) {
  const o = ot.recordQuote(id, [{ lineId: 'L-' + id, selection: 'home' }], 150, 100, 0.4,
    opts.meta || { creatorId: opts.creatorId || null });
  o.quotedAt = new Date(NOW - ageMin * MIN).toISOString();
  return o;
}

beforeEach(() => { delete process.env.QUOTE_MEMORY_MAX_AGE_MIN; });

test('an unfilled quote older than the window is dropped; a recent one stays', () => {
  quote('ev-old', 61);
  quote('ev-new', 59);
  const n = ot.evictStaleQuotes(NOW);
  assert.ok(n >= 1);
  assert.strictEqual(ot.findByParlayId('ev-old'), null);
  assert.ok(ot.findByParlayId('ev-new'));
});

test('a confirmed order is never evicted, however old', () => {
  quote('ev-conf', 600);
  ot.recordConfirmation('ev-conf', 'uuid-ev-conf', 150, 100);
  ot.findByParlayId('ev-conf').quotedAt = new Date(NOW - 600 * MIN).toISOString();
  ot.evictStaleQuotes(NOW);
  const o = ot.findByParlayId('ev-conf');
  assert.ok(o);
  assert.strictEqual(o.status, 'confirmed');
});

test('a rejected order is never evicted (it is not an unfilled quote)', () => {
  quote('ev-rej', 600);
  ot.recordRejection('ev-rej', 'test');
  ot.evictStaleQuotes(NOW);
  assert.ok(ot.findByParlayId('ev-rej'));
});

test('a quoted row carrying an orderUuid or confirmedAt is kept', () => {
  const a = quote('ev-uuid', 600);
  a.orderUuid = 'uuid-ev-uuid';
  const b = quote('ev-cat', 600);
  b.confirmedAt = new Date(NOW - 599 * MIN).toISOString();
  ot.evictStaleQuotes(NOW);
  assert.ok(ot.findByParlayId('ev-uuid'));
  assert.ok(ot.findByParlayId('ev-cat'));
});

test('boot-hydrated display quotes (meta.hydratedQuote) are kept', () => {
  quote('ev-hyd', 6000, { meta: { hydratedQuote: true } });
  ot.evictStaleQuotes(NOW);
  assert.ok(ot.findByParlayId('ev-hyd'));
});

test('an unparseable quotedAt is kept (never evict on a guess)', () => {
  const o = quote('ev-nodate', 0);
  o.quotedAt = null;
  ot.evictStaleQuotes(NOW);
  assert.ok(ot.findByParlayId('ev-nodate'));
});

test('QUOTE_MEMORY_MAX_AGE_MIN sets the window; 0 keeps everything', () => {
  process.env.QUOTE_MEMORY_MAX_AGE_MIN = '45';
  quote('ev-w46', 46);
  quote('ev-w44', 44);
  ot.evictStaleQuotes(NOW);
  assert.strictEqual(ot.findByParlayId('ev-w46'), null);
  assert.ok(ot.findByParlayId('ev-w44'));

  process.env.QUOTE_MEMORY_MAX_AGE_MIN = '0';
  quote('ev-keep', 100000);
  assert.strictEqual(ot.evictStaleQuotes(NOW), 0);
  assert.ok(ot.findByParlayId('ev-keep'));
});

test('evicted quotes stop counting toward the creator leg-stacking gate', () => {
  quote('ev-stk-1', 120, { creatorId: 'cr-evict' });
  quote('ev-stk-2', 120, { creatorId: 'cr-evict' });
  // Leg keys are per parlay here, so check one of them.
  assert.strictEqual(ot.getCreatorLegStackCount('cr-evict', 'L-ev-stk-1:home'), 1);
  ot.evictStaleQuotes(NOW);
  assert.strictEqual(ot.getCreatorLegStackCount('cr-evict', 'L-ev-stk-1:home'), 0);
});

test('getOrderCount matches the map size and falls after eviction', () => {
  quote('ev-cnt', 500);
  const before = ot.getOrderCount();
  assert.strictEqual(before, ot.getStats().totalOrders);
  ot.evictStaleQuotes(NOW);
  assert.ok(ot.getOrderCount() < before);
  assert.strictEqual(ot.getOrderCount(), ot.getStats().totalOrders);
});

test('a window below 30 min is floored at 30 (a mis-set env cannot drop live quotes)', () => {
  process.env.QUOTE_MEMORY_MAX_AGE_MIN = '1';
  quote('ev-f20', 20);
  quote('ev-f31', 31);
  ot.evictStaleQuotes(NOW);
  assert.ok(ot.findByParlayId('ev-f20'));
  assert.strictEqual(ot.findByParlayId('ev-f31'), null);
});
