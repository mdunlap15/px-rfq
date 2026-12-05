process.env.NODE_ENV = process.env.NODE_ENV || 'test';
// 2026-12-05 — neutral-site Big Ten title game: PX "Indiana at UCLA" (home UCLA),
// TOA home = Indiana. Football legs take their fair from the nfl-consensus board
// FIRST; the board labelled sides from TOA's home_team but is cached and read in
// PX's orientation, so PX "Indiana -6.5" (away) read UCLA -6.5 (9.2%) and the
// Indiana moneyline read UCLA's 16.5%. The off-main spread cross-check and the ML
// anomaly gate declined them after c8dab46; this is the source.
const { test } = require('node:test');
const assert = require('node:assert');

const SPORT = 'americanfootball_ncaaf';
const START = new Date(Date.now() + 6 * 3600e3).toISOString();

// TOA payload in TOA orientation: home Indiana (-14), away UCLA.
function toaPayload() {
  const book = (key, ml, sp, alt) => ({ key, markets: [
    { key: 'h2h', outcomes: [{ name: 'Indiana Hoosiers', price: ml[0] }, { name: 'UCLA Bruins', price: ml[1] }] },
    { key: 'spreads', outcomes: [
      { name: 'Indiana Hoosiers', price: sp[0], point: -14 }, { name: 'UCLA Bruins', price: sp[1], point: 14 }] },
    { key: 'alternate_spreads', outcomes: [
      { name: 'Indiana Hoosiers', price: alt[0], point: -6.5 }, { name: 'UCLA Bruins', price: alt[1], point: 6.5 },
      { name: 'Indiana Hoosiers', price: alt[2], point: 6.5 }, { name: 'UCLA Bruins', price: alt[3], point: -6.5 }] },
    { key: 'totals', outcomes: [
      { name: 'Over', price: -110, point: 46.5 }, { name: 'Under', price: -110, point: 46.5 }] },
  ] });
  return {
    id: 'evt', home_team: 'Indiana Hoosiers', away_team: 'UCLA Bruins', commence_time: START,
    bookmakers: [
      book('draftkings', [-650, 470], [-110, -110], [-278, 199, -2000, 750]),
      book('fanduel', [-700, 500], [-112, -108], [-330, 240, -4500, 1200]),
      book('pinnacle', [-640, 480], [-108, -112], [-300, 220, -2500, 900]),
    ],
  };
}

function withStubbedFetch(payload, fn) {
  const id = require.resolve('node-fetch');
  const prev = require.cache[id];
  require.cache[id] = { id, filename: id, loaded: true,
    exports: async () => ({ ok: true, status: 200, json: async () => payload }) };
  const prevKey = process.env.THE_ODDS_API_KEY;
  process.env.THE_ODDS_API_KEY = 'test-key';
  return Promise.resolve().then(fn).finally(() => {
    if (prev) require.cache[id] = prev; else delete require.cache[id];
    if (prevKey == null) delete process.env.THE_ODDS_API_KEY; else process.env.THE_ODDS_API_KEY = prevKey;
  });
}

const leg = (o) => ({ sport: SPORT, homeTeam: 'UCLA Bruins', awayTeam: 'Indiana Hoosiers', ...o });

test('board fetched in PX orientation (TOA reversed): every side reads its own team', async () => {
  const nc = require('../services/nfl-consensus');
  nc.__clearCacheForTest();
  await withStubbedFetch(toaPayload(), async () => {
    const b = await nc.ensureNflConsensus(SPORT, 'UCLA Bruins', 'Indiana Hoosiers', START, 'evt');
    assert.ok(b, 'board built');
    assert.equal(b.home, 'UCLA Bruins');
    const indMl = nc.getNflFairForLine(leg({ marketType: 'moneyline', selection: 'away', teamName: 'Indiana' }));
    const uclaMl = nc.getNflFairForLine(leg({ marketType: 'moneyline', selection: 'home', teamName: 'UCLA' }));
    assert.ok(indMl.fairProb > 0.8, 'Indiana ML = ' + indMl.fairProb);
    assert.ok(uclaMl.fairProb < 0.2, 'UCLA ML = ' + uclaMl.fairProb);
    const indAlt = nc.getNflFairForLine(leg({ marketType: 'spread', selection: 'away', teamName: 'Indiana', line: -6.5 }));
    const uclaAlt = nc.getNflFairForLine(leg({ marketType: 'spread', selection: 'home', teamName: 'UCLA', line: 6.5 }));
    const uclaMinus = nc.getNflFairForLine(leg({ marketType: 'spread', selection: 'home', teamName: 'UCLA', line: -6.5 }));
    assert.ok(indAlt.fairProb > 0.65 && indAlt.fairProb < 0.8, 'Indiana -6.5 = ' + indAlt.fairProb);
    assert.ok(Math.abs(indAlt.fairProb + uclaAlt.fairProb - 1) < 1e-9, 'Indiana -6.5 + UCLA +6.5 = 1');
    assert.ok(uclaMinus.fairProb < 0.15, 'UCLA -6.5 = ' + uclaMinus.fairProb);
    const indMain = nc.getNflFairForLine(leg({ marketType: 'spread', selection: 'away', teamName: 'Indiana', line: -14 }));
    assert.ok(indMain && Math.abs(indMain.fairProb - 0.5) < 0.03, 'Indiana -14 = ' + (indMain && indMain.fairProb));
    // mainLine is HOME-perspective in the caller's orientation: UCLA +14.
    assert.equal(nc.getMainLineSync(SPORT, 'UCLA Bruins', 'Indiana Hoosiers', 'spread'), 14);
    const over = nc.getNflFairForLine(leg({ marketType: 'total', selection: 'over', line: 46.5 }));
    assert.ok(Math.abs(over.fairProb - 0.5) < 0.01, 'totals unaffected');
  });
  nc.__clearCacheForTest();
});

test('same orientation as TOA: unchanged', async () => {
  const nc = require('../services/nfl-consensus');
  nc.__clearCacheForTest();
  await withStubbedFetch(toaPayload(), async () => {
    await nc.ensureNflConsensus(SPORT, 'Indiana Hoosiers', 'UCLA Bruins', START, 'evt');
    const li = { sport: SPORT, homeTeam: 'Indiana Hoosiers', awayTeam: 'UCLA Bruins' };
    const indMl = nc.getNflFairForLine({ ...li, marketType: 'moneyline', selection: 'home', teamName: 'Indiana' });
    const indAlt = nc.getNflFairForLine({ ...li, marketType: 'spread', selection: 'home', teamName: 'Indiana', line: -6.5 });
    assert.ok(indMl.fairProb > 0.8, 'Indiana ML = ' + indMl.fairProb);
    assert.ok(indAlt.fairProb > 0.65 && indAlt.fairProb < 0.8, 'Indiana -6.5 = ' + indAlt.fairProb);
    assert.equal(nc.getMainLineSync(SPORT, 'Indiana Hoosiers', 'UCLA Bruins', 'spread'), -14);
  });
  nc.__clearCacheForTest();
});

test('_isReversed: only a clean swap counts', () => {
  const nc = require('../services/nfl-consensus');
  const p = { home_team: 'Indiana Hoosiers', away_team: 'UCLA Bruins' };
  assert.equal(nc._isReversed(p, 'UCLA Bruins', 'Indiana Hoosiers'), true);
  assert.equal(nc._isReversed(p, 'Indiana Hoosiers', 'UCLA Bruins'), false);
  assert.equal(nc._isReversed(p, 'Ohio State Buckeyes', 'Michigan Wolverines'), false);
  assert.equal(nc._isReversed(p, 'UCLA', 'Indiana'), true, 'short PX names');
  assert.equal(nc._isReversed(p, 'Purdue Boilermakers', 'Indiana Hoosiers'), false, 'one team only');
});
