// Coach request wiring — pure, import-free (runs under plain Node for tests).
// Builds the Messages API body: model, history window, prompt-cache breakpoints.

export const COACH_MODEL = 'claude-haiku-5-5';
export const COACH_MAX_TOKENS = 16000;   // adaptive thinking counts toward this

const EPHEMERAL = { type: 'ephemeral' };

// History window. The API needs the first message to be 'user', no empty
// content, and alternating roles. The old version sliced AFTER merging, so a
// long chat could start on an assistant turn → 400 on every later message.
// Older turns are also clipped so a long chat doesn't resend whole splits.
export function sanitizeMessages(msgs, { maxTurns = 16, keepFull = 6, oldCap = 1200 } = {}) {
  const out = [];
  for (const m of (msgs || [])) {
    if (m?.role !== 'user' && m?.role !== 'assistant') continue;
    const content = String(m?.content ?? '').trim();
    if (!content) continue;
    if (!out.length && m.role !== 'user') continue;
    if (out.length && out[out.length - 1].role === m.role) out[out.length - 1].content += '\n\n' + content;
    else out.push({ role: m.role, content });
  }
  let tail = out.slice(-maxTurns);
  while (tail.length && tail[0].role !== 'user') tail = tail.slice(1);
  const fullFrom = tail.length - keepFull;
  return tail.map((m, i) => (i < fullFrom && m.content.length > oldCap)
    ? { role: m.role, content: m.content.slice(0, oldCap) + ' …[trimmed]' }
    : m);
}

// System prompt → text blocks, each a cache breakpoint (max 2 used here; the
// API allows 4). Order: stable instructions + library first, lifter data after.
export function toSystemBlocks(system) {
  const parts = (Array.isArray(system) ? system : [system])
    .map(p => (typeof p === 'string' ? p : p?.text || ''))
    .filter(Boolean);
  return parts.map((text, i) => (i < 2
    ? { type: 'text', text, cache_control: EPHEMERAL }
    : { type: 'text', text }));
}

// Mark the final message so the whole prior conversation is read from cache on
// the next turn (third breakpoint). `extra` is appended un-persisted text.
export function withHistoryCache(messages, extra = '') {
  if (!messages.length) return messages;
  const last = messages[messages.length - 1];
  const text = extra ? `${last.content}\n\n${extra}` : last.content;
  return [...messages.slice(0, -1),
    { role: last.role, content: [{ type: 'text', text, cache_control: EPHEMERAL }] }];
}

// forceTool: false | '1' | true (→ draft_workout) | a tool name. Forced
// tool_choice isn't compatible with thinking, so steer from the message instead.
export function forcedToolName(forceTool) {
  if (!forceTool) return null;
  return (typeof forceTool === 'string' && forceTool !== '1') ? forceTool : 'draft_workout';
}

export function buildCoachBody({ apiMessages, system, tools = [], forceTool = false }) {
  const messages = sanitizeMessages(apiMessages);
  if (!messages.length) return null;
  const name = tools.length ? forcedToolName(forceTool) : null;
  const body = {
    model: COACH_MODEL,
    max_tokens: COACH_MAX_TOKENS,
    system: toSystemBlocks(system),
    messages: withHistoryCache(messages, name ? `(Use the ${name} tool for this.)` : ''),
    stream: true,
  };
  if (tools.length) {
    body.tools = tools;
    // One tool per reply: the app renders one card, and drafts already add any
    // new exercises to the library themselves.
    body.tool_choice = { type: 'auto', disable_parallel_tool_use: true };
  }
  return body;
}
