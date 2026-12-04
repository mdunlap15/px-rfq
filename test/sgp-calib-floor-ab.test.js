// SAME-GAME CALIBRATION FLOOR A/B (2026-12-01). Game-line same-game parlays measured
// 0.91x our raw fair (120d, n 1,110) yet carried the book-wide 1.10 calibration floor;
// on 2-leg SGPs the stack priced ~raw +4% and the floor reset most quotes to +13%.
// Floor arm: calibration floor = calibFloorMultSgp (1.00; a segment's own higher
// multiplier still wins) and no 2-leg selection factor. Scope: game-sgp, not 3+ legs
// with an NFL leg. Fair and EV untouched; arm a pure function of parlayId.
// Run: node --test test/sgp-calib-floor-ab.test.js
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const { test } = require('node:test');
const assert = require('node:assert');
const lineManager = require('../services/line-manager');
const oddsFeed = require('../services/odds-feed');
const orderTracker = require('../services/order-tracker');
const pricer = require('../services/pricer');
const fc = require('../services/fair-calibration');
const { config } = require('../config');
config.pricing.obParityEnabled = false;

const FUTURE = new Date(Date.now() + 20 * 3600e3).toISOString();
const MLB = 'baseball_mlb', NFL = 'americanfootball_nfl', NCAAF = 'americanfootball_ncaaf';
const LINES = {};
let seq = 0, FP = 0.5, BOOK = 100;   // books at the fair (even money) -> a realistic, low stack
function ml(sport, opts = {}) {
  const id = 'sgf-' + (++seq), ev = opts.ev || ('SGF-E' + seq);
  LINES[id] = { lineId: id, sport, oddsApiSport: sport, marketType: 'moneyline', oddsApiMarket: 'h2h',
    teamName: 'Home ' + ev, selection: 'home', oddsApiSelection: 'home',
    homeTeam: 'Home ' + ev, awayTeam: 'Away ' + ev, pxEventId: ev,
    startTime: FUTURE, startTimeMs: Date.parse(FUTURE) };
  return id;
}
function total(sport, ev) {
  const id = ml(sport, { ev });
  Object.assign(LINES[id], { marketType: 'total', oddsApiMarket: 'totals', selection: 'over', oddsApiSelection: 'Over', line: 8.5, teamName: 'over' });
  return id;
}
function prop(sport, ev) {
  const id = ml(sport, { ev });
  Object.assign(LINES[id], { marketType: 'player_hits', oddsApiMarket: 'batter_hits', playerName: 'P' + id, selection: 'over', oddsApiSelection: 'over', line: 0.5 });
  return id;
}
const sgp2 = (sport = MLB) => { const ev = 'SGF-G' + (++seq); return [ml(sport, { ev }), total(sport, ev)]; };

const saved = {};
function stub(extra = {}) {
  saved.lookup = lineManager.lookupLine; saved.fair = oddsFeed.getFairProb; saved.stale = oddsFeed.isStaleForEvent;
  saved.pre = oddsFeed.isEventStalePreGame; saved.pin = oddsFeed.getPinnacleOdds; saved.fd = oddsFeed.getFanDuelOdds; saved.dk = oddsFeed.getDraftKingsOdds;
  saved.cfg = { ...config.pricing };
  lineManager.lookupLine = (id) => LINES[id] || null;
  oddsFeed.getFairProb = () => FP;
  oddsFeed.isStaleForEvent = () => false;
  if (oddsFeed.isEventStalePreGame) oddsFeed.isEventStalePreGame = () => false;
  const book = () => BOOK;
  oddsFeed.getPinnacleOdds = book; oddsFeed.getFanDuelOdds = book; oddsFeed.getDraftKingsOdds = book;
  Object.assign(config.pricing, { calibHardFloorEnabled: false, maxRiskPerParlay: 3000, maxRiskPerParlayWithProp: 3000, maxOdds: 50000, obRelayEnabled: false, freshGateEnabled: false,
    cfbWidenPercent: 0, twoLegWidenPercent: 0, propBookCapPercent: 0, nbaPropEarlyGatePercent: 0, nhlPropEarlyGatePercent: 0, legDriftCorrectionPercent: 0,
    footballCeilingPercent: 0, nbaCeilingPercent: 0, twoLegFactorPercent: 0, crossGameFactorPercent: 0, crossGameWidenPercent: 0,
    twoLegBookMatchPercent: 0, xgBookMatchPercent: 0, mlPairTrimPercent: 0, minTheoEdgePct: 0, segNarrowPercent: 0,
    // Calibration ON with an empty book: control floor = 1.10 x (1 + 3%), floor arm = 1.00 x (1 + 3%).
    calibEnabled: true, calibFloorMult: 1.10, calibFloorMultProp: 1.04, calibFloorMultSgp: 1.00, calibMinMarginPct: 3,
    sgpAllowedCombos: ['ml_total', 'spread_total'], sgpBlockedSports: [], sgpVigMultiplier: 1.2,   // production value
    calibSgpFloorPercent: 0 }, extra);
}
function restore() {
  lineManager.lookupLine = saved.lookup; oddsFeed.getFairProb = saved.fair; oddsFeed.isStaleForEvent = saved.stale;
  if (saved.pre) oddsFeed.isEventStalePreGame = saved.pre;
  oddsFeed.getPinnacleOdds = saved.pin; oddsFeed.getFanDuelOdds = saved.fd; oddsFeed.getDraftKingsOdds = saved.dk;
  for (const k of Object.keys(config.pricing)) if (!(k in saved.cfg)) delete config.pricing[k];
  Object.assign(config.pricing, saved.cfg);
}
let pidSeq = 0;
async function priceRaw(ids, pid, extraOpts = {}) {
  const r = await pricer.priceParlay(ids, pid === null ? { ...extraOpts } : { parlayId: pid, ...extraOpts });
  try { if (pid) orderTracker.releasePending(pid); } catch (_) {}
  return r;
}
async function price(ids, pid) {
  pid = pid || ('sgf-p' + (++pidSeq));
  const r = await priceRaw(ids, pid);
  assert.ok(r && r.meta, 'must price: ' + JSON.stringify(pricer.getLastPriceFailure && pricer.getLastPriceFailure()));
  return r;
}
async function pair(ids, tag, extra = {}) {
  stub({ ...extra, calibSgpFloorPercent: 0 });
  let c; try { c = await price(ids, 'sgf-c-' + tag); } finally { restore(); }
  stub({ ...extra, calibSgpFloorPercent: 100 });
  let w; try { w = await price(ids, 'sgf-f-' + tag); } finally { restore(); }
  return { c, w };
}

test('config defaults: LIVE at 50%, floor 1.00; runtime keys registered', () => {
  assert.strictEqual(config.pricing.calibSgpFloorPercent, 50);
  assert.strictEqual(config.pricing.calibFloorMultSgp, 1.00);
  const keys = require('../services/runtime-config').REGISTRY.map(e => e.key);
  for (const k of ['calibSgpFloorPercent', 'calibFloorMultSgp']) assert.ok(keys.includes(k), k);
});

test('dark at 0: no arm, control price', async () => {
  stub();
  try {
    const m = (await price(sgp2())).meta;
    assert.strictEqual(m.sgpFloorArm, null);
    assert.strictEqual(m.sgpFloorApplied, false);
  } finally { restore(); }
});

test('2-leg SGP: floor arm drops the 1.10 floor to max(stack, raw x 1.03); control = raw x 1.133; fair untouched', async () => {
  const { c, w } = await pair(sgp2(), 'two');
  const raw = c.meta.fairParlayProb;
  assert.ok(c.meta.calib && c.meta.calib.applied, 'control priced by the book-wide calibration floor');
  assert.ok(Math.abs(c.meta.offeredImpliedProb / raw - 1.10 * 1.03) < 2e-3, `control ${c.meta.offeredImpliedProb / raw}`);
  assert.strictEqual(w.meta.sgpFloorArm, 'floor');
  assert.strictEqual(w.meta.sgpFloorApplied, true);
  const stack = c.meta.calib.preProb;
  const want = Math.max(stack, raw * 1.03);
  assert.ok(Math.abs(w.meta.offeredImpliedProb - want) < 2e-4, `floor arm ${w.meta.offeredImpliedProb} vs max(stack ${stack}, raw x1.03 ${raw * 1.03})`);
  assert.ok(w.meta.offeredImpliedProb < c.meta.offeredImpliedProb - 1e-4, 'floor arm more generous');
  assert.ok(Math.abs(w.meta.sgpFloorPreProb - c.meta.offeredImpliedProb) < 2e-4, 'preProb = the control price');
  assert.strictEqual(w.meta.sgpFloorMult, 1);
  assert.ok(Math.abs(w.meta.fairParlayProb - c.meta.fairParlayProb) < 1e-12, 'fair untouched');
  assert.ok(w.offer.odds > c.offer.odds, `published odds longer: ${w.offer.odds} vs ${c.offer.odds}`);
});

test('2-leg SGP with fair in [30%, 50%): floor arm skips the 2-leg factor (fair unfactored) and quotes under control', async () => {
  FP = 0.57; BOOK = -133;   // books agree with the 57% leg fair (anomaly guard)
  const ids = sgp2();
  let c, w;
  try { ({ c, w } = await pair(ids, 'tlf', { twoLegFactorPercent: 100, twoLegFactorMult: 1.10 })); } finally { FP = 0.5; BOOK = 100; }
  assert.strictEqual(c.meta.twoLegFactorApplied, true, 'control: 2-leg factor applied');
  assert.strictEqual(w.meta.twoLegFactorApplied, false);
  assert.strictEqual(w.meta.twoLegFactorSkip, 'sgp_floor');
  assert.ok(Math.abs(w.meta.fairParlayProb - c.meta.twoLegFactorPreFair) < 1e-5, `floor arm keeps the unfactored fair: ${w.meta.fairParlayProb} vs ${c.meta.twoLegFactorPreFair}`);
  assert.ok(w.meta.offeredImpliedProb < c.meta.offeredImpliedProb - 1e-4);
  assert.ok(w.meta.offeredImpliedProb >= w.meta.fairParlayProb * 1.03 - 1e-6, 'never below raw x (1 + min margin)');
  assert.ok(Math.abs(w.meta.sgpFloorPreProb - c.meta.offeredImpliedProb) < 2e-4, 'preProb = control incl. the skipped factor');
  assert.strictEqual(w.meta.sgpFloorApplied, true);
});

test('scope: a same-game pair + another leg is in; 3+ legs with an NFL leg, cross-game, a prop SGP, no parlayId, fairOnly are out', async () => {
  stub({ calibSgpFloorPercent: 100 });
  try {
    const [a, b] = sgp2();
    const three = await price([a, b, ml(NCAAF)]);
    assert.strictEqual(three.meta.sgpFloorArm, 'floor', 'SGP pair + CFB leg');
    const none = async (ids, label, pid) => {
      const r = await priceRaw(ids, pid === undefined ? 'sgf-o' + (++pidSeq) : pid);
      assert.ok(!r || !r.meta || r.meta.sgpFloorArm == null, label);
    };
    const [a2, b2] = sgp2();
    await none([a2, b2, ml(NFL)], '3 legs with an NFL leg');
    await none([ml(MLB), ml(MLB)], 'cross-game');
    const ev = 'SGF-PR' + (++seq);
    await none([ml(MLB, { ev }), prop(MLB, ev)], 'prop leg in the same-game group');
    await none(sgp2(), 'no parlayId (confirm reprice)', null);
    const fo = await pricer.priceParlay(sgp2(), { parlayId: 'sgf-fo', fairOnly: true });
    assert.ok(!fo || !fo.meta || fo.meta.sgpFloorArm == null, 'fairOnly never in the test');
  } finally { restore(); }
});

test("a segment's own multiplier above the arm floor still wins", async () => {
  const cells = new Map([['all', { n: 400, h: 120, e: 80, v: 60 }], ['game-sgp', { n: 400, h: 120, e: 80, v: 60 }]]);
  fc.__setCellsForTest(cells);
  try {
    const { c, w } = await pair(sgp2(), 'seg');
    assert.strictEqual(w.meta.sgpFloorArm, 'floor');
    assert.ok(w.meta.sgpFloorMult > 1.2, `segment multiplier ${w.meta.sgpFloorMult}`);
    assert.ok(Math.abs(w.meta.offeredImpliedProb - c.meta.offeredImpliedProb) < 1e-9, 'same price as control: the measured multiplier binds in both arms');
    assert.strictEqual(w.meta.sgpFloorApplied, false);
  } finally { fc.__setCellsForTest(new Map()); }
});

test('EV is untouched: forEv on a same-game path keeps the book-wide 1.10 floor', () => {
  fc.__setCellsForTest(new Map());
  const legs = [{ lineInfo: { sport: MLB, marketType: 'moneyline', pxEventId: 'X' } }, { lineInfo: { sport: MLB, marketType: 'total', pxEventId: 'X' } }];
  const ev = fc.forEv(legs, 0.25, 300);
  assert.ok(ev && ev.mult >= 1.10 - 1e-9, `EV mult ${ev && ev.mult}`);
  const q = fc.forQuote(legs, 0.25, { sgpFloor: true });
  assert.ok(Math.abs(q.mult - 1.00) < 1e-9, 'only the quote takes the arm floor');
  assert.ok(Math.abs(fc.forQuote(legs, 0.25).mult - 1.10) < 1e-9, 'default quote floor unchanged');
});

test('min theo edge (1.2%) does not decline the floor arm', async () => {
  const { w } = await pair(sgp2(), 'edge', { minTheoEdgePct: 1.2 });
  assert.strictEqual(w.meta.sgpFloorArm, 'floor');
});

test('50%: both arms occur, control quotes the dark price, arm is a pure function of parlayId', async () => {
  const ids = sgp2();
  stub();
  let dark; try { dark = (await price(ids, 'sgf-dark')).meta.offeredImpliedProb; } finally { restore(); }
  stub({ calibSgpFloorPercent: 50 });
  try {
    const seen = { control: 0, floor: 0 };
    for (let i = 0; i < 40; i++) {
      const m = (await price(ids, 'sgf-50-' + i)).meta;
      seen[m.sgpFloorArm]++;
      if (m.sgpFloorArm === 'control') assert.ok(Math.abs(m.offeredImpliedProb - dark) < 1e-9, 'control = dark price');
      const again = (await price(ids, 'sgf-50-' + i)).meta;
      assert.strictEqual(again.sgpFloorArm, m.sgpFloorArm, 'same parlayId -> same arm');
    }
    assert.ok(seen.control > 5 && seen.floor > 5, JSON.stringify(seen));
  } finally { restore(); }
});

test('/ab-arm-metrics accepts the arm key', () => {
  const ab = require('../services/ab-arm-metrics');
  const out = ab.summarizeArms([{ status: 'quoted', fair_parlay_prob: 0.25, meta: { sgpFloorArm: 'floor', offeredImpliedProb: 0.26 } }], 'sgpFloorArm');
  assert.ok(out.floor || (out.arms && out.arms.floor), JSON.stringify(out).slice(0, 200));
});
