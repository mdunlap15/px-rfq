/**
 * RUNTIME TUNING — adjust model/risk/gating config without a Railway deploy.
 *
 * Generalises services/vig-config-store.js (which does the same job for the
 * vig table alone) to a registry of tunable keys spanning pricing, risk caps
 * and gating.
 *
 * PRECEDENCE (operator-chosen 2026-08-03): "override wins until env changes".
 *   1. At boot config.pricing is populated purely from env. We snapshot each
 *      registered key's value as that key's ENV BASELINE.
 *   2. We load the persisted overrides. Each carries the env baseline in force
 *      when it was written. For EACH KEY independently: if the current env
 *      baseline still matches, APPLY the override; if it changed (someone
 *      edited that var in Railway), DISCARD that key's override — env wins.
 *
 * PER-KEY, deliberately. vig-config-store compares the whole vig config, so
 * editing ANY vig var in Railway drops ALL Config-tab vig edits. That is
 * tolerable for one small table; across ~40 tunables it would mean a single
 * unrelated Railway edit silently reverting everything the operator had set.
 * Here a Railway change only reclaims the key it actually touched.
 *
 * SAFETY. Every key declares bounds, and `danger: true` marks the ones that can
 * expose real money (risk caps, odds/legs limits). Out-of-bounds values are
 * rejected server-side — the UI is not the gate. Nothing here can create a new
 * config key: an unregistered key is refused, so a typo cannot silently write a
 * field the pricer never reads.
 *
 * Persistence is write-behind (2026-10-03): set()/reset() apply in memory and
 * respond even when Supabase is down; see "persistence" below for the
 * load-before-persist rule and the DB-down boot fallback.
 */

const { config } = require('../config');
const log = require('./logger');

const KV_KEY = 'runtime_config_overrides';

let _db = null;
function getDb() {
  if (_db === null) { try { _db = require('./db'); } catch (_) { _db = false; } }
  return _db || null;
}

// --- type coercion / validation -------------------------------------------
const T = {
  number: {
    parse: (v) => (v === '' || v == null ? null : Number(v)),
    valid: (v, d) => Number.isFinite(v) && (d.min == null || v >= d.min) && (d.max == null || v <= d.max),
    describe: (d) => `number${d.min != null ? ` >= ${d.min}` : ''}${d.max != null ? ` <= ${d.max}` : ''}`,
  },
  bool: {
    parse: (v) => (typeof v === 'boolean' ? v : String(v).toLowerCase() === 'true' || String(v) === '1'),
    valid: (v) => typeof v === 'boolean',
    describe: () => 'true / false',
  },
  // JSON object of name -> number (vigBySport, vigByLegCount, caps by sport...)
  numMap: {
    parse: (v) => (typeof v === 'string' ? JSON.parse(v) : v),
    valid: (v, d) => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
      return Object.values(v).every(x => Number.isFinite(Number(x))
        && (d.min == null || Number(x) >= d.min) && (d.max == null || Number(x) <= d.max));
    },
    describe: (d) => `JSON map of name -> number${d.min != null ? ` in [${d.min}, ${d.max}]` : ''}`,
  },
  // array of strings, accepted as CSV or JSON array
  strList: {
    parse: (v) => (Array.isArray(v) ? v
      : String(v).trim().startsWith('[') ? JSON.parse(v)
      : String(v).split(',').map(s => s.trim()).filter(Boolean)),
    valid: (v) => Array.isArray(v) && v.every(x => typeof x === 'string'),
    describe: () => 'comma-separated list (or JSON array)',
  },
};

/**
 * THE REGISTRY. `path` is relative to config.pricing unless it starts with '@',
 * which means top-level `config`. Only keys listed here are tunable.
 */
const REGISTRY = [
  // ---------------- PRICING ----------------
  { key: 'defaultVig', path: 'defaultVig', type: 'number', min: 0, max: 0.2, group: 'pricing', env: 'DEFAULT_VIG',
    label: 'Default vig', help: 'Base per-leg vig when a sport has no override.' },
  { key: 'vigBySport', path: 'vigBySport', type: 'numMap', min: 0, max: 0.2, group: 'pricing', env: 'VIG_BY_SPORT',
    label: 'Vig by sport', help: 'Per-sport vig overriding the default. NOTE: shadowed per-market by vigBySportMarket — check that map before concluding a sport edit took effect.' },
  // Registered so the highest-precedence vig knob is live-editable. Without a
  // row here it would be env-only, meaning the ONLY way to widen a narrowed
  // market mid-bleed is a Railway edit + redeploy — a restart during peak,
  // which is exactly what the push-timing rule exists to avoid.
  { key: 'vigBySportMarket', path: 'vigBySportMarket', type: 'numMap', min: 0.0001, max: 0.2, group: 'pricing', env: 'VIG_BY_SPORT_MARKET',
    label: 'Vig by sport+market', help: 'Keys "<sport>.<marketType>" (e.g. baseball_mlb.total). Takes PRECEDENCE over Vig by sport. Base vig only — prop/MMA/golf floors and the favorite ramp still layer on top. NOTE: on markets with Pinnacle/FD/DK coverage the consensus floor (PRICE_FLOOR_VS_CONSENSUS_PP) usually sets the price, so this knob is inert there; it reaches a price mainly on legs with no book consensus.' },
  { key: 'vigByLegCount', path: 'vigByLegCount', type: 'numMap', min: 0.1, max: 10, group: 'pricing', env: 'VIG_BY_LEG_COUNT',
    label: 'Vig multiplier by leg count', help: 'MULTIPLIER on vig per leg count. Measured 2026-08-03: this drives most of the price gap vs sharp on 5+ leg tickets.' },
  { key: 'parlayLevelVig', path: 'parlayLevelVig', type: 'bool', group: 'pricing', env: 'PARLAY_LEVEL_VIG',
    label: 'Parlay-level vig', help: 'Apply max per-leg vig once instead of compounding per leg.' },
  { key: 'vigFairMultiplier', path: 'vigFairMultiplier', type: 'number', min: 0, max: 0.2, group: 'pricing', env: 'VIG_FAIR_MULTIPLIER', label: 'Vig fair multiplier' },
  { key: 'vigFavoriteSlope', path: 'vigFavoriteSlope', type: 'number', min: 0, max: 2, group: 'pricing', env: 'VIG_FAVORITE_SLOPE', label: 'Favourite vig slope' },
  { key: 'vigFavoriteFloor', path: 'vigFavoriteFloor', type: 'number', min: 0, max: 1, group: 'pricing', env: 'VIG_FAVORITE_FLOOR', label: 'Favourite vig floor' },
  { key: 'vigLongshotThreshold', path: 'vigLongshotThreshold', type: 'number', min: 0, max: 1, group: 'pricing', env: 'VIG_LONGSHOT_THRESHOLD', label: 'Longshot threshold' },
  { key: 'vigLongshotMaxAdd', path: 'vigLongshotMaxAdd', type: 'number', min: 0, max: 0.5, group: 'pricing', env: 'VIG_LONGSHOT_MAX_ADD', label: 'Longshot max add' },
  { key: 'vigMmaMin', path: 'vigMmaMin', type: 'number', min: 0, max: 0.5, group: 'pricing', env: 'VIG_MMA_MIN', label: 'MMA min vig' },
  { key: 'vigPropFloor', path: 'vigPropFloor', type: 'number', min: 0, max: 0.5, group: 'pricing', env: 'VIG_PROP_FLOOR', label: 'Prop vig floor' },
  { key: 'vigSeriesMin', path: 'vigSeriesMin', type: 'number', min: 0, max: 0.5, group: 'pricing', env: 'VIG_SERIES_MIN', label: 'Series min vig' },
  { key: 'vigHeavyFavThreshold', path: 'vigHeavyFavThreshold', type: 'number', min: 0, max: 1, group: 'pricing', env: 'VIG_HEAVY_FAV_THRESHOLD', label: 'Heavy-fav threshold' },
  { key: 'vigHeavyFavFairMarkup', path: 'vigHeavyFavFairMarkup', type: 'number', min: 0, max: 0.5, group: 'pricing', env: 'VIG_HEAVY_FAV_FAIR_MARKUP', label: 'Heavy-fav fair markup' },
  { key: 'vigChalkStackSurcharge', path: 'vigChalkStackSurcharge', type: 'number', min: 0, max: 0.5, group: 'pricing', env: 'VIG_CHALK_STACK_SURCHARGE', label: 'Chalk-stack surcharge' },
  { key: 'priceFloorVsConsensusPp', path: 'priceFloorVsConsensusPp', type: 'number', min: 0, max: 10, group: 'pricing', env: 'PRICE_FLOOR_VS_CONSENSUS_PP',
    label: 'Price floor vs consensus (pp)', help: 'Clamp: never quote more than this far below consensus.' },
  { key: 'devigFavMaxShare', path: 'devigFavMaxShare', type: 'number', min: 0, max: 1, group: 'pricing', env: 'DEVIG_FAV_MAX_SHARE', label: 'De-vig favourite max share' },
  { key: 'confirmationDriftThreshold', path: 'confirmationDriftThreshold', type: 'number', min: 0, max: 1, group: 'pricing', env: 'CONFIRMATION_DRIFT_THRESHOLD',
    label: 'Confirm drift threshold', help: 'Reject a confirm if our price moved more than this since the quote.' },

  // ---------------- RISK (danger) ----------------
  { key: 'maxRiskPerParlay', path: 'maxRiskPerParlay', type: 'number', min: 0, max: 100000, group: 'risk', danger: true, env: 'MAX_RISK_PER_PARLAY', label: 'Max risk per parlay' },
  { key: 'maxRiskPerParlayWithProp', path: 'maxRiskPerParlayWithProp', type: 'number', min: 0, max: 100000, group: 'risk', danger: true, env: 'MAX_RISK_PER_PARLAY_WITH_PROP', label: 'Max risk per parlay (with prop)' },
  { key: 'footballGameMainOnly', path: 'footballGameMainOnly', type: 'bool', group: 'gating', danger: true, env: 'FOOTBALL_GAME_MAIN_ONLY', label: 'NFL/CFB game lines: register MAIN number only (no alt ladder)' },
  { key: 'mlbSeriesEnabled', path: 'mlbSeriesEnabled', type: 'bool', group: 'gating', danger: true, env: 'MLB_SERIES_ENABLED', label: 'Quote MLB playoff series markets' },
  { key: 'maxSeriesGrossExposure', path: 'maxSeriesGrossExposure', type: 'number', min: 0, max: 1000000, group: 'risk', danger: true, env: 'MAX_SERIES_GROSS_EXPOSURE', label: 'Max gross risk per series event' },
  { key: 'maxSeriesRiskPerParlay', path: 'maxSeriesRiskPerParlay', type: 'number', min: 0, max: 100000, group: 'risk', danger: true, env: 'MAX_SERIES_RISK_PER_PARLAY', label: 'Max series risk per parlay' },
  { key: 'maxExposurePerTeam', path: 'maxExposurePerTeam', type: 'number', min: 0, max: 1000000, group: 'risk', danger: true, env: 'MAX_EXPOSURE_PER_TEAM', label: 'Max exposure per team (weighted)' },
  { key: 'maxRawExposurePerTeam', path: 'maxRawExposurePerTeam', type: 'number', min: 0, max: 1000000, group: 'risk', danger: true, env: 'MAX_RAW_EXPOSURE_PER_TEAM', label: 'Max RAW exposure per team (0 = off)' },
  { key: 'maxExposurePerGame', path: 'maxExposurePerGame', type: 'number', min: 0, max: 1000000, group: 'risk', danger: true, env: 'MAX_EXPOSURE_PER_GAME', label: 'Max exposure per game' },
  { key: 'maxExposurePerPlayerDefault', path: 'maxExposurePerPlayerDefault', type: 'number', min: 0, max: 1000000, group: 'risk', danger: true, env: 'MAX_EXPOSURE_PER_PLAYER_DEFAULT', label: 'Max exposure per player (default)' },
  { key: 'maxExposurePerPlayerBySport', path: 'maxExposurePerPlayerBySport', type: 'numMap', min: 0, max: 1000000, group: 'risk', danger: true, env: 'MAX_EXPOSURE_PER_PLAYER_BY_SPORT', label: 'Max exposure per player by sport' },
  // Registered 2026-08-14. These two were env-only, so the 8/14 prop-blackout
  // (every prop RFQ declining on an empty line) could only be corrected by a
  // Railway edit + redeploy — a restart during live hours. Every cap that can
  // dark a market must be adjustable without one.
  { key: 'maxExposurePerLeg', path: 'maxExposurePerLeg', type: 'number', min: 0, max: 1000000, group: 'risk', danger: true, env: 'MAX_EXPOSURE_PER_LEG',
    label: 'Max exposure per line/selection (0 = off)', help: 'RAW worst-case payout on one line-day. Enforced exactly at confirm; quote time only darks an already-full line.' },
  { key: 'maxExposurePerLegProp', path: 'maxExposurePerLegProp', type: 'number', min: 0, max: 1000000, group: 'risk', danger: true, env: 'MAX_EXPOSURE_PER_LEG_PROP',
    label: 'Max exposure per PROP line (0 = use the shared cap)', help: 'Tighter ceiling for player-prop lines; min() with the shared per-line cap.' },
  { key: 'maxOdds', path: 'maxOdds', type: 'number', min: 100, max: 1000000, group: 'risk', danger: true, env: 'MAX_ODDS', label: 'Max offered odds (American)' },
  { key: 'maxLegs', path: 'maxLegs', type: 'number', min: 1, max: 20, group: 'risk', danger: true, env: 'MAX_LEGS', label: 'Max legs' },
  { key: 'useRawPerTeamExposure', path: 'useRawPerTeamExposure', type: 'bool', group: 'risk', danger: true, env: 'USE_RAW_PER_TEAM_EXPOSURE', label: 'Use RAW per-team exposure as primary cap' },
  { key: 'largeParlayFreezeSize', path: 'largeParlayFreezeSize', type: 'number', min: 0, max: 20, group: 'risk', danger: true, env: 'LARGE_PARLAY_FREEZE_SIZE', label: 'Large-parlay freeze size' },
  { key: 'largeParlayFreezeSeconds', path: 'largeParlayFreezeSeconds', type: 'number', min: 0, max: 86400, group: 'risk', danger: true, env: 'LARGE_PARLAY_FREEZE_SECONDS', label: 'Large-parlay freeze seconds' },
  { key: 'teamCooldownSeconds', path: 'teamCooldownSeconds', type: 'number', min: 0, max: 86400, group: 'risk', env: 'TEAM_COOLDOWN_SECONDS', label: 'Team cooldown seconds' },
  { key: 'pendingReservationDiscount', path: 'pendingReservationDiscount', type: 'number', min: 0, max: 1, group: 'risk', env: 'PENDING_RESERVATION_DISCOUNT', label: 'Pending reservation discount (INERT)',
    help: 'INERT since 2026-09-26: team/game caps read confirmed + in-flight confirms only, and confirms are charged at 100%. Changing this does nothing.' },

  // ---------------- GATING ----------------
  { key: 'sgpAllowedCombos', path: 'sgpAllowedCombos', type: 'strList', group: 'gating', danger: true, env: 'SGP_ALLOWED_COMBOS',
    label: 'SGP allowed combos', help: 'Which same-game combos may quote at all. Removing one stops those parlays entirely.' },
  // Registered 2026-09-28 with the NHL SGP block so a sport can be re-opened
  // (or another blocked) without a Railway edit — that restarts the trader.
  { key: 'sgpBlockedSports', path: 'sgpBlockedSports', type: 'strList', group: 'gating', danger: true, env: 'SGP_BLOCKED_SPORTS',
    label: 'SGP blocked sports', help: 'Sport keys (e.g. icehockey_nhl) on which NO same-game parlay quotes, whatever SGP allowed combos says. Declines as sgp_sport_blocked with combo=/dir=/markets= in the detail for demand monitoring. Empty = no sport blocked (re-opens them to the combo allowlist).' },
  { key: 'sgpCorrelationByCombo', path: 'sgpCorrelationByCombo', type: 'numMap', min: 0.1, max: 5, group: 'gating', danger: true, env: 'SGP_CORRELATION_BY_COMBO',
    label: 'SGP correlation by combo', help: 'Multiplier on fair for 2-leg same-game. Values below 1.00 are FLOORED to 1.00 at pricing (the grid never quotes below independent). NOTE 2026-08-03: Railway sets spread_fav_under / spread_dog_over to 1.08 (code defaults 1.00 since 2026-09-27, were 0.95). Settled data says current calibration is fine (z=+0.30) — do not "restore" on fill-rate grounds.' },
  { key: 'sgpCorrelation3PlusByCombo', path: 'sgpCorrelation3PlusByCombo', type: 'numMap', min: 0.1, max: 5, group: 'gating', danger: true, env: 'SGP_CORRELATION_3PLUS_BY_COMBO', label: 'SGP correlation (3+ legs)', help: 'Values below 1.00 are FLOORED to 1.00 at pricing.' },
  { key: 'sgpVigMultiplier', path: 'sgpVigMultiplier', type: 'number', min: 0.1, max: 10, group: 'gating', env: 'SGP_VIG_MULTIPLIER', label: 'SGP vig multiplier' },
  { key: 'sgpPropMlCorrBoost', path: 'sgpPropMlCorrBoost', type: 'number', min: 0, max: 2, group: 'gating', env: 'SGP_PROP_ML_CORR_BOOST', label: 'SGP prop+ML correlation boost' },
  { key: 'propLaunchAllowlist', path: 'propLaunchAllowlist', type: 'strList', group: 'gating', danger: true, env: 'PROP_LAUNCH_ALLOWLIST',
    label: 'Prop launch allowlist', help: '<sport>.<propType> keys allowed to quote. Not listed = never registers.' },
  { key: 'propMinBooksWithBothSides', path: 'propMinBooksWithBothSides', type: 'number', min: 1, max: 10, group: 'gating', env: 'PROP_MIN_BOOKS_WITH_BOTH_SIDES', label: 'Prop min books (both sides)' },
  { key: 'tennisSetsMinBooks', path: 'tennisSetsMinBooks', type: 'number', min: 1, max: 6, group: 'gating', env: 'TENNIS_SETS_MIN_BOOKS',
    label: 'Tennis sets min books', help: 'Minimum books quoting a tennis SET market (1st-set ML / total sets / win-a-set) before it prices. Set boards are the thinnest we quote — alternate_set_totals is often a single book.' },
  { key: 'stalePriceMinutes', path: 'stalePriceMinutes', type: 'number', min: 1, max: 240, group: 'gating', danger: true, env: 'STALE_PRICE_MINUTES',
    label: 'Stale price minutes', help: 'Decline if the odds cache is older than this. Raising it quotes off staler prices.' },
  // Registered 2026-09-26 so a per-sport stale threshold can be changed without
  // a Railway edit — that edit restarted the trader at peak CFB Saturday.
  // ⚠ A runtime edit REPLACES the whole map: a sport left out falls back to
  // Stale price minutes (10), i.e. LOOSER. Always send the full map.
  { key: 'stalePriceMinutesBySport', path: 'stalePriceMinutesBySport', type: 'numMap', min: 1, max: 240, group: 'gating', danger: true, env: 'STALE_PRICE_MINUTES_BY_SPORT',
    label: 'Stale price minutes by sport', help: 'Per-sport stale threshold (minutes). Edit the FULL map — a sport you drop falls back to Stale price minutes (looser).' },
  // Pair-trim A/B splits (2026-10-01): runtime so an arm can start or stop
  // without a Railway edit (= restart). Read per RFQ in pricer.js.
  { key: 'mlPairTrimPercent', path: 'mlPairTrimPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'ML_PAIR_TRIM_PERCENT', label: 'MLB ML-pair trim A/B % (0 = dark)' },
  { key: 'freshGateEnabled', path: 'freshGateEnabled', type: 'bool', group: 'gating', env: 'FRESH_GATE_ENABLED', label: 'Near-start freshness gate on' },
  { key: 'freshGateWindowMin', path: 'freshGateWindowMin', type: 'number', min: 5, max: 1440, group: 'gating', env: 'FRESH_GATE_WINDOW_MIN', label: 'Freshness gate: minutes before start it applies' },
  { key: 'nflTdGameSgpEnabled', path: 'nflTdGameSgpEnabled', type: 'bool', group: 'gating', danger: true, env: 'NFL_TD_GAME_SGP_ENABLED', label: 'NFL anytime-TD + one game leg (ML/spread/total) same-game parlays, measured factors' },
  { key: 'nflTdSgpEnabled', path: 'nflTdSgpEnabled', type: 'bool', group: 'gating', danger: true, env: 'NFL_TD_SGP_ENABLED', label: 'NFL anytime-TD same-game parlays (2-4 TD legs, no QB)' },
  { key: 'freshGateExempt', path: 'freshGateExempt', type: 'strList', group: 'gating', danger: true, env: 'FRESH_GATE_EXEMPT', label: 'Freshness gate: exempt marketType prefixes / sport keys', help: 'Default mov_,series_winner,outright_,golf_outrights. Add golf_matchups to let DataGolf-priced golf matchups quote near the tee (boards measured ~90 min old).' },
  { key: 'freshGateMaxAgeSec', path: 'freshGateMaxAgeSec', type: 'number', min: 15, max: 1800, group: 'gating', env: 'FRESH_GATE_MAX_AGE_SEC', label: 'Freshness gate: max odds age (seconds)' },
  { key: 'tennisToaOnly', path: 'tennisToaOnly', type: 'bool', group: 'gating', env: 'TENNIS_TOA_ONLY', label: 'Tennis: TOA odds only (no Pinnacle-direct / Bovada / DK scrape boards)' },
  { key: 'tennisRequireToaSource', path: 'tennisRequireToaSource', type: 'bool', group: 'gating', env: 'TENNIS_REQUIRE_TOA_SOURCE', label: 'Tennis game spread / total: only off TOA (fresh) prices' },
  { key: 'tennisGameMarginEnabled', path: 'tennisGameMarginEnabled', type: 'bool', group: 'pricing', env: 'TENNIS_GAME_MARGIN', label: 'Tennis game spread / total games at the order-book margins' },
  { key: 'tennisSpreadMinEv', path: 'tennisSpreadMinEv', type: 'number', min: 0, max: 0.5, group: 'pricing', env: 'TENNIS_SPREAD_MIN_EV', label: 'Tennis game spread: min EV on the side we hold' },
  { key: 'tennisDogMinEv', path: 'tennisDogMinEv', type: 'number', min: 0, max: 0.5, group: 'pricing', env: 'TENNIS_DOG_MIN_EV', label: 'Tennis game spread: min EV when the side we hold is the dog' },
  { key: 'obRelayEnabled', path: 'obRelayEnabled', type: 'bool', group: 'pricing', env: 'OB_RELAY_ENABLED', label: 'Use the order-book fair relay for parlay legs' },
  { key: 'obRelayMaxAgeSec', path: 'obRelayMaxAgeSec', type: 'number', min: 30, max: 3600, group: 'pricing', env: 'OB_RELAY_MAX_AGE_SEC', label: 'Order-book relay: max fair age, seconds' },
  { key: 'obRelayMaxGapPp', path: 'obRelayMaxGapPp', type: 'number', min: 0.005, max: 0.5, group: 'pricing', env: 'OB_RELAY_MAX_GAP_PP', label: 'Order-book relay: own fair wins if more adverse by more than (prob)' },
  { key: 'obRelayAskMaxAgeSec', path: 'obRelayAskMaxAgeSec', type: 'number', min: 30, max: 3600, group: 'pricing', env: 'OB_RELAY_ASK_MAX_AGE_SEC', label: 'Order-book relay: max resting-offer ask age, seconds' },
  { key: 'obRelayHoldsMaxAgeSec', path: 'obRelayHoldsMaxAgeSec', type: 'number', min: 30, max: 3600, group: 'pricing', env: 'OB_RELAY_HOLDS_MAX_AGE_SEC', label: 'Order-book relay: max holds snapshot age, seconds' },
  { key: 'confirmAdverseDriftThreshold', path: 'confirmAdverseDriftThreshold', type: 'number', min: 0, max: 1, group: 'pricing', env: 'CONFIRM_ADVERSE_DRIFT', label: 'Confirm: reject if fair moved against us by more than (fraction; 0 = off)' },
  { key: 'nearStartActivePropHours', path: 'nearStartActivePropHours', type: 'number', min: 0, max: 48, group: 'pricing', env: 'NEAR_START_ACTIVE_PROP_HOURS', label: 'Near-start refresh: props of RFQ-active events out to N hours (0 = off)' },
  { key: 'nearStartActivePropTargetAgeSec', path: 'nearStartActivePropTargetAgeSec', type: 'number', min: 30, max: 900, group: 'pricing', env: 'NEAR_START_ACTIVE_PROP_TARGET_AGE_SEC', label: 'Near-start refresh: target age of active-event props beyond the window (s)' },
  { key: 'nearStartActivePropMaxEvents', path: 'nearStartActivePropMaxEvents', type: 'number', min: 0, max: 30, group: 'pricing', env: 'NEAR_START_ACTIVE_PROP_MAX_EVENTS', label: 'Near-start refresh: max active-event prop batches beyond the window per pass' },
  { key: 'calibEnabled', path: 'calibEnabled', type: 'bool', group: 'pricing', env: 'CALIB_ENABLED', label: 'Measured fair calibration: honest EV + margin floor over calibrated fair' },
  { key: 'calibMinMarginPct', path: 'calibMinMarginPct', type: 'number', min: 0, max: 50, group: 'pricing', env: 'CALIB_MIN_MARGIN_PCT', label: 'Calibration: minimum margin over calibrated fair (% relative)' },
  { key: 'calibPriorHits', path: 'calibPriorHits', type: 'number', min: 1, max: 1000, group: 'pricing', env: 'CALIB_PRIOR_HITS', label: 'Calibration: shrinkage prior (expected hits per level)' },
  { key: 'calibDays', path: 'calibDays', type: 'number', min: 14, max: 365, group: 'pricing', env: 'CALIB_DAYS', label: 'Calibration: lookback (days of settled fills)' },
  { key: 'calibFloorMult', path: 'calibFloorMult', type: 'number', min: 0.8, max: 1.5, group: 'pricing', env: 'CALIB_FLOOR_MULT', label: 'Calibration: book-wide floor on the bettor-hit multiplier (EV + pricing)' },
  { key: 'calibFloorMultProp', path: 'calibFloorMultProp', type: 'number', min: 0.8, max: 1.5, group: 'pricing', env: 'CALIB_FLOOR_MULT_PROP', label: 'Calibration: floor on the multiplier for player-prop parlays (EV + pricing)' },
  { key: 'calibFloorMultSgp', path: 'calibFloorMultSgp', type: 'number', min: 0.8, max: 1.5, group: 'pricing', env: 'CALIB_FLOOR_MULT_SGP', label: 'Calibration: floor for game-line same-game parlays in the SGP-floor A/B arm (pricing only)' },
  { key: 'calibSgpFloorPercent', path: 'calibSgpFloorPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'CALIB_SGP_FLOOR_PERCENT', label: 'SGP calibration-floor A/B % (0 = dark)', help: 'Game-line same-game parlays (not NFL 3+ legs): floor arm uses calibFloorMultSgp instead of the 1.10 book-wide floor and skips the 2-leg selection factor. Arm md5(sgf:+parlayId).' },
  { key: 'calibMinMult', path: 'calibMinMult', type: 'number', min: 0.5, max: 1, group: 'pricing', env: 'CALIB_MIN_MULT', label: 'Calibration: lowest EV multiplier (segments in our favour)' },
  { key: 'calibMaxMult', path: 'calibMaxMult', type: 'number', min: 1, max: 2, group: 'pricing', env: 'CALIB_MAX_MULT', label: 'Calibration: highest multiplier' },
  { key: 'altSpreadCheckEnabled', path: 'altSpreadCheckEnabled', type: 'bool', group: 'pricing', env: 'ALT_SPREAD_CHECK', label: 'Off-main spread cross-check vs main line + moneyline (decline on mismatch)' },
  { key: 'altSpreadCheckTolPp', path: 'altSpreadCheckTolPp', type: 'number', min: 0, max: 0.2, group: 'pricing', env: 'ALT_SPREAD_CHECK_TOL_PP', label: 'Alt-spread check: monotonic tolerance (prob)' },
  { key: 'altSpreadCheckMaxGapPp', path: 'altSpreadCheckMaxGapPp', type: 'number', min: 0.02, max: 0.5, group: 'pricing', env: 'ALT_SPREAD_CHECK_MAX_GAP_PP', label: 'Alt-spread check: max gap vs main-line model (prob)' },
  { key: 'calibSegEnabled', path: 'calibSegEnabled', type: 'bool', group: 'pricing', env: 'CALIB_SEG_ENABLED', label: 'Calibration: let a segment that clears the evidence bar price below the book-wide floor' },
  { key: 'calibSegMinTickets', path: 'calibSegMinTickets', type: 'number', min: 50, max: 10000, group: 'pricing', env: 'CALIB_SEG_MIN_TICKETS', label: 'Calibration evidence bar: settled tickets a segment needs (each half needs a quarter)' },
  { key: 'calibSegChildMinExpected', path: 'calibSegChildMinExpected', type: 'number', min: 0, max: 500, group: 'pricing', env: 'CALIB_SEG_CHILD_MIN_EXPECTED', label: 'Calibration evidence bar: expected hits a thin child needs before it can keep the parent discount' },
  { key: 'calibSegChildZ', path: 'calibSegChildZ', type: 'number', min: 0, max: 4, group: 'pricing', env: 'CALIB_SEG_CHILD_Z', label: 'Calibration evidence bar: a thin child keeps the parent discount only if ratio + this x SE < book floor' },
  { key: 'calibSegFloorMin', path: 'calibSegFloorMin', type: 'number', min: 0.8, max: 1.5, group: 'pricing', env: 'CALIB_SEG_FLOOR_MIN', label: 'Calibration evidence bar: lowest multiplier a qualifying segment may take (1.00 = never under raw fair)' },
  { key: 'creatorTierEnabled', path: 'creatorTierEnabled', type: 'bool', group: 'pricing', env: 'CREATOR_TIER_ENABLED', label: 'Creator size tiers: cap new/unknown and sharp creators' },
  { key: 'creatorTierNewMaxRisk', path: 'creatorTierNewMaxRisk', type: 'number', min: 1, max: 100000, group: 'pricing', env: 'CREATOR_TIER_NEW_MAX_RISK', label: 'Creator tiers: max risk per ticket for new/unknown creators ($)' },
  { key: 'creatorTierSharpMaxRisk', path: 'creatorTierSharpMaxRisk', type: 'number', min: 1, max: 100000, group: 'pricing', env: 'CREATOR_TIER_SHARP_MAX_RISK', label: 'Creator tiers: max risk per ticket for sharp creators ($)' },
  { key: 'creatorTierTrustMinSettled', path: 'creatorTierTrustMinSettled', type: 'number', min: 0, max: 1000, group: 'pricing', env: 'CREATOR_TIER_TRUST_MIN_SETTLED', label: 'Creator tiers: settled tickets before a creator is trusted' },
  { key: 'creatorTierSharpMinN', path: 'creatorTierSharpMinN', type: 'number', min: 3, max: 1000, group: 'pricing', env: 'CREATOR_TIER_SHARP_MIN_N', label: 'Creator tiers: min settled tickets to judge sharp' },
  { key: 'creatorTierExempt', path: 'creatorTierExempt', type: 'strList', group: 'pricing', env: 'CREATOR_TIER_EXEMPT', label: 'Creator tiers: exempt creator ids (full or prefix)', help: 'Listed creators are treated as trusted (no tier cap). A runtime edit replaces the whole list.' },
  { key: 'creatorTierSharpZ', path: 'creatorTierSharpZ', type: 'number', min: 0.1, max: 10, group: 'pricing', env: 'CREATOR_TIER_SHARP_Z', label: 'Creator tiers: z (bettor hits over fair) that marks a creator sharp' },
  { key: 'legDriftCorrectionPercent', path: 'legDriftCorrectionPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'LEG_DRIFT_CORRECTION_PERCENT', label: 'Leg-drift correction A/B % (0 = dark)' },
  { key: 'legDriftCorrectionMinN', path: 'legDriftCorrectionMinN', type: 'number', min: 5, max: 1000, group: 'pricing', env: 'LEG_DRIFT_CORRECTION_MIN_N', label: 'Leg-drift correction: min distinct legs per family' },
  { key: 'legDriftCorrectionZ', path: 'legDriftCorrectionZ', type: 'number', min: 0.5, max: 10, group: 'pricing', env: 'LEG_DRIFT_CORRECTION_Z', label: 'Leg-drift correction: min z of the adverse drift' },
  { key: 'legDriftCorrectionMaxPct', path: 'legDriftCorrectionMaxPct', type: 'number', min: 0, max: 10, group: 'pricing', env: 'LEG_DRIFT_CORRECTION_MAX_PCT', label: 'Leg-drift correction: cap (% of fair)' },
  { key: 'legDriftCorrectionOverrides', path: 'legDriftCorrectionOverrides', type: 'numMap', min: 0, max: 1.1, group: 'pricing', env: 'LEG_DRIFT_CORRECTION_OVERRIDES', label: 'Leg-drift correction overrides {family key: multiplier | 0}' },
  { key: 'nbaPropTMinusMinutes', path: 'nbaPropTMinusMinutes', type: 'number', min: 0, max: 2880, group: 'pricing', env: 'NBA_PROP_TMINUS_MINUTES', label: 'NBA props listed only inside T-minus (minutes, 0 = off)' },
  { key: 'nbaPropEarlyGatePercent', path: 'nbaPropEarlyGatePercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'NBA_PROP_EARLY_GATE_PERCENT', label: 'NBA early-prop timing A/B % (0 = dark)' },
  { key: 'nbaPropEarlyGateHours', path: 'nbaPropEarlyGateHours', type: 'number', min: 0.5, max: 48, group: 'pricing', env: 'NBA_PROP_EARLY_GATE_HOURS', label: 'NBA early-prop gate: hours before tip' },
  { key: 'nhlPropEarlyGatePercent', path: 'nhlPropEarlyGatePercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'NHL_PROP_EARLY_GATE_PERCENT', label: 'NHL early-prop timing A/B % (0 = dark)' },
  { key: 'nhlPropEarlyGateHours', path: 'nhlPropEarlyGateHours', type: 'number', min: 0.5, max: 48, group: 'pricing', env: 'NHL_PROP_EARLY_GATE_HOURS', label: 'NHL early-prop gate: hours before puck drop' },
  { key: 'propBookCapPercent', path: 'propBookCapPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'PROP_BOOK_CAP_PERCENT', label: 'Prop book cap A/B % (0 = dark)' },
  { key: 'propBookCapRelPct', path: 'propBookCapRelPct', type: 'number', min: 0, max: 20, group: 'pricing', env: 'PROP_BOOK_CAP_REL_PCT', label: 'Prop book cap: max % more generous than the best book' },
  { key: 'twoLegBookMatchPercent', path: 'twoLegBookMatchPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'TWO_LEG_BOOK_MATCH_PERCENT', label: '2-leg cross-game book-match A/B % (0 = dark)' },
  { key: 'obParityEnabled', path: 'obParityEnabled', type: 'bool', group: 'pricing', env: 'OB_PARITY_ENABLED', label: 'Order-book parity master switch (cutoffs, windows, scope, odds limits, per-leg asks, fill hold, confirm EV floor)' },
  { key: 'obFairMethod', path: 'obFairMethod', type: 'bool', group: 'pricing', env: 'OB_FAIR_METHOD', label: 'Order-book fair method in the consensus builders (median, distinct prices, >=3 books else Pinnacle, sport anchors)' },
  { key: 'obCutoffEnabled', path: 'obCutoffEnabled', type: 'bool', group: 'pricing', env: 'OB_CUTOFF_ENABLED', label: 'OB parity: per-sport start cutoffs' },
  { key: 'obWindowsEnabled', path: 'obWindowsEnabled', type: 'bool', group: 'pricing', env: 'OB_WINDOWS_ENABLED', label: 'OB parity: listing windows for props / soccer / tennis' },
  { key: 'obMarketScopeEnabled', path: 'obMarketScopeEnabled', type: 'bool', group: 'pricing', env: 'OB_MARKET_SCOPE_ENABLED', label: 'OB parity: market scope (tennis total games, NHL puck line/team/period totals, soccer double chance/team totals/3-way NO off)' },
  { key: 'obEligibilityEnabled', path: 'obEligibilityEnabled', type: 'bool', group: 'pricing', env: 'OB_ELIGIBILITY_ENABLED', label: 'OB parity: odds limits, prop book minimums, $500 football longshot-side cap' },
  { key: 'obLegAskEnabled', path: 'obLegAskEnabled', type: 'bool', group: 'pricing', env: 'OB_LEG_ASK_ENABLED', label: 'OB parity: price in-scope legs at the order book per-leg ask' },
  { key: 'obFillHoldEnabled', path: 'obFillHoldEnabled', type: 'bool', group: 'pricing', env: 'OB_FILL_HOLD_ENABLED', label: 'OB parity: hold a line/player after a large fill' },
  { key: 'obNbaMinEvPct', path: 'obNbaMinEvPct', type: 'number', min: 0, max: 20, group: 'pricing', env: 'OB_NBA_MIN_EV_PCT', label: 'OB parity: NBA per-leg EV % (order book 4)' },
  { key: 'obSoccerMinEvPct', path: 'obSoccerMinEvPct', type: 'number', min: 0, max: 20, group: 'pricing', env: 'OB_SOCCER_MIN_EV_PCT', label: 'OB parity: soccer two-way per-leg EV floor % (order book 1.2)' },
  { key: 'obNbaGamePaused', path: 'obNbaGamePaused', type: 'bool', group: 'pricing', env: 'OB_NBA_GAME_PAUSED', label: 'OB parity: NBA game lines paused (as on the order book since 12/3) — props still quote' },
  { key: 'obCfbPropsOff', path: 'obCfbPropsOff', type: 'bool', group: 'pricing', env: 'OB_CFB_PROPS_OFF', label: 'OB parity: CFB player props off (as on the order book)' },
  { key: 'obNcaabMinEvPct', path: 'obNcaabMinEvPct', type: 'number', min: 0, max: 20, group: 'pricing', env: 'OB_NCAAB_MIN_EV_PCT', label: 'OB parity: NCAAB per-leg EV % (order book 4)' },
  { key: 'obNcaabTotalOverMarginPct', path: 'obNcaabTotalOverMarginPct', type: 'number', min: 0, max: 20, group: 'pricing', env: 'OB_NCAAB_TOTAL_OVER_MARGIN_PCT', label: 'OB parity: extra EV % on an NCAAB full-game OVER (order book 3)' },
  { key: 'obNhlMinEvPct', path: 'obNhlMinEvPct', type: 'number', min: 0, max: 20, group: 'pricing', env: 'OB_NHL_MIN_EV_PCT', label: 'OB parity: NHL game-line EV floor % (order book 4)' },
  { key: 'obNhlPeriodMinEvPct', path: 'obNhlPeriodMinEvPct', type: 'number', min: 0, max: 20, group: 'pricing', env: 'OB_NHL_PERIOD_MIN_EV_PCT', label: 'OB parity: NHL period-line EV floor % (order book 3)' },
  { key: 'obCfbPeriodMinEvPct', path: 'obCfbPeriodMinEvPct', type: 'number', min: 0, max: 20, group: 'pricing', env: 'OB_CFB_PERIOD_MIN_EV_PCT', label: 'OB parity: CFB 1H / Q1 minimum EV % (order book 2.5; below it the leg declines)' },
  { key: 'obGolfMatchupMinEvPct', path: 'obGolfMatchupMinEvPct', type: 'number', min: 0, max: 20, group: 'pricing', env: 'OB_GOLF_MATCHUP_MIN_EV_PCT', label: 'OB parity: golf matchup per-leg EV % (order book 4)' },
  { key: 'obTennisGiveBackPp', path: 'obTennisGiveBackPp', type: 'number', min: 0, max: 5, group: 'pricing', env: 'OB_TENNIS_GIVE_BACK_PP', label: 'OB parity: tennis margin given back off the raw mirror (pp)' },
  { key: 'obNhlOverLengthenPp', path: 'obNhlOverLengthenPp', type: 'number', min: 0, max: 10, group: 'pricing', env: 'OB_NHL_OVER_LENGTHEN_PP', label: 'OB parity: NHL prop overs lengthened (pp) → bettor under +pp' },
  { key: 'obScorerLengthenPp', path: 'obScorerLengthenPp', type: 'number', min: 0, max: 10, group: 'pricing', env: 'OB_SCORER_LENGTHEN_PP', label: 'OB parity: TD / goal-scorer NO lengthened (pp) → bettor YES +pp' },
  { key: 'obLongshotSideCapUsd', path: 'obLongshotSideCapUsd', type: 'number', min: 0, max: 100000, group: 'pricing', env: 'OB_LONGSHOT_SIDE_CAP_USD', label: 'OB parity: max risk on a ticket with a football leg >= 75% ($)' },
  { key: 'obFillHoldUsd', path: 'obFillHoldUsd', type: 'number', min: 1, max: 1000000, group: 'pricing', env: 'OB_FILL_HOLD_USD', label: 'OB parity: fill-hold trigger ($ of leg risk on one line)' },
  { key: 'obFillHoldWindowSec', path: 'obFillHoldWindowSec', type: 'number', min: 1, max: 3600, group: 'pricing', env: 'OB_FILL_HOLD_WINDOW_SEC', label: 'OB parity: fill-hold trigger window (s)' },
  { key: 'obFillHoldSec', path: 'obFillHoldSec', type: 'number', min: 0, max: 3600, group: 'pricing', env: 'OB_FILL_HOLD_SEC', label: 'OB parity: fill-hold length (s)' },
  { key: 'obConfirmMinEvPct', path: 'obConfirmMinEvPct', type: 'number', min: 0, max: 10, group: 'pricing', env: 'OB_CONFIRM_MIN_EV_PCT', label: 'OB parity: reject a confirm whose EV vs fresh fair fell below this % (0 = off)' },
  { key: 'obParlayProductEnabled', path: 'obParlayProductEnabled', type: 'bool', group: 'pricing', env: 'OB_PARLAY_PRODUCT_ENABLED', label: 'OB parity: a parlay with every leg at the order book price = product of those prices + calibrated floor, no parlay-level A/B layers' },
  { key: 'obCalibMarginPct', path: 'obCalibMarginPct', type: 'number', min: 0, max: 20, group: 'pricing', env: 'OB_CALIB_MARGIN_PCT', label: 'OB parity: margin % over calibrated break-even that floors an order-book-priced parlay' },
  { key: 'calibHardFloorEnabled', path: 'calibHardFloorEnabled', type: 'bool', group: 'pricing', env: 'CALIB_HARD_FLOOR', label: 'Hard EV floor: no quote below calibrated break-even + margin at any stake size (overrides every A/B arm)' },
  { key: 'obStartCutoffSec', path: 'obStartCutoffSec', type: 'numMap', min: 0, max: 7200, group: 'pricing', env: 'OB_START_CUTOFF_SEC', label: 'OB parity: start cutoff seconds by family (nfl,cfb,nba,nhl,ncaab,tennis,soccer,q1) — merged over defaults' },
  { key: 'obWindows', path: 'obWindows', type: 'numMap', min: 0, max: 100000, group: 'pricing', env: 'OB_WINDOWS', label: 'OB parity: listing windows (min) — nfl_props,nfl_td,nfl_defensive,cfb_props,nba_props,nhl_props,nhl_goal,soccer,tennis — merged over defaults' },
  { key: 'xgBookMatchPercent', path: 'xgBookMatchPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'XG_BOOK_MATCH_PERCENT', label: '3+ leg cross-game book-match A/B % (0 = dark)' },
  { key: 'twoLegBookMatchMinEdgePct', path: 'twoLegBookMatchMinEdgePct', type: 'number', min: 0, max: 20, group: 'pricing', env: 'TWO_LEG_BOOK_MATCH_MIN_EDGE_PCT', label: '2-leg book-match arm: min % over raw fair' },
  { key: 'twoLegWidenPercent', path: 'twoLegWidenPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'TWO_LEG_WIDEN_PERCENT', label: '2-leg (fair 30-50%) widen A/B % (0 = dark)' },
  { key: 'twoLegWidenRelPct', path: 'twoLegWidenRelPct', type: 'number', min: 0.1, max: 20, group: 'pricing', env: 'TWO_LEG_WIDEN_REL_PCT', label: '2-leg widen arm: relative price add, %' },
  { key: 'twoLegWidenMinFair', path: 'twoLegWidenMinFair', type: 'number', min: 0, max: 1, group: 'pricing', env: 'TWO_LEG_WIDEN_MIN_FAIR', label: '2-leg widen scope: min joint fair' },
  { key: 'twoLegWidenMaxFair', path: 'twoLegWidenMaxFair', type: 'number', min: 0, max: 1, group: 'pricing', env: 'TWO_LEG_WIDEN_MAX_FAIR', label: '2-leg widen scope: max joint fair (exclusive)' },
  { key: 'crossGameWidenPercent', path: 'crossGameWidenPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'CROSS_GAME_WIDEN_PERCENT', label: 'Cross-game widen A/B % (0 = dark)' },
  { key: 'crossGameWidenRelPct', path: 'crossGameWidenRelPct', type: 'number', min: 0.1, max: 20, group: 'pricing', env: 'CROSS_GAME_WIDEN_REL_PCT', label: 'Cross-game widen arm: relative price add, %' },
  { key: 'crossGameWidenExcludeSports', path: 'crossGameWidenExcludeSports', type: 'strList', group: 'pricing', env: 'CROSS_GAME_WIDEN_EXCLUDE_SPORTS', label: 'Cross-game widen: sports excluded (any leg)', help: 'Default politics (election legs are priced at the order book\'s exact MIN_EV). A runtime edit replaces the whole list.' },
  { key: 'segNarrowPercent', path: 'segNarrowPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'SEG_NARROW_PERCENT', label: 'Segment narrow A/B % (0 = dark)' },
  { key: 'segNarrowRelPct', path: 'segNarrowRelPct', type: 'number', min: 2, max: 20, group: 'pricing', env: 'SEG_NARROW_REL_PCT', label: 'Segment narrow arm: cap at raw fair + this %' },
  { key: 'segNarrowScopes', path: 'segNarrowScopes', type: 'strList', group: 'pricing', env: 'SEG_NARROW_SCOPES', label: 'Segment narrow: scopes in the test', help: 'Default cfb_xg,sgp3,bball_xg (CFB 2-3 leg cross-game; 3+ leg same-game ex-NFL; NBA/NCAAB 2-3 leg cross-game). A runtime edit replaces the whole list.' },
  { key: 'segNarrowMaxLegGapPp', path: 'segNarrowMaxLegGapPp', type: 'number', min: 0.5, max: 10, group: 'pricing', env: 'SEG_NARROW_MAX_LEG_GAP_PP', label: 'Segment narrow: max book consensus over our leg fair, pp (else skip)' },
  { key: 'crossGameFactorPercent', path: 'crossGameFactorPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'CROSS_GAME_FACTOR_PERCENT', label: 'Cross-game selection factor A/B % (0 = dark)' },
  { key: 'crossGameFactorMult2', path: 'crossGameFactorMult2', type: 'number', min: 1, max: 1.25, group: 'pricing', env: 'CROSS_GAME_FACTOR_MULT_2', label: 'Cross-game factor: fair + offered multiplier, 2 legs' },
  { key: 'crossGameFactorMult3', path: 'crossGameFactorMult3', type: 'number', min: 1, max: 1.25, group: 'pricing', env: 'CROSS_GAME_FACTOR_MULT_3', label: 'Cross-game factor: fair + offered multiplier, 3 legs' },
  { key: 'crossGameFactorMult4', path: 'crossGameFactorMult4', type: 'number', min: 1, max: 1.25, group: 'pricing', env: 'CROSS_GAME_FACTOR_MULT_4', label: 'Cross-game factor: fair + offered multiplier, 4+ legs' },
  { key: 'crossGameFactorMinFair', path: 'crossGameFactorMinFair', type: 'number', min: 0, max: 0.99, group: 'pricing', env: 'CROSS_GAME_FACTOR_MIN_FAIR', label: 'Cross-game factor: min joint fair' },
  { key: 'crossGameFactorExcludeSports', path: 'crossGameFactorExcludeSports', type: 'strList', group: 'pricing', env: 'CROSS_GAME_FACTOR_EXCLUDE_SPORTS', label: 'Cross-game factor: sports excluded (any leg)', help: 'Measured in our favour: NCAAF 0.84, NBA 0.83. A runtime edit replaces the whole list.' },
  { key: 'twoLegFactorPercent', path: 'twoLegFactorPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'TWO_LEG_FACTOR_PERCENT', label: '2-leg selection factor A/B % (0 = dark)' },
  { key: 'twoLegFactorMult', path: 'twoLegFactorMult', type: 'number', min: 1, max: 1.5, group: 'pricing', env: 'TWO_LEG_FACTOR_MULT', label: '2-leg selection factor: fair + offered multiplier' },
  { key: 'twoLegFactorMinFair', path: 'twoLegFactorMinFair', type: 'number', min: 0, max: 0.99, group: 'pricing', env: 'TWO_LEG_FACTOR_MIN_FAIR', label: '2-leg selection factor: min joint fair' },
  { key: 'twoLegFactorMaxFair', path: 'twoLegFactorMaxFair', type: 'number', min: 0.01, max: 1, group: 'pricing', env: 'TWO_LEG_FACTOR_MAX_FAIR', label: '2-leg selection factor: max joint fair (exclusive)' },
  { key: 'footballCeilingPercent', path: 'footballCeilingPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'FOOTBALL_CEILING_PERCENT', label: 'Football 3+ leg margin ceiling A/B % (0 = dark)' },
  { key: 'footballCeiling3LegPct', path: 'footballCeiling3LegPct', type: 'number', min: 1, max: 50, group: 'pricing', env: 'FOOTBALL_CEILING_3LEG_PCT', label: 'Football ceiling: max margin over fair, 3 legs (%)' },
  { key: 'footballCeiling45LegPct', path: 'footballCeiling45LegPct', type: 'number', min: 1, max: 50, group: 'pricing', env: 'FOOTBALL_CEILING_45LEG_PCT', label: 'Football ceiling: max margin over fair, 4-5 legs (%)' },
  { key: 'footballCeiling6LegPct', path: 'footballCeiling6LegPct', type: 'number', min: 1, max: 100, group: 'pricing', env: 'FOOTBALL_CEILING_6LEG_PCT', label: 'Football ceiling: max margin over fair, 6+ legs (%)' },
  { key: 'footballCeilingMinEdgePct', path: 'footballCeilingMinEdgePct', type: 'number', min: 1, max: 20, group: 'pricing', env: 'FOOTBALL_CEILING_MIN_EDGE_PCT', label: 'Football ceiling: never below fair x (1 + this %)' },
  { key: 'footballCeilingMaxLegGapPp', path: 'footballCeilingMaxLegGapPp', type: 'number', min: 0.5, max: 10, group: 'pricing', env: 'FOOTBALL_CEILING_MAX_LEG_GAP_PP', label: 'Football ceiling: skip if any leg fair is more than N pp under the book consensus' },
  { key: 'nbaCeilingPercent', path: 'nbaCeilingPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'NBA_CEILING_PERCENT', label: 'NBA multi-leg margin ceiling A/B % (0 = dark)' },
  { key: 'nbaCeilingMinLegs', path: 'nbaCeilingMinLegs', type: 'number', min: 3, max: 12, group: 'pricing', env: 'NBA_CEILING_MIN_LEGS', label: 'NBA ceiling: minimum legs in scope' },
  { key: 'nbaCeiling3LegPct', path: 'nbaCeiling3LegPct', type: 'number', min: 1, max: 50, group: 'pricing', env: 'NBA_CEILING_3LEG_PCT', label: 'NBA ceiling: max margin over fair, 3 legs (%; only if min legs = 3)' },
  { key: 'nbaCeiling45LegPct', path: 'nbaCeiling45LegPct', type: 'number', min: 1, max: 50, group: 'pricing', env: 'NBA_CEILING_45LEG_PCT', label: 'NBA ceiling: max margin over fair, 4-5 legs (%)' },
  { key: 'nbaCeiling6LegPct', path: 'nbaCeiling6LegPct', type: 'number', min: 1, max: 100, group: 'pricing', env: 'NBA_CEILING_6LEG_PCT', label: 'NBA ceiling: max margin over fair, 6+ legs (%)' },
  { key: 'nbaCeilingMinEdgePct', path: 'nbaCeilingMinEdgePct', type: 'number', min: 1, max: 20, group: 'pricing', env: 'NBA_CEILING_MIN_EDGE_PCT', label: 'NBA ceiling: never below fair x (1 + this %)' },
  { key: 'nbaCeilingMaxLegGapPp', path: 'nbaCeilingMaxLegGapPp', type: 'number', min: 0.5, max: 10, group: 'pricing', env: 'NBA_CEILING_MAX_LEG_GAP_PP', label: 'NBA ceiling: skip if any leg fair is more than N pp under the book consensus' },
  { key: 'cfbWidenPercent', path: 'cfbWidenPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'CFB_WIDEN_PERCENT', label: 'CFB SGP / 4+ leg widen A/B % (0 = dark)' },
  { key: 'cfbWidenRelPct', path: 'cfbWidenRelPct', type: 'number', min: 0.1, max: 10, group: 'pricing', env: 'CFB_WIDEN_REL_PCT', label: 'CFB widen arm: relative price add, %' },
  { key: 'hrPairTrimPercent', path: 'hrPairTrimPercent', type: 'number', min: 0, max: 100, group: 'pricing', env: 'HR_PAIR_TRIM_PERCENT', label: 'MLB HR-pair trim A/B % (0 = dark)' },
  // Parlay consensus floors (2026-10-03): runtime so the CFB competitiveness
  // lever moves without a restart. Units are percentage POINTS (same as the
  // per-leg floor). 0 disables the floor.
  { key: 'priceFloorVsConsensusParlayPp', path: 'priceFloorVsConsensusParlayPp', type: 'number', min: 0, max: 10, group: 'pricing', env: 'PRICE_FLOOR_VS_CONSENSUS_PARLAY_PP', label: 'Parlay price floor vs consensus (pp)' },
  { key: 'priceFloorVsConsensusParlayChalkPp', path: 'priceFloorVsConsensusParlayChalkPp', type: 'number', min: 0, max: 10, group: 'pricing', env: 'PRICE_FLOOR_VS_CONSENSUS_PARLAY_CHALK_PP', label: 'Chalk-parlay price floor vs consensus (pp)' },
  { key: 'dedupMaxRequotes', path: 'dedupMaxRequotes', type: 'number', min: 0, max: 10, group: 'gating', env: 'DEDUP_MAX_REQUOTES',
    label: 'Dedup max re-quotes', help: 'Identical re-sends re-priced per leg-set inside the 5s window (preview then place). 0 = decline every repeat (pre-2026-09-26 behaviour).' },
  { key: 'stalePropSeconds', path: 'stalePropSeconds', type: 'number', min: 30, max: 7200, group: 'gating', danger: true, env: 'STALE_PROP_SECONDS', label: 'Stale prop seconds' },

  // Registered 2026-09-26 (same reason as the stale map). {} = no league cap.
  { key: 'propNetExposureBySport', path: 'propNetExposureBySport', type: 'numMap', min: 0, max: 1000000, group: 'risk', danger: true, env: 'PROP_NET_EXPOSURE_BY_SPORT',
    label: 'Prop net exposure by sport', help: 'League-wide net player-prop cap per sport key. {} = no cap. Each new ticket is charged its FULL per-ticket prop cap, so a value below a few multiples of Max risk per parlay (props) declines everything.' },

  // UFC MoV RFQ legs (2026-10-03): the order-book floor and the mirror knob.
  { key: 'movRfqMinYesOdds', path: 'movRfqMinYesOdds', type: 'number', min: 100, max: 100000, group: 'gating', danger: true, env: 'MOV_RFQ_MIN_YES_ODDS',
    label: 'UFC MoV min YES odds', help: 'A MoV YES leg registers/quotes only while Bovada YES >= this (American). 300 = the order-book poster NO <= -300 floor.' },
  { key: 'movBookMirrorSweetener', path: 'movBookMirrorSweetener', type: 'number', min: 0, max: 0.2, group: 'pricing', danger: true, env: 'MOV_BOOK_MIRROR_SWEETENER',
    label: 'UFC MoV mirror sweetener', help: 'Offered = Bovada raw YES implied × (1 − this). 0 = exact order-book price.' },
  { key: 'golfOutrightsParlayEnabled', path: 'golfOutrightsParlayEnabled', type: 'bool', group: 'gating', danger: true, env: 'GOLF_OUTRIGHTS_PARLAY_ENABLED',
    label: 'Golf outrights in parlays', help: 'Register golf outright (win/top 5/10/20) legs so PX can send outright RFQs. Needs a loaded DK ties-included board (POST /golf-outrights/paste) or top-N legs fail closed.' },
  { key: 'tennisSetsEnabled', path: 'tennisSetsEnabled', type: 'bool', group: 'gating', danger: true, env: 'TENNIS_SETS_ENABLED',
    label: 'Tennis Sets markets', help: 'Register PX 1st Set ML / Total Sets / To Win At Least One Set. Best-of-3 only (source fails closed otherwise). Same-match parlays of these are hard-blocked. Ships OFF.' },

  // ---- quote-fisher detection (measurement only — nothing declines on it) ----
  { key: 'fisherDetectionEnabled', path: 'fisherDetectionEnabled', type: 'bool', group: 'gating', env: 'FISHER_DETECTION_ENABLED',
    label: 'Quote-fisher detection', help: 'Stamps meta.fisher on each quote so fill-rate analysis can exclude spam. Classifies from the REQUEST STREAM only, never from fills.' },
  { key: 'fisherRfqPerHour', path: 'fisherRfqPerHour', type: 'number', min: 10, max: 100000, group: 'gating', env: 'FISHER_RFQ_PER_HOUR',
    label: 'Fisher threshold (RFQs/hour)', help: 'The known fisher sustains ~2,890/h; genuine counterparties are far below.' },
  { key: 'fisherRefireCount', path: 'fisherRefireCount', type: 'number', min: 2, max: 100, group: 'gating', env: 'FISHER_REFIRE_COUNT',
    label: 'Fisher threshold (grid re-fires)', help: 'Identical leg signature re-requested this many times inside the window.' },
  { key: 'fisherWindowMinutes', path: 'fisherWindowMinutes', type: 'number', min: 5, max: 1440, group: 'gating', env: 'FISHER_WINDOW_MINUTES', label: 'Fisher window (minutes)' },
];

const BY_KEY = new Map(REGISTRY.map(d => [d.key, d]));

function _read(def) {
  const root = def.path.startsWith('@') ? config : config.pricing;
  const p = def.path.replace(/^@/, '');
  return root[p];
}
function _write(def, value) {
  const root = def.path.startsWith('@') ? config : config.pricing;
  const p = def.path.replace(/^@/, '');
  // PRESERVE THE SHAPE config.js BUILT. config.js builds some keys as a Set
  // (propLaunchAllowlist, experimentalSgpCombos) but strList.parse yields an
  // Array. Writing an Array over a Set leaves `.size` undefined and `.has`
  // missing, so every consumer silently reads the collection as EMPTY —
  // no error, no log, and /config/runtime still displays a full list.
  //
  // On 2026-08-24T00:23Z an allowlist edit through this path did exactly that
  // and took ALL player-prop registration dark for 8 days: the pre-seed gate
  // (`propAllowlist.size > 0`), the pre-seed membership test and the on-demand
  // RFQ bridge (`allowlist.has(...)`) all failed at once, while /status kept
  // reporting a populated 21-entry allowlist.
  //
  // This runs on the hydrate() path too, which is the one that matters: the
  // override is persisted, so without this every restart re-applied the Array.
  if (root[p] instanceof Set && Array.isArray(value)) {
    root[p] = new Set(value);
    return;
  }
  root[p] = value;
}
function _stable(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    return JSON.stringify(Object.keys(v).sort().reduce((o, k) => { o[k] = v[k]; return o; }, {}));
  }
  return JSON.stringify(v ?? null);
}

// env baseline per key, captured at boot BEFORE overrides are applied
let _envBaseline = null;
function _snapshotEnv() {
  const out = {};
  for (const d of REGISTRY) out[d.key] = _read(d);
  return out;
}

// --- persistence (2026-10-03 rework) ----------------------------------------
// The overrides map is held IN MEMORY (`_overrides`) and is the authority for
// list()/set()/reset(); Supabase is a write-behind copy.
//
// Before this, set() did a DB read-modify-write and AWAITED it, and list()
// read the DB on every GET. During the 2026-10-03 outage POST /config/runtime
// hung ~20s and surfaced as "upstream error" through Railway's edge, GET hung
// outright — and the read half of the read-modify-write returned {} when the
// DB was down, so the eventual write would have replaced EVERY persisted
// override with just the one key being set.
//
// Now:
//   - set()/reset() apply in memory and respond; the persist is awaited for at
//     most PERSIST_WAIT_MS and otherwise continues in the background
//     (`persisted: 'pending'` in the response).
//   - Nothing is ever persisted until a REAL DB read has been merged
//     (`_loaded`), so a DB-down boot can never clobber the stored overrides.
//   - A failed boot load applies the last-known-good fallback (state-snapshot
//     file on a Railway volume, else RUNTIME_CONFIG_FALLBACK env JSON) and a
//     background retry merges the stored overrides once the DB answers —
//     skipping keys the operator set in this process (`_touched`).
let _overrides = {};
let _loaded = false;
let _dirty = false;
let _mutations = 0;
let _source = 'none';
const _touched = new Set();
let _retryTimer = null;
let _persisting = null;
const PERSIST_WAIT_MS = Number(process.env.RUNTIME_CONFIG_PERSIST_WAIT_MS) > 0 ? Number(process.env.RUNTIME_CONFIG_PERSIST_WAIT_MS) : 1500;
const RETRY_MS = Number(process.env.RUNTIME_CONFIG_RETRY_MS) > 0 ? Number(process.env.RUNTIME_CONFIG_RETRY_MS) : 30_000;

function _snapshot() {
  try { return require('./state-snapshot'); } catch (_) { return null; }
}

async function _strictLoad(db) {
  try {
    if (typeof db.loadKVStrict === 'function') return await db.loadKVStrict(KV_KEY);
    return { ok: true, value: await db.loadKV(KV_KEY) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function _applyEntries(entries, { skipTouched }) {
  let applied = 0; const discarded = []; const keep = {};
  for (const [key, entry] of Object.entries(entries || {})) {
    const def = BY_KEY.get(key);
    if (!def || !entry) continue;                       // key retired from the registry
    if (skipTouched && _touched.has(key)) continue;     // operator set it this process — theirs wins
    if (_stable(entry.envSnapshot) !== _stable(_envBaseline[key])) {
      discarded.push(key);                              // Railway changed this var → env wins
      continue;
    }
    _write(def, entry.value);
    keep[key] = entry;
    applied++;
  }
  return { applied, discarded, keep };
}

// Merge a REAL DB read into memory. Pure (never persists) — callers persist.
function _mergeLoaded(rec) {
  const stored = (rec && rec.overrides) || {};
  // A fallback-applied key the DB does not hold: the DB is authoritative, so
  // restore the env baseline (unless the operator set it this process).
  for (const key of Object.keys(_overrides)) {
    if (_touched.has(key) || Object.prototype.hasOwnProperty.call(stored, key)) continue;
    const def = BY_KEY.get(key);
    if (def) _write(def, _envBaseline[key]);
    delete _overrides[key];
  }
  const r = _applyEntries(stored, { skipTouched: true });
  for (const [k, v] of Object.entries(r.keep)) _overrides[k] = v;
  if (r.discarded.length) {
    log.info('RuntimeConfig', `Discarded ${r.discarded.length} override(s) whose env changed in Railway: ${r.discarded.join(', ')}`);
    _dirty = true; _mutations++;
  }
  if (r.applied) log.info('RuntimeConfig', `Applied ${r.applied} persisted runtime override(s)`);
  _loaded = true;
  _source = 'db';
  const snap = _snapshot();
  if (snap) snap.write('runtime-config', { overrides: _overrides });
  return { ...r, hadRecord: !!(rec && rec.overrides) };
}

function _applyFallback() {
  const snap = _snapshot();
  const fromFile = snap && snap.read('runtime-config');
  let entries = null; let source = null;
  if (fromFile && fromFile.data && fromFile.data.overrides) {
    entries = fromFile.data.overrides; source = `snapshot(${fromFile.savedAt || '?'})`;
  } else if (process.env.RUNTIME_CONFIG_FALLBACK) {
    // Plain { key: value } JSON, operator-maintained. Validated through the
    // registry exactly like a POST; an invalid entry is skipped, never applied.
    try {
      const raw = JSON.parse(process.env.RUNTIME_CONFIG_FALLBACK);
      entries = {};
      for (const [key, rawValue] of Object.entries(raw || {})) {
        const def = BY_KEY.get(key);
        if (!def) continue;
        const t = T[def.type];
        let value;
        try { value = t.parse(rawValue); } catch (_) { continue; }
        if (!t.valid(value, def)) { log.warn('RuntimeConfig', `RUNTIME_CONFIG_FALLBACK: invalid ${key} skipped`); continue; }
        entries[key] = { value, envSnapshot: _envBaseline[key], updatedAt: null };
      }
      source = 'env RUNTIME_CONFIG_FALLBACK';
    } catch (e) {
      log.error('RuntimeConfig', `RUNTIME_CONFIG_FALLBACK is not valid JSON — ignored: ${e.message}`);
    }
  }
  if (!entries) return { applied: 0, discarded: [], source: null };
  const r = _applyEntries(entries, { skipTouched: true });
  for (const [k, v] of Object.entries(r.keep)) _overrides[k] = v;
  _source = source;
  log.warn('RuntimeConfig', `DB unavailable at boot — applied ${r.applied} override(s) from ${source}; the stored overrides will be merged when Supabase answers`);
  return { applied: r.applied, discarded: r.discarded, source };
}

function _scheduleRetry() {
  if (_retryTimer) return;
  _retryTimer = setTimeout(async () => {
    _retryTimer = null;
    try { await _retryTick(); } catch (_) { /* rescheduled below */ }
    if (!_loaded || _dirty) _scheduleRetry();
  }, RETRY_MS);
  if (_retryTimer.unref) _retryTimer.unref();
}

async function _retryTick() {
  const db = getDb();
  if (!db) return;
  if (!_loaded) {
    const r = await _strictLoad(db);
    if (!r.ok) return;
    _mergeLoaded(r.value);
    log.info('RuntimeConfig', 'Deferred hydrate: stored overrides merged after the DB came back');
  }
  if (_dirty) await _persistNow();
}

// Single-flight persist of the whole in-memory map. Resolves true when the DB
// holds the current map, false when it could not be written (retry scheduled).
function _persistNow() {
  if (_persisting) return _persisting;
  _persisting = (async () => {
    const db = getDb();
    if (!db || typeof db.saveKV !== 'function') { _dirty = false; return true; }
    if (!_loaded) {
      const r = await _strictLoad(db);
      if (!r.ok) { _scheduleRetry(); return false; }
      _mergeLoaded(r.value);
    }
    for (let i = 0; i < 3 && _dirty; i++) {
      const gen = _mutations;
      let res;
      try { res = await db.saveKV(KV_KEY, { overrides: { ..._overrides }, updatedAt: new Date().toISOString() }); }
      catch (e) { res = { ok: false, error: e.message }; }
      // Legacy/stub saveKV resolves undefined on success.
      const ok = res === undefined || res === null || res.ok !== false;
      if (!ok) { _scheduleRetry(); return false; }
      if (gen === _mutations) _dirty = false;
    }
    const snap = _snapshot();
    if (snap) snap.write('runtime-config', { overrides: _overrides });
    return !_dirty;
  })().finally(() => { _persisting = null; });
  return _persisting;
}

// Await the persist for at most PERSIST_WAIT_MS so an HTTP handler always responds.
async function _persistBounded() {
  let timer = null;
  try {
    return await Promise.race([
      _persistNow(),
      new Promise(resolve => { timer = setTimeout(() => resolve('pending'), PERSIST_WAIT_MS); if (timer.unref) timer.unref(); }),
    ]);
  } catch (_) {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Boot hook. Capture env baseline, then apply persisted overrides per key. */
async function hydrate() {
  _envBaseline = _snapshotEnv();
  const db = getDb();
  if (!db || typeof db.loadKV !== 'function') return { applied: 0, reason: 'no-db' };

  const r = await _strictLoad(db);
  if (!r.ok) {
    const fb = _applyFallback();
    _scheduleRetry();
    return { applied: fb.applied, discarded: fb.discarded, fallback: fb.source, reason: `load-failed: ${r.error}` };
  }
  const m = _mergeLoaded(r.value);
  if (_dirty) await _persistBounded();
  if (!m.hadRecord) return { applied: 0, reason: 'none' };
  return { applied: m.applied, discarded: m.discarded, reason: 'ok' };
}

/** Persistence health for /status. */
function getPersistenceState() {
  return { loaded: _loaded, dirty: _dirty, source: _source, overrideCount: Object.keys(_overrides).length, touchedThisProcess: [..._touched] };
}

/**
 * Apply + persist a single key. Returns { ok, error?, key, value, persisted }.
 * Validation is server-side and authoritative — the UI is not the gate.
 * The value is LIVE when this returns, whether or not the DB write landed.
 */
async function set(key, rawValue) {
  const def = BY_KEY.get(key);
  if (!def) return { ok: false, error: `unknown key '${key}' (not in the runtime-tuning registry)` };
  const t = T[def.type];
  let value;
  try { value = t.parse(rawValue); } catch (e) { return { ok: false, error: `could not parse as ${def.type}: ${e.message}` }; }
  if (!t.valid(value, def)) return { ok: false, error: `invalid value for ${key}; expected ${t.describe(def)}` };

  if (!_envBaseline) _envBaseline = _snapshotEnv();
  const before = _read(def);
  _write(def, value);
  _touched.add(key);
  _overrides[key] = { value, envSnapshot: _envBaseline[key], updatedAt: new Date().toISOString() };
  _dirty = true; _mutations++;
  const persisted = await _persistBounded();

  log.info('RuntimeConfig', `${key}: ${JSON.stringify(before)} -> ${JSON.stringify(value)}`
    + (def.danger ? '  [RISK KEY]' : '') + (persisted === true ? '' : `  [persist ${persisted === 'pending' ? 'pending' : 'deferred — DB unavailable'}]`));
  return { ok: true, key, value, previous: before, persisted };
}

/** Drop an override and restore the boot env baseline for that key. */
async function reset(key) {
  const def = BY_KEY.get(key);
  if (!def) return { ok: false, error: `unknown key '${key}'` };
  if (!_envBaseline) _envBaseline = _snapshotEnv();
  _write(def, _envBaseline[key]);
  _touched.add(key);
  delete _overrides[key];
  _dirty = true; _mutations++;
  const persisted = await _persistBounded();
  log.info('RuntimeConfig', `${key}: override cleared, restored env baseline ${JSON.stringify(_envBaseline[key])}`);
  return { ok: true, key, value: _envBaseline[key], persisted };
}

/** Current state of every tunable, for the dashboard. */
async function list() {
  if (!_envBaseline) _envBaseline = _snapshotEnv();
  const overrides = _overrides; // in-memory — GET /config/runtime never waits on the DB
  return REGISTRY.map(d => {
    const effective = _read(d);
    const overridden = Object.prototype.hasOwnProperty.call(overrides, d.key)
      && _stable(effective) !== _stable(_envBaseline[d.key]);
    return {
      key: d.key,
      group: d.group,
      label: d.label || d.key,
      help: d.help || null,
      type: d.type,
      min: d.min ?? null,
      max: d.max ?? null,
      danger: !!d.danger,
      env: d.env,
      value: effective,
      envValue: _envBaseline[d.key],
      overridden,
      updatedAt: overrides[d.key]?.updatedAt || null,
      expects: T[d.type].describe(d),
    };
  });
}

module.exports = { hydrate, set, reset, list, getPersistenceState, KV_KEY, REGISTRY, __T: T };
