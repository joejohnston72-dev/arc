// weekStatus + projectPlan with an optional extra day.
//   node test/unit/optional-day.test.mjs
import { weekStatus, projectPlan, nextWorkout } from '../../workout/splits.js';

let pass = 0, fail = 0;
const eq = (a, b, m) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : (fail++, console.log(`FAIL ${m}\n  got      ${JSON.stringify(a)}\n  expected ${JSON.stringify(b)}`));
};

const split = { id: 'S', workouts: ['D3', 'D2', 'D1'].map(id => ({ id, name: id })) };
const optional = { id: 'OPT', name: 'Optional' };
const ses = (date, workoutId) => ({ date, workoutId });
const at = (today, sessions, planMap = {}, opt = optional) => weekStatus({ split, optional: opt, sessions, planMap, today });

// Normal week, Mon 2027-01-04 to Sun 2027-01-10.
const mon = ses('2027-01-04', 'D3'), tue = ses('2027-01-05', 'D2'), wed = ses('2027-01-06', 'D1');
eq(at('2027-01-04', []).kind, 'main', 'nothing logged: main day');
eq(at('2027-01-06', [mon, tue]).kind, 'main', 'two of three done: main day');
let s = at('2027-01-06', [mon, tue, wed]);
eq([s.kind, s.trainedToday, s.run, s.mainDone], ['optional', true, 3, 3], 'third main day in: optional offered, knows you trained today');
s = at('2027-01-07', [mon, tue, wed]);
eq([s.kind, s.trainedToday, s.run], ['optional', false, 3], 'the day after three in a row');
eq(at('2027-01-08', [mon, tue, wed]).run, 0, 'a rest day resets the run');
eq(at('2027-01-08', [mon, tue, wed, ses('2027-01-08', 'OPT')]).kind, 'rest', 'four sessions: rest');
eq(at('2027-01-11', [mon, tue, wed, ses('2027-01-08', 'OPT')]).kind, 'main', 'Monday starts a new week');
eq(at('2027-01-11', [mon, tue, wed]).kind, 'main', 'a skipped optional day does not carry over');

// Sunday: still offered if today is free, not after training that day.
eq(at('2027-01-10', [mon, tue, wed]).kind, 'optional', 'free Sunday: last chance');
eq(at('2027-01-10', [mon, tue, ses('2027-01-10', 'D1')]).kind, 'rest', 'third main day on Sunday: no day left');

// Repeated days: distinct main days count, capped at main days + 1 sessions.
eq(at('2027-01-07', [mon, ses('2027-01-05', 'D3'), tue]).kind, 'main', 'a repeat does not stand in for a missed day');
eq(at('2027-01-08', [mon, tue, ses('2027-01-06', 'D3'), ses('2027-01-07', 'D2')]).kind, 'rest', 'four main sessions fill the week');

// Short week: planned for Friday with only two main days done.
const short = [ses('2026-12-28', 'D3'), ses('2026-12-30', 'D2')], plan = { '2027-01-01': 'OPT' };
eq(at('2026-12-31', short, plan).kind, 'main', 'day before the planned one: main day');
s = at('2027-01-01', short, plan);
eq([s.kind, s.planned], ['optional', true], 'planned for today wins over the missing main day');
const after = [...short, ses('2027-01-01', 'OPT')];
eq(at('2027-01-01', after, plan).kind, 'main', 'done once: the plan no longer applies');
eq(nextWorkout(split, after).workout.id, 'D1', 'the optional session does not move the rotation');

// No optional day set: never anything but the split order.
eq(at('2027-01-08', [mon, tue, wed, ses('2027-01-07', 'D3')], {}, null).kind, 'main', 'no optional day: unchanged');

// Plan tab.
const ids = p => Object.values(p).map(v => v.rest ? 'REST' : v.workoutId).join(' ');
eq(ids(projectPlan({ split, optional, sessions: [mon], planMap: {}, today: '2027-01-05', until: '2027-01-12' })),
   'D2 D1 OPT REST REST REST D3 D2', 'main days, optional once, rest, then Monday carries on');
eq(ids(projectPlan({ split, optional, sessions: [mon], planMap: { '2027-01-09': 'OPT' }, today: '2027-01-05', until: '2027-01-10' })),
   'D2 D1 REST REST OPT REST', 'an optional day planned for Saturday is not doubled');
eq(ids(projectPlan({ split, sessions: [mon], planMap: {}, today: '2027-01-05', until: '2027-01-09' })),
   'D2 D1 D3 D2 D1', 'no optional day: the split just repeats');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
