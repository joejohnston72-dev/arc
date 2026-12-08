// Coach request wiring: history window (long-chat 400 fix), caching, model.
//   node test/unit/coach-wire.test.mjs
import { sanitizeMessages, buildCoachBody, toSystemBlocks, COACH_MODEL } from '../../workout/coachWire.js';

let pass = 0, fail = 0;
const ok = (c, m) => (c ? pass++ : (fail++, console.log(`FAIL ${m}`)));

// Long chat: 21 alternating turns. The old slice(-20) started on an assistant turn → 400.
const long = Array.from({ length: 21 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` }));
for (const n of [21, 22, 33, 40]) {
  const msgs = Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` }));
  const out = sanitizeMessages(msgs);
  ok(out[0].role === 'user', `${n}-turn chat window opens on a user turn`);
  ok(out.every((m, i) => i === 0 || m.role !== out[i - 1].role), `${n}-turn chat alternates roles`);
  ok(out.length <= 16, `${n}-turn chat is capped at 16 turns`);
}
ok(sanitizeMessages(long).at(-1).content === 'm20', 'latest message kept');

// Empties, leading assistant, same-role merge, unknown roles.
let out = sanitizeMessages([
  { role: 'assistant', content: 'hi' }, { role: 'user', content: 'a' }, { role: 'user', content: ' ' },
  { role: 'user', content: 'b' }, { role: 'system', content: 'x' }, { role: 'assistant', content: 'c' },
]);
ok(JSON.stringify(out) === JSON.stringify([{ role: 'user', content: 'a\n\nb' }, { role: 'assistant', content: 'c' }]), 'normalises roles and empties');

// Old long turns are clipped, recent ones kept whole.
const big = 'x'.repeat(5000);
out = sanitizeMessages(Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: big })));
ok(out[0].content.length < 1300 && out[0].content.endsWith('[trimmed]'), 'old long turn trimmed');
ok(out.at(-1).content.length === 5000, 'recent turn kept whole');

// Body: model, two cached system blocks, cached last message, one tool per reply.
const tools = [{ name: 'draft_workout' }, { name: 'draft_split' }];
let body = buildCoachBody({ apiMessages: long, system: ['rules', 'data'], tools });
ok(body.model === 'claude-haiku-5-5' && COACH_MODEL === body.model, 'uses Haiku 5.5');
ok(body.system.length === 2 && body.system.every(b => b.cache_control?.type === 'ephemeral'), 'both system blocks cached');
ok(body.messages.at(-1).content[0].cache_control?.type === 'ephemeral', 'history breakpoint on last message');
ok(body.tool_choice.type === 'auto' && body.tool_choice.disable_parallel_tool_use === true, 'auto, one tool per reply');
ok(!('thinking' in body) && body.stream === true, 'streams, thinking left at model default');

// forceTool steers via the message (forced tool_choice is incompatible with thinking).
body = buildCoachBody({ apiMessages: [{ role: 'user', content: 'go' }], system: 's', tools, forceTool: 'draft_split' });
ok(body.tool_choice.type === 'auto' && body.messages[0].content[0].text.includes('draft_split tool'), 'forceTool steers by message');
body = buildCoachBody({ apiMessages: [{ role: 'user', content: 'go' }], system: 's', tools, forceTool: '1' });
ok(body.messages[0].content[0].text.includes('draft_workout tool'), "forceTool '1' → draft_workout");

// No tools → no tool fields; string system → one block.
body = buildCoachBody({ apiMessages: [{ role: 'user', content: 'note' }], system: 'short', tools: [] });
ok(!body.tools && !body.tool_choice && body.system.length === 1, 'text-only call');
ok(buildCoachBody({ apiMessages: [{ role: 'assistant', content: 'x' }], system: 's' }) === null, 'no user turn → null');
ok(toSystemBlocks(['a', '', 'b', 'c']).filter(b => b.cache_control).length === 2, 'max two system breakpoints');

console.log(`coach-wire: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
