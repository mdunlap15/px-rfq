process.env.NODE_ENV = process.env.NODE_ENV || 'test';
// 2026-12-05 — off-main spread cross-check (services/alt-spread-check.js).
// "Indiana -5.5" priced at UCLA -5.5's fair (10.4%) with Indiana -14 at 50% and
// Indiana ML 85% on the same board. Locks: that declines, through priceParlay;
// correct alts pass; monotonic + moneyline + magnitude rules each bite; no
// anchor / main line / disabled pass.
const { test } = require('node:test');
const assert = require('node:assert');
const { config } = require('../config');
const asc = require('../services/alt-spread-check');
const lineManager = require('../services/line-manager');
const oddsFeed = require('../services/odds-feed');
const pricer = require('../services/pricer');

const EV = { markets: {
  spreads: { line: 14, away: { point: -14, fairProb: 0.5017 }, home: { point: 14, fairProb: 0.4983 } },
  h2h: { away: { fairProb: 0.8503 }, home: { fairProb: 0.1497 } } } };
const chk = (o) => asc.check({ sport: 'americanfootball_ncaaf', market: 'spreads', event: EV, ...o });

test('the Indiana side flip declines; the correct fairs pass', () => {
  assert.strictEqual(chk({ selection: 'away', line: -5.5, fair: 0.1038 }).ok, false);
  assert.strictEqual(chk({ selection: 'away', line: -6.5, fair: 0.0939 }).ok, false);
  assert.strictEqual(chk({ selection: 'away', line: -5.5, fair: 0.7232 }).ok, true);
  assert.strictEqual(chk({ selection: 'home', line: 5.5, fair: 0.2768 }).ok, true);
  assert.strictEqual(chk({ selection: 'home', line: 6.5, fair: 0.3023 }).ok, true);
});

test('monotonic rule: fewer points than main cannot be likelier than main', () => {
  // Indiana -20.5 at 0.55 (> main 0.50 + tol) — no sigma sport, so only monotonic can catch it
  const r = asc.check({ sport: 'icehockey_nhl', market: 'spreads', event: EV, selection: 'away', line: -20.5, fair: 0.56 });
  assert.strictEqual(r.ok, false); assert.match(r.reason, /fewer points/);
});

test('monotonic rule: more points than main cannot be less likely than main (no magnitude model)', () => {
  const r = asc.check({ sport: 'icehockey_nhl', market: 'spreads', event: EV, selection: 'away', line: -5.5, fair: 0.1038 });
  assert.strictEqual(r.ok, false); assert.match(r.reason, /more points/);
});

test('moneyline rule: getting points cannot be less likely than winning outright', () => {
  // UCLA +1.5 at 0.12 < UCLA ML 0.1497 - tol (monotonic vs main +14 passes: fewer points, lower fair)
  const r = asc.check({ sport: 'icehockey_nhl', market: 'spreads', event: EV, selection: 'home', line: 1.5, fair: 0.11 });
  assert.strictEqual(r.ok, false); assert.match(r.reason, /moneyline/);
  const r2 = asc.check({ sport: 'icehockey_nhl', market: 'spreads', event: EV, selection: 'away', line: -1.5, fair: 0.90 });
  assert.strictEqual(r2.ok, false); assert.match(r2.reason, /fewer points|moneyline/);
});

test('magnitude rule: a deep alt flipped to the other team (monotonic-consistent) still declines', () => {
  // Indiana -24.5 true ~26%; flipped value = UCLA -24.5 ~ 0.3% — passes monotonic (lower than main), fails magnitude
  const r = chk({ selection: 'away', line: -24.5, fair: 0.003 });
  assert.strictEqual(r.ok, false); assert.match(r.reason, /implied by main/);
  assert.ok(r.expected > 0.2 && r.expected < 0.35, 'expected ' + r.expected);
  assert.strictEqual(chk({ selection: 'away', line: -24.5, fair: 0.27 }).ok, true);
});

test('skips: main line, no anchor, not a spread, switch off', () => {
  assert.strictEqual(chk({ selection: 'away', line: -14, fair: 0.1 }).skip, 'main_line');
  assert.strictEqual(asc.check({ sport: 'americanfootball_ncaaf', market: 'spreads', event: null, selection: 'away', line: -5.5, fair: 0.1 }).skip, 'no_anchor');
  assert.strictEqual(chk({ market: 'totals', selection: 'over', line: 49.5, fair: 0.1 }).skip, 'not_applicable');
  const saved = config.pricing.altSpreadCheckEnabled;
  config.pricing.altSpreadCheckEnabled = false;
  try { assert.strictEqual(chk({ selection: 'away', line: -5.5, fair: 0.1038 }).ok, true); }
  finally { config.pricing.altSpreadCheckEnabled = saved; }
});

test('normal helpers are inverses', () => {
  for (const p of [0.01, 0.1, 0.5, 0.72, 0.99]) assert.ok(Math.abs(asc._cdf(asc._inv(p)) - p) < 1e-6, String(p));
});

test('priceParlay declines a parlay carrying the flipped Indiana leg ("alt spread inconsistent")', async () => {
  const START = new Date(Date.now() + 6 * 3600e3).toISOString();
  const LINES = {
    ind: { lineId: 'ind', sport: 'americanfootball_ncaaf', marketType: 'spread', teamName: 'Indiana', selection: 'away', line: -5.5,
      oddsApiSelection: 'away', oddsApiMarket: 'spreads', oddsApiSport: 'americanfootball_ncaaf', homeTeam: 'UCLA Bruins', awayTeam: 'Indiana Hoosiers',
      pxEventId: 'BIG10', startTime: START, startTimeMs: Date.parse(START) },
    mlb: { lineId: 'mlb', sport: 'baseball_mlb', marketType: 'moneyline', teamName: 'Home X', selection: 'home', oddsApiSelection: 'home', oddsApiMarket: 'h2h',
      oddsApiSport: 'baseball_mlb', homeTeam: 'Home X', awayTeam: 'Away X', pxEventId: 'X', startTime: START, startTimeMs: Date.parse(START) } };
  const s = { lookup: lineManager.lookupLine, fair: oddsFeed.getFairProb, ev: oddsFeed.getEventMarkets, stale: oddsFeed.isStaleForEvent, pre: oddsFeed.isEventStalePreGame };
  const keys = ['obParityEnabled', 'calibEnabled', 'maxExposurePerTeam', 'maxExposurePerGame', 'maxRawExposurePerTeam'];
  const saved = Object.fromEntries(keys.map(k => [k, config.pricing[k]]));
  Object.assign(config.pricing, { obParityEnabled: false, calibEnabled: false, maxExposurePerTeam: 1e9, maxExposurePerGame: 1e9, maxRawExposurePerTeam: 1e9 });
  lineManager.lookupLine = (id) => LINES[id] || null;
  oddsFeed.isStaleForEvent = () => false;
  if (oddsFeed.isEventStalePreGame) oddsFeed.isEventStalePreGame = () => false;
  oddsFeed.getEventMarkets = (sport) => sport === 'americanfootball_ncaaf' ? EV : null;
  try {
    oddsFeed.getFairProb = (sport) => sport === 'americanfootball_ncaaf' ? 0.1038 : 0.5;
    const bad = await pricer.priceParlay(['ind', 'mlb'], { parlayId: 'asc-bad' });
    assert.strictEqual(bad, null);
    assert.strictEqual(pricer.priceParlay._lastFailure.reason, 'alt spread inconsistent', JSON.stringify(pricer.priceParlay._lastFailure));
    oddsFeed.getFairProb = (sport) => sport === 'americanfootball_ncaaf' ? 0.7232 : 0.5;
    const good = await pricer.priceParlay(['ind', 'mlb'], { parlayId: 'asc-good' });
    assert.ok(good && good.meta, 'correct fair quotes: ' + JSON.stringify(pricer.priceParlay._lastFailure));
  } finally {
    lineManager.lookupLine = s.lookup; oddsFeed.getFairProb = s.fair; oddsFeed.getEventMarkets = s.ev; oddsFeed.isStaleForEvent = s.stale;
    if (s.pre) oddsFeed.isEventStalePreGame = s.pre;
    Object.assign(config.pricing, saved);
    for (const id of Object.keys(LINES)) { try { require('../services/order-tracker').releaseQuoteReservations(id); } catch (_) {} }
  }
});
