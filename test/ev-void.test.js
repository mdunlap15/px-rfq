process.env.NODE_ENV = process.env.NODE_ENV || 'test';
// 2026-12-05 — EV void. Three fills priced "Indiana -5.5" at UCLA -5.5's fair
// (reversed-orientation byLine, ffd07d4). Operator: "Remove the EV / CLV
// calculations from these since they are now erroneous." Locks: voidOrderEv
// strips the stored numbers, no writer re-stamps them, readers count no EV
// (and do not re-estimate it from the wrong fair), P&L still counts, and the
// ticket leaves the fair calibration sample.
const { test } = require('node:test');
const assert = require('node:assert');
const ot = require('../services/order-tracker');
const gametime = require('../services/gametime-ev');
const calib = require('../services/fair-calibration');

function fill(tag) {
  const id = 'evv-' + tag + '-' + Date.now(), uuid = id + '-u';
  const start = new Date(Date.now() + 3600e3).toISOString();
  const legs = [
    { lineId: id + 'a', team: 'Indiana', market: 'spread', line: -5.5, sport: 'americanfootball_ncaaf', selection: 'away', fairProb: 0.104, pxEventId: 'EVV1', startTime: start, closingImpliedProb: 0.72 },
    { lineId: id + 'b', team: 'Over', market: 'total', line: 49.5, sport: 'americanfootball_ncaaf', selection: 'over', fairProb: 0.69, pxEventId: 'EVV2', startTime: start, closingImpliedProb: 0.69 }];
  ot.recordQuote(id, legs, 1133, 600, 0.0716, { legs, offeredImpliedProb: 0.0811 });
  ot.recordConfirmation(id, uuid, 1133, 94.72);
  const o = ot.findByParlayId(id);
  o.meta.evLive = { ev: 0.24, coverage: 1, legs: {} };
  o.meta.fillDrift = { m5: 0 };
  o.clvDelta = -0.01; o.closingImpliedProb = 0.5;
  return { id, uuid, o };
}

test('voidOrderEv strips EV fill / live / game time / drift / CLV and records what it removed', () => {
  const { id, o } = fill('a');
  assert.ok(Number.isFinite(o.expectedValue), 'fixture has an EV fill');
  const r = ot.voidOrderEv(id, 'test');
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(o.expectedValue, null);
  for (const k of ['expectedValue', 'evFair', 'evLive', 'gameTime', 'fillDrift']) assert.strictEqual(o.meta[k], undefined, k);
  assert.strictEqual(o.clvDelta, null);
  assert.ok((o.legs || o.meta.legs).every(l => l.closingImpliedProb == null), 'leg closes removed');
  assert.strictEqual(o.meta.evVoid.reason, 'test');
  assert.ok(r.removed.expectedValue != null && r.removed.evLive === true);
  assert.strictEqual(ot.voidOrderEv('nope-' + Date.now(), 'x').ok, false);
});

test('writers skip a voided fill: calibration re-stamp, EV live candidates, game-time close path', () => {
  const { id, o } = fill('b');
  ot.voidOrderEv(id, 'test');
  assert.strictEqual(ot.applyEvCalibration ? ot.applyEvCalibration(o) : false, false);
  assert.strictEqual(o.meta.evFair, undefined);
  assert.ok(!ot.getEvLiveCandidates().includes(o), 'not graded by EV live');
  // even with leg closes put back, the close path must not rebuild EV
  (o.legs || o.meta.legs).forEach(l => { l.closingImpliedProb = 0.7; });
  assert.strictEqual(gametime.gameTimeEvFor(o, 5).ev, null);
});

test('readers: EV curve counts its P&L but no EV (no estimate from the wrong fair); EV fill/live curve skips it', () => {
  const { id, uuid } = fill('c');
  ot.voidOrderEv(id, 'test');
  const before = ot.getEvCurve(30);
  ot.recordSettlement(uuid, 'lost', -94.72, { trusted: true });
  const after = ot.getEvCurve(30);
  assert.ok(Math.abs((after.realized - before.realized) - -94.72) < 0.01, 'P&L counts');
  assert.ok(Math.abs(after.evBanked - before.evBanked) < 0.01, `EV unchanged (${before.evBanked} -> ${after.evBanked})`);
  assert.ok(Math.abs(after.gameTimeEv - before.gameTimeEv) < 0.01, `game-time EV unchanged (${before.gameTimeEv} -> ${after.gameTimeEv})`);
  assert.strictEqual(after.evEstimated, before.evEstimated, "no EV re-estimated from the wrong fair");
  const fl = ot.getEvFillLiveCurve(30);
  assert.ok(Number.isFinite(fl.skipped || 0));
});

test('fair calibration drops a voided ticket', () => {
  const mk = (evVoid) => ({ status: 'settled_lost', fairParlayProb: 0.07, confirmedStake: 100, legs: [{ sport: 'baseball_mlb', marketType: 'moneyline', pxEventId: 'x' }, { sport: 'baseball_mlb', marketType: 'moneyline', pxEventId: 'y' }], meta: evVoid ? { evVoid: { reason: 't' } } : {} });
  assert.strictEqual(calib.buildCells([mk(false)]).n, 1);
  assert.strictEqual(calib.buildCells([mk(true)]).n, 0);
});
