// Arc AI Coach — Anthropic streaming proxy (Supabase Edge Function).
//
// Why this exists: the app used to call api.anthropic.com directly from the
// browser with a key each user pasted in. That path has no server-side control
// over the model/prompt, forces every user to bring their own key, and — with no
// streaming — was the main source of the coach's "(no response)" failures.
//
// This function holds ONE Anthropic key server-side (the ANTHROPIC_API_KEY
// secret), verifies the caller is a logged-in Arc user (Supabase JWT — enforced
// by the platform's verify_jwt, on by default), and streams Anthropic's SSE
// straight back to the browser. The client (workout/coach.js) prefers this proxy
// and falls back to a user-pasted key when it is not deployed/configured.
//
// Deploy:
//   supabase secrets set ANTHROPIC_API_KEY=sk-ant-...
//   supabase functions deploy coach
// (verify_jwt stays ON so only authenticated Arc users can spend the key.)

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const DEFAULT_MODEL = 'claude-haiku-5-5';
// The model is chosen HERE, never by the caller, so nobody can point the key at
// a pricier model. Override with the COACH_MODEL secret.
const MODEL = Deno.env.get('COACH_MODEL') || DEFAULT_MODEL;
const MAX_TOKENS = 16000;   // adaptive thinking counts toward this
const MAX_BODY_BYTES = 400_000;

// verify_jwt alone is NOT enough: the public anon key in shared/supabase.js is
// itself a valid JWT, so it let anyone call this function. Ask Supabase Auth who
// the token belongs to — the anon key has no user and is rejected. Then, if the
// ALLOWED_EMAILS secret is set (comma-separated), only those accounts may spend
// the key; email sign-up is open, so without it any new account could.
async function authorisedUser(req: Request): Promise<{ id: string; email?: string } | null> {
  const auth = req.headers.get('authorization') || '';
  const url = Deno.env.get('SUPABASE_URL');
  const anon = Deno.env.get('SUPABASE_ANON_KEY');
  if (!auth.startsWith('Bearer ') || !url || !anon) return null;
  try {
    const r = await fetch(`${url}/auth/v1/user`, { headers: { authorization: auth, apikey: anon } });
    if (!r.ok) return null;
    const u = await r.json();
    if (!u?.id) return null;
    const allow = (Deno.env.get('ALLOWED_EMAILS') || '')
      .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
    if (allow.length && !allow.includes(String(u.email || '').toLowerCase())) return null;
    return { id: u.id, email: u.email };
  } catch {
    return null;
  }
}

// Only the app's own origin may call this from a browser (was '*'). Override
// with ALLOWED_ORIGINS (comma-separated), e.g. to add http://localhost:8000.
const ALLOWED_ORIGINS = (Deno.env.get('ALLOWED_ORIGINS') || 'https://joejohnston72-dev.github.io')
  .split(',').map((o) => o.trim()).filter(Boolean);

function corsFor(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') || '';
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
}

function json(obj: unknown, status: number, CORS: Record<string, string>): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, 'content-type': 'application/json' },
  });
}

Deno.serve(async (req: Request): Promise<Response> => {
  const CORS = corsFor(req);
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, CORS);

  const key = Deno.env.get('ANTHROPIC_API_KEY');
  // No server key configured → tell the client so it can fall back to a
  // user-pasted key instead of surfacing a hard error.
  if (!key) return json({ error: 'proxy_unconfigured' }, 501, CORS);

  if (!(await authorisedUser(req))) return json({ error: 'unauthorized' }, 401, CORS);

  let payload: Record<string, unknown>;
  try {
    const raw = await req.text();
    if (raw.length > MAX_BODY_BYTES) return json({ error: 'too_large' }, 413, CORS);
    payload = JSON.parse(raw);
  } catch {
    return json({ error: 'bad_request' }, 400, CORS);
  }

  // Clamp max_tokens into a sane band; default generous so long splits/answers
  // don't truncate. system/messages may carry cache_control blocks (prompt
  // caching) — passed through as-is.
  const wantedMax = Number(payload.max_tokens) || MAX_TOKENS;
  const max_tokens = Math.min(Math.max(wantedMax, 256), MAX_TOKENS);

  const body = {
    model: MODEL,
    max_tokens,
    system: payload.system,
    tools: payload.tools,
    tool_choice: payload.tool_choice,
    messages: payload.messages,
    stream: true,
  };

  // One retry on transient upstream errors (rate limit / overloaded), before any
  // bytes are streamed. Once we start piping the stream we don't retry.
  let res: Response | null = null;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(ANTHROPIC_URL, {
        method: 'POST',
        headers: {
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    } catch (_e) {
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
        continue;
      }
      return json({ error: 'upstream_unreachable' }, 502, CORS);
    }
    if ((res.status === 429 || res.status === 529) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    break;
  }

  if (!res || !res.ok) {
    let detail = '';
    try {
      detail = (await res!.json())?.error?.message ?? '';
    } catch {
      try { detail = await res!.text(); } catch { /* ignore */ }
    }
    return json({ error: 'upstream', status: res?.status ?? 0, detail }, res?.status ?? 502, CORS);
  }

  // Pipe Anthropic's SSE straight through to the browser.
  return new Response(res.body, {
    headers: {
      ...CORS,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      'connection': 'keep-alive',
    },
  });
});
