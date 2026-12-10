// Between-set weight pointer (▲/▼ on the next set's weight). Pure maths, no AI,
// no db — unit-tested in test/unit/weight-nudge.test.mjs.
//
// 1. Target band for this set:
//    - the set's own target reps (tR, from the split or last time) win when
//      they sit BELOW the exercise's standard range (e.g. 5s on a 6–10 lift):
//      band = [tR, tR + 2], so doing exactly what was planned never says ▼;
//    - otherwise the standard range (static table / muscle-group default).
// 2. reps >= band top → ▲, reps < band bottom → ▼, else no pointer.
// 3. New load via Epley: e1RM = w·(1 + reps/30); target = e1RM / (1 + goal/30),
//    goal = middle of the band. Clamped to +10% / −15%, rounded to a real
//    increment (1 kg under 20 kg, else 2.5 kg), always at least one increment.

export const EPLEY = reps => 1 + reps / 30;
export const incrementFor = w => (w < 20 ? 1 : 2.5);

export function nudgeBand(range, tR) {
  const t = parseInt(tR) || 0;
  const ok = range && range.min > 0 && range.max >= range.min;
  if (t > 0 && (!ok || t < range.min)) return { min: t, max: t + 2 };
  return ok ? { min: range.min, max: range.max } : null;
}

// → { dir: 'up'|'down', target, band } or null (no pointer).
export function weightNudge({ weight, reps, base, range, tR }) {
  const w = +weight || 0, r = parseInt(reps) || 0, b = +base || w;
  const band = nudgeBand(range, tR);
  if (!band || w <= 0 || r <= 0 || b <= 0) return null;
  let dir;
  if (r >= band.max) dir = 'up';
  else if (r < band.min) dir = 'down';
  else return null;

  const goal = (band.min + band.max) / 2;
  let raw = (w * EPLEY(r)) / EPLEY(goal);
  raw = Math.min(raw, w * 1.10);
  raw = Math.max(raw, w * 0.85);
  const inc = incrementFor(b);
  let target = Math.round(raw / inc) * inc;
  if (dir === 'up' && target < b + inc) target = b + inc;
  if (dir === 'down' && target > b - inc) target = b - inc;
  target = +Math.max(0, target).toFixed(2);
  if (target <= 0 || target === b) return null;
  return { dir, target, band };
}
