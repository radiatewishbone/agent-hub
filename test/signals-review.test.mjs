import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { startOf } from '../src/runners/execution.mjs';
import { gate, seatLab, until } from './helpers/seat-lab.mjs';

// Found by an independent review of the wake-up, receipt and record changes.
const room = async (t, ids, options) => { const h = await seatLab(ids, options); t.after(() => h.close()); return h; };
const holding = (...ids) => { const g = gate(); return { g, brain: async (turn) => { if (ids.includes(turn.id)) await g.wait; return { text: 'ok' }; } }; };
const running = (h, id) => until(() => h.live().includes(id), `@${id}`, 3000);
const transcript = async (h, query = '') => {
  const cookie = (await fetch(`${h.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: h.token }) })).headers.get('set-cookie').split(';')[0];
  return (await fetch(`${h.url}/api/transcript?channel=general&format=json${query}`, { headers: { cookie } })).json();
};

test('a finished run with no timings is unknown; only a refused or cancelled one never started', () => {
  assert.equal(startOf({ status: 'done', ended_at: 'x' }), 'unknown');
  assert.equal(startOf({ status: 'error', ended_at: 'x' }), 'unknown');
  for (const status of ['not_started', 'cancelled']) assert.equal(startOf({ status, ended_at: 'x' }), 'never_started');
  assert.equal(startOf({ status: 'queued' }), 'waiting');
});

test('changing a waiting agent’s provider lets it start at once', async (t) => {
  const { g, brain } = holding('a');
  const h = await room(t, ['a', 'b'], { brain });
  h.say('a'); await running(h, 'a'); h.say('b'); await sleep(200);
  h.runner.updateAgent('b', { provider: 'claude', model: 'sonnet' });
  await until(() => h.turns.some((x) => x.id === 'b'), '@b', 2500);
  assert.deepEqual(h.live(), ['a'].filter((x) => h.live().includes(x)));
  g.open(); await h.idle();
});

test('the sender’s own turn is named even when another limit is reached first', async (t) => {
  const { g, brain } = holding('lead', 'c');
  const h = await room(t, ['lead', 'w', ['c', 'claude'], ['d', 'claude']], { brain });
  h.runner.setMemoryPressurePolicy({ concurrencyCap: 2 });
  h.say('lead'); h.say('c'); await running(h, 'lead'); await running(h, 'c');
  const post = h.as('lead', 'w');
  assert.equal(post.delivery.execution[0].waiting_on, 'your_turn');
  assert.match(post.warnings[0], /ask an agent that does not share your login/);
  assert.equal(h.as('lead', 'd').delivery.execution[0].waiting_on, 'memory_capacity', '@c finishing would be enough');
  g.open(); await h.idle();
});

test('when memory allows one turn, the warning does not suggest another agent', async (t) => {
  const { g, brain } = holding('lead');
  const h = await room(t, ['lead', 'w', ['d', 'claude']], { brain });
  h.runner.setMemoryPressurePolicy({ concurrencyCap: 1 });
  h.say('lead'); await running(h, 'lead');
  for (const to of ['w', 'd']) { const post = h.as('lead', to); assert.equal(post.delivery.execution[0].waiting_on, 'your_turn'); assert.doesNotMatch(post.warnings[0], /ask an agent/); }
  g.open(); await h.idle();
});

test('a request put at the front of the queue is not reported as behind it', async (t) => {
  const h = await room(t, [['a', 'claude']]);
  h.runner.pause(); h.say('a', 'first'); h.runner.paused = false; // still queued, nothing in the way
  const post = h.say('a', 'urgent', { meta: { priority: 'front' } });
  assert.deepEqual([post.delivery.execution[0].start, post.delivery.execution[0].waiting_on], ['unconfirmed', null]);
  h.runner.resume(); await h.idle();
});

test('a restart leaves an end time; a request the provider never took is not called sent; hidden replies stay hidden', async (t) => {
  const { g, brain } = holding('a');
  const h = await seatLab(['a', 'b'], { brain });
  h.say('a'); await running(h, 'a'); h.say('b'); await sleep(40);
  await h.close({ keep: true }); g.open();
  const again = await seatLab([], { dir: h.root }); t.after(() => again.close());
  const b = (await transcript(again)).runs.find((r) => r.agent === 'b');
  assert.ok(b.completed_at); assert.equal(b.waits.at(-1).to, b.completed_at);
  again.say('b'); await again.idle();
  const quiet = await transcript(again, '&replies=0');
  assert.ok(quiet.runs.length && quiet.runs.every((r) => !('reply_seq' in r) && !('trigger_seq' in r)));
  again.runner.agents.get('b').sessionsByChannel.get('general').session.sendTurn = () => { throw new Error('pipe closed'); };
  again.say('b'); await again.idle();
  const failed = (await transcript(again)).runs.at(-1);
  assert.deepEqual([failed.outcome, failed.dispatched_at, failed.start], ['error', null, 'unknown']);
});
