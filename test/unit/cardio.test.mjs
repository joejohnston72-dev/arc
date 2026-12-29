// Cardio types: intervals or steady.
//   node test/unit/cardio.test.mjs
import { cardioMode, cardioSecs, cardioSummary } from '../../workout/cardio.js';

let pass = 0, fail = 0;
const eq = (a, b, m) => a === b ? pass++ : (fail++, console.log(`FAIL ${m}: got ${a}, expected ${b}`));
const sets = (...d) => d.map(duration => ({ duration }));
const fmt = s => `${s}s`;

eq(cardioMode({ sets: sets(60, 60, 60, 60, 60) }), 'intervals', 'five one-minute rounds');
eq(cardioMode({ sets: sets(1800) }), 'steady', 'one long set');
eq(cardioMode({ sets: sets(60) }), 'steady', 'one short set');
eq(cardioMode({ sets: sets(600, 600) }), 'steady', 'two long blocks');
eq(cardioMode({ sets: sets(1800, 0, 0, 0, 0) }), 'steady', 'one logged set, blank rows');
eq(cardioMode({ sets: [{ reps: 25 }] }), 'steady', 'old plan in minutes');
eq(cardioMode({ sets: [] }), 'steady', 'nothing known');
eq(cardioMode({ name: 'Battle Ropes', sets: [] }), 'intervals', 'circuit move');
eq(cardioMode({ cardioMode: 'steady', sets: sets(60, 60) }), 'steady', 'stored type wins');
eq(cardioSecs({ reps: 25, duration: 0 }), 1500, 'minutes in reps');
eq(cardioSummary(sets(60, 60, 60), fmt), '3 × 60s', 'equal rounds');
eq(cardioSummary(sets(60, 45), fmt), '60s, 45s', 'mixed rounds');
eq(cardioSummary([{ duration: 60, done: true }, { duration: 60, done: false }], fmt), '60s', 'unfinished rounds left out');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
