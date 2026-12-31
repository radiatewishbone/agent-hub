import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { HubDB } from '../src/db.mjs';
import { Tasks } from '../src/tasks.mjs';
import { mkTmp, rmSafe } from './helpers/room.mjs';

const room = { workspace: 'default', channel: 'general' };
const owner = { localOwner: true };
const worker = { boundAgent: 'builder' };
const spec = { result: 'Fix the regression', criteria: 'Run the checks' };
function lab(t) {
  const root = mkTmp();
  let db, tasks;
  function open() {
    db?.close();
    db = new HubDB(path.join(root, 'room.db'));
    tasks = new Tasks({ db });
  }
  open();
  t.after(() => {
    db.close();
    rmSafe(root);
  });
  db.ensureChannel('general');
  db.ensureChannel('other');
  for (const id of ['builder', 'reader']) {
    db.upsertAgent({ id, status: 'online' });
    db.createParticipantToken({ agent_id: id });
  }
  const post = (args = {}) => db.postMessage({ sender: 'builder', channel: 'general', kind: 'proposal', body: 'Check the empty case', ...args });
  const read = (args = {}, actor = owner) => tasks.read({ ...room, ...args }, actor);
  const get = (id) => read({ id }).task;
  const list = (args = {}) => read({ sources: '1', ...args });
  const source = (seq) => {
    const { stamp } = list({ source_seq: seq }).sources[0];
    return { seq, stamp };
  };
  const issue = (action, id, args = {}, actor = owner) => {
    const task = id && get(id);
    return tasks.command({ ...room, id, revision: task?.revision, owner_uid: task?.uid, action, op: randomUUID(), ...args }, actor);
  };
  return { get db() { return db; }, post, read, list, source, get, issue, open };
}

test('proposals are suggestions only, paged without claiming, deciding or creating a task', (t) => {
  const { db, post, read, list } = lab(t);
  const all = Array.from({ length: 12 }, () => post().seq).reverse();
  post({ channel: 'other' });
  post({ kind: 'chat' });
  const question = post({ kind: 'chat', sender: 'human', to: ['builder', 'reader'], meta: { compare: true, blind_compare: true } });
  const hidden = post({ reply_to: question.seq });
  assert.equal(hidden.meta.blind_sealed, true);
  for (const message of [question, hidden]) assert.throws(() => list({ source_seq: message.seq }), { status: 404 });
  db.deleteMessage(post().seq);
  db.decideProposal(post().seq, { decision: 'approved' });
  const first = list();
  assert.deepEqual(first.sources.map((s) => s.seq), all.slice(0, 10));
  const next = list({ before: first.next_before });
  assert.deepEqual(next.sources.map((s) => s.seq), all.slice(10));
  assert.equal(next.next_before, null);
  assert.equal(read().tasks.length, 0);
  assert.throws(() => read({ sources: '1' }, worker), { status: 403 });
  assert.throws(() => list({ before: -1 }), { status: 400 });
  assert.equal(list().sources[0].status, 'pending');
});

test('an offer binds the exact version once, within the same room and owner transaction', async (t) => {
  const { db, post, list, source, issue, get, read } = lab(t);
  const { seq } = post();
  const old = source(seq);
  db.editMessage(seq, { body: 'SOURCE_ONLY' });
  await assert.rejects(issue('offer', null, { ...spec, source: old }), { status: 409 });
  const ref = source(seq);
  await assert.rejects(issue('offer', null, { ...spec, source: ref, channel: 'other' }), { status: 409 });
  await assert.rejects(issue('offer', null, { ...spec, source: ref }, worker), { status: 403 });
  const op = randomUUID();
  const offer = () => issue('offer', null, { ...spec, op, source: ref });
  const { id } = await offer();
  const { since } = read();
  assert.equal(list().sources.length, 0);
  assert.equal(list({ source_seq: seq }).sources[0].task_id, id);
  assert.equal(get(id).source.revision, 1);
  assert.equal(get(id).owner, null);
  assert.doesNotMatch(JSON.stringify(get(id)), /SOURCE_ONLY/);
  await assert.rejects(issue('offer', null, { ...spec, source: ref }), { status: 409 });
  assert.equal(read().tasks.length, 1);
  db.decideProposal(seq, { decision: 'approved' });
  const approved = source(seq);
  db.decideProposal(seq, { decision: 'changes_requested' });
  db.decideProposal(seq, { decision: 'approved' });
  db.decideProposal(seq, { decision: 'approved' });
  assert.equal((await offer()).id, id);
  const changed = read({ since }).tasks;
  assert.equal(changed.length, 1);
  assert.equal(changed[0].source.changed, true);
  assert.equal(get(id).history.filter((h) => h.action === 'source-changed').length, 3);
  assert.deepEqual(get(id).source.changes.map((c) => c.note), [
    'Message #' + seq + ' · approved',
    'Message #' + seq + ' · changes_requested',
    'Message #' + seq + ' · approved',
  ]);
  await assert.rejects(issue('ack-source', id, { source: approved }), { status: 409 });
  await issue('ack-source', id, { source: source(seq) });
  assert.equal(get(id).source.changed, false);
});

test('chat linkage follows a handoff without granting it, even after an edit, deletion and reopen', async (t) => {
  const h = lab(t);
  const { seq } = h.post({ kind: 'chat', to: ['reader'] });
  const { id } = await h.issue('offer', null, spec);
  const ref = h.source(seq);
  await h.issue('accept', id, {}, worker);
  await assert.rejects(h.issue('link', id, { source: ref, revision: 1, owner_uid: null }), { status: 409 });
  await assert.rejects(h.issue('link', id, { source: ref }, worker), { status: 403 });
  const linkedRevision = h.get(id).revision;
  await h.issue('link', id, { source: ref });
  assert.equal(h.get(id).owner, 'builder');
  h.db.editMessage(seq, { body: 'Read this change' });
  assert.equal(h.get(id).attention_for, 'builder');
  await h.issue('transfer', id, { target: 'reader' });
  h.open();
  assert.equal(h.get(id).attention_for, 'reader');
  assert.equal(h.get(id).owner, null);
  await h.issue('accept', id, {}, { boundAgent: 'reader' });
  assert.equal(h.get(id).attention_for, 'reader');
  const old = h.source(seq);
  h.db.deleteMessage(seq);
  h.open();
  const task = h.get(id);
  assert.equal(task.source.changed, true);
  assert.equal(task.source.unavailable, true);
  assert.equal(task.owner, 'reader');
  assert.equal(task.source.revision, linkedRevision);
  assert.throws(() => h.list({ source_seq: seq }), { status: 404 });
  await assert.rejects(h.issue('ack-source', id, { source: old }), { status: 409 });
  await h.issue('ack-source', id, { source: { seq, stamp: task.source.stamp } });
  assert.equal(h.get(id).source.changed, false);
  assert.equal(h.get(id).owner, 'reader');
});

test('one logical edit creates one notice and acknowledgment covers only the displayed page', async (t) => {
  const h = lab(t);
  const { seq } = h.post({ kind: 'chat' });
  const { id } = await h.issue('offer', null, { ...spec, source: h.source(seq) });
  h.db.editMessage(seq, { body: 'Ask @all now' });
  const first = h.get(id);
  assert.equal(first.history.filter((e) => e.action === 'source-changed').length, 1);
  assert.equal(first.updated, first.history.at(-1).at);
  for (let i = 0; i < 20; i++) h.db.editMessage(seq, { body: 'Revision ' + i });
  const { changes, more } = h.get(id).source;
  assert.equal(changes.length, 20);
  assert.equal(more, true);
  const source = h.source(seq);
  await h.issue('ack-source', id, { source });
  h.open();
  const rest = h.get(id).source;
  assert.equal(rest.changes.length, 1);
  assert.equal(rest.more, false);
  await assert.rejects(h.issue('ack-source', id, { source }), { status: 409 });
  await h.issue('ack-source', id, { source: h.source(seq) });
  assert.equal(h.get(id).source.changed, false);
});

test('a directed offer stays with its intended instance until acceptance or explicit refusal', async (t) => {
  const h = lab(t);
  const { id } = await h.issue('offer', null, { ...spec, target: 'builder' });
  h.open();
  const task = h.read({ id }, worker).task;
  assert.equal(task.attention_for, 'builder');
  assert.equal(task.owner, null);
  await h.issue('decline', id, { note: 'No capacity' }, worker);
  assert.equal(h.get(id).attention_for, h.db.defaultHuman);
  assert.equal(h.get(id).target, null);
});
