// Year in review numbers.
//   node test/unit/year-review.test.mjs
import { buildYearReview, reviewYears, volumeComparison, MAX_SESSION_SECS } from '../../workout/yearReview.js';

let pass = 0, fail = 0;
const eq = (a, b, m) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : (fail++, console.log(`FAIL ${m}\n  got      ${JSON.stringify(a)}\n  expected ${JSON.stringify(b)}`));
};
const set = (weight, reps, extra = {}) => ({ type: 'normal', weight, reps, done: true, ...extra });
const ex = (name, category, ...sets) => ({ name, category, sets });
const sess = (date, exercises, extra = {}) => ({ id: date, date, startTime: `${date}T07:30:00`, duration: 3600, title: 'Push', exercises, ...extra });
const NOW = new Date('2026-12-28T12:00:00');
const review = (list, year = 2026, opts = {}) => buildYearReview(list, year, { now: NOW, ...opts });
const bench = (w, r = 8) => ex('Bench Press (Barbell)', 'Chest', set(w, r));

eq(review([]), null, 'no workouts → null');
eq(review([sess('2025-05-01', [bench(60)])]), null, 'nothing in that year → null');
eq(reviewYears([sess('2025-05-01', []), sess('2026-05-01', []), sess('2026-06-01', [])]), [2026, 2025], 'years newest first');

{
  const r = review([
    sess('2026-03-02', [bench(100, 10), ex('Running', 'Cardio', set(0, 25))]),
    sess('2026-03-04', [ex('Bench Press (Barbell)', 'Chest', set(50, 10), set(200, 10, { done: false }))], { title: 'Light' }),
    sess('2026-04-01', [ex('sauna', 'Other', set(0, 15))]),
  ]);
  eq([r.workouts, r.days, r.sets, r.reps, r.volume, r.cardio], [3, 3, 2, 20, 1500, 1], 'totals: undone sets, cardio and sauna are not lifting');
  eq([r.topMonth, r.months[2]], [2, 2], 'busiest month');
  eq(r.biggest, { title: 'Push', date: '2026-03-02', volume: 1000 }, 'heaviest day');
  eq(r.topLifts, [{ name: 'Bench Press (Barbell)', n: 2 }], 'most-trained lift counts workouts, lifts only');
  eq(r.part, { name: 'morning', pct: 100 }, 'time of day');
  eq([r.inProgress, r.to], [true, '2026-12-28'], 'year still in progress');
}

// Timer left running: counted as a typical session, not 13 hours.
{
  const r = review([sess('2026-01-05', []), sess('2026-01-06', []), sess('2026-01-07', [], { duration: MAX_SESSION_SECS + 1 })]);
  eq([r.secs, r.overlong], [3 * 3600, 1], 'overlong session');
}

// Last year is compared over the same stretch, and only if logging covered it.
{
  const list = [sess('2025-01-10', []), sess('2025-06-01', []), sess('2025-12-30', []), sess('2026-02-01', [])];
  eq(review(list).prev.workouts, 2, 'same point last year (30 Dec excluded)');
  eq(review(list.slice(1)).prev, null, 'logging began mid-year → no comparison');
}

// Streak: 3+ a week; illness weeks pause; a miss resets.
{
  const week = mon => [0, 1, 2].map(i => { const d = new Date(mon + 'T12:00:00'); d.setDate(d.getDate() + i); return sess(d.toLocaleDateString('en-CA'), []); });
  const list = [...week('2026-02-02'), ...week('2026-02-09'), ...week('2026-02-23')];
  eq(review(list).streak, 2, 'missed week resets');
  eq(review(list, 2026, { sick: [{ from: '2026-02-17', to: '2026-02-18' }] }).streak, 3, 'illness week pauses');
}

// PBs carry over from earlier years, and a brand-new lift is not a PB.
{
  const r = review([sess('2025-11-01', [bench(100)]), sess('2026-01-05', [bench(90)]), sess('2026-01-12', [bench(105)]),
    sess('2026-01-19', [ex('Squat (Barbell)', 'Quads', set(120, 5))])]);
  eq(r.pbs, { total: 1, top: { name: 'Bench Press (Barbell)', n: 1 } }, 'one PB: 105 beats last year');
}

// Most improved: first three sessions vs best after; needs six sessions.
{
  const days = ['01', '02', '03', '04', '05', '06'];
  const r = review(days.map((d, i) => sess(`2026-05-${d}`, [bench([60, 62.5, 60, 65, 75, 70][i]), ...(i < 5 ? [ex('Squat (Barbell)', 'Quads', set(100 + i * 20, 5))] : [])])));
  eq(r.improved.map(l => [l.name, l.from.weight, l.to.weight, l.pct]), [['Bench Press (Barbell)', 62.5, 75, 20]], 'improvement');
}

// A warm-up row counts through its working set.
{
  const r = review([sess('2026-01-05', [bench(100)]), sess('2026-01-12', [ex('Bench Press (Barbell)', 'Chest', set(40, 10, { type: 'warmup', weight2: 110, reps2: 8 }))])]);
  eq(r.pbs.total, 1, 'warm-up row PB via working set');
}

eq(volumeComparison(24_000), 'about 2 double-decker buses', 'comparison');
eq(volumeComparison(50), null, 'too light to compare');

console.log(`${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
