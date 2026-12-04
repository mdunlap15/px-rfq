// 2-leg book-match A/B (2026-11-10). Run: node --test test/two-leg-book-match-ab.test.js
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { config } = require('../config');
const lineManager = require('../services/line-manager');
const oddsFeed = require('../services/odds-feed');
const pricer = require('../services/pricer');
const calib = require('../services/fair-calibration');

const KEYS = ['twoLegBookMatchPercent', 'xgBookMatchPercent', 'twoLegBookMatchMinEdgePct', 'crossGameFactorPercent', 'crossGameWidenPercent', 'twoLegFactorPercent',
  'twoLegWidenPercent', 'calibEnabled', 'calibFloorMult', 'calibMinMarginPct', 'minTheoEdgePct', 'maxRiskPerParlay', 'maxOdds',
  'maxExposurePerTeam', 'maxExposurePerGame', 'maxRawExposurePerTeam', 'obParityEnabled', 'calibHardFloorEnabled'];
const saved = {};
const stubs = {};
function setup(o = {}) {
  for (const k of KEYS) saved[k] = config.pricing[k];
  Object.assign(config.pricing, { calibHardFloorEnabled: false, twoLegBookMatchPercent: 50, xgBookMatchPercent: 0, twoLegBookMatchMinEdgePct: 1, crossGameFactorPercent: 0, crossGameWidenPercent: 0,
    twoLegFactorPercent: 0, twoLegWidenPercent: 0, calibEnabled: true, calibFloorMult: 1.1, calibMinMarginPct: 8, minTheoEdgePct: 0,
    maxRiskPerParlay: 3000, maxOdds: 50000, maxExposurePerTeam: 1e9, maxExposurePerGame: 1e9, maxRawExposurePerTeam: 1e9,
    // An all-ask parlay is priced at the order book's product (12/3) and no book-match arm applies; this pins the arm.
    obParityEnabled: false }, o);
  calib.__setCellsForTest(new Map());
  for (const k of ['getFairProb', 'isStaleForEvent', 'isEventStalePreGame', 'getFanDuelOdds', 'getDraftKingsOdds', 'getPinnacleOdds']) stubs[k] = oddsFeed[k];
  stubs.lookup = lineManager.lookupLine;
  lineManager.lookupLine = (id) => LINES[id] || null;
  oddsFeed.isStaleForEvent = () => false;
  if (stubs.isEventStalePreGame) oddsFeed.isEventStalePreGame = () => false;
  oddsFeed.getPinnacleOdds = () => null;
}
function teardown() {
  for (const k of KEYS) config.pricing[k] = saved[k];
  for (const [k, v] of Object.entries(stubs)) if (k !== 'lookup') oddsFeed[k] = v;
  lineManager.lookupLine = stubs.lookup;
  for (const id of Object.keys(LINES)) { try { require('../services/order-tracker').releaseQuoteReservations(id); } catch (_) {} }
}
function market(fair, fd, dk) {
  oddsFeed.getFairProb = () => fair;
  oddsFeed.getFanDuelOdds = () => fd;
  oddsFeed.getDraftKingsOdds = () => dk;
}

const START = new Date(Date.now() + 6 * 3600e3).toISOString();
const LINES = {};
function mkLine(ev) {
  const id = 'bm-' + ev;
  LINES[id] = { lineId: id, sport: 'icehockey_nhl', marketType: 'moneyline', teamName: 'Home ' + ev, selection: 'home', oddsApiSelection: 'home',
    oddsApiMarket: 'h2h', oddsApiSport: 'icehockey_nhl', homeTeam: 'Home ' + ev, awayTeam: 'Away ' + ev, pxEventId: ev, startTime: START, startTimeMs: Date.parse(START) };
  return id;
}
const armOf = (pid, salt = 'bm2:') => (crypto.createHash('md5').update(salt + pid).digest().readUInt32BE(0) % 100) < 50 ? 'match' : 'control';
function pid(arm, tag, salt) { for (let i = 0; ; i++) { const p = `bm-${tag}-${i}`; if (armOf(p, salt) === arm) return p; } }
const imp = (a) => a > 0 ? 100 / (a + 100) : -a / (-a + 100);
async function quote(ids, parlayId) {
  const r = await pricer.priceParlay(ids, { parlayId });
  assert.ok(r && r.meta, JSON.stringify(pricer.priceParlay._lastFailure));
  return r.meta;
}

test('match arm: offered = the more generous of FD / DK parlay; control keeps its (wider) price', async () => {
  setup();
  try {
    market(0.6, -175, -180);                       // FD 0.405 clears calFair 0.396 x 1.01
    const ids = [mkLine('A1'), mkLine('A2')];
    const m = await quote(ids, pid('match', 'a'));
    assert.strictEqual(m.twoLegBookMatchArm, 'match');
    assert.strictEqual(m.twoLegBookMatch.book, 'fanduel');
    assert.ok(Math.abs(m.offeredImpliedProb - imp(-175) ** 2) < 1e-4, `offered ${m.offeredImpliedProb} vs FD ${imp(-175) ** 2}`);
    assert.ok(m.twoLegBookMatch.preProb > m.offeredImpliedProb, 'control price was wider than the books');
    assert.ok(Math.abs(m.fairParlayProb - 0.36) < 1e-6, 'fair untouched');
    const c = await quote(ids, pid('control', 'a'));
    assert.strictEqual(c.twoLegBookMatchArm, 'control');
    assert.ok(Math.abs(c.offeredImpliedProb - m.twoLegBookMatch.preProb) < 1e-4, 'control = the match arm pre-price');
    assert.ok(c.offeredImpliedProb >= 0.36 * 1.1 * 1.08 - 1e-6, 'control still floored by calibration');
  } finally { teardown(); }
});

test('match arm never quotes below the CALIBRATED fair x (1 + min edge); raw fair when calibration is off', async () => {
  setup();
  try {
    market(0.6, -160, -165);                       // books 0.379 / 0.387: above raw fair 0.36, below calFair 0.396
    const m = await quote([mkLine('B1'), mkLine('B2')], pid('match', 'b'));
    assert.ok(Math.abs(m.offeredImpliedProb - 0.36 * 1.1 * 1.01) < 1e-4, 'floored at calFair + 1%: ' + m.offeredImpliedProb);
    assert.strictEqual(m.twoLegBookMatch.floorBound, true);
    assert.ok(Math.abs(m.twoLegBookMatch.calFair - 0.396) < 1e-5, 'calFair recorded');
    config.pricing.calibEnabled = false;
    market(0.6, -140, -145);                       // books 0.340 / 0.350 < fair 0.36
    const r = await quote([mkLine('B3'), mkLine('B4')], pid('match', 'b3'));
    assert.ok(Math.abs(r.offeredImpliedProb - 0.36 * 1.01) < 1e-4, 'calibration off -> raw fair + 1%: ' + r.offeredImpliedProb);
  } finally { teardown(); }
});

test('scope: same-game, 3 legs, no book price, or percent 0 -> no arm', async () => {
  setup();
  try {
    market(0.6, -160, -165);
    const sg = mkLine('C1'); LINES['bm-C1b'] = { ...LINES[sg], lineId: 'bm-C1b', marketType: 'total', oddsApiMarket: 'totals', selection: 'over', oddsApiSelection: 'Over', line: 5.5, teamName: 'Over' };
    const r = await pricer.priceParlay([sg, 'bm-C1b'], { parlayId: pid('match', 'c') });
    if (r) assert.strictEqual(r.meta.twoLegBookMatchArm, null, 'same-game out of scope');
    const three = await quote([mkLine('C2'), mkLine('C3'), mkLine('C4')], pid('match', 'c3'));
    assert.strictEqual(three.twoLegBookMatchArm, null);
    market(0.6, null, null);
    const nb = await quote([mkLine('C5'), mkLine('C6')], pid('match', 'c5'));
    assert.strictEqual(nb.twoLegBookMatchArm, null, 'no book parlay -> out of scope');
    market(0.6, -160, -165);
    config.pricing.twoLegBookMatchPercent = 0;
    const off = await quote([mkLine('C7'), mkLine('C8')], pid('match', 'c7'));
    assert.strictEqual(off.twoLegBookMatchArm, null);
  } finally { teardown(); }
});

test('confirm reprice accepts a match-arm fill whose control price is past 50%', async () => {
  setup();
  try {
    market(0.66, -230, -235);                      // raw 0.4356; calFair x1.01 0.484; control floor 0.517 (> 50%); books 0.486
    const ids = [mkLine('D1'), mkLine('D2')];
    const m = await quote(ids, pid('match', 'd'));
    assert.ok(m.offeredImpliedProb < 0.5, 'match arm quotes under 50%');
    const c = await pricer.priceParlay(ids, { parlayId: pid('control', 'd') });
    assert.strictEqual(c, null, 'control declines (negative odds)');
    const v = await pricer.validateForConfirmation(pid('match', 'd'), m);
    assert.strictEqual(v.valid, true, 'confirm accepted: ' + v.reason);
  } finally { teardown(); }
});

test('3+ legs: own arm (bm3), matches the better book parlay, 2-leg arm untouched', async () => {
  setup({ xgBookMatchPercent: 50 });
  try {
    market(0.6, -170, -175);                       // FD 0.2496: clears calFair 0.2376 x 1.01, under the control floor
    const ids = [mkLine('E1'), mkLine('E2'), mkLine('E3')];
    let mp; for (let i = 0; ; i++) { mp = `bm-e3-${i}`; if (armOf(mp, 'bm3:') === 'match' && armOf(mp) === 'control') break; }
    const m = await quote(ids, mp);
    assert.strictEqual(m.xgBookMatchArm, 'match', 'arm hashed on bm3:, not bm2:');
    assert.strictEqual(m.twoLegBookMatchArm, null, '3-leg never in the 2-leg arm');
    assert.ok(Math.abs(m.offeredImpliedProb - imp(-170) ** 3) < 1e-4, `offered ${m.offeredImpliedProb} vs FD ${imp(-170) ** 3}`);
    assert.ok(m.xgBookMatch.preProb > m.offeredImpliedProb);
    let cp; for (let i = 0; ; i++) { cp = `bm-e3c-${i}`; if (armOf(cp, 'bm3:') === 'control' && armOf(cp) === 'match') break; }
    const c = await quote(ids, cp);
    assert.strictEqual(c.xgBookMatchArm, 'control');
    assert.ok(Math.abs(c.offeredImpliedProb - m.xgBookMatch.preProb) < 1e-4);
    const two = await quote([mkLine('E4'), mkLine('E5')], pid('match', 'e2'));
    assert.strictEqual(two.xgBookMatchArm, null, '2-leg never in the 3+ arm');
    assert.strictEqual(two.twoLegBookMatchArm, 'match');
    config.pricing.xgBookMatchPercent = 0;
    const off = await quote(ids, pid('match', 'e', 'bm3:'));
    assert.strictEqual(off.xgBookMatchArm, null, '3+ dark at 0 while 2-leg stays on');
  } finally { teardown(); }
});

