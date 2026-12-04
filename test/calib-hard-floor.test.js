process.env.NODE_ENV = process.env.NODE_ENV || 'test';
// 2026-12-04 — hard EV floor (pricer.js). Operator: lift EV fill from ~1% to 2%
// and "there should never be parlay types where we know the EV % will likely be
// less than 0". EV fill is graded at confirm with the STAKE-SIZE multiplier
// (fair-calibration.forEv); the quote floor used the size-less segment, so a
// fill in a worse-grading size bucket booked below its margin (17 such fills
// 11/17-12/4 read negative). Locks:
//   * offered >= max(size-less floor, smallest-size floor), margin applied
//   * max risk < the first size bucket whose floor the price does not clear
//   * every stake the offer admits grades at >= the margin at confirm
//   * calibHardFloorEnabled = false restores the old price and no cap
const { test } = require('node:test');
const assert = require('node:assert');
const { config } = require('../config');
const calib = require('../services/fair-calibration');
const lineManager = require('../services/line-manager');
const oddsFeed = require('../services/odds-feed');
const pricer = require('../services/pricer');

const leg = (sport, ev) => ({ sport, marketType: 'moneyline', pxEventId: ev });
const MLB = [leg('baseball_mlb', 'x'), leg('baseball_mlb', 'y')];
function tickets(n, hits, f, stake) {
  return Array.from({ length: n }, (_, i) => ({ status: i < hits ? 'settled_lost' : 'settled_won', fairParlayProb: f,
    confirmedStake: stake, legs: MLB, meta: {} }));
}

const START = new Date(Date.now() + 6 * 3600e3).toISOString();
const LINES = {};
for (const ev of ['HF1', 'HF2']) LINES['hf-' + ev] = { lineId: 'hf-' + ev, sport: 'baseball_mlb', marketType: 'moneyline', teamName: 'Home ' + ev, selection: 'home',
  oddsApiSelection: 'home', oddsApiMarket: 'h2h', oddsApiSport: 'baseball_mlb', homeTeam: 'Home ' + ev, awayTeam: 'Away ' + ev, pxEventId: ev, startTime: START, startTimeMs: Date.parse(START) };

let n = 0;
async function withPricer(cfg, fn) {
  const keys = ['calibFloorMult', 'calibFloorMultProp', 'calibEnabled', 'calibMinMarginPct', 'calibPriorHits', 'calibMinMult', 'calibMaxMult',
    'calibHardFloorEnabled', 'maxRiskPerParlay', 'maxOdds', 'maxExposurePerTeam', 'maxExposurePerGame', 'maxRawExposurePerTeam', 'segNarrowPercent', 'calibSgpFloorPercent'];
  const saved = Object.fromEntries(keys.map(k => [k, config.pricing[k]]));
  Object.assign(config.pricing, { calibFloorMult: 1.10, calibFloorMultProp: 1.04, calibEnabled: true, calibMinMarginPct: 3, calibPriorHits: 40,
    calibMinMult: 0.8, calibMaxMult: 1.5, calibHardFloorEnabled: true, maxRiskPerParlay: 3000, maxOdds: 50000, maxExposurePerTeam: 1e9,
    maxExposurePerGame: 1e9, maxRawExposurePerTeam: 1e9, segNarrowPercent: 0, calibSgpFloorPercent: 0 }, cfg);
  const s = { lookup: lineManager.lookupLine, fair: oddsFeed.getFairProb, stale: oddsFeed.isStaleForEvent, pre: oddsFeed.isEventStalePreGame };
  lineManager.lookupLine = (id) => LINES[id] || null;
  oddsFeed.getFairProb = () => 0.4;
  oddsFeed.isStaleForEvent = () => false;
  if (oddsFeed.isEventStalePreGame) oddsFeed.isEventStalePreGame = () => false;
  try {
    return await fn(async () => {
      const r = await pricer.priceParlay(Object.keys(LINES), { parlayId: 'hf-' + (++n) });
      assert.ok(r && r.meta, JSON.stringify(pricer.priceParlay._lastFailure));
      for (const id of Object.keys(LINES)) { try { require('../services/order-tracker').releaseQuoteReservations(id); } catch (_) {} }
      return r;
    });
  } finally {
    lineManager.lookupLine = s.lookup; oddsFeed.getFairProb = s.fair; oddsFeed.isStaleForEvent = s.stale;
    if (s.pre) oddsFeed.isEventStalePreGame = s.pre;
    Object.assign(config.pricing, saved);
  }
}

// EV per $ risked at stake R, graded exactly as confirm does (forEv at that stake).
function evPerRisk(meta, stake) {
  const e = calib.forEv(MLB, meta.calib.rawFair, stake);
  const q = meta.offeredImpliedProb;
  return { rel: q / e.evFair - 1, perRisk: (q - e.evFair) / (1 - q) };
}

test('big tickets grade worse: price keeps the segment floor, max risk stops below the 1000+ bucket', async () => {
  // <$200 tickets calibrated (1.00), $1000+ tickets beaten 1.8x -> the size-less parent reads ~1.2x.
  calib.__setCellsForTest(calib.buildCells([...tickets(3000, 750, 0.25, 100), ...tickets(1000, 450, 0.25, 1500)]).cells);
  await withPricer({}, async (quote) => {
    const r = await quote();
    const h = r.meta.calibHard;
    assert.ok(h, 'hard floor recorded');
    assert.strictEqual(h.marginPct, 3);
    assert.strictEqual(h.cap, 999.99, JSON.stringify(h));
    assert.strictEqual(h.capBucket, '1000+');
    assert.ok(r.meta.maxRisk <= 999.99, 'offer max risk ' + r.meta.maxRisk);
    for (const st of [50, 199, 200, 499, 500, 999]) {
      const ev = evPerRisk(r.meta, st);
      assert.ok(ev.rel >= 0.03 - 2e-4, `stake ${st}: ${(100 * ev.rel).toFixed(2)}% over EV fair, want >= 3%`);
      assert.ok(ev.perRisk > 0, `stake ${st}: EV per risk ${ev.perRisk}`);
    }
    // Without the cap a $1,500 fill would have booked below its margin.
    assert.ok(evPerRisk(r.meta, 1500).rel < 0.03, 'the 1000+ bucket really is below the price');
    config.pricing.calibHardFloorEnabled = false;
    const off = await quote();
    assert.strictEqual(off.meta.calibHard, null);
    assert.ok(off.meta.maxRisk > 999.99, 'switch off: no size cap (' + off.meta.maxRisk + ')');
  });
});

test('small tickets grade worse: the price itself rises to the smallest bucket floor', async () => {
  // <$200 tickets beaten 1.4x, $1000+ calibrated -> the size-less parent reads lower than <$200.
  calib.__setCellsForTest(calib.buildCells([...tickets(3000, 1050, 0.25, 100), ...tickets(3000, 750, 0.25, 1500)]).cells);
  await withPricer({}, async (quote) => {
    const r = await quote();
    const h = r.meta.calibHard;
    assert.ok(h && h.raisedFrom > 0 && h.raisedFrom < r.meta.offeredImpliedProb, 'raised: ' + JSON.stringify(h));
    assert.strictEqual(h.cap, null, 'larger buckets clear the raised price');
    for (const st of [100, 300, 700, 1500]) assert.ok(evPerRisk(r.meta, st).rel >= 0.03 - 2e-4, "stake " + st);
    config.pricing.calibHardFloorEnabled = false;
    const off = await quote();
    assert.ok(off.meta.offeredImpliedProb < r.meta.offeredImpliedProb - 1e-6, 'switch off restores the lower price');
    assert.ok(evPerRisk(off.meta, 100).rel < 0.03, 'and that price is below margin at a small stake');
  });
});

test('margin follows the control floor: calibMinMarginPct 5 -> 5% over EV fair at every admitted stake', async () => {
  calib.__setCellsForTest(calib.buildCells([...tickets(3000, 750, 0.25, 100), ...tickets(1000, 450, 0.25, 1500)]).cells);
  await withPricer({ calibMinMarginPct: 5 }, async (quote) => {
    const r = await quote();
    assert.strictEqual(r.meta.calibHard.marginPct, 5);
    for (const st of [100, 300, 700]) assert.ok(evPerRisk(r.meta, st).rel >= 0.05 - 2e-4, 'stake ' + st);
  });
});

test('sizeFloors: one floor per bucket, ascending, equal to forEv x (1 + margin)', () => {
  calib.__setCellsForTest(calib.buildCells([...tickets(3000, 750, 0.25, 100), ...tickets(1000, 450, 0.25, 1500)]).cells);
  const saved = { e: config.pricing.calibEnabled, f: config.pricing.calibFloorMult };
  config.pricing.calibEnabled = true; config.pricing.calibFloorMult = 1.10;
  try {
    const s = calib.sizeFloors(MLB, 0.2, 2);
    assert.deepStrictEqual(s.map(x => x.bucket), ['<200', '200-500', '500-1000', '1000+']);
    for (const x of s) assert.ok(Math.abs(x.floorProb - calib.forEv(MLB, 0.2, x.stake).evFair * 1.02) < 1e-12);
    assert.ok(s[3].mult > s[0].mult, 'big bucket grades worse in this fixture');
  } finally { config.pricing.calibEnabled = saved.e; config.pricing.calibFloorMult = saved.f; }
});

test('defaults: order-book margin 2%, hard floor on', () => {
  delete require.cache[require.resolve('../config')];
  const fresh = require('../config').config;
  if (process.env.OB_CALIB_MARGIN_PCT == null) assert.strictEqual(fresh.pricing.obCalibMarginPct, 2);
  if (process.env.CALIB_HARD_FLOOR == null) assert.strictEqual(fresh.pricing.calibHardFloorEnabled, true);
  delete require.cache[require.resolve('../config')];
});
