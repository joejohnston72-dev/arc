// Exercise families: parent/variation lookup and default aliases.
//   node test/unit/families.test.mjs
import { EXERCISES } from '../../workout/exercises.js';
import { FAMILIES, familyOf, defaultAlias, groupByFamily, variationsOf, nameKey } from '../../workout/families.js';

let pass = 0, fail = 0;
const eq = (a, b, m) => JSON.stringify(a) === JSON.stringify(b) ? pass++
  : (fail++, console.log(`FAIL ${m}\n  got      ${JSON.stringify(a)}\n  expected ${JSON.stringify(b)}`));

// Each name belongs to exactly one variation, and variation labels are unique per parent.
const names = FAMILIES.flatMap(([, rows]) => rows.flatMap(r => r.slice(1).map(n => n.toLowerCase())));
eq(names.length, new Set(names).size, 'no name listed twice');
for (const [p, rows] of FAMILIES) eq(rows.length, new Set(rows.map(r => r[0])).size, `unique variations in ${p}`);

// Pressdown and pushdown are one lift.
eq(defaultAlias('Triceps Pressdown'), 'Tricep Pushdown (Cable)', 'pressdown = pushdown');
eq(defaultAlias('Triceps Pushdown'), 'Tricep Pushdown (Cable)', 'plural pushdown');
eq(defaultAlias('Tricep Pushdown (Cable)'), null, 'identity has no alias');
eq(defaultAlias('Something Else'), null, 'unlisted has no alias');
eq(defaultAlias('Standing cable crunch'), 'Standing Cable Crunch', 'case-only duplicate');

// The back-supported lift is a pushdown, never an overhead extension.
eq(familyOf('Overhead Tricep Pushdown').parent, 'Tricep Pushdown', 'back supported is a pushdown');
eq(familyOf('Overhead Tricep Pushdown').variation, 'Back supported', 'back supported label');
eq(familyOf('Overhead Tricep Extension (Rope)').parent, 'Overhead Tricep Extension', 'overhead rope');

// Bodyweight and added weight share one history.
for (const [a, b] of [['Pull Up (Weighted)', 'Pull Up'], ['Push Up (Weighted)', 'Push Up'], ['Triceps Dip (Weighted)', 'Tricep Dip'],
  ['Crunch (Weighted)', 'Crunch'], ['Sit Up (Weighted)', 'Sit Up']]) eq(defaultAlias(a), b, `${a} = ${b}`);

// The library offers no variation twice under one parent.
const labels = new Map();
for (const { name } of EXERCISES) {
  if (defaultAlias(name)) continue;
  const f = familyOf(name), k = `${f.parent}|${f.variation}`.toLowerCase();
  if (labels.has(k)) eq(name, labels.get(k), 'two library names, one label');
  labels.set(k, name);
}
for (const [p, rows] of FAMILIES) for (const [v, id] of rows) {
  const other = labels.get(`${p}|${v}`.toLowerCase());
  if (other) eq(other, id, `${p}, ${v} listed once`);
}

// Other spellings of a known name fold onto it, whatever the case, order or short form.
for (const [a, b] of [
  ['Incline bench press (smith)', 'Incline Bench Press (Smith Machine)'],
  ['Seated cable row (V grip)', 'Seated Cable Row - V Grip (Cable)'],
  ['Dumbell Bench Press', 'Bench Press (Dumbbell)'],
  ['Pull-Ups', 'Pull Up'], ['Pull Up (Bodyweight)', 'Pull Up'],
  ['Lat Pulldown (neutral grip close)', 'Lat Pulldown (Close Grip)'], ['Lat Pulldown (Neutral grip wide)', 'Lat Pulldown (Wide Neutral Grip)'],
  ['Stair Machine', 'Stair Master'], ['incline walk', 'Incline Walk (Treadmill)'],
]) eq(defaultAlias(a), b, `${a} = ${b}`);
eq(familyOf('Bench Press (smith)').variation, 'Smith machine', 'short form reads as its variation');
for (const n of ['Squat', 'Overhead Press', 'Cycling', 'Arm Extension', 'Lat Pulldown (Towel)']) eq(defaultAlias(n), null, `${n} is not guessed`);

// Two different exercises never share a spelling key, so the fold can't pick wrongly.
const keys = new Map();
for (const n of [...EXERCISES.map(e => e.name), ...FAMILIES.flatMap(([, rows]) => rows.flatMap(r => r.slice(1)))]) {
  const id = defaultAlias(n) || n, k = nameKey(n);
  if (keys.has(k)) eq(id, keys.get(k), `${n}: one key, one exercise`);
  keys.set(k, id);
}

// Unlisted names.
eq(familyOf('Tricep Pushdown (Ankle strap)'), { parent: 'Tricep Pushdown', variation: 'Ankle strap', listed: false }, 'fallback');
eq(familyOf('Farmer Walk').parent, 'Farmer Walk', 'no variation');
eq(familyOf('').parent, '', 'empty');

eq(groupByFamily([{ name: 'Tricep Pushdown (Rope)' }, { name: 'Face Pull' }, { name: 'Overhead Tricep Pushdown' }]).map(g => [g.parent, g.items.length]),
  [['Tricep Pushdown', 2], ['Face Pull', 1]], 'grouping');
eq(variationsOf('Tricep Pushdown', ['Tricep Pushdown (Ankle strap)', 'Tricep Pushdown (Rope)', 'Tricep Pushdown (Cable)', 'Face Pull']),
  ['Tricep Pushdown (Cable)', 'Tricep Pushdown (Rope)', 'Tricep Pushdown (Ankle strap)'], 'variation order');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
