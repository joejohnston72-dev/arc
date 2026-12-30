import { EXERCISES } from './exercises.js';

// Exercise families: the exercise is the parent, each variation is a child.
//
// A variation (attachment, equipment, body position, one or two arms) keeps its
// own weights and personal bests, because those loads can't be compared. The
// parent only groups them. Small changes, like hand width, belong in the
// exercise's `setup` line instead. Bodyweight and added weight are ONE variation:
// the kg column already says how much was added.
//
// Each row is [variation, identity name, ...other logged names for the SAME
// variation]. Extra names fold onto the identity at read time through
// canonicalName() (app.js), so logged sessions are never rewritten and a user can
// separate them again.
// Names not listed here fall back to "Parent (Variation)".
export const FAMILIES = [
  ['Tricep Pushdown', [
    ['Straight bar', 'Tricep Pushdown (Cable)', 'Triceps Pushdown', 'Triceps Pressdown', 'Triceps Extension (Cable)'],
    ['Rope', 'Tricep Pushdown (Rope)', 'Triceps Rope Pushdown'],
    ['Reverse grip', 'Reverse Grip Tricep Pushdown'],
    ['Single arm', 'Single Arm Triceps Pushdown (Cable)'],
    ['Back supported', 'Tricep Pushdown (Back Supported)', 'Overhead Tricep Pushdown'],
    ['V-bar', 'Tricep Pushdown (V-Bar)'],
    ['Single arm, reverse grip', 'Single Arm Reverse Grip Tricep Pushdown'],
  ]],
  ['Overhead Tricep Extension', [
    ['Rope', 'Overhead Tricep Extension (Rope)'],
    ['Straight bar', 'Overhead Tricep Extension (Straight Bar)'],
    ['Handle not set', 'Overhead Tricep Extension'],
    ['Cable, handle not set', 'Overhead Tricep Extension (Cable)', 'Overhead Triceps Extension (Cable)'],
    ['Dumbbell', 'Overhead Tricep Extension (Dumbbell)'],
    ['Single arm', 'Single-Arm Overhead Tricep Extension (Cable)'],
    ['Kneeling', 'Kneeling Overhead Tricep Extension (Cable)'],
    ['Single arm, kneeling', 'Single Arm Kneeling Overhead Tricep Extension (Cable)'],
  ]],
  ['Cross Body Tricep Extension', [
    ['Single arm', 'Cross Body Tricep Extension', 'Neutral Grip Tricep Cross Body'],
  ]],
  ['Tricep Dip', [
    ['Body or added weight', 'Tricep Dip', 'Triceps Dip', 'Triceps Dip (Weighted)'],
  ]],
  ['Skull Crusher', [
    ['EZ bar', 'Skull Crusher (EZ Bar)'],
    ['Dumbbell', 'Skullcrusher (Dumbbell)'],
    ['Barbell', 'Skullcrusher (Barbell)'],
    ['Smith machine', 'Skullcrusher (Smith machine)'],
    ['Bar not logged', 'Skull Crusher'],
  ]],
  ['Tricep Kickback', [
    ['Cable', 'Tricep Kickback (Cable)', 'Triceps Kickback (Cable)'],
    ['Dumbbell', 'Tricep Kickback'],
  ]],
  ['Tricep Machine', [
    ['Extension', 'Tricep Extension (Machine)', 'Triceps Extension (Machine)'],
    ['Press', 'Seated Triceps Press'],
  ]],
  ['Bicep Curl', [
    ['Barbell', 'Barbell Curl', 'Bicep Curl (Barbell)'],
    ['EZ bar', 'EZ Bar Curl', 'EZ Bar Biceps Curl'],
    ['Dumbbell', 'Dumbbell Curl', 'Bicep Curl (Dumbbell)'],
    ['Cable', 'Cable Curl', 'Bicep Curl (Cable)', 'Straight Bar Cable Curl'],
    ['Machine', 'Bicep Curl (Machine)'],
    ['Single arm cable', 'Single Arm Curl (Cable)'],
    ['Seated cable', 'Sitting Cable Curl', 'Seated Arm Curl (cable)'],
    ['Overhead cable', 'Overhead Curl (Cable)'],
  ]],
  ['Incline Curl', [
    ['Dumbbell', 'Incline Dumbbell Curl', 'Seated Incline Curl (Dumbbell)'],
    ['Cable', 'Incline Bicep Curl (Cable)', 'Incline Cable Curl'],
    ['Single arm cable', 'Single Arm Incline Curl (Cable)'],
  ]],
  ['Preacher Curl', [
    ['Machine', 'Preacher Curl (Machine)'],
    ['Barbell', 'Preacher Curl (Barbell)'],
    ['Dumbbell', 'Preacher Curl (Dumbbell)'],
    ['Cable', 'Preacher Curl (Cable)'],
    ['Equipment not logged', 'Preacher Curl'],
    ['Single arm machine', 'One Arm Preacher Curl (Machine)'],
  ]],
  ['Bayesian Curl', [
    ['Cable', 'Bayesian Curl (Cable)'],
    ['Behind the back', 'Behind the Back Curl (Cable)'],
  ]],
  ['Hammer Curl', [
    ['Dumbbell', 'Hammer Curl', 'Hammer Curl (Dumbbell)'],
    ['Cable', 'Hammer Curl (Cable)'],
    ['Cross body', 'Cross Body Hammer Curl'],
  ]],
  ['Concentration Curl', [
    ['Menno', 'Menno Concentration Curl'],
    ['Standard', 'Concentration Curl'],
  ]],
  ['Spider Curl', [
    ['Dumbbell', 'Spider Curl (Dumbbell)'],
    ['Barbell', 'Spider Curl (Barbell)'],
    ['Equipment not logged', 'Spider Curl'],
  ]],
  ['Bench Press', [
    ['Barbell', 'Bench Press (Barbell)'],
    ['Dumbbell', 'Bench Press (Dumbbell)'],
    ['Smith machine', 'Bench Press (Smith Machine)'],
    ['Cable', 'Bench Press (Cable)', 'Chest Press (cable)'],
    ['Dumbbell squeeze', 'Dumbbell Squeeze Press'],
  ]],
  ['Incline Bench Press', [
    ['Dumbbell', 'Incline Bench Press (Dumbbell)'],
    ['Smith machine', 'Incline Bench Press (Smith Machine)'],
    ['Barbell', 'Incline Bench Press (Barbell)'],
    ['Multi-press machine', 'Multi-Press Incline Chest Press'],
    ['Machine', 'Incline Chest Press (Machine)'],
  ]],
  ['Decline Press', [
    ['Barbell', 'Decline Bench Press', 'Decline Bench Press (Barbell)'],
    ['Iso-lateral machine', 'iso lateral decline press'],
    ['Dumbbell', 'Decline Bench Press (Dumbbell)'],
  ]],
  ['Machine Chest Press', [
    ['Standard', 'Machine Chest Press', 'Chest Press (Machine)'],
    ['Iso-lateral', 'Iso-Lateral Chest Press (Machine)'],
    ['Inner grip', 'Chest Press Machine (Inner grip)'],
    ['Wide, plates', 'Wide Chest Press (plates)'],
  ]],
  ['Chest Fly', [
    ['Machine', 'Chest Fly (Machine)', 'Butterfly (Pec Deck)', 'Pec Deck'],
    ['Cable', 'Cable Fly', 'Cable Fly Crossovers', 'Cable Crossover'],
    ['Dumbbell', 'Chest Fly (Dumbbell)'],
    ['Incline dumbbell', 'Incline Chest Fly (Dumbbell)'],
    ['Seated cable', 'Seated Chest Flys (Cable)'],
    ['Low cable', 'Low Cable Fly', 'Low Cable Fly Crossovers'],
    ['Cross-body dumbbell raise', 'Dumbell Cross-body Raise (Chest)'],
    ['High cable', 'High Cable Fly'],
  ]],
  ['Push Up', [
    ['Body or added weight', 'Push Up', 'Push Up (Weighted)'],
  ]],
  ['Lat Pulldown', [
    ['Wide grip', 'Lat Pulldown', 'Lat Pulldown (Cable)', 'Lat Pulldown (Wide Grip)'],
    ['Close grip, palms up', 'Close Grip Palms Up Pulldown', 'Close grip palms up pulldown (cable)'],
    ['Neutral grip, close', 'Lat Pulldown (Close Grip)', 'Lat Pulldown - Close Grip (Cable)'],
    ['Neutral grip, middle', 'Lat Pulldown (Neutral Grip)', 'Lat Pulldown (Neutral Grip, Medium)'],
    ['Neutral grip, wide', 'Lat Pulldown (Wide Neutral Grip)'],
    ['Single arm', 'Single Arm Lat Pulldown (Cable)', 'Single Arm Lat Pulldown'],
    ['Cross body', 'Cross Body Lat Pulldown'],
    ['Reverse grip', 'Reverse Grip Lat Pulldown (Cable)'],
    ['Machine', 'Lat Pulldown (Machine)'],
    ['Plates', 'Lat Pulldown (Plates)'],
    ['Kneeling', 'kneeling pulldown cable'],
  ]],
  ['Straight Arm Pulldown', [
    ['Cable', 'Straight Arm Pulldown', 'Straight Arm Lat Pulldown (Cable)', 'Let Prayers (Cable)'],
  ]],
  ['Pull Up', [
    ['Body or added weight', 'Pull Up', 'Pull Up (Weighted)'],
    ['Assisted machine', 'Assisted Pull Up (Machine)'],
  ]],
  ['Pullover', [
    ['Dumbbell', 'Dumbbell pullover', 'Pullover (Dumbbell)'],
  ]],
  ['Bent Over Row', [
    ['Barbell', 'Bent Over Row (Barbell)'],
    ['Smith machine', 'bent over row Smith Machine'],
    ['Dumbbell', 'Bent Over Row (Dumbbell)', 'Dumbbell Row'],
    ['T-bar', 'T-Bar Row', 'T Bar Row'],
    ['Landmine', 'Landmine Row'],
    ['Single arm dumbbell', 'Single Arm Dumbbell Row'],
  ]],
  ['Chest Supported Row', [
    ['Dumbbell', 'Chest Supported Row (Dumbbell)', 'Chest Supported Incline Row (Dumbbell)', 'Chest supported incline row (dumbell)'],
    ['Machine', 'Chest Supported Row (Machine)'],
  ]],
  ['Seated Cable Row', [
    ['V grip', 'Seated Cable Row - V Grip (Cable)', 'Seated Cable Row - V Grip'],
    ['Handle not logged', 'Seated Cable Row'],
    ['Bar', 'Seated Cable Row - Bar Grip'],
    ['Wide bar', 'Cable Row (Wide Grip)', 'Seated Cable Row - Bar Wide Grip'],
    ['Single arm', 'Single Arm Cable Row'],
    ['Single arm, machine', 'Single arm seated cable row (machine)'],
    ['Single arm, kneeling', 'Single arm kneeling cable row'],
  ]],
  ['Machine Row', [
    ['Standard', 'Seated Row (Machine)'],
    ['Plates', 'Seated row Machine (plates)'],
    ['Iso-lateral', 'Iso-Lateral Row (Machine)'],
    ['Low row, iso-lateral', 'Iso-Lateral Low Row'],
    ['Low row, V grip', 'V-grip Low Row'],
    ['Diverging', 'Diverging Seated Row'],
  ]],
  ['Shrug', [
    ['Smith machine', 'Shrug (Smith Machine)'],
    ['Cable', 'Shrug (Cable)'],
    ['Dumbbell', 'Shrug (Dumbbell)'],
    ['Plates', 'Shrug (Plates)'],
  ]],
  ['Back Extension', [
    ['Body or added weight', 'Back Extension (Weighted Hyperextension)'],
  ]],
  ['Deadlift', [
    ['Trap bar', 'Deadlift (Trap bar)'],
    ['Barbell', 'Deadlift (Barbell)'],
  ]],
  ['Shoulder Press', [
    ['Iso-lateral machine', 'Iso Lateral Shoulder Press'],
    ['Seated dumbbell', 'Seated Dumbbell Press', 'Shoulder Press (Dumbbell)', 'Seated Overhead Press (Dumbbell)'],
    ['Machine', 'Machine Shoulder Press', 'Seated Shoulder Press (Machine)'],
    ['Barbell', 'Overhead Press (Barbell)'],
    ['Smith machine', 'Overhead Press (Smith Machine)', 'Seated Shoulder Press (Smith Machine)'],
    ['Arnold', 'Arnold Press', 'Arnold Press (Dumbbell)'],
    ['Cuban', 'Cuban Press'],
    ['Standing dumbbell', 'Overhead Press (Dumbbell)'],
  ]],
  ['Lateral Raise', [
    ['Single arm cable', 'Single Arm Lateral Raise (Cable)'],
    ['Cable', 'Lateral Raise (Cable)'],
    ['Dumbbell', 'Lateral Raise (Dumbbell)'],
    ['Machine', 'Lateral Raise (Machine)'],
    ['Seated dumbbell', 'Seated Lateral Raise (Dumbbell)', 'Seated Lateral Raise (Dumbell)'],
    ['Lean-away cable', 'Lean Away Laterals (Cable)'],
    ['Lean-in cable', 'Lean-In Lateral Raise (Cable)'],
  ]],
  ['Rear Delt Fly', [
    ['Cable', 'Rear Delt Fly (Cable)', 'Rear Delt Reverse Fly (Cable)'],
    ['Machine', 'Rear Delt Fly (Machine)', 'Rear Delt Reverse Fly (Machine)', 'Reverse Pec Deck'],
    ['Single arm cable', 'Reverse Fly Single Arm (Cable)'],
    ['Dumbbell', 'Rear Delt Fly (Dumbbell)'],
  ]],
  ['Face Pull', [
    ['Cable', 'Face Pull'],
  ]],
  ['Upright Row', [
    ['Cable', 'Upright Row (Cable)'],
    ['Dumbbell', 'Upright Row (Dumbbell)'],
    ['Barbell', 'Upright Row', 'Upright Row (Barbell)'],
  ]],
  ['Squat', [
    ['Barbell', 'Squat (Barbell)'],
    ['Smith machine', 'Squat (Smith Machine)'],
    ['Front', 'Front Squat'],
  ]],
  ['Hack Squat', [
    ['Linear', 'Linear Hack Press'],
    ['Machine', 'Hack Squat', 'Hack Squat (Machine)'],
  ]],
  ['Leg Press', [
    ['45° machine', 'Leg Press', 'Leg Press (Machine)'],
    ['Plates', 'Leg Press (Plates)'],
    ['Horizontal', 'Leg Press Horizontal (Machine)'],
    ['Seated', 'Seated Leg Press (Machine)'],
    ['Horizontal, plates', 'Leg Press Horizontal (Plates)'],
    ['Linear', 'Linear Leg Press', 'Linear Leg Press (LifeFitness)'],
    ['Single leg', 'Leg Press (Single Leg)', 'Single Leg Press (Machine)'],
    ['Sissy squat style', 'Seated leg press (sissy squat variation)'],
  ]],
  ['Leg Extension', [
    ['Both legs', 'Leg Extension', 'Leg Extension (Machine)'],
    ['Single leg', 'Leg Extension (Single Leg)', 'Single Leg Extensions'],
  ]],
  ['Split Squat', [
    ['Bulgarian', 'Bulgarian Split Squat', 'Bulgarian Split Squat (Dumbbell)'],
    ['Bulgarian, Smith', 'Bulgarian split squat (smith)', 'Bulgarian Split Squats (Smith Machine)'],
    ['Smith machine', 'Split Squat (Smith)'],
  ]],
  ['Lunge', [
    ['Walking', 'Walking Lunge', 'Walking Lunge (Dumbbell)'],
    ['Barbell', 'Lunge (Barbell)'],
  ]],
  ['Romanian Deadlift', [
    ['Barbell', 'Romanian Deadlift', 'Romanian Deadlift (Barbell)'],
    ['Dumbbell', 'Romanian Deadlift (Dumbbell)'],
    ['Smith machine', 'Romanian Deadlift (Smith Machine)'],
    ['Kettlebell', 'Kettlebell Romanian Deadlift', 'Romanian deadlifts (kettle Bell)'],
  ]],
  ['Leg Curl', [
    ['Lying', 'Leg Curl (Lying)', 'Lying Leg Curl (Machine)'],
    ['Seated', 'Leg Curl (Seated)', 'Seated Leg Curl (Machine)'],
    ['Single leg, lying', 'single lying leg curl'],
  ]],
  ['Hip Thrust', [
    ['Machine', 'Hip Thrust (Machine)'],
    ['Elite machine', 'Hip Thrust Elite (Machine)'],
    ['Barbell', 'Hip Thrust (Barbell)'],
  ]],
  ['Glute Kickback', [
    ['Machine', 'Glute Kickback (Machine)'],
    ['Cable', 'Cable Kickback'],
  ]],
  ['Cable Pull Through', [
    ['Cable', 'Cable Pull Through'],
  ]],
  ['Hip Adduction & Abduction', [
    ['Adduction machine', 'Hip Adduction (Machine)'],
    ['Abduction machine', 'Abductor Machine', 'Hip Abduction (Machine)'],
    ['Abduction cable', 'Hip Abduction (Cable)'],
  ]],
  ['Calf Raise', [
    ['Standing, Smith', 'Calf Raise (Smith Machine)', 'Standing Calf Raise (Smith)'],
    ['Standing machine', 'Calf Raise (Standing Machine)', 'Standing Calf Raise (Machine)'],
    ['Horizontal press', 'Super Horizontal Calf Press'],
    ['Extension machine', 'Calf Extension (Machine)'],
    ['Press machine', 'Calf Press (Machine)'],
    ['Hack machine', 'Calf Raise (Hack Machine)'],
    ['Single leg press', 'Single Leg Super Horizontal Calf Press'],
  ]],
  ['Cable Crunch', [
    ['Kneeling', 'Cable Crunch'],
    ['Standing', 'Standing Cable Crunch'],
    ['Pulldown', 'pulldown cable cruch'],
  ]],
  ['Crunch', [
    ['Machine', 'Crunch (Machine)'],
    ['Bench', 'Ab Crunch (Bench)'],
    ['Decline, weighted', 'Decline Crunch (Weighted)'],
    ['Body or added weight', 'Crunch', 'Crunch (Weighted)'],
    ['Elbow to knee', 'Elbow to Knee'],
    ['Parallel bars', 'Parallel Bar Ab Curls'],
  ]],
  ['Leg Raise', [
    ['Hanging', 'Leg Raise (Hanging)', 'Hanging Leg Raise'],
    ['Hanging knee', 'Hanging Knee Raise'],
    ['Parallel bars', 'Leg Raise Parallel Bars'],
    ['Bench', 'Leg Raises (Bench)'],
  ]],
  ['Sit Up', [
    ['Body or added weight', 'Sit Up', 'Sit Up (Weighted)'],
    ['GHD', 'GHD Sit ups'],
  ]],
  ['Plank', [
    ['Bodyweight', 'Plank'],
  ]],
];

// Duplicate names of an exercise that has no variations: { extra name: identity }.
export const SAME_AS = {
  'Stair Machine': 'Stair Master',
  'Stair Machine (Floors)': 'Stair Master',
  'incline walk': 'Incline Walk (Treadmill)',
  'Sitting Cycle': 'Cycling (Stationary)',
};

const byName = new Map();      // lower-case name -> { parent, variation, identity }
const parentOrder = new Map(); // lower-case parent -> Map(identity -> index)
for (const [parent, rows] of FAMILIES) {
  parentOrder.set(parent.toLowerCase(), new Map(rows.map((r, i) => [r[1], i])));
  for (const [variation, identity, ...others] of rows)
    for (const n of [identity, ...others]) byName.set(n.toLowerCase(), { parent, variation, identity });
}
const sameAs = new Map(Object.entries(SAME_AS).map(([n, id]) => [n.toLowerCase(), id]));

// A spelling-proof key, so "Incline bench press (smith)" meets "Incline Bench
// Press (Smith Machine)": ignores case, punctuation, word order, plurals and the
// usual short forms.
const WORDS = { dumbell: 'dumbbell', db: 'dumbbell', bb: 'barbell', flye: 'fly', flie: 'fly', pressdown: 'pushdown', one: 'single' };
export function nameKey(name) {
  return String(name || '').toLowerCase()
    .replace(/smith[\s-]*machine/g, 'smith').replace(/kettle[\s-]+bell/g, 'kettlebell')
    .replace(/skull[\s-]*crusher/g, 'skull crusher').replace(/\b(pull|push|chin|sit)[\s-]*up/g, '$1 up')
    .split(/[^a-z0-9°]+/).filter(Boolean)
    .map(w => (w.length > 2 && /[^s]s$/.test(w) ? w.slice(0, -1) : w)).map(w => WORDS[w] || w)
    .sort().join(' ');
}
// key -> identity. A key that fits two different exercises maps to null: no guess.
const byKey = new Map();
const addKey = (n, id) => { const k = nameKey(n); byKey.set(k, byKey.has(k) && byKey.get(k) !== id ? null : id); };
for (const { name } of EXERCISES) addKey(name, byName.get(name.toLowerCase())?.identity || name);
for (const [n, id] of Object.entries(SAME_AS)) addKey(n, id);
for (const [parent, rows] of FAMILIES) for (const [variation, ...names] of rows) {
  for (const n of names) addKey(n, names[0]);
  addKey(`${parent} (${variation})`, names[0]);
  if (variation === 'Body or added weight') for (const v of ['Bodyweight', 'Weighted']) addKey(`${parent} (${v})`, names[0]);
}
const library = new Map(EXERCISES.map(e => [e.name.toLowerCase(), e.name]));

// The one name this exercise is known by: exact names first, then spelling variants.
function identityOf(name) {
  const lc = String(name || '').toLowerCase();
  return byName.get(lc)?.identity || sameAs.get(lc) || library.get(lc) || byKey.get(nameKey(name)) || null;
}

// → { parent, variation, listed }. variation is '' when the name has none.
export function familyOf(name) {
  const hit = byName.get(String(name || '').toLowerCase()) || byName.get(String(identityOf(name) || '').toLowerCase());
  if (hit) return { parent: hit.parent, variation: hit.variation, listed: true };
  const m = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(name || '');
  return m ? { parent: m[1], variation: m[2], listed: false }
           : { parent: name || '', variation: '', listed: false };
}

// The identity a duplicate name folds onto, or null when it is already the
// identity or isn't known.
export function defaultAlias(name) {
  const id = identityOf(name);
  return id && id !== name ? id : null;
}

// Group items (anything with a name) by parent, keeping first-seen order.
// → [{ parent, items }]
export function groupByFamily(items) {
  const groups = new Map();
  for (const it of items) {
    const { parent } = familyOf(it.name);
    const k = parent.toLowerCase();
    if (!groups.has(k)) groups.set(k, { parent, items: [] });
    groups.get(k).items.push(it);
  }
  return [...groups.values()];
}

export const isParent = name => parentOrder.has(String(name || '').toLowerCase());

// Every known variation of a parent, listed ones first in table order.
export function variationsOf(parent, names) {
  const order = parentOrder.get(parent.toLowerCase()) || new Map();
  const rank = n => order.has(n) ? order.get(n) : 999;
  return [...new Set(names)].filter(n => familyOf(n).parent.toLowerCase() === parent.toLowerCase())
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}
