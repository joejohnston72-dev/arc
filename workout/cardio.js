// Cardio types. Pure functions, no DOM / db (tested in test/unit/cardio.test.mjs).
//
//   intervals — each set is one hard round; the exercise's restTime is the easy
//               part between rounds.
//   steady    — one continuous effort, no rest.
//
// Stored on the exercise as `cardioMode`. Anything saved before that field
// existed (logged sessions, split workouts) is worked out from its sets, so no
// stored data has to change.
export const CARDIO_MODES = { intervals: 'Intervals', steady: 'Steady' };
export const DEFAULT_ROUNDS = 5;
export const DEFAULT_WORK = 60;

const MAX_ROUND = 300;   // several sets of 5 minutes or less read as intervals
const CIRCUIT = /battle rope|jumping jack|high knee/i;

// Seconds in a cardio set. Older plans and the coach store whole minutes in reps.
export const cardioSecs = st => st?.duration || (st?.reps || 0) * 60;

export function cardioMode(ex) {
  if (CARDIO_MODES[ex?.cardioMode]) return ex.cardioMode;
  const secs = (ex?.sets || []).map(cardioSecs).filter(Boolean);
  if (secs.length > 1 && Math.max(...secs) <= MAX_ROUND) return 'intervals';
  return !secs.length && CIRCUIT.test(ex?.name || '') ? 'intervals' : 'steady';
}

// "5 × 01:00" for equal efforts, otherwise each one listed.
export function cardioSummary(sets, fmt) {
  const secs = (sets || []).filter(s => s.done !== false).map(cardioSecs).filter(Boolean);
  if (!secs.length) return '';
  if (secs.length > 1 && secs.every(s => s === secs[0])) return `${secs.length} × ${fmt(secs[0])}`;
  return secs.map(fmt).join(', ');
}
