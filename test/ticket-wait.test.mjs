import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { executeTool } from '../src/mcp-core.mjs';
import { gate, seatLab, until } from './helpers/seat-lab.mjs';

async function room(t, options = {}) {
  const h = await seatLab(['lead', 'a', 'b'], { channels: ['private'], ...options });
  if (t) t.after(() => h.close());
  const auth = { boundAgent: 'lead', tokenId: h.db.createParticipantToken({ agent_id: 'lead' }).record.id };
  const call = (name, args, signal, scope = auth) => executeTool(h.hub.runtime, name, args, '', signal, scope);
  const post = (extra = {}, scope) => call('hub_post', { body: 'review', to: ['b'], tickets: true, revision: 'r1', ...extra }, null, scope);
  const read = (ticket, extra = {}, signal, scope) => call('hub_overview', {
    execution_channel: ticket.channel, execution_ticket: ticket.ref, ticket_version: ticket.version, ticket_wait_ms: 2000, ...extra,
  }, signal, scope);
  return { ...h, auth, call, post, read };
}

test('one admission per target and scoped transitions without overview reads or read marks', async t => {
  const h = await room(t);
  h.runner.pause();
  const { tickets } = await h.post({ to: ['a', 'b'] });
  assert.equal(tickets.length, 2);
  const [a, b] = tickets;
  assert.notEqual(a.ref, b.ref);
  assert.equal(a.seq, b.seq);
  assert.equal(a.revision, 'r1');
  assert.equal(a.blocker, 'paused');
  assert.equal(a.next, 'resume_room');
  const before = h.db.getCursor('lead');
  h.db.readMessages = () => assert.fail('broad read');
  const waiting = h.read(b);
  h.runner.setMemoryPressurePolicy({ paused: true });
  h.runner.resume();
  const { ticket } = await waiting;
  assert.equal(ticket.ref, b.ref);
  assert.equal(ticket.blocker, 'memory_pause');
  assert.equal(ticket.next, 'memory_recovers');
  assert.notEqual(ticket.version, b.version);
  const stopped = h.read(ticket);
  h.runner.stopAll();
  const result = await stopped;
  assert.equal(result.ticket.next, 'finished');
  assert.equal(result.ticket.start, 'never_started');
  assert.equal(h.db.getCursor('lead'), before);
  assert.equal(h.turns.length, 0);
});

test('availability is for one recipient and age follows only the sender’s visible queue', async t => {
  const h = await room(t);
  const { tickets: [ready] } = await h.post();
  assert.equal(ready.provider, 'codex');
  assert.equal(ready.available, 1);
  assert.equal(ready.next, 'dispatch');
  h.runner.pause();
  await new Promise(resolve => setTimeout(resolve, 20));
  const { tickets: [later] } = await h.post({ body: 'later' });
  assert.equal(later.own_depth, 2);
  assert.equal(later.available, 0);
  assert.ok(later.oldest_ms > later.wait_ms);
  const same = await h.read(later, { ticket_wait_ms: 20 });
  assert.equal(same.timeout, true);
  assert.ok(same.ticket.oldest_ms > later.oldest_ms);
  await h.runner.cancelRun(h.runner.agents.get('b').queue[0].run.id);
  const { ticket } = await h.read(later);
  assert.equal(ticket.own_depth, 1);
  assert.equal(ticket.oldest_ms, ticket.wait_ms);
  h.runner.resume();
  await h.idle();
  const done = (await h.read(ticket)).ticket;
  assert.equal(done.available, null);
  assert.equal(done.oldest_ms, null);
});

test('private holder release wakes just the ticket, preserving the ref through completion', async t => {
  const g = gate();
  const h = await room(t, { brain: async ({ id }) => { if (id === 'a') await g.wait; return { text: 'ok' }; } });
  h.say('a', 'secret', { channel: 'private' });
  await until(() => h.live().includes('a'));
  const { tickets: [b] } = await h.post();
  assert.equal(b.blocker, 'provider_capacity');
  assert.equal(b.next, 'login_frees');
  assert.equal(b.available, 0);
  assert.equal(b.own_depth, 1);
  assert.doesNotMatch(JSON.stringify(b), /private|secret|run_|"a"/);
  const pending = h.read(b);
  g.open();
  const change = await pending;
  assert.equal(change.ticket.ref, b.ref);
  assert.notEqual(change.ticket.blocker, 'provider_capacity');
  assert.equal(change.timeout, false);
  await h.idle();
  assert.equal((await h.read(b)).ticket.state, 'completed');
  assert.deepEqual(h.turns.map(x => x.id), ['a', 'b']);
});

test('managed caller does not sleep behind its own slot, and stale proof fails', async t => {
  const g = gate();
  const h = await room(t, { brain: async () => { await g.wait; return { text: 'ok' }; } });
  h.say('lead');
  await until(() => h.live().includes('lead'));
  const { current, config } = h.runner.agents.get('lead');
  const auth = { boundAgent: 'lead', managedProof: { uid: config.uid, run: current.run_id, parent: current.msg.seq } };
  const { tickets: [b] } = await h.post({}, auth);
  assert.equal(b.blocker, 'your_turn');
  assert.equal((await h.read(b, {}, null, auth)).ticket.snapshot_only, true);
  assert.equal((await h.read(b)).ticket.snapshot_only, true);
  g.open();
  await h.idle();
  assert.deepEqual(await h.read(b, {}, null, auth), { refresh: true });
});

test('a blocked worker does not prevent ordinary or compact waits for a human', async t => {
  const g = gate();
  const h = await room(t, { brain: async () => { await g.wait; return { text: 'ok' }; } });
  try {
    h.say('lead');
    await until(() => h.live().includes('lead'));
    const { current, config } = h.runner.agents.get('lead');
    const auth = { boundAgent: 'lead', managedProof: { uid: config.uid, run: current.run_id, parent: current.msg.seq } };
    const { tickets: [b] } = await h.post({}, auth);
    assert.equal(b.blocker, 'your_turn');
    const wait = compact => h.call('hub_wait', { channel: 'general', since_seq: b.seq, compact, timeout_seconds: 2 }, null, auth);
    const pending = [wait(false), wait(true)];
    await new Promise(resolve => setImmediate(resolve));
    const { message } = h.say('lead', 'owner clarification');
    for (const result of await Promise.all([...pending, wait(false), wait(true)])) {
      assert.deepEqual(result.messages.map(m => m.seq), [message.seq]);
    }
    assert.deepEqual(h.live(), ['lead']);
  } finally { g.open(); }
  await h.idle();
});

test('RPC keeps the narrow payload, ordinary posts unchanged, unbound and wrong rooms denied', async t => {
  const h = await room(t);
  h.runner.pause();
  const { token } = h.db.createParticipantToken({ agent_id: 'lead' });
  const rpc = async (name, args) => {
    const response = await fetch(`${h.url}/mcp`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).result.structuredContent;
  };
  assert.equal((await rpc('hub_post', { to: ['a'], body: 'normal' })).tickets, undefined);
  const { tickets: [b] } = await rpc('hub_post', { to: ['b'], body: 'new', tickets: true });
  const value = await rpc('hub_overview', { execution_ticket: b.ref, execution_channel: b.channel });
  assert.deepEqual(Object.keys(value), ['ticket']);
  assert.equal(value.ticket.ref, b.ref);
  for (const scope of [{}, { boundAgent: 'a', tokenId: h.db.createParticipantToken({ agent_id: 'a' }).record.id }]) {
    assert.deepEqual(await h.read(b, {}, null, scope), { refresh: true });
  }
  assert.deepEqual(await h.read(b, { execution_channel: 'private' }), { refresh: true });
  assert.deepEqual(await h.read(b, { execution_ticket: b.ref.replace('.b.', '.a.') }), { refresh: true });
  await assert.rejects(h.read(b, { execution_ticket: '' }), /execution_ticket/);
  await assert.rejects(h.read(b, { ticket_wait_ms: 30001 }), /execution_ticket/);
});

for (const cause of ['sender', 'recipient', 'edit', 'queue', 'revision', 'blind', 'replacement', 'recipient replacement', 'successor', 'revoked']) {
  test(`recheck after wake or timeout rejects ${cause}`, async t => {
    const h = await room(t);
    h.runner.pause();
    const { tickets: [b] } = await h.post();
    const pending = h.read(b, { ticket_wait_ms: cause === 'revoked' ? 10 : 2000 });
    const run = h.runner.agents.get('b').queue[0].run;
    if (cause === 'sender' || cause === 'recipient') h.db.setChannelMember('general', cause === 'sender' ? 'lead' : 'b', 'kick');
    if (cause === 'edit') h.db.editMessage(b.seq, { body: 'different' });
    if (cause === 'queue') h.runner.updateQueuedTurn('b', run.id, { text: 'changed' });
    if (cause === 'revision' || cause === 'blind') h.db.db.prepare('UPDATE messages SET meta_json=json_set(meta_json,?,?) WHERE seq=?')
      .run(cause === 'revision' ? '$.revision' : '$.blind_round_id', 'new', b.seq);
    if (cause === 'replacement') h.db.upsertAgent({ id: 'lead', metadata: { instance_uid: 'new' } });
    if (cause === 'recipient replacement') {
      h.runner.deleteAgent('b');
      h.runner.createAgent({ id: 'b', reclaim: true, provider: 'codex', model: 'gpt-5.4', hubTools: false });
    }
    if (cause === 'successor') h.runner.store.updateRun(run.id, { block_code: 'owner_retry' });
    if (cause === 'revoked') h.db.revokeParticipantToken(h.auth.tokenId);
    else h.hub.runtime.broadcastEvent('agents_updated', {});
    assert.deepEqual(await pending, { refresh: true });
  });
}

test('deadline, disconnect and shutdown settle once and release abort listeners', async () => {
  const h = await room();
  h.runner.pause();
  const { tickets: [b] } = await h.post();
  const ac = new AbortController();
  const timed = await h.read(b, { ticket_wait_ms: 10 }, ac.signal);
  assert.equal(timed.timeout, true);
  assert.equal(timed.ticket.version, b.version);
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
  const aborted = h.read(b, {}, ac.signal);
  h.runner.resume();
  ac.abort();
  assert.deepEqual(await aborted, { aborted: true });
  assert.deepEqual(await h.read(b, {}, ac.signal), { aborted: true });
  h.runner.pause();
  const closing = h.read(b);
  await h.close();
  assert.deepEqual(await closing, { closed: true });
});

test('final read after a deadline observes a concurrent change and rechecks membership', async t => {
  const h = await room(t);
  h.runner.pause();
  const { tickets: [b] } = await h.post();
  h.hub.runtime.waitForTicket = async () => {
    h.runner.setMemoryPressurePolicy({ paused: true });
    h.runner.resume();
    return { timeout: true };
  };
  const { ticket, timeout } = await h.read(b);
  assert.equal(timeout, false);
  assert.equal(ticket.blocker, 'memory_pause');
  h.hub.runtime.waitForTicket = async () => {
    h.db.setChannelMember('general', 'lead', 'kick');
    return {};
  };
  assert.deepEqual(await h.read(ticket), { refresh: true });
});

test('multiple subscribers get the same ticket, a stopped run stays separate from another queue entry', async t => {
  const h = await room(t);
  h.runner.pause();
  const { tickets: [first] } = await h.post();
  const listeners = [h.read(first), h.read(first)];
  const { tickets: [second] } = await h.post({ body: 'second' });
  for (const { ticket } of await Promise.all(listeners)) {
    assert.equal(ticket.own_depth, 2);
    assert.equal(ticket.ref, first.ref);
  }
  const change = h.read(second);
  await h.runner.cancelRun(h.runner.agents.get('b').queue[0].run.id);
  const { ticket } = await change;
  assert.equal(ticket.own_depth, 1);
  assert.equal(ticket.ref, second.ref);
  assert.equal(ticket.blocker, 'paused');
  assert.equal((await h.read(first)).ticket.next, 'finished');
});

test('quiet, refused, unscoped and blind posts have no tickets', async t => {
  const h = await room(t);
  h.runner.pause();
  assert.deepEqual((await h.post({ wake: false })).tickets, []);
  assert.deepEqual((await h.post({ from: 'lead' }, {})).tickets, []);
  assert.deepEqual((await h.post({ blind_compare: true, to: ['a', 'b'] })).tickets, []);
  h.runner.updateAgent('b', { enabled: false });
  const refused = await h.post();
  assert.equal(refused.delivery.execution[0].status, 'blocked');
  assert.deepEqual(refused.tickets, []);
});

test('a different room with the same sequence and handles cannot use the ref', async t => {
  const h = await room(t), other = await room(t);
  h.runner.pause();
  other.runner.pause();
  const { tickets: [one] } = await h.post();
  const { tickets: [two] } = await other.post();
  assert.equal(one.seq, two.seq);
  assert.notEqual(one.ref, two.ref);
  assert.deepEqual(await other.read(one), { refresh: true });
  const pending = h.read(one, { ticket_wait_ms: 40 });
  h.say('b', 'private assignment', { channel: 'private' });
  const result = await pending;
  assert.equal(result.timeout, true);
  assert.equal(result.ticket.own_depth, 1);
  assert.equal(result.ticket.version, one.version);
});
