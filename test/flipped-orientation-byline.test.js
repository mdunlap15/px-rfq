process.env.NODE_ENV = process.env.NODE_ENV || 'test';
// 2026-12-05 — neutral-site game where PX and TOA disagree on home/away (Big Ten
// title game: PX "Indiana at UCLA", TOA home = Indiana). getEventMarkets found the
// event in the reversed bucket and flipped home/away + line, but NOT the spread
// byLine map ('<side>|<signed line>'), so PX "Indiana -5.5" (away) read
// 'away|-5.5' = UCLA -5.5 (10.4%) instead of Indiana -5.5 (71.9%). Three parlays
// filled at +1133 / +1277 on an ~50% joint.
const { test } = require('node:test');
const assert = require('node:assert');
const of = require('../services/odds-feed');

const SPORT = 'americanfootball_ncaaf';
const START = new Date(Date.now() + 6 * 3600e3).toISOString();

function seed() {
  // Cached in TOA orientation: home Indiana (-14), away UCLA.
  const ev = {
    homeTeam: 'Indiana Hoosiers', awayTeam: 'UCLA Bruins', commenceTime: START, eventId: 'x',
    markets: {
      spreads: {
        line: -14,
        home: { point: -14, fairProb: 0.50, displayFairProb: 0.50 },
        away: { point: 14, fairProb: 0.50, displayFairProb: 0.50 },
        books: 4,
        byLine: {
          'home|-5.5': { line: -5.5, fairProb: 0.719, displayFairProb: 0.719 },
          'away|5.5': { line: 5.5, fairProb: 0.281, displayFairProb: 0.281 },
          'home|5.5': { line: 5.5, fairProb: 0.896, displayFairProb: 0.896 },
          'away|-5.5': { line: -5.5, fairProb: 0.104, displayFairProb: 0.104 },
        },
      },
    },
  };
  const key = of.normalizeTeamName('Indiana Hoosiers') + '|' + of.normalizeTeamName('UCLA Bruins');
  of.__setOddsCacheForTest(SPORT, { fetchedAt: Date.now(), events: { [key]: [ev] } });
}

test('PX orientation reversed vs cache: alt spread resolves to the SAME team', () => {
  seed();
  try {
    // PX: home UCLA, away Indiana.
    const indMinus = of.getFairProb(SPORT, 'UCLA Bruins', 'Indiana Hoosiers', 'spreads', 'away', -5.5, START);
    const uclaPlus = of.getFairProb(SPORT, 'UCLA Bruins', 'Indiana Hoosiers', 'spreads', 'home', 5.5, START);
    const uclaMinus = of.getFairProb(SPORT, 'UCLA Bruins', 'Indiana Hoosiers', 'spreads', 'home', -5.5, START);
    assert.ok(Math.abs(indMinus - 0.719) < 1e-9, 'Indiana -5.5 = ' + indMinus);
    assert.ok(Math.abs(uclaPlus - 0.281) < 1e-9, 'UCLA +5.5 = ' + uclaPlus);
    assert.ok(Math.abs(uclaMinus - 0.104) < 1e-9, 'UCLA -5.5 = ' + uclaMinus);
    // Same orientation as the cache still works.
    const direct = of.getFairProb(SPORT, 'Indiana Hoosiers', 'UCLA Bruins', 'spreads', 'home', -5.5, START);
    assert.ok(Math.abs(direct - 0.719) < 1e-9, 'direct Indiana -5.5 = ' + direct);
  } finally { of.__setOddsCacheForTest(SPORT, null); }
});
