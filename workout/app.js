import { supabase }                     from '../shared/supabase.js';
import db, { initialSync }              from '../shared/db.js';
import { EXERCISES, CATEGORIES, CATEGORY_COLORS, muscleContributions } from './exercises.js';
import { resolveCues } from './cues.js';
import { familyOf, defaultAlias, groupByFamily, variationsOf, isParent } from './families.js';
import { setupFor } from './setups.js';
import { ROUTINE_LIBRARY } from './routineLibrary.js';
import { MY_ROUTINES } from './myRoutines.js';
import { nextWorkout, buildSplitsFromTemplates, copyExercises, sessionTs, pruneWeekPlan,
         recoverCoachSplits, projectPlan, weekStatus, REST_DAY } from './splits.js';
import { buildRecords, sessionPBs, e1RM,
         getStreakSettings, saveStreakSettings, computeStreak, computeMilestones, currentIllness } from './achievements.js';
import { asWorkingSet, workingSetsOf, workingSessions } from './workingSet.js';
import { startTapLog } from './tapLog.js';
import { weightNudge } from './weightNudge.js';
import { CARDIO_MODES, DEFAULT_ROUNDS, DEFAULT_WORK, cardioSecs, cardioMode, cardioSummary } from './cardio.js';
import { lifetimeTotals, weeklyVolumeHTML, muscleBalanceHTML,
         exerciseFrequency, progressionHTML, monthlyViewHTML, weeklySetsByCategory } from './stats.js';
import { assembleContext, callCoach, validateRoutine, normName } from './coach.js';
import { resolveRepRange, fetchAIRepRange, rangeFromSets } from './repRanges.js';
import { buildSetRows, toCSV, buildBackup, SET_COLUMNS, SKIP_KEYS } from './exportData.js';
import { makeCategoryResolver, wasLegacyGuess } from './categorize.js';
import { icon, renderIcons } from '../shared/icons.js';
import { dismissSuggestion } from '../shared/suggestions.js';
import { reveal, countUpAll, flash, sparks, quiet } from './motion.js';
import { buildYearReview, reviewYears } from './yearReview.js';
import { openYearReview, yearReviewCardHTML } from './yearReviewView.js';
// Local calendar day (YYYY-MM-DD). toISOString() is UTC, which files anything
// between midnight and 1am BST (or evenings in the Americas) under the wrong day.
const localYMD = (d = new Date()) => { const x = new Date(d); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };


// Paint any static/dynamic `<i data-lucide>` placeholders. Cheap + idempotent,
// so it's safe to call after every render that may inject new icon markup.
const refreshIcons = () => renderIcons(document);

// ── Auth guard ────────────────────────────────────────────────────────────────
// Auth lives in Arc itself now (the shared hub was retired). With no session we
// show the in-app login overlay and wait for it, instead of redirecting away.
let { data: { session }, error: sessionErr } = await supabase.auth.getSession();
const hadSessionAtImport = !!session;   // did db.js's import-time initialSync pull?
// Offline with an expired access token, getSession() can't refresh and returns
// null even though you're signed in, which used to lock you out at the gym. If a
// stored login exists and the refresh failed, run on local data: writes queue in
// db.js and sync once the network is back.
const hasStoredLogin = () => { try { return Object.keys(localStorage).some(k => /^sb-.+-auth-token$/.test(k)); } catch (_) { return false; } };
const offlineSignedIn = !session && (sessionErr || !navigator.onLine) && hasStoredLogin();
if (!session && !offlineSignedIn) session = await showAuthGate();

// db.js kicks off the cloud pull (`initialSync`) at IMPORT time, but it only
// pulls when a session already exists then. When the hub existed, auth happened
// before this app loaded, so that was always true. Now that auth lives in-app,
// a fresh sign-in via the gate means initialSync already resolved to 0 (no
// session at import) and never pulled — which would render an EMPTY history and
// look like data loss. So: reuse initialSync only if we were already signed in;
// otherwise run the pull now, post-login. Everything below awaits `restore`, so
// history is restored before the first render AND before any mirror-up to cloud.
const restore = hadSessionAtImport ? initialSync : db.sync();

// In-app email-OTP login. Resolves with the session once the user signs in.
function showAuthGate() {
  return new Promise(resolve => {
    const overlay       = document.getElementById('authOverlay');
    const authForm      = document.getElementById('authForm');
    const authCodeForm  = document.getElementById('authCodeForm');
    const authEmail     = document.getElementById('authEmail');
    const authCode      = document.getElementById('authCode');
    const authBtn       = document.getElementById('authBtn');
    const authVerifyBtn = document.getElementById('authVerifyBtn');
    const authResendBtn = document.getElementById('authResendBtn');
    let pendingEmail = '';
    overlay.classList.add('visible');
    refreshIcons();

    const { data: authSub } = supabase.auth.onAuthStateChange((_e, sess) => {
      if (!sess) return;
      authSub.subscription.unsubscribe();
      overlay.classList.remove('visible');
      resolve(sess);
    });

    authBtn.onclick = async () => {
      const email = authEmail.value.trim();
      if (!email) { authEmail.focus(); return; }
      authBtn.disabled = true; authBtn.textContent = 'Sending…';
      const { error } = await supabase.auth.signInWithOtp({ email, options: { shouldCreateUser: true } });
      authBtn.disabled = false; authBtn.textContent = 'Send code';
      if (error) { alert(error.message); return; }
      pendingEmail = email;
      authForm.style.display = 'none';
      authCodeForm.style.display = 'block';
      authCode.focus();
    };
    authVerifyBtn.onclick = async () => {
      const token = authCode.value.trim();
      if (token.length < 6) { authCode.focus(); return; }   // 6–8 digit codes
      authVerifyBtn.disabled = true; authVerifyBtn.textContent = 'Verifying…';
      const { error } = await supabase.auth.verifyOtp({ email: pendingEmail, token, type: 'email' });
      authVerifyBtn.disabled = false; authVerifyBtn.textContent = 'Verify & sign in';
      if (error) { alert(error.message); authCode.select(); return; }
      // onAuthStateChange above resolves the promise once the session lands.
    };
    authCode.addEventListener('keydown', e => { if (e.key === 'Enter') authVerifyBtn.click(); });
    authResendBtn.onclick = () => {
      authCodeForm.style.display = 'none';
      authForm.style.display = 'block';
      authCode.value = '';
      authEmail.focus();
    };
  });
}

// ── Constants & helpers ───────────────────────────────────────────────────────
const STORE = 'workout';
const uid   = () => Date.now().toString(36) + Math.random().toString(36).slice(2,7);
// Deterministic ID for CSV imports — same workout always gets same key
function stableId(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
  return 'hevy-' + Math.abs(h).toString(36);
}
// Escapes quotes too, not just <>& — names are user-typed free text and get
// interpolated into HTML attributes (data-cue="...", data-name="...") in
// several places, so an unescaped " would break out of the attribute.
const esc   = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
const fmtKg = v => String(v || 0);
const fmtTime = secs => {
  const m = Math.floor(secs / 60), s = secs % 60;
  return m + ':' + String(s).padStart(2,'0');
};
const fmtRest = secs => (secs <= 0 ? 'Off' : fmtTime(secs));   // rest timer can be disabled

// Forgiving search: case-insensitive, order-independent "all words present".
// "bench barbell" matches "Bench Press (Barbell)"; empty query matches everything.
function matchesSearch(text, q) {
  if (!q || !q.trim()) return true;
  const hay = String(text || '').toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every(tok => hay.includes(tok));
}

// ── Exercise tracking types ───────────────────────────────────────────────────
// Which fields a set records. 'time' is stored in set.duration (seconds),
// 'distance' in set.distance (km). weight/reps as before.
const LOGTYPES = {
  weighted:   { cols: ['weight', 'reps'],     head: ['kg', 'Reps'],  label: 'Weight & reps' },
  bodyweight: { cols: ['reps'],               head: ['Reps'],        label: 'Reps only (bodyweight)' },
  duration:   { cols: ['time'],               head: ['Time'],        label: 'Time / hold' },
  cardio:     { cols: ['distance', 'time'],   head: ['km', 'Time'],  label: 'Distance & time (cardio)' },
};
// User edits to the core library (via the "…" → Edit exercise sheet). Keyed by
// the built-in exercise's canonical name → { category?, logType? }. Loaded once
// at init (loadExOverrides) and kept in sync on every edit. Custom exercises are
// edited in place in `exercises-custom` instead, so they don't live here.
let exOverrides = {};
// ── Exercise identity / alias map ─────────────────────────────────────────────
// User-declared "these logged names are the same lift" merges, applied at READ
// time so nothing stored is ever rewritten (fully reversible). Store key
// `exercise-aliases` in the workout store = { rawNameLower: canonicalName }.
// `canonicalName(name)` folds any logged/variation name onto the identity the
// user picked; it's applied wherever history is grouped by name (stats map,
// exercise detail, PR timeline, frequency, progression) so a merged exercise
// reads as one continuous history. Removing an entry ("Separate") splits it back
// out. Chains are followed one hop at a time with a cycle guard.
let exAliases = {};
// Bumped on every alias change. Anything that caches a canonicalName()-derived
// result keys off it, so a merge/separate invalidates those caches immediately.
let exAliasVersion = 0;
async function loadExAliases() {
  exAliases = (await db.get(STORE, 'exercise-aliases')) || {};
  exAliasVersion++;
  return exAliases;
}
// Called once per exercise per session on every history pass (stats map, muscle
// balance, canonicalizeSessions) — a chain walk plus a Set allocation each time,
// over a name set of maybe a few hundred. Memoised per alias version; the map is
// dropped wholesale when a merge/separate bumps exAliasVersion.
let _canonCache = new Map(), _canonCacheVer = -1;
function canonicalName(name) {
  if (!name) return name;
  if (_canonCacheVer !== exAliasVersion) { _canonCache = new Map(); _canonCacheVer = exAliasVersion; }
  const hit = _canonCache.get(name);
  if (hit !== undefined) return hit;
  const out = resolveCanonicalName(name);
  _canonCache.set(name, out);
  return out;
}
function resolveCanonicalName(name) {
  let cur = name;
  const seen = new Set();
  while (true) {
    const key = cur.toLowerCase();
    if (seen.has(key)) break;                 // cycle guard
    seen.add(key);
    // The user's own choice wins; otherwise a listed duplicate name (families.js).
    // An alias to itself means "keep separate", which switches the default off.
    const own = exAliases[key];
    const next = own ?? defaultAlias(cur);
    if (!next) break;
    if (next.toLowerCase() === key) { if (!own) cur = next; break; }
    cur = next;
  }
  return cur;
}
// The distinct raw logged names that currently fold onto `canon` (excluding the
// canonical name itself), gathered from history + the stored alias map.
function aliasMembers(canon, sessions) {
  const out = new Map();                       // lowerName -> display name
  const canonLc = canon.toLowerCase();
  // History first — real, properly-cased logged names (first occurrence wins).
  for (const s of sessions || []) {
    for (const ex of s.exercises || []) {
      const k = ex.name.toLowerCase();
      if (k !== canonLc && !out.has(k) && canonicalName(ex.name) === canon) out.set(k, ex.name);
    }
  }
  // Then any merged names that have never been logged yet (fall back to the key).
  for (const [raw, target] of Object.entries(exAliases)) {
    const k = raw.toLowerCase();
    if (k !== canonLc && !out.has(k) && canonicalName(target) === canon) out.set(k, raw);
  }
  return [...out.values()];
}
// A read-only view of sessions with every exercise name replaced by its canonical
// identity (shallow clones — never written back). Feed this to name-grouping
// helpers in stats.js (progressionHTML etc.) so merged variations aggregate too.
function canonicalizeSessions(sessions) {
  return (sessions || []).map(s => ({
    ...s,
    exercises: (s.exercises || []).map(e => {
      const c = canonicalName(e.name);
      return c === e.name ? e : { ...e, name: c };
    }),
  }));
}
// Session loader yielding merged identities — fed to the AI coach so it reasons
// over the same consolidated per-lift history the user sees.
const loadSessionsCanonical = async () => canonicalizeSessions(await loadSessions());
// All-time bests are keyed by identity, so every name for one variation shares them.
const recordOf = name => sessionRecords?.[canonicalName(name)];
// Persist a merge (rawName -> canonical) or, with target=null, a "separate".
async function setExerciseAlias(rawName, canonical) {
  const key = rawName.toLowerCase();
  if (canonical && canonical.toLowerCase() !== key) exAliases[key] = canonical;
  else if (defaultAlias(rawName)) exAliases[key] = rawName;   // separated from a built-in grouping
  else delete exAliases[key];
  exAliasVersion++;
  await db.set(STORE, 'exercise-aliases', exAliases);
  db.backup();
}
// NB: bare "hang" was removed — it false-matched "Leg Raise (Hanging)" (a
// rep-based exercise) and forced it into time-tracking. "dead hang" alone
// covers the actual isometric hold.
const DURATION_NAMES = /plank|hold|wall sit|dead hang|l-sit|hollow/i;
// Movements that are inherently reps-only (bodyweight). Used to infer the type
// for exercises with none stored AND to correct a wrong 'weighted' default that
// got baked into old/imported copies (e.g. an imported "Hanging Leg Raise").
const BODYWEIGHT_NAMES = /leg raise|knee raise|toes[- ]?to[- ]?bar|hanging raise/i;
// Infer a tracking type for a built-in / legacy exercise that has none stored.
// Cardio defaults to time (matches "25min stairs/cycle"); distance+time ('cardio')
// is only used when the user explicitly picks it for a new exercise.
function exLogType(name, category) {
  if (category === 'Cardio') return 'duration';
  if (DURATION_NAMES.test(name || '')) return 'duration';
  if (BODYWEIGHT_NAMES.test(name || '')) return 'bodyweight';
  return 'weighted';
}
// A stored logType normally wins — EXCEPT for inherently reps-only movements
// (leg raises etc.), which are always bodyweight. This overrides any stale type
// baked into old/imported data — including a 'duration' left over from when a
// bare "hang" match wrongly forced "Hanging Leg Raise" into time-tracking.
const resolveLogType = ex => {
  // An explicit user edit to the library (built-in override, or a custom
  // exercise's own stored type) is authoritative everywhere — that's the whole
  // point of "Edit exercise writes to the core library".
  const ov = exOverrides[ex?.name]?.logType;
  if (ov && LOGTYPES[ov]) return ov;
  if (BODYWEIGHT_NAMES.test(ex?.name || '')) return 'bodyweight';
  const stored = ex?.logType;
  return LOGTYPES[stored] ? stored : exLogType(ex?.name, ex?.category);
};
// Always mm:ss with leading zeros (stopwatch style, e.g. 90s → "01:30", 45s → "00:45").
const fmtDuration = secs => { if (!secs) return ''; const m = Math.floor(secs/60), s = secs%60; return String(m).padStart(2,'0') + ':' + String(s).padStart(2,'0'); };
// Returns seconds. "m:ss" is always minutes:seconds. A bare number is minutes
// for cardio (you did "25" → 25 min) but seconds for holds/planks ("45" → 45s).
function parseTime(str, asMinutes = false) {
  if (str == null || str === '') return 0;
  str = String(str).trim();
  if (str.includes(':')) { const [m, s] = str.split(':'); return (parseInt(m)||0)*60 + (parseInt(s)||0); }
  const n = parseFloat(str) || 0;
  return Math.round(asMinutes ? n * 60 : n);
}
const isCardioEx = ex => ex?.category === 'Cardio' || resolveLogType(ex) === 'cardio';
// The cardio type of an exercise that is tracked by time; null for anything else.
const cardioModeOf = ex => isCardioEx(ex) && ['duration', 'cardio'].includes(resolveLogType(ex)) ? cardioMode(ex) : null;
// Live stopwatch mask for time entry: the digits fill mm:ss from the right, so
// typing "2000" → "20:00" (20 min), "230" → "02:30", "45" → "00:45". Returns the
// formatted text and the value in seconds.
function maskTime(raw) {
  const d = String(raw ?? '').replace(/\D/g, '').replace(/^0+(?=\d\d)/, '').slice(-4);
  if (!d) return { text: '', secs: 0 };
  const p = d.padStart(3, '0');           // ensure at least M + SS
  const sec = p.slice(-2), min = p.slice(0, -2);
  return { text: min.padStart(2, '0') + ':' + sec, secs: (parseInt(min, 10) || 0) * 60 + (parseInt(sec, 10) || 0) };
}
const MONTHS = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};
// Milestone emoji (from achievements.js) → Lucide icon names.
const MILESTONE_ICONS = { '🏋️': 'dumbbell', '🔥': 'flame', '⚡': 'zap' };

function parseToDate(str) {
  if (!str) return null;
  str = str.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str))
    return new Date(str + 'T12:00:00');
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(str))
    return new Date(str.replace(' ', 'T'));
  // Common tracker format: "4 Jun 2026, 17:14"
  const hm = str.match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4}),?\s+(\d{1,2}):(\d{2})/);
  if (hm) {
    const mon = MONTHS[hm[2].toLowerCase()];
    if (mon !== undefined)
      return new Date(+hm[3], mon, +hm[1], +hm[4], +hm[5]);
  }
  const d = new Date(str);
  return isNaN(d) ? null : d;
}
function extractDateStr(str) {
  const d = parseToDate(str);
  return d ? localYMD(d) : '';
}
const fmtDate = iso => {
  const d = parseToDate(iso);
  if (!d || isNaN(d)) return 'Unknown date';
  return d.toLocaleDateString('en-GB', { weekday:'short', day:'numeric', month:'short', year:'numeric' });
};

// Load all saved sessions, newest first. Single source used everywhere.
// Short-lived cache: loadSessions() reads the WHOLE workout store, filters and
// sorts — and it's called from ~20 sites, several times per render (Stats opens
// it 2–3×). A 2s memo collapses those redundant full-store scans; every local
// mutation calls invalidateSessions() for correctness, and the TTL self-heals
// any path that forgets to (e.g. a background cloud pull) within 2s.
// ── Exercise categories, resolved on read ─────────────────────────────────────
// The pre-v95 importer guessed categories by substring ("Machine" → Back via
// "chin", "Cable" → Core via "ab", no match → Back), and every session stores
// its guess. categoryOf (categorize.js) re-derives them: library first, then a
// stored value the old guesser didn't write, then the new guess, then 'Other'.
// Applied when sessions are read, so no stored session is rewritten — the same
// approach as exercise aliases.
let categoryOf = makeCategoryResolver({ exercises: EXERCISES, categories: CATEGORIES });
let _catSig = '';
async function syncCategoryResolver() {
  const exercises = await getAllExercises();
  const sig = exercises.map(e => `${e.name}|${e.category}`).join('\n') + '#' + exAliasVersion;
  if (sig === _catSig) return;
  _catSig = sig;
  categoryOf = makeCategoryResolver({ exercises, categories: CATEGORIES, canonicalName });
}
function withCategories(s) {
  let changed = false;
  const exercises = s.exercises.map(e => {
    const c = categoryOf(e.name, e.category);
    if (c === e.category) return e;
    changed = true;
    return { ...e, category: c };
  });
  return changed ? { ...s, exercises } : s;
}
function guessCategory(name) { return categoryOf(name, null); }

let _sessCache = null;
function invalidateSessions() { _sessCache = null; }
async function loadSessions() {
  if (_sessCache && Date.now() - _sessCache.t < 2000) return _sessCache.data.slice();
  const [all] = await Promise.all([db.getAll(STORE), syncCategoryResolver()]);
  const data = all
    .filter(r => r.key.startsWith('session-') && r.value?.exercises)
    .map(r => ({ v: r.value, ts: parseToDate(r.value.date || r.value.startTime || '')?.getTime() || 0 }))
    .sort((a, b) => b.ts - a.ts)   // decorate-sort: parse each date once, not per comparison
    .map(x => withCategories(x.v));
  _sessCache = { t: Date.now(), data };
  return data.slice();   // callers get their own array; the cache copy stays canonical
}

// ── Bodyweight tracking (syncs + backs up via the shared 'workout' store) ─────
const CALORIE_APP_URL = 'https://joejohnston72-dev.github.io/calorieAI/';
const toNum = x => (typeof x === 'number' && isFinite(x)) ? x
  : (x != null && x !== '' && !isNaN(+x)) ? +x : null;

async function getBodyLog() {
  const log = (await db.get(STORE, 'bodyweight-log')) || [];
  return log.filter(e => e && e.date && e.kg > 0).sort((a, b) => a.date.localeCompare(b.date));
}
async function logBodyweight(kg, date) {
  const log = (await db.get(STORE, 'bodyweight-log')) || [];
  const d = date || localYMD();
  const i = log.findIndex(e => e.date === d);
  if (i >= 0) log[i] = { date: d, kg }; else log.push({ date: d, kg });
  await db.set(STORE, 'bodyweight-log', log);
  db.backup();
}
// Latest weight + change across the log window (first → last), plus the series.
function bodyStats(log) {
  if (!log || !log.length) return null;
  const latest = log[log.length - 1], first = log[0];
  return {
    latest: latest.kg, date: latest.date,
    delta: +(latest.kg - first.kg).toFixed(1),
    points: log.map(e => e.kg), n: log.length,
  };
}

// Nutrition snapshot — best-effort read of the shared 'calories' store that the
// separate ARC Fuel app (repo calorieAI) writes to the same Supabase project (both apps sync
// every store). Its schema is owned by that app, so we probe defensively and
// fall back to a link-out when nothing is found. Returns {kcal,goal,protein}|null.
async function getNutritionToday() {
  try {
    const today = localYMD();
    const rows = await db.getAll('calories');
    for (const { key, value } of rows) {
      if (!String(key).includes(today)) continue;
      const v = value && typeof value === 'object' ? value : null;
      if (!v) continue;
      const kcal = toNum(v.kcal ?? v.calories ?? v.total ?? v.totalCalories ?? v.energy);
      if (kcal == null) continue;
      return {
        kcal: Math.round(kcal),
        goal: toNum(v.goal ?? v.target ?? v.kcalGoal ?? v.calorieGoal ?? v.dailyGoal),
        protein: toNum(v.protein ?? v.proteinG ?? v.protein_g),
      };
    }
  } catch (_) {}
  return null;
}

// ── Personal-record timeline (flattened from saved session.pbs, newest first) ──
function collectPRs(sessions, limit = 40) {
  const out = [];
  for (const s of sessions) {
    const ts = parseToDate(s.date || s.startTime || '')?.getTime() || 0;
    for (const pb of (s.pbs || [])) {
      if (!pb?.exercise) continue;
      out.push({ exercise: canonicalName(pb.exercise), type: pb.type || '', label: pb.label || '', ts,
                 date: s.date || (s.startTime || '').slice(0, 10) });
    }
  }
  return out.sort((a, b) => b.ts - a.ts).slice(0, limit);
}

// ── Weekly plan helpers ────────────────────────────────────────────────────────
function mondayOf(d) {
  const x = new Date(d); x.setHours(12, 0, 0, 0);
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
}
const ymd = d => localYMD(new Date(d));
async function getWeekPlanMap() { return (await db.get(STORE, 'week-plan')) || {}; }
async function setPlanDay(date, tid) {
  const map = await getWeekPlanMap();
  if (tid) map[date] = tid; else delete map[date];
  await db.set(STORE, 'week-plan', map);
  db.backup();
}
// Forget plan days assigned to workouts that were just deleted. Call it from
// every path that DESTROYS a workout — not from "Move to another split", which
// keeps the id precisely so the plan day follows the workout.
async function forgetPlannedWorkouts(ids) {
  if (!ids?.length) return;
  const { map, changed } = pruneWeekPlan(await getWeekPlanMap(), ids);
  if (!changed) return;
  await db.set(STORE, 'week-plan', map);
  db.backup();
}

// ── Bodyweight log modal ───────────────────────────────────────────────────────
function openBodyweightModal(date) {
  const iEl = document.getElementById('bwInput');
  document.getElementById('bwDate').value = date || localYMD();
  iEl.value = '';
  getBodyLog().then(log => { const last = log[log.length - 1]; iEl.placeholder = last ? `Last: ${last.kg} kg` : 'e.g. 82.4'; });
  document.getElementById('bodyweightModal').classList.add('open');
  syncScrollLock();
  setTimeout(() => iEl.focus(), 60);
}
function closeBodyweightModal() {
  document.getElementById('bodyweightModal').classList.remove('open');
  syncScrollLock();
}
document.getElementById('bwCancel').onclick = closeBodyweightModal;
document.getElementById('bodyweightModal').addEventListener('click', e => {
  if (e.target === document.getElementById('bodyweightModal')) closeBodyweightModal();
});
document.getElementById('bwSave').onclick = async () => {
  const kg = parseFloat(document.getElementById('bwInput').value);
  const date = document.getElementById('bwDate').value || localYMD();
  if (!kg || kg <= 0) { closeBodyweightModal(); return; }
  await logBodyweight(+kg.toFixed(1), date);
  closeBodyweightModal();
  if (activeTab === 'Dashboard') renderDashboard();
  if (activeTab === 'Stats') renderStats();
};

// ── Screen wake lock ──────────────────────────────────────────────────────────
let wakeLock = null;
async function acquireWakeLock() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch(_) {}
}
function releaseWakeLock() { wakeLock?.release(); wakeLock = null; }

// ── Active session state ──────────────────────────────────────────────────────
let activeSession   = null;   // { id, title, startTime, exercises: [...], pbs: [...] }
let sessionStartMs  = 0;      // duration derives from this — no on-screen countup (deliberately
                              // not displayed: a running total invites "how long left" anxiety
                              // instead of focus on the workout itself). Still recorded for stats.
let sessionRecords  = {};     // per-exercise all-time bests, for PB detection + typo guard
let routineMode     = false;  // true = the editor is building/editing a WORKOUT, not logging a session
let workoutEditTarget = null; // routineMode only: { splitId, workoutId|null } — null workoutId = new workout

const sessionSecsNow = () => Math.max(0, Math.floor((Date.now() - sessionStartMs) / 1000));
let backfillDate = null;   // when set, the in-progress workout saves to this past date (calendar backfill)

// ── Rest timer state (timestamp-based — survives backgrounding) ───────────────
let restTimer      = null;
let restEndsAt     = null;   // epoch ms
let restTotalSecs  = 0;      // for the progress fill
let restFiredChime = false;

// ── Targeted (focus) view — one exercise per screen with scroll-snap ──────────
// This is a pure CSS *view mode* over the SAME active-workout DOM (#awBody), not
// a separate overlay. Toggling `focus-view` on #activeWorkout restyles each
// .ex-block to fill the screen and snap, so every standard-view feature (notes,
// the … menu, cues, rest control, set-type cycling, PBs) works identically —
// there's only ever one DOM and one set of handlers to keep in parity.
let focusView = false;
let focusClockTimer = null;

// ── In-progress autosave ──────────────────────────────────────────────────────
let saveTimer = null;
let lastActivityMs = 0;   // last real edit — the hide-flush must not count as activity
function saveSoon() {
  lastActivityMs = Date.now();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveActiveSession, 1000);
}
function saveActiveSession() {
  clearTimeout(saveTimer);
  if (!activeSession) return;
  db.set(STORE, 'active-session', {
    session: activeSession,
    routineMode,
    workoutEditTarget,
    title: document.getElementById('awTitle').value,
    savedAt: Date.now(),
    lastActiveAt: lastActivityMs || Date.now(),
  });
}
async function clearActiveSessionStore() {
  await db.set(STORE, 'active-session', null);
  await db.set(STORE, 'active-rest', null);
}

// ── Tab switching ─────────────────────────────────────────────────────────────
let activeTab = 'Dashboard';
document.querySelectorAll('.tab').forEach(btn => {
  btn.onclick = () => {
    activeTab = btn.dataset.tab;
    if (typeof syncHeaderHeight === 'function') syncHeaderHeight();   // keep Coach flush below the header
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
    document.getElementById('sec' + activeTab).classList.add('active');
    document.getElementById('miniBar').classList.toggle('visible', !!activeSession);
    const tab = activeTab;
    let done;
    if (tab === 'Dashboard') { done = renderDashboard(); }
    if (tab === 'Plan')      { done = renderPlan();      }
    if (tab === 'Library')   { done = renderLibrary();   }
    if (tab === 'Stats')     { done = Promise.all([renderStats(), renderHistory()]); }
    if (tab === 'Coach')     { done = renderCoach();     }
    Promise.resolve(done).then(() => { if (activeTab === tab) animateTab(tab); }).catch(() => {});
  };
});

// Entrance motion for a tab's freshly rendered content (motion.js / motion.css).
const TAB_MOTION = {
  Dashboard: { items: '#dashTop > *, #dashTop .snap-tile, #dashCoach > *, .dash-last-head, #recentList > *', nums: '.snap-val' },
  Plan:      { items: '#planBody > *, #planBody .day-list > *' },
  Stats:     { items: '#statsBody > *, #statsBody .stat-box, #historyList > *', nums: '.stat-val' },
  Coach:     { items: '.coach-head, .coach-chip' },
  Library:   { items: '#libRoutines > *, #libExPane .lib-group-head' },
};
function animateTab(tab) {
  const m = TAB_MOTION[tab], sec = document.getElementById('sec' + tab);
  if (!m || !sec) return;
  reveal(sec, m.items, { max: 14 });
  if (m.nums) countUpAll(sec, m.nums);
}

// ── Workout start / open ──────────────────────────────────────────────────────
document.getElementById('startEmptyBtn').onclick = () => { closeRoutineChooser(); startEmptyWorkout(); };
document.getElementById('chooserEditSplit').onclick = async () => {
  closeRoutineChooser();
  const id = await getActiveSplitId();
  if (id) openSplitEditor(id);
};
document.getElementById('chooserAllSplits').onclick = () => {
  closeRoutineChooser();
  document.querySelector('.tab[data-tab="Library"]').click();
};
document.getElementById('dashAllHistory').onclick = () => document.querySelector('.tab[data-tab="Stats"]').click();

// Ghost targets: what the inputs *suggest* (placeholder), never pre-filled values.
// Normally last time's numbers win over the template's; a coach-drafted workout
// prescribes today's numbers, so there the template wins (preferTemplate).
function ghostsFor(prevSets, templateSet, si, preferTemplate = false) {
  const prev = prevSets?.[si] ?? prevSets?.at(-1) ?? null;
  return preferTemplate ? {
    tW: templateSet?.weight || prev?.weight || null,
    tR: templateSet?.reps   || prev?.reps   || null,
  } : {
    tW: prev?.weight || templateSet?.weight || null,
    tR: prev?.reps   || templateSet?.reps   || null,
  };
}

// Ghosts for the second line of a warm-up / drop-set row (weight2/reps2): the
// plan's own value, else last time's matching row of the same type.
function ghosts2For(prevSets, tpl, si, type, preferTemplate = false) {
  const p = prevSets?.[si];
  const prev = p?.type === type ? p : null;
  const pick = (a, b) => (preferTemplate ? a || b : b || a) || null;
  return { tW2: pick(tpl?.weight2, prev?.weight2), tR2: pick(tpl?.reps2, prev?.reps2) };
}

function freshSet(tpl, prevSets, si, preferTemplate = false) {
  const { tW, tR } = ghostsFor(prevSets, tpl, si, preferTemplate);
  const tD = tpl?.duration || prevSets?.[si]?.duration || null;   // timed work follows the plan first
  const type = tpl?.type === 'warmup' || tpl?.type === 'dropset' ? tpl.type : 'normal';
  return {
    id: uid(),
    type,
    weight: 0, reps: 0, done: false,
    touched: { weight: false, reps: false },
    tW, tR, ...(tD ? { tD } : {}),
    // Planned reps drive the weight pointer's band. Only a coach draft prescribes
    // today's reps; a split template's reps are just numbers saved from an old
    // session, so they must not shrink the band (8–12 lift, old 6s → 8 reps = ▲).
    pR: preferTemplate ? (parseInt(tpl?.reps) || null) : null,
    ...(type !== 'normal' ? ghosts2For(prevSets, tpl, si, type, preferTemplate) : {}),
  };
}

// Everything about a cardio exercise that depends on its type. The plan sets the
// rounds and times; "last time" only looks at sessions of the same type, so a
// 30-minute climb never fills in an interval session. plan = { sets, restTime }.
function cardioFields(past, name, mode, plan = null) {
  const prev = prevPerfFrom(past, name, mode);
  let sets = plan?.sets?.length ? plan.sets.map(s => ({ ...s, duration: cardioSecs(s) || s.tD })) : null;
  if (!sets && mode === 'intervals')
    sets = prev ? prev.sets.map(s => ({ duration: cardioSecs(s) })) : Array.from({ length: DEFAULT_ROUNDS }, () => ({ duration: DEFAULT_WORK }));
  if (!sets) sets = [{}];
  return {
    cardioMode: mode,
    restTime: plan?.restTime ?? prev?.restTime ?? 60,
    carriedNote: prev ? [cardioSummary(prev.sets, fmtDuration), prev.notes].filter(Boolean).join(', ') : '',
    prevPerf: null,
    prevSets: prev?.sets || null,
    sets: sets.map((s, i) => ({ ...freshSet({ ...s, reps: 0 }, prev?.sets || null, i), distance: 0 })),
  };
}

// Switch between intervals and steady. Finished sets stay; the other type's plan
// is kept on the exercise, so switching back restores it.
async function setCardioMode(ei, mode) {
  const ex = activeSession?.exercises[ei];
  const cur = ex && cardioModeOf(ex);
  if (!cur || cur === mode) return;
  const past = await loadSessions();
  if (activeSession?.exercises[ei] !== ex) return;
  if (ivl?.exId === ex.id) skipRest();
  const plans = { ...ex.cardioPlans, [cur]: { restTime: ex.restTime, setup: ex.setup, sets: ex.sets.map(s => ({ duration: s.duration || s.tD || 0 })) } };
  const plan = plans[mode];
  const f = cardioFields(past, ex.name, mode, plan);
  const done = ex.sets.filter(s => s.done);
  if (routineMode) f.sets = f.sets.map(s => ({ ...s, duration: s.tD || 0 }));
  Object.assign(ex, f, { cardioPlans: plans, setup: plan?.setup || '', sets: [...done, ...f.sets.slice(done.length)] });
  renderActiveSession();
  saveSoon();
}

// Hard time of the rounds still to do.
const workSecs = ex => { const s = ex.sets.find(x => !x.done) || ex.sets.at(-1); return s?.duration || s?.tD || DEFAULT_WORK; };
function stepWork(ei, delta) {
  const ex = activeSession?.exercises[ei];
  if (!ex) return;
  const secs = Math.max(15, workSecs(ex) + delta);
  for (const s of ex.sets) {
    if (s.done) continue;
    s.tD = secs;
    if (routineMode || s.duration) s.duration = secs;
    const i = awBody.querySelector(`.set-time[data-set-id="${s.id}"]`);
    if (i) { i.placeholder = fmtDuration(secs); if (s.duration) i.value = fmtDuration(secs); }
  }
  const v = document.getElementById('workval-' + ei);
  if (v) v.textContent = fmtTime(secs);
  syncIntervalButtons();
  saveSoon();
}

async function startEmptyWorkout(prefill = null, backfill = null) {
  routineMode = false;
  workoutEditTarget = null;
  backfillDate = backfill;
  autoNotedEx.clear();   // fresh coach-note tracking per workout
  document.getElementById('awFinishBtn').textContent = backfill ? 'Save' : 'Finish';
  document.getElementById('awTitle').placeholder = backfill ? `Workout on ${fmtDate(backfill)}…` : 'Workout name…';

  // One history load powers previous-performance ghosts AND PB records.
  const past = await loadSessions();
  sessionRecords = buildRecords(workingSessions(canonicalizeSessions(past)));

  const allEx = await getAllExercises();
  // Started from a coach draft: the coach's reps/loads are this session's targets,
  // not the standard rep range or last time's numbers. Session-only — the split
  // workout and the library keep their own ranges.
  const coach = !!prefill?.coachTargets;
  const exercises = (prefill?.exercises || []).map(e => {
    const prev = prevPerfFrom(past, e.name);
    const def = allEx.find(x => x.name === e.name);
    // resolveLogType corrects a stale 'weighted' on inherently-bodyweight moves
    // (leg raises etc.) so they're reps-only from the start, not just at render.
    const logType = resolveLogType({ name: e.name, category: e.category,
      logType: e.logType || prev?.logType || def?.logType || exLogType(e.name, e.category) });
    const coachRange = coach && logType !== 'duration' && logType !== 'cardio' ? rangeFromSets(e.sets) : null;
    const mode = cardioModeOf({ ...e, logType });
    if (mode) return {
      id: uid(), name: e.name, category: e.category, logType, notes: '', repRange: null,
      ...(e.setup ? { setup: e.setup } : {}),
      ...(e.supersetId ? { supersetId: e.supersetId } : {}),
      ...cardioFields(past, e.name, mode, { ...e, restTime: e.restTime ?? prev?.restTime }),
    };
    return {
      id: uid(), name: e.name, category: e.category, logType,
      restTime: e.restTime ?? prev?.restTime ?? 60,
      notes: '', carriedNote: prev?.notes || '',   // last session's note — shown once, then auto-cleared on save
      repRange: coachRange || e.repRange || def?.repRange || null,
      ...(coachRange ? { repSource: 'coach' } : {}),
      prevPerf: prev ? prev.sets.slice(0,3).map(s => `${fmtKg(s.weight)}×${s.reps}`).join(', ') : null,
      prevSets: prev?.sets || null,
      ...(e.setup ? { setup: e.setup } : {}),
      ...(e.supersetId ? { supersetId: e.supersetId } : {}),
      sets: (e.sets?.length ? e.sets : [{}]).map((tpl, si) => freshSet(tpl, prev?.sets || null, si, coach)),
    };
  });

  activeSession = {
    id: uid(),
    title: prefill?.title || prefill?.name || '',
    startTime: new Date().toISOString(),
    exercises,
    pbs: [],
    // Started from a split workout → the saved session records it, which is what
    // moves "next workout" along the split.
    ...(prefill?.workoutId && prefill?.splitId ? { splitId: prefill.splitId, workoutId: prefill.workoutId } : {}),
  };
  sessionStartMs = Date.now();
  lastActivityMs = Date.now();
  ensureExercisesInRepo(exercises);   // catalogue anything a started routine references
  acquireWakeLock();
  openActiveWorkout();
  renderActiveSession();
  saveSoon();
}

// Build or edit a WORKOUT — reuses the session editor, but Save stores the
// workout into a split instead of logging a session. target = { splitId,
// workoutId } edits that workout in place; workoutId null adds a new one.
function startNewRoutine(prefill = null, target = null) {
  routineMode = true;
  workoutEditTarget = target;
  activeSession = {
    id: uid(),
    title: prefill?.name || '',
    startTime: new Date().toISOString(),
    exercises: (prefill?.exercises || []).map(e => ({
      ...e, id: uid(),
      ...(cardioModeOf(e) ? { cardioMode: cardioModeOf(e) } : {}),
      sets: (e.sets || [{}]).map(s => ({ ...s, ...(cardioModeOf(e) ? { duration: cardioSecs(s), reps: 0 } : {}), id: uid(), done: false, touched: { weight:false, reps:false } })),
    })),
    pbs: [],
  };
  document.getElementById('awFinishBtn').textContent = 'Save';
  openActiveWorkout();
  document.getElementById('awTitle').placeholder = 'Workout name…';
  renderActiveSession();
}

function openActiveWorkout() {
  document.getElementById('miniBar').classList.remove('visible');
  document.getElementById('activeWorkout').classList.add('visible');
  document.getElementById('awTitle').value = activeSession?.title || '';
  syncScrollLock();   // pin the page so an overscroll can't lift the overlay
  fitActiveWorkout();
  // Restore the targeted view if it was on when the app was last backgrounded.
  try {
    if (localStorage.getItem('arc-focus-view') && activeSession?.exercises?.length) setFocusView(true);
    else setFocusView(false, { persist: false });
  } catch (_) {}
}

// Minimise the live workout without ending it: hide the overlay(s), reveal the
// app behind it + the mini bar, so the user can browse tabs and edit routines
// mid-workout. The session, sets and focus state are all preserved — tapping the
// mini bar (openActiveWorkout) brings it straight back.
function minimizeActiveWorkout() {
  if (!activeSession) return;
  stopFocusClock();
  document.getElementById('activeWorkout').classList.remove('visible');
  document.getElementById('miniBar').classList.add('visible');
  syncScrollLock();   // overlay closed → release the body scroll lock
}
document.getElementById('awBackBtn').onclick = minimizeActiveWorkout;

// Tear the targeted view down whenever a workout ends (save/discard).
function closeFocusMode() {
  setFocusView(false, { persist: false });
}

// ── iOS-reliable scroll lock ─────────────────────────────────────────────────
// The battle-tested fix (position:fixed + scroll save/restore): pin the body at
// its current offset so there is NO scrollable root to rubber-band — which is
// what let a swipe at the bottom of the workout drag the fixed overlay up and
// reveal the dashboard beneath. `overflow:hidden` alone does NOT stop iOS from
// touch-scrolling the root; and a naive position:fixed toggle jumps the scroll
// and janks momentum on close, so we store the exact offset and restore it.
//
// It's driven CENTRALLY: the lock is on whenever *any* full-screen overlay or
// modal is open, recomputed from the DOM by syncScrollLock(). A MutationObserver
// on class changes keeps it in sync through every open/close path, so this can't
// drift out of balance and future overlays are covered for free. Dynamically
// created modals (which set their class at creation, not via a toggle) call
// syncScrollLock() explicitly.
let lockedScrollY = 0;
function lockBodyScroll() {
  if (document.body.classList.contains('scroll-locked')) return;
  lockedScrollY = window.scrollY || window.pageYOffset || 0;
  document.body.style.top = `-${lockedScrollY}px`;
  document.body.classList.add('scroll-locked');
}
function unlockBodyScroll() {
  if (!document.body.classList.contains('scroll-locked')) return;
  document.body.classList.remove('scroll-locked');
  document.body.style.top = '';
  window.scrollTo(0, lockedScrollY);
}
const OVERLAY_OPEN_SELECTOR =
  '#activeWorkout.visible, #exercisePicker.visible, #routineLibrary.visible, ' +
  '#libraryDetail.visible, #splitEditor.visible, #historyDetail.visible, #exerciseDetail.visible, #workoutSummary.visible, #yearReview.visible, .modal-backdrop.open';
function syncScrollLock() {
  if (document.querySelector(OVERLAY_OPEN_SELECTOR)) lockBodyScroll();
  else unlockBodyScroll();
}
let scrollSyncRaf = 0;
new MutationObserver(() => {
  cancelAnimationFrame(scrollSyncRaf);
  scrollSyncRaf = requestAnimationFrame(syncScrollLock);
}).observe(document.documentElement, { attributes: true, attributeFilter: ['class'], subtree: true });

// Keyboard handling. The overlay ALWAYS stays full-screen (inset:0) — a shrunk
// overlay was the whole bug: any strip it didn't cover let the dashboard behind
// leak through under the keyboard. Instead we only pad the overlay's bottom by
// the keyboard's height, which lifts the footer/rest-bar above the keyboard while
// the overlay's own solid background fills that padded strip. Because the overlay
// never gets smaller than the screen, nothing behind it can ever show.
//
// It's also idempotent + rAF-batched: visualViewport fires 'scroll' on every
// momentum frame, and re-writing layout each time was a big source of the
// jitter. We recompute at most once per frame and skip the write when unchanged.
const KB_MAX = 0.7;
let lastKb = -1, fitRaf = 0;
function fitActiveWorkout() {
  cancelAnimationFrame(fitRaf);
  fitRaf = requestAnimationFrame(() => {
    const aw = document.getElementById('activeWorkout');
    if (!aw.classList.contains('visible')) return;
    const vv = window.visualViewport;
    if (!vv) return;
    // iOS pans the whole page up to show a focused set input. That drags this
    // fixed overlay with it: the header slides off the top and WebKit draws the
    // caret a row away from the field actually being typed in. Undo the pan and
    // scroll the input into view inside #awBody instead (padded above the keyboard).
    const focused = document.activeElement;
    const inAw = focused && aw.contains(focused) && /^(INPUT|TEXTAREA)$/.test(focused.tagName);
    if (inAw && vv.offsetTop > 0) { window.scrollTo(0, 0); fitActiveWorkout(); return; }
    // Height of the keyboard = layout viewport minus the still-visible strip.
    // Returning from the background, iOS can report a bogus tiny viewport and never
    // send a corrected 'resize'. Trusting it padded most of the screen and blanked
    // the workout. So: no focused field = no keyboard, and nothing taller than
    // KB_MAX of the screen is a keyboard.
    const kb = inAw ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
    const applied = kb > 80 && kb <= window.innerHeight * KB_MAX ? kb : 0;   // >80: ignore the input accessory bar
    aw.classList.toggle('kb-open', !!applied);   // CSS hides Add Exercise to free up rows
    if (applied !== lastKb) {           // no change → no reflow, no jitter
      lastKb = applied;
      aw.style.paddingBottom = applied ? applied + 'px' : '';
    }
    if (inAw && applied) keepInputVisible(focused);
  });
}
function keepInputVisible(el) {
  if (!awBody.contains(el)) return;
  const body = awBody.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (r.bottom > body.bottom - 8) awBody.scrollTop += r.bottom - body.bottom + 24;
  else if (r.top < body.top + 8) awBody.scrollTop -= body.top - r.top + 24;
}
document.getElementById('activeWorkout').addEventListener('focusin', () => fitActiveWorkout());
document.getElementById('activeWorkout').addEventListener('focusout', () => fitActiveWorkout());
// Back from the background: re-measure now and again as iOS settles, since it may
// not fire another viewport event once the real size is known.
function refitAfterResume() {
  if (document.visibilityState !== 'visible') {
    // Leaving with the keyboard up is what strands the viewport offset: close it first.
    // Any field over a locked page counts (picker search, plate calculator, setup…).
    const a = document.activeElement;
    if (isTextField(a) && document.body.classList.contains('scroll-locked')) a.blur();
    return;
  }
  [0, 150, 500, 1200].forEach(ms => setTimeout(fitActiveWorkout, ms));
  [150, 1200].forEach(ms => setTimeout(realignPage, ms));
}
document.addEventListener('visibilitychange', refitAfterResume);
window.addEventListener('pageshow', refitAfterResume);
// Control Centre, a banner or Siri takes focus without ever hiding the page.
window.addEventListener('focus', refitAfterResume);
function unfitActiveWorkout() {
  cancelAnimationFrame(fitRaf);
  const aw = document.getElementById('activeWorkout');
  aw.style.paddingBottom = '';
  aw.classList.remove('kb-open');
  lastKb = -1;
  syncScrollLock();
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', fitActiveWorkout);
  window.visualViewport.addEventListener('scroll', fitActiveWorkout);
}

// iOS viewport bugs (WebKit 297779, 254861): after the keyboard closes, or on
// return from another app, WebKit can keep a stale page offset. Fixed layers then
// sit shifted, or draw in the right place while taps land where they used to be.
// A 1px scroll round-trip makes it recompute. With the scroll lock on, the page has
// nothing to scroll and the round-trip would do nothing, so make 2px of room for it
// (invisible: everything on screen is fixed). Skipped while a text field is focused.
const isTextField = el => !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
let realigning = false;
function realignPage() {
  if (realigning || isTextField(document.activeElement)) return;
  const locked = () => document.body.classList.contains('scroll-locked');
  if (!locked()) { window.scrollBy(0, 1); window.scrollBy(0, -1); return; }
  realigning = true;
  const root = document.documentElement;
  root.style.minHeight = 'calc(100% + 2px)';
  window.scrollTo(0, 1);
  // Two frames, so WebKit commits the first scroll instead of merging the pair.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (locked()) window.scrollTo(0, 0);   // unlocked meanwhile → its own restore wins
    root.style.minHeight = '';
    realigning = false;
  }));
}
document.addEventListener('focusout', () => setTimeout(realignPage, 300));
// Also watch the keyboard itself: re-rendering a row removes its focused input, and
// WebKit then closes the keyboard without a focusout.
let kbWasOpen = false;
window.visualViewport?.addEventListener('resize', () => {
  const open = window.innerHeight - window.visualViewport.height > 80;
  if (kbWasOpen && !open) [100, 500].forEach(ms => setTimeout(realignPage, ms));
  kbWasOpen = open;
});
// A locked page belongs at 0. If iOS moves it anyway (either direction, at any time),
// put it back rather than wait for the next resume.
let lastDriftFix = 0;
function fixDrift() {
  const vv = window.visualViewport;
  if (realigning || !document.body.classList.contains('scroll-locked')) return;
  if (vv && Math.abs(vv.scale - 1) > 0.01) return;
  if (!Math.round(window.scrollY) && !Math.round(vv?.offsetTop || 0)) return;
  if (isTextField(document.activeElement) || Date.now() - lastDriftFix < 1000) return;
  lastDriftFix = Date.now();
  logTap('drift');
  realignPage();
}
window.addEventListener('scroll', fixDrift, { passive: true });
window.visualViewport?.addEventListener('scroll', fixDrift);
window.visualViewport?.addEventListener('resize', fixDrift);
const logTap = startTapLog({
  version: 'arc-v123',
  load: () => db.get(STORE, 'tap-log'),
  save: rows => db.set(STORE, 'tap-log', rows),
});

// Coach keyboard fit. #secCoach is a fixed column pinned above the tab bar, but on
// iOS the keyboard only shrinks the VISUAL viewport — the composer ended up under
// the keyboard and the page panned, clipping the header. While the keyboard is up
// we size the column to the visible strip (--vv-top/--vv-h) and hide the tab bar,
// so the composer sits flush on the keyboard and the thread keeps its last message.
let lastCoachKb = -1, coachFitRaf = 0;
function fitCoach() {
  cancelAnimationFrame(coachFitRaf);
  coachFitRaf = requestAnimationFrame(() => {
    const vv = window.visualViewport;
    const sec = document.getElementById('secCoach');
    // Only while the Coach tab is what's on screen — not under an open workout.
    const onCoach = sec.classList.contains('active')
      && !document.getElementById('activeWorkout').classList.contains('visible');
    const kb = vv && onCoach
      ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
    const open = kb > 80;
    const root = document.documentElement;
    if (open) {
      root.style.setProperty('--vv-top', Math.round(vv.offsetTop) + 'px');
      root.style.setProperty('--vv-h', Math.round(vv.height) + 'px');
    }
    if ((open ? 1 : 0) === lastCoachKb) return;
    lastCoachKb = open ? 1 : 0;
    document.body.classList.toggle('coach-kb', open);
    if (open) { const th = document.getElementById('coachThread'); th.scrollTop = th.scrollHeight; }
  });
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', fitCoach);
  window.visualViewport.addEventListener('scroll', fitCoach);
}

// ── Restore an in-progress workout after a kill/reload ────────────────────────
// A workout left open this long with no edits is treated as finished and saved
// to history automatically — forgetting to tap Finish must never lose it.
const AUTO_FINISH_MIN = 180;
const hasDoneSets = sess => (sess?.exercises || []).some(e => (e.sets || []).some(st => st.done));

async function restoreSavedSession(saved) {
  routineMode = !!saved.routineMode;
  workoutEditTarget = routineMode ? (saved.workoutEditTarget || null) : null;
  activeSession = saved.session;
  activeSession.pbs ||= [];
  sessionStartMs = Date.parse(activeSession.startTime) || (Date.now() - 60000);
  lastActivityMs = saved.lastActiveAt || saved.savedAt || Date.now();
  const past = await loadSessions();
  sessionRecords = buildRecords(workingSessions(canonicalizeSessions(past)), activeSession.id);
  document.getElementById('awFinishBtn').textContent = routineMode ? 'Save' : 'Finish';
  document.getElementById('awTitle').value = saved.title || activeSession.title || '';
}

function showInfoToast(text) {
  const el = document.getElementById('pbToast');
  el.innerHTML = `<span style="color:var(--green);display:inline-flex;vertical-align:-0.2em;margin-right:4px">${icon('circle-check', { size: 18 })}</span>${esc(text)}`;
  el.classList.add('visible');
  clearTimeout(pbToastTimer);
  pbToastTimer = setTimeout(() => el.classList.remove('visible'), 5000);
}

// Save the in-memory workout as finished, ending at its last activity.
async function autoFinishActive() {
  const title = document.getElementById('awTitle').value.trim() || activeSession.title || 'Workout';
  refreshAllPBs();
  await saveWorkout({ endMs: lastActivityMs || Date.now() });
  showInfoToast(`Saved "${title}" to your history — it was left unfinished.`);
}

// Still open after a long idle (app left running in the background) → finish it.
function maybeAutoFinishIdle() {
  if (!activeSession || routineMode || backfillDate || !lastActivityMs) return;
  if (Date.now() - lastActivityMs < AUTO_FINISH_MIN * 60000) return;
  if (!hasDoneSets(activeSession)) return;
  autoFinishActive();
}

// ── Restore an in-progress workout after a kill/reload ────────────────────────
async function checkForAbandonedSession() {
  const saved = await db.get(STORE, 'active-session');
  if (!saved?.session?.exercises?.length) return;
  const lastActive = saved.lastActiveAt || saved.savedAt || 0;
  const ageMin = Math.round((Date.now() - lastActive) / 60000);
  const ageTxt = ageMin < 60 ? `${ageMin} min ago` : `${Math.round(ageMin/60)}h ago`;
  const label  = saved.title || saved.session.title || 'Workout';
  // Logged sets are never thrown away: a stale workout, or one you choose not to
  // resume, is saved to history as finished (edit or delete it there).
  const keep = !saved.routineMode && hasDoneSets(saved.session);
  if (keep && ageMin >= AUTO_FINISH_MIN) {
    await restoreSavedSession(saved);
    await autoFinishActive();
    return;
  }
  if (ageMin > 720) { await clearActiveSessionStore(); return; } // stale >12h, nothing logged — drop
  const msg = keep
    ? `Resume "${label}"? (last active ${ageTxt})\n\nCancel saves it to your history as finished.`
    : `Resume "${label}" in progress? (last active ${ageTxt})`;
  if (!confirm(msg)) {
    if (keep) { await restoreSavedSession(saved); await autoFinishActive(); }
    else await clearActiveSessionStore();
    return;
  }
  await restoreSavedSession(saved);
  acquireWakeLock();
  openActiveWorkout();
  document.getElementById('awTitle').value = saved.title || activeSession.title || '';
  renderActiveSession();
  const rest = await db.get(STORE, 'active-rest');
  if (rest?.endsAt) resumeRestFromDb(rest);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  ACTIVE SESSION RENDERING — full render only on structure change;
//  everything else patches the DOM in place (no keyboard loss, no jumps).
// ═══════════════════════════════════════════════════════════════════════════════
const awBody = document.getElementById('awBody');

function findSet(ei, setId) {
  const ex = activeSession?.exercises[ei];
  if (!ex) return {};
  const si = ex.sets.findIndex(s => s.id === setId);
  return { ex, set: ex.sets[si], si };
}

function setPrevText(lt, prev) {
  if (!prev) return '—';
  switch (lt) {
    case 'bodyweight': return `${prev.reps || 0} reps`;
    case 'duration':   return fmtDuration(prev.duration) || '—';
    case 'cardio':     return `${prev.distance || 0}km ${fmtDuration(prev.duration) || ''}`.trim();
    default:           return `${fmtKg(prev.weight)}×${prev.reps}`;
  }
}
function setInputCell(col, set, ex, ei, prev) {
  const common = `data-ei="${ei}" data-set-id="${set.id}"`;
  if (col === 'weight')
    return `<td><input class="set-input" type="number" min="0" step="0.5" value="${set.weight || ''}" placeholder="${set.tW ?? 0}" inputmode="decimal" ${common} data-field="weight"></td>`;
  if (col === 'reps')
    return `<td><input class="set-input" type="number" min="0" step="1" value="${set.reps || ''}" placeholder="${set.tR ?? 0}" inputmode="numeric" ${common} data-field="reps"></td>`;
  if (col === 'distance')
    return `<td><input class="set-input" type="number" min="0" step="0.01" value="${set.distance || ''}" placeholder="${prev?.distance ?? 0}" inputmode="decimal" ${common} data-field="distance"></td>`;
  if (col === 'time') {
    const ph = fmtDuration(set.tD || prev?.duration) || '00:00';
    return `<td><input class="set-input set-time" type="text" value="${set.duration ? fmtDuration(set.duration) : ''}" placeholder="${ph}" inputmode="numeric" ${common} data-field="time"></td>`;
  }
  return '<td></td>';
}
// Warm-up and drop sets each carry a second logged entry so the pairing is
// explicit and self-documenting (was: a bare colour with no second value —
// "unclear how it's intended to be used"):
//   warm-up  = the lighter warm-up load  →  the actual working set
//   drop set = the main working set       →  the lighter drop
// Only weighted lifts get the dual entry; the labels below name each line.
const DUAL_LABELS = {
  warmup:  { primary: 'Warm', secondary: 'Work' },
  dropset: { primary: 'Set',  secondary: 'Drop' },
};
function isDualSet(set, lt) {
  return lt === 'weighted' && (set.type === 'warmup' || set.type === 'dropset');
}
// One stacked cell for a dual set: primary input over a secondary (…2) input,
// each tagged with its label so the two loads are never ambiguous.
function dualSetCell(field, set, ei, labels) {
  const common = `data-ei="${ei}" data-set-id="${set.id}"`;
  const isW = field === 'weight';
  const step = isW ? '0.5' : '1';
  const mode = isW ? 'decimal' : 'numeric';
  const line = (f, val, ghost, lbl) => `
    <div class="dual-line">
      <span class="dual-lbl">${lbl}</span>
      <input class="set-input" type="number" min="0" step="${step}" value="${val || ''}" placeholder="${ghost || ''}" inputmode="${mode}" ${common} data-field="${f}">
    </div>`;
  const g = isW ? ['tW', 'tW2'] : ['tR', 'tR2'];
  return `<td class="set-dual-cell">
    ${line(field, set[field], set[g[0]], labels.primary)}
    ${line(field + '2', set[field + '2'], set[g[1]], labels.secondary)}
  </td>`;
}

function buildSetRow(ex, ei, set) {
  const si = ex.sets.indexOf(set);
  const lt = resolveLogType(ex);
  const cfg = LOGTYPES[lt];
  const prev = ex.prevSets?.[si] ?? null;
  const dual = isDualSet(set, lt);
  const tr = document.createElement('tr');
  tr.className = 'set-row'
    + (set.done ? ' done' : '')
    + (set.type === 'warmup' ? ' set-warmup' : '')
    + (set.type === 'dropset' ? ' set-dropset' : '')
    + (dual ? ' set-dual' : '');
  tr.dataset.ei = ei;
  tr.dataset.setId = set.id;
  const labels = DUAL_LABELS[set.type];
  tr.innerHTML = `
    <td class="set-num" title="Tap to cycle: warm-up → drop set → normal">${si + 1}</td>
    ${dual
      ? dualSetCell('weight', set, ei, labels) + dualSetCell('reps', set, ei, labels)
      : cfg.cols.map(c => setInputCell(c, set, ex, ei, prev)).join('')}
    <td class="set-check-cell"><button class="set-check" data-ei="${ei}" data-set-id="${set.id}">${set.done ? icon('check', { size: 16 }) : ''}</button></td>
  `;
  return tr;
}

// Rebuild a single set row in place — used when a set's type changes so the
// dual warm-up / drop-set inputs appear or disappear without a full re-render
// (which would drop keyboard focus and scroll position).
function replaceSetRow(ei, setId) {
  const { ex, set } = findSet(ei, setId);
  if (!ex || !set) return;
  const old = awBody.querySelector(`.set-row[data-set-id="${setId}"]`);
  if (!old) return;
  old.replaceWith(buildSetRow(ex, ei, set));
  if (!routineMode) refreshExercisePBs(ei);
  refreshIcons();
}

// Target rep-range badge markup (icon + text), shared by the block build and
// the async AI-lookup patcher so both render identically.
function repRangeHTML(range, coach = false) {
  if (!range) return '';
  const reps = range.min === range.max ? range.min : `${range.min}–${range.max}`;
  return `${icon('target', { size: 13 })} ${coach ? 'Coach target' : 'Target'}: ${reps} reps`;
}

// Each superset group in the session gets its own rail colour, in order.
const SS_COLORS = ['purple', 'teal', 'orange', 'blue', 'red', 'amber'];
function supersetIndex(ei) {
  const list = activeSession.exercises;
  let n = -1;
  for (let i = 0; i <= ei; i++) if (list[i].supersetId && list[i - 1]?.supersetId !== list[i].supersetId) n++;
  return Math.max(0, n);
}

// "Last time + best" card — fills the space above the exercise in focus view
// (CSS hides it in the list view). Last time = the previous session's working
// sets; best = heaviest working set + est. 1RM from the historical baseline.
function lastTimeCardHTML(ex, lt) {
  const prev = (ex.prevSets || []).map(asWorkingSet).filter(st => st && st.type !== 'warmup');
  const fmt = st => lt === 'weighted' ? `${fmtKg(st.weight)}×${st.reps || 0}`
    : lt === 'bodyweight' ? `${st.reps || 0} reps`
    : lt === 'duration' ? (fmtDuration(st.duration) || '—')
    : `${st.distance || 0}km`;
  const last = prev.length ? prev.map(st => `<span class="lt-chip">${esc(fmt(st))}</span>`).join('') : '<span class="lt-empty">First time — set the baseline</span>';
  const rec = lt === 'weighted' ? recordOf(ex.name) : null;
  const best = rec?.maxWeight
    ? `<div class="lt-row"><span class="lt-lbl">${icon('trophy', { size: 13 })} Best</span><span class="lt-best">${fmtKg(rec.maxWeight)} kg × ${rec.repsAtWeight?.[String(rec.maxWeight)] || 0}<span class="lt-sub"> · e1RM ${Math.round(rec.maxE1rm)} kg</span></span></div>`
    : '';
  return `<div class="ex-last-card">
    <div class="lt-row"><span class="lt-lbl">${icon('calendar', { size: 13 })} Last time</span><span class="lt-chips">${last}</span></div>
    ${best}
  </div>`;
}

// The exact variation to do (attachment, grip, stance). A split workout's own
// `setup` wins; otherwise the standard line for that exercise (setups.js), looked
// up on render and never stored. Read-only while training; typed in the editor.
function setupHTML(ex, ei) {
  const std = setupFor(canonicalName(ex.name));
  if (routineMode) return `<textarea class="ex-setup-input" rows="2" placeholder="${esc(std || 'Exact setup, e.g. rope, both arms')}" aria-label="Exact setup" data-ei="${ei}">${esc(ex.setup || '')}</textarea>`;
  const line = ex.setup || std;
  return line ? `<div class="ex-setup">${esc(line)}</div>` : '';
}

// Cardio: intervals or steady.
function cardioTypeHTML(mode, ei) {
  return `<div class="cardio-type" role="group" aria-label="Cardio type">${Object.entries(CARDIO_MODES).map(([k, label]) =>
    `<button data-ei="${ei}" data-mode="${k}" aria-pressed="${k === mode}">${label}</button>`).join('')}</div>`;
}
function workControlHTML(ex, ei) {
  return `<div class="ex-rest-control">
      <span class="ex-rest-icon">${icon('flame', { size: 15 })}</span>
      <span class="ex-rest-label">Hard</span>
      <button class="ex-work-step" data-ei="${ei}" data-delta="-15" aria-label="Hard time down 15 seconds">−</button>
      <span class="ex-work-value" id="workval-${ei}">${fmtTime(workSecs(ex))}</span>
      <button class="ex-work-step" data-ei="${ei}" data-delta="15" aria-label="Hard time up 15 seconds">+</button>
    </div>`;
}

function buildExerciseBlock(ex, ei) {
  const block = document.createElement('div');
  block.className = 'ex-block';
  block.dataset.ei = ei;
  // Superset grouping — contiguous exercises sharing a supersetId form a group.
  const prevEx = activeSession.exercises[ei - 1];
  const nextEx = activeSession.exercises[ei + 1];
  const inSS = !!ex.supersetId;
  const firstOfGroup = inSS && (!prevEx || prevEx.supersetId !== ex.supersetId);
  const lastOfGroup  = inSS && (!nextEx || nextEx.supersetId !== ex.supersetId);
  if (inSS) {
    block.classList.add('ss-member');
    block.style.setProperty('--ss', `var(--${SS_COLORS[supersetIndex(ei) % SS_COLORS.length]})`);
  }
  if (firstOfGroup) block.classList.add('ss-first');
  if (lastOfGroup)  block.classList.add('ss-last');
  const color = CATEGORY_COLORS[ex.category] || '#8e8e9a';
  const lt = resolveLogType(ex);
  const cfg = LOGTYPES[lt];
  const mode = cardioModeOf(ex);
  const headCols = cfg.head.map(h => `<th>${mode === 'intervals' && h === 'Time' ? 'Hard' : h}</th>`).join('');
  const colspan = cfg.cols.length + 2;
  const range = resolveRepRange({ name: ex.name, category: ex.category, logType: lt, repRange: ex.repRange });
  const fam = exFamily(ex.name);

  block.innerHTML = `
    ${lastTimeCardHTML(ex, lt)}
    ${firstOfGroup ? `<div class="ss-label">${icon('repeat', { size: 12 })} Superset</div>` : ''}
    <div class="ex-block-header" data-ei="${ei}">
      <span class="ex-grip" aria-hidden="true">${icon('grip-vertical', { size: 17 })}</span>
      <div class="ex-cat-dot" style="background:${color}"></div>
      <div class="ex-name linked" data-open-ex="${esc(ex.name)}">${esc(fam.parent)}<span class="ex-chev">${icon('chevron-right', { size: 15 })}</span></div>
      <span class="ex-reorder-sum"></span>
      <button class="ex-note-btn${ex.notes ? ' has-note' : ''}" data-ei="${ei}" aria-label="Add note" data-tip="Add note" title="Add note">${icon('pencil', { size: 16 })}</button>
      <button class="ex-cue-btn" data-cue="${esc(ex.name)}" aria-label="Form cues" data-tip="Form cues" title="Form cues">${icon('info', { size: 17 })}</button>
      <button class="ex-menu-btn" data-ei="${ei}" aria-label="Exercise options" data-tip="Options" title="Options">${icon('ellipsis', { size: 18 })}</button>
    </div>
    ${fam.variation || isParent(fam.parent) ? `<button class="ex-variation" data-ei="${ei}" aria-label="Change variation">${esc(fam.variation || 'Standard')} ${icon('chevron-down', { size: 13 })}</button>` : ''}
    <div class="ex-rep-range" data-ex-name="${esc(ex.name)}"${ex.repSource === 'coach' ? ' data-coach="1"' : ''}>${repRangeHTML(range, ex.repSource === 'coach')}</div>
    ${mode ? cardioTypeHTML(mode, ei) : ''}
    ${setupHTML(ex, ei)}
    ${mode === 'intervals' ? workControlHTML(ex, ei) : ''}
    ${mode === 'steady' ? '' : `<div class="ex-rest-control">
      <span class="ex-rest-icon">${icon('timer', { size: 15 })}</span>
      <span class="ex-rest-label">${mode ? 'Easy' : 'Rest timer'}</span>
      <button class="ex-rest-step" data-ei="${ei}" data-delta="-15">−</button>
      <button class="ex-rest-value" data-ei="${ei}" id="restval-${ei}">${fmtRest(ex.restTime ?? 60)}</button>
      <button class="ex-rest-step" data-ei="${ei}" data-delta="15">+</button>
      ${lt === 'weighted' ? `<button class="ex-plate-btn" data-ei="${ei}" aria-label="Plate calculator" data-tip="Plate calculator" title="Plate calculator">${icon('dumbbell', { size: 15 })}</button>` : ''}
    </div>`}
    ${ex.carriedNote ? `<div class="ex-prev-note" data-ei="${ei}">${icon('notebook-pen', { size: 12 })} <span>Last time: ${esc(ex.carriedNote)}</span><button class="ex-prev-note-x" data-ei="${ei}" aria-label="Dismiss note">${icon('x', { size: 13 })}</button></div>` : ''}
    <input class="ex-notes-input" placeholder="Notes…" value="${esc(ex.notes||'')}" data-ei="${ei}" data-field="notes"${ex.notes ? '' : ' hidden'}>
    ${ex.coachNote ? coachNoteBubbleHTML(ex.coachNote) : ''}
    ${mode === 'intervals' && !routineMode && !inSS ? `<button class="ivl-start" data-ei="${ei}"></button>` : ''}
    <table class="sets-table">
      <thead><tr><th>#</th>${headCols}<th></th></tr></thead>
      <tbody class="sets-body" data-ei="${ei}"></tbody>
    </table>
    <table class="sets-table"><tbody>
      <tr class="add-set-row"><td colspan="${colspan}">
        <button class="add-set-mini" data-ei="${ei}">${icon('plus', { size: 14 })} Add ${mode === 'intervals' ? 'Round' : 'Set'}</button>
      </td></tr>
    </tbody></table>
  `;
  const tbody = block.querySelector('.sets-body');
  ex.sets.forEach(set => tbody.appendChild(buildSetRow(ex, ei, set)));
  return block;
}

const motionNewExIds = new Set();   // exercises just added → animate their block once
function renderActiveSession() {
  awBody.innerHTML = '';
  if (!activeSession) return;
  normalizeSupersets();   // keep groups contiguous through removes/reorders
  if (activeSession.exercises.length === 0) {
    awBody.innerHTML = `<div class="empty-state" style="padding-top:60px">
      Tap <strong>Add Exercise</strong> below to get started.
    </div>`;
    return;
  }
  activeSession.exercises.forEach((ex, ei) => {
    const block = awBody.appendChild(buildExerciseBlock(ex, ei));
    if (motionNewExIds.delete(ex.id)) flash(block, 'm-new');
  });
  motionNewExIds.clear();
  refreshAllPBs();   // re-apply trophies to any already-completed sets
  refreshIcons();    // paint <i data-lucide> placeholders in the fresh blocks
  syncIntervalButtons();
  if (focusView) updateFocusBar();   // rebuilt DOM → refresh the targeted-view rail
}

function renumberSetRows(tbody) {
  [...tbody.querySelectorAll('.set-row')].forEach((row, i) => {
    row.querySelector('.set-num').textContent = i + 1;
  });
}

// ── Targeted (focus) view ─────────────────────────────────────────────────────
// A CSS mode over the same #awBody DOM: each exercise fills the screen and the
// body scroll-snaps between them ("sticky bounce"), while every standard-view
// feature keeps working because it's literally the same markup and handlers.
function persistFocusView() {
  try { focusView ? localStorage.setItem('arc-focus-view', '1') : localStorage.removeItem('arc-focus-view'); } catch (_) {}
}

function setFocusView(on, { persist = true, scrollToActive = true } = {}) {
  focusView = !!on;
  const aw = document.getElementById('activeWorkout');
  aw.classList.toggle('focus-view', focusView);
  const btn = document.getElementById('awFocusBtn');
  if (btn) {
    btn.innerHTML = icon(focusView ? 'layout-dashboard' : 'target', { size: 18 });
    const tip = focusView ? 'List view' : 'Targeted view';
    btn.setAttribute('data-tip', tip); btn.setAttribute('title', tip);
  }
  if (persist) persistFocusView();
  if (focusView) {
    startFocusClock();
    updateFocusBar();
    if (scrollToActive) requestAnimationFrame(scrollFocusToActive);
  } else {
    stopFocusClock();
  }
  refreshIcons();
}

function toggleFocusView() { setFocusView(!focusView); }

// The exercise whose block is closest to the top of the scroll viewport.
function currentFocusIndex() {
  const blocks = [...awBody.querySelectorAll('.ex-block')];
  if (!blocks.length) return 0;
  const top = awBody.scrollTop;
  let best = 0, bestD = Infinity;
  blocks.forEach((b, i) => {
    const d = Math.abs(b.offsetTop - awBody.offsetTop - top);
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

// Snap to the first exercise with an unchecked set (else the first) on entering.
function scrollFocusToActive() {
  if (!focusView || !activeSession) return;
  const exs = activeSession.exercises;
  let idx = exs.findIndex(e => e.sets.some(s => !s.done));
  if (idx < 0) idx = 0;
  awBody.querySelector(`.ex-block[data-ei="${idx}"]`)?.scrollIntoView({ block: 'start' });
  updateFocusBar();
}

// Progress rail + "n of m" + elapsed clock in the focus-view sub-header.
function updateFocusBar() {
  if (!focusView || !activeSession) return;
  const exs = activeSession.exercises;
  const cur = currentFocusIndex();
  const rail = document.getElementById('awFocusRail');
  if (rail) rail.innerHTML = exs.map((e, i) => {
    const allDone = e.sets.length && e.sets.every(s => s.done);
    return `<div class="fm-rail-bar ${i === cur ? 'current' : allDone ? 'done' : ''}"></div>`;
  }).join('');
  const count = document.getElementById('awFocusCount');
  if (count) count.textContent = exs.length ? `${Math.min(cur + 1, exs.length)} / ${exs.length}` : '';
}

function startFocusClock() {
  stopFocusClock();
  const el = document.getElementById('awFocusClock');
  const tick = () => { if (el) el.textContent = fmtTime(sessionSecsNow()); };
  tick();
  focusClockTimer = setInterval(tick, 1000);
}
function stopFocusClock() { if (focusClockTimer) { clearInterval(focusClockTimer); focusClockTimer = null; } }

document.getElementById('awFocusBtn').onclick = () => toggleFocusView();

// Keep the rail/count in step as the user snaps between exercises (rAF-throttled).
{
  let raf = 0;
  awBody.addEventListener('scroll', () => {
    if (!focusView || raf) return;
    raf = requestAnimationFrame(() => { raf = 0; updateFocusBar(); });
  }, { passive: true });
}
// Tap anywhere on the rail to jump to that exercise (index from the x-position,
// so the thin bars aren't a fiddly target).
document.getElementById('awFocusRail').addEventListener('click', e => {
  const n = activeSession?.exercises.length || 0;
  if (!n) return;
  const rect = e.currentTarget.getBoundingClientRect();
  const i = Math.min(n - 1, Math.max(0, Math.floor((e.clientX - rect.left) / rect.width * n)));
  awBody.querySelector(`.ex-block[data-ei="${i}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
});

// ── Delegated listeners (bound ONCE — never rebound on render) ────────────────
awBody.addEventListener('input', e => {
  const t = e.target;
  if (t.classList.contains('set-input')) {
    const { ei, setId, field } = t.dataset;
    const { ex, set } = findSet(ei, setId);
    if (!set) return;
    if (field === 'reps')          set.reps = parseInt(t.value) || 0;
    else if (field === 'reps2')    set.reps2 = parseInt(t.value) || 0;      // warm-up→work / drop-set secondary reps
    else if (field === 'weight2')  set.weight2 = parseFloat(t.value) || 0;  // secondary load
    else if (field === 'distance') set.distance = parseFloat(t.value) || 0;
    else if (field === 'time')     { const m = maskTime(t.value); t.value = m.text; set.duration = m.secs; syncIntervalButtons(); }
    else                           set[field] = parseFloat(t.value) || 0;   // weight
    (set.touched ||= {})[field] = true;
    if (field === 'weight') { t.closest('td')?.querySelector('.set-nudge')?.remove(); queueSanityCheck(ex, set, t.closest('.set-row')); }
    // Editing a completed set's weight/reps re-checks its trophy live, so a
    // mistyped PB disappears the moment the number is corrected.
    if (!routineMode && set.done && /^(weight|reps)2?$/.test(field)) refreshExercisePBs(ei);
    saveSoon();
  } else if (t.classList.contains('ex-setup-input')) {
    activeSession.exercises[+t.dataset.ei].setup = t.value.trim();
    saveSoon();
  } else if (t.classList.contains('ex-notes-input')) {
    const ex = activeSession?.exercises[t.dataset.ei];
    if (ex) {
      ex.notes = t.value; saveSoon();
      t.closest('.ex-block')?.querySelector('.ex-note-btn')?.classList.toggle('has-note', !!t.value.trim());
    }
  }
});

// Reformat a time set to mm:ss once the user leaves the field, so "90" or "1:5"
// becomes "01:30" / "01:05" — the 00:00 stopwatch format.
awBody.addEventListener('focusout', e => {
  const t = e.target;
  if (!t.classList?.contains('set-time')) return;
  const { ei, setId } = t.dataset;
  const { set } = findSet(ei, setId);
  t.value = set?.duration ? fmtDuration(set.duration) : '';
});

awBody.addEventListener('click', e => {
  // Apply an in-set weight nudge to the next set's weight.
  const nudge = e.target.closest('.set-nudge');
  if (nudge) {
    const { ei, setId, target } = nudge.dataset;
    const { set } = findSet(ei, setId);
    if (set) {
      set.weight = parseFloat(target) || 0;
      (set.touched ||= {}).weight = true;
      const wi = awBody.querySelector(`.set-input[data-ei="${ei}"][data-set-id="${setId}"][data-field="weight"]`);
      if (wi) wi.value = set.weight;
      if (nudge.dataset.reps) setRepsGhost(set, wi?.closest('.set-row'), parseInt(nudge.dataset.reps));
      if (!routineMode && set.done) refreshExercisePBs(ei);
      saveSoon();
    }
    nudge.remove();
    return;
  }
  // Dismiss a coach note bubble (clears it so it won't re-render).
  const ecnClose = e.target.closest('.ecn-close');
  if (ecnClose) {
    const block = ecnClose.closest('.ex-block');
    const ex = activeSession?.exercises[block?.dataset.ei];
    if (ex) { ex.coachNote = ''; saveSoon(); }
    block?.querySelector('.ex-coach-note')?.remove();
    return;
  }
  // Tap the set number to cycle its type: normal → warmup → dropset → normal.
  // (Swipe-right still toggles drop set; this adds a discoverable path and the
  // only way to mark a warm-up mid-workout.)
  const numCell = e.target.closest('.set-num');
  if (numCell) {
    const row = numCell.closest('.set-row');
    if (row && !row.classList.contains('removing')) {
      const { set } = findSet(row.dataset.ei, row.dataset.setId);
      if (set) {
        set.type = set.type === 'normal' ? 'warmup' : set.type === 'warmup' ? 'dropset' : 'normal';
        replaceSetRow(row.dataset.ei, row.dataset.setId);   // show/hide the dual entry
        saveSoon();
      }
    }
    return;
  }
  // Tap the exercise name → full exercise detail (PB, trend, coach note, history).
  const nameEl = e.target.closest('.ex-name');
  if (nameEl) { openExerciseDetail(nameEl.dataset.openEx || nameEl.textContent.trim()); return; }
  const check = e.target.closest('.set-check');
  if (check) {
    // If a swipe revealed the delete button, this cell hosts it instead
    if (check.classList.contains('as-delete')) {
      deleteSet(check.dataset.ei, check.dataset.setId);
      return;
    }
    toggleSetDone(check.dataset.ei, check.dataset.setId, check.closest('.set-row'));
    return;
  }
  const addSet = e.target.closest('.add-set-mini');
  if (addSet) {
    const ei = parseInt(addSet.dataset.ei);
    const ex = activeSession.exercises[ei];
    const last = ex.sets.at(-1);
    const set = {
      id: uid(), type: 'normal', weight: 0, reps: 0, done: false,
      touched: { weight: false, reps: false },
      tW: last?.weight || last?.tW || null,
      tR: last?.reps   || last?.tR || null,
      pR: last?.pR || null,
      ...(last?.duration || last?.tD ? { tD: last.duration || last.tD } : {}),
    };
    if (routineMode && cardioModeOf(ex) === 'intervals') set.duration = set.tD || 0;
    ex.sets.push(set);
    const tbody = awBody.querySelector(`.sets-body[data-ei="${ei}"]`);
    const newRow = buildSetRow(ex, ei, set);
    tbody.appendChild(newRow);
    flash(newRow, 'm-new');
    syncIntervalButtons();
    saveSoon();
    return;
  }
  const typeBtn = e.target.closest('.cardio-type button');
  if (typeBtn) { setCardioMode(parseInt(typeBtn.dataset.ei), typeBtn.dataset.mode); return; }
  const workStep = e.target.closest('.ex-work-step');
  if (workStep) { stepWork(parseInt(workStep.dataset.ei), parseInt(workStep.dataset.delta)); return; }
  const ivlBtn = e.target.closest('.ivl-start');
  if (ivlBtn) { toggleIntervals(parseInt(ivlBtn.dataset.ei)); return; }
  const varBtn = e.target.closest('.ex-variation');
  if (varBtn) { chooseVariation(parseInt(varBtn.dataset.ei)); return; }
  const step = e.target.closest('.ex-rest-step');
  if (step) {
    const ei = parseInt(step.dataset.ei);
    const ex = activeSession.exercises[ei];
    ex.restTime = Math.max(0, (ex.restTime ?? 60) + parseInt(step.dataset.delta));
    document.getElementById('restval-' + ei).textContent = fmtRest(ex.restTime);
    syncIntervalButtons();
    saveSoon();
    return;
  }
  const restVal = e.target.closest('.ex-rest-value');
  if (restVal) { openRestSheet(parseInt(restVal.dataset.ei)); return; }
  const plateBtn = e.target.closest('.ex-plate-btn');
  if (plateBtn) { openPlateSheet(parseInt(plateBtn.dataset.ei)); return; }
  const noteBtn = e.target.closest('.ex-note-btn');
  if (noteBtn) {
    const block = noteBtn.closest('.ex-block');
    const input = block?.querySelector('.ex-notes-input');
    if (input) { input.hidden = false; input.focus(); }
    return;
  }
  // Dismiss the carried "last time" note (one-time hint from the previous session).
  const prevNoteX = e.target.closest('.ex-prev-note-x');
  if (prevNoteX) {
    const ex = activeSession?.exercises[prevNoteX.dataset.ei];
    if (ex) { ex.carriedNote = ''; saveSoon(); }
    prevNoteX.closest('.ex-prev-note')?.remove();
    return;
  }
  const cueBtn = e.target.closest('.ex-cue-btn');
  if (cueBtn) { showCues(cueBtn.dataset.cue); return; }
  const menuBtn = e.target.closest('.ex-menu-btn');
  if (menuBtn) { openExMenuSheet(parseInt(menuBtn.dataset.ei)); return; }
});

// ── Rest-timer preset sheet (tap the value; includes Off) ─────────────────────
let restSheetEi = null;
function openRestSheet(ei) {
  restSheetEi = ei;
  const cur = activeSession.exercises[ei]?.restTime ?? 60;
  document.querySelectorAll('#restPresetGrid .rest-preset').forEach(b =>
    b.classList.toggle('active', parseInt(b.dataset.secs) === cur));
  document.getElementById('restSheet').classList.add('open');
}
document.getElementById('restSheetCancel').onclick = () => document.getElementById('restSheet').classList.remove('open');
document.getElementById('restSheet').addEventListener('click', e => {
  if (e.target === document.getElementById('restSheet')) document.getElementById('restSheet').classList.remove('open');
});
document.querySelectorAll('#restPresetGrid .rest-preset').forEach(btn => {
  btn.onclick = () => {
    if (restSheetEi == null || !activeSession) return;
    const secs = parseInt(btn.dataset.secs);
    activeSession.exercises[restSheetEi].restTime = secs;
    const el = document.getElementById('restval-' + restSheetEi);
    if (el) el.textContent = fmtRest(secs);
    document.getElementById('restSheet').classList.remove('open');
    saveSoon();
  };
});

// Weight to pre-fill into the NEXT set once `set` is completed. A warm-up / drop
// set must NOT carry its deliberately-lighter load into the working set that
// follows — use that next set's own working target (tW) instead.
function nextSetCarryWeight(set, next) {
  if (!next) return 0;
  if (set.type === 'warmup' || set.type === 'dropset') return next.tW || 0;
  return set.weight || 0;
}

// Update a pending set's reps placeholder — never over a planned (template) rep
// target or anything the user typed.
function setRepsGhost(set, row, reps) {
  if (!reps || set.done || set.pR || set.reps || set.touched?.reps) return;
  set.tR = reps;
  const ri = row?.querySelector('[data-field="reps"]');
  if (ri) ri.placeholder = reps;
}

// Between-set weight pointer: after a working set, a tap-to-apply ▲/▼ on the
// next set's weight. Deterministic maths in weightNudge.js — no AI. It follows
// the same target range the exercise card shows.
function maybeSetNudge(ei, ex, set, next, nextRow, lt) {
  // One live suggestion at a time — clear any stale nudges in this exercise.
  awBody.querySelector(`.sets-body[data-ei="${ei}"]`)?.querySelectorAll('.set-nudge').forEach(n => n.remove());
  if (lt !== 'weighted' || !next || next.done) return;
  if (set.type === 'warmup' || set.type === 'dropset') return;
  const cell = nextRow?.querySelector('[data-field="weight"]')?.closest('td');
  if (!cell) return;
  // Same range as the on-screen "Target" (library/user range included), except a
  // coach draft's range: that's just its planned reps (e.g. 5–5), which the
  // planned-reps band (set.pR) already handles.
  const range = resolveRepRange({ name: ex.name, category: ex.category, logType: lt,
    repRange: ex.repSource === 'coach' ? null : ex.repRange });
  const n = weightNudge({ weight: set.weight, reps: set.reps, base: next.weight || set.weight, range, tR: set.pR });
  if (!n) return;
  const { dir, target, band } = n, reps = set.reps;
  cell.style.position = 'relative';
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'set-nudge ' + dir;
  chip.dataset.ei = ei; chip.dataset.setId = next.id; chip.dataset.target = target; chip.dataset.reps = n.reps;
  chip.textContent = `${dir === 'up' ? '▲' : '▼'} ${target}`;
  chip.title = dir === 'up'
    ? `Hit ${reps} reps (target ${band.min}–${band.max}) — tap to try ${target}kg next set`
    : `Missed ${band.min} reps — tap to try ${target}kg next set`;
  cell.appendChild(chip);
}

function toggleSetDone(ei, setId, rowEl, at = Date.now()) {
  const { ex, set, si } = findSet(ei, setId);
  if (!set) return;
  set.done = !set.done;
  if (set.done) rowEl.querySelector('.set-nudge')?.remove();   // clear a nudge on the row being completed

  const lt = resolveLogType(ex);
  set.touched ||= {};
  if (set.done) {
    // Commit ghosts: an empty checked set means "did the target"
    const commit = (field, ghost) => {
      if (ghost == null || ghost === 0 || ghost === '') return;
      if (field === 'time') {
        if (!set.duration && !set.touched.time) { set.duration = ghost; const i = rowEl.querySelector('[data-field="time"]'); if (i) i.value = fmtDuration(ghost); }
      } else if (!set[field] && !set.touched[field]) {
        set[field] = ghost; const i = rowEl.querySelector(`[data-field="${field}"]`); if (i) i.value = ghost;
      }
    };
    const prev = ex.prevSets?.[si] ?? null;
    if (lt === 'weighted')   {
      commit('weight', set.tW); commit('reps', set.tR);
      if (isDualSet(set, lt)) { commit('weight2', set.tW2); commit('reps2', set.tR2); }
    }
    else if (lt === 'bodyweight') commit('reps', set.tR ?? prev?.reps);
    else if (lt === 'duration')   commit('time', set.tD || prev?.duration);
    else if (lt === 'cardio')   { commit('distance', prev?.distance); commit('time', set.tD || prev?.duration); }

    // Auto-fill the next set. Deliberately do NOT focus the next input: ticking a
    // set's checkbox is a finger tap, and stealing focus popped the keyboard back
    // up every time. The user taps the field themselves when they want to type.
    const next = ex.sets[si + 1];
    if (next && !next.done) {
      const nextRow = rowEl.parentElement.querySelector(`.set-row[data-set-id="${next.id}"]`);
      if (lt === 'weighted') {
        const nWeight = nextRow?.querySelector('[data-field="weight"]');
        const carry = nextSetCarryWeight(set, next);
        if (nWeight && !next.touched?.weight && carry) { next.weight = carry; nWeight.value = carry; }
        // Same load carried → realistic reps target is what you just did, not
        // last session's number (which may have been at a different load).
        if (set.type !== 'warmup' && set.type !== 'dropset' && set.reps && carry === set.weight)
          setRepsGhost(next, nextRow, set.reps);
        maybeSetNudge(ei, ex, set, next, nextRow, lt);
      }
    }

    unlockAudio();
    // In a superset you go straight to the paired exercise — rest once every
    // member has done this round, whichever order you did them in.
    if (!routineMode && supersetRoundDone(ei)) {
      const group = supersetGroup(ei);
      const last = group[group.length - 1];
      const mode = group.length === 1 ? cardioModeOf(ex) : null;
      if (mode === 'intervals' && ivl?.exId === ex.id) startEasy(ex, set, at);
      else if (mode === 'intervals') startRest(ex.restTime ?? 60, ex.name, { label: 'Easy' });
      else if (mode !== 'steady') startRest(last.restTime ?? 60, group.length > 1 ? 'Superset' : ex.name);
    }
  }

  rowEl.classList.toggle('done', set.done);
  rowEl.querySelector('.set-check').innerHTML = set.done ? icon('check', { size: 16 }) : '';
  if (set.done) flash(rowEl.querySelector('.set-check'), 'm-pop');

  // Re-evaluate PBs for this exercise from the immutable historical baseline.
  // Because it always recomputes (never accumulates), correcting a typo removes
  // any trophy it wrongly earned. Fanfare fires only for the set just checked.
  if (!routineMode) {
    const res = refreshExercisePBs(ei);
    const isPb = set.done && res.pbBySet.has(set.id);
    if (isPb) showPbToast(res.pbBySet.get(set.id));
  }
  syncIntervalButtons();
  saveSoon();
  if (focusView) updateFocusBar();   // keep the targeted-view rail's done state live
  if (set.done) maybeAutoCoachNote(ei);
}

// A completed exercise is "notable" — worth a coach note — when it set a PB this
// session or its top set landed outside the target rep range. Everything else is
// routine and skipped, so the coach only spends a call on meaningful sets.
function exerciseNotable(ex) {
  const pb = (activeSession?.pbs || []).some(p => p.exercise === ex.name);
  const r = ex.repRange;
  let offRange = false, dir = '';
  const working = workingSetsOf(ex).filter(s => s.done && (s.weight || 0) > 0 && s.type !== 'warmup' && s.type !== 'dropset');
  if (r?.min && r?.max && working.length) {
    const top = working.reduce((a, b) => (b.weight > a.weight ? b : a));
    if ((top.reps || 0) > r.max + 1) { offRange = true; dir = 'over'; }
    else if ((top.reps || 0) > 0 && top.reps < r.min) { offRange = true; dir = 'under'; }
  }
  return { notable: pb || offRange, pb, offRange, dir };
}

// ── Coach note bubble (live, in-workout AI note) ──────────────────────────────
// The coach's note pops into a distinct speech bubble on the exercise (NOT the
// plain notes field — that stays yours), so an AI observation never eats your
// own note or bloats the notes box. Persists on `ex.coachNote`, dismissible.
function coachNoteBubbleHTML(note, loading = false) {
  return `<div class="ex-coach-note${loading ? ' loading' : ''}">
    <span class="ecn-icon">${icon('zap', { size: 13 })}</span>
    <span class="ecn-text">${loading ? 'Coach is noting…' : esc(note)}</span>
    ${loading ? '' : `<button class="ecn-close" aria-label="Dismiss note">${icon('x', { size: 12 })}</button>`}
  </div>`;
}
function showCoachNoteBubble(ei, note, loading = false) {
  const block = awBody.querySelector(`.ex-block[data-ei="${ei}"]`);
  if (!block) return;
  const html = coachNoteBubbleHTML(note, loading);
  const existing = block.querySelector('.ex-coach-note');
  if (existing) {
    existing.outerHTML = html;
  } else {
    const anchor = block.querySelector('.ex-notes-input') || block.querySelector('.ex-block-header');
    anchor?.insertAdjacentHTML('afterend', html);
  }
  if (!loading) block.querySelector('.ex-coach-note')?.classList.add('pop');
}
function removeCoachNoteBubble(ei) {
  awBody.querySelector(`.ex-block[data-ei="${ei}"] .ex-coach-note`)?.remove();
}

// When every set of an exercise is completed AND it was notable (a PB or a
// top set off the rep target), ask the coach for a one-line note and pop it
// into a coach bubble on the exercise. Fires once per exercise, only with an
// API key, and never touches the notes field you type into yourself.
const autoNotedEx = new Set();
async function maybeAutoCoachNote(ei) {
  if (routineMode) return;
  const ex = activeSession?.exercises[ei];
  if (!ex || autoNotedEx.has(ex.id)) return;
  if ((ex.coachNote || '').trim()) return;                   // already have a coach note
  const working = ex.sets.filter(s => s.type !== 'warmup');  // dropsets count as effort
  if (!working.length || working.some(s => !s.done)) return; // not fully complete yet
  if (!working.some(s => s.done && ((s.weight || 0) > 0 || (s.reps || 0) > 0))) return;
  const why = exerciseNotable(ex);
  if (!why.notable) return;                                  // routine set — no call, may re-evaluate after edits
  const key = await coachGetKey();
  if (!key) return;
  autoNotedEx.add(ex.id);

  const lt = resolveLogType(ex);
  const range = ex.repRange ? `${ex.repRange.min}-${ex.repRange.max}` : 'n/a';
  const setsStr = ex.sets.filter(s => s.done).map(s =>
    lt === 'weighted' ? `${fmtKg(s.weight)}kg x ${s.reps}` :
    lt === 'bodyweight' ? `${s.reps} reps` :
    lt === 'duration' ? `${s.duration || 0}s` : `${s.distance || 0}km`).join(', ');
  const highlight = `${why.pb ? 'Hit a personal best this session. ' : ''}`
    + `${why.offRange ? (why.dir === 'over' ? 'Top set went above the rep target. ' : 'Top set fell short of the rep target. ') : ''}`;
  const prompt =
    `Exercise: ${ex.name}. Target reps: ${range}. Today's sets: ${setsStr}. `
    + `${ex.prevPerf ? `Previous session: ${ex.prevPerf}. ` : 'No prior data. '}${highlight}\n`
    + `Write ONE short coaching note (max 16 words) on this performance — whether to add load or reps next time, or a form/tempo cue. Note text only, no preamble.`;
  const system = 'You are a concise strength coach. Reply with a single short note (≤16 words), plain text, British English, numbers over adjectives, at most one emoji.';

  showCoachNoteBubble(ei, '', true);   // transient "Coach is noting…" bubble
  let res;
  try { res = await callCoach({ apiMessages: [{ role: 'user', content: prompt }], system, tools: [], getKey: coachGetKey }); }
  catch (_) { res = { error: 'network' }; }

  const note = (res?.text || '').replace(/\s+/g, ' ').trim().replace(/^["']|["']$/g, '').slice(0, 140);
  if (!note || res?.error) { autoNotedEx.delete(ex.id); removeCoachNoteBubble(ei); return; }   // allow a retry later
  // Write it back only if the exercise is still here and still un-noted.
  const cur = activeSession?.exercises[ei];
  if (!cur || cur.id !== ex.id || (cur.coachNote || '').trim()) { removeCoachNoteBubble(ei); return; }
  cur.coachNote = note;
  const curEi = activeSession.exercises.indexOf(cur);   // index may have shifted
  showCoachNoteBubble(curEi, note);
  saveSoon();
}

// ── PB recomputation (idempotent — trophies track live set values) ────────────
// sessionRecords stays the immutable historical baseline; each recompute seeds a
// throwaway copy from it and absorbs the current session's done sets in order,
// so a set only keeps a trophy while its numbers still beat everything before it
// (history and earlier sets) and no later set this session beat it outright.
function computeExercisePBs(ei) {
  const ex = activeSession?.exercises[ei];
  if (!ex) return { pbs: [], pbSetIds: new Set(), pbBySet: new Map() };
  return sessionPBs(ex.name, workingSetsOf(ex), recordOf(ex.name)); // warm-up/drop rows → their working set
}

function applyPbClasses(ei, pbSetIds, animate = false) {
  const tbody = awBody.querySelector(`.sets-body[data-ei="${ei}"]`);
  if (!tbody) return;
  tbody.querySelectorAll('.set-row').forEach(row => {
    const was = row.classList.contains('pb'), is = pbSetIds.has(row.dataset.setId);
    row.classList.toggle('pb', is);
    if (animate && is && !was) flash(row, 'pb-new');
  });
}

function refreshExercisePBs(ei) {
  const ex = activeSession?.exercises[ei];
  const res = computeExercisePBs(ei);
  if (ex) activeSession.pbs = (activeSession.pbs || []).filter(p => p.exercise !== ex.name).concat(res.pbs);
  applyPbClasses(ei, res.pbSetIds, true);
  return res;
}

function refreshAllPBs() {
  if (!activeSession) return;
  activeSession.pbs = [];
  if (routineMode) return;
  activeSession.exercises.forEach((_, ei) => {
    const res = computeExercisePBs(ei);
    activeSession.pbs.push(...res.pbs);
    applyPbClasses(ei, res.pbSetIds);
  });
}

function deleteSet(ei, setId) {
  const { ex, si } = findSet(ei, setId);
  if (!ex || si < 0) return;
  ex.sets.splice(si, 1);
  const tbody = awBody.querySelector(`.sets-body[data-ei="${ei}"]`);
  tbody.querySelector(`.set-row[data-set-id="${setId}"]`)?.remove();
  renumberSetRows(tbody);
  syncIntervalButtons();
  saveSoon();
}

function toggleDropSet(ei, setId) {
  const { set } = findSet(ei, setId);
  if (!set || set.type === 'warmup') return;
  set.type = set.type === 'dropset' ? 'normal' : 'dropset';
  replaceSetRow(ei, setId);   // show/hide the drop-set dual entry
  saveSoon();
}

// ── PB toast ──────────────────────────────────────────────────────────────────
let pbToastTimer = null;
function showPbToast(pb) {
  const el = document.getElementById('pbToast');
  el.innerHTML = `<span style="color:var(--amber);display:inline-flex;vertical-align:-0.2em;margin-right:4px">${icon('trophy', { size: 18 })}</span><strong>PB!</strong> ${esc(pb.exercise)} — ${esc(pb.label)}`;
  el.classList.add('visible');
  clearTimeout(pbToastTimer);
  pbToastTimer = setTimeout(() => el.classList.remove('visible'), 3500);
}

// ── Typo guard ────────────────────────────────────────────────────────────────
let sanityTimer = null;
function queueSanityCheck(ex, set, rowEl) {
  clearTimeout(sanityTimer);
  sanityTimer = setTimeout(() => checkWeightSanity(ex, set, rowEl), 400);
}
function checkWeightSanity(ex, set, rowEl) {
  if (!rowEl) return;
  const tbody = rowEl.parentElement;
  const existing = tbody?.querySelector(`.set-warn-row[data-for="${set.id}"]`);
  const best = recordOf(ex.name)?.maxWeight || set.tW || 0;
  const suspect = best > 0 && set.weight > 0 && (set.weight > best * 2 || set.weight < best * 0.4);
  rowEl.classList.toggle('warn', suspect);
  if (!suspect) { existing?.remove(); return; }
  if (existing) return;
  const tr = document.createElement('tr');
  tr.className = 'set-warn-row';
  tr.dataset.for = set.id;
  tr.innerHTML = `<td colspan="5">⚠️ Unusual weight — best previous is ${fmtKg(best)} kg. Typo?</td>`;
  rowEl.after(tr);
}

// ── Exercise history peek (tap the name in the active workout) ────────────────
async function openExerciseHistorySheet(name) {
  const past = await loadSessions();
  const entries = [];
  for (const s of past) {
    if (s.id === activeSession?.id) continue;
    const ex = (s.exercises || []).find(e => e.name === name);
    if (!ex) continue;
    const sets = (ex.sets || []).filter(st => st.done || st.weight || st.reps || st.duration || st.distance);
    if (!sets.length) continue;
    entries.push({ date: s.date || (s.startTime || '').slice(0, 10), ex, sets });
    if (entries.length >= 6) break;
  }
  const back = document.createElement('div');
  back.className = 'modal-backdrop open';
  back.innerHTML = `<div class="modal">
    <p class="modal-title" style="display:flex;align-items:center;gap:7px"><span style="color:var(--blue);display:flex">${icon('chart-line', { size: 17 })}</span>${esc(name)}</p>
    <div style="max-height:50vh;overflow-y:auto">
    ${entries.length ? entries.map(en => `
      <div class="exh-row">
        <div class="exh-date">${fmtDate(en.date)}</div>
        <div class="exh-sets">${en.sets.map(st => esc(setPrevText(resolveLogType(en.ex), st))).join(' · ')}</div>
      </div>`).join('')
    : '<div class="empty-state" style="padding:14px 0">No previous sessions with this exercise yet.</div>'}
    </div>
    <div class="modal-btns"><button class="btn btn-p" data-close>Close</button></div>
  </div>`;
  document.body.appendChild(back);
  syncScrollLock();
  back.addEventListener('click', e => {
    if (e.target === back || e.target.closest('[data-close]')) { back.remove(); syncScrollLock(); }
  });
}

// ── Exercise detail (the anti-silo page: one lift's PB, trend, coach note, cues,
// history, and one-tap add-to-workout — reachable from Library, Progress, Coach,
// and the live workout) ───────────────────────────────────────────────────────
function closeExerciseDetail() {
  document.getElementById('exerciseDetail').classList.remove('visible');
  syncScrollLock();
}
// The parent's view: working sets a week across every variation, then each
// variation's own last set. Loads are never mixed between variations.
async function familyCardHTML(name, sessions) {
  const { parent } = familyOf(name);
  const { names, stats } = await familyMembers(parent);
  if (names.length < 2) return '';
  const WEEKS = 8, weekMs = 7 * 864e5;
  const monday = new Date(); monday.setHours(0, 0, 0, 0); monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const weeks = Array(WEEKS).fill(0);
  for (const s of sessions) {
    const t = parseToDate(s.date || s.startTime || '')?.getTime();
    if (!t) continue;
    const ago = t >= monday.getTime() ? 0 : Math.ceil((monday.getTime() - t) / weekMs);
    if (ago >= WEEKS) continue;
    for (const ex of s.exercises || [])
      if (exFamily(ex.name).parent === parent) weeks[WEEKS - 1 - ago] += (ex.sets || []).filter(x => x.done && x.type !== 'warmup').length;
  }
  const max = Math.max(1, ...weeks);
  const logged = names.filter(n => stats.has(n) || n === name);
  return `<div class="ed-card"><div class="ed-card-title">All ${esc(parent)} <span class="sub">sets per week, last ${WEEKS} weeks</span></div>
    <div class="ed-weeks">${weeks.map((n, i) => `<div><b>${n || ''}</b><i style="height:${Math.round(n / max * 44) + 2}px"></i><small>${i === WEEKS - 1 ? 'Now' : ''}</small></div>`).join('')}</div>
    ${logged.map(n => `<button class="ed-var${n === name ? ' on' : ''}" data-name="${esc(n)}"><span>${esc(familyOf(n).variation || 'Standard')}</span><small>${esc(variationSub(stats.get(n)))}</small></button>`).join('')}</div>`;
}

async function openExerciseDetail(name) {
  if (!name) return;
  name = canonicalName(name);                  // always show the merged identity
  const [sessions, allEx] = await Promise.all([loadSessions(), getAllExercises()]);
  const def = allEx.find(x => x.name === name) || { name, category: guessCategory(name) };
  const st = buildExerciseStatsMap(sessions).get(name);
  const members = aliasMembers(name, sessions); // other logged names folded into this one

  // Recent sessions of this lift + best single-set volume (across all merged names).
  const history = [];
  let bestVol = 0;
  for (const s of sessions) {
    const ex = (s.exercises || []).find(e => canonicalName(e.name) === name);
    if (!ex) continue;
    const sets = (ex.sets || []).filter(x => x.done || x.weight || x.reps || x.duration || x.distance);
    if (!sets.length) continue;
    sets.forEach(x => { const v = (x.weight || 0) * (x.reps || 0); if (v > bestVol) bestVol = v; });
    if (history.length < 6) history.push({ date: s.date || (s.startTime || '').slice(0, 10), lt: resolveLogType(ex), sets, raw: ex.name !== name ? ex.name : null, pb: (s.pbs || []).some(p => canonicalName(p.exercise) === name) });
  }

  // Header
  const fam = familyOf(name);
  document.getElementById('exDetailTitle').textContent = fam.variation ? `${fam.parent} · ${fam.variation}` : name;
  const catEl = document.getElementById('exDetailCat');
  const cc = CATEGORY_COLORS[def.category];
  catEl.textContent = def.category || '';
  catEl.style.display = def.category ? '' : 'none';
  if (cc) { catEl.style.color = cc; catEl.style.background = 'rgba(255,255,255,0.07)'; }

  // Hero stats
  const heroHTML = `<div class="ed-hstats">
    <div class="ed-hbox"><div class="ed-hval amber">${st ? fmtKg(st.pbWeight) + '×' + st.pbReps : '—'}</div><div class="ed-hlbl">Best set</div></div>
    <div class="ed-hbox"><div class="ed-hval">${st && st.e1rm ? Math.round(st.e1rm) + ' kg' : '—'}</div><div class="ed-hlbl">Est. 1RM</div></div>
    <div class="ed-hbox"><div class="ed-hval">${bestVol ? Math.round(bestVol).toLocaleString() : '—'}</div><div class="ed-hlbl">Best vol</div></div>
    <div class="ed-hbox"><div class="ed-hval">${st ? st.count : 0}</div><div class="ed-hlbl">Sessions</div></div>
  </div>`;

  // Progression chart (canonicalized so merged variations show on the same line)
  const chrono = canonicalizeSessions([...sessions].reverse());
  const progCard = st && st.series.length > 1
    ? `<div class="ed-card"><div class="ed-card-title">Top set over time <span class="sub">${st.series.length} sessions</span></div>${progressionHTML(chrono, name)}</div>`
    : '';

  const familyCard = await familyCardHTML(name, sessions);

  // Coach note — stalling / progressing, with a one-tap ask.
  let note = '';
  const askLink = (prompt, force) => `<button class="ed-note-link" data-prompt="${esc(prompt)}" data-force="${esc(force || '')}">Ask coach to help ${icon('arrow-right', { size: 13 })}</button>`;
  if (st && st.series.length >= 4) {
    const recent = st.series.slice(-4), max = Math.max(...recent), min = Math.min(...recent);
    if (max > 0 && (max - min) / max < 0.03) {
      note = `<div class="ed-note"><span class="ci">${icon('bot', { size: 19 })}</span><div><div class="ed-note-body"><b>Stalling — 4 sessions flat.</b> Your top set has held around ${fmtKg(max)} kg. A short deload or an extra work set usually breaks this.</div>${askLink(`My ${name} has stalled for 4 sessions. Suggest one concrete change to progress it.`, 'suggest_workout_edit')}</div></div>`;
    } else if (st.series[st.series.length - 1] > st.series[0]) {
      note = `<div class="ed-note good"><span class="ci">${icon('bot', { size: 19 })}</span><div><div class="ed-note-body"><b>Progressing.</b> Top set is up from ${fmtKg(st.series[0])} to ${fmtKg(st.series[st.series.length - 1])} kg. Whatever you're doing, keep it.</div>${askLink(`How do I keep progressing my ${name}?`)}</div></div>`;
    }
  }

  // Target reps + form cues
  const range = resolveRepRange(def);
  const targetHTML = range ? `<div style="margin-bottom:14px"><span class="ed-target">${icon('target', { size: 15 })} Target ${range.min}–${range.max} reps</span></div>` : '';
  const std = setupFor(name);
  const setupCard = std ? `<div class="ed-card"><div class="ed-card-title">Setup</div><div class="ed-setup">${esc(std)}</div></div>` : '';
  const cues = resolveCues(name) || [];
  const cuesHTML = cues.length
    ? `<div class="ed-card"><div class="ed-card-title">Form cues</div><ul class="ed-cues">${cues.map((c, i) => `<li class="ed-cue"><span class="ed-cue-n">${i + 1}</span><span>${esc(c)}</span></li>`).join('')}</ul></div>`
    : '';

  // Recent sets (a merged-in variation is tagged with the name it was logged as)
  const histHTML = history.length
    ? `<div class="ed-card"><div class="ed-card-title">Recent sets</div>${history.map(h => `<div class="ed-hrow"><span class="ed-hdate">${fmtDate(h.date)}${h.raw ? ` <span class="ed-raw-tag" data-tip="Logged as “${esc(h.raw)}”">${esc(h.raw)}</span>` : ''}</span><span class="ed-hsets">${h.pb ? `<span class="pbmark">${icon('trophy', { size: 11 })}</span> ` : ''}${h.sets.map(x => esc(setPrevText(h.lt, x))).join(' · ')}</span></div>`).join('')}</div>`
    : '<div class="ed-card"><div class="stats-empty">No logged sets yet — add it to a workout to start tracking.</div></div>';

  // Identity / history mapping — merge variations & customs into one lift, or split back out.
  const idCard = `<div class="ed-card"><div class="ed-card-title">Identity <span class="sub">history mapping</span></div>`
    + (members.length
        ? `<div class="ed-id-sub">Merging the history of ${members.length} other logged name${members.length > 1 ? 's' : ''}. Tap ✕ to separate one back out.</div>`
          + `<div class="ed-id-chips">${members.map(m => `<span class="ed-id-chip">${esc(m)}<button class="ed-id-x" data-sep="${esc(m)}" aria-label="Separate">${icon('x', { size: 12 })}</button></span>`).join('')}</div>`
        : `<div class="ed-id-sub">If the app is splitting this lift across different names — a variation or one of your customs — merge them so their history counts as one.</div>`)
    + `<button class="ed-id-merge" id="edMerge">${icon('plus-circle', { size: 15 })} Merge another exercise into this</button></div>`;

  document.getElementById('exDetailBody').innerHTML = heroHTML + setupCard + progCard + familyCard + note + targetHTML + idCard + cuesHTML + histHTML;

  // Actions (context-aware) — match by canonical so a merged identity still resolves to the live exercise
  const ei = activeSession ? (activeSession.exercises || []).findIndex(e => canonicalName(e.name) === name) : -1;
  const actEl = document.getElementById('exDetailActions');
  if (ei >= 0) {
    actEl.innerHTML = `<button class="ed-abtn p" id="edBack2">${icon('arrow-left', { size: 17 })} Back to workout</button>
      <button class="ed-abtn g" id="edSwap">${icon('repeat', { size: 16 })} Swap</button>`;
  } else {
    actEl.innerHTML = `<button class="ed-abtn p" id="edAdd">${icon('plus', { size: 18 })} ${activeSession ? 'Add to this workout' : 'Add to a workout'}</button>`;
  }

  document.getElementById('exerciseDetail').classList.add('visible');
  refreshIcons();
  syncScrollLock();

  // Wiring
  document.querySelectorAll('#exDetailBody .ed-var').forEach(b => b.onclick = () => openExerciseDetail(b.dataset.name));
  actEl.querySelector('#edBack2')?.addEventListener('click', () => { closeExerciseDetail(); openActiveWorkout(); });
  actEl.querySelector('#edSwap')?.addEventListener('click', () => { closeExerciseDetail(); openExPicker({ replaceEi: ei }); });
  actEl.querySelector('#edAdd')?.addEventListener('click', () => {
    if (activeSession) { addExerciseToSession(name, def.category); closeExerciseDetail(); openActiveWorkout(); }
    else { closeExerciseDetail(); startEmptyWorkout({ exercises: [{ name, category: def.category }] }); }
  });
  document.getElementById('exDetailBody').querySelectorAll('.ed-note-link').forEach(b => b.onclick = () => {
    const p = b.dataset.prompt, f = b.dataset.force;
    closeExerciseDetail();
    if (p) askCoachFromHome(p, f || false);
  });
  // Identity mapping
  document.getElementById('edMerge')?.addEventListener('click', () => openMergePicker(name));
  document.getElementById('exDetailBody').querySelectorAll('.ed-id-x').forEach(b => b.onclick = async () => {
    await setExerciseAlias(b.dataset.sep, null);   // remove the alias → split back out
    openExerciseDetail(name);                       // re-render the detail in place
  });
}
document.getElementById('exDetailBack').onclick = closeExerciseDetail;

// ── Merge picker: choose an exercise whose history folds into `canon` ──────────
// Lists every other known identity (built-ins, customs, and any name seen in
// history) minus those already merged here. Selecting one writes an alias
// (picked → canon) so its past sets count toward `canon` everywhere.
let mergeTargetCanon = null;
async function openMergePicker(canon) {
  mergeTargetCanon = canon;
  const [sessions, allEx] = await Promise.all([loadSessions(), getAllExercises()]);
  const seen = new Map();                          // lowerName -> display + category
  for (const e of allEx) seen.set(e.name.toLowerCase(), { name: e.name, category: e.category });
  for (const s of sessions) for (const ex of s.exercises || []) {
    if (!seen.has(ex.name.toLowerCase())) seen.set(ex.name.toLowerCase(), { name: ex.name, category: ex.category });
  }
  // Exclude the canonical itself and anything already resolving to it.
  const options = [...seen.values()]
    .filter(o => canonicalName(o.name) !== canon)
    .sort((a, b) => a.name.localeCompare(b.name));
  document.getElementById('mergeExTitle').textContent = `Merge into “${canon}”`;
  document.getElementById('mergeExSearch').value = '';
  renderMergeOptions(options);
  window._mergeOptions = options;
  document.getElementById('mergeExModal').classList.add('open');
  syncScrollLock();
  setTimeout(() => document.getElementById('mergeExSearch').focus(), 120);
}
function renderMergeOptions(options) {
  const q = (document.getElementById('mergeExSearch').value || '').trim().toLowerCase();
  const list = q ? options.filter(o => o.name.toLowerCase().includes(q)) : options;
  const el = document.getElementById('mergeExList');
  el.innerHTML = list.length
    ? list.slice(0, 60).map(o => `<div class="ep-item" data-name="${esc(o.name)}"><span class="ep-cat-pill" style="background:${CATEGORY_COLORS[o.category] || '#8e8e9a'}">${esc(o.category || '')}</span><span class="ep-ex-name">${esc(o.name)}</span></div>`).join('')
    : `<div class="stats-empty" style="padding:18px">No matching exercise.</div>`;
  el.querySelectorAll('.ep-item').forEach(row => row.onclick = async () => {
    await setExerciseAlias(row.dataset.name, mergeTargetCanon);   // picked → canon
    closeMergePicker();
    openExerciseDetail(mergeTargetCanon);
  });
}
function closeMergePicker() {
  document.getElementById('mergeExModal').classList.remove('open');
  syncScrollLock();
}
document.getElementById('mergeExCancel').onclick = closeMergePicker;
document.getElementById('mergeExModal').addEventListener('click', e => {
  if (e.target === document.getElementById('mergeExModal')) closeMergePicker();
});
document.getElementById('mergeExSearch').oninput = () => renderMergeOptions(window._mergeOptions || []);

// ── Supersets ─────────────────────────────────────────────────────────────────
// Contiguous exercises that share a supersetId are performed back-to-back; rest
// only fires after the last member (see toggleSetDone).
// Repair superset ids after any structural edit (remove / reorder / replace):
// each maximal contiguous run keeps its id, singletons dissolve, and a gid that
// reappears in a later, separated run gets a fresh id — so groups are always
// valid unbroken blocks no matter how the list was rearranged.
function normalizeSupersets() {
  const list = activeSession?.exercises || [];
  const seen = new Set();
  let i = 0;
  while (i < list.length) {
    const gid = list[i].supersetId;
    if (!gid) { i++; continue; }
    let j = i;
    while (j < list.length && list[j].supersetId === gid) j++;
    if (j - i === 1) delete list[i].supersetId;
    else if (seen.has(gid)) {
      const ng = 'ss' + uid();
      for (let k = i; k < j; k++) list[k].supersetId = ng;
      seen.add(ng);
    } else seen.add(gid);
    i = j;
  }
}

// The contiguous run of exercises sharing ei's supersetId (just [ex] if none).
// [first, last] index of that run.
function supersetRange(ei) {
  const list = activeSession?.exercises || [];
  const gid = list[+ei]?.supersetId;
  let a = +ei, b = +ei;
  if (gid) {
    while (a > 0 && list[a - 1].supersetId === gid) a--;
    while (b < list.length - 1 && list[b + 1].supersetId === gid) b++;
  }
  return [a, b];
}
function supersetGroup(ei) {
  const [a, b] = supersetRange(ei);
  return (activeSession?.exercises || []).slice(a, b + 1);
}
// True when checking a set of ei completes a superset round: every other member
// has at least as many done sets (or has run out of sets). Order-independent, so
// doing the triceps before the lateral raise still triggers the rest timer.
function supersetRoundDone(ei) {
  const ex = activeSession?.exercises[+ei];
  if (!ex?.supersetId) return true;
  const done = e => (e.sets || []).filter(s => s.done).length;
  const k = done(ex);
  return supersetGroup(ei).every(m => m === ex || done(m) >= Math.min(k, (m.sets || []).length));
}
// Pick which exercises to pair (any of them, not just the adjacent one). The
// chosen members are reordered to sit contiguously so the group stays a valid,
// unbroken block — that's the invariant the rail + rest-gating rely on.
function openSupersetPicker(ei) {
  const list = activeSession.exercises;
  const anchor = list[ei];
  if (!anchor) return;
  const gid = anchor.supersetId || null;
  const selected = new Set(list.map((_, i) => i).filter(i => i !== ei && gid && list[i].supersetId === gid));
  const back = document.createElement('div');
  back.className = 'modal-backdrop open';
  const rows = list.map((e, i) => i === ei ? '' : `
    <button class="sheet-btn ss-pick" data-i="${i}" style="display:flex;align-items:center;gap:12px;text-align:left">
      <span class="ss-tick" style="width:20px;color:var(--purple);display:inline-flex">${selected.has(i) ? icon('check', { size: 16 }) : ''}</span>
      <span style="flex:1">${esc(e.name)}</span>
    </button>`).join('');
  back.innerHTML = `<div class="modal">
    <p class="modal-title">Superset ${esc(anchor.name)} with…</p>
    <p style="font-size:0.78rem;color:var(--text-muted);margin:-8px 0 12px;line-height:1.5">Pick the exercises to pair — they'll be grouped together and the rest timer only runs after the last one.</p>
    <div style="max-height:44vh;overflow-y:auto;margin-bottom:6px">${rows || '<div class="empty-state" style="padding:16px 0">Add another exercise first.</div>'}</div>
    <div class="modal-btns">
      <button class="btn btn-g" data-act="cancel">Cancel</button>
      ${gid ? '<button class="btn btn-d" data-act="ungroup">Ungroup</button>' : ''}
      <button class="btn btn-p" data-act="done">Done</button>
    </div>
  </div>`;
  document.body.appendChild(back);
  syncScrollLock();
  const close = () => { back.remove(); syncScrollLock(); };
  back.addEventListener('click', e => {
    const pick = e.target.closest('.ss-pick');
    if (pick) {
      const i = +pick.dataset.i;
      selected.has(i) ? selected.delete(i) : selected.add(i);
      pick.querySelector('.ss-tick').innerHTML = selected.has(i) ? icon('check', { size: 16 }) : '';
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (e.target === back || act === 'cancel') { close(); return; }
    if (act === 'ungroup') { close(); ungroupSuperset(ei); return; }
    if (act === 'done')    { close(); applySuperset(ei, [...selected]); return; }
  });
}

function ungroupSuperset(ei) {
  const gid = activeSession.exercises[ei]?.supersetId;
  if (gid) for (const e of activeSession.exercises) if (e.supersetId === gid) delete e.supersetId;
  renderActiveSession();
  saveSoon();
}

function applySuperset(anchorEi, selectedIdxs) {
  const list = activeSession.exercises;
  const anchor = list[anchorEi];
  if (!anchor) return;
  const oldGid = anchor.supersetId || null;
  const members = new Set([anchorEi, ...selectedIdxs.filter(i => i >= 0 && i < list.length && i !== anchorEi)]);
  if (members.size < 2) { ungroupSuperset(anchorEi); return; }   // deselected all → ungroup
  // Drop any previous group member the user unchecked this time.
  if (oldGid) list.forEach((e, i) => { if (e.supersetId === oldGid && !members.has(i)) delete e.supersetId; });
  const gid = oldGid || ('ss' + uid());
  const ordered = [...members].sort((a, b) => a - b);
  const memberExs = ordered.map(i => list[i]);
  memberExs.forEach(e => e.supersetId = gid);
  // Reinsert the members as one contiguous block at the anchor's relative slot.
  let insertAt = 0;
  for (let i = 0; i < anchorEi; i++) if (!members.has(i)) insertAt++;
  const rest = list.filter((_, i) => !members.has(i));
  rest.splice(insertAt, 0, ...memberExs);
  activeSession.exercises = rest;
  renderActiveSession();
  saveSoon();
}

// ── Exercise "…" action sheet ─────────────────────────────────────────────────
let menuEi = null;
function openExMenuSheet(ei) {
  menuEi = ei;
  const ex = activeSession.exercises[ei];
  document.getElementById('exMenuTitle').textContent = ex.name;
  // Warm-up generator is only meaningful for weighted lifts (it scales a load).
  document.getElementById('exMenuWarmup').style.display = resolveLogType(ex) === 'weighted' ? '' : 'none';
  // "Do this next" only means something when the exercise isn't already sitting
  // where it would land, and when there's more than one exercise to order.
  document.getElementById('exMenuNext').style.display =
    (activeSession.exercises.length > 1 && nextSlotFor(ei) !== supersetRange(ei)[0]) ? '' : 'none';
  document.getElementById('exMenuReorder').style.display =
    activeSession.exercises.length > 1 ? '' : 'none';
  // Configure the superset row — needs at least one other exercise to pair with.
  const ssBtn = document.getElementById('exMenuSuperset');
  if (activeSession.exercises.length > 1) {
    ssBtn.style.display = '';
    ssBtn.innerHTML = `${icon('repeat', { size: 17 })} ${ex.supersetId ? 'Edit superset…' : 'Superset…'}`;
  } else {
    ssBtn.style.display = 'none';
  }
  document.getElementById('exMenuSheet').classList.add('open');
}
const exMenuSheet = document.getElementById('exMenuSheet');
exMenuSheet.addEventListener('click', e => { if (e.target === exMenuSheet) exMenuSheet.classList.remove('open'); });
document.getElementById('exMenuCancel').onclick  = () => exMenuSheet.classList.remove('open');
document.getElementById('exMenuWarmup').onclick = () => {
  exMenuSheet.classList.remove('open');
  generateWarmups(menuEi);
};
document.getElementById('exMenuEdit').onclick = () => {
  exMenuSheet.classList.remove('open');
  openEditExerciseModal(menuEi);
};
document.getElementById('exMenuReplace').onclick = () => {
  exMenuSheet.classList.remove('open');
  openExPicker({ replaceEi: menuEi });
};
document.getElementById('exMenuSuperset').onclick = () => {
  exMenuSheet.classList.remove('open');
  openSupersetPicker(menuEi);
};
document.getElementById('exMenuReorder').onclick = () => {
  exMenuSheet.classList.remove('open');
  enterReorderMode();
};
document.getElementById('exMenuNext').onclick = () => {
  exMenuSheet.classList.remove('open');
  moveExerciseNext(menuEi);
};
document.getElementById('exMenuRemove').onclick = () => {
  const ex = activeSession.exercises[menuEi];
  exMenuSheet.classList.remove('open');
  if (confirm(`Remove "${ex.name}" from this workout?`)) {
    activeSession.exercises.splice(menuEi, 1);
    renderActiveSession();
    saveSoon();
  }
};

// ── Barbell / plate config (shared by the warm-up generator and plate calculator) ──
let barWeightKg = 20;                              // standard Olympic bar; user-configurable
const PLATE_KG = [25, 20, 15, 10, 5, 2.5, 1.25];   // per-plate denominations available (kg)
const round2p5 = w => Math.round(w / 2.5) * 2.5;   // nearest 2.5 kg (smallest common jump)
async function loadBarWeight() { const v = await db.get(STORE, 'bar-weight'); if (typeof v === 'number' && v >= 0) barWeightKg = v; }
function setBarWeight(kg) { barWeightKg = Math.max(0, Number(kg) || 0); db.set(STORE, 'bar-weight', barWeightKg); }

// Warm-up generator (#7): 40/60/80% of the first working set's load, rounded to
// 2.5 kg and floored at the bar, inserted as `warmup` DUAL rows (Warm load over
// the Work load) before the working sets — identical shape to a hand-cycled
// warm-up, so it stays fully editable. Re-running replaces any existing warm-ups.
function generateWarmups(ei) {
  const ex = activeSession?.exercises[ei];
  if (!ex) return;
  const working = ex.sets.filter(s => s.type !== 'warmup');
  const first = working.find(s => (s.weight || s.tW || 0) > 0) || working[0];
  const workW = first?.weight || first?.tW || 0;
  const workR = first?.reps || first?.tR || 0;
  if (!workW) { alert('Enter a working weight first and I’ll build warm-ups up to it.'); return; }
  const scheme = [[0.4, 8], [0.6, 5], [0.8, 3]];   // %, reps
  const warms = [];
  for (const [pct, reps] of scheme) {
    const w = Math.max(barWeightKg, round2p5(workW * pct));
    if (w >= workW) continue;                       // never a "warm-up" at/above the work load
    if (warms.some(x => x.weight === w)) continue;   // dedupe collapsed percentages
    warms.push({ id: uid(), type: 'warmup', weight: w, reps, done: false,
                 weight2: workW, reps2: workR || 0, touched: { weight: true, reps: true } });
  }
  if (!warms.length) { alert('That load is too light to need warm-up sets.'); return; }
  ex.sets = [...warms, ...working];                  // prepend; drops any prior warm-ups
  renderActiveSession();
  saveSoon();
}

// ── Plate calculator (#6) ─────────────────────────────────────────────────────
// Greedy plates-per-side for a barbell, biggest denomination first.
function platesPerSide(total, bar) {
  let per = (total - bar) / 2;
  if (per < 0) return { plates: [], leftover: 0, note: total < bar ? 'Lighter than the bar.' : '' };
  const plates = [];
  for (const p of PLATE_KG) while (per >= p - 1e-9) { plates.push(p); per = +(per - p).toFixed(3); }
  return { plates, leftover: +per.toFixed(3), note: '' };
}
// IPF-ish plate colours so a loaded bar reads at a glance.
const PLATE_COLOR = { 25: '#e05252', 20: '#3f76e0', 15: '#e0b23f', 10: '#3fae5a', 5: '#e8e8ee', 2.5: '#9aa0ad', 1.25: '#6b7280' };
function renderPlateSheet() {
  const target = Math.max(0, parseFloat(document.getElementById('plateTarget').value) || 0);
  const bar = barWeightKg;
  const { plates, leftover, note } = platesPerSide(target, bar);
  const viz = document.getElementById('plateViz');
  if (!plates.length) {
    viz.innerHTML = `<div class="plate-empty">${note || (target ? 'Bar only — no plates.' : 'Enter a weight.')}</div>`;
  } else {
    const pills = plates.map(p => {
      const c = PLATE_COLOR[p] || '#9aa0ad';
      const dark = p === 5;   // near-white plate needs dark text
      return `<span class="plate-pill" style="background:${c};color:${dark ? '#111' : '#fff'}">${p}</span>`;
    }).join('');
    viz.innerHTML = `<div class="plate-sub">Per side</div><div class="plate-pills">${pills}</div>`;
  }
  const noteEl = document.getElementById('plateNote');
  const total = plates.length ? bar + plates.reduce((a, b) => a + b, 0) * 2 : (target >= bar ? bar : 0);
  noteEl.textContent = plates.length
    ? `${bar} kg bar + ${plates.reduce((a, b) => a + b, 0)} kg/side = ${total} kg${leftover ? ` · ${leftover} kg short` : ''}`
    : (target && target >= bar ? `${bar} kg bar = ${bar} kg` : '');
}
function openPlateSheet(ei) {
  const ex = activeSession?.exercises[ei];
  // Prefill from the exercise's heaviest planned/logged working set, if any.
  let seed = 0;
  if (ex) {
    for (const s of ex.sets) {
      if (s.type === 'warmup') continue;
      seed = Math.max(seed, s.weight || s.tW || 0);
    }
  }
  const input = document.getElementById('plateTarget');
  input.value = seed || '';
  const sel = document.getElementById('plateBar');
  sel.value = [20, 15, 10, 0].includes(barWeightKg) ? String(barWeightKg) : '20';
  renderPlateSheet();
  document.getElementById('plateModal').classList.add('open');
}
{
  const modal = document.getElementById('plateModal');
  modal.addEventListener('click', e => { if (e.target === modal) modal.classList.remove('open'); });
  document.getElementById('plateClose').onclick = () => modal.classList.remove('open');
  document.getElementById('plateTarget').addEventListener('input', renderPlateSheet);
  document.getElementById('plateBar').addEventListener('change', e => { setBarWeight(Number(e.target.value)); renderPlateSheet(); });
}

// ── Replace exercise ("often picked" learned per original exercise) ──────────
async function replaceExercise(ei, newName, newCat) {
  const past = await loadSessions();
  const old = activeSession.exercises[ei];
  const prev = prevPerfFrom(past, newName);

  // Remember this replacement so it ranks first next time
  const prefs = (await db.get(STORE, 'replacement-prefs')) || {};
  const m = (prefs[old.name] ||= {});
  m[newName] = (m[newName] || 0) + 1;
  await db.set(STORE, 'replacement-prefs', prefs);

  // Re-derive logType/repRange for the NEW exercise — carrying over the old
  // exercise's was a bug: e.g. replacing a weighted lift with a duration-based
  // one (a plank, cardio) kept showing weight×reps columns.
  const allEx = await getAllExercises();
  const def = allEx.find(x => x.name === newName);
  const logType = prev?.logType || def?.logType || exLogType(newName, newCat);

  // A coach rep target and the plan's setup line belong to the old exercise. Keep
  // the plan aside, so switching away and back restores its line and rep target.
  const { repSource, setup, planned: before, cardioMode: oldMode, cardioPlans, ...keep } = old;
  const planned = before || { name: old.name, setup, repRange: old.repRange };
  const back = canonicalName(planned.name) === canonicalName(newName);
  activeSession.exercises[ei] = {
    ...keep,
    name: newName, category: newCat, logType,
    notes: '', carriedNote: prev?.notes || '',
    repRange: (back && planned.repRange) || def?.repRange || null,
    ...(back ? (planned.setup ? { setup: planned.setup } : {}) : { planned }),
    prevPerf: prev ? prev.sets.slice(0,3).map(s => `${fmtKg(s.weight)}×${s.reps}`).join(', ') : null,
    prevSets: prev?.sets || null,
    restTime: old.restTime ?? prev?.restTime ?? 60,
    // Completed sets keep their logged numbers; pending sets get re-ghosted
    sets: old.sets.map((s, si) => {
      if (s.done) return s;
      const g = ghostsFor(prev?.sets || null, null, si);
      return {
        ...s, tW: g.tW, tR: g.tR,
        weight: s.touched?.weight ? s.weight : 0,
        reps:   s.touched?.reps   ? s.reps   : 0,
      };
    }),
  };
  // Cardio for cardio keeps today's type and plan; anything else gets its own.
  const next = activeSession.exercises[ei];
  if (cardioModeOf(next)) {
    const was = cardioModeOf(old);
    const mode = was || cardioMode({ name: newName, cardioMode: prev && cardioMode(prev) });
    const done = old.sets.filter(s => s.done);
    const f = cardioFields(past, newName, mode, was ? old : null);
    if (routineMode) f.sets = f.sets.map(s => ({ ...s, duration: s.tD || 0 }));
    Object.assign(next, f, { sets: [...done, ...f.sets.slice(done.length)] });
  }
  if (ivl?.exId === old.id) skipRest();
  renderActiveSession();
  saveSoon();
}

// ── Variations (children) of an exercise (parent) ─────────────────────────────
// Family of a logged name, read through its identity so a merge is respected.
const exFamily = name => familyOf(canonicalName(name));

// Every selectable variation of a parent: the library plus anything logged.
async function familyMembers(parent) {
  const [all, sessions] = await Promise.all([getAllExercises(), loadSessions()]);
  const names = [...all.map(e => e.name), ...sessions.flatMap(s => (s.exercises || []).map(e => e.name))].map(canonicalName);
  // Counted here, not from the stats map: that skips 0 kg sets, so pull-ups done
  // at bodyweight would vanish from "last" and the workout count.
  const stats = new Map();
  for (const s of sessions) for (const e of s.exercises || []) {   // newest first
    const c = canonicalName(e.name);
    if (familyOf(c).parent.toLowerCase() !== parent.toLowerCase()) continue;
    const done = workingSetsOf(e).filter(x => x.done && x.type !== 'warmup' && x.type !== 'dropset' && (x.reps || x.duration || x.distance));
    if (!done.length) continue;
    const m = stats.get(c);
    if (m) { m.count++; continue; }
    const top = done.reduce((a, b) => ((b.weight || 0) > (a.weight || 0) ? b : a));
    stats.set(c, { last: setPrevText(top.weight ? resolveLogType(e) : (e.logType === 'duration' || e.logType === 'cardio') ? e.logType : 'bodyweight', top), count: 1 });
  }
  return { names: variationsOf(parent, names), stats };
}
const variationSub = st => st ? `Last ${st.last} · ${st.count} workout${st.count === 1 ? '' : 's'}` : 'Not logged yet';

// The variation menu: one list, logged variations first, tinted in the muscle's
// colour. Resolves with a name, '__new', or null.
function openVariationSheet(parent, names, stats, cur, color = '#4bafdc') {
  return new Promise(resolve => {
    const row = n => {
      const st = stats.get(n), on = n === cur, line = setupFor(n);
      return `<button class="var-row${on ? ' on' : ''}" data-name="${esc(n)}"${on ? ' aria-current="true"' : ''}>
        <span class="var-dot">${on ? icon('check', { size: 14 }) : ''}</span>
        <span class="var-main"><b>${esc(familyOf(n).variation || 'Standard')}</b>${line ? `<small>${esc(line)}</small>` : ''}</span>
        ${st ? `<span class="var-stat"><b>${esc(st.last)}</b><small>${st.count} workout${st.count === 1 ? '' : 's'}</small></span>` : ''}
      </button>`;
    };
    // Most used first; the current one leads even when it has never been logged.
    const count = n => stats.get(n)?.count || 0;
    const used = names.filter(n => n === cur || count(n)).sort((a, b) => (b === cur) - (a === cur) || count(b) - count(a));
    const rest = names.filter(n => !used.includes(n));
    const group = (label, note, list) => list.length
      ? `<div class="var-head"><span>${label}</span><span>${note}</span></div><div class="var-list">${list.map(row).join('')}</div>` : '';
    const back = document.createElement('div');
    back.className = 'modal-backdrop open';
    back.innerHTML = `<div class="modal var-sheet" role="dialog" aria-modal="true" aria-label="${esc(parent)} variations" style="--vc:${color}">
      <div class="var-top"><div><p class="modal-title">${esc(parent)}</p><div class="var-note">Each variation keeps its own weights and bests.</div></div>
        <button class="var-x" data-close aria-label="Close">${icon('x', { size: 18 })}</button></div>
      <div class="var-scroll">${group('Your variations', used.some(count) ? 'Last top set' : '', used)}${group('Not logged yet', '', rest)}</div>
      <button class="var-add" data-name="__new">${icon('plus', { size: 17 })} Add a variation</button>
    </div>`;
    document.body.appendChild(back);
    syncScrollLock();
    const close = v => { back.remove(); syncScrollLock(); resolve(v); };
    back.addEventListener('click', e => {
      const btn = e.target.closest('button');
      if (e.target === back || btn?.hasAttribute('data-close')) return close(null);
      if (btn?.dataset.name) close(btn.dataset.name);
    });
  });
}

// Switch a workout's exercise to another variation of the same parent.
async function chooseVariation(ei) {
  const ex = activeSession?.exercises[ei];
  if (!ex) return;
  const cur = canonicalName(ex.name), { parent } = familyOf(cur);
  const { names, stats } = await familyMembers(parent);
  const pick = await openVariationSheet(parent, names, stats, cur, CATEGORY_COLORS[ex.category]);
  if (!pick || pick === cur || activeSession?.exercises[ei] !== ex) return;
  let name = pick;
  if (pick === '__new') {
    const v = (prompt('Name the variation, e.g. rope or single arm:', '') || '').replace(/[()]/g, '').trim().slice(0, 40);
    if (!v) return;
    name = names.find(n => familyOf(n).variation.toLowerCase() === v.toLowerCase()) || `${parent} (${v[0].toUpperCase()}${v.slice(1)})`;
    if (name === cur) return;
    await ensureExercisesInRepo([{ name, category: ex.category, logType: ex.logType }]);
  }
  await replaceExercise(ei, name, ex.category);
}

// ── Reorder: a CSS state over the live workout DOM ────────────────────────────
// Deliberately mirrors how focus view works (see "Targeted (focus) view" above):
// the same #awBody markup and the same handlers stay in place, and a class on
// #activeWorkout changes how they present. The previous implementation replaced
// awBody.innerHTML with a separate screen of bare name cards, which meant two full
// teardowns per move, a lost scroll position, and rearranging labels with no sight
// of set counts or what you'd already completed.
//
// While `.reordering` is on, CSS collapses every .ex-block down to its header row,
// so the list is uniform-height (which also makes the drag maths stable) and you
// still see the exercise, its colour, and how far through it you are.
let reordering = false;
let reorderResumeFocus = false;

function exerciseSummary(ex) {
  const total = (ex.sets || []).length;
  const done = (ex.sets || []).filter(s => s.done).length;
  if (!total) return 'no sets';
  return done ? `${total} sets · ${done} done` : `${total} sets`;
}

function enterReorderMode() {
  if (!activeSession?.exercises.length || reordering) return;
  reordering = true;
  try { navigator.vibrate?.(10); } catch (_) {}
  // Focus view gives each block the whole screen, so there is nothing to drag
  // against. Drop to list view for the duration and restore it on exit.
  if (focusView) { reorderResumeFocus = true; setFocusView(false, { persist: false }); }
  document.getElementById('activeWorkout').classList.add('reordering');
  // Wrap each superset's blocks in one .ss-unit so a drag moves the pair together
  // and nothing can be dropped between its members. exitReorderMode re-renders,
  // which removes the wrappers.
  let unit = null, unitGid = null;
  [...awBody.querySelectorAll('.ex-block')].forEach(b => {
    const gid = activeSession.exercises[+b.dataset.ei]?.supersetId || null;
    if (!gid) { unit = unitGid = null; return; }
    if (gid !== unitGid) {
      unit = document.createElement('div');
      unit.className = 'ss-unit';
      b.before(unit);
      unitGid = gid;
    }
    unit.appendChild(b);
  });
  awBody.querySelectorAll('.ex-block').forEach(b => {
    const ex = activeSession.exercises[+b.dataset.ei];
    const sum = b.querySelector('.ex-reorder-sum');
    if (ex && sum) sum.textContent = exerciseSummary(ex);
  });
}

// Each drop already committed through commitReorderFromDOM, so exiting is purely
// presentational plus one rebuild to resync the data-ei on every nested control.
function exitReorderMode() {
  if (!reordering) return;
  reordering = false;
  document.getElementById('activeWorkout').classList.remove('reordering');
  renderActiveSession();
  if (reorderResumeFocus) { reorderResumeFocus = false; setFocusView(true, { persist: false }); }
}

document.getElementById('reorderDoneBtn').onclick = exitReorderMode;

// Where "do this next" would land exercise `ei`: straight after the last exercise
// you've actually worked. Its own completed sets don't count — otherwise the lift
// you just finished would anchor on itself and get shoved to the end. The returned
// index is a position in the post-move array, so it doubles as the "already there,
// hide the option" test.
// Supersets move as one unit: `ei`'s whole group is lifted out, and it never
// lands inside another group (it goes after that group's last member instead).
function nextSlotFor(ei) {
  const list = activeSession?.exercises || [];
  const [a, b] = supersetRange(ei);
  let lastDone = -1;
  list.forEach((ex, i) => { if ((i < a || i > b) && (ex.sets || []).some(s => s.done)) lastDone = i; });
  if (lastDone >= 0) lastDone = supersetRange(lastDone)[1];
  return lastDone > b ? lastDone - (b - a) : lastDone + 1;
}

// The reorder people actually want mid-session, and it needs no drag at all.
function moveExerciseNext(ei) {
  const list = activeSession?.exercises || [];
  if (ei < 0 || ei >= list.length) return;
  const to = nextSlotFor(ei);
  const [a, b] = supersetRange(ei);
  if (to === a) return;
  const items = list.splice(a, b - a + 1);
  list.splice(to, 0, ...items);
  normalizeSupersets();
  renderActiveSession();
  saveSoon();
  try { navigator.vibrate?.(10); } catch (_) {}
}

// ── Touch gestures: swipe on set rows, long-press on exercise headers,
//    drag in reorder mode. Pointer events only; touch-action does the rest. ────
// ── Set-row swipe gestures (work anywhere on the row, including the inputs) ────
// Taps still focus inputs; a clear horizontal drag becomes a swipe. Swipe left
// past threshold deletes the set (slide-out); swipe right toggles a drop set.
const gesture = { active: false };
let longPressTimer = null;
const SWIPE = { DECIDE: 10, DELETE: 72, DROP: 58, HINT: 22, MAX: 130 };

awBody.addEventListener('pointerdown', e => {
  if (reordering) {
    const card = e.target.closest('.ex-block');
    if (card) startReorderDrag(e, card);
    return;
  }
  const header = e.target.closest('.ex-block-header');
  if (header && !e.target.closest('button')) {
    // The hold both enters reorder and picks the block up, so one continuous
    // gesture does the whole job — no lifting off and pressing again.
    const block = header.closest('.ex-block');
    const { pointerId, clientY } = e;
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      gesture.active = false;               // the hold won, so cancel any set-row swipe
      enterReorderMode();
      if (block?.isConnected) startReorderDrag({ pointerId, clientY }, block);
    }, 400);
  }
  const row = e.target.closest('.set-row');
  // Allow swipe to begin on inputs too — only the check button is excluded so
  // its completion tap is never hijacked.
  if (!row || e.target.closest('.set-check') || row.classList.contains('removing')) return;
  Object.assign(gesture, {
    active: true, row, startX: e.clientX, startY: e.clientY,
    pointerId: e.pointerId, decided: false, horizontal: false, dx: 0,
    onInput: !!e.target.closest('.set-input'),
  });
});

awBody.addEventListener('pointermove', e => {
  if (longPressTimer !== null) {
    if (Math.abs(e.movementX || 0) > 8 || Math.abs(e.movementY || 0) > 8) { clearTimeout(longPressTimer); longPressTimer = null; }
  }
  if (!gesture.active) return;
  const dx = e.clientX - gesture.startX;
  const dy = e.clientY - gesture.startY;
  if (!gesture.decided && (Math.abs(dx) > SWIPE.DECIDE || Math.abs(dy) > SWIPE.DECIDE)) {
    gesture.decided = true;
    gesture.horizontal = Math.abs(dx) > Math.abs(dy) * 1.2;
    if (gesture.horizontal) {
      try { gesture.row.setPointerCapture?.(gesture.pointerId); } catch(_) {}
      if (gesture.onInput) document.activeElement?.blur?.();   // drop the caret when a swipe wins
      gesture.row.classList.add('snapping');                    // ensure no transition lag mid-drag
      gesture.row.classList.remove('snapping');
    } else {
      gesture.active = false;                                   // vertical → let the list scroll
      return;
    }
  }
  if (gesture.decided && gesture.horizontal) {
    // light resistance past MAX so it never flies off
    let d = dx;
    if (Math.abs(d) > SWIPE.MAX) d = Math.sign(d) * (SWIPE.MAX + (Math.abs(d) - SWIPE.MAX) * 0.25);
    gesture.dx = d;
    gesture.row.style.transform = `translateX(${d}px)`;
    gesture.row.classList.toggle('swipe-del',  d <= -SWIPE.HINT);
    gesture.row.classList.toggle('swipe-drop', d >=  SWIPE.HINT);
    if (e.cancelable) e.preventDefault();
  }
});

function endSwipe(e) {
  clearTimeout(longPressTimer); longPressTimer = null;
  if (!gesture.active) return;
  const { row, dx, horizontal } = gesture;
  gesture.active = false;
  if (!horizontal) return;
  row.classList.remove('swipe-del', 'swipe-drop');
  const ei = row.dataset.ei, setId = row.dataset.setId;

  if (e.type !== 'pointercancel' && dx <= -SWIPE.DELETE) {
    slideOutDelete(row, ei, setId);
    return;
  }
  if (e.type !== 'pointercancel' && dx >= SWIPE.DROP) {
    toggleDropSet(ei, setId);
  }
  snapBack(row);
}
awBody.addEventListener('pointerup', endSwipe);
awBody.addEventListener('pointercancel', endSwipe);

function snapBack(row) {
  row.classList.add('snapping');
  row.style.transform = '';
  setTimeout(() => row.classList.remove('snapping'), 200);
}

function slideOutDelete(row, ei, setId) {
  row.classList.add('removing');
  row.style.transform = 'translateX(-110%)';
  setTimeout(() => deleteSet(ei, setId), 210);
}

// Reorder dragging. Operates directly on the live .ex-block list inside awBody —
// the blocks are collapsed to header rows by the `.reordering` CSS state, so they
// are uniform height and the midpoint maths below stays well-behaved.
// `touch-action` is latched by the browser at touch-down, so turning the
// reordering class (and its touch-action:none) on midway through a long-press is
// too late — the gesture is already earmarked for scrolling and the pointer gets
// cancelled the moment the finger moves. A non-passive touchmove guard is the only
// thing that reliably keeps the gesture ours; it's scoped to an active drag so
// ordinary scrolling in reorder mode is untouched.
let dragActive = false;
awBody.addEventListener('touchmove', e => { if (dragActive) e.preventDefault(); }, { passive: false });

// Listeners go on window, not the card: reordering the list moves the card in the
// DOM, which drops pointer capture, and the pointerup then never reaches it —
// leaving the drag stuck mid-flight with nothing committed. Window listeners plus
// viewport-relative clientY are immune to the card moving under them.
function startReorderDrag(e, block) {
  const list = awBody;
  const card = block.closest('.ss-unit') || block;   // supersets drag as one unit
  const pid = e.pointerId;
  dragActive = true;
  card.classList.add('dragging');

  // Auto-scroll when the finger nears either end of the scroller, otherwise a
  // block can't be dragged past the fold in a workout with more than a few
  // exercises. Runs off rAF so the speed is frame-rate independent.
  const EDGE = 72, MAX_SPEED = 14;
  let edgeY = null, edgeRAF = null;
  const edgeTick = () => {
    edgeRAF = null;
    if (edgeY == null) return;
    const r = awBody.getBoundingClientRect();
    let dy = 0;
    if (edgeY < r.top + EDGE)         dy = -MAX_SPEED * Math.min(1, (r.top + EDGE - edgeY) / EDGE);
    else if (edgeY > r.bottom - EDGE) dy =  MAX_SPEED * Math.min(1, (edgeY - (r.bottom - EDGE)) / EDGE);
    if (dy) {
      const before = awBody.scrollTop;
      awBody.scrollTop += dy;
      if (awBody.scrollTop !== before) { anchorY -= (awBody.scrollTop - before); reflow(); }
    }
    edgeRAF = requestAnimationFrame(edgeTick);
  };
  // anchorY maps the finger position to transform:0 (card at its DOM slot). When
  // we reorder in the DOM, the card's natural slot shifts by a row height, so we
  // adjust anchorY by that amount to keep the card glued to the finger — this is
  // what prevents the jump/overlap glitch.
  let anchorY = e.clientY;
  let lastY = e.clientY;

  // Re-place the card relative to its neighbours at the current finger position.
  // Shared by pointermove and the auto-scroll tick, so scrolling under a held
  // finger reorders exactly as dragging does.
  const reflow = () => {
    card.style.transform = `translateY(${lastY - anchorY}px)`;
    const rect = card.getBoundingClientRect();
    const cardMid = rect.top + rect.height / 2;
    for (const other of list.querySelectorAll(':scope > .ex-block, :scope > .ss-unit')) {
      if (other === card) continue;
      const r = other.getBoundingClientRect();
      const otherMid = r.top + r.height / 2;
      const pos = card.compareDocumentPosition(other);
      // dragged above a preceding neighbour → move card up before it
      if (pos & Node.DOCUMENT_POSITION_PRECEDING && cardMid < otherMid) {
        list.insertBefore(card, other);
        anchorY -= r.height;
        card.style.transform = `translateY(${lastY - anchorY}px)`;
        try { navigator.vibrate?.(8); } catch (_) {}
        break;
      }
      // dragged below a following neighbour → move card down after it
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING && cardMid > otherMid) {
        other.after(card);
        anchorY += r.height;
        card.style.transform = `translateY(${lastY - anchorY}px)`;
        try { navigator.vibrate?.(8); } catch (_) {}
        break;
      }
    }
  };

  const move = ev => {
    if (ev.pointerId !== pid) return;
    if (ev.cancelable) ev.preventDefault();
    lastY = ev.clientY;
    edgeY = ev.clientY;
    if (edgeRAF == null) edgeRAF = requestAnimationFrame(edgeTick);
    reflow();
  };
  const up = ev => {
    if (ev && ev.pointerId !== pid) return;
    dragActive = false;
    edgeY = null;
    if (edgeRAF != null) { cancelAnimationFrame(edgeRAF); edgeRAF = null; }
    card.classList.add('snapback');
    card.style.transform = '';
    card.classList.remove('dragging');
    setTimeout(() => card.classList.remove('snapback'), 150);
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    commitReorderFromDOM();
  };
  window.addEventListener('pointermove', move, { passive: false });
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
}

// Persist the current DOM order into activeSession without a re-render: the
// blocks keep their original data-ei until the mode exits, so several drags can
// be chained before anything is rebuilt.
function commitReorderFromDOM() {
  const blocks = [...awBody.querySelectorAll('.ex-block')];
  const order = blocks.map(b => parseInt(b.dataset.ei));
  if (order.length !== activeSession?.exercises.length || order.some(i => !Number.isInteger(i))) return;
  const next = order.map(i => activeSession.exercises[i]);
  activeSession.exercises = next;
  blocks.forEach((b, i) => { b.dataset.ei = i; });   // DOM order is now canonical
  normalizeSupersets();
  saveSoon();
}

// ── Finish workout ────────────────────────────────────────────────────────────
document.getElementById('awFinishBtn').onclick = () => {
  if (!activeSession) return;
  if (routineMode) {
    if (activeSession.exercises.length === 0) { cancelWorkout(); return; }
    openSaveTemplateModal();
    return;
  }
  if (activeSession.exercises.length === 0) { cancelWorkout(); return; }
  showWorkoutSummary();
};

function finishWarnings() {
  const warnings = [];
  let incomplete = 0, empty = 0, suspect = 0;
  for (const ex of activeSession.exercises) {
    const done = ex.sets.filter(s => s.done);
    if (!done.length) { empty++; continue; }
    incomplete += ex.sets.length - done.length;
    const best = recordOf(ex.name)?.maxWeight || 0;
    for (const s of done) {
      if (best > 0 && s.weight > best * 2) suspect++;
    }
  }
  if (empty)      warnings.push(`${empty} exercise${empty>1?'s':''} with no completed sets`);
  if (incomplete) warnings.push(`${incomplete} set${incomplete>1?'s':''} not checked off`);
  if (suspect)    warnings.push(`${suspect} set${suspect>1?'s':''} with an unusually heavy weight — typo?`);
  return warnings;
}

async function showWorkoutSummary() {
  // The rest timer keeps running behind the summary: tapping outside it goes back
  // to the workout, and that used to come back with the timer gone. Save/discard
  // stop it (saveWorkout / cancelWorkout).
  refreshAllPBs();   // ensure the PB count reflects the final, corrected numbers
  const title = document.getElementById('awTitle').value.trim() || 'Workout';
  activeSession.title = title;

  const doneSets = activeSession.exercises.flatMap(e => e.sets.filter(s => s.done));
  const volume   = doneSets.reduce((s, set) => s + (set.weight || 0) * (set.reps || 1), 0);
  const durSecs  = sessionSecsNow();
  const pbs      = activeSession.pbs || [];
  const pbCount  = pbs.length;

  // ── Header: PBs lead; fall back to the routine name when there are none ──────
  const dateStr = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  const headTitle = pbCount ? `${pbCount} personal best${pbCount > 1 ? 's' : ''}` : esc(title);
  const badge = pbCount
    ? `<div class="summary-badge">${icon('trophy', { size: 24 })}</div>`
    : `<div class="summary-badge ok">${icon('check', { size: 24 })}</div>`;
  document.getElementById('summaryHeader').innerHTML = `
    ${badge}
    <div class="summary-htext">
      <div class="summary-title">${headTitle}</div>
      <div class="summary-date">${esc(title)} · ${dateStr}</div>
    </div>`;

  // ── PB list: one row per PB, {kg}×{reps} + est. 1RM / heaviest-ever delta ────
  document.getElementById('summaryPBs').innerHTML = pbCount ? `
    <div class="summary-pbs">
      ${pbs.map(p => {
        const baseMax = recordOf(p.exercise)?.maxWeight || 0;
        const delta = p.type === 'weight' && baseMax > 0 ? Math.round(p.weight - baseMax) : 0;
        const suffix = delta > 0 ? `+${delta} kg` : `est. 1RM ${p.est} kg`;
        return `<div class="summary-pb-row">
          <span class="summary-pb-name">${esc(p.exercise)}</span>
          <span class="summary-pb-val">${fmtKg(p.weight)} × ${p.reps} <span class="sub">· ${suffix}</span></span>
        </div>`;
      }).join('')}
    </div>
    <button class="stats-link" id="summaryPrLink" style="margin-top:-4px">View on your PR timeline ${icon('arrow-right', { size: 14 })}</button>` : '';

  // ── Three stat boxes (PB box dropped — PBs now lead) ─────────────────────────
  document.getElementById('summaryStats').innerHTML = `
    <div class="stat-box"><div class="stat-val">${fmtTime(durSecs)}</div><div class="stat-label">Duration</div></div>
    <div class="stat-box"><div class="stat-val">${doneSets.length}</div><div class="stat-label">Sets</div></div>
    <div class="stat-box"><div class="stat-val">${Math.round(volume).toLocaleString()}</div><div class="stat-label">Volume kg</div></div>
  `;

  const warnings = finishWarnings();
  const warnIcon = `<span style="color:var(--amber);display:inline-flex;vertical-align:-0.2em;margin-right:4px">${icon('triangle-alert', { size: 15 })}</span>`;
  document.getElementById('summaryWarnings').innerHTML = warnings.length
    ? `<div class="summary-warn-box">${warnings.map(w => warnIcon + esc(w)).join('<br>')}<br><span>Check before saving, or save anyway.</span></div>`
    : '';

  // ── vs. your last {routine}: volume + duration deltas ────────────────────────
  const sessions = await loadSessions();
  const last = sessions.find(s => (s.title || '') === title);
  let compareHTML = '';
  if (last) {
    const lastVol = (last.exercises || []).flatMap(e => (e.sets || []).filter(st => st.done))
      .reduce((a, st) => a + (st.weight || 0) * (st.reps || 1), 0);
    const volDelta = Math.round(volume - lastVol);
    const durDelta = durSecs - (last.duration || 0);
    const volStr = `${volDelta >= 0 ? '+' : '−'}${Math.abs(volDelta).toLocaleString()} kg`;
    const durStr = last.duration ? `${durDelta >= 0 ? '+' : '−'}${fmtTime(Math.abs(durDelta))}` : '—';
    compareHTML = `
      <div class="summary-compare">
        <div class="summary-compare-rule">vs. your last ${esc(title)}</div>
        <div class="summary-compare-figs">
          <div class="summary-compare-fig"><div class="cf-val${volDelta > 0 ? ' up' : ''}">${volStr}</div><div class="cf-lbl">Volume</div></div>
          <div class="summary-compare-fig"><div class="cf-val">${durStr}</div><div class="cf-lbl">Duration</div></div>
        </div>
      </div>`;
  }
  document.getElementById('summaryCompare').innerHTML = compareHTML;

  // ── Coach note: top-set-vs-rep-range check (skip if nothing to say) ──────────
  const note = summaryCoachNote();
  document.getElementById('summaryCoachNote').innerHTML = note
    ? `<div class="summary-coach">${icon('bot', { size: 17 })}<div class="summary-coach-body">${esc(note)}</div></div>`
    : '';

  document.getElementById('workoutSummary').classList.add('visible');
  {
    const sum = document.getElementById('workoutSummary');
    sum.querySelectorAll('.summary-pb-row').forEach((r, i) => r.style.setProperty('--mi', i));
    countUpAll(sum, '#summaryStats .stat-val');
    const badge = sum.querySelector('.summary-badge:not(.ok)');
    if (badge && sum.querySelector('.summary-pb-row')) setTimeout(() => sparks(badge), 380);
  }
  // Save, then jump to the PR timeline in Progress (the PB you just set leads it).
  document.getElementById('summaryPrLink')?.addEventListener('click', () => {
    document.getElementById('saveBtn').click();
    setTimeout(() => { statsView = 'training'; document.querySelector('.tab[data-tab="Stats"]').click(); }, 80);
  });
}

// Generate one actionable sentence from the top working set vs. its rep-range
// target — reuses the ranges already resolved onto each exercise. Returns '' if
// nothing stands out (so the card is dropped).
function summaryCoachNote() {
  for (const ex of activeSession.exercises) {
    const range = ex.repRange || resolveRepRange(ex);
    if (!range || !range.min || !range.max) continue;
    const working = workingSetsOf(ex).filter(s => s.done && (s.weight || 0) > 0 && s.type !== 'warmup' && s.type !== 'dropset');
    if (!working.length) continue;
    const top = working.reduce((a, b) => (b.weight > a.weight ? b : a));
    if ((top.reps || 0) > range.max + 1) {
      return `${ex.name}: your top set hit ${top.reps} reps, above the ${range.min}–${range.max} target — add weight next time to stay in range.`;
    }
    if ((top.reps || 0) > 0 && top.reps < range.min) {
      return `${ex.name}: your top set landed at ${top.reps} reps, under the ${range.min}–${range.max} target — drop the load a touch next time.`;
    }
  }
  return '';
}

function handleSummaryBgClick(e) {
  if (e.target === document.getElementById('workoutSummary')) {
    // Tap outside = go back to the workout, not lose it
    document.getElementById('workoutSummary').classList.remove('visible');
  }
}

document.getElementById('saveBtn').onclick    = saveWorkout;
document.getElementById('discardBtn').onclick = () => { if (confirm('Discard this workout? All logged sets will be lost.')) cancelWorkout(); };

// Pass { endMs } to save a workout that was left open: it ends at the last
// activity rather than now (so the duration isn't hours of idle phone time).
async function saveWorkout(opts) {
  const endMs = typeof opts?.endMs === 'number' ? opts.endMs : null;
  releaseWakeLock();
  skipRest();
  // Backfill: a workout logged for a past day via the calendar saves to that
  // date with a neutral noon timestamp and 0 duration (both editable after).
  const isBackfill = !!backfillDate;
  const dateStr = isBackfill ? backfillDate : localYMD();
  const session = {
    ...activeSession,
    title:     document.getElementById('awTitle').value.trim() || 'Workout',
    date:      endMs && !isBackfill ? localYMD(new Date(sessionStartMs || endMs)) : dateStr,
    startTime: isBackfill ? `${dateStr}T12:00:00` : activeSession.startTime,
    endTime:   isBackfill ? `${dateStr}T12:00:00` : new Date(endMs || Date.now()).toISOString(),
    duration:  isBackfill ? 0 : endMs ? Math.max(0, Math.floor((endMs - sessionStartMs) / 1000)) : sessionSecsNow(),
    // Strip transient/derived fields — prevPerf/prevSets were only ghosting aids
    // for the live editor and would otherwise bloat every saved session forever.
    // Strip transient/derived fields. `carriedNote` (last session's note, shown
    // once) is intentionally dropped so a note surfaces for exactly one session
    // and never propagates further — only a note you type this session persists.
    exercises: activeSession.exercises.map(({ prevPerf, prevSets, carriedNote, planned, cardioPlans, ...e }) => ({
      ...e,
      // Live-editor fields go; the targets shown for each set are kept as
      // targetWeight/targetReps so a planned-vs-done comparison survives.
      sets: e.sets.map(({ touched, tW, tR, tD, tW2, tR2, ...s }) => ({ ...s, ...(tW ? { targetWeight: tW } : {}), ...(tR ? { targetReps: tR } : {}), ...(tD ? { targetDuration: tD } : {}) })),
    })),
  };
  await ensureExercisesInRepo(session.exercises);   // catalogue anything new
  await db.set(STORE, 'session-' + session.id, session);
  invalidateSessions();
  await clearActiveSessionStore();
  backfillDate = null;
  closeFocusMode();
  document.getElementById('workoutSummary').classList.remove('visible');
  document.getElementById('activeWorkout').classList.remove('visible');
  unfitActiveWorkout();
  activeSession = null;
  document.getElementById('miniBar').classList.remove('visible');
  renderDashboard();
  renderHistory();   // so a backfilled (past-dated) workout shows up immediately
  renderStats();     // refresh the calendar + charts too
  db.backup();       // mirror the new session up (self-healing background push)
}

function cancelWorkout() {
  releaseWakeLock();
  skipRest();
  const reopen = routineMode ? workoutEditTarget?.splitId : null;
  routineMode = false;
  workoutEditTarget = null;
  backfillDate = null;
  activeSession = null;
  clearActiveSessionStore();
  closeFocusMode();
  document.getElementById('workoutSummary').classList.remove('visible');
  document.getElementById('activeWorkout').classList.remove('visible');
  unfitActiveWorkout();
  document.getElementById('miniBar').classList.remove('visible');
  if (reopen) openSplitEditor(reopen);   // back to the split the workout editor came from
}

// ── Rest-end chime (Web Audio — mixes with your music) ───────────────────────
// Web Audio LAYERS the beep over whatever else is playing (Spotify/Apple Music
// keep going) instead of taking over playback. Trade-off: iOS silences Web Audio
// when the physical ringer switch is on SILENT. Since you train with music
// playing, the phone isn't on silent — so the alarm both sounds and mixes. (An
// <audio>-element alarm plays through the silent switch but PAUSES your music;
// iOS gives web pages no way to make that session mix, so it's a hard either/or.
// A settings toggle can offer both modes if wanted.) Neither can play while the
// PWA is fully backgrounded; the chime then fires on return if rest elapsed hidden.
let audioCtx = null;
let audioKeepAlive = null;   // silent oscillator that stops iOS suspending the context
// Keep the AudioContext RUNNING for the whole session. The chime was flaky
// because iOS auto-suspends an idle context within seconds, so by the time a
// 60–180s rest ends the context is asleep — and resuming from a timer (not a
// tap) is unreliable on iOS, so the beep was sometimes silent, and when it did
// resume late the notes got scheduled in the past and played partially (the
// "different volume"). A permanent near-silent oscillator holds the context
// open so every chime fires immediately at a consistent level.
function startAudioKeepAlive() {
  if (!audioCtx || audioKeepAlive) return;
  try {
    const osc = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    g.gain.value = 0.0001;           // inaudible, but enough to keep the graph active
    osc.frequency.value = 30;
    osc.connect(g).connect(audioCtx.destination);
    osc.start();
    audioKeepAlive = osc;
  } catch (_) {}
}
function unlockAudio() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state !== 'running') audioCtx.resume();
    startAudioKeepAlive();
  } catch (_) {}
}
function playChime() {
  if (!audioCtx) return;
  const play = () => {
    try {
      const master = audioCtx.createGain();
      master.gain.value = 0.9;         // fixed level — no compressor, so it's the same every time
      master.connect(audioCtx.destination);

      // Small look-ahead so the FIRST note is never scheduled in the past (which
      // is what clipped the chime after a late resume). Everything is relative to it.
      const now = audioCtx.currentTime + 0.06;
      const beeps = [0, 0.16, 0.32, 0.62, 0.78, 0.94]; // two triads
      const freqs = [988, 1319, 1568, 988, 1319, 1568];
      beeps.forEach((offset, i) => {
        const t = now + offset;
        ['sine', 'square'].forEach(type => {
          const osc = audioCtx.createOscillator();
          const g = audioCtx.createGain();
          osc.type = type;
          osc.frequency.value = freqs[i];
          const peak = type === 'square' ? 0.28 : 0.6;
          g.gain.setValueAtTime(0.0001, t);
          g.gain.exponentialRampToValueAtTime(peak, t + 0.01);
          g.gain.exponentialRampToValueAtTime(0.0008, t + 0.14);
          osc.connect(g).connect(master);
          osc.start(t);
          osc.stop(t + 0.16);
        });
      });
    } catch (_) {}
  };
  try {
    // Keep-alive normally means it's already running; resume() is a belt-and-braces
    // fallback (e.g. returning from background) — schedule only once it's actually running.
    if (audioCtx.state === 'running') play();
    else audioCtx.resume().then(play).catch(() => {});
  } catch (_) {}
}

// ── Rest timer (timestamp-based; survives backgrounding & reload) ────────────
// An interval session runs on the rest bar: hard → easy → next round, ticking each
// round as its hard part ends. ivl = { exId, setId, phase, label } while running.
// Each phase starts exactly where the last one ended, so time spent with the app
// in the background is caught up on return.
let ivl = null;
let restLabel = 'Rest';

function toggleIntervals(ei) {
  const ex = activeSession?.exercises[ei];
  if (!ex) return;
  if (ivl?.exId === ex.id) { skipRest(); return; }
  unlockAudio();
  startHard(ex, Date.now());
}
function startHard(ex, at) {
  const set = ex.sets.find(s => !s.done);
  if (!set) return false;
  const label = `Hard ${ex.sets.indexOf(set) + 1}/${ex.sets.length}`;
  startRest(set.duration || set.tD || DEFAULT_WORK, ex.name, { at, label, run: { exId: ex.id, setId: set.id, phase: 'hard', label } });
  return true;
}
function startEasy(ex, set, at) {
  const label = `Easy ${ex.sets.indexOf(set) + 1}/${ex.sets.length}`;
  if ((ex.restTime ?? 60) > 0) startRest(ex.restTime ?? 60, ex.name, { at, label, run: { exId: ex.id, setId: set.id, phase: 'easy', label } });
  else if (!startHard(ex, at)) skipRest();
}
// End the current phase at `at` and start the next. False when nothing is left.
function advanceIntervals(at) {
  const ei = (activeSession?.exercises || []).findIndex(x => x.id === ivl?.exId);
  const ex = activeSession?.exercises[ei];
  if (!ex) return false;
  const set = ex.sets.find(s => s.id === ivl.setId);
  if (ivl.phase === 'hard' && set && !set.done) {
    const row = awBody.querySelector(`.set-row[data-set-id="${set.id}"]`);
    if (!row) return false;
    if (!set.touched?.time) {   // log what was done: skipping early or adding 15 s counts
      set.duration = Math.max(1, Math.round(restTotalSecs - Math.max(0, restEndsAt - at) / 1000));
      const i = row.querySelector('[data-field="time"]'); if (i) i.value = fmtDuration(set.duration);
    }
    toggleSetDone(ei, set.id, row, at);   // starts the easy part
    saveActiveSession();   // now, not in a second: the rest bar's state is already stored and the two must agree
    return !(ivl?.phase === 'hard' && ivl.setId === set.id);   // supersetted mid-run: its own rest rules apply
  }
  return startHard(ex, at);
}
function syncIntervalButtons() {
  awBody.querySelectorAll('.ivl-start').forEach(b => {
    const ex = activeSession?.exercises[b.dataset.ei];
    if (!ex) return;
    const left = ex.sets.filter(s => !s.done), on = ivl?.exId === ex.id;
    const secs = left.reduce((a, s) => a + (s.duration || s.tD || DEFAULT_WORK) + (ex.restTime ?? 60), 0);
    b.hidden = !left.length && !on;
    b.classList.toggle('on', on);
    b.innerHTML = on ? `${icon('x', { size: 15 })} Stop timer` : `${icon('timer', { size: 15 })} Start ${left.length} round${left.length === 1 ? '' : 's'} · ${fmtTime(secs)}`;
  });
}

function startRest(secs = 60, exName = '', { at = Date.now(), label = 'Rest', run = null } = {}) {
  if (secs <= 0) { skipRest(); return; }
  ivl = run;
  restLabel = label;
  clearInterval(restTimer);
  restEndsAt = at + secs * 1000;
  restTotalSecs = secs;
  restFiredChime = false;
  restExNameForNotif = exName;
  maybeAskNotifyPermission();   // one-time, on this user gesture (checking a set)
  saveRest();
  const bar = document.getElementById('restBar');
  bar.classList.add('visible');
  bar.classList.remove('flash', 'done-state');
  showRestName();
  syncIntervalButtons();
  restTimer = setInterval(tickRest, 250);   // before the tick: a phase already over starts the next one's timer
  tickRest();
}
function saveRest() {
  db.set(STORE, 'active-rest', { endsAt: restEndsAt, totalSecs: restTotalSecs, exName: restExNameForNotif, label: restLabel, ivl });
}
function showRestName() {
  document.getElementById('restBarName').textContent = restExNameForNotif ? `${restLabel} — ${restExNameForNotif}` : restLabel;
  document.getElementById('restBar').classList.toggle('hard', ivl?.phase === 'hard');
}

const restDoneText = () => restLabel === 'Easy' ? 'Easy done — next round!' : 'Rest done — next set!';
function tickRest() {
  if (!restEndsAt) return;
  const remaining = Math.ceil((restEndsAt - Date.now()) / 1000);
  updateRestDisplay(remaining);
  if (remaining <= 0) finishRest();
}

function finishRest() {
  if (restFiredChime) return;
  restFiredChime = true;
  clearInterval(restTimer);
  const wasIvl = ivl, endedAt = restEndsAt;
  if (ivl && advanceIntervals(endedAt)) {
    if (Date.now() - endedAt < 3000) {   // stay quiet for phases that passed in the background
      playChime();
      try { navigator.vibrate?.([300,120,300]); } catch(_) {}
      notifyRestDone();
    }
    return;
  }
  ivl = null;
  updateRestDisplay(0);
  const bar = document.getElementById('restBar');
  if (bar) {
    bar.classList.remove('hard');
    bar.classList.add('flash', 'done-state');            // pulses until dismissed
    document.getElementById('restBarName').innerHTML = `${icon('circle-check', { size: 15 })} ${wasIvl ? 'Intervals done' : restDoneText()}`;
  }
  syncIntervalButtons();
  playChime();
  try { navigator.vibrate?.([300,120,300,120,300]); } catch(_) {}
  notifyRestDone();
  // NB: intentionally NOT auto-dismissed — the bar stays visible/pulsing until
  // the user hits Skip or checks off the next set (which restarts the timer).
}

// ── Background rest alert (#8) ────────────────────────────────────────────────
// The Web Audio chime can't play while the app is backgrounded; a SILENT
// notification (+ vibration on Android) alerts you between sets without touching
// the audio session, so your music keeps playing. iOS PWAs show the banner but
// don't vibrate. Fires only when the page is hidden and permission is granted.
let restExNameForNotif = '';
function maybeAskNotifyPermission() {
  try {
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  } catch (_) {}
}
function notifyRestDone() {
  try {
    if (document.visibilityState !== 'hidden') return;   // foreground → the chime already fired
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const n = new Notification(ivl ? ivl.label : 'Rest done — next set', {
      body: ivl ? restExNameForNotif : restExNameForNotif ? `${restExNameForNotif} · time to lift` : 'Time for your next set',
      tag: 'arc-rest', renotify: true, silent: true,   // silent → never interrupts music
      vibrate: [300, 120, 300],
    });
    n.onclick = () => { try { window.focus(); n.close(); } catch (_) {} };
  } catch (_) {}
}

function updateRestDisplay(remaining) {
  const el = document.getElementById('restBarCount');
  if (!el) return;
  const r = Math.max(0, remaining);
  el.textContent = fmtTime(r);
  el.className = 'rest-bar-count' + (r <= 0 ? ' done' : r <= 10 ? ' low' : '');
  const fill = document.getElementById('restBarFill');
  if (fill && restTotalSecs > 0) {
    fill.style.width = `${Math.max(0, Math.min(100, (r / restTotalSecs) * 100))}%`;
  }
}

function skipRest() {
  clearInterval(restTimer);
  restEndsAt = null;
  ivl = null;
  syncIntervalButtons();
  const bar = document.getElementById('restBar');
  bar?.classList.remove('visible', 'flash', 'done-state', 'hard');
  db.set(STORE, 'active-rest', null);
}

function bumpRest(delta) {
  if (!restEndsAt) return;
  restEndsAt = Math.max(Date.now() + 1000, restEndsAt + delta * 1000);
  restTotalSecs = Math.max(restTotalSecs + delta, 1);
  restFiredChime = false;
  saveRest();
  // +15 on a finished rest restarts the countdown — drop the done styling with it.
  const bar = document.getElementById('restBar');
  if (bar?.classList.contains('done-state')) {
    bar.classList.remove('flash', 'done-state');
    showRestName();
    clearInterval(restTimer);
    restTimer = setInterval(tickRest, 250);
  }
  tickRest();
}

function resumeRestFromDb(saved) {
  if (!saved?.endsAt) return;
  restTotalSecs = saved.totalSecs || 60;
  restExNameForNotif = saved.exName || '';
  restLabel = saved.label || 'Rest';
  ivl = saved.ivl || null;
  if (saved.endsAt > Date.now() || ivl) {
    restEndsAt = saved.endsAt;
    restFiredChime = false;
    const bar = document.getElementById('restBar');
    bar.classList.add('visible');
    showRestName();
    syncIntervalButtons();
    clearInterval(restTimer);
    restTimer = setInterval(tickRest, 250);
    tickRest();
  } else {
    // Ended while the app was closed (iOS often kills a backgrounded PWA). Show
    // the done state like a live timer would — it stays until Skip or the next
    // set — but only chime if it ended moments ago.
    restEndsAt = saved.endsAt;
    document.getElementById('restBar').classList.add('visible');
    if (Date.now() - saved.endsAt < 60_000) finishRest();
    else {
      restFiredChime = true;
      clearInterval(restTimer);
      updateRestDisplay(0);
      document.getElementById('restBar').classList.add('done-state');
      document.getElementById('restBarName').innerHTML = `${icon('circle-check', { size: 15 })} ${restDoneText()}`;
    }
  }
}

// ── Auto cloud backup (throttled) ─────────────────────────────────────────────
// Mirror local → cloud on app open and on resume, at most once per window. This
// is cheap and safe: db.backup() is upsert-only (it never deletes), so it can't
// wipe the cloud even if it somehow ran mid-restore — the throttle just avoids
// needless network calls. ~6h means a couple of automatic backups a day plus one
// every time you open the app after a gap, with no button to remember.
const AUTO_BACKUP_MS = 6 * 60 * 60 * 1000;
async function autoBackupIfStale() {
  try {
    const last = +(localStorage.getItem('arc-last-backup') || 0);
    if (Date.now() - last < AUTO_BACKUP_MS) return;
    await restore.catch(() => {});   // never race the initial restore (post-login pull included)
    // 0 rows = no session or every batch failed; don't mark it done, retry next open.
    if (await db.backup()) localStorage.setItem('arc-last-backup', String(Date.now()));
  } catch (_) { /* offline / no session — try again next open */ }
}

// ── Visibility: the app coming back from background ───────────────────────────
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    if (activeSession) saveActiveSession(); // flush — beforeunload is unreliable on iOS
    return;
  }
  // visible again
  maybeAutoFinishIdle();   // left open for hours → save it rather than resume stale
  if (activeSession) {
    acquireWakeLock(); // iOS silently releases it on hide
    try { if (audioCtx && audioCtx.state !== 'running') audioCtx.resume(); } catch (_) {}
    startAudioKeepAlive();   // re-arm in case the context was torn down while hidden
  }
  if (restEndsAt) {
    if (Date.now() >= restEndsAt) finishRest();
    else tickRest();
  }
  db.flush();            // retry any write that didn't reach the cloud (e.g. logged offline)
  autoBackupIfStale();   // resumed after a gap — mirror up if due
});

// expose to HTML
// Skip during intervals moves on to the next part; anywhere else it ends the rest.
window.skipRest = () => { if (!(ivl && restEndsAt && advanceIntervals(Date.now()))) skipRest(); };
window.bumpRest = bumpRest;
window.handleSummaryBgClick = handleSummaryBgClick;
window.openActiveWorkout = openActiveWorkout;

// ── Exercise picker (also handles replace mode) ───────────────────────────────
let epFilter = 'All';
let epReplaceEi = null; // when set, picking replaces instead of appends

async function getAllExercises() {
  const custom = (await db.get(STORE, 'exercises-custom')) || [];
  // Apply any library edits to the built-in list (category / tracking type).
  const builtin = EXERCISES.map(e => {
    const ov = exOverrides[e.name];
    if (!ov) return e;
    const merged = { ...e };
    if (ov.category && CATEGORIES.includes(ov.category)) merged.category = ov.category;
    if (ov.logType && LOGTYPES[ov.logType]) merged.logType = ov.logType;
    return merged;
  });
  return [...builtin, ...custom.map(e => ({ ...e, custom: true }))];
}

// The library with every name folded onto its identity: one entry each, even when
// only a duplicate name of it is in the library.
function identityLibrary(all) {
  const out = new Map();
  for (const e of all) if (canonicalName(e.name) === e.name) out.set(e.name, e);
  for (const e of all) {
    const c = canonicalName(e.name);
    if (!out.has(c)) out.set(c, { ...e, name: c });
  }
  return [...out.values()];
}

// Load the built-in library overrides into the module cache. Called at init
// before the first render so resolveLogType/resolveCategory see them, and again
// after each edit so they stay current.
async function loadExOverrides() {
  exOverrides = (await db.get(STORE, 'exercises-overrides')) || {};
  return exOverrides;
}

document.getElementById('awAddExBtn').onclick   = () => openExPicker();
document.getElementById('epCancel').onclick     = closeExPicker;

function openExPicker(opts = {}) {
  epFilter = 'All';
  epReplaceEi = opts.replaceEi ?? null;
  document.getElementById('epSearch').value = '';
  document.getElementById('epSearch').placeholder = epReplaceEi !== null
    ? 'Search all exercises…'
    : 'Search exercises…';
  document.getElementById('exercisePicker').classList.add('visible');
  renderExPicker();
  setTimeout(() => document.getElementById('epSearch').focus(), 150);
}

function closeExPicker() {
  epReplaceEi = null;
  document.getElementById('epReplaceHead').style.display = 'none';
  document.getElementById('exercisePicker').classList.remove('visible');
}

document.getElementById('epSearch').oninput = renderExPicker;

// Generic, honest per-category note for swap mode — a mechanical hint, not
// fabricated per-exercise copy (the design flags swapNote as optional).
const CATEGORY_SWAP_NOTE = {
  Chest:      'Same pressing pattern at a different angle — expect a comparable load.',
  Back:       'Same pulling pattern; grip and angle shift where you feel it.',
  Shoulders:  'Delt-focused — lighter loads and higher reps suit it best.',
  Biceps:     'Elbow flexion; the angle changes the long-vs-short-head bias.',
  Triceps:    'Elbow extension — a different head bias at a similar fatigue cost.',
  Quads:      'Knee-dominant — expect a similar load and fatigue cost.',
  Hamstrings: 'Hip-hinge or knee-flexion; mind the stretch under load.',
  Glutes:     'Hip extension — often heavier, with longer rest.',
  Calves:     'High-rep, short rest; small range, big stretch.',
  Core:       'Trunk work — reps and control over load.',
  Cardio:     'Conditioning — tracked by time, not weight.',
};

function pickerRow(e, child = '') {
  return `
    <div class="ep-item${child ? ' ep-child' : ''}" data-name="${esc(e.name)}" data-cat="${esc(e.category)}">
      <span class="ep-cat-pill" style="background:${CATEGORY_COLORS[e.category]||'#8e8e9a'}">${esc(e.category)}</span>
      <span class="ep-ex-name">${esc(child ? child : e.name)}</span>
      ${e.custom ? '<span style="font-size:0.65rem;color:var(--text-muted)">Custom</span>' : ''}
    </div>`;
}

function swapMatchCard(e, st, first) {
  const why = CATEGORY_SWAP_NOTE[e.category] || 'Similar movement pattern.';
  const hist = st
    ? `<div class="ep-match-hist">Your last: <b>${fmtKg(st.lastWeight)} × ${st.lastReps}</b> · ${st.count} session${st.count > 1 ? 's' : ''}</div>`
    : '';
  return `
    <div class="ep-match-card ep-item${first ? ' first' : ''}" data-name="${esc(e.name)}" data-cat="${esc(e.category)}">
      <div class="ep-match-top">
        <span class="ep-cat-pill" style="background:${CATEGORY_COLORS[e.category]||'#8e8e9a'}">${esc(e.category)}</span>
        <span class="ep-match-name">${esc(e.name)}</span>
        ${st ? '' : '<span class="ep-new-chip">New</span>'}
      </div>
      <div class="ep-match-why">${esc(why)}</div>
      ${hist}
    </div>`;
}

function bindPickerItems(listEl) {
  listEl.querySelectorAll('.ep-item').forEach(item => {
    item.onclick = async () => {
      if (epReplaceEi !== null) {
        const ei = epReplaceEi;
        closeExPicker();
        await replaceExercise(ei, item.dataset.name, item.dataset.cat);
      } else {
        await addExerciseToSession(item.dataset.name, item.dataset.cat);
        closeExPicker();
        renderActiveSession();
        saveSoon();
      }
    };
  });
  const custom = listEl.querySelector('#epAddCustom');
  if (custom) custom.onclick = () => { closeExPicker(); openCustomExModal(); };
}

async function renderExPicker() {
  const q    = document.getElementById('epSearch').value.toLowerCase();
  const all  = identityLibrary(await getAllExercises());
  const swap = epReplaceEi !== null;
  const listEl   = document.getElementById('epList');
  const headEl   = document.getElementById('epReplaceHead');
  const filtersEl = document.getElementById('epFilters');

  // Swap-mode header ("REPLACING / <name>"); category filters hidden.
  if (swap) {
    const cur = activeSession.exercises[epReplaceEi];
    headEl.style.display = '';
    headEl.innerHTML = `<div class="ep-replace-eyebrow">Replacing</div><div class="ep-replace-name">${esc(cur?.name || '')}</div>`;
    filtersEl.style.display = 'none';
  } else {
    headEl.style.display = 'none';
    filtersEl.style.display = '';
    const cats = ['All', ...CATEGORIES];
    filtersEl.innerHTML = cats.map(c =>
      `<button class="ep-filter ${c === epFilter ? 'active' : ''}" data-cat="${c}">${c}</button>`
    ).join('');
    filtersEl.querySelectorAll('.ep-filter').forEach(btn => {
      btn.onclick = () => { epFilter = btn.dataset.cat; renderExPicker(); };
    });
  }

  // ── Swap mode, empty query: ranked closest matches + rest of the category ──
  if (swap && !q) {
    const orig = activeSession.exercises[epReplaceEi];
    const origName = orig?.name, origCat = orig?.category;
    const [prefs, sessions] = await Promise.all([db.get(STORE, 'replacement-prefs'), loadSessions()]);
    const co = (prefs || {})[origName] || {};
    const stats = buildExerciseStatsMap(sessions);
    const sameCat = all.filter(e => e.category === origCat && e.name !== origName);
    // same category first (already filtered), then co-occurrence, then frequency.
    const fam = exFamily(origName || '').parent.toLowerCase();
    const sib = e => exFamily(e.name).parent.toLowerCase() === fam ? 1 : 0;
    sameCat.sort((a, b) =>
      sib(b) - sib(a) ||                                       // other variations first
      (co[b.name] || 0) - (co[a.name] || 0) ||
      (stats.get(b.name)?.count || 0) - (stats.get(a.name)?.count || 0) ||
      a.name.localeCompare(b.name));
    const matches = sameCat.slice(0, 4);
    const rest    = sameCat.slice(4);

    const matchHTML = matches.length
      ? matches.map((e, i) => swapMatchCard(e, stats.get(e.name), i === 0)).join('')
      : `<div class="routines-empty">No other ${esc(origCat)} exercises yet — search above.</div>`;
    const restHTML = rest.length
      ? `<div class="ep-else-head">Everything else in ${esc(origCat)}</div>${rest.map(e => pickerRow(e)).join('')}`
      : '';

    listEl.innerHTML = `
      <div class="ep-match-head">${icon('repeat', { size: 13 })} Closest match</div>
      ${matchHTML}
      ${restHTML}
      <div class="ep-custom-row"><button class="ep-custom-btn" id="epAddCustom">+ Create custom exercise</button></div>`;
    bindPickerItems(listEl);
    return;
  }

  // ── Default: add mode, or swap-with-a-query — flat filtered list ──
  const filtered = all.filter(e =>
    (swap || epFilter === 'All' || e.category === epFilter) &&
    matchesSearch(`${e.name} ${e.category}`, q)
  );

  listEl.innerHTML = groupByFamily(filtered).map(g => g.items.length < 2 ? pickerRow(g.items[0])
    : `<div class="ep-family">${esc(g.parent)} <span>${g.items.length} variations</span></div>${
        variationsOf(g.parent, g.items.map(e => e.name)).map(n => pickerRow(g.items.find(e => e.name === n), familyOf(n).variation || 'Standard')).join('')}`
  ).join('') + `
    <div class="ep-custom-row">
      <button class="ep-custom-btn" id="epAddCustom">+ Create custom exercise</button>
    </div>`;
  bindPickerItems(listEl);
}

async function addExerciseToSession(name, category) {
  const past = await loadSessions();
  const prev = prevPerfFrom(past, name);
  const prevSets = prev?.sets || null;
  // logType: prefer the previous session's / custom exercise's stored type, else infer.
  const all = await getAllExercises();
  const def = all.find(e => e.name === name);
  const logType = prev?.logType || def?.logType || exLogType(name, category);
  const newId = uid();
  motionNewExIds.add(newId);
  activeSession.exercises.push({
    id: newId, name, category, logType,
    notes: '', carriedNote: prev?.notes || '',
    restTime: prev?.restTime ?? 60,
    repRange: def?.repRange || null,
    prevPerf: prev ? prev.sets.slice(0,3).map(s => `${fmtKg(s.weight)}×${s.reps}`).join(', ') : null,
    prevSets,
    sets: [freshSet(null, prevSets, 0)],
  });
  const added = activeSession.exercises.at(-1);
  if (cardioModeOf(added)) {
    Object.assign(added, cardioFields(past, name, cardioMode({ name, cardioMode: prev && cardioMode(prev) })));
    if (routineMode) added.sets.forEach(s => { s.duration = s.tD || 0; });
  }
  ensureExercisesInRepo([{ name, category, logType }]);  // catalogue it for reuse
}

// Guarantee every exercise passed is present in the exercise repository. Anything
// added during a workout — picked, coach-drafted, from a prefilled routine, or
// CSV-imported — becomes selectable next time and shows in the Library. Built-in
// exercises are left untouched; only genuinely new names get catalogued (custom).
async function ensureExercisesInRepo(exercises) {
  if (!exercises?.length) return;
  const custom = (await db.get(STORE, 'exercises-custom')) || [];
  const known = new Set([
    ...EXERCISES.map(e => e.name.toLowerCase()),
    ...custom.map(e => e.name.toLowerCase()),
  ]);
  const added = [];
  for (const ex of exercises) {
    const name = (ex.name || '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (known.has(key)) continue;
    known.add(key);
    const entry = {
      id: uid(), name,
      category: categoryOf(name, ex.category),
      logType: ex.logType || exLogType(name, ex.category),
      custom: true,
    };
    custom.push(entry);
    added.push(entry);
  }
  if (!added.length) return;
  await db.set(STORE, 'exercises-custom', custom);
  added.forEach(lookupRepRangeForCustom);   // background AI rep-range fill
}

// Most recent past performance of an exercise, from a preloaded session list.
// Equipment tokens the library uses to distinguish variants. Equipment MATTERS
// for load (a cable row ≠ a barbell row ≠ a dumbbell row), so the pre-fill match
// must be equipment-aware — it may bridge naming *style* but never mix equipment.
// Order: more specific first ("smith machine" before "machine").
const EQUIP_TOKENS = [
  ['smith machine', 'smith'], ['smith', 'smith'],
  ['barbell', 'barbell'], ['dumbbell', 'dumbbell'], ['kettlebell', 'kettlebell'],
  ['cable', 'cable'], ['machine', 'machine'], ['resistance band', 'band'], ['band', 'band'],
  ['ez bar', 'ezbar'], ['ez-bar', 'ezbar'], ['trap bar', 'trapbar'], ['hex bar', 'trapbar'],
  ['landmine', 'landmine'], ['bodyweight', 'bodyweight'], ['sled', 'sled'],
];
function equipOf(name) {
  const n = String(name || '').toLowerCase();
  for (const [tok, id] of EQUIP_TOKENS) if (n.includes(tok)) return id;
  return '';   // unspecified
}
function baseOf(name) {
  let n = String(name || '').toLowerCase().replace(/\(.*?\)/g, ' ');
  for (const [tok] of EQUIP_TOKENS) n = n.split(tok).join(' ');
  return n.replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}
// Find the most recent history for this exercise, tolerant of naming style but
// STRICT on equipment. Tiers: exact name → same movement + same equipment →
// same movement where one side left equipment unspecified. Two DIFFERENT explicit
// equipments (cable vs dumbbell) never match, so their weights never cross over.
// With a cardio `mode`, only sessions of that type count.
function prevPerfFrom(sessions, exerciseName, mode = null) {
  const tBase = baseOf(exerciseName), tEq = equipOf(exerciseName);
  const canon = canonicalName(exerciseName), listed = familyOf(exerciseName).listed;
  let sameEquip = null, oneUnspecified = null;
  for (const s of sessions) {
    if (s.id === activeSession?.id) continue;
    for (const e of (s.exercises || [])) {
      if (!e.sets?.length) continue;
      if (mode && cardioMode(e) !== mode) continue;
      if (canonicalName(e.name) === canon) return e;         // tier 1: same variation
      if (listed && familyOf(e.name).listed) continue;       // two known variations never share loads
      if (baseOf(e.name) !== tBase) continue;
      const eq = equipOf(e.name);
      if (eq === tEq) { sameEquip ||= e; }                   // tier 2: same equipment
      else if (eq === '' || tEq === '') { oneUnspecified ||= e; } // tier 3: one side generic
    }
  }
  return sameEquip || oneUnspecified;
}

// ── Custom exercise modal ─────────────────────────────────────────────────────
function openCustomExModal() {
  const sel = document.getElementById('customExCat');
  sel.innerHTML = CATEGORIES.map(c => `<option>${c}</option>`).join('');
  const typeSel = document.getElementById('customExType');
  typeSel.innerHTML = Object.entries(LOGTYPES).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
  document.getElementById('customExName').value = '';
  document.getElementById('customExModal').classList.add('open');
}
document.getElementById('customExCancel').onclick = () => document.getElementById('customExModal').classList.remove('open');
document.getElementById('customExSave').onclick = async () => {
  const name = document.getElementById('customExName').value.trim();
  if (!name) return;
  const cat     = document.getElementById('customExCat').value;
  const logType = document.getElementById('customExType').value || 'weighted';
  const custom = (await db.get(STORE, 'exercises-custom')) || [];
  const entry = { id: uid(), name, category: cat, logType, custom: true };
  custom.push(entry);
  await db.set(STORE, 'exercises-custom', custom);
  document.getElementById('customExModal').classList.remove('open');
  await addExerciseToSession(name, cat);
  openActiveWorkout();
  renderActiveSession();
  saveSoon();
  lookupRepRangeForCustom(entry); // background AI lookup — updates in place when it resolves
  // If this looks like an exercise they already have, offer to merge (coach nudge).
  const similar = await findSimilarExercise(name);
  if (similar) suggestExerciseMerge({ name, category: cat }, similar);
};

// ── Similar-exercise detection + merge suggestion ─────────────────────────────
// Normalise for similarity: strip equipment words/abbreviations and word order so
// "Incline DB Press" and "Incline Dumbbell Press" collapse to the same key.
const SIM_EXTRA = new Set(['db', 'bb', 'ez', 'smith']);
function simNorm(name) {
  return normName(name).split(' ').filter(w => w && !SIM_EXTRA.has(w)).sort().join(' ');
}
// Highest-confidence existing exercise that looks like the same lift as `name`
// (near-identical only — differing by equipment/abbrev/word order/plural), or null.
async function findSimilarExercise(name) {
  const t = simNorm(name);
  if (!t) return null;
  const tset = new Set(t.split(' ').filter(Boolean));
  const all = await getAllExercises();
  let best = null, bestScore = 0;
  for (const e of all) {
    if (e.name.toLowerCase() === name.toLowerCase()) continue;   // itself
    if (canonicalName(e.name) === canonicalName(name)) continue; // already merged
    const n = simNorm(e.name);
    if (!n) continue;
    let score;
    if (n === t) score = 1;
    else {
      const nset = new Set(n.split(' ').filter(Boolean));
      const inter = [...tset].filter(x => nset.has(x)).length;
      const uni = new Set([...tset, ...nset]).size;
      score = uni ? inter / uni : 0;
    }
    if (score > bestScore) { bestScore = score; best = e; }
  }
  return bestScore >= 0.85 ? best : null;   // high bar — unprompted suggestion must be confident
}

// A dynamically-built "these look like the same lift" sheet with a which-to-keep
// choice. `made` is the exercise the user just created; `existing` is the match.
function suggestExerciseMerge(made, existing) {
  const back = document.createElement('div');
  back.className = 'modal-backdrop open';
  back.innerHTML = `
    <div class="modal">
      <p class="modal-title" style="display:flex;align-items:center;gap:7px"><span style="color:var(--blue);display:flex">${icon('bot', { size: 18 })}</span> Looks like the same lift</p>
      <p style="font-size:0.85rem;color:var(--text-muted);margin:-6px 0 16px;line-height:1.5">
        You just added <b style="color:var(--text)">${esc(made.name)}</b>, but you already have <b style="color:var(--text)">${esc(existing.name)}</b>. Combine them so their history counts as one lift? Which name do you want to keep?</p>
      <div class="merge-opts">
        <button class="merge-opt" data-keep="existing">${icon('check', { size: 15 })} Keep “${esc(existing.name)}”<span>use the existing one — drops the duplicate</span></button>
        <button class="merge-opt" data-keep="new">${icon('check', { size: 15 })} Keep “${esc(made.name)}”<span>rename — folds the old history in under this name</span></button>
        <button class="merge-opt subtle" data-keep="separate">They're different — keep both</button>
      </div>
    </div>`;
  document.body.appendChild(back);
  syncScrollLock();
  const close = () => { back.remove(); syncScrollLock(); };
  back.addEventListener('click', async e => {
    if (e.target === back) return close();
    const opt = e.target.closest('.merge-opt');
    if (!opt) return;
    const keep = opt.dataset.keep;
    if (keep === 'existing') {
      // Discard the just-made duplicate, use the existing exercise instead.
      let custom = (await db.get(STORE, 'exercises-custom')) || [];
      custom = custom.filter(x => x.name.toLowerCase() !== made.name.toLowerCase());
      await db.set(STORE, 'exercises-custom', custom);
      if (activeSession) {
        activeSession.exercises = activeSession.exercises.filter(x => x.name.toLowerCase() !== made.name.toLowerCase());
        await addExerciseToSession(existing.name, existing.category);
        renderActiveSession();
      }
      db.backup();
    } else if (keep === 'new') {
      // Keep the new name as the identity; fold the existing lift's history into it.
      await setExerciseAlias(existing.name, made.name);
    }
    close();
  });
}

// ── Edit exercise (writes to the core library) ────────────────────────────────
// Change an exercise's muscle group and tracking type (and, for custom exercises,
// its name). Built-in exercises are edited via an overrides layer keyed by their
// canonical name; custom exercises are edited in place in `exercises-custom`. The
// change applies everywhere the exercise appears (resolveLogType/resolveCategory
// + getAllExercises read the same overrides), not just this workout.
let editExEi = null;
async function openEditExerciseModal(ei) {
  const ex = activeSession?.exercises?.[ei];
  if (!ex) return;
  editExEi = ei;
  const custom = (await db.get(STORE, 'exercises-custom')) || [];
  const isCustom = custom.some(e => e.name.toLowerCase() === ex.name.toLowerCase());

  const nameEl = document.getElementById('editExName');
  nameEl.value = ex.name;
  nameEl.readOnly = !isCustom;                      // built-in names are fixed
  document.getElementById('editExNameHint').style.display = isCustom ? 'none' : '';

  const catSel = document.getElementById('editExCat');
  catSel.innerHTML = CATEGORIES.map(c => `<option${c === ex.category ? ' selected' : ''}>${c}</option>`).join('');

  const typeSel = document.getElementById('editExType');
  const curType = resolveLogType(ex);
  typeSel.innerHTML = Object.entries(LOGTYPES)
    .map(([k, v]) => `<option value="${k}"${k === curType ? ' selected' : ''}>${v.label}</option>`).join('');

  document.getElementById('editExModal').classList.add('open');
}
document.getElementById('editExCancel').onclick = () => document.getElementById('editExModal').classList.remove('open');
document.getElementById('editExModal').addEventListener('click', e => {
  if (e.target === document.getElementById('editExModal')) document.getElementById('editExModal').classList.remove('open');
});
document.getElementById('editExSave').onclick = async () => {
  if (editExEi == null || !activeSession?.exercises?.[editExEi]) {
    document.getElementById('editExModal').classList.remove('open'); return;
  }
  const ex = activeSession.exercises[editExEi];
  const oldName  = ex.name;
  const newName  = document.getElementById('editExName').value.trim() || oldName;
  const newCat   = document.getElementById('editExCat').value;
  const newType  = document.getElementById('editExType').value || 'weighted';

  const custom = (await db.get(STORE, 'exercises-custom')) || [];
  const cIdx = custom.findIndex(e => e.name.toLowerCase() === oldName.toLowerCase());

  if (cIdx !== -1) {
    // Custom exercise — edit its library entry in place (name editable).
    custom[cIdx] = { ...custom[cIdx], name: newName, category: newCat, logType: newType };
    if (newType === 'duration' || newType === 'cardio') delete custom[cIdx].repRange;
    await db.set(STORE, 'exercises-custom', custom);
  } else {
    // Built-in exercise — record a library override (name stays canonical).
    exOverrides[oldName] = { ...(exOverrides[oldName] || {}), category: newCat, logType: newType };
    await db.set(STORE, 'exercises-overrides', exOverrides);
  }

  // Reflect on the live exercise immediately.
  ex.name = newName;
  ex.category = newCat;
  ex.logType = newType;
  if (newType === 'duration' || newType === 'cardio') ex.repRange = null;
  else ex.repRange = resolveRepRange({ name: newName, category: newCat, logType: newType, repRange: ex.repRange });

  document.getElementById('editExModal').classList.remove('open');
  renderActiveSession();
  saveSoon();
  db.backup();
  if (activeTab === 'Library') renderLibrary();
  // For a renamed custom exercise with no stored range yet, kick a background lookup.
  if (cIdx !== -1 && !custom[cIdx].repRange && newType !== 'duration' && newType !== 'cardio') {
    lookupRepRangeForCustom(custom[cIdx]);
  }
};

// ── Ideal rep range for custom exercises: AI lookup + cache ───────────────────
// Patches any already-rendered rep-range badges for this exercise name in place.
function patchRepRangeBadge(name, range) {
  if (!range) return;
  // A coach-set target outranks the looked-up standard range for this session.
  document.querySelectorAll('.ex-rep-range').forEach(el => {
    if (el.dataset.exName === name && !el.dataset.coach) el.innerHTML = repRangeHTML(range);
  });
  if (activeSession) {
    for (const ex of activeSession.exercises) if (ex.name === name && ex.repSource !== 'coach') ex.repRange = range;
  }
}

async function lookupRepRangeForCustom(entry) {
  if (entry.logType === 'duration' || entry.logType === 'cardio') return;
  const range = await fetchAIRepRange({ name: entry.name, category: entry.category, getKey: coachGetKey });
  if (!range) return;
  const list = (await db.get(STORE, 'exercises-custom')) || [];
  const idx = list.findIndex(e => e.id === entry.id);
  if (idx === -1) return;
  list[idx].repRange = range;
  await db.set(STORE, 'exercises-custom', list);
  patchRepRangeBadge(entry.name, range);
  saveSoon();
}

// One-time-per-load backfill: any saved custom exercise still missing a rep
// range (created before this feature, or before an API key was set) gets an
// AI lookup so "add to all existing" also covers exercises added earlier.
async function backfillCustomRepRanges() {
  const custom = (await db.get(STORE, 'exercises-custom')) || [];
  const pending = custom.filter(e => !e.repRange && e.logType !== 'duration' && e.logType !== 'cardio');
  if (!pending.length) return;
  const key = await coachGetKey();
  if (!key) return;
  let changed = false;
  for (const entry of pending) {
    const range = await fetchAIRepRange({ name: entry.name, category: entry.category, getKey: coachGetKey });
    if (range) {
      const idx = custom.findIndex(e => e.id === entry.id);
      if (idx !== -1) { custom[idx].repRange = range; changed = true; patchRepRangeBadge(entry.name, range); }
    }
  }
  if (changed) await db.set(STORE, 'exercises-custom', custom);
}

// ── Splits & workouts (model + naming: see splits.js) ─────────────────────────
// `splits` = [{ id, name, source, workouts:[{ id, name, exercises }] }] — array
// order is split order. `active-split` = the one split being run. The legacy flat
// `templates` key is only read by the one-time migration (ensureSplits) and the
// old seed/fix-up helpers below; it's left intact so a rollback still works.
async function getSplits() { return (await db.get(STORE, 'splits')) || []; }
async function getActiveSplitId() { return (await db.get(STORE, 'active-split')) || null; }
async function saveSplits(splits) { await db.set(STORE, 'splits', splits); }   // db.set mirrors the key to the cloud
async function setActiveSplit(id) { await db.set(STORE, 'active-split', id); }
async function getSplitState() {
  const [splits, activeId] = await Promise.all([getSplits(), getActiveSplitId()]);
  return { splits, activeId, active: splits.find(s => s.id === activeId) || null };
}
// A split workout in the shape startEmptyWorkout takes, stamped so the logged
// session records which split + workout it ran (that's what advances "next").
const startable = (split, w) => ({ ...w, splitId: split.id, workoutId: w.id });
function findWorkout(splits, workoutId) {
  for (const sp of splits) { const w = sp.workouts.find(x => x.id === workoutId); if (w) return { split: sp, workout: w }; }
  return null;
}
// Optional extra day per split: `optional-days` = { splitId: workoutId | null }.
// The workout stays in its own split, so logging it never moves the rotation.
// Kept outside `splits` so rewriting that list can't drop the link. The default
// pairs "Full Body 3-Day" with its optional 4th day; a stored value (null = none) wins.
const DEFAULT_OPTIONAL_DAYS = { mfb1228000dx: 'mfb1228000cx' };
async function getOptionalDay(splits, splitId) {
  const map = { ...DEFAULT_OPTIONAL_DAYS, ...((await db.get(STORE, 'optional-days')) || {}) };
  const hit = map[splitId] ? findWorkout(splits, map[splitId]) : null;
  return hit && hit.split.id !== splitId ? startable(hit.split, hit.workout) : null;
}
async function setOptionalDay(splitId, workoutId) {
  const map = (await db.get(STORE, 'optional-days')) || {};
  map[splitId] = workoutId;
  await db.set(STORE, 'optional-days', map);
}
async function getActiveWorkouts() {
  const { active } = await getSplitState();
  return active ? active.workouts.map(w => startable(active, w)) : [];
}
// What the coach sees: the active split, its order, and the computed next
// workout (the coach never re-derives rotation itself).
async function getSplitContext() {
  const [{ splits, active }, sessions] = await Promise.all([getSplitState(), loadSessions()]);
  // Other saved splits too, so the coach can reuse workouts the user already built.
  const others = splits.filter(s => s !== active)
    .map(s => ({ name: s.name, workouts: s.workouts.map(w => ({ name: w.name, exercises: w.exercises || [] })) }));
  if (!active) return others.length ? { name: null, workouts: [], nextId: null, lastTs: {}, others } : null;
  const nx = nextWorkout(active, sessions);
  const optional = await getOptionalDay(splits, active.id);
  const { kind } = weekStatus({ split: active, optional, sessions, planMap: await getWeekPlanMap(), today: localYMD() });
  return { due: kind, optional, name: active.name, workouts: active.workouts, nextId: nx?.workout.id || null,
           lastTs: nx ? Object.fromEntries(nx.lastTsById) : {}, others };
}
// Normalise a workout's exercises to the stored template contract.
function workoutExercises(exercises, { keepAll = true } = {}) {
  return (exercises || []).map(e => ({
    name: e.name, category: e.category, restTime: e.restTime ?? 60, logType: resolveLogType(e),
    ...(e.setup ? { setup: e.setup } : {}),
    ...(cardioModeOf(e) ? { cardioMode: cardioModeOf(e) } : {}),
    ...(e.supersetId ? { supersetId: e.supersetId } : {}),
    ...(e.repRange && e.repSource !== 'coach' ? { repRange: e.repRange } : {}),
    sets: (e.sets || [])
      .filter(s => keepAll || s.done || s.weight || s.reps || s.duration || s.distance)
      .map(s => ({ weight: s.weight || s.tW || 0, reps: s.reps || s.tR || 0, distance: s.distance || 0, duration: s.duration || s.tD || 0, type: s.type || 'normal',
        // Warm-up / drop-set rows carry a second load (Work / Drop line).
        ...(s.type === 'warmup' || s.type === 'dropset'
          ? { weight2: s.weight2 || s.tW2 || 0, reps2: s.reps2 || s.tR2 || 0 } : {}) })),
  }));
}
// Add a workout to a split (default: the active one; creates "My split" if the
// user has none yet). Returns { split, workout }.
async function addWorkoutToSplit(name, exercises, splitId = null) {
  const { splits, active } = await getSplitState();
  let sp = splits.find(s => s.id === splitId) || (splitId ? null : active);
  if (!sp) {
    sp = { id: uid(), name: 'My split', source: 'custom', workouts: [] };
    splits.push(sp);
    if (!active) await setActiveSplit(sp.id);
  }
  const workout = { id: uid(), name, exercises };
  sp.workouts.push(workout);
  await saveSplits(splits);
  return { split: sp, workout };
}
// One-time move from the flat `templates` list to splits. Waits for the cloud
// restore at init (so another device's splits win), and re-runs after a late
// restore: an empty `splits` with templates present and no migration flag means
// it ran before the user's data landed.
async function ensureSplits() {
  const cur = await db.get(STORE, 'splits');
  const templates = (await db.get(STORE, 'templates')) || [];
  if (cur && (cur.length || !templates.length || await db.get(STORE, 'splits-migrated'))) return false;
  const { splits, activeId } = buildSplitsFromTemplates(templates, {
    myRoutines: MY_ROUTINES, library: ROUTINE_LIBRARY, sessions: await loadSessions(), uid });
  await db.set(STORE, 'splits', splits);
  if (activeId) await setActiveSplit(activeId);
  if (templates.length) await db.set(STORE, 'splits-migrated', true);
  return true;
}
// One-time repair for the migration above: splits the coach drafted before
// v90 were saved as loose templates, so they came through scattered and
// nameless. Regroup them from the drafts still in the coach thread / daily pick
// (see recoverCoachSplits). Makes a restored split active when it holds the
// most recently logged workout. Waits for real splits so a pre-restore run
// can't burn the flag.
// One-time: custom exercises catalogued from imported sessions inherited the old
// guesser's category. Re-resolve those (only where the stored value is exactly
// what the old guesser writes for that name, so a category you chose is kept).
async function fixCustomCategoriesOnce() {
  if (await db.get(STORE, 'categories-fixed-v1')) return;
  const custom = (await db.get(STORE, 'exercises-custom')) || [];
  if (!custom.length) return;   // nothing restored yet — try again after the cloud pull
  const builtins = (await getAllExercises()).filter(e => !e.custom);
  const resolve = makeCategoryResolver({ exercises: builtins, categories: CATEGORIES });
  let changed = 0;
  for (const e of custom) {
    if (!wasLegacyGuess(e.name, e.category)) continue;
    const c = resolve(e.name, e.category);
    if (c !== e.category) { e.category = c; changed++; }
  }
  if (changed) await db.set(STORE, 'exercises-custom', custom);
  await db.set(STORE, 'categories-fixed-v1', true);
}

async function restoreCoachSplitsOnce() {
  if (await db.get(STORE, 'coach-splits-recovered')) return false;
  const splits = await getSplits();
  if (!splits.length) return false;
  const thread = (await db.get(STORE, 'coach-thread')) || [];
  const daily = await db.get(STORE, 'coach-daily');
  const drafts = [...thread].reverse().map(m => m?.split).concat(daily?.split).filter(s => s?.routines?.length);
  const { splits: next, restored } = recoverCoachSplits(splits, drafts, { uid });
  if (restored.length) {
    await saveSplits(next);
    const [latest] = await loadSessions();
    const hit = latest && restored.find(sp => sp.workouts.some(w =>
      w.id === latest.workoutId || w.name.trim() === (latest.title || '').trim()));
    const activeId = await getActiveSplitId();
    if (hit) await setActiveSplit(hit.id);
    else if (!next.some(s => s.id === activeId)) await setActiveSplit(restored[0].id);   // the active one was emptied
  }
  await db.set(STORE, 'coach-splits-recovered', true);
  return restored.length > 0;
}

async function getLegacyTemplates() { return (await db.get(STORE, 'templates')) || []; }   // pre-splits list — migration + old seed helpers only

async function seedMyRoutinesOnce() {
  const done = await db.get(STORE, 'my-routines-seeded');
  if (done) return;
  const templates = await getLegacyTemplates();
  const existingNames = new Set(templates.map(t => t.name));
  for (const day of MY_ROUTINES) {
    if (existingNames.has(day.name)) continue;
    templates.push({ id: uid(), name: day.name, exercises: day.exercises });
  }
  await db.set(STORE, 'templates', templates);
  await db.set(STORE, 'my-routines-seeded', true);
}

async function fixIncompletePushDayOnce() {
  const done = await db.get(STORE, 'push-day-fixed');
  if (done) return;
  const OLD_NAME = 'Push Hypertrophy (Delts) [INCOMPLETE — add missing exercises]';
  const templates = await getLegacyTemplates();
  const idx = templates.findIndex(t => t.name === OLD_NAME);
  const complete = MY_ROUTINES.find(d => d.name === 'Push Hypertrophy (Delts)');
  if (idx !== -1 && complete) {
    templates[idx] = { ...templates[idx], name: complete.name, exercises: complete.exercises };
    await db.set(STORE, 'templates', templates);
  }
  await db.set(STORE, 'push-day-fixed', true);
}

// One-time swap: dumbbell incline curl → cable (Bayesian) incline curl in the
// Pull Hypertrophy routine. Preserves the routine's set/rep targets.
async function swapPullDayInclineCurlOnce() {
  const done = await db.get(STORE, 'pull-incline-curl-swapped');
  if (done) return;
  const OLD = 'Seated Incline Curl (Dumbbell)';
  const NEW = 'Bayesian Curl (Cable)';
  const templates = await getLegacyTemplates();
  let changed = false;
  for (const t of templates) {
    for (const ex of t.exercises || []) {
      if (ex.name === OLD) { ex.name = NEW; ex.category = 'Biceps'; changed = true; }
    }
  }
  if (changed) await db.set(STORE, 'templates', templates);
  await db.set(STORE, 'pull-incline-curl-swapped', true);
}

document.getElementById('templateNameCancel').onclick = () => document.getElementById('templateNameModal').classList.remove('open');
document.getElementById('awFinishBtn').addEventListener('contextmenu', e => { e.preventDefault(); openSaveTemplateModal(); });

function openSaveTemplateModal() {
  const typed = document.getElementById('awTitle').value.trim();
  document.getElementById('templateNameInput').value = typed || activeSession?.title || '';
  document.getElementById('templateNameModal').classList.add('open');
}

// Save the workout editor's contents as a workout: in place when editing one,
// otherwise appended to the target split (or the active split).
document.getElementById('templateNameSave').onclick = async () => {
  const name = document.getElementById('templateNameInput').value.trim();
  if (!name) return;
  const exercises = workoutExercises(activeSession.exercises);
  const target = routineMode ? workoutEditTarget : null;
  let savedTo = null;
  if (target?.workoutId) {
    const splits = await getSplits();
    const hit = findWorkout(splits, target.workoutId);
    if (hit) { hit.workout.name = name; hit.workout.exercises = exercises; await saveSplits(splits); savedTo = hit.split; }
  }
  if (!savedTo) savedTo = (await addWorkoutToSplit(name, exercises, target?.splitId || null)).split;
  document.getElementById('templateNameModal').classList.remove('open');

  if (routineMode) {
    routineMode = false;
    workoutEditTarget = null;
    activeSession = null;
    clearActiveSessionStore();
    document.getElementById('activeWorkout').classList.remove('visible');
    unfitActiveWorkout();
    renderDashboard();
    if (activeTab === 'Library') renderLibrary();
    if (target) openSplitEditor(savedTo.id);
  } else {
    alert(`Saved "${name}" to ${savedTo.name}.`);
  }
};

// ── Split library (ready-made, science-backed splits) ─────────────────────────
const libraryEl       = document.getElementById('routineLibrary');
const libraryDetailEl = document.getElementById('libraryDetail');
let openSplitId = null;

function openSplitLibrary() {
  closeRoutineChooser();
  renderLibraryList();
  libraryEl.classList.add('visible');
}
document.getElementById('libraryClose').onclick = () => libraryEl.classList.remove('visible');
document.getElementById('libraryDetailBack').onclick = () => libraryDetailEl.classList.remove('visible');

let daysFilter = null; // null | 2 | 3 | 4 | 6 — "days a week you can train"

// Weekly working sets per category for a library split (all sets are 'normal').
function splitSetsByCategory(split) {
  const cat = {};
  for (const day of split.days) for (const e of day.exercises) {
    if (e.category === 'Cardio') continue;
    cat[e.category] = (cat[e.category] || 0) + (e.sets?.length || 0);
  }
  return cat;
}

// Fit tag: compares the split's total weekly set count against the user's own.
// Returns null when there's no history to measure against.
function splitFitTag(split, userTotal) {
  if (!userTotal) return null;
  const splitTotal = Object.values(splitSetsByCategory(split)).reduce((a, b) => a + b, 0);
  const ratio = splitTotal / userTotal;
  if (ratio > 1.15) return { cls: 'split-fit-more', label: 'More volume', border: 'var(--blue)' };
  if (ratio < 0.85) return { cls: 'split-fit-less', label: 'Less volume', border: 'var(--orange)' };
  return { cls: 'split-fit-best', label: 'Best fit', border: 'var(--green)' };
}

// Ready-made splits. Renders into the Split Library overlay (opened from the
// Library tab's "Browse ready-made splits" row, among others).
async function renderLibraryList(containerId = 'libraryList') {
  const sessions = await loadSessions();
  const { rows } = weeklySetsByCategory(sessions);
  const userTotal = rows.reduce((a, r) => a + r.perWk, 0);

  const PILLS = [{ v: null, t: 'Any' }, { v: 2, t: '2 days' }, { v: 3, t: '3 days' }, { v: 4, t: '4 days' }, { v: 6, t: '6 days' }];
  const pillsHTML = `
    <div class="rl-filter-prompt">How many days a week can you train?</div>
    <div class="rl-pills">
      ${PILLS.map(p => `<button class="rl-pill${daysFilter === p.v ? ' active' : ''}" data-days="${p.v === null ? '' : p.v}">${p.t}</button>`).join('')}
    </div>`;

  const shown = ROUTINE_LIBRARY.filter(s => daysFilter == null || s.days.length === daysFilter);

  const cardsHTML = shown.map(split => {
    const fit = splitFitTag(split, userTotal);
    const days = split.days.length;
    const shape = Array.from({ length: 7 }, (_, i) => `<span class="week-sq${i < days ? ' on' : ''}"></span>`).join('');
    return `
      <div class="split-card" data-split="${split.id}"${fit ? ` style="border-left-color:${fit.border}"` : ''}>
        <div class="split-card-head">
          <span class="split-name">${esc(split.name)}</span>
          ${fit ? `<span class="split-fit-tag ${fit.cls}">${fit.label}</span>` : ''}
        </div>
        <div class="split-tagline">${esc(split.tagline)}</div>
        <div class="split-card-foot">
          <div class="split-week-shape">${shape}</div>
          <span class="split-meta">${esc(split.meta)}</span>
        </div>
      </div>`;
  }).join('') || `<div class="routines-empty">No splits at that frequency.</div>`;

  // Footnote: day-filter count, else what the fit is measured against.
  let foot = '';
  if (daysFilter != null) {
    const n = ROUTINE_LIBRARY.filter(s => s.days.length === daysFilter).length;
    foot = `${n} of ${ROUTINE_LIBRARY.length} splits fit ${daysFilter} days a week.`;
  } else if (userTotal) {
    const top = rows.slice(0, 3).map(r => `${Math.round(r.perWk)} sets/wk ${r.cat.toLowerCase()}`).join(', ');
    foot = `Fit is measured against your current ${top}.`;
  }

  const box = document.getElementById(containerId);
  box.innerHTML = pillsHTML + cardsHTML + (foot ? `<div class="rl-foot">${esc(foot)}</div>` : '');

  box.querySelectorAll('.rl-pill').forEach(pill => {
    pill.onclick = () => { daysFilter = pill.dataset.days ? +pill.dataset.days : null; renderLibraryList(containerId); };
  });
  box.querySelectorAll('.split-card').forEach(card => {
    card.onclick = () => openSplitDetail(card.dataset.split);
  });
}

function openSplitDetail(splitId) {
  const split = ROUTINE_LIBRARY.find(s => s.id === splitId);
  if (!split) return;
  openSplitId = splitId;
  document.getElementById('libraryDetailTitle').textContent = split.name;
  document.getElementById('libraryDetailTagline').textContent = `${split.meta} — ${split.tagline}`;
  document.getElementById('libraryDetailDays').innerHTML = split.days.map(day => `
    <div class="lib-day-card">
      <div class="lib-day-name">${esc(day.name)}</div>
      ${day.exercises.map(e => `
        <div class="lib-day-ex">
          <span class="lib-day-ex-name">${esc(e.name)}</span>
          <span>${e.sets.length}×${e.sets[0].reps}</span>
        </div>
      `).join('')}
    </div>
  `).join('');
  libraryDetailEl.classList.add('visible');
}

// Add a ready-made split as a split of your own (a copy — editing it never
// touches the library), then offer to make it the active split.
document.getElementById('libraryAddBtn').onclick = async () => {
  const lib = ROUTINE_LIBRARY.find(s => s.id === openSplitId);
  if (!lib) return;
  const { splits, active } = await getSplitState();
  const existing = splits.find(s => s.source === `library:${lib.id}`);
  if (existing && !confirm(`You already have "${existing.name}". Add another copy?`)) {
    libraryDetailEl.classList.remove('visible');
    libraryEl.classList.remove('visible');
    openSplitEditor(existing.id);
    return;
  }
  const split = {
    id: uid(), name: lib.name, source: `library:${lib.id}`,
    workouts: lib.days.map(d => ({ id: uid(), name: d.name, exercises: copyExercises(d.exercises) })),
  };
  splits.push(split);
  await saveSplits(splits);
  if (!active || confirm(`Make "${split.name}" your active split?`)) await setActiveSplit(split.id);
  libraryDetailEl.classList.remove('visible');
  libraryEl.classList.remove('visible');
  renderDashboard();
  if (activeTab === 'Library') renderLibrary();
  openSplitEditor(split.id);
};

// ── Streak (weekly, with an editable seed) ────────────────────────
async function renderStreakChip(sessions) {
  const settings = await getStreakSettings();
  const { weeks, thisWeekCount, target, pausedNow } = computeStreak(sessions, settings);
  const el = document.getElementById('streakChip');
  if (!el) return;
  const flame = `<span style="color:var(--amber);display:inline-flex;vertical-align:-0.2em">${icon('flame', { size: 16 })}</span>`;
  const week = pausedNow && thisWeekCount < target ? 'paused (unwell)' : `${thisWeekCount}/${target} this week`;
  el.innerHTML = weeks > 0
    ? `${flame} <strong>${weeks}-week streak</strong> · ${week}`
    : `${flame} ${pausedNow && thisWeekCount < target ? 'Streak paused (unwell)' : `${thisWeekCount}/${target} workouts this week`}`;
}

// Illness periods [{from, to|null}] edited in the streak modal; saved with Save.
let sickDraft = [];
const fmtSickDay = iso => new Date(iso + 'T12:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
function renderSickEditor() {
  const open = currentIllness(sickDraft);
  document.getElementById('sickNow').innerHTML = open
    ? `<button class="btn btn-p" type="button" id="sickRecovered" style="width:100%">I've recovered (unwell since ${fmtSickDay(open.from)})</button>`
    : `<button class="btn btn-g" type="button" id="sickStart" style="width:100%">I'm unwell — pause my streak</button>`;
  const past = sickDraft.map((p, i) => ({ p, i })).filter(({ p }) => p.to).sort((a, b) => b.p.from.localeCompare(a.p.from));
  document.getElementById('sickList').innerHTML = past.map(({ p, i }) =>
    `<div style="display:flex;align-items:center;justify-content:space-between;padding:7px 0;font-size:0.85rem;border-bottom:1px solid var(--border)">
      <span>${fmtSickDay(p.from)}${p.to !== p.from ? ` – ${fmtSickDay(p.to)}` : ''}</span>
      <button type="button" data-sick-del="${i}" title="Remove" aria-label="Remove illness period" style="background:none;border:none;color:var(--text-muted);cursor:pointer;display:flex">${icon('x', { size: 16 })}</button>
    </div>`).join('');
}
document.getElementById('streakModal').addEventListener('click', e => {
  const today = localYMD();
  if (e.target.closest('#sickStart')) sickDraft.push({ from: today, to: null });
  else if (e.target.closest('#sickRecovered')) { const o = currentIllness(sickDraft); o.to = today < o.from ? o.from : today; }
  else if (e.target.closest('[data-sick-del]')) sickDraft.splice(+e.target.closest('[data-sick-del]').dataset.sickDel, 1);
  else if (e.target.closest('#sickAdd')) {
    const from = document.getElementById('sickFrom').value;
    let to = document.getElementById('sickTo').value || null;
    if (!from) return;
    if (to && to < from) to = from;
    if (!to && currentIllness(sickDraft)) { alert('Mark the current illness as recovered first.'); return; }
    sickDraft.push({ from, to });
    document.getElementById('sickFrom').value = document.getElementById('sickTo').value = '';
  } else return;
  renderSickEditor();
});

document.getElementById('streakChip').onclick = async () => {
  const s = await getStreakSettings();
  document.getElementById('streakSeedInput').value   = s.seed || '';
  document.getElementById('streakTargetInput').value = s.target || 3;
  sickDraft = s.sick.map(p => ({ ...p }));
  renderSickEditor();
  document.getElementById('streakModal').classList.add('open');
};
document.getElementById('streakCancel').onclick = () => document.getElementById('streakModal').classList.remove('open');
document.getElementById('streakModal').addEventListener('click', e => {
  if (e.target === document.getElementById('streakModal')) document.getElementById('streakModal').classList.remove('open');
});
document.getElementById('streakSave').onclick = async () => {
  const seed   = parseInt(document.getElementById('streakSeedInput').value) || 0;
  const target = Math.max(1, parseInt(document.getElementById('streakTargetInput').value) || 3);
  const prev = await getStreakSettings();
  await saveStreakSettings({
    seed, target, sick: sickDraft,
    seedDate: seed !== prev.seed ? localYMD() : (prev.seedDate || localYMD()),
  });
  document.getElementById('streakModal').classList.remove('open');
  renderStreakChip(await loadSessions());
  renderDashboard();
  if (activeTab === 'Plan') renderPlan();
};

// ── Skeleton loaders (shown while IndexedDB/stats resolve) ────────────────────
// Each skeleton reuses the real component's container classes (workout-card,
// next-card, snap-tile, stats-card, lib-row…) so padding, borders and heights
// match the loaded UI exactly; only the text/icons are swapped for .sk bars.
const sk = (w, h = 10, extra = '') => `<span class="sk" style="width:${w};height:${h}px;${extra}"></span>`;
const skWrap = html => `<div class="sk-wrap" aria-hidden="true">${html}</div>`;

function workoutCardSkeleton() {
  return `<div class="workout-card">
    <div class="wc-header">${sk('42%', 14)}${sk('46px', 9)}</div>
    <div class="wc-meta">${sk('58%', 10)}</div>
    <div class="wc-exercises">${sk('74px', 18, 'border-radius:5px')}${sk('92px', 18, 'border-radius:5px')}${sk('64px', 18, 'border-radius:5px')}</div>
  </div>`;
}
function skeletonCards(n = 2) {
  return skWrap(Array.from({ length: n }, workoutCardSkeleton).join(''));
}
function dashTopSkeleton() {
  const tile = () => `<div class="snap-tile">
    ${sk('26px', 26, 'border-radius:8px')}
    <div>${sk('70%', 15)}${sk('55%', 8, 'margin-top:5px')}</div>
    ${sk('80%', 8)}
  </div>`;
  return skWrap(`
    <div class="dash-datehead">${sk('120px', 26)}${sk('84px', 10)}</div>
    <div class="next-card">
      ${sk('46%', 10, 'margin-bottom:10px')}
      ${sk('62%', 24, 'margin-bottom:8px')}
      ${sk('100%', 10, 'margin-bottom:6px')}${sk('72%', 10, 'margin-bottom:14px')}
      <div class="next-tags">${sk('70px', 20, 'border-radius:5px')}${sk('88px', 20, 'border-radius:5px')}${sk('62px', 20, 'border-radius:5px')}</div>
      <div class="next-actions">${sk('auto', 52, 'flex:1;border-radius:14px')}${sk('88px', 52, 'border-radius:14px')}</div>
    </div>
    <div class="dash-snapshot">${tile()}${tile()}${tile()}</div>`);
}
function statsSkeleton() {
  const cells = Array.from({ length: 35 }, () => `<div class="cal-cell"></div>`).join('');
  const monthStat = () => `<div class="month-stat">${sk('48%', 20, 'margin:0 auto 6px')}${sk('60%', 8, 'margin:0 auto')}</div>`;
  const statBox = () => `<div class="stat-box">${sk('50%', 18, 'margin:0 auto 6px')}${sk('70%', 8, 'margin:0 auto')}</div>`;
  const prRow = (last) => `<div class="pr-row">
    <div class="pr-rail">${sk('30px', 30, 'border-radius:9px')}</div>
    <div class="pr-info" style="${last ? 'padding-bottom:0' : ''}">
      <div class="pr-l1">${sk('48%', 12)}${sk('40px', 9)}</div>${sk('64%', 9, 'margin-top:6px')}
    </div></div>`;
  return skWrap(`
    <div class="seg">${sk('auto', 34, 'flex:1;border-radius:9px')}${sk('auto', 34, 'flex:1;border-radius:9px;background:none')}</div>
    <div class="stats-card month-card">
      <div class="month-nav">${sk('34px', 34, 'border-radius:8px')}${sk('120px', 16)}${sk('34px', 34, 'border-radius:8px')}</div>
      <div class="month-totals">${monthStat()}${monthStat()}${monthStat()}</div>
      <div class="cal-dow">${Array.from({ length: 7 }, () => `<span>${sk('8px', 8, 'margin:0 auto')}</span>`).join('')}</div>
      <div class="cal-grid">${cells}</div>
    </div>
    <div class="stats-totals">${Array.from({ length: 5 }, statBox).join('')}</div>
    <div class="stats-card">${sk('34%', 13, 'margin-bottom:14px')}${prRow()}${prRow()}${prRow(true)}</div>`);
}
function historySkeleton() {
  return skWrap(`<div class="month-heading">${sk('110px', 10)}</div>` +
    Array.from({ length: 4 }, workoutCardSkeleton).join(''));
}
function libRowsSkeleton(n = 8) {
  return Array.from({ length: n }, () => `<div class="lib-row">
    <div class="lib-row-l1">${sk('52%', 14)}${sk('58px', 10, 'margin-left:auto')}</div>
    <div class="lib-row-l2">${sk('38%', 9)}${sk('56px', 16, 'margin-left:auto;border-radius:4px')}</div>
  </div>`).join('');
}
// Library → Exercises: categories start collapsed (dot, name, count, sets/wk, chevron)
// unless a narrowing filter is on, in which case the group is open with its rows.
function libExercisesSkeleton(expanded = false) {
  const head = () => `<button class="lib-group-head" tabindex="-1">
    ${sk('8px', 8, 'border-radius:50%')}${sk('84px', 10)}${sk('16px', 9)}
    ${sk('48px', 9, 'margin-left:auto')}${sk('10px', 10, 'margin-left:6px')}
  </button>`;
  return skWrap(expanded
    ? head() + `<div class="lib-group-body">${libRowsSkeleton(5)}</div>` + head()
    : Array.from({ length: 8 }, head).join(''));
}
// Library → Splits: heading, active split with workout-name rows, "Other splits"
// and "Browse ready-made splits" disclosure rows, then the New split button.
function libSplitsSkeleton() {
  const wRow = () => `<div class="sp-w">${sk('14px', 10, 'margin:0 3px')}<div class="tc-main" style="flex:1">${sk('46%', 12)}</div>${sk('44px', 9)}</div>`;
  const disclose = (w) => `<div class="lib-disclose">${sk(w, 12)}${sk('14px', 9, 'margin-left:auto')}${sk('10px', 10)}</div>`;
  return skWrap(`
    <div class="lib-routines-head">${sk('88px', 12)}</div>
    <div class="sp-card">
      <div class="sp-head">${sk('42px', 16, 'border-radius:5px')}${sk('40%', 14)}${sk('72px', 10, 'margin-left:auto')}</div>
      <div class="sp-workouts">${wRow()}${wRow()}${wRow()}${wRow()}</div>
    </div>
    ${disclose('96px')}${disclose('170px')}
    <div class="sp-actions" style="margin-top:12px">${sk('auto', 34, 'flex:1;border-radius:8px')}</div>`);
}

// ── Dashboard render ──────────────────────────────────────────────────────────
// ISO-8601 week number (Mon-based), for the "Week N · day N" header line.
function isoWeek(d) {
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - day + 3);
  const firstThu = new Date(Date.UTC(date.getUTCFullYear(), 0, 4));
  const fday = (firstThu.getUTCDay() + 6) % 7;
  firstThu.setUTCDate(firstThu.getUTCDate() - fday + 3);
  return 1 + Math.round((date - firstThu) / (7 * 86400000));
}

// Next workout = the one after the last logged session of the active split, in
// split order (see nextWorkout in splits.js). Order is the only rule.
const DAY_MS = 86400000;
const agoTxt = ts => {
  const d = ts ? Math.floor((Date.now() - ts) / DAY_MS) : null;
  return d == null ? 'never' : d === 0 ? 'today' : d === 1 ? 'yesterday' : `${d}d ago`;
};

// Hero for the optional extra day: says when to do it, and that skipping is fine.
function optionalDayCard(t, next, st, sessions) {
  const when = st.planned ? 'You planned this for today.'
    : st.run >= 3 ? `You've trained ${st.run} days in a row, so rest today if you can and do this by Sunday.`
    : 'Do it today or any day up to Sunday.';
  const lastTs = Math.max(0, ...sessions.filter(s => s.workoutId === t.id).map(sessionTs));
  return heroCard(t, {
    eyebrow: `OPTIONAL · ${st.mainDone} of ${st.mainTotal} main days done this week`,
    rationale: `${when} Short on time? Skip it. ${next.workout.name} is next either way.`,
    lastTs, more: 'Choose another workout',
  });
}

// Hero when the answer is "rest": the week is full, or the last main day was
// today and the optional one waits until tomorrow. The chooser is one tap away.
function restCard(next, st, optional) {
  const full = st.kind === 'rest';
  const eyebrow = full ? `WEEK DONE · ${st.count} sessions` : `DONE FOR TODAY · all ${st.mainTotal} main days in`;
  const title = full ? 'Rest until Monday' : 'Rest today';
  const body = full ? `Next up: ${next.workout.name}.`
    : `${optional.name} is there from tomorrow if you have a free day by Sunday. Otherwise ${next.workout.name} is next.`;
  return `
    <div class="next-card">
      <div class="next-eyebrow">${icon('moon', { size: 13 })} ${esc(eyebrow)}</div>
      <div class="next-name">${title}</div>
      <div class="next-rationale">${esc(body)}</div>
      <div class="next-actions">
        <button class="next-more" style="flex:1;min-height:48px">${icon('dumbbell', { size: 16 })} Train anyway</button>
      </div>
    </div>`;
}

function nextSessionCard(next, split, sessions) {
  const t = next.workout;
  let rationale = '';
  const byCat = {}; weeklySetsByCategory(sessions).rows.forEach(r => { byCat[r.cat] = r.perWk; });
  const catSets = {};
  t.exercises.forEach(e => { if (e.category && e.category !== 'Cardio') catSets[e.category] = (catSets[e.category] || 0) + (e.sets?.length || 0); });
  const primary = Object.entries(catSets).sort((a, b) => b[1] - a[1])[0];
  if (primary && byCat[primary[0]] != null) {
    const cur = Math.round(byCat[primary[0]]);
    const to = Math.round(byCat[primary[0]] + primary[1]);
    rationale = `${primary[0]} sits at ${cur} sets/wk — this session brings it to ${to}.`;
  }
  return heroCard(t, {
    eyebrow: `NEXT · ${split.name} · ${next.index + 1} of ${split.workouts.length}`,
    rationale, lastTs: next.lastTsById.get(t.id), more: 'Choose another workout from this split',
  });
}

// Shared hero layout: one workout with Start + Swap.
function heroCard(t, { eyebrow, rationale, lastTs, more }) {
  const exNames = (t.exercises || []).map(e => e.name);
  const tags = exNames.slice(0, 3).map(n => `<span class="next-tag">${esc(n)}</span>`).join('')
    + (exNames.length > 3 ? `<span class="next-tag">+${exNames.length - 3} more</span>` : '');
  const totalSets = t.exercises.reduce((a, e) => a + (e.sets?.length || 0), 0);
  const mins = Math.max(20, Math.round(totalSets * 3.5 / 5) * 5);
  const facts = `${t.exercises.length} exercises · ~${mins} min · ${lastTs ? `last done ${agoTxt(lastTs)}` : 'not done yet'}.`;
  return `
    <div class="next-card">
      <div class="next-eyebrow">${icon('zap', { size: 13 })} ${esc(eyebrow)}</div>
      <div class="next-name">${esc(t.name)}</div>
      <div class="next-rationale">${esc(`${facts} ${rationale}`.trim())}</div>
      <div class="next-tags">${tags}</div>
      <div class="next-actions">
        <button class="next-start" data-tid="${t.id}">${icon('play', { size: 19 })} Start ${esc(t.name)}</button>
        <button class="next-more" aria-label="${esc(more)}">${icon('repeat', { size: 16 })} Swap</button>
      </div>
    </div>`;
}

// No active split, or an active split with no workouts yet.
function emptyHeroCard(split = null) {
  const title = split ? `${split.name} is empty` : 'No split yet';
  const body = split
    ? 'Add workouts to this split, or start an empty workout and save it as one.'
    : 'Pick a ready-made split from the Split Library, or build your own in Library → Your splits.';
  return `
    <div class="next-card">
      <div class="next-eyebrow">${icon('zap', { size: 13 })} GET STARTED</div>
      <div class="next-name">${esc(title)}</div>
      <div class="next-rationale">${esc(body)}</div>
      <div class="next-actions">
        <button class="next-start hero-empty-start">${icon('play', { size: 19 })} Start empty workout</button>
        <button class="next-more hero-empty-lib" aria-label="${split ? 'Edit split' : 'Browse splits'}"${split ? ` data-split="${esc(split.id)}"` : ''}>${icon(split ? 'pencil' : 'book-open', { size: 20 })}</button>
      </div>
    </div>`;
}

// The Coach tab no longer carries an attention sticker — proactive coach content
// lives on Home now (renderDashCoach), so there's nothing to badge here. Kept as a
// guaranteed clear so any previously-stuck badge is removed on the next render.
function updateCoachBadge() {
  const tab = document.querySelector('.tab[data-tab="Coach"]');
  tab?.querySelector('.tab-badge')?.remove();
}

// Swap sheet: the active split's workouts in split order (next marked), then its
// optional extra day if it has one.
// Editing (reorder, add, remove, move) lives in the split editor.
function renderRoutinesChooser(split, next = null, optional = null, status = null, sessions = []) {
  const tmplEl = document.getElementById('templatesList');
  if (!tmplEl) return;
  const ws = split?.workouts || [];
  document.getElementById('chooserTitle').textContent = split ? split.name : 'No active split';
  document.getElementById('routinesEmpty').style.display = ws.length ? 'none' : '';
  document.getElementById('routinesHint').style.display = ws.length ? '' : 'none';
  document.getElementById('chooserEditSplit').style.display = split ? '' : 'none';

  const optionalNow = status?.kind === 'optional' && (status.planned || !status.trainedToday);
  const optionalTs = optional ? Math.max(0, ...sessions.filter(s => s.workoutId === optional.id).map(sessionTs)) : 0;
  tmplEl.innerHTML = ws.map((t, i) => `
      <div class="template-card" data-tid="${t.id}">
        <span class="tc-num">${i + 1}</span>
        <div class="tc-main">
          <div class="tc-name">${esc(t.name)}${!optionalNow && next && t.id === next.workout.id ? '<span class="tc-next-badge">Next</span>' : ''}</div>
          <div class="tc-ex">${t.exercises.map(e => esc(e.name)).join(' · ')}</div>
        </div>
        <span class="tc-when">${agoTxt(next?.lastTsById.get(t.id))}</span>
      </div>`).join('') + (optional ? `
      <div class="template-card" data-tid="${optional.id}">
        <span class="tc-num">+</span>
        <div class="tc-main">
          <div class="tc-name">${esc(optional.name)}${optionalNow ? '<span class="tc-next-badge">Now</span>' : ''}</div>
          <div class="tc-ex">${optional.exercises.map(e => esc(e.name)).join(' · ')}</div>
        </div>
        <span class="tc-when">${agoTxt(optionalTs)}</span>
      </div>` : '');

  tmplEl.querySelectorAll('.template-card').forEach(card => {
    card.addEventListener('click', () => {
      const t = ws.find(x => x.id === card.dataset.tid);
      if (!t && card.dataset.tid !== optional?.id) return;
      closeRoutineChooser();
      startEmptyWorkout(t ? startable(split, t) : optional);
    });
  });
  refreshIcons();
}

document.getElementById('chooserClose').onclick = closeRoutineChooser;

function openRoutineChooser() {
  document.getElementById('routineChooser').classList.add('open');
}
function closeRoutineChooser() {
  document.getElementById('routineChooser').classList.remove('open');
}
document.getElementById('routineChooser').addEventListener('click', e => {
  if (e.target === document.getElementById('routineChooser')) closeRoutineChooser();
});

// ── Plan tab (weekly schedule) ─────────────────────────────────────────────────
let planWeekOffset = 0;
function slideWeek(dir) {
  document.querySelectorAll('#planBody .week-strip, #planBody .day-list').forEach(el => flash(el, 'm-week-' + dir));
}

async function renderPlan() {
  const el = document.getElementById('planBody');
  const [{ splits, active }, sessions, streakSettings, planMap] = await Promise.all([
    getSplitState(), loadSessions(), getStreakSettings(), getWeekPlanMap()]);
  const templates = active ? active.workouts.map(w => startable(active, w)) : [];
  const optional = active ? await getOptionalDay(splits, active.id) : null;
  const base = new Date(); base.setDate(base.getDate() + planWeekOffset * 7);
  const start = mondayOf(base);
  const end = new Date(start); end.setDate(start.getDate() + 7);
  const todayStr = ymd(new Date());
  const rangeLbl = `${start.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} – ${new Date(end.getTime() - 86400000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`;

  const byDate = {};
  sessions.forEach(s => { const d = s.date || (s.startTime || '').slice(0, 10); (byDate[d] = byDate[d] || []).push(s); });
  // Assignments can point at a workout in any split (planned before a switch).
  const tById = id => { const hit = findWorkout(splits, id); return hit ? startable(hit.split, hit.workout) : null; };
  // Today onward is filled from the active split in order; rest days push it back.
  const weekEnd = ymd(end.getTime() - 86400000);
  const proj = weekEnd >= todayStr
    ? projectPlan({ split: active, sessions, planMap, today: todayStr, until: weekEnd, optional }) : {};

  const days = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(start); d.setDate(start.getDate() + i);
    const ds = ymd(d);
    const p = proj[ds];
    days.push({ ds, dow: d.toLocaleDateString('en-GB', { weekday: 'short' }), num: d.getDate(),
      isToday: ds === todayStr, past: ds < todayStr, done: byDate[ds] || [],
      rest: !!p?.rest, auto: !!p?.auto, optional: !!p?.optional, assigned: p?.workoutId ? tById(p.workoutId) : null });
  }

  const strip = days.map(dy => {
    let dot;
    if (dy.done.length) dot = `<span class="wdot done">${icon('check', { size: 12 })}</span>`;
    else if (dy.isToday && !dy.rest) dot = `<span class="wdot now">•</span>`;
    else if (dy.past || dy.rest)     dot = `<span class="wdot rest"></span>`;
    else                  dot = `<span class="wdot up"></span>`;
    return `<div class="wcol${dy.isToday ? ' today' : ''}"><span class="wdow">${dy.dow}</span><span class="wnum">${dy.num}</span>${dot}</div>`;
  }).join('');

  const dayCards = days.map(dy => {
    const lbl = `${dy.dow} ${dy.num}${dy.isToday ? ' · Today' : ''}`;
    if (dy.done.length) {
      const s = dy.done[0];
      const vol = (s.exercises || []).flatMap(e => (e.sets || []).filter(st => st.done)).reduce((a, st) => a + (st.weight || 0) * (st.reps || 1), 0);
      const meta = s.pbs?.length ? `<span class="dpb">${icon('trophy', { size: 12 })} ${s.pbs.length} PB${s.pbs.length > 1 ? 's' : ''}</span>` : `${Math.round(vol).toLocaleString()} kg`;
      return `<div class="dcard done" data-open="${esc(s.id)}">
        <span class="dstate done">${icon('check', { size: 16 })}</span>
        <div class="dbody"><div class="dday">${lbl}</div><div class="dname">${esc(s.title || 'Workout')}${dy.done.length > 1 ? ` +${dy.done.length - 1}` : ''}</div>
        <div class="dmeta">${fmtTime(s.duration || 0)} · ${meta}</div></div></div>`;
    }
    if (dy.rest) {
      return `<div class="dcard rest" data-assign="${dy.ds}"><span class="dstate rest">${icon('moon', { size: 15 })}</span>
        <div class="dbody"><div class="dday"${dy.isToday ? ' style="color:var(--blue)"' : ''}>${lbl}</div><div class="dname muted">Rest day</div>
        <div class="dmeta">${dy.auto ? 'Week is full' : 'Split moves back a day'} · tap to change</div></div></div>`;
    }
    if (dy.isToday) {
      const t = dy.assigned;
      const body = t
        ? `<div class="dname">${esc(t.name)}</div><div class="dmeta">${dy.optional ? 'optional · ' : ''}${t.exercises.length} exercises</div>`
        : `<div class="dname">Open workout</div><div class="dmeta">Tap to choose a workout</div>`;
      return `<div class="dcard today" data-assign="${dy.ds}">
        <span class="dstate today">${icon('dumbbell', { size: 15 })}</span>
        <div class="dbody"><div class="dday" style="color:var(--blue)">${lbl}</div>${body}</div>
        ${t ? `<button class="dstart" data-start="${t.id}">Start</button>` : ''}</div>`;
    }
    if (dy.assigned) {
      return `<div class="dcard" data-assign="${dy.ds}">
        <span class="dstate up">${icon('dumbbell', { size: 15 })}</span>
        <div class="dbody"><div class="dday">${lbl}</div><div class="dname">${esc(dy.assigned.name)}</div>
        <div class="dmeta">${dy.optional ? 'optional' : dy.auto ? 'up next in split' : 'planned'} · ${dy.assigned.exercises.length} exercises</div></div></div>`;
    }
    if (dy.past) {
      return `<div class="dcard rest"><span class="dstate rest">${icon('moon', { size: 15 })}</span>
        <div class="dbody"><div class="dday">${lbl}</div><div class="dname muted">Rest day</div></div></div>`;
    }
    return `<div class="dcard" data-assign="${dy.ds}"><span class="dstate up">${icon('plus', { size: 15 })}</span>
      <div class="dbody"><div class="dday">${lbl}</div><div class="dname muted">Open</div><div class="dmeta">Tap to plan a workout</div></div></div>`;
  }).join('');

  const { thisWeekCount, target, pausedNow } = computeStreak(sessions, streakSettings);
  const imbalance = generateCoachFindings(sessions).find(f => f.severity === 'warn');
  const streakLine = thisWeekCount >= target
    ? `You've hit your <b>${target}/week</b> target — nice.`
    : pausedNow
      ? `Your streak is <b>paused</b> while you're unwell — rest up, it'll be waiting.`
      : `You're at <b>${thisWeekCount}/${target}</b> this week — ${target - thisWeekCount} to go.`;
  const noteBody = imbalance ? `${streakLine} Coach flagged an ${esc(imbalance.eyebrow.toLowerCase())}: ${esc(imbalance.body)}` : streakLine;
  const noteHTML = `<div class="plan-note"><span class="ci">${icon('bot', { size: 19 })}</span><div class="plan-note-body">${noteBody}</div></div>`;

  // Weekly volume — this week's completed sets vs one full rotation of the active split.
  const catAlias = c => (['Quads', 'Hamstrings', 'Glutes', 'Calves'].includes(c)) ? 'Legs'
    : (['Biceps', 'Triceps'].includes(c)) ? 'Arms' : c;
  const CATS = ['Chest', 'Back', 'Legs', 'Shoulders', 'Arms', 'Core'];
  const cur = {}, plan = {};
  sessions.forEach(s => { const d = s.date || (s.startTime || '').slice(0, 10);
    if (d >= ymd(start) && d < ymd(end)) (s.exercises || []).forEach(e => { const c = catAlias(e.category); cur[c] = (cur[c] || 0) + (e.sets || []).filter(st => st.done).length; }); });
  templates.forEach(t => (t.exercises || []).forEach(e => { const c = catAlias(e.category); plan[c] = (plan[c] || 0) + (e.sets?.length || 0); }));
  const curTotal = Object.values(cur).reduce((a, b) => a + b, 0);
  const planTotal = Object.values(plan).reduce((a, b) => a + b, 0) || 1;
  const barColors = { Chest: 'var(--red)', Back: 'var(--blue)', Legs: 'var(--green)', Shoulders: 'var(--purple)', Arms: 'var(--amber)', Core: 'var(--orange)' };
  const mrows = CATS.filter(c => plan[c] || cur[c]).map(c => {
    const p = plan[c] || 0, cu = cur[c] || 0, pct = p ? Math.min(100, (cu / p) * 100) : (cu ? 100 : 0), behind = p && cu < p * 0.6;
    return `<div class="plan-mrow"><span class="plan-mcat${behind ? ' behind' : ''}">${c}</span>
      <span class="plan-mtrack"><span class="plan-mfill" style="width:${pct.toFixed(0)}%;background:${behind ? 'var(--amber)' : (barColors[c] || 'var(--blue)')}"></span></span>
      <span class="plan-mval${behind ? ' behind' : ''}">${cu}/${p}</span></div>`;
  }).join('');
  const volHTML = `<div class="plan-vcard">
    <div class="plan-vtop"><span class="plan-vtitle">Weekly training volume</span><span class="plan-vsub">${curTotal} / ${planTotal} sets</span></div>
    <div class="plan-vbar"><div class="plan-vfill" style="width:${Math.min(100, (curTotal / planTotal) * 100).toFixed(0)}%"></div></div>
    ${mrows || '<div class="stats-empty">Add workouts to your split to see planned volume.</div>'}
    <button class="plan-vlink" id="planToBalance">See full muscle balance ${icon('arrow-right', { size: 14 })}</button>
  </div>`;

  el.innerHTML = `
    <div class="plan-head"><span class="plan-title">Plan</span>
      <span class="plan-wknav"><button id="planPrev">${icon('chevron-left', { size: 16 })}</button><span>${rangeLbl}</span><button id="planNext">${icon('chevron-right', { size: 16 })}</button></span>
    </div>
    <div class="week-strip">${strip}</div>
    <div class="section-heading" style="margin-bottom:10px">${planWeekOffset === 0 ? 'This week' : 'Week'}</div>
    <div class="day-list">${dayCards}</div>
    ${noteHTML}
    ${volHTML}`;
  refreshIcons();

  document.getElementById('planPrev').onclick = async () => { planWeekOffset--; await renderPlan(); slideWeek('prev'); };
  document.getElementById('planNext').onclick = async () => { planWeekOffset++; await renderPlan(); slideWeek('next'); };
  document.getElementById('planToBalance').onclick = () => document.querySelector('.tab[data-tab="Stats"]').click();
  el.querySelectorAll('.dstart').forEach(b => b.onclick = e => { e.stopPropagation(); const t = tById(b.dataset.start); if (t) startEmptyWorkout(t); });
  el.querySelectorAll('.dcard[data-open]').forEach(c => c.onclick = () => openHistoryDetail(c.dataset.open));
  el.querySelectorAll('.dcard[data-assign]').forEach(c => c.onclick = () => assignPlanDay(c.dataset.assign, optional ? [...templates, optional] : templates));
}

function assignPlanDay(date, templates) {
  const back = document.createElement('div');
  back.className = 'modal-backdrop open';
  back.innerHTML = `<div class="modal">
    <p class="modal-title">Plan ${esc(fmtDate(date))}</p>
    ${templates.length ? '' : '<div class="routines-empty">No active split — set one in Library → Your splits.</div>'}
    ${templates.map(t => `<button class="sheet-btn" data-tid="${esc(t.id)}">${esc(t.name)} — ${t.exercises.length} exercises</button>`).join('')}
    <button class="sheet-btn" data-tid="${REST_DAY}">${icon('moon', { size: 15 })} Rest day — split moves back a day</button>
    <button class="sheet-btn" data-clear="1" style="color:var(--text-muted)">Follow split (auto)</button>
    <button class="sheet-btn" data-cancel="1" style="text-align:center;background:none;color:var(--text-muted)">Cancel</button>
  </div>`;
  document.body.appendChild(back);
  syncScrollLock();
  const close = () => { back.remove(); syncScrollLock(); };
  back.addEventListener('click', async e => {
    const btn = e.target.closest('button');
    if (e.target === back || btn?.dataset.cancel) return close();
    if (btn?.dataset.clear) { await setPlanDay(date, null); close(); renderPlan(); return; }
    if (btn?.dataset.tid)   { await setPlanDay(date, btn.dataset.tid); close(); renderPlan(); }
  });
}

async function renderDashboard() {
  const dashTop = document.getElementById('dashTop');
  const recentEl0 = document.getElementById('recentList');
  if (recentEl0 && !recentEl0.children.length) recentEl0.innerHTML = skeletonCards(3);
  if (dashTop && !dashTop.children.length) dashTop.innerHTML = dashTopSkeleton();

  const [{ splits, active }, sessions, streakSettings, bodyLog, nutri, planMap] = await Promise.all([
    getSplitState(), loadSessions(), getStreakSettings(), getBodyLog(), getNutritionToday(), getWeekPlanMap()]);
  const body = bodyStats(bodyLog);
  const next = nextWorkout(active, sessions);
  const optional = active ? await getOptionalDay(splits, active.id) : null;
  const status = weekStatus({ split: active, optional, sessions, planMap, today: localYMD() });
  renderRoutinesChooser(active, next, optional, status, sessions);
  renderStreakChip(sessions); // keeps the (hidden) chip fresh for the settings modal

  const now = new Date();
  const weekday = now.toLocaleDateString('en-GB', { weekday: 'long' });
  const weekNo = isoWeek(now);
  const dayNo = ((now.getDay() + 6) % 7) + 1;
  const { weeks, thisWeekCount, target, pausedNow } = computeStreak(sessions, streakSettings);

  const ym = localYMD(now).slice(0, 7);
  const monthVol = sessions
    .filter(s => (s.date || s.startTime || '').slice(0, 7) === ym)
    .flatMap(s => (s.exercises || []).flatMap(e => (e.sets || []).filter(st => st.done)))
    .reduce((a, st) => a + (st.weight || 0) * (st.reps || 1), 0);

  const heroHTML = !next ? emptyHeroCard(active)
    : status.kind === 'rest' || (status.kind === 'optional' && status.trainedToday && !status.planned) ? restCard(next, status, optional)
    : status.kind === 'optional' ? optionalDayCard(optional, next, status, sessions)
    : nextSessionCard(next, active, sessions);

  const streakVal = weeks > 0 ? `${weeks} wk${weeks > 1 ? 's' : ''}` : pausedNow && thisWeekCount < target ? 'Paused' : `${thisWeekCount}/${target}`;
  // Snapshot: the two halves of the app on one screen — training streak, body, nutrition.
  const bodyTile = body
    ? `<div><div class="snap-val">${body.latest} kg</div><div class="snap-lbl">Bodyweight</div></div>
       <div class="snap-sub flat">${body.delta ? icon(body.delta < 0 ? 'trending-down' : 'trending-up', { size: 12 }) : ''}${body.delta ? Math.abs(body.delta) + ' kg' : 'steady'}</div>`
    : `<div><div class="snap-val">Log</div><div class="snap-lbl">Bodyweight</div></div><div class="snap-sub flat">Tap to add</div>`;
  const calRing = nutri && nutri.goal
    ? (() => { const pct = Math.max(0, Math.min(1, nutri.kcal / nutri.goal)); const C = 81.7, off = C * (1 - pct);
        return `<span class="snap-ring"><svg width="30" height="30" viewBox="0 0 30 30"><circle cx="15" cy="15" r="13" fill="none" stroke="rgba(255,255,255,0.10)" stroke-width="4"/><circle cx="15" cy="15" r="13" fill="none" stroke="var(--orange)" stroke-width="4" stroke-linecap="round" stroke-dasharray="${C}" stroke-dashoffset="${off.toFixed(1)}" transform="rotate(-90 15 15)"/></svg><span class="rc" style="color:var(--orange)">${Math.round(pct * 100)}%</span></span>`; })()
    : `<span class="snap-ico" style="background:rgba(var(--orange-rgb),0.16);color:var(--fuel)">${icon('utensils', { size: 15 })}</span>`;
  const calTile = nutri
    ? `<div><div class="snap-val">${nutri.kcal.toLocaleString()}</div><div class="snap-lbl">${nutri.goal ? `of ${nutri.goal.toLocaleString()} kcal` : 'kcal today'}</div></div>
       <div class="snap-sub flat">${nutri.protein != null ? nutri.protein + 'g protein · ' : ''}ARC Fuel</div>`
    : `<div><div class="snap-val">Calories</div><div class="snap-lbl">via ARC Fuel</div></div><div class="snap-sub flat">Open ${icon('arrow-right', { size: 11 })}</div>`;
  const tilesHTML = `
    <div class="dash-snapshot">
      <div class="snap-tile" id="tileStreak">
        <span class="snap-ico" style="background:rgba(var(--teal-rgb),0.14);color:var(--prog)">${icon('flame', { size: 16 })}</span>
        <div><div class="snap-val">${streakVal}</div><div class="snap-lbl">Streak${pausedNow && thisWeekCount < target && weeks > 0 ? ' · paused' : ''}</div></div>
        <div class="snap-sub flat">${thisWeekCount} / ${target} this week</div>
      </div>
      <div class="snap-tile" id="tileBody">
        <span class="snap-ico" style="background:rgba(var(--orange-rgb),0.16);color:var(--fuel)">${icon('scale', { size: 16 })}</span>
        ${bodyTile}
      </div>
      <div class="snap-tile" id="tileCal">
        ${calRing}
        ${calTile}
      </div>
    </div>`;

  dashTop.innerHTML = `
    <div class="dash-datehead">
      <span class="dash-weekday">${weekday}</span>
      <span class="dash-weekmeta">Week ${weekNo} · day ${dayNo}</span>
    </div>
    ${heroHTML}
    ${seasonalReviewCard(sessions, now)}
    ${tilesHTML}`;
  wireYearReview(dashTop);

  // Wire the hero + tiles
  const startBtn = dashTop.querySelector('.next-start[data-tid]');
  if (startBtn) startBtn.onclick = () => startEmptyWorkout(status.kind === 'optional' ? optional : startable(active, next.workout));
  dashTop.querySelector('.next-more:not(.hero-empty-lib)')?.addEventListener('click', openRoutineChooser);
  dashTop.querySelector('.hero-empty-start')?.addEventListener('click', () => startEmptyWorkout());
  dashTop.querySelector('.hero-empty-lib')?.addEventListener('click', e => {
    const id = e.currentTarget.dataset.split;
    if (id) openSplitEditor(id); else openSplitLibrary();
  });
  dashTop.querySelector('#tileStreak')?.addEventListener('click', () => document.getElementById('streakChip').click());
  dashTop.querySelector('#tileBody')?.addEventListener('click', () => openBodyweightModal());
  dashTop.querySelector('#tileCal')?.addEventListener('click', () => { try { window.open(CALORIE_APP_URL, '_blank'); } catch (_) { location.href = CALORIE_APP_URL; } });

  // Proactive coach content (daily pick + observations) lives on Home now — the
  // base of operations, rendered into #dashCoach below the snapshot. The Coach tab
  // is reserved for direct questions, so it carries no attention sticker.
  renderDashCoach(sessions);
  updateCoachBadge();

  const recentEl = document.getElementById('recentList');
  if (!sessions.length) {
    recentEl.innerHTML = `<div class="empty-state">No workouts yet.<br>Start a workout, or restore from cloud in Stats.</div>`;
    return;
  }
  // Show a few recent workouts so the home screen fills the viewport rather than
  // trailing off into empty space above the tab bar. Heading matches the count.
  const recent = sessions.slice(0, 4);
  const headingEl = document.getElementById('dashRecentHeading');
  if (headingEl) headingEl.textContent = recent.length > 1 ? 'Recent' : 'Last session';
  recentEl.innerHTML = recent.map(s => workoutCard(s)).join('');
  recentEl.querySelectorAll('.workout-card').forEach(card => {
    card.onclick = () => openHistoryDetail(card.dataset.sid);
  });
}

function workoutCard(s, { tags = true } = {}) {
  const exList = (s.exercises||[]).slice(0,4).map(e => `<span class="wc-ex-tag">${esc(e.name)}</span>`).join('');
  const more   = (s.exercises||[]).length > 4 ? `<span class="wc-ex-tag">+${s.exercises.length - 4} more</span>` : '';
  const doneSets = (s.exercises||[]).flatMap(e => (e.sets||[]).filter(st => st.done));
  const vol = doneSets.reduce((a,st) => a + (st.weight||0)*(st.reps||1), 0);
  const pbCount = s.pbs?.length || 0;
  return `
    <div class="workout-card" data-sid="${s.id}">
      <div class="wc-header">
        <span class="wc-title">${esc(s.title||'Workout')}${pbCount ? ` <span class="wc-pb">${icon('trophy', { size: 12 })} ${pbCount}</span>` : ''}</span>
        <span class="wc-date">${fmtDate(s.date||s.startTime||'')}</span>
      </div>
      <div class="wc-meta">${fmtTime(s.duration||0)} · ${(s.exercises||[]).length} exercises · ${Math.round(vol).toLocaleString()} kg</div>
      ${tags ? `<div class="wc-exercises">${exList}${more}</div>` : ''}
    </div>`;
}

// ── Stats tab ─────────────────────────────────────────────────────────────────
let statsExercise = null;
let statsMonth = null; // { y, m } — defaults to current month
let statsView = 'training'; // 'training' | 'body'

// PR timeline card — banked personal records, newest first, each opens the lift.
function prTimelineHTML(prs) {
  if (!prs.length) return '';
  return `<div class="stats-card">
    <div class="stats-card-title">Recent PRs <span class="stats-card-sub">${prs.length} banked</span></div>
    ${prs.map((p, i) => `
      <div class="pr-row">
        <div class="pr-rail"><span class="pr-dot">${icon('trophy', { size: 15 })}</span>${i < prs.length - 1 ? '<span class="pr-line"></span>' : ''}</div>
        <div class="pr-info" data-ex="${esc(p.exercise)}">
          <div class="pr-l1"><span class="pr-name">${esc(p.exercise)}</span><span class="pr-date">${relTime(p.ts)}</span></div>
          <div class="pr-detail">${esc(p.label || p.type || 'New personal record')}</div>
        </div>
      </div>`).join('')}
  </div>`;
}

// Muscle-balance action strip — surfaces the top coach finding with a one-tap fix.
function mbFixHTML(sessions) {
  const f = generateCoachFindings(sessions).find(x => x.severity === 'warn' || x.severity === 'stalling');
  if (!f) return '';
  const a = (f.actions || []).find(x => x.kind === 'primary');
  return `<div class="mb-fix">
    <span class="mb-fix-txt"><b>${esc(f.eyebrow)}.</b> ${esc(f.body)}</span>
    <button class="mb-fix-btn" data-mbprompt="${esc(a?.prompt || '')}" data-mbforce="${esc(a?.force || '')}">${icon('bot', { size: 14 })} Fix with coach</button>
  </div>`;
}

function bwChartSVG(points) {
  if (!points || points.length < 2) return '<div class="stats-empty">Log a few more weigh-ins to see a trend.</div>';
  const w = 330, h = 96, pad = 6, min = Math.min(...points), max = Math.max(...points), span = (max - min) || 1;
  const X = i => (i / (points.length - 1)) * (w - pad * 2) + pad;
  const Y = v => (h - 14) - ((v - min) / span) * (h - 28);
  const line = points.map((v, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(' ');
  const li = points.length - 1;
  return `<svg class="bw-chart" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
    <path d="${line} L${X(li).toFixed(1)},${h} L${X(0).toFixed(1)},${h} Z" fill="rgba(var(--orange-rgb),0.14)"/>
    <path d="${line}" fill="none" stroke="var(--fuel)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="${X(li).toFixed(1)}" cy="${Y(points[li]).toFixed(1)}" r="3.5" fill="var(--fuel)"/>
  </svg>`;
}

function bodyViewHTML(log) {
  const st = bodyStats(log);
  if (!st) {
    return `<div class="stats-card">
      <div class="stats-card-title">Bodyweight</div>
      <div class="stats-empty">No weigh-ins yet — track your bodyweight alongside your lifts.</div>
      <button class="bw-log" id="bwLogBtn">${icon('plus', { size: 16 })} Log today's weight</button>
    </div>`;
  }
  const cls = st.delta < 0 ? 'down' : st.delta > 0 ? 'up' : 'flat';
  const ico = st.delta ? icon(st.delta < 0 ? 'trending-down' : 'trending-up', { size: 13 }) : '';
  const recent = log.slice(-10).reverse();
  return `<div class="stats-card">
    <div class="stats-card-title">Bodyweight <span class="stats-card-sub">${st.n} entr${st.n === 1 ? 'y' : 'ies'}</span></div>
    <div class="bw-top"><span class="bw-val">${st.latest} kg</span><span class="bw-delta ${cls}">${ico}${st.delta ? Math.abs(st.delta) + ' kg' : 'steady'}</span></div>
    ${bwChartSVG(st.points)}
    <button class="bw-log" id="bwLogBtn">${icon('plus', { size: 16 })} Log today's weight</button>
  </div>
  <div class="stats-card">
    <div class="stats-card-title">Recent weigh-ins</div>
    ${recent.map(e => `<div class="ed-hrow"><span class="ed-hdate">${fmtDate(e.date)}</span><span class="ed-hsets">${e.kg} kg</span></div>`).join('')}
  </div>`;
}

async function renderStats() {
  const el = document.getElementById('statsBody');
  if (el && !el.children.length) el.innerHTML = statsSkeleton();
  const [sessions, bodyLog] = await Promise.all([loadSessions(), getBodyLog()]);
  if (!sessions.length && !bodyLog.length) {
    el.innerHTML = `<div class="empty-state">No workouts yet — stats appear after your first logged session.</div>`;
    return;
  }
  const seg = `<div class="seg">
    <button class="${statsView === 'training' ? 'on' : ''}" data-sview="training">Training</button>
    <button class="${statsView === 'body' ? 'on' : ''}" data-sview="body">Body</button>
  </div>`;
  const wireSeg = () => el.querySelectorAll('[data-sview]').forEach(b => b.onclick = () => { statsView = b.dataset.sview; renderStats(); });

  // ── Body view ──
  if (statsView === 'body') {
    el.innerHTML = seg + bodyViewHTML(bodyLog);
    wireSeg();
    el.querySelector('#bwLogBtn')?.addEventListener('click', () => openBodyweightModal());
    return;
  }

  // ── Training view ──
  if (!sessions.length) {
    el.innerHTML = seg + `<div class="empty-state">No training logged yet — switch to Body to track weigh-ins, or start a workout.</div>`;
    wireSeg();
    return;
  }
  const chrono = [...sessions].reverse(); // oldest → newest for charts
  const cchrono = canonicalizeSessions(chrono); // merged identities for the per-lift progression chart
  const totals = lifetimeTotals(sessions);
  const settings = await getStreakSettings();
  const streak = computeStreak(sessions, settings);
  const miles = computeMilestones(sessions, streak.weeks);
  const pbTotal = sessions.reduce((a, s) => a + (s.pbs?.length || 0), 0);
  const trophies = miles.earned.length + pbTotal;
  const freq = exerciseFrequency(canonicalizeSessions(sessions)); // dropdown lists merged identities
  if (statsExercise) statsExercise = canonicalName(statsExercise); // a prior pick may now be a merged-in name
  if (!statsExercise && freq.length) statsExercise = freq[0].name;
  const now = new Date();
  if (!statsMonth) statsMonth = { y: now.getFullYear(), m: now.getMonth() };

  el.innerHTML = seg + `
    ${yearReviewCardHTML(reviewYears(sessions))}
    ${monthlyViewHTML(sessions, statsMonth.y, statsMonth.m)}

    <div class="stats-totals">
      <div class="stat-box"><div class="stat-val">${totals.workouts}</div><div class="stat-label">Workouts</div></div>
      <div class="stat-box"><div class="stat-val">${totals.hours.toFixed(0)}h</div><div class="stat-label">Trained</div></div>
      <div class="stat-box"><div class="stat-val">${(totals.volume/1000).toFixed(1)}t</div><div class="stat-label">Lifted</div></div>
      <div class="stat-box"><div class="stat-val"><span style="color:var(--prog);display:inline-flex;vertical-align:-0.15em">${icon('flame', { size: 17 })}</span> ${streak.weeks}</div><div class="stat-label">Wk streak</div></div>
      <div class="stat-box"><div class="stat-val"><span style="color:var(--amber);display:inline-flex;vertical-align:-0.15em">${icon('trophy', { size: 17 })}</span> ${trophies}</div><div class="stat-label">Trophies</div></div>
    </div>

    ${prTimelineHTML(collectPRs(sessions, 6))}

    ${miles.earned.length ? `
      <div class="stats-card">
        <div class="stats-card-title">Milestones</div>
        <div class="milestone-wrap">${miles.earned.map(m => `<span class="milestone-chip"><span style="color:var(--amber);display:inline-flex;vertical-align:-0.18em">${icon(MILESTONE_ICONS[m.icon] || 'award', { size: 14 })}</span> ${esc(m.label)}</span>`).join('')}</div>
      </div>` : ''}

    ${weeklyVolumeHTML(chrono)}
    ${muscleBalanceHTML(chrono)}
    ${mbFixHTML(sessions)}

    <div class="stats-card">
      <div class="stats-card-title">Exercise progression</div>
      <select class="form-input" id="statsExSelect" style="margin-bottom:10px">
        ${freq.slice(0, 40).map(f => `<option ${f.name === statsExercise ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}
      </select>
      <div id="statsProgression"></div>
    </div>
  `;
  wireSeg();
  wireYearReview(el);

  // PR timeline rows → exercise detail
  el.querySelectorAll('.pr-info[data-ex]').forEach(r => r.onclick = () => openExerciseDetail(r.dataset.ex));
  // Muscle-balance fix → coach
  el.querySelector('.mb-fix-btn')?.addEventListener('click', e => {
    const b = e.currentTarget;
    if (b.dataset.mbprompt) askCoachFromHome(b.dataset.mbprompt, b.dataset.mbforce || false);
  });

  // Month navigation
  const shiftMonth = delta => {
    let { y, m } = statsMonth;
    m += delta;
    if (m < 0) { m = 11; y--; }
    if (m > 11) { m = 0; y++; }
    statsMonth = { y, m };
    renderStats();
  };
  document.getElementById('monthPrev').onclick = () => shiftMonth(-1);
  const nextBtn = document.getElementById('monthNext');
  if (nextBtn && !nextBtn.disabled) nextBtn.onclick = () => shiftMonth(1);

  // Tap a calendar day → open/edit that day's workout, or backfill an empty day.
  el.querySelectorAll('.cal-cell[data-date]').forEach(cell => {
    cell.onclick = () => openDayFromCalendar(cell.dataset.date, sessions);
  });

  const renderProg = () => {
    document.getElementById('statsProgression').innerHTML =
      statsExercise ? progressionHTML(cchrono, statsExercise) : '';
  };
  document.getElementById('statsExSelect').onchange = e => { statsExercise = e.target.value; renderProg(); };
  renderProg();
}

// ── Year in review ────────────────────────────────────────────────────────────
function wireYearReview(root) {
  root.querySelectorAll('.yr-entry [data-year]').forEach(b => b.onclick = () => showYearReview(+b.dataset.year));
}
async function showYearReview(year) {
  const [sessions, { target, sick }] = await Promise.all([loadSessionsCanonical(), getStreakSettings()]);
  const review = buildYearReview(sessions, year, { target, sick });
  if (!review) return;
  // Newest year opened: looking back at 2024 must not bring this year's card back.
  try { localStorage.setItem('arc-year-review-seen', String(Math.max(year, +localStorage.getItem('arc-year-review-seen') || 0))); } catch (_) {}
  openYearReview(review);
  if (activeTab === 'Dashboard') renderDashboard();   // drops the Today card once opened
}
// Today carries the card from mid-December to the end of January, until that
// year's review has been opened. It lives in Progress all year round.
function seasonalReviewCard(sessions, now = new Date()) {
  const m = now.getMonth();
  const year = m === 11 && now.getDate() >= 15 ? now.getFullYear() : m === 0 ? now.getFullYear() - 1 : null;
  if (!year || !reviewYears(sessions).includes(year)) return '';
  try { if (+localStorage.getItem('arc-year-review-seen') >= year) return ''; } catch (_) {}
  return yearReviewCardHTML([year], now);
}

// ── Calendar day tap → open/edit that day, or backfill an empty day ──────────
function sessionsOnDate(sessions, dateStr) {
  return sessions.filter(s => (s.date || (s.startTime || '').slice(0, 10)) === dateStr);
}
function openDayFromCalendar(dateStr, sessions) {
  const onDay = sessionsOnDate(sessions, dateStr);
  if (onDay.length === 0) {
    if (confirm(`No workout logged on ${fmtDate(dateStr)}.\n\nAdd one for this day?`)) {
      startEmptyWorkout(null, dateStr);
    }
    return;
  }
  if (onDay.length === 1) { openHistoryDetail(onDay[0].id); return; }
  openDayChooser(dateStr, onDay);
}
function openDayChooser(dateStr, list) {
  const back = document.createElement('div');
  back.className = 'modal-backdrop open';
  back.innerHTML = `<div class="modal">
    <p class="modal-title">${esc(fmtDate(dateStr))}</p>
    ${list.map(s => `<button class="sheet-btn" data-sid="${esc(s.id)}">${esc(s.title || 'Workout')} — ${(s.exercises || []).length} exercises</button>`).join('')}
    <button class="sheet-btn" data-add="1" style="color:var(--blue)">+ Add another workout for this day</button>
    <button class="sheet-btn" data-cancel="1" style="text-align:center;background:none;color:var(--text-muted)">Cancel</button>
  </div>`;
  document.body.appendChild(back);
  syncScrollLock();
  const close = () => { back.remove(); syncScrollLock(); };   // observer can't see removals
  back.addEventListener('click', e => {
    const btn = e.target.closest('button');
    if (e.target === back || btn?.dataset.cancel) { close(); return; }
    if (btn?.dataset.sid) { close(); openHistoryDetail(btn.dataset.sid); return; }
    if (btn?.dataset.add) { close(); startEmptyWorkout(null, dateStr); }
  });
}

// ── History render ────────────────────────────────────────────────────────────
async function renderHistory() {
  const el = document.getElementById('historyList');
  if (el && !el.children.length) el.innerHTML = historySkeleton();  // shimmer while IndexedDB loads
  let sessions = await loadSessions();
  document.getElementById('buildRoutinesBtn').style.display = sessions.length ? '' : 'none';
  if (!sessions.length) {
    el.innerHTML = `<div class="empty-state">No history yet.<br>Restore from cloud, or import a backup, in Stats.</div>`;
    return;
  }

  // Search filter — matches workout title or any exercise name.
  const q = (document.getElementById('histSearch')?.value || '').trim();
  if (q) {
    sessions = sessions.filter(s =>
      matchesSearch(`${s.title || ''} ${(s.exercises || []).map(e => e.name).join(' ')}`, q));
    if (!sessions.length) {
      el.innerHTML = `<div class="empty-state">Nothing matches “${esc(q)}”.</div>`;
      return;
    }
  }

  const groups = {};
  sessions.forEach(s => {
    const d = s.date || s.startTime?.slice(0,10) || '';
    const key = d.slice(0,7);
    (groups[key] = groups[key] || []).push(s);
  });

  el.innerHTML = Object.entries(groups)
    .sort((a,b) => b[0].localeCompare(a[0]))
    .map(([key, ss]) => `
      <div class="month-heading">${new Date(key+'-15').toLocaleDateString('en-GB',{month:'long',year:'numeric'})}</div>
      ${ss.map(s => workoutCard(s)).join('')}
    `).join('');

  el.querySelectorAll('.workout-card').forEach(card => {
    card.onclick = () => openHistoryDetail(card.dataset.sid);
  });
}

// ── History detail ────────────────────────────────────────────────────────────
function hdSetVal(ex, st) {
  const lt = resolveLogType(ex);
  if (lt === 'bodyweight') return `${st.reps || 0} reps`;
  if (lt === 'duration')   return st.duration ? fmtDuration(st.duration) : (st.reps ? `${st.reps} min` : '—');
  if (lt === 'cardio')     return `${st.distance || 0} km · ${st.duration ? fmtDuration(st.duration) : (st.reps ? st.reps + ' min' : '0:00')}`;
  let out = `${fmtKg(st.weight)} kg × ${st.reps} reps`;
  if ((st.type === 'warmup' || st.type === 'dropset') && (st.weight2 || st.reps2)) {
    const lbl = st.type === 'warmup' ? 'work' : 'drop';
    out += ` <span style="color:var(--text-muted)">→ ${fmtKg(st.weight2)} kg × ${st.reps2 || 0} (${lbl})</span>`;
  }
  return out;
}
// Inputs for one editable set (history amend mode); mapped back by real indices.
function hdSetEditInputs(ex, ei, st, si) {
  const lt = resolveLogType(ex);
  const inp = (field, val, ph, step, mode) =>
    `<input class="hd-edit-input" data-ei="${ei}" data-si="${si}" data-field="${field}"
      type="${field === 'time' ? 'text' : 'number'}" ${field !== 'time' ? `min="0" step="${step}"` : ''}
      inputmode="${mode}" value="${val}" placeholder="${ph}">`;
  if (lt === 'bodyweight') return inp('reps', st.reps || '', 'reps', '1', 'numeric');
  if (lt === 'duration')   return inp('time', st.duration ? fmtDuration(st.duration) : '', '00:00', '1', 'numeric');
  if (lt === 'cardio')     return inp('distance', st.distance || '', 'km', '0.01', 'decimal') +
                                  inp('time', st.duration ? fmtDuration(st.duration) : '', '00:00', '1', 'numeric');
  let out = inp('weight', st.weight || '', 'kg', '0.5', 'decimal') + inp('reps', st.reps || '', 'reps', '1', 'numeric');
  if (st.type === 'warmup' || st.type === 'dropset') {
    const lbl = st.type === 'warmup' ? 'work' : 'drop';
    out += inp('weight2', st.weight2 || '', `${lbl} kg`, '0.5', 'decimal') + inp('reps2', st.reps2 || '', `${lbl} reps`, '1', 'numeric');
  }
  return out;
}

let hdSession   = null;
let hdEditMode  = false;

function renderHistoryDetailBody() {
  const s = hdSession;
  if (!s) return;
  document.getElementById('hdTitle').textContent = s.title || 'Workout';
  document.getElementById('hdDelete').dataset.sid = s.id;

  const body = document.getElementById('hdBody');
  const doneSets = (s.exercises||[]).flatMap(e => (e.sets||[]).filter(st => st.done));
  const vol = doneSets.reduce((a,st) => a + (st.weight||0)*(st.reps||1), 0);
  const pbCount = s.pbs?.length || 0;

  body.innerHTML = `
    <div class="hd-stats">
      <div class="stat-box hd-date" id="hdDateBox" style="cursor:pointer">
        <div class="stat-val">${fmtDate(s.date||s.startTime||'')}</div>
        <div class="stat-label">Date ${icon('pencil', { size: 11 })}</div>
      </div>
      <div class="stat-box" id="hdDurBox" style="cursor:pointer">
        <div class="stat-val">${fmtTime(s.duration||0)}</div>
        <div class="stat-label">Duration ${icon('pencil', { size: 11 })}</div>
      </div>
      <div class="stat-box">
        <div class="stat-val">${Math.round(vol).toLocaleString()}</div>
        <div class="stat-label">Volume kg</div>
      </div>
      ${pbCount ? `
      <div class="stat-box">
        <div class="stat-val"><span style="color:var(--amber);display:inline-flex;vertical-align:-0.15em">${icon('trophy', { size: 16 })}</span> ${pbCount}</div>
        <div class="stat-label">PBs</div>
      </div>` : ''}
    </div>
    ${pbCount ? `<div class="hd-pb-list">${s.pbs.map(p => `<div><span style="color:var(--amber);display:inline-flex;vertical-align:-0.2em;margin-right:4px">${icon('trophy', { size: 14 })}</span>${esc(p.exercise)} — ${esc(p.label)}</div>`).join('')}</div>` : ''}
    ${(s.exercises||[]).map((ex, ei) => `
      <div class="hd-ex">
        <div class="hd-ex-name"><span class="ex-cat-dot" style="background:${CATEGORY_COLORS[ex.category]||'var(--blue)'}"></span>${esc(ex.name)}</div>
        ${ex.notes ? `<div style="font-size:0.75rem;color:var(--text-muted);margin:-6px 0 8px;display:flex;gap:5px;align-items:flex-start">${icon('notebook-pen', { size: 13 })} <span>${esc(ex.notes)}</span></div>` : ''}
        ${ex.coachNote ? `<div style="font-size:0.75rem;color:var(--purple);margin:-6px 0 8px;display:flex;gap:5px;align-items:flex-start">${icon('zap', { size: 13 })} <span>${esc(ex.coachNote)}</span></div>` : ''}
        ${hdEditMode
          ? (ex.sets||[]).map((st, si) => `
            <div class="hd-set-row hd-set-edit">
              <span class="hd-set-num">${si+1}</span>
              <div class="hd-edit-fields">${hdSetEditInputs(ex, ei, st, si)}</div>
            </div>`).join('')
          : (ex.sets||[]).filter(st => st.done || st.weight || st.reps || st.duration || st.distance).map((st,i) => `
            <div class="hd-set-row">
              <span class="hd-set-num">${i+1}${st.type === 'dropset' ? '<span style="color:var(--purple)"> D</span>' : st.type === 'warmup' ? '<span style="color:var(--amber)"> W</span>' : ''}</span>
              <span class="hd-set-val">${hdSetVal(ex, st)}</span>
              ${st.rpe ? `<span style="color:var(--text-muted);margin-left:auto;font-size:0.75rem">RPE ${st.rpe}</span>` : ''}
            </div>`).join('')}
      </div>
    `).join('')}
    <div style="margin-bottom:20px"></div>
  `;

  // Edit-sets toggle / save+cancel
  if (hdEditMode) {
    const saveBtn = document.createElement('button');
    saveBtn.className = 'header-btn primary';
    saveBtn.innerHTML = `${icon('check', { size: 15 })} Save changes`;
    saveBtn.style.cssText = 'display:block;width:100%;margin-bottom:8px;padding:12px;border-radius:10px;font-size:0.9rem;cursor:pointer;';
    saveBtn.onclick = saveHistoryEdits;
    body.appendChild(saveBtn);
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'header-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.style.cssText = 'display:block;width:100%;margin-bottom:12px;padding:12px;border-radius:10px;background:var(--surface);border:1px solid rgba(255,255,255,0.12);color:var(--text);font-size:0.9rem;cursor:pointer;';
    cancelBtn.onclick = async () => { await openHistoryDetail(s.id); };
    body.appendChild(cancelBtn);
  } else {
    const editBtn = document.createElement('button');
    editBtn.className = 'header-btn';
    editBtn.innerHTML = `${icon('pencil', { size: 14 })} Edit sets`;
    editBtn.style.cssText = 'display:block;width:100%;margin-bottom:8px;padding:12px;border-radius:10px;background:var(--surface);border:1px solid rgba(var(--blue-rgb),0.4);color:var(--blue);font-size:0.9rem;font-weight:700;cursor:pointer;';
    editBtn.onclick = () => { hdEditMode = true; renderHistoryDetailBody(); };
    body.appendChild(editBtn);

    const tplBtn = document.createElement('button');
    tplBtn.className = 'header-btn';
    tplBtn.textContent = 'Save as workout in my split';
    tplBtn.style.cssText = 'display:block;width:100%;margin-bottom:12px;padding:12px;border-radius:10px;background:var(--surface);border:1px solid rgba(255,255,255,0.12);color:var(--text);font-size:0.9rem;cursor:pointer;';
    tplBtn.onclick = () => {
      const name = prompt('Workout name:', s.title || 'My workout');
      if (!name) return;
      saveTemplate(name, s.exercises);
    };
    body.appendChild(tplBtn);
  }

  document.getElementById('hdDateBox').onclick = () => openDateEditor(s.id, s);
  document.getElementById('hdDurBox').onclick  = () => openDateEditor(s.id, s);
}

async function saveHistoryEdits() {
  if (!hdSession) return;
  document.querySelectorAll('#hdBody .hd-edit-input').forEach(inp => {
    const ei = +inp.dataset.ei, si = +inp.dataset.si, field = inp.dataset.field;
    const ex = hdSession.exercises?.[ei];
    const st = ex?.sets?.[si];
    if (!st) return;
    if (field === 'reps')          st.reps = parseInt(inp.value) || 0;
    else if (field === 'reps2')    st.reps2 = parseInt(inp.value) || 0;
    else if (field === 'weight2')  st.weight2 = parseFloat(inp.value) || 0;
    else if (field === 'distance') st.distance = parseFloat(inp.value) || 0;
    else if (field === 'time')     st.duration = maskTime(inp.value).secs;
    else                           st.weight = parseFloat(inp.value) || 0;   // weight
  });
  // Any set that now carries data counts toward stats; fully-empty rows don't.
  for (const ex of hdSession.exercises || []) {
    for (const st of ex.sets || []) {
      st.done = !!(st.weight || st.reps || st.duration || st.distance);
    }
  }
  await db.set(STORE, 'session-' + hdSession.id, hdSession);
  invalidateSessions();
  hdEditMode = false;
  renderHistoryDetailBody();
  renderHistory();
  renderStats();
  renderDashboard();
}

async function openHistoryDetail(sessionId) {
  const s = await db.get(STORE, 'session-' + sessionId);
  if (!s) return;
  await syncCategoryResolver();
  hdSession = withCategories(s);
  hdEditMode = false;
  renderHistoryDetailBody();
  document.getElementById('historyDetail').classList.add('visible');
}

// ── Edit a past workout's date & time ─────────────────────────────────────────
let hdEditSid = null;
function openDateEditor(sessionId, s) {
  hdEditSid = sessionId;
  const d = parseToDate(s.startTime || s.date || '') || new Date();
  const pad = n => String(n).padStart(2, '0');
  document.getElementById('hdDateInput').value = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
  document.getElementById('hdTimeInput').value = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  document.getElementById('hdDurationInput').value = s.duration ? Math.round(s.duration / 60) : '';
  document.getElementById('hdDateModal').classList.add('open');
}
document.getElementById('hdDateCancel').onclick = () => document.getElementById('hdDateModal').classList.remove('open');
document.getElementById('hdDateModal').addEventListener('click', e => {
  if (e.target === document.getElementById('hdDateModal')) document.getElementById('hdDateModal').classList.remove('open');
});
document.getElementById('hdDateSave').onclick = async () => {
  const dateVal = document.getElementById('hdDateInput').value;   // YYYY-MM-DD
  const timeVal = document.getElementById('hdTimeInput').value || '12:00';
  if (!dateVal || !hdEditSid) return;
  const s = await db.get(STORE, 'session-' + hdEditSid);
  if (!s) return;
  s.date = dateVal;
  s.startTime = `${dateVal}T${timeVal}:00`;
  // Duration edit (minutes → seconds). Blank leaves it unchanged.
  const durRaw = document.getElementById('hdDurationInput').value.trim();
  if (durRaw !== '') s.duration = Math.max(0, Math.round(parseFloat(durRaw) * 60)) || 0;
  if (s.duration) {
    const end = new Date(`${dateVal}T${timeVal}:00`);
    end.setSeconds(end.getSeconds() + s.duration);
    s.endTime = end.toISOString();
  }
  await db.set(STORE, 'session-' + hdEditSid, s);
  invalidateSessions();
  document.getElementById('hdDateModal').classList.remove('open');
  await openHistoryDetail(hdEditSid);   // refresh the detail
  renderHistory();
  renderStats();
  renderDashboard();
};

// Save a logged session's / coach draft's exercises as a workout in the active
// split (only sets that were actually filled in count as targets).
async function saveTemplate(name, exercises) {
  const { split } = await addWorkoutToSplit(name, workoutExercises(exercises, { keepAll: false }));
  alert(`Saved "${name}" to ${split.name}.`);
}

// Live mm:ss mask for the history-edit time fields (same behaviour as the
// active-workout inputs). Delegated on the persistent #hdBody container.
document.getElementById('hdBody').addEventListener('input', e => {
  const t = e.target;
  if (!t.classList?.contains('hd-edit-input') || t.dataset.field !== 'time') return;
  const m = maskTime(t.value); t.value = m.text;
  const st = hdSession?.exercises?.[+t.dataset.ei]?.sets?.[+t.dataset.si];
  if (st) st.duration = m.secs;
});
document.getElementById('hdBack').onclick   = () => document.getElementById('historyDetail').classList.remove('visible');
document.getElementById('hdDelete').onclick = async () => {
  const sid = document.getElementById('hdDelete').dataset.sid;
  if (!confirm('Delete this workout?')) return;
  await db.delete(STORE, 'session-' + sid);
  invalidateSessions();
  document.getElementById('historyDetail').classList.remove('visible');
  renderHistory();
  renderStats();     // clear the removed day from the calendar too
  renderDashboard();
  db.backup();
};

// ── Build routines from history ───────────────────────────────────────────────
document.getElementById('buildRoutinesBtn').onclick = async () => {
  const panel = document.getElementById('routineBuilder');
  if (panel.style.display !== 'none') { panel.style.display = 'none'; return; }

  const sessions = await loadSessions();
  const byTitle = {};
  sessions.forEach(s => {
    const key = (s.title||'Workout').trim();
    if (!byTitle[key]) byTitle[key] = s;
  });

  const existing  = (await getSplits()).flatMap(sp => sp.workouts);
  const existingNames = new Set(existing.map(t => t.name.trim()));

  const container = document.getElementById('routineCandidates');
  const candidates = Object.entries(byTitle);

  container.innerHTML = candidates.map(([title, s]) => {
    const saved = existingNames.has(title);
    return `
      <div style="display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid rgba(255,255,255,0.05)" data-title="${esc(title)}" data-sid="${s.id}">
        <div style="flex:1">
          <div style="font-size:0.9rem;font-weight:500">${esc(title)}</div>
          <div style="font-size:0.72rem;color:var(--text-muted)">${s.exercises.map(e=>esc(e.name)).join(' · ')}</div>
        </div>
        <button class="routine-save-btn" data-title="${esc(title)}" data-sid="${s.id}"
          style="background:${saved?'rgba(var(--green-rgb),0.15)':'var(--surface2)'};border:none;border-radius:8px;
                 color:${saved?'var(--green)':'var(--text-muted)'};font-size:0.8rem;padding:6px 12px;cursor:pointer;white-space:nowrap">
          ${saved ? '✓ Saved' : 'Save'}
        </button>
      </div>`;
  }).join('') || '<div style="color:var(--text-muted);font-size:0.85rem;text-align:center;padding:16px">No workouts in history yet.</div>';

  container.querySelectorAll('.routine-save-btn').forEach(btn => {
    btn.onclick = async () => {
      if (btn.textContent.trim().startsWith('✓')) return;
      const s = await db.get(STORE, 'session-' + btn.dataset.sid);
      if (!s) return;
      await saveTemplate(btn.dataset.title, s.exercises);
      btn.textContent = '✓ Saved';
      btn.style.background = 'rgba(var(--green-rgb),0.15)';
      btn.style.color = 'var(--green)';
    };
  });

  panel.style.display = '';
};

document.getElementById('routineBuilderDone').onclick = () => {
  document.getElementById('routineBuilder').style.display = 'none';
};

// ── Library render ────────────────────────────────────────────────────────────
// ── Per-exercise history stats (one pass over sessions) ───────────────────────
// name -> { pbWeight, pbReps, e1rm, lastTs, count, series:[topSetWeight…] }.
// Built once per Library/picker render and shared, never recomputed per row.
//
// Memoised across renders too: the Library, the exercise picker, the routine
// analyser and the exercise-detail sheet each ask for it off the same session
// history, and it walks every set in every session. The fingerprint is the session
// count + newest session identity + the alias version (aliases feed canonicalName,
// which decides the map's keys); loadSessions() hands out a fresh array each call
// but the elements themselves are stable, so identity on the head is enough.
let _exStatsCache = null;
function buildExerciseStatsMap(sessions) {
  const key = `${sessions?.length || 0}|${exAliasVersion}`;
  if (_exStatsCache && _exStatsCache.key === key && _exStatsCache.head === sessions?.[0]) return _exStatsCache.val;
  const val = computeExerciseStatsMap(sessions);
  _exStatsCache = { key, head: sessions?.[0], val };
  return val;
}

function computeExerciseStatsMap(sessions) {
  const map = new Map();
  for (const s of sessions) {
    const d = parseToDate(s.date || s.startTime || '');
    const t = d && !isNaN(d) ? d.getTime() : 0;
    for (const ex of s.exercises || []) {
      const working = workingSetsOf(ex).filter(st => st.done && (st.weight || 0) > 0 && st.type !== 'warmup' && st.type !== 'dropset');
      if (!working.length) continue;
      const key = canonicalName(ex.name);      // fold merged variations into one identity
      const existed = map.has(key);
      const m = map.get(key) || { pbWeight: 0, pbReps: 0, e1rm: 0, lastTs: 0, lastWeight: 0, lastReps: 0, count: 0, _series: [] };
      const top = working.reduce((a, b) => (b.weight > a.weight ? b : a));
      if (!existed) { m.lastWeight = top.weight; m.lastReps = top.reps || 0; } // sessions newest-first → first hit is latest
      for (const st of working) {
        if (st.weight > m.pbWeight || (st.weight === m.pbWeight && (st.reps || 0) > m.pbReps)) {
          m.pbWeight = st.weight; m.pbReps = st.reps || 0;
        }
        const est = e1RM(st.weight, st.reps || 1);
        if (est > m.e1rm) m.e1rm = est;
      }
      m.count++;
      if (t > m.lastTs) m.lastTs = t;
      if (t) m._series.push({ t, w: top.weight });
      map.set(key, m);
    }
  }
  for (const m of map.values()) {
    m._series.sort((a, b) => a.t - b.t);
    m.series = m._series.map(p => p.w);
    delete m._series;
  }
  return map;
}

function relTime(ts) {
  if (!ts) return '';
  const days = Math.floor((Date.now() - ts) / 86400000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7)   return `${days} days ago`;
  if (days < 30)  return `${Math.floor(days / 7)} wk ago`;
  if (days < 365) return `${Math.floor(days / 30)} mo ago`;
  return `${Math.floor(days / 365)} yr ago`;
}

// Tiny inline sparkline of a numeric series (top-set weights). '' if <2 points.
function sparklineSVG(vals, { w = 52, h = 16, stroke = 1.6, color = 'var(--blue)', dot = false } = {}) {
  if (!vals || vals.length < 2) return '';
  const min = Math.min(...vals), max = Math.max(...vals), span = (max - min) || 1, pad = 2;
  const X = i => (i / (vals.length - 1)) * (w - pad * 2) + pad;
  const Y = v => (h - pad) - ((v - min) / span) * (h - pad * 2);
  const d = vals.map((v, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(' ');
  const li = vals.length - 1;
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" fill="none" aria-hidden="true">`
    + `<path d="${d}" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"/>`
    + (dot ? `<circle cx="${X(li).toFixed(1)}" cy="${Y(vals[li]).toFixed(1)}" r="2.4" fill="${color}"/>` : '')
    + `</svg>`;
}

// ── Your splits (Library tab) ─────────────────────────────────────────────────
let libOthersOpen = false;          // Library → "Other splits" disclosure
const libOpenFamilies = new Set();  // Library → expanded parent exercises
const libOpenCats = new Set();      // Library → expanded exercise categories
function renderYourSplits(el, splits, active, sessions) {
  const next = nextWorkout(active, sessions);
  const others = splits.filter(sp => sp !== active);
  const activeHTML = active ? `
    <div class="sp-card" data-split="${esc(active.id)}">
      <div class="sp-head">
        <span class="sp-badge">Active</span>
        <span class="sp-name">${esc(active.name)}</span>
        <span class="sp-meta">${active.workouts.length} workout${active.workouts.length === 1 ? '' : 's'} ${icon('chevron-right', { size: 14 })}</span>
      </div>
      <div class="sp-workouts">
        ${active.workouts.map((w, i) => `
          <div class="sp-w" data-wid="${esc(w.id)}">
            <span class="tc-num">${i + 1}</span>
            <div class="tc-main">
              <div class="tc-name">${esc(w.name)}${next && w.id === next.workout.id ? '<span class="tc-next-badge">Next</span>' : ''}</div>
            </div>
            <span class="tc-when">${agoTxt(next?.lastTsById.get(w.id))}</span>
          </div>`).join('') || '<div class="routines-empty">No workouts yet — tap the split to add some.</div>'}
      </div>
    </div>` : `<div class="routines-empty">No active split — pick one below, or add one from the <strong>Split library</strong>.</div>`;
  const othersHTML = others.map(sp => `
    <div class="sp-card" data-split="${esc(sp.id)}">
      <div class="sp-head">
        <span class="sp-name">${esc(sp.name)}</span>
        <button class="sp-activate" data-activate="${esc(sp.id)}">Set active</button>
      </div>
      <div class="sp-sub">${sp.workouts.length} workout${sp.workouts.length === 1 ? '' : 's'}${sp.workouts.length ? ' · ' + sp.workouts.map(w => esc(w.name)).join(' · ') : ''}</div>
    </div>`).join('');

  el.innerHTML = `
    <div class="lib-routines-head">
      <span class="section-heading" style="margin:0">Your splits</span>
    </div>
    ${activeHTML}
    ${others.length ? `
      <button class="lib-disclose" id="spOthersToggle" aria-expanded="${libOthersOpen}">
        <span class="ld-label">Other splits</span><span class="ld-meta">${others.length}</span>
        <span class="ld-chev">${icon('chevron-right', { size: 14 })}</span>
      </button>
      <div id="spOthers"${libOthersOpen ? '' : ' hidden'}>${othersHTML}</div>` : ''}
    <button class="lib-disclose lib-browse" id="spBrowse">
      <span class="ld-label">Browse ready-made splits</span><span class="ld-meta">${ROUTINE_LIBRARY.length}</span>
      <span class="ld-chev">${icon('chevron-right', { size: 14 })}</span>
    </button>
    <div class="sp-actions" style="margin-top:12px">
      <button class="new-routine-btn" id="spNew">${icon('plus', { size: 15 })} New split</button>
    </div>`;

  el.querySelector('#spNew').onclick = createSplit;
  el.querySelector('#spBrowse').onclick = openSplitLibrary;
  const othersToggle = el.querySelector('#spOthersToggle');
  if (othersToggle) othersToggle.onclick = () => {
    libOthersOpen = !libOthersOpen;
    othersToggle.setAttribute('aria-expanded', libOthersOpen);
    el.querySelector('#spOthers').hidden = !libOthersOpen;
    if (libOthersOpen) flash(el.querySelector('#spOthers'), 'm-open');
  };
  el.querySelectorAll('.sp-card').forEach(card => card.onclick = () => openSplitEditor(card.dataset.split));
  el.querySelectorAll('.sp-w').forEach(row => row.onclick = e => {
    e.stopPropagation();
    const w = active.workouts.find(x => x.id === row.dataset.wid);
    if (w) startEmptyWorkout(startable(active, w));
  });
  el.querySelectorAll('.sp-activate').forEach(b => b.onclick = async e => {
    e.stopPropagation();
    await setActiveSplit(b.dataset.activate);
    renderLibrary();
    renderDashboard();
  });
}

async function createSplit() {
  const name = (prompt('Name your new split:', '') || '').trim();
  if (!name) return null;
  const { splits, active } = await getSplitState();
  const sp = { id: uid(), name: name.slice(0, 60), source: 'custom', workouts: [] };
  splits.push(sp);
  await saveSplits(splits);
  if (!active) await setActiveSplit(sp.id);
  if (activeTab === 'Library') renderLibrary();
  openSplitEditor(sp.id);
  return sp;
}

// Bottom sheet of choices → resolves with the chosen item's `value` (null on
// cancel). items: [{ label, value, sub?, danger?, group? }].
function openSheet(title, items, sub = '') {
  return new Promise(resolve => {
    const back = document.createElement('div');
    back.className = 'modal-backdrop open';
    let lastGroup = null;
    const rows = items.map((it, i) => {
      const g = it.group && it.group !== lastGroup ? `<div class="sheet-group">${esc(it.group)}</div>` : '';
      lastGroup = it.group || lastGroup;
      return `${g}<button class="sheet-btn${it.danger ? ' danger' : ''}" data-i="${i}">${esc(it.label)}${it.sub ? `<div class="sheet-sub" style="margin:3px 0 0">${esc(it.sub)}</div>` : ''}</button>`;
    }).join('');
    back.innerHTML = `<div class="modal">
      <p class="modal-title">${esc(title)}</p>
      ${sub ? `<div class="sheet-sub">${esc(sub)}</div>` : ''}
      <div class="sheet-scroll">${rows}</div>
      <button class="sheet-btn" data-cancel="1" style="text-align:center;background:none;color:var(--text-muted)">Cancel</button>
    </div>`;
    document.body.appendChild(back);
    syncScrollLock();
    const close = v => { back.remove(); syncScrollLock(); resolve(v); };
    back.addEventListener('click', e => {
      const btn = e.target.closest('button');
      if (e.target === back || btn?.dataset.cancel) return close(null);
      if (btn?.dataset.i != null) close(items[+btn.dataset.i].value);
    });
  });
}

// ── Split editor ──────────────────────────────────────────────────────────────
const splitEditorEl = document.getElementById('splitEditor');
let editingSplitId = null;
document.getElementById('splitEditorBack').onclick = closeSplitEditor;
function closeSplitEditor() {
  splitEditorEl.classList.remove('visible');
  editingSplitId = null;
  renderDashboard();
  if (activeTab === 'Library') renderLibrary();
  if (activeTab === 'Plan') renderPlan();
}

async function openSplitEditor(splitId) {
  editingSplitId = splitId;
  await renderSplitEditor();
  splitEditorEl.classList.add('visible');
}

// Load → mutate → save one split, then re-render the editor.
async function mutateSplit(fn) {
  const splits = await getSplits();
  const sp = splits.find(x => x.id === editingSplitId);
  if (!sp) return;
  if (await fn(sp, splits) === false) return;
  await saveSplits(splits);
  await renderSplitEditor();
}

async function renderSplitEditor() {
  const body = document.getElementById('splitEditorBody');
  const [{ splits, activeId }, sessions] = await Promise.all([getSplitState(), loadSessions()]);
  const sp = splits.find(x => x.id === editingSplitId);
  if (!sp) { splitEditorEl.classList.remove('visible'); return; }
  const isActive = sp.id === activeId;
  const next = nextWorkout(sp, sessions);
  const optional = await getOptionalDay(splits, sp.id);
  const n = sp.workouts.length;

  body.innerHTML = `
    <div class="form-group" style="margin-top:6px">
      <label class="form-label">Split name</label>
      <input class="form-input" id="seName" maxlength="60" value="${esc(sp.name)}">
    </div>
    <div class="se-active">
      ${isActive ? `<span class="sp-badge">Active split</span><span>Home suggests the next workout from this split, in this order.</span>`
                 : `<button class="sp-activate" id="seActivate">Make active</button><span>Only the active split appears on Home.</span>`}
    </div>
    <div class="section-heading">Workouts · in order</div>
    ${sp.workouts.map((w, i) => `
      <div class="se-row" data-wid="${esc(w.id)}">
        <span class="tc-num">${i + 1}</span>
        <div class="tc-main" data-act="menu">
          <div class="tc-name">${esc(w.name)}${isActive && next && w.id === next.workout.id ? '<span class="tc-next-badge">Next</span>' : ''}</div>
          <div class="tc-ex">${w.exercises.length} exercises · ${w.exercises.map(e => esc(e.name)).join(' · ')}</div>
        </div>
        <button class="se-ibtn" data-act="up" aria-label="Move up"${i === 0 ? ' disabled' : ''}>${icon('chevron-up', { size: 16 })}</button>
        <button class="se-ibtn" data-act="down" aria-label="Move down"${i === n - 1 ? ' disabled' : ''}>${icon('chevron-down', { size: 16 })}</button>
        <button class="se-ibtn" data-act="menu" aria-label="More">${icon('ellipsis', { size: 16 })}</button>
      </div>`).join('') || '<div class="routines-empty">No workouts yet.</div>'}
    <button class="start-btn se-add" id="seAdd">${icon('plus', { size: 18 })} Add workout</button>
    <div class="section-heading">Optional extra day</div>
    <div class="se-row" id="seOptional" style="margin-bottom:18px">
      <div class="tc-main">
        <div class="tc-name">${optional ? esc(optional.name) : 'None'}</div>
        <div class="tc-ex">On Home after all ${n} workouts are done</div>
      </div>
      <span class="tc-when">Change ${icon('chevron-right', { size: 14 })}</span>
    </div>
    <button class="se-danger" id="seDelete">Delete split</button>`;
  refreshIcons();

  const nameEl = body.querySelector('#seName');
  nameEl.onchange = () => {
    const v = nameEl.value.trim();
    if (!v) { nameEl.value = sp.name; return; }
    mutateSplit(x => { x.name = v.slice(0, 60); });
  };
  body.querySelector('#seActivate')?.addEventListener('click', async () => {
    await setActiveSplit(sp.id);
    renderSplitEditor();
  });
  body.querySelector('#seOptional').onclick = async () => {
    const pick = await openSheet('Optional extra day', [
      { label: 'None', value: '__none' },
      ...splits.filter(x => x.id !== sp.id).flatMap(o => o.workouts.map(w => ({ group: o.name, label: w.name, value: w.id }))),
    ], 'Pick a workout from another split. Doing it never changes what is next in this one.');
    if (!pick) return;
    await setOptionalDay(sp.id, pick === '__none' ? null : pick);
    renderSplitEditor();
  };
  body.querySelector('#seAdd').onclick = () => addWorkoutFlow(sp, splits);
  body.querySelector('#seDelete').onclick = async () => {
    if (!confirm(`Delete "${sp.name}" and its ${n} workout${n === 1 ? '' : 's'}? Logged sessions stay in your history.`)) return;
    const rest = splits.filter(x => x.id !== sp.id);
    await saveSplits(rest);
    await forgetPlannedWorkouts(sp.workouts.map(w => w.id));
    if (isActive) await setActiveSplit(rest.find(x => x.source !== 'other')?.id || rest[0]?.id || null);
    closeSplitEditor();
  };
  body.querySelectorAll('.se-row').forEach(row => {
    const wid = row.dataset.wid;
    row.querySelectorAll('[data-act]').forEach(b => b.onclick = e => {
      e.stopPropagation();
      const act = b.dataset.act;
      if (act === 'up' || act === 'down') {
        mutateSplit(x => {
          const i = x.workouts.findIndex(w => w.id === wid), j = act === 'up' ? i - 1 : i + 1;
          if (i < 0 || j < 0 || j >= x.workouts.length) return false;
          [x.workouts[i], x.workouts[j]] = [x.workouts[j], x.workouts[i]];
        });
      } else workoutMenu(sp, splits, wid);
    });
  });
}

async function workoutMenu(sp, splits, wid) {
  const w = sp.workouts.find(x => x.id === wid);
  if (!w) return;
  const others = splits.filter(x => x.id !== sp.id);
  const choice = await openSheet(w.name, [
    { label: 'Start this workout', value: 'start' },
    { label: 'Edit exercises', value: 'edit' },
    { label: 'Rename', value: 'rename' },
    { label: 'Duplicate', value: 'dup' },
    { label: 'Move to another split', value: 'move' },
    { label: 'Copy to another split', value: 'copy' },
    { label: 'Remove from split', value: 'remove', danger: true },
  ]);
  if (!choice) return;
  if (choice === 'start') {
    splitEditorEl.classList.remove('visible');
    startEmptyWorkout(startable(sp, w));
  } else if (choice === 'edit') {
    splitEditorEl.classList.remove('visible');
    startNewRoutine(w, { splitId: sp.id, workoutId: w.id });
  } else if (choice === 'rename') {
    const v = (prompt('Workout name:', w.name) || '').trim();
    if (v) mutateSplit(x => { x.workouts.find(y => y.id === wid).name = v.slice(0, 60); });
  } else if (choice === 'dup') {
    mutateSplit(x => {
      const i = x.workouts.findIndex(y => y.id === wid);
      x.workouts.splice(i + 1, 0, { id: uid(), name: `${w.name} (copy)`, exercises: copyExercises(w.exercises) });
    });
  } else if (choice === 'move' || choice === 'copy') {
    const dest = await openSheet(choice === 'move' ? `Move "${w.name}" to…` : `Copy "${w.name}" to…`, [
      ...others.map(o => ({ label: o.name, value: o.id, sub: `${o.workouts.length} workouts` })),
      { label: '+ New split…', value: '__new' },
    ]);
    if (!dest) return;
    await mutateSplit((x, all) => {
      let target = all.find(o => o.id === dest);
      if (dest === '__new') {
        const name = (prompt('Name the new split:', '') || '').trim();
        if (!name) return false;
        target = { id: uid(), name: name.slice(0, 60), source: 'custom', workouts: [] };
        all.push(target);
      }
      if (!target) return false;
      if (choice === 'move') {
        // Keep the id: logged sessions + plan days follow the workout to its new split.
        const fresh = x.workouts.find(y => y.id === wid);
        if (!fresh) return false;
        x.workouts = x.workouts.filter(y => y.id !== wid);
        target.workouts.push(fresh);
      } else {
        target.workouts.push({ id: uid(), name: w.name, exercises: copyExercises(w.exercises) });
      }
    });
  } else if (choice === 'remove') {
    if (!confirm(`Remove "${w.name}" from ${sp.name}? Logged sessions stay in your history.`)) return;
    await mutateSplit(x => { x.workouts = x.workouts.filter(y => y.id !== wid); });
    await forgetPlannedWorkouts([wid]);
  }
}

async function addWorkoutFlow(sp, splits) {
  const others = splits.filter(x => x.id !== sp.id && x.workouts.length);
  const how = await openSheet(`Add a workout to ${sp.name}`, [
    { label: 'Build a new workout', value: 'new', sub: 'Pick exercises and target sets' },
    ...(others.length ? [{ label: 'Copy from another split', value: 'copy', sub: 'Your other splits' }] : []),
    { label: 'From the Split Library', value: 'lib', sub: 'Any workout from a ready-made split' },
  ]);
  if (!how) return;
  if (how === 'new') {
    splitEditorEl.classList.remove('visible');
    startNewRoutine(null, { splitId: sp.id, workoutId: null });
    return;
  }
  const pool = how === 'copy'
    ? others.flatMap(o => o.workouts.map(w => ({ group: o.name, w })))
    : ROUTINE_LIBRARY.flatMap(L => L.days.map(w => ({ group: L.name, w })));
  const pick = await openSheet('Choose a workout', pool.map((p, i) => ({
    group: p.group, label: p.w.name, value: String(i),
    sub: p.w.exercises.map(e => e.name).slice(0, 4).join(' · ') + (p.w.exercises.length > 4 ? ' …' : ''),
  })));
  if (pick == null) return;
  const src = pool[+pick].w;
  mutateSplit(x => { x.workouts.push({ id: uid(), name: src.name, exercises: copyExercises(src.exercises) }); });
}

let libFilter = 'all'; // 'all' | 'routines' | 'never' | 'custom'
// Library shows one menu at a time: Splits (yours + ready-made) or Exercises.
let libView = (() => { try { return localStorage.getItem('arc-lib-view') || 'splits'; } catch (_) { return 'splits'; } })();
document.getElementById('libSeg').addEventListener('click', e => {
  const b = e.target.closest('[data-lview]');
  if (!b || b.dataset.lview === libView) return;
  libView = b.dataset.lview;
  try { localStorage.setItem('arc-lib-view', libView); } catch (_) {}
  Promise.resolve(renderLibrary()).then(() => animateTab('Library')).catch(() => {});
});

async function renderLibrary() {
  document.getElementById('secLibrary').dataset.lview = libView;
  document.querySelectorAll('#libSeg [data-lview]').forEach(b => b.classList.toggle('on', b.dataset.lview === libView));
  const q      = document.getElementById('libSearch').value.trim();
  const libEl0 = document.getElementById('libraryList2');
  if (libView === 'exercises' && libEl0 && !libEl0.children.length && !q)
    libEl0.innerHTML = libExercisesSkeleton(libFilter !== 'all');
  const libRt0 = document.getElementById('libRoutines');
  if (libView === 'splits' && libRt0 && !libRt0.children.length) libRt0.innerHTML = libSplitsSkeleton();

  const [all, sessions, { splits, active }] = await Promise.all([getAllExercises(), loadSessions(), getSplitState()]);
  const templates = active?.workouts || [];
  // Hide exercises that have been merged into another identity — they show under
  // the canonical exercise now, not as their own library row.
  const visible = identityLibrary(all);
  const stats = buildExerciseStatsMap(sessions);
  const setsByCat = {};
  weeklySetsByCategory(sessions).rows.forEach(r => { setsByCat[r.cat] = r.perWk; });
  const inRoutines = new Set(templates.flatMap(t => (t.exercises || []).map(e => e.name)));

  // Count line
  const loggedCount = visible.filter(e => stats.has(e.name)).length;
  document.getElementById('libCount').textContent = libView === 'splits'
    ? `${splits.length} split${splits.length === 1 ? '' : 's'}`
    : `${visible.length} exercises · ${loggedCount} logged`;

  if (libView === 'splits') {
    // Your splits — the active one first, expanded (tap a workout to start it);
    // tap a split's header to edit it. Only one split is active at a time.
    // Ready-made splits follow in the same menu.
    renderYourSplits(document.getElementById('libRoutines'), splits, active, sessions);
    return;
  }

  // Filter chips
  const CHIPS = [
    { v: 'routines', t: 'In my split' }, { v: 'all', t: 'All' },
    { v: 'never', t: 'Never tried' }, { v: 'custom', t: 'Custom' },
  ];
  document.getElementById('libChips').innerHTML = CHIPS.map(c =>
    `<button class="lib-chip${libFilter === c.v ? ' active' : ''}" data-filter="${c.v}">${c.t}</button>`).join('');
  document.querySelectorAll('#libChips .lib-chip').forEach(chip => {
    chip.onclick = () => { libFilter = chip.dataset.filter; renderLibrary(); };
  });

  const matchesFilter = e =>
    libFilter === 'all' ? true :
    libFilter === 'routines' ? inRoutines.has(e.name) :
    libFilter === 'never' ? !stats.has(e.name) :
    libFilter === 'custom' ? !!e.custom : true;

  const filtered = visible.filter(e =>
    matchesFilter(e) && matchesSearch(`${e.name} ${e.category}`, q));

  const el = document.getElementById('libraryList2');
  if (!filtered.length) {
    el.innerHTML = `<div class="routines-empty">No exercises match.</div>`;
    return;
  }

  const groups = {};
  filtered.forEach(e => (groups[e.category] = groups[e.category] || []).push(e));
  // Categories start collapsed; a search, a narrowing filter, or a single group opens them all.
  const autoOpen = !!q || libFilter !== 'all' || Object.keys(groups).length === 1;

  el.innerHTML = Object.entries(groups).map(([cat, exs]) => {
    // logged rows first (most-recent first), then never-logged.
    const rows = exs.slice().sort((a, b) => {
      const sa = stats.get(a.name), sb = stats.get(b.name);
      if (!!sa !== !!sb) return sa ? -1 : 1;
      if (sa && sb) return sb.lastTs - sa.lastTs;
      return a.name.localeCompare(b.name);
    });
    const setsLbl = setsByCat[cat] ? `<span class="lib-group-sets">${Math.round(setsByCat[cat])} sets/wk</span>` : '';
    const open = autoOpen || libOpenCats.has(cat);
    return `
      <button class="lib-group-head" data-cat="${esc(cat)}" aria-expanded="${open}">
        <span class="ex-cat-dot" style="background:${CATEGORY_COLORS[cat] || '#8e8e9a'}"></span>
        <span class="lib-group-name">${esc(cat)}</span>
        <span class="lib-group-count">${exs.length}</span>${setsLbl || '<span style="margin-left:auto"></span>'}
        <span class="ld-chev">${icon('chevron-right', { size: 14 })}</span>
      </button>
      <div class="lib-group-body"${open ? '' : ' hidden'}>${groupByFamily(rows).map(g => libraryFamily(g, stats, !!q)).join('')}</div>`;
  }).join('');

  el.querySelectorAll('.lib-family').forEach(head => {
    head.onclick = () => {
      const k = head.dataset.family, open = head.getAttribute('aria-expanded') !== 'true';
      if (open) libOpenFamilies.add(k); else libOpenFamilies.delete(k);
      head.setAttribute('aria-expanded', open);
      head.nextElementSibling.hidden = !open;
      if (open) flash(head.nextElementSibling, 'm-open');
    };
  });

  el.querySelectorAll('.lib-group-head').forEach(head => {
    head.onclick = () => {
      const cat = head.dataset.cat, open = head.getAttribute('aria-expanded') !== 'true';
      if (open) libOpenCats.add(cat); else libOpenCats.delete(cat);
      head.setAttribute('aria-expanded', open);
      head.nextElementSibling.hidden = !open;
      if (open) flash(head.nextElementSibling, 'm-open');
    };
  });
  el.querySelectorAll('.lib-row').forEach(item => {
    item.onclick = () => openExerciseDetail(item.dataset.cue);
  });
}

// A parent exercise: one row that opens to its variations. A parent with a single
// variation is just that exercise's row.
function libraryFamily(g, stats, forceOpen) {
  if (g.items.length < 2) return libraryRow(g.items[0], stats.get(g.items[0].name));
  const logged = g.items.map(e => stats.get(e.name)).filter(Boolean);
  const last = logged.length ? `Last: ${relTime(Math.max(...logged.map(s => s.lastTs)))}` : 'Never logged';
  const open = forceOpen || libOpenFamilies.has(g.parent);
  return `
    <button class="lib-family" data-family="${esc(g.parent)}" aria-expanded="${open}">
      <span class="lib-family-name">${esc(g.parent)}</span>
      <span class="lib-family-sub">${g.items.length} variations · ${last}</span>
      <span class="ld-chev">${icon('chevron-right', { size: 14 })}</span>
    </button>
    <div class="lib-family-body"${open ? '' : ' hidden'}>${g.items.map(e => libraryRow(e, stats.get(e.name), familyOf(e.name).variation || 'Standard')).join('')}</div>`;
}

function libraryRow(e, st, label = e.name) {
  if (!st) {
    return `
      <div class="lib-row never" data-cue="${esc(e.name)}">
        <div class="lib-row-l1">
          <span class="lib-row-name">${esc(label)}</span>
          ${e.custom ? '<span class="lib-custom-badge">Custom</span>' : '<span class="lib-row-never">Never logged</span>'}
        </div>
      </div>`;
  }
  const spark = sparklineSVG(st.series, { w: 52, h: 16 });
  return `
    <div class="lib-row" data-cue="${esc(e.name)}">
      <div class="lib-row-l1">
        <span class="lib-row-name">${esc(label)}</span>
        <span class="lib-row-pb">${icon('trophy', { size: 12 })} ${fmtKg(st.pbWeight)} × ${st.pbReps}</span>
      </div>
      <div class="lib-row-l2">
        <span>Last: ${relTime(st.lastTs)}</span>
        <span>est. 1RM <b>${Math.round(st.e1rm)} kg</b></span>
        ${spark}
      </div>
    </div>`;
}

// ── Form cues sheet ───────────────────────────────────────────────────────────
function showCues(name) {
  const cues = resolveCues(name);
  document.getElementById('cuesTitle').textContent = name;
  const body = document.getElementById('cuesBody');
  if (cues && cues.length) {
    body.innerHTML = cues.map(c => `<li>${esc(c)}</li>`).join('');
  } else {
    body.innerHTML = `<li style="list-style:none;color:var(--text-muted);margin-left:-20px">No form cues for this exercise yet.</li>`;
  }
  document.getElementById('cuesModal').classList.add('open');
}
document.getElementById('cuesClose').onclick = () => document.getElementById('cuesModal').classList.remove('open');
document.getElementById('cuesModal').addEventListener('click', e => {
  if (e.target === document.getElementById('cuesModal')) document.getElementById('cuesModal').classList.remove('open');
});
document.getElementById('libSearch').oninput = renderLibrary;
document.getElementById('histSearch').oninput = renderHistory;

// Clear-history was intentionally removed — history is edit-only now, so there's
// no one-tap way to wipe it (and no matching cloud delete).

// ── Backup & restore ──────────────────────────────────────────────────────────
function showProgress(msg, hideAfter = 0) {
  const progress = document.getElementById('importProgress');
  progress.style.display = 'block';
  progress.textContent = msg;
  if (hideAfter) setTimeout(() => { progress.style.display = 'none'; }, hideAfter);
}
function countSessions() { return loadSessions().then(s => s.length); }

// Pull the cloud copy back onto this device (paginated — see db.js). Reports the
// number of items restored so it's obvious whether the cloud has the history.
document.getElementById('restoreCloudBtn').onclick = async () => {
  showProgress('Restoring from cloud…');
  try {
    const n = await db.sync();
    invalidateSessions();   // cloud pull wrote session rows directly — drop the stale memo
    const sessions = await countSessions();
    showProgress(`✅ Restored ${n} item${n === 1 ? '' : 's'} from cloud — ${sessions} workout${sessions === 1 ? '' : 's'} in history.`, 6000);
    renderHistory(); renderDashboard(); renderStats();
  } catch (err) { showProgress('❌ Restore failed: ' + err.message, 6000); }
};

// Push everything on this device up to the cloud (batched — see db.js). Use this
// after an import, or any time you want a guaranteed cloud copy.
document.getElementById('backupCloudBtn').onclick = async () => {
  showProgress('Backing up to cloud…');
  try {
    const n = await db.backup();
    showProgress(`✅ Backed up ${n} item${n === 1 ? '' : 's'} to the cloud.`, 6000);
  } catch (err) { showProgress('❌ Backup failed: ' + err.message, 6000); }
};

function downloadFile(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Download a JSON backup of the workout store plus the resolved exercise
// library — a device-owned copy that doesn't depend on the cloud. API keys and
// in-progress resume state are left out.
document.getElementById('exportBtn').onclick = async () => {
  try {
    const [workout, exercises] = await Promise.all([db.getAll(STORE), getAllExercises()]);
    const reference = {
      exercises: exercises.map(e => {
        const logType = resolveLogType(e);
        return { ...e, logType, repRange: resolveRepRange({ ...e, logType }),
                 secondaryMuscles: Object.fromEntries(muscleContributions(e).filter(m => !m.primary).map(m => [m.muscle, m.frac])) };
      }),
    };
    const backup = buildBackup({ workout, reference });
    downloadFile(`arc-backup-${localYMD()}.json`, JSON.stringify(backup), 'application/json');
    showProgress(`✅ Exported ${backup.entries.length} items. Save the file somewhere safe.`, 6000);
  } catch (err) { showProgress('❌ Export failed: ' + err.message, 6000); }
};

// One row per logged set with every stored field plus derived columns, for a
// spreadsheet or analysis. Read-only — Import still takes the JSON backup.
document.getElementById('exportCsvBtn').onclick = async () => {
  try {
    const [sessions, { splits }] = await Promise.all([loadSessions(), getSplitState()]);
    const rows = buildSetRows(sessions, {
      canonicalName, resolveLogType, resolveRepRange,
      splitName:   s => splits.find(sp => sp.id === s.splitId)?.name,
      workoutName: s => (s.workoutId && findWorkout(splits, s.workoutId)?.workout.name) || '',
    });
    downloadFile(`arc-sets-${localYMD()}.csv`, toCSV(SET_COLUMNS, rows), 'text/csv');
    showProgress(`✅ Exported ${rows.length} sets from ${sessions.length} workouts.`, 6000);
  } catch (err) { showProgress('❌ Export failed: ' + err.message, 6000); }
};

// ── Import (JSON backup, or a CSV workout export) ─────────────────────────────
document.getElementById('importBtn').onclick = () => document.getElementById('csvInput').click();

document.getElementById('csvInput').onchange = async e => {
  const file = e.target.files[0];
  if (!file) return;
  showProgress('Reading file…');
  try {
    const text = await file.text();
    let imported = 0;
    const trimmed = text.trimStart();
    if (file.name.endsWith('.json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
      // JSON backup produced by Export above.
      const data = JSON.parse(text);
      const entries = Array.isArray(data) ? data : (data.entries || []);
      for (const { key, value } of entries) {
        if (!key || value == null || SKIP_KEYS.has(key)) continue;   // older backups held resume state
        await db.set(STORE, key, value);
        imported++;
      }
      showProgress(`✅ Imported ${imported} items from backup.`, 4000);
    } else {
      // CSV workout export (common tracker columns supported).
      const sessions = parseWorkoutCSV(text);
      for (const s of sessions) {
        const existing = await db.get(STORE, 'session-' + s.id);
        if (!existing || !existing.date || existing.date === 'Invalid Date') {
          await db.set(STORE, 'session-' + s.id, s);
          imported++;
        }
      }
      showProgress(`✅ Imported ${imported} workouts.`, 4000);
    }
    invalidateSessions();   // imported rows changed history
    db.backup();   // make sure the imported data reaches the cloud too
    renderHistory(); renderDashboard(); renderStats();
  } catch (err) {
    showProgress('❌ Import failed: ' + err.message, 6000);
  }
  e.target.value = '';
};

// Parse a workout CSV export. Understands the common column layout (title,
// start/end time, exercise_title, weight_kg, reps, set_type, rpe) used by
// mainstream trackers, TSV or comma-delimited.
function parseWorkoutCSV(text) {
  const rows   = parseCSV(text);
  if (rows.length < 2) throw new Error('Empty or invalid CSV');
  const header = rows[0].map(h => h.trim().toLowerCase().replace(/\s+/g,'_'));
  const data   = rows.slice(1).map(row => {
    const obj = {};
    header.forEach((h,i) => obj[h] = (row[i]||'').trim());
    return obj;
  }).filter(r => r.title || r.exercise_title);

  const workouts = {};
  data.forEach(row => {
    const wKey = (row.title||'Workout') + '|||' + (row.start_time||'');
    if (!workouts[wKey]) {
      const start = row.start_time || '';
      const end   = row.end_time   || '';
      let duration = 0;
      if (start && end) {
        try { duration = Math.round((new Date(end) - new Date(start)) / 1000); } catch(_) {}
      }
      workouts[wKey] = {
        id:        stableId(wKey),
        title:     row.title || 'Workout',
        date:      extractDateStr(start) || localYMD(),
        startTime: start,
        endTime:   end,
        duration,
        exercises: {},
      };
    }

    const exName = row.exercise_title || 'Unknown';
    if (!workouts[wKey].exercises[exName]) {
      workouts[wKey].exercises[exName] = {
        id: uid(), name: exName,
        category: categoryOf(exName, null),
        notes: row.exercise_notes || '',
        sets: [],
      };
    }

    workouts[wKey].exercises[exName].sets.push({
      id:     uid(),
      type:   row.set_type || 'normal',
      weight: parseFloat(row.weight_kg)       || 0,
      reps:   parseInt(row.reps)              || 0,
      rpe:    row.rpe ? parseFloat(row.rpe)   : null,
      done:   true,
    });
  });

  return Object.values(workouts).map(w => ({
    ...w,
    exercises: Object.values(w.exercises),
  }));
}


// Delimiter-detecting parser — handles TSV and CSV
function parseCSV(text) {
  const firstLine = text.split('\n')[0];
  const tabs   = (firstLine.match(/\t/g)  || []).length;
  const commas = (firstLine.match(/,/g)   || []).length;
  return tabs > commas ? parseTSV(text) : parseCommaCSV(text);
}

function parseTSV(text) {
  return text
    .split('\n')
    .map(line => line.replace(/\r$/, '').split('\t'))
    .filter(row => row.some(f => f.trim() !== ''));
}

function parseCommaCSV(text) {
  const rows = [];
  let row = [], field = '', inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuote) {
      if (c === '"' && text[i+1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuote = false;
      else field += c;
    } else {
      if (c === '"') inQuote = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\n' || (c === '\r' && text[i+1] === '\n')) {
        if (c === '\r') i++;
        row.push(field); field = '';
        if (row.some(f => f !== '')) rows.push(row);
        row = [];
      } else field += c;
    }
  }
  if (field || row.length) { row.push(field); if (row.some(f => f !== '')) rows.push(row); }
  return rows;
}

// Keep the Coach tab flush below the real page header (its height varies with
// font + safe-area, so a hardcoded offset overlapped it — see #secCoach CSS).
function syncHeaderHeight() {
  // The main tabs no longer have a title header (the coach anchors straight to
  // the safe area), so this only measures a header if one exists. Kept as a safe
  // no-op for the detail screens that still carry their own .page-header.
  const el = document.querySelector('#mainApp > .page-header');
  if (!el) return;
  const h = Math.ceil(el.getBoundingClientRect().height);
  if (h) document.documentElement.style.setProperty('--hdr-h', h + 'px');
}
syncHeaderHeight();
addEventListener('resize', syncHeaderHeight);
addEventListener('load', syncHeaderHeight);
if (window.visualViewport) visualViewport.addEventListener('resize', syncHeaderHeight);

// ── App chrome ────────────────────────────────────────────────────────────────
// This is a standalone app now — there's no hub to go "back" to. Hide the back
// button when installed; in a browser tab keep it as a plain history-back.
(function fixChrome() {
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const homeBtn = document.getElementById('homeBtn');
  if (!homeBtn) return;
  if (standalone) {
    homeBtn.style.display = 'none';
  } else {
    homeBtn.onclick = () => history.back();
  }
})();

// Track workout title edits for autosave
document.getElementById('awTitle').addEventListener('input', e => {
  if (activeSession) { activeSession.title = e.target.value; saveSoon(); }
});

// ════════════════════════════════════════════════════════════════════════════
//  AI COACH
// ════════════════════════════════════════════════════════════════════════════
let coachThread = null;   // [{role, text, routine?}]
let coachBusy = false;
let lastCoachSend = null; // {text, forceTool} — for one-tap Retry after an error

// Coach API key. Device-only: db.js never syncs it to the cloud. A key saved
// under the retired habits store (still present on older installs) is moved over.
async function coachGetKey() {
  const key = await db.get('workout', 'anthropic-key');
  if (key) return key;
  try {
    const old = await db.get('habits', 'anthropic-key');
    if (old) { await db.set('workout', 'anthropic-key', old); return old; }
  } catch (_) { /* no habits store on new installs */ }
  return '';
}

// The coach can run if the user pasted a key OR is logged in (the Edge Function
// proxy serves logged-in users). Only when neither holds do we hard-stop 'nokey'.
async function coachHasTransport() {
  if (await coachGetKey()) return true;
  try { return !!(await supabase.auth.getSession())?.data?.session?.access_token; } catch (_) { return false; }
}

async function loadCoachThread() {
  if (!coachThread) coachThread = (await db.get('workout', 'coach-thread')) || [];
  return coachThread;
}
// Persist only the last ~40 turns — the API already sends just the recent window
// (sanitizeMessages in coachWire.js keeps 16), so keeping the whole history forever only bloats
// the IndexedDB/cloud row. Trim in place so the in-memory thread matches what's saved.
const COACH_THREAD_CAP = 40;
function persistCoachThread() {
  if (coachThread.length > COACH_THREAD_CAP) coachThread.splice(0, coachThread.length - COACH_THREAD_CAP);
  db.set('workout', 'coach-thread', coachThread);
}

// ── Coach memory: the persistent athlete profile the coach reads & writes ──────
async function getCoachProfile() { return (await db.get(STORE, 'coach-profile')) || null; }
// Computed bodyweight snapshot for the coach context (latest + trend).
async function getCoachBodyStats() { try { return bodyStats(await getBodyLog()); } catch (_) { return null; } }

// Merge the model's set_coach_profile input into the stored profile. Fields are
// merged (only what changed is sent); array fields replace. A supplied bodyweight
// is also written to the weigh-in log so the weight chart stays in sync.
async function coachSetProfile(input) {
  const cur = (await db.get(STORE, 'coach-profile')) || {};
  const merged = { ...cur };
  const str = v => (typeof v === 'string' ? v.trim() : '');
  for (const k of ['goal', 'experience', 'equipment', 'notes']) if (str(input?.[k])) merged[k] = str(input[k]);
  const dpw = parseInt(input?.daysPerWeek);
  if (dpw > 0) merged.daysPerWeek = Math.min(14, dpw);
  const bw = Number(input?.bodyweightKg);
  if (bw > 0) { merged.bodyweightKg = bw; try { await logBodyweight(bw); } catch (_) {} }
  for (const k of ['injuries', 'dislikes', 'preferences']) {
    if (Array.isArray(input?.[k])) {
      const arr = input[k].map(str).filter(Boolean);
      if (arr.length) merged[k] = arr;
    }
  }
  merged.updatedAt = new Date().toISOString();
  await db.set(STORE, 'coach-profile', merged);
  const items = [];
  if (merged.goal) items.push(`Goal: ${merged.goal}`);
  if (merged.experience) items.push(`Experience: ${merged.experience}`);
  if (merged.daysPerWeek) items.push(`${merged.daysPerWeek} day(s)/week`);
  if (merged.equipment) items.push(`Equipment: ${merged.equipment}`);
  if (merged.injuries?.length) items.push(`Avoid: ${merged.injuries.join('; ')}`);
  if (merged.preferences?.length) items.push(`Prefers: ${merged.preferences.join('; ')}`);
  if (merged.bodyweightKg) items.push(`Bodyweight: ${merged.bodyweightKg}kg`);
  return { text: "Saved to your profile — I'll remember that.",
           summary: { title: 'Updated your coach profile', items } };
}

// ── Coach memory strip (top of the Coach tab) ────────────────────────────────
async function renderCoachMemory() {
  const el = document.getElementById('coachMem');
  if (!el) return;
  const p = await getCoachProfile();
  const parts = [];
  if (p) {
    if (p.goal)             parts.push(p.goal);
    if (p.experience)       parts.push(p.experience);
    if (p.daysPerWeek)      parts.push(`${p.daysPerWeek}d/wk`);
    if (p.injuries?.length) parts.push('avoid ' + p.injuries.join(', '));
    if (p.bodyweightKg)     parts.push(`${p.bodyweightKg}kg`);
  }
  if (parts.length) {
    el.innerHTML =
      `<span class="coach-mem-ic">${icon('notebook-pen', { size: 16 })}</span>` +
      `<span class="coach-mem-txt"><b>Remembers you:</b> ${esc(parts.join(' · '))}</span>` +
      `<span class="coach-mem-edit">Edit</span>`;
  } else {
    el.innerHTML =
      `<span class="coach-mem-ic">${icon('notebook-pen', { size: 16 })}</span>` +
      `<span class="coach-mem-txt">Set your goals, kit &amp; injuries so I can tailor everything to you.</span>` +
      `<span class="coach-mem-edit">Set up</span>`;
  }
}

// ── Coach profile sheet (view/edit the persistent profile directly) ──────────
let cpDays = 0;
let cpInjuries = [];
function renderCpInjuries() {
  const wrap = document.getElementById('cpInjTags');
  wrap.innerHTML = cpInjuries.map((t, i) =>
    `<span class="cp-tag">${esc(t)} <button type="button" data-i="${i}" aria-label="Remove">✕</button></span>`).join('');
  wrap.querySelectorAll('button').forEach(b =>
    b.onclick = () => { cpInjuries.splice(+b.dataset.i, 1); renderCpInjuries(); });
}
// Muscle-priority chips: user overrides that the coach honours OVER its own
// volume/recovery inference. State per muscle is undefined (normal) → 'boost'
// (focus) → 'ease' (ease off) → normal.
let cpPriorities = {};
const PRIO_MUSCLES = CATEGORIES.filter(c => c !== 'Cardio');
function renderCpPriorities() {
  const wrap = document.getElementById('cpPrio');
  if (!wrap) return;
  wrap.innerHTML = PRIO_MUSCLES.map(m => {
    const st = cpPriorities[m];
    const tag = st === 'boost' ? '★ Focus' : st === 'ease' ? '↓ Ease' : '';
    return `<button type="button" class="cp-prio-chip" data-m="${esc(m)}"${st ? ` data-state="${st}"` : ''}>${esc(m)}${tag ? ` <span class="cp-prio-tag">${tag}</span>` : ''}</button>`;
  }).join('');
  wrap.querySelectorAll('.cp-prio-chip').forEach(b => b.onclick = () => {
    const m = b.dataset.m, cur = cpPriorities[m];
    if (!cur) cpPriorities[m] = 'boost';
    else if (cur === 'boost') cpPriorities[m] = 'ease';
    else delete cpPriorities[m];
    renderCpPriorities();
  });
}

async function openCoachProfile() {
  const p = (await getCoachProfile()) || {};
  cpPriorities = (p.priorities && typeof p.priorities === 'object') ? { ...p.priorities } : {};
  renderCpPriorities();
  document.getElementById('cpGoal').value  = p.goal || '';
  document.getElementById('cpEquip').value = p.equipment || '';
  document.getElementById('cpBw').value    = p.bodyweightKg || '';
  cpDays = p.daysPerWeek || 0;
  document.getElementById('cpDaysVal').textContent = cpDays || '—';
  document.querySelectorAll('#cpExp button').forEach(b =>
    b.classList.toggle('on', b.dataset.v === (p.experience || '')));
  cpInjuries = Array.isArray(p.injuries) ? [...p.injuries] : [];
  renderCpInjuries();
  document.getElementById('coachProfileModal').classList.add('open');
  syncScrollLock();
}
function closeCoachProfile() {
  document.getElementById('coachProfileModal').classList.remove('open');
  syncScrollLock();
}
async function saveCoachProfileSheet() {
  const goal      = document.getElementById('cpGoal').value.trim();
  const equipment = document.getElementById('cpEquip').value.trim();
  const bw        = parseFloat(document.getElementById('cpBw').value);
  const expBtn    = document.querySelector('#cpExp button.on');

  const next = { ...((await getCoachProfile()) || {}) };
  if (goal) next.goal = goal; else delete next.goal;
  if (equipment) next.equipment = equipment; else delete next.equipment;
  if (expBtn) next.experience = expBtn.dataset.v; else delete next.experience;
  if (cpDays > 0) next.daysPerWeek = cpDays; else delete next.daysPerWeek;
  if (bw > 0) { next.bodyweightKg = +bw.toFixed(1); try { await logBodyweight(+bw.toFixed(1)); } catch (_) {} }
  next.injuries = cpInjuries.slice();
  if (!next.injuries.length) delete next.injuries;
  next.priorities = { ...cpPriorities };
  if (!Object.keys(next.priorities).length) delete next.priorities;
  next.updatedAt = new Date().toISOString();

  await db.set(STORE, 'coach-profile', next);
  closeCoachProfile();
  renderCoachMemory();
}

// The Coach tab is a direct Q&A chat. Proactive coach content (the daily pick +
// data-driven observations) lives on the Home screen (renderDashCoach) instead.
async function renderCoach() {
  await loadCoachThread();
  renderCoachMemory();
  const thread = document.getElementById('coachThread');
  thread.innerHTML = '';
  if (!coachThread.length) {
    thread.innerHTML = `<div class="coach-empty">Ask me anything — training, form, programming, progression, or “what should I train today?”.<br><br>I also post a daily pick and observations on your <strong>Home</strong> screen.</div>`;
    return;
  }
  coachThread.forEach(m => thread.appendChild(renderCoachMessage(m)));
  quiet(thread.querySelectorAll('.coach-msg, .coach-action, .coach-routine, .coach-suggestion'));   // seen before — no entrance
  scrollCoachDown();
}

// ── Coach findings (generated from your data — no API key needed) ─────────────
let _coachFindings = [];

function generateCoachFindings(sessions) {
  const out = [];
  if (!sessions.length) return out;
  const { rows } = weeklySetsByCategory(sessions);
  const byCat = {}; rows.forEach(r => byCat[r.cat] = r.perWk);
  const stats = buildExerciseStatsMap(sessions);

  // 1) Push : pull balance
  const push = (byCat.Chest || 0) + (byCat.Shoulders || 0) + (byCat.Triceps || 0);
  const pull = (byCat.Back || 0) + (byCat.Biceps || 0);
  if (push > 0 && pull > 0) {
    const ratio = push / pull;
    if (ratio > 1.3 || ratio < 0.77) {
      const heavy = ratio > 1 ? 'push' : 'pull';
      const r = ratio > 1 ? ratio : 1 / ratio;
      const denom = Math.max(push, pull);
      out.push({
        severity: 'warn', eyebrow: 'Imbalance', metric: `${r.toFixed(1)} : 1`,
        body: `Your ${heavy} volume is running ahead of the other side. Left unchecked that skews posture and holds the lagging side back — add a set or two to ${heavy === 'push' ? 'back and biceps' : 'chest and shoulders'}.`,
        evidence: { type: 'bars', bars: [
          { label: 'Push', pct: (push / denom) * 100, color: CATEGORY_COLORS.Chest, under: ratio < 1 },
          { label: 'Pull', pct: (pull / denom) * 100, color: CATEGORY_COLORS.Back,  under: ratio > 1 },
        ] },
        actions: [
          { label: 'Suggest a fix', kind: 'primary', prompt: `My push-to-pull working-set ratio is about ${r.toFixed(1)}:1 (${heavy}-dominant). Suggest one concrete change to a workout in my split to rebalance it.`, force: 'suggest_workout_edit' },
          { label: 'Explain', kind: 'ghost', prompt: `Why does a ${r.toFixed(1)}:1 push-to-pull ratio matter, and how should I fix it?` },
        ],
        key: 'find-balance',
      });
    }
  }

  // 2) Progressing — the biggest est-1RM riser
  let prog = null;
  for (const [name, m] of stats) {
    if (m.series.length < 3) continue;
    const first = m.series[0], last = m.series[m.series.length - 1];
    if (last > first && (!prog || last - first > prog.gain)) prog = { name, m, gain: last - first, first, last };
  }
  if (prog) {
    out.push({
      severity: 'good', eyebrow: 'Progressing', metric: `+${Math.round(prog.gain)} kg`,
      body: `${prog.name} is climbing — top set went from ${fmtKg(prog.first)} kg to ${fmtKg(prog.last)} kg over ${prog.m.series.length} sessions. Whatever you're doing, keep it.`,
      evidence: { type: 'spark', vals: prog.m.series },
      actions: [
        { label: 'Open lift', kind: 'open', exercise: prog.name },
        { label: 'Explain', kind: 'ghost', prompt: `How is my ${prog.name} progressing, and what should I do to keep it moving?` },
      ],
      key: 'find-progress',
    });
  }

  // 3) Stalling — a frequent lift flat over its last 4 sessions
  let stall = null;
  for (const [name, m] of stats) {
    if (m.series.length < 4) continue;
    const recent = m.series.slice(-4);
    const max = Math.max(...recent), min = Math.min(...recent);
    if (max > 0 && (max - min) / max < 0.03 && (!stall || m.count > stall.m.count)) stall = { name, m, n: recent.length };
  }
  if (stall && (!prog || stall.name !== prog.name)) {
    out.push({
      severity: 'stalling', eyebrow: 'Stalling', metric: `${stall.n} sessions flat`,
      body: `${stall.name} hasn't moved in ${stall.n} sessions. A small load bump, an extra set, or a short deload usually breaks a plateau like this.`,
      evidence: { type: 'spark', vals: stall.m.series.slice(-6) },
      actions: [
        { label: 'Suggest a change', kind: 'primary', prompt: `My ${stall.name} has stalled for ${stall.n} sessions. Suggest one concrete change to progress it.`, force: 'suggest_workout_edit' },
        { label: 'Open lift', kind: 'open', exercise: stall.name },
        { label: 'Dismiss', kind: 'dismiss' },
      ],
      key: 'find-stall',
    });
  }

  // 4) Deload nudge — when SEVERAL frequent lifts stall at once it's usually
  // systemic fatigue, not a per-lift fix; suggest a light week.
  let stalledCount = 0;
  for (const [, m] of stats) {
    if (m.series.length < 4 || m.count < 3) continue;
    const recent = m.series.slice(-4);
    const max = Math.max(...recent), min = Math.min(...recent);
    if (max > 0 && (max - min) / max < 0.03) stalledCount++;
  }
  if (stalledCount >= 3) {
    out.push({
      severity: 'stalling', eyebrow: 'Fatigue', metric: `${stalledCount} lifts flat`,
      body: `${stalledCount} of your main lifts have stalled at once — that's usually accumulated fatigue, not ${stalledCount} separate problems. A deload week (~50% volume, same movements) often unsticks the whole board.`,
      actions: [
        { label: 'Plan a deload', kind: 'primary', prompt: `${stalledCount} of my main lifts have stalled at the same time. Should I deload, and what would a one-week deload look like for my current split?` },
        { label: 'Dismiss', kind: 'dismiss' },
      ],
      key: 'find-deload',
    });
  }
  return out;
}

const _SEV_COLOR = { warn: 'var(--red)', good: 'var(--green)', stalling: 'var(--amber)', tip: 'var(--blue)' };

function coachEvidence(ev) {
  if (ev.type === 'bars') {
    return `<div class="cf-bars">${ev.bars.map(b => `
      <div class="cf-bar-row">
        <span class="cf-bar-label">${esc(b.label)}</span>
        <div class="cf-bar-track"><div class="cf-bar-fill" style="width:${Math.round(b.pct)}%;background:${b.color};opacity:${b.under ? 0.55 : 1}"></div></div>
      </div>`).join('')}</div>`;
  }
  if (ev.type === 'spark') {
    return `<div class="cf-spark">${sparklineSVG(ev.vals, { w: 120, h: 46, stroke: 2, dot: true })}</div>`;
  }
  return '';
}

function coachFindingCard(f, fi) {
  const color = _SEV_COLOR[f.severity] || 'var(--blue)';
  const actions = (f.actions || []).map((a, ai) =>
    `<button class="cf-btn ${a.kind === 'primary' ? 'cf-btn-primary' : 'cf-btn-ghost'}" data-fi="${fi}" data-ai="${ai}">${esc(a.label)}</button>`).join('');
  return `
    <div class="coach-finding" data-fi="${fi}" style="border-left-color:${color}">
      <div class="cf-head">
        <span class="cf-eyebrow" style="color:${color}">${esc(f.eyebrow)}</span>
        <span class="cf-metric">${esc(f.metric || '')}</span>
      </div>
      <div class="cf-body">${esc(f.body)}</div>
      ${f.evidence ? coachEvidence(f.evidence) : ''}
      ${actions ? `<div class="cf-actions">${actions}</div>` : ''}
    </div>`;
}

// ── Coach's pick for today (proactive, once-per-day AI suggestion) ────────────
// Generated on the Home screen (renderDashCoach) — the coach reviews ALL the
// user's data on its own and surfaces its single highest-value suggestion for
// today: an altered session, a split swap, a routine tweak, or an observation.
// One API call per calendar day (cached in 'coach-daily'); needs an API key;
// dismissible for the day.
let _dailyBusy = false;

async function generateDailySuggestion(today) {
  try {
    const system = await assembleContext({
      loadSessions: loadSessionsCanonical, getSplitContext, getAllExercises, getStreakSettings,
      getProfile: getCoachProfile, getBodyStats: getCoachBodyStats, getNutritionToday,
    });
    const day = new Date().toLocaleDateString('en-GB', { weekday: 'long' });
    const prompt = `PROACTIVE DAILY REVIEW (${day}). I follow a STRUCTURED SPLIT — help me follow it, don't invent a different workout each day. Draft the workout named in the NEXT IN YOUR SPLIT block (it's computed from my active split's order and what I last logged — trust it; never hand me a workout I just trained), setting today's loads/reps from my history and PROGRESSION SIGNALS (small bump on rising lifts, a stall-breaker on stalled ones). Favour the workouts in my split — only tweak one or two exercises if my data clearly justifies it, and say why. Add ONE 2–3 sentence note on the single highest-value focus for today, citing the number or mechanism. Honour my TRAINING PRIORITIES over your own volume/recovery inference; do NOT push a rested small group (e.g. calves/glutes) just because it looks fresh or under-target. Only propose changing the plan itself (draft_split) if my week is genuinely structurally off, and say why. Do NOT call any tool that changes my data — no logging workouts, no adding exercises, no editing my profile.`;
    const result = await callCoach({
      apiMessages: [{ role: 'user', content: prompt }],
      system, forceTool: false, getKey: coachGetKey,
    });
    if (!result || result.error) return null;

    const out = { date: today, text: result.text || '' };
    const tool = result.tool;
    if (tool?.name === 'draft_workout') {
      try { out.routine = await validateRoutine(tool.input, { getAllExercises, guessCategory }); } catch (_) {}
    } else if (tool?.name === 'draft_split') {
      try {
        const days = Array.isArray(tool.input?.days) ? tool.input.days : [];
        const routines = [];
        for (const d of days) { try { routines.push(await validateRoutine(d, { getAllExercises, guessCategory })); } catch (_) {} }
        if (routines.length) out.split = { name: String(tool.input?.splitName || 'Training split').slice(0, 60), routines };
      } catch (_) {}
    } else if (tool?.name === 'suggest_workout_edit') {
      out.suggestion = tool.input;
    }
    if (!out.text && !out.routine && !out.split && !out.suggestion) return null;
    if (!out.text) {
      out.text = out.routine ? `Here's what I'd train today — “${out.routine.name}”.`
               : out.split ? `I'd reshape your week — “${out.split.name}”.`
               : out.suggestion?.rationale || 'Here’s a change worth making.';
    }
    return out;
  } catch (_) { return null; }
}

// Today's cached daily pick (null if none / dismissed / not today).
async function getCachedDaily() {
  try {
    const today = localYMD();
    const d = await db.get(STORE, 'coach-daily');
    if (d && d.date === today && d.dismissedDate !== today &&
        (d.text || d.routine || d.split || d.suggestion)) return d;
  } catch (_) {}
  return null;
}

// Ensure today's proactive pick exists (generate once/day if a key is set).
// Returns the daily object or null. `onReady` fires after a fresh generation so
// the Home coach section can refresh in place without blocking first paint.
async function ensureDailySuggestion(onReady) {
  const cached = await getCachedDaily();
  if (cached) return cached;
  if (_dailyBusy) return null;
  if (!(await coachGetKey())) return null;                // no proactive AI without a key
  const today = localYMD();
  const existing = await db.get(STORE, 'coach-daily');
  if (existing?.dismissedDate === today) return null;     // dismissed for today
  if (existing?.date === today) return null;              // already generated (and empty)
  _dailyBusy = true;
  const daily = await generateDailySuggestion(today);
  _dailyBusy = false;
  if (!daily) {
    // Mark today attempted so a failure/empty result doesn't re-fire the API on
    // every subsequent dashboard render. A fresh pick comes tomorrow.
    await db.set(STORE, 'coach-daily', { date: today });
    return null;
  }
  await db.set(STORE, 'coach-daily', daily);
  if (onReady) onReady(daily);
  return daily;
}

function renderDailyCard(daily) {
  const card = document.createElement('div');
  card.className = 'coach-daily';
  card.id = 'coachDailyCard';
  card.innerHTML = `
    <div class="coach-daily-head">
      <span class="coach-daily-eyebrow">${icon('bot', { size: 14 })} Coach's pick for today</span>
      <button class="coach-daily-x" aria-label="Dismiss" title="Dismiss">${icon('x', { size: 15 })}</button>
    </div>
    <div class="coach-daily-body">${esc(daily.text || '')}</div>`;
  if (daily.routine)    card.appendChild(renderRoutineCard(daily.routine));
  if (daily.split)      card.appendChild(renderSplitCard(daily.split));
  if (daily.suggestion) card.appendChild(renderSuggestionCard(daily.suggestion));
  card.querySelector('.coach-daily-x').onclick = async () => {
    const d = (await db.get(STORE, 'coach-daily')) || { date: daily.date };
    d.dismissedDate = localYMD();
    await db.set(STORE, 'coach-daily', d);
    renderDashboard();   // re-render Home so the section reflows
  };
  return card;
}

// Switch to the Coach tab and run a prompt there (used by Home action buttons).
function askCoachFromHome(prompt, force) {
  document.querySelector('.tab[data-tab="Coach"]').click();
  setTimeout(() => sendCoach(prompt, force || false), 60);
}

// ── Weekly review — rule-based, no API needed (this-week vs last-week + balance)
function computeWeeklyReview(sessions) {
  const now = new Date();
  const monday = new Date(now); monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((now.getDay() + 6) % 7));   // back to Monday
  const monMs = monday.getTime();
  const prevMonMs = monMs - 7 * 86400000;

  let cntThis = 0, cntPrev = 0, volThis = 0, pbThis = 0;
  for (const s of sessions) {
    const t = new Date(s.date || s.startTime || 0).getTime();
    if (isNaN(t)) continue;
    if (t >= monMs) {
      cntThis++;
      pbThis += (s.pbs || []).length;
      for (const ex of s.exercises || []) for (const st of ex.sets || [])
        if (st.done) volThis += (st.weight || 0) * (st.reps || 0);
    } else if (t >= prevMonMs) { cntPrev++; }
  }
  if (!cntThis && !cntPrev) return null;   // nothing this or last week — skip the card

  let note = '';
  try {
    const rows = weeklySetsByCategory(sessions, 4).rows || [];
    const lowR = rows.find(r => r.status === 'low'), highR = rows.find(r => r.status === 'high');
    if (lowR)  note = `<b>${esc(lowR.cat)}</b> is under ${lowR.lo} sets/wk — add a set or two to bring it up.`;
    else if (highR) note = `<b>${esc(highR.cat)}</b> is over ${highR.hi} sets/wk — you could trim it without losing progress.`;
  } catch (_) {}
  if (!note) {
    note = cntThis >= cntPrev
      ? `On track — <b>${cntThis}</b> session${cntThis === 1 ? '' : 's'} logged this week.`
      : `Down from <b>${cntPrev}</b> last week — a session or two keeps the streak alive.`;
  }
  return { sessions: cntThis, tonnes: +(volThis / 1000).toFixed(1), pbs: pbThis, note, delta: cntThis - cntPrev };
}

function renderWeeklyCard(wk) {
  const card = document.createElement('div');
  card.className = 'dash-weekly';
  card.innerHTML = `
    <span class="dw-eyebrow">${icon('chart-line', { size: 13 })} Weekly review</span>
    <div class="dw-grid">
      <div class="dw-stat"><div class="dw-n ${wk.delta >= 0 ? 'up' : ''}">${wk.sessions}</div><div class="dw-k">sessions</div></div>
      <div class="dw-stat"><div class="dw-n">${wk.tonnes}t</div><div class="dw-k">volume</div></div>
      <div class="dw-stat"><div class="dw-n ${wk.pbs ? 'up' : ''}">${wk.pbs}</div><div class="dw-k">PBs</div></div>
    </div>
    <div class="dw-note">${wk.note}</div>
    <button class="dw-cta">${icon('bot', { size: 15 })} Ask for a full review</button>`;
  card.querySelector('.dw-cta').onclick = () =>
    askCoachFromHome('Give me a full weekly review: what went well, what lagged, and the single most important change for next week — cite my numbers.', false);
  return card;
}

// ── Home "Your coach" section — proactive picks + observations, base of ops ───
// This is where the coach talks TO the user (daily pick + data-driven findings).
// The Coach tab itself is reserved for the user asking direct questions.
async function renderDashCoach(sessions) {
  const el = document.getElementById('dashCoach');
  if (!el) return;
  const dismissed = (await db.get(STORE, 'suggestions-dismissed')) || [];
  const findings = generateCoachFindings(sessions).filter(f => !dismissed.includes(f.key));
  _coachFindings = findings;

  const cachedDaily = await getCachedDaily();
  const weekly = computeWeeklyReview(sessions);
  const hasKey = !!(await coachGetKey());
  // Prompt to unlock the AI coach: shown only when there's no key AND nothing
  // else to show yet, so the user learns why there are no AI picks and how to fix
  // it. (Rule-based observations still appear without a key.)
  const needsKeyHint = !hasKey && !cachedDaily && !findings.length && sessions.length > 0;

  if (!findings.length && !cachedDaily && !needsKeyHint && !weekly) { el.innerHTML = ''; }
  else {
    el.innerHTML = `
      <div class="dash-coach-head">
        <span class="dash-coach-title">${icon('bot', { size: 17 })} Your coach</span>
        <button class="dash-coach-open">Ask →</button>
      </div>
      <div class="dash-coach-cards"></div>`;
    el.querySelector('.dash-coach-open').onclick = () => document.querySelector('.tab[data-tab="Coach"]').click();
    const cards = el.querySelector('.dash-coach-cards');
    if (cachedDaily) cards.appendChild(renderDailyCard(cachedDaily));
    if (weekly)      cards.appendChild(renderWeeklyCard(weekly));
    cards.insertAdjacentHTML('beforeend', findings.map((f, i) => coachFindingCard(f, i)).join(''));
    if (needsKeyHint) {
      const hint = document.createElement('div');
      hint.className = 'coach-finding';
      hint.style.borderLeftColor = 'var(--purple)';
      hint.innerHTML = `
        <div class="cf-head"><span class="cf-eyebrow" style="color:var(--purple)">AI coach</span></div>
        <div class="cf-body">Add your Anthropic API key to unlock proactive, data-driven picks here each day — an altered session, a split swap, or an observation from your training.</div>
        <div class="cf-actions"><button class="cf-btn cf-btn-primary" id="dashCoachKey">Add API key</button></div>`;
      cards.appendChild(hint);
      hint.querySelector('#dashCoachKey').onclick = async () => {
        document.getElementById('coachKeyInput').value = await coachGetKey();
        document.getElementById('coachKeyModal').classList.add('open');
      };
    }
    wireFindingButtons(cards);
    refreshIcons();
  }

  // Kick off today's AI pick in the background (only while actually viewing Home,
  // so a background dashboard re-render off-tab doesn't fire the API); refresh the
  // section in place when it lands.
  if (activeTab === 'Dashboard') {
    ensureDailySuggestion(() => { if (activeTab === 'Dashboard') renderDashCoach(sessions); });
  }
}

// Wire finding action buttons (shared by Home; findings live in _coachFindings).
function wireFindingButtons(root) {
  root.querySelectorAll('.cf-btn').forEach(btn => {
    btn.onclick = async () => {
      const f = _coachFindings[+btn.dataset.fi];
      const a = f?.actions?.[+btn.dataset.ai];
      if (!a) return;
      if (a.kind === 'dismiss') {
        await dismissSuggestion(f.key);
        renderDashboard();
        return;
      }
      if (a.kind === 'open') { openExerciseDetail(a.exercise); return; }
      askCoachFromHome(a.prompt, a.force || false);
    };
  });
}

function scrollCoachDown() {
  const t = document.getElementById('coachThread');
  requestAnimationFrame(() => { t.scrollTop = t.scrollHeight; });
}

function renderCoachMessage(m) {
  const wrap = document.createElement('div');
  wrap.style.display = 'contents';
  if (m.text) {
    const b = document.createElement('div');
    b.className = 'coach-msg ' + (m.role === 'user' ? 'user' : 'bot') + (m.error ? ' err' : '');
    b.textContent = m.text;
    // Truncated answer: a hairline note so the user knows to ask for the rest.
    if (m.incomplete) {
      const note = document.createElement('div');
      note.className = 'coach-cut';
      note.textContent = '⚠︎ cut off — ask me to continue';
      b.appendChild(note);
    }
    wrap.appendChild(b);
  }
  if (m.routine) wrap.appendChild(renderRoutineCard(m.routine));
  if (m.split)   wrap.appendChild(renderSplitCard(m.split));
  if (m.action)  wrap.appendChild(renderActionCard(m.action));
  if (m.suggestion) wrap.appendChild(renderSuggestionCard(m.suggestion));
  return wrap;
}

// ── Coach routine-improvement suggestion (analyse → apply with one tap) ───────
function describeOp(op) {
  const n = esc(op.newExercise || ''), e = esc(op.exercise || '');
  if (op.action === 'replace')  return `Swap <b>${e}</b> → <b>${n}</b>`;
  if (op.action === 'add')      return `Add <b>${n}</b> (${op.sets || 3}×${op.reps || 10})`;
  if (op.action === 'remove')   return `Remove <b>${e}</b>`;
  if (op.action === 'set_reps') return `<b>${e}</b> → ${op.sets ? op.sets + '×' : ''}${op.reps || ''} reps`;
  return esc(op.action || '');
}

function renderSuggestionCard(sug) {
  const card = document.createElement('div');
  card.className = 'coach-suggestion';
  const ops = (sug.operations || []).map(describeOp).join('<br>');
  card.innerHTML = `
    <div class="coach-sugg-head">${icon('zap', { size: 15 })} Suggested change · ${esc(sug.workout || sug.routine || '')}</div>
    <div class="coach-sugg-body">${ops || '—'}</div>
    <div class="coach-routine-btns">
      <button class="cr-start cs-apply">✓ Apply to workout</button>
      <button class="cr-save cs-dismiss">Dismiss</button>
    </div>`;
  card.querySelector('.cs-apply').onclick = async ev => {
    const btn = ev.currentTarget; btn.disabled = true;
    const ok = await applyRoutineEdit(sug);
    btn.textContent = ok ? '✓ Applied' : "Couldn't find that workout";
    if (ok) card.querySelector('.cs-dismiss')?.remove();
  };
  card.querySelector('.cs-dismiss').onclick = () => card.remove();
  return card;
}

async function applyRoutineEdit(sug) {
  // Active split first, then every other split. `routine` = pre-rename field
  // on suggestions persisted in older coach threads.
  const { splits, active } = await getSplitState();
  const pool = [...(active?.workouts || []), ...splits.filter(sp => sp !== active).flatMap(sp => sp.workouts)];
  const wanted = String(sug?.workout || sug?.routine || '').toLowerCase();
  const t = pool.find(x => x.name.toLowerCase() === wanted)
         || pool.find(x => x.name.toLowerCase().includes(wanted) && wanted);
  if (!t) return false;
  t.exercises ||= [];
  const findEx = name => {
    const n = String(name || '').toLowerCase();
    return t.exercises.find(e => e.name.toLowerCase() === n)
        || t.exercises.find(e => n && e.name.toLowerCase().includes(n));
  };
  const catOf = (name, cat) => CATEGORIES.includes(cat) ? cat : guessCategory(name || '');
  for (const op of (sug.operations || [])) {
    if (op.action === 'replace' && op.newExercise) {
      const ex = findEx(op.exercise);
      if (ex) { ex.name = op.newExercise; ex.category = catOf(op.newExercise, op.category);
                ensureExercisesInRepo([{ name: ex.name, category: ex.category }]); }
    } else if (op.action === 'add' && op.newExercise) {
      const sets = Math.max(1, op.sets || 3), reps = op.reps || 10;
      const category = catOf(op.newExercise, op.category);
      t.exercises.push({ name: op.newExercise, category, restTime: 90,
        sets: Array.from({ length: sets }, () => ({ weight: 0, reps, type: 'normal' })) });
      ensureExercisesInRepo([{ name: op.newExercise, category }]);
    } else if (op.action === 'remove') {
      const ex = findEx(op.exercise);
      if (ex) t.exercises = t.exercises.filter(e => e !== ex);
    } else if (op.action === 'set_reps') {
      const ex = findEx(op.exercise);
      if (ex) {
        const n = Math.max(1, op.sets || ex.sets?.length || 3), reps = op.reps || ex.sets?.[0]?.reps || 10;
        ex.sets = Array.from({ length: n }, (_, k) => ({ ...(ex.sets?.[k] || { weight: 0, type: 'normal' }), reps }));
      }
    }
  }
  await saveSplits(splits);
  renderDashboard();
  return true;
}

// Confirmation card for an action the coach performed (add exercises / log workouts).
function renderActionCard(action) {
  const card = document.createElement('div');
  card.className = 'coach-action';
  card.innerHTML = `
    <div class="coach-action-head">${icon('circle-check', { size: 16 })} ${esc(action.title)}</div>
    ${action.items?.length ? `<ul class="coach-action-list">${action.items.map(i => `<li>${esc(i)}</li>`).join('')}</ul>` : ''}`;
  return card;
}

// ── Coach actions (executed client-side; the model just requests them) ────────
async function coachAddExercises(input) {
  const reqs = (Array.isArray(input?.exercises) ? input.exercises : [])
    .map(e => ({
      name: String(e?.name || '').trim(),
      category: CATEGORIES.includes(e?.category) ? e.category : guessCategory(String(e?.name || '')),
    }))
    .filter(e => e.name);
  const before = ((await db.get(STORE, 'exercises-custom')) || []).length;
  await ensureExercisesInRepo(reqs);
  const added = ((await db.get(STORE, 'exercises-custom')) || []).length - before;
  if (activeTab === 'Library') renderLibrary();
  return {
    text: added ? `Done — added ${added} exercise${added === 1 ? '' : 's'} to your library.`
                : `Those are already in your library.`,
    summary: { title: `Added ${added} exercise${added === 1 ? '' : 's'} to your library`,
               items: reqs.map(e => `${e.name} · ${e.category}`) },
  };
}

async function coachLogWorkouts(input) {
  const wos = Array.isArray(input?.workouts) ? input.workouts : [];
  const saved = [];
  for (const w of wos) {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(w?.date || '') ? w.date : localYMD();
    const dur  = Math.max(0, Math.round((parseFloat(w?.durationMin) || 0) * 60));
    const exercises = (Array.isArray(w?.exercises) ? w.exercises : []).map(e => {
      const name = String(e?.name || '').trim() || 'Exercise';
      const category = CATEGORIES.includes(e?.category) ? e.category : guessCategory(name);
      const sets = (Array.isArray(e?.sets) ? e.sets : []).map(s => ({
        id: uid(), type: ['warmup', 'dropset'].includes(s?.type) ? s.type : 'normal',
        weight: Math.max(0, Number(s?.weight) || 0), reps: Math.max(0, parseInt(s?.reps) || 0), done: true,
      }));
      return { id: uid(), name, category, logType: exLogType(name, category), notes: '', restTime: 60,
               sets: sets.length ? sets : [{ id: uid(), type: 'normal', weight: 0, reps: 0, done: true }] };
    });
    if (!exercises.length) continue;
    const session = {
      id: uid(), title: String(w?.title || 'Workout').slice(0, 60), date,
      startTime: `${date}T12:00:00`, endTime: `${date}T12:00:00`, duration: dur,
      exercises, pbs: [],
    };
    await db.set(STORE, 'session-' + session.id, session);
    await ensureExercisesInRepo(exercises);
    saved.push(`${session.title} · ${fmtDate(date)}`);
  }
  if (saved.length) invalidateSessions();
  renderDashboard();
  renderHistory();   // reflect coach-backfilled sessions on the History list…
  renderStats();     // …and on the calendar/stats immediately
  if (saved.length) db.backup();
  return {
    text: saved.length ? `Done — logged ${saved.length} workout${saved.length === 1 ? '' : 's'} to your history.`
                       : `I couldn't log those — no exercises were provided.`,
    summary: { title: `Logged ${saved.length} workout${saved.length === 1 ? '' : 's'}`, items: saved },
  };
}

function renderRoutineCard(routine) {
  const card = document.createElement('div');
  card.className = 'coach-routine';
  card.innerHTML = `
    <div class="coach-routine-name">${esc(routine.name)}</div>
    ${routine.exercises.map(e => `
      <div class="coach-routine-ex"><b>${esc(e.name)}</b><span>${e.sets.length}×${e.sets[0]?.reps ?? ''}${e.category === 'Cardio' ? ' min' : ''}</span></div>
    `).join('')}
    <div class="coach-routine-btns">
      <button class="cr-start">${icon('play', { size: 15 })} Start workout</button>
      <button class="cr-save">${icon('plus', { size: 15 })} Add to my split</button>
    </div>`;
  // A draft of a workout already in the active split (the daily pick drafts the
  // NEXT one, progressed) is started AS that workout, so it advances the split.
  card.querySelector('.cr-start').onclick = async () => {
    const { active } = await getSplitState();
    const n = routine.name.trim().toLowerCase();
    const w = active?.workouts.find(x => x.name.trim().toLowerCase() === n);
    startEmptyWorkout({ ...routine, coachTargets: true, ...(w ? { splitId: active.id, workoutId: w.id } : {}) });
  };
  card.querySelector('.cr-save').onclick  = () => saveTemplate(routine.name, routine.exercises);
  return card;
}

// A full multi-day split: each workout previewed, saved as ONE split in one tap.
function renderSplitCard(split) {
  const card = document.createElement('div');
  card.className = 'coach-routine coach-split';
  const routines = split.routines || [];   // persisted field name — the split's workouts
  card.innerHTML = `
    <div class="coach-routine-name">${icon('layout-dashboard', { size: 15 })} ${esc(split.name)} · ${routines.length} workouts</div>
    ${routines.map(r => `
      <div class="coach-split-day">
        <div class="coach-split-day-name">${esc(r.name)}</div>
        <div class="coach-split-day-ex">${r.exercises.map(e => esc(e.name)).join(' · ')}</div>
      </div>
    `).join('')}
    <div class="coach-routine-btns">
      <button class="cr-save cs-save-all">${icon('plus', { size: 15 })} Save as split</button>
    </div>`;
  card.querySelector('.cs-save-all').onclick = async ev => {
    const btn = ev.currentTarget; btn.disabled = true;
    const { splits, active } = await getSplitState();
    const sp = {
      id: uid(), name: split.name, source: 'coach',
      workouts: routines.map(r => ({ id: uid(), name: r.name, exercises: workoutExercises(r.exercises) })),
    };
    splits.push(sp);
    await saveSplits(splits);
    const makeActive = !active || confirm(`Make "${sp.name}" your active split?`);
    if (makeActive) await setActiveSplit(sp.id);
    renderDashboard();
    btn.textContent = makeActive ? '✓ Saved · now your active split' : '✓ Saved to your splits';
  };
  return card;
}

const COACH_ERRORS = {
  nokey:       'The coach isn\'t set up yet — add your Anthropic API key (tap 🔑 below) or deploy the coach service.',
  unavailable: 'The coach service is unavailable right now. Add your own API key (🔑) as a fallback, or try again shortly.',
  auth:        'That API key was rejected (401). Tap 🔑 to update it.',
  ratelimit:   'Rate limited — wait a moment and try again.',
  network:     'Network error — check your connection and try again.',
  toolarge:    'That request was too large. Try a shorter message.',
  empty:       'The coach didn\'t send anything back that time. Give it another go.',
  api:         'The AI service returned an error. Try again shortly.',
};
// Errors worth a one-tap retry (transient / no user action needed).
const COACH_RETRYABLE = new Set(['unavailable', 'ratelimit', 'network', 'empty', 'api']);
// Errors the user can act on by adding a personal API key (proxy not set up).
const COACH_NEEDS_KEY = new Set(['nokey', 'unavailable', 'proxy_unconfigured', 'auth']);

// Build the coach system prompt, tolerating a data-read failure. A throw inside
// assembleContext (malformed history, a bad session row) used to bubble up and
// make EVERY coach message fail with a generic error; now it degrades to a
// minimal prompt so the chat still works.
async function buildCoachSystem() {
  try {
    return await assembleContext({
      loadSessions: loadSessionsCanonical, getSplitContext, getAllExercises, getStreakSettings,
      getProfile: getCoachProfile, getBodyStats: getCoachBodyStats, getNutritionToday,
    });
  } catch (_) {
    return 'You are the ARC coach — an expert strength & hypertrophy coach living in the user\'s workout app. The user is an experienced UK lifter; all weights are in KILOGRAMS, British English. Answer any training, technique, programming, progression, recovery or nutrition-for-lifters question concisely, with the mechanism or numbers behind each call. (Their training data could not be loaded this turn, so ask for specifics where you need them.)';
  }
}

// Thread → API messages. Error bubbles are UI-only (sending them made the model
// read its own "something went wrong" as a reply). Card-only replies become a
// compact summary — text plus what the card held — so follow-ups ("swap the
// curls on day 2") have context without resending whole set lists.
function coachApiMessages() {
  const exNames = r => (r.exercises || []).map(e => e.name).join(', ');
  return coachThread.filter(m => !m.error).map(m => {
    if (m.role !== 'assistant') return { role: 'user', content: m.text };
    const card = m.routine ? `[Drafted workout "${m.routine.name}": ${exNames(m.routine)}]`
      : m.split ? `[Drafted split "${m.split.name}": ${(m.split.routines || []).map(r => `${r.name} (${exNames(r)})`).join('; ')}]`
      : m.suggestion ? `[Suggested edit to "${m.suggestion.workout}"]`
      : m.action ? `[${m.action.title}]` : '';
    return { role: 'assistant', content: [m.text, card].filter(Boolean).join('\n') };
  });
}

async function sendCoach(text, forceTool = false) {
  if (coachBusy) return;
  text = text.trim();
  if (!text) return;
  lastCoachSend = { text, forceTool };
  await loadCoachThread();

  const available = await coachHasTransport();
  const thread = document.getElementById('coachThread');
  if (thread.querySelector('.coach-empty') || thread.querySelector('.coach-findings')) thread.innerHTML = '';

  // user bubble
  const userMsg = { role: 'user', text };
  coachThread.push(userMsg);
  thread.appendChild(renderCoachMessage(userMsg));
  persistCoachThread();
  document.getElementById('coachInput').value = '';
  scrollCoachDown();

  if (!available) {
    pushCoachError('nokey');
    return;
  }

  // typing indicator
  coachBusy = true;
  const typing = document.createElement('div');
  typing.className = 'coach-typing';
  typing.innerHTML = '<span></span><span></span><span></span>';
  thread.appendChild(typing);
  scrollCoachDown();

  // Live streaming bubble: swap the typing dots for a growing text bubble as soon
  // as the first token arrives (tool-only replies keep the dots until the card).
  const streamMsg = document.createElement('div');
  streamMsg.className = 'coach-msg bot streaming';
  let streamText = '', streamStarted = false;
  const onDelta = chunk => {
    if (!chunk) return;
    if (!streamStarted) { streamStarted = true; typing.remove(); thread.appendChild(streamMsg); }
    streamText += chunk;
    streamMsg.textContent = streamText;
    scrollCoachDown();
  };

  try {
    const system = await buildCoachSystem();
    const apiMessages = coachApiMessages();
    const result = await callCoach({ apiMessages, system, forceTool, getKey: coachGetKey, onDelta });
    typing.remove();
    streamMsg.remove();   // re-rendered properly below (with cards/markup)

    if (result.error) { pushCoachError(result.error, true, result.detail); coachBusy = false; return; }

    const botMsg = await buildCoachBotMsg(result);
    if (!botMsg) {
      // Genuinely nothing usable came back — offer a retry, never a dead "(no response)".
      pushCoachError('empty', true);
      coachBusy = false;
      return;
    }
    coachThread.push(botMsg);
    const botNode = renderCoachMessage(botMsg);
    if (streamStarted) quiet(botNode.querySelectorAll('.coach-msg'));   // the streamed bubble already entered
    thread.appendChild(botNode);
    persistCoachThread();
    scrollCoachDown();
  } catch (_) {
    typing.remove();
    streamMsg.remove();
    pushCoachError('network', true);
  }
  coachBusy = false;
}

// Turn a callCoach result into a renderable assistant message, executing any tool
// the model called (draft/split/edit/log/add/profile). Returns null when the
// result carries nothing usable (caller shows a retryable error). Shared by
// sendCoach and resendCoach so the two paths never drift.
async function buildCoachBotMsg(result) {
  const botMsg = { role: 'assistant', text: result.text || '' };
  if (result.incomplete) botMsg.incomplete = true;
  const tool = result.tool;
  if (tool?.name === 'set_coach_profile') {
    const res = await coachSetProfile(tool.input);
    botMsg.action = res.summary;
    if (!botMsg.text) botMsg.text = res.text;
  } else if (tool?.name === 'draft_workout') {
    try {
      botMsg.routine = await validateRoutine(tool.input, { getAllExercises, guessCategory });
      if (!botMsg.text) botMsg.text = `Here's a workout — “${botMsg.routine.name}”:`;
    } catch (_) {
      if (!botMsg.text) botMsg.text = "I drafted something but couldn't structure it — try rephrasing.";
    }
  } else if (tool?.name === 'add_library_exercises') {
    const res = await coachAddExercises(tool.input);
    botMsg.action = res.summary;
    if (!botMsg.text) botMsg.text = res.text;
  } else if (tool?.name === 'log_workouts') {
    const res = await coachLogWorkouts(tool.input);
    botMsg.action = res.summary;
    if (!botMsg.text) botMsg.text = res.text;
  } else if (tool?.name === 'suggest_workout_edit') {
    botMsg.suggestion = tool.input;
    if (!botMsg.text) botMsg.text = tool.input?.rationale || 'Here’s a change I’d suggest:';
  } else if (tool?.name === 'draft_split') {
    try {
      const days = Array.isArray(tool.input?.days) ? tool.input.days : [];
      const routines = [];
      for (const d of days) {
        try { routines.push(await validateRoutine(d, { getAllExercises, guessCategory })); } catch (_) {}
      }
      if (routines.length) {
        botMsg.split = { name: String(tool.input?.splitName || 'Training split').slice(0, 60), routines };
        if (!botMsg.text) botMsg.text = `Here's a ${routines.length}-workout split — “${botMsg.split.name}”:`;
      } else if (!botMsg.text) {
        botMsg.text = "I planned a split but couldn't structure it — try rephrasing.";
      }
    } catch (_) {
      if (!botMsg.text) botMsg.text = "I planned a split but couldn't structure it — try rephrasing.";
    }
  }
  if (!botMsg.text && !botMsg.routine && !botMsg.split && !botMsg.action && !botMsg.suggestion) return null;
  return botMsg;
}

function pushCoachError(code, allowRetry = false, detail = '') {
  let text = COACH_ERRORS[code] || COACH_ERRORS.api;
  // Surface the upstream reason on a hard API error so "always errors" is
  // diagnosable (e.g. a rejected model or a proxy misconfiguration) instead of
  // an opaque "try again".
  if (detail && (code === 'api' || code === 'auth' || code === 'unavailable')) text += `\n(${String(detail).slice(0, 140)})`;
  const msg = { role: 'assistant', text, error: true };
  coachThread.push(msg);
  const thread = document.getElementById('coachThread');
  const el = renderCoachMessage(msg);
  thread.appendChild(el);
  // Offer a one-tap Retry for transient failures (ephemeral — not persisted).
  if (allowRetry && COACH_RETRYABLE.has(code) && lastCoachSend) {
    const retry = document.createElement('button');
    retry.className = 'coach-retry';
    retry.innerHTML = `${icon('refresh-cw', { size: 14 })} Retry`;
    retry.onclick = () => {
      retry.remove();
      const { text, forceTool } = lastCoachSend;
      // Drop the failed user turn's echo won't happen — resend re-adds a bubble;
      // instead re-run the same request without duplicating the user message.
      resendCoach(text, forceTool);
    };
    thread.appendChild(retry);
  }
  // When the shared coach service can't be reached, the working fallback is a
  // personal Anthropic key — surface a one-tap shortcut to add one.
  if (COACH_NEEDS_KEY.has(code)) {
    const addKey = document.createElement('button');
    addKey.className = 'coach-retry';
    addKey.innerHTML = `${icon('key', { size: 14 })} Add API key`;
    addKey.onclick = () => document.getElementById('coachKeyBtn').click();
    thread.appendChild(addKey);
  }
  persistCoachThread();
  scrollCoachDown();
}

// Retry the last request WITHOUT re-appending the user's bubble (it's already in
// the thread). Mirrors sendCoach's send path but skips pushing a new user turn.
async function resendCoach(text, forceTool = false) {
  if (coachBusy) return;
  const key = await coachGetKey();
  let token = null;
  try { token = (await supabase.auth.getSession())?.data?.session?.access_token || null; } catch (_) {}
  if (!key && !token) { pushCoachError('nokey'); return; }
  const thread = document.getElementById('coachThread');
  coachBusy = true;
  const typing = document.createElement('div');
  typing.className = 'coach-typing';
  typing.innerHTML = '<span></span><span></span><span></span>';
  thread.appendChild(typing);
  scrollCoachDown();

  const streamMsg = document.createElement('div');
  streamMsg.className = 'coach-msg bot streaming';
  let streamText = '', streamStarted = false;
  const onDelta = chunk => {
    if (!chunk) return;
    if (!streamStarted) { streamStarted = true; typing.remove(); thread.appendChild(streamMsg); }
    streamText += chunk; streamMsg.textContent = streamText; scrollCoachDown();
  };

  try {
    const system = await buildCoachSystem();
    const apiMessages = coachApiMessages();
    const result = await callCoach({ apiMessages, system, forceTool, getKey: coachGetKey, onDelta });
    typing.remove(); streamMsg.remove();
    if (result.error) { pushCoachError(result.error, true, result.detail); coachBusy = false; return; }
    const botMsg = await buildCoachBotMsg(result);
    if (!botMsg) { pushCoachError('empty', true); coachBusy = false; return; }
    coachThread.push(botMsg);
    const botNode = renderCoachMessage(botMsg);
    if (streamStarted) quiet(botNode.querySelectorAll('.coach-msg'));   // the streamed bubble already entered
    thread.appendChild(botNode);
    persistCoachThread();
    scrollCoachDown();
  } catch (_) {
    typing.remove(); streamMsg.remove();
    pushCoachError('network', true);
  }
  coachBusy = false;
}

// ── Coach wiring ──────────────────────────────────────────────────────────────
document.getElementById('coachSend').onclick = () => sendCoach(document.getElementById('coachInput').value);
document.getElementById('coachInput').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); sendCoach(e.target.value); }
});
document.querySelectorAll('.coach-chip[data-prompt]').forEach(chip => {
  // data-force may be "1" (force draft_workout) or a specific tool name.
  chip.onclick = () => sendCoach(chip.dataset.prompt, chip.dataset.force || false);
});
document.getElementById('coachClearBtn').onclick = async () => {
  if (!confirm('Clear the coach chat?')) return;
  coachThread = [];
  await db.set('workout', 'coach-thread', []);
  renderCoach();
};
document.getElementById('coachKeyBtn').onclick = async () => {
  document.getElementById('coachKeyInput').value = await coachGetKey();
  document.getElementById('coachKeyModal').classList.add('open');
};
document.getElementById('coachKeyCancel').onclick = () => document.getElementById('coachKeyModal').classList.remove('open');
document.getElementById('coachKeyModal').addEventListener('click', e => {
  if (e.target === document.getElementById('coachKeyModal')) document.getElementById('coachKeyModal').classList.remove('open');
});
document.getElementById('coachKeySave').onclick = async () => {
  await db.set('workout', 'anthropic-key', document.getElementById('coachKeyInput').value.trim());
  document.getElementById('coachKeyModal').classList.remove('open');
  backfillCustomRepRanges(); // key just added — retry any exercises that had no range yet
  renderDashboard();         // a fresh key unlocks the proactive daily pick on Home
};

// ── Coach profile sheet wiring ────────────────────────────────────────────────
document.getElementById('coachMem').onclick = openCoachProfile;
document.getElementById('cpCancel').onclick = closeCoachProfile;
document.getElementById('coachProfileModal').addEventListener('click', e => {
  if (e.target === document.getElementById('coachProfileModal')) closeCoachProfile();
});
document.querySelectorAll('#cpExp button').forEach(b => b.onclick = () => {
  const on = b.classList.contains('on');
  document.querySelectorAll('#cpExp button').forEach(x => x.classList.remove('on'));
  if (!on) b.classList.add('on');   // tap again to clear
});
document.getElementById('cpDaysMinus').onclick = () => {
  cpDays = Math.max(0, cpDays - 1);
  document.getElementById('cpDaysVal').textContent = cpDays || '—';
};
document.getElementById('cpDaysPlus').onclick = () => {
  cpDays = Math.min(14, (cpDays || 0) + 1);
  document.getElementById('cpDaysVal').textContent = cpDays;
};
function addCpInjury() {
  const inp = document.getElementById('cpInjInput');
  const v = inp.value.trim();
  if (!v) return;
  cpInjuries.push(v); inp.value = ''; renderCpInjuries();
}
document.getElementById('cpInjAdd').onclick = addCpInjury;
document.getElementById('cpInjInput').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); addCpInjury(); }
});
document.getElementById('cpSave').onclick = saveCoachProfileSheet;

// ── Init ──────────────────────────────────────────────────────────────────────
// Wait for the cloud restore BEFORE the first render / seeding, so a reinstalled
// app (empty IndexedDB) shows its real history instead of looking wiped — and so
// seedMyRoutinesOnce sees the restored `my-routines-seeded` flag and doesn't
// re-seed. Cap the wait so we never hang offline; if the pull lands after the
// cap, re-render then. A brief "restoring…" note reassures during the wait.
{ const dt = document.getElementById('dashTop'); if (dt) dt.innerHTML = dashTopSkeleton(); }
if (document.getElementById('recentList')) {
  document.getElementById('recentList').innerHTML =
    `<div style="display:flex;align-items:center;gap:6px;justify-content:center;color:var(--text-muted);font-size:0.8rem;padding:6px 0 12px">${icon('refresh-cw', { size: 13 })} Restoring your data…</div>` + skeletonCards(3);
}
try { await Promise.race([restore, new Promise(r => setTimeout(r, 12000))]); } catch (_) {}

await loadExOverrides();   // library edits (exercise types/categories) before any render
await loadExAliases();     // exercise identity merges — before any history render
loadBarWeight();           // remembered barbell weight for the plate calculator (non-blocking)
await seedMyRoutinesOnce();
await fixIncompletePushDayOnce();
await swapPullDayInclineCurlOnce();
await ensureSplits();      // one-time: flat routines list → splits (after the seed/fix-ups above)
await restoreCoachSplitsOnce();   // one-time: regroup coach splits the migration scattered
await fixCustomCategoriesOnce();  // one-time: undo the old importer's category guesses in the library
await checkForAbandonedSession();
refreshIcons();   // paint the static tab-bar / header / chip icon placeholders

// Account panel (Progress → Data & backup) — auth lives in Arc now.
{
  const emailEl = document.getElementById('acctEmail');
  if (emailEl && session?.user?.email) emailEl.textContent = session.user.email;
  document.getElementById('signOutBtn')?.addEventListener('click', async () => {
    await supabase.auth.signOut();   // getSession() is null on reload → auth gate shows
    location.reload();
  });
}

// Stale home-screen install. The 59pt strip under the tab bar comes from the old
// `black-translucent` status-bar style; index.html now uses `black`, but iOS keeps
// the style it saved when the app was ADDED, so an existing install keeps the bug
// until it's re-added from Safari. Under the stale style the top safe-area inset
// is the status-bar height (>0); under `black` the web view starts below the
// status bar and the inset is 0 — so a non-zero inset in standalone = stale install.
function checkStaleInstall() {
  const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  if (!standalone) return;
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;top:0;left:0;width:0;visibility:hidden;padding-top:env(safe-area-inset-top)';
  document.body.appendChild(probe);
  const inset = parseFloat(getComputedStyle(probe).paddingTop) || 0;
  probe.remove();
  if (inset < 20 || document.getElementById('staleInstall')) return;
  const note = document.createElement('div');
  note.id = 'staleInstall';
  note.className = 'stale-install';
  note.innerHTML = `
    <div class="si-head">${icon('refresh-cw', { size: 14 })} Re-add Arc to finish an update</div>
    <div class="si-body">iOS is still using this install's old screen setting, which leaves a gap under the tab bar.
      Remove Arc from your Home Screen, then in Safari tap Share → <b>Add to Home Screen</b>. Your data restores from the cloud when you sign in.</div>`;
  document.getElementById('secDashboard').prepend(note);
}
checkStaleInstall();

Promise.resolve(renderDashboard()).then(() => animateTab('Dashboard')).catch(() => {});
renderHistory();
backfillCustomRepRanges(); // background — fills in AI rep ranges for any custom exercise missing one

// If the cloud pull finished AFTER the cap (slow network), refresh once it lands.
restore.then(async n => { if (n) { invalidateSessions(); await ensureSplits(); await restoreCoachSplitsOnce(); await fixCustomCategoriesOnce(); renderDashboard(); renderHistory(); renderStats(); } }).catch(() => {});

autoBackupIfStale();   // mirror local → cloud on open, throttled to ~6h

