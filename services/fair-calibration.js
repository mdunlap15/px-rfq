// Measured fair calibration (2026-11-08, operator: "I need highly accurate EV
// fill and EV live numbers" / "expand margins even if it makes us less
// competitive").
//
// Why. From 7/19 to 11/8, EV at fill summed to +$33.6K while realized P&L was
// -$43.5K. Over 7,520 settled tickets bettors hit 1.075x our joint fair
// (z 3.3). EV = our margin over OUR fair, and that fair is beaten by more than
// the ~1.2%-of-risk margin, so every EV number started too high. EV live
// inherited the same error, because it scales the fill fair by leg moves.
//
// What this does. From our own settled won/lost tickets (no voided leg, RAW
// pre-factor fair) it measures bettor hits / sum(fair) per segment. Segments
// are hierarchical, and each level is shrunk toward its parent with a prior of
// `calibPriorHits` expected hits:
//   all -> kind (game|prop, sgp|xg) -> +legs (1|2|3|4+) -> +sport -> +size
// Size (our risk at confirm) is known only at confirm, so:
//   * PRICING uses the segment without size. The calibrated fair is
//     raw x max(1, mult), and the offer is floored at
//     calFair x (1 + calibMinMarginPct/100). It only ever makes a quote LESS
//     generous. fairParlayProb itself is untouched, so the confirm drift
//     checks still compare like with like.
//   * EV FILL uses the full segment incl. size, clamped to
//     [calibMinMult, calibMaxMult], so a segment that grades in our favour
//     also reads honestly. meta.evFair = raw x mult; meta.expectedValue is
//     computed off evFair; meta.expectedValueModel keeps the old number.
//   * EV LIVE (gametime-ev) scales meta.evFair by the legs' moves.
// The multiplier is measured against the RAW fair, so it REPLACES the
// cross-game / 2-leg selection factors for EV rather than stacking on them.

const { config } = require('../config');
const log = require('./logger');

let _cells = new Map();   // key -> { h, e, v, n }
let _builtAt = null;
let _nOrders = 0;

const SPORT_GROUP = [
  [/^americanfootball_nfl/, 'nfl'], [/^americanfootball_ncaaf/, 'ncaaf'], [/^americanfootball/, 'football_other'],
  [/^basketball_nba/, 'nba'], [/^basketball_wnba/, 'wnba'], [/^basketball/, 'basketball_other'],
  [/^icehockey/, 'nhl'], [/^baseball/, 'mlb'], [/^tennis/, 'tennis'], [/^soccer/, 'soccer'],
  [/^golf/, 'golf'], [/^mma|^boxing/, 'combat'],
];
function sportGroup(s) {
  s = String(s || '');
  for (const [re, g] of SPORT_GROUP) if (re.test(s)) return g;
  return s ? 'other' : 'unknown';
}

function _legFields(l) {
  const li = l && l.lineInfo ? l.lineInfo : l || {};
  return { sport: li.sport, market: li.marketType || li.market || l.marketType || l.market, player: li.playerName || l.playerName, ev: li.pxEventId || l.pxEventId };
}

/** Segment path for a set of legs (+ optional our-risk stake). Pure. */
function segmentPath(legs, stake) {
  const L = (legs || []).map(_legFields);
  const evs = L.map(x => x.ev).filter(Boolean);
  const sgp = new Set(evs).size < evs.length;
  const prop = L.some(x => x.player || /^player_/.test(String(x.market || '')));
  const kind = (prop ? 'prop' : 'game') + (sgp ? '-sgp' : '-xg');
  const n = L.length;
  const legsB = n >= 4 ? '4+' : String(Math.max(1, n));
  const groups = [...new Set(L.map(x => sportGroup(x.sport)))];
  const sport = groups.length === 1 ? groups[0] : 'multi';
  const path = ['all', kind, kind + '|' + legsB, kind + '|' + legsB + '|' + sport];
  if (stake != null && Number.isFinite(Number(stake))) {
    const s = Number(stake);
    const sz = s >= 1000 ? '1000+' : s >= 500 ? '500-1000' : s >= 200 ? '200-500' : '<200';
    path.push(path[3] + '|' + sz);
  }
  return path;
}

function _rawFair(o) {
  const m = o.meta || {};
  if (m.calib && m.calib.rawFair > 0) return Number(m.calib.rawFair);
  if (m.xgFactorApplied && m.xgFactorPreFair > 0) return Number(m.xgFactorPreFair);
  if (m.twoLegFactorApplied && m.twoLegFactorPreFair > 0) return Number(m.twoLegFactorPreFair);
  const f = Number(o.fairParlayProb != null ? o.fairParlayProb : m.fairParlayProb);
  return Number.isFinite(f) && f > 0 && f < 1 ? f : null;
}
function _hasVoidLeg(o) {
  const legs = o.legs || (o.meta && o.meta.legs) || [];
  return legs.some(l => /void|push|cancel/i.test(String(l.settlementStatus || l.settlement_status || '')));
}

/** Build cells from orders (pure; exported for tests). opts.splitMs: confirm time
 *  that divides the window into an EARLIER half (A) and a LATER half (B) — the
 *  per-segment evidence bar needs the gap in both (a walk-forward check). */
function buildCells(orders, opts = {}) {
  const splitMs = Number(opts.splitMs);
  const cells = new Map();
  let n = 0;
  for (const o of orders || []) {
    if (o.status !== 'settled_won' && o.status !== 'settled_lost') continue;
    if (_hasVoidLeg(o)) continue;
    if (o.meta && o.meta.evVoid) continue;   // fair known wrong (order-tracker voidOrderEv)
    const f = _rawFair(o);
    if (f == null) continue;
    const legs = o.legs || (o.meta && o.meta.legs) || [];
    if (!legs.length) continue;
    const hit = o.status === 'settled_lost' ? 1 : 0;   // settled_lost = the bettor won
    n++;
    const t = Date.parse(o.confirmedAt || (o.meta && o.meta.confirmedAt) || '');
    const half = Number.isFinite(splitMs) && Number.isFinite(t) ? (t < splitMs ? 'A' : 'B') : null;
    for (const k of segmentPath(legs, o.confirmedStake)) {
      const c = cells.get(k) || { h: 0, e: 0, v: 0, n: 0, hA: 0, eA: 0, nA: 0, hB: 0, eB: 0, nB: 0 };
      c.h += hit; c.e += f; c.v += f * (1 - f); c.n++;
      if (half) { c['h' + half] += hit; c['e' + half] += f; c['n' + half]++; }
      cells.set(k, c);
    }
  }
  return { cells, n };
}

function refresh(nowMs = Date.now()) {
  try {
    const days = Number(config.pricing.calibDays) || 120;
    const ot = require('./order-tracker');
    const orders = ot.getConfirmedOrdersSince ? ot.getConfirmedOrdersSince(nowMs - days * 864e5) : [];
    const r = buildCells(orders, { splitMs: nowMs - days * 864e5 / 2 });
    _cells = r.cells; _nOrders = r.n;
    _builtAt = new Date(nowMs).toISOString();
    // Re-stamp EV fill / EV live on every fill in the window with the new table.
    if (ot.recalibrateEv && p_enabled()) {
      const n = ot.recalibrateEv(nowMs - days * 864e5);
      log.info('FairCalib', `rebuilt from ${_nOrders} settled tickets; EV re-stamped on ${n} fills`);
    }
  } catch (e) {
    log.warn('FairCalib', `refresh failed: ${e.message}`);
  }
}
function p_enabled() { return (config.pricing || {}).calibEnabled !== false; }
function _ensure() {
  if (_builtAt === 'test') return;
  if (!_builtAt || Date.now() - Date.parse(_builtAt) > 10 * 60e3) refresh();
}

/**
 * Shrunk hit-ratio multiplier along a segment path.
 * Each level: m = (h + K*parent) / (e + K), K = prior in expected hits.
 */
function multiplierFor(path, cells) {
  if (!cells) { _ensure(); cells = _cells; }
  const K = Math.max(1, Number(config.pricing.calibPriorHits) || 40);
  let m = 1, used = 'prior';
  for (const k of path) {
    const c = cells.get(k);
    if (!c || !(c.e > 0)) break;
    m = (c.h + K * m) / (c.e + K);
    used = k;
  }
  return { mult: m, key: used };
}

function _clamp(m, lo, hi) { return Math.min(hi, Math.max(lo, m)); }
/**
 * Book-wide floor on the multiplier (calibFloorMult, default 1.10). Walk-forward
 * test 2026-11-08 (train 120d before each week, test the week, 5,965 tickets
 * Aug 4-Nov 7): $ the EV missed realized P&L by = raw fair +$54.1K (z 1.95),
 * segments alone +$46.3K, flat x1.10 +$11.0K, max(x1.10, segment) +$5.7K
 * (z 0.19; 1 SD of pure noise = $29.8K). Segments that graded in our favour did
 * not hold out of sample; the bias is book-wide selection.
 */
function floorMult(path, opts = {}) {
  const p = config.pricing || {};
  const book = _bookFloor(path, opts);
  const q = path && !opts.sgpFloor ? qualifiedSegment(path) : null;
  return q && q.floor < book ? q.floor : book;
}

/**
 * PER-SEGMENT CALIBRATION WITH AN EVIDENCE BAR (2026-12-04). Operator: build it
 * "with that evidence bar" — a segment's multiplier may sit BELOW the book-wide
 * floor (1.10 game / 1.04 prop) only when its own record proves it:
 *   * >= calibSegMinTickets settled tickets (500) in the window, and
 *   * the gap holds in BOTH halves of the window (earlier and later, split by
 *     confirm time): each half's hits / sum(fair) is below the book floor and
 *     each half carries >= a quarter of the ticket bar (walk-forward check —
 *     the 11/8 walk-forward found one-window segment wins did not hold).
 * Its floor is then the WORST of: its shrunk multiplier, either half's ratio,
 * and calibSegFloorMin (1.00 — never price under the raw fair). Levels: kind,
 * kind|legs, kind|legs|sport. The deepest level with enough data DECIDES: one that
 * fails the bar vetoes a qualifying parent; a level too thin to judge inherits it ONLY if its own
 * ratio + calibSegChildZ x SE sits below the book floor (2026-12-08), and a level with no record
 * at all gets no discount. The SAME floor
 * feeds pricing (forQuote, sizeFloors / hard floor) and EV (forEv), so a
 * qualifying segment prices lower AND reads its EV off the same number.
 * calibSegEnabled=false restores the book-wide floor everywhere.
 */
function qualifiedSegment(path, cells) {
  const p = config.pricing || {};
  if (p.calibSegEnabled === false || !Array.isArray(path)) return null;
  if (!cells) { _ensure(); cells = _cells; }
  if (!cells) return null;
  const minN = Math.max(50, Number(p.calibSegMinTickets) || 500);
  const minHalf = Math.ceil(minN / 4);
  const lo = Number.isFinite(Number(p.calibSegFloorMin)) ? Math.max(0.8, Number(p.calibSegFloorMin)) : 1.0;
  const zChild = Number.isFinite(Number(p.calibSegChildZ)) && Number(p.calibSegChildZ) >= 0 ? Number(p.calibSegChildZ) : 1.0;
  const minChildE = Number.isFinite(Number(p.calibSegChildMinExpected)) && Number(p.calibSegChildMinExpected) >= 0 ? Number(p.calibSegChildMinExpected) : 15;
  let best = null;
  for (let i = 1; i < Math.min(path.length, 4); i++) {
    const key = path[i];
    const c = cells.get(key);
    // No record at all at a narrower level (a sport with no settled SGPs) -> no discount.
    // Until 2026-12-08 this BROKE with the parent's verdict intact, so a brand-new shape
    // priced at the parent's sub-floor on zero evidence.
    if (!c || !(c.e > 0)) { best = null; break; }
    const book = _bookFloor(path.slice(0, i + 1));
    if (!(c.n >= minN && c.nA >= minHalf && c.nB >= minHalf && c.eA > 0 && c.eB > 0)) {
      // THIN LEVEL (2026-12-08). It used to inherit the parent's verdict outright: game-sgp|2
      // qualified at 1.00 on MLB (0.86x) and every NFL (1.05x, 282 tickets) / CFB (1.03x, 206)
      // 2-leg SGP then priced at raw fair x1.00 + margin, i.e. BELOW its own record — 15 hits
      // vs 7.6 expected on 34 same-game tickets 12/5-12/8. A thin level now keeps the parent's
      // discount only when its OWN record rules out the book floor (ratio + zChild*SE < book),
      // and its floor is never below its own ratio or shrunk multiplier.
      if (!best) continue;
      // Too few expected hits for an error bar to mean anything (8 college-basketball SGPs,
      // ~2 expected hits, read upper 1.07) -> no discount.
      if (!(c.e >= minChildE)) { best = null; continue; }
      const ratio = c.h / c.e;
      const se = Math.sqrt(Math.max(c.v, 0)) / c.e;
      const upper = ratio + zChild * se;
      if (!(upper < book)) { best = null; continue; }
      const shrunk = multiplierFor(path.slice(0, i + 1), cells).mult;
      best = { ...best, key, floor: Math.max(best.floor, ratio, shrunk), inheritedFrom: best.inheritedFrom || best.key,
        childRatio: ratio, childUpper: upper, childN: c.n };
      continue;
    }
    const rA = c.hA / c.eA, rB = c.hB / c.eB;
    const shrunk = multiplierFor(path.slice(0, i + 1), cells).mult;
    const floor = Math.max(lo, shrunk, rA, rB);
    best = rA < book && rB < book && floor < book
      ? { key, floor, shrunk, ratioA: rA, ratioB: rB, n: c.n, nA: c.nA, nB: c.nB, book }
      : null;
  }
  return best;
}

function _bookFloor(path, opts = {}) {
  const p = config.pricing || {};
  // SAME-GAME FLOOR A/B (2026-12-01): only when the pricer puts this quote in the floor arm
  // (opts.sgpFloor) — game-line SGPs measured 0.91x raw (game-sgp, 120d n 1,110; |2 0.955,
  // |4+ 0.85). Quote-only: forEv never passes it, so EV stays on the book-wide floor.
  if (opts.sgpFloor && path && path[1] === 'game-sgp') {
    const vs = Number(p.calibFloorMultSgp);
    return Number.isFinite(vs) && vs > 0 ? vs : 1.00;
  }
  // PROP FLOOR (2026-11-17, operator "do 2 and 3"): player-prop parlays measured 1.04x
  // (prop-xg z 0.87) vs game cross-game 1.10x (z 3.25), but the book-wide 1.10 floor priced
  // every prop parlay as if it were a game-line parlay. A prop segment now floors at
  // calibFloorMultProp (default 1.04) and still takes its own measured multiplier when
  // that is higher (prop-xg|2 ~1.085). Applies to pricing AND EV, so EV fill stays
  // consistent with the price. ⚠ The 11/8 walk-forward found the book-wide floor
  // tracked P&L better than segments; read prop EV fill vs P&L after this.
  if (path && path.length > 1 && /^prop-/.test(path[1])) {
    const vp = Number(p.calibFloorMultProp);
    return Number.isFinite(vp) && vp > 0 ? vp : 1.04;
  }
  const v = Number(p.calibFloorMult); return Number.isFinite(v) && v > 0 ? v : 1.10;
}

/**
 * Quote-time calibration. Returns null when disabled. raw = pre-factor joint fair.
 * { mult (>= 1), key, rawFair, calFair, floorProb }
 */
function forQuote(legs, rawFair, opts = {}) {
  const p = config.pricing || {};
  if (p.calibEnabled === false || !(rawFair > 0 && rawFair < 1)) return null;
  const path = segmentPath(legs);
  const { mult, key } = multiplierFor(path);
  // Lower clamp 1 normally; in the SGP floor arm the floor itself may sit below 1.
  const lo = opts.sgpFloor && path[1] === 'game-sgp' ? Math.min(1, floorMult(path, opts)) : 1;
  const m = _clamp(Math.max(mult, floorMult(path, opts)), lo, Number(p.calibMaxMult) || 1.5);
  const calFair = Math.min(0.99, rawFair * m);
  // opts.marginPct: a caller-chosen margin (the order-book-priced parlay's
  // obCalibMarginPct) in place of calibMinMarginPct.
  const margin = Number.isFinite(Number(opts.marginPct)) && Number(opts.marginPct) >= 0 ? Number(opts.marginPct)
    : Number.isFinite(Number(p.calibMinMarginPct)) ? Number(p.calibMinMarginPct) : 8;
  return { mult: m, rawMult: mult, key, rawFair, calFair, floorProb: Math.min(0.99, calFair * (1 + margin / 100)), minMarginPct: margin };
}

/**
 * EV-time calibration incl. size. Returns { mult, key, evFair } or null.
 * Clamped both ways so a segment in our favour also reads honestly.
 */
function forEv(legs, rawFair, stake) {
  const p = config.pricing || {};
  if (p.calibEnabled === false || !(rawFair > 0 && rawFair < 1)) return null;
  const path = segmentPath(legs, stake);
  const { mult, key } = multiplierFor(path);
  const m = _clamp(Math.max(mult, floorMult(path)), Number(p.calibMinMult) || 0.8, Number(p.calibMaxMult) || 1.5);
  return { mult: m, key, evFair: Math.min(0.99, rawFair * m) };
}

/**
 * Per-stake-size floors (2026-12-04, operator: EV fill target 2%, "there should
 * never be parlay types where we know the EV % will likely be less than 0").
 * EV fill is graded at confirm with the SIZE-specific multiplier (forEv), which
 * the quote cannot know, so a quote floored on the size-less segment could fill
 * below its margin — or below zero — at a stake whose bucket grades worse
 * (66 of 243 fills 11/17-12/4 had an EV multiplier above the quote's, up to +12%).
 * Returns one entry per bucket, ascending: { bucket, lo, stake, mult, evFair,
 * floorProb = evFair x (1 + marginPct/100) } — exactly the evFair forEv stamps.
 */
const SIZE_BUCKETS = [
  { bucket: '<200', lo: 0, stake: 100 },
  { bucket: '200-500', lo: 200, stake: 300 },
  { bucket: '500-1000', lo: 500, stake: 700 },
  { bucket: '1000+', lo: 1000, stake: 1500 },
];
function sizeFloors(legs, rawFair, marginPct) {
  const m = Number.isFinite(Number(marginPct)) && Number(marginPct) >= 0 ? Number(marginPct) : 0;
  const out = [];
  for (const b of SIZE_BUCKETS) {
    const e = forEv(legs, rawFair, b.stake);
    if (!e) return null;
    out.push({ bucket: b.bucket, lo: b.lo, stake: b.stake, mult: e.mult, evFair: e.evFair,
      floorProb: Math.min(0.99, e.evFair * (1 + m / 100)) });
  }
  return out;
}

/** Raw (pre-factor) fair of an order, for callers outside this module. */
function rawFairOf(o) { return _rawFair(o); }

function summary() {
  _ensure();
  const rows = [];
  for (const [k, c] of _cells) {
    if (k.split('|').length > 3) continue;   // kind / legs / sport levels only
    const { mult } = multiplierFor(k === 'all' ? ['all'] : ['all', ...k.split('|').map((_, i, a) => a.slice(0, i + 1).join('|'))], _cells);
    rows.push({ key: k, n: c.n, hits: c.h, expected: Math.round(c.e * 10) / 10, ratio: Math.round(c.h / c.e * 1000) / 1000,
      z: c.v > 0 ? Math.round((c.h - c.e) / Math.sqrt(c.v) * 100) / 100 : null, shrunkMult: Math.round(mult * 1000) / 1000 });
  }
  rows.sort((a, b) => b.n - a.n);
  const p = config.pricing || {};
  return { enabled: p.calibEnabled !== false, builtAt: _builtAt, tickets: _nOrders, days: p.calibDays, priorHits: p.calibPriorHits,
    minMarginPct: p.calibMinMarginPct, floorMult: floorMult(), floorMultProp: floorMult(['all', 'prop-xg']), minMult: p.calibMinMult, maxMult: p.calibMaxMult,
    segEvidence: { enabled: p.calibSegEnabled !== false, minTickets: p.calibSegMinTickets, floorMin: p.calibSegFloorMin, qualified: qualifiedSegments() },
    segments: rows.slice(0, 80) };
}

/** Every segment (kind / legs / sport levels) that currently clears the evidence bar. */
function qualifiedSegments() {
  _ensure();
  const out = [];
  if (!_cells) return out;
  for (const k of _cells.keys()) {
    const parts = k.split('|');
    if (k === 'all' || parts.length > 3) continue;
    const path = ['all', ...parts.map((_, i, a) => a.slice(0, i + 1).join('|'))];
    const q = qualifiedSegment(path);
    if (q && q.key === k) out.push(Object.fromEntries(Object.entries(q).map(([a, v]) => [a, typeof v === 'number' ? Math.round(v * 1000) / 1000 : v])));
  }
  return out.sort((a, b) => b.n - a.n);
}

function __setCellsForTest(cells) { _cells = cells; _builtAt = 'test'; }

module.exports = { segmentPath, sportGroup, buildCells, refresh, multiplierFor, forQuote, forEv, sizeFloors, SIZE_BUCKETS, qualifiedSegment, qualifiedSegments, rawFairOf, summary, __setCellsForTest };
