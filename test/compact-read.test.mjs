import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { HubDB } from '../src/db.mjs';
import { leanResult } from '../src/mcp-lean.mjs';
import { executeTool, handleMcpRpc } from '../src/mcp-core.mjs';
import { createHubServer } from '../src/server.mjs';
import { mkTmp, rmSafe } from './helpers/room.mjs';

function room(t) {
  const dir = mkTmp();
  const hub = createHubServer({
    host: '127.0.0.1', port: 0, dataDir: dir, rootDir: dir, configPath: path.join(dir, 'hub.config.json'),
    seed: false, bridgeEnabled: false, runnersEnabled: false, autoWakeEnabled: false, writePidFile: false, automationsAutoStart: false,
  });
  t.after(async () => { await hub.close(); rmSafe(dir); });
  const { db, runtime } = hub;
  db.ensureChannel('work');
  db.upsertAgent({ id: 'reader', metadata: { instance_uid: 'first' } });
  db.upsertAgent({ id: 'writer' });
  const use = (name, args, agent = 'reader', signal) => executeTool(runtime, name, args, agent, signal, { boundAgent: agent });
  const read = (args = {}) => use('hub_read', { channel: 'work', compact: true, ...args });
  const wait = (args = {}, signal) => use('hub_wait', { channel: 'work', compact: true, timeout_seconds: 2, ...args }, 'reader', signal);
  const send = (body, extra) => runtime.postAndBroadcast({ channel: 'work', sender: 'writer', to: ['reader'], body, wake: false, ...extra }).message;
  return { db, runtime, send, read, wait, use, hub };
}

test('without a position a read gives the newest page and says that there is more before it', async (t) => {
  const { db, send, read, wait } = room(t);
  const seqs = Array.from({ length: 30 }, (_, i) => send(`message ${i}`).seq);
  const page = await read();
  assert.deepEqual(page.messages.map((m) => m.seq), seqs.slice(-20));
  assert.equal(page.older, true);
  assert.equal(page.has_more, false);
  assert.deepEqual((await read({ mentions_only: true, limit: 3 })).messages.map((m) => m.seq), seqs.slice(-3));
  assert.equal((await read({ query: 'message 1', limit: 50 })).older, undefined);
  assert.equal((await read({ cursor: page.cursor })).older, undefined);
  // Going back works with before_seq, and a wait goes on after what was read.
  assert.deepEqual((await read({ before_seq: page.messages[0].seq })).messages.map((m) => m.seq), seqs.slice(0, 10));
  db.setChannelCursor('reader', 'work', seqs[27]);
  assert.deepEqual((await wait()).messages.map((m) => m.seq), seqs.slice(28));
});

test('an edit names the changed message and keeps the position, and a pin or a note on a message is no change', async (t) => {
  const { db, send, read, wait } = room(t);
  const [one, two, three] = ['one', 'two', 'three'].map((body) => send(body));
  let { cursor } = await read();
  db.pinMessage(one.seq, true);
  db.patchMessageMeta(two.seq, { note: 'seen' });
  assert.equal((await read({ cursor })).cursor, cursor);
  db.editMessage(one.seq, { body: 'corrected' });
  const next = send('four');
  const page = await read({ cursor });
  assert.deepEqual([page.changed, page.refresh, page.messages.map((m) => m.seq)], [[one.seq], undefined, [next.seq]]);
  cursor = page.cursor;
  assert.equal((await read({ cursor })).changed, undefined);
  // The newest message goes: the reader hears of it and stays where they were.
  db.deleteMessage(next.seq);
  const gone = await read({ cursor });
  assert.deepEqual([gone.changed, gone.count, gone.latest_seq], [[next.seq], 0, next.seq]);
  // Something that this reader has not reached yet is no change for them.
  const early = await read({ since_seq: one.seq, limit: 1 });
  db.editMessage(three.seq, { body: 'three, corrected' });
  assert.equal((await read({ cursor: early.cursor })).changed, undefined);
  // A new name of the channel moves the position and what changed along with it.
  db.editMessage(two.seq, { body: 'two, corrected' });
  db.renameChannel('work', 'moved');
  const moved = await read({ channel: 'moved', cursor: gone.cursor });
  assert.deepEqual([moved.refresh, moved.changed, moved.count], [true, [two.seq, three.seq], 0]);
  await assert.rejects(wait({ cursor: gone.cursor }), /unavailable/);
});

test('compact MCP pages are replayable and full evidence stays available by sequence', async (t) => {
  const { db, runtime, send, read, use } = room(t);
  const first = send('a'.repeat(600), { screenshots: [{ mime: 'image/png', image: Buffer.from('89504e470d0a1a0a', 'hex') }] });
  const second = send('next');
  const rpc = await handleMcpRpc(runtime, { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'hub_read', arguments: { channel: 'work', compact: true, since_seq: 0, limit: 1 } } }, 'reader', null, { boundAgent: 'reader' });
  const page = rpc.result.structuredContent;
  assert.deepEqual(rpc.result.content, [{ type: 'text', text: JSON.stringify(page) }]);
  assert.equal(page.messages[0].preview.length, 240);
  assert.equal(page.messages[0].truncated, true);
  assert.equal(page.messages[0].screenshots, 1);
  assert.equal(page.latest_seq, first.seq);
  assert.equal(page.has_more, true);
  const next = await read({ cursor: page.cursor });
  assert.equal(next.latest_seq, second.seq);
  assert.equal(next.messages[0].preview, 'next');
  assert.ok(!next.roster);
  assert.deepEqual(leanResult('hub_read', next), next);
  assert.deepEqual(await read({ cursor: page.cursor }), next);
  assert.equal((await read({ cursor: next.cursor })).cursor, next.cursor);
  assert.equal((await use('hub_thread', { seq: first.seq })).root.body, first.body);
  assert.equal(db.getCursor('reader'), 0);
  assert.equal(db.getChannelCursor('reader', 'work'), 0);
  const full = await use('hub_read', { channel: 'work' });
  assert.equal(full.messages[0].body, first.body);
  assert.equal(db.getChannelCursor('reader', 'work'), second.seq);
});

test('filters, room, instance, membership and message revisions stay bound to a compact snapshot', async (t) => {
  const { db, send, read, use } = room(t);
  const one = send('first');
  const two = send('second', { kind: 'status' });
  const filtered = await read({ query: 'second', sender: 'writer', kind: 'status' });
  assert.deepEqual(filtered.messages.map((m) => m.seq), [two.seq]);
  assert.ok((await read({ cursor: filtered.cursor })).refresh);
  const { cursor, roster } = await read();
  assert.deepEqual(roster.map((a) => a.id), ['reader', 'writer']);
  db.ensureChannel('other');
  assert.ok((await read({ cursor, channel: 'other' })).refresh);
  assert.ok((await read({ cursor: cursor + '.extra' })).refresh);
  assert.ok((await use('hub_read', { channel: 'work', compact: true, cursor }, 'writer')).refresh);
  await assert.rejects(use('hub_read', { channel: 'work', cursor }), /compact/);
  db.setChannelMember('work', 'writer', 'kick');
  assert.deepEqual((await read({ cursor })).roster.map((a) => a.id), ['reader']);
  db.setChannelMember('work', 'writer', 'reset');
  db.editMessage(one.seq, { body: 'corrected' });
  assert.deepEqual((await read({ cursor })).changed, [one.seq]);
  const edited = await read();
  assert.equal(edited.messages[0].preview, 'corrected');
  db.deleteMessage(two.seq);
  assert.deepEqual((await read({ cursor: edited.cursor })).changed, [two.seq]);
  const previous = await read({ mentions_only: true });
  db.upsertAgent({ id: 'reader', metadata: { instance_uid: 'replacement' } });
  assert.ok((await read({ mentions_only: true, cursor: previous.cursor })).refresh);
  assert.equal((await read({ mentions_only: true })).count, 0);
  db.setChannelMember('work', 'reader', 'kick');
  await assert.rejects(read(), /removed|allowed/);
  db.setChannelMember('work', 'reader', 'reset');
  db.deleteChannel('work');
  await assert.rejects(read(), /unavailable/);
});

test('compact waits re-read in sequence after delayed, repeated or out-of-order notifications', async (t) => {
  const { db, runtime, read, wait } = room(t);
  const start = await read({ mentions_only: true });
  const pending = wait({ cursor: start.cursor });
  assert.ok(runtime.getActiveWaiters().has('reader'));
  const post = (body) => db.postMessage({ channel: 'work', sender: 'writer', to: ['reader'], body });
  const first = post('first'), second = post('second');
  for (const m of [second, first, first]) runtime.broadcastPostedMessage(m, { wake: false });
  const event = await pending;
  assert.equal(event.woke, true);
  assert.deepEqual(event.messages.map((m) => m.seq), [first.seq, second.seq]);
  const replay = await wait({ cursor: start.cursor, limit: 1 });
  assert.equal(replay.has_more, true);
  assert.equal((await wait({ cursor: replay.cursor })).cursor, event.cursor);
  assert.equal(db.getChannelCursor('reader', 'work'), 0);
  assert.ok(!runtime.getActiveWaiters().has('reader'));
});

test('cancel and timeout do not consume a late delivery or move the compact cursor', async (t) => {
  const { db, read, send, wait } = room(t);
  const { cursor } = await read({ mentions_only: true });
  const stop = new AbortController();
  const pending = wait({ cursor }, stop.signal);
  stop.abort();
  const cancelled = await pending;
  assert.equal(cancelled.aborted, true);
  assert.equal(cancelled.cursor, cursor);
  send('not addressed', { to: [] });
  const empty = await wait({ cursor, timeout_seconds: 1 });
  assert.equal(empty.timeout, true);
  assert.deepEqual(empty.messages, []);
  assert.equal(empty.cursor, cursor);
  const late = send('late failure');
  assert.equal((await wait({ cursor })).latest_seq, late.seq);
  assert.equal(db.getCursor('reader'), 0);
});

test('an edit wakes a compact waiter and an interrupted reader cannot reuse prior access', async (t) => {
  const { db, use, send, read, wait } = room(t);
  const m = send('original');
  const { cursor } = await read({ mentions_only: true });
  const pending = wait({ cursor });
  await use('hub_edit', { seq: m.seq, body: 'changed' }, 'writer');
  const result = await pending;
  assert.deepEqual([result.woke, result.changed, result.count], [true, [m.seq], 0]);
  assert.equal((await read({ mentions_only: true, cursor: result.cursor })).changed, undefined);
  const stop = new AbortController();
  const interrupted = wait({ cursor: (await read({ mentions_only: true })).cursor }, stop.signal);
  db.setChannelMember('work', 'reader', 'kick');
  stop.abort();
  await assert.rejects(interrupted, /removed|allowed/);
});

test('a sealed reply stays outside the page and does not advance the last visible sequence', async (t) => {
  const { db, send, read } = room(t);
  const open = send('visible');
  const sealed = send('draft');
  db.db.prepare("UPDATE messages SET meta_json = json_set(meta_json, '$.blind_sealed', json('true')) WHERE seq = ?").run(sealed.seq);
  assert.deepEqual((await read({ fields: ['body'] })).messages, [{ seq: open.seq, body: open.body, truncated: false }]);
  const page = await read();
  assert.deepEqual(page.messages.map((m) => m.seq), [open.seq]);
  assert.equal(page.latest_seq, open.seq);
  assert.equal((await read({ cursor: page.cursor })).count, 0);
  db.db.prepare("UPDATE messages SET meta_json = json_set(meta_json, '$.blind_sealed', json('false')) WHERE seq = ?").run(sealed.seq);
  assert.deepEqual((await read({ cursor: page.cursor })).messages.map((m) => m.seq), [sealed.seq]);
  const later = send('after it');
  assert.deepEqual((await read({ since_seq: later.seq })).messages, []);
});


test('older databases keep their messages and name an edit after reopening', async (t) => {
  const dir = mkTmp();
  const file = path.join(dir, 'room.sqlite');
  let db = new HubDB(file);
  t.after(() => { db.close(); rmSafe(dir); });
  const original = db.postMessage({ channel: 'work', sender: 'writer', body: 'a'.repeat(239) + '🌞' });
  db.db.exec('DROP TRIGGER channel_read_update; DROP TABLE message_changes');
  db.close();
  db = new HubDB(file);
  const read = (cursor) => executeTool({ db, config: {} }, 'hub_read', { channel: 'work', compact: true, cursor }, 'reader');
  const page = await read();
  assert.equal(page.messages[0].preview, 'a'.repeat(239));
  db.close();
  db = new HubDB(file);
  assert.equal((await read(page.cursor)).cursor, page.cursor);
  db.editMessage(original.seq, { body: 'revised' });
  db.close();
  db = new HubDB(file);
  assert.deepEqual((await read(page.cursor)).changed, [original.seq]);
  assert.equal((await read()).messages[0].preview, 'revised');
});

test('compact mention limits count only eligible broadcasts and explicit mentions', async (t) => {
  const { db, read, send } = room(t);
  db.upsertAgent({ id: 'third' });
  db.setChannelMember('work', 'third', 'kick');
  send('@all a');
  send('@all b');
  const direct = send('@third c');
  const filter = { mentions_for: 'third' };
  const small = await read({ ...filter, since_seq: 0, limit: 1 });
  assert.deepEqual(small.messages.map((m) => m.seq), [direct.seq]);
  assert.deepEqual(small, await read({ ...filter, limit: 10 }));
  assert.equal(small.has_more, false);
  send('@all d');
  send('@all e');
  const mixed = send('@all @third f');
  const first = await read({ ...filter, since_seq: 0, limit: 1 });
  assert.equal(first.has_more, true);
  assert.equal(first.latest_seq, direct.seq);
  const next = await read({ ...filter, limit: 1, cursor: first.cursor });
  assert.deepEqual(next.messages.map((m) => m.seq), [mixed.seq]);
  assert.equal(next.has_more, false);
  assert.equal(db.getChannelCursor('reader', 'work'), 0);
});

test('compact wait limits exclude old deliveries and self posts before deciding has_more', async (t) => {
  const { db, send, wait, read } = room(t);
  send('previous instance');
  send('previous instance again');
  db.upsertAgent({ id: 'reader', metadata: { instance_uid: 'second' } });
  send('mine', { sender: 'reader', to: ['writer'] });
  send('another of mine', { sender: 'reader', to: ['writer'] });
  const first = send('@all current', { to: [] });
  const last = send('direct');
  const page = await wait({ limit: 1 });
  assert.deepEqual(page.messages.map((m) => m.seq), [first.seq]);
  assert.equal(page.has_more, true);
  const next = await read({ mentions_only: true, limit: 1, cursor: page.cursor });
  assert.deepEqual(next.messages.map((m) => m.seq), [last.seq]);
  assert.equal(next.has_more, false);
  assert.equal(db.getChannelCursor('reader', 'work'), 0);
});

test('compact projections reject invalid fields before reading or waiting', async (t) => {
  const { read, wait, use, runtime } = room(t);
  for (const fields of [null, [], 'seq', [1], ['body', 'preview'], ['meta'], ['constructor'], ['seq', 'seq']]) {
    await assert.rejects(read({ fields }), /fields/);
    await assert.rejects(wait({ fields }), /fields/);
  }
  for (const name of ['hub_read', 'hub_wait']) {
    await assert.rejects(use(name, { channel: 'work', fields: ['seq'] }), /compact/);
  }
  assert.ok(!runtime.getActiveWaiters().has('reader'));
});

test('compact MCP reads and waits return one bounded body per row and bind the cursor to that selection', async t => {
  const { db, runtime, send, use } = room(t);
  const rpc = async (name, cursor, fields = ['body']) => {
    const args = { channel: 'work', compact: true, mentions_only: true, fields, cursor };
    const { result } = await handleMcpRpc(runtime, { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args } }, 'reader', null, { boundAgent: 'reader' });
    assert.ok(!result.isError, result.content[0].text);
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(result.structuredContent) }]);
    return result.structuredContent;
  };
  const body = 'a'.repeat(1100) + '\nVerdict: FAIL';
  const first = send(body, { screenshots: [{ mime: 'image/png', image: Buffer.from('89504e470d0a1a0a', 'hex') }] });
  const page = await rpc('hub_read');
  assert.deepEqual(page.messages, [{ seq: first.seq, body, truncated: false }]);
  assert.ok((await rpc('hub_read', page.cursor, ['preview'])).refresh);
  const pending = rpc('hub_wait', page.cursor);
  const prefix = 'b'.repeat(1999);
  const next = send(prefix + '🌞 tail');
  const event = await pending;
  assert.ok(event.woke);
  assert.deepEqual(event.messages, [{ seq: next.seq, body: prefix, truncated: true }]);
  assert.equal((await use('hub_thread', { seq: next.seq })).root.body, next.body);
  db.editMessage(first.seq, { body: 'revised' });
  assert.deepEqual((await rpc('hub_read', event.cursor)).changed, [first.seq]);
  assert.equal(db.getChannelCursor('reader', 'work'), 0);
  assert.equal(db.getCursor('reader'), 0);
});

test('body pages cap text at 40,000 units without dropping the next delivery', async t => {
  const { db, runtime, send } = room(t);
  const read = consumer(runtime, db.createParticipantToken({ agent_id: 'reader' }).record.id);
  const args = { fields: ['body'], limit: 50 };
  const body = 'a'.repeat(2000);
  for (let i = 0; i < 20; i++) send(body);
  const last = send(body + '!');
  const page = await read(args);
  assert.equal(page.count, 20);
  assert.ok(page.has_more);
  assert.ok(page.messages.every(m => m.body === body && !m.truncated));
  assert.deepEqual((await read({ ...args, cursor: page.cursor })).messages, [{ seq: last.seq, body, truncated: true }]);
});

test('projected MCP pages keep evidence, paging and scoped resume after a failed wait', async (t) => {
  const { db, send, read, wait, use, runtime } = room(t);
  db.upsertAgent({ id: 'reader', metadata: { managed: true, instance_uid: 'first' } });
  const args = { mentions_only: true, fields: ['sender', 'seq'], limit: 1 };
  const first = send('a'.repeat(600)), second = send('second');
  const rpc = await handleMcpRpc(runtime, { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'hub_read', arguments: { channel: 'work', compact: true, since_seq: 0, ...args } } }, 'reader', null, { boundAgent: 'reader' });
  const page = rpc.result.structuredContent;
  assert.deepEqual(page.messages, [{ seq: first.seq, sender: 'writer' }]);
  assert.deepEqual(rpc.result.content, [{ type: 'text', text: JSON.stringify(page) }]);
  assert.equal(page.has_more, true);
  assert.equal((await use('hub_thread', { seq: first.seq })).root.body, first.body);
  assert.deepEqual((await read({ fields: ['preview'], since_seq: 0, limit: 1 })).messages,
    [{ seq: first.seq, preview: first.body.slice(0, 240), truncated: true }]);
  const resume = { ...args, cursor: page.cursor };
  await assert.rejects(read({ ...resume, agent: 'writer' }), /Scoped token/);
  assert.ok((await read({ ...resume, fields: ['seq'] })).refresh);
  assert.ok((await read({ ...resume, fields: undefined })).refresh);
  assert.ok((await read({ ...resume, mentions_only: false })).refresh);
  const next = await read({ ...resume, fields: ['seq', 'sender'] });
  assert.deepEqual(next.messages, [{ seq: second.seq, sender: 'writer' }]);
  assert.equal(next.roster, undefined);
  const latest = { ...args, cursor: next.cursor };
  const abort = new AbortController();
  const pending = wait(latest, abort.signal);
  abort.abort();
  assert.ok((await pending).aborted);
  const retry = wait(latest);
  const failure = send('build failed');
  const event = await retry;
  assert.deepEqual(event.messages, [{ seq: failure.seq, sender: 'writer' }]);
  assert.deepEqual((await read(latest)).messages, event.messages);
  db.setChannelMember('work', 'writer', 'kick');
  assert.deepEqual((await read({ ...args, cursor: event.cursor })).roster.map(a => a.id), ['reader']);
  db.upsertAgent({ id: 'reader', metadata: { managed: true, instance_uid: 'replacement' } });
  assert.ok((await read(latest)).refresh);
  assert.equal(db.getChannelCursor('reader', 'work'), 0);
  assert.equal(db.getCursor('reader'), 0);
});

test('a projected wait checks the database again at the timeout boundary', async (t) => {
  const { runtime, read, send } = room(t);
  const args = { fields: ['seq'], mentions_only: true };
  const { cursor } = await read(args);
  let failure;
  const waitForMessages = async () => {
    failure = send('final check failed');
    return { timeout: true };
  };
  const result = await executeTool({ ...runtime, waitForMessages }, 'hub_wait',
    { channel: 'work', compact: true, ...args, cursor }, 'reader', null, { boundAgent: 'reader' });
  assert.equal(result.timeout, false);
  assert.equal(result.woke, true);
  assert.deepEqual(result.messages, [{ seq: failure.seq }]);
  assert.equal(result.roster, undefined);
});

function consumer(runtime, tokenId) {
  return (args = {}, name = 'hub_read', signal) => executeTool(runtime, name,
    { channel: 'work', compact: true, resume: true, ...args }, 'reader', signal, { boundAgent: 'reader', tokenId });
}

test('a scoped consumer acknowledges only a page offered to it, independently across reconnect and restart', async t => {
  const dir = mkTmp();
  const file = path.join(dir, 'room.sqlite');
  let db = new HubDB(file);
  t.after(() => { db.close(); rmSafe(dir); });
  db.upsertAgent({ id: 'reader' });
  db.ensureChannel('work');
  const token = () => db.createParticipantToken({ agent_id: 'reader' }).record.id;
  const id = token(), other = token();
  const send = body => db.postMessage({ channel: 'work', sender: 'writer', to: ['reader'], body });
  const one = send('first'), two = send('second');
  const read = (args, key = id) => consumer({ db, config: {} }, key)({ limit: 1, ...args });
  const first = await read();
  assert.equal(first.latest_seq, one.seq);
  assert.deepEqual(await read(), first);
  await assert.rejects(read({ cursor: first.cursor }, other), /offered/);
  const b = await read({}, other);
  assert.notEqual(b.cursor, first.cursor);
  await assert.rejects(read({ cursor: b.cursor }), /offered/);
  const next = await read({ cursor: first.cursor });
  assert.equal(next.latest_seq, two.seq);
  db.close();
  db = new HubDB(file);
  assert.deepEqual(await read(), next);
  assert.deepEqual(await read({ cursor: first.cursor }), next);
  assert.equal((await read({ cursor: next.cursor })).count, 0);
  await assert.rejects(read({ cursor: first.cursor }), /offered/);
  assert.equal((await read()).count, 0);
  assert.equal((await read({}, other)).latest_seq, one.seq);
  assert.equal(db.getChannelCursor('reader', 'work'), 0);
  assert.equal(db.getCursor('reader'), 0);
  db.editMessage(one.seq, { body: 'amended' });
  const amended = await read();
  assert.deepEqual([amended.changed, amended.count], [[one.seq], 0]);
  assert.deepEqual(await read(), amended, 'named again until the page is processed');
  assert.equal((await read({ cursor: amended.cursor })).changed, undefined);
});

test('consumer waits recheck access at delivery and never advance an unconfirmed page', async t => {
  const { runtime, db, send, use } = room(t);
  const id = db.createParticipantToken({ agent_id: 'reader' }).record.id;
  const read = consumer(runtime, id);
  const seed = send('one');
  const start = await read();
  assert.equal(start.latest_seq, seed.seq);
  const pending = read({ cursor: start.cursor }, 'hub_wait');
  assert.ok(runtime.getActiveWaiters().has('reader'));
  const last = send('late finding');
  const event = await pending;
  assert.equal(event.latest_seq, last.seq);
  assert.deepEqual((await read()).messages, event.messages);
  const waiting = read({ cursor: event.cursor }, 'hub_wait');
  db.revokeParticipantToken(id);
  send('after revocation');
  await assert.rejects(waiting, /credential/);
  await assert.rejects(read(), /credential/);
  await assert.rejects(use('hub_read', { channel: 'work', compact: true, resume: true }), /credential/);
  await assert.rejects(use('hub_read', { channel: 'work', resume: true }), /compact/);
  for (const args of [{ since_seq: 0 }, { query: 'finding' }, { resume: 'yes' }]) {
    await assert.rejects(read(args), /resume/i);
  }
  assert.equal(db.getChannelCursor('reader', 'work'), 0);
});

test('an HTTP client can resume a processed compact page on its own scoped connection', async t => {
  const { db, send, hub } = room(t);
  const { url } = await hub.listen();
  const { token } = db.createParticipantToken({ agent_id: 'reader' });
  const rpc = async cursor => {
    const response = await fetch(`${url}/mcp`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hub_read',
        arguments: { channel: 'work', compact: true, resume: true, cursor } } }),
    });
    const result = (await response.json()).result;
    assert.ok(!result.isError, result.content[0].text);
    return result.structuredContent;
  };
  const original = send('original');
  const a = await rpc();
  assert.equal(a.latest_seq, original.seq);
  assert.equal((await rpc(a.cursor)).count, 0);
  const latest = send('next');
  assert.deepEqual((await rpc()).messages.map(m => m.seq), [latest.seq]);
});

test('consumer conflicts, interrupted replies and failed writes cannot skip a delivery', async t => {
  const { runtime, db, send } = room(t);
  const id = db.createParticipantToken({ agent_id: 'reader' }).record.id;
  const read = consumer(runtime, id);
  const a = send('a');
  const b = send('b');
  const c = send('c');
  const [short, long] = await Promise.all([read({ limit: 1 }), read({ limit: 2 })]);
  assert.deepEqual(long.messages.map(m => m.seq), [a.seq, b.seq]);
  await assert.rejects(read({ cursor: short.cursor }), /offered/);
  db.db.exec("CREATE TEMP TRIGGER storage_full BEFORE INSERT ON compact_pages BEGIN SELECT RAISE(ABORT,'write failed'); END");
  await assert.rejects(read({ cursor: long.cursor }), /write failed/);
  db.db.exec('DROP TRIGGER storage_full');
  assert.deepEqual(await read({ limit: 2 }), long);
  const end = await read({ cursor: long.cursor });
  assert.deepEqual(end.messages.map(m => m.seq), [c.seq]);
  const cancel = new AbortController();
  const waiting = read({ cursor: end.cursor }, 'hub_wait', cancel.signal);
  cancel.abort();
  assert.ok((await waiting).aborted);
  const late = send('still required');
  assert.deepEqual((await read()).messages.map(m => m.seq), [late.seq]);
  const other = await read({ fields: ['seq'] });
  assert.deepEqual([other.refresh, other.messages], [true, [{ seq: late.seq }]], 'other fields go on from the same place');
  db.revokeParticipantToken(id);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM compact_pages').get().n, 0);
});

test('consumer waits return the initial roster and pick up peer messages without consuming self posts', async t => {
  const { runtime, db, send } = room(t);
  const read = consumer(runtime, db.createParticipantToken({ agent_id: 'reader' }).record.id);
  const first = await read({ mentions_only: false }, 'hub_wait');
  assert.ok(first.roster);
  assert.equal(first.count, 0);
  const args = { cursor: first.cursor, mentions_only: false };
  const pending = read(args, 'hub_wait');
  runtime.postAndBroadcast({ channel: 'work', sender: 'reader', body: 'my post', wake: false });
  const peer = send('room update', { to: [] });
  const next = await pending;
  assert.deepEqual(next.messages.map(m => m.seq), [peer.seq]);
  assert.deepEqual((await read(args)).messages, next.messages);
  assert.equal((await read({ mentions_only: false, cursor: next.cursor })).count, 0);
  db.setChannelMember('work', 'reader', 'kick');
  await assert.rejects(read({ mentions_only: false }), /allowed|removed/);
});
