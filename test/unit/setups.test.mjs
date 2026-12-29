// Standard setup lines: every library exercise and listed variation has one.
//   node test/unit/setups.test.mjs
import { EXERCISES } from '../../workout/exercises.js';
import { FAMILIES, defaultAlias } from '../../workout/families.js';
import { SETUPS, setupFor } from '../../workout/setups.js';

let pass = 0, fail = 0;
const ok = (c, m) => c ? pass++ : (fail++, console.log(`FAIL ${m}`));

// Names whose setup nobody has confirmed. Leave them blank rather than guess.
const UNKNOWN = new Set(['Menno Concentration Curl', 'Dumbell Cross-body Raise (Chest)',
  'Seated leg press (sissy squat variation)', 'pulldown cable cruch']);

for (const { name } of EXERCISES) ok(setupFor(defaultAlias(name) || name), `${name} has a setup line`);
for (const [, rows] of FAMILIES) for (const [, id] of rows)
  ok(!!setupFor(id) !== UNKNOWN.has(id), `${id} has a setup line, or is listed as unknown`);

// A line keyed by a merged-away name would never show.
for (const [n, line] of Object.entries(SETUPS)) {
  ok(!defaultAlias(n), `${n} is an identity name`);
  ok(line.length <= 110, `${n}: line is short`);
}
const lower = Object.keys(SETUPS).map(n => n.toLowerCase());
ok(new Set(lower).size === lower.length, 'no name listed twice');
ok(setupFor('bench press (BARBELL)') && !setupFor('Nope') && !setupFor(null), 'lookup');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
