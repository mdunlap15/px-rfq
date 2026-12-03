/**
 * ORDER-BOOK PARITY (2026-11-11).
 *
 * Operator: "I want us to be using the exact same [sourcing and monitoring as
 * the PX order book] for PX RFQs as much as possible" — the order book's rules
 * as of 2026-11-11 (px-methodology-2026-11-11.md, RFQ_OB_PARITY_PLAN.md), with
 * the operator's decisions: windows mirrored exactly for PROPS, SOCCER and
 * TENNIS (game lines keep RFQ's wider windows), start cutoffs everywhere, the
 * order book's per-leg price as the base of every in-scope leg, RFQ's own caps.
 *
 * The translation used throughout: the order book backs side O at an ask, so
 * its taker holds side X at that price. An RFQ bettor holding X on a parlay leg
 * is in the SAME position against us. So a leg's offered prob q (bettor side X,
 * fair f) is what our order book would charge that taker, and the order book's
 * listing limits ("nothing at +300 or longer") are on ITS side, O — i.e. they
 * bind when the bettor's side X is the heavy favourite.
 *
 * Scope: NFL, CFB, NBA, NCAAB, NHL, tennis, soccer, golf matchups and UFC
 * moneylines (2026-12-03: NCAAB / golf / UFC added and every rule re-read off
 * the order book's live code — poster-service + px-order-book PX_STATE as of
 * 12/3). MLB is untouched (the order book has listed no MLB since 10/30).
 * Every rule is a runtime key; obParityEnabled is the master switch. Nothing
 * here runs on fairOnly reads (EV live / game-time EV are measurements).
 *
 * Windows (operator 2026-12-03: "If we can get positive EV in the hours further
 * out from gametime, I am OK leaving the RFQs windows open longer than the
 * order book's windows"): game lines keep RFQ's wider windows — RFQ's own game
 * legs drifted <= 0.4pp fill -> game time at every distance since 11/12, inside
 * the order book's per-leg margins; props, soccer and tennis keep the order
 * book's windows (props 3-12 h out drifted ~+1pp, z > 4).
 */
const { config } = require('../config');

function P() { return config.pricing || {}; }
function on() { return P().obParityEnabled !== false; }

// ---- classification ----------------------------------------------------
function family(li) {
  const s = String((li && (li.sport || li.oddsApiSport)) || '');
  if (s === 'americanfootball_nfl' || s === 'americanfootball_nfl_preseason') return 'nfl';
  if (s === 'americanfootball_ncaaf') return 'cfb';
  if (s === 'basketball_nba') return 'nba';
  if (s === 'basketball_ncaab') return 'ncaab';
  if (s === 'icehockey_nhl') return 'nhl';
  if (s === 'tennis' || s.startsWith('tennis_')) return 'tennis';
  if (s.startsWith('soccer')) return 'soccer';
  // Golf head-to-head matchups and UFC moneylines only (outrights / MoV have
  // their own order-book mirror paths).
  const mt = String((li && li.marketType) || '');
  if (s === 'golf_matchups' && mt !== 'golf_matchup_spread') return 'golf';
  if (s === 'mma_mixed_martial_arts' && mt === 'moneyline') return 'mma';
  return null;
}
// Families whose game-line FAIR uses the order book's method (odds-feed
// _obFairPair). Golf / UFC keep RFQ's own fair (their order-book fair rules are
// not ported); only their asks are.
const FAIR_FAMILIES = new Set(['nfl', 'cfb', 'nba', 'ncaab', 'nhl', 'tennis', 'soccer']);
function fairFamily(li) { const f = family(li); return f && FAIR_FAMILIES.has(f) ? f : null; }
const COUNT_PROPS = new Set(['player_receptions', 'player_rush_attempts', 'player_pass_attempts', 'player_pass_completions']);
const isCountProp = (li) => COUNT_PROPS.has(String((li && li.marketType) || ''));
const isFullGameTotal = (li) => String((li && li.marketType) || '') === 'total';
const isPeriod = (li) => /_(h1|h2|q[1-4]|p[1-3])$/.test(String((li && li.oddsApiMarket) || '')) || /_(h1|h2|q[1-4]|p[1-3])$/.test(String((li && li.marketType) || ''));
const isProp = (li) => /^(player_|pitcher_|hitter_|batter_)/.test(String((li && li.marketType) || ''));
const TD = new Set(['player_anytime_td', 'player_1st_td', 'player_last_td']);
const GOAL = new Set(['player_goal_scorer', 'player_goals', 'player_goal_scorer_anytime', 'player_goalscorer']);
const isTd = (li) => TD.has(String(li.marketType || ''));
const isGoalScorer = (li) => GOAL.has(String(li.marketType || ''));
const isDefensive = (li) => /tackle|sack|defensive/.test(String(li.marketType || ''));
const isQ1 = (li) => /_q1$|_1q$/.test(String(li.oddsApiMarket || '')) || /\b(1st quarter|1q|q1)\b/i.test(String(li.marketName || ''));
const sel = (li) => String((li && (li.oddsApiSelection || li.selection)) || '').toLowerCase();

function minsToStart(li, nowMs) {
  const ms = Date.parse((li && li.startTime) || '');
  return Number.isFinite(ms) ? (ms - (nowMs || Date.now())) / 60000 : null;
}

// ---- start cutoffs (seconds before the listed start) --------------------
// The order book's effective cutoffs = start_guard margin + START_WRITE_PAD_S 30.
const DEFAULT_CUTOFF = { nfl: 30, cfb: 150, nba: 30, nhl: 30, ncaab: 30, tennis: 930, soccer: 330, golf: 330, mma: 330, q1: 900 };
function cutoffSec(li) {
  const m = Object.assign({}, DEFAULT_CUTOFF, P().obStartCutoffSec || {});
  const fam = family(li);
  if (!fam) return null;
  // NFL / CFB 1Q lines come down at T-15.
  if ((fam === 'nfl' || fam === 'cfb') && isQ1(li)) return Math.max(m[fam] || 0, m.q1 || 0);
  return m[fam] != null ? Number(m[fam]) : null;
}

// ---- listing windows (minutes before start; null = no window) -----------
// Mirrored exactly for props, soccer and tennis (operator decision 2026-11-11).
const DEFAULT_WINDOWS = {
  nfl_props: 360, nfl_td: 720, nfl_defensive: 90, nfl_count: 90, nfl_receptions_under: 360,
  cfb_props: 120,
  nba_props: 20,
  ncaab_props: 60,
  nhl_props: 60, nhl_goal: 120,
  soccer: 30,
  tennis: 180,
};
function windowMin(li) {
  const w = Object.assign({}, DEFAULT_WINDOWS, P().obWindows || {});
  const fam = family(li);
  if (!fam) return null;
  if (fam === 'soccer') return w.soccer;
  if (fam === 'tennis') return w.tennis;
  if (!isProp(li)) return null;
  if (fam === 'nfl') {
    if (isTd(li)) return w.nfl_td;
    if (isDefensive(li)) return w.nfl_defensive;
    // Count props (receptions / rush + pass attempts / completions) only inside
    // T-90; receptions UNDER from T-6h (the order book backs overs early).
    if (isCountProp(li)) return (li.marketType === 'player_receptions' && sel(li) === 'under') ? w.nfl_receptions_under : w.nfl_count;
    return w.nfl_props;
  }
  if (fam === 'cfb') return w.cfb_props;
  if (fam === 'nba') return w.nba_props;
  if (fam === 'ncaab') return w.ncaab_props;
  if (fam === 'nhl') return isGoalScorer(li) ? w.nhl_goal : w.nhl_props;
  return null;
}

// ---- registration refusals (deterministic, so PX stops sending) ---------
// Returns a reason string or null. Time windows here re-evaluate every seed
// (build-then-swap), so a line enters at T-window and stays until it starts.
function registrationRefusal(info, nowMs) {
  if (!on() || !info) return null;
  const fam = family(info);
  if (!fam) return null;
  const mt = String(info.marketType || '');
  // NBA game lines are paused on the order book (12/3); props still list.
  if (fam === 'nba' && !isProp(info) && P().obNbaGamePaused !== false) return 'ob_paused';
  if (P().obMarketScopeEnabled !== false) {
    // Tennis total games is OFF on the order book.
    if (fam === 'tennis' && mt === 'total') return 'ob_market_off';
    // NHL: ML, total, puck line, team totals, period ML, P1 total (12/3). Other
    // period totals are not listed.
    if (fam === 'nhl' && mt === 'total' && info.oddsApiMarket && !/^(alternate_)?totals$|^totals_p1$/.test(info.oddsApiMarket)) return 'ob_market_off';
    // NHL goalie saves: overs off on the order book, so the bettor's UNDER is not offered.
    if (fam === 'nhl' && /saves/.test(mt) && sel(info) === 'under') return 'ob_market_off';
    // CFB props: off on the order book (O/U since 11/13, TD since 12/3).
    if (fam === 'cfb' && isProp(info) && P().obCfbPropsOff !== false) return 'ob_market_off';
    // NFL count props: the bettor's OVER is not offered before T-90 — handled by
    // the window (receptions UNDER opens at T-6h, everything else at T-90).
    // Soccer on the order book: 3-way NO, DNB, main spread, main total, BTTS.
    if (fam === 'soccer' && !isProp(info) && (mt === 'double_chance' || mt === 'team_total')) return 'ob_market_off';
    // Soccer 3-way: the order book lists only the NO, so the bettor may take only YES.
    if (fam === 'soccer' && (mt === 'soccer_win_3way' || mt === 'soccer_draw_3way') && /^no/.test(sel(info))) return 'ob_market_off';
  }
  if (P().obWindowsEnabled !== false) {
    const w = windowMin(info);
    if (w != null && w > 0) {
      const m = minsToStart(info, nowMs);
      if (m == null) return 'ob_window_unknown_start';
      if (m > w) return 'ob_window';
    }
  }
  return null;
}

// ---- per-leg gates at pricing time -------------------------------------
// ctx: { fairProb, nowMs }. Returns {reason, detail} or null.
function legGate(li, ctx) {
  if (!on() || !li) return null;
  const fam = family(li);
  const nowMs = (ctx && ctx.nowMs) || Date.now();
  const m = minsToStart(li, nowMs);
  // Start cutoff (also NCAAB, which has no other rule here).
  if (P().obCutoffEnabled !== false) {
    const c = cutoffSec(li);
    if (c != null && c > 0 && m != null && m > 0 && m * 60 < c) {
      return { reason: 'ob_start_cutoff', detail: `starts in ${Math.round(m * 60)}s — inside the order book's ${c}s cutoff` };
    }
  }
  if (!fam) return null;
  const reg = registrationRefusal(li, nowMs);
  if (reg) {
    const detail = reg === 'ob_window' ? `starts in ${Math.round(m)} min — outside the order book's ${windowMin(li)} min window`
      : reg === 'ob_paused' ? 'NBA game lines are paused on the order book (obNbaGamePaused)'
      : `${li.marketType} ${sel(li)} not listed by the order book`;
    return { reason: reg, detail };
  }
  if (P().obEligibilityEnabled === false) return null;
  const f = ctx && ctx.fairProb;
  if (f > 0 && f < 1) {
    // Odds limits are on the order book's side O (1 − f for the bettor's X).
    const mt = String(li.marketType || '');
    const lim = (pO, label) => (1 - f) < pO ? { reason: 'ob_odds_limit', detail: `bettor side ${(f * 100).toFixed(1)}% — order book does not list the other side past ${label}` } : null;
    let g = null;
    if (fam === 'nhl' && !isProp(li)) g = lim(0.25 + 1e-9, '+300');                       // nothing at +300 or longer
    else if (fam === 'nhl' && isProp(li) && !isGoalScorer(li)) g = lim(0.25 + 1e-9, '+300');
    else if (fam === 'tennis') g = lim(mt === 'moneyline' ? 0.20 : 0.25, mt === 'moneyline' ? '+400' : '+300');
    else if (fam === 'soccer' && !isProp(li)) g = lim(0.20, '+400');
    else if (fam === 'cfb' && !isProp(li)) {
      g = lim(1 / 9, '+800');
      // Full-game moneyline: the order book drops the market when either price is past +500.
      if (!g && mt === 'moneyline' && Math.min(f, 1 - f) < 1 / 6) g = { reason: 'ob_odds_limit', detail: 'CFB moneyline with a side past +500 — order book drops the whole market' };
    } else if (fam === 'nba' && isProp(li)) {
      if (/^(yes|no)$/.test(sel(li))) {
        if (sel(li) === 'no') g = { reason: 'ob_market_off', detail: 'NBA yes/no prop: order book lists only the NO' };
        else g = lim(0.25, '+300');
      } else g = lim(0.25, '+300');                                                       // O/U: bettor side fair <= 75%
    } else if (fam === 'mma') g = lim(1 / 6, '+500');
    if (g) return g;
    // TD / goal scorer: order book lays the NO only at -300 or deeper = bettor YES at +300 or longer.
    if ((isTd(li) || (fam === 'nhl' && isGoalScorer(li))) && f > 0.25) {
      return { reason: 'ob_odds_limit', detail: `scorer YES fair ${(f * 100).toFixed(1)}% — order book lists the NO only at -300 or deeper` };
    }
  }
  // Book minimums at our exact point (props).
  if (isProp(li)) {
    const need = (fam === 'cfb') ? 4 : (fam === 'nba') ? 4 : (fam === 'nhl') ? 5 : (fam === 'ncaab') ? 5 : null;
    if (need != null) {
      const n = Math.max(Number(li.booksWithBothSides) || 0, Number(li.propBooks) || 0);
      const known = li.booksWithBothSides != null || li.propBooks != null;
      if (known && n < need) return { reason: 'ob_min_books', detail: `${n} books at our point, order book requires ${need}` };
    }
  }
  if (P().obFillHoldEnabled !== false) {
    const h = holdFor(li, nowMs);
    if (h) return { reason: 'ob_fill_hold', detail: `held ${Math.round((h - nowMs) / 1000)}s more after a large fill on this ${isProp(li) && li.playerName ? 'player' : 'line'}` };
  }
  return null;
}

// ---- PX odds ladder (the order book's rungs) -----------------------------
// /v4/mm/get_price_ladder as of 2026-12-03 (555 rungs: ±100..±25000, +100 only),
// as runs [from, to, step] on the magnitude. The order book's band / concession
// steps are one rung on THIS ladder (poster `longer(a, n)`).
const LADDER_RUNS = [[100, 130, 1], [130, 200, 2], [200, 500, 5], [500, 1000, 10], [1000, 2000, 50], [2000, 2200, 100], [2200, 2300, 50], [2300, 2700, 100], [2700, 2800, 50], [2800, 5000, 100], [5000, 10000, 250], [10000, 25000, 500]];
const LADDER = (() => {
  const mags = new Set();
  for (const [a, b, st] of LADDER_RUNS) for (let m = a; m <= b; m += st) mags.add(m);
  const dec = (am) => am < 0 ? 1 + 100 / -am : 1 + am / 100;
  const out = [100];
  for (const m of mags) if (m > 100) { out.push(m); out.push(-m); }
  return out.sort((x, y) => dec(x) - dec(y));   // shortest (−25000) → longest (+25000)
})();
const amImp = (am) => am < 0 ? -am / (-am + 100) : 100 / (am + 100);
const LADDER_IMP = LADDER.map(amImp);
// Nearest rung by implied probability (American distance is discontinuous at
// ±100, where −100 and +100 are the same price).
function _ladderIdx(p) {
  let best = 0, bd = Infinity;
  for (let i = 0; i < LADDER_IMP.length; i++) { const d = Math.abs(LADDER_IMP[i] - p); if (d < bd) { bd = d; best = i; } }
  return best;
}
// The bettor's side one rung MORE generous (longer odds, lower implied) and LESS
// generous (shorter odds) — snapped to the ladder first, as the order book does.
function rungMoreGenerous(p, n = 1) { return amImp(LADDER[Math.min(LADDER.length - 1, _ladderIdx(p) + n)]); }
function rungLessGenerous(p, n = 1) { return amImp(LADDER[Math.max(0, _ladderIdx(p) - n)]); }
// band(): the order book lengthens its own side one rung when it is +150 or
// longer — i.e. the bettor's side (−150 or shorter, raw >= 0.6) one rung shorter.
const band = (p) => p >= 0.6 - 1e-9 ? rungLessGenerous(p) : amImp(LADDER[_ladderIdx(p)]);

// ---- per-leg ask (the order book's price for this single bet) -----------
// Rules re-read off the order book's live code 2026-12-03 (poster-service).
// args: { li, f (fair), raw (bettor-side raw consensus implied or null),
//         pin (Pinnacle's raw implied for the bettor's side or null),
//         vigged (RFQ's own per-leg fair×vig — stands in where the order
//         book's rule needs a book price we do not have; marked fallback) }
// Returns { q, rule, fallback? }, { decline, detail } (the order book would not
// list it at its own floor), or null (leg out of scope → RFQ pricing unchanged).
function legAsk({ li, f, raw, pin, vigged }) {
  if (!on() || P().obLegAskEnabled === false || !li || !(f > 0 && f < 1)) return null;
  const fam = family(li);
  if (!fam) return null;
  const mt = String(li.marketType || '');
  const p = P();
  const pct = (k, d) => (p[k] != null && Number.isFinite(Number(p[k])) ? Number(p[k]) : d) / 100;
  const evFloor = (e) => (f + e) / (1 + e);
  const rawOk = raw > 0 && raw < 1;
  const viggedOk = vigged > 0 && vigged < 1;
  let q = null, rule = null, fallback = false;
  // Raw book price, else RFQ's vigged price as a stand-in (fallback).
  const rawOr = (fn) => { if (rawOk) return fn(raw); fallback = true; return viggedOk ? vigged : null; };
  if (fam === 'nba') {
    if (isProp(li) && /^(yes|no)$/.test(sel(li))) { q = rawOr(r => Math.max(r, f)); rule = 'nba_yes_mirror'; }
    else { q = evFloor(pct('obNbaMinEvPct', 4)); rule = 'nba_ev4'; }
  } else if (fam === 'ncaab') {
    let e = pct('obNcaabMinEvPct', 4);
    if (isFullGameTotal(li) && sel(li) === 'over') e += pct('obNcaabTotalOverMarginPct', 3);
    q = evFloor(e); rule = e > 0.0401 ? 'ncaab_over_ev7' : 'ncaab_ev4';
  } else if (fam === 'golf') {
    q = evFloor(pct('obGolfMatchupMinEvPct', 4)); rule = 'golf_ev4';
  } else if (fam === 'mma') {
    q = rawOr(r => Math.max(r, 1 - (1 - f) / 1.03)); rule = 'mma_mirror';
  } else if (fam === 'soccer') {
    if (mt === 'soccer_win_3way' || mt === 'soccer_draw_3way') { q = rawOr(r => r); rule = 'soccer_3way_mirror'; }
    else { q = rawOr(r => rungMoreGenerous(r)); if (q != null) q = Math.max(q, evFloor(pct('obSoccerMinEvPct', 1.2))); rule = 'soccer_rung_ev1.2'; }
  } else if (fam === 'tennis') {
    if (mt === 'spread') return null;                       // tennis game-spread block already prices it (6% / 8%)
    q = rawOr(r => band(r) - pct('obTennisGiveBackPp', 0.25)); rule = 'tennis_band_give';
  } else if (fam === 'nhl') {
    if (isProp(li)) {
      q = rawOr(r => band(r));
      if (q != null && sel(li) === 'under') q += pct('obNhlOverLengthenPp', 0);
      rule = 'nhl_prop_mirror';
    } else if (mt === 'team_total') { q = rawOr(r => r); rule = 'nhl_tt_mirror'; }
    else if (isPeriod(li)) { q = rawOr(r => Math.max(r, evFloor(pct('obNhlPeriodMinEvPct', 3)))); rule = 'nhl_period_ev3'; }
    else {
      const pinOk = pin > 0 && pin < 1;
      if (pinOk || rawOk) q = Math.max(pinOk ? pin : raw, evFloor(pct('obNhlMinEvPct', 4)));
      else { fallback = true; q = viggedOk ? Math.max(vigged, evFloor(pct('obNhlMinEvPct', 4))) : null; }
      rule = pinOk ? 'nhl_pin_mirror_ev4' : 'nhl_mirror_ev4';
    }
  } else if (fam === 'cfb') {
    if (isProp(li)) return null;                             // CFB props are off on the order book (registration refuses them)
    q = rawOr(r => band(r)); rule = 'cfb_mirror_band';
    if (q != null && isPeriod(li) && !fallback && q < evFloor(pct('obCfbPeriodMinEvPct', 2.5))) {
      return { decline: 'ob_min_ev', detail: `CFB period line at ${(q * 100).toFixed(1)}% — order book needs ${pct('obCfbPeriodMinEvPct', 2.5) * 100}% EV on its side` };
    }
  } else { // nfl
    q = rawOr(r => rungMoreGenerous(r)); rule = 'nfl_mirror_rung';
    // Receptions UNDER (bettor) is listed from T-6h — outside T-90 at the 4% floor.
    if (q != null && mt === 'player_receptions' && sel(li) === 'under') {
      const m = minsToStart(li);
      if (m == null || m > 90) { q = Math.max(q, evFloor(pct('obNbaMinEvPct', 4))); rule = 'nfl_rec_under_ev4'; }
    }
  }
  if (!(q > 0)) return null;
  q = Math.max(q, f);                                      // never shorter than fair
  if (!(q < 0.99)) return null;
  return fallback ? { q, rule, fallback: true } : { q, rule };
}

// TD / anytime-goal scorer YES (registration mirror legs). NFL anytime / first
// TD: the order book lays the NO at the mirror of the books' YES, lengthened 3pp
// when the NO is between -999 and -300 — the bettor's YES costs raw + 3pp there.
// Last TD and NHL goal scorer: max(raw, fair), no lengthening (12/3).
function scorerYesAsk(li, raw, f) {
  if (!on() || P().obLegAskEnabled === false) return null;
  if (!(raw > 0 && raw < 1)) return null;
  const mt = String((li && li.marketType) || '');
  if (!(isTd(li) || (family(li) === 'nhl' && isGoalScorer(li)))) return null;
  let q = raw;
  if ((mt === 'player_anytime_td' || mt === 'player_1st_td') && raw >= 1 / 11 && raw <= 0.25) {
    q = raw + (P().obScorerLengthenPp != null ? P().obScorerLengthenPp : 3) / 100;
  }
  if (f > 0 && q < f) q = f;
  return q < 0.99 ? q : null;
}

// Per-ticket risk caps (RFQ's own caps, mirroring the order book's numbers):
// football legs whose order-book side is past +300 (bettor X >= 75%) → $500.
function ticketCaps(pricedLegs) {
  if (!on() || P().obEligibilityEnabled === false) return [];
  const out = [];
  const cap = P().obLongshotSideCapUsd != null ? P().obLongshotSideCapUsd : 500;
  if (cap > 0 && (pricedLegs || []).some(l => {
    const fam = family(l.lineInfo);
    return (fam === 'nfl' || fam === 'cfb') && l.fairProb >= 0.75;
  })) out.push({ cap, reason: 'ob_longshot_side_cap' });
  return out;
}

// ---- large-fill hold (the order book's only fill hold) -------------------
// >= obFillHoldUsd of our confirmed leg risk on one line (props: one player)
// inside obFillHoldWindowSec → that line / player declines for obFillHoldSec.
const _fills = new Map();   // key -> [{t, risk}]
const _holds = new Map();   // key -> until ms
function _keys(li) {
  const ks = [];
  if (li && li.lineId != null) ks.push('L:' + li.lineId);
  if (li && isProp(li) && li.playerName) ks.push('P:' + (li.sport || '') + '|' + String(li.playerName).toLowerCase());
  return ks;
}
function recordFill(legs, ticketRisk, nowMs) {
  if (!on() || P().obFillHoldEnabled === false) return [];
  const now = nowMs || Date.now();
  const p = P();
  const thr = p.obFillHoldUsd != null ? p.obFillHoldUsd : 1000;
  const win = (p.obFillHoldWindowSec != null ? p.obFillHoldWindowSec : 120) * 1000;
  const hold = (p.obFillHoldSec != null ? p.obFillHoldSec : 300) * 1000;
  const held = [];
  const fairs = (legs || []).map(l => Number(l.fairProb) || 0);
  (legs || []).forEach((l, i) => {
    const li = l.lineInfo || l;
    if (!family(li)) return;
    // Leg risk = ticket risk × P(other legs win) — the same attribution the
    // per-line exposure uses: what this line's outcome actually decides.
    const others = fairs.reduce((p2, x, j) => (j === i || !(x > 0)) ? p2 : p2 * x, 1);
    const risk = (Number(ticketRisk) || 0) * others;
    for (const k of _keys(li)) {
      const arr = (_fills.get(k) || []).filter(x => now - x.t <= win);
      arr.push({ t: now, risk });
      _fills.set(k, arr);
      const sum = arr.reduce((s, x) => s + x.risk, 0);
      if (sum >= thr) { _holds.set(k, now + hold); held.push(k); }
    }
  });
  return held;
}
function holdFor(li, nowMs) {
  const now = nowMs || Date.now();
  let until = 0;
  for (const k of _keys(li)) {
    const u = _holds.get(k);
    if (u && u > now && u > until) until = u;
  }
  return until || null;
}
function _resetForTest() { _fills.clear(); _holds.clear(); }

function status() {
  const now = Date.now();
  const holds = [...(_holds.entries())].filter(([, u]) => u > now).map(([k, u]) => ({ key: k, secLeft: Math.round((u - now) / 1000) }));
  return {
    enabled: on(),
    cutoffSec: Object.assign({}, DEFAULT_CUTOFF, P().obStartCutoffSec || {}),
    windowsMin: Object.assign({}, DEFAULT_WINDOWS, P().obWindows || {}),
    holds,
  };
}

module.exports = {
  family, fairFamily, isProp, isCountProp, cutoffSec, windowMin, registrationRefusal, legGate, legAsk, scorerYesAsk,
  ticketCaps, recordFill, holdFor, status, _resetForTest,
  rungMoreGenerous, rungLessGenerous, band, LADDER,
  DEFAULT_CUTOFF, DEFAULT_WINDOWS,
};
