/**
 * ZENTRIX strategy configuration foundation.
 * Thresholds are initial hypotheses, NOT validated trading parameters.
 * Evidence scores must never be represented as win probabilities.
 */
export const STRATEGY_CONFIG = Object.freeze({
  version: "0.1.0",
  validationStatus: "initial_hypothesis_unvalidated",
  probabilityCalibration: Object.freeze({
    status: "unavailable",
    probability: null,
    reason: "No out-of-sample calibration dataset has been evaluated.",
  }),
  structure: Object.freeze({
    pivotConfirmationBars: Object.freeze({ "1m": 3, "5m": 2, "15m": 2, "30m": 2, "1h": 2, "4h": 2, "1d": 2 }),
  }),
  trendFallback: Object.freeze({
    lookbackBars: 20,
    minimumDirectionalEfficiency: 0.55,
    minimumNetMoveAtr: 1.5,
    minimumSwingProgressionAtr: 0.25,
  }),
  indicators: Object.freeze({
    bollingerPeriod: 20,
    bollingerStandardDeviations: 2,
    donchianPeriod: 20,
    volumeAveragePeriod: 20,
  }),
});
