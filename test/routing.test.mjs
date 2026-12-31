import test from 'node:test';
import assert from 'node:assert/strict';
import { runnerRoom, until } from './helpers/runner-room.mjs';
import { leanResult } from '../src/mcp-lean.mjs';
import { executeTool } from '../src/mcp-core.mjs';

const tool = (r, id, name, args) => executeTool(r.hub.runtime, name, args, id, null, { boundAgent: id });
async function parity(mode) {
  const r = await runnerRoom(6, true);
  try {
    const { runner, hub } = r;
    assert.equal(hub.runtime.routing.mode, 'off');
    if (mode !== 'off') hub.runtime.routing.setMode(mode);
    const deliveries = r.dispatch().map((x) => x.delivery);
    await until(() => runner.pendingApprovals.size === 2);
    const approvals = [...runner.pendingApprovals.values()].map((a) => a.agentId).sort();
    const queue = runner.execution().waiting.map((w) => [w.trigger_seq, w.position, w.agent_id]);
    for (const id of [...runner.pendingApprovals.keys()]) runner.decideApproval(id, { decision: 'deny' });
    await until(() => runner.store.history().every((x) => x.ended_at));
    const settled = runner.store
      .history()
      .map((x) => [x.agent_id, x.trigger_seq, x.status, x.input_tokens, x.output_tokens, x.cost_usd]);
    const budget = r.ids.map((id) => hub.db.getAgentTotalSpend(id).cost_usd);
    return { deliveries, approvals, queue, settled, budget };
  } finally {
    await r.close();
  }
}
test('shadow preserves ordered admission, queue, approval, settlement and budget', async () => {
  const before = await parity('off');
  assert.deepEqual(before.approvals, ['captain', 'reviewer']);
  assert.deepEqual(await parity('shadow'), before);
});
test('waiter still sees quiet information, failure is observable, rollback keeps assignment', async (t) => {
  const r = await runnerRoom();
  t.after(r.close);
  const { runner, hub } = r,
    { routing } = hub.runtime;
  routing.setMode('shadow');
  runner.pause();
  const wait = tool(r, 'worker1', 'hub_wait', { channel: 'general', since_seq: 0, timeout_seconds: 1 });
  const post = (args) => tool(r, 'worker2', 'hub_post', { channel: 'general', body: 'Update', to: ['worker1'], ...args });
  const { message } = await post({ intent: 'information', wake: false });
  assert.equal((await wait).messages[0].seq, message.seq);
  const rows = routing.rows('general', message.seq);
  assert.equal(rows[0].actual, 'quiet');
  assert.equal(rows[0].waiter, 1);
  assert.equal(runner.store.history().length, 0);
  const { message: m } = await post({ intent: 'action' });
  assert.equal(routing.rows('general', m.seq)[0].actual, 'queued');
  const overview = (channel) => tool(r, 'worker2', 'hub_overview', { execution_channel: channel, execution_seq: m.seq });
  hub.db.ensureChannel('empty');
  assert.deepEqual((await overview('empty')).execution.routing, []);
  assert.equal((await overview('general')).execution.routing[0].intent, 'action');
  hub.db.deleteMessage(m.seq);
  assert.deepEqual((await overview('general')).execution.routing, []);
  hub.db.db.exec("CREATE TRIGGER fail_log BEFORE INSERT ON routing_log BEGIN SELECT RAISE(ABORT,'full'); END;");
  await post({ intent: 'question' });
  assert.equal(routing.summary().failures, 1);
  routing.setMode('off');
  await post({});
  assert.equal(routing.failures, 1);
  assert.equal(runner.execution().waiting.length, 3);
});

async function room(t) {
  const r = await runnerRoom();
  t.after(r.close);
  const login = await fetch(r.url + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: r.token }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const api = (path, body, owner = true) =>
    fetch(r.url + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...(owner ? { cookie } : { authorization: `Bearer ${r.token}` }) },
      body: JSON.stringify(body),
    });
  return { ...r, api, routing: r.hub.runtime.routing };
}

test('explicit revision receipts and request once, not read, cursor, replay or old handle', async (t) => {
  const { api, hub, routing, runner } = await room(t);
  assert.equal((await api('routing', { mode: 'shadow' }, false)).status, 403);
  assert.equal((await api('routing', { mode: 'shadow' })).status, 200);
  const review = { to: ['worker1'], intent: 'review', revision: 'r2', body: 'Pass with remaining checks', wake: false };
  const { message } = await (await api('messages', review)).json();
  const row = () => routing.rows('general', message.seq)[0],
    original = row();
  await tool({ hub }, 'worker1', 'hub_read', { channel: 'general' });
  assert.ok(row().read_at);
  assert.equal(row().applied_at, null);
  const act = (operation, d = original) => api('routing', { ...d, operation });
  assert.equal((await act('close')).status, 409);
  assert.equal((await act('apply', { ...original, revision: 'other' })).status, 409);
  assert.equal((await act('apply')).status, 200);
  assert.ok(row().applied_at);
  assert.equal((await act('close')).status, 200);
  assert.ok(row().closed_at);
  const exp = await (await api('transcript?channel=general&format=json')).json();
  assert.equal(exp.messages.at(-1).routing[0].applied_at, row().applied_at);
  const next = (await (await api('messages', { ...review, revision: 'r3', body: 'Rework' })).json()).message;
  assert.equal(routing.rows('general', next.seq)[0].applied_at, null);
  assert.equal((await act('apply', { ...original, seq: next.seq })).status, 409);
  hub.db.editMessage(message.seq, { body: 'No pass' });
  assert.ok(row().changed);
  assert.equal((await act('close')).status, 409);
  const target = routing.rows('general', next.seq)[0];
  const res = await Promise.all([act('request', target), act('request', target)]);
  const out = await Promise.all(res.map((x) => x.json()));
  assert.equal(out.filter((x) => x.duplicate).length, 1);
  assert.ok(hub.runtime.broadcastPostedMessage(next).duplicate);
  assert.equal(runner.store.history().length, 1);
  await until(() => runner.store.history()[0].ended_at);
  const stale = (await (await api('messages', review)).json()).message;
  const old = routing.rows('general', stale.seq)[0];
  runner.deleteAgent('worker1');
  assert.equal((await act('request', old)).status, 409);
});

test('unverified acknowledgements stay eligible and preserve requested delivery mode', async (t) => {
  const r = await room(t);
  const { runner, api, routing } = r;
  routing.setMode('shadow');
  runner.pause();
  const post = { body: 'Received.', terminal: true, intent: 'acknowledgement', to: ['worker1'] };
  for (const mode of [undefined, 'steer', 'queue']) {
    const body = { ...post, delivery_mode: mode };
    for (const result of [await (await api('messages', body)).json(), await tool(r, 'worker2', 'hub_post', body)]) {
      assert.equal(result.message.delivery_mode, mode || 'steer');
      assert.equal(routing.rows('general', result.message.seq)[0].actual, 'queued');
    }
  }
  assert.deepEqual(
    runner.listQueue('worker1').map((x) => x.trigger_seq),
    [1, 2, 3, 4, 5, 6],
  );
});

test('authoritative final replaces long progress for routing and history; ambiguous phases stay intact', async (t) => {
  const r = await room(t);
  async function turn(text) {
    const { message } = r.send('captain', text);
    const run = await until(() => r.runner.store.history({ trigger: message.seq }).find((x) => x.ended_at));
    return r.hub.db.getMessage(run.reply_seq);
  }
  const m = await turn('PHASE_SAMPLE');
  assert.equal(m.body, 'Verified conclusion.');
  assert.equal(m.meta.progress, 'Checking @worker1. '.repeat(300));
  assert.deepEqual(m.mentions, []);
  assert.equal(r.runner.store.history().length, 1);
  const short = await turn('SHORT PHASE_SAMPLE');
  assert.equal(short.body, m.body);
  assert.deepEqual(short.mentions, []);
  assert.equal(short.meta.progress, 'Checking @worker1. [redacted sk-x…]');
  const read = async (name, args) => leanResult(name, await tool(r, 'worker2', name, args));
  const page = await read('hub_read', { channel: 'general', since_seq: 0 });
  for (const reply of [short, m]) {
    const preview = page.messages.find(x => x.seq === reply.seq);
    assert.equal(preview.meta.progress, undefined);
    assert.equal(preview.meta.progress_lookup, `hub_thread seq ${reply.seq}`);
    const thread = await read('hub_thread', { seq: reply.seq });
    assert.equal(thread.replies.find(x => x.seq === reply.seq).meta.progress, reply.meta.progress);
  }
  const transcript = async tools => (await r.api(`transcript?channel=general&format=json&tools=${tools}`)).json();
  assert.doesNotMatch(JSON.stringify(await transcript(0)), /Checking @worker1/);
  assert.match(JSON.stringify(await transcript(1)), /Checking @worker1. \[redacted/);
  r.hub.db.removeAgent('worker2', { channel: 'general' });
  await assert.rejects(read('hub_thread', { seq: short.seq }), /removed|allowed/);
  const corrected = await turn('CORRECTED PHASE_SAMPLE');
  assert.ok(corrected.body.includes('Checking @worker1. ') && corrected.body.endsWith('Verified conclusion. Caveat.'));
  for (const mode of ['AMBIGUOUS', 'PARTIAL', 'REPEAT', 'LATE', 'HUGE']) {
    const legacy = await turn(mode + ' PHASE_SAMPLE');
    assert.ok(legacy.body.includes('Checking @worker1. ') && legacy.body.endsWith('Verified conclusion.'), mode);
    assert.equal(legacy.meta.progress, undefined);
    if (mode === 'LATE') assert.match(legacy.body, /Caveat/);
  }
});

test('upgrade legacy files, reopen queued work, no replay, owner recovery once, rollback and retention', async (t) => {
  const { HubDB } = await import('../src/db.mjs');
  const { Routing } = await import('../src/routing.mjs');
  const { RunnerStore } = await import('../src/runners/store.mjs');
  const { join } = await import('node:path');
  const r = await room(t),
    file = join(r.root, 'reopen.db');
  let db = new HubDB(file);
  const legacy = db.postMessage({ sender: 'human', body: 'Before', channel: 'general' });
  db.db.exec(`DROP TABLE routing_log; DROP TABLE routing_modes;
    DELETE FROM hub_meta WHERE key LIKE 'schema_ver_%';`);
  db.close();
  db = new HubDB(file);
  assert.equal(db.getMessage(legacy.seq).body, 'Before');
  assert.equal(new Routing(db).mode, 'off');
  assert.throws(() => new Routing(db).setMode('opt-in'), /Unavailable/);
  const routing = new Routing(db);
  routing.setMode('shadow');
  const id = 'worker1';
  db.upsertAgent({ id, status: 'online', metadata: { managed: true, instance_uid: 'instance-1' } });
  const uid = db.currentInstanceUid(id);
  let store = new RunnerStore(db);
  const runner = {
    agents: new Map([[id, { config: { uid } }]]),
    wakeAgent: () => {
      store.createRun(run);
      return { ok: true };
    },
  };
  const message = db.postMessage({ sender: 'human', to: [id], body: 'Do work', channel: 'general' });
  const run = { agent_id: id, instance_uid: uid, channel: 'general', trigger_seq: message.seq };
  store.createRun(run);
  const event = { wake: true, deliveries: [{ agent: id, status: 'queued' }], waiters: new Set(), auto: [], bus: [] };
  routing.record(message, null, runner, event);
  routing.record(message, null, runner, event);
  assert.equal(routing.rows().length, 1);
  db.close();
  db = new HubDB(file);
  t.after(() => db.close());
  store = new RunnerStore(db);
  const reopened = new Routing(db);
  assert.equal(reopened.mode, 'shadow');
  assert.equal(db.consumePublication(db.getMessage(message.seq)), false);
  const receipt = reopened.summary(store).rows[0];
  assert.ok(receipt.recoverable);
  const request = { ...receipt, operation: 'request' };
  assert.equal(reopened.ownerAction(request, runner).ok, true);
  assert.equal(reopened.ownerAction(request, runner).duplicate, true);
  assert.equal(store.history().filter((x) => x.status === 'queued').length, 1);
  reopened.setMode('shadow');
  db.db.exec(`WITH RECURSIVE u(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM u WHERE n<10001)
    INSERT INTO routing_log(seq,uid) SELECT ${message.seq},'uid-'||n FROM u;`);
  reopened.record(message, null, runner, event);
  assert.equal(db.db.prepare('SELECT count(*) n FROM routing_log').get().n, 10000);
  assert.equal(db.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('a waiting observer is not a recipient for a corrective turn', async (t) => {
  const r = await room(t);
  r.routing.setMode('shadow');
  const waiting = tool(r, 'worker2', 'hub_wait', { channel: 'general', mentions_only: false, since_seq: 0, timeout_seconds: 2 });
  const { message } = await tool(r, 'worker1', 'hub_post', {
    channel: 'general', to: ['captain'], body: 'Draft saved', intent: 'information', wake: false,
  });
  assert.equal((await waiting).messages[0].seq, message.seq);
  const observer = r.routing.rows('general', message.seq).find((entry) => entry.agent === 'worker2');
  assert.equal(observer.waiter, 1);
  assert.equal(observer.inbox, 0);
  assert.equal(observer.actual, 'not_targeted');
  assert.equal((await r.api('routing', { ...observer, operation: 'request' })).status, 409);
  assert.equal(r.runner.store.history().length, 0);
});

test('full catch-up wait records a read and export keeps the queued delivery request', async (t) => {
  const r = await room(t);
  r.routing.setMode('shadow');
  const { message } = await tool(r, 'worker1', 'hub_post', {
    channel: 'general', to: ['worker2'], body: 'Saved', delivery_mode: 'queue', intent: 'information', wake: false,
  });
  const delivery = await tool(r, 'worker2', 'hub_wait', { channel: 'general', since_seq: 0, timeout_seconds: 2 });
  assert.equal(delivery.messages[0].seq, message.seq);
  assert.ok(r.routing.rows('general', message.seq)[0].read_at);
  const archive = await (await r.api('transcript?channel=general&format=json')).json();
  assert.equal(archive.messages[0].requested_mode, 'queue');
});

test('restart recovery rejects either persisted edit marker and offers no request control', async (t) => {
  const { seatLab } = await import('./helpers/seat-lab.mjs');
  let h = await seatLab(['lead', 'first']);
  h.hub.runtime.routing.setMode('shadow');
  h.runner.pause();
  for (const marker of ['both', 'source', 'block']) {
    const { message } = h.as('lead', 'first', 'ORIGINAL ' + marker, { delivery_mode: 'queue' });
    const run = h.runs().find((r) => r.trigger_seq === message.seq);
    h.runner.updateQueuedTurn('first', run.id, { text: 'REPLACEMENT' });
    if (marker === 'source') h.runner.store.updateRun(run.id, { block_code: null });
    if (marker === 'block') h.runner.store.updateRun(run.id, { source_json: null });
  }
  await h.close({ keep: true });
  h = await seatLab([], { dir: h.root });
  t.after(h.close);
  h.runner.resume();
  const { routing } = h.hub.runtime;
  const rows = routing.summary(h.runner.store).rows;
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.recoverable, false);
    assert.equal(row.requestable, false);
    assert.ok(routing.ownerAction({ ...row, operation: 'request' }, h.runner).duplicate);
  }
  assert.equal(h.runs().length, 3);
  assert.equal(h.turns.length, 0);
});

async function correctiveRelay(t) {
  const r = await room(t);
  r.routing.setMode('shadow');
  r.hub.db.setChannelRelayMode('general', 'review');
  const { message } = await tool(r, 'worker2', 'hub_post', {
    channel: 'general', to: ['worker1'], body: 'ORIGINAL', intent: 'review', revision: 'r7', wake: false,
  });
  const receipt = () => r.routing.summary(r.runner.store).rows.find((row) => row.seq === message.seq);
  assert.equal(receipt().requestable, true);
  const request = { ...receipt(), operation: 'request' };
  assert.equal((await r.api('routing', request, false)).status, 403);
  const { relay_id } = await (await r.api('routing', request)).json();
  assert.equal(receipt().correction, 'pending_relay');
  assert.equal(receipt().requestable, false);
  return { ...r, receipt, relay_id, request };
}

for (const change of ['sender', 'recipient', 'kick sender', 'kick recipient', 'edit', 'prune']) {
  test('corrective relay rejects stale approval after ' + change, async (t) => {
    const { hub, runner, routing, relay_id, request } = await correctiveRelay(t);
    const id = change.includes('sender') ? 'worker2' : 'worker1';
    routing.setMode('off');
    if (change === 'edit') hub.db.editMessage(request.seq, { body: 'CHANGED' });
    else if (change === 'prune') hub.db.db.exec('DELETE FROM routing_log');
    else if (change.startsWith('kick')) hub.db.setChannelMember('general', id, 'kick');
    else {
      runner.deleteAgent(id);
      runner.createAgent({ id, provider: 'codex', reclaim: true });
    }
    assert.throws(() => runner.approveRelay(relay_id), /receipt changed/i);
    assert.equal(hub.db.getPendingRelay(relay_id).status, 'pending');
    assert.equal(runner.store.history().length, 0);
    runner.dropRelay(relay_id);
  });
}

for (const outcome of ['approved', 'edited', 'dropped']) {
  test('corrective relay records ' + outcome + ' once without certifying the review', async (t) => {
    const { runner, receipt, api, relay_id, request } = await correctiveRelay(t);
    if (outcome === 'dropped') runner.dropRelay(relay_id);
    else {
      runner.approveRelay(relay_id, { edited_body: outcome === 'edited' ? 'REPLACEMENT' : '' });
      await until(() => runner.store.history()[0]?.ended_at);
    }
    assert.equal(receipt().correction, outcome);
    assert.equal(receipt().applied_at, null);
    assert.ok((await (await api('routing', request)).json()).duplicate);
    assert.equal(runner.store.history().length, outcome === 'dropped' ? 0 : 1);
    const archive = await (await api('transcript?channel=general&format=json')).json();
    assert.equal(archive.messages.find((m) => m.seq === request.seq).routing[0].correction, outcome);
  });
}

test('only the matching corrective relay can resolve the receipt after restart', async (t) => {
  const { seatLab } = await import('./helpers/seat-lab.mjs');
  let h = await seatLab(['lead', 'first']);
  const { routing } = h.hub.runtime;
  routing.setMode('shadow');
  h.db.setChannelRelayMode('general', 'review');
  const { message } = await tool(h, 'lead', 'hub_post', {
    channel: 'general', to: ['first'], body: 'ORIGINAL', intent: 'review', wake: false,
  });
  const row = routing.rows('general', message.seq)[0];
  const result = routing.ownerAction({ ...row, operation: 'request' }, h.runner);
  const other = h.db.createPendingRelay({
    channel: 'general', source_seq: message.seq, from_agent: 'lead', target_agent: 'first', original_body: message.body,
  });
  await h.close({ keep: true });
  h = await seatLab([], { dir: h.root });
  t.after(h.close);
  const status = () => h.hub.runtime.routing.rows('general', message.seq)[0].correction;
  h.runner.dropRelay(other.id);
  assert.equal(status(), 'pending_relay');
  h.runner.approveRelay(result.relay_id, { edited_body: 'REPLACEMENT' });
  await h.idle();
  assert.equal(status(), 'edited');
  assert.equal(h.turns.length, 1);
  assert.match(h.turns[0].text, /REPLACEMENT/);
  assert.doesNotMatch(h.turns[0].text, /ORIGINAL/);
});

test('scoped execution receipts and owner history distinguish former instances without sharing identifiers', async (t) => {
  const r = await room(t);
  r.routing.setMode('shadow');
  const { message } = await tool(r, 'worker2', 'hub_post', {
    channel: 'general',
    body: 'Confirm the example',
    intent: 'action',
    to: ['worker1'],
  });
  await until(() => r.runner.store.history()[0]?.ended_at);
  const uid = r.hub.db.currentInstanceUid('worker1');
  assert.ok(uid);
  const show = async (former) => {
    const { execution } = await tool(r, 'worker2', 'hub_overview', { execution_channel: 'general', execution_seq: message.seq });
    const { history } = await (await r.api('runner/performance?channel=general')).json();
    assert.equal(execution.routing[0].former, former);
    for (const rec of [execution.receipts[0], history[0]]) {
      assert.equal(rec.agent_id, 'worker1');
      assert.equal(rec.former, former);
      assert.ok(!JSON.stringify(rec).includes(uid));
    }
  };
  await show(false);
  r.runner.deleteAgent('worker1');
  r.runner.createAgent({ id: 'worker1', provider: 'codex', reclaim: true });
  await show(true);
});

async function reviewPair(t, reply = {}, between = false) {
  const r = await room(t);
  const { runner, routing, hub, api } = r;
  runner.pause();
  routing.setMode('shadow');
  const post = (from, to, args) => tool(r, from, 'hub_post',
    { channel: 'general', to: [to], delivery_mode: 'queue', revision: 'a'.repeat(40), ...args });
  const { message: root } = await post('worker1', 'worker2', { intent: 'action', body: 'Review this revision' });
  if (between) await post('worker3', 'worker1', { intent: 'finding', body: 'CI failed' });
  const review = { intent: 'review', body: 'PASS', terminal: true, reply_to: root.seq, ...reply };
  const { message } = await post('worker2', 'worker1', review);
  const run = runner.store.history().find(x => x.trigger_seq === message.seq).id;
  const row = () => routing.summary(runner).rows.find(x => x.seq === message.seq);
  const request = { operation: 'consume', seq: message.seq, channel: 'general', uid: row().uid, revision: row().revision, run };
  const read = () => tool(r, 'worker1', 'hub_read', { channel: 'general' });
  const consume = (args, owner) => api('routing', { ...request, ...args }, owner);
  return { ...r, root, message, post, review, row, run, read, consume, db: hub.db };
}

test('only the owner can apply a read terminal verdict and retire its exact waiting copy once', async t => {
  const { consume, runner, read, row, run, api } = await reviewPair(t);
  assert.ok(!row().retirable);
  assert.equal((await consume()).status, 409);
  await read();
  assert.equal(row().retirable, run);
  assert.equal((await consume({}, false)).status, 403);
  assert.equal((await consume({ run: runner.store.history().find(x => x.id !== run).id })).status, 409);
  assert.equal((await consume({ revision: 'wrong' })).status, 409);
  const responses = await Promise.all([consume(), consume()]);
  assert.deepEqual(responses.map(r => r.status), [200, 200]);
  const receipts = await Promise.all(responses.map(r => r.json()));
  assert.equal(receipts.filter(r => r.duplicate).length, 1);
  assert.ok(row().applied_at);
  assert.ok(!row().closed_at);
  assert.equal(row().retired_run, run);
  assert.ok(!row().retirable);
  assert.equal(runner.store.getRun(run).status, 'cancelled');
  assert.equal(runner.store.getRun(run).execution_at, null);
  assert.equal(runner.listQueue('worker1').length, 0);
  assert.equal(runner.listQueue('worker2').length, 1);
  const exp = await (await api('transcript?channel=general&format=json')).json();
  assert.equal(exp.messages.at(-1).routing[0].retired, 1);
  assert.ok(exp.messages.at(-1).body.includes('PASS'));
});

test('a failed application leaves both the receipt and the waiting copy unchanged', async t => {
  const { db, read, consume, row, run, runner } = await reviewPair(t);
  await read();
  db.db.exec("CREATE TEMP TRIGGER full BEFORE UPDATE OF status ON runner_runs BEGIN SELECT RAISE(ABORT,'write failed'); END");
  assert.equal((await consume()).status, 500);
  db.db.exec('DROP TRIGGER full');
  assert.ok(!row().applied_at);
  assert.equal(row().retirable, run);
  assert.equal(runner.store.getRun(run).status, 'queued');
  assert.equal(runner.listQueue('worker1').length, 1);
  assert.equal((await consume()).status, 200);
});

for (const [name, reply, change] of [
  ['caveat', { body: 'PASS subject to another check' }], ['rework', { body: 'REWORK' }], ['acknowledgement', { intent: 'acknowledgement' }],
  ['no terminal flag', { terminal: false }], ['different commit', { revision: 'b'.repeat(40) }], ['steering', { delivery_mode: 'steer' }],
  ['file', { files: ['other.txt'] }], ['ack requested', { ack_required: true }],
  ['subsequent finding', {}, r => r.post('worker2', 'worker1', { ...r.review, intent: 'finding', body: 'New failure' })],
  ['repeated verdict', {}, r => r.post('worker2', 'worker1', r.review)],
  ['queue text', {}, r => r.runner.updateQueuedTurn('worker1', r.run, { text: 'Do not close' })],
  ['parent changed', {}, r => r.db.editMessage(r.root.seq, { body: 'Also test the build' })],
  ['reply changed', {}, r => r.db.editMessage(r.message.seq, { body: 'BLOCKED' })],
  ['sender removed', {}, r => r.db.setChannelMember('general', 'worker2', 'kick')],
  ['shadow disabled', {}, r => r.routing.setMode('off')],
]) test(`decline combined application without losing delivery • ${name}`, async t => {
  const r = await reviewPair(t, reply);
  await r.read();
  await change?.(r);
  assert.ok(!r.row().retirable);
  assert.equal((await r.consume()).status, 409);
  assert.ok(!r.row().applied_at);
  assert.equal(r.runner.store.getRun(r.run).status, 'queued');
});

test('an intervening failure outside the reply thread leaves both deliveries in the queue', async t => {
  const r = await reviewPair(t, {}, true);
  await r.read();
  assert.equal((await r.consume()).status, 409);
  assert.equal(r.runner.listQueue('worker1').length, 2);
  assert.ok(!r.row().applied_at);
});

for (const operation of ['apply', 'consume']) test(`one applied terminal PASS per room and commit across threads • ${operation}`, async t => {
  const r = await reviewPair(t);
  await r.read();
  assert.equal((await r.consume({ operation })).status, 200);
  r.db.db.prepare('DELETE FROM routing_log WHERE seq=?').run(r.message.seq);
  const { message: again } = await r.post('worker1', 'worker2', { intent: 'action', body: 'Review again' });
  const { message } = await r.post('worker2', 'worker1', { ...r.review, reply_to: again.seq });
  await r.read();
  const other = r.routing.rows('general', message.seq)[0];
  const run = r.runner.store.history().find(x => x.trigger_seq === message.seq).id;
  assert.equal((await r.consume({ ...other, run })).status, 409);
  assert.equal((await r.consume({ ...other, operation: 'apply', run })).status, 409);
  assert.equal(r.runner.store.getRun(run).status, 'queued');
  assert.equal(r.routing.rows('general', message.seq)[0].applied_at, null);
});
