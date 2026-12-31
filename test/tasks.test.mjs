import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { runnerRoom, until } from './helpers/runner-room.mjs';
import { HubDB } from '../src/db.mjs';
import { detector } from './helpers/grants.mjs';
import { Tasks } from '../src/tasks.mjs';

const room = { workspace: 'default', channel: 'general' };
const human = { localOwner: true },
  one = { boundAgent: 'worker1' },
  two = { boundAgent: 'worker2' };
async function setup(t, size = 6, endpoint) {
  const r = await runnerRoom(size, false, endpoint);
  t.after(r.close);
  const {
    db,
    runtime: { tasks },
  } = r.hub;
  db.ensureChannel(room.channel);
  const get = (id) => {
    const { workspace, channel } = tasks.task(id);
    return tasks.read({ workspace, channel, id }, human).task;
  };
  const issue = async (actor, action, id, extra = {}) => {
    const task = id && get(id);
    return await tasks.command(
      {
        workspace: task?.workspace ?? room.workspace,
        channel: task?.channel ?? room.channel,
        id,
        op: randomUUID(),
        action,
        revision: task?.revision,
        owner_uid: task?.uid,
        generation: task?.lease?.generation,
        ...extra,
      },
      actor,
    );
  };
  const offer = async (extra = {}) =>
    (await issue(human, 'offer', undefined, { result: 'Prove ownership', criteria: 'Pass all checks', ...extra })).id;
  return { ...r, db, tasks, get, issue, offer };
}

test('two SQLite writers at a barrier, replay after reopen and conflict on reused operation', async (t) => {
  const { db, offer, get } = await setup(t);
  const id = await offer(),
    signal = new SharedArrayBuffer(4);
  const requests = [one, two].map((auth, i) => ({
    auth,
    command: { ...room, op: `accept${i}`, action: 'accept', revision: 1, owner_uid: null, id },
  }));
  const workers = requests.map(
    (request) =>
      new Worker(new URL('./fixtures/task-writer.mjs', import.meta.url), { workerData: { ...request, signal, file: db.dbPath } }),
  );
  const done = workers.map((w) => once(w, 'exit'));
  await until(() => Atomics.load(new Int32Array(signal), 0) === 2);
  const results = workers.map((w) => once(w, 'message').then(([reply]) => reply));
  Atomics.store(new Int32Array(signal), 0, 3);
  Atomics.notify(new Int32Array(signal), 0);
  const replies = await Promise.all(results);
  await Promise.all(done);
  assert.equal(replies.filter((r) => r.ok).length, 1);
  assert.equal(replies.filter((r) => r.error === 409).length, 1);
  const index = replies.findIndex((r) => r.ok),
    { auth, command } = requests[index];
  assert.equal(get(id).owner, auth.boundAgent);
  const reopened = new HubDB(db.dbPath);
  t.after(() => reopened.close());
  const tasks = new Tasks({ db: reopened });
  assert.deepEqual(await tasks.command(command, auth), replies[index]);
  await assert.rejects(async () => await tasks.command({ ...command, note: 'edited' }, auth), /different command/);
  assert.equal(get(id).history.length, 2);
});

test('obsolete queue never dispatches; late evidence survives verified closure', async (t) => {
  const { runner, tasks, issue, get, offer } = await setup(t, 12);
  const id = await offer();
  runner.pause();
  await issue(one, 'accept', id);
  const { run } = await issue(one, 'start', id);
  await issue(human, 'supersede', id, { target: 'worker2', result: 'Check exact base instead SCOPED_TASK_TEXT' });
  assert.equal(tasks.attempt(run).dispatched, null);
  assert.equal(tasks.stop(run).outcome, 'stopped');
  await issue(two, 'accept', id);
  const replacement = await issue(two, 'start', id);
  runner.resume();
  await until(() => tasks.attempt(replacement.run).terminal);
  assert.equal(tasks.attempt(replacement.run).outcome, 'done');
  assert.match(get(id).history.at(-1).note, /Check exact base instead/);
  assert.equal(get(id).status, 'working');
  await assert.rejects(async () => await issue(one, 'submit', id, { note: 'late success' }), /permitted/);
  await issue(two, 'submit', id, { note: 'result' });
  await issue(human, 'complete', id, { note: 'tested' });
  await issue(one, 'finding', id, { run, note: 'Late finding: second file absent at zero' });
  const current = tasks.read({ ...room, id }, two).task;
  assert.equal(current.risks, 1);
  assert.equal(current.status, 'completed');
  assert.match(current.history.at(-1).note, /second file/);
  await assert.rejects(async () => await issue(one, 'claim', id), /permitted/);
  assert.equal(tasks.authorized(run), false);
});

test('acknowledged interrupt is not proof, costs settle once, sibling untouched', async (t) => {
  const { runner, tasks, issue, get, offer, send } = await setup(t);
  const id = await offer({ result: 'SLOW' });
  await issue(one, 'accept', id);
  const { run } = await issue(one, 'start', id);
  const ctx = await until(() => runner.agents.get('worker1').current?.turnSent && runner.agents.get('worker1').current);
  let calls = 0;
  ctx.session.interrupt = () => {
    calls++;
    return true;
  };
  send('worker1', 'Check sibling');
  await issue(human, 'stop', id, { run });
  await issue(human, 'stop', id, { run });
  assert.ok(tasks.stop(run).acknowledged);
  assert.equal(tasks.stop(run).effective, null);
  assert.equal(calls, 1);
  await until(() => tasks.attempt(run).terminal);
  assert.equal(tasks.stop(run).outcome, 'finished despite stop');
  assert.equal(get(id).risks, 1);
  assert.equal(get(id).history.filter((x) => x.action === 'late evidence').length, 1);
  await until(() => runner.store.history().filter((r) => r.status === 'done').length === 2);
  assert.ok(runner.store.history().find((row) => row.id === run).accounting);
  assert.equal(runner.db.db.prepare("SELECT count(*) n FROM runner_usage WHERE agent_id='worker1'").get().n, 2);
  assert.equal(await runner.cancelRun(run), false);
});

test('invalidate obsolete approval and observe effective interruption', async (t) => {
  const { runner, issue, tasks, offer } = await setup(t);
  const id = await offer({ result: 'NEED_APPROVAL: echo one' });
  await issue(one, 'accept', id);
  const { run } = await issue(one, 'start', id);
  const approval = await until(() => [...runner.pendingApprovals.keys()][0]);
  await issue(human, 'cancel', id);
  assert.throws(() => runner.decideApproval(approval, { decision: 'allow' }), /already|obsolete|expired/);
  await until(() => tasks.attempt(run).terminal);
  assert.equal(tasks.authorized(run), false);
  assert.ok(
    tasks.stop(run).effective || tasks.stop(run).outcome === 'unresolved' || tasks.stop(run).outcome === 'finished despite stop',
  );
});

function repo(r, workspace = 'default') {
  const cwd = path.join(r.root, workspace === 'default' ? 'project' : workspace);
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('commit', '-q', '--allow-empty', '-m', 'initial');
  r.db.updateWorkspace(workspace, { cwd });
  return { cwd, base: git('rev-parse', 'HEAD'), paths: ['src/lib/../file.js'] };
}

test('same owner ABA, force, path overlap, presence, dirty release and expired hold', async (t) => {
  const r = await setup(t),
    { offer, issue, get, db } = r;
  const { cwd, base, paths } = repo(r);
  const id = await offer({ paths, base });
  await issue(one, 'accept', id);
  const old = await issue(one, 'claim', id);
  await issue(one, 'release', id);
  const next = await issue(one, 'claim', id);
  assert.ok(next.generation > old.generation);
  for (const action of ['renew', 'release'])
    await assert.rejects(async () => await issue(one, action, id, { generation: old.generation }), /generation/);
  const expires = get(id).lease.expires;
  db.renewAgentLeases('worker1', { forceCheck: true });
  assert.equal(get(id).lease.expires, expires);
  assert.throws(() => db.claim({ owner: 'worker2', target: 'else', paths: ['./src'], force: true }), /Protected/);
  const second = await offer({ base, paths: ['src'] });
  await issue(two, 'accept', second);
  await assert.rejects(async () => await issue(two, 'claim', second), /conflict/);
  db.db.prepare('UPDATE task_leases SET expires=0 WHERE generation=?').run(next.generation);
  assert.equal(get(id).can_write, false);
  await assert.rejects(async () => await issue(two, 'claim', second), /conflict/);
  await issue(human, 'reconcile', id, { confirm: true, note: 'inspected, stopped' });
  await issue(two, 'claim', second);
  fs.writeFileSync(path.join(cwd, 'work'), 'untouched');
  await assert.rejects(async () => await issue(two, 'release', second), /Dirty/);
  await issue(human, 'transfer', second, { target: 'worker1' });
  await assert.rejects(async () => await issue(one, 'accept', second), /held/);
  assert.equal(fs.readFileSync(path.join(cwd, 'work'), 'utf8'), 'untouched');
});

test('fresh tool-free challenge exposes no Hub mutation capability', async (t) => {
  const requests = [];
  const provider = http.createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    requests.push(JSON.parse(data));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'check',
        choices: [{ message: { content: 'Reproduced at zero.' } }],
        usage: { prompt_tokens: 12, completion_tokens: 4 },
      }),
    );
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => provider.close());
  const { offer, issue, tasks, get, runner } = await setup(t, 6, `http://127.0.0.1:${provider.address().port}/v1`);
  const id = await offer();
  await issue(one, 'accept', id);
  runner.pause();
  const { run } = await issue(human, 'probe', id, { target: 'reviewer', note: 'Check zero independently' });
  for (let i = 0; i < 6; i++) await issue(one, 'finding', id, { note: 'Later finding ' + i });
  runner.resume();
  await until(() => tasks.attempt(run).terminal);
  assert.equal(requests.length, 1);
  assert.ok(!requests[0].tools?.length);
  const prompt = requests[0].messages.at(-1).content;
  assert.match(prompt, /Check zero independently/);
  const assignment = JSON.parse(prompt.slice(prompt.indexOf('{')));
  for (const key of ['investigation', 'deliverable', 'stop', 'advisory_seconds']) assert.ok(!(key in assignment));
  assert.equal(get(id).owner, 'worker1');
  assert.equal(get(id).risks, 7);
  assert.equal(get(id).history.at(-1).note, 'Reproduced at zero.');
  assert.equal(get(id).can_write, false);
});

test('scoped REST/MCP conflict, privacy and reclaimed handle', async (t) => {
  const { offer, get, db, url, runner } = await setup(t);
  const id = await offer();
  const { token } = db.createParticipantToken({ agent_id: 'worker1' });
  const request = (endpoint, payload) =>
    fetch(url + endpoint, {
      method: payload ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  const args = { ...room, id, op: 'accept', revision: 1, owner_uid: null, action: 'accept' };
  const accepted = await request('/api/tasks', args);
  assert.equal(accepted.status, 200, await accepted.text());
  const stale = await request('/api/tasks', { ...args, op: 'another' });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).current.owner, 'worker1');
  const rpc = await request('/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'hub_task', arguments: { ...room, id } },
  });
  assert.match(await rpc.text(), /Prove ownership/);
  db.ensureChannel('other');
  assert.equal((await request(`/api/tasks?channel=other&workspace=default&id=${id}`)).status, 404);
  assert.equal((await request(`/api/tasks?channel=general&workspace=other&id=${id}`)).status, 404);
  const uid = get(id).uid;
  runner.deleteAgent('worker1');
  runner.createAgent({
    id: 'worker1',
    reclaim: true,
    provider: 'codex',
    model: 'gpt-5.4',
    command: [process.execPath, path.resolve(import.meta.dirname, 'fixtures/fake-codex.mjs')],
  });
  assert.notEqual(db.currentInstanceUid('worker1'), uid);
  assert.equal((await request('/api/tasks?channel=general&workspace=default')).status, 403);
});

test('additive upgrade, retention and separate backup rollback', async (t) => {
  const { root } = await setup(t);
  const file = path.join(root, 'legacy.sqlite');
  const db = new HubDB(file);
  db.ensureChannel('general');
  db.db.exec(`DROP TRIGGER task_channel_move; DROP TRIGGER task_channel_delete; DROP TABLE tasks; DROP TABLE task_events;
    DROP TRIGGER task_retire; DROP TRIGGER task_detach; DROP TABLE task_participants; DROP TABLE task_attempts; DROP TABLE task_credentials; DROP TABLE task_leases; DROP TABLE run_stops; DELETE FROM hub_meta WHERE key LIKE 'schema_ver_%'; PRAGMA user_version=12`);
  db.close();
  fs.copyFileSync(file, file + '.bak');
  const upgraded = new HubDB(file);
  const tasks = new Tasks({ db: upgraded });
  const { id } = await tasks.command({ ...room, op: 'upgrade', action: 'offer', result: 'persist', criteria: 'restart' }, human);
  upgraded.close();
  const reopened = new HubDB(file);
  assert.equal(new Tasks({ db: reopened }).task(id).result, 'persist');
  reopened.close();
  const old = new DatabaseSync(file + '.bak', { readOnly: true });
  assert.equal(old.prepare('pragma user_version').get().user_version, 12);
  assert.equal(old.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='tasks'").get().n, 0);
  old.close();
});

test('stop before send and while publishing, no fallback to a sibling session', async (t) => {
  const { runner, issue, tasks, offer, get } = await setup(t);
  for (const hook of ['onBeforeTurn', 'onAfterTurn']) {
    const barrier = Promise.withResolvers(),
      ready = Promise.withResolvers();
    const original = runner[hook];
    runner[hook] = async () => {
      ready.resolve();
      return barrier.promise;
    };
    const id = await offer();
    await issue(one, 'accept', id);
    const { run } = await issue(one, 'start', id);
    await ready.promise;
    try {
      await issue(human, 'stop', id, { run });
      assert.equal(tasks.stop(run).effective, null);
      assert.equal(!!tasks.attempt(run).dispatched, hook === 'onAfterTurn');
    } finally {
      barrier.resolve();
      runner[hook] = original;
    }
    await until(() => tasks.attempt(run).terminal);
    assert.equal(tasks.stop(run).outcome, hook === 'onBeforeTurn' ? 'stopped' : 'finished despite stop');
    assert.equal(get(id).status, 'working');
    await assert.rejects(async () => await issue(human, 'stop', id, { run }), /matching/);
  }
});

test('rollback, crash around enqueue, dispatch and evidence publication never replay', async (t) => {
  const { runner, tasks, issue, get, offer, db } = await setup(t);
  const id = await offer();
  await issue(one, 'accept', id);
  const start = { ...room, id, op: 'reservation', action: 'start', owner_uid: get(id).uid, revision: 2 };
  db.db.exec(`CREATE TEMP TRIGGER fail_write BEFORE INSERT ON task_events BEGIN SELECT RAISE(ABORT,'cut before commit'); END`);
  await assert.rejects(async () => await tasks.command(start, one), /cut before commit/);
  assert.equal(runner.store.history().length, 0);
  assert.equal(get(id).revision, 2);
  db.db.exec('DROP TRIGGER fail_write');
  const original = runner.enqueueTask;
  let calls = 0;
  runner.enqueueTask = () => {
    calls++;
    throw Error('cut after commit');
  };
  await assert.rejects(async () => await tasks.command(start, one), /cut after commit/);
  const restart = () => {
    const connection = new HubDB(db.dbPath);
    try {
      new Tasks({ db: connection }).recover();
    } finally {
      connection.close();
    }
  };
  restart();
  const receipt = await tasks.command(start, one);
  assert.equal(tasks.attempt(receipt.run).outcome, 'not_started');
  assert.equal(calls, 1);
  runner.enqueueTask = () => {}; // lose the volatile queue
  const queued = await issue(one, 'start', id);
  restart();
  assert.equal(tasks.attempt(queued.run).outcome, 'not_started');
  runner.enqueueTask = ({ reserved }) => tasks.dispatch(reserved.id, '');
  const dispatched = await issue(one, 'start', id);
  restart();
  restart();
  assert.match(tasks.attempt(dispatched.run).outcome, /unknown/);
  assert.equal(get(id).history.filter((e) => e.action === 'recovery required' && e.run === dispatched.run).length, 1);
  await issue(human, 'supersede', id);
  await assert.rejects(async () => await issue(two, 'accept', id), /outstanding/);
  await issue(human, 'reconcile', id, { run: dispatched.run, confirm: true, note: 'Isolated and inspected' });
  runner.enqueueTask = original;
  await issue(two, 'accept', id);
  const fresh = await issue(two, 'start', id);
  await until(() => tasks.attempt(fresh.run).terminal);
  restart();
  tasks.finish(fresh.run, 'done', 'duplicate');
  db.db.exec('DELETE FROM runner_runs;');
  assert.equal(get(id).history.filter((e) => e.run === fresh.run && e.action === 'done').length, 1);
  assert.equal(get(id).attempts.length, 4);
});

test('shared readers, Git worktree mismatch, scope checks and live renewal', async (t) => {
  const r = await setup(t);
  const { db, offer, issue, get, tasks, runner } = r;
  const { base, cwd } = repo(r),
    paths = ['src'];
  const shared = await offer({ base, paths, mode: 'shared' }),
    other = await offer({ base, paths, mode: 'shared' });
  await issue(one, 'accept', shared);
  await issue(two, 'accept', other);
  await issue(one, 'claim', shared);
  await issue(two, 'claim', other);
  assert.equal(get(shared).can_write, false);
  await issue(one, 'release', shared);
  await issue(two, 'release', other);
  const id = await offer({ base, paths, result: 'SLOW' });
  await issue(one, 'accept', id);
  await issue(one, 'claim', id);
  const wt = path.join(r.root, 'linked');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('worktree', 'add', '-q', '--detach', wt, base);
  db.setChannelWorktree({ channel: 'general', worktree_id: 'linked', worktree_path: wt });
  const { run } = await issue(one, 'start', id);
  await until(() => tasks.attempt(run).dispatched || tasks.attempt(run).terminal);
  assert.equal(tasks.attempt(run).checkout, base);
  await issue(one, 'inspect', id, { run, inspected: base });
  const expires = get(id).lease.expires;
  await issue(one, 'renew', id, { note: 'Checking src' });
  assert.ok(get(id).lease.expires > expires);
  const edit = async (target) => tasks.permits(run, 'file_change', { paths: [target] }, await tasks.inspectRun(run));
  assert.equal(await edit('src/sub/file'), true);
  assert.equal(await edit('src/../outside'), false);
  assert.equal(await edit(path.join(cwd, 'src/file')), false);
  assert.throws(() => db.guardTaskIntegration('default'), /outstanding/);
  await until(() => tasks.attempt(run).terminal);
  assert.equal(await edit('src/file'), false);
  await assert.rejects(async () => await issue(one, 'renew', id, { note: 'idle' }), /execution/);
  git('-C', wt, 'commit', '--allow-empty', '-qm', 'changed');
  const actual = git('-C', wt, 'rev-parse', 'HEAD');
  const mismatch = await issue(one, 'start', id);
  await until(() => tasks.attempt(mismatch.run).terminal);
  assert.equal(tasks.attempt(mismatch.run).dispatched, null);
  assert.equal(tasks.attempt(mismatch.run).checkout, actual);
  assert.notEqual(actual, base);
  assert.equal(git('-C', wt, 'rev-parse', 'HEAD'), actual);
  assert.equal(get(id).lease.held, true);
  assert.equal(runner.store.getRun(mismatch.run).status, 'error');
});

test('dependency and visibility gates, scoped export and secret redaction', async (t) => {
  const { offer, get, issue, tasks, db, url, token } = await setup(t);
  const id = await offer({ result: 'PRIVATE_TASK_TEXT' }),
    child = await offer({ dependencies: [id] });
  await assert.rejects(async () => await issue(human, 'supersede', id, { dependencies: [child] }), /cycle/);
  await assert.rejects(async () => await offer({ dependencies: ['absent'] }), /Unknown/);
  await issue(two, 'accept', child);
  await assert.rejects(async () => await issue(two, 'submit', child, { note: 'skip' }), /Prerequisites/);
  await issue(one, 'accept', id);
  await issue(one, 'submit', id, { note: 'proof' });
  await issue(human, 'complete', id, { note: 'verified' });
  assert.deepEqual(get(child).blocked, []);
  const secret = 'sk-' + 'X'.repeat(54);
  await issue(one, 'finding', id, { note: `credential ${secret}` });
  assert.ok(!JSON.stringify(get(id)).includes(secret));
  const exportRoom = async (credential) => {
    const res = await fetch(url + '/api/transcript?format=json&channel=general&usage=1', {
      headers: { authorization: `Bearer ${credential}` },
    });
    assert.equal(res.status, 200);
    return res.text();
  };
  const data = await exportRoom(token);
  assert.match(data, /task_status/);
  assert.doesNotMatch(data, /PRIVATE_TASK_TEXT/);
  assert.doesNotMatch(
    await exportRoom(db.createParticipantToken({ agent_id: 'worker1' }).token),
    /task_status|PRIVATE_TASK_TEXT/,
  );
  db.setChannelMembersRestricted('general', true);
  assert.throws(() => tasks.read({ ...room, id }, one), /membership/);
  assert.equal(get(child).current, false);
  db.db.exec("UPDATE channels SET archived=1 WHERE name='general'");
  assert.throws(() => get(child), /unavailable/);
});

test('an issuing worker cannot keep supervisor rights after handing off', async (t) => {
  const { issue, get } = await setup(t);
  const { id } = await issue(one, 'offer', undefined, { result: 'Separate roles', criteria: 'Independent verification' });
  await issue(one, 'accept', id);
  await issue(one, 'transfer', id, { target: 'worker2' });
  await issue(two, 'accept', id);
  await issue(two, 'submit', id, { note: 'Independent test passed' });
  for (const action of ['complete', 'supersede', 'cancel']) {
    await assert.rejects(async () => await issue(one, action, id, { note: 'I issued it' }), /Not permitted/);
  }
  await issue(human, 'complete', id, { note: 'Checked' });
  assert.equal(get(id).status, 'completed');
});

test('Revoked start credential cannot dispatch, renew authority or publish trusted evidence', async (t) => {
  const { db, tasks, runner, offer, issue, get } = await setup(t);
  const id = await offer({ result: 'SLOW' });
  await issue(one, 'accept', id);
  const credential = () => ({ ...one, tokenId: db.createParticipantToken({ agent_id: one.boundAgent }).record.id });
  runner.pause();
  const a = credential(),
    b = credential();
  const old = await issue(a, 'start', id);
  db.revokeParticipantToken(a.tokenId);
  assert.equal(tasks.authorized(old.run), false);
  runner.resume();
  await until(() => tasks.attempt(old.run).terminal);
  assert.equal(tasks.attempt(old.run).dispatched, null);
  const next = await issue(b, 'start', id);
  await until(() => tasks.attempt(next.run).dispatched);
  db.revokeParticipantToken(b.tokenId);
  assert.equal(tasks.authorized(next.run), false);
  await until(() => tasks.attempt(next.run).terminal);
  assert.equal(get(id).history.at(-1).action, 'late evidence');
  assert.equal(get(id).status, 'working');
});

test('Linked and symlinked absolute legacy paths protect the same project in both directions', async (t) => {
  const r = await setup(t),
    { issue, offer, db } = r;
  const { cwd, base } = repo(r),
    alias = path.join(r.root, 'alias'),
    wt = path.join(r.root, 'other');
  fs.symlinkSync(cwd, alias, 'dir');
  execFileSync('git', ['worktree', 'add', '-q', '--detach', wt, base], { cwd });
  const id = await offer({ paths: ['src'], base });
  await issue(one, 'accept', id);
  await issue(one, 'claim', id);
  for (const root of [alias, wt])
    assert.throws(
      () => db.claim({ owner: 'worker2', target: 'legacy', force: true, paths: [path.join(root, 'src', 'future')] }),
      /Protected/,
    );
  await issue(one, 'release', id);
  db.claim({ owner: 'worker2', target: 'legacy', paths: [path.join(alias, 'src', 'future')] });
  await assert.rejects(async () => await issue(one, 'claim', id), /conflict/);
});

// Hold the real session detach. A source change arms a restart without
// replacing the room's stored session or forcing a synthetic pressure value.
async function holdRestart(t) {
  const { runner, send, db } = await setup(t);
  const st = runner.agents.get('worker1');
  runner.setMemoryPressurePolicy({ concurrencyCap: 1 });
  const { message } = send('worker1', 'Original request');
  await until(() => runner.store.history()[0]?.ended_at && !st.current && !st.finalizing);
  db.pinMessage(message.seq, true);
  const gate = Promise.withResolvers();
  const stop = st.session.stop.bind(st.session);
  st.session.stop = async () => {
    await gate.promise;
    return stop();
  };
  return { runner, send, st, gate };
}

test('Precompaction holds the existing slot; targeted cancellation never sends or strands siblings', async (t) => {
  const { runner, send, st, gate } = await holdRestart(t);
  send('worker1', 'Do not start');
  const { run_id: run } = await until(() => st.precompacting);
  try {
    send('worker2', 'Sibling');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runner.agents.get('worker2').current, null);
    assert.equal(runner.execution().slots.find((s) => s.provider === 'codex').occupied, 1);
    assert.equal(await runner.cancelRun(run), true);
  } finally {
    gate.resolve();
  }
  await until(() => runner.store.history().every((r) => r.ended_at));
  assert.equal(runner.store.getRun(run).execution_at, null);
  assert.equal(runner.store.history().find((r) => r.agent_id === 'worker2').status, 'done');
});

test('Revocation holds an existing grant even if a different live token belongs to the owner', async (t) => {
  const r = await setup(t),
    { issue, offer, db, get } = r;
  const { base, paths } = repo(r),
    id = await offer({ base, paths });
  await issue(one, 'accept', id);
  const a = db.createParticipantToken({ agent_id: one.boundAgent }).record.id;
  await issue({ ...one, tokenId: a }, 'claim', id);
  assert.equal(get(id).can_write, true);
  db.revokeParticipantToken(a);
  const b = { ...one, tokenId: db.createParticipantToken({ agent_id: one.boundAgent }).record.id };
  assert.equal(get(id).can_write, false);
  assert.equal(get(id).lease.held, true);
  await assert.rejects(async () => await issue(b, 'start', id), /revoked/);
  await issue(human, 'reconcile', id, { confirm: true, note: 'Preserved checkout' });
  await issue(b, 'claim', id);
  assert.equal(get(id).can_write, true);
});

test('Removing and restoring room membership cannot resurrect a grant or delayed callback', async (t) => {
  const r = await setup(t),
    { issue, offer, tasks, db, get, runner } = r;
  const { base, paths, cwd } = repo(r);
  runner.updateAgent('worker1', { cwd });
  const id = await offer({ base, paths, result: 'SLOW' });
  await issue(one, 'accept', id);
  await issue(one, 'claim', id);
  const { run } = await issue(one, 'start', id);
  await until(() => tasks.attempt(run).dispatched);
  db.setChannelMember('general', 'worker1', 'kick');
  assert.throws(() => tasks.read({ ...room, id }, one), /membership/);
  db.setChannelMember('general', 'worker1', 'add');
  assert.equal(tasks.authorized(run), false);
  assert.equal(get(id).can_write, false);
  await until(() => tasks.attempt(run).terminal);
  assert.equal(get(id).history.at(-1).action, 'late evidence');
});

test('REST integration checks the actual fallback checkout, not only the requested session', async (t) => {
  const r = await setup(t),
    { db, offer, issue, url, token } = r;
  const { base, paths } = repo(r),
    id = await offer({ base, paths });
  await issue(one, 'accept', id);
  await issue(one, 'claim', id);
  db.createWorkspace({ name: 'Empty', id: 'empty' });
  const login = await fetch(url + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0], 'content-type': 'application/json' };
  for (const workspace_id of ['missing', 'empty']) {
    const response = await fetch(url + '/api/worktrees/nonexistent/merge', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspace_id }),
    });
    assert.equal(response.status, 409, await response.text());
  }
  const other = path.join(r.root, 'unrelated');
  fs.mkdirSync(other);
  execFileSync('git', ['init', '-q'], { cwd: other });
  db.updateWorkspace('empty', { cwd: other });
  assert.doesNotThrow(() => db.guardTaskIntegration('empty', other));
});

test('A pending ordinary file approval must not cross a newer task grant', async (t) => {
  const r = await setup(t),
    { issue, offer, runner, send } = r;
  const { base, cwd } = repo(r);
  runner.updateAgent('worker2', { cwd });
  send('worker2', 'EDIT_FILE: src/example.js');
  const approval = await until(() => [...runner.pendingApprovals.keys()][0]);
  const id = await offer({ base, paths: ['src'] });
  await issue(one, 'accept', id);
  await issue(one, 'claim', id);
  assert.throws(() => runner.decideApproval(approval, { decision: 'allow' }), /task scope/i);
  runner.decideApproval(approval, { decision: 'deny' });
});

test('Repeated open finding counts do not authorize a stale resolution', async (t) => {
  const { issue, get, offer } = await setup(t);
  const id = await offer();
  await issue(one, 'accept', id);
  await issue(one, 'finding', id, { note: 'A' });
  const stale = { note: 'Reviewed A', risks: 1, evidence_seq: get(id).history.at(-1).seq };
  await issue(human, 'resolve', id, stale);
  await issue(one, 'finding', id, { note: 'B' });
  await assert.rejects(async () => await issue(human, 'resolve', id, stale), /findings/);
  assert.equal(get(id).risks, 1);
  await assert.rejects(async () => await issue(human, 'resolve', id, { note: 'Reviewed A', risks: 1 }), /findings/);
  await issue(human, 'resolve', id, { note: 'Reviewed B', risks: 1, evidence_seq: get(id).history.at(-1).seq });
});

test('Cancellation during an ordinary managed tool call blocks its delayed post and next provider round', async (t) => {
  let calls = 0;
  const provider = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      /* drain */
    }
    calls++;
    const message = {
      tool_calls: [
        {
          id: 'one',
          type: 'function',
          function: { name: 'hub_post', arguments: JSON.stringify({ body: 'late post', channel: 'general' }) },
        },
      ],
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'only', choices: [{ message }], usage: { prompt_tokens: 23, completion_tokens: 2 } }));
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => provider.close());
  const { runner, send, db, tasks } = await setup(t, 6, `http://127.0.0.1:${provider.address().port}/v1`);
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  runner.onBeforeTurn = async () => {
    const { session } = runner.agents.get('worker1').current;
    const execute = session.toolExecutor;
    session.toolExecutor = async (...args) => {
      entered.resolve();
      await release.promise;
      return execute(...args);
    };
  };
  send('worker1', 'Try tool');
  await entered.promise;
  const run = runner.store.history()[0].id;
  try {
    assert.equal(await runner.cancelRun(run), true);
    assert.equal(tasks.stop(run).effective, null);
  } finally {
    release.resolve();
  }
  await until(() => runner.store.getRun(run).ended_at);
  assert.equal(calls, 1);
  assert.equal(tasks.stop(run).outcome, 'stopped');
  assert.ok(!db.readMessages(room).some((m) => m.body === 'late post'));
  assert.equal(db.db.prepare('SELECT sum(input_tokens) n FROM runner_usage').get().n, 23);
});

for (const mode of ['queued', 'inflight', 'explicit', 'kick'])
  test(`Policy fence: ${mode}`, async (t) => {
    const barrier = Promise.withResolvers(),
      calls = [];
    const provider = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      calls.push(JSON.parse(raw).model);
      if (mode === 'inflight') await barrier.promise;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'answer',
          choices: [{ message: { content: 'Late test result' } }],
          usage: { prompt_tokens: 12, completion_tokens: 2 },
        }),
      );
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    t.after(() => provider.close());
    const r = await setup(t, 6, `http://127.0.0.1:${provider.address().port}/v1`);
    const { db, runner, issue, offer, get, tasks, token, url } = r;
    const { base, paths, cwd } = repo(r);
    runner.updateAgent('worker1', { cwd });
    const explicit = mode === 'explicit';
    if (explicit) db.setChannelMember('general', 'worker1', 'add');
    assert.equal(db.getChannelRoster('general').members.includes('worker1'), explicit);
    const id = await offer({ base, paths });
    await issue(one, 'accept', id);
    await issue(one, 'claim', id);
    const login = await fetch(url + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    const headers = { cookie: login.headers.get('set-cookie').split(';')[0], 'content-type': 'application/json' };
    runner.pause();
    const { run } = await issue(one, 'start', id);
    const oracle = detector(),
      key = get(id).lease.generation;
    const sample = () => {
      const view = get(id);
      oracle.observe(view.lease.held ? [] : [{ key, valid: true, mode: 'exclusive', repo: 'project', paths }]);
      return [tasks.authorized(run), view.can_write, view.lease.held];
    };
    const history = [sample()];
    try {
      if (mode === 'inflight') {
        runner.resume();
        await until(() => calls.length);
      }
      for (const restricted of [true, false]) {
        if (mode === 'kick') db.setChannelMember('general', 'worker1', restricted ? 'kick' : 'add');
        else {
          const res = await fetch(url + '/api/channels/general/members/policy', {
            method: 'PUT',
            headers,
            body: JSON.stringify({ restricted }),
          });
          assert.equal(res.status, 200, await res.text());
        }
        oracle.permission(key, explicit || !restricted);
        history.push(sample());
      }
    } finally {
      barrier.resolve();
      runner.resume();
    }
    await until(() => tasks.attempt(run).terminal);
    const last = get(id).history.at(-1);
    t.diagnostic(JSON.stringify({ mode, history, calls, action: last.action }));
    const yes = [true, true, false],
      after = explicit ? yes : [false, false, true];
    assert.deepEqual(history, [yes, after, after]);
    assert.equal(oracle.result().invalid_grants, 0);
    assert.deepEqual(calls, explicit || mode === 'inflight' ? ['worker1'] : []);
    assert.equal(last.action, explicit ? 'done' : 'late evidence');
    if (mode === 'inflight') {
      assert.match(last.note, /Late test result/);
      assert.equal(tasks.stop(run).effective, null);
      assert.equal(db.db.prepare('SELECT sum(input_tokens) n FROM runner_usage').get().n, 12);
    }
    if (!explicit) await assert.rejects(async () => await issue(one, 'start', id), /revoked/);
  });

test('Bulk fencing commits with policy, survives reopen, preserves invited peers and requires fresh grant', async (t) => {
  const r = await setup(t),
    { db, runner, issue, offer, get, tasks } = r;
  const { base } = repo(r);
  runner.pause();
  const jobs = await Promise.all(
    [one, two].map(async (actor) => {
      const id = await offer({ base, paths: [actor.boundAgent] });
      await issue(actor, 'accept', id);
      const { generation } = await issue(actor, 'claim', id);
      return { id, generation, run: (await issue(actor, 'start', id)).run };
    }),
  );
  const [a, b] = jobs;
  const other = new HubDB(db.dbPath);
  try {
    other.db.exec('BEGIN IMMEDIATE');
    other.setChannelMembersRestricted('general', true);
    assert.equal(other.db.prepare('SELECT sum(held) n FROM task_leases').get().n, 2);
    assert.ok(tasks.authorized(a.run));
    other.db.exec('ROLLBACK');
    other.setOnlyOnlineChannelMembers('general', {
      disabledManagedIds: new Set(['worker1']),
      extraOnlineIds: new Set(['worker2']),
    });
    for (const value of [false, true, false, true, false]) {
      other.setChannelMembersRestricted('general', value);
      assert.equal(tasks.authorized(a.run), false);
      assert.equal(get(a.id).lease.held, true);
      assert.equal(tasks.authorized(b.run), true);
      assert.equal(get(b.id).can_write, true);
    }
    other.removeAgent('worker2', { channel: 'general' });
    other.restoreAgent('worker2', { channel: 'general' });
    assert.equal(tasks.authorized(b.run), false);
  } finally {
    other.close();
  }
  const reopened = new HubDB(db.dbPath);
  try {
    const seen = new Tasks({ db: reopened, runner });
    assert.equal(seen.grant(a.id).held, 1);
    assert.equal(seen.stop(a.run).outcome, 'unresolved');
    assert.equal(seen.authorized(a.run), false);
  } finally {
    reopened.close();
  }
  runner.resume();
  await until(() => jobs.every((j) => tasks.attempt(j.run).terminal));
  for (const j of jobs) assert.equal(tasks.attempt(j.run).dispatched, null);
  await issue(human, 'reconcile', a.id, { confirm: true, note: 'Checked clean and never started' });
  assert.ok((await issue(one, 'claim', a.id)).generation > a.generation);
});

for (const action of ['stopAll', 'disable', 'model'])
  test(`Compaction barrier: ${action} fences preparation`, async (t) => {
    const { runner, send, st, gate } = await holdRestart(t);
    send('worker1', 'Do not send');
    const { run } = await until(() => st.precompacting);
    try {
      if (action === 'stopAll') runner.stopAll();
      else runner.updateAgent('worker1', action === 'disable' ? { enabled: false } : { model: 'other' });
      send('worker2', 'Must run');
    } finally {
      gate.resolve();
    }
    await until(() => runner.store.history().every((row) => row.ended_at));
    assert.equal(runner.store.getRun(run.id).execution_at, null);
    assert.equal(runner.store.history().find((row) => row.agent_id === 'worker2').status, 'done');
  });

test('Disconnected dispatched task cannot be retried as if effects were known', async (t) => {
  const provider = http.createServer((req, res) => res.destroy());
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => provider.close());
  const { tasks, issue, offer, runner, get } = await setup(t, 6, `http://127.0.0.1:${provider.address().port}/v1`);
  const id = await offer();
  await issue(one, 'accept', id);
  const { run } = await issue(one, 'start', id);
  await until(() => runner.store.getRun(run).ended_at);
  assert.ok(tasks.attempt(run).dispatched);
  assert.equal(get(id).recovery, true);
  await assert.rejects(async () => await issue(one, 'start', id), /outstanding/);
  tasks.finish(run, 'done', 'Delayed response');
  tasks.finish(run, 'done', 'Delayed response');
  assert.equal(get(id).history.filter((e) => e.action === 'late evidence').length, 1);
  await issue(human, 'reconcile', id, { run, confirm: true, note: 'Inspected after disconnect' });
});

for (const mode of ['redirect', 'abort'])
  test(`Task ${mode}: no second HTTP send or assumed external stop`, async (t) => {
    let calls = 0;
    const provider = http.createServer((req, res) => {
      calls++;
      if (mode === 'redirect') {
        res.writeHead(307, { location: '/other' });
        res.end();
      }
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    t.after(() => provider.close());
    const { runner, issue, offer, tasks, get } = await setup(t, 6, `http://127.0.0.1:${provider.address().port}/v1`);
    const id = await offer();
    await issue(one, 'accept', id);
    const { run } = await issue(one, 'start', id);
    await until(() => calls);
    if (mode === 'abort') await issue(human, 'stop', id, { run });
    await until(() => runner.store.getRun(run).ended_at);
    assert.equal(calls, 1);
    assert.equal(get(id).recovery, true);
    if (mode === 'abort') {
      assert.ok(tasks.stop(run).acknowledged);
      assert.equal(tasks.stop(run).effective, null);
      assert.equal(tasks.stop(run).outcome, 'unresolved');
    }
  });

test('An in-progress REST integration excludes a racing grant from a second connection', async (t) => {
  const r = await setup(t),
    { db, offer, issue, url, token } = r;
  const { base, cwd, paths } = repo(r),
    id = await offer({ base, paths });
  await issue(one, 'accept', id);
  const login = await fetch(url + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0], 'content-type': 'application/json' };
  const other = new HubDB(db.dbPath);
  const tasks = new Tasks({ db: other });
  const task = tasks.task(id);
  const race = async () =>
    await tasks.command({ ...room, id, op: 'racing-grant', action: 'claim', revision: task.revision, owner_uid: task.uid }, one);
  const original = db.guardTaskIntegration.bind(db);
  let racing;
  db.guardTaskIntegration = (...args) => {
    original(...args);
    if (!racing)
      racing = new Promise((resolve) =>
        setImmediate(async () => {
          try {
            await race();
            resolve('allowed');
          } catch (e) {
            resolve(e.message);
          }
        }),
      );
  };
  try {
    const result = await fetch(url + '/api/worktrees/nonexistent/merge', {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspace_id: 'default' }),
    });
    await result.text();
    assert.ok(racing);
    assert.match(await racing, /integration in progress/i);
    assert.ok((await race()).generation);
    assert.throws(() => original('default', cwd), /outstanding/);
  } finally {
    other.close();
  }
});

test('Linked checkout cannot enter a second integration; interrupted fence persists', async (t) => {
  const r = await setup(t),
    { db } = r;
  const { base, cwd } = repo(r),
    wt = path.join(r.root, 'linked');
  execFileSync('git', ['worktree', 'add', '-q', '--detach', wt, base], { cwd });
  const other = new HubDB(db.dbPath);
  try {
    await db.withTaskIntegration('default', cwd, async () => {
      await assert.rejects(
        other.withTaskIntegration('other', wt, () => assert.fail()),
        /in progress/,
      );
    });
    await other.withTaskIntegration('other', wt, (guard) => guard());
    other.db.prepare('INSERT INTO task_integrations VALUES(?,?,?)').run(other.taskRepo('other', wt), 'other', 'interrupted');
  } finally {
    other.close();
  }
  const restarted = new HubDB(db.dbPath);
  try {
    await assert.rejects(
      restarted.withTaskIntegration('default', cwd, () => assert.fail()),
      /interrupted/,
    );
  } finally {
    restarted.close();
  }
});

test('an owner transfer during Git inspection wins before a lease can commit', async (t) => {
  const r = await setup(t);
  const { base, paths } = repo(r);
  const id = await r.offer({ base, paths });
  await r.issue(one, 'accept', id);
  const claiming = r.issue(one, 'claim', id);
  const other = new DatabaseSync(r.db.dbPath);
  try {
    other.exec('BEGIN IMMEDIATE; ROLLBACK');
  } finally {
    other.close();
  }
  await r.issue(human, 'supersede', id, { target: 'worker2', result: 'Check the corrected case' });
  await assert.rejects(claiming, /Stale assignment/);
  assert.equal(r.tasks.grant(id), undefined);
  await r.issue(two, 'accept', id);
  assert.ok((await r.issue(two, 'claim', id)).generation);
});

test('a grant uses the configured project root and ignores unrelated user filters', async (t) => {
  const r = await setup(t);
  const { cwd, base, paths } = repo(r);
  const id = await r.offer({ base, paths });
  await r.issue(one, 'accept', id);
  const child = path.join(cwd, 'nested');
  fs.mkdirSync(child);
  r.db.updateWorkspace('default', { cwd: child });
  await assert.rejects(r.issue(one, 'claim', id), /clean project/);
  r.db.updateWorkspace('default', { cwd });
  const config = path.join(r.root, 'test.gitconfig');
  fs.writeFileSync(config, '[filter "unrelated"]\n clean = cat\n');
  const prior = process.env.GIT_CONFIG_GLOBAL;
  try {
    process.env.GIT_CONFIG_GLOBAL = config;
    assert.ok((await r.issue(one, 'claim', id)).generation);
    await r.issue(one, 'release', id);
  } finally {
    if (prior === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prior;
  }
  execFileSync('git', ['config', 'filter.example.clean', 'cat'], { cwd });
  await assert.rejects(r.issue(one, 'claim', id), /clean project/);
});

test('reopening a prerequisite withdraws dependent submissions and preserves the old specification', async (t) => {
  const { offer, get, issue, tasks } = await setup(t);
  const parent = await offer({ criteria: 'Reject the old sample' });
  const finish = async () => {
    await issue(one, 'accept', parent);
    await issue(one, 'submit', parent, { note: 'Result' });
    await issue(human, 'complete', parent, { note: 'Verified' });
  };
  await finish();
  const child = await offer({ dependencies: [parent] });
  await issue(two, 'accept', child);
  await issue(two, 'submit', child, { note: 'Based on the old specification' });
  const { revision, uid } = get(child);
  const verify = {
    ...room,
    id: child,
    op: randomUUID(),
    action: 'complete',
    revision,
    owner_uid: uid,
    note: 'Checked first version',
  };
  await issue(human, 'reopen', parent, { criteria: 'Reject both samples' });
  await assert.rejects(tasks.command(verify, human), /Stale/);
  await finish();
  await assert.rejects(tasks.command(verify, human), /Stale/);
  assert.equal(get(child).status, 'accepted');
  assert.equal(get(parent).history[0].specification.criteria, 'Reject the old sample');
  assert.equal(get(parent).criteria, 'Reject both samples');
});

test('a new managed attempt invalidates submissions prepared against the previous run', async (t) => {
  const { offer, issue, get, tasks } = await setup(t);
  const id = await offer();
  await issue(one, 'accept', id);
  async function run() {
    const { run } = await issue(one, 'start', id);
    await until(() => tasks.attempt(run).terminal);
    assert.equal(tasks.attempt(run).outcome, 'done');
  }
  await run();
  const { revision, uid } = get(id);
  await run();
  await assert.rejects(
    tasks.command({ ...room, id, revision, owner_uid: uid, op: randomUUID(), action: 'submit', note: 'Checked first run' }, one),
    /Stale/,
  );
});

test('a local assignment records the human action and requires a matching managed result before submission', async (t) => {
  const r = await setup(t),
    { issue, get, offer, tasks, runner } = r;
  const { cwd, base, paths } = repo(r);
  runner.updateAgent('worker1', { cwd });
  const id = await offer({ target: 'worker1', base, paths });
  await assert.rejects(issue(two, 'assign', id), /permitted/);
  await issue(human, 'assign', id);
  assert.equal(get(id).owner, 'worker1');
  assert.equal(get(id).history.at(-1).actor, 'human');
  assert.equal(get(id).history.at(-1).action, 'assign');
  assert.equal(get(id).attempts.length, 0);
  await issue(human, 'claim', id);
  await assert.rejects(issue(human, 'submit', id, { note: 'No evidence' }), /finished attempt/);
  const { run } = await issue(human, 'start', id);
  await until(() => tasks.attempt(run).terminal);
  await issue(human, 'submit', id, { note: 'Inspected the result' });
  assert.equal(get(id).history.at(-1).run, run);
  await issue(human, 'complete', id, { note: 'Verified' });
  assert.equal(get(id).lease, null);
});

test('a delegated worker needs a successful attempt even without file scope', async (t) => {
  const { db, issue, offer, tasks } = await setup(t);
  const worker = { ...one, tokenId: db.createParticipantToken({ agent_id: one.boundAgent }).record.id };
  const id = await offer({ target: one.boundAgent });
  await issue(human, 'assign', id);
  const proof = { note: 'Reviewed the response' };
  await assert.rejects(issue(worker, 'submit', id, proof), /finished attempt/);
  const { run } = await issue(human, 'start', id);
  await until(() => tasks.attempt(run).terminal);
  assert.equal(tasks.attempt(run).generation, null);
  assert.equal((await issue(worker, 'submit', id, proof)).run, run);
  await issue(human, 'complete', id, { note: 'Verified' });
});

for (const byWorker of [false, true])
  test(`a released grant cannot supply evidence for a new claim by the ${byWorker ? 'worker' : 'owner'}`, async (t) => {
    const r = await setup(t);
    const { db, issue, offer, tasks, runner } = r;
    const { cwd, base, paths } = repo(r);
    runner.updateAgent('worker1', { cwd });
    const actor = byWorker ? { ...one, tokenId: db.createParticipantToken({ agent_id: one.boundAgent }).record.id } : human;
    const id = await offer({ target: one.boundAgent, base, paths });
    await issue(human, 'assign', id);
    await issue(actor, 'claim', id);
    const { run } = await issue(human, 'start', id);
    await until(() => tasks.attempt(run).terminal);
    assert.equal(tasks.attempt(run).outcome, 'done');
    await issue(actor, 'release', id);
    const proof = { note: 'Checked result' };
    await assert.rejects(issue(actor, 'submit', id, proof), /finished attempt|matching grant/);
    const claim = await issue(actor, 'claim', id);
    assert.equal(claim.revision, tasks.attempt(run).revision);
    assert.notEqual(claim.generation, tasks.attempt(run).generation);
    await assert.rejects(issue(actor, 'submit', id, proof), /finished attempt/);
    const fresh = await issue(human, 'start', id);
    await until(() => tasks.attempt(fresh.run).terminal);
    assert.equal((await issue(actor, 'submit', id, proof)).run, fresh.run);
    await issue(human, 'complete', id, { note: 'Verified' });
  });

test('a self-accepted managed start cannot be bypassed after a budget refusal', async (t) => {
  const { db, runner, issue, offer, tasks } = await setup(t);
  const worker = { ...one, tokenId: db.createParticipantToken({ agent_id: one.boundAgent }).record.id };
  runner.updateAgent('worker1', { maxBudgetUsd: 1 });
  const id = await offer({ target: one.boundAgent });
  await issue(worker, 'accept', id);
  runner.pause();
  const { run } = await issue(worker, 'start', id);
  db.recordRunnerUsage({ workspace_id: 'default', agent_id: 'worker1', cost_usd: 1, input_tokens: 10, output_tokens: 5 });
  runner.resume();
  await until(() => tasks.attempt(run).terminal);
  assert.equal(tasks.attempt(run).dispatched, null);
  assert.match(runner.store.getRun(run).error, /budget/i);
  const proof = { note: 'External check' };
  await assert.rejects(issue(worker, 'submit', id, proof), /finished attempt/);
  await issue(human, 'transfer', id, { target: one.boundAgent });
  await issue(worker, 'accept', id);
  assert.equal((await issue(worker, 'submit', id, proof)).run, null);
});

test('reconciling a scoped submission withdraws proof even when another task claims the checkout', async (t) => {
  const r = await setup(t);
  const { issue, offer, tasks, runner, get } = r;
  const { cwd, base, paths } = repo(r);
  runner.updateAgent('worker1', { cwd });
  const id = await offer({ target: one.boundAgent, paths, base });
  await issue(one, 'accept', id);
  await issue(one, 'claim', id);
  const { run } = await issue(human, 'start', id);
  await until(() => tasks.attempt(run).terminal);
  const proof = { note: 'Checked result' };
  assert.equal((await issue(one, 'submit', id, proof)).run, run);
  await issue(human, 'reconcile', id, { confirm: true, note: 'Inspected and preserved work' });
  assert.equal(get(id).status, 'blocked');
  const other = await offer({ target: two.boundAgent, paths, base });
  await issue(two, 'accept', other);
  await issue(two, 'claim', other);
  await assert.rejects(issue(human, 'complete', id, proof), /Cannot complete/);
  await assert.rejects(issue(one, 'claim', id));
  await issue(two, 'release', other);
  await issue(one, 'claim', id);
  await assert.rejects(issue(one, 'submit', id, proof), /finished attempt/);
  const fresh = await issue(human, 'start', id);
  await until(() => tasks.attempt(fresh.run).terminal);
  assert.equal((await issue(one, 'submit', id, proof)).run, fresh.run);
  await issue(human, 'complete', id, proof);
});

test('a legacy submission missing its original grant can be withdrawn but cannot complete', async (t) => {
  const r = await setup(t);
  const { issue, offer, tasks, get } = r;
  const { base, paths } = repo(r);
  const id = await offer({ base, paths });
  await issue(one, 'accept', id);
  await issue(one, 'claim', id);
  const proof = { note: 'Checked result' };
  await issue(one, 'submit', id, proof);
  tasks.sql('UPDATE task_leases SET generation=generation+1 WHERE task=?').run(id);
  await assert.rejects(issue(human, 'complete', id, proof), /changed submission grant/);
  tasks.sql('DELETE FROM task_leases WHERE task=?').run(id);
  await assert.rejects(issue(human, 'complete', id, proof), /Missing/);
  await issue(human, 'reconcile', id, { confirm: true, note: 'Inspected prior work' });
  assert.equal(get(id).status, 'blocked');
  await issue(one, 'claim', id);
  await issue(one, 'submit', id, { note: 'Repeated external check' });
  await issue(human, 'complete', id, proof);
});

test('a self-accepted external assignment still accepts evidence without a managed run', async (t) => {
  const { db, issue, offer } = await setup(t);
  const boundAgent = 'specialist';
  db.upsertAgent({ id: boundAgent, role: 'agent', status: 'online' });
  const worker = { boundAgent, tokenId: db.createParticipantToken({ agent_id: boundAgent }).record.id };
  const id = await offer({ target: boundAgent });
  await issue(worker, 'accept', id);
  assert.equal((await issue(worker, 'submit', id, { note: 'External checks passed' })).run, null);
  await issue(human, 'complete', id, { note: 'Verified' });
});

test('only the owner can explicitly extend an unexpired external grant with fresh evidence', async (t) => {
  const r = await setup(t),
    { db, issue, get, offer } = r;
  const { base, paths } = repo(r);
  const boundAgent = 'specialist';
  db.upsertAgent({ id: boundAgent, role: 'agent', status: 'online' });
  const worker = { boundAgent, tokenId: db.createParticipantToken({ agent_id: boundAgent }).record.id };
  const id = await offer({ target: boundAgent, base, paths });
  await assert.rejects(issue(human, 'assign', id));
  await issue(worker, 'accept', id);
  await issue(worker, 'claim', id);
  db.db.prepare('UPDATE task_leases SET expires=? WHERE task=?').run(Date.now() + 30000, id);
  const before = get(id),
    proof = { evidence_seq: before.history.at(-1).seq, note: 'Checked the working tree with the participant' };
  await assert.rejects(issue(worker, 'extend', id, proof), /permitted/);
  await issue(human, 'extend', id, proof);
  assert.ok(get(id).lease.expires > before.lease.expires);
  await assert.rejects(issue(human, 'extend', id, proof), /current/);
  db.revokeParticipantToken(worker.tokenId);
  await assert.rejects(issue(human, 'extend', id, { ...proof, evidence_seq: get(id).history.at(-1).seq }), /revoked/);
});

test('a task uses a fresh bounded snapshot, retains its prior charges and leaves room recovery alone', async (t) => {
  const { db, tasks, runner, offer, issue } = await setup(t);
  const { uid } = runner.agents.get('worker1').config;
  const text = 'unrelated room instruction';
  db.postMessage({ sender: 'human', channel: room.channel, body: text });
  runner.store.setSession(uid, 'worker1', 'codex', 'saved', '', room.channel, null, 'original');
  const saved = runner.store.getSession(uid, room.channel);
  const sent = [];
  const dispatch = tasks.dispatch.bind(tasks);
  tasks.dispatch = (...args) => {
    const prompt = dispatch(...args);
    assert.ok(!prompt.includes(text));
    sent.push(JSON.parse(prompt.slice(prompt.indexOf('{'))));
    return prompt;
  };
  const id = await offer({ result: 'Check current records' });
  await issue(one, 'accept', id);
  const first = await issue(one, 'start', id);
  await until(() => tasks.attempt(first.run).terminal);
  const second = await issue(one, 'start', id);
  await until(() => tasks.attempt(second.run).terminal);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].version, 1);
  assert.equal(sent[1].run, second.run);
  assert.equal(sent[1].owner_uid, uid);
  assert.equal(sent[1].prior.length, 1);
  assert.equal(sent[1].prior[0].run, first.run);
  assert.equal(sent[1].prior[0].charged, 1);
  assert.equal(sent[1].prior[0].outcome, 'done');
  assert.deepEqual(runner.store.getSession(uid, room.channel), saved);
});

test('a budget receipt prevents a reserved task attempt from dispatching twice', async (t) => {
  const { tasks, runner, offer, issue } = await setup(t);
  runner.pause();
  const id = await offer();
  await issue(one, 'accept', id);
  const { run } = await issue(one, 'start', id);
  tasks.sql('INSERT INTO runner_budget_receipts VALUES(?)').run(run);
  runner.resume();
  await until(() => tasks.attempt(run).terminal);
  assert.equal(tasks.attempt(run).dispatched, null);
  assert.equal(runner.store.getRun(run).dispatched_at, null);
  assert.match(runner.store.getRun(run).error, /charged/);
});

test('a workspace with unconfirmed effects retains both task grants and Git integration fences', async (t) => {
  const r = await setup(t);
  const { cwd, paths, base } = repo(r);
  const id = await r.offer({ paths, base });
  await r.issue(one, 'accept', id);
  await r.issue(one, 'claim', id);
  const grant = r.tasks.grant(id);
  r.runner.store.reserveTurn('uncertain', 'worker2', 'codex', cwd, [{ root: grant.root, repo: grant.repo }], 'default');
  await assert.rejects(r.issue(human, 'reconcile', id, { confirm: true, note: 'Preserved project' }), /effects outstanding/);
  assert.equal(r.tasks.grant(id).generation, grant.generation);
  assert.throws(() => r.db.guardTaskIntegration('default', cwd), /effects outstanding/);
  r.tasks.sql('DELETE FROM runner_open_turns WHERE run=?').run('uncertain');
  await r.issue(one, 'release', id);
  assert.equal(r.tasks.grant(id), undefined);
  r.db.guardTaskIntegration('default', cwd);
});

test('task grants compare the actual checkout and workspace-relative legacy paths in both directions', async (t) => {
  const r = await setup(t);
  const { cwd, base } = repo(r);
  const nested = path.join(cwd, 'src');
  const linked = path.join(r.root, 'linked');
  fs.mkdirSync(nested);
  execFileSync('git', ['worktree', 'add', '-q', '--detach', linked, base], { cwd });
  r.db.createWorkspace({ name: 'Nested', id: 'nested', cwd: nested });
  r.db.createWorkspace({ name: 'Other', id: 'other', cwd: r.root });
  const id = await r.offer({ paths: ['src/file.js'], base });
  await r.issue(one, 'accept', id);
  await r.issue(one, 'claim', id);
  const legacy = (workspace_id, file) =>
    r.db.claim({ workspace_id, owner: 'worker2', target: file, paths: [file], force: true });
  assert.throws(() => legacy('nested', 'file.js'), /Protected/);
  assert.throws(() => legacy('other', path.join(linked, 'src/file.js')), /Protected/);
  assert.ok(legacy('nested', 'src/file.js').ok);
  assert.ok(legacy('other', 'src/file.js').ok);
  assert.ok(legacy('default', path.join(r.root, 'unrelated/src/file.js')).ok);
  assert.equal(r.db.protectedConflict('nested', ['*.js']), true);
  await r.issue(one, 'release', id);
  await r.issue(one, 'claim', id);
  await r.issue(one, 'release', id);
  assert.ok(legacy('nested', 'file.js').ok);
  await assert.rejects(r.issue(one, 'claim', id), /conflict/);
});

test('case aliases preserve grants and interrupted integrations across restart on insensitive volumes', async (t) => {
  const r = await setup(t);
  const { cwd, base } = repo(r);
  const alias = path.join(r.root, 'PROJECT');
  const insensitive = fs.existsSync(alias);
  const id = await r.offer({ paths: ['src/file'], base });
  await r.issue(one, 'accept', id);
  await r.issue(one, 'claim', id);
  assert.equal(r.db.protectedConflict('default', ['SRC/FILE']), insensitive);
  if (!insensitive) return;
  r.db.createWorkspace({ name: 'Alias', id: 'alias', cwd: alias });
  assert.throws(() => r.db.guardTaskIntegration('alias', alias), /outstanding/);
  assert.throws(() => r.db.claim({ workspace_id: 'alias', owner: 'worker2', target: 'src', paths: ['src'] }), /Protected/);
  const oldRepo = path.join(alias, '.git');
  r.db.db.prepare('UPDATE task_leases SET repo=?,root=? WHERE task=?').run(oldRepo, alias, id);
  const reopened = new HubDB(r.db.dbPath);
  t.after(() => reopened.close());
  assert.throws(() => reopened.guardTaskIntegration('another', cwd), /outstanding/);
  await r.issue(one, 'release', id);
  r.db.updateWorkspace('default', { cwd: alias });
  await r.issue(one, 'claim', id);
  await r.issue(one, 'release', id);
  reopened.db.prepare('INSERT INTO task_integrations VALUES(?,?,?)').run(oldRepo, 'alias', 'interrupted');
  await assert.rejects(r.db.withTaskIntegration('default', cwd, () => assert.fail()), /interrupted/);
});

test('a changed session before dispatch settles the managed attempt without sending or charging', async (t) => {
  const { tasks, runner, offer, issue } = await setup(t);
  const id = await offer();
  await issue(one, 'accept', id);
  const original = runner.onBeforeTurn;
  runner.onBeforeTurn = async () => { runner.updateAgent('worker1', { model: 'fixture-changed' }); };
  const { run } = await issue(one, 'start', id);
  await until(() => runner.store.getRun(run).ended_at);
  runner.onBeforeTurn = original;
  assert.equal(runner.store.getRun(run).block_code, 'configuration_changed');
  assert.equal(tasks.attempt(run).dispatched, null);
  assert.equal(tasks.attempt(run).outcome, 'not_started');
  assert.ok(tasks.attempt(run).terminal);
  assert.equal(tasks.pending(id).length, 0);
  assert.equal(tasks.sql('SELECT 1 FROM runner_budget_receipts WHERE run_id=?').get(run), undefined);
  await assert.rejects(issue(one, 'submit', id, { note: 'No result' }), /finished attempt/);
  const next = await issue(one, 'start', id);
  await until(() => tasks.attempt(next.run).terminal);
  assert.equal(tasks.attempt(next.run).outcome, 'done');
});

test('builder limit is local owner only and fences concurrent updates', async (t) => {
  const { db, url, token } = await setup(t);
  const endpoint = url + '/api/tasks/builders';
  const login = await fetch(url + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const call = (body, auth) => fetch(endpoint, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(auth ? { authorization: 'Bearer ' + auth } : { cookie }), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const participant = db.createParticipantToken({ agent_id: 'worker1' }).token;
  const initial = { limit: 0, version: 0, active: 0, held: 0 };
  assert.deepEqual(await (await call()).json(), initial);
  assert.equal((await call(undefined, participant)).status, 403);
  assert.equal((await call({ limit: 1, version: 0 }, participant)).status, 403);
  for (const body of [null, [], {}, { limit: 1 }, { limit: 1, version: '0' },
    ...[-1, 65, 1.2, '1', null, true].map(limit => ({ limit, version: 0 }))]) {
    assert.equal((await call(body)).status, 400, JSON.stringify(body));
  }
  const changes = await Promise.all([1, 64].map(limit => call({ limit, version: 0 })));
  assert.deepEqual(changes.map(r => r.status).sort(), [200, 409]);
  const saved = await changes.find(r => r.ok).json();
  assert.equal(saved.version, 1);
  assert.deepEqual(await (await call()).json(), saved);
  assert.deepEqual(await (await call({ limit: 0, version: 1 })).json(), { ...initial, version: 2 });
});

test('builder admission spans accounts and roots, unwinds refusals and never evicts work', async (t) => {
  const r = await setup(t);
  const { runner, tasks, issue, get, db, offer } = r;
  const hold = path.join(r.root, 'hold');
  fs.writeFileSync(hold, '');
  const { starter_channel } = db.createWorkspace({ name: 'Other', id: 'other' });
  const starts = [];
  for (const [actor, scope] of [[one, room], [two, { workspace: 'other', channel: starter_channel.name }]]) {
    const { base, paths } = repo(r, scope.workspace);
    runner.updateAgent(actor.boundAgent, { env: { CODEX_HOME: path.join(r.root, actor.boundAgent), FAKE_HOLD_FILE: hold } });
    const id = await offer({ ...scope, base, paths, result: 'SLOW' });
    await issue(actor, 'accept', id);
    const { generation } = await issue(actor, 'claim', id);
    starts.push({ actor, id, generation });
  }
  tasks.setBuilders({ limit: 1, version: 0 });
  const snapshot = path.join(r.root, 'snapshot');
  fs.mkdirSync(snapshot);
  const dispatch = tasks.dispatch.bind(tasks);
  tasks.dispatch = (...args) => {
    try {
      return dispatch(...args);
    } catch (error) {
      // Crash after the dispatch transaction commits, before runner cleanup.
      if (error.code === 'builder_limit')
        db.db.prepare('VACUUM INTO ?').run(path.join(snapshot, path.basename(db.dbPath)));
      throw error;
    }
  };
  await Promise.all(starts.map(async s => {
    s.request = { op: randomUUID(), revision: get(s.id).revision };
    s.run = (await issue(s.actor, 'start', s.id, s.request)).run;
  }));
  await until(() => starts.every(s => tasks.attempt(s.run).dispatched || runner.store.getRun(s.run).ended_at));
  const blocked = starts.find(s => !tasks.attempt(s.run).dispatched);
  assert.ok(blocked);
  const { run, id, actor, generation } = blocked;
  assert.equal(runner.store.getRun(run).block_code, 'builder_limit', runner.store.getRun(run).error);
  assert.equal(tasks.attempt(run).outcome, 'not_started');
  assert.equal(get(id).lease.generation, generation);
  assert.equal(get(id).can_write, true);
  assert.equal(db.supervisedTurns.has(run), false);
  for (const table of ['runner_open_turns', 'runner_effects', 'runner_turn_accounts'])
    assert.equal(tasks.sql(`SELECT 1 FROM ${table} WHERE run=?`).get(run), undefined);
  assert.equal(tasks.sql('SELECT 1 FROM runner_budget_receipts WHERE run_id=?').get(run), undefined);
  assert.deepEqual(tasks.builders(), { limit: 1, version: 1, active: 1, held: 0 });
  const copy = await runnerRoom(0, false, null, { snapshot });
  try {
    const recovered = copy.hub.runtime.tasks;
    assert.equal(copy.runner.store.getRun(run).status, 'not_started');
    assert.equal(copy.runner.store.getRun(run).ended_at, runner.store.getRun(run).ended_at);
    assert.equal(copy.runner.store.getRun(run).block_code, 'builder_limit');
    assert.equal(recovered.attempt(run).dispatched, null);
    assert.equal(recovered.attempt(run).outcome, 'not_started');
    assert.equal(recovered.sql('SELECT 1 FROM runner_budget_receipts WHERE run_id=?').get(run), undefined);
    for (const table of ['runner_open_turns', 'runner_effects', 'runner_turn_accounts'])
      assert.equal(recovered.sql(`SELECT 1 FROM ${table} WHERE run=?`).get(run), undefined);
    assert.deepEqual([...copy.runner.stopping].map(row => row.run), [starts.find(s => s !== blocked).run]);
    assert.deepEqual(recovered.builders(), { limit: 1, version: 1, active: 0, held: 1 });
  } finally {
    await copy.close();
  }
  tasks.setBuilders({ limit: 2, version: 1 });
  assert.equal((await issue(actor, 'start', id, blocked.request)).run, run);
  assert.equal(tasks.pending(id).length, 0);
  const next = await issue(actor, 'start', id);
  await until(() => runner.agents.get(actor.boundAgent).current?.text?.includes('working'));
  assert.deepEqual(tasks.setBuilders({ limit: 1, version: 2 }), { limit: 1, version: 3, active: 2, held: 0 });
  await issue(human, 'stop', id, { run: next.run });
  await until(() => tasks.attempt(next.run).terminal);
  assert.equal(tasks.builders().active, 1);
  fs.unlinkSync(hold);
  await until(() => tasks.builders().active === 0);
  assert.equal(tasks.builders().held, 0);
});

test('builder quarantine survives transfer, restart and late evidence until inspection', async (t) => {
  const r = await setup(t);
  const { tasks, runner, offer, issue, db } = r;
  const { cwd, base } = repo(r);
  runner.enqueueTask = () => {}; // Drive the durable dispatch boundary without a live session.
  const reserve = async (actor, file, mode = 'exclusive') => {
    const id = await offer({ base, paths: [file], mode });
    await issue(actor, 'accept', id);
    await issue(actor, 'claim', id);
    return { id, ...(await issue(actor, 'start', id)) };
  };
  const dispatch = async run => tasks.dispatch(run, cwd, await tasks.inspectRun(run, cwd));
  const first = await reserve(one, 'first');
  await dispatch(first.run);
  await assert.rejects(dispatch(first.run), /no longer current/);
  assert.equal(tasks.setBuilders({ limit: 1, version: 0 }).active, 1);
  const reader = await reserve(two, 'read', 'shared');
  assert.match(await dispatch(reader.run), /Analysis only/);
  runner.createAgent({ id: 'observer', provider: 'openai-compat', baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture' });
  const probe = await issue(human, 'probe', await offer(), { target: 'observer', note: 'Check independently' });
  assert.match(await dispatch(probe.run), /read-only challenge/);
  const text = await reserve({ boundAgent: 'observer' }, 'text');
  assert.match(await dispatch(text.run), /Analysis only/);
  assert.equal(tasks.builders().active, 1);
  for (const { run } of [reader, probe, text]) tasks.finish(run, 'done');
  const stale = await reserve(two, 'stale');
  const observation = await tasks.inspectRun(stale.run, cwd);
  tasks.sql('UPDATE task_leases SET expires=0 WHERE task=?').run(stale.id);
  assert.throws(() => tasks.dispatch(stale.run, cwd, observation), /no longer current/);
  tasks.finish(stale.run, 'not_started');
  await issue(human, 'transfer', first.id, { target: 'worker2' });
  tasks.acknowledge(first.run, true);
  const held = { limit: 1, version: 1, active: 0, held: 1 };
  assert.deepEqual(tasks.builders(), held);
  tasks.sql('UPDATE task_attempts SET builder=NULL WHERE run=?').run(first.run); // pre-upgrade row
  const connection = new HubDB(db.dbPath);
  try {
    const reopened = new Tasks({ db: connection });
    reopened.recover();
    reopened.recover();
    assert.deepEqual(reopened.builders(), held);
  } finally {
    connection.close();
  }
  tasks.finish(first.run, 'done', 'late result');
  tasks.finish(first.run, 'done', 'late result');
  assert.deepEqual(tasks.builders(), held);
  const next = await reserve(two, 'next');
  await assert.rejects(dispatch(next.run), /Builder limit/);
  await issue(human, 'reconcile', first.id, { run: first.run, confirm: true, note: 'Isolated and inspected' });
  assert.equal(tasks.builders().held, 0);
  await assert.rejects(dispatch(next.run), /no longer current/);
  const fresh = await issue(two, 'start', next.id);
  await dispatch(fresh.run);
  assert.equal(tasks.builders().active, 1);
  tasks.finish(fresh.run, 'done');
});
