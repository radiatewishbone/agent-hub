import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { HubDB } from '../src/db.mjs';
import { Tasks } from '../src/tasks.mjs';
import { operations, reviewLab, room, owner } from './helpers/review-room.mjs';
import { until } from './helpers/runner-room.mjs';

const note = { note: 'Examined fixture' },
  defect = { severity: 'critical', reproducer: 'PRIVATE_INPUT', expected: 'Reject', observed: 'Accepted' };
async function complete(r, sha) {
  await r.submit(sha);
  await r.pass(sha);
  await r.act(owner, 'accept-ops', operations(sha));
  await r.act(owner, 'complete', note);
}
async function setup(t, opts = {}) {
  const r = await reviewLab({ linked: true, ...opts });
  t.after(r.close);
  const { tasks } = r,
    worker = r.issue('worker2');
  const sha = r.commit();
  await complete(r, sha);
  const offer = async (dependencies = [r.id], extra = {}) =>
    (
      await tasks.command(
        {
          ...room,
          action: 'offer',
          op: randomUUID(),
          target: 'worker2',
          result: 'Consumer',
          criteria: 'Check input',
          dependencies,
          ...extra,
        },
        owner,
      )
    ).id;
  function request(id, action, extra = {}) {
    const { revision, uid, artifact } = tasks.task(id);
    return {
      ...room,
      id,
      action,
      op: randomUUID(),
      revision,
      owner_uid: uid,
      generation: tasks.grant(id)?.generation,
      evidence_seq: tasks.sql('SELECT changed FROM tasks WHERE id=?').get(id).changed,
      artifact,
      ...extra,
    };
  }
  const issue = async (id, action, extra = {}, actor = worker) => await tasks.command(request(id, action, extra), actor);
  const get = async (id) => (await tasks.readWithEvidence({ ...room, id }, worker)).task;
  const closeChild = async (id) => {
    await issue(id, 'accept');
    await issue(id, 'submit', note);
    await issue(id, 'complete', note, owner);
  };
  return { ...r, worker, offer, requestChild: request, issueChild: issue, get, closeChild, sha };
}

test('direct checkout: dirty, restored, missing legacy proof, revised proof and ambiguous reservation', async (t) => {
  const r = await setup(t, { linked: false }),
    { tasks, get, issueChild: issue } = r;
  const id = await r.offer(),
    file = r.cwd + '/loose';
  await issue(id, 'accept');
  fs.writeFileSync(file, 'local');
  await assert.rejects(async () => await issue(id, 'start'), /Review/);
  await assert.rejects(async () => await issue(id, 'submit', note), /Review/);
  fs.unlinkSync(file);
  await issue(id, 'submit', note);
  const parent = tasks.task(r.id),
    row = tasks.reviews.load(parent),
    p = tasks.reviews.project(parent);
  const write = (doc) => tasks.sql('UPDATE tasks SET doc=? WHERE id=?').run(JSON.stringify(doc), doc.id);
  const child = tasks.task(id);
  write({ ...child, inputs: undefined });
  assert.match((await get(id)).dependency_issue, /missing/);
  write(child);
  write({ ...parent, clearance: undefined });
  await assert.rejects(async () => await issue(id, 'complete', note, owner), /Review/);
  write(parent);
  tasks.reviews.save({ ...row.d, inspection: 'another inspection' });
  assert.equal((await get(id)).blocked.length, 1);
  tasks.reviews.save(row.d);
  tasks.sql('INSERT INTO task_integrations VALUES(?,?,?)').run(p.repo, 'default', 'interrupted');
  await assert.rejects(async () => await issue(id, 'complete', note, owner), /Review/);
  assert.ok(tasks.reviews.project(parent).active);
});

test('shared DAG: check once, retain history, refuse late corrections and protect siblings', async (t) => {
  const r = await setup(t),
    { tasks, get, offer, issueChild: issue } = r;
  const a = await offer(),
    b = await offer();
  await r.closeChild(a);
  await r.closeChild(b);
  const c = await offer([a, b]),
    d = await offer([]);
  await issue(c, 'accept');
  await issue(c, 'submit', note);
  const calls = t.mock.method(tasks.reviews, 'consumable');
  assert.deepEqual((await get(c)).blocked, []);
  assert.equal(calls.mock.callCount(), 1);
  const old = (await get(a)).history;
  const cmd = r.request('defect', defect),
    other = new HubDB(r.db.dbPath);
  try {
    const writer = new Tasks({ db: other });
    const receipt = await writer.command(cmd, r.reviewer);
    assert.deepEqual(await tasks.command(cmd, r.reviewer), receipt);
  } finally {
    other.close();
  }
  assert.deepEqual((await get(c)).blocked, [a, b]);
  assert.deepEqual((await get(a)).history, old);
  assert.equal((await get(a)).status, 'completed');
  await assert.rejects(async () => await issue(c, 'complete', note, owner), /Review/);
  await r.closeChild(d);
  const f = (await r.read()).review_detail.findings[0];
  await r.act(owner, 'dispose', { ...note, finding_id: f.id });
  assert.equal((await get(c)).blocked.length, 2);
  const headers = { authorization: `Bearer ${r.worker.token}`, 'content-type': 'application/json' };
  const args = { ...room, id: c, summary: true };
  for (const [path, params] of [
    ['/api/tasks?' + new URLSearchParams(args), {}],
    [
      '/mcp',
      {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hub_task', arguments: args } }),
      },
    ],
  ]) {
    const text = await (await fetch(r.url + path, { headers, ...params })).text();
    assert.match(text, /dependency_issue/);
    for (const secret of ['PRIVATE_INPUT', r.sha, r.cwd, 'author_token', 'reviewer_token']) assert.ok(!text.includes(secret));
  }
});

test('same clean SHA re-reviewed cannot silently replace a pinned input; supervisor explicitly supersedes', async (t) => {
  const r = await setup(t),
    { get, issueChild: issue } = r;
  const id = await r.offer();
  await issue(id, 'accept');
  await issue(id, 'submit', note);
  const pin = (await get(id)).inputs[r.id];
  await r.act(owner, 'reopen', { target: 'worker1' });
  assert.equal((await get(id)).blocked.length, 1);
  await r.act(owner, 'cancel');
  assert.equal((await get(id)).blocked.length, 1);
  await r.act(owner, 'reopen', { target: 'worker1' });
  await r.act(r.author, 'accept');
  await r.act(r.author, 'claim');
  await complete(r, r.sha);
  await assert.rejects(async () => await issue(id, 'complete', note, owner), /supersede/);
  await issue(id, 'supersede', { ...note, target: 'worker2' }, owner);
  assert.notEqual((await get(id)).inputs[r.id], pin);
  await r.closeChild(id);
  assert.equal((await get(id)).status, 'completed');
});

test('linked integration preserves exact input even as source advances; late defect fences downstream Git', async (t) => {
  const r = await setup(t),
    { tasks, db, issueChild: issue, get } = r;
  const id = await r.offer();
  await issue(id, 'accept');
  const pin = (await get(id)).inputs[r.id];
  const integrate = (sha) =>
    db.withTaskIntegration(
      'default',
      r.cwd,
      async (guard) => {
        await guard({
          source: r.source,
          target: r.cwd,
          expected_head: sha,
          reviewed: sha,
          expected_base: 'main',
          strategy: 'ff-only',
        });
        r.git('merge', '--ff-only', sha);
        return { merged: true };
      },
      (task, merge) => tasks.reviews.authorizeMerge(task, merge),
    );
  await integrate(r.sha);
  assert.equal((await r.read()).review_detail.current.ready, false);
  const key = tasks.task(r.id),
    row = tasks.reviews.load(key);
  tasks.reviews.save({ ...row.d, integrated: r.base });
  assert.equal((await get(id)).blocked.length, 1);
  tasks.reviews.save(row.d);
  const down = await r.offer([r.id], { review: true, base: r.sha, reviewer: 'reviewer', paths: ['example.json'] });
  await issue(down, 'accept');
  await issue(down, 'claim');
  const next = r.commit('[2]');
  await issue(down, 'submit', { candidate: next, ...note });
  await issue(down, 'review-accept', {}, r.reviewer);
  await issue(down, 'review-inspect', { inspected: next, ...note }, r.reviewer);
  await issue(down, 'verdict', { inspected: next, ...note, verdict: 'PASS' }, r.reviewer);
  for (const action of ['verify', 'accept-ops', 'complete'])
    await issue(down, action, action === 'accept-ops' ? operations(next) : note, owner);
  assert.equal((await get(id)).inputs[r.id], pin);
  await issue(id, 'submit', note);
  await issue(id, 'complete', note, owner);
  await r.act(r.reviewer, 'defect', defect);
  await assert.rejects(integrate(next), /exact reviewed/);
  assert.equal(r.git('rev-parse', 'HEAD'), r.sha);
  assert.equal((await get(down)).review_detail.current.ready, false);
});

test('withdrawal and restoration fence a mediated file decision and preserve late evidence', async (t) => {
  const r = await setup(t),
    { tasks, runner, db, issueChild: issue } = r;
  runner.updateAgent('worker2', { cwd: r.cwd });
  const id = await r.offer([r.id], { result: 'EDIT_FILE: output.txt please', base: r.base, paths: ['output.txt'] });
  await issue(id, 'accept');
  await issue(id, 'claim');
  const { run } = await issue(id, 'start');
  const key = await until(() => [...runner.pendingApprovals.keys()][0]);
  assert.ok(tasks.permits(run, 'file_change', { paths: ['output.txt'] }, await tasks.inspectRun(run)));
  for (const state of ['kick', 'add']) db.setChannelMember('general', 'reviewer', state);
  assert.equal(tasks.permits(run, 'file_change', { paths: ['output.txt'] }, await tasks.inspectRun(run)), false);
  await assert.rejects(async () => await runner.decideApproval(key, { decision: 'allow' }), /obsolete/);
  runner.decideApproval(key, { decision: 'deny' });
  await until(() => tasks.attempt(run).terminal);
  assert.equal((await r.get(id)).history.at(-1).action, 'late evidence');
  assert.ok((await r.get(id)).lease.held);
});

for (const disconnect of [false, true])
  test(`in flight: duplicate op and late evidence, disconnect=${disconnect}`, async (t) => {
    const wait = Promise.withResolvers();
    let calls = 0;
    const provider = http.createServer(async (req, res) => {
      req.resume();
      calls++;
      await wait.promise;
      if (disconnect) return res.destroy();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'one',
          choices: [{ message: { content: 'Late result' } }],
          usage: { prompt_tokens: 19, completion_tokens: 2 },
        }),
      );
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    t.after(() => {
      wait.resolve();
      provider.close();
    });
    const r = await setup(t, { endpoint: `http://127.0.0.1:${provider.address().port}/v1` }),
      { tasks, worker } = r;
    const id = await r.offer();
    await r.issueChild(id, 'accept');
    const cmd = r.requestChild(id, 'start'),
      sent = await tasks.command(cmd, worker);
    await until(() => calls);
    await r.act(r.reviewer, 'defect', defect);
    assert.equal(tasks.authorized(sent.run), false);
    assert.deepEqual(await tasks.command(cmd, worker), sent);
    wait.resolve();
    await until(() => r.runner.store.getRun(sent.run).ended_at);
    const reopened = new HubDB(r.db.dbPath);
    try {
      const ledger = new Tasks({ db: reopened });
      ledger.recover();
      ledger.recover();
      if (disconnect) {
        assert.ok((await r.get(id)).recovery);
        await assert.rejects(async () => await r.issueChild(id, 'start'), /outstanding/);
        ledger.requestStop(sent.run, worker.boundAgent);
        ledger.acknowledge(sent.run, true);
        assert.equal(ledger.stop(sent.run).effective, null);
        await r.issueChild(id, 'reconcile', { run: sent.run, confirm: true, ...note }, owner);
        for (let i = 0; i < 2; i++) ledger.finish(sent.run, 'done', 'Late result');
      } else {
        assert.equal(ledger.sql('SELECT sum(input_tokens) n FROM runner_usage').get().n, 19);
        assert.equal(ledger.sql('SELECT count(*) n FROM runner_budget_receipts').get().n, 1);
      }
      assert.deepEqual(await ledger.command(cmd, worker), sent);
      assert.equal(calls, 1);
      assert.equal(
        (await r.get(id)).history.filter((h) => h.action === 'late evidence' && h.note.includes('Late result')).length,
        1,
      );
      await assert.rejects(async () => await r.issueChild(id, 'submit', note), /Review/);
    } finally {
      reopened.close();
    }
  });

test('contended writers: race child submission and late defect; no stale completion', async (t) => {
  const r = await setup(t);
  const id = await r.offer();
  await r.issueChild(id, 'accept');
  const signal = new SharedArrayBuffer(4),
    flag = new Int32Array(signal);
  const jobs = [
    [r.worker, r.requestChild(id, 'submit', note)],
    [r.reviewer, r.request('defect', defect)],
  ].map(([auth, command]) => {
    const w = new Worker(new URL('./fixtures/task-writer.mjs', import.meta.url), {
      workerData: { file: r.db.dbPath, signal, auth, command },
    });
    return Promise.all([once(w, 'message'), once(w, 'exit')]).then(([[reply]]) => ({ reply, at: performance.now() }));
  });
  await until(() => Atomics.load(flag, 0) === 2);
  const start = performance.now();
  Atomics.store(flag, 0, 3);
  Atomics.notify(flag, 0);
  const [child, correction] = await Promise.all(jobs);
  assert.ok(correction.reply.ok);
  assert.ok(child.reply.ok || child.reply.error === 409);
  t.diagnostic(
    JSON.stringify({
      submission: child.reply.status || child.reply.error,
      childMs: Math.round(child.at - start),
      defectMs: Math.round(correction.at - start),
    }),
  );
  await assert.rejects(async () => await r.issueChild(id, 'complete', note, owner));
  assert.equal((await r.get(id)).blocked.length, 1);
});

test('a correction racing the final writer check follows a committed submission', async (t) => {
  const r = await setup(t);
  const id = await r.offer();
  await r.issueChild(id, 'accept');
  const signal = new SharedArrayBuffer(4),
    flag = new Int32Array(signal);
  const w = new Worker(new URL('./fixtures/task-writer.mjs', import.meta.url), {
    workerData: { file: r.db.dbPath, signal, auth: r.reviewer, command: r.request('defect', defect) },
  });
  const result = Promise.all([once(w, 'message'), once(w, 'exit')]);
  await until(() => Atomics.load(flag, 0) === 1);
  let start;
  const validate = r.tasks.reviews.consumable.bind(r.tasks.reviews);
  t.mock.method(r.tasks.reviews, 'consumable', (...args) => {
    if (!start) {
      start = performance.now();
      Atomics.store(flag, 0, 3);
      Atomics.notify(flag, 0);
    }
    return validate(...args);
  });
  await r.issueChild(id, 'submit', note);
  const validationMs = Math.round(performance.now() - start);
  const [[reply]] = await result;
  assert.ok(reply.ok);
  t.diagnostic(JSON.stringify({ validationMs, writerRoundTripMs: Math.round(performance.now() - start) }));
  await assert.rejects(async () => await r.issueChild(id, 'complete', note, owner), /Review/);
});

test('waiting offer pins first result, including rework; acceptance cannot float to a later revision', async (t) => {
  const r = await reviewLab({ linked: true });
  t.after(r.close);
  const worker = r.issue('worker2');
  const { id } = await r.tasks.command(
    { ...room, action: 'offer', target: 'worker2', result: 'Wait', criteria: 'Check', dependencies: [r.id], op: 'child' },
    owner,
  );
  const accept = async () =>
    await r.tasks.command({ ...room, action: 'accept', id, revision: 1, owner_uid: null, op: 'accept-wait' }, worker);
  await assert.rejects(accept, /Review/);
  const first = r.commit();
  await r.submit(first);
  await r.inspect(first);
  await r.act(r.reviewer, 'verdict', { verdict: 'REWORK', inspected: first, ...note });
  await r.act(owner, 'revise', note);
  await assert.rejects(accept, /Review/);
  await r.act(r.author, 'claim');
  const second = r.commit('[1]');
  await complete(r, second);
  const pin = r.tasks.task(id).inputs[r.id];
  assert.ok(pin);
  await r.act(owner, 'reopen', { target: 'worker1' });
  await r.act(r.author, 'accept');
  await r.act(r.author, 'claim');
  await complete(r, second);
  assert.equal(r.tasks.task(id).inputs[r.id], pin);
  await assert.rejects(accept, /supersede/);
});

test('bounded graph rejects excessive ancestry and cycles without recursive detail', async (t) => {
  const r = await reviewLab();
  t.after(r.close);
  let dependencies = [];
  for (let i = 0; i <= 128; i++) {
    const result = await r.tasks.command(
      { ...room, action: 'offer', op: `edge-${i}`, result: 'Chain', criteria: 'Manual', dependencies },
      owner,
    );
    dependencies = [result.id];
  }
  await assert.rejects(
    async () =>
      await r.tasks.command(
        { ...room, action: 'offer', op: 'too-deep', result: 'Chain', criteria: 'Manual', dependencies },
        owner,
      ),
    /128/,
  );
  const doc = r.tasks.task(dependencies[0]);
  doc.dependencies = dependencies;
  assert.match(r.tasks.prerequisites(doc).dependency_issue, /unavailable/);
});

test('intermediate findings suspend reviewed inputs across writers, not ordinary edges', async (t) => {
  const r = await setup(t),
    { offer, closeChild, get, issueChild: issue } = r;
  const a = await offer(),
    b = await offer(),
    plain = await offer([]);
  for (const id of [a, b, plain]) await closeChild(id);
  const c = await offer([a, b]),
    d = await offer([plain]);
  await issue(c, 'accept');
  await issue(c, 'submit', note);
  const flag = async (id) => await issue(id, 'finding', note, owner);
  await flag(plain);
  await closeChild(d);
  await flag(b);
  assert.deepEqual((await get(c)).blocked, [b]);
  const other = new HubDB(r.db.dbPath);
  try {
    const ledger = new Tasks({ db: other });
    ledger.recover();
    assert.deepEqual((await ledger.readWithEvidence({ ...room, id: c }, owner)).task.blocked, [b]);
  } finally {
    other.close();
  }
  const resolve = r.requestChild(b, 'resolve', { ...note, risks: 1 });
  await r.tasks.command(resolve, owner);
  assert.deepEqual((await get(c)).blocked, []);
  await flag(b);
  await assert.rejects(async () => await r.tasks.command({ ...resolve, op: randomUUID() }, owner), /findings/);
  await assert.rejects(async () => await issue(c, 'complete', note, owner), /findings/);
  const next = await offer([b]);
  await assert.rejects(async () => await issue(next, 'accept'), /findings/);
  await issue(b, 'resolve', { ...note, risks: 1 }, owner);
  await issue(b, 'reopen', { target: 'worker2' }, owner);
  await closeChild(b);
  await assert.rejects(async () => await issue(c, 'complete', note, owner), /supersede/);
  await issue(c, 'supersede', { target: 'worker2' }, owner);
  await closeChild(c);
});

test('a direct completion can release the project after inspection and remains tied to its history', async (t) => {
  const r = await setup(t, { linked: false });
  const id = await r.offer();
  await r.issueChild(id, 'accept');
  fs.writeFileSync(r.cwd + '/loose', 'preserve');
  const args = { ...note, confirm: true };
  await assert.rejects(r.act(owner, 'retire', args), /direct/);
  assert.equal((await r.read()).review_detail.active, true);
  fs.unlinkSync(r.cwd + '/loose');
  await r.act(owner, 'retire', args);
  const view = (await r.read()).review_detail;
  assert.equal(view.active, false);
  assert.equal(view.current.integrated, r.sha);
  assert.equal(r.git('rev-parse', 'HEAD'), r.sha);
  r.commit('{"next":true}');
  assert.deepEqual((await r.get(id)).blocked, []);
  const next = await r.offer([], {
    review: true,
    reviewer: 'reviewer',
    paths: ['example.json'],
    base: r.git('rev-parse', 'HEAD'),
  });
  assert.ok((await r.get(next)).review_detail.active);
  r.git('switch', '-qc', 'other');
  assert.deepEqual((await r.get(id)).blocked, [r.id]);
});

test('checkout drift while a provider runs preserves its answer only as late evidence', async (t) => {
  const r = await setup(t);
  r.runner.updateAgent('worker2', { cwd: r.cwd });
  const id = await r.offer([r.id], { result: 'EDIT_FILE: output.txt please', base: r.base, paths: ['output.txt'] });
  await r.issueChild(id, 'accept');
  await r.issueChild(id, 'claim');
  const { run } = await r.issueChild(id, 'start');
  const key = await until(() => [...r.runner.pendingApprovals.keys()][0]);
  fs.writeFileSync(r.source + '/drift', 'unexpected');
  await r.runner.decideApproval(key, { decision: 'deny' });
  await until(() => r.tasks.attempt(run).terminal);
  const task = await r.get(id);
  assert.equal(task.history.at(-1).action, 'late evidence');
  assert.equal(task.attempts.at(-1).outcome, 'stale');
  assert.ok(task.lease.held);
  fs.unlinkSync(r.source + '/drift');
  await assert.rejects(r.issueChild(id, 'submit', note), /reconcile/);
});

test('dispatch pins reviewed ancestry once, including historical receipts through ordinary intermediates', async (t) => {
  const r = await setup(t, { linked: false });
  const { tasks, runner } = r;
  const first = await r.offer();
  await r.closeChild(first);
  const id = await r.offer([first, r.id]);
  await r.issueChild(id, 'accept');
  await r.act(owner, 'retire', { ...note, confirm: true });
  const file = r.root + '/prompts';
  runner.updateAgent('worker2', { cwd: r.cwd, env: { FAKE_CODEX_PROMPTS_FILE: file } });
  const { run } = await r.issueChild(id, 'start');
  await until(() => tasks.attempt(run).terminal);
  assert.equal(tasks.attempt(run).outcome, 'done');
  const { text } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const snap = JSON.parse(text.slice(text.indexOf('{')));
  const parent = tasks.task(r.id);
  assert.deepEqual(snap.inputs, tasks.task(id).inputs);
  assert.deepEqual(snap.references.map((ref) => ref.id), [r.id, first]);
  const [review, intermediate] = snap.references;
  assert.equal(review.artifact, parent.artifact);
  assert.equal(review.revision, parent.revision);
  assert.equal(review.evidence_seq, (await r.read()).history.at(-1).seq);
  assert.equal(review.candidate, r.sha);
  assert.equal(review.checks, tasks.reviews.load(parent).d.receipt_digest);
  assert.equal(review.integration, 'historical only');
  assert.deepEqual(intermediate.inputs, tasks.task(first).inputs);
  assert.equal(review.manifest, undefined);
});
