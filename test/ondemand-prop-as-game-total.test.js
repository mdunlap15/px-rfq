'use strict';
// 2026-12-03 TNF: PX's "Patrick Mahomes Longest Pass" (type 'total', O/U 35.5)
// resolved ON DEMAND as the GAME total Under 35.5 (Chiefs @ Rams) and filled
// twice at +514 / +571, priced off the alt-total ladder at 27.6% vs the prop's
// ~49%. Nothing in the on-demand prop keyword list matched "Longest Pass", 35.5
// is inside the NFL total bounds, and the football main-only gate was off at
// runtime (footballGameMainOnly=false since 2026-10-04), so it registered.
//
// Locks: a spread/total line only registers as a GAME line on demand when its
// PX market is NAMED like a game market (the seed's allowlist), and a genuine
// alt total in "Total Points" still resolves.

const { test } = require('node:test');
const assert = require('node:assert');

const oddsFeed = require('../services/odds-feed');
const lineManager = require('../services/line-manager');
const px = require('../services/prophetx');
const db = require('../services/db');
const { config } = require('../config');

const SPORT = 'americanfootball_nfl';
const SCHED = new Date(Date.now() + 10 * 3600e3).toISOString();
const EVENT_ID = 1700008799;
const grp = (arr) => [arr];
const PX_EVENT = {
  event_id: EVENT_ID,
  name: 'Kansas City Chiefs at Los Angeles Rams',
  sport_name: 'American Football',
  tournament_name: 'NFL',
  scheduled: SCHED,
  status: 'not_started',
  competitors: [
    { id: 601, name: 'Los Angeles Rams', side: 'home' },
    { id: 602, name: 'Kansas City Chiefs', side: 'away' },
  ],
};
function pxMarkets() {
  const all = [
    { id: 1, name: 'Moneyline', type: 'moneyline', selections: grp([
      { line_id: 'od-ml-lar', name: 'Los Angeles Rams', display_name: 'Los Angeles Rams', competitor_id: 601 },
      { line_id: 'od-ml-kc', name: 'Kansas City Chiefs', display_name: 'Kansas City Chiefs', competitor_id: 602 },
    ]) },
    { id: 2, name: 'Total Points', type: 'total', market_lines: [
      { line: 43.5, selections: grp([
        { line_id: 'od-tot-o', name: 'Over 43.5', line: 43.5 },
        { line_id: 'od-tot-u', name: 'Under 43.5', line: 43.5 },
      ]) },
      { line: 35.5, selections: grp([
        { line_id: 'od-alt-o', name: 'Over 35.5', line: 35.5 },
        { line_id: 'od-alt-u', name: 'Under 35.5', line: 35.5 },
      ]) },
    ] },
    // PX's live phrasing (market_id 1700062766 on 12/3).
    { id: 3, name: 'Patrick Mahomes Longest Pass', type: 'total', market_lines: [
      { line: 35.5, selections: grp([
        { line_id: 'od-lp-o', name: 'Over 35.5', line: 35.5 },
        { line_id: 'od-lp-u', name: 'Under 35.5', line: 35.5 },
      ]) },
    ] },
    { id: 4, name: 'Travis Kelce Longest Reception', type: 'total', market_lines: [
      { line: 30.5, selections: grp([
        { line_id: 'od-lr-o', name: 'Over 30.5', line: 30.5 },
        { line_id: 'od-lr-u', name: 'Under 30.5', line: 30.5 },
      ]) },
    ] },
    // A player-named market no prop keyword matches (incl. 'longest'): the name
    // allowlist alone must stop it.
    { id: 5, name: 'Rashee Rice Biggest Play', type: 'total', market_lines: [
      { line: 48.5, selections: grp([
        { line_id: 'od-fg-o', name: 'Over 48.5', line: 48.5 },
        { line_id: 'od-fg-u', name: 'Under 48.5', line: 48.5 },
      ]) },
    ] },
  ];
  // The unknown market FIRST, so a guard that ignored the lineId would decline
  // the genuine alt total before ever reaching "Total Points".
  return [all[all.length - 1], ...all.slice(0, -1)];
}

let _seeded = false;
async function withSeed(fn) {
  const saved = [];
  const patch = (obj, key, val) => { saved.push([obj, key, obj[key]]); obj[key] = val; };
  patch(db, 'loadAllRecentLineCache', async () => ({}));
  patch(db, 'saveLineCache', async () => {});
  patch(px, 'fetchSportEvents', async () => [PX_EVENT]);
  patch(px, 'fetchMarkets', async () => pxMarkets());
  patch(px, 'getSupportedLines', async () => []);
  patch(px, 'registerSupportedLines', async () => {});
  patch(px, 'removeSupportedLines', async () => {});
  patch(oddsFeed, 'getAllCachedEvents', () => [
    { sport: SPORT, homeTeam: 'Los Angeles Rams', awayTeam: 'Kansas City Chiefs', commenceTime: SCHED },
  ]);
  patch(oddsFeed, 'getSharpEvents', () => []);
  patch(oddsFeed, 'getEventMarkets', (sport) => (sport === SPORT ? {
    homeTeam: 'Los Angeles Rams', awayTeam: 'Kansas City Chiefs', commenceTime: SCHED,
    markets: {
      h2h: [{ name: 'Los Angeles Rams', price: -110 }, { name: 'Kansas City Chiefs', price: -110 }],
      totals: { line: 43.5, over: { point: 43.5, price: -110 }, under: { point: 43.5, price: -110 } },
    },
  } : null));
  patch(oddsFeed, 'warmEventAltLinesJIT', () => Promise.resolve());
  patch(oddsFeed, 'ensureTeamTotals', async () => {});
  patch(oddsFeed, 'ensureBtts', async () => {});
  patch(oddsFeed, 'lookupTheOddsApiPlayerProp', async () => null);
  patch(oddsFeed, 'lookupTheOddsApiPlayerPropOneSided', async () => null);
  // Production since 2026-10-04: the alt ladder is ON, so the main-only gate
  // cannot be what stops a prop.
  patch(config.pricing, 'footballGameMainOnly', false);
  patch(config.pricing, 'propLaunchAllowlist', new Set());
  if (config.sportNameMap[SPORT] !== 'American Football') patch(config.sportNameMap, SPORT, 'American Football');
  try {
    if (!_seeded) { _seeded = true; await lineManager.seedAllLines(); } else { await lineManager.refreshLines(); }
    return await fn(lineManager.__debugGetLineIndex());
  } finally {
    for (const [obj, key, val] of saved.reverse()) obj[key] = val;
  }
}

const resolve = (id, line) => lineManager.resolveUnknownLine({ line_id: id, sport_event_id: EVENT_ID, line });

test('harness sanity: the game lines seed, and a genuine alt total in "Total Points" resolves on demand', async () => {
  await withSeed(async (idx) => {
    assert.ok(idx['od-ml-kc'], 'the moneyline registers (event matched)');
    delete idx['od-alt-u'];
    const r = await resolve('od-alt-u', 35.5);
    assert.ok(r && r.marketType === 'total' && r.line === 35.5, `the game alt total must still resolve, got ${JSON.stringify(r && { t: r.marketType, l: r.line })}`);
  });
});

test('"Patrick Mahomes Longest Pass" U35.5 never registers as a game total on demand', async () => {
  await withSeed(async (idx) => {
    for (const [id, line] of [['od-lp-u', 35.5], ['od-lp-o', 35.5], ['od-lr-u', 30.5], ['od-fg-u', 48.5], ['od-fg-o', 48.5]]) {
      assert.ok(!idx[id] || !['total', 'spread'].includes(idx[id].marketType), `${id} seeded as a game line`);
      delete idx[id];
      const r = await resolve(id, line);
      assert.ok(!r || !['total', 'spread', 'team_total'].includes(r.marketType),
        `${id} resolved as a game ${r && r.marketType} ${r && r.line} — it is a player prop`);
      const li = lineManager.__debugGetLineIndex()[id];
      assert.ok(!li || !['total', 'spread', 'team_total'].includes(li.marketType), `${id} entered the index as a game line`);
    }
    // Longest Pass / Reception reach the PLAYER-PROP path (which can register
    // them as props under the football prop rules), not merely a decline.
    for (const id of ['od-lp-u', 'od-lr-u']) {
      const f = lineManager.getResolveFailure(id);
      assert.equal(f && f.reason, 'player_prop_market', `${id} should be handled as a player prop, got ${JSON.stringify(f && f.reason)}`);
    }
    const fg = lineManager.getResolveFailure('od-fg-u');
    assert.equal(fg && fg.reason, 'non_game_market_name', 'an unknown player-named market is caught by the name allowlist');
  });
});

test('isFullGameMarketName: the seed allowlist, shared', () => {
  const f = lineManager.isFullGameMarketName;
  assert.equal(typeof f, 'function');
  assert.ok(f('total', 'Total Points'));
  assert.ok(f('total', 'Alternate Total Points'));
  assert.ok(f('spread', 'Point Spread'));
  assert.ok(f('total', 'Kansas City Chiefs Total Points'), 'team totals are PX type total, named "<Team> Total Points"');
  assert.ok(!f('total', 'Patrick Mahomes Longest Pass'));
  assert.ok(!f('total', 'Rashee Rice Biggest Play'));
  assert.ok(f('series_winner', 'anything'), 'a type with no allowlist is not judged');
});
