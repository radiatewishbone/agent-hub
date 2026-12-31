import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { gate, seatLab, until } from './helpers/seat-lab.mjs';
import { noteWait, startOf } from '../src/runners/execution.mjs';

const room = async (t, ids, options) => { const h = await seatLab(ids, options); t.after(() => h.close()); return h; };
const login = async (h) => ({ cookie: (await fetch(`${h.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: h.hub.token ?? h.token }) })).headers.get('set-cookie')?.split(';')[0] });
const transcript = async (h, query = '', headers = null) => {
  const res = await fetch(`${h.url}/api/transcript?channel=general&format=json${query}`, { headers: headers || await login(h) });
  assert.equal(res.status, 200);
  return res.json();
};
const ms = (iso) => Date.parse(iso);
/** Claims made by the export must match what the provider saw, give or take scheduling jitter. */
const near = (a, b, what, slack = 120) => assert.ok(Math.abs(ms(a) - b) <= slack, `${what}: ${a} against ${new Date(b).toISOString()}`);

test('an export rebuilds who waited, for whom and how long, as the fake provider saw it', async (t) => {
  let h;
  h = await room(t, ['lead', 'a', 'b', ['r', 'claude'], 'away'], {
    channels: ['side'],
    brain: async ({ id, ask }) => {
      if (id === 'lead') { h.as('lead', ['a', 'b', 'r']); await sleep(250); }
      if (id === 'a') { h.say('away', 'secret plan', { channel: 'side' }); await sleep(120); }
      if (id === 'r') await ask('echo private-command');
      await sleep(60);
      return { text: `${id} done` };
    },
  });
  h.say('lead');
  const approval = await until(() => h.runner.store.listApprovals({ status: 'pending' })[0], 'the approval');
  await sleep(100); h.runner.decideApproval(approval.id, { decision: 'deny' });
  await h.idle();
  const out = await transcript(h);
  assert.deepEqual(out.run_coverage, { exported: 4, replies_without_run: 0, omitted: 0 });
  const by = Object.fromEntries(out.runs.map((r) => [r.agent, r]));
  const seen = Object.fromEntries(h.turns.map((x) => [x.id, x]));
  for (const r of out.runs) {
    assert.equal(r.outcome, 'done'); assert.equal(r.start, 'observed');
    near(r.dispatched_at, seen[r.agent].start, `@${r.agent} sent`, 40);
    near(r.completed_at, seen[r.agent].end, `@${r.agent} ended`, 400);
    // The waits cover the whole time in the queue, with no gap.
    assert.equal(r.waits[0].from, r.queued_at);
    assert.equal(r.waits.at(-1).to, r.eligible_at);
    r.waits.slice(1).forEach((w, i) => assert.equal(w.from, r.waits[i].to));
  }
  const held = (who, by) => who.waits.find((w) => w.reason === 'provider_capacity' && (by ? w.holder?.run === by.run : w.holder?.outside));
  for (const who of [by.a, by.b]) {
    const w = held(who, by.lead);
    assert.ok(w, `@${who.agent} waited for the lead`);
    near(w.to, seen.lead.end, 'the lead let go');
  }
  const second = held(by.b, by.a);
  assert.ok(second, '@b then waited for @a'); near(second.to, seen.a.end, '@a let go');
  assert.ok(!by.r.waits.some((w) => w.reason === 'provider_capacity'), 'another provider never waited for the seat');
  assert.equal(by.r.approvals.length, 1); assert.ok(by.r.approvals[0].decided_at);
  assert.doesNotMatch(JSON.stringify(out.runs), /side|away|run_|secret plan|private-command|session/);
  // The other side of it: the run in #side waited for turns here, and this file must not say so by name.
  const side = await (await fetch(`${h.url}/api/transcript?channel=side&format=json`, { headers: await login(h) })).json();
  assert.ok(side.runs[0].waits.some((w) => w.holder?.outside === 'other_room'));
  assert.doesNotMatch(JSON.stringify(side.runs), /lead|general/);
});

test('refused, cancelled and never-started work is there with its outcome', async (t) => {
  const g = gate();
  const h = await room(t, ['a', 'b', ['off', 'claude', { enabled: false }]], { brain: async ({ id }) => { if (id === 'a') await g.wait; return { text: 'ok' }; } });
  h.say('a'); await until(() => h.live().length, '@a');
  h.say('b'); h.say('off'); await sleep(40);
  h.runner.interrupt('b');
  g.open(); await h.idle();
  const by = Object.fromEntries((await transcript(h)).runs.map((r) => [r.agent, r]));
  assert.deepEqual([by.b.outcome, by.b.start, by.b.dispatched_at], ['cancelled', 'never_started', null]);
  assert.equal(by.b.waits.find(w => w.reason === 'provider_capacity')?.holder?.run, by.a.run); assert.equal(by.b.waits.at(-1).to, by.b.completed_at);
  assert.deepEqual([by.off.outcome, by.off.reason, by.off.queued_at, by.off.waits], ['not_started', 'runner_disabled', null, null]);
});

test('old rows, missing columns and pruned runs read as unknown, never as zero', async (t) => {
  const h = await room(t, [['a', 'claude']]);
  h.say('a'); await h.idle(); h.say('a'); await h.idle();
  const [first, second] = h.runs('a');
  h.db.db.prepare('UPDATE runner_runs SET dispatched_at=NULL, first_response_at=NULL, waits_json=NULL WHERE id=?').run(first.id);
  let out = await transcript(h);
  assert.deepEqual([out.runs[0].start, out.runs[0].waits, out.runs[0].dispatched_at], ['unknown', null, null]);
  h.db.db.prepare('DELETE FROM runner_runs WHERE id=?').run(second.id);
  out = await transcript(h);
  assert.deepEqual(out.run_coverage, { exported: 1, replies_without_run: 1, omitted: 0 });
  h.db.db.exec('ALTER TABLE runner_runs DROP COLUMN waits_json; ALTER TABLE runner_runs DROP COLUMN dispatched_at');
  assert.equal((await transcript(h)).runs[0].waits, null);
});

test('options, aliases, deleted requests and scoped tokens', async (t) => {
  const h = await room(t, ['a', ['b', 'claude']]);
  const { message } = h.say('a'); h.say('b'); await h.idle();
  assert.equal((await transcript(h, '&runs=0')).runs, undefined);
  assert.equal((await transcript(h, '&timestamps=0')).runs, undefined);
  const hidden = await transcript(h, '&anonymise=1');
  assert.ok(hidden.runs.every((r) => /^participant-\d+$/.test(r.agent)));
  const named = new Map(hidden.messages.map((m) => [m.seq, m.sender]));
  for (const r of hidden.runs) assert.equal(named.get(r.reply_seq), r.agent, 'the same alias as in the messages');
  h.db.deleteMessage(message.seq);
  const after = await transcript(h);
  assert.deepEqual(after.runs.map((r) => r.agent), ['b']); assert.equal(after.run_coverage.omitted, 1);
  const { token } = h.db.createParticipantToken({ agent_id: 'b' });
  const scoped = await transcript(h, '', { authorization: `Bearer ${token}` });
  assert.equal(scoped.run_coverage.omitted, undefined, 'a scoped reader is not told what it cannot see');
  assert.deepEqual(scoped.runs.map((r) => r.agent), ['b']);
  assert.ok(scoped.runs.every((r) => !('approvals' in r)));
});

test('a long wait stays bounded and survives a restart', async (t) => {
  let waits = [];
  for (let i = 0; i < 200; i++) waits = noteWait(waits, { reason: 'provider_capacity', run: `r${i}` }, `t${i}`) || waits;
  assert.equal(waits.length, 32); assert.equal(waits.at(-1).reason, 'more_changes');
  assert.equal(noteWait([{ reason: 'paused', from: 't' }], { reason: 'paused' }, 'u'), null);
  assert.equal(startOf({ execution_at: 'x' }), 'preparing');
  const g = gate();
  const h = await seatLab(['a', 'b'], { brain: async ({ id }) => { if (id === 'a') await g.wait; return { text: 'ok' }; } });
  h.say('a'); await until(() => h.live().length, '@a'); h.say('b'); await sleep(40);
  await h.close({ keep: true }); g.open();
  const again = await seatLab([], { dir: h.root }); t.after(() => again.close());
  const b = again.runs('b')[0];
  assert.equal(b.status, 'not_started'); assert.equal(b.waits.at(-1).reason, 'provider_capacity');
  assert.equal(again.turns.length, 0, 'nothing restarts by itself');
  assert.ok(fs.existsSync(h.root));
});

test('admission is durable before the sample, including synchronous cancellation', async t => {
  const h = await room(t, ['a']); h.runner.pause();
  h.say('a');
  const [r] = h.runs('a');
  h.runner.interrupt('a');
  assert.deepEqual(r.waits, [{ reason: 'unobserved', from: r.queued_at }]);
  const [out] = (await transcript(h)).runs;
  assert.equal(out.outcome, 'cancelled');
  assert.deepEqual(out.waits, [{ reason: 'unobserved', from: r.queued_at, to: out.completed_at }]);
});

test('a wait batch is atomic inside a caller transaction', async t => {
  const h = await room(t, ['a']);
  h.runner.pause();
  h.say('a', 'first');
  h.say('a', 'second');
  const [a, b] = h.runs(), { store } = h.runner;
  const db = h.db.db;
  db.exec(`CREATE TEMP TRIGGER reject_wait BEFORE UPDATE OF waits_json ON runner_runs
    WHEN NEW.waits_json='reject' BEGIN SELECT RAISE(ABORT, 'wait failed'); END`);
  db.exec('BEGIN');
  try {
    store.saveWaits([[a.id, '[]'], [b.id, '[]']]);
    assert.throws(() => store.saveWaits([[a.id, '[{}]'], [b.id, 'reject']]), /wait failed/);
    assert.deepEqual(h.runs().map(r => r.waits), [[], []]);
  } finally {
    db.exec('ROLLBACK');
  }
  assert.deepEqual(h.runs().map(r => r.waits), [a.waits, b.waits]);
});

test('burst keeps one batched observation, separate from admission, across restart and pruning', async t => {
  const h = await seatLab(['a', 'b']);
  let again;
  t.after(async () => { if (again) await again.close(); else fs.rmSync(h.root, { recursive: true, force: true }); });
  try {
    h.runner.pause();
    const store = h.runner.store, save = store.saveWaits.bind(store), batches = [];
    store.saveWaits = rows => { batches.push(rows.length); save(rows); };
    for (let i = 0; i < 12; i++) h.say(i % 2 ? 'b' : 'a', String(i));
    // Force separation even on fast hosts; no opportunity to observe a holder yet.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
    const earliest = Date.now();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(batches, [12]);
    for (const row of h.runs()) {
      assert.deepEqual(row.waits[0], { from: row.queued_at, reason: 'unobserved' });
      assert.equal(row.waits[1].reason, 'paused'); assert.ok(ms(row.waits[1].from) >= earliest);
    }
    h.db.db.prepare('DELETE FROM runner_runs WHERE id=?').run(h.runs()[0].id);
  } finally { await h.close({ keep: true }); }
  again = await seatLab([], { dir: h.root });
  const { runs } = await transcript(again);
  assert.equal(runs.length, 11); assert.equal(again.turns.length, 0);
  for (const r of runs) {
    assert.equal(r.waits[0].from, r.queued_at); assert.equal(r.waits[0].to, r.waits[1].from);
    assert.equal(r.waits[1].to, r.completed_at); assert.ok(ms(r.completed_at) >= ms(r.waits[1].from));
  }
});

test('bounded histories stay closed while younger requests still observe capacity', async t => {
  const g = gate();
  const h = await room(t, ['worker', 'peer'], { brain: async ({ id }) => {
    if (id === 'peer') await g.wait;
    return { text: 'ok' };
  } });
  h.say('peer');
  await until(() => h.live().includes('peer'));
  h.say('worker', 'cancel');
  h.say('worker', 'keep');
  const history = i => h.runs('worker')[i].waits;
  for (let i = 0; i < 34; i++) {
    if (i % 2) h.runner.resume(); else h.runner.pause();
    await new Promise(resolve => setImmediate(resolve));
  }
  const sealed = history(1);
  assert.equal(sealed.length, 32);
  assert.equal(sealed.at(-1).reason, 'more_changes');
  h.say('worker', 'fresh');
  await Promise.resolve();
  assert.equal(history(2).at(-1).reason, 'provider_capacity');
  h.runner.setMemoryPressurePolicy({ concurrencyCap: 1 });
  await Promise.resolve();
  assert.equal(history(2).at(-1).reason, 'memory_capacity');
  assert.ok(await h.runner.cancelRun(h.runs('worker')[0].id));
  g.open();
  await h.idle();
  assert.deepEqual(history(1), sealed);
  assert.deepEqual(h.runs('worker').map(r => r.status), ['cancelled', 'done', 'done']);
  assert.deepEqual(h.turns.map(turn => turn.id), ['peer', 'worker', 'worker']);
  assert.equal(h.overlap(), 1);
});

test('publication cannot extend an ended provider wait, but still occupies memory until finalization', async (t) => {
  for (const memory of [false, true]) {
    const finish = gate();
    const h = await room(t, ['lead', 'worker'], {
      brain: async ({ id }) => {
        if (id === 'lead') await finish.wait;
        return { text: id + ' done' };
      },
    });
    t.after(finish.open);
    if (memory) h.runner.setMemoryPressurePolicy({ concurrencyCap: 1 });
    const reason = () => {
      const row = h.db.db.prepare("SELECT waits_json FROM runner_runs WHERE agent_id='worker'").get();
      return JSON.parse(row?.waits_json || '[]').at(-1)?.reason;
    };
    let publishing;
    const post = h.hub.runtime.postAndBroadcast;
    h.hub.runtime.postAndBroadcast = (message) => {
      if (message.sender === 'lead') publishing = reason();
      return post(message);
    };
    h.say('lead');
    await until(() => h.live().includes('lead'));
    h.say('worker');
    await until(() => reason() === (memory ? 'memory_capacity' : 'provider_capacity'));
    finish.open();
    await h.idle();
    assert.equal(publishing, memory ? 'memory_capacity' : 'none_known');
    assert.equal(h.overlap(), 1);
  }
});
