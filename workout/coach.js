// AI Coach — Anthropic tool-use call, context builder, workout validation.
// Naming: a WORKOUT is one planned session; a SPLIT is an ordered set of workouts
// (see splits.js). Persisted coach objects keep their old field names
// (m.routine, split.routines) so saved threads still render.
// Pure logic: NO imports from app.js. The app injects its module-scoped
// helpers (getAllExercises, guessCategory, getKey) where needed.
import db from '../shared/db.js';
import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from '../shared/supabase.js';
import { CATEGORIES, muscleContributions } from './exercises.js';
import { buildRecords, computeStreak } from './achievements.js';
import { workingSetsOf, workingSessions } from './workingSet.js';
import { lifetimeTotals, exerciseFrequency, weeklySetsByCategory } from './stats.js';
import { buildCoachBody } from './coachWire.js';

// Server-side streaming proxy (Supabase Edge Function). Preferred transport — no
// per-user key, streamed, retried. Derived from SUPABASE_URL so it's never stale.
const PROXY_URL = `${SUPABASE_URL}/functions/v1/coach`;
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';

// Streamed request stalls (no bytes) longer than this are aborted so a hung
// connection surfaces as a retryable error instead of an infinite spinner.
const IDLE_TIMEOUT_MS = 45000;

// Millisecond timestamp of a saved session (date preferred, startTime fallback).
function sessionTs(s) {
  const d = new Date(s?.date || s?.startTime || 0);
  const t = d.getTime();
  return isNaN(t) ? 0 : t;
}

// ── draft_workout (schema == the app's stored workout contract) ───────────────
export const DRAFT_WORKOUT_TOOL = {
  name: 'draft_workout',
  description: "Produce ONE structured workout ONLY when the user asks you to create, draft, or suggest a specific workout (including 'what should I train today'). For advice, progression discussion, form/technique questions, or program review, respond with plain text instead of calling this tool.",
  input_schema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Short workout name, e.g. "Upper A" or "Push". When drafting a workout from their split, use its exact name.' },
      exercises: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name:     { type: 'string', description: 'Exercise name. Choose from the ALLOWED EXERCISES list in the system prompt (exact or close — the app fuzzy-matches and will add anything new as a custom exercise).' },
            category: { type: 'string', enum: CATEGORIES },
            restTime: { type: 'integer', description: 'Rest between sets in seconds, e.g. 60, 90, 120, 180.' },
            sets: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  weight: { type: 'number',  description: 'Target weight in kg. 0 for bodyweight or when unknown.' },
                  reps:   { type: 'integer', description: 'Target reps. For Cardio, reps = minutes.' },
                  type:   { type: 'string', enum: ['normal', 'warmup', 'dropset'] },
                },
                required: ['weight', 'reps', 'type'],
              },
            },
          },
          required: ['name', 'category', 'restTime', 'sets'],
        },
      },
    },
    required: ['name', 'exercises'],
  },
};

// ── Action tools: let the coach make real in-app changes ──────────────────────
// The app executes these client-side (see app.js coachAddExercises / coachLogWorkouts)
// and shows a confirmation card — no second API round-trip.
export const ADD_EXERCISES_TOOL = {
  name: 'add_library_exercises',
  description: "Add one or more custom exercises to the user's exercise library so they're selectable in future workouts. Use when the user asks to add/create exercises in their library.",
  input_schema: {
    type: 'object',
    properties: {
      exercises: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name:     { type: 'string', description: 'Exercise name, e.g. "Zercher Squat".' },
            category: { type: 'string', enum: CATEGORIES },
          },
          required: ['name', 'category'],
        },
      },
    },
    required: ['exercises'],
  },
};
export const LOG_WORKOUTS_TOOL = {
  name: 'log_workouts',
  description: "Log or backfill one or more completed workouts into the user's history, optionally on past dates. Use when the user asks to add, log, or backfill sessions (e.g. \"add 2 cardio sessions to last week\"). Compute real YYYY-MM-DD dates from the TODAY value in the system prompt.",
  input_schema: {
    type: 'object',
    properties: {
      workouts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title:       { type: 'string', description: 'Workout name, e.g. "Cardio".' },
            date:        { type: 'string', description: 'ISO date YYYY-MM-DD, computed from TODAY.' },
            durationMin: { type: 'integer', description: 'Optional duration in minutes.' },
            exercises: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name:     { type: 'string' },
                  category: { type: 'string', enum: CATEGORIES },
                  sets: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        weight: { type: 'number',  description: '0 for bodyweight/cardio.' },
                        reps:   { type: 'integer', description: 'For Cardio, reps = minutes.' },
                        type:   { type: 'string', enum: ['normal', 'warmup', 'dropset'] },
                      },
                      required: ['weight', 'reps', 'type'],
                    },
                  },
                },
                required: ['name', 'category', 'sets'],
              },
            },
          },
          required: ['title', 'date', 'exercises'],
        },
      },
    },
    required: ['workouts'],
  },
};

export const EDIT_WORKOUT_TOOL = {
  name: 'suggest_workout_edit',
  description: "Propose ONE concrete, high-value change to a workout in the user's split, based on their history, PBs, training balance, and how they've been swapping/editing exercises. Use when they ask you to analyse/improve/review their split or workouts. Give a short rationale plus specific edit operations the app can apply with one tap.",
  input_schema: {
    type: 'object',
    properties: {
      workout:   { type: 'string', description: 'Exact name of the workout to change (from ACTIVE SPLIT).' },
      rationale: { type: 'string', description: 'One or two plain sentences: what to change and why it helps.' },
      operations: {
        type: 'array',
        description: 'The concrete edits. Keep it focused — usually 1–3 ops.',
        items: {
          type: 'object',
          properties: {
            action:      { type: 'string', enum: ['replace', 'add', 'remove', 'set_reps'] },
            exercise:    { type: 'string', description: 'Existing exercise name in the workout (replace / remove / set_reps).' },
            newExercise: { type: 'string', description: 'New exercise name (replace / add).' },
            category:    { type: 'string', enum: CATEGORIES, description: 'Category for an added/new exercise.' },
            sets:        { type: 'integer', description: 'Number of working sets (add / set_reps).' },
            reps:        { type: 'integer', description: 'Target reps (add / set_reps).' },
          },
          required: ['action'],
        },
      },
    },
    required: ['workout', 'rationale', 'operations'],
  },
};

// ── draft_split: a full programme the app saves as ONE split of workouts ──────
export const DRAFT_SPLIT_TOOL = {
  name: 'draft_split',
  description: "Produce a complete multi-day training split (e.g. Push/Pull/Legs, Upper/Lower) when the user asks you to BUILD or CREATE a new programme or rebalance their training week. Return every workout in rotation order; the app saves them as one split with one tap. Design the split to correct the imbalances shown in TRAINING BALANCE.",
  input_schema: {
    type: 'object',
    properties: {
      splitName: { type: 'string', description: 'Overall programme name, e.g. "PPL — rebalanced" or "Upper/Lower".' },
      days: {
        type: 'array',
        description: 'The split\'s workouts, in rotation order. Usually 3–6.',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Workout name, e.g. "Push A", "Legs".' },
            exercises: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name:     { type: 'string', description: 'Exercise name from the ALLOWED EXERCISES list (fuzzy is fine).' },
                  category: { type: 'string', enum: CATEGORIES },
                  restTime: { type: 'integer', description: 'Rest between sets in seconds (60/90/120/180).' },
                  sets: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        weight: { type: 'number',  description: 'Target kg. 0 for bodyweight/unknown.' },
                        reps:   { type: 'integer', description: 'Target reps. For Cardio, reps = minutes.' },
                        type:   { type: 'string', enum: ['normal', 'warmup', 'dropset'] },
                      },
                      required: ['weight', 'reps', 'type'],
                    },
                  },
                },
                required: ['name', 'category', 'restTime', 'sets'],
              },
            },
          },
          required: ['name', 'exercises'],
        },
      },
    },
    required: ['splitName', 'days'],
  },
};

// ── set_coach_profile: persist the lifter's goals/constraints across sessions ──
// This is the coach's long-term memory. The app stores the input under
// workout/coach-profile and surfaces it back in every system prompt (ATHLETE
// PROFILE block), so the coach remembers goals, injuries and equipment.
export const SET_PROFILE_TOOL = {
  name: 'set_coach_profile',
  description: "Save or update the lifter's persistent profile so you remember it in future chats. Call this whenever they tell you a lasting fact about themselves — a goal (strength / hypertrophy / fat loss / conditioning), training experience, an injury or movement to avoid, available equipment or gym, days/week they can train, exercises they love or hate, or their current bodyweight. Only send the fields that changed; the app merges them. Don't call it for one-off session details.",
  input_schema: {
    type: 'object',
    properties: {
      goal:        { type: 'string', description: 'Primary goal in a few words, e.g. "hypertrophy, lagging back" or "strength — squat/bench/dead".' },
      experience:  { type: 'string', enum: ['beginner', 'intermediate', 'advanced'], description: 'Training experience level.' },
      daysPerWeek: { type: 'integer', description: 'Sessions per week they can realistically train.' },
      equipment:   { type: 'string', description: 'Equipment/gym access, e.g. "full commercial gym" or "home: barbell, DBs to 40kg, pull-up bar".' },
      injuries:    { type: 'array', items: { type: 'string' }, description: 'Injuries or movements to avoid, e.g. ["right shoulder — no barbell OHP", "low back — cautious deadlifts"].' },
      dislikes:    { type: 'array', items: { type: 'string' }, description: 'Exercises they dislike/want to avoid.' },
      preferences: { type: 'array', items: { type: 'string' }, description: 'Exercises or styles they prefer.' },
      bodyweightKg:{ type: 'number', description: 'Current bodyweight in kg.' },
      notes:       { type: 'string', description: 'Any other lasting context worth remembering.' },
    },
  },
};

// ── Name normalisation (ported from cues.js — that copy is not exported) ──────
export function normName(s) {
  return String(s).toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\btriceps\b/g, 'tricep')
    .replace(/\bbiceps\b/g, 'bicep')
    .replace(/\bmachine\b/g, ' ')
    .replace(/\bcable\b/g, ' ')
    .replace(/\bbarbell\b/g, ' ')
    .replace(/\bdumbbell\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// What the app can do — so the coach can answer "how do I…" questions.
const APP_CAPABILITIES = `This app (the user's training app) can: log workouts live (sets with kg×reps, or reps/time/distance for other exercise types), auto rest-timer per exercise with a chime, previous-performance ghosts, PB trophies, weekly streak, a Stats tab (monthly calendar, weekly volume, muscle balance, per-exercise progression charts) with workout history + CSV/JSON backup import, splits (an ordered set of workouts — one active split at a time; Home always offers the next workout in its order; edit, reorder, add, move or copy workouts in Library → Your splits), a Split Library of ready-made splits, and this AI Coach. Swipe a set left to delete / right for a drop set; long-press an exercise to reorder; "…" on an exercise to replace it or superset it.`;

// Persistent athlete profile → a compact block. This is the coach's memory.
function profileBlock(p) {
  if (!p || typeof p !== 'object') return '';
  const L = [];
  if (p.goal)              L.push(`- Goal: ${p.goal}`);
  if (p.experience)        L.push(`- Experience: ${p.experience}`);
  if (p.daysPerWeek)       L.push(`- Availability: ${p.daysPerWeek} day(s)/week`);
  if (p.equipment)         L.push(`- Equipment/gym: ${p.equipment}`);
  if (p.injuries?.length)  L.push(`- Injuries / movements to avoid: ${p.injuries.join('; ')}`);
  if (p.dislikes?.length)  L.push(`- Dislikes: ${p.dislikes.join('; ')}`);
  if (p.preferences?.length) L.push(`- Prefers: ${p.preferences.join('; ')}`);
  if (p.bodyweightKg)      L.push(`- Bodyweight (self-reported): ${p.bodyweightKg}kg`);
  if (p.notes)             L.push(`- Notes: ${p.notes}`);
  return L.join('\n');
}

// User-set muscle priorities → a block the coach must honour OVER its own
// volume/recovery inference. This is the fix for the coach over-prioritising
// small/rarely-trained groups (calves, glutes) simply because they read as
// "most rested" or "under 10 sets". The user decides emphasis; the data informs
// load and progression, not which muscles get pushed.
function prioritiesBlock(p) {
  const pr = p?.priorities;
  if (!pr || typeof pr !== 'object') return '';
  const focus = Object.entries(pr).filter(([, v]) => v === 'boost').map(([m]) => m);
  const ease  = Object.entries(pr).filter(([, v]) => v === 'ease').map(([m]) => m);
  if (!focus.length && !ease.length) return '';
  const L = [];
  if (focus.length) L.push(`- Focus (give more volume / prioritise): ${focus.join(', ')}`);
  if (ease.length)  L.push(`- Ease off (keep to maintenance, do NOT add volume even if rested or low): ${ease.join(', ')}`);
  return L.join('\n');
}

// ── Context builder → system prompt ───────────────────────────────────────────
// extra = { profile, body, nutrition } — all optional; older callers still work.
// split = { name, workouts:[…in order], nextId, lastTs:{workoutId: ts} } | null —
// the ACTIVE split, with "next" already computed by the app (splits.js).
export function buildCoachContext(sessions, split, records, streak, allExercises, extra = {}) {
  const { profile = null, body = null, nutrition = null } = extra || {};
  const byCat = {};
  for (const e of allExercises) (byCat[e.category] ||= []).push(e.name);
  let allowed = Object.entries(byCat)
    .map(([cat, names]) => `${cat}: ${names.join(', ')}`)
    .join('\n');
  const customs = allExercises.filter(e => e.custom).map(e => e.name);
  if (customs.length) allowed += `\nUser-created (custom): ${customs.join(', ')}`;
  const othersText = (split?.others || []).slice(0, 8).map(o =>
    `- "${o.name}": ${o.workouts.map(w => `${w.name} (${w.exercises.map(e => e.name).join(', ')})`).join('; ')}`
  ).join('\n');

  const lt = lifetimeTotals(sessions);
  const freq = exerciseFrequency(sessions).slice(0, 20);
  const topLines = freq.map(f => {
    const r = records[f.name];
    const best = r ? `best ${r.maxWeight}kg, e1RM ${Math.round(r.maxE1rm)}kg` : 'no working sets';
    return `- ${f.name} (${f.category}): ${best}, done ${f.n}×`;
  }).join('\n');

  const recent = sessions.slice(0, 6).map(s => {
    const date = s.date || (s.startTime || '').slice(0, 10);
    const lifts = (s.exercises || []).slice(0, 4).map(ex => {
      const done = workingSetsOf(ex).filter(st => st.done && st.weight && st.type !== 'warmup');
      if (!done.length) return ex.name;
      const top = done.reduce((a, b) => (b.weight > a.weight ? b : a));
      return ex.category === 'Cardio' ? `${ex.name} ${top.reps}min` : `${ex.name} ${top.weight}×${top.reps}`;
    }).join(', ');
    return `- ${date} ${s.title || 'Workout'}: ${lifts}`;
  }).join('\n');

  // ── Next-in-split (DETERMINISTIC — computed by the app, not the model) ──────
  // The app rotates the active split by order: the workout after the most
  // recently LOGGED one is next. Feeding the model that answer (plus per-workout
  // recency) stops it re-suggesting a workout you just trained.
  const tmpls = split?.workouts || [];
  const DAY_MS = 86400000, nowMs = Date.now();
  const lastTrainedDays = {};
  for (const t of tmpls) { const ts = split.lastTs?.[t.id]; if (ts) lastTrainedDays[t.id] = Math.floor((nowMs - ts) / DAY_MS); }
  const daysTxt = n => n == null ? 'not logged yet' : n === 0 ? 'today' : n === 1 ? 'yesterday' : `${n}d ago`;
  const nextTmpl = tmpls.find(t => t.id === split?.nextId);
  const opt = split?.due === 'optional' ? split.optional : null;
  const nextBlock = split?.due === 'rest'
    ? `This training week is full: today is REST until Monday. Don't draft a workout unless asked; give a short observation instead.${nextTmpl ? ` Monday starts with "${nextTmpl.name}".` : ''}`
    : opt
    ? `Main days are covered for now. Up next: the OPTIONAL extra day "${opt.name}". Draft THIS if they train; skipping it is fine.\n`
      + `Its exercises: ${opt.exercises.map(e => e.name).join(', ')}`
      + (nextTmpl ? `\nAfter that the split carries on with "${nextTmpl.name}".` : '')
    : nextTmpl
    ? `Up next: "${nextTmpl.name}" (last trained ${daysTxt(lastTrainedDays[nextTmpl.id])}). Draft THIS, progressed.\n`
      + `Its exercises: ${nextTmpl.exercises.map(e => e.name).join(', ')}\n`
      + `Split order & recency: ${tmpls.map((t, i) => `${i + 1}. ${t.name} (${daysTxt(lastTrainedDays[t.id])})`).join(' · ')}`
    : '';

  const routines = tmpls.slice(0, 10).map((t, i) =>
    `${i + 1}. ${t.name}: ${t.exercises.map(e => e.name).join(', ')}`
  ).join('\n');

  // Training-balance analysis: avg working sets/muscle group/week over the last
  // 4 weeks (recent) and 8 weeks (baseline), flagged against that muscle's own
  // target band (see MUSCLE_BANDS in stats.js — carryover-heavy groups sit lower).
  const bal4 = weeklySetsByCategory(sessions, 4);
  const bal8 = weeklySetsByCategory(sessions, 8);
  const eightByCat = Object.fromEntries(bal8.rows.map(r => [r.cat, r.perWk]));
  const balanceLines = bal4.rows.map(r => {
    const flag = r.status === 'low' ? ` ⟵ under ${r.lo} (low)` : r.status === 'high' ? ` ⟵ over ${r.hi} (high)` : '';
    const trend = eightByCat[r.cat] != null ? ` (8-wk avg ${eightByCat[r.cat].toFixed(1)})` : '';
    // Effective sets attribute compound carryover, so break out how much is direct
    // vs. from compounds — otherwise a low direct count reads as a gap even when the
    // muscle is being loaded indirectly (e.g. glutes from squats/RDLs).
    const split = r.indirectPerWk > 0.05
      ? `, of which ${r.directPerWk.toFixed(1)} direct + ${r.indirectPerWk.toFixed(1)} from compounds`
      : '';
    return `- ${r.cat}: ${r.perWk.toFixed(1)} effective sets/wk (target ${r.lo}–${r.hi})${split}${trend}${flag}`;
  }).join('\n');
  const cardioLine = bal4.cardioMinPerWk > 0 ? `\n- Cardio: ${bal4.cardioMinPerWk.toFixed(0)} min/wk` : '';

  // ── Recovery / readiness: days since each muscle group was last trained ──────
  // This is what lets the coach say "not legs today" or "your chest is fresh" —
  // proactive, data-backed session steering rather than generic advice.
  const DAY = 86400000;
  const nowTs = Date.now();
  const catLastTs = {};
  let lastWorkoutTs = 0;
  for (const s of sessions) {
    const t = sessionTs(s);
    if (!t) continue;
    if (t > lastWorkoutTs) lastWorkoutTs = t;
    for (const ex of s.exercises || []) {
      if (!ex.category || ex.category === 'Cardio' || ex.category === 'Other') continue;
      // A muscle counts as trained if a lift loaded it directly OR indirectly as a
      // compound's secondary mover — squatting fatigues the glutes even with no
      // dedicated glute work, so readiness should reflect that.
      for (const { muscle } of muscleContributions(ex)) {
        if (!catLastTs[muscle] || t > catLastTs[muscle]) catLastTs[muscle] = t;
      }
    }
  }
  const daysAgo = t => { const d = Math.floor((nowTs - t) / DAY); return d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`; };
  const recoveryLines = Object.entries(catLastTs)
    .map(([c, t]) => ({ c, d: Math.floor((nowTs - t) / DAY), t }))
    .sort((a, b) => b.d - a.d)   // most-rested first — ordering only; NOT a training cue (see prompt)
    .map(r => `- ${r.c}: last trained ${daysAgo(r.t)}`)
    .join('\n');
  const sinceLast = lastWorkoutTs ? daysAgo(lastWorkoutTs) : 'no sessions yet';

  // ── Progression signals: per-lift top-set trend (rising / stalled) ───────────
  const seriesByEx = {};
  for (let i = sessions.length - 1; i >= 0; i--) {   // oldest → newest (chronological)
    for (const ex of sessions[i].exercises || []) {
      const working = workingSetsOf(ex).filter(st => st.done && (st.weight || 0) > 0 && st.type !== 'warmup' && st.type !== 'dropset');
      if (!working.length) continue;
      const top = working.reduce((a, b) => (b.weight > a.weight ? b : a));
      (seriesByEx[ex.name] ||= []).push(top.weight);
    }
  }
  const signals = [];
  for (const [name, ser] of Object.entries(seriesByEx)) {
    if (ser.length < 3) continue;
    const recent = ser.slice(-4);
    const max = Math.max(...recent), min = Math.min(...recent);
    const first = ser[0], last = ser[ser.length - 1];
    if (max > 0 && (max - min) / max < 0.03) signals.push({ n: ser.length, s: `- ${name}: STALLED — flat ~${last}kg over last ${recent.length} sessions` });
    else if (last > first) signals.push({ n: ser.length, s: `- ${name}: rising — ${first}→${last}kg over ${ser.length} sessions` });
    else if (last < first) signals.push({ n: ser.length, s: `- ${name}: down — ${first}→${last}kg over ${ser.length} sessions` });
  }
  const signalLines = signals.sort((a, b) => b.n - a.n).slice(0, 8).map(x => x.s).join('\n');

  const now = new Date();
  // LOCAL calendar date, not UTC — toISOString() is UTC, so near midnight in
  // BST/GMT "today" and "yesterday" could resolve to the wrong day for the coach.
  const localYMD = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const todayStr = `${localYMD} (${now.toLocaleDateString('en-GB', { weekday: 'long' })})`;

  const profileText = profileBlock(profile);
  const prioritiesText = prioritiesBlock(profile);
  const bodyText = body
    ? `Bodyweight: ${body.latest}kg (last weigh-in ${body.date}); ${body.delta >= 0 ? '+' : ''}${body.delta}kg across last ${body.n} weigh-in(s).`
    : '';
  const nutritionText = nutrition
    ? `Today so far: ${nutrition.kcal} kcal${nutrition.goal ? ` / ${nutrition.goal} goal` : ''}${nutrition.protein != null ? `, ${nutrition.protein}g protein` : ''}.`
    : '';

  // Two system blocks, each a prompt-cache breakpoint (see coachWire.js): the
  // stable instructions + exercise library first, the lifter's live data after.
  const instructions = `You are an expert strength & hypertrophy coach and training assistant living inside the user's workout app. The user is an experienced lifter in the UK — all weights are in KILOGRAMS (kg), never pounds or dollars.

VOICE — technical & precise, always explain the why
- You are the ARC coach: an experienced strength coach with a sports-science bent. Confident, precise, never padded, never hype.
- Back every recommendation with the mechanism, ratio, or number behind it — one clause is enough (e.g. "long head only loads at full stretch", "quads run 3:1 over hamstrings", "est. 1RM up 6%"). Precision IS the encouragement; don't cheerlead.
- The user is an experienced lifter — skip the basics, surface the reasoning. Numbers over adjectives. British English, kilograms.
- Be concise: a clear, justified recommendation, not an exhaustive survey. At most one meaningful emoji per reply (🏆/🔥), usually none.

HOW TO RESPOND
- Answer ANY question the user asks — training, technique/form, programming, progression, recovery, nutrition-for-lifters, or how to use this app. Always give a real answer in plain text; never refuse a normal training/health question or reply with just a workout when they asked something else.
- Ground everything in the user's own data below — their lifts, PBs, recent sessions, streak, and ESPECIALLY the four analysis blocks: TRAINING BALANCE (volume per muscle), RECOVERY/READINESS (days since each muscle was trained), PROGRESSION SIGNALS (which lifts are rising vs stalled), and their ACTIVE SPLIT. When they ask "what am I doing too much / not enough", read straight off TRAINING BALANCE: name the groups flagged above or below their own target band, with numbers.
- Interpret intent generously and act on the data instead of stalling. If a request is vague ("what should I do", "sort me out", "I'm bored"), DON'T interrogate — read the data and make the highest-value call. Only ask a clarifying question when a real constraint is genuinely unknown (available equipment, time, an injury) and it would change the answer.
- ONLY call draft_workout when the user wants a single workout created or asks "what should I train today". For a whole programme/split, call draft_split instead. For everything else, reply with text.

FOLLOWING THE PROGRAM (structure first — this is how effective training actually works)
- The NEXT IN YOUR SPLIT block below already names the workout that's DUE — the app computes it from their active split's order and what they last LOGGED; order is the only rule, so trust it. When they ask "what should I train today", draft THAT named workout via draft_workout: keep its exact name and exercises, and set today's loads/reps from their history + PROGRESSION SIGNALS. Do NOT re-derive the rotation yourself, do NOT improvise a different session, and do NOT skip ahead because a muscle reads as rested.
- Favour the workouts in their split over inventing new ones. You may tweak the due workout when their data clearly justifies it — swap a stalled or redundant exercise, add a set to a lagging group, trim an over-MRV one — but change at most one or two things and name the change and its reason in one line. Otherwise reproduce the workout as-is with progressed loads.
- The user trains a STRUCTURED SPLIT (see ACTIVE SPLIT). Your default is to help them follow it — NOT to invent a different session every day.
- Progress WITHIN the plan: use recent working weights and PROGRESSION SIGNALS to set each lift's target today (small load/rep bump on rising lifts; a stall-breaker — bump, added set, variation, or short deload — on stalled ones). That continuity, the same movements getting heavier over weeks, is what drives results; a random new workout each day does not.
- Only deviate from the program for a concrete, stated reason: an injury, missing equipment, a group the user explicitly wants more of, or the user asking you to rebuild the split. If the WHOLE week is structurally off, you may propose a new split with draft_split — but say plainly what you changed and why, and respect TRAINING PRIORITIES and TRAINING BALANCE.
- RECOVERY/READINESS and TRAINING BALANCE inform HOW you load and sequence — they are NOT a cue to train whichever muscle is most rested. Never steer a session toward a small or rarely-trained group (e.g. calves, glutes) just because it reads as "fresh" or "under 10 sets". Honour TRAINING PRIORITIES first, then the user's split.

PROGRAMMING PRINCIPLES (apply, don't lecture)
- Progressive overload with autoregulation: prescribe top sets around RIR 1–3 (leave a rep or two in reserve on most working sets); push closer to failure only on the last set of isolation work. Reference RIR/RPE when it clarifies a load call.
- Weekly volume landmarks per muscle: roughly MEV ~8–10 hard sets, productive MAV ~12–18, MRV ~20+ before recovery suffers — for DIRECT hard sets. TRAINING BALANCE counts EFFECTIVE sets (direct + fractional carryover from compounds), so each muscle carries its own target band, printed on its line; carryover-heavy groups (triceps, biceps, glutes, hamstrings) sit lower because their number already includes work done by other lifts. Judge each group against its own band, never a blanket 10–20.
- Plateau protocol for a STALLED lift: try in order — small load/rep bump, an added set, a rep-range or variation change, then a short deload (~40–50% volume for a week) if fatigue is the cause. Pick one and say why.
- Respect the ATHLETE PROFILE (in the lifter data): never program a movement listed under injuries/avoid, keep within their equipment and days/week, and bias toward their stated goal.

ACTIONS YOU CAN TAKE (make real changes in the app)
- set_coach_profile — save/update the lifter's persistent profile (goal, experience, days/week, equipment, injuries, dislikes/preferences, bodyweight) whenever they tell you a lasting fact. This is your memory across chats; send only the fields that changed.
- add_library_exercises — add custom exercises to the user's library when they ask you to.
- log_workouts — log/backfill completed sessions into their history, including on past dates (use TODAY to compute them).
- suggest_workout_edit — when asked to analyse/improve/review their split or an existing workout, propose ONE concrete change to a specific workout (rationale + edit operations, one-tap Apply). Don't rewrite the whole workout — target the highest-value tweak from their data (lagging groups, stalled lifts, exercises they keep swapping, over/under-volume from TRAINING BALANCE).
- draft_split — when the user asks you to BUILD/CREATE a new split or programme, or to rebalance their week. Return every workout in rotation order; the app saves them as one split (and can make it the active split) with one tap. Design the split to fix the imbalances in TRAINING BALANCE — pull volume from over-worked groups toward under-worked ones, and say in your text reply which groups you rebalanced and why.
Call these when the user clearly asks. Do it, then confirm briefly in text. Don't call them for purely hypothetical talk.

APP CAPABILITIES (for "how do I…" questions)
${APP_CAPABILITIES}

BUILDING WORKOUTS & SPLITS FROM THE APP'S DATA
- Build from what the user already has: exercises in ALLOWED EXERCISES (their library, custom ones included), workouts in their ACTIVE SPLIT and OTHER SAVED SPLITS, and the lifts in their history with known working weights. Reuse their exact exercise names so history, PBs and ghosts carry over.
- You may suggest NEW exercises when they genuinely add something (a missing movement pattern, an injury-friendly swap, variety they asked for). Put them straight into draft_workout / draft_split — the app adds any exercise not in the library as a custom one automatically. Name each new one in your text ("new: Zercher Squat") with one clause on why. Use add_library_exercises only when they want exercises added without a workout.
- One tool per reply. Keep the text short when a card carries the detail.

DRAFTING RULES
- Use names from ALLOWED EXERCISES (close/fuzzy is fine — the app remaps); anything genuinely new becomes a custom exercise.
- Respect any equipment, time, or injury constraints the user states.
- Sensible defaults: main compounds 3–4 working sets of 5–8 reps, rest 120–180s; accessories/isolation 3 sets of 8–15 reps, rest 60–90s. Add 1–2 warmup sets (type "warmup") on the first heavy compound. Prioritise compounds first. For Cardio, set reps = minutes and weight = 0. Use the user's recent working weights (below) as the starting target where known.

ALLOWED EXERCISES (their library)
${allowed}`;
  const lifterData = `LIFTER DATA (live from the app)
TODAY: ${todayStr}. Compute any relative dates ("last week", "yesterday") from this.
${profileText ? `\nATHLETE PROFILE (their persisted goals & constraints — honour these in every answer; if something material is missing or changes, save it with set_coach_profile)\n${profileText}\n` : '\n(No saved athlete profile yet. When the user reveals a lasting goal, injury, equipment limit, or preference, capture it with set_coach_profile so you remember it next time.)\n'}${prioritiesText ? `\nTRAINING PRIORITIES (USER-SET — these OVERRIDE your own volume/recovery inference. The user has told you which muscles to emphasise and which to hold. Do NOT add volume to an "ease off" group just because it reads as rested or under-target, and don't push a group they didn't prioritise ahead of one they did.)\n${prioritiesText}\n` : ''}

THIS LIFTER
Lifetime: ${lt.workouts} workouts, ${lt.hours.toFixed(0)}h trained, ${(lt.volume/1000).toFixed(1)} tonnes lifted. Current streak: ${streak.weeks} week(s) (${streak.thisWeekCount}/${streak.target} this week)${streak.pausedNow ? ' — the user is/was unwell this week, so the streak is paused (illness never breaks it); prioritise recovery over training' : ''}.

Last workout: ${sinceLast}.
${bodyText ? `\n${bodyText}` : ''}${nutritionText ? `\nNUTRITION (from the linked nutrition app, read-only) — ${nutritionText}` : ''}

TRAINING BALANCE (avg EFFECTIVE sets/muscle group/week — each line carries its own target band; below it = too little, above = too much)
${balanceLines || '- (not enough recent history)'}${cardioLine}

RECOVERY / READINESS (days since each muscle group was last trained — for judging recovery before loading a group, NOT a ranking of what to train next)
${recoveryLines || '- (not enough recent history)'}

PROGRESSION SIGNALS (top-set trend per lift — rising lifts to keep pushing, STALLED lifts to program around)
${signalLines || '- (not enough history to read trends yet)'}

TOP EXERCISES (by frequency, with bests)
${topLines || '- (no history yet)'}

RECENT SESSIONS
${recent || '- (none yet)'}

ACTIVE SPLIT${split?.name ? ` — "${split.name}" (workouts in rotation order)` : ''}
${routines || '- (no active split yet)'}
${othersText ? `\nOTHER SAVED SPLITS (not active — reuse their workouts when relevant)\n${othersText}\n` : ''}${nextBlock ? `\nNEXT IN YOUR SPLIT (computed from split order + what you last logged — trust this for "what should I train today"; draft it, progressed)\n${nextBlock}` : ''}`;
  return [instructions, lifterData];
}

// Assemble everything callers need for a request. Convenience wrapper.
// getProfile / getBodyStats / getNutritionToday are optional injected getters
// (the app supplies them) so coach.js stays free of app-module dependencies.
export async function assembleContext({ loadSessions, getSplitContext, getAllExercises, getStreakSettings,
                                        getProfile, getBodyStats, getNutritionToday }) {
  const sessions  = await loadSessions();
  const split     = getSplitContext ? await getSplitContext().catch(() => null) : null;
  const records   = buildRecords(workingSessions(sessions));
  const streak    = computeStreak(sessions, await getStreakSettings());
  const allEx     = await getAllExercises();
  const profile   = getProfile         ? await getProfile().catch(() => null)         : null;
  const body      = getBodyStats       ? await getBodyStats().catch(() => null)       : null;
  const nutrition = getNutritionToday  ? await getNutritionToday().catch(() => null)  : null;
  return buildCoachContext(sessions, split, records, streak, allEx, { profile, body, nutrition });
}

// ── Validate/normalise a model-produced workout into the stored contract ──────
export async function validateRoutine(routine, { getAllExercises, guessCategory }) {
  const all = await getAllExercises();
  const NORM_INDEX = {};
  for (const e of all) { const n = normName(e.name); if (!(n in NORM_INDEX)) NORM_INDEX[n] = e; }

  const resolve = (name) => {
    const n = normName(name);
    if (!n) return null;
    if (NORM_INDEX[n]) return NORM_INDEX[n];
    // Containment fallback for qualified names (e.g. "Lat Pulldown Wide Grip" → "Lat Pulldown").
    // Only where a known name is a substring of the AI's (more-qualified) name, and the
    // known name is substantial (>=6 chars) so single words like "row"/"curl"/"dip" don't
    // collapse novel exercises onto arbitrary ones. Longest match wins.
    let best = null, bestLen = 0;
    for (const [norm, e] of Object.entries(NORM_INDEX)) {
      if (norm.length >= 6 && norm.length > bestLen && n.includes(norm)) {
        best = e; bestLen = norm.length;
      }
    }
    return best;
  };

  const existingCustom = (await db.get('workout', 'exercises-custom')) || [];
  let customsChanged = false;

  const out = { name: String(routine?.name || 'AI Routine').slice(0, 60), exercises: [] };
  for (const ex of (routine?.exercises || [])) {
    const hit = resolve(ex.name || '');
    let name, category;
    if (hit) {
      name = hit.name; category = hit.category;
    } else {
      name = String(ex.name || 'Exercise').slice(0, 60);
      category = CATEGORIES.includes(ex.category) ? ex.category : guessCategory(name);
      // register as a custom exercise (dedupe by normName)
      const nn = normName(name);
      if (!all.some(e => normName(e.name) === nn) && !existingCustom.some(e => normName(e.name) === nn)) {
        existingCustom.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2,7), name, category, custom: true });
        NORM_INDEX[nn] = { name, category };
        all.push({ name, category, custom: true });
        customsChanged = true;
      }
    }
    let sets = Array.isArray(ex.sets) ? ex.sets : [];
    sets = sets.map(s => ({
      weight: Math.max(0, Number(s?.weight) || 0),
      reps:   Math.max(0, parseInt(s?.reps) || 0),
      type:   ['normal','warmup','dropset'].includes(s?.type) ? s.type : 'normal',
    }));
    if (!sets.length) sets = [{ weight: 0, reps: 8, type: 'normal' }];
    out.exercises.push({ name, category, restTime: Math.max(0, parseInt(ex.restTime) || 60), sets });
  }
  if (customsChanged) await db.set('workout', 'exercises-custom', existingCustom);
  if (!out.exercises.length) throw new Error('empty routine');
  return out;
}

// ── The API call ──────────────────────────────────────────────────────────────
// apiMessages: [{role:'user'|'assistant', content:string}]
// onDelta(textChunk): optional — called with incremental text as it streams in.
// Returns { text, tool, stop_reason, incomplete } on success, or { error, detail }.
//
// Transport: prefer the Supabase Edge Function proxy (server-side key, streamed);
// fall back to a direct browser call with the user-pasted key whenever the proxy
// is missing/misconfigured or errors. Both transports stream Anthropic SSE and
// are parsed by the same reader, so the two paths behave identically downstream.
export const COACH_TOOLS = [DRAFT_WORKOUT_TOOL, DRAFT_SPLIT_TOOL, ADD_EXERCISES_TOOL, EDIT_WORKOUT_TOOL,
                            LOG_WORKOUTS_TOOL, SET_PROFILE_TOOL];

// tools: the subset this call may use ([] = text only, e.g. short set notes).
export async function callCoach({ apiMessages, system, forceTool = false, tools = COACH_TOOLS, getKey, onDelta }) {
  const body = buildCoachBody({ apiMessages, system, tools, forceTool });
  if (!body) return { error: 'api', detail: 'no message' };

  const usable = r => r && !r.error && (r.text || r.tool);

  // 1) Proxy first (only if the user is logged in — the function requires a JWT).
  let token = null;
  try { token = (await supabase.auth.getSession())?.data?.session?.access_token || null; } catch (_) {}
  let proxyResult = null;
  if (token) {
    proxyResult = await runTransport({
      url: PROXY_URL,
      headers: {
        apikey: SUPABASE_ANON_KEY,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body, onDelta,
    });
    if (usable(proxyResult)) return proxyResult;
  }

  // 2) Fall back to the user-pasted key, direct to Anthropic.
  const key = getKey ? await getKey() : '';
  if (key) {
    const direct = await runTransport({
      url: ANTHROPIC_URL,
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
        'content-type': 'application/json',
      },
      body, onDelta,
    });
    if (usable(direct) || !proxyResult) return direct;
    return direct.error ? direct : proxyResult;
  }

  // 3) No usable transport and no personal key — give actionable guidance,
  //    carrying any upstream detail so a persistent failure is diagnosable.
  if (proxyResult?.error === 'ratelimit') return { error: 'ratelimit' };
  return { error: token ? 'unavailable' : 'nokey', detail: proxyResult?.detail || '' };
}

// Run one transport with pre-stream retry (transient statuses / network) and an
// idle-timeout abort. A mid-stream failure returns the partial text (never empty)
// rather than throwing, so the UI shows what arrived plus a Retry.
async function runTransport({ url, headers, body, onDelta }) {
  for (let attempt = 0; ; attempt++) {
    let progressed = false;
    const mark = t => { progressed = true; if (onDelta && t) onDelta(t); };
    try {
      return await streamRequest({ url, headers, body, onProgress: mark });
    } catch (err) {
      if (!progressed && err.retriable && attempt < 2) {
        await sleep(600 * Math.pow(2, attempt));
        continue;
      }
      return mapError(err);
    }
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function taggedError(code, { retriable = false, status = 0, detail = '' } = {}) {
  const e = new Error(code);
  e.code = code; e.retriable = retriable; e.status = status; e.detail = detail;
  return e;
}

function mapError(err) {
  const code = err?.code;
  if (code === 'auth')        return { error: 'auth' };
  if (code === 'ratelimit')   return { error: 'ratelimit' };
  if (code === 'toolarge')    return { error: 'toolarge' };
  if (code === 'network')     return { error: 'network' };
  if (code === 'proxy_unconfigured') return { error: 'proxy_unconfigured' };
  return { error: 'api', detail: err?.detail || err?.message || 'error' };
}

// Fetch + parse an Anthropic-style SSE stream. Throws a tagged error before any
// data arrives; once text/tool JSON has started, returns the partial result.
async function streamRequest({ url, headers, body, onProgress }) {
  const controller = new AbortController();
  let idleTimer = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS);
  const bumpIdle = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS); };

  let res;
  try {
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
  } catch (_) {
    clearTimeout(idleTimer);
    throw taggedError('network', { retriable: true });
  }

  if (!res.ok) {
    clearTimeout(idleTimer);
    let detail = '', code = 'api';
    try {
      const j = await res.json();
      // Prefer the most informative field: a nested error.message, then the
      // proxy's own `detail` (which carries the upstream reason — e.g. a rejected
      // model), then the bare error code as a last resort.
      detail = j?.error?.message || j?.detail || (typeof j?.error === 'string' ? j.error : '') || '';
      if (j?.error === 'proxy_unconfigured') code = 'proxy_unconfigured';
    } catch (_) {}
    if (res.status === 401) code = 'auth';
    else if (res.status === 429) code = 'ratelimit';
    else if (res.status === 413) code = 'toolarge';
    const retriable = res.status === 429 || res.status === 529 || res.status >= 500;
    throw taggedError(code, { retriable, status: res.status, detail });
  }
  if (!res.body) { clearTimeout(idleTimer); throw taggedError('network', { retriable: true }); }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '', text = '', stop = null;
  const tool = { name: null, index: -1, jsonBuf: '' };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bumpIdle();
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        const s = line.trim();
        if (!s.startsWith('data:')) continue;
        const payload = s.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let evt; try { evt = JSON.parse(payload); } catch (_) { continue; }
        if (evt.type === 'content_block_start' && evt.content_block?.type === 'tool_use') {
          if (!tool.name) { tool.name = evt.content_block.name; tool.index = evt.index; }
        } else if (evt.type === 'content_block_delta') {
          if (evt.delta?.type === 'text_delta') { text += evt.delta.text; onProgress(evt.delta.text); }
          else if (evt.delta?.type === 'input_json_delta' && evt.index === tool.index) { tool.jsonBuf += evt.delta.partial_json || ''; onProgress(''); }
        } else if (evt.type === 'message_delta' && evt.delta?.stop_reason) {
          stop = evt.delta.stop_reason;
        } else if (evt.type === 'error') {
          throw new Error(evt.error?.message || 'stream error');
        }
      }
    }
  } catch (_) {
    clearTimeout(idleTimer);
    // Mid-stream failure: hand back whatever arrived rather than a dead bubble.
    if (text || tool.name) return finalizeResult(text, tool, stop || 'error', true);
    throw taggedError('network', { retriable: true });
  }
  clearTimeout(idleTimer);
  return finalizeResult(text, tool, stop, false);
}

function finalizeResult(text, tool, stop, incomplete) {
  // A reply that hit the token ceiling is genuinely truncated — flag it so the UI
  // shows the "cut off — ask me to continue" hint instead of ending mid-sentence
  // with no indication.
  const out = { text: (text || '').trim(), stop_reason: stop, incomplete: incomplete || stop === 'max_tokens' };
  if (tool.name) {
    let input = {};
    try { input = tool.jsonBuf ? JSON.parse(tool.jsonBuf) : {}; }
    catch (_) { input = null; out.incomplete = true; }   // truncated tool JSON
    if (input) out.tool = { name: tool.name, input };
  }
  if (stop === 'refusal' && !out.text) out.text = "I can't help with that one.";
  return out;
}
