process.env.NODE_ENV = process.env.NODE_ENV || 'test';
// 2026-12-04 — per-segment calibration with an evidence bar (fair-calibration.
// qualifiedSegment). A segment may price below the book-wide floor (1.10 game /
// 1.04 prop) only with >= calibSegMinTickets settled tickets AND the gap in both
// halves of the window; its floor = max(calibSegFloorMin, shrunk, either half),
// used by pricing AND EV alike. Live 12/4: only game-line SGPs qualify.
const { test } = require('node:test');
const assert = require('node:assert');
const { config } = require('../config');
const calib = require('../services/fair-calibration');

const SPLIT = Date.parse('2026-10-01T00:00:00Z');
const T_A = '2026-09-01T00:00:00Z', T_B = '2026-11-01T00:00:00Z';
const leg = (sport, ev, extra = {}) => ({ sport, marketType: 'moneyline', pxEventId: ev, ...extra });
const MLB = [leg('baseball_mlb', 'x'), leg('baseball_mlb', 'y')];
const NHL = [leg('icehockey_nhl', 'x'), leg('icehockey_nhl', 'y')];
// n tickets at fair f with the given hit ratio, confirmed in half A or B.
function tickets(n, ratio, f, legs, at, stake = 100) {
  const hits = Math.round(n * f * ratio);
  return Array.from({ length: n }, (_, i) => ({ status: i < hits ? 'settled_lost' : 'settled_won', fairParlayProb: f,
    confirmedStake: stake, confirmedAt: at, legs, meta: {} }));
}
const KEYS = ['calibEnabled', 'calibFloorMult', 'calibFloorMultProp', 'calibPriorHits', 'calibMinMult', 'calibMaxMult', 'calibMinMarginPct',
  'calibSegEnabled', 'calibSegMinTickets', 'calibSegFloorMin', 'calibSegChildZ', 'calibSegChildMinExpected'];
function withCfg(o, fn) {
  const saved = Object.fromEntries(KEYS.map(k => [k, config.pricing[k]]));
  Object.assign(config.pricing, { calibEnabled: true, calibFloorMult: 1.10, calibFloorMultProp: 1.04, calibPriorHits: 40, calibMinMult: 0.8,
    calibMaxMult: 1.5, calibMinMarginPct: 3, calibSegEnabled: true, calibSegMinTickets: 500, calibSegFloorMin: 1.0, calibSegChildZ: 1.0, calibSegChildMinExpected: 15 }, o);
  try { return fn(); } finally { Object.assign(config.pricing, saved); }
}
const build = (orders) => calib.__setCellsForTest(calib.buildCells(orders, { splitMs: SPLIT }).cells);

test('qualifies: 500+ tickets, gap in both halves -> floor max(1.00, shrunk, halves); price and EV use it', () => withCfg({}, () => {
  // MLB calibrated ~0.95 in both halves; NHL (the parent's other child) at 1.20 keeps game-xg|2 above the floor.
  build([...tickets(300, 0.95, 0.25, MLB, T_A), ...tickets(300, 0.96, 0.25, MLB, T_B),
    ...tickets(1500, 1.2, 0.25, NHL, T_A), ...tickets(1500, 1.2, 0.25, NHL, T_B)]);
  const q = calib.qualifiedSegment(calib.segmentPath(MLB));
  assert.ok(q, 'MLB 2-leg qualifies');
  assert.strictEqual(q.key, 'game-xg|2|mlb');
  assert.strictEqual(q.floor, 1.0, 'never under raw fair: ' + JSON.stringify(q));
  const fq = calib.forQuote(MLB, 0.2), fe = calib.forEv(MLB, 0.2, 100);
  assert.strictEqual(fq.mult, 1.0, 'pricing multiplier ' + fq.mult);
  assert.strictEqual(fe.mult, 1.0, 'EV multiplier ' + fe.mult);
  assert.ok(Math.abs(fq.floorProb - 0.2 * 1.03) < 1e-12);
  assert.ok(calib.forQuote(NHL, 0.2).mult >= 1.10, 'a non-qualifying sibling keeps the book floor or higher');
}));

test('floor = the worst of shrunk multiplier and both halves when above 1.00', () => withCfg({}, () => {
  build([...tickets(300, 1.02, 0.25, MLB, T_A), ...tickets(300, 1.06, 0.25, MLB, T_B),
    ...tickets(1500, 1.2, 0.25, NHL, T_A), ...tickets(1500, 1.2, 0.25, NHL, T_B)]);
  const q = calib.qualifiedSegment(calib.segmentPath(MLB));
  assert.ok(q && Math.abs(q.floor - Math.max(q.shrunk, q.ratioA, q.ratioB)) < 1e-12 && q.floor >= q.ratioB && q.floor > 1.05, JSON.stringify(q));
  assert.ok(Math.abs(calib.forQuote(MLB, 0.2).mult - q.floor) < 1e-9);
  // A half above the shrunk multiplier sets the floor (parent at 0.9 pulls the shrink down).
  build([...tickets(300, 0.95, 0.25, MLB, T_A), ...tickets(300, 1.07, 0.25, MLB, T_B),
    ...tickets(1500, 0.9, 0.25, NHL, T_A), ...tickets(1500, 0.9, 0.25, NHL, T_B)]);
  const q2 = calib.qualifiedSegment(calib.segmentPath(MLB));
  assert.ok(q2 && q2.key === 'game-xg|2|mlb' && q2.shrunk < q2.ratioB && Math.abs(q2.floor - q2.ratioB) < 1e-12, JSON.stringify(q2));
}));

test('fails the bar: gap in one half only, too few tickets, or switched off -> book floor', () => {
  withCfg({}, () => {
    build([...tickets(300, 0.90, 0.25, MLB, T_A), ...tickets(300, 1.15, 0.25, MLB, T_B),
      ...tickets(1500, 1.2, 0.25, NHL, T_A), ...tickets(1500, 1.2, 0.25, NHL, T_B)]);
    assert.strictEqual(calib.qualifiedSegment(calib.segmentPath(MLB)), null, 'later half above the floor');
    assert.strictEqual(calib.forQuote(MLB, 0.2).mult >= 1.10, true);
  });
  withCfg({}, () => {
    build([...tickets(200, 0.9, 0.25, MLB, T_A), ...tickets(200, 0.9, 0.25, MLB, T_B),
      ...tickets(1500, 1.2, 0.25, NHL, T_A), ...tickets(1500, 1.2, 0.25, NHL, T_B)]);
    assert.strictEqual(calib.qualifiedSegment(calib.segmentPath(MLB)), null, '400 < 500 tickets');
  });
  withCfg({}, () => {
    build([...tickets(450, 0.9, 0.25, MLB, T_A), ...tickets(100, 0.9, 0.25, MLB, T_B),
      ...tickets(1500, 1.2, 0.25, NHL, T_A), ...tickets(1500, 1.2, 0.25, NHL, T_B)]);
    assert.strictEqual(calib.qualifiedSegment(calib.segmentPath(MLB)), null, 'later half < a quarter of the bar');
  });
  withCfg({ calibSegEnabled: false }, () => {
    build([...tickets(300, 0.9, 0.25, MLB, T_A), ...tickets(300, 0.9, 0.25, MLB, T_B),
      ...tickets(1500, 1.2, 0.25, NHL, T_A), ...tickets(1500, 1.2, 0.25, NHL, T_B)]);
    assert.strictEqual(calib.qualifiedSegment(calib.segmentPath(MLB)), null);
    assert.ok(calib.forEv(MLB, 0.2, 100).mult >= 1.10, 'EV back on the book floor');
  });
});

test('a well-sampled narrower segment that fails vetoes its qualifying parent; a thin one inherits it', () => withCfg({}, () => {
  // Parent game-xg|2 qualifies on NHL (0.9 both halves); MLB has 600 tickets at 1.2 -> it decides, no discount.
  build([...tickets(1500, 0.9, 0.25, NHL, T_A), ...tickets(1500, 0.9, 0.25, NHL, T_B),
    ...tickets(300, 1.2, 0.25, MLB, T_A), ...tickets(300, 1.2, 0.25, MLB, T_B)]);
  assert.ok(calib.qualifiedSegment(calib.segmentPath(NHL)), 'NHL qualifies');
  assert.strictEqual(calib.qualifiedSegment(calib.segmentPath(MLB)), null, 'MLB with its own failing record is not discounted');
  // Thin MLB (60 tickets) whose own record sits well under the floor inherits the parent's verdict.
  build([...tickets(1500, 0.9, 0.25, NHL, T_A), ...tickets(1500, 0.9, 0.25, NHL, T_B),
    ...tickets(30, 0.5, 0.25, MLB, T_A), ...tickets(30, 0.5, 0.25, MLB, T_B)]);
  const q = calib.qualifiedSegment(calib.segmentPath(MLB));
  assert.ok(q && q.key === 'game-xg|2|mlb' && q.inheritedFrom === 'game-xg|2' && q.floor >= 1.0, 'thin child inherits: ' + JSON.stringify(q));
  // Thin MLB at 1.2 -> its own record cannot rule out the book floor -> no discount (was: inherited 1.00).
  build([...tickets(1500, 0.9, 0.25, NHL, T_A), ...tickets(1500, 0.9, 0.25, NHL, T_B),
    ...tickets(30, 1.2, 0.25, MLB, T_A), ...tickets(30, 1.2, 0.25, MLB, T_B)]);
  assert.strictEqual(calib.qualifiedSegment(calib.segmentPath(MLB)), null, 'thin child above the floor is not discounted');
  assert.ok(calib.forQuote(MLB, 0.2).mult >= 1.10);
}));

test('2026-12-08 live shape: game-sgp|2 qualifies on MLB; thin NFL (1.05x) / CFB (1.03x) SGPs keep the book floor; unseen sport gets none', () => withCfg({}, () => {
  const sg = (sport) => [{ sport, marketType: 'spread', pxEventId: 'g' }, { sport, marketType: 'total', pxEventId: 'g' }];
  const NFL = sg('americanfootball_nfl'), CFB = sg('americanfootball_ncaaf'), MLBS = sg('baseball_mlb'), NBA = sg('basketball_nba');
  // MLB 2-leg SGPs 0.80x in both halves (600) carry the parent; NFL 282 at 1.05x, CFB 206 at 1.03x (live 120d numbers).
  build([...tickets(300, 0.8, 0.27, MLBS, T_A), ...tickets(300, 0.8, 0.27, MLBS, T_B),
    ...tickets(141, 1.05, 0.28, NFL, T_A), ...tickets(141, 1.05, 0.28, NFL, T_B),
    ...tickets(103, 1.03, 0.28, CFB, T_A), ...tickets(103, 1.03, 0.28, CFB, T_B)]);
  const parent = calib.qualifiedSegment(calib.segmentPath(MLBS));
  assert.ok(parent && parent.floor < 1.10, 'MLB SGP still discounted: ' + JSON.stringify(parent));
  for (const [name, L] of [['NFL', NFL], ['CFB', CFB], ['NBA (no record)', NBA]]) {
    assert.strictEqual(calib.qualifiedSegment(calib.segmentPath(L)), null, name + ' must not inherit the MLB-earned floor');
    assert.ok(calib.forQuote(L, 0.25).mult >= 1.10, name + ' prices at the book floor or higher');
    assert.ok(calib.forEv(L, 0.25, 100).mult >= 1.10, name + ' EV on the book floor');
  }
  // A tiny child far under the floor (8 tickets, ~2 expected hits) still gets no discount.
  const NCAAB = sg('basketball_ncaab');
  build([...tickets(300, 0.8, 0.27, MLBS, T_A), ...tickets(300, 0.8, 0.27, MLBS, T_B),
    ...tickets(4, 0.0, 0.27, NCAAB, T_A), ...tickets(4, 0.0, 0.27, NCAAB, T_B)]);
  assert.strictEqual(calib.qualifiedSegment(calib.segmentPath(NCAAB)), null, 'too few expected hits to inherit');
  withCfg({ calibSegChildMinExpected: 0 }, () => assert.ok(calib.qualifiedSegment(calib.segmentPath(NCAAB)), 'bar off -> inherits'));
  build([...tickets(300, 0.8, 0.27, MLBS, T_A), ...tickets(300, 0.8, 0.27, MLBS, T_B),
    ...tickets(141, 1.05, 0.28, NFL, T_A), ...tickets(141, 1.05, 0.28, NFL, T_B)]);
  // calibSegChildZ = 0 judges a thin child on its point estimate alone: NFL 1.05 < 1.10 -> inherits, floored at its own ratio.
  withCfg({ calibSegChildZ: 0 }, () => {
    const q = calib.qualifiedSegment(calib.segmentPath(NFL));
    assert.ok(q && q.floor >= q.childRatio && q.childRatio > 1.0, JSON.stringify(q));
  });
}));

test('calibSegFloorMin bounds the floor; props compare to the prop floor', () => withCfg({ calibSegFloorMin: 0.9 }, () => {
  build([...tickets(300, 0.92, 0.25, MLB, T_A), ...tickets(300, 0.93, 0.25, MLB, T_B),
    ...tickets(1500, 1.2, 0.25, NHL, T_A), ...tickets(1500, 1.2, 0.25, NHL, T_B)]);
  const q = calib.qualifiedSegment(calib.segmentPath(MLB));
  assert.ok(q && q.floor < 1 && q.floor >= 0.9, JSON.stringify(q));
  const PROP = [leg('baseball_mlb', 'p', { playerName: 'A B', marketType: 'player_hitter_hr' }), leg('baseball_mlb', 'q', { playerName: 'C D', marketType: 'player_hitter_hr' })];
  build([...tickets(300, 1.06, 0.25, PROP, T_A), ...tickets(300, 1.06, 0.25, PROP, T_B)]);
  assert.strictEqual(calib.qualifiedSegment(calib.segmentPath(PROP)), null, '1.06 is above the 1.04 prop floor');
}));

test('priceParlay: a qualifying segment quotes at its own floor + margin, records meta.calibSeg, EV agrees', async () => {
  const lineManager = require('../services/line-manager');
  const oddsFeed = require('../services/odds-feed');
  const pricer = require('../services/pricer');
  const START = new Date(Date.now() + 6 * 3600e3).toISOString();
  const LINES = {};
  for (const ev of ['CS1', 'CS2']) LINES['cs-' + ev] = { lineId: 'cs-' + ev, sport: 'baseball_mlb', marketType: 'moneyline', teamName: 'Home ' + ev, selection: 'home',
    oddsApiSelection: 'home', oddsApiMarket: 'h2h', oddsApiSport: 'baseball_mlb', homeTeam: 'Home ' + ev, awayTeam: 'Away ' + ev, pxEventId: ev, startTime: START, startTimeMs: Date.parse(START) };
  const s = { lookup: lineManager.lookupLine, fair: oddsFeed.getFairProb, stale: oddsFeed.isStaleForEvent, pre: oddsFeed.isEventStalePreGame };
  const pk = ['maxRiskPerParlay', 'maxOdds', 'maxExposurePerTeam', 'maxExposurePerGame', 'maxRawExposurePerTeam', 'twoLegFactorPercent', 'crossGameFactorPercent', 'crossGameWidenPercent', 'obParityEnabled'];
  const pc = Object.fromEntries(pk.map(k => [k, config.pricing[k]]));
  Object.assign(config.pricing, { maxRiskPerParlay: 3000, maxOdds: 50000, maxExposurePerTeam: 1e9, maxExposurePerGame: 1e9, maxRawExposurePerTeam: 1e9,
    twoLegFactorPercent: 100, crossGameFactorPercent: 100, crossGameWidenPercent: 0, obParityEnabled: false });
  lineManager.lookupLine = (id) => LINES[id] || null;
  oddsFeed.getFairProb = () => 0.6;   // joint 0.36: inside the 2-leg factor's [0.30, 0.50) scope
  oddsFeed.isStaleForEvent = () => false;
  if (oddsFeed.isEventStalePreGame) oddsFeed.isEventStalePreGame = () => false;
  let n = 0;
  const quote = async () => {
    const r = await pricer.priceParlay(Object.keys(LINES), { parlayId: 'cs-' + (++n) });
    for (const id of Object.keys(LINES)) { try { require('../services/order-tracker').releaseQuoteReservations(id); } catch (_) {} }
    assert.ok(r && r.meta, JSON.stringify(pricer.priceParlay._lastFailure));
    return r;
  };
  try {
    await withCfg({}, async () => {
      build([...tickets(300, 0.95, 0.25, MLB, T_A), ...tickets(300, 0.96, 0.25, MLB, T_B),
        ...tickets(1500, 1.2, 0.25, NHL, T_A), ...tickets(1500, 1.2, 0.25, NHL, T_B)]);
      const r = await quote();
      assert.deepStrictEqual(r.meta.calibSeg && r.meta.calibSeg.key, 'game-xg|2|mlb');
      assert.strictEqual(r.meta.twoLegFactorSkip, 'calib_seg', 'the 2-leg selection factor is replaced, not stacked');
      assert.ok(!r.meta.xgFactorApplied, 'no cross-game factor either');
      const raw = r.meta.calib.rawFair;
      const ev = calib.forEv(MLB, raw, 100);
      const rel = r.meta.offeredImpliedProb / ev.evFair - 1;
      assert.ok(rel >= 0.03 - 2e-4, `EV margin at fill ${(100 * rel).toFixed(2)}% >= 3%`);
      config.pricing.calibSegEnabled = false;
      const off = await quote();
      assert.strictEqual(off.meta.calibSeg, null);
      assert.ok(off.meta.offeredImpliedProb > r.meta.offeredImpliedProb * 1.05, `book floor prices higher: ${off.meta.offeredImpliedProb} vs ${r.meta.offeredImpliedProb}`);
    });
  } finally {
    lineManager.lookupLine = s.lookup; oddsFeed.getFairProb = s.fair; oddsFeed.isStaleForEvent = s.stale;
    if (s.pre) oddsFeed.isEventStalePreGame = s.pre;
    Object.assign(config.pricing, pc);
  }
});
