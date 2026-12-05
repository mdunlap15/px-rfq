process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.THE_ODDS_API_KEY = process.env.THE_ODDS_API_KEY || 'test-key';
// 2026-12-05 — alt-lines fetch for a neutral-site game where PX (home UCLA) and
// TOA (home Indiana) disagree on home. TOA's home name was accepted as an alias
// for OUR home, so every "Indiana Hoosiers" outcome matched both sides and was
// dropped as ambiguous: the PX-orientation alt cache was one-sided and Indiana
// alt spreads could not price. Locks: both sides land, on the right team.
const { test } = require('node:test');
const assert = require('node:assert');
const of = require('../services/odds-feed');

const START = new Date(Date.now() + 6 * 3600e3).toISOString();
const EVENT = { id: 'evt-iu-ucla', sport_key: 'americanfootball_ncaaf', home_team: 'Indiana Hoosiers', away_team: 'UCLA Bruins', commence_time: START };
const book = (key, iuM55, uclaP55) => ({ key, markets: [{ key: 'alternate_spreads', outcomes: [
  { name: 'Indiana Hoosiers', point: -5.5, price: iuM55 }, { name: 'UCLA Bruins', point: 5.5, price: uclaP55 },
  { name: 'Indiana Hoosiers', point: 5.5, price: -1820 }, { name: 'UCLA Bruins', point: -5.5, price: 720 }] }] });
const ODDS = { ...EVENT, bookmakers: [book('draftkings', -324, 227), book('fanduel', -340, 250), book('espnbet', -360, 255)] };

test('PX-orientation alt cache keeps both sides when TOA lists the teams the other way round', async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    const body = /\/events\/[^/]+\/odds/.test(u) ? ODDS : /\/events/.test(u) ? [EVENT] : [];
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  try {
    // PX orientation: home UCLA, away Indiana.
    const r = await of.fetchAltLines('americanfootball_ncaaf', 'UCLA Bruins', 'Indiana Hoosiers', START);
    assert.ok(r && r.altSpreads, 'alt lines fetched');
    // home point = UCLA's point. UCLA +5.5 / Indiana -5.5 bucket:
    const b = r.altSpreads['5.5'];
    assert.ok(b && b.home != null && b.away != null, 'two-sided: ' + JSON.stringify(b));
    assert.ok(b.away > 0.65 && b.away < 0.78, 'Indiana -5.5 (away) ~72%: ' + b.away);
    assert.ok(b.home < 0.35, 'UCLA +5.5 (home) ~28%: ' + b.home);
    const b2 = r.altSpreads['-5.5'];
    assert.ok(b2 && b2.home < 0.2, 'UCLA -5.5 is the longshot: ' + JSON.stringify(b2));
    const viaLookup = of.getAltLineFairProb(of.normalizeTeamName('UCLA Bruins') + '|' + of.normalizeTeamName('Indiana Hoosiers'), 'spreads', 'away', -5.5);
    assert.ok(viaLookup > 0.65, 'lookup Indiana -5.5 = ' + viaLookup);
  } finally { globalThis.fetch = saved; }
});
