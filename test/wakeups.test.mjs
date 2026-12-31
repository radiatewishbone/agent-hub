import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gate, seatLab, until } from './helpers/seat-lab.mjs';

// Every test leaves the room silent after the event under test: no message, edit or resume. Before the fix the waiting
// agent sat in the queue until something unrelated happened to look at it.
const started = (h, id) => until(() => h.turns.some((t) => t.id === id), `@${id} to start`, 2500);
/** Long enough for a waiting agent's own first try to have been turned away, and for a wrong early start to show. */
const settle = () => sleep(250);
const room = async (t, ids, options) => { const h = await seatLab(ids, options); t.after(() => h.close()); return h; };
const random = (a) => () => { a = (a + 0x6d2b79f5) >>> 0; let x = Math.imul(a ^ (a >>> 15), a | 1); x ^= x + Math.imul(x ^ (x >>> 7), x | 61); return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32; };
const hold = (id, g) => async (turn) => { if (turn.id === id && turn.n === 1) await g.wait; return { text: 'ok' }; };

test('deleting the running agent wakes the next one, but not until the old process has gone', async (t) => {
  const h = await room(t, ['a', 'b', 'c'], { brain: hold('a', gate()), stopMs: 500 });
  h.say('a'); await started(h, 'a');
  h.say('b'); await settle();
  h.runner.deleteAgent('a');
  h.say('c'); // unrelated traffic must not slip in while the old turn is still open
  await settle();
  assert.deepEqual(h.live('codex'), ['a'], 'the login is still in use');
  await started(h, 'b'); await h.idle();
  const [a, b] = h.turns;
  assert.ok(b.start >= a.end, 'started after the old turn really ended');
  assert.equal(h.overlap(), 1);
  assert.deepEqual(h.turns.map((x) => x.id), ['a', 'b', 'c']);
});

test('removing an agent from the room while it prepares wakes the next one', async (t) => {
  const g = gate(); let preparing = false;
  const h = await room(t, ['a', 'b']);
  h.runner.onBeforeTurn = async ({ agentId }) => { if (agentId === 'a') { preparing = true; await g.wait; } };
  h.say('a'); await until(() => preparing, 'preparation');
  h.say('b'); await settle();
  h.runner.stopChannelRunsForAgent('a', 'general');
  await settle(); assert.equal(h.turns.length, 0, 'the seat is held during preparation');
  g.open();
  await started(h, 'b'); await h.idle();
  assert.deepEqual(h.turns.map((x) => x.id), ['b'], 'the removed agent never reached the provider');
});

test('cancelling, stopping, disabling or deleting during preparation wakes the next one', async (t) => {
  for (const act of ['cancelRun', 'interrupt', 'disable', 'delete']) await t.test(act, async (t) => {
    const g = gate(); let preparing = false;
    const h = await room(t, ['a', 'b']);
    h.runner.onBeforeTurn = async ({ agentId }) => { if (agentId === 'a') { preparing = true; await g.wait; } };
    h.say('a'); await until(() => preparing, 'preparation');
    h.say('b'); await settle();
    if (act === 'cancelRun') void h.runner.cancelRun(h.runs('a')[0].id);
    if (act === 'interrupt') h.runner.interrupt('a');
    if (act === 'disable') h.runner.updateAgent('a', { enabled: false });
    if (act === 'delete') h.runner.deleteAgent('a');
    await sleep(20); g.open();
    await started(h, 'b'); await h.idle();
    assert.deepEqual(h.turns.map((x) => x.id), ['b']);
  });
});

test('switching provider mid-turn neither frees the login early nor strands the queue', async (t) => {
  const g = gate();
  const h = await room(t, ['a', 'b'], { brain: hold('a', g) });
  h.say('a'); await started(h, 'a');
  h.runner.updateAgent('a', { provider: 'claude', model: 'sonnet' });
  h.say('b'); await settle();
  assert.deepEqual(h.turns.map((x) => x.id), ['a'], 'its Codex turn is still open');
  g.open();
  await started(h, 'b'); await h.idle();
  assert.equal(h.overlap(), 1);
});

test('learning that the login is an API key wakes agents held by the cautious default', async (t) => {
  const g = gate();
  const h = await room(t, ['a', 'b'], { brain: hold('a', g) });
  const script = path.join(h.root, 'login.mjs');
  fs.writeFileSync(script, "setTimeout(() => console.log('Logged in using an API key'), 250);\n");
  for (const id of ['a', 'b']) h.runner.updateAgent(id, { command: [process.execPath, script] });
  h.say('a'); await started(h, 'a'); h.say('b');
  await started(h, 'b');
  assert.equal([...h.runner.codexLogins.values()][0].kind, 'api-key');
  assert.equal(h.turns.find((x) => x.id === 'a').end, null, 'both may run on an API key');
  g.open(); await h.idle();
});

test('a memory cap gives its place back on deletion and on removal, whatever the provider', async (t) => {
  for (const act of ['delete', 'remove']) await t.test(act, async (t) => {
    const g = gate(); let preparing = false;
    const h = await room(t, [['a', 'claude'], ['b', 'claude']], { brain: act === 'delete' ? hold('a', gate()) : undefined, stopMs: 150 });
    h.runner.setMemoryPressurePolicy({ concurrencyCap: 1 });
    if (act === 'remove') h.runner.onBeforeTurn = async ({ agentId }) => { if (agentId === 'a') { preparing = true; await g.wait; } };
    h.say('a'); await until(() => preparing || h.turns.length, '@a');
    h.say('b'); await settle();
    if (act === 'delete') h.runner.deleteAgent('a'); else { h.runner.stopChannelRunsForAgent('a', 'general'); g.open(); }
    await started(h, 'b'); await h.idle();
    assert.equal(h.overlap('claude'), 1);
    if (act === 'delete') assert.ok(h.turns[1].start >= h.turns[0].end);
  });
});

test('waking respects pause, room access, other rooms and the existing order, once per request', async (t) => {
  const h = await room(t, ['a', 'b', 'c', 'd'], { brain: hold('a', gate()), stopMs: 60, channels: ['side'] });
  h.say('a'); await started(h, 'a');
  h.say('d', 'from elsewhere', { channel: 'side' }); h.say('c'); h.say('b'); h.say('b', 'again'); await settle();
  h.db.setChannelMember('general', 'c', 'kick');
  h.runner.pause();
  h.runner.deleteAgent('a');
  await sleep(300);
  assert.deepEqual(h.turns.map((x) => x.id), ['a'], 'a pause still holds everyone');
  h.runner.resume();
  await h.idle();
  // Unchanged policy: agents in creation order, and an agent with more work goes again first.
  assert.deepEqual(h.turns.map((x) => x.id), ['a', 'b', 'b', 'd']);
  assert.equal(h.overlap(), 1);
});

test('races: random deletions, removals, stops and messages never overlap, repeat or strand a request', async (t) => {
    for (const seed of [11, 12, 13, 14, 15, 16]) await t.test(`seed ${seed}`, async (t) => {
    const r = random(seed); const ids = ['a', 'b', 'c', 'd', 'e'];
    const h = await room(t, ids, { brain: async () => { await sleep(3 + r() * 12); return { text: 'ok' }; }, stopMs: 8, channels: ['side'] });
    let left = [...ids];
    for (let i = 0; i < 40; i++) {
      const id = left[Math.floor(r() * left.length)]; const x = r();
      h.runner.agents.get(id).recentRuns = [];
      if (x < 0.7) h.say(id, `n${i}`, { channel: r() < 0.5 ? 'general' : 'side' });
      else if (x < 0.8) h.runner.interrupt(id);
      else if (x < 0.95) h.runner.stopChannelRunsForAgent(id, 'general');
      else if (left.length > 2) { h.runner.deleteAgent(id); left = left.filter((y) => y !== id); }
      if (r() < 0.6) await sleep(r() * 10);
    }
    await h.idle();
    assert.equal(h.overlap(), 1);
    const sent = h.runs().filter((x) => x.status === 'done').length;
    assert.ok(sent <= h.turns.length);
    assert.equal(new Set(h.runs().map((x) => x.id)).size, h.runs().length);
  });
});

test('an agent whose stop() throws can still be deleted without taking the login with it', async (t) => {
  const h = await room(t, ['a', 'b'], { brain: hold('a', gate()) });
  h.say('a'); await started(h, 'a'); h.say('b'); await settle();
  h.runner.agents.get('a').session.stop = () => { throw new Error('already gone'); };
  h.runner.deleteAgent('a');
  await started(h, 'b');
  assert.equal(h.runner.stopping.size, 0);
});

test('a message that was deleted while it waited is not sent, and the next one is', async (t) => {
  const g = gate();
  const h = await room(t, [['a', 'claude']], { brain: hold('a', g) });
  h.say('a', 'first'); await started(h, 'a');
  const { message } = h.say('a', 'second, with a mistake');
  h.say('a', 'third');
  h.db.deleteMessage(message.seq);
  g.open(); await h.idle();
  assert.deepEqual(h.turns.map((x) => /first|second|third/.exec(x.text.split('New message for you:')[1])[0]), ['first', 'third']);
  const run = h.runs('a').find((r) => r.trigger_seq === message.seq);
  assert.deepEqual([run.status, run.error], ['not_started', 'Its message was deleted before this run started']);
  assert.throws(() => h.runner.retryRun(run.id), /gone/);
});

test('a retry sends what a person made of the message in the queue, and is refused while the queue is full', async (t) => {
  const g = gate();
  const h = await room(t, [['a', 'claude']], { brain: async ({ n }) => { if (n === 1) await g.wait; return n === 2 ? { ok: false, error: 'connection reset' } : { text: 'ok' }; } });
  h.say('a', 'first'); await started(h, 'a');
  const { message } = h.say('a', 'delete the old files');
  const [waiting] = h.runner.listQueue('a');
  h.runner.updateQueuedTurn('a', waiting.id, { text: 'list the old files' });
  g.open(); await h.idle();
  const failed = h.runs('a').find((r) => r.trigger_seq === message.seq);
  assert.equal(failed.status, 'error');
  const st = h.runner.agents.get('a');
  st.recentRuns = Array(8).fill(Date.now());
  assert.throws(() => h.runner.retryRun(failed.id), /too much to do/);
  assert.equal(h.runner.store.getRun(failed.id).status, 'error', 'it can still be retried');
  st.recentRuns = [];
  const { run_id: again } = h.runner.retryRun(failed.id);
  await until(() => h.turns.length === 3, 'the retry'); await h.idle();
  for (const turn of h.turns.slice(1)) {
    assert.match(turn.text, /New message for you:[^]*list the old files/);
    assert.doesNotMatch(turn.text.split('New message for you:')[1], /delete the old files/);
  }
  assert.equal(h.runner.store.editedText(again), 'list the old files', 'also for one more retry');
});
