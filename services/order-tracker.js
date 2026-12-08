const log = require('./logger');
const db = require('./db');
const templateExposure = require('./template-exposure');
const parlaySettlement = require('./parlay-settlement');

// ---------------------------------------------------------------------------
// IN-MEMORY ORDER STORE (backed by Supabase for persistence)
// ---------------------------------------------------------------------------

const orders = {}; // keyed by parlayId
const ordersByUuid = {}; // secondary index: orderUuid → parlayId

// ---------------------------------------------------------------------------
// MARKET INTELLIGENCE — tracks all matched parlays across all SPs
// ---------------------------------------------------------------------------
const matchedParlays = []; // array of { parlayId, matchedOdds, matchedStake, legs, matchedAt, weQuoted, ourOdds, outcome }
// Network fills on events we have NO registered line for (the 7/23 dark-game
// class of miss). Per-event counters + session totals, surfaced on
// /market-intel and log.error-alerted (throttled) in recordMatchedParlay.
const _unquotedNetworkFills = { totalFills: 0, totalStake: 0, byEvent: {} };
// Tie-break diagnostics: when we lose an auction AT OUR OWN PRICE (tied_lost)
// versus when we canonically win, record our submit latency. Accumulated over
// days this answers whether submit speed decides equal-price ties (19% of
// lost bids in the 7/24 sample had equal-or-better prices). Bounded buffers.
const _tieBreakStats = {
  tiedLost: { n: 0, latencies: [] },
  won: { n: 0, latencies: [] },
};
// Equal-price ("tie") test for a matched parlay vs our own quote.
//
// SIGN CONVENTIONS — the trap this helper exists to close (fixed 2026-08-03):
//   * `matchedOdds`, the raw param PX sends on order.matched, is SP-SIDE.
//   * `entry.matchedAmericanOdds` = -matchedOdds is BETTOR-SIDE, and is what
//     db.js:375 persists into the matched_odds column (db.js:422 reads it back
//     unchanged).
//   * `ourQuote.offeredOdds` is BETTOR-SIDE.
// So a tie is only meaningful once BOTH sides are bettor-side.
//
// Before this helper the two call sites disagreed and BOTH were wrong:
//   live path     compared the SP-side raw value with SUBTRACTION, so a true
//                 tie computed as -2x the price (ours +285 vs raw -285 ->
//                 delta -570) and never fell inside the tolerance. Result:
//                 `tied_lost` was unreachable — 2 rows all-time, both
//                 artifacts — and _recordTieBreakSample never fired, so
//                 /market-intel tieBreakDiagnostics sat at n=0 forever.
//   backfill path compared the BETTOR-side value with ADDITION (its comment
//                 claimed the field was SP-side), so it had the mirror-image
//                 bug: a true tie computed as 2x the price.
//
// Impact was reporting, not bidding: ~2,690 of our OWN wins per 30d were
// mislabelled `other_sp`, understating quoteWinRate (13% shown vs ~17.4%
// actual — 2,000 held fills of 11,489 quoted-and-matched parlays).
const ODDS_TIE_TOL = 5; // American odds — generous, absorbs minor PX drift
function _isOddsTie(bettorSideMatchedOdds, offeredOdds) {
  if (bettorSideMatchedOdds == null || offeredOdds == null) return false;
  const a = Number(bettorSideMatchedOdds), b = Number(offeredOdds);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= ODDS_TIE_TOL;
}
/** Raw PX order.matched odds (SP-side) -> bettor-side, matching offeredOdds. */
function _toBettorSideOdds(rawMatchedOdds) {
  return rawMatchedOdds == null ? null : -Number(rawMatchedOdds);
}

function _recordTieBreakSample(bucket, ourQuote) {
  try {
    const lat = ourQuote && ourQuote.meta && ourQuote.meta.submitLatencyMs;
    const b = _tieBreakStats[bucket];
    b.n++;
    if (lat != null && Number.isFinite(lat)) {
      b.latencies.push(lat);
      if (b.latencies.length > 500) b.latencies.shift();
    }
  } catch (_) { /* diagnostics only */ }
}
const marketStats = {
  totalMatched: 0,
  weQuoted: 0,
  weWon: 0,
  // weLost: kept for back-compat with historical DB rows, but no longer
  // incremented. Per Alec (PX): order.matched events are private and only
  // fire on our own wins; we cannot observe losses via this path. Any
  // legacy 'lost' entries loaded from DB are misclassified wins from the
  // pre-fix era. Downstream aggregations filter them out.
  weLost: 0,
  missedNoQuote: 0, // matched event received for a parlay we didn't quote (rare)
};

// Session-only fill-rate counters. The orders map is NOT a reliable
// denominator for fill rate: loadFromDb skips the 50K+ unfilled 'quoted'
// rows, so the orders map is heavily biased toward historical fills →
// every fill-rate computation over it rounds near 100%.
//
// These counters track only quotes submitted and fills received THIS
// SESSION (reset on each boot). Keyed by rawSport|legCount so the
// frontend can canonicalize + bucket however it wants.
//
// Shape: sessionFillBuckets['basketball_nba|2'] = { submitted: 5, filled: 2 }
//        sessionFillBuckets['Multi|3']           = { submitted: 10, filled: 1 }
const sessionFillBuckets = {};
// Rolling timestamped event log so the dashboard can aggregate fill
// rates over windows wider than the current session (24h / 7d / 30d).
// Entries: { t: ms, key: 'rawSport|legCount', kind: 'submit' | 'fill' }.
// Capped at MAX_FILL_BUCKET_EVENTS and pruned to FILL_BUCKET_WINDOW_MS
// on each write so memory stays bounded (~60B * 300k ≈ 18MB worst case).
// Restarts wipe this — windows that cross a restart will be partial.
const fillBucketEvents = [];
const FILL_BUCKET_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FILL_BUCKET_EVENTS = 300000;
function pruneFillBucketEvents() {
  const cutoff = Date.now() - FILL_BUCKET_WINDOW_MS;
  let dropTo = 0;
  while (dropTo < fillBucketEvents.length && fillBucketEvents[dropTo].t < cutoff) dropTo++;
  if (dropTo > 0) fillBucketEvents.splice(0, dropTo);
  if (fillBucketEvents.length > MAX_FILL_BUCKET_EVENTS) {
    fillBucketEvents.splice(0, fillBucketEvents.length - MAX_FILL_BUCKET_EVENTS);
  }
}
function fillBucketKeys(legs) {
  const rawSports = [...new Set((legs || []).map(l => l.sport).filter(Boolean))];
  const key = rawSports.length === 0 ? 'Unknown'
    : rawSports.length === 1 ? rawSports[0]
    : 'Multi';
  const legCount = (legs || []).length;
  return [key + '|' + legCount];
}
function recordFillBucketSubmission(legs) {
  const now = Date.now();
  for (const k of fillBucketKeys(legs)) {
    if (!sessionFillBuckets[k]) sessionFillBuckets[k] = { submitted: 0, filled: 0 };
    sessionFillBuckets[k].submitted++;
    fillBucketEvents.push({ t: now, key: k, kind: 'submit' });
  }
  pruneFillBucketEvents();
}
function recordFillBucketFill(legs) {
  const now = Date.now();
  for (const k of fillBucketKeys(legs)) {
    if (!sessionFillBuckets[k]) sessionFillBuckets[k] = { submitted: 0, filled: 0 };
    sessionFillBuckets[k].filled++;
    fillBucketEvents.push({ t: now, key: k, kind: 'fill' });
  }
  pruneFillBucketEvents();
}

/**
 * Back-fill fillBucketEvents from Supabase on boot so the 24h/7d/30d
 * heatmap timeframes work across restarts. Pulls every parlay_orders
 * row with quoted_at in the window (includes unfilled 'quoted' rows
 * that loadFromDb skips) and replays them as synthetic submit + fill
 * events. Does NOT touch sessionFillBuckets — that stays session-scoped.
 */
let _fillBucketBackfilled = false;
async function backfillFillBucketEvents() {
  if (!db.isEnabled()) return;
  if (_fillBucketBackfilled) return; // a deferred merge-load must not replay history twice
  const cutoffIso = new Date(Date.now() - FILL_BUCKET_WINDOW_MS).toISOString();
  const rows = await db.loadFillBucketRowsSince(cutoffIso);
  if (!rows || rows.length === 0) return;
  _fillBucketBackfilled = true;
  const FILLED_STATUSES = new Set(['confirmed', 'settled_won', 'settled_lost', 'settled_push', 'settled_void']);
  let submits = 0, fills = 0;
  const historical = [];
  for (const row of rows) {
    const keys = fillBucketKeys(row.legs);
    const qt = row.quotedAt ? new Date(row.quotedAt).getTime() : null;
    if (qt && !Number.isNaN(qt)) {
      // A SAMPLED unfilled quote (QUOTE_PERSIST_SAMPLE) stands for 1/rate
      // quotes; replay it that many times so the submit denominator — and
      // therefore the fill rate — stays unbiased.
      const w = Math.max(1, Math.round(typeof db.quoteRowWeight === 'function' ? db.quoteRowWeight(row) : 1));
      for (const k of keys) { for (let i = 0; i < w; i++) historical.push({ t: qt, key: k, kind: 'submit' }); submits += w; }
    }
    if (FILLED_STATUSES.has(row.status)) {
      const ft = row.confirmedAt ? new Date(row.confirmedAt).getTime() : qt;
      if (ft && !Number.isNaN(ft)) {
        for (const k of keys) { historical.push({ t: ft, key: k, kind: 'fill' }); fills++; }
      }
    }
  }
  historical.sort((a, b) => a.t - b.t);
  // Prepend historical, keep any session events that already accumulated
  // during boot (unlikely but guard against races).
  fillBucketEvents.unshift(...historical);
  fillBucketEvents.sort((a, b) => a.t - b.t);
  pruneFillBucketEvents();
  log.info('Tracker', `Backfilled fill-bucket events: ${submits} submits + ${fills} fills from ${rows.length} rows`);
}

// ---------------------------------------------------------------------------
// DECLINE TRACKING
// ---------------------------------------------------------------------------
const declineStats = {
  total: 0,
  reasons: {}, // { 'unknown legs': count, 'no fair value': count, etc. }
  unknownSports: {}, // { 'Soccer': count, 'unknown': count } — sports from unknown legs
  nearMisses: [], // RFQs where all legs were known but couldn't price (no fair value)
  // Rolling log of recent declines for the alert banner
  recent: [], // { reason, detail, time, parlayId }
  // Granular unknown leg categorization
  unknownLegCategories: {
    // category -> { count, bySport: { sport: count }, byResolveReason: { reason: count }, sampleLegs: [] }
    // Categories: player_prop, alt_line, alt_spread, alt_total, team_total, other_line, unknown
  },
  // PX market types we don't support — logged when a line_id is found in an
  // unsupported market.type during resolveUnknownLine. Lets us see exactly what
  // bettors are trying to price that we're declining wholesale.
  // key = marketType + '|' + marketName
  unsupportedMarkets: {},
  // Rolling log of full decline events with timestamps so /decline-audit can
  // filter by time window (last 5 min, last hour, etc) rather than only
  // returning all-session cumulative stats. Max 5000 entries keeps memory
  // bounded at ~2.5 MB.
  recentDeclineEvents: [],
};
const MAX_DECLINE_EVENTS = 5000;

function recordUnsupportedMarket(info) {
  if (!info || !info.marketType) return;
  const key = info.marketType + '|' + (info.marketName || '');
  if (!declineStats.unsupportedMarkets[key]) {
    declineStats.unsupportedMarkets[key] = {
      marketType: info.marketType,
      marketName: info.marketName || null,
      count: 0,
      sports: {}, // sport → count
      sampleEvents: [], // up to 5 event names
      firstSeen: new Date().toISOString(),
      lastSeen: null,
    };
  }
  const entry = declineStats.unsupportedMarkets[key];
  entry.count++;
  entry.lastSeen = new Date().toISOString();
  if (info.sport) entry.sports[info.sport] = (entry.sports[info.sport] || 0) + 1;
  if (info.eventName && !entry.sampleEvents.includes(info.eventName) && entry.sampleEvents.length < 5) {
    entry.sampleEvents.push(info.eventName);
  }
}
// Limit-related reasons — these are the ones we alert on (user-controllable).
// Player/series/per-parlay added 2026-05-17 after a regression: the 2026-05-01
// K-prop consolidation introduced the underscore-cased 'player_exposure_cap'
// (since renamed to 'player exposure limit' to match the team/game pattern)
// which never matched this set, so player-prop cap declines fired phone
// notifications via push.notifyCapHit('player', …) but the web limit-alert
// banner silently filtered them out. Series and per-parlay-risk were never
// in the set at all — same gap, smaller blast radius.
const LIMIT_REASONS = new Set([
  'team exposure limit',
  'game exposure limit',
  'leg exposure limit',
  'player exposure limit',
  'series exposure limit',
  'per-parlay risk limit',
  'portfolio drawdown limit',
  'too many legs',
]);
// ---------------------------------------------------------------------------
// EXPOSURE-LIMIT DECLINE TRACKING — structured data about parlays declined
// because they'd exceed team/game/portfolio exposure limits. Lets us see how
// often large-payout parlays are coming through PX that we can't take on.
// ---------------------------------------------------------------------------
const exposureLimitStats = {
  total: 0,
  byReason: {}, // { 'team exposure limit': count, 'game exposure limit': count, ... }
  // Size buckets based on the estimated payout (estPayout × leg probs)
  // At quote time we only have estPayout (maxRiskPerParlay); at confirm time
  // we have the actual stake. We track both scenarios.
  bySizeBucket: {
    'under_1k': 0,
    '1k_5k': 0,
    '5k_10k': 0,
    '10k_50k': 0,
    '50k_plus': 0,
  },
  // Recent entries with full detail (cap at 200)
  recent: [],
  // Confirm-time rejections have actual stakes — tracked separately
  confirmTimeRejections: {
    total: 0,
    bySizeBucket: { 'under_1k': 0, '1k_5k': 0, '5k_10k': 0, '10k_50k': 0, '50k_plus': 0 },
    recent: [], // { parlayId, stake, reason, violations, time }
  },
};

function getSizeBucket(amount) {
  if (amount < 1000) return 'under_1k';
  if (amount < 5000) return '1k_5k';
  if (amount < 10000) return '5k_10k';
  if (amount < 50000) return '10k_50k';
  return '50k_plus';
}

// Reject reasons from risk checks at confirmation time
const rejectStats = {
  total: 0,
  reasons: {}, // { 'risk $123 > max $100': count }
  recent: [], // { reason, time, parlayId }
};
// Per-parlay decline lookup — lets us explain "No quote" outcomes in matched parlays
const declinesByParlayId = {}; // { parlayId: { reason, unknownLineIds, unknownDetails, declinedAt } }
const MAX_DECLINE_ENTRIES = 50000;
const declineIdOrder = []; // FIFO to cap memory

// ---------------------------------------------------------------------------
// NET EXPOSURE TRACKING — tracks risk per game, accounting for collected stakes
// ---------------------------------------------------------------------------
// Stores all confirmed parlay legs grouped by pxEventId (game)
// Net exposure = weighted payouts owed - stakes collected from offsetting positions
const gameExposure = {};  // keyed by pxEventId
// Legacy team exposure kept for backward compat with dashboard
const exposure = {};
// Phase 2 prop exposure — per-pitcher aggregate risk across all confirmed
// parlays containing a player_strikeouts leg for that pitcher's game.
// Key: `${pxEventId}|${normalizedPlayerName}`. Risk = sum of full
// confirmedStake from each containing parlay (overly cautious; refined
// later if needed). Used by checkPitcherExposure to gate new RFQs against
// the per-pitcher cap. Parallel to gameExposure / exposure — does NOT
// participate in the netExposure offsetting model.
const pitcherExposure = {};

// Per-player aggregate exposure for the new Phase-2 prop launch types
// (NBA points/rebounds/assists/threes_made, NHL shots_on_goal, etc.).
// Keyed by `${sport}|${normalizedPlayerName}` so the same player's
// exposure across multiple prop types within a sport rolls up to one
// number. Critical for cross-prop concentration: CJ McCollum points +
// rebounds + threes parlays all sum into one McCollum line.
//
// Parallel to pitcherExposure (which stays narrowly scoped to MLB
// player_strikeouts) — the K-prop pattern is preserved for backward
// compat. Eventually consolidate; for now they coexist cleanly.
const playerExposure = {};

// ---------------------------------------------------------------------------
// PENDING EXPOSURE — reservations for quotes not yet confirmed.
// Closes the race window where N identical RFQs all pass shouldDecline
// concurrently because none of them has been confirmed (and so added to
// `exposure`) yet. Each quote immediately reserves its worst-case risk
// against the per-team and per-game buckets; the reservation is released
// when the quote is confirmed (and replaced by real exposure), rejected,
// or expires (offerValidSeconds).
// Shape: { [parlayId]: { expiresAt, teamKeys:[{key, risk}], gameKeys:[{key, risk}] } }
// ---------------------------------------------------------------------------
const pendingExposure = {};

// ---------------------------------------------------------------------------
// RECENT LEG SIGNATURES — identical leg-sets inside a short window.
//
// 2026-09-26 rework. The window used to DECLINE every identical re-send, on
// the theory that bettors farm a parlay by re-submitting faster than our
// exposure updates. Measured that day, the re-send is the REAL ORDER: bettors
// preview (RFQ #1) then place (RFQ #2, median ~2.7s later). Over 704 same-leg-set
// pairs the first RFQ filled 3 times and the second 128 times — the dedup took
// us out of the placement RFQ, not a farming re-submit. The farming race it
// guarded is now closed at CONFIRM (exact team/game/line caps with in-flight
// confirm reservations, plus the template confirm cooldown that rejects a
// second confirm of the same signature), so a re-send is re-priced instead.
// The superseded preview quote's quote-time reservations are released so our
// own preview can't push the real order into the template ramp.
// Flood guard: at most DEDUP_MAX_REQUOTES re-quotes per signature per window
// (default 1: preview + place). 0 restores the old decline-every-repeat.
// Shape: { [sigKey]: { ts, parlayId, creatorId, requotes } }
// ---------------------------------------------------------------------------
const recentParlaySignatures = {};
const DEDUP_WINDOW_MS = 5 * 1000; // 5s: the preview→place gap is ~2.7s median

function parlayLegSignature(legs) {
  if (!legs || legs.length === 0) return null;
  const ids = legs
    .map(l => String(l.line_id || l.lineId || l))
    .sort();
  return ids.join('|');
}

// Pure read. Returns null when this leg-set was not quoted inside the window,
// else { ageMs, priorParlayId, requotes } where requotes = re-quotes already
// made for it inside the window (0 after the first quote).
function checkRecentDuplicate(legs) {
  const sig = parlayLegSignature(legs);
  if (!sig) return null;
  const now = Date.now();
  // Opportunistic cleanup
  for (const [k, v] of Object.entries(recentParlaySignatures)) {
    if (now - v.ts > DEDUP_WINDOW_MS) delete recentParlaySignatures[k];
  }
  const last = recentParlaySignatures[sig];
  if (last && now - last.ts < DEDUP_WINDOW_MS) {
    return { ageMs: now - last.ts, priorParlayId: last.parlayId || null, priorCreatorId: last.creatorId || null, requotes: last.requotes || 0 };
  }
  return null;
}

function recordParlaySignature(legs, parlayId = null, creatorId = null) {
  const sig = parlayLegSignature(legs);
  if (!sig) return;
  const now = Date.now();
  const prev = recentParlaySignatures[sig];
  const inWindow = prev && now - prev.ts < DEDUP_WINDOW_MS;
  recentParlaySignatures[sig] = {
    ts: now,
    parlayId: parlayId || null,
    creatorId: creatorId || null,
    requotes: inWindow ? (prev.requotes || 0) + 1 : 0,
  };
}

// Release a quote's quote-time reservations (exposure pending + template ramp
// slot). Used when its RFQ is superseded by an identical re-send, and when
// another SP fills it — in both cases the offer can no longer turn into OUR
// fill through this RFQ, so holding its slots only throttles live quotes. If
// it somehow still confirms, the confirm path's exact caps and the template
// confirm cooldown are the guard (neither reads these reservations).
function releaseQuoteReservations(parlayId) {
  if (!parlayId) return;
  try { releasePending(parlayId); } catch (_) { /* best-effort */ }
  try { templateExposure.releasePending(parlayId); } catch (_) { /* best-effort */ }
}

// Running stats
const stats = {
  totalQuotes: 0,
  totalConfirmations: 0,
  totalRejections: 0,
  totalSettlements: 0,
  totalWins: 0,
  totalLosses: 0,
  runningPnL: 0,
  startedAt: new Date().toISOString(),
  // Session-only counters: only incremented by live WS events, never by
  // reconciliation or DB rebuild.  Gives an accurate fill rate for this uptime window.
  sessionQuotes: 0,
  sessionFills: 0,
};

// ---------------------------------------------------------------------------
// RECORD FUNCTIONS
// ---------------------------------------------------------------------------

/**
 * Compute per-team + per-game risk reservations for a quote.
 * Uses the SAME key construction as addExposure (team+event+date) so that
 * checkExposureLimits sees consistent totals across real + pending.
 */
// A PROP-containing parlay's true worst case is bounded by the prop parlay
// cap — use it (when set) instead of the generic worst-case estimate for
// prop LINE-key accounting. Lazy config require matches the module's other
// config reads (circular-import safety during bootstrap).
function _propRawRisk(worstCaseRisk) {
  try {
    const { config } = require('../config');
    const cap = config?.pricing?.maxRiskPerParlayWithProp;
    if (Number.isFinite(cap) && cap > 0) return Math.min(worstCaseRisk, cap);
  } catch { /* config unavailable — fall through to the generic estimate */ }
  return worstCaseRisk;
}

function buildPendingReservation(legs, worstCaseRisk, offerValidSeconds) {
  if (!legs || legs.length === 0) return null;
  // 2026-05-14: Always track BOTH weighted (`risk`) AND raw (`rawRisk`)
  // per team key so checkExposureLimits can enforce a weighted PRIMARY
  // cap (`MAX_EXPOSURE_PER_TEAM`) and a separate raw HARD-CAP
  // (`MAX_RAW_EXPOSURE_PER_TEAM`) simultaneously. The `useRawPerTeamExposure`
  // flag now only controls which figure drives the *primary* cap check;
  // the raw hard-cap operates independently. Game-key risk stays weighted
  // — game cap is still a joint-outcome model.
  const teamKeys = [];
  const gameKeys = [];
  const pitcherKeys = [];
  const legKeys = [];
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    const li = leg.lineInfo || leg;
    const eventId = li.pxEventId;
    const gameDate = li.startTime ? new Date(li.startTime).toISOString().substring(0, 10) : '';
    let eventSuffix = eventId ? (eventId + '|' + gameDate) : null;
    if (!eventSuffix) {
      const opp = normalizeExposureKey((li.homeTeam || '') + (li.awayTeam || ''));
      eventSuffix = (opp || '') + '|' + (gameDate || 'noevent');
    }
    // Weighted by other-legs fair prob (for game-cap path and the
    // primary weighted team-cap check).
    let otherProb = 1;
    for (let j = 0; j < legs.length; j++) {
      if (j === i) continue;
      const ol = legs[j];
      const oli = ol.lineInfo || ol;
      otherProb *= (ol.fairProb || oli.fairProb || 0.5);
    }
    const weightedRisk = worstCaseRisk * otherProb;

    // Per-team key — store both weighted and raw so the cap-check path
    // can enforce both gates with O(1) lookups.
    const teamName = li.teamName || li.team || li.homeTeam || li.awayTeam || 'unknown';
    const teamKey = normalizeExposureKey(teamName);
    if (teamKey) {
      teamKeys.push({
        key: teamKey + '|' + eventSuffix,
        risk: weightedRisk,
        rawRisk: worstCaseRisk,
      });
    }
    // Per-game key
    const gameKey = eventId ? (eventId + '|' + gameDate) : ('syn_' + eventSuffix);
    gameKeys.push({ key: gameKey, risk: weightedRisk });
    // Per-pitcher key (only player_strikeouts legs). Use FULL worstCaseRisk
    // — not the otherProb-weighted version — to match addExposure's
    // pitcher-tracking semantics (which uses raw payout, not weighted).
    // checkPitcherExposure compares wouldBe against maxPerPitcher with
    // unweighted risk, so the pending side must match.
    // Dual-field read (2026-08-11 review): the live RFQ call site passes
    // meta-shaped legs whose field is `market`, not `marketType` — the
    // single-field read left pitcherKeys empty from the RFQ path, so
    // pitcher pending exposure always read $0 during the offer window.
    if ((li.marketType || li.market) === 'player_strikeouts') {
      const pkey = pitcherKeyForLeg(li);
      if (pkey) {
        pitcherKeys.push({ key: pkey, risk: worstCaseRisk });
      }
    }
    // Per-LINE key — PROP legs ONLY (2026-08-13). The prop quote path reads
    // pending line risk (prop estimates are accurate: bounded by
    // maxRiskPerParlayWithProp). Team lines deliberately emit NO pending
    // entry: their reservations would carry the generic $5K estimate
    // (~100x a retail fill) and any future reader summing them against the
    // line cap would quote-dark every popular line — team-line screening
    // reads open risk + in-flight CONFIRM reservations (actual stakes),
    // and exact enforcement happens at confirm time.
    const lkey = legExposureKey(li);
    if (lkey) {
      const isPropLine = /^(player_|pitcher_|hitter_|batter_)/.test(String(li.marketType || li.market || ''));
      if (isPropLine) legKeys.push({ key: lkey, risk: _propRawRisk(worstCaseRisk) });
    }
  }
  return {
    expiresAt: Date.now() + (offerValidSeconds || 120) * 1000,
    teamKeys,
    gameKeys,
    pitcherKeys,
    legKeys,
  };
}

// Reverse indices for O(1) lookup of pending risk by team or game key.
// Maintained in sync with pendingExposure mutations (reservePending,
// releasePending, opportunistic expiry cleanup). Keeps getPendingTeamRisk
// and getPendingGameRisk constant-time instead of O(P × K) scans.
//
// Pre-fix (2026-04-25): per-RFQ exposure check called these helpers N×2
// times (per leg, per cap), each scanning all pending reservations. With
// 50 in-flight quotes × 4 keys each × 4 legs × 2 caps = 1,600 string
// comparisons per quote — 1ms+ on the hot path. Indices flatten this to
// O(N×2) hash lookups regardless of pending volume.
const pendingTeamRiskByKey = new Map(); // key → running WEIGHTED risk total
// Parallel raw-risk index — feeds the optional MAX_RAW_EXPOSURE_PER_TEAM
// hard-cap check. Maintained in lockstep with pendingTeamRiskByKey from
// the same reservation records (each team key carries both `risk` and
// `rawRisk`). Lookup-only readers should use getPendingTeamRawRisk().
const pendingTeamRawRiskByKey = new Map(); // key → running RAW risk total
const pendingGameRiskByKey = new Map(); // key → running risk total
// Per-pitcher pending index. Mirror of the team/game indices, added
// 2026-04-27 to close the K-prop quote-time race window where N
// concurrent RFQs all read pitcherExposure[key].risk == 0 (because none
// have confirmed yet) and all pass the per-pitcher cap. With this index
// the first reservation increments it; the next checkPitcherExposure
// reads real + pending and declines correctly.
const pendingPitcherRiskByKey = new Map(); // key → running risk total
// Same race-protection lane for the generic playerExposure (Phase-2
// prop launch types). Mirrors pitcher pending logic exactly — see
// reservePending / checkPlayerExposure for the read side.
const pendingPlayerRiskByKey = new Map(); // key → running risk total
// Per-LINE pending index. The team/game/player caps all key on an entity, so a
// counterparty that pairs ONE repeated line with many DIFFERENT partners never
// concentrates in any of them — each ticket lands in a different team bucket and
// a different game bucket while the repeated line accumulates unchecked.
// Observed 2026-08-05: creator f88b95dc sent 998 quotes covering 573 distinct
// leg-sets, with a single line (Kamilla Cardoso rebounds 7.5) in 357 of them,
// and built $3,654 of raw risk on one pitcher's strikeout line across 8 tickets.
const pendingLegRiskByKey = new Map(); // key → running RAW risk total (PROP legs only since 2026-08-13 — team-line quote screening reads open + confirm reservations instead)

function _addToIndex(idx, key, risk) {
  idx.set(key, (idx.get(key) || 0) + risk);
}
function _subFromIndex(idx, key, risk) {
  const v = (idx.get(key) || 0) - risk;
  if (v <= 1e-6) idx.delete(key);
  else idx.set(key, v);
}
function _applyReservationToIndices(reservation, sign) {
  if (!reservation) return;
  for (const tk of reservation.teamKeys || []) {
    if (sign > 0) {
      _addToIndex(pendingTeamRiskByKey, tk.key, tk.risk);
      if (tk.rawRisk != null) _addToIndex(pendingTeamRawRiskByKey, tk.key, tk.rawRisk);
    } else {
      _subFromIndex(pendingTeamRiskByKey, tk.key, tk.risk);
      if (tk.rawRisk != null) _subFromIndex(pendingTeamRawRiskByKey, tk.key, tk.rawRisk);
    }
  }
  for (const gk of reservation.gameKeys || []) {
    if (sign > 0) _addToIndex(pendingGameRiskByKey, gk.key, gk.risk);
    else _subFromIndex(pendingGameRiskByKey, gk.key, gk.risk);
  }
  for (const pk of reservation.pitcherKeys || []) {
    if (sign > 0) _addToIndex(pendingPitcherRiskByKey, pk.key, pk.risk);
    else _subFromIndex(pendingPitcherRiskByKey, pk.key, pk.risk);
  }
  for (const pk of reservation.playerKeys || []) {
    if (sign > 0) _addToIndex(pendingPlayerRiskByKey, pk.key, pk.risk);
    else _subFromIndex(pendingPlayerRiskByKey, pk.key, pk.risk);
  }
  for (const lk of reservation.legKeys || []) {
    if (sign > 0) _addToIndex(pendingLegRiskByKey, lk.key, lk.risk);
    else _subFromIndex(pendingLegRiskByKey, lk.key, lk.risk);
  }
}

function reservePending(parlayId, reservation) {
  if (!reservation) return;
  // If parlayId already had a reservation, retire it first so indices
  // don't double-count (defensive — caller shouldn't re-reserve).
  if (pendingExposure[parlayId]) {
    _applyReservationToIndices(pendingExposure[parlayId], -1);
  }
  pendingExposure[parlayId] = reservation;
  _applyReservationToIndices(reservation, +1);
  // Opportunistic cleanup of expired reservations — also updates indices.
  const now = Date.now();
  for (const [pid, res] of Object.entries(pendingExposure)) {
    if (res.expiresAt < now) {
      _applyReservationToIndices(res, -1);
      delete pendingExposure[pid];
    }
  }
}

function releasePending(parlayId) {
  const res = pendingExposure[parlayId];
  if (res) _applyReservationToIndices(res, -1);
  delete pendingExposure[parlayId];
}

/**
 * Sum of all in-flight (non-expired) pending risk for a given team+event key.
 * Called by checkExposureLimits to include pending reservations in the total.
 * O(1) via reverse index. Expired entries are pruned lazily on the next
 * reservePending call — small over-count window is acceptable (next quote
 * triggers cleanup; expiry windows are typically 60-120s).
 */
function getPendingTeamRisk(teamEventKey) {
  return pendingTeamRiskByKey.get(teamEventKey) || 0;
}

/**
 * Sum of in-flight RAW (un-weighted) pending risk for a team+event key.
 * Used only by the MAX_RAW_EXPOSURE_PER_TEAM hard-cap path; the primary
 * weighted cap uses getPendingTeamRisk.
 */
function getPendingTeamRawRisk(teamEventKey) {
  return pendingTeamRawRiskByKey.get(teamEventKey) || 0;
}

function getPendingGameRisk(gameKey) {
  return pendingGameRiskByKey.get(gameKey) || 0;
}

function getPendingLegRisk(legKey) {
  return pendingLegRiskByKey.get(legKey) || 0;
}

/**
 * Stable identity for ONE tradeable line. Prefers PX's lineId, which is exactly
 * the market+selection+line we are repeatedly laying. Falls back to
 * team|market|line so legs that arrive without a lineId (reconstructed rows)
 * still concentrate into a bucket rather than silently escaping the cap.
 * Date-suffixed so the same line on a later day is a fresh bucket.
 */
function legExposureKey(li) {
  if (!li) return null;
  const day = li.startTime ? new Date(li.startTime).toISOString().substring(0, 10) : '';
  const id = li.lineId || li.line_id;
  if (id) return 'L:' + id + '|' + day;
  const team = normalizeExposureKey(li.teamName || li.team || '');
  const mkt = String(li.marketType || li.market || '').toLowerCase();
  if (!team && !mkt) return null;
  return 'S:' + team + '|' + mkt + '|' + (li.line != null ? li.line : '') + '|' + (day || 'noevent');
}

// Game-exposure-decline snapshot buffer. When checkGameExposure declines
// an RFQ, pending reservations contributing to the cap are gone after
// offerValidSeconds (~120s default) — the operator has no way to see
// what stacked up unless they hit /debug/pending-game-legs IMMEDIATELY.
// Snapshot the contributing pending reservations at decline time and
// keep them for 30 min so the diagnostic endpoint can surface them well
// after the live data has expired. In-memory only; cleared on restart.
const declineSnapshots = []; // [{ declinedAt, gameKey, gameName, currentNet, pendingNetRaw, newRiskRaw, maxPerGame, pendingReservations[] }]
const DECLINE_SNAPSHOT_TTL_MS = 30 * 60 * 1000;
const DECLINE_SNAPSHOT_LIMIT = 200;

function _pruneDeclineSnapshots(now) {
  const cutoff = now - DECLINE_SNAPSHOT_TTL_MS;
  while (declineSnapshots.length && declineSnapshots[0].declinedAt < cutoff) declineSnapshots.shift();
  while (declineSnapshots.length > DECLINE_SNAPSHOT_LIMIT) declineSnapshots.shift();
}

function _captureGameDeclineSnapshot(gameKey, gameName, currentNet, confirmingRisk, newRiskRaw, maxPerGame, mode = 'quote', excludeParlayId = null) {
  const now = Date.now();
  // Since 2026-09-26 the game cap reads confirmed + in-flight CONFIRMS, not
  // quote reservations — so the contributors worth showing are the confirms.
  const captured = _liveConfirming(confirmingGameRisk, gameKey)
    .filter(e => !excludeParlayId || e.parlayId !== excludeParlayId)
    .filter(e => !_confirmingLanded(e.parlayId))
    .map(e => ({ parlayId: e.parlayId, weightedRiskRaw: e.weighted, reservedAt: e.at }));
  const pendingNetRaw = confirmingRisk; // legacy field name kept for the /debug endpoint
  declineSnapshots.push({
    mode,
    declinedAt: now,
    gameKey,
    gameName,
    currentNet: Math.round(currentNet * 100) / 100,
    pendingNetRaw: Math.round(pendingNetRaw * 100) / 100,
    newRiskRaw: Math.round(newRiskRaw * 100) / 100,
    maxPerGame,
    pendingReservations: captured,
  });
  _pruneDeclineSnapshots(now);
}

/**
 * Build the same {team, market, line, ...} leg view that the live endpoint
 * returns, given a parlayId. Returns null if the order is gone (rare —
 * orders[] persists across status transitions).
 */
function _legsForParlay(parlayId) {
  const order = orders[parlayId];
  if (!order) return null;
  const legsRaw = order.legs || (order.meta && order.meta.legs) || [];
  return {
    order,
    legs: legsRaw.map(l => ({
      team: l.team || l.teamName || null,
      market: l.market || l.marketType || null,
      line: l.line != null ? l.line : null,
      sport: l.sport || null,
      pxEventName: l.pxEventName || null,
      pxEventId: l.pxEventId || null,
      startTime: l.startTime || null,
      fairProb: l.fairProb != null ? l.fairProb : null,
      pinnacleOdds: l.pinnacleOdds != null ? l.pinnacleOdds : null,
      fanduelOdds: l.fanduelOdds != null ? l.fanduelOdds : null,
      draftkingsOdds: l.draftkingsOdds != null ? l.draftkingsOdds : null,
    })),
  };
}

/**
 * Return decline snapshots whose game (key OR display name) matches the
 * given query. Snapshot's pendingReservations entries are joined back to
 * orders[] so leg details surface — order data persists across status
 * transitions, so legs are usually still recoverable even minutes later.
 * Returns most-recent-first.
 */
function getRecentDeclineSnapshotsForGame(matcher) {
  if (!matcher) return [];
  _pruneDeclineSnapshots(Date.now());
  const m = String(matcher).toLowerCase();
  const out = [];
  for (let i = declineSnapshots.length - 1; i >= 0; i--) {
    const snap = declineSnapshots[i];
    const matchKey = snap.gameKey === matcher;
    const matchName = String(snap.gameName).toLowerCase().includes(m);
    if (!matchKey && !matchName) continue;
    const enrichedReservations = snap.pendingReservations.map(r => {
      const view = _legsForParlay(r.parlayId);
      const order = view && view.order;
      return {
        parlayId: r.parlayId,
        weightedRiskRaw: Math.round(r.weightedRiskRaw * 100) / 100,
        status: order ? order.status : null,
        offeredOdds: order ? (order.offeredOdds || null) : null,
        offeredStake: order ? (order.offeredStake || null) : null,
        confirmedStake: order ? (order.confirmedStake || null) : null,
        maxRisk: order ? (order.maxRisk || null) : null,
        quotedAt: order ? (order.quotedAt || null) : null,
        legCount: view ? view.legs.length : 0,
        legs: view ? view.legs : [],
      };
    });
    out.push({
      declinedAt: new Date(snap.declinedAt).toISOString(),
      secondsAgo: Math.round((Date.now() - snap.declinedAt) / 1000),
      gameKey: snap.gameKey,
      gameName: snap.gameName,
      currentNet: snap.currentNet,
      pendingNetRaw: snap.pendingNetRaw,
      newRiskRaw: snap.newRiskRaw,
      maxPerGame: snap.maxPerGame,
      reservationCount: enrichedReservations.length,
      pendingReservations: enrichedReservations,
    });
  }
  return out;
}

/**
 * List pending (in-flight, non-expired) reservations whose gameKeys match
 * the supplied query. Match is "exact gameKey OR substring of gameExposure
 * display name (case-insensitive)" — so callers can pass either an exact
 * key like "10077857|2026-05-09" or a partial team string like "spurs".
 *
 * Returns enriched objects ready for /debug/pending-game-legs display:
 * each entry has the parent parlay's leg details, offered odds/stake,
 * and the per-game weighted risk (raw — caller multiplies by
 * pendingReservationDiscount for the effective number used in caps).
 *
 * Used to diagnose "Game exposure limit" declines so the operator can
 * see which specific RFQs are stacking pending exposure on a given game.
 */
function getPendingReservationsForGame(matcher) {
  if (!matcher) return [];
  const m = String(matcher).toLowerCase();
  const now = Date.now();
  const out = [];
  for (const [parlayId, res] of Object.entries(pendingExposure)) {
    if (!res || !res.expiresAt || res.expiresAt < now) continue;
    for (const gk of res.gameKeys || []) {
      const game = gameExposure[gk.key];
      const gameName = (game && game.name) || gk.key;
      const matchKey = gk.key === matcher;
      const matchName = String(gameName).toLowerCase().includes(m);
      if (!matchKey && !matchName) continue;
      const view = _legsForParlay(parlayId);
      const order = view && view.order;
      out.push({
        parlayId,
        msUntilExpiry: res.expiresAt - now,
        secondsUntilExpiry: Math.round((res.expiresAt - now) / 1000),
        gameKey: gk.key,
        gameName,
        weightedRiskRaw: Math.round(gk.risk * 100) / 100,
        status: order ? order.status : null,
        offeredOdds: order ? (order.offeredOdds || null) : null,
        offeredStake: order ? (order.offeredStake || null) : null,
        confirmedStake: order ? (order.confirmedStake || null) : null,
        maxRisk: order ? (order.maxRisk || null) : null,
        quotedAt: order ? (order.quotedAt || null) : null,
        legCount: view ? view.legs.length : 0,
        legs: view ? view.legs : [],
      });
    }
  }
  return out.sort((a, b) => b.weightedRiskRaw - a.weightedRiskRaw);
}

/**
 * Sum of in-flight pending risk against a pitcher key. Used by
 * checkPitcherExposure to close the quote-time race window. Same lazy-
 * expiry contract as the team/game variants.
 */
function getPendingPitcherRisk(pitcherKey) {
  return pendingPitcherRiskByKey.get(pitcherKey) || 0;
}

/**
 * Sum of in-flight pending risk against a player key. Generic player
 * version of getPendingPitcherRisk; used by checkPlayerExposure to
 * close the quote-time race window for the new Phase-2 prop types.
 */
function getPendingPlayerRisk(playerKey) {
  return pendingPlayerRiskByKey.get(playerKey) || 0;
}

function recordQuote(parlayId, legs, offeredOdds, maxRisk, fairParlayProb, meta) {
  stats.totalQuotes++;
  stats.sessionQuotes++;
  // Session-accurate submission count for fill-rate tracking. Must be
  // before the orders[] mutation so double-quotes for the same parlayId
  // (shouldn't happen but just in case) are each counted once.
  recordFillBucketSubmission(legs);

  orders[parlayId] = {
    parlayId,
    legs,
    offeredOdds,
    maxRisk,
    fairParlayProb,
    meta,
    status: 'quoted',
    quotedAt: new Date().toISOString(),
    confirmedAt: null,
    confirmedOdds: null,
    confirmedStake: null,
    orderUuid: null,
    settledAt: null,
    settlementResult: null,
    pnl: null,
  };

  // Downgraded from info to debug — fires on every RFQ we quote, which is
  // high-volume. On Railway, synchronous stdout writes under back-pressure can
  // add 1-5ms each. Keep the audit trail in the "Offered" log in websocket.js.
  log.debug('Orders', `Quote #${stats.totalQuotes}: parlay=${parlayId}, legs=${legs.length}, odds=${offeredOdds}, fair=${fairParlayProb.toFixed(5)}`);
  db.saveOrder(orders[parlayId]).catch(() => {});
  return orders[parlayId];
}

/**
 * Attach end-to-end submit latency + per-stage timing to an existing quote.
 * Called from websocket.js after submitOffer returns. Persists to Supabase so
 * the data survives service restarts and can be joined with matched-outcome
 * data later for a real latency × win-rate analysis.
 */
function updateOrderLatency(parlayId, submitLatencyMs, stageTimings) {
  const order = orders[parlayId];
  if (!order) return; // already cleaned up or never stored
  if (!order.meta) order.meta = {};
  order.meta.submitLatencyMs = submitLatencyMs;
  if (stageTimings && typeof stageTimings === 'object') {
    order.meta.stageTimings = { ...stageTimings };
  }
  db.saveOrder(order).catch(() => {});
}

/**
 * Return the most recent N orders that carry persisted submit-latency data,
 * shaped for the websocket responseTimes buffer. Used at boot to seed the
 * Latency Monitor so its data survives restarts/redeploys.
 */
function getRecentLatencyRecords(limit = 500) {
  const records = [];
  for (const o of Object.values(orders)) {
    const elapsed = o.meta && o.meta.submitLatencyMs;
    if (elapsed == null) continue;
    const time = o.quotedAt || o.confirmedAt || (o.meta && o.meta.quotedAt) || null;
    if (!time) continue;
    records.push({
      parlayId: o.parlayId,
      elapsed,
      offeredOdds: o.offeredOdds || null,
      time,
      stages: (o.meta && o.meta.stageTimings) || null,
    });
  }
  // Newest first, then trim to limit
  records.sort((a, b) => (b.time || '').localeCompare(a.time || ''));
  return records.slice(0, limit);
}

// Reconcile market intel on a canonical win signal (orderUuid / PX-booked).
// If order.matched arrived BEFORE the confirm for a genuine win,
// recordMatchedParlay recorded the auction as a provisional loss/tie
// ('tied_lost'/'other_sp') or 'missed'. Promote it to 'won' so win-rate isn't
// understated and a tie we actually won isn't stuck as tied_lost. Idempotent +
// matchedWonIds-guarded so it never double-counts with recordMatchedParlay's
// own canonical-win branch (which fires when matched arrives AFTER the confirm
// and sees the orderUuid). Called from EVERY canonical-confirm path:
// recordConfirmation (live accept) and importPxBookedOrder (accept-unknown
// verify + ghost/full reconcile recovery) — the latter would otherwise leave
// wins stuck at tied_lost since it early-returns when status is already
// 'confirmed' (a matched-first tie optimistically promotes status).
function reconcileMatchedWin(parlayId, order) {
  if (!parlayId || matchedWonIds.has(parlayId)) return;
  // PX can split one parlay across makers (one matched entry per fill). Pick
  // OUR fill: the entry whose stake equals our confirmed risk, else whose price
  // ties ours; only then fall back to the newest entry (2026-10-21 review).
  const _cands = matchedParlays.filter(e => e && e.parlayId === parlayId);
  const _ord = order || orders[parlayId];
  const _risk = _ord && Number(_ord.confirmedStake);
  const mp = (_risk > 0 && _cands.find(e => Math.abs(Number(e.matchedStake) - _risk) < 0.01))
    || (_ord && _ord.offeredOdds != null && _cands.find(e => _isOddsTie(e.matchedAmericanOdds, _ord.offeredOdds)))
    || _cands[0];
  if (!mp || mp.outcome === 'won') return;
  const prior = mp.outcome;
  mp.outcome = 'won';
  mp.weQuoted = true;
  matchedWonIds.add(parlayId);
  // Mirror the live canonical-win branch: bump BOTH weWon and weQuoted exactly
  // once, else quoteWinRate (weWon/weQuoted) skews and can exceed 100%.
  marketStats.weWon = (marketStats.weWon || 0) + 1;
  marketStats.weQuoted = (marketStats.weQuoted || 0) + 1;
  // Undo the prior provisional tally for this parlay.
  if ((prior === 'other_sp' || prior === 'tied_lost') && (marketStats.otherSpMatched || 0) > 0) {
    marketStats.otherSpMatched--;
  } else if (prior === 'missed' && (marketStats.missedNoQuote || 0) > 0) {
    marketStats.missedNoQuote--;
  }
  // UPDATE the provisional row (never insert a second one) — see db.markMatchedParlayWon.
  db.markMatchedParlayWon(mp).catch(() => {});
  log.debug('Market', `Reconciled matched ${parlayId.substring(0, 8)} ${prior} → won on canonical confirm`);
}

/**
 * Count a REAL fill exactly once per order — the first time an orderUuid is
 * known, regardless of WHICH event carried it.
 *
 * Why this exists (2026-07-24): the fill counters used to live inside
 * recordConfirmation gated on `order.orderUuid == null` at entry. But PX's
 * order.finalized event routinely RACES the accept-POST response — the
 * finalized handler (recordFinalized) stamped order.orderUuid directly, so by
 * the time recordConfirmation ran its gate saw a uuid already present and
 * skipped EVERYTHING: sessionFills stayed 0 forever, the Win Rate heatmap's
 * fill buckets stayed 0, market-intel weWon read 2 while 73 real fills sat in
 * the DB, and template-exposure never recorded the confirm. (Exposure tables
 * looked right only because a periodic rebuild re-derives them.)
 *
 * Idempotence is an explicit flag (meta.fillCounted), NOT uuid-presence, so
 * whichever of recordConfirmation / recordFinalized runs first does the
 * counting and the other no-ops. DB hydration stamps the flag on any loaded
 * order that already has a uuid, so restarts never double-count history.
 */
function _countFillOnce(order, parlayId) {
  if (!order) return false;
  order.meta = order.meta || {};
  if (order.meta.fillCounted) return false;
  order.meta.fillCounted = true;
  stats.totalConfirmations++;
  stats.sessionFills++;
  // Per-bucket fill count for the Win Rate by Sport & Leg Count heatmap.
  const legs = order.legs || (order.meta && order.meta.legs) || [];
  if (legs.length > 0) recordFillBucketFill(legs);
  // Reconcile market intel on the canonical win signal (fixes weWon).
  reconcileMatchedWin(parlayId, order);
  // Exposure — first real commit signal only (order.matched must not add).
  try { addExposure(order); } catch (err) {
    log.warn('Exposure', `addExposure on fill-count failed for ${parlayId}: ${err.message}`);
  }
  // Template-exposure signature for the pricer's template ramp.
  try {
    templateExposure.recordConfirmation(legs, parlayId, order.confirmedStake, order.confirmedAt);
  } catch (err) {
    log.warn('TemplateExposure', `recordConfirmation failed: ${err.message}`);
  }
  return true;
}

function recordConfirmation(parlayId, orderUuid, confirmedOdds, confirmedStake) {
  const order = orders[parlayId];
  if (order) {
    // Never revert a settled order to confirmed (duplicate/late event guard)
    if (order.status && order.status.startsWith('settled_')) {
      log.debug('Orders', `Ignoring late confirmation for already-settled parlay ${parlayId}`);
      if (orderUuid && !ordersByUuid[orderUuid]) ordersByUuid[orderUuid] = parlayId;
      return order;
    }

    // Count as a real fill only when an orderUuid arrives — i.e., when
    // order.finalized fires, not on the tentative order.matched. PX's
    // event model emits order.matched when the bettor initially selects
    // our quote, but the bettor still has a final-terms review step
    // where they can back out. Only order.finalized (which carries
    // orderUuid) indicates the bettor actually committed.
    //
    // Previous logic incremented on any status change to 'confirmed',
    // which inflated sessionFills with bettor-backout "phantoms"
    // (~76% of matched events on 2026-04-22). Status still promotes to
    // 'confirmed' on order.matched for exposure tracking during the
    // review window — the 10-min isStalePhantom sweep cleans up orphans.
    order.status = 'confirmed';
    order.confirmedAt = new Date().toISOString();
    order.confirmedOdds = confirmedOdds;
    order.confirmedStake = confirmedStake;
    order.orderUuid = orderUuid;
    // Count AFTER the confirmed fields are stamped — _countFillOnce reads
    // confirmedStake/confirmedAt for exposure + template recording.
    if (orderUuid != null) _countFillOnce(order, parlayId);
    // Leak detector: a confirm should NEVER reach here for a blocklisted
    // creator — the confirm-time gate (websocket resolveConfirmBlock) rejects
    // them first. If one slips through, a residual fail-open edge fired (e.g.
    // Supabase unreachable through boot hydration, or PX omitted creator_id AND
    // the 800ms REST lookup timed out). Surface it LOUDLY so it's caught in
    // minutes, not a 30-day audit. Synchronous in-memory check — no hot-path cost.
    try {
      const cid = order.meta && (order.meta.creatorId || order.meta.creator_id);
      if (cid) {
        const blocklist = require('./creator-blocklist');
        if (blocklist.isBlocked(cid)) {
          log.error('CreatorBlocklist',
            `LEAK: confirmed order from BLOCKED creator ${cid} — parlay=${parlayId}, ` +
            `stake=$${confirmedStake}, odds=${confirmedOdds}. Confirm-gate failed open ` +
            `(check Supabase/boot hydration or REST-lookup timeout).`);
        }
      }
    } catch (_) { /* never let the leak check break confirmation */ }
    // Arm the standalone signature-cooldown lock the moment status flips
    // to 'confirmed'. Independent from templateExposure.recordConfirmation
    // (which is called below in a gated block). Belt-and-suspenders for
    // the back-to-back same-signature bot pattern.
    try {
      const sigCd = require('./sig-cooldown');
      sigCd.lockSignature(order.legs || (order.meta && order.meta.legs) || [], parlayId);
    } catch (_) { /* never let observability path break confirmation */ }

    // Compute Expected Value at confirmation time (SP perspective):
    //   EV = P(bettor_loses) * bettor_wager   - P(bettor_wins) * confirmedStake
    //      = (1 - fairParlayProb) * bettorWager - fairParlayProb * confirmedStake
    // Positive EV = we expect to profit on this parlay over many repetitions.
    // Negative EV = we expect to lose money on it.
    // This is stored at confirm time (freezes fair prob and stake together).
    if (order.fairParlayProb != null && order.fairParlayProb > 0 && order.fairParlayProb < 1 && confirmedOdds != null && confirmedStake != null) {
      const bettorWager = americanOddsToProfit(confirmedOdds, confirmedStake);
      const fair = order.fairParlayProb;
      order.expectedValue = (1 - fair) * bettorWager - fair * confirmedStake;
      if (order.meta) order.meta.expectedValue = order.expectedValue;
      // 2026-11-08: EV fill off the MEASURED fair (fair-calibration.js).
      applyEvCalibration(order);
    }

    if (orderUuid) {
      ordersByUuid[orderUuid] = parlayId;
    }

    // Exposure + template-signature recording moved into _countFillOnce —
    // same first-uuid commit signal as the fill counters, now race-proof.
    releasePending(parlayId);

    log.info('Orders', `Confirmed: parlay=${parlayId}, order=${orderUuid}, odds=${confirmedOdds}, stake=$${confirmedStake}`);
    db.saveOrder(order).catch(err => log.error('DB', `saveOrder(confirmation) failed: ${err.message}`));
  } else {
    log.warn('Orders', `Confirmation for unknown parlay ${parlayId}`);
  }
  return order;
}

/**
 * Ghost-sweep. Walks confirmed-locally orders whose games started
 * long enough ago that settlement MUST have happened on PX by now,
 * reconciles each against PX, and either:
 *   - Settles it (if PX has a matching settlement)
 *   - Marks it phantom (if PX has no record — we can't verify and
 *     we're tired of these corrupting stats)
 *
 * Why this is separate from fullPxReconcile: reconcile only processes
 * orders PX RETURNS in its feed. Our 953 ghost orders from 2026-04-17
 * onward aren't all being reached — PX's order endpoint caps at ~3000
 * records and the oldest ghosts fall off the tail. This sweep takes
 * the LOCAL set as the ground truth for "candidates that should be
 * closed," then tries to match into whatever PX returns. Anything
 * unmatched after 24h+ past game time is flagged phantom and hidden.
 *
 * opts: { olderThanHours = 24, commit = false, pxOrders = [] }
 * Returns: { candidates, settled, phantomed, stillOpen, ambiguous }
 */
async function sweepGhostOrders(opts = {}) {
  const olderThanHours = opts.olderThanHours != null ? opts.olderThanHours : 24;
  const commit = !!opts.commit;
  const pxOrders = opts.pxOrders || [];
  const cutoff = Date.now() - olderThanHours * 3600 * 1000;

  // Build PX lookup maps
  const pxByUuid = {};
  const pxByParlayId = {};
  for (const p of pxOrders) {
    if (p.order_uuid) pxByUuid[p.order_uuid] = p;
    const pid = p.p_id || p.parlay_id;
    if (pid) pxByParlayId[pid] = p;
  }

  // Identify candidates: confirmed locally, earliest leg started before cutoff
  const candidates = [];
  for (const order of Object.values(orders)) {
    if (order.status !== 'confirmed') continue;
    // Skip already-phantom — they're not polluting stats anymore.
    if (order.meta?.phantom) continue;
    const legs = order.legs || (order.meta && order.meta.legs) || [];
    let earliest = null;
    for (const l of legs) {
      const st = l.startTime || l.start_time;
      if (!st) continue;
      const t = new Date(st).getTime();
      if (Number.isFinite(t) && (earliest == null || t < earliest)) earliest = t;
    }
    if (earliest == null || earliest > cutoff) continue;
    candidates.push(order);
  }

  const result = {
    candidates: candidates.length,
    settled: 0,
    phantomed: 0,
    stillOpenOnPx: 0,
    actions: [], // sample of what would/did happen
  };

  for (const order of candidates) {
    const pid = order.parlayId;
    const uuid = order.orderUuid;
    const pxOrder = (uuid && pxByUuid[uuid]) || (pid && pxByParlayId[pid]) || null;
    let action;

    if (pxOrder) {
      const pxStatus = pxOrder.settlement_status;
      if (pxStatus === 'tbd' || pxStatus === 'requested' || !pxStatus) {
        // PX still has it open. Unusual for something >24h past game time,
        // but defer to PX — don't force-settle.
        result.stillOpenOnPx++;
        action = { parlayId: pid, action: 'left_open_per_px' };
      } else {
        // PX says won/lost/push. Settle locally.
        if (commit) {
          try {
            recordSettlement(pxOrder.order_uuid || uuid, pxStatus, Number(pxOrder.profit || 0));
            result.settled++;
            action = { parlayId: pid, action: 'settled', pxStatus, profit: pxOrder.profit };
          } catch (err) {
            action = { parlayId: pid, action: 'settle_failed', error: err.message };
            log.warn('GhostSweep', `Settle failed for ${pid}: ${err.message}`);
          }
        } else {
          result.settled++;
          action = { parlayId: pid, action: 'would_settle', pxStatus, profit: pxOrder.profit };
        }
      }
    } else {
      // PX has no record. Mark phantom so the order stops polluting stats/exposure.
      if (commit) {
        if (!order.meta) order.meta = {};
        order.meta.phantom = true;
        order.meta.phantomReason = `ghost-sweep: no PX match, game started ${olderThanHours}h+ ago`;
        order.meta.phantomFlaggedAt = new Date().toISOString();
        // Release any residual exposure
        try { releasePending(pid); } catch (_) {}
        db.saveOrder(order).catch(err => log.warn('GhostSweep', `saveOrder failed for ${pid}: ${err.message}`));
        result.phantomed++;
        action = { parlayId: pid, action: 'phantomed' };
      } else {
        result.phantomed++;
        action = { parlayId: pid, action: 'would_phantom' };
      }
    }

    if (result.actions.length < 20) result.actions.push(action);
  }

  // After settlements, rebuild exposure so team/game totals reflect
  // the now-closed bets. Only if we actually did work.
  if (commit && (result.settled > 0 || result.phantomed > 0)) {
    try { rebuildAllExposure(); } catch (err) { log.warn('GhostSweep', `rebuildAllExposure failed: ${err.message}`); }
  }

  return result;
}

/**
 * Mark an order as "accept-unknown" — the accept POST to PX errored
 * ambiguously (timeout, 5xx, 400 with unclear body). Does NOT flip
 * status to rejected and does NOT run addExposure. Caller is expected
 * to follow up with a PX REST verification (see verifyAcceptUnknown
 * in websocket.js) to determine ground truth.
 *
 * Stores enough context on the order that, even if the service
 * restarts before verification runs, an operator can see the
 * unresolved state via /orders and manually resolve via
 * /px-status-repair.
 */
function markAcceptUnknown(parlayId, orderUuid, confirmedOdds, confirmedStake, errMsg) {
  const order = orders[parlayId];
  if (!order) return { ok: false, reason: 'not-found' };
  if (!order.meta) order.meta = {};
  order.meta.acceptUnknown = true;
  order.meta.acceptUnknownAt = new Date().toISOString();
  order.meta.acceptUnknownError = errMsg || 'unknown';
  order.meta.acceptUnknownUuid = orderUuid || null;
  order.meta.acceptUnknownOdds = confirmedOdds != null ? +confirmedOdds : null;
  order.meta.acceptUnknownStake = confirmedStake != null ? +confirmedStake : null;
  db.saveOrder(order).catch(err => log.warn('AcceptUnknown', `saveOrder failed for ${parlayId}: ${err.message}`));
  return { ok: true };
}

/**
 * Import a PX-booked order that our local state has as rejected (or
 * has no status for). Used by the /px-status-repair endpoint to patch
 * the accept-POST-failed drift: PX booked the bet, we marked it
 * rejected, our Team Exposure under-reports the true position.
 *
 * Non-destructive:
 *   - Only flips rejected/missing → confirmed (never confirmed → anything)
 *   - Idempotent (safe to re-run; no-ops on already-confirmed orders)
 *   - Rebuilds exposure for the order so Team/Game tables catch up
 *
 * Caller: POST /px-status-repair (see index.js). Not on the hot path;
 * safe to run during live traffic (reads + writes are per-parlay).
 */
function importPxBookedOrder(parlayId, orderUuid, confirmedStake, confirmedOdds) {
  // PX has this parlay on OUR books = a canonical win. Reconcile market intel
  // FIRST, before the status guards below: a matched-first tie may already have
  // optimistically flipped status to 'confirmed', which makes this function
  // early-return 'already-confirmed' and would otherwise leave the
  // matched_parlays row stuck at 'tied_lost'. Idempotent + matchedWonIds-guarded.
  // PX's confirmed stake identifies OUR fill among split rows.
  reconcileMatchedWin(parlayId, Object.assign({}, orders[parlayId] || {}, { confirmedStake: Number(confirmedStake) || (orders[parlayId] && orders[parlayId].confirmedStake) }));
  const order = orders[parlayId];
  if (!order) return { ok: false, reason: 'not-found' };
  if (order.status === 'confirmed') return { ok: false, reason: 'already-confirmed' };
  if ((order.status || '').startsWith('settled_')) return { ok: false, reason: 'already-settled' };

  const prevStatus = order.status;
  order.status = 'confirmed';
  order.confirmedAt = order.confirmedAt || new Date().toISOString();
  if (orderUuid) order.orderUuid = orderUuid;
  if (confirmedStake != null && Number.isFinite(+confirmedStake)) order.confirmedStake = +confirmedStake;
  if (confirmedOdds != null && Number.isFinite(+confirmedOdds)) order.confirmedOdds = +confirmedOdds;

  // Clear rejection metadata so the startup self-heal at loadFromDb()
  // doesn't demote this order back to rejected on the next restart.
  // The self-heal triggers on rejectedAt being set with status !== 'rejected',
  // which would otherwise undo every successful drift recovery on redeploy.
  delete order.rejectedAt;
  delete order.rejectionReason;

  // Stats: count this as a confirmation, back off the prior rejection.
  stats.totalConfirmations++;
  if (prevStatus === 'rejected' && stats.totalRejections > 0) stats.totalRejections--;

  // Uuid secondary index.
  if (orderUuid) ordersByUuid[orderUuid] = parlayId;

  // Release any pending reservation left over from when we'd quoted it.
  try { releasePending(parlayId); } catch (_) { /* best-effort */ }
  // ...and the in-flight CONFIRM reservations an acceptUnknown hold kept: the
  // risk lands in exposure/gameExposure/the open-leg map just below, so keeping
  // them would count this ticket twice until the 120s TTL (review 2026-09-26).
  try { releaseConfirmingExposure(parlayId); } catch (_) { /* best-effort */ }
  try { releaseConfirmingLegRisk(parlayId); } catch (_) { /* best-effort */ }
  try { templateExposure.releaseConfirmingSignature(parlayId); } catch (_) { /* best-effort */ }

  // Team/game exposure. Wrap in try so a single bad order doesn't
  // break the repair loop — we'd rather have the status flipped and
  // miss exposure on one row than fail the entire repair.
  try { addExposure(order); } catch (err) {
    log.warn('Repair', `addExposure failed for ${parlayId}: ${err.message}`);
  }

  // SGP guard ledgers (review fix): accept-unknown→verified imports and
  // reconcile promotions previously bypassed recordFill, undercounting the
  // prop game-script caps and experimental daily budget until next boot.
  // Safe here: this path only runs on an actual promotion to confirmed
  // (already-confirmed/settled returned early above), so no double-count
  // with handleConfirm's hook.
  try { require('./sgp-guard').recordFill(order); } catch (_) { /* best-effort */ }

  // Persist. Fire-and-forget; failures are logged but don't block.
  db.saveOrder(order).catch(err => log.warn('Repair', `saveOrder failed for ${parlayId}: ${err.message}`));

  log.info('Repair', `Promoted ${parlayId} ${prevStatus || '(no status)'} → confirmed (uuid=${orderUuid}, stake=$${confirmedStake}, odds=${confirmedOdds})`);
  return { ok: true, parlayId, previousStatus: prevStatus };
}

// Classify a raw rejection reason string into a short, human-readable
// category so the dashboard banner doesn't dump URLs and JSON into the
// UI. Falls back to the leading clause of the reason when no pattern
// matches. The RAW reason stays in rejectStats.recent[].reason for
// debugging; only the `bucket` field gets normalized here.
function classifyRejectionReason(reason) {
  const r = (reason || '').trim();
  if (!r) return 'unknown';
  // PX API errors bubbled up from the confirm/accept HTTP call
  if (r.startsWith('accept-POST-failed:') || r.includes('ProphetX API')) {
    const errM = r.match(/"error"\s*:\s*"([^"]+)"/);
    if (errM) return `PX confirm rejected (${errM[1]})`;
    const statusM = r.match(/ProphetX API (\d+)/);
    if (statusM) return `PX confirm rejected (HTTP ${statusM[1]})`;
    return 'PX confirm rejected';
  }
  // Local exposure / risk limits
  if (/team exposure/i.test(r)) return 'team exposure limit';
  if (/game exposure/i.test(r)) return 'game exposure limit';
  if (/leg exposure|^Line \"/i.test(r)) return 'leg exposure limit';
  if (/portfolio (risk|drawdown)/i.test(r)) return 'portfolio drawdown limit';
  if (/per-parlay risk|risk \$[\d,.]+ > max/i.test(r)) return 'per-parlay risk limit';
  // Generic: take the clause before the first colon (dropping any
  // dollar values), capped at 60 chars
  const before = r.split(':')[0].replace(/\$[\d,.]+/g, '$').trim();
  if (before.length > 0 && before.length <= 60) return before;
  return before.substring(0, 60) + '…';
}

function recordRejection(parlayId, reason) {
  // Guard against clobbering a confirmed/settled order. The verify-accept
  // retry chain and other late-arriving rejection signals can fire AFTER
  // a parallel order.matched / order.finalized event has already promoted
  // the order to confirmed (or PX has already settled it). Without this
  // check, the late rejection overwrites the authoritative status and the
  // parlay shows as "Rejected" in All Quotes despite being live in Open
  // Positions. Mirrors the late-event guard in recordConfirmation.
  const order = orders[parlayId];
  if (order && (order.status === 'confirmed' || (order.status || '').startsWith('settled_'))) {
    log.debug('Orders', `Skipping late rejection for ${parlayId} — already ${order.status} (reason ignored: ${reason})`);
    return order;
  }

  stats.totalRejections++;
  rejectStats.total++;

  const bucket = classifyRejectionReason(reason);
  rejectStats.reasons[bucket] = (rejectStats.reasons[bucket] || 0) + 1;
  rejectStats.recent.unshift({
    reason,
    bucket,
    parlayId,
    time: new Date().toISOString(),
  });
  if (rejectStats.recent.length > 100) rejectStats.recent.pop();

  if (order) {
    order.status = 'rejected';
    order.rejectedAt = new Date().toISOString();
    order.rejectionReason = reason;
    // Persist rejection reason into meta so /recent-cap-rejects and other
    // long-window endpoints can query rejection patterns across days/weeks
    // (rejectStats.recent is bounded to 100 entries in-memory). The top-
    // level order.rejectionReason field stays for in-memory consumers;
    // meta.rejectionReason is the persistent copy that flows through
    // db.saveOrder's metaWithExtras spread.
    order.meta = order.meta || {};
    order.meta.rejectionReason = reason;
    order.meta.rejectedAt = order.rejectedAt;
    log.info('Orders', `Rejected: parlay=${parlayId}, reason=${reason}`);
    db.saveOrder(order).catch(err => log.debug('DB', `saveOrder(rejection) failed for ${parlayId}: ${err.message}`));
  }
  // Release any pending reservation — rejection means we won't take this risk
  releasePending(parlayId);
  // Also release the template-exposure pending lane so this RFQ stops
  // counting toward future ramp decisions on the same signature.
  // Confirmation path (recordConfirmation → templateExposure.recordConfirmation)
  // already removes pending on graduation; this covers the reject path.
  try { templateExposure.releasePending(parlayId); } catch (_) { /* best-effort */ }
  return order;
}

// Post-block sweep: when a creator is added to the blocklist, proactively
// reject our still-OPEN (resting) quotes from that creator and release the risk
// we had reserved for them. PX has no offer-retract API, so this can't pull a
// resting offer out of PX's book — but the confirm-time gate
// (resolveConfirmBlock) rejects any later confirm for a blocked creator, so the
// offer simply won't fill. This sweep makes that immediate and explicit: it
// frees the reserved exposure budget right away and leaves a clean audit
// instead of waiting for each confirm to trickle in. Only touches
// status==='quoted' orders we can attribute to the creator (recordRejection's
// own guard skips anything already confirmed/settled). Synchronous, in-memory;
// safe to call from creator-blocklist.add().
function sweepOpenOrdersByCreator(creatorId, reason) {
  if (!creatorId) return { swept: 0, parlayIds: [], riskReleased: 0 };
  const cid = String(creatorId);
  const parlayIds = [];
  let riskReleased = 0;
  for (const [parlayId, order] of Object.entries(orders)) {
    if (!order || order.status !== 'quoted') continue;
    // Skip display-only history reloaded at boot — those RFQs are long expired,
    // so there is no open risk to release and rejecting them would rewrite
    // settled history and log a misleading "swept" count.
    if (order.meta && order.meta.hydratedQuote) continue;
    const ocid = order.meta && (order.meta.creatorId || order.meta.creator_id);
    if (!ocid || String(ocid) !== cid) continue;
    riskReleased += Number(order.maxRisk || (order.meta && order.meta.maxRisk) || 0) || 0;
    try { recordRejection(parlayId, reason || 'creator blocked — swept'); } catch (_) { /* best-effort */ }
    parlayIds.push(parlayId);
  }
  if (parlayIds.length) {
    log.warn('CreatorBlocklist',
      `Post-block sweep: rejected ${parlayIds.length} open quote(s) from creator ${cid.slice(0, 8)} ` +
      `($${Math.round(riskReleased)} risk released)`);
  }
  return { swept: parlayIds.length, parlayIds, riskReleased: Math.round(riskReleased) };
}

/**
 * Record order finalization — this is where we get the order_uuid.
 * The price.confirm.new event doesn't include it; order.finalized does.
 */
function recordFinalized(parlayId, orderUuid, payload) {
  const order = orders[parlayId];
  if (!order) {
    log.warn('Orders', `Finalized event for unknown parlay ${parlayId}`);
    return null;
  }

  order.orderUuid = orderUuid;
  ordersByUuid[orderUuid] = parlayId;

  // Also capture confirmed values from finalized event if we missed them
  if (payload) {
    if (payload.confirmed_stake && !order.confirmedStake) order.confirmedStake = payload.confirmed_stake;
    if (payload.confirmed_odds && !order.confirmedOdds) order.confirmedOdds = payload.confirmed_odds;
  }

  // order.finalized routinely RACES the accept-POST response. When it wins,
  // this is the first time the uuid is known — count the fill HERE, or (as
  // before 2026-07-24) recordConfirmation's gate sees a uuid already present
  // and every session/fill/intel counter silently stays 0.
  if (orderUuid != null) _countFillOnce(order, parlayId);

  log.info('Orders', `Finalized: parlay=${parlayId}, order=${orderUuid}`);
  db.saveOrder(order).catch(() => {});
  return order;
}

/**
 * Record individual leg settlement.
 */
// When recordSettlement declines to settle (e.g. its defensive recheck), the leg
// statuses written with persist:false would otherwise never reach Supabase.
function _persistIfNotSettled(order) {
  if (order && !String(order.status || '').startsWith('settled_')) {
    db.saveOrder(order).catch(() => {});
  }
}

// opts.persist=false: the caller settles the order right after and that single
// settled save persists these legs too. Saving here as well fired an unawaited
// 'confirmed'-status upsert that could land AFTER the settled one and revert the
// row in Supabase (review 2026-09-27).
function recordLegSettlement(orderUuid, legPayload, opts = {}) {
  const parlayId = ordersByUuid[orderUuid];
  const order = parlayId ? orders[parlayId] : null;
  if (!order) return;

  const lineId = legPayload.line_id || legPayload.lineId;
  const status = legPayload.settlement_status || legPayload.status;
  if (!lineId || !status) return;

  // Update ALL matching legs in BOTH sources (o.legs and o.meta.legs) —
  // previously we broke after finding the first match in order.legs, leaving
  // stale settlementStatus on meta.legs.
  //
  // IMPORTANT: Do NOT overwrite inferredResult with PX's settlement_status.
  // PX leg settlement_status is bettor-perspective and can be premature or
  // wrong for alt-line legs (e.g., PX said "won" for Over 4.5 when the game
  // total was 1). Our scraper's inferredResult uses actual game scores and
  // is more reliable. Keep both fields so the dashboard can compare.
  const sources = [order.legs, order.meta?.legs].filter(Boolean);
  for (const src of sources) {
    for (const leg of src) {
      if (leg.lineId === lineId || leg.line_id === lineId) {
        leg.settlementStatus = status;
        leg.settlement_status = status;
        // Only set inferredResult from PX if scraper hasn't resolved this leg yet
        if (!leg.inferredResult) {
          leg.inferredResult = status;
        }
      }
    }
  }
  // A leg that voids AFTER the parlay settled (early any_leg_lost settlement)
  // must still reach the void-adjusted fair.
  if (order.status && String(order.status).startsWith('settled_')) _refreshVoidAdjusted(order);

  if (opts.persist !== false) db.saveOrder(order).catch(() => {});
}

/**
 * Convert American odds to profit on a given stake.
 * Positive (+500): profit = stake * odds / 100
 * Negative (-200): profit = stake * 100 / |odds|
 */
/**
 * EV VOID (2026-12-05). A fill whose fair is known to be wrong (the Indiana
 * spread priced as the other team's, ffd07d4) carries meta.evVoid; every
 * EV / CLV writer skips it and every EV reader counts it as no EV (P&L still
 * counts everywhere). voidOrderEv strips the stored numbers and persists.
 */
function isEvVoid(o) { return !!(o && o.meta && o.meta.evVoid); }

const EV_VOID_META_KEYS = ['expectedValue', 'expectedValueModel', 'evFair', 'evCalib', 'evLive', 'gameTime', 'fillDrift', 'clvDelta', 'closingImpliedProb'];
function voidOrderEv(parlayId, reason) {
  const o = orders[parlayId];
  if (!o) return { parlayId, ok: false, error: 'not found' };
  if (!(o.confirmedStake > 0)) return { parlayId, ok: false, error: 'not a fill' };
  o.meta = o.meta || {};
  const removed = {};
  for (const k of EV_VOID_META_KEYS) if (o.meta[k] != null) { removed[k] = k === 'expectedValue' || k === 'clvDelta' || k === 'closingImpliedProb' || k === 'evFair' ? o.meta[k] : true; delete o.meta[k]; }
  for (const k of ['expectedValue', 'clvDelta', 'closingImpliedProb']) { if (o[k] != null && removed[k] == null) removed[k] = o[k]; o[k] = null; }
  for (const l of [...(o.legs || []), ...((o.meta.legs !== o.legs && o.meta.legs) || [])]) if (l && l.closingImpliedProb != null) delete l.closingImpliedProb;
  o.meta.evVoid = { reason: String(reason || '').slice(0, 300), at: new Date().toISOString(), removed };
  db.saveOrder(o).catch(err => log.warn('EvVoid', `saveOrder failed for ${parlayId}: ${err.message}`));
  log.info('EvVoid', `${parlayId}: EV/CLV removed (${o.meta.evVoid.reason})`);
  return { parlayId, ok: true, removed };
}

/**
 * EV fill off the measured (calibrated) fair — services/fair-calibration.js.
 * meta.evFair = raw pre-factor fair x the segment's shrunk bettor hit ratio
 * (incl. our risk size); meta.expectedValue is recomputed from it, and the
 * model-fair EV is kept as meta.expectedValueModel. EV live (gametime-ev)
 * scales meta.evFair by the legs' moves. Never throws.
 */
function applyEvCalibration(order, opts = {}) {
  try {
    if (!order || !order.meta || !(order.confirmedStake > 0) || order.confirmedOdds == null) return false;
    if (isEvVoid(order)) return false;
    const calib = require('./fair-calibration');
    const raw = calib.rawFairOf(order);
    const legs = order.legs || order.meta.legs || [];
    const r = raw ? calib.forEv(legs, raw, order.confirmedStake) : null;
    if (!r) return false;
    const bettorWager = americanOddsToProfit(order.confirmedOdds, order.confirmedStake);
    if (!(bettorWager > 0)) return false;
    if (order.meta.expectedValueModel == null && order.meta.expectedValue != null) order.meta.expectedValueModel = order.meta.expectedValue;
    order.meta.evFair = Math.round(r.evFair * 1e6) / 1e6;
    order.meta.evCalib = { key: r.key, mult: Math.round(r.mult * 10000) / 10000, rawFair: Math.round(raw * 1e6) / 1e6, at: new Date().toISOString(), backfilled: !!opts.backfill };
    order.expectedValue = (1 - r.evFair) * bettorWager - r.evFair * order.confirmedStake;
    order.meta.expectedValue = order.expectedValue;
    // Rebase EV live / game-time EV already computed on the old fill fair:
    // both are fill fair x PRODUCT(leg moves), so scale by new / old basis.
    const q = Number(order.meta.offeredImpliedProb);
    const risk = Number(order.confirmedStake);
    for (const k of ['evLive', 'gameTime']) {
      const g = order.meta[k];
      if (!g || !(g.fairProb > 0)) continue;
      const basis = g.fillBasis > 0 ? g.fillBasis : Number(order.fairParlayProb != null ? order.fairParlayProb : order.meta.fairParlayProb);
      if (!(basis > 0)) continue;
      const p = Math.min(0.999, g.fairProb * r.evFair / basis);
      g.fairProb = Math.round(p * 1e6) / 1e6;
      g.fillBasis = order.meta.evFair;
      if (q > 0 && q < 1) g.ev = Math.round(((1 - p) * risk * q / (1 - q) - p * risk) * 100) / 100;
    }
    return true;
  } catch (_) { return false; }
}

/** Re-apply the current calibration to every fill in the window (in memory). */
function recalibrateEv(sinceMs) {
  let n = 0;
  for (const o of getConfirmedOrdersSince(sinceMs)) if (applyEvCalibration(o, { backfill: !(o.meta && o.meta.evCalib && !o.meta.evCalib.backfilled) })) n++;
  return n;
}

function americanOddsToProfit(americanOdds, stake) {
  const odds = Number(americanOdds);
  if (!odds || !stake) return 0;
  if (odds >= 100) return stake * odds / 100;
  if (odds <= -100) return stake * 100 / Math.abs(odds);
  return 0;
}

/**
 * The fair prob of the parlay THAT ACTUALLY SETTLED, i.e. with void/push legs
 * removed. Raw fair is the product of all priced legs; dividing out each void
 * leg's own fair recovers the product of the surviving legs — which is what the
 * realised win/loss should be graded against.
 *
 * Returns { prob, voidLegs } or null when there is nothing to correct or the
 * inputs are unusable. A leg counts as void on settlementStatus void/push/
 * cancel/refund. Legs with no usable fairProb are left in (we can't divide them
 * out safely); the result is clamped to (0,1).
 */
function computeVoidAdjustedFairProb(rawFair, legs) {
  if (!Number.isFinite(rawFair) || rawFair <= 0 || rawFair >= 1) return null;
  if (!Array.isArray(legs) || !legs.length) return null;
  let prob = rawFair;
  let voidLegs = 0;
  for (const l of legs) {
    const st = String((l && (l.settlementStatus || l.settlement_status)) || '').toLowerCase();
    if (!/void|push|cancel|refund/.test(st)) continue;
    voidLegs++;
    const p = Number(l.fairProb);
    if (p > 0.0001 && p < 1) prob = prob / p;
  }
  if (voidLegs === 0) return { prob: rawFair, voidLegs: 0 };
  if (!Number.isFinite(prob) || prob <= 0) return null;
  return { prob: Math.min(0.999999, prob), voidLegs };
}

/**
 * (Re)stamp the void-adjusted fair from the legs' CURRENT settlement statuses.
 * 2026-10-21 perf review: it was written once, inside recordSettlement — but a
 * parlay that settles early on a lost leg (any_leg_lost) still has 'tbd' legs,
 * and a leg that voids AFTERWARDS never reached it: 253 of 355 void-leg tickets
 * carried a stale or missing value, stale in the direction of the outcome (the
 * same bias the 2026-08-05 void artifact taught us to remove). Called at
 * settlement AND whenever a leg result lands on a settled order.
 */
function _refreshVoidAdjusted(order) {
  try {
    const legs = order.legs || order.meta?.legs || [];
    const raw = Number(order.fairParlayProb ?? order.meta?.fairParlayProb);
    const adj = computeVoidAdjustedFairProb(raw, legs);
    if (adj == null) return false;
    const changed = order.voidAdjustedFairProb !== adj.prob || (order.meta && order.meta.voidLegCount !== adj.voidLegs);
    order.voidAdjustedFairProb = adj.prob;
    if (order.meta) {
      order.meta.voidAdjustedFairProb = adj.prob;
      order.meta.voidLegCount = adj.voidLegs;
    }
    return changed;
  } catch (err) {
    log.debug('Settle', `void-adjust failed for ${order && order.parlayId}: ${err.message}`);
    return false;
  }
}

function recordSettlement(orderUuid, result, payout, opts = {}) {
  const parlayId = ordersByUuid[orderUuid];
  const order = parlayId ? orders[parlayId] : null;

  if (order) {
    // Don't re-settle
    if (order.status && order.status.startsWith('settled_')) {
      log.debug('Orders', `Already settled: order=${orderUuid}`);
      return order;
    }

    // Reject bogus settlements where any leg hasn't finished. SP 'lost'
    // requires every leg to have played. SP 'won' can legitimately settle
    // early if a leg lost (the parlay is dead). When the caller doesn't
    // pass leg-level context, we can't distinguish the two — be strict for
    // 'lost' only and permissive for 'won' (callers that DO have PX leg
    // data should filter there, e.g. pollOrderSettlements does).
    //
    // Callers that have already verified the settlement via PX's leg-level
    // data (pollOrderSettlements) pass { trusted: true } to bypass this
    // defensive recheck, otherwise our 4-hour start-time heuristic would
    // silently re-reject settlements the upstream validator just approved.
    if (result === 'lost' && !opts.trusted) {
      const legs = order.legs || order.meta?.legs || [];
      const now = Date.now();
      const anyUnfinished = legs.some(l => {
        const st = l.startTime || l.start_time;
        if (!st) return false;
        const startMs = new Date(st).getTime();
        if (startMs > now) return true;
        if ((now - startMs) < 4 * 3600 * 1000) return true;
        return false;
      });
      if (anyUnfinished) {
        log.warn('Settle', `Rejecting bogus lost settlement for ${order.parlayId}: leg(s) not yet finished`);
        return order;
      }
    }

    stats.totalSettlements++;
    // Preserve the ORIGINAL settlement timestamp on re-settle. If a bug
    // somewhere triggers recordSettlement a second time on an already-
    // settled order (the guard at line 656 is bypassed via the
    // "Fixing stale settlement" revert path in pollOrderSettlements),
    // we don't want the timestamp to drift forward and make the parlay
    // reappear at the top of the Settled Positions list each poll cycle.
    if (!order.settledAt) order.settledAt = new Date().toISOString();
    order.settlementResult = result; // 'won', 'lost', 'push', 'void'

    // Calculate P&L from SP perspective (house side).
    // `result` is ALWAYS passed as SP-perspective by callers:
    //   'won'  = SP won (bettor's parlay missed ≥1 leg) → +bettor's wager
    //   'lost' = SP lost (all bettor legs hit) → -confirmedStake
    // Callers (WS handler, poll) normalize before calling this function.
    //   confirmedStake = SP's to-win amount = bettor's potential payout
    //   bettor's wager = americanOddsToProfit(confirmedOdds, confirmedStake)
    const bettorWager = americanOddsToProfit(order.confirmedOdds, order.confirmedStake);

    // If PX provided the actual profit/loss amount, prefer it over our
    // computed value. This correctly handles push-reduced parlays where a
    // pushed leg shrinks the payout (actual loss < full confirmedStake).
    // Stored on the order for later reference.
    const pxProfit = (payout != null && payout !== 0) ? Number(payout) : null;
    if (pxProfit != null) order.pxProfit = pxProfit;
    // Only the void-reduced estimate branch below may stamp pnlSource; a
    // re-settlement (poll reset, full reconcile, revert-then-resettle) must not
    // carry a stale estimate label onto PX's own number (review 2026-09-27).
    if (order.meta) delete order.meta.pnlSource;

    if (result === 'won') {
      // SP won — bettor's parlay lost, we keep their wager
      order.pnl = pxProfit != null && pxProfit > 0 ? pxProfit : bettorWager;
      stats.totalWins++;
    } else if (result === 'lost') {
      // SP lost — bettor's parlay won, we pay out the actual reduced payout.
      // Prefer PX's profit field (negative) when provided. Without it, a void/
      // push leg means PX paid REDUCED odds (services/parlay-settlement.js rule
      // 4), so -stake overstated the loss — by a median 2.9x on the 140 post-6/26
      // won-with-a-push tickets (019f43af booked -$747 for a ~-$229 payout).
      // The estimate reproduces PX to the cent on 81% of them; the settlement
      // poll still overwrites it with PX's own profit whenever PX reports one.
      if (pxProfit != null && pxProfit < 0) {
        order.pnl = pxProfit;
      } else {
        const est = parlaySettlement.reducedPayoutLoss({
          legs: order.legs || order.meta?.legs || [],
          confirmedOdds: order.confirmedOdds,
          confirmedStake: order.confirmedStake,
        });
        if (est && est.voidLegs > 0) {
          order.pnl = -est.loss;
          order.meta = order.meta || {};
          order.meta.pnlSource = `derived_void_reduced:${est.method}`;
        } else {
          order.pnl = -(order.confirmedStake || 0);
        }
      }
      stats.totalLosses++;
    } else if (result === 'push' || result === 'void') {
      // Includes a WON-with-a-push parlay that contains a same-game group: PX
      // VOIDS the whole parlay (rule 3) and refunds, so $0 is the real cash
      // outcome — never "correct" it into a reduced-odds loss.
      order.pnl = 0;
    }

    // Stamp PX's grading basis (same_game_void / void_reduced / ...) so a
    // won-with-a-push row explains itself, and flag — never override — a PX
    // result that breaks the measured rule. PX leg statuses only: our scraped
    // inferredResult must not raise a false alarm.
    try {
      const exp = parlaySettlement.expectedPxSettlement(order.legs || order.meta?.legs || [], { pxOnly: true });
      if (exp.result) {
        order.meta = order.meta || {};
        order.meta.settlementBasis = exp.basis;
        const got = result === 'void' ? 'push' : result;
        if (exp.result !== got) {
          order.meta.pxSettlementRuleMismatch = { expected: exp.result, basis: exp.basis, got: result };
          log.warn('Settle', `PX settled ${order.parlayId} as ${result} but the measured PX rule predicts ${exp.result} (${exp.basis}) — recorded as PX says; review`);
        } else if (order.meta.pxSettlementRuleMismatch) {
          delete order.meta.pxSettlementRuleMismatch;
        }
      }
    } catch (err) {
      log.debug('Settle', `settlement-basis stamp failed for ${order.parlayId}: ${err.message}`);
    }

    if (order.pnl != null) {
      stats.runningPnL += order.pnl;
    }

    // SGP experiment stop-loss feed: settled experimental-combo parlays
    // update the rolling-week P&L; a breach auto-darks the class. Lazy
    // require avoids a circular dep; best-effort by design.
    try { require('./sgp-guard').recordSettlement(order); } catch (_) { /* never break settlement */ }

    // CLV capture: for each leg, look up the closing line snapshot captured
    // when the event started. Compute the closing implied prob per leg and
    // the parlay-level closing implied prob. Store on the order so the
    // /clv-report endpoint can aggregate across settled parlays.
    try {
      const oddsFeed = require('./odds-feed');
      const legs = order.legs || order.meta?.legs || [];
      let closingParlayImplied = 1;
      let allLegsHaveClose = true;
      for (const leg of legs) {
        // Resolve by team pair + the leg's OWN start time. The 4th argument is
        // the odds-feed event id snapshots are keyed on; legs do not carry it,
        // and the pxEventId passed here until 2026-09-27 never matched, so
        // every leg read the pair's FIRST snapshot (series game 1's close).
        const snap = oddsFeed.getClosingLineSnapshot(
          leg.sport, leg.homeTeam, leg.awayTeam, null, leg.startTime || leg.start_time
        );
        if (!snap) { allLegsHaveClose = false; continue; }
        let closeImpl = null;
        const mt = leg.market;
        const sel = leg.selection;
        if (mt === 'moneyline' && snap.markets?.h2h) {
          closeImpl = sel === 'home' ? snap.markets.h2h.home : snap.markets.h2h.away;
        } else if (mt === 'spread' && snap.markets?.spreads) {
          // Only count CLV when the leg's line matches the snapshot's primary.
          // The snapshot line is the HOME team's point; the leg carries its OWN
          // side's point (away +3.5 = home -3.5). Comparing abs() values let an
          // opposite-sign close through (home +3 read a home -3 close) — 15 of
          // 165 spread legs in the 10/14 audit. Compare signed, home-relative.
          const _legHomeLine = sel === 'home' ? Number(leg.line) : -Number(leg.line);
          if (leg.line != null && snap.markets.spreads.line != null
              && Math.abs(_legHomeLine - Number(snap.markets.spreads.line)) < 0.01) {
            closeImpl = sel === 'home' ? snap.markets.spreads.home : snap.markets.spreads.away;
          }
        } else if (mt === 'total' && snap.markets?.totals) {
          if (leg.line != null && snap.markets.totals.line != null
              && Math.abs(leg.line - snap.markets.totals.line) < 0.01) {
            closeImpl = sel === 'over' ? snap.markets.totals.over : snap.markets.totals.under;
          }
        }
        if (closeImpl != null && closeImpl > 0 && closeImpl < 1) {
          leg.closingImpliedProb = Math.round(closeImpl * 10000) / 10000;
          closingParlayImplied *= closeImpl;
        } else {
          allLegsHaveClose = false;
        }
      }
      if (allLegsHaveClose && legs.length > 0) {
        order.closingImpliedProb = Math.round(closingParlayImplied * 100000) / 100000;
        // CLV from SP perspective:
        //   ourOfferedImplied - closingImplied
        //   > 0: we priced looser than close (bettor got positive CLV; bad for SP)
        //   < 0: we priced tighter than close (SP captured edge)
        const ourOffered = order.meta?.offeredImpliedProb;
        if (ourOffered != null && !isEvVoid(order)) {
          order.clvDelta = Math.round((ourOffered - closingParlayImplied) * 100000) / 100000;
        }
      }
    } catch (err) {
      log.debug('CLV', `CLV capture failed for ${order.parlayId}: ${err.message}`);
    }

    // VOID-ADJUSTED FAIR PROB — the honest denominator for any calibration.
    //
    // meta.fairParlayProb is the product of ALL legs as priced, including ones
    // that later VOIDED. But PX grades the parlay after DROPPING void legs, so
    // comparing the realised outcome against the raw product is biased toward
    // the bettor: the parlay that actually settled is easier than the one we
    // priced. That artifact manufactured the golf and soccer "correlation"
    // scares (2026-08-05) that both evaporated once adjusted — 9.1% of tickets
    // book-wide carry a void leg, 22.6% in golf, 27.1% in soccer. Persist the
    // corrected figure at settlement so every downstream calibration reads it
    // instead of re-deriving (and re-inheriting) the bias.
    _refreshVoidAdjusted(order);

    // Release exposure for settled parlay
    removeExposure(order);

    order.status = `settled_${result}`;
    log.info('Orders', `Settled: order=${orderUuid}, result=${result}, pnl=$${order.pnl?.toFixed(2)}, running=$${stats.runningPnL.toFixed(2)}`);
    // Critical — log errors on settlement saves so we never silently lose a settled order
    db.saveOrder(order).catch(err => log.error('DB', `CRITICAL: saveOrder(settlement) failed for ${order.parlayId}: ${err.message}`));
    // Push settlement notification to mobile subscribers. Fire-and-forget;
    // failures here must never disrupt settlement bookkeeping.
    try {
      const push = require('./push');
      push.notifySettlement(order);
    } catch (pushErr) {
      log.debug('Push', `Settlement notification failed: ${pushErr.message}`);
    }
  } else {
    log.warn('Orders', `Settlement for unknown order ${orderUuid}`);
  }

  return order;
}

// ---------------------------------------------------------------------------
// MARKET INTELLIGENCE
// ---------------------------------------------------------------------------

/**
 * Record a matched parlay from the broadcast channel (any SP won it).
 * Compare against our quotes to build competitive intel.
 */
// Track which parlay_ids we've already recorded as "won" to avoid double-counting
// when PX broadcasts multiple fills for the same parlay (split across SPs).
const matchedWonIds = new Set();

function recordMatchedParlay(parlayId, matchedOdds, matchedStake, legs, lineManager) {
  const ourQuote = orders[parlayId] || null;
  const weQuoted = !!ourQuote;

  // If we already recorded a "won" for this parlay, this is another SP's fill
  // on the same parlay (PX splits across SPs). Record as market intel only.
  if (matchedWonIds.has(parlayId)) {
    // Don't double-count stats, just log for intel
    log.debug('Market', `Duplicate matched broadcast for won parlay ${parlayId} — other SP fill at odds=${matchedOdds}, stake=$${matchedStake}`);
    return { outcome: 'duplicate', parlayId };
  }

  marketStats.totalMatched++;

  // Lookup decline info for this parlay so we can flag the problematic leg(s)
  const declineInfo = declinesByParlayId[parlayId] || null;
  const unknownSet = new Set(declineInfo?.unknownLineIds || []);
  // Build a lineId → unknownCategory lookup so we can enrich unregistered
  // legs with marketName / propType / playerName captured at decline time.
  const unknownCatsByLineId = {};
  for (const uc of (declineInfo?.unknownCategories || [])) {
    if (uc && uc.lineId) unknownCatsByLineId[uc.lineId] = uc;
  }

  // Resolve leg info from line_ids
  const resolvedLegs = (legs || []).map(l => {
    const lineId = l.line_id || l.lineId;
    const info = lineManager ? lineManager.lookupLine(lineId) : null;
    let team = info?.teamName || 'Unknown';
    // For totals, include the game context
    if (info?.marketType === 'total' && info?.homeTeam && info?.awayTeam) {
      team = `${team} (${info.awayTeam} @ ${info.homeTeam})`;
    }
    const wasUnreg = unknownSet.has(lineId) || !info;
    const enriched = wasUnreg ? unknownCatsByLineId[lineId] : null;
    // For unregistered legs we know about, prefer the captured player
    // name (e.g. "Wendell Carter Jr.") over the literal "Unknown". Fall
    // back to the full PX market name when we couldn't extract a player.
    let displayTeam = team;
    let displayMarket = info?.marketType || '-';
    let displayLine = info?.line ?? l.line ?? null;
    let displaySport = info?.sport || 'unknown';
    if (enriched) {
      if (enriched.playerName) displayTeam = enriched.playerName;
      else if (enriched.marketName) displayTeam = enriched.marketName;
      // propType ('pra_combo', 'hitter_hits', 'pitcher_strikeouts', ...)
      // is a more useful market label than the bare 'player_prop'
      // category, but fall through to category if propType wasn't set.
      if (enriched.propType) displayMarket = enriched.propType;
      else if (enriched.category) displayMarket = enriched.category;
      if (enriched.line != null) displayLine = enriched.line;
      if (enriched.sport) displaySport = enriched.sport;
    }
    return {
      lineId,
      team: displayTeam,
      market: displayMarket,
      line: displayLine,
      sport: displaySport,
      // Which SIDE of the market this line is. Registered lines carry it
      // (over/under, home/away, yes/no); without it prop-settlement graded
      // EVERY hitter-prop leg as an OVER, silently inverting parlay_won for
      // the ~6.5% that are unders and feeding /prop-correlation the opposite
      // of truth. Carried here so matched_parlays rows written from now on can
      // be settled on the correct side. Absent on unregistered legs (they
      // aren't box-score-settleable anyway).
      selection: info?.oddsApiSelection || info?.selection || null,
      // Surface the full PX market name as a tooltip for unregistered
      // legs so the operator can hover-read the literal book wording
      // without losing the cleaner playerName-first display.
      marketName: enriched?.marketName || null,
      propType: enriched?.propType || null,
      // Flag legs that blocked us from quoting
      wasUnregistered: wasUnreg,
    };
  });

  // LOUD alert: the network just FILLED a parlay containing legs we had no
  // line for. This is real money other SPs captured on events/markets we
  // couldn't quote — the signal that caught the 2026-07-23 incident (5 MLB
  // games dark all day, ~$43K missed) only in postmortem. Throttled per
  // event name (10 min) so a hot dark game logs loudly but not on every fill.
  // Tracked in _unquotedNetworkFills for /market-intel.
  try {
    const unregLegs = resolvedLegs.filter(l => l.wasUnregistered);
    if (unregLegs.length > 0 && !weQuoted) {
      const evNames = [...new Set((declineInfo?.unknownCategories || [])
        .map(uc => uc && uc.eventName).filter(Boolean))];
      const label = evNames[0] || unregLegs[0].marketName || unregLegs[0].team || 'unknown event';
      const st = Number(matchedStake) || 0;
      const e = _unquotedNetworkFills.byEvent[label] = _unquotedNetworkFills.byEvent[label]
        || { fills: 0, stake: 0, firstAt: Date.now(), lastAlertAt: 0 };
      e.fills++; e.stake += st;
      _unquotedNetworkFills.totalFills++; _unquotedNetworkFills.totalStake += st;
      if (Date.now() - e.lastAlertAt > 10 * 60 * 1000) {
        e.lastAlertAt = Date.now();
        log.error('Market', `UNQUOTED-FILL ALERT: network filled $${st.toFixed(0)} on "${label}" which we have NO registered line for (${e.fills} fills / $${e.stake.toFixed(0)} total on this event since ${new Date(e.firstAt).toISOString()}). Check /status lastSeed.unmatchedEventDetails — this event is likely failing seed matching.`);
      }
    }
  } catch (_) { /* alerting must never break intel recording */ }

  // Classification under PX's order.matched broadcast model (corrected
  // Apr 25, 2026):
  //   PX broadcasts order.matched to ALL SPs that quoted on the RFQ, not
  //   just the winner. Alec's earlier "private only" claim was wrong (or
  //   PX changed behavior). Smoking gun: operator screenshotted a parlay
  //   marked "Confirmed" on the dashboard that he had not accepted on PX.
  //   Audit on 1,302 confirmed-no-orderUuid orders: 1,259 (97%) had
  //   |confirmedOdds + offeredOdds| ≠ 0 — i.e. matched_odds was the
  //   WINNING SP's price, not ours.
  //
  // Detection: real wins have matched ≈ offered (both in PX's bettor-side
  // American-odds convention). Other-SP wins have matched ≠ offered.
  // Real wins ALSO flow through handleConfirm → recordConfirmation
  // independently — that's the canonical "we won" signal. This branch is
  // now an opportunistic backup for the rare case where order.matched
  // races ahead of price.confirm.new for our own win.
  let outcome;
  if (weQuoted) {
    const offered = ourQuote.offeredOdds;
    // `matchedOdds` is SP-side; normalise to bettor-side before comparing with
    // our (bettor-side) offer. See _isOddsTie for the full sign-convention note.
    const matchedBettorSide = _toBettorSideOdds(matchedOdds);
    const oddsTie = _isOddsTie(matchedBettorSide, offered);
    // Canonical win = we actually got the fill. PX broadcasts order.matched to
    // EVERY SP that quoted (Apr 25 audit), so a price tying our offer is NOT
    // proof we won — another SP can take the same price first. Only claim
    // 'won' on a canonical signal (orderUuid via recordConfirmation, an
    // already-promoted confirm/settle, or the won-set). A same-price match
    // WITHOUT a canonical signal is 'tied_lost' (a tie we cannot claim), not
    // the old optimistic 'won' that conflated tie-wins with tie-losses and
    // inflated win-rate. recordConfirmation reconciles 'tied_lost' → 'won' if
    // our orderUuid later arrives (order.matched can race ahead of confirm).
    const hasCanonicalWin = ourQuote.orderUuid != null
      || ourQuote.status === 'confirmed'
      || (typeof ourQuote.status === 'string' && ourQuote.status.startsWith('settled_'))
      || matchedWonIds.has(parlayId);

    if (!oddsTie && !hasCanonicalWin) {
      // Another SP won this RFQ at a different price. Don't promote our
      // quote, don't bump win counters, don't record as a fill. Just
      // store diagnostic metadata so the dashboard can show we were
      // beaten on this one.
      outcome = 'other_sp';
      marketStats.otherSpMatched = (marketStats.otherSpMatched || 0) + 1;
      if (ourQuote.status === 'quoted') {
        // Another SP filled this RFQ, so our offer on it is dead — free its
        // quote-time reservations instead of letting them throttle live
        // quotes until the 60s/5min expiry (2026-09-26).
        releaseQuoteReservations(parlayId);
        ourQuote.meta = ourQuote.meta || {};
        ourQuote.meta.matchedByOtherSp = {
          observedAt: new Date().toISOString(),
          matchedOdds, matchedStake,
          ourOfferedOdds: offered,
          // Bettor-side, so this is directly comparable to ourOfferedOdds.
          // (It used to record the raw SP-side delta, which read as ~-2x the
          // price on what were actually exact ties — the tell that uncovered
          // the sign bug.)
          matchedOddsBettorSide: matchedBettorSide,
          oddsDelta: (matchedBettorSide != null && offered != null)
            ? (matchedBettorSide - offered) : null,
        };
        db.saveOrder(ourQuote).catch(err => log.error('DB', `saveOrder(matched-other-sp) failed: ${err.message}`));
      }
      // Skip the rest of the won-branch side effects (matched_parlays
      // entry is also skipped further down via the outcome === 'other_sp'
      // early-return).
    } else {
    // At our price (a tie) OR a canonical win. The status-promotion +
    // exposure-override alert below runs in BOTH cases (preserves the
    // "PX matched past our cap" safety alert and the exposure-during-review
    // behavior). But the win COUNTERS + matched-won set fire only on a
    // canonical win — an ambiguous tie is 'tied_lost' pending the
    // recordConfirmation reconcile, so we never count a tie we lost as a win.
    if (hasCanonicalWin) {
      outcome = 'won';
      matchedWonIds.add(parlayId);
      // Fill count is recorded in recordConfirmation gated on first orderUuid
      // arrival — the canonical "real fill" signal. weQuoted here is a
      // misnamed legacy counter ("matched events we won"); bump only on real
      // (now canonical-only) wins.
      marketStats.weWon++;
      marketStats.weQuoted++;
      _recordTieBreakSample('won', ourQuote);
    } else {
      outcome = 'tied_lost';
      _recordTieBreakSample('tiedLost', ourQuote);
      // Provisional loss tally (symmetric with the outbid 'other_sp' path) —
      // a same-price match is most likely another SP's win. If recordConfirmation
      // later proves it was our own win (order.matched raced ahead of confirm),
      // the reconcile there decrements this counter and bumps weWon.
      marketStats.otherSpMatched = (marketStats.otherSpMatched || 0) + 1;
    }
    // Promote quoted → confirmed only. Never promote from 'rejected' —
    // that would silently override our own limit checks. Previously the
    // check was `status !== 'confirmed'`, which treated 'rejected' as
    // "promotable" and flipped any rejected parlay to confirmed when
    // PX matched it despite our reject. Observed: \$7,410 stake parlay
    // correctly rejected by our max_risk check (max \$2,500), then PX
    // ignored the reject and broadcast order.matched, and this branch
    // resurrected the parlay as confirmed with the over-limit stake.
    //
    // PX ignoring our reject is a PX-side bug (known; Alec aware). Our
    // job is to keep our local accounting honest: once we've rejected,
    // we stay rejected. Log the mismatch so it's visible but do not
    // override.
    if (ourQuote.status === 'quoted') {
      // Exposure check — handleConfirm has team/series/per-parlay gates,
      // but order.matched arrives independently and historically bypassed
      // all of them. Observed 2026-04-24: 5 SAS bets booked totaling
      // $1,243 while SAS exposure already sat at $4,980 against a $3,000
      // team cap.
      //
      // Policy (Option B — soft accept + alert): PROMOTE anyway so our
      // local accounting matches what PX has on the books (hard-rejecting
      // here creates the exact drift class we just spent all day cleaning
      // up). But flag the override loudly via meta.exposureOverrideOnMatch
      // so the operator sees the violation, and record an exposure
      // rejection in the stats bucket so /alerts surfaces it.
      let exposureOverride = null;
      try {
        const cfg = require('../config').config;
        const legsForCheck = (ourQuote.legs || ourQuote.meta?.legs || []).map(l => ({
          ...l, lineInfo: l, team: l.team || l.teamName, fairProb: l.fairProb,
        }));
        const spRisk = Number(matchedStake || ourQuote.maxRisk || 0);
        if (spRisk > 0 && legsForCheck.length > 0) {
          // Per-parlay cap
          const parlayHasSeries = legsForCheck.some(l =>
            typeof (l.market || l.marketType) === 'string' &&
            (l.market || l.marketType).startsWith('series_')
          );
          const perParlayCap = parlayHasSeries
            ? (cfg.pricing.maxSeriesRiskPerParlay || cfg.pricing.maxRiskPerParlay)
            : cfg.pricing.maxRiskPerParlay;
          if (perParlayCap > 0 && spRisk > perParlayCap) {
            exposureOverride = { reason: 'per-parlay cap', detail: `risk $${spRisk} > cap $${perParlayCap}`, violations: [] };
          }
          // Team cap
          if (!exposureOverride) {
            const teamCheck = checkExposureLimits(legsForCheck, spRisk, cfg.pricing.maxExposurePerTeam, { mode: 'confirm', excludeParlayId: parlayId });
            if (!teamCheck.allowed) {
              exposureOverride = { reason: teamCheck.reason || 'team exposure limit', detail: teamCheck.reason, violations: teamCheck.violations || [] };
            }
          }
          // Series gross exposure
          if (!exposureOverride && parlayHasSeries) {
            const seriesCheck = checkSeriesExposure(legsForCheck, spRisk, cfg.pricing.maxSeriesGrossExposure);
            if (!seriesCheck.allowed) {
              exposureOverride = { reason: seriesCheck.reason || 'series exposure limit', detail: seriesCheck.reason, violations: [{ team: 'series-event', wouldBe: seriesCheck.wouldBe, limit: seriesCheck.limit }] };
            }
          }
        }
      } catch (err) {
        log.warn('Orders', `order.matched exposure-check threw: ${err.message} — proceeding with promotion`);
      }

      // Arm signature-cooldown lock at this side-channel path too. This is
      // the path that historically did NOT propagate to templateExposure's
      // confirmation map, leaving the existing cooldown blind to recently-
      // confirmed parlays. By locking here, the back-to-back same-sig
      // pattern is blocked regardless of which path confirms first.
      // Deliberately fires on a TIE as well as a canonical win: it is a
      // risk-limiting behaviour and the market is demonstrably live on that
      // signature either way.
      try {
        const sigCd = require('./sig-cooldown');
        sigCd.lockSignature(ourQuote.legs || (ourQuote.meta && ourQuote.meta.legs) || [], parlayId);
      } catch (_) { /* never break the matched-path on observability errors */ }

      // PROMOTE ONLY ON A CANONICAL WIN.
      //
      // This block used to run for a bare odds TIE too, which manufactured
      // every phantom fill in the book: a tie is NOT proof we won — PX
      // broadcasts order.matched to every SP that quoted, so another SP can
      // take the same price first. Promoting on a tie wrote status='confirmed'
      // plus confirmedOdds/Stake on a parlay we most likely lost, and because
      // no order_uuid ever arrives those rows never settle. Measured
      // 2026-08-31: 742 such rows since 6/1 ($88,363 of nominal risk we never
      // held), 100% of them inside ODDS_TIE_TOL — max |confirmed-offered| = 5,
      // not one above it. They inflated fill counts by ~10.9% overall and 42%
      // of "confirms" after 8/24, and the ghost-sweep had to chase each one
      // afterwards to release its exposure and flag meta.phantom.
      //
      // A tie that WAS ours is not lost: recordConfirmation reconciles
      // 'tied_lost' -> 'won' when our orderUuid arrives, and that is the
      // canonical signal. This branch was only ever an opportunistic backup
      // for order.matched racing ahead of price.confirm.new.
      //
      // The exposure check above still runs in both cases — that is why this
      // block is entered for a tie at all, and the "PX matched past our cap"
      // alert must not regress.
      if (hasCanonicalWin) {
        ourQuote.status = 'confirmed';
        if (matchedOdds != null) {
          // PX sends matched_odds in bettor-side convention; our format is
          // SP-side (negated). Store the confirmed price in our format.
          ourQuote.confirmedOdds = -matchedOdds;
        } else {
          // offeredOdds is stored in BETTOR-side convention (decimalToAmerican
          // of the parlay's bettor decimal; positive for longshots). Our
          // confirmedOdds contract is SP-side, so negate when falling back.
          // Previously we stored offeredOdds directly, which meant every
          // affected parlay had confirmedOdds with the wrong sign — and
          // americanOddsToProfit(confirmedOdds, confirmedStake) used to
          // derive bettor-wager flipped from its true value, inflating the
          // "Stakes Held" column in Game/Team Exposure by a factor of
          // roughly odds/100. Observed in production as $62k Stakes Held
          // on games where actual bettor wagers summed to under $5k.
          ourQuote.confirmedOdds = ourQuote.offeredOdds != null ? -ourQuote.offeredOdds : null;
        }
        if (matchedStake != null) ourQuote.confirmedStake = matchedStake;
        ourQuote.confirmedAt = ourQuote.confirmedAt || new Date().toISOString();
      } else {
        // Tie we cannot claim. Leave status='quoted' and record the same
        // diagnostic shape the outbid ('other_sp') path uses, so the tie is
        // still visible on the dashboard without being counted as a fill.
        ourQuote.meta = ourQuote.meta || {};
        ourQuote.meta.matchedTieUnclaimed = {
          observedAt: new Date().toISOString(),
          matchedOdds, matchedStake,
          ourOfferedOdds: offered,
          matchedOddsBettorSide: matchedBettorSide,
          oddsDelta: (matchedBettorSide != null && offered != null)
            ? (matchedBettorSide - offered) : null,
        };
      }

      if (exposureOverride && !hasCanonicalWin) {
        // Tie at our price: most likely ANOTHER SP's fill, and the check now
        // runs exact (confirm mode) on its stake — alerting would be false.
        log.info('Orders', `order.matched tie for ${parlayId} would exceed a cap if it were ours (${exposureOverride.reason}) — no override flagged; handleConfirm enforces it if it is.`);
      } else if (exposureOverride) {
        ourQuote.meta = ourQuote.meta || {};
        ourQuote.meta.exposureOverrideOnMatch = {
          reason: exposureOverride.reason,
          detail: exposureOverride.detail,
          violations: exposureOverride.violations,
          flaggedAt: new Date().toISOString(),
        };
        log.warn('Orders', `[EXPOSURE OVERRIDE] order.matched forced confirm past cap for ${parlayId} — ${exposureOverride.reason}: ${exposureOverride.detail}. PX has booked; local promotion proceeded to preserve state accuracy. Reduce caps or rebalance manually.`);
        try {
          recordExposureRejection(parlayId, Number(matchedStake || 0), exposureOverride.reason, exposureOverride.violations);
        } catch (_) { /* best-effort stats bump */ }
      }

      db.saveOrder(ourQuote).catch(err => log.error('DB', `saveOrder(won via matched) failed: ${err.message}`));
    } else if (ourQuote.status === 'rejected') {
      log.warn('Orders', `PX matched a parlay we rejected: ${parlayId} (reject reason=${ourQuote.rejectionReason || 'unknown'}, px stake=${matchedStake}, px odds=${matchedOdds}). Keeping status=rejected.`);
      ourQuote.meta = ourQuote.meta || {};
      ourQuote.meta.pxMatchedAfterReject = {
        matchedAt: new Date().toISOString(),
        matchedOdds, matchedStake,
        originalRejectReason: ourQuote.rejectionReason || null,
      };
      db.saveOrder(ourQuote).catch(() => {});
    }
    } // end isOurWin
  } else {
    // order.matched without a corresponding quote on our side — should not
    // happen under Alec's model but handle gracefully as "missed" so we
    // don't crash. Downstream consumers treat this as a market-intel entry
    // for a parlay we didn't participate in.
    outcome = 'missed';
    marketStats.missedNoQuote++;
  }

  const entry = {
    parlayId,
    matchedOdds,
    matchedStake,
    legs: resolvedLegs,
    matchedAt: new Date().toISOString(),
    weQuoted,
    ourOdds: ourQuote?.offeredOdds || null,
    ourAmericanOdds: ourQuote?.offeredOdds || null,
    ourDecimalOdds: ourQuote?.meta?.decimalOdds || null, // precise decimal for comparison
    // PX sends matched_odds with opposite sign to our format.
    matchedAmericanOdds: matchedOdds != null ? -matchedOdds : null,
    winDecimalOdds: matchedOdds != null ? (Math.abs(matchedOdds) >= 100 ? 1 + Math.abs(matchedOdds)/100 : null) : null,
    outcome,
    legCount: resolvedLegs.length,
    // If we didn't quote, include why (so the dashboard can explain "No quote")
    declineReason: outcome === 'missed' ? (declineInfo?.reason || 'not seen') : null,
    declineDetail: declineInfo?.declineDetail || null,
    unknownLegDetails: declineInfo?.unknownDetails || [],
  };

  // 'other_sp' rows ARE persisted to matched_parlays so live auction
  // losses surface in Lost Analysis. Previously skipped here, which left
  // the Lost view showing only post-restart backfill 'lost' entries — a
  // tiny sliver of real losses. (Fixed 2026-05-11 after operator audit
  // found 7-day Lost count = 1, 30-day = 1068; the 30-day was almost
  // entirely Railway-restart artifacts.)

  matchedParlays.unshift(entry); // newest first
  // The provisional insert's promise rides on the entry (non-enumerable) so a
  // later outcome update waits for it instead of racing it (2026-10-21 review).
  {
    const _p = db.saveMatchedParlay(entry);
    try { Object.defineProperty(entry, '_mpSave', { value: _p, enumerable: false, configurable: true, writable: true }); } catch (_) { /* frozen */ }
    if (_p && _p.catch) _p.catch(() => {});
  }
  if (matchedParlays.length > 5000) matchedParlays.pop(); // cap memory

  // If decline reason is "not seen", try DB lookup to backfill the real reason
  if (entry.declineReason === 'not seen') {
    db.lookupDecline(parlayId).then(dbDecline => {
      if (dbDecline) {
        entry.declineReason = dbDecline.reason;
        entry.declineDetail = dbDecline.detail;
      }
    }).catch(() => {});
  }

  // Async backfill: when in-memory orders[] missed (very common after a
  // Railway restart wiped the map between our quote and order.matched
  // arriving), look up parlay_orders by parlay_id and populate ourOdds.
  // Without this, the dashboard's OUR PRICE column shows '-' on
  // every matched parlay we did quote on but the in-memory record had
  // already been evicted / never reloaded. Mutates the entry object in
  // place — matchedParlays array holds the same reference.
  if (!weQuoted && parlayId) {
    backfillOurOddsFromDb(entry).catch(err =>
      log.debug('Market', `backfill ourOdds failed for ${parlayId}: ${err.message}`)
    );
  }

  if (weQuoted && (outcome === 'lost' || outcome === 'other_sp' || outcome === 'tied_lost')) {
    log.info('Market', `Lost quote (${outcome}): parlay=${parlayId.substring(0,8)}, our=${entry.ourAmericanOdds}, winning=${matchedOdds}, stake=$${matchedStake}`);
  }

  return entry;
}

/**
 * Look up our offeredOdds from parlay_orders for a matched parlay whose
 * in-memory orders[] entry was missing at recordMatchedParlay time. On
 * success: populates entry.ourOdds / ourAmericanOdds, flips weQuoted to
 * true, and reclassifies outcome based on the order's persisted status —
 * 'confirmed'/'settled_*' = we actually won this auction, otherwise we lost
 * the bid. Re-saves the updated record so future restarts preserve the
 * backfilled state. Idempotent — safe to call multiple times on the same
 * entry; only mutates if a new value is found.
 *
 * Status-aware classification added 2026-05-11 after operator audit found
 * matched_parlays.outcome='won' = 0 over 7 days despite parlay_orders
 * showing 605 actual fills. Root cause: Railway restarts wipe in-memory
 * orders[]. When order.matched broadcasts arrive after a restart for
 * parlays quoted before it, recordMatchedParlay initially classifies as
 * 'missed' (in-memory miss), and the prior backfill always flipped to
 * 'lost' — so our genuine wins disappeared from matched_parlays even
 * though parlay_orders still recorded them correctly. Now we cross-check
 * the persisted status so wins stay classified as wins across restarts.
 */
async function backfillOurOddsFromDb(entry) {
  if (!entry || !entry.parlayId) return;
  if (entry.ourAmericanOdds != null) return; // already populated
  if (entry._backfillAttempted) return; // don't repeat lookup
  entry._backfillAttempted = true;
  const map = await db.loadOrdersByParlayIds([entry.parlayId]);
  const row = map && map[entry.parlayId];
  if (!row || row.offeredOdds == null) return;
  entry.ourOdds = row.offeredOdds;
  entry.ourAmericanOdds = row.offeredOdds;
  entry.weQuoted = true;
  // 'missed' meant "we never quoted." We now know we DID quote. Determine
  // whether we were the winning SP by checking the persisted order status:
  // 'confirmed' or 'settled_*' means we got the fill; anything else means
  // we were beaten on the bid.
  if (entry.outcome === 'missed') {
    const isOurWin = row.status === 'confirmed'
      || (row.status && row.status.startsWith('settled_'));
    if (isOurWin) {
      entry.outcome = 'won';
      matchedWonIds.add(entry.parlayId);
      // Adjust the marketStats counters since recordMatchedParlay
      // already bumped missedNoQuote on the initial classification.
      marketStats.weWon = (marketStats.weWon || 0) + 1;
      marketStats.weQuoted = (marketStats.weQuoted || 0) + 1;
      if ((marketStats.missedNoQuote || 0) > 0) marketStats.missedNoQuote--;
    } else {
      // Distinguish a same-price loss (we tied the winning price but another
      // SP got the fill) from being outbid.
      // entry.matchedAmericanOdds is already BETTOR-side (it is -rawMatchedOdds
      // on the live path, and db.js round-trips it unchanged through the
      // matched_odds column), so it compares directly against row.offeredOdds.
      // This previously ADDED the two on the belief the field was SP-side,
      // which made a true tie compute as 2x the price — the mirror image of
      // the live path's bug. See _isOddsTie.
      const tie = _isOddsTie(entry.matchedAmericanOdds, row.offeredOdds);
      entry.outcome = tie ? 'tied_lost' : 'lost';
      // Decrement the 'missed' counter — the parlay was an auction we
      // competed in, not one we sat out. (No dedicated 'lost' counter
      // exists; matched_parlays.outcome is the source of truth for that
      // bucket.)
      if ((marketStats.missedNoQuote || 0) > 0) marketStats.missedNoQuote--;
    }
  }
  // Persist the updated record so the next /market-intel fetch (or the
  // next restart's reload) carries the backfilled values.
  // UPDATE the row recordMatchedParlay already wrote — never insert a second copy.
  db.updateMatchedParlayOutcome(entry).catch(err =>
    log.debug('Market', `matched_parlays backfill update failed for ${entry.parlayId}: ${err.message}`)
  );
}

function decToAm(dec) {
  if (!dec || dec <= 1) return null;
  if (dec >= 2.0) return '+' + Math.round((dec - 1) * 100);
  return '' + Math.round(-100 / (dec - 1));
}

/**
 * Record a declined RFQ with reason.
 */
/**
 * Record a declined RFQ with detailed info.
 * @param {string} reason - 'unknown legs', 'no fair value', 'exposure/limit'
 * @param {object} detail - { legs, knownLegs, unknownLegs, parlayId }
 */
let _declineSkipCache = null;
function _declineSkipReasons() {
  if (_declineSkipCache) return _declineSkipCache;
  const raw = process.env.DECLINE_PERSIST_SKIP_REASONS;
  const list = raw == null ? ['blocked creator'] : String(raw).split(',').map(x => x.trim()).filter(Boolean);
  _declineSkipCache = new Set(list);
  return _declineSkipCache;
}
function recordDecline(reason, detail) {
  declineStats.total++;
  const bucket = reason || 'unknown';
  declineStats.reasons[bucket] = (declineStats.reasons[bucket] || 0) + 1;

  // Track potential volume by reason (leg count as proxy for parlay size)
  if (!declineStats.volumeByReason) declineStats.volumeByReason = {};
  if (!declineStats.volumeByReason[bucket]) declineStats.volumeByReason[bucket] = { count: 0, totalLegs: 0, byLegCount: {} };
  const legCount = (detail?.legs || detail?.knownLegs || []).length + (detail?.unknownLegs || []).length;
  declineStats.volumeByReason[bucket].count++;
  declineStats.volumeByReason[bucket].totalLegs += legCount;
  const lcKey = legCount || 'unknown';
  declineStats.volumeByReason[bucket].byLegCount[lcKey] = (declineStats.volumeByReason[bucket].byLegCount[lcKey] || 0) + 1;
  const declinedAt = new Date().toISOString();
  const isLimit = LIMIT_REASONS.has(bucket);

  // Rolling log (keep last 200, newest first) — used by the limit-alert banner
  declineStats.recent.unshift({
    reason: bucket,
    detail: detail?.declineDetail || null,
    parlayId: detail?.parlayId || null,
    time: declinedAt,
    isLimit,
  });
  if (declineStats.recent.length > 200) declineStats.recent.pop();

  // Full-event rolling log with timestamps for /decline-audit windowing.
  // Capture enough context per entry so time-filtered stats can be recomputed
  // on demand without re-summarizing all-session counters.
  declineStats.recentDeclineEvents.push({
    time: declinedAt,
    reason: bucket,
    parlayId: detail?.parlayId || null,
    legCount,
    knownLegs: (detail?.knownLegs || []).map(l => ({ sport: l.sport, market: l.market })),
    unknownCategories: detail?.unknownCategories || [],
  });
  if (declineStats.recentDeclineEvents.length > MAX_DECLINE_EVENTS) {
    declineStats.recentDeclineEvents.shift();
  }

  // Index by parlayId so matched-parlay "No quote" rows can explain which leg caused the miss
  if (detail?.parlayId) {
    declinesByParlayId[detail.parlayId] = {
      reason: bucket,
      unknownLineIds: detail.unknownLegs || [],
      unknownDetails: detail.unknownSports || [],
      // Full unknownCategories entries (with marketName, propType,
      // playerName, line, etc.) keyed by lineId for the matched-parlay
      // leg-row enrichment. Lets the dashboard render "Wendell Carter Jr.
      // (pra_combo, 9.5)" instead of "Unknown / - / -" when an unknown
      // leg blocks a quote.
      unknownCategories: detail.unknownCategories || [],
      declineDetail: detail.declineDetail || null,
      declinedAt,
    };
    declineIdOrder.push(detail.parlayId);
    while (declineIdOrder.length > MAX_DECLINE_ENTRIES) {
      const old = declineIdOrder.shift();
      delete declinesByParlayId[old];
    }
  }

  // Persist to Supabase (fire-and-forget, batched in db.js). Reasons in
  // DECLINE_PERSIST_SKIP_REASONS (default 'blocked creator') are counted in
  // memory above but never written: quote-bot noise that was over half of
  // the ~330 rows/min hitting the declines table (2026-09-25).
  if (_declineSkipReasons().has(bucket)) return;
  db.saveDecline({
    parlayId: detail?.parlayId || null,
    reason: bucket,
    detail: detail?.declineDetail || null,
    knownLegs: detail?.knownLegs || [],
    unknownLineIds: detail?.unknownLegs || [],
    unknownDetails: detail?.unknownSports || [],
    // Structured per-leg breakdown (sport, category, propType, playerName,
    // marketName, line, eventName) — was built in memory above but never
    // persisted before. Required by /unknown-legs-breakdown to aggregate
    // unknown-leg volume by sport and market category.
    unknownCategories: detail?.unknownCategories || [],
    isLimit,
    declinedAt,
  }).catch(() => {});

  // Track sports from unknown legs
  if (detail?.unknownSports) {
    for (const sport of detail.unknownSports) {
      if (!declineStats.unknownSports[sport]) {
        declineStats.unknownSports[sport] = { count: 0, lastSeen: null, recentDeclines: [] };
      }
      declineStats.unknownSports[sport].count++;
      declineStats.unknownSports[sport].lastSeen = new Date().toISOString();
      // Store recent decline detail for this event
      declineStats.unknownSports[sport].recentDeclines.unshift({
        parlayId: detail.parlayId,
        knownLegs: detail.knownLegs || [],
        unknownLegs: detail.unknownLegs || [],
        // Granular per-leg categorization (player_prop, alt_spread, team_total,
        // sub_game, etc.) for the legs we couldn't register. Lets the dashboard
        // render meaningful "why" info when knownLegs is empty.
        unknownCategories: detail.unknownCategories || [],
        time: new Date().toISOString(),
        legCount: (detail.legs || []).length,
      });
      if (declineStats.unknownSports[sport].recentDeclines.length > 5) {
        declineStats.unknownSports[sport].recentDeclines.pop();
      }
    }
  }

  // Track granular unknown leg categories
  if (detail?.unknownCategories) {
    for (const cat of detail.unknownCategories) {
      const c = cat.category || 'unknown';
      if (!declineStats.unknownLegCategories[c]) {
        declineStats.unknownLegCategories[c] = { count: 0, bySport: {}, byResolveReason: {}, byPropType: {}, sampleLegs: [] };
      }
      const bucket2 = declineStats.unknownLegCategories[c];
      bucket2.count++;
      const sp = cat.sport || 'unknown';
      bucket2.bySport[sp] = (bucket2.bySport[sp] || 0) + 1;
      if (cat.resolveReason) {
        bucket2.byResolveReason[cat.resolveReason] = (bucket2.byResolveReason[cat.resolveReason] || 0) + 1;
      }
      // Phase 0 prop-opportunity instrumentation (Apr 26): when an
      // unknown leg was classified as MLB player_prop in websocket.js,
      // it carries a propType sub-bucket ('pitcher_strikeouts',
      // 'hitter_total_bases', etc.). Roll those up here so
      // /prop-opportunity can report what % of player_prop volume is
      // pitcher Ks — the gating metric for whether to subscribe to a
      // paid feed and ship Phase 2.
      if (cat.propType) {
        bucket2.byPropType[cat.propType] = (bucket2.byPropType[cat.propType] || 0) + 1;
        if (!bucket2.byPropType._lastSeen) bucket2.byPropType._lastSeen = {};
        bucket2.byPropType._lastSeen[cat.propType] = new Date().toISOString();
      }
      if (bucket2.sampleLegs.length < 10) {
        bucket2.sampleLegs.push({
          eventName: cat.eventName,
          sport: sp,
          line: cat.line,
          origLine: cat.origLine,
          isKnownEvent: cat.isKnownEvent,
          resolveReason: cat.resolveReason,
          resolveDetail: cat.resolveDetail,
          propType: cat.propType || null,
          marketName: cat.marketName || null,
        });
      }
    }
  }

  // Track exposure-limit declines with structured data
  if (isLimit && detail?.violations) {
    exposureLimitStats.total++;
    exposureLimitStats.byReason[bucket] = (exposureLimitStats.byReason[bucket] || 0) + 1;
    // Use the max violation amount as the representative size
    const maxViolationAmount = Math.max(...detail.violations.map(v => v.wouldBe || 0), 0);
    const sizeBucket = getSizeBucket(maxViolationAmount);
    exposureLimitStats.bySizeBucket[sizeBucket] = (exposureLimitStats.bySizeBucket[sizeBucket] || 0) + 1;
    exposureLimitStats.recent.unshift({
      parlayId: detail.parlayId || null,
      reason: bucket,
      violations: detail.violations,
      estPayout: detail.estPayout || null,
      legCount,
      maxViolationAmount,
      sizeBucket,
      time: declinedAt,
      teams: detail.violations.map(v => v.team),
    });
    if (exposureLimitStats.recent.length > 200) exposureLimitStats.recent.pop();
  }

  // Track near-misses (all legs known but couldn't price)
  // Near-miss reasons include: 'no fair value', 'stale odds', 'parlay too unlikely', 'odds too high'
  // Phase 2 K-prop pricing/data issues are also Near Misses — we tried
  // to price but couldn't (low book coverage, stale cache, no consensus).
  // Intentional blocks (correlation, exposure caps) are NOT included
  // because we never wanted to quote them.
  const nearMissReasons = new Set([
    'no fair value', 'stale odds', 'parlay too unlikely', 'odds too high', 'event started',
    'prop_no_fair_value', 'prop_low_confidence', 'prop_stale',
  ]);
  if (nearMissReasons.has(reason) && detail) {
    declineStats.nearMisses.unshift({
      parlayId: detail.parlayId,
      legs: detail.knownLegs || [],
      time: new Date().toISOString(),
      reason,
      detail: detail.declineDetail || null,
    });
    if (declineStats.nearMisses.length > 500) declineStats.nearMisses.pop();
  }
}

/**
 * Split the "not seen" missed-volume bucket into sub-categories so the
 * operator can tell which kind of coverage gap is producing the volume.
 *
 * Categories (mutually exclusive, first match wins):
 *   1. had_unknown_legs       — at least one leg.wasUnregistered = true
 *                               (should have been classified as 'unknown
 *                               legs' but decline reason was lost)
 *   2. unsupported_sport      — at least one leg has a sport outside
 *                               config.supportedSports (or sport unknown)
 *   3. historical_pre_service — matchedAt before the current process
 *                               booted (prior session, downtime, or
 *                               pre-fix historical data)
 *   4. session_active_gap     — matchedAt within current session but we
 *                               still never saw it (real WS delivery gap
 *                               or sub-second startup window)
 *   5. other                  — unclassified
 *
 * Returns per-bucket totals plus a dailyByBucket map so the dashboard
 * can show "missed $X/day in category Y".
 */
function buildNotSeenBreakdown(missed) {
  let config;
  try { ({ config } = require('../config')); } catch { config = { supportedSports: [] }; }
  const supported = new Set((config.supportedSports || []).map(s => s.toLowerCase()));
  const sessionStart = stats.startedAt;

  const notSeen = missed.filter(m => !m.declineReason);
  const buckets = {
    had_unknown_legs:       { count: 0, totalStake: 0 },
    unsupported_sport:      { count: 0, totalStake: 0 },
    historical_pre_service: { count: 0, totalStake: 0 },
    session_active_gap:     { count: 0, totalStake: 0 },
    other:                  { count: 0, totalStake: 0 },
  };
  // Composition of the not-seen pool — see the addTo() calls below.
  const bySport = {};
  const byMarket = {};
  const byLegCount = {};
  // dailyByBucket[bucket][YYYY-MM-DD] = { count, stake }
  const dailyByBucket = {};
  const ensureDay = (bucket, day) => {
    if (!dailyByBucket[bucket]) dailyByBucket[bucket] = {};
    if (!dailyByBucket[bucket][day]) dailyByBucket[bucket][day] = { count: 0, stake: 0 };
    return dailyByBucket[bucket][day];
  };

  for (const m of notSeen) {
    const legs = m.legs || [];
    const stake = m.matchedStake || 0;
    const day = (m.matchedAt || '').substring(0, 10) || 'unknown';

    let bucket;
    const hasUnregistered = legs.some(l => l.wasUnregistered);
    const legSports = legs.map(l => (l.sport || '').toLowerCase()).filter(Boolean);
    const hasUnsupportedSport = legSports.length > 0 && legSports.some(s => !supported.has(s) && s !== 'unknown');
    const anyUnknownSport = legSports.length === 0 || legSports.some(s => s === 'unknown' || s === '');

    if (hasUnregistered) {
      bucket = 'had_unknown_legs';
    } else if (hasUnsupportedSport || anyUnknownSport) {
      bucket = 'unsupported_sport';
    } else if (m.matchedAt && m.matchedAt < sessionStart) {
      bucket = 'historical_pre_service';
    } else if (m.matchedAt && m.matchedAt >= sessionStart) {
      bucket = 'session_active_gap';
    } else {
      bucket = 'other';
    }

    buckets[bucket].count++;
    buckets[bucket].totalStake += stake;
    const d = ensureDay(bucket, day);
    d.count++;
    d.stake += stake;

    // WHAT are we missing? The bucket alone says "we never saw it" but not
    // whether that's a coverage gap worth closing. Sport + market composition
    // turns "not seen: $2.3M" into an actionable list.
    const addTo = (map, key) => {
      if (!key) return;
      if (!map[key]) map[key] = { count: 0, stake: 0 };
      map[key].count++; map[key].stake += stake;
    };
    const sports = [...new Set(legs.map(l => (l.sport || 'unknown')).filter(Boolean))];
    addTo(bySport, sports.length === 1 ? sports[0] : (sports.length ? 'multi-sport' : 'unknown'));
    for (const l of legs) addTo(byMarket, l.market || l.marketType || 'unknown');
    addTo(byLegCount, String(legs.length || 0) + '-leg');
  }

  // Round and compute averages
  for (const k of Object.keys(buckets)) {
    const b = buckets[k];
    b.totalStake = Math.round(b.totalStake * 100) / 100;
    b.avgStake = b.count > 0 ? Math.round((b.totalStake / b.count) * 100) / 100 : 0;
  }
  for (const bucket of Object.keys(dailyByBucket)) {
    for (const day of Object.keys(dailyByBucket[bucket])) {
      dailyByBucket[bucket][day].stake = Math.round(dailyByBucket[bucket][day].stake * 100) / 100;
    }
  }

  // Also compute combined daily totals across all not-seen parlays
  // so the dashboard can show an overall daily missed-volume chart.
  const dailyTotals = {};
  for (const bucket of Object.keys(dailyByBucket)) {
    for (const [day, stats2] of Object.entries(dailyByBucket[bucket])) {
      if (!dailyTotals[day]) dailyTotals[day] = { count: 0, stake: 0 };
      dailyTotals[day].count += stats2.count;
      dailyTotals[day].stake += stats2.stake;
    }
  }
  for (const day of Object.keys(dailyTotals)) {
    dailyTotals[day].stake = Math.round(dailyTotals[day].stake * 100) / 100;
  }

  const round2 = (m) => Object.fromEntries(Object.entries(m)
    .map(([k, v]) => [k, { count: v.count, stake: Math.round(v.stake * 100) / 100 }])
    .sort((a, b) => b[1].stake - a[1].stake));

  return {
    totalCount: notSeen.length,
    totalStake: Math.round(notSeen.reduce((s, m) => s + (m.matchedStake || 0), 0) * 100) / 100,
    buckets,
    // Composition of the not-seen pool. bySport/byLegCount count PARLAYS;
    // byMarket counts LEGS (a parlay contributes one entry per leg), so its
    // counts exceed the parlay total by design.
    bySport: round2(bySport),
    byMarket: round2(byMarket),
    byLegCount: round2(byLegCount),
    dailyByBucket,
    dailyTotals,
    sessionStart,
    // ⚠ This breakdown is computed from the IN-MEMORY matchedParlays buffer,
    // while the headline "not seen" count on /market-intel comes from the 7d
    // Supabase rollup. The buffer is smaller, so totalCount here is normally
    // LESS than the headline (4,711 of 9,081 on 2026-07-29). Surface both so
    // the dashboard can say what share of the pool the breakdown explains
    // instead of implying full coverage.
    coverageNote: 'computed from the in-memory matched-parlay buffer; the headline "not seen" total comes from the 7d rollup and is larger',
  };
}

/**
 * Breakdown of RFQs we declined (and potentially matched parlays we missed)
 * because the request exceeded one of our risk thresholds. Powers the
 * Analytics tab "Missed Volume from Risk Limits" chart.
 *
 * Two data sources:
 *  - declineStats.recentDeclineEvents: every decline with timestamp + reason.
 *    Gives us the REQUEST count per day (all RFQs, not just ones that
 *    matched to another SP).
 *  - matchedParlays with declineReason in RISK_LIMIT_REASONS: gives us the
 *    actual STAKE amounts on the subset that another SP won. This is the
 *    real dollar volume we left on the table.
 *
 * Daily table is keyed by YYYY-MM-DD with counts + stake per reason.
 */
const RISK_LIMIT_REASONS = new Set([
  'team exposure limit',
  'game exposure limit',
  'leg exposure limit',
  'portfolio drawdown limit',
  'odds too high',
]);

// ---------------------------------------------------------------------------
// PERSISTENT 7-DAY ROLLUP — Declines + Missed Volume that survive restarts.
// ---------------------------------------------------------------------------
// In-memory `declineStats` + `matchedParlays.declineReason` get wiped on
// every Railway redeploy. To give the dashboard a stable rolling-week view,
// we periodically query Supabase's `declines` + `matched_parlays` tables,
// cross-reference them by parlay_id, and stash the rollup here. `getMarketIntel`
// pulls these values into intel.declines / intel.missedVolume /
// intel.riskLimitMissed in place of the session counters.
const ROLLUP_WINDOW_DAYS = 7;
// Refresh cadence for the 7-day persistent rollup. This was 60s, but the
// underlying query loads up to 200k decline rows + matched rows into memory
// and was observed taking 78-119s per pass — i.e. each refresh barely
// finished before the next one fired (>100% duty cycle), keeping the box
// almost continuously paginating Supabase. A 7-DAY rollup does not need
// minute granularity; 10 min cuts the load ~10x with no meaningful staleness.
// Env-tunable via ROLLUP_REFRESH_MINUTES. (Real fix is a SQL GROUP BY RPC —
// see scripts/_declines_rollup_rpc.sql — which makes this near-free.)
const ROLLUP_REFRESH_MS = Math.max(1, Number(process.env.ROLLUP_REFRESH_MINUTES) || 10) * 60 * 1000;

let cachedRollup7d = {
  refreshedAt: null,
  windowDays: ROLLUP_WINDOW_DAYS,
  // Declines aggregate over last 7d
  declines: { total: 0, reasons: {}, volumeByReason: {} },
  // Matched parlays we missed (any reason) over last 7d
  missedVolume: { totalMissed: 0, totalStake: 0, byReason: {} },
  // Risk-limit-only subset, daily + by reason (drives the stacked-bar chart)
  riskLimitMissed: {
    byDay: {},
    byReason: {},
    grandTotal: { count: 0, stake: 0 },
    reasons: [...RISK_LIMIT_REASONS],
  },
};

// Build the cachedRollup7d shape from the SQL-aggregate RPC outputs
// (db.getDeclinesRollup7d). Parity with the in-Node aggregation below — see
// scripts/_declines_rollup_rpc.sql PARITY NOTES. rollup/missed rows carry a
// `day` (ET date); histogram carries leg_bucket.
function buildRollupFromAggregates({ rollup, histogram, missed }) {
  const declinesByReason = {};
  const volumeByReason = {};
  let declinesTotal = 0;
  for (const row of (rollup || [])) {
    const reason = row.reason || 'unknown';
    const cnt = Number(row.cnt) || 0;
    const legs = Number(row.total_legs) || 0;
    declinesByReason[reason] = (declinesByReason[reason] || 0) + cnt;
    declinesTotal += cnt;
    if (!volumeByReason[reason]) volumeByReason[reason] = { count: 0, totalLegs: 0, byLegCount: {} };
    volumeByReason[reason].count += cnt;
    volumeByReason[reason].totalLegs += legs;
  }
  for (const row of (histogram || [])) {
    const reason = row.reason || 'unknown';
    const bucket = String(row.leg_bucket);
    const cnt = Number(row.cnt) || 0;
    if (!volumeByReason[reason]) volumeByReason[reason] = { count: 0, totalLegs: 0, byLegCount: {} };
    volumeByReason[reason].byLegCount[bucket] = (volumeByReason[reason].byLegCount[bucket] || 0) + cnt;
  }
  let mvCount = 0, mvStake = 0;
  const mvByReason = {};
  for (const row of (missed || [])) {
    const reason = row.reason || 'not seen';
    const cnt = Number(row.cnt) || 0;
    const stake = Number(row.total_stake) || 0;
    mvCount += cnt;
    mvStake += stake;
    if (!mvByReason[reason]) mvByReason[reason] = { count: 0, totalStake: 0, avgStake: 0 };
    mvByReason[reason].count += cnt;
    mvByReason[reason].totalStake += stake;
  }
  for (const r of Object.keys(mvByReason)) {
    const v = mvByReason[r];
    v.totalStake = Math.round(v.totalStake * 100) / 100;
    v.avgStake = v.count > 0 ? Math.round(v.totalStake / v.count * 100) / 100 : 0;
  }
  // Risk-limit subset: counts from declines (rollup), stake from missed matches.
  const rlmByDay = {};
  const ensureDay = (day) => { if (!rlmByDay[day]) rlmByDay[day] = { totalCount: 0, totalStake: 0, byReason: {} }; return rlmByDay[day]; };
  for (const row of (rollup || [])) {
    if (!RISK_LIMIT_REASONS.has(row.reason)) continue;
    const day = String(row.day).substring(0, 10);
    const cnt = Number(row.cnt) || 0;
    const b = ensureDay(day);
    b.totalCount += cnt;
    if (!b.byReason[row.reason]) b.byReason[row.reason] = { count: 0, stake: 0 };
    b.byReason[row.reason].count += cnt;
  }
  for (const row of (missed || [])) {
    if (!RISK_LIMIT_REASONS.has(row.reason)) continue;
    const day = String(row.day).substring(0, 10);
    const stake = Number(row.total_stake) || 0;
    const b = ensureDay(day);
    b.totalStake += stake;
    if (!b.byReason[row.reason]) b.byReason[row.reason] = { count: 0, stake: 0 };
    b.byReason[row.reason].stake += stake;
  }
  let grandCount = 0, grandStake = 0;
  const rlmByReason = {};
  for (const day of Object.keys(rlmByDay)) {
    rlmByDay[day].totalStake = Math.round(rlmByDay[day].totalStake * 100) / 100;
    grandCount += rlmByDay[day].totalCount;
    grandStake += rlmByDay[day].totalStake;
    for (const [r, sub] of Object.entries(rlmByDay[day].byReason)) {
      sub.stake = Math.round(sub.stake * 100) / 100;
      if (!rlmByReason[r]) rlmByReason[r] = { count: 0, stake: 0 };
      rlmByReason[r].count += sub.count;
      rlmByReason[r].stake += sub.stake;
    }
  }
  for (const r of Object.keys(rlmByReason)) rlmByReason[r].stake = Math.round(rlmByReason[r].stake * 100) / 100;
  return {
    refreshedAt: new Date().toISOString(),
    windowDays: ROLLUP_WINDOW_DAYS,
    declines: { total: declinesTotal, reasons: declinesByReason, volumeByReason },
    missedVolume: { totalMissed: mvCount, totalStake: Math.round(mvStake * 100) / 100, byReason: mvByReason },
    riskLimitMissed: {
      byDay: rlmByDay,
      byReason: rlmByReason,
      grandTotal: { count: grandCount, stake: Math.round(grandStake * 100) / 100 },
      reasons: [...RISK_LIMIT_REASONS],
    },
  };
}

async function refreshPersistentRollup7d() {
  if (!db.isEnabled()) return;
  try {
    const fromIso = new Date(Date.now() - ROLLUP_WINDOW_DAYS * 24 * 3600 * 1000).toISOString();
    // Fast path: SQL-aggregate RPCs (scripts/_declines_rollup_rpc.sql). Returns
    // null if the functions aren't deployed yet → fall through to the in-Node
    // aggregation below (no regression). The RPC path avoids pulling 200k+ rows
    // into Node and fixes the 7-day risk-limit breakdown collapsing to one day.
    const agg = await db.getDeclinesRollup7d(fromIso);
    if (agg) {
      cachedRollup7d = buildRollupFromAggregates(agg);
      log.info('Market', `7d rollup refreshed via RPC: ${cachedRollup7d.declines.total} declines, ${cachedRollup7d.missedVolume.totalMissed} missed fills, $${cachedRollup7d.missedVolume.totalStake.toFixed(2)} stake`);
      return;
    }
    // RPC failed. The in-Node fallback below pages up to 200k decline rows
    // (with leg JSON) plus 50k matched parlays into memory every 10 minutes.
    // It runs exactly when Supabase is already slow (that is why the RPC
    // failed), so it deepened the DB timeouts and burned the event loop that
    // every Order Book placement waits on (2026-11-01: loop p50 300-475ms at
    // the 1pm NFL kickoff). Keep the last good rollup instead; this is a
    // dashboard statistic. ROLLUP_JS_FALLBACK=1 restores the old behaviour.
    if (process.env.ROLLUP_JS_FALLBACK !== '1') {
      log.warn('Market', `7d rollup RPC failed -> keeping the last rollup${cachedRollup7d.refreshedAt ? ' from ' + cachedRollup7d.refreshedAt : ' (none yet)'}; JS fallback is off`);
      return;
    }
    const [declines, matched] = await Promise.all([
      db.loadDeclinesSince(fromIso),
      db.loadMatchedParlaysSince(fromIso),
    ]);

    // parlay_id → reason map for cross-referencing missed matches back
    // to the reason we declined them for.
    const declineByParlay = {};
    for (const d of declines) {
      if (d.parlay_id) declineByParlay[d.parlay_id] = d.reason || 'unknown';
    }

    // Declines aggregate
    const declinesByReason = {};
    const volumeByReason = {};
    for (const d of declines) {
      const reason = d.reason || 'unknown';
      declinesByReason[reason] = (declinesByReason[reason] || 0) + 1;
      if (!volumeByReason[reason]) volumeByReason[reason] = { count: 0, totalLegs: 0, byLegCount: {} };
      const legs = Array.isArray(d.known_legs) ? d.known_legs : [];
      const legCount = legs.length;
      const lcKey = legCount > 10 ? '10+' : String(legCount);
      volumeByReason[reason].count++;
      volumeByReason[reason].totalLegs += legCount;
      volumeByReason[reason].byLegCount[lcKey] = (volumeByReason[reason].byLegCount[lcKey] || 0) + 1;
    }

    // Missed volume (any reason) — matched_parlays where we_quoted=false
    let mvCount = 0;
    let mvStake = 0;
    const mvByReason = {};
    for (const m of matched) {
      if (m.we_quoted) continue;
      mvCount++;
      const stake = Number(m.matched_stake) || 0;
      mvStake += stake;
      const reason = declineByParlay[m.parlay_id] || 'not seen';
      if (!mvByReason[reason]) mvByReason[reason] = { count: 0, totalStake: 0, avgStake: 0 };
      mvByReason[reason].count++;
      mvByReason[reason].totalStake += stake;
    }
    for (const r of Object.keys(mvByReason)) {
      const v = mvByReason[r];
      v.totalStake = Math.round(v.totalStake * 100) / 100;
      v.avgStake = v.count > 0 ? Math.round(v.totalStake / v.count * 100) / 100 : 0;
    }

    // Risk-limit subset — daily stacked-bar source
    const rlmByDay = {};
    const ensureDay = (day) => {
      if (!rlmByDay[day]) rlmByDay[day] = { totalCount: 0, totalStake: 0, byReason: {} };
      return rlmByDay[day];
    };
    for (const d of declines) {
      if (!RISK_LIMIT_REASONS.has(d.reason)) continue;
      const day = (d.declined_at || '').substring(0, 10);
      if (!day) continue;
      const bucket = ensureDay(day);
      bucket.totalCount++;
      if (!bucket.byReason[d.reason]) bucket.byReason[d.reason] = { count: 0, stake: 0 };
      bucket.byReason[d.reason].count++;
    }
    for (const m of matched) {
      if (m.we_quoted) continue;
      const reason = declineByParlay[m.parlay_id];
      if (!RISK_LIMIT_REASONS.has(reason)) continue;
      const day = (m.matched_at || '').substring(0, 10);
      if (!day) continue;
      const stake = Number(m.matched_stake) || 0;
      const bucket = ensureDay(day);
      bucket.totalStake += stake;
      if (!bucket.byReason[reason]) bucket.byReason[reason] = { count: 0, stake: 0 };
      bucket.byReason[reason].stake += stake;
    }
    let grandCount = 0;
    let grandStake = 0;
    const rlmByReason = {};
    for (const day of Object.keys(rlmByDay)) {
      rlmByDay[day].totalStake = Math.round(rlmByDay[day].totalStake * 100) / 100;
      grandCount += rlmByDay[day].totalCount;
      grandStake += rlmByDay[day].totalStake;
      for (const [r, sub] of Object.entries(rlmByDay[day].byReason)) {
        sub.stake = Math.round(sub.stake * 100) / 100;
        if (!rlmByReason[r]) rlmByReason[r] = { count: 0, stake: 0 };
        rlmByReason[r].count += sub.count;
        rlmByReason[r].stake += sub.stake;
      }
    }
    for (const r of Object.keys(rlmByReason)) {
      rlmByReason[r].stake = Math.round(rlmByReason[r].stake * 100) / 100;
    }

    cachedRollup7d = {
      refreshedAt: new Date().toISOString(),
      windowDays: ROLLUP_WINDOW_DAYS,
      declines: { total: declines.length, reasons: declinesByReason, volumeByReason },
      missedVolume: { totalMissed: mvCount, totalStake: Math.round(mvStake * 100) / 100, byReason: mvByReason },
      riskLimitMissed: {
        byDay: rlmByDay,
        byReason: rlmByReason,
        grandTotal: { count: grandCount, stake: Math.round(grandStake * 100) / 100 },
        reasons: [...RISK_LIMIT_REASONS],
      },
    };
    log.info('Market', `7d rollup refreshed: ${declines.length} declines, ${mvCount} missed fills, $${cachedRollup7d.missedVolume.totalStake.toFixed(2)} stake`);
  } catch (err) {
    log.warn('Market', `refreshPersistentRollup7d error: ${err.message}`);
  }
}

function startPersistentRollupRefresher() {
  // Fire once immediately, then on the interval. Boot-time call is
  // fire-and-forget so it doesn't block startup if Supabase is slow.
  refreshPersistentRollup7d().catch(() => {});
  setInterval(() => {
    refreshPersistentRollup7d().catch(() => {});
  }, ROLLUP_REFRESH_MS).unref();
}

function getPersistentRollup7d() {
  return cachedRollup7d;
}

function buildRiskLimitMissedVolume() {
  // Init empty daily rollup
  const byDay = {}; // day → { totalCount, totalStake, byReason: { reason: { count, stake } } }
  const ensureDay = (day) => {
    if (!byDay[day]) byDay[day] = { totalCount: 0, totalStake: 0, byReason: {} };
    return byDay[day];
  };
  const ensureReason = (day, reason) => {
    const d = ensureDay(day);
    if (!d.byReason[reason]) d.byReason[reason] = { count: 0, stake: 0 };
    return d.byReason[reason];
  };

  // 1. Request counts — walk all decline events tagged with a risk reason
  for (const ev of declineStats.recentDeclineEvents || []) {
    if (!RISK_LIMIT_REASONS.has(ev.reason)) continue;
    const day = (ev.time || '').substring(0, 10);
    if (!day) continue;
    const d = ensureDay(day);
    d.totalCount++;
    const r = ensureReason(day, ev.reason);
    r.count++;
  }

  // 2. Real stake amounts — walk matched parlays where we declined for risk
  for (const m of matchedParlays) {
    if (m.weQuoted) continue;
    if (!RISK_LIMIT_REASONS.has(m.declineReason)) continue;
    const day = (m.matchedAt || '').substring(0, 10);
    if (!day) continue;
    const stake = m.matchedStake || 0;
    const d = ensureDay(day);
    d.totalStake += stake;
    const r = ensureReason(day, m.declineReason);
    r.stake += stake;
    // Note: the request count was already incremented from
    // recentDeclineEvents above, so we don't double-count here.
  }

  // Round stakes
  for (const day of Object.keys(byDay)) {
    byDay[day].totalStake = Math.round(byDay[day].totalStake * 100) / 100;
    for (const r of Object.keys(byDay[day].byReason)) {
      byDay[day].byReason[r].stake = Math.round(byDay[day].byReason[r].stake * 100) / 100;
    }
  }

  // Reason totals across all days
  const byReason = {};
  let grandCount = 0;
  let grandStake = 0;
  for (const day of Object.keys(byDay)) {
    grandCount += byDay[day].totalCount;
    grandStake += byDay[day].totalStake;
    for (const [reason, r] of Object.entries(byDay[day].byReason)) {
      if (!byReason[reason]) byReason[reason] = { count: 0, stake: 0 };
      byReason[reason].count += r.count;
      byReason[reason].stake += r.stake;
    }
  }
  for (const r of Object.keys(byReason)) {
    byReason[r].stake = Math.round(byReason[r].stake * 100) / 100;
  }

  return {
    byDay,
    byReason,
    grandTotal: { count: grandCount, stake: Math.round(grandStake * 100) / 100 },
    reasons: [...RISK_LIMIT_REASONS],
  };
}

// /market-intel ships declines.unknownSports to every dashboard poll (~10s). Uncapped it held
// every distinct unknown leg since boot (10,334 keys, 76 MB on 2026-12-08, each with 5 full
// recent-decline snapshots) and was ~90% of px-rfq's Railway egress. The wire copy keeps the
// UNKNOWN_SPORTS_WIRE_MAX entries most worth looking at (highest count, then most recent) with
// at most UNKNOWN_SPORTS_WIRE_DECLINES snapshots each; the in-memory map drops entries not seen
// for UNKNOWN_SPORTS_TTL_H hours. count / lastSeen are untouched.
const UNKNOWN_SPORTS_WIRE_MAX = parseInt(process.env.UNKNOWN_SPORTS_WIRE_MAX) || 500;
const UNKNOWN_SPORTS_WIRE_DECLINES = 2;
const UNKNOWN_SPORTS_TTL_H = parseFloat(process.env.UNKNOWN_SPORTS_TTL_H) || 24;
function pruneUnknownSports(now = Date.now()) {
  const cutoff = now - UNKNOWN_SPORTS_TTL_H * 3600 * 1000;
  let dropped = 0;
  for (const [k, v] of Object.entries(declineStats.unknownSports)) {
    const t = v && typeof v === 'object' && v.lastSeen ? Date.parse(v.lastSeen) : NaN;
    if (!isNaN(t) && t < cutoff) { delete declineStats.unknownSports[k]; dropped++; }
  }
  return dropped;
}
function _unknownSportsForWire() {
  pruneUnknownSports();
  const cnt = v => (v && typeof v === 'object' ? v.count || 0 : v || 0);
  const ts = v => (v && typeof v === 'object' && v.lastSeen ? Date.parse(v.lastSeen) || 0 : 0);
  const entries = Object.entries(declineStats.unknownSports)
    .sort((a, b) => (cnt(b[1]) - cnt(a[1])) || (ts(b[1]) - ts(a[1])));
  const out = {};
  for (const [k, v] of entries.slice(0, UNKNOWN_SPORTS_WIRE_MAX)) {
    out[k] = (v && typeof v === 'object')
      ? { count: v.count, lastSeen: v.lastSeen, recentDeclines: (v.recentDeclines || []).slice(0, UNKNOWN_SPORTS_WIRE_DECLINES) }
      : v;
  }
  return out;
}

function getMarketIntel(limit = 50) {
  // Lazy backfill: scan recent matched parlays for entries missing
  // ourAmericanOdds and trigger async DB lookup for them. Each entry
  // sets _backfillAttempted on first call so we don't re-query on every
  // /market-intel poll. Mutations land on the entries before the next
  // dashboard render. Bounded to the rendered window (limit) plus a
  // small lookahead so we don't scan the entire 5000-entry buffer.
  const backfillScan = matchedParlays.slice(0, Math.min(limit + 50, matchedParlays.length));
  for (const m of backfillScan) {
    if (m && m.ourAmericanOdds == null && m.parlayId && !m._backfillAttempted) {
      backfillOurOddsFromDb(m).catch(() => {});
    }
  }

  return {
    stats: { ...marketStats },
    // Session-scoped fill-rate counters keyed by rawSport|legCount.
    // Authoritative denominator for fill rate — orders map can't be used
    // because loadFromDb skips unfilled 'quoted' rows. Resets on boot;
    // sessionStartedAt tells the dashboard what window this covers.
    sessionFillBuckets: { ...sessionFillBuckets },
    // Pre-aggregated fill-rate buckets for each dashboard timeframe
    // selector. Computed from the rolling fillBucketEvents log so the
    // client doesn't need to ship/parse the raw events (can be hundreds
    // of thousands of entries). Shape mirrors sessionFillBuckets:
    //   { 'rawSport|legCount': { submitted, filled } }
    fillBucketsByWindow: (() => {
      pruneFillBucketEvents();
      const now = Date.now();
      const cutoffs = {
        '24h': now - 24 * 60 * 60 * 1000,
        '7d':  now - 7 * 24 * 60 * 60 * 1000,
        '30d': now - 30 * 24 * 60 * 60 * 1000,
      };
      const out = { '24h': {}, '7d': {}, '30d': {} };
      // Single backward pass — stop once we're past 30d (array is
      // chronological by insertion).
      for (let i = fillBucketEvents.length - 1; i >= 0; i--) {
        const ev = fillBucketEvents[i];
        if (ev.t < cutoffs['30d']) break;
        for (const label of ['30d', '7d', '24h']) {
          if (ev.t < cutoffs[label]) continue;
          const b = out[label];
          if (!b[ev.key]) b[ev.key] = { submitted: 0, filled: 0 };
          if (ev.kind === 'submit') b[ev.key].submitted++;
          else if (ev.kind === 'fill') b[ev.key].filled++;
        }
      }
      return out;
    })(),
    sessionStartedAt: stats.startedAt,
    // Persistent 7-day rollup. `cachedRollup7d` is repopulated every 60s
    // from Supabase (declines + matched_parlays tables) so the totals
    // survive Railway restarts. Falls back to session counters until the
    // first refresh completes.
    rollupWindowDays: cachedRollup7d.windowDays,
    rollupRefreshedAt: cachedRollup7d.refreshedAt,
    declines: {
      total: cachedRollup7d.refreshedAt ? cachedRollup7d.declines.total : declineStats.total,
      reasons: cachedRollup7d.refreshedAt
        ? { ...cachedRollup7d.declines.reasons }
        : { ...declineStats.reasons },
      volumeByReason: cachedRollup7d.refreshedAt
        ? cachedRollup7d.declines.volumeByReason
        : (declineStats.volumeByReason || {}),
      // Session-only fields below — used for live drilldowns, not rollups.
      // Capped (2026-12-08): the full map grew to 10K+ keys / 76 MB and every open dashboard
      // re-downloaded it every ~10s (~90% of px-rfq's Railway egress). See _unknownSportsForWire.
      unknownSports: _unknownSportsForWire(),
      unknownLegCategories: declineStats.unknownLegCategories || {},
      unsupportedMarkets: declineStats.unsupportedMarkets || {},
      nearMissCount: declineStats.nearMisses.length,
      recentNearMisses: declineStats.nearMisses.slice(0, 500),
      recentDeclineEvents: declineStats.recentDeclineEvents || [],
    },
    // Volume analysis: matched parlays we missed, with real stake data.
    // Sourced from the 7d Supabase rollup so totals persist across restarts.
    missedVolume: cachedRollup7d.refreshedAt
      ? {
          totalMissed: cachedRollup7d.missedVolume.totalMissed,
          totalStake: cachedRollup7d.missedVolume.totalStake,
          byReason: cachedRollup7d.missedVolume.byReason,
          notSeenBreakdown: buildNotSeenBreakdown(matchedParlays.filter(m => !m.weQuoted)),
        }
      : (() => {
          const missed = matchedParlays.filter(m => !m.weQuoted);
          const byReason = {};
          let totalStake = 0;
          for (const m of missed) {
            const reason = m.declineReason || 'not seen';
            if (!byReason[reason]) byReason[reason] = { count: 0, totalStake: 0, avgStake: 0 };
            byReason[reason].count++;
            byReason[reason].totalStake += (m.matchedStake || 0);
            totalStake += (m.matchedStake || 0);
          }
          for (const r of Object.keys(byReason)) {
            byReason[r].avgStake = byReason[r].count > 0 ? Math.round(byReason[r].totalStake * 100) / 100 : 0;
          }
          return {
            totalMissed: missed.length,
            totalStake: Math.round(totalStake * 100) / 100,
            byReason,
            notSeenBreakdown: buildNotSeenBreakdown(missed),
          };
        })(),
    // Risk-limit decline breakdown for the Analytics tab — 7d persistent.
    riskLimitMissed: cachedRollup7d.refreshedAt
      ? cachedRollup7d.riskLimitMissed
      : buildRiskLimitMissedVolume(),
    recentMatched: matchedParlays.slice(0, limit),
    // Network fills on events with zero registered lines (session-scoped).
    // Non-zero here = we are leaving specific, identifiable events dark —
    // check /status lastSeed.unmatchedEventDetails for the seed-side reason.
    unquotedNetworkFills: {
      totalFills: _unquotedNetworkFills.totalFills,
      totalStake: Math.round(_unquotedNetworkFills.totalStake * 100) / 100,
      byEvent: Object.fromEntries(Object.entries(_unquotedNetworkFills.byEvent)
        .sort((a, b) => b[1].stake - a[1].stake).slice(0, 20)
        .map(([k, v]) => [k, { fills: v.fills, stake: Math.round(v.stake * 100) / 100 }])),
    },
    // Equal-price auction outcomes vs our submit latency. If tiedLost median
    // latency sits meaningfully above won median over a decent sample, submit
    // speed is deciding ties and latency work has direct fill-rate ROI; if
    // they're indistinguishable, ties are bettor-choice and the lever is
    // price (one-tick improvement), not speed.
    tieBreakDiagnostics: (() => {
      const med = (a) => {
        if (!a.length) return null;
        const s = [...a].sort((x, y) => x - y);
        return s[Math.floor(s.length / 2)];
      };
      return {
        tiedLost: { n: _tieBreakStats.tiedLost.n, medianSubmitMs: med(_tieBreakStats.tiedLost.latencies) },
        won: { n: _tieBreakStats.won.n, medianSubmitMs: med(_tieBreakStats.won.latencies) },
      };
    })(),
    quoteWinRate: marketStats.weQuoted > 0 ? (marketStats.weWon / marketStats.weQuoted * 100).toFixed(1) + '%' : '-',
    // Quote-fisher activity. Surfaced next to the rate metrics because it is
    // the denominator caveat: a 2026-08-03 audit found 79.7% of a 30-day quote
    // sample came from four zero-fill fishers, making every naive fill-rate
    // number ~5x too low. Classification is from the request stream only.
    fisherActivity: (() => {
      try { return require('./creator-activity').stats(10); }
      catch (_) { return null; }
    })(),
    coverageRate: marketStats.totalMatched > 0 ? (marketStats.weQuoted / marketStats.totalMatched * 100).toFixed(1) + '%' : '-',
    // Sport breakdown of matched parlays
    matchedBySport: (() => {
      const bySport = {};
      for (const m of matchedParlays) {
        const knownSports = [...new Set((m.legs || []).map(l => l.sport).filter(s => s && s !== 'unknown'))];
        let bucket;
        if (knownSports.length === 0) bucket = 'Unknown';
        else if (knownSports.length === 1) bucket = knownSports[0];
        else bucket = 'Multi-league';
        if (!bySport[bucket]) bySport[bucket] = { count: 0, weQuoted: 0, missed: 0, avgStake: 0, totalStake: 0 };
        bySport[bucket].count++;
        bySport[bucket].totalStake += (m.matchedStake || 0);
        if (m.weQuoted) bySport[bucket].weQuoted++;
        else bySport[bucket].missed++;
      }
      for (const s of Object.keys(bySport)) {
        bySport[s].avgStake = bySport[s].count > 0 ? bySport[s].totalStake / bySport[s].count : 0;
      }
      return bySport;
    })(),
    // Competitive/drift entries — every matched event is a WIN under Alec's
    // confirmed event model. The "gap" metric that used to compare our
    // odds to a competitor's is actually drift (originalOdds vs final
    // confirmed odds after any re-confirmation). We keep the field name
    // for UI compatibility but its meaning is narrower.
    //
    // Historical entries with outcome='lost' or outcome='other_sp' are
    // misclassified from the pre-fix era — exclude them from the live
    // view so fill-rate and drift numbers aren't polluted. A separate
    // DB migration can retroactively relabel those rows, but filtering
    // here means the operator sees clean numbers immediately.
    competitive: (() => {
      const quoted = matchedParlays.filter(m =>
        m.weQuoted
        && m.ourAmericanOdds != null
        && m.matchedAmericanOdds != null
        && m.outcome !== 'lost'  // legacy misclassification
        && m.outcome !== 'other_sp'  // ditto
        && m.outcome !== 'tied_lost'  // same-price LOSS — another SP's fill, never ours
      );
      if (quoted.length === 0) return { entries: [], summary: null };

      const entries = quoted.map(m => {
        const ourOdds = Number(m.ourAmericanOdds);
        const winOdds = Number(m.matchedAmericanOdds);
        const ourDecimal = m.ourDecimalOdds || (ourOdds >= 100 ? 1 + ourOdds/100 : ourOdds < -100 ? 1 + 100/Math.abs(ourOdds) : null);
        const winDecimal = m.winDecimalOdds || (winOdds >= 100 ? 1 + winOdds/100 : winOdds < -100 ? 1 + 100/Math.abs(winOdds) : null);
        const ourProb = americanToProb(ourOdds);
        const winProb = americanToProb(winOdds);
        // gapProb now represents DRIFT: positive = final confirmed price
        // was tighter than what we originally offered.
        const gapProb = ourProb - winProb;
        return {
          parlayId: m.parlayId,
          teams: (m.legs || []).map(l => l.team).filter(t => t !== 'Unknown').join(', '),
          legs: m.legs || [],
          legCount: m.legCount,
          ourOdds,
          winOdds,
          ourDecimal: ourDecimal ? Math.round(ourDecimal * 1000) / 1000 : null,
          winDecimal: winDecimal ? Math.round(winDecimal * 1000) / 1000 : null,
          ourProb: Math.round(ourProb * 10000) / 100,
          winProb: Math.round(winProb * 10000) / 100,
          gapProb: Math.round(gapProb * 10000) / 100,
          won: true,  // every entry is a win under Alec's model
          stake: m.matchedStake,
          time: m.matchedAt,
        };
      }).sort((a, b) => (b.time || '').localeCompare(a.time || ''));

      const avgDrift = entries.length > 0 ? entries.reduce((s, e) => s + e.gapProb, 0) / entries.length : 0;

      return {
        entries,
        summary: {
          totalQuoted: entries.length,
          wins: entries.length,
          losses: 0,  // not observable via this event path
          avgGapAll: Math.round(avgDrift * 100) / 100,
          avgGapWins: Math.round(avgDrift * 100) / 100,
          avgGapLosses: null,
        },
      };
    })(),
  };
}

function americanToProb(odds) {
  odds = Number(odds);
  if (odds >= 100) return 100 / (odds + 100);
  if (odds <= -100) return Math.abs(odds) / (Math.abs(odds) + 100);
  return 0.5;
}

// ---------------------------------------------------------------------------
// UNFILLED-QUOTE RETENTION (2026-12-03)
// ---------------------------------------------------------------------------
// Every quote we submit is stored in `orders` as status 'quoted' and, until
// this, was never removed: 132K accumulated in the 56h after the 12/1 restart
// (~2,400/h). Several per-RFQ paths walk the whole map — buildOpenLegRiskMap
// (per exposure check), _rebuildStackIndex (every 2s), getStats (every
// network fill) — so CPU grew linearly with uptime: loop-lag max ~1s at 24h,
// 3-4s at 36h, saturated (busy 99.8%, p50 2-7s) at 56h on 12/3, when /status
// timed out (dashboard "Disconnected"), DB writes timed out and tripped the
// breaker. The nightly 1am push used to restart the trader before it got there.
//
// An unfilled quote is dead 60s after submit (offerValidSeconds), and a network
// fill of a parlay we quoted arrives within 1.9 min of our quote (max over 491
// on 12/2, p99 38s) — that lookup (recordMatchedParlay's weQuoted) is the last
// reader that needs the quote. So unfilled quotes older than
// QUOTE_MEMORY_MAX_AGE_MIN (default 60; 0 = keep forever) are dropped from
// memory. The DB row is untouched (quotes are sampled to parlay_orders anyway).
// Never evicted: anything not 'quoted', anything with an orderUuid or
// confirmedAt, and meta.hydratedQuote rows (the bounded display history loaded
// at boot for the All Quotes table, QUOTE_HISTORY_CAP).
// Floor: whatever the env says, a quote younger than QUOTE_MEMORY_MIN_AGE_MIN
// (30) is never dropped — 15x the longest quote->network-fill delay measured,
// so a mis-set env cannot cost the we_quoted link or an in-flight confirm.
const QUOTE_MEMORY_MIN_AGE_MIN = 30;
function _quoteMemoryMaxAgeMs() {
  const raw = process.env.QUOTE_MEMORY_MAX_AGE_MIN;
  let v = (raw != null && raw !== '') ? Number(raw) : 60;
  if (!Number.isFinite(v) || v < 0) v = 60;
  if (v === 0) return 0; // keep forever
  return Math.max(v, QUOTE_MEMORY_MIN_AGE_MIN) * 60 * 1000;
}

function evictStaleQuotes(nowMs = Date.now()) {
  const maxAgeMs = _quoteMemoryMaxAgeMs();
  if (!(maxAgeMs > 0)) return 0;
  const cutoff = nowMs - maxAgeMs;
  let evicted = 0;
  for (const parlayId in orders) {
    const o = orders[parlayId];
    if (!o || o.status !== 'quoted') continue;
    if (o.orderUuid || o.confirmedAt) continue;
    if (o.meta && o.meta.hydratedQuote) continue;
    const t = Date.parse(o.quotedAt);
    if (!Number.isFinite(t) || t >= cutoff) continue;
    delete orders[parlayId];
    evicted++;
  }
  if (evicted > 0) {
    _stackIndex = null; // drop the cached stacking index so it rebuilds without them
    _quoteEvictStats.total += evicted;
  }
  _quoteEvictStats.lastAt = new Date(nowMs).toISOString();
  _quoteEvictStats.lastEvicted = evicted;
  return evicted;
}

const _quoteEvictStats = { total: 0, lastAt: null, lastEvicted: 0, startedAt: null };
let _quoteEvictTimer = null;

function startQuoteEviction() {
  if (_quoteEvictTimer) return;
  const sec = Number(process.env.QUOTE_MEMORY_SWEEP_SEC) > 0 ? Number(process.env.QUOTE_MEMORY_SWEEP_SEC) : 60;
  _quoteEvictStats.startedAt = new Date().toISOString();
  _quoteEvictTimer = setInterval(() => {
    try {
      const n = evictStaleQuotes();
      if (n > 0) log.info('Orders', `Evicted ${n} unfilled quote(s) older than ${Math.round(_quoteMemoryMaxAgeMs() / 60000)}m from memory (${Object.keys(orders).length} orders held)`);
    } catch (err) {
      log.warn('Orders', `quote eviction failed: ${err.message}`);
    }
  }, sec * 1000);
  if (_quoteEvictTimer.unref) _quoteEvictTimer.unref();
}

function getQuoteEvictionStats() {
  return { ..._quoteEvictStats, maxAgeMin: Math.round(_quoteMemoryMaxAgeMs() / 60000), running: !!_quoteEvictTimer };
}

// Cheap size read for hot log lines (getStats walks the whole map twice).
function getOrderCount() {
  let n = 0;
  for (const _k in orders) n++; // eslint-disable-line no-unused-vars
  return n;
}

// ---------------------------------------------------------------------------
// LOOKUPS
// ---------------------------------------------------------------------------

function findByParlayId(parlayId) {
  return orders[parlayId] || null;
}

// Terminal statuses — parlays here no longer carry forward risk and don't
// count toward stacking. Anything not in this set is treated as "open"
// for stacking-gate purposes.
const TERMINAL_PARLAY_STATUSES = new Set(['settled', 'rejected', 'voided', 'cancelled']);

/**
 * Count currently-open parlays from a given creator that share a specific
 * leg (line_id + selection). "Open" = not in a terminal status.
 *
 * Used by the per-creator leg stacking gate in websocket.handleRFQ to
 * decline new RFQs from a creator who's already laddered N parlays sharing
 * one anchor leg. See config.pricing.maxParlaysPerCreatorLeg.
 *
 * legKey format: `${lineId}:${selection}` — must match the format the
 * caller builds from the new RFQ's legs.
 */
// Per-(creator, legKey) open-parlay index, rebuilt on a short TTL.
//
// WHY: the old implementation scanned ALL orders (terminal included) on EVERY
// call, and the RFQ gate invokes it once PER LEG of EVERY RFQ with a creator_id
// — an O(orders × legs) hot-path cost. Enabling MAX_PARLAYS_PER_CREATOR_LEG
// regressed RFQ p50 latency from <1ms to ~5ms (operator incident 2026-06-07).
// This caches Map<`${creatorId}|${legKey}`, Set<parlayId>> and rebuilds at most
// once per TTL, so per-leg lookups are O(1) and the median RFQ never pays the
// scan (one RFQ per TTL triggers a rebuild; the rest read the cache).
//
// Trade-off: the count can be up to STACK_INDEX_TTL_MS stale, so a creator
// could momentarily exceed the stack limit within that window before the index
// catches up. Acceptable for a soft anti-stacking gate. Rebuilt from the
// authoritative `orders` map, so it self-heals — no lifecycle hooks to drift.
const STACK_INDEX_TTL_MS = 2000;
let _stackIndex = null;   // Map<`${creatorId}|${legKey}`, Set<parlayId>>
let _stackIndexAt = 0;

function _rebuildStackIndex() {
  const idx = new Map();
  for (const parlayId in orders) {
    const o = orders[parlayId];
    if (!o) continue;
    if (TERMINAL_PARLAY_STATUSES.has(o.status)) continue;
    const cid = o.meta && (o.meta.creatorId || o.meta.creator_id);
    if (!cid) continue;
    const legs = o.legs || (o.meta && o.meta.legs) || [];
    for (const l of legs) {
      const lid = l.lineId || l.line_id;
      if (!lid) continue;
      const k = cid + '|' + lid + ':' + (l.selection || '');
      let s = idx.get(k);
      if (!s) { s = new Set(); idx.set(k, s); }
      s.add(parlayId); // Set dedups → a parlay counts once per legKey
    }
  }
  _stackIndex = idx;
  _stackIndexAt = Date.now();
}

function getCreatorLegStackCount(creatorId, legKey) {
  if (!creatorId || !legKey) return 0;
  if (!_stackIndex || (Date.now() - _stackIndexAt) > STACK_INDEX_TTL_MS) {
    _rebuildStackIndex();
  }
  const s = _stackIndex.get(creatorId + '|' + legKey);
  return s ? s.size : 0;
}

/**
 * Manually override a single leg's inferredResult on a confirmed order.
 * Use case: a leg's inferredResult was set wrong by a buggy lookup and
 * the natural re-validation can't heal it (e.g. ESPN cache no longer
 * carries the historical day, TOA fallback returned no match). Updates
 * both order.legs and order.meta.legs (frontend reads either), persists
 * to Supabase, and triggers reconcileSettlements so any settled record
 * tied to this parlay re-derives its won/lost status.
 *
 * Match strategy: case-insensitive substring on team name + exact
 * market match. Returns { ok, before, after, matched } or { ok: false, error }.
 */
async function overrideLegResult(parlayId, teamQuery, market, newResult) {
  if (!parlayId) return { ok: false, error: 'parlayId required' };
  if (!teamQuery) return { ok: false, error: 'teamQuery required' };
  const validResults = ['won', 'lost', 'push', null];
  if (!validResults.includes(newResult)) return { ok: false, error: `inferredResult must be one of: won, lost, push, null` };
  const order = orders[parlayId];
  if (!order) return { ok: false, error: `order not found: ${parlayId}` };
  const tq = String(teamQuery).toLowerCase();
  const mq = market ? String(market).toLowerCase() : null;
  const matchLeg = (l) => {
    const tn = String(l.team || l.teamName || '').toLowerCase();
    const mn = String(l.market || l.marketType || '').toLowerCase();
    const teamOk = tn.includes(tq) || tq.includes(tn);
    const marketOk = !mq || mn === mq;
    return teamOk && marketOk;
  };
  const updated = [];
  for (const list of [order.legs, order.meta?.legs]) {
    if (!Array.isArray(list)) continue;
    for (const l of list) {
      if (!matchLeg(l)) continue;
      const before = l.inferredResult;
      l.inferredResult = newResult;
      // Pin the manual override so the next score-based revalidation
      // sweep doesn't clobber it. checkLegResults checks this flag and
      // skips legs marked manually overridden. Clearing the override is
      // an explicit second call with manuallyOverridden=null implied.
      l.manuallyOverridden = newResult != null ? true : false;
      l.manualOverrideAt = newResult != null ? new Date().toISOString() : null;
      l.liveFairProb = null;
      l.liveFairProbUpdatedAt = null;
      updated.push({ team: l.team || l.teamName, market: l.market || l.marketType, before, after: newResult });
    }
  }
  if (updated.length === 0) return { ok: false, error: `no leg matched team='${teamQuery}' market='${market || '(any)'}'` };
  await db.saveOrder(order).catch((err) => log.warn('Override', `saveOrder failed: ${err.message}`));
  log.warn('Override', `Manual leg override on parlay=${parlayId}: ${updated.map(u => `${u.team}/${u.market} ${u.before}→${u.after}`).join(', ')}`);
  // Re-reconcile any settled record tied to this parlay
  try { reconcileSettlements(); } catch (_) {}
  return { ok: true, parlayId, updated };
}

/**
 * Returns true if all legs of an order have already started (game is
 * finished or in-progress). These orders are awaiting settlement from PX
 * but no longer represent live risk — the outcome is already determined.
 * Used to exclude phantom exposure from stale reconstructed orders.
 */
function isOrderFinished(order) {
  const legs = order.legs || order.meta?.legs || [];
  if (legs.length === 0) return false;
  const now = Date.now();
  // Every leg with a startTime must have started. Legs without a startTime
  // (reconstructed with team='?') are assumed stale if confirmedAt is old.
  let hasAnyTime = false;
  for (const leg of legs) {
    const st = leg.startTime || leg.start_time;
    if (st) {
      hasAnyTime = true;
      if (new Date(st).getTime() > now) return false; // future game
    }
  }
  if (hasAnyTime) return true;
  // No startTime on any leg — use confirmedAt as a proxy. If confirmed
  // more than 8 hours ago, almost certainly finished.
  const ca = order.confirmedAt;
  if (ca && (now - new Date(ca).getTime()) > 8 * 3600 * 1000) return true;
  return false;
}

// ~12h covers any single game (even longest MLB extra innings + cross-country
// travel padding) plus PX settlement lag. Anything older than this with all
// legs started is either a stuck settlement or a reconstructed phantom — not
// live risk we should show on the dashboard.
const STALE_PHANTOM_HOURS = 12;

/**
 * Returns true only for orders that are almost certainly phantom/stuck:
 * every leg started more than STALE_PHANTOM_HOURS ago (or no startTime on
 * any leg and confirmedAt is that old). In-play games that started minutes
 * or hours ago still count as live risk.
 *
 * This is the narrow exclusion used for dashboard "deployed" accounting.
 * isOrderFinished (above) is the broader exclusion used for exposure
 * rebuilds and pre-trade checks where "game has started" is the right
 * semantic regardless of how recently.
 */
function isOrderStalePhantom(order) {
  // Active PX cross-check (reconcileGhostConfirmed) sets meta.phantom=true
  // on orders PX doesn't recognize. Respect that first — it's the most
  // authoritative signal we have.
  if (order.meta && order.meta.phantom) return true;

  const legs = order.legs || order.meta?.legs || [];
  const now = Date.now();
  const cutoff = STALE_PHANTOM_HOURS * 3600 * 1000;

  // Treat 'confirmed' orders with no orderUuid older than 10 min as phantoms. Under Alec's confirmed PX event model, a real fill
  // produces BOTH order.matched (without orderUuid) AND order.finalized
  // (with orderUuid). If 10 min have passed since we promoted to
  // 'confirmed' via the matched path but order.finalized never showed
  // up, the fill was almost certainly not actually placed on PX and
  // it's inflating our Deployed number. Exclude from risk.
  //
  // 10 min is generous — in practice finalize arrives within seconds.
  if (order.status === 'confirmed' && !order.orderUuid) {
    const ca = order.confirmedAt;
    if (ca && (now - new Date(ca).getTime()) > 10 * 60 * 1000) return true;
  }

  let latestStart = 0;
  let hasAnyTime = false;
  for (const leg of legs) {
    const st = leg.startTime || leg.start_time;
    if (st) {
      hasAnyTime = true;
      const t = new Date(st).getTime();
      if (t > latestStart) latestStart = t;
    }
  }
  if (hasAnyTime) {
    // Still live if any leg is future or latest start is within cutoff.
    return (now - latestStart) > cutoff;
  }
  // No leg start times at all — fall back to confirmedAt.
  const ca = order.confirmedAt;
  if (ca && (now - new Date(ca).getTime()) > cutoff) return true;
  return false;
}

/**
 * Get total portfolio risk — sum of SP stakes across all confirmed orders
 * that still represent live exposure (pre-game or in-play, not yet settled).
 *
 * Excludes only stale phantom orders (all legs started >12h ago or no start
 * time and confirmed >12h ago) — those are either stuck settlements or
 * reconstructed-from-PX orders from previous restarts. Without that filter,
 * phantoms inflated this number by tens of thousands. With too broad a filter
 * (e.g. "any leg has started"), in-play games disappear from the dashboard
 * the moment they tip off — hiding real live risk.
 */
/** Live confirmed (open, non-phantom) orders — services/gametime-ev.js walks these. */
function getOpenConfirmedOrders() {
  const out = [];
  for (const order of Object.values(orders)) {
    if (order.status !== 'confirmed' || !(order.confirmedStake > 0)) continue;
    if (isOrderStalePhantom(order)) continue;
    out.push(order);
  }
  return out;
}

/**
 * Orders EV live (services/gametime-ev.js) must keep grading: open fills AND
 * fills settled in the last 48 h whose game time is not finalized. A parlay that
 * settles early on a lost leg still has legs to freeze; dropping it (the first
 * 10/21 build) left only tickets the bettor was still alive on in the leak
 * sample — biased against us (2026-10-21 review).
 */
function getEvLiveCandidates(nowMs = Date.now()) {
  const out = [];
  const cut = nowMs - 48 * 3600e3;
  for (const order of Object.values(orders)) {
    if (!(order.confirmedStake > 0)) continue;
    if (isEvVoid(order)) continue;
    if (order.meta && order.meta.gameTime && order.meta.gameTime.finalizedAt) continue;
    if (order.status === 'confirmed') { if (!isOrderStalePhantom(order)) out.push(order); continue; }
    if (order.status && String(order.status).startsWith('settled_')) {
      const st = Date.parse(order.settledAt || '');
      if (Number.isFinite(st) && st >= cut) out.push(order);
    }
  }
  return out;
}

/** Every real fill (confirmed or settled, phantoms excluded) confirmed at or after `sinceMs`. */
function getConfirmedOrdersSince(sinceMs) {
  const out = [];
  for (const o of Object.values(orders)) {
    if (!(o.confirmedStake > 0)) continue;
    const t = Date.parse(o.confirmedAt || '');
    if (!Number.isFinite(t) || t < sinceMs) continue;
    if (o.status === 'confirmed' && isOrderStalePhantom(o)) continue;
    if (o.meta && o.meta.phantom) continue;
    out.push(o);
  }
  return out;
}

function getTotalPortfolioRisk() {
  let total = 0;
  for (const order of Object.values(orders)) {
    if (order.status !== 'confirmed') continue;
    if (isOrderStalePhantom(order)) continue;
    // confirmedStake IS our SP risk (verified from PX payload). No multiplication.
    total += (order.confirmedStake || 0);
  }
  return total;
}

// (Removed 2026-05-13) getTotalPortfolioRiskCached + invalidation hooks.
// These existed to keep the per-RFQ checkPortfolioRisk call cheap when
// MAX_GROSS_PORTFOLIO_RISK was enabled. The cap was removed; the cache
// + 6 invalidation sites are now dead. getTotalPortfolioRisk (uncached)
// is still used by /status for Deployed display — that's fine, it's
// not on the RFQ hot path.

/**
 * Sum of SP profit across all live (non-phantom) confirmed orders.
 * SP profit = bettor's wager = confirmedStake * 100 / |odds|.
 * This is what we keep if every active parlay settles in our favor.
 */
function getTotalToWin() {
  let total = 0;
  for (const order of Object.values(orders)) {
    if (order.status !== 'confirmed') continue;
    if (isOrderStalePhantom(order)) continue;
    const stake = order.confirmedStake || 0;
    const odds = Math.abs(order.confirmedOdds || order.offeredOdds || 0);
    if (stake > 0 && odds >= 100) total += stake * 100 / odds;
  }
  return total;
}

function findByOrderUuid(uuid) {
  const parlayId = ordersByUuid[uuid];
  return parlayId ? orders[parlayId] : null;
}

function getRecentOrders(limit = 200, opts = {}) {
  const all = Object.values(orders);
  // Always include settled and confirmed orders regardless of limit
  let important = all.filter(o => o.status === 'confirmed' || (o.status && o.status.startsWith('settled_')));
  // opts.settledLimit caps SETTLED rows (most recent first). The unbounded
  // default made /orders ship every settled order ever loaded — 10,474 rows /
  // 60MB (5MB gzipped) PER POLL, serialized + gzipped every ~10s per open
  // dashboard. That serialization alone was a measurable slice of the Railway
  // bill. Open (confirmed) orders are never capped — they are the live book
  // and small. Charts that genuinely need full history pass no cap.
  const sl = Number(opts.settledLimit);
  if (Number.isFinite(sl) && sl > 0) {
    const open = important.filter(o => o.status === 'confirmed');
    const settled = important.filter(o => o.status !== 'confirmed')
      .sort((a, b) => (b.settledAt || b.confirmedAt || '').localeCompare(a.settledAt || a.confirmedAt || ''))
      .slice(0, sl);
    important = [...open, ...settled];
  }
  const rest = all.filter(o => o.status !== 'confirmed' && !(o.status && o.status.startsWith('settled_')))
    .sort((a, b) => (b.quotedAt || '').localeCompare(a.quotedAt || ''))
    .slice(0, limit);
  // Merge, deduplicate, sort
  const merged = [...important, ...rest];
  const seen = new Set();
  return merged.filter(o => {
    if (seen.has(o.parlayId)) return false;
    seen.add(o.parlayId);
    return true;
  }).sort((a, b) => (b.quotedAt || '').localeCompare(a.quotedAt || ''));
}

// Daily P&L rollup from the IN-MEMORY orders map (2026-08-13). The Supabase
// version (db.getDailyPnL) paginates every settled row out of the free-tier
// DB — measured 139 SECONDS for days=400 — so the dashboard's authoritative
// P&L series almost never arrived and the Daily P&L chart's "All" range
// silently rendered only the capped /orders fallback (bars reaching back
// just ~5 weeks — the confirm dates of the 400 most-recently-settled rows).
// The orders map already holds the full settled history (LOAD_CAP=200k),
// so this is the same rollup in <10ms. Shape matches db.getDailyPnL rows:
// { date, pnl, wins, losses, pushes, risk, fills }, ET-bucketed, ascending.
// Pure helper exported for tests; the getter binds the live map.
function _rollupDailyPnL(list, days = 30, groupBy = 'settled_at') {
  const field = groupBy === 'quoted_at' ? 'quotedAt' : 'settledAt';
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  const byDay = {};
  for (const o of list) {
    if (!o || !o.status || !String(o.status).startsWith('settled_')) continue;
    const ts = o[field];
    if (!ts) continue;
    const ms = new Date(ts).getTime();
    if (!Number.isFinite(ms) || ms < cutoff) continue;
    const day = new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    if (!byDay[day]) byDay[day] = { date: day, pnl: 0, wins: 0, losses: 0, pushes: 0, risk: 0, fills: 0 };
    const d = byDay[day];
    d.pnl += Number(o.pnl || 0);
    d.fills++;
    if (o.status === 'settled_won') d.wins++;
    else if (o.status === 'settled_lost') d.losses++;
    else d.pushes++;
    d.risk += Number(o.confirmedStake || 0);
  }
  return Object.values(byDay).sort((a, b) => a.date.localeCompare(b.date));
}

function getDailyPnLFromMemory(days = 30, groupBy = 'settled_at') {
  return _rollupDailyPnL(Object.values(orders), days, groupBy);
}

/**
 * Daily VOLUME rollup — count / risk / toWin per ET day, bucketed on the FILL
 * date (confirmedAt, falling back to quotedAt) across confirmed AND settled
 * parlays. Deliberately mirrors renderOrdersDailyVolume's client-side
 * bucketing, including its reconstructed-row guard, so the Daily Volume & P&L
 * table can be sourced entirely server-side.
 *
 * WHY THIS EXISTS (2026-08-21): those three columns were summed from the
 * /orders payload, which is capped (?settled=N) — and the two clients used
 * DIFFERENT caps (index.html 400, viewer.html 800) with DIFFERENT uncap
 * triggers (desktop on the analytics/lost sections, viewer on the settled
 * positions tab). So the same day rendered different totals depending on which
 * app you opened and which tab was active, and every day past the cap was
 * silently short in BOTH. This rollup runs over the full in-memory orders map,
 * so every client sees identical, untruncated numbers by construction.
 *
 * Scope is deliberately narrow: P&L and settled counts still come from
 * /daily-pnl on its settled_at basis. Duplicating them here would give the
 * table two competing sources for the same cell.
 */
function _rollupDailyVolume(list, days = 400) {
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  const byDay = {};
  for (const o of list) {
    if (!o || !o.status) continue;
    if (o.status !== 'confirmed' && !String(o.status).startsWith('settled_')) continue;
    // Same guard the client applies: a reconstructed row with no quote time is
    // a phantom, not a fill.
    if (!o.quotedAt && o.meta && o.meta.reconstructed) continue;
    const ts = o.confirmedAt || o.quotedAt;
    if (!ts) continue;
    const ms = new Date(ts).getTime();
    if (!Number.isFinite(ms) || ms < cutoff) continue;
    const day = new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    if (!byDay[day]) byDay[day] = { date: day, count: 0, risk: 0, toWin: 0, fills: 0, fillRisk: 0, fillToWin: 0 };
    const d = byDay[day];
    d.count++;
    const stake = Number(o.confirmedStake || 0);
    d.risk += stake;
    // Mirrors the client's calcSpProfit: our profit is the bettor's stake, so
    // at American odds it is stake × 100 / |odds|. Sub-100 odds are not a real
    // PX price and contribute 0 rather than a divide-by-tiny blowup.
    const odds = Math.abs(Number(o.offeredOdds || 0));
    const toWin = (stake && odds >= 100) ? stake * 100 / odds : 0;
    d.toWin += toWin;
    // fills / fillRisk / fillToWin: REAL fills only, the Analytics chart's
    // filter (settled, or confirmed with an orderUuid and not a phantom). The
    // chart takes a day's totals from these when the loaded orders do not
    // cover it (2026-10-28: the viewer loads ~30 days of orders, and April
    // carries 1,311 phantom confirms that count/risk include).
    const real = String(o.status).startsWith('settled_')
      || (!!o.orderUuid && !isOrderStalePhantom(o));
    if (real) { d.fills++; d.fillRisk += stake; d.fillToWin += toWin; }
  }
  return Object.values(byDay).sort((a, b) => a.date.localeCompare(b.date));
}

function getDailyVolumeFromMemory(days = 400) {
  return _rollupDailyVolume(Object.values(orders), days);
}

// Realized ROI over a trailing window (default 15 days): sum of settled parlay
// P&L ÷ sum of settled parlay stake, for orders SETTLED within `days`. Computed
// from the in-memory orders map (loadFromDb holds the full fill history up to
// LOAD_CAP=200k, well beyond 15 days), so it covers the whole window — unlike
// the /orders client payload which is capped at 100 rows. Denominator is
// confirmedStake (= our SP risk; calcBettorWager returns stake directly).
function getRoiWindow(days = 15) {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let pnl = 0, stake = 0, n = 0;
  for (const o of Object.values(orders)) {
    if (!o.status || !String(o.status).startsWith('settled_')) continue;
    const t = o.settledAt ? new Date(o.settledAt).getTime() : NaN;
    if (Number.isNaN(t) || t < cutoff) continue;
    pnl += Number(o.pnl || 0);
    stake += Number(o.confirmedStake || 0);
    n++;
  }
  const roi = stake > 0 ? (pnl / stake) * 100 : null;
  return { days, roi, pnl: Math.round(pnl * 100) / 100, stake: Math.round(stake * 100) / 100, n };
}

/**
 * Cumulative realized P&L vs cumulative EV over a trailing window, one point
 * per settled parlay ordered by settlement time. Powers the Analytics
 * "Rolling P&L vs EV Banked" chart.
 *
 * WHY THIS MATTERS: EV is `order.expectedValue`, frozen at confirm time from
 * the fair prob and stake that were live then (see confirmOrder). Summing it
 * gives "EV banked" — what the model expected to earn on the tickets we
 * actually wrote. The GAP between the realized line and the EV line is LUCK;
 * the SLOPE of the EV line is the edge we are actually booking. That split is
 * the point: a realized line below EV is variance, an EV line that flattens
 * is a pricing problem. They call for opposite responses.
 *
 * MUST be server-side: GET /orders ships ~100 rows, which at current volume is
 * under two days, so the client cannot build a 30-day curve. Same reason
 * getRoiWindow exists.
 *
 * EVERY settled parlay contributes to BOTH series (since 2026-10-11), so the
 * realized line always equals the book's P&L for the window. A ticket with no
 * stored expectedValue gets EV estimated from its fair + odds (`evEstimated`),
 * else EV 0 (`evMissing`, its P&L in `missingPnl`); `skipped` = no stored EV.
 */
/**
 * Rolling VOID-ADJUSTED calibration over settled parlays — the standing health
 * metric that P&L cannot be (0.56 sigma/30d). Compares each ticket's realised
 * outcome against the fair of the parlay THAT ACTUALLY SETTLED (void legs
 * removed), never the raw priced fair. See computeVoidAdjustedFairProb.
 *
 * Bettor win = status settled_lost. Model = mean void-adjusted fair. A positive
 * diff (realised > model) means bettors are beating our prices; z > ~2 sustained
 * is the alarm the golf/soccer scares were mistaken for before adjustment.
 *
 * Also returns the RAW (unadjusted) model so the size of the void bias is
 * visible — that gap is exactly what fooled earlier analyses. Optional `band`
 * splits by model-prob bucket. Push-settled parlays are excluded (no win/loss).
 */
function getVoidAdjustedCalibration(days = 30) {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const rows = [];
  for (const o of Object.values(orders)) {
    if (o.status !== 'settled_won' && o.status !== 'settled_lost') continue;
    const t = o.settledAt ? new Date(o.settledAt).getTime() : NaN;
    if (Number.isNaN(t) || t < cutoff) continue;
    const raw = Number(o.fairParlayProb ?? o.meta?.fairParlayProb);
    if (!(raw > 0 && raw < 1)) continue;
    // Recompute from the legs' current statuses (2026-10-21): the persisted
    // value was stale on ~70% of void-leg tickets settled early; the stored
    // figure is only the fallback when the legs cannot be read.
    const _c = computeVoidAdjustedFairProb(raw, o.legs || o.meta?.legs || []);
    let adj = _c ? _c.prob : Number(o.voidAdjustedFairProb ?? o.meta?.voidAdjustedFairProb);
    if (!(adj > 0 && adj < 1)) adj = raw;
    rows.push({ raw, adj, bettorWon: o.status === 'settled_lost' });
  }
  const n = rows.length;
  const stat = (arr, key) => {
    if (!arr.length) return null;
    const model = arr.reduce((a, r) => a + r[key], 0) / arr.length;
    const real = arr.filter(r => r.bettorWon).length / arr.length;
    const se = Math.sqrt(model * (1 - model) / arr.length) || 1e-9;
    const r2 = v => Math.round(v * 10000) / 10000;
    return { n: arr.length, model: r2(model), realised: r2(real), diffPp: r2((real - model) * 100), z: r2((real - model) / se) };
  };
  const bands = [[0, 0.05], [0.05, 0.1], [0.1, 0.2], [0.2, 0.35], [0.35, 0.6], [0.6, 1]]
    .map(([lo, hi]) => ({ band: `${lo}-${hi}`, ...(stat(rows.filter(r => r.adj >= lo && r.adj < hi), 'adj') || { n: 0 }) }))
    .filter(b => b.n > 0);
  return {
    days,
    n,
    adjusted: stat(rows, 'adj'),      // the honest calibration
    raw: stat(rows, 'raw'),           // biased; shown so the void gap is visible
    byBand: bands,
  };
}

/**
 * CLOSED HOLES (2026-10-13, operator: chart toggle to show the book as it is
 * priced today). A settled ticket belongs to a closed hole when it is a shape we
 * NO LONGER WRITE, decided against the CURRENT config so a re-opened shape stops
 * counting as closed:
 *   cfb_blowout_sgp   all-CFB same-game with a spread leg |line| >= footballSgpMaxSpreadNcaaf (declines since 2026-09-25)
 *   strikeout_props   any player_strikeouts leg while pitcherKPropsEnabled is off (off since 2026-08-24)
 *   blocked_sport_sgp a same-game ticket in a sport listed in sgpBlockedSports (NHL since 2026-09-28)
 *   blocked_creator   the creator is on the blocklist now
 * Returns the hole key or null.
 */
function closedHoleOf(o) {
  const config = require('../config').config;
  const legs = o.legs || (o.meta && o.meta.legs) || [];
  if (!legs.length) return null;
  const ev = new Set(); let sameGame = false;
  for (const l of legs) { if (l.pxEventId == null) continue; const k = String(l.pxEventId); if (ev.has(k)) sameGame = true; ev.add(k); }
  const maxSpread = config.pricing.footballSgpMaxSpreadNcaaf;
  if (sameGame && maxSpread > 0 && legs.every(l => l.sport === 'americanfootball_ncaaf')
      && legs.some(l => /spread/.test(l.market || l.marketType || '') && Math.abs(Number(l.line)) >= maxSpread)) return 'cfb_blowout_sgp';
  if (!config.pricing.pitcherKPropsEnabled && legs.some(l => (l.market || l.marketType) === 'player_strikeouts')) return 'strikeout_props';
  if (sameGame) {
    const blocked = new Set(config.pricing.sgpBlockedSports || []);
    const evSport = {};
    for (const l of legs) { const k = String(l.pxEventId); (evSport[k] = evSport[k] || []).push(l.sport); }
    if (Object.values(evSport).some(ss => ss.length >= 2 && blocked.has(String(ss[0] || '').toLowerCase()))) return 'blocked_sport_sgp';
  }
  try {
    const cr = (o.meta && o.meta.creatorId) || o.creatorId;
    if (cr && require('./creator-blocklist').isBlocked(cr)) return 'blocked_creator';
  } catch (_) { /* blocklist unavailable -> not classified */ }
  return null;
}

/**
 * RFQ EV LEAK — EV at fill vs EV at game time (2026-10-21; per-leg rework after
 * the 10/21 review). Operator: "We need to be closely watching how much value we
 * leak or gain from fill till gametime" ... "make sure we are not leaking much
 * value on any legs and correcting for cases where we consistently are."
 *   tickets   — every fill (phantoms excluded) confirmed in the window; EV at
 *               fill vs EV at game time on the ones whose legs are all frozen
 *               (meta.gameTime, each leg frozen 90 s before ITS OWN start, never
 *               in-play). Since the 10/21 fix early-settled tickets keep being
 *               graded, so the sample is no longer only tickets the bettor was
 *               alive on. coverageFull = the subset where every leg was re-read.
 *   families  — PER LEG (services/leg-drift.js): sport | market | side | near/far,
 *               each leg counted once; mean drift (> 0 = moved against us), z,
 *               $ leak = sum of each leg's OWN evDelta, and any active correction.
 *   openBook  — EV fill vs EV live over open fills right now.
 */
function getEvLeakSummary(days = 7) {
  const nowMs = Date.now();
  const cutoff = nowMs - days * 864e5;
  const r2 = v => Math.round(v * 100) / 100;
  const t = { fills: 0, finalized: 0, settledEarly: 0, evFill: 0, evGame: 0, risk: 0, covRisk: 0, fullN: 0, fullFill: 0, fullGame: 0 };
  const list = getConfirmedOrdersSince(cutoff);
  for (const o of list) {
    const m = o.meta || {};
    t.fills++;
    const gt = m.gameTime && m.gameTime.finalizedAt && Number.isFinite(m.gameTime.ev) ? m.gameTime : null;
    const evFill = Number(o.expectedValue != null ? o.expectedValue : m.expectedValue);
    if (!gt || !Number.isFinite(evFill)) continue;
    t.finalized++;
    if (o.status && String(o.status).startsWith('settled_') && o.settledAt && Date.parse(gt.finalizedAt) > Date.parse(o.settledAt)) t.settledEarly++;
    t.evFill += evFill; t.evGame += gt.ev; t.risk += o.confirmedStake; t.covRisk += o.confirmedStake * (gt.coverage || 0);
    if (gt.coverage === 1) { t.fullN++; t.fullFill += evFill; t.fullGame += gt.ev; }
  }
  let families = {}, corrections = {};
  try {
    const ld = require('./leg-drift');
    const p = (require('../config').config.pricing) || {};
    const s = ld.summarize(ld.collectRows(list, days, nowMs), { minN: p.legDriftCorrectionMinN, zMin: p.legDriftCorrectionZ, maxPct: p.legDriftCorrectionMaxPct, prior: p.legDriftCorrectionPrior });
    families = s.families; corrections = s.corrections;
  } catch (err) { log.debug('EvLeak', `leg families failed: ${err.message}`); }
  let openBook = null;
  try { openBook = require('./gametime-ev').openBookSummary(); } catch (_) { openBook = null; }
  const famRows = Object.entries(families).map(([key, f]) => ({ key, ...f }))
    .sort((a, b) => (b.evLeak || 0) - (a.evLeak || 0));
  return {
    days, fills: t.fills, finalized: t.finalized, finalizedAfterEarlySettle: t.settledEarly,
    evAtFill: r2(t.evFill), evAtGameTime: r2(t.evGame), leak: r2(t.evFill - t.evGame),
    leakPctOfEv: t.evFill ? r2(100 * (t.evFill - t.evGame) / Math.abs(t.evFill)) : null,
    leakPctOfRisk: t.risk > 0 ? r2(100 * (t.evFill - t.evGame) / t.risk) : null,
    riskWeightedCoverage: t.risk > 0 ? r2(t.covRisk / t.risk) : null,
    fullCoverage: { tickets: t.fullN, evAtFill: r2(t.fullFill), evAtGameTime: r2(t.fullGame), leak: r2(t.fullFill - t.fullGame) },
    families: famRows, activeCorrections: corrections, openBook,
  };
}

// CLOSING VALUE BY SPORT (2026-11-11, order-book parity): the order book judges
// itself by stake-weighted closing-line value per sport (EV against the closing
// fair / stake). Same view for RFQ: per sport (every leg one sport, else
// 'multi'), confirmed fills in the window whose game-time EV is frozen —
// EV at fill, EV at game time, both as % of our risk — split by whether the
// ticket was priced at the order book's per-leg asks (meta.obAskLegs > 0).
function getClvBySport(days = 7) {
  const cutoff = Date.now() - days * 864e5;
  const r2 = v => Math.round(v * 100) / 100;
  const buckets = {};
  const add = (key, risk, evFill, evGame, cov) => {
    const b = buckets[key] || (buckets[key] = { tickets: 0, risk: 0, evFill: 0, evGame: 0, covRisk: 0 });
    b.tickets++; b.risk += risk; b.evFill += evFill; b.evGame += evGame; b.covRisk += risk * cov;
  };
  let skipped = 0;
  for (const o of getConfirmedOrdersSince(cutoff)) {
    const m = o.meta || {};
    const gt = m.gameTime && m.gameTime.finalizedAt && Number.isFinite(m.gameTime.ev) ? m.gameTime : null;
    const evFill = Number(o.expectedValue != null ? o.expectedValue : m.expectedValue);
    const risk = Number(o.confirmedStake) || 0;
    if (!gt || !Number.isFinite(evFill) || !(risk > 0)) { skipped++; continue; }
    const sports = [...new Set((m.legs || []).map(l => l.sport).filter(Boolean))];
    const sport = sports.length === 1 ? sports[0] : 'multi';
    const arm = (m.obAskLegs || 0) > 0 ? 'ob' : 'legacy';
    add(sport, risk, evFill, gt.ev, gt.coverage || 0);
    add(sport + '|' + arm, risk, evFill, gt.ev, gt.coverage || 0);
  }
  const rows = Object.entries(buckets).map(([key, b]) => {
    const [sport, arm] = key.split('|');
    return { sport, pricing: arm || 'all', tickets: b.tickets, risk: r2(b.risk),
      evFillPctOfRisk: r2(100 * b.evFill / b.risk), clvPctOfRisk: r2(100 * b.evGame / b.risk),
      leakPctOfRisk: r2(100 * (b.evFill - b.evGame) / b.risk), coverage: r2(b.covRisk / b.risk) };
  }).sort((a, b) => b.risk - a.risk);
  return { days, rows, skipped };
}

function getEvCurve(days = 30, maxPoints = 1200, opts = {}) {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const rows = [];
  let skipped = 0, evEstimated = 0, evMissing = 0, missingPnl = 0;
  let varSum = 0;
  const gametime = require('./gametime-ev');
  const gtSources = { gametime: 0, close: 0, fill: 0 };
  const excluded = { n: 0, pnl: 0, ev: 0, byHole: {} };
  for (const o of Object.values(orders)) {
    if (!o.status || !String(o.status).startsWith('settled_')) continue;
    const t = o.settledAt ? new Date(o.settledAt).getTime() : NaN;
    if (Number.isNaN(t) || t < cutoff) continue;
    const hole = opts.excludeClosed ? closedHoleOf(o) : null;
    if (hole) {
      const _ev = Number(o.expectedValue != null ? o.expectedValue : (o.meta && o.meta.expectedValue));
      excluded.n++; excluded.pnl += Number(o.pnl) || 0; if (Number.isFinite(_ev)) excluded.ev += _ev;
      const h = excluded.byHole[hole] || (excluded.byHole[hole] = { n: 0, pnl: 0, ev: 0 });
      h.n++; h.pnl += Number(o.pnl) || 0; if (Number.isFinite(_ev)) h.ev += _ev;
      continue;
    }
    // REALIZED P&L COUNTS EVERY SETTLED TICKET (2026-10-11). Tickets with no
    // stored EV (restored / PX-backfilled rows) used to be SKIPPED — P&L and
    // all — so the realized line silently dropped real losses: the 30d view
    // showed +$7,548 while the book was -$1,957 (94 such tickets, -$11.4K,
    // two 9/25 PX-restored tickets alone -$9.9K). Now: EV is estimated from the
    // stored fair + odds when it is missing, else counted as 0; P&L always
    // counts. `skipped` keeps its name but now means "EV not stored".
    let ev = Number(o.expectedValue != null ? o.expectedValue : (o.meta && o.meta.expectedValue));
    const risk = Number(o.confirmedStake) || 0;
    if (!Number.isFinite(ev) && isEvVoid(o)) {
      skipped++;
      ev = 0;
    } else if (!Number.isFinite(ev)) {
      skipped++;
      const fp0 = Number(o.fairParlayProb);
      const od0 = Number(o.confirmedOdds || o.offeredOdds);
      if (fp0 > 0 && fp0 < 1 && risk > 0 && Number.isFinite(od0) && od0 !== 0) {
        ev = (1 - fp0) * (risk * 100 / Math.abs(od0)) - fp0 * risk;
        evEstimated++;
      } else {
        ev = 0;
        evMissing++;
        missingPnl += Number(o.pnl) || 0;
      }
    }
    // Game-time EV: the leg fairs re-read at each leg's start (meta.gameTime),
    // else the closing snapshot, else the fill EV — source counted.
    const g = gametime.gameTimeEvFor(o, ev);
    gtSources[g.source]++;
    rows.push({ t, pnl: Number(o.pnl) || 0, ev, gt: Number.isFinite(g.ev) ? g.ev : ev, stake: risk });

    // Variance of THIS ticket's outcome: we win +W with prob (1-fp) and lose
    // -R with prob fp, so Var = fp(1-fp)(W+R)^2. Summing gives the SD of the
    // window's total P&L, which is what turns the realized-vs-EV gap from a
    // suggestive picture into a testable number (z below).
    const fp = Number(o.fairParlayProb);
    const odds = Number(o.confirmedOdds || o.offeredOdds);
    if (fp > 0 && fp < 1 && risk > 0 && Number.isFinite(odds) && odds !== 0) {
      const win = risk * 100 / Math.abs(odds);
      varSum += fp * (1 - fp) * Math.pow(win + risk, 2);
    }
  }
  rows.sort((a, b) => a.t - b.t);

  let cumPnl = 0, cumEv = 0, cumStake = 0, cumGt = 0;
  const all = rows.map(r => {
    cumPnl += r.pnl; cumEv += r.ev; cumStake += r.stake; cumGt += r.gt;
    return { t: r.t, pnl: cumPnl, ev: cumEv, gt: cumGt };
  });

  // Downsample for transport only. The series is cumulative, so dropping
  // intermediate points never distorts the ones we keep — and the last point
  // is always retained so the endpoint totals match the curve's right edge.
  let points = all;
  if (all.length > maxPoints) {
    const step = Math.ceil(all.length / maxPoints);
    points = all.filter((_, i) => i % step === 0);
    if (points[points.length - 1] !== all[all.length - 1]) points.push(all[all.length - 1]);
  }

  const r2 = v => Math.round(v * 100) / 100;
  const sd = Math.sqrt(varSum);
  // How many SDs the realized total sits from what the model expected.
  // |z| < 2  => the gap is ordinary variance; do NOT re-tune pricing off it.
  // z < -2   => the model is over-stating its own edge, i.e. real miscalibration.
  //
  // TWO LIMITS, both of which push toward UNDER-detecting a problem, so a
  // quiet z is weaker evidence than a loud one:
  //  1. EV and this variance both come from OUR fairParlayProb. A miscalibrated
  //     model is graded against its own wrong distribution, so this test has
  //     little power to catch modest calibration error — it answers "is this
  //     surprising GIVEN the model", not "is the model right". Per-sport
  //     calibration is what answers the latter.
  //  2. It assumes tickets are independent. Ours are not (shared games, shared
  //     slates, same-tournament golf), so the true SD is wider than this.
  const z = sd > 0 ? r2((cumPnl - cumEv) / sd) : null;
  return {
    days,
    n: rows.length,
    skipped,
    evEstimated,
    evMissing,
    missingPnl: r2(missingPnl),
    realized: r2(cumPnl),
    evBanked: r2(cumEv),
    luck: r2(cumPnl - cumEv),          // >0 = ran hot vs the model, <0 = ran cold
    sd: r2(sd),
    z,
    stake: r2(cumStake),
    realizedRoi: cumStake > 0 ? r2((cumPnl / cumStake) * 100) : null,
    evRoi: cumStake > 0 ? r2((cumEv / cumStake) * 100) : null,
    points: points.map(p => ({ t: p.t, pnl: r2(p.pnl), ev: r2(p.ev), gt: r2(p.gt) })),
    gameTimeEv: r2(cumGt),
    // Realized vs EV LIVE (the game-time EV): the chart's EV line since 2026-10-28.
    luckLive: r2(cumPnl - cumGt),
    zLive: sd > 0 ? r2((cumPnl - cumGt) / sd) : null,
    evLiveRoi: cumStake > 0 ? r2((cumGt / cumStake) * 100) : null,
    gameTimeSources: gtSources,
    excludeClosed: !!opts.excludeClosed,
    excluded: opts.excludeClosed ? {
      n: excluded.n, pnl: r2(excluded.pnl), ev: r2(excluded.ev),
      byHole: Object.fromEntries(Object.entries(excluded.byHole).map(([k, v]) => [k, { n: v.n, pnl: r2(v.pnl), ev: r2(v.ev) }])),
    } : null,
  };
}

/**
 * EV FILL vs EV LIVE over time (2026-10-28, operator: "closely track how EV live
 * is performing relative to EV filled over time"). One point per fill, ordered
 * by CONFIRM time, over every real fill in the window (open and settled), both
 * series cumulative:
 *   evFill  meta.expectedValue at confirm
 *   evLive  meta.gameTime.ev when every leg is frozen (source 'gametime'), else
 *           the current meta.evLive (open fill, 'live'), else every leg's closing
 *           snapshot ('close'), else the fill EV ('fill' — no read, the two lines
 *           coincide for that ticket).
 * The gap between the lines = value gained (+) or leaked (-) between fill and
 * game time. Fills with no stored EV are skipped (counted).
 */
function getEvFillLiveCurve(days = 30, maxPoints = 1200) {
  const cutoff = Date.now() - days * 864e5;
  const gametime = require('./gametime-ev');
  const sources = { gametime: 0, live: 0, close: 0, fill: 0 };
  const rows = [];
  let skipped = 0, risk = 0, openN = 0;
  for (const o of getConfirmedOrdersSince(cutoff)) {
    const m = o.meta || {};
    const evF = Number(o.expectedValue != null ? o.expectedValue : m.expectedValue);
    if (!Number.isFinite(evF)) { skipped++; continue; }
    let evL, src;
    const gt = m.gameTime;
    const lv = m.evLive;
    if (gt && gt.finalizedAt && Number.isFinite(gt.ev)) { evL = gt.ev; src = 'gametime'; }
    else if (lv && Number.isFinite(lv.ev) && lv.coverage > 0) { evL = lv.ev; src = 'live'; }
    else { const g = gametime.gameTimeEvFor(o, evF); evL = Number.isFinite(g.ev) ? g.ev : evF; src = g.source === 'close' ? 'close' : 'fill'; }
    sources[src]++;
    if (o.status === 'confirmed') openN++;
    const stake = Number(o.confirmedStake) || 0;
    risk += stake;
    rows.push({ t: Date.parse(o.confirmedAt), evF, evL, stake });
  }
  rows.sort((a, b) => a.t - b.t);
  let cf = 0, cl = 0;
  const all = rows.map(r => { cf += r.evF; cl += r.evL; return { t: r.t, f: cf, l: cl }; });
  let points = all;
  if (all.length > maxPoints) {
    const step = Math.ceil(all.length / maxPoints);
    points = all.filter((_, i) => i % step === 0);
    if (points[points.length - 1] !== all[all.length - 1]) points.push(all[all.length - 1]);
  }
  const r2 = v => Math.round(v * 100) / 100;
  return {
    days, n: rows.length, open: openN, skipped, risk: r2(risk),
    evFill: r2(cf), evLive: r2(cl), change: r2(cl - cf),
    changePctOfEvFill: cf ? r2(100 * (cl - cf) / Math.abs(cf)) : null,
    evFillRoi: risk > 0 ? r2(100 * cf / risk) : null,
    evLiveRoi: risk > 0 ? r2(100 * cl / risk) : null,
    sources,
    points: points.map(p => ({ t: p.t, f: r2(p.f), l: r2(p.l) })),
  };
}

function getStats() {
  return {
    ...stats,
    // activeOrders is the "real open positions" count the dashboard shows.
    // Match getTotalPortfolioRisk()'s filter so Active and Deployed always
    // agree — both use isOrderStalePhantom to catch no-UUID ghosts and
    // stale confirmeds that plain meta.phantom misses.
    activeOrders: Object.values(orders).filter(o =>
      o.status === 'confirmed' && !isOrderStalePhantom(o)
    ).length,
    // LIVE unfilled quotes only. Excludes meta.hydratedQuote — those are
    // historical 'quoted' rows reloaded from Supabase purely so the All Quotes
    // table survives a restart. Their RFQs expired long ago; counting them here
    // would report hundreds of phantom "open" quotes after every boot.
    openQuotes: Object.values(orders).filter(o => o.status === 'quoted' && !(o.meta && o.meta.hydratedQuote)).length,
    totalOrders: Object.keys(orders).length,
    sessionFillRate: stats.sessionQuotes > 0
      ? Number((stats.sessionFills / stats.sessionQuotes * 100).toFixed(1))
      : null,
  };
}

/**
 * Get P&L summary grouped by sport.
 */
// Targeted bucket-key normalizer — mirrors client/index.html bucketSportKey.
// Collapses 'Ice Hockey' / 'hockey' / 'NHL' raw spellings into the canonical
// odds-feed key 'icehockey_nhl' so backfilled and live orders bucket together.
// Same for golf variants → 'golf_matchups'. Soccer leagues are left split
// per operator preference.
function bucketSportKey(raw) {
  if (!raw) return raw;
  const s = String(raw).toLowerCase().trim();
  if (s === 'ice hockey' || s === 'hockey' || s === 'nhl') return 'icehockey_nhl';
  if (s === 'golf' || s === 'pga' || s === 'lpga' || s === 'golf_pga_championship') return 'golf_matchups';
  return raw;
}

function getPnLBySport() {
  const bySport = {};
  for (const order of Object.values(orders)) {
    if (order.pnl == null) continue;
    const legs = order.meta?.legs || order.legs || [];
    const knownSports = [...new Set(legs.map(l => bucketSportKey(l.sport)).filter(s => s && s !== 'unknown'))];
    let sport;
    if (knownSports.length === 0) sport = 'Unknown';
    else if (knownSports.length === 1) sport = knownSports[0];
    else sport = 'Multi-league';
    if (!bySport[sport]) bySport[sport] = { pnl: 0, count: 0, wins: 0, losses: 0 };
    bySport[sport].pnl += order.pnl;
    bySport[sport].count++;
    if (order.pnl > 0) bySport[sport].wins++;
    else if (order.pnl < 0) bySport[sport].losses++;
  }
  return bySport;
}

// ---------------------------------------------------------------------------
// PROBABILITY-WEIGHTED EXPOSURE
// ---------------------------------------------------------------------------
// For each team in each confirmed parlay, the weighted risk =
// payout × P(all OTHER legs win | this team's leg wins)
//
// Example: 3-leg parlay, Lakers (60%), Celtics (70%), Over (50%), payout $1000
// Lakers risk: $1000 × 0.70 × 0.50 = $350
// Celtics risk: $1000 × 0.60 × 0.50 = $300
// Over risk: $1000 × 0.60 × 0.70 = $420
//
// A 10-leg $2000 payout parlay at 50% each:
// Each team risk: $2000 × 0.50^9 = $3.91 (negligible)

function normalizeExposureKey(name) {
  return (name || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
}

function getLegsForExposure(order) {
  return order.legs || order.meta?.legs || [];
}

/**
 * Effective probability for a leg — prefers live odds first, then the
 * latest pre-game refresh, then the quote-time fair as a fallback.
 *
 *   liveFairProb     — refreshed by refreshLiveOdds for IN-PROGRESS legs
 *   currentFairProb  — refreshed by refreshPreGameOdds for PRE-GAME legs
 *                       (uses current odds-cache state, so market moves
 *                       between quote and game-start get reflected)
 *   fairProb         — quote-time snapshot; immutable post-quote so we
 *                       can audit EV against the price we sold at
 *
 * Each tier is gated on a sanity range (0,1) — a corrupted entry won't
 * mask a healthy lower-tier value.
 */
function legEffectiveProb(leg) {
  if (leg.liveFairProb != null && leg.liveFairProb > 0 && leg.liveFairProb < 1) return leg.liveFairProb;
  if (leg.currentFairProb != null && leg.currentFairProb > 0 && leg.currentFairProb < 1) return leg.currentFairProb;
  if (leg.fairProb != null && leg.fairProb > 0 && leg.fairProb < 1) return leg.fairProb;
  return 0.5;
}

/**
 * Calculate our payout (= My Risk) for an order.
 * PX's confirmedStake IS our payout liability directly.
 */
function getOrderPayout(order) {
  return order.confirmedStake || order.maxRisk || 0;
}

// ---------------------------------------------------------------------------
// NET EXPOSURE MODEL
// ---------------------------------------------------------------------------
// For each game (pxEventId), we store all parlay legs touching that game.
// Net exposure = weighted payouts owed - stakes collected from offsetting
// positions on the OPPOSITE side of the same game.
//
// Example: Parlay 1 has Lakers -6.5 (+250, $1K stake, $2.5K payout)
//          Parlay 2 has Lakers -6.5 (-350, $3.5K stake, $1K payout)
// If Lakers cover: both legs win, weighted payouts = $2.5K×P1other + $1K×P2other
//                  but no opposite stakes to offset
// If Lakers DON'T cover: both parlays lose, we keep $4.5K
//
// Now add Parlay 3 with Celtics +6.5 (opposite side of Lakers game):
// If Lakers cover: Parlay 3 loses → we keep its stake (offset!)
// Net exposure = payouts owed - stakes from opposite side
// ---------------------------------------------------------------------------

/**
 * Add a confirmed order to exposure tracking.
 */
/**
 * True when ANY leg has already resolved as 'lost' — the parlay is dead
 * (guaranteed bettor loss / guaranteed SP win) but PX hasn't moved it to
 * settled_* yet because remaining legs are still in progress. Exposure
 * tables should treat these as zero risk: we already "have" the bettor's
 * stake; the remaining open legs can't add liability for us.
 *
 * 'push' does NOT make the parlay dead — pushed legs just drop out of
 * the parlay leaving the rest live. Only 'lost' triggers the skip.
 */
function isParlayAlreadyDead(legs) {
  if (!Array.isArray(legs)) return false;
  for (const l of legs) {
    const r = (l && (l.inferredResult || l.settlementStatus || l.settlement_status)) || null;
    if (r === 'lost') return true;
  }
  return false;
}

function addExposure(order) {
  const legs = getLegsForExposure(order);
  const payout = getOrderPayout(order); // = confirmedStake = our max risk
  // "stake" in net-exposure model = amount kept when bettor's parlay fails.
  // That's bettor's original wager = our profit on win = americanOddsToProfit(confirmedOdds, confirmedStake).
  const stake = americanOddsToProfit(order.confirmedOdds || 0, order.confirmedStake || 0);
  if (legs.length === 0) return;
  // Skip already-dead parlays — at least one leg has resolved as 'lost'
  // so we're guaranteed to win; remaining open legs carry no SP risk.
  // PX hasn't settled the parlay yet (waiting on all legs to complete),
  // but the financial outcome is locked in. Operator request 2026-04-30:
  // exposure tables should reflect this immediately so capacity isn't
  // tied up by parlays we can't lose.
  if (isParlayAlreadyDead(legs)) return;

  // Precompute per-leg effective prob + gameKey so we can compute the
  // CORRECT per-parlay-per-game weighted risk for SGPs. Without this,
  // a parlay with 2 legs on the same game would double-push into that
  // game's parlays[] array and inflate Stakes Held + parlayCount +
  // grossRisk in the dashboard totals (observed: $45k+ stakes held on
  // games where actual bettor wagers were much lower).
  const legProbs = legs.map(legEffectiveProb);
  const legGameKeys = legs.map(l => {
    const eid = l.pxEventId;
    const gd = l.startTime ? new Date(l.startTime).toISOString().substring(0, 10) : '';
    if (eid) return eid + '|' + gd;
    const opp = normalizeExposureKey((l.homeTeam || '') + (l.awayTeam || ''));
    return 'syn_' + (opp || '') + '|' + (gd || 'noevent');
  });
  // Per-game correct weighted risk = payout × product(probs of OFF-game legs).
  const offGameProbByGame = {};
  for (const gk of new Set(legGameKeys)) {
    let p = 1;
    for (let j = 0; j < legs.length; j++) {
      if (legGameKeys[j] !== gk) p *= legProbs[j];
    }
    offGameProbByGame[gk] = p;
  }

  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    const eventId = leg.pxEventId;
    // Prefer explicit team/teamName. If missing (reconstructed-from-PX legs
    // that never got enriched), fall back progressively so the leg still
    // shows up in Team Exposure rather than being silently dropped:
    //   1) homeTeam or awayTeam if known
    //   2) "Event {pxEventId}" as a last-resort placeholder
    //   3) 'unknown'
    // Without this fallback, `normalizeExposureKey('?')` returns '' and the
    // whole leg is skipped, collapsing the entire Team Exposure table after
    // every restart (reconstructed orders come back from DB with team='?').
    let name = leg.team || leg.teamName;
    if (!name || name === '?' || name === 'unknown') {
      name = leg.homeTeam || leg.awayTeam
        || (eventId ? `Event ${eventId}` : null)
        || 'unknown';
    }
    const teamKey = normalizeExposureKey(name);
    // Composite key: team + event + date so the same team on different games
    // is tracked as separate rows. Appends game date even when pxEventId exists,
    // because PX can reuse event IDs across different days.
    const gameDate = leg.startTime ? new Date(leg.startTime).toISOString().substring(0, 10) : '';
    let eventSuffix = eventId ? (eventId + '|' + gameDate) : null;
    if (!eventSuffix) {
      const opp = normalizeExposureKey((leg.homeTeam || '') + (leg.awayTeam || ''));
      eventSuffix = (opp || '') + '|' + (gameDate || 'noevent');
    }
    const key = teamKey + '|' + eventSuffix;

    // Product of all OTHER legs' effective probs (live if available, else pre-game)
    let otherProb = 1;
    for (let j = 0; j < legs.length; j++) {
      if (j === i) continue;
      otherProb *= legEffectiveProb(legs[j]);
    }

    // Game-level tracking (for net exposure calc)
    // Include date in gameKey to separate same-eventId across different days.
    const gameKey = eventId ? (eventId + '|' + gameDate) : ('syn_' + eventSuffix);
    if (!gameExposure[gameKey]) {
      gameExposure[gameKey] = {
        name: (leg.awayTeam || '?') + ' @ ' + (leg.homeTeam || '?'),
        sport: leg.sport,
        startTime: leg.startTime,
        parlays: [],
      };
    }
    gameExposure[gameKey].parlays.push({
      parlayId: order.parlayId,
      payout,
      stake,
      // weightedStake mirrors weightedRisk: the bettor's wager portion
      // we actually keep when THIS leg kills the parlay, weighted by
      // the prob of every OTHER leg hitting. Used in recalcNetExposure
      // to avoid crediting full parlay stakes as 100% offsetting — a
      // 5-leg parlay w/ Dodgers-ML as one leg only reliably dies at
      // the Dodgers leg when the other 4 all hit, so the stake we'd
      // keep in that scenario is stake * product(other-leg probs).
      weightedStake: stake * otherProb,
      legCount: legs.length,
      // Per-leg weightedRisk — kept for the detail drop-down so each
      // leg row shows its own marginal weighted contribution.
      weightedRisk: payout * otherProb,
      // Per-parlay-per-game weightedRisk — used by getGameExposureSnapshot
      // when deduping by parlayId so SGPs don't double-count. Equals
      // payout * prod(probs of legs NOT on this game). Identical on
      // every entry that shares (parlayId, gameKey) so aggregation can
      // safely pick the first seen.
      parlayGameWeightedRisk: payout * (offGameProbByGame[gameKey] || 1),
      selection: leg.selection,
      market: leg.market || leg.marketType,
      teamKey: key,
      // Passed through so the dashboard can render the exact
      // "<Team> <±Spread>" / "Over <Total>" label instead of the
      // ambiguous "spread away" / "total over" shape.
      teamName: leg.team || leg.teamName || name,
      line: leg.line,
      homeTeam: leg.homeTeam,
      awayTeam: leg.awayTeam,
    });

    // Team-level tracking (for dashboard display) — keyed by team+event
    if (teamKey) {
      if (!exposure[key]) {
        exposure[key] = {
          risk: 0,
          parlays: 0,
          name,
          teamKey,
          eventId: eventId || null,
          eventName: eventId ? ((leg.awayTeam || '?') + ' @ ' + (leg.homeTeam || '?')) : null,
          startTime: leg.startTime || null,
          sport: leg.sport || null,
          notionalPayout: 0,
          netExposure: 0,
          // Raw (un-weighted) per-team risk. Sum of full payouts for each
          // parlay touching this team — drives the
          // useRawPerTeamExposure=true cap path. Parallel to the
          // probability-weighted `risk` field so we keep both views.
          rawRisk: 0,
        };
      }
      exposure[key].risk += payout * otherProb;
      exposure[key].rawRisk += payout;
      exposure[key].parlays += 1;
      exposure[key].notionalPayout += payout;
    }
  }

  // Phase 2: per-pitcher exposure for player_strikeouts legs. Add full
  // confirmedStake against each pitcher in the parlay (overly cautious
  // — could refine to leg-conditional risk, but flat full-stake math is
  // easier to reason about and bounds risk safely for MVP).
  for (const leg of legs) {
    if (leg.marketType !== 'player_strikeouts') continue;
    const key = pitcherKeyForLeg(leg);
    if (!key) continue;
    if (!pitcherExposure[key]) {
      pitcherExposure[key] = {
        risk: 0,
        parlays: new Set(),
        playerName: leg.playerName || leg.teamName || null,
        pxEventId: leg.pxEventId || null,
      };
    }
    pitcherExposure[key].risk += payout;
    pitcherExposure[key].parlays.add(order.parlayId);
  }

  // Phase 2 prop launch: per-(sport,player) generic exposure for the
  // new player_<type> markets. No-op for parlays without prop legs.
  addPlayerExposure(order);

  // Recalculate net exposure for all affected games
  recalcNetExposure();
}

/**
 * Compute the pitcherExposure key for a leg. Returns null if the leg
 * isn't a player_strikeouts leg or is missing required fields.
 */
function pitcherKeyForLeg(leg) {
  // Dual-field read (2026-08-11): meta-shaped legs carry `market`/`team`,
  // lineInfo-shaped legs carry `marketType`/`teamName`. The single-field
  // read left pitcherKeys empty from the RFQ path (pending pitcher risk $0).
  if (!leg || (leg.marketType || leg.market) !== 'player_strikeouts') return null;
  const player = leg.playerName || leg.teamName || leg.team;
  if (!player) return null;
  const eid = leg.pxEventId || 'unknown';
  return `${eid}|${normalizeExposureKey(player)}`;
}

/**
 * Remove a settled order from exposure tracking.
 */
function removeExposure(order) {
  const legs = getLegsForExposure(order);
  const payout = getOrderPayout(order);

  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    const eventId = leg.pxEventId;
    const teamKey = normalizeExposureKey(leg.team || leg.teamName || '');
    // Must match the key logic in addExposure
    const gameDate = leg.startTime ? new Date(leg.startTime).toISOString().substring(0, 10) : '';
    let eventSuffix = eventId ? (eventId + '|' + gameDate) : null;
    if (!eventSuffix) {
      const opp = normalizeExposureKey((leg.homeTeam || '') + (leg.awayTeam || ''));
      eventSuffix = (opp || '') + '|' + (gameDate || 'noevent');
    }
    const key = teamKey + '|' + eventSuffix;

    // Remove from game exposure
    const gameKey = eventId ? (eventId + '|' + gameDate) : ('syn_' + eventSuffix);
    if (gameExposure[gameKey]) {
      gameExposure[gameKey].parlays = gameExposure[gameKey].parlays.filter(
        p => p.parlayId !== order.parlayId
      );
      if (gameExposure[gameKey].parlays.length === 0) {
        delete gameExposure[gameKey];
      }
    }

    // Remove from team exposure (composite team+event key)
    if (teamKey && exposure[key]) {
      let otherProb = 1;
      for (let j = 0; j < legs.length; j++) {
        if (j === i) continue;
        otherProb *= legEffectiveProb(legs[j]);
      }
      exposure[key].risk -= payout * otherProb;
      // Mirror addExposure: decrement raw accumulator the same way.
      // Defensive `|| 0` for entries created before this field existed
      // (long-running processes, hot-reload scenarios).
      exposure[key].rawRisk = (exposure[key].rawRisk || 0) - payout;
      if (exposure[key].rawRisk < 0) exposure[key].rawRisk = 0;
      exposure[key].parlays -= 1;
      exposure[key].notionalPayout -= payout;
      if (exposure[key].parlays <= 0) delete exposure[key];
    }
  }

  // Phase 2: mirror the per-pitcher exposure removal.
  for (const leg of legs) {
    if (leg.marketType !== 'player_strikeouts') continue;
    const pkey = pitcherKeyForLeg(leg);
    if (!pkey || !pitcherExposure[pkey]) continue;
    pitcherExposure[pkey].risk -= payout;
    pitcherExposure[pkey].parlays.delete(order.parlayId);
    if (pitcherExposure[pkey].parlays.size === 0 || pitcherExposure[pkey].risk <= 0) {
      delete pitcherExposure[pkey];
    }
  }

  // Phase 2 prop launch: mirror generic per-player removal. No-op for
  // parlays without player_<type> prop legs.
  removePlayerExposure(order);

  recalcNetExposure();
}

/**
 * Check if accepting a new parlay containing one or more player_strikeouts
 * legs would push the per-pitcher exposure over the cap. Called from
 * pricer.shouldDecline. Returns null if all clear, otherwise an object
 * with details for the decline reason.
 */
/**
 * Snapshot of all live per-pitcher exposure entries. Used by the
 * /prop-performance endpoint to surface concentration risk.
 */
function getPitcherExposureSnapshot() {
  const out = [];
  // Union of confirmed + pending keys so a pitcher with only in-flight
  // quotes still shows up.
  const seen = new Set();
  for (const [key, v] of Object.entries(pitcherExposure)) {
    seen.add(key);
    const pending = getPendingPitcherRisk(key);
    out.push({
      key,
      pxEventId: v.pxEventId,
      playerName: v.playerName,
      risk: Math.round((v.risk || 0) * 100) / 100,
      pending: Math.round(pending * 100) / 100,
      total: Math.round(((v.risk || 0) + pending) * 100) / 100,
      parlayCount: v.parlays ? v.parlays.size : 0,
      parlayIds: v.parlays ? [...v.parlays] : [],
    });
  }
  for (const [key, pending] of pendingPitcherRiskByKey.entries()) {
    if (seen.has(key)) continue;
    out.push({
      key,
      pxEventId: null,
      playerName: key.split('|')[1] || null,
      risk: 0,
      pending: Math.round(pending * 100) / 100,
      total: Math.round(pending * 100) / 100,
      parlayCount: 0,
      parlayIds: [],
    });
  }
  return out.sort((a, b) => (b.total || b.risk) - (a.total || a.risk));
}

/**
 * Compute the playerExposure key for any player_<type> prop leg.
 * Recognizes Phase-2 marketTypes (player_points, player_rebounds,
 * player_assists, player_threes, player_shots_on_goal) AND the legacy
 * player_strikeouts (MLB pitchers). As of 2026-05-01 we consolidated
 * the legacy MAX_EXPOSURE_PER_PITCHER cap into the unified per-player
 * system — pitcher_strikeouts now respects MAX_EXPOSURE_PER_PLAYER_*
 * env vars instead. The pitcherExposure map is still populated for
 * instrumentation/visibility but no longer drives quote-time gating.
 *
 * Player name normalization: strip diacritics, periods, apostrophes,
 * lowercase, collapse whitespace. Same canonicalization as the TOA
 * lookup so "C.J. McCollum" and "CJ McCollum" produce the same key.
 */
function playerKeyForLeg(leg) {
  if (!leg) return null;
  const mt = leg.marketType || '';
  if (!/^player_/.test(mt)) return null;
  const sport = leg.sport || leg.oddsApiSport;
  const player = leg.playerName;
  if (!sport || !player) return null;
  const norm = String(player)
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[.'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return null;
  return `${sport}|${norm}`;
}

/**
 * Add a confirmed parlay's exposure against playerExposure for each
 * prop leg with a player_<type> marketType. Mirrors the addPitcher
 * loop in addExposure but for the new generic-prop key. Safe to call
 * unconditionally — leg-level filtering happens via playerKeyForLeg.
 */
function addPlayerExposure(order) {
  const legs = getLegsForExposure(order);
  const payout = getOrderPayout(order);
  for (const leg of legs) {
    const key = playerKeyForLeg(leg);
    if (!key) continue;
    if (!playerExposure[key]) {
      playerExposure[key] = {
        risk: 0,
        parlays: new Set(),
        playerName: leg.playerName,
        sport: leg.sport || leg.oddsApiSport,
        propTypes: new Set(),
      };
    }
    playerExposure[key].risk += payout;
    playerExposure[key].parlays.add(order.parlayId);
    if (leg.marketType) playerExposure[key].propTypes.add(leg.marketType);
  }
}

/**
 * Mirror of addPlayerExposure for settlement / removal flows.
 */
function removePlayerExposure(order) {
  const legs = getLegsForExposure(order);
  const payout = getOrderPayout(order);
  for (const leg of legs) {
    const key = playerKeyForLeg(leg);
    if (!key || !playerExposure[key]) continue;
    playerExposure[key].risk -= payout;
    playerExposure[key].parlays.delete(order.parlayId);
    if (playerExposure[key].parlays.size === 0 || playerExposure[key].risk <= 0) {
      delete playerExposure[key];
    }
  }
}

/**
 * Quote-time check: would accepting a new parlay's prop legs push any
 * (sport, player) pair past its cap? Caps may be per-sport via
 * capBySport map; falls back to defaultCap. Returns null if all clear,
 * otherwise the first violating entry with details.
 */
function checkPlayerExposure(legs, additionalRisk, capBySport, defaultCap) {
  if (!Array.isArray(legs) || legs.length === 0) return null;
  if (!(additionalRisk > 0)) return null;
  for (const leg of legs) {
    const li = leg.lineInfo || leg;
    const key = playerKeyForLeg(li);
    if (!key) continue;
    const sport = li.sport || li.oddsApiSport;
    const cap = (capBySport && capBySport[sport] != null) ? capBySport[sport] : defaultCap;
    if (!(cap > 0)) continue;
    const current = playerExposure[key]?.risk || 0;
    const pending = getPendingPlayerRisk(key);
    const wouldBe = current + pending + additionalRisk;
    if (wouldBe > cap) {
      return {
        exceeded: true,
        player: li.playerName,
        sport,
        current: Math.round(current * 100) / 100,
        pending: Math.round(pending * 100) / 100,
        wouldBe: Math.round(wouldBe * 100) / 100,
        max: cap,
      };
    }
  }
  return null;
}

/**
 * LEAGUE-WIDE NET PROP EXPOSURE.
 *
 * Operator directive 2026-09-07, on opening football player props for parlays:
 * "we should place lower limits on net exposure we'll take for player props …
 * cap CFB player props net exposure at $500 and NFL player props net exposure
 * at $1500."
 *
 * Why this cannot be expressed with the caps that already exist:
 *   * maxExposurePerPlayerBySport is PER PLAYER. Twenty different receivers on
 *     twenty different games each sit below their own cap while the league-wide
 *     prop book runs far past $500.
 *   * sgp-guard's prop game caps are PER GAME, so they cannot see the same
 *     accumulation spread across a full Saturday slate.
 *   * maxRiskPerParlayWithProp is PER TICKET and says nothing about the book.
 * A league total is a genuinely new dimension, and it is the one the operator
 * named. It is deliberately the LEAST generous of the three: a new market we
 * have never quoted, on a board we have measured for two weeks.
 *
 * Reuses the existing per-player accounting rather than adding a second set of
 * books — summing playerExposure by sport means this can never drift out of
 * step with the per-player cap, and pending risk is counted the same way.
 *
 * @param {Array}  legs           resolved legs of the parlay being priced
 * @param {number} additionalRisk worst-case risk this parlay would add
 * @param {object} capBySport     e.g. { americanfootball_ncaaf: 500 }
 */
function checkPropLeagueExposure(legs, additionalRisk, capBySport) {
  if (!Array.isArray(legs) || legs.length === 0) return null;
  if (!(additionalRisk > 0)) return null;
  if (!capBySport || typeof capBySport !== 'object') return null;

  // Which leagues does THIS parlay add prop risk to? Only those are checked —
  // an MLB prop leg must not be blocked by a full football book.
  const sports = new Set();
  for (const leg of legs) {
    const li = leg.lineInfo || leg;
    if (!li || !/^player_/.test(String(li.marketType || ''))) continue;
    const sport = li.sport || li.oddsApiSport;
    if (sport && capBySport[sport] != null) sports.add(sport);
  }
  if (!sports.size) return null;

  for (const sport of sports) {
    const cap = capBySport[sport];
    if (!(cap > 0)) continue;
    let current = 0, pending = 0;
    for (const [key, v] of Object.entries(playerExposure)) {
      if ((v && v.sport) !== sport) continue;
      current += (v.risk || 0);
      pending += getPendingPlayerRisk(key);
    }
    // Pending-only keys have no playerExposure row yet (quoted, not filled).
    for (const [key, p] of pendingPlayerRiskByKey.entries()) {
      if (playerExposure[key]) continue;                 // already counted above
      if (String(key).split('|')[0] !== sport) continue;
      pending += p;
    }
    const wouldBe = current + pending + additionalRisk;
    if (wouldBe > cap) {
      return {
        exceeded: true,
        sport,
        current: Math.round(current * 100) / 100,
        pending: Math.round(pending * 100) / 100,
        wouldBe: Math.round(wouldBe * 100) / 100,
        max: cap,
      };
    }
  }
  return null;
}

/**
 * Snapshot of all live per-player exposure entries (Phase-2 props).
 * Used by /status and /player-exposure to surface concentration risk.
 */
function getPlayerExposureSnapshot() {
  const out = [];
  const seen = new Set();
  for (const [key, v] of Object.entries(playerExposure)) {
    seen.add(key);
    const pending = getPendingPlayerRisk(key);
    out.push({
      key,
      sport: v.sport,
      playerName: v.playerName,
      propTypes: v.propTypes ? [...v.propTypes] : [],
      risk: Math.round((v.risk || 0) * 100) / 100,
      pending: Math.round(pending * 100) / 100,
      total: Math.round(((v.risk || 0) + pending) * 100) / 100,
      parlayCount: v.parlays ? v.parlays.size : 0,
      parlayIds: v.parlays ? [...v.parlays] : [],
    });
  }
  for (const [key, pending] of pendingPlayerRiskByKey.entries()) {
    if (seen.has(key)) continue;
    const [sport, name] = key.split('|');
    out.push({
      key, sport, playerName: name, propTypes: [],
      risk: 0, pending: Math.round(pending * 100) / 100,
      total: Math.round(pending * 100) / 100,
      parlayCount: 0, parlayIds: [],
    });
  }
  return out.sort((a, b) => (b.total || b.risk) - (a.total || a.risk));
}

// ---------------------------------------------------------------------------
// CONCURRENT SAME-MARKET EXPOSURE (correlated-tail cap)
// ---------------------------------------------------------------------------
// Bounds total OPEN payout across every parlay holding a leg of a given prop
// marketType resolving on the same ET slate-day (e.g. all hitter_hr props
// tonight, across all games and all counterparties). The per-player and
// per-game caps can't see this: on a league-wide home-run day, many
// INDEPENDENT tickets on DIFFERENT players in DIFFERENT games cash at once
// (shared scoring environment), and the HR-prop flow is spread across ~96
// counterparties so no per-creator cap catches it either. This is the one
// gate that bounds "how bad can a single correlated slate get."
//
// On-demand cached scan of the authoritative `orders` map (self-healing, no
// persistent accumulator to drift — mirrors the stack-index pattern). Full
// un-weighted payout per order (worst-case simultaneous-loss bound). Env-
// gated via MAX_CONCURRENT_MARKET_PAYOUT (0 = disabled).
const _CME_TTL_MS = 2000;
let _cmeIndex = null;   // Map<`${marketType}|${dayET}`, {payout, parlays:Set}>
let _cmeAt = 0;
function _etDayKey(iso) {
  if (!iso) return 'nodate';
  try { return new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); }
  catch (_) { return 'nodate'; }
}
function _buildCmeIndex() {
  const idx = new Map();
  for (const o of Object.values(orders)) {
    if (!o || o.status !== 'confirmed') continue;
    if (isOrderStalePhantom(o)) continue;
    const legs = getLegsForExposure(o);
    if (isParlayAlreadyDead(legs)) continue; // decided-win parlays carry no residual SP risk
    const payout = getOrderPayout(o);
    if (!(payout > 0)) continue;
    const seenKeys = new Set(); // dedup per order per key (2 HR legs → count payout once)
    for (const l of legs) {
      const mt = l.marketType || l.market;
      if (!mt || !/^player_/.test(mt)) continue;
      const key = `${mt}|${_etDayKey(l.startTime || l.start_time)}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      let e = idx.get(key);
      if (!e) { e = { payout: 0, parlays: new Set() }; idx.set(key, e); }
      e.payout += payout;
      e.parlays.add(o.parlayId);
    }
  }
  return idx;
}
function _getCmeIndex() {
  const now = Date.now();
  if (!_cmeIndex || (now - _cmeAt) > _CME_TTL_MS) { _cmeIndex = _buildCmeIndex(); _cmeAt = now; }
  return _cmeIndex;
}
function checkConcurrentMarketExposure(legs, additionalRisk, cap) {
  if (!(cap > 0) || !(additionalRisk > 0) || !Array.isArray(legs)) return null;
  const idx = _getCmeIndex();
  const checked = new Set();
  for (const leg of legs) {
    const li = leg.lineInfo || leg;
    const mt = li.marketType || li.market;
    if (!mt || !/^player_/.test(mt)) continue;
    const key = `${mt}|${_etDayKey(li.startTime || li.start_time)}`;
    if (checked.has(key)) continue;
    checked.add(key);
    const current = idx.get(key)?.payout || 0;
    const wouldBe = current + additionalRisk;
    if (wouldBe > cap) {
      return { exceeded: true, marketType: mt, day: key.split('|')[1],
        current: Math.round(current * 100) / 100, wouldBe: Math.round(wouldBe * 100) / 100, max: cap };
    }
  }
  return null;
}
function getConcurrentMarketExposureSnapshot() {
  const idx = _getCmeIndex();
  return [...idx.entries()]
    .map(([key, e]) => ({ key, marketType: key.split('|')[0], day: key.split('|')[1],
      payout: Math.round(e.payout * 100) / 100, parlayCount: e.parlays.size }))
    .sort((a, b) => b.payout - a.payout);
}

function checkPitcherExposure(legs, additionalRisk, maxPerPitcher) {
  if (!Array.isArray(legs) || legs.length === 0) return null;
  if (!(additionalRisk > 0)) return null;
  for (const leg of legs) {
    // pricer.js shouldDecline iterates legs as { lineInfo, ... } objects;
    // accept either shape so this works whether called with raw legs or
    // resolved-leg wrappers.
    const li = leg.lineInfo || leg;
    if (li.marketType !== 'player_strikeouts') continue;
    const key = pitcherKeyForLeg(li);
    if (!key) continue;
    const current = pitcherExposure[key]?.risk || 0;
    // Include in-flight (quoted but not yet confirmed) reservations
    // against this pitcher. Closes the race where N concurrent RFQs all
    // pass because none has confirmed yet. websocket.js calls
    // releasePending(parlayId) before the per-team confirm-time recheck;
    // we don't have a confirm-time pitcher recheck, but the pending
    // index still drains correctly when each quote releases or expires.
    const pending = getPendingPitcherRisk(key);
    const wouldBe = current + pending + additionalRisk;
    if (wouldBe > maxPerPitcher) {
      return {
        exceeded: true,
        pitcher: li.playerName || li.teamName,
        pxEventId: li.pxEventId,
        current: Math.round(current * 100) / 100,
        pending: Math.round(pending * 100) / 100,
        wouldBe: Math.round(wouldBe * 100) / 100,
        max: maxPerPitcher,
      };
    }
  }
  return null;
}

/**
 * Recalculate net exposure for all games.
 * For each game, for each possible "side" (selection), compute:
 *   netExposure = sum(weighted payouts for winning parlays) - sum(stakes from losing parlays on opposite side)
 * Take the worst case across all sides.
 */
function recalcNetExposure() {
  // Reset team net exposure
  for (const key of Object.keys(exposure)) {
    exposure[key].netExposure = 0;
  }

  for (const [eventId, game] of Object.entries(gameExposure)) {
    // Group parlays by selection within this game
    const bySelection = {};
    for (const p of game.parlays) {
      const sel = (p.market || '') + ':' + (p.selection || '');
      if (!bySelection[sel]) bySelection[sel] = [];
      bySelection[sel].push(p);
    }

    // For each selection (e.g., "moneyline:home"), compute net exposure if that side wins
    for (const [sel, winningParlays] of Object.entries(bySelection)) {
      // Weighted payouts we'd owe if this selection wins
      const weightedPayouts = winningParlays.reduce((s, p) => s + p.weightedRisk, 0);

      // Stakes we'd collect from parlays on the OPPOSITE side of this game
      // (their leg loses, so entire parlay loses, we keep their stake)
      let oppositeStakes = 0;
      for (const [otherSel, otherParlays] of Object.entries(bySelection)) {
        if (otherSel === sel) continue; // same side, skip
        // Check if this is truly opposite (same market, different selection)
        const selMarket = sel.split(':')[0];
        const otherMarket = otherSel.split(':')[0];
        if (selMarket === otherMarket) {
          // Same market type, different selection = opposite side
          // Use weightedStake (= stake × other-legs-prob) not raw
          // stake. A 5-leg parlay with one opposite-side leg only
          // "actually dies at this leg" (us keeping the wager in the
          // scenario being evaluated) when the other 4 legs have
          // resolved in the bettor's favor. Counting full stake
          // over-credited offsets and drove legit large exposures to
          // $0 Net (observed: Rockies row showed $0 despite $1,592
          // gross on 3 large Rockies+Under SGPs).
          oppositeStakes += otherParlays.reduce(
            (s, p) => s + (p.weightedStake != null ? p.weightedStake : p.stake),
            0
          );
        }
      }

      const netExp = Math.max(0, weightedPayouts - oppositeStakes);

      // Attribute net exposure back to teams involved
      // netExp is the TOTAL net exposure for this selection — each team key
      // gets the full amount (not divided by parlay count)
      for (const p of winningParlays) {
        if (p.teamKey && exposure[p.teamKey]) {
          exposure[p.teamKey].netExposure = Math.max(
            exposure[p.teamKey].netExposure || 0,
            netExp
          );
        }
      }
    }

    // Store net exposure on the game itself
    game.netExposure = 0;
    for (const [sel, winningParlays] of Object.entries(bySelection)) {
      const wp = winningParlays.reduce((s, p) => s + p.weightedRisk, 0);
      let os = 0;
      for (const [otherSel, otherParlays] of Object.entries(bySelection)) {
        if (otherSel === sel) continue;
        const selMarket = sel.split(':')[0];
        const otherMarket = otherSel.split(':')[0];
        if (selMarket === otherMarket) {
          os += otherParlays.reduce((s, p) => s + p.stake, 0);
        }
      }
      game.netExposure = Math.max(game.netExposure, Math.max(0, wp - os));
    }
  }
}

/**
 * Get game exposure snapshot with net exposure, sorted by worst case.
 */
function getGameExposureSnapshot() {
  return Object.entries(gameExposure).map(([eventId, game]) => {
    // Dedupe by parlayId: a SGP with 2+ legs on the same game gets
    // pushed into parlays[] once per leg so the detail drop-down can
    // render each selection. Aggregating blindly double-counted stake
    // and risk (observed: $45k+ Stakes Held on games where actual
    // bettor wagers were a fraction of that).
    const seen = new Set();
    let grossRisk = 0;
    let totalStakes = 0;
    let maxPayout = 0; // RAW, un-weighted worst case: full payout summed per distinct parlay
    for (const p of game.parlays) {
      if (seen.has(p.parlayId)) continue;
      seen.add(p.parlayId);
      // Prefer the parlay-level weightedRisk which is computed as
      // payout × prod(off-game leg probs). Fallback to per-leg value for
      // orders persisted before this field existed.
      grossRisk += (p.parlayGameWeightedRisk != null ? p.parlayGameWeightedRisk : p.weightedRisk) || 0;
      totalStakes += p.stake || 0;
      // Max Payout = the brutal worst case: every parlay touching this game
      // pays in full, no probability discount, no offset. Mirrors the Team
      // table's notionalPayout column.
      maxPayout += p.payout || 0;
    }
    const distinctParlayCount = seen.size;
    // hasLiveOdds drives the green LIVE badge in the dashboard's Game
    // Exposure table. Pre-Apr-26 it fired whenever ANY leg in ANY parlay
    // touching this game had liveFairProb — which made multi-game parlays
    // bleed the LIVE flag onto unrelated games. Operator-visible:
    // Lakers @ Rockets at 9:30 PM ET was tagged LIVE at ~1 PM ET (8.5h
    // before tip-off) because a parlay touching the Lakers game also
    // contained a Rockies @ Mets leg that was actually in-progress.
    //
    // Two-layer gate:
    //   1) THIS game's own startTime must be in the past — a not-yet-
    //      started game can never legitimately have live odds, no matter
    //      what other legs exist.
    //   2) The leg carrying liveFairProb must belong to THIS game (match
    //      on home/away pair — pxEventId isn't always populated on
    //      reconstructed legs, so don't rely on it as the only key).
    let hasLiveOdds = false;
    const gameStartMs = game.startTime ? new Date(game.startTime).getTime() : null;
    if (gameStartMs && gameStartMs <= Date.now()) {
      for (const p of game.parlays) {
        const order = orders[p.parlayId];
        if (!order) continue;
        const legs = order.legs || order.meta?.legs || [];
        if (legs.some(l => l.liveFairProb != null && (
          (l.homeTeam === p.homeTeam && l.awayTeam === p.awayTeam) ||
          (l.homeTeam === p.awayTeam && l.awayTeam === p.homeTeam)
        ))) {
          hasLiveOdds = true;
          break;
        }
      }
    }
    return {
      eventId,
      name: game.name,
      sport: game.sport,
      startTime: game.startTime,
      parlayCount: distinctParlayCount,
      grossRisk: Math.round(grossRisk * 100) / 100,
      maxPayout: Math.round(maxPayout * 100) / 100,
      totalStakes: Math.round(totalStakes * 100) / 100,
      netExposure: Math.round((game.netExposure || 0) * 100) / 100,
      worstCase: Math.round((game.netExposure || grossRisk) * 100) / 100,
      hasLiveOdds,
      parlays: game.parlays,
    };
  }).sort((a, b) => b.netExposure - a.netExposure);
}

/**
 * Sum SP risk (confirmedStake) across all open/confirmed parlays that
 * touch a given series pxEventId with a series_* market. Used for the
 * series-specific gross exposure cap — series events have their own
 * pxEventIds distinct from underlying game events.
 */
function getSeriesEventRisk(pxEventId) {
  if (!pxEventId) return 0;
  let total = 0;
  for (const o of Object.values(orders)) {
    if (o.status !== 'confirmed') continue;
    if (o.meta && o.meta.phantom) continue;
    const legs = o.legs || (o.meta && o.meta.legs) || [];
    const touches = legs.some(l =>
      l.pxEventId === pxEventId &&
      typeof (l.market || l.marketType) === 'string' &&
      (l.market || l.marketType).startsWith('series_')
    );
    if (touches) total += (o.confirmedStake || 0);
  }
  return total;
}

/**
 * Confirmed OUR risk per election race (PX event id -> $), one pass over the
 * book. Drives the election per-race cap and the fill hold (services/election.js).
 */
function getElectionRiskByRace() {
  const out = {};
  for (const o of Object.values(orders)) {
    if (o.status !== 'confirmed') continue;
    if (o.meta && o.meta.phantom) continue;
    const legs = o.legs || (o.meta && o.meta.legs) || [];
    const seen = new Set();
    for (const l of legs) {
      if ((l.market || l.marketType) !== 'election_winner' || l.pxEventId == null) continue;
      const k = String(l.pxEventId);
      if (seen.has(k)) continue;
      seen.add(k);
      out[k] = (out[k] || 0) + (o.confirmedStake || 0);
    }
  }
  return out;
}

/**
 * Check whether adding a new parlay would exceed the per-series-event
 * SP risk cap. Only fires for parlays containing ≥1 series_* leg.
 * Enforces at quote-time with worstCaseRisk (typically the max_risk
 * set on the offer) and at confirm-time with actual ourRisk.
 */
function checkSeriesExposure(legs, additionalRisk, maxPerSeries) {
  if (!maxPerSeries || maxPerSeries <= 0) return { allowed: true };
  const seen = new Set();
  for (const leg of legs) {
    const li = leg.lineInfo || leg;
    const mt = li.marketType || leg.market;
    if (typeof mt !== 'string' || !mt.startsWith('series_')) continue;
    const eid = li.pxEventId || leg.pxEventId;
    if (!eid || seen.has(eid)) continue;
    seen.add(eid);
    const current = getSeriesEventRisk(eid);
    const wouldBe = current + additionalRisk;
    if (wouldBe > maxPerSeries) {
      return {
        allowed: false,
        reason: `Series event ${eid}: current $${Math.round(current)} + new $${Math.round(additionalRisk)} > max $${Math.round(maxPerSeries)}`,
        eventId: eid,
        current,
        additionalRisk,
        wouldBe,
        limit: maxPerSeries,
      };
    }
  }
  return { allowed: true };
}

/**
 * Check if adding a new parlay would exceed per-game NET exposure limits.
 */
function checkGameExposure(legs, estPayout, maxPerGame, opts = {}) {
  if (!maxPerGame || maxPerGame <= 0) return { allowed: true };
  // Two modes, same semantics as checkLegExposure (2026-09-26):
  //  - QUOTE (default): confirmed + in-flight CONFIRMS at their actual stakes,
  //    no increment — a full game stops quoting (>=). Quote-time reservations
  //    are NOT counted: each one carried the generic max-risk estimate, and at
  //    the 0.1 discount ~10 open quotes darked a game with ~$0 real exposure.
  //    Ticket size is bounded instead by the headroom-capped max_risk we offer
  //    (getExposureHeadroom, applied in priceParlay).
  //  - CONFIRM (opts.mode='confirm'): exact — confirmed + other in-flight
  //    confirms + this ticket's actual weighted risk, no discount (>).
  const mode = opts.mode === 'confirm' ? 'confirm' : 'quote';
  const excludeParlayId = opts.excludeParlayId || null;
  const charges = _gameCharges(legs, mode === 'confirm' ? (Number(estPayout) || 0) : 0);

  for (const [gameKey, newWeightedRisk] of charges) {
    const currentNet = gameExposure[gameKey]?.netExposure || 0;
    const confirming = _confirmingGameFor(gameKey, excludeParlayId);
    const wouldBe = currentNet + confirming + newWeightedRisk;
    const capHit = mode === 'quote' ? wouldBe >= maxPerGame : wouldBe > maxPerGame;

    if (capHit) {
      const gameName = gameExposure[gameKey]?.name || gameKey;
      try {
        _captureGameDeclineSnapshot(gameKey, gameName, currentNet, confirming, newWeightedRisk, maxPerGame, mode, excludeParlayId);
      } catch (_) { /* never break the decline path on diagnostic capture */ }
      return {
        allowed: false,
        reason: `Game "${gameName}" net $${Math.round(currentNet)}${confirming ? ' + confirming $' + Math.round(confirming) : ''}${newWeightedRisk ? ' + new $' + Math.round(newWeightedRisk) : ''} ${mode === 'quote' ? '>=' : '>'} max $${Math.round(maxPerGame)} [${mode}]`,
        wouldBe,
        limit: maxPerGame,
        confirmingRisk: Math.round(confirming * 100) / 100,
        newRiskRaw: Math.round(newWeightedRisk * 100) / 100,
        mode,
      };
    }
  }
  return { allowed: true };
}

// ---------------------------------------------------------------------------
// TEAM / GAME exposure keys + in-flight CONFIRM reservations (2026-09-26).
// Same pattern as confirmingLegRisk below: reserved synchronously when a
// confirm passes the team/game checks, released on every handler exit (the
// accept path lands the risk in `exposure`/`gameExposure` via addExposure), with
// a 120s TTL as backstop. This — not quote-time reservations — is what closes
// the race where two confirms on one team both read pre-fill exposure.
// ---------------------------------------------------------------------------
function _eventSuffixForLeg(leg) {
  const li = leg.lineInfo || leg;
  const eventId = li.pxEventId || leg.pxEventId;
  const gameDate = li.startTime ? new Date(li.startTime).toISOString().substring(0, 10) : '';
  if (eventId) return { eventId, gameDate, suffix: eventId + '|' + gameDate };
  const opp = normalizeExposureKey((li.homeTeam || '') + (li.awayTeam || ''));
  return { eventId: null, gameDate, suffix: (opp || '') + '|' + (gameDate || 'noevent') };
}
// Must match addExposure's team key and the one checkExposureLimits has
// always used (leg.team first, then teamName, then lineInfo.teamName).
function _teamKeyForLeg(leg) {
  const name = leg.team || leg.teamName || leg.lineInfo?.teamName || 'unknown';
  const teamKey = normalizeExposureKey(name);
  if (!teamKey) return null;
  return { name, teamKey, key: teamKey + '|' + _eventSuffixForLeg(leg).suffix };
}
function _gameKeyForLeg(leg) {
  const ev = _eventSuffixForLeg(leg);
  return ev.eventId ? ev.suffix : ('syn_' + ev.suffix);
}

// This ticket's charge to each game it touches, in the units recalcNetExposure
// books: per game key, the MAX over (market:selection) buckets of the SUM of
// risk × P(other legs) for the ticket's legs in that bucket. Two same-game legs
// on one bucket (two players' hits overs) land as a SUM, so charging the max
// single leg under-counted them ~2x (review 2026-09-26). risk=1 gives the
// per-dollar coefficient the headroom divides by.
function _legBucket(leg) {
  const li = leg.lineInfo || leg;
  const market = leg.market || li.market || li.marketType || '';
  const sel = li.oddsApiSelection != null ? li.oddsApiSelection
    : (li.selection != null ? li.selection : (leg.selection != null ? leg.selection : ''));
  return market + ':' + sel;
}
function _gameCharges(legs, risk) {
  const byGame = new Map(); // gk -> Map(bucket -> sum)
  for (let i = 0; i < legs.length; i++) {
    let other = 1;
    for (let j = 0; j < legs.length; j++) {
      if (j === i) continue;
      other *= (legs[j].lineInfo?.fairProb || legs[j].fairProb || 0.5);
    }
    const gk = _gameKeyForLeg(legs[i]);
    const b = _legBucket(legs[i]);
    if (!byGame.has(gk)) byGame.set(gk, new Map());
    const m = byGame.get(gk);
    m.set(b, (m.get(b) || 0) + risk * other);
  }
  const out = new Map();
  for (const [gk, m] of byGame) out.set(gk, Math.max(...m.values()));
  return out;
}

const CONFIRMING_EXPOSURE_TTL_MS = 120000;
const confirmingTeamRisk = new Map(); // key -> [{parlayId, raw, weighted, at}]
const confirmingGameRisk = new Map(); // key -> [{parlayId, weighted, at}]
function _liveConfirming(map, key) {
  const now = Date.now();
  const list = (map.get(key) || []).filter(e => now - e.at < CONFIRMING_EXPOSURE_TTL_MS);
  if (list.length) map.set(key, list); else map.delete(key);
  return list;
}
// A confirm reservation whose order has LANDED in the exposure accumulator
// (confirmed + orderUuid — the rule rebuildAllExposure uses) must stop counting,
// or the ticket is charged twice until the 120s TTL: e.g. an acceptUnknown hold
// whose order verifyAcceptUnknown later imports (review 2026-09-26).
function _confirmingLanded(parlayId) {
  const o = orders[parlayId];
  return !!(o && o.status === 'confirmed' && o.orderUuid);
}
function _confirmingTeamFor(key, excludeParlayId = null) {
  let raw = 0, weighted = 0;
  for (const e of _liveConfirming(confirmingTeamRisk, key)) {
    if (excludeParlayId && e.parlayId === excludeParlayId) continue;
    if (_confirmingLanded(e.parlayId)) continue;
    raw += e.raw; weighted += e.weighted;
  }
  return { raw, weighted };
}
function _confirmingGameFor(key, excludeParlayId = null) {
  let w = 0;
  for (const e of _liveConfirming(confirmingGameRisk, key)) {
    if (excludeParlayId && e.parlayId === excludeParlayId) continue;
    if (_confirmingLanded(e.parlayId)) continue;
    w += e.weighted;
  }
  return w;
}
// Charges exactly what the confirm-mode checks charged this ticket: per team
// key raw risk + risk × otherProb; per game key _gameCharges (bucket sums).
function reserveConfirmingExposure(parlayId, legs, risk) {
  if (!parlayId || !Array.isArray(legs) || !(risk > 0)) return;
  releaseConfirmingExposure(parlayId); // idempotent re-reserve
  const now = Date.now();
  for (let i = 0; i < legs.length; i++) {
    let otherTeam = 1;
    for (let j = 0; j < legs.length; j++) {
      if (j === i) continue;
      otherTeam *= (legs[j].fairProb || legs[j].lineInfo?.fairProb || 0.5);
    }
    const tk = _teamKeyForLeg(legs[i]);
    if (tk) {
      const list = confirmingTeamRisk.get(tk.key) || [];
      list.push({ parlayId, raw: risk, weighted: risk * otherTeam, at: now });
      confirmingTeamRisk.set(tk.key, list);
    }
  }
  for (const [gk, w] of _gameCharges(legs, risk)) {
    const list = confirmingGameRisk.get(gk) || [];
    list.push({ parlayId, weighted: w, at: now });
    confirmingGameRisk.set(gk, list);
  }
}
function releaseConfirmingExposure(parlayId) {
  for (const map of [confirmingTeamRisk, confirmingGameRisk]) {
    for (const [key, list] of map) {
      const kept = list.filter(e => e.parlayId !== parlayId);
      if (kept.length) map.set(key, kept); else map.delete(key);
    }
  }
}

/**
 * Confirmed (already-filled) weighted risk per LINE, built on demand from the
 * live order book rather than a maintained accumulator.
 *
 * Deriving it instead of incrementing it means it cannot drift out of sync with
 * settlement, and it inherits isParlayAlreadyDead for free — a parlay with a
 * dead leg carries no remaining risk and must not consume line capacity. Cost
 * is one pass over open confirmed orders (tens to low hundreds), which is
 * nothing next to the RFQ path's ~14ms median.
 */
function buildOpenLegRiskMap(excludeParlayId = null) {
  const map = new Map();
  for (const o of Object.values(orders)) {
    if (o.status !== 'confirmed') continue;
    if (isOrderStalePhantom(o)) continue;
    // Exclude the parlay currently being confirm-checked (2026-08-13 review):
    // order.matched can race ahead of price.confirm.new and promote this very
    // order to 'confirmed' with its stake — counting it in `current` AND as
    // actualRisk double-charges the ticket and falsely rejects a legit fill.
    if (excludeParlayId && o.parlayId === excludeParlayId) continue;
    // No-uuid confirms are matched-path promotions (other SPs' fills / ties /
    // bettor backouts pending the phantom sweep) — not PX-verified risk of
    // ours. Counting them raw quote-darked hot lines for up to 10 minutes.
    // Mirrors the dashboard's isRealConfirmed discipline (orderUuid required).
    if (!o.orderUuid) continue;
    const legs = getLegsForExposure(o);
    if (!legs.length) continue;
    if (isParlayAlreadyDead(legs)) continue;
    const payout = getOrderPayout(o);
    if (!payout) continue;
    for (let i = 0; i < legs.length; i++) {
      const key = legExposureKey(legs[i]);
      if (!key) continue;
      // RAW payout for every leg (2026-08-13): the map answers "how many
      // dollars ride on this line" in the same units the operator set the
      // cap in. Probability weighting understated a $5K near-coinflip
      // 2-leg ticket to ~$2.5K per line — half the softening that let the
      // Shelton/Swiatek stack through.
      map.set(key, (map.get(key) || 0) + payout);
    }
  }
  return map;
}

/**
 * Per-LINE exposure cap.
 *
 * WHY THIS EXISTS SEPARATELY FROM THE TEAM / GAME / PLAYER CAPS. Every one of
 * those keys on an entity, so a counterparty that pairs ONE repeated line with
 * many DIFFERENT partners spreads across a different team bucket and a different
 * game bucket on every ticket while the repeated line itself accumulates
 * unchecked. Measured 2026-08-05 on creator f88b95dc: 998 quotes covering 573
 * distinct leg-sets, one line (Kamilla Cardoso rebounds 7.5) present in 357 of
 * them, $3,654 of raw risk on a single pitcher's strikeout line across 8
 * tickets, and $3,744 of open risk resting on ~3 prop outcomes. Team and game
 * caps never came close to binding because each ticket's partner leg differed.
 *
 * RAW dollars since 2026-08-13 (the original weighted-with-discount basis
 * plus a lineId key mismatch meant this cap fired ZERO times in production
 * while $8,729 stacked on one line pair). Operator directive: $6K raw
 * same-line ceiling for team lines; prop lines keep the tighter
 * maxExposurePerLegProp (default $1,500, the measured prop-pattern p99).
 * QUOTE mode screens open + in-flight-confirm actuals; CONFIRM mode
 * enforces exactly with the actual stake. 0 disables.
 */
// In-flight confirm reservations for the per-line cap (2026-08-13). The
// confirm-time check reads the open map, but recordConfirmation lands only
// after PX round-trips — two whale confirms racing through that window would
// both read pre-fill open risk. Reserve synchronously at check-pass; released
// by releaseConfirmingLegRisk (both outcomes) with a TTL sweep as backstop.
const confirmingLegRisk = new Map(); // key -> [{parlayId, risk, at}]
function _confirmingRiskFor(key) {
  const now = Date.now();
  const list = (confirmingLegRisk.get(key) || []).filter(e => now - e.at < 120000);
  if (list.length) confirmingLegRisk.set(key, list); else confirmingLegRisk.delete(key);
  return list.reduce((s, e) => s + e.risk, 0);
}
function reserveConfirmingLegRisk(parlayId, legs, risk) {
  for (const leg of legs) {
    const key = legExposureKey(leg.lineInfo || leg);
    if (!key) continue;
    const list = confirmingLegRisk.get(key) || [];
    list.push({ parlayId, risk, at: Date.now() });
    confirmingLegRisk.set(key, list);
  }
}
function releaseConfirmingLegRisk(parlayId) {
  for (const [key, list] of confirmingLegRisk) {
    const kept = list.filter(e => e.parlayId !== parlayId);
    if (kept.length) confirmingLegRisk.set(key, kept); else confirmingLegRisk.delete(key);
  }
}

// Per-line cap semantics (2026-08-13 rework, operator directive: "$6K
// same-line ceiling, not the $8.5K they got to"). RAW dollars, no
// probability weighting, no pending discount — those two softeners plus a
// key mismatch (registered lineInfos carried no lineId, so quote-time keys
// never matched the open map's) meant this cap fired ZERO times in
// production while $8.7K stacked on one line pair.
//
// Two modes, because an RFQ does not carry its eventual size:
//  - QUOTE ('quote', default): screen on OPEN risk only — a full line stops
//    quoting. Pending is deliberately excluded: reservations carry the
//    GENERIC $5K worst-case estimate per in-flight quote (~100x a typical
//    retail fill), so counting them would quote-dark every popular line.
//    Prop legs keep the full open+pending+increment formula — their
//    estimates are bounded by maxRiskPerParlayWithProp (accurate), and the
//    prop stacking pattern is same-minute bursts where pending is the guard.
//  - CONFIRM ('confirm', opts.actualRisk): exact enforcement with the stake
//    PX is confirming — open + in-flight confirms + actual > cap rejects.
function checkLegExposure(legs, estPayout, maxPerLeg, opts = {}) {
  if (!maxPerLeg || maxPerLeg <= 0) return { allowed: true };
  const mode = opts.mode === 'confirm' ? 'confirm' : 'quote';

  // Prop lines keep their own (tighter) ceiling — the cap was CREATED for
  // the prop duplicate-stacking pattern and calibrated to its measured p99
  // ($1,527); the operator's $6K directive addressed team-line whale
  // doubles. One shared knob would quietly loosen the prop guard 4x
  // (2026-08-13 review). Env MAX_EXPOSURE_PER_LEG_PROP.
  let propCap = maxPerLeg;
  try {
    const { config } = require('../config');
    const pc = config?.pricing?.maxExposurePerLegProp;
    if (Number.isFinite(pc) && pc > 0) propCap = Math.min(pc, maxPerLeg);
  } catch { /* config unavailable — shared cap */ }

  let openMap = null; // built lazily — most RFQs never reach the cap
  for (let i = 0; i < legs.length; i++) {
    const li = legs[i].lineInfo || legs[i];
    const key = legExposureKey(li);
    if (!key) continue;

    const isPropLine = /^(player_|pitcher_|hitter_|batter_)/.test(String(li.marketType || li.market || ''));
    const capForLeg = isPropLine ? propCap : maxPerLeg;
    // QUOTE mode charges NO increment for any line type (2026-08-14). An RFQ
    // does not carry the bettor's stake, so the only honest quote-time inputs
    // are open risk plus in-flight confirms (ACTUAL stakes, not estimates).
    //
    // The retired prop branch charged _propRawRisk(estPayout) — the generic
    // worst-case — against the line cap. That was survivable while the prop
    // parlay cap was $50, but raising it to $3,000 made every prop RFQ charge
    // $3,000 against a $1,500 prop line cap and BLACKED OUT prop quoting
    // outright: 11 declines in 15 minutes, all reading
    // `Gerrit Cole player_strikeouts 5.5 open $0 + new $3000 > max $1500`.
    // A $50 prop ticket was being charged as if it were a $3,000 one.
    // Exact enforcement belongs at confirm, where the real stake is known and
    // reserveConfirmingLegRisk covers the burst window.
    const newRiskRaw = mode === 'confirm' ? (Number(opts.actualRisk) || 0) : 0;
    const pendingRaw = _confirmingRiskFor(key);

    if (!openMap) openMap = buildOpenLegRiskMap(mode === 'confirm' ? (opts.excludeParlayId || null) : null);
    const current = openMap.get(key) || 0;
    const wouldBe = current + pendingRaw + newRiskRaw;
    // Quote screen has no increment, so a FULL line must stop quoting at the
    // cap (>=); confirm compares the real total against it (>).
    const capHit = mode === 'quote' ? wouldBe >= capForLeg : wouldBe > capForLeg;

    if (capHit) {
      const label = (li.teamName || li.team || 'line') +
        (li.marketType || li.market ? ' ' + (li.marketType || li.market) : '') +
        (li.line != null ? ' ' + li.line : '');
      return {
        allowed: false,
        reason: `Line "${label}" open $${Math.round(current)}${pendingRaw ? ' + pending $' + Math.round(pendingRaw) : ''}${newRiskRaw ? ' + new $' + Math.round(newRiskRaw) : ''} ${mode === 'quote' ? '>=' : '>'} max $${Math.round(capForLeg)} [${mode}]`,
        legLabel: label,
        legKey: key,
        wouldBe,
        limit: capForLeg,
        currentOpen: Math.round(current * 100) / 100,
        pendingRaw: Math.round(pendingRaw * 100) / 100,
        newRiskRaw: Math.round(newRiskRaw * 100) / 100,
        mode,
      };
    }
  }
  return { allowed: true };
}

/**
 * Check if adding a parlay would exceed per-team NET exposure limits.
 *
 * The `maxNetExposure` arg is the GLOBAL default cap. Per-team overrides
 * (config.pricing.exposureOverridesPerTeam) are applied first when a
 * leg's team name matches; only legs with no override use the global.
 * Lets you tighten exposure on a few specific fighters/teams without
 * lowering the cap for everyone else.
 */
// Team-cap config shared by checkExposureLimits and getExposureHeadroom.
function _teamCapConfig() {
  const out = { useRawTeam: false, rawHardCap: 0, overridesByKey: {}, rawOverridesByKey: {} };
  try {
    const { config } = require('../config');
    if (config?.pricing?.useRawPerTeamExposure === true) out.useRawTeam = true;
    const rhc = config?.pricing?.maxRawExposurePerTeam;
    if (Number.isFinite(rhc) && rhc > 0) out.rawHardCap = rhc;
    // Pre-normalize override keys with the SAME function the exposure map
    // uses — without this, "Islam Makhachev" in env wouldn't match legs that
    // arrive with whitespace/case variations.
    for (const [name, cap] of Object.entries(config?.pricing?.exposureOverridesPerTeam || {})) {
      const k = normalizeExposureKey(name);
      if (k && Number.isFinite(cap) && cap > 0) out.overridesByKey[k] = cap;
    }
    for (const [name, cap] of Object.entries(config?.pricing?.rawExposureOverridesPerTeam || {})) {
      const k = normalizeExposureKey(name);
      if (k && Number.isFinite(cap) && cap > 0) out.rawOverridesByKey[k] = cap;
    }
  } catch { /* ignore — caps fall back to the passed global */ }
  return out;
}

/**
 * Per-team caps: the PRIMARY cap (weighted by default, raw when
 * useRawPerTeamExposure) and the independent RAW HARD CAP.
 *
 * Two modes (2026-09-26), mirroring checkLegExposure:
 *  - QUOTE (default): confirmed + in-flight CONFIRMS (actual stakes), no
 *    increment, >= — a team that is already full stops quoting. Quote-time
 *    reservations are NOT counted. Measured 2026-09-26: every open quote
 *    reserved the full $6,000 max risk at the 0.1 discount, so ~10 open
 *    quotes in 60s darked a team with ~$0 real exposure — Texas dark
 *    13:25–16:00Z (202 network parlays, $38.1K) at <= $240 confirmed. The
 *    ticket's SIZE is bounded instead by the headroom-capped max_risk we
 *    offer (getExposureHeadroom → priceParlay).
 *  - CONFIRM (opts.mode='confirm'): exact — confirmed + other in-flight
 *    confirms + this ticket's actual risk, no discount, >. The old path
 *    discounted the confirming ticket ×0.1 too, so the "hard" cap was soft:
 *    23 team-event keys ended above $6K confirmed raw in the 45 days to 9/26.
 */
function checkExposureLimits(legs, payout, maxNetExposure, opts = {}) {
  if (!maxNetExposure || maxNetExposure <= 0) {
    return { allowed: true, reason: null, violations: [] };
  }
  const mode = opts.mode === 'confirm' ? 'confirm' : 'quote';
  const excludeParlayId = opts.excludeParlayId || null;
  const { useRawTeam, rawHardCap, overridesByKey, rawOverridesByKey } = _teamCapConfig();
  const over = (v, lim) => (mode === 'quote' ? v >= lim : v > lim);

  const violations = [];
  for (let i = 0; i < legs.length; i++) {
    const tk = _teamKeyForLeg(legs[i]);
    if (!tk) continue;
    const { name, teamKey, key } = tk;

    let otherProb = 1;
    for (let j = 0; j < legs.length; j++) {
      if (j === i) continue;
      otherProb *= (legs[j].fairProb || legs[j].lineInfo?.fairProb || 0.5);
    }
    const confirming = _confirmingTeamFor(key, excludeParlayId);

    // PRIMARY cap — per-team override wins over the global default.
    const effectiveLimit = overridesByKey[teamKey] != null ? overridesByKey[teamKey] : maxNetExposure;
    const overrideApplied = overridesByKey[teamKey] != null;
    const newRisk = mode === 'confirm' ? (useRawTeam ? payout : payout * otherProb) : 0;
    const currentNet = useRawTeam ? (exposure[key]?.rawRisk || 0) : (exposure[key]?.netExposure || 0);
    const pendingNet = useRawTeam ? confirming.raw : confirming.weighted;
    const afterAdd = currentNet + pendingNet + newRisk;
    if (over(afterAdd, effectiveLimit)) {
      if (overrideApplied) {
        log.info('Exposure', `Per-team override BLOCKED ${name}: would-be $${Math.round(afterAdd*100)/100} > override $${effectiveLimit} (global $${maxNetExposure})`);
      }
      violations.push({
        team: name,
        currentExposure: Math.round(currentNet * 100) / 100,
        pendingExposure: Math.round(pendingNet * 100) / 100,
        newRisk: Math.round(newRisk * 100) / 100,
        wouldBe: Math.round(afterAdd * 100) / 100,
        limit: effectiveLimit,
        globalLimit: maxNetExposure,
        overrideApplied,
        capType: 'weighted',
        mode,
      });
      continue; // primary cap already failing — don't double-flag with hard-cap
    }

    // RAW HARD CAP — independent of the primary cap; full payout, no weighting.
    // A per-team raw override activates the gate even if the global is 0.
    const rawOverride = rawOverridesByKey[teamKey];
    const rawOverrideApplied = Number.isFinite(rawOverride) && rawOverride > 0;
    const effectiveRawCap = rawOverrideApplied ? rawOverride : rawHardCap;
    if (effectiveRawCap > 0) {
      const currentRaw = exposure[key]?.rawRisk || 0;
      const newRaw = mode === 'confirm' ? payout : 0;
      const afterAddRaw = currentRaw + confirming.raw + newRaw;
      if (over(afterAddRaw, effectiveRawCap)) {
        if (rawOverrideApplied) {
          log.info('Exposure', `Per-team RAW override BLOCKED ${name}: would-be $${Math.round(afterAddRaw*100)/100} > override $${effectiveRawCap} (global $${rawHardCap})`);
        }
        violations.push({
          team: name,
          currentExposure: Math.round(currentRaw * 100) / 100,
          pendingExposure: Math.round(confirming.raw * 100) / 100,
          newRisk: Math.round(newRaw * 100) / 100,
          wouldBe: Math.round(afterAddRaw * 100) / 100,
          limit: effectiveRawCap,
          globalLimit: rawHardCap,
          overrideApplied: rawOverrideApplied,
          capType: 'raw_hard',
          mode,
        });
      }
    }
  }

  if (violations.length > 0) {
    const names = violations.map(v => {
      const tag = v.capType === 'raw_hard' ? ' [raw-hard]' : (v.overrideApplied ? ' [override]' : '');
      return `${v.team} ($${v.wouldBe}/$${v.limit}${tag})`;
    }).join(', ');
    const anyHard = violations.some(v => v.capType === 'raw_hard');
    const anyWeighted = violations.some(v => v.capType !== 'raw_hard');
    let label = 'Net exposure limit exceeded';
    if (anyHard && !anyWeighted) label = 'Raw hard-cap exceeded';
    else if (anyHard && anyWeighted) label = 'Exposure limit exceeded (weighted + raw)';
    return { allowed: false, reason: `${label}: ${names}`, violations };
  }
  return { allowed: true, reason: null, violations: [] };
}

/**
 * Largest OUR-risk a new ticket on these legs can carry without breaching the
 * per-team (primary + raw hard) and per-game caps, given confirmed exposure
 * plus in-flight confirms. priceParlay pushes it into the offer's max_risk so
 * PX cannot fill past the cap — the quote-time half of the 2026-09-26 rework
 * (the confirm check is exact now, so without this a large fill on a nearly
 * full team would be rejected instead of simply sized down).
 * Returns { maxRisk: Infinity|number>=0, binding, subject }.
 */
function getExposureHeadroom(legs, caps = {}) {
  const maxPerTeam = Number(caps.maxPerTeam) || 0;
  const maxPerGame = Number(caps.maxPerGame) || 0;
  const { useRawTeam, rawHardCap, overridesByKey, rawOverridesByKey } = _teamCapConfig();
  let best = { maxRisk: Infinity, binding: null, subject: null };
  const take = (v, binding, subject) => {
    const m = Math.max(0, v);
    if (m < best.maxRisk) best = { maxRisk: m, binding, subject };
  };
  for (let i = 0; i < (legs || []).length; i++) {
    let otherTeam = 1;
    for (let j = 0; j < legs.length; j++) {
      if (j === i) continue;
      otherTeam *= (legs[j].fairProb || legs[j].lineInfo?.fairProb || 0.5);
    }
    const tk = _teamKeyForLeg(legs[i]);
    if (tk) {
      const conf = _confirmingTeamFor(tk.key);
      const lim = overridesByKey[tk.teamKey] != null ? overridesByKey[tk.teamKey] : maxPerTeam;
      if (lim > 0) {
        if (useRawTeam) take(lim - (exposure[tk.key]?.rawRisk || 0) - conf.raw, 'team', tk.name);
        else if (otherTeam > 0) take((lim - (exposure[tk.key]?.netExposure || 0) - conf.weighted) / otherTeam, 'team', tk.name);
      }
      const rawOv = rawOverridesByKey[tk.teamKey];
      const rawLim = (Number.isFinite(rawOv) && rawOv > 0) ? rawOv : rawHardCap;
      if (rawLim > 0) take(rawLim - (exposure[tk.key]?.rawRisk || 0) - conf.raw, 'raw_hard', tk.name);
    }
  }
  if (maxPerGame > 0) {
    for (const [gk, coeff] of _gameCharges(legs || [], 1)) {
      if (!(coeff > 0)) continue;
      take((maxPerGame - (gameExposure[gk]?.netExposure || 0) - _confirmingGameFor(gk)) / coeff,
        'game', gameExposure[gk]?.name || gk);
    }
  }
  return best;
}

function getExposureForTeam(teamName) {
  const key = normalizeExposureKey(teamName);
  return exposure[key] || null;
}

/**
 * Get full exposure snapshot — all teams with net exposure.
 */
function getExposureSnapshot() {
  // Default sort is by netExposure (weighted) since the primary cap path
  // is weighted. Operators who flip useRawPerTeamExposure=true get the
  // rawRisk-ordered view instead. Either way rawRisk is included on each
  // row for the hard-cap visibility.
  let useRawTeam = false;
  try {
    const { config } = require('../config');
    if (config?.pricing?.useRawPerTeamExposure === true) useRawTeam = true;
  } catch { /* default to weighted */ }
  return Object.entries(exposure)
    .map(([key, val]) => ({
      key,
      ...val,
      risk: Math.round(val.risk * 100) / 100,
      rawRisk: Math.round((val.rawRisk || 0) * 100) / 100,
      netExposure: Math.round((val.netExposure || 0) * 100) / 100,
      notionalPayout: Math.round((val.notionalPayout || 0) * 100) / 100,
    }))
    .sort((a, b) => useRawTeam
      ? ((b.rawRisk || 0) - (a.rawRisk || 0))
      : ((b.netExposure || b.risk) - (a.netExposure || a.risk)));
}

/**
 * Poll PX orders API for settlement updates.
 * Catches settlements that WebSocket events may have missed.
 */
/**
 * Clear all exposure state and rebuild from scratch by re-adding every
 * confirmed order. Picks up any updated liveFairProb values on legs.
 */
function rebuildAllExposure() {
  // Clear state
  for (const k of Object.keys(exposure)) delete exposure[k];
  for (const k of Object.keys(gameExposure)) delete gameExposure[k];
  // Diagnostic counters so we can tell WHY exposure comes out small.
  const diag = {
    totalOrders: 0,
    confirmedOrders: 0,
    confirmedWithLegs: 0,
    legsTotal: 0,
    legsWithTeamKey: 0,
    legsSkippedNoTeam: 0,
    legsSkippedNoPayout: 0,
    uniqueTeamKeys: new Set(),
  };
  // Re-add all confirmed orders. We DO NOT skip orders whose games have
  // already started — they still represent real risk on our books until
  // they actually move to settled_*. Zombie/stuck confirmed orders are
  // cleaned by the settlement poller + drift reconcile, not by hiding
  // them from exposure. Previous isOrderFinished filter was silently
  // dropping 30+ parlays per hot game after every live-odds refresh.
  //
  // BUT skip orders explicitly flagged meta.phantom — the ghost
  // reconciler already determined PX can't locate these and we treat
  // them as not-really-open. Exposure tables and Deployed counters
  // should not include them, matching Open Positions view which
  // already filters phantoms.
  let skippedPhantom = 0;
  let skippedNoUuid = 0;
  for (const order of Object.values(orders)) {
    diag.totalOrders++;
    if (order.status !== 'confirmed') continue;
    if (order.meta && order.meta.phantom) { skippedPhantom++; continue; }
    // Also skip computed stale phantoms (confirmed>10min ago without an
    // orderUuid, or all legs started >12h ago) — same policy as Open
    // Positions. Without this, phantom "matches" that PX never finalized
    // keep inflating Team/Game Exposure with tentative bookings the
    // bettor walked away from.
    if (isOrderStalePhantom(order)) { skippedPhantom++; continue; }
    // Belt-and-suspenders: orders missing orderUuid AFTER phantom-sweep
    // means order.finalized never fired. Don't count them — same logic
    // as the exposure gate in recordConfirmation.
    if (!order.orderUuid) { skippedNoUuid++; continue; }
    diag.confirmedOrders++;
    const legs = order.legs || order.meta?.legs || [];
    if (legs.length === 0) continue;
    diag.confirmedWithLegs++;
    const payout = getOrderPayout(order);
    for (const leg of legs) {
      diag.legsTotal++;
      const name = leg.team || leg.teamName || 'unknown';
      const teamKey = normalizeExposureKey(name);
      if (!teamKey) { diag.legsSkippedNoTeam++; continue; }
      if (!payout) diag.legsSkippedNoPayout++;
      diag.legsWithTeamKey++;
      diag.uniqueTeamKeys.add(teamKey);
    }
    addExposure(order);
  }
  if (skippedPhantom > 0) log.info('Exposure', `Skipped ${skippedPhantom} phantom-flagged orders during rebuild`);
  if (skippedNoUuid > 0) log.info('Exposure', `Skipped ${skippedNoUuid} no-orderUuid (unfinalized) orders during rebuild`);
  // Also rebuild template-exposure from the same order set so the ramp
  // sees in-window signature counts after a restart. The module's
  // rebuildFromOrders skips anything older than its window (24h default)
  // and anything without orderUuid + stake + confirmedAt.
  try {
    templateExposure.rebuildFromOrders(Object.values(orders));
  } catch (err) {
    log.warn('TemplateExposure', `rebuildFromOrders failed: ${err.message}`);
  }
  const result = {
    ...diag,
    uniqueTeamKeys: diag.uniqueTeamKeys.size,
    exposureKeysAfter: Object.keys(exposure).length,
    gameKeysAfter: Object.keys(gameExposure).length,
    skippedPhantom,
    skippedNoUuid,
  };
  log.info('Exposure', `rebuildAllExposure: ${JSON.stringify(result)}`);
  return result;
}

/**
 * Refresh live odds for in-progress games and update weighted risk
 * calculations. Pulls live odds from the odds feed (live=true) for each
 * sport that has any in-progress game in a confirmed parlay, updates
 * leg.liveFairProb on affected legs, then rebuilds exposure.
 *
 * Returns a summary: { sportsRefreshed, legsUpdated, inProgressGames }.
 */
async function refreshLiveOdds(oddsFeed) {
  const now = Date.now();
  // Find all in-progress legs across confirmed orders
  const inProgressLegsBySport = {}; // sport -> list of { order, leg }
  let inProgressGames = 0;
  const seenEvents = new Set();
  for (const order of Object.values(orders)) {
    if (order.status !== 'confirmed') continue;
    const legs = order.legs || order.meta?.legs || [];
    for (const leg of legs) {
      const startMs = leg.startTime ? new Date(leg.startTime).getTime() : null;
      if (!startMs || isNaN(startMs)) continue;
      if (startMs > now) continue; // not started yet
      // Skip legs where game is very likely over. Bumped from 4h → 5h
      // to cover extra-innings MLB, NBA/NHL OT, and ceremonial-end
      // padding — these were freezing on the dashboard at the 4h mark
      // because the live-odds refresher abandoned them while the game
      // was still in progress.
      if (now - startMs > 5 * 60 * 60 * 1000) continue;
      const sport = leg.sport || leg.oddsApiSport;
      if (!sport) continue;
      if (!inProgressLegsBySport[sport]) inProgressLegsBySport[sport] = [];
      inProgressLegsBySport[sport].push({ order, leg });
      const eventKey = sport + '|' + (leg.pxEventId || (leg.homeTeam + '@' + leg.awayTeam));
      if (!seenEvents.has(eventKey)) { seenEvents.add(eventKey); inProgressGames++; }
    }
  }

  const sports = Object.keys(inProgressLegsBySport);
  if (sports.length === 0) {
    return { sportsRefreshed: 0, legsUpdated: 0, inProgressGames: 0 };
  }

  // Fetch live odds for each sport with in-progress games. Strategy:
  //   1) SharpAPI live (free, thin coverage — moneyline mostly, best-effort)
  //   2) The Odds API in-play (Pinnacle+DK+FD across h2h/spreads/totals) —
  //      writes last so it wins over SharpAPI where both are present.
  //
  // Previously used DK Puppeteer scraping as the primary — that approach only
  // yielded moneyline XHRs (spreads/totals were rendered from client-side
  // state, not interceptable) and incurred 16-40s of headless-Chromium load
  // per sport per cycle. The Odds API covers moneyline+spreads+totals cleanly
  // at the same quota cost as pre-game, no fragility. DK remains the scraper
  // of record for NBA/NHL series winners (separate code path).
  let sportsRefreshed = 0;
  const LIVE_ODDS_API_SPORTS = new Set(['basketball_nba', 'baseball_mlb', 'icehockey_nhl', 'americanfootball_nfl']);
  for (const sport of sports) {
    try {
      // SharpAPI live (best-effort — may return empty for some sports).
      // Skipped when no Sharp key exists (SharpAPI-removal audit): for
      // sports outside LIVE_ODDS_API_SPORTS (soccer, MMA) live fair-prob
      // tracking is an accepted loss post-cancel — display-only, never a
      // pricing input. Burning a guaranteed-failing call per cycle just
      // pollutes logs.
      // SharpAPI retired (2026-06-25): live Sharp fair-prob tracking is gone.
      // Gate behind the same kill-switch as odds-feed (SHARPAPI_ENABLED).
      if (process.env.SHARPAPI_ENABLED === 'true' && process.env.SHARP_ODDS_API_KEY) {
        await oddsFeed.fetchOddsForSport(sport, { live: true }).catch(() => null);
      }
      // The Odds API live — replaces DK scraper for in-play h2h/spreads/totals.
      if (LIVE_ODDS_API_SPORTS.has(sport)) {
        const result = await oddsFeed.mergeOddsApiLive(sport).catch(err => {
          log.warn('LiveOdds', `Odds API live merge failed for ${sport}: ${err.message}`);
          return null;
        });
        if (result && result.merged > 0) sportsRefreshed++;
      }
    } catch (err) {
      log.warn('LiveOdds', `Failed to fetch live odds for ${sport}: ${err.message}`);
    }
  }

  // Refresh DataGolf live in-play stats once per cycle if any golf legs
  // are in-progress. Golf doesn't have an in-play book-odds source the way
  // NBA/MLB/NHL/NFL do — DataGolf's per-player live win prob (renormalized
  // 2-way for matchups) plus a stroke-diff heuristic for round matchups
  // are the best available signals.
  const hasGolfInProgress = inProgressLegsBySport['golf_matchups']
    || inProgressLegsBySport['golf_pga_championship'];
  if (hasGolfInProgress) {
    try {
      const datagolf = require('./datagolf');
      await datagolf.refreshLiveStats();
    } catch (err) {
      log.debug('LiveOdds', `DataGolf live refresh failed: ${err.message}`);
    }
  }

  // Update liveFairProb on each in-progress leg
  let legsUpdated = 0;
  for (const [sport, legRecords] of Object.entries(inProgressLegsBySport)) {
    for (const { leg } of legRecords) {
      let prob = null;
      // Golf: DataGolf live in-play (renormalized 2-way for matchups)
      if (sport === 'golf_matchups' || (leg.oddsApiSport || '').startsWith('golf')) {
        try {
          const datagolf = require('./datagolf');
          prob = datagolf.getGolfLiveMatchupProb(
            leg.homeTeam,
            leg.awayTeam,
            leg.teamName || leg.team,
            leg.matchupType || 'round'
          );
        } catch (_) { /* fall through */ }
      }
      // All other sports: SharpAPI live + TOA in-play (existing path)
      if (prob == null) {
        prob = oddsFeed.getLiveFairProb(
          leg.oddsApiSport || sport,
          leg.homeTeam,
          leg.awayTeam,
          leg.oddsApiMarket || leg.market || leg.marketType,
          leg.oddsApiSelection || leg.selection,
          leg.line != null ? Math.abs(leg.line) : null,
          leg.startTime
        );
      }
      if (prob != null && prob > 0 && prob < 1) {
        leg.liveFairProb = prob;
        leg.liveFairProbUpdatedAt = new Date().toISOString();
        legsUpdated++;
      }
    }
  }

  // Rebuild exposure with new probs (if any legs were updated)
  if (legsUpdated > 0) {
    rebuildAllExposure();
  }

  log.info('LiveOdds', `Refreshed ${sportsRefreshed}/${sports.length} sports, updated ${legsUpdated} legs across ${inProgressGames} in-progress games`);
  return { sportsRefreshed, legsUpdated, inProgressGames, sportsWithInProgress: sports };
}

// ---------------------------------------------------------------------------
// PRE-GAME ODDS REFRESH — companion to refreshLiveOdds for legs whose game
// hasn't started yet. Re-projects oddsFeed.getFairProb onto each pre-game
// leg as `currentFairProb`, preserving the immutable `fairProb` (quote-time
// snapshot) for EV audit. Risk Simulation, Live P&L Outlook, and any other
// dashboard reader of legEffectiveProb will automatically prefer the
// refreshed value once it lands.
//
// No network fetch happens here — the odds cache is already refreshed
// periodically by oddsFeed.refreshAllOdds (configured via
// refreshIntervalMinutes). This function only WRITES from cache → leg.
// That keeps it cheap to call every 60s with no quota cost.
//
// Operator caught (2026-05-13) that the Risk Sim was reading 12:34 PM
// fair probs for parlays whose 7pm tip-off was still hours away, while
// the market had moved on the underlying lines. After this lands, the
// Risk Sim re-projects the latest fair every minute.
// ---------------------------------------------------------------------------
function refreshPreGameOdds(oddsFeed) {
  if (!config.pricing.refreshPreGameOddsEnabled) {
    return { skipped: true, reason: 'disabled via REFRESH_PRE_GAME_ODDS=0' };
  }
  const now = Date.now();
  // Window: only refresh legs whose game starts within 24h. Beyond that the
  // odds cache is less reliable (line discovery is sparse) and the EV
  // sensitivity is dominated by future news anyway. Inside 24h, market is
  // actively discovering the line.
  const MAX_LOOKAHEAD_MS = 24 * 60 * 60 * 1000;
  let legsTouched = 0;
  let legsRefreshed = 0;
  let ordersTouched = 0;

  for (const order of Object.values(orders)) {
    if (order.status !== 'confirmed') continue;
    if (isOrderStalePhantom(order)) continue;
    const primaryLegs = order.legs || [];
    const metaLegs = order.meta?.legs || [];
    const sourceLegs = primaryLegs.length ? primaryLegs : metaLegs;
    if (sourceLegs.length === 0) continue;
    let orderHadUpdate = false;
    for (let i = 0; i < sourceLegs.length; i++) {
      const leg = sourceLegs[i];
      const startMs = leg.startTime ? new Date(leg.startTime).getTime() : null;
      if (!startMs || isNaN(startMs)) continue;
      if (startMs <= now) continue; // in-progress; refreshLiveOdds owns this
      if (startMs - now > MAX_LOOKAHEAD_MS) continue;

      legsTouched++;

      // Resolve fields needed by getFairProb. Confirmed-parlay legs are
      // built from a few sources (line-manager registration, RFQ snapshot,
      // PX reconcile) so field names vary — fall back through each form.
      const sport = leg.oddsApiSport || leg.sport;
      const homeTeam = leg.homeTeam;
      const awayTeam = leg.awayTeam;
      const oddsApiMarket = leg.oddsApiMarket
        || _translateMarketTypeForOddsApi(leg.market || leg.marketType);
      const oddsApiSelection = leg.oddsApiSelection || leg.selection;
      const line = leg.line;
      if (!sport || !homeTeam || !awayTeam || !oddsApiMarket || !oddsApiSelection) {
        continue;
      }

      // Skip player props — getFairProb is game-line keyed; props have a
      // separate lookup path (oddsFeed.lookupTheOddsApiPlayerProp). Future
      // enhancement: extend this to props using the prop fair lookup.
      if (typeof oddsApiMarket === 'string' && /^player_/.test(oddsApiMarket)) {
        continue;
      }

      let fair = null;
      try {
        fair = oddsFeed.getFairProb(sport, homeTeam, awayTeam, oddsApiMarket, oddsApiSelection, line, leg.startTime);
      } catch (_) { fair = null; }
      if (fair != null && fair > 0 && fair < 1) {
        leg.currentFairProb = fair;
        leg.currentFairProbUpdatedAt = new Date().toISOString();
        // Mirror onto the OTHER lane (meta or legs) so client-side mergedLegs
        // sees the same value regardless of which source it reads.
        const otherLegs = sourceLegs === primaryLegs ? metaLegs : primaryLegs;
        if (otherLegs[i]) {
          otherLegs[i].currentFairProb = fair;
          otherLegs[i].currentFairProbUpdatedAt = leg.currentFairProbUpdatedAt;
        }
        legsRefreshed++;
        orderHadUpdate = true;
      }
    }
    if (orderHadUpdate) ordersTouched++;
  }

  // Rebuild exposure when any pre-game probs moved — the per-team and
  // per-game cap arithmetic uses legEffectiveProb, so a market move on a
  // pre-game leg should reflect in the cap utilization immediately.
  if (legsRefreshed > 0) {
    rebuildAllExposure();
  }
  return { legsTouched, legsRefreshed, ordersTouched, ranAt: new Date().toISOString() };
}

// Translate PX-style market types to the canonical odds-feed keys that
// getFairProb expects. Confirmed-parlay legs sometimes store the raw PX
// market name (moneyline / spread / total) rather than the odds-feed form
// (h2h / spreads / totals), depending on which code path stored them.
function _translateMarketTypeForOddsApi(m) {
  if (!m) return null;
  const s = String(m).toLowerCase();
  if (s === 'h2h' || s === 'spreads' || s === 'totals' || s === 'team_totals') return s;
  if (s === 'moneyline') return 'h2h';
  if (s === 'spread' || s === 'run_line' || s === 'puck_line') return 'spreads';
  if (s === 'total') return 'totals';
  if (s === 'team_total') return 'team_totals';
  // F5 / H1 / series variants — leave as-is for the lookup to try (mostly
  // these have their own dedicated lookup paths and shouldn't end up here).
  return s;
}

// ---------------------------------------------------------------------------
// SETTLEMENT DRIFT MONITOR — periodic PX vs local reconciliation that logs
// warnings on mismatch and exposes the most recent drift state via /drift-status.
// Runs independently of the settlement poll so it catches drift even when
// the poll is working correctly (e.g. a late WS event that contradicts
// an already-polled settlement).
// ---------------------------------------------------------------------------
const driftState = {
  lastCheckedAt: null,
  lastCheckDurationMs: null,
  lastError: null,
  pxSettledTotal: 0,
  matched: 0,
  mismatches: [],
  missingLocal: [],
  missingPx: [],
  history: [], // rolling log of drift events with parlayId + discovered-at timestamp
};

async function checkSettlementDrift(px) {
  const started = Date.now();
  try {
    // Reuse existing fetchOrders path — paginates to 1000 orders.
    const pxOrders = await px.fetchOrders(1000);
    const pxByParlayId = {};
    const pxByUuid = {};
    for (const o of pxOrders) {
      const pid = o.p_id || o.parlay_id;
      if (pid) pxByParlayId[pid] = o;
      if (o.order_uuid) pxByUuid[o.order_uuid] = o;
    }

    const mismatches = [];
    const missingLocal = [];
    const missingPx = [];
    let matched = 0;
    let pxSettledTotal = 0;

    // Scan PX-settled orders for mismatches and missing-local
    for (const pxOrder of pxOrders) {
      const pxStatus = pxOrder.settlement_status;
      if (!pxStatus || ['tbd', 'requested', 'none', ''].includes(pxStatus)) continue;
      pxSettledTotal++;
      const pid = pxOrder.p_id || pxOrder.parlay_id;
      const local = (pid && orders[pid]) || (pxOrder.order_uuid && ordersByUuid[pxOrder.order_uuid] ? orders[ordersByUuid[pxOrder.order_uuid]] : null);
      if (!local) {
        missingLocal.push({
          parlayId: pid,
          orderUuid: pxOrder.order_uuid,
          pxStatus,
          pxProfit: pxOrder.profit != null ? Number(pxOrder.profit) : null,
          pxStake: pxOrder.stake != null ? Number(pxOrder.stake) : null,
        });
        continue;
      }
      const localStatus = local.status && local.status.startsWith('settled_')
        ? local.status.substring('settled_'.length)
        : local.status;
      const pxProfit = pxOrder.profit != null ? Number(pxOrder.profit) : null;
      const pxStake = pxOrder.stake != null ? Number(pxOrder.stake) : null;
      const statusMismatch = pxStatus !== localStatus;
      const pnlMismatch = pxProfit != null && local.pnl != null && Math.abs(pxProfit - local.pnl) > 0.01;
      const stakeMismatch = pxStake != null && local.confirmedStake != null && Math.abs(pxStake - local.confirmedStake) > 0.01;
      if (statusMismatch || pnlMismatch || stakeMismatch) {
        mismatches.push({
          parlayId: pid,
          orderUuid: pxOrder.order_uuid,
          status: statusMismatch ? { px: pxStatus, local: localStatus } : undefined,
          pnl: pnlMismatch ? { px: pxProfit, local: local.pnl } : undefined,
          stake: stakeMismatch ? { px: pxStake, local: local.confirmedStake } : undefined,
        });
      } else {
        matched++;
      }
    }

    // Scan locally-settled orders that PX doesn't see
    for (const local of Object.values(orders)) {
      if (!local.status || !local.status.startsWith('settled_')) continue;
      const pxMatch = (local.parlayId && pxByParlayId[local.parlayId])
        || (local.orderUuid && pxByUuid[local.orderUuid]);
      if (!pxMatch) {
        missingPx.push({
          parlayId: local.parlayId,
          orderUuid: local.orderUuid,
          localStatus: local.status.substring('settled_'.length),
          localPnl: local.pnl,
        });
      }
    }

    const anyDrift = mismatches.length + missingLocal.length + missingPx.length;

    // Log only when drift is detected (don't spam green checks)
    if (anyDrift > 0) {
      log.warn('Drift', `PX vs local: ${mismatches.length} mismatches, ${missingLocal.length} missing-local, ${missingPx.length} missing-px (matched: ${matched}/${pxSettledTotal})`);
      // Log up to 3 samples per bucket for diagnostic clarity
      for (const m of mismatches.slice(0, 3)) {
        log.warn('Drift', `  mismatch ${m.parlayId}: ${JSON.stringify({ status: m.status, pnl: m.pnl, stake: m.stake })}`);
      }
      for (const m of missingLocal.slice(0, 3)) {
        log.warn('Drift', `  missing-local ${m.parlayId}: px=${m.pxStatus} profit=${m.pxProfit}`);
      }
      for (const m of missingPx.slice(0, 3)) {
        log.warn('Drift', `  missing-px ${m.parlayId}: local=${m.localStatus} pnl=${m.localPnl}`);
      }
      // Record novel drift events in history for UI visibility
      const seen = new Set((driftState.history || []).map(h => h.key));
      for (const m of mismatches) {
        const key = 'mm:' + m.parlayId;
        if (!seen.has(key)) {
          driftState.history.push({
            key,
            type: 'mismatch',
            parlayId: m.parlayId,
            detail: m,
            detectedAt: new Date().toISOString(),
          });
        }
      }
      for (const m of missingLocal) {
        const key = 'ml:' + m.parlayId;
        if (!seen.has(key)) {
          driftState.history.push({ key, type: 'missing_local', parlayId: m.parlayId, detail: m, detectedAt: new Date().toISOString() });
        }
      }
      for (const m of missingPx) {
        const key = 'mp:' + m.parlayId;
        if (!seen.has(key)) {
          driftState.history.push({ key, type: 'missing_px', parlayId: m.parlayId, detail: m, detectedAt: new Date().toISOString() });
        }
      }
      // Cap history at 200 entries (drop oldest)
      if (driftState.history.length > 200) {
        driftState.history = driftState.history.slice(-200);
      }
    } else {
      log.debug('Drift', `PX vs local clean (${matched}/${pxSettledTotal} matched)`);
    }

    driftState.lastCheckedAt = new Date().toISOString();
    driftState.lastCheckDurationMs = Date.now() - started;
    driftState.lastError = null;
    driftState.pxSettledTotal = pxSettledTotal;
    driftState.matched = matched;
    driftState.mismatches = mismatches;
    driftState.missingLocal = missingLocal;
    driftState.missingPx = missingPx;

    return {
      pxSettledTotal,
      matched,
      mismatches: mismatches.length,
      missingLocal: missingLocal.length,
      missingPx: missingPx.length,
      totalDrift: anyDrift,
    };
  } catch (err) {
    driftState.lastError = err.message;
    driftState.lastCheckedAt = new Date().toISOString();
    driftState.lastCheckDurationMs = Date.now() - started;
    log.warn('Drift', `Drift check failed: ${err.message}`);
    return { error: err.message };
  }
}

function getDriftState() {
  return {
    ...driftState,
    // Summarize counts at the top level for quick dashboard read
    mismatchCount: driftState.mismatches?.length || 0,
    missingLocalCount: driftState.missingLocal?.length || 0,
    missingPxCount: driftState.missingPx?.length || 0,
  };
}

/**
 * A PX order that is OUR fill: PX's SP-orders endpoint lists only orders where
 * we were the SP, and one that finalized/settled with a confirmed stake is a
 * fill we hold. (Rejected/failed rows — our offer, no fill — carry no stake.)
 */
function _isPxFill(po) {
  if (!po) return false;
  const st = String(po.status || '').toLowerCase();
  return (st === 'finalized' || st === 'settled') && Number(po.confirmed_stake) > 0;
}

/**
 * Should a PX order with no in-memory record be imported? Yes when Supabase has
 * its row, and ALSO when the read CONFIRMED there is no row but PX shows it as
 * our fill. Until 2026-10-04 the second case was skipped as "never quoted by
 * us" — but every row in PX's SP-orders list is ours, and a fill whose save was
 * lost (spooled while Supabase was overloaded, then dropped by a restart) was
 * then invisible to P&L and exposure for good: 44 fills / -$2,510 on 10/2–10/4.
 * An id whose read FAILED is not in `checked` and is never imported, so a DB
 * outage cannot turn into skeleton rows saved over real ones.
 */
function _shouldImportPxOrder(pxOrder, pid, dbFallback, dbChecked) {
  if (dbFallback[pid]) return true;
  return !!(dbChecked && dbChecked.has(pid) && _isPxFill(pxOrder));
}

async function pollOrderSettlements(px) {
  const confirmed = Object.values(orders).filter(o => o.status === 'confirmed' && o.orderUuid);
  if (confirmed.length === 0) {
    log.debug('Poll', 'No confirmed orders to check');
    return { checked: 0, settled: 0 };
  }

  log.info('Poll', `Checking ${confirmed.length} confirmed orders for settlement...`);

  try {
    // Fetch all our orders from PX (high limit to catch older settlements)
    const pxOrders = await px.fetchOrders(500);
    let settled = 0;

    // Pre-fetch orders from Supabase so reconstructed orders preserve pricing data
    const dbFallback = {};
    let dbChecked = new Set();
    const pollLineCache = {};
    try {
      const missingIds = [];
      for (const pxOrder of pxOrders) {
        const pid = pxOrder.p_id || pxOrder.parlay_id;
        if (!pid) continue;
        const existing = orders[pid] || (pxOrder.order_uuid && ordersByUuid[pxOrder.order_uuid] ? orders[ordersByUuid[pxOrder.order_uuid]] : null);
        if (!existing) missingIds.push(pid);
      }
      if (missingIds.length > 0) {
        const { rows: dbRows, checked } = await db.loadOrdersByParlayIdsChecked(missingIds);
        Object.assign(dbFallback, dbRows);
        dbChecked = checked;
        log.info('Poll', `Pre-fetched ${Object.keys(dbRows).length}/${missingIds.length} orders from Supabase for pricing preservation`);
        // Labels for fills with NO row (their games may have left the live index).
        const lids = new Set();
        const lineManager = require('./line-manager');
        for (const pxOrder of pxOrders) {
          const pid = pxOrder.p_id || pxOrder.parlay_id;
          if (!pid || dbFallback[pid] || !dbChecked.has(pid) || !_isPxFill(pxOrder)) continue;
          for (const l of pxOrder.legs || []) if (l.line_id && !lineManager.lookupLine(l.line_id)) lids.add(l.line_id);
        }
        if (lids.size) Object.assign(pollLineCache, await db.loadLineCacheBulk([...lids]));
      }
    } catch (err) {
      log.warn('Poll', `Supabase pricing pre-fetch failed: ${err.message}`);
    }

    for (const pxOrder of pxOrders) {
      const uuid = pxOrder.order_uuid;
      if (!uuid) continue;

      // Try UUID index first, then fallback to parlay_id match
      let parlayId = ordersByUuid[uuid];
      let order = parlayId ? orders[parlayId] : null;

      // Fallback: match by parlay_id. PX uses `p_id` as the canonical field name.
      const pxParlayId = pxOrder.p_id || pxOrder.parlay_id;
      if (!order && pxParlayId && orders[pxParlayId]) {
        order = orders[pxParlayId];
        parlayId = pxParlayId;
        // Backfill the UUID so future lookups work
        order.orderUuid = uuid;
        ordersByUuid[uuid] = parlayId;
        log.info('Poll', `Backfilled UUID for parlay ${parlayId}: ${uuid}`);
        db.saveOrder(order).catch(() => {});
      }

      // If still no match: reconstruct the order from PX data so P&L is captured.
      // This handles cases where we missed the confirmation WS event entirely
      // (e.g., service was down) but PX knows about the settled order.
      // Import when Supabase has the row, or when the read CONFIRMED there is
      // none but PX shows it as our fill (see _shouldImportPxOrder). A rejected
      // /failed offer, or an id whose DB read failed, is skipped.
      if (!order && pxParlayId) {
        const dbOrder = dbFallback[pxParlayId];
        if (!_shouldImportPxOrder(pxOrder, pxParlayId, dbFallback, dbChecked)) {
          log.debug('Poll', `Skipping PX order ${pxParlayId} — no Supabase record and not a confirmed fill (or DB unread)`);
          continue;
        }
        const settlementStatus = pxOrder.settlement_status;
        if ((settlementStatus && !['tbd','requested'].includes(settlementStatus)) || (!dbOrder && _isPxFill(pxOrder))) {
          if (!dbOrder) log.warn('Poll', `Importing PX fill ${pxParlayId} (uuid=${uuid}) with NO Supabase record — its save was lost; rebuilding from PX`);
          else log.info('Poll', `Reconstructing missing settled order ${pxParlayId} (uuid=${uuid})`);
          // Enrich legs from lineManager where possible
          const lineManager = require('./line-manager');
          const enrichedLegs = (pxOrder.legs || []).map(l => {
            const info = lineManager.lookupLine(l.line_id) || pollLineCache[l.line_id] || null;
            const eventName = l.sport_event_id ? lineManager.getEventName(l.sport_event_id) : null;
            let team = info?.teamName || '?';
            // If we only have the event name, use that as team context for totals/spreads
            if (!info && eventName) team = eventName;
            // Totals display prefix (over/under) when we know the market type
            if (info?.marketType === 'total' && info?.homeTeam && info?.awayTeam) {
              team = `${team} (${info.awayTeam} @ ${info.homeTeam})`;
            }
            return {
              lineId: l.line_id,
              sport: info?.sport || 'unknown',
              team,
              teamName: info?.teamName || team,
              market: info?.marketType || null,
              marketType: info?.marketType || null,
              line: l.line,
              selection: info?.selection || null,
              homeTeam: info?.homeTeam || null,
              awayTeam: info?.awayTeam || null,
              pxEventId: l.sport_event_id,
              pxEventName: eventName || null,
              startTime: info?.startTime || null,
              settlementStatus: l.settlement_status,
              settlement_status: l.settlement_status,
            };
          });
          const dbOrder = dbFallback[pxParlayId];
          const pxOdds = pxOrder.confirmed_odds != null ? Number(pxOrder.confirmed_odds) : null;
          const pxStake = pxOrder.confirmed_stake != null ? Number(pxOrder.confirmed_stake) : null;

          // Prefer DB legs when they have richer data (same logic as fullPxReconcile)
          const dbLegs = dbOrder?.legs;
          const dbLegsRicher = Array.isArray(dbLegs) && dbLegs.length > 0
            && dbLegs.some(l => l.fairProb != null || l.market != null || (l.sport && l.sport !== 'unknown'));
          let mergedLegs;
          if (dbLegsRicher) {
            mergedLegs = dbLegs.map(dbLeg => {
              const pxLeg = enrichedLegs.find(el => el.lineId === dbLeg.lineId);
              if (pxLeg) {
                return {
                  ...dbLeg,
                  settlementStatus: pxLeg.settlementStatus || dbLeg.settlementStatus,
                  settlement_status: pxLeg.settlement_status || dbLeg.settlement_status,
                  inferredResult: pxLeg.inferredResult || dbLeg.inferredResult,
                };
              }
              return dbLeg;
            });
          } else {
            mergedLegs = enrichedLegs;
          }

          order = {
            parlayId: pxParlayId,
            status: dbOrder?.status || 'confirmed', // will be set to settled_* below by recordSettlement
            legs: mergedLegs,
            offeredOdds: dbOrder?.offeredOdds ?? (pxOdds != null ? -pxOdds : null),
            fairParlayProb: dbOrder?.fairParlayProb ?? null,
            maxRisk: dbOrder?.maxRisk ?? null,
            vig: dbOrder?.vig ?? null,
            confirmedOdds: dbOrder?.confirmedOdds ?? pxOdds,
            confirmedStake: dbOrder?.confirmedStake ?? pxStake,
            orderUuid: dbOrder?.orderUuid || uuid,
            quotedAt: dbOrder?.quotedAt || null,
            confirmedAt: dbOrder?.confirmedAt || new Date((pxOrder.updated_at || 0) * 1000).toISOString(),
            settledAt: dbOrder?.settledAt || null,
            pnl: dbOrder?.pnl ?? null,
            settlementResult: dbOrder?.settlementResult || null,
            meta: dbOrder?.meta && Object.keys(dbOrder.meta).length > 1
              ? { ...dbOrder.meta, legs: mergedLegs }
              : { reconstructed: true, ...(dbOrder ? {} : { noDbRecord: true }), legs: mergedLegs },
          };
          orders[pxParlayId] = order;
          ordersByUuid[uuid] = pxParlayId;
          parlayId = pxParlayId;
          // Persist to DB
          db.saveOrder(order).catch(err => log.error('DB', `saveOrder(reconstructed) failed: ${err.message}`));
        }
      }

      if (!order) continue;
      // If already settled with matching status, still check if PX's profit
      // field disagrees with our stored pnl — this catches push-reduced
      // parlays where our derivation produced the wrong magnitude.
      if (order.status === `settled_${pxOrder.settlement_status}`) {
        const pxProfit = pxOrder.profit != null ? Number(pxOrder.profit) : null;
        if (pxProfit != null && order.pnl != null && Math.abs(pxProfit - order.pnl) > 0.01) {
          log.info('Poll', `Fixing stale pnl for ${order.parlayId}: was ${order.pnl}, PX profit ${pxProfit}`);
          stats.runningPnL -= order.pnl;
          order.pnl = pxProfit;
          order.pxProfit = pxProfit;
          if (order.meta) delete order.meta.pnlSource; // PX's number supersedes any estimate
          stats.runningPnL += pxProfit;
          db.saveOrder(order).catch(() => {});
        } else if (pxProfit != null && pxProfit !== 0 && order.meta && order.meta.pnlSource) {
          // PX confirmed our estimate to the cent: the P&L is now PX's own
          // number, so the estimate label must go (review 2026-09-27).
          delete order.meta.pnlSource;
          order.pxProfit = pxProfit;
          db.saveOrder(order).catch(() => {});
        }
        // LATE LEG RESULTS on an already-settled order (2026-10-21 review): a parlay
        // settled early on a lost leg keeps 'tbd' legs; when PX later voids one,
        // apply it so the void-adjusted fair updates. Only legs whose status
        // CHANGED are applied, and the order is saved only when that moved the
        // void-adjusted fair — never every poll.
        try {
          const _stored = new Map();
          for (const l of (order.meta && order.meta.legs) || order.legs || []) _stored.set(l.lineId || l.line_id, l.settlementStatus || l.settlement_status || null);
          const _beforeVA = order.meta ? order.meta.voidAdjustedFairProb : order.voidAdjustedFairProb;
          let _applied = 0;
          for (const pl of pxOrder.legs || []) {
            const lid = pl.line_id || pl.lineId, st = pl.settlement_status || pl.status;
            if (!lid || !st || st === 'tbd' || !_stored.has(lid) || _stored.get(lid) === st) continue;
            recordLegSettlement(uuid, pl, { persist: false });
            _applied++;
          }
          const _afterVA = order.meta ? order.meta.voidAdjustedFairProb : order.voidAdjustedFairProb;
          if (_applied && _afterVA !== _beforeVA) db.saveOrder(order).catch(() => {});
        } catch (err) {
          log.debug('Poll', `late leg results for ${order.parlayId}: ${err.message}`);
        }
        continue;
      }

      const settlementStatus = pxOrder.settlement_status;
      if (!settlementStatus || settlementStatus === 'tbd' || settlementStatus === 'requested') continue;

      // If order was somehow reverted to non-settled status, fix it
      // by temporarily clearing the settled status so recordSettlement will run.
      // Enriched log captures the exact mismatch (stored vs expected) plus
      // whether this is a reconstructed order, so recurring hits can be
      // traced to a specific root cause (casing drift, parlayId mismatch,
      // restart-induced reconstruction, etc.) via Railway logs.
      if (order.status && order.status.startsWith('settled_')) {
        const expected = `settled_${settlementStatus}`;
        const reconstructed = !!(order.meta && order.meta.reconstructed);
        log.warn('Orders', `Fixing stale settlement for ${order.parlayId} uuid=${uuid}: stored=${order.status} expected=${expected} pxRaw=${JSON.stringify(settlementStatus)} reconstructed=${reconstructed} prevSettledAt=${order.settledAt || 'null'} prevPnl=${order.pnl}`);
        // Reverse the old P&L before re-settling
        if (order.pnl != null) stats.runningPnL -= order.pnl;
        if (order.pnl > 0) stats.totalWins--;
        else if (order.pnl < 0) stats.totalLosses--;
        stats.totalSettlements--;
        order.status = 'confirmed';
        order.pnl = null;
      }

      // Backfill stake/odds from PX if missing (critical for recovering lost settlements)
      if (!order.confirmedStake && pxOrder.stake != null) order.confirmedStake = Number(pxOrder.stake);
      if (!order.confirmedOdds && pxOrder.odds != null) order.confirmedOdds = Number(pxOrder.odds);
      if (!order.confirmedStake && pxOrder.confirmed_stake != null) order.confirmedStake = Number(pxOrder.confirmed_stake);
      if (!order.confirmedOdds && pxOrder.confirmed_odds != null) order.confirmedOdds = Number(pxOrder.confirmed_odds);

      // Reject bogus settlements where any leg hasn't finished. This matters
      // only for SP LOST (bettor's parlay hit) — SP can't legitimately lose
      // a parlay until every leg has played. For SP WON (bettor's parlay
      // busted), PX can settle early as soon as ANY leg losses — the parlay
      // is dead and PX's early settlement is correct. Verify via PX leg-level
      // settlement data: if the SP-won order contains at least one lost leg
      // per PX, accept the settlement immediately.
      if (settlementStatus === 'lost') {
        // Trust PX's leg-level settlement first. If every PX leg has a
        // terminal settlement_status (won/lost/push/void), the parlay
        // is genuinely resolved and our 4-hour start-time heuristic
        // should not veto it. The heuristic only exists to guard
        // against the historical case where PX returned 'lost' before
        // the game actually finished — which cannot be true when PX's
        // own leg resolutions are complete.
        const terminalLegStatuses = new Set(['won', 'lost', 'push', 'void']);
        const pxLegs = Array.isArray(pxOrder.legs) ? pxOrder.legs : [];
        const allPxLegsTerminal = pxLegs.length > 0 &&
          pxLegs.every(l => terminalLegStatuses.has(l.settlement_status));
        if (!allPxLegsTerminal) {
          const orderLegs = order.legs || order.meta?.legs || [];
          const now = Date.now();
          const anyUnfinished = orderLegs.some(l => {
            const st = l.startTime || l.start_time;
            if (!st) return false;
            const startMs = new Date(st).getTime();
            if (startMs > now) return true;
            if ((now - startMs) < 4 * 3600 * 1000) return true;
            return false;
          });
          if (anyUnfinished) {
            log.warn('Poll', `Skipping bogus lost settlement for ${order.parlayId}: leg(s) not yet finished and PX legs incomplete`);
            continue;
          }
        }
      } else if (settlementStatus === 'won') {
        // For 'won', only accept if PX has at least one leg marked lost.
        // If no PX leg is marked lost but we'd still have an unfinished leg,
        // something is off — skip to avoid recording a fake win.
        const pxHasLostLeg = (pxOrder.legs || []).some(l => l.settlement_status === 'lost');
        if (!pxHasLostLeg) {
          const orderLegs = order.legs || order.meta?.legs || [];
          const now = Date.now();
          const anyUnfinished = orderLegs.some(l => {
            const st = l.startTime || l.start_time;
            if (!st) return false;
            const startMs = new Date(st).getTime();
            if (startMs > now) return true;
            if ((now - startMs) < 4 * 3600 * 1000) return true;
            return false;
          });
          if (anyUnfinished) {
            log.warn('Poll', `Skipping suspicious won settlement for ${order.parlayId}: no PX lost leg + unfinished game`);
            continue;
          }
        }
      }

      // Update per-leg settlement from PX response BEFORE settling (was after):
      // recordSettlement reads the leg statuses to stamp PX's grading basis
      // and, when PX sends no profit, to size a void-reduced payout.
      if (pxOrder.legs && Array.isArray(pxOrder.legs)) {
        for (const pxLeg of pxOrder.legs) {
          if (pxLeg.line_id && pxLeg.settlement_status) {
            recordLegSettlement(uuid, pxLeg, { persist: false });
          }
        }
      }

      // PX REST API settlement_status is SP-perspective — use directly.
      // Pass trusted:true because we already validated the settlement via
      // pxOrder.legs above; recordSettlement should not re-apply its own
      // defensive 4-hour startTime recheck.
      const settledOrder = recordSettlement(uuid, settlementStatus, pxOrder.profit || 0, { trusted: true });
      _persistIfNotSettled(settledOrder || orders[ordersByUuid[uuid]]);
      settled++;
    }

    log.info('Poll', `Settlement poll: checked ${pxOrders.length} PX orders, settled ${settled}`);
    return { checked: pxOrders.length, settled };
  } catch (err) {
    log.error('Poll', `Settlement poll failed: ${err.message}`);
    return { checked: 0, settled: 0, error: err.message };
  }
}

/**
 * Check game results for all active positions and infer leg outcomes.
 * Uses The Odds API scores endpoint to detect wins/losses before PX settles.
 * Sets leg.inferredResult = 'won' | 'lost' on each resolved leg.
 */

/**
 * Find and revert any settled orders where NO leg could possibly have resolved.
 *
 * CRITICAL: previous version used legs.some(unfinished) which destroyed
 * legitimate early settlements (e.g. 3-leg parlay where leg 1 busted bettor-
 * side, making SP winner before legs 2 and 3 play out). That bug has been
 * running every 2 minutes in a background loop, accumulating drift against
 * PX REST ground truth. Observed impact: our in-memory P&L was off from
 * PX by ~$4,700 with 151 settled parlays missing.
 *
 * Fixed: only revert when EVERY leg is still unfinished (future or within
 * 4h of start). If any leg has had time to resolve, the parlay could
 * legitimately have settled via early-win logic.
 */
function revertBogusSettlements() {
  const now = Date.now();
  let reverted = 0;
  for (const o of Object.values(orders)) {
    if (!o.status || !o.status.startsWith('settled_')) continue;
    const legs = o.legs || o.meta?.legs || [];
    if (legs.length === 0) continue;
    const allUnfinished = legs.every(l => {
      const st = l.startTime || l.start_time;
      if (!st) return false; // unknown start time — don't vote unfinished
      const startMs = new Date(st).getTime();
      if (startMs > now) return true; // future — hasn't started
      if ((now - startMs) < 4 * 3600 * 1000) return true; // started < 4h ago — likely in progress
      return false;
    });
    if (allUnfinished) {
      log.warn('Orders', `Reverting bogus settlement: ${o.parlayId} (was ${o.status}, pnl=${o.pnl}) — ALL legs still unfinished`);
      // Reverse stats
      if (o.pnl != null) stats.runningPnL -= o.pnl;
      if (o.pnl > 0) stats.totalWins--;
      else if (o.pnl < 0) stats.totalLosses--;
      stats.totalSettlements--;
      // Revert to confirmed
      o.status = 'confirmed';
      o.settlementResult = null;
      o.pnl = null;
      o.settledAt = null;
      stats.totalConfirmations++;
      addExposure(o);
      db.saveOrder(o).catch(() => {});
      reverted++;
    }
  }
  if (reverted > 0) log.info('Orders', `Reverted ${reverted} bogus settlements`);
  return { reverted };
}

/**
 * Reconcile settled orders: if leg-level data (inferredResult / settlementStatus)
 * derives a DIFFERENT SP result than what's stored, correct it.
 * This catches cases where PX settlement was wrong or score detection updated legs
 * after the initial settlement was recorded.
 */
function reconcileSettlements() {
  let corrected = 0;
  for (const o of Object.values(orders)) {
    if (!o.status || !o.status.startsWith('settled_')) continue;

    // Collect leg statuses. PX settlementStatus is authoritative — check it in
    // EVERY source before falling back to inferredResult in any source.
    // Previously we broke on the first source that had ANY status, which meant
    // if meta.legs had only inferredResult and o.legs had settlementStatus from
    // a late WS event, we'd use the stale inferredResult and skip the correction.
    const legSources = [o.legs, o.meta?.legs].filter(Boolean);
    const legStatuses = [];
    const primaryLegs = legSources.reduce((a, b) => (a || []).length >= (b || []).length ? a : b, []) || [];
    for (let li = 0; li < primaryLegs.length; li++) {
      let st = null;
      const pLeg = primaryLegs[li];
      const pTeam = pLeg?.team || pLeg?.teamName;
      const pLineId = pLeg?.lineId || pLeg?.line_id;

      // Helper: find the matching leg in a source by index first, then lineId, then team
      const findMatching = (src) => {
        const byIdx = src[li];
        if (byIdx && ((byIdx.lineId || byIdx.line_id) === pLineId || (byIdx.team || byIdx.teamName) === pTeam)) return byIdx;
        if (pLineId) {
          const byLineId = src.find(l => (l.lineId || l.line_id) === pLineId);
          if (byLineId) return byLineId;
        }
        if (pTeam) {
          const byTeam = src.find(l => (l.team || l.teamName) === pTeam);
          if (byTeam) return byTeam;
        }
        return byIdx;
      };

      // Pass 1: prefer PX settlementStatus from ANY source
      for (const src of legSources) {
        const l = findMatching(src);
        if (l?.settlementStatus || l?.settlement_status) {
          st = l.settlementStatus || l.settlement_status;
          break;
        }
      }
      // Pass 2: fall back to our scraped inferredResult only if no PX status anywhere
      if (!st) {
        for (const src of legSources) {
          const l = findMatching(src);
          if (l?.inferredResult) { st = l.inferredResult; break; }
        }
      }
      if (st) legStatuses.push(st);
    }
    if (legStatuses.length === 0) continue; // no leg data to reconcile against
    // A void leg + a same-game group: PX voids the whole parlay even when a leg
    // lost (parlay-settlement.expectedPxSettlement, measured 20/20). PX's own
    // parlay result is the cash; never derive over it here (2026-10-07: this
    // path re-booked 20 PX pushes as SP wins every ~5 min, fighting the poll).
    if (parlaySettlement.hasSameGameGroup(primaryLegs)
        && legStatuses.some(s => /push|void|cancel|refund/i.test(String(s)))) continue;

    // Derive correct SP result from legs (bettor-perspective leg data).
    // Only derive when the leg pattern is unambiguous. Won+push mixed parlays
    // are NOT inconsistent (as this comment used to say) — PX voids the whole
    // parlay ('push', $0) when it contains a same-game group and pays reduced
    // odds ('lost', smaller loss) otherwise; see services/parlay-settlement.js.
    // They are still left to pollOrderSettlements: the reduced-odds amount is
    // PX's number, and a leg-derived -stake here would overwrite it.
    //   - Any leg LOST → bettor's parlay busted → SP WON (always, even
    //     with other legs missing status — one loss is enough to kill)
    //   - ALL legs have status AND all WON (no pushes) → bettor hit
    //     everything → SP LOST
    //   - ALL legs have status AND all PUSHED → stake refunded → PUSH
    //   - Otherwise → don't derive. Critically: if any leg's status is
    //     MISSING we cannot assume it won just because the known legs
    //     won. Observed bug: a 4-leg parlay where the Royals +1.5 leg's
    //     status was missing while the other 3 were 'won' triggered a
    //     false "allWon → SP lost" derivation, overriding PX's correct
    //     SP-won settlement (pxProfit=+\$200) with pnl=-\$896.
    const anyLegLost = legStatuses.some(s => s === 'lost');
    const haveAllLegStatuses = legStatuses.length === primaryLegs.length;
    const allWon = haveAllLegStatuses
      && legStatuses.length > 0
      && legStatuses.every(s => s === 'won');
    const allPushed = haveAllLegStatuses
      && legStatuses.length > 0
      && legStatuses.every(s => s === 'push' || s === 'void');
    let derivedResult;
    if (anyLegLost) {
      derivedResult = 'won';
    } else if (allWon) {
      derivedResult = 'lost';
    } else if (allPushed) {
      derivedResult = 'push';
    } else {
      continue; // incomplete coverage OR mixed won+push — let PX poll decide
    }

    const storedResult = o.settlementResult || o.status.replace('settled_', '');
    if (derivedResult === storedResult) continue; // already correct

    log.warn('Reconcile', `Correcting settlement for ${o.parlayId}: was ${storedResult}, derived ${derivedResult} from ${legStatuses.length} legs`);

    // Reverse old stats
    if (o.pnl != null) stats.runningPnL -= o.pnl;
    if (o.pnl > 0) stats.totalWins--;
    else if (o.pnl < 0) stats.totalLosses--;

    // Apply corrected result
    o.status = `settled_${derivedResult}`;
    o.settlementResult = derivedResult;
    if (o.meta) delete o.meta.pnlSource; // this path rewrites pnl without recordSettlement
    const bettorWager = americanOddsToProfit(o.confirmedOdds, o.confirmedStake);
    if (derivedResult === 'won') {
      o.pnl = bettorWager;
    } else if (derivedResult === 'lost') {
      o.pnl = -(o.confirmedStake || 0);
    } else {
      o.pnl = 0;
    }

    // Update stats
    stats.runningPnL += o.pnl;
    if (o.pnl > 0) stats.totalWins++;
    else if (o.pnl < 0) stats.totalLosses++;

    db.saveOrder(o).catch(() => {});
    corrected++;
  }
  if (corrected > 0) log.info('Reconcile', `Corrected ${corrected} settlements from leg data`);
  return { corrected };
}

async function checkLegResults() {
  const oddsFeed = require('./odds-feed');
  // Check both confirmed and settled orders — settled may have legs without inferredResult
  const toCheck = Object.values(orders).filter(o => o.status === 'confirmed' || o.status?.startsWith('settled_'));
  if (toCheck.length === 0) return { checked: 0, resolved: 0 };
  const confirmed = toCheck;

  // Collect unique sports that have active legs
  const activeSports = new Set();
  for (const o of confirmed) {
    const legs = o.meta?.legs || o.legs || [];
    for (const l of legs) {
      if (l.sport && !l.inferredResult) activeSports.add(l.sport);
    }
  }

  // Pre-fetch scores for all active sports
  for (const sport of activeSports) {
    await oddsFeed.fetchScores(sport);
  }

  let checked = 0, resolved = 0;

  // Settled orders whose every leg already carries a result and whose
  // last leg started >36h ago are final: re-grading them every 30s burned
  // the event loop (2026-10-10: hundreds of 'Leg resolved' lines per pass,
  // px-rfq /health at up to 8s). Only recent settled orders are re-checked.
  const FINAL_MS = Number(process.env.RESULTS_FINAL_AFTER_MS || 36 * 3600 * 1000);
  const _nowMs = Date.now();
  let _iter = 0;
  for (const o of confirmed) {
    if (++_iter % 50 === 0) await new Promise(r => setImmediate(r));
    const legs = o.meta?.legs || o.legs || [];
    if (o.status !== 'confirmed' && legs.length && legs.every(l => {
      if (!l.inferredResult && !l.settlementStatus && !l.settlement_status) return false;
      const st = l.startTime || l.start_time; const ms = st ? new Date(st).getTime() : 0;
      return ms > 0 && (_nowMs - ms) > FINAL_MS;
    })) continue;
    for (const l of legs) {
      // Skip legs that have been manually overridden by an operator —
      // /admin/override-leg-result sets manuallyOverridden=true. Use case:
      // a leg whose score lookup keeps flipping it to the wrong value
      // (e.g. when the team-pair substring match latches onto a
      // different game and the upstream sources can't be reliably
      // disambiguated). Manual override pins the value until explicitly
      // cleared.
      if (l.manuallyOverridden) continue;

      // Re-validation strategy:
      //  1. If the game started <4h ago and inferredResult is set, clear it
      //     and recompute — protects against yesterday's value lingering
      //     when same-team teams play back-to-back days.
      //  2. Otherwise keep the existing value, BUT still run the fresh
      //     lookup. If the new score-based result definitively
      //     contradicts the stored inferredResult, override + log. This
      //     heals legs set wrong by an older buggy lookup (the ESPN
      //     time-disambiguation fix in commit 3448105 — pre-fix, a 5/2
      //     leg could be overwritten with 5/3's result for the same
      //     team-pair).
      //  3. If no existing inferredResult, run the lookup as usual.
      if (l.inferredResult) {
        const st = l.startTime || l.start_time;
        if (st) {
          const startMs = new Date(st).getTime();
          const now = Date.now();
          if (startMs > 0 && (now - startMs) < 4 * 3600 * 1000) {
            log.debug('Results', `Clearing stale inferredResult for ${l.team} (game started ${Math.round((now-startMs)/60000)}min ago)`);
            l.inferredResult = null;
          }
        }
      }
      // FUTURE-GAME GUARD — refuse to resolve a leg whose game hasn't started.
      // Cross-day team-pair contamination: oddsFeed.getGameResult / espn-scores
      // return yesterday's completed game when called with today's team-pair if
      // time-disambiguation falls through (e.g. cache keyed on team-pair only).
      // That writes yesterday's result onto today's future leg, which then
      // trips the dashboard's posDead → "Won - Awaiting Settle" path even
      // though no leg has actually played. Verified on parlay 019e02bf-…
      // 2026-05-07: 3 of 4 future-game legs had stale inferredResult from
      // matching same-team-pair games one day prior. Make this structurally
      // impossible by skipping result resolution entirely for any leg whose
      // startTime is still in the future.
      const _legStartMs = (l.startTime || l.start_time) ? new Date(l.startTime || l.start_time).getTime() : 0;
      if (_legStartMs > 0 && _legStartMs > Date.now()) {
        // Also clear any previously-stamped inferredResult on this leg —
        // it's necessarily contaminated since the game hasn't started.
        if (l.inferredResult) {
          log.warn('Results', `Clearing future-game inferredResult contamination on ${l.team} ${l.market || l.marketType} (startTime=${l.startTime}, was=${l.inferredResult})`);
          l.inferredResult = null;
          if (o.legs) {
            const matchingLeg = o.legs.find(ol => ol.lineId === l.lineId
              || ((ol.team || ol.teamName) === (l.team || l.teamName)
                  && (ol.market || ol.marketType) === (l.market || l.marketType)));
            if (matchingLeg) matchingLeg.inferredResult = null;
          }
        }
        continue;
      }
      if (!l.sport || !l.homeTeam || !l.awayTeam) continue;

      const market = l.market || l.marketType;
      const selection = l.selection || l.oddsApiSelection;

      // First-5-Innings (F5) branch: needs per-inning runs from ESPN's
      // linescore, not full-game score. Resolves as soon as both teams
      // have batted 5+ times — usually 30-45 min after first pitch.
      // Bypasses the full-game getGameResult call below since it would
      // skip out on `!result.completed` for games still in progress.
      if (market === 'first_5_innings_moneyline'
          || market === 'first_5_innings_run_line'
          || market === 'first_5_innings_total') {
        let f5 = null;
        try {
          const espnScores = require('./espn-scores');
          if (typeof espnScores.getEspnF5Result === 'function') {
            f5 = espnScores.getEspnF5Result(l.sport, l.homeTeam, l.awayTeam, l.startTime);
          }
        } catch (_) { /* espn-scores unavailable — leg stays unresolved */ }
        if (!f5 || !f5.completed) continue;
        if (f5.homeRunsThru5 == null || f5.awayRunsThru5 == null) continue;
        checked++;
        let freshResult = null;
        if (market === 'first_5_innings_moneyline') {
          // F5 ML — push on tie (most books offer a 3-way market with
          // draw refundable; PX's 2-way DNB typically pushes the leg).
          if (f5.winner === 'home' || f5.winner === 'away') {
            if (selection === 'home') freshResult = f5.winner === 'home' ? 'won' : 'lost';
            else if (selection === 'away') freshResult = f5.winner === 'away' ? 'won' : 'lost';
          } else if (f5.winner === 'tie') {
            freshResult = 'push';
          }
        } else if (market === 'first_5_innings_run_line') {
          const line = l.line != null ? Number(l.line) : null;
          if (line != null) {
            // Same fix as full-game spread branch — Math.abs(line) flipped
            // sign on away-favorite F5 run lines. Unified to symmetric
            // `selection_margin + line` form below.
            const selectionMargin = selection === 'home'
              ? (f5.homeRunsThru5 - f5.awayRunsThru5)
              : (f5.awayRunsThru5 - f5.homeRunsThru5);
            const adjusted = selectionMargin + line;
            freshResult = adjusted > 0 ? 'won' : adjusted < 0 ? 'lost' : 'push';
          }
        } else if (market === 'first_5_innings_total') {
          const line = l.line != null ? Number(l.line) : null;
          if (line != null) {
            const totalF5 = f5.homeRunsThru5 + f5.awayRunsThru5;
            if (selection === 'over') freshResult = totalF5 > line ? 'won' : totalF5 < line ? 'lost' : 'push';
            else if (selection === 'under') freshResult = totalF5 < line ? 'won' : totalF5 > line ? 'lost' : 'push';
          }
        }
        if (freshResult == null) continue;
        if (l.inferredResult && l.inferredResult !== freshResult) {
          log.warn('Results', `Overriding inferredResult for ${l.team} ${market}: stored=${l.inferredResult} → fresh=${freshResult} (F5 ${f5.homeRunsThru5}-${f5.awayRunsThru5}, startTime=${l.startTime})`);
        }
        l.inferredResult = freshResult;
        if (l.inferredResult) {
          resolved++;
          l.liveFairProb = null;
          l.liveFairProbUpdatedAt = null;
          if (o.legs) {
            const matchingLeg = o.legs.find(ol => ol.lineId === l.lineId || ((ol.team || ol.teamName) === (l.team || l.teamName) && (ol.market || ol.marketType) === market));
            if (matchingLeg) {
              matchingLeg.inferredResult = l.inferredResult;
              matchingLeg.liveFairProb = null;
              matchingLeg.liveFairProbUpdatedAt = null;
            }
          }
          log.info('Results', `F5 leg resolved: ${l.team} ${market} → ${l.inferredResult} (F5 ${f5.homeRunsThru5}-${f5.awayRunsThru5})`);
        }
        continue; // F5 branch handled this leg fully — skip full-game path
      }

      // MLB player-prop branch: grade Over/Under player stat legs from the
      // ESPN box score once the game is FINAL. PX otherwise leaves these
      // 'open' (In Progress) for hours after the game ends. MLB only (other
      // sports' props aren't wired to a box-score source yet). Ported from
      // the working portfolio-tracker implementation — see box-score.js for
      // the ESPN payload parsing and this app's propType vocabulary.
      //
      // Scoped to o.status === 'confirmed' ONLY (unlike the team-market
      // branches below, which also backfill settled orders) — this is new,
      // first-run code touching production positions, so it's deliberately
      // scoped to open positions and never touches an order PX has already
      // book-graded settled.
      if (o.status === 'confirmed' && l.sport === 'baseball_mlb' && typeof market === 'string' && market.startsWith('player_')) {
        const boxScore = require('./box-score');
        const propType = boxScore.marketToPropType(market);
        const player = l.team || l.playerName || l.teamName;
        const line = l.line != null ? Number(l.line) : null;
        if (!propType || !boxScore.statSupported(propType) || !player || line == null
            || !(selection === 'over' || selection === 'under')) continue;
        let espnResult = null;
        try {
          const espnScores = require('./espn-scores');
          espnResult = espnScores.getEspnGameResult(l.sport, l.homeTeam, l.awayTeam, l.startTime);
        } catch (_) { /* espn-scores unavailable — leave leg for PX to grade */ }
        if (!espnResult || !espnResult.completed || !espnResult.espnId) continue;
        checked++;
        const box = await boxScore.fetchBox(espnResult.espnId);
        if (!box) continue; // box fetch/parse failed — retry next cycle
        const val = boxScore.statValue(box, player, propType);
        if (val == null) continue; // player not matched / stat unresolvable -> leave for PX
        const freshResult = selection === 'over'
          ? (val > line ? 'won' : val < line ? 'lost' : 'push')
          : (val < line ? 'won' : val > line ? 'lost' : 'push');
        if (l.inferredResult && l.inferredResult !== freshResult) {
          log.warn('Results', `Overriding inferredResult for ${player} ${propType}: stored=${l.inferredResult} → fresh=${freshResult} (actual ${val} vs line ${line}, espnId=${espnResult.espnId})`);
        }
        l.inferredResult = freshResult;
        resolved++;
        l.liveFairProb = null;
        l.liveFairProbUpdatedAt = null;
        if (o.legs) {
          const matchingLeg = o.legs.find(ol => ol.lineId === l.lineId || ((ol.team || ol.teamName) === (l.team || l.teamName) && (ol.market || ol.marketType) === market));
          if (matchingLeg) {
            matchingLeg.inferredResult = l.inferredResult;
            matchingLeg.liveFairProb = null;
            matchingLeg.liveFairProbUpdatedAt = null;
          }
        }
        log.info('Results', `MLB prop leg resolved: ${player} ${propType} (line ${line}, ${selection}) → ${l.inferredResult} (actual ${val})`);
        continue; // prop branch handled this leg fully — skip full-game path
      }

      // Soccer player-prop branch (World Cup goalscorer / SoT / assists):
      // grade from the ESPN box score once the game is FINAL. Sibling to the
      // MLB branch above — same field, same fail-safe rules, different stat
      // source (services/soccer-box-score.js) since soccer's ESPN summary
      // payload and league-path routing differ from baseball's fixed path.
      // These legs register with the GENERIC sport 'soccer' (confirmed from
      // real order data, e.g. Kylian Mbappé / player_goalscorer legs) — not
      // 'soccer_fifa_world_cup' — because the underlying PX event matched
      // under generic 'soccer' at seed time. Scoped to o.status==='confirmed'
      // only, matching the MLB branch — never touches book-graded settled
      // orders.
      if (o.status === 'confirmed' && l.sport === 'soccer' && typeof market === 'string' && market.startsWith('player_')) {
        const soccerBox = require('./soccer-box-score');
        const propType = soccerBox.marketToPropType(market);
        const player = l.team || l.playerName || l.teamName;
        const line = l.line != null ? Number(l.line) : null;
        if (!propType || !soccerBox.statSupported(propType) || !player || line == null
            || !(selection === 'over' || selection === 'under')) continue;
        let espnResult = null;
        try {
          const espnScores = require('./espn-scores');
          espnResult = espnScores.getEspnGameResult(l.sport, l.homeTeam, l.awayTeam, l.startTime);
        } catch (_) { /* espn-scores unavailable — leave leg for PX to grade */ }
        if (!espnResult || !espnResult.completed || !espnResult.espnId || !espnResult.league) continue;
        checked++;
        const box = await soccerBox.fetchBox(espnResult.espnId, espnResult.league);
        if (!box) continue; // box fetch/parse failed — retry next cycle
        const val = soccerBox.statValue(box, player, propType);
        if (val == null) continue; // player not matched / stat unresolvable -> leave for PX
        const freshResult = selection === 'over'
          ? (val > line ? 'won' : val < line ? 'lost' : 'push')
          : (val < line ? 'won' : val > line ? 'lost' : 'push');
        if (l.inferredResult && l.inferredResult !== freshResult) {
          log.warn('Results', `Overriding inferredResult for ${player} ${propType}: stored=${l.inferredResult} → fresh=${freshResult} (actual ${val} vs line ${line}, espnId=${espnResult.espnId})`);
        }
        l.inferredResult = freshResult;
        resolved++;
        l.liveFairProb = null;
        l.liveFairProbUpdatedAt = null;
        if (o.legs) {
          const matchingLeg = o.legs.find(ol => ol.lineId === l.lineId || ((ol.team || ol.teamName) === (l.team || l.teamName) && (ol.market || ol.marketType) === market));
          if (matchingLeg) {
            matchingLeg.inferredResult = l.inferredResult;
            matchingLeg.liveFairProb = null;
            matchingLeg.liveFairProbUpdatedAt = null;
          }
        }
        log.info('Results', `Soccer prop leg resolved: ${player} ${propType} (line ${line}, ${selection}) → ${l.inferredResult} (actual ${val})`);
        continue; // prop branch handled this leg fully — skip full-game path
      }

      const result = await oddsFeed.getGameResult(l.sport, l.homeTeam, l.awayTeam, l.startTime);
      if (!result || !result.completed) continue;
      if (result.homeScore == null || result.awayScore == null) continue;

      // COMBAT SPORTS: the "score" here is a 1/0 WIN FLAG, not a points/rounds
      // tally — TOA and ESPN both report a finished fight as 1-0. That makes
      // homeScore+awayScore always 1, so the totals branch below graded EVERY
      // MMA/boxing Under as WON and EVERY Over as LOST regardless of how long
      // the fight actually lasted (operator caught Ankalaev @ Guskov "U 2.5"
      // marked ✓ after the fight went OVER, 2026-07-25). The spread branch is
      // equally meaningless on a 1-0 flag.
      //
      // Rounds/duration is not available from either scoreboard, so there is
      // no correct score-based grading for these markets: fail CLOSED and let
      // PX's settlementStatus (authoritative, and correct here) grade them.
      // Moneyline is still safe — a 1-0 flag is exactly a winner.
      //
      // This mattered beyond display: a wrongly-'lost' leg makes
      // isParlayAlreadyDead() true, which SKIPS addExposure — so every live
      // parlay holding an MMA/boxing OVER leg was under-reporting exposure.
      const _isCombat = typeof l.sport === 'string'
        && (l.sport.includes('mma') || l.sport.includes('boxing'));
      if (_isCombat && market !== 'moneyline') {
        // Self-heal, scoped to the two markets the buggy branch could actually
        // write. MoV legs (mov_ko/sub/dec/itd) also land here, but no branch
        // below ever graded them, so their inferredResult came from PX — leave
        // it alone rather than churn a correct value.
        //
        // A value written by the buggy path is worse than no value (it drives
        // the leg marks AND the exposure release), so clear it and let PX's
        // settlementStatus show through.
        if ((market === 'total' || market === 'spread') && l.inferredResult != null) {
          log.warn('Results', `Clearing bogus score-derived ${market} result for ${l.team} (${l.sport}): combat-sport scores are 1-0 win flags, not rounds — deferring to PX settlement`);
          l.inferredResult = null;
          if (o.legs) {
            const ml = o.legs.find(ol => ol.lineId === l.lineId
              || ((ol.team || ol.teamName) === (l.team || l.teamName) && (ol.market || ol.marketType) === market));
            if (ml) ml.inferredResult = null;
          }
          db.saveOrder(o).catch(() => {});
        }
        continue;
      }

      // TENNIS: homeScore/awayScore are SETS WON (espn-scores counts
      // linescores[].winner), but every tennis total/spread we register is
      // priced in GAMES — line-manager's excludePatterns drop every set-unit
      // market ("set spread", "set total", ...), so a registered tennis
      // `total` is "Total Games" and a `spread` is the games handicap. The
      // generic branches below would grade a 21.5-game total against a 2-1 set
      // score, marking EVERY tennis Over "lost" and EVERY Under "won", and
      // every games spread on the set margin. Operator caught it 2026-09-09:
      // Gauff d. Andreeva 2-6 7-6 6-2 = 29 games, Over 21.5 WON, PX settled it
      // won, and this path overrode that to "lost" — which also flips
      // isParlayAlreadyDead() and skips exposure release, the same shape as
      // the combat-sport bug above.
      //
      // Grade from GAMES when the ESPN parse carries them (homeGames/
      // awayGames — null unless every set has a numeric value); otherwise
      // fail CLOSED: clear any set-derived value so PX's settlementStatus
      // shows through, and never fall into the sets-based branches.
      // Moneyline is untouched — a set count is exactly a winner.
      if (l.sport === 'tennis' && (market === 'total' || market === 'spread')) {
        // null/undefined games must NOT coerce to 0 (Number(null) === 0 would
        // grade every total as a 0-game match) — treat absent as unavailable.
        const hg = result.homeGames == null ? NaN : Number(result.homeGames);
        const ag = result.awayGames == null ? NaN : Number(result.awayGames);
        const line = l.line != null ? Number(l.line) : null;
        let tennisFresh = null;
        if (Number.isFinite(hg) && Number.isFinite(ag) && line != null && Number.isFinite(line)) {
          if (market === 'total') {
            const games = hg + ag;
            if (selection === 'over') tennisFresh = games > line ? 'won' : games < line ? 'lost' : 'push';
            else if (selection === 'under') tennisFresh = games < line ? 'won' : games > line ? 'lost' : 'push';
          } else {
            // Games handicap: bettor's side + line vs the other side.
            const margin = selection === 'home' ? (hg - ag) : selection === 'away' ? (ag - hg) : null;
            if (margin != null) {
              const adjusted = margin + line;
              tennisFresh = adjusted > 0 ? 'won' : adjusted < 0 ? 'lost' : 'push';
            }
          }
        }
        if (tennisFresh == null) {
          // No games available (TOA fallback, partial linescore, unknown
          // side): a set-derived value is worse than none — clear it and
          // defer to PX, exactly like the combat self-heal.
          if (l.inferredResult != null && !l.gradedFromGames) {
            log.warn('Results', `Clearing set-derived ${market} result for ${l.team} (tennis): stored=${l.inferredResult} graded from SETS ${result.homeScore}-${result.awayScore}, games unavailable — deferring to PX settlement`);
            l.inferredResult = null;
            if (o.legs) {
              const ml = o.legs.find(ol => ol.lineId === l.lineId
                || ((ol.team || ol.teamName) === (l.team || l.teamName) && (ol.market || ol.marketType) === market));
              if (ml) ml.inferredResult = null;
            }
            db.saveOrder(o).catch(() => {});
          }
          continue;
        }
        checked++;
        if (l.inferredResult && l.inferredResult !== tennisFresh) {
          log.warn('Results', `Overriding inferredResult for ${l.team} ${market}: stored=${l.inferredResult} → fresh=${tennisFresh} (tennis GAMES ${hg}-${ag}, sets ${result.homeScore}-${result.awayScore}, startTime=${l.startTime})`);
        }
        if (l.inferredResult !== tennisFresh || !l.gradedFromGames) {
          l.inferredResult = tennisFresh;
          l.gradedFromGames = true;           // marks a games-based grade so the self-heal never clears it
          if (o.legs) {
            const ml = o.legs.find(ol => ol.lineId === l.lineId
              || ((ol.team || ol.teamName) === (l.team || l.teamName) && (ol.market || ol.marketType) === market));
            if (ml) { ml.inferredResult = tennisFresh; ml.gradedFromGames = true; }
          }
          resolved++;
          db.saveOrder(o).catch(() => {});
          log.info('Results', `Leg resolved: ${l.team} ${market} → ${tennisFresh} (tennis games ${hg}-${ag})`);
        }
        continue;
      }

      checked++;

      // Compute the fresh result from this score-based lookup.
      let freshResult = null;
      if (market === 'moneyline') {
        // Only set a result if we have a definitive winner. Unknown/missing winner
        // must NOT default to 'push' — moneylines in NBA/NHL/MLB can't push (OT,
        // shootout, extra innings). A silent push default caused us to record
        // pushed parlays as $0 P&L when they were actually losses.
        if (result.winner === 'home' || result.winner === 'away') {
          if (selection === 'home') freshResult = result.winner === 'home' ? 'won' : 'lost';
          else if (selection === 'away') freshResult = result.winner === 'away' ? 'won' : 'lost';
        }
      } else if (market === 'spread') {
        const line = l.line != null ? Number(l.line) : null;
        if (line != null) {
          // PX encodes `line` from the SELECTION's perspective: selection=
          // home line=+3.5 means "home +3.5"; selection=away line=-3.5
          // means "away -3.5" (away is the 3.5-point favorite). The
          // formula is symmetric: bettor wins when (selection_margin +
          // line) > 0.
          //
          // Bug 2026-05-17: away branch used Math.abs(line), which flips
          // the sign on away-favorite legs. For LV Aces -3.5 winning by 1,
          // the buggy formula computed awayMargin + |line| = 1 + 3.5 =
          // 4.5 → 'won' when the leg actually LOST. Fix unifies both
          // branches to the same `margin + line` form.
          const selectionMargin = selection === 'home'
            ? (result.homeScore - result.awayScore)
            : (result.awayScore - result.homeScore);
          const adjusted = selectionMargin + line;
          freshResult = adjusted > 0 ? 'won' : adjusted < 0 ? 'lost' : 'push';
        }
      } else if (market === 'total') {
        const line = l.line != null ? Number(l.line) : null;
        if (line != null) {
          const total = result.homeScore + result.awayScore;
          if (selection === 'over') freshResult = total > line ? 'won' : total < line ? 'lost' : 'push';
          else if (selection === 'under') freshResult = total < line ? 'won' : total > line ? 'lost' : 'push';
        }
      }

      // Decide whether to apply freshResult.
      if (freshResult == null) continue; // inconclusive — leave whatever's there
      if (l.inferredResult && l.inferredResult !== freshResult) {
        log.warn('Results', `Overriding inferredResult for ${l.team} ${market}: stored=${l.inferredResult} → fresh=${freshResult} (${result.homeScore}-${result.awayScore}, startTime=${l.startTime})`);
      }
      const _changed = l.inferredResult !== freshResult;
      l.inferredResult = freshResult;

      if (l.inferredResult && _changed) {
        resolved++;
        // Clear liveFairProb so the dashboard stops rendering a frozen
        // in-game probability next to a resolved leg. The dashboard
        // should display the result chip (won/lost/push) instead.
        l.liveFairProb = null;
        l.liveFairProbUpdatedAt = null;
        // Sync inferredResult + cleared live prob to o.legs as well (frontend may read either source)
        if (o.legs) {
          const matchingLeg = o.legs.find(ol => ol.lineId === l.lineId || ((ol.team || ol.teamName) === (l.team || l.teamName) && (ol.market || ol.marketType) === market));
          if (matchingLeg) {
            matchingLeg.inferredResult = l.inferredResult;
            matchingLeg.liveFairProb = null;
            matchingLeg.liveFairProbUpdatedAt = null;
          }
        }
        log.info('Results', `Leg resolved: ${l.team} ${market} → ${l.inferredResult} (${result.homeScore}-${result.awayScore})`);
      }
    }
  }

  log.info('Results', `Checked ${checked} legs, resolved ${resolved}`);

  // Immediately reconcile any settled orders whose leg data now disagrees with stored result
  if (resolved > 0) {
    reconcileSettlements();
  }

  return { checked, resolved };
}

/**
 * Full reconcile against PX REST: pull the ENTIRE order history from PX,
 * import/update each order in local state, and rebuild stats from scratch.
 *
 * This is the authoritative recovery path when local state has drifted
 * from PX (e.g. from the revertBogusSettlements bug that was silently
 * destroying legitimate settlements every 2 minutes).
 *
 * Flow:
 *   1. Fetch all PX orders via fetchOrders with a large cap
 *   2. For each PX order:
 *      a. If we already have it locally, update status/stake/odds to match PX
 *      b. If we don't have it, reconstruct a skeleton order from PX data
 *      c. If PX has it settled, call recordLegSettlement per leg then
 *         recordSettlement for the parlay (so leg context is preserved)
 *   3. After upserting everything, reset stats counters and rebuild them
 *      from the current in-memory `orders` map (ground truth)
 *
 * Returns a summary object with before/after counts and P&L.
 */
async function fullPxReconcile(px) {
  const before = {
    totalQuotes: stats.totalQuotes,
    totalConfirmations: stats.totalConfirmations,
    totalSettlements: stats.totalSettlements,
    totalWins: stats.totalWins,
    totalLosses: stats.totalLosses,
    runningPnL: stats.runningPnL,
    ordersInMemory: Object.keys(orders).length,
  };

  log.info('Reconcile', 'Starting full PX reconcile — fetching all PX orders...');
  const pxOrders = await px.fetchOrders(10000); // exhaust PX history
  log.info('Reconcile', `Fetched ${pxOrders.length} PX orders`);

  let imported = 0;
  let updated = 0;
  let settled = 0;

  const lineManager = require('./line-manager');

  // Pre-fetch line_cache for any line_ids not in the live lineIndex.
  // Historical events get purged from the in-memory index, but line_cache
  // in Supabase retains team names/sport/homeTeam/awayTeam from when the
  // line was last registered. Without this, reconstructed orders for expired
  // events get team='?' and show "Event XXXXXXX" in the exposure table.
  const lineCacheFallback = {};
  try {
    const allLineIds = new Set();
    for (const pxOrder of pxOrders) {
      const pid = pxOrder.p_id || pxOrder.parlay_id;
      if (!pid) continue;
      // Only need line_cache for NEW orders (not already in memory)
      const existing = orders[pid] || (pxOrder.order_uuid && ordersByUuid[pxOrder.order_uuid] ? orders[ordersByUuid[pxOrder.order_uuid]] : null);
      if (existing) continue;
      for (const l of pxOrder.legs || []) {
        if (l.line_id && !lineManager.lookupLine(l.line_id)) {
          allLineIds.add(l.line_id);
        }
      }
    }
    if (allLineIds.size > 0) {
      const cached = await db.loadLineCacheBulk([...allLineIds]);
      Object.assign(lineCacheFallback, cached);
      log.info('Reconcile', `Pre-fetched ${Object.keys(cached).length}/${allLineIds.size} unresolved line_ids from line_cache`);
    }
  } catch (err) {
    log.warn('Reconcile', `line_cache pre-fetch failed: ${err.message}`);
  }

  // Pre-fetch orders from Supabase for PX orders not in memory.
  // This preserves pricing data (offeredOdds, fairParlayProb, vig, etc.)
  // that was saved at quote time but lost from memory on restart.
  // Without this, reconstructed orders overwrite Supabase rows with nulls.
  const dbFallback = {};
  let dbChecked = new Set();
  try {
    const missingIds = [];
    for (const pxOrder of pxOrders) {
      const pid = pxOrder.p_id || pxOrder.parlay_id;
      if (!pid) continue;
      const existing = orders[pid] || (pxOrder.order_uuid && ordersByUuid[pxOrder.order_uuid] ? orders[ordersByUuid[pxOrder.order_uuid]] : null);
      if (!existing) missingIds.push(pid);
    }
    if (missingIds.length > 0) {
      const { rows: dbRows, checked } = await db.loadOrdersByParlayIdsChecked(missingIds);
      Object.assign(dbFallback, dbRows);
      dbChecked = checked;
      log.info('Reconcile', `Pre-fetched ${Object.keys(dbRows).length}/${missingIds.length} orders from Supabase for pricing preservation`);
    }
  } catch (err) {
    log.warn('Reconcile', `Supabase pricing pre-fetch failed: ${err.message}`);
  }

  for (const pxOrder of pxOrders) {
    const uuid = pxOrder.order_uuid;
    if (!uuid) continue;
    const pxParlayId = pxOrder.p_id || pxOrder.parlay_id;
    if (!pxParlayId) continue;

    // Locate or construct the local order
    let order = orders[pxParlayId] || (ordersByUuid[uuid] ? orders[ordersByUuid[uuid]] : null);
    const wasNew = !order;

    if (!order) {
      // Check Supabase for a previously-saved version with pricing data.
      // If found, use it as the base and only backfill missing fields from PX.
      // If NOT found, skip — this is a PX order we never quoted, so there's
      // no pricing data to reconstruct. Importing it would create a skeleton
      // with null odds/stake/fair that pollutes the dashboard and inflates
      // the active order count.
      const dbOrder = dbFallback[pxParlayId];
      if (!_shouldImportPxOrder(pxOrder, pxParlayId, dbFallback, dbChecked)) {
        log.debug('Reconcile', `Skipping PX order ${pxParlayId} — no Supabase record and not a confirmed fill (or DB unread)`);
        continue;
      }
      if (!dbOrder) log.warn('Reconcile', `Importing PX fill ${pxParlayId} (uuid=${uuid}) with NO Supabase record — its save was lost; rebuilding from PX`);

      // Reconstruct skeleton from PX data (mirrors pollOrderSettlements logic).
      // Uses lineManager (live index) first, then lineCacheFallback (Supabase)
      // for expired events no longer in the live index.
      const enrichedLegs = (pxOrder.legs || []).map(l => {
        const info = lineManager.lookupLine(l.line_id) || lineCacheFallback[l.line_id] || null;
        const eventName = l.sport_event_id ? lineManager.getEventName(l.sport_event_id) : null;
        let team = info?.teamName || '?';
        if (!info && eventName) team = eventName;
        if (info?.marketType === 'total' && info?.homeTeam && info?.awayTeam) {
          team = `${team} (${info.awayTeam} @ ${info.homeTeam})`;
        }
        return {
          lineId: l.line_id,
          sport: info?.sport || info?.oddsApiSport || 'unknown',
          team,
          teamName: info?.teamName || team,
          market: info?.marketType || null,
          marketType: info?.marketType || null,
          line: l.line,
          selection: info?.selection || info?.oddsApiSelection || null,
          homeTeam: info?.homeTeam || null,
          awayTeam: info?.awayTeam || null,
          pxEventId: l.sport_event_id,
          pxEventName: eventName || info?.pxEventName || null,
          startTime: info?.startTime || null,
          settlementStatus: l.settlement_status,
          settlement_status: l.settlement_status,
        };
      });

      // Merge: Supabase pricing data takes priority (saved at quote time),
      // PX REST fills in confirmation fields if Supabase is missing them.
      const pxOdds = pxOrder.confirmed_odds != null ? Number(pxOrder.confirmed_odds) : null;
      const pxStake = pxOrder.confirmed_stake != null ? Number(pxOrder.confirmed_stake) : null;

      // Prefer DB legs when they have richer data (fairProb, market type,
      // team names, book odds). The enrichedLegs skeleton from PX REST only
      // has lineId, line, and settlement_status — it lacks all pricing data.
      // Without this, every restart destroys the pricing detail for all
      // historical orders, leaving team='?', market=null, fairProb=null.
      const dbLegs = dbOrder?.legs;
      const dbLegsAreRicher = Array.isArray(dbLegs) && dbLegs.length > 0
        && dbLegs.some(l => l.fairProb != null || l.market != null || (l.sport && l.sport !== 'unknown'));
      let mergedLegs;
      if (dbLegsAreRicher) {
        // Start from DB legs (which have full pricing data), then backfill
        // settlement status from PX REST (which has the authoritative result).
        mergedLegs = dbLegs.map(dbLeg => {
          const pxLeg = enrichedLegs.find(el => el.lineId === dbLeg.lineId);
          if (pxLeg) {
            return {
              ...dbLeg,
              settlementStatus: pxLeg.settlementStatus || dbLeg.settlementStatus,
              settlement_status: pxLeg.settlement_status || dbLeg.settlement_status,
              inferredResult: pxLeg.inferredResult || dbLeg.inferredResult,
            };
          }
          return dbLeg;
        });
      } else {
        mergedLegs = enrichedLegs;
      }

      order = {
        parlayId: pxParlayId,
        status: dbOrder?.status || 'confirmed',
        legs: mergedLegs,
        offeredOdds: dbOrder?.offeredOdds ?? (pxOdds != null ? -pxOdds : null),
        fairParlayProb: dbOrder?.fairParlayProb ?? null,
        maxRisk: dbOrder?.maxRisk ?? null,
        vig: dbOrder?.vig ?? null,
        confirmedOdds: dbOrder?.confirmedOdds ?? pxOdds,
        confirmedStake: dbOrder?.confirmedStake ?? pxStake,
        orderUuid: dbOrder?.orderUuid || uuid,
        quotedAt: dbOrder?.quotedAt || null,
        confirmedAt: dbOrder?.confirmedAt || new Date((pxOrder.updated_at || 0) * 1000).toISOString(),
        settledAt: dbOrder?.settledAt || null,
        pnl: dbOrder?.pnl ?? null,
        settlementResult: dbOrder?.settlementResult || null,
        meta: dbOrder?.meta && Object.keys(dbOrder.meta).length > 1
          ? { ...dbOrder.meta, legs: mergedLegs }
          : { reconstructed: true, ...(dbOrder ? {} : { noDbRecord: true }), legs: mergedLegs },
      };
      orders[pxParlayId] = order;
      ordersByUuid[uuid] = pxParlayId;
      imported++;
    } else {
      // Update stake/odds/uuid from PX if missing
      if (!order.orderUuid && uuid) {
        order.orderUuid = uuid;
        ordersByUuid[uuid] = pxParlayId;
      }
      if (!order.confirmedStake && pxOrder.confirmed_stake != null) {
        order.confirmedStake = Number(pxOrder.confirmed_stake);
      }
      if (!order.confirmedOdds && pxOrder.confirmed_odds != null) {
        order.confirmedOdds = Number(pxOrder.confirmed_odds);
      }
      updated++;
    }

    // Apply settlement if PX says this order is settled
    const pxStatus = pxOrder.settlement_status;
    const isSettledOnPx = pxStatus && ['won', 'lost', 'push', 'void'].includes(pxStatus);
    if (!isSettledOnPx) {
      // PX has it confirmed/pending — ensure our status is 'confirmed' and
      // PERSIST to DB. Without this, reconstructed confirmed orders only
      // exist in memory and vanish on next restart, recreating the drift.
      if (!order.status?.startsWith('settled_')) {
        order.status = order.status || 'confirmed';
      }
      if (wasNew && !isOrderFinished(order)) {
        // Register exposure for newly-reconstructed confirmed orders so the
        // exposure tracker includes them in portfolio calculations.
        // Skip finished orders (all legs started) — they inflate exposure
        // with phantom risk from games that are already over.
        addExposure(order);
      }
      db.saveOrder(order).catch(err => log.error('Reconcile', `saveOrder(unsettled) failed for ${pxParlayId}: ${err.message}`));
      continue;
    }

    // Backfill leg settlement data from PX before calling recordSettlement
    // so loadFromDb's revert heuristic (which looks at leg statuses) has
    // complete data and won't re-revert on next reload.
    let _legsBackfilled = false;
    if (pxOrder.legs && Array.isArray(pxOrder.legs)) {
      for (const pxLeg of pxOrder.legs) {
        if (pxLeg.line_id && pxLeg.settlement_status) {
          recordLegSettlement(uuid, pxLeg, { persist: false });
          _legsBackfilled = true;
        }
      }
    }

    // If already marked settled with matching status, fix pnl if PX disagrees
    if (order.status === `settled_${pxStatus}`) {
      const pxProfit = pxOrder.profit != null ? Number(pxOrder.profit) : null;
      const pnlStale = pxProfit != null && order.pnl != null && Math.abs(pxProfit - order.pnl) > 0.01;
      if (pnlStale) {
        log.info('Reconcile', `Fixing stale pnl for ${pxParlayId}: was ${order.pnl}, PX says ${pxProfit}`);
        order.pnl = pxProfit;
        order.pxProfit = pxProfit;
      }
      // PX's number (matching or corrected) supersedes any estimate label.
      const hadEstimate = !!(order.meta && order.meta.pnlSource && pxProfit != null && pxProfit !== 0);
      if (hadEstimate) delete order.meta.pnlSource;
      // One save carries the backfilled legs (status is already settled here).
      if (pnlStale || hadEstimate || _legsBackfilled) db.saveOrder(order).catch(() => {});
      continue;
    }

    // Clear any stale settled_* status so recordSettlement re-runs cleanly
    if (order.status?.startsWith('settled_')) {
      order.status = 'confirmed';
      order.pnl = null;
    }

    // Record the settlement. recordSettlement will update status, pnl,
    // stats counters, and persist to DB (legs included — they were applied
    // above with persist:false). If it declines to settle, persist the legs.
    _persistIfNotSettled(recordSettlement(uuid, pxStatus, pxOrder.profit || 0) || order);
    settled++;
  }

  // After all upserts, REBUILD stats counters from scratch to eliminate drift.
  // The recordSettlement path has been incrementing stats throughout the loop,
  // but those increments were on top of whatever drifted stats existed before.
  // Resetting + rebuilding guarantees stats match what's actually in `orders`.
  log.info('Reconcile', 'Rebuilding stats from in-memory orders...');
  stats.totalQuotes = 0;
  stats.totalConfirmations = 0;
  stats.totalRejections = 0;
  stats.totalSettlements = 0;
  stats.totalWins = 0;
  stats.totalLosses = 0;
  stats.runningPnL = 0;
  for (const o of Object.values(orders)) {
    stats.totalQuotes++;
    // Phantom-flagged orders never produced a real confirm on PX; treat
    // them as rejections for the lifetime-count stats so totalConfirmations
    // reflects real fills only.
    if (o.meta && o.meta.phantom) {
      stats.totalRejections++;
      continue;
    }
    if (o.status === 'confirmed') stats.totalConfirmations++;
    else if (o.status === 'rejected') stats.totalRejections++;
    else if (o.status?.startsWith('settled_')) {
      stats.totalSettlements++;
      if (o.pnl != null) {
        stats.runningPnL += o.pnl;
        if (o.pnl > 0) stats.totalWins++;
        else if (o.pnl < 0) stats.totalLosses++;
      }
    }
  }

  const after = {
    totalQuotes: stats.totalQuotes,
    totalConfirmations: stats.totalConfirmations,
    totalSettlements: stats.totalSettlements,
    totalWins: stats.totalWins,
    totalLosses: stats.totalLosses,
    runningPnL: Math.round(stats.runningPnL * 100) / 100,
    ordersInMemory: Object.keys(orders).length,
  };

  log.info('Reconcile', `Done: ${imported} imported, ${updated} updated, ${settled} settled. New P&L: $${after.runningPnL}`);

  return {
    pxOrdersFetched: pxOrders.length,
    imported,
    updated,
    settled,
    before,
    after,
  };
}

/**
 * Backfill `sport` on orders whose legs are tagged as 'unknown'.
 *
 * When fullPxReconcile reconstructs orders from PX REST, old line_ids
 * aren't in the current lineManager index, so `lineManager.lookupLine`
 * returns null and sport defaults to 'unknown'. This bunches otherwise-
 * categorizable P&L into an "Unknown" pnlBySport bucket — hiding actual
 * sport-level performance.
 *
 * Three-tier inference (first success wins):
 *   1. pxEventId → line_manager.eventIndex[id].sport (or sportName mapped
 *      to our sport key). This is the most reliable signal.
 *   2. Team name lookup against a self-built map constructed from THIS
 *      run's orders that already have a non-'unknown' sport. The same
 *      team on PX (e.g. "New York Yankees") should always map to the
 *      same sport key ("baseball_mlb") — we just need one known example.
 *   3. If neither works, leave the leg tagged 'unknown' and count it
 *      in the unresolved bucket of the return value.
 *
 * Also updates the top-level o.legs and o.meta.legs in place so the
 * pnlBySport aggregation (which iterates both leg sources) picks up
 * the corrected sport on the next render.
 *
 * Persists each mutated order via db.saveOrder. Does NOT touch stats
 * counters (pnl is unchanged, only sport tagging changes).
 */
function backfillUnknownSports() {
  const lineManager = require('./line-manager');

  // STEP 1a: Build a team-name → sport map from orders that already have
  // a known sport. Lowercased keys so matching is case-insensitive.
  const teamToSport = {};
  // STEP 1b: Build a pxEventId-prefix → sport map. PX namespaces event IDs
  // by sport (MLB 10077xxx, NHL 30025xxx, etc). For reconstructed orders
  // with no team/event name at all, the pxEventId is the only signal left.
  const prefixToSport = {};  // '10077' → 'baseball_mlb'
  const prefixCounts = {};   // for debug logging: how many hits per prefix

  for (const o of Object.values(orders)) {
    const legSources = [o.legs, o.meta?.legs].filter(Boolean);
    for (const legs of legSources) {
      for (const leg of legs) {
        const sport = leg.sport;
        if (!sport || sport === 'unknown') continue;

        // Team name → sport
        const team = (leg.team || leg.teamName || '').toLowerCase().trim();
        if (team && team !== '?' && team !== 'unknown') {
          const cleaned = team.replace(/^(over|under)\s*\(/i, '').replace(/\)$/, '').trim();
          if (cleaned.length >= 3) teamToSport[cleaned] = sport;
          if (team.length >= 3) teamToSport[team] = sport;
        }

        // pxEventId prefix → sport (first 5 chars captures the sport namespace)
        const eid = leg.pxEventId || leg.sport_event_id;
        if (eid != null) {
          const prefix = String(eid).substring(0, 5);
          if (prefix.length >= 4) {
            // Only set the prefix if there's no conflict (different sports
            // sharing the same prefix would make this inference unsafe).
            if (!prefixToSport[prefix]) {
              prefixToSport[prefix] = sport;
              prefixCounts[prefix] = (prefixCounts[prefix] || 0) + 1;
            } else if (prefixToSport[prefix] === sport) {
              prefixCounts[prefix]++;
            } else {
              // Conflict — mark this prefix unsafe
              prefixToSport[prefix] = '__CONFLICT__';
            }
          }
        }
      }
    }
  }
  // Drop conflicted prefixes
  for (const [p, s] of Object.entries(prefixToSport)) {
    if (s === '__CONFLICT__') delete prefixToSport[p];
  }
  log.info('Backfill', `Built team→sport map (${Object.keys(teamToSport).length} entries) and ` +
    `prefix→sport map (${Object.keys(prefixToSport).length} entries): ` +
    Object.entries(prefixToSport).map(([p, s]) => `${p}→${s}(${prefixCounts[p] || 0})`).join(', '));

  // STEP 2: Walk all orders and try to resolve any 'unknown' legs.
  let ordersScanned = 0;
  let ordersUpdated = 0;
  let legsResolvedByEvent = 0;
  let legsResolvedByTeam = 0;
  let legsResolvedByPrefix = 0;
  let legsStillUnresolved = 0;

  for (const o of Object.values(orders)) {
    ordersScanned++;
    let mutated = false;
    const legSources = [o.legs, o.meta?.legs].filter(Boolean);
    for (const legs of legSources) {
      for (const leg of legs) {
        if (leg.sport && leg.sport !== 'unknown') continue;

        // Tier 1: pxEventId → eventIndex
        const eid = leg.pxEventId || leg.sport_event_id;
        if (eid) {
          const info = lineManager.getEventInfo ? lineManager.getEventInfo(eid) : null;
          if (info && info.sport) {
            leg.sport = info.sport;
            legsResolvedByEvent++;
            mutated = true;
            continue;
          }
          // eventIndex entries built from fetchSportEvents only have sportName
          // (PX's string like "Baseball"), not our sport key. Map sportName to
          // our sport keys via config.sportNameMap if possible.
          if (info && info.sportName) {
            // Reverse lookup: find our sport key from sportName — but ONLY when
            // unambiguous. "Basketball" maps to basketball_nba/ncaab/wnba, so
            // picking the first match (basketball_nba) is exactly how WNBA got
            // mislabeled. When ambiguous, defer to the team-name and pxEventId-
            // prefix tiers below, which CAN distinguish them. (Fixed 2026-06-25.)
            try {
              const { config } = require('../config');
              const matchingKeys = Object.entries(config.sportNameMap || {})
                .filter(([, pxName]) => pxName === info.sportName)
                .map(([k]) => k);
              if (matchingKeys.length === 1) {
                leg.sport = matchingKeys[0];
                legsResolvedByEvent++;
                mutated = true;
                continue;
              }
              // ambiguous (≥2 keys) — fall through to team/prefix resolution
            } catch (err) { /* fall through to team match */ }
          }
        }

        // Tier 2: team name lookup in self-built map
        const team = (leg.team || leg.teamName || '').toLowerCase().trim();
        if (team && team !== '?' && team !== 'unknown') {
          const cleaned = team.replace(/^(over|under)\s*\(/i, '').replace(/\)$/, '').trim();
          const match = teamToSport[team] || teamToSport[cleaned] || null;
          if (match) {
            leg.sport = match;
            legsResolvedByTeam++;
            mutated = true;
            continue;
          }
        }

        // Tier 3: pxEventId prefix → sport. PX namespaces event IDs by
        // sport, so '10077xxx' is always MLB and '30025xxx' is always NHL.
        // This catches reconstructed orders that have zero team/event data.
        if (eid != null) {
          const prefix = String(eid).substring(0, 5);
          if (prefix.length >= 4 && prefixToSport[prefix]) {
            leg.sport = prefixToSport[prefix];
            legsResolvedByPrefix++;
            mutated = true;
            continue;
          }
        }

        legsStillUnresolved++;
      }
    }
    if (mutated) {
      ordersUpdated++;
      db.saveOrder(o).catch(() => {});
    }
  }

  log.info('Backfill', `Scanned ${ordersScanned} orders, updated ${ordersUpdated}. ` +
    `Resolved ${legsResolvedByEvent} by eventIndex + ${legsResolvedByTeam} by team map + ${legsResolvedByPrefix} by prefix. ` +
    `${legsStillUnresolved} legs still unresolved.`);

  return {
    ordersScanned,
    ordersUpdated,
    legsResolvedByEvent,
    legsResolvedByTeam,
    legsResolvedByPrefix,
    legsStillUnresolved,
    teamMapSize: Object.keys(teamToSport).length,
    prefixMapSize: Object.keys(prefixToSport).length,
    prefixMap: prefixToSport,
  };
}

/**
 * Backfill team/sport/market data on reconstructed orders using a user-
 * provided export CSV. The export was generated earlier when the orders
 * had full metadata; we parse rows, match by parlayId, and populate the
 * otherwise-unresolvable `?` legs.
 *
 * Input: array of { parlayId, legCount, selections: string[], sports: string[] }
 * (pre-parsed from the CSV by the caller).
 *
 * Returns { matched, updated, skipped, selectionMismatch } counts.
 */
function backfillFromExport(rows) {
  // Sport display label → our internal sport key
  const SPORT_LABEL_MAP = {
    'MLB': 'baseball_mlb',
    'NBA': 'basketball_nba',
    'NHL': 'icehockey_nhl',
    'NCAAB': 'basketball_ncaab',
    'Tennis': 'tennis',
    'EPL': 'soccer_epl',
    'MLS': 'soccer_usa_mls',
    'La Liga': 'soccer_spain_la_liga',
    'Bundesliga': 'soccer_germany_bundesliga',
    'Serie A': 'soccer_italy_serie_a',
    'Ligue 1': 'soccer_france_ligue_one',
    'UCL': 'soccer_uefa_champs_league',
    'Europa': 'soccer_uefa_europa_league',
    'UEFA Europa': 'soccer_uefa_europa_league',
    'NWSL': 'soccer_usa_nwsl',
    'WNBA': 'basketball_wnba',
    'Boxing': 'boxing_boxing',
    'MMA': 'mma_mixed_martial_arts',
    'Golf': 'golf_matchups',
    'PGA': 'golf_matchups',
  };
  function labelToSport(label) {
    if (!label) return null;
    const trimmed = String(label).trim();
    if (SPORT_LABEL_MAP[trimmed]) return SPORT_LABEL_MAP[trimmed];
    // Try case-insensitive fallback
    for (const [k, v] of Object.entries(SPORT_LABEL_MAP)) {
      if (k.toLowerCase() === trimmed.toLowerCase()) return v;
    }
    return null;
  }

  let matched = 0;
  let updated = 0;
  let skipped = 0;
  let selectionMismatch = 0;

  for (const row of rows) {
    const order = orders[row.parlayId];
    if (!order) { skipped++; continue; }
    matched++;

    const legs = order.legs || order.meta?.legs || [];
    if (legs.length === 0) { skipped++; continue; }

    // CSV selections array must match the leg count to safely position-map.
    if (!Array.isArray(row.selections) || row.selections.length !== legs.length) {
      selectionMismatch++;
      continue;
    }

    // Build per-leg sport assignment. If the CSV has a single sport for the
    // row, apply it to every leg. If it has as many sports as legs, zip in
    // order. Otherwise, leave sport untouched.
    let perLegSport = null;
    if (Array.isArray(row.sports)) {
      if (row.sports.length === 1 && row.sports[0]) {
        const s = labelToSport(row.sports[0]);
        if (s) perLegSport = legs.map(() => s);
      } else if (row.sports.length === legs.length) {
        perLegSport = row.sports.map(label => labelToSport(label));
      }
    }

    let changed = false;
    const updateLegs = (legSource) => {
      for (let i = 0; i < legSource.length; i++) {
        const leg = legSource[i];
        const prevTeam = leg.team;
        const newTeam = row.selections[i];
        if (newTeam && newTeam !== '?' && newTeam !== prevTeam) {
          leg.team = newTeam;
          if (!leg.teamName || leg.teamName === '?') leg.teamName = newTeam;
          changed = true;
        }
        if (perLegSport && perLegSport[i] && (!leg.sport || leg.sport === 'unknown')) {
          leg.sport = perLegSport[i];
          changed = true;
        }
      }
    };
    updateLegs(legs);
    // Mirror onto both o.legs and o.meta.legs for consistency with display
    if (order.meta?.legs && order.meta.legs !== legs) updateLegs(order.meta.legs);

    if (changed) {
      updated++;
      db.saveOrder(order).catch(err => log.warn('Backfill', `saveOrder failed for ${order.parlayId}: ${err.message}`));
    }
  }

  log.info('Backfill', `CSV backfill: matched ${matched}, updated ${updated}, skipped ${skipped}, selectionMismatch ${selectionMismatch}`);
  return { matched, updated, skipped, selectionMismatch, rowsReceived: rows.length };
}

/**
 * Delete settled orders whose legs are all unresolved ('?' team names).
 * Removes from in-memory store, reverses P&L stats, and deletes from DB.
 */
async function deleteUnknownSettledOrders() {
  let deleted = 0;
  const parlayIds = [];
  for (const [parlayId, order] of Object.entries(orders)) {
    if (!order.status?.startsWith('settled_')) continue;
    const legs = order.legs || order.meta?.legs || [];
    const allUnknown = legs.length > 0 && legs.every(l => !l.team || l.team === '?' || l.team === 'unknown');
    if (!allUnknown) continue;

    // Reverse stats
    if (order.pnl != null) {
      stats.runningPnL -= order.pnl;
      if (order.pnl > 0) stats.totalWins--;
      else if (order.pnl < 0) stats.totalLosses--;
    }
    stats.totalSettlements--;

    // Remove from in-memory stores
    if (order.orderUuid) delete ordersByUuid[order.orderUuid];
    delete orders[parlayId];
    parlayIds.push(parlayId);
    deleted++;
  }

  // Delete from Supabase
  if (parlayIds.length > 0) {
    const supabase = db.getClient();
    if (supabase) {
      for (const pid of parlayIds) {
        const { error } = await supabase.from('parlay_orders').delete().eq('parlay_id', pid);
        if (error) log.error('DB', `Failed to delete ${pid}: ${error.message}`);
      }
    }
  }

  log.info('Orders', `Deleted ${deleted} unknown settled orders (P&L now: $${stats.runningPnL.toFixed(2)})`);
  return { deleted, parlayIds };
}

/**
 * Delete one or more orders by parlayId. Removes from in-memory state,
 * reverses P&L stats if the order had a P&L recorded, and deletes from
 * Supabase. Designed for operator-driven cleanup of phantom/orphaned
 * orders (e.g., 0-leg confirmed entries created by reconcile imports
 * when PX REST returned partial data).
 *
 * Idempotent: parlayIds not in memory are skipped silently in the
 * in-memory phase but still issued as DB deletes so a Supabase-only
 * orphan can be removed.
 */
async function deleteOrdersByParlayIds(parlayIds) {
  if (!Array.isArray(parlayIds) || parlayIds.length === 0) {
    return { deleted: 0, parlayIds: [], notFound: [] };
  }
  let deleted = 0;
  const found = [];
  const notFound = [];
  for (const parlayId of parlayIds) {
    const order = orders[parlayId];
    if (!order) {
      notFound.push(parlayId);
      continue;
    }
    // Reverse P&L stats if this order had one recorded
    if (order.pnl != null) {
      stats.runningPnL -= order.pnl;
      if (order.pnl > 0) stats.totalWins--;
      else if (order.pnl < 0) stats.totalLosses--;
    }
    if (order.status === 'confirmed') {
      // No counter for active confirmed; activeOrders derives from filter
    } else if (order.status && order.status.startsWith('settled_')) {
      stats.totalSettlements--;
    }
    if (order.orderUuid) delete ordersByUuid[order.orderUuid];
    delete orders[parlayId];
    found.push(parlayId);
    deleted++;
  }

  // DB delete — best-effort, includes notFound IDs in case there's a DB
  // orphan with no in-memory record.
  const allIds = [...found, ...notFound];
  try {
    if (allIds.length > 0) {
      const client = db.getClient ? db.getClient() : null;
      if (client) {
        // Chunked at 150 ids (UND_ERR_HEADERS_OVERFLOW above ~350, see db-breaker).
        let error = null;
        for (let i = 0; i < allIds.length && !error; i += 150) {
          ({ error } = await client.from('parlay_orders').delete().in('parlay_id', allIds.slice(i, i + 150)));
        }
        if (error) {
          log.warn('Orders', `DB delete failed for ${allIds.length} parlay_ids: ${error.message}`);
        }
      }
    }
  } catch (err) {
    log.warn('Orders', `deleteOrdersByParlayIds DB delete threw: ${err.message}`);
  }

  log.info('Orders', `Deleted ${deleted} orders (in-memory) + DB delete for ${allIds.length} ids (P&L now: $${stats.runningPnL.toFixed(2)})`);
  return { deleted, parlayIds: found, notFound };
}

/**
 * Lightweight periodic reconcile specifically for ghost 'confirmed' orders.
 * Our in-memory tracker can accumulate ghosts in two ways:
 *   1) order.matched arrived and promoted status to 'confirmed' (per the
 *      Alec event-model fix) but order.finalized never followed, so we
 *      have no orderUuid and no way to verify PX actually placed the bet.
 *   2) order.finalized arrived, but PX later settled/voided the bet and
 *      we missed the settlement event — so we still show 'confirmed'
 *      while PX has it closed.
 *
 * This function cross-checks each tracker-confirmed order against PX's
 * current order list and:
 *   - If an order has an orderUuid and PX shows it settled → promote to
 *     settled_* locally (triggers P&L recording).
 *   - If an order has an orderUuid and PX doesn't have it at all → mark
 *     as phantom (excluded from deployed risk).
 *   - If an order has no orderUuid and PX's list has no matching parlay_id
 *     after 10 min → mark as phantom.
 *
 * Designed to run every ~5 min. px.fetchOrders is paginated but capped
 * at 1000 recent orders — sufficient since stale-phantom filter already
 * excludes anything with game-start >12h old.
 */
async function reconcileGhostConfirmed(px) {
  const startedAt = Date.now();
  let pxOrders;
  try {
    // Pull all-history. PX's total order count in prod reached 2,151+
    // (most 'rejected' — counter-offers we didn't take). limit=1000 only
    // returned the 1000 most-recent, which cut off most of our older
    // still-confirmed parlays so they never got reconciled. 10,000 covers
    // growth headroom; fetchOrders short-circuits when PX returns fewer.
    pxOrders = await px.fetchOrders(10000);
  } catch (err) {
    log.warn('GhostReconcile', `Could not fetch PX orders: ${err.message}`);
    return { checked: 0, ghostsFound: 0, settledFound: 0, err: err.message };
  }
  // Index PX orders two ways for fast lookup.
  const pxByUuid = {};
  const pxByParlayId = {};
  for (const po of pxOrders) {
    const uuid = po.order_uuid || po.orderUuid;
    const pid = po.p_id || po.parlay_id || po.parlayId;
    if (uuid) pxByUuid[uuid] = po;
    if (pid) {
      if (!pxByParlayId[pid]) pxByParlayId[pid] = [];
      pxByParlayId[pid].push(po);
    }
  }

  let checked = 0, ghostsFound = 0, settledFound = 0, orderUuidFilledIn = 0;
  // Phantom-flag age threshold. PX's /parlay/sp/orders/ is paginated and
  // server-side-capped (observed: ~475 rows returned for limit=1000), so
  // absence from a single fetch is NOT reliable evidence of a ghost —
  // recent real confirmations were being misclassified, hiding $20K+ of
  // real deployed risk. Only flag phantom when the order is genuinely
  // old: any real fill should have settled (and been removed from the
  // 'confirmed' set) well within this window.
  const PHANTOM_MIN_AGE_MS = 48 * 60 * 60 * 1000; // 48h
  // Supplementary rule: regardless of confirmedAt age, an order whose
  // every leg's game started > this many ms ago is almost certainly
  // settled or failed on PX. If we still can't find it in PX's paginated
  // list, safe to phantom-flag early. Without this, null-UUID orders
  // that fall outside PX's scan window (orderUuid was never captured
  // because price.confirm.new sometimes omits it) sit in "confirmed"
  // state for hours or days after the games finished.
  // Lowered from 24h → 12h because the previous threshold was missing
  // orders where games finished 16-20h ago (e.g. Minneapolis-based
  // games that tip off ~8pm ET finish ~11pm and the order still sat
  // "confirmed" at 4pm the next day).
  const LEGS_DONE_CUTOFF_MS = 12 * 60 * 60 * 1000; // 12h
  function allLegsDoneOver(order, cutoffMs) {
    const legs = order.legs || (order.meta && order.meta.legs) || [];
    if (legs.length === 0) return false;
    const now = Date.now();
    let latest = null;
    for (const leg of legs) {
      const st = leg.startTime || leg.start_time;
      if (!st) return false; // unknown — don't vote done
      const t = new Date(st).getTime();
      if (isNaN(t)) return false;
      if (latest == null || t > latest) latest = t;
    }
    return latest != null && (now - latest) > cutoffMs;
  }
  // Additional signal: if our game-results checker has already set
  // inferredResult on any leg, that game is DEFINITIVELY over — there's
  // no time-based uncertainty. If that's true AND PX can't find the
  // order, it's a phantom regardless of confirmedAt age.
  function anyLegHasKnownResult(order) {
    const legs = order.legs || (order.meta && order.meta.legs) || [];
    for (const leg of legs) {
      const r = leg.inferredResult
        || leg.settlementStatus
        || leg.settlement_status;
      if (r && r !== 'pending' && r !== 'unknown') return true;
    }
    return false;
  }
  const phantomIds = [];
  let autoCleared = 0;
  for (const order of Object.values(orders)) {
    if (order.status !== 'confirmed') continue;
    // Skip rows we've deliberately orphaned (pre-cutover backlog PX wiped at
    // the 2026-06-16 migration — settlement unrecoverable, terminal-flagged
    // by scripts/_orphan_precutover_confirmed.js). They never reload from DB
    // (loadOrders excludes 'orphaned'), but if one is still in memory from
    // before the orphan write, don't re-process or re-save it as 'confirmed'.
    // The db.saveOrder orphan guard is the real protection; this just avoids
    // wasted work + log noise.
    if (order.meta && order.meta.orphaned) continue;
    // Skip very-fresh confirmations — give the finalize event time to arrive.
    if (order.confirmedAt && (Date.now() - new Date(order.confirmedAt).getTime()) < 60 * 1000) continue;
    checked++;
    const ageMs = order.confirmedAt ? (Date.now() - new Date(order.confirmedAt).getTime()) : Infinity;
    const wasPhantom = !!(order.meta && order.meta.phantom);
    // Un-flag any previously-phantom order that is still within the
    // grace window. The prior version of this function over-flagged
    // under truncated PX responses; this step recovers DB rows that
    // were incorrectly marked in past runs. Preserve phantoms that
    // were set for legs-finished OR leg-result-known reasons — those
    // don't care about confirmedAt age, only about whether games are
    // done.
    const legsDone = allLegsDoneOver(order, LEGS_DONE_CUTOFF_MS);
    const legResultKnown = anyLegHasKnownResult(order);
    if (wasPhantom && ageMs < PHANTOM_MIN_AGE_MS && !legsDone && !legResultKnown) {
      delete order.meta.phantom;
      delete order.meta.phantomReason;
      delete order.meta.phantomMarkedAt;
      autoCleared++;
      // Restore the lifetime-confirmation count — we'd decremented it
      // when flagging; unclearing undoes that.
      if (order.status === 'confirmed') stats.totalConfirmations++;
      db.saveOrder(order).catch(() => {});
    }

    if (order.orderUuid) {
      const px = pxByUuid[order.orderUuid];
      if (px) {
        // PX knows this order. Auto-clear any prior phantom flag.
        if (wasPhantom) {
          delete order.meta.phantom;
          delete order.meta.phantomReason;
          delete order.meta.phantomMarkedAt;
          autoCleared++;
          if (order.status === 'confirmed') stats.totalConfirmations++;
          db.saveOrder(order).catch(() => {});
        }
        // If PX shows it's settled/voided, demote our copy and — critically —
        // run recordSettlement so tracker P&L, runningPnL, and the confirmed
        // list all reflect reality. Previously we only set a flag, so
        // losses silently accumulated as 'confirmed' (PX never emits
        // order.matched for SP losses per Alec's event model).
        const pxStatus = (px.status || '').toLowerCase();
        const pxSettlement = (px.settlement_status || px.settlementStatus || '').toLowerCase();
        if (pxStatus === 'settled' && (pxSettlement === 'won' || pxSettlement === 'lost' || pxSettlement === 'push')) {
          const result = pxSettlement === 'push' ? 'push' : pxSettlement;
          const pxProfit = px.profit != null ? Number(px.profit) : 0;
          log.info('GhostReconcile', `PX settled ${order.parlayId.substring(0,8)} as ${result} (profit=${pxProfit}) — promoting tracker status`);
          // Leg statuses first: recordSettlement reads them (grading basis,
          // void-reduced payout when PX sends no profit).
          for (const pxLeg of (Array.isArray(px.legs) ? px.legs : [])) {
            if (pxLeg.line_id && pxLeg.settlement_status) recordLegSettlement(order.orderUuid, pxLeg, { persist: false });
          }
          _persistIfNotSettled(recordSettlement(order.orderUuid, result, pxProfit) || order);
          settledFound++;
        } else if (pxStatus === 'rejected' || pxStatus === 'failed') {
          // Not a real fill on PX — scrub our confirmed status so it stops
          // inflating Deployed and the Open Positions list.
          log.info('GhostReconcile', `PX ${pxStatus} ${order.parlayId.substring(0,8)} — demoting from confirmed (never a real fill)`);
          order.status = 'rejected';
          order.meta = order.meta || {};
          order.meta.pxRejectedOrFailed = pxStatus;
          order.meta.pxRejectedAt = new Date().toISOString();
          // Strip confirmedStake so Deployed and Open Positions ignore it
          // (status='rejected' is filtered out of those views already, but
          // clearing the stake makes the intent explicit).
          db.saveOrder(order).catch(() => {});
          settledFound++;
        } else if (pxStatus && pxStatus !== 'confirmed' && pxStatus !== 'matched' && pxStatus !== 'pending' && pxStatus !== 'finalized') {
          // Unknown PX status (e.g. 'voided' variants we don't handle) —
          // flag for investigation but don't auto-demote.
          log.info('GhostReconcile', `PX says ${order.parlayId.substring(0,8)} is '${pxStatus}' (settlement=${pxSettlement}) — flagging`);
          order.meta = order.meta || {};
          if (order.meta.pxStatusMismatch !== pxStatus) {   // persist on change only (2026-10-04)
            order.meta.pxStatusMismatch = pxStatus;
            order.meta.pxStatusMismatchAt = new Date().toISOString();
            db.saveOrder(order).catch(() => {});
          }
        }
        // pxStatus === 'finalized' WITHOUT settlement_status = still waiting
        // for outcome → leave as 'confirmed' in our tracker.
      } else if (ageMs >= PHANTOM_MIN_AGE_MS
                 || allLegsDoneOver(order, LEGS_DONE_CUTOFF_MS)
                 || anyLegHasKnownResult(order)) {
        // PX's paginated list didn't return this order AND any of:
        //   (a) order is older than the 48h confirmedAt grace window, OR
        //   (b) every leg's game started >12h ago (so the parlay is long
        //       resolved upstream regardless of confirmedAt age), OR
        //   (c) at least one leg already has a known game result
        //       (inferredResult / settlement_status) — game is over,
        //       further uncertainty is about PX not us.
        const wasAlreadyPhantom = order.meta && order.meta.phantom;
        const reason = ageMs >= PHANTOM_MIN_AGE_MS
          ? 'orderUuid-not-in-px'
          : anyLegHasKnownResult(order)
          ? 'orderUuid-not-in-px-leg-result-known'
          : 'orderUuid-not-in-px-legs-finished';
        phantomIds.push(order.parlayId);
        ghostsFound++;
        // Only touch + persist on a CHANGE (2026-10-04). Re-stamping
        // phantomMarkedAt on every pass made every already-phantom order a
        // "new" row each cycle — thousands of guard reads + upserts per pass,
        // ~47 Supabase req/s, enough to saturate the Small instance.
        if (!(wasAlreadyPhantom && order.meta.phantomReason === reason)) {
          order.meta = order.meta || {};
          order.meta.phantom = true;
          order.meta.phantomReason = reason;
          order.meta.phantomMarkedAt = new Date().toISOString();
          // Decrement the lifetime confirmations stat — this order was
          // counted as confirmed on the way in but we now know it never
          // really was. Matches what fullPxReconcile will do on next run.
          if (!wasAlreadyPhantom && stats.totalConfirmations > 0) {
            stats.totalConfirmations--;
          }
          db.saveOrder(order).catch(() => {});
        }
      }
      // else: absent from PX list but still within grace window — do
      // nothing. Don't flag, don't clear an existing flag.
    } else {
      // No orderUuid yet — try to fill in from PX by parlayId match.
      const candidates = pxByParlayId[order.parlayId] || [];
      if (candidates.length > 0) {
        const pxMatch = candidates[0];
        if (pxMatch.order_uuid) {
          order.orderUuid = pxMatch.order_uuid;
          ordersByUuid[pxMatch.order_uuid] = order.parlayId;
          orderUuidFilledIn++;
          // Found in PX — also auto-clear any stale phantom flag.
          if (wasPhantom) {
            delete order.meta.phantom;
            delete order.meta.phantomReason;
            delete order.meta.phantomMarkedAt;
            autoCleared++;
            if (order.status === 'confirmed') stats.totalConfirmations++;
          }
          db.saveOrder(order).catch(() => {});
        }
        continue;
      }
      // No match at all. Flag phantom on any of:
      //   (a) confirmedAt is beyond the 48h grace window, OR
      //   (b) all legs' games have concluded (>12h past their start), OR
      //   (c) at least one leg already has a known game result — games
      //       are done regardless of time, and the order isn't on PX.
      if (ageMs >= PHANTOM_MIN_AGE_MS
          || allLegsDoneOver(order, LEGS_DONE_CUTOFF_MS)
          || anyLegHasKnownResult(order)) {
        const wasAlreadyPhantom = order.meta && order.meta.phantom;
        const reason = ageMs >= PHANTOM_MIN_AGE_MS
          ? 'no-uuid-and-no-px-match'
          : anyLegHasKnownResult(order)
          ? 'no-uuid-leg-result-known'
          : 'no-uuid-legs-finished';
        phantomIds.push(order.parlayId);
        ghostsFound++;
        // Only touch + persist on a CHANGE (see the uuid branch above).
        if (!(wasAlreadyPhantom && order.meta.phantomReason === reason)) {
          order.meta = order.meta || {};
          order.meta.phantom = true;
          if (!wasAlreadyPhantom && stats.totalConfirmations > 0) {
            stats.totalConfirmations--;
          }
          order.meta.phantomReason = reason;
          order.meta.phantomMarkedAt = new Date().toISOString();
          db.saveOrder(order).catch(() => {});
        }
      }
    }
  }
  // Second pass: rejected → confirmed recovery (the accept-POST-failed
  // drift backstop). Walks orders our local state has as 'rejected' and
  // checks whether PX actually has them booked. If so, call
  // importPxBookedOrder to flip status back to 'confirmed' and rebuild
  // exposure. Catches the case where verifyAcceptUnknown's retry window
  // (3s/15s/60s) timed out before PX finalized — without this loop those
  // parlays sit forever as locally-rejected while PX reports them in
  // /px-positions, causing the All Quotes vs Open Positions mismatch.
  //
  // Scope guards:
  //   - Only consider rejections from the accept/confirm path (rejection
  //     reason starts with 'accept-POST-failed:' or contains 'PX state').
  //     We do NOT auto-import rejections from local risk/correlation/etc.
  //     declines — those were intentional and must stay rejected even if
  //     PX somehow booked them in a sandbox/race scenario.
  //   - Only flip if PX shows the order as actually booked (tbd/finalized
  //     or settled won/lost/push) — never on 'requested', 'cancelled', etc.
  //   - Skip if rejectedAt is younger than the verify-retry window so we
  //     don't race verifyAcceptUnknown's own retries.
  let rejectedRecovered = 0;
  const RECOVERY_MIN_AGE_MS = 90 * 1000; // > final 60s verify retry, with margin
  const ACCEPT_REJECT_PREFIX = /^accept-POST-failed:/i;
  for (const order of Object.values(orders)) {
    if (order.status !== 'rejected') continue;
    if (!order.rejectedAt) continue;
    if ((Date.now() - new Date(order.rejectedAt).getTime()) < RECOVERY_MIN_AGE_MS) continue;
    const reason = order.rejectionReason || '';
    if (!ACCEPT_REJECT_PREFIX.test(reason) && !/PX state/i.test(reason)) continue;
    // Find PX's record. Prefer orderUuid if we have one, fall back to parlayId.
    let pxMatch = null;
    if (order.orderUuid && pxByUuid[order.orderUuid]) {
      pxMatch = pxByUuid[order.orderUuid];
    } else if (pxByParlayId[order.parlayId] && pxByParlayId[order.parlayId].length > 0) {
      pxMatch = pxByParlayId[order.parlayId][0];
    }
    if (!pxMatch) continue;
    const pxStatus = (pxMatch.status || '').toLowerCase();
    const pxSettlement = (pxMatch.settlement_status || pxMatch.settlementStatus || '').toLowerCase();
    const isBooked = pxStatus === 'finalized'
      || pxStatus === 'matched'
      || pxStatus === 'confirmed'
      || pxSettlement === 'tbd'
      || pxSettlement === 'won'
      || pxSettlement === 'lost'
      || pxSettlement === 'push';
    if (!isBooked) continue;
    const uuid = order.orderUuid || pxMatch.order_uuid || pxMatch.orderUuid;
    const stake = pxMatch.confirmed_stake != null ? Number(pxMatch.confirmed_stake)
      : (order.confirmedStake != null ? Number(order.confirmedStake) : null);
    const odds = pxMatch.confirmed_odds != null ? Number(pxMatch.confirmed_odds)
      : (order.confirmedOdds != null ? Number(order.confirmedOdds) : null);
    log.warn('GhostReconcile', `Rejected→Confirmed recovery: ${order.parlayId.substring(0,8)} (reason="${reason}", PX status=${pxStatus}/${pxSettlement}) — importing`);
    const result = importPxBookedOrder(order.parlayId, uuid, stake, odds);
    if (result && result.ok) {
      rejectedRecovered++;
      // If PX has it settled too, record the settlement so P&L is captured.
      if (pxSettlement === 'won' || pxSettlement === 'lost' || pxSettlement === 'push') {
        const profit = pxMatch.profit != null ? Number(pxMatch.profit) : 0;
        for (const pxLeg of (Array.isArray(pxMatch.legs) ? pxMatch.legs : [])) {
          if (pxLeg.line_id && pxLeg.settlement_status) recordLegSettlement(uuid, pxLeg, { persist: false });
        }
        _persistIfNotSettled(recordSettlement(uuid, pxSettlement, profit) || orders[ordersByUuid[uuid]]);
      }
    }
  }

  const elapsedMs = Date.now() - startedAt;
  log.info('GhostReconcile', `Checked ${checked} confirmed orders in ${elapsedMs}ms — ghosts: ${ghostsFound}, auto-cleared phantoms: ${autoCleared}, orderUuids filled in: ${orderUuidFilledIn}, PX-status-mismatches: ${settledFound}, rejected-recovered: ${rejectedRecovered}`);
  return { checked, ghostsFound, autoCleared, orderUuidFilledIn, settledFound, rejectedRecovered, phantomIds, elapsedMs };
}

/**
 * One-time historical cleanup for the Apr 25, 2026 false-fill bug
 * (recordMatchedParlay was promoting status='confirmed' on every
 * order.matched broadcast, including ones where another SP won at a
 * different price). Walks all DB rows with status='confirmed' and no
 * order_uuid, and reverts to status='rejected' the ones whose
 * confirmed_odds prove the broadcast was for someone else's price.
 *
 * Test: real wins have confirmed_odds = -offered_odds (sign-flipped,
 * same magnitude — handleConfirm path or self-matched). False fills
 * have confirmed_odds = -matched_odds where matched_odds was the
 * WINNING SP's price, so |confirmed + offered| > tolerance.
 *
 * Conservative: skips rows missing either offered_odds or
 * confirmed_odds, and rows where the sign-flip test passes (real
 * wins). Marks reverted rows with meta.matchedByOtherSp and
 * meta.falseConfirmCleanedAt for audit.
 *
 * @param {object} opts
 * @param {boolean} opts.dryRun - default true; if false, writes to DB
 * @param {string} opts.fromIso - default 30 days ago
 * @param {string} opts.toIso - default now
 * @returns {Promise<object>} { dryRun, scanned, candidates, reverted, skipped, samples }
 */
async function cleanFalseConfirms(opts = {}) {
  const dryRun = opts.dryRun !== false; // default true — must explicitly pass false to write
  // Cap writes per call so a large backlog cannot exceed the HTTP proxy
  // timeout. The caller loops until `remaining` is 0; reverted rows no longer
  // match status='confirmed', so repeat calls are idempotent.
  const limit = opts.limit != null ? Math.max(1, Number(opts.limit)) : Infinity;
  const toIso = opts.toIso || new Date().toISOString();
  const fromIso = opts.fromIso || new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
  const ODDS_TOL = 5;

  const dbClient = db.getClient ? db.getClient() : null;
  if (!dbClient) {
    return { error: 'no DB client', dryRun, scanned: 0, candidates: 0, reverted: 0 };
  }

  // Pull ONLY the candidate rows, filtered server-side.
  //
  // This previously used loadOrdersInDateRange(maxRows: 50000) and filtered in
  // memory. That scan could not finish inside Railway's proxy timeout: on
  // 2026-08-31 a 95-day dry run died at "upstream error" with zero rows
  // examined, and even a 7-day window timed out — the window size was never
  // the problem, the 50k-row load was. The targeted query returns the ~754
  // actual candidates in seconds.
  //
  // The in-memory status/order_uuid guards below are now redundant but are
  // deliberately KEPT: they are the safety predicate for a destructive write,
  // and they must not depend on the query staying correct.
  const rows = [];
  {
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await dbClient
        .from('parlay_orders')
        .select('*')
        .eq('status', 'confirmed')
        .is('order_uuid', null)
        .gte('confirmed_at', fromIso)
        .lte('confirmed_at', toIso)
        .order('confirmed_at', { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) throw new Error(`candidate query failed: ${error.message}`);
      rows.push(...(data || []));
      if (!data || data.length < PAGE) break;
    }
  }
  let scanned = 0, candidates = 0, reverted = 0, skipped = 0;
  const samples = [];
  const skipReasons = { missingOdds: 0, hasOrderUuid: 0, notConfirmed: 0, isRealWin: 0 };

  for (const row of rows) {
    scanned++;
    if (row.status !== 'confirmed') { skipReasons.notConfirmed++; skipped++; continue; }
    if (row.order_uuid) { skipReasons.hasOrderUuid++; skipped++; continue; }
    if (row.offered_odds == null || row.confirmed_odds == null) {
      skipReasons.missingOdds++; skipped++; continue;
    }
    const sumAbs = Math.abs(Number(row.offered_odds) + Number(row.confirmed_odds));
    if (sumAbs <= ODDS_TOL) {
      // Sign-flipped within tolerance — real win, leave alone.
      skipReasons.isRealWin++; skipped++; continue;
    }

    // False fill: confirmed_odds is some other SP's (negated) price.
    candidates++;
    if (samples.length < 10) {
      samples.push({
        parlayId: row.parlay_id,
        offered: Number(row.offered_odds),
        confirmed: Number(row.confirmed_odds),
        sumAbs,
        confirmedAt: row.confirmed_at,
      });
    }

    if (!dryRun && reverted >= limit) { continue; }   // counted as a candidate, left for the next call
    if (!dryRun) {
      const newMeta = {
        ...(row.meta || {}),
        matchedByOtherSp: {
          observedAt: row.confirmed_at || new Date().toISOString(),
          matchedOdds: -Number(row.confirmed_odds), // back-derive bettor-side
          ourOfferedOdds: Number(row.offered_odds),
          oddsDelta: (-Number(row.confirmed_odds)) - Number(row.offered_odds),
        },
        // The update below nulls confirmed_stake; keep it here so this row is
        // reversible on its own rather than only from an external backup.
        falseConfirmPriorConfirmedStake: row.confirmed_stake,
        falseConfirmCleanedAt: new Date().toISOString(),
        falseConfirmCleanupReason: `confirmed_odds (${row.confirmed_odds}) + offered_odds (${row.offered_odds}) = ${(Number(row.confirmed_odds) + Number(row.offered_odds))} — not sign-flipped, was another SP's price`,
      };
      const { error } = await dbClient
        .from('parlay_orders')
        .update({
          status: 'rejected',
          confirmed_odds: null,
          confirmed_stake: null,
          confirmed_at: null,
          meta: newMeta,
        })
        .eq('parlay_id', row.parlay_id)
        .eq('status', 'confirmed');   // never clobber a row that changed under us
      if (error) {
        log.warn('CleanFalseConfirms', `update ${row.parlay_id} failed: ${error.message}`);
      } else {
        reverted++;
        // Sync in-memory tracker if present
        const memOrder = orders[row.parlay_id];
        if (memOrder) {
          memOrder.status = 'rejected';
          memOrder.confirmedOdds = null;
          memOrder.confirmedStake = null;
          memOrder.confirmedAt = null;
          memOrder.meta = newMeta;
        }
      }
    }
  }

  log.info('CleanFalseConfirms', `${dryRun ? '[DRY-RUN] ' : ''}scanned=${scanned} candidates=${candidates} reverted=${reverted} skipped=${skipped} (realWins=${skipReasons.isRealWin}, missingOdds=${skipReasons.missingOdds}, hasUuid=${skipReasons.hasOrderUuid}, notConfirmed=${skipReasons.notConfirmed})`);

  return {
    dryRun, fromIso, toIso, scanned, candidates, reverted, skipped, skipReasons, samples,
    remaining: dryRun ? candidates : Math.max(0, candidates - reverted),
  };
}

module.exports = {
  applyEvCalibration,
  recalibrateEv,
  _isPxFill,
  _shouldImportPxOrder,
  recordQuote,
  updateOrderLatency,
  getRecentLatencyRecords,
  recordConfirmation,
  recordRejection,
  sweepOpenOrdersByCreator,
  recordFinalized,
  recordSettlement,
  computeVoidAdjustedFairProb,
  __refreshVoidAdjustedForTest: _refreshVoidAdjusted,
  recordLegSettlement,
  pollOrderSettlements,
  checkSettlementDrift,
  getDriftState,
  checkLegResults,
  revertBogusSettlements,
  reconcileSettlements,
  fullPxReconcile,
  reconcileGhostConfirmed,
  cleanFalseConfirms,
  // Read-only snapshot of the in-memory declineStats counters. Used by
  // /prop-opportunity to surface the unknownLegCategories.player_prop
  // byPropType breakdown without exporting the mutable object directly.
  getDeclineStatsSnapshot: () => ({
    total: declineStats.total,
    reasons: { ...declineStats.reasons },
    unknownLegCategories: declineStats.unknownLegCategories,
  }),
  // Pull a flat, time-ordered list of player_prop legs from the rolling
  // recentDeclineEvents log for the dashboard's Player Prop Flow card.
  // Each entry is one prop leg (a single declined parlay can produce
  // multiple entries when several of its legs are props). Filterable by
  // sport and propType so the operator can drill into MLB-only or
  // pitcher-K-only flow without scanning the whole stream client-side.
  //
  // opts: { sport?: string, propType?: string, limit?: number, sinceMs?: number }
  // Returns newest first (matches recentDeclineEvents push order in reverse).
  getRecentPropFlow: (opts = {}) => {
    const limit = Math.min(opts.limit || 200, 2000);
    const events = declineStats.recentDeclineEvents || [];
    const out = [];
    // Walk newest-first by iterating in reverse
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (opts.sinceMs && new Date(ev.time).getTime() < opts.sinceMs) break;
      const cats = ev.unknownCategories || [];
      for (const c of cats) {
        if (c.category !== 'player_prop') continue;
        if (opts.sport && c.sport !== opts.sport) continue;
        if (opts.propType && c.propType !== opts.propType) continue;
        out.push({
          time: ev.time,
          parlayId: ev.parlayId,
          sport: c.sport,
          eventName: c.eventName,
          marketName: c.marketName,
          propType: c.propType, // null for non-MLB sports
          line: c.line,
          isKnownEvent: c.isKnownEvent,
          resolveReason: c.resolveReason,
        });
        if (out.length >= limit) return out;
      }
    }
    return out;
  },
  backfillUnknownSports,
  backfillFromExport,
  deleteUnknownSettledOrders,
  deleteOrdersByParlayIds,
  findByParlayId,
  evictStaleQuotes,
  startQuoteEviction,
  getQuoteEvictionStats,
  getOrderCount,
  getOpenConfirmedOrders,
  getEvLiveCandidates,
  isEvVoid,
  voidOrderEv,
  getConfirmedOrdersSince,
  getEvFillLiveCurve,
  getCreatorLegStackCount,
  findByOrderUuid,
  overrideLegResult,
  getTotalPortfolioRisk,
  getTotalToWin,
  // Exposed so /px-positions can apply the same stale/phantom filter
  // that getTotalPortfolioRisk uses — keeps the Open Positions table's
  // sum of My Risk aligned with the Deployed figure on the dashboard.
  isOrderStalePhantom,
  getGameExposureSnapshot,
  checkGameExposure,
  checkLegExposure,
  reserveConfirmingLegRisk,
  releaseConfirmingLegRisk,
  reserveConfirmingExposure,
  releaseConfirmingExposure,
  getExposureHeadroom,
  legExposureKey,
  buildOpenLegRiskMap,
  getPendingLegRisk,
  getSeriesEventRisk,
  checkSeriesExposure,
  getElectionRiskByRace,
  checkPitcherExposure,
  getPitcherExposureSnapshot,
  checkPlayerExposure,
  checkPropLeagueExposure,
  // Test seam for test/prop-league-exposure.test.js. The league cap sums the
  // LIVE per-player book, so the only honest way to test 'many players, each
  // individually small' is to stand a book up. Returns a restore function.
  __testSetPlayerExposure(entries) {
    const prev = { ...playerExposure };
    for (const k of Object.keys(playerExposure)) delete playerExposure[k];
    Object.assign(playerExposure, entries || {});
    return () => {
      for (const k of Object.keys(playerExposure)) delete playerExposure[k];
      Object.assign(playerExposure, prev);
    };
  },
  getPlayerExposureSnapshot,
  checkConcurrentMarketExposure,
  getConcurrentMarketExposureSnapshot,
  playerKeyForLeg,
  getRecentOrders,
  // Sign-convention helpers — exported for test/odds-tie-sign.test.js, which
  // pins the tie test against real production values.
  __isOddsTie: _isOddsTie,
  __toBettorSideOdds: _toBettorSideOdds,
  getRoiWindow,
  getDailyPnLFromMemory,
  getDailyVolumeFromMemory,
  _rollupDailyPnL,
  _rollupDailyVolume,
  getEvCurve,
  getEvLeakSummary,
  getClvBySport,
  closedHoleOf,
  getVoidAdjustedCalibration,
  getStats,
  getPnLBySport,
  getExposureForTeam,
  checkExposureLimits,
  getExposureSnapshot,
  buildPendingReservation,
  reservePending,
  releasePending,
  getPendingTeamRisk,
  getPendingGameRisk,
  getPendingReservationsForGame,
  getRecentDeclineSnapshotsForGame,
  checkRecentDuplicate,
  recordParlaySignature,
  releaseQuoteReservations,
  recordMatchedParlay,
  getMatchedParlays: () => matchedParlays,
  _unknownSportsForWire,
  pruneUnknownSports,
  recordDecline,
  recordUnsupportedMarket,
  importPxBookedOrder,
  markAcceptUnknown,
  sweepGhostOrders,
  getMarketIntel,
  getPersistentRollup7d,
  refreshPersistentRollup7d,
  startPersistentRollupRefresher,
  getAlerts,
  getRecentRejects: (limit = 100) => rejectStats.recent.slice(0, Math.max(1, Math.min(limit, 100))),
  getExposureLimitStats,
  recordExposureRejection,
  refreshLiveOdds,
  refreshPreGameOdds,
  rebuildAllExposure,
  enrichReconstructedOrders,
  enrichReconstructedFromPx,
  enrichOpenPositionsFromAffiliate,
  loadFromDb,
  getDbHydrationState,
  backfillFillBucketEvents,
  // Exposed for /px-positions endpoint — lets it enrich PX-open orders
  // with tracker-held leg data without duplicating the uuid lookup.
  getOrderByUuid: (uuid) => {
    const pid = ordersByUuid[uuid];
    return pid ? orders[pid] : null;
  },
  backfillGolfMetadata,
  backfillSgpCorrelation,
};

/**
 * Backfill SGP correlation factor on legacy parlays.
 *
 * Pre-fix (pricer.js commit before 2026-05-07), the SGP correlation factor
 * block was gated to `pricedLegs.length === 2`. Multi-leg parlays containing
 * a 2-leg SGP component (e.g. 5-leg parlay with Cavs ML + CLE@DET Over 216
 * sharing pxEventId) skipped the boost, so fairParlayProb was the un-boosted
 * naive product. Dashboard Theo Edge / EV columns then overstated by ~9pp /
 * ~6× respectively (verified on parlay 019e0334-… 2026-05-07).
 *
 * This walk recomputes the correlation factor per the new pricer logic
 * (any-length parlay, multiplicative across SGP components) and applies it
 * to fairParlayProb on any order where it would be > 1 and isn't already
 * baked in. Idempotent — orders with meta.sgpBackfilledAt are skipped.
 *
 * Returns { scanned, eligible, updated, errors }.
 */
async function backfillSgpCorrelation({ dryRun = false } = {}) {
  const { config } = require('../config');
  const byCombo = config.pricing.sgpCorrelationByCombo || {};
  const sgpPosLegacy = config.pricing.sgpCorrelationPositive || 1;

  function detectFactor(legs) {
    // Mirrors the pricer.js any-length detection. Returns
    // { factor, combos } where factor is the multiplicative correlation
    // factor (1 if no SGP components detected).
    const eventLegs = {};
    for (const l of legs) {
      const eid = l.pxEventId || l.lineInfo?.pxEventId;
      if (!eid) continue;
      if (!eventLegs[eid]) eventLegs[eid] = [];
      eventLegs[eid].push(l);
    }
    let factor = 1;
    const combos = [];
    for (const evLegs of Object.values(eventLegs)) {
      if (evLegs.length !== 2) continue;
      let s = null, t = null, m = null;
      for (const l of evLegs) {
        const mt = l.market || l.marketType;
        if (mt === 'spread') s = l;
        else if (mt === 'total') t = l;
        else if (mt === 'moneyline') m = l;
      }
      let combo = null;
      if (s && t) combo = 'spread_total';
      else if (m && t) combo = 'ml_total';
      if (!combo) continue;
      // Football: the MEASURED direction-aware table wins, exactly as in
      // priceParlay — including 1.00. Without this, a CFB opposite-direction or
      // NFL ticket stored at 1.00 was re-priced off the generic grid (1.15) by a
      // manual backfill run (review 2026-09-27).
      const sideLeg = s || m;
      const fb = require('./football-sgp-correlation').footballSgpFactor({
        sport: sideLeg.sport || sideLeg.lineInfo?.sport,
        combo,
        spreadLine: s ? Number(s.line ?? s.lineInfo?.line) : undefined,
        totalSelection: String(t.selection || t.lineInfo?.oddsApiSelection || t.lineInfo?.selection || '').toLowerCase(),
      });
      if (fb) {
        if (fb.factor !== 1) { combos.push(combo); factor *= fb.factor; }
        continue;
      }
      combos.push(combo);
      let f = 1;
      if (byCombo[combo] != null) f = byCombo[combo];
      else if (combo === 'spread_total') f = sgpPosLegacy;
      // Same >= 1.00 floor as the pricer's grid lookup (2026-09-27): a grid
      // factor below 1 must never lower a stored fair below independent.
      if (f < 1) f = 1;
      factor *= f;
    }
    return { factor, combos };
  }

  let scanned = 0, eligible = 0, updated = 0, errors = 0;
  const sample = [];
  const pending = [];
  for (const [parlayId, order] of Object.entries(orders)) {
    scanned++;
    const meta = order.meta || {};
    if (meta.sgpBackfilledAt) continue;       // already backfilled
    if (!meta.isSGP) continue;                 // non-SGP parlays unaffected
    const legs = order.legs || meta.legs || [];
    if (!Array.isArray(legs) || legs.length < 2) continue;

    const { factor, combos } = detectFactor(legs);
    if (factor === 1) continue;                // no detectable SGP component

    // If existing meta.sgpCorrelationFactor matches the new factor, the
    // boost is already baked in — skip (e.g. 2-leg SGPs priced under the
    // old gate that already got the right factor).
    const existing = Number(meta.sgpCorrelationFactor);
    if (Number.isFinite(existing) && Math.abs(existing - factor) < 1e-6) continue;

    eligible++;
    const before = Number(order.fairParlayProb);
    if (!Number.isFinite(before) || before <= 0 || before >= 1) continue;

    // If existing factor is some OTHER non-1 value (rare — e.g., a
    // pre-existing K-prop boost), we'd be double-applying. The
    // K-prop+ML carve-out already lives on a separate flag
    // (isKpropMlSameTeamSGP / sgpPropMlCorrBoost), but its factor is
    // baked into fairParlayProb without being reflected in
    // sgpCorrelationFactor. Detect it to avoid double-apply: if existing
    // is 1 (or undefined) we're safe; otherwise skip and log.
    if (Number.isFinite(existing) && existing !== 1) {
      log.warn('SgpBackfill', `Skipping ${parlayId} — existing sgpCorrelationFactor=${existing} (new would be ${factor}); manual review needed`);
      continue;
    }

    const after = Math.max(0.001, Math.min(0.99, before * factor));
    if (sample.length < 8) {
      sample.push({
        parlayId, combos,
        fairBefore: Number(before.toFixed(6)),
        fairAfter: Number(after.toFixed(6)),
        factor: Number(factor.toFixed(4)),
        legs: legs.length,
      });
    }

    if (!dryRun) {
      order.fairParlayProb = after;
      order.meta = order.meta || {};
      order.meta.fairParlayProb = after;
      order.meta.sgpCorrelationFactor = factor;
      order.meta.sgpCorrelationCombo = combos[0] || meta.sgpCorrelationCombo || null;
      order.meta.sgpBackfilledAt = new Date().toISOString();
      order.meta.sgpBackfillBefore = before;
      pending.push(db.saveOrder(order).then(() => { updated++; }).catch(err => {
        errors++;
        log.warn('SgpBackfill', `saveOrder failed for ${parlayId}: ${err.message}`);
      }));
    } else {
      updated++;
    }
  }
  if (pending.length) await Promise.all(pending);

  return { scanned, eligible, updated, errors, dryRun, sample };
}

/**
 * Walk all in-memory orders, find ones flagged meta.reconstructed=true with
 * missing team names, and enrich them from the current lineManager index.
 * Persists enriched versions back to DB.
 */
async function enrichReconstructedOrders() {
  const lineManager = require('./line-manager');
  let enriched = 0;
  let scanned = 0;
  const pending = []; // awaited saves so callers know the DB has actually been updated

  // Pre-fetch line_cache for unresolved lineIds (same pattern as fullPxReconcile).
  // The lineManager only has CURRENT lines; line_cache has historical data.
  const unresolvedLineIds = new Set();
  for (const order of Object.values(orders)) {
    const legs = order.legs || order.meta?.legs || [];
    const needsEnrichment = legs.some(l => !l.team || l.team === '?' || l.team === 'unknown');
    if (!needsEnrichment) continue;
    for (const l of legs) {
      if (l.lineId && !lineManager.lookupLine(l.lineId)) unresolvedLineIds.add(l.lineId);
    }
  }
  let lineCacheFallback = {};
  if (unresolvedLineIds.size > 0) {
    try {
      lineCacheFallback = await db.loadLineCacheBulk([...unresolvedLineIds]);
      if (Object.keys(lineCacheFallback).length > 0) {
        log.info('Orders', `enrichReconstructedOrders: pre-fetched ${Object.keys(lineCacheFallback).length}/${unresolvedLineIds.size} from line_cache`);
      }
    } catch (err) {
      log.warn('Orders', `enrichReconstructedOrders: line_cache pre-fetch failed: ${err.message}`);
    }
  }

  for (const order of Object.values(orders)) {
    const legs = order.legs || order.meta?.legs || [];
    // Check if any leg has '?' or null team (reconstructed signature)
    const needsEnrichment = legs.some(l => !l.team || l.team === '?' || l.team === 'unknown');
    if (!needsEnrichment) continue;
    scanned++;
    let changed = false;
    const newLegs = legs.map(l => {
      const info = (l.lineId ? lineManager.lookupLine(l.lineId) : null) || lineCacheFallback[l.lineId] || null;
      const eventName = l.pxEventId ? lineManager.getEventName(l.pxEventId) : null;
      if (!info && !eventName) return l; // nothing new to add
      let team = info?.teamName || l.team;
      if (!info && eventName) team = eventName;
      if (info?.marketType === 'total' && info?.homeTeam && info?.awayTeam) {
        team = `${team} (${info.awayTeam} @ ${info.homeTeam})`;
      }
      if (team && team !== '?' && team !== l.team) changed = true;
      return {
        ...l,
        team: team || l.team,
        teamName: info?.teamName || l.teamName || team,
        sport: info?.sport || info?.oddsApiSport || l.sport || 'unknown',
        market: info?.marketType || l.market,
        marketType: info?.marketType || l.marketType,
        selection: info?.selection || info?.oddsApiSelection || l.selection,
        homeTeam: info?.homeTeam || l.homeTeam,
        awayTeam: info?.awayTeam || l.awayTeam,
        pxEventName: eventName || info?.pxEventName || l.pxEventName,
        startTime: info?.startTime || l.startTime,
      };
    });
    if (changed) {
      order.legs = newLegs;
      if (order.meta) order.meta.legs = newLegs;
      enriched++;
      // Queue the save and actually await it later. Using fire-and-forget
      // here meant restarts could discard enrichment before it hit Supabase,
      // which is exactly how the Team Exposure table kept ending up empty.
      pending.push(db.saveOrder(order).catch(err => {
        log.warn('Orders', `enrichReconstructedOrders: saveOrder failed for ${order.parlayId}: ${err.message}`);
      }));
    }
  }
  // Wait for every queued save to settle before returning so callers
  // (e.g. startup) can trust the DB reflects the enriched in-memory state.
  if (pending.length > 0) await Promise.all(pending);
  log.info('Orders', `Enrichment: scanned ${scanned} orders with unresolved legs, enriched ${enriched}, persisted ${pending.length}`);
  return { scanned, enriched, persisted: pending.length };
}

/**
 * Resolve open/in-progress orders via PX's /partner/affiliate/* endpoints.
 *
 * This is the PRIMARY enrichment path for confirmed orders. It replaces the
 * per-event enrichReconstructedFromPx loop with two bulk calls:
 *
 *   1) GET /partner/affiliate/get_tournaments              (cached dictionary)
 *   2) GET /partner/affiliate/get_sport_events?event_ids=… (home/away teams,
 *      start time, sport/tournament names — all keyed by sport_event_id)
 *   3) GET /partner/affiliate/get_multiple_markets?event_ids=…
 *      (market display_name + selections[] with line_id → team/selection
 *      mapping)
 *
 * For each confirmed order whose legs have team='?', it:
 *   • Resolves pxEventId → home/away team + start time + sport
 *   • Resolves lineId → team + market type + selection + line via
 *     parseMarketSelections
 *   • Awaits the DB save so the enrichment survives restarts
 *   • Calls rebuildAllExposure() so the Team/Game Exposure tables reflect
 *     the newly-resolved data without requiring a separate manual step
 *
 * Returns counters for visibility into how well the affiliate endpoints
 * cover the current order book.
 */
async function enrichOpenPositionsFromAffiliate() {
  const px = require('./prophetx');

  // ---- 1) collect work set ----
  const eventIds = new Set();
  const targetOrders = [];
  for (const order of Object.values(orders)) {
    const legs = order.legs || order.meta?.legs || [];
    const needsEnrichment = legs.some(
      l => !l.team || l.team === '?' || l.team === 'unknown' || !l.homeTeam || !l.startTime
    );
    if (!needsEnrichment) continue;
    targetOrders.push(order);
    for (const l of legs) {
      const eid = l.pxEventId || l.sport_event_id;
      if (eid) eventIds.add(eid);
    }
  }
  if (eventIds.size === 0) {
    return { targetOrders: 0, eventsRequested: 0, eventsResolved: 0, lineIdsResolved: 0, enriched: 0 };
  }

  // ---- 2) load tournament dictionary (small, one call) ----
  const tournaments = {}; // tournament_id → { name, sportName }
  try {
    const list = await px.fetchAffiliateTournaments();
    for (const t of list || []) {
      tournaments[t.id] = { name: t.name, sportName: t.sport?.name };
    }
    log.info('Affiliate', `Loaded ${Object.keys(tournaments).length} tournaments`);
  } catch (err) {
    log.warn('Affiliate', `get_tournaments failed: ${err.message} — continuing without tournament dict`);
  }

  // ---- 3) bulk-fetch sport events (home/away, start time, sport/tournament) ----
  const idList = [...eventIds];
  const CHUNK = 100; // generous — URL length for 100 ids is ~900 bytes
  const eventInfo = {}; // eventId → { name, homeTeam, awayTeam, scheduled, sportName, tournamentName, tournamentId }
  let sportEventsFetched = 0;
  for (let i = 0; i < idList.length; i += CHUNK) {
    const chunk = idList.slice(i, i + CHUNK);
    try {
      const seList = await px.fetchAffiliateSportEvents({ eventIds: chunk });
      for (const se of seList || []) {
        const home = (se.competitors || []).find(c => c.side === 'home');
        const away = (se.competitors || []).find(c => c.side === 'away');
        eventInfo[se.event_id] = {
          name: se.name || se.display_name,
          homeTeam: home?.display_name || home?.name || null,
          awayTeam: away?.display_name || away?.name || null,
          scheduled: se.scheduled,
          sportName: se.sport_name,
          tournamentName: se.tournament_name,
          tournamentId: se.tournament_id,
        };
        sportEventsFetched++;
      }
    } catch (err) {
      log.warn('Affiliate', `get_sport_events chunk ${i}-${i + chunk.length} failed: ${err.message}`);
    }
  }
  log.info('Affiliate', `Resolved ${sportEventsFetched}/${idList.length} sport events`);

  // ---- 4) bulk-fetch markets (line_id → team/selection/market type) ----
  const lineIdInfo = {}; // lineId → { teamName, marketType, selection, line }
  let marketsChunks = 0;
  for (let i = 0; i < idList.length; i += CHUNK) {
    const chunk = idList.slice(i, i + CHUNK);
    try {
      const bulk = await px.fetchAffiliateMultipleMarkets(chunk);
      // Shape is { event_id: [market, ...] }. Keys are stringified ids.
      for (const [eid, marketList] of Object.entries(bulk || {})) {
        if (!Array.isArray(marketList)) continue;
        for (const market of marketList) {
          if (!['moneyline', 'spread', 'total', 'team_total'].includes(market.type)) continue;
          let parsed;
          try { parsed = px.parseMarketSelections(market); }
          catch (e) { continue; }
          for (const sel of parsed || []) {
            if (!sel.lineId) continue;
            lineIdInfo[sel.lineId] = {
              teamName: sel.teamName,
              marketType: sel.marketType,
              selection: sel.selection,
              line: sel.line,
              competitorId: sel.competitorId,
            };
          }
        }
      }
      marketsChunks++;
    } catch (err) {
      log.warn('Affiliate', `get_multiple_markets chunk ${i}-${i + chunk.length} failed: ${err.message}`);
    }
  }
  log.info('Affiliate', `Resolved ${Object.keys(lineIdInfo).length} line_ids across ${marketsChunks} chunks`);

  // ---- 4b) fallback: check persistent line_cache for any unresolved line_ids ----
  const unresolvedLineIds = [];
  for (const order of targetOrders) {
    const legs = order.legs || order.meta?.legs || [];
    for (const l of legs) {
      if (l.lineId && !lineIdInfo[l.lineId]) unresolvedLineIds.push(l.lineId);
    }
  }
  if (unresolvedLineIds.length > 0) {
    const unique = [...new Set(unresolvedLineIds)];
    try {
      const cached = await db.loadLineCacheBulk(unique);
      const cacheHits = Object.keys(cached).length;
      if (cacheHits > 0) {
        for (const [lid, info] of Object.entries(cached)) {
          lineIdInfo[lid] = {
            teamName: info.teamName,
            marketType: info.marketType,
            selection: info.selection || info.oddsApiSelection,
            line: info.line,
            competitorId: info.competitorId,
            // Carry homeTeam/awayTeam/sport/startTime from line_cache so
            // step 5 can use them when the PX affiliate endpoint doesn't
            // return data for expired/historical events (the primary cause
            // of "? @ ?" and "Event XXXXXXX" in the exposure tables).
            homeTeam: info.homeTeam || null,
            awayTeam: info.awayTeam || null,
            sport: info.sport || info.oddsApiSport || null,
            startTime: info.startTime || null,
            pxEventName: info.pxEventName || null,
          };
        }
        log.info('Affiliate', `Resolved ${cacheHits}/${unique.length} additional line_ids from Supabase line_cache`);
      }
    } catch (err) {
      log.warn('Affiliate', `loadLineCacheBulk failed: ${err.message}`);
    }
  }

  // ---- 4c) backfill eventInfo from line_cache hits ----
  // When the PX affiliate endpoint doesn't return data for historical events
  // (returns 404 for expired events), the eventInfo map has gaps. Line_cache
  // stores homeTeam/awayTeam/startTime per line, so we can reconstruct event
  // info from any resolved line that references the event.
  for (const [, info] of Object.entries(lineIdInfo)) {
    if (!info.homeTeam && !info.awayTeam) continue;
    // Find which event(s) this line belongs to and backfill eventInfo
    for (const order of targetOrders) {
      const legs = order.legs || order.meta?.legs || [];
      for (const l of legs) {
        if (l.lineId !== undefined && lineIdInfo[l.lineId] === info) {
          const eid = l.pxEventId || l.sport_event_id;
          if (eid && !eventInfo[eid] && (info.homeTeam || info.awayTeam)) {
            eventInfo[eid] = {
              name: info.pxEventName || `${info.awayTeam || '?'} @ ${info.homeTeam || '?'}`,
              homeTeam: info.homeTeam,
              awayTeam: info.awayTeam,
              scheduled: info.startTime,
              sportName: info.sport,
            };
          }
        }
      }
    }
  }

  // ---- 4d) direct event-ID lookup in line_cache ----
  // For events STILL unresolved (lineId not in line_cache either — e.g.
  // the specific line was never registered but another line for the same
  // event was), look up by px_event_id directly.
  const stillUnresolvedEventIds = [];
  for (const order of targetOrders) {
    const legs = order.legs || order.meta?.legs || [];
    for (const l of legs) {
      const eid = l.pxEventId || l.sport_event_id;
      if (eid && !eventInfo[eid]) stillUnresolvedEventIds.push(eid);
    }
  }
  if (stillUnresolvedEventIds.length > 0) {
    const uniqueEids = [...new Set(stillUnresolvedEventIds)];
    try {
      const evByEid = await db.loadLineCacheByEventIds(uniqueEids);
      const hits = Object.keys(evByEid).length;
      if (hits > 0) {
        for (const [eid, info] of Object.entries(evByEid)) {
          if (!eventInfo[eid]) {
            eventInfo[eid] = {
              name: info.pxEventName || `${info.awayTeam || '?'} @ ${info.homeTeam || '?'}`,
              homeTeam: info.homeTeam,
              awayTeam: info.awayTeam,
              scheduled: info.startTime,
              sportName: info.sport || info.oddsApiSport,
            };
          }
        }
        log.info('Affiliate', `Resolved ${hits}/${uniqueEids.length} events from line_cache by px_event_id`);
      }
    } catch (err) {
      log.warn('Affiliate', `loadLineCacheByEventIds failed: ${err.message}`);
    }
  }

  // ---- 5) apply enrichment to target orders + persist ----
  let enriched = 0;
  const pending = [];
  for (const order of targetOrders) {
    const legs = order.legs || order.meta?.legs || [];
    let changed = false;
    const newLegs = legs.map(l => {
      const lineInfo = l.lineId ? lineIdInfo[l.lineId] : null;
      const eid = l.pxEventId || l.sport_event_id;
      const ev = eid ? eventInfo[eid] : null;
      if (!lineInfo && !ev) return l;

      // Team precedence: explicit line match → existing → home/away from event
      // Use lineInfo (which may come from line_cache) as fallback for event
      // data when the PX affiliate endpoint doesn't cover historical events.
      const resolvedHome = ev?.homeTeam || lineInfo?.homeTeam || l.homeTeam;
      const resolvedAway = ev?.awayTeam || lineInfo?.awayTeam || l.awayTeam;

      let team = lineInfo?.teamName || l.team;
      if (!team || team === '?' || team === 'unknown') {
        if (ev) {
          // For moneyline/spread we can't pick home vs away without the lineInfo,
          // but for total markets we can label as "Over/Under (Away @ Home)".
          if (lineInfo?.marketType === 'total' && resolvedAway && resolvedHome) {
            team = `${lineInfo.selection || 'Total'} (${resolvedAway} @ ${resolvedHome})`;
          } else {
            // Fallback to the event display name so the row at least says
            // "Yankees @ Red Sox" instead of "Event 10077494".
            team = ev.name || `${resolvedAway || '?'} @ ${resolvedHome || '?'}`;
          }
        } else if (resolvedHome || resolvedAway) {
          // No event info from PX, but line_cache gave us team names
          team = `${resolvedAway || '?'} @ ${resolvedHome || '?'}`;
        }
      }

      const sportName = ev?.sportName
        || lineInfo?.sport
        || tournaments[l.tournamentId || l.tournament_id]?.sportName
        || l.sport;

      if ((team && team !== l.team) || (resolvedHome && !l.homeTeam) || (sportName && sportName !== l.sport)) {
        changed = true;
      }

      return {
        ...l,
        team: team || l.team,
        teamName: lineInfo?.teamName || l.teamName || team,
        market: lineInfo?.marketType || l.market,
        marketType: lineInfo?.marketType || l.marketType,
        selection: lineInfo?.selection || l.selection,
        line: lineInfo?.line != null ? lineInfo.line : l.line,
        homeTeam: resolvedHome || null,
        awayTeam: resolvedAway || null,
        startTime: ev?.scheduled || lineInfo?.startTime || l.startTime,
        sport: sportName || 'unknown',
        pxEventName: ev?.name || lineInfo?.pxEventName || l.pxEventName,
        tournamentName: ev?.tournamentName || l.tournamentName,
      };
    });

    if (changed) {
      order.legs = newLegs;
      if (order.meta) order.meta.legs = newLegs;
      enriched++;
      pending.push(db.saveOrder(order).catch(err => {
        log.warn('Affiliate', `saveOrder failed for ${order.parlayId}: ${err.message}`);
      }));
    }
  }

  if (pending.length > 0) await Promise.all(pending);

  // Rebuild exposure so the Team/Game Exposure tables reflect the new names
  // without the caller having to know to trigger it separately.
  rebuildAllExposure();

  const result = {
    targetOrders: targetOrders.length,
    eventsRequested: idList.length,
    eventsResolved: sportEventsFetched,
    lineIdsResolved: Object.keys(lineIdInfo).length,
    tournamentsLoaded: Object.keys(tournaments).length,
    enriched,
    persisted: pending.length,
  };
  log.info('Affiliate', `enrichOpenPositionsFromAffiliate done: ${JSON.stringify(result)}`);
  return result;
}

/**
 * Deep-enrich reconstructed orders by fetching historical markets from PX for
 * each unique pxEventId referenced by unresolved legs. Writes team/market/line
 * info directly onto order legs and persists to DB. Does NOT register lines
 * back into lineManager (these events are historical and should not affect
 * live quoting).
 */
async function enrichReconstructedFromPx() {
  const px = require('./prophetx');
  let scanned = 0, enriched = 0, eventsFetched = 0, eventsFailed = 0;

  // Collect unique pxEventIds from orders that need enrichment
  const eventIdToOrders = new Map(); // eventId -> Set of parlayIds
  for (const order of Object.values(orders)) {
    const legs = order.legs || order.meta?.legs || [];
    const needsEnrichment = legs.some(l => !l.team || l.team === '?' || l.team === 'unknown');
    if (!needsEnrichment) continue;
    scanned++;
    for (const l of legs) {
      const eid = l.pxEventId || l.sport_event_id;
      if (!eid) continue;
      if (!eventIdToOrders.has(eid)) eventIdToOrders.set(eid, new Set());
      eventIdToOrders.get(eid).add(order.parlayId);
    }
  }

  // Fetch markets for each unique event and build a lineId -> {team, market, line, ...} map
  const lineIdInfo = {}; // lineId -> { teamName, marketType, line, ... }
  const eventNames = {}; // eventId -> name (best-effort)
  for (const [eventId, parlayIds] of eventIdToOrders.entries()) {
    try {
      const markets = await px.fetchMarkets(eventId);
      eventsFetched++;
      for (const market of markets || []) {
        if (!['moneyline', 'spread', 'total'].includes(market.type)) continue;
        if (market.event_name && !eventNames[eventId]) eventNames[eventId] = market.event_name;
        const parsed = px.parseMarketSelections(market);
        for (const sel of parsed) {
          if (!sel.lineId) continue;
          lineIdInfo[sel.lineId] = {
            teamName: sel.teamName,
            marketType: sel.marketType,
            selection: sel.selection,
            line: sel.line,
            competitorId: sel.competitorId,
          };
        }
      }
    } catch (err) {
      eventsFailed++;
      log.debug('Orders', `enrichReconstructedFromPx: fetchMarkets(${eventId}) failed: ${err.message}`);
    }
  }

  // Fallback: check persistent line_cache for unresolved line_ids
  const unresolvedLineIds = [];
  for (const order of Object.values(orders)) {
    const legs = order.legs || order.meta?.legs || [];
    for (const l of legs) {
      if (l.lineId && !lineIdInfo[l.lineId] && (!l.team || l.team === '?' || l.team === 'unknown')) {
        unresolvedLineIds.push(l.lineId);
      }
    }
  }
  if (unresolvedLineIds.length > 0) {
    const unique = [...new Set(unresolvedLineIds)];
    try {
      const cached = await db.loadLineCacheBulk(unique);
      const cacheHits = Object.keys(cached).length;
      if (cacheHits > 0) {
        for (const [lid, info] of Object.entries(cached)) {
          lineIdInfo[lid] = {
            teamName: info.teamName,
            marketType: info.marketType,
            selection: info.selection || info.oddsApiSelection,
            line: info.line,
            competitorId: info.competitorId,
          };
        }
        log.info('Orders', `Deep enrichment: resolved ${cacheHits}/${unique.length} line_ids from Supabase line_cache`);
      }
    } catch (err) {
      log.warn('Orders', `loadLineCacheBulk failed in deep enrichment: ${err.message}`);
    }
  }

  // Apply enrichment
  for (const order of Object.values(orders)) {
    const legs = order.legs || order.meta?.legs || [];
    const needsEnrichment = legs.some(l => !l.team || l.team === '?' || l.team === 'unknown');
    if (!needsEnrichment) continue;
    let changed = false;
    const newLegs = legs.map(l => {
      const info = l.lineId ? lineIdInfo[l.lineId] : null;
      if (!info) return l;
      const team = info.teamName || l.team;
      if (team && team !== '?' && team !== l.team) changed = true;
      return {
        ...l,
        team: team || l.team,
        teamName: info.teamName || l.teamName,
        market: info.marketType || l.market,
        marketType: info.marketType || l.marketType,
        selection: info.selection || l.selection,
        line: info.line != null ? info.line : l.line,
        pxEventName: eventNames[l.pxEventId] || l.pxEventName,
      };
    });
    if (changed) {
      order.legs = newLegs;
      if (order.meta) order.meta.legs = newLegs;
      enriched++;
      db.saveOrder(order).catch(() => {});
    }
  }

  log.info('Orders', `Deep enrichment: ${scanned} orders scanned, ${eventsFetched} events fetched (${eventsFailed} failed), ${enriched} orders enriched`);
  return { scanned, enriched, eventsFetched, eventsFailed, uniqueEvents: eventIdToOrders.size };
}

/**
 * Record a confirm-time exposure rejection with actual stake data.
 * Called from websocket.js when a confirmation is rejected for exposure limits.
 */
function recordExposureRejection(parlayId, stake, reason, violations) {
  const time = new Date().toISOString();
  const sizeBucket = getSizeBucket(stake);
  exposureLimitStats.confirmTimeRejections.total++;
  exposureLimitStats.confirmTimeRejections.bySizeBucket[sizeBucket] =
    (exposureLimitStats.confirmTimeRejections.bySizeBucket[sizeBucket] || 0) + 1;
  exposureLimitStats.confirmTimeRejections.recent.unshift({
    parlayId,
    stake: Math.round(stake * 100) / 100,
    reason,
    violations: violations || null,
    sizeBucket,
    time,
  });
  if (exposureLimitStats.confirmTimeRejections.recent.length > 100) {
    exposureLimitStats.confirmTimeRejections.recent.pop();
  }
}

/**
 * Get exposure-limit rejection stats — both quote-time (estimated) and
 * confirm-time (actual stakes). Used by /status and dashboard.
 */
function getExposureLimitStats() {
  return {
    quoteTime: {
      total: exposureLimitStats.total,
      byReason: { ...exposureLimitStats.byReason },
      bySizeBucket: { ...exposureLimitStats.bySizeBucket },
      recent: exposureLimitStats.recent.slice(0, 50),
    },
    confirmTime: {
      total: exposureLimitStats.confirmTimeRejections.total,
      bySizeBucket: { ...exposureLimitStats.confirmTimeRejections.bySizeBucket },
      recent: exposureLimitStats.confirmTimeRejections.recent.slice(0, 50),
    },
  };
}

/**
 * Return alert-relevant data: counts of limit-based declines + rejections
 * over the last 15 minutes. Used by the dashboard to show a warning banner
 * when the SP is missing quotes because it's hitting its own risk limits.
 */
function getAlerts() {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const cutoff = now - windowMs;

  // Recent limit-hit declines (within window)
  const recentLimitDeclines = declineStats.recent.filter(d => {
    if (!d.isLimit) return false;
    const t = new Date(d.time).getTime();
    return !isNaN(t) && t >= cutoff;
  });

  // Recent rejections (all reasons — these are limit hits at confirm time)
  // Filters out two flavors of false-positive that would otherwise inflate
  // the alarm counter:
  //
  //   (a) `accept-POST-failed: no orderUuid` rejections younger than 5s.
  //       These are transient — handleConfirm queues verifyAcceptUnknown
  //       3s after the failed accept POST, and most of them flip back to
  //       'confirmed' via importPxBookedOrder (PX booked the bet, just
  //       didn't return order_uuid in the synchronous response). The 5s
  //       grace period gives the verify task time to land before we count
  //       the parlay as a real rejection.
  //
  //   (b) Any reject whose parlayId now has status === 'confirmed' in
  //       orders[] — that's the verify path having flipped it back. The
  //       rejectStats.recent log entry stays for audit but we don't
  //       count it as a current rejection, since it isn't one anymore.
  //
  // Without this filter the dashboard cried wolf on every accept-POST
  // hiccup even though the SP had taken the bet correctly.
  const VERIFY_GRACE_MS = 5000;
  const recentRejects = rejectStats.recent.filter(r => {
    const t = new Date(r.time).getTime();
    if (isNaN(t) || t < cutoff) return false;
    // (b) Parlay flipped back to confirmed by verifyAcceptUnknown. Exclude.
    const order = r.parlayId ? orders[r.parlayId] : null;
    if (order && order.status === 'confirmed') return false;
    // (a) accept-POST-failed: no orderUuid in the verify-pending window.
    const reason = r.reason || '';
    if (reason.includes('no orderUuid') && (now - t) < VERIFY_GRACE_MS) return false;
    return true;
  });

  // Group declines by reason. Also keep up to 10 most-recent examples per
  // bucket so the dashboard bullet can render a hover-tooltip listing the
  // individual declined RFQs (operator complaint 2026-05-13: the bullet
  // only showed lastDetail, so on a 24-decline banner you couldn't see
  // which other 23 teams hit the limit).
  const byReason = {};
  for (const d of recentLimitDeclines) {
    if (!byReason[d.reason]) byReason[d.reason] = { count: 0, lastDetail: null, lastTime: null, examples: [] };
    byReason[d.reason].count++;
    if (!byReason[d.reason].lastDetail) byReason[d.reason].lastDetail = d.detail;
    if (!byReason[d.reason].lastTime) byReason[d.reason].lastTime = d.time;
    if (byReason[d.reason].examples.length < 10) {
      byReason[d.reason].examples.push({
        time: d.time,
        detail: d.detail,
        parlayId: d.parlayId,
      });
    }
  }

  // Group rejections by bucket
  const rejectByBucket = {};
  for (const r of recentRejects) {
    if (!rejectByBucket[r.bucket]) rejectByBucket[r.bucket] = { count: 0, lastReason: null, lastTime: null };
    rejectByBucket[r.bucket].count++;
    if (!rejectByBucket[r.bucket].lastReason) rejectByBucket[r.bucket].lastReason = r.reason;
    if (!rejectByBucket[r.bucket].lastTime) rejectByBucket[r.bucket].lastTime = r.time;
  }

  return {
    windowMinutes: 15,
    limitDeclineCount: recentLimitDeclines.length,
    rejectCount: recentRejects.length,
    declineByReason: byReason,
    rejectByBucket,
    allTimeLimitDeclines: declineStats.recent.filter(d => d.isLimit).length,
    allTimeRejects: rejectStats.total,
  };
}

/**
 * Load historical data from Supabase on startup.
 * Restores orders and matched parlays into in-memory stores.
 */
/**
 * Backfill golf metadata (tournamentName, roundNum) onto existing stored
 * golf legs by looking up each leg's line_id in the current line-manager
 * index. Only legs from lines still registered in the current lineIndex
 * can be backfilled (that's always the currently-active tournament).
 *
 * Walks both o.legs and o.meta.legs. Saves touched orders to DB.
 *
 * Returns: { ordersTouched, updated, skipped, goldLegsTotal }
 */
function backfillGolfMetadata() {
  const lineManager = require('./line-manager');
  let ordersTouched = 0;
  let updated = 0;
  let skipped = 0;
  let goldLegsTotal = 0;
  for (const o of Object.values(orders)) {
    let orderDirty = false;
    for (const src of [o.legs, o.meta?.legs]) {
      if (!Array.isArray(src)) continue;
      for (const leg of src) {
        if (leg.sport !== 'golf_matchups') continue;
        goldLegsTotal++;
        // Skip if already populated
        if (leg.tournamentName != null && leg.roundNum != null) continue;
        const lid = leg.lineId || leg.line_id;
        if (!lid) { skipped++; continue; }
        const info = lineManager.lookupLine(lid);
        if (!info) { skipped++; continue; }
        if (info.tournamentName != null && leg.tournamentName == null) {
          leg.tournamentName = info.tournamentName;
          orderDirty = true;
        }
        if (info.roundNum != null && leg.roundNum == null) {
          leg.roundNum = info.roundNum;
          orderDirty = true;
        }
        if (orderDirty) updated++;
      }
    }
    if (orderDirty) {
      ordersTouched++;
      db.saveOrder(o).catch(() => {});
    }
  }
  return { ordersTouched, updated, skipped, goldLegsTotal };
}

function hydrateDeclinesInMemory(dbDeclines) {
  // Mirror the live-decline near-miss set (services/order-tracker.js:1512)
  // so restart-rebuilt declines surface in the Near Misses table the same
  // way live ones do. Includes Phase 2 K-prop pricing/data reasons.
  const nearMissReasons = new Set([
    'no fair value', 'stale odds', 'parlay too unlikely', 'odds too high', 'event started',
    'prop_no_fair_value', 'prop_low_confidence', 'prop_stale',
  ]);
  for (let i = dbDeclines.length - 1; i >= 0; i--) {
    const d = dbDeclines[i];
    declineStats.total++;
    declineStats.reasons[d.reason] = (declineStats.reasons[d.reason] || 0) + 1;
    declineStats.recent.unshift({ reason: d.reason, detail: d.detail, parlayId: d.parlayId, time: d.declinedAt, isLimit: d.isLimit });
    if (declineStats.recent.length > 200) declineStats.recent.pop();
    if (d.parlayId) {
      declinesByParlayId[d.parlayId] = { reason: d.reason, unknownLineIds: d.unknownLineIds || [], unknownDetails: d.unknownDetails || [], declineDetail: d.detail, declinedAt: d.declinedAt };
      declineIdOrder.push(d.parlayId);
      while (declineIdOrder.length > MAX_DECLINE_ENTRIES) { const old = declineIdOrder.shift(); delete declinesByParlayId[old]; }
    }
    for (const ud of (d.unknownDetails || [])) {
      if (!declineStats.unknownSports[ud]) declineStats.unknownSports[ud] = { count: 0, lastSeen: null, recentDeclines: [] };
      declineStats.unknownSports[ud].count++;
      declineStats.unknownSports[ud].lastSeen = d.declinedAt;
    }
    if (nearMissReasons.has(d.reason)) {
      declineStats.nearMisses.unshift({ parlayId: d.parlayId, legs: d.knownLegs || [], time: d.declinedAt, reason: d.reason, detail: d.detail });
      if (declineStats.nearMisses.length > 500) declineStats.nearMisses.pop();
    }
  }
}

// DB-DOWN BOOT (2026-10-03). If Supabase is unreachable at boot, loadOrders
// aborts fast (circuit breaker) and the book hydrates EMPTY — no confirmed
// orders, so no exposure — which is the "possibly empty exposure" restart of
// that outage. Rather than trade on that state forever, a deferred MERGE-load
// retries with backoff until the DB answers. Merge mode never overwrites an
// order already in memory (in-memory is the fresher copy: it holds every fill
// taken since boot), only adds the missing history and its exposure.
const _dbHydration = { state: 'pending', attempts: 0, lastAttemptAt: null, recoveredAt: null, lastError: null, mergedOrders: 0 };
let _dbHydrationTimer = null;
function getDbHydrationState() { return { ..._dbHydration }; }
function _scheduleDeferredDbLoad() {
  if (_dbHydrationTimer) return;
  const base = Number(process.env.DB_DEFERRED_LOAD_MS) > 0 ? Number(process.env.DB_DEFERRED_LOAD_MS) : 60_000;
  const delay = Math.min(base * Math.pow(2, Math.max(0, _dbHydration.attempts - 1)), 10 * 60_000);
  _dbHydrationTimer = setTimeout(async () => {
    _dbHydrationTimer = null;
    if (typeof db.isAvailable === 'function' && !db.isAvailable()) { _scheduleDeferredDbLoad(); return; }
    try {
      await loadFromDb({ mergeOnly: true });
    } catch (err) {
      _dbHydration.lastError = err.message;
      _scheduleDeferredDbLoad();
    }
  }, delay);
  if (_dbHydrationTimer.unref) _dbHydrationTimer.unref();
}

async function loadFromDb(opts = {}) {
  const mergeOnly = !!opts.mergeOnly;
  if (!db.isEnabled()) {
    log.info('DB', 'Supabase not configured — running in memory-only mode');
    _dbHydration.state = 'memory-only';
    return;
  }

  log.info('DB', mergeOnly ? 'Deferred merge-load of historical data from Supabase...' : 'Loading historical data from Supabase...');
  _dbHydration.attempts++;
  _dbHydration.lastAttemptAt = new Date().toISOString();

  // Load orders (very high cap to pull ALL history; loadOrders paginates).
  // Bumped from 20,000 to 200,000 after observing the original cap drop
  // reconstructed orders added by fullPxReconcile: those orders have
  // null quoted_at and sort to the end with nullsFirst:false, so any
  // growth beyond 20k was silently lost on restart. 200k covers weeks of
  // production scale.
  const LOAD_CAP = 200000;
  const dbOrders = await db.loadOrders(LOAD_CAP);
  if (dbOrders.length >= LOAD_CAP) {
    log.warn('DB', `loadFromDb hit cap ${LOAD_CAP} — may be truncating history. Raise LOAD_CAP.`);
  }
  const ordersLoad = typeof db.getLastOrdersLoad === 'function' ? db.getLastOrdersLoad() : { ok: true };
  if (ordersLoad.ok === false) {
    _dbHydration.state = 'failed-retrying';
    _dbHydration.lastError = ordersLoad.error;
    log.error('DB', `Order history load FAILED (${ordersLoad.error}) — exposure/P&L state is INCOMPLETE until a deferred merge-load succeeds`);
    _scheduleDeferredDbLoad();
    if (dbOrders.length === 0) return; // nothing loaded — skip the rest, the retry does it all
  }

  // Recent unfilled 'quoted' rows — DISPLAY ONLY, so the All Quotes table
  // survives a redeploy. loadOrders excludes them (50K+ rows once timed out
  // Supabase), so before this the day's quote history was erased by every
  // restart: 125 of 7/14's 158 parlays were 'quoted' and vanished (operator
  // report 2026-07-15). Hard-bounded by window + cap because the timeout risk
  // is real at 7d; 48h measured at 243 rows / 969ms.
  //
  // SAFE because a 'quoted' row falls through every status branch below — no
  // addExposure, no P&L, no confirmations/settlements. It only bumps
  // stats.totalQuotes, which is correct: they ARE quotes we made.
  // Tagged meta.hydratedQuote so consumers that treat 'quoted' as LIVE state
  // (openQuotes, sweepOpenOrdersByCreator) can skip them — these RFQs expired
  // long ago and are not open risk.
  // NOT `Number(x) || 48` — that makes QUOTE_HISTORY_HOURS=0 fall back to 48,
  // i.e. the kill-switch silently does nothing (caught in test 2026-07-15).
  const _qhRaw = process.env.QUOTE_HISTORY_HOURS;
  const _qh = (_qhRaw != null && _qhRaw !== '') ? Number(_qhRaw) : 48;
  const QUOTED_HOURS = Number.isFinite(_qh) && _qh >= 0 ? _qh : 48;
  const _qcRaw = process.env.QUOTE_HISTORY_CAP;
  const _qc = (_qcRaw != null && _qcRaw !== '') ? Number(_qcRaw) : 5000;
  const QUOTED_CAP = Number.isFinite(_qc) && _qc > 0 ? _qc : 5000;
  let hydratedQuotes = [];
  if (QUOTED_HOURS > 0) {
    hydratedQuotes = await db.loadRecentQuotedOrders(QUOTED_HOURS, QUOTED_CAP);
    for (const q of hydratedQuotes) {
      q.meta = q.meta || {};
      q.meta.hydratedQuote = true;
    }
  }

  for (const o of dbOrders.concat(hydratedQuotes)) {
    // Historical fills must never re-count: _countFillOnce's idempotence flag
    // is meta.fillCounted, so stamp it on every hydrated order that already
    // carries a uuid. Without this, a duplicate/late confirm or finalized
    // event for an old order after a restart would double-count.
    if (o.orderUuid != null) {
      o.meta = o.meta || {};
      o.meta.fillCounted = true;
    }
    // Hoist winning-quote info out of meta (stored there to avoid DB schema change)
    if (o.meta) {
      if (o.meta.winningOdds != null && o.winningOdds == null) o.winningOdds = o.meta.winningOdds;
      if (o.meta.winningStake != null && o.winningStake == null) o.winningStake = o.meta.winningStake;
      if (o.meta.lostAt && !o.lostAt) o.lostAt = o.meta.lostAt;
      if (o.meta.pxProfit != null && o.pxProfit == null) o.pxProfit = o.meta.pxProfit;
      if (o.meta.expectedValue != null && o.expectedValue == null) o.expectedValue = o.meta.expectedValue;
      if (o.meta.closingImpliedProb != null && o.closingImpliedProb == null) o.closingImpliedProb = o.meta.closingImpliedProb;
      if (o.meta.clvDelta != null && o.clvDelta == null) o.clvDelta = o.meta.clvDelta;
    }

    // Normalize leg data across both sources (o.legs and o.meta.legs).
    // Historical records have PX settlementStatus on o.legs only (set by
    // recordLegSettlement at the time) but NOT on meta.legs (which was
    // populated at quote time with scraper inferredResult). The client
    // often reads `order.meta?.legs || order.legs`, preferring meta.legs
    // first, so we need to mirror the PX truth onto meta.legs too.
    // Strategy:
    //   1) Build a map from o.legs by lineId (and fall back to team name)
    //      of the authoritative settlementStatus.
    //   2) For every leg in both sources: if settlementStatus is missing,
    //      copy it from the authoritative map. Then sync inferredResult to
    //      match the settlementStatus whenever present.
    const legsA = Array.isArray(o.legs) ? o.legs : [];
    const legsB = Array.isArray(o.meta?.legs) ? o.meta.legs : [];
    const authMap = {};
    for (const src of [legsA, legsB]) {
      for (const leg of src) {
        const ss = leg.settlementStatus || leg.settlement_status;
        if (!ss) continue;
        const lid = leg.lineId || leg.line_id;
        const tm = leg.team || leg.teamName;
        if (lid) authMap['l:' + lid] = ss;
        if (tm) authMap['t:' + tm] = ss;
      }
    }
    for (const src of [legsA, legsB]) {
      for (const leg of src) {
        const lid = leg.lineId || leg.line_id;
        const tm = leg.team || leg.teamName;
        const lookedUp = (lid && authMap['l:' + lid]) || (tm && authMap['t:' + tm]) || null;
        if (lookedUp && !leg.settlementStatus) leg.settlementStatus = lookedUp;
        const px = leg.settlementStatus || leg.settlement_status;
        if (px && leg.inferredResult !== px) leg.inferredResult = px;
      }
    }
    // Skip reconstructed orders — they're skeleton records imported from PX REST
    // that we never actually quoted. Real settled orders come from either the PX
    // backfill (meta.pxBackfill) or our live quoting pipeline (have quotedAt).
    if (o.meta?.reconstructed && !o.meta?.pxBackfill) {
      log.debug('DB', `Skipping reconstructed order ${o.parlayId} on load`);
      continue;
    }
    // Deferred merge: the in-memory order is fresher (it may have confirmed or
    // settled since boot) — never replace it, never double-add its exposure.
    if (mergeOnly && orders[o.parlayId]) continue;
    if (mergeOnly) _dbHydration.mergedOrders++;

    orders[o.parlayId] = o;
    if (o.orderUuid) ordersByUuid[o.orderUuid] = o.parlayId;

    // Self-heal: confirmedOdds stored in bettor-side convention instead
    // of SP-side. Triggered by the recordMatchedParlay fallback path
    // that was setting `confirmedOdds = offeredOdds` (no negation) when
    // matched_odds was missing from an order.matched broadcast. Since
    // offeredOdds is bettor-side and confirmedOdds is SP-side, healthy
    // orders NEVER have the two fields exactly equal — and exact
    // equality is the crisp bug signature (same-sign after drift from
    // a legitimate handleConfirm could coincidentally occur, but exact
    // equality of the raw values cannot). Fix BEFORE addExposure runs
    // below so the healed value flows into Stakes Held / P&L
    // calculations immediately. Persist to DB so the heal is permanent.
    if (
      o.confirmedOdds != null &&
      o.offeredOdds != null &&
      o.confirmedOdds === o.offeredOdds &&
      o.confirmedOdds !== 0
    ) {
      const old = o.confirmedOdds;
      o.confirmedOdds = -o.confirmedOdds;
      o.meta = o.meta || {};
      o.meta.confirmedOddsSignHealed = { from: old, to: o.confirmedOdds, at: new Date().toISOString() };
      db.saveOrder(o).catch(() => {});
      log.warn('Orders', `Self-heal: negated bettor-side confirmedOdds for ${o.parlayId} (was ${old}, now ${o.confirmedOdds}; offered=${o.offeredOdds})`);
    }

    // PURE HYDRATION: trust what's stored in the DB. No pattern matching,
    // no revert heuristics, no pnl recomputation.
    //
    // Prior versions of this code recomputed spResult from leg data and
    // recomputed pnl from stake/odds on every restart. The re-derivation
    // was brittle (nullable leg.settlement_status caused allWon → lost
    // flips; nullable confirmedStake caused SP losses to recompute to $0)
    // and was the primary source of in-memory ↔ DB drift observed all day.
    //
    // Correct settlement logic lives in exactly ONE place: recordSettlement,
    // which runs when a WebSocket parlay.settled event arrives or during
    // pollOrderSettlements / fullPxReconcile. That code path persists
    // status + pnl + pxProfit to the DB. On reload we just read those
    // fields. If the DB is wrong, run /full-px-reconcile to fix it —
    // don't let the reload path silently mutate data.
    stats.totalQuotes++;
    // Phantom-flagged orders don't count toward lifetime confirmations
    // — classify as rejections so stats match reality.
    if (o.meta && o.meta.phantom) {
      stats.totalRejections++;
      continue;
    }
    if (o.status === 'confirmed') {
      stats.totalConfirmations++;
      // Always track exposure for confirmed orders regardless of whether
      // their legs have started — we still hold the risk until the order
      // actually moves to settled_*. The previous isOrderFinished filter
      // silently dropped confirmed orders whose games had tipped off at
      // startup, causing Team/Game Exposure rows to drastically
      // under-count parlays after every redeploy. Zombie / stuck
      // confirmed orders are cleaned by settlement polling + drift
      // reconcile, not by hiding them from exposure.
      addExposure(o);
    } else if (o.status === 'rejected') {
      stats.totalRejections++;
    } else if (o.status?.startsWith('settled_')) {
      stats.totalSettlements++;
      if (o.pnl != null) {
        stats.runningPnL += o.pnl;
        if (o.pnl > 0) stats.totalWins++;
        else if (o.pnl < 0) stats.totalLosses++;
      }
    }
  }
  log.info('DB', `Loaded ${dbOrders.length} orders + ${hydratedQuotes.length} recent unfilled quotes (display-only) (P&L: $${stats.runningPnL.toFixed(2)})`);

  // Self-heal: any order with rejectedAt set but status !== 'rejected'
  // is a historical victim of the recordMatchedParlay bug that was
  // promoting rejected quotes to 'confirmed' when PX ignored our reject
  // and broadcast order.matched anyway. Demote back to rejected so our
  // accounting is honest about which parlays we actually accepted.
  // This matters especially for max_risk violations where PX confirmed
  // stakes exceeding our local cap.
  let resurrectedHealed = 0;
  for (const o of Object.values(orders)) {
    if (!o || !o.rejectedAt) continue;
    if (o.status === 'rejected') continue;
    if (typeof o.status === 'string' && o.status.startsWith('settled_')) continue;
    log.warn('Orders', `Self-heal: demoting ${o.parlayId} from ${o.status} back to rejected (rejectedAt=${o.rejectedAt}, reason=${o.rejectionReason || 'unknown'})`);
    // Correct any counter drift
    if (o.status === 'confirmed') {
      if (stats.totalConfirmations > 0) stats.totalConfirmations--;
      stats.totalRejections++;
    }
    o.status = 'rejected';
    db.saveOrder(o).catch(() => {});
    resurrectedHealed++;
  }
  if (resurrectedHealed > 0) {
    log.info('DB', `Self-heal: demoted ${resurrectedHealed} resurrected-rejection orders back to rejected`);
  }

  // One-time golf metadata backfill on startup. For existing stored golf legs
  // missing tournamentName / roundNum, look up the lineId against the current
  // lineIndex (which was seeded before loadFromDb runs in the service bootstrap
  // sequence) and copy those fields over if the line is still registered.
  // Legs from past tournaments where the lineId is no longer indexed will be
  // skipped — the client's display fallback still shows the opponent from
  // homeTeam/awayTeam regardless.
  try {
    const result = backfillGolfMetadata();
    if (result.updated > 0) {
      log.info('DB', `Golf backfill: ${result.updated} legs enriched with tournamentName/roundNum across ${result.ordersTouched} orders (${result.skipped} legs not in current lineIndex)`);
    }
  } catch (err) {
    log.warn('DB', `Golf backfill failed: ${err.message}`);
  }

  // Load matched parlays (paginated in loadMatchedParlays).
  // Per Alec (PX): order.matched events are private — only fire on our own
  // wins. Legacy DB rows with outcome='lost' or 'other_sp' are
  // misclassified wins from before this was clarified. Count them in
  // totalMatched (they really did happen) but don't inflate weLost or
  // miscategorize the win counter.
  const dbMatched = await db.loadMatchedParlays(10000);
  const _haveMatched = mergeOnly ? new Set(matchedParlays.map(m => m && m.parlayId)) : null;
  for (const m of dbMatched) {
    if (_haveMatched && _haveMatched.has(m.parlayId)) continue;
    matchedParlays.push(m);
    marketStats.totalMatched++;
    if (m.weQuoted) {
      marketStats.weQuoted++;
      if (m.outcome === 'won') {
        marketStats.weWon++;
      } else if (m.outcome === 'lost' || m.outcome === 'other_sp' || m.outcome === 'tied_lost') {
        // Real auction losses ('tied_lost' = we tied the winning price but
        // another SP got the fill). Pre-2026-05-11, the entries written here
        // were sometimes legacy misclassified wins (this counter used to
        // re-bucket them as wins for fill-rate display). After the fix
        // that persists 'other_sp' to matched_parlays, the dominant
        // population is genuine losses — the right thing is to count them
        // as such. The small number of legacy misclassifications still in
        // the DB will get counted as losses too; that's an acceptable
        // accuracy hit on a non-canonical counter (true P&L lives in
        // parlay_orders).
        marketStats.weLost = (marketStats.weLost || 0) + 1;
      }
    } else {
      marketStats.missedNoQuote++;
    }
  }
  log.info('DB', `Loaded ${dbMatched.length} matched parlays — won=${marketStats.weWon}, lost=${marketStats.weLost || 0}, missed=${marketStats.missedNoQuote}`);

  // Load declines in background — the declines table is too large for a
  // synchronous startup query. Positions and P&L don't depend on it.
  db.loadDeclines(2000).then(dbDeclines => {
    if (!dbDeclines || dbDeclines.length === 0) return;
    log.info('DB', `Background-loaded ${dbDeclines.length} declines`);
    hydrateDeclinesInMemory(dbDeclines);
  }).catch(err => {
    log.warn('DB', `Background loadDeclines failed: ${err.message}`);
  });
  log.info('DB', 'Decline loading deferred to background');

  // Back-fill fillBucketEvents for 24h/7d/30d heatmap windows. Runs in
  // the background — the heatmap will start empty and populate once the
  // Supabase query returns.
  backfillFillBucketEvents().catch(err => {
    log.warn('Tracker', `backfillFillBucketEvents failed: ${err.message}`);
  });

  if (ordersLoad.ok !== false) {
    if (_dbHydration.state === 'failed-retrying') {
      _dbHydration.recoveredAt = new Date().toISOString();
      log.warn('DB', `Deferred merge-load SUCCEEDED — merged ${_dbHydration.mergedOrders} order(s) missing since boot`);
      try { rebuildAllExposure(); } catch (err) { log.warn('DB', `post-merge rebuildAllExposure failed: ${err.message}`); }
    }
    _dbHydration.state = mergeOnly ? 'recovered' : 'ok';
    _dbHydration.lastError = null;
  }
}
