'use strict';
// Off-main spread cross-check (2026-12-05).
//
// Why: on the Big Ten title game PX (home UCLA) and TOA (home Indiana) disagreed
// on home/away, a side-keyed alt map was read unflipped, and "Indiana -5.5" priced
// at UCLA -5.5's fair (10.4% instead of 72%). Three parlays filled at +1133/+1277.
// Nothing compared an off-main spread to the market's own main line or moneyline,
// which made the number impossible on its face (Indiana -14 = 50%, ML = 85%).
//
// The check, for a spread leg whose line is NOT the side's main point:
//   1. Monotonic (every sport): cover prob only rises as the side gets more points.
//        line > main point  -> fair >= main fair - tol
//        line < main point  -> fair <= main fair + tol
//      and against the same side's moneyline (cover with +pts >= win outright):
//        line > 0 -> fair >= ML fair - tol;  line < 0 -> fair <= ML fair + tol
//   2. Magnitude (sports with a stable margin SD): expected = PHI(PHI^-1(main fair)
//      + (line - main point) / sigma); |fair - expected| <= maxGap.
// Any failure declines the leg. No main anchor -> the check passes (counted).
const { config } = require('../config');

const SIGMA = {
  americanfootball_nfl: 13.5,
  americanfootball_nfl_preseason: 13.5,
  americanfootball_ncaaf: 16,
  americanfootball_cfl: 14,
  basketball_nba: 12,
  basketball_wnba: 11,
  basketball_ncaab: 11,
};
const H1_SIGMA_MULT = 0.7;   // half-game margin SD ~ full * sqrt(1/2)
const MARKETS = { spreads: 'h2h', spreads_h1: 'h2h_h1' };

const _stats = { checked: 0, passed: 0, declined: 0, noAnchor: 0, mainLine: 0, last: [] };

function _cdf(z) {
  // Abramowitz-Stegun 7.1.26 via erf; |err| < 1.5e-7
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z / 2);
  return z >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}
function _inv(p) {
  // Acklam's rational approximation
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  const lo = 0.02425;
  if (p < lo) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - lo) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

const _ok = (p) => Number.isFinite(p) && p > 0 && p < 1;

/**
 * @param {object} a  { sport, market (oddsApiMarket), selection ('home'|'away'), line, fair, event }
 *   event = oddsFeed.getEventMarkets(...) for the leg, in the LEG's orientation.
 * @returns {{ok:boolean, skip?:string, reason?:string, expected?:number, anchor?:object}}
 */
function check(a) {
  const pr = config.pricing || {};
  if (pr.altSpreadCheckEnabled === false) return { ok: true, skip: 'disabled' };
  const mlKey = MARKETS[a.market];
  if (!mlKey || (a.selection !== 'home' && a.selection !== 'away') || !Number.isFinite(a.line) || !_ok(a.fair)) return { ok: true, skip: 'not_applicable' };
  _stats.checked++;
  const mk = a.event && a.event.markets && a.event.markets[a.market];
  const side = mk && mk[a.selection];
  const point = side && Number(side.point);
  const fm = side && Number(side.fairProb);
  if (!Number.isFinite(point) || !_ok(fm)) { _stats.noAnchor++; return { ok: true, skip: 'no_anchor' }; }
  if (Math.abs(a.line - point) < 0.01) { _stats.mainLine++; return { ok: true, skip: 'main_line' }; }
  const tol = Number.isFinite(pr.altSpreadCheckTolPp) ? pr.altSpreadCheckTolPp : 0.03;
  const maxGap = Number.isFinite(pr.altSpreadCheckMaxGapPp) ? pr.altSpreadCheckMaxGapPp : 0.10;
  const ml = a.event.markets[mlKey] && a.event.markets[mlKey][a.selection] && Number(a.event.markets[mlKey][a.selection].fairProb);
  const anchor = { point, mainFair: fm, ml: _ok(ml) ? ml : null };
  const f = a.fair;
  const fail = (reason, expected) => {
    _stats.declined++;
    const rec = { at: new Date().toISOString(), sport: a.sport, market: a.market, selection: a.selection, line: a.line, fair: f, reason, expected: expected != null ? Math.round(expected * 1e4) / 1e4 : null, anchor, label: a.label || null };
    _stats.last.unshift(rec); if (_stats.last.length > 20) _stats.last.length = 20;
    return { ok: false, reason, expected, anchor };
  };
  if (a.line > point && f < fm - tol) return fail(`more points than main ${point} but fair ${f.toFixed(3)} < main ${fm.toFixed(3)}`);
  if (a.line < point && f > fm + tol) return fail(`fewer points than main ${point} but fair ${f.toFixed(3)} > main ${fm.toFixed(3)}`);
  if (anchor.ml != null && a.line > 0 && f < anchor.ml - tol) return fail(`+${a.line} but fair ${f.toFixed(3)} < moneyline ${anchor.ml.toFixed(3)}`);
  if (anchor.ml != null && a.line < 0 && f > anchor.ml + tol) return fail(`${a.line} but fair ${f.toFixed(3)} > moneyline ${anchor.ml.toFixed(3)}`);
  const base = SIGMA[a.sport];
  if (base) {
    const sigma = a.market === 'spreads_h1' ? base * H1_SIGMA_MULT : base;
    const expected = _cdf(_inv(fm) + (a.line - point) / sigma);
    if (Math.abs(f - expected) > maxGap) return fail(`fair ${f.toFixed(3)} vs ${expected.toFixed(3)} implied by main ${point} @ ${fm.toFixed(3)} (sigma ${sigma})`, expected);
  }
  _stats.passed++;
  return { ok: true, anchor };
}

function getStats() {
  const pr = config.pricing || {};
  return { enabled: pr.altSpreadCheckEnabled !== false, tolPp: pr.altSpreadCheckTolPp, maxGapPp: pr.altSpreadCheckMaxGapPp, ..._stats };
}

module.exports = { check, getStats, _cdf, _inv, SIGMA };
