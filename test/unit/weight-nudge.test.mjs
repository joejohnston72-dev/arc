// Between-set weight pointer maths.
//   node test/unit/weight-nudge.test.mjs
import { weightNudge, nudgeBand, incrementFor } from '../../workout/weightNudge.js';

let pass = 0, fail = 0;
const eq = (a, b, m) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : (fail++, console.log(`FAIL ${m}\n  got      ${JSON.stringify(a)}\n  expected ${JSON.stringify(b)}`));
};
const R = { min: 6, max: 10 };
const n = o => { const r = weightNudge(o); return r && [r.dir, r.target]; };

// Bands
eq(nudgeBand(R, 5), { min: 5, max: 7 }, 'planned reps below range → own band');
eq(nudgeBand(R, 8), { min: 6, max: 10 }, 'planned reps inside range → standard range');
eq(nudgeBand(R, 14), { min: 6, max: 10 }, 'last-time reps above range → standard range');
eq(nudgeBand(null, 8), { min: 8, max: 10 }, 'no range → band from target');
eq(nudgeBand(null, 0), null, 'nothing to go on');
eq([incrementFor(12), incrementFor(20), incrementFor(100)], [1, 2.5, 2.5], 'increments');

// The reported bug: did exactly the planned 5 on a 6–10 lift → was ▼ 55
eq(n({ weight: 60, reps: 5, range: R, tR: 5 }), null, 'hit planned 5 → no pointer');
eq(n({ weight: 60, reps: 7, range: R, tR: 5 }), ['up', 62.5], 'beat planned 5 by 2 → up');
eq(n({ weight: 60, reps: 3, range: R, tR: 5 }), ['down', 55], 'missed planned 5 → down');

// Standard range
eq(n({ weight: 100, reps: 8, range: R }), null, 'inside range → hold');
eq(n({ weight: 100, reps: 10, range: R }), ['up', 105], 'top of range → Epley to mid');
eq(n({ weight: 100, reps: 4, range: R }), ['down', 90], 'below range → Epley to mid');
eq(n({ weight: 100, reps: 20, range: R }), ['up', 110], 'huge overshoot capped at +10%');
eq(n({ weight: 100, reps: 1, range: R }), ['down', 85], 'huge miss capped at −15%');
eq(n({ weight: 8, reps: 20, range: { min: 12, max: 20 } }), ['up', 9], 'light isolation: 1 kg step');
eq(n({ weight: 10, reps: 15, range: { min: 10, max: 15 } }), ['up', 11], 'always ≥ one increment');
eq(n({ weight: 60, reps: 12, range: R, base: 62.5 }), ['up', 65], 'next set already heavier → step from it');

// Reported bug: Leg Extension 10–15, 102.5×11 then ×10, last time's 8 reps
// must not shrink the band to 8–10 → was ▲ 105. Unplanned → standard range.
const LE = { min: 10, max: 15 };
eq(n({ weight: 102.5, reps: 10, range: LE }), null, '10 on 10–15 → hold, no ▲');
eq(n({ weight: 102.5, reps: 9, range: LE }), ['down', 95], 'below 10 → ▼');
eq(n({ weight: 102.5, reps: 15, range: LE }).length, 2, 'top of range → pointer');
eq(weightNudge({ weight: 102.5, reps: 15, range: LE }).dir, 'up', 'top of range → ▲');

// Expected reps at the new load stay inside the band
const u = weightNudge({ weight: 100, reps: 10, range: R });
eq(u.reps >= R.min && u.reps <= R.max, true, 'up: reps placeholder inside band');
const d = weightNudge({ weight: 100, reps: 4, range: R });
eq(d.reps >= R.min && d.reps <= R.max, true, 'down: reps placeholder inside band');

// Guards
eq(n({ weight: 0, reps: 10, range: R }), null, 'no weight');
eq(n({ weight: 50, reps: 0, range: R }), null, 'no reps');
eq(n({ weight: 50, reps: 10, range: null }), null, 'no range, no target');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
