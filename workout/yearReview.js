// Year in review — the numbers. Pure (no db/DOM imports) so it runs under node:
//   node test/unit/year-review.test.mjs
// The screens live in yearReviewView.js.
import { muscleContributions } from './exercises.js';
import { e1RM, sessionPBs, buildRecords, absorbSet } from './records.js';
import { workingSessions } from './workingSet.js';
import { sickWeeks } from './streak.js';

const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dayOf = s => s.date || (s.startTime || '').slice(0, 10);
const noon = iso => new Date(iso + 'T12:00:00');
const addDays = (iso, n) => { const d = noon(iso); d.setDate(d.getDate() + n); return ymd(d); };
const mondayOf = iso => addDays(iso, -((noon(iso).getDay() + 6) % 7));
const median = xs => { const a = [...xs].sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : 0; };
// First key holding the highest value.
const topIndex = xs => xs.indexOf(Math.max(...xs));

// A timer left running overnight would swamp "hours trained", so anything longer
// than this counts as a typical session instead.
export const MAX_SESSION_SECS = 4 * 3600;
// A lift needs this many sessions in the year before its progress means anything.
const MIN_LIFT_SESSIONS = 6;
// Epley drifts badly on very high reps, so they don't count towards "most improved".
const MAX_EST_REPS = 15;

const isLift = ex => ex.category !== 'Cardio' && ex.category !== 'Other';
const setVolume = st => (st.weight || 0) * (st.reps || 1);   // same sum as the Progress totals
const sessionVolume = s => (s.exercises || []).reduce((a, ex) =>
  a + (ex.sets || []).reduce((v, st) => v + (st.done ? setVolume(st) : 0), 0), 0);

// Years with at least one workout, newest first.
export function reviewYears(sessions) {
  return [...new Set((sessions || []).map(s => +dayOf(s).slice(0, 4)).filter(Boolean))].sort((a, b) => b - a);
}

function basics(list) {
  const valid = list.map(s => s.duration || 0).filter(d => d > 0 && d <= MAX_SESSION_SECS);
  const typical = median(valid);
  const overlong = list.filter(s => (s.duration || 0) > MAX_SESSION_SECS).length;
  return {
    workouts: list.length,
    days: new Set(list.map(dayOf)).size,
    secs: valid.reduce((a, b) => a + b, 0) + overlong * typical,
    overlong,
    volume: list.reduce((a, s) => a + sessionVolume(s), 0),
  };
}

// Longest run of Monday weeks meeting the target. Same rules as the live streak:
// an illness week that misses is a pause, and the current week can't break it.
function longestStreak(perWeek, from, to, target, sick, today) {
  const paused = sickWeeks(sick, today);
  const current = mondayOf(today);
  let run = 0, best = 0;
  for (let wk = mondayOf(from); wk <= to; wk = addDays(wk, 7)) {
    if ((perWeek[wk] || 0) >= target) best = Math.max(best, ++run);
    else if (!paused.has(wk) && wk !== current) run = 0;
  }
  return best;
}

// Per lift: the best early set of the year (first three sessions) against the best
// set after it, ranked by estimated 1RM.
function mostImproved(working) {
  const lifts = {};
  for (const s of working) {
    for (const ex of s.exercises || []) {
      if (!isLift(ex)) continue;
      let top = null;
      for (const st of ex.sets || []) {
        if (!st.done || st.type === 'warmup' || !(st.weight > 0) || !(st.reps > 0) || st.reps > MAX_EST_REPS) continue;
        const est = e1RM(st.weight, st.reps);
        if (!top || est > top.est) top = { weight: st.weight, reps: st.reps, est };
      }
      if (top) (lifts[ex.name] ||= []).push(top);
    }
  }
  const best = tops => tops.reduce((a, b) => (b.est > a.est ? b : a));
  return Object.entries(lifts)
    .filter(([, tops]) => tops.length >= MIN_LIFT_SESSIONS)
    .map(([name, tops]) => {
      const from = best(tops.slice(0, 3)), to = best(tops.slice(3));
      return { name, from, to, pct: Math.round((to.est / from.est - 1) * 100) };
    })
    .filter(l => l.pct > 0)
    .sort((a, b) => b.pct - a.pct);
}

// Days on which a lift beat everything logged before it (earlier years included).
function countPBs(working, before) {
  const records = buildRecords(before);
  const perLift = {};
  let total = 0;
  for (const s of working) {
    for (const ex of s.exercises || []) {
      if (sessionPBs(ex.name, ex.sets || [], records[ex.name]).pbs.length) {
        total++;
        perLift[ex.name] = (perLift[ex.name] || 0) + 1;
      }
      for (const st of ex.sets || []) absorbSet(ex.name, st, records);
    }
  }
  const [name, n] = Object.entries(perLift).sort((a, b) => b[1] - a[1])[0] || [];
  return { total, top: name ? { name, n } : null };
}

const PARTS = [['morning', 0, 11], ['midday', 11, 14], ['afternoon', 14, 17], ['evening', 17, 24]];
const TIME_WORD = { morning: 'Early-bird', midday: 'Lunch-hour', afternoon: 'Afternoon', evening: 'After-hours' };
const FOCUS_WORD = {
  Back: 'back builder', Chest: 'chest chaser', Shoulders: 'shoulder sculptor', Biceps: 'curl collector',
  Triceps: 'triceps technician', Quads: 'quad crusher', Hamstrings: 'hamstring hunter',
  Glutes: 'glute grafter', Calves: 'calf campaigner', Core: 'core captain',
};

// sessions: any order, categories already resolved and names already canonical.
// Returns null when the year has no workouts.
export function buildYearReview(sessions, year, { target = 3, sick = [], now = new Date() } = {}) {
  const all = (sessions || []).filter(s => dayOf(s))
    .sort((a, b) => (dayOf(a) + (a.startTime || '')).localeCompare(dayOf(b) + (b.startTime || '')));
  const inYear = y => all.filter(s => dayOf(s).startsWith(`${y}-`));
  const list = inYear(year);
  if (!list.length) return null;

  const today = ymd(now);
  const jan1 = `${year}-01-01`, dec31 = `${year}-12-31`;
  const end = dec31 < today ? dec31 : today;
  const totals = basics(list);

  // Last year over the same stretch of calendar, so a year in progress is a fair
  // fight. Skipped when logging only began part-way through that year.
  const prevAll = inYear(year - 1);
  const prevList = prevAll.filter(s => dayOf(s).slice(5) <= end.slice(5));
  const prev = prevList.length && dayOf(all[0]) <= `${year - 1}-01-31` ? basics(prevList) : null;

  const perDay = {}, perWeek = {}, months = Array(12).fill(0), weekdays = Array(7).fill(0), hours = Array(24).fill(0);
  const muscles = {}, liftDays = {};
  let sets = 0, reps = 0, cardio = 0, biggest = null;
  for (const s of all) {
    const wk = mondayOf(dayOf(s));
    perWeek[wk] = (perWeek[wk] || 0) + 1;
  }
  for (const s of list) {
    const day = dayOf(s), d = noon(day), vol = sessionVolume(s);
    perDay[day] = (perDay[day] || 0) + 1;
    months[d.getMonth()]++;
    weekdays[(d.getDay() + 6) % 7]++;
    // Workouts added for a past day have no real start time (saved with 0 duration).
    const start = s.startTime && s.duration > 0 ? new Date(s.startTime) : null;
    if (start && !isNaN(start)) hours[start.getHours()]++;
    if (vol > 0 && (!biggest || vol > biggest.volume)) biggest = { title: s.title || 'Workout', date: day, volume: vol };
    if ((s.exercises || []).some(ex => ex.category === 'Cardio' && (ex.sets || []).some(st => st.done))) cardio++;
    const seen = new Set();
    for (const ex of s.exercises || []) {
      if (!isLift(ex)) continue;
      const done = (ex.sets || []).filter(st => st.done);
      if (!done.length) continue;
      seen.add(ex.name);
      sets += done.length;
      reps += done.reduce((a, st) => a + (st.reps || 0), 0);
      const n = done.filter(st => st.type !== 'warmup' || st.weight2 > 0).length;
      for (const c of muscleContributions(ex)) muscles[c.muscle] = (muscles[c.muscle] || 0) + n * c.frac;
    }
    for (const name of seen) liftDays[name] = (liftDays[name] || 0) + 1;
  }

  const working = workingSessions(list);
  const timed = hours.reduce((a, b) => a + b, 0);
  const parts = PARTS.map(([name, a, b]) => ({ name, n: hours.slice(a, b).reduce((x, y) => x + y, 0) }));
  const part = timed ? parts.reduce((a, b) => (b.n > a.n ? b : a)) : null;
  const muscleRows = Object.entries(muscles).map(([name, n]) => ({ name, sets: Math.round(n) })).sort((a, b) => b.sets - a.sets);
  const focus = FOCUS_WORD[muscleRows[0]?.name] || 'all-rounder';

  return {
    year, from: jan1, to: end, inProgress: end !== dec31,
    ...totals, prev, sets, reps, cardio,
    perDay, months, topMonth: topIndex(months), weekdays, topWeekday: topIndex(weekdays),
    hours, part: part && { name: part.name, pct: Math.round((part.n / timed) * 100) },
    streak: longestStreak(perWeek, jan1, end, target, sick, today), target,
    topLifts: Object.entries(liftDays).map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n).slice(0, 5),
    liftCount: Object.keys(liftDays).length,
    muscles: muscleRows, biggest,
    pbs: countPBs(working, workingSessions(all.filter(s => dayOf(s) < jan1))),
    improved: mostImproved(working).slice(0, 3),
    persona: part ? `${TIME_WORD[part.name]} ${focus}` : focus[0].toUpperCase() + focus.slice(1),
  };
}

// "That's about 5 fully loaded jumbo jets" — the biggest thing you lifted 2+ of.
const HEAVY = [
  [397_000, 'fully loaded jumbo jets'], [150_000, 'blue whales'], [12_000, 'double-decker buses'],
  [6_000, 'elephants'], [1_300, 'family cars'], [80, 'washing machines'],
];
export function volumeComparison(kg) {
  const hit = HEAVY.find(([w]) => kg / w >= 2);
  return hit ? `about ${Math.round(kg / hit[0]).toLocaleString('en-GB')} ${hit[1]}` : null;
}
