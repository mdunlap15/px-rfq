'use strict';

// College BASKETBALL team-name matching (2026-11-21).
//
// PX's NCAAB names are ESPN's location names ("Washington State", "UAlbany", "Seattle U");
// TOA's basketball board abbreviates ("Washington St Cougars", "Albany Great Danes",
// "Seattle Redhawks"). Measured against TOA's full basketball_ncaab participant list with
// ESPN's 365 D1 locations standing in for PX (73 of 76 PX names on the 11/21 board were ESPN
// locations): 75 schools could not match, so their whole events never registered —
// $117–141K/day of network risk blocked by this alone. Two fixes, both college-only:
//   - _collegeNorm: "state" -> "st" on both sides (46 schools)
//   - TEAM_NAME_OVERRIDES for the ~30 with no prefix relation at all
// and the same normaliser as a last fallback in resolveHomeAwaySide, which resolves each
// SELECTION ("Washington State +5.5") with no sport key once the event has matched.
// Regression run before commit: 0 of 290 previously-matching NCAAB schools, 0 CFB, 0 NBA /
// NFL / NHL / EPL / MMA names changed target.

const test = require('node:test');
const assert = require('node:assert');

const lm = require('../services/line-manager');
const M = lm.matchTeamName;
const side = lm.__debugResolveHomeAwaySide;
const NCAAB = 'basketball_ncaab';

// A slice of TOA's live basketball_ncaab board / participant list, incl. the distractors
// that make each name hard (Washington vs Washington St vs Eastern Washington, ...).
const BOARD = [
  'Washington Huskies', 'Washington St Cougars', 'Eastern Washington Eagles',
  'Oklahoma Sooners', 'Oklahoma St Cowboys',
  'Texas Longhorns', 'Texas State Bobcats', 'Texas Southern Tigers', 'Texas A&M-CC Islanders',
  'Portland Pilots', 'Portland St Vikings',
  'Youngstown St Penguins', 'Chicago St Cougars', 'New Mexico St Aggies', 'New Mexico Lobos',
  'Iowa Hawkeyes', 'Iowa State Cyclones', 'Michigan Wolverines', 'Michigan St Spartans',
  'Houston Cougars', 'Sam Houston St Bearkats',
  'American Eagles', 'Boston College Eagles', 'Boston Univ. Terriers',
  'Appalachian St Mountaineers', 'CSU Bakersfield Roadrunners', 'CSU Fullerton Titans',
  'CSU Northridge Matadors', 'Cal Baptist Lancers', 'California Golden Bears',
  "Florida Int'l Golden Panthers", 'Florida Gators', 'GW Revolutionaries', 'IUPUI Jaguars',
  'UMKC Kangaroos', 'New Orleans Privateers', 'Arkansas-Little Rock Trojans', 'Arkansas Razorbacks',
  'LIU Sharks', 'Loyola (Chi) Ramblers', 'Loyola (MD) Greyhounds', 'Loyola Marymount Lions',
  'Maryland-Eastern Shore Hawks', 'Maryland Terrapins', 'Miss Valley St Delta Devils',
  "Mt. St. Mary's Mountaineers", "Saint Mary's Gaels", 'N Colorado Bears', 'Colorado Buffaloes',
  'Prairie View Panthers', 'Fort Wayne Mastodons', 'Seattle Redhawks', 'SIU-Edwardsville Cougars',
  'SE Missouri St Redhawks', 'Missouri Tigers', 'Southern Miss Golden Eagles',
  'Albany Great Danes', 'UT-Arlington Mavericks', 'Tenn-Martin Skyhawks',
  'St. Francis (PA) Red Flash', 'St. Francis BKN Terriers', 'St. Thomas (MN) Tommies',
];

test('"X State" resolves to TOA basketball "X St <mascot>"', () => {
  assert.strictEqual(M('Washington State', BOARD, NCAAB), 'Washington St Cougars');
  assert.strictEqual(M('Oklahoma State', BOARD, NCAAB), 'Oklahoma St Cowboys');
  assert.strictEqual(M('Portland State', BOARD, NCAAB), 'Portland St Vikings');
  assert.strictEqual(M('Youngstown State', BOARD, NCAAB), 'Youngstown St Penguins');
  assert.strictEqual(M('Chicago State', BOARD, NCAAB), 'Chicago St Cougars');
  assert.strictEqual(M('New Mexico State', BOARD, NCAAB), 'New Mexico St Aggies');
  assert.strictEqual(M('Michigan State', BOARD, NCAAB), 'Michigan St Spartans');
});

test('the bare school still beats its "St" sibling, and spelled-out "State" still matches', () => {
  assert.strictEqual(M('Washington', BOARD, NCAAB), 'Washington Huskies');
  assert.strictEqual(M('Oklahoma', BOARD, NCAAB), 'Oklahoma Sooners');
  assert.strictEqual(M('Portland', BOARD, NCAAB), 'Portland Pilots');
  assert.strictEqual(M('New Mexico', BOARD, NCAAB), 'New Mexico Lobos');
  assert.strictEqual(M('Michigan', BOARD, NCAAB), 'Michigan Wolverines');
  assert.strictEqual(M('Texas', BOARD, NCAAB), 'Texas Longhorns');
  assert.strictEqual(M('Texas State', BOARD, NCAAB), 'Texas State Bobcats');
  assert.strictEqual(M('Iowa State', BOARD, NCAAB), 'Iowa State Cyclones');
  assert.strictEqual(M('Iowa', BOARD, NCAAB), 'Iowa Hawkeyes');
});

test('CFB is unaffected: TOA football spells "State" out', () => {
  const CFB = ['Ohio Bobcats', 'Ohio State Buckeyes', 'Oregon Ducks', 'Oregon State Beavers'];
  assert.strictEqual(M('Ohio State', CFB, 'americanfootball_ncaaf'), 'Ohio State Buckeyes');
  assert.strictEqual(M('Ohio', CFB, 'americanfootball_ncaaf'), 'Ohio Bobcats');
  assert.strictEqual(M('Oregon State', CFB, 'americanfootball_ncaaf'), 'Oregon State Beavers');
  assert.strictEqual(M('Oregon', CFB, 'americanfootball_ncaaf'), 'Oregon Ducks');
});

test('the contraction is college-only: the generic matcher is untouched', () => {
  assert.strictEqual(M('Washington State', ['Washington St Cougars'], 'basketball_nba'), null);
});

test('the wrong-school holes stay closed', () => {
  // Houston absent: must not anchor Sam Houston (the 9/6 hole), with or without "state".
  assert.strictEqual(M('Houston', ['Sam Houston St Bearkats'], NCAAB), null);
  assert.strictEqual(M('Houston', BOARD, NCAAB), 'Houston Cougars');
  // "saint" is deliberately NOT contracted — it would anchor TOA's defunct St. Francis BKN.
  assert.strictEqual(M('Saint Francis', BOARD, NCAAB), null);
  // Michigan State absent: bare "Michigan State" must not fall onto Michigan.
  assert.strictEqual(M('Michigan State', ['Michigan Wolverines', 'Iowa Hawkeyes'], NCAAB), null);
});

// Every override, by the exact name PX / ESPN writes. A mistyped key (they are
// normalizeTeamName output: "&" -> "and", hyphens deleted) fails here.
const OVERRIDES = [
  ['American University', 'American Eagles'],
  ['Boston University', 'Boston Univ. Terriers'],
  ['App State', 'Appalachian St Mountaineers'],
  ['Appalachian State', 'Appalachian St Mountaineers'],
  ['Cal State Bakersfield', 'CSU Bakersfield Roadrunners'],
  ['Cal State Fullerton', 'CSU Fullerton Titans'],
  ['Cal State Northridge', 'CSU Northridge Matadors'],
  ['California Baptist', 'Cal Baptist Lancers'],
  ['Florida International', "Florida Int'l Golden Panthers"],
  ['George Washington', 'GW Revolutionaries'],
  ['IU Indianapolis', 'IUPUI Jaguars'],
  ['Kansas City', 'UMKC Kangaroos'],
  ['LSU New Orleans', 'New Orleans Privateers'],
  ['Little Rock', 'Arkansas-Little Rock Trojans'],
  ['Long Island University', 'LIU Sharks'],
  ['Loyola Chicago', 'Loyola (Chi) Ramblers'],
  ['Loyola Maryland', 'Loyola (MD) Greyhounds'],
  ['Maryland Eastern Shore', 'Maryland-Eastern Shore Hawks'],
  ['Maryland-Eastern Shore', 'Maryland-Eastern Shore Hawks'],
  ['Mississippi Valley State', 'Miss Valley St Delta Devils'],
  ["Mount St. Mary's", "Mt. St. Mary's Mountaineers"],
  ['Northern Colorado', 'N Colorado Bears'],
  ['Prairie View A&M', 'Prairie View Panthers'],
  ['Purdue Fort Wayne', 'Fort Wayne Mastodons'],
  ['Seattle U', 'Seattle Redhawks'],
  ['SIU Edwardsville', 'SIU-Edwardsville Cougars'],
  ['Southeast Missouri State', 'SE Missouri St Redhawks'],
  ['Southern Mississippi', 'Southern Miss Golden Eagles'],
  ['Texas A&M-Corpus Christi', 'Texas A&M-CC Islanders'],
  ['UAlbany', 'Albany Great Danes'],
  ['UT Arlington', 'UT-Arlington Mavericks'],
  ['UT Martin', 'Tenn-Martin Skyhawks'],
  ['St. Thomas-Minnesota', 'St. Thomas (MN) Tommies'],
  ['St. Thomas', 'St. Thomas (MN) Tommies'],
];

test('every NCAAB override resolves from the name PX writes', () => {
  for (const [px, toa] of OVERRIDES) {
    assert.strictEqual(M(px, BOARD, NCAAB), toa, px);
  }
});

test('an override whose target is not on the board falls through (CFB spells them out)', () => {
  assert.strictEqual(
    M('Southern Mississippi', ['Southern Mississippi Golden Eagles', 'Mississippi Rebels'], 'americanfootball_ncaaf'),
    'Southern Mississippi Golden Eagles');
});

test('selections on a matched event resolve to their side ("Washington State +5.5")', () => {
  // The 11/21 board: Washington State at Duke, Oklahoma State at Virginia Tech.
  assert.strictEqual(side('Washington State', 'Duke Blue Devils', 'Washington St Cougars'), 'away');
  assert.strictEqual(side('Duke', 'Duke Blue Devils', 'Washington St Cougars'), 'home');
  assert.strictEqual(side('Oklahoma State', 'Virginia Tech Hokies', 'Oklahoma St Cowboys'), 'away');
  assert.strictEqual(side('Cal State Fullerton', 'Portland St Vikings', 'CSU Fullerton Titans'), 'away');
  assert.strictEqual(side('Portland State', 'Portland St Vikings', 'CSU Fullerton Titans'), 'home');
  // Both teams share a prefix: still resolves to the right side, never the sibling.
  assert.strictEqual(side('Washington State', 'Washington Huskies', 'Washington St Cougars'), 'away');
  assert.strictEqual(side('Washington', 'Washington Huskies', 'Washington St Cougars'), 'home');
});
